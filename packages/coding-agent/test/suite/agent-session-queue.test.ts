import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AGENT_MESSAGE_SOURCE,
	AgentMessageQueueCapacityError,
	type AgentSessionMessagePayload,
	createAgentSessionMessage,
	createAgentSessionMessagePrompt,
} from "../../src/core/agent-messages.js";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.js";
import { type AgentCronJob, shouldDeferHeartbeatCronJob } from "../../src/core/cron-jobs.js";
import { emptyGoalState } from "../../src/core/goals.js";
import type { HostRequestHandlers, KernelSentAgentMessage } from "../../src/core/kernel/index.js";
import {
	ASYNC_BASH_COMPLETION_CUSTOM_TYPE,
	type CustomMessage,
	createRlmChildTerminalNoticeMessage,
	createSessionSlashCommandMessage,
	HEARTBEAT_PROMPT_CUSTOM_TYPE,
	IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
} from "../../src/core/messages.js";
import { getLocalHarnessStateDir, loadHarnessState, type RefinementResult } from "../../src/core/refinement/index.js";
import type { ActionStore, QueuedMessageMutation, SessionAction } from "../../src/core/session-action-store.js";
import { dropUserStopInput, saveUserStopInput } from "../../src/core/session-input-stop.js";
import { parseSessionSlashCommand } from "../../src/core/slash-commands.js";
import type { BashOperations } from "../../src/core/tools/bash.js";
import { InProcessAgentConnection } from "../../src/modes/agent-connection/in-process-agent-connection.js";
import type { ActiveSessionState } from "../../src/modes/daemon/active-session-state.js";
import {
	type ActiveSessionBindingCallbacks,
	bindActiveSessionState,
} from "../../src/modes/daemon/daemon-extension-binding.js";
import { waitForHeadlessCompletion } from "../../src/modes/headless-completion.js";
import {
	conversationMessages,
	createHarness,
	getAssistantTexts,
	getMessageText,
	getUserTexts,
	type Harness,
} from "./harness.js";
import { createDeferred, createWaitingHarness, gatedHook, withStreaming } from "./scheduling.js";

type SteeringStopInternals = {
	_steeringStopPending: boolean;
};

type CommitFenceInternals = {
	_actionStore: ActionStore<SessionAction>;
	_acquireSessionActionCommitFence(signal?: AbortSignal): Promise<{ release(): void }>;
	_promptInjectedMessage(
		text: string,
		message: {
			role: "custom";
			customType: string;
			content: string;
			display: boolean;
			details: Record<string, never>;
			timestamp: number;
		},
		options?: { returnAfterAccepted?: boolean },
	): Promise<void>;
};

function fenceInternals(harness: Harness): CommitFenceInternals {
	return harness.session as unknown as CommitFenceInternals;
}

function emptyRefinementResult(): RefinementResult {
	return {
		id: "refine_test",
		summary: "test refinement",
		rationale: "test rationale",
		expectedOutcome: "test outcome",
		appliedEdits: [],
		harnessStatePath: "/tmp/harness_state.json",
	};
}

function refinePlanJson(summary: string, edits: unknown[] = []): string {
	return JSON.stringify({
		summary,
		rationale: `${summary} rationale`,
		expectedOutcome: `${summary} outcome`,
		edits,
	});
}

function createAutoRefineHarness(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
	return createHarness({ ...options, persistSession: true });
}

function heartbeatJob(): AgentCronJob {
	return {
		id: "heartbeat-test",
		status: "active",
		source: "heartbeat",
		activeSessionId: "active-test",
		sessionId: "session-test",
		sessionFile: "/tmp/session.jsonl",
		cwd: "/tmp",
		prompt: "check progress",
		schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		nextRunAt: "2026-01-01T00:05:00.000Z",
		runCount: 0,
	};
}

function agentPromptText(id: string, body: string): string {
	return `Agent-to-agent message received.\nSource: agent_message\nTo: Target, active target, session session-target\nMessage id: ${id}\n\n${body}`;
}

function agentMessagePayload(id: string, message: string, sessionId: string): AgentSessionMessagePayload {
	return {
		id,
		source: AGENT_MESSAGE_SOURCE,
		message,
		target: { activeSessionId: "target", sessionId },
	};
}

function cronJob(sessionId: string): AgentCronJob {
	const now = new Date().toISOString();
	return {
		id: "cron-overlap",
		status: "active",
		source: "cron",
		activeSessionId: "active-1",
		sessionId,
		sessionFile: "/tmp/session.jsonl",
		cwd: "/tmp",
		prompt: "cron prompt",
		schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
		createdAt: now,
		updatedAt: now,
		runCount: 0,
	};
}

type ActionKind = "turn" | "command";

