import fs, { readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getApiProvider, type Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamOpenAICompletions } from "../../../ai/src/providers/openai-completions.js";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.js";
import { estimateTokens } from "../../src/core/compaction/compaction.js";
import type { AgentCronJob } from "../../src/core/cron-jobs.js";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.js";
import { GUARDED_ORIGIN, GUARDED_PROBE, GUARDED_READ } from "../../src/core/guarded-turn.js";
import { convertToLlm } from "../../src/core/messages.js";
import { type CreateAgentSessionOptions, createAgentSession } from "../../src/core/sdk.js";
import { deriveSemanticEdges, readSemanticEdgeLedger } from "../../src/core/semantic-edges.js";
import { SESSION_ROTATION_THRESHOLD_BYTES, SessionManager } from "../../src/core/session-manager.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { InProcessAgentConnection } from "../../src/modes/agent-connection/in-process-agent-connection.js";
import {
	conversationMessages,
	createHarness,
	getAssistantTexts,
	getMessageText,
	type Harness,
	rotateFixture,
} from "./harness.js";

const MODELS = [
	{ id: "faux-1", name: "One", reasoning: true },
	{ id: "faux-2", name: "Two", reasoning: true },
	{ id: "faux-3", name: "Three", reasoning: true },
];

type Deferred<T = void> = {
	promise: Promise<T>;
	resolve(value: T): void;
};

function createDeferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((nextResolve) => {
		resolve = nextResolve;
	});
	return { promise, resolve };
}

