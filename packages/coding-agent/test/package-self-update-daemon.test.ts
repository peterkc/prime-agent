import * as fs from "node:fs";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import * as readline from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureInteractiveDaemonRunning, probeRunningDaemonSessions } from "../src/cli/daemon-launch.js";
import type * as DaemonUpdateRestartModule from "../src/cli/daemon-update-restart.js";
import {
	acquireDaemonUpdateRestartCoordinator,
	buildDaemonUpdateRestartReport,
	type DaemonUpdateRestartStatus,
	DaemonUpdateRestartStatusWriter,
	launchDaemonUpdateRestartCoordinator,
	readDaemonUpdateRestartStatus,
	waitForActiveDaemonUpdateRestartCoordinator,
} from "../src/cli/daemon-update-restart.js";
import {
	ENV_AGENT_DIR,
	getDaemonUpdateRestartManifestPath,
	getLegacyDaemonUpdateRestartManifestPath,
	PACKAGE_NAME,
	SELF_UPDATE_INTERACTIVE_CHILD_ENV,
	SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE,
	VERSION,
} from "../src/config.js";
import type { AgentSessionRuntimeMetadata } from "../src/core/agent-session-runtime.js";
import { persistUserStop, readUserStop } from "../src/core/session-input-stop.js";
import { SessionManager } from "../src/core/session-manager.js";
import type * as DaemonClientModule from "../src/modes/daemon/daemon-client.js";
import { DaemonClient, DaemonCommandNotSentError } from "../src/modes/daemon/daemon-client.js";
import { AgentDaemon } from "../src/modes/daemon/daemon-mode.js";
import { DAEMON_PROTOCOL_VERSION, DAEMON_SCHEMA_ID } from "../src/modes/daemon/daemon-protocol.js";
import type * as DaemonSocketModule from "../src/modes/daemon/daemon-socket.js";
import { defaultDaemonSocketDir, ensureSharedDefaultDaemonSocketDir } from "../src/modes/daemon/daemon-socket.js";
import * as supervisor from "../src/modes/daemon/daemon-supervisor.js";
import {
	handlePackageCommand,
	prepareDaemonUpdateRestart,
	runDaemonUpdateRestartCoordinator,
} from "../src/package-manager-cli.js";
import type * as AtomicFileModule from "../src/utils/atomic-file.js";

vi.mock("node:fs", { spy: true });
vi.mock("node:readline", { spy: true });

vi.mock("../src/config.js", async (orig) => ({ ...(await orig<object>()), VERSION: "0.9.8" }));

interface MockSessionSummary {
	id: string;
	activeSessionId?: string;
	isStreaming: boolean;
	isCompacting: boolean;
	isBashRunning?: boolean;
	hasRunningRlmChildren?: boolean;
	sessionActions: { queuedCount: number; steering: string[]; followUps: string[] };
}

type MockRunningDaemonProbe = { reachable: false } | { reachable: true; activeSessions?: MockSessionSummary[] };

interface MockCustomMessage {
	role: "custom";
	customType: string;
	content: string;
	display: boolean;
	timestamp: number;
	details?: unknown;
}

interface MockRecoveryAction {
	id: string;
	source: "internal";
	delivery: "next_turn_boundary" | "when_run_idle";
	wake: "immediate" | "on_lower_boundary" | "external_resume";
	queueKey?: string;
	snapshot?: unknown;
	agentMessageId?: string;
	payload: { kind: "turn" | "session_command"; text: string; [key: string]: unknown };
}

interface MockUpdateRestartSession {
	activeSessionId: string;
	sessionId: string;
	sessionFile: string;
	cwd: string;
	config: Record<string, unknown>;
	runtimeMetadata?: AgentSessionRuntimeMetadata;
	queue: {
		actions: { formatVersion: 1; actions: MockRecoveryAction[] };
		nextTurn: MockCustomMessage[];
		ordinaryNextTurn?: MockCustomMessage[];
	};
	shouldResume: boolean;
	wasStreaming: boolean;
	wasCompacting: boolean;
	wasBashRunning: boolean;
	hadRunningRlmChildren: boolean;
	wasRetrying: boolean;
	hadAcceptedPromptInFlight: boolean;
}

interface MockUpdateRestartManifest {
	formatVersion: 1;
	createdAt: string;
	sessions: MockUpdateRestartSession[];
}

function createMockTurnExecutionPolicy(): Record<string, unknown> {
	return {
		preparation: {
			initialRefineBarrier: "skip",
			flushPendingBashBeforeValidation: false,
			validateModelAndAuth: true,
			awaitPendingModelSelection: true,
			preTurnCompaction: "beforeModelSelection",
			finalRefineBarrier: "always",
		},
		runBeforeAgentStart: true,
		nextTurnContextTiming: "commit",
		preserveEmptyExtensionPrompt: true,
		completionIncludesRetryChain: true,
	};
}

interface MockDaemonRequest {
	type: string;
	activeSessionId?: string;
	message?: string;
	agentMessageId?: string;
	customMessage?: MockCustomMessage;
	prefixMessages?: MockCustomMessage[];
	content?: unknown;
	messages?: MockCustomMessage[];
	ordinaryMessages?: MockCustomMessage[];
	recoveryContinuation?: true;
	queueKey?: string;
	snapshot?: unknown;
	sessionPath?: string;
	runtimeMetadata?: AgentSessionRuntimeMetadata;
	restartPolicy?: { horizonMinutes: number; confirmed: string[] };
}

type MockDaemonResponse =
	| { success: true; data?: unknown }
	| {
			success: false;
			error: string;
			data?: unknown;
			errorInfo?: { code: "restart_policy_refused" | "command_result_uncertain" };
	  };

const mockState = vi.hoisted(() => ({
	calls: [] as string[],
	createActiveSessionIds: [] as string[],
	createThrowSessionPaths: [] as string[],
	createFailures: 0,
	daemonProbe: { reachable: true, activeSessions: [] } as MockRunningDaemonProbe,
	daemonProbeAfterShutdown: undefined as MockRunningDaemonProbe | undefined,
	globalPackageRoot: "",
	hello: { protocol: { version: 0 } } as {
		protocol: { version: number };
		schemaId?: string;
		supervisorGeneration?: string;
		supervisorOwnerToken?: string;
		supervisorPid?: number;
		supervisorProcessStartId?: string;
		supervisorSocketPath?: string;
	},
	helloCount: 0,
	helloOverrides: new Map<number, string>(),
	newSuccessorAt: undefined as number | undefined,
	noticeCheckpoint: undefined as unknown,
	lastCoordinatorStatus: undefined as DaemonUpdateRestartStatus | undefined,
	listResponse: undefined as MockDaemonResponse | undefined,
	uncertainStep: undefined as string | undefined,
	checkpointFailure: false,
	connectFailureAt: undefined as number | undefined,
	shutdownAdmissionHeld: false,
	unsentStep: undefined as string | undefined,
	appVersionOverride: undefined as string | undefined,
	noticeError: undefined as string | undefined,
	prepareError: undefined as string | undefined,
	prepareManifest: {
		formatVersion: 1,
		createdAt: "2026-07-07T00:00:00.000Z",
		sessions: [],
	} as MockUpdateRestartManifest,
	preparedManifestPath: "",
	prepareResponse: undefined as MockDaemonResponse | undefined,
	promptFailures: 0,
	probeSocketPaths: [] as string[],
	requestThrowTypes: [] as string[],
	disconnectRequestTypes: [] as string[],
	disconnectAfterPersistRequestTypes: [] as string[],
	requestPayloads: [] as MockDaemonRequest[],
	helloWaitFailures: 0,
	stagedNextTurnCapability: false,
	restoreActionFailures: 0,
	restoreNextTurnFailures: 0,
	resumeQueueFailures: 0,
	socketPath: "",
	successorProcessStartId: "replacement-start" as string | undefined,
	successorSocketPath: undefined as string | undefined,
	spawnExitCodes: [] as number[],
	shutdownResult: true,
}));

function useFixedOwnerHello(): void {
	mockState.hello = {
		protocol: { version: DAEMON_PROTOCOL_VERSION },
		schemaId: DAEMON_SCHEMA_ID,
		supervisorGeneration: "fixed-owner",
		supervisorOwnerToken: "owner-token",
		supervisorPid: process.pid,
		supervisorProcessStartId: "process-start",
		supervisorSocketPath: mockState.socketPath,
	};
}

vi.mock("child_process", () => ({
	spawn: vi.fn((command: string, args: string[]) => {
		mockState.calls.push(`spawn:${command} ${args.join(" ")}`);
		const exitCode = mockState.spawnExitCodes.shift() ?? 0;
		const child = {
			on(event: string, listener: unknown) {
				if (event === "close") {
					queueMicrotask(() => {
						(listener as (code: number | null, signal: string | null) => void)(exitCode, null);
					});
				}
				return child;
			},
		};
		return child;
	}),
	spawnSync: vi.fn(() => ({
		status: 0,
		stdout: `${mockState.globalPackageRoot}\n`,
		stderr: "",
	})),
}));

vi.mock("../src/cli/daemon-update-restart.js", async (importOriginal) => {
	const original = await importOriginal<typeof DaemonUpdateRestartModule>();
	return {
		...original,
		launchDaemonUpdateRestartCoordinator: vi.fn(async (options: { socketPath: string }) => {
			mockState.calls.push(`launch-coordinator:${options.socketPath}`);
			return {
				version: 1,
				requestId: "test-request",
				socketPath: options.socketPath,
				phase: "complete",
				coordinator: { pid: process.pid },
				counts: { total: 0, restored: 0, resumed: 0, failed: 0 },
				startedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			};
		}),
	};
});

vi.mock("../src/utils/atomic-file.js", async (importOriginal) => {
	const original = await importOriginal<typeof AtomicFileModule>();
	return {
		...original,
		writeFileAtomicSync(path: string, data: string, options: AtomicFileModule.WriteFileAtomicOptions) {
			if (
				mockState.checkpointFailure &&
				path === mockState.preparedManifestPath &&
				data.includes('"inFlight":"restore_actions"')
			) {
				mockState.checkpointFailure = false;
				throw new Error("checkpoint write failed before sending");
			}
			original.writeFileAtomicSync(path, data, options);
		},
	};
});

vi.mock("../src/modes/daemon/daemon-socket.js", async (importOriginal) => ({
	...(await importOriginal<typeof DaemonSocketModule>()),
	defaultDaemonSocketPath: () => mockState.socketPath,
}));

vi.mock("../src/modes/daemon/daemon-supervisor-ownership.js", () => ({
	acquireDaemonShutdownAdmission: vi.fn(async () => {
		mockState.calls.push("acquire-daemon-shutdown-admission");
		mockState.shutdownAdmissionHeld = true;
		return {
			assertOrRenew: vi.fn(async () => {
				mockState.calls.push("renew-daemon-shutdown-admission");
			}),
			release: vi.fn(async () => {
				mockState.calls.push("release-daemon-shutdown-admission");
				mockState.shutdownAdmissionHeld = false;
			}),
		};
	}),
	persistDaemonStartupFenceFromOwner: vi.fn(async () => {
		mockState.calls.push("persist-daemon-startup-fence");
	}),
	waitForDaemonStartupFence: vi.fn(async () => {
		mockState.calls.push("wait-daemon-startup-fence");
	}),
}));

vi.mock("../src/cli/daemon-launch.js", () => ({
	ensureInteractiveDaemonRunning: vi.fn(async () => {
		mockState.calls.push("ensure-daemon");
	}),
	isDaemonSessionSummary: (value: unknown) => {
		if (!value || typeof value !== "object") {
			return false;
		}
		const summary = value as { activeSessionId?: unknown; id?: unknown };
		return typeof summary.activeSessionId === "string" || typeof summary.id === "string";
	},
	isSessionBusy: (summary: MockSessionSummary) =>
		summary.isStreaming ||
		summary.isCompacting ||
		summary.isBashRunning === true ||
		summary.hasRunningRlmChildren === true ||
		summary.sessionActions.queuedCount > 0,
	probeRunningDaemonSessions: vi.fn(async (socketPath: string) => {
		mockState.calls.push("probe-daemon");
		mockState.probeSocketPaths.push(socketPath);
		return mockState.daemonProbe;
	}),
	shutdownConnectedDaemonAndWait: vi.fn(async () => {
		mockState.calls.push("shutdown-daemon");
		if (mockState.daemonProbeAfterShutdown) {
			mockState.daemonProbe = mockState.daemonProbeAfterShutdown;
		}
		return mockState.shutdownResult;
	}),
}));