function deliveredCount(harness: Harness, kind: ActionKind, text: string): number {
	if (kind === "turn") return getUserTexts(harness).filter((candidate) => candidate === text).length;
	return harness.session.messages.filter((message) => getMessageText(message) === text).length;
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function createContextMessage(content: string): CustomMessage {
	return {
		role: "custom",
		customType: "action-order-context",
		content,
		display: false,
		timestamp: Date.now(),
	};
}
describe("AgentSession queue characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("runs input handlers before deciding whether busy submissions enter a queue", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) =>
						event.text === "handled"
							? { action: "handled" }
							: { action: "transform", text: `transformed:${event.text}` },
					);
				},
			],
		});
		harnesses.push(harness);
		withStreaming(harness, true);

		await harness.session.prompt("queued", { streamingBehavior: "followUp" });
		await harness.session.prompt("handled", { streamingBehavior: "followUp" });

		expect(harness.session.getFollowUpMessages()).toEqual(["transformed:queued"]);
		expect(harness.session.queuedActionCount).toBe(1);
		withStreaming(harness, false);
		expect(harness.session.clearQueue()).toEqual({ steering: [], followUp: ["transformed:queued"] });
	});

	it("gives nextTurn delivery precedence over triggerTurn", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.sendCustomMessage(
			{ customType: "precedence", content: "context only", display: true },
			{ triggerTurn: true, deliverAs: "nextTurn" },
		);

		expect(conversationMessages(harness.session)).toEqual([]);
		expect(harness.session.queuedActionCount).toBe(0);
		expect(harness.getPendingResponseCount()).toBe(1);

		await harness.session.prompt("consume context");
		expect(conversationMessages(harness.session).map((message) => message.role)).toEqual([
			"custom",
			"user",
			"assistant",
		]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("restores normalized payloads without interception, parsing, or an idle wake", async () => {
		let inputHandlerRuns = 0;
		let extensionCommandRuns = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async () => {
						inputHandlerRuns++;
						return { action: "transform", text: "rewritten" };
					});
					pi.registerCommand("literal", {
						description: "must stay literal",
						handler: async () => {
							extensionCommandRuns++;
						},
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("steer done"), fauxAssistantMessage("follow-up done")]);

		await harness.session.restoreFollowUpMessage("/compact");
		await harness.session.restoreSteeringMessage("/literal keep text");
		await Promise.resolve();

		expect(inputHandlerRuns).toBe(0);
		expect(extensionCommandRuns).toBe(0);
		expect(harness.session.getSteeringMessages()).toEqual(["/literal keep text"]);
		expect(harness.session.getFollowUpMessages()).toEqual(["/compact"]);
		expect(conversationMessages(harness.session)).toEqual([]);

		expect(harness.session.resumeQueuedWork()).toBe(true);
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["/literal keep text", "/compact"]);
		expect(inputHandlerRuns).toBe(0);
		expect(extensionCommandRuns).toBe(0);
	});

	it("queueIfBusy enqueues behind pending work instead of draining it first", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first done"), fauxAssistantMessage("second done")]);
		withStreaming(harness, true);
		await harness.session.followUp("already queued", undefined, { queueKey: "existing" });
		withStreaming(harness, false);

		let queuedAtPreflight: boolean | undefined;
		await harness.session.prompt("respects the queue", {
			queueIfBusy: true,
			streamingBehavior: "followUp",
			preflightResult: (_success, queued) => {
				queuedAtPreflight ??= queued;
			},
		});
		await harness.session.waitForIdle();

		expect(queuedAtPreflight).toBe(true);
		expect(getUserTexts(harness)).toEqual(["already queued", "respects the queue"]);
	});

	it.each(["queued", "preparing"] as const)(
		"keeps a coalesced duplicate with its $phase agent-message owner",
		async (phase) => {
			const prepared = createDeferred<void>();
			const releasePreparation = createDeferred<void>();
			const harness = await createHarness({
				extensionFactories:
					phase === "preparing"
						? [
								(pi) => {
									pi.on("before_agent_start", async () => {
										prepared.resolve();
										await releasePreparation.promise;
									});
								},
							]
						: [],
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("accepted done")]);
			const pause = phase === "queued" ? harness.session.acquireQueuedWorkPause() : undefined;
			const id = `agentmsg_${phase}_coalesced_owner`;
			withStreaming(harness, true);
			const earlyDelivery = harness.session.waitForAgentMessagePromptDelivery(id);
			const admissionCompleted = createDeferred();

			const completion = harness.session.promptAndWait("accepted", {
				streamingBehavior: "followUp",
				followUpQueueKey: "same",
				agentMessageId: id,
				resumeIfIdle: true,
				preflightResult: (accepted, queued) => {
					if (phase === "queued") {
						expect({ accepted, queued }).toEqual({ accepted: true, queued: true });
						admissionCompleted.resolve();
					}
				},
			});
			if (phase === "queued") {
				await admissionCompleted.promise;
				expect(harness.session.getFollowUpMessages()).toEqual(["accepted"]);
			} else {
				withStreaming(harness, false);
				await prepared.promise;
				expect(harness.session.getFollowUpMessages()).toEqual([]);
			}
			await expect(
				harness.session.restoreFollowUpMessage("duplicate", undefined, { queueKey: "same", agentMessageId: id }),
			).resolves.toBe(false);

			withStreaming(harness, false);
			pause?.release();
			releasePreparation.resolve();
			await expect(earlyDelivery).resolves.toBeUndefined();
			await expect(completion).resolves.toBeUndefined();
			expect(getUserTexts(harness)).toEqual(["accepted"]);
		},
	);

	it("throws when queueing an extension command", async () => {
		const queue = (harness: Harness) => harness.session.steer("/testcmd queued");
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async () => {},
					});
				},
			],
		});
		harnesses.push(harness);

		await expect(queue(harness)).rejects.toThrow(
			'Extension command "/testcmd" cannot be queued. Use prompt() or execute the command when not streaming.',
		);
	});

	it.each(["before delivery", "between legs"] as const)("#180 unsubscribes outcome observers %s", async (when) => {
		const blocked = createDeferred();
		const harness = await createHarness({
			extensionFactories: [(pi) => pi.on("turn_start", () => blocked.promise)],
		});
		harnesses.push(harness);
		const id = "agentmsg_observed";
		const observer = vi.fn();
		const unsubscribe = harness.session.observeAgentMessagePrompt(id, observer);
		const delivery = harness.session.waitForAgentMessagePromptDelivery(id);
		const completion = harness.session.waitForAgentMessagePromptCompletion(id);
		harness.setResponses([fauxAssistantMessage("done")]);
		if (when === "before delivery") unsubscribe();
		const running = harness.session.prompt("observed", { agentMessageId: id });
		try {
			await delivery;
			if (when === "between legs") unsubscribe();
		} finally {
			blocked.resolve();
			await running;
		}
		await completion;
		expect(observer.mock.calls).toEqual(when === "before delivery" ? [] : [["delivery", undefined]]);
	});

	it("#180 isolates throwing observers and settles promise waiters on dispose", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const id = "agentmsg_disposed";
		const throwing = vi.fn(() => {
			throw new Error("observer failed");
		});
		const observer = vi.fn();
		harness.session.observeAgentMessagePrompt(id, throwing);
		harness.session.observeAgentMessagePrompt(id, observer);
		const delivery = expect(harness.session.waitForAgentMessagePromptDelivery(id)).rejects.toThrow(
			"Session disposed before prompt delivery",
		);
		const completion = expect(harness.session.waitForAgentMessagePromptCompletion(id)).rejects.toThrow(
			"Session disposed before prompt completion",
		);
		harness.session.dispose();
		await Promise.all([delivery, completion]);
		expect(throwing).toHaveBeenCalledTimes(2);
		expect(observer.mock.calls).toEqual([
			["delivery", expect.any(Error)],
			["completion", expect.any(Error)],
		]);
	});

	it("resolves pre-registered queued and direct agent-message delivery waiters once prompts start", async () => {
		const blocked = createDeferred();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("turn_start", async () => blocked.promise);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);
		withStreaming(harness, true);
		const queuedDelivery = harness.session.waitForAgentMessagePromptDelivery("agentmsg_sync");
		await harness.session.followUp("agent message", undefined, {
			agentMessageId: "agentmsg_sync",
			resumeIfIdle: true,
		});
		withStreaming(harness, false);

		// Queued delivery resolves on message_start, before the gated turn completes.
		await expect(queuedDelivery).resolves.toBeUndefined();
		blocked.resolve();
		await harness.session.waitForIdle();

		harness.setResponses([fauxAssistantMessage("direct reply")]);
		const delivery = harness.session.waitForAgentMessagePromptDelivery("agentmsg_direct");
		await harness.session.acceptAgentMessagePrompt(agentPromptText("agentmsg_direct", "direct delivery"));
		await expect(delivery).resolves.toBeUndefined();
	});

	it.each([
		{
			action: "refine",
			run: (harness: Harness) => harness.session.refine({}, { skipAbort: true }),
		},
		{
			action: "compact",
			run: (harness: Harness) => harness.session.compact(undefined, { skipAbort: true }),
		},
	])("rejects skip-abort $action while a turn is active", async ({ action, run }) => {
		const harness = await createHarness();
		harnesses.push(harness);
		withStreaming(harness, true);

		await expect(run(harness)).rejects.toThrow(`Cannot ${action} without aborting while the agent is running.`);
	});

	it.each(["during admission", "before the call"] as const)(
		"rejects a trigger-turn action when the session is disposed %s",
		async (phase) => {
			const harness = await createHarness();
			harnesses.push(harness);
			const pause = phase === "during admission" ? harness.session.acquireQueuedWorkPause() : undefined;
			const release = pause ? vi.spyOn(pause, "release") : undefined;
			const prompt = vi.spyOn(harness.session.agent, "prompt");
			if (phase === "before the call") harness.session.dispose();

			const trigger = harness.session.sendCustomMessage(
				{ customType: "trigger", content: "trigger", display: false },
				{ triggerTurn: true },
			);
			const rejection = expect(trigger).rejects.toThrow("session is disposing or disposed");
			if (phase === "during admission") {
				await yieldToEventLoop();
				harness.session.dispose();
			}
			await rejection;

			expect(prompt).not.toHaveBeenCalled();
			if (release) expect(release).not.toHaveBeenCalled();
		},
	);

	it("#178 counts distinct staged next-turn messages against new admission capacity", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const session = harness.session;
		const messages = Array.from({ length: 20 }, (_, i) =>
			createAgentSessionMessage(agentMessagePayload(`agentmsg-${i}`, `staged ${i}`, session.sessionId)),
		);
		session.stagePendingNextTurnMessages(messages);
		const incoming = agentMessagePayload("agentmsg-extra", "extra", session.sessionId);
		await expect(
			session.queueAgentMessagePrompt(
				createAgentSessionMessagePrompt(incoming),
				"steer",
				createAgentSessionMessage(incoming),
			),
		).rejects.toThrow("Target session has too many pending messages");
		expect(session.getPendingNextTurnMessageSnapshots()).toEqual(messages);
	});

	it("#178 leaves restored follow-ups paused until the continuation prompt", async () => {
		const source = await createHarness();
		harnesses.push(source);
		withStreaming(source, true);
		await source.session.prompt("saved follow-up", { streamingBehavior: "followUp" });
		const snapshot = source.session.getSessionActionRecoverySnapshot();
		withStreaming(source, false);
		source.session.dispose();

		const successor = await createHarness();
		harnesses.push(successor);
		const release = createDeferred();
		successor.setResponses([
			async () => {
				await release.promise;
				return fauxAssistantMessage("continued");
			},
			fauxAssistantMessage("follow-up complete"),
		]);
		const { session } = successor;
		try {
			session.stagePendingNextTurnMessages([], [createContextMessage("saved context")]);
			await expect(session.restoreSessionActions(snapshot)).resolves.toBe(1);
			// The coordinator sends its next command in a separate event-loop turn.
			await yieldToEventLoop();
			await expect(
				session.promptUntilAccepted("continue interrupted task", { priority: "pinned" }),
			).resolves.toBeUndefined();
		} finally {
			release.resolve();
			await session.waitForIdle();
		}
		expect(getUserTexts(successor)).toEqual(["continue interrupted task", "saved follow-up"]);
	});

	it("#174 restores queued actions even when parked messages fill the available capacity", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const pause = harness.session.acquireQueuedWorkPause();
		const accept = (index: number) => {
			const payload = agentMessagePayload(`agentmsg-${index}`, `message ${index}`, harness.session.sessionId);
			return harness.session.queueAgentMessagePrompt(
				createAgentSessionMessagePrompt(payload),
				"steer",
				createAgentSessionMessage(payload),
			);
		};

		for (let index = 0; index < 20; index++) {
			await accept(index);
		}
		await expect(accept(20)).rejects.toThrow("Target session has too many pending messages");
		expect(harness.session.unfinishedActionCount).toBe(20);
		const snapshot = harness.session.getSessionActionRecoverySnapshot();
		harness.session.dispose();
		pause.release();

		const restored = await createHarness();
		harnesses.push(restored);
		const restoredPause = restored.session.acquireQueuedWorkPause();
		await restored.session.sendCustomMessage(
			createAgentSessionMessage(agentMessagePayload("already-parked", "already parked", restored.session.sessionId)),
			{ deliverAs: "nextTurn" },
		);
		await expect(restored.session.restoreSessionActions(snapshot)).resolves.toBe(20);
		expect(restored.session.unfinishedActionCount).toBe(20);
		restored.session.dispose();
		restoredPause.release();
	});

	it("serializes an agent message behind cron admission", async () => {
		const hook = gatedHook();
		const harness = await createHarness({ extensionFactories: [hook.factory] });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("cron done"), fauxAssistantMessage("steering done")]);
		const cronTurn = harness.session.promptHeartbeat(cronJob(harness.session.sessionId), {
			streamingBehavior: "followUp",
			source: "rpc",
		});
		await hook.reached;

		let queued: boolean | undefined;
		await harness.session.acceptAgentMessagePrompt("message during cron admission", {
			queueIfBusy: true,
			streamingBehavior: "steer",
			preflightResult: (accepted, didQueue) => {
				expect(accepted).toBe(true);
				queued = didQueue;
			},
		});

		expect(queued).toBe(true);
		expect(harness.session.getSessionActionSnapshot().steering).toContain("message during cron admission");
		hook.release();
		await cronTurn;
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toContain("message during cron admission");
	});

	it("keeps a second one-at-a-time input queued when both use the same message object", async () => {
		const firstResponse = createDeferred();
		const firstProviderStarted = createDeferred();
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.setFollowUpMode("one-at-a-time");
		harness.setResponses([
			async () => {
				firstProviderStarted.resolve();
				await firstResponse.promise;
				return fauxAssistantMessage("first done");
			},
			fauxAssistantMessage("second done"),
		]);
		const payload: AgentSessionMessagePayload = {
			id: "agentmsg_same_object",
			source: AGENT_MESSAGE_SOURCE,
			message: "same object",
			target: { activeSessionId: "worker-active", sessionId: "worker-session" },
		};
		const message = createAgentSessionMessage(payload);
		const prompt = createAgentSessionMessagePrompt(payload);
		const pause = harness.session.acquireQueuedWorkPause();
		await harness.session.queueAgentMessagePrompt(prompt, "followUp", message);
		await harness.session.queueAgentMessagePrompt(prompt, "followUp", message);
		pause.release();

		await firstProviderStarted.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(harness.session.queuedActionCount).toBe(1);
		expect(harness.session.getFollowUpMessages()).toEqual([prompt]);
		firstResponse.resolve();
		await harness.session.waitForIdle();

		expect(harness.session.queuedActionCount).toBe(0);
		expect(harness.session.messages.filter((item) => item === message)).toHaveLength(2);
		expect(getAssistantTexts(harness)).toEqual(["first done", "second done"]);
	});

	it("rejects queued command delivery and completion when the invocation append fails", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		vi.spyOn(harness.sessionManager, "appendCustomMessageEntry").mockImplementationOnce(() => {
			throw new Error("durable invocation append failed");
		});
		const pause = harness.session.acquireQueuedWorkPause();
		const id = "agentmsg_command_append_failed";
		const delivery = harness.session.waitForAgentMessagePromptDelivery(id);
		const completion = harness.session.promptAndWait("/autonomous status", { agentMessageId: id });

		pause.release();
		await expect(delivery).rejects.toThrow("durable invocation append failed");
		await expect(completion).rejects.toThrow("durable invocation append failed");

		// The failed append must roll back fully: no live-only command message and
		// no unsaved leaf, so later durable entries persist cleanly.
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType.startsWith("session_slash_command"),
			),
		).toBe(false);
		expect(
			harness.sessionManager
				.getBranch()
				.some((entry) => entry.type === "custom" && entry.customType === "session_slash_command"),
		).toBe(false);
		const followUpEntryId = harness.sessionManager.appendCustomMessageEntry("post-failure", "still writable", false);
		expect(harness.sessionManager.getBranch().at(-1)?.id).toBe(followUpEntryId);
	});

	it.each<{ name: string; delivered?: string[]; arm: (harness: Harness) => Promise<() => void> }>([
		{
			name: "paused",
			arm: async (harness: Harness) => {
				const pause = harness.session.acquireQueuedWorkPause();
				await harness.session.followUp("queued input", undefined, { resumeIfIdle: true });
				return () => pause.release();
			},
		},
		{
			name: "suspended after abort",
			arm: async (harness: Harness) => {
				await harness.session.followUp("queued input");
				harness.session.requestAbort();
				return () => {
					harness.session.resumeQueuedWork();
				};
			},
		},
		{
			name: "suspended after abort and cleared",
			delivered: [],
			arm: async (harness: Harness) => {
				await harness.session.followUp("queued input");
				harness.session.requestAbort();
				return () => {
					expect(harness.session.clearQueue().followUp).toEqual(["queued input"]);
				};
			},
		},
	])("waitForIdle parks while queued work is $name", async ({ arm, delivered = ["queued input"] }) => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);
		const release = await arm(harness);
		expect(harness.session.getFollowUpMessages()).toEqual(["queued input"]);
		const originalWaitForIdle = harness.session.agent.waitForIdle.bind(harness.session.agent);
		let waitCalls = 0;
		vi.spyOn(harness.session.agent, "waitForIdle").mockImplementation(async () => {
			waitCalls++;
			await originalWaitForIdle();
		});
		const checkpointWaiters = (harness.session as unknown as { _sessionInputCheckpointWaiters: Set<() => void> })
			._sessionInputCheckpointWaiters;
		const waitParked = createDeferred();
		const originalAdd = checkpointWaiters.add.bind(checkpointWaiters);
		const addWaiter = vi.spyOn(checkpointWaiters, "add").mockImplementation((waiter) => {
			waitParked.resolve();
			return originalAdd(waiter);
		});
		const waiting = harness.session.waitForIdle().then(
			() => ({ ok: true as const }),
			(error: unknown) => ({ ok: false as const, error }),
		);

		try {
			await waitParked.promise;
			expect(waitCalls).toBe(0);
			expect(harness.session.getFollowUpMessages()).toEqual(["queued input"]);
		} finally {
			addWaiter.mockRestore();
			release();
		}
		expect(await waiting).toEqual({ ok: true });
		expect(getUserTexts(harness)).toEqual(delivered);
	});

	it("admits a resumeIfIdle follow-up after abort suspends queued work", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("queued done"), fauxAssistantMessage("wake done")]);
		await harness.session.followUp("queued before abort");
		await harness.session.abort();

		await expect(harness.session.followUp("wake after abort", undefined, { resumeIfIdle: true })).resolves.toBe(true);
		await harness.session.waitForIdle();

		expect(getUserTexts(harness)).toEqual(["queued before abort", "wake after abort"]);
	});

	it("resumes an explicit custom trigger after an ordinary abort", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("trigger resumed")]);
		harness.session.requestAbort();

		await harness.session.sendCustomMessage(
			{ customType: "trigger", content: "resume after abort", display: false },
			{ triggerTurn: true },
		);
		await harness.session.waitForIdle();
		expect(
			harness.session.messages.filter((message) => message.role === "custom").map((message) => message.content),
		).toContain("resume after abort");
	});

	it("rejects all new session actions while an input admission pause is held", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const pause = harness.session.acquireSessionInputPause();
		await expect(harness.session.prompt("blocked prompt")).rejects.toThrow("input admission is paused");
		await expect(harness.session.followUp("blocked follow-up")).rejects.toThrow("input admission is paused");

		pause.release();
		harness.setResponses([fauxAssistantMessage("resumed")]);
		await harness.session.prompt("allowed prompt");
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["allowed prompt"]);
	});

	it.each([
		["prompt", (session: Harness["session"]) => session.prompt("blocked prompt", { liftUserStop: true })],
		["heartbeat", (session: Harness["session"]) => session.promptHeartbeat(heartbeatJob())],
		[
			"extension turn",
			(session: Harness["session"]) =>
				session.sendCustomMessage(
					{ customType: "trigger", content: "blocked trigger", display: false },
					{ triggerTurn: true },
				),
		],
	] as const)("#376 keeps a saved user stop when the admission pause rejects a %s", async (_name, submit) => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
		const pause = session.acquireSessionInputPause();
		try {
			session.requestAbort({ userStop: true });
			await expect(submit(session)).rejects.toThrow("input admission is paused");
		} finally {
			pause.release();
		}
		expect(session.isQueuedWorkSuspended).toBe(true);
		expect(readFileSync(marker, "utf8")).toBe("stopped\n");
	});

	it.each([
		[
			"cancelled prompt",
			(session: Harness["session"]) =>
				session.prompt("cancelled", { signal: AbortSignal.abort(), liftUserStop: true }),
			"cancelled",
		],
		[
			"heartbeat during update restart",
			(session: Harness["session"]) => {
				session.abortForUpdateRestart();
				return session.promptHeartbeat(heartbeatJob());
			},
			"queued session input is suspended",
		],
	] as const)("#376 keeps a saved user stop after a rejected %s", async (_name, submit, reason) => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
		session.requestAbort({ userStop: true });
		await expect(submit(session)).rejects.toThrow(reason);
		expect(session.isQueuedWorkSuspended).toBe(true);
		expect(readFileSync(marker, "utf8")).toBe("stopped\n");
	});

	it.each(["prompt", "extension turn"] as const)(
		"#376 keeps a saved user stop when disposal rejects a waiting %s during update preparation",
		async (input) => {
			const harness = await createHarness({ persistSession: true });
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
			session.requestAbort({ userStop: true });
			const pause = session.acquireQueuedWorkPause();
			try {
				const submission =
					input === "prompt"
						? session.prompt("waiting prompt", { liftUserStop: true })
						: session.sendCustomMessage(
								{ customType: "trigger", content: "waiting trigger", display: false },
								{ triggerTurn: true },
							);
				const rejection = expect(submission).rejects.toThrow("session is disposing or disposed");
				expect(session.hasPendingAdmissionWaiters).toBe(true);
				session.dispose();
				await rejection;
			} finally {
				pause.release();
			}
			expect(session.isQueuedWorkSuspended).toBe(true);
			expect(readFileSync(marker, "utf8")).toBe("stopped\n");
		},
	);

	it.each(["pause", "tree navigation"] as const)("#376 admits a waiting extension turn after %s", async (change) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		harness.setResponses([
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
			fauxAssistantMessage("triggered"),
		]);
		await session.prompt("start");
		const target = sessionManager.getLeafId();
		await session.prompt("another turn");
		const pause = session.acquireQueuedWorkPause();
		const submission = session.sendCustomMessage(
			{ customType: "trigger", content: "waiting trigger", display: false },
			{ triggerTurn: true },
		);
		try {
			expect(session.hasPendingAdmissionWaiters).toBe(true);
			if (change === "tree navigation") {
				await expect(session.navigateTree(target!)).resolves.toMatchObject({ cancelled: false });
			} else {
				session.acquireSessionInputPause().release();
			}
		} finally {
			pause.release();
			await submission;
		}
		expect(getAssistantTexts(harness)).toEqual(
			change === "pause" ? ["first", "second", "triggered"] : ["first", "triggered"],
		);
		expect(session.messages).toContainEqual(expect.objectContaining({ role: "custom", content: "waiting trigger" }));
	});

	it.each(["prompt", "extension turn"] as const)(
		"#376 and #673 handle a waiting %s when a new user stop arrives",
		async (input) => {
			const harness = await createHarness({ persistSession: true });
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
			harness.setResponses([fauxAssistantMessage("must not run")]);
			session.requestAbort({ userStop: true });
			const pause = session.acquireQueuedWorkPause();
			const submission =
				input === "prompt"
					? session.prompt("waiting prompt", { liftUserStop: true })
					: session.sendCustomMessage(
							{ customType: "trigger", content: "waiting trigger", display: false },
							{ triggerTurn: true },
						);
			const settled = Promise.allSettled([submission]);
			try {
				expect(session.hasPendingAdmissionWaiters).toBe(true);
				session.requestAbort({ userStop: true });
			} finally {
				pause.release();
				await settled;
			}
			// A user's prompt is refused. Automatic input waits for the resume instead.
			expect(await settled).toEqual([
				input === "prompt"
					? {
							status: "rejected",
							reason: expect.objectContaining({ message: "Session input was invalidated before admission" }),
						}
					: { status: "fulfilled", value: undefined },
			]);
			expect(session.queuedActionCount).toBe(input === "prompt" ? 0 : 1);
			expect(readFileSync(marker, "utf8")).toMatch(/^stopped\n/);
			expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		},
	);

	it.each([
		["prompt", (session: Harness["session"]) => session.prompt("waiting prompt")],
		["heartbeat", (session: Harness["session"]) => session.promptHeartbeat(heartbeatJob())],
		[
			"extension turn",
			(session: Harness["session"]) =>
				session.sendCustomMessage(
					{ customType: "trigger", content: "waiting trigger", display: false },
					{ triggerTurn: true },
				),
		],
	] as const)("#376 refuses a waiting %s after a non-user abort", async (_name, submit) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		harness.setResponses([fauxAssistantMessage("must not run")]);
		const pause = session.acquireQueuedWorkPause();
		const submission = submit(session);
		try {
			expect(session.hasPendingAdmissionWaiters).toBe(true);
			session.requestAbort();
		} finally {
			pause.release();
		}
		await expect(submission).rejects.toThrow("invalidated before admission");
		expect(session.isQueuedWorkSuspended).toBe(true);
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
	});

	it.each([
		["steer", true],
		["followUp", true],
		["steer", false],
		["followUp", false],
	] as const)(
		"#376 keeps queued work suspended when a custom %s arrives during abort unwind (user stop: %s)",
		async (deliverAs, userStop) => {
			const started = createDeferred();
			const finish = createDeferred();
			const harness = await createHarness({ persistSession: true });
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
			harness.setResponses([
				async () => {
					started.resolve();
					await finish.promise;
					return fauxAssistantMessage("interrupted");
				},
				fauxAssistantMessage("must not run"),
			]);
			const activeTurn = session.prompt("start");
			try {
				await Promise.race([started.promise, activeTurn]);
				session.requestAbort({ userStop });
				expect(session.isStreaming).toBe(true);
				await session.sendCustomMessage({ customType: "notice", content: "FYI", display: false }, { deliverAs });
				const savedStop = existsSync(marker) ? readFileSync(marker, "utf8") : undefined;
				expect(savedStop?.split("\n")[0]).toBe(userStop ? "stopped" : undefined);
			} finally {
				finish.resolve();
				await activeTurn;
			}
			await session.waitForSessionInputIdle();
			expect(session.isQueuedWorkSuspended).toBe(true);
			expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		},
	);

	it("#376 lifts the stop when an admitted prompt encounters a new queued-work pause", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
		session.requestAbort({ userStop: true });
		await session.followUp("already queued");
		harness.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("later done")]);
		let pause: { release(): void } | undefined;
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "session_action_update") pause ??= session.acquireQueuedWorkPause();
		});
		try {
			await session.promptUntilAccepted("candidate", {
				liftUserStop: true,
				queueIfBusy: true,
				streamingBehavior: "followUp",
			});
			expect(existsSync(marker)).toBe(false);
			expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		} finally {
			unsubscribe();
			pause?.release();
		}
		await session.waitForSessionInputIdle();
		expect(getUserTexts(harness).sort()).toEqual(["already queued", "candidate"]);
	});

	it("#376 parks a steer on an empty reopened stopped session", async () => {
		const source = await createHarness({ persistSession: true });
		harnesses.push(source);
		source.sessionManager.flushNow();
		source.session.requestAbort({ userStop: true });
		await source.session.disposeAsync({ kernelSnapshot: false });
		const reopened = await createHarness({ existingSessionFile: source.session.sessionFile! });
		harnesses.push(reopened);
		const { session } = reopened;
		const payload = {
			...agentMessagePayload("agentmsg_steer_after_reopen", "hold this steer", session.sessionId),
			deliveryMode: "steer" as const,
		};
		await session.acceptAgentMessagePrompt(createAgentSessionMessagePrompt(payload), {
			customMessage: createAgentSessionMessage(payload),
			queueIfBusy: true,
			streamingBehavior: "steer",
		});
		await session.waitForSessionInputIdle();
		expect(session.hasQueuedAgentMessage(payload.id)).toBe(true);
		expect(reopened.eventsOfType("agent_start")).toHaveLength(0);
		reopened.setResponses([fauxAssistantMessage("user resumed"), fauxAssistantMessage("steer delivered")]);
		await session.prompt("resume", { liftUserStop: true });
		await session.waitForSessionInputIdle();
		expect(session.hasQueuedAgentMessage(payload.id)).toBe(false);
		expect(reopened.eventsOfType("agent_start")).toHaveLength(2);
	});

	it("#376 removes a saved user stop when a prompt is admitted", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
		session.requestAbort({ userStop: true });
		expect(readFileSync(marker, "utf8")).toBe("stopped\n");
		harness.setResponses([fauxAssistantMessage("resumed")]);
		await session.prompt("allowed prompt", { liftUserStop: true });
		expect(session.isQueuedWorkSuspended).toBe(false);
		expect(existsSync(marker)).toBe(false);
		expect(getUserTexts(harness)).toEqual(["allowed prompt"]);
	});

	it.each([
		{
			name: "an explicit user prompt",
			resume: async (harness: Harness) => {
				harness.setResponses([fauxAssistantMessage("user turn done")]);
				await harness.session.prompt("explicit user resume");
			},
			userTexts: ["explicit user resume"],
		},
		{
			name: "resumeQueuedWork",
			resume: async (harness: Harness) => {
				harness.session.resumeQueuedWork();
				await Promise.resolve();
			},
			userTexts: [] as string[],
		},
	])("does not admit a late agent message across an abort and $name", async ({ resume, userTexts }) => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.requestAbort();
		const lateAgentMessage = harness.session.acceptAgentMessagePrompt(
			agentPromptText("agentmsg_after_abort", "late child result"),
		);
		const lateRejection = expect(lateAgentMessage).rejects.toThrow("queued session input is suspended");
		await lateRejection;

		await resume(harness);
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(userTexts);
	});

	it("#174 counts distinct typed IDs in parked, prefix, primary and next-turn records", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const message = (index: number) =>
			createAgentSessionMessage(agentMessagePayload(`agentmsg-${index}`, `message ${index}`, session.sessionId));
		const queue = (index: number) => session.queueAgentMessagePrompt(`message ${index}`, "followUp", message(index));
		const park = (index: number) => session.sendCustomMessage(message(index), { deliverAs: "nextTurn" });
		withStreaming(harness, true);
		try {
			await queue(0);
			const snapshot = session.getSessionActionRecoverySnapshot();
			const [action] = snapshot.actions;
			if (action.payload.kind !== "turn") throw new Error("Expected a recovery turn");
			const prefixes = Array.from({ length: 18 }, (_, index) => ({
				id: `restored-record-${index}`,
				ownerActionId: action.id,
				role: index > 15 ? ("next_turn" as const) : ("prefix" as const),
				message: message(index + 1),
			}));
			session.clearQueue();
			await session.restoreSessionActions({
				...snapshot,
				actions: [{ ...action, payload: { ...action.payload, records: [...prefixes, ...action.payload.records] } }],
			});

			await park(18); // Same ID in recovery and in the parked buffer.
			await session.sendCustomMessage(
				{ ...message(99), customType: "not-an-agent-message" },
				{ deliverAs: "nextTurn" },
			);
			await expect(queue(19)).resolves.toBe(true); // The 20th distinct typed ID.
			expect(session.clearQueuedUserMessagesMatching((text) => text === "message 19").followUp).toEqual([
				"message 19",
			]);
			await park(19); // This ID now exists only in parked context.
			await expect(queue(19)).resolves.toBe(true); // An incoming duplicate does not need a slot.
			// Keep the 20th ID exclusively parked so omitting parked IDs would let overflow through.
			expect(session.clearQueuedUserMessagesMatching((text) => text === "message 19").followUp).toEqual([
				"message 19",
			]);
			const parked = session.getPendingNextTurnMessageSnapshots();
			await expect(
				session.acceptAgentMessagePrompt("overflow", { streamingBehavior: "steer", customMessage: message(20) }),
			).rejects.toThrow(AgentMessageQueueCapacityError);
			expect(session.getFollowUpMessages()).toEqual(["message 0"]);
			expect(session.getSteeringMessages()).toEqual([]);
			expect(session.getPendingNextTurnMessageSnapshots()).toEqual(parked);
		} finally {
			withStreaming(harness, false);
		}
	});

	it("#174 caps repeated admissions of one agent message ID", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const message = () => createAgentSessionMessage(agentMessagePayload("agentmsg-dup", "dup", session.sessionId));
		const queue = () => session.queueAgentMessagePrompt("dup", "followUp", message());
		withStreaming(harness, true);
		try {
			for (let index = 0; index < 20; index++) {
				await expect(queue()).resolves.toBe(true);
			}
			await expect(queue()).rejects.toThrow(AgentMessageQueueCapacityError);
			expect(session.unfinishedActionCount).toBe(20);
		} finally {
			withStreaming(harness, false);
		}
	});

	it("#174 does not charge delivered next-turn records while their run is active", async () => {
		const reached = createDeferred();
		const release = createDeferred();
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const message = (index: number) =>
			createAgentSessionMessage(agentMessagePayload(`agentmsg-${index}`, `message ${index}`, session.sessionId));
		await session.sendCustomMessage(message(0), { deliverAs: "nextTurn" });
		harness.setResponses([
			async () => {
				reached.resolve();
				await release.promise;
				return fauxAssistantMessage("done");
			},
		]);
		const running = session.prompt("running");
		try {
			await reached.promise;
			for (let index = 1; index <= 20; index++) {
				await session.queueAgentMessagePrompt(`queued ${index}`, "followUp", message(index));
			}
			expect(session.getFollowUpMessages()).toHaveLength(20);
			session.clearQueue();
		} finally {
			release.resolve();
			await running;
		}
	});

	it.each(["ordinary", "injected"] as const)("#174 leaves context parked when %s enqueue throws", async (kind) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const failure = new Error("enqueue failed");
		const enqueue = vi.spyOn(fenceInternals(harness)._actionStore, "enqueue").mockImplementationOnce(() => {
			throw failure;
		});
		withStreaming(harness, true);
		try {
			await parkNextTurn(harness, "context A");
			await parkNextTurn(harness, "context B");
			const submit =
				kind === "ordinary"
					? () => session.prompt("user turn", { streamingBehavior: "followUp" })
					: () => session.promptHeartbeat(heartbeatJob(), { streamingBehavior: "followUp" });
			await expect(submit()).rejects.toThrow(failure);
			expect(session.queuedActionCount).toBe(0);
			expect(session.getPendingNextTurnMessageSnapshots().map(getMessageText)).toEqual(["context A", "context B"]);
			await submit();
			expect(session.queuedActionCount).toBe(1);
			expect(session.getPendingNextTurnMessageSnapshots()).toEqual([]);
			session.clearQueue();
			expect(session.getPendingNextTurnMessageSnapshots().map(getMessageText)).toEqual(["context A", "context B"]);
		} finally {
			enqueue.mockRestore();
			withStreaming(harness, false);
		}
	});

	it.each(["clear", "remove", "abort"] as const)("#178 re-parks recovered prefixes after %s", async (method) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		await parkNextTurn(harness, "ordinary context");
		const recovered = {
			role: "custom" as const,
			customType: "recovered",
			content: "recovered context",
			display: false,
			timestamp: 1,
		};
		session.stagePendingNextTurnMessages([recovered]);
		session.releaseStagedNextTurnMessages();
		withStreaming(harness, true);
		try {
			if (method === "abort") {
				const abort = new AbortController();
				const admitted = createDeferred();
				const prompt = session.promptAndWait("cancel me", {
					streamingBehavior: "followUp",
					signal: abort.signal,
					preflightResult: () => admitted.resolve(),
				});
				const rejected = expect(prompt).rejects.toThrow("cancelled");
				await admitted.promise;
				abort.abort();
				await rejected;
			} else {
				await session.prompt("cancel me", { streamingBehavior: "followUp", followUpQueueKey: "cancel-key" });
				if (method === "clear") expect(session.clearQueue().followUp).toEqual(["cancel me"]);
				else expect(session.removeQueuedFollowUp("cancel-key")).toBe(true);
			}
			expect(session.hasRecoveredNextTurnContext).toBe(true);
		} finally {
			withStreaming(harness, false);
		}
		harness.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("again")]);
		await session.prompt("next");
		await session.prompt("later");
		expect(
			conversationMessages(session)
				.filter((message) => message.role === "custom" && getMessageText(message).endsWith(" context"))
				.map(getMessageText),
		).toEqual(["ordinary context", "recovered context"]);
		expect(session.hasRecoveredNextTurnContext).toBe(false);
	});

	it("#174 keeps prefixes singly owned across reentrant queue admission and cancellation", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		await parkNextTurn(harness, "context A");
		await parkNextTurn(harness, "context B");
		const originalPrefixes = session.getPendingNextTurnMessageSnapshots();
		expect(originalPrefixes.map(getMessageText)).toEqual(["context A", "context B"]);

		function prefixOwnership() {
			return {
				actions: session.getSessionActionRecoverySnapshot().actions.map(({ payload }) =>
					payload.kind === "turn"
						? {
								text: payload.text,
								prefixes: payload.records
									.filter((record) => record.role === "prefix")
									.map((record) => record.message),
							}
						: payload,
				),
				parked: session.getPendingNextTurnMessageSnapshots(),
			};
		}

		let submitted = false;
		let secondPrompt: Promise<void> | undefined;
		let beforeCancel: ReturnType<typeof prefixOwnership> | undefined;
		withStreaming(harness, true);
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "session_action_update" || submitted) return;
			submitted = true;
			secondPrompt = session.prompt("second", { streamingBehavior: "followUp" });
			beforeCancel = prefixOwnership();
			session.clearQueue();
		});
		try {
			await session.prompt("first", { streamingBehavior: "followUp" });
			await secondPrompt;
			expect(beforeCancel).toEqual({
				actions: [
					{ text: "first", prefixes: originalPrefixes },
					{ text: "second", prefixes: [] },
				],
				parked: [],
			});
			expect(prefixOwnership()).toEqual({ actions: [], parked: originalPrefixes });
			expect(session.hasRecoveredNextTurnContext).toBe(false);
			expect(session.queuedActionCount).toBe(0);
		} finally {
			unsubscribe();
			withStreaming(harness, false);
		}
	});

	it("#174 admits the first agent steer behind 20 human follow-ups without losing parked context", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const text = agentPromptText("agentmsg_first", "first agent message");
		const message = createAgentSessionMessage(
			agentMessagePayload("agentmsg_first", "first agent message", harness.session.sessionId),
		);
		const followUps = Array.from({ length: 20 }, (_, index) => `human ${index}`);
		withStreaming(harness, true);
		try {
			for (const followUp of followUps) await harness.session.followUp(followUp);
			await parkNextTurn(harness, "context A");
			await parkNextTurn(harness, "context B");
			await harness.session.acceptAgentMessagePrompt(text, { streamingBehavior: "steer", customMessage: message });
			expect(harness.session.getFollowUpMessages()).toEqual(followUps);
			expect(harness.session.getSteeringMessages()).toEqual([text]);
			expect(harness.session.getPendingNextTurnMessageSnapshots()).toEqual([]);
			harness.session.clearQueue();
			expect(harness.session.getPendingNextTurnMessageSnapshots().map(getMessageText)).toEqual([
				"context A",
				"context B",
			]);
		} finally {
			withStreaming(harness, false);
		}
	});

	it("restores next-turn context from cancelled actions in action order", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const firstPrompt = agentPromptText("agentmsg_restore_first", "first");
		const secondPrompt = agentPromptText("agentmsg_restore_second", "second");
		withStreaming(harness, true);
		await parkNextTurn(harness, "context A");
		await harness.session.queueAgentMessagePrompt(firstPrompt, "followUp");
		await parkNextTurn(harness, "context B");
		await harness.session.queueAgentMessagePrompt(secondPrompt, "followUp");

		expect(harness.session.clearQueue().followUp).toEqual([firstPrompt, secondPrompt]);
		expect(harness.session.getPendingNextTurnMessageSnapshots().map(getMessageText)).toEqual([
			"context A",
			"context B",
		]);
		withStreaming(harness, false);
	});

	it("delivers next-turn context when the first preparing turn is cancelled", async () => {
		const firstPrompt = agentPromptText("agentmsg_cancel_first", "cancelled");
		let cancelFirst: (() => void) | undefined;
		const batchSizes: number[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						batchSizes.push(event.inputs.length);
						cancelFirst?.();
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.setFollowUpMode("all");
		let cleared: { steering: string[]; followUp: string[] } | undefined;
		cancelFirst = () => {
			cleared ??= harness.session.clearQueuedUserMessagesMatching((text) => text === firstPrompt);
		};
		let sawNextTurnContext = false;
		harness.setResponses([
			(context) => {
				sawNextTurnContext = context.messages.some(
					(message) => message.role === "user" && getMessageText(message) === "carry this",
				);
				return fauxAssistantMessage("done");
			},
		]);

		const pause = harness.session.acquireQueuedWorkPause();
		await parkNextTurn(harness, "carry this");
		await harness.session.queueAgentMessagePrompt(firstPrompt, "followUp");
		// Both inputs stay in one priority class so the agent message keeps the batch anchor.
		await harness.session.followUp("surviving", undefined, { priority: "background" });
		pause.release();
		await harness.session.waitForIdle();

		expect(cleared).toEqual({ steering: [], followUp: [firstPrompt] });
		// The hooks rerun after the cancellation so inputs lists only the delivered turn.
		expect(batchSizes).toEqual([2, 1]);
		expect(sawNextTurnContext).toBe(true);
		expect(getUserTexts(harness)).toEqual(["surviving"]);
	});
});

