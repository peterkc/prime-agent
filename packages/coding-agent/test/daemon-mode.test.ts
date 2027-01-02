import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { CotalEndpoint, createSpaceAuth, stripSpaceAuth } from "@cotal-ai/core";
import { Agent, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type Context,
	fauxAssistantMessage,
	fauxToolCall,
	type Model,
	registerFauxProvider,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamOpenAIResponses } from "../../ai/src/providers/openai-responses.js";
import { ENV_AGENT_DIR, getCronJobsPath } from "../src/config.js";
import {
	AGENT_FAMILY_REACH_ERROR,
	AGENT_MESSAGE_CAN_WAIT_HEADER,
	AGENT_MESSAGE_CUSTOM_TYPE,
	type AgentFamilyCatalogEntry,
	type AgentSessionMessage,
	type AgentSessionMessageAgentSummary,
	type AgentSessionMessageController,
	type AgentSessionMessageReceipt,
	createAgentMessageHostHandlers,
} from "../src/core/agent-messages.js";
import { type AgentObserveController, createAgentObserveHostHandlers } from "../src/core/agent-observe.js";
import { AgentSession } from "../src/core/agent-session.js";
import type { AgentSessionRuntimeConfig } from "../src/core/agent-session-config.js";
import {
	AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionServices,
	rlmSubagentRuntimeSpec,
} from "../src/core/agent-session-runtime.js";
import { installAgentTraceUpload } from "../src/core/agent-traces.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	type AgentCronJob,
	AgentCronJobStore,
	type AgentCronScheduler,
	waitForCronJobsStateLocks,
} from "../src/core/cron-jobs.js";
import { GOAL_STATE_CUSTOM_TYPE, GOAL_USER_STOP_PAUSE_REASON, restoreGoalState } from "../src/core/goals.js";
import {
	convertToLlm,
	createRlmChildTerminalNoticeMessage,
	IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
} from "../src/core/messages.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { PRIME_AGENT_TRACES_PROVIDER_ID } from "../src/core/prime-inference-auth.js";
import type { CreateRlmSubagentRuntimeOptions, SubagentRuntimeHost } from "../src/core/rlm-runtime.js";
import { MissingSessionCwdError } from "../src/core/session-cwd.js";
import { persistUserStop, readUserStopLift } from "../src/core/session-input-stop.js";
import { acquireSessionLease, canonicalSessionPath, hasSessionLease } from "../src/core/session-lease.js";
import {
	appendSessionInfoToExistingFile,
	appendSessionStateToExistingFile,
	getSessionArtifactPathForFile,
	readSessionInfo,
	type SessionEntry,
	type SessionInfo,
	SessionManager,
} from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { parseCommittedQuestionnaire } from "../src/core/tools/questionnaire-open-state.js";
import { createDefaultRuntimeFactory } from "../src/main.js";
import { InProcessAgentConnection } from "../src/modes/agent-connection/in-process-agent-connection.js";
import type { ActiveSessionState, DaemonSocketClient } from "../src/modes/daemon/active-session-state.js";
import { workerRosterEntryFromSummary } from "../src/modes/daemon/agent-roster.js";
import { resolveDirectoryAddress } from "../src/modes/daemon/cotal/address.js";
import { MeshEndpoints } from "../src/modes/daemon/cotal/mesh-endpoints.js";
import { DaemonCapabilityUnavailableError } from "../src/modes/daemon/daemon-client.js";
import { bindActiveSessionState } from "../src/modes/daemon/daemon-extension-binding.js";
import {
	AgentDaemon,
	finishClientSnapshotStreaming,
	markClientSnapshotStreaming,
	setDaemonClientSessionCapabilities,
	waitForUpdateRestartCheckpoints,
} from "../src/modes/daemon/daemon-mode.js";
import {
	DAEMON_PROTOCOL_INFO,
	type DaemonAttachResult,
	type DaemonCommand,
	type DaemonOutbound,
	type DaemonSessionClosedReason,
} from "../src/modes/daemon/daemon-protocol.js";
import {
	isEvictableEmptySessionSummary,
	type SessionSummary,
	summaryForActiveSession,
} from "../src/modes/daemon/daemon-session-list.js";
import { DaemonSupervisor } from "../src/modes/daemon/daemon-supervisor.js";
import {
	DAEMON_WORKER_MESH_REPLACEMENT_CAPABILITY,
	type DaemonWorkerCommand,
	type DaemonWorkerFrameHeader,
	isDaemonWorkerFrameHeader,
	ROSTER_HEARTBEAT_INTERVAL_MS,
	type WorkerRestartConfig,
} from "../src/modes/daemon/daemon-worker-protocol.js";
import { RlmSpawnLedger } from "../src/modes/daemon/rlm-ledger.js";
import {
	createSnapshotTranscriptChunks,
	SnapshotTranscriptCache,
	type SnapshotTranscriptChunkSource,
} from "../src/modes/daemon/snapshot-transcript-cache.js";
import { type PrivateFrame, PrivateFrameDecoder } from "../src/modes/session-worker/private-framing.js";
import * as atomicFile from "../src/utils/atomic-file.js";
import { seedSupervisorRoster } from "./fixtures/roster-seed.js";
import { createHarness, getMessageText, type Harness, readSavedSessionBranch } from "./suite/harness.js";
import { createDeferred } from "./suite/scheduling.js";
import { userMsg } from "./utilities.js";

function makeRuntimeServices(cwd: string, agentDir: string) {
	return { cwd, agentDir, authStorage: AuthStorage.inMemory() } as Awaited<
		ReturnType<CreateAgentSessionRuntimeFactory>
	>["services"];
}

describe("daemon mode helpers", () => {
	it("peterkc/prime-agent#411 writes only the request ID and process number on the Bash wait frame", async () => {
		const daemon = new AgentDaemon("/tmp/unused-bash-wait.sock", {
			defaultSessionConfig: { agentDir: "/tmp", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const active = makeState("waiting");
		const pid = 12345;
		const waitForRlmQuiescence: AgentSession["waitForRlmQuiescence"] = async (_signal, oneShot) => {
			oneShot?.onWaitForBash?.(pid);
		};
		active.runtime = {
			...active.runtime,
			session: { waitForRlmQuiescence, getAutonomousStatus: () => ({ enabled: false }) },
		} as never;
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
		};
		internals.sessions.set(active.activeSessionId, active);
		const client = { ...makeClient("client", active.activeSessionId), transport: "private-framed" as const };
		const write = vi.fn((_data: Buffer) => true);
		Object.assign(client.socket, { write });
		await internals.handleCommand(client, {
			type: "wait_for_headless_completion",
			id: "wait-1",
			activeSessionId: active.activeSessionId,
			waitForRlmQuiescence: true,
			oneShot: "text",
		});
		expect(write).toHaveBeenCalledOnce();
		const [frame] = new PrivateFrameDecoder(isDaemonWorkerFrameHeader).push(write.mock.calls[0][0]);
		expect(JSON.parse(frame.payload.toString("utf8"))).toEqual({ type: "headless_bash_wait", id: "wait-1", pid });
	});

	it("#268 N2: an ordinary sibling's goal claim is delivered once as an ordinary peer message", async () => {
		const receiver = await createHarness({ persistSession: true });
		const sender = await createHarness({ persistSession: true, api: "n2-sender", provider: "n2-sender" });
		const factory: CreateAgentSessionRuntimeFactory = async () => {
			throw new Error("unexpected runtime creation");
		};
		const daemon = new AgentDaemon(join(receiver.tempDir, "n2.sock"), {
			defaultSessionConfig: { agentDir: receiver.tempDir, cwd: receiver.tempDir },
			createRuntime: factory,
		}) as unknown as {
			addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState>;
			closeSession(state: ActiveSessionState, reason: "shutdown"): Promise<void>;
			createAgentMessageController(getState: () => ActiveSessionState): AgentSessionMessageController;
		};
		const residents: ActiveSessionState[] = [];
		const claim = 'N2-ordinary-peer: {"goalId":"claimed","revision":1,"ownership":"goal"}';
		const seen: string[][] = [];
		try {
			for (const h of [receiver, sender]) {
				residents.push(
					await daemon.addRuntime(
						new AgentSessionRuntime(h.session, makeRuntimeServices(h.tempDir, receiver.tempDir), factory),
					),
				);
			}
			const [target, peer] = residents;
			receiver.setResponses([
				(context) => {
					seen.push(context.messages.map(getMessageText));
					return fauxAssistantMessage("Ordinary peer message handled.");
				},
			]);
			const receipt = await daemon
				.createAgentMessageController(() => peer!)
				.sendAgentMessage({
					target: target!.activeSessionId,
					message: claim,
				});
			await receiver.session.waitForAgentMessagePromptCompletion(receipt.id);
			await receiver.session.waitForSessionInputIdle();
			receiver.sessionManager.flushNow();
			const entries = SessionManager.open(receiver.session.sessionFile!).getEntries();
			const received = entries.filter(
				(e) => e.type === "custom_message" && e.customType === AGENT_MESSAGE_CUSTOM_TYPE,
			);
			const goals = entries.filter((e) => e.type === "custom" && e.customType === GOAL_STATE_CUSTOM_TYPE);
			expect(receipt).toMatchObject({ deliveryStatus: "delivered", message: claim });
			expect(receiver.faux.state.callCount).toBe(1);
			expect(seen.flat().join("\n").split(claim)).toHaveLength(2);
			expect(seen.flat().join("\n")).not.toContain("[goal:");
			expect(received).toMatchObject([{ details: { id: receipt.id, message: claim, fromRelationship: "sibling" } }]);
			expect(goals).toEqual([]);
			expect(receiver.session.goalState.status).toBe("idle");
		} finally {
			try {
				await Promise.all(residents.map((state) => daemon.closeSession(state, "shutdown")));
			} finally {
				sender.cleanup();
				receiver.cleanup();
			}
		}
	});

	it("persists a real child completion for passive discovery, roster, and listing", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-real-completion-"));
		try {
			const sessionDir = join(tempDir, "sessions");
			const parentManager = SessionManager.create(tempDir, sessionDir);
			parentManager.newSession();
			parentManager.appendSessionInfo("parent");
			const parentSessionFile = parentManager.getSessionFile();
			if (!parentSessionFile) throw new Error("Missing parent session file");
			const childSessionDir = join(parentManager.getSessionArtifactDir()!, "child-1");
			const createRuntime = vi.fn(async (options: Parameters<CreateAgentSessionRuntimeFactory>[0]) => ({
				session: makeRuntimeSession(options.sessionManager),
				extensionsResult: { extensions: [], errors: [], runtime: {} } as unknown as Awaited<
					ReturnType<CreateAgentSessionRuntimeFactory>
				>["extensionsResult"],
				services: makeRuntimeServices(options.cwd, options.agentDir),
				diagnostics: [],
				cliApiKeyProvider: "key-provider",
			}));
			const daemon = new AgentDaemon(join(tempDir, "daemon.sock"), {
				defaultSessionConfig: { agentDir: tempDir, cwd: tempDir, sessionDir },
				createRuntime,
			});
			const internals = daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createRlmSubagentRuntime(
					parentState: ActiveSessionState,
					options: CreateRlmSubagentRuntimeOptions,
				): Promise<ActiveSessionState["runtime"]>;
				createSubagentRuntimeHost(parentState: ActiveSessionState): SubagentRuntimeHost;
				listPassiveRlmSubagents(): Promise<Array<{ entry: { childId: string } }>>;
				findPassiveRlmSubagent(target: string): Promise<{ entry: { childId: string } } | undefined>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
				buildSessionListWithPassiveRlmSubagents(
					active: ActiveSessionState[],
					saved: Awaited<ReturnType<typeof SessionManager.listAll>>,
					jobs: AgentCronJob[],
				): Promise<Array<{ sessionFile?: string; rlmChildId?: string }>>;
				rlmSpawnLedger(): { liveEdges(): Promise<Array<{ childId: string; name: string }>> };
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: parentSessionFile });
			Object.assign(parentState.runtime.session, {
				isSessionActive: false,
				isStreaming: false,
				isCompacting: false,
				isBashRunning: false,
				state: { pendingToolCalls: new Set(), streamingMessage: undefined },
				thinkingLevel: "off",
				hasRunningRlmChildren: () => false,
				getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
			});
			const spawnOptions = (id: string, ignoreSessionIds?: string[]): CreateRlmSubagentRuntimeOptions => ({
				parentSession: parentState.runtime.session,
				id,
				prompt: "complete and persist",
				sessionName: "real-worker",
				sessionDir: join(parentManager.getSessionArtifactDir()!, id),
				model: { provider: "test", id: "model" } as Model<Api>,
				thinkingLevel: "off" as const,
				serviceTier: null,
				scopedModels: [],
				activeToolNames: [],
				customTools: [],
				includeGoals: false,
				includeCompactSkill: false,
				rlmDepth: 1,
				rlmMaxDepth: 4,
				rlmParentNodeId: id,
				spawnedByRequestId: "a".repeat(32),
				spawnCode: "rlm.spawn()",
				...(ignoreSessionIds ? { ignoreSessionIds } : {}),
			});
			const spawn = (id: string, ignoreSessionIds?: string[]) =>
				internals.createRlmSubagentRuntime(parentState, spawnOptions(id, ignoreSessionIds));
			const admission = spawn("child-1");
			await expect(spawn("child-2")).rejects.toThrow('Agent name "real-worker" is unavailable');
			const childRuntime = await admission;
			const spec = rlmSubagentRuntimeSpec(spawnOptions("child-1"));
			expect(createRuntime).toHaveBeenCalledWith(
				expect.objectContaining({
					cliApiKeyProvider: "key-provider",
					sessionOptions: expect.objectContaining(spec.sessionOptions),
					runtimeMetadata: {
						...spec.runtimeMetadata,
						createdAt: expect.any(Number),
						parentActiveSessionId: parentState.activeSessionId,
					},
				}),
			);
			const edges = await internals.rlmSpawnLedger().liveEdges();
			expect(edges.filter((edge) => edge.name === "real-worker")).toHaveLength(1);
			const childState = [...internals.sessions.values()].find(
				(state) => state.runtime.session === childRuntime.session,
			);
			if (!childState?.runtime.session.sessionFile) throw new Error("Missing child state");
			const host = internals.createSubagentRuntimeHost(parentState);
			expect(host.completeRlmSubagentRuntime?.("child-1", childRuntime.session)).toBe(true);
			await (
				daemon as unknown as { closeSession(state: ActiveSessionState, reason: "shutdown"): Promise<void> }
			).closeSession(childState, "shutdown");

			expect((await internals.listPassiveRlmSubagents()).map(({ entry }) => entry.childId)).toContain("child-1");
			expect((await internals.findPassiveRlmSubagent("real-worker"))?.entry.childId).toBe("child-1");
			const family = await internals.createAgentMessageController(() => parentState).family?.();
			const passiveMember = family?.find((member) => member.entry.name === "real-worker");
			expect(passiveMember).toMatchObject({ relationship: "child", entry: { status: "inactive" } });
			expect(passiveMember?.entry).not.toHaveProperty("repliedSinceTask");
			const listed = await internals.buildSessionListWithPassiveRlmSubagents(
				[parentState],
				await SessionManager.listAll(undefined, sessionDir),
				[],
			);
			expect(listed).toContainEqual(
				expect.objectContaining({ sessionFile: childState.runtime.session.sessionFile, rlmChildId: "child-1" }),
			);
			// The registry is legacy read-only now: spawn and completion must land
			// in the per-child display file, never in rlm-subagents.jsonl.
			expect(existsSync(join(parentManager.getSessionArtifactDir()!, "rlm-subagents.jsonl"))).toBe(false);
			const display = JSON.parse(readFileSync(join(childSessionDir, "rlm-subagent.json"), "utf8")) as Record<
				string,
				unknown
			>;
			expect(display).toMatchObject({
				childId: "child-1",
				sessionName: "real-worker",
				status: "completed",
				prompt: "complete and persist",
			});
			await host.deleteRlmSubagentRuntime?.("child-1", childRuntime.session);
			const child3Runtime = await spawn("child-3");
			const edgesAfter = await internals.rlmSpawnLedger().liveEdges();
			const namedEdges = edgesAfter.filter((edge) => edge.name === "real-worker");
			expect(namedEdges).toHaveLength(1);
			expect(namedEdges[0]?.childId).toBe("child-3");
			// A respawn admitted past a freed name must hold at this re-asserting boundary.
			await expect(spawn("child-4")).rejects.toThrow('Agent name "real-worker" is unavailable');
			await expect(spawn("child-4", [child3Runtime.session.sessionId])).resolves.toBeTruthy();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it.each([
		{ name: "--provider in another letter case", provider: "OpenAI", parent: "openai", target: "openai", sent: true },
		{ name: "a parent that switched providers", provider: "openai", parent: "other", target: "openai", sent: true },
		{ name: "an extension's runtime key", provider: undefined, parent: "other", target: "other", sent: false },
	])("forwards the CLI key to a new root session by its provider: $name (#246)", async (row) => {
		const daemon = new AgentDaemon("/tmp/prime-agent-worker-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
			worker: { authenticationToken: "worker-token" },
		});
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey("openai", "cli-key");
		authStorage.setRuntimeApiKey("other", "extension-key");
		const parentState = makeState("parent");
		parentState.runtime = {
			...parentState.runtime,
			cliApiKeyProvider: "openai",
			runtimeConfig: { provider: row.provider, apiKey: "cli-key" },
			services: { agentDir: "/tmp/prime-agent-test-agent", authStorage },
			session: { model: { provider: row.parent } },
		} as unknown as ActiveSessionState["runtime"];
		const request = vi.fn(async (_command: DaemonCommand) => ({
			success: true,
			data: { activeSessionId: "new", sessionId: "new", sessionFile: "/tmp/new.jsonl" },
		}));
		Object.assign(daemon, { supervisorLink: () => ({ request }) });
		const host = (
			daemon as unknown as { createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost }
		).createSubagentRuntimeHost(parentState);

		await host.createRlmRootSession!({
			prompt: "work",
			cwd: "/tmp",
			model: { provider: row.target, id: "model" } as Model<Api>,
			thinkingLevel: "off",
		});

		const created = request.mock.calls[0]?.[0] as Extract<DaemonCommand, { type: "create" }>;
		expect(created.config?.apiKey).toBe(row.sent ? "cli-key" : undefined);
	});

	it("closes the exact parent-scoped daemon runtime when a retained subagent is deleted", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const parentState = makeState("parent");
		parentState.runtime = {
			...parentState.runtime,
			session: {
				sessionManager: { getSessionArtifactDir: () => undefined },
			},
		} as ActiveSessionState["runtime"];
		const childState = makeState("child", parentState.activeSessionId);
		const foreignChildState = makeState("foreign-child", "other-parent");
		const childSession = {
			disposeAsync: vi.fn(async () => {}),
		} as unknown as ActiveSessionState["runtime"]["session"];
		const foreignSession = {
			disposeAsync: vi.fn(async () => {}),
		} as unknown as ActiveSessionState["runtime"]["session"];
		childState.runtime = {
			...childState.runtime,
			metadata: { ...childState.runtime.metadata, rlmChildId: "child-1" },
			session: childSession,
		} as ActiveSessionState["runtime"];
		foreignChildState.runtime = {
			...foreignChildState.runtime,
			metadata: { ...foreignChildState.runtime.metadata, rlmChildId: "child-1" },
			session: foreignSession,
		} as ActiveSessionState["runtime"];
		const closeSession = vi.fn(async () => {});
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			closeSession: typeof closeSession;
			createSubagentRuntimeHost(parent: ActiveSessionState): {
				deleteRlmSubagentRuntime(childId: string, session: ActiveSessionState["runtime"]["session"]): Promise<void>;
			};
		};
		internals.sessions.set(childState.activeSessionId, childState);
		internals.sessions.set(foreignChildState.activeSessionId, foreignChildState);
		internals.closeSession = closeSession;

		const staleParentReference = {
			disposeAsync: vi.fn(async () => {}),
		} as unknown as ActiveSessionState["runtime"]["session"];
		const host = internals.createSubagentRuntimeHost(parentState);
		await host.deleteRlmSubagentRuntime("child-1", staleParentReference);

		expect(closeSession).toHaveBeenCalledOnce();
		expect(closeSession).toHaveBeenCalledWith(childState, "killed", false, true, undefined, {
			kernelSnapshot: false,
		});
		expect(closeSession).not.toHaveBeenCalledWith(foreignChildState, expect.anything());
		expect(childSession.disposeAsync).not.toHaveBeenCalled();
		expect(staleParentReference.disposeAsync).toHaveBeenCalledOnce();

		const missingSession = {
			disposeAsync: vi.fn(async () => {}),
		} as unknown as ActiveSessionState["runtime"]["session"];
		await host.deleteRlmSubagentRuntime("missing-child", missingSession);
		expect(missingSession.disposeAsync).toHaveBeenCalledOnce();
	});

	it("cancels child jobs when deletion joins an in-flight passivation close", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-delete-passivation-race-"));
		let releaseDispose!: () => void;
		const disposeGate = new Promise<void>((resolve) => {
			releaseDispose = resolve;
		});
		let markDisposeStarted!: () => void;
		const disposeStarted = new Promise<void>((resolve) => {
			markDisposeStarted = resolve;
		});
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir, {
				childDisposeStarted: markDisposeStarted,
				childDisposeGate: disposeGate,
			});
			const internals = fixture.daemon as unknown as {
				cronStore: AgentCronJobStore;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost;
				passivateIdleChildren(threshold: number, now: number, limit: number): Promise<number>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const childState = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			(
				parentState.runtime.session as unknown as { releaseRlmChildSession: ReturnType<typeof vi.fn> }
			).releaseRlmChildSession = vi.fn(() => vi.fn());
			const passivation = internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 1);
			await disposeStarted;
			const job = await internals.cronStore.create({
				activeSessionId: childState.activeSessionId,
				sessionId: childState.runtime.session.sessionId,
				sessionFile: fixture.childSessionFile,
				cwd: tempDir,
				scheduleText: "every 5m",
				prompt: "scheduled child work",
			});
			const deletion = internals
				.createSubagentRuntimeHost(parentState)
				.deleteRlmSubagentRuntime(fixture.childId, childState.runtime.session);
			releaseDispose();

			await Promise.all([passivation, deletion]);
			expect(internals.cronStore.list().find((candidate) => candidate.id === job.id)?.status).toBe("cancelled");
		} finally {
			releaseDispose();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	describe("a second file with a saved session's ID (peterkc/prime-agent#275)", () => {
		const roots: string[] = [];
		afterEach(() => {
			vi.unstubAllEnvs();
			for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
		});

		type Internals = {
			meshRoot?: string;
			createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
			closeSession(state: ActiveSessionState, reason: "shutdown"): Promise<void>;
			getOrHydrateBoundSessionState(id: string): Promise<ActiveSessionState>;
			log(message: string): void;
		};

		async function copiedSession() {
			vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
			const root = mkdtempSync(join(tmpdir(), "prime-agent-daemon-session-copy-"));
			roots.push(root);
			const fixture = makePersistedRlmDaemonFixture(root);
			const holder = fixture.daemon as unknown as Internals;
			const original = fixture.parentSessionFile;
			const state = await holder.createRuntime({ type: "create", sessionPath: original });
			const id = state.runtime.session.sessionId;
			const sessionDir = join(root, "copies");
			const copy = join(sessionDir, "Copy.jsonl");
			mkdirSync(sessionDir);
			copyFileSync(original, copy);
			const reached = vi.fn(async (options: { sessionManager: SessionManager }) => {
				throw new Error(`runtime reached ${options.sessionManager.getSessionId()}`);
			});
			const agentDir = (fixture.daemon as unknown as { agentDir: string }).agentDir;
			const other = new AgentDaemon(join(root, "other.sock"), {
				defaultSessionConfig: { agentDir, cwd: root, sessionDir },
				createRuntime: reached,
			}) as unknown as Internals;
			const enroll = (sessionFile: string) => {
				// Not below the worker's agent folder: the supervisor names the folder.
				other.meshRoot = join(root, "supervisor-mesh");
				mkdirSync(join(other.meshRoot, "enrollments"), { recursive: true });
				writeFileSync(
					join(other.meshRoot, "enrollments", `${id}.json`),
					JSON.stringify({ sessionId: id, sessionFile }),
				);
			};
			const close = () => holder.closeSession(state, "shutdown");
			const expectRefused = async (
				command: { sessionPath?: string; continueRecent?: boolean },
				message = `Another file already holds this session: ${canonicalSessionPath(original)}. Open that file, or use --fork`,
			) => {
				const before = readFileSync(copy);
				await expect(other.createRuntime({ type: "create", ...command })).rejects.toThrow(message);
				expect(reached).not.toHaveBeenCalled();
				expect(readFileSync(copy)).toEqual(before);
				expect(existsSync(`${copy}.lock`)).toBe(false);
			};
			const expectOpened = (command: { sessionPath?: string; continueRecent?: boolean; noSession?: boolean }) =>
				expect(other.createRuntime({ type: "create", ...command })).rejects.toThrow("runtime reached");
			return { root, id, other, original, copy, sessionDir, enroll, close, expectRefused, expectOpened };
		}

		it("refuses the copy by path and as the most recent session while the original is open", async () => {
			const f = await copiedSession();
			try {
				await f.expectRefused({ sessionPath: f.copy });
				await f.expectRefused({ continueRecent: true });
				await f.expectOpened({ continueRecent: true, noSession: true });
			} finally {
				await f.close();
			}
			// Without an enrollment, nothing records which closed file is the original.
			await f.expectOpened({ sessionPath: f.copy });
		});

		it("refuses the copy while the enrolled original is closed, using the supervisor's mesh folder", async () => {
			const f = await copiedSession();
			await f.close();
			const enrolled = canonicalSessionPath(f.original);
			f.enroll(enrolled);
			await f.expectRefused({ sessionPath: f.copy });
			await f.expectRefused({ continueRecent: true });
			// An unreadable enrolled file is not evidence that another session replaced it.
			const unverified = `Another file is enrolled for this session, but its header cannot be verified: ${enrolled}. Check or repair that file, or use --fork`;
			writeFileSync(f.original, "damaged\n");
			await f.expectRefused({ sessionPath: f.copy }, unverified);
			// Neither is a path that cannot be reached, here because of a link loop.
			rmSync(f.original);
			symlinkSync(f.original, f.original);
			await f.expectRefused({ sessionPath: f.copy }, unverified);
		});

		it("opens the file without logging the contents of a damaged enrollment", async () => {
			const f = await copiedSession();
			await f.close();
			f.enroll(f.original);
			writeFileSync(join(f.other.meshRoot!, "enrollments", `${f.id}.json`), "SEEDMARKER");
			const log = vi.spyOn(f.other, "log");
			await f.expectOpened({ sessionPath: f.copy });
			expect(log.mock.calls.flat().join("\n")).toContain("Session copy check skipped the mesh enrollment");
			expect(log.mock.calls.flat().join("\n")).not.toContain("SEEDMARKER");
		});

		it("refuses to reopen a finished subagent while a copy of its file is open", async () => {
			const root = mkdtempSync(join(tmpdir(), "prime-agent-daemon-subagent-copy-"));
			roots.push(root);
			const fixture = makePersistedRlmDaemonFixture(root);
			const daemon = fixture.daemon as unknown as Internals;
			const parent = await daemon.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const copy = join(root, "Copy.jsonl");
			copyFileSync(fixture.childSessionFile, copy);
			vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
			const lease = acquireSessionLease(copy, (fixture.daemon as unknown as { agentDir: string }).agentDir);
			const before = readFileSync(fixture.childSessionFile);
			try {
				await expect(daemon.getOrHydrateBoundSessionState(fixture.childId)).rejects.toThrow(
					`Another file already holds this session: ${canonicalSessionPath(copy)}`,
				);
				expect(readFileSync(fixture.childSessionFile)).toEqual(before);
				expect(existsSync(`${fixture.childSessionFile}.lock`)).toBe(false);
				lease?.release();
				const child = await daemon.getOrHydrateBoundSessionState(fixture.childId);
				expect(child.runtime.session.sessionFile).toBe(fixture.childSessionFile);
			} finally {
				lease?.release();
				await daemon.closeSession(parent, "shutdown");
			}
		});

		it("keeps a closed parent closed when a copy of its subagent is refused", async () => {
			const root = mkdtempSync(join(tmpdir(), "prime-agent-daemon-nested-copy-"));
			roots.push(root);
			const fixture = makePersistedRlmDaemonFixture(root);
			const daemon = fixture.daemon as unknown as Internals & {
				agentDir: string;
				sessions: Map<string, ActiveSessionState>;
			};
			const top = await daemon.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const openFiles = () => [...daemon.sessions.values()].map((state) => state.runtime.session.sessionFile);
			const copy = join(root, "Copy.jsonl");
			copyFileSync(fixture.grandchildSessionFile, copy);
			vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
			const lease = acquireSessionLease(copy, daemon.agentDir);
			const closed = [fixture.childSessionFile, fixture.grandchildSessionFile];
			const before = closed.map((file) => readFileSync(file));
			try {
				await expect(daemon.getOrHydrateBoundSessionState(fixture.grandchildId)).rejects.toThrow(
					`Another file already holds this session: ${canonicalSessionPath(copy)}`,
				);
				expect(openFiles()).toEqual([fixture.parentSessionFile]);
				expect(closed.map((file) => readFileSync(file))).toEqual(before);
				expect(closed.map((file) => existsSync(`${file}.lock`))).toEqual([false, false]);
				lease?.release();
				await daemon.getOrHydrateBoundSessionState(fixture.grandchildId);
				expect(openFiles()).toEqual([fixture.parentSessionFile, ...closed]);
			} finally {
				lease?.release();
				await daemon.closeSession(top, "shutdown");
			}
		});

		it.each(["is gone", "holds another session", "is the same file behind a link"])(
			"opens a file when the enrolled path %s",
			async (reason) => {
				const f = await copiedSession();
				await f.close();
				f.enroll(canonicalSessionPath(f.original));
				const link = join(f.root, "link.jsonl");
				symlinkSync(f.original, link);
				const actions: Record<string, () => void> = {
					"is gone": () => rmSync(f.original),
					"holds another session": () =>
						writeFileSync(f.original, readFileSync(f.original, "utf8").replaceAll(f.id, "another-session")),
					"is the same file behind a link": () => {},
				};
				actions[reason]!();
				await f.expectOpened({ sessionPath: reason === "is the same file behind a link" ? link : f.copy });
			},
		);
	});

	it.each(["by path", "as the most recent session"])(
		"refuses to open %s a session that a daemon with another agent folder holds",
		async (route) => {
			vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
			const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-shared-lease-"));
			try {
				const fixture = makePersistedRlmDaemonFixture(tempDir);
				const sessionDir = join(tempDir, "sessions");
				const otherAgentDir = join(tempDir, "other-agent");
				const otherRuntime = vi.fn(async () => {
					throw new Error("unexpected runtime creation");
				});
				const other = new AgentDaemon(join(tempDir, "other.sock"), {
					defaultSessionConfig: { agentDir: otherAgentDir, cwd: tempDir, sessionDir },
					createRuntime: otherRuntime,
				}) as unknown as {
					createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				};
				type Internals = {
					createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
					closeSession(state: ActiveSessionState, reason: "shutdown"): Promise<void>;
				};
				const holder = fixture.daemon as unknown as Internals;
				const state = await holder.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
				const jobs = join(fixture.parentArtifactDir, "scheduled-jobs.json");
				writeFileSync(
					jobs,
					JSON.stringify({ jobs: [{ id: "due", status: "active", nextRunAt: "2026-01-01T00:00:00.000Z" }] }),
				);
				// A damaged tail that an open repairs, so an open before the lease would change the file.
				appendFileSync(fixture.parentSessionFile, '{"type":"mess');
				const before = [fixture.parentSessionFile, jobs].map((file) => readFileSync(file));
				try {
					await expect(
						other.createRuntime(
							route === "by path"
								? { type: "create", sessionPath: fixture.parentSessionFile }
								: { type: "create", continueRecent: true },
						),
					).rejects.toThrow("Session is already active");
					expect(otherRuntime).not.toHaveBeenCalled();
					expect([fixture.parentSessionFile, jobs].map((file) => readFileSync(file))).toEqual(before);
				} finally {
					await holder.closeSession(state, "shutdown");
				}
				expect(existsSync(`${fixture.parentSessionFile}.lock`)).toBe(false);
			} finally {
				vi.unstubAllEnvs();
				rmSync(tempDir, { recursive: true, force: true });
			}
		},
	);

	it("refuses a direct open or edit of a hydrated child by a daemon with another agent folder", async () => {
		vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-shared-child-lease-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const otherAgentDir = join(tempDir, "other-agent");
			const other = new AgentDaemon(join(tempDir, "other.sock"), {
				defaultSessionConfig: { agentDir: otherAgentDir, cwd: tempDir },
				createRuntime: async () => {
					throw new Error("unexpected runtime creation");
				},
			}) as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
			};
			const holder = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				closeSession(state: ActiveSessionState, reason: "shutdown"): Promise<void>;
			};
			const parent = await holder.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			await holder.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			try {
				await expect(
					other.createRuntime({ type: "create", sessionPath: fixture.childSessionFile }),
				).rejects.toThrow("Session is already active");
				expect(() => appendSessionInfoToExistingFile(fixture.childSessionFile, "x", otherAgentDir)).toThrow(
					"open or being moved",
				);
			} finally {
				await holder.closeSession(parent, "shutdown");
			}
			expect(existsSync(`${fixture.childSessionFile}.lock`)).toBe(false);
		} finally {
			vi.unstubAllEnvs();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps a child live when its durable deletion boundary cannot be read", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-delete-registry-failure-"));
		try {
			const sessionDir = join(tempDir, "sessions");
			const parentManager = SessionManager.create(tempDir, sessionDir);
			parentManager.newSession();
			const parentArtifactDir = parentManager.getSessionArtifactDir();
			if (!parentArtifactDir) {
				throw new Error("Missing parent artifact directory");
			}
			mkdirSync(join(parentArtifactDir, "rlm-subagents.jsonl"), { recursive: true });

			const daemon = new AgentDaemon(join(tempDir, "daemon.sock"), {
				defaultSessionConfig: { agentDir: tempDir, cwd: tempDir, sessionDir },
				createRuntime: async () => {
					throw new Error("unexpected runtime creation");
				},
			});
			const parentState = makeState("parent");
			parentState.runtime = {
				...parentState.runtime,
				session: makeRuntimeSession(parentManager),
			} as ActiveSessionState["runtime"];
			const childState = makeState("child", parentState.activeSessionId);
			childState.runtime = {
				...childState.runtime,
				metadata: { ...childState.runtime.metadata, rlmChildId: "child-1" },
				session: { disposeAsync: vi.fn(async () => {}) },
			} as unknown as ActiveSessionState["runtime"];
			const closeSession = vi.fn(async () => {});
			const internals = daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				closeSession: typeof closeSession;
				createSubagentRuntimeHost(parent: ActiveSessionState): {
					deleteRlmSubagentRuntime(
						childId: string,
						session: ActiveSessionState["runtime"]["session"],
					): Promise<void>;
				};
			};
			internals.sessions.set(childState.activeSessionId, childState);
			internals.closeSession = closeSession;

			await expect(
				internals
					.createSubagentRuntimeHost(parentState)
					.deleteRlmSubagentRuntime("child-1", childState.runtime.session),
			).rejects.toThrow();
			expect(closeSession).not.toHaveBeenCalled();
			expect(internals.sessions.get(childState.activeSessionId)).toBe(childState);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("routes nonresident agent-message targets through the supervisor wake path", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-worker-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
			worker: { authenticationToken: "worker-token" },
		});
		const source = makeState("source");
		source.runtime = {
			...source.runtime,
			cwd: "/tmp",
			session: {
				sessionId: "session-source",
				sessionName: "Source",
				isStreaming: false,
				sessionActions: { queuedCount: 0, steering: [], followUps: [] },
			},
		} as never;
		const sendRemoteAgentSessionMessage = vi
			.fn()
			.mockRejectedValue(new Error("Unknown active session: deleted-child"));
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			sendRemoteAgentSessionMessage: typeof sendRemoteAgentSessionMessage;
			sendAgentSessionMessage(options: {
				targetSelector: string;
				message: string;
				fromState: ActiveSessionState;
				origin: "agent";
			}): Promise<unknown>;
		};
		internals.sessions.set(source.activeSessionId, source);
		internals.sendRemoteAgentSessionMessage = sendRemoteAgentSessionMessage;

		await expect(
			internals.sendAgentSessionMessage({
				targetSelector: "deleted-child",
				message: "continue",
				fromState: source,
				origin: "agent",
			}),
		).rejects.toThrow("Unknown active session: deleted-child");
		expect(sendRemoteAgentSessionMessage).toHaveBeenCalledWith(source, "deleted-child", "continue", {});
	});

	it("reports queued status when a direct accept races into the queue", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const fromState = makeState("source");
		const targetState = makeState("target");
		const acceptAgentMessagePrompt = vi.fn(
			(_message: string, options?: { preflightResult?: (didSucceed: boolean, didQueue?: boolean) => void }) => {
				options?.preflightResult?.(true, true);
				return Promise.resolve();
			},
		);
		targetState.runtime = {
			...targetState.runtime,
			cwd: "/tmp",
			session: {
				sessionId: "session-target",
				sessionName: "Target",
				isStreaming: false,
				sessionActions: { queuedCount: 0, steering: [], followUps: [] },
				acceptAgentMessagePrompt,
			},
		} as never;
		fromState.runtime = {
			...fromState.runtime,
			session: { sessionId: "session-source", sessionName: "Source" },
		} as never;
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			sendAgentSessionMessage(options: {
				targetSelector: string;
				message: string;
				fromState?: ActiveSessionState;
				origin: "agent" | "cli";
			}): Promise<unknown>;
		};
		internals.sessions.set(fromState.activeSessionId, fromState);
		internals.sessions.set(targetState.activeSessionId, targetState);

		await expect(
			internals.sendAgentSessionMessage({
				targetSelector: targetState.activeSessionId,
				message: "please continue",
				fromState,
				origin: "agent",
			}),
		).resolves.toMatchObject({
			deliveryStatus: "queued",
			target: { activeSessionId: targetState.activeSessionId },
		});
		expect(acceptAgentMessagePrompt.mock.calls[0]?.[1]).toMatchObject({ streamingBehavior: "steer" });
	});

	it("rejects an agent message when pause wins core admission", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const targetState = makeState("target");
		let releaseAdmission: () => void = () => {};
		const admissionGate = new Promise<void>((resolve) => {
			releaseAdmission = resolve;
		});
		let markAdmissionStarted: () => void = () => {};
		const admissionStarted = new Promise<void>((resolve) => {
			markAdmissionStarted = resolve;
		});
		const acceptAgentMessagePrompt = vi.fn(
			async (
				_message: string,
				options?: {
					admissionCommitted?: () => void;
					preflightResult?: (accepted: boolean) => void;
				},
			) => {
				markAdmissionStarted();
				await admissionGate;
				options?.admissionCommitted?.();
				options?.preflightResult?.(true);
			},
		);
		targetState.runtime = {
			...targetState.runtime,
			cwd: "/tmp",
			session: {
				sessionId: "session-target",
				sessionName: "Target",
				acceptAgentMessagePrompt,
				clearQueuedAgentMessages: vi.fn(() => ({ steering: [], followUp: [] })),
			},
		} as never;
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			sendAgentSessionMessage(options: {
				targetSelector: string;
				message: string;
				origin: "agent" | "cli";
			}): Promise<unknown>;
		};
		internals.sessions.set(targetState.activeSessionId, targetState);

		const send = internals.sendAgentSessionMessage({
			targetSelector: targetState.activeSessionId,
			message: "pause race",
			origin: "agent",
		});
		await admissionStarted;
		await internals.handleCommand(makeClient("client-1", targetState.activeSessionId), {
			type: "agent_messages_pause",
		});
		releaseAdmission();

		await expect(send).rejects.toThrow("Agent messaging is paused");
	});

	it("rate limits agent messages per sender and target pair", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const fromState = makeState("source");
		const targetA = makeState("target-a");
		const targetB = makeState("target-b");
		fromState.runtime = {
			...fromState.runtime,
			session: { sessionId: "session-source", sessionName: "Source" },
		} as never;
		for (const targetState of [targetA, targetB]) {
			targetState.runtime = {
				...targetState.runtime,
				cwd: "/tmp",
				session: {
					sessionId: `session-${targetState.activeSessionId}`,
					sessionName: targetState.activeSessionId,
					isStreaming: false,
					sessionActions: { queuedCount: 0, steering: [], followUps: [] },
					acceptAgentMessagePrompt: vi.fn(
						(_message: string, options?: { preflightResult?: (accepted: boolean) => void }) => {
							options?.preflightResult?.(true);
							return Promise.resolve();
						},
					),
					followUp: vi.fn(async () => true),
					clearQueue: vi.fn(() => ({ cleared: 0 })),
					clearQueuedAgentMessages: vi.fn(() => ({ steering: [], followUp: [] })),
				},
			} as never;
		}
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			sendAgentSessionMessage(options: {
				targetSelector: string;
				message: string;
				fromState?: ActiveSessionState;
				origin: "agent" | "cli";
			}): Promise<unknown>;
		};
		internals.sessions.set(fromState.activeSessionId, fromState);
		internals.sessions.set(targetA.activeSessionId, targetA);
		internals.sessions.set(targetB.activeSessionId, targetB);

		for (let i = 0; i < 3; i++) {
			await expect(
				internals.sendAgentSessionMessage({
					targetSelector: targetA.activeSessionId,
					message: `message ${i}`,
					fromState,
					origin: "agent",
				}),
			).resolves.toMatchObject({ target: { activeSessionId: targetA.activeSessionId } });
		}
		await expect(
			internals.sendAgentSessionMessage({
				targetSelector: targetA.activeSessionId,
				message: "over limit",
				fromState,
				origin: "agent",
			}),
		).rejects.toThrow("Agent messaging rate limit exceeded");
		await internals.handleCommand(makeClient("client-1", targetA.activeSessionId), {
			id: "command-1",
			type: "agent_messages_clear",
			activeSessionId: targetA.activeSessionId,
		});
		await expect(
			internals.sendAgentSessionMessage({
				targetSelector: targetA.activeSessionId,
				message: "after clear",
				fromState,
				origin: "agent",
			}),
		).resolves.toMatchObject({ target: { activeSessionId: targetA.activeSessionId } });
		await expect(
			internals.sendAgentSessionMessage({
				targetSelector: targetB.activeSessionId,
				message: "different target",
				fromState,
				origin: "agent",
			}),
		).resolves.toMatchObject({ target: { activeSessionId: targetB.activeSessionId } });
	});

	it("pause clears queued agent messages concurrently across sessions", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const blockedState = makeState("blocked");
		const readyState = makeState("ready");
		let resolveBlockedClear: () => void = () => {};
		const blockedClear = vi.fn(
			() =>
				new Promise<{ steering: string[]; followUp: string[] }>((resolve) => {
					resolveBlockedClear = () => resolve({ steering: [], followUp: [] });
				}),
		);
		const readyClear = vi.fn(() => ({ steering: [], followUp: ["agent message"] }));
		for (const [state, clearQueuedAgentMessages] of [
			[blockedState, blockedClear],
			[readyState, readyClear],
		] as const) {
			state.runtime = {
				...state.runtime,
				cwd: "/tmp",
				session: {
					sessionId: `session-${state.activeSessionId}`,
					sessionName: state.activeSessionId,
					isStreaming: false,
					unfinishedActionCount: 1,
					clearQueuedAgentMessages,
				},
			} as never;
		}
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
		};
		internals.sessions.set(blockedState.activeSessionId, blockedState);
		internals.sessions.set(readyState.activeSessionId, readyState);

		const pause = internals.handleCommand(makeClient("client-1", blockedState.activeSessionId), {
			id: "command-1",
			type: "agent_messages_pause",
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(blockedClear).toHaveBeenCalledOnce();
		expect(readyClear).toHaveBeenCalledOnce();
		resolveBlockedClear();
		await pause;
	});

	it("refunds agent message rate limit tokens when delivery fails", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const fromState = makeState("source");
		const targetState = makeState("target");
		fromState.runtime = {
			...fromState.runtime,
			session: { sessionId: "session-source", sessionName: "Source" },
		} as never;
		targetState.runtime = {
			...targetState.runtime,
			cwd: "/tmp",
			session: {
				sessionId: "session-target",
				sessionName: "Target",
				isStreaming: false,
				unfinishedActionCount: 0,
				acceptAgentMessagePrompt: vi.fn(async () => {
					throw new Error("missing model");
				}),
			},
		} as never;
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			sendAgentSessionMessage(options: {
				targetSelector: string;
				message: string;
				fromState?: ActiveSessionState;
				origin: "agent" | "cli";
			}): Promise<unknown>;
		};
		internals.sessions.set(fromState.activeSessionId, fromState);
		internals.sessions.set(targetState.activeSessionId, targetState);

		for (let i = 0; i < 3; i++) {
			await expect(
				internals.sendAgentSessionMessage({
					targetSelector: targetState.activeSessionId,
					message: `message ${i}`,
					fromState,
					origin: "agent",
				}),
			).rejects.toThrow("missing model");
		}
		await expect(
			internals.sendAgentSessionMessage({
				targetSelector: targetState.activeSessionId,
				message: "after failed sends",
				fromState,
				origin: "agent",
			}),
		).rejects.toThrow("missing model");
	});

	it("resolves a reopened child's persisted header parent relative to its session file", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-header-family-"));
		try {
			const daemon = new AgentDaemon(join(tempDir, "daemon.sock"), {
				defaultSessionConfig: { agentDir: tempDir, cwd: tempDir },
				createRuntime: vi.fn(),
			});
			const parent = makeState("parent");
			const child = makeState("reopened-child");
			const otherRoot = makeState("other-root");
			parent.runtime = {
				...parent.runtime,
				metadata: { kind: "top-level", createdAt: 1 },
				session: {
					sessionId: "session-parent",
					sessionFile: join(tempDir, "parent.jsonl"),
					sessionManager: { getHeader: () => ({ parentSession: undefined }) },
				},
			} as never;
			child.runtime = {
				...child.runtime,
				metadata: { kind: "top-level", createdAt: 1 },
				session: {
					sessionId: "session-child",
					sessionFile: join(tempDir, "children", "child.jsonl"),
					rlmDepth: 1,
					sessionManager: { getHeader: () => ({ parentSession: "../parent.jsonl" }) },
				},
			} as never;
			otherRoot.runtime = {
				...otherRoot.runtime,
				metadata: { kind: "top-level", createdAt: 1 },
				session: {
					sessionId: "session-other",
					sessionFile: join(tempDir, "other.jsonl"),
					sessionManager: { getHeader: () => ({ parentSession: undefined }) },
				},
			} as never;
			const internals = daemon as unknown as {
				assertAgentFamilyReachable(current: ActiveSessionState, target: ActiveSessionState): void;
			};

			expect(() => internals.assertAgentFamilyReachable(child, parent)).not.toThrow();
			expect(() => internals.assertAgentFamilyReachable(child, otherRoot)).toThrow(AGENT_FAMILY_REACH_ERROR);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("limits agent send and observation to the nuclear family", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-family-reach.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const states = [
			makeState("root"),
			makeState("child", "root"),
			makeState("sibling", "root"),
			makeState("grandchild", "child"),
			makeState("cousin", "sibling"),
		];
		const sessionIds = new Map(states.map((state) => [state.activeSessionId, `session-${state.activeSessionId}`]));
		for (const state of states) {
			const parentActiveSessionId = state.runtime.metadata.parentActiveSessionId;
			state.runtime = {
				...state.runtime,
				cwd: "/tmp",
				diagnostics: [],
				modelFallbackMessage: undefined,
				metadata: {
					...state.runtime.metadata,
					kind: parentActiveSessionId ? "subagent" : "top-level",
					...(parentActiveSessionId
						? {
								parentSessionId: sessionIds.get(parentActiveSessionId),
								parentSessionFile: `/tmp/${parentActiveSessionId}.jsonl`,
							}
						: {}),
				},
				session: {
					sessionId: sessionIds.get(state.activeSessionId),
					sessionName: state.activeSessionId,
					sessionFile: `/tmp/${state.activeSessionId}.jsonl`,
					sessionManager: {
						isPersisted: () => true,
						getEntries: () => [],
						getCwd: () => "/tmp",
						getHeader: () => ({ created: new Date(0).toISOString() }),
						getSessionArtifactDir: () => undefined,
					},
					runtimeKind: parentActiveSessionId ? "subagent" : "top-level",
					rlmDepth: parentActiveSessionId
						? state.activeSessionId === "grandchild" || state.activeSessionId === "cousin"
							? 2
							: 1
						: 0,
					isStreaming: state.activeSessionId === "sibling",
					isCompacting: false,
					isBashRunning: false,
					isRetrying: false,
					isSessionActive: state.activeSessionId === "sibling",
					hasAcceptedPromptInFlight: false,
					unfinishedActionCount: 0,
					messages: [],
					state: {
						pendingToolCalls: new Set(state.activeSessionId === "sibling" ? ["call-1"] : []),
						streamingMessage: undefined,
					},
					hasRunningRlmChildren: () => false,
					getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
				},
			} as never;
		}
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			createAgentMessageController(getCurrentState: () => ActiveSessionState): AgentSessionMessageController;
			createAgentObserveController(getCurrentState: () => ActiveSessionState): AgentObserveController;
		};
		for (const state of states) internals.sessions.set(state.activeSessionId, state);
		const child = states[1]!;
		const messaging = internals.createAgentMessageController(() => child);
		const observe = internals.createAgentObserveController(() => child);

		const observed = await observe.listAgents();
		expect(observed.current.activeSessionId).toBe("child");
		expect(
			observed.agents.map((agent) => [agent.relationship, agent.activeSessionId, agent.status, agent.activity]),
		).toEqual([
			["parent", "root", "idle", "idle"],
			["sibling", "sibling", "running", "tool"],
			["child", "grandchild", "idle", "idle"],
		]);
		await expect(observe.getAgent("sibling")).resolves.toMatchObject({ agent: { activeSessionId: "sibling" } });
		await expect(observe.recentMessages({ target: "sibling" })).resolves.toHaveProperty("agent.activity", "tool");
		await expect(observe.getAgent("cousin")).rejects.toThrow(
			"Agent reach is limited to parent, siblings, and children",
		);
		await expect(observe.recentMessages({ target: "cousin" })).rejects.toThrow(
			"Agent reach is limited to parent, siblings, and children",
		);
		await expect(messaging.sendAgentMessage({ target: "cousin", message: "no" })).rejects.toThrow(
			"Agent reach is limited to parent, siblings, and children",
		);
	});

	it.each([
		["helper", false],
		["remote", false],
		["session-peer", false],
		["peer", false],
		["unknown", false],
		["remote", true],
	] as const)("resolves family observation targets (%s, child: %s)", async (target, child) => {
		const daemon = new AgentDaemon("/tmp/prime-agent-family-name-resolution.sock", {
			defaultSessionConfig: { agentDir: "/tmp", cwd: "/tmp" },
			createRuntime: vi.fn(),
		});
		const observer = makeAgentFamilyState("observer", "observer");
		const familyHelper = makeAgentFamilyState("family-helper", "helper", observer.state);
		const otherRoot = makeAgentFamilyState("other-root", "other-root");
		const unrelatedHelper = makeAgentFamilyState("unrelated-helper", "helper", otherRoot.state);
		const remote = makeAgentFamilyState("peer", "remote");
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			listSupervisorAgentPeers(): Promise<AgentSessionMessageAgentSummary[]>;
			createAgentMessageAgentSummary(state: ActiveSessionState): AgentSessionMessageAgentSummary;
			createAgentMessageController(
				getCurrentState: () => ActiveSessionState | undefined,
			): AgentSessionMessageController;
			createAgentObserveController(getCurrentState: () => ActiveSessionState | undefined): AgentObserveController;
		};
		for (const fixture of [observer, familyHelper, otherRoot, unrelatedHelper]) {
			internals.sessions.set(fixture.state.activeSessionId, fixture.state);
		}

		internals.listSupervisorAgentPeers = async () => [internals.createAgentMessageAgentSummary(remote.state)];
		const observe = internals.createAgentObserveController(() => (child ? familyHelper.state : observer.state));
		if (target !== "helper") {
			const error =
				target === "unknown" || child
					? `Unknown active session: ${target}`
					: `Agent observation unavailable for ${target}: root sibling is listed by the supervisor but has no live session in this worker. Cross-worker observation is not supported.`;
			await expect(observe.getAgent(target)).rejects.toThrow(error);
			await expect(observe.recentMessages({ target })).rejects.toThrow(error);
			return;
		}
		await expect(observe.getAgent("helper")).resolves.toMatchObject({
			agent: { activeSessionId: familyHelper.state.activeSessionId },
		});
		await expect(observe.recentMessages({ target: "helper" })).resolves.toMatchObject({
			agent: { activeSessionId: familyHelper.state.activeSessionId },
		});
		const controller = internals.createAgentMessageController(() => observer.state);
		const handlers = createAgentMessageHostHandlers({ ...controller, family: async () => controller.family!() });
		await expect(
			handlers["agent_message.send"]!({ receiver_name: "helper", message: "report progress" }),
		).rejects.toThrow('agentMessageTransport "cotal"');
		expect(familyHelper.acceptAgentMessagePrompt).not.toHaveBeenCalled();
		expect(unrelatedHelper.acceptAgentMessagePrompt).not.toHaveBeenCalled();
	});

	it("rejects agent messages when direct delivery preflight fails", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const fromState = makeState("source");
		const targetState = makeState("target");
		fromState.runtime = {
			...fromState.runtime,
			session: { sessionId: "session-source", sessionName: "Source" },
		} as never;
		const acceptAgentMessagePrompt = vi.fn(
			(_message: string, options?: { preflightResult?: (didSucceed: boolean) => void }) => {
				options?.preflightResult?.(false);
				return Promise.resolve();
			},
		);
		targetState.runtime = {
			...targetState.runtime,
			cwd: "/tmp",
			session: {
				sessionId: "session-target",
				sessionName: "Target",
				isStreaming: false,
				unfinishedActionCount: 0,
				acceptAgentMessagePrompt,
			},
		} as never;
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			sendAgentSessionMessage(options: {
				targetSelector: string;
				message: string;
				fromState?: ActiveSessionState;
				origin: "agent" | "cli";
			}): Promise<unknown>;
		};
		internals.sessions.set(fromState.activeSessionId, fromState);
		internals.sessions.set(targetState.activeSessionId, targetState);

		await expect(
			internals.sendAgentSessionMessage({
				targetSelector: targetState.activeSessionId,
				message: "not accepted",
				fromState,
				origin: "agent",
			}),
		).rejects.toThrow("Agent message was not accepted");
	});

	it("rate limits CLI agent messages by stable daemon identity", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const targetState = makeState("target");
		targetState.runtime = {
			...targetState.runtime,
			cwd: "/tmp",
			session: {
				sessionId: "session-target",
				sessionName: "Target",
				isStreaming: false,
				unfinishedActionCount: 0,
				acceptAgentMessagePrompt: vi.fn(
					(_message: string, options?: { preflightResult?: (accepted: boolean) => void }) => {
						options?.preflightResult?.(true);
						return Promise.resolve();
					},
				),
			},
		} as never;
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
		};
		internals.sessions.set(targetState.activeSessionId, targetState);

		for (let i = 0; i < 3; i++) {
			await expect(
				internals.handleCommand(makeClient(`client-${i}`, targetState.activeSessionId), {
					id: `command-${i}`,
					type: "send_message",
					targetActiveSessionId: targetState.activeSessionId,
					message: `message ${i}`,
				}),
			).resolves.toMatchObject({ success: true });
		}
		await expect(
			internals.handleCommand(makeClient("client-4", targetState.activeSessionId), {
				id: "command-4",
				type: "send_message",
				targetActiveSessionId: targetState.activeSessionId,
				message: "over limit",
			}),
		).rejects.toThrow("Agent messaging rate limit exceeded");
	});

	it("delivers session closure while a client is snapshotting and backpressured", () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const state = makeState("active");
		state.eventGeneration = "generation-1";
		const write = vi.fn((_data: unknown) => false);
		const client = makeClient("client-1", state.activeSessionId);
		client.socket = { destroyed: false, write } as unknown as Socket;
		client.snapshotActiveSessionIds = new Set([state.activeSessionId]);
		client.snapshotStreaming = true;
		client.backpressured = true;
		client.catchupActiveSessionIds = new Set([state.activeSessionId]);
		state.clients.add(client);
		const internals = daemon as unknown as {
			broadcastToSession(
				state: ActiveSessionState,
				message: { type: "session_closed"; activeSessionId: string; reason: "killed" },
			): void;
		};

		internals.broadcastToSession(state, {
			type: "session_closed",
			activeSessionId: state.activeSessionId,
			reason: "killed",
		});

		expect(write).toHaveBeenCalledOnce();
		expect(String(write.mock.calls[0]?.[0])).toContain('"type":"session_closed"');
		expect(client.catchupActiveSessionIds).not.toContain(state.activeSessionId);
	});

	it("catches up on drain only after events are skipped behind a backpressured write", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const state = makeState("active");
		state.eventGeneration = "generation-1";
		const writes: string[] = [];
		const write = vi.fn((data: unknown) => {
			writes.push(String(data));
			return writes.length === 1;
		});
		const transport = Object.assign(new EventEmitter(), { destroyed: false, write, writableLength: 1024 * 1024 });
		const socket = transport as unknown as Socket;
		const internals = daemon as unknown as {
			clients: Set<DaemonSocketClient>;
			sessions: Map<string, ActiveSessionState>;
			handleConnection(socket: Socket): void;
			createAttachResult(client: DaemonSocketClient, state: ActiveSessionState): DaemonAttachResult;
			broadcastToSession(
				state: ActiveSessionState,
				message: {
					type: "extension_error";
					activeSessionId: string;
					extensionPath: string;
					event: string;
					error: string;
				},
			): void;
		};
		internals.handleConnection(socket);
		const client = [...internals.clients][0]!;
		client.attachedActiveSessionIds.add(state.activeSessionId);
		state.clients.add(client);
		internals.sessions.set(state.activeSessionId, state);
		internals.createAttachResult = () =>
			({
				activeSessionId: state.activeSessionId,
				snapshot: { lastEventSequence: state.lastEventSequence },
				lastEventSequence: state.lastEventSequence,
			}) as unknown as DaemonAttachResult;

		internals.broadcastToSession(state, {
			type: "extension_error",
			activeSessionId: state.activeSessionId,
			extensionPath: "x".repeat(1024 * 1024),
			event: "load",
			error: "within budget",
		});
		expect(write).toHaveLastReturnedWith(false);
		expect(client.backpressured).toBe(false);

		transport.writableLength = 9 * 1024 * 1024;
		internals.broadcastToSession(state, {
			type: "extension_error",
			activeSessionId: state.activeSessionId,
			extensionPath: "/tmp/extension.ts",
			event: "load",
			error: "over budget",
		});

		expect(client.backpressured).toBe(true);
		expect(client.catchupActiveSessionIds).toEqual(new Set());
		expect(writes).toHaveLength(3);
		expect(writes[2]).toContain('"error":"over budget"');

		internals.broadcastToSession(state, {
			type: "extension_error",
			activeSessionId: state.activeSessionId,
			extensionPath: "/tmp/extension.ts",
			event: "load",
			error: "skipped",
		});

		expect(writes).toHaveLength(3);
		expect(client.catchupActiveSessionIds).toEqual(new Set([state.activeSessionId]));

		write.mockImplementation((data: unknown) => {
			writes.push(String(data));
			return true;
		});
		transport.writableLength = 0;
		socket.emit("drain");
		await vi.waitFor(() => expect(writes).toHaveLength(4));

		expect(JSON.parse(writes[3] ?? "{}")).toMatchObject({
			type: "session_resynced",
			activeSessionId: state.activeSessionId,
			meta: { sequence: 3, cursor: { generation: "generation-1", sequence: 3 } },
			snapshot: { lastEventSequence: 3 },
		});
		expect(client.catchupActiveSessionIds).toEqual(new Set());
	});

	it("automatically retries every pending catch-up after snapshot creation rejects", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const firstState = makeState("first");
		const secondState = makeState("second");
		firstState.eventGeneration = "generation-1";
		secondState.eventGeneration = "generation-2";
		const write = vi.fn((_data: unknown) => true);
		const client = makeClient("client-1", firstState.activeSessionId);
		client.socket = { destroyed: false, write } as unknown as Socket;
		firstState.clients.add(client);
		secondState.clients.add(client);
		const createAttachResult = vi.fn(async (_client: DaemonSocketClient, state: ActiveSessionState) => {
			if (createAttachResult.mock.calls.length === 1) {
				throw new Error("snapshot creation failed");
			}
			return {
				activeSessionId: state.activeSessionId,
				snapshot: {
					activeSessionId: state.activeSessionId,
					state: { activeSessionId: state.activeSessionId },
					messages: [],
					lastEventSequence: state.lastEventSequence,
				},
				lastEventSequence: state.lastEventSequence,
			} as unknown as DaemonAttachResult;
		});
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			createAttachResult: typeof createAttachResult;
			queueClientCatchup(
				client: DaemonSocketClient,
				activeSessionId: string,
				purpose?: "replacement" | "resync",
			): void;
			catchUpBackpressuredClient(client: DaemonSocketClient): Promise<void>;
		};
		internals.sessions.set(firstState.activeSessionId, firstState);
		internals.sessions.set(secondState.activeSessionId, secondState);
		internals.createAttachResult = createAttachResult;
		internals.queueClientCatchup(client, firstState.activeSessionId, "replacement");
		internals.queueClientCatchup(client, secondState.activeSessionId, "resync");

		await internals.catchUpBackpressuredClient(client);

		expect(client.catchupActiveSessionIds).toEqual(
			new Set([firstState.activeSessionId, secondState.activeSessionId]),
		);
		expect(client.catchupPurposes).toEqual(
			new Map([
				[firstState.activeSessionId, "replacement"],
				[secondState.activeSessionId, "resync"],
			]),
		);
		expect(createAttachResult).toHaveBeenCalledOnce();

		await vi.waitFor(() => expect(createAttachResult).toHaveBeenCalledTimes(3));

		expect(client.catchupActiveSessionIds).toEqual(new Set());
		expect(client.catchupPurposes).toEqual(new Map());
		const messages = write.mock.calls.map(([data]) => JSON.parse(String(data)) as { type: string });
		expect(messages.map((message) => message.type)).toEqual(["session_replaced", "session_resynced"]);
	});

	it.each([false, true])(
		"R1 direct attach cancels a form only for a new client (already attached: %s)",
		async (alreadyAttached) => {
			const root = mkdtempSync(join(tmpdir(), "prime-direct-form-attach-"));
			try {
				const daemon = new AgentDaemon(join(root, "daemon.sock"), {
					defaultSessionConfig: { agentDir: root, cwd: root },
					createRuntime: vi.fn(),
				});
				const state = makeState("form");
				const client = makeClient("client", state.activeSessionId, true);
				client.attachedActiveSessionIds.clear();
				if (alreadyAttached) state.clients.add(client);
				const replies: unknown[] = [];
				state.extensionUiRequests.set("form-request", {
					method: "questionnaire",
					resolve: (response) => {
						replies.push(response);
					},
				});
				const internals = daemon as unknown as {
					sessions: Map<string, ActiveSessionState>;
					createAttachResult: ReturnType<typeof vi.fn>;
					handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
				};
				internals.sessions.set(state.activeSessionId, state);
				internals.createAttachResult = vi.fn(async () => ({
					activeSessionId: state.activeSessionId,
					snapshot: { summary: {}, state: {}, messages: [] },
					lastEventSequence: 0,
				}));
				await internals.handleCommand(client, {
					type: "attach",
					activeSessionId: state.activeSessionId,
					supportsExtensionUi: true,
				});
				expect(replies).toEqual(alreadyAttached ? [] : [{ cancelled: true }]);
				expect(state.extensionUiRequests.size).toBe(alreadyAttached ? 1 : 0);
				expect(state.clients.has(client)).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("does not attach a non-chunked client until its snapshot is ready", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
			defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
			createRuntime: vi.fn(),
		});
		const state = makeState("active");
		const client = makeClient("client-1", state.activeSessionId);
		client.attachedActiveSessionIds.clear();
		let releaseSnapshot!: () => void;
		const snapshotGate = new Promise<void>((resolve) => {
			releaseSnapshot = resolve;
		});
		const result = {
			activeSessionId: state.activeSessionId,
			snapshot: { summary: {}, state: {}, messages: [] },
			lastEventSequence: 0,
		} as unknown as DaemonAttachResult;
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			createAttachResult: ReturnType<typeof vi.fn>;
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
		};
		internals.sessions.set(state.activeSessionId, state);
		internals.createAttachResult = vi.fn(async () => {
			await snapshotGate;
			return result;
		});

		const attach = internals.handleCommand(client, { type: "attach", activeSessionId: state.activeSessionId });
		await vi.waitFor(() => expect(internals.createAttachResult).toHaveBeenCalledOnce());
		expect(state.clients).not.toContain(client);
		expect(client.attachedActiveSessionIds).not.toContain(state.activeSessionId);
		releaseSnapshot();
		await attach;
		expect(state.clients).toContain(client);
		expect(client.attachedActiveSessionIds).toContain(state.activeSessionId);
	});

	it.each(["inline-detached", "chunked-detached", "chunked-failed"])(
		"releases a catch-up reservation: %s",
		async (outcome) => {
			const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
				defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
				createRuntime: vi.fn(),
			});
			const state = makeState("active");
			const write = vi.fn(() => true);
			const client = makeClient("client-1", state.activeSessionId);
			client.socket = { destroyed: false, write } as unknown as Socket;
			if (outcome.startsWith("chunked")) {
				client.transport = "private-framed";
				client.capabilities = new Set(["chunked_snapshot"]);
			}
			client.catchupActiveSessionIds = new Set([state.activeSessionId]);
			state.clients.add(client);
			let releaseSnapshot!: () => void;
			const snapshotGate = new Promise<void>((resolve) => {
				releaseSnapshot = resolve;
			});
			const result = {
				activeSessionId: state.activeSessionId,
				snapshot: { summary: {}, state: {}, messages: [], lastEventSequence: 0 },
				lastEventSequence: 0,
			} as unknown as DaemonAttachResult;
			const internals = daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createAttachResult: ReturnType<typeof vi.fn>;
				drainBackpressuredClientCatchups(client: DaemonSocketClient): Promise<void>;
				broadcastToSession(state: ActiveSessionState, message: DaemonOutbound): void;
			};
			internals.sessions.set(state.activeSessionId, state);
			let markSnapshotStarted!: () => void;
			const snapshotStarted = new Promise<void>((resolve) => {
				markSnapshotStarted = resolve;
			});
			internals.createAttachResult = vi.fn(async () => {
				markSnapshotStarted();
				await snapshotGate;
				if (outcome === "chunked-failed") throw new Error("snapshot preparation failed");
				return result;
			});

			const catchup = internals.drainBackpressuredClientCatchups(client);
			await snapshotStarted;
			expect(internals.createAttachResult).toHaveBeenCalledOnce();
			expect(client.snapshotStreaming).toBe(true);
			if (outcome.endsWith("detached")) {
				state.clients.delete(client);
				client.attachedActiveSessionIds.delete(state.activeSessionId);
			}
			releaseSnapshot();
			await catchup;
			clearTimeout(client.catchupRetryTimer);
			if (outcome === "chunked-failed") {
				internals.broadcastToSession(state, {
					type: "session_event",
					activeSessionId: state.activeSessionId,
					event: { type: "session_info_changed", name: "during retry" },
				});
				expect(client.deferredSessionFramesDropped?.has(state.activeSessionId)).toBe(true);
			}
			expect(write).not.toHaveBeenCalled();
			expect(client.snapshotStreaming).not.toBe(true);
			expect(client.snapshotActiveSessionCounts?.size ?? 0).toBe(0);
			expect(client.snapshotTransferAbortControllers?.size ?? 0).toBe(0);
			expect(client.catchupActiveSessionIds?.has(state.activeSessionId)).toBe(outcome === "chunked-failed");
		},
	);

	it("marks a chunked attach as snapshotting before deferred streaming", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-snapshot-order-"));
		try {
			const daemon = new AgentDaemon(join(tempDir, "daemon.sock"), {
				defaultSessionConfig: { agentDir: tempDir, cwd: tempDir },
				createRuntime: async () => {
					throw new Error("unexpected runtime creation");
				},
			});
			const state = makeState("active");
			state.eventGeneration = "generation-1";
			const client = makeClient("client-1", state.activeSessionId);
			client.transport = "private-framed";
			const result = {
				activeSessionId: state.activeSessionId,
				snapshot: {
					activeSessionId: state.activeSessionId,
					summary: {},
					state: {},
					messages: [],
					lastEventSequence: 0,
					lastEventCursor: { generation: state.eventGeneration, sequence: 0 },
				},
				lastEventSequence: 0,
			} as unknown as DaemonAttachResult;
			const streamWorkerSnapshot = vi.fn(async () => undefined);
			const internals = daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createAttachResult: () => DaemonAttachResult;
				streamWorkerSnapshot: typeof streamWorkerSnapshot;
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			};
			internals.sessions.set(state.activeSessionId, state);
			internals.createAttachResult = () => result;
			internals.streamWorkerSnapshot = streamWorkerSnapshot;

			await internals.handleCommand(client, {
				type: "attach",
				activeSessionId: state.activeSessionId,
				capabilities: ["attach_snapshot", "event_sequence", "slim_attach", "chunked_snapshot"],
			});

			expect(client.snapshotActiveSessionIds).toContain(state.activeSessionId);
			expect(client.snapshotStreaming).toBe(true);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(streamWorkerSnapshot).toHaveBeenCalledOnce();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps overlapping snapshots active until every stream finishes", () => {
		const client = makeClient("client-1", "active");

		markClientSnapshotStreaming(client, "active");
		markClientSnapshotStreaming(client, "active");
		finishClientSnapshotStreaming(client, "active");

		expect(client.snapshotStreaming).toBe(true);
		expect(client.snapshotActiveSessionIds).toContain("active");
		expect(client.snapshotActiveSessionCounts?.get("active")).toBe(1);

		finishClientSnapshotStreaming(client, "active");
		expect(client.snapshotStreaming).toBe(false);
		expect(client.snapshotActiveSessionIds).not.toContain("active");
	});

	it("falls back to a full replacement when snapshot cache creation fails", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-agent-daemon-replacement-fallback-"));
		try {
			const invalidAgentDir = join(root, "not-a-directory");
			writeFileSync(invalidAgentDir, "file");
			const daemon = new AgentDaemon(join(root, "daemon.sock"), {
				defaultSessionConfig: { agentDir: invalidAgentDir, cwd: root },
				createRuntime: async () => {
					throw new Error("unexpected runtime creation");
				},
			});
			const state = makeState("active");
			state.eventGeneration = "generation-1";
			const write = vi.fn((_data: unknown) => true);
			const client = makeClient("client-1", state.activeSessionId);
			client.socket = { destroyed: false, write } as unknown as Socket;
			client.transport = "private-framed";
			setDaemonClientSessionCapabilities(client, state.activeSessionId, new Set(["chunked_snapshot"]));
			state.clients.add(client);
			const result = {
				activeSessionId: state.activeSessionId,
				snapshot: {
					activeSessionId: state.activeSessionId,
					summary: {},
					state: {},
					messages: [{ role: "user", content: "x".repeat(4 * 1024 * 1024 + 1), timestamp: 0 }],
					lastEventSequence: 0,
					lastEventCursor: { generation: state.eventGeneration, sequence: 0 },
				},
				lastEventSequence: 0,
			} as unknown as DaemonAttachResult;
			const internals = daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createAttachResult: () => Promise<DaemonAttachResult>;
				broadcastToSession(state: ActiveSessionState, message: unknown): void;
			};
			internals.sessions.set(state.activeSessionId, state);
			internals.createAttachResult = async () => result;

			internals.broadcastToSession(state, {
				type: "session_replaced",
				activeSessionId: state.activeSessionId,
				state: {},
				messages: [],
			});

			await vi.waitFor(() => expect(write).toHaveBeenCalled());
			const frames = write.mock.calls.map((call) => String(call[0])).join("\n");
			expect(frames).toContain('"type":"session_replaced"');
			expect(frames).toContain('"snapshotFollows":true');
			expect(frames).toContain('"type":"session_snapshot_begin"');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(["resolved", "rejected"] as const)(
		"does not send a replacement snapshot after the session closes while preparation is %s",
		async (outcome) => {
			const daemon = new AgentDaemon("/tmp/prime-agent-test.sock", {
				defaultSessionConfig: { agentDir: "/tmp/prime-agent-test-agent", cwd: "/tmp" },
				createRuntime: async () => {
					throw new Error("unexpected runtime creation");
				},
			});
			const state = makeState("active");
			state.eventGeneration = "generation-1";
			state.extensionUiRequests = new Map();
			state.unsubscribe = vi.fn();
			state.runtime = {
				...state.runtime,
				dispose: vi.fn(async () => {}),
				session: {
					sessionId: "session-active",
					sessionFile: undefined,
					isBashRunning: false,
					abort: vi.fn(async () => {}),
					sessionManager: { appendSessionState: vi.fn() },
				},
			} as unknown as ActiveSessionState["runtime"];
			const write = vi.fn((_data: unknown) => true);
			const client = makeClient("client-1", state.activeSessionId);
			client.socket = { destroyed: false, write } as unknown as Socket;
			client.transport = "private-framed";
			setDaemonClientSessionCapabilities(client, state.activeSessionId, new Set(["chunked_snapshot"]));
			state.clients.add(client);
			let resolveAttach: (result: DaemonAttachResult) => void = () => {};
			let rejectAttach: (error: Error) => void = () => {};
			const pendingAttach = new Promise<DaemonAttachResult>((resolve, reject) => {
				resolveAttach = resolve;
				rejectAttach = reject;
			});
			const streamWorkerSnapshot = vi.fn(async () => {});
			const internals = daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createAttachResult: ReturnType<typeof vi.fn>;
				streamWorkerSnapshot: typeof streamWorkerSnapshot;
				closeSession(state: ActiveSessionState, reason: "killed"): Promise<void>;
				closeChildSessions: ReturnType<typeof vi.fn>;
				isEmptyDraftContent: ReturnType<typeof vi.fn>;
				abortBashForClose: ReturnType<typeof vi.fn>;
				recordWorkerRecoveryState: ReturnType<typeof vi.fn>;
				cancelScheduledJobsForSession: ReturnType<typeof vi.fn>;
				broadcastToSession(state: ActiveSessionState, message: unknown): void;
			};
			internals.sessions.set(state.activeSessionId, state);
			internals.createAttachResult = vi.fn(() => pendingAttach);
			internals.streamWorkerSnapshot = streamWorkerSnapshot;
			internals.closeChildSessions = vi.fn(async () => undefined);
			internals.isEmptyDraftContent = vi.fn(() => true);
			internals.abortBashForClose = vi.fn(async () => {});
			internals.recordWorkerRecoveryState = vi.fn();
			internals.cancelScheduledJobsForSession = vi.fn();

			internals.broadcastToSession(state, {
				type: "session_replaced",
				activeSessionId: state.activeSessionId,
				state: {},
				messages: [],
			});
			const snapshotSignal = client.snapshotTransferAbortControllers?.get(state.activeSessionId)?.signal;
			expect(snapshotSignal?.aborted).toBe(false);

			await internals.closeSession(state, "killed");
			expect(snapshotSignal?.aborted).toBe(true);

			if (outcome === "resolved") {
				resolveAttach({
					activeSessionId: state.activeSessionId,
					snapshot: { summary: {}, state: {}, messages: [] },
					lastEventSequence: 0,
				} as unknown as DaemonAttachResult);
			} else {
				rejectAttach(new Error("snapshot preparation failed after close"));
			}
			await vi.waitFor(() => expect(client.snapshotStreaming).toBe(false));

			const frames = write.mock.calls.map((call) => String(call[0])).join("\n");
			expect(frames).toContain('"type":"session_closed"');
			expect(frames).not.toContain('"type":"session_replaced"');
			expect(frames).not.toContain('"type":"session_snapshot_begin"');
			expect(streamWorkerSnapshot).not.toHaveBeenCalled();
		},
	);

	it("registers passive descendants' scheduled jobs when their root becomes resident", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-passive-descendant-jobs-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const childSessionId = basename(fixture.childArtifactDir);
			const grandchildSessionId = basename(fixture.grandchildSessionFile, ".jsonl");
			const seedStore = AgentCronJobStore.forSessionArtifacts();
			seedStore.registerSessionArtifact(childSessionId, fixture.childArtifactDir);
			seedStore.registerSessionArtifact(
				grandchildSessionId,
				getSessionArtifactPathForFile(fixture.grandchildSessionFile, grandchildSessionId),
			);
			const makeJob = async (sessionId: string, sessionFile: string) =>
				await seedStore.createRlmHeartbeat({
					activeSessionId: `stale-${sessionId}`,
					sessionId,
					sessionFile,
					cwd: tempDir,
					runtimeKind: "subagent",
					scheduleText: "every 30s",
					prompt: "report exactly: hi",
				});
			await makeJob(childSessionId, fixture.childSessionFile);
			const grandchildHeartbeat = await makeJob(grandchildSessionId, fixture.grandchildSessionFile);

			const workerDaemon = new AgentDaemon(join(tempDir, "worker-daemon.sock"), {
				defaultSessionConfig: { agentDir: tempDir, cwd: tempDir, sessionDir: join(tempDir, "sessions") },
				createRuntime: fixture.createRuntime,
				worker: { authenticationToken: "worker-token" },
			});
			const internals = workerDaemon as unknown as {
				cronStore: AgentCronJobStore;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
			};
			// A corrupt child artifact must not strand the remaining descendants.
			const recover = internals.cronStore.recoverSessionArtifact.bind(internals.cronStore);
			vi.spyOn(internals.cronStore, "recoverSessionArtifact").mockImplementation((sessionId) => {
				if (sessionId === childSessionId) throw new Error("corrupt scheduled-jobs.json");
				return recover(sessionId);
			});

			await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });

			await vi.waitFor(() =>
				expect(internals.cronStore.list().some((job) => job.id === grandchildHeartbeat.id)).toBe(true),
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	function makePassiveMemoHarness(tempDir: string) {
		const fixture = makePersistedRlmDaemonFixture(tempDir);
		const internals = fixture.daemon as unknown as {
			createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
			listPassiveRlmSubagents(): Promise<
				Array<{ entry: { childId: string; status: string }; info: { messageCount: number } }>
			>;
		};
		return { fixture, internals };
	}

	const passiveMessageLine = (id: string, text: string) =>
		`${JSON.stringify({
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-01-01T00:00:02.000Z",
			message: { role: "user", content: text, timestamp: 3 },
		})}\n`;

	it("memoizes the passive topology walk until a topology input changes", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-passive-memo-"));
		try {
			const { fixture, internals } = makePassiveMemoHarness(tempDir);
			await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });

			// The first walk seeds the ledger, so it never memoizes; the second is
			// the first stable derivation and the third must reuse it.
			await internals.listPassiveRlmSubagents();
			const first = await internals.listPassiveRlmSubagents();
			expect(first.map(({ entry }) => entry.childId)).toEqual(
				expect.arrayContaining([fixture.childId, fixture.grandchildId]),
			);
			expect(await internals.listPassiveRlmSubagents()).toBe(first);

			// A child session append invalidates the memo and re-derives fresh infos.
			appendFileSync(fixture.childSessionFile, passiveMessageLine("m2", "one more instruction"));
			const third = await internals.listPassiveRlmSubagents();
			expect(third).not.toBe(first);
			expect(third.find(({ entry }) => entry.childId === fixture.childId)?.info.messageCount).toBe(2);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it.each(["display", "legacy"] as const)(
		"retries a transient %s metadata read failure without a stat change",
		async (source) => {
			const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-passive-read-retry-"));
			const readFile = fsPromises.readFile;
			let readSpy: ReturnType<typeof vi.spyOn> | undefined;
			try {
				const { fixture, internals } = makePassiveMemoHarness(tempDir);
				await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
				// Seed the ledger before failing optional metadata reads.
				await internals.listPassiveRlmSubagents();
				const metadata = {
					type: "rlm_subagent",
					childId: fixture.childId,
					sessionName: "spawn-worker",
					sessionDir: fixture.childSessionDir,
					sessionFile: fixture.childSessionFile,
					rlmDepth: 1,
					rlmMaxDepth: 7,
					prompt: "recover the original task",
					model: { provider: "test-provider", modelId: "test-model" },
					status: "running",
					createdAt: 1,
					updatedAt: "2026-01-01T00:00:00.000Z",
				};
				const metadataPath =
					source === "display"
						? join(fixture.childSessionDir, "rlm-subagent.json")
						: join(fixture.parentArtifactDir, "rlm-subagents.jsonl");
				writeFileSync(metadataPath, `${JSON.stringify(metadata)}\n`);
				const before = statSync(metadataPath);
				let metadataReads = 0;
				readSpy = vi.spyOn(fsPromises, "readFile").mockImplementation((...args) => {
					if (
						typeof args[0] === "string" &&
						canonicalSessionPath(args[0]) === canonicalSessionPath(metadataPath) &&
						++metadataReads === 1
					) {
						return Promise.reject(
							Object.assign(new Error("transient metadata read failure"), { code: "EACCES" }),
						);
					}
					return readFile(...args);
				});
				syncBuiltinESMExports();

				const fallback = await internals.listPassiveRlmSubagents();
				expect(fallback.find(({ entry }) => entry.childId === fixture.childId)?.entry.status).toBe("completed");
				expect(metadataReads).toBe(1);
				const recovered = await internals.listPassiveRlmSubagents();
				expect(recovered.find(({ entry }) => entry.childId === fixture.childId)?.entry).toMatchObject({
					prompt: metadata.prompt,
					model: metadata.model,
					rlmDepth: 1,
					rlmMaxDepth: 7,
					status: "running",
				});
				expect(metadataReads).toBe(2);
				const after = statSync(metadataPath);
				expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);
				expect(await internals.listPassiveRlmSubagents()).toBe(recovered);
				expect(metadataReads).toBe(2);
			} finally {
				readSpy?.mockRestore();
				syncBuiltinESMExports();
				rmSync(tempDir, { recursive: true, force: true });
			}
		},
	);

	it("reports failed passive children as errors without creating child runtimes", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-list-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			// Simulate children written before rlmDepth was added to the extensible header.
			// Their persisted registry rows remain the compatibility source after restart.
			for (const sessionFile of [fixture.childSessionFile, fixture.grandchildSessionFile]) {
				const lines = readFileSync(sessionFile, "utf8").split("\n");
				const header = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
				delete header.rlmDepth;
				lines[0] = JSON.stringify(header);
				writeFileSync(sessionFile, lines.join("\n"));
			}
			const parentRegistry = join(fixture.parentArtifactDir, "rlm-subagents.jsonl");
			const failedEntry = JSON.parse(readFileSync(parentRegistry, "utf8").trim()) as Record<string, unknown>;
			// Failed children retain their last "running" registry row after the runtime is released.
			writeFileSync(parentRegistry, `${JSON.stringify({ ...failedEntry, status: "running" })}\n`);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
				buildRlmChildSnapshotsWithPassiveRlmSubagents(
					state: ActiveSessionState,
				): Promise<NonNullable<DaemonAttachResult["snapshot"]["children"]>>;
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			};

			const parentState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});

			expect(fixture.createRuntime).toHaveBeenCalledOnce();
			expect([...internals.sessions.values()]).toEqual([parentState]);
			const children = await internals.buildRlmChildSnapshotsWithPassiveRlmSubagents(parentState);
			expect(children).toEqual([
				expect.objectContaining({
					id: fixture.childId,
					status: "error",
				}),
				expect.objectContaining({
					id: fixture.grandchildId,
					parentId: fixture.childId,
					status: "done",
				}),
			]);
			expect(children.every((child) => child.activeSessionId === undefined)).toBe(true);
			// Snapshotting must reuse the passive registry walk without hydrating children.
			expect(fixture.createRuntime).toHaveBeenCalledOnce();
			const listedAgents = await internals.createAgentMessageController(() => parentState).listAgents();
			expect(listedAgents.agents).toContainEqual(
				expect.objectContaining({
					activeSessionId: expect.any(String),
					sessionId: expect.any(String),
					sessionName: "renamed-worker",
					runtimeKind: "subagent",
					parentActiveSessionId: parentState.activeSessionId,
					status: "inactive",
					rlmChildId: fixture.childId,
					rlmChildRegistryStatus: "running",
				}),
			);
			expect(listedAgents.agents).toContainEqual(
				expect.objectContaining({
					sessionName: "nested-worker",
					status: "inactive",
					rlmChildId: fixture.grandchildId,
					rlmChildRegistryStatus: "completed",
				}),
			);
			const listResponse = (await internals.handleCommand(makeClient("client-1", parentState.activeSessionId), {
				type: "list",
				all: true,
			})) as { data: { sessions: Array<Record<string, unknown>> } };
			const passiveRow = listResponse.data.sessions.find(
				(session) => session.sessionFile === fixture.childSessionFile,
			);
			expect(passiveRow).toMatchObject({
				lifecycle: "live",
				sessionName: "renamed-worker",
				runtimeKind: "subagent",
				parentActiveSessionId: parentState.activeSessionId,
				rlmChildId: fixture.childId,
				parentSessionPath: fixture.parentSessionFile,
				rlmDepth: 1,
			});
			expect(passiveRow?.activeSessionId).toBeUndefined();
			const nestedRow = listResponse.data.sessions.find(
				(session) => session.sessionFile === fixture.grandchildSessionFile,
			);
			expect(nestedRow).toMatchObject({
				sessionName: "nested-worker",
				runtimeKind: "subagent",
				rlmChildId: fixture.grandchildId,
				parentSessionPath: fixture.childSessionFile,
				rlmDepth: 2,
			});

			const activeOnlyResponse = (await internals.handleCommand(
				makeClient("client-2", parentState.activeSessionId),
				{ type: "list" },
			)) as { data: { sessions: Array<Record<string, unknown>> } };
			expect(activeOnlyResponse.data.sessions).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ sessionFile: fixture.childSessionFile, rlmChildId: fixture.childId }),
					expect.objectContaining({
						sessionFile: fixture.grandchildSessionFile,
						rlmChildId: fixture.grandchildId,
						parentSessionPath: fixture.childSessionFile,
					}),
				]),
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("lists passive descendants under a nonresident saved root", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-nonresident-root-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const parentManager = SessionManager.open(fixture.parentSessionFile);
			parentManager.appendMessage({ role: "user", content: "parent task", timestamp: 0 });
			parentManager.flushNow();
			const parentInfo = await readSessionInfo(fixture.parentSessionFile);
			if (!parentInfo) throw new Error("Missing parent session info");
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				buildSessionListWithPassiveRlmSubagents(
					activeSessions: ActiveSessionState[],
					savedSessions: SessionInfo[],
					scheduledJobs: AgentCronJob[],
				): Promise<SessionSummary[]>;
			};

			expect(internals.sessions.size).toBe(0);
			const sessions = await internals.buildSessionListWithPassiveRlmSubagents([], [parentInfo], []);
			const child = sessions.find((session) => session.sessionFile === fixture.childSessionFile);
			expect(child).toMatchObject({
				runtimeKind: "subagent",
				parentSessionId: fixture.parentSessionId,
				parentSessionPath: fixture.parentSessionFile,
				rlmChildId: fixture.childId,
				rlmDepth: 1,
			});
			expect(child?.parentActiveSessionId).toBeUndefined();

			const grandchild = sessions.find((session) => session.sessionFile === fixture.grandchildSessionFile);
			expect(grandchild).toMatchObject({
				runtimeKind: "subagent",
				parentSessionPath: fixture.childSessionFile,
				rlmChildId: fixture.grandchildId,
				rlmDepth: 2,
			});
			expect(grandchild?.parentActiveSessionId).toBeUndefined();
			expect(fixture.createRuntime).not.toHaveBeenCalled();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("prefers the per-child display file over the legacy registry for passive metadata", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-display-over-registry-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			// A post-consolidation write: the display file is fresher than the
			// stale pre-ledger registry entry left behind by an old daemon.
			writeFileSync(
				join(fixture.childSessionDir, "rlm-subagent.json"),
				`${JSON.stringify({
					type: "rlm_subagent",
					childId: fixture.childId,
					sessionName: "renamed-worker",
					sessionDir: fixture.childSessionDir,
					sessionFile: fixture.childSessionFile,
					rlmMaxDepth: 6,
					rlmParentNodeId: fixture.childId,
					prompt: "fresher prompt",
					status: "completed",
					createdAt: 3,
					updatedAt: "2026-01-02T00:00:00.000Z",
				})}\n`,
			);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				listPassiveRlmSubagents(): Promise<
					Array<{ entry: { childId: string; prompt?: string; rlmMaxDepth?: number } }>
				>;
			};
			await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });

			const passive = (await internals.listPassiveRlmSubagents()).find(
				({ entry }) => entry.childId === fixture.childId,
			);
			expect(passive?.entry).toMatchObject({ prompt: "fresher prompt", rlmMaxDepth: 6 });
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("falls back to the legacy registry for a pre-ledger child without a display file", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-legacy-metadata-fallback-"));
		try {
			// The fixture writes registries exactly as the pre-consolidation daemon
			// did and no display files: the pure migration state.
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const registryPath = join(fixture.parentArtifactDir, "rlm-subagents.jsonl");
			const registryEntry = JSON.parse(readFileSync(registryPath, "utf8").trim()) as Record<string, unknown>;
			registryEntry.prompt = "legacy prompt";
			registryEntry.spawnCode = "await rlm('legacy prompt')";
			registryEntry.model = { provider: "test", modelId: "legacy-model" };
			writeFileSync(registryPath, `${JSON.stringify(registryEntry)}\n`);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				listPassiveRlmSubagents(): Promise<
					Array<{
						entry: {
							childId: string;
							prompt?: string;
							spawnCode?: string;
							model?: { provider: string; modelId: string };
							rlmMaxDepth?: number;
							status: string;
						};
					}>
				>;
			};
			await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });

			const passive = (await internals.listPassiveRlmSubagents()).find(
				({ entry }) => entry.childId === fixture.childId,
			);
			expect(passive?.entry).toMatchObject({
				prompt: "legacy prompt",
				spawnCode: "await rlm('legacy prompt')",
				model: { provider: "test", modelId: "legacy-model" },
				rlmMaxDepth: 4,
				status: "completed",
			});
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("ignores a crashed registry tail and protects a nested cycle back to the root", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-corrupt-registry-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const parentRegistry = join(fixture.parentArtifactDir, "rlm-subagents.jsonl");
			writeFileSync(parentRegistry, `${readFileSync(parentRegistry, "utf8")}{"type":"rlm_subagent","childId":`);

			const childInfo = await readSessionInfo(fixture.childSessionFile);
			if (!childInfo) throw new Error("Missing child session info");
			const childRegistry = join(
				fixture.parentArtifactDir,
				"session-artifacts",
				childInfo.id,
				"rlm-subagents.jsonl",
			);
			writeFileSync(
				childRegistry,
				`${readFileSync(childRegistry, "utf8")}${JSON.stringify({
					type: "rlm_subagent",
					childId: "cycle-to-root",
					sessionName: "cycle-to-root",
					sessionDir: join(tempDir, "sessions"),
					sessionFile: fixture.parentSessionFile,
					parentSessionId: childInfo.id,
					parentSessionFile: fixture.childSessionFile,
					status: "completed",
					createdAt: 3,
					updatedAt: "2026-01-01T00:00:02.000Z",
				})}
`,
			);

			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const response = (await internals.handleCommand(makeClient("client-1", parentState.activeSessionId), {
				type: "list",
			})) as { data: { sessions: Array<{ rlmChildId?: string }> } };

			expect(response.data.sessions.map((session) => session.rlmChildId).filter(Boolean)).toEqual([
				fixture.childId,
				fixture.grandchildId,
			]);
			expect(fixture.createRuntime).toHaveBeenCalledOnce();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("recomputes snapshot children when the runtime session changes during the passive walk", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-snapshot-replacement-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createSessionSnapshot(state: ActiveSessionState): Promise<DaemonAttachResult["snapshot"]>;
				createConnectionState: ReturnType<typeof vi.fn>;
				buildRlmChildSnapshotsWithPassiveRlmSubagents: ReturnType<typeof vi.fn>;
			};
			const state = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const originalSession = state.runtime.session;
			const replacementSession = Object.create(originalSession) as typeof originalSession;
			Object.defineProperty(replacementSession, "messages", {
				value: [{ role: "user", content: "new transcript", timestamp: 1 }],
			});
			internals.createConnectionState = vi.fn(() => ({}));
			let calls = 0;
			internals.buildRlmChildSnapshotsWithPassiveRlmSubagents = vi.fn(async () => {
				calls++;
				if (calls === 1)
					(state.runtime as unknown as { _session: typeof originalSession })._session =
						replacementSession as typeof originalSession;
				return [{ id: calls === 1 ? "old-child" : "new-child", status: "done", sessionDir: tempDir }];
			});

			const snapshot = await internals.createSessionSnapshot(state);

			expect(internals.buildRlmChildSnapshotsWithPassiveRlmSubagents).toHaveBeenCalledTimes(2);
			expect(snapshot.children).toEqual([expect.objectContaining({ id: "new-child" })]);
			expect(snapshot.messages).toBe(replacementSession.messages);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("hydrates a passive child on agent message and delivers to it", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-message-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
			};
			const parentState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});

			await expect(
				internals
					.createAgentMessageController(() => parentState)
					.sendAgentMessage({
						target: "renamed-worker",
						message: "report progress",
					}),
			).resolves.toMatchObject({
				deliveryStatus: "delivered",
				target: { runtimeKind: "subagent", sessionName: "renamed-worker" },
			});
			expect(fixture.createRuntime).toHaveBeenCalledTimes(2);
			expect(fixture.acceptAgentMessagePrompt).toHaveBeenCalledOnce();
			expect(
				[...internals.sessions.values()].filter((state) => state.runtime.metadata.kind === "subagent"),
			).toHaveLength(1);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("refuses a passive child whose session file has no readable header and keeps the parent usable (peterkc/prime-agent#816)", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-headerless-"));
		vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
				closeSession(state: ActiveSessionState, reason: "shutdown"): Promise<void>;
			};
			const parentState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});

			try {
				const send = () =>
					internals
						.createAgentMessageController(() => parentState)
						.sendAgentMessage({ target: "renamed-worker", message: "report progress" });
				const intact = readFileSync(fixture.childSessionFile, "utf8");
				const damaged = `damaged${intact.slice(10)}`;
				writeFileSync(fixture.childSessionFile, damaged);

				await expect(send()).rejects.toThrow("Unknown active session: renamed-worker");
				await expect(
					internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile }),
				).rejects.toThrow(
					`Session file has no valid session header: ${fixture.childSessionFile}. It was left unchanged.`,
				);
				expect(readFileSync(fixture.childSessionFile, "utf8")).toBe(damaged);
				expect([...internals.sessions.values()]).toEqual([parentState]);

				expect(existsSync(`${fixture.childSessionFile}.lock`)).toBe(false);

				// The repaired file opens through the same parent.
				writeFileSync(fixture.childSessionFile, intact);
				await expect(send()).resolves.toMatchObject({ deliveryStatus: "delivered" });
			} finally {
				// Closes its child too.
				await internals.closeSession(parentState, "shutdown");
			}
			expect(internals.sessions.size).toBe(0);
		} finally {
			vi.unstubAllEnvs();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("does not match a renamed passive child by its stale registry name", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-renamed-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const siblingId = "child-2";
			const siblingSessionDir = join(fixture.parentArtifactDir, siblingId);
			const siblingManager = SessionManager.create(tempDir, siblingSessionDir);
			siblingManager.newSession({ parentSession: fixture.parentSessionFile });
			siblingManager.appendSessionInfo("spawn-worker");
			siblingManager.flushNow();
			const siblingSessionFile = siblingManager.getSessionFile();
			if (!siblingSessionFile) throw new Error("Missing sibling session file");
			const parentRegistry = join(fixture.parentArtifactDir, "rlm-subagents.jsonl");
			writeFileSync(
				parentRegistry,
				`${readFileSync(parentRegistry, "utf8")}${JSON.stringify({
					type: "rlm_subagent",
					childId: siblingId,
					sessionName: "spawn-worker",
					sessionDir: siblingSessionDir,
					sessionFile: siblingSessionFile,
					parentSessionId: fixture.parentSessionId,
					parentSessionFile: fixture.parentSessionFile,
					status: "completed",
					createdAt: 2,
					updatedAt: "2026-01-01T00:00:01.000Z",
				})}\n`,
			);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
			};
			const parentState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});

			await expect(
				internals
					.createAgentMessageController(() => parentState)
					.sendAgentMessage({ target: "spawn-worker", message: "report progress" }),
			).resolves.toMatchObject({
				deliveryStatus: "delivered",
				target: { runtimeKind: "subagent", sessionName: "spawn-worker" },
			});
			expect(fixture.createRuntime).toHaveBeenCalledTimes(2);
			expect(fixture.createRuntime.mock.calls[1]?.[0].sessionManager.getSessionFile()).toBe(siblingSessionFile);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("rehydrates completed children without rewriting their persisted completion", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-idempotent-rlm-hydration-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
				recordRlmSubagentState: ReturnType<typeof vi.fn>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const registryPath = join(fixture.parentArtifactDir, "rlm-subagents.jsonl");
			const before = readFileSync(registryPath, "utf8");
			internals.recordRlmSubagentState = vi.fn(() => false);

			await expect(
				internals
					.createAgentMessageController(() => parentState)
					.sendAgentMessage({ target: "renamed-worker", message: "report progress" }),
			).resolves.toMatchObject({ deliveryStatus: "delivered" });

			expect(internals.recordRlmSubagentState).not.toHaveBeenCalled();
			expect(readFileSync(registryPath, "utf8")).toBe(before);
			expect(existsSync(join(fixture.childSessionDir, "rlm-subagent.json"))).toBe(false);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("prefers the persisted header depth when a legacy registry entry lacks one", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-legacy-header-depth-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const childLines = readFileSync(fixture.childSessionFile, "utf8").split("\n");
			const childHeader = JSON.parse(childLines[0] ?? "{}") as Record<string, unknown>;
			childHeader.rlmDepth = 2;
			childLines[0] = JSON.stringify(childHeader);
			writeFileSync(fixture.childSessionFile, childLines.join("\n"));

			const registryPath = join(fixture.parentArtifactDir, "rlm-subagents.jsonl");
			const registryEntry = JSON.parse(readFileSync(registryPath, "utf8").trim()) as Record<string, unknown>;
			delete registryEntry.rlmDepth;
			writeFileSync(registryPath, `${JSON.stringify(registryEntry)}\n`);

			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
			};
			const parentState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});

			await internals
				.createAgentMessageController(() => parentState)
				.sendAgentMessage({ target: "renamed-worker", message: "report progress" });

			// The nested header depth must win over the legacy depth-1 default so the
			// woken child does not come up shallower than persisted.
			expect(fixture.createRuntime.mock.calls[1]?.[0].sessionOptions?.rlmDepth).toBe(2);
			// peterkc/prime-agent#246: a restored child inherits its parent's --api-key provider.
			expect(fixture.createRuntime.mock.calls[1]?.[0].cliApiKeyProvider).toBe("key-provider");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("rejects direct messages to nested passive grandchildren without hydrating them", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-nested-message-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
				createAgentObserveController(getCurrentState: () => ActiveSessionState | undefined): AgentObserveController;
			};
			const parentState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});
			const reachError = "Agent reach is limited to parent, siblings, and children";

			await expect(
				internals
					.createAgentMessageController(() => parentState)
					.sendAgentMessage({
						target: "nested-worker",
						message: "report nested progress",
					}),
			).rejects.toThrow(reachError);
			const observe = internals.createAgentObserveController(() => parentState);
			await expect(observe.getAgent("nested-worker")).rejects.toThrow(reachError);
			await expect(observe.recentMessages({ target: "nested-worker" })).rejects.toThrow(reachError);

			expect([...internals.sessions.values()]).toEqual([parentState]);
			expect(fixture.createRuntime).toHaveBeenCalledOnce();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("waits for an explicit open reservation before hydrating a passive child", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-reservation-race-"));
		let releaseOpen!: () => void;
		const openGate = new Promise<void>((resolveGate) => {
			releaseOpen = resolveGate;
		});
		let markOpenStarted!: () => void;
		const openStarted = new Promise<void>((resolveStarted) => {
			markOpenStarted = resolveStarted;
		});
		const originalOpenAsync = SessionManager.openAsync;
		let openAsyncSpy: ReturnType<typeof vi.spyOn> | undefined;
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				reservingSessionOpens: Map<string, Promise<void>>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				findPassiveRlmSubagent(target: string): Promise<unknown>;
				hydratePassiveRlmSubagent(passive: unknown): Promise<ActiveSessionState>;
			};
			await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});
			const findPassiveRlmSubagent = internals.findPassiveRlmSubagent.bind(fixture.daemon);
			const passive = await findPassiveRlmSubagent(fixture.childId);
			if (!passive) throw new Error("Missing passive child");
			internals.findPassiveRlmSubagent = vi.fn(async (target: string) => {
				if (resolve(target) === resolve(fixture.childSessionFile)) {
					return undefined;
				}
				return findPassiveRlmSubagent(target);
			});
			openAsyncSpy = vi
				.spyOn(SessionManager, "openAsync")
				.mockImplementation(async (path, sessionDir, cwdOverride) => {
					if (resolve(path) === resolve(fixture.childSessionFile)) {
						markOpenStarted();
						await openGate;
					}
					return originalOpenAsync(path, sessionDir, cwdOverride);
				});

			const explicitOpen = internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			await openStarted;
			expect(internals.reservingSessionOpens.has(resolve(fixture.childSessionFile))).toBe(true);

			const hydration = internals.hydratePassiveRlmSubagent(passive);
			const joined = Promise.all([explicitOpen, hydration]);
			releaseOpen();

			const [openedState, hydratedState] = await joined;
			expect(openedState.runtime.session.sessionFile).toBe(fixture.childSessionFile);
			expect(hydratedState.runtime.session.sessionFile).toBe(fixture.childSessionFile);
			// Kind fidelity may replace a non-subagent explicit open with a proper
			// subagent rehydration; either way the lazy path must join the explicit
			// open's lease instead of failing with a lease conflict, and exactly one
			// resident state may own the session file afterwards.
			const internalsAfter = fixture.daemon as unknown as { sessions: Map<string, ActiveSessionState> };
			const owners = [...internalsAfter.sessions.values()].filter(
				(state) => state.runtime.session.sessionFile === fixture.childSessionFile,
			);
			expect(owners).toHaveLength(1);
			expect(owners[0]).toBe(hydratedState);
		} finally {
			releaseOpen();
			openAsyncSpy?.mockRestore();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("rejects passive hydration while an update restart is fenced", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-update-hydration-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				updateRestart: unknown;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				getOrHydrateBoundSessionState(id: string): Promise<ActiveSessionState>;
			};
			await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			internals.updateRestart = { phase: "prepared" };

			await expect(internals.getOrHydrateBoundSessionState(fixture.childId)).rejects.toThrow(
				"Daemon is preparing an update restart",
			);
			expect(fixture.createRuntime).toHaveBeenCalledOnce();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("coalesces a gated hydration with concurrent messaging and an explicit open", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-race-"));
		let releaseHydration!: () => void;
		const hydrationGate = new Promise<void>((resolveGate) => {
			releaseHydration = resolveGate;
		});
		let markHydrationStarted!: () => void;
		const hydrationStarted = new Promise<void>((resolveStarted) => {
			markHydrationStarted = resolveStarted;
		});
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir, {
				childRuntimeStarted: markHydrationStarted,
				childRuntimeGate: hydrationGate,
			});
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
			};
			const parentState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});
			const controller = internals.createAgentMessageController(() => parentState);

			const firstMessage = controller.sendAgentMessage({ target: fixture.childId, message: "first" });
			await hydrationStarted;
			const explicitOpen = internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			const secondMessage = controller.sendAgentMessage({ target: fixture.childId, message: "second" });
			expect(fixture.createRuntime).toHaveBeenCalledTimes(2);

			releaseHydration();
			const [, openedState] = await Promise.all([firstMessage, explicitOpen, secondMessage]);

			expect(openedState.runtime.metadata).toMatchObject({ kind: "subagent", rlmChildId: fixture.childId });
			expect(fixture.createRuntime).toHaveBeenCalledTimes(2);
			expect(
				[...internals.sessions.values()].filter((state) => state.runtime.metadata.kind === "subagent"),
			).toHaveLength(1);
			expect(fixture.acceptAgentMessagePrompt).toHaveBeenCalledTimes(2);
		} finally {
			releaseHydration();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps a parent resident while one of its passive descendants is hydrating", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-hydration-passivation-race-"));
		let releaseHydration!: () => void;
		const hydrationGate = new Promise<void>((resolve) => {
			releaseHydration = resolve;
		});
		let markHydrationStarted!: () => void;
		const hydrationStarted = new Promise<void>((resolve) => {
			markHydrationStarted = resolve;
		});
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir, {
				grandchildRuntimeStarted: markHydrationStarted,
				grandchildRuntimeGate: hydrationGate,
			});
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				getOrHydrateBoundSessionState(id: string): Promise<ActiveSessionState>;
				passivateIdleChildren(threshold: number, now: number, limit: number): Promise<number>;
			};
			const rootState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.parentSessionFile,
			});
			const parentState = await internals.createRuntime({
				type: "create",
				sessionPath: fixture.childSessionFile,
			});
			const rootSession = rootState.runtime.session as unknown as {
				releaseRlmChildSession: ReturnType<typeof vi.fn>;
			};
			rootSession.releaseRlmChildSession = vi.fn(() => vi.fn());

			const hydration = internals.getOrHydrateBoundSessionState(fixture.grandchildId);
			await hydrationStarted;
			await expect(internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 1)).resolves.toBe(0);
			expect(internals.sessions.get(parentState.activeSessionId)).toBe(parentState);
			expect(rootSession.releaseRlmChildSession).not.toHaveBeenCalled();

			releaseHydration();
			const grandchildState = await hydration;
			expect(internals.sessions.get(parentState.activeSessionId)).toBe(parentState);
			expect(grandchildState.runtime.metadata).toMatchObject({
				parentActiveSessionId: parentState.activeSessionId,
				rlmChildId: fixture.grandchildId,
			});
			expect(
				(parentState.runtime.session as unknown as { registerRlmChildSession: ReturnType<typeof vi.fn> })
					.registerRlmChildSession,
			).toHaveBeenCalledWith(fixture.grandchildId, grandchildState.runtime.session);
		} finally {
			releaseHydration();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("retries hydration when the target child starts passivating after the initial wait", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-child-hydration-passivation-race-"));
		let releasePassivation!: () => void;
		const passivationGate = new Promise<void>((resolve) => {
			releasePassivation = resolve;
		});
		let markRaceStarted!: () => void;
		const raceStarted = new Promise<void>((resolve) => {
			markRaceStarted = resolve;
		});
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				closingSessions: Map<string, { promise: Promise<void>; reason: "shutdown"; killedEffects?: Promise<void> }>;
				passivatingSessions: Map<string, Promise<void>>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				findPassiveRlmSubagent(id: string): Promise<unknown>;
				hydratePassiveRlmSubagent(passive: unknown): Promise<ActiveSessionState>;
				rehydrateCompletedRlmSubagent(
					parent: ActiveSessionState,
					entry: { childId: string; sessionFile: string },
				): Promise<ActiveSessionState>;
				waitForBoundSession(state: ActiveSessionState): Promise<ActiveSessionState>;
			};
			const rootState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const passive = await internals.findPassiveRlmSubagent(fixture.childId);
			if (!passive) throw new Error("Missing passive child");
			const closingChild = makeState("closing-child", rootState.activeSessionId);
			const refreshedChild = makeState("refreshed-child", rootState.activeSessionId);
			Object.assign(closingChild.runtime, { session: { sessionFile: fixture.childSessionFile } });
			Object.assign(refreshedChild.runtime, { session: { sessionFile: fixture.childSessionFile } });
			const passivation = passivationGate.then(() => {
				internals.sessions.delete(closingChild.activeSessionId);
				internals.closingSessions.delete(closingChild.activeSessionId);
				throw new Error("passivation failed");
			});
			let hydrationAttempts = 0;
			internals.rehydrateCompletedRlmSubagent = vi.fn(async () => {
				if (++hydrationAttempts === 1) {
					internals.sessions.set(closingChild.activeSessionId, closingChild);
					internals.closingSessions.set(closingChild.activeSessionId, {
						promise: passivation,
						reason: "shutdown",
					});
					internals.passivatingSessions.set(resolve(fixture.childSessionFile), passivation);
					markRaceStarted();
					return internals.waitForBoundSession(closingChild);
				}
				internals.sessions.set(refreshedChild.activeSessionId, refreshedChild);
				return refreshedChild;
			});
			internals.findPassiveRlmSubagent = vi.fn(async () => passive);

			const hydration = internals.hydratePassiveRlmSubagent(passive);
			await raceStarted;
			releasePassivation();

			await expect(hydration).resolves.toBe(refreshedChild);
			expect(hydrationAttempts).toBe(2);
		} finally {
			releasePassivation();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps a child resident while an attach snapshot is in flight", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-attach-passivation-race-"));
		let releaseSnapshot!: () => void;
		const snapshotGate = new Promise<void>((resolve) => {
			releaseSnapshot = resolve;
		});
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAttachResult: ReturnType<typeof vi.fn>;
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
				passivateIdleChildren(threshold: number, now: number, limit: number): Promise<number>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const childState = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			const client = makeClient("attach-client", childState.activeSessionId);
			client.attachedActiveSessionIds.clear();
			(
				parentState.runtime.session as unknown as { releaseRlmChildSession: ReturnType<typeof vi.fn> }
			).releaseRlmChildSession = vi.fn(() => true);
			internals.createAttachResult = vi.fn(async () => {
				await snapshotGate;
				return { activeSessionId: childState.activeSessionId, snapshot: {}, lastEventSequence: 0 };
			});

			const attach = internals.handleCommand(client, {
				type: "attach",
				activeSessionId: childState.activeSessionId,
			});
			await vi.waitFor(() => expect(childState.pendingAttaches).toBe(1));
			expect(summaryForActiveSession(childState)).toMatchObject({
				unloadBlocker: expect.stringContaining("opening the session"),
				attachedClients: 0,
			});
			await expect(internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 1)).resolves.toBe(0);
			expect(internals.sessions.get(childState.activeSessionId)).toBe(childState);
			expect(parentState.runtime.session.releaseRlmChildSession).not.toHaveBeenCalled();

			releaseSnapshot();
			await attach;
			expect(childState.pendingAttaches).toBe(0);
			expect(summaryForActiveSession(childState).unloadBlocker).toBeNull();
			expect(childState.clients).toContain(client);
			expect(client.attachedActiveSessionIds).toContain(childState.activeSessionId);
		} finally {
			releaseSnapshot();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("does not passivate a child that starts streaming during the fence snapshot", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-passivation-stream-race-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				listPassiveRlmSubagents: ReturnType<typeof vi.fn>;
				passivateIdleChildren(threshold: number, now: number, limit: number): Promise<number>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const childState = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			const childSession = childState.runtime.session as unknown as {
				isStreaming: boolean;
				isSessionActive: boolean;
				abort: ReturnType<typeof vi.fn>;
			};
			let passiveListCalls = 0;
			internals.listPassiveRlmSubagents = vi.fn(async () => {
				passiveListCalls++;
				if (passiveListCalls === 2) {
					childSession.isStreaming = true;
					childSession.isSessionActive = true;
				}
				return [];
			});

			await expect(internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 1)).resolves.toBe(0);
			expect(passiveListCalls).toBe(2);
			expect(childSession.abort).not.toHaveBeenCalled();
			expect(parentState.runtime.session.releaseRlmChildSession).not.toHaveBeenCalled();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it.each([false, true])(
		"#178 passivates an idle child only with ordinary next-turn context (staged=%s)",
		async (staged) => {
			const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-passivation-context-"));
			const live = await createHarness();
			try {
				const fixture = makePersistedRlmDaemonFixture(tempDir);
				const internals = fixture.daemon as unknown as {
					createRuntime(command: DaemonCommand): Promise<ActiveSessionState>;
					passivateIdleChildren(threshold: number, now: number, limit: number): Promise<number>;
				};
				await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
				const child = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
				const notice = { customType: "notice", content: "context", display: false };
				if (staged) live.session.stagePendingNextTurnMessages([{ role: "custom", ...notice, timestamp: 1 }]);
				else await live.session.sendCustomMessage(notice, { deliverAs: "nextTurn" });
				Object.defineProperty(child.runtime.session, "hasRecoveredNextTurnContext", {
					get: () => live.session.hasRecoveredNextTurnContext,
				});
				expect(await internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 1)).toBe(
					staged ? 0 : 1,
				);
			} finally {
				await live.cleanup();
				rmSync(tempDir, { recursive: true, force: true });
			}
		},
	);

	it("keeps ownership of a resident child until passivation succeeds", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-passivation-close-failure-"));
		let releaseAbort!: () => void;
		const abortGate = new Promise<void>((resolve) => {
			releaseAbort = resolve;
		});
		let markAbortStarted!: () => void;
		const abortStarted = new Promise<void>((resolve) => {
			markAbortStarted = resolve;
		});
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				passivateIdleChildren(threshold: number, now: number, limit: number): Promise<number>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const childState = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			const parentSession = parentState.runtime.session as unknown as {
				releaseRlmChildSession: ReturnType<typeof vi.fn>;
			};
			let parentOwnsChild = true;
			let forwarderActive = true;
			const parentUpdates: string[] = [];
			const emitChildUpdate = (recap: string) => {
				if (forwarderActive) parentUpdates.push(recap);
			};
			const unsubscribeForwarder = vi.fn(() => {
				forwarderActive = false;
			});
			parentSession.releaseRlmChildSession = vi.fn(() => {
				if (!parentOwnsChild) return false;
				return () => {
					parentOwnsChild = false;
					unsubscribeForwarder();
				};
			});
			childState.unsubscribe = vi
				.fn()
				.mockImplementationOnce(() => {
					throw new Error("unsubscribe failed");
				})
				.mockImplementation(() => undefined);
			const childSession = childState.runtime.session as unknown as { abort: ReturnType<typeof vi.fn> };
			childSession.abort = vi.fn(async () => {
				markAbortStarted();
				await abortGate;
			});

			const passivation = internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 1);
			await abortStarted;
			const explicitOpen = internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			const delivery = internals
				.createAgentMessageController(() => parentState)
				.sendAgentMessage({ target: fixture.childId, message: "continue after failed passivation" });
			releaseAbort();

			await expect(passivation).rejects.toThrow("unsubscribe failed");
			await expect(explicitOpen).resolves.toBe(childState);
			await expect(delivery).resolves.toMatchObject({ deliveryStatus: "delivered" });
			expect(internals.sessions.get(childState.activeSessionId)).toBe(childState);
			expect(parentOwnsChild).toBe(true);
			expect(unsubscribeForwarder).not.toHaveBeenCalled();
			emitChildUpdate("recap after failed close");
			expect(parentUpdates).toEqual(["recap after failed close"]);

			await expect(internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 1)).resolves.toBe(1);
			expect(parentSession.releaseRlmChildSession).toHaveBeenCalledTimes(2);
			expect(unsubscribeForwarder).toHaveBeenCalledOnce();
			emitChildUpdate("recap after successful close");
			expect(parentUpdates).toEqual(["recap after failed close"]);
			expect(internals.sessions.has(childState.activeSessionId)).toBe(false);
		} finally {
			releaseAbort();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("limits each worker sweep and leaves non-leaf children resident", async () => {
		const daemon = new AgentDaemon("/tmp/prime-agent-passivation-cap.sock", {
			defaultSessionConfig: { agentDir: "/tmp", cwd: "/tmp" },
			createRuntime: vi.fn(),
		});
		const root = makeState("root");
		const oldestLeaf = makeState("oldest-leaf", "root");
		const nextLeaf = makeState("next-leaf", "root");
		const queuedLeaf = makeState("queued-leaf", "root");
		const nonLeaf = makeState("non-leaf", "root");
		const nested = makeState("nested", "non-leaf");
		const states = [root, oldestLeaf, nextLeaf, queuedLeaf, nonLeaf, nested];
		const internals = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			listPassiveRlmSubagents: ReturnType<typeof vi.fn>;
			sessionPassivationSnapshot: ReturnType<typeof vi.fn>;
			passivateSession: ReturnType<typeof vi.fn>;
			passivateIdleChildren(threshold: number, now: number, limit: number): Promise<number>;
		};
		for (const state of states) internals.sessions.set(state.activeSessionId, state);
		const order = new Map([
			[oldestLeaf, 1],
			[nextLeaf, 2],
			[queuedLeaf, 3],
			[nested, 4],
			[nonLeaf, 5],
			[root, 6],
		]);
		internals.listPassiveRlmSubagents = vi.fn(async () => []);
		internals.sessionPassivationSnapshot = vi.fn(async (state: ActiveSessionState) => ({
			isSessionActive: false,
			attachedClients: 0,
			hasRegisteredCronJob: false,
			lastActivityAt: order.get(state) ?? 99,
			hasParent: state !== root,
			hasNonPassiveDescendants: state === nonLeaf,
			isHydrating: false,
		}));
		internals.passivateSession = vi.fn(async () => true);

		await expect(internals.passivateIdleChildren(90, 200 * 60_000, 2)).resolves.toBe(2);
		expect(internals.sessionPassivationSnapshot).toHaveBeenCalledTimes(states.length);
		expect(internals.passivateSession).toHaveBeenCalledTimes(2);
		expect(internals.passivateSession.mock.calls.map((call) => call[0])).toEqual([oldestLeaf, nextLeaf]);
		expect(internals.passivateSession).not.toHaveBeenCalledWith(nonLeaf, expect.anything(), expect.anything());
		expect(internals.passivateSession).not.toHaveBeenCalledWith(queuedLeaf, expect.anything(), expect.anything());
	});

	it("passivates an idle leaf and makes list, attach, and message use the normal passive wake path", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-passivate-child-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
				passivateIdleChildren(threshold: number | "off", now: number, limit: number): Promise<number>;
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const firstChild = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			const parentSession = parentState.runtime.session as unknown as {
				releaseRlmChildSession: ReturnType<typeof vi.fn>;
			};
			parentSession.releaseRlmChildSession = vi.fn(() => vi.fn());

			expect(await internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 2)).toBe(1);
			expect(internals.sessions.has(firstChild.activeSessionId)).toBe(false);
			expect(parentSession.releaseRlmChildSession).toHaveBeenCalledWith(fixture.childId, firstChild.runtime.session);
			expect(fixture.runtimeSessions[1]?.disposeAsync).toHaveBeenCalledOnce();

			const listed = (await internals.handleCommand(makeClient("list-client", parentState.activeSessionId), {
				type: "list",
			})) as { data: { sessions: Array<Record<string, unknown>> } };
			const passiveRow = listed.data.sessions.find((row) => row.sessionFile === fixture.childSessionFile);
			expect(passiveRow).toMatchObject({ rlmChildId: fixture.childId, sessionName: "renamed-worker" });
			expect(passiveRow?.activeSessionId).toBeUndefined();

			const attachedState = await (
				fixture.daemon as unknown as {
					getOrHydrateBoundSessionState(id: string): Promise<ActiveSessionState>;
				}
			).getOrHydrateBoundSessionState(String(passiveRow?.sessionId));
			expect(attachedState.runtime.metadata).toMatchObject({ rlmChildId: fixture.childId });

			// Detach so the same runtime can passivate again and prove a2a wake/delivery.
			attachedState?.clients.clear();
			const parentSessionAgain = parentState.runtime.session as unknown as {
				releaseRlmChildSession: ReturnType<typeof vi.fn>;
			};
			parentSessionAgain.releaseRlmChildSession = vi.fn(() => vi.fn());
			expect(await internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 2)).toBe(1);
			await expect(
				internals
					.createAgentMessageController(() => parentState)
					.sendAgentMessage({
						target: fixture.childId,
						message: "wake after passivation",
					}),
			).resolves.toMatchObject({ deliveryStatus: "delivered", target: { runtimeKind: "subagent" } });
			expect(fixture.acceptAgentMessagePrompt).toHaveBeenCalledWith(
				expect.stringContaining("wake after passivation"),
				expect.any(Object),
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("waits for passivation before rehydrating and delivering a racing a2a message", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-passivation-race-"));
		let releaseDispose!: () => void;
		const disposeGate = new Promise<void>((resolve) => {
			releaseDispose = resolve;
		});
		let markDisposeStarted!: () => void;
		const disposeStarted = new Promise<void>((resolve) => {
			markDisposeStarted = resolve;
		});
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir, {
				childDisposeStarted: markDisposeStarted,
				childDisposeGate: disposeGate,
			});
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createAgentMessageController(
					getCurrentState: () => ActiveSessionState | undefined,
				): AgentSessionMessageController;
				passivateIdleChildren(threshold: number, now: number, limit: number): Promise<number>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const childState = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			(
				parentState.runtime.session as unknown as { releaseRlmChildSession: ReturnType<typeof vi.fn> }
			).releaseRlmChildSession = vi.fn(() => vi.fn());

			const passivation = internals.passivateIdleChildren(90, Date.parse("2036-08-01T12:00:00Z"), 1);
			await disposeStarted;
			// The child is still resident and closing while dispose is blocked. A child-ID
			// selector must join passivation instead of treating that resident state as targetable.
			expect(internals.sessions.get(childState.activeSessionId)).toBe(childState);
			const delivery = internals
				.createAgentMessageController(() => parentState)
				.sendAgentMessage({
					target: fixture.childId,
					message: "arrived while passivating",
				});
			const explicitOpen = internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			await Promise.resolve();
			expect(fixture.createRuntime).toHaveBeenCalledTimes(2);
			releaseDispose();

			await expect(passivation).resolves.toBe(1);
			await expect(delivery).resolves.toMatchObject({ deliveryStatus: "delivered" });
			await expect(explicitOpen).resolves.toMatchObject({
				runtime: { metadata: { rlmChildId: fixture.childId } },
			});
			expect(fixture.createRuntime).toHaveBeenCalledTimes(3);
			expect(fixture.acceptAgentMessagePrompt).toHaveBeenCalledWith(
				expect.stringContaining("arrived while passivating"),
				expect.any(Object),
			);
		} finally {
			releaseDispose();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("refuses to delete a busy hydrated child and deletes it after it becomes idle", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-hydrated-rlm-delete-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				sessions: Map<string, ActiveSessionState>;
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const childState = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			let isStreaming = true;
			Object.defineProperty(childState.runtime.session, "isStreaming", { get: () => isStreaming });
			Object.defineProperty(childState.runtime.session, "unfinishedActionCount", { get: () => 0 });
			const parentSession = parentState.runtime.session as unknown as {
				deleteInactiveRlmSubagent: ReturnType<typeof vi.fn>;
			};
			const deleteSpy = vi.fn(async (childId: string, isExternallyRunning: () => boolean) => {
				if (isExternallyRunning()) return "running" as const;
				await (
					fixture.daemon as unknown as {
						createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost;
					}
				)
					.createSubagentRuntimeHost(parentState)
					.deleteRlmSubagentRuntime(childId, childState.runtime.session);
				return "deleted" as const;
			});
			parentSession.deleteInactiveRlmSubagent = deleteSpy;
			const client = makeClient("client-1", parentState.activeSessionId);

			const busy = (await internals.handleCommand(client, {
				type: "delete_rlm_subagent",
				activeSessionId: parentState.activeSessionId,
				childId: fixture.childId,
			})) as { data: { deleted: boolean; reason?: string } };
			expect(busy.data).toEqual({ deleted: false, reason: "running" });
			expect(deleteSpy).not.toHaveBeenCalled();
			expect(internals.sessions.get(childState.activeSessionId)).toBe(childState);

			isStreaming = false;
			const idle = (await internals.handleCommand(client, {
				type: "delete_rlm_subagent",
				activeSessionId: parentState.activeSessionId,
				childId: fixture.childId,
			})) as { data: { deleted: boolean } };
			expect(idle.data).toEqual({ deleted: true });
			expect(internals.sessions.has(childState.activeSessionId)).toBe(false);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("deletes a passive child without hydrating it and treats unknown children benignly", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-lazy-rlm-delete-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const parentSession = parentState.runtime.session as unknown as {
				deleteInactiveRlmSubagent: (childId: string) => Promise<"deleted" | "not_found">;
			};
			parentSession.deleteInactiveRlmSubagent = async (childId) => {
				if (childId !== fixture.childId) return "not_found";
				await (
					fixture.daemon as unknown as {
						createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost;
					}
				)
					.createSubagentRuntimeHost(parentState)
					.deleteRlmSubagentRuntime(childId);
				return "deleted";
			};
			const client = makeClient("client-1", parentState.activeSessionId);

			const unknown = (await internals.handleCommand(client, {
				type: "delete_rlm_subagent",
				activeSessionId: parentState.activeSessionId,
				childId: "unknown-child",
			})) as { data: { deleted: boolean } };
			expect(unknown.data).toEqual({ deleted: false });

			const result = (await internals.handleCommand(client, {
				type: "delete_rlm_subagent",
				activeSessionId: parentState.activeSessionId,
				childId: fixture.childId,
			})) as { data: { deleted: boolean } };
			expect(result.data).toEqual({ deleted: true });
			expect(fixture.createRuntime).toHaveBeenCalledOnce();
			expect(existsSync(fixture.childSessionFile)).toBe(true);
			// The tombstone is durable in the child's display file ("deleted
			// deliberately, transcript retained") and in the ledger.
			const display = JSON.parse(readFileSync(join(fixture.childSessionDir, "rlm-subagent.json"), "utf8")) as {
				childId: string;
				status: string;
			};
			expect(display).toMatchObject({ childId: fixture.childId, status: "deleted" });
			const ledgerDir = join(tempDir, "rlm-ledger");
			const ledgerFile = readdirSync(ledgerDir).find((name) => name.endsWith(".jsonl"));
			if (!ledgerFile) throw new Error("Missing RLM ledger file");
			const ledgerOps = readFileSync(join(ledgerDir, ledgerFile), "utf8")
				.trim()
				.split(/\r?\n/)
				.map((line) => JSON.parse(line) as { op: string; childId?: string });
			expect(ledgerOps.at(-1)).toMatchObject({ op: "delete", childId: fixture.childId });

			// A retried delete of the now-tombstoned child still resolves the
			// session path and cancels its scheduled jobs.
			const cronStore = (fixture.daemon as unknown as { cronStore: AgentCronJobStore }).cronStore;
			const retryJob = await cronStore.create({
				activeSessionId: "gone",
				sessionId: "gone",
				sessionFile: fixture.childSessionFile,
				cwd: tempDir,
				scheduleText: "every 5m",
				prompt: "left-behind heartbeat",
			});
			await (
				fixture.daemon as unknown as { createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost }
			)
				.createSubagentRuntimeHost(parentState)
				.deleteRlmSubagentRuntime(fixture.childId);
			expect(cronStore.list().find((candidate) => candidate.id === retryJob.id)?.status).toBe("cancelled");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("removes a deleted child's nested artifact dir but keeps its transcript and display tombstone", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-artifact-cleanup-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			writeFileSync(join(fixture.childArtifactDir, "kernel-state.dill"), "payload");
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const host = internals.createSubagentRuntimeHost(parentState);
			await host.deleteRlmSubagentRuntime(fixture.childId);

			// Runtime cache gone; transcript + display tombstone (durable record) stay.
			expect(existsSync(fixture.childArtifactDir)).toBe(false);
			expect(existsSync(fixture.childSessionFile)).toBe(true);
			// Depth-2 boundary: deleting a child never touches descendant transcripts.
			expect(existsSync(fixture.grandchildSessionFile)).toBe(true);
			const display = JSON.parse(readFileSync(join(fixture.childSessionDir, "rlm-subagent.json"), "utf8")) as {
				status: string;
			};
			expect(display).toMatchObject({ status: "deleted" });

			// Retry heal: a crash between the tombstone writes and the sweep (or a
			// pre-cleanup build) leaves the dir behind; a retried delete of the
			// tombstoned child sweeps it again.
			mkdirSync(fixture.childArtifactDir, { recursive: true });
			writeFileSync(join(fixture.childArtifactDir, "kernel-state.dill"), "leftover");
			await host.deleteRlmSubagentRuntime(fixture.childId);
			expect(existsSync(fixture.childArtifactDir)).toBe(false);
			expect(existsSync(fixture.childSessionFile)).toBe(true);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("resolves delete_subagent while the child's trace upload is still in flight, then the transcript upload completes", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-delete-trace-outbox-"));
		const originalAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = tempDir;
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const childState = await internals.createRuntime({ type: "create", sessionPath: fixture.childSessionFile });
			const childManager = childState.runtime.session.sessionManager as SessionManager;
			const { calls, releaseFetch } = installGatedTraceUpload(childManager);
			childManager.appendMessage({ role: "user", content: "pending trace data", timestamp: 3 });
			childManager.flushNow();
			await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5_000 });
			const transcriptAtUpload = readFileSync(fixture.childSessionFile, "utf8");

			// The fetch gate is still held: the delete must not await the upload.
			await internals
				.createSubagentRuntimeHost(parentState)
				.deleteRlmSubagentRuntime(fixture.childId, childState.runtime.session);
			expect(calls).toHaveLength(1);
			expect(childState.runtime.session.disposeAsync).toHaveBeenCalledWith({ kernelSnapshot: false });

			// The transcript survives deletion and its upload completes independently.
			releaseFetch();
			const entryKey = createHash("sha256").update(fixture.childSessionFile).digest("hex").slice(0, 32);
			await vi.waitFor(() => {
				const entry = JSON.parse(
					readFileSync(join(tempDir, "agent-traces-outbox", `${entryKey}.json`), "utf8"),
				) as { sessionFile: string; size?: number };
				expect(entry.size).toBeGreaterThan(0);
			});
			expect(calls[0]?.body).toBe(transcriptAtUpload);
		} finally {
			if (originalAgentDir === undefined) {
				delete process.env[ENV_AGENT_DIR];
			} else {
				process.env[ENV_AGENT_DIR] = originalAgentDir;
			}
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("reconciles a stale display status on a tombstoned ledger edge (idempotent delete)", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-delete-reconcile-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			const host = internals.createSubagentRuntimeHost(parentState);
			const displayPath = join(fixture.childSessionDir, "rlm-subagent.json");

			// First delete: write the deletion tombstone to the display and
			// append a delete record to the ledger.
			await host.deleteRlmSubagentRuntime(fixture.childId);
			expect(JSON.parse(readFileSync(displayPath, "utf8"))).toMatchObject({ status: "deleted" });

			// Simulate a stale overwrite by a completion write that raced
			// before the ledger tombstone was durable. The display now claims
			// the child is running again.
			writeFileSync(
				displayPath,
				`${JSON.stringify({
					type: "rlm_subagent",
					childId: fixture.childId,
					sessionName: "stale",
					sessionDir: fixture.childSessionDir,
					sessionFile: fixture.childSessionFile,
					status: "running",
					createdAt: 1,
					updatedAt: new Date().toISOString(),
				})}\n`,
			);

			// Retry the delete: the tombstoned-edge path must reconcile the
			// display back to "deleted" and sweep the artifact dir.
			await host.deleteRlmSubagentRuntime(fixture.childId);

			expect(JSON.parse(readFileSync(displayPath, "utf8"))).toMatchObject({ status: "deleted" });
			expect(existsSync(fixture.childArtifactDir)).toBe(false);
			expect(existsSync(fixture.childSessionFile)).toBe(true);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("sweeps the artifact dir even when child teardown throws", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-artifact-teardown-throw-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			// A dispose that flushes a fresh kernel snapshot (recreating the
			// artifact dir) and then fails.
			const throwingSession = {
				disposeAsync: vi.fn(async () => {
					mkdirSync(fixture.childArtifactDir, { recursive: true });
					writeFileSync(join(fixture.childArtifactDir, "kernel-state.dill"), "flushed");
					throw new Error("dispose failed");
				}),
			} as unknown as ActiveSessionState["runtime"]["session"];

			await expect(
				internals.createSubagentRuntimeHost(parentState).deleteRlmSubagentRuntime(fixture.childId, throwingSession),
			).rejects.toThrow("dispose failed");

			expect(throwingSession.disposeAsync).toHaveBeenCalledOnce();
			expect(existsSync(fixture.childArtifactDir)).toBe(false);
			expect(existsSync(fixture.childSessionFile)).toBe(true);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("cancels scheduled jobs when deleting a pre-ledger legacy child without hydrating it", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-legacy-delete-jobs-"));
		try {
			const fixture = makePersistedRlmDaemonFixture(tempDir);
			const internals = fixture.daemon as unknown as {
				createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
				createSubagentRuntimeHost(parent: ActiveSessionState): SubagentRuntimeHost;
				rlmSpawnLedger(): { appendDelete(input: unknown): Promise<void>; edges(all?: boolean): Promise<unknown[]> };
				cronStore: AgentCronJobStore;
			};
			const parentState = await internals.createRuntime({ type: "create", sessionPath: fixture.parentSessionFile });
			// Simulate a pre-ledger child the seed missed: only the legacy
			// registry knows it. Remove its seeded edge by deleting the ledger
			// files entirely and pointing the daemon at a fresh (empty) ledger.
			rmSync(join(tempDir, "rlm-ledger"), { recursive: true, force: true });
			(fixture.daemon as unknown as { rlmSpawnLedgerInstance?: unknown }).rlmSpawnLedgerInstance =
				new RlmSpawnLedger(tempDir, join(tempDir, "sessions"));
			const job = await internals.cronStore.create({
				activeSessionId: "gone",
				sessionId: "gone",
				sessionFile: fixture.childSessionFile,
				cwd: tempDir,
				scheduleText: "every 5m",
				prompt: "legacy heartbeat",
			});

			await internals.createSubagentRuntimeHost(parentState).deleteRlmSubagentRuntime(fixture.childId);

			expect(internals.cronStore.list().find((candidate) => candidate.id === job.id)?.status).toBe("cancelled");
			// The durable tombstone lands in the child's display file.
			const display = JSON.parse(readFileSync(join(fixture.childSessionDir, "rlm-subagent.json"), "utf8")) as {
				status: string;
			};
			expect(display).toMatchObject({ status: "deleted" });
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

/** Gated fetch stub on a session's trace-upload controller: observes whether a close awaits the upload. */
function installGatedTraceUpload(sessionManager: SessionManager): {
	calls: Array<{ url: string; body: string }>;
	releaseFetch: () => void;
} {
	const calls: Array<{ url: string; body: string }> = [];
	let releaseFetch: () => void = () => {};
	const gate = new Promise<void>((resolveGate) => {
		releaseFetch = resolveGate;
	});
	installAgentTraceUpload(sessionManager, {
		authStorage: AuthStorage.inMemory({
			[PRIME_AGENT_TRACES_PROVIDER_ID]: { type: "api_key", key: "trace-key" },
		}),
		settingsManager: SettingsManager.inMemory({ agentTraces: { enabled: true } }),
		baseUrl: "https://api.example.test",
		fetchFn: (async (input: unknown, init?: RequestInit) => {
			calls.push({ url: String(input), body: String(init?.body ?? "") });
			await gate;
			return new Response(JSON.stringify({ bytes_stored: 1 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch,
	});
	return { calls, releaseFetch };
}

function makePersistedRlmDaemonFixture(
	tempDir: string,
	options: {
		childRuntimeStarted?: () => void;
		childRuntimeGate?: Promise<void>;
		childBindingStarted?: () => void;
		childBindingGate?: Promise<void>;
		grandchildRuntimeStarted?: () => void;
		grandchildRuntimeGate?: Promise<void>;
		childDisposeStarted?: () => void;
		childDisposeGate?: Promise<void>;
		childAdmissionStarted?: () => void;
		childAdmissionGate?: Promise<void>;
	} = {},
) {
	const sessionDir = join(tempDir, "sessions");
	const parentManager = SessionManager.create(tempDir, sessionDir);
	parentManager.newSession();
	parentManager.appendSessionInfo("Parent");
	parentManager.appendSessionState({ status: "active" });
	const parentSessionFile = parentManager.getSessionFile();
	const parentArtifactDir = parentManager.getSessionArtifactDir();
	if (!parentSessionFile || !parentArtifactDir) {
		throw new Error("Missing parent session paths");
	}

	const childId = "child-1";
	const childSessionDir = join(parentArtifactDir, "sub-1234abcd");
	const childManager = SessionManager.create(tempDir, childSessionDir);
	childManager.newSession({ parentSession: parentSessionFile });
	childManager.appendSessionInfo("spawn-worker");
	childManager.appendSessionInfo("renamed-worker");
	childManager.appendMessage({ role: "user", content: "complete this task", timestamp: 1 });
	childManager.flushNow();
	const childSessionFile = childManager.getSessionFile();
	const childArtifactDir = childManager.getSessionArtifactDir();
	if (!childSessionFile || !childArtifactDir) {
		throw new Error("Missing child session paths");
	}
	const grandchildId = "grandchild-1";
	mkdirSync(childArtifactDir, { recursive: true });
	const grandchildSessionDir = join(childSessionDir, "sub-deadbeef");
	const grandchildManager = SessionManager.create(tempDir, grandchildSessionDir);
	grandchildManager.newSession({ parentSession: childSessionFile });
	grandchildManager.appendSessionInfo("nested-worker");
	grandchildManager.appendMessage({ role: "user", content: "complete the nested task", timestamp: 2 });
	grandchildManager.flushNow();
	const grandchildSessionFile = grandchildManager.getSessionFile();
	if (!grandchildSessionFile) throw new Error("Missing grandchild session file");
	writeFileSync(
		join(childArtifactDir, "rlm-subagents.jsonl"),
		`${JSON.stringify({
			type: "rlm_subagent",
			childId: grandchildId,
			sessionName: "nested-worker",
			sessionDir: grandchildSessionDir,
			sessionFile: grandchildSessionFile,
			parentSessionId: childManager.getSessionId(),
			parentSessionFile: childSessionFile,
			rlmDepth: 2,
			rlmMaxDepth: 4,
			rlmParentNodeId: grandchildId,
			status: "completed",
			createdAt: 2,
			updatedAt: "2026-01-01T00:00:01.000Z",
		})}
`,
	);
	writeFileSync(
		join(parentArtifactDir, "rlm-subagents.jsonl"),
		`${JSON.stringify({
			type: "rlm_subagent",
			childId,
			sessionName: "spawn-worker",
			sessionDir: childSessionDir,
			sessionFile: childSessionFile,
			parentSessionId: parentManager.getSessionId(),
			parentSessionFile,
			rlmDepth: 1,
			rlmMaxDepth: 4,
			rlmParentNodeId: childId,
			status: "completed",
			createdAt: 1,
			updatedAt: "2026-01-01T00:00:00.000Z",
		})}
`,
	);

	let admissionPending = false;
	const acceptAgentMessagePrompt = vi.fn(
		async (_message: string, promptOptions?: { preflightResult?: (didSucceed: boolean) => void }) => {
			admissionPending = true;
			try {
				if (options.childAdmissionGate) {
					options.childAdmissionStarted?.();
					await options.childAdmissionGate;
				}
				promptOptions?.preflightResult?.(true);
			} finally {
				admissionPending = false;
			}
		},
	);
	const runtimeSessions: Array<ReturnType<typeof makeRuntimeSession>> = [];
	const createRuntime = vi.fn(async (runtimeOptions: Parameters<CreateAgentSessionRuntimeFactory>[0]) => {
		const sessionFile = runtimeOptions.sessionManager.getSessionFile();
		const isChild = sessionFile === childSessionFile;
		const isGrandchild = sessionFile === grandchildSessionFile;
		if (isChild && options.childRuntimeGate) {
			options.childRuntimeStarted?.();
			await options.childRuntimeGate;
		}
		if (isGrandchild && options.grandchildRuntimeGate) {
			options.grandchildRuntimeStarted?.();
			await options.grandchildRuntimeGate;
		}
		const runtimeSession = makeRuntimeSession(runtimeOptions.sessionManager);
		runtimeSessions.push(runtimeSession);
		if (isChild && options.childBindingGate) {
			runtimeSession.bindExtensions = vi.fn(async () => {
				options.childBindingStarted?.();
				await options.childBindingGate;
			});
		}
		if (isChild && options.childDisposeGate) {
			runtimeSession.disposeAsync = vi.fn(async () => {
				options.childDisposeStarted?.();
				await options.childDisposeGate;
			});
		}
		Object.defineProperty(runtimeSession, "hasPendingAdmissionWaiters", {
			get: () => admissionPending,
		});
		Object.assign(runtimeSession, {
			isStreaming: false,
			isCompacting: false,
			isSessionActive: false,
			unfinishedActionCount: 0,
			state: { pendingToolCalls: new Set() },
			hasRunningRlmChildren: () => false,
			getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
			sessionActions: { queuedCount: 0, steering: [], followUps: [] },
			removeQueuedFollowUp: () => false,
			acceptAgentMessagePrompt,
		});
		return {
			session: runtimeSession,
			extensionsResult: { extensions: [], errors: [], runtime: {} } as unknown as Awaited<
				ReturnType<CreateAgentSessionRuntimeFactory>
			>["extensionsResult"],
			services: makeRuntimeServices(runtimeOptions.cwd, runtimeOptions.agentDir),
			diagnostics: [],
			cliApiKeyProvider: "key-provider",
		};
	});
	const daemon = new AgentDaemon(join(tempDir, "daemon.sock"), {
		defaultSessionConfig: { agentDir: tempDir, cwd: tempDir, sessionDir },
		createRuntime,
	});
	return {
		daemon,
		createRuntime,
		runtimeSessions,
		acceptAgentMessagePrompt,
		parentSessionFile,
		parentArtifactDir,
		parentSessionId: parentManager.getSessionId(),
		childId,
		childSessionFile,
		childSessionDir,
		childArtifactDir,
		grandchildId,
		grandchildSessionFile,
	};
}

function makeRuntimeSession(
	sessionManager: Parameters<CreateAgentSessionRuntimeFactory>[0]["sessionManager"],
): Awaited<ReturnType<CreateAgentSessionRuntimeFactory>>["session"] {
	return {
		sessionManager,
		messages: [],
		extensionRunner: {
			hasHandlers: vi.fn(() => false),
			emit: vi.fn(async () => {}),
		},
		sessionFile: sessionManager.getSessionFile(),
		sessionId: sessionManager.getSessionId(),
		rlmDepth: sessionManager.getHeader()?.rlmDepth ?? 0,
		get sessionName() {
			return sessionManager.getSessionName();
		},
		setSubagentRuntimeHost: vi.fn(),
		getRlmChildRunStatus: vi.fn(() => "running"),
		getRlmChildSnapshots: vi.fn(() => []),
		registerRlmChildSession: vi.fn(() => true),
		releaseRlmChildSession: vi.fn(() => vi.fn()),
		subscribe: vi.fn(() => vi.fn()),
		subscribeSessionInputCheckpoint: vi.fn(() => vi.fn()),
		bindExtensions: vi.fn(async () => {}),
		setExecEnvProvider: vi.fn(),
		getAvailableThinkingLevels: vi.fn(() => []),
		scopedModels: [],
		getActiveToolNames: vi.fn(() => []),
		getContextUsage: vi.fn(() => undefined),
		setCurrentRecap: vi.fn(),
		getAutonomousStatus: () => ({ enabled: false }),
		getDeferredQuestionnaires: () => ({
			sessionId: sessionManager.getSessionId(),
			leafId: sessionManager.getLeafId(),
			forms: [],
		}),
		setSessionName: vi.fn((name: string) => sessionManager.appendSessionInfo(name)),
		dispose: vi.fn(),
		disposeAsync: vi.fn(async () => {}),
		abort: vi.fn(async () => {}),
	} as unknown as Awaited<ReturnType<CreateAgentSessionRuntimeFactory>>["session"];
}

describe("daemon replacement resume state", () => {
	function resumeFixture(tempDir: string) {
		const fixture = makePersistedRlmDaemonFixture(tempDir);
		const daemon = fixture.daemon as unknown as {
			agentMessageTransport: "native";
			sessions: Map<string, ActiveSessionState>;
			cronStore: AgentCronJobStore;
			cronScheduler: AgentCronScheduler;
			addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState>;
			createRuntime(command: Extract<DaemonCommand, { type: "create" }>): Promise<ActiveSessionState>;
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			isDiscardableDraft(state: ActiveSessionState): boolean;
			registerCronStoreForState(state: ActiveSessionState): Promise<void>;
			closeSession(state: ActiveSessionState, reason: "shutdown" | "killed"): Promise<void>;
		};
		daemon.agentMessageTransport = "native";
		const switchTo = (state: ActiveSessionState, sessionPath = fixture.parentSessionFile) =>
			daemon.handleCommand(makeClient("window", state.activeSessionId), {
				type: "switch_session",
				activeSessionId: state.activeSessionId,
				sessionPath,
			});
		const archiveParent = () =>
			appendSessionStateToExistingFile(fixture.parentSessionFile, { status: "archived" }, tempDir);
		const close = async () => {
			daemon.cronScheduler.stop();
			try {
				await Promise.all([...daemon.sessions.values()].map((state) => daemon.closeSession(state, "shutdown")));
				await waitForCronJobsStateLocks();
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		};
		return { ...fixture, daemon, switchTo, archiveParent, close };
	}

	it("peterkc/prime-agent#911 marks an archived root active before registering jobs on resume", async () => {
		const f = resumeFixture(mkdtempSync(join(tmpdir(), "prime-daemon-resume-")));
		try {
			f.archiveParent();
			expect(await readSessionInfo(f.parentSessionFile)).toMatchObject({ state: { status: "archived" } });
			const state = await f.daemon.createRuntime({ type: "create" });
			let stateAtRegistration: SessionInfo["state"];
			const registerStore = f.daemon.registerCronStoreForState.bind(f.daemon);
			const register = vi.spyOn(f.daemon, "registerCronStoreForState").mockImplementationOnce(async (state) => {
				stateAtRegistration = (await readSessionInfo(f.parentSessionFile))?.state;
				await registerStore(state);
			});
			try {
				await expect(f.switchTo(state)).resolves.toMatchObject({
					success: true,
					data: { sessionFile: f.parentSessionFile },
				});
				const expected = { status: "active" };
				expect(await readSessionInfo(f.parentSessionFile)).toMatchObject({ state: expected });
				expect(stateAtRegistration).toEqual(expected);
			} finally {
				register.mockRestore();
			}
		} finally {
			await f.close();
		}
	});

	// test-policy: allow conditional-or-disabled-test -- File modes do not refuse writes by root.
	it.skipIf(process.getuid?.() === 0).each(["resume", "open"] as const)(
		"peterkc/prime-agent#911 keeps every saved row and the old turns when the active mark is refused on %s",
		async (action) => {
			const f = resumeFixture(mkdtempSync(join(tmpdir(), "prime-daemon-resume-readonly-")));
			const file = f.parentSessionFile;
			try {
				const saved = SessionManager.open(file);
				saved.appendMessage(userMsg("old question"));
				saved.appendMessage(fauxAssistantMessage("old answer"));
				f.archiveParent();
				const other = action === "resume" ? await f.daemon.createRuntime({ type: "create" }) : undefined;
				const create = f.createRuntime.getMockImplementation()!;
				const observePersistence = (manager: SessionManager) => vi.spyOn(manager, "_persist");
				let persistence: ReturnType<typeof observePersistence> | undefined;
				const fileMode = statSync(file).mode & 0o777;
				let before: { text: string; inode: number } | undefined;
				let loadedIds: string[] = [];
				f.createRuntime.mockImplementationOnce(async (options) => {
					persistence = observePersistence(options.sessionManager);
					loadedIds = options.sessionManager.getEntries().map((entry) => entry.id);
					// Another writer saves a row that this manager has not loaded.
					SessionManager.open(file).appendSessionInfo("saved elsewhere");
					before = { text: readFileSync(file, "utf8"), inode: statSync(file).ino };
					chmodSync(file, 0o400);
					return create(options);
				});
				let state = other;
				try {
					if (other) {
						await expect(f.switchTo(other)).resolves.toMatchObject({
							success: true,
							data: { sessionFile: file },
						});
					} else state = await f.daemon.createRuntime({ type: "create", sessionPath: file });
					expect(persistence?.mock.results).toContainEqual({
						type: "throw",
						value: expect.objectContaining({ code: "EACCES" }),
					});
					expect({ text: readFileSync(file, "utf8"), inode: statSync(file).ino }).toEqual(before);
				} finally {
					chmodSync(file, fileMode);
					persistence?.mockRestore();
				}
				const resumed = state!.runtime.session.sessionManager;
				// The refused row is gone from memory too, so /tree cannot offer it.
				expect(resumed.getEntries().map((entry) => entry.id)).toEqual(loadedIds);
				expect(resumed.getSessionState()).toEqual({ status: "archived" });
				resumed.appendMessage(userMsg("new question"));
				resumed.appendMessage(fauxAssistantMessage("new answer"));
				expect(readFileSync(file, "utf8").startsWith(before!.text)).toBe(true);
				expect(before!.text).toContain("saved elsewhere");
				expect(await readSessionInfo(file)).toMatchObject({ state: { status: "archived" } });
				expect(SessionManager.open(file).buildSessionContext().messages.map(getMessageText)).toEqual([
					"old question",
					"old answer",
					"new question",
					"new answer",
				]);
			} finally {
				await f.close();
			}
		},
	);

	it("peterkc/prime-agent#911 keeps the leaf and transcript when reopening an already active file", async () => {
		const f = resumeFixture(mkdtempSync(join(tmpdir(), "prime-daemon-resume-active-")));
		try {
			const file = f.parentSessionFile;
			const saved = SessionManager.open(file);
			saved.appendMessage(userMsg("keep this leaf"));
			const leaf = saved.appendMessage(fauxAssistantMessage("keep this answer"));
			const before = readFileSync(file, "utf8");
			const state = await f.daemon.createRuntime({ type: "create" });
			await expect(f.switchTo(state)).resolves.toMatchObject({ success: true, data: { sessionFile: file } });
			expect(state.runtime.session.sessionManager.getLeafId()).toBe(leaf);
			expect(readFileSync(file, "utf8")).toBe(before);
		} finally {
			await f.close();
		}
	});

	it("peterkc/prime-agent#911 runs a retained unloaded child's heartbeat that becomes due after resume", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "prime-daemon-resume-heartbeat-"));
		const f = resumeFixture(cwd);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const job = await f.daemon.cronStore.createRlmHeartbeat({
				activeSessionId: "closed-child",
				sessionId: SessionManager.open(f.childSessionFile).getSessionId(),
				sessionFile: f.childSessionFile,
				cwd,
				runtimeKind: "subagent",
				scheduleText: "every 1m",
				prompt: "kept heartbeat",
			});
			f.archiveParent();
			const state = await f.daemon.createRuntime({ type: "create" });
			await expect(f.switchTo(state)).resolves.toMatchObject({ success: true });
			expect([...f.daemon.sessions.values()]).toEqual([state]);
			const promptHeartbeat = vi.fn(async () => {});
			const createRuntime = f.createRuntime.getMockImplementation()!;
			f.createRuntime.mockImplementation(async (options) => {
				const runtime = await createRuntime(options);
				if (options.sessionManager.getSessionFile() === f.childSessionFile) {
					Object.assign(runtime.session, { promptHeartbeat });
				}
				return runtime;
			});
			vi.setSystemTime(new Date(job.nextRunAt!));
			await f.daemon.cronScheduler.runDue();
			expect(f.daemon.cronStore.list()).toMatchObject([{ id: job.id, status: "active", runCount: 1 }]);
			expect(promptHeartbeat).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
			await f.close();
		}
	});

	it.each(["root job", "child job", "stopped again"] as const)(
		"peterkc/prime-agent#911 wakes a resumed root after idle eviction unless stopped again: %s",
		async (scenario) => {
			const cwd = mkdtempSync(join(tmpdir(), "prime-daemon-resume-eviction-"));
			const f = resumeFixture(cwd);
			const sessions = join(cwd, "sessions");
			const supervisor = new DaemonSupervisor(join(cwd, "supervisor.sock"), {
				defaultSessionConfig: { agentDir: cwd, cwd, sessionDir: sessions },
				descriptorDir: join(cwd, "workers"),
			}) as unknown as {
				workers: Map<string, object>;
				stopWorker(worker: object, remove: boolean): Promise<void>;
				createOrReuseWorker: ReturnType<typeof vi.fn>;
				runIdleEvictionSweep(now: number): Promise<void>;
				wakeDueScheduledSessions(now: number): Promise<void>;
				scheduledWakeRecompute?: Promise<void>;
				clearScheduledWakeTimer(): void;
			};
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const sessionFile = scenario === "root job" ? f.parentSessionFile : f.childSessionFile;
				const sessionId = SessionManager.open(sessionFile).getSessionId();
				const store = AgentCronJobStore.forSessionArtifacts();
				store.registerSessionArtifact(sessionId, getSessionArtifactPathForFile(sessionFile, sessionId));
				const now = Date.now();
				await store.createHeartbeat({
					activeSessionId: "saved-heartbeat",
					sessionId,
					sessionFile,
					cwd,
					scheduleText: "every 1m",
					prompt: "kept job",
					now: new Date(now - 120_000),
				});
				f.archiveParent();
				const state = await f.daemon.createRuntime({ type: "create" });
				await expect(f.switchTo(state)).resolves.toMatchObject({ success: true });
				supervisor.createOrReuseWorker = vi.fn();
				if (scenario === "stopped again") {
					await f.daemon.closeSession(state, "killed");
					expect(await readSessionInfo(f.parentSessionFile)).toMatchObject({ state: { status: "archived" } });
				} else {
					const summary: SessionSummary = {
						id: state.activeSessionId,
						activeSessionId: state.activeSessionId,
						sessionId: f.parentSessionId,
						sessionFile: f.parentSessionFile,
						cwd,
						lifecycle: "live",
						activity: "idle",
						isSessionActive: false,
						isStreaming: false,
						isCompacting: false,
						attachedClients: 0,
						messageCount: 1,
						lastActivityAt: new Date(now - 24 * 60 * 60_000).toISOString(),
						hasRegisteredHeartbeat: scenario === "root job",
						sessionActions: { queuedCount: 0, steering: [], followUps: [] },
					};
					const worker = {
						descriptor: {
							workerId: "resumed",
							lifecycle: "ready",
							rootActiveSessionId: state.activeSessionId,
							rootSessionId: f.parentSessionId,
							sessionFile: f.parentSessionFile,
							pid: 2_147_483_647,
							createCommand: { type: "create" },
						},
						descriptorPath: join(cwd, "resumed-worker.json"),
						client: {
							request: vi.fn(async () => ({ success: true, data: { sessions: [summary] } })),
						},
						summaries: new Map([[state.activeSessionId, summary]]),
						intentionalStop: false,
					};
					supervisor.workers.set("resumed", worker);
					const stop = vi.spyOn(supervisor, "stopWorker").mockImplementation(async () => {
						await f.daemon.closeSession(state, "shutdown");
						supervisor.workers.delete("resumed");
					});
					await supervisor.runIdleEvictionSweep(now);
					expect(stop).toHaveBeenCalledExactlyOnceWith(worker, true);
				}
				await supervisor.wakeDueScheduledSessions(now);
				if (scenario === "stopped again") expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
				else
					expect(supervisor.createOrReuseWorker).toHaveBeenCalledExactlyOnceWith("scheduled-wake", {
						type: "create",
						sessionPath: canonicalSessionPath(f.parentSessionFile),
					});
			} finally {
				await supervisor.scheduledWakeRecompute;
				supervisor.clearScheduledWakeTimer();
				vi.useRealTimers();
				await f.close();
			}
		},
	);

	it("peterkc/prime-agent#911 leaves consecutive native new-session drafts unsaved", async () => {
		const f = resumeFixture(mkdtempSync(join(tmpdir(), "prime-daemon-resume-empty-")));
		try {
			const state = await f.daemon.createRuntime({ type: "create", sessionPath: f.parentSessionFile });
			const newSession = () =>
				f.daemon.handleCommand(makeClient("window", state.activeSessionId), {
					type: "new_session",
					activeSessionId: state.activeSessionId,
				});
			await expect(newSession()).resolves.toMatchObject({ success: true });
			const first = state.runtime.session.sessionFile!;
			await expect(newSession()).resolves.toMatchObject({ success: true });
			const second = state.runtime.session.sessionFile!;
			expect(new Set([first, second, f.parentSessionFile]).size).toBe(3);
			expect(existsSync(first)).toBe(false);
			expect(existsSync(second)).toBe(false);
		} finally {
			await f.close();
		}
	});

	it("peterkc/prime-agent#911 still creates and discards the active draft of a new window", async () => {
		const f = resumeFixture(mkdtempSync(join(tmpdir(), "prime-daemon-new-window-draft-")));
		try {
			const state = await f.daemon.createRuntime({ type: "create" });
			const session = state.runtime.session;
			const file = session.sessionFile!;
			const rows = readFileSync(file, "utf8")
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(rows).toMatchObject([
				{ type: "session", id: session.sessionId },
				{ type: "session_state", parentId: null, state: { status: "active" } },
			]);
			expect(f.daemon.isDiscardableDraft(state)).toBe(true);
			await f.daemon.closeSession(state, "killed");
			expect(existsSync(file)).toBe(false);
		} finally {
			await f.close();
		}
	});

	it.each(["replacement closed", "replacement closing", "new window closed"] as const)(
		"peterkc/prime-agent#911 keeps the archive when delayed activation finishes after stop: %s",
		async (scenario) => {
			const f = resumeFixture(mkdtempSync(join(tmpdir(), "prime-daemon-resume-race-")));
			const binding = createDeferred();
			const releaseBinding = createDeferred();
			const disposing = createDeferred();
			const releaseDisposal = createDeferred();
			const pending: Promise<unknown>[] = [];
			try {
				f.archiveParent();
				const state =
					scenario === "new window closed" ? undefined : await f.daemon.createRuntime({ type: "create" });
				if (state) {
					const create = f.createRuntime.getMockImplementation()!;
					f.createRuntime.mockImplementationOnce(async (options) => {
						const result = await create(options);
						vi.spyOn(result.session, "bindExtensions").mockImplementationOnce(async () => {
							binding.resolve();
							await releaseBinding.promise;
						});
						if (scenario === "replacement closing") {
							vi.spyOn(result.session, "disposeAsync").mockImplementationOnce(async () => {
								disposing.resolve();
								await releaseDisposal.promise;
							});
						}
						return result;
					});
				} else {
					const register = f.daemon.registerCronStoreForState.bind(f.daemon);
					vi.spyOn(f.daemon, "registerCronStoreForState").mockImplementationOnce(async (state) => {
						binding.resolve();
						await releaseBinding.promise;
						await register(state);
					});
				}
				const opening = state
					? f.switchTo(state)
					: f.daemon.createRuntime({ type: "create", sessionPath: f.parentSessionFile });
				pending.push(opening);
				expect(await Promise.race([binding.promise.then(() => true), opening.then(() => false)])).toBe(true);
				const resident = state ?? [...f.daemon.sessions.values()][0]!;
				const before = readFileSync(f.parentSessionFile, "utf8");
				const closing = f.daemon.closeSession(resident, "killed");
				pending.push(closing);
				if (scenario === "replacement closing") {
					expect(await Promise.race([disposing.promise.then(() => true), closing.then(() => false)])).toBe(true);
				} else {
					await closing;
				}
				const archived = readFileSync(f.parentSessionFile, "utf8");
				expect(archived.startsWith(before)).toBe(true);
				expect(JSON.parse(archived.slice(before.length))).toMatchObject({
					type: "session_state",
					state: { status: "archived" },
				});
				releaseBinding.resolve();
				await opening;
				expect(readFileSync(f.parentSessionFile, "utf8")).toBe(archived);
				releaseDisposal.resolve();
				await closing;
			} finally {
				releaseBinding.resolve();
				releaseDisposal.resolve();
				await Promise.allSettled(pending);
				await f.close();
			}
		},
	);

	it("peterkc/prime-agent#911 does not write a resume entry for a subagent replacement", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "prime-daemon-resume-child-"));
		const f = resumeFixture(cwd);
		try {
			const runtime = new AgentSessionRuntime(
				makeRuntimeSession(SessionManager.open(f.childSessionFile)),
				makeRuntimeServices(cwd, cwd),
				f.createRuntime,
				[],
				undefined,
				undefined,
				{ kind: "subagent", createdAt: 1, rlmChildId: f.childId },
			);
			const state = await f.daemon.addRuntime(runtime);
			appendSessionStateToExistingFile(f.grandchildSessionFile, { status: "archived" }, cwd);
			const before = readFileSync(f.grandchildSessionFile, "utf8");
			await expect(f.switchTo(state, f.grandchildSessionFile)).resolves.toMatchObject({ success: true });
			expect(state.runtime.session.sessionFile).toBe(f.grandchildSessionFile);
			expect(readFileSync(f.grandchildSessionFile, "utf8")).toBe(before);
		} finally {
			await f.close();
		}
	});
});

describe("pi-hpdal worker restart readiness", () => {
	function fixture() {
		const root = mkdtempSync(join(tmpdir(), "prime-worker-readiness-"));
		const daemon = new AgentDaemon(join(root, "worker.sock"), {
			defaultSessionConfig: { agentDir: root, cwd: root },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
		const worker = daemon as unknown as {
			sessions: Map<string, ActiveSessionState>;
			promptAdmissions: Map<
				string,
				{ activeSessionId: string; admissionId: string; status: "waiting" | "owned" | "cancelled" }
			>;
			bindingSessions: Set<string>;
			closingSessions: Map<string, unknown>;
			openingSessions: Map<string, Promise<ActiveSessionState>>;
			reservingSessionOpens: Map<string, Promise<void>>;
			sampleRestartReadiness(dueBefore: number, includeBlockers?: boolean): unknown;
			runCronJob(job: AgentCronJob): Promise<"skipped" | undefined>;
			cronStore: AgentCronJobStore;
			handleWorkerCommand(client: DaemonSocketClient, command: DaemonWorkerCommand): Promise<void>;
			write(client: DaemonSocketClient, outbound: DaemonOutbound): void;
			cronScheduler: AgentCronScheduler;
			autoReloadScheduler: { start(): void; stop(): Promise<void> };
			updateRestart?: unknown;
		};
		const state = makeState("active-1");
		const manager = SessionManager.inMemory(root);
		const session = Object.assign(makeRuntimeSession(manager), {
			isStreaming: false,
			isCompacting: false,
			isBashRunning: false,
			isSessionActive: false,
			unfinishedActionCount: 0,
			state: { pendingToolCalls: new Set<string>() },
			hasRunningRlmChildren: () => false,
			getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
		});
		Object.assign(state.runtime, { session, diagnostics: [] });
		worker.sessions.set(state.activeSessionId, state);
		return { root, state, session, worker, sample: () => worker.sampleRestartReadiness(Date.now()) };
	}

	it.each([
		["idle", {}, []],
		["idle with next-turn context", { hasRecoveredNextTurnContext: true }, []],
		[
			"streaming/tools/bash/unfinished actions",
			{
				isStreaming: true,
				isBashRunning: true,
				unfinishedActionCount: 2,
				state: { pendingToolCalls: new Set(["a-tool"]) },
			},
			["streaming", "running tools", "bash", "unfinished actions (2)"],
		],
		["compaction", { isCompacting: true }, ["compaction"]],
		["other active work", { isSessionActive: true }, ["other active work"]],
		["pending admission waiters", { hasPendingAdmissionWaiters: true }, ["pending input admission"]],
	] as const)("pi-hpdal reports %s from the worker, not the published roster", (_case, activity, reasons) => {
		const { root, session, sample } = fixture();
		try {
			Object.assign(session, activity);
			expect(sample()).toEqual([
				{
					sessionId: session.sessionId,
					activeSessionId: "active-1",
					busyReasons: reasons,
					waitingOnUser: [],
					children: [],
					dueJobs: [],
				},
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["waiting", ["pending input admission"]],
		["owned", ["pending input admission"]],
		["cancelled", []],
	] as const)("pi-hpdal checks a %s prompt admission before it reaches the action store", (status, busyReasons) => {
		const { root, state, worker, sample } = fixture();
		try {
			worker.promptAdmissions.set("admission-1", {
				activeSessionId: state.activeSessionId,
				admissionId: "admission-1",
				status,
			});
			expect(sample()).toMatchObject([{ busyReasons }]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["binding", "binding session"],
		["closing", "closing session"],
		["opening", "session open in progress"],
		["reserving", "session open in progress"],
	] as const)("pi-hpdal reports %s a session as busy", (phase, reason) => {
		const { root, state, worker, sample } = fixture();
		try {
			if (phase === "binding") worker.bindingSessions.add(state.activeSessionId);
			if (phase === "closing") worker.closingSessions.set(state.activeSessionId, {});
			if (phase === "opening") worker.openingSessions.set("pending", Promise.resolve(state));
			if (phase === "reserving") worker.reservingSessionOpens.set("pending", Promise.resolve());
			expect(sample()).toMatchObject([{ busyReasons: [reason] }]);
			if (phase === "opening" || phase === "reserving") {
				worker.sessions.clear();
				expect(sample).toThrow("Session open in progress");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(["open", "not open yet"] as const)(
		"#684 reports a claimed scheduled job as busy while its session is %s",
		async (condition) => {
			const { root, state, session, worker, sample } = fixture();
			const running = createDeferred();
			const started = createDeferred();
			vi.spyOn(worker, "runCronJob").mockImplementation(async () => {
				started.resolve();
				await running.promise;
				return undefined;
			});
			try {
				const sessionId = condition === "open" ? session.sessionId : "stored-later";
				await worker.cronStore.create({
					activeSessionId: condition === "open" ? state.activeSessionId : "opened-later",
					sessionId,
					sessionFile: join(root, "session.jsonl"),
					cwd: root,
					scheduleText: "in 1m",
					prompt: "private prompt",
				});
				const run = worker.cronScheduler.runDue(new Date(Date.now() + 120_000));
				await started.promise;
				const during = sample();
				running.resolve();
				await run;
				expect(during).toContainEqual(
					expect.objectContaining({ sessionId, busyReasons: ["scheduled job in progress"], dueJobs: [] }),
				);
				expect(JSON.stringify(during)).not.toContain("private prompt");
				expect(sample()).toMatchObject([{ sessionId: session.sessionId, busyReasons: [], dueJobs: [] }]);
			} finally {
				running.resolve();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	// The other store stands for an earlier process that left its claim, or for another worker that runs the job now.
	it("#684 does not report a claim of another process on the same jobs file", async () => {
		const { root, session, worker, sample } = fixture();
		try {
			const { filePath } = worker.cronStore as unknown as { filePath: string };
			const other = new AgentCronJobStore(filePath);
			await other.create({
				activeSessionId: "private",
				sessionId: "private-session",
				sessionFile: join(root, "private.jsonl"),
				cwd: root,
				scheduleText: "in 1m",
				prompt: "private prompt",
			});
			expect(await other.claimDue(new Date(Date.now() + 120_000))).toHaveLength(1);

			expect(worker.cronStore.list()).toMatchObject([{ sessionId: "private-session" }]);
			expect(sample()).toMatchObject([{ sessionId: session.sessionId, busyReasons: [], dueJobs: [] }]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("pi-hpdal preserves busy facts but reports failure to read worker schedules", () => {
		const { root, worker, session, sample } = fixture();
		try {
			Object.assign(session, { isStreaming: true });
			writeFileSync(getCronJobsPath(root), "{invalid JSON");
			expect(sample()).toMatchObject([{ busyReasons: ["streaming"], unknown: "worker schedules unavailable" }]);
			worker.sessions.clear();
			expect(sample).toThrow("Worker schedules unavailable");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(["unchanged", "different dialog", "new during checkpoint", "force"] as const)(
		"pi-hpdal checks %s dialog at the worker prepare checkpoint",
		async (condition) => {
			const { root, state, session, worker } = fixture();
			const write = vi.spyOn(worker, "write").mockImplementation(() => {});
			const resume = vi.fn();
			const restartScheduler = vi.spyOn(worker.cronScheduler, "start").mockImplementation(() => {});
			vi.spyOn(worker.autoReloadScheduler, "start").mockImplementation(() => {});
			const client = makeClient("supervisor", state.activeSessionId);
			const request = { method: "questionnaire", resolve: vi.fn() };
			try {
				if (condition !== "new during checkpoint") state.extensionUiRequests.set("confirmed-dialog", request);
				const rows = worker.sampleRestartReadiness(Date.now(), true) as [{ dialogBlockerIds: string[] }];
				const confirmed = rows[0].dialogBlockerIds;
				if (condition === "different dialog") {
					state.extensionUiRequests.delete("confirmed-dialog");
					state.extensionUiRequests.set("new-dialog", request);
				}
				Object.assign(session, {
					acquireQueuedWorkPause: () => ({ release: resume }),
					waitForSessionInputCheckpoint: async () => {
						if (condition === "new during checkpoint") state.extensionUiRequests.set("new-dialog", request);
					},
					getSessionActionRecoverySnapshot: () => ({ actions: [] }),
					getNextTurnRecoverySnapshot: () => ({ ordinary: [], recovered: [] }),
				});
				await worker.handleWorkerCommand(client, {
					type: "worker_prepare_update",
					...(condition === "force" ? {} : { restartPolicy: { horizonMinutes: 15, confirmed } }),
				});
				const refused = condition === "different dialog" || condition === "new during checkpoint";
				expect(write).toHaveBeenLastCalledWith(
					client,
					expect.objectContaining(
						refused
							? {
									success: false,
									errorInfo: { code: "restart_policy_refused" },
									error: expect.stringContaining("waiting on user (questionnaire)"),
								}
							: {
									success: true,
									data: expect.objectContaining({ discardedActiveSessionIds: [state.activeSessionId] }),
								},
					),
				);
				expect(worker.sessions.get(state.activeSessionId)).toBe(state);
				if (refused) {
					expect(worker.updateRestart).toBeUndefined();
					expect(resume).toHaveBeenCalledOnce();
					expect(restartScheduler).toHaveBeenCalledOnce();
				}
			} finally {
				if (worker.updateRestart) await worker.handleWorkerCommand(client, { type: "worker_cancel_update" });
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("pi-hpdal reports only pending dialog methods alongside busy work", () => {
		const { root, state, session, sample } = fixture();
		try {
			Object.assign(session, { isStreaming: true });
			for (const method of ["questionnaire", "select", "confirm", "notify"]) {
				const request = {
					method,
					resolve: vi.fn(),
					title: "private title",
					body: "private body",
					answers: "private answer",
				};
				state.extensionUiRequests.set(method, request);
			}
			const report = sample();
			expect(report).toMatchObject([
				{ busyReasons: ["streaming"], waitingOnUser: ["questionnaire", "select", "confirm"] },
			]);
			expect(JSON.stringify(report)).not.toMatch(/private (title|body|answer)/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("pi-hpdal drops a settled dialog on the next check", () => {
		const { root, state, sample } = fixture();
		try {
			state.extensionUiRequests.set("open", { method: "questionnaire", resolve: vi.fn() });
			expect(sample()).toMatchObject([{ waitingOnUser: ["questionnaire"] }]);
			state.extensionUiRequests.delete("open");
			expect(sample()).toMatchObject([{ waitingOnUser: [] }]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("pi-hpdal lists running and queued children under their idle parent", () => {
		const { root, session, sample } = fixture();
		try {
			Object.assign(session, { hasRunningRlmChildren: () => true });
			vi.mocked(session.getRlmChildSnapshots).mockReturnValue([
				{ id: "in-progress", status: "running", label: "private", sessionDir: root },
				{ id: "waiting", status: "queued", label: "private", sessionDir: root },
			]);
			expect(sample()).toMatchObject([
				{
					busyReasons: ["child work"],
					children: [
						{ id: "in-progress", status: "running" },
						{ id: "waiting", status: "queued" },
					],
				},
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("mesh peer discovery", () => {
	function fixture(transport: "cotal" | "native" = "cotal") {
		const root = mkdtempSync(join(tmpdir(), "pa-mesh-list-"));
		const directory = join(root, "mesh", "directory");
		const daemon = new AgentDaemon(join(root, "worker.sock"), {
			defaultSessionConfig: { agentDir: root, cwd: root, sessionDir: join(root, "sessions") },
			createRuntime: vi.fn(),
		});
		const worker = daemon as unknown as {
			agentMessageTransport: typeof transport;
			sessions: Map<string, ActiveSessionState>;
			createAgentMessageController(getState: () => ActiveSessionState): AgentSessionMessageController;
			createAgentObserveController(getState: () => ActiveSessionState): AgentObserveController;
			createAgentFamilyCatalog(state: ActiveSessionState): Promise<AgentFamilyCatalogEntry[]>;
		};
		worker.agentMessageTransport = transport;
		const { state } = makeAgentFamilyState("self", "Self");
		Object.assign(state.runtime, { services: makeRuntimeServices(root, root) });
		worker.sessions.set(state.activeSessionId, state);
		const controller = worker.createAgentMessageController(() => state);
		const handlers = createAgentMessageHostHandlers({ ...controller, family: async () => controller.family!() });
		function writePeer(sessionId: string, name: string, homeSocket = "external:agy") {
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				join(directory, `${sessionId}.json`),
				JSON.stringify({ sessionId, name, homeSocket, principal: "test.actor" }),
			);
		}
		return {
			root,
			directory,
			writePeer,
			list: () => handlers["agent_message.list_mesh_peers"]!({}),
			observe: () =>
				createAgentObserveHostHandlers(worker.createAgentObserveController(() => state))["agent_observe.list"](),
			catalog: () => worker.createAgentFamilyCatalog(state),
			cleanup: () => rmSync(root, { recursive: true, force: true }),
		};
	}

	it("pi-jf2ao excludes the current persisted session, not the active ID", async () => {
		const h = fixture();
		try {
			h.writePeer("session-self", "Self");
			h.writePeer("self", "Another peer");
			await expect(h.list()).resolves.toEqual({
				peers: [{ sessionId: "self", sessionName: "Another peer", homeSocket: "external:agy" }],
			});
		} finally {
			h.cleanup();
		}
	});

	it("pi-jf2ao lists and resolves linked rows but skips malformed and mismatched rows", async () => {
		const h = fixture();
		try {
			h.writePeer("valid", "Valid");
			writeFileSync(join(h.directory, "valid.back"), "not a peer row");
			writeFileSync(join(h.directory, "broken.json"), "invalid JSON");
			writeFileSync(
				join(h.directory, "mismatch.json"),
				JSON.stringify({
					sessionId: "different",
					name: "Mismatch",
					homeSocket: "external:agy",
					principal: "test.actor",
				}),
			);
			const outside = join(h.root, "outside.json");
			writeFileSync(
				outside,
				JSON.stringify({
					sessionId: "linked",
					name: "Linked",
					homeSocket: "external:agy",
					principal: "test.actor",
				}),
			);
			symlinkSync(outside, join(h.directory, "linked.json"));
			mkdirSync(join(h.directory, "unreadable.json"));
			await expect(h.list()).resolves.toEqual({
				peers: [
					{ sessionId: "linked", sessionName: "Linked", homeSocket: "external:agy" },
					{ sessionId: "valid", sessionName: "Valid", homeSocket: "external:agy" },
				],
			});
			const invalid: string[] = [];
			await expect(
				resolveDirectoryAddress(join(h.root, "mesh"), "prime", "LINKED", (file) => invalid.push(file)),
			).resolves.toMatchObject({
				ok: true,
				entry: { sessionId: "linked", name: "Linked", homeSocket: "external:agy" },
			});
			expect(invalid).toEqual(["broken.json", "mismatch.json", "unreadable.json"]);
		} finally {
			h.cleanup();
		}
	});

	it.each([
		["cotal", false, undefined],
		["cotal", true, "ENOTDIR"],
		["native", true, 'requires agentMessageTransport "cotal"'],
	] as const)("pi-jf2ao handles %s (non-directory: %s)", async (transport, blocked, failure) => {
		const h = fixture(transport);
		try {
			if (blocked) {
				mkdirSync(join(h.root, "mesh"));
				writeFileSync(h.directory, "not a directory");
			}
			if (failure) await expect(h.list()).rejects.toThrow(failure);
			else await expect(h.list()).resolves.toEqual({ peers: [] });
		} finally {
			h.cleanup();
		}
	});

	it("pi-jf2ao lists the same directory records that send-by-name resolves", async () => {
		const h = fixture();
		try {
			h.writePeer("b", "Same");
			h.writePeer("a", "same", "worker.sock");
			const resolve = (name: string) => resolveDirectoryAddress(join(h.root, "mesh"), "prime", name, () => {});
			await expect(h.list()).resolves.toEqual({
				peers: [
					{ sessionId: "a", sessionName: "same", homeSocket: "worker.sock" },
					{ sessionId: "b", sessionName: "Same", homeSocket: "external:agy" },
				],
			});
			writeFileSync(join(h.directory, "malformed.json"), "invalid JSON");
			await expect(resolve("Malformed")).resolves.toMatchObject({ ok: false, reason: "unknown" });
			await expect(resolve("Same")).resolves.toMatchObject({ ok: false, reason: "ambiguous" });
			h.writePeer("b", "Renamed", "moved.sock");
			await expect(h.list()).resolves.toEqual({
				peers: [
					{ sessionId: "a", sessionName: "same", homeSocket: "worker.sock" },
					{ sessionId: "b", sessionName: "Renamed", homeSocket: "moved.sock" },
				],
			});
			await expect(resolve("RENAMED")).resolves.toMatchObject({
				ok: true,
				entry: { sessionId: "b", name: "Renamed", homeSocket: "moved.sock" },
			});
			await expect(resolve("SAME")).resolves.toMatchObject({
				ok: true,
				entry: { sessionId: "a", name: "same", homeSocket: "worker.sock" },
			});
		} finally {
			h.cleanup();
		}
	});

	it("pi-jf2ao leaves the observe roster and family catalog unchanged", async () => {
		const h = fixture();
		try {
			const observed = await h.observe();
			const catalog = await h.catalog();
			expect(observed).toMatchObject({ current: { sessionId: "session-self" }, agents: [] });
			expect(catalog.map(({ id }) => id)).toEqual(["session-self"]);
			h.writePeer("outside", "Not family");
			await expect(h.catalog()).resolves.toStrictEqual(catalog);
			await expect(h.observe()).resolves.toStrictEqual(observed);
		} finally {
			h.cleanup();
		}
	});
});

function makeAgentFamilyState(
	activeSessionId: string,
	sessionName: string,
	parent?: ActiveSessionState,
): { state: ActiveSessionState; acceptAgentMessagePrompt: ReturnType<typeof vi.fn> } {
	const state = makeState(activeSessionId, parent?.activeSessionId);
	const acceptAgentMessagePrompt = vi.fn(
		(_message: string, options?: { preflightResult?: (didSucceed: boolean) => void }) => {
			options?.preflightResult?.(true);
			return Promise.resolve();
		},
	);
	const parentSessionId = parent?.runtime.session.sessionId;
	state.runtime = {
		...state.runtime,
		cwd: "/tmp",
		diagnostics: [],
		metadata: {
			kind: parent ? "subagent" : "top-level",
			createdAt: 1,
			...(parent ? { parentActiveSessionId: parent.activeSessionId, parentSessionId } : {}),
		},
		session: {
			sessionId: `session-${activeSessionId}`,
			sessionName,
			runtimeKind: parent ? "subagent" : "top-level",
			rlmDepth: parent ? (parent.runtime.session.rlmDepth ?? 0) + 1 : 0,
			isStreaming: false,
			isCompacting: false,
			isBashRunning: false,
			isRetrying: false,
			isSessionActive: false,
			hasAcceptedPromptInFlight: false,
			unfinishedActionCount: 0,
			messages: [],
			state: { pendingToolCalls: new Set(), streamingMessage: undefined },
			sessionManager: {
				isPersisted: () => true,
				getEntries: () => [],
				getCwd: () => "/tmp",
				getHeader: () => ({ created: new Date(0).toISOString() }),
			},
			hasRunningRlmChildren: () => false,
			getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
			acceptAgentMessagePrompt,
		},
	} as never;
	return { state, acceptAgentMessagePrompt };
}

function makeState(activeSessionId: string, parentActiveSessionId?: string): ActiveSessionState {
	return {
		activeSessionId,
		extensionUiRequests: new Map(),
		clients: new Set(),
		pendingAttaches: 0,
		lastEventSequence: 0,
		runtime: {
			metadata: {
				kind: "subagent",
				createdAt: 1,
				parentActiveSessionId,
			},
		},
	} as unknown as ActiveSessionState;
}

function makeClient(id: string, activeSessionId: string, supportsExtensionUi = false): DaemonSocketClient {
	return {
		id,
		socket: { destroyed: false } as Socket,
		attachedActiveSessionIds: new Set([activeSessionId]),
		detachInput: vi.fn(),
		supportsExtensionUi,
		capabilities: new Set(supportsExtensionUi ? ["extension_ui"] : []),
	};
}

/**
 * Snapshot transfer coverage folded in from the ENG-4677 / ENG-4602 / ENG-4601 regression files:
 * catch-up drain gating and coalescing, snapshot generation replacement, and scoped snapshot
 * failures that must never drop a sibling session or its stream.
 */
describe("daemon snapshot transfers", () => {
	const snapshotSessionId = "active-snapshot";
	const siblingSessionId = "active-snapshot-sibling";
	const snapshotRoots: string[] = [];

	interface SnapshotWorkerHarness {
		descriptor: { workerId: string; rootActiveSessionId: string; lifecycle: "ready"; pid: number };
		client?: {
			close: ReturnType<typeof vi.fn>;
			request: ReturnType<typeof vi.fn>;
			supportsServerCapability: () => boolean;
		};
		summaries: Map<string, SessionSummary>;
		snapshotCache: Map<string, DaemonAttachResult>;
		transcriptCaches: Map<string, SnapshotTranscriptCache>;
		snapshotGenerations: Map<string, Map<string, unknown>>;
		snapshotLoads: Map<string, Promise<DaemonAttachResult>>;
		intentionalStop: boolean;
		stopRevision: number;
	}

	type CatchupDrain = (client: DaemonSocketClient) => Promise<void>;

	afterEach(() => {
		for (const root of snapshotRoots.splice(0)) {
			rmSync(root, { recursive: true, force: true });
		}
	});

	function snapshotRoot(): string {
		const directory = mkdtempSync(join(tmpdir(), "daemon-snapshot-"));
		snapshotRoots.push(directory);
		return directory;
	}

	function snapshotSummary(activeSessionId: string, messageCount: number): SessionSummary {
		return {
			id: activeSessionId,
			activeSessionId,
			lifecycle: "live",
			activity: "idle",
			isSessionActive: false,
			sessionId: `session-${activeSessionId}`,
			cwd: "/tmp",
			isStreaming: false,
			isCompacting: false,
			attachedClients: 0,
			messageCount,
			sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		};
	}

	function snapshotResult(
		snapshotId: string,
		messageCount: number,
		lastEventSequence: number,
		activeSessionId = snapshotSessionId,
	): DaemonAttachResult {
		return {
			protocol: DAEMON_PROTOCOL_INFO,
			activeSessionId,
			snapshot: {
				activeSessionId,
				summary: snapshotSummary(activeSessionId, messageCount),
				state: {
					activeSessionId,
					sessionId: `session-${activeSessionId}`,
				} as DaemonAttachResult["snapshot"]["state"],
				messages: [],
				lastEventSequence,
			},
			replay: { status: "complete", toSequence: lastEventSequence },
			lastEventSequence,
			snapshotStream: { id: snapshotId, messageCount, targetChunkBytes: 1 },
			client: { id: "supervisor", capabilities: ["chunked_snapshot"] },
		};
	}

	function snapshotWorker(result: DaemonAttachResult, transcript?: SnapshotTranscriptCache): SnapshotWorkerHarness {
		const close = vi.fn();
		const request = vi.fn(async () => {
			throw new Error("unexpected snapshot reload");
		});
		return {
			descriptor: {
				workerId: "worker-snapshot",
				rootActiveSessionId: snapshotSessionId,
				lifecycle: "ready",
				pid: 4677,
			},
			client: { close, request, supportsServerCapability: () => false },
			summaries: new Map([[snapshotSessionId, result.snapshot.summary]]),
			snapshotCache: transcript ? new Map([[snapshotSessionId, result]]) : new Map(),
			transcriptCaches: transcript ? new Map([[snapshotSessionId, transcript]]) : new Map(),
			snapshotGenerations: new Map(),
			snapshotLoads: new Map(),
			intentionalStop: false,
			stopRevision: 0,
		};
	}

	function snapshotFrame(
		message: DaemonOutbound,
		purpose: "attach" | "replacement" | "catchup" = "replacement",
	): PrivateFrame<DaemonWorkerFrameHeader> {
		return {
			header: {
				kind: "outbound",
				outboundType: message.type,
				...("activeSessionId" in message ? { activeSessionId: message.activeSessionId } : {}),
				...("snapshotId" in message && typeof message.snapshotId === "string"
					? { snapshotId: message.snapshotId }
					: {}),
				payloadEncoding: "jsonl",
				snapshotPurpose: purpose,
			},
			payload: Buffer.from(JSON.stringify(message)),
		};
	}

	function snapshotClient(id: string): { client: DaemonSocketClient; socket: PassThrough } {
		const socket = new PassThrough();
		socket.on("error", () => {});
		return {
			socket,
			client: {
				id,
				socket: socket as unknown as Socket,
				transport: "private-framed",
				attachedActiveSessionIds: new Set([snapshotSessionId]),
				catchupActiveSessionIds: new Set<string>(),
				detachInput: () => {},
				supportsExtensionUi: false,
				capabilities: new Set(["chunked_snapshot"]),
			} as DaemonSocketClient,
		};
	}

	function makeSupervisor(root: string): DaemonSupervisor {
		return new DaemonSupervisor(join(root, "supervisor.sock"), {
			defaultSessionConfig: { agentDir: root, cwd: root },
			descriptorDir: join(root, "state"),
		});
	}

	function makeWorkerDaemon(root: string): AgentDaemon {
		return new AgentDaemon(join(root, "worker.sock"), {
			defaultSessionConfig: { agentDir: root, cwd: root },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		});
	}

	/** Both catch-up channels (supervisor -> public client, worker -> supervisor link) share one contract. */
	function catchupChannel(channel: "supervisor" | "worker", root: string, drain: CatchupDrain) {
		if (channel === "supervisor") {
			const internals = makeSupervisor(root) as unknown as {
				drainClientCatchups: CatchupDrain;
				queueCatchup(client: DaemonSocketClient, activeSessionId: string, purpose?: "replacement" | "resync"): void;
				catchUpClient(client: DaemonSocketClient): Promise<void>;
			};
			internals.drainClientCatchups = drain;
			return {
				queue: (client: DaemonSocketClient, purpose?: "replacement" | "resync") =>
					internals.queueCatchup(client, snapshotSessionId, purpose),
				catchUp: (client: DaemonSocketClient) => internals.catchUpClient(client),
			};
		}
		const internals = makeWorkerDaemon(root) as unknown as {
			drainBackpressuredClientCatchups: CatchupDrain;
			queueClientCatchup(
				client: DaemonSocketClient,
				activeSessionId: string,
				purpose?: "replacement" | "resync",
			): void;
			catchUpBackpressuredClient(client: DaemonSocketClient): Promise<void>;
		};
		internals.drainBackpressuredClientCatchups = drain;
		return {
			queue: (client: DaemonSocketClient, purpose?: "replacement" | "resync") =>
				internals.queueClientCatchup(client, snapshotSessionId, purpose),
			catchUp: (client: DaemonSocketClient) => internals.catchUpBackpressuredClient(client),
		};
	}

	it.each(["supervisor", "worker"] as const)(
		"ENG-4677: waits for the %s socket to drain before continuing catch-up",
		async (channel) => {
			const drain = vi.fn(async (target: DaemonSocketClient) => {
				target.catchupActiveSessionIds?.clear();
			});
			const { client, socket } = snapshotClient(`${channel}-backpressure`);
			client.backpressured = true;
			const { queue, catchUp } = catchupChannel(channel, snapshotRoot(), drain);
			queue(client);

			await catchUp(client);
			expect(drain).not.toHaveBeenCalled();
			expect(client.catchupActiveSessionIds).toContain(snapshotSessionId);

			client.backpressured = false;
			await catchUp(client);
			expect(drain).toHaveBeenCalledOnce();
			socket.destroy();
		},
	);

	it.each(["supervisor", "worker"] as const)(
		"ENG-4677: coalesces concurrent %s catch-up triggers into one drain",
		async (channel) => {
			let releaseFirstDrain!: () => void;
			const firstDrainBlocked = new Promise<void>((resolve) => {
				releaseFirstDrain = resolve;
			});
			let markSecondDrainStarted!: () => void;
			const secondDrainStarted = new Promise<void>((resolve) => {
				markSecondDrainStarted = resolve;
			});
			const drain = vi.fn(async (target: DaemonSocketClient) => {
				target.catchupActiveSessionIds?.clear();
				target.catchupPurposes?.clear();
				if (drain.mock.calls.length === 1) {
					await firstDrainBlocked;
				} else {
					markSecondDrainStarted();
				}
			});
			const { client, socket } = snapshotClient(`${channel}-coalesced`);
			const { queue, catchUp } = catchupChannel(channel, snapshotRoot(), drain);
			queue(client);

			const first = catchUp(client);
			expect(catchUp(client)).toBe(first);
			expect(drain).toHaveBeenCalledOnce();

			// A trigger that lands while the first drain is in flight must run exactly one follow-up drain.
			queue(client, "replacement");
			releaseFirstDrain();
			await Promise.all([first, secondDrainStarted]);

			expect(drain).toHaveBeenCalledTimes(2);
			expect(client.catchupActiveSessionIds?.size).toBe(0);
			socket.destroy();
		},
	);

	it("ENG-4677: lets a retained snapshot finish while a newer generation becomes current", async () => {
		const root = snapshotRoot();
		const supervisor = makeSupervisor(root);
		const firstSnapshotId = "snapshot-generation-a";
		const replacementSnapshotId = "snapshot-generation-b";
		const firstMessages: AgentMessage[] = [
			{ role: "user", content: "first", timestamp: 1 },
			{ role: "user", content: "second", timestamp: 2 },
		];
		const firstResult = snapshotResult(firstSnapshotId, firstMessages.length, 1);
		const firstTranscript = new SnapshotTranscriptCache({
			activeSessionId: snapshotSessionId,
			snapshotId: firstSnapshotId,
			messages: firstMessages,
			cacheRoot: root,
			targetChunkBytes: 1,
		});
		const worker = snapshotWorker(firstResult, firstTranscript);
		const { client, socket } = snapshotClient("slow-client");
		const written: DaemonOutbound[] = [];
		let releaseFirstChunk!: (accepted: boolean) => void;
		const firstChunkBlocked = new Promise<boolean>((resolve) => {
			releaseFirstChunk = resolve;
		});
		let firstChunkStarted!: () => void;
		const firstChunkReached = new Promise<void>((resolve) => {
			firstChunkStarted = resolve;
		});
		const writeSnapshotBuffer = vi.fn((_client: DaemonSocketClient, buffer: Uint8Array) => {
			const message = JSON.parse(Buffer.from(buffer).toString("utf8")) as DaemonOutbound;
			written.push(message);
			if (
				message.type === "session_snapshot_chunk" &&
				message.snapshotId === firstSnapshotId &&
				message.index === 0
			) {
				firstChunkStarted();
				return firstChunkBlocked;
			}
			return Promise.resolve(true);
		});
		const internals = supervisor as unknown as {
			clients: Set<DaemonSocketClient>;
			workers: Map<string, SnapshotWorkerHarness>;
			writeSnapshotBuffer: typeof writeSnapshotBuffer;
			syncWorkerExtensionUi: ReturnType<typeof vi.fn>;
			streamSnapshot(
				client: DaemonSocketClient,
				worker: SnapshotWorkerHarness,
				result: DaemonAttachResult,
				transcript: SnapshotTranscriptCache,
				purpose: "attach" | "replacement" | "resync",
			): Promise<void>;
			handleWorkerFrame(worker: SnapshotWorkerHarness, frame: PrivateFrame<DaemonWorkerFrameHeader>): void;
			queueCatchup(client: DaemonSocketClient, activeSessionId: string, purpose: "replacement" | "resync"): void;
			catchUpClient(client: DaemonSocketClient): Promise<void>;
		};
		internals.writeSnapshotBuffer = writeSnapshotBuffer;
		internals.syncWorkerExtensionUi = vi.fn(async () => {});

		const firstStream = internals.streamSnapshot(client, worker, firstResult, firstTranscript, "attach");
		await firstChunkReached;

		const { messages: _messages, ...replacementSnapshot } = snapshotResult(replacementSnapshotId, 1, 2).snapshot;
		for (const message of [
			{
				type: "session_snapshot_begin",
				activeSessionId: snapshotSessionId,
				snapshotId: replacementSnapshotId,
				snapshot: replacementSnapshot,
				messageCount: 1,
				targetChunkBytes: 1,
			},
			// A chunk from the retired generation must not land in the current transcript.
			{
				type: "session_snapshot_chunk",
				activeSessionId: snapshotSessionId,
				snapshotId: firstSnapshotId,
				index: 2,
				messages: [{ role: "user", content: "stale", timestamp: 3 }],
			},
			{
				type: "session_snapshot_chunk",
				activeSessionId: snapshotSessionId,
				snapshotId: replacementSnapshotId,
				index: 0,
				messages: [{ role: "user", content: "replacement", timestamp: 4 }],
			},
			{
				type: "session_snapshot_end",
				activeSessionId: snapshotSessionId,
				snapshotId: replacementSnapshotId,
				chunkCount: 1,
				lastEventSequence: 2,
			},
		] satisfies DaemonOutbound[]) {
			internals.handleWorkerFrame(worker, snapshotFrame(message));
		}

		expect(worker.transcriptCaches.get(snapshotSessionId)).toMatchObject({
			snapshotId: replacementSnapshotId,
			chunkCount: 1,
			complete: true,
		});

		releaseFirstChunk(true);
		await firstStream;

		expect(written.filter((message) => message.type === "session_snapshot_failed")).toHaveLength(0);
		expect(
			written.filter(
				(message) => message.type === "session_snapshot_chunk" && message.snapshotId === firstSnapshotId,
			),
		).toHaveLength(2);

		internals.clients.add(client);
		internals.workers.set(worker.descriptor.workerId, worker);
		seedSupervisorRoster(supervisor, worker);
		internals.queueCatchup(client, snapshotSessionId, "replacement");
		await internals.catchUpClient(client);

		expect(
			written.some(
				(message) =>
					message.type === "session_snapshot_begin" &&
					message.snapshotId === replacementSnapshotId &&
					message.purpose === "replacement",
			),
		).toBe(true);
		expect(worker.transcriptCaches.get(snapshotSessionId)?.snapshotId).toBe(replacementSnapshotId);
		socket.destroy();
	});

	it("ENG-4677: does not let a stale attach response replace a newer completed generation", async () => {
		const root = snapshotRoot();
		const supervisor = makeSupervisor(root);
		const firstSnapshotId = "snapshot-stale-a";
		const replacementSnapshotId = "snapshot-stale-b";
		const firstResult = snapshotResult(firstSnapshotId, 1, 1);
		const worker = snapshotWorker(firstResult);
		let resolveAttach!: (response: { success: true; data: DaemonAttachResult }) => void;
		let markAttachRequested!: () => void;
		const attachRequested = new Promise<void>((resolve) => {
			markAttachRequested = resolve;
		});
		worker.client = {
			close: vi.fn(),
			supportsServerCapability: () => false,
			request: vi.fn(
				() =>
					new Promise<{ success: true; data: DaemonAttachResult }>((resolve) => {
						resolveAttach = resolve;
						markAttachRequested();
					}),
			),
		};
		const { client, socket } = snapshotClient("stale-attach");
		const internals = supervisor as unknown as {
			workers: Map<string, SnapshotWorkerHarness>;
			attachClient(
				client: DaemonSocketClient,
				command: { type: "attach"; activeSessionId: string; capabilities: ["chunked_snapshot"] },
			): Promise<{
				result: DaemonAttachResult;
				transcript?: SnapshotTranscriptCache;
				releaseTranscript?: () => void;
			}>;
			handleWorkerFrame(worker: SnapshotWorkerHarness, frame: PrivateFrame<DaemonWorkerFrameHeader>): void;
		};
		internals.workers.set(worker.descriptor.workerId, worker);
		seedSupervisorRoster(supervisor, worker);
		const attaching = internals.attachClient(client, {
			type: "attach",
			activeSessionId: snapshotSessionId,
			capabilities: ["chunked_snapshot"],
		});
		await attachRequested;

		for (const result of [firstResult, snapshotResult(replacementSnapshotId, 1, 2)]) {
			const { messages: _messages, ...snapshot } = result.snapshot;
			const snapshotId = result.snapshotStream!.id;
			for (const message of [
				{
					type: "session_snapshot_begin",
					activeSessionId: snapshotSessionId,
					snapshotId,
					snapshot,
					messageCount: 1,
					targetChunkBytes: 1,
				},
				{
					type: "session_snapshot_chunk",
					activeSessionId: snapshotSessionId,
					snapshotId,
					index: 0,
					messages: [{ role: "user", content: snapshotId, timestamp: result.lastEventSequence }],
				},
				{
					type: "session_snapshot_end",
					activeSessionId: snapshotSessionId,
					snapshotId,
					chunkCount: 1,
					lastEventSequence: result.lastEventSequence,
				},
			] satisfies DaemonOutbound[]) {
				internals.handleWorkerFrame(worker, snapshotFrame(message));
			}
		}
		resolveAttach({ success: true, data: firstResult });

		const attached = await attaching;
		expect(attached.result.snapshotStream?.id).toBe(replacementSnapshotId);
		expect(attached.transcript).toMatchObject({ snapshotId: replacementSnapshotId, complete: true });
		expect(worker.transcriptCaches.get(snapshotSessionId)?.snapshotId).toBe(replacementSnapshotId);
		attached.releaseTranscript?.();
		socket.destroy();
	});

	/** A snapshot that fails mid-transfer is scoped to its own session on both transfer channels. */
	it.each(["worker channel", "public client"] as const)(
		"ENG-4602: fails one snapshot on the %s without dropping another session",
		async (channel) => {
			const root = snapshotRoot();
			const snapshotId = "snapshot-scoped-failure";
			const result = snapshotResult(snapshotId, 1, 1);
			const transcript = new SnapshotTranscriptCache({
				activeSessionId: snapshotSessionId,
				snapshotId,
				messages: [{ role: "user", content: "message", timestamp: 1 }],
				cacheRoot: root,
			});
			const streamError = new Error("chunk read failed");
			transcript.readChunk = vi.fn(() => {
				throw streamError;
			});
			const markFailed = vi.spyOn(transcript, "markFailed");
			const dispose = vi.spyOn(transcript, "dispose");
			const { client, socket } = snapshotClient("scoped-failure");
			client.attachedActiveSessionIds.add(siblingSessionId);
			const written: Buffer[] = [];
			socket.on("data", (chunk: Buffer) => written.push(Buffer.from(chunk)));
			const worker = snapshotWorker(result, transcript);

			let stream: Promise<void>;
			let decode: () => DaemonOutbound[];
			if (channel === "worker channel") {
				const internals = makeWorkerDaemon(root) as unknown as {
					streamWorkerSnapshot(
						client: DaemonSocketClient,
						result: DaemonAttachResult,
						transcript: SnapshotTranscriptCache,
					): Promise<void>;
				};
				stream = internals.streamWorkerSnapshot(client, result, transcript);
				decode = () =>
					new PrivateFrameDecoder(isDaemonWorkerFrameHeader)
						.push(Buffer.concat(written))
						.map((frame) => JSON.parse(frame.payload.toString("utf8")) as DaemonOutbound);
			} else {
				const supervisor = makeSupervisor(root);
				const internals = supervisor as unknown as {
					clients: Set<DaemonSocketClient>;
					streamSnapshot(
						client: DaemonSocketClient,
						worker: SnapshotWorkerHarness,
						result: DaemonAttachResult,
						transcript: SnapshotTranscriptCache,
					): Promise<void>;
				};
				const sibling = snapshotClient("sibling");
				internals.clients.add(client);
				internals.clients.add(sibling.client);
				stream = internals.streamSnapshot(client, worker, result, transcript);
				decode = () =>
					Buffer.concat(written)
						.toString("utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line) as DaemonOutbound);
			}

			await expect(stream).rejects.toBe(streamError);

			const records = decode();
			expect(records.map((record) => record.type)).toEqual(["session_snapshot_begin", "session_snapshot_failed"]);
			expect(records[1]).toMatchObject({
				type: "session_snapshot_failed",
				activeSessionId: snapshotSessionId,
				snapshotId,
				error: streamError.message,
			});
			expect(socket.destroyed).toBe(false);
			expect(client.attachedActiveSessionIds).toContain(siblingSessionId);
			expect(client.snapshotStreaming).toBe(false);
			expect(transcript.complete).toBe(false);
			expect(markFailed.mock.invocationCallOrder[0]).toBeLessThan(dispose.mock.invocationCallOrder[0]!);
			if (channel === "public client") {
				expect(worker.client).toBeDefined();
				expect(worker.client!.close).not.toHaveBeenCalled();
			}
			socket.destroy();
		},
	);

	it("ENG-4602: keeps a multi-session worker connected after a scoped snapshot failure frame", () => {
		const root = snapshotRoot();
		const supervisor = makeSupervisor(root);
		const snapshotId = "snapshot-failure-frame";
		const transcript = new SnapshotTranscriptCache({
			activeSessionId: snapshotSessionId,
			snapshotId,
			cacheRoot: root,
		});
		const worker = snapshotWorker(snapshotResult(snapshotId, 1, 1), transcript);
		worker.summaries.set(siblingSessionId, snapshotSummary(siblingSessionId, 1));
		const internals = supervisor as unknown as {
			handleWorkerFrame(worker: SnapshotWorkerHarness, frame: PrivateFrame<DaemonWorkerFrameHeader>): void;
		};

		internals.handleWorkerFrame(
			worker,
			snapshotFrame({
				type: "session_snapshot_failed",
				activeSessionId: snapshotSessionId,
				snapshotId,
				error: "snapshot encoder failed",
			}),
		);

		expect(worker.client?.close).not.toHaveBeenCalled();
		expect(worker.descriptor.lifecycle).toBe("ready");
		expect(worker.summaries.has(siblingSessionId)).toBe(true);
		expect(worker.snapshotCache.has(snapshotSessionId)).toBe(false);
		expect(worker.transcriptCaches.has(snapshotSessionId)).toBe(false);
		expect(worker.snapshotGenerations.has(snapshotSessionId)).toBe(false);
	});

	it("ENG-4601: preserves legacy JSONL bytes from a stable message-array snapshot", () => {
		const transcript: AgentMessage[] = [{ role: "user", content: 'line1\n"quoted"\\tail', timestamp: 1 }];
		const chunks = createSnapshotTranscriptChunks({
			activeSessionId: 'active-"\\',
			snapshotId: "snapshot-\n",
			messages: transcript,
		});
		transcript.push({ role: "user", content: "late", timestamp: 2 });

		expect([...chunks].map((chunk) => chunk.toString("utf8"))).toEqual([
			'{"type":"session_snapshot_chunk","activeSessionId":"active-\\"\\\\","snapshotId":"snapshot-\\n","index":0,"messages":[{"role":"user","content":"line1\\n\\"quoted\\"\\\\tail","timestamp":1}]}\n',
		]);
		expect([
			...createSnapshotTranscriptChunks({
				activeSessionId: snapshotSessionId,
				snapshotId: "snapshot-empty",
				messages: [],
			}),
		]).toEqual([]);
	});

	it("ENG-4601: terminates an aborted worker snapshot without interrupting a sibling stream", async () => {
		const root = snapshotRoot();
		const snapshotId = "snapshot-aborted";
		const siblingSnapshotId = "snapshot-aborted-sibling";
		const { client, socket } = snapshotClient("worker-detach");
		client.attachedActiveSessionIds.add(siblingSessionId);
		const state = {
			activeSessionId: snapshotSessionId,
			clients: new Set([client]),
			extensionUiRequests: new Map(),
			runtime: { metadata: { kind: "subagent" } },
		} as unknown as ActiveSessionState;
		const written: DaemonOutbound[] = [];
		const produced: number[] = [];
		const signal = markClientSnapshotStreaming(client, snapshotSessionId);
		const siblingSignal = markClientSnapshotStreaming(client, siblingSessionId);
		const messages: AgentMessage[] = [
			{ role: "user", content: "first", timestamp: 1 },
			{ role: "user", content: "second", timestamp: 2 },
		];
		const encoded = createSnapshotTranscriptChunks({
			activeSessionId: snapshotSessionId,
			snapshotId,
			messages,
			targetChunkBytes: 1,
			signal,
		});
		const transcript: SnapshotTranscriptChunkSource = {
			*[Symbol.iterator]() {
				let index = 0;
				for (const chunk of encoded) {
					produced.push(index++);
					yield chunk;
				}
			},
		};
		const internals = makeWorkerDaemon(root) as unknown as {
			writeSerialized(client: DaemonSocketClient, buffer: string | Buffer, message?: DaemonOutbound): boolean;
			streamWorkerSnapshot(
				client: DaemonSocketClient,
				result: DaemonAttachResult,
				transcript: SnapshotTranscriptChunkSource,
				purpose: "attach",
				signal: AbortSignal,
				snapshotAlreadyMarked: boolean,
			): Promise<void>;
			detachClientFromSession(client: DaemonSocketClient, state: ActiveSessionState): void;
		};
		// Only the aborted session's writes stay backpressured; the sibling stream keeps draining.
		internals.writeSerialized = (_client, _buffer, message) => {
			if (message) written.push(message);
			return message?.type !== "session_snapshot_chunk" || message.activeSessionId === siblingSessionId;
		};
		const drainWaitStarted = new Promise<void>((resolve) => {
			const onNewListener = (event: string | symbol) => {
				if (event !== "drain") return;
				socket.off("newListener", onNewListener);
				resolve();
			};
			socket.on("newListener", onNewListener);
		});

		const stream = internals.streamWorkerSnapshot(
			client,
			snapshotResult(snapshotId, 2, 1),
			transcript,
			"attach",
			signal,
			true,
		);
		const siblingStream = internals.streamWorkerSnapshot(
			client,
			snapshotResult(siblingSnapshotId, 2, 1, siblingSessionId),
			createSnapshotTranscriptChunks({
				activeSessionId: siblingSessionId,
				snapshotId: siblingSnapshotId,
				messages,
				targetChunkBytes: 1,
				signal: siblingSignal,
			}),
			"attach",
			siblingSignal,
			true,
		);
		await drainWaitStarted;
		expect(socket.listenerCount("drain")).toBeGreaterThan(0);
		expect(produced).toEqual([0]);

		internals.detachClientFromSession(client, state);
		await Promise.all([stream, siblingStream]);

		expect(produced).toEqual([0]);
		expect(
			written.some(
				(message) => message.type === "session_snapshot_end" && message.activeSessionId === snapshotSessionId,
			),
		).toBe(false);
		expect(written).toContainEqual({
			type: "session_snapshot_failed",
			activeSessionId: snapshotSessionId,
			snapshotId,
			error: `Snapshot ${snapshotId} was aborted`,
		});
		expect(written).toContainEqual(
			expect.objectContaining({
				type: "session_snapshot_end",
				activeSessionId: siblingSessionId,
				snapshotId: siblingSnapshotId,
			}),
		);
		expect(state.clients.has(client)).toBe(false);
		expect(client.attachedActiveSessionIds.has(snapshotSessionId)).toBe(false);
		expect(client.attachedActiveSessionIds.has(siblingSessionId)).toBe(true);
		expect(client.snapshotStreaming).toBe(false);
		expect(client.snapshotActiveSessionIds?.size).toBe(0);
		expect(client.snapshotTransferAbortControllers?.size).toBe(0);
		expect(socket.listenerCount("drain")).toBe(0);
		expect(socket.destroyed).toBe(false);
		socket.destroy();
	});
});

describe("session replacement binding", () => {
	it("broadcasts session_replaced only after the replaced bookkeeping settles, surfacing its failures", async () => {
		const setRebindSession = vi.fn();
		const session = {
			messages: [],
			setExecEnvProvider: vi.fn(),
			subscribe: () => () => {},
			bindExtensions: vi.fn(async () => {}),
		};
		const broadcasts: string[] = [];
		const bindWith = (sessionReplaced: (state: object) => void | Promise<void>) =>
			bindActiveSessionState(
				{
					runtime: { session, setRuntimeEnvScope: vi.fn(), setSubagentRuntimeHost: vi.fn(), setRebindSession },
				} as never,
				{
					broadcast: (_state, message) => void broadcasts.push(message.type),
					sessionReplaced,
					shutdown: () => {},
					createConnectionState: (() => ({})) as never,
				},
			);
		// Always invoke the latest registration: bindActiveSessionState re-registers per replacement.
		const rebind = () => setRebindSession.mock.calls.at(-1)![0] as (session: unknown) => Promise<void>;

		let releaseReplaced: (() => void) | undefined;
		await bindWith(() => new Promise<void>((resolve) => (releaseReplaced = resolve)));
		const settling = rebind()(session);
		await new Promise((resolve) => setImmediate(resolve));
		expect(broadcasts).toEqual([]);
		releaseReplaced!();
		await settling;
		expect(broadcasts).toEqual(["session_replaced"]);

		await bindWith(() => {
			throw new Error("cron store contention");
		});
		await expect(rebind()(session)).rejects.toThrow("cron store contention");
		expect(broadcasts).toEqual(["session_replaced"]);
	});
});

describe("update restart checkpoint wait", () => {
	function checkpointSession(
		activeSessionId: string,
		options: { name?: string; blockers?: string[]; ready?: boolean } = {},
	) {
		return {
			activeSessionId,
			runtime: {
				session: {
					sessionName: options.name,
					describeSessionInputCheckpointBlockers: () => options.blockers ?? [],
					waitForSessionInputCheckpoint: (signal?: AbortSignal) =>
						options.ready
							? Promise.resolve()
							: new Promise<void>((_resolve, reject) => {
									signal?.addEventListener(
										"abort",
										() => reject(new Error("Update restart preparation cancelled")),
										{ once: true },
									);
								}),
				},
			},
		};
	}

	it("names each session still blocked when the checkpoint budget runs out", async () => {
		const states = [
			checkpointSession("ready-1", { name: "ready", ready: true }),
			checkpointSession("stuck-1", { name: "pi-plan", blockers: ["turn preparing"] }),
			checkpointSession("stuck-2"),
		];
		await expect(waitForUpdateRestartCheckpoints(states, new AbortController().signal, 20)).rejects.toThrow(
			"Sessions did not reach a restart checkpoint within 20 ms: pi-plan (stuck-1): turn preparing; " +
				"stuck-2: waiting for agent events or an action commit",
		);
	});

	it("keeps the cancellation error when the update transaction aborts", async () => {
		const abort = new AbortController();
		const wait = waitForUpdateRestartCheckpoints(
			[checkpointSession("stuck-1", { name: "pi-plan" })],
			abort.signal,
			60_000,
		);
		abort.abort();
		await expect(wait).rejects.toThrow(/^Update restart preparation cancelled$/);
	});

	it("waits without a budget when the supervisor sends none", async () => {
		await expect(
			waitForUpdateRestartCheckpoints(
				[checkpointSession("ready-1", { ready: true })],
				new AbortController().signal,
				undefined,
			),
		).resolves.toBeUndefined();
	});
});

describe("mesh worker persistence", () => {
	const roots: string[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});
	function harness(
		createRuntime?: CreateAgentSessionRuntimeFactory,
		options: { defaults?: AgentSessionRuntimeConfig; worker?: false } = {},
	) {
		const root = mkdtempSync(join(tmpdir(), "prime-mesh-worker-"));
		roots.push(root);
		vi.stubEnv(ENV_AGENT_DIR, root); // Default session files follow this variable, not defaultSessionConfig.
		const daemon = new AgentDaemon(join(root, "worker.sock"), {
			defaultSessionConfig: { agentDir: root, cwd: root, ...options.defaults },
			createRuntime:
				createRuntime ??
				(async () => {
					throw new Error("unused");
				}),
			worker: options.worker === false ? undefined : { authenticationToken: "token" },
		});
		const internals = daemon as unknown as {
			agentMessageTransport: "native" | "cotal";
			supervisorClaims: Map<DaemonSocketClient, unknown>;
			sessions: Map<string, ActiveSessionState>;
			assertSupervisorClaimCurrent(): Promise<string>;
			scheduleSupervisorFenceCheck(): void;
			meshRecipientBusy(session: AgentSession): boolean;
			scheduleRosterFlush(state?: ActiveSessionState): void;
			handleLine(client: DaemonSocketClient, line: string): Promise<void>;
			getOrHydrateBoundSessionState(): Promise<ActiveSessionState>;
			receiveMeshMessage(
				client: DaemonSocketClient,
				command: Extract<DaemonWorkerCommand, { type: "worker_deliver_message" }>,
			): Promise<void>;
		};
		internals.assertSupervisorClaimCurrent = async () => "fingerprint";
		internals.scheduleSupervisorFenceCheck = () => undefined;
		internals.scheduleRosterFlush = () => undefined;
		const written: Buffer[] = [];
		const socket = Object.assign(new EventEmitter(), {
			destroyed: false,
			write: (data: Buffer) => {
				written.push(data);
				return true;
			},
			end: vi.fn(),
		});
		const client = {
			...makeClient("supervisor", "target"),
			socket,
			transport: "private-framed",
		} as unknown as DaemonSocketClient;
		const frames = () =>
			new PrivateFrameDecoder(isDaemonWorkerFrameHeader)
				.push(Buffer.concat(written))
				.map((frame) => JSON.parse(frame.payload.toString("utf8")));
		const authenticate = (mode?: string, capabilities = ["mesh_follow_up"], supervisorPid = process.pid) =>
			internals.handleLine(
				client,
				JSON.stringify({
					id: "auth",
					type: "worker_auth",
					token: "token",
					supervisorGeneration: "generation",
					supervisorPid,
					supervisorSocketPath: join(root, "supervisor.sock"),
					...(mode ? { agentMessageTransport: mode } : {}),
					capabilities,
				}),
			);
		const request = async (command: DaemonCommand | DaemonWorkerCommand) => {
			await internals.handleLine(client, JSON.stringify(command));
			return frames().at(-1);
		};
		return { root, internals, client, socket, written, frames, authenticate, request };
	}

	const restartBootProvider = "restart-fixture-boot";
	const restartSavedProvider = "restart-fixture-saved";
	const restartSessionOptions: AgentSessionRuntimeConfig = {
		model: `${restartBootProvider}/boot-model`,
		thinking: "high",
		apiKey: "invented-cli-key",
		noTools: true,
		noExtensions: true,
		noSkills: true,
		noThemes: true,
		noPromptTemplates: true,
		noContextFiles: true,
		telemetryDisabled: true,
	};

	function restartFixture(defaults: AgentSessionRuntimeConfig = {}) {
		const h = harness(createDefaultRuntimeFactory(defaults), { defaults });
		vi.stubEnv("HOME", h.root);
		vi.stubEnv("USERPROFILE", h.root);
		vi.stubEnv("PI_OFFLINE", "1");
		const faux = registerFauxProvider({ provider: restartBootProvider });
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		const close = async () => {
			try {
				await Promise.all(
					[...h.internals.sessions.values()].map(({ runtime }) => runtime.dispose({ kernelSnapshot: false })),
				);
				await waitForCronJobsStateLocks();
			} finally {
				kill.mockRestore();
				faux.unregister();
			}
		};
		const setup = async () => {
			const provider = { api: faux.api, baseUrl: faux.getModel().baseUrl, apiKey: "invented-provider-fallback" };
			writeFileSync(
				join(h.root, "models.json"),
				JSON.stringify({
					providers: {
						[restartBootProvider]: { ...provider, models: [{ id: "boot-model", reasoning: true }] },
						[restartSavedProvider]: { ...provider, models: [{ id: "saved-model", reasoning: true }] },
					},
				}),
			);
			AuthStorage.create(join(h.root, "auth.json")).set(restartSavedProvider, {
				type: "api_key",
				key: "invented-saved-key",
			});
			// The fixture verifies authentication framing without naming any real process.
			await h.authenticate(undefined, [], 2 ** 40);
			expect(h.frames().at(-1)).toMatchObject({ command: "worker_auth", success: true });
		};
		return { ...h, setup, close };
	}

	async function openRestartFixtureSession(
		h: ReturnType<typeof restartFixture>,
		saved: SessionManager,
		config = restartSessionOptions,
	): Promise<ActiveSessionState> {
		expect(
			await h.request({ id: "boot", type: "create", sessionPath: saved.getSessionFile()!, config }),
		).toMatchObject({ id: "boot", success: true });
		const state = [...h.internals.sessions.values()][0]!;
		const { modelRegistry } = state.runtime.services;
		expect(modelRegistry.find(restartBootProvider, "boot-model"), modelRegistry.getError()).toBeDefined();
		expect(modelRegistry.find(restartSavedProvider, "saved-model"), modelRegistry.getError()).toBeDefined();
		state.runtime.session.sessionManager.flushNow();
		return state;
	}

	async function switchRestartFixtureSession(
		h: ReturnType<typeof restartFixture>,
		state: ActiveSessionState,
		saved: SessionManager,
	): Promise<void> {
		expect(
			await h.request({
				id: "switch",
				type: "switch_session",
				activeSessionId: state.activeSessionId,
				sessionPath: saved.getSessionFile()!,
			}),
		).toMatchObject({ id: "switch", success: true, data: { cancelled: false } });
		state.runtime.session.sessionManager.flushNow();
	}

	function restartCapture(state: ActiveSessionState): DaemonWorkerCommand {
		return {
			id: "capture",
			type: "worker_restart_config",
			activeSessionId: state.activeSessionId,
			sessionId: state.runtime.session.sessionId,
		};
	}

	async function liveFixture(
		options: Parameters<typeof createHarness>[0] = {},
		hold = false,
		capabilities = ["mesh_follow_up"],
	) {
		const started = createDeferred();
		const release = createDeferred();
		const aborted = createDeferred();
		const live = await createHarness({
			persistSession: true,
			...options,
			tools: hold
				? [
						...(options.tools ?? []),
						{
							name: "wait",
							label: "wait",
							description: "fixture boundary",
							abortResultGraceMs: 1000,
							parameters: Type.Object({}),
							execute: async (_id, _params, signal) => {
								signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
								started.resolve();
								await release.promise;
								return { content: [{ type: "text", text: "released" }], details: {} };
							},
						},
					]
				: options.tools,
		});
		const h = harness();
		await h.authenticate("cotal", capabilities);
		const state = makeState("target");
		state.runtime = { ...state.runtime, session: live.session } as ActiveSessionState["runtime"];
		h.internals.sessions.set("target", state);
		const receive = (
			command: Omit<
				Extract<DaemonWorkerCommand, { type: "worker_deliver_message" }>,
				"type" | "targetActiveSessionId" | "sender"
			>,
		) =>
			h.internals.receiveMeshMessage(h.client, {
				type: "worker_deliver_message",
				targetActiveSessionId: "target",
				sender: { sessionName: "peer" },
				...command,
			});
		return { live, h, state, started, release, aborted, receive };
	}

	it.each(["known", "unresolved"])("#887 privately captures the current file and %s CLI key owner", async (owner) => {
		const { live, h, state } = await liveFixture();
		try {
			const session = live.session;
			const provider = session.model!.provider;
			const runtimeConfig = {
				cwd: h.root,
				apiKey: "invented-cli-key",
				noTools: true,
				initialGoal: { objective: "Do not replay" },
				autonomous: { enabled: true },
			};
			Object.assign(state, { clientEnv: { HERDR_PANE_ID: "original-pane" } });
			Object.assign(state.runtime, {
				metadata: { kind: "top-level", createdAt: 1 },
				diagnostics: [],
				runtimeConfig,
				cliApiKeyProvider: owner === "known" ? provider : undefined,
				services: { agentDir: h.root, modelRegistry: session.modelRegistry },
			});
			session.sessionManager.appendMessage(fauxAssistantMessage("saved reply"));
			await h.internals.handleLine(
				h.client,
				JSON.stringify({
					id: "capture",
					type: "worker_restart_config",
					activeSessionId: state.activeSessionId,
					sessionId: session.sessionId,
				}),
			);
			const reply: unknown = h.frames().at(-1);
			if (owner === "known") {
				expect(reply).toMatchObject({
					id: "capture",
					success: true,
					data: {
						sessionPath: session.sessionFile,
						cliApiKeyProvider: provider,
						env: { HERDR_PANE_ID: "original-pane" },
						config: {
							cwd: session.sessionManager.getCwd(),
							apiKey: "invented-cli-key",
							noTools: true,
							autonomous: { enabled: false },
						},
					},
				});
				expect(JSON.stringify(reply)).not.toContain("Do not replay");
				expect(session.sessionManager.buildSessionContext()).toMatchObject({
					model: { provider, modelId: session.model!.id },
					thinkingLevel: session.thinkingLevel,
				});
			} else {
				expect(reply).toMatchObject({ id: "capture", success: false, error: expect.stringContaining("unknown") });
				expect(JSON.stringify(reply)).not.toContain("invented-cli-key");
			}
		} finally {
			await live.cleanup();
		}
	});

	it.each(["configured", "default"] as const)(
		"#887 restores switched artifacts with a %s session folder",
		async (kind) => {
			const h = restartFixture();
			try {
				await h.setup();
				const sessionDir = kind === "configured" ? `${join(h.root, "boot", "sessions")}${sep}.` : undefined;
				const boot = SessionManager.create(h.root, sessionDir);
				boot.appendMessage(fauxAssistantMessage("original history"));
				const state = await openRestartFixtureSession(h, boot, { ...restartSessionOptions, sessionDir });
				const before = await h.request(restartCapture(state));
				expect(before, before?.error).toMatchObject({ success: true });
				expect(before.data.config.sessionDir).toBe(sessionDir);

				const switched = SessionManager.create(h.root, join(h.root, "switched", "sessions"));
				switched.appendMessage(fauxAssistantMessage("switched history"));
				const artifactDir = switched.getSessionArtifactDir()!;
				mkdirSync(artifactDir, { recursive: true });
				writeFileSync(join(artifactDir, "restart-fixture"), "artifact from the switched session");
				await switchRestartFixtureSession(h, state, switched);

				const reply = await h.request(restartCapture(state));
				expect(reply, reply?.error).toMatchObject({
					id: "capture",
					success: true,
					data: { sessionPath: switched.getSessionFile() },
				});
				const handoff: WorkerRestartConfig = reply.data;
				expect(handoff.config.sessionDir).toBe(kind === "configured" ? switched.getSessionDir() : undefined);
				expect(handoff.config.systemPrompt).toBeUndefined();
				expect(handoff.config.appendSystemPrompt).toBeUndefined();
				const restored = await SessionManager.openAsync(handoff.sessionPath, handoff.config.sessionDir);
				expect(readFileSync(join(restored.getSessionArtifactDir()!, "restart-fixture"), "utf8")).toBe(
					"artifact from the switched session",
				);
			} finally {
				await h.close();
			}
		},
	);

	it("#887 keeps file and literal prompt inputs when restart moves to the switched cwd", async () => {
		const h = restartFixture();
		const originalCwd = process.cwd();
		try {
			await h.setup();
			const bootCwd = join(h.root, "boot");
			const switchedCwd = join(h.root, "switched");
			for (const [cwd, label] of [
				[bootCwd, "boot"],
				[switchedCwd, "switched"],
			]) {
				mkdirSync(join(cwd, "nested"), { recursive: true });
				writeFileSync(join(cwd, "system.md"), `${label} system prompt`);
				writeFileSync(join(cwd, "append.md"), `${label} append prompt`);
			}
			const absolutePrompt = join(bootCwd, "absolute.md");
			writeFileSync(absolutePrompt, "absolute append prompt");
			const literal = "Keep this literal instruction.";
			const systemPrompt = "nested/../system.md";
			process.chdir(bootCwd);
			const workerCwd = process.cwd();
			const boot = SessionManager.create(bootCwd);
			boot.appendMessage(fauxAssistantMessage("boot history"));
			const state = await openRestartFixtureSession(h, boot, {
				...restartSessionOptions,
				cwd: bootCwd,
				systemPrompt,
				appendSystemPrompt: ["./append.md", literal, absolutePrompt],
			});
			const switched = SessionManager.create(switchedCwd);
			switched.appendMessage(fauxAssistantMessage("switched history"));
			await switchRestartFixtureSession(h, state, switched);

			const reply = await h.request(restartCapture(state));
			expect(reply, reply?.error).toMatchObject({
				id: "capture",
				success: true,
				data: {
					config: {
						cwd: switchedCwd,
						systemPrompt: `${workerCwd}/${systemPrompt}`,
						appendSystemPrompt: [`${workerCwd}/./append.md`, literal, absolutePrompt],
					},
				},
			});
			process.chdir(switchedCwd);
			expect(readFileSync(reply.data.config.systemPrompt, "utf8")).toBe("boot system prompt");
			expect(readFileSync(reply.data.config.appendSystemPrompt[0], "utf8")).toBe("boot append prompt");
		} finally {
			process.chdir(originalCwd);
			await h.close();
		}
	});

	it("#887 privately opens the saved model and level with the original CLI key owner", async () => {
		const h = restartFixture({ systemPrompt: "bootstrap prompt must not be inherited" });
		try {
			await h.setup();
			const saved = SessionManager.create(h.root);
			saved.appendMessage(fauxAssistantMessage("saved reply"));
			saved.appendModelChange(restartSavedProvider, "saved-model");
			saved.appendThinkingLevelChange("medium");
			expect(saved.buildSessionContext().model).toEqual({ provider: restartSavedProvider, modelId: "saved-model" });
			const create = {
				type: "create" as const,
				sessionPath: saved.getSessionFile()!,
				config: { ...restartSessionOptions, cwd: h.root, agentDir: h.root },
				restart: { sessionId: saved.getSessionId(), cliApiKeyProvider: restartBootProvider },
			};
			expect(
				await h.request({ ...create, id: "stale", restart: { ...create.restart, sessionId: "different-session" } }),
			).toMatchObject({ id: "stale", success: false, error: expect.stringContaining("saved session changed") });
			expect(h.internals.sessions.size).toBe(0);
			expect(await h.request({ ...create, id: "current" })).toMatchObject({
				id: "current",
				success: true,
				data: {
					sessionId: saved.getSessionId(),
					model: { provider: restartSavedProvider, id: "saved-model" },
					thinkingLevel: "medium",
				},
			});
			const { runtime } = [...h.internals.sessions.values()][0]!;
			expect(runtime.services.resourceLoader.getSystemPrompt()).toBeUndefined();
			expect(await runtime.services.authStorage.getApiKey(restartBootProvider)).toBe("invented-cli-key");
			expect(await runtime.services.authStorage.getApiKey(restartSavedProvider)).toBe("invented-saved-key");
		} finally {
			await h.close();
		}
	});

	it.each([
		["unauthenticated", "Worker authentication failed"],
		["public", "requires the authenticated daemon link"],
	] as const)("#887 refuses private restart create on a %s client", async (kind, error) => {
		const fixture = harness(undefined, kind === "public" ? { worker: false } : {});
		expect(
			await fixture.request({ id: "private", type: "create", restart: { sessionId: "saved-fixture-session" } }),
		).toMatchObject({ id: "private", success: false, error: expect.stringContaining(error) });
		expect(fixture.internals.sessions.size).toBe(0);
	});

	it.each([
		["missing settings", undefined, "priority"],
		["stale settings", "flex", "priority"],
		["no explicit default tier", undefined, "default"],
	] as const)(
		"#887 restores live thinking and requested service tier when the selected branch has %s",
		async (_scenario, savedTier, requestedTier) => {
			const h = restartFixture();
			try {
				await h.setup();
				const saved = SessionManager.create(h.root);
				if (savedTier !== undefined) {
					saved.appendThinkingLevelChange("medium");
					saved.appendServiceTierChange(savedTier);
				}
				const branchPoint = saved.appendMessage({
					...fauxAssistantMessage("saved reply"),
					provider: restartBootProvider,
					model: "boot-model",
				});
				const state = await openRestartFixtureSession(h, saved);
				const { session } = state.runtime;
				session.settingsManager.setDefaultThinkingLevel("medium");
				await session.settingsManager.flush();
				session.setThinkingLevel("off", { persist: false });
				session.setServiceTier(requestedTier);
				expect(await session.navigateTree(branchPoint)).toMatchObject({ cancelled: false });
				expect(session.thinkingLevel).toBe("off");
				expect(session.serviceTier).toBe("default");
				session.sessionManager.flushNow();

				const capture = await h.request(restartCapture(state));
				expect(capture, capture?.error).toMatchObject({ id: "capture", success: true });
				const { sessionPath, config, cliApiKeyProvider }: WorkerRestartConfig = capture.data;
				const branch = SessionManager.open(sessionPath).getBranch();
				expect(branch.filter((entry) => entry.type === "thinking_level_change").at(-1)).toMatchObject({
					thinkingLevel: "off",
				});
				expect(branch.filter((entry) => entry.type === "service_tier_change").at(-1)).toMatchObject({
					serviceTier: requestedTier,
				});
				await state.runtime.dispose({ kernelSnapshot: false });
				h.internals.sessions.delete(state.activeSessionId);
				const reopened = await h.request({
					id: "reopen",
					type: "create",
					sessionPath,
					config,
					restart: { sessionId: saved.getSessionId(), cliApiKeyProvider },
				});
				expect(reopened, reopened?.error).toMatchObject({
					id: "reopen",
					success: true,
					data: { thinkingLevel: "off" },
				});
				const restored = [...h.internals.sessions.values()][0]!;
				expect(restored.runtime.session.serviceTier).toBe("default");
				const transcript = readFileSync(sessionPath, "utf8");
				expect(await h.request(restartCapture(restored))).toMatchObject({ id: "capture", success: true });
				expect(readFileSync(sessionPath, "utf8")).toBe(transcript);
			} finally {
				await h.close();
			}
		},
	);

	it.each(["delegated child work", "pending input admission"] as const)(
		"#887 refuses restart capture for an otherwise idle session with %s",
		async (busyReason) => {
			const h = restartFixture();
			try {
				await h.setup();
				const saved = SessionManager.create(h.root);
				saved.appendMessage(fauxAssistantMessage("saved reply"));
				const state = await openRestartFixtureSession(h, saved);
				const { session } = state.runtime;
				const sessionPath = saved.getSessionFile()!;
				const transcript = readFileSync(sessionPath, "utf8");
				const blocker =
					busyReason === "delegated child work"
						? vi.spyOn(session, "hasRunningRlmChildren").mockReturnValue(true)
						: vi.spyOn(session, "hasPendingAdmissionWaiters", "get").mockReturnValue(true);
				try {
					expect(summaryForActiveSession(state)).toMatchObject({ isSessionActive: false, unloadBlocker: null });
					expect(await h.request(restartCapture(state))).toMatchObject({
						id: "capture",
						success: false,
						error: expect.stringContaining("is working"),
					});
					expect(readFileSync(sessionPath, "utf8")).toBe(transcript);
				} finally {
					blocker.mockRestore();
				}
				expect(await h.request(restartCapture(state))).toMatchObject({ id: "capture", success: true });
			} finally {
				await h.close();
			}
		},
	);

	it("#887 refuses worker restart from a temporary backup model", async () => {
		const h = restartFixture();
		try {
			await h.setup();
			const saved = SessionManager.create(h.root);
			saved.appendMessage(fauxAssistantMessage("saved reply"));
			const sessionPath = saved.getSessionFile()!;
			const state = await openRestartFixtureSession(h, saved);
			const { session } = state.runtime;
			const primary = session.model!;
			const backup = session.modelRegistry.find(restartSavedProvider, "saved-model")!;
			session.agent.state.model = backup;
			// Exercise capture in the temporary routing state without starting a retry or issuing a provider request.
			Object.assign(session, {
				_backupModel: {
					backup,
					primary,
					thinkingLevel: session.thinkingLevel,
					serviceTier: session.agent.state.serviceTier,
				},
			});
			session.sessionManager.flushNow();
			const savedBefore = readFileSync(sessionPath, "utf8");

			expect(await h.request(restartCapture(state))).toMatchObject({
				id: "capture",
				success: false,
				error: expect.stringContaining("temporary backup model"),
			});
			expect(readFileSync(sessionPath, "utf8")).toBe(savedBefore);
		} finally {
			await h.close();
		}
	});

	it("#673 keeps a mesh message out of the stop record", async () => {
		const { live, receive } = await liveFixture();
		live.session.requestAbort({ userStop: true });

		await receive({ message: "from the mesh", cotal: { id: "stopped", attemptToken: "a", deliveryCount: 1 } });

		expect(live.session.queuedActionCount).toBe(1);
		const record = join(live.sessionManager.getSessionArtifactDir()!, "user-stop");
		expect(readFileSync(record, "utf8")).toBe("stopped\n");
		live.cleanup();
	});

	it.each([
		["killed", "stopped\n"],
		["completed", "stopped\n"],
		["shutdown", "waiting"],
		["update", "waiting"],
		["replaced", "waiting"],
	] as const)("#673 keeps or drops the waiting input of a stopped session on a %s close", async (reason, kept) => {
		const { live, h, state } = await liveFixture();
		const dispose = async () => {
			// Input that arrives while the session closes.
			await live.session.followUp("late");
			live.session.dispose();
		};
		Object.assign(state.runtime, { dispose, diagnostics: [] });
		// Not an empty draft, which a close deletes.
		live.setResponses([fauxAssistantMessage("ok")]);
		await live.session.prompt("history");
		live.session.requestAbort({ userStop: true });
		await live.session.followUp("waiting");
		const record = join(live.sessionManager.getSessionArtifactDir()!, "user-stop");

		await (
			h.internals as unknown as {
				closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
			}
		).closeSession(state, reason);

		const text = readFileSync(record, "utf8");
		if (kept === "stopped\n") expect(text).toBe(kept);
		else expect(text).toContain(kept);
		live.cleanup();
	});

	/** A stopped session with waiting input, not an empty draft. */
	async function stoppedWithInput() {
		const fixture = await liveFixture();
		fixture.live.setResponses([fauxAssistantMessage("ok")]);
		await fixture.live.session.prompt("history");
		fixture.live.session.requestAbort({ userStop: true });
		await fixture.live.session.followUp("waiting");
		const artifactDir = fixture.live.sessionManager.getSessionArtifactDir()!;
		const close = (
			fixture.h.internals as unknown as {
				closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
			}
		).closeSession.bind(fixture.h.internals);
		return { ...fixture, artifactDir, record: join(artifactDir, "user-stop"), close };
	}

	it("#673 empties the stop record in place for a kill when it cannot be replaced", async () => {
		const { live, state, artifactDir, record, close } = await stoppedWithInput();
		Object.assign(state.runtime, { dispose: async () => live.session.dispose(), diagnostics: [] });
		chmodSync(artifactDir, 0o500);
		try {
			await close(state, "killed");
			expect(readFileSync(record, "utf8")).toBe("stopped\n");
		} finally {
			chmodSync(artifactDir, 0o700);
		}
		live.cleanup();
	});

	it("#673 keeps the waiting input and the stop when a kill joins a shutdown close", async () => {
		const { live, state, record, close } = await stoppedWithInput();
		const reached = createDeferred();
		const release = createDeferred();
		const dispose = async () => {
			reached.resolve();
			await release.promise;
			live.session.dispose();
		};
		Object.assign(state.runtime, { dispose, diagnostics: [] });
		const shutdown = close(state, "shutdown");
		await reached.promise;

		const kill = close(state, "killed");
		release.resolve();
		await Promise.all([shutdown, kill]);

		expect(readFileSync(record, "utf8")).toContain("waiting");
		const reopened = await createHarness({ persistSession: true, existingSessionFile: live.session.sessionFile! });
		expect([reopened.session.isUserStopped, reopened.session.queuedActionCount]).toEqual([true, 1]);
		reopened.cleanup();
		live.cleanup();
	});

	it.each(["queued", "preparing"])(
		"#673 leaves nothing waiting when the daemon clears the queue with an automatic turn %s",
		async (when) => {
			const reached = createDeferred();
			const prepare = createDeferred();
			const { live, h } = await liveFixture({
				extensionFactories:
					when === "preparing"
						? [
								(pi) =>
									void pi.on("before_agent_start", async () => {
										reached.resolve();
										await prepare.promise;
									}),
							]
						: [],
			});
			const session = live.session;
			// Without a pump an admitted turn stays queued.
			const internal = session as unknown as {
				_scheduleSessionInputPump(): void;
				_canStartSessionActionImmediately(): boolean;
			};
			const stalls =
				when === "queued"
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
				when === "queued"
					? session.sendCustomMessage(
							{ customType: "note", content: "automatic", display: false },
							{ triggerTurn: true },
						)
					: session.sendUserMessage("automatic")
			).catch(() => undefined);
			if (when === "preparing") await reached.promise;
			else await admitted;
			expect(session.unfinishedActionCount).toBe(1);
			expect(session.queuedActionCount).toBe(0);
			const internals = h.internals as unknown as {
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			};

			await internals.handleCommand(h.client, { type: "abort_and_clear_queue", activeSessionId: "target" });
			const waiting = session.waitForIdle();
			prepare.resolve();
			for (const stall of stalls) stall.mockRestore();
			await sent;
			await session.waitForHeadlessIdle();
			await waiting;

			expect(session.unfinishedActionCount).toBe(0);
			const record = join(live.sessionManager.getSessionArtifactDir()!, "user-stop");
			expect(readFileSync(record, "utf8")).toBe("stopped\n");
			live.cleanup();
		},
	);

	it.each([
		["steer", "extension"],
		["steer", undefined],
		["follow_up", "extension"],
		["follow_up", undefined],
	] as const)("#673 lets only the user lift a stop with the daemon's %s (source: %s)", async (type, source) => {
		const { live, h } = await liveFixture();
		live.setResponses([fauxAssistantMessage("ok")]);
		live.session.requestAbort({ userStop: true });
		const internals = h.internals as unknown as {
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
		};

		await internals.handleCommand(h.client, { type, activeSessionId: "target", message: "sent", source });
		await live.session.waitForHeadlessIdle();

		expect([live.session.isUserStopped, live.session.queuedActionCount]).toEqual(
			source === "extension" ? [true, 1] : [false, 0],
		);
		live.cleanup();
	});

	it.each([true, false])("#673 answers wait_for_idle according to the stop (stopped: %s)", async (stopped) => {
		const { live, h, started, release } = await liveFixture({}, !stopped);
		let running: Promise<void> | undefined;
		if (stopped) live.session.requestAbort({ userStop: true });
		else {
			live.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {})),
				fauxAssistantMessage("ok"),
				fauxAssistantMessage("ok"),
			]);
			running = live.session.prompt("running");
			await started.promise;
		}
		await live.session.followUp("waiting");
		const internals = h.internals as unknown as {
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
		};
		let answered = false;

		const waiting = internals
			.handleCommand(h.client, { type: "wait_for_idle", activeSessionId: "target" })
			.then(() => {
				answered = true;
			});
		// A stopped session answers while its input waits; a running one must not have answered yet.
		if (stopped) await waiting;
		else for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));

		expect([answered, live.session.queuedActionCount]).toEqual([stopped, 1]);
		release.resolve();
		await running;
		await waiting;
		expect([live.session.isUserStopped, live.session.queuedActionCount]).toEqual(stopped ? [true, 1] : [false, 0]);
		live.cleanup();
	});

	it.each([
		["killed", "after", "open"],
		["shutdown", "after", "open"],
		["shutdown", "before", "open"],
		["shutdown", "after", "closed again"],
	] as const)(
		"#673 keeps a reopened child's new input when a kill joins the %s close of its parent (%s the reopen, child %s)",
		async (reason, joins, atKill) => {
			const { live, h, state } = await liveFixture();
			const child = await createHarness({ persistSession: true });
			child.setResponses([fauxAssistantMessage("ok")]);
			await child.session.prompt("history");
			child.session.requestAbort({ userStop: true });
			await child.session.followUp("old input");
			const childState = makeState("child", "target");
			childState.runtime = {
				...childState.runtime,
				session: child.session,
				dispose: async () => child.session.dispose(),
				diagnostics: [],
			} as unknown as ActiveSessionState["runtime"];
			h.internals.sessions.set("child", childState);
			const reached = createDeferred();
			const release = createDeferred();
			const dispose = async () => {
				reached.resolve();
				await release.promise;
				live.session.dispose();
			};
			Object.assign(state.runtime, { dispose, diagnostics: [] });
			const close = (
				h.internals as unknown as {
					closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
				}
			).closeSession.bind(h.internals);
			const first = close(state, reason);
			// The parent's close has released the child.
			await reached.promise;
			expect(h.internals.sessions.has("child")).toBe(false);
			const early = joins === "before" ? close(state, "killed") : undefined;

			const reopened = await createHarness({
				persistSession: true,
				existingSessionFile: child.session.sessionFile!,
			});
			const reopenedState = makeState("reopened");
			reopenedState.runtime = {
				...reopenedState.runtime,
				session: reopened.session,
				dispose: async () => reopened.session.dispose(),
				diagnostics: [],
			} as unknown as ActiveSessionState["runtime"];
			h.internals.sessions.set("reopened", reopenedState);
			await reopened.session.followUp("new input");
			if (atKill === "closed again") await close(reopenedState, "shutdown");
			const second = early ?? close(state, "killed");
			release.resolve();
			await Promise.all([first, second]);

			const record = join(reopened.sessionManager.getSessionArtifactDir()!, "user-stop");
			expect(readFileSync(record, "utf8")).toContain("new input");
			reopened.cleanup();
			child.cleanup();
			live.cleanup();
		},
	);

	it("#673 closes a killed session and keeps its input dropped when the disposal fails", async () => {
		const { live, h, state } = await liveFixture();
		const dispose = async () => {
			throw new Error("disposal failed");
		};
		Object.assign(state.runtime, { dispose, diagnostics: [] });
		live.setResponses([fauxAssistantMessage("ok")]);
		await live.session.prompt("history");
		live.session.requestAbort({ userStop: true });
		await live.session.followUp("waiting");

		await expect(
			(
				h.internals as unknown as {
					closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
				}
			).closeSession(state, "killed"),
		).rejects.toThrow("disposal failed");
		await live.session.followUp("arrives later");

		expect(h.internals.sessions.has("target")).toBe(false);
		const record = join(live.sessionManager.getSessionArtifactDir()!, "user-stop");
		expect(readFileSync(record, "utf8")).toBe("stopped\n");
		live.cleanup();
	});

	it("#673 keeps the waiting input when a kill fails and the session stays open", async () => {
		const { live, h, state } = await liveFixture();
		live.setResponses([fauxAssistantMessage("ok")]);
		await live.session.prompt("history");
		live.session.requestAbort({ userStop: true });
		await live.session.followUp("waiting");
		const internals = h.internals as unknown as {
			cancelScheduledJobsForSession(state: ActiveSessionState): Promise<void>;
			closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
		};
		const cancelling = createDeferred();
		internals.cancelScheduledJobsForSession = async () => {
			await cancelling.promise;
			throw new Error("jobs cannot be cancelled");
		};

		const first = internals.closeSession(state, "killed");
		// This kill joins the first one before that one fails.
		const joined = internals.closeSession(state, "killed");
		const rejected = Promise.all([
			expect(first).rejects.toThrow("jobs cannot be cancelled"),
			expect(joined).rejects.toThrow("jobs cannot be cancelled"),
		]);
		cancelling.resolve();
		await rejected;
		await live.session.followUp("arrives later");

		expect(h.internals.sessions.get("target")).toBe(state);
		const record = readFileSync(join(live.sessionManager.getSessionArtifactDir()!, "user-stop"), "utf8");
		expect(record).toContain("waiting");
		expect(record).toContain("arrives later");
		live.cleanup();
	});

	it("#673 control, as on main: a saved stopped session adds nothing to the update manifest", async () => {
		const { live, h, state } = await liveFixture();
		live.session.requestAbort({ userStop: true });
		await live.session.followUp("waiting");

		const { queue } = (
			h.internals as unknown as {
				createUpdateRestartSession(state: ActiveSessionState): { queue: { actions: { actions: unknown[] } } };
			}
		).createUpdateRestartSession(state);

		expect(queue.actions.actions).toEqual([]);
		live.cleanup();
	});

	it("#208 idle eviction stays blocked after terminal failure of a recovered prefix", async () => {
		const { live, state } = await liveFixture();
		Object.assign(state.runtime, { diagnostics: [] });
		const { session } = live;
		const notice = {
			role: "custom" as const,
			customType: "saved",
			content: "saved context",
			display: false,
			timestamp: 1,
		};
		try {
			session.restorePendingNextTurnMessages([notice]);
			Object.assign(session.agent.state, { isStreaming: true });
			try {
				await session.prompt("failing turn", { streamingBehavior: "followUp", agentMessageId: "failing" });
			} finally {
				Object.assign(session.agent.state, { isStreaming: false });
			}
			const failure = new Error("dispatch failed");
			vi.spyOn(session.agent, "prompt").mockRejectedValueOnce(failure);
			const failed = expect(session.waitForAgentMessagePromptCompletion("failing")).rejects.toBe(failure);
			session.resumeQueuedWork();
			await failed;
			await session.waitForIdle();
			const summary = summaryForActiveSession(state);
			expect(summary).toMatchObject({ hasRecoveredNextTurnContext: true, isSessionActive: false, messageCount: 0 });
			expect(isEvictableEmptySessionSummary(summary)).toBe(false);
			expect(isEvictableEmptySessionSummary({ ...summary, hasRecoveredNextTurnContext: false })).toBe(true);
		} finally {
			await live.cleanup();
		}
	});

	it.each(["_autoRefineOperations", "_refinePlanInFlight", "_serializedPlanInFlight"] as const)(
		"#887 the session summary shows a background refinement (%s)",
		async (field) => {
			const { live, state } = await liveFixture();
			try {
				Object.assign(state.runtime, { diagnostics: [] });
				const session = live.session as unknown as Record<string, unknown>;
				const before = summaryForActiveSession(state);
				expect(before.unloadBlocker).toBeNull();
				const running = Promise.resolve();
				const operations = session._autoRefineOperations as Set<Promise<void>>;
				if (field === "_autoRefineOperations") operations.add(running);
				else session[field] = running;
				const during = summaryForActiveSession(state);
				expect(during).toMatchObject({
					unloadBlocker: expect.stringContaining("A refinement is running"),
					isSessionActive: false,
				});
				// The roster gets no update when it ends, so it never carries this.
				expect(workerRosterEntryFromSummary(during).summary).not.toHaveProperty("unloadBlocker");
				operations.clear();
				session[field] = field === "_autoRefineOperations" ? operations : undefined;
				expect(summaryForActiveSession(state).unloadBlocker).toBeNull();
			} finally {
				await live.cleanup();
			}
		},
	);

	it("#887 the session summary shows autonomous mode, but only for the main session", async () => {
		const { live, state } = await liveFixture();
		try {
			Object.assign(state.runtime, { diagnostics: [] });
			live.session.sessionManager.appendMessage(fauxAssistantMessage("saved reply"));
			const blocker = () => summaryForActiveSession(state).unloadBlocker;
			await live.session.prompt("/autonomous on");
			expect(state.runtime.metadata?.kind).toBe("subagent");
			expect(blocker()).toBeNull();
			Object.assign(state.runtime, { metadata: { kind: "top-level", createdAt: 1 } });
			expect(blocker()).toContain("/autonomous off");
			await live.session.prompt("/autonomous off");
			expect(blocker()).toBeNull();
		} finally {
			await live.cleanup();
		}
	});

	it.each(["top-level", "subagent"])("#887 blocks a pending extension note on a %s session", async (kind) => {
		const { live, state } = await liveFixture();
		try {
			Object.assign(state.runtime, { diagnostics: [], metadata: { kind, createdAt: 1 } });
			live.session.sessionManager.appendMessage(fauxAssistantMessage("saved reply"));
			const notice = { customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE, content: "restored", display: false };
			await live.session.sendCustomMessage(notice, { deliverAs: "nextTurn" });
			expect(JSON.parse(JSON.stringify(summaryForActiveSession(state)))).toMatchObject({ unloadBlocker: null });
			const note = { customType: "extension-note", content: "pending", display: false };
			await live.session.sendCustomMessage(note, { deliverAs: "nextTurn" });
			expect(summaryForActiveSession(state).unloadBlocker).toContain("next turn");
			expect(live.session.getNextTurnRecoverySnapshot().recovered).toMatchObject([note]);
		} finally {
			await live.cleanup();
		}
	});

	it("#178 carries ordinary notices through two updates without pinning them", async () => {
		const first = await liveFixture();
		const notice = {
			customType: IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
			content: "[python-state-restored]",
			display: false,
		};
		let source = first;
		try {
			await first.live.session.sendCustomMessage(notice, { deliverAs: "nextTurn" });
			for (const id of ["first-update", "second-update"]) {
				const successor = await liveFixture();
				try {
					const internals = source.h.internals as unknown as {
						createUpdateRestartSession(state: ActiveSessionState): {
							queue: { nextTurn: unknown[]; ordinaryNextTurn?: unknown[] };
						};
					};
					const { queue } = internals.createUpdateRestartSession(source.state);
					await successor.h.internals.handleLine(
						successor.h.client,
						JSON.stringify({
							id,
							type: "stage_next_turn",
							activeSessionId: successor.state.activeSessionId,
							messages: queue.nextTurn,
							ordinaryMessages: queue.ordinaryNextTurn,
						}),
					);
					await successor.live.session.restoreSessionActions({ formatVersion: 1, actions: [] });
					expect(successor.live.session.hasRecoveredNextTurnContext).toBe(false);
					expect(successor.live.session.getPendingNextTurnMessageSnapshots()).toEqual(
						first.live.session.getPendingNextTurnMessageSnapshots(),
					);
					if (source !== first) await source.live.cleanup();
					source = successor;
				} catch (error) {
					await successor.live.cleanup();
					throw error;
				}
			}
			await source.live.session.prompt("next");
			expect(
				source.live.session.messages.filter(
					(message) => message.role === "custom" && message.customType === notice.customType,
				),
			).toHaveLength(1);
		} finally {
			if (source !== first) await source.live.cleanup();
			await first.live.cleanup();
		}
	});

	it("#178 pins deferred RLM terminal context after a refused action restore", async () => {
		const source = await liveFixture();
		const pause = source.live.session.acquireSessionInputPause();
		try {
			const notice = createRlmChildTerminalNoticeMessage({
				kind: "cancelled",
				childId: "child",
				sessionName: "child",
			});
			await (
				source.live.session as unknown as {
					_deferRlmTerminalNotice(message: typeof notice): Promise<void>;
				}
			)._deferRlmTerminalNotice(notice);
			expect(source.live.session.getPendingNextTurnMessageSnapshots()).toEqual([notice]);
			const internals = source.h.internals as unknown as {
				createUpdateRestartSession(state: ActiveSessionState): {
					queue: { nextTurn: unknown[]; ordinaryNextTurn?: unknown[] };
				};
			};
			const { queue } = internals.createUpdateRestartSession(source.state);
			const successor = await liveFixture();
			try {
				await successor.h.internals.handleLine(
					successor.h.client,
					JSON.stringify({
						id: "stage-terminal",
						type: "stage_next_turn",
						activeSessionId: successor.state.activeSessionId,
						messages: queue.nextTurn,
						ordinaryMessages: queue.ordinaryNextTurn,
					}),
				);
				expect(successor.h.frames().find((frame) => frame.id === "stage-terminal")).toMatchObject({
					success: true,
				});
				await expect(
					successor.live.session.restoreSessionActions({ formatVersion: 0 as 1, actions: [] }),
				).rejects.toThrow("Unsupported session action recovery format version");
				expect(successor.live.session.getPendingNextTurnMessageSnapshots()).toEqual([notice]);
				expect(successor.live.session.hasRecoveredNextTurnContext).toBe(true);
			} finally {
				await successor.live.cleanup();
			}
		} finally {
			await source.live.cleanup();
			pause.release();
		}
	});

	it("#178 runs the coordinator continuation before a restored user follow-up", async () => {
		const source = await liveFixture();
		const successor = await liveFixture({}, false, ["staged_next_turn_recovery", "session_input_admission"]);
		try {
			Object.assign(source.live.session.agent.state, { isStreaming: true });
			await source.live.session.prompt("saved follow-up", { streamingBehavior: "followUp" });
			const snapshot = source.live.session.getSessionActionRecoverySnapshot();
			Object.assign(source.live.session.agent.state, { isStreaming: false });
			const { live, h, state } = successor;
			live.session.stagePendingNextTurnMessages([
				{ role: "custom", customType: "saved", content: "saved context", display: false, timestamp: 1 },
			]);
			await live.session.restoreSessionActions(snapshot);
			await new Promise<void>((resolve) => setImmediate(resolve));
			await h.internals.handleLine(
				h.client,
				JSON.stringify({
					id: "continuation",
					type: "prompt",
					activeSessionId: state.activeSessionId,
					message: "continue",
					recoveryContinuation: true,
					expandPromptTemplates: false,
				}),
			);
			await live.session.waitForIdle();
			expect(h.frames().find((frame) => frame.id === "continuation")).toMatchObject({ success: true });
			expect(
				live.session.messages.filter((message) => message.role === "user").map((message) => message.content),
			).toEqual([[{ type: "text", text: "continue" }], [{ type: "text", text: "saved follow-up" }]]);
		} finally {
			Object.assign(source.live.session.agent.state, { isStreaming: false });
			await source.live.cleanup();
			await successor.live.cleanup();
		}
	});

	it("#178 releases staged context through the worker dispatch without duplicate delivery", async () => {
		const { live, h, state } = await liveFixture();
		try {
			const notice = {
				role: "custom" as const,
				customType: "saved",
				content: "recovered",
				display: false,
				timestamp: 1,
			};
			live.session.stagePendingNextTurnMessages([notice]);
			for (const id of ["release", "repeat"]) {
				await h.internals.handleLine(
					h.client,
					JSON.stringify({ id, type: "release_next_turn", activeSessionId: state.activeSessionId }),
				);
				expect(h.frames().find((frame) => frame.type === "response" && frame.id === id)).toMatchObject({
					success: true,
				});
			}
			await live.session.prompt("next");
			await live.session.waitForIdle();
			expect(
				live.session.messages.filter((message) => message.role === "custom" && message.customType === "saved"),
			).toEqual([notice]);
		} finally {
			await live.cleanup();
		}
	});

	it.each(["restore_next_turn", "stage_next_turn"] as const)(
		"#178 publishes pending context after %s",
		async (type) => {
			const { live, h, state } = await liveFixture();
			Object.assign(state.runtime, { diagnostics: [] });
			Reflect.deleteProperty(h.internals, "scheduleRosterFlush");
			const worker = h.internals as unknown as { clients: Set<DaemonSocketClient>; flushRoster(): void };
			worker.clients.add(h.client);
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setImmediate", "clearImmediate"] });
			try {
				worker.flushRoster();
				h.written.length = 0;
				await h.internals.handleLine(
					h.client,
					JSON.stringify({
						id: "pending",
						type,
						activeSessionId: state.activeSessionId,
						messages: [{ role: "custom", customType: "saved", content: "context", display: false, timestamp: 1 }],
					}),
				);
				expect(h.frames().find((frame) => frame.type === "response")).toMatchObject({ success: true });
				await vi.advanceTimersByTimeAsync(250);
				const entries = h
					.frames()
					.filter((frame) => frame.type === "roster_delta")
					.flatMap((frame) => frame.entries);
				expect(entries).toEqual([
					expect.objectContaining({
						summary: expect.objectContaining({ hasRecoveredNextTurnContext: true, isSessionActive: false }),
					}),
				]);
			} finally {
				vi.useRealTimers();
				await live.cleanup();
			}
		},
	);

	it("lists deferred forms and ages for a legacy tray subscriber and publishes open and dismiss counts", async () => {
		const { live, h, state } = await liveFixture();
		Object.assign(state.runtime, { diagnostics: [] });
		const { session, sessionManager: manager } = live;
		const daemon = h.internals as unknown as {
			broadcastToSession(state: ActiveSessionState, event: DaemonOutbound): void;
		};
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "deferred_questionnaires_changed") {
				daemon.broadcastToSession(state, { type: "session_event", activeSessionId: "target", event });
			}
		});
		try {
			const deferred = {
				questions: [{ id: "scope", label: "Scope", prompt: "Choose scope", options: [], allowOther: true }],
				answers: [],
				cancelled: false,
				deferred: true,
			};
			const opened = parseCommittedQuestionnaire(deferred);
			if (opened?.status !== "opened") throw new Error("Expected open form fixture");
			const send = async (command: Record<string, unknown>) => {
				h.written.length = 0;
				await h.internals.handleLine(
					h.client,
					JSON.stringify({ id: "questions", activeSessionId: "target", ...command }),
				);
				return h.frames().find((message) => message.type === "response");
			};
			const list = () => send({ type: "list_deferred_questionnaires" });
			const counts = () =>
				h
					.frames()
					.flatMap((message) =>
						message.type === "session_event" && message.event.type === "deferred_questionnaires_changed"
							? [message.event.count]
							: [],
					);
			const subscribed = await send({ type: "worker_subscribe", capabilities: ["deferred_questionnaires"] });
			expect(subscribed, subscribed?.error).toMatchObject({ success: true });
			expect(await list()).toMatchObject({ success: true, data: { forms: [] } });
			const askId = manager.appendMessage(
				fauxAssistantMessage(
					[
						{ type: "text", text: "Earlier assistant text." },
						{ type: "text", text: "We need the scope to estimate the work." },
						fauxToolCall("questionnaire", {}, { id: "questionnaire-call" }),
						{ type: "text", text: "Text after the call." },
					],
					{ stopReason: "toolUse" },
				),
			);
			const host = session as unknown as { _processAgentEvent(event: AgentEvent): Promise<void> };
			await host._processAgentEvent({
				type: "message_end",
				message: {
					role: "toolResult",
					toolName: "questionnaire",
					toolCallId: "questionnaire-call",
					isError: false,
					content: [],
					details: deferred,
					timestamp: Date.now(),
				},
			});
			expect(counts()).toEqual([1]);
			const openedId = manager.getLeafId();
			const listed = await list();
			// Revisions 40 and 41 opt in with this same capability. Their original fields still work.
			expect(listed?.success).toBe(true);
			expect(listed?.data).toEqual({
				sessionId: session.sessionId,
				leafId: openedId,
				forms: [
					{
						openedId,
						formKey: opened.formKey,
						questions: opened.questions,
						completed: 0,
						context: { askedAt: manager.getEntry(askId)?.timestamp },
					},
				],
			});
			const resolve = (resolution: string) =>
				send({
					type: "resolve_deferred_questionnaire",
					request: { sessionId: session.sessionId, leafId: openedId, openedId, resolution },
				});
			const entries = manager.getEntries();
			expect(await resolve("cancelled")).toMatchObject({
				success: false,
				error: "Invalid deferred questionnaire resolution",
			});
			expect(manager.getEntries()).toEqual(entries);
			expect(await resolve("dismissed")).toMatchObject({ success: true });
			expect(counts()).toEqual([0]);
			expect(await list()).toMatchObject({ success: true, data: { forms: [] } });
		} finally {
			unsubscribe();
			live.cleanup();
		}
	});

	it.each([
		["marked", { canWait: true }, true],
		["unmarked", {}, false],
		["reply", { canWait: true, replyTo: "agentmsg_original" }, true],
	] as const)("can-wait switch leaves native %s delivery steering", async (_name, scheduling, fallback) => {
		const fixture = await liveFixture({}, true);
		const { live, started, release } = fixture;
		const h = harness();
		await h.authenticate("native");
		h.internals.sessions.set("target", fixture.state);
		writeFileSync(join(h.root, "settings.json"), JSON.stringify({ agentMessageCanWait: false }));
		const native = h.internals as unknown as {
			sendAgentSessionMessage(options: object): Promise<AgentSessionMessageReceipt>;
		};
		live.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("complete"),
		]);
		const running = live.session.prompt("original work");
		try {
			await started.promise;
			const receipt = await native.sendAgentSessionMessage({
				targetSelector: "target",
				message: "native update",
				origin: "cli",
				...scheduling,
			});
			expect(receipt).toMatchObject({ deliveryStatus: "queued", deliveryMode: "steer" });
			if (fallback) expect(receipt.schedulingFallback).toBe("steer");
			else expect(receipt).not.toHaveProperty("schedulingFallback");
			expect(live.session.queuedActionCount).toBe(1);
			release.resolve();
			await running;
			expect(
				live.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message"),
			).toHaveLength(1);
		} finally {
			release.resolve();
			await running;
			live.cleanup();
		}
	});

	it.each(["supported", "unsupported", "parent", "child", "reply"] as const)(
		"defers supported busy follow-ups, with safe control and old-peer overrides (%s)",
		async (policy) => {
			const {
				live,
				h,
				started,
				release: released,
				receive,
			} = await liveFixture({}, true, policy === "unsupported" ? [] : ["mesh_follow_up"]);
			live.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("original complete"),
				fauxAssistantMessage("follow-up complete"),
			]);
			const running = live.session.prompt("original work");
			try {
				await started.promise;
				const listeners = h.socket.listenerCount("close");
				const command = {
					message: "routine update",
					canWait: true,
					...(policy === "reply" ? { replyTo: "original" } : {}),
					...(policy === "parent" || policy === "child" ? { fromRelationship: policy } : {}),
					cotal: { id: "held", deliveryCount: 1, attemptToken: "first" },
				} as const;
				await receive(command);
				if (policy !== "supported") {
					expect(h.frames().at(-1)).toMatchObject({
						success: true,
						data: { deliveryStatus: "queued", deliveryMode: "steer", schedulingFallback: "steer" },
					});
					expect(live.session.queuedActionCount).toBe(1);
					released.resolve();
					await running;
					expect(h.frames()).toContainEqual({
						type: "agent_message_persisted",
						cotalId: "held",
						attemptToken: "first",
					});
					return;
				}
				expect(h.frames().at(-1)).toMatchObject({
					success: true,
					data: { status: "deferred", reason: "run_active" },
				});
				expect(h.socket.listenerCount("close")).toBe(listeners);
				expect(live.session.queuedActionCount).toBe(0);
				expect(JSON.stringify(live.session.messages)).not.toContain("routine update");
				released.resolve();
				await running;
				await receive({
					...command,
					cotal: { ...command.cotal, attemptToken: "second" },
				});
				await live.session.waitForAgentMessagePromptCompletion("agentmsg_held");
				expect(h.frames()).toContainEqual({
					type: "agent_message_persisted",
					cotalId: "held",
					attemptToken: "second",
				});
				expect(
					live.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message"),
				).toHaveLength(1);
			} finally {
				released.resolve();
				await running;
				live.cleanup();
			}
		},
	);

	it.each(["user-stop", "user-stop-then-non-user-abort", "non-user-abort"] as const)(
		"F36 respects the held FYI recipient's %s suspension",
		async (cause) => {
			const userStop = cause !== "non-user-abort";
			const { live, h, started, release, receive } = await liveFixture(
				userStop
					? {
							tools: [
								{
									name: "ipython",
									label: "Unused ipython",
									description: "Fixture",
									parameters: Type.Object({}),
									execute: async () => {
										throw new Error("Unexpected kernel call");
									},
								},
							],
						}
					: {},
				userStop,
			);
			try {
				if (userStop) {
					live.session.setMeshFollowUpPending(true);
					live.setResponses([
						fauxAssistantMessage(
							JSON.stringify({
								criteria: [{ id: "verify", kind: "artifact", path: "result" }],
								exclusions: [],
								stopAndAsk: [],
							}),
						),
						fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
					]);
					await live.session.promptFromGoalEditor("/goal original goal", undefined, {
						editor: async () =>
							JSON.stringify({ objective: "original goal", doneCondition: "result exists", maxTurns: 2 }),
						confirm: async () => true,
						notify: () => {},
					});
					await started.promise;
					const stopping = live.session.abort({ userStop: true });
					release.resolve();
					await stopping;
					live.session.setMeshFollowUpPending(false);
				} else await live.session.abort({ userStop: false });
				if (cause === "user-stop-then-non-user-abort") await live.session.abort({ userStop: false });
				const runs = live.eventsOfType("agent_start").length;
				live.setResponses([fauxAssistantMessage("FYI handled")]);
				await receive({
					message: "held stop FYI",
					canWait: true,
					cotal: { id: "stop-held", deliveryCount: 1, attemptToken: "stop-attempt" },
				});
				if (userStop) {
					await live.session.waitForSessionInputIdle();
					expect(
						h
							.frames()
							.filter((frame) => frame.command === "worker_deliver_message")
							.at(-1),
					).toMatchObject({
						data: { deliveryStatus: "queued" },
					});
					expect(live.eventsOfType("agent_start")).toHaveLength(runs);
					expect(live.session.goalState).toMatchObject({
						status: "paused",
						lastReason: GOAL_USER_STOP_PAUSE_REASON,
						continuationsUsed: 0,
					});
					expect(live.session.hasQueuedAgentMessage("agentmsg_stop-held")).toBe(true);
					await live.session.promptFromGoalEditor("/goal clear");
				}
				await live.session.waitForAgentMessagePromptCompletion("agentmsg_stop-held");
				await live.session.waitForSessionInputIdle();
				expect(live.eventsOfType("agent_start")).toHaveLength(runs + 1);
				expect(
					live.session.messages.filter(
						(message) => message.role === "custom" && message.customType === "agent_message",
					),
				).toHaveLength(1);
				if (cause === "user-stop") {
					await live.session.abort({ userStop: false });
					live.setResponses([fauxAssistantMessage("FYI after user resume")]);
					await receive({
						message: "next held FYI",
						canWait: true,
						cotal: { id: "after-user-resume", deliveryCount: 1, attemptToken: "resume-attempt" },
					});
					await live.session.waitForSessionInputIdle();
					expect(live.eventsOfType("agent_start")).toHaveLength(runs + 2);
				}
			} finally {
				release.resolve();
				live.cleanup();
			}
		},
	);

	function checkpointGate() {
		const entered = createDeferred();
		const released = createDeferred();
		async function hold<T>(result: T): Promise<T> {
			entered.resolve();
			await released.promise;
			return result;
		}
		return { entered: entered.promise, released, hold };
	}

	async function seedBranch(live: Harness): Promise<void> {
		live.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await live.session.prompt("one");
		await live.session.prompt("two");
	}

	function runAutoCompaction(session: AgentSession): Promise<"retry" | "no-retry" | "stopped"> {
		const internal = session as unknown as {
			_runAutoCompaction(reason: "threshold", retry: boolean): Promise<"retry" | "no-retry" | "stopped">;
		};
		return internal._runAutoCompaction("threshold", false);
	}

	it.each(["streaming", "manual", "auto", "branch", "retry", "bash", "user-bash", "queued", "active"] as const)(
		"F17 defers during %s and signals its native busy clear",
		async (cause) => {
			const gate = checkpointGate();
			const { live, h, receive, started, release } = await liveFixture(
				{
					settings: { compaction: { keepRecentTokens: 1 } },
					extensionFactories: [
						(pi) => {
							pi.on("session_before_compact", () => gate.hold({ cancel: true }));
							pi.on("session_before_tree", () => gate.hold({ cancel: true }));
							pi.on("user_bash", () =>
								gate.hold({ result: { output: "", exitCode: 0, cancelled: false, truncated: false } }),
							);
							if (cause === "active") pi.on("before_agent_start", () => gate.hold(undefined));
						},
					],
				},
				cause === "streaming",
			);
			const { session } = live;
			const entered = cause === "streaming" ? started.promise : gate.entered;
			const released = cause === "streaming" ? release : gate.released;
			const busy = () => h.internals.meshRecipientBusy(session);
			const checkpoints: boolean[] = [];
			const unsubscribe = session.subscribeSessionInputCheckpoint(() => checkpoints.push(busy()));
			const pause = cause === "queued" ? session.acquireQueuedWorkPause() : undefined;
			const start = {
				streaming: () => session.agent.prompt("work"),
				manual: () => expect(session.compact()).rejects.toThrow("Compaction cancelled"),
				auto: () => runAutoCompaction(session),
				branch: () => session.navigateTree(live.sessionManager.getTree()[0].entry.id, { summarize: true }),
				retry: async () => {
					Object.assign(session, { _retryPromise: released.promise, _retryResolve: () => {} });
					await gate.hold(undefined);
					session.abortRetry();
				},
				bash: () =>
					session.executeBash("work", undefined, { operations: { exec: () => gate.hold({ exitCode: 0 }) } }),
				"user-bash": () => session.runUserBash("work"),
				queued: async () => {
					await session.followUp("queued");
					await gate.hold(undefined);
					session.clearQueue();
				},
				active: async () => {
					await session.followUp("work", undefined, { resumeIfIdle: true });
					await session.waitForIdle();
				},
			};
			let running: Promise<unknown> | undefined;
			try {
				expect(session.hasPendingAdmissionWaiters).toBe(false);
				if (cause === "manual" || cause === "auto" || cause === "branch") await seedBranch(live);
				live.setResponses([
					...(cause === "streaming"
						? [fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]
						: []),
					fauxAssistantMessage("done"),
				]);
				running = start[cause]();
				await entered;
				expect(busy()).toBe(true);
				checkpoints.length = 0;
				const actions = session.unfinishedActionCount;
				const command = {
					message: "checkpoint FYI",
					canWait: true,
					cotal: { id: "checkpoint", deliveryCount: 1, attemptToken: "first" },
				};
				await receive(command);
				expect(h.frames().at(-1)).toMatchObject({
					success: true,
					data: { status: "deferred", reason: "run_active" },
				});
				expect(h.socket.listenerCount("close")).toBe(0);
				expect(session.unfinishedActionCount).toBe(actions);
				released.resolve();
				await running;
				expect(busy()).toBe(false);
				expect(checkpoints).toContain(false);
				unsubscribe();
				const count = checkpoints.length;
				pause?.release();
				session.acquireQueuedWorkPause().release();
				expect(checkpoints).toHaveLength(count);
				const completed = session.waitForAgentMessagePromptCompletion("agentmsg_checkpoint");
				live.setResponses([fauxAssistantMessage("follow-up complete")]);
				await receive({ ...command, cotal: { ...command.cotal, attemptToken: "idle" } });
				await completed;
				expect(h.frames()).toContainEqual({
					type: "agent_message_persisted",
					cotalId: "checkpoint",
					attemptToken: "idle",
				});
			} finally {
				released.resolve();
				await running;
				pause?.release();
				unsubscribe();
				live.cleanup();
			}
		},
	);

	it.each(["preflight", "commit", "busy-flush", "navigate-tree", "F31-new-session"] as const)(
		"F14/F17 releases a held offer after busy and idle coalesce (%s)",
		async (phase) => {
			const summary = checkpointGate();
			const { live, h, state } = await liveFixture({
				extensionFactories: [
					(pi) => pi.on("session_before_tree", () => summary.hold({ summary: { summary: "branch summary" } })),
				],
			});
			let navigation: Promise<void> | undefined;
			let swappedRuntime: AgentSessionRuntime | undefined;
			let reopened: Harness | undefined;
			if (phase === "F31-new-session") {
				swappedRuntime = new AgentSessionRuntime(
					live.session,
					makeRuntimeServices(live.tempDir, live.tempDir),
					async (options) =>
						({
							session: new AgentSession({
								agent: new Agent({
									initialState: { model: live.getModel(), systemPrompt: "Test", messages: [] },
									convertToLlm,
								}),
								sessionManager: options.sessionManager,
								settingsManager: live.settingsManager,
								cwd: live.tempDir,
								modelRegistry: live.session.modelRegistry,
								resourceLoader: live.session.resourceLoader,
							}),
							services: makeRuntimeServices(live.tempDir, live.tempDir),
							diagnostics: [],
						}) as never,
				);
				state.runtime = swappedRuntime;
			} else Object.assign(state.runtime, { diagnostics: [] });
			const worker = h.internals as unknown as {
				clients: Set<DaemonSocketClient>;
				observeRosterEvent(state: ActiveSessionState, message: unknown): void;
				flushRoster(): void;
			};
			Reflect.deleteProperty(h.internals, "scheduleRosterFlush");
			worker.clients.add(h.client);
			const brokerMocks = (["start", "stop", "provisionDmInbox", "provisionDlvInbox", "reissueAcl"] as const).map(
				(method) => vi.spyOn(CotalEndpoint.prototype, method).mockResolvedValue(undefined),
			);
			const meshRoot = join(live.tempDir, "mesh");
			mkdirSync(meshRoot);
			writeFileSync(join(meshRoot, "mesh.json"), JSON.stringify({ space: "prime", server: "nats://127.0.0.1:1" }));
			writeFileSync(join(meshRoot, "signer.json"), JSON.stringify(stripSpaceAuth(await createSpaceAuth("prime"))), {
				mode: 0o600,
			});
			const mesh = new MeshEndpoints({
				meshRoot,
				homeSocket: "home",
				log: vi.fn(),
				isCurrentRecipient: (recipient) => recipient === h.client && !h.socket.destroyed,
				handoff: async (record, _message, count, bind, _open, token) => {
					bind(h.client);
					await h.internals.receiveMeshMessage(h.client, {
						type: "worker_deliver_message",
						targetActiveSessionId: record.sessionId,
						sender: { sessionName: "peer" },
						message: "coalesced FYI",
						canWait: true,
						cotal: { id: "coalesced", deliveryCount: count, attemptToken: token },
					});
					const response = h
						.frames()
						.filter((frame) => frame.command === "worker_deliver_message")
						.at(-1);
					return response.data.status === "deferred" ? response.data : undefined;
				},
			});
			const supervisor = new DaemonSupervisor(join(h.root, "supervisor.sock"), {
				defaultSessionConfig: { agentDir: h.root, cwd: h.root },
			});
			const sup = supervisor as unknown as {
				mesh: MeshEndpoints;
				writeRosterEntry(entry: unknown, worker: undefined, status: undefined, enroll: boolean): unknown;
				cleanupSupervisorResources(): Promise<void>;
			};
			sup.mesh = mesh;
			const write = h.socket.write;
			h.socket.write = (data) => {
				const accepted = write(data);
				const frame = h.frames().at(-1);
				if (frame?.type === "roster_delta")
					for (const entry of frame.entries) sup.writeRosterEntry(entry, undefined, undefined, false);
				if (frame?.type === "agent_message_persisted")
					mesh.confirmPersisted(frame.cotalId, h.client, frame.attemptToken);
				return accepted;
			};
			const busy =
				phase === "navigate-tree"
					? undefined
					: vi.spyOn(live.session, "isCompacting", "get").mockReturnValue(false);
			const event = (type: string) => worker.observeRosterEvent(state, { type: "session_event", event: { type } });
			const originalAccept = live.session.acceptAgentMessagePrompt.bind(live.session);
			const admission = vi
				.spyOn(live.session, "acceptAgentMessagePrompt")
				.mockImplementationOnce((text, options) => {
					if (phase === "commit") {
						busy?.mockReturnValue(true);
						event("compaction_start");
					}
					return originalAccept(text, options);
				});
			try {
				if (phase === "navigate-tree") {
					await seedBranch(live);
					Object.assign(state.runtime, {
						setRuntimeEnvScope: () => {},
						setSubagentRuntimeHost: () => {},
						setRebindSession: () => {},
					});
					await bindActiveSessionState(state, {
						broadcast: (target, message) => worker.observeRosterEvent(target, message),
						sessionInputCheckpointChanged: (target) => h.internals.scheduleRosterFlush(target),
						shutdown: () => {},
					});
				}
				live.sessionManager.flushNow();
				await mesh.enroll(live.session.sessionId, live.session.sessionFile!);
				const holder = (
					mesh as unknown as {
						sessions: Map<string, { endpoint: CotalEndpoint; handoff?: Promise<void>; queue: unknown[] }>;
					}
				).sessions.get(live.session.sessionId)!;
				const endpoint = holder.endpoint;
				vi.useFakeTimers({
					toFake:
						phase === "F31-new-session"
							? ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"]
							: ["Date", "setTimeout", "clearTimeout"],
				});
				event("compaction_end");
				await vi.advanceTimersByTimeAsync(0);
				const baseline = h.frames().filter((frame) => frame.type === "roster_delta");
				expect(baseline).toHaveLength(1);
				busy?.mockReturnValue(true);
				event("compaction_start");
				busy?.mockReturnValue(false);
				event("compaction_end");
				await vi.advanceTimersByTimeAsync(250);
				expect(h.frames().filter((frame) => frame.type === "roster_delta")).toHaveLength(1);
				if (phase === "navigate-tree") {
					navigation = h.internals.handleLine(
						h.client,
						JSON.stringify({
							id: "navigate",
							type: "navigate_tree",
							activeSessionId: "target",
							targetId: live.sessionManager.getTree()[0].entry.id,
							summarize: true,
						}),
					);
					await Promise.race([
						summary.entered,
						navigation.then(() => {
							throw new Error("navigate_tree completed before branch summary started");
						}),
					]);
					expect(live.session.isCompacting).toBe(true);
				} else if (phase !== "commit") {
					busy?.mockReturnValue(true);
					event("compaction_start");
				}
				const ack = vi.fn();
				let completed =
					phase === "F31-new-session"
						? undefined
						: live.session.waitForAgentMessagePromptCompletion("agentmsg_coalesced");
				live.setResponses([fauxAssistantMessage("follow-up complete")]);
				endpoint.emit(
					"message",
					{
						id: "coalesced",
						ts: 0,
						space: "prime",
						from: { id: "local.peer", name: "peer" },
						to: "local.recipient",
						parts: [
							{ kind: "text", text: AGENT_MESSAGE_CAN_WAIT_HEADER },
							{ kind: "text", text: "coalesced FYI" },
						],
					},
					{
						durable: true,
						ack,
						nak: vi.fn(),
						...(phase === "F31-new-session"
							? { redelivery: { deliveryCount: 1, ackWaitMs: 3000, working: vi.fn() } }
							: {}),
					},
					{ kind: "dm" },
				);
				await holder.handoff;
				expect(
					h
						.frames()
						.filter((frame) => frame.command === "worker_deliver_message")
						.at(-1)?.data.status,
				).toBe("deferred");
				if (phase === "busy-flush" || phase === "navigate-tree") {
					await vi.advanceTimersByTimeAsync(250);
					await holder.handoff;
					await vi.advanceTimersByTimeAsync(250);
					await holder.handoff;
					expect(holder.queue).toHaveLength(1);
					expect(ack).not.toHaveBeenCalled();
				}
				if (phase === "F31-new-session") {
					busy?.mockRestore();
					await h.internals.handleLine(
						h.client,
						JSON.stringify({ id: "swap", type: "new_session", activeSessionId: "target" }),
					);
					expect(h.frames().at(-1)).toMatchObject({ command: "new_session", success: true });
					expect(state.runtime.session.sessionId).not.toBe(live.session.sessionId);
					reopened = await createHarness({ existingSessionFile: live.session.sessionFile });
					const oldState = makeState("old-recipient");
					oldState.runtime = { ...oldState.runtime, session: reopened.session } as ActiveSessionState["runtime"];
					Object.assign(oldState.runtime, { diagnostics: [] });
					h.internals.sessions.set(oldState.activeSessionId, oldState);
					expect(reopened.session.sessionId).toBe(live.session.sessionId);
					reopened.setResponses([fauxAssistantMessage("old recipient handled FYI")]);
					completed = reopened.session.waitForAgentMessagePromptCompletion("agentmsg_coalesced");
					await vi.advanceTimersByTimeAsync(999);
					expect(holder.queue).toHaveLength(1);
					expect(ack).not.toHaveBeenCalled();
					await vi.advanceTimersByTimeAsync(1);
					expect(holder.queue).toHaveLength(0);
				} else if (navigation) {
					summary.released.resolve();
					await navigation;
				} else {
					busy?.mockReturnValue(false);
					event("compaction_end");
				}
				await vi.advanceTimersByTimeAsync(250);
				expect(holder.queue).toHaveLength(0);
				await holder.handoff;
				await completed;
				expect(ack).toHaveBeenCalledTimes(1);
				const recipient = reopened?.session ?? live.session;
				expect(recipient.messages).toContainEqual(
					expect.objectContaining({
						customType: "agent_message",
						details: expect.objectContaining({
							message: "coalesced FYI",
							deliveryMode: "follow_up",
							target: expect.objectContaining({ sessionId: live.session.sessionId }),
						}),
					}),
				);
				if (phase === "F31-new-session") {
					expect(state.runtime.session.messages).not.toContainEqual(
						expect.objectContaining({ customType: "agent_message" }),
					);
					expect(
						recipient.sessionManager
							.getEntries()
							.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message"),
					).toHaveLength(1);
				}
				worker.flushRoster();
				const frames = h.frames().length;
				worker.flushRoster();
				expect(h.frames()).toHaveLength(frames);
			} finally {
				summary.released.resolve();
				await navigation;
				state.unsubscribe?.();
				busy?.mockRestore();
				admission.mockRestore();
				vi.useRealTimers();
				await sup.cleanupSupervisorResources();
				await swappedRuntime?.dispose();
				reopened?.cleanup();
				live.cleanup();
				for (const mock of brokerMocks) mock.mockRestore();
			}
		},
	);

	it.each(["busy", "replacement"] as const)("revalidates a marked offer at atomic admission (%s)", async (race) => {
		const { live, h, state, receive } = await liveFixture();
		const fence = createDeferred();
		Object.assign(live.session, { _sessionActionCommitTail: fence.promise });
		const observers = vi.spyOn(live.sessionManager, "onPersist");
		const entered = createDeferred();
		const originalAccept = live.session.acceptAgentMessagePrompt.bind(live.session);
		const admission = vi.spyOn(live.session, "acceptAgentMessagePrompt").mockImplementation((text, options) => {
			const accepting = originalAccept(text, options);
			entered.resolve();
			return accepting;
		});
		const accepting = receive({
			message: "race FYI",
			canWait: true,
			cotal: { id: "race", deliveryCount: 1, attemptToken: "race-attempt" },
		});
		const result = race === "replacement" ? expect(accepting).rejects.toThrow("Target session changed") : accepting;
		try {
			await entered.promise;
			expect(live.session.hasPendingAdmissionWaiters).toBe(true);
			if (race === "busy") Object.assign(live.session.agent.state, { isStreaming: true });
			else
				state.runtime = { ...state.runtime, session: Object.create(live.session) } as ActiveSessionState["runtime"];
			fence.resolve();
			await result;
			if (race === "busy")
				expect(h.frames().at(-1)).toMatchObject({
					success: true,
					data: { status: "deferred", reason: "run_active" },
				});
			expect(observers).not.toHaveBeenCalled();
			expect(live.session.queuedActionCount).toBe(0);
			expect(live.sessionManager.getEntries().filter((entry) => entry.type === "custom_message")).toHaveLength(0);
		} finally {
			Object.assign(live.session.agent.state, { isStreaming: false });
			fence.resolve();
			await Promise.allSettled([accepting]);
			observers.mockRestore();
			admission.mockRestore();
			live.cleanup();
		}
	});

	it.each(["complete", "failed receipt", "clear", "disconnect", "dispose"] as const)(
		"#180 keeps one same-ID observer group (%s)",
		async (ending) => {
			const { live, h, started, release, receive } = await liveFixture({}, true);
			const listeners = (live.sessionManager as unknown as { persistListeners: Set<unknown> }).persistListeners;
			const ids = (h.internals as unknown as { meshMessageIds: WeakMap<AgentSession, Set<string>> }).meshMessageIds;
			const id = "agentmsg_retry";
			live.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const running = live.session.prompt("original");
			try {
				await started.promise;
				const baseline = listeners.size;
				const register = vi.spyOn(live.sessionManager, "onPersist");
				const offer = (attempt: number) =>
					receive({
						message: "one entry",
						cotal: { id: "retry", deliveryCount: attempt, attemptToken: `attempt-${attempt}` },
					});
				for (let attempt = 1; attempt <= 5; attempt++) await offer(attempt);
				const waiter = ending === "failed receipt" ? live.session.waitForAgentMessagePromptDelivery(id) : undefined;
				if (ending === "failed receipt") {
					vi.spyOn(h.socket, "write").mockImplementationOnce(() => {
						throw new Error("receipt failed");
					});
					await expect(offer(6)).rejects.toThrow("receipt failed");
					expect(h.frames().filter((frame) => frame.type === "agent_message_dropped")).toEqual([]);
					expect(ids.get(live.session)?.has(id)).toBe(true);
				}
				expect(listeners.size).toBe(baseline + 2); // Session custody plus one observer group.
				expect(register).toHaveBeenCalledTimes(2);
				expect(live.session.queuedActionCount).toBe(1);
				if (ending === "clear") live.session.clearQueuedAgentMessages();
				if (ending === "disconnect") h.socket.emit("close");
				if (ending === "dispose") live.session.dispose();
				await Promise.resolve();
				if (ending === "clear" || ending === "disconnect" || ending === "dispose") {
					expect(listeners.size).toBe(baseline + (ending === "dispose" ? 0 : 1));
					expect(h.socket.listenerCount("close")).toBe(0);
					expect(
						(
							live.session as unknown as { _agentMessageOutcomes: Map<string, unknown> }
						)._agentMessageOutcomes.has(id),
					).toBe(false);
				}
				release.resolve();
				await running;
				await live.session.waitForSessionInputIdle();
				const persisted = ending === "complete" || ending === "failed receipt";
				if (ending === "failed receipt") await expect(waiter).resolves.toBeUndefined();
				expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual(
					persisted ? [{ type: "agent_message_persisted", cotalId: "retry", attemptToken: "attempt-5" }] : [],
				);
				expect(h.frames().filter((frame) => frame.type === "agent_message_dropped")).toEqual(
					ending === "clear" || ending === "dispose"
						? [
								{
									type: "agent_message_dropped",
									cotalId: "retry",
									attemptToken: "attempt-5",
									reason: ending === "clear" ? "cleared" : "other",
								},
							]
						: [],
				);
				expect(
					live.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message"),
				).toHaveLength(persisted || ending === "disconnect" ? 1 : 0);
			} finally {
				release.resolve();
				await running;
				live.cleanup();
			}
		},
	);

	it("#180 transfers a queued observer to a newly accepted supervisor socket", async () => {
		const { live, h, started, release, receive } = await liveFixture({}, true);
		live.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const running = live.session.prompt("original");
		const secondWrites: Buffer[] = [];
		const secondSocket = Object.assign(new EventEmitter(), {
			destroyed: false,
			end: vi.fn(),
			write: (data: Buffer) => {
				secondWrites.push(data);
				return true;
			},
		});
		const secondClient = { ...h.client, authenticated: false, socket: secondSocket } as unknown as DaemonSocketClient;
		const cotal = { id: "reconnect", deliveryCount: 1, attemptToken: "old" };
		try {
			await started.promise;
			await receive({ message: "same", cotal });
			await h.internals.handleLine(
				secondClient,
				JSON.stringify({
					type: "worker_auth",
					token: "token",
					supervisorGeneration: "second",
					supervisorPid: process.pid,
					supervisorSocketPath: join(h.root, "supervisor.sock"),
					agentMessageTransport: "cotal",
				}),
			);
			await h.internals.receiveMeshMessage(secondClient, {
				type: "worker_deliver_message",
				targetActiveSessionId: "target",
				message: "same",
				sender: { sessionName: "peer" },
				cotal: { ...cotal, deliveryCount: 2, attemptToken: "next" },
			});
			expect(h.socket.listenerCount("close")).toBe(0);
			expect(secondSocket.listenerCount("close")).toBe(1);
			h.socket.emit("close");
			release.resolve();
			await running;
			await live.session.waitForSessionInputIdle();
			const secondFrames = new PrivateFrameDecoder(isDaemonWorkerFrameHeader)
				.push(Buffer.concat(secondWrites))
				.map((frame) => JSON.parse(frame.payload.toString("utf8")));
			expect(secondFrames.filter((frame) => frame.type === "agent_message_persisted")).toEqual([
				{ type: "agent_message_persisted", cotalId: "reconnect", attemptToken: "next" },
			]);
			expect(secondSocket.listenerCount("close")).toBe(0);
			expect(
				h
					.frames()
					.filter((frame) => frame.type === "agent_message_persisted" || frame.type === "agent_message_dropped"),
			).toEqual([]);
		} finally {
			release.resolve();
			await running;
			secondSocket.emit("close");
			live.cleanup();
		}
	});

	it.each(["clear", "dispose"] as const)(
		"#180 settles a shared admission when %s precedes the receipts",
		async (ending) => {
			const { live, h, started, release, receive } = await liveFixture({}, true);
			const id = "agentmsg_before-receipt";
			const admitted = createDeferred();
			const joined = createDeferred();
			const joinedLate = createDeferred();
			const receipt = createDeferred();
			const accept = live.session.acceptAgentMessagePrompt.bind(live.session);
			const admission = vi
				.spyOn(live.session, "acceptAgentMessagePrompt")
				.mockImplementationOnce(async (text, options) => {
					await accept(text, options);
					admitted.resolve();
					await receipt.promise;
				});
			const listeners = (live.sessionManager as unknown as { persistListeners: Set<unknown> }).persistListeners;
			live.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const running = live.session.prompt("original");
			const offer = (attemptToken: string) =>
				receive({ message: "same", cotal: { id: "before-receipt", deliveryCount: 2, attemptToken } });
			let first: Promise<void> | undefined;
			let second: Promise<void> | undefined;
			let late: Promise<void> | undefined;
			try {
				await started.promise;
				const baseline = listeners.size;
				first = offer("first");
				await admitted.promise;
				const checkQueued = live.session.hasQueuedAgentMessage.bind(live.session);
				const queued = vi.spyOn(live.session, "hasQueuedAgentMessage").mockImplementationOnce((messageId) => {
					joined.resolve();
					return checkQueued(messageId);
				});
				second = offer("second");
				await joined.promise;
				expect(admission).toHaveBeenCalledTimes(1);
				expect(h.frames().filter((frame) => frame.command === "worker_deliver_message")).toEqual([]);
				if (ending === "clear") live.session.clearQueuedAgentMessages();
				else live.session.dispose();
				await Promise.resolve();
				expect(h.socket.listenerCount("close")).toBe(0);
				queued.mockImplementationOnce((messageId) => {
					joinedLate.resolve();
					return checkQueued(messageId);
				});
				late = offer("late");
				await joinedLate.promise;
				expect(h.socket.listenerCount("close")).toBe(0);
				receipt.resolve();
				await Promise.all([first, second, late]);
				expect(listeners.size).toBe(baseline + (ending === "clear" ? 1 : 0));
				expect(h.socket.listenerCount("close")).toBe(0);
				expect(
					(live.session as unknown as { _agentMessageOutcomes: Map<string, unknown> })._agentMessageOutcomes.has(
						id,
					),
				).toBe(false);
				expect(h.frames().filter((frame) => frame.type === "agent_message_dropped")).toEqual(
					["first", "second", "late"].map((attemptToken) => ({
						type: "agent_message_dropped",
						cotalId: "before-receipt",
						attemptToken,
						reason: ending === "clear" ? "cleared" : "other",
					})),
				);
				expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual([]);
				if (ending === "clear") await offer("fresh");
				release.resolve();
				await running;
				await live.session.waitForSessionInputIdle();
				expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual(
					ending === "clear"
						? [{ type: "agent_message_persisted", cotalId: "before-receipt", attemptToken: "fresh" }]
						: [],
				);
			} finally {
				receipt.resolve();
				release.resolve();
				await Promise.allSettled([first, second, late, running]);
				live.cleanup();
			}
		},
	);

	describe("#962 an incoming message whose save fails", () => {
		type Persist = { _persist(entry: SessionEntry): void };
		type Fixture = Awaited<ReturnType<typeof liveFixture>>;

		/** Each result frame as "ID token result". */
		const results = (h: Fixture["h"]) =>
			h
				.frames()
				.filter((frame) => /^agent_message_(persisted|released|dropped)$/.test(frame.type))
				.map((frame) => `${frame.cotalId} ${frame.attemptToken} ${frame.reason ?? frame.type.slice(14)}`);

		async function failedSave(
			hold = false,
			settings: NonNullable<Parameters<typeof createHarness>[0]>["settings"] = {},
			alsoFails?: string,
		) {
			const fixture = await liveFixture({ settings: { retry: { enabled: false }, ...settings } }, hold);
			const { live } = fixture;
			live.setResponses([fauxAssistantMessage("earlier")]);
			await live.session.prompt("earlier");
			const manager = live.sessionManager as unknown as Persist;
			const persist = manager._persist.bind(manager);
			let failed = false;
			vi.spyOn(manager, "_persist").mockImplementation((entry) => {
				if (!failed && entry.type === "custom_message" && entry.customType === "agent_message") {
					failed = true;
					throw new Error("disk full");
				}
				if (entry.type === "custom" && entry.customType === alsoFails) throw new Error("disk full");
				persist(entry);
			});
			return fixture;
		}

		async function settled({ live }: Fixture) {
			await live.session.waitForSessionInputIdle();
			await live.session.waitForAgentEventPublication();
			await new Promise<void>((resolve) => setImmediate(resolve));
		}

		it("releases the message after a normal turn and saves the next one", async () => {
			const fixture = await failedSave();
			const { live, h, receive } = fixture;
			live.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			try {
				await receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
				await settled(fixture);
				expect(results(h)).toEqual(["one a released"]);
				await receive({ message: "two", cotal: { id: "two", deliveryCount: 1, attemptToken: "b" } });
				await settled(fixture);
				expect(results(h)).toEqual(["one a released", "two b persisted"]);
				expect(live.getPendingResponseCount()).toBe(0);
			} finally {
				live.cleanup();
			}
		});

		it.each(["normal", "failed"])(
			"answers a repeated delivery after a %s turn without running it again",
			async (turn) => {
				const fixture = await failedSave();
				const { live, h, receive } = fixture;
				live.setResponses([
					turn === "normal"
						? fauxAssistantMessage("first")
						: fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" }),
					fauxAssistantMessage("must stay unused"),
				]);
				try {
					for (const [index, attemptToken] of ["a", "b"].entries()) {
						await receive({ message: "one", cotal: { id: "one", deliveryCount: index + 1, attemptToken } });
						await settled(fixture);
					}
					expect(results(h)).toEqual(["one a released", "one b released"]);
					expect(live.getPendingResponseCount()).toBe(1);
				} finally {
					live.cleanup();
				}
			},
		);

		it.each(["same connection", "new connection"])(
			"waits for the turn to end before it answers a repeated delivery (%s)",
			async (connection) => {
				const fixture = await failedSave(true);
				const { live, h, receive, started, release } = fixture;
				live.setResponses([
					fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
					fauxAssistantMessage("done"),
				]);
				try {
					await receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
					await started.promise;
					if (connection === "new connection") h.socket.emit("close");
					await receive({ message: "one", cotal: { id: "one", deliveryCount: 2, attemptToken: "b" } });
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(results(h)).toEqual([]);
					release.resolve();
					await settled(fixture);
					expect(results(h)).toEqual(["one b released"]);
				} finally {
					release.resolve();
					await live.session.waitForSessionInputIdle();
					live.cleanup();
				}
			},
		);

		/** Starts a switch to the same file and returns once its drain has started. */
		function switcher({ live, h, state }: Fixture) {
			let held = createDeferred();
			const prepare = live.session.prepareAgentMessageReplacement.bind(live.session);
			vi.spyOn(live.session, "prepareAgentMessageReplacement").mockImplementation((...args) => {
				const draining = prepare(...args);
				held.resolve();
				return draining;
			});
			Object.assign(h.internals, {
				meshReplacementOffered: true,
				supervisorLink: () => ({
					request: async ({ phase, token }: Extract<DaemonCommand, { type: "mesh_replace" }>) => ({
						success: true,
						data: phase === "begin" ? { required: true, token } : { outcome: phase },
					}),
				}),
			});
			const internals = h.internals as unknown as {
				prepareMeshReplacement(
					state: ActiveSessionState,
					input: string,
					target: string,
					overwrite: boolean,
				): Promise<{ finish(outcome: "cancelled"): Promise<void> }>;
			};
			return async () => {
				held = createDeferred();
				const file = live.session.sessionFile!;
				const outcome = internals.prepareMeshReplacement(state, file, file, false);
				outcome.catch(() => undefined);
				await held.promise;
				return { outcome };
			};
		}

		async function redeliver(fixture: Fixture, attemptToken: string, id = "one") {
			await fixture.receive({ message: id, cotal: { id, deliveryCount: 2, attemptToken } });
			await fixture.live.session.waitForAgentEventPublication();
			await new Promise<void>((resolve) => setImmediate(resolve));
		}

		it.each(["during", "after"])(
			"refuses each switch while the message is unsaved (turn ends %s one)",
			async (end) => {
				const fixture = await failedSave(true);
				const { live, h, receive, started, release } = fixture;
				live.setResponses([
					fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
					fauxAssistantMessage("done"),
					fauxAssistantMessage("must stay unused"),
				]);
				const startSwitch = switcher(fixture);
				const refuses = async (whileHeld = async () => {}) => {
					const { outcome } = await startSwitch();
					await whileHeld();
					await vi.advanceTimersByTimeAsync(27_000);
					await expect(outcome).rejects.toThrow("agentmsg_one");
				};
				const endTurn = async () => {
					release.resolve();
					await settled(fixture);
				};
				try {
					await receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
					await started.promise;
					vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
					await refuses(end === "during" ? endTurn : undefined);
					await endTurn();
					await refuses();
					await redeliver(fixture, "b");
					expect(results(h)).toContain("one a released");
					expect(results(h).at(-1)).toBe("one b released");
					await refuses();
					expect(live.getPendingResponseCount()).toBe(1);
				} finally {
					vi.useRealTimers();
					release.resolve();
					await live.session.waitForSessionInputIdle();
					live.cleanup();
				}
			},
		);

		/** The message's turn ended, but its work goes on: a retry after a compaction. */
		async function heldRetry() {
			const fixture = await failedSave(false, {
				compaction: { enabled: true, keepRecentTokens: 1 },
				autoRefine: { enabled: false },
			});
			const retrying = createDeferred();
			const finishRetry = createDeferred();
			fixture.live.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
				fauxAssistantMessage("summary"),
				async () => {
					retrying.resolve();
					await finishRetry.promise;
					return fauxAssistantMessage("recovered");
				},
				fauxAssistantMessage("must stay unused"),
			]);
			await fixture.receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
			await retrying.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			const finish = async () => {
				finishRetry.resolve();
				await fixture.live.session.waitForHeadlessIdle();
				await settled(fixture);
			};
			return { fixture, finish };
		}

		/** The message's turn ended in a pause until the provider's quota resets. */
		async function quotaPause(...responses: Parameters<Fixture["live"]["setResponses"]>[0]) {
			const fixture = await failedSave(true, { retry: { provider: { waitForUsage: { maxPauseMs: 2_000 } } } });
			const { live, h, receive } = fixture;
			const limit = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 usage limit" });
			const details = { kind: "rate_limit", status: 429, retryAfterMs: 3_600_000 };
			live.setResponses([
				{ ...limit, diagnostics: [{ type: "provider_stream_failure", timestamp: Date.now(), details }] },
				...responses,
			]);
			await receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
			await settled(fixture);
			expect(live.session.isQuotaParked).toBe(true);
			expect(results(h)).toEqual(["one a released"]);
			const internals = live.session as unknown as {
				_quotaPark: { resumeAtMs: number };
				_resumeFromQuotaPark(): Promise<void>;
			};
			const resume = async () => {
				internals._quotaPark.resumeAtMs = Date.now() - 1;
				await internals._resumeFromQuotaPark();
			};
			return { ...fixture, resume };
		}

		const toolCall = () => fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });

		it.each(["same connection", "new connection"])(
			"releases a repeated delivery again and does not acknowledge it after the retry (%s)",
			async (connection) => {
				const { fixture, finish } = await heldRetry();
				const { live, h } = fixture;
				try {
					expect(results(h)).toEqual(["one a released"]);
					if (connection === "new connection") h.socket.emit("close");
					await redeliver(fixture, "b");
					expect(results(h)).toEqual(["one a released", "one b released"]);
					await finish();
					expect(results(h)).toEqual(["one a released", "one b released"]);
					expect(live.getPendingResponseCount()).toBe(1);
				} finally {
					await finish();
					live.cleanup();
				}
			},
		);

		it("does not acknowledge the message after its retry is stopped", async () => {
			const { fixture, finish } = await heldRetry();
			try {
				const stopped = fixture.live.session.abort();
				await finish();
				await stopped;
				expect(results(fixture.h)).toEqual(["one a released"]);
			} finally {
				await finish();
				fixture.live.cleanup();
			}
		});

		it("does not acknowledge the message after a task resumed from a quota pause is done", async () => {
			const fixture = await quotaPause(toolCall(), fauxAssistantMessage("done"), fauxAssistantMessage("unused"));
			const { live, h, started, release, resume } = fixture;
			try {
				await redeliver(fixture, "b");
				await resume();
				await started.promise;
				expect(live.session.isQuotaParked).toBe(false);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(results(h)).toEqual(["one a released", "one b released"]);
				release.resolve();
				await settled(fixture);
				expect(results(h)).toEqual(["one a released", "one b released"]);
				expect(live.getPendingResponseCount()).toBe(1);
			} finally {
				release.resolve();
				await live.session.waitForSessionInputIdle();
				live.cleanup();
			}
		});

		it("saves the next message during a quota pause", async () => {
			const fixture = await quotaPause(toolCall(), fauxAssistantMessage("done"));
			const { live, h, receive, started, release } = fixture;
			try {
				await receive({ message: "two", cotal: { id: "two", deliveryCount: 1, attemptToken: "a" } });
				await started.promise;
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(results(h)).toEqual(["one a released", "two a persisted"]);
				release.resolve();
				await settled(fixture);
				expect(results(h)).toEqual(["one a released", "two a persisted"]);
			} finally {
				release.resolve();
				await live.session.waitForSessionInputIdle();
				live.cleanup();
			}
		});

		it("reports a save after the release as persisted", async () => {
			const fixture = await quotaPause();
			const { live, h } = fixture;
			const file = live.session.sessionFile!;
			const saved = () => readFileSync(file, "utf8").includes('"agentmsg_one"');
			try {
				expect(saved()).toBe(false);
				// The next write saves every entry again.
				rmSync(file);
				live.sessionManager.appendCustomEntry("later");
				expect(saved()).toBe(true);
				await live.session.prompt("wake");
				await settled(fixture);
				expect(results(h)).toEqual(["one a released", "one a persisted"]);
			} finally {
				live.cleanup();
			}
		});

		it.each(["leaves", "keeps"])("does not acknowledge the message after /tree %s the quota pause", async (move) => {
			const fixture = await quotaPause();
			const { live, h } = fixture;
			const entries = live.sessionManager.getEntries();
			const parked = live.sessionManager.getLeafId()!;
			const earlier = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant")!.id;
			try {
				live.sessionManager.appendCustomEntry("later");
				await live.session.navigateTree(move === "leaves" ? earlier : parked);
				await settled(fixture);
				expect(live.session.isQuotaParked).toBe(move === "keeps");
				expect(results(h)).toEqual(["one a released"]);
			} finally {
				live.cleanup();
			}
		});

		it("does not acknowledge the message while the retry after a compaction waits for the provider again", async () => {
			const fixture = await failedSave(false, {
				compaction: { enabled: true, keepRecentTokens: 1 },
				autoRefine: { enabled: false },
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
			});
			const { live, h, receive } = fixture;
			const retrying = createDeferred();
			const answer = createDeferred();
			live.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
				fauxAssistantMessage("summary"),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
				async () => {
					retrying.resolve();
					await answer.promise;
					return fauxAssistantMessage("recovered");
				},
			]);
			try {
				await receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
				await retrying.promise;
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(results(h)).toEqual(["one a released"]);
				answer.resolve();
				await live.session.waitForHeadlessIdle();
				await settled(fixture);
				expect(live.getPendingResponseCount()).toBe(0);
				expect(results(h)).toEqual(["one a released"]);
			} finally {
				answer.resolve();
				live.cleanup();
			}
		});

		it("does not release the message while the session's event queue stays failed", async () => {
			// The record of the quota pause fails too, which leaves the queue rejected.
			const settings = { retry: { provider: { waitForUsage: { maxPauseMs: 2_000 } } } };
			const { live, h, state, receive } = await failedSave(false, settings, "provider_quota_park");
			state.runtime = {
				...state.runtime,
				session: live.session,
				dispose: async () => live.session.disposeAsync({ kernelSnapshot: false }),
			} as ActiveSessionState["runtime"];
			const limit = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 usage limit" });
			const details = { kind: "rate_limit", status: 429, retryAfterMs: 3_600_000 };
			live.setResponses([
				{ ...limit, diagnostics: [{ type: "provider_stream_failure", timestamp: Date.now(), details }] },
			]);
			const turns = async () => {
				for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
			};
			try {
				await receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
				await live.session.waitForSessionInputIdle();
				await turns();
				await expect(live.session.waitForAgentEventPublication()).rejects.toThrow("disk full");
				expect(results(h)).toEqual(["one a other"]);
				await receive({ message: "one", cotal: { id: "one", deliveryCount: 2, attemptToken: "b" } });
				await turns();
				expect(results(h)).toEqual(["one a other"]);
				await (
					h.internals as unknown as {
						closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
					}
				).closeSession(state, "killed");
				await turns();
				expect(results(h)).toEqual(["one a other", "one b closed"]);
			} finally {
				live.cleanup();
			}
		});

		it.each([
			["killed", "closed"],
			["completed", "closed"],
			["shutdown", "other"],
			["update", "other"],
		] as const)("reports one result when a released message's session closes (%s)", async (reason, result) => {
			const { live, h, state } = await quotaPause();
			state.runtime = {
				...state.runtime,
				session: live.session,
				dispose: async () => live.session.disposeAsync({ kernelSnapshot: false }),
			} as ActiveSessionState["runtime"];
			try {
				await (
					h.internals as unknown as {
						closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
					}
				).closeSession(state, reason);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(results(h)).toEqual(["one a released", `one a ${result}`]);
			} finally {
				live.cleanup();
			}
		});

		it("acknowledges a released message when another session replaces its session", async () => {
			const { live, h } = await quotaPause();
			(h.internals as unknown as { replacedSessions: WeakSet<object> }).replacedSessions.add(live.session);
			live.session.dispose();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(results(h)).toEqual(["one a released", "one a closed"]);
			live.cleanup();
		});

		it.each(["shutdown", "update"] as const)(
			"does not acknowledge a resumed task that a close cuts off (%s)",
			async (reason) => {
				const fixture = await quotaPause(toolCall(), fauxAssistantMessage("must stay unused"));
				const { live, h, state, started, aborted, release, resume } = fixture;
				const closing = createDeferred();
				state.runtime = {
					...state.runtime,
					session: live.session,
					dispose: async () => {
						await closing.promise;
						await live.session.disposeAsync({ kernelSnapshot: false });
					},
				} as ActiveSessionState["runtime"];
				try {
					await resume();
					await started.promise;
					const closed = (
						h.internals as unknown as {
							closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
						}
					).closeSession(state, reason);
					await aborted.promise;
					release.resolve();
					await settled(fixture);
					expect(results(h)).toEqual(["one a released"]);
					closing.resolve();
					await closed;
					expect(results(h)).toEqual(["one a released", "one a other"]);
				} finally {
					closing.resolve();
					release.resolve();
					live.cleanup();
				}
			},
		);

		it.each(["fails too", "works"])(
			"keeps a repeated delivery open when its running turn fails and the event queue %s",
			async (publication) => {
				const queueFails = publication === "fails too";
				const fixture = await failedSave(
					true,
					{ retry: { provider: { waitForUsage: { maxPauseMs: 2_000 } } } },
					queueFails ? "provider_quota_park" : undefined,
				);
				const { live, h, state, receive, started, release } = fixture;
				state.runtime = {
					...state.runtime,
					session: live.session,
					dispose: async () => live.session.disposeAsync({ kernelSnapshot: false }),
				} as ActiveSessionState["runtime"];
				const limit = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 usage limit" });
				const details = { kind: "rate_limit", status: 429, retryAfterMs: 3_600_000 };
				live.setResponses([
					fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
					queueFails
						? { ...limit, diagnostics: [{ type: "provider_stream_failure", timestamp: Date.now(), details }] }
						: fauxAssistantMessage("done"),
				]);
				if (!queueFails) {
					const internals = live.session as unknown as {
						_startPreparedTurnActions(...args: unknown[]): Promise<void>;
					};
					const start = internals._startPreparedTurnActions.bind(live.session);
					vi.spyOn(internals, "_startPreparedTurnActions").mockImplementationOnce(async (...args) => {
						await start(...args);
						throw new Error("turn failed");
					});
				}
				const turns = async () => {
					for (let turn = 0; turn < 5; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
				};
				try {
					await receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
					await started.promise;
					h.socket.emit("close");
					await receive({ message: "one", cotal: { id: "one", deliveryCount: 2, attemptToken: "b" } });
					// A turn that was queued again reports its start a second time.
					(
						live.session as unknown as { _settleAgentMessage(id: string, leg: "delivery"): void }
					)._settleAgentMessage("agentmsg_one", "delivery");
					await turns();
					expect(results(h)).toEqual([]);
					release.resolve();
					await live.session.waitForSessionInputIdle();
					await turns();
					const published = live.session.waitForAgentEventPublication();
					if (queueFails) await expect(published).rejects.toThrow("disk full");
					else await published;
					const open = queueFails ? [] : ["one b released"];
					expect(results(h)).toEqual(open);
					await (
						h.internals as unknown as {
							closeSession(state: ActiveSessionState, reason: DaemonSessionClosedReason): Promise<void>;
						}
					).closeSession(state, "killed");
					await turns();
					expect(results(h)).toEqual([...open, "one b closed"]);
				} finally {
					release.resolve();
					live.cleanup();
				}
			},
		);

		it("holds the result of a disposed session until the receipt", async () => {
			const fixture = await failedSave();
			const { live, h, receive } = fixture;
			const receipt = createDeferred();
			const published = createDeferred();
			const waiting = createDeferred();
			const accept = live.session.acceptAgentMessagePrompt.bind(live.session);
			vi.spyOn(live.session, "acceptAgentMessagePrompt").mockImplementationOnce(async (text, options) => {
				await accept(text, options);
				await receipt.promise;
			});
			vi.spyOn(live.session, "waitForAgentEventPublication").mockImplementationOnce(() => {
				waiting.resolve();
				return published.promise;
			});
			live.setResponses([fauxAssistantMessage("first")]);
			const receiving = receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
			try {
				await waiting.promise;
				live.session.dispose();
				await new Promise<void>((resolve) => setImmediate(resolve));
				published.resolve();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(results(h)).toEqual([]);
				receipt.resolve();
				await receiving;
				expect(results(h)).toEqual(["one a other"]);
			} finally {
				published.resolve();
				receipt.resolve();
				await Promise.allSettled([receiving]);
				live.cleanup();
			}
		});

		it("releases the message only after its receipt", async () => {
			const fixture = await failedSave();
			const { live, h, receive } = fixture;
			const receipt = createDeferred();
			const accept = live.session.acceptAgentMessagePrompt.bind(live.session);
			vi.spyOn(live.session, "acceptAgentMessagePrompt").mockImplementationOnce(async (text, options) => {
				await accept(text, options);
				await receipt.promise;
			});
			const answered = createDeferred();
			live.setResponses([
				() => {
					answered.resolve();
					return fauxAssistantMessage("first");
				},
			]);
			const receiving = receive({ message: "one", cotal: { id: "one", deliveryCount: 1, attemptToken: "a" } });
			try {
				await answered.promise;
				await settled(fixture);
				expect(results(h)).toEqual([]);
				receipt.resolve();
				await receiving;
				expect(
					h
						.frames()
						.slice(-2)
						.map((frame) => frame.command ?? frame.type),
				).toEqual(["worker_deliver_message", "agent_message_released"]);
				await settled(fixture);
				expect(results(h)).toEqual(["one a released"]);
			} finally {
				receipt.resolve();
				await Promise.allSettled([receiving]);
				live.cleanup();
			}
		});
	});

	it("#180 reports persistence before disposal even when the receipt is pending", async () => {
		const { live, h, receive } = await liveFixture();
		const admitted = createDeferred();
		const receipt = createDeferred();
		const accept = live.session.acceptAgentMessagePrompt.bind(live.session);
		vi.spyOn(live.session, "acceptAgentMessagePrompt").mockImplementationOnce(async (text, options) => {
			await accept(text, options);
			admitted.resolve();
			await receipt.promise;
		});
		live.setResponses([fauxAssistantMessage("done")]);
		const receiving = receive({
			message: "durable",
			cotal: { id: "durable", deliveryCount: 1, attemptToken: "first" },
		});
		try {
			await admitted.promise;
			await live.session.waitForSessionInputIdle();
			const entry = live.sessionManager
				.getEntries()
				.find((entry) => entry.type === "custom_message" && entry.customType === "agent_message");
			expect(entry && live.sessionManager.isEntryPersisted(entry.id)).toBe(true);
			live.session.dispose();
			await Promise.resolve();
			expect(h.frames().filter((frame) => frame.cotalId === "durable")).toEqual([]);
			receipt.resolve();
			await receiving;
			expect(
				h.frames().filter((frame) => frame.command === "worker_deliver_message" || frame.cotalId === "durable"),
			).toEqual([
				expect.objectContaining({ command: "worker_deliver_message", success: true }),
				{ type: "agent_message_persisted", cotalId: "durable", attemptToken: "first" },
			]);
		} finally {
			receipt.resolve();
			await Promise.allSettled([receiving]);
			live.cleanup();
		}
	});

	it.each(["before commit", "after commit"] as const)(
		"#180 replays a cleared held follow-up for a duplicate joining %s",
		async (timing) => {
			const { live, h, started, release, receive } = await liveFixture(
				{ initialGoal: { objective: "original goal" } },
				true,
			);
			const entered = createDeferred();
			const commit = createDeferred();
			const admitted = createDeferred();
			const joined = createDeferred();
			const receipt = createDeferred();
			const accept = live.session.acceptAgentMessagePrompt.bind(live.session);
			const admission = vi
				.spyOn(live.session, "acceptAgentMessagePrompt")
				.mockImplementationOnce(async (text, options) => {
					entered.resolve();
					await commit.promise;
					await accept(text, options);
					admitted.resolve();
					await receipt.promise;
				});
			live.session.setMeshFollowUpPending(true);
			live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
			const running = live.session.prompt("original");
			const offer = (attemptToken: string) =>
				receive({ message: "held", canWait: true, cotal: { id: "held-replay", deliveryCount: 2, attemptToken } });
			let first: Promise<void> | undefined;
			let second: Promise<void> | undefined;
			try {
				await started.promise;
				const stopping = live.session.abort({ userStop: true });
				release.resolve();
				await stopping;
				await running;
				live.session.setMeshFollowUpPending(false);
				first = offer("first");
				await entered.promise;
				if (timing === "after commit") {
					commit.resolve();
					await admitted.promise;
				}
				const queued = live.session.hasQueuedAgentMessage.bind(live.session);
				vi.spyOn(live.session, "hasQueuedAgentMessage").mockImplementationOnce((id) => {
					joined.resolve();
					return queued(id);
				});
				second = offer("second");
				await joined.promise;
				if (timing === "before commit") {
					expect(h.socket.listenerCount("close")).toBe(0);
					commit.resolve();
					await admitted.promise;
				}
				expect(admission).toHaveBeenCalledTimes(1);
				expect(live.session.hasQueuedAgentMessage("agentmsg_held-replay")).toBe(true);
				live.session.clearQueuedAgentMessages();
				receipt.resolve();
				await Promise.all([first, second]);
				expect(h.frames().filter((frame) => frame.command === "worker_deliver_message")).toHaveLength(2);
				expect(h.frames().filter((frame) => frame.cotalId === "held-replay")).toEqual(
					["first", "second"].map((attemptToken) => ({
						type: "agent_message_dropped",
						cotalId: "held-replay",
						attemptToken,
						reason: "cleared",
					})),
				);
				expect(h.socket.listenerCount("close")).toBe(0);
			} finally {
				commit.resolve();
				receipt.resolve();
				release.resolve();
				await Promise.allSettled([first, second, running]);
				live.cleanup();
			}
		},
	);

	it.each(["close", "revocation", "both close"] as const)(
		"#180 keeps pending receipt observation after supervisor %s",
		async (disconnect) => {
			const { live, h, started, release, receive } = await liveFixture({}, true);
			const admitted = createDeferred();
			const receipt = createDeferred();
			const joined = createDeferred();
			const accept = live.session.acceptAgentMessagePrompt.bind(live.session);
			vi.spyOn(live.session, "acceptAgentMessagePrompt").mockImplementationOnce(async (text, options) => {
				await accept(text, options);
				admitted.resolve();
				await receipt.promise;
			});
			live.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const running = live.session.prompt("original");
			const secondWrites: Buffer[] = [];
			const secondSocket = Object.assign(new EventEmitter(), {
				destroyed: false,
				end: vi.fn(),
				write: (data: Buffer) => {
					secondWrites.push(data);
					return true;
				},
			});
			const secondClient = {
				...h.client,
				authenticated: false,
				socket: secondSocket,
			} as unknown as DaemonSocketClient;
			const cotal = { id: "pending-reconnect", deliveryCount: 1, attemptToken: "old" };
			let first: Promise<void> | undefined;
			let second: Promise<void> | undefined;
			try {
				await started.promise;
				first = receive({ message: "same", cotal });
				await admitted.promise;
				await h.internals.handleLine(
					secondClient,
					JSON.stringify({
						type: "worker_auth",
						token: "token",
						supervisorGeneration: "second",
						supervisorPid: process.pid,
						supervisorSocketPath: join(h.root, "supervisor.sock"),
						agentMessageTransport: "cotal",
					}),
				);
				const queued = live.session.hasQueuedAgentMessage.bind(live.session);
				vi.spyOn(live.session, "hasQueuedAgentMessage").mockImplementationOnce((id) => {
					joined.resolve();
					return queued(id);
				});
				second = h.internals.receiveMeshMessage(secondClient, {
					type: "worker_deliver_message",
					targetActiveSessionId: "target",
					sender: { sessionName: "peer" },
					message: "same",
					cotal: { ...cotal, deliveryCount: 2, attemptToken: "new" },
				});
				await joined.promise;
				if (disconnect === "revocation") {
					// Persist an unrelated entry with the old claim revoked but before its socket closes.
					const unrelated = live.sessionManager.appendCustomEntry("unrelated", { value: 1 });
					expect(live.sessionManager.isEntryPersisted(unrelated)).toBe(true);
				} else h.socket.emit("close");
				expect(h.socket.listenerCount("close")).toBe(0);
				expect(live.session.hasQueuedAgentMessage("agentmsg_pending-reconnect")).toBe(true);
				if (disconnect === "both close") {
					secondSocket.destroyed = true;
					secondSocket.emit("close");
				} else live.session.clearQueuedAgentMessages();
				receipt.resolve();
				await Promise.all([first, second]);
				const secondFrames = new PrivateFrameDecoder(isDaemonWorkerFrameHeader)
					.push(Buffer.concat(secondWrites))
					.map((frame) => JSON.parse(frame.payload.toString("utf8")));
				expect(secondFrames.filter((frame) => frame.cotalId === cotal.id)).toEqual(
					disconnect === "both close"
						? []
						: [{ type: "agent_message_dropped", cotalId: cotal.id, attemptToken: "new", reason: "cleared" }],
				);
				const outcomes = (live.session as unknown as { _agentMessageOutcomes: Map<string, unknown> })
					._agentMessageOutcomes;
				expect(outcomes.has("agentmsg_pending-reconnect")).toBe(false);
				expect(h.frames().filter((frame) => frame.cotalId === cotal.id)).toEqual([]);
				expect(secondSocket.listenerCount("close")).toBe(0);
			} finally {
				receipt.resolve();
				release.resolve();
				await Promise.allSettled([first, second, running]);
				h.socket.emit("close");
				secondSocket.emit("close");
				live.cleanup();
			}
		},
	);

	it("#180 clears disconnected custody when the queued owner is cleared", async () => {
		const { live, h, started, release, receive } = await liveFixture({}, true);
		const ids = (h.internals as unknown as { meshMessageIds: WeakMap<AgentSession, Set<string>> }).meshMessageIds;
		const id = "agentmsg_disconnected-clear";
		live.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const running = live.session.prompt("original");
		try {
			await started.promise;
			await receive({
				message: "same",
				cotal: { id: "disconnected-clear", deliveryCount: 1, attemptToken: "first" },
			});
			h.socket.destroyed = true;
			h.socket.emit("close");
			expect(ids.get(live.session)?.has(id)).toBe(true);
			live.session.clearQueuedAgentMessages();
			await Promise.resolve();
			expect(ids.get(live.session)?.has(id)).toBe(false);
			expect(
				h
					.frames()
					.filter((frame) => frame.type === "agent_message_dropped" || frame.type === "agent_message_persisted"),
			).toEqual([]);
		} finally {
			release.resolve();
			await running;
			live.cleanup();
		}
	});

	it("#180 rejects a failed initial admission without a queue or transcript owner", async () => {
		const { live, h, receive } = await liveFixture();
		const id = "agentmsg_rejected";
		const listeners = (live.sessionManager as unknown as { persistListeners: Set<unknown> }).persistListeners;
		const baseline = listeners.size;
		try {
			Object.assign(h.internals, { agentMessagesPaused: true });
			const delivery = expect(live.session.waitForAgentMessagePromptDelivery(id)).rejects.toThrow(
				"Agent messaging is paused",
			);
			await expect(
				receive({ message: "rejected", cotal: { id: "rejected", deliveryCount: 1, attemptToken: "first" } }),
			).rejects.toThrow("Agent messaging is paused");
			await delivery;
			expect(live.session.hasQueuedAgentMessage(id)).toBe(false);
			expect(listeners.size).toBe(baseline + 1);
			expect(h.socket.listenerCount("close")).toBe(0);
		} finally {
			live.cleanup();
		}
	});

	it.each(["complete", "disconnect", "dispose"] as const)(
		"bounds 20 pending socket observers and cleans every attempt (%s)",
		async (ending) => {
			const { live, h, state, started: entered, release, receive } = await liveFixture({}, true);
			live.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("complete"),
			]);
			const running = live.session.prompt("original");
			const warnings: Error[] = [];
			const onWarning = (warning: Error) => warnings.push(warning);
			process.on("warning", onWarning);
			try {
				await entered.promise;
				for (let index = 0; index < 20; index++)
					await receive({
						message: `steer ${index}`,
						cotal: { id: `observer-${index}`, deliveryCount: 1, attemptToken: `attempt-${index}` },
					});
				expect(h.socket.listenerCount("close")).toBe(1);
				await expect(
					receive({
						message: "overflow",
						cotal: { id: "overflow", deliveryCount: 1, attemptToken: "overflow" },
					}),
				).rejects.toThrow("Target session has too many pending messages: 20 unfinished, limit is 20");
				if (ending === "disconnect") {
					h.socket.destroyed = true;
					h.socket.emit("close");
				}
				if (ending === "dispose") live.session.dispose();
				release.resolve();
				await running;
				await live.session.waitForSessionInputIdle();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(h.socket.listenerCount("close")).toBe(0);
				expect(warnings.filter((warning) => warning.name === "MaxListenersExceededWarning")).toEqual([]);
				expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toHaveLength(
					ending === "complete" ? 20 : 0,
				);
				if (ending === "complete") {
					const worker = h.internals as unknown as { clients: Set<DaemonSocketClient>; flushRoster(): void };
					worker.clients.add(h.client);
					Object.assign(state.runtime, { diagnostics: [] });
					worker.flushRoster();
					const entry = h
						.frames()
						.filter((frame) => frame.type === "roster_delta")
						.flatMap((frame) => frame.entries)
						.filter((entry) => entry.summary.sessionId === live.session.sessionId)
						.at(-1);
					expect(entry).toBeDefined();
					expect(entry.meshDeferralRelease).toBeUndefined();
				}
			} finally {
				release.resolve();
				await running;
				process.off("warning", onWarning);
				live.cleanup();
			}
		},
	);

	it("negotiates transient goal hints and rejects stale revisions and changed targets", async () => {
		const { live, h, state } = await liveFixture();
		const update = vi.spyOn(live.session, "setMeshFollowUpPending");
		const command = {
			type: "worker_mesh_follow_up_state",
			targetActiveSessionId: "target",
			sessionId: live.session.sessionId,
			pending: true,
			revision: 3,
		};
		try {
			for (const change of [
				{},
				{ pending: false, revision: 2 },
				{ pending: false, revision: 4 },
				{ sessionId: "replaced", pending: true, revision: 5 },
			])
				await h.internals.handleLine(h.client, JSON.stringify({ ...command, ...change }));
			expect(update.mock.calls).toEqual([[true], [false]]);
			expect(h.frames().at(-1)).toMatchObject({ success: false, error: "Mesh follow-up target changed" });
			const older = harness();
			older.internals.sessions.set("target", state);
			await older.authenticate("cotal", []);
			await older.internals.handleLine(older.client, JSON.stringify({ ...command, revision: 6 }));
			expect(older.frames().at(-1)).toMatchObject({ success: false, error: "Unsupported mesh follow-up state" });
			expect(update.mock.calls).toEqual([[true], [false], [false]]);
		} finally {
			update.mockRestore();
			live.cleanup();
		}
	});

	it.each([
		{ outcome: "drained", turns: [1, 2] },
		{ outcome: "deleted", turns: [1, 2] },
		{ outcome: "explicit-start", turns: [1, 2, 2] },
		{ outcome: "resume-error", turns: [1, 2] },
	] as const)(
		"#268 gives held follow-ups the goal boundary and resumes after $outcome state",
		async ({ outcome, turns }) => {
			const { live, receive } = await liveFixture();
			const { session } = live;
			const deliver = outcome === "drained" || outcome === "explicit-start";
			const seen: { turnsUsed?: number; input: string }[] = [];
			const answer = (context: Context) => {
				seen.push({
					turnsUsed: restoreGoalState(readSavedSessionBranch(session.sessionFile!)).turnsUsed,
					input: context.messages.map(getMessageText).join("\n"),
				});
				return fauxAssistantMessage("Progress, remaining work and next step.");
			};
			const errors: string[] = [];
			const unsubscribe = session.extensionRunner.onError(({ event, error }) => {
				if (event === "session_input") errors.push(error);
			});
			session.setMeshFollowUpPending(true);
			try {
				await startDaemonFixtureGoal(
					live,
					"bounded fixture goal",
					turns.map(() => answer),
				);
				await session.waitForSessionInputIdle();
				expect(live.eventsOfType("agent_end")).toHaveLength(1);
				expect(seen.map(({ turnsUsed }) => turnsUsed)).toEqual([1]);
				if (outcome === "explicit-start") await session.prompt("explicit user start");
				if (deliver) {
					await receive({
						message: "held FYI",
						canWait: true,
						cotal: { id: "goal-held", deliveryCount: 1, attemptToken: "goal-attempt" },
					});
					await session.waitForSessionInputIdle();
				}
				const refusal = "fixture continuation admission refused";
				if (outcome === "resume-error") {
					vi.spyOn(
						session as unknown as { _admitSessionInput(): unknown },
						"_admitSessionInput",
					).mockImplementationOnce(() => {
						throw new Error(refusal);
					});
				}
				session.setMeshFollowUpPending(false);
				await (session as unknown as { _meshGoalResume?: Promise<void> })._meshGoalResume;
				if (outcome === "resume-error") {
					expect(errors).toEqual([refusal]);
					expect(session.goalState).toMatchObject({ status: "active", turnsUsed: 1 });
					expect(seen.map(({ turnsUsed }) => turnsUsed)).toEqual([1]);
					session.resumeQueuedWork();
				}
				await session.waitForSessionInputIdle();
				expect(seen.map(({ turnsUsed }) => turnsUsed)).toEqual(turns);
				expect(seen.map(({ input }) => input.split("held FYI").length - 1)).toEqual(
					outcome === "explicit-start" ? [0, 0, 1] : deliver ? [0, 1] : [0, 0],
				);
				if (outcome === "explicit-start") expect(seen[1].input).toContain("explicit user start");
				expect(errors).toEqual(outcome === "resume-error" ? [refusal] : []);
				expect(session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
				expect(live.getPendingResponseCount()).toBe(0);
			} finally {
				unsubscribe();
				live.cleanup();
			}
		},
	);

	type StopFixture = Awaited<ReturnType<typeof liveFixture>>;
	const stopEntryPoints = [
		"abort",
		"kill",
		"abort_and_clear_queue",
		"abort_and_send_queued",
		"connection-abort",
		"connection-clear",
		"connection-send",
	] as const;
	type StopEntryPoint = (typeof stopEntryPoints)[number];

	async function stopThrough(fixture: StopFixture, entry: StopEntryPoint): Promise<void> {
		const { live, h, state } = fixture;
		if (entry === "kill") state.runtime.dispose = async () => live.session.disposeAsync({ kernelSnapshot: false });
		if (entry.startsWith("connection-")) {
			const connection = new InProcessAgentConnection({
				session: live.session,
				setRebindSession: () => {},
			} as unknown as AgentSessionRuntime);
			if (entry === "connection-abort") await connection.abort();
			else if (entry === "connection-clear") await connection.abortAndClearQueue();
			else await connection.abortAndSendQueued();
		} else {
			await h.internals.handleLine(
				h.client,
				JSON.stringify({ id: "ac13-stop", type: entry, activeSessionId: "target" }),
			);
			expect(h.frames()).toContainEqual(expect.objectContaining({ command: entry, success: true }));
		}
	}

	function stopNotes(live: Harness) {
		return live.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_stop");
	}

	function heldOffer(id = "ac13-held", attemptToken = "first") {
		return { message: `held FYI ${id}`, canWait: true, cotal: { id, deliveryCount: 1, attemptToken } };
	}

	async function serializedInput(live: Harness, context: Context): Promise<string> {
		let serialized = "";
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
			serialized = String(options?.body);
			return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
		});
		try {
			const model: Model<"openai-responses"> = {
				...live.getModel(),
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://fixture.invalid/v1",
			};
			await streamOpenAIResponses(model, context, { apiKey: "fixture-key" }).result();
			return JSON.stringify(JSON.parse(serialized).input);
		} finally {
			fetch.mockRestore();
		}
	}

	async function startDaemonFixtureGoal(
		live: Harness,
		objective: string,
		responses: Parameters<Harness["setResponses"]>[0],
		maxTurns = 2,
	): Promise<void> {
		const settled = createDeferred();
		let failure: string | undefined;
		live.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "result" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			...responses,
		]);
		await live.session.promptFromGoalEditor(`/goal ${objective}`, undefined, {
			editor: async () => JSON.stringify({ objective, doneCondition: "result exists", maxTurns }),
			confirm: async () => true,
			notify: (message: string) => {
				failure = message;
			},
			settled: settled.resolve,
		});
		await settled.promise;
		if (failure) throw new Error(failure);
	}

	it.each(["active", "paused"] as const)("#268 AC-30: native heartbeat firing while %s", async (status) => {
		const { live, h, state } = await liveFixture({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		});
		const daemon = h.internals as typeof h.internals & {
			cronStore: AgentCronJobStore;
			createRlmHeartbeatForState(
				state: ActiveSessionState,
				input: { instruction: string; interval?: string },
			): Promise<AgentCronJob>;
			runCronJob(job: AgentCronJob): Promise<"skipped" | undefined>;
		};
		expect(
			daemon.cronStore.registerSessionArtifact(live.session.sessionId, live.sessionManager.getSessionArtifactDir()!),
		).toBe(true);
		const objective = "verify the release artifact";
		const instruction = "inspect the published artifact";
		const createHeartbeat = () =>
			live.session.handleRlmHeartbeatHostRequest("rlm_heartbeat.create", {
				instruction,
				interval: "1h",
			});
		live.session.setRlmHeartbeatController({
			listRlmHeartbeats: () => daemon.cronStore.listRlmHeartbeats(state.activeSessionId),
			createRlmHeartbeat: (input) => daemon.createRlmHeartbeatForState(state, input),
			updateRlmHeartbeat: async () => undefined,
			deleteRlmHeartbeat: async () => undefined,
		});
		// The normal mesh-wait boundary holds the automatic successor until delivery.
		live.session.setMeshFollowUpPending(true);
		try {
			const created = createDeferred();
			let creation: unknown;
			await startDaemonFixtureGoal(live, objective, [
				async () => {
					if (status === "active") {
						try {
							await createHeartbeat();
						} catch (error) {
							creation = error;
						}
					}
					created.resolve();
					return fauxAssistantMessage("initial progress");
				},
			]);
			await created.promise;
			await live.session.waitForSessionInputIdle();
			if (status === "paused") {
				await live.session.promptFromGoalEditor("/goal pause");
				expect(live.session.goalState.status).toBe("paused");
				await createHeartbeat();
			} else if (creation) {
				throw creation;
			}
			const [job] = daemon.cronStore.listRlmHeartbeats(state.activeSessionId);
			expect(job).toMatchObject({ source: "rlm_heartbeat", prompt: instruction });
			const attempts: Array<{ reminder: boolean; turns: number | undefined; input: string }> = [];
			const answer = (retry: boolean) => (context: Context) => {
				const saved = restoreGoalState(readSavedSessionBranch(live.session.sessionFile!));
				const input = context.messages.map(getMessageText).join("\n");
				attempts.push({ reminder: input.includes(objective), turns: saved.turnsUsed, input });
				return retry
					? fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })
					: fauxAssistantMessage("artifact inspected");
			};
			live.setResponses(status === "active" ? [answer(true), answer(false)] : [answer(false)]);
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(job.nextRunAt!));
			await expect(daemon.runCronJob(job)).resolves.toBeUndefined();
			await live.session.waitForSessionInputIdle();
			expect(attempts).toEqual(
				status === "active"
					? Array.from({ length: 2 }, () => ({
							reminder: true,
							turns: 2,
							input: expect.stringContaining(instruction),
						}))
					: [{ reminder: false, turns: 1, input: expect.stringContaining(instruction) }],
			);
			expect(live.session.goalState.status).toBe(status === "active" ? "limit_reached" : "paused");
		} finally {
			vi.useRealTimers();
			live.cleanup();
		}
	});

	it.each(["native", "cotal"] as const)(
		"#268 AC-9 counts %s input only while the goal is active",
		async (transport) => {
			const { live, h, receive } = await liveFixture();
			const sender = await createHarness({
				persistSession: true,
				rlmDepth: 1,
				api: "ac9-worker",
				provider: "ac9-worker",
			});
			const state = makeState("sender", "target");
			state.runtime = {
				...state.runtime,
				session: sender.session,
				metadata: { ...state.runtime.metadata, parentSessionId: live.session.sessionId },
			} as ActiveSessionState["runtime"];
			h.internals.sessions.set("sender", state);
			h.internals.agentMessageTransport = transport;
			const daemon = h.internals as unknown as {
				createAgentMessageController(getState: () => ActiveSessionState): AgentSessionMessageController;
			};
			const idle = () => live.session.waitForSessionInputIdle();
			const send = async (id: string, message: string) => {
				if (transport === "native") {
					const receipt = await daemon
						.createAgentMessageController(() => state)
						.sendAgentMessage({ target: "target", message });
					expect(receipt).toMatchObject({ deliveryStatus: "delivered", message });
				} else {
					await receive({
						message,
						fromRelationship: "child",
						cotal: { id, deliveryCount: 1, attemptToken: id },
					});
				}
				await idle();
			};
			const seen: { turnsUsed?: number; messages: string[] }[] = [];
			const observe = (context: Context) => {
				const entries = SessionManager.open(live.session.sessionFile!).getEntries();
				seen.push({
					turnsUsed: restoreGoalState(entries).turnsUsed,
					messages: context.messages.map(getMessageText),
				});
				return fauxAssistantMessage("Ordinary message handled.");
			};
			try {
				// Keep the native idle goal continuation behind the existing mesh boundary.
				live.session.setMeshFollowUpPending(true);
				await startDaemonFixtureGoal(live, "delivery goal", [observe, observe, observe], 4);
				await idle();
				await send("delivery-active", "delivery while active");
				await live.session.promptFromGoalEditor("/goal pause");
				await send("delivery-paused", "delivery while paused");
				expect(seen.map(({ turnsUsed }) => turnsUsed)).toEqual([1, 2, 2]);
				const marker = "Continue working toward the active thread goal.";
				const reminders = seen.map(({ messages }) => messages.filter((text) => text.includes(marker)));
				expect(reminders.map((messages) => messages.length)).toEqual([1, 1, 0]);
				expect(reminders[1]).toEqual(reminders[0]);
				expect(seen[1].messages.join("\n").split("delivery while active")).toHaveLength(2);
				expect(seen[2].messages.join("\n").split("delivery while paused")).toHaveLength(2);
				expect(live.session.goalState).toMatchObject({ status: "paused", turnsUsed: 2 });
				expect(
					live.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === AGENT_MESSAGE_CUSTOM_TYPE),
				).toMatchObject([
					{ details: { fromRelationship: "child", message: "delivery while active" } },
					{ details: { fromRelationship: "child", message: "delivery while paused" } },
				]);
			} finally {
				sender.cleanup();
				live.cleanup();
			}
		},
	);

	async function stoppedFixture(
		options: Parameters<typeof createHarness>[0] = {},
		goalObjective?: string,
	): Promise<StopFixture> {
		const fixture = await liveFixture(options, true);
		const { live, started, release } = fixture;
		try {
			const blocked = fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			const running = (async () => {
				if (goalObjective !== undefined) {
					await startDaemonFixtureGoal(live, goalObjective, [blocked]);
					await live.session.waitForSessionInputIdle();
				} else {
					live.setResponses([blocked]);
					await live.session.prompt("work to stop");
				}
			})();
			await Promise.race([
				started.promise,
				running.then(() => {
					throw new Error("The wait tool was not reached.");
				}),
			]);
			const stopping = live.session.abort({ userStop: true });
			release.resolve();
			await stopping;
			await running;
			return fixture;
		} catch (error) {
			release.resolve();
			live.cleanup();
			throw error;
		}
	}

	const stopEntryPointAndOfferOrderingCases = [
		...stopEntryPoints.map((entry) => ({ entry, timing: "after-deferral" as const })),
		{ entry: "kill", timing: "before-offer" },
		{ entry: "abort", timing: "before-offer" },
	] as const;
	it.each(stopEntryPointAndOfferOrderingCases)(
		"AC-13 persists $entry at $timing before held delivery",
		async ({ entry, timing }) => {
			const fixture = await liveFixture({}, true);
			const { live, h, state, started, release, aborted, receive } = fixture;
			let reopened: Harness | undefined;
			let stopping: Promise<void> | undefined;
			let offering: Promise<void> | undefined;
			live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
			const running = live.session.prompt("work to stop");
			try {
				await started.promise;
				if (timing === "after-deferral") {
					await receive(heldOffer());
					expect(h.frames().at(-1)).toMatchObject({ data: { status: "deferred", reason: "run_active" } });
				}
				stopping = stopThrough(fixture, entry);
				await aborted.promise;
				if (timing === "before-offer") {
					const offered = receive(heldOffer());
					offering =
						entry === "kill" ? expect(offered).rejects.toThrow("Active session target is closing") : offered;
				}
				await offering;
				if (entry !== "kill" || timing !== "before-offer")
					expect(h.frames()).toContainEqual(
						expect.objectContaining({
							command: "worker_deliver_message",
							data: { status: "deferred", reason: "run_active" },
						}),
					);
				expect(stopNotes(live)).toHaveLength(0);
				release.resolve();
				await stopping;
				await running;
				await live.session.abort({ userStop: false });
				expect(stopNotes(live)).toHaveLength(1);
				expect(readFileSync(live.session.sessionFile!, "utf8").split('"customType":"agent_stop"')).toHaveLength(2);
				if (entry === "kill") {
					reopened = await createHarness({ existingSessionFile: live.session.sessionFile!, persistSession: true });
					state.runtime = { ...state.runtime, session: reopened.session } as ActiveSessionState["runtime"];
					h.internals.sessions.set("target", state);
				}
				const target = reopened ?? live;
				let input = "";
				target.setResponses([
					async (context) => {
						input = await serializedInput(target, context);
						return fauxAssistantMessage("FYI handled");
					},
				]);
				const completion = target.session.waitForAgentMessagePromptCompletion("agentmsg_ac13-held");
				await receive(heldOffer("ac13-held", "next"));
				await target.session.waitForSessionInputIdle();
				expect(target.eventsOfType("agent_start")).toHaveLength(1);
				if (!reopened) {
					expect(target.session.hasQueuedAgentMessage("agentmsg_ac13-held")).toBe(true);
					expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual([]);
					target.session.resumeQueuedWork();
				}
				await completion;
				expect(input.split("The user stopped the previous work.")).toHaveLength(2);
				expect(input.indexOf("The user stopped")).toBeLessThan(input.indexOf("held FYI ac13-held"));
				expect(h.frames()).toContainEqual({
					type: "agent_message_persisted",
					cotalId: "ac13-held",
					attemptToken: "next",
				});
			} finally {
				release.resolve();
				await Promise.allSettled([running, stopping, offering]);
				reopened?.cleanup();
				live.cleanup();
			}
		},
	);

	it("keeps a previous user stop when the session reopens after kill", async () => {
		const fixture = await liveFixture();
		const { live, h, state, receive } = fixture;
		let reopened: Harness | undefined;
		try {
			live.setResponses([fauxAssistantMessage("saved history")]);
			await live.session.prompt("keep this session");
			const marker = join(live.sessionManager.getSessionArtifactDir()!, "user-stop");
			await stopThrough(fixture, "abort");
			await stopThrough(fixture, "kill");
			expect(existsSync(marker)).toBe(true);

			reopened = await createHarness({ existingSessionFile: live.session.sessionFile!, persistSession: true });
			state.runtime = { ...state.runtime, session: reopened.session } as ActiveSessionState["runtime"];
			h.internals.sessions.set("target", state);
			reopened.setResponses([fauxAssistantMessage("FYI handled")]);
			await receive(heldOffer());
			await reopened.session.waitForSessionInputIdle();
			expect(reopened.eventsOfType("agent_start")).toHaveLength(0);
			expect(reopened.session.hasQueuedAgentMessage("agentmsg_ac13-held")).toBe(true);
		} finally {
			reopened?.cleanup();
			live.cleanup();
		}
	});

	it.each([
		["prompt", { streamingBehavior: "followUp" }, true],
		["prompt", { streamingBehavior: "followUp", source: "rpc" }, false],
		["steer", {}, true],
		["follow_up", {}, true],
	] as const)("#673 %s %o on a stopped session lifts the stop: %s", async (type, extra, lifts) => {
		const fixture = await liveFixture();
		const { live, h } = fixture;
		try {
			await stopThrough(fixture, "abort");
			live.setResponses([fauxAssistantMessage("reply handled")]);
			const answered = createDeferred();
			const write = h.socket.write;
			h.socket.write = (data) => {
				const written = write(data);
				if (h.frames().at(-1)?.id === "input") answered.resolve();
				return written;
			};
			await h.internals.handleLine(
				h.client,
				JSON.stringify({ id: "input", type, activeSessionId: "target", message: "reply", ...extra }),
			);
			await answered.promise;
			await live.session.waitForSessionInputIdle();

			expect(live.session.isUserStopped).toBe(!lifts);
		} finally {
			live.cleanup();
		}
	});

	it("#673 refuses an RPC prompt that a stop catches in an input handler", async () => {
		const reached = createDeferred();
		const gate = createDeferred();
		const { live, h } = await liveFixture({
			extensionFactories: [
				(pi) =>
					pi.on("input", async () => {
						reached.resolve();
						await gate.promise;
					}),
			],
		});
		try {
			const answered = createDeferred();
			const write = h.socket.write;
			h.socket.write = (data) => {
				const written = write(data);
				if (h.frames().at(-1)?.id === "input") answered.resolve();
				return written;
			};
			await h.internals.handleLine(
				h.client,
				JSON.stringify({ id: "input", type: "prompt", activeSessionId: "target", message: "x", source: "rpc" }),
			);
			await reached.promise;
			live.session.requestAbort({ userStop: true });
			gate.resolve();
			await answered.promise;

			expect(h.frames().find((frame) => frame.id === "input")).toMatchObject({ success: false });
			expect(live.session.queuedActionCount).toBe(0);
			expect(live.session.isUserStopped).toBe(true);
		} finally {
			gate.resolve();
			live.cleanup();
		}
	});

	it.each([
		["prompt", "interactive", true],
		["prompt", undefined, false],
		["steer", undefined, true],
		["follow_up", undefined, true],
	] as const)("#376 handles %s (source=%s) after reopening a stopped session", async (type, source, admitted) => {
		const fixture = await liveFixture();
		const { live, h, state } = fixture;
		let reopened: Harness | undefined;
		try {
			live.sessionManager.flushNow();
			const marker = join(live.sessionManager.getSessionArtifactDir()!, "user-stop");
			await stopThrough(fixture, "abort");
			await live.session.disposeAsync({ kernelSnapshot: false });
			reopened = await createHarness({ existingSessionFile: live.session.sessionFile!, persistSession: true });
			state.runtime = { ...state.runtime, session: reopened.session } as ActiveSessionState["runtime"];
			reopened.setResponses([fauxAssistantMessage("reply handled")]);
			expect(reopened.session.isQueuedWorkSuspended).toBe(true);
			const responseWritten = createDeferred();
			const write = h.socket.write;
			h.socket.write = (data) => {
				const written = write(data);
				if (h.frames().at(-1)?.id === "reopened-input") responseWritten.resolve();
				return written;
			};
			await h.internals.handleLine(
				h.client,
				JSON.stringify({
					id: "reopened-input",
					type,
					activeSessionId: "target",
					message: "reply",
					source,
				}),
			);
			await responseWritten.promise;
			await reopened.session.waitForSessionInputIdle();
			const response = h.frames().find((frame) => frame.id === "reopened-input");
			expect(response).toMatchObject(
				admitted
					? { command: type, success: true }
					: { command: type, success: false, error: expect.stringContaining("queued session input is suspended") },
			);
			expect(reopened.eventsOfType("agent_start")).toHaveLength(admitted ? 1 : 0);
			expect(reopened.session.isQueuedWorkSuspended).toBe(!admitted);
			expect(existsSync(marker)).toBe(!admitted);
		} finally {
			reopened?.cleanup();
			live.cleanup();
		}
	});

	it.each([
		{ storage: "saved", stopped: false },
		{ storage: "saved", stopped: true },
		{ storage: "no-session", stopped: false },
		{ storage: "no-session", stopped: true },
		{ storage: "saved", stopped: true, failedSave: true },
		{ storage: "saved", stopped: true, cancelFirst: true },
	])(
		"preserves the stop across update preparation ($storage, stopped=$stopped, failedSave=$failedSave, cancelFirst=$cancelFirst)",
		async ({ storage, stopped, failedSave, cancelFirst }) => {
			const fixture = await liveFixture({ persistSession: storage === "saved" });
			const { live, h, state } = fixture;
			state.runtime.dispose = async () => live.session.disposeAsync({ kernelSnapshot: false });
			try {
				live.setResponses([fauxAssistantMessage("saved history")]);
				await live.session.prompt("keep this session");
				const pause = live.session.acquireQueuedWorkPause();
				try {
					await live.session.followUp("work queued for update");
					if (stopped) await stopThrough(fixture, "abort");
					const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
					const artifactDir = live.sessionManager.getSessionArtifactDir();
					try {
						if (failedSave) {
							chmodSync(artifactDir!, 0o500);
							await live.session.followUp("work not saved");
						}
						if (cancelFirst) {
							await h.internals.handleLine(h.client, JSON.stringify({ type: "worker_prepare_update" }));
							await h.internals.handleLine(h.client, JSON.stringify({ type: "worker_cancel_update" }));
							expect(live.session.queuedActionCount).toBe(1);
						}
						await h.internals.handleLine(h.client, JSON.stringify({ type: "worker_prepare_update" }));
					} finally {
						if (failedSave) chmodSync(artifactDir!, 0o700);
						warn.mockRestore();
					}
					const queued = [{ payload: { text: "work queued for update" } }];
					// After a failed save, the record still holds the first item.
					const inManifest = failedSave ? [{ payload: { text: "work not saved" } }] : stopped ? [] : queued;
					expect(h.frames().at(-1)).toMatchObject({
						command: "worker_prepare_update",
						success: true,
						data: { sessions: [{ queue: { actions: { actions: inManifest } } }] },
					});
					const stopPath = join(live.sessionManager.getSessionArtifactDir()!, "user-stop");
					const stopRecord = existsSync(stopPath) ? readFileSync(stopPath, "utf8") : undefined;
					await h.internals.handleLine(h.client, JSON.stringify({ type: "worker_commit_update" }));
					expect(h.frames().at(-1)).toMatchObject({ command: "worker_commit_update", success: true });
					if (stopped) expect(stopRecord).toContain("work queued for update");
					else expect(stopRecord).toBeUndefined();
					expect(
						readFileSync(live.session.sessionFile!, "utf8").includes("<prime_agent_update_interrupted>"),
					).toBe(!stopped);
				} finally {
					pause.release();
				}
			} finally {
				live.cleanup();
			}
		},
	);

	function blockStopRecordWrite(live: Harness): () => void {
		const artifactDir = live.sessionManager.getSessionArtifactDir()!;
		const savedDir = `${artifactDir}-saved`;
		mkdirSync(artifactDir, { recursive: true });
		renameSync(artifactDir, savedDir);
		try {
			writeFileSync(artifactDir, "block artifact directory creation");
		} catch (error) {
			renameSync(savedDir, artifactDir);
			throw error;
		}
		return () => {
			rmSync(artifactDir);
			renameSync(savedDir, artifactDir);
		};
	}

	it("keeps a failed user stop in memory but not on reopen", async () => {
		const fixture = await liveFixture();
		const { live } = fixture;
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		let reopened: Harness | undefined;
		try {
			live.sessionManager.flushNow();
			const restoreArtifacts = blockStopRecordWrite(live);
			try {
				await stopThrough(fixture, "abort");
				expect(live.session.isQueuedWorkSuspended).toBe(true);
				expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not persist user stop record"));
			} finally {
				restoreArtifacts();
			}
			await live.session.disposeAsync({ kernelSnapshot: false });
			reopened = await createHarness({ existingSessionFile: live.session.sessionFile!, persistSession: true });
			expect(reopened.session.isQueuedWorkSuspended).toBe(false);
		} finally {
			warn.mockRestore();
			reopened?.cleanup();
			live.cleanup();
		}
	});

	it("AC-13 persists a non-run stop with no assistant entry before the next provider request", async () => {
		const { live, receive, h, state } = await liveFixture();
		let reopened: Harness | undefined;
		const entered = createDeferred();
		const release = createDeferred();
		const bashWork = live.session.executeBash("fixture work", undefined, {
			operations: {
				exec: async () => {
					entered.resolve();
					await release.promise;
					return { exitCode: 0 };
				},
			},
		});
		let input = "";
		try {
			await entered.promise;
			expect(live.eventsOfType("agent_start")).toHaveLength(0);
			expect(live.session.messages.filter((message) => message.role === "assistant")).toEqual([]);
			await h.internals.handleLine(h.client, JSON.stringify({ type: "abort", activeSessionId: "target" }));
			await live.session.abort({ userStop: false });
			expect(stopNotes(live)).toHaveLength(1);
			expect(SessionManager.open(live.session.sessionFile!).getEntries()).toEqual(
				expect.arrayContaining([expect.objectContaining({ type: "custom_message", customType: "agent_stop" })]),
			);
			release.resolve();
			await bashWork;
			reopened = await createHarness({ existingSessionFile: live.session.sessionFile!, persistSession: true });
			state.runtime = { ...state.runtime, session: reopened.session } as ActiveSessionState["runtime"];
			const target = reopened;
			const completion = target.session.waitForAgentMessagePromptCompletion("agentmsg_ac13-held");
			target.setResponses([
				async (context) => {
					input = await serializedInput(target, context);
					return fauxAssistantMessage("handled");
				},
			]);
			await receive(heldOffer());
			await target.session.waitForSessionInputIdle();
			expect(target.eventsOfType("agent_start")).toHaveLength(0);
			expect(target.session.isQueuedWorkSuspended).toBe(true);
			target.session.resumeQueuedWork();
			await completion;
			expect(target.eventsOfType("agent_start")).toHaveLength(1);
			expect(input.split("The user stopped the previous work.")).toHaveLength(2);
			expect(input.indexOf("The user stopped")).toBeLessThan(input.indexOf("held FYI ac13-held"));
		} finally {
			release.resolve();
			await bashWork;
			reopened?.cleanup();
			live.cleanup();
		}
	});

	it.each(["abort_and_clear_queue", "connection-clear"] as const)(
		"AC-13 clear-to-idle through %s records no stop note",
		async (entry) => {
			const fixture = await liveFixture();
			const { live } = fixture;
			const pause = live.session.acquireQueuedWorkPause();
			try {
				await live.session.followUp("only queued work");
				expect(live.session.isSessionActive).toBe(true);
				await stopThrough(fixture, entry);
				await live.session.abort({ userStop: false });
				expect(live.session.isSessionActive).toBe(false);
				expect(live.session.queuedActionCount).toBe(0);
				expect(stopNotes(live)).toEqual([]);
			} finally {
				pause.release();
				live.cleanup();
			}
		},
	);

	it("AC-13 records one note for each distinct active stop", async () => {
		const { live } = await liveFixture();
		try {
			for (let index = 0; index < 2; index++) {
				const entered = createDeferred();
				live.setResponses([
					async (_context, options) => {
						entered.resolve();
						await new Promise<void>((resolve) =>
							options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
						);
						return fauxAssistantMessage("", { stopReason: "aborted" });
					},
				]);
				const running = live.session.prompt(`work ${index}`, { liftUserStop: true });
				await entered.promise;
				await live.session.abort({ userStop: true });
				await running;
				expect(stopNotes(live)).toHaveLength(index + 1);
			}
			expect(
				SessionManager.open(live.session.sessionFile!)
					.getEntries()
					.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_stop"),
			).toHaveLength(2);
		} finally {
			live.cleanup();
		}
	});

	function compactingStoppedFixture() {
		return stoppedFixture(
			{
				tools: [
					{
						name: "ipython",
						label: "Unused ipython",
						description: "Fixture",
						parameters: Type.Object({}),
						execute: async () => {
							throw new Error("Unexpected kernel call");
						},
					},
				],
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) =>
						pi.on("session_before_compact", async (event) => ({
							compaction: {
								summary: "compacted work",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						})),
				],
			},
			"finish after compacting",
		);
	}

	it("AC-13 compaction keeps the user-stop wait while the stopped goal is paused", async () => {
		const { live, receive } = await compactingStoppedFixture();
		try {
			await receive(heldOffer());
			await live.session.waitForSessionInputIdle();
			live.session.setMeshFollowUpPending(true);
			await live.session.compact();
			await live.session.waitForSessionInputIdle();
			expect(live.eventsOfType("compaction_end").at(-1)).toMatchObject({
				aborted: false,
				result: { summary: "compacted work" },
			});
			expect(live.session.goalState).toMatchObject({ status: "paused", lastReason: GOAL_USER_STOP_PAUSE_REASON });
			expect(live.session.isQueuedWorkSuspended).toBe(true);
			expect(live.session.hasQueuedAgentMessage("agentmsg_ac13-held")).toBe(true);
			expect(live.eventsOfType("agent_start")).toHaveLength(1);
		} finally {
			live.cleanup();
		}
	});

	it.each(["prompt", "steer", "follow-up", "resume_queue", "delete", "update-restart"] as const)(
		"AC-13 releases held follow-ups on user action (%s)",
		async (input) => {
			const fixture = await stoppedFixture();
			const { live, h, state, receive } = fixture;
			let restarted: Harness | undefined;
			try {
				await receive(heldOffer());
				await live.session.waitForSessionInputIdle();
				expect(live.eventsOfType("agent_start")).toHaveLength(1);
				expect(live.session.hasQueuedAgentMessage("agentmsg_ac13-held")).toBe(true);
				let completion =
					input === "update-restart"
						? undefined
						: live.session.waitForAgentMessagePromptCompletion("agentmsg_ac13-held");
				if (input === "update-restart") {
					live.session.abortForUpdateRestart();
					const snapshot = live.session.getSessionActionRecoverySnapshot();
					restarted = await createHarness({
						existingSessionFile: live.session.sessionFile!,
						persistSession: true,
					});
					state.runtime = { ...state.runtime, session: restarted.session } as ActiveSessionState["runtime"];
					restarted.setResponses([fauxAssistantMessage("restored FYI")]);
					completion = restarted.session.waitForAgentMessagePromptCompletion("agentmsg_ac13-held");
					await restarted.session.restoreSessionActions(snapshot);
					expect(restarted.session.isQueuedWorkSuspended).toBe(true);
					await receive(heldOffer("ac13-held", "restart"));
					await restarted.session.waitForSessionInputIdle();
					expect(restarted.eventsOfType("agent_start")).toHaveLength(0);
					await h.internals.handleLine(
						h.client,
						JSON.stringify({ type: "resume_queue", activeSessionId: "target" }),
					);
				} else {
					live.setResponses([
						...(input === "prompt" || input === "steer" || input === "follow-up"
							? [fauxAssistantMessage("ordinary work complete")]
							: []),
						fauxAssistantMessage("FYI handled"),
					]);
					if (input === "prompt") await live.session.prompt("next ordinary user prompt", { liftUserStop: true });
					else if (input === "steer")
						await live.session.steer("user steering", undefined, { resumeIfIdle: true, liftUserStop: true });
					else if (input === "follow-up")
						await live.session.followUp("user follow-up", undefined, { resumeIfIdle: true, liftUserStop: true });
					else if (input === "resume_queue") {
						await h.internals.handleLine(
							h.client,
							JSON.stringify({ type: "resume_queue", activeSessionId: "target" }),
						);
						expect(h.frames()).toContainEqual(
							expect.objectContaining({ command: "resume_queue", success: true }),
						);
					} else if (input === "delete") {
						await live.session.followUp("delete this queued item");
						await h.internals.handleLine(
							h.client,
							JSON.stringify({
								type: "mutate_queued_message",
								activeSessionId: "target",
								lane: "followUp",
								index: 0,
								expectedText: "delete this queued item",
								mutation: { type: "delete" },
							}),
						);
						expect(h.frames()).toContainEqual(
							expect.objectContaining({ command: "mutate_queued_message", data: { status: "applied" } }),
						);
					}
				}
				const target = restarted ?? live;
				expect(target.session.isQueuedWorkSuspended).toBe(false);
				await completion;
				await target.session.waitForSessionInputIdle();
				const startsOwnRun = input === "prompt" || input === "steer" || input === "follow-up";
				expect(target.eventsOfType("agent_start")).toHaveLength(restarted ? 1 : startsOwnRun ? 3 : 2);
				expect(target.session.hasQueuedAgentMessage("agentmsg_ac13-held")).toBe(false);
			} finally {
				restarted?.cleanup();
				live.cleanup();
			}
		},
	);

	it.each([
		["disposal", "Cannot resume queued work because the session is disposing or disposed."],
		["input pause", "Cannot resume queued work while session input admission is paused."],
		["update restart", "Cannot resume queued work while the session is preparing for an update restart."],
		["deferred notice with queued-work pause", "Cannot resume deferred queued work while queued work is paused."],
		["empty queue", "No queued work to resume"],
	] as const)("#376 reports a resume_queue refusal for %s without lifting the stop", async (reason, error) => {
		const { live, h } = await liveFixture();
		const { session, sessionManager } = live;
		const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
		let pause: { release(): void } | undefined;
		try {
			session.requestAbort({ userStop: true });
			if (reason === "deferred notice with queued-work pause") {
				session.restorePendingNextTurnMessages([
					createRlmChildTerminalNoticeMessage({ kind: "cancelled", childId: "child", sessionName: "child" }),
				]);
				pause = session.acquireQueuedWorkPause();
			} else if (reason !== "empty queue") {
				await session.followUp("work to resume");
			}
			if (reason === "disposal") session.dispose();
			if (reason === "input pause") pause = session.acquireSessionInputPause();
			if (reason === "update restart") session.abortForUpdateRestart();
			await h.internals.handleLine(h.client, JSON.stringify({ type: "resume_queue", activeSessionId: "target" }));
			expect(h.frames().at(-1)).toMatchObject({ command: "resume_queue", success: false, error });
			expect(session.isQueuedWorkSuspended).toBe(true);
			expect(readFileSync(marker, "utf8")).toMatch(/^stopped\n/);
		} finally {
			pause?.release();
			live.cleanup();
		}
	});

	it("#376 acknowledges resume_queue when a new pause holds the deferred notice", async () => {
		const { live, h } = await liveFixture();
		const { session, sessionManager } = live;
		const marker = join(sessionManager.getSessionArtifactDir()!, "user-stop");
		const notice = createRlmChildTerminalNoticeMessage({ kind: "cancelled", childId: "child", sessionName: "child" });
		session.requestAbort({ userStop: true });
		session.restorePendingNextTurnMessages([notice]);
		let pause: { release(): void } | undefined;
		const unsubscribe = session.subscribeSessionInputCheckpoint(() => {
			pause ??= session.acquireQueuedWorkPause();
		});
		try {
			await h.internals.handleLine(h.client, JSON.stringify({ type: "resume_queue", activeSessionId: "target" }));
			expect(h.frames().at(-1)).toMatchObject({ command: "resume_queue", success: true });
			expect(existsSync(marker)).toBe(false);
			expect(session.getPendingNextTurnMessageSnapshots()).toEqual([notice]);
			live.setResponses([fauxAssistantMessage("notice handled")]);
			unsubscribe();
			pause?.release();
			await session.waitForSessionInputIdle();
			expect(
				session.messages.filter((message) => message.role === "custom" && message.customType === notice.customType),
			).toEqual([notice]);
		} finally {
			unsubscribe();
			pause?.release();
			live.cleanup();
		}
	});

	it("AC-13 same-lane reorder keeps the user-stop wait", async () => {
		const { live, h, receive } = await stoppedFixture();
		try {
			await receive(heldOffer());
			await live.session.followUp("second queued item", undefined, { priority: "background" });
			const [first] = live.session.getSessionActionSnapshot().followUps;
			expect(first).toBe("Agent message received: held FYI ac13-held");
			await h.internals.handleLine(
				h.client,
				JSON.stringify({
					type: "mutate_queued_message",
					activeSessionId: "target",
					lane: "followUp",
					index: 0,
					expectedText: first,
					mutation: { type: "move", direction: 1 },
				}),
			);
			expect(h.frames()).toContainEqual(
				expect.objectContaining({ command: "mutate_queued_message", data: { status: "applied" } }),
			);
			await live.session.waitForSessionInputIdle();
			expect(live.session.getSessionActionSnapshot().followUps).toEqual(["second queued item", first]);
			expect(live.session.isQueuedWorkSuspended).toBe(true);
			expect(live.eventsOfType("agent_start")).toHaveLength(1);
			expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual([]);
			live.setResponses([fauxAssistantMessage("second complete"), fauxAssistantMessage("FYI complete")]);
			live.session.resumeQueuedWork();
			await live.session.waitForAgentMessagePromptCompletion("agentmsg_ac13-held");
			expect(live.eventsOfType("agent_start")).toHaveLength(3);
		} finally {
			live.cleanup();
		}
	});

	it.each(["input-pause", "update-restart"] as const)(
		"AC-13 interrupt preserves suspension under %s",
		async (suspension) => {
			const { live, receive, h } = await stoppedFixture();
			let pause: { release(): void } | undefined;
			try {
				await receive(heldOffer());
				await live.session.steer("queued user steering");
				if (suspension === "input-pause") pause = live.session.acquireSessionInputPause();
				else live.session.abortForUpdateRestart();
				expect(live.session.abortAndSendQueued()).toBe(false);
				if (suspension === "input-pause") await live.session.abort({ userStop: false });
				pause?.release();
				pause = undefined;
				await live.session.waitForSessionInputIdle();
				expect(live.session.isQueuedWorkSuspended).toBe(true);
				expect(live.session.hasQueuedAgentMessage("agentmsg_ac13-held")).toBe(true);
				expect(live.eventsOfType("agent_start")).toHaveLength(1);
				expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual([]);
				live.setResponses([fauxAssistantMessage("steering complete"), fauxAssistantMessage("FYI complete")]);
				live.session.resumeQueuedWork();
				await live.session.waitForAgentMessagePromptCompletion("agentmsg_ac13-held");
				expect(live.eventsOfType("agent_start")).toHaveLength(3);
			} finally {
				pause?.release();
				live.cleanup();
			}
		},
	);

	it("AC-13 no-input child settlement after a user stop starts no idle goal run", async () => {
		const child = await createHarness({});
		const entered = createDeferred();
		const release = createDeferred();
		child.setResponses([
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("child settled");
			},
		]);
		let bashWork: Promise<unknown> | undefined;
		const { live } = await liveFixture({
			rlmDepth: 0,
			rlmMaxDepth: 1,
			subagentRuntimeHost: {
				createRlmSubagentRuntime: async () => ({ session: child.session }),
				deleteRlmSubagentRuntime: async () => {},
			},
		});
		try {
			await live.session.runRlmChild("child work", { name: "stop-fixture-child" });
			await entered.promise;
			await startDaemonFixtureGoal(live, "stopped goal", [
				fauxAssistantMessage("waiting for child"),
				fauxAssistantMessage("Unexpected goal continuation"),
				fauxAssistantMessage("Unexpected follow-up"),
			]);
			await live.session.waitForSessionInputIdle();
			expect(live.session.hasRunningRlmChildren()).toBe(true);
			expect(live.session.goalState.continuationsUsed).toBe(0);
			const bashEntered = createDeferred();
			bashWork = live.session.executeBash("work to stop", undefined, {
				operations: {
					exec: async () => {
						bashEntered.resolve();
						await release.promise;
						return { exitCode: 0 };
					},
				},
			});
			await bashEntered.promise;
			await live.session.abort({ userStop: true });
			release.resolve();
			await bashWork;
			await child.session.agent.waitForIdle();
			await live.session.waitForRlmQuiescence();
			await live.session.waitForSessionInputIdle();
			await live.session.agent.waitForIdle();
			expect(live.session.hasRunningRlmChildren()).toBe(false);
			expect(live.getPendingResponseCount()).toBe(2);
			expect(live.session.goalState).toMatchObject({
				status: "paused",
				lastReason: GOAL_USER_STOP_PAUSE_REASON,
				continuationsUsed: 0,
			});
			expect(live.eventsOfType("agent_start")).toHaveLength(1);
			expect(live.eventsOfType("agent_end")).toHaveLength(1);
			expect(live.session.queuedActionCount).toBe(0);
			expect(live.session.isQueuedWorkSuspended).toBe(true);
			expect(stopNotes(live)).toHaveLength(1);
		} finally {
			release.resolve();
			await bashWork;
			await child.session.agent.waitForIdle();
			live.cleanup();
			child.cleanup();
		}
	});

	it("AC-13 literal stop text does not abort active work or hold the later FYI", async () => {
		const { live, receive, started, release } = await liveFixture({}, true);
		live.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original completed"),
			fauxAssistantMessage("FYI completed"),
		]);
		const running = live.session.prompt("original work");
		try {
			await started.promise;
			await receive({
				message: "The user said stop. Stop the work.",
				cotal: { id: "literal", deliveryCount: 1, attemptToken: "literal" },
			});
			expect(stopNotes(live)).toEqual([]);
			expect(live.session.isQueuedWorkSuspended).toBe(false);
			release.resolve();
			await running;
			await receive(heldOffer());
			await live.session.waitForAgentMessagePromptCompletion("agentmsg_ac13-held");
			expect(live.eventsOfType("agent_start")).toHaveLength(3);
			expect(
				live.session.messages.filter((message) => message.role === "assistant" && message.stopReason === "aborted"),
			).toEqual([]);
			expect(stopNotes(live)).toEqual([]);
			expect(live.session.isQueuedWorkSuspended).toBe(false);
		} finally {
			release.resolve();
			await running;
			live.cleanup();
		}
	});

	it("AC-13 active update suspension alone creates no stop note", async () => {
		const { live, started, release, aborted } = await liveFixture({}, true);
		live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
		const running = live.session.prompt("active work");
		try {
			await started.promise;
			live.session.abortForUpdateRestart();
			await aborted.promise;
			release.resolve();
			await running;
			await live.session.waitForSessionInputIdle();
			expect(stopNotes(live)).toEqual([]);
			expect(readFileSync(live.session.sessionFile!, "utf8")).not.toContain('"customType":"agent_stop"');
			expect(live.eventsOfType("agent_start")).toHaveLength(1);
			expect(live.session.isQueuedWorkSuspended).toBe(true);
		} finally {
			release.resolve();
			await running;
			live.cleanup();
		}
	});

	it.each(["restart", "replacement", "two reopens"] as const)(
		"retained enrollment holds across %s until the user resumes",
		async (mode) => {
			const fixture = await liveFixture({}, true);
			const { live, h, state, started, release } = fixture;
			const brokerMocks = (["start", "stop", "provisionDmInbox", "provisionDlvInbox", "reissueAcl"] as const).map(
				(method) => vi.spyOn(CotalEndpoint.prototype, method).mockResolvedValue(undefined),
			);
			let mesh: MeshEndpoints | undefined;
			let reopened: Harness | undefined;
			let runtime: AgentSessionRuntime | undefined;
			let running: Promise<void> | undefined;
			let input = "";
			try {
				const meshRoot = join(live.tempDir, "mesh");
				mkdirSync(meshRoot);
				writeFileSync(
					join(meshRoot, "mesh.json"),
					JSON.stringify({ space: "prime", server: "nats://127.0.0.1:1" }),
				);
				writeFileSync(
					join(meshRoot, "signer.json"),
					JSON.stringify(stripSpaceAuth(await createSpaceAuth("prime"))),
					{ mode: 0o600 },
				);
				mesh = new MeshEndpoints({
					meshRoot,
					homeSocket: join(meshRoot, "home.sock"),
					log: vi.fn(),
					isCurrentRecipient: (recipient) => recipient === h.client,
					handoff: async (_record, _message, count, bind, _open, token) => {
						bind(h.client);
						await fixture.receive({
							...heldOffer("retained", token),
							cotal: { id: "retained", deliveryCount: count, attemptToken: token },
						});
						const receipt = h
							.frames()
							.filter((frame) => frame.command === "worker_deliver_message")
							.at(-1);
						return receipt.data.status === "deferred" ? receipt.data : undefined;
					},
				});
				const write = h.socket.write;
				h.socket.write = (data) => {
					const accepted = write(data);
					const frame = h.frames().at(-1);
					if (frame?.type === "agent_message_persisted")
						mesh!.confirmPersisted(frame.cotalId, h.client, frame.attemptToken);
					return accepted;
				};
				live.sessionManager.flushNow();
				await mesh.enroll(live.session.sessionId, live.session.sessionFile!);
				const enrollment = join(meshRoot, "enrollments", `${live.session.sessionId}.json`);
				const before = readFileSync(enrollment, "utf8");
				live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
				running = live.session.prompt("work to stop");
				await started.promise;
				const endpointFor = () =>
					(
						mesh as unknown as { sessions: Map<string, { endpoint: CotalEndpoint; handoff?: Promise<void> }> }
					).sessions.get(live.session.sessionId)!;
				const held = endpointFor();
				const ack = vi.fn();
				function offerRetained(endpoint: CotalEndpoint): void {
					endpoint.emit(
						"message",
						{
							id: "retained",
							ts: 0,
							space: "prime",
							from: { id: "local.peer", name: "peer" },
							to: "local.recipient",
							parts: [
								{ kind: "text", text: AGENT_MESSAGE_CAN_WAIT_HEADER },
								{ kind: "text", text: "held FYI retained" },
							],
						},
						{ durable: true, ack, nak: vi.fn() },
						{ kind: "dm" },
					);
				}
				offerRetained(held.endpoint);
				await held.handoff;
				expect(mesh.hasQueuedFollowUps(live.session.sessionId)).toBe(true);
				expect(ack).not.toHaveBeenCalled();
				const stopping = live.session.abort({ userStop: true });
				release.resolve();
				await stopping;
				await running;
				const factory: CreateAgentSessionRuntimeFactory = async (options) => {
					reopened = await createHarness({
						existingSessionFile: options.sessionManager.getSessionFile()!,
						persistSession: true,
					});
					return {
						session: reopened.session,
						services: makeRuntimeServices(live.tempDir, live.tempDir),
						diagnostics: [],
					} as never;
				};
				if (mode === "replacement") {
					runtime = new AgentSessionRuntime(
						live.session,
						makeRuntimeServices(live.tempDir, live.tempDir),
						factory,
					);
					state.runtime = runtime;
					runtime.setReplacementBarrier(async () => {
						const enrollment = await mesh!.beginReplacement(live.session.sessionId, h.client, "ac13-replacement");
						if (!enrollment) throw new Error("Missing retained enrollment");
						return {
							finish: async (outcome) => {
								await mesh!.finishReplacement(
									live.session.sessionId,
									enrollment,
									outcome,
									live.session.sessionFile!,
								);
							},
						};
					});
					await runtime.switchSession(live.session.sessionFile!);
				} else {
					await live.session.disposeAsync({ kernelSnapshot: false });
					const count = mode === "two reopens" ? 2 : 1;
					for (let i = 0; i < count; i++) {
						if (reopened) {
							await reopened.session.disposeAsync({ kernelSnapshot: false });
							reopened.cleanup();
						}
						reopened = await createHarness({
							existingSessionFile: live.session.sessionFile!,
							persistSession: true,
						});
						state.runtime = { ...state.runtime, session: reopened.session } as ActiveSessionState["runtime"];
						expect(reopened.session.isQueuedWorkSuspended).toBe(true);
						expect(mesh.hasQueuedFollowUps(live.session.sessionId)).toBe(true);
						expect(ack).not.toHaveBeenCalled();
					}
				}
				if (!reopened) throw new Error("Missing reopened session");
				const target = reopened;
				expect(readFileSync(enrollment, "utf8")).toBe(before);
				expect(target.session.sessionId).toBe(live.session.sessionId);
				expect(target.session.isQueuedWorkSuspended).toBe(true);
				const completion = target.session.waitForAgentMessagePromptCompletion("agentmsg_retained");
				target.setResponses([
					async (context) => {
						input = await serializedInput(target, context);
						return fauxAssistantMessage("retained FYI handled");
					},
				]);
				const holder = endpointFor();
				if (mode !== "replacement") {
					expect(holder).toBe(held);
					mesh.releaseDeferral(live.session.sessionId);
				} else {
					expect(holder).not.toBe(held);
					expect(ack).not.toHaveBeenCalled();
					offerRetained(holder.endpoint);
				}
				await holder.handoff;
				expect(
					h
						.frames()
						.filter((frame) => frame.command === "worker_deliver_message")
						.at(-1),
				).toMatchObject({
					success: true,
					data: { deliveryStatus: "queued" },
				});
				await target.session.waitForSessionInputIdle();
				expect(target.eventsOfType("agent_start")).toHaveLength(0);
				expect(target.session.getSessionActionSnapshot().followUps).toEqual([
					"Agent message received: held FYI retained",
				]);
				expect(ack).not.toHaveBeenCalled();
				await h.internals.handleLine(h.client, JSON.stringify({ type: "resume_queue", activeSessionId: "target" }));
				expect(h.frames()).toContainEqual(expect.objectContaining({ command: "resume_queue", success: true }));
				await completion;
				expect(target.eventsOfType("agent_start")).toHaveLength(1);
				expect(ack).toHaveBeenCalledOnce();
				expect(stopNotes(target)).toHaveLength(1);
				expect(input.split("The user stopped the previous work.")).toHaveLength(2);
				expect(input.indexOf("The user stopped")).toBeLessThan(input.indexOf("held FYI retained"));
				if (mode === "restart") {
					await target.session.disposeAsync({ kernelSnapshot: false });
					reopened = await createHarness({ existingSessionFile: live.session.sessionFile!, persistSession: true });
					target.cleanup();
					state.runtime = { ...state.runtime, session: reopened.session } as ActiveSessionState["runtime"];
					expect(reopened.session.isQueuedWorkSuspended).toBe(false);
					await fixture.receive(heldOffer("retained", "duplicate"));
					await reopened.session.waitForSessionInputIdle();
					expect(reopened.eventsOfType("agent_start")).toHaveLength(0);
					reopened.setResponses([fauxAssistantMessage("next follow-up handled")]);
					await fixture.receive(heldOffer("after-resume"));
					await reopened.session.waitForAgentMessagePromptCompletion("agentmsg_after-resume");
					expect(reopened.eventsOfType("agent_start")).toHaveLength(1);
				}
			} finally {
				release.resolve();
				await running;
				await mesh?.stop();
				await runtime?.dispose();
				reopened?.cleanup();
				live.cleanup();
				for (const mock of brokerMocks) mock.mockRestore();
			}
		},
	);

	it.each([
		["subagent", true],
		["subagent", false],
		["top-level", false],
	] as const)(
		"reopens a worker using the correct user-stop location (kind=%s, child directory supplied=%s)",
		async (kind, hasChildDir) => {
			const live = await createHarness();
			const h = harness(async (options) => ({
				session: new AgentSession({
					agent: new Agent({ initialState: { model: live.getModel() }, convertToLlm }),
					sessionManager: options.sessionManager,
					settingsManager: live.settingsManager,
					cwd: options.cwd,
					modelRegistry: live.session.modelRegistry,
					resourceLoader: live.session.resourceLoader,
				}),
				extensionsResult: live.session.resourceLoader.getExtensions(),
				services: makeRuntimeServices(options.cwd, options.agentDir),
				diagnostics: [],
			}));
			try {
				const parentDir = join(h.root, "sessions");
				const childDir = join(h.root, "session-artifacts", "parent", "sub-01234567");
				const child = SessionManager.create(h.root, childDir);
				child.flushNow();
				const artifacts = child.getSessionArtifactDir()!;
				mkdirSync(artifacts, { recursive: true });
				writeFileSync(join(artifacts, "user-stop"), "stopped\n");
				await h.authenticate();
				await h.internals.handleLine(
					h.client,
					JSON.stringify({
						type: "create",
						sessionPath: child.getSessionFile(),
						config: { sessionDir: parentDir },
						runtimeMetadata: { kind, createdAt: 1, ...(hasChildDir ? { sessionDir: childDir } : {}) },
					}),
				);
				expect(h.frames().at(-1)).toMatchObject({ command: "create", success: true });
				const [state] = h.internals.sessions.values();
				expect(state!.runtime.session.isQueuedWorkSuspended).toBe(kind === "subagent");
			} finally {
				try {
					for (const state of h.internals.sessions.values()) await state.runtime.dispose();
				} finally {
					live.cleanup();
				}
			}
		},
	);

	it.each(["partial", "resume_queue", "prompt"] as const)(
		"holds an idle follow-up after a damaged user stop record and handles %s",
		async (input) => {
			const { live, h, state, receive } = await liveFixture();
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			let reopened: Harness | undefined;
			let reopenedAgain: Harness | undefined;
			try {
				live.sessionManager.flushNow();
				const artifactDir = live.sessionManager.getSessionArtifactDir()!;
				mkdirSync(artifactDir, { recursive: true });
				const marker = join(artifactDir, "user-stop");
				if (input === "partial") writeFileSync(marker, "");
				else mkdirSync(marker);
				await live.session.disposeAsync({ kernelSnapshot: false });
				reopened = await createHarness({ existingSessionFile: live.session.sessionFile!, persistSession: true });
				state.runtime = { ...state.runtime, session: reopened.session } as ActiveSessionState["runtime"];
				reopened.setResponses([
					...(input === "prompt" ? [fauxAssistantMessage("prompt handled")] : []),
					fauxAssistantMessage("follow-up handled"),
				]);
				await receive(heldOffer());
				await reopened.session.waitForSessionInputIdle();
				expect(reopened.eventsOfType("agent_start")).toHaveLength(0);
				expect(reopened.session.isQueuedWorkSuspended).toBe(true);
				const readWarning = expect.stringContaining(`Incomplete or invalid stop record at ${marker}`);
				if (input === "partial") {
					expect(warn).toHaveBeenCalledWith(readWarning);
					return;
				}
				if (input === "resume_queue") {
					await h.internals.handleLine(
						h.client,
						JSON.stringify({ type: "resume_queue", activeSessionId: "target" }),
					);
					expect(h.frames()).toContainEqual(expect.objectContaining({ command: "resume_queue", success: true }));
				} else {
					await expect(reopened.session.prompt("new user input", { liftUserStop: true })).resolves.toBeUndefined();
				}
				await reopened.session.waitForSessionInputIdle();
				expect(reopened.eventsOfType("agent_start")).toHaveLength(input === "prompt" ? 2 : 1);
				expect(reopened.session.isQueuedWorkSuspended).toBe(false);
				expect(warn).toHaveBeenCalledWith(readWarning);
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining(
						`Could not clear user stop record at ${marker}. A later reopen may start stopped.`,
					),
				);
				expect(existsSync(marker)).toBe(true);

				await reopened.session.disposeAsync({ kernelSnapshot: false });
				reopenedAgain = await createHarness({
					existingSessionFile: live.session.sessionFile!,
					persistSession: true,
				});
				state.runtime = { ...state.runtime, session: reopenedAgain.session } as ActiveSessionState["runtime"];
				reopenedAgain.setResponses([fauxAssistantMessage("must wait after reopening")]);
				await receive(heldOffer("after-failed-clear"));
				await reopenedAgain.session.waitForSessionInputIdle();
				expect(reopenedAgain.eventsOfType("agent_start")).toHaveLength(0);
				expect(reopenedAgain.session.hasQueuedAgentMessage("agentmsg_after-failed-clear")).toBe(true);
			} finally {
				warn.mockRestore();
				reopenedAgain?.cleanup();
				reopened?.cleanup();
				live.cleanup();
			}
		},
	);

	it("AC-13 resumed non-user abort gives each held follow-up its own durable idle run", async () => {
		const gates = [checkpointGate(), checkpointGate(), checkpointGate()];
		const fixture = await stoppedFixture({
			extensionFactories: [
				(pi) =>
					pi.on("message_start", async (event) => {
						if (event.message.role !== "custom" || event.message.customType !== "agent_message") return;
						const id = (event.message.details as { id: string }).id;
						const index = ["agentmsg_multi-0", "agentmsg_multi-1", "agentmsg_multi-2"].indexOf(id);
						if (index < 0) throw new Error(`Unexpected agent message ${id}`);
						await gates[index].hold(undefined);
					}),
			],
		});
		const { live, h, receive } = fixture;
		let receiving: Promise<void> | undefined;
		const writtenAtAck: string[][] = [];
		const write = h.socket.write;
		h.socket.write = (data) => {
			const accepted = write(data);
			if (h.frames().at(-1)?.type === "agent_message_persisted")
				writtenAtAck.push(
					SessionManager.open(live.session.sessionFile!)
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message")
						.map((entry) => (entry as { details: { id: string } }).details.id),
				);
			return accepted;
		};
		try {
			live.setResponses([fauxAssistantMessage("ordinary prompt complete")]);
			await live.session.prompt("resume ordinary work", { liftUserStop: true });
			await live.session.abort({ userStop: false });
			for (let index = 0; index < gates.length; index++) {
				const id = `multi-${index}`;
				const completion = live.session.waitForAgentMessagePromptCompletion(`agentmsg_${id}`);
				live.setResponses([fauxAssistantMessage(`handled ${id}`)]);
				receiving = receive(heldOffer(id));
				await gates[index].entered;
				expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toHaveLength(index);
				expect(
					live.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message"),
				).toHaveLength(index);
				gates[index].released.resolve();
				await receiving;
				await completion;
				await live.session.waitForSessionInputIdle();
				expect(live.eventsOfType("agent_start")).toHaveLength(index + 3);
				expect(writtenAtAck[index]).toEqual(Array.from({ length: index + 1 }, (_, own) => `agentmsg_multi-${own}`));
			}
			expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual(
				[0, 1, 2].map((index) => ({
					type: "agent_message_persisted",
					cotalId: `multi-${index}`,
					attemptToken: "first",
				})),
			);
			expect(stopNotes(live)).toHaveLength(1);
		} finally {
			for (const gate of gates) gate.released.resolve();
			await receiving;
			live.cleanup();
		}
	});

	it.each([
		"idle",
		"in-run",
		"restart",
		"update",
		"failed",
		"abort-clear",
		"connection",
		"connection-clear",
		"kill",
	] as const)("records only active user stops before the next serialized provider input (%s)", async (mode) => {
		const { live, h, state, started, release, aborted, receive } = await liveFixture({}, true);
		const warning = vi.spyOn(console, "warn");
		const active = mode !== "idle" && mode !== "update";
		let reopened: Awaited<ReturnType<typeof createHarness>> | undefined;
		let running: Promise<void> | undefined;
		try {
			if (active) {
				live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
				running = live.session.prompt("work to abort");
				await started.promise;
			}
			if (mode === "failed")
				vi.spyOn(live.sessionManager, "flushNow").mockImplementationOnce(() => {
					throw new Error("stop note write failed");
				});
			if (mode === "kill")
				state.runtime = {
					...state.runtime,
					dispose: async () => live.session.disposeAsync({ kernelSnapshot: false }),
				} as ActiveSessionState["runtime"];
			let stopping: Promise<void> | undefined;
			if (mode === "update") live.session.abortForUpdateRestart();
			else if (mode === "connection" || mode === "connection-clear") {
				const connection = new InProcessAgentConnection({
					session: live.session,
					setRebindSession: () => {},
				} as unknown as AgentSessionRuntime);
				stopping = mode === "connection" ? connection.abort() : connection.abortAndClearQueue().then(() => {});
			} else
				stopping = h.internals.handleLine(
					h.client,
					JSON.stringify({
						id: "abort",
						type: mode === "kill" ? "kill" : mode === "abort-clear" ? "abort_and_clear_queue" : "abort",
						activeSessionId: "target",
					}),
				);
			if (active) {
				await aborted.promise;
				expect(
					live.session.messages.filter(
						(message) => message.role === "custom" && message.customType === "agent_stop",
					),
				).toHaveLength(0);
			}
			release.resolve();
			await stopping;
			await running;
			await live.session.abort();
			const notes = live.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_stop");
			const hasNote = active && mode !== "failed";
			expect(notes).toHaveLength(hasNote ? 1 : 0);
			if (mode === "failed") expect(warning).toHaveBeenCalledWith(expect.stringContaining("stop note write failed"));
			if (mode === "update" || mode === "kill") return;
			if (hasNote) expect(readFileSync(live.session.sessionFile!, "utf8")).toContain('"customType":"agent_stop"');
			if (mode === "restart") {
				reopened = await createHarness({ existingSessionFile: live.session.sessionFile!, persistSession: true });
				state.runtime = { ...state.runtime, session: reopened.session } as ActiveSessionState["runtime"];
			}
			const target = reopened ?? live;
			target.session.resumeQueuedWork();
			let nextContext: Context | undefined;
			target.setResponses([
				(context) => {
					nextContext = context;
					return fauxAssistantMessage("follow-up complete");
				},
			]);
			await receive({
				message: "held after abort",
				canWait: true,
				cotal: { id: "after-abort", deliveryCount: 2, attemptToken: "next" },
			});
			await target.session.waitForAgentMessagePromptCompletion("agentmsg_after-abort");
			expect(nextContext).toBeDefined();
			let serialized = "";
			const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
				serialized = String(options?.body);
				return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
			});
			try {
				const model: Model<"openai-responses"> = {
					...target.getModel(),
					api: "openai-responses",
					provider: "openai",
					baseUrl: "https://fixture.invalid/v1",
				};
				await streamOpenAIResponses(model, nextContext!, { apiKey: "fixture-key" }).result();
			} finally {
				fetch.mockRestore();
			}
			const input = JSON.stringify(JSON.parse(serialized).input);
			expect(input.split("The user stopped the previous work.")).toHaveLength(hasNote ? 2 : 1);
			if (hasNote) expect(input.indexOf("The user stopped")).toBeLessThan(input.indexOf("held after abort"));
			if (active) {
				expect(input).toContain("released");
				expect(input).not.toContain("No result provided");
				if (hasNote) expect(input.indexOf("released")).toBeLessThan(input.indexOf("The user stopped"));
			}
			expect(h.frames()).toContainEqual({
				type: "agent_message_persisted",
				cotalId: "after-abort",
				attemptToken: "next",
			});
		} finally {
			release.resolve();
			await running;
			reopened?.cleanup();
			warning.mockRestore();
			live.cleanup();
		}
	});

	it("logs stop-note flush failure and still resumes queued user work", async () => {
		const { live, started, release } = await liveFixture({}, true);
		const warning = vi.spyOn(console, "warn");
		live.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("queued work complete"),
		]);
		const running = live.session.prompt("work to stop");
		try {
			await started.promise;
			await live.session.steer("queued user work");
			vi.spyOn(live.sessionManager, "flushNow").mockImplementationOnce(() => {
				throw new Error("stop note write failed");
			});
			const restoreArtifacts = blockStopRecordWrite(live);
			try {
				expect(live.session.abortAndSendQueued()).toBe(true);
				expect(warning).not.toHaveBeenCalledWith(expect.stringContaining("Could not persist user stop record"));
			} finally {
				restoreArtifacts();
			}
			release.resolve();
			await running;
			await live.session.waitForIdle();
			expect(warning).toHaveBeenCalledWith(expect.stringContaining("stop note write failed"));
			expect(live.eventsOfType("agent_end")).toHaveLength(2);
			expect(live.session.messages).toContainEqual(
				expect.objectContaining({ role: "assistant", content: [{ type: "text", text: "queued work complete" }] }),
			);
		} finally {
			release.resolve();
			await running;
			warning.mockRestore();
			live.cleanup();
		}
	});

	it.each(["default-abort", "extension-abort", "dispose", "archive"] as const)(
		"does not record a user stop for %s",
		async (mode) => {
			let abortExtension: (() => void) | undefined;
			const { live, h, state, started, release, aborted } = await liveFixture(
				{
					extensionFactories: [
						(pi) => {
							pi.on("agent_start", (_event, ctx) => {
								abortExtension = () => ctx.abort();
							});
						},
					],
				},
				true,
			);
			state.runtime = {
				...state.runtime,
				dispose: async () => live.session.disposeAsync({ kernelSnapshot: false }),
			} as ActiveSessionState["runtime"];
			live.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("finished"),
			]);
			const running = live.session.prompt("active work");
			const settled = Promise.allSettled([running]);
			try {
				await started.promise;
				let stopping: Promise<void> | undefined;
				if (mode === "archive") {
					Object.assign(h.internals, { fencePeerTransports: () => {}, shutdown: async () => {} });
					stopping = h.internals.handleLine(
						h.client,
						JSON.stringify({ id: "archive", type: "worker_archive_and_shutdown" }),
					);
				} else if (mode === "extension-abort") {
					expect(abortExtension).toBeDefined();
					abortExtension!();
				} else if (mode === "dispose") await live.session.disposeAsync({ kernelSnapshot: false });
				else stopping = live.session.abort();
				if (mode !== "dispose") await aborted.promise;
				release.resolve();
				await stopping;
				await settled;
				expect(
					live.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_stop"),
				).toHaveLength(0);
			} finally {
				release.resolve();
				await settled;
				live.cleanup();
			}
		},
	);

	it.each(["cancel", "delete", "goal-mesh"] as const)("keeps RLM %s separate from user stops", async (mode) => {
		const child = await liveFixture({}, true);
		child.live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
		const parent = await createHarness({
			initialGoal: mode === "goal-mesh" ? { objective: "wait for the child" } : undefined,
			subagentRuntimeHost: {
				createRlmSubagentRuntime: async () => ({ session: child.live.session }),
				deleteRlmSubagentRuntime: async () => child.live.session.disposeAsync({ kernelSnapshot: false }),
			},
		});
		parent.setResponses([fauxAssistantMessage("waiting"), fauxAssistantMessage("child settled")]);
		try {
			const spawned = await parent.session.runRlmChild("child work", { name: "fixture-child" });
			await child.started.promise;
			if (mode === "goal-mesh") {
				parent.session.setMeshFollowUpPending(true);
				await parent.session.prompt("wait for child");
				parent.session.setMeshFollowUpPending(false);
				await (parent.session as unknown as { _meshGoalResume?: Promise<void> })._meshGoalResume;
				expect(parent.eventsOfType("agent_end")).toHaveLength(1);
				expect(parent.session.goalState.continuationsUsed).toBe(0);
				await parent.session.prompt("/goal pause");
			}
			if (mode === "delete") await parent.session.deleteRlmSubagent(spawned.rlm_child_id);
			else expect(parent.session.cancelRlmChildRun(spawned.rlm_child_id)).toBe(true);
			child.release.resolve();
			await parent.session.waitForRlmQuiescence();
			expect(
				child.live.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_stop"),
			).toHaveLength(0);
		} finally {
			child.release.resolve();
			parent.cleanup();
			child.live.cleanup();
		}
	});

	it.each(["shutdown", "replaced", "killed", "update"] as const)(
		"does not label lifecycle teardown as a user stop (%s)",
		async (reason) => {
			const { live, h, state, started, aborted, release } = await liveFixture({}, true);
			state.runtime = {
				...state.runtime,
				session: live.session,
				dispose: async () => live.session.disposeAsync({ kernelSnapshot: false }),
			} as ActiveSessionState["runtime"];
			live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
			const running = live.session.prompt("active work");
			try {
				await started.promise;
				const closing = (
					h.internals as unknown as {
						closeSession(
							state: ActiveSessionState,
							reason: "shutdown" | "replaced" | "killed" | "update",
						): Promise<void>;
					}
				).closeSession(state, reason);
				await aborted.promise;
				release.resolve();
				await closing;
				expect(
					live.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_stop"),
				).toHaveLength(0);
			} finally {
				release.resolve();
				await running;
				live.cleanup();
			}
		},
	);

	it.each([false, true])("AC-35 shares admission across supervisor sockets (reject: %s)", async (reject) => {
		const h = harness();
		await h.authenticate("cotal");
		const live = await createHarness({ persistSession: true });
		const fence = createDeferred();
		const entered = createDeferred();
		const joined = createDeferred();
		Object.assign(live.session, { _sessionActionCommitTail: fence.promise });
		const state = makeState("target");
		state.runtime = { ...state.runtime, session: live.session } as ActiveSessionState["runtime"];
		h.internals.sessions.set("target", state);
		live.sessionManager.flushNow();
		const originalAccept = live.session.acceptAgentMessagePrompt.bind(live.session);
		const accept = vi.spyOn(live.session, "acceptAgentMessagePrompt").mockImplementation((text, options) => {
			const accepting = originalAccept(text, options);
			entered.resolve();
			return accepting;
		});
		const persist = vi.spyOn(live.sessionManager, "onPersist");
		const secondWrites: Buffer[] = [];
		const persistedOnDisk: boolean[] = [];
		const secondSocket = Object.assign(new EventEmitter(), {
			destroyed: false,
			end: vi.fn(),
			write: (data: Buffer) => {
				secondWrites.push(data);
				if (decodeSecond().at(-1)?.type === "agent_message_persisted")
					persistedOnDisk.push(readFileSync(live.session.sessionFile!, "utf8").includes("agentmsg_overlap"));
				return true;
			},
		});
		const secondClient = { ...h.client, authenticated: false, socket: secondSocket } as unknown as DaemonSocketClient;
		const decodeSecond = () =>
			new PrivateFrameDecoder(isDaemonWorkerFrameHeader)
				.push(Buffer.concat(secondWrites))
				.map((frame) => JSON.parse(frame.payload.toString("utf8")));
		const command = {
			type: "worker_deliver_message",
			targetActiveSessionId: "target",
			message: "one entry",
			sender: { sessionName: "sender" },
			cotal: { id: "overlap", deliveryCount: 1, attemptToken: "S1" },
		} as const;
		const first = h.internals.receiveMeshMessage(h.client, command);
		void first.catch(() => undefined);
		let second: Promise<void> | undefined;
		try {
			await entered.promise;
			expect(live.session.hasPendingAdmissionWaiters).toBe(true);
			h.socket.destroyed = true;
			h.socket.emit("close");
			await h.internals.handleLine(
				secondClient,
				JSON.stringify({
					type: "worker_auth",
					token: "token",
					supervisorGeneration: "second",
					supervisorPid: process.pid,
					supervisorSocketPath: join(h.root, "supervisor.sock"),
					agentMessageTransport: "cotal",
				}),
			);
			expect(decodeSecond().at(-1)).toMatchObject({ command: "worker_auth", success: true });
			const checkQueued = live.session.hasQueuedAgentMessage.bind(live.session);
			vi.spyOn(live.session, "hasQueuedAgentMessage").mockImplementationOnce((id) => {
				joined.resolve();
				return checkQueued(id);
			});
			second = h.internals.receiveMeshMessage(secondClient, {
				...command,
				cotal: { ...command.cotal, deliveryCount: 2, attemptToken: "S2" },
			});
			void second.catch(() => undefined);
			await joined.promise;
			expect(persist).toHaveBeenCalledTimes(2); // Session custody and the retained shared observer.
			expect(accept).toHaveBeenCalledTimes(1);
			expect(live.session.getSessionActionSnapshot().queuedCount).toBe(0);
			expect(decodeSecond().filter((frame) => frame.type === "agent_message_persisted")).toEqual([]);
			Object.assign(h.internals, { agentMessagesPaused: reject });
			const failedDelivery = reject
				? expect(live.session.waitForAgentMessagePromptDelivery("agentmsg_overlap")).rejects.toThrow(
						"Agent messaging is paused",
					)
				: undefined;
			live.setResponses([fauxAssistantMessage("done")]);
			fence.resolve();
			if (reject) {
				await expect(first).rejects.toThrow("Agent messaging is paused");
				await expect(second).rejects.toThrow("Agent messaging is paused");
				await failedDelivery;
				expect(secondSocket.listenerCount("close")).toBe(0);
				expect(live.sessionManager.getEntries().filter((entry) => entry.type === "custom_message")).toHaveLength(0);
				expect(persistedOnDisk).toEqual([]);
				Object.assign(h.internals, { agentMessagesPaused: false });
				await h.internals.receiveMeshMessage(secondClient, {
					...command,
					cotal: { ...command.cotal, attemptToken: "fresh" },
				});
			} else await Promise.all([first, second]);
			await live.session.waitForAgentMessagePromptCompletion("agentmsg_overlap");
			live.sessionManager.flushNow();
			expect(accept).toHaveBeenCalledTimes(reject ? 2 : 1);
			expect(
				live.session.messages.filter(
					(message) => message.role === "custom" && message.customType === "agent_message",
				),
			).toHaveLength(1);
			expect(
				live.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message"),
			).toHaveLength(1);
			expect(readFileSync(live.session.sessionFile!, "utf8").split('"id":"agentmsg_overlap"')).toHaveLength(2);
			expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual([]);
			expect(decodeSecond().filter((frame) => frame.type === "agent_message_persisted")).toEqual([
				{ type: "agent_message_persisted", cotalId: "overlap", attemptToken: reject ? "fresh" : "S2" },
			]);
			expect(persistedOnDisk).toEqual([true]);
		} finally {
			fence.resolve();
			await Promise.allSettled([first, second]);
			accept.mockRestore();
			persist.mockRestore();
			live.cleanup();
		}
	});

	it.each(["during /resume", "during /import", "during job cancellation", "without a switch"] as const)(
		"peterkc/prime-agent#952 stopping an empty session keeps the session that replaced it: %s",
		async (scenario) => {
			const switching = createDeferred();
			const releaseSwitch = createDeferred();
			const closing = createDeferred();
			const releaseClose = createDeferred();
			const early = scenario === "during job cancellation";
			const live = await createHarness({
				persistSession: true,
				extensionFactories: [
					(pi) => {
						pi.on("session_shutdown", async (event) => {
							if (event.reason === "resume") {
								switching.resolve();
								await releaseSwitch.promise;
							} else {
								if (scenario !== "without a switch" && !early) await live.session.setSessionName("late name");
								closing.resolve();
								await releaseClose.promise;
							}
						});
					},
				],
			});
			const factory: CreateAgentSessionRuntimeFactory = async (options) =>
				({
					session: new AgentSession({
						agent: new Agent({
							getApiKey: () => "faux-key",
							initialState: {
								model: live.getModel(),
								systemPrompt: "Test",
								messages: options.sessionManager.buildSessionContext().messages,
							},
							convertToLlm,
						}),
						sessionManager: options.sessionManager,
						settingsManager: live.settingsManager,
						cwd: live.tempDir,
						modelRegistry: live.session.modelRegistry,
						resourceLoader: live.session.resourceLoader,
					}),
					services: makeRuntimeServices(live.tempDir, live.tempDir),
					diagnostics: [],
				}) as never;
			const h = harness(factory);
			vi.stubEnv("PATH", ""); // Delete in place, not through a trash command.
			const runtime = new AgentSessionRuntime(
				live.session,
				makeRuntimeServices(live.tempDir, live.tempDir),
				factory,
			);
			const daemon = h.internals as unknown as {
				addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState>;
				closeSession(state: ActiveSessionState, reason: "killed"): Promise<void>;
				cronStore: AgentCronJobStore;
			};
			const state = await daemon.addRuntime(runtime);
			if (early) {
				const cancelJobs = daemon.cronStore.cancelJobsForSession.bind(daemon.cronStore);
				vi.spyOn(daemon.cronStore, "cancelJobsForSession").mockImplementation(async (target) => {
					closing.resolve();
					await releaseClose.promise;
					return cancelJobs(target);
				});
			}
			const draft = live.session.sessionFile!;
			writeFileSync(draft, `${JSON.stringify(live.sessionManager.getHeader())}\n`);
			const saved = SessionManager.create(live.tempDir, join(live.tempDir, "saved"));
			saved.appendMessage({ role: "user", content: "keep me", timestamp: 1 });
			saved.appendMessage(fauxAssistantMessage("kept"));
			let source = saved.getSessionFile()!;
			let target = source;
			// The stop would take a loaded session without messages for the empty one.
			if (early) writeFileSync(source, `${JSON.stringify(saved.getHeader())}\n`);
			if (scenario === "during /import") {
				// A copy with the empty session's ID shares its artifact folder.
				const [, ...entries] = readFileSync(source, "utf8").split("\n");
				source = join(live.tempDir, "saved", "copy.jsonl");
				writeFileSync(source, [JSON.stringify(live.sessionManager.getHeader()), ...entries].join("\n"));
				target = join(dirname(draft), "copy.jsonl");
			}
			const artifacts = getSessionArtifactPathForFile(scenario === "during /import" ? draft : target);
			mkdirSync(artifacts, { recursive: true });
			writeFileSync(join(artifacts, "note.txt"), "keep");
			const before = readFileSync(source, "utf8");
			let replacing: Promise<unknown> | undefined;
			let stopping: Promise<void> | undefined;
			try {
				if (scenario !== "without a switch") {
					replacing =
						scenario === "during /import" ? runtime.importFromJsonl(source) : runtime.switchSession(target);
					await switching.promise;
				}
				stopping = daemon.closeSession(state, "killed");
				await closing.promise;
				releaseSwitch.resolve();
				await replacing;
				if (replacing) expect(runtime.session.sessionFile).toBe(target);
				releaseClose.resolve();
				await stopping;

				// Opening a session can add entries.
				for (const file of [source, target]) expect(readFileSync(file, "utf8").startsWith(before)).toBe(true);
				expect(existsSync(join(artifacts, "note.txt"))).toBe(true);
				expect(existsSync(draft)).toBe(Boolean(replacing));
				if (replacing && !early) expect(readFileSync(draft, "utf8")).toContain("late name");
			} finally {
				releaseSwitch.resolve();
				releaseClose.resolve();
				await Promise.allSettled([replacing, stopping]);
				live.cleanup();
			}
		},
	);

	it.each(["pending", "queued"] as const)(
		"AC-35 keeps disconnected %s custody across a current-file replacement",
		async (phase) => {
			const workEntered = createDeferred();
			const releaseWork = createDeferred();
			const admissionEntered = createDeferred();
			const shutdownStarted = createDeferred();
			const releaseShutdown = createDeferred();
			const live = await createHarness({
				persistSession: true,
				extensionFactories: [
					(pi) => {
						pi.on("input", async (event) => {
							if (event.text !== "hold-input") return;
							workEntered.resolve();
							await releaseWork.promise;
							return { action: "handled" };
						});
						pi.on("session_shutdown", async (event) => {
							if (event.reason !== "resume") return;
							shutdownStarted.resolve();
							await releaseShutdown.promise;
						});
					},
				],
				tools: [
					{
						name: "hold",
						label: "Hold",
						description: "Hold the current turn",
						parameters: Type.Object({}),
						execute: async () => {
							workEntered.resolve();
							await releaseWork.promise;
							return { content: [], details: {} };
						},
					},
				],
			});
			live.setResponses([fauxAssistantMessage("persisted")]);
			await live.session.prompt("seed");
			const factory: CreateAgentSessionRuntimeFactory = async (options) =>
				({
					session: new AgentSession({
						agent: new Agent({
							getApiKey: () => "faux-key",
							initialState: {
								model: live.getModel(),
								systemPrompt: "Test",
								messages: options.sessionManager.buildSessionContext().messages,
							},
							convertToLlm,
						}),
						sessionManager: options.sessionManager,
						settingsManager: live.settingsManager,
						cwd: live.tempDir,
						modelRegistry: live.session.modelRegistry,
						resourceLoader: live.session.resourceLoader,
					}),
					services: makeRuntimeServices(live.tempDir, live.tempDir),
					diagnostics: [],
				}) as never;
			const h = harness(factory);
			await h.authenticate("cotal");
			const runtime = new AgentSessionRuntime(
				live.session,
				makeRuntimeServices(live.tempDir, live.tempDir),
				factory,
			);
			const state = await (
				h.internals as unknown as { addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState> }
			).addRuntime(runtime);
			const originalAccept = live.session.acceptAgentMessagePrompt.bind(live.session);
			let admissionCommitted: (() => void) | undefined;
			const accept = vi.spyOn(live.session, "acceptAgentMessagePrompt").mockImplementation((text, options) => {
				admissionCommitted = options?.admissionCommitted;
				const accepting = originalAccept(text, options);
				admissionEntered.resolve();
				return accepting;
			});
			const drain = vi.spyOn(live.session, "prepareAgentMessageReplacement");
			const brokerMocks = (["start", "stop", "provisionDmInbox", "provisionDlvInbox", "reissueAcl"] as const).map(
				(method) => vi.spyOn(CotalEndpoint.prototype, method).mockResolvedValue(undefined),
			);
			const secondWrites: Buffer[] = [];
			const secondSocket = Object.assign(new EventEmitter(), {
				destroyed: false,
				end: vi.fn(),
				write: (data: Buffer) => {
					secondWrites.push(data);
					return true;
				},
			});
			const secondClient = {
				...h.client,
				authenticated: false,
				socket: secondSocket,
			} as unknown as DaemonSocketClient;
			let mesh: MeshEndpoints | undefined;
			let control: Promise<void> | undefined;
			let receiving: Promise<void> | undefined;
			let replacing: Promise<unknown> | undefined;
			try {
				const meshRoot = join(live.tempDir, "mesh");
				mkdirSync(meshRoot);
				writeFileSync(
					join(meshRoot, "mesh.json"),
					JSON.stringify({ space: "prime", server: "nats://127.0.0.1:1" }),
				);
				writeFileSync(
					join(meshRoot, "signer.json"),
					JSON.stringify(stripSpaceAuth(await createSpaceAuth("prime"))),
					{ mode: 0o600 },
				);
				mesh = new MeshEndpoints({
					meshRoot,
					homeSocket: join(live.tempDir, "mesh.sock"),
					isCurrentRecipient: () => false,
					handoff: vi.fn(),
					log: vi.fn(),
				});
				await mesh.enroll(live.session.sessionId, live.session.sessionFile!);
				Object.assign(h.internals, {
					meshReplacementOffered: true,
					supervisorLink: () => ({
						request: async (command: Extract<DaemonCommand, { type: "mesh_replace" }>) => {
							if (command.phase === "begin") {
								const token = await mesh!.beginReplacement(command.sessionId, secondClient, command.token);
								return { success: true, data: { required: token !== undefined, token } };
							}
							await mesh!.finishReplacement(
								command.sessionId,
								command.token,
								command.phase,
								command.sessionFile,
							);
							return { success: true, data: { outcome: command.phase } };
						},
					}),
				});
				live.setResponses([
					fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
					fauxAssistantMessage("control done"),
					fauxAssistantMessage("message done"),
				]);
				control = live.session.prompt(phase === "pending" ? "hold-input" : "hold-tool");
				void control.catch(() => undefined);
				await workEntered.promise;
				const command = {
					type: "worker_deliver_message",
					targetActiveSessionId: state.activeSessionId,
					message: "one entry",
					sender: { sessionName: "sender" },
					cotal: { id: "custody", deliveryCount: 1, attemptToken: "S1" },
				} as const;
				receiving = h.internals.receiveMeshMessage(h.client, command);
				void receiving.catch(() => undefined);
				await admissionEntered.promise;
				if (phase === "queued") {
					await receiving;
					expect(live.session.hasQueuedAgentMessage("agentmsg_custody")).toBe(true);
				} else expect(live.session.hasPendingAdmissionWaiters).toBe(true);
				const completion = live.session
					.waitForAgentMessagePromptCompletion("agentmsg_custody")
					.catch(() => undefined);
				h.socket.destroyed = true;
				h.socket.emit("close");
				await h.internals.handleLine(
					secondClient,
					JSON.stringify({
						type: "worker_auth",
						token: "token",
						supervisorGeneration: "second",
						supervisorPid: process.pid,
						supervisorSocketPath: join(h.root, "supervisor.sock"),
						agentMessageTransport: "cotal",
						capabilities: [DAEMON_WORKER_MESH_REPLACEMENT_CAPABILITY],
					}),
				);
				replacing = runtime.switchSession(live.session.sessionFile!);
				await Promise.race([
					shutdownStarted.promise, // The replacement manager already opened the current file.
					replacing.then(() => {
						throw new Error("Replacement completed before held shutdown");
					}),
				]);
				expect(admissionCommitted).toBeTypeOf("function");
				expect(() => admissionCommitted!()).toThrow("Mesh session is held for replacement");
				releaseWork.resolve();
				await Promise.allSettled([control, receiving]);
				await completion;
				releaseShutdown.resolve();
				await replacing;
				live.setResponses([fauxAssistantMessage("redelivery done")]);
				await h.internals.receiveMeshMessage(secondClient, {
					...command,
					cotal: { ...command.cotal, deliveryCount: 2, attemptToken: "S2" },
				});
				await runtime.session.waitForAgentMessagePromptCompletion("agentmsg_custody");
				runtime.session.sessionManager.flushNow();
				const file = runtime.session.sessionFile!;
				const diskEntries = readFileSync(file, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				expect(
					diskEntries.filter(
						(entry) =>
							entry.type === "custom_message" &&
							entry.customType === "agent_message" &&
							entry.details?.id === "agentmsg_custody",
					),
				).toHaveLength(1);
				expect(
					SessionManager.open(file)
						.getEntries()
						.filter(
							(entry) =>
								entry.type === "custom_message" &&
								(entry.details as { id?: string })?.id === "agentmsg_custody",
						),
				).toHaveLength(1);
				expect(drain.mock.calls[0]![0]).toContain("agentmsg_custody");
				const release = await runtime.session.prepareAgentMessageReplacement(
					["agentmsg_custody"],
					new AbortController().signal,
				);
				release(); // An ID already on disk must not keep the drain waiting.
				expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual([]);
				const secondFrames = new PrivateFrameDecoder(isDaemonWorkerFrameHeader)
					.push(Buffer.concat(secondWrites))
					.map((frame) => JSON.parse(frame.payload.toString("utf8")));
				expect(secondFrames.filter((frame) => frame.type === "agent_message_persisted")).toEqual([
					{ type: "agent_message_persisted", cotalId: "custody", attemptToken: "S2" },
				]);
			} finally {
				releaseWork.resolve();
				releaseShutdown.resolve();
				await Promise.allSettled([control, receiving, replacing]);
				await mesh?.stop();
				await runtime.dispose();
				accept.mockRestore();
				drain.mockRestore();
				live.cleanup();
				for (const mock of brokerMocks) mock.mockRestore();
			}
		},
	);

	it("drains a late started message before switching to the current enrolled file", async () => {
		const messageStarted = createDeferred();
		const releaseMessage = createDeferred();
		const shutdownStarted = createDeferred();
		const releaseShutdown = createDeferred();
		const barrierReady = createDeferred();
		const live = await createHarness({
			persistSession: true,
			extensionFactories: [
				(pi) => {
					pi.on("message_start", async (event) => {
						if (event.message.role === "custom" && event.message.customType === "agent_message") {
							messageStarted.resolve();
							await releaseMessage.promise;
						}
					});
					pi.on("session_shutdown", async (event) => {
						if (event.reason === "resume") {
							shutdownStarted.resolve();
							await releaseShutdown.promise;
						}
					});
				},
			],
		});
		const factory: CreateAgentSessionRuntimeFactory = async (options) =>
			({
				session: Object.assign(makeRuntimeSession(options.sessionManager), {
					messages: options.sessionManager.buildSessionContext().messages,
					registerDisposeCallback: () => () => undefined,
					hasQueuedAgentMessage: () => false,
					setCurrentRecap: () => undefined,
					state: { pendingToolCalls: new Set(), streamingMessage: undefined },
					hasRunningRlmChildren: () => false,
					getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
				}),
				services: makeRuntimeServices(live.tempDir, live.tempDir),
				diagnostics: [],
			}) as never;
		const h = harness(factory);
		await h.authenticate("cotal");
		const runtime = new AgentSessionRuntime(live.session, makeRuntimeServices(live.tempDir, live.tempDir), factory);
		const state = await (
			h.internals as unknown as { addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState> }
		).addRuntime(runtime);
		const stop = vi.spyOn(CotalEndpoint.prototype, "stop").mockResolvedValue(undefined);
		const brokerMocks = [
			stop,
			...(["start", "provisionDmInbox", "provisionDlvInbox", "reissueAcl"] as const).map((method) =>
				vi.spyOn(CotalEndpoint.prototype, method).mockResolvedValue(undefined),
			),
		];
		let mesh: MeshEndpoints | undefined;
		let receiving: Promise<void> | undefined;
		let switching: Promise<unknown> | undefined;
		try {
			const meshRoot = join(live.tempDir, "mesh");
			mkdirSync(meshRoot);
			writeFileSync(join(meshRoot, "mesh.json"), JSON.stringify({ space: "prime", server: "nats://127.0.0.1:1" }));
			writeFileSync(join(meshRoot, "signer.json"), JSON.stringify(stripSpaceAuth(await createSpaceAuth("prime"))), {
				mode: 0o600,
			});
			mesh = new MeshEndpoints({
				meshRoot,
				homeSocket: join(live.tempDir, "mesh.sock"),
				isCurrentRecipient: () => false,
				handoff: vi.fn(),
				log: vi.fn(),
			});
			await mesh.enroll(live.session.sessionId, live.session.sessionFile!);
			stop.mockClear();
			let closedAtBegin = 0;
			const request = vi.fn(async (command: Extract<DaemonCommand, { type: "mesh_replace" }>) => {
				let data:
					| { required: boolean; token: string | undefined }
					| { outcome: "completed" | "cancelled" | "failed" };
				if (command.phase === "begin") {
					const token = await mesh!.beginReplacement(command.sessionId, h.client, command.token);
					closedAtBegin = stop.mock.calls.length;
					if (token) barrierReady.resolve();
					data = { required: token !== undefined, token };
				} else {
					await mesh!.finishReplacement(command.sessionId, command.token, command.phase, command.sessionFile);
					data = { outcome: command.phase };
				}
				return { success: true, data };
			});
			Object.assign(h.internals, { meshReplacementOffered: true, supervisorLink: () => ({ request }) });
			const ackOnDisk: boolean[] = [];
			const write = h.socket.write;
			h.socket.write = (data) => {
				const accepted = write(data);
				if (h.frames().at(-1)?.type === "agent_message_persisted")
					ackOnDisk.push(readFileSync(live.session.sessionFile!, "utf8").includes("agentmsg_samefile"));
				return accepted;
			};
			live.setResponses([fauxAssistantMessage("done")]);
			receiving = h.internals.receiveMeshMessage(h.client, {
				type: "worker_deliver_message",
				targetActiveSessionId: state.activeSessionId,
				message: "late",
				sender: { sessionName: "sender" },
				cotal: { id: "samefile", deliveryCount: 1, attemptToken: "attempt" },
			});
			await messageStarted.promise;
			switching = runtime.switchSession(live.session.sessionFile!);
			// The full barrier releases the old event before opening; the old exemption reaches shutdown first.
			await Promise.race([barrierReady.promise, shutdownStarted.promise]);
			releaseMessage.resolve();
			await receiving;
			await live.session.waitForAgentMessagePromptCompletion("agentmsg_samefile");
			live.sessionManager.flushNow();
			await shutdownStarted.promise;
			releaseShutdown.resolve();
			await switching;
			expect(runtime.session).not.toBe(live.session);
			expect(runtime.session.messages).toEqual(
				expect.arrayContaining([expect.objectContaining({ role: "custom", customType: "agent_message" })]),
			);
			expect(runtime.session.sessionManager.getEntries()).toEqual(
				expect.arrayContaining([expect.objectContaining({ type: "custom_message", customType: "agent_message" })]),
			);
			await h.internals.receiveMeshMessage(h.client, {
				type: "worker_deliver_message",
				targetActiveSessionId: state.activeSessionId,
				message: "late",
				sender: { sessionName: "sender" },
				cotal: { id: "samefile", deliveryCount: 2, attemptToken: "redelivery" },
			});
			expect(ackOnDisk).toEqual([true]);
			expect(request.mock.calls.map(([command]) => command.phase)).toEqual(["begin", "completed"]);
			expect(closedAtBegin).toBe(1);
		} finally {
			releaseMessage.resolve();
			releaseShutdown.resolve();
			await receiving?.catch(() => undefined);
			await switching?.catch(() => undefined);
			await mesh?.stop();
			await runtime.dispose();
			live.cleanup();
			for (const mock of brokerMocks) mock.mockRestore();
		}
	});

	it("refuses an enrolled own-file switch without a supervisor barrier", async () => {
		const live = await createHarness({ persistSession: true });
		const h = harness();
		await h.authenticate("cotal");
		const factory = vi.fn(async () => {
			throw new Error("must not build");
		});
		const runtime = new AgentSessionRuntime(live.session, makeRuntimeServices(live.tempDir, live.tempDir), factory);
		await (
			h.internals as unknown as { addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState> }
		).addRuntime(runtime);
		try {
			const directory = join(live.tempDir, "mesh", "directory");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, `${live.session.sessionId}.json`), "{}");
			const before = readFileSync(live.session.sessionFile!, "utf8");
			await expect(runtime.switchSession(live.session.sessionFile!)).rejects.toThrow(
				"Mesh replacement refused: supervisor does not offer the replacement barrier; restart the daemon",
			);
			expect(factory).not.toHaveBeenCalled();
			expect(runtime.session).toBe(live.session);
			expect(readFileSync(live.session.sessionFile!, "utf8")).toBe(before);
		} finally {
			await runtime.dispose();
			live.cleanup();
		}
	});

	it("preserves a supervisor begin refusal without cancelling", async () => {
		const live = await createHarness({ persistSession: true });
		const h = harness();
		await h.authenticate("cotal");
		const runtime = new AgentSessionRuntime(
			live.session,
			makeRuntimeServices(live.tempDir, live.tempDir),
			async () => {
				throw new Error("must not build");
			},
		);
		await (
			h.internals as unknown as { addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState> }
		).addRuntime(runtime);
		const request = vi.fn(async (command: Extract<DaemonCommand, { type: "mesh_replace" }>) => ({
			success: false,
			error:
				command.phase === "begin"
					? "Mesh replacement refused: session is active in another holder of this daemon"
					: "Session target: stale replacement token",
		}));
		Object.assign(h.internals, { meshReplacementOffered: true, supervisorLink: () => ({ request }) });
		const incoming = join(live.tempDir, "refused.jsonl");
		copyFileSync(live.session.sessionFile!, incoming);
		const before = readFileSync(live.session.sessionFile!, "utf8");
		try {
			await expect(runtime.importFromJsonl(incoming)).rejects.toThrow(
				/^Mesh replacement refused: session is active in another holder of this daemon$/,
			);
			expect(request.mock.calls.map(([command]) => command.phase)).toEqual(["begin"]);
			expect(readFileSync(live.session.sessionFile!, "utf8")).toBe(before);
			expect(runtime.session).toBe(live.session);
		} finally {
			await runtime.dispose();
			live.cleanup();
		}
	});

	it.each(["begin", "drain"])("cancels a timed-out replacement %s", async (phase) => {
		const live = await createHarness({ persistSession: true });
		const h = harness();
		await h.authenticate("cotal");
		const runtime = new AgentSessionRuntime(
			live.session,
			makeRuntimeServices(live.tempDir, live.tempDir),
			async () => {
				throw new Error("must not build");
			},
		);
		const state = await (
			h.internals as unknown as { addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState> }
		).addRuntime(runtime);
		const queue = createDeferred();
		Object.assign(live.session, { _agentEventQueue: queue.promise });
		const ready = createDeferred();
		const expired = createDeferred();
		const request = vi.fn(async (command: Extract<DaemonCommand, { type: "mesh_replace" }>, _timeout?: number) => ({
			success: true,
			data: { required: true, token: command.token },
		}));
		request.mockImplementationOnce(async (command) => {
			ready.resolve();
			if (phase === "begin") {
				await expired.promise;
				throw new Error("begin timeout");
			}
			return { success: true, data: { required: true, token: command.token } };
		});
		Object.assign(h.internals, { meshReplacementOffered: true, supervisorLink: () => ({ request }) });
		(h.internals as unknown as { meshMessageIds: WeakMap<object, Set<string>> }).meshMessageIds.set(
			live.session,
			new Set(["agentmsg_waiting"]),
		);
		const incomingDir = join(live.tempDir, "incoming");
		mkdirSync(incomingDir);
		const incoming = join(incomingDir, "incoming.jsonl");
		copyFileSync(live.session.sessionFile!, incoming);
		const before = readFileSync(live.session.sessionFile!, "utf8");
		try {
			vi.useFakeTimers();
			const replacing = state.runtime.importFromJsonl(incoming);
			const refused = expect(replacing).rejects.toThrow(phase === "begin" ? "begin timeout" : "agentmsg_waiting");
			await ready.promise;
			expect(request.mock.calls[0]?.[1]).toBe(27_000);
			await vi.advanceTimersByTimeAsync(27_000);
			expired.resolve();
			await refused;
			expect(readFileSync(live.session.sessionFile!, "utf8")).toBe(before);
			expect(state.runtime.session).toBe(live.session);
			expect(request.mock.calls.at(-1)?.[0]).toMatchObject({
				phase: "cancelled",
				token: request.mock.calls[0]?.[0].token,
			});
			expect(request.mock.calls.at(-1)?.[1]).toBeGreaterThanOrEqual(3000);
		} finally {
			vi.useRealTimers();
			queue.resolve();
			await runtime.dispose();
			live.cleanup();
		}
	});

	it("preserves a session switch error when mesh finish fails", async () => {
		const live = await createHarness({ persistSession: true });
		const runtime = new AgentSessionRuntime(
			live.session,
			makeRuntimeServices(live.tempDir, live.tempDir),
			async () => {
				throw new Error("must not build");
			},
		);
		const finishError = new Error("mesh cleanup failed");
		const finish = vi.fn(async () => {
			throw finishError;
		});
		runtime.setReplacementBarrier(async () => ({ finish }));
		try {
			live.session.sessionManager.flushNow();
			const incomingDir = join(live.tempDir, "incoming");
			mkdirSync(incomingDir);
			const incoming = join(incomingDir, "incoming.jsonl");
			const [header, ...entries] = readFileSync(live.session.sessionFile!, "utf8").split("\n");
			writeFileSync(
				incoming,
				[JSON.stringify({ ...JSON.parse(header!), cwd: join(live.tempDir, "missing") }), ...entries].join("\n"),
			);
			const replacing = runtime.switchSession(incoming);
			await expect(replacing).rejects.toBeInstanceOf(MissingSessionCwdError);
			await expect(replacing).rejects.toHaveProperty("cause", finishError);
			expect(finish).toHaveBeenCalledTimes(1);
			expect(finish).toHaveBeenCalledWith("failed");
			expect(runtime.session).toBe(live.session);
		} finally {
			await runtime.dispose();
			live.cleanup();
		}
	});

	it.each(["transport", "supervisor"] as const)(
		"finishes once and preserves mesh admission after a %s failure",
		async (failure) => {
			const live = await createHarness({ persistSession: true });
			let next: Awaited<ReturnType<typeof createHarness>> | undefined;
			const factory: CreateAgentSessionRuntimeFactory = async (options) => {
				next = await createHarness({
					persistSession: true,
					existingSessionFile: options.sessionManager.getSessionFile()!,
				});
				return {
					session: next.session,
					services: makeRuntimeServices(next.tempDir, next.tempDir),
					diagnostics: [],
				} as never;
			};
			const h = harness(factory);
			await h.authenticate("cotal");
			const runtime = new AgentSessionRuntime(
				live.session,
				makeRuntimeServices(live.tempDir, live.tempDir),
				factory,
			);
			const state = await (
				h.internals as unknown as { addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState> }
			).addRuntime(runtime);
			const phases: string[] = [];
			Object.assign(h.internals, {
				meshReplacementOffered: true,
				supervisorLink: () => ({
					request: async (command: Extract<DaemonCommand, { type: "mesh_replace" }>) => {
						phases.push(command.phase);
						if (command.phase === "begin")
							return { success: true, data: { required: true, token: command.token } };
						if (failure === "transport") throw new Error("lost completed response");
						return { success: false, error: "endpoint restart failed" };
					},
				}),
			});
			const incoming = join(live.tempDir, "finish-once.jsonl");
			copyFileSync(live.session.sessionFile!, incoming);
			try {
				const replacing = runtime.importFromJsonl(incoming);
				await expect(replacing).rejects.toThrow(
					"Session switch or import completed, but the mesh endpoint was not confirmed. " +
						"Reopen the session from disk to restore delivery.",
				);
				await expect(replacing).rejects.toHaveProperty(
					"cause.message",
					failure === "transport" ? "lost completed response" : "endpoint restart failed",
				);
				expect(phases).toEqual(["begin", "completed"]);
				expect(runtime.session).not.toBe(live.session);
				const receiving = h.internals.receiveMeshMessage(h.client, {
					type: "worker_deliver_message",
					targetActiveSessionId: state.activeSessionId,
					message: "after finish",
					sender: { sessionName: "sender" },
					cotal: { id: "after-finish", deliveryCount: 1, attemptToken: "attempt" },
				});
				if (failure === "supervisor") await expect(receiving).rejects.toThrow("reopened from disk");
				else {
					await receiving;
					await runtime.session.waitForAgentMessagePromptCompletion("agentmsg_after-finish");
					expect(h.frames()).toContainEqual({
						type: "agent_message_persisted",
						cotalId: "after-finish",
						attemptToken: "attempt",
					});
				}
			} finally {
				await runtime.dispose();
				next?.cleanup();
				live.cleanup();
			}
		},
	);

	it.each(["cotal", "native", undefined])(
		"follows authenticated mode %s rather than edited worker settings",
		async (mode) => {
			const h = harness();
			writeFileSync(
				join(h.root, "settings.json"),
				JSON.stringify({ agentMessageTransport: mode === "cotal" ? "native" : "cotal" }),
			);
			await h.authenticate(mode);
			expect(h.internals.agentMessageTransport).toBe(mode ?? "native");
			expect(h.frames()[0]).toMatchObject({
				command: "worker_auth",
				success: true,
				data: { capabilities: expect.arrayContaining(["mesh_delivery"]) },
			});
			writeFileSync(join(h.root, "settings.json"), "{}");
			expect(h.internals.agentMessageTransport).toBe(mode ?? "native");
		},
	);

	it.each(["old", "stored", "names"])("mesh send: refusal, receipt and rate limit (%s)", async (mode) => {
		const h = harness();
		await h.authenticate("cotal");
		const worker = h.internals as unknown as {
			createAgentFamily(): Promise<unknown[]>;
			supervisorLink(): unknown;
			createAgentMessageController(getCurrentState: () => ActiveSessionState): AgentSessionMessageController;
		};
		worker.createAgentFamily = async () => [
			{ relationship: "sibling", entry: { id: "session-b", sessionPath: join(h.root, "b.jsonl") } },
		];
		const receipt = { deliveryStatus: "stored", cotalId: "stored", sequence: 42 };
		const request = vi.fn(async () => {
			if (mode === "old") throw new DaemonCapabilityUnavailableError("mesh_send", "mesh_send");
			return { success: true, data: receipt };
		});
		worker.supervisorLink = () => ({ ensureConnected: async () => undefined, request });
		const source = makeState("a");
		source.runtime = {
			session: { sessionFile: join(h.root, "a.jsonl") },
		} as unknown as ActiveSessionState["runtime"];
		const controller = worker.createAgentMessageController(() => source);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const sending = controller.sendAgentMessage({ target: "session-b", message: "hello" });
			if (mode === "old") await expect(sending).rejects.toThrow("not stored");
			else await expect(sending).resolves.toEqual(receipt);
			if (mode === "names") {
				for (const target of ["SESSION-B", "session-b"])
					await controller.sendAgentMessage({ target, targetKind: "name", message: "hello" });
				await expect(
					controller.sendAgentMessage({ target: "Session-B", targetKind: "name", message: "hello" }),
				).rejects.toThrow("rate limit exceeded");
			} else
				expect(request).toHaveBeenCalledExactlyOnceWith(
					{ type: "mesh_send", fromActiveSessionId: "a", targetSessionId: "session-b", message: "hello" },
					35_000,
				);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["native", "cotal"])(
		"makes a new Cotal session file readable before binding can publish its roster (%s)",
		async (mode) => {
			const gate = createDeferred();
			const reached = createDeferred();
			let manager!: SessionManager;
			const h = harness(async (options) => {
				manager = options.sessionManager;
				const session = Object.assign(makeRuntimeSession(manager), {
					state: { pendingToolCalls: new Set(), streamingMessage: undefined },
					hasRunningRlmChildren: () => false,
					getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
				});
				session.bindExtensions = async () => {
					reached.resolve();
					await gate.promise;
				};
				return {
					session,
					extensionsResult: { extensions: [], errors: [], runtime: {} },
					services: makeRuntimeServices(options.cwd, options.agentDir),
					diagnostics: [],
				} as never;
			});
			await h.authenticate(mode);
			const creating = h.internals.handleLine(h.client, JSON.stringify({ id: "new", type: "create" }));
			try {
				await reached.promise;
				expect(h.internals.sessions.size).toBe(1);
				expect(existsSync(manager.getSessionFile()!)).toBe(mode === "cotal");
				if (mode === "cotal")
					expect(await readSessionInfo(manager.getSessionFile()!)).toMatchObject({
						id: manager.getSessionId(),
						messageCount: 0,
					});
			} finally {
				gate.resolve();
				await creating;
			}
			expect(h.frames().at(-1)).toMatchObject({ command: "create", success: true });
		},
	);

	it.each(["new_session", "fork", "new_session_setup"])(
		"publishes and enrolls a readable replacement before binding (%s)",
		async (command) => {
			let built = 0;
			let h: ReturnType<typeof harness>;
			let readableAtPublication = false;
			const replacing = createDeferred();
			const release = createDeferred();
			h = harness(async (options) => {
				const replacement = ++built > 1;
				const session = Object.assign(makeRuntimeSession(options.sessionManager), {
					setCurrentRecap: () => undefined,
					agent: { state: { messages: [] } },
					state: { pendingToolCalls: new Set(), streamingMessage: undefined },
					hasRunningRlmChildren: () => false,
					getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
					bindExtensions: async () => {
						if (replacement && command !== "new_session_setup") {
							readableAtPublication = existsSync(options.sessionManager.getSessionFile()!);
							(h.internals as unknown as { flushRoster(): void }).flushRoster();
							replacing.resolve();
							await release.promise;
						}
					},
				});
				return {
					session,
					extensionsResult: { extensions: [], errors: [], runtime: {} },
					services: makeRuntimeServices(options.cwd, options.agentDir),
					diagnostics: [],
				} as never;
			});
			(h.internals as unknown as { clients: Set<DaemonSocketClient> }).clients.add(h.client);
			await h.authenticate("cotal");
			await h.internals.handleLine(h.client, JSON.stringify({ id: "initial", type: "create" }));
			const state = [...h.internals.sessions.values()][0]!;
			const oldId = state.runtime.session.sessionId;
			const entryId = state.runtime.session.sessionManager.appendMessage({
				role: "user",
				content: "before assistant",
				timestamp: 1,
			});
			h.written.length = 0;
			const replacement =
				command === "new_session_setup"
					? state.runtime.newSession({
							setup: async (manager) => {
								readableAtPublication = existsSync(manager.getSessionFile()!);
								(h.internals as unknown as { flushRoster(): void }).flushRoster();
								replacing.resolve();
								await release.promise;
							},
						})
					: h.internals.handleLine(
							h.client,
							JSON.stringify({
								id: "replacement",
								type: command,
								activeSessionId: state.activeSessionId,
								...(command === "fork" ? { entryId } : {}),
							}),
						);
			const supervisor = new DaemonSupervisor(join(h.root, "enrollment.sock"), {
				defaultSessionConfig: { agentDir: h.root, cwd: h.root },
			});
			const enrolled = createDeferred();
			let enrolledInfo: SessionInfo | null | undefined;
			let enrolledId: string | undefined;
			const sup = supervisor as unknown as {
				mesh: unknown;
				writeRosterEntry(entry: unknown): unknown;
				cleanupSupervisorResources(): Promise<void>;
			};
			sup.mesh = {
				releaseDeferral: vi.fn(),
				hasQueuedFollowUps: () => false,
				enqueueEnrollment: async (id: string, file: string) => {
					enrolledId = id;
					enrolledInfo = await readSessionInfo(file);
					enrolled.resolve();
				},
				stop: async () => undefined,
			};
			try {
				await replacing.promise;
				expect(readableAtPublication).toBe(true);
				const frames = new PrivateFrameDecoder(isDaemonWorkerFrameHeader).push(Buffer.concat(h.written));
				const frame = frames.find(
					(frame) => frame.header.kind === "outbound" && frame.header.outboundType === "roster_delta",
				);
				expect(frame).toBeDefined();
				const delta = JSON.parse(frame!.payload.toString("utf8"));
				const row = delta.entries.find(
					(entry: { summary: SessionSummary }) => entry.summary.sessionId === state.runtime.session.sessionId,
				);
				expect(row.summary.sessionId).not.toBe(oldId);
				expect(existsSync(row.summary.sessionFile)).toBe(true);
				sup.writeRosterEntry(row);
				await enrolled.promise;
				expect(enrolledId).toBe(row.summary.sessionId);
				expect(enrolledInfo).toMatchObject({ id: row.summary.sessionId, messageCount: 0 });
			} finally {
				release.resolve();
				await replacement;
				await sup.cleanupSupervisorResources();
				await state.runtime.dispose();
			}
			if (command !== "new_session_setup") expect(h.frames().at(-1)).toMatchObject({ command, success: true });
		},
	);

	const queuedMeshReplacementCommands = [
		"new_session",
		"fork",
		"switch_session",
		"import_jsonl",
		"same-id",
		"cross-id",
		"no-token-cancelled",
		"no-token-failed",
		"repeat",
	] as const;
	it.each(queuedMeshReplacementCommands)(
		"closes or deduplicates the old session's queued mesh delivery (%s)",
		async (command) => {
			const gate = createDeferred();
			const started = createDeferred();
			const beforeCopy = createDeferred();
			const copyGate = createDeferred();
			const live = await createHarness({
				extensionFactories: [
					(pi) =>
						pi.on("session_before_switch", async (event) => {
							if (command === "no-token-cancelled" && event.reason === "resume") return { cancel: true };
							if (command === "same-id") {
								beforeCopy.resolve();
								await copyGate.promise;
							}
						}),
				],
				persistSession: true,
				tools: [
					{
						name: "wait",
						label: "Wait",
						description: "Hold the running turn",
						parameters: Type.Object({}),
						execute: async () => {
							started.resolve();
							await gate.promise;
							return { content: [], details: {} };
						},
					},
				],
			});
			const createRuntime: CreateAgentSessionRuntimeFactory = async (options) =>
				({
					session: Object.assign(makeRuntimeSession(options.sessionManager), {
						setCurrentRecap: () => undefined,
						state: { pendingToolCalls: new Set(), streamingMessage: undefined },
						hasRunningRlmChildren: () => false,
						getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
					}),
					services: makeRuntimeServices(live.tempDir, live.tempDir),
					diagnostics: [],
				}) as never;
			const h = harness(createRuntime);
			await h.authenticate("cotal");
			const runtime = new AgentSessionRuntime(
				live.session,
				makeRuntimeServices(live.tempDir, live.tempDir),
				createRuntime,
			);
			const state = await (
				h.internals as unknown as {
					addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState>;
				}
			).addRuntime(runtime);
			h.client.attachedActiveSessionIds.add(state.activeSessionId);
			state.clients.add(h.client);
			live.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const running = live.session.prompt("start");
			try {
				await started.promise;
				const oldId = live.session.sessionId;
				const entryId = live.sessionManager
					.getEntries()
					.find((entry) => entry.type === "message" && entry.message.role === "user")!.id;
				const saved = SessionManager.create(live.tempDir, join(live.tempDir, "saved"));
				saved.flushNow();
				if (["same-id", "cross-id", "no-token-cancelled", "no-token-failed"].includes(command)) {
					if (command !== "cross-id") copyFileSync(live.session.sessionFile!, saved.getSessionFile()!);
					Object.assign(h.internals, {
						meshReplacementOffered: true,
						supervisorLink: () => ({
							request: async (replacement: Extract<DaemonCommand, { type: "mesh_replace" }>) => ({
								success: true,
								data: { required: !command.startsWith("no-token"), token: replacement.token },
							}),
						}),
					});
				}
				h.written.length = 0;
				await h.internals.handleLine(
					h.client,
					JSON.stringify({
						id: "delivery",
						type: "worker_deliver_message",
						targetActiveSessionId: state.activeSessionId,
						message: "hello",
						sender: { sessionName: "sender" },
						cotal: { id: "replaced", deliveryCount: 1, attemptToken: "attempt" },
					}),
				);
				expect(h.frames().filter((frame) => frame.command === "worker_deliver_message")).toMatchObject([
					{ command: "worker_deliver_message", success: true, data: { deliveryStatus: "queued" } },
				]);
				if (command === "repeat") {
					h.socket.emit("close");
					await h.internals.handleLine(
						h.client,
						JSON.stringify({
							id: "redelivery",
							type: "worker_deliver_message",
							targetActiveSessionId: state.activeSessionId,
							message: "hello",
							sender: { sessionName: "sender" },
							cotal: { id: "replaced", deliveryCount: 2, attemptToken: "attempt" },
						}),
					);
					expect(live.session.getSessionActionSnapshot().queuedCount).toBe(1);
					expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toHaveLength(0);
					gate.resolve();
					await running;
					expect(
						live.sessionManager
							.getEntries()
							.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message"),
					).toHaveLength(1);
					expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toHaveLength(1);
					return;
				}
				if (command.startsWith("no-token")) {
					if (command === "no-token-failed") {
						const lines = readFileSync(saved.getSessionFile()!, "utf8").trimEnd().split("\n");
						lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), cwd: join(live.tempDir, "missing") });
						writeFileSync(saved.getSessionFile()!, `${lines.join("\n")}\n`);
					}
					await h.internals.handleLine(
						h.client,
						JSON.stringify({
							id: "no-token",
							type: "import_jsonl",
							activeSessionId: state.activeSessionId,
							inputPath: saved.getSessionFile(),
						}),
					);
					expect(h.frames().at(-1)).toMatchObject({ success: command === "no-token-cancelled" });
				}
				const replacement = h.internals.handleLine(
					h.client,
					JSON.stringify({
						id: "replacement",
						type: command.startsWith("no-token")
							? "new_session"
							: command === "same-id" || command === "cross-id"
								? "import_jsonl"
								: command,
						activeSessionId: state.activeSessionId,
						...(command === "fork" ? { entryId } : {}),
						...(command === "switch_session" ? { sessionPath: saved.getSessionFile() } : {}),
						...(command === "import_jsonl" || command === "same-id" || command === "cross-id"
							? { inputPath: saved.getSessionFile() }
							: {}),
					}),
				);
				if (command === "same-id") {
					await beforeCopy.promise;
					expect(live.session.getSessionActionSnapshot().queuedCount).toBe(0);
					copyGate.resolve();
				}
				await replacement;
				expect(h.frames().at(-1)).toMatchObject({
					command: command.startsWith("no-token")
						? "new_session"
						: command === "same-id" || command === "cross-id"
							? "import_jsonl"
							: command,
					success: true,
				});
				expect(
					h
						.frames()
						.filter(
							(frame) => frame.type === "agent_message_dropped" || frame.type === "agent_message_persisted",
						),
				).toEqual([
					{
						type: "agent_message_dropped",
						cotalId: "replaced",
						attemptToken: "attempt",
						reason: command === "same-id" ? "other" : "closed",
					},
				]);
				if (command === "same-id") expect(state.runtime.session.sessionId).toBe(oldId);
				else expect(state.runtime.session.sessionId).not.toBe(oldId);
				expect(
					live.sessionManager
						.getEntries()
						.some((entry) => entry.type === "custom_message" && entry.customType === "agent_message"),
				).toBe(false);
				const replaced = (h.internals as unknown as { replacedSessions: WeakSet<object> }).replacedSessions;
				expect(replaced.has(live.session)).toBe(command !== "same-id");
				expect(replaced.has(state.runtime.session)).toBe(false);
			} finally {
				copyGate.resolve();
				gate.resolve();
				await running.catch(() => undefined);
				await runtime.dispose();
				live.cleanup();
			}
		},
	);

	it.each([
		"clear",
		"abort-clear",
		"agent-clear",
		"pause",
		"dispose",
		"killed",
		"completed",
		"shutdown",
		"update",
		"update-discard",
		"update-commit-discard",
		"persist-race",
	])("reports a terminal queued delivery once without dropping a written entry (%s)", async (outcome) => {
		const h = harness();
		await h.authenticate("cotal");
		h.written.length = 0;
		const gate = createDeferred();
		const started = createDeferred();
		const live = await createHarness({
			persistSession: true,
			tools: [
				{
					name: "wait",
					label: "Wait",
					description: "Hold the running turn",
					parameters: Type.Object({}),
					execute: async () => {
						started.resolve();
						await gate.promise;
						return { content: [], details: {} };
					},
				},
			],
		});
		live.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const running = live.session.prompt("start");
		try {
			await started.promise;
			const state = makeState("target");
			state.runtime = {
				...state.runtime,
				metadata: { kind: "top-level", createdAt: 1 },
				session: live.session,
			} as ActiveSessionState["runtime"];
			h.internals.sessions.set("target", state);
			(live.session as unknown as { _repliedToParentSinceTask: boolean })._repliedToParentSinceTask = true;
			await h.internals.handleLine(
				h.client,
				JSON.stringify({
					id: "delivery",
					type: "worker_deliver_message",
					targetActiveSessionId: "target",
					message: "hello",
					sender: { sessionName: "parent" },
					fromRelationship: "parent",
					cotal: { id: "terminal", deliveryCount: 1, attemptToken: "attempt" },
				}),
			);
			expect(h.frames()).toMatchObject([
				{ command: "worker_deliver_message", success: true, data: { deliveryStatus: "queued" } },
			]);
			expect(live.session.getSteeringMessages()).toHaveLength(1);
			expect(live.session.getSteeringMessages()[0]).toContain("parent:parent");
			expect(live.session.repliedToParentSinceTask).toBe(false);
			if (outcome === "persist-race") {
				live.sessionManager.appendCustomMessageEntry("agent_message", "already written", true, {
					id: "agentmsg_terminal",
				});
			}
			if (outcome === "pause") {
				await h.internals.handleLine(h.client, JSON.stringify({ id: "pause", type: "agent_messages_pause" }));
			} else if (outcome === "update-commit-discard") {
				state.runtime.dispose = async () => live.session.disposeAsync({ kernelSnapshot: false });
				const transactionId = Symbol("prepared update");
				const internals = h.internals as unknown as {
					updateRestart: unknown;
					commitPreparedUpdateRestart(id: symbol): Promise<unknown>;
				};
				internals.updateRestart = {
					id: transactionId,
					manifest: { formatVersion: 1, createdAt: new Date().toISOString(), sessions: [] },
				};
				await internals.commitPreparedUpdateRestart(transactionId);
			} else if (["killed", "completed", "shutdown", "update", "update-discard"].includes(outcome)) {
				state.runtime.dispose = async () => live.session.disposeAsync({ kernelSnapshot: false });
				await (
					h.internals as unknown as {
						closeSession(
							state: ActiveSessionState,
							reason: "killed" | "completed" | "shutdown" | "update",
							wait?: boolean,
							cascade?: boolean,
							descendants?: Set<ActiveSessionState>,
							disposal?: { kernelSnapshot?: boolean },
							drop?: "other",
						): Promise<void>;
					}
				).closeSession(
					state,
					(outcome === "update-discard" ? "killed" : outcome) as "killed" | "completed" | "shutdown" | "update",
					true,
					true,
					undefined,
					undefined,
					outcome === "update-discard" ? "other" : undefined,
				);
			} else if (outcome === "dispose" || outcome === "persist-race") live.session.dispose();
			else if (outcome === "agent-clear") live.session.clearQueuedAgentMessages();
			else {
				live.session.clearQueue();
				if (outcome === "abort-clear") void live.session.abort();
			}
			await Promise.resolve();
			const terminalFrames = () => h.frames().filter((frame) => frame.command !== "agent_messages_pause");
			expect(terminalFrames()[1]).toEqual(
				outcome === "persist-race"
					? { type: "agent_message_persisted", cotalId: "terminal", attemptToken: "attempt" }
					: {
							type: "agent_message_dropped",
							cotalId: "terminal",
							attemptToken: "attempt",
							reason:
								outcome === "killed" || outcome === "completed"
									? "closed"
									: ["dispose", "shutdown", "update", "update-discard", "update-commit-discard"].includes(
												outcome,
											)
										? "other"
										: "cleared",
						},
			);
			live.sessionManager.appendCustomEntry("later");
			expect(terminalFrames()).toHaveLength(2);
		} finally {
			gate.resolve();
			await running.catch(() => undefined);
			live.cleanup();
		}
	});

	it("#962 only releases a repeated delivery whose turn fails before its entry is written", async () => {
		const { live, h, receive } = await liveFixture();
		try {
			const id = live.sessionManager.appendCustomMessageEntry("agent_message", "buffered", true, {
				id: "agentmsg_buffered",
			});
			await receive({ message: "hello", cotal: { id: "buffered", deliveryCount: 2, attemptToken: "attempt" } });
			expect(live.sessionManager.isEntryPersisted(id)).toBe(false);
			(
				live.session as unknown as {
					_settleAgentMessage(id: string, leg: "completion", error: Error): void;
				}
			)._settleAgentMessage("agentmsg_buffered", "completion", new Error("provider failed"));
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(h.frames().at(-1)).toEqual({
				type: "agent_message_released",
				cotalId: "buffered",
				attemptToken: "attempt",
			});
			expect(live.sessionManager.isEntryPersisted(id)).toBe(false);
		} finally {
			live.cleanup();
		}
	});

	it.each(["killed", "completed"] as const)(
		"reports closed for an existing unwritten own entry (%s)",
		async (reason) => {
			const h = harness();
			await h.authenticate("cotal");
			h.written.length = 0;
			const live = await createHarness({ persistSession: true });
			const id = live.sessionManager.appendCustomMessageEntry("agent_message", "buffered", true, {
				id: "agentmsg_buffered",
			});
			expect(live.sessionManager.isEntryPersisted(id)).toBe(false);
			const state = makeState("target");
			state.runtime = {
				...state.runtime,
				metadata: { kind: "top-level", createdAt: 1 },
				session: live.session,
				dispose: async () => live.session.disposeAsync({ kernelSnapshot: false }),
			} as ActiveSessionState["runtime"];
			h.internals.sessions.set("target", state);
			const archive = vi.spyOn(live.sessionManager, "appendSessionState").mockImplementation(() => {
				throw new Error("Archive write failed");
			});
			try {
				await h.internals.handleLine(
					h.client,
					JSON.stringify({
						id: "buffered",
						type: "worker_deliver_message",
						targetActiveSessionId: "target",
						message: "hello",
						sender: { sessionName: "sender" },
						cotal: { id: "buffered", deliveryCount: 2, attemptToken: "attempt" },
					}),
				);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(h.frames()).toMatchObject([
					{ command: "worker_deliver_message", success: true },
					{ type: "agent_message_released", cotalId: "buffered", attemptToken: "attempt" },
				]);
				await (
					h.internals as unknown as {
						closeSession(state: ActiveSessionState, reason: "killed" | "completed"): Promise<void>;
					}
				)
					.closeSession(state, reason)
					.catch(() => undefined);
				expect(h.frames().filter((frame) => frame.type === "agent_message_dropped")).toEqual([
					{ type: "agent_message_dropped", cotalId: "buffered", attemptToken: "attempt", reason: "closed" },
				]);
			} finally {
				archive.mockRestore();
				live.cleanup();
			}
		},
	);

	it("unregisters native disposal callbacks after an operation finishes", async () => {
		const live = await createHarness();
		const called = vi.fn();
		const unregister = live.session.registerDisposeCallback(called);
		try {
			unregister();
			live.session.dispose();
			expect(called).not.toHaveBeenCalled();
		} finally {
			live.cleanup();
		}
	});

	it.each(["paused", "clear-race"])(
		"settles native outcome waiters when mesh acceptance fails (%s)",
		async (failure) => {
			const h = harness();
			await h.authenticate("cotal");
			h.written.length = 0;
			const live = await createHarness({ persistSession: true });
			const state = makeState("target");
			state.runtime = {
				...state.runtime,
				metadata: { kind: "top-level", createdAt: 1 },
				session: live.session,
			} as ActiveSessionState["runtime"];
			h.internals.sessions.set("target", state);
			const completion = live.session.waitForAgentMessagePromptCompletion("agentmsg_failed");
			const delivery = live.session.waitForAgentMessagePromptDelivery("agentmsg_failed");
			let completionEnded = false;
			let deliveryEnded = false;
			void completion.catch(() => {
				completionEnded = true;
			});
			void delivery.catch(() => {
				deliveryEnded = true;
			});
			const original = live.session.acceptAgentMessagePrompt.bind(live.session);
			const admission = vi.spyOn(live.session, "acceptAgentMessagePrompt").mockImplementation((text, options) =>
				original(text, {
					...options,
					admissionCommitted: () => {
						options?.admissionCommitted?.();
						if (failure === "clear-race") live.session.clearQueuedAgentMessages();
					},
				}),
			);
			if (failure === "paused")
				(h.internals as unknown as { agentMessagesPaused: boolean }).agentMessagesPaused = true;
			try {
				await h.internals.handleLine(
					h.client,
					JSON.stringify({
						id: "failed",
						type: "worker_deliver_message",
						targetActiveSessionId: "target",
						message: "hello",
						sender: { sessionName: "sender" },
						cotal: { id: "failed", deliveryCount: 1, attemptToken: "attempt" },
					}),
				);
				await Promise.resolve();
				expect(completionEnded).toBe(true);
				expect(deliveryEnded).toBe(true);
				expect(live.session.waitForAgentMessagePromptCompletion("agentmsg_failed")).not.toBe(completion);
				expect(h.frames().filter((frame) => frame.type === "agent_message_dropped")).toEqual(
					failure === "clear-race"
						? [{ type: "agent_message_dropped", cotalId: "failed", attemptToken: "attempt", reason: "cleared" }]
						: [],
				);
				expect(h.frames().at(-1)).toMatchObject({ command: "worker_deliver_message", success: false });
			} finally {
				admission.mockRestore();
				live.cleanup();
			}
		},
	);

	it.each(["custom", "assistant"] as const)(
		"#172 persists an accepted input after deferred dispatch (%s publication)",
		async (role) => {
			const { live, h, receive } = await liveFixture();
			const { session, sessionManager: manager } = live;
			const entered = createDeferred();
			const release = createDeferred();
			const terminal = createDeferred();
			const error = new Error("Deferred dispatch failed");
			const originalEnd = session.extensionRunner.emitMessageEnd.bind(session.extensionRunner);
			const blocked = vi.spyOn(session.extensionRunner, "emitMessageEnd").mockImplementation(async (event) => {
				if (event.message.role === role) {
					entered.resolve();
					await release.promise;
					if (role === "assistant") throw new Error("Assistant publication failed");
				}
				return originalEnd(event);
			});
			const originalPrompt = session.agent.prompt.bind(session.agent);
			const prompt = vi.spyOn(session.agent, "prompt").mockImplementationOnce(async (messages) => {
				await originalPrompt(messages);
				session.abortForUpdateRestart();
				throw error;
			});
			const write = h.socket.write;
			const terminalFrames = () =>
				h
					.frames()
					.filter((frame) => frame.type === "agent_message_persisted" || frame.type === "agent_message_dropped");
			h.socket.write = (data) => {
				const result = write(data);
				if (terminalFrames().length > 0) terminal.resolve();
				return result;
			};
			const ownEntries = (sessionManager: SessionManager) =>
				sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message");
			h.written.length = 0;
			live.setResponses([fauxAssistantMessage("done")]);
			const completion = session.waitForAgentMessagePromptCompletion("agentmsg_deferred");
			const receiving = receive({
				id: "delivery",
				message: "hello",
				cotal: { id: "deferred", deliveryCount: 1, attemptToken: "first" },
			});
			try {
				await receiving;
				expect(h.frames()).toMatchObject([{ command: "worker_deliver_message", success: true }]);
				await entered.promise;
				await expect(completion).rejects.toBe(error);
				await session.waitForSessionInputIdle();
				expect(session.unfinishedActionCount).toBe(0);
				const entries = ownEntries(manager);
				expect(entries).toHaveLength(role === "custom" ? 0 : 1);
				expect(entries.map((entry) => manager.isEntryPersisted(entry.id))).toEqual(
					role === "custom" ? [] : [false],
				);
				expect(terminalFrames()).toEqual([]);
				release.resolve();
				await terminal.promise;
				await session.waitForIdle();
				expect(terminalFrames()).toEqual([
					{ type: "agent_message_persisted", cotalId: "deferred", attemptToken: "first" },
				]);
				expect(ownEntries(SessionManager.open(session.sessionFile!))).toEqual(ownEntries(manager));
				expect(ownEntries(manager)).toMatchObject([{ details: { id: "agentmsg_deferred", message: "hello" } }]);
			} finally {
				release.resolve();
				await receiving;
				await session.waitForSessionInputCheckpoint();
				prompt.mockRestore();
				blocked.mockRestore();
				live.cleanup();
			}
		},
	);

	it.each(["abort", "dispose", "append-event-error"])(
		"tracks the own entry when ending a native delivery after message_start (%s)",
		async (outcome) => {
			const h = harness();
			await h.authenticate("cotal");
			h.written.length = 0;
			const live = await createHarness({ persistSession: true });
			const gate = createDeferred();
			const started = createDeferred();
			const original = live.session.extensionRunner.emit.bind(live.session.extensionRunner);
			const blocked = vi.spyOn(live.session.extensionRunner, "emit").mockImplementation(async (event) => {
				if (
					event.type === "message_start" &&
					event.message.role === "custom" &&
					event.message.customType === "agent_message"
				) {
					started.resolve();
					await gate.promise;
				}
				return original(event);
			});
			const originalEnd = live.session.extensionRunner.emitMessageEnd.bind(live.session.extensionRunner);
			const appendEvent = vi
				.spyOn(live.session.extensionRunner, "emitMessageEnd")
				.mockImplementation(async (event) => {
					if (
						outcome === "append-event-error" &&
						event.message.role === "custom" &&
						event.message.customType === "agent_message"
					)
						throw new Error("Message-end processing failed before append");
					return originalEnd(event);
				});
			let copiesAtCompletion = -1;
			const countOwn = () =>
				live.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom_message" && entry.customType === "agent_message").length;
			const completion = live.session.waitForAgentMessagePromptCompletion("agentmsg_started");
			void completion.then(
				() => {
					copiesAtCompletion = countOwn();
				},
				() => {
					copiesAtCompletion = countOwn();
				},
			);
			live.setResponses([fauxAssistantMessage("done")]);
			const state = makeState("target");
			state.runtime = {
				...state.runtime,
				metadata: { kind: "top-level", createdAt: 1 },
				session: live.session,
			} as ActiveSessionState["runtime"];
			h.internals.sessions.set("target", state);
			const receiving = h.internals.handleLine(
				h.client,
				JSON.stringify({
					id: "started",
					type: "worker_deliver_message",
					targetActiveSessionId: "target",
					message: "hello",
					sender: { sessionName: "sender" },
					cotal: { id: "started", deliveryCount: 1, attemptToken: "attempt" },
				}),
			);
			try {
				await started.promise;
				if (outcome === "dispose") live.session.dispose();
				const aborting = live.session.abort();
				gate.resolve();
				await aborting;
				await receiving;
				await completion.catch(() => undefined);
				expect(countOwn()).toBe(outcome === "append-event-error" ? 0 : 1);
				expect(copiesAtCompletion).toBe(outcome === "abort" ? 1 : 0);
				expect(h.frames().filter((frame) => frame.type === "agent_message_dropped")).toEqual(
					outcome !== "abort"
						? [{ type: "agent_message_dropped", cotalId: "started", attemptToken: "attempt", reason: "other" }]
						: [],
				);
				expect(h.frames().filter((frame) => frame.type === "agent_message_persisted")).toEqual(
					outcome === "abort"
						? [{ type: "agent_message_persisted", cotalId: "started", attemptToken: "attempt" }]
						: [],
				);
			} finally {
				gate.resolve();
				await receiving;
				blocked.mockRestore();
				appendEvent.mockRestore();
				live.cleanup();
			}
		},
	);

	it.each(["pending", "flushed", "unreadable"])("accepts, writes and deduplicates (%s)", async (mode) => {
		const h = harness();
		await h.authenticate("cotal");
		h.written.length = 0;
		const manager = SessionManager.create(h.root, join(h.root, "sessions"));
		manager.appendSessionInfo("disk-known");
		manager.appendMessage(mode === "flushed" ? fauxAssistantMessage("ready") : userMsg("pending"));
		vi.spyOn(manager, "_persist").mockImplementationOnce(() => {
			throw new Error("name append failed");
		});
		expect(() => manager.appendSessionInfo("holder-newer")).toThrow("name append failed");
		if (mode !== "pending") writeFileSync(manager.getSessionFile()!, "null\nprivate-json-fragment");
		const log = vi.spyOn(h.internals as unknown as { log(message: string): void }, "log");
		const disposeCallbacks = new Set<() => void | Promise<void>>();
		let accepted!: AgentSessionMessage;
		const accept = vi.fn(async (_: string, options: { customMessage: AgentSessionMessage }) => {
			expect((manager as unknown as { persistListeners: Set<unknown> }).persistListeners.size).toBe(2);
			accepted = options.customMessage;
		});
		const state = makeState("target");
		state.runtime = {
			...state.runtime,
			metadata: { kind: "top-level", createdAt: 1 },
			session: Object.assign(makeRuntimeSession(manager), {
				acceptAgentMessagePrompt: accept,
				observeAgentMessagePrompt: () => () => undefined,
				rejectAgentMessagePrompt: () => undefined,
				// The accepted turn never ends in this fixture.
				hasQueuedAgentMessage: (id: string) => id === accepted?.details.id,
				registerDisposeCallback: (callback: () => void | Promise<void>) => {
					disposeCallbacks.add(callback);
					return () => disposeCallbacks.delete(callback);
				},
			}),
		} as unknown as ActiveSessionState["runtime"];
		h.internals.sessions.set("target", state);
		h.internals.getOrHydrateBoundSessionState = async () => state;
		const command = {
			id: "delivery",
			type: "worker_deliver_message",
			targetActiveSessionId: "target",
			message: "hello",
			sender: { sessionName: "sender" },
			cotal: { id: "stable", deliveryCount: 2, attemptToken: "attempt" },
		} as const;
		await h.internals.receiveMeshMessage(h.client, command);
		expect(h.frames()).toMatchObject([{ command: "worker_deliver_message", success: true }]);
		expect(accepted.details.id).toBe("agentmsg_stable");
		// A refused append undoes the rename. A name that waits for a rewrite of the whole file stays.
		expect(manager.getSessionName()).toBe(mode === "flushed" ? "disk-known" : "holder-newer");
		if (mode === "unreadable") expect(log).toHaveBeenCalledWith(expect.stringContaining(manager.getSessionId()));
		else expect(log).not.toHaveBeenCalled();
		expect(log.mock.calls.flat().join()).not.toContain("private-json-fragment");
		expect(accepted.content).toContain("Possibly repeated");
		expect(accepted.content).toContain("sender");
		vi.spyOn(manager, "_persist").mockImplementationOnce(() => {
			throw new Error("append failed");
		});
		expect(() =>
			manager.appendCustomMessageEntry(accepted.customType, accepted.content, true, accepted.details),
		).toThrow("append failed");
		h.socket.emit("close"); // The supervisor connection ended while the failed append was only in memory.
		await h.internals.receiveMeshMessage(h.client, command);
		expect(accept).toHaveBeenCalledTimes(1);
		expect(
			h
				.frames()
				.slice(1)
				.some((frame) => frame.type === "agent_message_persisted"),
		).toBe(false);
		h.written.splice(1);
		manager.appendCustomEntry("unrelated");
		expect(h.frames()).toHaveLength(1);
		(manager as unknown as { _rewriteFile(): void })._rewriteFile();
		expect(h.frames()[1]).toEqual({ type: "agent_message_persisted", cotalId: "stable", attemptToken: "attempt" });
		manager.appendCustomEntry("later");
		expect(h.frames()).toHaveLength(2);
		await h.internals.receiveMeshMessage(h.client, command);
		expect(accept).toHaveBeenCalledTimes(1);
		expect(h.frames()[3]).toEqual({ type: "agent_message_persisted", cotalId: "stable", attemptToken: "attempt" });
		expect((manager as unknown as { persistListeners: Set<unknown> }).persistListeners.size).toBe(1);
		accept.mockRejectedValueOnce(new Error("accept failed"));
		await expect(
			h.internals.receiveMeshMessage(h.client, {
				...command,
				cotal: { id: "error", deliveryCount: 1, attemptToken: "attempt" },
			}),
		).rejects.toThrow("accept failed");
		expect((manager as unknown as { persistListeners: Set<unknown> }).persistListeners.size).toBe(1);
		await h.internals.receiveMeshMessage(h.client, {
			...command,
			cotal: { id: "closed", deliveryCount: 1, attemptToken: "attempt" },
		});
		const count = h.frames().length;
		h.socket.emit("close");
		expect((manager as unknown as { persistListeners: Set<unknown> }).persistListeners.size).toBe(1);
		manager.appendCustomMessageEntry(accepted.customType, accepted.content, true, accepted.details);
		expect(h.frames()).toHaveLength(count);
		for (const dispose of disposeCallbacks) await dispose();
		expect((manager as unknown as { persistListeners: Set<unknown> }).persistListeners.size).toBe(0);
	});
	describe("#673 scheduled jobs of a user-stopped session", () => {
		type JobsDaemon = {
			sessions: Map<string, ActiveSessionState>;
			cronStore: AgentCronJobStore;
			cronScheduler: AgentCronScheduler;
			addRuntime(runtime: AgentSessionRuntime): Promise<ActiveSessionState>;
			closeSession(state: ActiveSessionState, reason: "shutdown" | "killed"): Promise<void>;
			getOrCreateCronJobSession(job: AgentCronJob, persisted: boolean): Promise<ActiveSessionState | undefined>;
			rebindCronJobsToState(state: ActiveSessionState): Promise<void>;
			refreshReplacedSessionState(state: ActiveSessionState): Promise<void>;
			runCronJob(job: AgentCronJob, scheduledFor: string): Promise<unknown>;
			sampleRestartReadiness(dueBefore: number): Array<{ dueJobs: unknown[] }>;
			createRlmHeartbeatForState(
				state: ActiveSessionState,
				input: { instruction: string; interval?: string },
			): Promise<AgentCronJob>;
			updateRlmHeartbeatForState(
				state: ActiveSessionState,
				input: { id: string; instruction: string },
			): Promise<unknown>;
			manageHeartbeat(activeSessionId: string, jobId: string, action: "pause"): Promise<unknown>;
			shutdown(exitCode: number): Promise<never>;
		};
		type Mode = "steer" | "follow_up";

		/** A resident session bound by the daemon itself, so that its signals reach the scheduler. */
		async function jobsFixture(options: Parameters<typeof createHarness>[0] = {}) {
			const fixture = await liveFixture(options, true);
			const { live, h } = fixture;
			h.internals.sessions.delete("target");
			const daemon = h.internals as unknown as JobsDaemon;
			// The fixture's runtime has no hooks for mesh session replacement.
			h.internals.agentMessageTransport = "native";
			if (!options.existingSessionFile) {
				live.setResponses([fauxAssistantMessage("saved history")]);
				await live.session.prompt("keep this session");
			}
			const runtime = {
				session: live.session,
				metadata: { kind: "top-level", createdAt: 1 },
				cwd: live.tempDir,
				diagnostics: [],
				setRebindSession: () => {},
				setRuntimeEnvScope: () => {},
				setSubagentRuntimeHost: () => {},
				// Closes the session in the window, also after a replacement.
				dispose: () => runtime.session.disposeAsync({ kernelSnapshot: false }),
			};
			const state = await daemon.addRuntime(runtime as unknown as AgentSessionRuntime);
			const target = () => ({
				activeSessionId: state.activeSessionId,
				sessionId: live.session.sessionId,
				sessionFile: live.session.sessionFile!,
				cwd: live.tempDir,
			});
			/** A job that became due `secondsAgo` seconds ago. */
			const due = (prompt: string, secondsAgo: number, mode?: Mode) => {
				const input = { ...target(), prompt, now: new Date(Date.now() - (secondsAgo + 60) * 1000) };
				return mode
					? daemon.cronStore.createRlmHeartbeat({ ...input, scheduleText: "every 1m", deliveryMode: mode })
					: daemon.cronStore.create({ ...input, scheduleText: "in 1m" });
			};
			const job = (prompt: string) => daemon.cronStore.list().find((candidate) => candidate.prompt === prompt)!;
			const turns = () => live.eventsOfType("agent_start").length;
			const delivered = (text: string) =>
				live.session.messages.filter(
					(message) => message.role !== "assistant" && getMessageText(message).includes(text),
				).length;
			const stop = () => live.session.requestAbort({ userStop: true });
			const marker = () => existsSync(join(live.sessionManager.getSessionArtifactDir()!, "user-stop"));
			const answer = () => live.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("ok")));
			/** Resolves when the scheduler has saved `count` results. */
			const saved = (count: number) => {
				const done = createDeferred<void>();
				const save = daemon.cronStore.recordDispatchResult.bind(daemon.cronStore);
				let results = 0;
				vi.spyOn(daemon.cronStore, "recordDispatchResult").mockImplementation(async (...args) => {
					const result = await save(...args);
					if (++results === count) done.resolve();
					return result;
				});
				return done.promise;
			};
			const close = async () => {
				daemon.cronScheduler.stop();
				// A check that was already running can still hold a job file's lock.
				await waitForCronJobsStateLocks();
				fixture.release.resolve();
				live.cleanup();
			};
			return { ...fixture, daemon, state, target, due, job, turns, delivered, stop, marker, answer, saved, close };
		}

		it.each(["before the claim", "after the lookup, busy", "after the lookup, idle"])(
			"peterkc/prime-agent#916 keeps a due job for the next session when its session is replaced %s",
			async (moment) => {
				const f = await jobsFixture();
				const next = await jobsFixture();
				const planned = createDeferred<void>();
				const answered = createDeferred<void>();
				const reached = createDeferred<void>();
				try {
					const session = f.live.session as unknown as { _refinePlanInFlight?: Promise<void> };
					session._refinePlanInFlight = planned.promise.then(() => {
						session._refinePlanInFlight = undefined;
					});
					let running: Promise<void> | undefined;
					if (moment.endsWith("busy")) {
						f.live.setResponses([
							async () => {
								reached.resolve();
								await answered.promise;
								return fauxAssistantMessage("busy answer");
							},
						]);
						running = f.live.session.prompt("busy work");
						await reached.promise;
					}
					await f.due("one time work", 90);
					let closing: Promise<void> | undefined;
					const replace = () => {
						closing = f.live.session.disposeAsync({ kernelSnapshot: false });
					};
					if (moment === "before the claim") replace();
					else {
						const lookup = f.daemon.getOrCreateCronJobSession.bind(f.daemon);
						vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementationOnce(async (...args) => {
							const state = await lookup(...args);
							replace();
							return state;
						});
					}
					const claims = vi.spyOn(f.daemon.cronStore, "recordDispatchResult");
					expect(await f.daemon.cronScheduler.runDue()).toBe(0);
					expect(f.job("one time work")).toMatchObject({ status: "active", runCount: 0 });
					expect(f.daemon.sampleRestartReadiness(Date.now()).flatMap(({ dueJobs }) => dueJobs)).toHaveLength(1);
					// A job held before its claim is not claimed, so the scheduler does not repeat the check without end.
					expect(claims).toHaveBeenCalledTimes(moment === "before the claim" ? 0 : 1);
					claims.mockRestore();
					answered.resolve();
					planned.resolve();
					await running?.catch(() => undefined);
					await closing;
					expect(f.delivered("one time work")).toBe(0);

					// What the daemon does once the new session is in place.
					next.answer();
					const manager = next.live.sessionManager;
					f.daemon.cronStore.registerSessionArtifact(manager.getSessionId(), manager.getSessionArtifactDir()!);
					Object.assign(f.state.runtime, { session: next.live.session });
					const result = f.saved(1);
					f.daemon.cronScheduler.start();
					await f.daemon.rebindCronJobsToState(f.state);
					await result;
					expect(f.job("one time work")).toMatchObject({ status: "completed", runCount: 1 });
					await next.live.session.waitForIdle();
					expect(next.delivered("one time work")).toBe(1);
				} finally {
					planned.resolve();
					answered.resolve();
					await next.close();
					await f.close();
				}
			},
		);

		it("peterkc/prime-agent#916 runs a held job after the same session file is opened again", async () => {
			const f = await jobsFixture();
			const planned = createDeferred<void>();
			let again: Awaited<ReturnType<typeof createHarness>> | undefined;
			try {
				const session = f.live.session as unknown as { _refinePlanInFlight?: Promise<void> };
				session._refinePlanInFlight = planned.promise.then(() => {
					session._refinePlanInFlight = undefined;
				});
				f.daemon.cronScheduler.start();
				await f.daemon.cronScheduler.runDue();
				const closing = f.live.session.disposeAsync({ kernelSnapshot: false });
				await f.due("one time work", 90);
				await f.daemon.cronScheduler.runDue();
				// Nothing checks a held job again until something wakes the scheduler.
				expect((f.daemon.cronScheduler as unknown as { timer?: unknown }).timer).toBeUndefined();
				planned.resolve();
				await closing;

				again = await createHarness({ persistSession: true, existingSessionFile: f.live.session.sessionFile! });
				again.setResponses([fauxAssistantMessage("ok")]);
				expect(again.session.sessionId).toBe(f.live.session.sessionId);
				Object.assign(f.state.runtime, { session: again.session });
				const result = f.saved(1);
				await f.daemon.refreshReplacedSessionState(f.state);
				await result;
				expect(f.job("one time work")).toMatchObject({ status: "completed", runCount: 1 });
				await again.session.waitForIdle();
				const prompts = again.session.messages.filter((message) => message.role === "user").map(getMessageText);
				expect(prompts.filter((text) => text.includes("one time work"))).toHaveLength(1);
			} finally {
				planned.resolve();
				await f.close();
				again?.cleanup();
			}
		});

		it("peterkc/prime-agent#916 keeps a job due when its input handler returns after the session was replaced", async () => {
			const reached = createDeferred<void>();
			const release = createDeferred<void>();
			const f = await jobsFixture({
				extensionFactories: [
					(pi) => {
						pi.on("input", async ({ text }) => {
							if (text.includes("one time work")) {
								reached.resolve();
								await release.promise;
							}
							return { action: "continue" };
						});
					},
				],
			});
			const next = await jobsFixture();
			try {
				await f.due("one time work", 90);
				const running = f.daemon.cronScheduler.runDue();
				await reached.promise;
				await f.live.session.disposeAsync({ kernelSnapshot: false });
				const manager = next.live.sessionManager;
				f.daemon.cronStore.registerSessionArtifact(manager.getSessionId(), manager.getSessionArtifactDir()!);
				Object.assign(f.state.runtime, { session: next.live.session });
				await f.daemon.rebindCronJobsToState(f.state);
				release.resolve();
				expect(await running).toBe(0);
				expect(f.job("one time work")).toMatchObject({ status: "active", runCount: 0 });
				expect(f.delivered("one time work")).toBe(0);

				next.answer();
				expect(await f.daemon.cronScheduler.runDue()).toBe(1);
				expect(f.job("one time work")).toMatchObject({ status: "completed", runCount: 1 });
				await next.live.session.waitForIdle();
				expect(next.delivered("one time work")).toBe(1);
			} finally {
				release.resolve();
				await next.close();
				await f.close();
			}
		});

		it("peterkc/prime-agent#916 still skips a job when its session closes for good", async () => {
			const f = await jobsFixture();
			try {
				await f.due("one time work", 90);
				const lookup = f.daemon.getOrCreateCronJobSession.bind(f.daemon);
				let closing: Promise<void> | undefined;
				vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementationOnce(async (...args) => {
					const state = await lookup(...args);
					closing = f.daemon.closeSession(f.state, "shutdown");
					void f.live.session.disposeAsync({ kernelSnapshot: false });
					expect(f.live.session.isClosing).toBe(true);
					return state;
				});
				expect(await f.daemon.runCronJob(f.job("one time work"), new Date().toISOString())).toBe("skipped");
				await closing;
				expect(f.delivered("one time work")).toBe(0);
			} finally {
				await f.close();
			}
		});

		it.each([
			["closed for good", "skipped"],
			["replaced, then closed for good", "held"],
		] as const)(
			"peterkc/prime-agent#916 settles a job whose session is %s before its input handler returns as %s",
			async (end, outcome) => {
				const reached = createDeferred<void>();
				const release = createDeferred<void>();
				const f = await jobsFixture({
					extensionFactories: [
						(pi) => {
							pi.on("input", async ({ text }) => {
								if (text.includes("one time work")) {
									reached.resolve();
									await release.promise;
								}
								return { action: "continue" };
							});
						},
					],
				});
				const next = await jobsFixture();
				try {
					await f.due("one time work", 90);
					const running = f.daemon.cronScheduler.runDue();
					await reached.promise;
					if (end !== "closed for good") {
						await f.live.session.disposeAsync({ kernelSnapshot: false });
						const manager = next.live.sessionManager;
						f.daemon.cronStore.registerSessionArtifact(manager.getSessionId(), manager.getSessionArtifactDir()!);
						Object.assign(f.state.runtime, { session: next.live.session });
						await f.daemon.rebindCronJobsToState(f.state);
					}
					await f.daemon.closeSession(f.state, "shutdown");
					expect((end === "closed for good" ? f : next).live.session.isClosing).toBe(true);
					release.resolve();
					expect(await running).toBe(0);
					expect(f.job("one time work")).toMatchObject({
						status: outcome === "held" ? "active" : "completed",
						runCount: 0,
					});
					expect(f.delivered("one time work")).toBe(0);
				} finally {
					release.resolve();
					await next.close();
					await f.close();
				}
			},
		);

		it("peterkc/prime-agent#916 holds a due job until it has moved to the next session", async () => {
			const f = await jobsFixture();
			const next = await jobsFixture();
			try {
				await f.due("one time work", 90);
				await f.live.session.disposeAsync({ kernelSnapshot: false });
				// The next session is in place, and its extensions are still starting. The job still names the old one.
				Object.assign(f.state.runtime, { session: next.live.session });
				const open = vi
					.spyOn(f.daemon as unknown as { createRuntime(): Promise<ActiveSessionState> }, "createRuntime")
					.mockRejectedValue(new Error("opened the old session again"));
				expect(await f.daemon.cronScheduler.runDue()).toBe(0);
				expect(open).not.toHaveBeenCalled();
				expect(f.job("one time work")).toMatchObject({ status: "active", runCount: 0 });

				next.answer();
				const manager = next.live.sessionManager;
				f.daemon.cronStore.registerSessionArtifact(manager.getSessionId(), manager.getSessionArtifactDir()!);
				await f.daemon.rebindCronJobsToState(f.state);
				expect(await f.daemon.cronScheduler.runDue()).toBe(1);
				await next.live.session.waitForIdle();
				expect(next.delivered("one time work")).toBe(1);
			} finally {
				await next.close();
				await f.close();
			}
		});

		it("peterkc/prime-agent#916 runs a due job after a failed replacement once a later one succeeds", async () => {
			const faux = registerFauxProvider();
			faux.setResponses([fauxAssistantMessage("saved history"), fauxAssistantMessage("ok")]);
			let failure: (() => Promise<never>) | undefined;
			const h = harness(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
				if (failure) await failure();
				const authStorage = AuthStorage.inMemory();
				authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
				const services = await createAgentSessionServices({
					cwd,
					agentDir,
					authStorage,
					modelRegistry: ModelRegistry.inMemory(authStorage),
					telemetryDisabled: true,
					settingsManager: SettingsManager.inMemory({ enableBuiltinExtensions: false }),
					resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true, noExtensions: true },
				});
				const created = await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
					prewarmIpythonKernel: false,
				});
				return { ...created, services, diagnostics: services.diagnostics };
			});
			h.internals.agentMessageTransport = "native";
			const daemon = h.internals as unknown as JobsDaemon & {
				createRuntime(command: { type: "create"; sessionPath?: string }): Promise<ActiveSessionState>;
			};
			let state: ActiveSessionState | undefined;
			try {
				state = await daemon.createRuntime({ type: "create" });
				await state.runtime.session.prompt("keep this session");
				const { session, cwd } = state.runtime;
				const { activeSessionId } = state;
				const sessionFile = session.sessionFile!;
				daemon.cronScheduler.start();
				await daemon.cronScheduler.runDue();
				failure = async () => {
					// The old session is closed here, so the job falls due during the replacement.
					await daemon.cronStore.create({
						activeSessionId,
						sessionId: session.sessionId,
						sessionFile,
						cwd,
						prompt: "one time work",
						scheduleText: "in 1m",
						now: new Date(Date.now() - 120_000),
					});
					throw new Error("build failed");
				};
				await expect(state.runtime.newSession()).rejects.toThrow("build failed");
				failure = undefined;
				const job = () => daemon.cronStore.list().find(({ prompt }) => prompt === "one time work");
				const expectHeld = async () => {
					expect(await daemon.cronScheduler.runDue()).toBe(0);
					expect(job()).toMatchObject({ status: "active", runCount: 0, sessionId: session.sessionId });
					expect((daemon.cronScheduler as unknown as { timer?: unknown }).timer).toBeUndefined();
				};
				await expectHeld();
				// The closed session stays in its window, so opening its file again changes nothing.
				expect(await daemon.createRuntime({ type: "create", sessionPath: sessionFile })).toBe(state);
				await expectHeld();
				expect(daemon.sampleRestartReadiness(Date.now()).flatMap(({ dueJobs }) => dueJobs)).toHaveLength(1);

				const saved = createDeferred<void>();
				const save = daemon.cronStore.recordDispatchResult.bind(daemon.cronStore);
				vi.spyOn(daemon.cronStore, "recordDispatchResult").mockImplementation(async (...args) => {
					const result = await save(...args);
					saved.resolve();
					return result;
				});
				await state.runtime.newSession();
				await saved.promise;
				const next = state.runtime.session;
				await next.waitForIdle();
				expect(next).not.toBe(session);
				expect(job()).toMatchObject({ status: "completed", runCount: 1, sessionId: next.sessionId });
				const prompts = next.messages.filter((message) => message.role === "user").map(getMessageText);
				expect(prompts.filter((text) => text.includes("one time work"))).toHaveLength(1);
			} finally {
				daemon.cronScheduler.stop();
				await waitForCronJobsStateLocks();
				await state?.runtime.dispose({ kernelSnapshot: false });
				faux.unregister();
			}
		});

		it.each(["steer", "follow_up"] as const)(
			"keeps due jobs while stopped and runs each once after the user's prompt (%s heartbeats)",
			async (mode) => {
				const f = await jobsFixture();
				try {
					f.stop();
					await f.due("one time work", 90);
					await f.due("first heartbeat", 60, mode);
					await f.due("second heartbeat", 30, mode);
					const before = f.turns();
					for (let fired = 0; fired < 3; fired++) expect(await f.daemon.cronScheduler.runDue()).toBe(0);
					expect(f.turns()).toBe(before);
					expect(f.marker()).toBe(true);
					for (const job of f.daemon.cronStore.list())
						expect(job).toMatchObject({ status: "active", runCount: 0 });
					expect(f.daemon.sampleRestartReadiness(Date.now()).flatMap(({ dueJobs }) => dueJobs)).toEqual([]);

					const results = f.saved(3);
					f.daemon.cronScheduler.start();
					const wake = vi.spyOn(f.daemon.cronScheduler, "wake");
					f.live.setResponses([
						fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
						...Array.from({ length: 8 }, () => fauxAssistantMessage("ok")),
					]);
					const prompt = f.live.session.prompt("user resumes", { liftUserStop: true });
					// All three are handed over while the user's turn still runs.
					await results;
					expect(f.live.session.isStreaming).toBe(true);
					// They wait behind the user's prompt instead of interrupting it.
					const queue = f.live.session.getSessionActionSnapshot();
					expect([queue.steering.length, queue.followUps.length]).toEqual([0, 3]);
					f.release.resolve();
					await prompt;
					await f.live.session.waitForSessionInputIdle();

					// Only the lift wakes the scheduler, not each later change of the session's queue.
					expect(wake).toHaveBeenCalledOnce();
					expect(f.marker()).toBe(false);
					for (const text of ["one time work", "first heartbeat", "second heartbeat"]) {
						expect(f.delivered(text)).toBe(1);
						expect(f.job(text).runCount).toBe(1);
					}
					const texts = f.live.session.messages.map((message) =>
						message.role === "assistant" ? "assistant" : getMessageText(message),
					);
					const first = texts.findIndex((text) => text.includes("first heartbeat"));
					const second = texts.findIndex((text) => text.includes("second heartbeat"));
					expect(first).toBeLessThan(second);
					expect(texts.slice(first, second)).toContain("assistant");
				} finally {
					await f.close();
				}
			},
		);

		// Covers one order: the dispatch result is saved before the reply ends. In the other order the park queues
		// its own marker too, so two reach the transcript, also without a user stop.
		it("runs a quota wake that fired during a stop once when its result is saved before the reply ends", async () => {
			const f = await jobsFixture({
				settings: { retry: { provider: { waitForUsage: { maxPauseMs: 2_000 } } } },
			});
			try {
				const session = f.live.session as unknown as {
					_quotaPark: { resumeAtMs: number; jobId?: string } | undefined;
					_resumeFromQuotaPark: () => Promise<void>;
				};
				const limit = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 usage limit" });
				const details = { kind: "rate_limit", status: 429, retryAfterMs: 3_600_000 };
				f.live.setResponses([
					{ ...limit, diagnostics: [{ type: "provider_stream_failure", timestamp: Date.now(), details }] },
				]);
				const parked = createDeferred<void>();
				f.live.session.subscribe((event) => {
					if (event.type === "auto_retry_end") parked.resolve();
				});
				await f.live.session.prompt("do the work");
				await parked.promise;
				const jobId = session._quotaPark!.jobId;
				f.stop();
				session._quotaPark!.resumeAtMs = Date.now() - 1;
				await session._resumeFromQuotaPark();
				const later = new Date(Date.now() + 3_700_000);
				expect(await f.daemon.cronScheduler.runDue(later)).toBe(0);

				f.live.session.resumeQueuedWork();
				expect(f.delivered("<provider_quota_resumed>")).toBe(0);
				const results = f.saved(1);
				// The park sees that the job ran only once the scheduler has saved its dispatch.
				f.live.setResponses([() => results.then(() => fauxAssistantMessage("ok"))]);
				expect(await f.daemon.cronScheduler.runDue(later)).toBe(1);
				await results;
				await f.live.session.waitForSessionInputIdle();
				expect(await f.daemon.cronScheduler.runDue(later)).toBe(0);

				expect(f.delivered("<provider_quota_resumed>")).toBe(1);
				expect(f.daemon.cronStore.list().find((job) => job.id === jobId)?.status).toBe("completed");
				expect(f.live.session.isQuotaParked).toBe(false);
			} finally {
				await f.close();
			}
		});

		it("keeps released jobs waiting through a second stop, and counts them once", async () => {
			const f = await jobsFixture();
			try {
				f.stop();
				await f.due("first heartbeat", 60, "steer");
				await f.due("second heartbeat", 30, "steer");
				const results = f.saved(2);
				f.daemon.cronScheduler.start();
				f.live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
				const prompt = f.live.session.prompt("user resumes", { liftUserStop: true });
				await results;
				f.stop();
				f.release.resolve();
				await prompt;
				expect(f.delivered("heartbeat")).toBe(0);
				f.answer();
				await f.live.session.prompt("user resumes again", { liftUserStop: true });
				await f.live.session.waitForSessionInputIdle();
				expect([f.delivered("first heartbeat"), f.delivered("second heartbeat")]).toEqual([1, 1]);
				expect([f.job("first heartbeat").runCount, f.job("second heartbeat").runCount]).toEqual([1, 1]);
			} finally {
				await f.close();
			}
		});

		it.each(
			(["once", "heartbeat"] as const).flatMap((kind) =>
				(["before admission", "during the admission wait", "and is lifted during the wait"] as const).map(
					(when) => [kind, when] as const,
				),
			),
		)("holds a %s job when a stop arrives %s", async (kind, when) => {
			const f = await jobsFixture();
			try {
				const job = await f.due("raced job", 30, kind === "once" ? undefined : "steer");
				const method = kind === "once" ? "promptUntilAccepted" : "promptHeartbeat";
				const original = (f.live.session[method] as (...args: unknown[]) => Promise<void>).bind(f.live.session);
				vi.spyOn(f.live.session, method).mockImplementationOnce((...args: unknown[]) => {
					if (when === "before admission") f.stop();
					const admission = original(...args);
					if (when !== "before admission") f.stop();
					if (when === "and is lifted during the wait") f.live.session.resumeQueuedWork();
					return admission;
				});
				f.answer();
				const before = f.turns();
				expect(await f.daemon.cronScheduler.runDue()).toBe(0);
				expect(f.turns()).toBe(before);
				expect(f.job("raced job")).toMatchObject({ status: "active", runCount: 0, nextRunAt: job.nextRunAt });
				expect(f.job("raced job").lastError).toBeUndefined();

				f.live.session.resumeQueuedWork();
				await f.daemon.cronScheduler.runDue();
				await f.live.session.waitForSessionInputIdle();
				expect([f.delivered("raced job"), f.job("raced job").runCount]).toEqual([1, 1]);
			} finally {
				await f.close();
			}
		});

		it.each(["starts at once", "waits behind a busy session"] as const)(
			"hands a released heartbeat over without waiting for its turn when it %s",
			async (condition) => {
				const f = await jobsFixture();
				try {
					f.stop();
					await f.due("released heartbeat", 30, "steer");
					f.live.session.resumeQueuedWork();
					const busy = condition === "waits behind a busy session";
					if (busy) vi.spyOn(f.live.session, "isBashRunning", "get").mockReturnValue(true);
					f.live.setResponses([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" })]);
					expect(await f.daemon.cronScheduler.runDue()).toBe(1);
					expect(f.job("released heartbeat").runCount).toBe(1);
					expect(f.live.session.getSessionActionSnapshot().followUps).toHaveLength(busy ? 1 : 0);
				} finally {
					await f.close();
				}
			},
		);

		it("holds a one-time job when a stop arrives while an input handler runs", async () => {
			let stop = () => {};
			const f = await jobsFixture({
				extensionFactories: [
					(pi) => {
						pi.on("input", async () => stop());
					},
				],
			});
			try {
				const job = await f.due("handled work", 30);
				stop = f.stop;
				expect(await f.daemon.cronScheduler.runDue()).toBe(0);
				expect(f.job("handled work")).toMatchObject({ status: "active", runCount: 0, nextRunAt: job.nextRunAt });
			} finally {
				await f.close();
			}
		});

		/** Runs `daemon.shutdown` without ending the test process, and returns the jobs as the exit would leave them. */
		async function shutDown(f: Awaited<ReturnType<typeof jobsFixture>>) {
			let left: AgentCronJob[] = [];
			const exit = vi.spyOn(process, "exit").mockImplementation((() => {
				left = f.daemon.cronStore.list();
				throw new Error("exit");
			}) as never);
			try {
				await expect(f.daemon.shutdown(0)).rejects.toThrow("exit");
			} finally {
				exit.mockRestore();
			}
			return left;
		}

		it.each(["shutdown", "kill"] as const)(
			"peterkc/prime-agent#911 keeps sending heartbeats while a slow close is pending (%s first)",
			async (first) => {
				const f = await jobsFixture();
				const saved = createDeferred();
				const pending: Array<Promise<unknown>> = [];
				vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
				try {
					const worker = f.daemon as unknown as {
						clients: Set<DaemonSocketClient>;
						rosterHeartbeatTimer?: ReturnType<typeof setInterval>;
						broadcastRosterFrame(message: { type: "roster_heartbeat" }): boolean;
					};
					worker.clients.add(Object.assign(f.h.client, { detachInput: vi.fn() }));
					// The timer that start() arms in a worker.
					// test-policy: allow wall-clock-timer -- runs only under Vitest fake intervals
					worker.rosterHeartbeatTimer = setInterval(
						() => worker.broadcastRosterFrame({ type: "roster_heartbeat" }),
						ROSTER_HEARTBEAT_INTERVAL_MS,
					);
					const saving = createDeferred();
					const dispose = f.state.runtime.dispose.bind(f.state.runtime);
					f.state.runtime.dispose = async () => {
						saving.resolve();
						await saved.promise;
						await dispose();
					};
					const kill = () =>
						f.h.internals.handleLine(
							f.h.client,
							JSON.stringify({ id: "kill", type: "kill", activeSessionId: f.state.activeSessionId }),
						);
					const beats = () => f.h.frames().filter((frame) => frame.type === "roster_heartbeat").length;

					pending.push(first === "kill" ? kill() : shutDown(f));
					await saving.promise;
					pending.push(first === "kill" ? shutDown(f) : kill());
					await vi.advanceTimersByTimeAsync(4 * ROSTER_HEARTBEAT_INTERVAL_MS);
					expect(beats()).toBe(4);
					saved.resolve();
					await Promise.all(pending);
					expect(f.h.frames().find((frame) => frame.id === "kill")).toMatchObject({ success: true });
					expect(f.h.frames()[0].data.capabilities).toContain("closing_heartbeat");
					await vi.advanceTimersByTimeAsync(ROSTER_HEARTBEAT_INTERVAL_MS);
					expect(beats()).toBe(4);
				} finally {
					saved.resolve();
					await Promise.allSettled(pending);
					vi.useRealTimers();
					await f.close();
				}
			},
		);

		it.each(["once", "heartbeat", "busy"] as const)(
			"holds a claim whose session lookup still runs at shutdown, and does not run it afterwards (%s)",
			async (kind) => {
				const f = await jobsFixture();
				try {
					const job = await f.due("lookup work", 30, kind === "heartbeat" ? "steer" : undefined);
					const found = createDeferred<void>();
					const looking = createDeferred<void>();
					vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementation(async () => {
						looking.resolve();
						await found.promise;
						return f.state;
					});
					// The lookup can hand over a session that shutdown did not close.
					f.daemon.sessions.delete(f.state.activeSessionId);
					if (kind === "busy") vi.spyOn(f.live.session, "isBashRunning", "get").mockReturnValue(true);
					f.answer();
					const before = f.turns();
					const run = f.daemon.cronScheduler.runDue();
					await looking.promise;
					const left = await shutDown(f);
					expect(left).toMatchObject([{ status: "active", runCount: 0, nextRunAt: job.nextRunAt }]);
					f.daemon.sessions.set(f.state.activeSessionId, f.state);
					found.resolve();
					await run;
					await f.live.session.waitForSessionInputIdle();
					expect(f.turns()).toBe(before);
					expect(f.live.session.getSessionActionSnapshot().queuedCount).toBe(0);
					expect(f.job("lookup work")).toEqual(left[0]);
				} finally {
					await f.close();
				}
			},
		);

		/** A due heartbeat of a closed session, and a daemon that opens sessions without a model. */
		async function closedJobFixture(
			owner: "parent" | "child",
			options: Parameters<typeof makePersistedRlmDaemonFixture>[1] = {},
		) {
			const tempDir = mkdtempSync(join(tmpdir(), "prime-agent-daemon-jobs-shutdown-"));
			const fixture = makePersistedRlmDaemonFixture(tempDir, options);
			const daemon = fixture.daemon as unknown as JobsDaemon & {
				shuttingDown: boolean;
				createRuntime(...args: unknown[]): Promise<ActiveSessionState>;
				findPassiveRlmSubagent(...args: unknown[]): Promise<unknown>;
				waitForPassivation(sessionFile: string): Promise<void>;
			};
			const sessionFile = owner === "child" ? fixture.childSessionFile : fixture.parentSessionFile;
			const sessionId = SessionManager.open(sessionFile).getSessionId();
			daemon.cronStore.registerSessionArtifact(sessionId, getSessionArtifactPathForFile(sessionFile, sessionId));
			const job = await daemon.cronStore.createRlmHeartbeat({
				activeSessionId: "closed",
				sessionId,
				sessionFile,
				cwd: tempDir,
				...(owner === "child" ? { runtimeKind: "subagent" as const } : {}),
				scheduleText: "every 1m",
				prompt: "claimed heartbeat",
				now: new Date(Date.now() - 90_000),
			});
			const close = async () => {
				daemon.cronScheduler.stop();
				await waitForCronJobsStateLocks();
				rmSync(tempDir, { recursive: true, force: true });
			};
			return { fixture, daemon, job, sessionFile, close };
		}

		it.each([
			["parent", "before the run starts"],
			["parent", "while the lookup opens it"],
			["child", "while the lookup opens its parent"],
			["child", "after its parent closed during the lookup"],
			["child", "never"],
		] as const)(
			"opens no session for a claimed job once shutdown started (job of a closed %s, shutdown %s)",
			async (owner, when) => {
				const { fixture, daemon, job, close } = await closedJobFixture(owner);
				try {
					const promptHeartbeat = vi.fn(async () => {});
					const getSession = daemon.getOrCreateCronJobSession.bind(daemon);
					const lookup = vi.spyOn(daemon, "getOrCreateCronJobSession").mockImplementation(async (...args) => {
						const state = await getSession(...args);
						if (state) Object.assign(state.runtime.session, { promptHeartbeat });
						return state;
					});
					if (when === "before the run starts") {
						const run = daemon.runCronJob.bind(daemon);
						vi.spyOn(daemon, "runCronJob").mockImplementation((...args) => {
							daemon.shuttingDown = true;
							return run(...args);
						});
					} else if (when.startsWith("while the lookup opens")) {
						const open = daemon.createRuntime.bind(daemon);
						vi.spyOn(daemon, "createRuntime").mockImplementation((...args) => {
							daemon.shuttingDown = true;
							return open(...args);
						});
					} else if (when === "after its parent closed during the lookup") {
						const find = daemon.findPassiveRlmSubagent.bind(daemon);
						vi.spyOn(daemon, "findPassiveRlmSubagent").mockImplementation(async (...args) => {
							// Opening the parent does a lookup of its own first.
							if (daemon.sessions.size === 0) return find(...args);
							daemon.shuttingDown = true;
							for (const state of [...daemon.sessions.values()]) await daemon.closeSession(state, "shutdown");
							return find(...args);
						});
					}
					await daemon.cronScheduler.runDue();

					const saved = daemon.cronStore.list()[0]!;
					if (when === "never") {
						expect(fixture.createRuntime).toHaveBeenCalledTimes(2);
						expect(daemon.sessions.size).toBe(2);
						expect(promptHeartbeat).toHaveBeenCalledOnce();
						expect(saved.status).toBe("active");
						return;
					}
					expect(saved).toMatchObject({ status: "active", runCount: 0, nextRunAt: job.nextRunAt });
					expect(daemon.sessions.size).toBe(0);
					expect(lookup).toHaveBeenCalledTimes(when === "before the run starts" ? 0 : 1);
					expect(fixture.createRuntime).toHaveBeenCalledTimes(when.startsWith("after") ? 1 : 0);
				} finally {
					await close();
				}
			},
		);

		it.each([
			["the closed parent refuses it", true],
			["its parent closed", true],
			["its registration fails", true],
			["the closed parent refuses it", false],
			["its parent closed", false],
			["its registration fails", false],
		] as const)(
			"closes a child whose restore for a claimed heartbeat ends because %s (shutdown: %s)",
			async (cause, shutdown) => {
				const { fixture, daemon, job, sessionFile, close } = await closedJobFixture("child");
				try {
					const register = vi.fn<(...args: unknown[]) => boolean>(() => true);
					const promptHeartbeat = vi.fn(async () => {});
					const addRuntime = daemon.addRuntime.bind(daemon);
					vi.spyOn(daemon, "addRuntime").mockImplementation(async (runtime, ...rest) => {
						if (runtime.metadata.kind !== "subagent") return addRuntime(runtime, ...rest);
						// The child has loaded. Shutdown starts, and closes the parent, while the daemon adds the child.
						if (shutdown) daemon.shuttingDown = true;
						Object.assign(runtime.session, { promptHeartbeat });
						Object.assign(fixture.runtimeSessions[0]!, { registerRlmChildSession: register });
						if (cause === "the closed parent refuses it") register.mockReturnValue(false);
						if (cause === "its registration fails") {
							register.mockImplementation(() => {
								throw new Error("registration failed");
							});
						} else {
							for (const state of [...daemon.sessions.values()]) await daemon.closeSession(state, "shutdown");
						}
						return addRuntime(runtime, ...rest);
					});
					await daemon.cronScheduler.runDue();

					expect(register).toHaveBeenCalledOnce();
					expect(promptHeartbeat).not.toHaveBeenCalled();
					// Only the failed registration leaves the parent open: nothing closes it here.
					expect([...daemon.sessions.values()].map((state) => state.runtime.session.sessionFile)).toEqual(
						cause === "its registration fails" ? [fixture.parentSessionFile] : [],
					);
					const archived = (await readSessionInfo(sessionFile))?.state?.status === "archived";
					const saved = daemon.cronStore.list()[0]!;
					if (shutdown) {
						expect(saved).toMatchObject({ status: "active", runCount: 0, nextRunAt: job.nextRunAt });
						expect(saved.lastError).toBeUndefined();
						expect(archived).toBe(false);
					} else {
						expect(saved.status).toBe("cancelled");
						expect(archived).toBe(true);
					}
				} finally {
					await close();
				}
			},
		);

		it("keeps a top-level copy of a subagent unarchived when shutdown starts before the restore replaces it", async () => {
			const { fixture, daemon, job, sessionFile, close } = await closedJobFixture("child");
			try {
				const copy = await daemon.createRuntime({ type: "create", sessionPath: sessionFile });
				expect(copy.runtime.metadata.kind).toBe("top-level");
				const wait = vi.spyOn(daemon, "waitForPassivation").mockImplementation(async () => {
					daemon.shuttingDown = true;
				});
				const closing = vi.spyOn(daemon, "closeSession");
				await daemon.cronScheduler.runDue();

				expect(wait).toHaveBeenCalled();
				expect(closing).not.toHaveBeenCalled();
				expect(fixture.createRuntime).toHaveBeenCalledTimes(2);
				expect((await readSessionInfo(sessionFile))?.state?.status).toBe("active");
				expect(daemon.cronStore.list()[0]).toMatchObject({
					status: "active",
					runCount: 0,
					nextRunAt: job.nextRunAt,
				});
			} finally {
				await close();
			}
		});

		it("ends the restore of a subagent while shutdown is still closing its parent", async () => {
			const { fixture, daemon, job, close } = await closedJobFixture("child");
			const disposing = createDeferred<void>();
			const disposed = createDeferred<void>();
			try {
				let closed: Promise<void> | undefined;
				vi.spyOn(daemon, "waitForPassivation").mockImplementation(async () => {
					if (closed) return;
					daemon.shuttingDown = true;
					fixture.runtimeSessions[0]!.disposeAsync = async () => {
						disposing.resolve();
						await disposed.promise;
					};
					closed = daemon.closeSession([...daemon.sessions.values()][0]!, "shutdown");
					await disposing.promise;
				});
				const find = daemon.findPassiveRlmSubagent.bind(daemon);
				const lookups = vi.spyOn(daemon, "findPassiveRlmSubagent").mockImplementation((...args) => {
					// Ends a restore that keeps looking, so that the count below can fail.
					if (lookups.mock.calls.length === 10) disposed.resolve();
					return find(...args);
				});
				await daemon.cronScheduler.runDue();
				// One to open the parent, one for the child, one after the parent began to close.
				expect(lookups).toHaveBeenCalledTimes(3);
				disposed.resolve();
				await closed;

				expect(fixture.createRuntime).toHaveBeenCalledOnce();
				expect(daemon.sessions.size).toBe(0);
				expect(daemon.cronStore.list()[0]).toMatchObject({
					status: "active",
					runCount: 0,
					nextRunAt: job.nextRunAt,
				});
			} finally {
				disposed.resolve();
				await close();
			}
		});

		it("does not start a subagent whose load finishes after shutdown closed its parent", async () => {
			vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
			const creating = createDeferred<void>();
			const created = createDeferred<void>();
			const { fixture, daemon, job, sessionFile, close } = await closedJobFixture("child", {
				childRuntimeStarted: () => creating.resolve(),
				childRuntimeGate: created.promise,
			});
			try {
				const run = daemon.cronScheduler.runDue();
				await creating.promise;
				daemon.shuttingDown = true;
				const agentDir = daemon.sessions.values().next().value!.runtime.services.agentDir;
				for (const state of [...daemon.sessions.values()]) await daemon.closeSession(state, "shutdown");
				expect(daemon.sessions.size).toBe(0);
				expect(hasSessionLease(sessionFile, agentDir)).toBe(true);
				const addRuntime = vi.spyOn(daemon, "addRuntime");
				created.resolve();
				await run;

				expect(addRuntime).not.toHaveBeenCalled();
				expect(fixture.runtimeSessions[1]!.disposeAsync).toHaveBeenCalledOnce();
				expect(hasSessionLease(sessionFile, agentDir)).toBe(false);
				expect(daemon.sessions.size).toBe(0);
				expect((await readSessionInfo(sessionFile))?.state?.status).not.toBe("archived");
				expect(daemon.cronStore.list()[0]).toMatchObject({
					status: "active",
					runCount: 0,
					nextRunAt: job.nextRunAt,
				});
			} finally {
				created.resolve();
				await close();
				vi.unstubAllEnvs();
			}
		});

		it("holds a claim whose input handler still runs at shutdown", async () => {
			const handling = createDeferred<void>();
			const handled = createDeferred<void>();
			const f = await jobsFixture({
				extensionFactories: [
					(pi) => {
						pi.on("input", async (event) => {
							if (event.text !== "handled work") return;
							handling.resolve();
							await handled.promise;
						});
					},
				],
			});
			try {
				const job = await f.due("handled work", 30);
				const run = f.daemon.cronScheduler.runDue();
				await handling.promise;
				const left = await shutDown(f);
				expect(left).toMatchObject([{ status: "active", runCount: 0, nextRunAt: job.nextRunAt }]);
				handled.resolve();
				await run;
				expect(f.delivered("handled work")).toBe(0);
			} finally {
				await f.close();
			}
		});

		it("counts a claim that the session accepted before shutdown as run", async () => {
			const f = await jobsFixture();
			try {
				f.stop();
				await f.due("accepted heartbeat", 30, "steer");
				f.live.session.resumeQueuedWork();
				vi.spyOn(f.live.session, "isBashRunning", "get").mockReturnValue(true);
				const saving = createDeferred<void>();
				const save = createDeferred<void>();
				const record = f.daemon.cronStore.recordDispatchResult.bind(f.daemon.cronStore);
				const spy = vi.spyOn(f.daemon.cronStore, "recordDispatchResult").mockImplementationOnce(async (...args) => {
					saving.resolve();
					await save.promise;
					return record(...args);
				});
				const run = f.daemon.cronScheduler.runDue();
				await saving.promise;
				await shutDown(f);
				expect(spy).toHaveBeenCalledOnce();
				save.resolve();
				await run;
				expect(f.job("accepted heartbeat").runCount).toBe(1);
			} finally {
				await f.close();
			}
		});

		it.each(["a stop", "no stop"] as const)("handles a failed session lookup with %s", async (condition) => {
			const f = await jobsFixture();
			try {
				const job = await f.due("lookup work", 30);
				vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementation(async () => {
					if (condition === "a stop") f.stop();
					throw new Error("lookup failed");
				});
				await f.daemon.cronScheduler.runDue();
				expect(f.job("lookup work")).toMatchObject(
					condition === "a stop"
						? { status: "active", runCount: 0, nextRunAt: job.nextRunAt }
						: { status: "completed", runCount: 1, lastError: "lookup failed" },
				);
			} finally {
				await f.close();
			}
		});

		it.each([
			"fails",
			"finds no session",
			"fails after the session took the prompt",
			"returns after the session took the prompt",
			"returns after it queued a follow-up",
		] as const)("saves the right result for a run that %s while the worker shuts down", async (ending) => {
			const f = await jobsFixture();
			try {
				const job = await f.due("ending work", 30);
				const queued = ending === "returns after it queued a follow-up";
				const taken = queued || ending.endsWith("the session took the prompt");
				const internals = f.daemon as unknown as { shuttingDown: boolean };
				if (queued) {
					vi.spyOn(f.live.session, "isBashRunning", "get").mockReturnValue(true);
					vi.spyOn(f.live.session, "followUp").mockImplementationOnce(async () => {
						internals.shuttingDown = true;
						return true;
					});
				} else if (taken) {
					vi.spyOn(f.live.session, "promptUntilAccepted").mockImplementationOnce(async (_text, options) => {
						internals.shuttingDown = true;
						options?.preflightResult?.(true);
						if (ending.startsWith("fails")) throw new Error("run failed");
					});
				} else {
					vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementation(async () => {
						internals.shuttingDown = true;
						if (ending === "fails") throw new Error("run failed");
						return undefined;
					});
				}
				await f.daemon.cronScheduler.runDue();
				expect(f.job("ending work")).toMatchObject(
					taken
						? { status: "completed", runCount: 1 }
						: { status: "active", runCount: 0, nextRunAt: job.nextRunAt },
				);
			} finally {
				await f.close();
			}
		});

		it.each(["fails", "finds no session", "succeeds"] as const)(
			"keeps a job due when a stop and a lift pass during a session lookup that %s",
			async (ending) => {
				const f = await jobsFixture();
				try {
					const job = await f.due("lookup work", 30);
					const lookup = f.daemon.getOrCreateCronJobSession.bind(f.daemon);
					vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementationOnce(async (...args) => {
						const state = await lookup(...args);
						f.stop();
						f.live.session.resumeQueuedWork();
						if (ending === "fails") throw new Error("lookup failed");
						return ending === "succeeds" ? state : undefined;
					});
					f.answer();
					expect(await f.daemon.cronScheduler.runDue()).toBe(0);
					expect(f.job("lookup work")).toMatchObject({ status: "active", runCount: 0, nextRunAt: job.nextRunAt });
					expect(f.job("lookup work").lastError).toBeUndefined();
					expect(await f.daemon.cronScheduler.runDue()).toBe(1);
					await f.live.session.waitForSessionInputIdle();
					expect(f.delivered("lookup work")).toBe(1);
				} finally {
					await f.close();
				}
			},
		);

		it.each(["during the lookup", "during the admission wait", "never"] as const)(
			"watches the session that replaced the one open before the lookup, stopped %s",
			async (when) => {
				const f = await jobsFixture();
				const next = await createHarness({ persistSession: true });
				try {
					next.setResponses([fauxAssistantMessage("saved history")]);
					await next.session.prompt("keep this session");
					next.setResponses([fauxAssistantMessage("ok")]);
					const job = await f.due("moved work", 30);
					const stop = () => next.session.requestAbort({ userStop: true });
					const internals = f.daemon as unknown as {
						rebindCronJobsToState(state: ActiveSessionState): Promise<void>;
					};
					vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementationOnce(async () => {
						Object.assign(f.state.runtime, { session: next.session });
						// As a session switch does it: register the new jobs file, then move the jobs and claims there.
						const folder = next.sessionManager.getSessionArtifactDir()!;
						f.daemon.cronStore.registerSessionArtifact(next.session.sessionId, folder);
						await internals.rebindCronJobsToState(f.state);
						if (when === "during the lookup") stop();
						return f.state;
					});
					if (when === "during the admission wait") {
						const original = next.session.promptUntilAccepted.bind(next.session);
						vi.spyOn(next.session, "promptUntilAccepted").mockImplementationOnce((...args) => {
							const admission = original(...args);
							stop();
							return admission;
						});
					}
					const ran = await f.daemon.cronScheduler.runDue();
					await next.session.waitForSessionInputIdle();

					const stopped = when !== "never";
					expect(ran).toBe(stopped ? 0 : 1);
					expect(f.job("moved work")).toMatchObject(
						stopped
							? { status: "active", runCount: 0, nextRunAt: job.nextRunAt }
							: { status: "completed", runCount: 1 },
					);
					expect(next.session.isUserStopped).toBe(stopped);
					expect(existsSync(join(next.sessionManager.getSessionArtifactDir()!, "user-stop"))).toBe(stopped);
					const delivered = next.session.messages.filter(
						(message) => message.role !== "assistant" && getMessageText(message).includes("moved work"),
					);
					expect(delivered).toHaveLength(stopped ? 0 : 1);
				} finally {
					await f.close();
					next.cleanup();
				}
			},
		);

		it("resume_queue counts a claim that the session has not taken yet", async () => {
			const f = await jobsFixture();
			try {
				await f.due("claimed work", 30);
				const found = createDeferred<void>();
				const looking = createDeferred<void>();
				const lookup = f.daemon.getOrCreateCronJobSession.bind(f.daemon);
				vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementationOnce(async (...args) => {
					looking.resolve();
					await found.promise;
					return lookup(...args);
				});
				const run = f.daemon.cronScheduler.runDue();
				await looking.promise;
				f.stop();
				f.answer();
				await f.h.internals.handleLine(
					f.h.client,
					JSON.stringify({ type: "resume_queue", activeSessionId: f.state.activeSessionId }),
				);
				expect(f.h.frames()).toContainEqual(expect.objectContaining({ command: "resume_queue", success: true }));
				expect(f.marker()).toBe(false);
				found.resolve();
				await run;
			} finally {
				await f.close();
			}
		});

		it("resume_queue reads only this session's jobs file", async () => {
			const f = await jobsFixture();
			try {
				f.stop();
				await f.due("waiting work", 30);
				const sibling = join(f.live.tempDir, "session-artifacts", "broken-sibling");
				mkdirSync(sibling, { recursive: true });
				writeFileSync(join(sibling, "scheduled-jobs.json"), "{");
				f.daemon.cronStore.registerSessionArtifact("broken-sibling", sibling);
				f.answer();
				await f.h.internals.handleLine(
					f.h.client,
					JSON.stringify({ type: "resume_queue", activeSessionId: f.state.activeSessionId }),
				);
				expect(f.h.frames()).toContainEqual(expect.objectContaining({ command: "resume_queue", success: true }));
				expect(f.marker()).toBe(false);
			} finally {
				await f.close();
			}
		});

		it("resume_queue does not count a claim that the session has already taken", async () => {
			const f = await jobsFixture();
			try {
				await f.due("taken heartbeat", 30, "steer");
				const saving = createDeferred<void>();
				const save = createDeferred<void>();
				const record = f.daemon.cronStore.recordDispatchResult.bind(f.daemon.cronStore);
				vi.spyOn(f.daemon.cronStore, "recordDispatchResult").mockImplementationOnce(async (...args) => {
					saving.resolve();
					await save.promise;
					return record(...args);
				});
				f.answer();
				const run = f.daemon.cronScheduler.runDue();
				await saving.promise;
				await f.live.session.waitForSessionInputIdle();
				f.stop();
				await f.h.internals.handleLine(
					f.h.client,
					JSON.stringify({ type: "resume_queue", activeSessionId: f.state.activeSessionId }),
				);
				expect(f.h.frames()).toContainEqual(expect.objectContaining({ command: "resume_queue", success: false }));
				save.resolve();
				await run;
			} finally {
				await f.close();
			}
		});

		it.each(["no stop", "a stop and queued work"] as const)(
			"resume_queue reads no jobs file with %s",
			async (condition) => {
				const f = await jobsFixture();
				try {
					if (condition === "no stop") f.live.session.requestAbort();
					else f.stop();
					await f.live.session.followUp("queued message");
					const unreadable = () => {
						throw new SyntaxError("unreadable jobs file");
					};
					vi.spyOn(f.daemon.cronStore, "hasWaitingJob").mockImplementation(unreadable);
					f.answer();
					await f.h.internals.handleLine(
						f.h.client,
						JSON.stringify({ type: "resume_queue", activeSessionId: f.state.activeSessionId }),
					);
					expect(f.h.frames()).toContainEqual(expect.objectContaining({ command: "resume_queue", success: true }));
					await f.live.session.waitForSessionInputIdle();
					expect(f.delivered("queued message")).toBe(1);
				} finally {
					await f.close();
				}
			},
		);

		it.each(["a due job", "only a future job"] as const)(
			"resume_queue with %s waiting on a user stop",
			async (waiting) => {
				const f = await jobsFixture();
				try {
					f.stop();
					if (waiting === "a due job") await f.due("waiting work", 30);
					else await f.daemon.cronStore.create({ ...f.target(), prompt: "waiting work", scheduleText: "in 1h" });
					f.answer();
					const wake = vi.spyOn(f.daemon.cronScheduler, "wake");
					await f.h.internals.handleLine(
						f.h.client,
						JSON.stringify({ type: "resume_queue", activeSessionId: f.state.activeSessionId }),
					);
					const due = waiting === "a due job";
					expect(f.h.frames()).toContainEqual(expect.objectContaining({ command: "resume_queue", success: due }));
					expect([f.marker(), wake.mock.calls.length]).toEqual(due ? [false, 1] : [true, 0]);
				} finally {
					await f.close();
				}
			},
		);

		it("releases a heartbeat that was due in the same millisecond as the lift", async () => {
			const f = await jobsFixture();
			try {
				f.stop();
				const job = await f.due("edge heartbeat", 30, "steer");
				f.live.session.resumeQueuedWork();
				vi.spyOn(f.live.session, "userStopLiftedAt", "get").mockReturnValue(Date.parse(job.nextRunAt!));
				vi.spyOn(f.live.session, "isBashRunning", "get").mockReturnValue(true);
				await f.daemon.cronScheduler.runDue();
				expect(f.job("edge heartbeat").runCount).toBe(1);
			} finally {
				await f.close();
			}
		});

		it("wakes for each of two lifts in the same millisecond", async () => {
			const f = await jobsFixture();
			try {
				const wake = vi.spyOn(f.daemon.cronScheduler, "wake");
				vi.spyOn(Date, "now").mockReturnValue(Date.now());
				for (let lift = 0; lift < 2; lift++) {
					f.stop();
					// A change of a stopped session's input state must not use up the wake of the next lift.
					f.live.session.acquireSessionInputPause().release();
					expect(wake).toHaveBeenCalledTimes(lift);
					f.live.session.resumeQueuedWork();
				}
				expect(wake).toHaveBeenCalledTimes(2);
			} finally {
				vi.mocked(Date.now).mockRestore();
				await f.close();
			}
		});

		it("holds a job when a stop and a lift in one millisecond pass during the admission wait", async () => {
			const f = await jobsFixture();
			try {
				vi.spyOn(Date, "now").mockReturnValue(Date.now());
				f.stop();
				f.live.session.resumeQueuedWork();
				const job = await f.due("raced job", 30);
				const original = f.live.session.promptUntilAccepted.bind(f.live.session);
				vi.spyOn(f.live.session, "promptUntilAccepted").mockImplementationOnce((...args) => {
					const admission = original(...args);
					f.stop();
					f.live.session.resumeQueuedWork();
					return admission;
				});
				f.answer();
				await f.daemon.cronScheduler.runDue();
				expect(f.job("raced job")).toMatchObject({ status: "active", runCount: 0, nextRunAt: job.nextRunAt });
			} finally {
				vi.mocked(Date.now).mockRestore();
				await f.close();
			}
		});

		/** Stops, holds a follow_up heartbeat, lifts the stop, then reopens the session from disk before any claim. */
		async function reopenAfterLift(options: Parameters<typeof createHarness>[0] = {}) {
			const f = await jobsFixture();
			f.stop();
			await f.due("waiting heartbeat", 30, "follow_up");
			f.live.session.resumeQueuedWork();
			await f.daemon.closeSession(f.state, "shutdown");
			const reopened = await jobsFixture({
				...options,
				existingSessionFile: f.live.sessionManager.getSessionFile()!,
			});
			const close = async () => {
				await reopened.close();
				await f.close();
			};
			return { ...reopened, close };
		}

		it.each(["streaming", "compacting"] as const)(
			"queues a waiting heartbeat once when the session reopened after the lift is %s",
			async (busy) => {
				const compacting = createDeferred<void>();
				const compacted = createDeferred<void>();
				const f = await reopenAfterLift({
					extensionFactories: [
						(pi) => {
							pi.on("session_before_compact", async () => {
								compacting.resolve();
								await compacted.promise;
								return { cancel: true };
							});
						},
					],
					settings: { compaction: { keepRecentTokens: 1 } },
				});
				try {
					let running: Promise<unknown>;
					if (busy === "streaming") {
						f.live.setResponses([
							fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
							...Array.from({ length: 4 }, () => fauxAssistantMessage("ok")),
						]);
						running = f.live.session.prompt("busy work");
						await f.started.promise;
					} else {
						f.answer();
						running = f.live.session.compact().catch(() => undefined);
						await compacting.promise;
					}
					expect(await f.daemon.cronScheduler.runDue()).toBe(1);
					expect(f.job("waiting heartbeat").runCount).toBe(1);
					expect(f.job("waiting heartbeat").lastSkippedAt).toBeUndefined();
					// The next occurrence is due after the lift, so the busy session defers it.
					await f.daemon.cronScheduler.runDue(new Date(Date.now() + 120_000));
					expect(f.job("waiting heartbeat").runCount).toBe(1);
					expect(f.job("waiting heartbeat").lastSkippedAt).toBeDefined();
					f.release.resolve();
					compacted.resolve();
					await running;
					await f.live.session.waitForSessionInputIdle();
					expect(f.delivered("waiting heartbeat")).toBe(1);
				} finally {
					f.release.resolve();
					compacted.resolve();
					await f.close();
				}
			},
		);

		it("saves the lift time while the stop record exists, and keeps the last one", async () => {
			const f = await jobsFixture();
			const dir = f.live.sessionManager.getSessionArtifactDir()!;
			const write = atomicFile.writeFileAtomicSync;
			const stoppedAtWrite: boolean[] = [];
			const spy = vi.spyOn(atomicFile, "writeFileAtomicSync").mockImplementation((path, data, options) => {
				if (path === join(dir, "user-stop-lifted")) stoppedAtWrite.push(f.marker());
				write(path, data, options);
			});
			const now = vi.spyOn(Date, "now");
			try {
				for (const time of [1000, 2000]) {
					f.stop();
					now.mockReturnValue(time);
					f.live.session.resumeQueuedWork();
				}
				// An exit after the save and before the removal leaves the session stopped.
				expect(stoppedAtWrite).toEqual([true, true]);
				expect(readUserStopLift(dir)).toBe(2000);
				f.stop();
				expect(f.marker()).toBe(true);
				now.mockRestore();
				const reopened = await jobsFixture({ existingSessionFile: f.live.sessionManager.getSessionFile()! });
				try {
					expect(reopened.live.session.isUserStopped).toBe(true);
					expect(reopened.live.session.userStopLiftedAt).toBe(2000);
				} finally {
					await reopened.close();
				}
			} finally {
				now.mockRestore();
				spy.mockRestore();
				await f.close();
			}
		});

		it.each(["missing", "invalid", "unreadable"] as const)("opens with a %s lift record", async (record) => {
			const f = await jobsFixture();
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				const dir = f.live.sessionManager.getSessionArtifactDir()!;
				mkdirSync(dir, { recursive: true });
				if (record === "invalid") writeFileSync(join(dir, "user-stop-lifted"), "12");
				if (record === "unreadable") mkdirSync(join(dir, "user-stop-lifted"));
				const reopened = await jobsFixture({ existingSessionFile: f.live.sessionManager.getSessionFile()! });
				try {
					expect(reopened.live.session.isUserStopped).toBe(false);
					expect(reopened.live.session.userStopLiftedAt).toBeUndefined();
					const warnings = warn.mock.calls.filter(([text]) => String(text).includes("stop lift record"));
					expect(warnings).toHaveLength(record === "missing" ? 0 : 1);
				} finally {
					await reopened.close();
				}
			} finally {
				warn.mockRestore();
				await f.close();
			}
		});

		it("saves the lift time of a stop whose session has no artifact folder", async () => {
			const f = await jobsFixture();
			try {
				const dir = f.live.sessionManager.getSessionArtifactDir()!;
				f.live.session.requestAbort({ userStop: true, persistUserStop: false });
				rmSync(dir, { recursive: true, force: true });
				f.live.session.resumeQueuedWork();
				expect(readUserStopLift(dir)).toBe(f.live.session.userStopLiftedAt);
			} finally {
				await f.close();
			}
		});

		it("lifts the stop when the lift time cannot be saved", async () => {
			const f = await jobsFixture();
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				f.stop();
				mkdirSync(join(f.live.sessionManager.getSessionArtifactDir()!, "user-stop-lifted", "child"), {
					recursive: true,
				});
				f.live.session.resumeQueuedWork();
				expect([f.live.session.isUserStopped, f.marker()]).toEqual([false, false]);
				expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not save the stop lift time"));
			} finally {
				warn.mockRestore();
				await f.close();
			}
		});

		it("counts a prompt as run when a stop cancels it after its admission", async () => {
			const f = await jobsFixture();
			try {
				await f.due("admitted work", 30);
				const original = f.live.session.promptUntilAccepted.bind(f.live.session);
				vi.spyOn(f.live.session, "promptUntilAccepted").mockImplementationOnce((text, options) =>
					original(text, {
						...options,
						admissionCommitted: () => {
							options?.admissionCommitted?.();
							queueMicrotask(f.stop);
						},
					}),
				);
				await f.daemon.cronScheduler.runDue();
				expect(f.job("admitted work")).toMatchObject({ status: "completed", runCount: 1 });
				expect(f.delivered("admitted work")).toBe(0);
			} finally {
				await f.close();
			}
		});

		it.each(["before the session lookup", "while the session opens", "while the session fails to open"] as const)(
			"holds a job when a stop arrives %s",
			async (when) => {
				const f = await jobsFixture();
				try {
					const job = await f.due("raced job", 30);
					// A busy session takes a scheduled job through followUp, which would lift the stop.
					vi.spyOn(f.live.session, "isBashRunning", "get").mockReturnValue(true);
					const lookup = f.daemon.getOrCreateCronJobSession.bind(f.daemon);
					const spy = vi.spyOn(f.daemon, "getOrCreateCronJobSession").mockImplementation(async (...args) => {
						const state = await lookup(...args);
						if (when !== "before the session lookup") f.stop();
						return when === "while the session fails to open" ? undefined : state;
					});
					if (when === "before the session lookup") {
						const claim = f.daemon.cronStore.claimDue.bind(f.daemon.cronStore);
						vi.spyOn(f.daemon.cronStore, "claimDue").mockImplementationOnce(async (...args) => {
							const claimed = await claim(...args);
							f.stop();
							return claimed;
						});
					}
					await f.daemon.cronScheduler.runDue();
					expect(f.marker()).toBe(true);
					expect(f.live.session.getSessionActionSnapshot().queuedCount).toBe(0);
					expect(f.job("raced job")).toMatchObject({ status: "active", runCount: 0, nextRunAt: job.nextRunAt });
					if (when === "before the session lookup") expect(spy).not.toHaveBeenCalled();
				} finally {
					await f.close();
				}
			},
		);

		it("holds new and updated heartbeats, and leaves paused and cancelled jobs off", async () => {
			const f = await jobsFixture();
			try {
				f.stop();
				const paused = await f.due("paused heartbeat", 90, "steer");
				const cancelled = await f.due("cancelled work", 60);
				const created = await f.daemon.createRlmHeartbeatForState(f.state, {
					instruction: "new heartbeat",
					interval: "1m",
				});
				await f.daemon.updateRlmHeartbeatForState(f.state, { id: created.id, instruction: "updated heartbeat" });
				await f.daemon.manageHeartbeat(f.state.activeSessionId, paused.id, "pause");
				await f.daemon.cronStore.cancel(cancelled.id);
				const later = new Date(Date.now() + 120_000);
				expect(await f.daemon.cronScheduler.runDue(later)).toBe(0);
				f.answer();
				f.live.session.resumeQueuedWork();
				expect(await f.daemon.cronScheduler.runDue(later)).toBe(1);
				await f.live.session.waitForSessionInputIdle();
				expect(f.delivered("updated heartbeat")).toBe(1);
				expect(f.delivered("paused heartbeat") + f.delivered("cancelled work")).toBe(0);
			} finally {
				await f.close();
			}
		});

		it.each(["became due after the stop was lifted", "waited through a stop that is not the user's"] as const)(
			"skips a busy session's heartbeat that %s",
			async (condition) => {
				const f = await jobsFixture();
				try {
					const later = condition === "became due after the stop was lifted";
					if (later) f.stop();
					else {
						await f.due("busy heartbeat", 30, "steer");
						f.live.session.requestAbort();
					}
					f.live.session.resumeQueuedWork();
					if (later) {
						await f.daemon.cronStore.createRlmHeartbeat({
							...f.target(),
							prompt: "busy heartbeat",
							scheduleText: "every 1m",
						});
					}
					vi.spyOn(f.live.session, "isBashRunning", "get").mockReturnValue(true);
					await f.daemon.cronScheduler.runDue(new Date(Date.now() + 120_000));
					expect(f.job("busy heartbeat").lastSkippedAt).toBeDefined();
					expect(f.job("busy heartbeat").runCount).toBe(0);
				} finally {
					await f.close();
				}
			},
		);

		it("does not claim the job of a session whose stop is not saved", async () => {
			const f = await jobsFixture();
			try {
				f.live.session.requestAbort({ userStop: true, persistUserStop: false });
				await f.due("unsaved stop work", 30);
				const run = vi.spyOn(f.daemon, "runCronJob");
				await f.daemon.cronScheduler.runDue();
				expect(f.marker()).toBe(false);
				expect(run).not.toHaveBeenCalled();
			} finally {
				await f.close();
			}
		});

		it.each(["idle", "after a stop that is not the user's"] as const)("runs a due job %s", async (condition) => {
			const f = await jobsFixture();
			try {
				if (condition !== "idle") f.live.session.requestAbort();
				await f.due("ordinary work", 30);
				f.answer();
				expect(await f.daemon.cronScheduler.runDue()).toBe(1);
				await f.live.session.waitForSessionInputIdle();
				expect([f.delivered("ordinary work"), f.job("ordinary work").runCount]).toEqual([1, 1]);
			} finally {
				await f.close();
			}
		});

		it.each(["stopped", "unreadable", "missing"] as const)(
			"reads the saved stop of a session that is not open: %s",
			async (record) => {
				const h = harness();
				const daemon = h.internals as unknown as JobsDaemon;
				const sessionFile = join(h.root, "sessions", "closed.jsonl");
				const artifactDir = getSessionArtifactPathForFile(sessionFile, "closed");
				daemon.cronStore.registerSessionArtifact("closed", artifactDir);
				await daemon.cronStore.create({
					activeSessionId: "gone",
					sessionId: "closed",
					sessionFile,
					cwd: h.root,
					prompt: "closed work",
					scheduleText: "in 1m",
					now: new Date(Date.now() - 120_000),
				});
				if (record === "stopped") persistUserStop(artifactDir);
				if (record === "unreadable") writeFileSync(join(artifactDir, "user-stop"), "stop");
				const run = vi.spyOn(daemon, "runCronJob").mockResolvedValue(undefined);
				await daemon.cronScheduler.runDue();
				expect(run).toHaveBeenCalledTimes(record === "missing" ? 1 : 0);
				expect(daemon.sampleRestartReadiness(Date.now()).flatMap(({ dueJobs }) => dueJobs)).toEqual([]);
			},
		);

		it.each(["shutdown", "killed"] as const)(
			"keeps the jobs of a session that closes (%s) while a stop is being saved",
			async (reason) => {
				const f = await jobsFixture();
				let reopened: Awaited<ReturnType<typeof jobsFixture>> | undefined;
				try {
					const jobs = [await f.due("first work", 60), await f.due("second work", 30)];
					let closing: Promise<void> | undefined;
					const original = f.live.session.promptUntilAccepted.bind(f.live.session);
					vi.spyOn(f.live.session, "promptUntilAccepted").mockImplementationOnce((...args) => {
						f.stop();
						const admission = original(...args);
						closing = f.daemon.closeSession(f.state, reason);
						return admission;
					});
					await f.daemon.cronScheduler.runDue();
					await closing;
					const cancelled = reason === "killed";
					for (const job of jobs) {
						expect(f.job(job.prompt)).toMatchObject({ status: cancelled ? "cancelled" : "active", runCount: 0 });
						expect(f.job(job.prompt).nextRunAt).toBe(cancelled ? undefined : job.nextRunAt);
					}
					if (cancelled) return;

					reopened = await jobsFixture({ existingSessionFile: f.live.sessionManager.getSessionFile()! });
					expect(reopened.live.session.isUserStopped).toBe(true);
					expect(await reopened.daemon.cronScheduler.runDue()).toBe(0);
					const results = reopened.saved(2);
					reopened.daemon.cronScheduler.start();
					reopened.answer();
					await reopened.live.session.prompt("user resumes", { liftUserStop: true });
					await results;
					await reopened.live.session.waitForSessionInputIdle();
					expect([reopened.delivered("first work"), reopened.delivered("second work")]).toEqual([1, 1]);
				} finally {
					await reopened?.close();
					await f.close();
				}
			},
		);
	});
});
