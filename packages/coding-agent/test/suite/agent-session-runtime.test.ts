import {
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@earendil-works/pi-ai/oauth";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.js";
import type { AgentSessionRuntimeConfig } from "../../src/core/agent-session-config.js";
import {
	AgentSessionRuntime,
	type AgentSessionServices,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.js";
import { AuthStorage } from "../../src/core/auth-storage.js";
import { ModelRegistry } from "../../src/core/model-registry.js";
import type { SubagentRuntimeHost } from "../../src/core/rlm-runtime.js";
import { createAgentSession } from "../../src/core/sdk.js";
import {
	deriveSemanticEdges,
	readSemanticEdgeLedger,
	SEMANTIC_EDGES_LEDGER_FILENAME,
} from "../../src/core/semantic-edges.js";
import { MissingSessionCwdError } from "../../src/core/session-cwd.js";
import { SessionImportFileNotFoundError, SessionImportRefusedError } from "../../src/core/session-import-errors.js";
import { SESSION_LEASE_OWNER_ID_ENV, SESSION_LEASES_ENABLED_ENV } from "../../src/core/session-lease.js";
import { SessionManager } from "../../src/core/session-manager.js";
import { readSessionHeaderLineSync } from "../../src/core/session-rotation-state.js";
import { sessionArchivePath } from "../../src/core/session-storage-paths.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import type {
	ExtensionAPI,
	ExtensionFactory,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "../../src/index.js";
import { createDefaultRuntimeFactory } from "../../src/main.js";
import { deserializeDaemonError, serializeDaemonError } from "../../src/modes/daemon/daemon-errors.js";
import { assistantMsg, createTestResourceLoader, userMsg } from "../utilities.js";
import { conversationMessages, createHarness, getMessageText, type Harness } from "./harness.js";

// These suites use faux providers, not the remote model or plugin catalogs.
beforeEach(() => vi.stubEnv("PI_OFFLINE", "1"));
afterEach(() => vi.unstubAllEnvs());

type RecordedSessionEvent =
	| SessionBeforeSwitchEvent
	| SessionBeforeForkEvent
	| SessionShutdownEvent
	| SessionStartEvent;

type RuntimeSubagentMapAccess = {
	subagentRuntimes: Map<string, AgentSessionRuntime>;
};

describe("AgentSessionRuntime characterization", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
		vi.unstubAllEnvs();
	});

	async function createRuntimeForTest(
		extensionFactory: ExtensionFactory,
		options?: {
			cwd?: string;
			bootstrapModel?: boolean;
			bootstrapThinkingLevel?: boolean;
			inMemory?: boolean;
			sessionConfig?: AgentSessionRuntimeConfig;
			sessionManager?: SessionManager;
			sessionOptions?: Parameters<CreateAgentSessionRuntimeFactory>[0]["sessionOptions"];
			onCreateRuntime?: (options: Parameters<CreateAgentSessionRuntimeFactory>[0]) => void;
		},
	) {
		const tempDir =
			options?.cwd ?? join(tmpdir(), `pi-runtime-suite-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const faux = registerFauxProvider({
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: false },
			],
		});
		faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);

		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");

		const serviceOptions = {
			agentDir: tempDir,
			authStorage,
			model: options?.bootstrapModel === false ? undefined : faux.getModel(),
			thinkingLevel: options?.bootstrapThinkingLevel === false ? undefined : undefined,
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.getModel().provider, {
							baseUrl: faux.getModel().baseUrl,
							apiKey: "faux-key",
							api: faux.api,
							models: faux.models.map((registeredModel) => ({
								id: registeredModel.id,
								name: registeredModel.name,
								api: registeredModel.api,
								reasoning: registeredModel.reasoning,
								input: registeredModel.input,
								cost: registeredModel.cost,
								contextWindow: registeredModel.contextWindow,
								maxTokens: registeredModel.maxTokens,
							})),
						});
						extensionFactory(pi);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		const createRuntime: CreateAgentSessionRuntimeFactory = async (runtimeOptions) => {
			options?.onCreateRuntime?.(runtimeOptions);
			const { cwd, sessionManager, sessionStartEvent } = runtimeOptions;
			const services = await createAgentSessionServices({
				...serviceOptions,
				cwd,
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: serviceOptions.model,
					thinkingLevel: serviceOptions.thinkingLevel,
					...runtimeOptions.sessionOptions,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager:
				options?.sessionManager ??
				(options?.inMemory
					? SessionManager.inMemory(tempDir)
					: SessionManager.create(tempDir, join(tempDir, "sessions"))),
			sessionConfig: options?.sessionConfig,
			sessionOptions: options?.sessionOptions,
		});
		await runtime.session.bindExtensions({});

		cleanups.push(async () => {
			await runtime.dispose();
			faux.unregister();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});

		return { runtime, faux, tempDir };
	}

	function createRuntimeWithFakeSession(options?: { onShutdown?: () => void }) {
		const disposeSession = vi.fn();
		const session = {
			sessionManager: { cleanupRotationTemps: () => {} },
			extensionRunner: {
				hasHandlers: (event: string) => event === "session_shutdown" && options?.onShutdown !== undefined,
				emit: async () => {
					options?.onShutdown?.();
				},
			},
			setSubagentRuntimeHost: vi.fn(),
			dispose: disposeSession,
			disposeAsync: disposeSession,
		} as unknown as AgentSession;
		const services = {
			cwd: "/tmp",
			agentDir: "/tmp",
			authStorage: AuthStorage.inMemory(),
		} as unknown as AgentSessionServices;
		const createRuntime: CreateAgentSessionRuntimeFactory = async () => {
			throw new Error("unexpected runtime creation");
		};
		const runtime = new AgentSessionRuntime(session, services, createRuntime);
		return { runtime, disposeSession };
	}

	it("clears the provider cause when the session gains a model", async () => {
		const cause = "Cannot find the claude executable";
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendModelChange("unavailable", "missing");
		const availability = vi.spyOn(ModelRegistry.prototype, "refreshAvailableModels").mockResolvedValue([]);
		try {
			const { runtime, faux } = await createRuntimeForTest(
				(pi) => pi.registerProvider("unavailable", { missingAuthMessage: cause }),
				{ bootstrapModel: false, sessionManager },
			);
			expect(runtime.session.model?.provider).toBe("unknown");
			expect(runtime.modelFallbackMessage).toBe(cause);
			await runtime.session.setModel(faux.getModel());
			expect(runtime.modelFallbackMessage).toBeUndefined();
		} finally {
			availability.mockRestore();
		}
	});

	it("passes session config to replacement runtimes", async () => {
		const calls: Array<Parameters<CreateAgentSessionRuntimeFactory>[0]> = [];
		const sessionConfig: AgentSessionRuntimeConfig = {
			cwd: "/tmp/session-config-cwd",
			model: "faux-2",
			tools: ["bash"],
		};
		const { runtime } = await createRuntimeForTest(() => {}, {
			sessionConfig,
			onCreateRuntime: (call) => calls.push(call),
		});

		expect(calls).toHaveLength(1);
		expect(calls[0]?.sessionConfig).toBe(sessionConfig);

		await runtime.newSession();

		expect(calls).toHaveLength(2);
		expect(calls[1]?.sessionConfig).toBe(sessionConfig);
	});

	it("copies depth across new-session parent reference edges", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		const parentSession = runtime.session.sessionFile;
		if (!parentSession) throw new Error("Missing parent session file");

		await runtime.newSession({ parentSession });

		expect(runtime.session.sessionManager.getHeader()).toMatchObject({ parentSession, rlmDepth: 0 });
	});

	it("uses effective runtime depth for a parented new session from a legacy header", async () => {
		const tempDir = join(tmpdir(), `pi-runtime-legacy-new-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const sessionManager = SessionManager.create(tempDir, join(tempDir, "sessions"));
		sessionManager.newSession({ rlmDepth: undefined });
		const parentSession = sessionManager.getSessionFile();
		if (!parentSession) throw new Error("Missing parent session file");
		const { runtime } = await createRuntimeForTest(() => {}, {
			cwd: tempDir,
			sessionManager,
			sessionOptions: { rlmDepth: 2 },
		});

		await runtime.newSession({ parentSession });

		expect(runtime.session.sessionManager.getHeader()).toMatchObject({ parentSession, rlmDepth: 2 });
	});

	it.each([false, true])(
		"uses the effective runtime depth when forking a legacy session before its first entry (inMemory=%s)",
		async (inMemory) => {
			const tempDir = join(tmpdir(), `pi-runtime-legacy-fork-${Date.now()}-${Math.random().toString(36).slice(2)}`);
			const sessionManager = inMemory
				? SessionManager.inMemory(tempDir)
				: SessionManager.create(tempDir, join(tempDir, "sessions"));
			sessionManager.newSession({ rlmDepth: undefined });
			const firstEntry = sessionManager.appendMessage({ role: "user", content: "fork here", timestamp: 1 });
			const { runtime } = await createRuntimeForTest(() => {}, {
				cwd: tempDir,
				sessionManager,
				sessionOptions: { rlmDepth: 2 },
			});

			await runtime.fork(firstEntry);

			expect(runtime.session.sessionManager.getHeader()?.rlmDepth).toBe(2);
			expect(runtime.session.rlmDepth).toBe(2);
		},
	);

	it.each(["rotated", "refresh failure", "dispose failure"])(
		"disposal waits for a held OAuth refresh: %s (pi #11692)",
		async (outcome) => {
			const harness = await createHarness();
			cleanups.push(() => harness.cleanup());
			vi.stubGlobal(
				"fetch",
				vi.fn(() => {
					throw new Error("Network forbidden in OAuth disposal tests");
				}),
			);
			cleanups.push(() => {
				vi.unstubAllGlobals();
			});
			const authPath = join(harness.tempDir, "auth.json");
			const authStorage = AuthStorage.create(authPath);
			const providerId = "runtime-drain-oauth";
			authStorage.set(providerId, { type: "oauth", access: "old", refresh: "old-refresh", expires: 0 });
			const services = await createAgentSessionServices({
				cwd: harness.tempDir,
				agentDir: harness.tempDir,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true },
			});
			const unusedFactory: CreateAgentSessionRuntimeFactory = async () => {
				throw new Error("unused replacement");
			};
			const runtime = new AgentSessionRuntime(harness.session, services, unusedFactory);
			let markStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				markStarted = resolve;
			});
			let respond!: () => void;
			const response = new Promise<void>((resolve) => {
				respond = resolve;
			});
			const rotated = { access: "rotated", refresh: "rotated-refresh", expires: Date.now() + 60_000 };
			registerOAuthProvider({
				id: providerId,
				name: "Runtime Drain OAuth",
				login: async () => rotated,
				refreshToken: async () => {
					markStarted();
					await response;
					if (outcome === "refresh failure") throw new Error("invalid_grant");
					return rotated;
				},
				getApiKey: (credential) => credential.access,
			});
			cleanups.push(() => unregisterOAuthProvider(providerId));
			const disposeError = new Error("invalidate failed");
			if (outcome === "dispose failure")
				runtime.setBeforeSessionInvalidate(() => {
					throw disposeError;
				});
			const lookup = authStorage.getApiKeyWithSourceToken(providerId);
			await started;
			let disposed = false;
			const disposing = runtime.dispose();
			void disposing.then(
				() => {
					disposed = true;
				},
				() => {
					disposed = true;
				},
			);
			try {
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(disposed).toBe(false);
			} finally {
				respond();
				await Promise.allSettled([lookup, disposing]);
			}
			if (outcome === "dispose failure") await expect(disposing).rejects.toBe(disposeError);
			else await expect(disposing).resolves.toBeUndefined();
			if (outcome === "refresh failure") {
				await expect(lookup).resolves.toEqual({});
				expect(authStorage.drainErrors()).toEqual([new Error(`Failed to refresh OAuth token for ${providerId}`)]);
			} else {
				await expect(lookup).resolves.toMatchObject({ apiKey: "rotated" });
				expect(AuthStorage.create(authPath).get(providerId)).toEqual({ type: "oauth", ...rotated });
				expect(authStorage.drainErrors()).toEqual([]);
			}
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("disposes a runtime only once across repeated teardown calls", async () => {
		const shutdownEvents: SessionShutdownEvent[] = [];
		const beforeInvalidate = vi.fn();
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_shutdown", (event) => {
				shutdownEvents.push(event);
			});
		});
		runtime.setBeforeSessionInvalidate(beforeInvalidate);

		await Promise.all([runtime.dispose(), runtime.dispose()]);
		await runtime.dispose();

		expect(shutdownEvents).toEqual([{ type: "session_shutdown", reason: "quit" }]);
		expect(beforeInvalidate).toHaveBeenCalledTimes(1);
	});

	it("does not replay shutdown events when runtime disposal throws", async () => {
		let shutdownCount = 0;
		const { runtime, disposeSession } = createRuntimeWithFakeSession({
			onShutdown: () => {
				shutdownCount += 1;
			},
		});
		runtime.setBeforeSessionInvalidate(() => {
			throw new Error("invalidate failed");
		});

		await expect(runtime.dispose()).rejects.toThrow("invalidate failed");
		await expect(runtime.dispose()).rejects.toThrow("invalidate failed");

		expect(shutdownCount).toBe(1);
		expect(disposeSession).toHaveBeenCalledTimes(1);
	});

	it("continues disposing tracked subagents after one child dispose fails", async () => {
		const { runtime } = createRuntimeWithFakeSession();
		const firstDispose = vi.fn(async () => {
			throw new Error("first child failed");
		});
		const secondDispose = vi.fn(async () => {});
		const firstChild = { dispose: firstDispose } as unknown as AgentSessionRuntime;
		const secondChild = { dispose: secondDispose } as unknown as AgentSessionRuntime;
		const runtimeWithSubagents = runtime as unknown as RuntimeSubagentMapAccess;
		runtimeWithSubagents.subagentRuntimes.set("first", firstChild);
		runtimeWithSubagents.subagentRuntimes.set("second", secondChild);

		await expect(runtime.dispose()).rejects.toThrow("first child failed");

		expect(firstDispose).toHaveBeenCalledTimes(1);
		expect(secondDispose).toHaveBeenCalledTimes(1);
	});

	it("deletes exact and replaced in-process RLM child runtimes and retained sessions", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		const childSession = {} as AgentSession;
		const disposeRuntime = vi.fn(async () => {});
		const childRuntime = { session: childSession, dispose: disposeRuntime } as unknown as AgentSessionRuntime;
		const runtimeWithSubagents = runtime as unknown as RuntimeSubagentMapAccess;
		runtimeWithSubagents.subagentRuntimes.set("child-1", childRuntime);

		await runtime.deleteRlmSubagentRuntime("child-1", childSession);

		expect(disposeRuntime).toHaveBeenCalledOnce();
		expect(runtimeWithSubagents.subagentRuntimes.has("child-1")).toBe(false);

		const currentSession = {} as AgentSession;
		const disposeReplacedRuntime = vi.fn(async () => {});
		const replacedRuntime = {
			session: currentSession,
			dispose: disposeReplacedRuntime,
		} as unknown as AgentSessionRuntime;
		const disposeStaleSession = vi.fn(async () => {});
		const staleSession = { disposeAsync: disposeStaleSession } as unknown as AgentSession;
		runtimeWithSubagents.subagentRuntimes.set("replaced-child", replacedRuntime);

		await runtime.deleteRlmSubagentRuntime("replaced-child", staleSession);

		expect(disposeReplacedRuntime).toHaveBeenCalledOnce();
		expect(disposeStaleSession).toHaveBeenCalledOnce();
		expect(runtimeWithSubagents.subagentRuntimes.has("replaced-child")).toBe(false);

		const disposeRetained = vi.fn(async () => {});
		const retainedSession = { disposeAsync: disposeRetained } as unknown as AgentSession;
		await runtime.deleteRlmSubagentRuntime("retained-child", retainedSession);
		expect(disposeRetained).toHaveBeenCalledOnce();
	});

	it.each([false, true])("persists the runtime-created child header (inMemory=%s)", async (inMemory) => {
		const { runtime, faux, tempDir } = await createRuntimeForTest(() => {}, { inMemory });
		const parent = runtime.session;
		expect(parent.rlmDepth).toBe(0);
		expect(Boolean(parent.sessionFile)).toBe(!inMemory);
		const sessionDir = join(tempDir, "depth-child");
		const { session: child } = await runtime.createRlmSubagentRuntime({
			parentSession: parent,
			id: "depth-child",
			prompt: "persist my tree position",
			sessionName: "depth-worker",
			sessionDir,
			model: faux.getModel(),
			thinkingLevel: "off",
			serviceTier: null,
			scopedModels: [],
			activeToolNames: [],
			customTools: [],
			includeGoals: false,
			includeCompactSkill: false,
			rlmDepth: 1,
			rlmMaxDepth: 2,
			rlmParentNodeId: "depth-child",
		});
		if (!child.sessionFile) throw new Error("Missing persisted child session path");

		const header = JSON.parse(readSessionHeaderLineSync(child.sessionFile) ?? "{}");
		expect(header).toMatchObject({ id: child.sessionId, rlmDepth: 1 });
		expect(header.parentSession).toBe(parent.sessionFile);
		expect(child.rlmDepth).toBe(header.rlmDepth);
		const sessionFiles = readdirSync(sessionDir).filter(
			(name) => name.endsWith(".jsonl") && name !== SEMANTIC_EDGES_LEDGER_FILENAME,
		);
		expect(sessionFiles).toEqual([basename(child.sessionFile)]);
	});

	it("publishes in-process RLM sessions before create resolves and rejects cancelled startup", async () => {
		const { runtime, faux, tempDir } = await createRuntimeForTest(() => {});
		const parentSession = runtime.session;
		const getRunStatus = vi.spyOn(parentSession, "getRlmChildRunStatus").mockReturnValue("running");
		let createResolved = false;
		const onSessionPublished = vi.fn((session: AgentSession) => {
			expect(createResolved).toBe(false);
			expect(session.sessionName).toBe("in-process-worker");
		});
		const baseOptions = {
			parentSession,
			prompt: "run in process",
			model: faux.getModel(),
			thinkingLevel: "off" as const,
			serviceTier: null,
			scopedModels: [],
			activeToolNames: [],
			customTools: [],
			includeGoals: false,
			includeCompactSkill: false,
			rlmDepth: 1,
			rlmMaxDepth: 2,
		};

		const childRuntime = await runtime.createRlmSubagentRuntime({
			...baseOptions,
			id: "in-process-child",
			sessionName: "in-process-worker",
			sessionDir: join(tempDir, "in-process-child"),
			rlmParentNodeId: "in-process-child",
			onSessionPublished,
		});
		createResolved = true;
		expect(onSessionPublished).toHaveBeenCalledOnce();
		await runtime.deleteRlmSubagentRuntime("in-process-child", childRuntime.session);

		getRunStatus.mockReturnValue("cancelled");
		await expect(
			runtime.createRlmSubagentRuntime({
				...baseOptions,
				id: "cancelled-child",
				sessionName: "cancelled-worker",
				sessionDir: join(tempDir, "cancelled-child"),
				rlmParentNodeId: "cancelled-child",
			}),
		).rejects.toThrow("startup was cancelled");
		expect((runtime as unknown as RuntimeSubagentMapAccess).subagentRuntimes.has("cancelled-child")).toBe(false);
	});

	it("releases a failed child run from the inline runtime host", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		const deleteRlmSubagentRuntime = vi.spyOn(runtime, "deleteRlmSubagentRuntime");
		vi.spyOn(runtime, "createRlmSubagentRuntime").mockImplementationOnce(async (options) => {
			const childRuntime = await AgentSessionRuntime.prototype.createRlmSubagentRuntime.call(runtime, options);
			vi.spyOn(childRuntime.session, "promptAndWait").mockRejectedValue(new Error("child run failed"));
			return childRuntime;
		});

		await runtime.session.runRlmChild("fail after startup");

		await vi.waitFor(() => expect(deleteRlmSubagentRuntime).toHaveBeenCalledOnce());
		expect(runtime.listSubagentRuntimes()).toEqual([]);
	});

	it("plumbs the parent agent identity into runtime-created child prompts", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		runtime.session.setSessionName("parent-worker");
		const childRuntime = await runtime.createRlmSubagentRuntime({
			parentSession: runtime.session,
			id: "parent-agent-child",
			prompt: "inspect parent identity",
			sessionName: "child-worker",
			sessionDir: join(runtime.cwd, "parent-agent-child"),
			model: runtime.session.model!,
			thinkingLevel: "off",
			serviceTier: null,
			scopedModels: [],
			activeToolNames: [],
			customTools: [],
			includeGoals: false,
			includeCompactSkill: false,
			rlmDepth: 1,
			rlmMaxDepth: 2,
			rlmParentNodeId: "parent-agent-child",
		});

		expect(childRuntime.session.systemPrompt).toContain("spawned by parent-worker");
		await runtime.deleteRlmSubagentRuntime("parent-agent-child", childRuntime.session);
	});

	it("plumbs semantic-edge ancestry into runtime-created child ledgers", async () => {
		const { runtime, tempDir } = await createRuntimeForTest(() => {});
		const spawnedByRequestId = "a".repeat(32);
		const sessionDir = join(tempDir, "lineage-child");
		const childRuntime = await runtime.createRlmSubagentRuntime({
			parentSession: runtime.session,
			id: "lineage-child",
			prompt: "carry ancestry",
			sessionName: "lineage-worker",
			sessionDir,
			model: runtime.session.model!,
			thinkingLevel: "off",
			serviceTier: null,
			scopedModels: [],
			activeToolNames: [],
			customTools: [],
			includeGoals: false,
			includeCompactSkill: false,
			rlmDepth: 1,
			rlmMaxDepth: 2,
			rlmParentNodeId: "lineage-child",
			spawnedByRequestId,
		});

		expect(readSemanticEdgeLedger(join(sessionDir, SEMANTIC_EDGES_LEDGER_FILENAME))[0]).toMatchObject({
			type: "session_registered",
			parent_session_id: runtime.session.sessionId,
			spawned_by_request_id: spawnedByRequestId,
		});
		await runtime.deleteRlmSubagentRuntime("lineage-child", childRuntime.session);
	});

	it.each([false, true])(
		"PR #57 restores a draft through the production factory with CLI overrides=%s",
		async (explicit) => {
			const h = await createHarness({
				models: [
					{ id: "faux-1", reasoning: true },
					{ id: "faux-2", reasoning: true },
				],
			});
			cleanups.push(h.cleanup);
			const provider = h.getModel().provider;
			writeFileSync(
				join(h.tempDir, "settings.json"),
				JSON.stringify({ defaultProvider: provider, defaultModel: "faux-1", defaultThinkingLevel: "low" }),
			);
			const draft = SessionManager.create(h.tempDir, join(h.tempDir, "sessions"));
			draft.appendModelChange(provider, "faux-2");
			draft.appendThinkingLevelChange("high");
			draft.flushNow();
			const factory = createDefaultRuntimeFactory(
				{
					models: [`${provider}/faux-1:low`],
					model: explicit ? `${provider}/faux-1:low` : undefined,
					thinking: explicit ? "medium" : undefined,
					noTools: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					telemetryDisabled: true,
				},
				[
					(pi) =>
						pi.registerProvider(provider, {
							baseUrl: h.getModel().baseUrl,
							apiKey: "faux-key",
							api: h.faux.api,
							models: h.models,
						}),
				],
			);
			const created = await factory({
				cwd: h.tempDir,
				agentDir: h.tempDir,
				sessionManager: SessionManager.open(draft.getSessionFile()!),
				sessionStartEvent: { type: "session_start", reason: "resume" },
				sessionOptions: { rlmDepth: 1 },
			});
			cleanups.push(() => created.session.dispose());
			expect([created.session.model?.id, created.session.thinkingLevel]).toEqual(
				explicit ? ["faux-1", "medium"] : ["faux-2", "high"],
			);
		},
	);

	it.each(["empty-branch fork", "runtime-hosted RLM child", "saved selection"])(
		"keeps the destination model through the production factory: %s",
		async (operation) => {
			const h = await createHarness();
			cleanups.push(h.cleanup);
			const registered = h.getModel();
			const custom = { ...registered, id: "custom-model" };
			const factory = createDefaultRuntimeFactory(
				{
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					telemetryDisabled: true,
				},
				[
					(pi) =>
						pi.registerProvider(registered.provider, {
							baseUrl: registered.baseUrl,
							apiKey: "faux-key",
							api: registered.api,
							models: h.models,
						}),
				],
			);
			const sessionManager = SessionManager.create(h.tempDir, join(h.tempDir, "sessions"));
			const saved = operation === "saved selection";
			if (saved) sessionManager.appendModelChange(registered.provider, registered.id);
			const runtime = await createAgentSessionRuntime(factory, {
				cwd: h.tempDir,
				agentDir: h.tempDir,
				sessionManager,
				sessionOptions: { rlmDepth: 1, model: saved ? { ...custom, provider: "removed-provider" } : registered },
			});
			cleanups.push(() => runtime.dispose());

			if (saved) {
				expect(runtime.session.model?.id).toBe(registered.id);
				expect(sessionManager.buildSessionContext().model).toEqual({
					provider: registered.provider,
					modelId: registered.id,
				});
				return;
			}
			await runtime.session.setModel(custom, { persist: false });
			let session: AgentSession;
			if (operation === "empty-branch fork") {
				const first = sessionManager.appendMessage(userMsg("first message"));
				sessionManager.appendMessage(assistantMsg("saved reply"));
				await runtime.fork(first);
				session = runtime.session;
			} else {
				const child = await runtime.createRlmSubagentRuntime({
					parentSession: runtime.session,
					id: "child",
					prompt: "child prompt",
					sessionName: "child",
					sessionDir: join(h.tempDir, "child"),
					model: custom,
					thinkingLevel: "off",
					serviceTier: null,
					scopedModels: [],
					activeToolNames: [],
					customTools: [],
					includeGoals: false,
					includeCompactSkill: false,
					rlmDepth: 2,
					rlmMaxDepth: 2,
					rlmParentNodeId: "child",
				});
				session = child.session;
			}
			expect(session.model?.id).toBe(custom.id);
		},
	);

	it.each(["first-message fork", "runtime-hosted RLM child"])(
		"reports a removed claude-sdk model without login guidance: %s",
		async (operation) => {
			for (const key of Object.keys(process.env)) {
				if (/(?:_API_KEY|_TOKEN)$/.test(key) || /^(?:AWS_|GOOGLE_CLOUD_|GCLOUD_)/.test(key))
					vi.stubEnv(key, undefined);
			}
			const cwd = mkdtempSync(join(tmpdir(), "pi-runtime-claude-sdk-"));
			cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
			const claudePath = join(cwd, "fixture-claude");
			writeFileSync(claudePath, "fixture", { mode: 0o700 });
			const config = join(cwd, "claude-sdk.json");
			writeFileSync(config, JSON.stringify({ enabled: true, claudePath }));
			const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
			const runtime = await createAgentSessionRuntime(
				createDefaultRuntimeFactory({
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					telemetryDisabled: true,
				}),
				{ cwd, agentDir: cwd, sessionManager, sessionOptions: { rlmDepth: 1 } },
			);
			cleanups.push(() => runtime.dispose());
			const parentSession = runtime.session;
			const model = parentSession.modelRegistry
				.getAvailable()
				.find((candidate) => candidate.provider === "claude-sdk");
			if (!model) throw Error("missing claude-sdk model before opt-out");
			await parentSession.setModel(model);
			writeFileSync(config, JSON.stringify({ enabled: false }));

			let session: AgentSession;
			if (operation === "first-message fork") {
				const first = sessionManager.appendMessage(userMsg("before opt-out"));
				sessionManager.appendMessage(assistantMsg("saved reply"));
				await runtime.fork(first);
				session = runtime.session;
			} else {
				const child = await runtime.createRlmSubagentRuntime({
					parentSession,
					id: "child",
					prompt: "after opt-out",
					sessionName: "child",
					sessionDir: join(cwd, "child"),
					model,
					thinkingLevel: "off",
					serviceTier: null,
					scopedModels: [],
					activeToolNames: [],
					customTools: [],
					includeGoals: false,
					includeCompactSkill: false,
					rlmDepth: 2,
					rlmMaxDepth: 2,
					rlmParentNodeId: "child",
				});
				session = child.session;
			}
			const prompt = session.prompt("after opt-out");
			await expect(prompt).rejects.toEqual(
				Error("Provider claude-sdk is not registered. Use /model to pick another model."),
			);
			expect(session.model?.provider).toBe("unknown");
		},
	);

	it("keeps semantic spawn lineage through the production runtime factory", async () => {
		const tempDir = join(tmpdir(), `pi-runtime-factory-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		vi.stubEnv("HOME", tempDir);
		cleanups.push(() => {
			vi.unstubAllEnvs();
		});
		mkdirSync(tempDir, { recursive: true });
		cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
		const faux = registerFauxProvider({ models: [{ id: "faux-1", reasoning: false }] });
		cleanups.push(() => faux.unregister());

		// The PRODUCTION factory (daemon workers and runtime hosts create every
		// session through it), not a test factory that forwards all options: the
		// original defect lived in its sessionOptions whitelist and stayed
		// invisible to factory-boundary assertions.
		const factory = createDefaultRuntimeFactory(
			{
				agentDir: tempDir,
				cwd: tempDir,
				sessionDir: join(tempDir, "sessions"),
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				telemetryDisabled: true,
			},
			[
				(pi: ExtensionAPI) => {
					pi.registerProvider(faux.getModel().provider, {
						baseUrl: faux.getModel().baseUrl,
						apiKey: "faux-key",
						api: faux.api,
						models: faux.models.map((registeredModel) => ({
							id: registeredModel.id,
							name: registeredModel.name,
							api: registeredModel.api,
							reasoning: registeredModel.reasoning,
							input: registeredModel.input,
							cost: registeredModel.cost,
							contextWindow: registeredModel.contextWindow,
							maxTokens: registeredModel.maxTokens,
						})),
					});
				},
			],
		);

		const childSessionDir = join(tempDir, "lineage-child");
		const spawnedByRequestId = "a".repeat(32);
		const created = await factory({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir, childSessionDir),
			sessionStartEvent: { type: "session_start", reason: "startup" },
			sessionOptions: {
				model: faux.getModel(),
				thinkingLevel: "off",
				rlmDepth: 1,
				rlmMaxDepth: 2,
				rlmSessionDir: childSessionDir,
				rlmParentNodeId: "lineage-child",
				rlmParentAgent: "parent-worker",
				semanticParentSessionId: "parent-session-id",
				semanticSpawnedByRequestId: spawnedByRequestId,
			},
		});
		cleanups.push(() => created.session.dispose());
		expect(created.services.modelRegistry.authStorage).toBe(created.services.authStorage);
		expect(created.services.authStorage.getPrimeCliConfigPath()).toBe(join(tempDir, ".prime", "config.json"));
		await created.session.bindExtensions({});

		const ledgerPath = join(childSessionDir, SEMANTIC_EDGES_LEDGER_FILENAME);
		expect(readSemanticEdgeLedger(ledgerPath)[0]).toMatchObject({
			type: "session_registered",
			parent_session_id: "parent-session-id",
			spawned_by_request_id: spawnedByRequestId,
		});

		faux.setResponses([fauxAssistantMessage("child work")]);
		await created.session.prompt("do the work");
		const edges = deriveSemanticEdges([readSemanticEdgeLedger(ledgerPath)]).edges;
		expect(edges.filter((edge) => edge.type === "subagent_call")).toMatchObject([
			{ source_request_id: spawnedByRequestId },
		]);
	});

	it("disposes hosted RLM children during session replacement", async () => {
		const disposeRlmSubagentRuntimes = vi.fn(async () => {});
		const host: SubagentRuntimeHost = {
			createRlmSubagentRuntime: async () => {
				throw new Error("unexpected child creation");
			},
			deleteRlmSubagentRuntime: async () => {},
			disposeRlmSubagentRuntimes,
		};
		const { runtime } = await createRuntimeForTest(() => {});
		runtime.setSubagentRuntimeHost(host);

		await runtime.newSession();

		expect(disposeRlmSubagentRuntimes).toHaveBeenCalledTimes(1);
	});

	it("persists message_end assistant replacements to the session manager", async () => {
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("message_end", (event) => {
				if (event.message.role !== "assistant") return;

				return {
					message: {
						...event.message,
						usage: {
							...event.message.usage,
							cost: {
								...event.message.usage.cost,
								total: 0.123,
							},
						},
					},
				};
			});
		});

		await runtime.session.prompt("hello");

		const sessionAssistant = runtime.session.messages.find((message) => message.role === "assistant");
		expect(sessionAssistant?.role).toBe("assistant");
		if (sessionAssistant?.role !== "assistant") {
			throw new Error("missing assistant message");
		}
		expect(sessionAssistant.usage.cost.total).toBe(0.123);

		const persistedAssistant = runtime.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message")
			.map((entry) => entry.message)
			.find((message) => message.role === "assistant");
		expect(persistedAssistant?.role).toBe("assistant");
		if (persistedAssistant?.role !== "assistant") {
			throw new Error("missing persisted assistant message");
		}
		expect(persistedAssistant.usage.cost.total).toBe(0.123);
	});

	it("emits session_before_switch and session_start for new and resume flows", async () => {
		vi.stubEnv(SESSION_LEASES_ENABLED_ENV, "1");
		const events: RecordedSessionEvent[] = [];
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		expect(events).toEqual([{ type: "session_start", reason: "startup" }]);
		events.length = 0;

		await runtime.session.prompt("hello");
		const originalSessionFile = runtime.session.sessionFile;
		const originalSession = runtime.session;

		const newSessionResult = await runtime.newSession();
		expect(newSessionResult.cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		expect(runtime.session).not.toBe(originalSession);
		expect(conversationMessages(runtime.session)).toEqual([]);
		const secondSessionFile = runtime.session.sessionFile;
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "new", targetSessionFile: undefined },
			{ type: "session_shutdown", reason: "new", targetSessionFile: secondSessionFile },
			{ type: "session_start", reason: "new", previousSessionFile: originalSessionFile },
		]);

		events.length = 0;
		const archive = sessionArchivePath(originalSessionFile!, originalSession.sessionId, 0);
		mkdirSync(join(archive, ".."), { recursive: true });
		const dead = `${archive}.999999.11111111-1111-4111-8111-111111111111.tmp`;
		const live = `${archive}.${process.pid}.11111111-1111-4111-8111-111111111111.tmp`;
		for (const path of [dead, live]) writeFileSync(path, "temp");
		const switchResult = await runtime.switchSession(originalSessionFile!);
		expect(existsSync(dead)).toBe(false);
		expect(existsSync(live)).toBe(true);
		expect(switchResult.cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_shutdown", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_start", reason: "resume", previousSessionFile: secondSessionFile },
		]);
	});

	it("honors session_before_switch cancellation for new and resume", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelReason: "new" | "resume" | undefined;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
				if (event.reason === cancelReason) {
					return { cancel: true };
				}
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		await runtime.session.prompt("hello");
		const originalSessionFile = runtime.session.sessionFile;

		cancelReason = "new";
		const newResult = await runtime.newSession();
		expect(newResult.cancelled).toBe(true);
		expect(runtime.session.sessionFile).toBe(originalSessionFile);

		events.length = 0;
		const otherDir = join(tmpdir(), `pi-runtime-other-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(otherDir, { recursive: true });
		const otherSession = SessionManager.create(otherDir, join(otherDir, "sessions"));
		otherSession.appendMessage({ role: "user", content: [{ type: "text", text: "other" }], timestamp: Date.now() });
		const otherSessionFile = otherSession.getSessionFile();
		cancelReason = "resume";
		const resumeResult = await runtime.switchSession(otherSessionFile!);
		expect(resumeResult.cancelled).toBe(true);
		expect(runtime.session.sessionFile).toBe(originalSessionFile);
	});

	it("emits session_before_fork and session_start and honors cancellation", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelNextFork = false;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_fork", (event) => {
				events.push(event);
				if (cancelNextFork) {
					cancelNextFork = false;
					return { cancel: true };
				}
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		events.length = 0;
		await runtime.session.prompt("hello");
		const userMessage = runtime.session.getUserMessagesForForking()[0]!;
		const previousSessionFile = runtime.session.sessionFile;

		const successResult = await runtime.fork(userMessage.entryId);
		expect(successResult.cancelled).toBe(false);
		expect(successResult.selectedText).toBe("hello");
		await runtime.session.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_fork", entryId: userMessage.entryId, position: "before" },
			{ type: "session_shutdown", reason: "fork", targetSessionFile: runtime.session.sessionFile },
			{ type: "session_start", reason: "fork", previousSessionFile },
		]);

		events.length = 0;
		cancelNextFork = true;
		const cancelResult = await runtime.fork(userMessage.entryId);
		expect(cancelResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: userMessage.entryId, position: "before" }]);

		events.length = 0;
		cancelNextFork = true;
		const cancelAtResult = await runtime.fork("missing-entry", { position: "at" });
		expect(cancelAtResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: "missing-entry", position: "at" }]);
	});

	it("forks before a selected middle prompt and preserves its selection metadata", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await runtime.session.prompt("Say one");
		await runtime.session.prompt("Say two");
		await runtime.session.prompt("Say three");
		const userMessages = runtime.session.getUserMessagesForForking();
		expect(userMessages.map((message) => message.text)).toEqual(["Say one", "Say two", "Say three"]);

		const result = await runtime.fork(userMessages[1]!.entryId);

		expect(result).toEqual({ cancelled: false, selectedText: "Say two" });
		expect(
			conversationMessages(runtime.session).map((message) =>
				message.role === "user"
					? typeof message.content === "string"
						? message.content
						: message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("")
					: message.role,
			),
		).toEqual(["Say one", "assistant"]);
		expect(runtime.session.sessionFile).toBeDefined();
	});

	it.each(["persisted", "in-memory", "root"])(
		"session-model forks before the first prompt keep the current model and effort (%s)",
		async (mode) => {
			const { runtime, faux } = await createRuntimeForTest(() => {}, {
				inMemory: mode === "in-memory",
				bootstrapModel: false,
			});
			if (mode === "root") runtime.session.sessionManager.newSession();
			const rootEntry =
				mode === "root" ? runtime.session.sessionManager.appendMessage(userMsg("fork here")) : undefined;
			await runtime.session.setModel({ ...faux.getModel("faux-2")!, reasoning: true });
			runtime.session.setThinkingLevel("high");
			if (rootEntry) runtime.session.sessionManager.appendMessage(fauxAssistantMessage("saved"));
			else await runtime.session.prompt("fork here");
			await runtime.fork(rootEntry ?? runtime.session.getUserMessagesForForking()[0]!.entryId);
			expect([runtime.session.model?.id, runtime.session.thinkingLevel]).toEqual(["faux-2", "high"]);
			expect(conversationMessages(runtime.session)).toEqual([]);
		},
	);

	it("forks before the first prompt in-memory and preserves its selection metadata", async () => {
		const { runtime } = await createRuntimeForTest(() => {}, { inMemory: true });
		await runtime.session.prompt("Say one");
		const userMessages = runtime.session.getUserMessagesForForking();

		const result = await runtime.fork(userMessages[0]!.entryId);

		expect(result).toEqual({ cancelled: false, selectedText: "Say one" });
		expect(conversationMessages(runtime.session)).toEqual([]);
		expect(runtime.session.sessionFile).toBeUndefined();
	});

	it("duplicates the current active branch when forking at the current position", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await runtime.session.prompt("hello");
		await runtime.session.prompt("again");

		const beforeMessages = conversationMessages(runtime.session).map((message) => ({
			role: message.role,
			text:
				message.role === "user"
					? typeof message.content === "string"
						? message.content
						: message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("")
					: undefined,
		}));
		const previousSessionFile = runtime.session.sessionFile;
		const leafId = runtime.session.sessionManager.getLeafId();
		expect(leafId).toBeTruthy();

		const result = await runtime.fork(leafId!, { position: "at" });
		expect(result).toEqual({ cancelled: false, selectedText: undefined });
		expect(runtime.session.sessionFile).not.toBe(previousSessionFile);
		expect(
			conversationMessages(runtime.session).map((message) => ({
				role: message.role,
				text:
					message.role === "user"
						? typeof message.content === "string"
							? message.content
							: message.content
									.filter((part): part is { type: "text"; text: string } => part.type === "text")
									.map((part) => part.text)
									.join("")
						: undefined,
			})),
		).toEqual(beforeMessages);
	});

	it("duplicates the current active branch in-memory when forking at the current position", async () => {
		const { runtime } = await createRuntimeForTest(() => {}, { inMemory: true });

		await runtime.session.prompt("hello");
		await runtime.session.prompt("again");

		const beforeMessages = conversationMessages(runtime.session).map((message) => ({
			role: message.role,
			text:
				message.role === "user"
					? typeof message.content === "string"
						? message.content
						: message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("")
					: undefined,
		}));
		const leafId = runtime.session.sessionManager.getLeafId();
		expect(leafId).toBeTruthy();
		expect(runtime.session.sessionFile).toBeUndefined();

		const result = await runtime.fork(leafId!, { position: "at" });
		expect(result).toEqual({ cancelled: false, selectedText: undefined });
		expect(runtime.session.sessionFile).toBeUndefined();
		expect(
			conversationMessages(runtime.session).map((message) => ({
				role: message.role,
				text:
					message.role === "user"
						? typeof message.content === "string"
							? message.content
							: message.content
									.filter((part): part is { type: "text"; text: string } => part.type === "text")
									.map((part) => part.text)
									.join("")
						: undefined,
			})),
		).toEqual(beforeMessages);
	});

	it("throws when forking with an invalid entry id", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await expect(runtime.fork("missing-entry")).rejects.toThrow("Invalid entry ID for forking");
	});

	it("updates the runtime session cwd on cross-cwd session replacement", async () => {
		const firstDir = join(tmpdir(), `pi-runtime-cwd-a-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const secondDir = join(tmpdir(), `pi-runtime-cwd-b-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(firstDir, { recursive: true });
		mkdirSync(secondDir, { recursive: true });
		const { runtime, faux, tempDir } = await createRuntimeForTest(() => {}, { cwd: firstDir });
		const otherAuthStorage = AuthStorage.inMemory();
		otherAuthStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const otherRuntimeOptions = {
			agentDir: tempDir,
			authStorage: otherAuthStorage,
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.getModel().provider, {
							baseUrl: faux.getModel().baseUrl,
							apiKey: "faux-key",
							api: faux.api,
							models: faux.models.map((registeredModel) => ({
								id: registeredModel.id,
								name: registeredModel.name,
								api: registeredModel.api,
								reasoning: registeredModel.reasoning,
								input: registeredModel.input,
								cost: registeredModel.cost,
								contextWindow: registeredModel.contextWindow,
								maxTokens: registeredModel.maxTokens,
							})),
						});
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		const createOtherRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			sessionManager,
			sessionStartEvent,
		}) => {
			const services = await createAgentSessionServices({
				...otherRuntimeOptions,
				cwd,
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const otherRuntime = await createAgentSessionRuntime(createOtherRuntime, {
			cwd: secondDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(secondDir, join(secondDir, "sessions")),
		});
		cleanups.push(async () => {
			await otherRuntime.dispose();
		});
		await otherRuntime.session.prompt("other");
		const otherSessionFile = otherRuntime.session.sessionFile!;
		await otherRuntime.dispose();

		await runtime.switchSession(otherSessionFile);

		expect(realpathSync(runtime.session.sessionManager.getCwd())).toBe(realpathSync(secondDir));
		expect(realpathSync(runtime.cwd)).toBe(realpathSync(secondDir));
	});

	it("restores model and thinking state from the destination session", async () => {
		const { runtime, faux, tempDir } = await createRuntimeForTest(() => {}, {
			bootstrapModel: false,
			bootstrapThinkingLevel: false,
		});
		const otherDir = join(tempDir, "other");
		mkdirSync(otherDir, { recursive: true });
		const otherAuthStorage = AuthStorage.inMemory();
		otherAuthStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const otherRuntimeOptions = {
			agentDir: tempDir,
			authStorage: otherAuthStorage,
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.getModel().provider, {
							baseUrl: faux.getModel().baseUrl,
							apiKey: "faux-key",
							api: faux.api,
							models: faux.models.map((registeredModel) => ({
								id: registeredModel.id,
								name: registeredModel.name,
								api: registeredModel.api,
								reasoning: registeredModel.reasoning,
								input: registeredModel.input,
								cost: registeredModel.cost,
								contextWindow: registeredModel.contextWindow,
								maxTokens: registeredModel.maxTokens,
							})),
						});
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		const createOtherRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			sessionManager,
			sessionStartEvent,
		}) => {
			const services = await createAgentSessionServices({
				...otherRuntimeOptions,
				cwd,
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const otherRuntime = await createAgentSessionRuntime(createOtherRuntime, {
			cwd: otherDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(otherDir, join(otherDir, "sessions")),
		});
		cleanups.push(async () => {
			await otherRuntime.dispose();
		});
		await otherRuntime.session.setModel(faux.getModel("faux-2")!);
		otherRuntime.session.setThinkingLevel("off");
		await otherRuntime.session.prompt("hello");
		const targetSessionFile = otherRuntime.session.sessionFile!;
		await otherRuntime.dispose();

		await runtime.switchSession(targetSessionFile);

		expect(runtime.session.model?.id).toBe("faux-2");
		expect(runtime.session.thinkingLevel).toBe("off");
	});

	it("runs beforeSessionInvalidate after session_shutdown and before rebindSession", async () => {
		const phases: string[] = [];
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_shutdown", () => {
				phases.push("session_shutdown");
			});
		});
		const oldSession = runtime.session;
		runtime.setBeforeSessionInvalidate(() => {
			phases.push("beforeSessionInvalidate");
			expect(oldSession.extensionRunner.createContext().cwd).toBe(oldSession.sessionManager.getCwd());
		});
		runtime.setRebindSession(async () => {
			phases.push("rebindSession");
		});

		await runtime.newSession();

		expect(phases).toEqual(["session_shutdown", "beforeSessionInvalidate", "rebindSession"]);
		expect(() => oldSession.extensionRunner.createContext().cwd).toThrow("stale after session replacement or reload");
		runtime.setBeforeSessionInvalidate(undefined);
		runtime.setRebindSession(undefined);
	});

	it("releases a replacement lease when current-session teardown fails", async () => {
		vi.stubEnv(SESSION_LEASES_ENABLED_ENV, "1");
		vi.stubEnv(SESSION_LEASE_OWNER_ID_ENV, "runtime-events");
		const { runtime } = await createRuntimeForTest(() => {});
		runtime.setBeforeSessionInvalidate(() => {
			throw new Error("teardown failed");
		});

		await expect(runtime.newSession()).rejects.toThrow("teardown failed");
		runtime.setBeforeSessionInvalidate(undefined);
		const leaseRoot = join(runtime.services.agentDir, "session-leases");
		expect(readdirSync(leaseRoot).filter((entry) => entry.endsWith(".lock"))).toHaveLength(1);
	});

	describe("importFromJsonl and the session folder (#834)", () => {
		function savedSession(cwd: string, folder: string, text: string, fileName: string): string {
			const saved = SessionManager.create(cwd, folder);
			saved.appendMessage(userMsg(text));
			saved.appendMessage(assistantMsg("reply"));
			const path = join(folder, fileName);
			copyFileSync(saved.getSessionFile()!, path);
			rmSync(saved.getSessionFile()!);
			return path;
		}

		async function importFixture(onSwitch: (sessions: string) => void = () => {}) {
			const created = await createRuntimeForTest((pi: ExtensionAPI) => {
				pi.on("session_before_switch", () => onSwitch(sessions));
			});
			const { runtime, tempDir } = created;
			const sessions = runtime.session.sessionManager.getSessionDir();
			const incoming = savedSession(tempDir, join(tempDir, "incoming"), "incoming", "same.jsonl");
			await runtime.session.prompt("current");
			return { runtime, tempDir, sessions, incoming };
		}

		function firstText(runtime: AgentSessionRuntime): string {
			return getMessageText(conversationMessages(runtime.session)[0]);
		}

		it("refuses an existing file name and leaves both files and the current session alone", async () => {
			const switches = vi.fn();
			const { runtime, tempDir, sessions, incoming } = await importFixture(switches);
			const target = savedSession(tempDir, sessions, "saved", "same.jsonl");
			const before = [target, incoming].map((path) => readFileSync(path, "utf8"));
			const current = runtime.session;

			const importing = runtime.importFromJsonl(incoming);
			await expect(importing).rejects.toBeInstanceOf(SessionImportRefusedError);
			await expect(importing).rejects.toThrow(target);

			expect([target, incoming].map((path) => readFileSync(path, "utf8"))).toEqual(before);
			expect(runtime.session).toBe(current);
			expect(switches).not.toHaveBeenCalled();
		});

		it("refuses a file that appears while an extension decides about the switch", async () => {
			const { runtime, sessions, incoming } = await importFixture((folder) =>
				writeFileSync(join(folder, "same.jsonl"), "someone else"),
			);
			const current = runtime.session;

			await expect(runtime.importFromJsonl(incoming)).rejects.toBeInstanceOf(SessionImportRefusedError);

			expect(readFileSync(join(sessions, "same.jsonl"), "utf8")).toBe("someone else");
			expect(runtime.session).toBe(current);
		});

		it("keeps a file that appears when the input then goes away", async () => {
			let source = "";
			const { runtime, sessions, incoming } = await importFixture((folder) => {
				writeFileSync(join(folder, "same.jsonl"), "someone else");
				rmSync(source);
			});
			source = incoming;

			await expect(runtime.importFromJsonl(incoming)).rejects.toBeInstanceOf(SessionImportFileNotFoundError);

			expect(readFileSync(join(sessions, "same.jsonl"), "utf8")).toBe("someone else");
		});

		it("refuses a file with the name of the current session", async () => {
			const { runtime, incoming, tempDir } = await importFixture();
			const currentFile = runtime.session.sessionFile!;
			const renamed = join(tempDir, basename(currentFile));
			copyFileSync(incoming, renamed);
			const before = readFileSync(currentFile, "utf8");

			await expect(runtime.importFromJsonl(renamed)).rejects.toBeInstanceOf(SessionImportRefusedError);

			expect(readFileSync(currentFile, "utf8")).toBe(before);
		});

		it("copies to a free name and keeps the source", async () => {
			const { runtime, sessions, incoming } = await importFixture();
			const before = readFileSync(incoming, "utf8");

			expect(await runtime.importFromJsonl(incoming)).toEqual({ cancelled: false });

			expect(runtime.session.sessionFile).toBe(join(sessions, "same.jsonl"));
			expect(firstText(runtime)).toBe("incoming");
			expect(readFileSync(incoming, "utf8")).toBe(before);
		});

		it.each(["direct", "linked folder"])("opens a file already in the session folder: %s", async (way) => {
			const { runtime, tempDir, sessions } = await importFixture();
			const target = savedSession(tempDir, sessions, "saved", "same.jsonl");
			const link = join(tempDir, "linked");
			symlinkSync(sessions, link, "junction");

			await runtime.importFromJsonl(way === "direct" ? target : join(link, "same.jsonl"));

			expect(runtime.session.sessionFile).toBe(target);
			expect(firstText(runtime)).toBe("saved");
		});

		it.each([
			["no session header", () => '{"type":"message","id":"a"}\n{"type":"message","id":"b"}\n', "damaged.jsonl"],
			[
				"a header that cannot be opened",
				(valid: string) => {
					const [header, ...rest] = valid.split("\n");
					return [JSON.stringify({ ...JSON.parse(header), parentSession: 5, rlmDepth: undefined }), ...rest].join(
						"\n",
					);
				},
				"must be of type string",
			],
		])("refuses an input with %s before the switch starts", async (_, damage, message) => {
			const switches = vi.fn();
			const { runtime, tempDir, sessions, incoming } = await importFixture(switches);
			const files = readdirSync(sessions);
			const damaged = join(tempDir, "damaged.jsonl");
			writeFileSync(damaged, damage(readFileSync(incoming, "utf8")));
			const before = readFileSync(damaged, "utf8");
			const current = runtime.session;

			await expect(runtime.importFromJsonl(damaged)).rejects.toThrow(message);

			// Nothing runs between this check and the first write, so a call here would mean that a copy can appear.
			expect(switches).not.toHaveBeenCalled();
			expect(readdirSync(sessions)).toEqual(files);
			expect(readFileSync(damaged, "utf8")).toBe(before);
			expect(runtime.session).toBe(current);
		});

		it("refuses an input that is damaged while an extension decides, without a copy", async () => {
			let source = "";
			const { runtime, sessions, incoming } = await importFixture(() => writeFileSync(source, "{broken\n"));
			source = incoming;
			const files = readdirSync(sessions);

			await expect(runtime.importFromJsonl(incoming)).rejects.toThrow("same.jsonl");

			expect(readdirSync(sessions)).toEqual(files);
		});

		it("imports an input that Prime can repair and leaves the source as it was", async () => {
			const { runtime, incoming } = await importFixture();
			const damaged = `\0\0${readFileSync(incoming, "utf8")}{"type":"mess`;
			writeFileSync(incoming, damaged);

			await runtime.importFromJsonl(incoming);

			expect(firstText(runtime)).toBe("incoming");
			expect(readFileSync(incoming, "utf8")).toBe(damaged);
		});

		it("does not open another file that takes the name of a linked input", async () => {
			let target = "";
			const { runtime, tempDir, sessions } = await importFixture(() => {
				rmSync(target);
				writeFileSync(target, "someone else");
			});
			const saved = savedSession(tempDir, sessions, "saved", "same.jsonl");
			const linked = join(tempDir, "same.jsonl");
			linkSync(saved, linked);
			target = saved;
			const current = runtime.session;

			await expect(runtime.importFromJsonl(linked)).rejects.toBeInstanceOf(SessionImportRefusedError);

			expect(readFileSync(saved, "utf8")).toBe("someone else");
			expect(runtime.session).toBe(current);
		});

		it.each([
			["name taken", "works"],
			["name taken", "fails"],
			["input gone", "fails"],
			["folder gone", "fails"],
		])("cancels the mesh barrier after a late refusal: %s, restart %s", async (reason, restart) => {
			let source = "";
			let project = "";
			const { runtime, tempDir } = await importFixture((folder) => {
				if (reason === "input gone") rmSync(source);
				else if (reason === "folder gone") rmSync(project, { recursive: true });
				else writeFileSync(join(folder, "late.jsonl"), "someone else");
			});
			project = join(tempDir, "project");
			mkdirSync(project);
			const incoming = savedSession(project, join(tempDir, "incoming"), "incoming", "late.jsonl");
			source = incoming;
			const finish = vi.fn(async () => {
				if (restart === "fails") throw new Error("restart failed");
			});
			runtime.setReplacementBarrier(async () => ({ finish }));

			const thrown = await runtime.importFromJsonl(incoming).catch((failure: unknown) => failure as Error);
			if (!(thrown instanceof Error)) throw new Error("The import was not refused");
			// The window sees the error after its way through the daemon response.
			const error = deserializeDaemonError({
				type: "response",
				command: "import_jsonl",
				success: false,
				error: thrown.message,
				errorInfo: serializeDaemonError(thrown),
			});

			expect(error).toBeInstanceOf(SessionImportRefusedError);
			expect(finish.mock.calls).toEqual([["cancelled"]]);
			const warning = "Reopen it to restore delivery.";
			if (restart === "fails") expect(error).toHaveProperty("message", expect.stringContaining(warning));
			else expect(error).not.toHaveProperty("message", expect.stringContaining(warning));
		});

		it("refuses a broken link that holds the file name and creates nothing at its target", async () => {
			vi.stubEnv(SESSION_LEASES_ENABLED_ENV, "1");
			vi.stubEnv(SESSION_LEASE_OWNER_ID_ENV, "import");
			const { runtime, tempDir, sessions, incoming } = await importFixture();
			const missing = join(tempDir, "missing");
			symlinkSync(join(missing, "same.jsonl"), join(sessions, "same.jsonl"), "junction");

			await expect(runtime.importFromJsonl(incoming)).rejects.toBeInstanceOf(SessionImportRefusedError);

			expect(existsSync(missing)).toBe(false);
		});

		it.each(["another folder, damaged", "another folder, other case", "the session folder"])(
			"refuses another session under the unwritten name of the current one: from %s",
			async (from) => {
				const { runtime, tempDir } = await createRuntimeForTest(() => {});
				const reserved = runtime.session.sessionFile!;
				const folder = from === "the session folder" ? dirname(reserved) : join(tempDir, "incoming");
				const name = from.endsWith("other case")
					? basename(reserved, ".jsonl").concat(".JSONL")
					: basename(reserved);
				expect(existsSync(reserved)).toBe(false);
				const incoming = savedSession(tempDir, folder, "incoming", name);
				// A damage error would close the window; the name is refused first.
				if (from.endsWith("damaged")) writeFileSync(incoming, "{broken\n");
				const before = readFileSync(incoming, "utf8");
				const files = readdirSync(dirname(reserved));

				await expect(runtime.importFromJsonl(incoming)).rejects.toBeInstanceOf(SessionImportRefusedError);

				expect(readFileSync(incoming, "utf8")).toBe(before);
				expect(readdirSync(dirname(reserved))).toEqual(files);
			},
		);

		it.each(["another folder", "the session folder"])(
			"refuses another session under the unwritten current name through a linked session folder: from %s",
			async (from) => {
				const { runtime, tempDir } = await createRuntimeForTest(() => {});
				const reserved = runtime.session.sessionFile!;
				const sessions = dirname(reserved);
				const link = join(tempDir, "linked");
				symlinkSync(sessions, link, "junction");
				vi.spyOn(runtime.session.sessionManager, "getSessionDir").mockReturnValue(link);
				const folder = from === "the session folder" ? sessions : join(tempDir, "incoming");
				const incoming = savedSession(tempDir, folder, "incoming", basename(reserved));
				const before = readFileSync(incoming, "utf8");
				const files = readdirSync(sessions);

				await expect(runtime.importFromJsonl(incoming)).rejects.toBeInstanceOf(SessionImportRefusedError);

				expect(readFileSync(incoming, "utf8")).toBe(before);
				expect(readdirSync(sessions)).toEqual(files);
			},
		);

		it("opens the written file of the current session through a linked session folder", async () => {
			const { runtime, tempDir, sessions } = await importFixture();
			const link = join(tempDir, "linked");
			symlinkSync(sessions, link, "junction");
			vi.spyOn(runtime.session.sessionManager, "getSessionDir").mockReturnValue(link);

			expect(await runtime.importFromJsonl(runtime.session.sessionFile!)).toEqual({ cancelled: false });

			expect(firstText(runtime)).toBe("current");
		});

		it("refuses a copy of the current session while its own file is missing", async () => {
			const { runtime, tempDir } = await importFixture();
			const current = runtime.session.sessionFile!;
			const incoming = join(tempDir, basename(current));
			copyFileSync(current, incoming);
			rmSync(current);

			await expect(runtime.importFromJsonl(incoming)).rejects.toBeInstanceOf(SessionImportRefusedError);

			expect(existsSync(current)).toBe(false);
		});

		it("opens the written file of the current session in place", async () => {
			const { runtime } = await importFixture();
			const current = runtime.session.sessionFile!;

			expect(await runtime.importFromJsonl(current)).toEqual({ cancelled: false });

			expect(runtime.session.sessionFile).toBe(current);
			expect(firstText(runtime)).toBe("current");
		});

		it("keeps a file that appears right before the copy and keeps message delivery", async () => {
			const { runtime, sessions, incoming } = await importFixture();
			const target = join(sessions, "same.jsonl");
			const evidence = vi
				.spyOn(SessionManager, "assertImportEvidence")
				.mockImplementationOnce(() => {})
				.mockImplementationOnce(() => writeFileSync(target, "someone else"));
			onTestFinished(() => evidence.mockRestore());
			const finish = vi.fn(async () => {});
			runtime.setReplacementBarrier(async () => ({ finish }));

			await expect(runtime.importFromJsonl(incoming)).rejects.toBeInstanceOf(SessionImportRefusedError);

			expect(readFileSync(target, "utf8")).toBe("someone else");
			expect(finish.mock.calls).toEqual([["cancelled"]]);
		});

		it("imports again with a chosen folder after the saved one was missing", async () => {
			const { runtime, tempDir, sessions } = await importFixture();
			const moved = savedSession(join(tempDir, "gone"), join(tempDir, "incoming"), "moved", "moved.jsonl");

			await expect(runtime.importFromJsonl(moved)).rejects.toBeInstanceOf(MissingSessionCwdError);
			expect(existsSync(join(sessions, "moved.jsonl"))).toBe(false);
			await runtime.importFromJsonl(moved, tempDir);

			expect(runtime.session.sessionFile).toBe(join(sessions, "moved.jsonl"));
			expect(firstText(runtime)).toBe("moved");
		});
	});

	/**
	 * The runtime rebinds extensions before `withSession` runs, the callback targets the replacement
	 * session, and stale pi/ctx handles from the replaced session stop working.
	 */
	describe("regression #2860: replaced session callbacks", () => {
		/** Re-create the production rebind wiring so command contexts can replace the live session. */
		async function bindCommandContextActions(runtime: AgentSessionRuntime): Promise<void> {
			const rebindSession = async (): Promise<void> => {
				const session = runtime.session;
				await session.bindExtensions({
					commandContextActions: {
						waitForIdle: () => session.agent.waitForIdle(),
						newSession: async (options) => runtime.newSession(options),
						fork: async (entryId, options) => ({ cancelled: (await runtime.fork(entryId, options)).cancelled }),
						navigateTree: async (targetId, options) => ({
							cancelled: (await session.navigateTree(targetId, { ...options })).cancelled,
						}),
						switchSession: async (sessionPath, options) => runtime.switchSession(sessionPath, options),
						reload: async () => {
							await session.reload();
						},
					},
				});
			};
			runtime.setRebindSession(rebindSession);
			await rebindSession();
		}

		function conversation(runtime: AgentSessionRuntime): string[] {
			return conversationMessages(runtime.session).map((message) => `${message.role}:${getMessageText(message)}`);
		}

		it("rebinds before withSession, targets the replacement session, and invalidates stale pi/ctx", async () => {
			const events: string[] = [];
			let staleCtxThrows = false;
			let stalePiThrows = false;
			let oldSessionFile: string | undefined;
			let replacementSessionFile: string | undefined;
			let instanceId = 0;
			const { runtime, faux } = await createRuntimeForTest((pi: ExtensionAPI) => {
				const currentInstance = ++instanceId;
				pi.on("session_start", () => {
					events.push(`start:${currentInstance}`);
				});
				pi.on("session_shutdown", () => {
					events.push(`shutdown:${currentInstance}`);
				});
				pi.registerCommand("repro", {
					description: "repro",
					handler: async (_args, ctx) => {
						oldSessionFile = ctx.sessionManager.getSessionFile();
						await ctx.newSession({
							parentSession: oldSessionFile,
							withSession: async (replacedCtx) => {
								events.push(`with:${currentInstance}`);
								replacementSessionFile = replacedCtx.sessionManager.getSessionFile();
								try {
									ctx.sessionManager.getSessionFile();
								} catch {
									staleCtxThrows = true;
								}
								try {
									pi.sendUserMessage("stale message");
								} catch {
									stalePiThrows = true;
								}
								await replacedCtx.sendUserMessage("Hello from the new session!");
							},
						});
					},
				});
			});
			faux.setResponses([fauxAssistantMessage("hello reply")]);
			await bindCommandContextActions(runtime);
			// The shared harness binds extensions once before the rebind wiring; start from that point.
			events.length = 0;

			await runtime.session.prompt("/repro");

			expect(events).toEqual(["shutdown:1", "start:2", "with:1"]);
			expect(replacementSessionFile).toBeDefined();
			expect(replacementSessionFile).not.toBe(oldSessionFile);
			expect([staleCtxThrows, stalePiThrows]).toEqual([true, true]);
			expect(conversation(runtime)).toEqual(["user:Hello from the new session!", "assistant:hello reply"]);
		});

		it("supports withSession for fork", async () => {
			const { runtime, faux } = await createRuntimeForTest((pi: ExtensionAPI) => {
				pi.registerCommand("fork-it", {
					description: "fork-it",
					handler: async (_args, ctx) => {
						const leafId = ctx.sessionManager.getLeafId();
						if (!leafId) throw new Error("Missing leaf id");
						await ctx.fork(leafId, {
							position: "at",
							withSession: async (replacedCtx) => {
								await replacedCtx.sendUserMessage("fork callback message");
							},
						});
					},
				});
			});
			faux.setResponses([fauxAssistantMessage("seed reply"), fauxAssistantMessage("fork reply")]);
			await bindCommandContextActions(runtime);

			await runtime.session.prompt("seed");
			await runtime.session.prompt("/fork-it");

			expect(conversation(runtime)).toEqual([
				"user:seed",
				"assistant:seed reply",
				"user:fork callback message",
				"assistant:fork reply",
			]);
		});

		it("supports withSession for switchSession", async () => {
			let targetSessionPath = "";
			const { runtime, faux } = await createRuntimeForTest((pi: ExtensionAPI) => {
				pi.registerCommand("switch-it", {
					description: "switch-it",
					handler: async (_args, ctx) => {
						await ctx.switchSession(targetSessionPath, {
							withSession: async (replacedCtx) => {
								await replacedCtx.sendUserMessage("switch callback message");
							},
						});
					},
				});
			});
			faux.setResponses([
				fauxAssistantMessage("root reply"),
				fauxAssistantMessage("target reply"),
				fauxAssistantMessage("switch reply"),
			]);
			await bindCommandContextActions(runtime);

			await runtime.session.prompt("root");
			const originalSessionPath = runtime.session.sessionFile;
			expect((await runtime.newSession()).cancelled).toBe(false);
			await runtime.session.prompt("target");
			targetSessionPath = runtime.session.sessionFile!;
			await runtime.switchSession(originalSessionPath!);

			await runtime.session.prompt("/switch-it");

			expect(runtime.session.sessionFile).toBe(targetSessionPath);
			expect(conversation(runtime)).toEqual([
				"user:target",
				"assistant:target reply",
				"user:switch callback message",
				"assistant:switch reply",
			]);
		});
	});
});