describe("AgentSession action commit-fence races", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it.each([
		...["turn", "command"].flatMap((kind) =>
			(["pause", "clear", "restart", "dispose"] as const).map((interruption) => ({
				kind: kind as ActionKind,
				interruption,
			})),
		),
	])("settles a $kind with the $interruption commit-fence outcome", async ({ kind, interruption }) => {
		const harness = await createHarness();
		harnesses.push(harness);
		if (kind === "turn") harness.setResponses([fauxAssistantMessage("done")]);
		const text = kind === "turn" ? "commit-fence turn" : "/autonomous status";
		const reached = createDeferred();
		const releaseFence = createDeferred();
		const internals = fenceInternals(harness);
		const acquireFence = internals._acquireSessionActionCommitFence.bind(internals);
		internals._acquireSessionActionCommitFence = async () => {
			if (internals._actionStore.unfinishedActions().length === 0) return acquireFence();
			reached.resolve();
			await releaseFence.promise;
			return acquireFence();
		};

		let completion: Promise<void>;
		if (kind === "turn") {
			expect(await harness.session.followUp(text, undefined, { resumeIfIdle: true })).toBe(true);
			const action = internals._actionStore.unfinishedActions()[0];
			if (!action) throw new Error("Expected an owned turn action");
			completion = internals._actionStore.ticketFor(action).ticket.completed;
		} else {
			completion = harness.session.promptAndWait(text);
		}
		const outcome = completion.then(
			() => ({ status: "resolved" as const }),
			(error: unknown) => ({ status: "rejected" as const, error }),
		);
		await reached.promise;

		let pause: { release(): void } | undefined;
		if (interruption === "pause") pause = harness.session.acquireQueuedWorkPause();
		else if (interruption === "clear") {
			expect(harness.session.clearQueue().followUp).toEqual([text]);
		} else if (interruption === "restart") harness.session.abortForUpdateRestart();
		else harness.session.dispose();
		releaseFence.resolve();

		if (interruption === "pause" || interruption === "restart") {
			await harness.session.waitForSessionInputCheckpoint();
			expect(deliveredCount(harness, kind, text)).toBe(0);
			expect(harness.session.getSessionActionRecoverySnapshot().actions).toHaveLength(1);
			if (interruption === "pause") pause?.release();
			else harness.session.resumeQueuedWork();
			expect(await outcome).toEqual({ status: "resolved" });
			await harness.session.waitForIdle();
			expect(deliveredCount(harness, kind, text)).toBe(1);
			expect(harness.session.getSessionActionRecoverySnapshot().actions).toHaveLength(0);
		} else {
			const settled = await outcome;
			expect(settled.status).toBe("rejected");
			if (settled.status !== "rejected") throw new Error("Expected terminal interruption to reject");
			expect(settled.error).toEqual(
				expect.objectContaining({
					message:
						interruption === "clear"
							? "Queued agent message was cleared before delivery."
							: kind === "command"
								? "Session disposed before prompt completion."
								: "Session disposed before prompt delivery.",
				}),
			);
			expect(deliveredCount(harness, kind, text)).toBe(0);
			expect(harness.session.getSessionActionRecoverySnapshot().actions).toHaveLength(0);
		}
	});

	it.each([
		{
			name: "commit fence",
			hold: async (harness: Harness) => {
				const fence = await fenceInternals(harness)._acquireSessionActionCommitFence();
				return () => fence.release();
			},
		},
		{
			name: "queued-work pause",
			hold: async (harness: Harness) => {
				const pause = harness.session.acquireQueuedWorkPause();
				return () => pause.release();
			},
		},
	])("cancels an admission-blocked prompt held by the $name without leaking the fence", async ({ hold }) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const release = await hold(harness);
		const controller = new AbortController();
		const prompt = harness.session.promptUntilAccepted("blocked prompt", { signal: controller.signal });
		await yieldToEventLoop();

		controller.abort();
		await expect(prompt).rejects.toMatchObject({
			name: "PromptAdmissionCancelledError",
			message: "Prompt admission was cancelled.",
		});

		const nextFencePromise = fenceInternals(harness)._acquireSessionActionCommitFence();
		release();
		const nextFence = await nextFencePromise;
		nextFence.release();
		expect(getUserTexts(harness)).toEqual([]);
	});

	it("rejects an agent message when clear wins core admission", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const fence = await fenceInternals(harness)._acquireSessionActionCommitFence();
		const payload = agentMessagePayload("agentmsg_clear_race", "clear race", harness.session.sessionId);
		const accepted = harness.session.acceptAgentMessagePrompt(createAgentSessionMessagePrompt(payload), {
			customMessage: createAgentSessionMessage(payload),
			queueIfBusy: true,
			streamingBehavior: "steer",
		});
		await Promise.resolve();

		harness.session.clearQueuedAgentMessages();
		fence.release();

		await expect(accepted).rejects.toThrow("Agent message was cleared before admission");
		expect(harness.session.unfinishedActionCount).toBe(0);
	});

	it("rejects a prompt waiting behind tree navigation when the session is disposed", async () => {
		const treeHookReached = createDeferred();
		const treeHookGate = createDeferred();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_tree", async () => {
						treeHookReached.resolve();
						await treeHookGate.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("one");
		const target = harness.sessionManager.getEntries().find((entry) => entry.type === "message");
		expect(target).toBeDefined();
		await harness.session.prompt("two");

		const navigation = harness.session.navigateTree(target!.id, { summarize: false });
		await treeHookReached.promise;
		const prompt = harness.session.prompt("blocked prompt");

		harness.session.dispose();
		try {
			await expect(prompt).rejects.toThrow(
				"Cannot admit a session action because the session is disposing or disposed.",
			);
		} finally {
			treeHookGate.resolve();
		}
		await expect(navigation).resolves.toMatchObject({ cancelled: false });
	});

	it("preserves pause-held arrival order between injected and ordinary prompts", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first done"), fauxAssistantMessage("second done")]);
		const internals = fenceInternals(harness);
		const pause = harness.session.acquireQueuedWorkPause();
		const injectedMessage = {
			role: "custom" as const,
			customType: "injected-order-probe",
			content: "earlier injected prompt",
			display: true,
			details: {},
			timestamp: Date.now(),
		};

		const injected = internals._promptInjectedMessage("earlier injected prompt", injectedMessage, {
			returnAfterAccepted: true,
		});
		const ordinary = harness.session.promptUntilAccepted("later ordinary prompt");
		await yieldToEventLoop();
		pause.release();
		await Promise.all([injected, ordinary]);
		await harness.session.waitForIdle();

		expect(
			harness.session.messages
				.map((message) => getMessageText(message))
				.filter((text) => text === "earlier injected prompt" || text === "later ordinary prompt"),
		).toEqual(["earlier injected prompt", "later ordinary prompt"]);
	});

	it("keeps each prefix with its primary when dispatching an all-mode batch", async () => {
		const deliveredMessages: string[] = [];
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				deliveredMessages.push(
					...context.messages.map(getMessageText).filter((text) => !text.startsWith("[harness-digest]")),
				);
				return fauxAssistantMessage("done");
			},
		]);
		harness.session.setFollowUpMode("all");
		await harness.session.restoreFollowUpMessage("primary A", undefined, {
			prefixMessages: [createContextMessage("prefix A")],
		});
		await harness.session.restoreFollowUpMessage("primary B", undefined, {
			prefixMessages: [createContextMessage("prefix B")],
		});
		await harness.session.sendCustomMessage(
			{ customType: "shared-next-turn", content: "shared next turn", display: false },
			{ deliverAs: "nextTurn" },
		);

		harness.session.resumeQueuedWork();
		await harness.session.waitForIdle();

		expect(deliveredMessages).toEqual(["prefix A", "shared next turn", "primary A", "prefix B", "primary B"]);
	});
});

describe("AgentSession scheduler scenarios", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("S1: delivers mid-run steering, follow-up, command, and custom inputs in order", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const waiting = await createWaitingHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.session.setFollowUpMode("all");

		const countsAtUserMessageStart: Array<{ text: string; pending: number }> = [];
		harness.session.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "user") {
				countsAtUserMessageStart.push({
					text: getMessageText(event.message),
					pending: harness.session.queuedActionCount,
				});
			}
		});

		let batchedUsers: string[] | undefined;
		let batchSawImage = false;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const sawSteer = context.messages.some(
					(message) => message.role === "user" && getMessageText(message) === "s1",
				);
				return fauxAssistantMessage(sawSteer ? "handled s1" : "missing s1");
			},
			(context) => {
				const sawCustom = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "steer custom"),
				);
				return fauxAssistantMessage(sawCustom ? "handled steer custom" : "missing steer custom");
			},
			fauxAssistantMessage("handled extension steer"),
			fauxAssistantMessage("f1 done"),
			(context) => {
				batchedUsers = context.messages
					.filter((message) => message.role === "user")
					.map((message) => getMessageText(message));
				batchSawImage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "image" && part.data === "image-data"),
				);
				return fauxAssistantMessage("f2 batch done");
			},
		]);

		// Phase 1: queue all input kinds while the run is gated.
		await waitForToolStart;
		await harness.session.steer("s1");
		await harness.session.sendCustomMessage(
			{ customType: "queue-test", content: "steer custom", display: true, details: {} },
			{ deliverAs: "steer" },
		);
		expect(extensionApi).toBeDefined();
		extensionApi?.sendUserMessage("extension steer", { deliverAs: "steer" });
		await harness.session.followUp("f1");
		await harness.session.prompt("/autonomous status", { streamingBehavior: "followUp" });
		await harness.session.followUp("f2");
		await harness.session.sendCustomMessage(
			{
				customType: "queue-test-follow-up",
				content: [
					{ type: "text", text: "follow-up custom" },
					{ type: "image", data: "image-data", mimeType: "image/png" },
				],
				display: true,
				details: {},
			},
			{ deliverAs: "followUp" },
		);

		// Phase 2: queued work stays in session queues, not Agent queues.
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		const pendingAfterQueueing = harness.session.queuedActionCount;
		expect(pendingAfterQueueing).toBeGreaterThan(0);
		expect(harness.session.getFollowUpMessages()).toContain("f1");
		expect(harness.session.getFollowUpMessages()).toContain("f2");

		releaseToolExecution();
		await promptPromise;
		await harness.session.waitForIdle();

		// Phase 3: steering inside the run, follow-ups after it, f2 + custom batched (all mode).
		expect(getAssistantTexts(harness)).toEqual([
			"",
			"handled s1",
			"handled steer custom",
			"handled extension steer",
			"f1 done",
			"f2 batch done",
		]);
		expect(getUserTexts(harness)).toEqual(["start", "s1", "extension steer", "f1", "f2"]);
		expect(batchedUsers).toContain("f2");
		expect(batchedUsers).toContain("follow-up custom");
		expect(batchSawImage).toBe(true);

		// Phase 4: the command is a durable hard boundary between f1 and f2.
		const rows = harness.session.messages.map((message) =>
			message.role === "custom" ? `custom:${message.customType}` : `${message.role}`,
		);
		const userTexts = harness.session.messages.map((message) =>
			message.role === "user" ? getMessageText(message) : undefined,
		);
		const f1Index = userTexts.indexOf("f1");
		const f2Index = userTexts.indexOf("f2");
		const commandIndex = rows.indexOf("custom:session_slash_command");
		expect(commandIndex).toBeGreaterThan(f1Index);
		expect(commandIndex).toBeLessThan(f2Index);
		expect(rows).toContain("custom:autonomous_status");
		expect(rows).toContain("custom:queue-test");
		expect(rows).toContain("custom:queue-test-follow-up");

		// Phase 5: every queued input left the pending count before its message_start.
		expect(harness.session.queuedActionCount).toBe(0);
		const queuedStarts = countsAtUserMessageStart.filter((entry) => entry.text !== "start");
		expect(queuedStarts.length).toBeGreaterThan(0);
		for (const entry of queuedStarts) {
			expect(entry.pending).toBeLessThan(pendingAfterQueueing);
		}
		for (let i = 1; i < queuedStarts.length; i++) {
			expect(queuedStarts[i]!.pending).toBeLessThanOrEqual(queuedStarts[i - 1]!.pending);
		}
	});

	it("S2: edits queued work mid-run with coalescing, removal APIs, and steering-stop reconciliation", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		const internals = harness.session as unknown as SteeringStopInternals;
		const agentPrompt = agentPromptText("agentmsg_s2_clear", "clear me");
		const followUpAgentPrompt = agentPromptText("agentmsg_s2_follow", "clear me too");
		const removedInputs = new Set(["first", "second", "same heartbeat", agentPrompt, followUpAgentPrompt]);
		let continuationRemovedInputs: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				continuationRemovedInputs = context.messages
					.filter((message) => message.role === "user")
					.map(getMessageText)
					.filter((text) => removedInputs.has(text));
				return fauxAssistantMessage("continued clean");
			},
			fauxAssistantMessage("keep me done"),
			fauxAssistantMessage("spoof done"),
		]);
		await waitForToolStart;

		// Phase 1: keyed follow-ups coalesce per key.
		const preflights: boolean[] = [];
		await harness.session.prompt("same heartbeat", { streamingBehavior: "followUp", followUpQueueKey: "hb:one" });
		await harness.session.prompt("same heartbeat", { streamingBehavior: "followUp", followUpQueueKey: "hb:two" });
		await harness.session.prompt("same heartbeat", {
			streamingBehavior: "followUp",
			followUpQueueKey: "hb:two",
			preflightResult: (didSucceed: boolean) => preflights.push(didSucceed),
		});
		expect(preflights).toEqual([false]);
		expect(harness.session.getFollowUpMessages()).toEqual(["same heartbeat", "same heartbeat"]);
		await harness.session.followUp("keep me", undefined, { queueKey: "hb:keep" });

		// Phase 2: steering never coalesces.
		await harness.session.steer("first", undefined, { queueKey: "same-steer" });
		await harness.session.steer("second", undefined, { queueKey: "same-steer" });
		expect(harness.session.getSteeringMessages()).toEqual(["first", "second"]);
		expect(internals._steeringStopPending).toBe(true);
		const delivery = harness.session.waitForAgentMessagePromptDelivery("agentmsg_s2_clear");
		await harness.session.queueAgentMessagePrompt(agentPrompt, "steer");

		// Phase 3: keyed duplicates reject both agent-message outcome legs.
		const dupDelivery = expect(harness.session.waitForAgentMessagePromptDelivery("agentmsg_s2_dup")).rejects.toThrow(
			"equivalent follow-up is already pending",
		);
		await expect(
			harness.session.promptAndWait("another duplicate", {
				streamingBehavior: "followUp",
				followUpQueueKey: "hb:two",
				agentMessageId: "agentmsg_s2_dup",
			}),
		).rejects.toThrow("equivalent follow-up is already pending");
		await dupDelivery;
		await expect(
			harness.session.restoreFollowUpMessage("restored duplicate", undefined, {
				queueKey: "hb:two",
				agentMessageId: "agentmsg_s2_restored",
			}),
		).resolves.toBe(false);

		// Phase 4: removal APIs.
		expect(harness.session.removeQueuedFollowUp("hb:one")).toBe(true);
		expect(harness.session.removeQueuedFollowUp("hb:one")).toBe(false);
		expect(harness.session.getFollowUpMessages()).toEqual(["same heartbeat", "keep me"]);
		await harness.session.queueAgentMessagePrompt(followUpAgentPrompt, "followUp");
		const spoofedPlain = agentPromptText("agentmsg_spoof", "ordinary user text");
		await harness.session.followUp(spoofedPlain);
		expect(harness.session.clearQueuedUserMessagesMatching((text) => text.includes("agentmsg_"))).toEqual({
			steering: [agentPrompt],
			followUp: [followUpAgentPrompt],
		});
		await expect(delivery).rejects.toThrow("cleared before delivery");

		// Phase 5: steering-stop reconciliation.
		expect(harness.session.getSteeringMessages()).toEqual(["first", "second"]);
		expect(internals._steeringStopPending).toBe(true);
		expect(harness.session.removeQueuedFollowUp("same-steer")).toBe(true);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(internals._steeringStopPending).toBe(false);
		expect(harness.session.removeQueuedFollowUp("hb:two")).toBe(true);
		expect(harness.session.getFollowUpMessages()).toEqual(["keep me", spoofedPlain]);
		expect(harness.session.clearQueuedUserMessagesMatching((text) => text === spoofedPlain)).toEqual({
			steering: [],
			followUp: [],
		});
		expect(harness.session.getFollowUpMessages()).toEqual(["keep me", spoofedPlain]);

		// Phase 6: the run continues without any removed input.
		releaseToolExecution();
		await promptPromise;
		await harness.session.waitForIdle();
		expect(continuationRemovedInputs).toEqual([]);
		expect(getUserTexts(harness)).toEqual(["start", "keep me", spoofedPlain]);
		expect(getAssistantTexts(harness)).toEqual(["", "continued clean", "keep me done", "spoof done"]);
		expect(harness.session.queuedActionCount).toBe(0);
	});

	it("S3: pause-lease preparation journey with anchor re-preparation and direct handoff", async () => {
		const firstPreparation = createDeferred();
		const prepared: string[] = [];
		const directGate = gatedHook({ prompt: "direct" });
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (event) => {
						if (event.prompt === "direct") return;
						prepared.push(event.prompt);
						if (prepared.length === 1) await firstPreparation.promise;
						return { systemPrompt: `${event.systemPrompt}\nprepared:${event.prompt}` };
					});
				},
				directGate.factory,
			],
		});
		harnesses.push(harness);
		harness.session.setFollowUpMode("all");
		const responseGate = createDeferred();
		let providerSystemPrompt = "";
		harness.setResponses([
			async (context) => {
				providerSystemPrompt = context.systemPrompt ?? "";
				await responseGate.promise;
				return fauxAssistantMessage("remaining response");
			},
			fauxAssistantMessage("direct done"),
			fauxAssistantMessage("late queued done"),
		]);

		// Phase 1: a pause lease holds queued work.
		const removedAgentMessage = agentPromptText("agentmsg_remove", "remove");
		const keptAgentMessage = agentPromptText("agentmsg_keep", "keep");
		const pause = harness.session.acquireQueuedWorkPause();
		await harness.session.followUp("ordinary");
		await harness.session.queueAgentMessagePrompt(removedAgentMessage, "followUp", undefined);
		await harness.session.queueAgentMessagePrompt(keptAgentMessage, "followUp", undefined);
		await harness.session.followUp("last anchor", undefined, {
			queueKey: "heartbeat:one",
			// A heartbeat follow-up is machine input, so it queues behind the agent messages.
			priority: "background",
		});
		expect(prepared).toEqual([]);
		expect(getUserTexts(harness)).toEqual([]);

		// Phase 2: release starts preparation with the last message as batch anchor.
		pause.release();
		await vi.waitFor(() => expect(prepared).toEqual(["last anchor"]));

		// Phase 3: removals during preparation re-prepare around the new anchor.
		expect(harness.session.clearQueuedUserMessagesMatching((text) => text === removedAgentMessage)).toEqual({
			steering: [],
			followUp: [removedAgentMessage],
		});
		expect(harness.session.removeQueuedFollowUp("heartbeat:one")).toBe(true);
		firstPreparation.resolve();
		await vi.waitFor(() => expect(providerSystemPrompt).not.toBe(""));
		expect(harness.session.removeQueuedFollowUp("heartbeat:one")).toBe(false);
		expect(prepared).toEqual(["last anchor", keptAgentMessage]);
		expect(providerSystemPrompt).toContain(`prepared:${keptAgentMessage}`);
		expect(providerSystemPrompt).not.toContain("prepared:last anchor");
		responseGate.resolve();
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["ordinary", keptAgentMessage]);

		// Phase 4: a direct prompt blocks queued work admitted behind it.
		const direct = harness.session.prompt("direct");
		await directGate.reached;
		await harness.session.followUp("late queued", undefined, { resumeIfIdle: true });
		expect(getUserTexts(harness)).toEqual(["ordinary", keptAgentMessage]);
		directGate.release();
		await direct;
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["ordinary", keptAgentMessage, "direct", "late queued"]);
	});

	it("S4: restart abort snapshots queued work and restores it, envelopes as commands", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let providerCalls = 0;
		const firstGate = createDeferred();
		harness.setResponses([
			async () => {
				await firstGate.promise;
				return fauxAssistantMessage("first done");
			},
			() => {
				providerCalls++;
				return fauxAssistantMessage("must not run");
			},
		]);

		// Phase 1: queue a follow-up, a command with images, and an agent-message prompt mid-run.
		const first = harness.session.prompt("first");
		await vi.waitFor(() => expect(harness.session.isStreaming).toBe(true));
		await harness.session.followUp("queued for restart");
		const image = { type: "image" as const, mimeType: "image/png", data: "image-data" };
		await harness.session.prompt("/goal inspect image", { streamingBehavior: "followUp", images: [image] });
		const agentPrompt = agentPromptText("agentmsg_abort", "survive the abort");
		const delivery = harness.session.waitForAgentMessagePromptDelivery("agentmsg_abort");
		await harness.session.queueAgentMessagePrompt(agentPrompt, "followUp");
		let deliverySettled = false;
		void delivery.then(
			() => {
				deliverySettled = true;
			},
			() => {
				deliverySettled = true;
			},
		);

		// Phase 2: abortForUpdateRestart suspends the queue without starting a new turn.
		harness.session.abortForUpdateRestart();
		firstGate.resolve();
		await first.catch(() => undefined);
		await harness.session.agent.waitForIdle();
		await harness.session.waitForSessionInputIdle();
		expect(providerCalls).toBe(0);
		expect(harness.session.getFollowUpMessages()).toEqual(["queued for restart", "/goal inspect image", agentPrompt]);
		expect(harness.session.getSessionActionRecoverySnapshot().actions).toEqual([
			expect.objectContaining({ payload: expect.objectContaining({ text: "queued for restart" }) }),
			expect.objectContaining({
				payload: expect.objectContaining({ text: "/goal inspect image", images: [image] }),
			}),
			expect.objectContaining({
				agentMessageId: "agentmsg_abort",
				payload: expect.objectContaining({ text: agentPrompt }),
			}),
		]);
		expect(deliverySettled).toBe(false);

		// Phase 3: while suspended, triggerTurn rejects promptly.
		const agentPromptSpy = vi.spyOn(harness.session.agent, "prompt");
		await expect(
			harness.session.sendCustomMessage(
				{ customType: "trigger", content: "trigger", display: false },
				{ triggerTurn: true },
			),
		).rejects.toThrow("queued session input is suspended");
		expect(agentPromptSpy).not.toHaveBeenCalled();

		// Phase 4: restore an envelope command and a literal slash message, then resume.
		const command = parseSessionSlashCommand("/autonomous status");
		expect(command).toBeDefined();
		await harness.session.restoreFollowUpMessage(command!.text, undefined, {
			agentMessageId: "agentmsg_restored_command",
			customMessage: createSessionSlashCommandMessage(command!),
		});
		const mismatchedCommand = parseSessionSlashCommand("/autonomous on");
		expect(mismatchedCommand).toBeDefined();
		await harness.session.restoreFollowUpMessage(command!.text, undefined, {
			customMessage: createSessionSlashCommandMessage(mismatchedCommand!),
		});
		await harness.session.restoreFollowUpMessage("/autonomous off", undefined, {
			customMessage: {
				role: "custom",
				customType: "restored-literal",
				content: "/autonomous off",
				display: true,
				timestamp: Date.now(),
			},
		});
		harness.setResponses([
			fauxAssistantMessage("queued handled"),
			fauxAssistantMessage("agent prompt handled"),
			fauxAssistantMessage("literal handled"),
		]);
		expect(harness.session.resumeQueuedWork()).toBe(true);
		await harness.session.waitForIdle();

		// Phase 5: envelope ran as a command, the literal stayed literal, delivery settled.
		expect(harness.session.getAutonomousStatus().enabled).toBe(false);
		expect(
			harness.session.messages.filter(
				(message) =>
					message.role === "custom" &&
					message.customType === "session_slash_command" &&
					(message.details as { command?: { text?: string } } | undefined)?.command?.text === command!.text,
			),
		).toHaveLength(1);
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "restored-literal",
			),
		).toBe(true);
		await expect(delivery).resolves.toBeUndefined();
		expect(getUserTexts(harness)).toContain("queued for restart");
		expect(getUserTexts(harness)).toContain(agentPrompt);
		expect(harness.session.queuedActionCount).toBe(0);
	});

	it("S5: settles queued command delivery before gated completion and rejects completion on failure", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		// Phase 1: delivery settles at the durable append, completion stays gated.
		const started = createDeferred<void>();
		const release = createDeferred<void>();
		vi.spyOn(harness.session, "refine")
			.mockImplementationOnce(async () => {
				started.resolve();
				await release.promise;
				return emptyRefinementResult();
			})
			.mockRejectedValueOnce(new Error("refine execution failed"));
		const pause = harness.session.acquireQueuedWorkPause();
		const id = "agentmsg_gated_command";
		const delivery = harness.session.waitForAgentMessagePromptDelivery(id);
		let completionSettled = false;
		const completion = harness.session.promptAndWait("/refine --local", { agentMessageId: id }).finally(() => {
			completionSettled = true;
		});
		pause.release();
		await started.promise;
		await expect(delivery).resolves.toBeUndefined();
		expect(completionSettled).toBe(false);
		release.resolve();
		await expect(completion).resolves.toBeUndefined();

		// Phase 2: execution failure is delivered but rejects completion.
		const failedPause = harness.session.acquireQueuedWorkPause();
		const failedId = "agentmsg_failed_command";
		const failedDelivery = harness.session.waitForAgentMessagePromptDelivery(failedId);
		const failedCompletion = harness.session.promptAndWait("/refine --local", { agentMessageId: failedId });
		failedPause.release();
		await expect(failedDelivery).resolves.toBeUndefined();
		await expect(failedCompletion).rejects.toThrow("refine execution failed");
	});

	it("S6: auto-refine reviews after real turns, defers while busy, and drops reviews on navigation", async () => {
		const review2Gate = createDeferred();
		const review3Gate = createDeferred();
		const reviewer = vi.fn(
			async (context: { reason: string; turnsSinceLastReview: number }, _signal?: AbortSignal) => {
				if (reviewer.mock.calls.length === 2) await review2Gate.promise;
				if (reviewer.mock.calls.length === 3) await review3Gate.promise;
				return { shouldRefine: true, rationale: "durable lesson", instructions: `lesson ${context.reason}` };
			},
		);
		const harness = await createAutoRefineHarness({
			settings: { autoRefine: { enabled: true, turnInterval: 1, cooldownMs: 0 } },
			autoRefineReviewer: reviewer,
		});
		harnesses.push(harness);
		const previousAgentDir = process.env.PRIME_AGENT_CODING_AGENT_DIR;
		process.env.PRIME_AGENT_CODING_AGENT_DIR = `${harness.tempDir}/agent`;
		try {
			const localDir = getLocalHarnessStateDir(harness.sessionManager.getSessionArtifactDir())!;
			const memoryIds = () => {
				try {
					return Object.keys(loadHarnessState(localDir, "local").entries.memory ?? {});
				} catch {
					return [];
				}
			};
			const busyGate = createDeferred();
			harness.setResponses([
				fauxAssistantMessage("first done"),
				fauxAssistantMessage(
					refinePlanJson("First auto refine", [
						{ action: "create", kind: "memory", id: "auto_one", title: "One", content: "First lesson." },
						{ action: "create", kind: "prompt", id: "auto_rule", title: "Rule", content: "New rule." },
					]),
				),
				fauxAssistantMessage("second done"),
				async () => {
					await busyGate.promise;
					return fauxAssistantMessage("busy done");
				},
				fauxAssistantMessage(
					refinePlanJson("Second auto refine", [
						{ action: "create", kind: "memory", id: "auto_two", title: "Two", content: "Second lesson." },
					]),
				),
				fauxAssistantMessage("fourth done"),
			]);

			// Phase 1: interval review approves and the refine applies durably.
			await harness.session.prompt("first");
			await vi.waitFor(() => expect(memoryIds()).toContain("auto_one"));
			// peterkc/prime-agent#432: this path is not serialized, unlike the other automatic tests.
			expect(loadHarnessState(localDir, "local").entries.prompt).toEqual({});
			expect(reviewer).toHaveBeenCalledTimes(1);
			expect(reviewer.mock.calls[0]![0]).toEqual({ reason: "turn_interval", turnsSinceLastReview: 1 });

			// Phase 2: review resolves while busy -> refine defers.
			await harness.session.prompt("second");
			await vi.waitFor(() => expect(reviewer).toHaveBeenCalledTimes(2));
			const busyPrompt = harness.session.prompt("busy");
			await vi.waitFor(() => expect(harness.session.isStreaming).toBe(true));
			review2Gate.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(memoryIds()).not.toContain("auto_two");

			// Phase 3: the pending review executes at idle without a second review.
			busyGate.resolve();
			await busyPrompt;
			await vi.waitFor(() => expect(memoryIds()).toContain("auto_two"));
			expect(reviewer).toHaveBeenCalledTimes(2);

			// Phase 4: branch navigation discards the in-flight review.
			await harness.session.prompt("fourth");
			await vi.waitFor(() => expect(reviewer).toHaveBeenCalledTimes(3));
			const target = harness.sessionManager
				.getEntries()
				.find((entry) => entry.type === "message" && entry.message.role === "user");
			expect(target).toBeDefined();
			const navigation = harness.session.navigateTree(target!.id, { summarize: false });
			review3Gate.resolve();
			await navigation;
			await harness.session.waitForIdle();
			expect(memoryIds()).toEqual(["auto_one", "auto_two"]);
			expect(harness.getPendingResponseCount()).toBe(0);
		} finally {
			if (previousAgentDir === undefined) {
				delete process.env.PRIME_AGENT_CODING_AGENT_DIR;
			} else {
				process.env.PRIME_AGENT_CODING_AGENT_DIR = previousAgentDir;
			}
		}
	});

	it("waitForIdle parks instead of microtask-spinning while a running bash blocks queued input", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const session = harness.session;
		let releaseBash!: () => void;
		const gate = new Promise<{ exitCode: number | null }>((resolve) => {
			releaseBash = () => resolve({ exitCode: 0 });
		});
		const operations: BashOperations = { exec: async () => await gate };
		const bashPromise = session.executeBash("blocked", undefined, { operations });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(session.isBashRunning).toBe(true);

		harness.setResponses([fauxAssistantMessage("first done"), fauxAssistantMessage("second done")]);
		const firstPrompt = session.prompt("queued while bash runs");
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Count pump scheduling from the idle wait. Unfixed, the wait loop respun the
		// blocked pump purely in microtasks, so the setImmediate below never fired and
		// only the 200th reschedule (the escape hatch) released the gate.
		const internals = session as unknown as { _scheduleSessionInputPump(): void };
		const originalSchedule = internals._scheduleSessionInputPump.bind(session);
		let scheduleCount = 0;
		let secondPrompt: Promise<void> | undefined;
		internals._scheduleSessionInputPump = () => {
			scheduleCount++;
			if (scheduleCount === 200) releaseBash();
			originalSchedule();
		};

		const idle = session.waitForIdle();
		setImmediate(() => {
			// An arrival during the park must not be lost once the busy state clears.
			secondPrompt = session.prompt("queued during park");
			secondPrompt.catch(() => undefined);
			releaseBash();
		});
		await idle;
		await bashPromise;
		await firstPrompt;
		await secondPrompt;

		expect(scheduleCount).toBeLessThan(200);
		expect(getAssistantTexts(harness)).toEqual(["first done", "second done"]);
	});
});