vi.mock("../src/modes/daemon/daemon-client.js", async (importOriginal) => ({
	...(await importOriginal<typeof DaemonClientModule>()),
	DaemonClient: class {
		private connected = false;
		private observedHello: typeof mockState.hello | undefined;

		constructor(readonly socketPath: string) {}

		get hello(): typeof mockState.hello | undefined {
			return this.observedHello;
		}

		async connect(): Promise<void> {
			mockState.calls.push(`daemon-connect:${this.socketPath}`);
			if (mockState.calls.filter((call) => call.startsWith("daemon-connect:")).length === mockState.connectFailureAt)
				throw new Error("connect failed");
			this.connected = true;
		}

		get isConnected(): boolean {
			return this.connected;
		}

		async waitForHello(): Promise<{
			protocol: { version: number };
			schemaId?: string;
			appVersion: string;
			supervisorGeneration?: string;
			supervisorOwnerToken?: string;
			supervisorPid?: number;
			supervisorProcessStartId?: string;
			supervisorSocketPath?: string;
		}> {
			if (mockState.helloWaitFailures > 0) {
				mockState.helloWaitFailures--;
				throw new Error("hello timed out");
			}
			const helloCount = mockState.helloCount++;
			const hello =
				helloCount === 0
					? {
							appVersion: VERSION,
							...mockState.hello,
						}
					: {
							protocol: { version: DAEMON_PROTOCOL_VERSION },
							schemaId: DAEMON_SCHEMA_ID,
							appVersion: VERSION,
							supervisorPid: 1002,
							supervisorGeneration: "replacement-generation",
							supervisorOwnerToken: "replacement-owner-token",
							...(mockState.successorProcessStartId
								? { supervisorProcessStartId: mockState.successorProcessStartId }
								: {}),
							supervisorSocketPath: mockState.successorSocketPath ?? mockState.socketPath,
						};
			if (helloCount === mockState.newSuccessorAt) {
				hello.supervisorGeneration = "new-generation";
				hello.supervisorOwnerToken = "new-owner";
				hello.supervisorPid = 1003;
			}
			hello.supervisorOwnerToken = mockState.helloOverrides.get(helloCount) ?? hello.supervisorOwnerToken;
			hello.appVersion = mockState.appVersionOverride ?? hello.appVersion;
			this.observedHello = hello;
			return hello;
		}

		supportsServerCapability(capability: string): boolean {
			return mockState.stagedNextTurnCapability && capability === "staged_next_turn_recovery";
		}

		async request(request: MockDaemonRequest): Promise<MockDaemonResponse> {
			if (!this.observedHello) await this.waitForHello();
			mockState.calls.push(`daemon-request:${request.type}`);
			mockState.requestPayloads.push(request);
			if (request.type === mockState.uncertainStep)
				return {
					success: false,
					error: "worker response lost",
					...(mockState.appVersionOverride ? {} : { errorInfo: { code: "command_result_uncertain" } }),
				};
			if (request.type === mockState.unsentStep) throw new DaemonCommandNotSentError("not dispatched");
			if (mockState.disconnectRequestTypes.includes(request.type)) {
				this.connected = false;
				throw new Error(`${request.type} disconnected`);
			}
			if (mockState.requestThrowTypes.includes(request.type)) {
				throw new Error(`${request.type} failed`);
			}
			if (request.type === "append_custom_message" && mockState.noticeError) {
				mockState.noticeCheckpoint = JSON.parse(readFileSync(mockState.preparedManifestPath, "utf8"));
				throw new Error(mockState.noticeError);
			}
			if (request.type === "list" && mockState.listResponse) {
				return mockState.listResponse;
			}
			if (request.type === "prepare_update_restart") {
				if (mockState.prepareError) {
					return { success: false, error: mockState.prepareError };
				}
				const response = mockState.prepareResponse ?? { success: true, data: mockState.prepareManifest };
				if (!response.success && response.errorInfo?.code === "restart_policy_refused") {
					if (request.restartPolicy) mockState.calls.push("guarded-prepare");
					writeFileSync(mockState.preparedManifestPath, JSON.stringify(mockState.prepareManifest));
				}
				if (response.success) {
					writeFileSync(mockState.preparedManifestPath, `${JSON.stringify(response.data)}\n`);
					if (mockState.disconnectAfterPersistRequestTypes.includes(request.type)) {
						this.connected = false;
						throw new Error(`${request.type} disconnected after persist`);
					}
				}
				return response;
			}
			if (request.type === "create") {
				if (mockState.shutdownAdmissionHeld)
					return { success: false, error: "Daemon shutdown admission cancelled worker recovery" };
				if (mockState.createFailures > 0) {
					mockState.createFailures--;
					return { success: false, error: "create rejected" };
				}
				if (request.sessionPath && mockState.createThrowSessionPaths.includes(request.sessionPath)) {
					throw new Error("create failed");
				}
				const activeSessionId = mockState.createActiveSessionIds.shift() ?? "restored-active";
				return { success: true, data: { id: activeSessionId, activeSessionId } };
			}
			if (request.type === "restore_actions" && mockState.restoreActionFailures > 0) {
				mockState.restoreActionFailures--;
				return { success: false, error: "restore failed" };
			}
			if (
				(request.type === "restore_next_turn" || request.type === "stage_next_turn") &&
				mockState.restoreNextTurnFailures > 0
			) {
				mockState.restoreNextTurnFailures--;
				return { success: false, error: "restore failed" };
			}
			if (request.type === "resume_queue" && mockState.resumeQueueFailures > 0) {
				mockState.resumeQueueFailures--;
				return { success: false, error: "resume failed" };
			}
			if (request.type === "prompt" && mockState.promptFailures > 0) {
				mockState.promptFailures--;
				return { success: false, error: "prompt failed" };
			}
			return { success: true };
		}

		close(): void {
			this.connected = false;
		}
	},
}));

