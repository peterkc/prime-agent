import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { lock } from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { DAEMON_EXIT_WHEN_IDLE_ENV } from "../src/cli/subprocess-launch.js";
import { getSessionsDir } from "../src/config.js";
import { type AgentCronJob, AgentCronJobStore, SESSION_SCHEDULED_JOBS_FILENAME } from "../src/core/cron-jobs.js";
import { persistUserStop } from "../src/core/session-input-stop.js";
import { acquireSessionLease, canonicalSessionPath, SESSION_LEASES_ENABLED_ENV } from "../src/core/session-lease.js";
import * as sessionFiles from "../src/core/session-manager.js";
import { getSessionArtifactPathForFile, type SessionInfo, SessionManager } from "../src/core/session-manager.js";
import { workerRosterEntryFromSummary } from "../src/modes/daemon/agent-roster.js";
import { createDaemonCommandEnvelope, type DaemonCommand, success } from "../src/modes/daemon/daemon-protocol.js";
import type { SessionSummary } from "../src/modes/daemon/daemon-session-list.js";
import {
	DaemonSupervisor,
	idleEvictionSweepIntervalMs,
	WorkerStopTimeoutError,
} from "../src/modes/daemon/daemon-supervisor.js";
import { ROSTER_HEARTBEAT_INTERVAL_MS } from "../src/modes/daemon/daemon-worker-protocol.js";
import { RlmSpawnLedger } from "../src/modes/daemon/rlm-ledger.js";
import * as childProcess from "../src/utils/child-process.js";
import { seedSupervisorRoster } from "./fixtures/roster-seed.js";
import { createDeferred } from "./suite/scheduling.js";

interface WorkerFixture {
	descriptor: {
		workerId: string;
		lifecycle: "starting" | "ready" | "recovering" | "failed";
		rootActiveSessionId: string;
		rootSessionId: string;
		sessionFile?: string;
		pid: number;
		processStartId?: string;
		ownerClientId?: string;
		stopRequestedAt?: string;
		createCommand: { type: "create"; config?: { sessionDir?: string } };
		version?: number;
		supervisorSocketPath?: string;
		socketPath?: string;
		authenticationToken?: string;
		recoveryJournalPath?: string;
		createdAt?: string;
		updatedAt?: string;
		consecutiveFailures?: number;
	};
	descriptorPath?: string;
	transcriptCaches?: Map<string, unknown>;
	snapshotCache?: Map<string, unknown>;
	stopRevision?: number;
	client?: {
		request: ReturnType<typeof vi.fn>;
		requestWorker: ReturnType<typeof vi.fn>;
		close: ReturnType<typeof vi.fn>;
	};
	summaries: Map<string, SessionSummary>;
	intentionalStop: boolean;
	updateRestartPrepareClient?: object;
}

interface SupervisorInternals {
	workers: Map<string, WorkerFixture>;
	clients: Set<{ id: string; attachedActiveSessionIds: Set<string> }>;
	idleEvictionFence?: Promise<void>;
	idleEvictionSweep?: Promise<void>;
	shuttingDown: boolean;
	settingsManager: { reload(): Promise<void>; getIdleEvictionMinutes(): number | "off" };
	startupComplete: boolean;
	server?: Server;
	consumeWorkerRosterDelta(worker: WorkerFixture, payload: Buffer): void;
	refreshIdleExit(): Promise<void> | undefined;
	cancelIdleExit(): void;
	handleConnection(socket: Socket): void;
	trackIdleExitWork<T>(work: () => Promise<T>): Promise<T>;
	clearScheduledWakeTimer(): void;
	clearIdleEvictionTimer(): void;
	clearHeartbeatsChangedBroadcast(): void;
	clearRosterWatchdogTimer(): void;
	mutationDrain: {
		begin(): void;
		end(): void;
		waitForDrain(remaining: number, signal: AbortSignal, message: string): Promise<void>;
	};
	catalog: { resolve: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; list?: ReturnType<typeof vi.fn> };
	rlmSpawnLedgerInstance?: { family: ReturnType<typeof vi.fn>; liveEdges: ReturnType<typeof vi.fn> };
	updateRestartPhase?: "draining" | "fencing" | "prepared";
	createOrReuseWorker: Mock<
		(clientId: string, command: { type: "create"; sessionPath: string }) => Promise<WorkerFixture>
	>;
	stopWorker: ReturnType<typeof vi.fn>;
	log: ReturnType<typeof vi.fn>;
	scheduledWakeTimer?: ReturnType<typeof setTimeout>;
	scheduledWakeRecompute?: Promise<void>;
	onWorkerResidencyGained(worker: object): void;
	broadcastHeartbeatsChanged(): void;
	scheduleIdleEvictionSweep(): void;
	runIdleEvictionSweep(now?: number): Promise<void>;
	acquireIdleEvictionFence(replacementWait: "wait" | "skip"): Promise<(() => void) | undefined>;
	evictEmptySessionOnLastDetach(activeSessionId: string): Promise<void>;
	collectPassiveScheduledJobs(): Promise<Array<{ rootSessionFile: string; job: AgentCronJob }>>;
	recomputeScheduledSessionWake(): Promise<void>;
	wakeDueScheduledSessions(now?: number): Promise<void>;
	sampleRestartReadiness(horizonMinutes: number): Promise<{ sessions: Array<{ dueJobs: unknown[] }> }>;
	shutdown(
		exitCode: number,
		fate: { kind: "handoff"; relaunch?: true } | { kind: "archive"; force: boolean },
	): Promise<never>;
	handleLine(client: object, line: string): Promise<void>;
	handleCommand(client: object, command: object): Promise<unknown>;
	writeRosterEntry(entry: object, worker?: object): unknown;
	cancelEphemeralWorkerScheduledJobs(worker: WorkerFixture): Promise<boolean>;
	descriptorDir: string;
	socketPath: string;
	defaultSessionConfig: { agentDir?: string; sessionDir?: string };
	persistWorker(worker: WorkerFixture): void;
	stopWorkerUntracked(worker: WorkerFixture, removeDescriptor: boolean, force?: boolean): Promise<void>;
	promoteOwnedWorker(client: object, worker: WorkerFixture): Promise<void>;
	loadWorkerDescriptors(): void;
	adoptOrRecoverWorker(worker: WorkerFixture): Promise<void>;
	assertRecoveryAllowed: () => Promise<void>;
	cancelScheduledJobsForSessionTree: (id: string, file: string) => Promise<void>;
}

const tempDirs: string[] = [];
const supervisors: SupervisorInternals[] = [];

afterEach(async () => {
	for (const supervisor of supervisors.splice(0)) {
		supervisor.shuttingDown = true;
		supervisor.cancelIdleExit();
		supervisor.clearScheduledWakeTimer();
		supervisor.clearIdleEvictionTimer();
		supervisor.clearHeartbeatsChangedBroadcast();
		supervisor.clearRosterWatchdogTimer();
		await supervisor.scheduledWakeRecompute;
	}
	for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function settleAsyncWork(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
}

function makeSummary(id: string, now: number, overrides: Partial<SessionSummary> = {}): SessionSummary {
	return {
		id,
		activeSessionId: id,
		sessionId: `${id}-session`,
		lifecycle: "live",
		activity: "idle",
		isSessionActive: false,
		lastActivityAt: new Date(now - 120 * 60_000).toISOString(),
		cwd: "/tmp/project",
		isStreaming: false,
		isCompacting: false,
		attachedClients: 0,
		messageCount: 1,
		sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		...overrides,
	};
}

function makeWorker(id: string, summaries: SessionSummary[]): WorkerFixture {
	const client = {
		request: vi.fn(async () => success(undefined, "list", { sessions: summaries })),
		requestWorker: vi.fn(),
		close: vi.fn(),
	};
	return {
		descriptor: {
			workerId: id,
			lifecycle: "ready",
			rootActiveSessionId: `${id}-descriptor-root`,
			rootSessionId: `${id}-root-session`,
			pid: 2_147_483_647,
			createCommand: { type: "create" },
		},
		client,
		summaries: new Map(summaries.map((summary) => [summary.activeSessionId ?? summary.id, summary])),
		intentionalStop: false,
	};
}

function makeSupervisor(idleEvictionMinutes: number | "off" = 90, exitWhenIdle?: boolean): SupervisorInternals {
	const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-eviction-"));
	tempDirs.push(directory);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "settings.json"), JSON.stringify({ idleEvictionMinutes }));
	const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
		defaultSessionConfig: { agentDir: directory, cwd: directory },
		descriptorDir: join(directory, "workers"),
		exitWhenIdle,
	}) as unknown as SupervisorInternals;
	supervisors.push(supervisor);
	supervisor.stopWorker = vi.fn(async (worker: WorkerFixture) => {
		supervisor.workers.delete(worker.descriptor.workerId);
	});
	supervisor.log = vi.fn();
	return supervisor;
}