type LateSentAgentMessageHost = {
	_recordLateIpythonSentAgentMessage: (toolCallId: string, message: KernelSentAgentMessage) => void;
	_agentEventQueue: Promise<void>;
	_lateIpythonSentAgentMessages: Map<string, KernelSentAgentMessage[]>;
	_restoreLateIpythonSentAgentMessages: () => void;
};

type KernelHostSession = {
	_createKernelHostHandlers(): HostRequestHandlers;
};

type StateRestoreHost = {
	_onIpythonStateRestored(result: { restored: string[]; failed: string[]; path: string } | undefined): void;
};

const HEARTBEAT_MARKED_PROMPT = "[heartbeat: every 5m run#0]\n\ncheck progress";

const shellCompletion = { pid: 42, command: "npm test", exitCode: 0 };

function kernelHandlers(harness: Harness): HostRequestHandlers {
	return (harness.session as unknown as KernelHostSession)._createKernelHostHandlers();
}

function completeShell(harness: Harness): Promise<unknown> {
	return kernelHandlers(harness)["bash.completed"]!(shellCompletion) as Promise<unknown>;
}

function readShellResult(harness: Harness, command = shellCompletion.command): Promise<unknown> {
	return kernelHandlers(harness)["bash.consumed"]!({ pid: shellCompletion.pid, command }) as Promise<unknown>;
}

function parkNextTurn(harness: Harness, content: string): Promise<void> {
	return harness.session.sendCustomMessage(
		{ customType: "next-turn", content, display: true, details: {} },
		{ deliverAs: "nextTurn" },
	);
}

function shellMessages(harness: Harness): unknown[] {
	return harness.session.messages.filter(
		(message) => message.role === "custom" && message.customType === ASYNC_BASH_COMPLETION_CUSTOM_TYPE,
	);
}

