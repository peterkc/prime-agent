import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lock } from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDaemonUpdateRestartManifestPath } from "../src/config.js";
import { AgentCronJobStore, SESSION_SCHEDULED_JOBS_FILENAME } from "../src/core/cron-jobs.js";
import { type SessionInfo, SessionManager } from "../src/core/session-manager.js";
import type { DaemonSocketClient } from "../src/modes/daemon/active-session-state.js";
import { type DaemonCommand, type DaemonResponse, failure, success } from "../src/modes/daemon/daemon-protocol.js";
import {
	DaemonSupervisor,
	HEARTBEAT_LIST_FORWARD_TIMEOUT_MS,
	HEARTBEAT_LIST_LAUNCH_WAIT_MS,
	HEARTBEATS_CHANGED_COALESCE_MS,
	WORKER_HEARTBEAT_SNAPSHOT_MAX_AGE_MS,
} from "../src/modes/daemon/daemon-supervisor.js";
import { DaemonWorkerClient } from "../src/modes/daemon/daemon-worker-client.js";
import {
	addDueRestartJob,
	assertRestartPolicy,
	emptyRestartReadinessSession,
	parseRestartReadinessSessions,
	sessionRestartBlockers,
} from "../src/modes/daemon/restart-readiness.js";
import type { RlmSpawnLedger } from "../src/modes/daemon/rlm-ledger.js";
import { createDeferred } from "./suite/scheduling.js";

interface PassiveScheduledJobRow {
	rootSessionFile: string;
	job: { id: string; status: string; nextRunAt?: string; source?: "heartbeat" };
	info: SessionInfo;
}

interface SupervisorHarness {
	workers: Map<string, unknown>;
	stopWorker(worker: unknown, archive: boolean): Promise<void>;
	createOrReuseWorker(clientId: string, command: DaemonCommand): Promise<unknown>;
	launchWorker(command: DaemonCommand): Promise<unknown>;
	updateRestartPhase?: string;
	clients: Set<{ socket: { destroyed: boolean; write: ReturnType<typeof vi.fn> }; tracksHeartbeats?: boolean }>;
	openingWorkers: Map<string, Promise<unknown>>;
	catalogOpeningWorkers: Map<string, Promise<unknown>>;
	passiveScheduledJobs?: { rows: PassiveScheduledJobRow[]; scannedAt: number };
	findWorkerForClient(client: DaemonSocketClient, selector: string): Promise<{ worker: unknown }>;
	attachClient(client: unknown, command: unknown): Promise<unknown>;
	forwardToWorker(worker: unknown, command: DaemonCommand, timeoutMs?: number): Promise<DaemonResponse>;
	handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<DaemonResponse | undefined>;
	handleWorkerFrame(worker: unknown, frame: unknown): void;
	roster(): { write(entry: unknown, workerId: string): void };
	rlmSpawnLedger(): Pick<RlmSpawnLedger, "family" | "appendSpawn">;
	scheduleScheduledSessionWakeRecompute(): void;
	onWorkerResidencyGained(worker: object): void;
}

const tempDirs: string[] = [];