describe("daemon supervisor custom-socket idle exit", () => {
	const period = 100;
	const makeReady = (marked = true) => {
		vi.stubEnv("PRIME_AGENT_INTERNAL_DAEMON_IDLE_EXIT_MS", String(period));
		const supervisor = makeSupervisor(90, marked ? true : undefined);
		mkdirSync(supervisor.descriptorDir);
		supervisor.startupComplete = true;
		return supervisor;
	};

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	it("pi-5bkna: starts a full quiet period after the last client disconnects", async () => {
		vi.useFakeTimers();
		const supervisor = makeReady();
		// Keep actual scheduling/cleanup logic; prevent the unit test process from exiting.
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			throw new Error("test exit");
		});
		supervisor.rlmSpawnLedgerInstance = { family: vi.fn(async () => []), liveEdges: vi.fn() };
		const socket = new Socket();
		try {
			await supervisor.refreshIdleExit();
			await vi.advanceTimersByTimeAsync(period - 1);
			supervisor.handleConnection(socket);
			await vi.advanceTimersByTimeAsync(period * 2);
			expect(exit).not.toHaveBeenCalled();
			socket.emit("close");
			await vi.advanceTimersByTimeAsync(period - 1);
			expect(exit).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(exit).toHaveBeenCalledWith(0);
		} finally {
			socket.destroy();
		}
	});

	it.each([
		"worker",
		"running work",
		"active job",
		"paused job",
		"off-root session",
		"unreadable scan",
		"unmarked supervisor",
	] as const)("pi-5bkna: applies idle exit blockers (%s)", async (kind) => {
		const supervisor = makeReady(kind !== "unmarked supervisor");
		const sessionId = "saved";
		const sessionDir = join(supervisor.descriptorDir, kind === "off-root session" ? "outside" : "..", "sessions");
		const sessionFile = join(sessionDir, `${sessionId}.jsonl`);
		if (kind === "active job" || kind === "paused job") {
			mkdirSync(sessionDir, { recursive: true });
			writeFileSync(sessionFile, "");
			const store = AgentCronJobStore.forSessionArtifacts();
			store.registerSessionArtifact(sessionId, getSessionArtifactPathForFile(sessionFile, sessionId));
			await store.createHeartbeat({
				activeSessionId: "saved-active",
				sessionId,
				sessionFile,
				cwd: sessionDir,
				scheduleText: "every 5m",
				prompt: "tick",
			});
			if (kind === "paused job") await store.pauseHeartbeat("saved-active");
		} else if (kind === "unreadable scan") {
			writeFileSync(join(supervisor.descriptorDir, "..", "sessions"), "not a directory");
		}
		const worker = makeWorker("worker", []);
		if (kind === "worker") supervisor.workers.set("worker", worker);
		if (kind === "off-root session") {
			// Persisting admission records its actual path before the descriptor can disappear.
			worker.descriptor.sessionFile = sessionFile;
			worker.descriptorPath = join(supervisor.descriptorDir, "worker.json");
			supervisor.persistWorker(worker);
			rmSync(worker.descriptorPath);
		}
		vi.useFakeTimers();
		let resolveExit!: (code: number | string | null | undefined) => void;
		const exited = new Promise<number | string | null | undefined>((resolve) => {
			resolveExit = resolve;
		});
		const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
			resolveExit(code);
			throw new Error("test exit");
		});
		let finishWork!: () => void;
		const work =
			kind === "running work"
				? supervisor.trackIdleExitWork(
						() =>
							new Promise<void>((resolve) => {
								finishWork = resolve;
							}),
					)
				: undefined;
		try {
			await supervisor.refreshIdleExit();
			expect(vi.getTimerCount()).toBe(kind === "paused job" ? 1 : 0);
			await vi.advanceTimersByTimeAsync(period * 2);
			if (kind === "unreadable scan") {
				expect(supervisor.log).toHaveBeenCalledWith(expect.stringContaining("Could not verify daemon inactivity"));
			}
			if (kind === "paused job") await expect(exited).resolves.toBe(0);
			else expect(exit).not.toHaveBeenCalled();
		} finally {
			finishWork?.();
			await work;
		}
	});

	it.each(["in-tree", "off-root", "dot-dot escape", "symlink escape"] as const)(
		"pi-5bkna: checks subagent roster paths before arming idle exit (%s)",
		async (kind) => {
			const supervisor = makeReady();
			const agentDir = join(supervisor.descriptorDir, "..");
			const childDir = join(agentDir, "session-artifacts", "root", "sub-x");
			const outside = join(agentDir, "outside");
			mkdirSync(childDir, { recursive: true });
			mkdirSync(outside);
			writeFileSync(join(outside, "child.jsonl"), "");
			const link = join(childDir, "link");
			if (kind === "symlink escape") symlinkSync(outside, link, "junction");
			const childPaths = {
				"in-tree": join(childDir, "child.jsonl"),
				"off-root": join(outside, "child.jsonl"),
				"dot-dot escape": [childDir, "..", "..", "..", "outside", "child.jsonl"].join(sep),
				"symlink escape": join(link, "child.jsonl"),
			};
			const worker = makeWorker("worker", []);
			supervisor.workers.set("worker", worker);
			const child = makeSummary("child", Date.now(), { runtimeKind: "subagent", sessionFile: childPaths[kind] });
			supervisor.consumeWorkerRosterDelta(
				worker,
				Buffer.from(JSON.stringify({ type: "roster_delta", entries: [workerRosterEntryFromSummary(child)] })),
			);
			supervisor.workers.delete("worker");
			vi.useFakeTimers();
			await supervisor.refreshIdleExit();
			expect(vi.getTimerCount()).toBe(kind === "in-tree" ? 1 : 0);
		},
	);

	it("pi-5bkna: stops accepting connections before waiting for idle shutdown cleanup", async () => {
		vi.useFakeTimers();
		const supervisor = makeReady();
		const server = createServer();
		supervisor.server = server;
		let finishCatalogStop!: () => void;
		const cleanup = new Promise<void>((resolve) => {
			finishCatalogStop = resolve;
		});
		let notifyCatalogStop!: () => void;
		const stopping = new Promise<void>((resolve) => {
			notifyCatalogStop = resolve;
		});
		vi.spyOn(supervisor.catalog, "stop").mockImplementation(() => {
			notifyCatalogStop();
			return cleanup;
		});
		const shutdown = vi.spyOn(supervisor, "shutdown");
		vi.spyOn(process, "exit").mockImplementation(() => {
			throw new Error("test exit");
		});
		try {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			await supervisor.refreshIdleExit();
			await vi.advanceTimersByTimeAsync(period);
			await stopping;
			expect(server.listening).toBe(false);
		} finally {
			finishCatalogStop();
			await shutdown.mock.results[0]?.value.catch(() => undefined);
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it.each([true, false])("pi-5bkna: self-restart preserves the marker state (%s)", async (marked) => {
		const supervisor = makeReady(marked);
		const replacement = new ChildProcess();
		vi.spyOn(replacement, "unref").mockImplementation(() => undefined);
		const spawn = vi.spyOn(childProcess, "spawnHidden").mockReturnValue(replacement);
		vi.spyOn(process, "exit").mockImplementation(() => {
			throw new Error("test exit");
		});
		await expect(supervisor.shutdown(0, { kind: "handoff", relaunch: true })).rejects.toThrow("test exit");
		expect(spawn.mock.calls[0]![2]?.env?.[DAEMON_EXIT_WHEN_IDLE_ENV]).toBe(marked ? "1" : undefined);
	});
});

describe("daemon supervisor whole-tree eviction", () => {
	it("derives a bounded sweep interval from the live threshold", () => {
		expect(idleEvictionSweepIntervalMs("off")).toBe(5 * 60_000);
		expect(idleEvictionSweepIntervalMs(90)).toBe(5 * 60_000);
		expect(idleEvictionSweepIntervalMs(6)).toBe(2 * 60_000);
		expect(idleEvictionSweepIntervalMs(1)).toBe(60_000);
	});

	it("stops a fully idle worker and leaves pinned workers resident", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const idle = makeWorker("idle", [makeSummary("idle-root", now), makeSummary("idle-child", now)]);
		const active = makeWorker("active", [makeSummary("active-root", now, { isSessionActive: true })]);
		const heartbeat = makeWorker("heartbeat", [makeSummary("heartbeat-root", now, { hasRegisteredHeartbeat: true })]);
		const cron = makeWorker("cron", [makeSummary("cron-root", now, { hasRegisteredCronJob: true })]);
		const attached = makeWorker("attached", [makeSummary("attached-root", now)]);
		// A schedule outside the enumerable sessions root cannot be re-woken; it must stay resident.
		const sessionsRoot = getSessionsDir(supervisor.defaultSessionConfig.agentDir ?? "");
		mkdirSync(sessionsRoot, { recursive: true });
		heartbeat.descriptor.sessionFile = join(sessionsRoot, "heartbeat-root.jsonl");
		const blindDir = mkdtempSync(join(tmpdir(), "prime-custom-session-dir-"));
		tempDirs.push(blindDir);
		const blind = makeWorker("blind-heartbeat", [makeSummary("blind-root", now, { hasRegisteredHeartbeat: true })]);
		blind.descriptor.sessionFile = join(blindDir, "blind-root.jsonl");
		for (const worker of [idle, active, heartbeat, cron, attached, blind]) {
			supervisor.workers.set(worker.descriptor.workerId, worker);
		}
		seedSupervisorRoster(supervisor, idle, active, heartbeat, cron, attached, blind);
		supervisor.clients.add({ id: "viewer", attachedActiveSessionIds: new Set(["attached-root"]) });

		await supervisor.runIdleEvictionSweep(now);

		expect(supervisor.stopWorker).toHaveBeenCalledTimes(2);
		expect(supervisor.stopWorker).toHaveBeenCalledWith(idle, true);
		expect(supervisor.stopWorker).toHaveBeenCalledWith(heartbeat, true);
		expect(supervisor.log).toHaveBeenCalledWith(
			expect.stringMatching(/Evicted idle worker idle .*idleMinutes=120 sessions=2/),
		);
		expect([...supervisor.workers.keys()].sort()).toEqual(["active", "attached", "blind-heartbeat", "cron"]);
	});

	it("keeps a custom-dir worker resident when a heartbeat lands during the eviction drain", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const blindDir = mkdtempSync(join(tmpdir(), "prime-custom-session-dir-"));
		tempDirs.push(blindDir);
		const worker = makeWorker("blind", [makeSummary("blind-root", now)]);
		worker.descriptor.sessionFile = join(blindDir, "blind-root.jsonl");
		supervisor.workers.set("blind", worker);
		seedSupervisorRoster(supervisor, worker);
		const armed = makeSummary("blind-root", now, { hasRegisteredHeartbeat: true });
		worker
			.client!.request.mockImplementationOnce(async () =>
				success(undefined, "list", { sessions: [makeSummary("blind-root", now)] }),
			)
			.mockImplementation(async () => {
				// A heartbeat_set admitted mid-drain pushes its registration mark before the fenced recheck.
				supervisor.writeRosterEntry(workerRosterEntryFromSummary(armed), worker);
				return success(undefined, "list", { sessions: [armed] });
			});

		await supervisor.runIdleEvictionSweep(now);

		expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(supervisor.workers.get("blind")).toBe(worker);
	});

	it.each<{
		name: string;
		pull?: Partial<SessionSummary>;
		push?: Partial<SessionSummary>;
		wakeable?: boolean;
		evict: boolean;
	}>([
		{ name: "busy pull", pull: { isSessionActive: true }, evict: false },
		{ name: "#178 pending context pull", pull: { hasRecoveredNextTurnContext: true }, evict: false },
		{ name: "#178 pending context push", push: { hasRecoveredNextTurnContext: true }, evict: false },
		{ name: "attached pull", pull: { directAttachedClients: 1 }, evict: false },
		{ name: "cron pull", pull: { hasRegisteredCronJob: true }, wakeable: true, evict: false },
		{ name: "wake-blind heartbeat pull", pull: { hasRegisteredHeartbeat: true }, evict: false },
		{ name: "running children pull", pull: { hasRunningRlmChildren: true }, evict: false },
		{ name: "newer pull", pull: { lastActivityAt: "2026-08-01T11:58:00.000Z" }, evict: false },
		{ name: "newer push", push: { lastActivityAt: "2026-08-01T11:58:00.000Z" }, evict: false },
		{ name: "busy push", push: { isSessionActive: true }, evict: false },
		{ name: "attached push", push: { directAttachedClients: 1 }, evict: false },
		{ name: "cron push", push: { hasRegisteredCronJob: true }, wakeable: true, evict: false },
		{ name: "wake-blind heartbeat push", push: { hasRegisteredHeartbeat: true }, evict: false },
		{ name: "wakeable heartbeat pull", pull: { hasRegisteredHeartbeat: true }, wakeable: true, evict: true },
		{ name: "invalid pull timestamp", pull: { lastActivityAt: "invalid" }, evict: true },
		{ name: "invalid push timestamp", push: { lastActivityAt: "invalid" }, evict: true },
		{
			name: "both timestamps invalid",
			pull: { lastActivityAt: "invalid" },
			push: { lastActivityAt: "invalid" },
			evict: false,
		},
		{ name: "unknown busy state", pull: { isSessionActive: undefined }, evict: false },
		{ name: "unchanged idle", evict: true },
	])("#173: reconciles roster and fenced list ($name)", async ({ pull, push, wakeable, evict }) => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const idle = makeSummary("root", now);
		const worker = makeWorker("worker", [idle]);
		const sessionDir = wakeable
			? getSessionsDir(supervisor.defaultSessionConfig.agentDir ?? "")
			: join(supervisor.descriptorDir, "custom");
		mkdirSync(sessionDir, { recursive: true });
		worker.descriptor.sessionFile = join(sessionDir, "root.jsonl");
		supervisor.workers.set("worker", worker);
		seedSupervisorRoster(supervisor, worker);
		let enterFence!: () => void;
		const fenced = new Promise<void>((resolve) => {
			enterFence = resolve;
		});
		let releaseFence!: () => void;
		const release = new Promise<void>((resolve) => {
			releaseFence = resolve;
		});
		worker
			.client!.request.mockImplementationOnce(async () => success(undefined, "list", { sessions: [idle] }))
			.mockImplementationOnce(async () => {
				enterFence();
				await release;
				return success(undefined, "list", { sessions: [{ ...idle, ...pull }] });
			});
		const sweep = supervisor.runIdleEvictionSweep(now);
		try {
			await Promise.race([
				fenced,
				sweep.then(() => {
					throw new Error("Sweep finished before fenced refresh");
				}),
			]);
			expect(supervisor.idleEvictionFence).toBeDefined();
			if (push) supervisor.writeRosterEntry(workerRosterEntryFromSummary({ ...idle, ...push }), worker);
		} finally {
			releaseFence();
			await sweep;
		}
		if (evict) {
			expect(supervisor.stopWorker).toHaveBeenCalledExactlyOnceWith(worker, true);
			expect(supervisor.log).toHaveBeenCalledWith(expect.stringMatching(/idleMinutes=120 sessions=1$/));
		} else expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(supervisor.workers.has("worker")).toBe(!evict);
	});

	it.each(["no sessions", "queued child", "pull-only busy child", "roster-only busy child"] as const)(
		"#173: respects the worker tree (%s)",
		async (kind) => {
			const now = Date.parse("2026-08-01T12:00:00.000Z");
			const supervisor = makeSupervisor();
			const root = makeSummary("root", now);
			const worker = makeWorker("worker", kind === "no sessions" ? [] : [root]);
			supervisor.workers.set("worker", worker);
			seedSupervisorRoster(supervisor, worker);
			const child = makeSummary("child", now, { isSessionActive: true, parentActiveSessionId: "root" });
			if (kind === "queued child" || kind === "roster-only busy child") {
				supervisor.writeRosterEntry(
					{
						...workerRosterEntryFromSummary(child),
						...(kind === "queued child" ? { queuedChild: true } : {}),
					},
					worker,
				);
			} else if (kind === "pull-only busy child") {
				worker.client!.request.mockResolvedValue(success(undefined, "list", { sessions: [root, child] }));
			}
			await supervisor.runIdleEvictionSweep(now);
			if (kind === "queued child") expect(supervisor.stopWorker).toHaveBeenCalledExactlyOnceWith(worker, true);
			else expect(supervisor.stopWorker).not.toHaveBeenCalled();
		},
	);

	it("delegates capped child passivation only to live non-evictable workers", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const active = makeWorker("active", [
			makeSummary("active-root", now, { isSessionActive: true }),
			makeSummary("idle-child", now, { runtimeKind: "subagent", parentActiveSessionId: "active-root" }),
		]);
		const whollyIdle = makeWorker("wholly-idle", [makeSummary("idle-root", now)]);
		active.client!.requestWorker.mockResolvedValue({
			type: "response",
			command: "worker_passivate_idle_children",
			success: true,
			data: { count: 1 },
		});
		supervisor.workers.set("active", active);
		supervisor.workers.set("wholly-idle", whollyIdle);
		seedSupervisorRoster(supervisor, active, whollyIdle);

		await supervisor.runIdleEvictionSweep(now);

		expect(active.client?.requestWorker).toHaveBeenCalledWith(
			{
				type: "worker_passivate_idle_children",
				idleEvictionMinutes: 90,
				now,
				limit: 2,
			},
			30_000,
		);
		expect(whollyIdle.client?.requestWorker).not.toHaveBeenCalled();
		expect(supervisor.stopWorker).toHaveBeenCalledWith(whollyIdle, true);
	});

	it("does not fence unrelated mutations while child passivation is in flight", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const active = makeWorker("active", [makeSummary("active-root", now, { isSessionActive: true })]);
		let releasePassivation!: () => void;
		active.client!.requestWorker.mockImplementation(
			() =>
				new Promise((resolve) => {
					releasePassivation = () =>
						resolve({
							type: "response",
							command: "worker_passivate_idle_children",
							success: true,
							data: { count: 0 },
						});
				}),
		);
		supervisor.workers.set("active", active);

		const sweep = supervisor.runIdleEvictionSweep(now);
		await vi.waitFor(() => expect(active.client?.requestWorker).toHaveBeenCalledOnce());

		expect(supervisor.idleEvictionFence).toBeUndefined();
		releasePassivation();
		await sweep;
	});

	it("uses canonical busy state so a stale parent with a running child is not evicted", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const parent = makeWorker("parent", [makeSummary("parent-root", now, { hasRunningRlmChildren: true })]);
		supervisor.workers.set("parent", parent);

		await supervisor.runIdleEvictionSweep(now);

		expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(supervisor.workers.has("parent")).toBe(true);
	});

	it("honors off after reloading settings at sweep time", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor("off");
		const idle = makeWorker("idle", [makeSummary("idle-root", now)]);
		supervisor.workers.set("idle", idle);

		await supervisor.runIdleEvictionSweep(now);

		expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(idle.client?.request).not.toHaveBeenCalled();
	});

	it("awaits an in-flight eviction sweep before shutdown tears down workers", async () => {
		vi.useFakeTimers();
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		vi.setSystemTime(now);
		let resolveList: (response: ReturnType<typeof success>) => void = () => undefined;
		const listResponse = new Promise<ReturnType<typeof success>>((resolve) => {
			resolveList = resolve;
		});
		const supervisor = makeSupervisor();
		const idle = makeWorker("idle", [makeSummary("idle-root", now)]);
		idle.client!.request = vi.fn(() => listResponse);
		supervisor.workers.set("idle", idle);
		supervisor.catalog.stop = vi.fn(async () => undefined);
		const exit = vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
			throw new Error(`exit ${code}`);
		}) as typeof process.exit);

		try {
			supervisor.scheduleIdleEvictionSweep();
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(idle.client?.request).toHaveBeenCalledOnce();

			const shutdown = supervisor.shutdown(42, { kind: "handoff" }).then(
				() => undefined,
				(error: unknown) => error,
			);
			await Promise.resolve();
			expect(exit).not.toHaveBeenCalled();
			expect(supervisor.stopWorker).not.toHaveBeenCalled();

			resolveList(success(undefined, "list", { sessions: [makeSummary("idle-root", now)] }));
			await expect(shutdown).resolves.toEqual(new Error("exit 42"));
			expect(supervisor.stopWorker).not.toHaveBeenCalled();
			expect(exit).toHaveBeenCalledWith(42);
		} finally {
			exit.mockRestore();
			vi.useRealTimers();
		}
	});

	it("reopens an inactive saved session through the existing create path used before attach", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const rootSummary = makeSummary("new-active-id", now, {
			sessionId: "saved-session",
			sessionFile: "/tmp/saved.jsonl",
		});
		const reopened = makeWorker("reopened", [rootSummary]);
		reopened.descriptor.rootActiveSessionId = "new-active-id";
		supervisor.createOrReuseWorker = vi.fn(async () => {
			seedSupervisorRoster(supervisor, reopened);
			return reopened;
		});
		const client = { id: "viewer", attachedActiveSessionIds: new Set<string>() };

		const response = await supervisor.handleCommand(client, {
			id: "create-1",
			type: "create",
			sessionPath: "/tmp/saved.jsonl",
			continueRecent: false,
		});

		expect(supervisor.createOrReuseWorker).toHaveBeenCalledWith(
			"viewer",
			expect.objectContaining({ sessionPath: "/tmp/saved.jsonl" }),
		);
		expect(response).toMatchObject({
			success: true,
			command: "create",
			data: { activeSessionId: "new-active-id", sessionId: "saved-session" },
		});
	});

	it("resolves a saved target in the source worker's create-time session directory", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const sourceSummary = makeSummary("source-active", now, { sessionId: "source-session" });
		const source = makeWorker("source", [sourceSummary]);
		Object.assign(source.descriptor, { sessionDir: "/tmp/custom-sessions" });
		source.summaries = new Map([["source-active", sourceSummary]]);
		const targetSummary = makeSummary("target-active", now, {
			sessionId: "target-session",
			sessionFile: "/tmp/target.jsonl",
		});
		const target = makeWorker("target", [targetSummary]);
		target.descriptor.rootActiveSessionId = "target-active";
		target.client!.requestWorker.mockResolvedValue({
			type: "response",
			command: "worker_deliver_message",
			success: true,
			data: { deliveryStatus: "delivered" },
		});
		supervisor.workers.set("source", source);
		seedSupervisorRoster(supervisor, source);
		supervisor.catalog.resolve = vi.fn(async () => "/tmp/target.jsonl");
		supervisor.createOrReuseWorker = vi.fn(async () => {
			seedSupervisorRoster(supervisor, target);
			return target;
		});
		const client = { id: "sender", attachedActiveSessionIds: new Set<string>() };

		const response = await supervisor.handleCommand(client, {
			id: "message-1",
			type: "send_message",
			targetActiveSessionId: "target-session",
			fromActiveSessionId: "source-active",
			message: "wake up",
		});

		expect(supervisor.catalog.resolve).toHaveBeenCalledWith("target-session", "/tmp/project", "/tmp/custom-sessions");
		expect(supervisor.createOrReuseWorker).toHaveBeenCalledWith(
			"sender",
			expect.objectContaining({ type: "create", sessionPath: "/tmp/target.jsonl", continueRecent: false }),
		);
		expect(target.client?.requestWorker).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "worker_deliver_message",
				targetActiveSessionId: "target-active",
				message: "wake up",
			}),
			24 * 60 * 60 * 1000,
		);
		expect(response).toMatchObject({ success: true, id: "message-1", command: "send_message" });
	});

	it("delivers a same-worker name selector through its canonical active session id", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const sourceSummary = makeSummary("source-active", now, { sessionId: "source-session" });
		const targetSummary = makeSummary("target-active", now, {
			sessionId: "target-session",
			sessionName: "Saved target",
		});
		const worker = makeWorker("shared", [sourceSummary, targetSummary]);
		worker.client!.requestWorker.mockResolvedValue({
			type: "response",
			command: "worker_deliver_message",
			success: true,
			data: { deliveryStatus: "delivered" },
		});
		supervisor.workers.set("shared", worker);
		seedSupervisorRoster(supervisor, worker);
		const client = { id: "sender", attachedActiveSessionIds: new Set<string>() };

		const response = await supervisor.handleCommand(client, {
			id: "message-same-worker",
			type: "send_message",
			targetActiveSessionId: "Saved target",
			fromActiveSessionId: "source-active",
			message: "continue",
		});

		expect(worker.client?.requestWorker).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "worker_deliver_message",
				targetActiveSessionId: "target-active",
				message: "continue",
			}),
			24 * 60 * 60 * 1000,
		);
		expect(worker.client?.request).not.toHaveBeenCalled();
		expect(response).toMatchObject({
			success: true,
			id: "message-same-worker",
			command: "send_message",
			data: { deliveryStatus: "delivered" },
		});
	});

	it("fails an unknown agent-message selector without forwarding it back to the worker", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const source = makeWorker("source", [makeSummary("source-active", now)]);
		supervisor.workers.set("source", source);
		seedSupervisorRoster(supervisor, source);
		supervisor.catalog.resolve = vi.fn(async () => {
			throw new Error("Unknown saved session: missing-target");
		});
		const client = { id: "sender", attachedActiveSessionIds: new Set<string>() };

		await expect(
			supervisor.handleCommand(client, {
				id: "message-missing",
				type: "send_message",
				targetActiveSessionId: "missing-target",
				fromActiveSessionId: "source-active",
				message: "continue",
			}),
		).rejects.toThrow("Unknown active session: missing-target");
		expect(source.client?.requestWorker).not.toHaveBeenCalled();
		expect(source.client?.request).toHaveBeenCalledOnce();
		expect(source.client?.request).toHaveBeenCalledWith({ type: "list" }, 5000);
	});

	it("propagates an ambiguous saved-session selector during a2a wake", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const source = makeWorker("source", [makeSummary("source-active", now)]);
		supervisor.workers.set("source", source);
		supervisor.catalog.resolve = vi.fn(async () => {
			throw new Error('Ambiguous session selector "target"');
		});
		supervisor.createOrReuseWorker = vi.fn();
		const client = { id: "sender", attachedActiveSessionIds: new Set<string>() };

		await expect(
			supervisor.handleCommand(client, {
				id: "message-ambiguous",
				type: "send_message",
				targetActiveSessionId: "target",
				fromActiveSessionId: "source-active",
				message: "wake up",
			}),
		).rejects.toThrow('Ambiguous session selector "target"');
		expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
	});
});

