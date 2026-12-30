import { ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, type Mock, type MockInstance, vi } from "vitest";
import { AgentCronJobStore, SESSION_SCHEDULED_JOBS_FILENAME } from "../src/core/cron-jobs.js";
import * as orphanProcessModule from "../src/core/orphan-process-journal.js";
import { getProcessStartId } from "../src/core/session-lease.js";
import {
	appendSessionStateToExistingFile,
	getSessionArtifactPathForFile,
	readSessionInfo,
	SessionManager,
} from "../src/core/session-manager.js";
import type { DaemonSocketClient } from "../src/modes/daemon/active-session-state.js";
import { CommandRecoveryJournal } from "../src/modes/daemon/command-recovery-journal.js";
import { DaemonCatalogClient } from "../src/modes/daemon/daemon-catalog-process.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import { AgentDaemon, shouldSendDaemonOutboundToClient } from "../src/modes/daemon/daemon-mode.js";
import {
	createDaemonCommandEnvelope,
	DAEMON_UPDATE_RESTART_FORMAT_VERSION,
	type DaemonAttachResult,
	type DaemonClientCapability,
	type DaemonCommand,
	type DaemonResponse,
	success,
} from "../src/modes/daemon/daemon-protocol.js";
import type { SessionSummary } from "../src/modes/daemon/daemon-session-list.js";
import { DaemonSocketPathLease, defaultDaemonSocketDir } from "../src/modes/daemon/daemon-socket.js";
import {
	DaemonSupervisor,
	handshakeBudgetMs,
	workerCheckpointBudgetMs,
} from "../src/modes/daemon/daemon-supervisor.js";
import { acquireDaemonSupervisorOwnership } from "../src/modes/daemon/daemon-supervisor-ownership.js";
import {
	DaemonWorkerAuthenticationError,
	DaemonWorkerClient,
	DaemonWorkerProbeTimeoutError,
} from "../src/modes/daemon/daemon-worker-client.js";
import {
	DAEMON_WORKER_RECOVERY_JOURNAL_ENV,
	DAEMON_WORKER_ROSTER_CAPABILITY,
	DAEMON_WORKER_STARTUP_GATE_COMMIT,
	DAEMON_WORKER_SUPERVISOR_SOCKET_ENV,
	type DaemonWorkerCommandBody,
	type DaemonWorkerFrameHeader,
	ROSTER_HEARTBEAT_INTERVAL_MS,
} from "../src/modes/daemon/daemon-worker-protocol.js";
import { MutationDrainLatch } from "../src/modes/daemon/mutation-drain-latch.js";
import { RlmSpawnLedger } from "../src/modes/daemon/rlm-ledger.js";
import { WorkerRecoveryJournal } from "../src/modes/daemon/worker-recovery-journal.js";
import type { PrivateFrame } from "../src/modes/session-worker/private-framing.js";
import * as childProcessModule from "../src/utils/child-process.js";
import { seedSupervisorRoster } from "./fixtures/roster-seed.js";
import { createDeferred } from "./suite/scheduling.js";

const workerLaunchTestState = vi.hoisted(() => ({
	capture: false,
	forceMissingProcessStartId: false,
	fixtureMode: "worker" as "worker" | "close-gate" | "rollback-gate" | "successful-gate",
	gateMarkerPath: "",
	stderrHolderPort: 0,
	stderrHolderDetached: false,
	tsxCliPath: "",
	cliEntrypoint: "",
	spawnFailureCode: undefined as string | undefined,
	spawned: [] as Array<{ child: ChildProcess; args: readonly string[] }>,
}));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = (await importOriginal()) as Record<string, unknown> & {
		spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess;
	};
	return {
		...actual,
		spawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
			const failureCode = workerLaunchTestState.spawnFailureCode;
			if (failureCode) {
				// Node's failed-spawn shape: no pid, stdio undefined, "error" then "close".
				const failing = Object.assign(new EventEmitter(), {
					pid: undefined,
					stdio: undefined,
					stderr: undefined,
					unref: () => {},
				}) as unknown as ChildProcess;
				process.nextTick(() => {
					failing.emit(
						"error",
						Object.assign(new Error(`spawn ${command} ${failureCode}`), { code: failureCode }),
					);
					failing.emit("close", null, null);
				});
				return failing;
			}
			const child = actual.spawn(command, args, options);
			if (workerLaunchTestState.capture) {
				workerLaunchTestState.spawned.push({ child, args });
			}
			return child;
		},
	};
});

vi.mock("../src/cli/subprocess-launch.js", async (importOriginal) => {
	const actual = (await importOriginal()) as Record<string, unknown>;
	return {
		...actual,
		createCliSubprocessLaunchSpec(args: readonly string[]) {
			if (!workerLaunchTestState.capture) {
				return (actual.createCliSubprocessLaunchSpec as (args: readonly string[]) => unknown)(args);
			}
			if (workerLaunchTestState.fixtureMode === "rollback-gate") {
				const markerPath = JSON.stringify(workerLaunchTestState.gateMarkerPath);
				const commitMarker = JSON.stringify(DAEMON_WORKER_STARTUP_GATE_COMMIT);
				return {
					command: process.execPath,
					args: [
						"--eval",
						`const fs = require("node:fs"); const marker = fs.readFileSync(3, "utf8"); if (marker === ${commitMarker}) { fs.writeFileSync(${markerPath}, marker); setInterval(() => {}, 1000); }`,
						"--",
						...args,
					],
				};
			}
			if (workerLaunchTestState.fixtureMode === "close-gate") {
				return {
					command: process.execPath,
					args: ["--eval", 'require("node:fs").closeSync(3)'],
				};
			}
			if (workerLaunchTestState.fixtureMode === "successful-gate") {
				const markerPath = JSON.stringify(workerLaunchTestState.gateMarkerPath);
				// A second process that holds the worker's stderr. It ends when its connection closes.
				const port = workerLaunchTestState.stderrHolderPort;
				const holder = `require("node:net").connect(${port}, "127.0.0.1").on("close", () => process.exit());`;
				const startHolder = port
					? `require("node:child_process").spawn(process.execPath, ["--eval", ${JSON.stringify(holder)}], { stdio: ["ignore", "ignore", 2], detached: ${workerLaunchTestState.stderrHolderDetached} });`
					: "";
				return {
					command: process.execPath,
					args: [
						"--eval",
						`const fs = require("node:fs"); const marker = fs.readFileSync(3, "utf8"); ${startHolder} fs.writeFileSync(${markerPath}, marker); fs.closeSync(2); setInterval(() => {}, 1000);`,
					],
				};
			}
			return {
				command: process.execPath,
				args: [workerLaunchTestState.tsxCliPath, workerLaunchTestState.cliEntrypoint, ...args],
			};
		},
	};
});

vi.mock("../src/core/session-lease.js", async (importOriginal) => {
	const actual = (await importOriginal()) as Record<string, unknown> & {
		getProcessStartId(pid: number): string | undefined;
	};
	return {
		...actual,
		getProcessStartId(pid: number): string | undefined {
			return workerLaunchTestState.forceMissingProcessStartId ? undefined : actual.getProcessStartId(pid);
		},
	};
});

const supervisorRegistryDirEnv = "PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR";
const previousSupervisorRegistryDir = process.env[supervisorRegistryDirEnv];
const supervisorRegistryDirs = new Set<string>();

interface SupervisorMonitorHarness {
	options: { worker: object };
	clients: Set<{ authenticated: boolean }>;
	supervisorClaims: Map<object, object>;
	shuttingDown: boolean;
	supervisorAbsentSince?: number;
	supervisorMonitorTimer?: ReturnType<typeof setTimeout>;
	supervisorAvailabilityCheckSettled?: Promise<void>;
	canConnectToSupervisor: (socketPath: string) => Promise<boolean>;
	launchReplacementSupervisor: (socketPath: string) => Promise<void>;
	scheduleSupervisorAvailabilityCheck: (socketPath: string, delayMs: number) => void;
}

interface DeferredRecoveryWorker {
	descriptor: {
		workerId: string;
		pid: number;
		rootActiveSessionId: string;
		lifecycle: "ready" | "recovering";
		lastError?: string;
		stopRequestedAt?: string;
	};
	client?: object;
	snapshotCache: Map<string, DaemonAttachResult>;
	incomingTranscriptActiveSessionIds: Set<string>;
	transcriptCaches: Map<string, { markFailed(error: Error): void }>;
	duplicateIncomingTranscriptChunkIndexes: Map<string, number>;
	snapshotTransferFrames: Map<string, never>;
	recovery?: Promise<void>;
	deferredRecovery?: Promise<void>;
	intentionalStop: boolean;
	stopRevision: number;
}

interface DeferredRecoveryHarness {
	workers: Map<string, DeferredRecoveryWorker>;
	shuttingDown: boolean;
	assertRecoveryAllowed: ReturnType<typeof vi.fn>;
	persistWorker: ReturnType<typeof vi.fn>;
	recoverWorker: ReturnType<typeof vi.fn>;
	handleWorkerClose(worker: DeferredRecoveryWorker, client: object, error: Error): Promise<void>;
	deferWorkerRecovery(worker: DeferredRecoveryWorker, error: Error): void;
}

function writeScopedAdmission(registryDir: string, socketPath: string, ttlMs = 5000): void {
	const now = new Date().toISOString();
	writeFileSync(
		join(registryDir, "shutdown-admission.json"),
		JSON.stringify({
			version: 1,
			token: "target-shutdown",
			pid: process.pid,
			socketPath,
			createdAt: now,
			updatedAt: now,
			expiresAt: new Date(Date.now() + ttlMs).toISOString(),
		}),
	);
}

function recoveryDeniedError(code: "supervisor_recovery_cancelled" | "supervisor_generation_stale"): Error {
	return Object.assign(new Error(code), { code });
}

async function waitForCapturedChildClose(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	await new Promise<void>((resolveClose) => child.once("close", () => resolveClose()));
}

async function waitForStartupMarker(path: string): Promise<void> {
	const stderr = workerLaunchTestState.spawned.at(-1)?.child.stderr;
	if (!stderr) throw new Error("Worker stderr was not captured");
	// The fixture closes stderr only after writing the marker. Reject EOF from a premature exit.
	await finished(stderr, { cleanup: true, signal: AbortSignal.timeout(1000) });
	expect(readFileSync(path, "utf8")).toBe("start\n");
}

type LostLaunchWorker = {
	descriptor: { workerId: string; rootActiveSessionId: string };
	descriptorPath: string;
	intentionalStop: boolean;
	client?: object;
};
type LostLaunchSupervisor = {
	launchWorker(command: object, existing?: object): Promise<unknown>;
	stopWorker(worker: object, removeDescriptor: boolean, force?: boolean, archiveSession?: boolean): Promise<void>;
	persistWorkerStopTombstone(worker: object, archiveSession: boolean): void;
	assertRecoveryAllowed: Mock<() => Promise<void>>;
	deferWorkerRecovery: Mock;
	finalizeArchivedWorkerStop: Mock;
	reclaimStoppedWorkerCronLock: Mock;
};

function createExistingLaunchWorker(root: string, descriptorDir: string) {
	const workerId = "existing-worker";
	const now = new Date().toISOString();
	return {
		descriptor: {
			version: 1 as const,
			workerId,
			pid: 999_999,
			processStartId: undefined as string | undefined,
			socketPath: join(root, `${workerId}.sock`),
			recoveryJournalPath: join(descriptorDir, `${workerId}.recovery.jsonl`),
			orphanProcessJournalPath: join(descriptorDir, `${workerId}.orphans.jsonl`),
			supervisorSocketPath: join(root, "supervisor.sock"),
			authenticationToken: "existing-worker-token",
			rootActiveSessionId: "existing-root-session",
			createdAt: now,
			updatedAt: now,
			lifecycle: "recovering" as const,
			stopRequestedAt: undefined as string | undefined,
			createCommand: { type: "create" as const, config: { cwd: root, agentDir: root } },
			consecutiveFailures: 0,
		},
		descriptorPath: join(descriptorDir, `${workerId}.json`),
		summaries: new Map<string, SessionSummary>(),
		snapshotCache: new Map<string, DaemonAttachResult>(),
		transcriptCaches: new Map<string, never>(),
		incomingTranscriptActiveSessionIds: new Set<string>(),
		duplicateIncomingTranscriptChunkIndexes: new Map<string, number>(),
		snapshotTransferFrames: new Map<string, never>(),
		snapshotLoads: new Map<string, Promise<DaemonAttachResult>>(),
		intentionalStop: false,
		stopRevision: 0,
	};
}

/** The state a shutdown reads to stop session moves; no move is running. */
function createSessionMoveState() {
	return { sessionMoves: Promise.resolve(), sessionMoveStop: new AbortController() };
}

function createSupervisorSnapshotState() {
	return {
		clients: new Set<object>(),
		goalUiFlows: new Map(),
		sessionInputPauses: new Map(),
		pendingReplacementSnapshots: new WeakMap<object, Map<string, unknown>>(),
		pendingRosterChanged: new Set<string>(),
		publishedRosterIds: new Set<string>(),
		publishedRosterJson: new Map<string, string>(),
		pendingRosterRemoved: new Set<string>(),
		rosterPushScheduled: false,
	};
}

const recoveryEligibilityInvalidations: Array<{
	name: string;
	invalidate(supervisor: DeferredRecoveryHarness, worker: DeferredRecoveryWorker): void;
}> = [
	{
		name: "the worker reconnects",
		invalidate: (_supervisor, worker) => {
			worker.client = {};
		},
	},
	{
		name: "the worker is stopped",
		invalidate: (_supervisor, worker) => {
			worker.intentionalStop = true;
			worker.descriptor.stopRequestedAt = new Date().toISOString();
		},
	},
	{
		name: "the worker is replaced",
		invalidate: (supervisor, worker) => supervisor.workers.set(worker.descriptor.workerId, { ...worker }),
	},
	{
		name: "supervisor cleanup begins",
		invalidate: (supervisor) => {
			supervisor.shuttingDown = true;
		},
	},
	{
		name: "another recovery begins",
		invalidate: (_supervisor, worker) => {
			worker.recovery = Promise.resolve();
		},
	},
];

function createHarness(canConnect: () => Promise<boolean>): SupervisorMonitorHarness {
	const registryDir = mkdtempSync(join(tmpdir(), "prime-supervisor-registry-test-"));
	supervisorRegistryDirs.add(registryDir);
	process.env[supervisorRegistryDirEnv] = registryDir;
	return Object.assign(Object.create(AgentDaemon.prototype), {
		options: { worker: {} },
		clients: new Set<{ authenticated: boolean }>(),
		supervisorClaims: new Map<object, object>(),
		shuttingDown: false,
		canConnectToSupervisor: vi.fn(canConnect),
		launchReplacementSupervisor: vi.fn(async () => undefined),
	}) as SupervisorMonitorHarness;
}

/**
 * Fires the armed availability check and waits for its real async chain (registry
 * stat, probe, relaunch) to finish, so assertions never depend on how much work
 * the scheduler happened to fit into a clock advance.
 */
async function settleSupervisorAvailabilityCheck(daemon: SupervisorMonitorHarness, advanceMs: number): Promise<void> {
	const settled = daemon.supervisorAvailabilityCheckSettled;
	expect(settled).toBeDefined();
	await vi.advanceTimersByTimeAsync(advanceMs);
	await settled;
}

async function createLeaseLossShutdownHarness() {
	const root = mkdtempSync(join(tmpdir(), "prime-supervisor-shutdown-lease-loss-"));
	supervisorRegistryDirs.add(root);
	const socketPath = join(root, "daemon.sock");
	const descriptorDir = join(root, "descriptors");
	const registryDir = join(root, "owners");
	const generation = "test-generation";
	mkdirSync(descriptorDir);
	const ownership = await acquireDaemonSupervisorOwnership({
		socketPath,
		descriptorDir,
		agentDir: root,
		generation,
		appVersion: "0.0.0",
		registryDir,
	});
	const supervisorConfigPath = join(descriptorDir, "supervisor-config");
	writeFileSync(supervisorConfigPath, "{}");
	const sweep = createDeferred();
	const log = vi.fn();
	const catalogStop = vi.fn(async () => {});
	const lease = new DaemonSocketPathLease(socketPath, async () => {});
	const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
		...createSessionMoveState(),
		startupComplete: true,
		descriptorDir,
		supervisorConfigPath,
		snapshotCacheRoot: join(root, "cache"),
		idleEvictionSweep: sweep.promise,
		workers: new Map(),
		openingWorkers: new Map(),
		catalogOpeningWorkers: new Map(),
		clients: new Set(),
		catalog: { stop: catalogStop },
		ownership,
		socketLease: lease,
		log,
	}) as {
		shutdown(exitCode: number, fate: { kind: "handoff" | "archive" | "preserve"; force?: boolean }): Promise<never>;
		handleSocketLeaseCompromised(error: Error): void;
		registerSignalHandlers(): void;
		removeSignalHandlers?: () => void;
	};
	lease.onCompromised((error) => supervisor.handleSocketLeaseCompromised(error));
	const ownerPath = join(registryDir, `${generation}.owner`);
	return { supervisor, lease, sweep, ownerPath, descriptorDir, supervisorConfigPath, catalogStop, log };
}

