import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	recordStreamFailure,
	type TextContent,
	type Usage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionMessage } from "../src/core/agent-messages.js";
import { AgentSession } from "../src/core/agent-session.js";
import type { CreateAgentSessionRuntimeFactory } from "../src/core/agent-session-runtime.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import * as compaction from "../src/core/compaction/compaction.js";
import { BASH_ACTIVITY_DISPLAY_MIME, ReplKernelManager } from "../src/core/kernel/index.js";
import { convertToLlm } from "../src/core/messages.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { createRlmCollectHostHandler } from "../src/core/rlm-runtime.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { IpythonKernelProvisioner } from "../src/core/tools/ipython.js";
import type { ActiveSessionState } from "../src/modes/daemon/active-session-state.js";
import { AgentDaemon } from "../src/modes/daemon/daemon-mode.js";
import { getCodingAgentFixtureModel } from "./fixture-models.js";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

const model = getCodingAgentFixtureModel("anthropic", "claude-sonnet-4-5");

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function userText(context: Context): string {
	const last = context.messages.at(-1);
	if (!last || last.role !== "user") return "";
	if (typeof last.content === "string") return last.content;
	return last.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function usage(input = 7, output = 3): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input, output, cacheRead: 0, cacheWrite: 0, total: input + output },
	};
}

function streamAnswer(
	text: string,
	options: { error?: string; tool?: string; safeguard?: boolean; overloaded?: boolean; retryAfterMs?: number } = {},
): ReturnType<typeof createAssistantMessageEventStream> {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: options.tool
				? [{ type: "toolCall", id: "blocking-tool-call", name: options.tool, arguments: {} }]
				: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: usage(),
			stopReason: options.error ? "error" : options.tool ? "toolUse" : "stop",
			errorMessage: options.error,
			timestamp: Date.now(),
		};
		if (options.safeguard) {
			const error = Object.assign(new Error(options.error), {
				error: { type: "api_error", message: options.error },
			});
			recordStreamFailure(model, message, error);
		}
		if (options.overloaded || options.retryAfterMs !== undefined) {
			message.diagnostics = [
				{
					type: "provider_stream_failure",
					timestamp: Date.now(),
					details: options.overloaded
						? { kind: "overloaded", status: 529 }
						: { kind: "rate_limit", status: 429, retryAfterMs: options.retryAfterMs },
				},
			];
		}
		if (options.error) stream.push({ type: "error", reason: "error", error: message });
		else stream.push({ type: "done", reason: options.tool ? "toolUse" : "stop", message });
	});
	return stream;
}