describe("daemon supervisor empty-session eviction on detach", () => {
	function makeDetachClient(id: string, attached: string[]) {
		return { id, attachedActiveSessionIds: new Set(attached), socket: { destroyed: true } };
	}

	async function settle(): Promise<void> {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}

	it("evicts only abandoned empty unnamed sessions, and only on the last detach", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const empty = makeWorker("empty", [makeSummary("empty-root", now, { messageCount: 0 })]);
		const heartbeat = makeWorker("heartbeat", [
			makeSummary("heartbeat-root", now, { messageCount: 0, hasRegisteredHeartbeat: true }),
		]);
		const exempt = [
			makeWorker("named", [makeSummary("named-root", now, { messageCount: 0, sessionName: "keep me" })]),
			makeWorker("busy", [makeSummary("busy-root", now, { messageCount: 0, isSessionActive: true })]),
			makeWorker("one-message", [makeSummary("one-message-root", now)]),
			makeWorker("cron", [makeSummary("cron-root", now, { messageCount: 0, hasRegisteredCronJob: true })]),
			makeWorker("owned", [makeSummary("owned-root", now, { messageCount: 0 })]),
			makeWorker("blind-heartbeat", [
				makeSummary("blind-root", now, { messageCount: 0, hasRegisteredHeartbeat: true }),
			]),
		];
		exempt[4]!.descriptor.ownerClientId = "owner";
		const blindDir = mkdtempSync(join(tmpdir(), "prime-custom-session-dir-"));
		tempDirs.push(blindDir);
		exempt[5]!.descriptor.sessionFile = join(blindDir, "blind-root.jsonl");
		for (const worker of [empty, heartbeat, ...exempt]) {
			supervisor.workers.set(worker.descriptor.workerId, worker);
		}
		seedSupervisorRoster(supervisor, empty, heartbeat, ...exempt);
		const first = makeDetachClient("first", ["empty-root"]);
		const viewer = makeDetachClient("viewer", [
			"empty-root",
			"named-root",
			"busy-root",
			"one-message-root",
			"heartbeat-root",
			"cron-root",
			"owned-root",
			"blind-root",
		]);
		supervisor.clients.add(first);
		supervisor.clients.add(viewer);

		await supervisor.handleCommand(first, { id: "detach-1", type: "detach", activeSessionId: "empty-root" });
		await settle();
		expect(supervisor.stopWorker).not.toHaveBeenCalled();

		await supervisor.handleCommand(viewer, { id: "detach-all", type: "detach" });
		await vi.waitFor(() => expect(supervisor.stopWorker).toHaveBeenCalledWith(empty, true));
		await vi.waitFor(() => expect(supervisor.stopWorker).toHaveBeenCalledWith(heartbeat, true));
		await settle();
		expect(supervisor.stopWorker).toHaveBeenCalledTimes(2);
		expect([...supervisor.workers.keys()].sort()).toEqual([
			"blind-heartbeat",
			"busy",
			"cron",
			"named",
			"one-message",
			"owned",
		]);
		expect(supervisor.log).toHaveBeenCalledWith(expect.stringContaining("Evicted empty session worker empty"));
	});

	it("evicts an empty draft when the worker reports its last direct viewer gone", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const liveSummaries = [makeSummary("draft-root", now, { messageCount: 0, directAttachedClients: 1 })];
		const worker = makeWorker("draft", liveSummaries);
		supervisor.workers.set("draft", worker);
		seedSupervisorRoster(supervisor, worker);

		// Clean detach and socket drop both surface as the same worker roster truth.
		const detached = makeSummary("draft-root", now, { messageCount: 0 });
		liveSummaries[0] = detached;
		worker.summaries.set("draft-root", detached);
		supervisor.writeRosterEntry(workerRosterEntryFromSummary(detached), worker);

		await vi.waitFor(() => expect(supervisor.stopWorker).toHaveBeenCalledWith(worker, true));
		expect(supervisor.log).toHaveBeenCalledWith(expect.stringContaining("Evicted empty session worker draft"));
	});

	it("evicts a mixed-client empty draft only when the last of both client kinds is gone", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const liveSummaries = [makeSummary("mixed-root", now, { messageCount: 0, directAttachedClients: 1 })];
		const worker = makeWorker("mixed", liveSummaries);
		supervisor.workers.set("mixed", worker);
		seedSupervisorRoster(supervisor, worker);
		const routed = makeDetachClient("routed", ["mixed-root"]);
		supervisor.clients.add(routed);

		await supervisor.handleCommand(routed, { id: "detach-1", type: "detach", activeSessionId: "mixed-root" });
		await settle();
		expect(supervisor.stopWorker).not.toHaveBeenCalled();

		const detached = makeSummary("mixed-root", now, { messageCount: 0 });
		liveSummaries[0] = detached;
		worker.summaries.set("mixed-root", detached);
		supervisor.writeRosterEntry(workerRosterEntryFromSummary(detached), worker);

		await vi.waitFor(() => expect(supervisor.stopWorker).toHaveBeenCalledWith(worker, true));
	});

	it("does not stop a worker that was replaced while its summary refresh was in flight", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const worker = makeWorker("swap", [makeSummary("swap-root", now, { messageCount: 0 })]);
		let releaseList!: () => void;
		worker.client!.request.mockImplementation(
			() =>
				new Promise((resolve) => {
					releaseList = () => resolve(success(undefined, "list", { sessions: [...worker.summaries.values()] }));
				}),
		);
		supervisor.workers.set("swap", worker);
		seedSupervisorRoster(supervisor, worker);
		const client = makeDetachClient("viewer", ["swap-root"]);
		supervisor.clients.add(client);

		await supervisor.handleCommand(client, { id: "detach", type: "detach", activeSessionId: "swap-root" });
		await vi.waitFor(() => expect(worker.client!.request).toHaveBeenCalled());
		const successor = makeWorker("swap", [makeSummary("swap-root", now, { messageCount: 0 })]);
		supervisor.workers.set("swap", successor);
		releaseList();
		await settle();

		expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(supervisor.workers.get("swap")).toBe(successor);
	});

	it("does not evict when a mutation admitted during the refresh registers a cron schedule", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const worker = makeWorker("gap", [makeSummary("gap-root", now, { messageCount: 0 })]);
		let releaseList!: () => void;
		worker.client!.request.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					releaseList = () =>
						resolve(
							success(undefined, "list", { sessions: [makeSummary("gap-root", now, { messageCount: 0 })] }),
						);
				}),
		);
		supervisor.workers.set("gap", worker);
		seedSupervisorRoster(supervisor, worker);
		const client = makeDetachClient("viewer", ["gap-root"]);
		supervisor.clients.add(client);

		await supervisor.handleCommand(client, { id: "detach", type: "detach", activeSessionId: "gap-root" });
		await vi.waitFor(() => expect(worker.client!.request).toHaveBeenCalled());
		// A cron_add admitted mid-refresh registers a schedule before the eviction decision.
		supervisor.mutationDrain.begin();
		worker.client!.request.mockImplementation(async () =>
			success(undefined, "list", {
				sessions: [makeSummary("gap-root", now, { messageCount: 0, hasRegisteredCronJob: true })],
			}),
		);
		releaseList();
		await settle();
		supervisor.mutationDrain.end();
		await settle();

		expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(supervisor.workers.get("gap")).toBe(worker);
	});

	it("evicts every empty draft when one client detaches from several at once", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		const draftA = makeWorker("draft-a", [makeSummary("draft-a-root", now, { messageCount: 0 })]);
		const draftB = makeWorker("draft-b", [makeSummary("draft-b-root", now, { messageCount: 0 })]);
		supervisor.workers.set("draft-a", draftA);
		supervisor.workers.set("draft-b", draftB);
		seedSupervisorRoster(supervisor, draftA, draftB);
		const client = makeDetachClient("viewer", ["draft-a-root", "draft-b-root"]);
		supervisor.clients.add(client);

		await supervisor.handleCommand(client, { id: "detach-all", type: "detach" });

		await vi.waitFor(() => expect(supervisor.stopWorker).toHaveBeenCalledTimes(2));
		expect(supervisor.workers.size).toBe(0);
	});

	it("makes a starting sweep wait for the detach fence instead of overwriting it", async () => {
		const now = Date.parse("2026-08-01T12:00:00.000Z");
		const supervisor = makeSupervisor();
		// Recent activity keeps the worker out of the sweep's own idle candidates.
		const emptySessions = () => [
			makeSummary("gap-root", now, { messageCount: 0, lastActivityAt: new Date(now).toISOString() }),
		];
		const worker = makeWorker("gap", emptySessions());
		let releaseSweepList!: () => void;
		let releaseHookList!: () => void;
		worker
			.client!.request.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						releaseSweepList = () => resolve(success(undefined, "list", { sessions: emptySessions() }));
					}),
			)
			.mockImplementationOnce(async () => success(undefined, "list", { sessions: emptySessions() }))
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						releaseHookList = () => resolve(success(undefined, "list", { sessions: emptySessions() }));
					}),
			);
		supervisor.workers.set("gap", worker);
		seedSupervisorRoster(supervisor, worker);
		const client = makeDetachClient("viewer", ["gap-root"]);
		supervisor.clients.add(client);

		const sweep = supervisor.runIdleEvictionSweep(now);
		await vi.waitFor(() => expect(worker.client!.request).toHaveBeenCalledTimes(1));
		await supervisor.handleCommand(client, { id: "detach", type: "detach", activeSessionId: "gap-root" });
		await vi.waitFor(() => expect(worker.client!.request).toHaveBeenCalledTimes(3));
		releaseSweepList();
		await settle();

		// The hook is still mid-decision, so its fence must still be in the slot.
		expect(supervisor.idleEvictionFence).toBeDefined();
		releaseHookList();
		await sweep;
		expect(supervisor.stopWorker).toHaveBeenCalledTimes(1);
		expect(supervisor.stopWorker).toHaveBeenCalledWith(worker, true);
	});
});