describe("daemon worker supervisor monitoring", () => {
	afterEach(async () => {
		for (const { child } of workerLaunchTestState.spawned) {
			if (child.exitCode === null && child.signalCode === null) {
				const closed = new Promise<void>((resolveClose) => child.once("close", () => resolveClose()));
				child.kill("SIGKILL");
				await closed;
			}
		}
		workerLaunchTestState.capture = false;
		workerLaunchTestState.forceMissingProcessStartId = false;
		workerLaunchTestState.fixtureMode = "worker";
		workerLaunchTestState.gateMarkerPath = "";
		workerLaunchTestState.stderrHolderPort = 0;
		workerLaunchTestState.stderrHolderDetached = false;
		workerLaunchTestState.tsxCliPath = "";
		workerLaunchTestState.cliEntrypoint = "";
		workerLaunchTestState.spawnFailureCode = undefined;
		workerLaunchTestState.spawned.length = 0;
		vi.useRealTimers();
		for (const registryDir of supervisorRegistryDirs) {
			rmSync(registryDir, { recursive: true, force: true });
		}
		supervisorRegistryDirs.clear();
		if (previousSupervisorRegistryDir === undefined) {
			delete process.env[supervisorRegistryDirEnv];
		} else {
			process.env[supervisorRegistryDirEnv] = previousSupervisorRegistryDir;
		}
	});

	it("schedules recovery when the sole supervisor fails a fence check", async () => {
		const previousSocketPath = process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV];
		process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV] = "/tmp/supervisor.sock";
		try {
			const daemon = new AgentDaemon("/tmp/worker.sock", {
				defaultSessionConfig: { agentDir: "/tmp/agent", cwd: "/tmp" },
				createRuntime: async () => {
					throw new Error("unexpected runtime creation");
				},
				worker: { authenticationToken: "token" },
			});
			const socket = Object.assign(new EventEmitter(), {
				destroyed: false,
				write: vi.fn(() => true),
				end: vi.fn(function (this: EventEmitter) {
					this.emit("close");
				}),
			}) as unknown as Socket;
			const internals = daemon as unknown as {
				clients: Set<DaemonSocketClient>;
				supervisorClaims: Map<DaemonSocketClient, object>;
				handleConnection(socket: Socket): void;
				checkSupervisorFences(): Promise<void>;
				assertSupervisorClaimCurrent: ReturnType<typeof vi.fn>;
				scheduleSupervisorAvailabilityCheck: ReturnType<typeof vi.fn>;
			};
			internals.handleConnection(socket);
			const client = [...internals.clients][0]!;
			client.authenticated = true;
			client.authenticationRole = "supervisor";
			internals.supervisorClaims.set(client, {
				claim: {},
				ownerFingerprint: "old",
			});
			internals.assertSupervisorClaimCurrent = vi.fn(async () => {
				throw new Error("stale fence");
			});
			internals.scheduleSupervisorAvailabilityCheck = vi.fn();

			await internals.checkSupervisorFences();

			expect(internals.supervisorClaims.has(client)).toBe(false);
			expect(client.authenticated).toBe(true);
			expect(internals.scheduleSupervisorAvailabilityCheck).toHaveBeenCalledOnce();
			expect(internals.scheduleSupervisorAvailabilityCheck).toHaveBeenCalledWith("/tmp/supervisor.sock", 100);
		} finally {
			if (previousSocketPath === undefined) delete process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV];
			else process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV] = previousSocketPath;
		}
	});

	it("does not revoke a newer same-client claim when an older periodic fence fails", async () => {
		const assertionReached = createDeferred<void>();
		const assertionGate = createDeferred<void>();
		const client = {
			authenticated: true,
			socket: { destroyed: false, end: vi.fn() },
		} as unknown as DaemonSocketClient;
		const oldClaim = { claim: {}, ownerFingerprint: "old" };
		const newerClaim = { claim: {}, ownerFingerprint: "new" };
		const transaction = {
			id: Symbol("update-restart"),
			owner: client,
			abort: new AbortController(),
			phase: "prepared",
		};
		const daemon = Object.assign(Object.create(AgentDaemon.prototype), {
			options: { worker: { authenticationToken: "token" } },
			supervisorClaims: new Map([[client, oldClaim]]),
			updateRestart: transaction,
			shuttingDown: false,
			scheduleSupervisorFenceCheck: vi.fn(),
			assertSupervisorClaimCurrent: vi.fn(async () => {
				assertionReached.resolve();
				await assertionGate.promise;
				throw new Error("stale fence");
			}),
		}) as unknown as {
			supervisorClaims: Map<DaemonSocketClient, object>;
			updateRestart: object;
			checkSupervisorFences(): Promise<void>;
		};

		const check = daemon.checkSupervisorFences();
		await assertionReached.promise;
		daemon.supervisorClaims.set(client, newerClaim);
		assertionGate.resolve();
		await check;

		expect(daemon.supervisorClaims.get(client)).toBe(newerClaim);
		expect(daemon.updateRestart).toBe(transaction);
		expect(client.socket.end).not.toHaveBeenCalled();
	});

	it("does not revoke a newer same-client claim when an older command fence fails", async () => {
		const assertionReached = createDeferred<void>();
		const assertionGate = createDeferred<void>();
		const client = {
			id: "supervisor",
			authenticated: true,
			socket: { destroyed: false, write: vi.fn(() => true), end: vi.fn() },
			attachedActiveSessionIds: new Set(),
			detachInput: vi.fn(),
			supportsExtensionUi: false,
			capabilities: new Set(),
		} as unknown as DaemonSocketClient;
		const oldClaim = { claim: {}, ownerFingerprint: "old" };
		const newerClaim = { claim: {}, ownerFingerprint: "new" };
		const transaction = {
			id: Symbol("update-restart"),
			owner: client,
			abort: new AbortController(),
			phase: "prepared",
		};
		const daemon = Object.assign(Object.create(AgentDaemon.prototype), {
			options: { worker: { authenticationToken: "token" } },
			supervisorClaims: new Map([[client, oldClaim]]),
			peerClaims: new Map(),
			updateRestart: transaction,
			handleWorkerCommand: vi.fn(async () => undefined),
			assertSupervisorClaimCurrent: vi.fn(async () => {
				assertionReached.resolve();
				await assertionGate.promise;
				throw new Error("stale fence");
			}),
		}) as unknown as {
			supervisorClaims: Map<DaemonSocketClient, object>;
			updateRestart: object;
			handleLine(client: DaemonSocketClient, line: string): Promise<void>;
		};

		const command = daemon.handleLine(
			client,
			JSON.stringify({ type: "worker_subscribe", activeSessionId: "active-1" }),
		);
		await assertionReached.promise;
		daemon.supervisorClaims.set(client, newerClaim);
		assertionGate.resolve();
		await command;

		expect(daemon.supervisorClaims.get(client)).toBe(newerClaim);
		expect(daemon.updateRestart).toBe(transaction);
		expect(client.socket.end).not.toHaveBeenCalled();
	});

	it("revokes an old supervisor before ending its socket when a replacement authenticates", async () => {
		let markOldAssertionReached = () => {};
		const oldAssertionReached = new Promise<void>((resolve) => {
			markOldAssertionReached = resolve;
		});
		let releaseOldAssertion = () => {};
		const oldAssertionGate = new Promise<void>((resolve) => {
			releaseOldAssertion = resolve;
		});
		let assertionCount = 0;
		const handleWorkerCommand = vi.fn(async () => undefined);
		const daemon = Object.assign(Object.create(AgentDaemon.prototype), {
			options: { worker: { authenticationToken: "token" } },
			supervisorClaims: new Map(),
			peerClaims: new Map(),
			goalUiFlows: new Map(),
			clients: new Set(),
			sessions: new Map(),
			cronStore: { list: () => [] },
			rosterReporter: {
				lastComposed: new Map(),
				lastComposedSource: new Map(),
				lastComposedJson: new Map(),
				queuedChildren: new Map(),
				removedAgentIds: new Map(),
				snapshotPending: false,
			},
			rosterFlushScheduled: false,
			rosterDirtyAgentIds: new Set(),
			shuttingDown: false,
			clearSupervisorAvailabilityCheck: vi.fn(),
			scheduleSupervisorFenceCheck: vi.fn(),
			handleWorkerCommand,
			assertSupervisorClaimCurrent: vi.fn(async () => {
				assertionCount++;
				if (assertionCount === 2) {
					markOldAssertionReached();
					await oldAssertionGate;
				}
				return `fingerprint-${assertionCount}`;
			}),
		}) as unknown as {
			handleLine(client: DaemonSocketClient, line: string): Promise<void>;
		};
		const makeClient = () =>
			({
				id: "supervisor",
				authenticated: false,
				socket: { destroyed: false, write: vi.fn(() => true), end: vi.fn() },
				attachedActiveSessionIds: new Set(),
				detachInput: vi.fn(),
				supportsExtensionUi: false,
				capabilities: new Set(),
			}) as unknown as DaemonSocketClient;
		const auth = (generation: string) =>
			JSON.stringify({
				type: "worker_auth",
				token: "token",
				supervisorGeneration: generation,
				supervisorPid: 123,
				supervisorSocketPath: "/tmp/supervisor.sock",
			});
		const oldClient = makeClient();
		const replacementClient = makeClient();

		await daemon.handleLine(oldClient, auth("old"));
		const staleCommand = daemon.handleLine(
			oldClient,
			JSON.stringify({ type: "worker_subscribe", activeSessionId: "active-1" }),
		);
		await oldAssertionReached;
		await daemon.handleLine(replacementClient, auth("replacement"));

		expect(oldClient.authenticated).toBe(true);
		expect(oldClient.socket.end).toHaveBeenCalledOnce();
		releaseOldAssertion();
		await staleCommand;
		expect(handleWorkerCommand).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "first post-spawn ownership check",
			assertionCall: 3,
			error: recoveryDeniedError("supervisor_generation_stale"),
		},
		{
			name: "pre-publication ownership check",
			assertionCall: 4,
			error: recoveryDeniedError("supervisor_generation_stale"),
		},
		{ name: "descriptor persistence", persistFailure: true, error: new Error("descriptor persistence failed") },
	] as const)("keeps unidentifiable workers gated after $name fails", async (scenario) => {
		workerLaunchTestState.capture = true;
		workerLaunchTestState.forceMissingProcessStartId = true;
		workerLaunchTestState.fixtureMode = "rollback-gate";
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-launch-gate-test-"));
		const gateMarkerPath = join(root, "committed-gate");
		workerLaunchTestState.gateMarkerPath = gateMarkerPath;
		const descriptorDir = join(root, "descriptors");
		const registryDir = join(root, "registry");
		mkdirSync(descriptorDir, { recursive: true });
		mkdirSync(registryDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		process.env[supervisorRegistryDirEnv] = registryDir;
		let assertionCount = 0;
		const workers = new Map<string, unknown>();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath: join(root, "supervisor.sock"),
			workers,
			assertRecoveryAllowed: vi.fn(async () => {
				assertionCount++;
				if ("assertionCall" in scenario && assertionCount === scenario.assertionCall) {
					throw scenario.error;
				}
			}),
			...("persistFailure" in scenario
				? {
						persistWorker: vi.fn(() => {
							throw scenario.error;
						}),
					}
				: {}),
			log: vi.fn(),
		}) as {
			launchWorker(command: { type: "create"; config: { cwd: string; agentDir: string } }): Promise<unknown>;
		};

		await expect(supervisor.launchWorker({ type: "create", config: { cwd: root, agentDir: root } })).rejects.toBe(
			scenario.error,
		);

		expect(assertionCount).toBe("assertionCall" in scenario ? scenario.assertionCall : 4);
		expect(workerLaunchTestState.spawned).toHaveLength(1);
		const { child, args } = workerLaunchTestState.spawned[0]!;
		const socketFlagIndex = args.indexOf("--daemon-socket");
		expect(socketFlagIndex).toBeGreaterThanOrEqual(0);
		const workerSocketPath = args[socketFlagIndex + 1];
		expect(workerSocketPath).toBeDefined();

		expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
		expect(existsSync(gateMarkerPath)).toBe(false);
		expect(existsSync(workerSocketPath!)).toBe(false);
		expect(readdirSync(descriptorDir).filter((name) => name.endsWith(".json"))).toEqual([]);
		expect(readdirSync(registryDir)).toEqual([]);
		expect(workers.size).toBe(0);
	});

	it("rolls back promptly when the child closes its startup gate before commit (pi-gji4x)", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-closed-gate-test-"));
		const descriptorDir = join(root, "descriptors");
		mkdirSync(descriptorDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		workerLaunchTestState.capture = true;
		workerLaunchTestState.forceMissingProcessStartId = true;
		workerLaunchTestState.fixtureMode = "close-gate";
		let assertionCount = 0;
		const workers = new Map<string, unknown>();
		const connectWorker = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath: join(root, "supervisor.sock"),
			workers,
			shuttingDown: false,
			assertRecoveryAllowed: vi.fn(async () => {
				assertionCount++;
				if (assertionCount === 3) {
					const child = workerLaunchTestState.spawned.at(-1)?.child;
					if (!child) {
						throw new Error("Worker child was not captured");
					}
					await waitForCapturedChildClose(child);
				}
			}),
			connectWorker,
			log: vi.fn(),
		}) as {
			launchWorker(command: { type: "create"; config: { cwd: string; agentDir: string } }): Promise<unknown>;
		};

		// Wait on child close and rollback without advancing any timeout or retry timer.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await expect(
				supervisor.launchWorker({ type: "create", config: { cwd: root, agentDir: root } }),
			).rejects.toMatchObject({
				code: expect.stringMatching(/^ERR_STREAM_(?:WRITE_AFTER_END|DESTROYED)$/),
			});
		} finally {
			vi.useRealTimers();
		}
		expect(connectWorker).not.toHaveBeenCalled();
		expect(workers.size).toBe(0);
		expect(readdirSync(descriptorDir).filter((name) => name.endsWith(".json"))).toEqual([]);
		const child = workerLaunchTestState.spawned.at(-1)?.child;
		expect(child?.exitCode).toBe(0);
	});

	it("fails the create with the spawn error when the worker process cannot be spawned", async () => {
		workerLaunchTestState.spawnFailureCode = "EMFILE";
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-spawn-failure-test-"));
		const descriptorDir = join(root, "descriptors");
		mkdirSync(descriptorDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		const workers = new Map<string, unknown>();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath: join(root, "supervisor.sock"),
			workers,
			assertRecoveryAllowed: vi.fn(async () => {}),
			log: vi.fn(),
		}) as {
			launchWorker(command: { type: "create"; config: { cwd: string; agentDir: string } }): Promise<unknown>;
		};

		await expect(supervisor.launchWorker({ type: "create", config: { cwd: root, agentDir: root } })).rejects.toThrow(
			/EMFILE.*resident session workers.*ulimit -n/s,
		);
		expect(workers.size).toBe(0);

		workerLaunchTestState.spawnFailureCode = "ENOENT";
		const enoentFailure = await supervisor
			.launchWorker({ type: "create", config: { cwd: root, agentDir: root } })
			.then(() => undefined)
			.catch((error: Error) => error);
		expect(enoentFailure?.message).toContain("ENOENT");
		expect(enoentFailure?.message).not.toContain("ulimit");
	});

	it("accepts a peer worker during targeted shutdown and publishes it before startup commit", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-committed-gate-test-"));
		const descriptorDir = join(root, "descriptors");
		const markerPath = join(root, "startup-marker");
		mkdirSync(descriptorDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		process.env[supervisorRegistryDirEnv] = join(root, "owners");
		const registryDir = process.env[supervisorRegistryDirEnv];
		const socketPath = join(root, "peer.sock");
		const ownership = await acquireDaemonSupervisorOwnership({
			socketPath,
			descriptorDir,
			generation: "peer",
			appVersion: "test",
			agentDir: root,
		});
		workerLaunchTestState.capture = true;
		workerLaunchTestState.forceMissingProcessStartId = true;
		workerLaunchTestState.fixtureMode = "successful-gate";
		workerLaunchTestState.gateMarkerPath = markerPath;
		const workers = new Map<string, unknown>();
		const connectWorker = vi.fn(async (worker: { descriptor: Record<string, unknown> }) => {
			expect(worker.descriptor.rootSessionId).toBeUndefined();
			expect(worker.descriptor.sessionFile).toBeUndefined();
			await waitForStartupMarker(markerPath);
			return {
				request: vi.fn(async () => ({
					success: true,
					data: {
						id: worker.descriptor.rootActiveSessionId,
						activeSessionId: worker.descriptor.rootActiveSessionId,
						sessionId: "session-committed-gate",
						cwd: root,
					},
				})),
			};
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath,
			ownership,
			workers,
			shuttingDown: false,
			connectWorker,
			subscribeWorker: vi.fn(async () => undefined),
			refreshWorkerSummaries: vi.fn(async () => undefined),
			log: vi.fn(),
		}) as {
			launchWorker(command: {
				type: "create";
				config: { cwd: string; agentDir: string };
			}): Promise<{ descriptor: { lifecycle: string } }>;
		};

		let worker: { descriptor: { lifecycle: string } };
		try {
			writeScopedAdmission(registryDir, join(root, "target.sock"));
			worker = await supervisor.launchWorker({ type: "create", config: { cwd: root, agentDir: root } });
		} finally {
			await ownership.release();
		}

		expect(readFileSync(markerPath, "utf8")).toBe("start\n");
		expect(connectWorker).toHaveBeenCalledOnce();
		expect(worker.descriptor.lifecycle).toBe("ready");
		expect(workers.size).toBe(1);
		expect(readdirSync(descriptorDir).filter((name) => name.endsWith(".json"))).toHaveLength(1);
		const child = workerLaunchTestState.spawned.at(-1)?.child;
		if (!child) {
			throw new Error("Worker child was not captured");
		}
		const closed = new Promise<void>((resolveClose) => child.once("close", () => resolveClose()));
		child.kill("SIGKILL");
		await closed;
	});

	it("#581 backs off a scheduled wake when the new worker loses its registration while starting", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-lost-launch-test-"));
		const descriptorDir = join(root, "descriptors");
		const markerPath = join(root, "startup-marker");
		const sessionPath = join(root, "due.jsonl");
		mkdirSync(descriptorDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		workerLaunchTestState.capture = true;
		workerLaunchTestState.forceMissingProcessStartId = true;
		workerLaunchTestState.fixtureMode = "successful-gate";
		workerLaunchTestState.gateMarkerPath = markerPath;
		process.env[supervisorRegistryDirEnv] = join(root, "owners");
		const socketPath = join(root, "supervisor.sock");
		const ownership = await acquireDaemonSupervisorOwnership({
			socketPath,
			descriptorDir,
			generation: "wake",
			appVersion: "test",
			agentDir: root,
		});
		type Worker = { descriptor: { workerId: string; rootActiveSessionId: string }; intentionalStop: boolean };
		const log = vi.fn();
		const workers = new Map<string, Worker>();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath,
			ownership,
			workers,
			shuttingDown: false,
			activeSessionMoves: new Set<string>(),
			scheduledWakeFailures: new Map<string, number>(),
			scheduledWakeCandidates: async () => [
				{ rootSessionFile: sessionPath, job: { status: "active", nextRunAt: new Date(0).toISOString() } },
			],
			sessionFileCovered: () => false,
			scheduleScheduledSessionWakeRecompute: () => undefined,
			createOrReuseWorker: (_clientId: string, command: object) => supervisor.launchWorker(command),
			connectWorker: async (worker: Worker) => {
				await waitForStartupMarker(markerPath);
				const id = worker.descriptor.rootActiveSessionId;
				return {
					request: async () => ({
						success: true,
						data: { id, activeSessionId: id, sessionId: "due", cwd: root },
					}),
				};
			},
			subscribeWorker: async () => undefined,
			// The root session closes before its worker is ready, as in handleWorkerFrame.
			refreshWorkerSummaries: async (worker: Worker) => {
				worker.intentionalStop = true;
				workers.delete(worker.descriptor.workerId);
				rmSync(join(descriptorDir, `${worker.descriptor.workerId}.json`));
				const child = workerLaunchTestState.spawned.at(-1)!.child;
				const closed = once(child, "close");
				child.kill("SIGKILL");
				await closed;
			},
			log,
		}) as {
			launchWorker(command: object): Promise<Worker>;
			wakeDueScheduledSessions(): Promise<void>;
			recomputeScheduledSessionWake(): Promise<void>;
			clearScheduledWakeTimer(): void;
		};
		const timers = vi.spyOn(globalThis, "setTimeout");
		try {
			await supervisor.wakeDueScheduledSessions();
			timers.mockClear();
			await supervisor.recomputeScheduledSessionWake();
			const delay = timers.mock.calls.at(-1)?.[1];
			expect.soft(log).toHaveBeenCalledWith(expect.stringContaining("removed while it was starting"));
			expect.soft(delay).toBeGreaterThan(50_000);
		} finally {
			timers.mockRestore();
			supervisor.clearScheduledWakeTimer();
			await ownership.release();
		}
		expect.soft(readdirSync(descriptorDir).filter((name) => name.endsWith(".json"))).toEqual([]);
	});

	// Launches a new or existing worker with a real child; onRefresh is what happens during the last awaits.
	function createLostLaunchHarness(
		relaunch: boolean,
		onRefresh: (worker: LostLaunchWorker) => Promise<void>,
		started = () => waitForStartupMarker(workerLaunchTestState.gateMarkerPath),
	) {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-lost-launch-test-"));
		const descriptorDir = join(root, "descriptors");
		const markerPath = join(root, "startup-marker");
		mkdirSync(descriptorDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		workerLaunchTestState.capture = true;
		workerLaunchTestState.forceMissingProcessStartId = true;
		workerLaunchTestState.fixtureMode = "successful-gate";
		workerLaunchTestState.gateMarkerPath = markerPath;
		const existing = relaunch ? createExistingLaunchWorker(root, descriptorDir) : undefined;
		const workers = new Map<string, object>();
		if (existing) workers.set(existing.descriptor.workerId, existing);
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath: join(root, "supervisor.sock"),
			workers,
			shuttingDown: false,
			assertRecoveryAllowed: vi.fn(async () => undefined),
			connectWorker: async (worker: LostLaunchWorker) => {
				await started();
				const id = worker.descriptor.rootActiveSessionId;
				return {
					request: async () => ({ success: true, data: { id, activeSessionId: id, sessionId: "s", cwd: root } }),
				};
			},
			subscribeWorker: async () => undefined,
			refreshWorkerSummaries: onRefresh,
			deferWorkerRecovery: vi.fn(),
			finalizeArchivedWorkerStop: vi.fn(async () => undefined),
			reclaimStoppedWorkerCronLock: vi.fn(),
			log: vi.fn(),
		}) as LostLaunchSupervisor;
		return {
			supervisor,
			workers,
			launch: () => supervisor.launchWorker({ type: "create", config: { cwd: root, agentDir: root } }, existing),
			// Refuses the check in the failure path; a new launch still passes the final check before it.
			refuseRollbackCheck: (code: Parameters<typeof recoveryDeniedError>[0]) => {
				if (!relaunch) supervisor.assertRecoveryAllowed.mockResolvedValueOnce(undefined);
				supervisor.assertRecoveryAllowed.mockRejectedValueOnce(recoveryDeniedError(code));
			},
			// As handleWorkerFrame does when the root session closes.
			closeRootSession: (worker: LostLaunchWorker) => {
				worker.intentionalStop = true;
				workers.delete(worker.descriptor.workerId);
				rmSync(worker.descriptorPath, { force: true });
			},
			descriptorFiles: () => readdirSync(descriptorDir).filter((name) => name.endsWith(".json")),
			child: () => workerLaunchTestState.spawned.at(-1)!.child,
		};
	}

	it("peterkc/prime-agent#911 discards a previous silent stop snapshot on worker launch", async () => {
		const harness = createLostLaunchHarness(true, async () => {});
		const existing = harness.workers.values().next().value!;
		Object.assign(existing, { silentStopChildren: [{ sessionId: "old-child", sessionFile: "old-child.jsonl" }] });
		Object.assign(harness.supervisor, { onWorkerResidencyGained: () => {} });
		const signal = vi.spyOn(process, "kill").mockReturnValue(true);
		try {
			const relaunched = await harness.launch();
			expect(relaunched).toBe(existing);
			expect(relaunched).toMatchObject({ descriptor: { lifecycle: "ready" }, silentStopChildren: undefined });
		} finally {
			signal.mockRestore();
			const child = workerLaunchTestState.spawned.at(-1)?.child;
			if (child && child.exitCode === null && child.signalCode === null) {
				const closed = waitForCapturedChildClose(child);
				child.kill("SIGKILL");
				await closed;
			}
		}
	});

	it.each([
		["a new launch", false, undefined],
		["a relaunch", true, undefined],
		["a relaunch that a daemon shutdown cancels", true, "supervisor_recovery_cancelled"],
		["a new launch whose rollback check a daemon shutdown refuses", false, "rollback"],
		["a relaunch whose rollback check a daemon shutdown refuses", true, "rollback"],
	] as const)(
		"leaves no worker record or process after %s loses its registration",
		async (_name, relaunch, refusal) => {
			const denied = refusal ? "supervisor_recovery_cancelled" : undefined;
			const harness = createLostLaunchHarness(relaunch, async (worker) => {
				if (refusal !== "supervisor_recovery_cancelled") {
					harness.closeRootSession(worker);
					if (refusal === "rollback") harness.refuseRollbackCheck("supervisor_recovery_cancelled");
					return;
				}
				// Close the session during the final ownership check, which a daemon shutdown then refuses.
				harness.supervisor.assertRecoveryAllowed.mockImplementationOnce(async () => {
					harness.closeRootSession(worker);
					throw recoveryDeniedError("supervisor_recovery_cancelled");
				});
			});
			await expect(harness.launch()).rejects.toThrow(denied);
			expect.soft(harness.descriptorFiles()).toEqual([]);
			expect.soft(harness.child().exitCode !== null || harness.child().signalCode !== null).toBe(true);
			expect.soft(harness.supervisor.deferWorkerRecovery).not.toHaveBeenCalled();
			expect.soft(harness.workers.size).toBe(0);
		},
	);

	it("does not count a shutdown that refuses the check after a failed relaunch as a probe (#445)", async () => {
		const harness = createLostLaunchHarness(true, async () => {
			harness.supervisor.assertRecoveryAllowed.mockResolvedValueOnce(undefined);
			harness.supervisor.assertRecoveryAllowed.mockRejectedValueOnce(
				recoveryDeniedError("supervisor_recovery_cancelled"),
			);
			throw new Error("refresh failed");
		});

		await expect(harness.launch()).rejects.toThrow("supervisor_recovery_cancelled");

		expect(harness.supervisor.deferWorkerRecovery).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({ code: "supervisor_recovery_cancelled" }),
			false,
		);
	});

	// test-policy: allow conditional-or-disabled-test -- Windows has no process groups; only the worker is signalled there.
	it.skipIf(process.platform === "win32").each([
		["ends a process in the group", "known", true, false],
		["ends a process in the group", "unknown", false, false],
		["does not wait for a process outside the group", "unknown", false, true],
	] as const)(
		"%s of a lost worker that keeps its stderr open, start ID %s",
		async (_name, _startId, startIdKnown, detached) => {
			const server = createServer();
			const connection = once(server, "connection").then(([socket]) => (socket as Socket).resume());
			await once(server.listen(0, "127.0.0.1"), "listening");
			// The second process connects only after the startup gate opened.
			const harness = createLostLaunchHarness(
				false,
				async (worker) => harness.closeRootSession(worker),
				async () => void (await connection),
			);
			workerLaunchTestState.forceMissingProcessStartId = !startIdKnown;
			workerLaunchTestState.stderrHolderPort = (server.address() as AddressInfo).port;
			workerLaunchTestState.stderrHolderDetached = detached;
			// Ends the second process if the rollback fails or waits for it, so that the assertions fail instead of a hang.
			const endedByDeadline = connection.then(async (holder) => {
				const deadline = AbortSignal.timeout(2_000);
				deadline.addEventListener("abort", () => holder.destroy());
				await once(holder, "close");
				return deadline.aborted;
			});
			try {
				await expect(harness.launch()).rejects.toThrow("removed while it was starting");
				// Nothing else ends this process before the deadline, so it is still connected here.
				if (detached) (await connection).destroy();
				expect.soft(await endedByDeadline).toBe(false);
				expect.soft(harness.child().exitCode !== null || harness.child().signalCode !== null).toBe(true);
				expect.soft(harness.descriptorFiles()).toEqual([]);
			} finally {
				void connection.then((holder) => holder.destroy());
				server.close();
			}
		},
	);

	it("stops a lost worker with a known start ID when its stop record cannot be written", async () => {
		const harness = createLostLaunchHarness(false, async (worker) => {
			harness.closeRootSession(worker);
			vi.spyOn(harness.supervisor, "persistWorkerStopTombstone").mockImplementation(() => {
				throw new Error("disk full");
			});
		});
		workerLaunchTestState.forceMissingProcessStartId = false;
		await expect(harness.launch()).rejects.toThrow("removed while it was starting");
		expect.soft(harness.child().exitCode !== null || harness.child().signalCode !== null).toBe(true);
		expect.soft(harness.descriptorFiles()).toEqual([]);
	});

	it("leaves an unregistered worker's process alone when another daemon owns the socket", async () => {
		const harness = createLostLaunchHarness(true, async (worker) => {
			harness.closeRootSession(worker);
			harness.refuseRollbackCheck("supervisor_generation_stale");
		});
		const stopWorker = vi.spyOn(harness.supervisor, "stopWorker");
		try {
			await expect(harness.launch()).rejects.toThrow("supervisor_generation_stale");
			expect.soft(stopWorker).not.toHaveBeenCalled();
		} finally {
			const closed = waitForCapturedChildClose(harness.child());
			harness.child().kill("SIGKILL");
			await closed;
		}
	});

	it.each([false, true])(
		"fails a launch whose worker is being stopped and joins that stop (relaunch: %s)",
		async (relaunch) => {
			const releaseStop = createDeferred();
			let stopping: Promise<void> | undefined;
			const harness = createLostLaunchHarness(relaunch, async (worker) => {
				worker.client = {
					requestWorker: async () => {
						await releaseStop.promise;
						// Wait for the real exit, so that a launch that does not wait for this stop ends before it.
						const closed = waitForCapturedChildClose(harness.child());
						harness.child().kill("SIGKILL");
						await closed;
					},
					close: () => undefined,
				};
				// The stop starts during the final ownership check, after the older check for a cancelled recovery.
				const stopWorker = harness.supervisor.stopWorker;
				harness.supervisor.assertRecoveryAllowed.mockImplementationOnce(async () => {
					stopping = Reflect.apply(stopWorker, harness.supervisor, [worker, true, false, true]);
				});
				// The rollback joins the active stop; only then may that stop finish.
				harness.supervisor.stopWorker = function (...args) {
					const joined = Reflect.apply(stopWorker, this, args);
					releaseStop.resolve();
					return joined;
				};
			});
			try {
				await expect(harness.launch()).rejects.toThrow();
				// Check before the cleanup below, which would finish a stop that the rollback did not wait for.
				expect.soft(harness.supervisor.finalizeArchivedWorkerStop).toHaveBeenCalledOnce();
				expect.soft(harness.descriptorFiles()).toEqual([]);
				expect.soft(harness.workers.size).toBe(0);
			} finally {
				releaseStop.resolve();
				await stopping;
			}
		},
	);

	it.each([false, true])(
		"does not repeat an archive stop that finished during the launch (relaunch: %s)",
		async (relaunch) => {
			const harness = createLostLaunchHarness(relaunch, async (worker) => {
				const closed = waitForCapturedChildClose(harness.child());
				harness.child().kill("SIGKILL");
				await closed;
				await harness.supervisor.stopWorker(worker, true, true, true);
				throw new Error("worker connection closed");
			});
			await expect(harness.launch()).rejects.toThrow("worker connection closed");
			expect.soft(harness.supervisor.finalizeArchivedWorkerStop).toHaveBeenCalledOnce();
			expect.soft(harness.supervisor.reclaimStoppedWorkerCronLock).toHaveBeenCalledOnce();
			expect.soft(harness.descriptorFiles()).toEqual([]);
		},
	);

	it("rolls back a published worker when shutdown admission and rollback persistence fail (pi-cieby)", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-cancelled-launch-test-"));
		const descriptorDir = join(root, "descriptors");
		const markerPath = join(root, "startup-marker");
		mkdirSync(descriptorDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		workerLaunchTestState.capture = true;
		workerLaunchTestState.forceMissingProcessStartId = true;
		workerLaunchTestState.fixtureMode = "successful-gate";
		workerLaunchTestState.gateMarkerPath = markerPath;
		const cancellation = recoveryDeniedError("supervisor_recovery_cancelled");
		const rollbackPersistenceError = new Error("rollback persistence failed");
		const persistWorker = Reflect.get(DaemonSupervisor.prototype, "persistWorker");
		if (typeof persistWorker !== "function") {
			throw new Error("Could not access worker persistence");
		}
		let persistenceCalls = 0;
		const workers = new Map<string, unknown>();
		const connectWorker = vi.fn(async () => {
			await waitForStartupMarker(markerPath);
			throw cancellation;
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath: join(root, "supervisor.sock"),
			workers,
			shuttingDown: false,
			assertRecoveryAllowed: vi.fn(async () => undefined),
			connectWorker,
			persistWorker: vi.fn(function (this: object, worker: object) {
				persistenceCalls++;
				if (persistenceCalls === 2) {
					throw rollbackPersistenceError;
				}
				Reflect.apply(persistWorker, this, [worker]);
			}),
			log: vi.fn(),
		}) as {
			launchWorker(command: { type: "create"; config: { cwd: string; agentDir: string } }): Promise<unknown>;
		};

		await expect(supervisor.launchWorker({ type: "create", config: { cwd: root, agentDir: root } })).rejects.toBe(
			cancellation,
		);

		expect(readFileSync(markerPath, "utf8")).toBe("start\n");
		expect(connectWorker).toHaveBeenCalledOnce();
		expect(persistenceCalls).toBe(2);
		expect(workers.size).toBe(0);
		expect(readdirSync(descriptorDir).filter((name) => name.endsWith(".json"))).toEqual([]);
		const child = workerLaunchTestState.spawned.at(-1)?.child;
		expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
	});

	it("defers an eligible existing recovery when descriptor restoration fails", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-existing-restore-test-"));
		const descriptorDir = join(root, "descriptors");
		const markerPath = join(root, "startup-marker");
		mkdirSync(descriptorDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		workerLaunchTestState.capture = true;
		workerLaunchTestState.forceMissingProcessStartId = true;
		workerLaunchTestState.fixtureMode = "successful-gate";
		workerLaunchTestState.gateMarkerPath = markerPath;
		const cancellation = recoveryDeniedError("supervisor_recovery_cancelled");
		const restorationError = new Error("descriptor restoration failed");
		const persistWorker = Reflect.get(DaemonSupervisor.prototype, "persistWorker");
		if (typeof persistWorker !== "function") {
			throw new Error("Could not access worker persistence");
		}
		let persistenceCalls = 0;
		const existing = createExistingLaunchWorker(root, descriptorDir);
		const previousDescriptor = existing.descriptor;
		const workers = new Map<string, object>([[existing.descriptor.workerId, existing]]);
		const deferWorkerRecovery = vi.fn();
		const connectWorker = vi.fn(async () => {
			await waitForStartupMarker(markerPath);
			throw cancellation;
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath: join(root, "supervisor.sock"),
			workers,
			shuttingDown: false,
			assertRecoveryAllowed: vi.fn(async () => undefined),
			connectWorker,
			persistWorker: vi.fn(function (this: object, worker: object) {
				persistenceCalls++;
				if (persistenceCalls === 3) {
					throw restorationError;
				}
				Reflect.apply(persistWorker, this, [worker]);
			}),
			deferWorkerRecovery,
			log: vi.fn(),
		}) as {
			launchWorker(
				command: { type: "create"; config: { cwd: string; agentDir: string } },
				existing: object,
			): Promise<unknown>;
		};

		await expect(
			supervisor.launchWorker({ type: "create", config: { cwd: root, agentDir: root } }, existing),
		).rejects.toBe(cancellation);

		expect(persistenceCalls).toBe(3);
		expect(existing.descriptor).toBe(previousDescriptor);
		expect(workers.get(existing.descriptor.workerId)).toBe(existing);
		expect(deferWorkerRecovery).toHaveBeenCalledOnce();
		expect(deferWorkerRecovery).toHaveBeenCalledWith(existing, cancellation, false);
		const child = workerLaunchTestState.spawned.at(-1)?.child;
		expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
	});

	it("does not restore an existing recovery invalidated during rollback", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-existing-stop-race-test-"));
		const descriptorDir = join(root, "descriptors");
		const markerPath = join(root, "startup-marker");
		mkdirSync(descriptorDir, { recursive: true });
		supervisorRegistryDirs.add(root);
		workerLaunchTestState.capture = true;
		workerLaunchTestState.forceMissingProcessStartId = true;
		workerLaunchTestState.fixtureMode = "successful-gate";
		workerLaunchTestState.gateMarkerPath = markerPath;
		const cancellation = recoveryDeniedError("supervisor_recovery_cancelled");
		const existing = createExistingLaunchWorker(root, descriptorDir);
		const workers = new Map<string, object>([[existing.descriptor.workerId, existing]]);
		const deferWorkerRecovery = vi.fn();
		const stopWorker = Reflect.get(DaemonSupervisor.prototype, "stopWorker");
		if (typeof stopWorker !== "function") {
			throw new Error("Could not access worker shutdown");
		}
		let markRollbackStarted = () => {};
		const rollbackStarted = new Promise<void>((resolveStarted) => {
			markRollbackStarted = resolveStarted;
		});
		let releaseRollback = () => {};
		const rollbackRelease = new Promise<void>((resolveRelease) => {
			releaseRollback = resolveRelease;
		});
		const controlledStopWorker = vi.fn(async function (
			this: object,
			worker: object,
			removeDescriptor: boolean,
			force = false,
			archiveSession = false,
			recoveryCleanup = false,
			directChild?: object,
		) {
			if (recoveryCleanup) {
				markRollbackStarted();
				await rollbackRelease;
				return;
			}
			await Reflect.apply(stopWorker, this, [
				worker,
				removeDescriptor,
				force,
				archiveSession,
				recoveryCleanup,
				directChild,
			]);
		});
		const connectWorker = vi.fn(async () => {
			await waitForStartupMarker(markerPath);
			throw cancellation;
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir,
			socketPath: join(root, "supervisor.sock"),
			workers,
			shuttingDown: false,
			assertRecoveryAllowed: vi.fn(async () => undefined),
			connectWorker,
			stopWorker: controlledStopWorker,
			deferWorkerRecovery,
			log: vi.fn(),
		}) as {
			shuttingDown: boolean;
			launchWorker(
				command: { type: "create"; config: { cwd: string; agentDir: string } },
				existing: object,
			): Promise<unknown>;
			stopWorker(worker: object, removeDescriptor: boolean, force: boolean): Promise<void>;
		};

		const launchResult = supervisor
			.launchWorker({ type: "create", config: { cwd: root, agentDir: root } }, existing)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		await rollbackStarted;
		supervisor.shuttingDown = true;
		workerLaunchTestState.forceMissingProcessStartId = false;
		existing.descriptor.processStartId = getProcessStartId(existing.descriptor.pid);
		if (existing.descriptor.processStartId === undefined) {
			throw new Error("Could not identify launched worker before shutdown");
		}
		await supervisor.stopWorker(existing, true, true);
		releaseRollback();

		expect(await launchResult).toBe(cancellation);
		expect(existing.stopRevision).toBe(1);
		expect(existing.descriptor.stopRequestedAt).toBeDefined();
		expect(workers.size).toBe(0);
		expect(existsSync(existing.descriptorPath)).toBe(false);
		expect(deferWorkerRecovery).not.toHaveBeenCalled();
	});

	it.each(["SIGTERM before recovery rejection", "SIGTERM after recovery rejection", "archive"] as const)(
		"finishes the failed recovery stop with %s",
		async (scenario) => {
			const root = mkdtempSync(join(tmpdir(), "prime-supervisor-failed-recovery-"));
			supervisorRegistryDirs.add(root);
			const markerPath = join(root, "startup-marker");
			workerLaunchTestState.capture = true;
			workerLaunchTestState.fixtureMode = "successful-gate";
			workerLaunchTestState.gateMarkerPath = markerPath;
			const existing = createExistingLaunchWorker(root, root);
			const supervisorConfigPath = join(root, "supervisor-config");
			writeFileSync(supervisorConfigPath, "{}");
			const archive = scenario === "archive";
			const reached = createDeferred();
			const release = createDeferred();
			const stale = recoveryDeniedError("supervisor_generation_stale");
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				...createSupervisorSnapshotState(),
				defaultSessionConfig: { cwd: root, agentDir: root },
				socketPath: existing.descriptor.supervisorSocketPath,
				descriptorDir: root,
				supervisorConfigPath,
				pendingWorkerFate: archive ? { kind: "archive" } : { kind: "handoff" },
				stopSignal: archive ? undefined : "SIGTERM",
				workers: new Map([[existing.descriptor.workerId, existing]]),
				shuttingDown: false,
				async assertRecoveryAllowed() {
					if (!existing.intentionalStop) return;
					reached.resolve();
					await release.promise;
					throw stale;
				},
				async connectWorker() {
					await waitForStartupMarker(markerPath);
					const child = workerLaunchTestState.spawned.at(-1)!.child;
					Object.assign(existing, {
						client: {
							async request() {
								child.kill("SIGTERM");
								await waitForCapturedChildClose(child);
							},
							close() {},
						},
					});
					throw new Error("launch failed");
				},
				log: vi.fn(),
			}) as {
				shuttingDown: boolean;
				launchWorker(command: DaemonCommand, worker: object): Promise<unknown>;
				commitWorkerFate(requireOwnership: boolean): Promise<void>;
			};
			const launched = supervisor.launchWorker({ type: "create", config: { cwd: root, agentDir: root } }, existing);
			void launched.catch(() => undefined);
			try {
				await Promise.race([reached.promise, launched]);
				supervisor.shuttingDown = true;
				if (scenario !== "SIGTERM before recovery rejection") {
					release.resolve();
					await expect(launched).rejects.toBe(stale);
				}
				await supervisor.commitWorkerFate(false);
				expect(existsSync(existing.descriptorPath)).toBe(false);
				expect(existsSync(supervisorConfigPath)).toBe(false);
				expect(existing.descriptor).toMatchObject({ stopRequestedAt: expect.any(String), archiveOnStop: archive });
				if (!archive) expect(existing.descriptor).toHaveProperty("stopRequestedBySigterm", true);
			} finally {
				release.resolve();
				await expect(launched).rejects.toBe(stale);
			}
		},
	);

	const relaunchRollbackScenarios = [
		"archive",
		"release",
		"shutdown begins",
		"joined shutdown",
		"shutdown waiting for eviction",
		"late shutdown",
		"owned attach after rollback",
		"guard error",
		"user stop during admission",
		"no admission",
		"other session",
		"lost ownership",
	] as const;
	it.each(relaunchRollbackScenarios)(
		"peterkc/prime-agent#326 handles a failed relaunch rollback: %s",
		async (scenario) => {
			const root = mkdtempSync(join(tmpdir(), "prime-supervisor-admitted-rollback-"));
			supervisorRegistryDirs.add(root);
			process.env[supervisorRegistryDirEnv] = join(root, "owners");
			const markerPath = join(root, "startup-marker");
			workerLaunchTestState.capture = true;
			workerLaunchTestState.fixtureMode = "successful-gate";
			workerLaunchTestState.gateMarkerPath = markerPath;
			const existing = createExistingLaunchWorker(root, root);
			if (scenario === "owned attach after rollback") Object.assign(existing.descriptor, { ownerClientId: "owner" });
			const socketPath = existing.descriptor.supervisorSocketPath;
			const sessionId = "existing-session";
			// Session artifacts sit beside the session directory, so nest it inside the temporary root.
			const sessionFile = join(root, "sessions", `${sessionId}.jsonl`);
			mkdirSync(join(root, "sessions"));
			writeFileSync(sessionFile, "");
			Object.assign(existing.descriptor, { rootSessionId: sessionId, sessionFile });
			const cronStore = AgentCronJobStore.forSessionArtifacts();
			cronStore.registerSessionArtifact(sessionId, getSessionArtifactPathForFile(sessionFile, sessionId));
			await cronStore.createHeartbeat({
				activeSessionId: existing.descriptor.rootActiveSessionId,
				sessionId,
				sessionFile,
				cwd: root,
				prompt: "check",
				scheduleText: "every 5m",
			});
			const archive = vi.fn(async () => {});
			const supervisorConfigPath = join(root, "supervisor-config");
			writeFileSync(supervisorConfigPath, "{}");
			const ownership = await acquireDaemonSupervisorOwnership({
				socketPath,
				descriptorDir: root,
				agentDir: root,
				generation: "test-generation",
				appVersion: "test",
			});
			const admissionPath = join(root, "owners", "shutdown-admission.json");
			const waitForEviction = scenario === "shutdown waiting for eviction";
			const sweep = createDeferred();
			let persistAfterProbe: MockInstance | undefined;
			let joinedShutdown: Promise<void> | undefined;
			let lateAttach: Promise<unknown> | undefined;
			const recoverWorker = vi.fn(async () => {});
			const workers = new Map<string, typeof existing & { deferredRecovery?: Promise<void> }>([
				[existing.descriptor.workerId, existing],
			]);
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				...createSessionMoveState(),
				...createSupervisorSnapshotState(),
				defaultSessionConfig: { cwd: root, agentDir: root },
				socketPath,
				descriptorDir: root,
				supervisorConfigPath,
				ownership,
				workers,
				shuttingDown: false,
				startupComplete: true,
				pendingWorkerFate: { kind: "archive" },
				activeSessionMoves: new Set<string>(),
				protocolClientIds: new WeakMap(),
				catalog: { archive, stop: async () => {} },
				idleEvictionSweep: sweep.promise,
				cleanupSocket() {},
				snapshotCacheRoot: join(root, "cache"),
				recoverWorker,
				async connectWorker() {
					await waitForStartupMarker(markerPath);
					const child = workerLaunchTestState.spawned.at(-1)!.child;
					if (scenario === "late shutdown") {
						// No client or live process: the rollback can finish before its caller gets the promise.
						child.kill("SIGTERM");
						await waitForCapturedChildClose(child);
						throw new Error("launch failed");
					}
					Object.assign(existing, {
						client: {
							// The rollback stop runs between the launch failure and the admission check.
							async request() {
								vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
								if (scenario === "lost ownership") await ownership.release();
								else if (scenario === "joined shutdown") {
									// A later turn, so the rollback stop is recorded and the shutdown joins it.
									await Promise.resolve();
									supervisor.shuttingDown = true;
									joinedShutdown = supervisor.commitWorkerFate(false);
								} else if (waitForEviction) {
									joinedShutdown = supervisor.shutdown(0, { kind: "archive" });
								} else if (scenario === "guard error") {
									probes.mockImplementationOnce(async () => {
										persistAfterProbe = vi.spyOn(supervisor, "persistWorker");
										throw new Error("Registry guard timeout");
									});
								} else if (scenario !== "no admission" && scenario !== "other session") {
									writeScopedAdmission(join(root, "owners"), socketPath, 600_000);
								}
								if (scenario === "shutdown begins" || scenario === "user stop during admission") {
									const serving = supervisor.assertServingCurrentOwnership.bind(supervisor);
									vi.spyOn(supervisor, "assertServingCurrentOwnership").mockImplementationOnce(async () => {
										await serving();
										if (scenario === "user stop during admission") {
											await supervisor.stopWorker(existing, true, false, true);
											return;
										}
										// Starts while the admission probe is in flight; a later write would restore the file.
										supervisor.shuttingDown = true;
										rmSync(existing.descriptorPath);
									});
								}
								child.kill("SIGTERM");
								await waitForCapturedChildClose(child);
							},
							close() {},
						},
					});
					throw new Error("launch failed");
				},
				log: vi.fn(),
			}) as {
				launchWorker(command: DaemonCommand, worker: object): Promise<unknown>;
				commitWorkerFate(requireOwnership: boolean): Promise<void>;
				shutdown(exitCode: number, fate: { kind: "archive" }): Promise<never>;
				attachClient(client: object, command: DaemonCommand): Promise<unknown>;
				flipWorkerRosterEntriesInactive(worker: object): void;
				persistWorker(worker: object): void;
				stopWorker(worker: object, remove: boolean, force: boolean, archive: boolean): Promise<void>;
				assertRecoveryAllowed(): Promise<void>;
				assertServingCurrentOwnership(): Promise<void>;
				shuttingDown: boolean;
			};
			if (scenario === "late shutdown" || scenario === "owned attach after rollback") {
				const flip = supervisor.flipWorkerRosterEntriesInactive.bind(supervisor);
				vi.spyOn(supervisor, "flipWorkerRosterEntriesInactive").mockImplementationOnce((worker) => {
					flip(worker);
					// Commit after the last archive check but before the stop promise's finally handler.
					queueMicrotask(() => {
						if (scenario === "owned attach after rollback") {
							lateAttach = supervisor
								.attachClient(
									{ id: "owner" },
									{
										type: "attach",
										activeSessionId: existing.descriptor.rootActiveSessionId,
										launchEnv: {},
									},
								)
								.catch((error: unknown) => error);
							return;
						}
						supervisor.shuttingDown = true;
						joinedShutdown = supervisor.commitWorkerFate(false);
					});
				});
			}
			const exit = waitForEviction ? vi.spyOn(process, "exit").mockReturnValue(undefined as never) : undefined;
			const probes = vi.spyOn(supervisor, "assertRecoveryAllowed");
			const sessionPath = scenario === "other session" ? join(root, "sessions", "other.jsonl") : sessionFile;
			const relaunch = { type: "create", sessionPath, config: { cwd: root, agentDir: root } } as const;
			try {
				try {
					await expect(supervisor.launchWorker(relaunch, existing)).rejects.toThrow();
				} finally {
					sweep.resolve();
					await joinedShutdown;
				}
				const deferred = workers.get(existing.descriptor.workerId)?.deferredRecovery;

				if (scenario === "owned attach after rollback") {
					expect(await lateAttach).toBeInstanceOf(Error);
					expect(recoverWorker).not.toHaveBeenCalled();
					return;
				}
				if (
					scenario === "joined shutdown" ||
					scenario === "shutdown waiting for eviction" ||
					scenario === "late shutdown" ||
					scenario === "user stop during admission"
				) {
					if (waitForEviction) expect(exit).toHaveBeenCalledExactlyOnceWith(0);
					expect(workers.size).toBe(0);
					expect(deferred).toBeUndefined();
					expect(archive).toHaveBeenCalledExactlyOnceWith(sessionFile, sessionId);
					expect(cronStore.list().map((job) => job.status)).toEqual(["cancelled"]);
					expect(existsSync(existing.descriptorPath)).toBe(false);
					return;
				}
				if (scenario === "lost ownership") {
					expect(workers.size).toBe(0);
					expect(deferred).toBeUndefined();
					return;
				}
				if (scenario === "shutdown begins") {
					expect(workers.get(existing.descriptor.workerId)).toBe(existing);
					expect(existsSync(existing.descriptorPath)).toBe(false);
					expect(existing.intentionalStop).toBe(true);
					expect(deferred).toBeUndefined();
					return;
				}
				if (scenario === "other session") {
					const persisted = JSON.parse(readFileSync(existing.descriptorPath, "utf8"));
					expect(persisted.lifecycle).toBe("recovering");
					expect(persisted).not.toHaveProperty("rootSessionId");
					expect(persisted).not.toHaveProperty("sessionFile");
					return;
				}
				if (scenario === "guard error") {
					expect(deferred).toBeUndefined();
					expect(persistAfterProbe).toBeDefined();
					expect(persistAfterProbe).not.toHaveBeenCalled();
					expect(existing.intentionalStop).toBe(false);
				}
				if (scenario !== "archive" && scenario !== "guard error") {
					expect(workers.get(existing.descriptor.workerId)).toBe(existing);
					expect(JSON.parse(readFileSync(existing.descriptorPath, "utf8"))).toMatchObject({
						lifecycle: "recovering",
						rootSessionId: sessionId,
						sessionFile,
					});
				}
				if (scenario === "archive" || scenario === "guard error") {
					await supervisor.commitWorkerFate(false);
					expect(existsSync(existing.descriptorPath)).toBe(false);
					expect(existsSync(supervisorConfigPath)).toBe(false);
					expect(archive).toHaveBeenCalledExactlyOnceWith(sessionFile, sessionId);
					expect(cronStore.list().map((job) => job.status)).toEqual(["cancelled"]);
					await vi.advanceTimersByTimeAsync(5000);
				} else if (scenario === "release") {
					await vi.advanceTimersByTimeAsync(5000);
					// The probe reads the admission file, so await it before releasing.
					await expect(probes.mock.results.at(-1)!.value).rejects.toThrow("admission");
					expect(recoverWorker).not.toHaveBeenCalled();
					rmSync(admissionPath);
					await vi.advanceTimersByTimeAsync(5000);
					await deferred;
					await vi.advanceTimersByTimeAsync(10_000);
					expect(recoverWorker).toHaveBeenCalledExactlyOnceWith(existing);
					expect(workerLaunchTestState.spawned).toHaveLength(1);
					return;
				} else {
					expect(deferred).toBeUndefined();
					expect(existing.intentionalStop).toBe(false);
				}
				expect(recoverWorker).not.toHaveBeenCalled();
			} finally {
				exit?.mockRestore();
				vi.useRealTimers();
				await ownership.release();
			}
		},
	);

	it("persists a SIGTERM tombstone when joining a stop after a failed write", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-stop-write-"));
		supervisorRegistryDirs.add(root);
		const worker = createExistingLaunchWorker(root, root);
		const blocker = join(root, "blocked");
		writeFileSync(blocker, "");
		worker.descriptorPath = join(blocker, "worker.json");
		const stop = createDeferred();
		const stoppingWorker = Object.assign(worker, { stop: { promise: stop.promise, force: false } });
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, stoppingWorker]]),
			log() {
				// Remove the write fault before SIGTERM joins the in-flight stop.
				expect.soft(worker.descriptor.stopRequestedAt).toEqual(expect.any(String));
				rmSync(blocker);
				mkdirSync(blocker);
			},
		}) as { stopWorkersForSigterm(): Promise<void> };
		const shutdown = supervisor.stopWorkersForSigterm();
		try {
			expect(existsSync(worker.descriptorPath)).toBe(true);
			expect(JSON.parse(readFileSync(worker.descriptorPath, "utf8"))).toMatchObject({
				stopRequestedAt: expect.any(String),
				stopRequestedBySigterm: true,
			});
		} finally {
			stop.resolve();
			await shutdown;
		}
	});

	it("stops the worker even when both SIGTERM tombstone writes fail", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-sigterm-write-"));
		supervisorRegistryDirs.add(root);
		const worker = createExistingLaunchWorker(root, root);
		const blocker = join(root, "blocked");
		writeFileSync(blocker, "");
		worker.descriptorPath = join(blocker, "worker.json");
		const log = vi.fn();
		const supervisor = Object.assign(
			new DaemonSupervisor(worker.descriptor.supervisorSocketPath, {
				defaultSessionConfig: { cwd: root, agentDir: root },
				descriptorDir: root,
			}),
			{ workers: new Map([[worker.descriptor.workerId, worker]]), log },
		) as unknown as {
			shutdown(
				exitCode: number,
				fate: { kind: "handoff" | "archive" | "preserve"; force?: boolean },
			): Promise<never>;
		};
		const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
			throw new Error(`exit ${code}`);
		});
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
		const closed = once(child, "close");
		try {
			await once(child, "spawn");
			const pid = child.pid!;
			const processStartId = getProcessStartId(pid);
			if (!processStartId) throw new Error("Fixture worker process identity missing");
			Object.assign(worker.descriptor, { pid, processStartId });
			Object.assign(worker, {
				client: {
					async request() {
						if (child.kill("SIGTERM")) await closed;
					},
					close() {},
				},
			});
			await expect.soft(supervisor.shutdown(143, { kind: "preserve" })).rejects.toThrow("exit 143");
			expect.soft(child.signalCode).toBe("SIGTERM");
			expect(log).toHaveBeenCalledWith(expect.stringContaining("worker stop tombstone"));
		} finally {
			exit.mockRestore();
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await closed;
		}
	});

	it.each(["clean exit", "force timeout"] as const)(
		"keeps a SIGTERM stop joined to a recovery stop after both tombstone writes fail: %s",
		async (outcome) => {
			const root = mkdtempSync(join(tmpdir(), "prime-supervisor-joined-write-"));
			supervisorRegistryDirs.add(root);
			const worker = createExistingLaunchWorker(root, root);
			const release = createDeferred();
			const publishing = createDeferred();
			// Use this test process only for the liveness probe. Never let the supervisor signal it.
			worker.descriptor.pid = process.pid;
			const supervisor = Object.assign(
				new DaemonSupervisor(worker.descriptor.supervisorSocketPath, {
					defaultSessionConfig: { cwd: root, agentDir: root },
					descriptorDir: root,
				}),
				{ workers: new Map([[worker.descriptor.workerId, worker]]), log: vi.fn() },
			) as unknown as {
				stopWorker(worker: object, remove: boolean): Promise<void>;
				persistWorker(worker: { descriptor: { stopRequestedBySigterm?: true } }): void;
				processIdentity(): string;
				shutdown(
					exitCode: number,
					fate: { kind: "handoff" | "archive" | "preserve"; force?: boolean },
				): Promise<never>;
			};
			Object.assign(worker, { client: { request: () => release.promise, close() {} } });
			const persist = supervisor.persistWorker.bind(supervisor);
			vi.spyOn(supervisor, "persistWorker").mockImplementation((resident) => {
				if (resident.descriptor.stopRequestedBySigterm) {
					publishing.resolve();
					throw new Error("tombstone write failed");
				}
				persist(resident);
			});
			const identity = vi
				.spyOn(supervisor, "processIdentity")
				.mockReturnValue(outcome === "clean exit" ? "gone" : "unknown");
			const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
			try {
				const existing = supervisor.stopWorker(worker, false).catch((error: Error) => error);
				expect(existsSync(worker.descriptorPath)).toBe(true);
				const shutdown = supervisor.shutdown(143, { kind: "preserve" });
				void shutdown.catch(() => undefined);
				await Promise.race([publishing.promise, shutdown]);
				release.resolve();
				await vi.advanceTimersByTimeAsync(4_000);
				await shutdown;
				const originalResult = await existing;
				expect(exit.mock.calls).toEqual([[143]]);
				expect(worker.descriptor).toMatchObject({
					stopRequestedAt: expect.any(String),
					stopRequestedBySigterm: true,
				});
				if (outcome === "clean exit") {
					expect(originalResult).toBeUndefined();
					expect(existsSync(worker.descriptorPath)).toBe(false);
				} else {
					expect(originalResult).toBeInstanceOf(Error);
					expect(identity.mock.calls.length).toBeGreaterThan(2);
					expect(worker.intentionalStop).toBe(true);
				}
			} finally {
				exit.mockRestore();
			}
		},
	);

	it.each([true, false])("restores a worker when its stop write fails (remove descriptor: %s)", async (remove) => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-aborted-stop-"));
		supervisorRegistryDirs.add(root);
		const worker = createExistingLaunchWorker(root, root);
		const blocker = join(root, "blocked");
		writeFileSync(blocker, "");
		worker.descriptorPath = join(blocker, "worker.json");
		Object.assign(worker.descriptor, { lifecycle: "ready" });
		const supervisor = Object.create(DaemonSupervisor.prototype) as {
			stopWorker(worker: object, remove: boolean): Promise<void>;
			isWorkerStopping(worker: object): boolean;
		};
		const before = { ...worker.descriptor };
		await expect(supervisor.stopWorker(worker, remove)).rejects.toThrow();
		expect.soft(worker.descriptor).toEqual(before);
		expect.soft(worker.intentionalStop).toBe(false);
		expect(supervisor.isWorkerStopping(worker)).toBe(false);
		expect(Reflect.get(worker, "stop")).toBeUndefined();
		rmSync(blocker);
		mkdirSync(blocker);
		Object.assign(supervisor, {
			...createSupervisorSnapshotState(),
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: true,
		});
		await supervisor.stopWorker(worker, remove);
	});

	it("fences recovery during direct child rollback even when the stop tombstone write fails", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-rollback-write-"));
		supervisorRegistryDirs.add(root);
		const worker = createExistingLaunchWorker(root, root);
		Object.assign(worker.descriptor, { ownerClientId: "saved-session-owner" });
		const blocker = join(root, "blocked");
		writeFileSync(blocker, "");
		worker.descriptorPath = join(blocker, "worker.json");
		const child = new ChildProcess();
		const closed = createDeferred();
		const release = createDeferred();
		const client = { requestWorker: () => release.promise, close() {} };
		Object.assign(worker, { client });
		const recoverWorker = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			assertRecoveryAllowed: vi.fn(async () => undefined),
			recoverWorker,
			log(message: string) {
				if (message.includes("worker rollback state")) {
					rmSync(blocker);
					mkdirSync(blocker);
					return;
				}
				if (!message.includes("stop tombstone")) return;
				expect.soft(worker.descriptor).toHaveProperty("ownerClientId", undefined);
				expect
					.soft(worker.descriptor)
					.toMatchObject({ stopRequestedAt: expect.any(String), stopRequestedBySigterm: true });
				expect.soft(worker.descriptor).not.toHaveProperty("archiveOnStop", true);
				rmSync(blocker);
				mkdirSync(blocker);
			},
		}) as DeferredRecoveryHarness & {
			stopWorker(
				worker: object,
				remove: boolean,
				force: boolean,
				archive: boolean,
				recovery: boolean,
				directChild: { child: ChildProcess; closed: Promise<void> },
			): Promise<void>;
			stopWorkersForSigterm(): Promise<void>;
		};
		const rollback = supervisor.stopWorker(worker, true, false, true, false, { child, closed: closed.promise });
		let shutdown: Promise<void> | undefined;
		try {
			await supervisor.handleWorkerClose(worker, client, new Error("worker closed during rollback"));
			expect.soft(recoverWorker).not.toHaveBeenCalled();
			rmSync(blocker, { recursive: true });
			writeFileSync(blocker, "");
			shutdown = supervisor.stopWorkersForSigterm();
			void shutdown.catch(() => undefined);
			const tombstone = JSON.parse(readFileSync(worker.descriptorPath, "utf8"));
			expect(tombstone).toMatchObject({ stopRequestedAt: expect.any(String), stopRequestedBySigterm: true });
			expect(tombstone).not.toHaveProperty("ownerClientId");
		} finally {
			Object.assign(child, { exitCode: 0 });
			closed.resolve();
			release.resolve();
			await Promise.all([rollback, shutdown]);
		}
	});

	it("attempts every shutdown cleanup step before exiting", async () => {
		const cleanupSocket = vi.fn(() => {
			throw new Error("daemon socket cleanup failed");
		});
		const leaseRelease = vi.fn(async () => {
			throw new Error("lease cleanup failed");
		});
		const ownershipRelease = vi.fn(async () => undefined);
		const log = vi.fn();
		const exit = vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
			throw new Error(`exit ${code}`);
		}) as typeof process.exit);
		type ShutdownHarness = {
			socketLease?: { release(): Promise<void> };
			ownership?: { release(): Promise<void> };
			shutdown(
				exitCode: number,
				fate: { kind: "handoff" | "archive" | "preserve"; force?: boolean },
			): Promise<never>;
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSessionMoveState(),
			shuttingDown: false,
			workers: new Map(),
			clients: new Set(),
			catalog: { stop: vi.fn(async () => undefined) },
			cleanupSocket,
			snapshotCacheRoot: "\0",
			socketLease: { release: leaseRelease },
			ownership: { release: ownershipRelease },
			log,
		}) as ShutdownHarness;

		try {
			await expect(supervisor.shutdown(42, { kind: "handoff" })).rejects.toThrow("exit 42");
			expect(cleanupSocket).toHaveBeenCalledOnce();
			expect(leaseRelease).toHaveBeenCalledOnce();
			expect(ownershipRelease).toHaveBeenCalledOnce();
			expect(log).toHaveBeenCalledWith(expect.stringContaining("daemon socket"));
			expect(log).toHaveBeenCalledWith(expect.stringContaining("supervisor cache"));
			expect(log).toHaveBeenCalledWith(expect.stringContaining("daemon socket lock"));
			expect(supervisor.socketLease).toBeUndefined();
			expect(supervisor.ownership).toBeUndefined();
			expect(exit).toHaveBeenCalledWith(42);
		} finally {
			exit.mockRestore();
		}
	});

	it("completes shutdown without awaiting an unsignalable worker finalizer", async () => {
		vi.useFakeTimers();
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-shutdown-finalization-test-"));
		supervisorRegistryDirs.add(root);
		const worker = {
			descriptor: {
				workerId: "worker-shutdown-finalization",
				pid: 111_123,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
				archiveOnStop: true,
			},
			client: undefined,
			summaries: new Map(),
			snapshotCache: new Map(),
			transcriptCaches: new Map(),
			snapshotGenerations: new Map(),
			snapshotLoads: new Map(),
			intentionalStop: true,
			stopRevision: 1,
			stopFinalization: new Promise<void>(() => {}),
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const exit = vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
			throw new Error(`exit ${code}`);
		}) as typeof process.exit);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation(() => {});
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(true);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		const catalogStop = vi.fn(async () => undefined);
		const log = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSessionMoveState(),
			shuttingDown: false,
			workers,
			clients: new Set(),
			persistWorkerStopTombstone: vi.fn(),
			hasPersistedWorkerDescriptors: vi.fn(() => true),
			catalog: { stop: catalogStop },
			cleanupSocket: vi.fn(),
			snapshotCacheRoot: join(root, "cache"),
			log,
		}) as {
			shutdown(
				exitCode: number,
				fate: { kind: "handoff" | "archive" | "preserve"; force?: boolean },
			): Promise<never>;
		};

		try {
			const shutdown = supervisor.shutdown(0, { kind: "archive", force: true }).then(
				() => undefined,
				(error: unknown) => error,
			);
			await vi.advanceTimersByTimeAsync(2000);
			await expect(shutdown).resolves.toEqual(new Error("exit 0"));

			expect(workers.has(worker.descriptor.workerId)).toBe(true);
			expect(killSpy).not.toHaveBeenCalled();
			expect(catalogStop).toHaveBeenCalledOnce();
			expect(worker.descriptor.archiveOnStop).toBe(true);
			expect(exit).toHaveBeenCalledWith(0);
		} finally {
			exit.mockRestore();
			killSpy.mockRestore();
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
		}
	});

	// test-policy: allow conditional-or-disabled-test -- Unix socket directory permissions do not apply to Windows.
	it.skipIf(process.platform === "win32").each(["TERM", "KILL"] as const)(
		"#175 completes supervisor shutdown when the tracked worker directory changes before %s",
		async (phase) => {
			vi.useFakeTimers();
			const root = mkdtempSync(join(tmpdir(), "pa175-shutdown-"));
			supervisorRegistryDirs.add(root);
			vi.stubEnv("TMPDIR", join(root, "é".repeat(60)));
			const dir = defaultDaemonSocketDir();
			supervisorRegistryDirs.add(dir);
			mkdirSync(dir, { mode: 0o700 });
			const worker = createExistingLaunchWorker(root, root);
			worker.descriptor.socketPath = join(dir, "worker.sock");
			worker.descriptor.pid = process.pid;
			worker.descriptor.processStartId = getProcessStartId(process.pid);
			expect(worker.descriptor.processStartId).toBeDefined();
			const workers = new Map([[worker.descriptor.workerId, worker]]);
			let alive = true;
			const catalogStop = vi.fn(async () => undefined);
			const exits = vi.spyOn(process, "exit").mockImplementation((code) => {
				throw new Error(`exit ${code}`);
			});
			const exists = vi.spyOn(childProcessModule, "processIdExists").mockImplementation(() => alive);
			const living = vi.spyOn(childProcessModule, "isProcessAlive").mockImplementation(() => alive);
			const signal = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation((_pid, kind) => {
				if (kind === "SIGTERM" && phase === "KILL") chmodSync(dir, 0o755);
				else alive = false;
			});
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				...createSessionMoveState(),
				shuttingDown: false,
				workers,
				clients: new Set(),
				persistWorker: vi.fn(),
				reclaimStoppedWorkerCronLock: vi.fn(),
				finalizeArchivedWorkerStop: vi.fn(async () => undefined),
				sessionInputPauses: new Map(),
				deleteWorkerDescriptor: vi.fn(),
				flipWorkerRosterEntriesInactive: vi.fn(),
				hasPersistedWorkerDescriptors: vi.fn(() => false),
				supervisorConfigPath: join(root, "config"),
				catalog: { stop: catalogStop },
				cleanupSocket: vi.fn(),
				snapshotCacheRoot: join(root, "cache"),
				log: vi.fn(),
			}) as {
				shutdown(
					exitCode: number,
					fate: { kind: "handoff" | "archive" | "preserve"; force?: boolean },
				): Promise<never>;
			};
			try {
				if (phase === "TERM") chmodSync(dir, 0o755);
				const shutdown = supervisor.shutdown(0, { kind: "archive", force: true }).then(
					() => undefined,
					(error: unknown) => error,
				);
				await vi.advanceTimersByTimeAsync(2000);
				await expect(shutdown).resolves.toEqual(new Error("exit 0"));
				expect(signal.mock.calls).toEqual(
					phase === "TERM"
						? [[process.pid, "SIGTERM"]]
						: [
								[process.pid, "SIGTERM"],
								[process.pid, "SIGKILL"],
							],
				);
				expect(workers.size).toBe(0);
				expect(catalogStop).toHaveBeenCalledOnce();
			} finally {
				exits.mockRestore();
				exists.mockRestore();
				living.mockRestore();
				signal.mockRestore();
				vi.unstubAllEnvs();
			}
		},
	);

	it("fences the startup socket and leaves resource cleanup to the startup failure path after lease compromise", () => {
		const cleanupSupervisorResources = vi.fn(async () => {});
		const fenceSupervisorSocket = vi.fn();
		const lease = new DaemonSocketPathLease("/tmp/daemon.sock", async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			shuttingDown: false,
			startupComplete: false,
			socketLease: lease,
			cleanupSupervisorResources,
			fenceSupervisorSocket,
			log: vi.fn(),
		}) as {
			shuttingDown: boolean;
			assertSocketLeaseHeld(): void;
			handleSocketLeaseCompromised(error: Error): void;
		};
		lease.onCompromised((error) => supervisor.handleSocketLeaseCompromised(error));

		lease.recordCompromise(new Error("lock refresh failed"));

		expect(supervisor.shuttingDown).toBe(true);
		expect(fenceSupervisorSocket).toHaveBeenCalledOnce();
		expect(cleanupSupervisorResources).not.toHaveBeenCalled();
		expect(() => supervisor.assertSocketLeaseHeld()).toThrow(/lease was compromised/);
	});

	it("#226 reports rejected lease-loss cleanup before exiting nonzero even when logging fails", async () => {
		const cleanupError = new Error("cleanup failed");
		const cleanupSupervisorResources = vi.fn(async () => {
			throw cleanupError;
		});
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const exited = createDeferred<number>();
		const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
			exited.resolve(Number(code));
			return undefined as never;
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			shuttingDown: false,
			startupComplete: true,
			cleanupSupervisorResources,
			fenceSupervisorSocket: vi.fn(),
			log: vi.fn(() => {
				throw new Error("log failed");
			}),
		}) as {
			shuttingDown: boolean;
			handleSocketLeaseCompromised(error: Error): void;
		};
		const lease = new DaemonSocketPathLease("/tmp/daemon.sock", async () => {});
		lease.onCompromised((error) => supervisor.handleSocketLeaseCompromised(error));

		try {
			lease.recordCompromise(new Error("lock refresh failed"));

			await expect(exited.promise).resolves.toBe(1);
			expect(supervisor.shuttingDown).toBe(true);
			expect(cleanupSupervisorResources).toHaveBeenCalledOnce();
			expect(consoleError).toHaveBeenCalledWith(expect.stringContaining(cleanupError.message));
			expect(consoleError.mock.invocationCallOrder.at(-1)).toBeLessThan(exit.mock.invocationCallOrder[0]);
		} finally {
			exit.mockRestore();
			consoleError.mockRestore();
		}
	});

	it("#226 fences lease loss without interrupting an in-progress shutdown", async () => {
		const cleanupSupervisorResources = vi.fn(async () => {});
		const fenceSupervisorSocket = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			shuttingDown: true,
			startupComplete: true,
			cleanupSupervisorResources,
			fenceSupervisorSocket,
			log: vi.fn(),
		}) as { handleSocketLeaseCompromised(error: Error): void };
		const lease = new DaemonSocketPathLease("/tmp/daemon.sock", async () => {});
		lease.onCompromised((error) => supervisor.handleSocketLeaseCompromised(error));
		const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);

		try {
			lease.recordCompromise(new Error("lock refresh failed"));
			await new Promise<void>((resolve) => setImmediate(resolve));

			expect(fenceSupervisorSocket).toHaveBeenCalledOnce();
			expect(exit).not.toHaveBeenCalled();
			expect(cleanupSupervisorResources).not.toHaveBeenCalled();
		} finally {
			exit.mockRestore();
		}
	});

	it.each([
		{ condition: "the descriptor scan fails", scanFails: true, expectedExit: 1 },
		{ condition: "shutdown succeeds", scanFails: false, expectedExit: 42 },
	])(
		"#226 completes an in-progress shutdown after lease loss when $condition",
		async ({ scanFails, expectedExit }) => {
			const { supervisor, lease, sweep, ownerPath, descriptorDir, supervisorConfigPath, catalogStop, log } =
				await createLeaseLossShutdownHarness();
			const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
			try {
				// Given a shutdown waiting for the idle eviction sweep, lose the lease before scanning descriptors.
				expect(existsSync(ownerPath)).toBe(true);
				const shutdown = supervisor.shutdown(scanFails ? 0 : 42, { kind: "archive" });
				lease.recordCompromise(new Error("lock refresh failed"));
				if (scanFails) rmSync(descriptorDir, { recursive: true });
				sweep.resolve();

				// Then shutdown releases ownership and exits once, reporting a failed scan before exit.
				await shutdown;
				expect(existsSync(ownerPath)).toBe(false);
				expect(catalogStop).toHaveBeenCalledOnce();
				expect(existsSync(supervisorConfigPath)).toBe(false);
				expect(exit.mock.calls).toEqual([[expectedExit]]);
				if (scanFails) {
					expect(log).toHaveBeenCalledWith(expect.stringMatching(/daemon shutdown.*ENOENT.*scandir/));
					expect(log.mock.invocationCallOrder.at(-1)).toBeLessThan(exit.mock.invocationCallOrder[0]);
				}
			} finally {
				exit.mockRestore();
			}
		},
	);

	it("#232 releases ownership before exiting when shutdown arrives during lease-loss cleanup", async () => {
		const { supervisor, lease, sweep, ownerPath } = await createLeaseLossShutdownHarness();
		const exits: Array<{ code: number; claimExists: boolean }> = [];
		const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
			exits.push({ code: Number(code), claimExists: existsSync(ownerPath) });
			return undefined as never;
		});
		supervisor.registerSignalHandlers();
		try {
			// Given a lease loss whose cleanup is waiting for the sweep, send shutdown and stop signals.
			expect(existsSync(ownerPath)).toBe(true);
			lease.recordCompromise(new Error("lock refresh failed"));
			const shutdown = supervisor.shutdown(0, { kind: "archive" }).then(() => existsSync(ownerPath));
			process.emit("SIGINT", "SIGINT");
			if (process.platform !== "win32") process.emit("SIGHUP", "SIGHUP");
			process.emit("SIGTERM", "SIGTERM");
			sweep.resolve();
			const claimExistsAfterShutdown = await shutdown;

			// Then the lease-loss exit is the only exit, and the claim is already gone.
			expect(exits).toEqual([{ code: 1, claimExists: false }]);
			expect(claimExistsAfterShutdown).toBe(false);
		} finally {
			supervisor.removeSignalHandlers?.();
			exit.mockRestore();
		}
	});

	it("rejects commands immediately after the supervisor is fenced", async () => {
		const writes: string[] = [];
		const client = {
			id: "client-fenced",
			socket: {
				destroyed: false,
				write: vi.fn((chunk: string) => {
					writes.push(chunk);
					return true;
				}),
			},
		} as unknown as DaemonSocketClient;
		const handleCommand = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			shuttingDown: true,
			generation: "fenced-generation",
			socketPath: "/tmp/fenced.sock",
			handleCommand,
		}) as {
			handleLine(target: DaemonSocketClient, line: string): Promise<void>;
		};

		await supervisor.handleLine(
			client,
			JSON.stringify(createDaemonCommandEnvelope({ type: "list" }, "command-fenced", "client-fenced")),
		);

		expect(writes.join(" ")).toContain("is shutting down");
		expect(handleCommand).not.toHaveBeenCalled();
	});

	it("does not poll a healthy supervisor after the startup check", async () => {
		vi.useFakeTimers();
		const daemon = createHarness(async () => true);

		daemon.scheduleSupervisorAvailabilityCheck("/tmp/supervisor.sock", 1500);
		await settleSupervisorAvailabilityCheck(daemon, 1500);
		expect(daemon.canConnectToSupervisor).toHaveBeenCalledOnce();

		await vi.advanceTimersByTimeAsync(60_000);
		expect(daemon.canConnectToSupervisor).toHaveBeenCalledOnce();
		expect(daemon.supervisorMonitorTimer).toBeUndefined();
	});

	it("skips socket probes while an authenticated supervisor connection is active", async () => {
		vi.useFakeTimers();
		const daemon = createHarness(async () => true);
		daemon.clients.add({ authenticated: true });
		daemon.supervisorClaims.set({}, {});

		daemon.scheduleSupervisorAvailabilityCheck("/tmp/supervisor.sock", 0);
		await vi.runAllTimersAsync();

		expect(daemon.canConnectToSupervisor).not.toHaveBeenCalled();
	});

	it("keeps the supervisor monitor armed after a replacement binds but exits before claiming", async () => {
		vi.useFakeTimers();
		// The supervisor socket is dead, comes up with the replacement launch,
		// then dies again before the replacement ever claims the worker.
		const probeResults = [false, true, false, false];
		let probeIndex = 0;
		const daemon = createHarness(async () => {
			const result = probeResults[Math.min(probeIndex, probeResults.length - 1)];
			probeIndex += 1;
			return result ?? false;
		});

		daemon.scheduleSupervisorAvailabilityCheck("/tmp/supervisor.sock", 1500);
		await settleSupervisorAvailabilityCheck(daemon, 1500);
		expect(daemon.canConnectToSupervisor).toHaveBeenCalledTimes(2);
		expect(daemon.launchReplacementSupervisor).toHaveBeenCalledOnce();
		// The replacement binding mid-launch restarts the orphan window...
		expect(daemon.supervisorAbsentSince).toBeUndefined();
		// ...but a bind is not an authenticated claim: the monitor must stay armed
		// instead of orphaning the worker if the replacement exits unclaimed.
		expect(daemon.supervisorMonitorTimer).toBeDefined();

		await settleSupervisorAvailabilityCheck(daemon, 5000);
		expect(daemon.launchReplacementSupervisor).toHaveBeenCalledTimes(2);
		expect(daemon.canConnectToSupervisor).toHaveBeenCalledTimes(4);
		expect(daemon.supervisorMonitorTimer).toBeDefined();
	});

	it.each(["invalid JSON", "read error"])(
		"relaunches and applies the orphan exit window after a SIGTERM record %s",
		async (kind) => {
			vi.useFakeTimers();
			const daemon = Object.assign(
				createHarness(async () => false),
				{
					sessions: new Map(),
					log: vi.fn(),
					shutdown: vi.fn(async () => {
						daemon.shuttingDown = true;
					}),
				},
			);
			const root = mkdtempSync(join(tmpdir(), "pa-stop-record-"));
			supervisorRegistryDirs.add(root);
			const socket = join(root, "daemon.sock");
			const descriptor = join(root, "worker.json");
			if (kind === "invalid JSON") writeFileSync(descriptor, "{");
			else mkdirSync(descriptor);
			vi.stubEnv(DAEMON_WORKER_RECOVERY_JOURNAL_ENV, join(root, "worker.recovery.jsonl"));
			vi.stubEnv("PRIME_AGENT_INTERNAL_WORKER_SUPERVISOR_LOST_EXIT_MS", "0");
			try {
				daemon.scheduleSupervisorAvailabilityCheck(socket, 1500);
				await settleSupervisorAvailabilityCheck(daemon, 1500);
				expect(daemon.launchReplacementSupervisor).toHaveBeenCalledExactlyOnceWith(socket);
				expect(daemon.shutdown).toHaveBeenCalledExactlyOnceWith(0);
				expect(daemon.log).toHaveBeenCalledWith(expect.stringContaining(descriptor));
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("exits without launching when a SIGTERM stop record arrives under the replacement lock", async () => {
		const root = mkdtempSync(join(tmpdir(), "pa-stop-lock-"));
		supervisorRegistryDirs.add(root);
		vi.stubEnv(supervisorRegistryDirEnv, join(root, "owners"));
		vi.stubEnv(DAEMON_WORKER_RECOVERY_JOURNAL_ENV, join(root, "worker.recovery.jsonl"));
		const socket = join(root, "daemon.sock");
		const key = createHash("sha256").update(socket).digest("hex").slice(0, 12);
		const lock = join(root, `.supervisor-launch-${key}.lock`);
		const daemon = new AgentDaemon(join(root, "worker.sock"), {
			defaultSessionConfig: { agentDir: root, cwd: root },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
			worker: { authenticationToken: "token" },
		}) as unknown as {
			checkSupervisorAvailability(socket: string): Promise<void>;
			canConnectToSupervisor(socket: string): Promise<boolean>;
			log(message: string): void;
		};
		const probe = vi.spyOn(daemon, "canConnectToSupervisor").mockImplementation(async () => {
			if (existsSync(lock)) {
				writeFileSync(
					join(root, "worker.json"),
					JSON.stringify({
						pid: process.pid,
						authenticationToken: "token",
						stopRequestedAt: new Date().toISOString(),
						stopRequestedBySigterm: true,
					}),
				);
			}
			return false;
		});
		const log = vi.spyOn(daemon, "log").mockImplementation(() => {});
		const launch = vi.spyOn(childProcessModule, "spawnHidden").mockImplementation(() => {
			throw new Error("unexpected replacement launch");
		});
		const exited = new Error("worker exited");
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			expect(existsSync(lock)).toBe(false);
			throw exited;
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await expect(daemon.checkSupervisorAvailability(socket)).rejects.toBe(exited);
			expect(exit).toHaveBeenCalledExactlyOnceWith(0);
			expect(launch).not.toHaveBeenCalled();
		} finally {
			vi.clearAllTimers();
			exit.mockRestore();
			launch.mockRestore();
			log.mockRestore();
			probe.mockRestore();
			vi.unstubAllEnvs();
		}
	});

	it("retries when shutdown admission lookup fails", async () => {
		vi.useFakeTimers();
		const daemon = createHarness(async () => true);
		const registryDir = process.env[supervisorRegistryDirEnv];
		if (!registryDir) throw new Error("Supervisor registry test directory was not set");
		rmSync(registryDir, { recursive: true, force: true });
		writeFileSync(registryDir, "not a directory");

		daemon.scheduleSupervisorAvailabilityCheck("/tmp/supervisor.sock", 0);
		await settleSupervisorAvailabilityCheck(daemon, 0);
		expect(daemon.canConnectToSupervisor).not.toHaveBeenCalled();
		expect(daemon.supervisorMonitorTimer).toBeDefined();

		rmSync(registryDir, { force: true });
		mkdirSync(registryDir, { recursive: true });
		await settleSupervisorAvailabilityCheck(daemon, 5000);
		expect(daemon.canConnectToSupervisor).toHaveBeenCalledOnce();
	});

	it("recovers exactly once after shutdown admission clears", async () => {
		vi.useFakeTimers();
		const client = {};
		const worker: DeferredRecoveryWorker = {
			descriptor: {
				workerId: "worker-deferred-recovery",
				pid: process.pid,
				rootActiveSessionId: "active-deferred-recovery",
				lifecycle: "ready",
			},
			client,
			snapshotCache: new Map(),
			incomingTranscriptActiveSessionIds: new Set(),
			transcriptCaches: new Map(),
			duplicateIncomingTranscriptChunkIndexes: new Map(),
			snapshotTransferFrames: new Map<string, never>(),
			intentionalStop: false,
			stopRevision: 0,
		};
		let admissionActive = true;
		const assertRecoveryAllowed = vi.fn(async () => {
			if (admissionActive) {
				throw recoveryDeniedError("supervisor_recovery_cancelled");
			}
		});
		const persistWorker = vi.fn();
		const recoverWorker = vi.fn(async () => undefined);
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			assertRecoveryAllowed,
			persistWorker,
			recoverWorker,
		}) as DeferredRecoveryHarness;

		await supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));
		const deferredRecovery = worker.deferredRecovery;
		expect(deferredRecovery).toBeDefined();
		supervisor.deferWorkerRecovery(worker, new Error("duplicate close"));
		expect(worker.deferredRecovery).toBe(deferredRecovery);
		expect(worker.descriptor.lifecycle).toBe("ready");
		expect(persistWorker).not.toHaveBeenCalled();
		expect(recoverWorker).not.toHaveBeenCalled();

		admissionActive = false;
		await vi.advanceTimersByTimeAsync(5000);
		await deferredRecovery;

		expect(worker.descriptor.lifecycle).toBe("recovering");
		expect(worker.descriptor.lastError).toBe("worker disconnected");
		expect(persistWorker).toHaveBeenCalledOnce();
		expect(recoverWorker).toHaveBeenCalledOnce();
		expect(worker.deferredRecovery).toBeUndefined();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(recoverWorker).toHaveBeenCalledOnce();
	});

	it("resumes deferred recovery after a concurrent recovery is denied", async () => {
		vi.useFakeTimers();
		const client = {};
		const worker: DeferredRecoveryWorker = {
			descriptor: {
				workerId: "worker-concurrent-recovery",
				pid: process.pid,
				rootActiveSessionId: "active-concurrent-recovery",
				lifecycle: "ready",
			},
			client,
			snapshotCache: new Map(),
			incomingTranscriptActiveSessionIds: new Set(),
			transcriptCaches: new Map(),
			duplicateIncomingTranscriptChunkIndexes: new Map(),
			snapshotTransferFrames: new Map<string, never>(),
			intentionalStop: false,
			stopRevision: 0,
		};
		let admissionActive = true;
		const assertRecoveryAllowed = vi.fn(async () => {
			if (admissionActive) {
				throw recoveryDeniedError("supervisor_recovery_cancelled");
			}
		});
		const persistWorker = vi.fn();
		const recoverWorker = vi.fn(async () => undefined);
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			assertRecoveryAllowed,
			persistWorker,
			recoverWorker,
		}) as DeferredRecoveryHarness;

		await supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));
		const deferredRecovery = worker.deferredRecovery;
		expect(deferredRecovery).toBeDefined();
		let startConcurrentRecovery: () => void = () => undefined;
		const concurrentRecoveryBarrier = new Promise<void>((resolve) => {
			startConcurrentRecovery = resolve;
		});
		const concurrentRecovery = (async () => {
			await concurrentRecoveryBarrier;
			await expect(assertRecoveryAllowed()).rejects.toMatchObject({ code: "supervisor_recovery_cancelled" });
		})().finally(() => {
			worker.recovery = undefined;
		});
		worker.recovery = concurrentRecovery;

		await vi.advanceTimersByTimeAsync(5000);
		expect(worker.deferredRecovery).toBe(deferredRecovery);
		expect(worker.descriptor.lifecycle).toBe("ready");
		expect(persistWorker).not.toHaveBeenCalled();
		expect(recoverWorker).not.toHaveBeenCalled();

		startConcurrentRecovery();
		await concurrentRecovery;
		expect(worker.recovery).toBeUndefined();
		admissionActive = false;
		await vi.advanceTimersByTimeAsync(5000);
		await deferredRecovery;

		expect(assertRecoveryAllowed).toHaveBeenCalledTimes(3);
		expect(worker.descriptor.lifecycle).toBe("recovering");
		expect(worker.descriptor.lastError).toBe("worker disconnected");
		expect(persistWorker).toHaveBeenCalledOnce();
		expect(recoverWorker).toHaveBeenCalledOnce();
		expect(worker.deferredRecovery).toBeUndefined();
	});

	it("cancels deferred recovery permanently after ownership loss", async () => {
		vi.useFakeTimers();
		const client = {};
		const worker: DeferredRecoveryWorker = {
			descriptor: {
				workerId: "worker-stale-recovery",
				pid: process.pid,
				rootActiveSessionId: "active-stale-recovery",
				lifecycle: "ready",
			},
			client,
			snapshotCache: new Map(),
			incomingTranscriptActiveSessionIds: new Set(),
			transcriptCaches: new Map(),
			duplicateIncomingTranscriptChunkIndexes: new Map(),
			snapshotTransferFrames: new Map<string, never>(),
			intentionalStop: false,
			stopRevision: 0,
		};
		let stale = false;
		const assertRecoveryAllowed = vi.fn(async () => {
			throw recoveryDeniedError(stale ? "supervisor_generation_stale" : "supervisor_recovery_cancelled");
		});
		const persistWorker = vi.fn();
		const recoverWorker = vi.fn(async () => undefined);
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			...createSupervisorSnapshotState(),
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			assertRecoveryAllowed,
			persistWorker,
			recoverWorker,
		}) as DeferredRecoveryHarness;

		await supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));
		const deferredRecovery = worker.deferredRecovery;
		expect(deferredRecovery).toBeDefined();
		stale = true;
		await vi.advanceTimersByTimeAsync(5000);
		await deferredRecovery;

		expect(worker.descriptor.lifecycle).toBe("ready");
		expect(worker.descriptor.lastError).toBeUndefined();
		expect(persistWorker).not.toHaveBeenCalled();
		expect(recoverWorker).not.toHaveBeenCalled();
		expect(worker.deferredRecovery).toBeUndefined();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(recoverWorker).not.toHaveBeenCalled();
	});

	it.each(recoveryEligibilityInvalidations)(
		"does not recover when $name during the ownership assertion",
		async ({ invalidate }) => {
			const client = {};
			const worker: DeferredRecoveryWorker = {
				descriptor: {
					workerId: "worker-eligibility-race",
					pid: process.pid,
					rootActiveSessionId: "active-eligibility-race",
					lifecycle: "ready",
				},
				client,
				snapshotCache: new Map(),
				incomingTranscriptActiveSessionIds: new Set(),
				transcriptCaches: new Map(),
				duplicateIncomingTranscriptChunkIndexes: new Map(),
				snapshotTransferFrames: new Map<string, never>(),
				intentionalStop: false,
				stopRevision: 0,
			};
			let resolveAssertion: () => void = () => undefined;
			const assertion = new Promise<void>((resolve) => {
				resolveAssertion = resolve;
			});
			const persistWorker = vi.fn();
			const recoverWorker = vi.fn(async () => undefined);
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				...createSupervisorSnapshotState(),
				workers: new Map([[worker.descriptor.workerId, worker]]),
				shuttingDown: false,
				assertRecoveryAllowed: vi.fn(() => assertion),
				persistWorker,
				recoverWorker,
			}) as DeferredRecoveryHarness;

			const handling = supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));
			invalidate(supervisor, worker);
			resolveAssertion();
			await handling;

			expect(worker.descriptor.lifecycle).toBe("ready");
			expect(worker.descriptor.lastError).toBeUndefined();
			expect(persistWorker).not.toHaveBeenCalled();
			expect(recoverWorker).not.toHaveBeenCalled();
		},
	);

	it("clears an intentional-stop tombstone before retrying a worker", async () => {
		type RetryWorker = {
			descriptor: {
				workerId: string;
				rootActiveSessionId: string;
				rootSessionId: string;
				lifecycle: "ready" | "recovering";
				consecutiveFailures: number;
				stopRequestedAt?: string;
				stopRequestedBySigterm?: boolean;
				archiveOnStop?: boolean;
			};
			intentionalStop: boolean;
			summaries: Map<string, SessionSummary>;
		};
		type RetryHarness = {
			workers: Map<string, RetryWorker>;
			persistWorker: ReturnType<typeof vi.fn>;
			recoverWorker: ReturnType<typeof vi.fn>;
			handleCommand(
				client: DaemonSocketClient,
				command: { type: "retry_worker"; activeSessionId: string },
			): Promise<unknown>;
		};
		const worker: RetryWorker = {
			descriptor: {
				workerId: "worker-1",
				rootActiveSessionId: "active-1",
				rootSessionId: "session-1",
				lifecycle: "ready",
				consecutiveFailures: 2,
				stopRequestedAt: new Date().toISOString(),
				stopRequestedBySigterm: true,
				archiveOnStop: true,
			},
			intentionalStop: true,
			summaries: new Map(),
		};
		const persistWorker = vi.fn(() => {
			expect(worker.intentionalStop).toBe(false);
			expect(worker.descriptor.stopRequestedAt).toBeUndefined();
			expect(worker.descriptor.stopRequestedBySigterm).toBeUndefined();
			expect(worker.descriptor.archiveOnStop).toBeUndefined();
			expect(worker.descriptor.lifecycle).toBe("recovering");
			expect(worker.descriptor.consecutiveFailures).toBe(0);
		});
		const recoverWorker = vi.fn(async () => {
			worker.descriptor.lifecycle = "ready";
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			persistWorker,
			recoverWorker,
			assertWorkerAccessibleToClient: vi.fn(),
		}) as RetryHarness;

		await supervisor.handleCommand({} as DaemonSocketClient, {
			type: "retry_worker",
			activeSessionId: worker.descriptor.rootSessionId,
		});

		expect(persistWorker).toHaveBeenCalledOnce();
		expect(recoverWorker).toHaveBeenCalledWith(worker);
		expect(persistWorker.mock.invocationCallOrder[0]).toBeLessThan(recoverWorker.mock.invocationCallOrder[0]!);
	});

	it("rejects retry while the worker is actively stopping", async () => {
		type RetryWorker = {
			descriptor: {
				workerId: string;
				rootActiveSessionId: string;
				rootSessionId: string;
				lifecycle: "ready";
				consecutiveFailures: number;
				stopRequestedAt: string;
				archiveOnStop: boolean;
			};
			intentionalStop: boolean;
			summaries: Map<string, SessionSummary>;
		};
		type RetryHarness = {
			stopWorker(worker: RetryWorker, removeDescriptor: boolean): Promise<void>;
			handleCommand(
				client: DaemonSocketClient,
				command: { type: "retry_worker"; activeSessionId: string },
			): Promise<unknown>;
		};
		const worker: RetryWorker = {
			descriptor: {
				workerId: "worker-stopping",
				rootActiveSessionId: "active-stopping",
				rootSessionId: "session-stopping",
				lifecycle: "ready",
				consecutiveFailures: 2,
				stopRequestedAt: new Date().toISOString(),
				archiveOnStop: true,
			},
			intentionalStop: true,
			summaries: new Map(),
		};
		const stopStarted = createDeferred<void>();
		const releaseStop = createDeferred<void>();
		const persistWorker = vi.fn();
		const recoverWorker = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			workerStopCounts: new Map(),
			stopWorkerUntracked: vi.fn(async () => {
				stopStarted.resolve();
				await releaseStop.promise;
			}),
			persistWorker,
			recoverWorker,
			assertWorkerAccessibleToClient: vi.fn(),
		}) as RetryHarness;

		const stopping = supervisor.stopWorker(worker, true);
		await stopStarted.promise;
		await expect(
			supervisor.handleCommand({} as DaemonSocketClient, {
				type: "retry_worker",
				activeSessionId: worker.descriptor.rootSessionId,
			}),
		).rejects.toThrow("Session worker is stopping; retry after it finishes");

		expect(worker.intentionalStop).toBe(true);
		expect(worker.descriptor.stopRequestedAt).toBeDefined();
		expect(worker.descriptor.archiveOnStop).toBe(true);
		expect(persistWorker).not.toHaveBeenCalled();
		expect(recoverWorker).not.toHaveBeenCalled();
		releaseStop.resolve();
		await stopping;
	});

	it("keeps a root kill registration through a synchronous shutdown event until exact cleanup", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-root-kill",
				pid: 123_456,
				processStartId: "proc:entry",
				rootActiveSessionId: "root-active",
				lifecycle: "ready" as const,
			},
			summaries: new Map<string, SessionSummary>([
				[
					"root-active",
					{ id: "root-active", sessionId: "root-session", activeSessionId: "root-active" } as SessionSummary,
				],
			]),
			snapshotCache: new Map(),
			transcriptCaches: new Map(),
			snapshotGenerations: new Map(),
			snapshotLoads: new Map(),
			intentionalStop: false,
			stopRevision: 0,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const deleteWorkerDescriptor = vi.fn();
		const stopWorkerUntracked = vi.fn(async (target: typeof worker, removeDescriptor: boolean) => {
			// The root-kill ownership and this exact stop are both active here.
			expect(supervisor.workerStopCounts.get(target)).toBe(2);
			expect(workers.get(target.descriptor.workerId)).toBe(target);
			workers.delete(target.descriptor.workerId);
			if (removeDescriptor) deleteWorkerDescriptor(target);
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			workerStopCounts: new Map(),
			clients: new Set(),
			shuttingDown: false,
			streamReconstructor: { observe: vi.fn() },
			invalidateWorkerSnapshot: vi.fn(),
			refreshWorkerSummaries: vi.fn(async () => undefined),
			persistWorkerStopTombstone: vi.fn(),
			deleteWorkerDescriptor,
			broadcastHeartbeatsChanged: vi.fn(),
			findWorkerForClient: vi.fn(async () => ({
				worker,
				summary: worker.summaries.get("root-active"),
			})),
			forwardToWorker: vi.fn(async () => {
				supervisor.handleWorkerFrame(worker, {
					header: { kind: "outbound", outboundType: "session_closed", activeSessionId: "root-active" },
					payload: Buffer.from(JSON.stringify({ type: "session_closed", reason: "shutdown" })),
				});
				// The event arrives before the forwarded kill resolves.
				expect(workers.get(worker.descriptor.workerId)).toBe(worker);
				expect(deleteWorkerDescriptor).not.toHaveBeenCalled();
				return success(undefined, "kill");
			}),
			stopWorkerUntracked,
		}) as {
			workers: typeof workers;
			workerStopCounts: Map<typeof worker, number>;
			handleCommand(
				client: DaemonSocketClient,
				command: { type: "kill"; activeSessionId: string },
			): Promise<unknown>;
			handleWorkerFrame(target: typeof worker, frame: PrivateFrame<DaemonWorkerFrameHeader>): void;
		};

		await expect(
			supervisor.handleCommand({} as DaemonSocketClient, { type: "kill", activeSessionId: "root-active" }),
		).resolves.toEqual(success(undefined, "kill"));
		expect(stopWorkerUntracked).toHaveBeenCalledWith(worker, true, false, true, false, undefined);
		expect(workers.has(worker.descriptor.workerId)).toBe(false);
		expect(deleteWorkerDescriptor).toHaveBeenCalledWith(worker);
		expect(supervisor.workerStopCounts.has(worker)).toBe(false);
	});

	function silentRootKill(
		stopFailure?: Error,
		connectionCloses: Promise<void> = Promise.resolve(),
		closingHeartbeatCapable = true,
	) {
		const worker = {
			descriptor: {
				workerId: "worker-silent",
				pid: 0x7fffffff,
				rootActiveSessionId: "root-active",
				lifecycle: "ready",
			},
			client: {} as object | undefined,
			closingHeartbeatCapable,
			stopRevision: 0,
		};
		const answers: Array<ReturnType<typeof createDeferred<DaemonResponse>>> = [];
		const stopProcess = vi.fn(async () => {
			await connectionCloses;
			// Closing the worker connection rejects every forward that is still pending.
			for (const answer of answers) answer.reject(new Error("Daemon worker client closed"));
			if (stopFailure) throw stopFailure;
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			workerStopCounts: new Map(),
			persistWorkerStopTombstone: vi.fn(),
			findWorkerForClient: async () => ({ worker, summary: { id: "root-active" } }),
			forwardToWorker: () => {
				const answer = createDeferred<DaemonResponse>();
				answers.push(answer);
				return answer.promise;
			},
			workerRosterEntries: () => [],
			stopWorkerUntracked: stopProcess,
		}) as {
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			handleWorkerFrame(target: typeof worker, frame: PrivateFrame<DaemonWorkerFrameHeader>): void;
		};
		return {
			worker,
			answers,
			stopProcess,
			kill: () =>
				supervisor.handleCommand({} as DaemonSocketClient, { type: "kill", activeSessionId: "root-active" }),
			frame: () =>
				supervisor.handleWorkerFrame(worker, {
					header: { kind: "outbound", outboundType: "roster_heartbeat" },
					payload: Buffer.alloc(0),
				}),
		};
	}

	async function withFakeIntervals(run: (passIntervals: (count: number) => Promise<void>) => Promise<void>) {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		try {
			await run(async (count) => {
				await vi.advanceTimersByTimeAsync(count * ROSTER_HEARTBEAT_INTERVAL_MS);
			});
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			kill.mockRestore();
			vi.useRealTimers();
		}
	}

	it.each(["ends", "times out"])(
		"peterkc/prime-agent#911 stops waiting for a silent worker after 3 intervals (stop %s)",
		async (outcome) => {
			await withFakeIntervals(async (passIntervals) => {
				const failure = outcome === "times out" ? new Error("Session worker did not stop") : undefined;
				const { kill, stopProcess } = silentRootKill(failure);
				const result = kill().catch((error: unknown) => error);
				await passIntervals(2);
				expect(stopProcess).not.toHaveBeenCalled();
				await passIntervals(1);
				expect(stopProcess).toHaveBeenCalledOnce();
				expect(await result).toEqual(failure ?? success(undefined, "kill"));
			});
		},
	);

	it("peterkc/prime-agent#911 waits for the worker's own kill answer while frames keep coming", async () => {
		await withFakeIntervals(async (passIntervals) => {
			const { kill, frame, answers, stopProcess } = silentRootKill();
			const result = kill();
			for (let interval = 0; interval < 6; interval++) {
				frame();
				await passIntervals(1);
			}
			expect(stopProcess).not.toHaveBeenCalled();
			const answer = success(undefined, "kill", { saved: true });
			answers[0]!.resolve(answer);
			await expect(result).resolves.toEqual(answer);
			expect(stopProcess).toHaveBeenCalledOnce();
		});
	});

	it("peterkc/prime-agent#911 does not cut off a worker that sends a frame after 2 silent intervals", async () => {
		await withFakeIntervals(async (passIntervals) => {
			const { kill, frame, answers, stopProcess } = silentRootKill();
			const result = kill();
			await passIntervals(2);
			frame();
			await passIntervals(1);
			expect(stopProcess).not.toHaveBeenCalled();
			const answer = success(undefined, "kill", { saved: true });
			answers[0]!.resolve(answer);
			await expect(result).resolves.toEqual(answer);
		});
	});

	it("peterkc/prime-agent#911 counts silent intervals again after a frame", async () => {
		await withFakeIntervals(async (passIntervals) => {
			const { kill, frame, stopProcess } = silentRootKill();
			const result = kill();
			await passIntervals(2);
			frame();
			await passIntervals(3);
			expect(stopProcess).not.toHaveBeenCalled();
			await passIntervals(1);
			expect(stopProcess).toHaveBeenCalledOnce();
			await result;
		});
	});

	it("peterkc/prime-agent#911 ends one process for two kills of a silent worker", async () => {
		await withFakeIntervals(async (passIntervals) => {
			// The stop closes the connection only after its shutdown request had time to be answered.
			const close = createDeferred();
			const { kill, stopProcess } = silentRootKill(undefined, close.promise);
			const results = Promise.all([kill(), kill()]);
			await passIntervals(3);
			close.resolve();
			await expect(results).resolves.toHaveLength(2);
			expect(stopProcess).toHaveBeenCalledOnce();
		});
	});

	it.each([
		"two kills",
		"finalizer",
		"unloaded",
		"no root transcript",
		"answered",
		"answered with loaded child",
		"rescinded",
		"rescinded during archival",
		"rescinded during cancellation",
		"replaced during root archive",
		"replaced during child archive",
		"retry after timeout",
		"child cancellation fails",
	] as const)("peterkc/prime-agent#911 preserves the stop schedule policy: %s", async (scenario) => {
		const root = mkdtempSync(join(tmpdir(), "prime-silent-stop-"));
		supervisorRegistryDirs.add(root);
		const sessions = join(root, "sessions");
		function saved(activeSessionId?: string) {
			const session = SessionManager.create(
				root,
				activeSessionId === "root" ? sessions : join(sessions, "children"),
			);
			session.appendMessage({ role: "user", content: "saved", timestamp: 1 });
			session.flushNow();
			return { activeSessionId, sessionId: session.getSessionId(), sessionFile: session.getSessionFile()! };
		}
		const parent = saved("root");
		const replacing = scenario === "replaced during root archive" || scenario === "replaced during child archive";
		const first = saved(scenario === "unloaded" || scenario === "answered" ? undefined : "child-one");
		const cancellationFails = scenario === "child cancellation fails";
		const children = cancellationFails ? [first, saved("child-two")] : [first];
		const store = AgentCronJobStore.forSessionArtifacts();
		const ledger = new RlmSpawnLedger(root, sessions);
		for (const child of children) {
			await ledger.appendSpawn({
				childId: child.sessionId,
				child: child.sessionFile,
				depth: 1,
				name: "child",
				parent: parent.sessionFile,
			});
			store.registerSessionArtifact(
				child.sessionId,
				getSessionArtifactPathForFile(child.sessionFile, child.sessionId),
			);
			await store.createHeartbeat({
				...child,
				activeSessionId: child.activeSessionId ?? "old-child",
				cwd: root,
				prompt: "check",
				scheduleText: "every 5m",
				now: new Date(0),
			});
		}
		const childJobsFile = join(
			getSessionArtifactPathForFile(first.sessionFile, first.sessionId),
			SESSION_SCHEDULED_JOBS_FILENAME,
		);
		const childJobs = readFileSync(childJobsFile);
		if (cancellationFails) writeFileSync(childJobsFile, "not JSON");
		const timedOut = scenario === "finalizer" || scenario === "retry after timeout";
		let alive = timedOut;
		let rescind = scenario === "rescinded";
		let roster = [parent, ...children, { ...first, activeSessionId: "unsaved-child", sessionFile: undefined }].map(
			(summary) => ({ summary }),
		);
		const answer = createDeferred<DaemonResponse>();
		const finishArchiveRequest = createDeferred();
		const client = {
			requestWorker: async () => {
				if (scenario === "two kills") await finishArchiveRequest.promise;
				if (rescind) worker.descriptor.stopRequestedAt = undefined;
			},
			close: () => answer.reject(new Error("Worker closed")),
		};
		const worker = {
			descriptor: {
				workerId: "worker-silent-schedules",
				pid: 0x7fffffff,
				rootActiveSessionId: "root",
				rootSessionId: scenario === "no root transcript" ? undefined : parent.sessionId,
				sessionFile: scenario === "no root transcript" ? undefined : parent.sessionFile,
				createCommand: { type: "create", noSession: scenario === "no root transcript" },
				stopRequestedAt: undefined as string | undefined,
			},
			client,
			closingHeartbeatCapable: true,
			stopRevision: 0,
			snapshotCache: new Map(),
			transcriptCaches: new Map(),
			stopFinalization: undefined as Promise<void> | undefined,
			silentStopChildren: undefined as Array<{ sessionId: string; sessionFile: string }> | undefined,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const createOrReuseWorker = vi.fn(async () => {});
		const replacementChildren = [{ sessionId: "successor-child", sessionFile: "successor-child.jsonl" }];
		const archive = vi.fn(async (file: string) => {
			if ((await readSessionInfo(file))?.state?.status !== "archived") {
				appendSessionStateToExistingFile(file, { status: "archived" }, root);
			}
			if (file === parent.sessionFile && scenario === "rescinded during archival") {
				worker.descriptor.stopRequestedAt = undefined;
			}
			if (replacing && file === (scenario === "replaced during root archive" ? parent : first).sessionFile) {
				// Simulate a new incarnation with its own stop already recorded.
				worker.descriptor.pid = 0x7ffffffe;
				worker.silentStopChildren = replacementChildren;
			}
		});
		const log = vi.fn();
		type StopFixture = {
			stopWorker(target: typeof worker, remove: boolean, force: boolean, shouldArchive: boolean): Promise<void>;
			finalizeArchivedWorkerStop(target: typeof worker): Promise<void>;
			handleCommand(target: DaemonSocketClient, command: DaemonCommand): Promise<unknown>;
			wakeDueScheduledSessions(): Promise<void>;
			retryWorkerRecovery(target: typeof worker): Promise<void>;
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			descriptorDir: root,
			workerRosterEntries: () => roster,
			findWorkerForClient: async () => ({ worker, summary: { id: "root" } }),
			forwardToWorker: () => answer.promise,
			stopWorker: (...args: Parameters<StopFixture["stopWorker"]>) => {
				// At stop entry the roster can already change. Cleanup must use the earlier snapshot.
				roster = [];
				return (DaemonSupervisor.prototype as unknown as StopFixture).stopWorker.call(supervisor, ...args);
			},
			processIdentity: () => (alive ? "current" : "gone"),
			recoverWorker: vi.fn(async () => {}),
			persistWorker: vi.fn(),
			deleteWorkerDescriptor: vi.fn(),
			sessionInputPauses: new Map(),
			flipWorkerRosterEntriesInactive: vi.fn(),
			catalog: { archive },
			rlmSpawnLedger: () => ledger,
			passiveScheduledJobsEpoch: 0,
			scheduledWakeFailures: new Map(),
			sessionFileCovered: () => workers.size > 0,
			createOrReuseWorker,
			scheduleScheduledSessionWakeRecompute: vi.fn(),
			notifyHeartbeatsChanged: vi.fn(),
			log,
		}) as StopFixture;
		const stop = () => supervisor.handleCommand({} as DaemonSocketClient, { type: "kill", activeSessionId: "root" });
		const signal = vi.spyOn(process, "kill").mockReturnValue(true);
		const exists = vi.spyOn(childProcessModule, "processIdExists").mockImplementation(() => alive);
		const liveness = vi.spyOn(childProcessModule, "isProcessAlive").mockImplementation(() => alive);
		const cancelJobs = AgentCronJobStore.prototype.cancelJobsForSession;
		const cancel = vi.spyOn(AgentCronJobStore.prototype, "cancelJobsForSession").mockImplementation(function (
			this: AgentCronJobStore,
			...args: Parameters<typeof cancelJobs>
		) {
			if (scenario === "rescinded during cancellation" && args[0].sessionId === first.sessionId)
				worker.descriptor.stopRequestedAt = undefined;
			return cancelJobs.call(this, ...args);
		});
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		try {
			const stopped = stop().catch((error: unknown) => error);
			const joined = scenario === "two kills" ? stop().catch((error: unknown) => error) : undefined;
			const answered = scenario === "answered" || scenario === "answered with loaded child";
			if (answered) answer.resolve(success(undefined, "kill"));
			await vi.advanceTimersByTimeAsync(3 * ROSTER_HEARTBEAT_INTERVAL_MS);
			finishArchiveRequest.resolve();
			if (timedOut) {
				await vi.advanceTimersByTimeAsync(2_000);
				expect(await stopped).toEqual(
					expect.objectContaining({ message: expect.stringContaining("did not stop") }),
				);
				alive = false;
				if (scenario === "retry after timeout") await supervisor.retryWorkerRecovery(worker);
				await vi.advanceTimersByTimeAsync(250);
				await worker.stopFinalization;
				if (scenario === "retry after timeout") {
					expect(archive).not.toHaveBeenCalled();
					Object.assign(supervisor, { forwardToWorker: async () => success(undefined, "kill") });
					expect(await stop()).toEqual(success(undefined, "kill"));
				}
			} else if (
				scenario === "rescinded" ||
				scenario === "rescinded during archival" ||
				scenario === "rescinded during cancellation" ||
				replacing
			) {
				expect(await stopped).toEqual(
					expect.objectContaining({ message: expect.stringContaining("relaunched during stop") }),
				);
				expect(store.list().map((job) => job.status)).toEqual([
					scenario === "replaced during child archive" ? "cancelled" : "active",
				]);
				if (replacing) expect(worker.silentStopChildren).toBe(replacementChildren);
				if (scenario === "rescinded during archival") expect(cancel.mock.calls).toHaveLength(1);
				if (scenario === "rescinded") {
					expect(archive).not.toHaveBeenCalled();
					rescind = false;
					Object.assign(supervisor, { forwardToWorker: async () => success(undefined, "kill") });
					expect(await stop()).toEqual(success(undefined, "kill"));
				}
			} else {
				expect(await stopped).toEqual(success(undefined, "kill"));
				if (joined) expect(await joined).toEqual(success(undefined, "kill"));
			}
			await supervisor.wakeDueScheduledSessions();
			const kept =
				scenario === "unloaded" ||
				answered ||
				scenario === "rescinded" ||
				scenario === "retry after timeout" ||
				scenario === "rescinded during archival" ||
				scenario === "rescinded during cancellation" ||
				scenario === "replaced during root archive";
			if (
				kept &&
				!replacing &&
				scenario !== "rescinded during archival" &&
				scenario !== "rescinded during cancellation"
			)
				expect(createOrReuseWorker).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
					type: "create",
					sessionPath: expect.stringContaining(parent.sessionId),
				});
			else expect(createOrReuseWorker).not.toHaveBeenCalled();
			if (cancellationFails) {
				expect(log).toHaveBeenCalledWith(expect.stringContaining(`Failed to clean up session ${first.sessionId}`));
				writeFileSync(childJobsFile, childJobs);
			} else {
				expect(log.mock.calls.filter(([message]) => message.startsWith("Failed to clean up"))).toEqual([]);
			}
			const shouldArchive = (child: typeof first) => !kept && (!cancellationFails || child !== first);
			for (const child of children) {
				expect(store.list().find((job) => job.sessionId === child.sessionId)?.status).toBe(
					shouldArchive(child) ? "cancelled" : "active",
				);
				expect((await readSessionInfo(child.sessionFile))?.state?.status === "archived").toBe(shouldArchive(child));
			}
			const archivesRoot = scenario !== "no root transcript";
			expect((await readSessionInfo(parent.sessionFile))?.state?.status === "archived").toBe(archivesRoot);
			expect(archive.mock.calls.filter(([file]) => file === parent.sessionFile)).toHaveLength(archivesRoot ? 1 : 0);
			if (scenario === "two kills") {
				await supervisor.finalizeArchivedWorkerStop(worker);
				expect(archive.mock.calls.filter(([file]) => file === first.sessionFile)).toHaveLength(1);
			}
		} finally {
			signal.mockRestore();
			exists.mockRestore();
			liveness.mockRestore();
			cancel.mockRestore();
			vi.useRealTimers();
		}
	});

	it("peterkc/prime-agent#911 does not give up on a kill whose worker connection is lost", async () => {
		await withFakeIntervals(async (passIntervals) => {
			const { kill, worker, answers, stopProcess } = silentRootKill();
			const result = kill().catch((error: unknown) => error);
			await passIntervals(2);
			worker.client = undefined;
			await passIntervals(4);
			expect(stopProcess).not.toHaveBeenCalled();
			const lost = new Error("Daemon worker socket closed");
			answers[0]!.reject(lost);
			expect(await result).toBe(lost);
		});
	});

	it("peterkc/prime-agent#911 waits as before for a silent worker without the heartbeat capability", async () => {
		await withFakeIntervals(async (passIntervals) => {
			const { kill, answers, stopProcess } = silentRootKill(undefined, undefined, false);
			const result = kill();
			await passIntervals(6);
			expect(stopProcess).not.toHaveBeenCalled();
			const answer = success(undefined, "kill", { saved: true });
			answers[0]!.resolve(answer);
			await expect(result).resolves.toEqual(answer);
			expect(stopProcess).toHaveBeenCalledOnce();
		});
	});

	it("peterkc/prime-agent#911 stores the heartbeat capability at every worker authentication", async () => {
		// An unknown value stands for a capability newer than this supervisor, which it ignores.
		const advertised = [["closing_heartbeat", "added_later"], []];
		vi.spyOn(DaemonWorkerClient.prototype, "connect").mockResolvedValue();
		vi.spyOn(DaemonWorkerClient.prototype, "waitForHello").mockResolvedValue({} as never);
		vi.spyOn(DaemonWorkerClient.prototype, "authenticateWorker").mockImplementation(async () => ({
			type: "response",
			command: "worker_auth",
			success: true,
			data: { capabilities: [DAEMON_WORKER_ROSTER_CAPABILITY, ...advertised.shift()!] },
		}));
		const worker: { descriptor: object; closingHeartbeatCapable?: boolean } = {
			descriptor: { socketPath: "unused", authenticationToken: "token" },
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			assertRecoveryAllowed: async () => {},
			supervisorAuthenticationClaim: () => ({}),
		}) as { connectWorker(target: typeof worker, timeoutMs: number): Promise<DaemonWorkerClient> };
		try {
			await supervisor.connectWorker(worker, 1000);
			expect(worker.closingHeartbeatCapable).toBe(true);
			await supervisor.connectWorker(worker, 1000);
			expect(worker.closingHeartbeatCapable).toBe(false);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("cancels an in-flight recovery after an intentional stop tombstone", async () => {
		vi.useFakeTimers();
		type RecoveryWorker = {
			descriptor: {
				workerId: string;
				pid: number;
				rootActiveSessionId: string;
				stopRequestedAt?: string;
			};
			intentionalStop: boolean;
			recovery?: Promise<void>;
		};
		type RecoveryHarness = {
			workers: Map<string, RecoveryWorker>;
			shuttingDown: boolean;
			recoverWorker(worker: RecoveryWorker): Promise<void>;
		};
		const worker: RecoveryWorker = {
			descriptor: { workerId: "worker-1", pid: process.pid, rootActiveSessionId: "active-1" },
			intentionalStop: false,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
		}) as RecoveryHarness;

		const recovery = supervisor.recoverWorker(worker);
		worker.intentionalStop = true;
		worker.descriptor.stopRequestedAt = new Date().toISOString();
		await vi.advanceTimersByTimeAsync(250);
		await recovery;

		expect(worker.recovery).toBeUndefined();
	});

	it("relaunches a crashed peer worker while shutdown holds another socket", async () => {
		vi.useFakeTimers();
		const root = mkdtempSync(join(tmpdir(), "prime-scoped-recovery-"));
		supervisorRegistryDirs.add(root);
		process.env[supervisorRegistryDirEnv] = root;
		const socketPath = join(root, "peer.sock");
		const ownership = await acquireDaemonSupervisorOwnership({
			socketPath,
			descriptorDir: root,
			generation: "peer",
			appVersion: "test",
			agentDir: root,
		});
		try {
			writeScopedAdmission(root, join(root, "target.sock"));
			const command = { type: "create", config: { cwd: root, agentDir: root } } as const;
			const worker = {
				descriptor: {
					workerId: "crashed-worker",
					pid: process.pid,
					ownerClientId: "peer-client",
					lifecycle: "recovering",
				},
				transientCreateCommand: command,
				launchEnv: {},
				intentionalStop: false,
			};
			const launchWorker = vi.fn(async () => worker);
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				socketPath,
				ownership,
				shuttingDown: false,
				workers: new Map([[worker.descriptor.workerId, worker]]),
				processIdentity: () => "gone",
				recoverUncertainWorkerOperations: async () => {},
				launchWorker,
			}) as { recoverWorker(worker: object): Promise<void> };

			const recovery = supervisor.recoverWorker(worker);
			await vi.advanceTimersByTimeAsync(250);
			await recovery;

			expect(launchWorker).toHaveBeenCalledExactlyOnceWith(command, worker, "peer-client");
		} finally {
			await ownership.release();
		}
	});

	it("fails closed after pid reuse without fresh runtime context", async () => {
		vi.useFakeTimers();
		type RecoveryWorker = {
			descriptor: {
				workerId: string;
				pid: number;
				processStartId: string;
				rootActiveSessionId: string;
				ownerClientId?: string;
				lifecycle?: string;
				consecutiveFailures: number;
				lastError?: string;
			};
			intentionalStop: boolean;
			stopRevision: number;
			recovery?: Promise<void>;
		};
		type RecoveryHarness = {
			workers: Map<string, RecoveryWorker>;
			shuttingDown: boolean;
			connectWorker: ReturnType<typeof vi.fn>;
			recoverUncertainWorkerOperations: ReturnType<typeof vi.fn>;
			launchWorker: ReturnType<typeof vi.fn>;
			persistWorker: ReturnType<typeof vi.fn>;
			assertRecoveryAllowed: ReturnType<typeof vi.fn>;
			recoverWorker(worker: RecoveryWorker): Promise<void>;
		};
		const worker: RecoveryWorker = {
			descriptor: {
				workerId: "worker-reused-pid",
				pid: process.pid,
				processStartId: "different-process-start",
				rootActiveSessionId: "active-1",
				consecutiveFailures: 0,
			},
			intentionalStop: false,
			stopRevision: 0,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			connectWorker: vi.fn(),
			recoverUncertainWorkerOperations: vi.fn(async () => {}),
			launchWorker: vi.fn(async () => worker),
			persistWorker: vi.fn(),
			assertRecoveryAllowed: vi.fn(async () => {}),
		}) as RecoveryHarness;

		const recovery = supervisor.recoverWorker(worker);
		await vi.advanceTimersByTimeAsync(250);
		await recovery;

		expect(supervisor.connectWorker).not.toHaveBeenCalled();
		expect(supervisor.recoverUncertainWorkerOperations).toHaveBeenCalledWith(worker);
		expect(supervisor.launchWorker).not.toHaveBeenCalled();
		expect(worker.descriptor.lifecycle).toBe("failed");
		expect(supervisor.persistWorker).toHaveBeenCalledWith(worker);
	});

	it("rejects create reuse when a failed worker cannot be safely reclaimed", async () => {
		const worker = {
			descriptor: {
				workerId: "failed-unreclaimed",
				rootActiveSessionId: "active-failed",
				lifecycle: "failed",
			},
		};
		const supervisor = Object.create(DaemonSupervisor.prototype) as {
			reuseWorkerForCreate(
				target: typeof worker,
				ownerClientId: undefined,
				sessionPath: string,
			): Promise<typeof worker>;
		};

		await expect(supervisor.reuseWorkerForCreate(worker, undefined, "/tmp/failed.jsonl")).rejects.toThrow(
			/failed worker/,
		);
	});

	/** A failed worker whose process identity is verifiably current (this test process). */
	function retryableWorkerFixture(prefix: string) {
		const root = {
			id: `active-${prefix}`,
			activeSessionId: `active-${prefix}`,
			sessionId: `session-${prefix}`,
			cwd: "/tmp",
		} as SessionSummary;
		const worker = {
			descriptor: {
				workerId: `worker-${prefix}`,
				rootActiveSessionId: `active-${prefix}`,
				rootSessionId: `session-${prefix}`,
				lifecycle: "failed" as string,
				pid: process.pid,
				processStartId: getProcessStartId(process.pid),
				stopRequestedAt: undefined as string | undefined,
			},
			client: undefined as { request: ReturnType<typeof vi.fn> } | undefined,
			recovery: undefined as Promise<void> | undefined,
			summaries: new Map<string, SessionSummary>(),
			intentionalStop: false,
			deferredRecoveryRounds: 0,
		};
		return { root, worker };
	}

	function retrySupervisor(worker: { descriptor: { workerId: string } }, overrides: Record<string, unknown>) {
		return Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			clients: new Set(),
			shuttingDown: false,
			persistWorker: vi.fn(),
			...overrides,
		}) as object;
	}

	it("retries recovery on create reuse for a failed worker with a current process identity", async () => {
		const { worker } = retryableWorkerFixture("failed-live");
		worker.deferredRecoveryRounds = 11;
		const recoverWorker = vi.fn(async () => {
			worker.descriptor.lifecycle = "ready";
		});
		const supervisor = retrySupervisor(worker, {
			recoverWorker,
			isWorkerReadyForCreate: (target: typeof worker) => target.descriptor.lifecycle === "ready",
		}) as unknown as {
			reuseWorkerForCreate(
				target: typeof worker,
				ownerClientId: undefined,
				sessionPath: string,
			): Promise<typeof worker>;
		};

		await expect(supervisor.reuseWorkerForCreate(worker, undefined, "/tmp/failed-live.jsonl")).resolves.toBe(worker);
		expect(recoverWorker).toHaveBeenCalledWith(worker);
		expect(worker.deferredRecoveryRounds).toBe(0);
	});

	it.each([false, true])("#178 forwards recovery compatibly to worker (staging=%s)", async (staging) => {
		const { worker } = retryableWorkerFixture("next-turn");
		worker.descriptor.lifecycle = "ready";
		const request = vi.fn(async (command: DaemonCommand) => success(command.id, command.type));
		worker.client = Object.assign(
			{ request },
			{ supportsServerCapability: (capability: string) => staging && capability === "staged_next_turn_recovery" },
		);
		const supervisor = retrySupervisor(worker, {}) as {
			forwardToWorker(target: typeof worker, command: DaemonCommand): Promise<DaemonResponse>;
		};
		const legacy: Extract<DaemonCommand, { type: "restore_next_turn" }> = {
			type: "restore_next_turn",
			activeSessionId: worker.descriptor.rootActiveSessionId,
			messages: [],
		};
		const ordinary = {
			role: "custom" as const,
			customType: "ordinary",
			content: "ordinary",
			display: false,
			timestamp: 1,
		};
		await expect(
			supervisor.forwardToWorker(worker, { ...legacy, type: "stage_next_turn", ordinaryMessages: [ordinary] }),
		).resolves.toMatchObject({
			command: "stage_next_turn",
			success: true,
		});
		await expect(
			supervisor.forwardToWorker(worker, { type: "release_next_turn", activeSessionId: legacy.activeSessionId }),
		).resolves.toMatchObject({ command: "release_next_turn", success: true });
		await expect(supervisor.forwardToWorker(worker, legacy)).resolves.toMatchObject({
			command: "restore_next_turn",
			success: true,
		});
		expect(request.mock.calls[0][0]).toMatchObject(
			staging ? { messages: [], ordinaryMessages: [ordinary] } : { messages: [ordinary] },
		);
		expect(request.mock.calls.map(([command]) => command.type)).toEqual(
			staging
				? ["stage_next_turn", "release_next_turn", "restore_next_turn"]
				: ["restore_next_turn", "restore_next_turn"],
		);
	});

	it("recovers a failed identity-current worker when a command is forwarded to it", async () => {
		const { root, worker } = retryableWorkerFixture("failed-root");
		const request = vi.fn(async () => ({ type: "response", command: "get_state", success: true, data: root }));
		const recoverWorker = vi.fn(async () => {
			worker.descriptor.lifecycle = "ready";
			worker.client = { request };
		});
		const supervisor = retrySupervisor(worker, { recoverWorker }) as unknown as {
			forwardToWorker(
				target: typeof worker,
				command: { type: "get_state"; activeSessionId: string },
			): Promise<{ success: boolean; data?: SessionSummary }>;
		};

		const response = await supervisor.forwardToWorker(worker, {
			type: "get_state",
			activeSessionId: "active-failed-root",
		});
		expect(recoverWorker).toHaveBeenCalledOnce();
		expect(response.success).toBe(true);
		expect(response.data?.workerState).toBe("ready");
	});

	it("joins an in-flight recovery instead of failing a concurrent forwarded command", async () => {
		const { root, worker } = retryableWorkerFixture("race");
		const request = vi.fn(async () => ({ type: "response", command: "get_state", success: true, data: root }));
		const release = createDeferred<void>();
		const recoverWorker = vi.fn(() => {
			worker.recovery = release.promise.then(() => {
				worker.descriptor.lifecycle = "ready";
				worker.client = { request };
				worker.recovery = undefined;
			});
			return worker.recovery;
		});
		const supervisor = retrySupervisor(worker, { recoverWorker }) as unknown as {
			forwardToWorker(
				target: typeof worker,
				command: { type: "get_state"; activeSessionId: string },
			): Promise<{ success: boolean }>;
		};

		const first = supervisor.forwardToWorker(worker, { type: "get_state", activeSessionId: "active-race" });
		await Promise.resolve();
		const second = supervisor.forwardToWorker(worker, { type: "get_state", activeSessionId: "active-race" });
		await Promise.resolve();
		release.resolve();
		const [firstResponse, secondResponse] = await Promise.all([first, second]);
		expect(firstResponse.success).toBe(true);
		expect(secondResponse.success).toBe(true);
		expect(recoverWorker).toHaveBeenCalledOnce();
	});

	it("runs at most one recovery ladder for a single attach touch", async () => {
		const { root, worker } = retryableWorkerFixture("double");
		worker.summaries.set("active-double", root);
		// Recovery exhausts and parks the same live worker failed again.
		const recoverWorker = vi.fn(async () => {
			worker.descriptor.lifecycle = "failed";
		});
		const supervisor = retrySupervisor(worker, { recoverWorker }) as unknown as {
			attachClient(
				client: DaemonSocketClient,
				command: { type: "attach"; activeSessionId: string },
			): Promise<unknown>;
		};
		seedSupervisorRoster(supervisor as object as Parameters<typeof seedSupervisorRoster>[0], worker);

		await expect(
			supervisor.attachClient({} as DaemonSocketClient, { type: "attach", activeSessionId: "active-double" }),
		).rejects.toThrow("Session worker is failed");
		expect(recoverWorker).toHaveBeenCalledOnce();
	});

	it("does not revive a stop-marked failed worker on attach", async () => {
		const { worker } = retryableWorkerFixture("stopped");
		worker.descriptor.stopRequestedAt = new Date().toISOString();
		worker.intentionalStop = true;
		const recoverWorker = vi.fn(async () => {});
		const persistWorker = vi.fn();
		const supervisor = retrySupervisor(worker, {
			recoverWorker,
			persistWorker,
			findWorkerForClient: vi.fn(async () => {
				throw new Error("Unknown active session: active-stopped");
			}),
		}) as unknown as {
			attachClient(
				client: DaemonSocketClient,
				command: { type: "attach"; activeSessionId: string },
			): Promise<unknown>;
		};

		await expect(
			supervisor.attachClient({} as DaemonSocketClient, { type: "attach", activeSessionId: "active-stopped" }),
		).rejects.toThrow("Unknown active session: active-stopped");
		expect(recoverWorker).not.toHaveBeenCalled();
		expect(persistWorker).not.toHaveBeenCalled();
		expect(worker.intentionalStop).toBe(true);
		expect(worker.descriptor.stopRequestedAt).toBeDefined();
		expect(worker.descriptor.lifecycle).toBe("failed");
	});

	it("answers a descriptor-known unaddressable root session with a structured recovering error", async () => {
		const { worker } = retryableWorkerFixture("gap");
		worker.descriptor.lifecycle = "recovering";
		const { worker: hexWorker } = retryableWorkerFixture("hex");
		hexWorker.descriptor.rootActiveSessionId = "00ff77aa11bb22cc";
		hexWorker.descriptor.rootSessionId = "0123456789abcdef";
		hexWorker.descriptor.lifecycle = "recovering";
		const supervisor = retrySupervisor(worker, {
			matchWorkers: () => [],
			refreshWorkerSummaries: vi.fn(async () => {}),
		}) as unknown as { findWorker(selector: string): Promise<unknown> };
		(supervisor as unknown as { workers: Map<string, unknown> }).workers.set("worker-hex", hexWorker);

		await expect(supervisor.findWorker("active-gap")).rejects.toMatchObject({
			name: "DaemonSessionRecoveringError",
			code: "session_recovering",
			activeSessionId: "active-gap",
		});
		// A stable-session-id selector still reports the ACTIVE id on the wire.
		await expect(supervisor.findWorker("session-gap")).rejects.toMatchObject({
			code: "session_recovering",
			activeSessionId: "active-gap",
		});
		// Suffix addressing follows the roster rule: an unambiguous hex suffix of a recovering root is recovering.
		await expect(supervisor.findWorker("77aa11bb22cc")).rejects.toMatchObject({
			code: "session_recovering",
			activeSessionId: "00ff77aa11bb22cc",
		});
		// Failed workers keep the unknown answer so clients take the create fallback that reclaims them.
		worker.descriptor.lifecycle = "failed";
		await expect(supervisor.findWorker("active-gap")).rejects.toThrow("Unknown active session: active-gap");
		await expect(supervisor.findWorker("missing")).rejects.toThrow("Unknown active session: missing");
	});

	it("waits for worker recovery before reusing a saved session", async () => {
		const root = { id: "active-root", activeSessionId: "active-root", sessionId: "session-root", cwd: "/tmp" };
		const recovery = createDeferred<void>();
		const worker = {
			descriptor: {
				workerId: "recovering-worker",
				rootActiveSessionId: root.activeSessionId,
				lifecycle: "recovering",
			},
			client: undefined as object | undefined,
			summaries: new Map<string, SessionSummary>(),
			recovery: recovery.promise,
			intentionalStop: false,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
		}) as {
			reuseWorkerForCreate(
				target: typeof worker,
				ownerClientId: undefined,
				sessionPath: string,
			): Promise<typeof worker>;
		};

		let settled = false;
		const reused = supervisor.reuseWorkerForCreate(worker, undefined, "/tmp/session.jsonl").finally(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);

		worker.descriptor.lifecycle = "ready";
		worker.client = {};
		worker.summaries.set(root.activeSessionId, root as SessionSummary);
		seedSupervisorRoster(supervisor, worker);
		recovery.resolve();

		await expect(reused).resolves.toBe(worker);
	});

	it("starts recovery before reusing a persisted recovering worker", async () => {
		const root = { id: "active-root", activeSessionId: "active-root", sessionId: "session-root", cwd: "/tmp" };
		const worker = {
			descriptor: {
				workerId: "persisted-recovering-worker",
				rootActiveSessionId: root.activeSessionId,
				lifecycle: "recovering",
			},
			client: undefined as object | undefined,
			summaries: new Map<string, SessionSummary>(),
			intentionalStop: false,
		};
		const recoverWorker = vi.fn(async () => {
			worker.descriptor.lifecycle = "ready";
			worker.client = {};
			worker.summaries.set(root.activeSessionId, root as SessionSummary);
			seedSupervisorRoster(supervisor, worker);
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			recoverWorker,
		}) as {
			reuseWorkerForCreate(
				target: typeof worker,
				ownerClientId: undefined,
				sessionPath: string,
			): Promise<typeof worker>;
		};

		await expect(supervisor.reuseWorkerForCreate(worker, undefined, "/tmp/session.jsonl")).resolves.toBe(worker);
		expect(recoverWorker).toHaveBeenCalledOnce();
	});

	it("starts recovery for a disconnected worker still marked ready", async () => {
		const root = { id: "active-root", activeSessionId: "active-root", sessionId: "session-root", cwd: "/tmp" };
		const worker = {
			descriptor: {
				workerId: "disconnected-ready-worker",
				rootActiveSessionId: root.activeSessionId,
				lifecycle: "ready",
			},
			client: undefined as object | undefined,
			summaries: new Map([[root.activeSessionId, root as SessionSummary]]),
			intentionalStop: false,
		};
		const recoverWorker = vi.fn(async () => {
			worker.client = {};
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			recoverWorker,
		}) as {
			reuseWorkerForCreate(
				target: typeof worker,
				ownerClientId: undefined,
				sessionPath: string,
			): Promise<typeof worker>;
		};
		seedSupervisorRoster(supervisor, worker);

		await expect(supervisor.reuseWorkerForCreate(worker, undefined, "/tmp/session.jsonl")).resolves.toBe(worker);
		expect(recoverWorker).toHaveBeenCalledOnce();
	});

	it("rejects recovered workers whose assigned root is still missing", async () => {
		const worker = {
			descriptor: {
				workerId: "rootless-worker",
				rootActiveSessionId: "active-root",
				lifecycle: "ready",
			},
			client: {},
			summaries: new Map<string, SessionSummary>(),
			recovery: Promise.resolve(),
			intentionalStop: false,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
		}) as {
			reuseWorkerForCreate(
				target: typeof worker,
				ownerClientId: undefined,
				sessionPath: string,
			): Promise<typeof worker>;
		};

		await expect(supervisor.reuseWorkerForCreate(worker, undefined, "/tmp/session.jsonl")).rejects.toThrow(
			"assigned root session is missing",
		);
	});

	it("preserves cached summaries when recovery omits the assigned root", async () => {
		const root = { id: "active-root", activeSessionId: "active-root", sessionId: "session-root", cwd: "/tmp" };
		const worker = {
			descriptor: {
				workerId: "root-omitting-worker",
				rootActiveSessionId: root.activeSessionId,
			},
			client: {
				request: vi.fn(async () =>
					success(undefined, "list", {
						sessions: [{ id: "other", activeSessionId: "other", sessionId: "session-other", cwd: "/tmp" }],
					}),
				),
			},
			summaries: new Map([[root.activeSessionId, root as SessionSummary]]),
			intentionalStop: false,
		};
		const supervisor = Object.create(DaemonSupervisor.prototype) as {
			refreshWorkerSummaries(target: typeof worker, recovery: boolean): Promise<void>;
		};

		await expect(supervisor.refreshWorkerSummaries(worker, true)).rejects.toThrow(
			"Session worker omitted its root session during recovery",
		);
		expect(worker.summaries.get(root.activeSessionId)).toBe(root);
	});

	it("ignores conflicting paths on workers unrelated to a session lookup", () => {
		const unrelated = {
			descriptor: {
				workerId: "unrelated",
				sessionFile: "/tmp/unrelated-a.jsonl",
				createCommand: { type: "create" as const, sessionPath: "/tmp/unrelated-b.jsonl" },
			},
			summaries: new Map(),
		};
		const target = {
			descriptor: {
				workerId: "target",
				sessionFile: "/tmp/target.jsonl",
				createCommand: { type: "create" as const, sessionPath: "/tmp/target.jsonl" },
			},
			summaries: new Map(),
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([
				[unrelated.descriptor.workerId, unrelated],
				[target.descriptor.workerId, target],
			]),
		}) as {
			findWorkerBySessionFile(sessionFile: string): typeof target | undefined;
		};

		expect(supervisor.findWorkerBySessionFile("/tmp/target.jsonl")).toBe(target);
	});

	it("reclaims a dead failed resident so a fresh create can reopen its session", async () => {
		const worker = {
			descriptor: { workerId: "failed-resident", pid: 42, lifecycle: "failed" as const },
			intentionalStop: false,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const recoverUncertainWorkerOperations = vi.fn(async () => {});
		const deleteWorkerDescriptor = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			sessionInputPauses: new Map(),
			processIdentity: vi.fn(() => "gone"),
			recoverUncertainWorkerOperations,
			deleteWorkerDescriptor,
		}) as {
			reclaimStaleWorkerRegistration(target: typeof worker): Promise<boolean>;
		};

		await expect(supervisor.reclaimStaleWorkerRegistration(worker)).resolves.toBe(true);
		expect(recoverUncertainWorkerOperations).toHaveBeenCalledWith(worker);
		expect(deleteWorkerDescriptor).toHaveBeenCalledWith(worker);
		expect(workers.has(worker.descriptor.workerId)).toBe(false);
	});

	it("stops only an identity-verified failed resident when a fresh create arrives", async () => {
		const worker = {
			descriptor: {
				workerId: "failed-live-resident",
				pid: 42,
				processStartId: "verified-start",
				lifecycle: "failed" as const,
			},
			intentionalStop: false,
		};
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			processIdentity: vi.fn(() => "current"),
			stopWorker,
		}) as {
			reclaimStaleWorkerRegistration(target: typeof worker, freshCreate?: boolean): Promise<boolean>;
		};

		await expect(supervisor.reclaimStaleWorkerRegistration(worker)).resolves.toBe(false);
		expect(stopWorker).not.toHaveBeenCalled();
		await expect(supervisor.reclaimStaleWorkerRegistration(worker, true)).resolves.toBe(true);
		expect(stopWorker).toHaveBeenCalledWith(worker, true, true);
	});

	it("continues startup recovery after live workers time out during adoption", async () => {
		type AdoptionWorker = {
			descriptor: {
				workerId: string;
				pid: number;
				processStartId?: string;
				rootActiveSessionId: string;
				lifecycle?: string;
				consecutiveFailures: number;
				lastError?: string;
			};
		};
		const processStartId = getProcessStartId(process.pid);
		expect(processStartId).toBeDefined();
		const workers: AdoptionWorker[] = ["slow-verified", "slow-unverified", "healthy"].map((workerId) => ({
			descriptor: {
				workerId,
				pid: process.pid,
				...(workerId === "slow-unverified" ? {} : { processStartId: processStartId! }),
				rootActiveSessionId: `${workerId}-active`,
				consecutiveFailures: 0,
			},
		}));
		const pendingRecovery = new Promise<void>(() => {});
		const recoverWorker = vi.fn(() => pendingRecovery);
		const persistWorker = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			assertRecoveryAllowed: vi.fn(async () => {}),
			connectWorker: vi.fn(async () => {}),
			subscribeWorker: vi.fn(async () => {}),
			refreshWorkerSummaries: vi.fn(async (worker: AdoptionWorker) => {
				if (worker.descriptor.workerId.startsWith("slow")) {
					throw new DaemonWorkerProbeTimeoutError("Timed out waiting for daemon worker response to list");
				}
			}),
			recoverWorker,
			persistWorker,
			broadcastHeartbeatsChanged: vi.fn(),
			log: vi.fn(),
		}) as {
			adoptOrRecoverWorker(worker: AdoptionWorker): Promise<void>;
		};

		await expect(
			Promise.all(workers.map((worker) => supervisor.adoptOrRecoverWorker(worker))),
		).resolves.toBeDefined();

		expect(recoverWorker).toHaveBeenCalledTimes(2);
		expect(workers.map((worker) => worker.descriptor.lifecycle)).toEqual(["recovering", "recovering", "ready"]);
		expect(persistWorker).toHaveBeenCalledTimes(3);
	});

	it("preserves authentication rejection outside the probe-timeout recovery path", async () => {
		const processStartId = getProcessStartId(process.pid);
		expect(processStartId).toBeDefined();
		const worker = {
			descriptor: {
				workerId: "worker-auth-rejected",
				pid: process.pid,
				processStartId: processStartId!,
				rootActiveSessionId: "active-auth",
				consecutiveFailures: 0,
				socketPath: "/tmp/worker-auth-rejected.sock",
				authenticationToken: "stale-token",
			},
			client: undefined,
		};
		const authError = new DaemonWorkerAuthenticationError(
			"Timed out connecting to daemon session worker: invalid token",
		);
		const connect = vi.spyOn(DaemonWorkerClient.prototype, "connect").mockResolvedValue(undefined);
		const hello = vi.spyOn(DaemonWorkerClient.prototype, "waitForHello").mockResolvedValue({} as never);
		const authenticate = vi.spyOn(DaemonWorkerClient.prototype, "authenticateWorker").mockRejectedValue(authError);
		const close = vi.spyOn(DaemonWorkerClient.prototype, "close").mockImplementation(() => undefined);
		const recoverWorker = vi.fn(async () => undefined);
		const persistWorker = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			assertRecoveryAllowed: vi.fn(async () => undefined),
			supervisorAuthenticationClaim: vi.fn(() => ({
				supervisorGeneration: "generation",
				supervisorPid: process.pid,
				supervisorSocketPath: "/tmp/supervisor.sock",
			})),
			recoverWorker,
			persistWorker,
			log: vi.fn(),
		}) as {
			adoptOrRecoverWorker(target: typeof worker): Promise<void>;
		};

		try {
			await supervisor.adoptOrRecoverWorker(worker);

			expect(authenticate).toHaveBeenCalledOnce();
			expect(recoverWorker).toHaveBeenCalledWith(worker);
			expect(persistWorker).not.toHaveBeenCalled();
			expect(worker.descriptor).not.toHaveProperty("lifecycle", "recovering");
		} finally {
			connect.mockRestore();
			hello.mockRestore();
			authenticate.mockRestore();
			close.mockRestore();
		}
	});

	describe("peterkc/prime-agent#445 session worker recovery", () => {
		function recoverySetup(overrides: Record<string, unknown> = {}) {
			vi.useFakeTimers();
			const client = {};
			const worker = {
				descriptor: {
					workerId: "worker-445",
					pid: process.pid,
					rootActiveSessionId: "active-445",
					ownerClientId: undefined as string | undefined,
					lifecycle: "ready",
					consecutiveFailures: 0,
				},
				client: client as object | undefined,
				snapshotCache: new Map(),
				incomingTranscriptActiveSessionIds: new Set(),
				transcriptCaches: new Map(),
				duplicateIncomingTranscriptChunkIndexes: new Map(),
				snapshotTransferFrames: new Map(),
				intentionalStop: false,
				stopRevision: 0,
				recovery: undefined as Promise<void> | undefined,
				deferredRecovery: undefined as Promise<void> | undefined,
				deferredRecoveryRounds: 0,
			};
			const admission = { active: false };
			const markWorkerRosterEntries = vi.fn();
			const log = vi.fn();
			const stopWorker = vi.fn(async () => undefined);
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				...createSupervisorSnapshotState(),
				workers: new Map([[worker.descriptor.workerId, worker]]),
				shuttingDown: false,
				startupComplete: true,
				assertRecoveryAllowed: vi.fn(async () => {
					if (admission.active) throw recoveryDeniedError("supervisor_recovery_cancelled");
				}),
				processIdentity: () => "gone",
				recoverUncertainWorkerOperations: vi.fn(async () => undefined),
				dropPassiveRowsCoveredByWorkers: vi.fn(async () => undefined),
				scheduleScheduledSessionWakeRecompute: vi.fn(),
				notifyHeartbeatsChanged: vi.fn(),
				persistWorker: vi.fn(),
				markWorkerRosterEntries,
				stopWorker,
				log,
				...overrides,
			}) as {
				clients: Set<object>;
				adoptOrRecoverWorker(target: typeof worker): Promise<void>;
				handleWorkerClose(target: typeof worker, client: object, error: Error): Promise<void>;
				recoverWorker(target: typeof worker): Promise<void>;
				retryWorkerRecovery(target: typeof worker): Promise<void>;
				restartPreRosterWorker(target: typeof worker, observedProcessStartId: string | undefined): Promise<void>;
				scheduleOwnedWorkerCleanup(target: typeof worker): void;
				stopWorker(
					target: typeof worker,
					remove: boolean,
					force: boolean,
					archive: boolean,
					recovery: boolean,
				): Promise<void>;
				stopWorkerUntracked(
					target: typeof worker,
					remove: boolean,
					force: boolean,
					archive: boolean,
					recovery: boolean,
				): Promise<void>;
				workers: Map<string, object>;
				forwardToWorker(target: typeof worker, command: object): Promise<object>;
			};
			return { admission, client, log, markWorkerRosterEntries, stopWorker, supervisor, worker };
		}

		it.each([
			{ name: "an immediate", deferred: false },
			{ name: "a deferred", deferred: true },
		])("finishes $name recovery while every descriptor write fails", async ({ deferred }) => {
			const persistWorker = vi.fn(() => {
				throw new Error("disk full");
			});
			const { admission, client, log, markWorkerRosterEntries, supervisor, worker } = recoverySetup({
				persistWorker,
			});
			admission.active = deferred;

			await supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));
			expect(worker.deferredRecovery !== undefined).toBe(deferred);
			admission.active = false;
			await vi.advanceTimersByTimeAsync(20_000);

			expect(worker.descriptor.lifecycle).toBe("failed");
			expect(markWorkerRosterEntries).toHaveBeenLastCalledWith(worker, "failed");
			expect(persistWorker).toHaveBeenCalledTimes(2);
			expect(log).toHaveBeenCalledWith(expect.stringContaining("disk full"));
			expect(worker.recovery).toBeUndefined();
			expect(worker.deferredRecovery).toBeUndefined();
		});

		it.each([
			{ name: "stops a recovered worker after the grace time if its owner is gone", returns: false, stops: 1 },
			{ name: "keeps a recovered worker if its owner returns within the grace time", returns: true, stops: 0 },
		])("$name", async ({ returns, stops }) => {
			const { client, stopWorker, supervisor, worker } = recoverySetup({
				processIdentity: () => "current",
				connectWorker: vi.fn(async () => undefined),
				subscribeWorker: vi.fn(async () => undefined),
				refreshWorkerSummaries: vi.fn(async () => undefined),
				protocolClientId: (owner: { id: string }) => owner.id,
			});
			worker.descriptor.ownerClientId = "owner";

			await supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));
			await vi.advanceTimersByTimeAsync(1000);
			expect(worker.descriptor.lifecycle).toBe("ready");
			expect(stopWorker).not.toHaveBeenCalled();
			if (returns) supervisor.clients.add({ id: "owner" });
			await vi.advanceTimersByTimeAsync(30_000);

			expect(stopWorker).toHaveBeenCalledTimes(stops);
		});

		it.each([
			{ name: "answers at once", silent: false },
			{ name: "answers only later", silent: true },
		])("adopts a live worker that $name while no descriptor can be written", async ({ silent }) => {
			const connectWorker = vi.fn(async () => {
				if (silent && connectWorker.mock.calls.length === 1) throw new DaemonWorkerProbeTimeoutError("silent");
			});
			const { log, supervisor, worker } = recoverySetup({
				processIdentity: () => "current",
				connectWorker,
				subscribeWorker: vi.fn(async () => undefined),
				refreshWorkerSummaries: vi.fn(async () => undefined),
				persistWorker: vi.fn(() => {
					throw new Error("disk full");
				}),
			});
			worker.client = undefined;

			await supervisor.adoptOrRecoverWorker(worker);
			expect(worker.descriptor.lifecycle).toBe(silent ? "recovering" : "ready");
			await vi.advanceTimersByTimeAsync(1000);

			expect(worker.descriptor.lifecycle).toBe("ready");
			expect(connectWorker).toHaveBeenCalledTimes(silent ? 2 : 1);
			expect(worker.recovery).toBeUndefined();
			expect(worker.descriptor.consecutiveFailures).toBe(0);
			expect(log).toHaveBeenCalledWith(expect.stringContaining("disk full"));
		});

		it("keeps starting when a saved stop fails and its state cannot be written", async () => {
			const { log, supervisor, worker } = recoverySetup({
				persistWorker: vi.fn(() => {
					throw new Error("disk full");
				}),
				stopWorker: vi.fn(async () => {
					throw new Error("still running");
				}),
			});
			Object.assign(worker.descriptor, { processStartId: "start", stopRequestedAt: "2026-01-01T00:00:00.000Z" });

			await supervisor.adoptOrRecoverWorker(worker);

			expect(worker.descriptor).toMatchObject({ lifecycle: "failed", lastError: "still running" });
			expect(log).toHaveBeenCalledWith(expect.stringContaining("disk full"));
		});

		it("parks an unverifiable pre-roster worker when its state cannot be written", async () => {
			const { markWorkerRosterEntries, supervisor, worker } = recoverySetup({
				processIdentity: () => "unknown",
				persistWorker: vi.fn(() => {
					throw new Error("disk full");
				}),
			});

			await supervisor.restartPreRosterWorker(worker, undefined);

			expect(worker.descriptor.lifecycle).toBe("failed");
			expect(markWorkerRosterEntries).toHaveBeenLastCalledWith(worker, "failed");
		});

		it("logs a background recovery that rejects", async () => {
			const { client, log, supervisor, worker } = recoverySetup({
				recoverWorker: vi.fn(async () => {
					throw new Error("recovery broke");
				}),
			});

			await supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));
			await vi.advanceTimersByTimeAsync(0);

			expect(log).toHaveBeenCalledWith(expect.stringContaining("recovery broke"));
		});

		it.each([
			{ name: "removes a worker whose relaunch failed if its owner is gone", returns: false, writes: true },
			{ name: "removes it also if the rollback cannot save its state", returns: false, writes: false },
			{ name: "keeps a worker whose relaunch failed if its owner is back", returns: true, writes: true },
		])("$name", async ({ returns, writes }) => {
			const launchWorker = vi.fn(async () => {
				const rollback = supervisor.stopWorkerUntracked(worker, false, true, false, true);
				if (writes) await rollback;
				else await expect(rollback).rejects.toThrow("disk full");
				worker.intentionalStop = false;
				throw new Error("launch failed");
			});
			const { client, stopWorker, supervisor, worker } = recoverySetup({
				launchWorker,
				persistWorker: vi.fn(() => {
					if (!writes) throw new Error("disk full");
				}),
				invalidateWorkerSessionInputPauses: vi.fn(),
				reclaimStoppedWorkerCronLock: vi.fn(),
				flipWorkerRosterEntriesInactive: vi.fn(),
				broadcastHeartbeatsChanged: vi.fn(),
				protocolClientId: (owner: { id: string }) => owner.id,
			});
			Object.assign(worker, { launchEnv: {}, transientCreateCommand: { type: "create" } });
			Object.assign(worker.descriptor, { ownerClientId: "owner", pid: 0x7fffffff });
			supervisor.scheduleOwnedWorkerCleanup(worker);

			await supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));
			await vi.advanceTimersByTimeAsync(20_000);
			expect(launchWorker).toHaveBeenCalled();
			expect(worker.descriptor.lifecycle).toBe("failed");
			expect(stopWorker).not.toHaveBeenCalled();
			if (returns) supervisor.clients.add({ id: "owner" });
			await vi.advanceTimersByTimeAsync(30_000);

			expect(stopWorker).toHaveBeenCalledTimes(returns ? 0 : 1);
		});

		it("removes a worker whose owner cleanup fires while a rollback still stops its process", async () => {
			const answer = createDeferred<void>();
			const deleteWorkerDescriptor = vi.fn();
			const { supervisor, worker } = recoverySetup({
				stopWorker: Reflect.get(DaemonSupervisor.prototype, "stopWorker"),
				invalidateWorkerSessionInputPauses: vi.fn(),
				reclaimStoppedWorkerCronLock: vi.fn(),
				flipWorkerRosterEntriesInactive: vi.fn(),
				broadcastHeartbeatsChanged: vi.fn(),
				cancelEphemeralWorkerScheduledJobs: vi.fn(async () => true),
				deleteWorkerDescriptor,
			});
			worker.client = { request: () => answer.promise, close: vi.fn() };
			Object.assign(worker.descriptor, { ownerClientId: "owner", pid: 0x7fffffff });
			supervisor.scheduleOwnedWorkerCleanup(worker);

			const rollback = supervisor.stopWorker(worker, false, true, false, true);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(supervisor.workers.has(worker.descriptor.workerId)).toBe(true);
			answer.resolve();
			await rollback;

			expect(supervisor.workers.has(worker.descriptor.workerId)).toBe(false);
			expect(deleteWorkerDescriptor).toHaveBeenCalledWith(worker);
		});

		it("recovers a parked worker on the next command after a retry whose write failed", async () => {
			const persistWorker = vi.fn(() => {
				if (persistWorker.mock.calls.length === 1) throw new Error("disk full");
			});
			const answer = { success: true };
			const { supervisor, worker } = recoverySetup({
				processIdentity: () => "current",
				connectWorker: vi.fn(async () => {
					worker.client = { request: async () => answer };
				}),
				subscribeWorker: vi.fn(async () => undefined),
				refreshWorkerSummaries: vi.fn(async () => undefined),
				persistWorker,
			});
			worker.client = undefined;
			worker.descriptor.lifecycle = "failed";

			await expect(supervisor.forwardToWorker(worker, { type: "get_state" })).rejects.toThrow("disk full");
			const next = supervisor.forwardToWorker(worker, { type: "get_state" });
			const settled = expect(next).resolves.toMatchObject(answer);
			await vi.advanceTimersByTimeAsync(1000);

			await settled;
			expect(worker.descriptor.lifecycle).toBe("ready");
		});

		it("keeps a worker stopped when the write of an explicit retry fails", async () => {
			const { supervisor, worker } = recoverySetup({
				persistWorker: vi.fn(() => {
					throw new Error("disk full");
				}),
			});
			Object.assign(worker, { client: undefined, intentionalStop: true, deferredRecoveryRounds: 4 });
			Object.assign(worker.descriptor, {
				lifecycle: "failed",
				consecutiveFailures: 3,
				stopRequestedAt: "2026-01-01T00:00:00.000Z",
				stopRequestedBySigterm: true,
				archiveOnStop: true,
			});
			const before = { ...worker, descriptor: { ...worker.descriptor } };

			await expect(supervisor.retryWorkerRecovery(worker)).rejects.toThrow("disk full");

			expect(worker).toEqual(before);
		});

		it("does not count the wait for a shutdown admission as a probe round", async () => {
			const { admission, client, supervisor, worker } = recoverySetup();
			worker.deferredRecoveryRounds = 10;
			admission.active = true;

			await supervisor.handleWorkerClose(worker, client, new Error("worker disconnected"));

			expect(worker.descriptor.lifecycle).toBe("ready");
			expect(worker.deferredRecoveryRounds).toBe(10);
			expect(worker.deferredRecovery).toBeDefined();
			admission.active = false;
			await vi.advanceTimersByTimeAsync(5000);
			expect(worker.descriptor.lifecycle).toBe("recovering");
			await vi.advanceTimersByTimeAsync(1000);
			expect(worker.recovery).toBeUndefined();
		});
	});

	it("parks an unresponsive worker failed after the bounded probe rounds", () => {
		const worker = {
			descriptor: { workerId: "worker-stuck", pid: process.pid, rootActiveSessionId: "active-1" },
			deferredRecoveryRounds: 10,
		};
		const persistWorker = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			persistWorker,
			markWorkerRosterEntries: vi.fn(),
			log: vi.fn(),
		}) as { deferWorkerRecovery(target: typeof worker, error: Error): void };

		supervisor.deferWorkerRecovery(worker, new Error("still silent"));

		expect(worker.descriptor).toMatchObject({ lifecycle: "failed" });
		expect((worker as { deferredRecovery?: unknown }).deferredRecovery).toBeUndefined();
		expect(persistWorker).toHaveBeenCalled();
	});

	it.each([
		{ name: "verified", hasProcessIdentity: true, error: "Timed out waiting for daemon worker hello" },
		{ name: "identity-unavailable", hasProcessIdentity: false, error: "worker socket unavailable" },
	])("defers recovery without replacing a live $name worker", async ({ hasProcessIdentity, error }) => {
		vi.useFakeTimers();
		const processStartId = hasProcessIdentity ? getProcessStartId(process.pid) : undefined;
		if (hasProcessIdentity) expect(processStartId).toBeDefined();
		type RecoveryWorker = {
			descriptor: {
				workerId: string;
				pid: number;
				processStartId?: string;
				rootActiveSessionId: string;
				createCommand: { type: "create" };
				lifecycle?: string;
				consecutiveFailures: number;
			};
			intentionalStop: boolean;
			stopRevision: number;
		};
		const worker: RecoveryWorker = {
			descriptor: {
				workerId: `worker-${hasProcessIdentity ? "verified" : "unknown"}-identity`,
				pid: process.pid,
				...(processStartId ? { processStartId } : {}),
				rootActiveSessionId: "active-1",
				createCommand: { type: "create" },
				consecutiveFailures: 0,
			},
			intentionalStop: false,
			stopRevision: 0,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			connectWorker: vi.fn(async () => {
				throw hasProcessIdentity ? new DaemonWorkerProbeTimeoutError(error) : new Error(error);
			}),
			recoverUncertainWorkerOperations: vi.fn(async () => {}),
			launchWorker: vi.fn(async () => worker),
			persistWorker: vi.fn(),
			broadcastHeartbeatsChanged: vi.fn(),
			deferWorkerRecovery: vi.fn(),
			log: vi.fn(),
			assertRecoveryAllowed: vi.fn(async () => {}),
		}) as {
			recoverWorker(target: RecoveryWorker): Promise<void>;
			connectWorker: ReturnType<typeof vi.fn>;
			recoverUncertainWorkerOperations: ReturnType<typeof vi.fn>;
			launchWorker: ReturnType<typeof vi.fn>;
			deferWorkerRecovery: ReturnType<typeof vi.fn>;
		};

		const recovery = supervisor.recoverWorker(worker);
		await vi.advanceTimersByTimeAsync(6250);
		await recovery;

		expect(supervisor.connectWorker).toHaveBeenCalledTimes(3);
		expect(supervisor.recoverUncertainWorkerOperations).not.toHaveBeenCalled();
		expect(supervisor.launchWorker).not.toHaveBeenCalled();
		expect(supervisor.deferWorkerRecovery).toHaveBeenCalledWith(worker, expect.any(Error));
		expect(worker.descriptor.lifecycle).toBe("recovering");
	});

	it("reports a stop-tombstoned worker as stopping, not ready", () => {
		const worker = {
			descriptor: {
				workerId: "worker-tombstoned",
				pid: process.pid,
				lifecycle: "ready" as const,
				stopRequestedAt: new Date().toISOString(),
			},
			client: {},
			intentionalStop: false,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {}) as {
			effectiveWorkerState(target: object): string;
		};

		expect(supervisor.effectiveWorkerState(worker)).toBe("stopping");
	});

	it("never reports a disconnected worker as ready", () => {
		const worker = {
			descriptor: { workerId: "worker-disconnected", pid: process.pid, lifecycle: "ready" as const },
			client: undefined,
			intentionalStop: false,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {}) as {
			effectiveWorkerState(target: object): string;
		};

		expect(supervisor.effectiveWorkerState(worker)).toBe("recovering");
	});

	it("reports a connected ready worker as ready", () => {
		const worker = {
			descriptor: { workerId: "worker-live", pid: process.pid, lifecycle: "ready" as const },
			client: {},
			intentionalStop: false,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {}) as {
			effectiveWorkerState(target: object): string;
		};

		expect(supervisor.effectiveWorkerState(worker)).toBe("ready");
	});

	it("keeps stopping workers listed with an honest state for busy-daemon checks", async () => {
		const makeWorker = (workerId: string, stopRequestedAt?: string) => ({
			descriptor: {
				workerId,
				pid: process.pid,
				rootActiveSessionId: `${workerId}-active`,
				lifecycle: "ready" as const,
				...(stopRequestedAt ? { stopRequestedAt } : {}),
			},
			client: {},
			intentionalStop: false,
			summaries: new Map([
				[
					`${workerId}-active`,
					{
						id: `${workerId}-active`,
						activeSessionId: `${workerId}-active`,
						sessionId: `${workerId}-session`,
						cwd: "/tmp",
					} as unknown as SessionSummary,
				],
			]),
		});
		const liveWorker = makeWorker("worker-live");
		const stoppingWorker = makeWorker("worker-stopping", new Date().toISOString());
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([
				[liveWorker.descriptor.workerId, liveWorker],
				[stoppingWorker.descriptor.workerId, stoppingWorker],
			]),
			clients: new Set(),
			refreshWorkerSummaries: vi.fn(async () => {}),
			log: vi.fn(),
		}) as {
			handleList(
				client: object,
				command: { id: string; type: "list" },
			): Promise<{
				success: boolean;
				data?: { sessions: Array<{ activeSessionId?: string; id: string; workerState?: string }> };
			}>;
		};
		seedSupervisorRoster(supervisor, liveWorker, stoppingWorker);

		const response = await supervisor.handleList({}, { id: "list-1", type: "list" });

		expect(response.success).toBe(true);
		const sessions = response.data?.sessions ?? [];
		expect(sessions.map((session) => [session.activeSessionId ?? session.id, session.workerState]).sort()).toEqual([
			["worker-live-active", "ready"],
			["worker-stopping-active", "stopping"],
		]);
	});

	it("adopts a tombstoned worker through identity-aware stop handling", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-adopted-stop",
				pid: 111_123,
				processStartId: "proc:original",
				stopRequestedAt: new Date().toISOString(),
				archiveOnStop: true,
			},
		};
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			assertRecoveryAllowed: vi.fn(async () => undefined),
			stopWorker,
			log: vi.fn(),
		}) as {
			adoptOrRecoverWorker(target: object): Promise<void>;
		};
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation(() => {});
		try {
			await supervisor.adoptOrRecoverWorker(worker);

			expect(killSpy).not.toHaveBeenCalled();
			expect(stopWorker).toHaveBeenCalledWith(worker, true, true, true);
		} finally {
			killSpy.mockRestore();
		}
	});

	it("captures the live process identity before an adoption stop when the descriptor has none", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-adopted-legacy",
				pid: process.pid,
				stopRequestedAt: new Date().toISOString(),
				archiveOnStop: false,
			} as { processStartId?: string },
		};
		const stopOrder: string[] = [];
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			assertRecoveryAllowed: vi.fn(async () => undefined),
			connectWorker: vi.fn(async () => {
				stopOrder.push("connect");
			}),
			persistWorker: vi.fn(() => {
				stopOrder.push("persist");
			}),
			stopWorker: vi.fn(async () => {
				stopOrder.push("stop");
			}),
			log: vi.fn(),
		}) as {
			adoptOrRecoverWorker(target: object): Promise<void>;
		};

		await supervisor.adoptOrRecoverWorker(worker);

		// Identity is captured and persisted before the stop runs, so stopWorker
		// and its finalizer can signal the live process instead of waiting forever.
		expect(worker.descriptor.processStartId).toBe(getProcessStartId(process.pid));
		expect(stopOrder).toEqual(["connect", "persist", "stop"]);
	});

	it("keeps an unverifiable identity untrusted when the adoption connect fails", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-adopted-unverified",
				pid: process.pid,
				stopRequestedAt: new Date().toISOString(),
				archiveOnStop: false,
			} as { processStartId?: string },
		};
		const persistWorker = vi.fn();
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			assertRecoveryAllowed: vi.fn(async () => undefined),
			connectWorker: vi.fn(async () => {
				throw new Error("connect refused");
			}),
			persistWorker,
			stopWorker,
			log: vi.fn(),
		}) as {
			adoptOrRecoverWorker(target: object): Promise<void>;
		};

		await supervisor.adoptOrRecoverWorker(worker);

		// The pid could belong to anything; never adopt an identity the socket
		// handshake did not confirm.
		expect(worker.descriptor.processStartId).toBeUndefined();
		expect(persistWorker).not.toHaveBeenCalled();
		expect(stopWorker).toHaveBeenCalledWith(worker, true, true, false);
	});

	it("finalizes a timed-out stop once the worker process dies", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-timed-out-stop",
				pid: process.pid,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		let alive = true;
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockImplementation(() => alive);
		try {
			supervisor.scheduleWorkerStopFinalization(worker);
			const finalization = worker.stopFinalization;
			expect(finalization).toBeDefined();

			await vi.advanceTimersByTimeAsync(500);
			expect(stopWorker).not.toHaveBeenCalled();

			alive = false;
			await vi.advanceTimersByTimeAsync(500);
			await finalization;

			expect(stopWorker).toHaveBeenCalledWith(worker, true, true, false);
			expect(worker.stopFinalization).toBeUndefined();
		} finally {
			aliveSpy.mockRestore();
		}
	});

	async function assertStuckStopFinalizes(dir?: string): Promise<void> {
		vi.useFakeTimers();
		const processStartId = getProcessStartId(process.pid);
		if (processStartId === undefined) {
			throw new Error("Could not identify test process");
		}
		const worker = {
			descriptor: {
				workerId: "worker-stuck-stop",
				pid: process.pid,
				processStartId,
				socketPath: dir === undefined ? undefined : join(dir, "worker.sock"),
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
				archiveOnStop: true,
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		let alive = true;
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockImplementation(() => alive);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation((_pid, signal) => {
			if (signal === "SIGKILL") {
				alive = false;
			}
		});
		try {
			supervisor.scheduleWorkerStopFinalization(worker);
			const finalization = worker.stopFinalization!.then(
				() => undefined,
				(error: unknown) => error,
			);
			await vi.advanceTimersByTimeAsync(1000);
			if (dir !== undefined) chmodSync(dir, 0o755);
			await vi.advanceTimersByTimeAsync(10_000);
			await expect(finalization).resolves.toBeUndefined();

			expect(killSpy).toHaveBeenCalledWith(worker.descriptor.pid, "SIGKILL");
			expect(stopWorker).toHaveBeenCalledWith(worker, true, true, true);
		} finally {
			aliveSpy.mockRestore();
			killSpy.mockRestore();
		}
	}

	it("escalates a stuck stop to SIGKILL before finalizing", () => assertStuckStopFinalizes());

	// test-policy: allow conditional-or-disabled-test -- Unix socket directory permissions do not apply to Windows.
	it.skipIf(process.platform === "win32")(
		"#175 escalates a stuck stop to SIGKILL before finalizing after the directory changes",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "pa175-finalize-"));
			supervisorRegistryDirs.add(root);
			vi.stubEnv("TMPDIR", join(root, "é".repeat(60)));
			const dir = defaultDaemonSocketDir();
			supervisorRegistryDirs.add(dir);
			try {
				mkdirSync(dir, { mode: 0o700 });
				await assertStuckStopFinalizes(dir);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("never follows a relaunched worker pid after a retry rescinds the stop", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-relaunched",
				pid: 111_111,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString() as string | undefined,
			},
			intentionalStop: true,
			stopRevision: 3,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(true);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation(() => {});
		try {
			supervisor.scheduleWorkerStopFinalization(worker);
			const finalization = worker.stopFinalization;

			// An explicit retry rescinds the stop and relaunches with a new pid
			// while the old process is still wedged.
			await vi.advanceTimersByTimeAsync(1000);
			worker.descriptor.stopRequestedAt = undefined;
			worker.intentionalStop = false;
			worker.stopRevision = 4;
			worker.descriptor.pid = 222_222;

			await vi.advanceTimersByTimeAsync(20_000);
			await finalization;

			// The healthy relaunched worker must never be signalled or stopped.
			expect(killSpy).not.toHaveBeenCalledWith(222_222, "SIGKILL");
			expect(killSpy).not.toHaveBeenCalled();
			expect(stopWorker).not.toHaveBeenCalled();
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
			killSpy.mockRestore();
		}
	});

	it("treats a recycled pid as gone instead of killing its new owner", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-recycled-pid",
				pid: 111_112,
				processStartId: "proc:original",
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const sessionLeaseModule = await import("../src/core/session-lease.js");
		// The pid is alive, but it now belongs to an unrelated process.
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(true);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation(() => {});
		const startIdSpy = vi.spyOn(sessionLeaseModule, "getProcessStartId").mockReturnValue("proc:recycled");
		try {
			supervisor.scheduleWorkerStopFinalization(worker);
			const finalization = worker.stopFinalization;

			await vi.advanceTimersByTimeAsync(20_000);
			await finalization;

			// The original worker is gone, so the stop is finalized without ever
			// signalling the unrelated pid owner.
			expect(killSpy).not.toHaveBeenCalled();
			expect(stopWorker).toHaveBeenCalledWith(worker, true, true, false);
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
			killSpy.mockRestore();
			startIdSpy.mockRestore();
		}
	});

	it("aborts stale stop cleanup when the worker was relaunched during an await", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-relaunched-during-stop",
				pid: 111_115,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString() as string | undefined,
				archiveOnStop: true,
			},
			client: undefined,
			summaries: new Map(),
			snapshotCache: new Map(),
			transcriptCaches: new Map(),
			snapshotGenerations: new Map(),
			snapshotLoads: new Map(),
			intentionalStop: true,
			stopRevision: 0,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			shuttingDown: false,
			persistWorker: vi.fn(),
			persistWorkerStopTombstone: vi.fn(),
			reclaimStoppedWorkerCronLock: vi.fn(),
			// Archival yields, and a retry relaunches the worker meanwhile.
			finalizeArchivedWorkerStop: vi.fn(async () => {
				worker.descriptor.pid = 222_222;
				worker.descriptor.stopRequestedAt = undefined;
			}),
			deleteWorkerDescriptor: vi.fn(),
			broadcastHeartbeatsChanged: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as unknown as {
			stopWorker(
				target: object,
				removeDescriptor: boolean,
				force?: boolean,
				archiveSession?: boolean,
			): Promise<void>;
			deleteWorkerDescriptor: ReturnType<typeof vi.fn>;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(false);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(false);
		try {
			await expect(supervisor.stopWorker(worker, true, true, true)).rejects.toThrow("was relaunched during stop");

			// The relaunched worker's registration and descriptor must survive.
			expect(workers.has(worker.descriptor.workerId)).toBe(true);
			expect(supervisor.deleteWorkerDescriptor).not.toHaveBeenCalled();
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
		}
	});

	it("aborts stale stop cleanup when the stop is rescinded before the relaunch lands", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-rescinded-during-stop",
				pid: 111_120,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString() as string | undefined,
				archiveOnStop: true,
			},
			client: undefined,
			summaries: new Map(),
			snapshotCache: new Map(),
			transcriptCaches: new Map(),
			snapshotGenerations: new Map(),
			snapshotLoads: new Map(),
			intentionalStop: true,
			stopRevision: 0,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			shuttingDown: false,
			persistWorker: vi.fn(),
			persistWorkerStopTombstone: vi.fn(),
			reclaimStoppedWorkerCronLock: vi.fn(),
			// A retry rescinds the tombstone while archival yields, before
			// recoverWorker has assigned the successor pid.
			finalizeArchivedWorkerStop: vi.fn(async () => {
				worker.descriptor.stopRequestedAt = undefined;
			}),
			deleteWorkerDescriptor: vi.fn(),
			broadcastHeartbeatsChanged: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as unknown as {
			stopWorker(
				target: object,
				removeDescriptor: boolean,
				force?: boolean,
				archiveSession?: boolean,
			): Promise<void>;
			deleteWorkerDescriptor: ReturnType<typeof vi.fn>;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(false);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(false);
		try {
			await expect(supervisor.stopWorker(worker, true, true, true)).rejects.toThrow("was relaunched during stop");

			// The revived registration and descriptor must survive for recovery.
			expect(workers.has(worker.descriptor.workerId)).toBe(true);
			expect(supervisor.deleteWorkerDescriptor).not.toHaveBeenCalled();
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
		}
	});

	it("never signals an identity-less worker pid during a forced stop", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-force-missing-identity",
				pid: 111_122,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			client: undefined,
			summaries: new Map(),
			snapshotCache: new Map(),
			transcriptCaches: new Map(),
			snapshotGenerations: new Map(),
			snapshotLoads: new Map(),
			intentionalStop: true,
			stopRevision: 0,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			persistWorker: vi.fn(),
			persistWorkerStopTombstone: vi.fn(),
			scheduleWorkerStopFinalization: vi.fn(),
			broadcastHeartbeatsChanged: vi.fn(),
		}) as unknown as {
			stopWorker(target: object, removeDescriptor: boolean, force?: boolean): Promise<void>;
			scheduleWorkerStopFinalization: ReturnType<typeof vi.fn>;
		};
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(true);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation(() => {});
		try {
			const stopping = supervisor.stopWorker(worker, true, true).then(
				() => undefined,
				(error: unknown) => error,
			);
			await vi.advanceTimersByTimeAsync(2000);

			const error = await stopping;
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toBe("Session worker worker-force-missing-identity did not stop");
			expect(killSpy).not.toHaveBeenCalled();
			expect(supervisor.scheduleWorkerStopFinalization).toHaveBeenCalledWith(worker);
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
			killSpy.mockRestore();
		}
	});

	it("re-verifies identity at SIGKILL time even within the throttle window", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-kill-window-recycle",
				pid: 111_118,
				processStartId: "proc:original",
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const stopWorker = vi.fn(async () => {
			workers.delete(worker.descriptor.workerId);
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const sessionLeaseModule = await import("../src/core/session-lease.js");
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(true);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation(() => {});
		// The worker is current on the throttled polls, but the pid is recycled
		// by the time the SIGKILL deadline arrives.
		const startIdSpy = vi.spyOn(sessionLeaseModule, "getProcessStartId").mockReturnValue("proc:original");
		try {
			supervisor.scheduleWorkerStopFinalization(worker);
			await vi.advanceTimersByTimeAsync(4900);
			startIdSpy.mockReturnValue("proc:recycled");
			await vi.advanceTimersByTimeAsync(2000);

			// The fresh check at signal time sees the recycled pid and holds fire.
			expect(killSpy).not.toHaveBeenCalled();
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
			killSpy.mockRestore();
			startIdSpy.mockRestore();
		}
	});

	it("retries SIGKILL after a transient identity outage at the deadline", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-kill-retry",
				pid: 111_119,
				processStartId: "proc:original",
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const stopWorker = vi.fn(async () => {
			workers.delete(worker.descriptor.workerId);
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const sessionLeaseModule = await import("../src/core/session-lease.js");
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(true);
		let alive = true;
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockImplementation(() => alive);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation((_pid, signal) => {
			if (signal === "SIGKILL") {
				alive = false;
			}
		});
		// Identity observation is down when the SIGKILL deadline passes...
		const startIdSpy = vi.spyOn(sessionLeaseModule, "getProcessStartId").mockReturnValue(undefined);
		try {
			supervisor.scheduleWorkerStopFinalization(worker);
			const finalization = worker.stopFinalization;

			await vi.advanceTimersByTimeAsync(8000);
			expect(killSpy).not.toHaveBeenCalled();

			// ...but once identity is observable again, escalation still fires.
			startIdSpy.mockReturnValue("proc:original");
			await vi.advanceTimersByTimeAsync(5000);
			await finalization;
			expect(killSpy).toHaveBeenCalledWith(worker.descriptor.pid, "SIGKILL");
			expect(stopWorker).toHaveBeenCalled();
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
			killSpy.mockRestore();
			startIdSpy.mockRestore();
		}
	});

	it("keeps waiting when process identity is transiently unobservable", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-unknown-identity-stop",
				pid: 111_114,
				processStartId: "proc:original",
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const sessionLeaseModule = await import("../src/core/session-lease.js");
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(true);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation(() => {});
		// Identity observation fails transiently (e.g. ps unavailable).
		const startIdSpy = vi.spyOn(sessionLeaseModule, "getProcessStartId").mockReturnValue(undefined);
		try {
			supervisor.scheduleWorkerStopFinalization(worker);

			await vi.advanceTimersByTimeAsync(20_000);

			// The possibly-live worker is neither signalled nor cleaned up.
			expect(killSpy).not.toHaveBeenCalled();
			expect(stopWorker).not.toHaveBeenCalled();
			expect(worker.stopFinalization).toBeDefined();
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
			killSpy.mockRestore();
			startIdSpy.mockRestore();
		}
	});

	it("never SIGKILLs an identity-less worker pid", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-missing-identity",
				pid: 111_121,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const sessionLeaseModule = await import("../src/core/session-lease.js");
		const existsSpy = vi.spyOn(childProcessModule, "processIdExists").mockReturnValue(true);
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		const killSpy = vi.spyOn(childProcessModule, "signalProcessGroupOrProcess").mockImplementation(() => {});
		const startIdSpy = vi.spyOn(sessionLeaseModule, "getProcessStartId").mockReturnValue("proc:unrelated");
		try {
			supervisor.scheduleWorkerStopFinalization(worker);

			await vi.advanceTimersByTimeAsync(20_000);

			expect(killSpy).not.toHaveBeenCalled();
			expect(stopWorker).not.toHaveBeenCalled();
			expect(worker.stopFinalization).toBeDefined();
		} finally {
			existsSpy.mockRestore();
			aliveSpy.mockRestore();
			killSpy.mockRestore();
			startIdSpy.mockRestore();
		}
	});

	it("retries finalization after a transient cleanup failure", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-transient-cleanup",
				pid: process.pid,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const stopWorker = vi
			.fn(async () => {
				workers.delete(worker.descriptor.workerId);
			})
			.mockImplementationOnce(async () => {
				throw new Error("archive temporarily unavailable");
			});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(false);
		try {
			supervisor.scheduleWorkerStopFinalization(worker);
			const finalization = worker.stopFinalization;

			await vi.advanceTimersByTimeAsync(20_000);
			await finalization;

			// The first attempt failed transiently; the registration is still
			// cleaned up by a retry instead of being stranded forever.
			expect(stopWorker).toHaveBeenCalledTimes(2);
			expect(workers.size).toBe(0);
		} finally {
			aliveSpy.mockRestore();
		}
	});

	it("leaves a rescinded stop to the retry flow instead of finalizing it", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-rescinded-stop",
				pid: process.pid,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString() as string | undefined,
			},
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		let alive = true;
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			scheduleWorkerStopFinalization(target: object): void;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockImplementation(() => alive);
		try {
			supervisor.scheduleWorkerStopFinalization(worker);
			const finalization = worker.stopFinalization;

			// An explicit retry revives the worker while its process is exiting.
			worker.descriptor.stopRequestedAt = undefined;
			worker.intentionalStop = false;
			alive = false;
			await vi.advanceTimersByTimeAsync(500);
			await finalization;

			expect(stopWorker).not.toHaveBeenCalled();
		} finally {
			aliveSpy.mockRestore();
		}
	});

	it("reclaims a stale tombstoned registration whose process is gone", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-stale-registration",
				pid: process.pid,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			client: undefined,
			recovery: undefined,
			intentionalStop: true,
			stopRevision: 0,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const stopWorker = vi.fn(async () => {
			workers.delete(worker.descriptor.workerId);
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			stopWorker,
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			reclaimStaleWorkerRegistration(target: object): Promise<boolean>;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(false);
		try {
			await expect(supervisor.reclaimStaleWorkerRegistration(worker)).resolves.toBe(true);
			expect(stopWorker).toHaveBeenCalledWith(worker, true, true, false);
		} finally {
			aliveSpy.mockRestore();
		}
	});

	it("reclaims a stale registration whose pid was recycled by another process", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-recycled-registration",
				pid: 111_113,
				processStartId: "proc:original",
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			client: undefined,
			recovery: undefined,
			intentionalStop: true,
			stopRevision: 0,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const stopWorker = vi.fn(async () => {
			workers.delete(worker.descriptor.workerId);
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			stopWorker,
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			reclaimStaleWorkerRegistration(target: object): Promise<boolean>;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const sessionLeaseModule = await import("../src/core/session-lease.js");
		// The pid is alive, but it belongs to an unrelated process now.
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		const startIdSpy = vi.spyOn(sessionLeaseModule, "getProcessStartId").mockReturnValue("proc:recycled");
		try {
			await expect(supervisor.reclaimStaleWorkerRegistration(worker)).resolves.toBe(true);
			expect(stopWorker).toHaveBeenCalledWith(worker, true, true, false);
		} finally {
			aliveSpy.mockRestore();
			startIdSpy.mockRestore();
		}
	});

	it("waits for an in-flight stop finalization instead of stopping twice", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-finalizing",
				pid: process.pid,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			client: undefined,
			recovery: undefined,
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		let releaseFinalization!: () => void;
		worker.stopFinalization = new Promise<void>((resolveFinalization) => {
			releaseFinalization = () => {
				workers.delete(worker.descriptor.workerId);
				resolveFinalization();
			};
		});
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			stopWorker,
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			reclaimStaleWorkerRegistration(target: object): Promise<boolean>;
		};

		const childProcessModule = await import("../src/utils/child-process.js");
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(false);
		try {
			const reclaim = supervisor.reclaimStaleWorkerRegistration(worker);
			releaseFinalization();

			// The reclaim defers to the finalizer's cleanup instead of duplicating it.
			await expect(reclaim).resolves.toBe(true);
			expect(stopWorker).not.toHaveBeenCalled();
		} finally {
			aliveSpy.mockRestore();
		}
	});

	it("fails resume honestly when confirmed-dead cleanup outlasts the bounded wait", async () => {
		vi.useFakeTimers();
		const worker = {
			descriptor: {
				workerId: "worker-slow-cleanup",
				pid: 111_117,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			client: undefined,
			recovery: undefined,
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			// Cleanup hangs past the bounded reclaim wait.
			stopWorker: vi.fn(() => new Promise<void>(() => {})),
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			reclaimStaleWorkerRegistration(target: object): Promise<boolean>;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(false);
		try {
			const reclaim = supervisor.reclaimStaleWorkerRegistration(worker);
			const outcome = reclaim.then(
				() => "reused",
				() => "failed",
			);
			await vi.advanceTimersByTimeAsync(60_000);

			// The dead registration is never handed back to the resume path.
			await expect(outcome).resolves.toBe("failed");
		} finally {
			aliveSpy.mockRestore();
		}
	});

	it("shares one stop between concurrent resume reclaims", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-concurrent-reclaim",
				pid: 111_116,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			client: undefined,
			recovery: undefined,
			intentionalStop: true,
			stopRevision: 0,
			stopFinalization: undefined as Promise<void> | undefined,
		};
		const workers = new Map([[worker.descriptor.workerId, worker]]);
		const stopWorker = vi.fn(async () => {
			workers.delete(worker.descriptor.workerId);
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers,
			shuttingDown: false,
			stopWorker,
			persistWorker: vi.fn(),
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			reclaimStaleWorkerRegistration(target: object): Promise<boolean>;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(false);
		try {
			const results = await Promise.all([
				supervisor.reclaimStaleWorkerRegistration(worker),
				supervisor.reclaimStaleWorkerRegistration(worker),
			]);

			expect(results).toEqual([true, true]);
			// Both concurrent resumes share the single-flighted finalizer stop.
			expect(stopWorker).toHaveBeenCalledTimes(1);
		} finally {
			aliveSpy.mockRestore();
		}
	});

	it("does not reclaim a stopping worker whose process is still alive", async () => {
		const worker = {
			descriptor: {
				workerId: "worker-still-alive",
				pid: process.pid,
				rootActiveSessionId: "active-1",
				stopRequestedAt: new Date().toISOString(),
			},
			client: undefined,
			recovery: undefined,
			intentionalStop: true,
			stopRevision: 0,
		};
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			stopWorker,
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			reclaimStaleWorkerRegistration(target: object): Promise<boolean>;
		};
		const childProcessModule = await import("../src/utils/child-process.js");
		const aliveSpy = vi.spyOn(childProcessModule, "isProcessAlive").mockReturnValue(true);
		try {
			await expect(supervisor.reclaimStaleWorkerRegistration(worker)).resolves.toBe(false);
			expect(stopWorker).not.toHaveBeenCalled();
		} finally {
			aliveSpy.mockRestore();
		}
	});

	it("does not reclaim a healthy connected worker", async () => {
		const worker = {
			descriptor: { workerId: "worker-healthy", pid: process.pid, rootActiveSessionId: "active-1" },
			client: {},
			recovery: undefined,
			intentionalStop: false,
			stopRevision: 0,
		};
		const stopWorker = vi.fn(async () => {});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			stopWorker,
			log: vi.fn(),
			reportCleanupFailure: vi.fn(),
		}) as {
			reclaimStaleWorkerRegistration(target: object): Promise<boolean>;
		};

		await expect(supervisor.reclaimStaleWorkerRegistration(worker)).resolves.toBe(false);
		expect(stopWorker).not.toHaveBeenCalled();
	});

	it("ignores malformed persisted worker descriptors", () => {
		const descriptorDir = mkdtempSync(join(tmpdir(), "prime-supervisor-descriptor-test-"));
		try {
			writeFileSync(
				join(descriptorDir, "malformed.json"),
				`${JSON.stringify({
					version: 1,
					supervisorSocketPath: "/tmp/supervisor.sock",
					workerId: "worker-1",
					rootActiveSessionId: "active-1",
				})}\n`,
			);
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				descriptorDir,
				socketPath: "/tmp/supervisor.sock",
				workers: new Map(),
				log: vi.fn(),
			}) as {
				workers: Map<string, unknown>;
				loadWorkerDescriptors(): void;
			};

			supervisor.loadWorkerDescriptors();

			expect(supervisor.workers.size).toBe(0);
		} finally {
			rmSync(descriptorDir, { recursive: true, force: true });
		}
	});

	it("merges persisted host settings into fresh runtime defaults", () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-config-merge-"));
		const descriptorDir = join(root, "workers");
		const socketPath = join(root, "supervisor.sock");
		const agentDir = join(root, "agent");
		mkdirSync(descriptorDir, { recursive: true });
		writeFileSync(
			join(descriptorDir, "supervisor-config"),
			JSON.stringify({
				version: 1,
				socketPath: `${root}//supervisor.sock`,
				defaultSessionConfig: { agentDir, cwd: "/persisted/cwd", telemetryDisabled: true },
			}),
		);

		try {
			const supervisor = new DaemonSupervisor(socketPath, {
				descriptorDir,
				defaultSessionConfig: {
					agentDir,
					cwd: "/fresh/cwd",
					provider: "fresh-provider",
					model: "fresh-model",
					apiKey: "fresh-key",
				},
			});
			const config = (supervisor as unknown as { defaultSessionConfig: Record<string, unknown> })
				.defaultSessionConfig;

			expect(config).toMatchObject({
				agentDir,
				cwd: "/persisted/cwd",
				telemetryDisabled: true,
				provider: "fresh-provider",
				model: "fresh-model",
				apiKey: "fresh-key",
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("migrates v1 descriptors by lifting only safe host policy fields", () => {
		const descriptorDir = mkdtempSync(join(tmpdir(), "prime-supervisor-v1-migration-"));
		const descriptorPath = join(descriptorDir, "worker-v1.json");
		try {
			writeFileSync(
				descriptorPath,
				`${JSON.stringify({
					version: 1,
					workerId: "worker-v1",
					pid: 42,
					socketPath: "/tmp/worker-v1.sock",
					recoveryJournalPath: join(descriptorDir, "worker-v1.recovery.jsonl"),
					supervisorSocketPath: "/tmp/supervisor.sock",
					authenticationToken: "local-token",
					rootActiveSessionId: "active-v1",
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
					lifecycle: "ready",
					createCommand: {
						type: "create",
						config: {
							sessionDir: "/safe/sessions",
							telemetryDisabled: true,
							apiKey: "secret-api-key",
							extensionFlagValues: { providerSecretKey: "secret-provider-key" },
						},
						launchEnv: { PROVIDER_TOKEN: "secret-env" },
					},
					launchEnv: { PROVIDER_TOKEN: "secret-top-level-env" },
					consecutiveFailures: 0,
				})}\n`,
			);
			const workers = new Map<string, { descriptor: Record<string, unknown> }>();
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				descriptorDir,
				socketPath: "/tmp/supervisor.sock",
				workers,
				log: vi.fn(),
			}) as {
				loadWorkerDescriptors(): void;
				persistWorker(target: unknown): void;
			};

			supervisor.loadWorkerDescriptors();

			const migrated = JSON.parse(readFileSync(descriptorPath, "utf8"));
			expect(migrated).toMatchObject({
				version: 2,
				sessionDir: "/safe/sessions",
				telemetryDisabled: true,
				createCommand: { type: "create" },
			});
			expect(JSON.stringify(migrated)).not.toContain("secret-");
			const runtimeWorker = workers.get("worker-v1");
			expect(runtimeWorker?.descriptor).toMatchObject({
				sessionDir: "/safe/sessions",
				telemetryDisabled: true,
			});
			if (!runtimeWorker) throw new Error("missing migrated worker");
			runtimeWorker.descriptor.lifecycle = "failed";
			runtimeWorker.descriptor.lastError = "secret-runtime-diagnostic";
			supervisor.persistWorker(runtimeWorker);
			expect(runtimeWorker.descriptor.lastError).toBe("secret-runtime-diagnostic");
			expect(JSON.parse(readFileSync(descriptorPath, "utf8"))).toMatchObject({
				lastError: "Waiting for a client with fresh runtime context",
			});
			expect(readFileSync(descriptorPath, "utf8")).not.toContain("secret-runtime-diagnostic");
		} finally {
			rmSync(descriptorDir, { recursive: true, force: true });
		}
	});

	it("adopts persisted worker descriptors recorded with a non-canonical supervisor socket path", () => {
		if (process.platform === "win32") {
			return;
		}
		const descriptorDir = mkdtempSync(join(tmpdir(), "prime-supervisor-descriptor-heal-"));
		try {
			const now = new Date().toISOString();
			writeFileSync(
				join(descriptorDir, "worker-1.json"),
				`${JSON.stringify({
					version: 2,
					workerId: "worker-1",
					pid: 999_999,
					socketPath: join(descriptorDir, "worker-1.sock"),
					supervisorSocketPath: "/tmp//supervisor.sock",
					authenticationToken: "token-1",
					rootActiveSessionId: "active-1",
					createdAt: now,
					updatedAt: now,
					lifecycle: "running",
					sessionDir: "/safe/sessions",
					telemetryDisabled: true,
					createCommand: {
						type: "create",
						config: { cwd: descriptorDir, agentDir: descriptorDir, apiKey: "secret-api-key" },
						launchEnv: { PROVIDER_TOKEN: "secret-command-env" },
					},
					launchEnv: { PROVIDER_TOKEN: "secret-worker-env" },
					consecutiveFailures: 0,
				})}\n`,
			);
			const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
				descriptorDir,
				socketPath: "/tmp/supervisor.sock",
				workers: new Map(),
				log: vi.fn(),
			}) as {
				workers: Map<string, unknown>;
				loadWorkerDescriptors(): void;
			};

			supervisor.loadWorkerDescriptors();

			expect(supervisor.workers.size).toBe(1);
			const loaded = supervisor.workers.get("worker-1") as {
				descriptor: Record<string, unknown>;
			};
			expect(loaded.descriptor).toMatchObject({
				version: 2,
				supervisorSocketPath: "/tmp/supervisor.sock",
				sessionDir: "/safe/sessions",
				telemetryDisabled: true,
			});
			expect(JSON.stringify(loaded.descriptor)).not.toContain("secret-");
			const persisted = readFileSync(join(descriptorDir, "worker-1.json"), "utf8");
			expect(persisted).not.toContain("secret-");
			expect(JSON.parse(persisted)).toMatchObject({
				version: 2,
				supervisorSocketPath: "/tmp/supervisor.sock",
			});
		} finally {
			rmSync(descriptorDir, { recursive: true, force: true });
		}
	});

	it("derives the same worker descriptor namespace for equivalent socket path spellings", () => {
		if (process.platform === "win32") {
			return;
		}
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-namespace-"));
		try {
			const canonical = new DaemonSupervisor(join(root, "supervisor.sock"), {
				defaultSessionConfig: { cwd: root, agentDir: root },
			}) as unknown as { descriptorDir: string };
			const doubled = new DaemonSupervisor(`${root}//supervisor.sock`, {
				defaultSessionConfig: { cwd: root, agentDir: root },
			}) as unknown as { descriptorDir: string };

			expect(doubled.descriptorDir).toBe(canonical.descriptorDir);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("seeds compact attach streaming from the in-flight assistant message", async () => {
		const assistant = (text: string): AgentMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "test-api",
			provider: "test-provider",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		});
		const activeSessionId = "active-1";
		const finalizedMessage = assistant("finalized");
		const streamingMessage = assistant("in flight");
		const summary: SessionSummary = {
			id: activeSessionId,
			activeSessionId,
			lifecycle: "live",
			activity: "working",
			isSessionActive: true,
			sessionId: "session-1",
			cwd: "/tmp/project",
			isStreaming: true,
			isCompacting: false,
			attachedClients: 0,
			messageCount: 1,
			sessionActions: { queuedCount: 0, steering: [], followUps: [] },
			streamingMessage,
		};
		const result = {
			activeSessionId,
			snapshot: { summary, messages: [finalizedMessage] },
		} as unknown as DaemonAttachResult;
		const worker = {
			descriptor: { workerId: "worker-1", lifecycle: "ready", pid: 1234 },
			client: {},
			summaries: new Map([[activeSessionId, summary]]),
			snapshotCache: new Map([[activeSessionId, result]]),
			snapshotTransferFrames: new Map(),
			snapshotLoads: new Map(),
		};
		const client = {
			id: "client-1",
			capabilities: new Set<string>(),
			socket: { writable: true },
			supportsExtensionUi: false,
			attachedActiveSessionIds: new Set<string>(),
		};
		const seed = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			clients: new Set([client]),
			goalUiFlows: new Map(),
			streamReconstructor: { seed },
			syncWorkerExtensionUi: vi.fn(async () => {}),
		}) as {
			attachClient(
				client: {
					id: string;
					capabilities: Set<string>;
					socket: { writable: boolean };
					supportsExtensionUi: boolean;
					attachedActiveSessionIds: Set<string>;
				},
				command: { type: "attach"; activeSessionId: string },
			): Promise<unknown>;
		};
		seedSupervisorRoster(supervisor, worker);

		await supervisor.attachClient(client, { type: "attach", activeSessionId });

		expect(seed).toHaveBeenCalledWith(activeSessionId, streamingMessage);
	});

	it("reconstructs a client-owned recovery command from fresh attach context", async () => {
		const activeSessionId = "active-owned-recovery";
		const worker = {
			descriptor: {
				workerId: "worker-owned-recovery",
				ownerClientId: "client-1",
				rootActiveSessionId: activeSessionId,
				lifecycle: "failed",
				consecutiveFailures: 1,
				telemetryDisabled: true,
				createCommand: { type: "create" as const, sessionPath: "/tmp/session.jsonl" },
			},
			summaries: new Map(),
			intentionalStop: false,
			stopRevision: 0,
			launchEnv: undefined as Record<string, string> | undefined,
			transientCreateCommand: undefined as Record<string, unknown> | undefined,
		};
		const client = {
			id: "client-1",
			capabilities: new Set<string>(),
			supportsExtensionUi: false,
			attachedActiveSessionIds: new Set<string>(),
		};
		const recoverWorker = vi.fn(async () => {
			throw new Error("stop after reconstruction");
		});
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			clients: new Set([client]),
			protocolClientIds: new WeakMap(),
			persistWorker: vi.fn(),
			recoverWorker,
		}) as {
			attachClient(
				attachClient: typeof client,
				command: {
					type: "attach";
					activeSessionId: string;
					recoveryConfig: { cwd: string };
					launchEnv: Record<string, string>;
					env: Record<string, string>;
				},
			): Promise<unknown>;
		};

		await expect(
			supervisor.attachClient(client, {
				type: "attach",
				activeSessionId,
				recoveryConfig: { cwd: "/tmp/fresh-owner" },
				launchEnv: { OWNER_SECRET: "fresh" },
				env: { HERDR_PANE_ID: "pane-1" },
			}),
		).rejects.toThrow("stop after reconstruction");
		expect(worker.transientCreateCommand).toEqual({
			type: "create",
			sessionPath: "/tmp/session.jsonl",
			config: { cwd: "/tmp/fresh-owner", telemetryDisabled: true },
			env: { HERDR_PANE_ID: "pane-1" },
			launchEnv: { OWNER_SECRET: "fresh" },
			lifecycle: "client_owned",
		});
		expect(worker.launchEnv).toEqual({ OWNER_SECRET: "fresh" });
		expect(recoverWorker).toHaveBeenCalledWith(worker);
	});

	it("rejects an opted-out attach to a telemetry-enabled worker", async () => {
		const activeSessionId = "active-telemetry-enabled";
		const summary = {
			id: activeSessionId,
			activeSessionId,
			lifecycle: "live",
			activity: "idle",
			isSessionActive: false,
			sessionId: "session-telemetry-enabled",
			cwd: "/tmp/project",
			isStreaming: false,
			isCompacting: false,
			attachedClients: 0,
			messageCount: 0,
			sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		} satisfies SessionSummary;
		const worker = {
			descriptor: {
				workerId: "worker-telemetry-enabled",
				lifecycle: "ready",
				pid: 1234,
				createCommand: { type: "create", config: {} },
			},
			summaries: new Map([[activeSessionId, summary]]),
		};
		const client = {
			id: "client-1",
			capabilities: new Set<string>(),
			supportsExtensionUi: false,
			attachedActiveSessionIds: new Set<string>(),
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			clients: new Set([client]),
		}) as {
			attachClient(
				attachClient: typeof client,
				command: { type: "attach"; activeSessionId: string; telemetryDisabled?: true },
			): Promise<unknown>;
		};
		seedSupervisorRoster(supervisor, worker);

		await expect(
			supervisor.attachClient(client, { type: "attach", activeSessionId, telemetryDisabled: true }),
		).rejects.toThrow("Cannot attach to this active agent while telemetry is disabled");
		expect(client.attachedActiveSessionIds).toEqual(new Set());
	});

	it("does not reveal an owned session's telemetry policy to another client", async () => {
		const activeSessionId = "private-owned-active";
		const worker = {
			descriptor: {
				workerId: "private-owned-worker",
				ownerClientId: "owner-client",
				rootActiveSessionId: activeSessionId,
				lifecycle: "ready",
				pid: 1234,
				createCommand: { type: "create", config: {} },
			},
		};
		const client = {
			id: "other-client",
			capabilities: new Set<string>(),
			supportsExtensionUi: false,
			attachedActiveSessionIds: new Set<string>(),
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			clients: new Set([client]),
			protocolClientIds: new Map(),
		}) as {
			attachClient(
				attachClient: typeof client,
				command: { type: "attach"; activeSessionId: string; telemetryDisabled?: true },
			): Promise<unknown>;
		};

		await expect(
			supervisor.attachClient(client, { type: "attach", activeSessionId, telemetryDisabled: true }),
		).rejects.toThrow(`Unknown active session: ${activeSessionId}`);
	});

	it("catches up only after worker events are skipped behind a backpressured write", async () => {
		const activeSessionId = "active-backpressure";
		const writes: string[] = [];
		const write = vi.fn((data: unknown) => {
			writes.push(String(data));
			return false;
		});
		const socket = { destroyed: false, write, writableLength: 1024 * 1024 };
		const client = {
			id: "client-1",
			socket,
			attachedActiveSessionIds: new Set([activeSessionId]),
			catchupActiveSessionIds: new Set<string>(),
			backpressured: false,
			supportsExtensionUi: false,
			capabilities: new Set(),
		} as unknown as DaemonSocketClient;
		const worker = {
			snapshotCache: new Map(),
			transcriptCaches: new Map(),
			incomingTranscriptActiveSessionIds: new Set(),
			duplicateIncomingTranscriptChunkIndexes: new Map(),
			snapshotTransferFrames: new Map(),
		};
		const catchUpClient = vi.fn(async () => undefined);
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			clients: new Set([client]),
			streamReconstructor: { observe: vi.fn() },
			catchUpClient,
			invalidateWorkerSnapshot: vi.fn(),
		}) as {
			handleWorkerFrame(residentWorker: typeof worker, frame: PrivateFrame<DaemonWorkerFrameHeader>): void;
		};
		const frame = (error: string, extensionPath: string): PrivateFrame<DaemonWorkerFrameHeader> => ({
			header: { kind: "outbound", outboundType: "extension_error", activeSessionId },
			payload: Buffer.from(
				`${JSON.stringify({ type: "extension_error", activeSessionId, extensionPath, event: "load", error })}\n`,
			),
		});

		supervisor.handleWorkerFrame(worker, frame("within budget", "x".repeat(1024 * 1024)));
		expect(write).toHaveLastReturnedWith(false);
		expect(client.backpressured).toBe(false);

		socket.writableLength = 9 * 1024 * 1024;
		supervisor.handleWorkerFrame(worker, frame("over budget", "/tmp/extension.ts"));

		expect(client.backpressured).toBe(true);
		expect(client.catchupActiveSessionIds).toEqual(new Set());
		expect(writes).toHaveLength(2);
		expect(writes[1]).toContain('"error":"over budget"');

		supervisor.handleWorkerFrame(worker, frame("skipped", "/tmp/extension.ts"));

		expect(writes).toHaveLength(2);
		expect(client.catchupActiveSessionIds).toEqual(new Set([activeSessionId]));
		expect(catchUpClient).not.toHaveBeenCalled();
	});

	it.each([false, true])("subscribes with chunked snapshots and Questions (supported=%s)", async (supported) => {
		const requestWorker = vi.fn(async () => ({ success: true }));
		const worker = {
			client: {
				requestWorker,
				supportsServerCapability: (capability: string) => supported && capability === "deferred_questionnaires",
			},
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			clients: new Set(),
		}) as {
			subscribeWorker(target: typeof worker, activeSessionId: string): Promise<void>;
		};

		await supervisor.subscribeWorker(worker, "active-1");

		expect(requestWorker).toHaveBeenCalledWith({
			type: "worker_subscribe",
			activeSessionId: "active-1",
			capabilities: [
				"attach_snapshot",
				"event_sequence",
				"slim_attach",
				"chunked_snapshot",
				"runtime_reload_events",
				...(supported ? ["deferred_questionnaires"] : []),
			],
			supportsExtensionUi: false,
		});
	});

	/** A supervisor whose attach requests reach a real worker-side attach for one open session. */
	function snapshotAttachFixture(attached: Array<{ id: string; capabilities: DaemonClientCapability[] }>) {
		const activeSessionId = "active-1";
		const summary: SessionSummary = {
			id: activeSessionId,
			activeSessionId,
			sessionId: "session-1",
			lifecycle: "live",
			activity: "idle",
			isSessionActive: false,
			cwd: "/tmp/project",
			isStreaming: false,
			isCompacting: false,
			attachedClients: attached.length,
			messageCount: 0,
			sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		};
		const clients = attached.map(({ id, capabilities }) => ({
			id,
			socket: { destroyed: false, write: vi.fn(() => true) },
			attachedActiveSessionIds: new Set([activeSessionId]),
			supportsExtensionUi: capabilities.includes("extension_ui"),
			capabilities: new Set(capabilities),
			capabilitiesByActiveSessionId: new Map([[activeSessionId, new Set(capabilities)]]),
		}));
		const workerSocket = {
			capabilities: new Set(),
			attachedActiveSessionIds: new Set([activeSessionId]),
		} as DaemonSocketClient;
		const state = { activeSessionId, pendingAttaches: 0, clients: new Set([workerSocket]) };
		const daemon = Object.assign(Object.create(AgentDaemon.prototype), {
			sessions: new Map([[activeSessionId, state]]),
			bindingSessions: new Map(),
			closingSessions: new Map(),
			supervisorClaims: new Map([[workerSocket, {}]]),
			adoptClientEnv: () => undefined,
			createAttachResult: async () => ({
				activeSessionId,
				client: {},
				snapshot: { summary, messages: [] },
			}),
		}) as { handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<DaemonResponse> };
		const requestWorker = vi.fn(async (_command: DaemonWorkerCommandBody) => ({ success: true }));
		const worker = {
			descriptor: { workerId: "worker-1", lifecycle: "ready", pid: 1234 },
			summaries: new Map([[activeSessionId, summary]]),
			snapshotCache: new Map(),
			snapshotLoads: new Map(),
			client: {
				request: (command: DaemonCommand) => daemon.handleCommand(workerSocket, command),
				requestWorker,
				supportsServerCapability: (capability: string) =>
					capability === "deferred_questionnaires" || capability === "questionnaire_ui",
			},
		};
		const newcomer = {
			id: "newcomer",
			socket: { destroyed: false, writable: true, write: vi.fn(() => true) },
			attachedActiveSessionIds: new Set<string>(),
			capabilities: new Set<DaemonClientCapability>(),
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			clients: new Set<object>(clients),
			goalUiFlows: new Map(),
			workers: new Map([[worker.descriptor.workerId, worker]]),
			getOrCreateTranscriptCache: () => ({ retain: () => () => undefined }),
		}) as {
			clients: Set<object>;
			syncWorkerExtensionUi(activeSessionId: string): Promise<void>;
			attachClient(client: typeof newcomer, command: DaemonCommand): Promise<unknown>;
			handleWorkerFrame(worker: object, frame: PrivateFrame<DaemonWorkerFrameHeader>): void;
		};
		seedSupervisorRoster(supervisor, worker);
		return { activeSessionId, clients, workerSocket, requestWorker, worker, newcomer, supervisor };
	}

	it.each([false, true])("PR #155 delivers Questions after a snapshot cache miss (chunked=%s)", async (chunked) => {
		const { activeSessionId, clients, workerSocket, worker, newcomer, supervisor } = snapshotAttachFixture([
			{ id: "capable", capabilities: ["deferred_questionnaires"] },
			{ id: "legacy", capabilities: ["questionnaire_ui"] },
		]);
		// Observe delivery before the worker subscription can be restored.
		supervisor.syncWorkerExtensionUi = async () => undefined;
		await supervisor.attachClient(newcomer, {
			type: "attach",
			activeSessionId,
			capabilities: chunked ? ["chunked_snapshot"] : [],
		});
		const message = {
			type: "session_event",
			activeSessionId,
			event: { type: "deferred_questionnaires_changed", count: 1 },
		} as const;
		const payload = Buffer.from(`${JSON.stringify(message)}\n`);
		if (shouldSendDaemonOutboundToClient(workerSocket, message)) {
			supervisor.handleWorkerFrame(worker, {
				header: {
					kind: "outbound",
					outboundType: "session_event",
					activeSessionId,
					sessionEventType: message.event.type,
				},
				payload,
			});
		}
		expect(clients[0].socket.write).toHaveBeenCalledExactlyOnceWith(payload);
		expect(clients[1].socket.write).not.toHaveBeenCalled();
	});

	const allUi: DaemonClientCapability[] = ["extension_ui", "questionnaire_ui"];
	it.each([
		["dialogs and Questions", allUi],
		["dialogs", ["extension_ui"]],
		["neither", []],
	] as Array<[string, DaemonClientCapability[]]>)(
		"#282 subscribes with what the windows of the session can show: %s",
		async (_case, open) => {
			const { activeSessionId, clients, requestWorker, supervisor } = snapshotAttachFixture([
				// The window attached to another session later, with the opposite capabilities.
				{ id: "open", capabilities: allUi.filter((name) => !open.includes(name)) },
			]);
			Object.assign(clients[0], { capabilitiesByActiveSessionId: new Map([[activeSessionId, new Set(open)]]) });
			await supervisor.syncWorkerExtensionUi(activeSessionId);
			expect(requestWorker).toHaveBeenCalledOnce();
			const command = requestWorker.mock.calls[0][0] as Extract<
				DaemonWorkerCommandBody,
				{ type: "worker_subscribe" }
			>;
			expect(allUi.filter((name) => command.capabilities?.includes(name))).toEqual(open);
			expect(command.supportsExtensionUi).toBe(open.length > 0);
		},
	);

	it("#282 sends a new window's capabilities to the worker before its attach completes", async () => {
		const { activeSessionId, requestWorker, newcomer, supervisor } = snapshotAttachFixture([]);
		supervisor.clients.add(newcomer);
		await supervisor.attachClient(newcomer, {
			type: "attach",
			activeSessionId,
			capabilities: ["extension_ui", "questionnaire_ui", "runtime_reload_events", "deferred_questionnaires"],
		});
		expect(requestWorker).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				type: "worker_subscribe",
				activeSessionId,
				capabilities: expect.arrayContaining([
					"extension_ui",
					"questionnaire_ui",
					"runtime_reload_events",
					"deferred_questionnaires",
				]),
				supportsExtensionUi: true,
			}),
		);
	});

	it("#282 attaches with its own capabilities when another attach overlaps", async () => {
		const { activeSessionId, worker, newcomer, supervisor } = snapshotAttachFixture([]);
		const { request } = worker.client;
		worker.client.request = async (command) => {
			// An overlapping attach to another session replaces the connection-wide set.
			newcomer.capabilities = new Set();
			return request(command);
		};
		const capabilities: DaemonClientCapability[] = ["chunked_snapshot", "runtime_reload_events"];
		expect(await supervisor.attachClient(newcomer, { type: "attach", activeSessionId, capabilities })).toMatchObject({
			result: { client: { capabilities } },
			transcript: expect.anything(),
		});
	});

	it.each([
		["without a window", []],
		["with an open window", ["open"]],
	])("#282 sends a switching window no dialogs of a target %s until the switch completes", async (_case, open) => {
		const { activeSessionId, clients, worker, requestWorker, newcomer, supervisor } = snapshotAttachFixture(
			open.map((id) => ({ id, capabilities: allUi })),
		);
		supervisor.clients.add(newcomer);
		Object.assign(supervisor, {
			streamReconstructor: { observe: () => undefined },
			detachClient: () => undefined,
			detachingInputPauseSessions: new Map(),
		});
		const ask = (id: string) => {
			const message = { type: "extension_ui_request", activeSessionId, id, method: "confirm", payload: {} };
			const payload = Buffer.from(`${JSON.stringify(message)}\n`);
			supervisor.handleWorkerFrame(worker, {
				header: { kind: "outbound", outboundType: "extension_ui_request", activeSessionId },
				payload,
			});
			return [...clients, newcomer].filter(({ socket }) =>
				(socket.write.mock.calls as unknown[][]).some(([written]) => written === payload),
			);
		};
		const { request } = worker.client;
		const loads: DaemonCommand[] = [];
		let askedDuringLoad: unknown[] | undefined;
		worker.client.request = async (command) => {
			loads.push(command);
			const response = await request(command);
			// Another window that closes, or a supervisor that reconnects, subscribes again meanwhile.
			await supervisor.syncWorkerExtensionUi(activeSessionId);
			askedDuringLoad = ask("during");
			return response;
		};
		const { handleCommand } = supervisor as unknown as {
			handleCommand(client: typeof newcomer, command: DaemonCommand): Promise<unknown>;
		};
		await handleCommand.call(supervisor, newcomer, {
			type: "reattach",
			activeSessionId: "active-0",
			targetActiveSessionId: activeSessionId,
			capabilities: allUi,
			supportsExtensionUi: true,
		});
		expect(loads).toMatchObject([{ type: "attach", activeSessionId, supportsExtensionUi: false }]);
		expect(loads[0]).toMatchObject({ capabilities: expect.not.arrayContaining(["extension_ui"]) });
		expect(askedDuringLoad).toEqual(clients);
		expect(requestWorker.mock.calls).toMatchObject([
			[{ type: "worker_subscribe", activeSessionId, supportsExtensionUi: open.length > 0 }],
			[{ type: "worker_subscribe", activeSessionId, supportsExtensionUi: true }],
		]);
		expect(ask("after")).toEqual([...clients, newcomer]);
	});

	it.each(["attach", "reattach"] as const)("#282 streams the snapshot of an overlapped %s", async (type) => {
		const { activeSessionId, newcomer } = snapshotAttachFixture([]);
		const streamSnapshot = vi.fn(async () => undefined);
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			findWorkerForClient: async () => ({ worker: {}, summary: { id: activeSessionId } }),
			reserveSnapshotStream: () => () => undefined,
			createStreamedAttachResult: () => ({ activeSessionId }),
			detachClient: () => undefined,
			streamSnapshot,
			attachClient: async () => {
				Object.assign(newcomer, {
					// An overlapping attach to another session replaced the connection-wide set.
					capabilities: new Set(),
					capabilitiesByActiveSessionId: new Map([[activeSessionId, new Set(["chunked_snapshot"])]]),
				});
				return { result: { activeSessionId }, transcript: {}, worker: {} };
			},
		}) as { handleCommand(client: typeof newcomer, command: DaemonCommand): Promise<DaemonResponse | undefined> };
		await supervisor.handleCommand(
			newcomer,
			type === "attach"
				? { type, activeSessionId }
				: { type, activeSessionId: "active-0", targetActiveSessionId: activeSessionId },
		);
		expect(streamSnapshot).toHaveBeenCalledOnce();
	});

	it.each([
		["a reload", "session_runtime_reloaded", {}, ["runtime_reload_events"]],
		[
			"a Questions count",
			"session_event",
			{ event: { type: "deferred_questionnaires_changed", count: 1 } },
			["deferred_questionnaires"],
		],
		["a form", "extension_ui_request", { id: "form", method: "questionnaire", payload: {} }, allUi],
		["a dialog", "extension_ui_request", { id: "dialog", method: "confirm", payload: {} }, ["extension_ui"]],
		["a chunked replacement", "session_replaced", { snapshotFollows: true }, ["chunked_snapshot"]],
	] as const)("#282 sends %s only for sessions attached with its capability", (_case, type, fields, needed) => {
		const { clients, worker, supervisor } = snapshotAttachFixture([
			{ id: "able last", capabilities: [...needed] },
			{ id: "plain last", capabilities: [] },
		]);
		Object.assign(supervisor, {
			streamReconstructor: { observe: () => undefined },
			reloadRequesters: new Map(),
			invalidateWorkerSnapshot: () => undefined,
		});
		for (const client of clients) {
			client.attachedActiveSessionIds = new Set(["able", "plain"]);
			Object.assign(client, {
				capabilitiesByActiveSessionId: new Map([
					["able", new Set(needed)],
					// A form needs both capabilities, so this session lacks only the last one.
					["plain", new Set(needed.slice(0, -1))],
				]),
			});
		}
		const send = (activeSessionId: string) => {
			const payload = Buffer.from(`${JSON.stringify({ type, activeSessionId, ...fields })}\n`);
			supervisor.handleWorkerFrame(worker, {
				header: {
					kind: "outbound",
					outboundType: type,
					activeSessionId,
					...("event" in fields ? { sessionEventType: fields.event.type } : {}),
				},
				payload,
			});
			return payload;
		};
		send("plain");
		for (const client of clients) expect(client.socket.write).not.toHaveBeenCalled();
		const payload = send("able");
		for (const client of clients) expect(client.socket.write).toHaveBeenCalledExactlyOnceWith(payload);
	});

	it("does not retain an attachment when snapshot loading fails", async () => {
		type AttachClient = {
			id: string;
			capabilities: Set<string>;
			supportsExtensionUi: boolean;
			attachedActiveSessionIds: Set<string>;
		};
		const activeSessionId = "active-failed-attach";
		const summary = {
			id: activeSessionId,
			activeSessionId,
			lifecycle: "live",
			activity: "idle",
			isSessionActive: false,
			sessionId: "session-failed-attach",
			cwd: "/tmp/project",
			isStreaming: false,
			isCompacting: false,
			attachedClients: 0,
			messageCount: 0,
			sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		} satisfies SessionSummary;
		const worker = {
			descriptor: { workerId: "worker-1", lifecycle: "ready", pid: 1234 },
			client: {
				supportsServerCapability: () => false,
				request: vi.fn(async () => {
					throw new Error("snapshot failed");
				}),
			},
			summaries: new Map([[activeSessionId, summary]]),
			snapshotCache: new Map(),
			transcriptCaches: new Map(),
			incomingTranscriptActiveSessionIds: new Set(),
			snapshotTransferFrames: new Map(),
			snapshotLoads: new Map(),
		};
		const client: AttachClient = {
			id: "client-1",
			capabilities: new Set<string>(),
			supportsExtensionUi: false,
			attachedActiveSessionIds: new Set<string>(),
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			clients: new Set([client]),
		}) as {
			attachClient(client: AttachClient, command: { type: "attach"; activeSessionId: string }): Promise<unknown>;
		};
		seedSupervisorRoster(supervisor, worker);

		await expect(supervisor.attachClient(client, { type: "attach", activeSessionId })).rejects.toThrow(
			"snapshot failed",
		);
		expect(client.attachedActiveSessionIds).toEqual(new Set());
	});

	/** Shared recovery fixture inputs for the tests below. */
	type RecoveryWorker = {
		descriptor: {
			workerId: string;
			pid: number;
			rootActiveSessionId: string;
			recoveryJournalPath: string;
			orphanProcessJournalPath: string;
		};
	};

	function recoveryFixture(options: {
		sessions?: Array<{ activeSessionId: string; sessionFile: string; operation: string }>;
		workerPid?: number;
		orphan?: { pid: number; processStartId?: string };
	}): { root: string; worker: RecoveryWorker; recoveryJournalPath: string; orphanJournalPath: string } {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-recovery-test-"));
		const workerPid = options.workerPid ?? process.pid;
		const orphanJournalPath = join(root, "worker.orphans.jsonl");
		if (options.orphan)
			writeFileSync(
				orphanJournalPath,
				`${JSON.stringify({ version: 1, pid: options.orphan.pid, ownerPid: workerPid, ...(options.orphan.processStartId && { processStartId: options.orphan.processStartId }), active: true, recordedAt: new Date().toISOString() })}\n`,
			);
		const recoveryJournalPath = join(root, "worker.recovery.jsonl");
		const journal = new WorkerRecoveryJournal(recoveryJournalPath);
		for (const session of options.sessions ?? []) {
			journal.record({
				activeSessionId: session.activeSessionId,
				sessionId: `${session.activeSessionId}-session`,
				sessionFile: session.sessionFile,
				busy: true,
				operation: session.operation,
			});
		}
		return {
			root,
			recoveryJournalPath,
			orphanJournalPath,
			worker: {
				descriptor: {
					workerId: "worker-recovery",
					pid: workerPid,
					rootActiveSessionId: options.sessions?.[0]?.activeSessionId ?? "root-active",
					recoveryJournalPath,
					orphanProcessJournalPath: orphanJournalPath,
				},
			},
		};
	}

	function recoverySupervisor(
		worker: RecoveryWorker,
		catalog: { start?: () => Promise<void>; markInterrupted?: () => Promise<void> } = {},
	): {
		supervisor: { recoverUncertainWorkerOperations(target: RecoveryWorker): Promise<void> };
		log: ReturnType<typeof vi.fn>;
	} {
		const log = vi.fn();
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			catalog: {
				start: catalog.start ?? vi.fn(async () => undefined),
				markInterrupted: catalog.markInterrupted ?? vi.fn(async () => undefined),
			},
			log,
			assertRecoveryAllowed: vi.fn(async () => undefined),
		}) as { recoverUncertainWorkerOperations(target: RecoveryWorker): Promise<void> };
		return { supervisor, log };
	}

	it("marks each busy worker session interrupted independently, even when one notice is refused", async () => {
		// A stale pid whose journaled start id no longer matches is left alone.
		const { root, worker } = recoveryFixture({
			sessions: [
				{ activeSessionId: "root-active", sessionFile: "/tmp/root.jsonl", operation: "model_stream" },
				{ activeSessionId: "child-active", sessionFile: "/tmp/child.jsonl", operation: "tool_execution" },
			],
			orphan: { pid: 987_654, processStartId: "reused-process" },
		});
		const markInterrupted = vi.fn().mockRejectedValueOnce(new Error("session file is gone"));
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		const { supervisor } = recoverySupervisor(worker, { markInterrupted });

		try {
			await supervisor.recoverUncertainWorkerOperations(worker);
			expect(kill).not.toHaveBeenCalled();
			expect(markInterrupted).toHaveBeenCalledTimes(2);
			expect(markInterrupted).toHaveBeenCalledWith("/tmp/root.jsonl", "root-active", ["model_stream"]);
			expect(markInterrupted).toHaveBeenCalledWith("/tmp/child.jsonl", "child-active", ["tool_execution"]);
		} finally {
			kill.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ name: "identity-bearing", hasProcessIdentity: true, retained: true },
		{ name: "PID-only", hasProcessIdentity: false, retained: false },
	])("retains only a $name orphan journal after a failed reap", async ({ hasProcessIdentity, retained }) => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-orphan-retry-test-"));
		const orphanJournalPath = join(root, "worker.orphans.jsonl");
		const workerPid = 987_653;
		const orphanPid = process.pid;
		const processStartId = hasProcessIdentity ? getProcessStartId(orphanPid) : undefined;
		if (hasProcessIdentity) expect(processStartId).toBeDefined();
		writeFileSync(
			orphanJournalPath,
			`${JSON.stringify({
				version: 1,
				pid: orphanPid,
				ownerPid: workerPid,
				...(processStartId ? { processStartId } : {}),
				active: true,
				recordedAt: new Date().toISOString(),
			})}
`,
		);
		const worker = {
			descriptor: {
				workerId: "worker-orphan-retry",
				pid: workerPid,
				rootActiveSessionId: "root-active",
				recoveryJournalPath: join(root, "worker.recovery.jsonl"),
				orphanProcessJournalPath: orphanJournalPath,
			},
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([[worker.descriptor.workerId, worker]]),
			shuttingDown: false,
			catalog: { start: vi.fn(async () => undefined), markInterrupted: vi.fn(async () => undefined) },
			log: vi.fn(),
			assertRecoveryAllowed: vi.fn(async () => undefined),
		}) as {
			recoverUncertainWorkerOperations(target: typeof worker): Promise<void>;
		};
		const kill = vi.spyOn(orphanProcessModule, "killOrphanProcess").mockReturnValue(false);

		try {
			await supervisor.recoverUncertainWorkerOperations(worker);

			if (hasProcessIdentity || process.platform !== "win32") {
				expect(kill).toHaveBeenCalledWith(orphanPid);
			} else {
				expect(kill).not.toHaveBeenCalled();
			}
			expect(existsSync(orphanJournalPath)).toBe(retained);
		} finally {
			kill.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("skips catalog startup when recovery has no interrupted operations", async () => {
		const { root, worker } = recoveryFixture({});
		const catalogStart = vi.fn(async () => {
			throw new Error("catalog unavailable");
		});
		const { supervisor } = recoverySupervisor(worker, { start: catalogStart });

		try {
			await expect(supervisor.recoverUncertainWorkerOperations(worker)).resolves.toBeUndefined();
			expect(catalogStart).not.toHaveBeenCalled();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not reap interrupted worker resources before the catalog is ready", async () => {
		const { root, worker, orphanJournalPath } = recoveryFixture({
			sessions: [{ activeSessionId: "root-active", sessionFile: "/tmp/root.jsonl", operation: "model_stream" }],
			workerPid: 987_654,
			orphan: { pid: process.pid, processStartId: getProcessStartId(process.pid) },
		});
		const catalogError = new Error("Timed out starting daemon catalog");
		const kill = vi.spyOn(orphanProcessModule, "killOrphanProcess").mockReturnValue(true);
		const { supervisor } = recoverySupervisor(worker, {
			start: vi.fn(async () => {
				throw catalogError;
			}),
		});

		try {
			await expect(supervisor.recoverUncertainWorkerOperations(worker)).rejects.toThrow(catalogError);
			expect(kill).not.toHaveBeenCalled();
			expect(existsSync(orphanJournalPath)).toBe(true);
		} finally {
			kill.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ name: "malformed data", data: undefined, error: /invalid update manifest/ },
		{
			name: "missing root disposition",
			data: { formatVersion: DAEMON_UPDATE_RESTART_FORMAT_VERSION, createdAt: "now", sessions: [] },
			error: /root disposition/,
		},
	])("cancels a prepare acknowledgement with $name", async ({ data, error }) => {
		const client = {
			requestWorker: vi.fn(async ({ type }: { type: string }) =>
				type === "worker_prepare_update" ? { success: true, data } : { success: true },
			),
			close: vi.fn(),
		};
		const worker = {
			descriptor: { workerId: "worker", lifecycle: "ready", rootActiveSessionId: "root" },
			client,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([["worker", worker]]),
		}) as { prepareUpdateRestartFenced(): Promise<unknown> };
		await expect(supervisor.prepareUpdateRestartFenced()).rejects.toThrow(error);
		expect(client.requestWorker).toHaveBeenCalledWith({ type: "worker_cancel_update" }, 5000);
	});

	it("accepts an explicitly discarded empty root", async () => {
		const client = {
			requestWorker: vi.fn(async ({ type }: { type: string }) =>
				type === "worker_prepare_update"
					? {
							success: true,
							data: {
								formatVersion: DAEMON_UPDATE_RESTART_FORMAT_VERSION,
								createdAt: "now",
								sessions: [],
								discardedActiveSessionIds: ["root"],
							},
						}
					: { success: true },
			),
		};
		const worker = {
			descriptor: { workerId: "worker", lifecycle: "ready", rootActiveSessionId: "root" },
			client,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([["worker", worker]]),
			validateAndPersistUpdateManifest: vi.fn(),
			stopWorker: vi.fn(async () => undefined),
		}) as { prepareUpdateRestartFenced(): Promise<{ discardedActiveSessionIds?: string[] }> };
		await expect(supervisor.prepareUpdateRestartFenced()).resolves.toMatchObject({
			discardedActiveSessionIds: ["root"],
		});
	});

	it("replays completed journaled mutations during restart preparation without taking a mutation lease", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-command-replay-"));
		const commandJournal = new CommandRecoveryJournal(join(root, "commands.jsonl"));
		const response = success("command-1", "kill");
		commandJournal.begin("client-1", "command-1", "kill");
		commandJournal.recordResult("client-1", "command-1", response);
		const writes: string[] = [];
		const client = {
			id: "socket-client",
			socket: {
				destroyed: false,
				write: vi.fn((chunk: string) => {
					writes.push(chunk);
					return true;
				}),
			},
		} as unknown as DaemonSocketClient;
		const mutationDrain = { begin: vi.fn(), end: vi.fn() };
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			ready: Promise.resolve(),
			workers: new Map(),
			protocolClientIds: new WeakMap(),
			commandJournal,
			mutationDrain,
			updateRestartPhase: "fencing",
			assertCurrentOwnership: vi.fn(async () => undefined),
			cancelOwnedWorkerCleanup: vi.fn(),
			handleCommand: vi.fn(async () => {
				throw new Error("completed command was dispatched again");
			}),
		}) as unknown as {
			handleLine(client: DaemonSocketClient, line: string): Promise<void>;
		};

		try {
			await supervisor.handleLine(
				client,
				JSON.stringify(
					createDaemonCommandEnvelope({ type: "kill", activeSessionId: "session-1" }, "command-1", "client-1"),
				),
			);
			expect(writes).toEqual([`${JSON.stringify(response)}\n`]);
			expect(mutationDrain.begin).not.toHaveBeenCalled();
			expect(mutationDrain.end).not.toHaveBeenCalled();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects genuinely new mutations during restart preparation without journaling or leasing them", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-supervisor-command-reject-"));
		const commandJournal = new CommandRecoveryJournal(join(root, "commands.jsonl"));
		const writes: string[] = [];
		const client = {
			id: "socket-client",
			socket: {
				destroyed: false,
				write: vi.fn((chunk: string) => {
					writes.push(chunk);
					return true;
				}),
			},
		} as unknown as DaemonSocketClient;
		const mutationDrain = { begin: vi.fn(), end: vi.fn() };
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			ready: Promise.resolve(),
			workers: new Map(),
			protocolClientIds: new WeakMap(),
			commandJournal,
			mutationDrain,
			updateRestartPhase: "fencing",
			assertCurrentOwnership: vi.fn(async () => undefined),
			cancelOwnedWorkerCleanup: vi.fn(),
		}) as unknown as {
			handleLine(client: DaemonSocketClient, line: string): Promise<void>;
		};

		try {
			await supervisor.handleLine(
				client,
				JSON.stringify(
					createDaemonCommandEnvelope({ type: "kill", activeSessionId: "session-1" }, "command-2", "client-1"),
				),
			);
			expect(writes.join(" ")).toContain("Daemon is preparing an update restart");
			expect(commandJournal.lookup("client-1", "command-2")).toBeUndefined();
			expect(mutationDrain.begin).not.toHaveBeenCalled();
			expect(mutationDrain.end).not.toHaveBeenCalled();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("fences and drains a mutation admitted at the first drain boundary before worker prepare", async () => {
		const mutationDrain = new MutationDrainLatch();
		const firstDrain = createDeferred();
		const originalWaitForDrain = mutationDrain.waitForDrain.bind(mutationDrain);
		vi.spyOn(mutationDrain, "waitForDrain").mockImplementationOnce(async (...args) => {
			await originalWaitForDrain(...args);
			mutationDrain.begin();
			firstDrain.resolve();
		});
		mutationDrain.begin(); // The prepare command itself remains in flight at the supervisor boundary.
		const prepareFenced = vi.fn(async () => ({
			formatVersion: DAEMON_UPDATE_RESTART_FORMAT_VERSION,
			createdAt: "now",
			sessions: [],
		}));
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			mutationDrain,
			workers: new Map(),
			prepareUpdateRestartFenced: prepareFenced,
		}) as {
			updateRestartPhase?: "draining" | "fencing" | "prepared";
			prepareUpdateRestart(): Promise<unknown>;
		};

		const prepare = supervisor.prepareUpdateRestart();
		await firstDrain.promise;
		await Promise.resolve();

		expect(supervisor.updateRestartPhase).toBe("fencing");
		expect(prepareFenced).not.toHaveBeenCalled();

		mutationDrain.end();
		await prepare;
		expect(prepareFenced).toHaveBeenCalledOnce();
		mutationDrain.end();
	});

	it("limits abort admission to mutation drain", async () => {
		const root = mkdtempSync(`/tmp/prime-update-drain-${process.pid}-`);
		const socketPath = join(root, "supervisor.sock");
		const supervisor = new DaemonSupervisor(socketPath, {
			defaultSessionConfig: { cwd: root, agentDir: root },
			descriptorDir: join(root, "workers"),
		});
		const client = new DaemonClient(socketPath);
		vi.spyOn(DaemonCatalogClient.prototype, "start").mockResolvedValue();
		try {
			await supervisor.start();
			await client.connect();
			const prepare = client.request({ type: "prepare_update_restart" });
			expect(await client.request({ type: "abort", activeSessionId: "missing" })).not.toMatchObject({
				error: "Daemon is preparing an update restart",
			});
			await prepare;
			await expect(client.request({ type: "abort", activeSessionId: "missing" })).resolves.toMatchObject({
				error: "Daemon is preparing an update restart",
				errorInfo: { code: "update_restarting" },
			});
		} finally {
			client.close();
			await Reflect.apply(Reflect.get(supervisor, "cleanupSupervisorResources"), supervisor, []);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects update prepare when a resident worker is recovering or disconnected", async () => {
		const requestWorker = vi.fn();
		const worker = {
			descriptor: { workerId: "resident-1", rootActiveSessionId: "blocked-root", lifecycle: "recovering" },
			client: undefined,
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([["resident-1", worker]]),
		}) as {
			prepareUpdateRestartFenced(): Promise<unknown>;
		};

		await expect(supervisor.prepareUpdateRestartFenced()).rejects.toThrow(
			/resident-1.*recovering.*disconnected.*blocked-root/,
		);
		expect(requestWorker).not.toHaveBeenCalled();
	});

	it("reports every worker that fails update prepare, naming a silent worker's sessions", async () => {
		const silent = {
			descriptor: { workerId: "silent", lifecycle: "ready", rootActiveSessionId: "plan-root" },
			client: {
				requestWorker: vi.fn(async () => {
					throw new DaemonWorkerProbeTimeoutError(
						"Timed out waiting for daemon worker response to worker_prepare_update",
					);
				}),
			},
			summaries: new Map([
				["plan-root", { sessionName: "pi-plan" }],
				["unnamed-child", {}],
			]),
		};
		const answered = {
			descriptor: { workerId: "answered", lifecycle: "ready", rootActiveSessionId: "repo-root" },
			client: {
				requestWorker: vi.fn(async () => ({
					success: false,
					error: "Sessions did not reach a restart checkpoint within 85000 ms: pi-repo (repo-root): turn preparing",
				})),
			},
			summaries: new Map(),
		};
		const preparedClient = {
			requestWorker: vi.fn(async ({ type }: { type: string }) =>
				type === "worker_prepare_update"
					? {
							success: true,
							data: {
								formatVersion: DAEMON_UPDATE_RESTART_FORMAT_VERSION,
								createdAt: "now",
								sessions: [],
								discardedActiveSessionIds: ["ok-root"],
							},
						}
					: { success: true },
			),
		};
		const prepared = {
			descriptor: { workerId: "prepared", lifecycle: "ready", rootActiveSessionId: "ok-root" },
			client: preparedClient,
			summaries: new Map(),
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map<string, unknown>([
				["silent", silent],
				["answered", answered],
				["prepared", prepared],
			]),
		}) as { prepareUpdateRestartFenced(deadline: number): Promise<unknown> };

		await expect(supervisor.prepareUpdateRestartFenced(Date.now() + 100_000)).rejects.toThrow(
			"worker silent (sessions: pi-plan, unnamed-child): Timed out waiting for daemon worker response to worker_prepare_update; " +
				"worker answered: Sessions did not reach a restart checkpoint within 85000 ms: pi-repo (repo-root): turn preparing",
		);
		expect(preparedClient.requestWorker).toHaveBeenCalledWith({ type: "worker_cancel_update" }, 5000);
	});

	it("gives each worker a checkpoint budget that ends before the supervisor stops waiting", async () => {
		const requestWorker = vi.fn(async () => {
			throw new DaemonWorkerProbeTimeoutError(
				"Timed out waiting for daemon worker response to worker_prepare_update",
			);
		});
		const worker = {
			descriptor: { workerId: "worker", lifecycle: "ready", rootActiveSessionId: "root" },
			client: { requestWorker },
			summaries: new Map(),
		};
		const supervisor = Object.assign(Object.create(DaemonSupervisor.prototype), {
			workers: new Map([["worker", worker]]),
		}) as { prepareUpdateRestartFenced(deadline: number): Promise<unknown> };

		await expect(supervisor.prepareUpdateRestartFenced(Date.now() + 100_000)).rejects.toThrow(
			"worker worker (sessions: none known)",
		);
		expect(requestWorker).toHaveBeenCalledWith(
			{ type: "worker_prepare_update", checkpointTimeoutMs: 85_000 },
			90_000,
		);
		expect(workerCheckpointBudgetMs(4_000)).toBe(2_000);
		expect(workerCheckpointBudgetMs(1)).toBe(1);
	});

	it("derives per-attempt handshake budgets from the remaining outer connect deadline", () => {
		const now = 1_000_000;
		expect(handshakeBudgetMs(now + 30_000, now)).toBe(30_000);
		expect(handshakeBudgetMs(now + 2_500, now)).toBe(2_500);
		expect(handshakeBudgetMs(now + 25, now)).toBe(25);
		expect(() => handshakeBudgetMs(now, now)).toThrow(DaemonWorkerProbeTimeoutError);
		expect(() => handshakeBudgetMs(now - 1, now)).toThrow(DaemonWorkerProbeTimeoutError);
	});
});
