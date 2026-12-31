import { createHash } from "node:crypto";
import fs, { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, ShouldStopAfterTurnContext } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	fauxAssistantMessage,
	fauxToolCall,
	type Model,
	type ToolResultMessage,
	type Usage,
} from "@earendil-works/pi-ai";
import { getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.js";
import { createAgentSessionMessage } from "../../src/core/agent-messages.js";
import type { AgentSession } from "../../src/core/agent-session.js";
import { AgentSessionRuntime, createAgentSessionServices } from "../../src/core/agent-session-runtime.js";
import { collectEntriesForBranchSummary } from "../../src/core/compaction/branch-summarization.js";
import {
	estimateContextTokens,
	getLastAssistantUsage,
	prepareCompaction,
} from "../../src/core/compaction/compaction.js";
import { loadContextTreeChildFromDisk } from "../../src/core/context-tree.js";
import type { AgentCronJob } from "../../src/core/cron-jobs.js";
import type { ExtensionFactory } from "../../src/core/extensions/types.js";
import { createGoalContextMessage, GOAL_STATE_CUSTOM_TYPE, restoreGoalState } from "../../src/core/goals.js";
import { GUARDED_ORIGIN, GUARDED_READ, guardedOrigins } from "../../src/core/guarded-turn.js";
import { type HostRequestHandlers, type KernelClient, ReplKernelManager } from "../../src/core/kernel/index.js";
import { manifestPathIn, type RestoreResult } from "../../src/core/kernel/state-snapshot.js";
import { type CustomMessage, convertToLlm, createRlmChildTerminalNoticeMessage } from "../../src/core/messages.js";
import { getLocalHarnessStateDir, loadHarnessState, saveHarnessState } from "../../src/core/refinement/index.js";
import { acquireSessionLease, SESSION_LEASES_ENABLED_ENV } from "../../src/core/session-lease.js";
import { SESSION_ROTATION_THRESHOLD_BYTES, type SessionEntry, SessionManager } from "../../src/core/session-manager.js";
import { sessionArchivePath } from "../../src/core/session-storage-paths.js";
import { createBashTool, createLocalBashOperations } from "../../src/core/tools/bash.js";
import { createIpythonTool, IpythonKernelProvisioner } from "../../src/core/tools/ipython.js";
import { InProcessAgentConnection } from "../../src/modes/agent-connection/in-process-agent-connection.js";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.js";
import { createInteractiveModeLocalSessionHost } from "../../src/modes/interactive/interactive-mode-services.js";
import { initTheme, stopThemeWatcher } from "../../src/modes/interactive/theme/theme.js";
import { assistantMsg, userMsg } from "../utilities.js";
import {
	createHarness,
	getMessageText,
	type Harness,
	type HarnessOptions,
	readSavedSessionBranch,
	rotateFixture,
} from "./harness.js";
import { createDeferred } from "./scheduling.js";

type SessionCompactionInternals = {
	_agentEventQueue: Promise<void>;
	_createKernelHostHandlers: () => HostRequestHandlers;
	_deferRlmTerminalNotice: (message: CustomMessage) => Promise<void>;
	_unsettledRlmChildRuns: Set<{ settlement: { promise: Promise<void> } }>;
	_rlmPendingChildUsageBatchCount: number;
	_hasLiveBackgroundBashHandles: () => boolean;
	_scheduleAutoRefineAfterAgentEnd: () => void;
	_checkCompaction: (
		assistantMessage: AssistantMessage,
		skipAbortedCheck?: boolean,
		queueAutonomousContinuation?: boolean,
	) => Promise<"retry" | "no-retry" | "stopped">;
	_runAutoCompaction: (
		reason: "overflow" | "threshold" | "requested",
		willRetry: boolean,
	) => Promise<"retry" | "no-retry" | "stopped">;
	_shouldStopAfterTurn: (context: ShouldStopAfterTurnContext) => boolean | Promise<boolean>;
	_performCompaction: (options: unknown) => Promise<unknown>;
	_persistCompactionOutcome: (
		reason: "overflow" | "threshold" | "requested",
		outcome: "skipped" | "cancelled" | "failed",
		message: string,
	) => void;
	_schedulePostCompactionContinue: () => void;
	_invalidatePendingAutoRefineForBranchChange: () => Promise<void>;
	_continueAfterThresholdCompaction: boolean;
	_pendingRequestedCompaction?: object;
	_queueGoalContinuationForThresholdCompaction: (message: AssistantMessage) => boolean;
};

function internalsOf(harness: Harness): SessionCompactionInternals {
	return harness.session as unknown as SessionCompactionInternals;
}

function continuationReminders(context: Context): string[] {
	return context.messages.map(getMessageText).filter((text) => text.startsWith("[goal: "));
}

function createUsage(totalTokens: number): Usage {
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
	} = {},
): AssistantMessage {
	const model = harness.getModel();
	return {
		...fauxAssistantMessage("", {
			stopReason: options.stopReason,
			errorMessage: options.errorMessage,
			timestamp: options.timestamp ?? Date.now(),
		}),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createUsage(options.totalTokens ?? 0),
	};
}

function userMessage(text: string, timestamp: number) {
	return { role: "user", content: [{ type: "text", text }], timestamp } satisfies AgentMessage;
}

function largeToolResult(): ToolResultMessage<unknown> {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "large-context",
		content: [{ type: "text", text: "x".repeat(800_000) }],
		isError: false,
		timestamp: Date.now() + 500,
	};
}

/** Extension that supplies compaction content so no provider call is needed. */
function extensionCompaction(summary = "auto compacted"): ExtensionFactory {
	return (pi) => {
		pi.on("session_before_compact", async (event) => ({
			compaction: {
				summary,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: { source: "extension" },
			},
		}));
	};
}

function failingGateCommand(): string {
	return `${process.execPath} -e "console.error('gate failed'); process.exit(1)"`;
}

const autonomousGateConfig = {
	enabled: true,
	maxContinuations: 2,
	maxTurns: 100,
	gates: { commands: [failingGateCommand()], maxRetries: 5 },
};

/** Model window small enough that one oversized tool result crosses the threshold. */
const thresholdOptions = {
	settings: { compaction: { enabled: true, reserveTokens: 1000 } },
	models: [{ id: "faux-1", contextWindow: 200_000 }],
} satisfies HarnessOptions;

const bigTool = {
	name: "big",
	label: "big",
	description: "returns big text",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text" as const, text: "x".repeat(40_000) }], details: {} }),
};