describe("daemon supervisor scheduled-session wake", () => {
	const now = Date.parse("2026-08-01T12:00:00.000Z");

	function makeSavedInfo(path: string, id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
		return {
			path,
			id,
			cwd: "/tmp/project",
			rlmDepth: 0,
			created: new Date(now - 12 * 60 * 60_000),
			modified: new Date(now - 12 * 60 * 60_000),
			messageCount: 1,
			...overrides,
		} as SessionInfo;
	}

	function makeScheduledSessionFile(
		fileBase: string,
		sessionId = fileBase,
	): { sessionFile: string; store: AgentCronJobStore } {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-wake-"));
		tempDirs.push(directory);
		const sessionDir = join(directory, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		const sessionFile = join(sessionDir, `${fileBase}.jsonl`);
		writeFileSync(sessionFile, "");
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(sessionId, getSessionArtifactPathForFile(sessionFile, sessionId));
		return { sessionFile, store };
	}

	async function armHeartbeat(
		store: AgentCronJobStore,
		sessionId: string,
		sessionFile: string,
		at: number,
	): Promise<AgentCronJob> {
		return await store.createHeartbeat({
			activeSessionId: "stale-active",
			sessionId,
			sessionFile,
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "tick",
			now: new Date(at),
		});
	}

	it("wakes the non-resident root through the existing create path when a descendant heartbeat is due", async () => {
		const supervisor = makeSupervisor();
		const root = makeScheduledSessionFile("wake-root");
		const child = makeScheduledSessionFile("wake-child");
		await armHeartbeat(child.store, "wake-child", child.sessionFile, now - 10 * 60_000);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [
				makeSavedInfo(root.sessionFile, "wake-root"),
				makeSavedInfo(child.sessionFile, "wake-child", { parentSessionPath: root.sessionFile, rlmDepth: 1 }),
			]),
			liveEdges: vi.fn(async () => []),
		};
		const woken = makeWorker("woken", [
			makeSummary("woken-root", now, { sessionId: "wake-root", sessionFile: root.sessionFile }),
		]);
		woken.descriptor.sessionFile = root.sessionFile;
		supervisor.createOrReuseWorker = vi.fn(async () => {
			supervisor.workers.set("woken", woken);
			return woken;
		});

		await supervisor.wakeDueScheduledSessions(now);

		expect(supervisor.createOrReuseWorker).toHaveBeenCalledTimes(1);
		expect(supervisor.createOrReuseWorker).toHaveBeenCalledWith("scheduled-wake", {
			type: "create",
			sessionPath: root.sessionFile,
		});
	});

	it.each(["stopped", "unreadable", "not stopped"] as const)(
		"#673 wakes a closed session for a due job only without a saved stop: %s",
		async (record) => {
			const supervisor = makeSupervisor();
			supervisor.createOrReuseWorker = vi.fn(async () => makeWorker("woken", []));
			const { sessionFile, store } = makeScheduledSessionFile("held-root");
			await armHeartbeat(store, "held-root", sessionFile, now - 10 * 60_000);
			const artifactDir = getSessionArtifactPathForFile(sessionFile, "held-root");
			if (record === "stopped") persistUserStop(artifactDir);
			if (record === "unreadable") writeFileSync(join(artifactDir, "user-stop"), "stop");
			supervisor.rlmSpawnLedgerInstance = {
				family: vi.fn(async () => [makeSavedInfo(sessionFile, "held-root")]),
				liveEdges: vi.fn(async () => []),
			};
			const wakes = record === "not stopped";

			await supervisor.recomputeScheduledSessionWake();
			expect(supervisor.scheduledWakeTimer !== undefined).toBe(wakes);
			await supervisor.wakeDueScheduledSessions(now);
			expect(supervisor.createOrReuseWorker).toHaveBeenCalledTimes(wakes ? 1 : 0);
			const readiness = await supervisor.sampleRestartReadiness(60);
			expect(readiness.sessions.flatMap(({ dueJobs }) => dueJobs)).toHaveLength(wakes ? 1 : 0);
			// The catalog still lists the job.
			expect(await supervisor.collectPassiveScheduledJobs()).toHaveLength(1);
		},
	);

	async function savedFamily(supervisor: SupervisorInternals, grandchild: boolean) {
		const agentDir = supervisor.defaultSessionConfig.agentDir!;
		const sessions = getSessionsDir(agentDir);
		function saved(name: string, parent?: { file: string; depth: number }) {
			const manager = SessionManager.create(agentDir, parent ? join(sessions, name) : sessions);
			if (parent) manager.newSession({ parentSession: parent.file, rlmDepth: parent.depth + 1 });
			manager.appendMessage({ role: "user", content: name, timestamp: 1 });
			manager.appendSessionState({ status: "active" });
			manager.flushNow();
			return {
				id: manager.getSessionId(),
				file: canonicalSessionPath(manager.getSessionFile()!),
				depth: parent ? parent.depth + 1 : 0,
			};
		}
		const root = saved("main");
		const parent = saved("child", root);
		const due = grandchild ? saved("grandchild", parent) : parent;
		const ledger = new RlmSpawnLedger(agentDir, sessions);
		await ledger.appendSpawn({ childId: parent.id, parent: root.file, child: parent.file, depth: 1, name: "child" });
		if (grandchild)
			await ledger.appendSpawn({
				childId: due.id,
				parent: parent.file,
				child: due.file,
				depth: 2,
				name: "grandchild",
			});
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(due.id, getSessionArtifactPathForFile(due.file, due.id));
		await armHeartbeat(store, due.id, due.file, now - 10 * 60_000);
		return { root, parent, due, store };
	}

	it.each([
		"active",
		"completed",
		"archived",
		"archived after cache",
		"unreadable",
		"missing",
		"archive write failed",
		"archived grandparent",
		"archived parent",
	] as const)("peterkc/prime-agent#911 scheduled wake checks the main transcript: %s", async (scenario) => {
		const supervisor = makeSupervisor();
		const agentDir = supervisor.defaultSessionConfig.agentDir!;
		const grandchild = scenario === "archived grandparent" || scenario === "archived parent";
		const { root, parent } = await savedFamily(supervisor, grandchild);
		const create = vi.fn(async (_clientId: string, { sessionPath }: { sessionPath: string }) => {
			// Use the same file opener as a worker create, without spawning a process.
			if (scenario === "unreadable") await SessionManager.openAsync(sessionPath);
			return makeWorker("woken", []);
		});
		supervisor.createOrReuseWorker = create;
		const archived =
			scenario === "archived" || scenario === "archived after cache" || scenario === "archived grandparent";
		const unavailable = scenario === "unreadable" || scenario === "missing";
		if (unavailable || scenario === "archived after cache") {
			expect(await supervisor.collectPassiveScheduledJobs()).toMatchObject([{ rootSessionFile: root.file }]);
		}
		if (archived || unavailable || scenario === "archived parent") {
			sessionFiles.appendSessionStateToExistingFile(
				scenario === "archived parent" ? parent.file : root.file,
				{ status: "archived" },
				agentDir,
			);
		}
		if (scenario === "completed") {
			// Old/unknown session status is not an archive. Use the wire value, not a type assertion.
			appendFileSync(
				root.file,
				`${JSON.stringify({ type: "session_state", id: "completed", timestamp: new Date(now).toISOString(), state: { status: "completed" } })}\n`,
			);
		}
		if (unavailable) {
			renameSync(root.file, `${root.file}.retained`);
			if (scenario === "unreadable") mkdirSync(root.file);
			expect(await sessionFiles.readSessionInfo(root.file)).toBeNull();
		}
		if (scenario === "archive write failed") {
			const lease = acquireSessionLease(root.file, agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" }, "create-folder");
			try {
				expect(lease).toBeDefined();
				expect(() =>
					sessionFiles.appendSessionStateToExistingFile(root.file, { status: "archived" }, agentDir),
				).toThrow("Session is open or being moved");
				expect((await sessionFiles.readSessionInfo(root.file))?.state?.status).toBe("active");
			} finally {
				lease?.release();
			}
		}
		expect(existsSync(join(getSessionArtifactPathForFile(root.file, root.id), SESSION_SCHEDULED_JOBS_FILENAME))).toBe(
			false,
		);
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });
		try {
			await supervisor.wakeDueScheduledSessions(now);
			if (archived) expect(create).not.toHaveBeenCalled();
			else
				expect(create).toHaveBeenCalledExactlyOnceWith("scheduled-wake", {
					type: "create",
					sessionPath: root.file,
				});
			if (scenario === "unreadable") {
				await expect(create.mock.results[0]?.value).rejects.toThrow();
				await supervisor.scheduledWakeRecompute;
				expect(supervisor.log).toHaveBeenCalledWith(expect.stringContaining("Scheduled wake failed"));
				const retry = vi.spyOn(supervisor, "wakeDueScheduledSessions").mockResolvedValue(undefined);
				await vi.advanceTimersByTimeAsync(59_999);
				expect(retry).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				expect(retry).toHaveBeenCalledOnce();
			}
		} finally {
			supervisor.clearScheduledWakeTimer();
			vi.useRealTimers();
		}
	});

	it.each(["archived", "stopped", "unchanged", "another job still due"] as const)(
		"peterkc/prime-agent#911 rechecks the second due root after the first open: %s",
		async (scenario) => {
			const supervisor = makeSupervisor();
			const families = [await savedFamily(supervisor, false), await savedFamily(supervisor, false)];
			if (scenario === "another job still due") {
				for (const { root } of families) {
					const store = AgentCronJobStore.forSessionArtifacts();
					store.registerSessionArtifact(root.id, getSessionArtifactPathForFile(root.file, root.id));
					await armHeartbeat(store, root.id, root.file, now - 10 * 60_000);
				}
			}
			const scheduled = await supervisor.collectPassiveScheduledJobs();
			const entered = createDeferred<string>();
			const release = createDeferred();
			const worker = makeWorker("woken", []);
			supervisor.createOrReuseWorker = vi.fn(async (_client: string, { sessionPath }: { sessionPath: string }) => {
				entered.resolve(sessionPath);
				await release.promise;
				return worker;
			});
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const wake = supervisor.wakeDueScheduledSessions(now);
			try {
				const first = await Promise.race([entered.promise, wake.then(() => undefined)]);
				expect(families.map(({ root }) => root.file)).toContain(first);
				const second = families.find(({ root }) => root.file !== first)!;
				if (scenario === "archived") {
					sessionFiles.appendSessionStateToExistingFile(
						second.root.file,
						{ status: "archived" },
						supervisor.defaultSessionConfig.agentDir!,
					);
				}
				if (scenario === "stopped" || scenario === "another job still due") {
					// Stop the last row so keeping only one row would lose the still-eligible job.
					const rows = scheduled.filter(({ rootSessionFile }) => rootSessionFile === second.root.file);
					expect(rows).toHaveLength(scenario === "stopped" ? 1 : 2);
					const stopped = rows.at(-1)?.job.sessionId === second.root.id ? second.root : second.due;
					persistUserStop(getSessionArtifactPathForFile(stopped.file, stopped.id));
				}
				release.resolve();
				await wake;
				const paths = scenario === "archived" || scenario === "stopped" ? [first] : [first, second.root.file];
				expect(supervisor.createOrReuseWorker.mock.calls).toEqual(
					paths.map((sessionPath) => ["scheduled-wake", { type: "create", sessionPath }]),
				);
			} finally {
				release.resolve();
				await wake;
				await supervisor.scheduledWakeRecompute;
				supervisor.clearScheduledWakeTimer();
				vi.useRealTimers();
			}
		},
	);

	it.each(["shutdown", "update restart", "root covered"] as const)(
		"peterkc/prime-agent#911 skips a scheduled open when conditions change during the final read: %s",
		async (scenario) => {
			const supervisor = makeSupervisor();
			const { root } = await savedFamily(supervisor, false);
			expect(await supervisor.collectPassiveScheduledJobs()).toHaveLength(1);
			supervisor.createOrReuseWorker = vi.fn();
			const readSessionInfo = sessionFiles.readSessionInfo;
			let reads = 0;
			const read = vi.spyOn(sessionFiles, "readSessionInfo").mockImplementation(async (path) => {
				const info = await readSessionInfo(path);
				// The second read is the per-root recheck, after the initial candidate filter.
				if (path === root.file && ++reads === 2) {
					if (scenario === "shutdown") supervisor.shuttingDown = true;
					else if (scenario === "update restart") supervisor.updateRestartPhase = "draining";
					else {
						const resident = makeWorker("resident", []);
						resident.descriptor.sessionFile = root.file;
						supervisor.workers.set(resident.descriptor.workerId, resident);
					}
				}
				return info;
			});
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				await supervisor.wakeDueScheduledSessions(now);
				expect(reads).toBe(2);
				expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
			} finally {
				await supervisor.scheduledWakeRecompute;
				supervisor.clearScheduledWakeTimer();
				vi.useRealTimers();
				read.mockRestore();
			}
		},
	);

	it("peterkc/prime-agent#911 reads a root once and skips reads for user-stopped rows", async () => {
		const supervisor = makeSupervisor();
		const { root, due, store } = await savedFamily(supervisor, false);
		await store.createHeartbeat({
			activeSessionId: "another",
			sessionId: due.id,
			sessionFile: due.file,
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "also due",
			now: new Date(now - 10 * 60_000),
		});
		expect(await supervisor.collectPassiveScheduledJobs()).toHaveLength(2);
		const read = vi.spyOn(sessionFiles, "readSessionInfo");
		try {
			const candidates = (
				supervisor as unknown as { scheduledWakeCandidates(): Promise<unknown[]> }
			).scheduledWakeCandidates.bind(supervisor);
			expect(await candidates()).toHaveLength(2);
			expect(read).toHaveBeenCalledExactlyOnceWith(root.file);
			read.mockClear();
			persistUserStop(getSessionArtifactPathForFile(due.file, due.id));
			expect(await candidates()).toEqual([]);
			expect(read).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
		}
	});

	it.each(["answered", "disconnected", "timed out"] as const)(
		"peterkc/prime-agent#911 archives a stopped root without cancelling an unloaded child's job (%s)",
		async (result) => {
			const supervisor = makeSupervisor();
			const { root, due, store } = await savedFamily(supervisor, false);
			const rootStore = AgentCronJobStore.forSessionArtifacts();
			rootStore.registerSessionArtifact(root.id, getSessionArtifactPathForFile(root.file, root.id));
			await armHeartbeat(rootStore, root.id, root.file, now - 10 * 60_000);
			const activeSessionId = "active-root";
			const summary = makeSummary(activeSessionId, now, { sessionId: root.id, sessionFile: root.file });
			const worker = Object.assign(makeWorker("stopped-worker", [summary]), {
				closingHeartbeatCapable: result === "timed out",
				stopFinalization: undefined as Promise<void> | undefined,
				descriptorPath: join(supervisor.descriptorDir, "stopped.json"),
				snapshotCache: new Map(),
				transcriptCaches: new Map(),
				stopRevision: 0,
			});
			Object.assign(worker.descriptor, {
				sessionFile: root.file,
				rootActiveSessionId: activeSessionId,
				rootSessionId: root.id,
			});
			supervisor.workers.set(worker.descriptor.workerId, worker);
			mkdirSync(supervisor.descriptorDir, { recursive: true });
			const answer = createDeferred();
			worker.client!.requestWorker.mockResolvedValue(success(undefined, "kill"));
			worker.client!.close.mockImplementation(() => answer.resolve());
			worker.client!.request.mockImplementation(async () => {
				if (result === "timed out") {
					await answer.promise;
					throw new Error("worker connection closed by stop");
				}
				if (result === "disconnected") {
					worker.client = undefined;
					throw new Error("worker connection lost");
				}
				return success(undefined, "kill");
			});
			Object.assign(supervisor, {
				findWorkerForClient: async () => ({ worker, summary }),
				stopWorker: (DaemonSupervisor.prototype as unknown as Pick<SupervisorInternals, "stopWorker">).stopWorker,
			});
			supervisor.createOrReuseWorker = vi.fn();
			const agentDir = supervisor.defaultSessionConfig.agentDir!;
			const archive = vi
				.spyOn(supervisor.catalog as unknown as { archive(file: string, id: string): Promise<boolean> }, "archive")
				.mockImplementation(async (file) => {
					sessionFiles.appendSessionStateToExistingFile(file, { status: "archived" }, agentDir);
					return true;
				});
			const signal = vi.spyOn(process, "kill").mockReturnValue(true);
			let present = result === "timed out";
			const exists = vi.spyOn(childProcess, "processIdExists").mockImplementation(() => present);
			const alive = vi.spyOn(childProcess, "isProcessAlive").mockImplementation(() => present);
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now });
			try {
				const stop = supervisor.handleCommand({}, { type: "kill", activeSessionId });
				if (result === "disconnected") await expect(stop).rejects.toThrow("worker connection lost");
				else if (result === "timed out") {
					const failure = expect(stop).rejects.toThrow("did not stop");
					await vi.advanceTimersByTimeAsync(3 * ROSTER_HEARTBEAT_INTERVAL_MS + 2_000);
					await failure;
					const archivesBeforeExit = archive.mock.calls.length;
					const finalization = worker.stopFinalization;
					present = false;
					await vi.advanceTimersByTimeAsync(250);
					await finalization;
					expect(finalization).toBeDefined();
					expect(archivesBeforeExit).toBe(0);
				} else await expect(stop).resolves.toMatchObject({ success: true });
				expect(archive).toHaveBeenCalledExactlyOnceWith(root.file, root.id);
				expect((await sessionFiles.readSessionInfo(root.file))?.state?.status).toBe("archived");
				expect(rootStore.list()).toMatchObject([{ status: "cancelled" }]);
				expect(await supervisor.collectPassiveScheduledJobs()).toMatchObject([
					{ rootSessionFile: root.file, job: { sessionId: due.id } },
				]);
				await supervisor.wakeDueScheduledSessions(now);
				expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
				expect(store.list()).toMatchObject([{ sessionId: due.id, status: "active" }]);
			} finally {
				await supervisor.scheduledWakeRecompute;
				supervisor.clearScheduledWakeTimer();
				vi.useRealTimers();
				alive.mockRestore();
				exists.mockRestore();
				signal.mockRestore();
				archive.mockRestore();
			}
		},
	);

	it("does not wake a crash-failed root after three recovery failures", async () => {
		const supervisor = makeSupervisor();
		supervisor.createOrReuseWorker = vi.fn();
		const { sessionFile, store } = makeScheduledSessionFile("crash-failed-root");
		await armHeartbeat(store, "crash-failed-root", sessionFile, now - 10 * 60_000);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [makeSavedInfo(sessionFile, "crash-failed-root")]),
			liveEdges: vi.fn(async () => []),
		};
		// Cache the due job before the failed worker claims coverage.
		expect(await supervisor.collectPassiveScheduledJobs()).toHaveLength(1);
		const failed = makeWorker("crash-failed", []);
		Object.assign(failed.descriptor, {
			lifecycle: "failed",
			sessionFile,
			pid: process.pid,
			processStartId: "previous-incarnation",
			consecutiveFailures: 3,
		});
		failed.client = undefined;
		supervisor.workers.set(failed.descriptor.workerId, failed);

		await supervisor.wakeDueScheduledSessions(now);

		expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
	});

	it("does not wake the passive root over a mid-tree session that has its own resident worker", async () => {
		const supervisor = makeSupervisor();
		supervisor.createOrReuseWorker = vi.fn();
		const root = makeScheduledSessionFile("covered-mid-root");
		const mid = makeScheduledSessionFile("covered-mid");
		await armHeartbeat(mid.store, "covered-mid", mid.sessionFile, now - 10 * 60_000);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [
				makeSavedInfo(root.sessionFile, "covered-mid-root"),
				makeSavedInfo(mid.sessionFile, "covered-mid", { parentSessionPath: root.sessionFile, rlmDepth: 1 }),
			]),
			liveEdges: vi.fn(async () => []),
		};
		const resident = makeWorker("mid-worker", []);
		resident.descriptor.sessionFile = mid.sessionFile;
		supervisor.workers.set("mid-worker", resident);

		await supervisor.wakeDueScheduledSessions(now);
		expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
		await supervisor.scheduledWakeRecompute;
		await supervisor.recomputeScheduledSessionWake();
		expect(supervisor.scheduledWakeTimer).toBeUndefined();
	});

	it("skips a corrupt scheduled-jobs artifact but still wakes the other passive sessions", async () => {
		const supervisor = makeSupervisor();
		const healthy = makeScheduledSessionFile("healthy-root");
		const corrupt = makeScheduledSessionFile("corrupt-root");
		await armHeartbeat(healthy.store, "healthy-root", healthy.sessionFile, now - 10 * 60_000);
		await armHeartbeat(corrupt.store, "corrupt-root", corrupt.sessionFile, now - 10 * 60_000);
		writeFileSync(
			join(getSessionArtifactPathForFile(corrupt.sessionFile, "corrupt-root"), SESSION_SCHEDULED_JOBS_FILENAME),
			"{ not json",
		);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [
				makeSavedInfo(healthy.sessionFile, "healthy-root"),
				makeSavedInfo(corrupt.sessionFile, "corrupt-root"),
			]),
			liveEdges: vi.fn(async () => []),
		};
		supervisor.createOrReuseWorker = vi.fn(async () => makeWorker("woken", []));

		await supervisor.wakeDueScheduledSessions(now);

		expect(supervisor.createOrReuseWorker).toHaveBeenCalledTimes(1);
		expect(supervisor.createOrReuseWorker).toHaveBeenCalledWith("scheduled-wake", {
			type: "create",
			sessionPath: healthy.sessionFile,
		});
	});

	it("re-arms the wake timer from the durable store and skips covered, paused, and cancelled jobs", async () => {
		const supervisor = makeSupervisor();
		supervisor.createOrReuseWorker = vi.fn();
		const { sessionFile, store } = makeScheduledSessionFile("armed-root");
		// Real-clock epochs keep nextRunAt in the future so the armed timer never fires mid-test.
		const armedAt = Date.now();
		const job = await armHeartbeat(store, "armed-root", sessionFile, armedAt);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [makeSavedInfo(sessionFile, "armed-root")]),
			liveEdges: vi.fn(async () => []),
		};

		await supervisor.recomputeScheduledSessionWake();
		expect(supervisor.scheduledWakeTimer).toBeDefined();

		// A covering worker drops the covered rows in memory: the residency event, not a scan, converges the timer.
		const resident = makeWorker("resident", []);
		resident.descriptor.sessionFile = sessionFile;
		supervisor.workers.set("resident", resident);
		supervisor.onWorkerResidencyGained(resident);
		await settleAsyncWork();
		await supervisor.scheduledWakeRecompute;
		expect(supervisor.scheduledWakeTimer).toBeUndefined();
		supervisor.workers.delete("resident");

		// The store mutations below are external writes; signal each with the invalidating broadcast.
		await store.pauseHeartbeat("stale-active");
		supervisor.broadcastHeartbeatsChanged();
		await supervisor.scheduledWakeRecompute;
		expect(supervisor.scheduledWakeTimer).toBeUndefined();
		await supervisor.wakeDueScheduledSessions(armedAt + 60 * 60_000);
		expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
		// Settle the recompute the wake pass queued before mutating the store again.
		await supervisor.scheduledWakeRecompute;

		await store.resumeHeartbeat("stale-active");
		supervisor.broadcastHeartbeatsChanged();
		await supervisor.scheduledWakeRecompute;
		expect(supervisor.scheduledWakeTimer).toBeDefined();

		await store.cancel(job.id);
		supervisor.broadcastHeartbeatsChanged();
		await supervisor.scheduledWakeRecompute;
		expect(supervisor.scheduledWakeTimer).toBeUndefined();
	});

	it("does not arm the wake timer while an update restart is being prepared", async () => {
		const supervisor = makeSupervisor();
		supervisor.createOrReuseWorker = vi.fn();
		const { sessionFile, store } = makeScheduledSessionFile("restart-root");
		await armHeartbeat(store, "restart-root", sessionFile, now - 10 * 60_000);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [makeSavedInfo(sessionFile, "restart-root")]),
			liveEdges: vi.fn(async () => []),
		};
		supervisor.updateRestartPhase = "prepared";

		await supervisor.recomputeScheduledSessionWake();
		expect(supervisor.scheduledWakeTimer).toBeUndefined();
		await supervisor.wakeDueScheduledSessions(now);
		expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
		expect(supervisor.scheduledWakeTimer).toBeUndefined();

		supervisor.updateRestartPhase = undefined;
		// A throwing launch keeps the re-armed overdue job on the 60s retry backoff.
		supervisor.createOrReuseWorker = vi.fn(async () => {
			throw new Error("no launch in this test");
		});
		await supervisor.recomputeScheduledSessionWake();
		expect(supervisor.scheduledWakeTimer).toBeDefined();
	});

	it("cancels a client-owned worker's scheduled jobs, descendants included, when its registration dies", async () => {
		const supervisor = makeSupervisor();
		const root = makeScheduledSessionFile("owned-root");
		// The child's persisted id differs from its filename; the artifact keys on the id.
		const child = makeScheduledSessionFile("owned-child", "owned-child-real");
		await armHeartbeat(root.store, "owned-root", root.sessionFile, now);
		await armHeartbeat(child.store, "owned-child-real", child.sessionFile, now);
		const owned = makeWorker("owned", []);
		owned.descriptor.ownerClientId = "owner";
		owned.descriptor.rootSessionId = "owned-root";
		owned.descriptor.sessionFile = root.sessionFile;
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [
				makeSavedInfo(root.sessionFile, "owned-root"),
				makeSavedInfo(child.sessionFile, "owned-child-real", {
					parentSessionPath: root.sessionFile,
					rlmDepth: 1,
				}),
			]),
			liveEdges: vi.fn(async () => []),
		};

		// A different worker covering ANY tree member keeps its schedules; only a fully uncovered tree is cancelled.
		const covering = makeWorker("covering", []);
		covering.descriptor.sessionFile = child.sessionFile;
		supervisor.workers.set("covering", covering);
		expect(await supervisor.cancelEphemeralWorkerScheduledJobs(owned)).toBe(true);
		expect(root.store.list().map((job) => job.status)).toEqual(["active"]);
		covering.descriptor.sessionFile = root.sessionFile;
		expect(await supervisor.cancelEphemeralWorkerScheduledJobs(owned)).toBe(true);
		expect(root.store.list().map((job) => job.status)).toEqual(["active"]);
		supervisor.workers.delete("covering");

		expect(await supervisor.cancelEphemeralWorkerScheduledJobs(owned)).toBe(true);

		expect(root.store.list().map((job) => job.status)).toEqual(["cancelled"]);
		expect(child.store.list().map((job) => job.status)).toEqual(["cancelled"]);
	});

	it("archives when a stronger stop joins during client-owned schedule cleanup", async () => {
		const supervisor = makeSupervisor();
		const stopWorker = (
			DaemonSupervisor.prototype as unknown as {
				stopWorker(worker: WorkerFixture, remove: boolean, force?: boolean, archive?: boolean): Promise<void>;
			}
		).stopWorker.bind(supervisor);
		const { sessionFile } = makeScheduledSessionFile("archived-root");
		mkdirSync(supervisor.descriptorDir, { recursive: true });
		const owned = makeWorker("owned", []);
		Object.assign(owned.descriptor, {
			ownerClientId: "owner",
			rootSessionId: "archived-root",
			sessionFile,
			pid: process.pid,
			processStartId: "previous-incarnation",
			recoveryJournalPath: join(supervisor.descriptorDir, "owned.recovery.jsonl"),
		});
		owned.descriptorPath = join(supervisor.descriptorDir, "owned.json");
		owned.transcriptCaches = new Map();
		owned.snapshotCache = new Map();
		supervisor.workers.set(owned.descriptor.workerId, owned);
		const cancelling = createDeferred();
		const release = createDeferred();
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => {
				cancelling.resolve();
				await release.promise;
				return [];
			}),
			liveEdges: vi.fn(async () => []),
		};
		const archive = vi
			.spyOn(supervisor.catalog as unknown as { archive(file: string, id: string): Promise<void> }, "archive")
			.mockImplementation(async () => {
				expect(JSON.parse(readFileSync(owned.descriptorPath!, "utf8"))).toMatchObject({ archiveOnStop: true });
			});
		const stop = stopWorker(owned, true);
		try {
			await Promise.race([cancelling.promise, stop]);
			const joined = stopWorker(owned, true, false, true);
			release.resolve();
			await joined;
			expect(archive).toHaveBeenCalledExactlyOnceWith(sessionFile, "archived-root");
			expect(existsSync(owned.descriptorPath)).toBe(false);
		} finally {
			release.resolve();
			await stop;
			archive.mockRestore();
		}
	});

	it("keeps schedules that were promoted public while the ephemeral cancel was in flight", async () => {
		const supervisor = makeSupervisor();
		const { sessionFile, store } = makeScheduledSessionFile("promoted-root");
		await armHeartbeat(store, "promoted-root", sessionFile, now);
		let releaseFamily = () => {};
		const familyGate = new Promise<void>((resolve) => {
			releaseFamily = resolve;
		});
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => {
				await familyGate;
				return [makeSavedInfo(sessionFile, "promoted-root")];
			}),
			liveEdges: vi.fn(async () => []),
		};
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-promote-"));
		tempDirs.push(directory);
		const owned = makeWorker("owned", []);
		owned.descriptor.ownerClientId = "owner";
		owned.descriptor.rootSessionId = "promoted-root";
		owned.descriptor.sessionFile = sessionFile;
		owned.descriptorPath = join(directory, "owned.json");

		const cancel = supervisor.cancelEphemeralWorkerScheduledJobs(owned);
		await supervisor.promoteOwnedWorker({ id: "owner", attachedActiveSessionIds: new Set<string>() }, owned);
		releaseFamily();

		expect(await cancel).toBe(true);
		expect(owned.descriptor.ownerClientId).toBeUndefined();
		expect(store.list().map((job) => job.status)).toEqual(["active"]);
	});

	it("never parks or retries the cancel once the tree was promoted during a failing family read", async () => {
		const supervisor = makeSupervisor();
		supervisor.createOrReuseWorker = vi.fn();
		const { sessionFile, store } = makeScheduledSessionFile("promoted-parked-root");
		await armHeartbeat(store, "promoted-parked-root", sessionFile, now - 10 * 60_000);
		let failFamily: (error: Error) => void = () => {};
		const familyGate = new Promise<never>((_, reject) => {
			failFamily = reject;
		});
		let familyReads = 0;
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => {
				familyReads += 1;
				if (familyReads === 1) await familyGate;
				return [makeSavedInfo(sessionFile, "promoted-parked-root")];
			}),
			liveEdges: vi.fn(async () => []),
		};
		mkdirSync(supervisor.descriptorDir, { recursive: true });
		const owned = makeWorker("owned", []);
		owned.descriptor.ownerClientId = "owner";
		owned.descriptor.rootSessionId = "promoted-parked-root";
		owned.descriptor.sessionFile = sessionFile;
		owned.descriptor.version = 2;
		owned.descriptor.supervisorSocketPath = supervisor.socketPath;
		owned.descriptor.socketPath = "owned.sock";
		owned.descriptor.authenticationToken = "token";
		owned.descriptor.recoveryJournalPath = join(supervisor.descriptorDir, "owned.recovery.jsonl");
		owned.descriptor.createdAt = new Date(now).toISOString();
		owned.descriptor.updatedAt = new Date(now).toISOString();
		owned.descriptor.consecutiveFailures = 0;
		owned.descriptor.stopRequestedAt = new Date(now).toISOString();
		owned.descriptorPath = join(supervisor.descriptorDir, "owned.json");

		const cancel = supervisor.cancelEphemeralWorkerScheduledJobs(owned);
		await supervisor.promoteOwnedWorker({ id: "owner", attachedActiveSessionIds: new Set<string>() }, owned);
		failFamily(new Error("ledger read failed"));

		const settled = await cancel;
		await supervisor.recomputeScheduledSessionWake();
		expect(store.list().map((job) => job.status)).toEqual(["active"]);
		expect(settled).toBe(true);
	});

	it("keeps a tree wake-ineligible after a failed ephemeral cancel until an enumeration retry lands", async () => {
		const supervisor = makeSupervisor();
		supervisor.createOrReuseWorker = vi.fn();
		const { sessionFile, store } = makeScheduledSessionFile("failed-cancel-root");
		await armHeartbeat(store, "failed-cancel-root", sessionFile, now - 10 * 60_000);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [makeSavedInfo(sessionFile, "failed-cancel-root")]),
			liveEdges: vi.fn(async () => []),
		};
		mkdirSync(supervisor.descriptorDir, { recursive: true });
		const owned = makeWorker("owned", []);
		owned.descriptor.ownerClientId = "owner";
		owned.descriptor.rootSessionId = "failed-cancel-root";
		owned.descriptor.sessionFile = sessionFile;
		owned.descriptor.version = 2;
		owned.descriptor.supervisorSocketPath = supervisor.socketPath;
		owned.descriptor.socketPath = "owned.sock";
		owned.descriptor.authenticationToken = "token";
		owned.descriptor.recoveryJournalPath = join(supervisor.descriptorDir, "owned.recovery.jsonl");
		owned.descriptor.createdAt = new Date(now).toISOString();
		owned.descriptor.updatedAt = new Date(now).toISOString();
		owned.descriptor.consecutiveFailures = 0;
		owned.descriptor.stopRequestedAt = new Date(now).toISOString();
		owned.descriptorPath = join(supervisor.descriptorDir, "owned.json");
		supervisor.persistWorker(owned);
		const treeCancel = vi
			.spyOn(
				supervisor as unknown as { cancelScheduledJobsForSessionTree: (id: string, file: string) => Promise<void> },
				"cancelScheduledJobsForSessionTree",
			)
			.mockRejectedValue(new Error("corrupt scheduled-jobs.json"));

		await supervisor.cancelEphemeralWorkerScheduledJobs(owned);
		expect(store.list().map((job) => job.status)).toEqual(["active"]);

		await supervisor.recomputeScheduledSessionWake();
		expect(supervisor.scheduledWakeTimer).toBeUndefined();
		await supervisor.wakeDueScheduledSessions(now);
		expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
		expect(store.list().map((job) => job.status)).toEqual(["active"]);

		// The next enumeration retries the cancel; once it lands the jobs are gone for good.
		treeCancel.mockRestore();
		await supervisor.recomputeScheduledSessionWake();
		expect(store.list().map((job) => job.status)).toEqual(["cancelled"]);
		expect(existsSync(owned.descriptorPath)).toBe(false);
		expect(supervisor.scheduledWakeTimer).toBeUndefined();
	});

	it("stops cancelling when a promotion lands mid-loop between per-session cancels", async () => {
		const supervisor = makeSupervisor();
		const root = makeScheduledSessionFile("promoted-mid-root");
		const child = makeScheduledSessionFile("promoted-mid-child");
		await armHeartbeat(root.store, "promoted-mid-root", root.sessionFile, now);
		await armHeartbeat(child.store, "promoted-mid-child", child.sessionFile, now);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [
				makeSavedInfo(root.sessionFile, "promoted-mid-root"),
				makeSavedInfo(child.sessionFile, "promoted-mid-child", {
					parentSessionPath: root.sessionFile,
					rlmDepth: 1,
				}),
			]),
			liveEdges: vi.fn(async () => []),
		};
		const originalCancel = AgentCronJobStore.prototype.cancelJobsForSession;
		const cancel = vi.spyOn(AgentCronJobStore.prototype, "cancelJobsForSession");
		cancel.mockImplementationOnce(async function (this: AgentCronJobStore, input, cancelNow) {
			const cancelled = await originalCancel.call(this, input, cancelNow);
			const resident = makeWorker("mid-loop-worker", []);
			resident.descriptor.sessionFile = child.sessionFile;
			supervisor.workers.set("mid-loop-worker", resident);
			return cancelled;
		});

		await supervisor.cancelScheduledJobsForSessionTree("promoted-mid-root", root.sessionFile);

		expect(cancel).toHaveBeenCalledTimes(1);
		expect(root.store.list().map((job) => job.status)).toEqual(["cancelled"]);
		expect(child.store.list().map((job) => job.status)).toEqual(["active"]);
		cancel.mockRestore();
	});

	it("keeps schedules when a worker covers the tree while the cancel waits for the artifact lock", async () => {
		const supervisor = makeSupervisor();
		const root = makeScheduledSessionFile("locked-root");
		await armHeartbeat(root.store, "locked-root", root.sessionFile, now);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [makeSavedInfo(root.sessionFile, "locked-root")]),
			liveEdges: vi.fn(async () => []),
		};
		const jobsPath = join(
			getSessionArtifactPathForFile(root.sessionFile, "locked-root"),
			SESSION_SCHEDULED_JOBS_FILENAME,
		);
		const release = await lock(jobsPath, { realpath: false, lockfilePath: `${jobsPath}.lock`, stale: 30_000 });

		const cancel = supervisor.cancelScheduledJobsForSessionTree("locked-root", root.sessionFile);
		await settleAsyncWork();
		const resident = makeWorker("late-worker", []);
		resident.descriptor.sessionFile = root.sessionFile;
		supervisor.workers.set("late-worker", resident);
		await release();
		await cancel;

		expect(root.store.list().map((job) => job.status)).toEqual(["active"]);
	});

	it("keeps the tombstoned descriptor after a failed ephemeral cancel so the next boot finishes it", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-durable-cancel-"));
		tempDirs.push(directory);
		writeFileSync(join(directory, "settings.json"), JSON.stringify({ idleEvictionMinutes: 90 }));
		const workersDir = join(directory, "workers");
		mkdirSync(workersDir, { recursive: true });
		const socketPath = join(directory, "daemon.sock");
		const { sessionFile, store } = makeScheduledSessionFile("durable-cancel-root");
		await armHeartbeat(store, "durable-cancel-root", sessionFile, now - 10 * 60_000);
		const bootSupervisor = (): SupervisorInternals => {
			const supervisor = new DaemonSupervisor(socketPath, {
				defaultSessionConfig: { agentDir: directory, cwd: directory },
				descriptorDir: workersDir,
			}) as unknown as SupervisorInternals;
			supervisor.log = vi.fn();
			supervisor.rlmSpawnLedgerInstance = {
				family: vi.fn(async () => [makeSavedInfo(sessionFile, "durable-cancel-root")]),
				liveEdges: vi.fn(async () => []),
			};
			return supervisor;
		};
		const descriptorPath = join(workersDir, "owned-worker.json");
		const owned: WorkerFixture = {
			descriptor: {
				workerId: "owned-worker",
				lifecycle: "ready",
				version: 2,
				supervisorSocketPath: socketPath,
				socketPath: join(directory, "worker.sock"),
				authenticationToken: "token",
				recoveryJournalPath: join(workersDir, "owned-worker.recovery.jsonl"),
				rootActiveSessionId: "owned-active",
				rootSessionId: "durable-cancel-root",
				sessionFile,
				pid: 2_000_000_000,
				ownerClientId: "owner",
				createdAt: new Date(now).toISOString(),
				updatedAt: new Date(now).toISOString(),
				consecutiveFailures: 0,
				createCommand: { type: "create" },
			},
			descriptorPath,
			summaries: new Map(),
			transcriptCaches: new Map(),
			snapshotCache: new Map(),
			intentionalStop: false,
			stopRevision: 0,
		};
		const stopping = bootSupervisor();
		stopping.workers.set("owned-worker", owned);
		vi.spyOn(stopping, "cancelScheduledJobsForSessionTree").mockRejectedValue(new Error("store busy"));

		await stopping.stopWorkerUntracked(owned, true, true);
		await stopping.scheduledWakeRecompute;

		// The stop tombstone survives the failed cancel as the durable intent.
		expect(existsSync(descriptorPath)).toBe(true);
		expect(store.list().map((job) => job.status)).toEqual(["active"]);

		const rebooted = bootSupervisor();
		rebooted.assertRecoveryAllowed = vi.fn(async () => {});
		rebooted.loadWorkerDescriptors();
		expect(rebooted.workers.size).toBe(1);
		await rebooted.adoptOrRecoverWorker([...rebooted.workers.values()][0]!);

		expect(store.list().map((job) => job.status)).toEqual(["cancelled"]);
		expect(existsSync(descriptorPath)).toBe(false);
		await rebooted.recomputeScheduledSessionWake();
		expect(rebooted.scheduledWakeTimer).toBeUndefined();
	});

	it("pauses a passivated heartbeat against its durable store without waking it", async () => {
		const supervisor = makeSupervisor();
		supervisor.createOrReuseWorker = vi.fn();
		const { sessionFile, store } = makeScheduledSessionFile("managed-root");
		const job = await armHeartbeat(store, "managed-root", sessionFile, now - 10 * 60_000);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [makeSavedInfo(sessionFile, "managed-root")]),
			liveEdges: vi.fn(async () => []),
		};

		const response = await supervisor.handleCommand(
			{ id: "manager", attachedActiveSessionIds: new Set<string>() },
			{ id: "manage-1", type: "heartbeat_manage", activeSessionId: "stale-active", jobId: job.id, action: "pause" },
		);

		expect(response).toMatchObject({ success: true, data: { heartbeat: { id: job.id, status: "paused" } } });
		expect(store.list().map((candidate) => candidate.status)).toEqual(["paused"]);
		await supervisor.scheduledWakeRecompute;
		expect(supervisor.scheduledWakeTimer).toBeUndefined();
		expect(supervisor.createOrReuseWorker).not.toHaveBeenCalled();
	});

	it("lists and cancels a passive scheduled job without a resident worker", async () => {
		const supervisor = makeSupervisor();
		const { sessionFile, store } = makeScheduledSessionFile("unscoped-root");
		const job = await armHeartbeat(store, "unscoped-root", sessionFile, now);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [makeSavedInfo(sessionFile, "unscoped-root")]),
			liveEdges: vi.fn(async () => []),
		};
		const client = { id: "manager", attachedActiveSessionIds: new Set<string>() };

		const listed = await supervisor.handleCommand(client, { id: "list-1", type: "cron_list" });
		expect(listed).toMatchObject({ success: true, data: { jobs: [{ id: job.id, status: "active" }] } });

		const cancelled = await supervisor.handleCommand(client, { id: "cancel-1", type: "cron_cancel", jobId: job.id });
		expect(cancelled).toMatchObject({ success: true, data: { job: { id: job.id, status: "cancelled" } } });
		expect(store.list().map((candidate) => candidate.status)).toEqual(["cancelled"]);

		// Terminal jobs stay reachable through an inclusive listing, exactly like resident sessions.
		const relisted = await supervisor.handleCommand(client, { id: "list-2", type: "cron_list" });
		expect(relisted).toMatchObject({ success: true, data: { jobs: [] } });
		const inclusive = await supervisor.handleCommand(client, {
			id: "list-3",
			type: "cron_list",
			includeInactive: true,
		});
		expect(inclusive).toMatchObject({ success: true, data: { jobs: [{ id: job.id, status: "cancelled" }] } });
	});

	it("drops a stale ephemeral-cancel intent once a worker covers the tree again", async () => {
		const supervisor = makeSupervisor();
		const { sessionFile, store } = makeScheduledSessionFile("reopened-root");
		await armHeartbeat(store, "reopened-root", sessionFile, now);
		supervisor.rlmSpawnLedgerInstance = {
			family: vi.fn(async () => [makeSavedInfo(sessionFile, "reopened-root")]),
			liveEdges: vi.fn(async () => []),
		};
		mkdirSync(supervisor.descriptorDir, { recursive: true });
		const stopped = makeWorker("stopped", []);
		stopped.descriptor.ownerClientId = "owner";
		stopped.descriptor.rootSessionId = "reopened-root";
		stopped.descriptor.sessionFile = sessionFile;
		stopped.descriptor.version = 2;
		stopped.descriptor.supervisorSocketPath = supervisor.socketPath;
		stopped.descriptor.socketPath = "stopped.sock";
		stopped.descriptor.authenticationToken = "token";
		stopped.descriptor.recoveryJournalPath = join(supervisor.descriptorDir, "stopped.recovery.jsonl");
		stopped.descriptor.createdAt = new Date(now).toISOString();
		stopped.descriptor.updatedAt = new Date(now).toISOString();
		stopped.descriptor.consecutiveFailures = 0;
		stopped.descriptor.stopRequestedAt = new Date(now).toISOString();
		stopped.descriptorPath = join(supervisor.descriptorDir, "stopped.json");
		supervisor.persistWorker(stopped);
		const reopened = makeWorker("reopened", []);
		reopened.descriptor.sessionFile = sessionFile;
		supervisor.workers.set("reopened", reopened);

		const response = await supervisor.handleCommand(
			{ id: "viewer", attachedActiveSessionIds: new Set<string>() },
			{ id: "hb-list", type: "heartbeats_list" },
		);

		expect(response).toMatchObject({ success: true });
		expect(store.list().map((job) => job.status)).toEqual(["active"]);
		expect(existsSync(stopped.descriptorPath)).toBe(false);
	});
});