describe("self-update daemon restart", () => {
	let tempDir: string;
	let agentDir: string;
	let projectDir: string;
	let packageDir: string;
	let originalAgentDir: string | undefined;
	let originalPiPackageDir: string | undefined;
	let originalCwd: string;
	let originalExecPath: string;
	let originalExitCode: typeof process.exitCode;

	async function performUpdateAndRunCoordinator(originActiveSessionId?: string): Promise<void> {
		await handlePackageCommand(["update", "--self", "--daemon-socket", mockState.socketPath]);
		const restartDirectory = join(agentDir, "update-restarts");
		mkdirSync(restartDirectory, { recursive: true });
		mockState.lastCoordinatorStatus = await runDaemonUpdateRestartCoordinator({
			socketPath: mockState.socketPath,
			agentDir,
			statusPath: join(restartDirectory, "test-status.json"),
			originActiveSessionId,
		});
	}

	function createAcceptedRecoveryManifest(nextTurn: MockCustomMessage[] = []): MockUpdateRestartManifest {
		return {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "old-active",
					sessionId: "session-1",
					sessionFile: join(projectDir, "session.jsonl"),
					cwd: projectDir,
					config: { cwd: projectDir, agentDir },
					queue: {
						actions: {
							formatVersion: 1,
							actions: [
								{
									id: "accepted-action",
									source: "internal",
									delivery: "when_run_idle",
									wake: "external_resume",
									agentMessageId: "agentmsg_accepted",
									payload: {
										kind: "turn",
										text: "accepted work",
										records: [
											{
												id: "accepted-action-primary",
												role: "primary",
												message: { role: "user", content: "accepted work", timestamp: 1 },
												ownerActionId: "accepted-action",
											},
										],
										executionPolicy: createMockTurnExecutionPolicy(),
										queueVisible: false,
										acceptedAgentMessage: false,
										acceptedBeforeCompletion: true,
									},
								},
							],
						},
						nextTurn,
					},
					shouldResume: true,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: true,
				},
			],
		};
	}

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-self-update-daemon-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		projectDir = join(tempDir, "project");
		packageDir = join(tempDir, "global-prefix", "lib", "node_modules", PACKAGE_NAME);
		mockState.globalPackageRoot = join(tempDir, "global-prefix", "lib", "node_modules");
		mockState.hello = { protocol: { version: DAEMON_PROTOCOL_VERSION }, schemaId: DAEMON_SCHEMA_ID };
		mockState.helloCount = 0;
		mockState.helloOverrides.clear();
		mockState.newSuccessorAt = undefined;
		mockState.noticeCheckpoint = undefined;
		mockState.lastCoordinatorStatus = undefined;
		mockState.listResponse = undefined;
		mockState.uncertainStep = undefined;
		mockState.checkpointFailure = false;
		mockState.connectFailureAt = undefined;
		mockState.unsentStep = undefined;
		mockState.appVersionOverride = undefined;
		mockState.noticeError = undefined;
		mockState.prepareError = undefined;
		mockState.socketPath = join(tempDir, "daemon.sock");
		mockState.successorProcessStartId = "replacement-start";
		mockState.successorSocketPath = undefined;
		mockState.calls = [];
		mockState.createActiveSessionIds = [];
		mockState.createThrowSessionPaths = [];
		mockState.createFailures = 0;
		mockState.daemonProbe = { reachable: true, activeSessions: [] };
		mockState.daemonProbeAfterShutdown = undefined;
		mockState.disconnectAfterPersistRequestTypes = [];
		mockState.disconnectRequestTypes = [];
		mockState.prepareManifest = { formatVersion: 1, createdAt: "2026-07-07T00:00:00.000Z", sessions: [] };
		mockState.preparedManifestPath = getDaemonUpdateRestartManifestPath(mockState.socketPath, agentDir);
		mockState.prepareResponse = undefined;
		mockState.helloWaitFailures = 0;
		mockState.promptFailures = 0;
		mockState.probeSocketPaths = [];
		mockState.requestThrowTypes = [];
		mockState.requestPayloads = [];
		mockState.stagedNextTurnCapability = false;
		mockState.restoreActionFailures = 0;
		mockState.restoreNextTurnFailures = 0;
		mockState.resumeQueueFailures = 0;
		mockState.spawnExitCodes = [];
		mockState.shutdownResult = true;
		mockState.shutdownAdmissionHeld = false;
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(agentDir, "daemon-update-restarts"), { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(packageDir, { recursive: true });

		originalAgentDir = process.env[ENV_AGENT_DIR];
		originalPiPackageDir = process.env.PI_PACKAGE_DIR;
		originalCwd = process.cwd();
		originalExecPath = process.execPath;
		originalExitCode = process.exitCode;
		process.exitCode = undefined;
		process.env[ENV_AGENT_DIR] = agentDir;
		process.env.PI_PACKAGE_DIR = packageDir;
		process.chdir(projectDir);
		Object.defineProperty(process, "execPath", {
			value: join(packageDir, "dist", "cli.js"),
			configurable: true,
		});
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ npmCommand: ["npm"] }, null, 2));
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ version: "999.0.0" })),
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		process.chdir(originalCwd);
		process.exitCode = originalExitCode;
		if (originalAgentDir === undefined) {
			delete process.env[ENV_AGENT_DIR];
		} else {
			process.env[ENV_AGENT_DIR] = originalAgentDir;
		}
		if (originalPiPackageDir === undefined) {
			delete process.env.PI_PACKAGE_DIR;
		} else {
			process.env.PI_PACKAGE_DIR = originalPiPackageDir;
		}
		delete process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV];
		Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("scopes prepared restart manifests to the exact daemon socket", () => {
		const otherSocketPath = join(tempDir, "other-daemon.sock");

		expect(getDaemonUpdateRestartManifestPath(mockState.socketPath, agentDir)).not.toBe(
			getDaemonUpdateRestartManifestPath(otherSocketPath, agentDir),
		);
	});

	it.each([
		["unreadable", "{"],
		["unknown-format", JSON.stringify({ formatVersion: 0, createdAt: "stale", sessions: [] })],
	])("#178 archives a %s manifest and continues preparation", async (_name, contents) => {
		writeFileSync(mockState.preparedManifestPath, contents);
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			socketPath: mockState.socketPath,
			statusPath: join(agentDir, "retry.json"),
		});
		expect(status.phase).toBe("complete");
		expectArchive(contents, status);
		expect(mockState.calls).toContain("daemon-request:prepare_update_restart");
	});

	function expectArchive(contents: string, status: DaemonUpdateRestartStatus): void {
		const dir = dirname(mockState.preparedManifestPath);
		const prefix = `${basename(mockState.preparedManifestPath)}.`;
		const names = readdirSync(dir).filter((name) => name.startsWith(prefix));
		expect(names).toHaveLength(1);
		expect(names[0]).toMatch(/\d{4}-\d{2}-\d{2}/);
		const archive = join(dir, names[0]!);
		expect(readFileSync(archive, "utf8")).toBe(contents);
		expect(status.warnings).toEqual(expect.arrayContaining([expect.stringContaining(archive)]));
		expect(existsSync(mockState.preparedManifestPath)).toBe(false);
	}

	it("uses the interactive no-change sentinel only when self-update is unchanged", async () => {
		process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] = "1";
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ version: "0.2.6" })),
		);

		await expect(handlePackageCommand(["update", "--self"])).resolves.toBe(true);

		expect(process.exitCode).toBe(SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE);
		expect(mockState.calls.some((call) => call.startsWith("spawn:npm "))).toBe(false);
	});

	it.each(["bad checksum", "duplicate platform"])(
		"keeps an up-to-date npm install and daemon untouched with %s metadata",
		async (invalidKind) => {
			process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] = "1";
			const artifact = {
				platform: "linux-x64",
				file: `prime-agent-${VERSION}-linux-x64.tar.gz`,
				sha256: "a".repeat(64),
			};
			vi.stubGlobal(
				"fetch",
				vi.fn(async () =>
					Response.json({
						version: VERSION,
						package: PACKAGE_NAME,
						tarball: `https://releases.example/releases/v${VERSION}/prime-agent-${VERSION}.tgz`,
						binaries:
							invalidKind === "bad checksum" ? [{ ...artifact, sha256: "invalid" }] : [artifact, artifact],
					}),
				),
			);

			await expect(handlePackageCommand(["update", "--self"])).resolves.toBe(true);

			expect(process.exitCode).toBe(SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE);
			expect(mockState.calls).toEqual([]);
		},
	);

	it.each(["bad checksum", "duplicate platform"])(
		"keeps the selected npm release URL when a newer release has %s metadata",
		async (invalidKind) => {
			mockState.daemonProbe = { reachable: false };
			const tarball = "https://releases.example/releases/v999.0.0/prime-agent-999.0.0.tgz";
			const artifact = {
				platform: "linux-x64",
				file: "prime-agent-999.0.0-linux-x64.tar.gz",
				sha256: "a".repeat(64),
			};
			vi.stubGlobal(
				"fetch",
				vi.fn(async () =>
					Response.json({
						version: "999.0.0",
						package: PACKAGE_NAME,
						tarball,
						binaries:
							invalidKind === "bad checksum" ? [{ ...artifact, sha256: "invalid" }] : [artifact, artifact],
					}),
				),
			);

			await expect(handlePackageCommand(["update", "--self"])).resolves.toBe(true);

			expect(mockState.calls.filter((call) => call.startsWith("spawn:"))).toEqual([
				`spawn:npm install -g ${tarball}`,
			]);
		},
	);

	it("does not use the no-change sentinel when interactive self-update is cancelled", async () => {
		process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] = "1";
		mockState.daemonProbe = {
			reachable: true,
			activeSessions: [
				{
					id: "busy",
					activeSessionId: "busy",
					isStreaming: true,
					isCompacting: false,
					sessionActions: { queuedCount: 0, steering: [], followUps: [] },
				},
			],
		};
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(handlePackageCommand(["update", "--self"])).resolves.toBe(true);

			expect(process.exitCode).toBe(1);
			expect(mockState.calls.some((call) => call.startsWith("spawn:npm "))).toBe(false);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it.each([
		{ choice: "accept", asked: 1, updated: true },
		{ choice: "decline", asked: 1, updated: false },
		{ choice: "non-tty", asked: 0, updated: false },
		{ choice: "force", asked: 0, updated: true },
	])("asks before the update when a run that is not listed yet may be working (#687): $choice", async (row) => {
		let checkUnlistedWork: boolean | undefined;
		vi.mocked(probeRunningDaemonSessions).mockImplementationOnce(async (_socketPath, options) => {
			checkUnlistedWork = options?.checkUnlistedWork;
			return checkUnlistedWork ? { reachable: true } : { reachable: true, activeSessions: [] };
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: row.choice !== "non-tty" });
		const question = vi.fn((_prompt: string, answer: (value: string) => void) => {
			mockState.calls.push("question");
			answer(row.choice === "accept" ? "y" : "n");
		});
		const prompt = vi
			.spyOn(readline, "createInterface")
			.mockReturnValue({ question, close: vi.fn() } as unknown as readline.Interface);
		try {
			const force = row.choice === "force" ? ["--force"] : [];
			await expect(handlePackageCommand(["update", "--self", ...force])).resolves.toBe(true);
			const steps = mockState.calls.filter((call) => call === "question" || call.startsWith("spawn:npm "));
			expect(steps).toEqual([
				...Array(row.asked).fill("question"),
				...(row.updated ? [expect.stringContaining("spawn:npm ")] : []),
			]);
			expect(process.exitCode).toBe(row.updated ? undefined : 1);
			const shown = [...question.mock.calls, ...error.mock.calls].map(([text]) => String(text));
			expect(shown.some((text) => text.includes("Agents may be running."))).toBe(row.choice !== "force");
			expect(checkUnlistedWork).toBe(row.choice !== "force");
		} finally {
			prompt.mockRestore();
			error.mockRestore();
			log.mockRestore();
			if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
			else Reflect.deleteProperty(process.stdin, "isTTY");
		}
	});

	it("does not prepare or stop the daemon when the package update fails", async () => {
		mockState.spawnExitCodes = [23];
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(handlePackageCommand(["update", "--self"])).resolves.toBe(true);

			expect(process.exitCode).toBe(1);
			expect(mockState.calls).toContain("probe-daemon");
			expect(mockState.calls.some((call) => call === "daemon-request:prepare_update_restart")).toBe(false);
			expect(mockState.calls.some((call) => call === "shutdown-daemon")).toBe(false);
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});

	// test-policy: allow conditional-or-disabled-test -- Unix directory modes do not apply to Windows named pipes.
	it.skipIf(process.platform === "win32").each(["force", "decline", "accept", "non-tty"] as const)(
		"#175 update with unsafe shared directory: %s",
		async (choice) => {
			vi.stubEnv("TMPDIR", join(tempDir, "é".repeat(60)));
			const dir = defaultDaemonSocketDir();
			const socketPath = join(dir, "daemon.sock");
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
			Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: choice !== "non-tty" });
			const originalProbe = vi.mocked(probeRunningDaemonSessions).getMockImplementation()!;
			const originalCoordinator = vi.mocked(launchDaemonUpdateRestartCoordinator).getMockImplementation()!;
			const probe = vi.mocked(probeRunningDaemonSessions).mockImplementationOnce(async () => {
				ensureSharedDefaultDaemonSocketDir(socketPath);
				return { reachable: false };
			});
			const coordinator = vi.mocked(launchDaemonUpdateRestartCoordinator).mockImplementationOnce(async () => {
				ensureSharedDefaultDaemonSocketDir(socketPath);
				throw new Error("expected directory refusal");
			});
			const question = vi.fn((_prompt: string, answer: (value: string) => void) =>
				answer(choice === "accept" ? "y" : "n"),
			);
			const prompt = vi
				.spyOn(readline, "createInterface")
				.mockReturnValue({ question, close: vi.fn() } as unknown as readline.Interface);
			try {
				mkdirSync(dir, { mode: 0o700 });
				chmodSync(dir, 0o755);
				await expect(
					handlePackageCommand([
						"update",
						"--self",
						"--daemon-socket",
						socketPath,
						...(choice === "force" ? ["--force"] : []),
					]),
				).resolves.toBe(true);
				expect(error.mock.calls[0]?.[0]).toEqual(expect.stringContaining("0700 permissions"));
				expect(error.mock.calls[0]?.[0]).not.toContain("updated, but");
				expect(error.mock.calls[0]?.[0]).toContain(dir);
				const cancelled = choice === "decline" || choice === "non-tty";
				expect(question).toHaveBeenCalledTimes(choice === "force" || choice === "non-tty" ? 0 : 1);
				if (choice === "decline" || choice === "accept") {
					expect(error.mock.invocationCallOrder[0]).toBeLessThan(question.mock.invocationCallOrder[0]!);
				}
				expect(mockState.calls.some((call) => call.startsWith("spawn:npm "))).toBe(!cancelled);
				expect(process.exitCode).toBe(cancelled ? 1 : undefined);
				if (!cancelled)
					expect(error).toHaveBeenCalledWith(
						expect.stringContaining("updated, but could not coordinate the daemon restart"),
					);
			} finally {
				probe.mockReset().mockImplementation(originalProbe);
				coordinator.mockReset().mockImplementation(originalCoordinator);
				prompt.mockRestore();
				error.mockRestore();
				log.mockRestore();
				if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
				else Reflect.deleteProperty(process.stdin, "isTTY");
				vi.unstubAllEnvs();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it("defers the exact custom-socket restart to the interactive parent", async () => {
		process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] = "1";
		const customSocketPath = join(tempDir, "custom", "daemon.sock");

		await expect(handlePackageCommand(["update", "--self", "--daemon-socket", customSocketPath])).resolves.toBe(true);

		expect(mockState.probeSocketPaths).toEqual([customSocketPath]);
		expect(mockState.calls.some((call) => call.startsWith("spawn:npm "))).toBe(true);
		expect(mockState.calls.some((call) => call.startsWith("launch-coordinator:"))).toBe(false);
	});

	// test-policy: allow conditional-or-disabled-test -- Unix shared directory ownership and modes do not apply on Windows.
	it.skipIf(process.platform === "win32").each(["loose", "foreign-owned", "private"])(
		"#175 update coordinator handles a %s shared directory with an unrelated socket",
		async (kind) => {
			vi.stubEnv("TMPDIR", join(tempDir, "é".repeat(60)));
			const dir = defaultDaemonSocketDir();
			mkdirSync(dir, { mode: 0o700 });
			try {
				if (kind === "loose") chmodSync(dir, 0o777);
				if (kind === "foreign-owned") {
					const original = await vi.importActual<typeof fs>("node:fs");
					const foreign = original.lstatSync(dir);
					foreign.uid += 1;
					vi.spyOn(fs, "lstatSync").mockImplementation((path) =>
						path === dir ? foreign : original.lstatSync(path, { throwIfNoEntry: false }),
					);
				}
				const pending = acquireDaemonUpdateRestartCoordinator({
					requestId: "shared-dir",
					socketPath: mockState.socketPath,
					statusPath: join(agentDir, "status.json"),
				});
				if (kind === "private") {
					const lease = await pending;
					const registry = join(dir, "update-restart-coordinators");
					try {
						const records = readdirSync(registry);
						expect(records).toHaveLength(1);
						chmodSync(dir, 0o755);
						await expect(lease.release()).rejects.toThrow(/0700 permissions/);
						expect(readdirSync(registry)).toEqual(records);
					} finally {
						chmodSync(dir, 0o700);
						await lease.release();
					}
					expect(readdirSync(registry)).toEqual([]);
				} else {
					await expect(pending).rejects.toThrow(kind === "loose" ? /0700 permissions/ : /not owned/);
					expect(readdirSync(dir)).toEqual([]);
				}
			} finally {
				vi.mocked(fs.lstatSync).mockReset();
				vi.unstubAllEnvs();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it("serializes coordinators per exact socket", async () => {
		const registryDir = join(tempDir, "restart-registry");
		const first = await acquireDaemonUpdateRestartCoordinator({
			requestId: "first",
			socketPath: mockState.socketPath,
			statusPath: join(agentDir, "first.json"),
			registryDir,
		});
		try {
			await expect(
				acquireDaemonUpdateRestartCoordinator({
					requestId: "second",
					socketPath: mockState.socketPath,
					statusPath: join(agentDir, "second.json"),
					registryDir,
				}),
			).rejects.toThrow("already running");
		} finally {
			await first.release();
		}
	});

	it("waits for the active coordinator before a concurrent loser completes", async () => {
		const activeStatusPath = join(agentDir, "active-status.json");
		const activeStatus = new DaemonUpdateRestartStatusWriter(
			activeStatusPath,
			"active-request",
			mockState.socketPath,
		);
		activeStatus.update({ phase: "preparing" });
		const activeLease = await acquireDaemonUpdateRestartCoordinator({
			requestId: "active-request",
			socketPath: mockState.socketPath,
			statusPath: activeStatusPath,
		});
		let settled = false;
		try {
			const loser = runDaemonUpdateRestartCoordinator({
				socketPath: mockState.socketPath,
				agentDir,
				statusPath: join(agentDir, "loser-status.json"),
			}).finally(() => {
				settled = true;
			});

			await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
			expect(settled).toBe(false);
			activeStatus.update({
				phase: "complete",
				counts: { total: 1, restored: 1, resumed: 0, failed: 0 },
				message: "active coordinator completed",
			});

			await expect(loser).resolves.toMatchObject({
				phase: "complete",
				counts: { total: 1, restored: 1, resumed: 0, failed: 0 },
				message: "active coordinator completed",
			});
			expect(mockState.calls).not.toContain("probe-daemon");
		} finally {
			await activeLease.release();
		}
	});

	it("pi-hpdal a guarded restart does not join the active coordinator", async () => {
		const statusPath = join(agentDir, "active-guard-status.json");
		const writer = new DaemonUpdateRestartStatusWriter(statusPath, "active-guard", mockState.socketPath);
		writer.update({ phase: "complete", message: "completed without this policy" });
		const activeLease = await acquireDaemonUpdateRestartCoordinator({
			requestId: "active-guard",
			socketPath: mockState.socketPath,
			statusPath,
		});
		try {
			const result = await runDaemonUpdateRestartCoordinator({
				socketPath: mockState.socketPath,
				agentDir,
				statusPath: join(agentDir, "guarded-status.json"),
				restartPolicy: { horizonMinutes: 15, confirmed: [] },
			});
			expect(result).toMatchObject({ phase: "failed", message: expect.stringContaining("already running") });
			expect(mockState.calls).not.toContain("probe-daemon");
		} finally {
			await activeLease.release();
		}
	});

	it("returns a terminal status written immediately before coordinator exit", async () => {
		const statusPath = join(agentDir, "exit-race-status.json");
		const statusWriter = new DaemonUpdateRestartStatusWriter(statusPath, "exit-race", mockState.socketPath);
		statusWriter.update({ phase: "preparing" });
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
			statusWriter.update({ phase: "complete" });
			const error = new Error("process exited") as NodeJS.ErrnoException;
			error.code = "ESRCH";
			throw error;
		});

		try {
			await expect(
				waitForActiveDaemonUpdateRestartCoordinator({
					version: 1,
					token: "exit-race-token",
					requestId: "exit-race",
					pid: 999_999,
					socketPath: mockState.socketPath,
					statusPath,
					createdAt: new Date().toISOString(),
				}),
			).resolves.toMatchObject({ phase: "complete" });
		} finally {
			killSpy.mockRestore();
		}
	});

	it.each(["reachable", "unreachable"] as const)(
		"pi-hpdal does not restore a pending manifest under a policy when the daemon is %s",
		async (condition) => {
			useFixedOwnerHello();
			if (condition === "unreachable") mockState.daemonProbe = { reachable: false };
			else mockState.listResponse = { success: true, data: { sessions: [] } };
			const checkpoint = JSON.stringify(createAcceptedRecoveryManifest());
			writeFileSync(mockState.preparedManifestPath, checkpoint);
			const result = await runDaemonUpdateRestartCoordinator({
				socketPath: mockState.socketPath,
				agentDir,
				statusPath: join(agentDir, "guarded-status.json"),
				restartPolicy: { horizonMinutes: 15, confirmed: [] },
			});
			expect(result).toMatchObject({
				phase: "failed",
				message: expect.stringContaining(
					condition === "unreachable" ? "became unreachable" : "previous restart is pending",
				),
			});
			expect(mockState.calls).not.toContain("daemon-request:prepare_update_restart");
			expect(mockState.calls).not.toContain("daemon-request:create");
			expect(mockState.calls).not.toContain("persist-daemon-startup-fence");
			expect(readFileSync(mockState.preparedManifestPath, "utf8")).toBe(checkpoint);
		},
	);

	it("pi-hpdal does not use a fresh manifest fallback on a structured restart refusal", async () => {
		useFixedOwnerHello();
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		mockState.prepareResponse = {
			success: false,
			error: "unconfirmed new dialog",
			errorInfo: { code: "restart_policy_refused" },
		};
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "status.json"),
			socketPath: mockState.socketPath,
			restartPolicy: { horizonMinutes: 15, confirmed: [] },
		});
		expect(status).toMatchObject({ phase: "failed", message: expect.stringContaining("unconfirmed new dialog") });
		expect(mockState.calls).toContain("guarded-prepare");
		expect(mockState.calls).not.toContain("persist-daemon-startup-fence");
		expect(mockState.calls).not.toContain("daemon-request:shutdown");
		expect(mockState.calls).not.toContain("shutdown-daemon");
	});

	it("publishes the queued total before restoring without a reachable predecessor (pi-g958s.6)", async () => {
		useFixedOwnerHello();
		mockState.daemonProbe = { reachable: false };
		writeFileSync(mockState.preparedManifestPath, JSON.stringify(createAcceptedRecoveryManifest()));
		const statusPath = join(agentDir, "status.json");
		let restoring: DaemonUpdateRestartStatus | undefined;
		const update = DaemonUpdateRestartStatusWriter.prototype.update;
		const writer = vi.spyOn(DaemonUpdateRestartStatusWriter.prototype, "update").mockImplementation(function (
			this: DaemonUpdateRestartStatusWriter,
			next,
		) {
			update.call(this, next);
			if (next.phase === "restoring") restoring = readDaemonUpdateRestartStatus(statusPath);
		});
		try {
			await runDaemonUpdateRestartCoordinator({ agentDir, statusPath, socketPath: mockState.socketPath });
			expect(restoring?.counts).toEqual({ total: 1, restored: 0, resumed: 0, failed: 0 });
		} finally {
			writer.mockRestore();
		}
	});

	it("rejects a successor that answers for another socket", async () => {
		mockState.successorSocketPath = join(tempDir, "wrong-daemon.sock");

		await performUpdateAndRunCoordinator();

		expect(mockState.lastCoordinatorStatus).toMatchObject({
			phase: "failed",
			message: expect.stringContaining("does not match"),
		});
		expect(mockState.requestPayloads.some((request) => request.type === "create")).toBe(false);
	});

	it("accepts a fixed replacement owner when process start ids are unavailable", async () => {
		mockState.hello = {
			protocol: { version: 2 },
			supervisorGeneration: "predecessor-generation",
			supervisorOwnerToken: "predecessor-owner-token",
			supervisorPid: 1001,
			supervisorSocketPath: mockState.socketPath,
		};
		mockState.successorProcessStartId = undefined;

		await performUpdateAndRunCoordinator();

		expect(mockState.lastCoordinatorStatus).toMatchObject({
			phase: "complete",
			successor: {
				pid: 1002,
				supervisorGeneration: "replacement-generation",
				supervisorOwnerToken: "replacement-owner-token",
			},
		});
	});

	it("clears the prepared manifest after fallback restoration when shutdown fails", async () => {
		mockState.shutdownResult = false;
		mockState.prepareManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "old-active",
					sessionId: "session-id",
					sessionFile: join(tempDir, "session.jsonl"),
					cwd: tempDir,
					config: {},
					queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
					shouldResume: false,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
			],
		};

		await performUpdateAndRunCoordinator();

		expect(mockState.lastCoordinatorStatus).toMatchObject({
			phase: "failed",
			counts: { total: 1, restored: 1, resumed: 0, failed: 0 },
		});
		expect(existsSync(mockState.preparedManifestPath)).toBe(false);
	});

	it("#178 retains the manifest when fallback restoration fails and never claims a restart on retry", async () => {
		useFixedOwnerHello();
		mockState.helloOverrides.set(1, "owner-token");
		mockState.shutdownResult = false;
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		mockState.resumeQueueFailures = 1;
		await performUpdateAndRunCoordinator();
		expect(mockState.lastCoordinatorStatus).toMatchObject({
			phase: "failed",
			counts: { total: 1, restored: 0, failed: 1 },
			failures: [
				{
					sessionFile: mockState.prepareManifest.sessions[0]!.sessionFile,
					message: expect.stringContaining("resume_queue"),
				},
			],
		});
		expect(existsSync(mockState.preparedManifestPath)).toBe(true);
		expect(mockState.lastCoordinatorStatus?.warnings).toContain(
			`Recovery manifest retained at ${mockState.preparedManifestPath}`,
		);
		mockState.helloOverrides.set(mockState.helloCount, "owner-token");
		mockState.helloOverrides.set(mockState.helloCount + 1, "owner-token");
		mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "restored-active" }] } };
		mockState.requestPayloads = [];
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			socketPath: mockState.socketPath,
			statusPath: join(agentDir, "retry.json"),
		});
		expect(status.phase).toBe("failed");
		expect(status.message).toContain("previous version");
		expect(status.successor).toBeUndefined();
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["list", "resume_queue"]);
		expect(existsSync(mockState.preparedManifestPath)).toBe(false);
	});

	it("starts a successor when shutdown identity confirmation times out after the socket is gone", async () => {
		mockState.shutdownResult = false;
		mockState.daemonProbeAfterShutdown = { reachable: false };
		mockState.prepareManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "old-active",
					sessionId: "session-id",
					sessionFile: join(tempDir, "session.jsonl"),
					cwd: tempDir,
					config: {},
					queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
					shouldResume: false,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
			],
		};

		await performUpdateAndRunCoordinator();

		expect(mockState.lastCoordinatorStatus).toMatchObject({
			phase: "complete",
			counts: { total: 1, restored: 1, resumed: 0, failed: 0 },
		});
		expect(mockState.calls).toContain("ensure-daemon");
		expect(existsSync(mockState.preparedManifestPath)).toBe(false);
	});

	it("continues queued-work restoration when the update notice request rejects", async () => {
		mockState.noticeError = "socket closed";
		mockState.prepareManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "old-active",
					sessionId: "session-id",
					sessionFile: join(tempDir, "session.jsonl"),
					cwd: tempDir,
					config: {},
					queue: {
						actions: { formatVersion: 1, actions: [] },
						nextTurn: [
							{
								role: "custom",
								customType: "queued-context",
								content: "preserve me",
								display: false,
								timestamp: 1,
							},
						],
					},
					shouldResume: false,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
			],
		};
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await performUpdateAndRunCoordinator("old-active");

			expect(mockState.lastCoordinatorStatus).toMatchObject({
				phase: "complete",
				counts: { total: 1, restored: 1, resumed: 0, failed: 0 },
			});
			expect(mockState.requestPayloads.map((request) => request.type)).toContain("restore_next_turn");
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("TM-20 restarts after update from the saved daemon folder", async () => {
		useFixedOwnerHello();
		const saved = vi
			.spyOn(supervisor, "readPersistedDaemonFolders")
			.mockImplementation(() =>
				mockState.calls.includes("shutdown-daemon") ? undefined : { cwd: tempDir, agentDir: tempDir },
			);
		const sessionDir = process.env.PRIME_AGENT_SESSION_DIR;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(performUpdateAndRunCoordinator()).resolves.toBeUndefined();

			expect(process.exitCode).toBeUndefined();
			const spawnIndex = mockState.calls.findIndex((call) => call.startsWith("spawn:npm "));
			const launchIndex = mockState.calls.indexOf(`launch-coordinator:${mockState.socketPath}`);
			const fenceIndex = mockState.calls.indexOf("persist-daemon-startup-fence");
			const prepareIndex = mockState.calls.indexOf("daemon-request:prepare_update_restart");
			const admissionIndex = mockState.calls.indexOf("acquire-daemon-shutdown-admission");
			const shutdownIndex = mockState.calls.indexOf("shutdown-daemon");
			const startupFenceIndex = mockState.calls.indexOf("wait-daemon-startup-fence");
			const releaseAdmissionIndex = mockState.calls.indexOf("release-daemon-shutdown-admission");
			const ensureIndex = mockState.calls.indexOf("ensure-daemon");
			expect(spawnIndex).toBeGreaterThanOrEqual(0);
			expect(launchIndex).toBeGreaterThan(spawnIndex);
			expect(vi.mocked(launchDaemonUpdateRestartCoordinator).mock.lastCall?.[0]).not.toHaveProperty("statusPath");
			expect(admissionIndex).toBeGreaterThan(launchIndex);
			expect(prepareIndex).toBeGreaterThan(admissionIndex);
			expect(fenceIndex).toBeGreaterThan(prepareIndex);
			expect(shutdownIndex).toBeGreaterThan(fenceIndex);
			expect(startupFenceIndex).toBeGreaterThan(shutdownIndex);
			expect(releaseAdmissionIndex).toBeGreaterThan(startupFenceIndex);
			expect(ensureIndex).toBeGreaterThan(releaseAdmissionIndex);
			expect(ensureIndex).toBeGreaterThan(shutdownIndex);
			expect(ensureInteractiveDaemonRunning).toHaveBeenLastCalledWith(mockState.socketPath, {
				spawnCwd: tempDir,
				exitWhenIdle: false,
			});
			expect(process.env.PRIME_AGENT_SESSION_DIR).toBe(sessionDir);
			expect(statSync(join(agentDir, "update-restarts", "test-status.json")).mode & 0o777).toBe(0o600);
		} finally {
			saved.mockRestore();
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});

	it("does not persist a predecessor fence when restart preparation fails", async () => {
		useFixedOwnerHello();

		for (const prepareResponse of [
			{ success: false, error: "prepare failed" } as const,
			{
				success: true,
				data: { formatVersion: 1, createdAt: "2026-07-07T00:00:00.000Z", sessions: "invalid" },
			} as const,
		]) {
			mockState.calls = [];
			mockState.prepareResponse = prepareResponse;
			await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir)).rejects.toThrow();
			expect(mockState.calls).toContain("daemon-request:prepare_update_restart");
			expect(mockState.calls).not.toContain("persist-daemon-startup-fence");
		}
	});

	it("persists a fixed predecessor fence when the hello arrives after the initial probe", async () => {
		useFixedOwnerHello();
		mockState.helloWaitFailures = 1;

		await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir)).resolves.toEqual(
			mockState.prepareManifest,
		);

		const prepareIndex = mockState.calls.indexOf("daemon-request:prepare_update_restart");
		const fenceIndex = mockState.calls.indexOf("persist-daemon-startup-fence");
		expect(prepareIndex).toBeGreaterThanOrEqual(0);
		expect(fenceIndex).toBeGreaterThan(prepareIndex);
	});

	it("recovers and clears a legacy manifest when the predecessor disconnects after persisting it", async () => {
		useFixedOwnerHello();
		const legacyManifestPath = getLegacyDaemonUpdateRestartManifestPath(agentDir);
		mockState.preparedManifestPath = legacyManifestPath;
		mockState.disconnectAfterPersistRequestTypes = ["prepare_update_restart"];
		mockState.prepareManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "old-active",
					sessionId: "session-id",
					sessionFile: join(tempDir, "session.jsonl"),
					cwd: tempDir,
					config: { apiKey: "legacy-secret" },
					queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
					shouldResume: false,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
			],
		};

		await performUpdateAndRunCoordinator();

		expect(mockState.lastCoordinatorStatus).toMatchObject({
			phase: "complete",
			counts: { total: 1, restored: 1, resumed: 0, failed: 0 },
		});
		expect(mockState.calls).toContain("persist-daemon-startup-fence");
		expect(existsSync(legacyManifestPath)).toBe(false);
		expect(existsSync(getDaemonUpdateRestartManifestPath(mockState.socketPath, agentDir))).toBe(false);
	});

	// test-policy: allow conditional-or-disabled-test -- Unix socket directory modes do not apply to Windows.
	it.skipIf(process.platform === "win32")(
		"#175 update preparation does not fall back to a pending manifest on directory refusal",
		async () => {
			vi.stubEnv("TMPDIR", join(tempDir, "é".repeat(60)));
			const dir = defaultDaemonSocketDir();
			const socketPath = join(dir, "daemon.sock");
			try {
				mkdirSync(dir, { mode: 0o700 });
				chmodSync(dir, 0o755);
				const manifestPath = getDaemonUpdateRestartManifestPath(socketPath, agentDir);
				const contents = JSON.stringify(createAcceptedRecoveryManifest());
				writeFileSync(manifestPath, contents);
				const connect = vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async () => {
					ensureSharedDefaultDaemonSocketDir(socketPath);
				});
				try {
					await expect(prepareDaemonUpdateRestart(socketPath, agentDir)).rejects.toThrow(/0700 permissions/);
					expect(readFileSync(manifestPath, "utf8")).toBe(contents);
				} finally {
					connect.mockRestore();
				}
			} finally {
				vi.unstubAllEnvs();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it("fences a pending prepared restart only after verifying the live daemon is empty", async () => {
		useFixedOwnerHello();
		const pendingManifest: MockUpdateRestartManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "pending-active",
					sessionId: "pending-session",
					sessionFile: join(projectDir, "pending.jsonl"),
					cwd: projectDir,
					config: { cwd: projectDir, agentDir },
					queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
					shouldResume: false,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
			],
		};
		writeFileSync(
			getDaemonUpdateRestartManifestPath(mockState.socketPath, agentDir),
			JSON.stringify(pendingManifest),
		);
		mockState.requestThrowTypes = ["list"];

		await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir)).rejects.toThrow("list failed");
		expect(mockState.calls).not.toContain("persist-daemon-startup-fence");

		mockState.calls = [];
		mockState.requestThrowTypes = [];
		mockState.listResponse = { success: true, data: { sessions: [] } };
		await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir)).resolves.toEqual(pendingManifest);
		const listIndex = mockState.calls.indexOf("daemon-request:list");
		const fenceIndex = mockState.calls.indexOf("persist-daemon-startup-fence");
		expect(listIndex).toBeGreaterThanOrEqual(0);
		expect(fenceIndex).toBeGreaterThan(listIndex);
		expect(mockState.calls).not.toContain("daemon-request:prepare_update_restart");

		mockState.calls = [];
		mockState.listResponse = {
			success: true,
			data: {
				sessions: [
					{
						id: "live-active",
						isStreaming: false,
						isCompacting: false,
						sessionActions: { queuedCount: 0, steering: [], followUps: [] },
					},
				],
			},
		};
		mockState.disconnectRequestTypes = ["prepare_update_restart"];
		writeFileSync(
			getDaemonUpdateRestartManifestPath(mockState.socketPath, agentDir),
			JSON.stringify(pendingManifest),
		);

		await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir)).rejects.toThrow("active sessions");
		expect(JSON.parse(readFileSync(mockState.preparedManifestPath, "utf8"))).toEqual(pendingManifest);
		expect(mockState.calls).not.toContain("daemon-request:prepare_update_restart");
	});

	it("#178 retains a pending manifest when list returns an error", async () => {
		const checkpoint = JSON.stringify(createAcceptedRecoveryManifest());
		writeFileSync(mockState.preparedManifestPath, checkpoint);
		mockState.listResponse = { success: false, error: "list rejected" };
		await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir)).rejects.toThrow("list rejected");
		expect(readFileSync(mockState.preparedManifestPath, "utf8")).toBe(checkpoint);
		expect(mockState.calls).not.toContain("daemon-request:prepare_update_restart");
	});

	it("#178 fallback connect failure names retained recovery instead of advising shutdown", async () => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		mockState.shutdownResult = false;
		mockState.connectFailureAt = 2;
		await performUpdateAndRunCoordinator();
		const status = mockState.lastCoordinatorStatus!;
		expect(status).toMatchObject({
			phase: "failed",
			recoveryDisposition: "retryable",
			counts: { total: 1, failed: 1 },
		});
		expect(status.warnings).toContain(`Recovery manifest retained at ${mockState.preparedManifestPath}`);
		expect(existsSync(mockState.preparedManifestPath)).toBe(true);
	});

	it.each(["force", "policy", "list error"] as const)(
		"#178 prepared-only active-session conflict: %s",
		async (mode) => {
			const checkpoint = JSON.stringify(createAcceptedRecoveryManifest());
			writeFileSync(mockState.preparedManifestPath, checkpoint);
			mockState.listResponse =
				mode === "list error"
					? { success: false, error: "list failed" }
					: { success: true, data: { sessions: [{ activeSessionId: "new-active" }] } };
			const status = await runDaemonUpdateRestartCoordinator({
				agentDir,
				statusPath: join(agentDir, "retry.json"),
				socketPath: mockState.socketPath,
				...(mode === "policy" ? { restartPolicy: { horizonMinutes: 15, confirmed: [] } } : {}),
			});
			if (mode === "force") {
				expect(status.phase).toBe("complete");
				expectArchive(checkpoint, status);
				expect(mockState.calls).toContain("daemon-request:prepare_update_restart");
			} else {
				expect(status.phase).toBe("failed");
				expect(readFileSync(mockState.preparedManifestPath, "utf8")).toBe(checkpoint);
				expect(mockState.calls).not.toContain("shutdown-daemon");
			}
		},
	);

	it.each(["older", "list error", "policy"] as const)(
		"#178 recorded successor reflects the live version: %s",
		async (mode) => {
			mockState.prepareManifest = createAcceptedRecoveryManifest();
			mockState.resumeQueueFailures = 1;
			await performUpdateAndRunCoordinator();
			mockState.appVersionOverride = mode === "older" ? "0.9.7" : undefined;
			mockState.listResponse =
				mode === "list error"
					? { success: false, error: "list failed" }
					: { success: true, data: { sessions: [{ activeSessionId: "restored-active" }] } };
			mockState.requestPayloads = [];
			const status = await runDaemonUpdateRestartCoordinator({
				agentDir,
				statusPath: join(agentDir, "retry.json"),
				socketPath: mockState.socketPath,
				...(mode === "policy" ? { restartPolicy: { horizonMinutes: 15, confirmed: [] } } : {}),
			});
			expect(status.phase).toBe("failed");
			if (mode === "older") {
				expect(status.successor).toBeUndefined();
				expect(status.message).toContain("restart still needed");
				expect(status.counts.restored).toBe(1);
				expect(existsSync(mockState.preparedManifestPath)).toBe(false);
			} else {
				expect(status.successor?.supervisorOwnerToken).toBe("replacement-owner-token");
			}
		},
	);

	it.each(["successor", "predecessor"] as const)(
		"#178 older %s never replays a lost worker response",
		async (target) => {
			mockState.prepareManifest = createAcceptedRecoveryManifest();
			if (target === "successor") {
				mockState.createFailures = 1;
				await performUpdateAndRunCoordinator();
				mockState.listResponse = { success: true, data: { sessions: [] } };
			} else {
				useFixedOwnerHello();
				mockState.helloOverrides.set(1, "owner-token");
				mockState.shutdownResult = false;
			}
			mockState.appVersionOverride = "0.9.7";
			mockState.uncertainStep = "restore_actions";
			const options = { agentDir, statusPath: join(agentDir, "retry.json"), socketPath: mockState.socketPath };
			const failure = await runDaemonUpdateRestartCoordinator(options);
			const checkpoint = readFileSync(mockState.preparedManifestPath, "utf8");
			expect(JSON.parse(checkpoint).recovery.entries[0].inFlight).toBe("restore_actions");
			expect(failure.recoveryDisposition).toBe("unknown");
			mockState.appVersionOverride = mockState.uncertainStep = undefined;
			mockState.shutdownResult = true;
			if (target === "predecessor") mockState.helloOverrides.set(mockState.helloCount, "owner-token");
			mockState.newSuccessorAt = mockState.helloCount + 1;
			mockState.prepareManifest = { ...mockState.prepareManifest, sessions: [] };
			mockState.requestPayloads = [];
			const status = await runDaemonUpdateRestartCoordinator(options);
			expect(status.phase).toBe("complete");
			expectArchive(checkpoint, status);
			expect(status.warnings?.join("\n")).toContain("unknown outcome");
			expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["prepare_update_restart"]);
		},
	);

	it.each(["no earlier archive", "earlier archive"] as const)(
		"#178 successor validation failure reports the new retained manifest: %s",
		async (prior) => {
			if (prior === "earlier archive") writeFileSync(mockState.preparedManifestPath, "{");
			mockState.prepareManifest = createAcceptedRecoveryManifest();
			mockState.successorSocketPath = join(tempDir, "wrong-daemon.sock");
			await performUpdateAndRunCoordinator();
			const status = mockState.lastCoordinatorStatus!;
			expect(status).toMatchObject({
				phase: "failed",
				recoveryDisposition: "retryable",
				counts: { total: 1, restored: 0, resumed: 0, failed: 1 },
				failures: [
					{ sessionFile: mockState.prepareManifest.sessions[0]!.sessionFile, message: "Recovery not attempted" },
				],
			});
			expect(JSON.parse(readFileSync(mockState.preparedManifestPath, "utf8"))).toEqual(mockState.prepareManifest);
			const warnings = buildDaemonUpdateRestartReport(status).warnings.join("\n");
			expect(warnings).toContain(`Recovery manifest retained at ${mockState.preparedManifestPath}`);
			expect(warnings).toContain("prime-agent restart --force");
			expect(warnings).not.toContain("Inspect the archived recovery manifest");
		},
	);

	it("#178 archived unreadable scoped manifest does not hide a retained legacy manifest", async () => {
		writeFileSync(mockState.preparedManifestPath, "{");
		const legacy = getLegacyDaemonUpdateRestartManifestPath(agentDir);
		const checkpoint = JSON.stringify(createAcceptedRecoveryManifest());
		writeFileSync(legacy, checkpoint);
		mockState.listResponse = { success: false, error: "list failed" };
		await performUpdateAndRunCoordinator();
		const status = mockState.lastCoordinatorStatus!;
		expect(status).toMatchObject({
			phase: "failed",
			recoveryDisposition: "retryable",
			counts: { total: 1, failed: 1 },
		});
		expect(status.warnings).toContain(`Recovery manifest retained at ${legacy}`);
		expect(readFileSync(legacy, "utf8")).toBe(checkpoint);
		expectArchive("{", status);
	});

	it.each(["unreadable manifest", "prepared conflict"] as const)(
		"#178 fresh prepare failure does not use stale archive guidance: %s",
		async (prior) => {
			const checkpoint = prior === "unreadable manifest" ? "{" : JSON.stringify(createAcceptedRecoveryManifest());
			writeFileSync(mockState.preparedManifestPath, checkpoint);
			mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "live-active" }] } };
			mockState.prepareError = "prepare failed";
			await performUpdateAndRunCoordinator();
			const status = mockState.lastCoordinatorStatus!;
			expect(status.phase).toBe("failed");
			expect(status.message).toContain("prepare failed");
			expect(status.recoveryDisposition).toBeUndefined();
			expectArchive(checkpoint, status);
			expect(buildDaemonUpdateRestartReport(status).warnings.join("\n")).not.toContain(
				"Inspect the archived recovery manifest",
			);
		},
	);

	it("#178 a failed pre-send checkpoint cannot poison another session's checkpoint", async () => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		const first = mockState.prepareManifest.sessions[0]!;
		mockState.prepareManifest.sessions.push({
			...first,
			activeSessionId: "other",
			sessionFile: join(projectDir, "other.jsonl"),
		});
		mockState.createActiveSessionIds = ["restored-active", "other-active"];
		mockState.checkpointFailure = true;
		await performUpdateAndRunCoordinator();
		const entries = JSON.parse(readFileSync(mockState.preparedManifestPath, "utf8")).recovery.entries;
		expect(entries[0].inFlight).toBeUndefined();
		expect(entries[1].complete).toBe(true);
		expect(
			mockState.requestPayloads
				.filter((request) => request.type === "restore_actions")
				.map((request) => request.activeSessionId),
		).toEqual(["other-active"]);
	});

	it.each(["uncertain", "unsent"] as const)("#178 restore transport outcome: %s", async (mode) => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		if (mode === "uncertain") mockState.uncertainStep = "restore_actions";
		else mockState.unsentStep = "restore_actions";
		await performUpdateAndRunCoordinator();
		const checkpoint = readFileSync(mockState.preparedManifestPath, "utf8");
		const entry = JSON.parse(checkpoint).recovery.entries[0];
		expect(entry.inFlight).toBe(mode === "uncertain" ? "restore_actions" : undefined);
		expect(mockState.lastCoordinatorStatus?.recoveryDisposition).toBe(mode === "uncertain" ? "unknown" : "retryable");
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual([
			"prepare_update_restart",
			"create",
			"restore_actions",
		]);
		mockState.uncertainStep = mockState.unsentStep = undefined;
		mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "restored-active" }] } };
		mockState.requestPayloads = [];
		mockState.prepareManifest = { ...mockState.prepareManifest, sessions: [] };
		if (mode === "uncertain") mockState.newSuccessorAt = mockState.helloCount + 1;
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "retry.json"),
			socketPath: mockState.socketPath,
		});
		if (mode === "uncertain") expectArchive(checkpoint, status);
		else
			expect(mockState.requestPayloads.map((request) => request.type)).toEqual([
				"list",
				"restore_actions",
				"resume_queue",
			]);
		expect(status.phase).toBe("complete");
	});

	it.each(["restore_next_turn", "restore_actions", "resume_queue"] as const)(
		"#178 reports and retains recovery when %s fails",
		async (step) => {
			mockState.prepareManifest = createAcceptedRecoveryManifest([
				{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
			]);
			if (step === "restore_next_turn") mockState.restoreNextTurnFailures = 1;
			if (step === "restore_actions") mockState.restoreActionFailures = 1;
			if (step === "resume_queue") mockState.resumeQueueFailures = 1;
			await performUpdateAndRunCoordinator();
			expect(mockState.lastCoordinatorStatus).toMatchObject({
				phase: "failed",
				counts: { total: 1, restored: 0, failed: 1 },
				failures: [
					{
						sessionFile: mockState.prepareManifest.sessions[0]!.sessionFile,
						message: expect.stringContaining(step),
					},
				],
			});
			expect(existsSync(mockState.preparedManifestPath)).toBe(true);
		},
	);

	it.each([
		"identity changed",
		"missing session",
		"list rejected",
		"policy refused",
		"uncertain step",
		"unreachable",
		"retryable",
	] as const)("#178 recovery retry: %s", async (condition) => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		if (condition === "uncertain step") mockState.requestThrowTypes = ["restore_actions"];
		else mockState.resumeQueueFailures = 1;
		await performUpdateAndRunCoordinator();
		const checkpoint = readFileSync(mockState.preparedManifestPath, "utf8");
		mockState.calls = [];
		mockState.requestPayloads = [];
		mockState.requestThrowTypes = [];
		mockState.prepareManifest = { ...mockState.prepareManifest, sessions: [] };
		const data = { sessions: condition === "missing session" ? [] : [{ activeSessionId: "restored-active" }] };
		mockState.listResponse =
			condition === "list rejected" ? { success: false, error: "list rejected", data } : { success: true, data };
		if (condition === "identity changed") {
			mockState.helloOverrides.set(mockState.helloCount, "changed-owner");
		}
		if (condition === "unreachable") mockState.daemonProbe = { reachable: false };
		if (condition === "identity changed" || condition === "missing session" || condition === "uncertain step")
			mockState.newSuccessorAt = mockState.helloCount + 1;
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "retry.json"),
			socketPath: mockState.socketPath,
			...(condition === "policy refused" ? { restartPolicy: { horizonMinutes: 15, confirmed: [] } } : {}),
		});
		if (condition === "policy refused" || condition === "list rejected") {
			expect(status.phase).toBe("failed");
			expect(readFileSync(mockState.preparedManifestPath, "utf8")).toBe(checkpoint);
			expect(mockState.requestPayloads.every((request) => request.type === "list")).toBe(true);
			expect(mockState.calls).not.toContain("shutdown-daemon");
		} else if (condition === "retryable") {
			expect(status).toMatchObject({ phase: "complete", counts: { total: 1, restored: 1, resumed: 1, failed: 0 } });
			expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["list", "resume_queue"]);
			expect(mockState.calls).not.toContain("shutdown-daemon");
			expect(existsSync(mockState.preparedManifestPath)).toBe(false);
		} else {
			expect(status.phase).toBe(condition === "unreachable" ? "skipped" : "complete");
			expectArchive(checkpoint, status);
			expect(mockState.requestPayloads.map((request) => request.type)).toEqual(
				condition === "unreachable"
					? []
					: condition === "missing session"
						? ["list", "prepare_update_restart"]
						: ["prepare_update_restart"],
			);
		}
	});

	it.each([true, false])(
		"#178 uses peer-compatible next-turn recovery for idle context (staging=%s)",
		async (staging) => {
			mockState.stagedNextTurnCapability = staging;
			const manifest = createAcceptedRecoveryManifest([
				{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
			]);
			const session = manifest.sessions[0];
			const ordinary = {
				role: "custom" as const,
				customType: "ipython_state_restored",
				content: "ordinary",
				display: false,
				timestamp: 2,
			};
			session.queue.ordinaryNextTurn = [ordinary];
			session.shouldResume = false;
			session.hadAcceptedPromptInFlight = false;
			session.queue.actions.actions = [];
			mockState.prepareManifest = manifest;
			await performUpdateAndRunCoordinator();
			expect(mockState.lastCoordinatorStatus?.phase).toBe("complete");
			expect(
				mockState.requestPayloads
					.filter((request) =>
						/^(stage_next_turn|restore_next_turn|restore_actions|prompt|resume_queue)$/.test(request.type),
					)
					.map((request) => request.type),
			).toEqual(staging ? ["stage_next_turn", "restore_actions"] : ["restore_next_turn"]);
			expect(
				mockState.requestPayloads.find(
					(request) => request.type === (staging ? "stage_next_turn" : "restore_next_turn"),
				),
			).toMatchObject(
				staging
					? { messages: session.queue.nextTurn, ordinaryMessages: [ordinary] }
					: { messages: [ordinary, ...session.queue.nextTurn] },
			);
		},
	);

	it.each([false, true])("#178 resumes terminal-only staged recovery (successor capability=%s)", async (staging) => {
		mockState.stagedNextTurnCapability = staging;
		const manifest = createAcceptedRecoveryManifest([
			{
				role: "custom",
				customType: "rlm_child_terminal_notice",
				content: "child ended",
				display: false,
				timestamp: 1,
			},
		]);
		const session = manifest.sessions[0];
		session.shouldResume = false;
		session.hadAcceptedPromptInFlight = false;
		session.queue.actions.actions = [];
		mockState.prepareManifest = manifest;
		await performUpdateAndRunCoordinator();
		expect(mockState.lastCoordinatorStatus?.phase).toBe("complete");
		expect(
			mockState.requestPayloads
				.filter((r) => ["stage_next_turn", "restore_next_turn", "restore_actions", "resume_queue"].includes(r.type))
				.map((r) => r.type),
		).toEqual(staging ? ["stage_next_turn", "restore_actions", "resume_queue"] : ["restore_next_turn"]);
	});

	it.each([true, false])(
		"#376 sends the update continuation only without a user stop (stopped=%s)",
		async (stopped) => {
			const manifest = createAcceptedRecoveryManifest();
			const session = manifest.sessions[0];
			session.queue.actions.actions[0].payload.acceptedBeforeCompletion = false;
			if (stopped) {
				const artifacts = join(dirname(projectDir), "session-artifacts", session.sessionId);
				mkdirSync(artifacts, { recursive: true });
				writeFileSync(join(artifacts, "user-stop"), "stopped\n");
			}
			mockState.prepareManifest = manifest;
			await performUpdateAndRunCoordinator();
			expect(mockState.lastCoordinatorStatus).toMatchObject({
				phase: "complete",
				counts: { total: 1, restored: 1, resumed: stopped ? 0 : 1, failed: 0 },
			});
			const restoreCommands = mockState.requestPayloads.map((request) => request.type);
			expect(restoreCommands).toContain("restore_actions");
			expect(restoreCommands.filter((type) => type === "prompt" || type === "resume_queue")).toEqual(
				stopped ? [] : ["prompt"],
			);
		},
	);

	// The worker writes the checkpoint in its own directory; the coordinator reads it in the project's.
	it.each([
		{ name: "relative folder", transcript: "relative", stopped: true },
		{ name: "current directory as the folder", transcript: "dot", stopped: true },
		{ name: "transcript outside a relative folder", transcript: "outside", stopped: true },
		{ name: "stale boot folder after a session switch", transcript: "switched", stopped: true },
		{ name: "subagent with a relative folder", transcript: "subagent", stopped: true },
		{ name: "symlinked folder", transcript: "symlinked", stopped: true },
		{ name: "unstopped session without a configured folder", transcript: "default", stopped: false },
	] as const)("#377 keeps a user stop across the worker checkpoint: $name", async ({ transcript, stopped }) => {
		const workerDir = join(tempDir, "worker");
		mkdirSync(workerDir);
		process.chdir(workerDir);
		let folder = "storage/sessions";
		let manager = SessionManager.create(workerDir, folder);
		let runtimeConfig: { sessionDir?: string } = { sessionDir: folder };
		let metadata: AgentSessionRuntimeMetadata = { kind: "top-level", createdAt: 1 };
		if (transcript === "dot") {
			folder = ".";
			manager = SessionManager.create(workerDir, folder);
			runtimeConfig = { sessionDir: folder };
		} else if (transcript === "outside") {
			manager = SessionManager.open(resolve("elsewhere/outside.jsonl"), folder);
		} else if (transcript === "switched") {
			runtimeConfig = { sessionDir: resolve(folder) };
			folder = "other/sessions";
			manager = SessionManager.open(resolve(folder, "switched.jsonl"));
		} else if (transcript === "subagent") {
			folder = "children/parent/sub-test";
			manager = SessionManager.create(workerDir, folder);
			metadata = { kind: "subagent", createdAt: 1, sessionDir: folder };
		} else if (transcript === "symlinked") {
			mkdirSync("target/sessions", { recursive: true });
			mkdirSync("alias");
			folder = resolve("alias/sessions");
			symlinkSync(resolve("target/sessions"), folder);
			manager = SessionManager.create(workerDir, folder);
			runtimeConfig = { sessionDir: folder };
		} else if (transcript === "default") {
			manager = SessionManager.open(resolve(manager.getSessionFile()!), folder);
			runtimeConfig = {};
		}
		const bootRuntime = structuredClone({ runtimeConfig, metadata });
		const record = resolve(manager.getSessionArtifactDir()!);
		if (stopped) persistUserStop(record);
		const held = createAcceptedRecoveryManifest().sessions[0].queue.actions;
		// The daemon loads its theme from the package folder, which these tests point at an empty install.
		delete process.env.PI_PACKAGE_DIR;
		const worker = new AgentDaemon(mockState.socketPath, {
			defaultSessionConfig: { agentDir },
			createRuntime: vi.fn(),
		}) as unknown as { createUpdateRestartSession(state: unknown): MockUpdateRestartSession };
		process.env.PI_PACKAGE_DIR = packageDir;
		const entry = worker.createUpdateRestartSession({
			activeSessionId: "old-active",
			runtime: {
				runtimeConfig,
				metadata,
				session: {
					sessionManager: manager,
					sessionId: manager.getSessionId(),
					sessionFile: manager.getSessionFile(),
					messages: [],
					isStreaming: false,
					isCompacting: false,
					isBashRunning: false,
					isRetrying: false,
					hasAcceptedPromptInFlight: false,
					hasRunningRlmChildren: () => false,
					getNextTurnRecoverySnapshot: () => ({ ordinary: [], recovered: [] }),
					getSessionActionRecoverySnapshot: () => held,
					// The record holds no saved input, so the whole queue is unsaved.
					unsavedUserStopInput: (queue: unknown) => queue,
				},
			},
		});
		const transcriptPath = resolve(manager.getSessionFile()!);
		process.chdir(projectDir);
		mockState.prepareManifest = { formatVersion: 1, createdAt: "2026-07-07T00:00:00.000Z", sessions: [entry] };

		await performUpdateAndRunCoordinator();

		expect(mockState.lastCoordinatorStatus?.counts).toMatchObject({ restored: 1, resumed: stopped ? 0 : 1 });
		expect(
			mockState.requestPayloads.map(({ type }) => type).filter((type) => /^(prompt|resume_queue)$/.test(type)),
		).toEqual(stopped ? [] : ["resume_queue"]);
		expect(readUserStop(record).status).toBe(stopped ? "stopped" : "missing");
		expect(entry.sessionFile).toBe(transcriptPath);
		expect("sessionDir" in entry.config).toBe(transcript !== "default");
		if (transcript === "subagent") expect(entry.config.sessionDir).toBe(bootRuntime.runtimeConfig.sessionDir);
		expect({ runtimeConfig, metadata }).toEqual(bootRuntime);
	});

	it("restores a stopped subagent from its own folder without resuming it", async () => {
		const manifest = createAcceptedRecoveryManifest();
		const session = manifest.sessions[0];
		session.queue.actions.actions[0].payload.acceptedBeforeCompletion = false;
		const parentSessionDir = join(projectDir, "custom-sessions");
		const parentArtifacts = join(projectDir, "session-artifacts", "parent-session");
		const childSessionDir = join(parentArtifacts, "sub-child");
		session.config.sessionDir = parentSessionDir;
		session.sessionFile = join(childSessionDir, "child.jsonl");
		session.runtimeMetadata = { kind: "subagent", createdAt: 2, sessionDir: childSessionDir };
		const artifacts = join(parentArtifacts, "session-artifacts", session.sessionId);
		mkdirSync(artifacts, { recursive: true });
		writeFileSync(join(artifacts, "user-stop"), "stopped\n");
		mockState.prepareManifest = manifest;

		await performUpdateAndRunCoordinator();

		expect(mockState.lastCoordinatorStatus).toMatchObject({
			phase: "complete",
			counts: { total: 1, restored: 1, resumed: 0, failed: 0 },
		});
		expect(mockState.requestPayloads.find((request) => request.type === "create")).toMatchObject({
			sessionPath: session.sessionFile,
			config: { sessionDir: parentSessionDir },
		});
		const restoreCommands = mockState.requestPayloads.map((request) => request.type);
		expect(restoreCommands).toContain("restore_actions");
		expect(restoreCommands).not.toContain("resume_queue");
		expect(restoreCommands).not.toContain("prompt");
	});

	it.each([false, true])("#178 pins the continuation prompt only on capable peers (%s)", async (staging) => {
		mockState.stagedNextTurnCapability = staging;
		const manifest = createAcceptedRecoveryManifest();
		const action = manifest.sessions[0].queue.actions.actions[0];
		action.payload.acceptedBeforeCompletion = false;
		action.payload.queueVisible = true;
		mockState.prepareManifest = manifest;
		await performUpdateAndRunCoordinator();
		expect(mockState.lastCoordinatorStatus?.phase).toBe("complete");
		const prompt = mockState.requestPayloads.find((r) => r.type === "prompt");
		expect(prompt).toBeDefined();
		expect(prompt?.recoveryContinuation).toBe(staging ? true : undefined);
	});

	it("#178 stages legacy python-restored notices as ordinary context", async () => {
		mockState.stagedNextTurnCapability = true;
		const notice = {
			role: "custom" as const,
			customType: "ipython_state_restored",
			content: "[python-state-restored]",
			display: false,
			timestamp: 1,
		};
		const manifest = createAcceptedRecoveryManifest([notice]);
		const session = manifest.sessions[0];
		session.shouldResume = false;
		session.hadAcceptedPromptInFlight = false;
		session.queue.actions.actions = [];
		mockState.prepareManifest = manifest;
		await performUpdateAndRunCoordinator();
		expect(mockState.lastCoordinatorStatus?.phase).toBe("complete");
		expect(mockState.requestPayloads.find((request) => request.type === "stage_next_turn")).toMatchObject({
			messages: [],
			ordinaryMessages: [notice],
		});
	});

	it.each(["stage", "actions"] as const)(
		"#178 retries staged recovery after %s refusal without starting work",
		async (failure) => {
			mockState.stagedNextTurnCapability = true;
			mockState.prepareManifest = createAcceptedRecoveryManifest([
				{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
			]);
			if (failure === "stage") mockState.restoreNextTurnFailures = 1;
			else mockState.restoreActionFailures = 1;
			await performUpdateAndRunCoordinator();
			expect(mockState.lastCoordinatorStatus?.phase).toBe("failed");
			const recovery = JSON.parse(readFileSync(mockState.preparedManifestPath, "utf8")).recovery.entries[0];
			expect(recovery.completed).toEqual(failure === "stage" ? [] : ["stage_next_turn"]);
			expect(
				mockState.requestPayloads.filter((request) => ["prompt", "resume_queue"].includes(request.type)),
			).toEqual([]);
			mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "restored-active" }] } };
			mockState.requestPayloads = [];
			const status = await runDaemonUpdateRestartCoordinator({
				agentDir,
				statusPath: join(agentDir, "retry.json"),
				socketPath: mockState.socketPath,
			});
			expect(status.phase).toBe("complete");
			expect(mockState.requestPayloads.map((request) => request.type)).toEqual(
				failure === "stage"
					? ["list", "stage_next_turn", "restore_actions", "resume_queue"]
					: ["list", "restore_actions", "resume_queue"],
			);
		},
	);

	it.each(["refused", "uncertain"] as const)(
		"#178 releases abandoned staged recovery after %s actions",
		async (outcome) => {
			mockState.stagedNextTurnCapability = true;
			mockState.prepareManifest = createAcceptedRecoveryManifest([
				{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
			]);
			if (outcome === "uncertain") mockState.uncertainStep = "restore_actions";
			else mockState.restoreActionFailures = 2;
			await performUpdateAndRunCoordinator();
			expect(mockState.lastCoordinatorStatus?.phase).toBe("failed");
			mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "restored-active" }] } };
			mockState.requestPayloads = [];
			const status = await runDaemonUpdateRestartCoordinator({
				agentDir,
				statusPath: join(agentDir, "retry.json"),
				socketPath: mockState.socketPath,
			});
			expect(mockState.requestPayloads.filter((request) => request.type === "release_next_turn")).toEqual([
				{ type: "release_next_turn", activeSessionId: "restored-active" },
			]);
			if (outcome === "refused") expect(status.recoveryDisposition).toBe("archived");
			else
				expect(
					readdirSync(dirname(mockState.preparedManifestPath)).some((name) =>
						name.startsWith(`${basename(mockState.preparedManifestPath)}.`),
					),
				).toBe(true);
		},
	);

	it("#178 does not release staged context for a missing session", async () => {
		mockState.stagedNextTurnCapability = true;
		const manifest = createAcceptedRecoveryManifest([
			{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
		]);
		manifest.sessions.push({
			...manifest.sessions[0],
			activeSessionId: "other-old",
			sessionId: "other",
			sessionFile: join(projectDir, "other.jsonl"),
		});
		mockState.prepareManifest = manifest;
		mockState.createActiveSessionIds = ["present", "missing"];
		mockState.restoreActionFailures = 2;
		await performUpdateAndRunCoordinator();
		mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "present" }] } };
		mockState.prepareManifest = { ...manifest, sessions: [] };
		mockState.newSuccessorAt = mockState.helloCount + 1;
		mockState.requestPayloads = [];
		await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "missing.json"),
			socketPath: mockState.socketPath,
		});
		expect(mockState.requestPayloads.filter((request) => request.type === "release_next_turn")).toEqual([
			{ type: "release_next_turn", activeSessionId: "present" },
		]);
	});

	it("#178 abandons unknown recovery for a closed session without blocking restart", async () => {
		mockState.stagedNextTurnCapability = true;
		const manifest = createAcceptedRecoveryManifest();
		manifest.sessions[0].queue.ordinaryNextTurn = [
			{ role: "custom", customType: "routine", content: "pending", display: false, timestamp: 1 },
		];
		mockState.prepareManifest = manifest;
		mockState.uncertainStep = "restore_actions";
		await performUpdateAndRunCoordinator();
		const checkpoint = readFileSync(mockState.preparedManifestPath, "utf8");
		expect(JSON.parse(checkpoint).recovery.entries[0]).toMatchObject({
			completed: ["stage_next_turn"],
			inFlight: "restore_actions",
		});
		mockState.uncertainStep = undefined;
		mockState.listResponse = { success: true, data: { sessions: [] } };
		mockState.requestThrowTypes = ["release_next_turn"];
		mockState.prepareManifest = { ...manifest, sessions: [] };
		mockState.newSuccessorAt = mockState.helloCount + 1;
		mockState.requestPayloads = [];
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "closed.json"),
			socketPath: mockState.socketPath,
		});
		expect(status.phase, status.message).toBe("complete");
		expectArchive(checkpoint, status);
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["list", "prepare_update_restart"]);
	});

	it("#178 retains uncertain recovery when the abandonment list is refused", async () => {
		mockState.stagedNextTurnCapability = true;
		mockState.prepareManifest = createAcceptedRecoveryManifest([
			{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
		]);
		mockState.uncertainStep = "restore_actions";
		await performUpdateAndRunCoordinator();
		const checkpoint = readFileSync(mockState.preparedManifestPath, "utf8");
		mockState.uncertainStep = undefined;
		mockState.listResponse = { success: false, error: "list refused" };
		mockState.requestPayloads = [];
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "list-refused.json"),
			socketPath: mockState.socketPath,
		});
		expect(status).toMatchObject({ phase: "failed", recoveryDisposition: "unknown" });
		expect(status.message).toContain("list refused");
		expect(mockState.requestPayloads.map((r) => r.type)).toEqual(["list"]);
		expect(readFileSync(mockState.preparedManifestPath, "utf8")).toBe(checkpoint);
	});

	it("#178 retains failed release for an idempotent release-only retry", async () => {
		mockState.stagedNextTurnCapability = true;
		mockState.prepareManifest = createAcceptedRecoveryManifest([
			{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
		]);
		mockState.restoreActionFailures = 2;
		await performUpdateAndRunCoordinator();
		mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "restored-active" }] } };
		mockState.requestThrowTypes = ["release_next_turn"];
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "failed-release.json"),
			socketPath: mockState.socketPath,
		});
		expect(status.recoveryDisposition).toBe("retryable");
		expect(existsSync(mockState.preparedManifestPath)).toBe(true);
		mockState.requestThrowTypes = [];
		mockState.requestPayloads = [];
		const retry = await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "retry-release.json"),
			socketPath: mockState.socketPath,
		});
		expect(retry.recoveryDisposition).toBe("archived");
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["list", "release_next_turn"]);
		expect(existsSync(mockState.preparedManifestPath)).toBe(false);
	});

	it.each(["no progress", "create only", "restore step"] as const)(
		"#178 retry retains recovery only with progress: %s",
		async (progress) => {
			mockState.prepareManifest = createAcceptedRecoveryManifest([
				{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
			]);
			mockState.createFailures = progress === "no progress" ? 2 : progress === "create only" ? 1 : 0;
			mockState.restoreNextTurnFailures = 1;
			if (progress === "create only") {
				mockState.restoreActionFailures = 1;
				mockState.promptFailures = 1;
			} else mockState.resumeQueueFailures = 2;
			await performUpdateAndRunCoordinator();
			const initial = mockState.lastCoordinatorStatus;
			const checkpoint = readFileSync(mockState.preparedManifestPath, "utf8");
			const liveSessions = [{ activeSessionId: "restored-active" }];
			mockState.listResponse = {
				success: true,
				data: { sessions: progress === "restore step" ? liveSessions : [] },
			};
			mockState.calls = [];
			mockState.requestPayloads = [];
			const status = await runDaemonUpdateRestartCoordinator({
				agentDir,
				statusPath: join(agentDir, "retry.json"),
				socketPath: mockState.socketPath,
			});
			expect(status).toMatchObject({ phase: "failed", counts: { total: 1, restored: 0, failed: 1 } });
			expect(mockState.calls).not.toContain("shutdown-daemon");
			const commands = mockState.requestPayloads.map((request) => request.type);
			if (progress === "no progress") {
				expect(commands).toEqual(["list", "create"]);
				expectArchive(checkpoint, status);
				expect(status.warnings?.join("\n")).toContain("a retry made no progress");
				expect(status.recoveryDisposition).toBe("archived");
				mockState.prepareManifest = { ...mockState.prepareManifest, sessions: [] };
				mockState.newSuccessorAt = mockState.helloCount + 1;
			} else {
				expect(commands).toEqual(
					progress === "create only"
						? ["list", "create", "restore_next_turn", "restore_actions", "prompt"]
						: ["list", "restore_next_turn", "resume_queue"],
				);
				expect(readFileSync(mockState.preparedManifestPath, "utf8")).not.toBe(checkpoint);
				expect(status.warnings).toContain(`Recovery manifest retained at ${mockState.preparedManifestPath}`);
				mockState.listResponse = { success: true, data: { sessions: liveSessions } };
			}
			expect(initial?.phase).toBe("failed");
			expect(initial?.warnings).toContain(`Recovery manifest retained at ${mockState.preparedManifestPath}`);
			mockState.calls = [];
			mockState.requestPayloads = [];
			const next = await runDaemonUpdateRestartCoordinator({
				agentDir,
				statusPath: join(agentDir, "next.json"),
				socketPath: mockState.socketPath,
			});
			expect(next.phase).toBe("complete");
			expect(mockState.requestPayloads.map((request) => request.type)).toEqual(
				progress === "no progress"
					? ["prepare_update_restart"]
					: progress === "create only"
						? ["list", "restore_next_turn", "restore_actions", "resume_queue"]
						: ["list", "resume_queue"],
			);
			expect(mockState.calls.includes("shutdown-daemon")).toBe(progress === "no progress");
			expect(existsSync(mockState.preparedManifestPath)).toBe(false);
		},
	);

	it("#178 refuses restore when the restore connection has a different owner than the validated successor", async () => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		mockState.helloOverrides.set(2, "different-owner");
		await performUpdateAndRunCoordinator();
		expect(mockState.lastCoordinatorStatus?.phase).toBe("failed");
		expect(mockState.lastCoordinatorStatus?.message).toContain("identity changed");
		expect(mockState.lastCoordinatorStatus?.warnings).toContain(
			`Recovery manifest retained at ${mockState.preparedManifestPath}`,
		);
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["prepare_update_restart"]);
		expect(existsSync(mockState.preparedManifestPath)).toBe(true);
	});

	it("#178 prepare-only caller refuses recovery even with an empty list", async () => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		mockState.resumeQueueFailures = 1;
		await performUpdateAndRunCoordinator();
		const checkpoint = readFileSync(mockState.preparedManifestPath, "utf8");
		mockState.requestPayloads = [];
		mockState.listResponse = { success: true, data: { sessions: [] } };
		await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir)).rejects.toThrow("partial recovery");
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["list"]);
		expect(readFileSync(mockState.preparedManifestPath, "utf8")).toBe(checkpoint);
	});

	it("#178 acknowledges the origin notice durably before sending it", async () => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		mockState.noticeError = "notice response lost";
		mockState.resumeQueueFailures = 1;
		await performUpdateAndRunCoordinator("old-active");
		expect(mockState.noticeCheckpoint).toMatchObject({
			recovery: { entries: [{ completed: ["append_custom_message"] }] },
		});
		expect(mockState.lastCoordinatorStatus?.phase).toBe("failed");
		mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "restored-active" }] } };
		mockState.requestPayloads = [];
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			socketPath: mockState.socketPath,
			statusPath: join(agentDir, "retry.json"),
			originActiveSessionId: "old-active",
		});
		expect(status.phase).toBe("complete");
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["list", "resume_queue"]);
	});

	it("#178 resumes later restored actions even after an earlier continuation prompt", async () => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		const action = mockState.prepareManifest.sessions[0]!.queue.actions.actions[0]!;
		action.payload.acceptedBeforeCompletion = false;
		action.payload.queueVisible = true;
		mockState.restoreActionFailures = 1;
		mockState.resumeQueueFailures = 1;
		await performUpdateAndRunCoordinator();
		expect(mockState.lastCoordinatorStatus?.phase).toBe("failed");
		mockState.listResponse = { success: true, data: { sessions: [{ activeSessionId: "restored-active" }] } };
		mockState.requestPayloads = [];
		const status = await runDaemonUpdateRestartCoordinator({
			agentDir,
			socketPath: mockState.socketPath,
			statusPath: join(agentDir, "retry.json"),
		});
		expect(status.phase).toBe("failed");
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual([
			"list",
			"restore_actions",
			"resume_queue",
		]);
		expect(existsSync(mockState.preparedManifestPath)).toBe(true);
		mockState.requestPayloads = [];
		const third = await runDaemonUpdateRestartCoordinator({
			agentDir,
			statusPath: join(agentDir, "third.json"),
			socketPath: mockState.socketPath,
		});
		expect(third.phase).toBe("complete");
		expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["list", "resume_queue"]);
		expect(existsSync(mockState.preparedManifestPath)).toBe(false);
	});

	it("skips predecessor fencing when the daemon hello has no fixed-owner identity", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(performUpdateAndRunCoordinator()).resolves.toBeUndefined();

			expect(mockState.calls).not.toContain("persist-daemon-startup-fence");
			expect(mockState.calls).toContain("daemon-request:prepare_update_restart");
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});

	it("still resumes accepted prompts when accepted context restore fails", async () => {
		mockState.restoreActionFailures = 1;
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(performUpdateAndRunCoordinator("old-active")).resolves.toBeUndefined();

			expect(mockState.requestPayloads.some((request) => request.type === "restore_actions")).toBe(true);
			expect(mockState.requestPayloads.some((request) => request.type === "prompt")).toBe(true);
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});

	it("does not replay a continuation after restoring an accepted turn", async () => {
		mockState.prepareManifest = createAcceptedRecoveryManifest();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(performUpdateAndRunCoordinator("old-active")).resolves.toBeUndefined();

			expect(mockState.requestPayloads.filter((request) => request.type === "restore_actions")).toHaveLength(1);
			expect(mockState.requestPayloads.some((request) => request.type === "prompt")).toBe(false);
			expect(mockState.requestPayloads.filter((request) => request.type === "resume_queue")).toHaveLength(1);
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});

	it("continues restoring later sessions when one session restore throws", async () => {
		const failedSessionFile = join(projectDir, "failed.jsonl");
		const restoredSessionFile = join(projectDir, "restored.jsonl");
		mockState.createThrowSessionPaths = [failedSessionFile];
		mockState.prepareManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "failed-active",
					sessionId: "failed-session",
					sessionFile: failedSessionFile,
					cwd: projectDir,
					config: { cwd: projectDir, agentDir },
					queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
					shouldResume: true,
					wasStreaming: true,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
				{
					activeSessionId: "restored-active",
					sessionId: "restored-session",
					sessionFile: restoredSessionFile,
					cwd: projectDir,
					config: { cwd: projectDir, agentDir },
					queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
					shouldResume: true,
					wasStreaming: true,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
			],
		};
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(performUpdateAndRunCoordinator()).resolves.toBeUndefined();

			expect(
				mockState.requestPayloads
					.filter((request) => request.type === "create")
					.map((request) => request.sessionPath),
			).toEqual([failedSessionFile, restoredSessionFile]);
			expect(
				mockState.requestPayloads.some(
					(request) => request.type === "prompt" && request.activeSessionId === "restored-active",
				),
			).toBe(true);
			expect(mockState.lastCoordinatorStatus?.counts).toEqual({
				total: 2,
				restored: 1,
				resumed: 1,
				failed: 1,
			});
			expect(mockState.lastCoordinatorStatus?.failures).toEqual([
				{ sessionFile: failedSessionFile, message: "create failed" },
			]);
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});

	it("restores subagent runtime metadata under the recreated parent session", async () => {
		const parentSessionFile = join(projectDir, "parent.jsonl");
		const childSessionFile = join(projectDir, "child.jsonl");
		mockState.createActiveSessionIds = ["new-parent", "new-child"];
		mockState.prepareManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "old-parent",
					sessionId: "parent-session",
					sessionFile: parentSessionFile,
					cwd: projectDir,
					config: { cwd: projectDir, agentDir },
					runtimeMetadata: { kind: "top-level", createdAt: 1 },
					queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
					shouldResume: false,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
				{
					activeSessionId: "old-child",
					sessionId: "child-session",
					sessionFile: childSessionFile,
					cwd: projectDir,
					config: { cwd: projectDir, agentDir },
					runtimeMetadata: {
						kind: "subagent",
						createdAt: 2,
						parentActiveSessionId: "old-parent",
						parentSessionId: "parent-session",
						parentSessionFile,
						rlmChildId: "child-1",
						prompt: "child task",
					},
					queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
					shouldResume: false,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
			],
		};
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(performUpdateAndRunCoordinator()).resolves.toBeUndefined();

			const createRequests = mockState.requestPayloads.filter((request) => request.type === "create");
			expect(createRequests).toHaveLength(2);
			expect(createRequests[0]).toMatchObject({
				sessionPath: parentSessionFile,
				runtimeMetadata: { kind: "top-level", createdAt: 1 },
			});
			expect(createRequests[1]).toMatchObject({
				sessionPath: childSessionFile,
				runtimeMetadata: {
					kind: "subagent",
					createdAt: 2,
					parentActiveSessionId: "new-parent",
					parentSessionId: "parent-session",
					parentSessionFile,
					rlmChildId: "child-1",
					prompt: "child task",
				},
			});
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});

	it("rejects malformed recovery actions while parsing the manifest", async () => {
		const manifest = createAcceptedRecoveryManifest();
		const session = manifest.sessions[0]!;
		const action = session.queue.actions.actions[0]!;
		const incompleteExecutionPolicy = createMockTurnExecutionPolicy();
		delete incompleteExecutionPolicy.nextTurnContextTiming;
		const cases: { name: string; action: MockRecoveryAction }[] = [
			{
				name: "turn without primary record",
				action: { ...action, payload: { ...action.payload, records: [] } },
			},
			{
				name: "non-array images",
				action: { ...action, payload: { ...action.payload, images: {} } },
			},
			{
				name: "turn execution policy missing next-turn context timing",
				action: {
					...action,
					payload: { ...action.payload, executionPolicy: incompleteExecutionPolicy },
				},
			},
			{
				name: "unknown session command",
				action: {
					...action,
					payload: {
						kind: "session_command",
						text: "/bogus",
						command: { name: "bogus", args: "", text: "/bogus" },
					},
				},
			},
		];

		for (const testCase of cases) {
			mockState.prepareResponse = {
				success: true,
				data: {
					...manifest,
					sessions: [
						{
							...session,
							queue: { ...session.queue, actions: { formatVersion: 1, actions: [testCase.action] } },
						},
					],
				},
			};
			await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir), testCase.name).rejects.toThrow(
				"Daemon update restart response is missing session actions",
			);
		}
	});

	it("preserves complete queued actions and rejects unknown recovery formats", async () => {
		const customMessage: MockCustomMessage = {
			role: "custom",
			customType: "heartbeat_prompt",
			content: "heartbeat body",
			display: true,
			timestamp: Date.now(),
		};
		const recoveredAction: MockRecoveryAction = {
			id: "action-1",
			source: "internal",
			delivery: "when_run_idle",
			wake: "external_resume",
			queueKey: "heartbeat:job-1",
			agentMessageId: "agentmsg_followup",
			payload: {
				kind: "turn",
				text: "heartbeat body",
				customMessage,
				records: [
					{
						id: "action-1-primary",
						role: "primary",
						message: customMessage,
						ownerActionId: "action-1",
					},
				],
				executionPolicy: createMockTurnExecutionPolicy(),
				queueVisible: true,
				acceptedAgentMessage: false,
				acceptedBeforeCompletion: false,
			},
		};
		mockState.prepareManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "old-active",
					sessionId: "session-1",
					sessionFile: join(projectDir, "session.jsonl"),
					cwd: projectDir,
					config: { cwd: projectDir, agentDir },
					queue: { actions: { formatVersion: 1, actions: [recoveredAction] }, nextTurn: [] },
					shouldResume: true,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: false,
				},
			],
		};
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(performUpdateAndRunCoordinator()).resolves.toBeUndefined();
			expect(mockState.requestPayloads).toContainEqual({
				type: "restore_actions",
				activeSessionId: "restored-active",
				snapshot: { formatVersion: 1, actions: [recoveredAction] },
			});
			mockState.prepareResponse = {
				success: true,
				data: { ...mockState.prepareManifest, formatVersion: 2 },
			};
			await expect(prepareDaemonUpdateRestart(mockState.socketPath, agentDir)).rejects.toThrow(
				"Unsupported daemon update restart format version: 2",
			);
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});

	it("#178 resumes restored queued work but reports failed prompt, then retries only incomplete work", async () => {
		mockState.promptFailures = 1;
		const recoveredAction: MockRecoveryAction = {
			id: "action-queued",
			source: "internal",
			delivery: "when_run_idle",
			wake: "external_resume",
			agentMessageId: "agentmsg_followup",
			payload: {
				kind: "turn",
				text: "queued follow-up",
				records: [
					{
						id: "action-queued-primary",
						role: "primary",
						message: { role: "user", content: "queued follow-up", timestamp: 1 },
						ownerActionId: "action-queued",
					},
				],
				executionPolicy: createMockTurnExecutionPolicy(),
				queueVisible: true,
				acceptedAgentMessage: false,
				acceptedBeforeCompletion: false,
			},
		};
		mockState.prepareManifest = {
			formatVersion: 1,
			createdAt: "2026-07-07T00:00:00.000Z",
			sessions: [
				{
					activeSessionId: "old-active",
					sessionId: "session-1",
					sessionFile: join(projectDir, "session.jsonl"),
					cwd: projectDir,
					config: { cwd: projectDir, agentDir },
					queue: { actions: { formatVersion: 1, actions: [recoveredAction] }, nextTurn: [] },
					shouldResume: true,
					wasStreaming: false,
					wasCompacting: false,
					wasBashRunning: false,
					hadRunningRlmChildren: false,
					wasRetrying: false,
					hadAcceptedPromptInFlight: true,
				},
			],
		};
		const first = mockState.prepareManifest.sessions[0]!;
		first.queue.nextTurn = [
			{ role: "custom", customType: "saved", content: "pending", display: false, timestamp: 1 },
		];
		mockState.prepareManifest.sessions.push({
			...first,
			activeSessionId: "other-old",
			sessionId: "other-session",
			sessionFile: join(projectDir, "other.jsonl"),
			queue: { actions: { formatVersion: 1, actions: [] }, nextTurn: [] },
			shouldResume: false,
		});
		mockState.createActiveSessionIds = ["first-restored", "other-restored"];
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(performUpdateAndRunCoordinator()).resolves.toBeUndefined();
			expect(mockState.requestPayloads.some((request) => request.type === "restore_actions")).toBe(true);
			expect(mockState.requestPayloads.some((request) => request.type === "resume_queue")).toBe(true);
			expect(mockState.lastCoordinatorStatus).toMatchObject({
				phase: "failed",
				counts: { total: 2, restored: 1, resumed: 1, failed: 1 },
				failures: [{ sessionFile: first.sessionFile, message: expect.stringContaining("prompt") }],
			});
			expect(existsSync(mockState.preparedManifestPath)).toBe(true);
			mockState.calls = [];
			mockState.requestPayloads = [];
			mockState.listResponse = {
				success: true,
				data: { sessions: [{ activeSessionId: "first-restored" }, { activeSessionId: "other-restored" }] },
			};
			const status = await runDaemonUpdateRestartCoordinator({
				agentDir,
				statusPath: join(agentDir, "retry.json"),
				socketPath: mockState.socketPath,
			});
			expect(status).toMatchObject({ phase: "complete", counts: { total: 2, restored: 2, resumed: 1, failed: 0 } });
			expect(mockState.requestPayloads.map((request) => request.type)).toEqual(["list"]);
			expect(mockState.calls).not.toContain("shutdown-daemon");
			expect(existsSync(mockState.preparedManifestPath)).toBe(false);
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});
});