describe("AgentSession queue regressions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("ENG-5991: interrupt delivers every queued steering message in one new turn and stays abort-only at the edges", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("queued handled"),
			fauxAssistantMessage("injected handled"),
			fauxAssistantMessage("later handled"),
		]);
		await waitForToolStart;
		await harness.session.steer("first");
		await completeShell(harness);
		await harness.session.steer("second");
		expect(harness.session.abortAndSendQueued()).toBe(true);
		await harness.session.steer("later", undefined, { priority: "background" });
		releaseToolExecution();
		await Promise.all([promptPromise, harness.session.waitForIdle()]);
		expect(getUserTexts(harness)).toEqual(["start", "first", "second", "later"]);
		expect(getAssistantTexts(harness)).toEqual(["", "queued handled", "injected handled", "later handled"]);
		expect(harness.session.steeringMode).toBe("one-at-a-time");
		await harness.session.followUp("follow-up boundary");
		expect(harness.session.abortAndSendQueued()).toBe(false);
		expect(harness.session.getFollowUpMessages()).toEqual(["follow-up boundary"]);
		harness.session.clearQueue();
		harness.session.resumeQueuedWork();
		await harness.session.steer("queued for restart");
		harness.session.abortForUpdateRestart();
		expect(harness.session.abortAndSendQueued()).toBe(false);
		expect(harness.session.getSteeringMessages()).toEqual(["queued for restart"]);
		await expect(
			harness.session.sendCustomMessage({ customType: "g", content: "t", display: false }, { triggerTurn: true }),
		).rejects.toThrow("queued session input is suspended");
	});

	it("ENG-4531: persists sent agent messages that arrive after their Python cell completes", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "ipython_4531",
			toolName: "ipython",
			content: [{ type: "text", text: "" }],
			details: { status: "ok" },
			isError: false,
			timestamp: Date.now(),
		};
		harness.session.sessionManager.appendMessage(
			fauxAssistantMessage(fauxToolCall("ipython", { code: "background_send" }), { stopReason: "toolUse" }),
		);
		harness.session.sessionManager.appendMessage(toolResult);
		harness.session.agent.state.messages.push(toolResult);
		const lateMessage = {
			id: "agentmsg_late_4531",
			message: "Background review finished.",
			deliveryStatus: "delivered" as const,
			target: { activeSessionId: "worker-active", sessionId: "worker-session", sessionName: "Worker" },
		};
		const events: string[] = [];
		const unsubscribe = harness.session.subscribe((event) => events.push(event.type));
		const host = harness.session as unknown as LateSentAgentMessageHost;

		host._recordLateIpythonSentAgentMessage(toolResult.toolCallId, lateMessage);
		await host._agentEventQueue;
		unsubscribe();

		expect(toolResult.details).toMatchObject({ sentAgentMessages: [lateMessage] });
		expect(
			harness.session.sessionManager
				.getEntries()
				.some((entry) => entry.type === "custom" && entry.customType === "ipython_sent_agent_message"),
		).toBe(true);
		expect(events).toContain("ipython_sent_agent_message");
		expect(
			harness.session
				.buildSessionContext()
				.messages.find(
					(message): message is ToolResultMessage =>
						message.role === "toolResult" && message.toolCallId === toolResult.toolCallId,
				)?.details,
		).toMatchObject({ sentAgentMessages: [lateMessage] });

		// A rebuilt transcript re-attaches the receipt; receipts for abandoned branches are dropped.
		toolResult.details = { status: "ok" };
		host._restoreLateIpythonSentAgentMessages();
		expect(toolResult.details).toMatchObject({ sentAgentMessages: [lateMessage] });
		host._lateIpythonSentAgentMessages.set("ipython_other_branch", [
			{
				id: "agentmsg_other_branch",
				message: "Stale branch receipt.",
				deliveryStatus: "delivered",
				target: { activeSessionId: "other", sessionId: "other-session" },
			},
		]);
		host._restoreLateIpythonSentAgentMessages();
		expect(host._lateIpythonSentAgentMessages.has("ipython_other_branch")).toBe(false);
	});

	it("ENG-4531: preserves the custom message when direct delivery races with active work", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Original turn complete."),
			fauxAssistantMessage("Agent message handled."),
		]);
		await waitForToolStart;
		const payload: AgentSessionMessagePayload = {
			id: "agentmsg_4531",
			source: AGENT_MESSAGE_SOURCE,
			message: "Queue behind the active turn.",
			target: { activeSessionId: "worker-active", sessionId: "worker-session" },
		};

		await harness.session.acceptAgentMessagePrompt(createAgentSessionMessagePrompt(payload), {
			customMessage: createAgentSessionMessage(payload),
			streamingBehavior: "followUp",
			queueIfBusy: true,
		});

		const queued = harness.session.getSessionActionRecoverySnapshot().actions[0];
		expect(queued?.payload.kind === "turn" ? queued.payload.customMessage : undefined).toMatchObject({
			customType: "agent_message",
			details: { message: "Queue behind the active turn." },
		});
		releaseToolExecution();
		await promptPromise;
		await harness.session.agent.waitForIdle();
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "agent_message",
			),
		).toBe(true);
	});

	it("ENG-4482: orders a heartbeat after an earlier prompt with a slow input handler", async () => {
		const inputReached = createDeferred();
		const inputGate = createDeferred();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text !== "ordinary first") return;
						inputReached.resolve();
						await inputGate.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		const providerOrder: string[] = [];
		harness.setResponses([
			(context) => {
				providerOrder.push(getMessageText(context.messages.at(-1)));
				return fauxAssistantMessage("first done");
			},
			(context) => {
				providerOrder.push(getMessageText(context.messages.at(-1)));
				return fauxAssistantMessage("heartbeat done");
			},
		]);

		const ordinary = harness.session.prompt("ordinary first");
		await inputReached.promise;
		const heartbeat = harness.session.promptHeartbeat(heartbeatJob());
		inputGate.resolve();
		await Promise.all([ordinary, heartbeat]);
		await harness.session.waitForIdle();

		expect(providerOrder).toEqual(["ordinary first", HEARTBEAT_MARKED_PROMPT]);
	});

	it.each(["tree navigation", "automatic reload", "session input pause"] as const)(
		"#376 admits a waiting typed prompt after %s",
		async (interruption) => {
			const harness = await createHarness();
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			harness.setResponses([fauxAssistantMessage("initial reply"), fauxAssistantMessage("typed reply")]);
			await session.prompt("initial prompt");
			const pause = session.acquireQueuedWorkPause();
			const prompt = session.promptUntilAccepted("waiting typed prompt");
			try {
				expect(session.hasPendingAdmissionWaiters).toBe(true);
				if (interruption === "tree navigation") {
					const target = sessionManager.getEntries().find((entry) => entry.type === "message");
					expect(await session.navigateTree(target!.id)).toMatchObject({ cancelled: false });
				} else if (interruption === "automatic reload") {
					expect(await session.autoReload({ changedAreas: ["settings"], isIdle: () => true })).toBe("reloaded");
				} else {
					session.acquireSessionInputPause().release();
				}
				expect(harness.eventsOfType("agent_start")).toHaveLength(1);
			} finally {
				pause.release();
				await Promise.allSettled([prompt]);
			}
			await prompt;
			await session.waitForSessionInputIdle();
			const earlierPrompts = interruption === "tree navigation" ? [] : ["initial prompt"];
			expect(getUserTexts(harness)).toEqual([...earlierPrompts, "waiting typed prompt"]);
		},
	);

	it.each(["typed prompt", "extension turn"] as const)(
		"#376 admits a waiting %s when clearQueue cancels a preparing turn",
		async (kind) => {
			const hook = gatedHook({ prompt: "preparing follow-up" });
			const harness = await createHarness({ extensionFactories: [hook.factory] });
			harnesses.push(harness);
			const { session } = harness;
			harness.setResponses([fauxAssistantMessage("typed reply")]);
			try {
				await session.followUp("preparing follow-up", undefined, { resumeIfIdle: true });
				await hook.reached;
				const prompt =
					kind === "typed prompt"
						? session.promptUntilAccepted("waiting typed prompt")
						: session.sendCustomMessage(
								{ customType: "trigger", content: "waiting trigger", display: false },
								{ triggerTurn: true },
							);
				try {
					expect(session.hasPendingAdmissionWaiters).toBe(true);
					expect(session.clearQueue().followUp).toEqual(["preparing follow-up"]);
				} finally {
					hook.release();
					await Promise.allSettled([prompt]);
				}
				await prompt;
				await session.waitForSessionInputIdle();
				if (kind === "typed prompt") expect(getUserTexts(harness)).toEqual(["waiting typed prompt"]);
				else
					expect(session.messages).toContainEqual(
						expect.objectContaining({ role: "custom", content: "waiting trigger" }),
					);
			} finally {
				hook.release();
			}
		},
	);

	it("#376 admits a typed steer when input admission is paused during its input handler", async () => {
		const inputReached = createDeferred();
		const inputGate = createDeferred();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text !== "typed steer") return;
						inputReached.resolve();
						await inputGate.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("steer reply"),
		]);
		const { session } = harness;
		try {
			await Promise.race([waitForToolStart, promptPromise]);
			const steer = session.promptUntilAccepted("typed steer", { streamingBehavior: "steer" });
			try {
				await Promise.race([inputReached.promise, steer]);
				session.acquireSessionInputPause().release();
			} finally {
				inputGate.resolve();
				await Promise.allSettled([steer]);
			}
			await steer;
			expect(session.getSteeringMessages()).toEqual(["typed steer"]);
		} finally {
			releaseToolExecution();
			await promptPromise;
		}
		await session.waitForSessionInputIdle();
		expect(getUserTexts(harness)).toEqual(["start", "typed steer"]);
	});

	it.each(["tree navigation", "session input pause"] as const)(
		"#376 refuses a waiting idle heartbeat after %s",
		async (interruption) => {
			const harness = await createHarness();
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			harness.setResponses([fauxAssistantMessage("initial reply"), fauxAssistantMessage("must not run")]);
			await session.prompt("initial prompt");
			const pause = session.acquireQueuedWorkPause();
			const heartbeat = session.promptHeartbeat(heartbeatJob());
			try {
				expect(session.hasPendingAdmissionWaiters).toBe(true);
				if (interruption === "tree navigation") {
					const target = sessionManager.getEntries().find((entry) => entry.type === "message");
					expect(await session.navigateTree(target!.id)).toMatchObject({ cancelled: false });
				} else {
					session.acquireSessionInputPause().release();
				}
			} finally {
				pause.release();
			}
			await expect(heartbeat).rejects.toThrow("invalidated before admission");
			expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		},
	);

	it("#376 refuses a waiting idle heartbeat when clearQueue cancels a preparing turn", async () => {
		const hook = gatedHook({ prompt: "preparing follow-up" });
		const harness = await createHarness({ extensionFactories: [hook.factory] });
		harnesses.push(harness);
		const { session } = harness;
		harness.setResponses([fauxAssistantMessage("must not run")]);
		try {
			await session.followUp("preparing follow-up", undefined, { resumeIfIdle: true });
			await hook.reached;
			const pause = session.acquireQueuedWorkPause();
			const heartbeat = session.promptHeartbeat(heartbeatJob());
			try {
				expect(session.hasPendingAdmissionWaiters).toBe(true);
				expect(session.clearQueue().followUp).toEqual(["preparing follow-up"]);
			} finally {
				hook.release();
				pause.release();
			}
			await expect(heartbeat).rejects.toThrow("invalidated before admission");
		} finally {
			hook.release();
		}
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("#376 delivers both heartbeats waiting to resume a stopped session", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		session.requestAbort({ userStop: true });
		harness.setResponses([fauxAssistantMessage("first done"), fauxAssistantMessage("second done")]);
		const pause = session.acquireQueuedWorkPause();
		const job = heartbeatJob();
		const options = { streamingBehavior: "followUp" } as const;
		const results = Promise.allSettled([
			session.promptHeartbeat(job, options),
			session.promptHeartbeat({ ...job, id: "second-job", prompt: "check the second job" }, options),
		]);
		pause.release();
		expect(await results).toEqual(Array.from({ length: 2 }, () => ({ status: "fulfilled", value: undefined })));
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		harness.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("ok")));
		await session.prompt("user resumes", { liftUserStop: true });
		await session.waitForSessionInputIdle();
		expect(
			session.messages
				.filter((message) => message.role === "custom" && message.customType === HEARTBEAT_PROMPT_CUSTOM_TYPE)
				.map(getMessageText),
		).toEqual([HEARTBEAT_MARKED_PROMPT, "[heartbeat: every 5m run#0]\n\ncheck the second job"]);
	});

	it("#376 delivers a bash completion waiting behind a prompt that resumes the session", async () => {
		const inputReached = createDeferred();
		const inputGate = createDeferred();
		const harness = await createHarness({
			extensionFactories: [
				(pi) =>
					pi.on("input", async () => {
						inputReached.resolve();
						await inputGate.promise;
					}),
			],
		});
		harnesses.push(harness);
		const { session } = harness;
		session.requestAbort({ userStop: true });
		harness.setResponses([fauxAssistantMessage("prompt done"), fauxAssistantMessage("notice handled")]);
		const prompt = session.prompt("ordinary first", { liftUserStop: true });
		try {
			await Promise.race([inputReached.promise, prompt]);
			const notice = completeShell(harness);
			inputGate.resolve();
			const [, outcome] = await Promise.allSettled([prompt, notice]);
			expect(outcome).toMatchObject({ status: "fulfilled" });
			await prompt;
			await session.waitForIdle();
			expect(shellMessages(harness)).toEqual([expect.objectContaining({ details: shellCompletion })]);
		} finally {
			inputGate.resolve();
			await Promise.allSettled([prompt]);
		}
	});

	it("ENG-4482: waits for a queued-work pause before admitting a streaming heartbeat", async () => {
		const started = createDeferred();
		const turnGate = createDeferred();
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([
			async () => {
				started.resolve();
				await turnGate.promise;
				return fauxAssistantMessage("original done");
			},
			fauxAssistantMessage("heartbeat done"),
		]);

		const originalTurn = harness.session.prompt("start");
		await started.promise;
		const pause = harness.session.acquireQueuedWorkPause();
		const checkpointWaiters = (harness.session as unknown as { _sessionInputCheckpointWaiters: Set<() => void> })
			._sessionInputCheckpointWaiters;
		const admissionBlocked = createDeferred();
		const originalAdd = checkpointWaiters.add.bind(checkpointWaiters);
		const addWaiter = vi.spyOn(checkpointWaiters, "add").mockImplementation((waiter) => {
			admissionBlocked.resolve();
			return originalAdd(waiter);
		});
		const heartbeat = harness.session.promptHeartbeat(heartbeatJob(), { streamingBehavior: "followUp" });
		await admissionBlocked.promise;
		addWaiter.mockRestore();
		expect(harness.session.getSessionActionRecoverySnapshot().actions).toHaveLength(0);

		pause.release();
		await heartbeat;
		expect(harness.session.getSessionActionRecoverySnapshot().actions).toHaveLength(1);
		turnGate.resolve();
		await originalTurn;
		await harness.session.waitForIdle();
		expect(harness.session.getSessionActionRecoverySnapshot().actions).toHaveLength(0);
	});

	it("ENG-4482: preserves next-turn context order across queued heartbeat admission", async () => {
		const started = createDeferred();
		const turnGate = createDeferred();
		const harness = await createHarness();
		harnesses.push(harness);
		let deliveredOrder: string[] = [];
		harness.setResponses([
			async () => {
				started.resolve();
				await turnGate.promise;
				return fauxAssistantMessage("original turn complete");
			},
			(context) => {
				deliveredOrder = context.messages
					.map(getMessageText)
					.filter((text) => ["context A", "context B", HEARTBEAT_MARKED_PROMPT].includes(text));
				return fauxAssistantMessage("heartbeat handled");
			},
		]);

		const originalTurn = harness.session.prompt("start");
		await started.promise;
		expect(harness.session.isStreaming).toBe(true);
		expect(harness.session.unfinishedActionCount).toBe(1);
		expect(harness.session.hasPendingSessionWork).toBe(false);
		expect(shouldDeferHeartbeatCronJob(heartbeatJob(), harness.session)).toBe(false);
		await parkNextTurn(harness, "context A");
		await harness.session.promptHeartbeat(heartbeatJob(), { streamingBehavior: "followUp" });
		await parkNextTurn(harness, "context B");
		turnGate.resolve();
		await originalTurn;
		await harness.session.waitForIdle();

		expect(deliveredOrder).toEqual(["context A", "context B", HEARTBEAT_MARKED_PROMPT]);
	});

	it.each([
		{
			behavior: "followUp" as const,
			queued: (harness: Harness) => harness.session.clearQueue(),
			expected: { steering: [], followUp: [HEARTBEAT_MARKED_PROMPT] },
		},
		{
			behavior: "steer" as const,
			queued: (harness: Harness) => {
				expect(harness.session.removeQueuedFollowUp("heartbeat:heartbeat-test")).toBe(true);
				return { steering: [], followUp: [] };
			},
			expected: { steering: [], followUp: [] },
		},
	])("ENG-4482: removes a queued $behavior heartbeat prompt by queue key", async ({ behavior, queued, expected }) => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
		]);
		await waitForToolStart;
		await harness.session.promptHeartbeat(heartbeatJob(), { streamingBehavior: behavior });

		expect(harness.session.queuedActionCount).toBe(1);
		expect(queued(harness)).toEqual(expected);
		expect(harness.session.queuedActionCount).toBe(0);

		releaseToolExecution();
		await promptPromise;
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["start"]);
	});

	it.each([
		{ name: "restart epoch", count: 1, delivered: 1 },
		{ name: "running after message_end", count: 1, delivered: 1 },
		{ name: "busy handoff", count: 1, delivered: 1 },
		{ name: "mixed batch", count: 2, delivered: 1 },
		{ name: "undelivered batch", count: 2, delivered: 0 },
	])("#172 settles only durable actions after deferred dispatch: $name", async ({ name, count, delivered }) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const store = fenceInternals(harness)._actionStore;
		session.setFollowUpMode("all");
		harness.setResponses([fauxAssistantMessage("done")]);
		const texts = Array.from({ length: count }, (_, index) => `message ${index}`);
		const waiters = [];
		withStreaming(harness, true);
		try {
			for (const text of texts) {
				const delivery = session.waitForAgentMessagePromptDelivery(text);
				const completion = session.waitForAgentMessagePromptCompletion(text);
				expect(await session.followUp(text, undefined, { agentMessageId: text })).toBe(true);
				const action = store.queuedActions().at(-1);
				if (!action) throw new Error("Expected queued turn action");
				waiters.push({ delivery, completion, ticket: store.ticketFor(action).ticket });
			}
		} finally {
			withStreaming(harness, false);
		}

		const error = new Error("deferred dispatch failed");
		const busy = vi.spyOn(session, "isBashRunning", "get");
		const originalPrompt = session.agent.prompt.bind(session.agent);
		const prompt = vi.spyOn(session.agent, "prompt").mockImplementationOnce(async (messages) => {
			const batch = Array.isArray(messages) ? messages : [messages];
			const userMessages = batch.filter((message) => message.role === "user");
			expect(userMessages.map(getMessageText)).toEqual(texts);
			if (name === "running after message_end") {
				await originalPrompt(messages);
				expect(store.unfinishedActions().map((action) => action.lifecycle.state)).toEqual(["running"]);
			} else {
				session.agent.state.messages.push(...userMessages.slice(0, delivered));
			}
			if (name === "busy handoff") busy.mockReturnValue(true);
			else session.abortForUpdateRestart();
			throw error;
		});
		try {
			session.resumeQueuedWork();
			await session.waitForSessionInputIdle();
			expect(session.unfinishedActionCount).toBe(count - delivered);
			expect(session.isSessionActive).toBe(count !== delivered || name === "busy handoff");
			expect(session.getFollowUpMessages()).toEqual(texts.slice(delivered));
			expect(getUserTexts(harness)).toEqual(texts.slice(0, delivered));
			for (const [index, waiter] of waiters.entries()) {
				// Race against an immediately resolved sentinel so a missing settlement fails, not hangs.
				const observed = <T>(promise: Promise<T>) => Promise.race([promise, Promise.resolve("pending")]);
				if (index < delivered) {
					await expect(observed(waiter.ticket.delivered)).resolves.toEqual({ status: "delivered" });
					await expect(observed(waiter.delivery)).resolves.toBeUndefined();
					await expect(observed(waiter.ticket.completed)).rejects.toBe(error);
					await expect(observed(waiter.completion)).rejects.toBe(error);
				} else {
					await expect(observed(waiter.ticket.delivered)).resolves.toBe("pending");
					await expect(observed(waiter.delivery)).resolves.toBe("pending");
					await expect(observed(waiter.ticket.completed)).resolves.toBe("pending");
					await expect(observed(waiter.completion)).resolves.toBe("pending");
				}
			}
		} finally {
			busy.mockRestore();
		}
		session.resumeQueuedWork();
		await session.waitForSessionInputIdle();
		expect(session.unfinishedActionCount).toBe(0);
		expect(session.isSessionActive).toBe(false);
		expect(session.getSessionActionRecoverySnapshot().actions).toEqual([]);
		await session.waitForSessionInputCheckpoint();
		await session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(texts);
		expect(prompt).toHaveBeenCalledTimes(delivered === count ? 1 : 2);
		for (const waiter of waiters.slice(delivered)) {
			await expect(waiter.ticket.delivered).resolves.toEqual({ status: "delivered" });
			await expect(waiter.delivery).resolves.toBeUndefined();
			await expect(waiter.ticket.completed).resolves.toBeUndefined();
			await expect(waiter.completion).resolves.toBeUndefined();
		}
	});

	it.each([true, false])("#208 terminal preflight failure preserves recovered context: %s", async (recovered) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const notice = createContextMessage("recovered context");
		if (recovered) session.restorePendingNextTurnMessages([notice]);
		await session.sendCustomMessage(
			{ customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE, content: "ordinary context", display: false },
			{ deliverAs: "nextTurn" },
		);
		withStreaming(harness, true);
		try {
			await session.prompt("failing turn", { streamingBehavior: "followUp", agentMessageId: "failing" });
		} finally {
			withStreaming(harness, false);
		}
		const model = vi.spyOn(session, "model", "get").mockReturnValue(undefined);
		const failed = expect(session.waitForAgentMessagePromptCompletion("failing")).rejects.toThrow("No model");
		try {
			session.resumeQueuedWork();
			await failed;
			await session.waitForIdle();
		} finally {
			model.mockRestore();
		}
		expect(session.getNextTurnRecoverySnapshot()).toEqual({ ordinary: [], recovered: recovered ? [notice] : [] });
		expect(session.hasRecoveredNextTurnContext).toBe(recovered);
		expect(session.unfinishedActionCount).toBe(0);
		expect(getUserTexts(harness)).toEqual([]);

		harness.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("again")]);
		await session.prompt("retry");
		await session.prompt("later");
		expect(conversationMessages(session).filter((message) => message.role === "custom")).toEqual(
			recovered ? [notice] : [],
		);
		expect(getUserTexts(harness)).toEqual(["retry", "later"]);
		expect(session.hasRecoveredNextTurnContext).toBe(false);
	});

	it("#208 replays only undelivered recovered prefixes after terminal dispatch failure", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const delivered = createContextMessage("delivered context");
		const undelivered = createContextMessage("undelivered context");
		session.restorePendingNextTurnMessages([delivered, undelivered]);
		withStreaming(harness, true);
		try {
			await session.prompt("failing turn", { streamingBehavior: "followUp", agentMessageId: "failing" });
		} finally {
			withStreaming(harness, false);
		}
		const error = new Error("dispatch failed");
		vi.spyOn(session.agent, "prompt").mockImplementationOnce(async (messages) => {
			const batch = Array.isArray(messages) ? messages : [messages];
			const prefix = batch.find((message) => getMessageText(message) === delivered.content);
			if (!prefix) throw new Error("Expected recovered prefix");
			session.agent.state.messages.push(prefix);
			throw error;
		});
		const failed = expect(session.waitForAgentMessagePromptCompletion("failing")).rejects.toBe(error);
		session.resumeQueuedWork();
		await failed;
		await session.waitForIdle();
		expect(session.getNextTurnRecoverySnapshot()).toEqual({ ordinary: [], recovered: [undelivered] });
		harness.setResponses([fauxAssistantMessage("done")]);
		await session.prompt("retry");
		expect(conversationMessages(session).filter((message) => message.role === "custom")).toEqual([
			delivered,
			undelivered,
		]);
	});

	it("#208 user stop defers recovered prefixes without duplicating them", async () => {
		const gate = gatedHook({ prompt: "queued turn" });
		const harness = await createHarness({ extensionFactories: [gate.factory] });
		harnesses.push(harness);
		const { session } = harness;
		const notice = createContextMessage("recovered context");
		session.restorePendingNextTurnMessages([notice]);
		withStreaming(harness, true);
		try {
			await session.prompt("queued turn", { streamingBehavior: "followUp" });
		} finally {
			withStreaming(harness, false);
		}
		session.resumeQueuedWork();
		await gate.reached;
		try {
			session.requestAbort({ userStop: true });
		} finally {
			gate.release();
		}
		await session.waitForSessionInputIdle();
		expect(session.getFollowUpMessages()).toEqual(["queued turn"]);
		expect(session.getPendingNextTurnMessageSnapshots()).toEqual([]);
		harness.setResponses([fauxAssistantMessage("done")]);
		session.resumeQueuedWork();
		await session.waitForIdle();
		expect(
			conversationMessages(session).filter(
				(message) => message.role === "custom" && message.customType === notice.customType,
			),
		).toEqual([notice]);
	});

	it("ENG-4530: retries only undelivered input after partial scheduler delivery", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.sendCustomMessage(
			{
				customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
				content: "restore context",
				display: true,
				details: { restored: true },
			},
			{ deliverAs: "nextTurn" },
		);
		withStreaming(harness, true);
		await harness.session.prompt("queued prompt", { streamingBehavior: "followUp" });
		withStreaming(harness, false);
		vi.spyOn(harness.session.agent, "prompt").mockImplementationOnce(async (messages) => {
			const batch = Array.isArray(messages) ? messages : [messages];
			harness.session.agent.state.messages.push(batch[0]);
			harness.session.acquireQueuedWorkPause();
			throw new Error("partial delivery failed");
		});

		harness.session.resumeQueuedWork();
		await harness.session.waitForSessionInputIdle();

		const [queued] = harness.session.getSessionActionRecoverySnapshot().actions;
		expect(queued).toBeDefined();
		expect(queued?.payload).toMatchObject({ kind: "turn", text: "queued prompt" });
		if (!queued || queued.payload.kind !== "turn") throw new Error("Expected an undelivered turn action");
		expect(queued.payload.records.filter((record) => record.role === "prefix")).toEqual([]);
		expect(conversationMessages(harness.session)).toEqual([
			expect.objectContaining({ customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE }),
		]);
	});

	it("ENG-4530: queues restore context as a prefix record on the next queued turn", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
		harnesses.push(harness);
		let providerSawRestoreContext = false;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			(context) => {
				providerSawRestoreContext = context.messages.some((message) =>
					getMessageText(message).includes("2 names were restored."),
				);
				return fauxAssistantMessage("queued turn complete");
			},
		]);
		await waitForToolStart;
		(harness.session as unknown as StateRestoreHost)._onIpythonStateRestored({
			restored: ["alpha", "beta"],
			failed: [],
			path: "/tmp/kernel-state.dill",
		});
		await harness.session.prompt("stop the heartbeat", { streamingBehavior: "followUp" });

		const [queued] = harness.session.getSessionActionRecoverySnapshot().actions;
		const prefixMessages =
			queued?.payload.kind === "turn"
				? queued.payload.records.filter((record) => record.role === "prefix").map((record) => record.message)
				: [];
		expect(prefixMessages).toHaveLength(1);
		expect(prefixMessages[0]).toMatchObject({
			role: "custom",
			customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
			display: true,
			details: { restored: true },
		});

		releaseToolExecution();
		await promptPromise;
		await harness.session.waitForIdle();

		expect(providerSawRestoreContext).toBe(true);
		expect(getUserTexts(harness)).toEqual(["start", "stop the heartbeat"]);
	});

	it("#240: a new restore notice replaces the one that waits in staged context", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const oldNotice = {
			role: "custom" as const,
			customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
			content: "old restore notice",
			display: true,
			details: { restored: true, lostNames: ["stillLost", "revived"] },
			timestamp: 1,
		};
		const otherContext = { ...oldNotice, customType: "python_skills_unavailable", content: "other staged context" };
		session.stagePendingNextTurnMessages([], [oldNotice, otherContext]);
		(session as unknown as StateRestoreHost)._onIpythonStateRestored({
			restored: ["revived"],
			failed: [],
			path: "/tmp/kernel-state.dill",
		});
		session.releaseStagedNextTurnMessages();

		harness.setResponses([fauxAssistantMessage("done")]);
		await session.prompt("next prompt");

		const delivered = conversationMessages(session).filter((message) => message.role === "custom");
		expect(delivered).toHaveLength(2);
		expect(delivered).toContainEqual(otherContext);
		expect(delivered).toContainEqual(
			expect.objectContaining({
				content: expect.stringContaining("1 names were restored."),
				details: { restored: true, lostNames: ["stillLost"] },
			}),
		);
	});

	it.each([
		{
			name: "replaces it and the new one",
			result: { restored: ["revived"], failed: [], path: "/tmp/kernel-state.dill" },
			contents: ["1 names were restored.", "other staged context"],
		},
		{ name: "drops it when the kernel reported nothing", result: undefined, contents: ["other staged context"] },
	])("#940: a restore notice staged after the new kernel's report: $name", async ({ result, contents }) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const oldNotice = {
			role: "custom" as const,
			customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
			content: "old restore notice",
			display: true,
			details: { restored: true, lostNames: ["stillLost", "revived"] },
			timestamp: 1,
		};
		(session as unknown as StateRestoreHost)._onIpythonStateRestored(result);
		session.stagePendingNextTurnMessages(
			[],
			[oldNotice, { ...oldNotice, customType: "python_skills_unavailable", content: "other staged context" }],
		);
		session.releaseStagedNextTurnMessages();

		harness.setResponses([fauxAssistantMessage("done")]);
		await session.prompt("next prompt");

		const delivered = conversationMessages(session).filter((message) => message.role === "custom");
		expect(delivered.map((message) => getMessageText(message)).sort()).toEqual(
			contents.map((content) => expect.stringContaining(content)),
		);
		expect(delivered.filter((message) => message.customType === IPYTHON_STATE_RESTORED_CUSTOM_TYPE)).toEqual(
			result ? [expect.objectContaining({ details: { restored: true, lostNames: ["stillLost"] } })] : [],
		);
	});

	it("#940: context staged without a restore notice does not repeat the report that a turn already took", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session } = harness;
		const restoreNotices = () =>
			conversationMessages(session).filter(
				(message) => message.role === "custom" && message.customType === IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
			);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		(session as unknown as StateRestoreHost)._onIpythonStateRestored({
			restored: ["alpha"],
			failed: [],
			path: "/tmp/kernel-state.dill",
		});
		await session.prompt("first prompt");
		expect(restoreNotices()).toHaveLength(1);

		const otherContext = {
			role: "custom" as const,
			customType: "python_skills_unavailable",
			content: "other staged context",
			display: true,
			timestamp: 1,
		};
		session.stagePendingNextTurnMessages([], [otherContext]);
		session.releaseStagedNextTurnMessages();
		await session.prompt("second prompt");

		expect(conversationMessages(session)).toContainEqual(otherContext);
		expect(restoreNotices()).toHaveLength(1);
	});

	it("#2068: consumes shell steering at the next tool boundary without waiting for idle", async () => {
		const started = createDeferred();
		const release = createDeferred();
		const order: string[] = [];
		let consumed = { streaming: false, completedRuns: -1, text: "" };
		const tool: AgentTool = {
			name: "hold",
			label: "Hold",
			description: "Hold the current tool until released",
			parameters: Type.Object({}),
			execute: async () => {
				order.push("tool-start");
				started.resolve();
				await release.promise;
				order.push("tool-end");
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [tool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			(context) => {
				consumed = {
					streaming: harness.session.isStreaming,
					completedRuns: harness.eventsOfType("agent_end").length,
					text: getMessageText(context.messages.at(-1)),
				};
				order.push("shell-consumed");
				return fauxAssistantMessage("Inspected the shell result.");
			},
		]);
		const original = harness.session.prompt("Continue working.");
		try {
			await started.promise;
			await expect(completeShell(harness)).resolves.toEqual({});
			order.push("shell-queued");
			expect(order).toEqual(["tool-start", "shell-queued"]);
			expect(harness.session.getFollowUpMessages()).toEqual([]);
			expect(harness.session.getSteeringMessages()).toHaveLength(1);
			expect(harness.session.getSessionActionRecoverySnapshot().actions).toContainEqual(
				expect.objectContaining({ delivery: "next_turn_boundary" }),
			);
		} finally {
			release.resolve();
			await original;
		}
		await harness.session.waitForIdle();

		expect(order).toEqual(["tool-start", "shell-queued", "tool-end", "shell-consumed"]);
		expect(consumed).toMatchObject({ streaming: true, completedRuns: 1 });
		expect(consumed.text).toBe('[bash-done pid:42 exit:0]\n\nCommand: "npm test"');
		expect(shellMessages(harness)).toHaveLength(1);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
		expect(harness.eventsOfType("agent_end")).toHaveLength(2);
	});
	it("#2068: re-parks pending next-turn messages a withdrawn notice captured as prefixes", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
		harnesses.push(harness);
		let providerSawParkedContext = false;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Finished the original work."),
			(context) => {
				providerSawParkedContext = context.messages.some((message) => getMessageText(message) === "carry this");
				return fauxAssistantMessage("Follow-up turn complete.");
			},
		]);
		await waitForToolStart;
		// A parked next-turn message waits for the next turn; the queued notice
		// captures it as a prefix record while it waits in the steering lane.
		await parkNextTurn(harness, "carry this");
		await completeShell(harness);
		const [notice] = harness.session.getSessionActionRecoverySnapshot().actions;
		const prefixes =
			notice?.payload.kind === "turn" ? notice.payload.records.filter((record) => record.role === "prefix") : [];
		expect(prefixes.map((record) => getMessageText(record.message))).toEqual(["carry this"]);
		expect(harness.session.getSteeringMessages()).toHaveLength(1);
		// pids are reused across handles, so another command must not withdraw this notice.
		await readShellResult(harness, "other command");
		expect(harness.session.getSteeringMessages()).toHaveLength(1);
		// pid reuse can queue an identical key twice; one read withdraws one notice.
		await completeShell(harness);
		expect(harness.session.getSteeringMessages()).toHaveLength(2);
		await readShellResult(harness);
		expect(harness.session.getSteeringMessages()).toHaveLength(1);
		await readShellResult(harness);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		// Withdrawing the notice hands its captured prefix records back to the next turn.
		expect(harness.session.getPendingNextTurnMessageSnapshots().map(getMessageText)).toEqual(["carry this"]);

		releaseToolExecution();
		await promptPromise;
		await harness.session.waitForIdle();
		expect(shellMessages(harness)).toEqual([]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		await harness.session.prompt("next turn");
		await harness.session.waitForIdle();
		expect(providerSawParkedContext).toBe(true);
	});

	it("#2023: keeps extension-origin queued slash-command text out of command dispatch", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const commandRuns: string[] = [];
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args) => {
							commandRuns.push(args);
						},
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("first turn complete"),
			fauxAssistantMessage("queued follow-up handled by model"),
		]);
		await waitForToolStart;

		extensionApi?.sendUserMessage("/testcmd queued", { deliverAs: "followUp" });
		releaseToolExecution();
		await promptPromise;
		await harness.session.waitForIdle();

		expect(commandRuns).toEqual([]);
		expect(getUserTexts(harness)).toEqual(["start", "/testcmd queued"]);
		expect(getAssistantTexts(harness)).toContain("queued follow-up handled by model");
	});

	it.each([
		{
			kind: "steering",
			queue: (harness: Harness) => harness.session.steer("stop heartbeat", undefined, { resumeIfIdle: true }),
		},
		{
			kind: "follow-up",
			queue: (harness: Harness) => harness.session.followUp("continue after end", undefined, { resumeIfIdle: true }),
		},
	])("ENG-4653: starts a new turn for $kind queued from agent_end", async ({ kind, queue }) => {
		const harness = await createHarness();
		harnesses.push(harness);
		const secondTurnStarted = createDeferred();
		harness.setResponses([
			fauxAssistantMessage("first turn complete"),
			() => {
				secondTurnStarted.resolve();
				return fauxAssistantMessage("second turn");
			},
		]);
		let queued = false;
		const unsubscribe = harness.session.agent.subscribe(async (event) => {
			if (event.type !== "agent_end" || queued) return;
			queued = true;
			await queue(harness);
		});

		await harness.session.prompt("start");
		await secondTurnStarted.promise;
		await harness.session.waitForIdle();
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.queuedActionCount).toBe(0);
		unsubscribe();

		expect(getUserTexts(harness)).toEqual(["start", kind === "steering" ? "stop heartbeat" : "continue after end"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
		expect(harness.eventsOfType("agent_end")).toHaveLength(2);
	});

	it("ENG-4653: starts a turn for an explicit steering message accepted while idle", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const turnStarted = createDeferred();
		harness.setResponses([
			() => {
				turnStarted.resolve();
				return fauxAssistantMessage("idle steering handled");
			},
		]);

		await harness.session.steer("recover stale routing", undefined, { resumeIfIdle: true });
		await turnStarted.promise;
		await harness.session.waitForIdle();
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.queuedActionCount).toBe(0);

		expect(getUserTexts(harness)).toEqual(["recover stale routing"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
	});
});

type StoppedInput = {
	name: string;
	submit(harness: Harness): Promise<unknown>;
	delivered(harness: Harness): number;
};

const countText = (harness: Harness, text: string): number =>
	harness.session.messages.filter((message) => message.role !== "assistant" && getMessageText(message).includes(text))
		.length;

const stoppedInputs: StoppedInput[] = [
	{ name: "bash notice", submit: completeShell, delivered: (harness) => shellMessages(harness).length },
	{
		name: "extension user message",
		submit: (harness) => harness.session.sendUserMessage("held user message"),
		delivered: (harness) => countText(harness, "held user message"),
	},
	{
		name: "extension turn",
		submit: (harness) =>
			harness.session.sendCustomMessage(
				{ customType: "trigger", content: "held trigger", display: false },
				{ triggerTurn: true },
			),
		delivered: (harness) => countText(harness, "held trigger"),
	},
];