async function flushAsyncWork(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

function createHeartbeat(): AgentCronJob {
	return {
		id: "heartbeat-1",
		status: "active",
		source: "heartbeat",
		activeSessionId: "active-1",
		sessionId: "session-1",
		sessionFile: "/tmp/session.jsonl",
		cwd: "/tmp/project",
		prompt: "Check whether the long-running task needs another step.",
		schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		nextRunAt: "2026-01-01T00:05:00.000Z",
		runCount: 2,
	};
}

describe("AgentSession model and extension characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			const h = harnesses.pop()!;
			h.session.dispose();
			h.cleanup();
		}
	});

	const secret = "dummy-secret-value-0123456789abcdef";
	async function secretHarness(
		factory: ExtensionFactory,
		execute: AgentTool["execute"] = async () => ({
			content: [{ type: "text", text: secret }],
			details: { value: secret },
		}),
		abortResultGraceMs?: number,
	) {
		const echo = {
			name: "echo",
			label: "Echo",
			description: "Echo",
			parameters: Type.Object({ required: Type.String() }),
			execute,
			abortResultGraceMs,
		};
		const h = await createHarness({
			tools: [],
			persistSession: true,
			settings: { compaction: { enabled: false }, retry: { enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.registerTool(echo);
					return factory(pi);
				},
			],
		});
		harnesses.push(h);
		return h;
	}
	async function secretSdkSession(h: Harness, options: CreateAgentSessionOptions = {}) {
		const { session } = await createAgentSession({
			cwd: h.tempDir,
			agentDir: h.tempDir,
			model: h.getModel(),
			modelRegistry: h.session.modelRegistry,
			authStorage: h.authStorage,
			settingsManager: h.settingsManager,
			sessionManager: h.sessionManager,
			resourceLoader: h.session.resourceLoader,
			tools: ["echo"],
			includeGoals: false,
			...options,
		});
		return session;
	}
	function secretConnection(h: Harness) {
		return new InProcessAgentConnection({
			session: h.session,
			setRebindSession: () => {},
		} as unknown as AgentSessionRuntime);
	}
	async function secretTurn(
		h: Harness,
		name = "echo",
		args: Record<string, unknown> = { required: "ok" },
		resume = false,
	) {
		let request: unknown;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
			(ctx) => {
				request = structuredClone(ctx.messages.filter((m) => m.role === "toolResult"));
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("run");
		if (resume) await h.session.prompt("resume");
		const ends = h.eventsOfType("tool_execution_end").map((e) => e.result);
		const messages = h
			.eventsOfType("message_end")
			.flatMap((e) =>
				e.message.role === "toolResult" ? [{ content: e.message.content, details: e.message.details }] : [],
			);
		const saved = readFileSync(h.session.sessionFile!, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((e) => e.type === "message" && e.message.role === "toolResult")
			.map((e) => ({ content: e.message.content, details: e.message.details }));
		expect(ends.length).toBeGreaterThan(0);
		expect(messages.length).toBe(ends.length);
		expect(saved.length).toBe(ends.length);
		expect(request).toBeDefined();
		return { ends, messages, saved, request };
	}
	it("pi-se6nm.10 registered faux stream emits a native pair but still makes a provider request", async () => {
		let pi!: ExtensionAPI;
		const h = await secretHarness((api) => {
			pi = api;
		});
		const model = h.getModel();
		const faux = getApiProvider(h.faux.api)!.streamSimple;
		let physicalRequests = 0;
		pi.registerProvider(model.provider, {
			api: model.api,
			streamSimple: (...args) => {
				physicalRequests++;
				return faux(...args);
			},
		});
		const call = fauxToolCall("echo", { required: "ok" }, { id: "call_fixture_echo" });
		h.setResponses([fauxAssistantMessage(call, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await h.session.prompt("Read the fixture value.");
		const history = conversationMessages(h.session);
		expect(history.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(history.slice(1, 3)).toMatchObject([
			{ role: "assistant", content: [call] },
			{
				role: "toolResult",
				toolCallId: call.id,
				toolName: "echo",
				content: [{ type: "text", text: secret }],
				isError: false,
			},
		]);
		expect(h.eventsOfType("message_update").flatMap((e) => e.assistantMessageEvent.type)).toContain("toolcall_end");
		expect(physicalRequests).toBe(2);
	});

	async function guardedHarness(
		options: {
			off?: boolean;
			isApproved?: () => boolean;
			evidence?: "malformed" | "missing" | "partial" | "failed";
			api?: string;
			readMode?: "denied" | "failed";
			existingSessionFile?: string;
			afterStage?: (h: Harness) => void;
			compactAfterRead?: boolean;
		} = {},
	) {
		const effects: string[] = [];
		const stageResults: boolean[] = [];
		const eventCanStage: boolean[] = [];
		let expiredStage: (() => Promise<boolean>) | undefined;
		const h = await createHarness({
			api: options.api ?? "openai-completions",
			provider: "guarded-fixture-provider",
			existingSessionFile: options.existingSessionFile,
			persistSession: true,
			tools: [],
			settings: {
				compaction: options.compactAfterRead ? { enabled: true, keepRecentTokens: 1 } : { enabled: false },
				retry: { enabled: false },
			},
			guardedTurnFixture: options.off ? undefined : { isApproved: options.isApproved ?? (() => true) },
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", (event, ctx) => {
						if (event.toolName === GUARDED_PROBE) eventCanStage.push("stageGuardedTurn" in ctx);
						if (options.readMode === "denied" && event.toolName === GUARDED_READ)
							return { block: true, reason: "read denied" };
					});
					pi.registerTool({
						name: GUARDED_PROBE,
						label: "Probe",
						description: "Read fixture readiness",
						parameters: Type.Object({}),
						execute: async (_id, _args, _signal, _update, ctx) => {
							expiredStage = ctx.stageGuardedTurn;
							const stage = ctx.stageGuardedTurn;
							if (stage) {
								const staged = await Promise.all([stage(), stage()]);
								stageResults.push(...staged);
								if (staged.some(Boolean)) options.afterStage?.(h);
							}
							if (options.evidence === "failed") throw new Error("probe failed");
							return {
								content: [{ type: "text", text: options.evidence === "partial" ? "fixture" : "fixture ready" }],
								details:
									options.evidence === "missing"
										? undefined
										: { kind: "guarded-fixture-ready", version: options.evidence === "malformed" ? 2 : 1 },
							};
						},
					});
					pi.registerTool({
						name: GUARDED_READ,
						label: "Read",
						description: "Read the fixture value",
						parameters: Type.Object({ key: Type.String() }),
						execute: async (_id, args) => {
							effects.push(args.key);
							if (options.readMode === "failed") throw new Error("uncertain read");
							return {
								content: [{ type: "text", text: `value for ${args.key}` }],
								details: {},
								terminate: options.compactAfterRead,
							};
						},
					});
				},
			],
		});
		harnesses.push(h);
		return { h, effects, stageResults, eventCanStage, expired: () => expiredStage?.() };
	}

	const guardedProbe = () => fauxAssistantMessage(fauxToolCall(GUARDED_PROBE, {}), { stopReason: "toolUse" });
	function savedEntries(h: Harness): Array<Record<string, unknown>> {
		return readFileSync(h.session.sessionFile!, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	}

	it("pi-se6nm.10 matches once through native dispatch and spends one fewer provider call", async () => {
		const normal = await guardedHarness({ off: true });
		const observed = vi.fn(() => fauxAssistantMessage("done"));
		normal.h.setResponses([
			guardedProbe(),
			() => fauxAssistantMessage(fauxToolCall(GUARDED_READ, { key: "fixture" }), { stopReason: "toolUse" }),
			observed,
		]);
		await normal.h.session.prompt("Read the fixture.");
		expect(observed).toHaveBeenCalledOnce();
		expect(normal.stageResults).toEqual([]);
		expect(normal.h.faux.state.callCount).toBe(3);
		const baseline = conversationMessages(normal.h.session);
		normal.h.cleanup();

		const { h, effects, stageResults, eventCanStage, expired } = await guardedHarness();
		const seenAtStart: string[] = [];
		h.session.subscribe((event) => {
			if (event.type !== "message_start" || event.message.role !== "assistant") return;
			const call = event.message.content.find((part) => part.type === "toolCall" && part.name === GUARDED_READ);
			if (call)
				seenAtStart.push(
					...savedEntries(h)
						.filter((entry) => entry.customType === GUARDED_ORIGIN)
						.map((entry) => JSON.stringify(entry.data)),
				);
		});
		const finalRequest = vi.fn(() => fauxAssistantMessage("done"));
		h.setResponses([guardedProbe(), finalRequest]);
		await h.session.prompt("Read the fixture.");
		const history = conversationMessages(h.session);
		expect(history.map((message) => message.role)).toEqual(baseline.map((message) => message.role));
		expect(history.map(getMessageText)).toEqual(baseline.map(getMessageText));
		expect(stageResults).toEqual([true, false]);
		expect(eventCanStage).toEqual([false]);
		expect(await expired()).toBe(false);
		expect(effects).toEqual(normal.effects);
		expect(effects).toEqual(["fixture"]);
		expect(finalRequest).toHaveBeenCalledOnce();
		expect(h.faux.state.callCount).toBe(2);
		const [call] = (history[3] as Extract<(typeof history)[number], { role: "assistant" }>).content;
		expect(call).toMatchObject({ type: "toolCall", name: GUARDED_READ, arguments: { key: "fixture" } });
		if (call?.type !== "toolCall") throw new Error("Missing native fixture call");
		expect(seenAtStart.map((data) => JSON.parse(data))).toEqual([
			expect.objectContaining({ version: 1, callId: call.id }),
		]);
		expect(history[3]).toMatchObject({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } });
		expect(history[4]).toMatchObject({ toolCallId: call.id, isError: false });
		const ledger = readSemanticEdgeLedger(join(h.sessionManager.getSessionArtifactDir()!, "semantic-edges.jsonl"));
		const requests = ledger.filter((event) => event.type === "request_started");
		expect(requests).toHaveLength(2);
		expect(new Set(requests.map((event) => event.request_id)).size).toBe(2);
		expect(requests.map((event) => event.session_id)).toEqual([h.session.sessionId, h.session.sessionId]);
		expect(deriveSemanticEdges([ledger]).edges).toEqual([
			{ type: "continuation", source_request_id: requests[0].request_id, target_request_id: requests[1].request_id },
		]);
		const nativeModel: Model<"openai-completions"> = { ...h.getModel(), api: "openai-completions" };
		const payloads: unknown[] = [];
		for (const count of [3, 5]) {
			const messages = convertToLlm(history.slice(0, count));
			const response = await streamOpenAICompletions(
				nativeModel,
				{ messages },
				{
					apiKey: "offline-fixture",
					onPayload: (payload) => {
						payloads.push(payload);
						throw new Error("stop before transport");
					},
				},
			).result();
			expect(response.errorMessage).toContain("stop before transport");
		}
		const [prefix, full] = payloads as [{ messages: unknown[] }, { messages: unknown[] }];
		expect(full.messages).toEqual([
			...prefix.messages,
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{ id: call.id, type: "function", function: { name: GUARDED_READ, arguments: '{"key":"fixture"}' } },
				],
			},
			{ role: "tool", tool_call_id: call.id, content: "value for fixture" },
		]);
		expect(JSON.stringify(full)).not.toContain(GUARDED_ORIGIN);
		expect(
			h
				.eventsOfType("message_update")
				.filter(
					(e) =>
						e.message.role === "assistant" &&
						e.message.content.some((p) => p.type === "toolCall" && p.id === call.id),
				),
		).toEqual([]);
	});

	it("pi-se6nm.10 compacts a guarded turn with its real usage anchor and local content", async () => {
		const { h, effects } = await guardedHarness({ compactAfterRead: true });
		expect(h.settingsManager.getCompactionEnabled()).toBe(true);
		h.setResponses([guardedProbe()]);
		await h.session.prompt("Read the fixture before compacting.");
		expect(effects).toEqual(["fixture"]);
		expect(h.faux.state.callCount).toBe(1);
		const history = conversationMessages(h.session);
		const [, real, probeResult, local, readResult] = history;
		expect(history.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"toolResult",
		]);
		if (real?.role !== "assistant" || local?.role !== "assistant") throw new Error("Missing assistant pair");
		expect(real.usage.totalTokens).toBeGreaterThan(0);
		expect(local.usage.totalTokens).toBe(0);
		const marker = savedEntries(h).find((entry) => entry.customType === GUARDED_ORIGIN);
		expect(marker?.data).toMatchObject({ responseTimestamp: local.timestamp });
		const localTokens = estimateTokens(local) + estimateTokens(readResult);
		expect(localTokens).toBeGreaterThan(0);
		const expected = real.usage.totalTokens + estimateTokens(probeResult) + localTokens;

		h.setResponses([
			fauxAssistantMessage("Guarded fixture summary"),
			fauxAssistantMessage("Guarded fixture turn summary"),
		]);
		const result = await h.session.compact();
		expect(result.tokensBefore).toBe(expected);
		expect(savedEntries(h).filter((entry) => entry.type === "compaction")).toEqual([
			expect.objectContaining({
				summary: expect.stringContaining("Guarded fixture summary"),
				tokensBefore: expected,
			}),
		]);
	});

	it.each([
		["malformed typed result", { evidence: "malformed" }],
		["missing typed result", { evidence: "missing" }],
		["partial typed result", { evidence: "partial" }],
		["failed typed result", { evidence: "failed" }],
	] as const)("pi-se6nm.10 discards the slot on %s and preserves ordinary dispatch", async (_name, options) => {
		const { h, effects, stageResults } = await guardedHarness(options);
		h.setResponses([guardedProbe(), guardedProbe(), fauxAssistantMessage("ordinary")]);
		await h.session.prompt("Read the fixture.");
		expect(getAssistantTexts(h).at(-1)).toBe("ordinary");
		expect(stageResults).toEqual([true, false, false, false]);
		expect(effects).toEqual([]);
		expect(savedEntries(h).filter((entry) => entry.customType === GUARDED_ORIGIN)).toEqual([]);
	});

	function omitAssistantWrite(h: Harness, toolName: string) {
		const persist = h.sessionManager._persist.bind(h.sessionManager);
		let omitted = 0;
		const write = vi.spyOn(h.sessionManager, "_persist").mockImplementation((entry) => {
			if (
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some((part) => part.type === "toolCall" && part.name === toolName)
			) {
				omitted++;
				return;
			}
			persist(entry);
		});
		return { omitted: () => omitted, restore: () => write.mockRestore() };
	}

	it.each(["approval expires", "assistant write omitted"] as const)(
		"pi-se6nm.10 blocks the guarded read after emission when %s",
		async (failure) => {
			let approved = true;
			const { h, effects } = await guardedHarness({ isApproved: () => approved });
			const omitted = failure === "assistant write omitted" ? omitAssistantWrite(h, GUARDED_READ) : undefined;
			const unsubscribe = h.session.subscribe((event) => {
				if (
					failure === "approval expires" &&
					event.type === "message_start" &&
					event.message.role === "assistant" &&
					event.message.content.some((part) => part.type === "toolCall" && part.name === GUARDED_READ)
				)
					approved = false;
			});
			try {
				h.setResponses([guardedProbe(), fauxAssistantMessage("done")]);
				await h.session.prompt("Read the fixture.");
				const results = h
					.eventsOfType("message_end")
					.flatMap((event) =>
						event.message.role === "toolResult" && event.message.toolName === GUARDED_READ ? [event.message] : [],
					);
				expect(results.map((result) => result.isError)).toEqual([true]);
				expect(effects).toEqual([]);
				expect(savedEntries(h).filter((entry) => entry.customType === GUARDED_ORIGIN)).toHaveLength(1);
				expect(omitted ? omitted.omitted() : approved).toBe(failure === "assistant write omitted" ? 1 : false);
			} finally {
				unsubscribe();
				omitted?.restore();
			}
		},
	);

	it.each([
		"queued input",
		"late stop",
		"session changed",
		"runner changed",
		"goal changed",
		"cancelled capture",
		"approval revoked",
		"unsupported API",
		"origin write omitted",
	] as const)("pi-se6nm.10 falls back without a guarded read on %s", async (miss) => {
		let approved = true;
		const { h, effects, stageResults } = await guardedHarness({
			api: miss === "unsupported API" ? "fixture-unsupported" : undefined,
			isApproved: () => approved,
		});
		const omitted = miss === "origin write omitted" ? omitAssistantWrite(h, GUARDED_PROBE) : undefined;
		const session = h.session;
		const internals = session as unknown as {
			_agentEventQueue: Promise<void>;
			_extensionRunner: object;
			_goalState: object;
			_shouldStopBeforeTurn(): boolean;
			_hasCancelledDispatchCapture(): boolean;
		};
		const agent = session.agent;
		const select = agent.localResponseSource!;
		agent.localResponseSource = async (...args) => {
			if (!args[0]) return select(...args);
			// Inject just the late eligibility change, after native stop/steer handling.
			await internals._agentEventQueue;
			const runner = internals._extensionRunner;
			const goal = internals._goalState;
			const stop =
				miss === "late stop" ? vi.spyOn(internals, "_shouldStopBeforeTurn").mockReturnValueOnce(true) : undefined;
			const cancelled =
				miss === "cancelled capture"
					? vi.spyOn(internals, "_hasCancelledDispatchCapture").mockReturnValueOnce(true)
					: undefined;
			const id =
				miss === "session changed"
					? vi.spyOn(session, "sessionId", "get").mockReturnValueOnce("displaced-session")
					: undefined;
			if (miss === "queued input") agent.followUp({ role: "user", content: "New input", timestamp: Date.now() });
			if (miss === "runner changed") internals._extensionRunner = Object.create(runner);
			if (miss === "goal changed") internals._goalState = { ...goal };
			if (miss === "approval revoked") approved = false;
			try {
				return await select(...args);
			} finally {
				stop?.mockRestore();
				cancelled?.mockRestore();
				id?.mockRestore();
				if (miss === "queued input") agent.clearFollowUpQueue();
				internals._extensionRunner = runner;
				internals._goalState = goal;
				approved = true;
			}
		};
		try {
			h.setResponses([guardedProbe(), fauxAssistantMessage("ordinary fallback")]);
			await session.prompt("Read the fixture.");
			expect(stageResults).toEqual([miss !== "origin write omitted", false]);
			expect(omitted?.omitted() ?? 0).toBe(miss === "origin write omitted" ? 1 : 0);
			expect(h.faux.state.callCount).toBe(2);
			expect(getAssistantTexts(h).at(-1)).toBe("ordinary fallback");
			expect(effects).toEqual([]);
			expect(savedEntries(h).filter((entry) => entry.customType === GUARDED_ORIGIN)).toEqual([]);
		} finally {
			omitted?.restore();
		}
	});

	it.each(["tool", "schema", "branch", "steer", "sibling"] as const)(
		"pi-se6nm.10 has no guarded effect after %s displacement or on a later eligible continuation",
		async (displace) => {
			let restoreTool = () => {};
			const { h, effects, stageResults } = await guardedHarness({
				afterStage: (h) => {
					if (displace === "tool") {
						h.session.setActiveToolsByName([GUARDED_PROBE]);
						restoreTool = () => h.session.setActiveToolsByName([GUARDED_PROBE, GUARDED_READ]);
					} else if (displace === "schema") {
						const tool = h.session.agent.state.tools.find((tool) => tool.name === GUARDED_READ)!;
						const schema = tool.parameters;
						tool.parameters = Type.Object({ key: Type.String(), newRequired: Type.String() });
						restoreTool = () => {
							tool.parameters = schema;
						};
					} else if (displace === "branch") {
						const leaf = h.sessionManager.getLeafEntry()!;
						h.sessionManager.branchWithSummary(leaf.parentId, "Alternate branch");
					} else if (displace === "steer") {
						h.session.agent.steer({ role: "user", content: "Do not use the old stage", timestamp: Date.now() });
					}
				},
			});
			const first =
				displace === "sibling"
					? fauxAssistantMessage([fauxToolCall(GUARDED_PROBE, {}), fauxToolCall(GUARDED_PROBE, {})], {
							stopReason: "toolUse",
						})
					: guardedProbe();
			h.setResponses([
				first,
				() => {
					restoreTool();
					return guardedProbe();
				},
				fauxAssistantMessage("ordinary"),
			]);
			await h.session.prompt("Read the fixture.");
			expect(h.faux.state.callCount).toBe(3);
			expect(getAssistantTexts(h).at(-1)).toBe("ordinary");
			expect(stageResults).toEqual([true, ...Array(displace === "sibling" ? 5 : 3).fill(false)]);
			expect(effects).toEqual([]);
			expect(savedEntries(h).filter((entry) => entry.customType === GUARDED_ORIGIN)).toEqual([]);
		},
	);

	/** The first marker append writes part of its row and then fails. */
	function tearMarkerWrite(repairFails: boolean) {
		const write = fs.writeSync as (...args: unknown[]) => number;
		let calls = 0;
		const writes = vi.spyOn(fs, "writeSync").mockImplementation(((...args: unknown[]) => {
			if (calls === 1) {
				calls++;
				throw new Error("fixture marker write failed");
			}
			if (calls > 0 || !String(args[1]).includes(`"customType":"${GUARDED_ORIGIN}"`)) return write(...args);
			calls++;
			return write(args[0], args[1], args[2], 22);
		}) as never);
		const cut = vi.spyOn(fs, "ftruncateSync");
		if (repairFails)
			cut.mockImplementation(() => {
				throw new Error("fixture repair failed");
			});
		syncBuiltinESMExports();
		return {
			torn: () => calls === 2,
			restore: () => {
				writes.mockRestore();
				cut.mockRestore();
				syncBuiltinESMExports();
			},
		};
	}

	it("never emits a guarded call before the marker write succeeds and uses native repair on failure", async () => {
		const { h, effects } = await guardedHarness();
		const failure = tearMarkerWrite(false);
		try {
			h.setResponses([guardedProbe(), fauxAssistantMessage("ordinary after repair")]);
			await h.session.prompt("Read the fixture.");
			expect(failure.torn()).toBe(true);
			expect(effects).toEqual([]);
			expect(conversationMessages(h.session).map((message) => message.role)).toEqual([
				"user",
				"assistant",
				"toolResult",
				"assistant",
			]);
			expect(savedEntries(h).filter((entry) => entry.customType === GUARDED_ORIGIN)).toEqual([]);
			expect(getAssistantTexts(h).at(-1)).toBe("ordinary after repair");
		} finally {
			failure.restore();
		}
	});

	it("pi-se6nm.10 stops when native repair cannot establish safe history", async () => {
		const { h, effects } = await guardedHarness();
		const failure = tearMarkerWrite(true);
		try {
			h.setResponses([guardedProbe(), fauxAssistantMessage("unsafe fallback")]);
			await h.session.prompt("Read the fixture.");
			expect(failure.torn()).toBe(true);
			expect(effects).toEqual([]);
			expect(h.faux.state.callCount).toBe(1);
			expect(conversationMessages(h.session).at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorMessage: "fixture marker write failed",
			});
		} finally {
			failure.restore();
		}
	});

	it.each(["an append", "a rewrite of a deleted file"])(
		"peterkc/prime-agent#951 stops a guarded turn when %s saved the marker and then failed",
		async (path) => {
			const { h, effects } = await guardedHarness();
			const append = h.sessionManager.appendCustomEntryWithRollback.bind(h.sessionManager);
			const marker = vi.spyOn(h.sessionManager, "appendCustomEntryWithRollback").mockImplementation((type, data) => {
				if (type === GUARDED_ORIGIN && path !== "an append") rmSync(h.session.sessionFile!);
				return append(type, data);
			});
			const write = fs.writeSync as (...args: unknown[]) => number;
			const stat = vi.spyOn(fs, "statSync");
			const writes = vi.spyOn(fs, "writeSync").mockImplementation(((...args: unknown[]) => {
				if (String(args[1]).includes(`"customType":"${GUARDED_ORIGIN}"`))
					stat.mockImplementationOnce(() => {
						throw new Error("fixture stat failed");
					});
				return write(...args);
			}) as never);
			syncBuiltinESMExports();
			try {
				h.setResponses([guardedProbe(), fauxAssistantMessage("unsafe fallback")]);
				await h.session.prompt("Read the fixture.");
				expect(savedEntries(h).filter((entry) => entry.customType === GUARDED_ORIGIN)).toHaveLength(1);
				expect(effects).toEqual([]);
				expect(h.faux.state.callCount).toBe(1);
				expect(conversationMessages(h.session).at(-1)).toMatchObject({
					stopReason: "error",
					errorMessage: "fixture stat failed",
				});
			} finally {
				marker.mockRestore();
				writes.mockRestore();
				stat.mockRestore();
				syncBuiltinESMExports();
			}
		},
	);

	it.each([undefined, "denied", "failed"] as const)(
		"pi-se6nm.10 cannot replay a consumed call even when a provider repeats its ID (mode=%s)",
		async (readMode) => {
			const { h, effects } = await guardedHarness({ readMode });
			h.setResponses([
				guardedProbe(),
				(context) => {
					const call = context.messages
						.flatMap((message) => (message.role === "assistant" ? message.content : []))
						.find((part) => part.type === "toolCall" && part.name === GUARDED_READ);
					if (!call || call.type !== "toolCall") throw new Error("Expected an emitted guarded call");
					return fauxAssistantMessage(call, { stopReason: "toolUse" });
				},
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("Read the fixture.");
			expect(effects).toEqual(readMode === "denied" ? [] : ["fixture"]);
			const results = h.session.messages.flatMap((m) =>
				m.role === "toolResult" && m.toolName === GUARDED_READ ? [m] : [],
			);
			expect(results.map((m) => m.isError)).toEqual([readMode !== undefined, true]);
			expect(results[0].toolCallId).toBe(results[1].toolCallId);
			expect(savedEntries(h).filter((entry) => entry.customType === GUARDED_ORIGIN)).toHaveLength(1);
		},
	);

	it.each([false, true])(
		"pi-se6nm.10 ignores a marker-only restart and recovers a missing native result (pair=%s)",
		async (withCall) => {
			const { h } = await guardedHarness({ off: true });
			h.setResponses([guardedProbe(), fauxAssistantMessage("before restart")]);
			await h.session.prompt("Read the fixture.");
			const call = fauxToolCall(GUARDED_READ, { key: "fixture" }, { id: "guarded_recovery" });
			const response = {
				...fauxAssistantMessage(call, { stopReason: "toolUse" }),
				...{ api: h.getModel().api, provider: h.getModel().provider, model: h.getModel().id },
			};
			h.sessionManager.appendCustomEntryWithRollback(GUARDED_ORIGIN, {
				version: 1,
				callId: call.id,
				responseTimestamp: response.timestamp,
			});
			if (withCall) h.sessionManager.appendMessage(response);
			const recovered = await createHarness({ existingSessionFile: h.session.sessionFile!, tools: [] });
			harnesses.push(recovered);
			const observed = vi.fn((_context: { messages: unknown[] }) =>
				fauxAssistantMessage("resumed with ordinary provider"),
			);
			recovered.setResponses([observed]);
			await recovered.session.prompt("Resume.");
			expect(observed).toHaveBeenCalledOnce();
			expect(recovered.eventsOfType("tool_execution_start")).toEqual([]);
			expect(savedEntries(recovered).filter((e) => e.customType === GUARDED_ORIGIN)).toHaveLength(1);
			if (withCall) {
				const [context] = observed.mock.calls[0];
				const request = { ...recovered.getModel(), api: "openai-completions" as const };
				const payloads: unknown[] = [];
				await streamOpenAICompletions(
					request,
					{ messages: context.messages as ReturnType<typeof convertToLlm> },
					{
						apiKey: "offline-fixture",
						onPayload: (payload) => {
							payloads.push(payload);
							throw new Error("stop before transport");
						},
					},
				).result();
				expect(payloads).toEqual([
					expect.objectContaining({
						messages: expect.arrayContaining([
							expect.objectContaining({ role: "tool", content: "No result provided" }),
						]),
					}),
				]);
			} else {
				expect(JSON.stringify(observed.mock.calls[0])).not.toContain(call.id);
			}
		},
	);

	it.each(["unchanged", "rotated", "rewound", "branch-summary", "fork-at-marker", "fork-before-marker"] as const)(
		"pi-se6nm.10 a %s call ID remains reserved only where its marker survives",
		async (mode) => {
			const { h, effects } = await guardedHarness();
			if (mode === "rotated") {
				h.sessionManager.appendMessage({
					role: "user",
					content: "x".repeat(SESSION_ROTATION_THRESHOLD_BYTES),
					timestamp: Date.now(),
				});
			}
			h.setResponses([guardedProbe(), fauxAssistantMessage("read done")]);
			await h.session.prompt("Read the fixture.");
			expect(effects).toEqual(["fixture"]);
			const manager = h.sessionManager;
			const marker = manager
				.getEntries()
				.find((entry) => entry.type === "custom" && entry.customType === GUARDED_ORIGIN);
			const call = h.session.messages
				.flatMap((m) => (m.role === "assistant" ? m.content : []))
				.find((part) => part.type === "toolCall" && part.name === GUARDED_READ);
			if (!marker || !call || call.type !== "toolCall")
				throw new Error("Expected the committed guarded call and marker");
			if (mode === "rotated") {
				const kept = manager.appendMessage({ role: "user", content: "Kept user", timestamp: Date.now() });
				expect(rotateFixture(h, kept)).toMatchObject({ status: "rotated" });
			} else if (mode === "branch-summary") {
				manager.branchWithSummary(marker.id, "Prior branch summary");
			} else if (mode === "fork-at-marker" || mode === "fork-before-marker") {
				manager.createBranchedSession(mode === "fork-at-marker" ? marker.id : marker.parentId!);
			}
			const resumed = await guardedHarness({ off: true, existingSessionFile: manager.getSessionFile()! });
			if (mode === "rewound") await resumed.h.session.navigateTree(marker.id);
			const path = resumed.h.sessionManager.getBranch();
			expect(path.some((entry) => entry.id === marker.id)).toBe(mode !== "fork-before-marker");
			expect(
				path.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.content.some((part) => part.type === "toolCall" && part.id === call.id),
				),
			).toBe(mode === "unchanged");
			expect(resumed.h.eventsOfType("tool_execution_start")).toEqual([]);
			const ordinary = fauxToolCall(GUARDED_READ, { key: "ordinary" });
			resumed.h.setResponses([
				fauxAssistantMessage(call, { stopReason: "toolUse" }),
				fauxAssistantMessage(ordinary, { stopReason: "toolUse" }),
				fauxAssistantMessage("resumed"),
			]);
			await resumed.h.session.prompt("Resume normally.");
			const results = resumed.h
				.eventsOfType("message_end")
				.flatMap((event) => (event.message.role === "toolResult" ? [event.message] : []));
			expect(results.map((result) => [result.toolCallId, result.isError])).toEqual([
				[call.id, mode !== "fork-before-marker"],
				[ordinary.id, false],
			]);
			expect(resumed.effects).toEqual(mode === "fork-before-marker" ? ["fixture", "ordinary"] : ["ordinary"]);
			expect(getAssistantTexts(resumed.h).at(-1)).toBe("resumed");
		},
	);

	it("TM-20 shares the union across sessions, rebuilds and reload, rejects atomically and releases sinks", async () => {
		let pi!: ExtensionAPI;
		const retired = "retired-fake-1234",
			rotated = "rotated-fake-5678",
			rejected = "rejected-fake-9012";
		const h = await secretHarness(
			(api) => {
				pi = api;
				api.registerSecretValues([{ label: "old", value: retired }]);
			},
			async () => ({ content: [{ type: "text", text: `${retired} ${rotated} ${rejected}` }], details: {} }),
		);
		const original = h.session,
			second = await secretSdkSession(h);
		second.subscribe((event) => h.events.push(event));
		const runtime = original.resourceLoader.getExtensions().runtime;
		try {
			expect(() =>
				pi.registerSecretValues([
					{ label: "bad", value: rejected },
					{ label: "", value: secret },
				]),
			).toThrow("entry 1");
			const unused = async () => {
				throw new Error("unused");
			};
			h.session.setRlmHeartbeatController({
				listRlmHeartbeats: () => [],
				createRlmHeartbeat: unused,
				updateRlmHeartbeat: unused,
				deleteRlmHeartbeat: unused,
			});
			const streamSimple = getApiProvider(h.faux.api)!.streamSimple;
			await h.session.reload();
			pi.registerProvider(h.getModel().provider, { api: h.faux.api, streamSimple });
			pi.registerSecretValues([{ label: "new", value: rotated }]);
			pi.registerSecretValues([{ label: "new", value: rotated }]);
			for (const session of [original, second]) {
				h.session = session;
				const output = await secretTurn(h);
				for (const sink of Object.values(output))
					expect(JSON.stringify(sink)).toContain("[old] [new] rejected-fake-9012");
			}
			expect(runtime.secretValueSinks.size).toBe(2);
			original.dispose();
			expect(runtime.secretValueSinks.size).toBe(1);
		} finally {
			second.dispose();
			h.session = original;
		}
		expect(runtime.secretValueSinks.size).toBe(0);
	});
	it("TM-21 TM-23 TM-25 masks final output and message_end rewrites while withholding split updates", async () => {
		const seen: string[] = [];
		const h = await secretHarness(
			(pi) => {
				pi.registerSecretValues([{ label: "fake", value: secret }]);
				pi.on("tool_execution_end", (event) => void seen.push(JSON.stringify(event)));
				pi.on("message_start", (event) => void seen.push(JSON.stringify(event)));
				pi.on("turn_end", (event) => void seen.push(JSON.stringify(event)));
				pi.on("agent_end", (event) => void seen.push(JSON.stringify(event)));
				pi.on("message_end", (event) => {
					seen.push(JSON.stringify(event));
					return event.message.role === "toolResult"
						? {
								message: {
									...event.message,
									content: [{ type: "text", text: `rewrite ${secret}` }],
									details: { rewrite: secret },
								},
							}
						: undefined;
				});
			},
			async (_id, _args, _signal, update) => {
				update?.({ content: [{ type: "text", text: secret.slice(0, 6) }], details: {} });
				update?.({ content: [{ type: "text", text: secret.slice(6) }], details: {} });
				return { content: [{ type: "text", text: secret }], details: { value: secret } };
			},
		);
		const output = await secretTurn(h);
		expect(output.ends[0]).toMatchObject({ content: [{ text: "[fake]" }], details: { value: "[fake]" } });
		for (const sink of [output.messages, output.saved])
			expect(sink).toMatchObject([{ content: [{ text: "rewrite [fake]" }], details: { rewrite: "[fake]" } }]);
		expect(JSON.stringify(output)).not.toContain(secret);
		expect(JSON.stringify(output.request)).toContain("[fake]");
		expect(seen.join()).toContain("[fake]");
		expect(seen.join()).not.toContain(secret);
		expect(h.eventsOfType("tool_execution_start")).toHaveLength(1);
		expect(h.eventsOfType("tool_execution_update")).toEqual([]);
		let later: unknown;
		h.setResponses([
			(ctx) => {
				later = ctx.messages;
				return fauxAssistantMessage("later");
			},
		]);
		await h.session.prompt("later");
		expect(JSON.stringify(later)).toContain("rewrite [fake]");
		expect(JSON.stringify(later)).not.toContain(secret);
	});
	it.each(["unknown", "bad args", "block", "abort"])("TM-22 masks immediate %s results", async (kind) => {
		const h = await secretHarness(
			(pi) => {
				pi.registerSecretValues([
					{ label: "fake", value: secret },
					{ label: "abort", value: "Request was aborted" },
				]);
				if (kind === "block") pi.on("tool_call", () => ({ block: true, reason: secret }));
			},
			async () => ({ content: [{ type: "text", text: "unused" }], details: {} }),
		);
		if (kind === "abort")
			h.session.agent.beforeToolCall = async () => {
				h.session.requestAbort();
				return undefined;
			};
		const output =
			kind === "abort"
				? await secretTurn(h, "echo", { required: "ok" }, true)
				: await secretTurn(
						h,
						kind === "unknown" ? secret : "echo",
						kind === "bad args" ? { required: { fake: secret } } : { required: "ok" },
					);
		for (const sink of [output.ends, output.messages, output.saved]) {
			expect(JSON.stringify(sink)).toContain(kind === "abort" ? "[abort]" : "[fake]");
			expect(JSON.stringify(sink)).not.toContain(secret);
		}
	});
	it("TM-22 masks the executed result retained after a tool_result abort deadline", async () => {
		const started = createDeferred(),
			release = createDeferred();
		let h: Harness;
		h = await secretHarness(
			(pi) => {
				pi.registerSecretValues([{ label: "fake", value: secret }]);
				pi.on("tool_result", async () => {
					h.session.requestAbort();
					started.resolve();
					await release.promise;
				});
			},
			undefined,
			1,
		);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const running = secretTurn(h, "echo", { required: "ok" }, true);
		try {
			await started.promise;
			await vi.advanceTimersByTimeAsync(1);
			const output = await running;
			for (const sink of Object.values(output)) {
				expect(JSON.stringify(sink)).toContain("[fake]");
				expect(JSON.stringify(sink)).not.toContain(secret);
			}
		} finally {
			release.resolve();
			vi.useRealTimers();
			await running;
		}
	});

	it.each([
		["message_end", "request", "without"],
		["tool_execution_end", "request", "without"],
		["message_end", "later request", "with"],
		["tool_execution_end", "later request", "with"],
	] as const)(
		"TM-29 while %s waits, masks client snapshots and the %s %s a context handler",
		async (kind, _request, contextHandler) => {
			const rewrites = contextHandler === "with";
			const started = createDeferred(),
				release = createDeferred(),
				requested = createDeferred();
			const order: string[] = [];
			let captured: unknown;
			const h = await secretHarness((pi) => {
				pi.registerSecretValues([{ label: "fake", value: secret }]);
				const hold = async () => {
					started.resolve();
					await release.promise;
					order.push(kind);
				};
				if (kind === "message_end")
					pi.on(kind, (event) => (event.message.role === "toolResult" ? hold() : undefined));
				else pi.on(kind, hold);
				if (rewrites)
					pi.on("context", (event) => {
						if (event.messages.some((m) => m.role === "toolResult")) order.push("context");
						return {
							messages: event.messages.map((m) =>
								m.role === "toolResult"
									? {
											...m,
											content: [{ type: "text", text: `context ${secret}` }],
											details: { value: secret },
										}
									: m,
							),
						};
					});
			});
			const original = h.session;
			const session = await secretSdkSession(h);
			h.session = session;
			await session.bindExtensions({});
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("echo", { required: "ok" }), { stopReason: "toolUse" }),
				(ctx) => {
					order.push("request");
					captured = structuredClone(ctx.messages.filter((m) => m.role === "toolResult"));
					requested.resolve();
					return fauxAssistantMessage("done");
				},
			]);
			const connection = secretConnection(h);
			const running = h.session.prompt(secret);
			try {
				await started.promise;
				// Without a context handler the request goes out now. With one, give a wrong early request time to show.
				await (rewrites ? new Promise((resolve) => setImmediate(resolve)) : requested.promise);
				const messages = await connection.getMessages();
				expect(messages.filter((m) => m.role === "toolResult")).toMatchObject([
					{ content: [{ text: "[fake]" }], details: { value: "[fake]" } },
				]);
				expect(getMessageText(messages.find((m) => m.role === "user"))).toBe(secret);
				release.resolve();
				await running;
				expect(order).toEqual(rewrites ? [kind, "context", "request"] : ["request", kind]);
				expect(captured).toMatchObject([
					{ content: [{ text: rewrites ? "context [fake]" : "[fake]" }], details: { value: "[fake]" } },
				]);
			} finally {
				release.resolve();
				await running;
				original.dispose();
			}
		},
	);

	it.each([
		["split by an image", [secret.slice(0, 17), "image", secret.slice(17), "plain"], ["[fake]", "image", "plain"]],
		["whole parts", [secret, "image", "plain"], ["[fake]", "image", "plain"]],
	])("TM-21 matches text parts as one text: %s", async (_name, parts, expected) => {
		const image = { type: "image" as const, mimeType: "image/png", data: "ZHVtbXk=" };
		const content = (texts: string[]) =>
			texts.map((text) => (text === "image" ? image : { type: "text" as const, text }));
		const h = await secretHarness(
			(pi) => pi.registerSecretValues([{ label: "fake", value: secret }]),
			async () => ({ content: content(parts), details: {} }),
		);
		const output = await secretTurn(h);
		for (const sink of Object.values(output)) expect(sink).toMatchObject([{ content: content(expected) }]);
	});
	it.each(["tool_result", "tool_execution_end"] as const)(
		"TM-21 TM-23 masks %s handlers and forwarded error message and stack",
		async (kind) => {
			const seen: unknown[] = [],
				errors: unknown[] = [];
			const h = await secretHarness((pi) => {
				pi.registerSecretValues([{ label: "fake", value: secret }]);
				const fail = (value: unknown) => {
					seen.push(value);
					throw new Error(`${secret}: ${JSON.stringify(value)}`);
				};
				if (kind === "tool_result") pi.on(kind, (event) => fail(event.content));
				else pi.on(kind, (event) => fail(event.result.content));
			});
			await h.session.bindExtensions({ onError: (error) => errors.push(error) });
			await secretTurn(h);
			expect(JSON.stringify(seen)).toContain("[fake]");
			expect(JSON.stringify(seen)).not.toContain(secret);
			expect
				.soft(errors)
				.toMatchObject([
					{ error: expect.stringContaining("[fake]"), stack: expect.stringContaining("Error: [fake]") },
				]);
			expect.soft(JSON.stringify(errors)).not.toContain(secret);
			const client: unknown[] = [],
				connection = secretConnection(h);
			connection.subscribe((event) => {
				if (event.type === "extension_error") client.push(event);
			});
			await connection.bindHeadlessExtensions();
			await secretTurn(h);
			expect(client).toMatchObject([
				{ type: "extension_error", event: kind, error: expect.stringContaining("[fake]") },
			]);
			expect(JSON.stringify(client)).not.toContain(secret);
		},
	);
	it.each(["compaction", "refinement", "auto-review"])(
		"TM-30 late registration masks %s requests and session state, not the file",
		async (kind) => {
			let api!: ExtensionAPI;
			const h = await secretHarness((pi) => {
				api = pi;
				pi.on("session_before_compact", () => pi.registerSecretValues([{ label: "late", value: secret }]));
			});
			h.settingsManager.applyOverrides({
				autoRefine: { enabled: false },
				compaction: { enabled: false, keepRecentTokens: 1 },
			});
			await secretTurn(h);
			await secretTurn(h);
			if (kind !== "compaction") api.registerSecretValues([{ label: "late", value: secret }]);
			const captured: unknown[] = [];
			h.setResponses(
				[1, 2].map(() => (ctx) => {
					captured.push(structuredClone(ctx.messages));
					return fauxAssistantMessage(
						'{"summary":"none","rationale":"probe","expectedOutcome":"none","edits":[],"shouldRefine":false}',
					);
				}),
			);
			if (kind === "compaction") await h.session.compact();
			else if (kind === "refinement") await h.session.refine({});
			else {
				h.settingsManager.applyOverrides({ autoRefine: { enabled: true, turnInterval: 1, cooldownMs: 0 } });
				await h.session.disposeAsync({ kernelSnapshot: false });
			}
			expect(captured).toHaveLength(kind === "compaction" ? 2 : 1);
			expect(JSON.stringify(captured)).toContain("[late]");
			expect(JSON.stringify(captured)).not.toContain(secret);
			expect(JSON.stringify(h.session.messages)).not.toContain(secret);
			expect(readFileSync(h.session.sessionFile!, "utf8")).toContain(secret);
		},
	);

	it("TM-30 late registration masks tool results and send receipts that tree navigation restores", async () => {
		let api!: ExtensionAPI;
		const h = await secretHarness((pi) => {
			api = pi;
		});
		await secretTurn(h);
		const late = {
			id: "agentmsg_1",
			message: secret,
			deliveryStatus: "delivered",
			target: { activeSessionId: "a", sessionId: "s" },
		};
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "ipython_1",
			toolName: "ipython",
			content: [],
			isError: false,
			timestamp: 0,
		});
		h.sessionManager.appendCustomEntry("ipython_sent_agent_message", { toolCallId: "ipython_1", message: late });
		const leaf = h.sessionManager.getLeafId()!;
		const user = h.sessionManager.getEntries().find((e) => e.type === "message" && e.message.role === "user")!;
		await h.session.navigateTree(user.id, { summarize: false });
		api.registerSecretValues([{ label: "late", value: secret }]);
		await h.session.navigateTree(leaf, { summarize: false });
		expect(JSON.stringify(h.session.messages)).toContain('"id":"agentmsg_1","message":"[late]"');
		expect(JSON.stringify(h.session.messages)).not.toContain(secret);
	});

	/** Harness whose model_select handler blocks until the returned deferred is resolved. */
	async function createSlowModelSelectHarness(options?: { nextTurnMessage?: string }): Promise<{
		harness: Harness;
		handlerStarted: Deferred;
		finishHandler: Deferred;
		handlerCompleted: () => boolean;
	}> {
		const handlerStarted = createDeferred();
		const finishHandler = createDeferred();
		let completed = false;
		const harness = await createHarness({
			models: MODELS.slice(0, 2),
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async () => {
						handlerStarted.resolve();
						await finishHandler.promise;
						completed = true;
						if (options?.nextTurnMessage) {
							await pi.sendMessage(
								{ customType: "model-context", content: options.nextTurnMessage, display: false },
								{ deliverAs: "nextTurn" },
							);
						}
					});
				},
			],
		});
		harnesses.push(harness);
		return { harness, handlerStarted, finishHandler, handlerCompleted: () => completed };
	}

	it("session-only extension changes isolate defaults, reject atomically and survive resume", async () => {
		let pi!: ExtensionAPI;
		const events: unknown[] = [];
		const h = await createHarness({
			provider: "session-test",
			models: MODELS,
			extensionFactories: [
				(api) => {
					pi = api;
					api.on("model_select", (event) => void events.push(event));
				},
			],
		});
		harnesses.push(h);
		const path = join(h.tempDir, "settings.json");
		const initial =
			'{"defaultProvider":"session-test","defaultModel":"faux-1","defaultThinkingLevel":"high","recentModels":["original/model"]}';
		writeFileSync(path, initial);
		const settingsManager = SettingsManager.create(h.tempDir, h.tempDir);
		async function open(sessionManager: SessionManager) {
			const session = await secretSdkSession(h, { model: undefined, settingsManager, sessionManager });
			h.session.registerDisposeCallback(() => session.dispose());
			return session;
		}
		const first = await open(SessionManager.create(h.tempDir, join(h.tempDir, "sessions")));
		first.sessionManager.appendMessage(fauxAssistantMessage("saved"));
		const next = h.getModel("faux-2")!;
		const runtime = first.resourceLoader.getExtensions().runtime;
		const setModel = vi.spyOn(runtime, "setModel");
		const setThinkingLevel = vi.spyOn(runtime, "setThinkingLevel");
		const sessionOptions = { persist: false, waitForExtensions: false };
		await expect(pi.setModel({ ...next, provider: "missing" }, { persist: false })).resolves.toBe(false);
		vi.spyOn(first.modelRegistry, "canUseModel").mockResolvedValueOnce(false);
		await expect(pi.setModel(next, { persist: false })).rejects.toThrow("not available");
		expect(first.sessionManager.getEntries().filter((e) => e.type === "model_change")).toHaveLength(1);
		expect(first.model?.id).toBe("faux-1");
		pi.setThinkingLevel("low", sessionOptions);
		expect(setThinkingLevel).toHaveBeenLastCalledWith("low", { persist: false });
		await pi.setModel({ ...first.model!, reasoning: false }, { persist: false });
		expect(first.thinkingLevel).toBe("off");
		await pi.setModel(next, sessionOptions);
		expect(setModel).toHaveBeenLastCalledWith(next, { persist: false });
		expect(sessionOptions).toEqual({ persist: false, waitForExtensions: false });
		setThinkingLevel.mockRestore();
		setModel.mockRestore();
		expect(first.thinkingLevel).toBe("low");
		await pi.setModel({ ...next, thinkingLevelMap: { low: null } }, { persist: false });
		expect(first.thinkingLevel).toBe("medium");
		await pi.setModel({ ...next, reasoning: false }, { persist: false });
		await pi.setModel(next, { persist: false });
		expect(first.thinkingLevel).toBe("low");
		await pi.setModel({ ...next, thinkingLevelMap: { low: null } }, { persist: false });
		const second = await open(SessionManager.inMemory());
		await pi.setModel(h.getModel("faux-3")!, { persist: false });
		expect([first.model?.id, second.model?.id]).toEqual(["faux-2", "faux-3"]);
		const resumed = await open(SessionManager.open(first.sessionFile!));
		expect([resumed.model?.id, resumed.thinkingLevel]).toEqual(["faux-2", "medium"]);
		const fresh = await open(SessionManager.inMemory());
		expect([fresh.model?.id, fresh.thinkingLevel]).toEqual(["faux-1", "high"]);
		await settingsManager.flush();
		expect(readFileSync(path, "utf8")).toBe(initial);
		expect(events).toMatchObject([
			{ model: { id: "faux-2" }, persisted: false },
			{ model: { id: "faux-3" }, persisted: false },
		]);
		await pi.setModel(next);
		expect(settingsManager.getDefaultModel()).toBe("faux-2");
		pi.setThinkingLevel("low", { persist: false });
		const entries = fresh.sessionManager.getEntries();
		const changes: unknown[] = [];
		const unsubscribe = fresh.subscribe((event) => changes.push(event));
		pi.on("thinking_level_select", (event) => void changes.push(event));
		pi.setThinkingLevel("low");
		unsubscribe();
		expect(changes).toEqual([]);
		expect(fresh.sessionManager.getEntries()).toEqual(entries);
		expect(settingsManager.getDefaultThinkingLevel()).toBe("low");
		pi.setThinkingLevel("low", { persist: false });
		await pi.setModel({ ...next, reasoning: false }, { persist: false });
		pi.setThinkingLevel("off");
		expect(settingsManager.getDefaultThinkingLevel()).toBe("low");
		settingsManager.setDefaultThinkingLevel("medium");
		await pi.setModel(next, { persist: false });
		expect(fresh.thinkingLevel).toBe("medium");
		pi.setThinkingLevel("low", { persist: false });
		await pi.setModel({ ...next, reasoning: false }, { persist: false });
		await fresh.cycleModel();
		expect([fresh.thinkingLevel, settingsManager.getDefaultThinkingLevel()]).toEqual(["low", "medium"]);
		await pi.setModel({ ...next, reasoning: false }, { persist: false });
		await pi.setModel(next);
		expect([fresh.thinkingLevel, settingsManager.getDefaultThinkingLevel()]).toEqual(["low", "medium"]);
	});
	it.each([
		["draft model and effort", true, true, false, "faux-2", "high"],
		["draft model only", true, false, false, "faux-2", "low"],
		["draft effort only", false, true, false, "faux-1", "low"],
		["brand-new session", false, false, false, "faux-1", "low"],
		["explicit model and effort", true, true, true, "faux-3", "medium"],
	] as const)(
		"PR #57 restores %s without messages or duplicate creation entries",
		async (_name, hasModel, hasThinking, explicit, expectedModel, expectedThinking) => {
			const h = await createHarness({ models: MODELS });
			harnesses.push(h);
			h.settingsManager.setDefaultModelAndProvider(h.getModel().provider, "faux-1");
			h.settingsManager.setDefaultThinkingLevel("low");
			const draft = SessionManager.create(h.tempDir, join(h.tempDir, "sessions"));
			if (hasModel) draft.appendModelChange(h.getModel().provider, "faux-2");
			if (hasThinking) draft.appendThinkingLevelChange("high");
			draft.flushNow();
			const manager = SessionManager.open(draft.getSessionFile()!);
			expect(manager.buildSessionContext().messages).toEqual([]);
			const resumed = await secretSdkSession(h, {
				model: explicit ? h.getModel("faux-3") : undefined,
				thinkingLevel: explicit ? "medium" : undefined,
				sessionManager: manager,
			});
			try {
				expect([resumed.model?.id, resumed.thinkingLevel]).toEqual([expectedModel, expectedThinking]);
				expect(
					manager.getBranch().flatMap((entry) => (entry.type === "model_change" ? [entry.modelId] : [])),
				).toEqual(hasModel ? ["faux-2"] : ["faux-1"]);
				expect(
					manager
						.getBranch()
						.flatMap((entry) => (entry.type === "thinking_level_change" ? [entry.thinkingLevel] : [])),
				).toEqual(hasThinking && !hasModel ? ["high", "low"] : [hasThinking ? "high" : "low"]);
			} finally {
				resumed.dispose();
			}
		},
	);

	it.each([
		[false, "low", "high"],
		[true, "medium", "medium"],
	] as const)(
		"PR #57 refreshModelMetadata preserves thinking persistence=%s",
		async (persist, expectedDefault, restored) => {
			const h = await createHarness({
				provider: "xai",
				models: MODELS.slice(0, 2),
				settings: { defaultThinkingLevel: "low", saveModelChangesAsDefault: true },
			});
			harnesses.push(h);
			h.session.setThinkingLevel("high", { persist });
			const clamped = { ...h.getModel(), thinkingLevelMap: { high: null } };
			vi.spyOn(h.session.modelRegistry, "getModelForCurrentAuth")
				.mockReturnValueOnce(clamped)
				.mockReturnValueOnce(h.getModel());
			h.session.refreshModelMetadata();
			expect(h.session.thinkingLevel).toBe("medium");
			expect(h.settingsManager.getDefaultThinkingLevel()).toBe(expectedDefault);
			h.session.refreshModelMetadata();
			expect(h.session.thinkingLevel).toBe(restored);
			await h.session.setModel({ ...h.getModel("faux-2")!, thinkingLevelMap: { high: null } });
			expect(h.session.thinkingLevel).toBe("medium");
			expect(h.settingsManager.getDefaultThinkingLevel()).toBe(expectedDefault);
		},
	);
	it("session-model resume then metadata refresh keeps a clamp session-only when saving is off", async () => {
		const h = await createHarness({
			provider: "xai",
			models: MODELS,
			persistSession: true,
			settings: { defaultThinkingLevel: "low" },
		});
		harnesses.push(h);
		h.sessionManager.appendMessage(fauxAssistantMessage("saved"));
		h.session.setThinkingLevel("high");
		const resumed = await secretSdkSession(h, {
			model: undefined,
			sessionManager: SessionManager.open(h.session.sessionFile!),
		});
		try {
			expect(resumed.thinkingLevel).toBe("high");
			vi.spyOn(resumed.modelRegistry, "getModelForCurrentAuth").mockReturnValue({
				...h.getModel(),
				thinkingLevelMap: { high: null },
			});
			resumed.refreshModelMetadata();
			expect(resumed.thinkingLevel).toBe("medium");
			expect(h.settingsManager.getDefaultThinkingLevel()).toBe("low");
		} finally {
			resumed.dispose();
		}
	});

	it.each(["session", "default", "explicit session"])("session model changes follow persistence=%s", async (mode) => {
		const saveDefault = mode === "default";
		const options = mode === "explicit session" ? { persist: false } : {};
		const modelEvents: boolean[] = [];
		const h = await createHarness({
			models: MODELS,
			persistSession: true,
			settings: {
				defaultProvider: "original",
				defaultModel: "original",
				defaultThinkingLevel: "high",
				...(saveDefault ? { saveModelChangesAsDefault: true } : {}),
			},
			extensionFactories: [
				(pi) => {
					pi.on("model_select", (event) => {
						modelEvents.push(event.persisted);
					});
				},
			],
		});
		harnesses.push(h);
		h.sessionManager.appendMessage(fauxAssistantMessage("saved"));
		const before = h.sessionManager.getEntries().length;
		await h.session.setModel(h.getModel("faux-2")!, options);
		expect(h.settingsManager.getRecentModels()).toEqual(
			mode === "explicit session" ? [] : [`${h.getModel().provider}/faux-2`],
		);
		expect(h.session.model?.id).toBe("faux-2");
		expect(h.sessionManager.getEntries().slice(before)).toMatchObject([{ type: "model_change", modelId: "faux-2" }]);
		expect([h.settingsManager.getDefaultProvider(), h.settingsManager.getDefaultModel()]).toEqual(
			saveDefault ? [h.getModel().provider, "faux-2"] : ["original", "original"],
		);
		await h.session.cycleModel("forward");
		expect(h.session.model?.id).toBe("faux-3");
		expect(h.settingsManager.getDefaultModel()).toBe(saveDefault ? "faux-3" : "original");
		h.session.setScopedModels([{ model: h.getModel() }, { model: h.getModel("faux-2")! }]);
		await h.session.cycleModel("forward");
		expect(h.session.model?.id).toBe("faux-2");
		expect(h.settingsManager.getDefaultModel()).toBe(saveDefault ? "faux-2" : "original");
		expect(modelEvents).toEqual([saveDefault, saveDefault, saveDefault]);
		expect(h.settingsManager.getRecentModels()).toEqual([
			`${h.getModel().provider}/faux-2`,
			`${h.getModel().provider}/faux-3`,
		]);
		expect(
			h.sessionManager
				.getEntries()
				.filter((e) => e.type === "model_change")
				.map((e) => e.modelId),
		).toEqual(["faux-2", "faux-3", "faux-2"]);
		h.session.setThinkingLevel("low");
		expect(h.session.thinkingLevel).toBe("low");
		expect(h.settingsManager.getDefaultThinkingLevel()).toBe(saveDefault ? "low" : "high");
		expect(h.session.cycleThinkingLevel()).toBe("medium");
		expect(h.settingsManager.getDefaultThinkingLevel()).toBe(saveDefault ? "medium" : "high");
		expect(
			h.sessionManager
				.getEntries()
				.filter((e) => e.type === "thinking_level_change")
				.map((e) => e.thinkingLevel),
		).toEqual(["low", "medium"]);
		const resumed = await secretSdkSession(h, {
			model: undefined,
			sessionManager: SessionManager.open(h.session.sessionFile!),
		});
		try {
			expect([resumed.model?.id, resumed.thinkingLevel]).toEqual(["faux-2", "medium"]);
		} finally {
			resumed.dispose();
		}
	});

	it.each(["set", "available cycle", "scoped cycle"])(
		"session-model hot toggle saves a clamped implicit effort through %s",
		async (action) => {
			const h = await createHarness({ models: MODELS, settings: { defaultThinkingLevel: "low" } });
			harnesses.push(h);
			h.session.setThinkingLevel("high");
			h.settingsManager.setSaveModelChangesAsDefault(true);
			const clamped = { ...h.getModel("faux-2")!, thinkingLevelMap: { high: null } };
			vi.spyOn(h.session.modelRegistry, "refreshAvailableModels").mockResolvedValue([h.getModel(), clamped]);
			if (action === "set") await h.session.setModel(clamped);
			else {
				if (action === "scoped cycle") h.session.setScopedModels([{ model: h.getModel() }, { model: clamped }]);
				await h.session.cycleModel();
			}
			expect([h.session.thinkingLevel, h.settingsManager.getDefaultThinkingLevel()]).toEqual(["medium", "medium"]);
			expect(h.settingsManager.getDefaultModel()).toBe("faux-2");
		},
	);

	it("session-model extension setModel keeps an implicit session-only effort out of the defaults", async () => {
		const h = await createHarness({ models: MODELS, settings: { defaultThinkingLevel: "low" } });
		harnesses.push(h);
		h.session.setThinkingLevel("high");
		await h.session.setModel(h.getModel("faux-2")!, { persist: true });
		expect([h.settingsManager.getDefaultModel(), h.settingsManager.getDefaultThinkingLevel()]).toEqual([
			"faux-2",
			"low",
		]);
	});

	it("session-model setModel with explicit persist false keeps an implicit effort out with saving on", async () => {
		const h = await createHarness({ models: MODELS, settings: { defaultThinkingLevel: "low" } });
		harnesses.push(h);
		h.session.setThinkingLevel("high");
		h.settingsManager.setSaveModelChangesAsDefault(true);
		await h.session.setModel(h.getModel("faux-2")!, { persist: false });
		expect(h.settingsManager.getDefaultThinkingLevel()).toBe("low");
	});

	it("session-model explicit session-only effort stays out of the defaults on a clamping cycle", async () => {
		const h = await createHarness({ models: MODELS, settings: { defaultThinkingLevel: "low" } });
		harnesses.push(h);
		h.session.setThinkingLevel("high", { persist: false });
		h.settingsManager.setSaveModelChangesAsDefault(true);
		const clamped = { ...h.getModel("faux-2")!, thinkingLevelMap: { high: null } };
		vi.spyOn(h.session.modelRegistry, "refreshAvailableModels").mockResolvedValue([h.getModel(), clamped]);
		await h.session.cycleModel();
		expect([h.session.thinkingLevel, h.settingsManager.getDefaultThinkingLevel()]).toEqual(["medium", "low"]);
		expect(h.settingsManager.getDefaultModel()).toBe("faux-2");
	});

	it.each([false, true])(
		"session-model first scoped cycle uses its own effort without unintended saving (save=%s)",
		async (save) => {
			const h = await createHarness({
				models: MODELS,
				settings: { defaultThinkingLevel: "high", saveModelChangesAsDefault: save },
			});
			harnesses.push(h);
			h.session.setScopedModels([{ model: h.getModel() }, { model: h.getModel("faux-2")!, thinkingLevel: "low" }]);
			await h.session.cycleModel();
			expect(h.session.thinkingLevel).toBe("low");
			expect(h.settingsManager.getDefaultThinkingLevel()).toBe(save ? "low" : "high");
		},
	);

	it("takes the next persistence setting and explicit overrides without restarting", async () => {
		const h = await createHarness({
			models: MODELS,
			settings: { defaultModel: "original", defaultThinkingLevel: "high" },
		});
		harnesses.push(h);
		await h.session.setModel(h.getModel("faux-2")!, { persist: true });
		expect(h.settingsManager.getDefaultModel()).toBe("faux-2");
		h.session.setThinkingLevel("low", { persist: true });
		expect(h.settingsManager.getDefaultThinkingLevel()).toBe("low");
		h.settingsManager.setSaveModelChangesAsDefault(true);
		await h.session.cycleModel();
		expect(h.settingsManager.getDefaultModel()).toBe("faux-3");
		h.session.cycleThinkingLevel();
		expect(h.settingsManager.getDefaultThinkingLevel()).toBe("medium");
		await h.session.setModel(h.getModel()!, { persist: false });
		h.session.setThinkingLevel("high", { persist: false });
		expect([h.settingsManager.getDefaultModel(), h.settingsManager.getDefaultThinkingLevel()]).toEqual([
			"faux-3",
			"medium",
		]);
		h.settingsManager.setSaveModelChangesAsDefault(false);
		await h.session.cycleModel();
		h.session.cycleThinkingLevel();
		expect([h.settingsManager.getDefaultModel(), h.settingsManager.getDefaultThinkingLevel()]).toEqual([
			"faux-3",
			"medium",
		]);
	});

	it("keeps a clamped session-only effort preference for a later capable model", async () => {
		const h = await createHarness({ models: MODELS, settings: { defaultThinkingLevel: "medium" } });
		harnesses.push(h);
		await h.session.setModel({ ...h.getModel("faux-2")!, reasoning: false });
		h.session.setThinkingLevel("high");
		expect(h.session.thinkingLevel).toBe("off");
		await h.session.setModel(h.getModel()!);
		expect(h.session.thinkingLevel).toBe("high");
		expect(h.settingsManager.getDefaultThinkingLevel()).toBe("medium");
	});

	it("setModel saves the model and emits model_select", async () => {
		const modelEvents: string[] = [];
		const harness = await createHarness({
			settings: { saveModelChangesAsDefault: true },
			models: MODELS.slice(0, 2),
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async (event) => {
						modelEvents.push(
							`${event.previousModel?.id ?? "none"}->${event.model.id}:${event.source}:${event.persisted}`,
						);
					});
				},
			],
		});
		harnesses.push(harness);
		const nextModel = { ...harness.getModel("faux-2")!, thinkingLevelMap: { high: null } };

		harness.session.setThinkingLevel("high");
		expect(harness.settingsManager.getDefaultThinkingLevel()).toBe("high");
		await harness.session.setModel(nextModel);

		expect(harness.session.model?.id).toBe("faux-2");
		expect(modelEvents).toEqual(["faux-1->faux-2:set:true"]);
		expect(harness.settingsManager.getDefaultThinkingLevel()).toBe("medium");
		expect(harness.settingsManager.getDefaultModel()).toBe("faux-2");
		expect(
			harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "model_change")
				.map((entry) => `${entry.provider}/${entry.modelId}`),
		).toEqual([`${nextModel.provider}/${nextModel.id}`]);
		await harness.session.cycleModel();
		expect(modelEvents).toEqual(["faux-1->faux-2:set:true", "faux-2->faux-1:cycle:true"]);
	});

	it.each(["set", "cycle"] as const)(
		"applies a %s model switch before slow model_select handlers finish",
		async (kind) => {
			const { harness, handlerStarted, finishHandler, handlerCompleted } = await createSlowModelSelectHarness();

			if (kind === "set") {
				await harness.session.setModel(harness.getModel("faux-2")!, { waitForExtensions: false });
			} else {
				const result = await harness.session.cycleModel("forward", { waitForExtensions: false });
				expect(result?.model.id).toBe("faux-2");
			}
			await handlerStarted.promise;

			expect(harness.session.model?.id).toBe("faux-2");
			expect(handlerCompleted()).toBe(false);

			finishHandler.resolve();
			await flushAsyncWork();

			expect(handlerCompleted()).toBe(true);
		},
	);

	it("serializes nonblocking model_select handlers across quick switches", async () => {
		const firstHandlerStarted = createDeferred();
		const finishFirstHandler = createDeferred();
		const events: string[] = [];
		const harness = await createHarness({
			models: MODELS,
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async (event) => {
						events.push(`start:${event.model.id}`);
						if (event.model.id === "faux-2") {
							firstHandlerStarted.resolve();
							await finishFirstHandler.promise;
						}
						events.push(`end:${event.model.id}`);
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.setModel(harness.getModel("faux-2")!, { waitForExtensions: false });
		await firstHandlerStarted.promise;
		await harness.session.setModel(harness.getModel("faux-3")!, { waitForExtensions: false });
		await flushAsyncWork();

		expect(harness.session.model?.id).toBe("faux-3");
		expect(events).toEqual(["start:faux-2"]);

		finishFirstHandler.resolve();
		await flushAsyncWork();
		await flushAsyncWork();

		expect(events).toEqual(["start:faux-2", "end:faux-2", "start:faux-3", "end:faux-3"]);
	});

	it("queues cycle model_select handlers behind pending nonblocking switches", async () => {
		const firstHandlerStarted = createDeferred();
		const finishFirstHandler = createDeferred();
		const events: string[] = [];
		const harness = await createHarness({
			models: MODELS,
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async (event) => {
						events.push(`start:${event.model.id}`);
						if (event.model.id === "faux-2") {
							firstHandlerStarted.resolve();
							await finishFirstHandler.promise;
						}
						events.push(`end:${event.model.id}`);
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.setModel(harness.getModel("faux-2")!, { waitForExtensions: false });
		await firstHandlerStarted.promise;

		let cycleResolved = false;
		const cycle = harness.session.cycleModel().then((result) => {
			cycleResolved = true;
			return result;
		});
		await flushAsyncWork();

		expect(cycleResolved).toBe(false);
		expect(events).toEqual(["start:faux-2"]);

		finishFirstHandler.resolve();
		const result = await cycle;

		expect(result?.model.id).toBe("faux-3");
		expect(events).toEqual(["start:faux-2", "end:faux-2", "start:faux-3", "end:faux-3"]);
	});

	it("waits for pending model_select handlers before starting the next prompt", async () => {
		const { harness, handlerStarted, finishHandler } = await createSlowModelSelectHarness();
		harness.setResponses([fauxAssistantMessage("after model select")]);

		await harness.session.setModel(harness.getModel("faux-2")!, { waitForExtensions: false });
		await handlerStarted.promise;

		const prompt = harness.session.prompt("hi");
		await flushAsyncWork();

		expect(getAssistantTexts(harness)).not.toContain("after model select");

		finishHandler.resolve();
		await prompt;

		expect(getAssistantTexts(harness)).toContain("after model select");
	});

	it.each([
		["a user prompt", (harness: Harness) => harness.session.prompt("hi"), { role: "user", text: "hi" }],
		[
			"an accepted agent-message prompt",
			(harness: Harness) =>
				harness.session.acceptAgentMessagePrompt("agent-to-agent payload", { expandPromptTemplates: false }),
			{ role: "user", text: "agent-to-agent payload" },
		],
		[
			"an injected heartbeat prompt",
			(harness: Harness) => harness.session.promptHeartbeat(createHeartbeat()),
			{
				role: "custom",
				text: "[heartbeat: every 5m run#2]\n\nCheck whether the long-running task needs another step.",
			},
		],
	])(
		"delivers nextTurn messages queued by pending model_select handlers before %s",
		async (_name, start, expected) => {
			const { harness, handlerStarted, finishHandler } = await createSlowModelSelectHarness({
				nextTurnMessage: "model context",
			});
			harness.setResponses([fauxAssistantMessage("after model context")]);

			await harness.session.setModel(harness.getModel("faux-2")!, { waitForExtensions: false });
			await handlerStarted.promise;

			const started = start(harness);
			await flushAsyncWork();

			// The turn must not open while a model_select handler is still pending.
			expect(conversationMessages(harness.session)).toHaveLength(0);

			finishHandler.resolve();
			await started;
			await harness.session.agent.waitForIdle();

			expect(
				conversationMessages(harness.session)
					.slice(0, 2)
					.map((message) => ({ role: message.role, text: getMessageText(message) })),
			).toEqual([{ role: "custom", text: "model context" }, expected]);
			expect(getAssistantTexts(harness)).toContain("after model context");
		},
	);

	it("keeps streaming injected prompts under turn admission when the turn becomes idle", async () => {
		const toolStarted = createDeferred();
		const finishTool = createDeferred();
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				toolStarted.resolve();
				await finishTool.promise;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [waitTool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("turn complete"),
			fauxAssistantMessage("heartbeat"),
		]);

		const turn = harness.session.prompt("start");
		await toolStarted.promise;
		await harness.session.promptHeartbeat(createHeartbeat(), { streamingBehavior: "followUp" });

		finishTool.resolve();
		await turn;
		await harness.session.waitForIdle();

		expect(getAssistantTexts(harness)).toEqual(["", "turn complete", "heartbeat"]);
	});

	it("allows model_select handlers to enqueue user messages without waiting on themselves", async () => {
		const harness = await createHarness({
			models: MODELS.slice(0, 2),
			extensionFactories: [
				(pi) => {
					pi.on("model_select", () => {
						pi.sendUserMessage("from model_select");
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("queued from hook")]);

		await harness.session.setModel(harness.getModel("faux-2")!, { waitForExtensions: false });
		for (let i = 0; i < 5 && !getAssistantTexts(harness).includes("queued from hook"); i++) {
			await flushAsyncWork();
		}

		expect(getAssistantTexts(harness)).toContain("queued from hook");
	});

	it("allows model_select handlers to switch models without waiting on themselves", async () => {
		const events: string[] = [];
		let harness: Harness;
		harness = await createHarness({
			models: MODELS,
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async (event) => {
						events.push(`start:${event.model.id}`);
						if (event.model.id === "faux-2") {
							await harness.session.setModel(harness.getModel("faux-3")!);
							events.push("nested-returned");
						}
						events.push(`end:${event.model.id}`);
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.setModel(harness.getModel("faux-2")!);
		for (let i = 0; i < 5 && !events.includes("end:faux-3"); i++) {
			await flushAsyncWork();
		}

		expect(harness.session.model?.id).toBe("faux-3");
		expect(events).toEqual(["start:faux-2", "nested-returned", "end:faux-2", "start:faux-3", "end:faux-3"]);
	});

	it("cycles through scoped models and clamps thinking to model capabilities", async () => {
		const harness = await createHarness({
			settings: { saveModelChangesAsDefault: true },
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: false },
			],
		});
		harnesses.push(harness);
		harness.session.setScopedModels([
			{ model: harness.getModel("faux-1")!, thinkingLevel: "high" },
			{ model: harness.getModel("faux-2")! },
		] as Array<{ model: Model<string>; thinkingLevel?: ThinkingLevel }>);
		harness.session.setThinkingLevel("high");

		await harness.session.cycleModel();
		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.settingsManager.getDefaultModel()).toBe("faux-2");
		expect(harness.session.thinkingLevel).toBe("off");
		expect(harness.session.cycleThinkingLevel()).toBeUndefined();

		await harness.session.cycleModel();
		expect(harness.session.model?.id).toBe("faux-1");
		expect(harness.session.thinkingLevel).toBe("high");
		harness.session.setThinkingLevel("medium");
		harness.session.setThinkingLevel("low", { persist: false });
		await harness.session.cycleModel();
		await harness.session.cycleModel();
		expect(harness.session.thinkingLevel).toBe("high");
		expect(harness.settingsManager.getDefaultThinkingLevel()).toBe("medium");
	});

	it("throws when setModel is called without configured auth", async () => {
		const harness = await createHarness({ models: MODELS.slice(0, 2), withConfiguredAuth: false });
		harnesses.push(harness);

		await expect(harness.session.setModel(harness.getModel("faux-2")!)).rejects.toThrow(
			`No API key for ${harness.getModel().provider}/faux-2`,
		);
	});

	it("allows before_agent_start handlers to inject custom messages and modify the system prompt", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (event) => ({
						message: { customType: "before-start", content: "injected", display: true, details: {} },
						systemPrompt: `${event.systemPrompt}\n\nextra instructions`,
					}));
				},
			],
		});
		harnesses.push(harness);
		let providerSystemPrompt = "";
		let sawInjectedUserMessage = false;
		harness.setResponses([
			(context) => {
				providerSystemPrompt = context.systemPrompt ?? "";
				sawInjectedUserMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "injected"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("hello");

		expect(providerSystemPrompt).toContain("extra instructions");
		expect(sawInjectedUserMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "before-start"),
		).toBe(true);
	});

	it("bindExtensions emits session_start and reload emits session_shutdown then session_start", async () => {
		const lifecycleEvents: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async (event) => {
						lifecycleEvents.push(`start:${event.reason}`);
					});
					pi.on("session_shutdown", async (event) => {
						lifecycleEvents.push(`shutdown:${event.reason}`);
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.bindExtensions({ shutdownHandler: () => {} });
		await harness.session.reload();

		expect(lifecycleEvents).toEqual(["start:startup", "shutdown:reload", "start:reload"]);
	});
});