describe("rlm.collect typed fan-in", () => {
	let tempDir: string;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-rlm-collect-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		session?.dispose();
		session = undefined;
		rmSync(tempDir, { recursive: true, force: true });
	});

	function makeSession(
		options: Partial<
			Pick<
				ConstructorParameters<typeof AgentSession>[0],
				"agentMessageController" | "subagentRuntimeHost" | "rlmSessionDir" | "rlmDepth" | "sessionManager"
			>
		> = {},
	): AgentSession {
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const agent = new Agent({
			convertToLlm,
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "", tools: [], thinkingLevel: "off" },
			streamFn: (_model, context) => streamAnswer(`child answer: ${userText(context)}`),
		});
		return new AgentSession({
			...options,
			agent,
			sessionManager: options.sessionManager ?? SessionManager.create(tempDir, join(tempDir, "sessions")),
			settingsManager: SettingsManager.create(tempDir, tempDir),
			cwd: tempDir,
			modelRegistry: ModelRegistry.create(authStorage, join(tempDir, "models.json")),
			resourceLoader: createTestResourceLoader(),
		});
	}

	function makeParent(): AgentSession {
		session = makeSession();
		return session;
	}

	/** Register a daemon-hydrated run-less child under `name`, as the daemon does. */
	function registerRunlessChild(root: AgentSession, childId: string, name: string): AgentSession {
		const retainedChild = makeSession({ rlmSessionDir: join(tempDir, childId) });
		session = root;
		retainedChild.setSessionName(name);
		expect(root.registerRlmChildSession(childId, retainedChild)).toBe(true);
		return retainedChild;
	}

	function parentFollowUp(parent: AgentSession, child: AgentSession, id = "follow-up") {
		return createAgentSessionMessage({
			id,
			source: "agent_message",
			message: id,
			from: { sessionId: parent.sessionId },
			fromRelationship: "parent",
			target: { activeSessionId: "worker-active", sessionId: child.sessionId },
		});
	}

	async function settledChild(parent: AgentSession, name = "worker") {
		const { rlm_child_id: id } = await parent.runRlmChild("first task", { name });
		await parent.collectRlmChildren([id], 10_000);
		const child = parent.getRlmChildSession(id);
		if (!child) throw new Error("Expected the spawned child session");
		return { id, child };
	}

	function gateAnswer(child: AgentSession) {
		const started = deferred<void>();
		const reply = deferred<ReturnType<typeof streamAnswer>>();
		child.agent.streamFn = () => {
			started.resolve();
			return reply.promise;
		};
		return { started: started.promise, finish: reply.resolve };
	}

	async function sendFollowUp(parent: AgentSession, child: AgentSession, id?: string) {
		const message = parentFollowUp(parent, child, id);
		await child.acceptAgentMessagePrompt(message.content, { customMessage: message, streamingBehavior: "followUp" });
	}

	function childNotices(parent: AgentSession) {
		return parent.messages.filter(isChildNotice);
	}

	function isChildNotice(message: AgentSession["messages"][number]) {
		return (
			message.role === "custom" &&
			(message.customType === "rlm_child_failure" || message.customType === "rlm_child_terminal_notice")
		);
	}

	const firstRunError = "Provider could not complete the request";
	const safeguardError = "API Error: Model safeguards flagged this session";

	async function expectFirstRunFailure(parent: AgentSession, id: string, error: string) {
		await parent.waitForRlmQuiescence();
		expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ rlm_child_id: id, status: "error" }]);
		expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
			{ status: "error", settled: true, error },
		]);
		expect(childNotices(parent)).toMatchObject([
			{ customType: "rlm_child_failure", content: expect.stringContaining(error), details: { childId: id, error } },
		]);
	}

	it.each([
		{ name: "a plain provider error", retry: false, calls: 1, error: firstRunError },
		{ name: "an exhausted retry", retry: true, calls: 2, error: "Provider overloaded" },
		{ name: "a safeguard block without retry", retry: true, calls: 1, error: safeguardError },
	])("peterkc/prime-agent#426 reports $name on the first run", async ({ retry, calls, error }) => {
		const parent = makeParent();
		parent.settingsManager.applyOverrides({
			retry: { enabled: retry, maxRetries: 1, baseDelayMs: 1, provider: { waitForUsage: { enabled: false } } },
		});
		let requests = 0;
		parent.agent.streamFn = (_model, context) => {
			if (!userText(context).includes("spawn task")) return streamAnswer("notice consumed");
			requests++;
			return streamAnswer("", { error, safeguard: error === safeguardError });
		};
		const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
		await expectFirstRunFailure(parent, id, error);
		expect(requests).toBe(calls);
	});

	it.each(["retry", "compaction", "backup"])(
		"peterkc/prime-agent#426 completes after first-run %s recovery",
		async (mode) => {
			const parent = makeParent();
			const backup = getCodingAgentFixtureModel("anthropic", "claude-haiku-4-5");
			parent.settingsManager.applyOverrides({
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
				compaction: { enabled: mode === "compaction", keepRecentTokens: 1 },
				...(mode === "backup" ? { providerBackupModel: `anthropic/${backup.id}` } : {}),
			});
			const available = vi.spyOn(parent.modelRegistry, "getAvailable").mockReturnValue([model, backup]);
			const summarize = vi.spyOn(compaction, "compact").mockImplementation(async (preparation) => ({
				summary: "compacted spawn history",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			}));
			const requests: string[] = [];
			parent.agent.streamFn = (requestModel, context) => {
				if (userText(context).includes("[child-")) return streamAnswer("notice consumed");
				requests.push(requestModel.id);
				return requests.length === 1
					? streamAnswer("partial answer", {
							error: mode === "compaction" ? "prompt is too long" : "Provider overloaded",
							overloaded: mode === "backup",
						})
					: streamAnswer("recovered");
			};
			try {
				const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
				await parent.waitForRlmQuiescence();
				expect(requests).toEqual([model.id, mode === "backup" ? backup.id : model.id]);
				expect(summarize).toHaveBeenCalledTimes(mode === "compaction" ? 1 : 0);
				expect((await parent.listRlmSubagents()).subagents).toMatchObject([
					{ rlm_child_id: id, status: "completed" },
				]);
				expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
					{ status: "done", settled: true, answer_preview: "recovered", error: undefined },
				]);
				expect(childNotices(parent)).toMatchObject([{ details: { kind: "completed_without_reply" } }]);
			} finally {
				available.mockRestore();
				summarize.mockRestore();
			}
		},
	);

	it("peterkc/prime-agent#426 clears the first-run overflow when the user stops the continuation", async () => {
		const parent = makeParent();
		parent.settingsManager.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 1 } });
		const started = deferred<void>();
		const reply = deferred<ReturnType<typeof streamAnswer>>();
		const overflow = () => streamAnswer("partial answer", { error: "prompt is too long" });
		const summarize = vi.spyOn(compaction, "compact").mockImplementation(async (preparation) => ({
			summary: "compacted spawn history",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		let requests = 0;
		parent.agent.streamFn = (_model, context) => {
			if (userText(context).includes("[child-")) return streamAnswer("notice consumed");
			if (++requests > 1) return streamAnswer("unexpected continuation");
			started.resolve();
			return reply.promise;
		};
		try {
			const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
			await started.promise;
			const child = parent.getRlmChildSession(id);
			if (!child) throw new Error("Expected the spawned child session");
			let compacted = false;
			const unsubscribe = child.subscribe((event) => {
				if (event.type === "compaction_end" && event.result && event.willRetry) compacted = true;
			});
			const unsubscribeCheckpoint = child.subscribeSessionInputCheckpoint(() => {
				if (compacted && !child.isUserStopped && child.unfinishedActionCount === 0) {
					child.requestAbort({ userStop: true });
				}
			});
			try {
				reply.resolve(overflow());
				const result = await parent.collectRlmChildren([id], 10_000);
				await parent.waitForRlmQuiescence();
				expect(child.isUserStopped).toBe(true);
				expect(requests).toBe(1);
				expect(result.results).toMatchObject([{ status: "done", settled: true, error: undefined }]);
				expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "completed" }]);
				expect(childNotices(parent)).toMatchObject([{ details: { kind: "completed_without_reply" } }]);
			} finally {
				unsubscribeCheckpoint();
				unsubscribe();
			}
		} finally {
			reply.resolve(overflow());
			try {
				await parent.waitForRlmQuiescence();
			} finally {
				summarize.mockRestore();
			}
		}
	});

	it.each(["rejected retry", "user stop during retry"])(
		"peterkc/prime-agent#426 handles a first-run %s",
		async (mode) => {
			const parent = makeParent();
			parent.settingsManager.applyOverrides({
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { waitForUsage: { enabled: false } } },
			});
			const started = deferred<void>();
			const reply = deferred<ReturnType<typeof streamAnswer>>();
			parent.agent.streamFn = (_model, context) => {
				if (!userText(context).includes("spawn task")) return streamAnswer("notice consumed");
				started.resolve();
				return reply.promise;
			};
			const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
			await started.promise;
			const child = parent.getRlmChildSession(id);
			if (!child) throw new Error("Expected the spawned child session");
			const retryStarted = deferred<void>();
			const retryError = new Error("Could not start the retry");
			const unsubscribe = child.subscribe((event) => {
				if (event.type === "auto_retry_start") retryStarted.resolve();
			});
			const resume = vi.spyOn(child.agent, "continue").mockRejectedValueOnce(retryError);
			try {
				reply.resolve(streamAnswer("", { error: "Provider overloaded" }));
				await retryStarted.promise;
				if (mode === "rejected retry") {
					await expectFirstRunFailure(parent, id, retryError.message);
					expect(resume).toHaveBeenCalledTimes(1);
				} else {
					await child.abort({ userStop: true });
					await parent.waitForRlmQuiescence();
					expect(child.isUserStopped).toBe(true);
					expect(resume).not.toHaveBeenCalled();
					expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
						{ status: "done", settled: true, error: undefined },
					]);
					expect(childNotices(parent)).toMatchObject([{ details: { kind: "completed_without_reply" } }]);
				}
			} finally {
				unsubscribe();
				resume.mockRestore();
			}
		},
	);

	it.each([undefined, "Follow-up provider error"])(
		"peterkc/prime-agent#426 updates live status after a failed first run and follow-up result %s",
		async (followUpError) => {
			const parent = makeParent();
			parent.settingsManager.setRetryEnabled(false);
			parent.agent.streamFn = (_model, context) =>
				userText(context).includes("spawn task")
					? streamAnswer("", { error: firstRunError })
					: streamAnswer("notice consumed");
			const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
			await expectFirstRunFailure(parent, id, firstRunError);
			const child = parent.getRlmChildSession(id);
			if (!child) throw new Error("Expected the failed child session to remain addressable");
			const gate = gateAnswer(child);
			await sendFollowUp(parent, child);
			await gate.started;
			const collect = parent.collectRlmChildren([id], 10_000);
			try {
				expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "running" }]);
			} finally {
				gate.finish(streamAnswer("follow-up result", { error: followUpError }));
				await collect;
			}
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([
				{ status: followUpError ? "error" : "completed" },
			]);
			expect((await collect).results).toMatchObject([
				{ status: followUpError ? "error" : "done", settled: true, error: followUpError },
			]);
			expect(childNotices(parent)).toMatchObject([{ details: { childId: id, error: firstRunError } }]);
		},
	);

	it("peterkc/prime-agent#426 does not report a parked first turn as a failure before or after the quota wake", async () => {
		const parent = makeParent();
		const resetMs = 3_600_000;
		parent.settingsManager.applyOverrides({
			retry: {
				enabled: true,
				provider: { waitForUsage: { enabled: true, maxWaitMs: 1_000, pauseUntilReset: true, maxPauseMs: 2_000 } },
			},
		});
		const wake = deferred<void>();
		parent.agent.streamFn = (_model, context) => {
			const prompt = userText(context);
			if (prompt.includes("spawn task")) {
				return streamAnswer("", { error: "429 You have hit your ChatGPT usage limit", retryAfterMs: resetMs });
			}
			if (!prompt.includes("[child-")) wake.resolve();
			return streamAnswer("resumed");
		};
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		try {
			const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
			await parent.waitForRlmQuiescence();
			const child = parent.getRlmChildSession(id);
			if (!child) throw new Error("Expected the parked child session");
			expect(child.isQuotaParked).toBe(true);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "completed" }]);
			expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
				{ status: "done", error: undefined },
			]);
			await vi.advanceTimersByTimeAsync(2_000);
			await wake.promise;
			await parent.waitForRlmQuiescence();
			expect(child.isQuotaParked).toBe(false);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "completed" }]);
			expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
				{ status: "done", settled: true, error: undefined, answer_preview: "resumed" },
			]);
			expect(childNotices(parent)).toMatchObject([{ details: { kind: "completed_without_reply" } }]);
		} finally {
			vi.useRealTimers();
		}
	});

	async function checkFirstRunQuotaWake(appendError?: Error) {
		const parent = makeParent();
		const pauseMs = 2_000;
		parent.settingsManager.applyOverrides({
			retry: {
				enabled: true,
				maxRetries: appendError ? 1 : 0,
				baseDelayMs: 10,
				provider: { waitForUsage: { enabled: true, maxWaitMs: 1_000, pauseUntilReset: true, maxPauseMs: pauseMs } },
			},
		});
		const started = deferred<void>();
		const reply = deferred<ReturnType<typeof streamAnswer>>();
		const wakeError = appendError ? safeguardError : "Quota wake probe failed";
		let probes = 0;
		let probeStarted = deferred<void>();
		parent.agent.streamFn = (_model, context) => {
			const prompt = userText(context);
			if (prompt.includes("spawn task")) {
				started.resolve();
				return reply.promise;
			}
			if (prompt.includes("<provider_quota_resumed>")) {
				probes++;
				if (appendError && probes === 1) {
					return streamAnswer("", { error: "Provider overloaded", overloaded: true });
				}
				probeStarted.resolve();
				return streamAnswer("", { error: wakeError, safeguard: Boolean(appendError) });
			}
			return streamAnswer("notice consumed");
		};
		const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
		const quotaError = () =>
			streamAnswer("", { error: "429 You have hit your ChatGPT usage limit", retryAfterMs: 3_600_000 });
		let releaseBackgroundWork = () => {};
		try {
			await started.promise;
			const child = parent.getRlmChildSession(id);
			if (!child) throw new Error("Expected the spawned child session");
			// Keep the first run unsettled without launching a Python kernel.
			const { _ipythonKernelProvisioner: provisioner } = child as unknown as {
				_ipythonKernelProvisioner: IpythonKernelProvisioner;
			};
			const start = vi.spyOn(ReplKernelManager.prototype, "start").mockResolvedValue(undefined);
			const restore = vi.spyOn(ReplKernelManager.prototype, "restoreState").mockResolvedValue(null);
			const execute = vi.spyOn(ReplKernelManager.prototype, "execute").mockResolvedValue({
				status: "ok",
				stdout: "",
				stderr: "",
				durationMs: 0,
			});
			let manager: Awaited<ReturnType<IpythonKernelProvisioner["ensure"]>>;
			try {
				manager = await provisioner.ensure();
			} finally {
				start.mockRestore();
				restore.mockRestore();
				execute.mockRestore();
			}
			const deliverBashActivity = (active: boolean) =>
				(manager as unknown as { handleEvent(event: Record<string, unknown>): void }).handleEvent({
					event: "display",
					data: { [BASH_ACTIVITY_DISPLAY_MIME]: { id: "a".repeat(32), pid: 42, active } },
				});
			releaseBackgroundWork = () => deliverBashActivity(false);
			deliverBashActivity(true);
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
			reply.resolve(quotaError());
			await child.waitForIdle();
			expect(child.isQuotaParked).toBe(true);
			if (appendError) {
				const { appendCustomEntry } = child.sessionManager;
				const append = vi.spyOn(child.sessionManager, "appendCustomEntry").mockImplementation(function (
					this: SessionManager,
					type,
					data,
				) {
					if (type === "provider_quota_resume") throw appendError;
					return appendCustomEntry.call(this, type, data);
				});
				const retryStarted = deferred<number>();
				const retryErrors: (string | undefined)[] = [];
				const unsubscribe = child.subscribe((event) => {
					if (event.type === "auto_retry_start") retryStarted.resolve(event.delayMs);
					if (event.type === "auto_retry_end") retryErrors.push(event.finalError);
				});
				try {
					await vi.advanceTimersByTimeAsync(pauseMs);
					const delay = await retryStarted.promise;
					expect(child.isRetrying).toBe(true);
					await vi.advanceTimersByTimeAsync(delay + 1);
					await probeStarted.promise;
					await child.agent.waitForIdle();
					await expect(child.waitForAgentEventPublication()).rejects.toBe(appendError);
					expect(child.isRetrying).toBe(false);
					expect(retryErrors).toEqual([wakeError]);
				} finally {
					unsubscribe();
					child.abortRetry();
					try {
						await child.waitForSessionInputIdle();
					} finally {
						append.mockRestore();
					}
				}
			} else {
				for (const delay of [pauseMs, 60_000, 60_000, 60_000]) {
					expect(child.isQuotaParked).toBe(true);
					probeStarted = deferred<void>();
					await vi.advanceTimersByTimeAsync(delay);
					await probeStarted.promise;
					await child.waitForIdle();
				}
				expect(probes).toBe(4);
				expect(child.isQuotaParked).toBe(false);
				expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
					{ status: "running", settled: false },
				]);
			}
		} finally {
			reply.resolve(quotaError());
			releaseBackgroundWork();
			vi.useRealTimers();
			await parent.collectRlmChildren([id], 10_000);
		}
		await expectFirstRunFailure(parent, id, appendError?.message ?? wakeError);
	}

	it("peterkc/prime-agent#426 reports an exhausted quota wake before the first run settles", async () => {
		await checkFirstRunQuotaWake();
	});

	it("peterkc/prime-agent#426 settles a quota wake retry when the resume entry append throws", async () => {
		await checkFirstRunQuotaWake(new Error("Could not append quota resume: disk full"));
	});

	it("peterkc/prime-agent#426 lists a failed first run from the durable registry after restart", async () => {
		const sessionDir = join(tempDir, "sessions");
		const manager = SessionManager.create(tempDir, sessionDir);
		manager.materializeSessionFile();
		const sessionPath = manager.getSessionFile();
		if (!sessionPath) throw new Error("Expected a durable parent session");
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			sessionManager,
			sessionOptions,
			agentDir,
			cwd,
		}) => {
			const live = makeSession({
				sessionManager,
				rlmDepth: sessionOptions?.rlmDepth,
				rlmSessionDir: sessionOptions?.rlmSessionDir,
				agentMessageController: sessionOptions?.agentMessageController,
			});
			live.settingsManager.setRetryEnabled(false);
			if (live.rlmDepth > 0) live.agent.streamFn = () => streamAnswer("", { error: firstRunError });
			const services = {
				cwd,
				agentDir,
				authStorage: AuthStorage.inMemory(),
				modelRegistry: live.modelRegistry,
			} as Awaited<ReturnType<CreateAgentSessionRuntimeFactory>>["services"];
			return {
				session: live,
				services,
				diagnostics: [],
				extensionsResult: await createTestExtensionsResult([], cwd),
			};
		};
		const daemon = () =>
			new AgentDaemon(join(tempDir, "daemon.sock"), {
				defaultSessionConfig: { agentDir: tempDir, cwd: tempDir, sessionDir },
				createRuntime,
			}) as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: { type: "create"; sessionPath: string }): Promise<ActiveSessionState>;
				closeSession(state: ActiveSessionState, reason: "shutdown"): Promise<void>;
				passivateIdleChildren(minutes: number, now: number, limit: number): Promise<number>;
			};
		const original = daemon();
		const parent = await original.createRuntime({ type: "create", sessionPath });
		let id: string;
		let childPath: string;
		try {
			await parent.runtime.session.promptAndWait("Initialize the parent");
			({ rlm_child_id: id } = await parent.runtime.session.runRlmChild("spawn task", { name: "worker" }));
			await parent.runtime.session.waitForRlmQuiescence();
			const child = parent.runtime.session.getRlmChildSession(id);
			if (!child?.sessionFile) throw new Error("Expected a durable child session");
			childPath = child.sessionFile;
			expect(await original.passivateIdleChildren(1, Date.now() + 120_000, 1)).toBe(1);
			expect(parent.runtime.session.getRlmChildSession(id)).toBeUndefined();
			await expect(parent.runtime.session.collectRlmChildren([id], 0)).rejects.toThrow(
				"No direct RLM child matches",
			);
			expect(parent.runtime.session.getRlmChildSnapshots()).toEqual([]);
		} finally {
			await original.closeSession(parent, "shutdown");
		}
		const restarted = daemon();
		const restored = await restarted.createRuntime({ type: "create", sessionPath });
		try {
			expect((await restored.runtime.session.listRlmSubagents()).subagents).toMatchObject([
				{ rlm_child_id: id, status: "error" },
			]);
			expect([...restarted.sessions.values()]).toEqual([restored]);
			const {
				runtime: { session: child },
			} = await restarted.createRuntime({ type: "create", sessionPath: childPath });
			expect
				.soft((await restored.runtime.session.listRlmSubagents()).subagents)
				.toMatchObject([{ rlm_child_id: id, status: "error" }]);
			await expect(restored.runtime.session.collectRlmChildren([id], 0)).rejects.toThrow(
				"No direct RLM child matches",
			);
			child.agent.streamFn = () => streamAnswer("follow-up recovered");
			await sendFollowUp(restored.runtime.session, child);
			await child.waitForIdle();
			expect((await restored.runtime.session.listRlmSubagents()).subagents).toMatchObject([
				{ rlm_child_id: id, status: "completed" },
			]);
		} finally {
			await restarted.closeSession(restored, "shutdown");
		}
	});

	it("peterkc/prime-agent#416 reports a running follow-up in list and zero-timeout collect", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const gate = gateAnswer(child);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
		try {
			await sendFollowUp(parent, child);
			await gate.started;
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([
				{ status: "running", activity_stale_ms: undefined },
			]);
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([
				{ status: "running", activity_stale_ms: 10 * 60_000 },
			]);
			expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
				{ status: "running", settled: false },
			]);
		} finally {
			vi.useRealTimers();
			gate.finish(streamAnswer("follow-up answer"));
			await child.waitForIdle();
		}
		const [completed] = (await parent.listRlmSubagents()).subagents;
		expect(completed.status).toBe("completed");
		expect(completed.activity_stale_ms).toBeUndefined();
	});

	it.each([
		{ name: "settles a successful follow-up", listed: "completed", collected: "done", error: undefined },
		{ name: "reports a failed follow-up", listed: "error", collected: "error", error: "Model refused the task" },
	])("peterkc/prime-agent#416 $name", async ({ listed, collected, error }) => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		child.settingsManager.setRetryEnabled(false);
		const gate = gateAnswer(child);
		const answer = "new follow-up result";
		let result: ReturnType<AgentSession["collectRlmChildren"]> | undefined;
		try {
			await sendFollowUp(parent, child);
			await gate.started;
			result = parent.collectRlmChildren([id], 10_000);
		} finally {
			gate.finish(streamAnswer(answer, { error }));
			await child.waitForIdle();
		}
		expect(await result).toMatchObject({
			results: [{ status: collected, settled: true, answer_preview: answer, error }],
		});
		expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: listed }]);
	});

	it.each([
		{ name: "reports a rejected retry continuation", stop: false, error: "Retry continuation failed" },
		{
			name: "preserves the follow-up error when stopped during retry backoff",
			stop: true,
			error: "overloaded_error",
		},
	])("peterkc/prime-agent#416 $name", async ({ stop, error }) => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		child.settingsManager.applyOverrides({
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { waitForUsage: { enabled: false } } },
		});
		child.agent.streamFn = () => streamAnswer("", { error: "overloaded_error" });
		const retry = vi.spyOn(child.agent, "continue").mockRejectedValueOnce(new Error("Retry continuation failed"));
		const backoff = deferred<void>();
		const unsubscribe = child.subscribe((event) => {
			if (event.type === "auto_retry_start") backoff.resolve();
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await sendFollowUp(parent, child);
			await backoff.promise;
			if (stop) child.requestAbort({ userStop: true, persistUserStop: false });
			await vi.advanceTimersByTimeAsync(2);
			await child.waitForIdle();
			expect(retry).toHaveBeenCalledTimes(stop ? 0 : 1);
			expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
				{ status: "error", settled: true, error },
			]);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "error" }]);
		} finally {
			unsubscribe();
			child.abortRetry();
			vi.useRealTimers();
			try {
				await child.waitForIdle();
			} finally {
				retry.mockRestore();
			}
		}
	});

	it("peterkc/prime-agent#416 waits for the current work until its collect deadline", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const gate = gateAnswer(child);
		try {
			await sendFollowUp(parent, child);
			await gate.started;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			let returned = false;
			const collected = parent.collectRlmChildren([id], 100).then((result) => {
				returned = true;
				return result;
			});
			await vi.advanceTimersByTimeAsync(99);
			expect(returned).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect((await collected).results).toMatchObject([{ status: "running", settled: false }]);
		} finally {
			vi.useRealTimers();
			gate.finish(streamAnswer("after the deadline"));
			await child.waitForIdle();
		}
	});

	async function queueStoppedFollowUp(parent: AgentSession, child: AgentSession) {
		child.requestAbort({ userStop: true, persistUserStop: false });
		const followUp = parentFollowUp(parent, child);
		expect(await child.queueAgentMessagePrompt(followUp.content, "followUp", followUp)).toBe(true);
		expect(child.isUserStopped).toBe(true);
		expect(child.hasPendingAdmissionWaiters).toBe(false);
	}

	it("peterkc/prime-agent#416 starts the activity clock when a stopped child accepts a follow-up", async () => {
		const parent = makeParent();
		const { child } = await settledChild(parent);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
		try {
			await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
			await queueStoppedFollowUp(parent, child);
			const acceptedAt = Date.now();
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([
				{ status: "running", last_activity_at: acceptedAt, activity_stale_ms: undefined },
			]);
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([
				{ status: "running", last_activity_at: acceptedAt, activity_stale_ms: 10 * 60_000 },
			]);
			// A message to a child that already has work must not hide that it made no progress.
			const second = parentFollowUp(parent, child, "second follow-up");
			expect(await child.queueAgentMessagePrompt(second.content, "followUp", second)).toBe(true);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([
				{ status: "running", last_activity_at: acceptedAt, activity_stale_ms: 10 * 60_000 },
			]);
		} finally {
			vi.useRealTimers();
			child.resumeQueuedWork();
			await parent.waitForRlmQuiescence();
		}
	});

	it.each([false, true])(
		"peterkc/prime-agent#416 removes timed-out collect waiters (grandchild: %s)",
		async (nested) => {
			const parent = makeParent();
			const { id, child } = await settledChild(parent);
			const waiting = nested ? (await settledChild(child)).child : child;
			await queueStoppedFollowUp(nested ? child : parent, waiting);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			try {
				const collected = parent.collectRlmChildren([id], 100);
				await vi.advanceTimersByTimeAsync(0);
				expect(waiting.hasPendingAdmissionWaiters).toBe(true);
				await vi.advanceTimersByTimeAsync(100);
				expect((await collected).results).toMatchObject([{ status: "running", settled: false }]);
				expect(waiting.hasPendingAdmissionWaiters).toBe(false);
				expect(child.hasPendingAdmissionWaiters).toBe(false);
			} finally {
				vi.useRealTimers();
				waiting.resumeQueuedWork();
				await parent.waitForRlmQuiescence();
			}
		},
	);

	it("peterkc/prime-agent#416 lets collect time out while bash blocks a selected heartbeat", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const admitted = deferred<void>();
		const releaseBash = deferred<{ exitCode: number }>();
		child.agent.streamFn = () => streamAnswer("heartbeat finished");
		const heartbeat = child.promptHeartbeat(
			{
				id: "heartbeat-test",
				status: "active",
				source: "rlm_heartbeat",
				activeSessionId: "worker-active",
				sessionId: child.sessionId,
				sessionFile: child.sessionManager.getSessionFile() ?? "",
				cwd: tempDir,
				prompt: "check progress",
				schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				runCount: 0,
			},
			{ source: "rpc", streamingBehavior: "steer", admissionCommitted: admitted.resolve },
		);
		const bash = child.executeBash("blocked", undefined, {
			operations: { exec: () => releaseBash.promise },
			transient: true,
		});
		const waitForAgentIdle = child.agent.waitForIdle.bind(child.agent);
		let waits = 0;
		const idle = vi.spyOn(child.agent, "waitForIdle").mockImplementation(() => {
			// Bail out on a microtask spin so even a broken collect lets this test fail.
			if (++waits > 64) throw new Error("Collect spun while bash was blocking the heartbeat");
			return waitForAgentIdle();
		});
		try {
			await Promise.race([admitted.promise, heartbeat]);
			await child.waitForSessionInputIdle();
			expect(child.describeSessionInputCheckpointBlockers()).toEqual(["turn selected"]);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			const collected = parent.collectRlmChildren([id], 100);
			const returned = vi.fn();
			void collected.then(returned, returned);
			await vi.advanceTimersByTimeAsync(99);
			expect(returned).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect((await collected).results).toMatchObject([{ status: "running", settled: false }]);
		} finally {
			idle.mockRestore();
			vi.useRealTimers();
			releaseBash.resolve({ exitCode: 0 });
			await bash;
			child.resumeQueuedWork();
			await child.waitForIdle();
			await heartbeat;
		}
		expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
			{ status: "done", settled: true, answer_preview: "heartbeat finished" },
		]);
	});

	it("peterkc/prime-agent#416 returns before its deadline when the last background bash handle settles", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		// Keep the real provisioner and activity protocol, without launching Python.
		const start = vi.spyOn(ReplKernelManager.prototype, "start").mockResolvedValue(undefined);
		const restore = vi.spyOn(ReplKernelManager.prototype, "restoreState").mockResolvedValue(null);
		const execute = vi.spyOn(ReplKernelManager.prototype, "execute").mockResolvedValue({
			status: "ok",
			stdout: "",
			stderr: "",
			durationMs: 0,
		});
		const { _ipythonKernelProvisioner: provisioner } = child as unknown as {
			_ipythonKernelProvisioner: IpythonKernelProvisioner;
		};
		let manager: Awaited<ReturnType<IpythonKernelProvisioner["ensure"]>>;
		try {
			manager = await provisioner.ensure();
		} finally {
			start.mockRestore();
			restore.mockRestore();
			execute.mockRestore();
		}
		const deliver = (active: boolean) =>
			(manager as unknown as { handleEvent(event: Record<string, unknown>): void }).handleEvent({
				event: "display",
				data: { [BASH_ACTIVITY_DISPLAY_MIME]: { id: "a".repeat(32), pid: 42, active } },
			});
		const returned = vi.fn();
		deliver(true);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const collecting = parent.collectRlmChildren([id], 100);
		void collecting.then(returned, returned);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(child.hasPendingAdmissionWaiters).toBe(true);
			expect(returned).not.toHaveBeenCalled();
			deliver(false);
			expect(manager.hasBackgroundWork).toBe(false);
			await vi.advanceTimersByTimeAsync(0);
			expect(returned).toHaveBeenCalledWith({
				results: [expect.objectContaining({ status: "done", settled: true })],
			});
		} finally {
			try {
				await vi.advanceTimersByTimeAsync(100);
				await collecting;
			} finally {
				vi.useRealTimers();
				await provisioner.dispose({ snapshot: false });
			}
		}
	});

	it("peterkc/prime-agent#416 keeps collecting after a grandchild aborts with queued work", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const { child: grandchild } = await settledChild(child);
		await queueStoppedFollowUp(child, grandchild);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const collected = parent.collectRlmChildren([id], 100);
		const returned = vi.fn();
		void collected.then(returned, returned);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(grandchild.hasPendingAdmissionWaiters).toBe(true);
			grandchild.requestAbort();
			await vi.advanceTimersByTimeAsync(0);
			expect(returned).not.toHaveBeenCalled();
			grandchild.resumeQueuedWork();
			await parent.waitForRlmQuiescence();
			await vi.advanceTimersByTimeAsync(0);
			expect(returned).toHaveBeenCalledWith({
				results: [expect.objectContaining({ status: "done", settled: true })],
			});
		} finally {
			grandchild.resumeQueuedWork();
			try {
				await vi.advanceTimersByTimeAsync(100);
				await collected;
			} finally {
				vi.useRealTimers();
				await parent.waitForRlmQuiescence();
			}
		}
	});

	it("peterkc/prime-agent#416 returns the other target when a child's quiescence wait fails", async () => {
		const parent = makeParent();
		const failed = await settledChild(parent, "failed-worker");
		const healthy = await settledChild(parent, "healthy-worker");
		const failedGate = gateAnswer(failed.child);
		const healthyGate = gateAnswer(healthy.child);
		const failure = new Error("Could not read session history");
		const readHistory = vi.spyOn(failed.child.sessionManager, "getBranch");
		const unsubscribe = failed.child.subscribe((event) => {
			if (event.type === "agent_end") {
				readHistory.mockImplementationOnce(() => {
					throw failure;
				});
			}
		});
		try {
			await sendFollowUp(parent, failed.child);
			await sendFollowUp(parent, healthy.child);
			await Promise.all([failedGate.started, healthyGate.started]);
			const collected = parent.collectRlmChildren([failed.id, healthy.id], 10_000);
			void collected.catch(() => undefined);
			failedGate.finish(streamAnswer("first answer"));
			await expect(failed.child.waitForIdle()).rejects.toBe(failure);
			healthyGate.finish(streamAnswer("healthy answer"));
			await expect(collected).resolves.toMatchObject({
				results: [
					{ rlm_child_id: failed.id, answer_preview: "first answer" },
					{ rlm_child_id: healthy.id, status: "done", settled: true, answer_preview: "healthy answer" },
				],
			});
		} finally {
			unsubscribe();
			readHistory.mockRestore();
			failedGate.finish(streamAnswer("released on cleanup"));
			healthyGate.finish(streamAnswer("released on cleanup"));
			await Promise.allSettled([failed.child.waitForIdle(), healthy.child.waitForIdle()]);
		}
	});

	it("peterkc/prime-agent#416 keeps reporting running for a follow-up queued behind a tool", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const toolStarted = deferred<void>();
		const releaseTool = deferred<void>();
		child.agent.state.tools = [
			{
				name: "blocking_tool",
				label: "Blocking tool",
				description: "Wait for the test to release the tool",
				parameters: Type.Object({}),
				execute: async () => {
					toolStarted.resolve();
					await releaseTool.promise;
					return { content: [{ type: "text", text: "tool done" }], details: {} };
				},
			},
		];
		const queuedStarted = deferred<void>();
		const releaseQueued = deferred<ReturnType<typeof streamAnswer>>();
		let requests = 0;
		child.agent.streamFn = () => {
			requests++;
			if (requests === 1) return streamAnswer("", { tool: "blocking_tool" });
			if (requests === 2) return streamAnswer("first follow-up done");
			queuedStarted.resolve();
			return releaseQueued.promise;
		};
		try {
			await sendFollowUp(parent, child);
			await toolStarted.promise;
			const queued = parentFollowUp(parent, child, "queued follow-up");
			expect(await child.queueAgentMessagePrompt(queued.content, "followUp", queued)).toBe(true);
			expect(child.getFollowUpMessages()).toEqual([queued.content]);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "running" }]);
			expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
				{ status: "running", settled: false },
			]);
			releaseTool.resolve();
			await queuedStarted.promise;
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "running" }]);
		} finally {
			releaseTool.resolve();
			releaseQueued.resolve(streamAnswer("queued follow-up done"));
			await child.waitForIdle();
		}
		expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
			{ status: "done", settled: true, answer_preview: "queued follow-up done" },
		]);
	});

	it.each([
		{
			name: "reports a queued follow-up failure",
			schedule: "followUp",
			firstError: undefined,
			error: "Follow-up failed",
		},
		{ name: "reports a steering turn failure", schedule: "steer", firstError: undefined, error: "Follow-up failed" },
		{
			name: "reports recovery by a queued follow-up",
			schedule: "followUp",
			firstError: firstRunError,
			error: undefined,
		},
	] as const)(
		"peterkc/prime-agent#426 $name before spawn bookkeeping settles",
		async ({ schedule, firstError, error }) => {
			const parent = makeParent();
			parent.settingsManager.setRetryEnabled(false);
			const started = deferred<void>();
			const reply = deferred<ReturnType<typeof streamAnswer>>();
			parent.agent.streamFn = (_model, context) => {
				const prompt = userText(context);
				if (prompt.includes("spawn task")) {
					started.resolve();
					return reply.promise;
				}
				return prompt.includes("follow-up")
					? streamAnswer("follow-up result", { error })
					: streamAnswer("notice consumed");
			};
			const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
			try {
				await started.promise;
				const child = parent.getRlmChildSession(id);
				if (!child) throw new Error("Expected the spawned child session");
				const message = parentFollowUp(parent, child);
				expect(await child.queueAgentMessagePrompt(message.content, schedule, message)).toBe(true);
				reply.resolve(streamAnswer("spawn task done", { error: firstError }));
				await child.waitForAgentMessagePromptDelivery(message.details.id);
			} finally {
				reply.resolve(streamAnswer("spawn task done", { error: firstError }));
				await parent.waitForRlmQuiescence();
			}
			const status = error ? "error" : "done";
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: error ? "error" : "completed" }]);
			expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([{ status, settled: true, error }]);
			expect(childNotices(parent)).toMatchObject([
				error
					? { customType: "rlm_child_failure", details: { childId: id, error } }
					: { customType: "rlm_child_terminal_notice", details: { childId: id, kind: "completed_without_reply" } },
			]);
			expect(parent.getRlmChildSnapshots()).toMatchObject([{ id, status, error }]);
		},
	);

	it("peterkc/prime-agent#416 reports a follow-up that fails before delivery", async () => {
		const parent = makeParent();
		const started = deferred<void>();
		const reply = deferred<ReturnType<typeof streamAnswer>>();
		parent.agent.streamFn = (_model, context) => {
			if (userText(context).includes("spawn task")) {
				started.resolve();
				return reply.promise;
			}
			return streamAnswer("notice consumed");
		};
		const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
		await started.promise;
		const child = parent.getRlmChildSession(id);
		if (!child) throw new Error("Expected the spawned child session");
		const error = new Error("Follow-up dispatch failed");
		const prompt = vi.spyOn(child.agent, "prompt").mockRejectedValueOnce(error);
		try {
			const followUp = parentFollowUp(parent, child);
			expect(await child.queueAgentMessagePrompt(followUp.content, "followUp", followUp)).toBe(true);
			const delivery = expect(child.waitForAgentMessagePromptDelivery(followUp.details.id)).rejects.toBe(error);
			reply.resolve(streamAnswer("spawn task done"));
			await delivery;
			await parent.waitForRlmQuiescence();
			expect(childNotices(parent)).toMatchObject([{ details: { kind: "completed_without_reply" } }]);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "error" }]);
			expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
				{ status: "error", settled: true, error: error.message },
			]);
			expect(parent.getRlmChildSnapshots()).toMatchObject([{ id, status: "done", error: undefined }]);
			expect(parent.getContextTree().children).toMatchObject([{ id, status: "done" }]);
		} finally {
			reply.resolve(streamAnswer("spawn task done"));
			try {
				await parent.waitForRlmQuiescence();
			} finally {
				prompt.mockRestore();
			}
		}
	});

	it.each([
		{
			name: "completes when independent input succeeds after retry exhaustion",
			fault: "overloaded_error",
			recovery: false,
		},
		{ name: "clears a follow-up overflow after compaction", fault: "prompt is too long", recovery: true },
		{
			name: "handles input before overflow recovery",
			fault: "prompt is too long",
			recovery: true,
			interposedInput: true,
		},
	])("peterkc/prime-agent#426 $name before spawn bookkeeping settles", async (scenario) => {
		const { fault, recovery, interposedInput } = scenario;
		const parent = makeParent();
		const started = deferred<void>();
		const reply = deferred<ReturnType<typeof streamAnswer>>();
		parent.agent.streamFn = (_model, context) => {
			if (userText(context).includes("spawn task")) {
				started.resolve();
				return reply.promise;
			}
			return streamAnswer("notice consumed");
		};
		const { rlm_child_id: id } = await parent.runRlmChild("spawn task", { name: "worker" });
		const summarize = vi.spyOn(compaction, "compact").mockImplementation(async (preparation) => ({
			summary: "compacted spawn history",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		let attempts = 0;
		let unrelatedTurn: Promise<boolean> | undefined;
		const recoveryEvents: string[] = [];
		try {
			await started.promise;
			const child = parent.getRlmChildSession(id);
			if (!child) throw new Error("Expected the spawned child session");
			child.settingsManager.applyOverrides({
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { waitForUsage: { enabled: false } } },
				compaction: { enabled: true, keepRecentTokens: 1 },
			});
			child.agent.streamFn = (_model, context) => {
				if (userText(context) === "independent input") return streamAnswer("independent answer");
				attempts++;
				return recovery && attempts === 2 ? streamAnswer("recovered") : streamAnswer("", { error: fault });
			};
			const unsubscribe = child.subscribe((event) => {
				if (event.type === "auto_retry_end") {
					recoveryEvents.push(`retry:${event.success}:${event.finalError}`);
					unrelatedTurn = child.followUp("independent input");
				}
				if (event.type === "compaction_start" && interposedInput) {
					unrelatedTurn = child.followUp("independent input");
				}
				if (event.type === "compaction_end" && event.result) recoveryEvents.push(event.reason);
			});
			try {
				const followUp = parentFollowUp(parent, child);
				expect(await child.queueAgentMessagePrompt(followUp.content, "followUp", followUp)).toBe(true);
				reply.resolve(streamAnswer("spawn task done"));
				await parent.waitForRlmQuiescence();
				expect(attempts).toBe(interposedInput ? 1 : 2);
				expect(recoveryEvents).toEqual(recovery ? ["overflow"] : [`retry:false:${fault}`]);
				if (!recovery || interposedInput) {
					expect(await unrelatedTurn).toBe(true);
					expect(child.getLastAssistantText()).toBe("independent answer");
				}
				expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
					{ status: "done", settled: true, error: undefined },
				]);
				expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "completed" }]);
				expect(childNotices(parent)).toMatchObject([{ details: { kind: "completed_without_reply" } }]);
				expect(parent.getRlmChildSnapshots()).toMatchObject([{ id, status: "done", error: undefined }]);
			} finally {
				unsubscribe();
			}
		} finally {
			reply.resolve(streamAnswer("spawn task done"));
			try {
				await parent.waitForRlmQuiescence();
			} finally {
				summarize.mockRestore();
			}
		}
	});

	it("peterkc/prime-agent#416 reports a rejected post-compaction continuation", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		child.settingsManager.applyOverrides({
			retry: { enabled: false },
			compaction: { enabled: true, keepRecentTokens: 1 },
		});
		const error = new Error("Post-compaction continuation failed");
		const continuation = vi.spyOn(child.agent, "continue").mockRejectedValueOnce(error);
		const summarize = vi.spyOn(compaction, "compact").mockImplementation(async (preparation) => ({
			summary: "compacted follow-up history",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const gate = gateAnswer(child);
		try {
			await sendFollowUp(parent, child);
			await gate.started;
			const collected = parent.collectRlmChildren([id], 10_000);
			gate.finish(streamAnswer("", { error: "prompt is too long" }));
			expect((await collected).results).toMatchObject([{ status: "error", settled: true, error: error.message }]);
		} finally {
			gate.finish(streamAnswer("released on cleanup"));
			try {
				await child.waitForIdle();
			} finally {
				continuation.mockRestore();
				summarize.mockRestore();
			}
		}
	});

	it("peterkc/prime-agent#416 tracks a second follow-up after the first fails", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		child.settingsManager.setRetryEnabled(false);
		for (const task of ["first follow-up", "second follow-up"]) {
			const gate = gateAnswer(child);
			const error = task === "first follow-up" ? "First follow-up failed" : undefined;
			try {
				await sendFollowUp(parent, child, task);
				await gate.started;
				expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
					{ status: "running", settled: false },
				]);
			} finally {
				gate.finish(streamAnswer(task, { error }));
				await child.waitForIdle();
			}
			expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
				{ status: error ? "error" : "done", settled: true, answer_preview: task, error },
			]);
		}
	});

	it("peterkc/prime-agent#416 retains exactly one first-run terminal notice after a follow-up", async () => {
		const parent = makeParent();
		const { child } = await settledChild(parent);
		const notices = () =>
			parent.messages.filter((entry) => entry.role === "custom" && entry.customType === "rlm_child_terminal_notice");
		await parent.waitForRlmQuiescence();
		expect(notices()).toHaveLength(1);
		await sendFollowUp(parent, child);
		await parent.waitForRlmQuiescence();
		expect(notices()).toMatchObject([{ details: { kind: "completed_without_reply" } }]);
	});

	it("peterkc/prime-agent#416 keeps an idle child completed when a message has started no action", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const unread = parentFollowUp(parent, child);
		child.restorePendingNextTurnMessages([unread]);
		expect(child.getPendingNextTurnMessageSnapshots()).toMatchObject([unread]);
		expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "completed" }]);
		expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([{ status: "done", settled: true }]);
	});

	it("peterkc/prime-agent#416 reports an accepted delete during a follow-up as cancelled", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const gate = gateAnswer(child);
		const removed = deferred<void>();
		const unsubscribe = parent.subscribe((event) => {
			if (event.type === "rlm_child_update" && event.child.id === id && event.child.status === "cancelled") {
				removed.resolve();
			}
		});
		try {
			await sendFollowUp(parent, child);
			await gate.started;
			const collecting = parent.collectRlmChildren([id], 10_000);
			const deleting = parent.deleteRlmSubagent(id);
			await Promise.race([removed.promise, deleting]);
			expect(child.isSessionActive).toBe(true);
			gate.finish(streamAnswer("deleted in flight"));
			await deleting;
			expect((await parent.listRlmSubagents()).subagents).toEqual([]);
			expect((await collecting).results).toMatchObject([{ status: "cancelled", settled: true }]);
		} finally {
			unsubscribe();
			gate.finish(streamAnswer("released on cleanup"));
			await child.waitForIdle();
		}
	});

	it.each(["named", "all"])("peterkc/prime-agent#416 waits for a settled child's delete: %s", async (scope) => {
		const parent = makeParent();
		const idle = await settledChild(parent, "idle-worker");
		const active = await settledChild(parent, "active-worker");
		const disposed = deferred<void>();
		const cleanup = deferred<void>();
		const unregister = idle.child.registerDisposeCallback(() => {
			disposed.resolve();
			return cleanup.promise;
		});
		const gate = gateAnswer(active.child);
		let deleting: ReturnType<AgentSession["deleteRlmSubagent"]> | undefined;
		try {
			await sendFollowUp(parent, active.child);
			await gate.started;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			const collected = parent.collectRlmChildren(scope === "all" ? [] : [idle.id, active.id], 100);
			const returned = vi.fn();
			void collected.then(returned, returned);
			deleting = parent.deleteRlmSubagent(idle.id);
			await disposed.promise;
			gate.finish(streamAnswer("peer finished"));
			await active.child.waitForIdle();
			await vi.advanceTimersByTimeAsync(0);
			expect(returned).not.toHaveBeenCalled();
			cleanup.resolve();
			await deleting;
			expect((await collected).results).toMatchObject([
				{ rlm_child_id: idle.id, status: "cancelled", settled: true },
				{ rlm_child_id: active.id, status: "done", settled: true, answer_preview: "peer finished" },
			]);
		} finally {
			vi.useRealTimers();
			unregister();
			gate.finish(streamAnswer("released on cleanup"));
			cleanup.resolve();
			await deleting;
			await active.child.waitForIdle();
		}
	});

	it("peterkc/prime-agent#416 reports unsettled at a collect deadline before a delete receipt", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const gate = gateAnswer(child);
		const disposed = deferred<void>();
		const cleanup = deferred<void>();
		const unregister = child.registerDisposeCallback(() => {
			disposed.resolve();
			return cleanup.promise;
		});
		let deleting: ReturnType<AgentSession["deleteRlmSubagent"]> | undefined;
		try {
			await sendFollowUp(parent, child);
			await gate.started;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			const collected = parent.collectRlmChildren([id], 100);
			deleting = parent.deleteRlmSubagent(id);
			await disposed.promise;
			await vi.advanceTimersByTimeAsync(100);
			expect((await collected).results).toMatchObject([{ status: "running", settled: false }]);
			await expect(parent.collectRlmChildren([id], 0)).rejects.toThrow("No direct RLM child matches");
		} finally {
			vi.useRealTimers();
			unregister();
			gate.finish(streamAnswer("released on cleanup"));
			cleanup.resolve();
			await deleting;
			await child.waitForIdle();
		}
		expect((await parent.collectRlmChildren([id], 0)).results).toMatchObject([
			{ status: "cancelled", settled: true },
		]);
	});

	it.each([
		{ name: "lists successful run-less follow-up work", restored: false },
		{ name: "lists successful restored run-less follow-up work", restored: true },
		{ name: "lists failed restored run-less follow-up work", restored: true, error: "Restored follow-up failed" },
	])(
		"peterkc/prime-agent#416 $name (restored from disk: $restored; follow-up dispatch error: $error)",
		async ({ restored, error }) => {
			const parent = makeParent();
			const id = "retained-child";
			const childDir = join(tempDir, "sub-retained");
			let child: AgentSession;
			if (restored) {
				const stored = SessionManager.create(tempDir, childDir);
				stored.newSession({ rlmDepth: 1 });
				stored.appendMessage({ role: "user", content: "old task", timestamp: 1 });
				stored.flushNow();
				const path = stored.getSessionFile();
				if (!path) throw new Error("Expected a persisted child session");
				child = makeSession({ sessionManager: SessionManager.open(path), rlmSessionDir: childDir });
				child.agent.state.messages = child.sessionManager.buildSessionContext().messages;
				expect(parent.registerRlmChildSession(id, child)).toBe(true);
			} else {
				child = registerRunlessChild(parent, id, "retained-worker");
			}
			child.settingsManager.setRetryEnabled(false);
			const gate = gateAnswer(child);
			try {
				await sendFollowUp(parent, child);
				await gate.started;
				expect((await parent.listRlmSubagents()).subagents).toMatchObject([
					{ rlm_child_id: id, status: "running" },
				]);
				await expect(parent.collectRlmChildren([id], 0)).rejects.toThrow("No direct RLM child matches");
			} finally {
				gate.finish(streamAnswer("retained follow-up answer", { error }));
				await child.waitForIdle();
			}
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([
				{ rlm_child_id: id, status: error ? "error" : "completed" },
			]);
		},
	);

	it("peterkc/prime-agent#416 waits for a follow-up's children after its own turn ends", async () => {
		const parent = makeParent();
		const { id, child } = await settledChild(parent);
		const nestedStarted = deferred<void>();
		const nestedReply = deferred<ReturnType<typeof streamAnswer>>();
		const followUpStarted = deferred<void>();
		const followUpReply = deferred<ReturnType<typeof streamAnswer>>();
		child.agent.streamFn = (_model, context) => {
			const prompt = userText(context);
			if (prompt.includes("nested task")) {
				nestedStarted.resolve();
				return nestedReply.promise;
			}
			if (prompt.includes("parent follow-up")) {
				followUpStarted.resolve();
				return followUpReply.promise;
			}
			return streamAnswer("descendant notice consumed");
		};
		try {
			await sendFollowUp(parent, child, "parent follow-up");
			await followUpStarted.promise;
			await child.runRlmChild("nested task", { name: "nested-worker" });
			await nestedStarted.promise;
			followUpReply.resolve(streamAnswer("parent turn done"));
			await child.waitForIdle();
			expect(child.isSessionActive).toBe(false);
			expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "running" }]);
			const collected = parent.collectRlmChildren([id], 10_000);
			nestedReply.resolve(streamAnswer("nested answer"));
			expect((await collected).results).toMatchObject([{ status: "done", settled: true }]);
		} finally {
			followUpReply.resolve(streamAnswer("parent turn done"));
			nestedReply.resolve(streamAnswer("nested answer"));
			await child.waitForRlmQuiescence();
		}
		expect((await parent.listRlmSubagents()).subagents).toMatchObject([{ status: "completed" }]);
	});

	it("returns a typed envelope once the child settles", async () => {
		session = makeSession();
		const handle = await session.runRlmChild("compute the answer", { name: "worker-a" });

		const results = await session.collectRlmChildren([handle.rlm_child_id], 10_000);
		expect(results.results).toHaveLength(1);
		const entry = results.results[0];
		expect(entry.rlm_child_id).toBe(handle.rlm_child_id);
		expect(entry.session_name).toBe("worker-a");
		expect(entry.status).toBe("done");
		expect(entry.settled).toBe(true);
		expect(entry.answer_preview).toContain("child answer");
		expect(entry.error).toBeUndefined();
	});

	it("collects every direct child when no targets are given and only the selected child when targeted", async () => {
		session = makeSession();
		const first = await session.runRlmChild("first task", { name: "worker-a" });
		const second = await session.runRlmChild("second task", { name: "worker-b" });

		const all = await session.collectRlmChildren([], 10_000);
		const ids = all.results.map((entry) => entry.rlm_child_id).sort();
		expect(ids).toEqual([first.rlm_child_id, second.rlm_child_id].sort());
		expect(all.results.every((entry) => entry.settled && entry.status === "done")).toBe(true);

		const targeted = await session.collectRlmChildren([first.rlm_child_id], 0);
		expect(targeted.results.map((entry) => entry.rlm_child_id)).toEqual([first.rlm_child_id]);
		const byName = await session.collectRlmChildren(["worker-b"], 0);
		expect(byName.results.map((entry) => entry.rlm_child_id)).toEqual([second.rlm_child_id]);
	});

	it("re-collects a settled child after terminal cleanup", async () => {
		session = makeSession();
		const handle = await session.runRlmChild("compute the answer", { name: "worker-a" });
		// Wait for settlement: the terminal path removes the settled run from
		// _activeRlmChildRuns while its envelope stays retained until deleted.
		const settled = await session.collectRlmChildren([handle.rlm_child_id], 10_000);
		expect(settled.results[0]?.settled).toBe(true);

		const byId = await session.collectRlmChildren([handle.rlm_child_id], 0);
		expect(byId.results).toHaveLength(1);
		expect(byId.results[0]?.rlm_child_id).toBe(handle.rlm_child_id);
		expect(byId.results[0]?.status).toBe("done");
		expect(byId.results[0]?.settled).toBe(true);
		expect(byId.results[0]?.answer_preview).toContain("child answer");

		const byName = await session.collectRlmChildren(["worker-a"], 0);
		expect(byName.results[0]?.rlm_child_id).toBe(handle.rlm_child_id);

		const all = await session.collectRlmChildren([], 0);
		expect(all.results.map((entry) => entry.rlm_child_id)).toContain(handle.rlm_child_id);
	});

	it("returns current snapshots on timeout without rejecting", async () => {
		session = makeSession();
		const handle = await session.runRlmChild("slow task", { name: "worker-a" });
		// The child runs to completion quickly in this stub; a zero timeout is
		// the guaranteed non-blocking read used for polling.
		const snapshot = await session.collectRlmChildren([handle.rlm_child_id], 0);
		expect(snapshot.results).toHaveLength(1);
		expect(snapshot.results[0].rlm_child_id).toBe(handle.rlm_child_id);
		expect(["queued", "running", "done"]).toContain(snapshot.results[0].status);
	});

	it("throws for unknown selectors and keeps ambiguity detection", async () => {
		session = makeSession();
		await expect(session.collectRlmChildren(["no-such-child"], 0)).rejects.toThrow(
			'No direct RLM child matches "no-such-child"',
		);
	});

	it("validates host payload shape", async () => {
		const handler = createRlmCollectHostHandler(async () => ({ results: [] }));
		await expect(handler({ targets: "worker-a" })).rejects.toThrow("targets must be an array");
		await expect(handler({ targets: [""] })).rejects.toThrow("non-empty strings");
		await expect(handler({ timeout_ms: -1 })).rejects.toThrow("non-negative integer");
		await expect(handler({ timeout_ms: "soon" })).rejects.toThrow("non-negative integer");
		// Node clamps setTimeout delays above 2^31-1 to 1ms, so an oversized
		// timeout must be rejected instead of returning an immediate snapshot.
		await expect(handler({ timeout_ms: 2_147_483_648 })).rejects.toThrow("2147483647");
		const ok = await handler({ targets: ["worker-a"], timeout_ms: 5 });
		expect(ok).toEqual({ results: [] });
		const defaults = await handler({});
		expect(defaults).toEqual({ results: [] });
	});

	it("keeps deleted children's cancelled envelopes after their delete receipts", async () => {
		session = makeSession();
		// A settled child takes the no-active-run delete path; a daemon-hydrated
		// run-less child exercises the registry-identity tombstone.
		const done = await session.runRlmChild("done shard", { name: "done-worker" });
		await session.collectRlmChildren([done.rlm_child_id], 10_000);
		registerRunlessChild(session, "runless-child", "runless-worker");
		await expect(session.deleteRlmSubagent(done.rlm_child_id)).resolves.toMatchObject({
			subagent: { rlm_child_id: done.rlm_child_id },
		});
		await expect(session.deleteRlmSubagent("runless-worker")).resolves.toMatchObject({
			subagent: { rlm_child_id: "runless-child" },
		});
		// The receipt promises a cancelled envelope even though both runs are gone.
		const byName = await session.collectRlmChildren(["done-worker"], 0);
		expect(byName.results[0]).toMatchObject({
			rlm_child_id: done.rlm_child_id,
			status: "cancelled",
			settled: true,
			error: "Deleted by parent orchestrator",
		});
		const byId = await session.collectRlmChildren(["runless-child"], 0);
		expect(byId.results[0]).toMatchObject({
			rlm_child_id: "runless-child",
			session_name: "runless-worker",
			status: "cancelled",
			settled: true,
		});
	});

	// The replacement's delete failed, so it never got a receipt and still owns the name.
	it("keeps a failed-cleanup run-less replacement off the deleted generation's cancelled envelope", async () => {
		const hostedChildren: AgentSession[] = [];
		const makeHostedChild = (): AgentSession => {
			const root = session;
			const child = makeSession();
			session = root;
			hostedChildren.push(child);
			return child;
		};
		const root = makeSession({
			subagentRuntimeHost: {
				// Only the run-less replacement's delete fails.
				createRlmSubagentRuntime: async () => ({ session: makeHostedChild() }),
				deleteRlmSubagentRuntime: async (childId: string) => {
					if (childId === "runless-failed") throw new Error("injected cleanup failure");
				},
			},
		});
		session = root;
		const first = await root.runRlmChild("first shard", { name: "reused-worker" });
		// Settle and delete the first generation: its tombstone is the stale envelope.
		await root.collectRlmChildren([first.rlm_child_id], 10_000);
		await root.deleteRlmSubagent(first.rlm_child_id);

		registerRunlessChild(root, "runless-failed", "reused-worker");
		await expect(root.deleteRlmSubagent("reused-worker")).rejects.toThrow("injected cleanup failure");

		// The replacement still owns the name: a same-name spawn stays blocked.
		await expect(root.runRlmChild("blocked shard", { name: "reused-worker" })).rejects.toThrow(
			'Agent name "reused-worker" is unavailable',
		);
		// Resident and name-bound, it must keep the deleted generation's tombstone silent.
		await expect(root.collectRlmChildren(["reused-worker"], 0)).rejects.toThrow(
			'No direct RLM child matches "reused-worker" in the current parent session',
		);
		const byOldId = await root.collectRlmChildren([first.rlm_child_id], 0);
		expect(byOldId.results).toHaveLength(1);
		expect(byOldId.results[0]).toMatchObject({
			rlm_child_id: first.rlm_child_id,
			status: "cancelled",
			settled: true,
		});
		for (const hosted of hostedChildren) hosted.dispose();
	});
});