describe("#673 automatic input while the user has stopped the session", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const create = async (options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> => {
		const harness = await createHarness({ persistSession: true, ...options });
		harnesses.push(harness);
		harness.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("ok")));
		return harness;
	};
	const marker = (harness: Harness): string => join(harness.sessionManager.getSessionArtifactDir()!, "user-stop");
	const resume = async (harness: Harness): Promise<void> => {
		await harness.session.prompt("user resumes", { liftUserStop: true });
		await harness.session.waitForSessionInputIdle();
	};

	it.each(stoppedInputs)("holds a $name until the user resumes", async ({ submit, delivered }) => {
		const harness = await create();
		const { session } = harness;
		session.requestAbort({ userStop: true });

		await submit(harness);
		await session.waitForSessionInputIdle();

		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		expect(existsSync(marker(harness))).toBe(true);
		expect(session.queuedActionCount).toBe(1);
		await resume(harness);
		expect(delivered(harness)).toBe(1);
	});

	it.each(stoppedInputs)("keeps a $name that a user stop catches before delivery", async ({ submit, delivered }) => {
		const gate = gatedHook();
		const harness = await create({ extensionFactories: [gate.factory] });
		const { session } = harness;
		const submitted = submit(harness);
		await gate.reached;

		session.requestAbort({ userStop: true });
		gate.release();
		await submitted;
		await session.waitForSessionInputIdle();

		expect(getAssistantTexts(harness)).toEqual([]);
		expect(session.queuedActionCount).toBe(1);
		await resume(harness);
		expect(delivered(harness)).toBe(1);
	});

	const prompts: Array<[string, (session: Harness["session"]) => Promise<void>]> = [
		["prompt()", (session) => session.prompt("plain")],
		["an interactive prompt()", (session) => session.prompt("plain", { source: "interactive" })],
		["promptUntilAccepted()", (session) => session.promptUntilAccepted("plain")],
		["promptAndWait()", (session) => session.promptAndWait("plain")],
	];

	it.each(prompts)("refuses %s without liftUserStop and keeps the stop", async (_name, submit) => {
		const harness = await create();
		harness.session.requestAbort({ userStop: true });

		await expect(submit(harness.session)).rejects.toThrow("Pass liftUserStop: true");

		expect(harness.session.queuedActionCount).toBe(0);
		expect(existsSync(marker(harness))).toBe(true);
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
	});

	const automatic: Array<[string, (session: Harness["session"]) => Promise<unknown>]> = [
		["extension message", (session) => session.sendUserMessage("in flight")],
		["host continuation", (session) => session.prompt("in flight", { internalPrompt: true })],
	];

	it.each(automatic)("queues an %s that a stop catches in an input handler", async (name, submit) => {
		const reached = createDeferred();
		const gate = createDeferred();
		const harness = await create({
			extensionFactories: [
				(pi) =>
					pi.on("input", async () => {
						reached.resolve();
						await gate.promise;
					}),
				(pi) =>
					pi.on("before_agent_start", async () => {
						reached.resolve();
						await gate.promise;
					}),
			],
		});
		const submitted = submit(harness.session);
		await reached.promise;

		harness.session.requestAbort({ userStop: true });
		gate.resolve();
		// A host continuation skips the input handlers, so it was already admitted and is cancelled.
		if (name === "host continuation") await expect(submitted).rejects.toThrow("aborted before delivery");
		else await submitted;

		expect(harness.session.queuedActionCount).toBe(name === "host continuation" ? 0 : 1);
		expect(getAssistantTexts(harness)).toEqual([]);
	});

	it.each(stoppedInputs)("queues a $name that waits for admission when the stop arrives", async ({ submit }) => {
		const harness = await create();
		const pause = harness.session.acquireQueuedWorkPause();
		const submitted = submit(harness);
		try {
			expect(harness.session.hasPendingAdmissionWaiters).toBe(true);
			harness.session.requestAbort({ userStop: true });
		} finally {
			pause.release();
		}

		await submitted;

		expect(harness.session.queuedActionCount).toBe(1);
		expect(getAssistantTexts(harness)).toEqual([]);
	});

	it.each(stoppedInputs)("queues a $name that arrives while the stopped run unwinds", async ({ submit }) => {
		const started = createDeferred();
		const finish = createDeferred();
		const harness = await create();
		harness.setResponses([
			async () => {
				started.resolve();
				await finish.promise;
				return fauxAssistantMessage("interrupted");
			},
		]);
		const running = harness.session.prompt("start");
		try {
			await started.promise;
			harness.session.requestAbort({ userStop: true });
			expect(harness.session.isStreaming).toBe(true);

			await submit(harness);
		} finally {
			finish.resolve();
			await running;
		}
		await harness.session.waitForSessionInputIdle();

		expect(harness.session.isUserStopped).toBe(true);
		expect(harness.session.queuedActionCount).toBe(1);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
	});

	it("refuses an RPC prompt that a stop catches in an input handler", async () => {
		const reached = createDeferred();
		const gate = createDeferred();
		const harness = await create({
			extensionFactories: [
				(pi) =>
					pi.on("input", async () => {
						reached.resolve();
						await gate.promise;
					}),
			],
		});
		const submitted = harness.session.prompt("in flight", { source: "rpc" });
		await reached.promise;

		harness.session.requestAbort({ userStop: true });
		gate.resolve();

		await expect(submitted).rejects.toThrow("invalidated before admission");
		expect(harness.session.queuedActionCount).toBe(0);
	});

	it.each(stoppedInputs)(
		"keeps one transcript copy of a $name when the stop arrives before the transcript has it",
		async ({ submit, delivered }) => {
			const harness = await create();
			const off = harness.session.agent.subscribe((event) => {
				if (event.type !== "message_start" || harness.session.isUserStopped) return;
				expect(harness.session.messages).not.toContain(event.message);
				harness.session.requestAbort({ userStop: true });
			});

			await submit(harness);
			await harness.session.waitForSessionInputIdle();
			off();
			expect(harness.session.isUserStopped).toBe(true);
			await harness.session.prompt("resume", { liftUserStop: true });
			await harness.session.waitForSessionInputIdle();

			expect(delivered(harness)).toBe(1);
			expect(harness.session.queuedActionCount).toBe(0);
		},
	);

	it("reports the waiting item when a stop finds it queued and not yet visible", async () => {
		const reached = createDeferred();
		const gate = createDeferred();
		const harness = await create();
		vi.spyOn(harness.session.agent, "waitForIdle").mockImplementationOnce(() => {
			reached.resolve();
			return gate.promise;
		});
		const submitted = harness.session.sendUserMessage("held user message");
		await reached.promise;
		expect(harness.eventsOfType("session_action_update")).toHaveLength(0);

		harness.session.requestAbort({ userStop: true });

		const update = harness.eventsOfType("session_action_update").at(-1);
		expect(JSON.stringify(update?.actions)).toContain("held user message");
		gate.resolve();
		await submitted;
	});

	it("runs what a typed extension command sends and what waited", async () => {
		const harness = await create({
			extensionFactories: [
				(pi) =>
					pi.registerCommand("say", { handler: async () => void (await pi.sendUserMessage("from the command")) }),
			],
		});
		harness.session.requestAbort({ userStop: true });
		await completeShell(harness);

		await harness.session.prompt("/say", { liftUserStop: true });
		await harness.session.waitForSessionInputIdle();

		expect([countText(harness, "from the command"), shellMessages(harness).length]).toEqual([1, 1]);
		expect(harness.session.isUserStopped).toBe(false);
	});

	it.each(["an extension command", "an input handler"])(
		"delivers what waited after %s takes the typed input",
		async (by) => {
			const harness = await create({
				extensionFactories: [
					(pi) => {
						if (by === "an extension command") pi.registerCommand("noop", { handler: async () => {} });
						else pi.on("input", async (event) => (event.text === "/noop" ? { action: "handled" } : undefined));
					},
				],
			});
			harness.session.requestAbort({ userStop: true });
			await completeShell(harness);

			await harness.session.prompt("/noop", { liftUserStop: true });
			await harness.session.waitForSessionInputIdle();

			expect(harness.session.isUserStopped).toBe(false);
			expect(shellMessages(harness)).toHaveLength(1);
		},
	);

	it("returns for a session command that an extension sends while stopped", async () => {
		const harness = await create();
		harness.session.requestAbort({ userStop: true });

		await harness.session.sendUserMessage("/autonomous status");

		expect(harness.session.queuedActionCount).toBe(1);
		expect(harness.session.isUserStopped).toBe(true);
	});

	it("does not keep a user's own prompt that a stop catches before delivery", async () => {
		const gate = gatedHook();
		const harness = await create({ extensionFactories: [gate.factory] });
		const submitted = harness.session.prompt("typed by the user");
		await gate.reached;

		harness.session.requestAbort({ userStop: true });
		gate.release();

		await expect(submitted).rejects.toThrow("aborted before delivery");
		expect(harness.session.queuedActionCount).toBe(0);
	});

	it("refuses an extension compaction while stopped and keeps the typed /compact", async () => {
		const harness = await create({
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		await harness.session.prompt("history");
		await harness.session.prompt("more history");
		harness.session.requestAbort({ userStop: true });

		await expect(harness.session.compact(undefined, { source: "extension" })).rejects.toThrow(
			"the user has stopped the session",
		);
		await harness.session.compact();

		expect(harness.session.isUserStopped).toBe(true);
	});

	it("starts no autonomous gate continuation for a stopped session", async () => {
		const harness = await create();
		harness.session.requestAbort({ userStop: true });
		const status = harness.session.getAutonomousStatus();
		vi.spyOn(harness.session, "getAutonomousStatus").mockReturnValue({
			...status,
			enabled: true,
			gates: { ...status.gates, commands: ["gate"], maxRetries: 2 },
			lastGateFailure: { command: "gate", attempt: 1, exitText: "exited 1", output: "failed" },
		});
		const prompt = vi.spyOn(harness.session, "prompt").mockRejectedValue(new Error("must not prompt"));

		await waitForHeadlessCompletion(harness.session);

		expect(prompt).not.toHaveBeenCalled();
	});

	it("lets every user call of the in-process connection lift the stop", async () => {
		const harness = await create();
		const connection = new InProcessAgentConnection({
			session: harness.session,
			setRebindSession: () => {},
		} as unknown as AgentSessionRuntime);
		const calls = [
			() => connection.prompt("one"),
			() => connection.promptAndWait("two"),
			() => connection.steer("three"),
			() => connection.followUp("four"),
		];

		for (const call of calls) {
			await harness.session.waitForSessionInputIdle();
			harness.session.requestAbort({ userStop: true });
			await call();
			expect(harness.session.isUserStopped).toBe(false);
		}
	});
});