/** Faux ipython tool that services goal.* host requests like the real kernel bridge. */
function createFauxIpythonTool(sessionRef: { current?: AgentSession }) {
	return {
		name: "ipython",
		label: "ipython",
		description: "Execute Python code in the agent kernel.",
		parameters: Type.Object({ code: Type.String() }),
		execute: async (_toolCallId: string, params: unknown) => {
			const session = sessionRef.current;
			if (!session) throw new Error("test session is not initialized");
			const code = (params as { code: string }).code.trim();
			let text = "";
			if (code.startsWith("goal.")) {
				const spaceIndex = code.indexOf(" ");
				const type = spaceIndex < 0 ? code : code.slice(0, spaceIndex);
				const payload = spaceIndex < 0 ? {} : JSON.parse(code.slice(spaceIndex + 1));
				text = JSON.stringify(session.handleGoalHostRequest(type, payload));
			}
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	};
}

function requestedCompactionTool(sessionRef: { current?: AgentSession }) {
	return {
		...bigTool,
		execute: async () => {
			expect(sessionRef.current!.handleCompactHostRequest("compact.run").scheduled).toBe(true);
			return { content: [{ type: "text" as const, text: "checkpoint" }], details: {} };
		},
	};
}

function goalDraftResponse(): AssistantMessage {
	return fauxAssistantMessage(
		JSON.stringify({
			criteria: [{ id: "verify", kind: "artifact", path: "result" }],
			exclusions: [],
			stopAndAsk: [],
		}),
	);
}

async function confirmCompactionGoal(h: Harness, objective: string, maxTurns: number): Promise<void> {
	const confirmed = createDeferred();
	await h.session.promptFromGoalEditor(`/goal ${objective}`, undefined, {
		editor: async () => JSON.stringify({ objective, doneCondition: "result exists", maxTurns }),
		confirm: async () => true,
		notify: () => {},
		settled: confirmed.resolve,
	});
	await confirmed.promise;
}

function readSavedGoal(h: Harness) {
	return restoreGoalState(SessionManager.open(h.session.sessionFile!).getBranch());
}

function setStreaming(harness: Harness, streaming: boolean): void {
	(harness.session.agent.state as { isStreaming: boolean }).isStreaming = streaming;
}

describe("AgentSession compaction", () => {
	const harnesses: Harness[] = [];
	const tempDirs: string[] = [];
	const runtimeCleanups: Array<() => Promise<void>> = [];

	beforeEach(() => {
		vi.useRealTimers();
	});

	afterEach(async () => {
		while (runtimeCleanups.length) await runtimeCleanups.pop()!();
		vi.useRealTimers();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		vi.unstubAllEnvs();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	it("pi-se6nm.10 keeps post-compaction context usage anchored to the real response before a local pair", async () => {
		const h = await createHarness({ persistSession: true, settings: { compaction: { enabled: true } } });
		harnesses.push(h);
		const model = h.getModel();
		h.sessionManager.appendModelChange(model.provider, model.id);
		h.sessionManager.appendMessage(createAssistant(h, { totalTokens: 8192 }));
		const kept = h.sessionManager.appendMessage(userMsg("Kept prompt"));
		h.sessionManager.appendCompaction("Earlier history", kept, 8192);
		h.sessionManager.appendMessage(createAssistant(h, { totalTokens: 4096 }));
		const call = fauxToolCall(GUARDED_READ, { key: "fixture" }, { id: "guarded_compaction" });
		const local = { ...createAssistant(h, { totalTokens: 0 }), stopReason: "toolUse" as const, content: [call] };
		h.sessionManager.appendCustomEntryWithRollback(GUARDED_ORIGIN, {
			version: 1,
			callId: call.id,
			responseTimestamp: local.timestamp,
		});
		h.sessionManager.appendMessage(local);
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "long trailing content ".repeat(40) }],
			isError: false,
			timestamp: Date.now(),
		});
		const restored = await createHarness({
			existingSessionFile: h.session.sessionFile!,
			settings: { compaction: { enabled: true } },
		});
		harnesses.push(restored);
		const tokens = restored.session.getContextUsage()?.tokens;
		expect(tokens).not.toBeNull();
		expect(tokens).toBeGreaterThan(4096);
		expect(tokens).toBeLessThan(8192);
		const fromDisk = loadContextTreeChildFromDisk(h.sessionManager.getSessionDir(), () => model.contextWindow);
		expect(fromDisk?.contextUsage?.tokens).toBe(tokens);
		const preparation = prepareCompaction(restored.sessionManager.getBranch(), {
			enabled: true,
			reserveTokens: 512,
			keepRecentTokens: 1,
		});
		expect(preparation?.tokensBefore).toBe(tokens);
	});

	it.each([false, true])(
		"pi-se6nm.10 ignores a matching local response across a rotation checkpoint (rotated=%s)",
		async (rotated) => {
			const h = await createHarness({ persistSession: true });
			harnesses.push(h);
			const manager = h.sessionManager;
			if (rotated) manager.appendMessage(userMsg("x".repeat(SESSION_ROTATION_THRESHOLD_BYTES)));
			const real = createAssistant(h, { totalTokens: 4096 });
			manager.appendMessage(real);
			const call = fauxToolCall(GUARDED_READ, { key: "fixture" }, { id: "guarded_checkpoint" });
			const local = { ...createAssistant(h, { totalTokens: 0 }), stopReason: "toolUse" as const, content: [call] };
			const markerId = manager.appendCustomEntryWithRollback(GUARDED_ORIGIN, {
				version: 1,
				callId: call.id,
				responseTimestamp: local.timestamp,
			});
			const kept = manager.appendMessage(local);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "retained content" }],
				isError: false,
				timestamp: Date.now(),
			});
			if (rotated) {
				expect(rotateFixture(h, kept)).toMatchObject({ status: "rotated" });
				const parent = manager.getEntry(manager.getEntry(kept)!.parentId!);
				expect(parent).toMatchObject({ type: "model_change", parentId: markerId });
			}
			const branch = manager.getBranch();
			expect(getLastAssistantUsage(branch)?.totalTokens).toBe(rotated ? undefined : 4096);
			const estimate = estimateContextTokens(manager.buildSessionContext().messages, guardedOrigins(branch));
			expect(estimate.usageTokens).toBe(rotated ? 0 : 4096);
			expect(estimate.trailingTokens).toBeGreaterThan(0);
			const replayed = { ...local, timestamp: local.timestamp + 1, usage: createUsage(8192) };
			manager.appendMessage(replayed);
			expect(getLastAssistantUsage(manager.getBranch())?.totalTokens).toBe(8192);
		},
	);

	it.each([true, false])("#60 holds pending child usage through the parent drain (persist=%s)", async (persist) => {
		const parent = await createHarness({ persistSession: true }),
			child = await createHarness({ provider: "drain-child" });
		harnesses.push(parent, child);
		child.setResponses([fauxAssistantMessage("done")]);
		const assistant = createAssistant(parent),
			drain = createDeferred();
		parent.session.agent.state.messages.push(assistant);
		internalsOf(parent)._agentEventQueue = drain.promise;
		parent.session.setSubagentRuntimeHost({
			createRlmSubagentRuntime: async () => ({ session: child.session }),
			deleteRlmSubagentRuntime: async () => child.session.disposeAsync(),
		});
		try {
			await parent.session.runRlmChild("finish before parent append");
			await Promise.all([...internalsOf(parent)._unsettledRlmChildRuns].map((run) => run.settlement.promise));
			expect(internalsOf(parent)._rlmPendingChildUsageBatchCount).toBe(1);
			if (persist) parent.sessionManager.appendMessage(assistant);
			drain.resolve();
			await internalsOf(parent)._agentEventQueue;
			expect(internalsOf(parent)._rlmPendingChildUsageBatchCount).toBe(0);
			expect(
				parent.sessionManager.getEntries().filter((entry) => entry.type === "child_usage_attributed"),
			).toHaveLength(Number(persist));
		} finally {
			drain.resolve();
			await internalsOf(parent)._agentEventQueue;
		}
	});

	/** Tool-loop turn whose trailing tool result pushes the context past the threshold. */
	function midToolLoopContext(harness: Harness): ShouldStopAfterTurnContext {
		const assistant = createAssistant(harness, { stopReason: "toolUse", totalTokens: 250_000 });
		const toolResult: ToolResultMessage<unknown> = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "big",
			content: [{ type: "text", text: "result" }],
			isError: false,
			timestamp: Date.now() + 500,
		};
		const messages: AgentMessage[] = [userMessage("hello", Date.now() - 1000), assistant, toolResult];
		harness.session.agent.state.messages = messages;
		return {
			message: assistant,
			toolResults: [toolResult],
			context: { systemPrompt: harness.session.systemPrompt, messages, tools: [] },
			newMessages: [assistant, toolResult],
		};
	}

	it.each([
		{ mode: "manual", extension: true },
		{ mode: "auto", extension: true },
		{ mode: "auto", extension: true, archivedTarget: true },
		{ mode: "skill", extension: true },
		{ mode: "manual", extension: false },
		{ mode: "auto", extension: false },
		{ mode: "skill", extension: false },
		{ mode: "manual", extension: false, customId: true },
		{ mode: "manual", extension: true, childUsage: true },
		{ mode: "manual", extension: true, childUsage: "late" },
		{ mode: "manual", extension: true, childUsage: "partial" },
	])(
		"completes $mode compaction (extension=$extension, custom=$customId, child=$childUsage, archived=$archivedTarget)",
		async ({ mode, extension, customId, childUsage, archivedTarget }) => {
			const late = childUsage === "late",
				partial = childUsage === "partial",
				scale = partial ? 10 : 1;
			const harness = await createHarness({
				persistSession: true,
				settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
				extensionFactories: extension ? [extensionCompaction("rotation summary")] : [],
			});
			harness.setResponses([
				fauxAssistantMessage("kept reply"),
				fauxAssistantMessage("rotation summary"),
				fauxAssistantMessage("turn summary"),
			]);
			harnesses.push(harness);
			const manager = harness.sessionManager;
			if (customId) manager.newSession({ id: "custom-sdk-id" });
			const removed = manager.appendMessage(userMsg("x".repeat(SESSION_ROTATION_THRESHOLD_BYTES)));
			manager.appendMessage(assistantMsg("old reply"));
			const preBoundary = manager.appendCustomEntry("retained state", { value: 1 });
			manager.branch(removed);
			const offBranch = manager.appendCustomMessageEntry("retained sibling", "sibling state", false);
			const descendant = manager.appendCustomEntry("retained descendant", {});
			manager.branch(preBoundary);
			const path = manager.getSessionFile()!;
			const lease = acquireSessionLease(path, process.env[ENV_AGENT_DIR]!, { [SESSION_LEASES_ENABLED_ENV]: "1" });
			const services = await createAgentSessionServices({
				cwd: harness.tempDir,
				agentDir: process.env[ENV_AGENT_DIR]!,
				authStorage: harness.authStorage,
				settingsManager: harness.settingsManager,
				modelRegistry: harness.session.modelRegistry,
				telemetryDisabled: true,
				resourceLoaderOptions: { noExtensions: true },
			});
			const runtime = new AgentSessionRuntime(
				harness.session,
				services,
				async () => {
					throw new Error("fixture does not replace its runtime");
				},
				[],
				undefined,
				undefined,
				undefined,
				lease,
			);
			runtimeCleanups.push(async () => {
				releaseChild.resolve();
				await runtime.dispose();
				services.mcpManager.dispose();
			});
			const childReached = createDeferred(),
				releaseChild = createDeferred();
			if (childUsage)
				harness.session.subscribe((event) => {
					if (event.type === "message_end" && event.message.role === "assistant")
						event.message.usage.cost.total = 0.1 * scale;
				});
			await harness.session.prompt("kept user");
			const parent = manager.getLeafEntry();
			if (childUsage) {
				const child = await createHarness({ provider: "rotation-child", tools: [bigTool] });
				harnesses.push(child);
				child.session.subscribe((event) => {
					if (event.type === "message_end" && event.message.role === "assistant")
						event.message.usage.cost.total = (event.message.stopReason === "toolUse" ? 0.2 : 0.3) * scale;
				});
				child.setResponses([
					...(late ? [] : [fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" as const })]),
					async () => {
						childReached.resolve();
						await releaseChild.promise;
						if (partial) child.session.agent.state.messages.push(userMsg("new origin"));
						return fauxAssistantMessage("done");
					},
				]);
				harness.session.setSubagentRuntimeHost({
					createRlmSubagentRuntime: async () => ({ session: child.session }),
					deleteRlmSubagentRuntime: async () => child.session.disposeAsync(),
				});
				await harness.session.runRlmChild("use a tool");
				await childReached.promise;
			}
			const id = manager.getSessionId();
			const before = customId ? readFileSync(path, "utf8") : undefined;
			const warning = customId || childUsage ? vi.spyOn(console, "error").mockImplementation(() => {}) : undefined;
			const attempt = vi.spyOn(manager, "rotateAfterCompaction");
			if (mode === "manual") await harness.session.compact(undefined, { skipAbort: !!childUsage });
			else if (mode === "auto" && extension) {
				const invalidate = vi.spyOn(internalsOf(harness), "_invalidatePendingAutoRefineForBranchChange");
				vi.spyOn(harness.session.agent, "waitForIdle").mockImplementationOnce(async () => {
					await internalsOf(harness)._runAutoCompaction("threshold", false);
				});
				await expect(harness.session.navigateTree(archivedTarget ? removed : preBoundary)).rejects.toThrow(
					archivedTarget ? /not found/ : /archived ancestry/,
				);
				expect(invalidate).not.toHaveBeenCalled();
			} else if (mode === "auto") await internalsOf(harness)._runAutoCompaction("threshold", false);
			else {
				setStreaming(harness, true);
				expect(harness.session.handleCompactHostRequest("compact.run").scheduled).toBe(true);
				setStreaming(harness, false);
				await internalsOf(harness)._checkCompaction(createAssistant(harness));
			}
			expect(attempt).toHaveBeenCalledTimes(1);
			if (childUsage) {
				if (late) expect(manager.getHeader()?.rotation?.segment).toBe(1);
				else {
					expect(warning).toHaveBeenCalledWith(expect.stringContaining("child usage batch is pending"));
					expect(manager.getHeader()?.rotation).toBeUndefined();
				}
				let attributionWrites = 0;
				if (partial) {
					const write = fs.writeSync as (...args: unknown[]) => number;
					vi.spyOn(fs, "writeSync").mockImplementation(((...args: unknown[]) => {
						if (String(args[1]).includes('"type":"child_usage_attributed"') && ++attributionWrites === 2)
							throw new Error("partial attribution write");
						return write(...args);
					}) as never);
					syncBuiltinESMExports();
				}
				releaseChild.resolve();
				await harness.session.waitForRlmQuiescence();
				if (partial) {
					// The third write is the refused row, saved by the next append.
					expect(attributionWrites).toBe(3);
					const saved = readFileSync(path, "utf8").trim().split("\n");
					const attributions = saved.filter((line) => line.includes('"type":"child_usage_attributed"'));
					expect(new Set(attributions.map((line) => JSON.parse(line).id)).size).toBe(2);
					expect(attributions).toHaveLength(2);
					expect(harness.session.getOwnUsageSummary()?.cost).toBe(harness.faux.state.callCount);
					return;
				}
				expect(SessionManager.open(path).getEntry(parent!.id)).toEqual({
					...parent,
					parentId: manager.getEntry(parent!.id)?.parentId,
				});
				if (late) manager.appendMessage(userMsg("x".repeat(SESSION_ROTATION_THRESHOLD_BYTES)));
				manager.appendMessage(userMsg("next keep"));
				manager.appendMessage(assistantMsg("next reply"));
				await harness.session.compact(undefined, { skipAbort: true });
				if (late) {
					expect(manager.getHeader()?.rotation?.segment).toBe(2);
					return;
				}
			}
			if (customId) {
				const compaction = manager.getEntries().find((entry) => entry.type === "compaction");
				expect(compaction).toBeDefined();
				expect(readFileSync(path, "utf8")).toBe(`${before}${JSON.stringify(compaction)}\n`);
				expect(manager.getHeader()?.rotation).toBeUndefined();
				expect(existsSync(join(manager.getSessionDir(), "archive"))).toBe(false);
				expect(warning).toHaveBeenCalledTimes(1);
				expect(warning).toHaveBeenCalledWith(expect.stringContaining("custom session ID"));
				return;
			}
			expect(manager.getHeader()?.rotation?.segment).toBe(1);
			expect(manager.getEntries().map((entry) => entry.id)).not.toContain(removed);
			expect(manager.getSessionFile()).toBe(path);
			const archive = sessionArchivePath(path, id, 0);
			expect(existsSync(archive)).toBe(true);
			await expect(runtime.switchSession(archive)).rejects.toThrow(/archive/);
			await expect(runtime.importFromJsonl(archive)).rejects.toThrow(/archive/);
			expect(runtime.session).toBe(harness.session);
			const calls = harness.faux.state.callCount;
			const leaf = manager.getLeafId();
			const bytes = readFileSync(path);
			await expect(harness.session.navigateTree(removed, { summarize: true })).rejects.toThrow(/not found/);
			await expect(runtime.fork(removed, { position: "at" })).rejects.toThrow(/Invalid entry/);
			expect(() => collectEntriesForBranchSummary(manager, leaf, removed)).toThrow(/not found/);
			for (const target of [preBoundary, offBranch, descendant]) {
				await expect(harness.session.navigateTree(target, { summarize: true })).rejects.toThrow(
					/archived ancestry/,
				);
				await expect(runtime.fork(target, { position: "at" })).rejects.toThrow(/archived ancestry/);
				expect(() => SessionManager.open(path).createBranchedSession(target)).toThrow(/archived ancestry/);
				const uncovered = join(manager.getSessionDir(), "uncovered.jsonl");
				const line = `${JSON.stringify(manager.getEntry(target))}\n`;
				fs.writeFileSync(uncovered, readFileSync(path, "utf8").replace(line, "") + line);
				expect(() =>
					SessionManager.forkFrom(uncovered, harness.tempDir, join(harness.tempDir, "uncreated")),
				).toThrow(/archived ancestry/);
				expect(existsSync(join(harness.tempDir, "uncreated"))).toBe(false);
			}
			expect(harness.faux.state.callCount).toBe(calls);
			expect(manager.getLeafId()).toBe(leaf);
			expect(readFileSync(path).equals(bytes)).toBe(true);
			await expect(harness.session.navigateTree(leaf!)).resolves.toEqual({ cancelled: false });
			expect(() => SessionManager.open(path).createBranchedSession(leaf!)).not.toThrow();
			expect(readFileSync(archive).length).toBeGreaterThan(SESSION_ROTATION_THRESHOLD_BYTES);
			const cold = await SessionManager.openAsync(path);
			expect(cold.getSessionId()).toBe(id);
			expect(cold.getEntries()).toEqual(manager.getEntries());
			expect(cold.buildSessionContext()).toEqual(manager.buildSessionContext());
			const evidence = cold.getEntry(removed);
			expect(evidence).toMatchObject({ id: removed, type: "message", message: { role: "user" } });
			const text = getMessageText(evidence?.type === "message" ? evidence.message : undefined);
			expect(createHash("sha256").update(text).digest("hex")).toBe(
				createHash("sha256").update("x".repeat(SESSION_ROTATION_THRESHOLD_BYTES)).digest("hex"),
			);
			expect(cold.isEntryOnBranch(removed)).toBe(true);
			const appended = cold.appendCustomEntry("after rotation", { value: 1 });
			expect(appended).toMatch(/^s1-/);
			expect(SessionManager.open(path).getEntry(appended)).toEqual(cold.getEntry(appended));
			cold.branch(offBranch);
			const coveredLabel = cold.appendLabelChange(leaf!, "covered target");
			const omittedLabel = cold.appendLabelChange(offBranch, "omitted target");
			const omittedChild = cold.appendMessage(userMsg("under omitted labels"));
			const omittedCompaction = cold.appendCompaction("descendant summary", omittedChild, 1);
			const labelChildren: string[] = [];
			for (const target of [appended, offBranch]) {
				cold.branch(leaf!);
				cold.appendLabelChange(target, "different target");
				labelChildren.push(cold.appendMessage(userMsg("under a label")));
			}
			cold.branch(leaf!);
			const forkLeaf = cold.appendLabelChange(leaf!, "selected leaf");
			const sourceBytes = readFileSync(path);
			const fork = SessionManager.forkFrom(path, harness.tempDir, join(harness.tempDir, "covered-fork"));
			expect(
				fork
					.getEntries()
					.some((entry) =>
						[offBranch, descendant, omittedLabel, omittedChild, omittedCompaction].includes(entry.id),
					),
			).toBe(false);
			for (const child of labelChildren) expect(fork.getBranch(child)).toEqual(cold.getBranch(child));
			expect(fork.getEntry(coveredLabel)?.parentId).toBe(leaf);
			expect(() => fork.assertRestorableContext(coveredLabel)).not.toThrow();
			for (const target of [preBoundary, appended, forkLeaf]) {
				expect(fork.getEntry(target)).toEqual(cold.getEntry(target));
				if (target === preBoundary) expect(() => fork.assertRestorableContext(target)).toThrow(/archived ancestry/);
				else expect(() => fork.assertRestorableContext(target)).not.toThrow();
			}
			expect(fork.buildSessionContext()).toEqual(cold.buildSessionContext());
			expect(readFileSync(path).equals(sourceBytes)).toBe(true);
		},
	);
	it("peterkc/prime-agent#280 and peterkc/prime-agent#288: explains the bounded index and cleans names", async () => {
		const h = await createHarness({
			extensionFactories: [extensionCompaction()],
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		harnesses.push(h);
		const names = Array.from({ length: 5000 }, (_, i) => `live_${i}`);
		const lost = Array.from({ length: 30 }, (_, i) => `lost_${i}`);
		const entries: [string, string][] = Array.from({ length: 20 }, (_, i) => [`index_${i}`, "purpose".repeat(40)]);
		const hostileName = "line\nbreak\u2028and\u0007control";
		lost[0] = hostileName;
		entries[0] = ["index_0", hostileName];
		vi.spyOn(IpythonKernelProvisioner.prototype, "hasRunningKernel", "get").mockReturnValue(true);
		vi.spyOn(IpythonKernelProvisioner.prototype, "pruneOversizedVariables").mockResolvedValue(lost);
		vi.spyOn(IpythonKernelProvisioner.prototype, "listNamespaceNames").mockResolvedValue(names);
		vi.spyOn(IpythonKernelProvisioner.prototype, "readScratchIndex").mockResolvedValue({
			status: "ok",
			entries,
			total: 25,
		});
		h.setResponses([fauxAssistantMessage("seed reply"), fauxAssistantMessage("kept reply")]);
		await h.session.prompt("seed");
		await h.session.prompt("keep");
		await h.session.compact();
		(h.session as unknown as { _onIpythonStateRestored(r: RestoreResult): void })._onIpythonStateRestored({
			restored: names,
			failed: lost.map((name) => ({ name, reason: "missing" })),
			path: "snapshot",
		});
		let notices: string[] = [];
		h.setResponses([
			(context) => {
				notices = context.messages.map(getMessageText).filter((s) => s.startsWith("[python-state"));
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("inspect");
		expect(notices).toHaveLength(2);
		const [live, restored] = notices;
		expect(live).toMatch(/^\[python-state\]\n\n/);
		expect(live).toContain("5000 names are defined.");
		expect(restored).toMatch(/^\[python-state-restored\]\n\n/);
		expect(restored).toContain("5000 names were restored.");
		expect(restored).toContain("kernel-state.unrestored-<id>.dill");
		expect(restored).toContain("kernel-state.unrestored-<id>.json");
		for (const text of notices) {
			expect(text.length).toBeLessThanOrEqual(3000);
			expect(text).toContain(": line break and control, lost_1,");
			expect(text).not.toContain(hostileName);
			expect(text.match(/lost_\d+/g)).toEqual(lost.slice(1, 20));
			expect(text).toContain("and 10 more");
			expect(text).not.toContain("live_");
			expect(text.split("\n").at(-1)).toMatch(/dir\(\).*ipython/);
		}
		expect(live.split("\n").filter((l) => l.startsWith("index_"))).toEqual([
			"index_0: line break and control",
			...entries.slice(1).map(([k, v]) => `${k}: ${v}`.slice(0, 120)),
		]);
		expect(live).toContain(
			"The scratch_index maps kernel names to their purpose so you can choose which values to reuse.",
		);
		expect(live).toContain("and 5 more");
		expect(restored).not.toContain("scratch_index");
		expect(
			h.sessionManager
				.getEntries()
				.filter(
					(e) => e.type === "custom_message" && ["ipython_state", "ipython_state_restored"].includes(e.customType),
				)
				.map((e) => e.type === "custom_message" && [e.customType, e.display]),
		).toEqual([
			["ipython_state", false],
			["ipython_state_restored", true],
		]);
	});

	it("includes parked Python names in compaction without waking the kernel", async () => {
		const h = await createHarness({
			extensionFactories: [extensionCompaction()],
			persistSession: true,
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		harnesses.push(h);
		const artifactDir = h.sessionManager.getSessionArtifactDir();
		if (!artifactDir) throw new Error("Expected a persistent session");
		mkdirSync(artifactDir, { recursive: true });
		writeFileSync(manifestPathIn(artifactDir), JSON.stringify({ savedNames: ["model", "result"] }));
		const manager = new ReplKernelManager({ cwd: artifactDir });
		vi.spyOn(manager, "isParkedForIdle", "get").mockReturnValue(true);
		vi.spyOn(IpythonKernelProvisioner.prototype, "manager", "get").mockReturnValue(manager);
		const start = vi.spyOn(manager, "start");
		const list = vi.spyOn(IpythonKernelProvisioner.prototype, "listNamespaceNames");
		h.setResponses([fauxAssistantMessage("seed reply"), fauxAssistantMessage("kept reply")]);
		await h.session.prompt("seed");
		await h.session.prompt("keep");
		await h.session.compact();
		const state = h.session.messages.filter((m) => m.role === "custom" && m.customType === "ipython_state");
		expect(state.map(getMessageText)).toEqual([expect.stringContaining("Saved names: model, result.")]);
		expect(list).not.toHaveBeenCalled();
		expect(start).not.toHaveBeenCalled();
	});

	it.each([
		"empty",
		"listing timeout",
		"stopped",
		"stops during read",
		"index failure",
		"ignored index",
		"over budget",
	])("peterkc/prime-agent#280: live notice for %s without displayed entries", async (mode) => {
		const h = await createHarness();
		harnesses.push(h);
		const pruned = mode === "over budget" ? ["tooBig".repeat(700)] : ["removed_input"];
		let running = mode !== "stopped";
		vi.spyOn(IpythonKernelProvisioner.prototype, "hasRunningKernel", "get").mockImplementation(() => running);
		vi.spyOn(IpythonKernelProvisioner.prototype, "pruneOversizedVariables").mockResolvedValue(pruned);
		vi.spyOn(IpythonKernelProvisioner.prototype, "listNamespaceNames").mockImplementation(async () =>
			mode === "listing timeout"
				? await new Promise<string[] | null>(() => {})
				: mode === "empty"
					? []
					: ["survivor"],
		);
		vi.spyOn(IpythonKernelProvisioner.prototype, "readScratchIndex").mockImplementation(async () => {
			if (mode === "stops during read") running = false;
			return mode === "index failure"
				? null
				: {
						status: mode === "ignored index" ? "ignored" : "ok",
						entries: mode === "over budget" ? [["key", "purpose"]] : [],
						total: Number(mode === "over budget"),
					};
		});
		vi.useFakeTimers();
		const sync = (
			h.session as unknown as { _syncKernelStateAfterCompaction(): Promise<void> }
		)._syncKernelStateAfterCompaction();
		await vi.advanceTimersByTimeAsync(5000);
		await sync;
		const blocks = h.session.messages
			.filter((m) => m.role === "custom" && m.customType === "ipython_state")
			.map(getMessageText);
		if (mode === "stopped" || mode === "stops during read") expect(blocks).toEqual([]);
		else {
			expect(blocks).toHaveLength(1);
			const [text] = blocks;
			expect(text).toMatch(/dir\(\).*ipython/);
			expect(text.length).toBeLessThanOrEqual(3000);
			expect(text).not.toContain("maps kernel names");
			if (mode === "empty") expect(text).toContain("You have not defined any names yet.");
			if (mode === "listing timeout") {
				expect(text).toMatch(/name listing is unavailable/i);
				expect(text).toContain("removed_input");
				expect(text).not.toMatch(/survivor|names are defined|scratch_index/);
			}
			if (mode === "ignored index")
				expect(text).toContain("scratch_index was ignored: it must be a plain dict of str to str.");
			if (mode === "index failure") {
				expect(text).toContain("1 names are defined.");
				expect(text).toMatch(/scratch_index is unavailable/);
			}
			if (mode === "over budget") {
				expect(text.match(/and 1 more/g)).toHaveLength(2);
				expect(text).not.toMatch(/tooBig|purpose/);
			}
		}
	});

	it("peterkc/prime-agent#288: shares a 5 s deadline and keeps the completed name listing", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const names = createDeferred<string[]>();
		const index = createDeferred<null>();
		const indexStarted = createDeferred<AbortSignal | undefined>();
		vi.spyOn(IpythonKernelProvisioner.prototype, "hasRunningKernel", "get").mockReturnValue(true);
		vi.spyOn(IpythonKernelProvisioner.prototype, "pruneOversizedVariables").mockResolvedValue([]);
		const list = vi.spyOn(IpythonKernelProvisioner.prototype, "listNamespaceNames").mockReturnValue(names.promise);
		vi.spyOn(IpythonKernelProvisioner.prototype, "readScratchIndex").mockImplementation((signal) => {
			indexStarted.resolve(signal);
			return index.promise;
		});
		vi.useFakeTimers();
		const sync = (
			h.session as unknown as { _syncKernelStateAfterCompaction(): Promise<void> }
		)._syncKernelStateAfterCompaction();
		try {
			await vi.advanceTimersByTimeAsync(4000);
			expect(list).toHaveBeenCalled();
			names.resolve(["rows"]);
			const signal = await indexStarted.promise;
			await vi.advanceTimersByTimeAsync(1000);
			expect(signal?.aborted).toBe(true);
			const notice = h.session.messages.map(getMessageText).find((text) => text.startsWith("[python-state]"));
			expect(notice).toContain("1 names are defined.");
			expect(notice).toContain("The scratch_index is unavailable.");
		} finally {
			names.resolve([]);
			index.resolve(null);
			await sync;
			vi.useRealTimers();
		}
	});

	it("pi-rm4rb.1: filters only the kept tail, preserves request prefixes and rebuilds the same request", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const fixedPrompt: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: "fixed prompt" }));
		};
		let firstKept = "";
		const h = await createHarness({
			persistSession: true,
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				fixedPrompt,
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "fixed summary",
							firstKeptEntryId: firstKept,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(h);
		h.setResponses([fauxAssistantMessage("seed reply")]);
		await h.session.prompt("seed");
		const requests: Context[] = [];
		const capture = (context: Context) => {
			requests.push(JSON.parse(JSON.stringify(context)));
			return fauxAssistantMessage("reply");
		};
		const addBlock = async (type: string, marker: string) => {
			await h.session.sendCustomMessage({ customType: type, content: `marker:${marker}`, display: false });
			return h.sessionManager.getLeafId()!;
		};
		const markers = (context: Context) =>
			context.messages.map(getMessageText).filter((text) => text.startsWith("marker:"));
		firstKept = await addBlock("ipython_state", "live1");
		await addBlock("goal_context", "goal1");
		await addBlock("prime-beads-context/v1", "beads1");
		await h.session.sendCustomMessage(
			{ customType: "ipython_state_restored", content: "marker:restored", display: true },
			{ deliverAs: "nextTurn" },
		);
		h.setResponses([fauxAssistantMessage("resumed")]);
		await h.session.prompt("marker:primary");
		await addBlock("goal_context", "goal2");
		await addBlock("ipython_state", "live2");
		await addBlock("prime-beads-context/v1", "beads2");
		h.setResponses([capture]);
		await h.session.prompt("before compaction");
		const before = requests.pop()!;
		expect(markers(before)).toEqual([
			"marker:live1",
			"marker:beads1",
			"marker:restored",
			"marker:primary",
			"marker:live2",
			"marker:beads2",
		]);
		expect(before.messages.map(getMessageText).filter((text) => text === "[earlier goal turn]")).toHaveLength(2);
		await h.session.compact();
		const post = await addBlock("prime-beads-context/v1", "post");
		h.setResponses([capture, capture, capture]);
		await h.session.prompt("first");
		await h.session.prompt("second");
		// Replay the same next input on a cold copy of this exact request boundary.
		const file = join(h.tempDir, "replay.jsonl");
		fs.copyFileSync(h.sessionManager.getSessionFile()!, file);
		await h.session.prompt("third");
		const reopened = await createHarness({ existingSessionFile: file, extensionFactories: [fixedPrompt] });
		harnesses.push(reopened);
		reopened.setResponses([capture]);
		await reopened.session.prompt("third");
		expect(requests).toHaveLength(4);
		for (const request of requests) {
			const view = request.messages.map(getMessageText);
			expect(view.slice(1, 12)).toEqual([
				"[python-state: superseded]",
				"[earlier goal turn]",
				"[beads-context: superseded]",
				"marker:primary",
				"resumed",
				"[earlier goal turn]",
				"[python-state: superseded]",
				"marker:beads2",
				"before compaction",
				"reply",
				"marker:post",
			]);
			expect(
				request.messages.some((m, i) => m.role === "assistant" && request.messages[i - 1]?.role === "assistant"),
			).toBe(false);
		}
		const retainedStubs = h.session.messages.filter(
			(m) => m.role === "custom" && m.customType === "compaction_state_placeholder",
		);
		expect(retainedStubs).toHaveLength(4);
		expect(retainedStubs.every((m) => m.role === "custom" && !m.display)).toBe(true);
		expect(
			h.sessionManager
				.getEntries()
				.some((e) => e.type === "custom_message" && e.customType === "compaction_state_placeholder"),
		).toBe(false);
		for (let i = 1; i < 3; i++)
			expect(requests[i].messages.slice(0, requests[i - 1].messages.length)).toEqual(requests[i - 1].messages);
		expect(requests[3]).toEqual(requests[2]);
		firstKept = post;
		await addBlock("ipython_state", "laterLive");
		await addBlock("prime-beads-context/v1", "laterBeads");
		await h.session.compact();
		expect(h.session.messages.map(getMessageText).filter((text) => text.startsWith("marker:"))).toEqual([
			"marker:laterBeads",
		]);
	});

	it.each(["goal", "python"])("pi-rm4rb.1: %s stub separates two assistant replies", async (kind) => {
		let kept = "";
		const h = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (e) => ({
						compaction: { summary: "fixed", firstKeptEntryId: kept, tokensBefore: e.preparation.tokensBefore },
					}));
				},
			],
		});
		harnesses.push(h);
		h.setResponses([fauxAssistantMessage("seed"), fauxAssistantMessage("A"), fauxAssistantMessage("B")]);
		await h.session.prompt("old");
		await h.session.prompt("keep");
		kept = h.sessionManager.getLeafId()!;
		if (kind === "goal")
			await h.session.sendCustomMessage({ customType: "goal_context", content: "goal one", display: false });
		else {
			vi.spyOn(IpythonKernelProvisioner.prototype, "hasRunningKernel", "get").mockReturnValue(true);
			vi.spyOn(IpythonKernelProvisioner.prototype, "pruneOversizedVariables").mockResolvedValue([]);
			vi.spyOn(IpythonKernelProvisioner.prototype, "listNamespaceNames").mockResolvedValue([]);
			vi.spyOn(IpythonKernelProvisioner.prototype, "readScratchIndex").mockResolvedValue({
				status: "absent",
				entries: [],
				total: 0,
			});
			await h.session.compact();
		}
		await h.session.agent.continue();
		await h.session.waitForIdle();
		if (kind === "goal")
			await h.session.sendCustomMessage({ customType: "goal_context", content: "goal two", display: false });
		await h.session.compact();
		let messages: Context["messages"] = [];
		h.setResponses([
			(context) => {
				messages = context.messages;
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("inspect");
		expect(messages.slice(1, 5).map((m) => [m.role, getMessageText(m).split("\n")[0]])).toEqual([
			["assistant", "A"],
			["user", kind === "goal" ? "[earlier goal turn]" : "[python-state: superseded]"],
			["assistant", "B"],
			["user", kind === "goal" ? "[earlier goal turn]" : "[python-state]"],
		]);
		expect(messages.some((m, i) => m.role === "assistant" && messages[i - 1]?.role === "assistant")).toBe(false);
	});
	it("manually compacts using an extension-provided summary", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction("summary from extension")],
		});
		harnesses.push(harness);

		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const result = await harness.session.compact();

		expect(result.summary).toBe("summary from extension");
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(harness.session.messages[0]?.role).toBe("compactionSummary");
	});

	it("hands session_before_compact a branch snapshot that later appends do not change", async () => {
		let capturedBranchEntries: SessionEntry[] | undefined;
		let capturedLength = -1;
		let appendedEntryId: string | undefined;
		let harness: Harness;
		harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						// getBranch() serves the live leaf-branch cache, so the event must
						// carry a snapshot: an append while this handler is awaited must
						// not show up in the branch the extension received.
						capturedBranchEntries = event.branchEntries;
						capturedLength = event.branchEntries.length;
						appendedEntryId = harness.sessionManager.appendCustomMessageEntry(
							"branch_snapshot_probe",
							"appended during compaction",
							false,
						);
						return {
							compaction: {
								summary: "summary from extension",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: { source: "extension" },
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("one");
		await harness.session.prompt("two");
		await harness.session.compact();

		expect(appendedEntryId).toBeDefined();
		// The snapshot never grew in place when the append landed...
		expect(capturedBranchEntries).toHaveLength(capturedLength);
		expect(capturedBranchEntries?.map((entry) => entry.id)).not.toContain(appendedEntryId);
		// ...while the live branch did grow: the probe entry and the compaction are on it.
		const liveBranch = harness.sessionManager.getBranch();
		expect(liveBranch).not.toBe(capturedBranchEntries);
		expect(liveBranch.map((entry) => entry.id)).toContain(appendedEntryId);
		expect(liveBranch.length).toBeGreaterThan(capturedBranchEntries!.length);
	});

	it("compacts through the model summarizer, persists metadata, emits events, and remains usable", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			persistSession: true,
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("one response"),
			fauxAssistantMessage("two response"),
			fauxAssistantMessage("model-generated summary"),
			fauxAssistantMessage("model-generated turn summary"),
			fauxAssistantMessage("still usable"),
		]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const usageBeforeCompaction = harness.session.getOwnUsageSummary();

		const result = await harness.session.compact();
		const entry = harness.sessionManager.getEntries().find((candidate) => candidate.type === "compaction");

		expect(result.tokensBefore).toBeGreaterThan(0);
		expect(result.firstKeptEntryId).toBeTruthy();
		expect(entry).toMatchObject({
			type: "compaction",
			summary: expect.stringContaining("model-generated summary"),
			firstKeptEntryId: result.firstKeptEntryId,
			tokensBefore: result.tokensBefore,
			fromHook: false,
		});
		const compactionUsage = (entry as { usage: Usage }).usage;
		expect(compactionUsage.input).toBeGreaterThan(0);
		expect(compactionUsage.output).toBeGreaterThan(0);
		// Own spend grows by exactly what the compaction entry recorded.
		const ownUsage = harness.session.getOwnUsageSummary();
		expect((ownUsage?.inputTokens ?? 0) - (usageBeforeCompaction?.inputTokens ?? 0)).toBe(
			compactionUsage.input + compactionUsage.cacheRead + compactionUsage.cacheWrite,
		);
		expect((ownUsage?.outputTokens ?? 0) - (usageBeforeCompaction?.outputTokens ?? 0)).toBe(compactionUsage.output);
		expect((ownUsage?.cost ?? 0) - (usageBeforeCompaction?.cost ?? 0)).toBeCloseTo(compactionUsage.cost.total);
		expect(harness.session.messages[0]).toMatchObject({
			role: "compactionSummary",
			summary: expect.stringContaining("model-generated summary"),
		});
		expect(harness.eventsOfType("compaction_start")).toEqual([expect.objectContaining({ reason: "manual" })]);
		expect(harness.eventsOfType("compaction_end")).toEqual([
			expect.objectContaining({
				reason: "manual",
				result: expect.objectContaining({ tokensBefore: result.tokensBefore }),
				aborted: false,
				willRetry: false,
			}),
		]);

		await harness.session.prompt("after compaction");
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant" });
	});

	it("prepends the harness digest to the compaction head message on initial and update-merge compactions", async () => {
		// Hermetic global store: the ambient developer harness would crowd the
		// ranked digest window and hide the local fixture entry.
		const previousAgentDir = process.env.PRIME_AGENT_CODING_AGENT_DIR;
		const agentDir = join(tmpdir(), `pi-compaction-digest-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(agentDir, { recursive: true });
		tempDirs.push(agentDir);
		process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
		onTestFinished(() => {
			if (previousAgentDir === undefined) delete process.env.PRIME_AGENT_CODING_AGENT_DIR;
			else process.env.PRIME_AGENT_CODING_AGENT_DIR = previousAgentDir;
		});
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			persistSession: true,
		});
		harnesses.push(harness);
		vi.stubEnv(ENV_AGENT_DIR, harness.tempDir);
		const summarizerInputs: string[] = [];
		harness.setResponses([
			fauxAssistantMessage("one response"),
			fauxAssistantMessage("two response"),
			(context) => {
				summarizerInputs.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage("first summary");
			},
			(context) => {
				summarizerInputs.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage("first turn summary");
			},
		]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");

		// Written after construction: the compaction digest must be a fresh disk read.
		const localDir = getLocalHarnessStateDir(harness.sessionManager.getSessionArtifactDir());
		expect(localDir).toBeDefined();
		const state = loadHarnessState(localDir, "local");
		state.entries.memory.compaction_test_memory = {
			id: "compaction_test_memory",
			kind: "memory",
			title: "Compaction test memory",
			content: "Written before compaction.",
			path: "general",
			scope: "local",
			reference: {},
			arguments: {},
			metadata: {},
			source: "refine",
			created_at: "2026-09-07T00:00:00.000Z",
			updated_at: "2026-09-07T00:00:00.000Z",
			version: 1,
		};
		saveHarnessState(localDir!, state);

		await harness.session.compact();

		const head = harness.session.messages[0];
		const digest = (head as { harnessDigest?: string }).harnessDigest;
		expect(digest).toContain("[local:compaction_test_memory] Compaction test memory");
		// Mechanical attachment: the digest never flows through the summarizer.
		expect(summarizerInputs.length).toBeGreaterThan(0);
		for (const input of summarizerInputs) {
			expect(input).not.toContain("# Continual Harness State");
		}
		expect((head as { summary: string }).summary).not.toContain("# Continual Harness State");
		// Memories-first rendering in LLM context: digest preamble before the summary wrapper.
		const text = getMessageText(convertToLlm([head!])[0]);
		expect(text.indexOf("[harness-digest]")).toBe(0);
		expect(text.indexOf("# Continual Harness State")).toBeLessThan(text.indexOf("[compaction-summary]"));

		// Update-merge path: the second compaction head carries the digest too.
		harness.setResponses([
			fauxAssistantMessage("three response"),
			fauxAssistantMessage("merged summary"),
			fauxAssistantMessage("merged turn summary"),
		]);
		await harness.session.prompt("three");
		await harness.session.compact();
		expect((harness.session.messages[0] as { harnessDigest?: string }).harnessDigest).toContain(
			"[local:compaction_test_memory] Compaction test memory",
		);
	});

	it.each([
		{
			name: "manual",
			run: (harness: Harness) => harness.session.compact(undefined, { skipAbort: true }),
		},
		{
			name: "auto",
			run: (harness: Harness) => internalsOf(harness)._runAutoCompaction("threshold", false),
		},
	])("waits for active $name compaction before continuing", async ({ run }) => {
		const compactionStarted = createDeferred();
		const compactionRelease = createDeferred();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionStarted.resolve();
						await compactionRelease.promise;
						return {
							compaction: {
								summary: "summary from extension",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: { source: "extension" },
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		const pause = harness.session.acquireQueuedWorkPause();
		const continueAgent = vi.spyOn(harness.session.agent, "continue").mockResolvedValue();
		internalsOf(harness)._schedulePostCompactionContinue();

		const compaction = run(harness);
		await compactionStarted.promise;
		pause.release();
		await new Promise<void>(setImmediate);
		expect(continueAgent).not.toHaveBeenCalled();

		compactionRelease.resolve();
		await compaction;
		await harness.session.waitForHeadlessIdle();
		expect(continueAgent).toHaveBeenCalledTimes(1);
	});

	it.each([
		{
			name: "no model is selected",
			options: {} as HarnessOptions,
			prepare: (harness: Harness) => {
				harness.session.agent.state.model = undefined as unknown as Model<any>;
				return "No model selected";
			},
		},
		{
			name: "auth is not configured",
			options: { withConfiguredAuth: false } as HarnessOptions,
			prepare: (harness: Harness) => `No API key found for ${harness.getModel().provider}.`,
		},
		{
			name: "OAuth auth is stale and the provider requires an auth header",
			options: { withConfiguredAuth: false } as HarnessOptions,
			prepare: (harness: Harness) => {
				const provider = harness.getModel().provider;
				harness.authStorage.set(provider, {
					type: "oauth",
					access: "fixture",
					refresh: "fixture",
					expires: Date.now() + 60_000,
				});
				expect(harness.authStorage.markAuthStale(provider)).toBe(true);
				harness.session.modelRegistry.registerProvider(provider, { authHeader: true });
				return `No API key found for ${provider}.`;
			},
		},
	])("throws when compacting while $name", async ({ options, prepare }) => {
		const harness = await createHarness(options);
		harnesses.push(harness);
		const expected = prepare(harness);

		await expect(harness.session.compact()).rejects.toThrow(expected);
	});

	it("cancels in-progress manual compaction when abortCompaction is called", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						return await new Promise<{ cancel: true }>((resolve) => {
							event.signal.addEventListener("abort", () => resolve({ cancel: true }), { once: true });
						});
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("one");
		await harness.session.prompt("two");

		const compactPromise = harness.session.compact();
		await new Promise((resolve) => setTimeout(resolve, 0));
		harness.session.abortCompaction();

		await expect(compactPromise).rejects.toThrow("Compaction cancelled");
	});

	// Threshold decision matrix: which assistant messages trigger auto-compaction.
	it.each([
		{
			name: "an error message backed by the last successful usage",
			options: {} as HarnessOptions,
			triggers: true,
			setup: (harness: Harness) => {
				const successful = createAssistant(harness, { stopReason: "stop", totalTokens: 190_000 });
				const failed = createAssistant(harness, {
					stopReason: "error",
					errorMessage: "529 overloaded",
					timestamp: Date.now() + 1000,
				});
				harness.session.agent.state.messages = [
					userMessage("hello", Date.now() - 1000),
					successful,
					userMessage("retry", Date.now() + 500),
					failed,
				];
				return failed;
			},
		},
		{
			name: "trailing context beyond the model window",
			options: thresholdOptions as HarnessOptions,
			triggers: true,
			setup: (harness: Harness) => {
				const successful = createAssistant(harness, { stopReason: "stop", totalTokens: 10_000 });
				harness.session.agent.state.messages = [
					userMessage("hello", Date.now() - 1000),
					successful,
					{
						role: "custom",
						customType: "large-context",
						content: [{ type: "text", text: "x".repeat(800_000) }],
						display: false,
						timestamp: Date.now() + 500,
					},
				];
				return successful;
			},
		},
		{
			name: "an error message with no prior usage",
			options: {} as HarnessOptions,
			triggers: false,
			setup: (harness: Harness) => {
				const failed = createAssistant(harness, { stopReason: "error", errorMessage: "529 overloaded" });
				harness.session.agent.state.messages = [userMessage("hello", Date.now() - 1000), failed];
				return failed;
			},
		},
		{
			name: "usage from before the latest compaction boundary",
			options: {} as HarnessOptions,
			triggers: false,
			setup: (harness: Harness) => {
				const stale = createAssistant(harness, {
					stopReason: "stop",
					totalTokens: 610_000,
					timestamp: Date.now() - 10_000,
				});
				harness.sessionManager.appendMessage(userMessage("before compaction", Date.now() - 11_000));
				harness.sessionManager.appendMessage(stale);
				harness.sessionManager.appendCompaction(
					"summary",
					harness.sessionManager.getEntries()[0]!.id,
					stale.usage.totalTokens,
					undefined,
					false,
				);
				harness.sessionManager.appendMessage(userMessage("after compaction", Date.now()));
				return stale;
			},
		},
		{
			name: "usage below the threshold",
			options: thresholdOptions as HarnessOptions,
			triggers: false,
			setup: (harness: Harness) => createAssistant(harness, { stopReason: "stop", totalTokens: 1_000 }),
		},
		{
			name: "compaction disabled in settings",
			options: { settings: { compaction: { enabled: false } } } as HarnessOptions,
			triggers: false,
			setup: (harness: Harness) => createAssistant(harness, { stopReason: "stop", totalTokens: 1_000_000 }),
		},
	])("threshold compaction with $name: $triggers", async ({ options, triggers, setup }) => {
		const harness = await createHarness(options);
		harnesses.push(harness);
		const internals = internalsOf(harness);
		const message = setup(harness);
		const runAutoCompaction = vi.spyOn(internals, "_runAutoCompaction").mockResolvedValue("no-retry");

		await internals._checkCompaction(message, false);

		if (triggers) {
			expect(runAutoCompaction).toHaveBeenCalledWith("threshold", false);
		} else {
			expect(runAutoCompaction).not.toHaveBeenCalled();
		}
	});

	it("stops a tool loop for threshold compaction before the next model call", async () => {
		const harness = await createHarness(thresholdOptions);
		harnesses.push(harness);
		const successful = createAssistant(harness, { stopReason: "toolUse", totalTokens: 10_000 });
		const toolResult = largeToolResult();
		const messages: AgentMessage[] = [userMessage("hello", Date.now() - 1000), successful, toolResult];
		harness.session.agent.state.messages = messages;

		const shouldStop = await internalsOf(harness)._shouldStopAfterTurn({
			message: successful,
			toolResults: [toolResult],
			context: { systemPrompt: harness.session.systemPrompt, messages, tools: [] },
			newMessages: [successful, toolResult],
		});

		expect(shouldStop).toBe(true);
	});

	it.each([
		{ name: "post-turn", queueAutonomousContinuation: true, continuationsUsed: 1 },
		{ name: "pre-prompt", queueAutonomousContinuation: false, continuationsUsed: 0 },
	])(
		"queues $continuationsUsed autonomous gate continuation(s) for $name threshold compaction",
		async ({ queueAutonomousContinuation, continuationsUsed }) => {
			const harness = await createHarness({
				...thresholdOptions,
				autonomous: autonomousGateConfig,
				settings: { compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 } },
			});
			harnesses.push(harness);
			const internals = internalsOf(harness);
			const successful = createAssistant(harness, { stopReason: "stop", totalTokens: 10_000 });
			harness.session.agent.state.messages = [
				userMessage("hello", Date.now() - 1000),
				successful,
				largeToolResult(),
			];
			const runCompaction = vi.spyOn(internals, "_runAutoCompaction").mockResolvedValue("no-retry");
			const followUpSpy = vi.spyOn(harness.session.agent, "followUp");

			await internals._checkCompaction(successful, false, queueAutonomousContinuation);

			expect(runCompaction).toHaveBeenCalledWith("threshold", false);
			// The continuation is held for the post-compaction runner, never queued on the agent.
			expect(followUpSpy).not.toHaveBeenCalled();
			expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(continuationsUsed);
			if (continuationsUsed > 0) {
				expect(harness.session.getFollowUpMessages()[0] ?? "").toContain(
					"Autonomous quality gate failed (attempt 1/5)",
				);
			}
		},
	);

	it("queues a failing autonomous gate continuation before threshold compaction stops a tool loop", async () => {
		vi.useFakeTimers();
		const harness = await createHarness({
			...thresholdOptions,
			autonomous: autonomousGateConfig,
			settings: { compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction()],
		});
		harnesses.push(harness);
		const internals = internalsOf(harness);
		const successful = createAssistant(harness, { stopReason: "toolUse", totalTokens: 10_000 });
		const toolResult = largeToolResult();
		const oldUser = userMessage("old", Date.now() - 3000);
		const oldAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 100,
			timestamp: Date.now() - 2000,
		});
		const currentUser = userMessage("hello", Date.now() - 1000);
		const messages: AgentMessage[] = [currentUser, successful, toolResult];
		for (const message of [oldUser, oldAssistant, currentUser, successful]) {
			harness.sessionManager.appendMessage(message);
		}
		harness.session.agent.state.messages = [oldUser, oldAssistant, ...messages];

		const continueSpy = vi.spyOn(harness.session.agent, "continue").mockResolvedValue();

		const shouldStop = await internals._shouldStopAfterTurn({
			message: successful,
			toolResults: [toolResult],
			context: { systemPrompt: harness.session.systemPrompt, messages, tools: [] },
			newMessages: [successful, toolResult],
		});

		expect(shouldStop).toBe(true);
		expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(1);
		expect(harness.session.getFollowUpMessages()[0] ?? "").toContain("gate failed");

		// The compaction consumes the queued continuation instead of resuming the loop.
		await internals._runAutoCompaction("threshold", false);
		await vi.advanceTimersByTimeAsync(100);

		expect(continueSpy).not.toHaveBeenCalled();
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		expect(harness.session.getFollowUpMessages()).toEqual([]);
	});

	it("waits for threshold-compaction autonomous continuations before finishing prompt", async () => {
		vi.useFakeTimers();
		const harness = await createHarness({
			...thresholdOptions,
			autonomous: { ...autonomousGateConfig, maxContinuations: 1 },
			settings: { compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			{ ...fauxAssistantMessage("done"), usage: createUsage(10_000) },
			fauxAssistantMessage("retry"),
		]);
		const promptPromise = harness.session.prompt("make the change");

		await vi.waitFor(() => expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(1));
		await vi.advanceTimersByTimeAsync(100);
		await promptPromise;

		expect(harness.session.getAutonomousStatus()).toMatchObject({ continuationsUsed: 1, turnsUsed: 2 });
	});

	it("starts no compaction after a stop while the quality gates run at the end of a run (peterkc/prime-agent#824)", async () => {
		const harness = await createHarness({
			autonomous: { ...autonomousGateConfig, gates: { commands: [`${process.execPath} -e ""`], maxRetries: 5 } },
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction()],
		});
		harnesses.push(harness);
		const internals = harness.session as unknown as {
			_queueAutonomousContinuationForThresholdCompaction(message: AssistantMessage): Promise<unknown>;
		};
		const queue = internals._queueAutonomousContinuationForThresholdCompaction.bind(harness.session);
		// The first check runs before the run ends, the second one after it.
		const queued = vi
			.spyOn(internals, "_queueAutonomousContinuationForThresholdCompaction")
			.mockImplementationOnce(queue)
			.mockImplementationOnce(async (message) => {
				await harness.session.agent.waitForIdle();
				const result = queue(message);
				harness.session.requestAbort({ userStop: true });
				return result;
			});
		harness.setResponses([fauxAssistantMessage(`done ${"x".repeat(9_000)}`), fauxAssistantMessage("not requested")]);

		await harness.session.prompt("make the change");
		await harness.session.waitForIdle();

		expect(queued).toHaveBeenCalledTimes(2);
		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("withdraws the queued autonomous continuation after a stop at the end of a run (peterkc/prime-agent#824)", async () => {
		let stop = async () => {};
		const harness = await createHarness({
			autonomous: autonomousGateConfig,
			persistSession: true,
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction(), (pi) => void pi.on("agent_end", () => stop())],
		});
		harnesses.push(harness);
		const { session } = harness;
		let queued = 0;
		stop = async () => {
			stop = async () => {};
			await session.agent.waitForIdle();
			queued = session.unfinishedActionCount;
			session.requestAbort({ userStop: true });
		};
		harness.setResponses([fauxAssistantMessage(`done ${"x".repeat(9_000)}`), fauxAssistantMessage("not requested")]);

		await session.prompt("make the change");
		await session.waitForIdle();

		expect(queued).toBeGreaterThan(0);
		expect(session.unfinishedActionCount).toBe(0);
		expect(session.getAutonomousStatus().continuationsUsed).toBe(0);
		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it.each([true, false])(
		"withdraws the queued goal continuation after a stop at the end of a run, with userStop %s (peterkc/prime-agent#824)",
		async (userStop) => {
			let stop = async () => {};
			const harness = await createHarness({
				persistSession: true,
				models: [{ id: "faux-1", contextWindow: 10_000 }],
				settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
				extensionFactories: [extensionCompaction(), (pi) => void pi.on("agent_end", () => stop())],
			});
			harnesses.push(harness);
			const { session } = harness;
			const queued: string[] = [];
			harness.setResponses([
				goalDraftResponse(),
				() => {
					stop = async () => {
						stop = async () => {};
						await session.agent.waitForIdle();
						queued.push(...session.getFollowUpMessages());
						session.requestAbort({ userStop });
					};
					return fauxAssistantMessage(`The work is incomplete. ${"x".repeat(9_000)}`);
				},
				fauxAssistantMessage("not requested"),
			]);

			await confirmCompactionGoal(harness, "finish the task", 4);
			await session.waitForHeadlessIdle();

			expect(queued).toEqual([expect.stringContaining("finish the task")]);
			expect(session.unfinishedActionCount).toBe(0);
			expect(session.goalState.status).toBe(userStop ? "paused" : "active");
			expect(harness.eventsOfType("compaction_start")).toEqual([]);
			expect(harness.faux.state.callCount).toBe(2);
		},
	);

	it.each(["abortCompaction", "a user stop", "a stop by another caller"])(
		"withdraws the goal continuation when a compaction fails after %s (peterkc/prime-agent#824)",
		async (stop) => {
			const harness = await createHarness({
				persistSession: true,
				models: [{ id: "faux-1", contextWindow: 10_000 }],
				settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
				extensionFactories: [extensionCompaction()],
			});
			harnesses.push(harness);
			const { session } = harness;
			const queued: string[] = [];
			const unsubscribe = session.subscribe((event) => {
				if (event.type !== "compaction_start") return;
				unsubscribe();
				queued.push(...session.getFollowUpMessages());
				vi.spyOn(session.modelRegistry, "getApiKeyAndHeaders").mockResolvedValueOnce({
					ok: false,
					error: "no key",
				});
				if (stop === "abortCompaction") session.abortCompaction();
				else session.requestAbort({ userStop: stop === "a user stop" });
			});
			harness.setResponses([
				goalDraftResponse(),
				fauxAssistantMessage(`The work is incomplete. ${"x".repeat(9_000)}`),
				fauxAssistantMessage("not requested"),
			]);

			await confirmCompactionGoal(harness, "finish the task", 4);
			await session.waitForHeadlessIdle();

			expect(queued).toEqual([expect.stringContaining("finish the task")]);
			expect(harness.eventsOfType("compaction_end")).toMatchObject([{ reason: "threshold", result: undefined }]);
			expect(session.unfinishedActionCount).toBe(0);
			expect(session.goalState.status).toBe(stop === "a user stop" ? "paused" : "active");
			expect(harness.faux.state.callCount).toBe(2);
		},
	);

	it("leaves the review of a compaction that was stopped after it was saved to the next turn (peterkc/prime-agent#824)", async () => {
		let stop = () => {};
		const reviewed = createDeferred();
		const reviewer = vi.fn(async () => {
			reviewed.resolve();
			return { shouldRefine: false, rationale: "nothing to keep" };
		});
		const harness = await createHarness({
			persistSession: true,
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 },
				autoRefine: { enabled: true, compact: true, turnInterval: 100, cooldownMs: 0 },
			},
			autoRefineReviewer: reviewer,
			extensionFactories: [extensionCompaction(), (pi) => void pi.on("session_compact", () => stop())],
		});
		harnesses.push(harness);
		const internals = harness.session as unknown as {
			_scheduleAutoRefine(reason: string): void;
			_agentEventQueue: Promise<void>;
		};
		const schedule = vi.spyOn(internals, "_scheduleAutoRefine");
		const scheduled = () => schedule.mock.calls.map(([reason]) => reason);
		stop = () => harness.session.requestAbort({ userStop: true });
		harness.setResponses([fauxAssistantMessage(`done ${"x".repeat(9_000)}`), fauxAssistantMessage("next")]);

		await harness.session.prompt("make the change");
		await internals._agentEventQueue;
		expect(harness.eventsOfType("compaction_end")).toMatchObject([{ aborted: false }]);
		expect(scheduled()).toEqual(["turn_interval"]);

		await harness.session.prompt("go on", { liftUserStop: true });
		await internals._agentEventQueue;
		expect(scheduled()).toEqual(["turn_interval", "compact"]);
		await reviewed.promise;
		expect(reviewer).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ reason: "compact" }),
			expect.anything(),
		);
	});

	it("drops the autonomous continuation of a threshold compaction that was stopped after it was saved (peterkc/prime-agent#824)", async () => {
		let stop = () => {};
		const harness = await createHarness({
			autonomous: { ...autonomousGateConfig, maxContinuations: 1 },
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction(), (pi) => void pi.on("session_compact", () => stop())],
		});
		harnesses.push(harness);
		const queued: number[] = [];
		stop = () => {
			queued.push(harness.session.getAutonomousStatus().continuationsUsed);
			harness.session.abortCompaction();
		};
		harness.setResponses([fauxAssistantMessage(`done ${"x".repeat(9_000)}`), fauxAssistantMessage("not requested")]);

		await harness.session.prompt("make the change");
		await harness.session.waitForIdle();

		expect(queued).toEqual([1]);
		expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(0);
		expect(harness.session.getFollowUpMessages()).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("does not retry overflow recovery more than once", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const internals = internalsOf(harness);
		const overflowMessage = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
		});
		const runAutoCompactionSpy = vi.spyOn(internals, "_runAutoCompaction").mockResolvedValue("no-retry");
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await internals._checkCompaction(overflowMessage);
		await internals._checkCompaction({ ...overflowMessage, timestamp: Date.now() + 1 });
		await internals._checkCompaction({ ...overflowMessage, timestamp: Date.now() + 2 });

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(1);
		const message =
			"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.";
		expect(compactionErrors).toContain(message);
		// The failure is disclosed exactly once as a durable custom message.
		expect(
			harness.session.messages.filter(
				(entry) =>
					entry.role === "custom" && entry.customType === "compaction_outcome" && entry.content === message,
			),
		).toHaveLength(1);
		expect(harness.session.messages.at(-1)).toMatchObject({
			role: "custom",
			customType: "compaction_outcome",
			details: { reason: "overflow", outcome: "failed" },
		});
	});

	it("emits a warning and persists the outcome outside model context when auto-compaction has nothing to summarize", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await harness.session.prompt("one");

		const endEvents: Array<{ errorMessage?: string; errorSeverity?: string }> = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end") {
				expect(harness.session.messages.at(-1)).toMatchObject({ customType: "compaction_outcome" });
				endEvents.push({ errorMessage: event.errorMessage, errorSeverity: event.errorSeverity });
			}
		});

		await internalsOf(harness)._runAutoCompaction("threshold", false);

		expect(endEvents).toHaveLength(1);
		expect(endEvents[0].errorSeverity).toBe("warning");
		// The unsuccessful outcome is a durable custom message that stays out of model context.
		const outcome = harness.session.messages.at(-1);
		expect(outcome).toMatchObject({
			role: "custom",
			customType: "compaction_outcome",
			content: endEvents[0].errorMessage,
			display: true,
			details: { reason: "threshold", outcome: "skipped" },
		});
		expect(harness.session.agent.convertToLlm([outcome!])).toEqual([]);
	});

	it("rolls back failed outcome persistence without breaking the persisted branch", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("persisted response")]);
		await harness.session.prompt("persist this turn");

		const internals = internalsOf(harness);
		const sessionFile = harness.sessionManager.getSessionFile()!;
		const persistedLeafId = harness.sessionManager.getLeafId();
		const persistedEntries = harness.sessionManager.getEntries();
		vi.spyOn(harness.sessionManager, "_persist").mockImplementationOnce(() => {
			appendFileSync(sessionFile, '{"type":"custom_message"');
			throw new Error("disk full");
		});

		expect(() =>
			internals._persistCompactionOutcome("requested", "failed", "Requested compaction failed"),
		).not.toThrow();
		// The live outcome message discloses that it was not saved.
		expect(harness.session.messages.at(-1)).toMatchObject({
			role: "custom",
			customType: "compaction_outcome",
			details: { reason: "requested", outcome: "failed" },
		});
		// In-memory state is fully rolled back: no outcome entry, same leaf and entries.
		expect(harness.sessionManager.getLeafId()).toBe(persistedLeafId);
		expect(harness.sessionManager.getEntries()).toEqual(persistedEntries);

		// The next append attaches to the persisted leaf and rewrites a coherent file.
		const nextId = harness.sessionManager.appendCustomEntry("after_failed_outcome");
		const reloaded = SessionManager.open(sessionFile);
		expect(reloaded.getEntry(nextId)?.parentId).toBe(persistedLeafId);
		expect(reloaded.getBranch().map((entry) => entry.id)).toEqual(
			harness.sessionManager.getBranch().map((entry) => entry.id),
		);
		expect(reloaded.getEntries()).not.toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: "compaction_outcome" }),
		);
		// The unpersisted disclosure survives context rebuilds and stays ordered
		// before later turns (e.g. thinking toggle rebuilds).
		await new Promise((resolve) => setTimeout(resolve, 5));
		harness.setResponses([fauxAssistantMessage("later response")]);
		await harness.session.prompt("later turn");
		const rebuilt = harness.session.buildSessionContext().messages;
		const outcomeIndex = rebuilt.findIndex(
			(message) => message.role === "custom" && message.customType === "compaction_outcome",
		);
		const laterTurnIndex = rebuilt.findIndex(
			(message) => message.role === "user" && getMessageText(message).includes("later turn"),
		);
		expect(outcomeIndex).toBeGreaterThanOrEqual(0);
		expect(laterTurnIndex).toBeGreaterThan(outcomeIndex);
	});

	it("keeps an unpersisted outcome in agent state after a successful compaction", async () => {
		const harness = await createHarness({
			persistSession: true,
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction("post-failure summary")],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one response"), fauxAssistantMessage("two response")]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");

		vi.spyOn(harness.sessionManager, "_persist").mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		internalsOf(harness)._persistCompactionOutcome("requested", "failed", "Requested compaction failed");

		// Compaction reloads agent.state.messages from the session file; the
		// memory-only disclosure must survive.
		await harness.session.compact();

		expect(harness.session.messages).toContainEqual(
			expect.objectContaining({ role: "custom", customType: "compaction_outcome" }),
		);
	});

	// Regression (BUG A): a compaction that stopped a tool loop but produced nothing
	// must still resume the interrupted loop.
	it.each([
		{ reason: "threshold" as const, fromThresholdStop: true },
		{ reason: "requested" as const, fromThresholdStop: false },
	])(
		"resumes the interrupted tool loop when a $reason compaction is skipped",
		async ({ reason, fromThresholdStop }) => {
			vi.useFakeTimers();
			const harness = await createHarness(thresholdOptions);
			harnesses.push(harness);
			const internals = internalsOf(harness);
			const context = midToolLoopContext(harness);

			if (fromThresholdStop) {
				// toolResult-last stops the loop for compaction AND marks it for resume.
				expect(await internals._shouldStopAfterTurn(context)).toBe(true);
				expect(internals._continueAfterThresholdCompaction).toBe(true);
			} else {
				internals._continueAfterThresholdCompaction = true;
			}
			const continueSpy = vi.spyOn(harness.session.agent, "continue").mockResolvedValue();

			// The in-memory session has no persisted entries, so the compaction is skipped.
			await internals._runAutoCompaction(reason, false);
			await vi.advanceTimersByTimeAsync(500);

			expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
			expect(continueSpy).toHaveBeenCalledTimes(1);
		},
	);

	it("e2e: a tool loop interrupted by a skipped threshold compaction resumes", async () => {
		const harness = await createHarness({
			tools: [bigTool],
			// Huge keepRecentTokens: preparation finds nothing to summarize and skips.
			settings: { compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 1_000_000 } },
			models: [{ id: "faux-1", contextWindow: 6_000 }],
			persistSession: true,
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("final answer after the tool call"),
		]);

		await harness.session.prompt("run the tool then summarize");
		await harness.session.waitForHeadlessIdle();
		expect(harness.getPendingResponseCount()).toBe(0);

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toContain("threshold");
		expect(harness.eventsOfType("compaction_end")[0]?.errorMessage).toContain("skipped");
	});

	it.each([
		["fails", { ok: false as const, error: "no key" }, 1],
		["is skipped", undefined, 1_000_000],
	])(
		"does not go on with a tool loop that was stopped before its compaction %s (peterkc/prime-agent#824)",
		async (_name, result, keepRecentTokens) => {
			const harness = await createHarness({
				tools: [bigTool],
				settings: { compaction: { enabled: true, reserveTokens: 500, keepRecentTokens } },
				models: [{ id: "faux-1", contextWindow: 6_000 }],
				persistSession: true,
			});
			harnesses.push(harness);
			const { session } = harness;
			const registry = session.modelRegistry;
			const lookUp = registry.getApiKeyAndHeaders.bind(registry);
			const unsubscribe = session.subscribe((event) => {
				if (event.type !== "compaction_start") return;
				unsubscribe();
				vi.spyOn(registry, "getApiKeyAndHeaders").mockImplementationOnce(async (model) => {
					session.requestAbort({ userStop: true });
					return result ?? lookUp(model);
				});
			});
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("not requested"),
			]);

			await session.prompt("run the tool then summarize");
			await session.waitForHeadlessIdle();
			expect(harness.eventsOfType("compaction_end")).toMatchObject([{ reason: "threshold", result: undefined }]);
			expect(harness.faux.state.callCount).toBe(1);
		},
	);

	it("e2e: headless idle includes a successful post-compaction continuation", async () => {
		const harness = await createHarness({
			tools: [bigTool],
			settings: { compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 1 } },
			models: [{ id: "faux-1", contextWindow: 6_000 }],
			persistSession: true,
			extensionFactories: [extensionCompaction()],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("final answer after successful compaction"),
		]);

		await harness.session.prompt("run the tool then summarize");
		await harness.session.waitForHeadlessIdle();

		expect(harness.eventsOfType("compaction_end").find((event) => event.result)?.result).toBeDefined();
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	async function compactionLivelockFixture(
		reserveTokens = 450,
		autonomous?: HarnessOptions["autonomous"],
		extraTools: HarnessOptions["tools"] = [],
	) {
		vi.useFakeTimers({ toFake: ["Date"] });
		const files = ["a.txt", "b.txt", "c.txt"];
		let directory: string;
		const reads: string[] = [];
		const writes: string[] = [];
		const harness = await createHarness({
			tools: [
				{
					name: "read",
					label: "read",
					description: "Read a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async (_id, input) => {
						const { path } = input as { path: string };
						const text = readFileSync(join(directory, path), "utf8");
						reads.push(path);
						return { content: [{ type: "text", text }], details: {} };
					},
				},
				{
					name: "write",
					label: "write",
					description: "Write the result file",
					parameters: Type.Object({ path: Type.String(), text: Type.String() }),
					execute: async (_id, input) => {
						const { path, text } = input as { path: string; text: string };
						writeFileSync(join(directory, path), text);
						writes.push(path);
						return { content: [{ type: "text", text: `Wrote ${path}` }], details: {} };
					},
				},
				...extraTools,
			],
			settings: { compaction: { enabled: true, reserveTokens, keepRecentTokens: 2_350 } },
			models: [{ id: "faux-1", contextWindow: 4_500 }],
			persistSession: true,
			autonomous,
			extensionFactories: [extensionCompaction("Fixed summary without file contents.")],
		});
		harnesses.push(harness);
		directory = harness.tempDir;
		for (const path of files) writeFileSync(join(directory, path), `${path}\n${"x".repeat(4_000)}`);

		const nextReadOrWrite = (context: Context) => {
			// Ensure each provider response is newer than the last compaction, without a real-time delay.
			vi.setSystemTime(Date.now() + 1);
			if (writes.includes("result.txt")) return fauxAssistantMessage("Done.");
			const missing = files.find(
				(path) =>
					!context.messages.some(
						(message) => message.role === "toolResult" && getMessageText(message).startsWith(`${path}\n`),
					),
			);
			const call = missing
				? fauxToolCall("read", { path: missing })
				: fauxToolCall("write", { path: "result.txt", text: "read all three files" });
			return fauxAssistantMessage(call, { stopReason: "toolUse" });
		};
		harness.setResponses([
			...Array.from({ length: 9 }, () => nextReadOrWrite),
			fauxAssistantMessage("Stopped by the test's turn limit."),
		]);
		return { harness, reads, writes, nextReadOrWrite };
	}

	it("#372: stops a repeating compaction and reread cycle without writing", async () => {
		const { harness, reads, writes } = await compactionLivelockFixture();
		await harness.session.prompt("Read all three files, then write the result.");
		await harness.session.waitForHeadlessIdle();

		expect({
			reads,
			writes,
			compactions: harness.eventsOfType("compaction_end").filter((event) => event.result).length,
			turns: harness.faux.state.callCount,
		}).toEqual({
			reads: ["a.txt", "b.txt", "c.txt", "a.txt", "b.txt", "c.txt"],
			writes: [],
			compactions: 3,
			turns: 6,
		});
		expect(harness.eventsOfType("compaction_start")).toHaveLength(3);
		expect(harness.eventsOfType("message_end")).toContainEqual({
			type: "message_end",
			message: expect.objectContaining({
				display: true,
				content: expect.stringMatching(/auto-compaction stopped/i),
			}),
		});
	});

	it("#372: writes once when the same working set fits below the compaction threshold", async () => {
		const { harness, reads, writes } = await compactionLivelockFixture(100);
		await harness.session.prompt("Read all three files, then write the result.");
		await harness.session.waitForHeadlessIdle();

		expect(reads).toEqual(["a.txt", "b.txt", "c.txt"]);
		expect(writes).toEqual(["result.txt"]);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(harness.session.messages.map(getMessageText).join("\n")).not.toMatch(/auto-compaction stopped/i);
	});

	it.each(["new read output", "new write"])("#372: %s resets the no-progress streak", async (progress) => {
		const { harness, reads, writes, nextReadOrWrite } = await compactionLivelockFixture();
		harness.setResponses([
			...Array.from({ length: 9 }, (_, index) => (context: Context) => {
				if (progress === "new read output" && index === 5) {
					writeFileSync(join(harness.tempDir, "c.txt"), `c.txt\n${"y".repeat(4_000)}`);
				}
				const read = nextReadOrWrite(context);
				if (progress === "new write" && (index === 0 || index >= 5)) {
					// The write tool returns the same text for both versions and all repeats.
					const write = fauxToolCall("write", { path: "scratch.txt", text: index === 0 ? "first" : "second" });
					return { ...read, content: [write, ...read.content] };
				}
				return read;
			}),
			fauxAssistantMessage("Stopped by the test's turn limit."),
		]);
		await harness.session.prompt("Read all three files, then write the result.");
		await harness.session.waitForHeadlessIdle();

		expect(reads).toEqual(["a.txt", "b.txt", "c.txt", "a.txt", "b.txt", "c.txt", "a.txt", "b.txt", "c.txt"]);
		expect(writes).not.toContain("result.txt");
		expect(harness.faux.state.callCount).toBe(9);
		expect(harness.eventsOfType("compaction_end").filter((event) => event.result)).toHaveLength(6);
		expect(harness.session.messages.map(getMessageText).join("\n")).toMatch(/auto-compaction stopped/i);
	});

	it("#372: the next user prompt sees the notice and can compact again", async () => {
		const { harness } = await compactionLivelockFixture();
		await harness.session.prompt("Read all three files, then write the result.");
		await harness.session.waitForHeadlessIdle();

		const resumedContext: string[] = [];
		const compactionsBeforeRequest: number[] = [];
		harness.setResponses([
			(context) => {
				compactionsBeforeRequest.push(
					harness.eventsOfType("compaction_end").filter((event) => event.result).length,
				);
				resumedContext.push(...context.messages.map(getMessageText));
				vi.setSystemTime(Date.now() + 1);
				return fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Resumed after the repeated read."),
		]);
		await harness.session.prompt("Continue with a fresh look at a.txt.");
		await harness.session.waitForHeadlessIdle();

		expect(compactionsBeforeRequest).toEqual([4]);
		expect(resumedContext).toContainEqual(expect.stringMatching(/auto-compaction stopped/i));
		expect(harness.session.messages.map(getMessageText)).toContain("Resumed after the repeated read.");
		expect(harness.eventsOfType("compaction_end").filter((event) => event.result)).toHaveLength(5);
	});

	it("#372: an ordinary text reply between compactions does not reset the streak", async () => {
		const { harness, reads, nextReadOrWrite } = await compactionLivelockFixture(450, {
			enabled: true,
			maxContinuations: 10,
			maxTurns: 15,
		});
		const readsBeforeReply: string[] = [];
		harness.setResponses([
			...Array.from({ length: 4 }, () => nextReadOrWrite),
			() => {
				readsBeforeReply.push(...reads);
				vi.setSystemTime(Date.now() + 1);
				return fauxAssistantMessage("I still need to read the files.");
			},
			...Array.from({ length: 6 }, () => nextReadOrWrite),
		]);
		await harness.session.prompt("Read all three files, then write the result.");
		await harness.session.waitForHeadlessIdle();

		expect(readsBeforeReply).toEqual(["a.txt", "b.txt", "c.txt", "a.txt"]);
		expect(reads).toEqual(["a.txt", "b.txt", "c.txt", "a.txt", "b.txt", "c.txt"]);
		expect(harness.faux.state.callCount).toBe(7);
		expect(harness.eventsOfType("compaction_end").filter((event) => event.result)).toHaveLength(3);
		expect(harness.session.messages.map(getMessageText).join("\n")).toMatch(/auto-compaction stopped/i);
	});

	it("#372: background work settling cannot resume autonomous work after the compaction stop", async () => {
		const { harness, reads } = await compactionLivelockFixture(450, {
			enabled: true,
			maxContinuations: 10,
			maxTurns: 15,
			subagentKeepAliveMs: 100,
		});
		harness.settingsManager.applyOverrides({ autoRefine: { enabled: false } });
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		let settled = false;
		vi.spyOn(internalsOf(harness), "_hasLiveBackgroundBashHandles").mockImplementation(
			() => reads.length >= 6 && !settled,
		);
		await stopCompactionLoop(harness);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toMatch(compactionStopNotice);
		const callsAtStop = harness.faux.state.callCount;
		const continuationsAtStop = harness.session.getAutonomousStatus().continuationsUsed;

		settled = true;
		await vi.advanceTimersByTimeAsync(100);
		await harness.session.waitForHeadlessIdle();

		expect(harness.faux.state.callCount).toBe(callsAtStop);
		expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(continuationsAtStop);
	});

	it("#372: manual /compact still works after the automatic stop", async () => {
		const { harness } = await compactionLivelockFixture();
		await harness.session.prompt("Read all three files, then write the result.");
		await harness.session.waitForHeadlessIdle();

		await harness.session.compact();

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "manual",
			result: { summary: "Fixed summary without file contents." },
		});
		expect(harness.faux.state.callCount).toBe(6);
	});

	async function stopCompactionLoop(harness: Harness) {
		await harness.session.prompt("Read all three files, then write the result.");
		await harness.session.waitForHeadlessIdle();
	}

	const compactionStopNotice = /auto-compaction stopped/i;

	it.each(["steer", "follow-up", "restored follow-up"])(
		"#372: human %s reopens compaction before the first provider call",
		async (input) => {
			const { harness } = await compactionLivelockFixture();
			await stopCompactionLoop(harness);
			const { session } = harness;
			const compactionsBeforeRequest: number[] = [];
			harness.setResponses([
				() => {
					compactionsBeforeRequest.push(
						harness.eventsOfType("compaction_end").filter((event) => event.result).length,
					);
					vi.setSystemTime(Date.now() + 1);
					return fauxAssistantMessage("Continued with the new instructions.");
				},
			]);
			const text = "Continue with new instructions.";
			if (input === "steer") await session.steer(text, undefined, { resumeIfIdle: true });
			else if (input === "follow-up") await session.followUp(text, undefined, { resumeIfIdle: true });
			else {
				await session.followUp(text);
				const snapshot = session.getSessionActionRecoverySnapshot();
				expect(session.clearQueue().followUp).toEqual([text]);
				await expect(session.restoreSessionActions(snapshot)).resolves.toBe(1);
				session.resumeQueuedWork();
			}
			await session.waitForHeadlessIdle();

			expect(compactionsBeforeRequest).toEqual([4]);
		},
	);

	it.each(["agent message", "cron prompt", "queued cron prompt", "extension trigger"])(
		"#372: a new %s reopens threshold and overflow compaction",
		async (input) => {
			const { harness } = await compactionLivelockFixture();
			await stopCompactionLoop(harness);
			const { session } = harness;
			const compactionsBeforeRequest: string[][] = [];
			const capture = () => {
				compactionsBeforeRequest.push(
					harness
						.eventsOfType("compaction_end")
						.filter((event) => event.result)
						.slice(3)
						.map((event) => event.reason),
				);
				vi.setSystemTime(Date.now() + 1);
			};
			harness.setResponses([
				() => {
					capture();
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
				},
				() => {
					capture();
					return fauxAssistantMessage("Recovered after overflow.");
				},
			]);
			if (input === "agent message") {
				const message = createAgentSessionMessage({
					id: "agentmsg_compaction-recovery",
					source: "agent_message",
					message: "Continue with new instructions.",
					target: { activeSessionId: "active-target", sessionId: session.sessionId },
				});
				await session.acceptAgentMessagePrompt(message.content, {
					streamingBehavior: "steer",
					customMessage: message,
				});
			} else if (input === "cron prompt") {
				await session.promptUntilAccepted("Scheduled work", {
					streamingBehavior: "followUp",
					source: "rpc",
					priority: "background",
				});
			} else if (input === "queued cron prompt") {
				await session.followUp("Scheduled work", undefined, {
					resumeIfIdle: true,
					source: "rpc",
					priority: "background",
				});
			} else {
				await session.sendCustomMessage(
					{ customType: "test", content: "New work", display: false },
					{ triggerTurn: true },
				);
			}
			await session.waitForHeadlessIdle();

			const preflight = input === "extension trigger" ? [] : ["threshold"];
			expect(compactionsBeforeRequest).toEqual([preflight, [...preflight, "overflow"]]);
			expect(session.messages.map(getMessageText)).toContain("Recovered after overflow.");
		},
	);

	it("#372: internal turns get at most one visible refusal each without retrying overflow", async () => {
		const { harness } = await compactionLivelockFixture();
		await stopCompactionLoop(harness);
		const { session } = harness;
		const noticeCounts: number[] = [];
		const overflow = (context: Context) => {
			noticeCounts.push(
				context.messages.map(getMessageText).filter((text) => compactionStopNotice.test(text)).length,
			);
			vi.setSystemTime(Date.now() + 1);
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
		};
		harness.setResponses([overflow, overflow, overflow]);
		for (const content of ["First continuation", "Second continuation", "Third continuation"]) {
			await session.prompt(content, { internalPrompt: true, suppressAutonomousContinuation: true });
			await session.waitForHeadlessIdle();
		}

		expect(noticeCounts).toEqual([2, 3, 4]);
		expect(harness.faux.state.callCount).toBe(9);
		expect(
			harness
				.eventsOfType("message_end")
				.filter(
					({ message }) =>
						message.role === "custom" && message.display && compactionStopNotice.test(getMessageText(message)),
				),
		).toHaveLength(4);
		expect(
			harness.eventsOfType("compaction_end").filter((event) => compactionStopNotice.test(event.errorMessage ?? "")),
		).toMatchObject([
			{ reason: "threshold", willRetry: false },
			{ reason: "threshold", willRetry: false },
			{ reason: "threshold", willRetry: false },
			{ reason: "threshold", willRetry: false },
		]);
	});

	it("#372: refusing a model-requested compaction after a stop shows a new notice", async () => {
		let session: AgentSession;
		let scheduled: unknown;
		const { harness } = await compactionLivelockFixture(450, undefined, [
			{
				...bigTool,
				execute: async () => {
					scheduled = session.handleCompactHostRequest("compact.run").scheduled;
					return { content: [], details: {}, isError: true };
				},
			},
		]);
		session = harness.session;
		await stopCompactionLoop(harness);

		harness.setResponses([
			() => {
				vi.setSystemTime(Date.now() + 1);
				return fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
			},
		]);
		harness.session.setAutoCompactionEnabled(false);
		await harness.session.prompt("Ask the model to compact.", { internalPrompt: true });
		await harness.session.waitForHeadlessIdle();

		expect(scheduled).toBe(true);
		expect(harness.session.handleCompactHostRequest("compact.status").scheduled).toBe(false);
		expect(harness.faux.state.callCount).toBe(7);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "requested",
			willRetry: false,
			errorMessage: expect.stringMatching(compactionStopNotice),
		});
	});

	it.each([
		{ input: "user steer", stopped: false, compactions: 4, goalStatus: "active" },
		{ input: "bash completion", stopped: true, compactions: 3, goalStatus: "paused" },
	])(
		"#372: compaction at the no-progress limit with a queued $input",
		async ({ input, stopped, compactions, goalStatus }) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const sessionRef: { current?: AgentSession } = {};
			const checkpoint = requestedCompactionTool(sessionRef);
			let requests = 0;
			const harness = await createHarness({
				persistSession: true,
				settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
				tools: [
					createFauxIpythonTool(sessionRef),
					{
						...checkpoint,
						execute: async () => {
							if (++requests === 4) {
								if (input === "user steer") await harness.session.steer("Change direction.");
								else
									await internalsOf(harness)._createKernelHostHandlers()["bash.completed"]!({
										pid: 42,
										command: "printf done",
										exitCode: 0,
									});
							}
							return checkpoint.execute();
						},
					},
				],
				extensionFactories: [extensionCompaction()],
			});
			harnesses.push(harness);
			sessionRef.current = harness.session;
			harness.setResponses([
				fauxAssistantMessage("Earlier response."),
				goalDraftResponse(),
				...Array.from({ length: 4 }, () => () => {
					vi.setSystemTime(Date.now() + 1);
					return fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
				}),
				() => {
					harness.session.setMeshFollowUpPending(true);
					return fauxAssistantMessage("Processed the queued input.");
				},
			]);
			await harness.session.prompt("Earlier work");
			await confirmCompactionGoal(harness, "finish the artifact", 10);
			await harness.session.waitForHeadlessIdle();

			const outcomes = harness.eventsOfType("compaction_end");
			expect(outcomes.some(({ errorMessage }) => compactionStopNotice.test(errorMessage ?? ""))).toBe(stopped);
			expect(outcomes.filter(({ reason, result }) => reason === "requested" && result)).toHaveLength(compactions);
			expect(readSavedGoal(harness).status).toBe(goalStatus);
		},
	);

	it.each([false, true])("#372: /goal resume reopens compaction (queued bash=%s)", async (withBash) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const sessionRef: { current?: AgentSession } = {};
		const bashCompleted = (pid: number) =>
			internalsOf(harness)._createKernelHostHandlers()["bash.completed"]!({
				pid,
				command: "printf done",
				exitCode: 0,
			});
		const checkpoint = requestedCompactionTool(sessionRef);
		let requests = 0;
		const harness: Harness = await createHarness({
			persistSession: true,
			settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
			tools: [
				createFauxIpythonTool(sessionRef),
				{
					...checkpoint,
					execute: async () => {
						// Record this completion before the stop so replaying it is not progress.
						if (withBash && ++requests === 1) await bashCompleted(42);
						return checkpoint.execute();
					},
				},
			],
			extensionFactories: [extensionCompaction()],
		});
		harnesses.push(harness);
		sessionRef.current = harness.session;
		const compactionsBeforeStop = withBash ? 4 : 3;
		harness.setResponses([
			fauxAssistantMessage("Earlier response."),
			goalDraftResponse(),
			...Array.from({ length: compactionsBeforeStop }, () => () => {
				vi.setSystemTime(Date.now() + 1);
				return fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
			}),
			() => {
				vi.setSystemTime(Date.now() + 1);
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
			},
		]);
		await harness.session.prompt("Earlier work");
		await confirmCompactionGoal(harness, "finish the artifact", 10);
		await harness.session.waitForHeadlessIdle();

		expect(harness.faux.state.callCount).toBe(compactionsBeforeStop + 3);
		expect(harness.eventsOfType("compaction_end").map(({ reason, result }) => [reason, Boolean(result)])).toEqual([
			...Array.from({ length: compactionsBeforeStop }, () => ["requested", true]),
			["overflow", false],
		]);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			willRetry: false,
			errorMessage: expect.stringMatching(compactionStopNotice),
		});
		const pausedGoal = readSavedGoal(harness);
		expect(pausedGoal).toMatchObject({
			status: "paused",
			lastReason: expect.stringMatching(/auto-compaction.*\/goal resume/i),
		});
		vi.setSystemTime(Date.now() + 30_000);
		expect(harness.session.goalState.timeUsedSeconds).toBe(pausedGoal.timeUsedSeconds);
		expect(harness.session.goalState.lastError).toBeUndefined();

		const requestCompaction = () => {
			vi.setSystemTime(Date.now() + 1);
			return fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
		};
		harness.setResponses([
			...(withBash
				? [
						async () => {
							await bashCompleted(44);
							await harness.session.promptFromGoalEditor("/goal resume");
							return fauxAssistantMessage("Queued another completion.");
						},
					]
				: []),
			requestCompaction,
			() => {
				harness.session.setMeshFollowUpPending(true);
				return fauxAssistantMessage("Resumed goal work.");
			},
		]);
		if (withBash) await bashCompleted(43);
		else await harness.session.promptFromGoalEditor("/goal resume");
		await harness.session.waitForHeadlessIdle();
		expect(harness.eventsOfType("compaction_end").filter((event) => event.result)).toHaveLength(
			compactionsBeforeStop + 1,
		);
		expect(harness.session.messages.map(getMessageText)).toContain("Resumed goal work.");
		expect(readSavedGoal(harness).status).toBe("active");
	});

	it("#372: a new goal kickoff reopens compaction before its first turn", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const { harness } = await compactionLivelockFixture(450, undefined, [createFauxIpythonTool(sessionRef)]);
		sessionRef.current = harness.session;
		await stopCompactionLoop(harness);
		const compactionsAtKickoff: number[] = [];
		harness.setResponses([
			goalDraftResponse(),
			() => {
				compactionsAtKickoff.push(harness.eventsOfType("compaction_end").filter((event) => event.result).length);
				return fauxAssistantMessage("Started the new goal.");
			},
		]);
		await confirmCompactionGoal(harness, "finish the artifact", 1);
		await harness.session.waitForHeadlessIdle();
		expect(compactionsAtKickoff).toEqual([4]);
	});

	it("#372: confirming a goal reopens compaction during a repeated bash completion", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const { harness, nextReadOrWrite } = await compactionLivelockFixture(450, undefined, [
			createFauxIpythonTool(sessionRef),
		]);
		const { session } = harness;
		sessionRef.current = session;
		const bashCompleted = (pid: number) =>
			internalsOf(harness)._createKernelHostHandlers()["bash.completed"]!({
				pid,
				command: "printf done",
				exitCode: 0,
			});
		harness.setResponses([
			async (context) => {
				await bashCompleted(42);
				return nextReadOrWrite(context);
			},
			...Array.from({ length: 8 }, () => nextReadOrWrite),
		]);
		await stopCompactionLoop(harness);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toMatch(compactionStopNotice);
		const ended = harness.eventsOfType("compaction_end").length;
		const started = createDeferred();
		const finish = createDeferred();
		const intakeSettled = createDeferred();
		harness.setResponses([
			goalDraftResponse(),
			async () => {
				started.resolve();
				await finish.promise;
				vi.setSystemTime(Date.now() + 1);
				session.setMeshFollowUpPending(true);
				return fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Handled the repeated completion."),
		]);
		await session.promptFromGoalEditor("/goal finish the artifact", undefined, {
			editor: async () =>
				JSON.stringify({ objective: "finish the artifact", doneCondition: "result exists", maxTurns: 10 }),
			confirm: async () => {
				await bashCompleted(43);
				await started.promise;
				return true;
			},
			notify: () => {},
			settled: intakeSettled.resolve,
		});
		try {
			await intakeSettled.promise;
			expect(session.goalState.status).toBe("active");
		} finally {
			finish.resolve();
		}
		await session.waitForHeadlessIdle();

		expect(harness.eventsOfType("compaction_end").slice(ended)).toContainEqual(
			expect.objectContaining({ reason: "threshold", result: expect.anything() }),
		);
		expect(readSavedGoal(harness).status).toBe("active");
	});

	it("#372: a failed goal pause write does not interrupt compaction stop cleanup", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const sessionRef: { current?: AgentSession } = {};
		const harness = await createHarness({
			persistSession: true,
			settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
			tools: [createFauxIpythonTool(sessionRef), requestedCompactionTool(sessionRef)],
			extensionFactories: [extensionCompaction()],
		});
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		sessionRef.current = session;
		const append = sessionManager.appendPairedCustomEntries.bind(sessionManager);
		let stopping = false;
		onTestFinished(
			session.subscribe((event) => {
				if (event.type === "compaction_end" && compactionStopNotice.test(event.errorMessage ?? "")) stopping = true;
			}),
		);
		vi.spyOn(sessionManager, "appendPairedCustomEntries").mockImplementation((...args) => {
			if (stopping && args[0] === GOAL_STATE_CUSTOM_TYPE) throw new Error("session disk write failed");
			return append(...args);
		});
		const check = vi.spyOn(internalsOf(harness), "_checkCompaction");
		const cleanup = vi.spyOn(internalsOf(harness), "_scheduleAutoRefineAfterAgentEnd");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		harness.setResponses([
			fauxAssistantMessage("Earlier response."),
			goalDraftResponse(),
			...Array.from({ length: 4 }, () => () => {
				vi.setSystemTime(Date.now() + 1);
				return fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
			}),
		]);
		await session.prompt("Earlier work");
		await confirmCompactionGoal(harness, "finish the artifact", 10);
		await expect(session.waitForHeadlessIdle()).resolves.toBeUndefined();

		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toMatch(compactionStopNotice);
		expect(session.goalState.status).toBe("paused");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("session disk write failed"));
		await expect(check.mock.results.at(-1)?.value).resolves.toBe("stopped");
		expect(cleanup.mock.invocationCallOrder.at(-1)).toBeGreaterThan(warn.mock.invocationCallOrder.at(-1)!);
	});

	it.each([
		{
			tool: "bash",
			args: (path: string) => ({ command: `cat <<'EOF' > ${path}\nresult\nEOF` }),
			output: ["(no output)"],
		},
		{
			tool: "codemode",
			args: (path: string) => ({ code: `await tools.write({ path: ${JSON.stringify(path)}, text: "result" });` }),
			output: ["Script completed\nWall time 0.001 seconds\nOutput:\n", ""],
		},
	])("#372: different $tool writes with identical output count as progress", async ({ tool, args, output }) => {
		const { harness, nextReadOrWrite } = await compactionLivelockFixture(450, undefined, [
			{
				name: tool,
				label: tool,
				description: "Run a quiet write",
				parameters: Type.Union([Type.Object({ command: Type.String() }), Type.Object({ code: Type.String() })]),
				execute: async () => ({ content: output.map((text) => ({ type: "text", text })), details: {} }),
			},
		]);
		harness.setResponses([
			...Array.from({ length: 9 }, (_, index) => (context: Context) => {
				const read = nextReadOrWrite(context);
				if (index > 0 && index < 5) return read;
				const write = fauxToolCall(tool, args(index === 0 ? "first.txt" : "second.txt"));
				return { ...read, content: [write, ...read.content] };
			}),
			fauxAssistantMessage("Stopped by the test's turn limit."),
		]);
		await stopCompactionLoop(harness);

		expect(harness.faux.state.callCount).toBe(9);
		expect(harness.eventsOfType("compaction_end").filter((event) => event.result)).toHaveLength(6);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toMatch(compactionStopNotice);
	});

	it.each([
		{ notice: "bash", changes: false, compactions: 3 },
		{ notice: "bash", changes: true, compactions: 6 },
		{ notice: "child", changes: false, compactions: 3 },
		{ notice: "child", changes: true, compactions: 6 },
	])(
		"#372: self-caused $notice notices only count new content (changes: $changes)",
		async ({ notice, changes, compactions }) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const sessionRef: { current?: AgentSession } = {};
			const harness = await createHarness({
				persistSession: true,
				settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
				tools: [requestedCompactionTool(sessionRef)],
				extensionFactories: [extensionCompaction()],
			});
			harnesses.push(harness);
			sessionRef.current = harness.session;
			const internals = internalsOf(harness);
			const bashCompleted = internals._createKernelHostHandlers()["bash.completed"]!;
			harness.setResponses([fauxAssistantMessage("Earlier response.")]);
			await harness.session.prompt("Earlier work");
			for (let cycle = 0; cycle < 7; cycle++) {
				const output = changes && cycle >= 3 ? "second" : "first";
				harness.setResponses([
					() => {
						vi.setSystemTime(Date.now() + 1);
						return fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
					},
					fauxAssistantMessage("Processed the notice."),
				]);
				if (notice === "bash") {
					await bashCompleted({ pid: 42 + cycle, command: `printf ${output}`, exitCode: 0 });
				} else {
					await internals._deferRlmTerminalNotice(
						createRlmChildTerminalNoticeMessage({
							kind: "completed_without_reply",
							childId: `child-${cycle}`,
							sessionName: `worker-${cycle}`,
							lastAssistantTextPreview: output,
						}),
					);
				}
				await harness.session.waitForHeadlessIdle();
				if (compactionStopNotice.test(harness.eventsOfType("compaction_end").at(-1)?.errorMessage ?? "")) break;
			}

			expect(harness.eventsOfType("compaction_end").map((event) => Boolean(event.result))).toEqual([
				...Array.from({ length: compactions }, () => true),
				false,
			]);
			expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toMatch(compactionStopNotice);
		},
	);

	it.each([
		{ source: "rlm_heartbeat", changedPrompt: false, compactions: 3, stopped: true },
		{ source: "rlm_heartbeat", changedPrompt: true, compactions: 6, stopped: true },
		{ source: "heartbeat", changedPrompt: false, compactions: 7, stopped: false },
	] as const)(
		"#372: $source progress across compactions (new prompt: $changedPrompt)",
		async ({ source, changedPrompt, compactions, stopped }) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const sessionRef: { current?: AgentSession } = {};
			const harness = await createHarness({
				persistSession: true,
				settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
				tools: [requestedCompactionTool(sessionRef)],
				extensionFactories: [extensionCompaction()],
			});
			harnesses.push(harness);
			const session = harness.session;
			sessionRef.current = session;
			harness.setResponses([fauxAssistantMessage("Earlier response.")]);
			await session.prompt("Earlier work");
			for (let runCount = 1; runCount <= 7; runCount++) {
				harness.setResponses([
					() => {
						vi.setSystemTime(Date.now() + 1);
						return fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
					},
					fauxAssistantMessage("Processed the heartbeat."),
				]);
				const job: AgentCronJob = {
					id: "compaction-heartbeat",
					source,
					status: "active",
					activeSessionId: "active-compaction",
					sessionId: session.sessionId,
					sessionFile: session.sessionFile!,
					cwd: harness.tempDir,
					schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
					prompt: changedPrompt && runCount >= 4 ? "Check the new result." : "Check the result.",
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					runCount,
				};
				await session.promptHeartbeat(job, { source: "rpc", streamingBehavior: "steer" });
				await session.waitForHeadlessIdle();
				if (compactionStopNotice.test(harness.eventsOfType("compaction_end").at(-1)?.errorMessage ?? "")) break;
			}
			const outcomes = harness.eventsOfType("compaction_end");
			expect(outcomes.filter((event) => event.result)).toHaveLength(compactions);
			expect(compactionStopNotice.test(outcomes.at(-1)?.errorMessage ?? "")).toBe(stopped);
		},
	);

	it.each([
		{
			name: "ipython BashResult duration",
			tool: "ipython",
			code: "await bash('cat f')",
			compactions: 3,
			result: (cycle: number) => [`BashResult(exit_code=0, output='version 1\\n', duration=0.00${cycle})`],
		},
		{
			name: "ipython BashHandle pid",
			tool: "ipython",
			code: "bash('cat f')",
			compactions: 3,
			result: (cycle: number) => [`<BashHandle pid=${300 + cycle} running command='cat f'>`],
		},
		{
			name: "ipython BashResult with new output",
			tool: "ipython",
			code: "await bash('cat f')",
			compactions: 7,
			result: (cycle: number) => [`BashResult(exit_code=0, output='version ${cycle}\\n', duration=0.00${cycle})`],
		},
		{
			name: "changing failed test output",
			tool: "bash",
			command: "run-tests",
			compactions: 7,
			errors: () => true,
			result: (cycle: number) => [`test ${cycle} failed`],
		},
		{
			name: "identical failed test output",
			tool: "bash",
			command: "run-tests",
			compactions: 3,
			errors: () => true,
			result: () => ["test 1 failed"],
		},
		{
			name: "changed error status with identical output",
			tool: "bash",
			command: "run-tests",
			compactions: 6,
			errors: (cycle: number) => cycle >= 4,
			result: () => ["same output"],
		},
		{
			name: "codemode wall time",
			tool: "codemode",
			code: 'text("same output");',
			compactions: 3,
			result: (cycle: number) => [`Script completed\nWall time 0.${cycle} seconds\nOutput:\n`, "same output"],
		},
		{
			name: "codemode spill path",
			tool: "codemode",
			code: 'text("large output");',
			compactions: 3,
			spills: true,
			result: (_cycle: number, path: string) => [
				"Script completed\nWall time 0.0 seconds\nOutput:\n",
				`same output\n[Full output: ${path}]`,
			],
		},
		{
			name: "ipython spill path",
			tool: "ipython",
			code: 'print("large output")',
			compactions: 3,
			spills: true,
			result: (_cycle: number, path: string) => [
				`head\n[Python output archive (3000 chars, cut: 1000): ${JSON.stringify(path)}. Read it with open(path, encoding="utf-8", newline="") in a Python cell.]\ntail`,
			],
		},
	])("#372: progress from $name", async ({ tool, code, command, compactions, errors, spills, result }) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		let cycle = 0;
		const sessionRef: { current?: AgentSession } = {};
		const harness = await createHarness({
			persistSession: true,
			settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction()],
			tools: [
				{
					name: tool,
					label: tool,
					description: "Return controlled compaction progress output.",
					parameters: Type.Union([Type.Object({ code: Type.String() }), Type.Object({ command: Type.String() })]),
					execute: async () => {
						expect(sessionRef.current!.handleCompactHostRequest("compact.run").scheduled).toBe(true);
						const path = `/archive/tool-${++cycle}.txt`;
						return {
							content: result(cycle, path).map((text) => ({ type: "text", text })),
							details: spills ? { fullOutputPath: path } : {},
							isError: errors?.(cycle),
						};
					},
				},
			],
		});
		harnesses.push(harness);
		sessionRef.current = harness.session;
		harness.setResponses([fauxAssistantMessage("Earlier response.")]);
		await harness.session.prompt("Earlier work");
		harness.setResponses([
			...Array.from({ length: 7 }, () => () => {
				vi.setSystemTime(Date.now() + 1);
				return fauxAssistantMessage(fauxToolCall(tool, code === undefined ? { command } : { code }), {
					stopReason: "toolUse",
				});
			}),
			fauxAssistantMessage("Stopped by the test's turn limit."),
		]);
		await harness.session.prompt("Repeat the same tool call.");
		await harness.session.waitForHeadlessIdle();
		const outcomes = harness.eventsOfType("compaction_end");
		expect(outcomes.filter((event) => event.result)).toHaveLength(compactions);
		expect(compactionStopNotice.test(outcomes.at(-1)?.errorMessage ?? "")).toBe(compactions < 7);
	});

	it.each([
		{ changes: false, compactions: 3 },
		{ changes: true, compactions: 6 },
	])(
		"#372: archived Python BashResult compaction progress (new output: $changes)",
		async ({ changes, compactions }) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const sessionRef: { current?: AgentSession } = {};
			const directory = fs.mkdtempSync(join(tmpdir(), "pi-python-compaction-"));
			tempDirs.push(directory);
			let cycle = 0;
			const execute: KernelClient["execute"] = async () => {
				expect(sessionRef.current!.handleCompactHostRequest("compact.run").scheduled).toBe(true);
				const middle = changes && cycle >= 3 ? "changed" : "initial";
				const duration = `0.${"0".repeat(++cycle)}1`;
				const result = `BashResult(exit_code=0, output='${"x".repeat(4000)}${middle}${"y".repeat(4000)}', duration=${duration})`;
				return { stdout: "", stderr: "", result, status: "ok", durationMs: cycle };
			};
			const provisioner = { ensure: async () => ({ execute }) } as unknown as IpythonKernelProvisioner;
			const python = createIpythonTool(directory, {
				provisioner,
				outputSpill: () => ({
					directory,
					maxChars: 6144,
					session: sessionRef.current!.sessionManager,
					redact: (text) => text,
				}),
			});
			const harness = await createHarness({
				persistSession: true,
				settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
				extensionFactories: [extensionCompaction()],
				tools: [python],
			});
			harnesses.push(harness);
			sessionRef.current = harness.session;
			harness.setResponses([fauxAssistantMessage("Earlier response.")]);
			await harness.session.prompt("Earlier work");
			harness.setResponses([
				...Array.from({ length: 7 }, () => () => {
					vi.setSystemTime(Date.now() + 1);
					return fauxAssistantMessage(fauxToolCall("ipython", { code: "await bash('cat big')" }), {
						stopReason: "toolUse",
					});
				}),
				fauxAssistantMessage("Stopped by the test's turn limit."),
			]);
			await stopCompactionLoop(harness);

			const results = harness.eventsOfType("tool_execution_end");
			expect(results).toHaveLength(compactions + 1);
			for (const { result } of results) {
				expect(result.content[0].text).toMatch(/Full Python output .*\n.*duration=/s);
			}
			const outcomes = harness.eventsOfType("compaction_end");
			expect(outcomes.filter((event) => event.result)).toHaveLength(compactions);
			expect(outcomes.at(-1)?.errorMessage).toMatch(compactionStopNotice);
		},
	);

	it.each([
		{ mode: "success", changes: false, calls: 4 },
		{ mode: "success", changes: true, calls: 7 },
		{ mode: "failure", changes: false, calls: 4 },
		{ mode: "failure", changes: true, calls: 7 },
		{ mode: "timeout", changes: false, calls: 4 },
	])("#372: $mode bash spills (new output: $changes)", async ({ mode, changes, calls }) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const directory = fs.mkdtempSync(join(tmpdir(), "pi-bash-compaction-"));
		tempDirs.push(directory);
		for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, directory);
		const file = join(directory, "large.txt");
		const filler = "line\n".repeat(3000);
		writeFileSync(file, `${filler}first`);
		const shell = createLocalBashOperations();
		const bashTool = createBashTool(directory, {
			operations:
				mode === "timeout"
					? {
							async exec(command, cwd, options) {
								// Exercise timeout formatting after the output arrives, without racing a timer.
								await shell.exec(command, cwd, { ...options, timeout: undefined });
								throw new Error(`timeout:${options.timeout}`);
							},
						}
					: shell,
		});
		const harness = await createHarness({
			persistSession: true,
			settings: { compaction: { enabled: true, reserveTokens: 3000, keepRecentTokens: 1 } },
			models: [{ id: "faux-1", contextWindow: 4500 }],
			extensionFactories: [extensionCompaction()],
			tools: [bashTool],
		});
		harnesses.push(harness);
		const args = {
			command: mode === "failure" ? "cat large.txt; exit 7" : "cat large.txt",
			...(mode === "timeout" ? { timeout: 2 } : {}),
		};
		harness.setResponses([
			...Array.from({ length: 8 }, (_, index) => () => {
				vi.setSystemTime(Date.now() + 1);
				if (changes && index === 3) writeFileSync(file, `${filler}other`);
				return fauxAssistantMessage(fauxToolCall("bash", args), { stopReason: "toolUse" });
			}),
			fauxAssistantMessage("Stopped by the test's turn limit."),
		]);
		await harness.session.prompt("Read the large file.");
		await harness.session.waitForHeadlessIdle();
		const results = harness.eventsOfType("tool_execution_end");
		expect(fs.readdirSync(directory).filter((name) => /^pi-bash-[0-9a-f]{16}\.log$/.test(name))).toHaveLength(
			results.length,
		);
		for (const result of results) {
			expect(result.isError).toBe(mode !== "success");
		}
		expect(results).toHaveLength(calls);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toMatch(compactionStopNotice);
	});

	it.each([
		{ edit: "changing", secondVersion: "second", calls: 9, compactions: 6 },
		{ edit: "identical", secondVersion: "first", calls: 6, compactions: 3 },
	])("#372: ipython edits with $edit diffs and identical output", async ({ secondVersion, calls, compactions }) => {
		let first = true;
		const { harness, nextReadOrWrite } = await compactionLivelockFixture(450, undefined, [
			{
				name: "ipython",
				label: "ipython",
				description: "Apply an edit",
				parameters: Type.Object({ code: Type.String() }),
				execute: async () => {
					const newStr = first ? "first" : secondVersion;
					first = false;
					return {
						content: [{ type: "text", text: "Edited scratch.txt" }],
						details: {
							diffs: [{ path: "scratch.txt", oldStr: "old", newStr }],
						},
					};
				},
			},
		]);
		harness.setResponses([
			...Array.from({ length: 9 }, (_, index) => (context: Context) => {
				const read = nextReadOrWrite(context);
				if (index > 0 && index < 5) return read;
				const edit = fauxToolCall("ipython", { code: "edit()" });
				return { ...read, content: [edit, ...read.content] };
			}),
			fauxAssistantMessage("Stopped by the test's turn limit."),
		]);
		await stopCompactionLoop(harness);

		expect(harness.faux.state.callCount).toBe(calls);
		expect(harness.eventsOfType("compaction_end").filter((event) => event.result)).toHaveLength(compactions);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toMatch(compactionStopNotice);
	});

	it("#268: overflow recovery retries the same durable owned turn", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			tools: [createFauxIpythonTool(sessionRef)],
			settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		h.setResponses([fauxAssistantMessage("Earlier response."), fauxAssistantMessage("Preparatory response.")]);
		await h.session.prompt("Earlier work");
		await h.session.prompt("Preparatory work");
		h.session.setMeshFollowUpPending(true);
		const debits: Array<{ id?: string; turns?: number }> = [];
		function observeDebit() {
			const goal = readSavedGoal(h);
			debits.push({ id: goal.lastLogicalTurnId, turns: goal.turnsUsed });
		}
		h.setResponses([
			goalDraftResponse(),
			() => {
				observeDebit();
				return {
					...fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
					diagnostics: [
						{
							type: "provider_stream_failure",
							timestamp: Date.now(),
							details: { kind: "invalid_request", status: 400 },
						},
					],
				};
			},
			() => {
				observeDebit();
				return fauxAssistantMessage("Compacted earlier work.");
			},
			() => {
				observeDebit();
				return fauxAssistantMessage("Compacted turn prefix.");
			},
			(context) => {
				observeDebit();
				expect(continuationReminders(context)).toEqual([expect.stringContaining("finish the artifact")]);
				expect(context.messages.map(getMessageText).join("\n")).toContain(
					"Report progress, remaining work and a next step",
				);
				return fauxAssistantMessage("Recovered goal work.");
			},
		]);
		await confirmCompactionGoal(h, "finish the artifact", 1);
		await h.session.waitForHeadlessIdle();
		expect(h.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({ reason: "overflow", willRetry: true, aborted: false }),
		);
		expect(debits).toEqual(Array.from({ length: 4 }, () => ({ id: expect.any(String), turns: 1 })));
		expect(new Set(debits.map(({ id }) => id)).size).toBe(1);
		expect(h.session.goalState.lastError).toBeUndefined();
		expect(h.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 1 });
		expect(h.getPendingResponseCount()).toBe(0);
		expect(h.faux.state.callCount).toBe(7);
		expect(h.session.messages.map(getMessageText)).toContain("Recovered goal work.");
	});

	it("#268: a direct post-compaction retry keeps the goal active without a second debit", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			tools: [requestedCompactionTool(sessionRef), createFauxIpythonTool(sessionRef)],
			settings: {
				compaction: { enabled: false, keepRecentTokens: 1 },
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 10 },
			},
			extensionFactories: [extensionCompaction("checkpoint summary")],
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const retryEnded = createDeferred();
		onTestFinished(
			h.session.subscribe((event) => {
				if (event.type === "auto_retry_end") retryEnded.resolve();
			}),
		);
		function observeRequest(context: Context) {
			const saved = readSavedGoal(h);
			return {
				status: saved.status,
				turnsUsed: saved.turnsUsed,
				turnId: saved.lastLogicalTurnId,
				reminders: continuationReminders(context),
			};
		}
		const requests: Array<ReturnType<typeof observeRequest>> = [];
		h.setResponses([
			goalDraftResponse(),
			fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(observeRequest(context));
				return {
					...fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
					diagnostics: [
						{
							type: "provider_stream_failure",
							timestamp: Date.now(),
							details: { kind: "overloaded", status: 503 },
						},
					],
				};
			},
			(context) => {
				requests.push(observeRequest(context));
				// Leave an owed successor after recovery, not during the retry handoff.
				h.session.setMeshFollowUpPending(true);
				return fauxAssistantMessage("Recovered goal work.");
			},
		]);

		await confirmCompactionGoal(h, "finish the artifact", 4);
		await h.session.waitForHeadlessIdle();
		if (h.session.isRetrying) await retryEnded.promise;
		await h.session.waitForHeadlessIdle();

		expect(h.eventsOfType("compaction_end")).toMatchObject([
			{ reason: "requested", aborted: false, result: { summary: "checkpoint summary" } },
		]);
		const retryStarts = h.eventsOfType("auto_retry_start");
		expect(retryStarts).toMatchObject([{ attempt: 1, maxAttempts: 1, errorMessage: "overloaded_error" }]);
		expect(retryStarts[0].delayMs).toBeGreaterThan(0);
		const [failedRequest] = requests;
		expect(failedRequest).toEqual({
			status: "active",
			turnsUsed: 2,
			turnId: expect.any(String),
			reminders: [expect.stringContaining("finish the artifact")],
		});
		expect(h.eventsOfType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		expect(requests).toEqual([failedRequest, failedRequest]);
		expect(h.session.goalState).toMatchObject({
			status: "active",
			turnsUsed: 2,
			lastLogicalTurnId: failedRequest.turnId,
		});
		expect(h.session.messages.map(getMessageText)).toContain("Recovered goal work.");
		expect(h.getPendingResponseCount()).toBe(0);
	});

	it("#268 Y2: typed /compact holds an active goal before its next turn", async () => {
		const entered = createDeferred();
		const release = createDeferred();
		const lead: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction()],
			tools: [
				createFauxIpythonTool(lead),
				{
					name: "wait_for_compact",
					label: "Wait for compact",
					description: "Wait until the user queues a command.",
					parameters: Type.Object({}),
					async execute() {
						entered.resolve();
						await release.promise;
						return { content: [{ type: "text", text: "Tool finished." }], details: {} };
					},
				},
			],
		});
		harnesses.push(h);
		lead.current = h.session;
		h.setResponses([fauxAssistantMessage("Older reply.")]);
		await h.session.prompt("Older prompt.");
		h.setResponses([
			goalDraftResponse(),
			fauxAssistantMessage(fauxToolCall("wait_for_compact", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("This goal turn must not run."),
		]);
		try {
			await confirmCompactionGoal(h, "finish the artifact", 4);
			await entered.promise;
			await h.session.prompt("/compact");
		} finally {
			release.resolve();
		}
		await h.session.waitForHeadlessIdle();
		expect(h.eventsOfType("compaction_end")).toContainEqual(
			expect.objectContaining({ reason: "manual", aborted: false, result: expect.any(Object) }),
		);
		expect(readSavedGoal(h)).toMatchObject({
			status: "paused",
			turnsUsed: 1,
			lastReason: "Paused by /compact. Use /goal resume.",
		});
		expect(h.faux.state.callCount).toBe(3);
	});

	it.each(["direct user", "extension command", "extension shortcut"] as const)(
		"#268: %s compaction respects the goal pause boundary",
		async (origin) => {
			const extension = origin !== "direct user";
			const shortcutComplete = createDeferred();
			const h = await createHarness({
				persistSession: true,
				settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
				extensionFactories: [
					extensionCompaction("checkpoint summary"),
					(pi) => {
						pi.registerShortcut("f12", {
							description: "Compact using a shortcut.",
							handler: (ctx) =>
								ctx.compact({ onComplete: () => shortcutComplete.resolve(), onError: shortcutComplete.reject }),
						});
						pi.registerCommand("extension-compact", {
							description: "Compact using the extension context.",
							handler: async (_args, ctx) => {
								await new Promise<void>((resolve, reject) =>
									ctx.compact({ onComplete: () => resolve(), onError: reject }),
								);
							},
						});
					},
				],
			});
			harnesses.push(h);
			h.session.setMeshFollowUpPending(true);
			h.setResponses([
				goalDraftResponse(),
				fauxAssistantMessage("Initial progress."),
				fauxAssistantMessage("Resumed after compaction."),
			]);
			await confirmCompactionGoal(h, "finish the artifact", 2);
			await h.session.waitForSessionInputIdle();
			expect(readSavedGoal(h)).toMatchObject({ status: "active", turnsUsed: 1 });

			if (origin === "extension shortcut") {
				const runtime = {
					session: h.session,
					setRebindSession() {},
					async dispose() {},
				} as unknown as AgentSessionRuntime;
				const connection = new InProcessAgentConnection(runtime);
				onTestFinished(() => connection.dispose());
				initTheme("dark");
				onTestFinished(stopThemeWatcher);
				const keybindings = getKeybindings();
				onTestFinished(() => setKeybindings(keybindings));
				const mode = new InteractiveMode({
					agentConnection: connection,
					localSessionHost: createInteractiveModeLocalSessionHost(runtime),
				});
				onTestFinished(() => mode.stop());
				const controls = mode as unknown as {
					setupExtensionShortcuts(runner: AgentSession["extensionRunner"]): void;
					defaultEditor: { onExtensionShortcut(data: string): boolean };
				};
				controls.setupExtensionShortcuts(h.session.extensionRunner);
				expect(controls.defaultEditor.onExtensionShortcut("\x1b[24~")).toBe(true);
				await shortcutComplete.promise;
			} else if (extension) await h.session.prompt("/extension-compact");
			else await h.session.compact();
			await h.session.waitForSessionInputIdle();
			expect(h.eventsOfType("compaction_end")).toContainEqual(
				expect.objectContaining({ reason: "manual", aborted: false, result: expect.any(Object) }),
			);
			expect(readSavedGoal(h)).toMatchObject(
				extension
					? { status: "active", turnsUsed: 1 }
					: { status: "paused", turnsUsed: 1, lastReason: "Paused by /compact. Use /goal resume." },
			);
			expect(h.faux.state.callCount).toBe(2);

			h.session.setMeshFollowUpPending(false);
			await h.session.waitForHeadlessIdle();
			expect(h.faux.state.callCount).toBe(extension ? 3 : 2);
			expect(readSavedGoal(h)).toMatchObject(
				extension ? { status: "limit_reached", turnsUsed: 2 } : { status: "paused", turnsUsed: 1 },
			);
		},
	);

	it("#268: requested compaction counts the queued follow-up instead of an automatic continuation", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const compacting = createDeferred();
		const releaseCompaction = createDeferred();
		const h = await createHarness({
			persistSession: true,
			tools: [requestedCompactionTool(sessionRef), createFauxIpythonTool(sessionRef)],
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compacting.resolve();
						await releaseCompaction.promise;
						return {
							compaction: {
								summary: "checkpoint summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: { source: "extension" },
							},
						};
					});
				},
			],
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const followUpRequests: Array<{ user: string; reminders: string[]; turnsUsed: number | undefined }> = [];
		h.setResponses([
			goalDraftResponse(),
			fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" }),
			(context) => {
				followUpRequests.push({
					user: getMessageText(
						context.messages.find((message) => getMessageText(message) === "unrelated question"),
					),
					reminders: continuationReminders(context),
					turnsUsed: readSavedGoal(h).turnsUsed,
				});
				return fauxAssistantMessage("Answered the unrelated question.");
			},
		]);

		try {
			await confirmCompactionGoal(h, "finish the artifact", 2);
			await compacting.promise;
			expect(await h.session.followUp("unrelated question", undefined, { resumeIfIdle: true })).toBe(true);
		} finally {
			releaseCompaction.resolve();
		}
		await h.session.waitForHeadlessIdle();

		expect(h.eventsOfType("compaction_end")).toMatchObject([
			{ reason: "requested", aborted: false, result: { summary: "checkpoint summary" } },
		]);
		expect(followUpRequests).toEqual([
			{ user: "unrelated question", reminders: [expect.stringContaining("finish the artifact")], turnsUsed: 2 },
		]);
		expect.soft(h.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
		expect(h.faux.state.callCount).toBe(3);
	});

	it("#268: shows one current goal in each continuation after the last reminder is compacted away", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			tools: [requestedCompactionTool(sessionRef), createFauxIpythonTool(sessionRef)],
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction("checkpoint summary")],
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const requests: string[][] = [];
		const rebuiltHasReminders: boolean[] = [];
		const tokensAtCompaction: number[] = [];
		const capture = (context: Context) => {
			tokensAtCompaction.push(h.session.goalState.tokensUsed);
			requests.push(continuationReminders(context));
			rebuiltHasReminders.push(
				h.session.messages.some((message) => message.role === "custom" && message.customType === "goal_context"),
			);
		};
		const checkpoint = () => fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
		h.setResponses([
			goalDraftResponse(),
			checkpoint(),
			(context) => {
				capture(context);
				return checkpoint();
			},
			(context) => {
				capture(context);
				return fauxAssistantMessage("Remaining work and next step.");
			},
		]);

		await confirmCompactionGoal(h, "finish the artifact", 3);
		await h.session.waitForHeadlessIdle();

		const branch = h.sessionManager.getBranch();
		const reminder = branch.findIndex(
			(entry) => entry.type === "custom_message" && entry.customType === "goal_context",
		);
		const compactions = h.eventsOfType("compaction_end");
		expect(reminder).toBeGreaterThanOrEqual(0);
		expect(compactions.map(({ reason, result }) => [reason, result !== undefined])).toEqual([
			["requested", true],
			["requested", true],
		]);
		for (const { result } of compactions) {
			expect(branch.findIndex((entry) => entry.id === result!.firstKeptEntryId)).toBeGreaterThan(reminder);
		}
		expect(requests).toEqual([
			[expect.stringContaining("<objective>\nfinish the artifact\n</objective>")],
			[expect.stringContaining("<objective>\nfinish the artifact\n</objective>")],
		]);
		expect(rebuiltHasReminders).toEqual([false, false]);
		expect(h.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 3 });
		expect(tokensAtCompaction[1]).toBeGreaterThan(tokensAtCompaction[0]);
		expect(requests[1]).toEqual(requests[0]);
	});

	it("#268: keeps the sent reminder anchor when a new marker follows compaction", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			tools: [requestedCompactionTool(sessionRef), createFauxIpythonTool(sessionRef)],
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction("checkpoint summary")],
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const requests: Context["messages"][] = [];
		const markers: unknown[][] = [];
		const capture = (context: Context) => {
			requests.push(structuredClone(context.messages));
			markers.push(
				h.session.messages.flatMap((message) =>
					message.role === "custom" && message.customType === "goal_context" ? [message.details] : [],
				),
			);
		};
		h.setResponses([
			goalDraftResponse(),
			fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" }),
			(context) => {
				capture(context);
				return fauxAssistantMessage("First step after compaction.");
			},
			(context) => {
				capture(context);
				h.session.setMeshFollowUpPending(true);
				return fauxAssistantMessage("Second step after compaction.");
			},
		]);

		await confirmCompactionGoal(h, "finish the artifact", 4);
		await h.session.waitForHeadlessIdle();

		expect(h.eventsOfType("compaction_end")).toMatchObject([{ reason: "requested", aborted: false }]);
		expect(markers).toEqual([[], [expect.objectContaining({ goalId: h.session.goalState.goalId })]]);
		const branch = readSavedSessionBranch(h.session.sessionFile!);
		const compaction = branch.map((entry) => entry.type).lastIndexOf("compaction");
		expect(
			branch
				.slice(compaction + 1)
				.flatMap((entry) =>
					entry.type === "custom_message" && entry.customType === "goal_context" ? [entry.details] : [],
				),
		).toEqual(markers[1]);
		expect(requests).toHaveLength(2);
		const [first, second] = requests;
		expect.soft(continuationReminders({ messages: first })).toEqual([expect.stringContaining("finish the artifact")]);
		expect.soft(continuationReminders({ messages: second })).toEqual(continuationReminders({ messages: first }));
		const firstWithoutReminder = first.filter((message) => !getMessageText(message).startsWith("[goal: "));
		expect(second.slice(0, firstWithoutReminder.length)).toEqual(firstWithoutReminder);
		expect(getMessageText(second.filter((message) => message.role === "user").at(-1))).toBe(
			continuationReminders({ messages: first })[0],
		);
	});

	it("#268: a new goal continuation leaves the previous reminder byte-identical", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			tools: [createFauxIpythonTool(sessionRef)],
			settings: { compaction: { enabled: false } },
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const requests: string[][] = [];
		let initialUsage = 0;
		let originalBytes: string | undefined;
		let originalId: string | undefined;
		h.setResponses([
			goalDraftResponse(),
			(context) => {
				requests.push(continuationReminders(context));
				initialUsage = restoreGoalState(h.sessionManager.getBranch()).tokensUsed;
				return fauxAssistantMessage("more work remains");
			},
			(context) => {
				requests.push(continuationReminders(context));
				const original = h.sessionManager
					.getBranch()
					.find((entry) => entry.type === "custom_message" && entry.customType === "goal_context");
				originalId = original?.id;
				originalBytes = JSON.stringify(original);
				return fauxAssistantMessage("Report: more work remains.");
			},
		]);
		await confirmCompactionGoal(h, "ship the artifact", 2);
		await h.session.waitForHeadlessIdle();
		expect(requests).toHaveLength(2);
		expect(initialUsage).toBeGreaterThan(0);
		expect(requests[0]).toEqual([expect.stringContaining("<objective>\nship the artifact\n</objective>")]);
		expect(requests[1]).toHaveLength(1);
		expect(requests[1][0]).toContain(requests[0][0]);
		expect(requests[1][0]).toContain("This is the final admitted goal turn");
		expect(originalId).toBeDefined();
		expect(JSON.stringify(h.sessionManager.getBranch().find((entry) => entry.id === originalId))).toBe(originalBytes);
		expect(h.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
	});

	it("#268: keeps the host-created goal reminder stable across a tool loop and history array replacement", async () => {
		const sessionRef: { current?: AgentSession } = {};
		const objective = "ship the artifact";
		const h = await createHarness({
			persistSession: true,
			tools: [bigTool, createFauxIpythonTool(sessionRef)],
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			extensionFactories: [
				extensionCompaction(),
				(pi) =>
					pi.on("context", ({ messages }) => ({
						messages: [userMessage("extension prefix", 1), ...messages],
					})),
			],
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		h.setResponses([fauxAssistantMessage("seed reply")]);
		await h.session.prompt("before the goal");
		await h.session.compact();
		const reminders: string[][] = [];
		const prefixes: string[][] = [];
		let stale: AgentMessage | undefined;
		const usage: number[] = [];
		const capture = (context: Context, response: AssistantMessage) => {
			usage.push(h.session.goalState.tokensUsed);
			reminders.push(continuationReminders(context));
			const texts = context.messages.map(getMessageText);
			prefixes.push(texts.slice(0, texts.indexOf(reminders.at(-1)![0]) + 1));
			return response;
		};
		h.setResponses([
			goalDraftResponse(),
			(context) => {
				const goal = h.session.goalState;
				stale = createGoalContextMessage(
					{
						...goal,
						contract: { ...goal.contract!, revision: "obsolete-revision" },
						objective: "obsolete goal",
					},
					"continuation",
				);
				h.session.agent.state.messages = [...structuredClone(h.session.messages), stale];
				return capture(context, fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" }));
			},
			(context) => capture(context, fauxAssistantMessage("Report: more work remains.")),
		]);
		await confirmCompactionGoal(h, objective, 2);
		await h.session.waitForHeadlessIdle();
		expect(usage).toHaveLength(2);
		expect(usage[1]).toBeGreaterThan(usage[0]);
		expect(reminders[0]).toEqual([expect.stringContaining("<objective>\nship the artifact\n</objective>")]);
		expect(reminders[1]).toEqual(reminders[0]);
		expect(getMessageText(stale!)).toContain("obsolete goal");
		expect(prefixes[1]).toEqual(prefixes[0]);
		expect(prefixes[0].slice(0, 2)).toEqual(["extension prefix", expect.stringContaining("auto compacted")]);
		expect(prefixes[0].at(-1)).toBe(reminders[0][0]);
	});

	it.each(["uncompacted", "compacted"])(
		"#268: reopens a stop-paused %s session and projects only on explicit resume",
		async (mode) => {
			const goal = { objective: "ship the artifact" };
			const original = await createHarness({
				persistSession: true,
				tools: [createFauxIpythonTool({})],
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [extensionCompaction()],
			});
			harnesses.push(original);
			original.setResponses([
				goalDraftResponse(),
				() => {
					original.session.requestAbort({ userStop: true });
					return fauxAssistantMessage("interrupted");
				},
			]);
			await confirmCompactionGoal(original, goal.objective, 2);
			await original.session.waitForIdle();
			expect(original.session.goalState.status).toBe("paused");
			if (mode === "compacted") {
				const { firstKeptEntryId } = await original.session.compact();
				const branch = original.sessionManager.getBranch();
				const reminder = branch.findIndex(
					(entry) => entry.type === "custom_message" && entry.customType === "goal_context",
				);
				expect(reminder).toBeGreaterThanOrEqual(0);
				expect(branch.findIndex((entry) => entry.id === firstKeptEntryId)).toBeGreaterThan(reminder);
			}
			const copy = join(original.tempDir, "goal-reopen.jsonl");
			fs.copyFileSync(original.sessionManager.getSessionFile()!, copy);
			const restored = await createHarness({ existingSessionFile: copy, tools: [createFauxIpythonTool({})] });
			harnesses.push(restored);
			expect(restored.session.goalState.status).toBe("paused");
			const visibleGoalReminder = restored.session.messages.find(
				(message) => message.role === "custom" && message.customType === "goal_context",
			);

			const reminders: string[][] = [];
			restored.setResponses([
				(context) => {
					reminders.push(continuationReminders(context));
					return fauxAssistantMessage("Ordinary reply.");
				},
				(context) => {
					reminders.push(continuationReminders(context));
					return fauxAssistantMessage("Report: remaining work and next step.");
				},
			]);
			await restored.session.prompt("ordinary input");
			await restored.session.waitForHeadlessIdle();
			expect(reminders).toEqual([[]]);
			expect(restored.session.goalState).toMatchObject({ status: "paused", turnsUsed: 1 });
			await restored.session.promptFromGoalEditor("/goal resume");
			await restored.session.waitForHeadlessIdle();
			expect(reminders).toEqual([[], [expect.stringContaining("<objective>\nship the artifact\n</objective>")]]);
			expect(restored.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
			if (mode === "compacted") expect(visibleGoalReminder).toBeUndefined();
			else expect(visibleGoalReminder).toMatchObject({ display: true });
		},
	);

	it("#268: continues without the other branch's goal after navigating to a compacted branch", async () => {
		const h = await createHarness({
			persistSession: true,
			tools: [createFauxIpythonTool({})],
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [extensionCompaction()],
		});
		harnesses.push(h);
		h.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		await h.session.prompt("first prompt");
		const forkPoint = h.sessionManager.getLeafId()!;
		await h.session.prompt("second prompt");
		await h.session.compact();
		const compacted = h.sessionManager.getLeafId()!;

		await h.session.navigateTree(forkPoint);
		h.setResponses([goalDraftResponse(), fauxAssistantMessage("Report: branch goal still pending.")]);
		await confirmCompactionGoal(h, "different branch objective", 1);
		await h.session.waitForHeadlessIdle();
		expect(h.session.messages.map(getMessageText)).toContainEqual(
			expect.stringContaining("different branch objective"),
		);

		await h.session.navigateTree(compacted);
		const requests: string[][] = [];
		h.setResponses([
			(context) => {
				requests.push(context.messages.map(getMessageText));
				return fauxAssistantMessage("ordinary reply");
			},
		]);
		await h.session.prompt("continue on this branch");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toEqual(expect.arrayContaining(["second reply", "continue on this branch"]));
		expect(
			requests[0].some((text) => text.startsWith("[goal: ") || text.includes("different branch objective")),
		).toBe(false);
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant" });
	});

	// Regression (BUG B): an assistant-text threshold stop reads as "task finished",
	// so an active goal must queue its continuation as a session input before compaction.
	it("e2e: an active goal keeps continuing after a successful threshold compaction", async () => {
		const harness = await createHarness({
			// Let a running goal continuation cross the threshold while staying below overflow.
			settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			persistSession: true,
			extensionFactories: [extensionCompaction()],
		});
		harnesses.push(harness);
		const savedTurns: Array<{ id: string | undefined; count: number | undefined }> = [];
		const largeStep = "x".repeat(3_500);
		harness.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "verify", kind: "artifact", path: "result" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			...["step one done", "step two done", "step three done", "Progress, remaining work and next step"].map(
				(step) => () => {
					const saved = readSavedGoal(harness);
					savedTurns.push({ id: saved.lastLogicalTurnId, count: saved.turnsUsed });
					return fauxAssistantMessage(`${step} ${largeStep}`);
				},
			),
		]);
		const confirmed = createDeferred();
		await harness.session.promptFromGoalEditor("/goal finish the task", undefined, {
			editor: async () =>
				JSON.stringify({ objective: "finish the task", doneCondition: "result exists", maxTurns: 4 }),
			confirm: async () => true,
			notify: () => {},
			settled: confirmed.resolve,
		});
		await confirmed.promise;
		await harness.session.waitForHeadlessIdle();
		const compactionReasons = harness.eventsOfType("compaction_start").map((event) => event.reason);
		expect(compactionReasons).toContain("threshold");
		expect(compactionReasons).not.toContain("overflow");
		expect(harness.eventsOfType("compaction_end").find((event) => event.result)?.result).toBeDefined();
		expect(savedTurns.map(({ count }) => count)).toEqual([1, 2, 3, 4]);
		expect(new Set(savedTurns.map(({ id }) => id)).size).toBe(4);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.session.goalState.status).toBe("limit_reached");
	});

	it.each([
		["#268: aborting an automatic threshold compaction", false],
		["peterkc/prime-agent#824: aborting a threshold compaction that is already saved", true],
	])("%s does not spend the pending turn", async (_name, saved) => {
		const sessionRef: { current?: AgentSession } = {};
		const beforeAbort: Array<{ queued: number; continuations: number }> = [];
		let compactionCount = 0;
		const h = await createHarness({
			persistSession: true,
			tools: [requestedCompactionTool(sessionRef), createFauxIpythonTool(sessionRef)],
			settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						const session = sessionRef.current!;
						if (++compactionCount === 2) {
							beforeAbort.push({
								queued: session.queuedActionCount,
								continuations: session.goalState.continuationsUsed,
							});
							if (!saved) {
								session.abortCompaction();
								return { cancel: true };
							}
						}
						return {
							compaction: {
								summary: "checkpoint summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
					pi.on("session_compact", () => {
						if (saved && compactionCount === 2) sessionRef.current!.abortCompaction();
					});
				},
			],
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const continueAgent = vi.spyOn(h.session.agent, "continue");
		const savedAtProvider: Array<ReturnType<typeof restoreGoalState>> = [];
		h.setResponses([
			goalDraftResponse(),
			fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" }),
			(context) => {
				savedAtProvider.push(readSavedGoal(h));
				expect(continuationReminders(context)).toEqual([expect.stringContaining("finish the artifact")]);
				return fauxAssistantMessage(`The work is incomplete. ${"x".repeat(9_000)}`);
			},
		]);

		await confirmCompactionGoal(h, "finish the artifact", 4);
		await h.session.waitForHeadlessIdle();

		expect(continueAgent).toHaveBeenCalledTimes(1);
		expect(h.eventsOfType("compaction_end")).toMatchObject([
			{ reason: "requested", aborted: false, result: expect.objectContaining({ summary: "checkpoint summary" }) },
			{ reason: "threshold", aborted: !saved },
		]);
		expect(h.faux.state.callCount).toBe(3);
		expect(h.session.queuedActionCount).toBe(0);
		expect(savedAtProvider).toMatchObject([
			{ status: "active", turnsUsed: 2, lastLogicalTurnId: expect.any(String) },
		]);
		const [started] = savedAtProvider;
		expect.soft(beforeAbort).toEqual([{ queued: 1, continuations: started.continuationsUsed }]);
		expect.soft(readSavedGoal(h)).toMatchObject({
			status: "active",
			lastLogicalTurnId: started.lastLogicalTurnId,
			continuationsUsed: started.continuationsUsed,
			turnsUsed: 2,
		});
	});

	it("#268: headless threshold compaction does not hand a capped goal to autonomous work", async () => {
		const h = await createHarness({
			settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			persistSession: true,
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [extensionCompaction()],
		});
		harnesses.push(h);
		h.setResponses([
			goalDraftResponse(),
			fauxAssistantMessage(`The work is incomplete. ${"x".repeat(9_000)}`),
			fauxAssistantMessage("Unexpected autonomous request."),
		]);
		await confirmCompactionGoal(h, "finish the artifact", 1);
		await h.session.waitForHeadlessIdle();
		expect(h.eventsOfType("compaction_end").some((event) => event.reason === "threshold" && event.result)).toBe(true);
		expect(h.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 1 });
		expect(h.faux.state.callCount).toBe(2);
		expect(h.session.getAutonomousStatus().continuationsUsed).toBe(0);

		h.setResponses([
			fauxAssistantMessage("Ordinary work is incomplete."),
			fauxAssistantMessage("Ordinary follow-up."),
		]);
		await h.session.prompt("Check the unrelated draft");
		await h.session.waitForHeadlessIdle();
		expect(h.faux.state.callCount).toBe(4);
		expect(h.session.getAutonomousStatus().continuationsUsed).toBe(1);
		expect(h.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 1 });
	});

	it.each(["exclusive", "cancelled"] as const)(
		"handles a confirmed goal's %s threshold successor",
		async (outcome) => {
			const sessionRef: { current?: AgentSession } = {};
			const h = await createHarness({
				...thresholdOptions,
				persistSession: true,
				tools: [createFauxIpythonTool(sessionRef)],
				...(outcome === "exclusive" ? { autonomous: { enabled: true, maxContinuations: 5 } } : {}),
			});
			harnesses.push(h);
			sessionRef.current = h.session;
			const held = createDeferred();
			const release = createDeferred();
			h.setResponses([
				goalDraftResponse(),
				async () => {
					held.resolve();
					await release.promise;
					return fauxAssistantMessage("Stop the fixture.", { stopReason: "aborted" });
				},
			]);
			const internals = internalsOf(h);
			await confirmCompactionGoal(h, "finish the task", 3);
			await held.promise;
			try {
				const savedMessages = h.session.agent.state.messages;
				const context = midToolLoopContext(h);
				try {
					expect(await internals._shouldStopAfterTurn(context)).toBe(true);
					expect(internals._continueAfterThresholdCompaction).toBe(true);
					expect(h.session.queuedActionCount).toBe(1);
					expect(h.session.goalState).toMatchObject({ continuationsUsed: 0, turnsUsed: 1 });
					if (outcome === "exclusive") {
						expect(h.session.getAutonomousStatus().continuationsUsed).toBe(0);
					} else {
						vi.spyOn(internals, "_performCompaction").mockRejectedValue(new Error("Compaction cancelled"));
						await internals._runAutoCompaction("threshold", false);
						expect(h.eventsOfType("compaction_end")).toEqual([expect.objectContaining({ aborted: true })]);
						expect(h.session.queuedActionCount).toBe(0);
						expect(h.session.goalState).toMatchObject({ continuationsUsed: 0, turnsUsed: 1 });
						expect(await internals._shouldStopAfterTurn(context)).toBe(true);
						expect(h.session.queuedActionCount).toBe(1);
						expect(h.session.goalState).toMatchObject({ continuationsUsed: 0, turnsUsed: 1 });
					}
				} finally {
					h.session.agent.state.messages = savedMessages;
				}
			} finally {
				h.session.requestAbort({ userStop: true });
				release.resolve();
				await h.session.waitForSessionInputIdle();
			}
		},
	);

	describe("compact skill host requests", () => {
		it.each([
			{ name: "auto-compaction enabled", compaction: { keepRecentTokens: 1 } },
			{ name: "auto-compaction disabled", compaction: { enabled: false, keepRecentTokens: 1 } },
		])("schedules compact.run and compacts at the turn boundary with $name", async ({ compaction }) => {
			const harness = await createHarness({
				settings: { compaction },
				extensionFactories: [extensionCompaction("requested summary")],
			});
			harnesses.push(harness);
			await harness.session.prompt("one");
			await harness.session.prompt("two");

			setStreaming(harness, true);
			const runResult = harness.session.handleCompactHostRequest("compact.run", {
				instructions: "keep the plan",
			});
			setStreaming(harness, false);
			expect(runResult.scheduled).toBe(true);
			expect(harness.session.handleCompactHostRequest("compact.status").scheduled).toBe(true);

			const internals = internalsOf(harness);
			// The request stops the loop at the turn boundary, then compacts there.
			await expect(
				internals._shouldStopAfterTurn({ message: createAssistant(harness) } as ShouldStopAfterTurnContext),
			).resolves.toBe(true);
			const compacted = await internals._checkCompaction(createAssistant(harness));

			expect(compacted).toBe("no-retry"); // no retry needed
			expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(harness.eventsOfType("compaction_start").at(-1)).toMatchObject({
				reason: "requested",
				customInstructions: "keep the plan",
			});
			expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({ reason: "requested" });
			expect(harness.session.handleCompactHostRequest("compact.status").scheduled).toBe(false);
		});

		it.each([
			{ name: "turn boundary", skipAbortedCheck: true },
			{ name: "pre-prompt path", skipAbortedCheck: false },
		])("drops a pending requested compaction on the $name after an abort", async ({ skipAbortedCheck }) => {
			const harness = await createHarness({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [extensionCompaction("requested summary")],
			});
			harnesses.push(harness);
			await harness.session.prompt("one");
			await harness.session.prompt("two");

			setStreaming(harness, true);
			expect(harness.session.handleCompactHostRequest("compact.run").scheduled).toBe(true);
			setStreaming(harness, false);

			const compacted = await internalsOf(harness)._checkCompaction(
				createAssistant(harness, { stopReason: "aborted" }),
				skipAbortedCheck,
			);

			expect(compacted).toBe("no-retry");
			expect(harness.session.handleCompactHostRequest("compact.status").scheduled).toBe(false);
			expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
		});

		it.each([
			{
				name: "there is nothing to compact",
				options: {} as HarnessOptions,
				prompts: ["one"],
				streaming: true,
				expected: { scheduled: false, reason: "session is too short to compact" },
			},
			{
				name: "no turn is active",
				options: {
					settings: { compaction: { keepRecentTokens: 1 } },
					extensionFactories: [extensionCompaction("requested summary")],
				} as HarnessOptions,
				prompts: ["one", "two"],
				streaming: false,
				expected: { scheduled: false, reason: expect.stringContaining("no active turn") },
			},
		])("rejects compact.run when $name", async ({ options, prompts, streaming, expected }) => {
			const harness = await createHarness(options);
			harnesses.push(harness);
			for (const prompt of prompts) {
				await harness.session.prompt(prompt);
			}

			setStreaming(harness, streaming);
			const result = harness.session.handleCompactHostRequest("compact.run");
			setStreaming(harness, false);

			expect(result).toMatchObject(expected);
			const status = harness.session.handleCompactHostRequest("compact.status");
			expect(status.scheduled).toBe(false);
			expect(status.context_window).not.toBeNull();
		});

		it("prioritizes overflow recovery over a pending requested compaction", async () => {
			vi.useFakeTimers();
			const harness = await createHarness({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [extensionCompaction("requested summary")],
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			await harness.session.prompt("one");
			await harness.session.prompt("two");

			setStreaming(harness, true);
			expect(
				harness.session.handleCompactHostRequest("compact.run", { instructions: "keep the todo list" }).scheduled,
			).toBe(true);
			setStreaming(harness, false);

			const continueSpy = vi.spyOn(harness.session.agent, "continue").mockResolvedValue();
			const overflow = createAssistant(harness, { stopReason: "error", errorMessage: "prompt is too long" });
			const compacted = await internalsOf(harness)._checkCompaction(overflow);
			await vi.advanceTimersByTimeAsync(100);

			expect(compacted).toBe("retry");
			// The overflow run consumes the request, including its instructions.
			expect(harness.eventsOfType("compaction_start").at(-1)).toMatchObject({
				reason: "overflow",
				customInstructions: "keep the todo list",
			});
			expect(harness.session.handleCompactHostRequest("compact.status").scheduled).toBe(false);
			expect(continueSpy).toHaveBeenCalled();
		});

		it("resumes the loop when a requested compaction is skipped", async () => {
			vi.useFakeTimers();
			const harness = await createHarness();
			harnesses.push(harness);
			await harness.session.prompt("one");

			const internals = internalsOf(harness);
			internals._pendingRequestedCompaction = {};
			harness.session.agent.followUp({
				role: "custom",
				customType: "test",
				content: [{ type: "text", text: "queued" }],
				display: false,
				timestamp: Date.now(),
			});
			const continueSpy = vi.spyOn(harness.session.agent, "continue").mockResolvedValue();

			const compacted = await internals._checkCompaction(createAssistant(harness));
			await vi.advanceTimersByTimeAsync(100);

			expect(compacted).toBe("no-retry");
			expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toContain("skipped");
			expect(continueSpy).toHaveBeenCalledTimes(1);
		});

		it.each([
			{ name: "fails", cancel: true, stillScheduled: true },
			{ name: "succeeds", cancel: false, stillScheduled: false },
		])(
			"pending requested compaction survives ($stillScheduled) when manual compaction $name",
			async ({ cancel, stillScheduled }) => {
				const harness = await createHarness({
					settings: { compaction: { keepRecentTokens: 1 } },
					extensionFactories: [
						cancel
							? (pi) => {
									pi.on("session_before_compact", async () => ({ cancel: true }));
								}
							: extensionCompaction("requested summary"),
					],
				});
				harnesses.push(harness);
				await harness.session.prompt("one");
				await harness.session.prompt("two");

				setStreaming(harness, true);
				expect(harness.session.handleCompactHostRequest("compact.run").scheduled).toBe(true);
				setStreaming(harness, false);

				if (cancel) {
					await expect(harness.session.compact()).rejects.toThrow("Compaction cancelled");
				} else {
					await harness.session.compact();
				}

				expect(harness.session.handleCompactHostRequest("compact.status").scheduled).toBe(stillScheduled);
			},
		);

		it("is gated by the compaction.agentCallable setting", async () => {
			const harness = await createHarness({ settings: { compaction: { agentCallable: false } } });
			harnesses.push(harness);

			expect(() => harness.session.handleCompactHostRequest("compact.run")).toThrow(
				"the compact skill is disabled in this session",
			);
		});
	});
});

describe("AgentSession compaction regressions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("ENG-6011: retries a token-rate-limit rejection without compacting", async () => {
		const harness = await createHarness({
			models: [{ id: "litellm-fixture", contextWindow: 262144, maxTokens: 8192 }],
			settings: {
				autoRefine: { enabled: false },
				compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 50 },
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Earlier findings recorded.")]);
		await harness.session.prompt("Earlier context. ".repeat(100));
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit: too many tokens" }),
			fauxAssistantMessage("Recovered after rate limit."),
		]);

		await harness.session.prompt("Continue the task.");

		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(1);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("Recovered after rate limit.");
		expect(harness.faux.state.callCount).toBe(3);
	});

	it.each(["unsafe-root", "permission"])(
		"%s rotation-temp cleanup diagnoses once without blocking runtime creation",
		async (kind) => {
			const harness = await createHarness({ persistSession: true });
			harnesses.push(harness);
			harness.sessionManager.appendMessage(userMsg("hello"));
			harness.sessionManager.appendMessage(assistantMsg("reply"));
			const path = harness.sessionManager.getSessionFile()!;
			const outside = join(harness.tempDir, "outside");
			mkdirSync(outside);
			const archiveRoot = join(harness.sessionManager.getSessionDir(), "archive");
			if (kind === "unsafe-root") symlinkSync(outside, archiveRoot);
			else mkdirSync(join(archiveRoot, harness.sessionManager.getSessionId()), { recursive: true });
			const warning = vi.spyOn(console, "error").mockImplementation(() => {});
			const services = await createAgentSessionServices({
				cwd: harness.tempDir,
				agentDir: process.env[ENV_AGENT_DIR]!,
				authStorage: harness.authStorage,
				settingsManager: harness.settingsManager,
				modelRegistry: harness.session.modelRegistry,
				telemetryDisabled: true,
				resourceLoaderOptions: { noExtensions: true },
			});
			const lease = acquireSessionLease(path, services.agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" });
			const reader =
				kind === "permission"
					? vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
							throw Object.assign(new Error("injected EACCES"), { code: "EACCES" });
						})
					: undefined;
			syncBuiltinESMExports();
			try {
				const runtime = new AgentSessionRuntime(
					harness.session,
					services,
					async () => {
						throw new Error("no replacement");
					},
					[],
					undefined,
					undefined,
					undefined,
					lease,
				);
				expect(runtime.session).toBe(harness.session);
				expect(warning).toHaveBeenCalledTimes(1);
				expect(warning).toHaveBeenCalledWith(expect.stringContaining("temp cleanup skipped"));
				if (kind === "unsafe-root")
					expect(() => sessionArchivePath(path, harness.sessionManager.getSessionId(), 0)).toThrow(/symlink/);
				else expect(reader).toHaveBeenCalledTimes(1);
				await runtime.dispose();
			} finally {
				reader?.mockRestore();
				syncBuiltinESMExports();
				lease?.release();
				services.mcpManager.dispose();
				warning.mockRestore();
			}
		},
	);
	it("#3688: clears branch summary state when session_before_tree cancels navigation", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_tree", () => ({ cancel: true }));
				},
			],
		});
		harnesses.push(harness);
		const targetId = harness.sessionManager.appendMessage(userMsg("first"));
		harness.sessionManager.appendMessage(assistantMsg("reply"));
		const currentLeafId = harness.sessionManager.appendMessage(userMsg("second"));
		expect(harness.sessionManager.getLeafId()).toBe(currentLeafId);

		const result = await harness.session.navigateTree(targetId, { summarize: false });

		expect(result).toEqual({ cancelled: true });
		expect(harness.session.isCompacting).toBe(false);
		expect(harness.sessionManager.getLeafId()).toBe(currentLeafId);
	});
});
