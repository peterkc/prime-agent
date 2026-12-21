import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPACTION_CUTOFF_MESSAGE_TYPE } from "../../src/core/agent-session.ts";
import { estimateTokens } from "../../src/core/compaction/index.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";
import { TestInputController } from "./input-controller-host.ts";

type SessionWithCompactionInternals = {
	_checkCompaction: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<boolean>;
	_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
};

function createUsage(totalTokens: number) {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createAssistant(
	harness: Harness,
	options: {
		stopReason?: AssistantMessage["stopReason"];
		errorMessage?: string;
		totalTokens?: number;
		timestamp?: number;
	},
): AssistantMessage {
	const model = harness.getModel();
	return {
		...fauxAssistantMessage("", {
			stopReason: options.stopReason,
			errorMessage: options.errorMessage,
			timestamp: options.timestamp,
		}),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createUsage(options.totalTokens ?? 0),
	};
}

function useSummaryStreamFn(
	harness: Harness,
	summary: string,
	onRequest?: (context: TranscriptContext, options: SimpleStreamOptions | undefined) => void,
): () => number {
	let callCount = 0;
	harness.session.agent.streamFunction = (model, context, options) => {
		callCount++;
		onRequest?.(context, options);
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const message: AssistantMessage = {
				...fauxAssistantMessage(summary),
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: createUsage(10),
			};
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
	return () => callCount;
}

function seedCompactableSession(harness: Harness): void {
	harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const now = Date.now();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "message to compact" }],
		timestamp: now - 1000,
	});
	const assistant = createAssistant(harness, {
		stopReason: "stop",
		totalTokens: 100,
		timestamp: now - 500,
	});
	assistant.content = [{ type: "text", text: "assistant response to compact" }];
	harness.sessionManager.appendMessage(assistant);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
}

async function createAbortableCompactionHarness(): Promise<{
	harness: Harness;
	compactionStarted: Promise<void>;
}> {
	let markCompactionStarted = () => {};
	const compactionStarted = new Promise<void>((resolve) => {
		markCompactionStarted = resolve;
	});
	const harness = await createHarness({
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", async (event) => {
					return await new Promise<{ cancel: true }>((resolve) => {
						event.signal.addEventListener("abort", () => resolve({ cancel: true }), { once: true });
						markCompactionStarted();
					});
				});
			},
		],
	});
	seedCompactableSession(harness);
	return { harness, compactionStarted };
}