describe("#673 saved waiting input of a user-stopped session", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const open = async (options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> => {
		const harness = await createHarness({ persistSession: true, ...options });
		harnesses.push(harness);
		harness.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("ok")));
		return harness;
	};
	/** A second session over the same files, as after a crash, a reopen or a daemon restart. */
	const reopen = (harness: Harness): Promise<Harness> => open({ existingSessionFile: harness.session.sessionFile! });
	const create = async (options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> => {
		const harness = await open(options);
		await harness.session.prompt("history");
		return harness;
	};
	const record = (harness: Harness): string => join(harness.sessionManager.getSessionArtifactDir()!, "user-stop");
	const saved = (harness: Harness): string => readFileSync(record(harness), "utf8");
	const stop = (harness: Harness): void => harness.session.requestAbort({ userStop: true });
	const resume = async (harness: Harness): Promise<void> => {
		await harness.session.prompt("user resumes", { liftUserStop: true });
		await harness.session.waitForSessionInputIdle();
	};
	const texts = (harness: Harness): string[] =>
		harness.session.messages.filter((message) => message.role !== "assistant").map(getMessageText);
	const times = (harness: Harness, text: string): number =>
		texts(harness).filter((each) => each.includes(text)).length;
	const note = (content: string) => ({ customType: "note", content, display: false });
	const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };

	it("keeps each waiting item through two reopens and delivers it once, in order", async () => {
		const first = await create();
		stop(first);
		await first.session.followUp("first waiting", [image]);
		await first.session.sendUserMessage("second waiting");
		await first.session.sendCustomMessage(note("next turn note"), { deliverAs: "nextTurn" });
		await first.session.sendCustomMessage(
			{ customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE, content: "kernel notice", display: false },
			{ deliverAs: "nextTurn" },
		);

		expect(saved(first).startsWith("stopped\n{")).toBe(true);
		expect(statSync(record(first)).mode & 0o777).toBe(0o600);
		const second = await reopen(first);
		const third = await reopen(second);
		expect([third.session.isUserStopped, third.session.queuedActionCount]).toEqual([true, 2]);
		expect(third.eventsOfType("agent_start")).toHaveLength(0);
		await resume(third);

		const all = ["first waiting", "second waiting", "next turn note", "kernel notice"];
		expect(all.map((text) => times(third, text))).toEqual([1, 1, 1, 1]);
		const order = texts(third).filter((text) => text.includes("waiting"));
		expect(order.map((text) => text.split(" ")[0])).toEqual(["first", "second"]);
		expect(JSON.stringify(third.session.messages)).toContain(image.data);
		expect(existsSync(record(third))).toBe(false);
		const fourth = await reopen(third);
		expect([fourth.session.isUserStopped, fourth.session.queuedActionCount]).toEqual([false, 0]);
	});

	it("saves what arrives after the stop and drops what is removed", async () => {
		const first = await create();
		stop(first);
		expect(saved(first)).toBe("stopped\n");
		await first.session.followUp("kept item");
		await first.session.followUp("withdrawn item", undefined, { queueKey: "withdraw" });
		expect(saved(first)).toContain("withdrawn item");

		first.session.removeQueuedFollowUp("withdraw");

		expect(saved(first)).not.toContain("withdrawn item");
		expect(saved(first)).toContain("kept item");
		first.session.clearQueue();
		expect(saved(first)).toBe("stopped\n");
	});

	it("drops an input from the record that the stop itself cancels", async () => {
		const harness = await create();
		stop(harness);
		await harness.session.followUp("hidden item");
		const snapshot = harness.session.getSessionActionRecoverySnapshot();
		harness.session.clearQueue();
		(snapshot.actions[0].payload as { queueVisible: boolean }).queueVisible = false;
		await harness.session.restoreSessionActions(snapshot);
		expect(saved(harness)).toContain("hidden item");

		stop(harness);

		expect(saved(harness)).toBe("stopped\n");
	});

	it("saves next-turn context that a restore adds and keeps it through a second stop", async () => {
		const harness = await create();
		stop(harness);
		harness.session.restorePendingNextTurnMessages([{ role: "custom", ...note("restored note"), timestamp: 1 }]);
		expect(saved(harness)).toContain("restored note");

		harness.session.resumeQueuedWork();
		stop(harness);

		expect(saved(harness)).toContain("restored note");
	});

	it("does not rewrite an unchanged record, and saves nothing from a disposed session", async () => {
		const harness = await create();
		stop(harness);
		await harness.session.sendCustomMessage(note("next turn note"), { deliverAs: "nextTurn" });
		const written = statSync(record(harness)).ino;

		harness.session.materializeSessionFile();
		expect(statSync(record(harness)).ino).toBe(written);
		harness.session.dispose();
		harness.session.clearQueue();

		expect(saved(harness)).toContain("next turn note");
	});

	it("saves an emptied queue after a reopen, also for a record that had none", async () => {
		const first = await create();
		stop(first);
		const second = await reopen(first);
		await second.session.followUp("removed item");
		expect(saved(second)).toContain("removed item");
		const third = await reopen(second);

		third.session.clearQueue();

		expect(saved(third)).toBe("stopped\n");
	});

	it("leaves a partly written record as it is", async () => {
		const first = await create();
		stop(first);
		writeFileSync(record(first), "stop");
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const second = await reopen(first);
		await second.session.followUp("arrives later");

		expect(saved(second)).toBe("stop");
	});

	it("saves no input for a stop that is kept in memory only", async () => {
		const harness = await create();
		harness.session.requestAbort({ userStop: true, persistUserStop: false });

		await harness.session.followUp("waiting");

		expect(existsSync(record(harness))).toBe(false);
	});

	it("saves the input of a stop that came before the session file", async () => {
		const harness = await open({ persistSession: false });
		stop(harness);
		await harness.session.followUp("early item");

		harness.session.materializeSessionFile(harness.tempDir);

		expect(saved(harness)).toContain("early item");
	});

	it("keeps the last saved text and warns when a save fails", async () => {
		const harness = await create();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		stop(harness);
		await harness.session.followUp("withdrawn item", undefined, { queueKey: "withdraw" });
		const artifactDir = harness.sessionManager.getSessionArtifactDir()!;
		chmodSync(artifactDir, 0o500);
		try {
			harness.session.removeQueuedFollowUp("withdraw");
			await harness.session.followUp("unsaved item");
		} finally {
			chmodSync(artifactDir, 0o700);
		}

		expect(harness.session.queuedActionCount).toBe(1);
		expect(saved(harness)).toContain("withdrawn item");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("removed input can come back"));
		await harness.session.followUp("saved again");
		expect(saved(harness)).toContain("unsaved item");
		expect(saved(harness)).not.toContain("withdrawn item");
	});

	it.each([
		["unparsable", "{"],
		["a wrong shape", "{}\n"],
	])("stays stopped and keeps a record whose input is %s", async (_name, input) => {
		const first = await create();
		stop(first);
		writeFileSync(record(first), `stopped\n${input}`);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const second = await reopen(first);
		await second.session.followUp("arrives later");

		expect(second.session.isUserStopped).toBe(true);
		expect(saved(second)).toBe(`stopped\n${input}`);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not restore waiting input"));
		await resume(second);
		expect(existsSync(record(second))).toBe(false);
		stop(second);
		await second.session.followUp("saved after the lift");
		expect(saved(second)).toContain("saved after the lift");
	});

	it.each([
		["has no payload", { payload: null }],
		["has no primary record", { records: [] }],
	])("restores none of the input when one item %s", async (_name, damage) => {
		const first = await create();
		stop(first);
		await first.session.sendCustomMessage(note("next turn note"), { deliverAs: "nextTurn" });
		await first.session.followUp("good item");
		await first.session.followUp("bad item");
		const [head, line] = saved(first).split("\n");
		const input = JSON.parse(line) as { actions: { actions: unknown[] } };
		const bad = input.actions.actions[1] as { payload: object | null };
		bad.payload = "records" in damage ? { ...bad.payload, ...damage } : damage.payload;
		const broken = `${head}\n${JSON.stringify(input)}\n`;
		writeFileSync(record(first), broken);
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const second = await reopen(first);

		expect([second.session.queuedActionCount, second.session.getPendingNextTurnMessageSnapshots().length]).toEqual([
			0, 0,
		]);
		await second.session.followUp("arrives later");
		expect(saved(second)).toBe(broken);
	});

	it("does not restore from another source what the record restored", async () => {
		const first = await create();
		stop(first);
		await first.session.followUp("waiting item");
		await first.session.sendCustomMessage(note("next turn note"), { deliverAs: "nextTurn" });
		const actions = first.session.getSessionActionRecoverySnapshot();
		const context = first.session.getNextTurnRecoverySnapshot();

		const second = await reopen(first);
		second.session.restorePendingNextTurnMessages(context.ordinary);
		second.session.stagePendingNextTurnMessages(context.recovered, context.ordinary);
		await expect(second.session.restoreSessionActions(actions)).resolves.toBe(0);
		await resume(second);

		expect([times(second, "waiting item"), times(second, "next turn note")]).toEqual([1, 1]);
	});

	it("empties a record that the lift cannot remove", async () => {
		const first = await create();
		stop(first);
		await first.session.followUp("waiting item");
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const artifactDir = first.sessionManager.getSessionArtifactDir()!;
		chmodSync(artifactDir, 0o500);
		try {
			await resume(first);
		} finally {
			chmodSync(artifactDir, 0o700);
		}

		expect(times(first, "waiting item")).toBe(1);
		await first.session.sendCustomMessage(note("after the resume"), { deliverAs: "nextTurn" });
		expect(saved(first)).toBe("stopped\n");
	});

	it("stays stopped when the input can be neither removed nor emptied", async () => {
		const first = await create();
		stop(first);
		await first.session.followUp("waiting item");
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const artifactDir = first.sessionManager.getSessionArtifactDir()!;
		chmodSync(record(first), 0o400);
		chmodSync(artifactDir, 0o500);
		try {
			await expect(resume(first)).rejects.toThrow("Cannot resume");
			expect(() => first.session.resumeQueuedWork({ requireQueuedWork: true })).toThrow("Cannot resume");
			await first.session.waitForSessionInputIdle();

			expect([first.session.isUserStopped, first.session.userStopLiftedAt]).toEqual([true, undefined]);
			expect(times(first, "waiting item")).toBe(0);
			// The refused prompt is not queued, hidden or shown.
			expect([first.session.queuedActionCount, first.session.unfinishedActionCount]).toEqual([1, 1]);
		} finally {
			chmodSync(artifactDir, 0o700);
			chmodSync(record(first), 0o600);
		}
		await resume(first);
		expect([times(first, "waiting item"), times(first, "user resumes")]).toEqual([1, 1]);
	});

	it.each(["an extension command", "a queued edit", "a queued delete"] as const)(
		"refuses %s before it has an effect when the lift fails",
		async (action) => {
			const handler = vi.fn(async () => {});
			const first = await create({ extensionFactories: [(pi) => pi.registerCommand("run", { handler })] });
			stop(first);
			await first.session.followUp("waiting item");
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const artifactDir = first.sessionManager.getSessionArtifactDir()!;
			chmodSync(record(first), 0o400);
			chmodSync(artifactDir, 0o500);
			try {
				const act = async () => {
					if (action === "an extension command") await first.session.prompt("/run", { liftUserStop: true });
					else
						first.session.mutateQueuedMessage(
							"followUp",
							0,
							"waiting item",
							action === "a queued delete"
								? { type: "delete" }
								: { type: "replace", text: "edited", lane: "followUp" },
						);
				};

				await expect(act()).rejects.toThrow("Cannot resume");

				expect(handler).not.toHaveBeenCalled();
				expect(first.session.getFollowUpMessages()).toEqual(["waiting item"]);
			} finally {
				chmodSync(artifactDir, 0o700);
				chmodSync(record(first), 0o600);
			}
		},
	);

	/** Begins a close that waits for a refinement, which does not hold back queued input by itself. */
	const beginClose = (harness: Harness): (() => Promise<void>) => {
		const planned = createDeferred<void>();
		const internals = harness.session as unknown as { _refinePlanInFlight?: Promise<void> };
		internals._refinePlanInFlight = planned.promise.then(() => {
			internals._refinePlanInFlight = undefined;
		});
		const closing = harness.session.disposeAsync();
		return async () => {
			planned.resolve();
			await closing;
		};
	};

	it.each([
		"a prompt",
		"a steering message",
		"a follow-up",
		"a resume",
		"a queued edit",
		"a queued delete",
		"an immediate send",
	] as const)(
		"peterkc/prime-agent#916 keeps the waiting input when %s arrives while the session closes",
		async (action) => {
			const first = await create();
			stop(first);
			await first.session.steer("waiting item");
			const finishClose = beginClose(first);
			const updates = first.eventsOfType("session_action_update").length;
			const mutate = (mutation: QueuedMessageMutation) =>
				first.session.mutateQueuedMessage("steering", 0, "waiting item", mutation);
			const lift = { resumeIfIdle: true, liftUserStop: true };
			const refused = "Cannot resume: the session is closing.";
			if (action === "a resume") {
				expect(first.session.resumeQueuedWork({ requireQueuedWork: true })).toEqual({
					ok: false,
					reason: "Cannot resume queued work because the session is disposing or disposed.",
				});
			} else if (action === "an immediate send") {
				expect(first.session.abortAndSendQueued()).toBe(false);
			} else {
				const act = {
					"a prompt": () => first.session.prompt("user resumes", { liftUserStop: true }),
					"a steering message": () => first.session.steer("user resumes", undefined, lift),
					"a follow-up": () => first.session.followUp("user resumes", undefined, lift),
					"a queued edit": async () => mutate({ type: "replace", text: "edited", lane: "steering" }),
					"a queued delete": async () => mutate({ type: "delete" }),
				}[action];
				await expect(act()).rejects.toThrow(refused);
				// A refused message is never shown as queued.
				expect(first.eventsOfType("session_action_update")).toHaveLength(updates);
			}

			expect(first.session.isUserStopped).toBe(true);
			expect(first.session.getSteeringMessages()).toEqual(["waiting item"]);
			await finishClose();
			const second = await reopen(first);
			expect(second.session.getSteeringMessages()).toEqual(["waiting item"]);
			await second.session.prompt("later", { liftUserStop: true });
			await second.session.waitForSessionInputIdle();
			expect([times(second, "waiting item"), times(second, "user resumes")]).toEqual([1, 0]);
		},
	);

	it.each(["user resumes", "/goal status"])(
		"peterkc/prime-agent#916 runs no part of %s that arrives while a stopped session closes",
		async (text) => {
			const handler = vi.fn();
			const first = await create({ extensionFactories: [(pi) => pi.on("input", handler)] });
			stop(first);
			const finishClose = beginClose(first);
			handler.mockClear();
			const before = { entries: first.sessionManager.getEntries().length, events: first.events.length };

			await expect(first.session.prompt(text, { liftUserStop: true })).rejects.toThrow(
				"Cannot resume: the session is closing.",
			);

			expect(handler).not.toHaveBeenCalled();
			expect({ entries: first.sessionManager.getEntries().length, events: first.events.length }).toEqual(before);
			await finishClose();
		},
	);

	it("peterkc/prime-agent#916 saves automatic input that arrives while a stopped session closes", async () => {
		const first = await create();
		stop(first);
		const finishClose = beginClose(first);
		await first.session.prompt("automatic input", { source: "extension" });
		await finishClose();

		const second = await reopen(first);
		expect(second.session.isUserStopped).toBe(true);
		await resume(second);
		expect(times(second, "automatic input")).toBe(1);
	});

	it("moves an item to the follow-up lane ahead of an owed goal continuation", async () => {
		// A goal continues only in a session that has the ipython tool.
		const ipython = {
			name: "ipython",
			label: "ipython",
			description: "fixture",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: {} }),
		};
		const harness = await create({ tools: [ipython] });
		const internals = harness.session as unknown as {
			_goalState: object;
			_goalContinuationAwaitsRlmWork: boolean;
		};
		harness.session.acquireQueuedWorkPause();
		await harness.session.steer("moved item");
		internals._goalState = {
			...emptyGoalState(),
			active: true,
			status: "active",
			objective: "the goal",
			contract: { revision: "1", doneCondition: "done", criteria: [], exclusions: [], stopAndAsk: [] },
		};
		internals._goalContinuationAwaitsRlmWork = true;

		harness.session.mutateQueuedMessage("steering", 0, "moved item", {
			type: "replace",
			text: "moved item",
			lane: "followUp",
		});

		const followUps = harness.session
			.getSessionActionRecoverySnapshot()
			.actions.filter((action) => action.delivery === "when_run_idle");
		expect(followUps.map((action) => JSON.stringify(action).includes("moved item"))).toEqual([true, false]);
	});

	it("stops the run when the waiting input cannot be saved", async () => {
		const gate = gatedHook();
		const harness = await open({ extensionFactories: [gate.factory] });
		const submitted = harness.session.prompt("typed by the user").catch(() => undefined);
		await gate.reached;
		await harness.session.sendCustomMessage({ ...note("big"), details: { size: 1n } }, { deliverAs: "nextTurn" });
		const abort = vi.spyOn(harness.session.agent, "abort");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		expect(() => stop(harness)).not.toThrow();
		gate.release();
		await submitted;

		expect(abort).toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not save waiting input"));
		expect(harness.session.isUserStopped).toBe(true);
	});

	it("warns about a null payload and keeps the record", async () => {
		const first = await create();
		stop(first);
		writeFileSync(record(first), "stopped\nnull\n");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const second = await reopen(first);
		await second.session.followUp("arrives later");

		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not restore waiting input"));
		expect(saved(second)).toBe("stopped\nnull\n");
	});

	it.each([false, true])(
		"ends a headless wait while a message is held (RLM wait: %s)",
		async (waitForRlmQuiescence) => {
			const harness = await create();
			stop(harness);
			await harness.session.sendUserMessage("held");

			await waitForHeadlessCompletion(harness.session, { waitForRlmQuiescence });

			expect(harness.session.queuedActionCount).toBe(1);
		},
	);

	it("ends a headless RLM wait while a child's notice is held", async () => {
		const harness = await create();
		stop(harness);
		const notice = createRlmChildTerminalNoticeMessage({ kind: "cancelled", childId: "c", sessionName: "child" });
		await (
			harness.session as unknown as { _deferRlmTerminalNotice(message: typeof notice): Promise<void> }
		)._deferRlmTerminalNotice(notice);

		await waitForHeadlessCompletion(harness.session, { waitForRlmQuiescence: true });

		expect(harness.session.getPendingNextTurnMessageSnapshots()).toHaveLength(1);
	});

	it("ends a headless wait when the stop arrives during a gate continuation", async () => {
		const harness = await create();
		const status = harness.session.getAutonomousStatus();
		vi.spyOn(harness.session, "getAutonomousStatus").mockReturnValue({
			...status,
			enabled: true,
			gates: { ...status.gates, commands: ["gate"], maxRetries: 2 },
			lastGateFailure: { command: "gate", attempt: 1, exitText: "exited 1", output: "failed" },
		});
		const refresh = vi.spyOn(harness.session, "refreshAutonomousGates").mockResolvedValue(undefined as never);
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			stop(harness);
			await harness.session.followUp("held");
		});

		await waitForHeadlessCompletion(harness.session);

		expect(harness.session.queuedActionCount).toBe(1);
		// A gate command must not start after the stop.
		expect(refresh).not.toHaveBeenCalled();
	});

	it("still waits for a child run that has not ended after a stop", async () => {
		const harness = await create();
		stop(harness);
		let end = () => {};
		const run = {
			settled: false,
			settlement: {
				promise: new Promise<void>((resolve) => {
					end = resolve;
				}),
			},
		};
		const runs = (harness.session as unknown as { _unsettledRlmChildRuns: Set<typeof run> })._unsettledRlmChildRuns;
		runs.add(run);
		let done = false;

		const waiting = harness.session.waitForRlmQuiescence().then(() => {
			done = true;
		});
		await harness.session.waitForHeadlessIdle();
		await new Promise((resolve) => setImmediate(resolve));

		expect(done).toBe(false);
		run.settled = true;
		runs.delete(run);
		end();
		await waiting;
	});

	it("returns the status of a failed gate continuation without its pending compaction continuation", async () => {
		const harness = await create();
		const status = harness.session.getAutonomousStatus();
		const failing = {
			...status,
			enabled: true,
			gates: { ...status.gates, commands: ["gate"], maxRetries: 2 },
			lastGateFailure: { command: "gate", attempt: 1, exitText: "exited 1", output: "failed" },
		};
		const spent = { ...failing, lastGateFailure: undefined };
		const read = vi.spyOn(harness.session, "getAutonomousStatus").mockReturnValue(failing);
		vi.spyOn(harness.session, "refreshAutonomousGates").mockResolvedValue(undefined as never);
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			read.mockReturnValue(spent);
			harness.session.state.messages.push(fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" }));
			// A continuation that cannot start: it rejects whoever waits for it.
			const promise = Promise.reject(new Error("cannot start"));
			promise.catch(() => undefined);
			Object.assign(harness.session, { _postCompactionContinuationSettlement: { promise, settled: true } });
		});

		await expect(waitForHeadlessCompletion(harness.session)).resolves.toBe(spent);
	});

	it("starts no gate continuation when the stop arrives during the backoff", async () => {
		const harness = await create();
		const status = harness.session.getAutonomousStatus();
		const failing = {
			...status,
			enabled: true,
			gates: { ...status.gates, commands: ["gate"], maxRetries: 2 },
			lastGateFailure: { command: "gate", attempt: 1, exitText: "exited 1", output: "failed" },
		};
		let checks = 0;
		vi.spyOn(harness.session, "getAutonomousStatus").mockImplementation(() => {
			// The second check finds no new progress, so a backoff follows it. The stop arrives during that wait.
			if (++checks === 2) queueMicrotask(() => stop(harness));
			return failing;
		});
		vi.spyOn(harness.session, "refreshAutonomousGates").mockResolvedValue(undefined as never);
		const prompt = vi.spyOn(harness.session, "prompt").mockResolvedValue(undefined);

		await waitForHeadlessCompletion(harness.session);

		expect(prompt).toHaveBeenCalledTimes(1);
	});

	const nodeGate = (script: string): string => `"${process.execPath}" -e "${script}"`;
	const markerGate = (name: string): string => nodeGate(`require('node:fs').writeFileSync('${name}', '')`);

	it("starts no gate command when a stop arrives during the workspace snapshot", async () => {
		const harness = await open({ autonomous: { enabled: true, gates: { commands: [markerGate("first")] } } });

		const refreshing = harness.session.refreshAutonomousGates();
		stop(harness);
		await refreshing;

		expect(existsSync(join(harness.tempDir, "first"))).toBe(false);
	});

	it.each([true, false])(
		"starts the second gate command only without a stop during the first (stop: %s)",
		async (stopped) => {
			let harness: Harness | undefined;
			let connected = false;
			// The first command runs until the server ends its connection.
			const server = createServer((socket) => {
				connected = true;
				if (stopped) stop(harness!);
				socket.end();
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const { port } = server.address() as AddressInfo;
			const first = nodeGate(`require('node:net').connect(${port}, '127.0.0.1').resume()`);
			harness = await open({ autonomous: { enabled: true, gates: { commands: [first, markerGate("second")] } } });

			try {
				await harness.session.refreshAutonomousGates();
			} finally {
				server.close();
			}

			expect([connected, existsSync(join(harness.tempDir, "second"))]).toEqual([true, !stopped]);
		},
	);

	it.each(["gate continuation", "backoff"])(
		"waits for a running child when the stop arrives during the %s",
		async (when) => {
			const parent = await create();
			const child = await create();
			expect(parent.session.registerRlmChildSession("child", child.session)).toBe(true);
			let release = () => {};
			const reply = new Promise<void>((resolve) => {
				release = resolve;
			});
			child.setResponses([
				async () => {
					await reply;
					return fauxAssistantMessage("child done");
				},
			]);
			let running: Promise<unknown> | undefined;
			const stopWhileChildRuns = () => {
				running = child.session.prompt("new turn");
				stop(parent);
			};
			const status = parent.session.getAutonomousStatus();
			const failing = {
				...status,
				enabled: true,
				gates: { ...status.gates, commands: ["gate"], maxRetries: 2 },
				lastGateFailure: { command: "gate", attempt: 1, exitText: "exited 1", output: "failed" },
			};
			let checks = 0;
			vi.spyOn(parent.session, "getAutonomousStatus").mockImplementation(() => {
				// The second check finds no new progress, so a backoff follows it.
				if (++checks === 2 && when === "backoff") queueMicrotask(stopWhileChildRuns);
				return failing;
			});
			const refresh = vi.spyOn(parent.session, "refreshAutonomousGates").mockResolvedValue(undefined);
			const prompt = vi.spyOn(parent.session, "prompt").mockImplementation(async () => {
				if (when === "gate continuation") stopWhileChildRuns();
			});
			let waitedAgain = () => {};
			const rewait = new Promise<void>((resolve) => {
				waitedAgain = resolve;
			});
			const wait = parent.session.waitForRlmQuiescence.bind(parent.session);
			vi.spyOn(parent.session, "waitForRlmQuiescence").mockImplementation((...args) => {
				if (parent.session.isUserStopped) waitedAgain();
				return wait(...args);
			});
			let childRepliedByTheEnd: boolean | undefined;

			const waiting = waitForHeadlessCompletion(parent.session, { waitForRlmQuiescence: true }).then(() => {
				childRepliedByTheEnd = child.session.messages.map(getMessageText).includes("child done");
			});
			await Promise.race([rewait, waiting]);
			for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));

			expect(childRepliedByTheEnd).toBeUndefined();
			release();
			await Promise.all([waiting, running]);
			expect(childRepliedByTheEnd).toBe(true);
			// The stop leaves no gate command and no further prompt.
			expect([refresh.mock.calls.length, prompt.mock.calls.length]).toEqual([when === "backoff" ? 1 : 0, 1]);
		},
	);

	it("starts no gate command for an owed continuation when a stop arrives during its workspace snapshot", async () => {
		const parent = await open({ autonomous: { enabled: true, gates: { commands: [markerGate("first")] } } });
		const child = await create();
		expect(parent.session.registerRlmChildSession("child", child.session)).toBe(true);
		let release = () => {};
		const reply = new Promise<void>((resolve) => {
			release = resolve;
		});
		child.setResponses([
			async () => {
				await reply;
				return fauxAssistantMessage("child done");
			},
		]);
		const session = parent.session as unknown as { _resumeOwedAutonomousContinuation(): Promise<void> };
		const resume = session._resumeOwedAutonomousContinuation.bind(session);
		let entered: (task: Promise<void>) => void = () => {};
		const owed = new Promise<{ task: Promise<void> }>((resolve) => {
			entered = (task) => resolve({ task });
		});
		vi.spyOn(session, "_resumeOwedAutonomousContinuation").mockImplementation(() => {
			const task = resume();
			// The workspace snapshot of the gate still runs here.
			queueMicrotask(() => stop(parent));
			entered(task);
			return task;
		});
		const running = child.session.prompt("child work");
		await parent.session.promptAndWait("Start work.");

		release();
		await running;
		parent.session.resumeQueuedWork();
		await (await owed).task;
		await parent.session.waitForHeadlessIdle();

		expect(existsSync(join(parent.tempDir, "first"))).toBe(false);
		expect(getAssistantTexts(parent)).toEqual(["ok"]);
	});

	it("starts no gate command after agent_end when a stop arrives during the threshold snapshot", async () => {
		let parent: Harness | undefined;
		parent = await open({
			autonomous: { enabled: true, gates: { commands: [markerGate("first")] } },
			settings: { compaction: { enabled: false, reserveTokens: 8_000, keepRecentTokens: 1 } },
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			// The turn ends before compaction is on, so only the check after agent_end asks for a continuation.
			// The agent does not wait for that check: the handler lets the run end first, so no run signal is left.
			extensionFactories: [
				(pi) =>
					void pi.on("agent_end", async () => {
						await new Promise((resolve) => setImmediate(resolve));
						parent!.settingsManager.setCompactionEnabled(true);
					}),
			],
		});
		const answer = fauxAssistantMessage("ok");
		parent.setResponses([{ ...answer, usage: { ...answer.usage, input: 3_000, totalTokens: 3_000 } }]);
		const session = parent.session as unknown as {
			_queueAutonomousContinuationForThresholdCompaction(message: unknown): Promise<unknown>;
		};
		const queue = session._queueAutonomousContinuationForThresholdCompaction.bind(session);
		const asked = vi
			.spyOn(session, "_queueAutonomousContinuationForThresholdCompaction")
			.mockImplementation((message) => {
				const task = queue(message);
				// The workspace snapshot of the gate still runs here.
				stop(parent!);
				return task;
			});

		await parent.session.prompt("Start work.", { suppressAutonomousContinuation: true });
		await parent.session.waitForHeadlessIdle();

		expect(asked).toHaveBeenCalledTimes(1);
		expect(existsSync(join(parent.tempDir, "first"))).toBe(false);
		expect(parent.session.queuedActionCount).toBe(0);
		expect(saved(parent)).not.toContain("autonomous-continuation");
		expect(parent.session.getAutonomousStatus().continuationsUsed).toBe(0);
		expect(getAssistantTexts(parent)).toEqual(["ok"]);
	});

	it.each(["queued", "preparing"])(
		"leaves nothing waiting when the queue is cleared and stopped with an automatic turn %s",
		async (state) => {
			const gate = gatedHook();
			const harness = await open({ extensionFactories: state === "preparing" ? [gate.factory] : [] });
			const session = harness.session;
			// Without a pump an admitted turn stays queued.
			const internal = session as unknown as {
				_scheduleSessionInputPump(): void;
				_canStartSessionActionImmediately(): boolean;
			};
			const stalls =
				state === "queued"
					? [
							vi.spyOn(internal, "_scheduleSessionInputPump").mockImplementation(() => {}),
							vi.spyOn(internal, "_canStartSessionActionImmediately").mockReturnValue(false),
						]
					: [];
			let admit = () => {};
			const admitted = new Promise<void>((resolve) => {
				admit = resolve;
			});
			// A hidden action emits no queue event, so wait for its admission.
			const admission = session as unknown as { _admitSessionInput(...args: unknown[]): unknown };
			const admitSessionInput = admission._admitSessionInput.bind(session);
			vi.spyOn(admission, "_admitSessionInput").mockImplementation((...args) => {
				const result = admitSessionInput(...args);
				admit();
				return result;
			});
			const sent = (
				state === "queued"
					? session.sendCustomMessage(note("automatic"), { triggerTurn: true })
					: session.sendUserMessage("automatic")
			).catch(() => undefined);
			if (state === "preparing") await gate.reached;
			else await admitted;
			const actions = (session as unknown as CommitFenceInternals)._actionStore.unfinishedActions();
			expect(
				actions.map((action) => [
					action.lifecycle.state,
					"queueVisible" in action.payload && action.payload.queueVisible,
				]),
			).toEqual([[state, false]]);
			const connection = new InProcessAgentConnection({
				session,
				setRebindSession() {},
				setBeforeSessionInvalidate() {},
			} as unknown as AgentSessionRuntime);

			const cleared = await connection.abortAndClearQueue();
			const waiting = connection.waitForIdle();
			gate.release();
			for (const stall of stalls) stall.mockRestore();
			await sent;
			await session.waitForHeadlessIdle();
			await waiting;

			expect([session.unfinishedActionCount, cleared]).toEqual([0, { steering: [], followUp: [] }]);
			expect(saved(harness)).toBe("stopped\n");
		},
	);

	/** A session whose stopped run has not unwound yet. */
	async function unwinding(factories: Parameters<typeof createHarness>[0] = {}) {
		const harness = await create(factories);
		let release = () => {};
		const reply = new Promise<void>((resolve) => {
			release = resolve;
		});
		let asked = () => {};
		const request = new Promise<void>((resolve) => {
			asked = resolve;
		});
		harness.setResponses([
			async () => {
				asked();
				await reply;
				return fauxAssistantMessage("ok");
			},
			fauxAssistantMessage("ok"),
		]);
		const running = harness.session.prompt("running").catch(() => undefined);
		await request;
		stop(harness);
		expect(harness.session.isStreaming).toBe(true);
		return { harness, release, running };
	}

	it.each(["an extension command", "a session command"])(
		"lifts the stop for %s typed while the stopped run unwinds",
		async (kind) => {
			const handler = vi.fn(async () => {});
			const { harness, release, running } = await unwinding({
				extensionFactories: [(pi) => pi.registerCommand("say", { handler })],
			});
			const text = kind === "an extension command" ? "/say" : "/autonomous on";

			await harness.session.prompt(text, { liftUserStop: true });

			expect(harness.session.isUserStopped).toBe(false);
			release();
			await running;
			await harness.session.waitForHeadlessIdle();
			expect([handler.mock.calls.length, harness.session.getAutonomousStatus().enabled]).toEqual(
				kind === "an extension command" ? [1, false] : [0, true],
			);
			expect(harness.session.unfinishedActionCount).toBe(0);
		},
	);

	it.each([true, false])(
		"lifts the stop for a queued prompt typed while the stopped run unwinds only with the option (%s)",
		async (liftUserStop) => {
			const { harness, release, running } = await unwinding();
			const streamingBehavior = "followUp" as const;

			await harness.session.prompt("queued prompt", { liftUserStop, streamingBehavior }).catch(() => undefined);

			expect(harness.session.isUserStopped).toBe(!liftUserStop);
			release();
			await running;
			await harness.session.waitForHeadlessIdle();
			expect(times(harness, "queued prompt")).toBe(liftUserStop ? 1 : 0);
		},
	);

	it.each([true, false])(
		"lifts the stop for handled input while the stopped run unwinds only with the option (%s)",
		async (liftUserStop) => {
			const { harness, release, running } = await unwinding({
				extensionFactories: [
					(pi) =>
						void pi.on("input", async (event) => (event.text === "typed" ? { action: "handled" } : undefined)),
				],
			});

			await harness.session.prompt("typed", { liftUserStop }).catch(() => undefined);

			expect(harness.session.isUserStopped).toBe(!liftUserStop);
			release();
			await running;
		},
	);

	it("keeps a second stop that arrives while the input handler runs", async () => {
		let handling = () => {};
		const held = new Promise<void>((resolve) => {
			handling = resolve;
		});
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const { harness, release, running } = await unwinding({
			extensionFactories: [
				(pi) =>
					void pi.on("input", async (event) => {
						if (event.text !== "typed") return;
						handling();
						await answered;
						return { action: "handled" };
					}),
			],
		});
		const sent = harness.session.prompt("typed", { liftUserStop: true });
		await held;

		stop(harness);
		answer();

		await expect(sent).rejects.toThrow("invalidated before admission");
		expect(harness.session.isUserStopped).toBe(true);
		release();
		await running;
	});

	it("keeps the stop when a session command with an extension command's name is refused", async () => {
		const handler = vi.fn(async () => {});
		const { harness, release, running } = await unwinding({
			extensionFactories: [(pi) => pi.registerCommand("compact", { handler })],
		});
		const pause = harness.session.acquireSessionInputPause();

		await expect(harness.session.prompt("/compact", { liftUserStop: true })).rejects.toThrow("paused");

		expect([harness.session.isUserStopped, handler.mock.calls.length]).toEqual([true, 0]);
		expect(existsSync(record(harness))).toBe(true);
		pause.release();
		release();
		await running;
	});

	it.each(["an extension command", "handled input", "input whose handler waits when the pause starts"])(
		"refuses %s under a pause while the stopped run unwinds and keeps the stop",
		async (kind) => {
			const late = kind === "input whose handler waits when the pause starts";
			const handler = vi.fn(async () => {});
			const handledInput = vi.fn();
			const admissionCommitted = vi.fn();
			let handling = () => {};
			const held = new Promise<void>((resolve) => {
				handling = resolve;
			});
			let answer = () => {};
			const answered = new Promise<void>((resolve) => {
				answer = resolve;
			});
			const { harness, release, running } = await unwinding({
				extensionFactories: [
					(pi) => {
						pi.registerCommand("say", { handler });
						pi.on("input", async (event) => {
							if (event.text !== "typed") return;
							handledInput();
							handling();
							if (late) await answered;
							return { action: "handled" };
						});
					},
				],
			});
			const text = kind === "an extension command" ? "/say" : "typed";
			let pause = late ? undefined : harness.session.acquireSessionInputPause();
			const options = { liftUserStop: true, admissionCommitted };
			const refused = expect(harness.session.prompt(text, options)).rejects.toThrow("paused");
			if (late) {
				await held;
				pause = harness.session.acquireSessionInputPause();
				answer();
			}

			await refused;

			expect([harness.session.isUserStopped, handler.mock.calls.length]).toEqual([true, 0]);
			expect(existsSync(record(harness))).toBe(true);
			// A pause that is already on refuses the prompt before any of it starts.
			if (!late) {
				expect([admissionCommitted.mock.calls.length, handledInput.mock.calls.length]).toEqual([0, 0]);
			}
			pause?.release();
			release();
			await running;
		},
	);

	it.each([
		["handled input", { action: "handled" as const }],
		["input that would be queued", undefined],
	])("refuses %s when an abort arrives while its handler waits, and keeps the stop", async (_kind, result) => {
		let handling = () => {};
		const held = new Promise<void>((resolve) => {
			handling = resolve;
		});
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const { harness, release, running } = await unwinding({
			extensionFactories: [
				(pi) =>
					void pi.on("input", async (event) => {
						if (event.text !== "typed") return;
						handling();
						await answered;
						return result;
					}),
			],
		});
		const sent = harness.session.prompt("typed", { liftUserStop: true, streamingBehavior: "followUp" });
		const refused = expect(sent).rejects.toThrow("invalidated before admission");
		await held;

		harness.session.requestAbort({ userStop: false });
		answer();

		await refused;
		expect(harness.session.isUserStopped).toBe(true);
		expect(existsSync(record(harness))).toBe(true);
		release();
		await running;
	});

	it("refuses an extension command when admissionCommitted takes a pause, and keeps the stop", async () => {
		const handler = vi.fn(async () => {});
		const harness = await create({ extensionFactories: [(pi) => pi.registerCommand("say", { handler })] });
		stop(harness);
		expect([harness.session.isStreaming, existsSync(record(harness))]).toEqual([false, true]);
		let pause: { release(): void } | undefined;
		const admissionCommitted = () => {
			pause ??= harness.session.acquireSessionInputPause();
		};

		await expect(harness.session.prompt("/say", { liftUserStop: true, admissionCommitted })).rejects.toThrow(
			"paused",
		);

		expect([harness.session.isUserStopped, handler.mock.calls.length]).toEqual([true, 0]);
		expect(existsSync(record(harness))).toBe(true);
		pause?.release();
	});

	it("still runs an extension command under a pause during a run that is not stopped", async () => {
		const handler = vi.fn(async () => {});
		const harness = await create({ extensionFactories: [(pi) => pi.registerCommand("say", { handler })] });
		let release = () => {};
		const reply = new Promise<void>((resolve) => {
			release = resolve;
		});
		let asked = () => {};
		const request = new Promise<void>((resolve) => {
			asked = resolve;
		});
		harness.setResponses([
			async () => {
				asked();
				await reply;
				return fauxAssistantMessage("ok");
			},
		]);
		const running = harness.session.prompt("running");
		await request;
		const pause = harness.session.acquireSessionInputPause();

		await harness.session.prompt("/say", { liftUserStop: true });

		expect(handler).toHaveBeenCalledTimes(1);
		pause.release();
		release();
		await running;
	});

	it("still refuses a prompt that names no queue while the stopped run unwinds", async () => {
		const { harness, release, running } = await unwinding();

		await expect(harness.session.prompt("plain", { liftUserStop: true })).rejects.toThrow("already processing");

		expect(harness.session.isUserStopped).toBe(true);
		release();
		await running;
	});

	// Commands are parsed before input handlers, so only other input can outlive the run in a handler.
	it.each([undefined, "followUp"] as const)(
		"runs one turn at a time for a prompt whose input handler outlives the stopped run (%s)",
		async (streamingBehavior) => {
			let handling = () => {};
			const held = new Promise<void>((resolve) => {
				handling = resolve;
			});
			let release = () => {};
			const handled = new Promise<void>((resolve) => {
				release = resolve;
			});
			const run = await unwinding({
				extensionFactories: [
					(pi) =>
						void pi.on("input", async (event) => {
							if (event.text !== "typed") return;
							handling();
							await handled;
						}),
				],
			});
			const { harness } = run;
			const sent = harness.session.prompt("typed", { liftUserStop: true, streamingBehavior });
			await held;
			run.release();
			await run.running;

			release();
			await sent;
			await harness.session.waitForHeadlessIdle();

			expect([harness.session.isUserStopped, times(harness, "typed")]).toEqual([false, 1]);
			const runs = harness.events.map((event) => event.type).filter((type) => /^agent_(start|end)$/.test(type));
			expect(runs.filter((type, index) => type !== (index % 2 === 0 ? "agent_start" : "agent_end"))).toEqual([]);
		},
	);

	const turns = async (count = 20): Promise<void> => {
		for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
	};

	it("waits for the second run when a lift and a second stop arrive while a headless wait settles", async () => {
		// The second run stays in its preparation, which a stop does not end.
		const gate = gatedHook();
		const harness = await open({ extensionFactories: [gate.factory] });
		stop(harness);
		await harness.session.followUp("first held");
		let settle = () => {};
		const settling = new Promise<void>((resolve) => {
			settle = resolve;
		});
		let entered = () => {};
		const waitingForAgent = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const agent = harness.session.agent;
		const idle = agent.waitForIdle.bind(agent);
		vi.spyOn(agent, "waitForIdle").mockImplementationOnce(async () => {
			entered();
			await settling;
			await idle();
		});
		let done = false;
		const waiting = harness.session.waitForHeadlessIdle().then(() => {
			done = true;
		});
		await waitingForAgent;

		harness.session.resumeQueuedWork();
		await gate.reached;
		stop(harness);
		settle();
		await turns();

		expect(done).toBe(false);
		gate.release();
		await waiting;
		expect(harness.session.queuedActionCount).toBe(1);
	});

	it("returns a headless wait that was parked before the stop", async () => {
		const harness = await create();
		harness.session.requestAbort();
		await harness.session.followUp("queued");
		let done = false;
		const waiting = harness.session.waitForHeadlessIdle().then(() => {
			done = true;
		});
		await turns();
		expect(done).toBe(false);

		stop(harness);
		await waiting;

		expect(done).toBe(true);
	});

	it.each([false, true])(
		"passes a held queue once and parks while something runs (branch summary: %s)",
		async (summarizing) => {
			const harness = await create();
			stop(harness);
			await harness.session.followUp("held");
			const session = harness.session as unknown as {
				_branchSummaryOperation: Promise<void> | undefined;
				_hasSelectableSessionInput(): boolean;
				_notifySessionInputCheckpointChange(): void;
			};
			if (summarizing) session._branchSummaryOperation = new Promise(() => {});
			let pass = () => {};
			const passed = new Promise<void>((resolve) => {
				pass = resolve;
			});
			const hasSelectableInput = session._hasSelectableSessionInput.bind(session);
			const passes = vi.spyOn(session, "_hasSelectableSessionInput").mockImplementation(() => {
				pass();
				return hasSelectableInput();
			});
			let done = false;
			const waiting = harness.session.waitForHeadlessIdle().then(() => {
				done = true;
			});
			// Without a summary the wait returns; with one it has passed the queue and must still be parked.
			if (summarizing) {
				await passed;
				await turns();
			} else await waiting;

			expect([done, passes.mock.calls.length]).toEqual([!summarizing, 1]);
			session._branchSummaryOperation = undefined;
			session._notifySessionInputCheckpointChange();
			await waiting;
			expect(passes.mock.calls.length).toBe(summarizing ? 2 : 1);
		},
	);

	it.each([
		// A stale passing gate reports a failure; after a dispose only a gate that does fail asks for more work.
		["stop", ""],
		["dispose", "process.exit(1)"],
	])("queues nothing when a %s arrives during the threshold gate after agent_end", async (how, script) => {
		let parent: Harness | undefined;
		parent = await open({
			autonomous: { enabled: true, gates: { commands: [nodeGate(script)] } },
			settings: { compaction: { enabled: false, reserveTokens: 8_000, keepRecentTokens: 1 } },
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			extensionFactories: [
				(pi) =>
					void pi.on("agent_end", async () => {
						await new Promise((resolve) => setImmediate(resolve));
						parent!.settingsManager.setCompactionEnabled(true);
					}),
			],
		});
		const answer = fauxAssistantMessage("ok");
		parent.setResponses([{ ...answer, usage: { ...answer.usage, input: 3_000, totalTokens: 3_000 } }]);
		const session = parent.session as unknown as {
			_queueAutonomousContinuationForThresholdCompaction(message: unknown): Promise<unknown>;
		};
		const queue = session._queueAutonomousContinuationForThresholdCompaction.bind(session);
		let outcome: Promise<unknown> | undefined;
		vi.spyOn(session, "_queueAutonomousContinuationForThresholdCompaction").mockImplementation((message) => {
			const task = queue(message);
			outcome = task.then(
				(queued) => ({ queued }),
				(error: Error) => ({ error: error.message }),
			);
			// The workspace snapshot of the gate still runs here.
			if (how === "stop") stop(parent!);
			else parent!.session.dispose();
			return task;
		});

		await parent.session.prompt("Start work.", { suppressAutonomousContinuation: true }).catch(() => undefined);
		await parent.session.waitForHeadlessIdle();

		expect(await outcome).toEqual({ queued: undefined });
		expect(parent.session.getAutonomousStatus().continuationsUsed).toBe(0);
		expect(JSON.stringify(parent.events)).not.toContain("[autonomous-continuation");
	});

	it.each([
		["steer", "extension"],
		["steer", undefined],
		["followUp", "extension"],
		["followUp", undefined],
	] as const)("lets only the user lift a stop with a connection's %s (source: %s)", async (method, source) => {
		const harness = await create();
		stop(harness);
		const connection = new InProcessAgentConnection({
			session: harness.session,
			setRebindSession() {},
			setBeforeSessionInvalidate() {},
		} as unknown as AgentSessionRuntime);

		await connection[method]("sent", undefined, source);
		await harness.session.waitForHeadlessIdle();

		const waits = source === "extension";
		expect([harness.session.isUserStopped, harness.session.queuedActionCount, times(harness, "sent")]).toEqual(
			waits ? [true, 1, 0] : [false, 0, 1],
		);
	});

	it.each(["daemon", "in-process"])(
		"returns a command's ctx.waitForIdle() on a stopped session and keeps the input (%s)",
		async (binding) => {
			const harness = await create();
			const session = harness.session;
			const runtime = {
				session,
				setRuntimeEnvScope() {},
				setSubagentRuntimeHost() {},
				setRebindSession() {},
				setBeforeSessionInvalidate() {},
			} as unknown as AgentSessionRuntime;
			if (binding === "daemon") {
				await bindActiveSessionState(
					{ activeSessionId: "target", runtime, clients: new Set() } as unknown as ActiveSessionState,
					{ broadcast() {}, shutdown() {} } as unknown as ActiveSessionBindingCallbacks,
				);
			} else {
				await new InProcessAgentConnection(runtime).bindHeadlessExtensions();
			}
			stop(harness);
			await session.followUp("held");

			await session.extensionRunner.createCommandContext().waitForIdle();

			expect(session.queuedActionCount).toBe(1);
		},
	);

	it("leaves the target of a link at the stop record alone when input is saved or dropped", async () => {
		const harness = await create();
		const artifactDir = harness.sessionManager.getSessionArtifactDir()!;
		const target = join(harness.tempDir, "target");
		writeFileSync(target, "untouched");
		mkdirSync(artifactDir, { recursive: true });
		symlinkSync(target, record(harness));

		expect(saveUserStopInput(artifactDir, "input")).toBe(false);
		dropUserStopInput(artifactDir);

		expect([readFileSync(target, "utf8"), lstatSync(record(harness)).isSymbolicLink()]).toEqual(["untouched", true]);
		rmSync(record(harness));
		expect(saveUserStopInput(artifactDir, "input")).toBe(false);
		dropUserStopInput(artifactDir);
		expect(existsSync(record(harness))).toBe(false);
	});

	it("refuses to resume while input can stay in a record that was never restored", async () => {
		const first = await create();
		stop(first);
		await first.session.followUp("carried item");
		const artifactDir = first.sessionManager.getSessionArtifactDir()!;
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// The update manifest carries the local queue while the record cannot be read.
		chmodSync(record(first), 0o000);
		const carried = first.session.getSessionActionRecoverySnapshot();
		const second = await reopen(first);
		await second.session.restoreSessionActions(carried);
		chmodSync(artifactDir, 0o500);
		try {
			await expect(resume(second)).rejects.toThrow("Cannot resume");

			expect([second.session.isUserStopped, times(second, "carried item")]).toEqual([true, 0]);
		} finally {
			chmodSync(artifactDir, 0o700);
			chmodSync(record(first), 0o600);
		}
		expect(warn).toHaveBeenCalled();
	});

	it.each(["removed", "emptied", "kept as a folder", "kept as a link"])(
		"resumes when a record that was never restored can be %s",
		async (outcome) => {
			const first = await create();
			stop(first);
			const artifactDir = first.sessionManager.getSessionArtifactDir()!;
			const path = record(first);
			const linked = join(first.tempDir, "target");
			vi.spyOn(console, "warn").mockImplementation(() => {});
			if (outcome === "kept as a folder" || outcome === "kept as a link") {
				rmSync(path);
				writeFileSync(linked, "stopped\n");
				if (outcome === "kept as a link") symlinkSync(linked, path);
				else mkdirSync(path);
			} else chmodSync(path, outcome === "emptied" ? 0o200 : 0o000);
			const second = await reopen(first);
			if (outcome !== "removed") chmodSync(artifactDir, 0o500);
			try {
				await resume(second);

				expect(second.session.isUserStopped).toBe(false);
			} finally {
				chmodSync(artifactDir, 0o700);
				if (outcome === "emptied") chmodSync(path, 0o600);
			}
		},
	);

	// The two kinds are restored into different arrays.
	it.each(["note", IPYTHON_STATE_RESTORED_CUSTOM_TYPE])(
		"restores 150,000 saved %s entries with the item that waits",
		async (kind) => {
			const first = await create();
			stop(first);
			await first.session.sendCustomMessage(
				{ ...note("next turn note"), customType: kind },
				{ deliverAs: "nextTurn" },
			);
			await first.session.followUp("good item");
			const [head, line] = saved(first).split("\n");
			const input = JSON.parse(line) as { ordinaryNextTurn: unknown[]; nextTurn: unknown[] };
			const notes = [...input.ordinaryNextTurn, ...input.nextTurn];
			expect(notes).toHaveLength(1);
			input.nextTurn = [];
			input.ordinaryNextTurn = Array.from({ length: 150_000 }, () => notes[0]);
			writeFileSync(record(first), `${head}\n${JSON.stringify(input)}\n`);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

			const second = await reopen(first);

			expect(warn).not.toHaveBeenCalled();
			expect([second.session.queuedActionCount, second.session.getPendingNextTurnMessageSnapshots().length]).toEqual(
				[1, 150_000],
			);
		},
	);

	it("saves an item that a stop catches while it is being prepared", async () => {
		const gate = gatedHook();
		const harness = await open({ extensionFactories: [gate.factory] });
		const count = () => {
			const line = saved(harness).split("\n")[1];
			const input = line ? (JSON.parse(line) as { actions: { actions: unknown[] } }) : undefined;
			return input?.actions.actions.filter((action) => JSON.stringify(action).includes("from extension")).length;
		};
		const sent = harness.session.sendUserMessage("from extension").catch(() => undefined);
		await gate.reached;

		stop(harness);

		expect(count()).toBe(1);
		gate.release();
		await sent;
		await harness.session.waitForHeadlessIdle();
		expect(count()).toBe(1);
	});

	it("leaves an item that already reached the model out of the record", async () => {
		const harness = await create();
		let release = () => {};
		const reply = new Promise<void>((resolve) => {
			release = resolve;
		});
		let asked = () => {};
		const request = new Promise<void>((resolve) => {
			asked = resolve;
		});
		harness.setResponses([
			async () => {
				asked();
				await reply;
				return fauxAssistantMessage("ok");
			},
		]);
		const sent = harness.session.sendUserMessage("handed off").catch(() => undefined);
		await request;
		expect(times(harness, "handed off")).toBe(1);

		stop(harness);
		release();
		await sent;

		expect(saved(harness)).not.toContain("handed off");
	});

	it("keeps a child's result that arrives during the stop through a close and reopen", async () => {
		const first = await create();
		stop(first);
		const notice = createRlmChildTerminalNoticeMessage({ kind: "cancelled", childId: "c", sessionName: "child" });
		await (
			first.session as unknown as { _deferRlmTerminalNotice(message: typeof notice): Promise<void> }
		)._deferRlmTerminalNotice(notice);
		first.session.dispose();

		const second = await reopen(first);
		await resume(second);

		expect(times(second, "child-exited")).toBe(1);
	});

	it("saves next-turn context that is staged during the stop", async () => {
		const harness = await create();
		stop(harness);

		harness.session.stagePendingNextTurnMessages([{ role: "custom", ...note("staged note"), timestamp: 1 }]);

		expect(saved(harness)).toContain("staged note");
	});

	/** The queue as the daemon collects it before an update restart. */
	const restartQueue = (harness: Harness) => {
		const { ordinary, recovered } = harness.session.getNextTurnRecoverySnapshot();
		const actions = harness.session.getSessionActionRecoverySnapshot();
		return { actions, nextTurn: recovered, ordinaryNextTurn: ordinary };
	};
	const manifest = (harness: Harness) => harness.session.unsavedUserStopInput(restartQueue(harness));
	const held = (queue: ReturnType<typeof manifest>) =>
		JSON.stringify([queue.actions.actions, queue.nextTurn, queue.ordinaryNextTurn]);
	/** Runs while the stop record can be read but not replaced. */
	const whileSavesFail = async (harness: Harness, run: () => Promise<void>) => {
		const artifactDir = harness.sessionManager.getSessionArtifactDir()!;
		vi.spyOn(console, "warn").mockImplementation(() => {});
		chmodSync(artifactDir, 0o500);
		try {
			await run();
		} finally {
			chmodSync(artifactDir, 0o700);
		}
	};

	it.each(["a saved record", "a record that was only restored"] as const)(
		"carries in the update manifest only what %s does not hold",
		async (state) => {
			const first = await create();
			stop(first);
			await first.session.followUp("item A");
			await first.session.sendCustomMessage(note("note A"), { deliverAs: "nextTurn" });
			const second = state === "a saved record" ? first : await reopen(first);
			let queue!: ReturnType<typeof manifest>;
			await whileSavesFail(second, async () => {
				await second.session.followUp("item B");
				await second.session.sendCustomMessage(note("note B"), { deliverAs: "nextTurn" });
				queue = manifest(second);
			});

			expect(["item A", "note A", "item B", "note B"].map((text) => held(queue).includes(text))).toEqual([
				false,
				false,
				true,
				true,
			]);
			// The order that delivered twice: resume, reopen, then the manifest step.
			const third = await reopen(second);
			await resume(third);
			const fourth = await reopen(third);
			await fourth.session.restoreSessionActions(queue.actions);
			fourth.session.resumeQueuedWork();
			await fourth.session.waitForSessionInputIdle();
			expect([times(fourth, "item A"), times(fourth, "item B")]).toEqual([1, 1]);
		},
	);

	it.each(["succeeds", "fails"] as const)(
		"leaves a broker's message out of the update manifest when the save %s",
		async (save) => {
			const first = await create();
			stop(first);
			const message = createAgentSessionMessage({
				id: "agentmsg_broker",
				source: AGENT_MESSAGE_SOURCE,
				message: "from the broker",
				from: { sessionName: "peer" },
				target: { activeSessionId: "target", sessionId: first.session.sessionId },
				deliveryMode: "steer",
			} as unknown as AgentSessionMessagePayload);
			let queue!: ReturnType<typeof manifest>;
			const run = async () => {
				await first.session.acceptAgentMessagePrompt(message.content as string, {
					expandPromptTemplates: false,
					streamingBehavior: "steer",
					queueIfBusy: true,
					customMessage: message,
					brokerOwned: true,
				});
				queue = manifest(first);
			};

			await (save === "fails" ? whileSavesFail(first, run) : run());

			expect(first.session.queuedActionCount).toBe(1);
			expect(queue.actions.actions).toEqual([]);
		},
	);

	it("carries the whole queue in the update manifest when the record is unreadable", async () => {
		const harness = await create();
		stop(harness);
		await harness.session.followUp("item A");
		chmodSync(record(harness), 0o000);
		try {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			expect(held(manifest(harness))).toContain("item A");
		} finally {
			chmodSync(record(harness), 0o600);
		}
	});

	it.each([false, true])(
		"waits for a preparation that has not returned when a stop holds input (RLM wait: %s)",
		async (waitForRlmQuiescence) => {
			const gate = gatedHook();
			const harness = await open({ extensionFactories: [gate.factory] });
			const sent = harness.session.sendUserMessage("from extension").catch(() => undefined);
			await gate.reached;
			stop(harness);
			await harness.session.followUp("held");
			let done = false;

			const waiting = waitForHeadlessCompletion(harness.session, { waitForRlmQuiescence }).then(() => {
				done = true;
			});
			for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));

			expect(done).toBe(false);
			gate.release();
			await Promise.all([waiting, sent]);
		},
	);

	it("waits for the queued input when the stop is lifted while the headless wait settles", async () => {
		const gate = gatedHook();
		const harness = await open({ extensionFactories: [gate.factory] });
		const sent = harness.session.sendUserMessage("from extension").catch(() => undefined);
		await gate.reached;
		stop(harness);
		await harness.session.followUp("held");
		const waiting = waitForHeadlessCompletion(harness.session);
		await new Promise((resolve) => setImmediate(resolve));

		harness.session.resumeQueuedWork();
		gate.release();
		await waiting;

		expect(harness.session.unfinishedActionCount).toBe(0);
		await sent;
	});

	it.each(["an extension's prompt", "the user's prompt"] as const)(
		"saves the next-turn note that %s holds during its preparation",
		async (from) => {
			const gate = gatedHook();
			const harness = await open({ extensionFactories: [gate.factory] });
			await harness.session.sendCustomMessage(note("prepared note"), { deliverAs: "nextTurn" });
			const sent = (
				from === "the user's prompt"
					? harness.session.prompt("typed")
					: harness.session.sendUserMessage("from extension")
			).catch(() => undefined);
			await gate.reached;
			const count = () => saved(harness).split("prepared note").length - 1;

			stop(harness);

			expect(count()).toBe(1);
			gate.release();
			await sent;
			await harness.session.waitForHeadlessIdle();
			expect(count()).toBe(1);
		},
	);

	it("waits in the parent for a stopped child's preparation that has not returned", async () => {
		const gate = gatedHook();
		const parent = await create();
		const child = await open({ extensionFactories: [gate.factory] });
		expect(parent.session.registerRlmChildSession("child", child.session)).toBe(true);
		const sent = child.session.sendUserMessage("from extension").catch(() => undefined);
		await gate.reached;
		stop(child);
		let done = false;

		const waiting = parent.session.waitForRlmQuiescence().then(() => {
			done = true;
		});
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));

		expect(done).toBe(false);
		gate.release();
		await Promise.all([waiting, sent]);
	});

	it.each(["delivered", "given back by a cancelled preparation"] as const)(
		"saves a prepared next-turn note once it is %s",
		async (outcome) => {
			const gate = gatedHook();
			const harness = await open({ extensionFactories: [gate.factory] });
			await harness.session.sendCustomMessage(note("prepared note"), { deliverAs: "nextTurn" });
			// A heartbeat takes the notes before its hooks and can be removed by its key.
			const job = {
				id: "j",
				prompt: "beat",
				schedule: { kind: "cron", expression: "* * * * *" },
				scheduleText: "x",
			};
			const sent = harness.session.promptHeartbeat(job as never).catch((error: unknown) => error);
			await gate.reached;
			if (outcome !== "delivered") expect(harness.session.removeQueuedFollowUp("heartbeat:j")).toBe(true);
			gate.release();
			await sent;
			await harness.session.waitForSessionInputIdle();

			stop(harness);

			// A delivered note is in the session file, so the record must not carry it.
			expect(saved(harness).split("prepared note").length - 1).toBe(outcome === "delivered" ? 0 : 1);
		},
	);

	it("saves the next-turn note attached to a broker's message without the message", async () => {
		const harness = await create();
		let release = () => {};
		const reply = new Promise<void>((resolve) => {
			release = resolve;
		});
		let asked = () => {};
		const request = new Promise<void>((resolve) => {
			asked = resolve;
		});
		harness.setResponses([
			async () => {
				asked();
				await reply;
				return fauxAssistantMessage("ok");
			},
		]);
		const running = harness.session.prompt("running").catch(() => undefined);
		await request;
		await harness.session.sendCustomMessage(note("attached note"), { deliverAs: "nextTurn" });
		const message = createAgentSessionMessage({
			id: "agentmsg_broker",
			source: AGENT_MESSAGE_SOURCE,
			message: "from the broker",
			from: { sessionName: "peer" },
			target: { activeSessionId: "target", sessionId: harness.session.sessionId },
			deliveryMode: "steer",
		} as unknown as AgentSessionMessagePayload);
		await harness.session.acceptAgentMessagePrompt(message.content as string, {
			expandPromptTemplates: false,
			streamingBehavior: "steer",
			queueIfBusy: true,
			customMessage: message,
			brokerOwned: true,
		});

		// Not stopped: the note travels with its message, so it is not listed a second time.
		expect(harness.session.getPendingNextTurnMessageSnapshots()).toHaveLength(0);
		stop(harness);
		release();
		await running;

		const count = (text: string, part: string) => text.split(part).length - 1;
		expect([count(saved(harness), "attached note"), count(saved(harness), "from the broker")]).toEqual([1, 0]);
		// The record holds the note now, so the update manifest does not carry it too.
		expect(count(held(manifest(harness)), "attached note")).toBe(0);
		chmodSync(record(harness), 0o000);
		try {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			expect(count(held(manifest(harness)), "attached note")).toBe(1);
		} finally {
			chmodSync(record(harness), 0o600);
		}
	});

	it("keeps the update manifest of a session that is not stopped", async () => {
		const harness = await create();
		const queue = restartQueue(harness);

		expect(harness.session.unsavedUserStopInput(queue)).toBe(queue);
	});

	// The setting is what a later edit left: native -> cotal and cotal -> native before the restart.
	it.each([
		["native", "cotal"],
		["cotal", "native"],
	] as const)("saves a waiting agent message by who delivers it (%s, setting now %s)", async (transport, setting) => {
		const first = await create();
		vi.spyOn(first.settingsManager, "getAgentMessageTransport").mockReturnValue(setting);
		stop(first);
		const message = createAgentSessionMessage({
			id: "agentmsg_saved",
			source: AGENT_MESSAGE_SOURCE,
			message: "from a peer",
			from: { sessionName: "peer" },
			target: { activeSessionId: "target", sessionId: first.session.sessionId },
			deliveryMode: "steer",
		} as unknown as AgentSessionMessagePayload);

		await first.session.acceptAgentMessagePrompt(message.content as string, {
			expandPromptTemplates: false,
			streamingBehavior: "steer",
			queueIfBusy: true,
			customMessage: message,
			agentMessageId: "agentmsg_saved",
			brokerOwned: transport === "cotal",
		});

		expect(first.session.queuedActionCount).toBe(1);
		expect(saved(first).includes("from a peer")).toBe(transport === "native");
	});
	it("saves the task a parent gives a new child, which has no broker copy", async () => {
		const child = await create();
		vi.spyOn(child.settingsManager, "getAgentMessageTransport").mockReturnValue("cotal");
		stop(child);
		const task = createAgentSessionMessage({
			id: "spawn:1",
			source: AGENT_MESSAGE_SOURCE,
			message: "the task",
			from: { sessionName: "parent" },
			fromRelationship: "parent",
			target: { activeSessionId: "target", sessionId: child.session.sessionId },
		} as unknown as AgentSessionMessagePayload);

		const kept = new Promise<void>((resolve) => {
			child.session.subscribe((event) => {
				if (event.type === "session_action_update" && saved(child).includes("the task")) resolve();
			});
		});

		const running = child.session.promptAndWait(task.content as string, {
			expandPromptTemplates: false,
			source: "extension",
			customMessage: task,
		});
		void running.catch(() => undefined);

		await kept;
	});

	it("#240: removes a dropped restore notice from the record of a stopped session", async () => {
		const harness = await create();
		stop(harness);
		const staged = (customType: string, content: string) => ({
			role: "custom" as const,
			customType,
			content,
			display: false,
			timestamp: 1,
		});
		harness.session.stagePendingNextTurnMessages(
			[staged("note", "other context")],
			[staged(IPYTHON_STATE_RESTORED_CUSTOM_TYPE, "old restore notice")],
		);
		expect(saved(harness)).toContain("old restore notice");

		(harness.session as unknown as { _onIpythonStateRestored(result: undefined): void })._onIpythonStateRestored(
			undefined,
		);

		expect(saved(harness)).not.toContain("old restore notice");
		expect(saved(harness)).toContain("other context");
	});
});