describe("ENG-4620 fast mode settings", () => {
	let harness: Harness | undefined;
	const fastModeSessions: AgentSession[] = [];

	afterEach(() => {
		for (const session of fastModeSessions.splice(0)) {
			session.dispose();
		}
		harness?.cleanup();
		harness = undefined;
	});

	/** Codex models support the priority tier; gpt-5.3 and gpt-4-turbo do not. */
	async function createFastModeHarness(
		models: string[],
		options: { api?: string; provider?: string; persistSession?: boolean } = {},
	): Promise<Harness> {
		harness = await createHarness({
			api: options.api ?? "openai-codex-responses",
			provider: options.provider ?? "openai-codex",
			models: models.map((id) => ({ id })),
			persistSession: options.persistSession,
		});
		return harness;
	}

	function createFastModeSession(
		current: Harness,
		modelId?: string,
		sessionManager = SessionManager.inMemory(current.tempDir),
	) {
		return createAgentSession({
			cwd: current.tempDir,
			authStorage: current.authStorage,
			model: modelId === undefined ? current.getModel() : current.getModel(modelId),
			resourceLoader: createTestResourceLoader(),
			sessionManager,
			settingsManager: current.settingsManager,
		});
	}

	it.each([
		{
			name: "explicit model selection clamps an unsupported model and restores the preference",
			api: "openai-codex-responses",
			provider: "openai-codex",
			models: ["gpt-5.4", "gpt-5.3"],
			switchTo: async (current: Harness, modelId: string) => {
				await current.session.setModel(current.getModel(modelId)!);
				return current.session.serviceTier;
			},
		},
		{
			name: "cycling models returns the effective service tier",
			api: "openai-codex-responses",
			provider: "openai-codex",
			models: ["gpt-5.4", "gpt-5.3"],
			switchTo: async (current: Harness, modelId: string) => {
				const result = await current.session.cycleModel();
				expect(result?.model.id).toBe(modelId);
				return result?.serviceTier;
			},
		},
		{
			name: "OpenAI API-key models admit fast mode and clamp unsupported ones",
			api: "openai-responses",
			provider: "openai",
			models: ["gpt-5.5", "gpt-4-turbo"],
			switchTo: async (current: Harness, modelId: string) => {
				await current.session.setModel(current.getModel(modelId)!);
				return current.session.serviceTier;
			},
		},
	])("$name", async ({ api, provider, models, switchTo }) => {
		const [supported, unsupported] = models as [string, string];
		const current = await createFastModeHarness(models, { api, provider });

		current.session.setServiceTier("priority");
		expect(current.session.serviceTier).toBe("priority");

		expect(await switchTo(current, unsupported)).toBe("default");
		// The clamp is transient: the saved preference is untouched.
		expect(current.settingsManager.getDefaultServiceTier()).toBe("priority");

		expect(await switchTo(current, supported)).toBe("priority");
	});

	it("a clamped tier request keeps the requested preference for the parent and its children", async () => {
		const current = await createFastModeHarness(["gpt-5.5", "gpt-4-turbo"], {
			api: "openai-responses",
			provider: "openai",
		});

		current.session.setServiceTier("priority");
		expect(current.settingsManager.getDefaultServiceTier()).toBe("priority");

		await current.session.setModel(current.getModel("gpt-4-turbo")!);
		expect(current.session.serviceTier).toBe("default");

		current.session.setServiceTier("flex");
		expect(current.session.serviceTier).toBe("default");
		expect(current.settingsManager.getDefaultServiceTier()).toBe("priority");

		current.setResponses([fauxAssistantMessage("child answer")]);
		const published = new Promise<string>((resolve) =>
			current.session.subscribe((event) => {
				if (event.type === "rlm_child_update" && event.child.status === "running") resolve(event.child.id);
			}),
		);
		void current.session.runRlmChild("do the work", { model: "openai/gpt-5.5" });
		const child = current.session.getRlmChildSession(await published);
		expect(child!.sessionManager.buildSessionContext().serviceTier).toBe("flex");
		await current.session.setModel(current.getModel("gpt-5.5")!);
		expect(current.session.serviceTier).toBe("flex");
	});

	it("persists the preference across settings manager restarts", async () => {
		const current = await createFastModeHarness(["gpt-5.4"]);
		const agentDir = join(current.tempDir, "agent");
		const settingsManager = SettingsManager.create(current.tempDir, agentDir);

		settingsManager.setDefaultServiceTier("priority");
		await settingsManager.flush();

		expect(SettingsManager.create(current.tempDir, agentDir).getDefaultServiceTier()).toBe("priority");
	});

	it("uses the saved preference for new sessions and preserves it across tree navigation", async () => {
		const current = await createFastModeHarness(["gpt-5.4"]);
		const targetId = current.sessionManager.appendMessage(userMsg("first"));
		current.sessionManager.appendMessage(assistantMsg("reply"));
		current.session.setServiceTier("priority");
		current.sessionManager.appendMessage(userMsg("second"));
		expect(current.settingsManager.getDefaultServiceTier()).toBe("priority");

		await current.session.navigateTree(targetId, { summarize: false });
		expect(current.session.serviceTier).toBe("priority");

		const { session } = await createFastModeSession(current);
		fastModeSessions.push(session);
		expect(session.serviceTier).toBe("priority");

		session.setServiceTier("default");
		const { session: nextSession } = await createFastModeSession(current);
		fastModeSessions.push(nextSession);
		expect(nextSession.serviceTier).toBe("default");
	});

	it.each([
		{
			name: "a temporary clamp is not persisted into a resumed session",
			persistSession: true,
			setup: async (current: Harness) => {
				current.sessionManager.appendMessage(userMsg("hello"));
				current.session.setServiceTier("priority");
				await current.session.setModel(current.getModel("gpt-5.3")!);
				expect(current.session.serviceTier).toBe("default");
				current.session.dispose();
				return current.sessionManager;
			},
		},
		{
			name: "a new session starting on an unsupported model still stores the preference",
			persistSession: false,
			setup: async (current: Harness) => {
				const sessionManager = SessionManager.inMemory(current.tempDir);
				current.settingsManager.setDefaultServiceTier("priority");
				const { session } = await createFastModeSession(current, "gpt-5.3", sessionManager);
				fastModeSessions.push(session);
				expect(session.serviceTier).toBe("default");
				session.dispose();
				return sessionManager;
			},
		},
	])("$name", async ({ persistSession, setup }) => {
		const current = await createFastModeHarness(["gpt-5.4", "gpt-5.3"], { persistSession });

		const sessionManager = await setup(current);

		expect(sessionManager.buildSessionContext().serviceTier).toBe("priority");
		const { session: supportedSession } = await createFastModeSession(current, "gpt-5.4", sessionManager);
		fastModeSessions.push(supportedSession);
		expect(supportedSession.serviceTier).toBe("priority");
	});
});