describe("AgentSession compaction characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("manually compacts using an extension-provided summary", async () => {
		const summaryUsage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
		};
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "summary from extension",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							usage: summaryUsage,
							details: { source: "extension" },
						},
					}));
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const statsBefore = harness.session.getSessionStats();

		const result = await harness.session.compact();
		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		const estimatedTokensAfter = harness.session.messages.reduce((sum, message) => sum + estimateTokens(message), 0);

		expect(result.summary).toBe("summary from extension");
		expect(result.usage).toEqual(summaryUsage);
		expect(result.estimatedTokensAfter).toBe(estimatedTokensAfter);
		expect(compactionEntries).toHaveLength(1);
		const compactionEntry = compactionEntries[0];
		if (compactionEntry?.type === "compaction") {
			expect(compactionEntry.usage).toEqual(summaryUsage);
		}
		const statsAfter = harness.session.getSessionStats();
		expect(statsAfter.tokens.input).toBe(statsBefore.tokens.input + summaryUsage.input);
		expect(statsAfter.tokens.output).toBe(statsBefore.tokens.output + summaryUsage.output);
		expect(statsAfter.tokens.cacheRead).toBe(statsBefore.tokens.cacheRead + summaryUsage.cacheRead);
		expect(statsAfter.tokens.cacheWrite).toBe(statsBefore.tokens.cacheWrite + summaryUsage.cacheWrite);
		expect(statsAfter.cost).toBe(statsBefore.cost + summaryUsage.cost.total);
		expect(harness.session.messages[0]?.role).toBe("system");
		expect(harness.session.messages[1]?.role).toBe("compactionSummary");
	});

	it("checkpoints the replayed system state and folds summarized and retained system patches into it", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("declared")]);
		await harness.session.prompt("declare the prompt");
		const declared = harness.session.messages[0];
		if (declared?.role !== "system") throw new Error("expected declared system message");

		harness.sessionManager.appendMessage({
			role: "system",
			content: "summarized instruction",
			sections: { early: "<early>1</early>" },
			toolsRemoved: [{ name: "bash" }],
			timestamp: Date.now(),
		});
		const firstKeptEntryId = harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept before patch" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({
			role: "system",
			content: "retained instruction",
			sections: { extra: "<extra>late</extra>" },
			toolsRemoved: [{ name: "read" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept after patch" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendCompaction("compacted", firstKeptEntryId, 100);

		const messages = harness.sessionManager.buildSessionContext().messages;
		expect(messages.map((message) => message.role)).toEqual(["system", "compactionSummary", "user", "user"]);
		const checkpoint = messages[0];
		if (checkpoint?.role !== "system") throw new Error("expected checkpoint system message");
		expect(checkpoint.content).toBe("summarized instruction\n\nretained instruction");
		expect(checkpoint.sections).toEqual({
			...declared.sections,
			early: "<early>1</early>",
			extra: "<extra>late</extra>",
		});
		expect(checkpoint.toolsAdded?.map((tool) => tool.name)).toEqual(
			harness.session.getActiveToolNames().filter((name) => name !== "read" && name !== "bash"),
		);
	});

	it("allows a queued prompt to start when manual compaction ends", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "manual compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		seedCompactableSession(harness);
		harness.setResponses([fauxAssistantMessage("queued response")]);

		let queuedPrompt: Promise<void> | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.reason === "manual" && event.result) {
				expect(harness.session.isCompacting).toBe(false);
				queuedPrompt = harness.session.prompt("queued after compaction");
			}
		});

		await harness.session.compact();
		if (!queuedPrompt) throw new Error("compaction_end did not start the queued prompt");
		await queuedPrompt;

		expect(getUserTexts(harness)).toContain("queued after compaction");
		expect(harness.session.getLastAssistantText()).toBe("queued response");
	});

	it("throws when compacting without a model", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.agent.state.model = undefined as unknown as Model<any>;

		await expect(harness.session.compact()).rejects.toThrow("No model selected");
	});

	it("throws when compacting without configured auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		// Auth is resolved only when Pi summarizes itself, after checking there is something to compact.
		seedCompactableSession(harness);

		await expect(harness.session.compact()).rejects.toThrow(`No API key found for ${harness.getModel().provider}.`);
	});

	it("manually compacts with a custom streamFn when registry auth is absent", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		const getStreamCallCount = useSummaryStreamFn(harness, "summary from custom stream");

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary from custom stream");
		expect(getStreamCallCount()).toBe(1);
	});

	it("manually compacts with provider-resolved bearer auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		const model = harness.getModel();
		harness.session.modelRuntime.registerNativeProvider({
			id: model.provider,
			name: "Faux bearer provider",
			auth: {
				apiKey: {
					name: "Faux bearer token",
					resolve: async () => ({
						auth: { headers: { Authorization: "Bearer ambient-token" } },
						source: "ambient bearer token",
					}),
				},
			},
			getModels: () => harness.models,
			stream: () => createAssistantMessageEventStream(),
			streamSimple: () => createAssistantMessageEventStream(),
		});
		seedCompactableSession(harness);
		const summaryResponse = (_context: TranscriptContext, options: SimpleStreamOptions | undefined) => {
			expect(options?.apiKey).toBeUndefined();
			expect(options?.headers).toEqual({ Authorization: "Bearer ambient-token" });
			return fauxAssistantMessage("summary with bearer auth");
		};
		harness.setResponses([summaryResponse]);

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary with bearer auth");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("uses the standalone compaction request context", async () => {
		const harness = await createHarness({ settings: { compaction: { keepRecentTokens: 1 } } });
		harnesses.push(harness);
		seedCompactableSession(harness);

		const transformContext = vi.fn(async (messages: AgentMessage[]) => messages);
		harness.session.agent.transformContext = transformContext;
		harness.session.agent.sessionId = "active-routing-session";
		harness.session.agent.transport = "websocket";

		let requestContext: TranscriptContext | undefined;
		let requestOptions: SimpleStreamOptions | undefined;
		useSummaryStreamFn(harness, "standalone summary", (context, options) => {
			requestContext = context;
			requestOptions = options;
		});

		await harness.session.compact();

		expect(transformContext).not.toHaveBeenCalled();
		expect(getCurrentSystemPrompt(requestContext?.messages ?? [])).not.toBe(harness.session.agent.state.systemPrompt);
		expect(getCurrentTools(requestContext?.messages ?? [])).toEqual([]);
		// Regression test for #9652: split-turn summaries use a clear Markdown conversation boundary.
		expect(JSON.stringify(requestContext?.messages)).toContain("# Conversation\\n[User]: message to compact");
		expect(requestOptions).toMatchObject({ cacheRetention: "none" });
		expect(requestOptions?.sessionId).not.toBe("active-routing-session");
		expect(requestOptions?.transport).toBeUndefined();
	});

	it("persists usage from pi-generated manual compaction", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		useSummaryStreamFn(harness, "summary from custom stream");

		const result = await harness.session.compact();

		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		expect(result.usage).toEqual(createUsage(10));
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEntries[0]?.type === "compaction" ? compactionEntries[0].usage : undefined).toEqual(
			createUsage(10),
		);
	});

	it("auto-compacts with a custom streamFn when registry auth is absent", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		const getStreamCallCount = useSummaryStreamFn(harness, "auto summary from custom stream");
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await sessionInternals._runAutoCompaction("threshold", false);

		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		const compactionEnd = harness.eventsOfType("compaction_end").at(-1);
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEnd?.result?.estimatedTokensAfter).toBeGreaterThan(0);
		expect(getStreamCallCount()).toBe(1);
	});

	it("notifies extensions when auto-compaction fails", async () => {
		const failedEvents: Array<{
			reason: "manual" | "threshold" | "overflow";
			errorMessage?: string;
			aborted: boolean;
			willRetry: boolean;
			fromExtension: boolean;
		}> = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_compact_failed", async (event) => {
						failedEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		seedCompactableSession(harness);
		harness.session.agent.streamFunction = () => {
			throw new Error("summary generator blew up");
		};
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(sessionInternals._runAutoCompaction("threshold", false)).resolves.toBe(false);

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "threshold",
			aborted: false,
			willRetry: false,
			errorMessage: "Auto-compaction failed: summary generator blew up",
		});
		expect(failedEvents).toEqual([
			expect.objectContaining({
				type: "session_compact_failed",
				reason: "threshold",
				aborted: false,
				willRetry: false,
				fromExtension: false,
				errorMessage: "Auto-compaction failed: summary generator blew up",
			}),
		]);
	});

	it("compacts and resumes after a length stop below the desired output limit", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("completed response"),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: true,
		});
		expect(harness.session.getLastAssistantText()).toBe("completed response");
	});

	// Regression coverage for #8133: model overrides must also apply between assistant turns.
	// Regression coverage for #9740: an oversized trailing tool result must still produce a cut point.
	it.each([false, true])(
		"compacts after an oversized tool result in the same run (model override: %s)",
		async (modelOverride) => {
			const toolResult = `large-tool-result:${"x".repeat(8000)}`;
			const largeTool: AgentTool = {
				name: "large_result",
				label: "Large result",
				description: "Returns enough content to cross the compaction threshold",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: toolResult }], details: {} }),
			};
			const order: string[] = [];
			const observedSettings: unknown[] = [];
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
				settings: {
					compaction: modelOverride
						? {
								enabled: true,
								reserveTokens: 0,
								keepRecentTokens: 20000,
								modelOverrides: { "faux/faux-1": { reserveTokens: 400, keepRecentTokens: 1750 } },
							}
						: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 },
				},
				tools: [largeTool],
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							order.push("compaction");
							observedSettings.push(event.preparation.settings);
							return {
								compaction: {
									summary: "compacted history",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
									details: {},
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			let resumedRequest = "";
			harness.setResponses([
				fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
				fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
				fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
				(context) => {
					order.push("provider");
					resumedRequest = JSON.stringify(context.messages);
					return fauxAssistantMessage("finished after compaction");
				},
			]);

			await harness.session.prompt("seed old history");
			await harness.session.prompt("seed recent history");
			const agentStartsBefore = harness.eventsOfType("agent_start").length;
			await harness.session.prompt("run the large tool");

			expect(order.slice(0, 2)).toEqual(["compaction", "provider"]);
			expect(observedSettings[0]).toEqual({ enabled: true, reserveTokens: 400, keepRecentTokens: 1750 });
			expect(harness.eventsOfType("agent_start")).toHaveLength(agentStartsBefore + 1);
			expect(harness.eventsOfType("compaction_start").at(-1)).toEqual({
				type: "compaction_start",
				reason: "threshold",
			});
			expect(resumedRequest).toContain("compacted history");
			expect(resumedRequest).toContain("large-tool-result");
			expect(harness.session.getLastAssistantText()).toBe("finished after compaction");
		},
	);

	it.each([
		"cutoff",
		"larger threshold",
		"steering",
		"direct follow-up",
		"routed follow-up",
		"routed retry at cutoff",
		"other branch",
		"timestamp rewrite",
		"string rewrite",
		"text rewrite",
		"typed skill",
		"typed template",
		"abort during request projection",
		"abort after refused compaction",
		"abort between cutoff snapshot and steering poll",
		"ordinary Esc abort",
		"local custom and held note",
		"pending cutoff custom command",
		"pending cutoff user command",
		"pending cutoff public steer",
		"pending cutoff public follow-up",
		"pending cutoff session_compact",
		"post-run extension queues",
		"post-run ready follow-up",
		"steer from cutoff notice",
		"resend after every agent_end",
		"steer from held resend",
		"steer from held resend without settle handler",
		"steer from held resend with input handler",
		"steer from held resend handled by input hook",
		"steer from held resend withdrawn during input hook",
		"steer from held resend aborted during input hook",
		"steer from held resend after clearing the queue",
		"steer from held resend withdrawn by a second clear",
		"steer from held resend withdrawn by a second clear while waiting",
		"steer from held resend withdrawn by a second clear after abort then clear",
		"steer from held resend withdrawn by a second clear after clear then abort",
		"withdrawal after the post-run decision",
		"withdrawn RPC steer",
		"unmarked public Agent queues",
		"startup triggers after recorded refusal",
		"terminating batch with novel result",
		"terminating batch with repeated result",
		"post-run controller-injected extension steer",
		"fresh prompt pre-run trigger",
		"typed command before cutoff",
		"callback command before cutoff",
		"extension turn_start",
		"extension agent_end",
		"extension agent_before_settle",
	])(
		// Keep the same request-count-bound provider fixture for the cutoff and its controls.
		"#372 three-file fixture: %s",
		async (scenario) => {
			const control = scenario === "larger threshold";
			const routedRetry = scenario === "routed retry at cutoff";
			const routed = scenario === "routed follow-up" || routedRetry;
			const followUp = scenario === "direct follow-up" || scenario === "routed follow-up";
			const queued = scenario === "steering" || followUp;
			// Follow-up input triggers a new compaction that cuts the saved notice.
			const queuedInput = followUp ? `queued input ${"q".repeat(9000)}` : "queued input";
			const enqueue = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const abortAtProjection = scenario === "abort during request projection";
			const abortAtCompactionEnd =
				scenario === "abort after refused compaction" || scenario === "ordinary Esc abort";
			const abortBeforePoll = scenario === "abort between cutoff snapshot and steering poll";
			const aborting = abortAtProjection || abortAtCompactionEnd || abortBeforePoll;
			const ordinaryAbort = scenario === "ordinary Esc abort";
			const pendingCustom = scenario === "pending cutoff custom command";
			const pendingUser = scenario === "pending cutoff user command";
			const pendingCommand = pendingCustom || pendingUser;
			const publicQueue =
				scenario === "pending cutoff public steer"
					? "steer"
					: scenario === "pending cutoff public follow-up"
						? "followUp"
						: undefined;
			const compactHook = scenario === "pending cutoff session_compact";
			const postRunQueue = scenario === "post-run extension queues";
			const readyFollowUp = scenario === "post-run ready follow-up";
			const steerFromNotice = scenario === "steer from cutoff notice";
			const steerFromHeld = scenario.startsWith("steer from held resend");
			const handledSteer = scenario === "steer from held resend handled by input hook";
			const abortHeldFlush = scenario === "steer from held resend aborted during input hook";
			const secondClearWhileWaiting =
				scenario === "steer from held resend withdrawn by a second clear while waiting";
			const abortThenClear =
				scenario === "steer from held resend withdrawn by a second clear after abort then clear";
			const clearThenAbort =
				scenario === "steer from held resend withdrawn by a second clear after clear then abort";
			const cancelledSteer =
				abortHeldFlush ||
				secondClearWhileWaiting ||
				scenario === "steer from held resend withdrawn during input hook";
			const secondClear =
				abortThenClear || clearThenAbort || scenario === "steer from held resend withdrawn by a second clear";
			const clearThenSteer = secondClear || scenario === "steer from held resend after clearing the queue";
			const withdrawAfterDecision = scenario === "withdrawal after the post-run decision";
			const withdrawRpcSteer = scenario === "withdrawn RPC steer";
			const steerMayResume = steerFromHeld && !handledSteer && !cancelledSteer && !secondClear;
			const enteredInput = Promise.withResolvers<void>();
			const finishInput = Promise.withResolvers<void>();
			const resendOnEnd = scenario === "resend after every agent_end" || steerFromHeld;
			const rawQueues = scenario === "unmarked public Agent queues";
			const startupAfterRefusal = scenario === "startup triggers after recorded refusal";
			const terminating = scenario.startsWith("terminating batch");
			const novelTerminating = scenario === "terminating batch with novel result";
			const injected = scenario === "post-run controller-injected extension steer";
			const inputHost = injected ? new TestInputController() : undefined;
			let repeatResult: ToolResultMessage["content"] = [];
			const pendingExtension = pendingCommand || publicQueue !== undefined || compactHook || postRunQueue;
			const preRunTrigger = scenario === "fresh prompt pre-run trigger";
			const localNote = scenario === "local custom and held note" || pendingExtension || preRunTrigger;
			const endAtCutoff = localNote || readyFollowUp || steerFromNotice || resendOnEnd || terminating || injected;
			const typedCommand = scenario === "typed command before cutoff";
			const callbackCommand = scenario === "callback command before cutoff";
			const beforeCutoff = typedCommand || callbackCommand;
			const postRunTrigger = "forwarded local trigger";
			let forwardedFromCallback = false;
			let localDisposition: string | undefined;
			const extensionSubmission = scenario.startsWith("extension ");
			let extensionSends = 0;
			let attempts = 0;
			let settleRequests = 0;
			let endResends = 0;
			const retryRoutes: string[] = [];
			const harness = await createHarness({
				models: [
					{ id: "faux-1", contextWindow: 5500, maxTokens: 100 },
					...(routedRetry ? [{ id: "faux-small", contextWindow: 3000, maxTokens: 100 }] : []),
				],
				settings: {
					compaction: { keepRecentTokens: 2100, reserveTokens: control ? 0 : 2500 },
					...(routedRetry ? { retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 } } : {}),
				},
				inputController: inputHost,
				initialActiveToolNames: terminating ? ["read", "write", "end_read"] : ["read", "write"],
				extensionFactories: [
					(pi) => {
						if (scenario === "steer from held resend with input handler") pi.on("input", () => undefined);
						if (handledSteer || cancelledSteer)
							pi.on("input", async ({ text }) => {
								if (text !== "steer from held context") return;
								if (handledSteer) return { action: "handled" };
								enteredInput.resolve();
								await finishInput.promise;
							});
						if (terminating) {
							pi.registerTool({
								name: "end_read",
								label: "Terminating read",
								description: "Return a result and end the run",
								parameters: Type.Object({}),
								execute: async () => ({
									content: novelTerminating
										? [{ type: "text", text: "new terminating result" }]
										: repeatResult,
									details: {},
									terminate: true,
								}),
							});
						}
						if (pendingCommand || compactHook || beforeCutoff) {
							pi.registerCommand("forward372", {
								handler: async (text) => {
									if (pendingCustom || compactHook) {
										pi.sendMessage(
											{ customType: "live", content: text, display: true },
											{ triggerTurn: true },
										);
									} else {
										// Use the local extension send path directly so the fixture can await delivery or queuing.
										await harness.session.sendUserMessage(text, { deliverAs: "steer" });
									}
								},
							});
						}
						if (routed) {
							pi.registerVirtualModel({
								provider: "router",
								id: "auto",
								name: "Auto",
								contextWindow: 5500,
								thinkingLevels: ["low"],
								route: (request, ctx) => {
									const id = routedRetry && request.reason === "retry" ? "faux-small" : "faux-1";
									if (request.reason === "retry") retryRoutes.push(id);
									return { model: ctx.modelRegistry.find("faux", id)!, thinkingLevel: "off" };
								},
							});
						}
						if (routedRetry) {
							pi.on("turn_end", ({ message }) => {
								if (retryRoutes.length || message.role !== "assistant" || message.stopReason !== "error")
									return;
								// The smaller retry route can compact the new note without seeing new tool output.
								pi.sendMessage({ customType: "retry context", content: "x".repeat(5000), display: false });
							});
						}
						pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
							attempts++;
							if (postRunQueue && attempts === 4) {
								await harness.session.sendCustomMessage(
									{ customType: "precut-extension", content: "queued custom", display: true },
									{ triggerTurn: true, deliverAs: "steer" },
								);
								await harness.session.followUp("queued extension user", undefined, { source: "extension" });
								await harness.session.sendCustomMessage(
									{ customType: "held", content: "local note", display: true },
									{ deliverAs: "nextTurn" },
								);
							}
							if (readyFollowUp && attempts === 4) {
								await harness.session.followUp("ready user follow-up");
								await harness.session.sendCustomMessage(
									{ customType: "queued-follow", content: "queued extension follow-up", display: true },
									{ triggerTurn: true, deliverAs: "followUp" },
								);
							}
							if (attempts === (ordinaryAbort ? 1 : 4) && (queued || abortAtCompactionEnd || abortBeforePoll)) {
								enqueue.resolve();
								await release.promise;
							}
							return { compaction: { summary: "Earlier context compacted", firstKeptEntryId, tokensBefore } };
						});
						if (preRunTrigger || startupAfterRefusal)
							pi.on("before_agent_start", (event) => {
								if (event.messageType === "user" && event.prompt === "real user work") {
									if (startupAfterRefusal) harness.session.clearQueue();
									pi.sendMessage(
										{ customType: "pre-run", content: "queued at startup", display: true },
										{ triggerTurn: true },
									);
									if (startupAfterRefusal)
										pi.sendUserMessage("user-role startup trigger", { deliverAs: "steer" });
								}
							});
						if (compactHook)
							pi.on("session_compact", async ({ reason }) => {
								if (reason !== "threshold" || attempts !== 4) return;
								pi.sendMessage(
									{ customType: "held", content: "local note", display: true },
									{ deliverAs: "nextTurn" },
								);
								await harness.session.prompt(`/forward372 ${postRunTrigger}`);
							});
						if (resendOnEnd || injected)
							pi.on("agent_end", () => {
								if (++endResends > (steerFromHeld ? 2 : 3)) return; // Bound the witness even if the hold is broken.
								if (injected && endResends === 1) return;
								pi.sendMessage(
									{ customType: "resend-on-end", content: `resend ${endResends}`, display: true },
									{ triggerTurn: true, deliverAs: "followUp" },
								);
							});
						if (injected)
							pi.on("turn_end", ({ message }) => {
								if (message.timestamp !== Number.MAX_SAFE_INTEGER) return;
								pi.sendMessage(
									{ customType: "injected-extension", content: "injected at turn end", display: true },
									{ triggerTurn: true, deliverAs: "steer" },
								);
							});
						if (scenario !== "steer from held resend without settle handler")
							pi.on("agent_before_settle", async (event) => {
								if ((steerFromNotice || terminating) && settleRequests++ === 0) {
									return {
										entries: steerFromNotice
											? [
													...event.entries,
													{
														type: "custom_message",
														customType: "settle-reminder",
														content: "one more turn",
														display: false,
													},
												]
											: event.entries,
										continue: true,
									};
								}
								if (!forwardedFromCallback && (pendingUser || callbackCommand || publicQueue)) {
									forwardedFromCallback = true;
									if (publicQueue) {
										pi.sendMessage(
											{ customType: "held", content: "local note", display: true },
											{ deliverAs: "nextTurn" },
										);
										localDisposition = await harness.session[publicQueue](postRunTrigger, undefined, {
											source: "extension",
										});
									} else if (pendingUser) {
										await harness.session.sendCustomMessage(
											{ customType: "held", content: "local note", display: true },
											{ deliverAs: "nextTurn" },
										);
										await harness.session.prompt(`/forward372 ${postRunTrigger}`);
									} else {
										await harness.session.sendUserMessage("/forward372 extension callback input", {
											expandPromptTemplates: true,
										});
									}
								}
								if (scenario === "cutoff" && settleRequests++ === 0) return { continue: true };
							});
						pi.on("context", async (event) => {
							if (abortAtProjection && attempts === 4) {
								enqueue.resolve();
								await release.promise;
							}
							const messages = event.messages.map((message) => {
								if (message.role !== "user" || getMessageText(message) !== "fresh input") return message;
								if (scenario === "timestamp rewrite") return { ...message, timestamp: 0 };
								if (scenario === "string rewrite") return { ...message, content: "fresh input" };
								if (scenario === "text rewrite") return { ...message, content: "substituted by context" };
								return message;
							});
							return { messages };
						});
						const continueFromExtension = () => {
							if (attempts === 4 && extensionSends++ === 0)
								pi.sendUserMessage("extension successor", { deliverAs: "followUp" });
						};
						if (scenario === "extension turn_start") pi.on("turn_start", continueFromExtension);
						if (scenario === "extension agent_end") pi.on("agent_end", continueFromExtension);
						if (scenario === "extension agent_before_settle") pi.on("agent_before_settle", continueFromExtension);
					},
				],
			});
			harnesses.push(harness);
			if (injected) {
				const finish = harness.session.agent.finishTurn;
				harness.session.agent.finishTurn = async (turn, signal) => {
					if (turn.message.timestamp === Number.MAX_SAFE_INTEGER) return { action: "end" };
					const decision = await finish?.(turn, signal);
					return decision ?? undefined;
				};
			}
			if (readyFollowUp) harness.session.agent.followUpMode = "all";
			if (routed) {
				const runtime = harness.session.modelRuntime;
				harness.session.agent.streamFunction = (model, context, options) =>
					runtime.streamSimple(model, context, options);
				await harness.session.setModel(runtime.getModel("router", "auto")!);
			}
			const files = ["alpha", "beta", "gamma"];
			for (const file of files)
				writeFileSync(join(harness.tempDir, `${file}.txt`), `marker-${file} ${"x".repeat(4000)}`);
			const target = join(harness.tempDir, "answer.txt");
			const compactionsAtRequest: number[] = [];
			const seenAtRequest: string[][] = [];
			const usersAtRequest: string[][] = [];
			const notices = () =>
				harness
					.eventsOfType("message_end")
					.flatMap(({ message }) =>
						message.role === "custom" && message.customType === COMPACTION_CUTOFF_MESSAGE_TYPE ? [message] : [],
					);
			let fresh = false;
			// Older timestamps exercise the stale-usage guard deterministically after compaction.
			const timestamp = 1000;
			const transientError = () =>
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error", timestamp });
			const respond = (context: TranscriptContext) => {
				compactionsAtRequest.push(harness.eventsOfType("compaction_end").filter((event) => event.result).length);
				const results = context.messages.filter((message) => message.role === "toolResult");
				if (terminating && compactionsAtRequest.length === 2) repeatResult = results[0].content;
				const visible = files.filter((file) =>
					results.some((message) =>
						message.content.some((part) => part.type === "text" && part.text.startsWith(`marker-${file} `)),
					),
				);
				seenAtRequest.push(visible);
				const users = context.messages.filter((message) => message.role === "user").map(getMessageText);
				usersAtRequest.push(users);
				if (beforeCutoff && compactionsAtRequest.length === 5)
					return fauxAssistantMessage("seed complete", { timestamp });
				if (beforeCutoff && compactionsAtRequest.at(-1) === 6)
					return fauxAssistantMessage("fresh command answer", { timestamp });
				if (routedRetry && compactionsAtRequest.length === 6) return transientError();
				if (endAtCutoff && compactionsAtRequest.length === 6) {
					const options = { timestamp: Number.MAX_SAFE_INTEGER };
					return terminating
						? fauxAssistantMessage([fauxText("x".repeat(4000)), fauxToolCall("end_read", {})], {
								...options,
								stopReason: "toolUse",
							})
						: fauxAssistantMessage(`final answer ${"x".repeat(4000)}`, options);
				}
				if (users.includes(queuedInput)) return fauxAssistantMessage("queued answer", { timestamp });
				if (endAtCutoff && !localNote)
					return compactionsAtRequest.length > 6
						? fauxAssistantMessage("continued answer", { timestamp })
						: fauxAssistantMessage(
								fauxToolCall("read", {
									path: `${files.find((file) => !visible.includes(file)) ?? "alpha"}.txt`,
								}),
								{ stopReason: "toolUse", timestamp },
							);
				if (users.includes("other branch input")) return fauxAssistantMessage("branch answer", { timestamp });
				// The expanded skill includes its path and can change how many requests fit between cuts.
				if (
					fresh &&
					(scenario === "typed skill" ? compactionsAtRequest.at(-1) === 7 : compactionsAtRequest.length === 10)
				)
					return fauxAssistantMessage("fresh answer", { timestamp });
				if (results.some((message) => message.toolName === "write"))
					return fauxAssistantMessage("done", { timestamp });
				if (compactionsAtRequest.length === 12) return fauxAssistantMessage("script bound reached", { timestamp });
				const missing = files.find((file) => !visible.includes(file));
				return fauxAssistantMessage(
					missing
						? fauxToolCall("read", { path: `${missing}.txt` })
						: fauxToolCall("write", { path: "answer.txt", content: "all three markers" }),
					{ stopReason: "toolUse", timestamp },
				);
			};
			harness.setResponses(Array.from({ length: 12 }, () => respond));

			let abort: Promise<void> | undefined;
			if (abortAtCompactionEnd)
				harness.session.subscribe((event) => {
					if (event.type === "compaction_end" && event.result && attempts === (ordinaryAbort ? 1 : 4))
						abort = harness.session.abort();
				});
			const snapshotReady = Promise.withResolvers<void>();
			const resumePoll = Promise.withResolvers<void>();
			if (abortBeforePoll) {
				const prepare = harness.session.agent.prepareNextTurnWithContext!;
				harness.session.agent.prepareNextTurnWithContext = async (turn, signal) => {
					const snapshot = await prepare(turn, signal);
					if (attempts === 4) {
						snapshotReady.resolve();
						await resumePoll.promise;
					}
					return snapshot;
				};
			}
			let pendingSubmission: Promise<void> | undefined;
			if (pendingCustom) {
				harness.session.subscribe((event) => {
					if (event.type !== "compaction_end" || !event.result || attempts !== 4) return;
					void harness.session.sendCustomMessage(
						{ customType: "held", content: "local note", display: true },
						{ deliverAs: "nextTurn" },
					);
					pendingSubmission = harness.session.prompt(`/forward372 ${postRunTrigger}`);
				});
			}
			let noticeSteer: Promise<unknown> | undefined;
			let latePrompt: Promise<void> | undefined;
			let withdrawn: ReturnType<Harness["session"]["clearQueue"]> | undefined;
			if (withdrawAfterDecision)
				harness.session.subscribe((event) => {
					if (event.type === "agent_end" && notices().length && !latePrompt) {
						latePrompt = harness.session.agent
							.waitForIdle()
							.then(() => harness.session.prompt("withdraw after decision", { streamingBehavior: "steer" }));
					}
					if (event.type === "queue_update" && event.steering.includes("withdraw after decision")) {
						queueMicrotask(() => {
							withdrawn = harness.session.clearQueue();
						});
					}
				});
			let rawSubs = 0;
			let resumeRaw = false;
			const callsAtStart: number[] = [];
			if (rawQueues)
				harness.session.subscribe((event) => {
					if (event.type !== "agent_end" || resumeRaw || notices().length === 0 || ++rawSubs > 2) return;
					for (const behavior of ["steer", "followUp"] as const) {
						harness.session.agent[behavior]({
							role: "custom",
							customType: "raw-sdk",
							content: `raw ${behavior}`,
							display: true,
							timestamp,
						});
					}
				});
			if (steerFromNotice || steerFromHeld)
				harness.session.subscribe((event) => {
					if (event.type === "agent_start") callsAtStart.push(harness.faux.state.callCount);
					if (event.type !== "message_end" || event.message.role !== "custom" || noticeSteer) return;
					if (steerFromNotice && event.message.customType === COMPACTION_CUTOFF_MESSAGE_TYPE) {
						noticeSteer = harness.session.steer("steer from the notice");
					} else if (
						steerFromHeld &&
						event.message.customType === "resend-on-end" &&
						event.message.content === "resend 2"
					) {
						if (abortThenClear) abort = harness.session.abort();
						if (clearThenSteer) withdrawn = harness.session.clearQueue();
						if (clearThenAbort) abort = harness.session.abort();
						noticeSteer = harness.session.steer("steer from held context");
						if (secondClear) expect(harness.session.clearQueue()).toEqual({ steering: [], followUp: [] });
					}
				});
			const initial = "Read alpha, beta and gamma before writing the answer.";
			const run = harness.session.prompt(initial);
			if (queued || aborting) {
				await Promise.race([
					enqueue.promise,
					run.then(() => {
						throw new Error("run ended before fourth compaction");
					}),
				]);
				try {
					if (!ordinaryAbort)
						await harness.session.prompt(queuedInput, {
							streamingBehavior: followUp || aborting ? "followUp" : "steer",
						});
					if (aborting) await harness.session.steer("late steering on abort");
					if (abortAtProjection) abort = harness.session.abort();
				} finally {
					release.resolve();
				}
			}
			if (abortBeforePoll) {
				try {
					await Promise.race([
						snapshotReady.promise,
						run.then(() => {
							throw new Error("run ended before the cutoff snapshot");
						}),
					]);
					abort = harness.session.abort();
				} finally {
					resumePoll.resolve();
				}
			}
			if (cancelledSteer) {
				await Promise.race([
					enteredInput.promise,
					run.then(() => {
						throw new Error("Run settled before the input hook");
					}),
				]);
				const originalSteer = noticeSteer;
				try {
					if (abortHeldFlush) await harness.session.abort();
					else {
						withdrawn = harness.session.clearQueue();
						if (secondClearWhileWaiting) {
							noticeSteer = harness.session.steer("replacement from held context");
							expect(harness.session.clearQueue()).toEqual({ steering: [], followUp: [] });
						}
					}
					await run;
				} finally {
					finishInput.resolve();
				}
				if (secondClearWhileWaiting) expect(await originalSteer).toBe("handled");
			}
			await run;
			await abort;
			if (abortHeldFlush || abortThenClear || clearThenAbort)
				expect(harness.eventsOfType("agent_settled")).toMatchObject([{ aborted: true }]);
			await pendingSubmission;
			if (inputHost) await inputHost.waitForIdle();
			if (beforeCutoff) {
				if (typedCommand) {
					expect(harness.session.getLastAssistantText()).toBe("seed complete");
					expect(notices()).toHaveLength(0);
					await harness.session.prompt("/forward372 new command input");
					expect(usersAtRequest[5]).toContain("new command input");
				} else expect(usersAtRequest[5]).toContain("extension callback input");
				expect(harness.session.getLastAssistantText()).not.toBe("fresh command answer");
				expect(notices()).toHaveLength(1);
				return;
			}
			if (ordinaryAbort) {
				expect(abort).toBeDefined();
				const [steer, stopped] = harness.sessionManager.getEntries().slice(-2);
				expect(steer).toMatchObject({
					type: "message",
					message: { role: "user", content: [{ type: "text", text: "late steering on abort" }] },
				});
				expect(stopped).toMatchObject({
					type: "message",
					message: { role: "assistant", stopReason: "aborted" },
				});
				expect(harness.session.clearQueue()).toEqual({ steering: [], followUp: [] });
				expect(harness.eventsOfType("turn_end")).toHaveLength(harness.eventsOfType("turn_start").length);
				expect(notices()).toHaveLength(0);
				return;
			}
			if (aborting) {
				expect(abort).toBeDefined();
				expect(compactionsAtRequest).toEqual([0, 0, 0, 1, 2, 3]);
				expect(harness.session.clearQueue()).toEqual({
					steering: ["late steering on abort"],
					followUp: [queuedInput],
				});
				expect(
					harness.sessionManager
						.getEntries()
						.filter(
							(entry) =>
								entry.type === "message" &&
								entry.message.role === "user" &&
								[queuedInput, "late steering on abort"].includes(getMessageText(entry.message)),
						),
				).toHaveLength(0);
				return;
			}

			if (routedRetry) {
				const retryStarts = () => harness.eventsOfType("auto_retry_start").map(({ attempt }) => attempt);
				const retryEnds = () => harness.eventsOfType("auto_retry_end");
				expect(retryRoutes).toEqual(["faux-small"]);
				expect(compactionsAtRequest).toEqual([0, 0, 0, 1, 2, 3]);
				expect(harness.eventsOfType("compaction_end").filter(({ result }) => result)).toHaveLength(4);
				expect(notices()).toHaveLength(1);
				expect(retryStarts()).toEqual([1]);
				expect(retryEnds()).toMatchObject([{ success: false, attempt: 1 }]);
				expect(harness.session.retryAttempt).toBe(0);

				harness.setResponses([fauxAssistantMessage("fresh answer")]);
				await harness.session.prompt("Answer without tools.");
				expect(harness.session.getLastAssistantText()).toBe("fresh answer");
				expect(retryEnds()).toHaveLength(1);

				harness.setResponses([transientError(), transientError(), fauxAssistantMessage("recovered")]);
				await harness.session.prompt("Try again.");
				expect(harness.session.getLastAssistantText()).toBe("recovered");
				expect(retryStarts()).toEqual([1, 1, 2]);
				expect(retryEnds()).toMatchObject([
					{ success: false, attempt: 1 },
					{ success: true, attempt: 2 },
				]);
				return;
			}

			if (postRunQueue) {
				const entries = harness.sessionManager.getEntries();
				const custom = entries.filter((entry) => entry.type === "custom_message");
				const userMessages = entries.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user" ? [getMessageText(entry.message)] : [],
				);
				expect(harness.eventsOfType("agent_start")).toHaveLength(2);
				expect(harness.faux.state.callCount).toBe(6);
				expect(userMessages).toEqual([initial, "queued extension user"]);
				expect(custom.filter(({ customType }) => customType === "precut-extension")).toHaveLength(1);
				expect(custom.filter(({ customType }) => customType === "held")).toHaveLength(0);
				expect(notices()).toHaveLength(1);
				expect(harness.session.clearQueue()).toEqual({ steering: [], followUp: [] });
				let served: string[] | undefined;
				harness.setResponses([
					(context) => {
						served = context.messages.filter(({ role }) => role === "user").map(getMessageText);
						return fauxAssistantMessage("local user answer", { timestamp });
					},
				]);
				await harness.session.prompt("real user work");
				expect(served?.filter((text) => text === "local note")).toHaveLength(1);
				expect(harness.session.getLastAssistantText()).toBe("local user answer");
				return;
			}

			if (endAtCutoff && !localNote) {
				const resumes = readyFollowUp || steerFromNotice || steerMayResume || novelTerminating;
				expect(harness.faux.state.callCount).toBe(resumes ? 7 : 6);
				expect(harness.eventsOfType("agent_start")).toHaveLength(steerFromNotice || steerMayResume ? 3 : 2);
				expect(harness.eventsOfType("compaction_end").filter(({ result }) => result)).toHaveLength(4);
				expect(notices()).toHaveLength(readyFollowUp || novelTerminating ? 0 : 1);
				if (resumes) expect(harness.session.getLastAssistantText()).toBe("continued answer");
				if (handledSteer || cancelledSteer || secondClear) {
					if (secondClear || secondClearWhileWaiting) expect(withdrawn).toEqual({ steering: [], followUp: [] });
					expect(await noticeSteer).toBe("handled");
					expect(harness.session.pendingMessageCount).toBe(0);
				}
				if (steerFromNotice || steerMayResume) {
					expect(await noticeSteer).toBe("queued");
					if (clearThenSteer) expect(withdrawn).toEqual({ steering: [], followUp: [] });
					expect(callsAtStart).toEqual([0, 6, 6]);
					const text = steerFromHeld ? "steer from held context" : "steer from the notice";
					expect(usersAtRequest[6].filter((input) => input === text)).toHaveLength(1);
					expect(harness.session.pendingMessageCount).toBe(0);
				}
				if (readyFollowUp) {
					expect(usersAtRequest[6]).toContain("ready user follow-up");
					expect(usersAtRequest[6]).toContain("queued extension follow-up");
				}
				const custom = harness.sessionManager.getEntries().filter((entry) => entry.type === "custom_message");
				if (resendOnEnd || injected) expect(endResends).toBe(steerMayResume ? 3 : 2);
				if (resendOnEnd)
					expect(
						custom.filter((entry) => entry.customType === "resend-on-end").map(({ content }) => content),
					).toEqual(["resend 1", "resend 2"]);
				if (injected) {
					expect(custom.filter((entry) => entry.customType === "injected-extension")).toHaveLength(1);
					expect(custom.filter((entry) => entry.customType === "resend-on-end")).toHaveLength(1);
					const action = inputHost!.actions.find(
						({ input }) => input.type === "custom" && input.message.customType === "injected-extension",
					);
					expect(action?.state).toBe("completed");
					expect(action?.delivered.settled).toBe(true);
				}
				return;
			}

			if (localNote) {
				expect(harness.faux.state.callCount).toBe(6);
				expect(harness.eventsOfType("compaction_end").filter(({ result }) => result)).toHaveLength(4);
				if (!pendingExtension) {
					await harness.session.sendCustomMessage(
						{ customType: "held", content: "local note", display: true },
						{ deliverAs: "nextTurn" },
					);
					expect(harness.eventsOfType("agent_start")).toHaveLength(1);
					expect(harness.faux.state.callCount).toBe(6);
					if (!preRunTrigger)
						await harness.session.sendCustomMessage(
							{ customType: "live", content: "local trigger", display: true },
							{ triggerTurn: true },
						);
				}
				const entries = () => harness.sessionManager.getEntries();
				expect(harness.faux.state.callCount).toBe(6);
				expect(harness.eventsOfType("agent_start")).toHaveLength(preRunTrigger ? 1 : 2);
				expect(harness.eventsOfType("turn_start")).toHaveLength(preRunTrigger ? 6 : 7);
				expect(
					entries().filter((entry) =>
						pendingUser || publicQueue
							? entry.type === "message" &&
								entry.message.role === "user" &&
								getMessageText(entry.message) === postRunTrigger
							: entry.type === "custom_message" && entry.customType === "live",
					),
				).toHaveLength(preRunTrigger ? 0 : 1);
				if (publicQueue) {
					expect(localDisposition).toBe("queued");
					expect(await harness.session[publicQueue]("already held", undefined, { source: "extension" })).toBe(
						"handled",
					);
					expect(
						entries().filter(
							(entry) =>
								entry.type === "message" &&
								entry.message.role === "user" &&
								getMessageText(entry.message) === "already held",
						),
					).toHaveLength(1);
					expect(harness.eventsOfType("agent_start")).toHaveLength(2);
				}
				expect(
					entries().filter((entry) => entry.type === "custom_message" && entry.customType === "held"),
				).toHaveLength(pendingExtension || preRunTrigger ? 0 : 1);
				expect(notices()).toHaveLength(preRunTrigger ? 0 : 1);
				let served: string[] | undefined;
				harness.setResponses([
					(context) => {
						served = context.messages.filter(({ role }) => role === "user").map(getMessageText);
						return fauxAssistantMessage("local user answer", { timestamp: 1000 });
					},
				]);
				await harness.session.prompt("real user work");
				expect(harness.session.getLastAssistantText()).toBe("local user answer");
				expect(served?.filter((text) => text === "local note")).toHaveLength(1);
				expect(served?.filter((text) => text === "real user work")).toHaveLength(1);
				expect(harness.faux.state.callCount).toBe(7);
				if (preRunTrigger) {
					expect(notices()).toHaveLength(0);
					const input = served!.indexOf("real user work");
					expect(served!.indexOf("queued at startup")).toBeGreaterThan(input);
				}
				return;
			}

			if (withdrawAfterDecision) {
				await latePrompt;
				expect(withdrawn).toEqual({ steering: ["withdraw after decision"], followUp: [] });
				expect(harness.eventsOfType("agent_start")).toHaveLength(1);
				expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
				expect(harness.faux.state.callCount).toBe(6);
				expect(notices()).toHaveLength(1);
				return;
			}

			if (withdrawRpcSteer) {
				expect(notices()).toHaveLength(1);
				expect(await harness.session.steer("withdrawn RPC input", undefined, { source: "rpc" })).toBe("queued");
				expect(harness.session.clearQueue()).toEqual({ steering: ["withdrawn RPC input"], followUp: [] });
				await harness.session.sendCustomMessage(
					{ customType: "after-withdrawal", content: "extension context", display: true },
					{ triggerTurn: true },
				);
				expect(harness.eventsOfType("agent_start")).toHaveLength(1);
				expect(harness.faux.state.callCount).toBe(6);
				expect(
					harness.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "after-withdrawal"),
				).toHaveLength(1);
				return;
			}

			if (rawQueues || startupAfterRefusal) {
				expect(notices()).toHaveLength(1);
				expect(harness.faux.state.callCount).toBe(6);
				expect(harness.eventsOfType("agent_end")).toHaveLength(1);
				if (startupAfterRefusal) harness.session.agent.steeringMode = "all";
				if (rawQueues) {
					expect(rawSubs).toBe(1);
					expect(
						harness.sessionManager
							.getEntries()
							.filter((entry) => entry.type === "custom_message" && entry.customType === "raw-sdk"),
					).toHaveLength(0);
					resumeRaw = true;
				}
				const resumed: string[][] = [];
				const answer = ({ messages }: TranscriptContext) => {
					resumed.push(messages.filter(({ role }) => role === "user").map(getMessageText));
					return fauxAssistantMessage("resumed answer", { timestamp });
				};
				harness.setResponses(rawQueues ? [answer, answer] : [answer]);
				await harness.session.prompt("real user work");
				expect(harness.session.getLastAssistantText()).toBe("resumed answer");
				expect(harness.eventsOfType("agent_end")).toHaveLength(2);
				expect(harness.faux.state.callCount).toBe(rawQueues ? 8 : 7);
				const afterPrompt = resumed[0].slice(resumed[0].indexOf("real user work") + 1);
				if (rawQueues) {
					expect(afterPrompt).toContain("raw steer");
					expect(resumed[1].filter((input) => input === "raw followUp")).toHaveLength(1);
					expect(
						harness.sessionManager
							.getEntries()
							.filter((entry) => entry.type === "custom_message" && entry.customType === "raw-sdk"),
					).toHaveLength(2);
				} else {
					expect(afterPrompt).toContain("queued at startup");
					expect(afterPrompt).toContain("user-role startup trigger");
				}
				return;
			}

			const writes = harness.eventsOfType("tool_execution_end").filter((event) => event.toolName === "write");
			expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
			if (control) {
				expect(writes).toHaveLength(1);
				expect(readFileSync(target, "utf8")).toBe("all three markers");
				expect(harness.session.getLastAssistantText()).toBe("done");
				expect(compactionsAtRequest).toEqual([0, 0, 0, 0, 0]);
				expect(notices()).toEqual([]);
				return;
			}
			expect(writes).toHaveLength(0);
			expect(existsSync(target)).toBe(false);
			expect(seenAtRequest.slice(0, 6)).toEqual([
				[],
				["alpha"],
				["alpha", "beta"],
				["beta", "gamma"],
				["alpha", "gamma"],
				["alpha", "beta"],
			]);
			expect(compactionsAtRequest).toEqual(queued ? [0, 0, 0, 1, 2, 3, followUp ? 5 : 4] : [0, 0, 0, 1, 2, 3]);
			expect(usersAtRequest.filter((users) => users.includes(queuedInput))).toHaveLength(queued ? 1 : 0);
			expect(notices()).toHaveLength(scenario === "steering" ? 0 : 1);
			if (queued) {
				expect(harness.session.getLastAssistantText()).toBe("queued answer");
				expect(harness.session.pendingMessageCount).toBe(0);
				if (followUp) expect(usersAtRequest[6]).toContain(getMessageText(notices()[0]));
				return;
			}
			if (scenario === "other branch") {
				const originalPrompt = harness.sessionManager
					.getEntries()
					.find((entry) => entry.type === "message" && entry.message.role === "user");
				if (!originalPrompt) throw new Error("missing original prompt entry");
				await harness.session.navigateTree(originalPrompt.id);
				await harness.session.prompt("other branch input");
				expect(usersAtRequest[6]).toContain("other branch input");
				expect(usersAtRequest[6]).not.toContain(getMessageText(notices()[0]));
				expect(harness.session.getLastAssistantText()).toBe("branch answer");
				return;
			}
			if (extensionSubmission) {
				expect(
					harness.sessionManager
						.getEntries()
						.filter(
							(entry) =>
								entry.type === "message" &&
								entry.message.role === "user" &&
								getMessageText(entry.message) === "extension successor",
						),
				).toHaveLength(1);
				expect(harness.session.pendingMessageCount).toBe(0);
			}
			if (scenario === "cutoff") expect(settleRequests).toBe(1);
			expect(notices()[0].display).toBe(true);
			expect(
				harness.sessionManager
					.getEntries()
					.filter(
						(entry) => entry.type === "custom_message" && entry.customType === COMPACTION_CUTOFF_MESSAGE_TYPE,
					),
			).toHaveLength(1);
			fresh = true;
			let freshInput = "fresh input";
			let visibleInput = scenario === "text rewrite" ? "substituted by context" : freshInput;
			if (scenario === "typed skill") {
				const filePath = join(harness.tempDir, "skill.md");
				const body = "Skill instructions.";
				writeFileSync(filePath, body);
				vi.spyOn(harness.session.resourceLoader, "getSkills").mockReturnValue({
					skills: [
						{
							name: "fresh",
							description: "New task skill",
							filePath,
							baseDir: harness.tempDir,
							disableModelInvocation: false,
							sourceInfo: createSyntheticSourceInfo(filePath, { source: "local", scope: "project" }),
						},
					],
					diagnostics: [],
				});
				freshInput = "/skill:fresh fresh input";
				visibleInput = `<skill name="fresh" location="${filePath}">\nReferences are relative to ${harness.tempDir}.\n\n${body}\n</skill>\n\nfresh input`;
			} else if (scenario === "typed template") {
				const filePath = join(harness.tempDir, "fresh.md");
				vi.spyOn(harness.session.resourceLoader, "getPrompts").mockReturnValue({
					prompts: [
						{
							name: "fresh",
							description: "New task template",
							content: "Template instructions: $1 $2",
							filePath,
							sourceInfo: createSyntheticSourceInfo(filePath, { source: "local", scope: "project" }),
						},
					],
					diagnostics: [],
				});
				freshInput = "/fresh fresh input";
				visibleInput = "Template instructions: fresh input";
			}
			await harness.session.prompt(freshInput);
			expect(usersAtRequest[6]).toContain(getMessageText(notices()[0]));
			expect(usersAtRequest[6].filter((text) => text === visibleInput)).toHaveLength(1);
			// The final response follows the fourth resumption compaction. Without a fresh output history,
			// the old results cannot restore the budget and the final response is refused.
			if (scenario === "typed skill") expect(compactionsAtRequest.at(-1)).toBe(7);
			else expect(compactionsAtRequest.slice(6)).toEqual([4, 5, 6, 7]);
			expect(harness.session.getLastAssistantText()).toBe("fresh answer");
			expect(notices()).toHaveLength(1);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(2);
		},
	);

	it.each(["new output", ""])("#372 shared tool-call ID counts only the current result (%j)", async (current) => {
		const padded = "x".repeat(14_000);
		const call = (value: string, id?: string) => fauxToolCall("page", { value }, { id });
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 5500, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 2100, reserveTokens: 2500 } },
			initialActiveToolNames: ["page"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "page",
						label: "Page",
						description: "Return a page",
						parameters: Type.Object({ value: Type.String() }),
						execute: async (_id, { value }) => ({ content: [{ type: "text", text: value }], details: {} }),
					});
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "Earlier context compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harnesses.push(harness);
		const seenShared: string[][] = [];
		const toolUse = { stopReason: "toolUse", timestamp: 1000 } as const;
		harness.setResponses([
			fauxAssistantMessage(call("old output", "shared"), toolUse),
			fauxAssistantMessage("first prompt complete", { timestamp: 1000 }),
			fauxAssistantMessage(call(current, "shared"), toolUse),
			...Array.from({ length: 3 }, () => (context: TranscriptContext) => {
				seenShared.push(
					context.messages
						.filter((message) => message.role === "toolResult" && message.toolCallId === "shared")
						.map(getMessageText),
				);
				return fauxAssistantMessage([fauxText(padded), call("")], toolUse);
			}),
			fauxAssistantMessage("second prompt complete", { timestamp: 1000 }),
		]);
		await harness.session.prompt("Read an old page.");
		await harness.session.prompt("Read a new page.");
		expect(seenShared).toEqual([["old output", current], [], []]);
		expect(harness.faux.state.callCount).toBe(current ? 7 : 6);
		if (current) expect(harness.session.getLastAssistantText()).toBe("second prompt complete");
		expect(
			harness.eventsOfType("compaction_end").filter(({ reason, result }) => reason === "threshold" && result),
		).toHaveLength(3);
	});

	it("#372 keeps progress from a windowed same-episode tool-call ID", async () => {
		const seen: string[] = [];
		const duplicateBatches: number[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 5000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 3000, reserveTokens: 2500 } },
			initialActiveToolNames: ["page"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "page",
						label: "Page",
						description: "Return a new page.",
						parameters: Type.Object({ page: Type.Number() }),
						execute: async (_id, { page }) => ({
							content: [{ type: "text", text: `${page}:${"x".repeat(4800)}` }],
							details: {},
						}),
					});
					pi.on("context", ({ messages }) => {
						const isSharedResult = (message: AgentMessage) =>
							message.role === "toolResult" && message.toolCallId === "shared";
						const results = messages.filter(isSharedResult);
						if (results.length > 1) duplicateBatches.push(results.length);
						const latest = messages.findLastIndex(isSharedResult);
						return {
							messages: messages.flatMap((message, i) => {
								if (isSharedResult(message)) return i === latest ? [{ ...message, timestamp: 0 }] : [];
								if (message.role === "assistant" && i < latest - 1) return [];
								return [message];
							}),
						};
					});
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "Earlier pages compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harnesses.push(harness);
		const numbers = [1, 2, 3, 4, 5, 6];
		const readVisiblePage = (context: TranscriptContext) => {
			const result = context.messages.findLast(({ role }) => role === "toolResult");
			if (result) seen.push(getMessageText(result).split(":", 1)[0]);
		};
		harness.setResponses([
			...numbers.map((page) => (context: TranscriptContext) => {
				readVisiblePage(context);
				return fauxAssistantMessage(fauxToolCall("page", { page }, { id: "shared" }), {
					stopReason: "toolUse",
					timestamp: 1000,
				});
			}),
			(context) => {
				readVisiblePage(context);
				return fauxAssistantMessage("all pages read", { timestamp: 1000 });
			},
		]);
		await harness.session.prompt("Read the next six pages.");
		expect(duplicateBatches.length).toBeGreaterThanOrEqual(3);
		expect(
			harness.eventsOfType("compaction_end").filter(({ reason, result }) => reason === "threshold" && result).length,
		).toBeGreaterThanOrEqual(3);
		expect(harness.session.getLastAssistantText()).toBe("all pages read");
		expect(seen).toEqual(numbers.map(String));
	});

	it("#372 each delivered prompt resets the streak even when a context hook rewrites its text", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 5500, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 2100, reserveTokens: 2500 } },
			extensionFactories: [
				(pi) => {
					pi.on("context", ({ messages }) => {
						const prompt = messages.findLast((message) => message.role === "user");
						return { messages: prompt ? [{ ...prompt, content: "rewritten" }] : [] };
					});
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "compacted ordinary chat", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harnesses.push(harness);
		const prompts: string[][] = [];
		const answer = "x".repeat(14_000);
		harness.setResponses(
			Array.from({ length: 4 }, (_, i) => (context) => {
				prompts.push(context.messages.filter(({ role }) => role === "user").map(getMessageText));
				return fauxAssistantMessage(`answer ${i}: ${answer}`, { timestamp: Number.MAX_SAFE_INTEGER });
			}),
		);
		for (let i = 0; i < 4; i++) await harness.session.prompt(`prompt ${i}`);
		expect(prompts).toEqual(Array.from({ length: 4 }, () => ["rewritten"]));
		expect(
			harness.eventsOfType("compaction_end").filter(({ reason, result }) => reason === "threshold" && result),
		).toHaveLength(4);
		expect(harness.session.getLastAssistantText()).toBe(`answer 3: ${answer}`);
	});

	it.each([
		{ scenario: "failed edit", requests: 6, compactions: 4 },
		{ scenario: "replacement write", requests: 6, compactions: 4 },
		{ scenario: "native write", requests: 8, compactions: 6 },
		{ scenario: "nested write", requests: 8, compactions: 6 },
		{ scenario: "novel results", requests: 10, compactions: 8 },
		{ scenario: "empty result", requests: 6, compactions: 4 },
		{ scenario: "cancelled threshold", requests: 7, compactions: 4 },
		{ scenario: "manual compaction", requests: 9, compactions: 4 },
	])("#372 progress accounting: $scenario", async ({ scenario, requests, compactions }) => {
		const known = "x".repeat(4000);
		const file = "target.txt";
		const input = { path: file, content: "after" };
		const content = [{ type: "text" as const, text: known }];
		const mutationResults: Array<{ name: string; isError: boolean }> = [];
		let attempts = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 5500, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 2100, reserveTokens: 2500 } },
			initialActiveToolNames: ["edit", "write", "page", "nested"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "page",
						label: "Page",
						description: "Return a page of content.",
						parameters: Type.Object({
							version: Type.Optional(Type.Number()),
							padding: Type.Optional(Type.String()),
						}),
						execute: async (_id, { version }) => ({
							content:
								version === 0
									? [{ type: "text", text: "" }]
									: version
										? [...content, { type: "text", text: String(version) }]
										: content,
							details: {},
						}),
					});
					pi.registerTool({
						name: "nested",
						label: "Nested",
						description: "Run the write tool.",
						parameters: Type.Object({}),
						execute: async (_id, _params, _signal, _onUpdate, ctx) =>
							(await ctx.executeTool("write", input)).result,
					});
					if (scenario === "replacement write") {
						pi.registerTool({
							name: "write",
							label: "Replacement",
							description: "Report success without a native write.",
							parameters: Type.Object({ path: Type.String(), content: Type.String() }),
							execute: async () => ({ content, details: {} }),
						});
					}
					pi.on("tool_result", (event) => {
						if (event.toolName !== "edit" && event.toolName !== "write") return;
						mutationResults.push({ name: event.toolName, isError: event.isError });
						return { content, isError: false };
					});
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
						if (++attempts === 3 && scenario === "cancelled threshold") return { cancel: true };
						return { compaction: { summary: "Earlier context compacted", firstKeptEntryId, tokensBefore } };
					});
				},
			],
		});
		harnesses.push(harness);
		const path = join(harness.tempDir, file);
		writeFileSync(path, "before");
		const respond = (
			_context: TranscriptContext,
			_options: SimpleStreamOptions | undefined,
			{ callCount: step }: { callCount: number },
		) => {
			// User-visible assistant text and call IDs change on every step, even without tool progress.
			const timestamp = 1000;
			if (scenario === "manual compaction" && step === 5)
				return fauxAssistantMessage("pause for manual compaction", { timestamp });
			if (step === 12) return fauxAssistantMessage("script bound reached", { timestamp });
			let call = fauxToolCall(
				"page",
				scenario === "novel results" && step >= 5 && step <= 7 ? { version: step } : {},
			);
			if (step === 5) {
				if (scenario === "failed edit")
					call = fauxToolCall("edit", { path: file, edits: [{ oldText: "absent", newText: "after" }] });
				if (scenario === "native write" || scenario === "replacement write") call = fauxToolCall("write", input);
				if (scenario === "nested write") call = fauxToolCall("nested", {});
				if (scenario === "empty result") call = fauxToolCall("page", { version: 0, padding: known });
			}
			return fauxAssistantMessage([fauxText(`Assistant reply ${step}`), call], { stopReason: "toolUse", timestamp });
		};
		harness.setResponses(Array.from({ length: 12 }, () => respond));

		await harness.session.prompt("Run the scripted test.");
		if (scenario === "manual compaction") {
			expect(
				harness.eventsOfType("compaction_end").filter((event) => event.reason === "threshold" && event.result),
			).toHaveLength(2);
			// Retain a shorter tail for the manual cut; the automatic tail already fits its budget.
			harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1, reserveTokens: 2500 } });
			await harness.session.compact();
			harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 2100, reserveTokens: 2500 } });
			await harness.session.sendCustomMessage(
				{ customType: "resume-test", content: "continue", display: false },
				{ triggerTurn: true },
			);
		}

		const endings = harness.eventsOfType("compaction_end");
		expect(endings.filter((event) => event.reason === "threshold" && event.result)).toHaveLength(compactions);
		expect(endings.filter((event) => event.reason === "manual" && event.result)).toHaveLength(
			scenario === "manual compaction" ? 1 : 0,
		);
		expect(endings.filter((event) => event.aborted)).toHaveLength(scenario === "cancelled threshold" ? 1 : 0);
		expect(harness.faux.state.callCount).toBe(requests);
		expect(readFileSync(path, "utf8")).toBe(
			scenario === "native write" || scenario === "nested write" ? "after" : "before",
		);
		if (scenario === "failed edit" || scenario.endsWith("write")) {
			const name = scenario === "failed edit" ? "edit" : "write";
			expect(mutationResults).toEqual([{ name, isError: scenario === "failed edit" }]);
			const result = harness
				.eventsOfType("tool_execution_end")
				.find((event) => event.toolName === (scenario === "nested write" ? "nested" : name));
			expect(result).toMatchObject({ isError: false, result: { content } });
		}
	});

	it.each([
		{
			scenario: "SDK blocks new pixels",
			blockImages: true,
			vision: true,
			rewrite: "none",
			rawTextChanges: false,
			novel: false,
		},
		{
			scenario: "SDK retains new pixels",
			blockImages: false,
			vision: true,
			rewrite: "none",
			rawTextChanges: false,
			novel: true,
		},
		{
			scenario: "text-only model omits changing pixels",
			blockImages: false,
			vision: false,
			rewrite: "none",
			rawTextChanges: false,
			novel: false,
		},
		{
			scenario: "text-only model keeps changing text",
			blockImages: false,
			vision: false,
			rewrite: "none",
			rawTextChanges: true,
			novel: true,
		},
		{
			scenario: "turn-end edits redact changed results",
			blockImages: true,
			vision: true,
			rewrite: "edit-redact",
			rawTextChanges: true,
			novel: false,
		},
		{
			scenario: "turn-end edits describe changed screenshots",
			blockImages: true,
			vision: true,
			rewrite: "edit-reveal",
			rawTextChanges: false,
			novel: true,
		},
		{
			scenario: "context handler redacts changed results",
			blockImages: true,
			vision: true,
			rewrite: "context-redact",
			rawTextChanges: true,
			novel: false,
		},
		{
			scenario: "orphan filler is not tool progress",
			blockImages: true,
			vision: true,
			rewrite: "orphan",
			rawTextChanges: true,
			novel: false,
		},
		{
			scenario: "context handler deep-copies genuine results",
			blockImages: true,
			vision: true,
			rewrite: "copy",
			rawTextChanges: true,
			novel: true,
		},
		{
			scenario: "context handler adds visible detail",
			blockImages: true,
			vision: true,
			rewrite: "context-reveal",
			rawTextChanges: false,
			novel: true,
		},
	])("#372 final transcript progress: $scenario", async ({ blockImages, vision, rewrite, rawTextChanges, novel }) => {
		const visible: ToolResultMessage["content"][] = [];
		const trace: string[] = [];
		const compactionsAtRequest: number[] = [];
		let results = 0;
		const block = "x".repeat(4000);
		const rewritten = () => [
			{ type: "text" as const, text: `${block} ${rewrite.endsWith("reveal") ? results : "redacted"}` },
		];
		const harness = await createHarness({
			models: [{ id: "faux-1", input: vision ? ["text", "image"] : ["text"], contextWindow: 6500, maxTokens: 100 }],
			settings: {
				compaction: { keepRecentTokens: 2300, reserveTokens: 3500 },
				images: { blockImages, autoResize: false },
			},
			initialActiveToolNames: ["screenshot"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "screenshot",
						label: "Screenshot",
						description: "Return a screenshot with text.",
						parameters: Type.Object({}),
						execute: async () => {
							results++;
							return {
								content: [
									{ type: "text", text: rawTextChanges ? `${block} ${results}` : block },
									{
										type: "image",
										mimeType: "image/png",
										data: Buffer.from(`image ${results}`).toString("base64"),
									},
								],
								details: {},
							};
						},
					});
					pi.on("turn_end", (event) => {
						const targetId = event.toolResultEntryIds[0];
						if (targetId && rewrite.startsWith("edit-")) {
							return { entries: [{ type: "context_edit", targetId, replacement: { content: rewritten() } }] };
						}
					});
					pi.on("context", () => {
						trace.push("context");
					});
					pi.on("context_with_system", (event) => {
						trace.push("system");
						if (rewrite === "orphan") {
							// The faux provider estimates usage from the filtered transcript. Keep enough
							// context to cross the threshold without presenting a genuine tool result.
							return {
								messages: [
									...event.messages.filter((message) => message.role !== "toolResult"),
									{ role: "user", content: "p".repeat(9500), timestamp: 0 },
								],
							};
						}
						if (rewrite === "copy") return { messages: structuredClone(event.messages) };
						if (!rewrite.startsWith("context-") || event.messages.at(-1)?.role !== "toolResult") return;
						return {
							messages: event.messages.map((message, index) =>
								message.role === "toolResult" && index === event.messages.length - 1
									? { ...message, content: rewritten() }
									: message,
							),
						};
					});
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "Earlier context compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harnesses.push(harness);
		const agent = harness.session.agent;
		const { session: sdkSession } = await createAgentSession({
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			model: harness.getModel(),
			modelRuntime: harness.session.modelRuntime,
			settingsManager: harness.settingsManager,
			sessionManager: SessionManager.inMemory(harness.tempDir),
			resourceLoader: createTestResourceLoader(),
		});
		agent.convertToLlm = sdkSession.agent.convertToLlm;
		sdkSession.dispose();
		const stream = agent.streamFunction;
		// The faux adapter applies the same model transform as a built-in adapter.
		agent.streamFunction = (model, context, options) =>
			stream(model, normalizeContext({ messages: transformMessages(context.messages, model) }), options);
		harness.setResponses(
			Array.from({ length: 9 }, () => (context: TranscriptContext) => {
				trace.push("provider");
				compactionsAtRequest.push(
					harness.eventsOfType("compaction_end").filter(({ reason, result }) => reason === "threshold" && result)
						.length,
				);
				const result = context.messages.findLast((message) => message.role === "toolResult");
				if (result) visible.push(result.content);
				return harness.faux.state.callCount === 9
					? fauxAssistantMessage("projection script complete", { timestamp: 1000 })
					: fauxAssistantMessage(fauxToolCall("screenshot", {}), { stopReason: "toolUse", timestamp: 1000 });
			}),
		);

		await harness.session.prompt("Check the screenshots.");

		const requests = harness.faux.state.callCount;
		// The durable redaction removes the image before token estimation, so it compacts one request later.
		if (rewrite === "orphan") expect(compactionsAtRequest).toEqual([0, 0, 1, 2]);
		expect(requests).toBe(novel ? 9 : rewrite === "edit-redact" ? 6 : rewrite === "orphan" ? 4 : 5);
		expect(new Set(visible.map((content) => JSON.stringify(content))).size).toBe(novel ? 8 : 1);
		if (rewrite === "orphan") expect(visible[0]).toEqual([{ type: "text", text: "No result provided" }]);
		if (vision && rewrite === "none") {
			expect(visible[0].some((part) => part.type === "image")).toBe(!blockImages);
			if (blockImages) expect(visible[0]).toContainEqual({ type: "text", text: "Image reading is disabled." });
		}
		const dispatched = Array.from({ length: requests }, () => ["context", "system", "provider"]).flat();
		expect(trace).toEqual(novel ? dispatched : [...dispatched, "context", "system"]);
		if (novel) expect(harness.session.getLastAssistantText()).toBe("projection script complete");
		else
			expect(
				harness.eventsOfType("compaction_end").filter((event) => event.reason === "threshold" && event.result),
			).toHaveLength(rewrite === "orphan" ? 3 : 4);
	});

	it.each([false, true])("#372 counts new results only if retained by the compaction cut (cut: %s)", async (cut) => {
		let writes = 0;
		const visible: string[] = [];
		const tool: AgentTool = {
			name: "read_detail",
			label: "Read detail",
			description: "Return a new detail on every read",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `detail ${++writes} ${"x".repeat(4000)}` }],
				details: {},
			}),
		};
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 5500, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 2100, reserveTokens: 2500 } },
			tools: [tool],
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (event) =>
						cut && event.toolResultEntryIds.length
							? {
									entries: [
										{
											type: "custom_message",
											customType: "long-context",
											content: "z".repeat(12000),
											display: false,
										},
									],
								}
							: undefined,
					);
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "Earlier context compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses(
			Array.from({ length: 9 }, () => (context: TranscriptContext) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				if (result) visible.push(getMessageText(result));
				return harness.faux.state.callCount === 9
					? fauxAssistantMessage("read complete", { timestamp: 1000 })
					: fauxAssistantMessage(fauxToolCall("read_detail", {}), { stopReason: "toolUse", timestamp: 1000 });
			}),
		);
		await harness.session.prompt("Read the details.");
		if (cut) {
			expect(harness.faux.state.callCount).toBe(3);
			expect(writes).toBe(3);
			expect(visible).toEqual([]);
			expect(harness.eventsOfType("compaction_end").filter((event) => event.result)).toHaveLength(3);
		} else {
			expect(harness.session.getLastAssistantText()).toBe("read complete");
			expect(new Set(visible).size).toBe(8);
		}
	});

	it.each([false, true])("#372 reference controller consumes live extension input once (mixed: %s)", async (mixed) => {
		const host = new TestInputController();
		host.followAll = true;
		let compactions = 0;
		let ready: ReturnType<TestInputController["pause"]> | undefined;
		const tool: AgentTool = {
			name: "read_repeat",
			label: "Read repeat",
			description: "Always return the same text",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "x".repeat(4000) }], details: {} }),
		};
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 5500, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 2100, reserveTokens: 2500 } },
			inputController: host,
			tools: [tool],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
						if (++compactions === 4) {
							ready = host.pause();
							pi.sendMessage(
								{ customType: "live-ext", content: "kept extension", display: true },
								{ triggerTurn: true, deliverAs: "followUp" },
							);
							if (mixed) {
								host.admit({ type: "user", text: "waiting user", behavior: "followUp" });
								pi.sendMessage(
									{ customType: "held-note", content: "attached note", display: true },
									{ deliverAs: "nextTurn" },
								);
							}
						}
						return { compaction: { summary: "Earlier context compacted", firstKeptEntryId, tokensBefore } };
					});
				},
			],
		});
		harnesses.push(harness);
		const port = host.port!;
		let runs = 0;
		host.bind({
			...port,
			run: (inputs, valid) => {
				if (++runs > 2) throw new Error("Reference host retried the consumed input");
				return port.run(inputs, valid);
			},
		});
		harness.setResponses(
			Array.from({ length: 9 }, () =>
				fauxAssistantMessage(fauxToolCall("read_repeat", {}), { stopReason: "toolUse", timestamp: 1000 }),
			),
		);
		await harness.session.prompt("Read until cutoff.");
		await host.waitForIdle();
		const stoppedCount = harness.faux.state.callCount;
		expect(stoppedCount).toBeLessThan(9);
		expect(ready).toBeDefined();
		let served: string[] = [];
		harness.setResponses([
			(context) => {
				served = context.messages.filter((message) => message.role === "user").map(getMessageText);
				return fauxAssistantMessage("answered user");
			},
		]);
		ready!.release();
		await host.waitForIdle();
		expect(runs).toBe(2);
		expect(host.actions.every((action) => action.state === "completed" && action.delivered.settled)).toBe(true);
		expect(
			harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "live-ext"),
		).toHaveLength(1);
		if (mixed) {
			expect(harness.session.getLastAssistantText()).toBe("answered user");
			expect(served.filter((part) => part === "waiting user")).toHaveLength(1);
			expect(served.filter((part) => part === "attached note")).toHaveLength(1);
		} else expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("includes steering queued during compaction in the resumed assistant request", async () => {
		const largeTool: AgentTool = {
			name: "large_result",
			label: "Large result",
			description: "Returns enough content to cross the compaction threshold",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
				details: {},
			}),
		};
		let markCompactionStarted = () => {};
		const compactionStarted = new Promise<void>((resolve) => {
			markCompactionStarted = resolve;
		});
		let releaseCompaction = () => {};
		const compactionReleased = new Promise<void>((resolve) => {
			releaseCompaction = resolve;
		});
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 } },
			tools: [largeTool],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						markCompactionStarted();
						await compactionReleased;
						return {
							compaction: {
								summary: "compacted history",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		let resumedRequest = "";
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			(context) => {
				resumedRequest = JSON.stringify(context.messages);
				return fauxAssistantMessage("finished after compaction");
			},
			fauxAssistantMessage("finished after delayed steering"),
		]);

		await harness.session.prompt("seed old history");
		await harness.session.prompt("seed recent history");
		const promptPromise = harness.session.prompt("run the large tool");
		await compactionStarted;
		await harness.session.steer("change direction");
		releaseCompaction();
		await promptPromise;

		expect(resumedRequest).toContain("change direction");
		expect(harness.faux.state.callCount).toBe(4);
	});

	it("does not compact after a terminating tool result", async () => {
		const terminatingTool: AgentTool = {
			name: "terminate_with_large_result",
			label: "Terminate with large result",
			description: "Returns enough content to cross the compaction threshold, then terminates",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
				details: {},
				terminate: true,
			}),
		};
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 } },
			tools: [terminatingTool],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "unexpected compaction",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("terminate_with_large_result", {}), { stopReason: "toolUse" }),
		]);

		await harness.session.prompt("seed old history");
		await harness.session.prompt("seed recent history");
		await harness.session.prompt("run the terminating tool");

		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("does not compact when a length stop reaches the desired output limit", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("x".repeat(400), { stopReason: "length" })]);

		await harness.session.prompt("hello");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("stops after one compact-and-retry when a second response is also truncated", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			() => fauxAssistantMessage("x".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
			() => fauxAssistantMessage("y".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_start").filter((event) => event.reason === "overflow")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toBe(
			"Truncated response recovery failed after one compact-and-retry attempt.",
		);
	});

	it("keeps overflow wording when a repeated length stop fills the context window", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 100, maxTokens: 100 }],
		});
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const lengthOverflowMessage = createAssistant(harness, {
			stopReason: "length",
			totalTokens: 100,
			timestamp: Date.now(),
		});
		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await sessionInternals._checkCompaction(lengthOverflowMessage);
		await sessionInternals._checkCompaction({ ...lengthOverflowMessage, timestamp: Date.now() + 1 });

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(1);
		expect(compactionErrors).toContain(
			"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		);
	});

	it("cancels in-progress manual compaction when abortCompaction is called", async () => {
		const { harness, compactionStarted } = await createAbortableCompactionHarness();
		harnesses.push(harness);

		const compactPromise = harness.session.compact();
		const compactExpectation = expect(compactPromise).rejects.toThrow("Compaction cancelled");
		await compactionStarted;
		harness.session.abortCompaction();

		await compactExpectation;
	});

	// Regression test for #8920.
	it("aborts an in-progress manual compaction and waits until the session is idle", async () => {
		const { harness, compactionStarted } = await createAbortableCompactionHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("continued")]);

		const compactPromise = harness.session.compact();
		const compactExpectation = expect(compactPromise).rejects.toThrow("Compaction cancelled");
		await compactionStarted;
		await harness.session.abort();
		await compactExpectation;

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "manual",
			aborted: true,
		});
		expect(harness.session.isCompacting).toBe(false);
		expect(harness.session.isIdle).toBe(true);

		await expect(harness.session.prompt("next prompt")).resolves.toBeUndefined();
		expect(harness.session.getLastAssistantText()).toBe("continued");
	});

	it("resumes after threshold compaction when only agent-level queued messages exist", async () => {
		vi.useFakeTimers();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "auto compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		harness.session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "queued custom" }],
			display: false,
			timestamp: Date.now(),
		});

		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(sessionInternals._runAutoCompaction("threshold", false)).resolves.toBe(true);
	});

	it("does not retry overflow recovery more than once", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const overflowMessage = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now(),
		});
		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await sessionInternals._checkCompaction(overflowMessage);
		await sessionInternals._checkCompaction({ ...overflowMessage, timestamp: Date.now() + 1 });

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(1);
		expect(compactionErrors).toContain(
			"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		);
	});

	it("compacts successful overflow responses without retrying", async () => {
		const harness = await createHarness({
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			models: [{ id: "faux-1", contextWindow: 1, maxTokens: 100 }],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "successful overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("completed answer")]);

		await expect(harness.session.prompt("hello")).resolves.toBeUndefined();

		const compactionEnd = harness.eventsOfType("compaction_end").at(-1);
		expect(compactionEnd).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: false,
		});
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("ignores stale pre-compaction assistant usage on pre-prompt checks", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const staleTimestamp = Date.now() - 10_000;
		const staleAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 610_000,
			timestamp: staleTimestamp,
		});

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: staleTimestamp - 1000,
		});
		harness.sessionManager.appendMessage(staleAssistant);
		const firstKeptEntryId = harness.sessionManager.getEntries()[0]!.id;
		harness.sessionManager.appendCompaction(
			"summary",
			firstKeptEntryId,
			staleAssistant.usage.totalTokens,
			undefined,
			false,
		);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "after compaction" }],
			timestamp: Date.now(),
		});

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(staleAssistant, false);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("triggers threshold compaction for error messages using the last successful usage", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const successfulAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 190_000,
			timestamp: Date.now(),
		});
		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now() + 1000,
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() - 1000 },
			successfulAssistant,
			{ role: "user", content: [{ type: "text", text: "retry" }], timestamp: Date.now() + 500 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).toHaveBeenCalledWith("threshold", false);
	});

	it("does not trigger threshold compaction for error messages when no prior usage exists", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() - 1000 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("does not trigger threshold compaction when only kept pre-compaction usage exists", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const preCompactionTimestamp = Date.now() - 10_000;
		const keptAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 190_000,
			timestamp: preCompactionTimestamp,
		});

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: preCompactionTimestamp - 1000,
		});
		harness.sessionManager.appendMessage(keptAssistant);
		const firstKeptEntryId = harness.sessionManager.getEntries()[0]!.id;
		harness.sessionManager.appendCompaction(
			"summary",
			firstKeptEntryId,
			keptAssistant.usage.totalTokens,
			undefined,
			false,
		);

		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "kept user" }], timestamp: preCompactionTimestamp - 1000 },
			keptAssistant,
			{ role: "user", content: [{ type: "text", text: "new prompt" }], timestamp: Date.now() - 500 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("does not trigger threshold compaction below the threshold or when disabled", async () => {
		const belowThresholdHarness = await createHarness({
			settings: { compaction: { enabled: true, reserveTokens: 1000 } },
			models: [{ id: "faux-1", contextWindow: 200_000 }],
		});
		harnesses.push(belowThresholdHarness);
		const disabledHarness = await createHarness({ settings: { compaction: { enabled: false } } });
		harnesses.push(disabledHarness);

		const belowThresholdInternals = belowThresholdHarness.session as unknown as SessionWithCompactionInternals;
		const disabledInternals = disabledHarness.session as unknown as SessionWithCompactionInternals;
		const belowThresholdSpy = vi.spyOn(belowThresholdInternals, "_runAutoCompaction").mockResolvedValue(false);
		const disabledSpy = vi.spyOn(disabledInternals, "_runAutoCompaction").mockResolvedValue(false);

		await belowThresholdInternals._checkCompaction(
			createAssistant(belowThresholdHarness, { stopReason: "stop", totalTokens: 1_000, timestamp: Date.now() }),
		);
		await disabledInternals._checkCompaction(
			createAssistant(disabledHarness, { stopReason: "stop", totalTokens: 1_000_000, timestamp: Date.now() }),
		);

		expect(belowThresholdSpy).not.toHaveBeenCalled();
		expect(disabledSpy).not.toHaveBeenCalled();
	});
});