afterEach(() => {
	for (const directory of tempDirs.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function createSupervisorHarness(directory?: string): SupervisorHarness {
	const agentDir = directory ?? mkdtempSync(join(tmpdir(), "prime-supervisor-heartbeats-"));
	if (directory === undefined) tempDirs.push(agentDir);
	return new DaemonSupervisor(join(agentDir, "daemon.sock"), {
		defaultSessionConfig: { agentDir, cwd: agentDir },
		descriptorDir: join(agentDir, "workers"),
	}) as unknown as SupervisorHarness;
}

function sessionInfoFor(path: string, id: string): SessionInfo {
	return {
		path,
		id,
		cwd: path,
		rlmDepth: 0,
		created: new Date(),
		modified: new Date(),
		messageCount: 0,
		firstMessage: "",
		allMessagesText: "",
	};
}

function passiveRow(sessionFile: string, id: string): PassiveScheduledJobRow {
	return { rootSessionFile: sessionFile, job: { id, status: "active" }, info: sessionInfoFor(sessionFile, id) };
}

const HEARTBEATS_CHANGED_FRAME = {
	header: { kind: "outbound" as const, outboundType: "heartbeats_changed" as const },
	payload: Buffer.alloc(0),
};

async function flushAsyncWork(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
}

function worker(
	lifecycle: "starting" | "ready" | "recovering" | "failed",
	connected = true,
	rootActiveSessionId = "active-session",
): {
	descriptor: { lifecycle: "starting" | "ready" | "recovering" | "failed"; rootActiveSessionId: string };
	client?: object;
	heartbeatSnapshot?: Array<{ job: { id: string }; firstMessage?: string }>;
	heartbeatSnapshotRefresh?: Promise<void>;
	heartbeatSnapshotStatus?: { kind: "invalidated" };
} {
	return {
		descriptor: { lifecycle, rootActiveSessionId },
		...(connected ? { client: {} } : {}),
	};
}

describe("daemon supervisor heartbeat aggregation", () => {
	it.each([true, false])("waits for startup before listing heartbeats (registered: %s)", async (registered) => {
		const supervisor = createSupervisorHarness();
		const target = worker("starting");
		if (registered) supervisor.workers.set("target", target);
		let finishStartup = () => {};
		const opening = new Promise<unknown>((resolve) => {
			finishStartup = () => resolve(target);
		});
		supervisor.openingWorkers.set("target", opening);
		supervisor.catalogOpeningWorkers.set("target", opening);
		supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
			success(command.id, command.type, { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
		);

		const pending = supervisor.handleCommand({} as DaemonSocketClient, { type: "heartbeats_list" });
		expect(supervisor.forwardToWorker).not.toHaveBeenCalled();
		target.descriptor.lifecycle = "ready";
		supervisor.workers.set("target", target);
		finishStartup();

		await expect(pending).resolves.toStrictEqual(
			success(undefined, "heartbeats_list", { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
		);
		expect(supervisor.forwardToWorker).toHaveBeenCalledOnce();
	});

	it("skips client-owned launches without waiting on them", async () => {
		const supervisor = createSupervisorHarness();
		supervisor.workers.set("public", worker("ready"));
		// A client-owned create can never join the public catalog (isVisibleWorker),
		// so a launch that never settles must not gate the global list.
		supervisor.openingWorkers.set("private", new Promise<unknown>(() => {}));
		supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
			success(command.id, command.type, { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
		);

		const watchdog = new Promise<never>((_, reject) => {
			const timer = globalThis.setTimeout(
				() => reject(new Error("heartbeats_list waited on a client-owned launch")),
				1_000,
			);
			timer.unref?.();
		});
		const response = await Promise.race([
			supervisor.handleCommand({} as DaemonSocketClient, { id: "list-1", type: "heartbeats_list" }),
			watchdog,
		]);

		expect(response).toStrictEqual(
			success("list-1", "heartbeats_list", { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
		);
		expect(supervisor.forwardToWorker).toHaveBeenCalledOnce();
	});

	it("stops waiting on slow catalog launches after the launch wait budget", async () => {
		vi.useFakeTimers();
		try {
			const supervisor = createSupervisorHarness();
			supervisor.workers.set("public", worker("ready"));
			supervisor.openingWorkers.set("slow", new Promise<unknown>(() => {}));
			supervisor.catalogOpeningWorkers.set("slow", new Promise<unknown>(() => {}));
			supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
				success(command.id, command.type, { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
			);

			const pending = supervisor.handleCommand({} as DaemonSocketClient, {
				id: "list-1",
				type: "heartbeats_list",
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(supervisor.forwardToWorker).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(HEARTBEAT_LIST_LAUNCH_WAIT_MS);
			await expect(pending).resolves.toStrictEqual(
				success("list-1", "heartbeats_list", { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
			);
			expect(supervisor.forwardToWorker).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("peterkc/prime-agent#221 reports a still-starting worker after the launch wait instead of omitting it", async () => {
		vi.useFakeTimers();
		try {
			const supervisor = createSupervisorHarness();
			supervisor.workers.set("public", worker("ready"));
			supervisor.openingWorkers.set("slow", new Promise<unknown>(() => {}));
			supervisor.catalogOpeningWorkers.set("slow", new Promise<unknown>(() => {}));
			supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
				success(command.id, command.type, { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
			);

			const pending = supervisor.handleCommand({} as DaemonSocketClient, {
				id: "list-1",
				type: "heartbeats_list",
			});
			await vi.advanceTimersByTimeAsync(0);
			// The slow launch registers mid-wait but never becomes ready.
			supervisor.workers.set("slow", worker("starting", true, "slow-session"));

			await vi.advanceTimersByTimeAsync(HEARTBEAT_LIST_LAUNCH_WAIT_MS);
			await expect(pending).resolves.toStrictEqual(
				success("list-1", "heartbeats_list", {
					heartbeats: [{ job: { id: "heartbeat-1" } }],
					unavailableWorkers: [
						{
							activeSessionId: "slow-session",
							error: "Cannot list heartbeats while session worker is starting",
							servedStale: false,
						},
					],
				}),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails the session-scoped list when the forward outlives its budget", async () => {
		vi.useFakeTimers();
		try {
			const supervisor = createSupervisorHarness();
			supervisor.findWorkerForClient = vi.fn(async () => ({ worker: worker("ready") }));
			supervisor.forwardToWorker = vi.fn(() => new Promise<DaemonResponse>(() => {}));

			const pending = supervisor.handleCommand({} as DaemonSocketClient, {
				id: "list-1",
				type: "heartbeats_list",
				activeSessionId: "session-1",
			});
			await vi.advanceTimersByTimeAsync(HEARTBEAT_LIST_FORWARD_TIMEOUT_MS);
			await expect(pending).resolves.toMatchObject({
				success: false,
				error: expect.stringContaining("Timed out waiting for session worker to list heartbeats"),
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("bounds the session-scoped list forward inside the client request budget", async () => {
		const supervisor = createSupervisorHarness();
		const target = worker("ready");
		supervisor.findWorkerForClient = vi.fn(async () => ({ worker: target }));
		supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
			success(command.id, command.type, { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
		);

		const response = await supervisor.handleCommand({} as DaemonSocketClient, {
			id: "list-1",
			type: "heartbeats_list",
			activeSessionId: "session-1",
		});

		expect(response).toMatchObject({ success: true });
		expect(supervisor.forwardToWorker).toHaveBeenCalledWith(
			target,
			expect.objectContaining({ type: "heartbeats_list" }),
			HEARTBEAT_LIST_FORWARD_TIMEOUT_MS,
		);
	});

	it("peterkc/prime-agent#221 lists all healthy workers unchanged and marks a cached snapshot during recovery", async () => {
		const supervisor = createSupervisorHarness();
		const first = worker("ready");
		const second = worker("ready", true, "second-session");
		supervisor.workers.set("first", first);
		supervisor.workers.set("second", second);
		supervisor.forwardToWorker = vi.fn(async (target, command) =>
			success(command.id, command.type, {
				heartbeats: [{ job: { id: target === first ? "heartbeat-1" : "heartbeat-2" } }],
			}),
		);

		const initial = await supervisor.handleCommand({} as DaemonSocketClient, {
			id: "list-1",
			type: "heartbeats_list",
		});
		const heartbeats = [{ job: { id: "heartbeat-1" } }, { job: { id: "heartbeat-2" } }];
		expect(initial).toStrictEqual(success("list-1", "heartbeats_list", { heartbeats }));

		second.descriptor.lifecycle = "recovering";
		delete second.client;
		const recovered = await supervisor.handleCommand({} as DaemonSocketClient, {
			id: "list-2",
			type: "heartbeats_list",
		});

		expect(recovered).toStrictEqual(
			success("list-2", "heartbeats_list", {
				heartbeats,
				unavailableWorkers: [
					{
						activeSessionId: "second-session",
						error: "Cannot list heartbeats while session worker is recovering",
						servedStale: true,
					},
				],
			}),
		);
		// The second list serves both workers from their cached snapshots: no re-forward per request.
		expect(supervisor.forwardToWorker).toHaveBeenCalledTimes(2);
	});

	it.each([true, false])(
		"peterkc/prime-agent#221 lists healthy and passive rows before stale duplicates on timeout (cached rows: %s)",
		async (hasSnapshot) => {
			vi.useFakeTimers();
			const transport = new DaemonWorkerClient("unused");
			const started = createDeferred();
			Object.assign(transport, {
				socket: { destroyed: false, destroy: vi.fn() },
				channel: { close: vi.fn(), send: async () => started.resolve() },
			});
			try {
				const supervisor = createSupervisorHarness();
				const healthy = worker("ready");
				const slow = worker("ready", true, "slow-session");
				const freshRow = { job: { id: "fresh" } };
				const staleRow = { job: { id: "stale-only" } };
				const passive = passiveRow("passive.jsonl", "passive");
				passive.job.source = "heartbeat";
				const duplicate = passiveRow("slow.jsonl", "duplicate");
				duplicate.job.source = "heartbeat";
				duplicate.job.status = "paused";
				supervisor.passiveScheduledJobs = {
					scannedAt: Date.now(),
					rows: hasSnapshot ? [duplicate, passive] : [passive],
				};
				if (hasSnapshot) {
					slow.heartbeatSnapshot = [
						{ ...freshRow, firstMessage: "old" },
						{ job: { id: duplicate.job.id } },
						staleRow,
					];
					slow.heartbeatSnapshotStatus = { kind: "invalidated" };
				}
				supervisor.workers.set("healthy", healthy);
				supervisor.workers.set("slow", slow);
				const error = "Timed out waiting for daemon worker response to heartbeats_list";
				const forward = vi.fn(async (target: unknown, command: DaemonCommand, timeoutMs?: number) => {
					if (target === healthy) return success(command.id, command.type, { heartbeats: [freshRow] });
					return transport.request({ type: "heartbeats_list" }, timeoutMs);
				});
				supervisor.forwardToWorker = forward;
				const list = () =>
					supervisor.handleCommand({} as DaemonSocketClient, { id: "list", type: "heartbeats_list" });
				const passiveHeartbeat = { job: passive.job, firstMessage: "" };
				const pending = list();
				await started.promise;
				await vi.advanceTimersByTimeAsync(5_000);
				expect(await pending).toStrictEqual(
					success("list", "heartbeats_list", {
						heartbeats: hasSnapshot
							? [freshRow, { job: duplicate.job, firstMessage: "" }, passiveHeartbeat, staleRow]
							: [freshRow, passiveHeartbeat],
						unavailableWorkers: [{ activeSessionId: "slow-session", error, servedStale: hasSnapshot }],
					}),
				);
				expect(forward).toHaveBeenCalledWith(slow, { type: "heartbeats_list" }, 5_000);

				supervisor.forwardToWorker = vi.fn(async (_target, command) =>
					success(command.id, command.type, { heartbeats: [] }),
				);
				// The durable catalog has also observed the deletion by this point.
				supervisor.passiveScheduledJobs = { scannedAt: Date.now(), rows: [passive] };
				if (hasSnapshot) {
					await list(); // Returns the fallback while it starts the recovery refresh.
					await slow.heartbeatSnapshotRefresh;
				}
				await expect(list()).resolves.toStrictEqual(
					success("list", "heartbeats_list", { heartbeats: [freshRow, passiveHeartbeat] }),
				);
			} finally {
				transport.close();
				vi.useRealTimers();
			}
		},
	);

	it("peterkc/prime-agent#221 gives old clients success with possibly missing or outdated rows and no warning", async () => {
		const supervisor = createSupervisorHarness();
		const cached = worker("recovering", false, "cached-worker");
		cached.heartbeatSnapshot = [{ job: { id: "old" } }];
		supervisor.workers.set("cached", cached);
		supervisor.workers.set("cold", worker("recovering", false, "cold-worker"));
		const legacyClient = { capabilities: new Set(["heartbeat_catalog"]) } as unknown as DaemonSocketClient;
		const response = await supervisor.handleCommand(legacyClient, { id: "legacy", type: "heartbeats_list" });

		// Schema 48 reads only data.heartbeats after checking success.
		const legacyReply: { success: boolean; data: { heartbeats: unknown[] } } = JSON.parse(JSON.stringify(response));
		expect(legacyReply.success).toBe(true);
		expect(legacyReply.data.heartbeats).toStrictEqual([{ job: { id: "old" } }]);
	});

	it("peterkc/prime-agent#221 names every unavailable worker when all are recovering or disconnected", async () => {
		const supervisor = createSupervisorHarness();
		supervisor.workers.set("recovering", worker("recovering", false, "recovering-session"));
		supervisor.workers.set("disconnected", worker("ready", false, "disconnected-session"));
		supervisor.workers.set("closed-socket", {
			...worker("ready", true, "closed-socket-session"),
			client: { isConnected: false },
		});
		supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
			success(command.id, command.type, { heartbeats: [{ job: { id: "unexpected" } }] }),
		);

		const response = await supervisor.handleCommand({} as DaemonSocketClient, {
			id: "list-3",
			type: "heartbeats_list",
		});
		expect(response).toStrictEqual(
			success("list-3", "heartbeats_list", {
				heartbeats: [],
				unavailableWorkers: [
					{
						activeSessionId: "recovering-session",
						error: "Cannot list heartbeats while session worker is recovering",
						servedStale: false,
					},
					{
						activeSessionId: "disconnected-session",
						error: "Cannot list heartbeats while session worker is disconnected",
						servedStale: false,
					},
					{
						activeSessionId: "closed-socket-session",
						error: "Cannot list heartbeats while session worker is disconnected",
						servedStale: false,
					},
				],
			}),
		);
		expect(supervisor.forwardToWorker).not.toHaveBeenCalled();
	});

	it("skips terminally failed workers without blocking healthy heartbeats", async () => {
		const supervisor = createSupervisorHarness();
		supervisor.workers.set("healthy", worker("ready"));
		supervisor.workers.set("failed", worker("failed", false));
		supervisor.forwardToWorker = vi.fn(async (_target, command) =>
			success(command.id, command.type, { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
		);

		const response = await supervisor.handleCommand({} as DaemonSocketClient, {
			id: "list-failed-worker",
			type: "heartbeats_list",
		});

		expect(response).toStrictEqual(
			success("list-failed-worker", "heartbeats_list", { heartbeats: [{ job: { id: "heartbeat-1" } }] }),
		);
		expect(supervisor.forwardToWorker).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		"peterkc/prime-agent#221 serves cached rows after refresh failure with one retry (change during retry: %s)",
		async (changed) => {
			vi.useFakeTimers();
			const failureStarted = createDeferred();
			const failing = createDeferred<DaemonResponse>();
			const retry = createDeferred<DaemonResponse>();
			const eventRefresh = createDeferred<DaemonResponse>();
			const pending: Promise<unknown>[] = [];
			const target = worker("ready");
			const oldRows = [{ job: { id: "previous" } }];
			const newRows = [{ job: { id: "current" } }];
			const recovered = success(undefined, "heartbeats_list", { heartbeats: newRows });
			try {
				const supervisor = createSupervisorHarness();
				supervisor.workers.set("target", target);
				const forward = vi
					.fn<SupervisorHarness["forwardToWorker"]>()
					.mockResolvedValueOnce(success(undefined, "heartbeats_list", { heartbeats: oldRows }))
					.mockImplementationOnce(() => {
						failureStarted.resolve();
						return failing.promise;
					})
					.mockReturnValueOnce(retry.promise)
					.mockReturnValueOnce(eventRefresh.promise);
				supervisor.forwardToWorker = forward;
				const list = () =>
					supervisor.handleCommand({} as DaemonSocketClient, { id: "list", type: "heartbeats_list" });
				await list();
				vi.setSystemTime(Date.now() + WORKER_HEARTBEAT_SNAPSHOT_MAX_AGE_MS);
				await expect(list()).resolves.toStrictEqual(success("list", "heartbeats_list", { heartbeats: oldRows }));
				await failureStarted.promise;
				const failedRefresh = target.heartbeatSnapshotRefresh;
				failing.reject(new Error("worker unavailable"));
				await expect(failedRefresh).rejects.toThrow("worker unavailable");

				let cached: unknown;
				pending.push(
					Promise.all([list(), list()]).then((responses) => {
						cached = responses;
					}),
				);
				// Drain runnable work without advancing time or allowing the worker to answer.
				await vi.advanceTimersByTimeAsync(0);
				const partial = success("list", "heartbeats_list", {
					heartbeats: oldRows,
					unavailableWorkers: [
						{ activeSessionId: "active-session", error: "worker unavailable", servedStale: true },
					],
				});
				expect(cached).toStrictEqual([partial, partial]);
				expect(forward).toHaveBeenCalledTimes(3);

				if (changed) {
					supervisor.handleWorkerFrame(target, HEARTBEATS_CHANGED_FRAME);
					let afterEvent: unknown;
					const waiting = list();
					pending.push(
						waiting.then((response) => {
							afterEvent = response;
						}),
					);
					retry.resolve(success(undefined, "heartbeats_list", { heartbeats: oldRows }));
					await vi.advanceTimersByTimeAsync(0);
					expect(forward).toHaveBeenCalledTimes(4);
					expect(afterEvent).toBeUndefined();
					// A new caller must also wait once the queued refresh has started.
					let duringEvent: unknown;
					const joined = list();
					pending.push(
						joined.then((response) => {
							duringEvent = response;
						}),
					);
					await vi.advanceTimersByTimeAsync(0);
					expect(duringEvent).toBeUndefined();
					eventRefresh.resolve(recovered);
					for (const result of [waiting, joined]) {
						await expect(result).resolves.toStrictEqual(
							success("list", "heartbeats_list", { heartbeats: newRows }),
						);
					}
				} else {
					const refresh = target.heartbeatSnapshotRefresh;
					retry.resolve(recovered);
					await refresh;
				}
				await expect(list()).resolves.toStrictEqual(success("list", "heartbeats_list", { heartbeats: newRows }));
				expect(forward).toHaveBeenCalledTimes(changed ? 4 : 3);
			} finally {
				failing.resolve(recovered);
				retry.resolve(recovered);
				eventRefresh.resolve(recovered);
				await Promise.allSettled([...pending, target.heartbeatSnapshotRefresh]);
				vi.useRealTimers();
			}
		},
	);

	it.each(["success", "failure"])(
		"peterkc/prime-agent#221 drains a queued refresh after residency changes and the old worker fails (replacement: %s)",
		async (outcome) => {
			const supervisor = createSupervisorHarness();
			const target = worker("ready");
			supervisor.workers.set("target", target);
			supervisor.passiveScheduledJobs = { scannedAt: Date.now(), rows: [] };
			const family = vi.spyOn(supervisor.rlmSpawnLedger(), "family").mockResolvedValue([]);
			const started = createDeferred();
			const oldRefresh = createDeferred<DaemonResponse>();
			const heartbeats = [{ job: { id: "fresh" } }];
			const forward = vi
				.fn<SupervisorHarness["forwardToWorker"]>()
				.mockImplementationOnce(() => {
					started.resolve();
					return oldRefresh.promise;
				})
				.mockResolvedValueOnce(
					outcome === "success"
						? success(undefined, "heartbeats_list", { heartbeats })
						: failure(undefined, "heartbeats_list", "replacement unavailable"),
				);
			supervisor.forwardToWorker = forward;
			const pending = supervisor.handleCommand({} as DaemonSocketClient, { id: "list", type: "heartbeats_list" });
			try {
				await started.promise;
				target.client = {};
				supervisor.onWorkerResidencyGained(target);
				oldRefresh.reject(new Error("old worker disconnected"));

				await expect(pending).resolves.toStrictEqual(
					success(
						"list",
						"heartbeats_list",
						outcome === "success"
							? { heartbeats }
							: {
									heartbeats: [],
									unavailableWorkers: [
										{
											activeSessionId: "active-session",
											error: "replacement unavailable",
											servedStale: false,
										},
									],
								},
					),
				);
				expect(forward.mock.calls).toEqual([
					[target, { type: "heartbeats_list" }, 5_000],
					[target, { type: "heartbeats_list" }, 5_000],
				]);
			} finally {
				oldRefresh.resolve(success(undefined, "heartbeats_list", { heartbeats }));
				await Promise.allSettled([pending]);
				family.mockRestore();
			}
		},
	);

	it("routes management by cached job ownership after a session unloads", async () => {
		const supervisor = createSupervisorHarness();
		const target = {
			...worker("ready"),
			heartbeatSnapshot: [{ job: { id: "heartbeat-1", activeSessionId: "unloaded-session" } }],
		};
		supervisor.workers.set("target", target);
		supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
			success(command.id, command.type, {
				heartbeat: { id: "heartbeat-1", activeSessionId: "unloaded-session", status: "cancelled" },
			}),
		);

		const response = await supervisor.handleCommand({} as DaemonSocketClient, {
			id: "manage-1",
			type: "heartbeat_manage",
			activeSessionId: "unloaded-session",
			jobId: "heartbeat-1",
			action: "stop",
		});

		expect(response).toMatchObject({ success: true });
		expect(supervisor.forwardToWorker).toHaveBeenCalledWith(
			target,
			expect.objectContaining({ type: "heartbeat_manage", jobId: "heartbeat-1" }),
		);
		expect(target.heartbeatSnapshot).toEqual([]);
	});

	it("lets concurrent lists join one refresh without queuing a trailing pass", async () => {
		const supervisor = createSupervisorHarness();
		const target = worker("ready");
		supervisor.workers.set("target", target);
		let release = () => {};
		const firstAnswer = new Promise<void>((resolve) => {
			release = resolve;
		});
		let forwards = 0;
		supervisor.forwardToWorker = vi.fn(async (_worker, command) => {
			if (++forwards === 1) await firstAnswer;
			return success(command.id, command.type, { heartbeats: [{ job: { id: "heartbeat-1" } }] });
		});

		const lists = ["list-1", "list-2"].map((id) =>
			supervisor.handleCommand({} as DaemonSocketClient, { id, type: "heartbeats_list" }),
		);
		await flushAsyncWork();
		release();
		await Promise.all(lists);

		expect(supervisor.forwardToWorker).toHaveBeenCalledOnce();
	});

	it("peterkc/prime-agent#221 refreshes only the reporting worker, coalesces frames, ages out, and marks a failed refresh", async () => {
		vi.useFakeTimers();
		try {
			const supervisor = createSupervisorHarness();
			const first = worker("ready");
			const second = worker("ready");
			supervisor.workers.set("first", first);
			supervisor.workers.set("second", second);
			let firstHeartbeatId = "heartbeat-1";
			let secondHeartbeatId = "heartbeat-2";
			supervisor.forwardToWorker = vi.fn(async (target, command) =>
				success(command.id, command.type, {
					heartbeats: [{ job: { id: target === first ? firstHeartbeatId : secondHeartbeatId } }],
				}),
			);
			const family = vi.spyOn(supervisor.rlmSpawnLedger(), "family");
			const list = (id: string) =>
				supervisor.handleCommand({} as DaemonSocketClient, { id, type: "heartbeats_list" });

			// One forward per worker populates the snapshots; repeated lists serve them.
			await list("list-1");
			await list("list-2");
			expect(supervisor.forwardToWorker).toHaveBeenCalledTimes(2);

			secondHeartbeatId = "heartbeat-2-updated";
			for (let frame = 0; frame < 3; frame++) {
				supervisor.handleWorkerFrame(second, HEARTBEATS_CHANGED_FRAME);
			}
			await vi.advanceTimersByTimeAsync(0);
			expect(supervisor.forwardToWorker).toHaveBeenCalledTimes(4);
			expect(family).toHaveBeenCalledTimes(1);

			const updated = (await list("list-3")) as { data?: { heartbeats?: Array<{ job: { id: string } }> } };
			expect(updated.data?.heartbeats?.map((heartbeat) => heartbeat.job.id)).toEqual([
				"heartbeat-1",
				"heartbeat-2-updated",
			]);

			firstHeartbeatId = "heartbeat-1-updated";
			await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_SNAPSHOT_MAX_AGE_MS);
			const served = (await list("list-4")) as { data?: { heartbeats?: Array<{ job: { id: string } }> } };
			expect(served.data?.heartbeats?.[0]?.job.id).toBe("heartbeat-1");
			await vi.advanceTimersByTimeAsync(0);
			expect(first.heartbeatSnapshot).toEqual([{ job: { id: "heartbeat-1-updated" } }]);

			supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
				failure(command.id, command.type, "worker unavailable"),
			);
			supervisor.handleWorkerFrame(second, HEARTBEATS_CHANGED_FRAME);
			await vi.advanceTimersByTimeAsync(0);
			const failedRefresh = await list("list-5");
			expect(failedRefresh).toMatchObject({
				success: true,
				data: {
					heartbeats: [{ job: { id: "heartbeat-1-updated" } }, { job: { id: "heartbeat-2-updated" } }],
					unavailableWorkers: [
						{ activeSessionId: "active-session", error: "worker unavailable", servedStale: true },
					],
				},
			});
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("daemon supervisor passive scheduled-jobs snapshot", () => {
	it("keeps the passive snapshot honest across residency gains without disk scans", async () => {
		const supervisor = createSupervisorHarness();
		const family = vi.spyOn(supervisor.rlmSpawnLedger(), "family");
		const scan = vi.spyOn(
			supervisor as unknown as { scanPassiveScheduledJobs: () => Promise<unknown[]> },
			"scanPassiveScheduledJobs",
		);
		const coverableSession = join("tmp", "coverable.jsonl");
		const freshSession = join("tmp", "fresh.jsonl");
		const covering = {
			descriptor: {
				workerId: "worker-1",
				lifecycle: "ready",
				sessionFile: coverableSession,
				createCommand: { sessionPath: coverableSession },
			},
		} as never;
		supervisor.workers.set("worker-1", covering);
		const restarted = {
			...worker("ready"),
			heartbeatSnapshot: [{ job: { id: "heartbeat-1" } }],
		};

		supervisor.passiveScheduledJobs = {
			scannedAt: Date.now(),
			rows: [passiveRow(coverableSession, "job-1")],
		};
		supervisor.scheduleScheduledSessionWakeRecompute();
		await flushAsyncWork();
		expect(scan).not.toHaveBeenCalled();

		supervisor.onWorkerResidencyGained(restarted as never);
		expect(restarted.heartbeatSnapshotStatus).toStrictEqual({ kind: "invalidated" });
		let releaseFamily: (() => void) | undefined;
		family.mockImplementationOnce(() => new Promise((resolve) => (releaseFamily = () => resolve([]))));
		supervisor.onWorkerResidencyGained(covering);
		supervisor.passiveScheduledJobs = {
			scannedAt: Date.now(),
			rows: [passiveRow(freshSession, "job-2")],
		};
		releaseFamily!();
		await flushAsyncWork();
		const rows = supervisor.passiveScheduledJobs?.rows ?? [];
		expect(rows.map((row) => [row.rootSessionFile, row.job.id])).toEqual([[freshSession, "job-2"]]);

		family.mockRejectedValueOnce(new Error("ledger read failed")).mockResolvedValueOnce([]);
		supervisor.onWorkerResidencyGained(covering);
		await flushAsyncWork();
		expect(scan).toHaveBeenCalledTimes(1);
		expect(supervisor.passiveScheduledJobs?.rows).toEqual([]);
	});

	it("daemon-owned manage patches the snapshot row instead of rescanning", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-passive-"));
		tempDirs.push(directory);
		const supervisor = createSupervisorHarness(directory);
		const manager = SessionManager.create(directory, join(directory, "sessions"));
		manager.newSession();
		manager.flushNow();
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(manager.getSessionId(), manager.getSessionArtifactDir()!);
		const job = await store.createHeartbeat({
			activeSessionId: manager.getSessionId(),
			sessionId: manager.getSessionId(),
			sessionFile: manager.getSessionFile()!,
			cwd: directory,
			scheduleText: "every 1h",
			prompt: "continue",
		});
		const family = vi.spyOn(supervisor.rlmSpawnLedger(), "family");

		await supervisor.handleCommand({} as DaemonSocketClient, { id: "list-1", type: "heartbeats_list" });
		expect(family).toHaveBeenCalledTimes(1);
		const managed = await supervisor.handleCommand({} as DaemonSocketClient, {
			id: "manage-1",
			type: "heartbeat_manage",
			activeSessionId: manager.getSessionId(),
			jobId: job.id,
			action: "pause",
		});
		expect(managed).toMatchObject({ success: true, data: { heartbeat: { id: job.id, status: "paused" } } });

		const paused = await supervisor.handleCommand({} as DaemonSocketClient, {
			id: "list-2",
			type: "heartbeats_list",
		});
		expect(
			(paused as { data?: { heartbeats?: Array<{ job: { id: string; status: string } }> } }).data?.heartbeats,
		).toMatchObject([{ job: { id: job.id, status: "paused" } }]);
		expect(family).toHaveBeenCalledTimes(1);
	});

	it("forwards a manage to the worker that became resident while the passive write waited for the lock", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-passive-"));
		tempDirs.push(directory);
		const supervisor = createSupervisorHarness(directory);
		const manager = SessionManager.create(directory, join(directory, "sessions"));
		manager.newSession();
		manager.flushNow();
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(manager.getSessionId(), manager.getSessionArtifactDir()!);
		const job = await store.createHeartbeat({
			activeSessionId: manager.getSessionId(),
			sessionId: manager.getSessionId(),
			sessionFile: manager.getSessionFile()!,
			cwd: directory,
			scheduleText: "every 1h",
			prompt: "continue",
		});
		await supervisor.handleCommand({} as DaemonSocketClient, { id: "list-1", type: "heartbeats_list" });
		const covering = {
			descriptor: {
				workerId: "worker-1",
				lifecycle: "ready",
				sessionFile: manager.getSessionFile(),
				createCommand: { sessionPath: manager.getSessionFile() },
			},
		} as never;
		supervisor.findWorkerForClient = vi.fn(async () => ({ worker: covering }));
		supervisor.forwardToWorker = vi.fn(async (_worker, command) =>
			success(command.id, command.type, { heartbeat: { ...job, status: "paused" } }),
		);
		const jobsPath = join(manager.getSessionArtifactDir()!, SESSION_SCHEDULED_JOBS_FILENAME);
		const release = await lock(jobsPath, { realpath: false, lockfilePath: `${jobsPath}.lock`, stale: 30_000 });

		const managed = supervisor.handleCommand({} as DaemonSocketClient, {
			id: "manage-1",
			type: "heartbeat_manage",
			activeSessionId: manager.getSessionId(),
			jobId: job.id,
			action: "pause",
		});
		await flushAsyncWork();
		supervisor.workers.set("worker-1", covering);
		await release();

		await expect(managed).resolves.toMatchObject({ success: true });
		expect(supervisor.forwardToWorker).toHaveBeenCalledWith(
			covering,
			expect.objectContaining({ type: "heartbeat_manage", jobId: job.id }),
		);
		expect(store.list().map((candidate) => candidate.status)).toEqual(["active"]);
	});
});

describe("pi-hpdal supervisor restart readiness", () => {
	const report = (supervisor: SupervisorHarness) =>
		supervisor.handleCommand({} as DaemonSocketClient, {
			type: "restart_readiness",
			horizonMinutes: 15,
		});

	it.each(["same busy session", "new busy session"] as const)(
		"pi-hpdal rechecks %s after confirming work",
		async (condition) => {
			const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-readiness-"));
			tempDirs.push(directory);
			const supervisor = createSupervisorHarness(directory);
			vi.spyOn(supervisor, "stopWorker").mockResolvedValue(undefined);
			const busy = {
				sessionId: "confirmed",
				activeSessionId: "confirmed",
				busyReasons: ["streaming", "unfinished actions (3)"],
				waitingOnUser: [],
				children: [],
				dueJobs: [],
			};
			const rows = [busy];
			const requestWorker = vi.fn(
				async ({ type }: { type: string }): Promise<DaemonResponse> => ({
					type: "response",
					command: type,
					success: true,
					data:
						type === "worker_restart_readiness"
							? rows
							: { formatVersion: 1, sessions: [], discardedActiveSessionIds: ["confirmed"] },
				}),
			);
			supervisor.workers.set("worker", {
				descriptor: { workerId: "worker", rootActiveSessionId: "confirmed", lifecycle: "ready" },
				client: { requestWorker },
				restartPolicyCapable: true,
			});
			const client = {} as DaemonSocketClient;
			const snapshot = await supervisor.handleCommand(client, {
				type: "restart_readiness",
				horizonMinutes: 15,
				includeBlockers: true,
			});
			const confirmed = (snapshot?.data as { blockerIds: string[] }).blockerIds;
			busy.busyReasons = ["streaming", "running tools", "unfinished actions (2)"];
			if (condition === "new busy session") rows.push({ ...busy, sessionId: "new", activeSessionId: "new" });
			const attempt = supervisor.handleCommand(client, {
				type: "prepare_update_restart",
				restartPolicy: { horizonMinutes: 15, confirmed },
			});
			if (condition === "same busy session") {
				await expect(attempt).resolves.toMatchObject({ success: true });
				expect(requestWorker.mock.calls.map(([command]) => command.type)).toContain("worker_commit_update");
			} else {
				await expect(attempt).rejects.toThrow(/unconfirmed blockers: new:/);
				expect(requestWorker.mock.calls.map(([command]) => command.type)).not.toContain("worker_prepare_update");
			}
		},
	);

	it.each(["worker refused", "coverage changed", "legacy worker", "private worker refused"] as const)(
		"pi-hpdal rejects prepare before manifest publication when %s",
		async (condition) => {
			const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-readiness-"));
			tempDirs.push(directory);
			const supervisor = createSupervisorHarness(directory);
			supervisor.scheduleScheduledSessionWakeRecompute = vi.fn();
			function addWorker(id: string, refused: boolean, legacy = false, ownerClientId?: string) {
				const row = {
					sessionId: id,
					activeSessionId: id,
					busyReasons: [],
					waitingOnUser: [],
					children: [],
					dueJobs: [],
				};
				const requestWorker = vi.fn(async (command: { type: string }): Promise<DaemonResponse> => {
					if (command.type === "worker_restart_readiness")
						return { type: "response", success: true, command: command.type, data: [row] };
					if (command.type === "worker_prepare_update" && refused)
						return failure(undefined, command.type, "private fixture name: new confirm dialog", {
							code: "restart_policy_refused",
						});
					if (command.type === "worker_prepare_update")
						return {
							type: "response",
							success: true,
							command: command.type,
							data: { formatVersion: 1, sessions: [], discardedActiveSessionIds: [id] },
						};
					return { type: "response", success: true, command: command.type };
				});
				supervisor.workers.set(id, {
					descriptor: { workerId: id, rootActiveSessionId: id, lifecycle: "ready", ownerClientId },
					client: { requestWorker },
					summaries: new Map(),
					restartPolicyCapable: !legacy,
				});
				return requestWorker;
			}
			const okay = addWorker("ok", false);
			const isPrivate = condition === "private worker refused";
			const refusing = addWorker(
				"refusing",
				true,
				condition === "legacy worker",
				isPrivate ? "private-client" : undefined,
			);
			const client = {} as DaemonSocketClient;
			const snapshot = await supervisor.handleCommand(client, {
				type: "restart_readiness",
				horizonMinutes: 15,
				includeBlockers: true,
			});
			const confirmed = (snapshot?.data as { blockerIds: string[] }).blockerIds;
			okay.mockClear();
			refusing.mockClear();
			if (condition === "coverage changed")
				vi.spyOn(supervisor.rlmSpawnLedger(), "family").mockRejectedValue(new Error("schedule read failed"));
			const attempt = supervisor.handleCommand(client, {
				type: "prepare_update_restart",
				restartPolicy: { horizonMinutes: 15, confirmed },
			});
			await expect(attempt).rejects.toThrow(
				{
					"worker refused": "new confirm dialog",
					"coverage changed": "passive schedules unavailable",
					"legacy worker": "does not support the prepare-time readiness check",
					"private worker refused": "Client-owned session has unconfirmed blockers",
				}[condition],
			);
			if (isPrivate) await expect(attempt).rejects.not.toThrow("private fixture name");
			const prepared = isPrivate || condition === "worker refused";
			expect(okay.mock.calls.map(([command]) => command.type)).toEqual(
				prepared
					? ["worker_restart_readiness", "worker_prepare_update", "worker_cancel_update"]
					: ["worker_restart_readiness"],
			);
			expect(refusing.mock.calls.map(([command]) => command.type)).toEqual(
				{
					"worker refused": ["worker_restart_readiness", "worker_prepare_update"],
					"coverage changed": ["worker_restart_readiness"],
					"legacy worker": [],
					"private worker refused": ["worker_prepare_update"],
				}[condition],
			);
			expect(supervisor.updateRestartPhase).toBeUndefined();
			expect(supervisor.scheduleScheduledSessionWakeRecompute).toHaveBeenCalledOnce();
			expect(existsSync(getDaemonUpdateRestartManifestPath(join(directory, "daemon.sock"), directory))).toBe(false);
		},
	);

	it.each(["disconnected", "timed out", "legacy"] as const)(
		"pi-hpdal reports a %s worker as unknown",
		async (condition) => {
			const supervisor = createSupervisorHarness();
			const requestWorker = vi.fn().mockRejectedValue(new Error("worker timed out"));
			const descriptor = {
				lifecycle: "ready",
				workerId: "worker-1",
				rootActiveSessionId: "active-1",
				rootSessionId: "stored-1",
			};
			supervisor.workers.set(descriptor.workerId, {
				descriptor,
				summaries: new Map(),
				client: condition === "disconnected" ? undefined : { requestWorker },
				restartReadinessCapable: condition !== "legacy",
			});
			await expect(report(supervisor)).resolves.toMatchObject({
				success: true,
				data: {
					sessions: [
						{
							sessionId: "stored-1",
							activeSessionId: "active-1",
							busyReasons: [],
							unknown: (
								{
									disconnected: "worker unavailable",
									"timed out": "worker did not return readiness data",
									legacy: "worker does not support readiness",
								} as const
							)[condition],
						},
					],
				},
			});
			if (condition === "timed out") {
				expect(requestWorker).toHaveBeenCalledExactlyOnceWith(
					{ type: "worker_restart_readiness", dueBefore: expect.any(Number) },
					5000,
				);
			} else {
				expect(requestWorker).not.toHaveBeenCalled();
			}
		},
	);

	it.each(["empty", "invalid", "superseded"] as const)(
		"pi-hpdal reports %s worker readiness replies as unknown",
		async (reply) => {
			const supervisor = createSupervisorHarness();
			const requestWorker = vi.fn<() => Promise<DaemonResponse>>();
			const descriptor = {
				lifecycle: "ready",
				workerId: "worker-1",
				rootActiveSessionId: "active-1",
				rootSessionId: "stored-1",
			};
			const target = { descriptor, summaries: new Map(), client: { requestWorker }, restartReadinessCapable: true };
			supervisor.workers.set(descriptor.workerId, target);
			const row = {
				sessionId: "stored-1",
				activeSessionId: "active-1",
				busyReasons: [],
				waitingOnUser: [],
				children: [],
				dueJobs: [],
			};
			requestWorker.mockImplementation(async () => {
				if (reply === "superseded") target.client = { requestWorker: vi.fn() };
				return {
					type: "response",
					command: "worker_restart_readiness",
					success: true,
					data:
						reply === "empty" ? [] : reply === "invalid" ? [{ ...row, waitingOnUser: ["private text"] }] : [row],
				};
			});
			await expect(report(supervisor)).resolves.toMatchObject({
				success: true,
				data: {
					sessions: [{ sessionId: "stored-1", unknown: "worker did not return readiness data" }],
				},
			});
			expect(requestWorker).toHaveBeenCalledOnce();
		},
	);

	it("pi-hpdal reads a fresh worker sample without forwarding, attaching, or inspecting private sessions", async () => {
		const supervisor = createSupervisorHarness();
		const row = {
			sessionId: "stored-1",
			activeSessionId: "active-1",
			busyReasons: [],
			waitingOnUser: ["select"],
			children: [],
			dueJobs: [],
		};
		const requestWorker = vi.fn(async () => ({
			type: "response",
			command: "worker_restart_readiness",
			success: true,
			data: [row],
		}));
		const target = {
			descriptor: { lifecycle: "ready", workerId: "worker-1" },
			client: { requestWorker },
			restartReadinessCapable: true,
		};
		const privateRequest = vi.fn();
		const hidden = {
			descriptor: { lifecycle: "ready", workerId: "hidden-2", ownerClientId: "private" },
			client: { requestWorker: privateRequest },
		};
		supervisor.workers.set("worker-1", target);
		supervisor.workers.set("hidden-2", hidden);
		supervisor.forwardToWorker = vi.fn();
		supervisor.attachClient = vi.fn();
		await expect(report(supervisor)).resolves.toMatchObject({
			success: true,
			data: {
				sessions: [row],
				unknown: ["client-owned sessions not inspected"],
			},
		});
		expect(requestWorker).toHaveBeenCalledExactlyOnceWith(
			{ type: "worker_restart_readiness", dueBefore: expect.any(Number) },
			5000,
		);
		expect(privateRequest).not.toHaveBeenCalled();
		expect(supervisor.forwardToWorker).not.toHaveBeenCalled();
		expect(supervisor.attachClient).not.toHaveBeenCalled();
		expect([...supervisor.workers]).toEqual([
			["worker-1", target],
			["hidden-2", hidden],
		]);
		expect(supervisor.openingWorkers.size).toBe(0);
	});

	it.each(["client-owned", "public"] as const)(
		"#684 reports a %s session launch as unknown until its worker is registered",
		async (kind) => {
			const supervisor = createSupervisorHarness();
			const launched = createDeferred<object>();
			const launch = vi.spyOn(supervisor, "launchWorker").mockReturnValue(launched.promise);
			const opening = supervisor.createOrReuseWorker("private-client", {
				type: "create",
				id: "private-request",
				...(kind === "client-owned" ? { lifecycle: "client_owned" } : {}),
			});
			expect(launch).toHaveBeenCalledOnce();
			const during = await report(supervisor);
			launched.resolve({});
			await opening;
			expect(during).toMatchObject({
				success: true,
				data: { sessions: [], unknown: ["session launch in progress"] },
			});
			expect(JSON.stringify(during)).not.toContain("private-");
			expect(await report(supervisor)).toMatchObject({ success: true, data: { sessions: [], unknown: [] } });
		},
	);

	it.each(["last", "first"])(
		"peterkc/prime-agent#761 keeps running work when the worker that left the session answers %s",
		async (position) => {
			const supervisor = createSupervisorHarness();
			const empty = { sessionId: "shared", busyReasons: [], waitingOnUser: [], children: [], dueJobs: [] };
			const open = {
				...empty,
				activeSessionId: "active",
				busyReasons: ["streaming"],
				waitingOnUser: ["confirm"],
				dialogBlockerIds: ["a".repeat(64)],
				children: [{ id: "child", status: "running" }],
			};
			const left = {
				...empty,
				busyReasons: ["scheduled job in progress"],
				dueJobs: [{ id: "job", kind: "cron", nextRunAt: new Date().toISOString() }],
			};
			const rows = parseRestartReadinessSessions(position === "last" ? [open, left] : [left, open])!;
			for (const [index, row] of rows.entries()) {
				const workerId = `worker-${index}`;
				supervisor.workers.set(workerId, {
					descriptor: { lifecycle: "ready", workerId },
					client: {
						requestWorker: async () => ({
							type: "response",
							command: "worker_restart_readiness",
							success: true,
							data: [row],
						}),
					},
					restartPolicyCapable: true,
				});
			}

			const response = await supervisor.handleCommand({} as DaemonSocketClient, {
				type: "restart_readiness",
				horizonMinutes: 15,
				includeBlockers: true,
			});
			const data = response?.data as { sessions: unknown[]; blockerIds: string[] };
			expect(data.sessions).toEqual(rows.map(({ dialogBlockerIds: _, ...row }) => row));
			// Each worker checks its own row against the confirmed report before the restart.
			for (const row of rows) {
				assertRestartPolicy({ horizonMinutes: 15, confirmed: data.blockerIds }, sessionRestartBlockers(row));
			}
		},
	);

	it("pi-hpdal reports near and overdue durable jobs with actual due times, never far or paused jobs", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-readiness-"));
		tempDirs.push(directory);
		const supervisor = createSupervisorHarness(directory);
		const manager = SessionManager.create(directory, join(directory, "sessions"));
		manager.newSession();
		manager.flushNow();
		const sessionId = manager.getSessionId();
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(sessionId, manager.getSessionArtifactDir()!);
		const input = {
			sessionId,
			activeSessionId: "old-active-1",
			sessionFile: manager.getSessionFile()!,
			cwd: directory,
			prompt: "private prompt",
		};
		const near = await store.createHeartbeat({ ...input, scheduleText: "every 5m" });
		const far = await store.create({ ...input, scheduleText: "in 60m" });
		const overdue = await store.create({ ...input, scheduleText: "in 5m", now: new Date(Date.now() - 600_000) });
		const paused = await store.createHeartbeat({
			...input,
			activeSessionId: "paused-target",
			scheduleText: "every 5m",
		});
		await store.pauseHeartbeat("paused-target");
		const path = join(manager.getSessionArtifactDir()!, SESSION_SCHEDULED_JOBS_FILENAME);
		const before = readFileSync(path, "utf8");
		const response = await report(supervisor);
		expect(response).toMatchObject({
			success: true,
			data: {
				unknown: [],
				sessions: [
					{
						sessionId,
						dueJobs: expect.arrayContaining([
							{ id: near.id, kind: "heartbeat", nextRunAt: near.nextRunAt },
							{ id: overdue.id, kind: "cron", nextRunAt: overdue.nextRunAt },
						]),
					},
				],
			},
		});
		expect(JSON.stringify(response)).not.toMatch(new RegExp(`${far.id}|${paused.id}|private prompt|old-active-1`));
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(supervisor.workers.size).toBe(0);
		writeFileSync(path, "damaged scheduled jobs file");
		await expect(report(supervisor)).resolves.toMatchObject({
			success: true,
			data: { unknown: ["passive schedules unavailable"] },
		});
	});

	it.each([
		["a due job of the session", "root", []],
		["a running job of the session", "root", ["scheduled job in progress"]],
		["a finished subagent that the public worker still lists", "worker-1", []],
		["a nested finished subagent that no worker lists", undefined, []],
		["a job when the parent links cannot be read", "unreadable", []],
	])("peterkc/prime-agent#755 does not name a private session through %s", async (_case, owner, busyReasons) => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-readiness-"));
		tempDirs.push(directory);
		const supervisor = createSupervisorHarness(directory);
		const sessionsDir = join(directory, "sessions");
		mkdirSync(sessionsDir);
		const fileOf = (id: string) => join(sessionsDir, `${id}.jsonl`);
		for (const id of ["public-root", "left-child", "private-root", "private-child", "private-session"]) {
			writeFileSync(fileOf(id), `${JSON.stringify({ type: "session", id })}\n`);
		}
		const ledger = supervisor.rlmSpawnLedger();
		const spawnEdge = (parent: string, child: string, depth: number) =>
			ledger.appendSpawn({ childId: child, parent: fileOf(parent), child: fileOf(child), depth, name: child });
		await spawnEdge("public-root", "left-child", 1);
		if (owner === "worker-1") await spawnEdge("private-root", "private-session", 1);
		if (owner === undefined) {
			await spawnEdge("private-root", "private-child", 1);
			await spawnEdge("private-child", "private-session", 2);
		}
		const unreadable = owner === "unreadable";
		if (unreadable) vi.spyOn(ledger, "family").mockRejectedValue(new Error("ledger read failed"));

		// The public worker has left "private-session" and still knows its jobs file.
		const store = AgentCronJobStore.forSessionArtifacts();
		for (const sessionId of ["private-session", "left-child"]) {
			store.registerSessionArtifact(sessionId, join(directory, "artifacts", sessionId));
			await store.create({
				activeSessionId: "old",
				sessionId,
				sessionFile: fileOf(sessionId),
				cwd: directory,
				prompt: "Check",
				scheduleText: "every 1m",
			});
		}
		const row = { ...emptyRestartReadinessSession("public-root"), activeSessionId: "active-1" };
		const requestWorker = vi.fn(async ({ dueBefore }: { dueBefore: number }) => {
			const sessions = new Map([[row.sessionId, row]]);
			for (const job of store.listForRestartReadiness()) addDueRestartJob(sessions, job, dueBefore);
			sessions.get("private-session")?.busyReasons.push(...busyReasons);
			return {
				type: "response",
				command: "worker_restart_readiness",
				success: true,
				data: [...sessions.values()],
			};
		});
		supervisor.workers.set("worker-1", {
			descriptor: {
				lifecycle: "ready",
				workerId: "worker-1",
				rootSessionId: "public-root",
				sessionFile: fileOf("public-root"),
				createCommand: { type: "create" },
			},
			client: { requestWorker },
			restartReadinessCapable: true,
			restartPolicyCapable: true,
		});
		const privateRoot = owner === "root" ? "private-session" : "private-root";
		supervisor.workers.set("hidden-2", {
			descriptor: {
				lifecycle: "ready",
				workerId: "hidden-2",
				ownerClientId: "private",
				rootSessionId: privateRoot,
				sessionFile: fileOf(privateRoot),
				createCommand: { type: "create" },
			},
			client: { requestWorker: vi.fn() },
		});
		if (owner === "worker-1") {
			supervisor.roster().write(
				{
					agentId: "private-session",
					summary: { id: "private-session", sessionId: "private-session", sessionFile: fileOf("private-session") },
				},
				owner,
			);
		}

		const reason = `scheduled job of a ${unreadable ? "possibly " : ""}client-owned session due or in progress`;
		let blockerIds: string[] = [];
		for (const includeBlockers of [false, true]) {
			const response = await supervisor.handleCommand({} as DaemonSocketClient, {
				type: "restart_readiness",
				horizonMinutes: 15,
				...(includeBlockers ? { includeBlockers } : {}),
			});
			expect(response).toMatchObject({
				success: true,
				data: {
					// A finished subagent of a public session is still named.
					sessions: [row, ...(unreadable ? [] : [{ sessionId: "left-child", dueJobs: [{ kind: "cron" }] }])],
					unknown: [
						"client-owned sessions not inspected",
						reason,
						...(unreadable ? ["passive schedules unavailable"] : []),
					],
				},
			});
			({ blockerIds = [] } = response?.data as { blockerIds?: string[] });
		}

		// The worker checks its own rows against the confirmed report before the restart.
		const workerRows = (await requestWorker({ dueBefore: Date.now() + 15 * 60_000 })).data;
		const workerBlockers = workerRows.flatMap(sessionRestartBlockers);
		expect(workerBlockers.length).toBeGreaterThan(1);
		assertRestartPolicy({ horizonMinutes: 15, confirmed: blockerIds }, workerBlockers);

		const unconfirmed = supervisor.handleCommand({} as DaemonSocketClient, {
			type: "prepare_update_restart",
			restartPolicy: { horizonMinutes: 15, confirmed: [] },
		});
		await expect(unconfirmed).rejects.toThrow(reason);
		await expect(unconfirmed).rejects.not.toThrow("private-session");
	});
});

describe("daemon supervisor runtime reload delivery", () => {
	it.each(["automatic", "overlapping command"] as const)(
		"TM-13 relays %s reload only to capable non-requesters",
		async (path) => {
			const supervisor = createSupervisorHarness();
			const requestWorker = vi.fn(async () => success(undefined, "attach"));
			const target = {
				...worker("ready"),
				client: { requestWorker, supportsServerCapability: () => false },
				snapshotCache: new Map(),
			};
			await (
				supervisor as unknown as { subscribeWorker(worker: unknown, id: string): Promise<void> }
			).subscribeWorker(target, "active-1");
			expect(requestWorker.mock.calls[0]).toEqual([
				expect.objectContaining({ capabilities: expect.arrayContaining(["runtime_reload_events"]) }),
			]);
			const clients = [true, true, false, true].map((capable, i) => ({
				socket: { destroyed: false, write: vi.fn(() => true) },
				capabilities: new Set(capable ? ["runtime_reload_events"] : []),
				attachedActiveSessionIds: new Set([i === 3 ? "other" : "active-1"]),
			}));
			for (const client of clients) supervisor.clients.add(client);
			const frame = {
				header: { kind: "outbound", outboundType: "session_runtime_reloaded", activeSessionId: "active-1" },
				payload: Buffer.from('{"type":"session_runtime_reloaded","activeSessionId":"active-1"}\n'),
			};
			const deliver = () => supervisor.handleWorkerFrame(target, frame);
			const requested = path === "overlapping command";
			const reloadCount = 2;
			if (requested) {
				supervisor.findWorkerForClient = vi.fn(async () => ({ worker: target, summary: { id: "active-1" } }));
				const finishes: Array<() => void> = [];
				supervisor.forwardToWorker = vi.fn(
					(_worker, command) =>
						new Promise<DaemonResponse>((resolve) => {
							finishes.push(() => resolve(success(command.id, command.type)));
						}),
				);
				const pending = Array.from({ length: reloadCount }, () =>
					supervisor.handleCommand(clients[1] as unknown as DaemonSocketClient, {
						type: "reload",
						activeSessionId: "active-1",
					}),
				);
				try {
					await flushAsyncWork();
					for (let i = 0; i < reloadCount; i++) {
						deliver();
						finishes[i]!();
						await pending[i];
					}
				} finally {
					for (const finish of finishes) finish();
					await Promise.all(pending);
				}
			} else deliver();
			expect(clients.map((client) => client.socket.write.mock.calls.length)).toEqual(
				requested ? [reloadCount, 0, 0, 0] : [1, 1, 0, 0],
			);
			// The requester exclusion ends with the command, so a later automatic reload reaches both.
			if (requested) {
				deliver();
				expect(clients.map((client) => client.socket.write.mock.calls.length)).toEqual([reloadCount + 1, 1, 0, 0]);
			}
		},
	);
});

describe("daemon supervisor heartbeats_changed delivery", () => {
	function socketClient(): {
		socket: { destroyed: boolean; write: ReturnType<typeof vi.fn> };
		tracksHeartbeats?: boolean;
		capabilities?: Set<string>;
	} {
		return {
			socket: { destroyed: false, write: vi.fn(() => true) },
			capabilities: new Set(["attach_snapshot", "event_sequence"]),
		};
	}

	function heartbeatsChangedWrites(client: { socket: { write: ReturnType<typeof vi.fn> } }): number {
		return client.socket.write.mock.calls.filter((args) => String(args[0]).includes('"type":"heartbeats_changed"'))
			.length;
	}

	it("delivers one coalesced push only to clients that track heartbeats", async () => {
		vi.useFakeTimers();
		try {
			const supervisor = createSupervisorHarness();
			const tracked = socketClient();
			const other = socketClient();
			supervisor.clients.add(tracked);
			supervisor.clients.add(other);
			await supervisor.handleCommand(tracked as never, { id: "list-1", type: "heartbeats_list" });
			expect(tracked.tracksHeartbeats).toBe(true);
			expect(other.tracksHeartbeats).toBeUndefined();
			const target = worker("ready");
			supervisor.workers.set("target", target);

			// Three frames in the window collapse into one push, not one per frame.
			for (let frame = 0; frame < 3; frame++) {
				supervisor.handleWorkerFrame(target, HEARTBEATS_CHANGED_FRAME);
			}
			await vi.advanceTimersByTimeAsync(HEARTBEATS_CHANGED_COALESCE_MS);
			expect(heartbeatsChangedWrites(tracked)).toBe(1);
			expect(heartbeatsChangedWrites(other)).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("marks clients that attach with the heartbeat_catalog capability and pushes to them", async () => {
		vi.useFakeTimers();
		try {
			const supervisor = createSupervisorHarness();
			supervisor.attachClient = vi.fn(async () => ({ result: { activeSessionId: "active-1" } })) as never;
			const acp = socketClient();
			const plain = socketClient();
			supervisor.clients.add(acp);
			supervisor.clients.add(plain);
			await supervisor.handleCommand(acp as never, {
				id: "attach-1",
				type: "attach",
				activeSessionId: "active-1",
				capabilities: ["attach_snapshot", "event_sequence", "heartbeat_catalog"],
			});
			await supervisor.handleCommand(plain as never, {
				id: "attach-2",
				type: "attach",
				activeSessionId: "active-1",
				capabilities: ["attach_snapshot", "event_sequence"],
			});
			expect(acp.tracksHeartbeats).toBe(true);
			expect(plain.tracksHeartbeats).toBeUndefined();

			const target = worker("ready");
			supervisor.workers.set("target", target);
			supervisor.handleWorkerFrame(target, HEARTBEATS_CHANGED_FRAME);
			await vi.advanceTimersByTimeAsync(HEARTBEATS_CHANGED_COALESCE_MS);
			expect(heartbeatsChangedWrites(acp)).toBe(1);
			expect(heartbeatsChangedWrites(plain)).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});