describe("#887 restarting one idle session on request", () => {
	const now = Date.parse("2026-08-01T12:00:00.000Z");
	const client = { id: "window", attachedActiveSessionIds: new Set<string>() };

	beforeEach(() => {
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("Unexpected process signal in fixture");
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Sends the command as the socket path does: as one admitted mutation. */
	async function restart(supervisor: SupervisorInternals, activeSessionId = "root") {
		const { mutationDrain } = supervisor;
		mutationDrain.begin();
		try {
			return await supervisor.handleCommand(client, {
				type: "restart_session",
				activeSessionId,
				sessionId: `${activeSessionId}-session`,
			});
		} finally {
			mutationDrain.end();
		}
	}

	function setup(root: Partial<SessionSummary> = {}, child: Partial<SessionSummary> = {}) {
		const supervisor = makeSupervisor("off");
		const sessions = join(supervisor.descriptorDir, "..", "sessions");
		mkdirSync(sessions, { recursive: true });
		const sessionPath = join(sessions, "root.jsonl");
		const recent = { lastActivityAt: new Date().toISOString() };
		const worker = makeWorker("worker", [
			makeSummary("root", now, { sessionFile: sessionPath, unloadBlocker: null, ...recent, ...root }),
			makeSummary("child", now, { ...recent, runtimeKind: "subagent", ...child }),
		]);
		worker.descriptor.rootActiveSessionId = "root";
		const other = makeWorker("other", [makeSummary("other-root", now)]);
		other.descriptor.rootActiveSessionId = "other-root";
		supervisor.workers.set("worker", worker);
		supervisor.workers.set("other", other);
		seedSupervisorRoster(supervisor, worker, other);

		writeFileSync(sessionPath, "saved transcript fixture");
		const handoff = {
			sessionPath,
			config: { cwd: sessions, agentDir: sessions, noTools: true, apiKey: "invented-key" },
			env: { HERDR_PANE_ID: "original-pane" },
			cliApiKeyProvider: "original-provider",
		};
		worker.client!.requestWorker.mockResolvedValue({
			type: "response",
			command: "worker_restart_config",
			success: true,
			data: handoff,
		});
		Object.assign(worker, { restartConfigCapable: true });
		const replacement = makeWorker("replacement", [
			makeSummary("new-root", now, { sessionId: "root-session", sessionFile: sessionPath }),
		]);
		replacement.descriptor.rootActiveSessionId = "new-root";
		const launch = vi.fn(async (_command: DaemonCommand) => {
			supervisor.workers.set("replacement", replacement);
			seedSupervisorRoster(supervisor, replacement);
			return replacement;
		});
		Object.assign(supervisor, { launchWorker: launch });
		return { supervisor, worker, sessionPath, launch, handoff, replacement };
	}

	function holdLaunch(launch: ReturnType<typeof setup>["launch"]) {
		const started = createDeferred();
		const release = createDeferred();
		const launchReplacement = launch.getMockImplementation()!;
		launch.mockImplementationOnce(async (command) => {
			started.resolve();
			await release.promise;
			return launchReplacement(command);
		});
		return { started, release };
	}

	describe("#887 replacing one idle session process", () => {
		it("joins the same opening by ID and by file alias through slow stop and off-fence launch", async () => {
			const { supervisor, worker, sessionPath, launch, handoff, replacement } = setup();
			worker.descriptor.sessionFile = join(handoff.config.cwd, "old-root.jsonl");
			const alias = join(supervisor.descriptorDir, "..", "alias.jsonl");
			symlinkSync(sessionPath, alias);
			const stopping = createDeferred();
			const stopped = createDeferred();
			const launched = createDeferred();
			const ready = createDeferred();
			const launchReplacement = launch.getMockImplementation()!;
			launch.mockImplementationOnce(async (command) => {
				launched.resolve();
				await ready.promise;
				return launchReplacement(command);
			});
			supervisor.stopWorker.mockImplementationOnce(async () => {
				Object.assign(worker, { stopFinalization: stopped.promise });
				stopping.resolve();
				throw new WorkerStopTimeoutError("still running");
			});
			const restarting = restart(supervisor);
			const joined: Promise<unknown>[] = [];
			try {
				await Promise.race([stopping.promise, restarting]);
				expect(launch).not.toHaveBeenCalled();
				await expect(restart(supervisor)).rejects.toThrow("busy");
				joined.push(supervisor.createOrReuseWorker("peer", { type: "create", sessionPath: "root-session" }));
				supervisor.workers.delete("worker");
				stopped.resolve();
				await Promise.race([launched.promise, restarting]);
				expect(supervisor.idleEvictionFence).toBeUndefined();
				joined.push(supervisor.createOrReuseWorker("peer", { type: "create", sessionPath: alias }));
				ready.resolve();
				const result = await restarting;
				expect(result).toMatchObject({
					success: true,
					data: { activeSessionId: "new-root", sessionId: "root-session" },
				});
				expect(JSON.stringify(result)).not.toContain("invented-key");
				expect(await Promise.all(joined)).toEqual([replacement, replacement]);
				expect(supervisor.stopWorker).toHaveBeenCalledExactlyOnceWith(worker, true);
				expect(launch).toHaveBeenCalledExactlyOnceWith({
					type: "create",
					sessionPath,
					config: handoff.config,
					env: handoff.env,
					restart: { sessionId: "root-session", cliApiKeyProvider: "original-provider" },
				});
				expect(launch.mock.calls[0]?.[0]).not.toHaveProperty("launchEnv");
			} finally {
				stopped.resolve();
				ready.resolve();
				await Promise.allSettled([restarting, ...joined]);
			}
		});

		it.each(["success", "failure"] as const)(
			"#887 last-detach cleanup waits without fencing and resamples after replacement %s",
			async (outcome) => {
				const { supervisor, launch, sessionPath, worker, replacement } = setup();
				const { started, release } = holdLaunch(launch);
				const emptySummary = makeSummary("empty-root", now, { messageCount: 0 });
				const empty = makeWorker("empty", [emptySummary]);
				empty.descriptor.rootActiveSessionId = "empty-root";
				mkdirSync(supervisor.descriptorDir, { recursive: true });
				empty.descriptorPath = join(supervisor.descriptorDir, "empty.json");
				supervisor.workers.set("empty", empty);
				seedSupervisorRoster(supervisor, empty);
				const stopping = createDeferred();
				const stopped = createDeferred();
				supervisor.stopWorker.mockImplementationOnce(async () => {
					stopping.resolve();
					await stopped.promise;
					supervisor.workers.delete(worker.descriptor.workerId);
				});
				const restarting = restart(supervisor);
				const pending: Promise<unknown>[] = [restarting];
				try {
					await Promise.race([stopping.promise, restarting]);
					const cleaning = supervisor.evictEmptySessionOnLastDetach("empty-root");
					pending.push(cleaning);
					await settleAsyncWork();
					expect(empty.client!.request).toHaveBeenCalledOnce();
					stopped.resolve();
					await Promise.race([started.promise, restarting]);
					const joined = supervisor.createOrReuseWorker("peer", { type: "create", sessionPath });
					pending.push(joined);
					const result = Promise.allSettled([restarting, joined]);
					await settleAsyncWork();
					expect(supervisor.idleEvictionFence).toBeUndefined();
					expect(supervisor.stopWorker).toHaveBeenCalledExactlyOnceWith(worker, true);
					expect(empty.client!.request).toHaveBeenCalledOnce();

					if (outcome === "success") {
						// The saved work arrives after cleanup's first sample, while replacement still holds it back.
						empty.client!.request.mockResolvedValue(
							success(undefined, "list", { sessions: [{ ...emptySummary, messageCount: 1 }] }),
						);
						release.resolve();
						expect(await result).toEqual([
							{ status: "fulfilled", value: expect.objectContaining({ success: true }) },
							{ status: "fulfilled", value: replacement },
						]);
					} else {
						const error = new Error("fixture replacement failed");
						release.reject(error);
						expect(await result).toEqual([
							{ status: "rejected", reason: error },
							{ status: "rejected", reason: error },
						]);
					}
					await cleaning;
					expect(empty.client!.request).toHaveBeenCalledTimes(2);
					expect(supervisor.workers.has("empty")).toBe(outcome === "success");
					expect(supervisor.idleEvictionFence).toBeUndefined();
					expect(launch).toHaveBeenCalledOnce();
				} finally {
					stopped.resolve();
					release.resolve();
					await Promise.allSettled(pending);
				}
			},
		);

		it.each([
			["direct", false],
			["queued", true],
		] as const)(
			"#887 lets shutdown reach worker fate during a stalled replacement (%s sweep, force=%s)",
			async (entry, force) => {
				const { supervisor, launch, worker } = setup();
				const { started, release } = holdLaunch(launch);
				const reload = createDeferred();
				const restartDraining = createDeferred();
				const drained = createDeferred();
				const reachedFence = createDeferred();
				vi.spyOn(supervisor.settingsManager, "getIdleEvictionMinutes").mockReturnValue(90);
				vi.spyOn(supervisor.settingsManager, "reload").mockReturnValue(reload.promise);
				vi.spyOn(supervisor, "persistWorker").mockImplementation(() => undefined);
				const drain = vi.spyOn(supervisor.mutationDrain, "waitForDrain");
				if (entry === "queued") {
					drain.mockImplementationOnce(() => {
						restartDraining.resolve();
						return drained.promise;
					});
				}
				const commitWorkerFate = vi.fn(async () => undefined);
				Object.assign(supervisor, { commitWorkerFate, runCleanupStep: vi.fn(async () => undefined) });
				supervisor.catalog.stop = vi.fn(async () => undefined);
				const exit = new Error("test exit");
				vi.spyOn(process, "exit").mockImplementation(() => {
					throw exit;
				});

				// The sweep starts before the restart can take the fence, but its reload holds it back.
				const sweep = supervisor.runIdleEvictionSweep(now);
				supervisor.idleEvictionSweep = sweep;
				const restarting = restart(supervisor);
				let shutdown: Promise<unknown> | undefined;
				try {
					// In the queued case the restart owns the fence but hasn't reserved the replacement yet.
					await Promise.race([entry === "queued" ? restartDraining.promise : started.promise, restarting]);
					const acquire = supervisor.acquireIdleEvictionFence.bind(supervisor);
					const sweepFence = vi.spyOn(supervisor, "acquireIdleEvictionFence").mockImplementationOnce((...args) => {
						reachedFence.resolve();
						return acquire(...args);
					});
					reload.resolve();
					await Promise.race([reachedFence.promise, sweep]);
					expect(sweepFence).toHaveBeenCalledOnce();
					drained.resolve();
					await Promise.race([started.promise, restarting]);
					expect(launch).toHaveBeenCalledOnce();

					shutdown = supervisor.shutdown(0, { kind: "archive", force }).catch((error: unknown) => error);
					// Drain runnable microtasks without waiting for the launch or timing out on the old code.
					await settleAsyncWork();
					expect(commitWorkerFate).toHaveBeenCalledOnce();
					expect(drain).toHaveBeenCalledOnce();
					expect(supervisor.stopWorker).toHaveBeenCalledExactlyOnceWith(worker, true);
					await expect(shutdown).resolves.toBe(exit);
				} finally {
					reload.resolve();
					drained.resolve();
					release.resolve();
					await Promise.allSettled([sweep, restarting, shutdown]);
				}
			},
		);

		it("#887 admits unrelated mutations but not restart during launch, and keeps update draining", async () => {
			const { supervisor, launch } = setup();
			const { started, release } = holdLaunch(launch);
			const write = vi.fn();
			const prepare = vi.fn(async () => ({
				formatVersion: 1,
				createdAt: new Date(now).toISOString(),
				sessions: [],
			}));
			Object.assign(supervisor, {
				ready: Promise.resolve(),
				assertSupervisorServing: vi.fn(),
				assertServingCurrentOwnership: vi.fn(),
				assertCurrentOwnership: vi.fn(),
				commandJournal: {
					lookup: vi.fn(() => undefined),
					begin: vi.fn(() => ({ status: "new" })),
					recordResult: vi.fn(),
				},
				prepareUpdateRestartFenced: prepare,
				write,
			});
			const send = (id: string, command: DaemonCommand) =>
				supervisor.handleLine(client, JSON.stringify(createDaemonCommandEnvelope(command, id)));
			const command = { type: "restart_session", activeSessionId: "root", sessionId: "root-session" } as const;
			const restarting = send("first", command);
			const pending = [restarting];
			try {
				await Promise.race([started.promise, restarting]);
				pending.push(send("second", command), send("unrelated", { type: "detach", activeSessionId: "other-root" }));
				await settleAsyncWork();
				expect(write).toHaveBeenCalledWith(
					client,
					expect.objectContaining({ id: "second", success: false, error: expect.stringContaining("busy") }),
				);
				expect(write).toHaveBeenCalledWith(client, expect.objectContaining({ id: "unrelated", success: true }));
				const updating = send("update", { type: "prepare_update_restart" });
				pending.push(updating);
				await settleAsyncWork();
				expect(supervisor.updateRestartPhase).toBe("draining");
				expect(prepare).not.toHaveBeenCalled();
				release.resolve();
				await Promise.all([restarting, updating]);
				expect(write.mock.calls.slice(2)).toEqual([
					[client, expect.objectContaining({ id: "first", success: true })],
					[client, expect.objectContaining({ id: "update", success: true })],
				]);
			} finally {
				release.resolve();
				await Promise.allSettled(pending);
			}
		});

		it("#887 refuses while an ordinary opening is tracked, without taking the fence", async () => {
			const { supervisor, launch, sessionPath } = setup();
			const { started, release } = holdLaunch(launch);
			const drain = vi.spyOn(supervisor.mutationDrain, "waitForDrain");
			supervisor.mutationDrain.begin();
			const opening = supervisor
				.createOrReuseWorker("peer", { type: "create", sessionPath: `${sessionPath}.new.jsonl` })
				.finally(() => supervisor.mutationDrain.end());
			const pending: Promise<unknown>[] = [opening];
			try {
				await Promise.race([started.promise, opening]);
				const refused = vi.fn();
				pending.push(restart(supervisor).catch(refused));
				await settleAsyncWork();
				expect(refused).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("busy") }));
				expect(drain).not.toHaveBeenCalled();
				expect(supervisor.idleEvictionFence).toBeUndefined();
				expect(supervisor.stopWorker).not.toHaveBeenCalled();
			} finally {
				release.resolve();
				await Promise.allSettled(pending);
			}
		});

		it.each(["active ID", "file"] as const)("#887 joins the replacement during reclaim by %s", async (selector) => {
			const { supervisor, launch, sessionPath, replacement } = setup();
			const { started, release } = holdLaunch(launch);
			const reclaiming = createDeferred();
			const reclaimed = createDeferred<boolean>();
			Object.assign(supervisor, {
				reclaimStaleWorkerRegistration: vi.fn(() => {
					reclaiming.resolve();
					return reclaimed.promise;
				}),
			});
			const opening = supervisor.createOrReuseWorker("peer", {
				type: "create",
				sessionPath: selector === "active ID" ? "root-session" : sessionPath,
			});
			const pending: Promise<unknown>[] = [opening];
			try {
				await Promise.race([reclaiming.promise, opening]);
				const restarting = restart(supervisor);
				pending.push(restarting);
				await Promise.race([started.promise, restarting]);
				const foreign = supervisor.handleCommand(
					{ id: "foreign" },
					{ type: "create", sessionPath, lifecycle: "client_owned" },
				);
				pending.push(foreign);
				const result = Promise.allSettled([opening, foreign]);
				reclaimed.resolve(false);
				release.resolve();
				await restarting;
				expect(await result).toEqual([
					{ status: "fulfilled", value: replacement },
					{ status: "rejected", reason: expect.objectContaining({ code: "session_already_active" }) },
				]);
				expect(launch).toHaveBeenCalledOnce();
			} finally {
				reclaimed.resolve(false);
				release.resolve();
				await Promise.allSettled(pending);
			}
		});

		it.each(["legacy worker", "uncertain stop"])("does not launch against a %s", async (risk) => {
			const { supervisor, worker, launch } = setup();
			if (risk === "legacy worker") Object.assign(worker, { restartConfigCapable: false });
			supervisor.stopWorker.mockImplementationOnce(async () => {
				Object.assign(worker, { stopFinalization: Promise.resolve() });
				throw new WorkerStopTimeoutError("still running");
			});
			await expect(restart(supervisor)).rejects.toThrow(risk === "legacy worker" ? "older" : "still running");
			expect(launch).not.toHaveBeenCalled();
			expect(supervisor.stopWorker).toHaveBeenCalledTimes(risk === "legacy worker" ? 0 : 1);
		});
	});

	it("refuses an older root but allows a checked root with a passive child", async () => {
		const old = setup({ unloadBlocker: undefined });
		await expect(restart(old.supervisor)).rejects.toThrow("does not support");
		expect(old.supervisor.stopWorker).not.toHaveBeenCalled();
		const current = setup({}, { activeSessionId: undefined, sessionFile: "/tmp/passive-child.jsonl" });
		await expect(restart(current.supervisor)).resolves.toMatchObject({ success: true });
		expect(current.supervisor.stopWorker).toHaveBeenCalledOnce();
	});

	it("refuses a client-owned worker without stopping or replacing it", async () => {
		const { supervisor, worker, launch } = setup();
		worker.descriptor.ownerClientId = client.id;
		await expect(restart(supervisor)).rejects.toThrow("The session process is not ready to be stopped.");
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(launch).not.toHaveBeenCalled();
	});

	it("refuses a public create with private restart configuration before opening a worker", async () => {
		const supervisor = makeSupervisor("off");
		const createOrReuseWorker = vi.fn();
		const write = vi.fn();
		Object.assign(supervisor, {
			ready: Promise.resolve(),
			assertSupervisorServing: vi.fn(),
			assertServingCurrentOwnership: vi.fn(),
			assertCurrentOwnership: vi.fn(),
			commandJournal: {
				lookup: vi.fn(() => undefined),
				begin: vi.fn(() => ({ status: "new" })),
				recordResult: vi.fn(),
			},
			createOrReuseWorker,
			write,
		});
		const command = { type: "create", restart: { sessionId: "root-session" } } as const;
		const publicClient = { id: "public-window", attachedActiveSessionIds: new Set<string>() };
		await supervisor.handleLine(publicClient, JSON.stringify(createDaemonCommandEnvelope(command, "public-create")));
		expect(write).toHaveBeenCalledExactlyOnceWith(
			publicClient,
			expect.objectContaining({
				id: "public-create",
				command: "create",
				success: false,
				error: "Restart configuration is private to the background service.",
			}),
		);
		expect(createOrReuseWorker).not.toHaveBeenCalled();
	});

	it("refuses a child selector without stopping its parent", async () => {
		const { supervisor } = setup();
		await expect(restart(supervisor, "child")).rejects.toThrow("main session");
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
	});

	it.each([true, false])("refuses an unsaved root (noSession: %s)", async (noSession) => {
		const { supervisor, worker } = setup(noSession ? {} : { sessionFile: undefined });
		Object.assign(worker.descriptor.createCommand, { noSession });
		await expect(restart(supervisor)).rejects.toThrow("saved");
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
	});

	it("lets one of two admitted restarts finish without waiting for the other's slot", async () => {
		const { supervisor } = setup();
		const [first, second] = await Promise.allSettled([restart(supervisor), restart(supervisor)]);
		expect(first).toMatchObject({ status: "fulfilled", value: { success: true } });
		expect(second).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: expect.stringContaining("busy") }),
		});
		expect(supervisor.stopWorker).toHaveBeenCalledOnce();
	});

	it("releases an admitted restart when an idle sweep has taken the fence", async () => {
		const supervisor = makeSupervisor();
		const worker = makeWorker("worker", [
			makeSummary("root", now, {
				unloadBlocker: null,
				sessionFile: "/tmp/root.jsonl",
				lastActivityAt: new Date(now).toISOString(),
			}),
		]);
		worker.descriptor.rootActiveSessionId = "root";
		supervisor.workers.set("worker", worker);
		seedSupervisorRoster(supervisor, worker);
		const draining = createDeferred<void>();
		const drain = supervisor.mutationDrain as typeof supervisor.mutationDrain & {
			waitForDrain(n: number, signal: AbortSignal, message: string): Promise<void>;
		};
		const wait = drain.waitForDrain.bind(drain);
		vi.spyOn(drain, "waitForDrain").mockImplementationOnce((...args) => {
			draining.resolve();
			return wait(...args);
		});
		drain.begin();
		const sweep = supervisor.runIdleEvictionSweep(now);
		try {
			await draining.promise;
			await expect(
				supervisor.handleCommand(client, {
					type: "restart_session",
					activeSessionId: "root",
					sessionId: "root-session",
				}),
			).rejects.toThrow("busy");
		} finally {
			drain.end();
			await sweep;
		}
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
	});

	it("stops only that session's process, without archiving it, although it was just active and has jobs", async () => {
		const { supervisor, worker } = setup({ hasRegisteredCronJob: true, hasRegisteredHeartbeat: true });
		await expect(restart(supervisor)).resolves.toMatchObject({ success: true });
		expect(supervisor.stopWorker).toHaveBeenCalledExactlyOnceWith(worker, true);
		expect([...supervisor.workers.keys()]).toEqual(["other", "replacement"]);
		expect(supervisor.idleEvictionFence).toBeUndefined();
	});

	it.each([
		["a busy session", { isSessionActive: true }, {}, "working"],
		["a busy child session", {}, { isSessionActive: true }, "working"],
		["a window on the session", { directAttachedClients: 1 }, {}, "Another window"],
		["a window on a child session", {}, { directAttachedClients: 1 }, "Another window"],
		["a root that reports a reason", { unloadBlocker: "Not saved." }, {}, "Not saved."],
		["a child session that reports a reason", {}, { unloadBlocker: "Try again shortly." }, "Try again shortly."],
	])("refuses %s and stops nothing", async (_name, root, child, reason) => {
		const { supervisor } = setup(root, child);
		await expect(restart(supervisor)).rejects.toThrow(reason);
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(supervisor.idleEvictionFence).toBeUndefined();
	});

	it("refuses jobs that nothing would start again, and a process that is not ready", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-custom-session-dir-"));
		tempDirs.push(directory);
		const blind = setup({ hasRegisteredCronJob: true, sessionFile: join(directory, "root.jsonl") });
		await expect(restart(blind.supervisor)).rejects.toThrow("outside the normal session folder");
		const recovering = setup();
		recovering.worker.descriptor.lifecycle = "recovering";
		await expect(restart(recovering.supervisor)).rejects.toThrow("not ready");
		expect(blind.supervisor.stopWorker).not.toHaveBeenCalled();
		expect(recovering.supervisor.stopWorker).not.toHaveBeenCalled();
	});

	it("refuses a process that is replaced during the check", async () => {
		const { supervisor } = setup();
		const replacement = makeWorker("worker", [makeSummary("root", now)]);
		Object.assign(supervisor, {
			refreshWorkerSummaries: vi.fn(async () => {
				supervisor.workers.set("worker", replacement);
			}),
		});
		await expect(restart(supervisor)).rejects.toThrow("not ready");
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
		expect(supervisor.workers.get("worker")).toBe(replacement);
	});

	it("keeps unrelated mutations moving and last-detach cleanup queued during a slow stop with the sweep off", async () => {
		const { supervisor, worker } = setup();
		const empty = makeWorker("empty", [makeSummary("empty-root", now, { messageCount: 0 })]);
		supervisor.workers.set("empty", empty);
		seedSupervisorRoster(supervisor, empty);
		const finalizer = createDeferred<void>();
		supervisor.stopWorker.mockImplementationOnce(async () => {
			Object.assign(worker, { stopFinalization: finalizer.promise });
			throw new WorkerStopTimeoutError("still running");
		});
		const restarting = restart(supervisor);
		await settleAsyncWork();
		const viewer = {
			id: "viewer",
			attachedActiveSessionIds: new Set(["empty-root", "other-root"]),
			socket: { destroyed: true },
		};
		supervisor.clients.add(viewer);
		const write = vi.fn();
		Object.assign(supervisor, {
			ready: Promise.resolve(),
			assertSupervisorServing: vi.fn(),
			assertServingCurrentOwnership: vi.fn(),
			assertCurrentOwnership: vi.fn(),
			commandJournal: {
				lookup: vi.fn(() => undefined),
				begin: vi.fn(() => ({ status: "new" })),
				recordResult: vi.fn(),
				acknowledge: vi.fn(),
			},
			write,
		});
		try {
			expect(supervisor.stopWorker).toHaveBeenCalledWith(worker, true);
			const second = vi.fn();
			void Promise.allSettled([restart(supervisor, "other-root")]).then(second);
			await settleAsyncWork();
			expect(second).toHaveBeenCalledWith([
				{ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("busy") }) },
			]);
			await supervisor.handleCommand(viewer, { type: "detach", activeSessionId: "empty-root" });
			await settleAsyncWork();
			expect(empty.client!.request).toHaveBeenCalled();
			expect(supervisor.idleEvictionFence).toBeUndefined();
			await supervisor.handleLine(
				viewer,
				JSON.stringify(createDaemonCommandEnvelope({ type: "detach", activeSessionId: "other-root" }, "unrelated")),
			);
			expect(write).toHaveBeenCalledWith(viewer, expect.objectContaining({ id: "unrelated", success: true }));
			expect(supervisor.stopWorker).toHaveBeenCalledOnce();
		} finally {
			supervisor.workers.delete("worker");
			finalizer.resolve();
			await restarting;
		}
		await settleAsyncWork();
		expect(supervisor.stopWorker).toHaveBeenCalledWith(empty, true);
	});

	it("waits for a slow stop to finish, and reports one that does not", async () => {
		const slow = setup();
		let finish!: () => void;
		const started = new Promise<void>((resolveStarted) => {
			slow.supervisor.stopWorker = vi.fn(async (worker: WorkerFixture) => {
				Object.assign(worker, {
					stopFinalization: new Promise<void>((resolve) => {
						finish = () => {
							slow.supervisor.workers.delete("worker");
							resolve();
						};
					}),
				});
				resolveStarted();
				throw new WorkerStopTimeoutError("still running");
			});
		});
		const answered = vi.fn();
		const restarting = restart(slow.supervisor).then(answered);
		await started;
		await settleAsyncWork();
		expect(answered).not.toHaveBeenCalled();
		expect(slow.supervisor.idleEvictionFence).toBeUndefined();
		finish();
		await restarting;
		expect(answered).toHaveBeenCalledOnce();

		const stuck = setup();
		stuck.supervisor.stopWorker = vi.fn(async (worker: WorkerFixture) => {
			Object.assign(worker, { stopFinalization: Promise.resolve() });
			throw new WorkerStopTimeoutError("still running");
		});
		await expect(restart(stuck.supervisor)).rejects.toThrow("still running");
	});

	it("does not report success when the daemon starts to stop meanwhile", async () => {
		const { supervisor } = setup();
		const { mutationDrain } = supervisor as unknown as { mutationDrain: { waitForDrain(): Promise<void> } };
		const drain = vi.spyOn(mutationDrain, "waitForDrain");
		const pending = restart(supervisor);
		supervisor.shuttingDown = true;
		await expect(pending).rejects.toThrow("restarting or stopping");
		expect(drain).not.toHaveBeenCalled();
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
	});

	it.each([
		["stops", { shuttingDown: true }],
		["prepares an update", { updateRestartPhase: "draining" }],
	])("stops nothing when the daemon %s while it asks the session", async (_name, change) => {
		const { supervisor } = setup();
		Object.assign(supervisor, {
			refreshWorkerSummaries: vi.fn(async () => void Object.assign(supervisor, change)),
		});
		await expect(restart(supervisor)).rejects.toThrow("restarting or stopping");
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
	});

	it("refuses at once while a session is being moved", async () => {
		const { supervisor } = setup();
		const moved = new Promise<void>((resolveMoved) => setImmediate(resolveMoved)).then(() => {
			Object.assign(supervisor, { sessionMoveCount: 0 });
		});
		Object.assign(supervisor, { sessionMoveCount: 1, sessionMoves: moved });
		await expect(restart(supervisor)).rejects.toThrow("being moved");
		expect(supervisor.stopWorker).not.toHaveBeenCalled();
	});
});
