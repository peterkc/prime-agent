import type * as FsModule from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lock } from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CreateAgentSessionRuntimeFactory } from "../src/core/agent-session-runtime.js";
import {
	type AgentCronJob,
	AgentCronJobStore,
	AgentCronScheduler,
	migrateLegacyCronJobsToSessionArtifacts,
	normalizeHeartbeatDeliveryMode,
	parseAgentCronSchedule,
	parseHeartbeatCommand,
	resolveHeartbeatStreamingBehavior,
	SESSION_SCHEDULED_JOBS_FILENAME,
	shouldDeferHeartbeatCronJob,
	waitForCronJobsStateLocks,
} from "../src/core/cron-jobs.js";
import { createDeferred } from "../src/core/kernel/shared.js";
import type { ActiveSessionState } from "../src/modes/daemon/active-session-state.js";
import { AgentDaemon } from "../src/modes/daemon/daemon-mode.js";
import * as atomicFile from "../src/utils/atomic-file.js";
import { createHarness, type Harness } from "./suite/harness.js";

const start = new Date("2026-01-01T12:34:00.000Z");
// The module instance proper-lockfile itself uses.
const lockFs = createRequire(import.meta.url)("graceful-fs") as typeof FsModule;

describe("parseAgentCronSchedule", () => {
	it("parses one-shot relative schedules", () => {
		const parsed = parseAgentCronSchedule("in 15m", start);

		expect(parsed.schedule).toEqual({ kind: "once", expression: "in 15m" });
		expect(parsed.nextRunAt.toISOString()).toBe("2026-01-01T12:49:00.000Z");
	});

	it("parses cron aliases and five-field cron subsets", () => {
		expect(parseAgentCronSchedule("@hourly", start).nextRunAt.toISOString()).toBe("2026-01-01T13:00:00.000Z");
		expect(parseAgentCronSchedule("*/30 * * * *", start).nextRunAt.toISOString()).toBe("2026-01-01T13:00:00.000Z");
	});

	it("parses recurring heartbeat intervals with seconds", () => {
		const parsed = parseAgentCronSchedule("every 30s", start);

		expect(parsed.schedule).toEqual({ kind: "interval", expression: "every 30s", intervalMs: 30_000 });
		expect(parsed.nextRunAt.toISOString()).toBe("2026-01-01T12:34:30.000Z");
	});

	it("rejects unsupported cron syntax", () => {
		expect(() => parseAgentCronSchedule("0 9 * * MON", start)).toThrow("Invalid cron number");
	});

	it("peterkc/prime-agent#281 finds the next leap day more than a year ahead", () => {
		expect(cronRuns("0 0 29 2 *", "2026-01-01T00:00:00Z", 2)).toEqual([
			"2028-02-29T00:00:00.000Z",
			"2032-02-29T00:00:00.000Z",
		]);
		// 2100 is not a leap year.
		expect(cronRuns("0 0 29 2 *", "2096-03-01T00:00:00Z", 1)).toEqual(["2104-02-29T00:00:00.000Z"]);
		expect(() => cronRuns("0 0 31 2 *", "2026-01-01T00:00:00Z", 1)).toThrow("did not match within 9 years");
	});

	it("peterkc/prime-agent#281 runs on either day when the day of month and the weekday are both set", () => {
		// June 1, 2026 is a Monday, and July 1 is a Wednesday.
		expect(cronRuns("0 0 1 * 1", "2026-06-23T00:00:00Z", 3)).toEqual([
			"2026-06-29T00:00:00.000Z",
			"2026-07-01T00:00:00.000Z",
			"2026-07-06T00:00:00.000Z",
		]);
		expect(cronRuns("0 0 * * 1", "2026-06-30T00:00:00Z", 1)).toEqual(["2026-07-06T00:00:00.000Z"]);
		expect(cronRuns("0 0 1 * *", "2026-06-23T00:00:00Z", 1)).toEqual(["2026-07-01T00:00:00.000Z"]);
		// A field that starts with a star does not count as set.
		expect(cronRuns("0 0 */2 * 1", "2026-06-23T00:00:00Z", 1)).toEqual(["2026-06-29T00:00:00.000Z"]);
	});

	it.each(["*/5/2 * * * *", "1-5-9 * * * *", "10/15 * * * *"])("peterkc/prime-agent#281 rejects %s", (expression) => {
		expect(() => parseAgentCronSchedule(expression, start)).toThrow("Invalid cron");
	});

	it.each([
		// November 1: 1:00 to 1:59 happens twice, at 08:00Z and at 09:00Z.
		[
			"runs an hourly job in both repeated hours",
			"0 * * * *",
			"2026-11-01T07:30:00Z",
			["11-01T08:00", "11-01T09:00", "11-01T10:00"],
		],
		[
			"treats 0-23 as every hour",
			"0 0-23 * * *",
			"2026-11-01T07:30:00Z",
			["11-01T08:00", "11-01T09:00", "11-01T10:00"],
		],
		[
			"runs a job for every second hour right after a skipped hour",
			"0 */2 * * *",
			"2026-03-08T07:00:00Z",
			["03-08T08:00", "03-08T10:00", "03-08T11:00"],
		],
		[
			"runs a daily job once in a repeated hour",
			"30 1 * * *",
			"2026-11-01T07:30:00Z",
			["11-01T08:30", "11-02T09:30"],
		],
		// March 8: 2:00 to 2:59 does not exist. 3:00 is 10:00Z.
		[
			"runs a daily job right after a skipped hour",
			"30 2 * * *",
			"2026-03-08T07:00:00Z",
			["03-08T10:00", "03-09T09:30"],
		],
		[
			"does not add a run for an hourly job after a skipped hour",
			"30 * * * *",
			"2026-03-08T09:00:00Z",
			["03-08T09:30", "03-08T10:30"],
		],
		[
			"runs a job once when its set hours include the skipped one",
			"0 2,3 * * *",
			"2026-03-08T07:00:00Z",
			["03-08T10:00", "03-09T09:00"],
		],
	])("peterkc/prime-agent#281 %s", (_name, expression, after, runs) => {
		expect(cronRuns(expression, after, runs.length, "America/Los_Angeles")).toEqual(
			runs.map((run) => `2026-${run}:00.000Z`),
		);
	});

	it("peterkc/prime-agent#281 makes up a run when the skipped hour ends at midnight", () => {
		// March 28: 23:00 to 23:59 does not exist. Midnight is March 29, 01:00Z.
		expect(cronRuns("30 23 * * *", "2026-03-28T12:00:00Z", 2, "America/Nuuk")).toEqual([
			"2026-03-29T01:00:00.000Z",
			"2026-03-30T00:30:00.000Z",
		]);
		expect(cronRuns("30 23 28 3 *", "2026-03-28T12:00:00Z", 1, "America/Nuuk")).toEqual(["2026-03-29T01:00:00.000Z"]);
	});
});

/** The next runs of a cron expression. Each search starts at the run before it. */
function cronRuns(expression: string, after: string, count: number, timeZone = "UTC"): string[] {
	vi.stubEnv("TZ", timeZone);
	try {
		const runs: string[] = [];
		for (let from = new Date(after); runs.length < count; from = new Date(runs.at(-1)!)) {
			runs.push(parseAgentCronSchedule(expression, from).nextRunAt.toISOString());
		}
		return runs;
	} finally {
		vi.unstubAllEnvs();
	}
}

describe("parseHeartbeatCommand", () => {
	it("matches the goal-style status and lifecycle commands", () => {
		expect(parseHeartbeatCommand("/heartbeat")).toEqual({ type: "status" });
		expect(parseHeartbeatCommand("/heartbeat status")).toEqual({ type: "status" });
		expect(parseHeartbeatCommand("/heartbeat pause")).toEqual({ type: "pause" });
		expect(parseHeartbeatCommand("/heartbeat resume")).toEqual({ type: "resume" });
		expect(parseHeartbeatCommand("/heartbeat clear")).toEqual({ type: "clear" });
		expect(parseHeartbeatCommand("/heartbeat stop")).toEqual({ type: "clear" });
	});

	it("leaves delivery mode unset when an instruction omits the delivery option", () => {
		expect(parseHeartbeatCommand("/heartbeat check on me")).toEqual({
			type: "set",
			schedule: "every 5m",
			instruction: "check on me",
		});
	});

	it("accepts explicit heartbeat intervals", () => {
		expect(parseHeartbeatCommand("/heartbeat --every 30s check on me")).toEqual({
			type: "set",
			schedule: "every 30s",
			instruction: "check on me",
		});
		expect(parseHeartbeatCommand("/heartbeat every 10m check status")).toEqual({
			type: "set",
			schedule: "every 10m",
			instruction: "check status",
		});
		expect(parseHeartbeatCommand("/heartbeat every 10m -- check status")).toEqual({
			type: "set",
			schedule: "every 10m",
			instruction: "check status",
		});
	});

	it("opts into follow-up delivery via --follow-up before or after the interval", () => {
		expect(parseHeartbeatCommand("/heartbeat check on me --follow-up")).toEqual({
			type: "set",
			schedule: "every 5m",
			instruction: "check on me",
			deliveryMode: "follow_up",
		});
		expect(parseHeartbeatCommand("/heartbeat --follow-up check on me")).toEqual({
			type: "set",
			schedule: "every 5m",
			instruction: "check on me",
			deliveryMode: "follow_up",
		});
		expect(parseHeartbeatCommand("/heartbeat --follow-up --every 30s check on me")).toEqual({
			type: "set",
			schedule: "every 30s",
			instruction: "check on me",
			deliveryMode: "follow_up",
		});
		expect(parseHeartbeatCommand("/heartbeat every 10m --follow-up check status")).toEqual({
			type: "set",
			schedule: "every 10m",
			instruction: "check status",
			deliveryMode: "follow_up",
		});
		expect(parseHeartbeatCommand("/heartbeat --deliver follow_up check status")).toEqual({
			type: "set",
			schedule: "every 5m",
			instruction: "check status",
			deliveryMode: "follow_up",
		});
		expect(parseHeartbeatCommand("/heartbeat check status --deliver=follow_up")).toEqual({
			type: "set",
			schedule: "every 5m",
			instruction: "check status",
			deliveryMode: "follow_up",
		});
	});

	it("rejects invalid delivery mode values in delivery flag positions", () => {
		for (const command of [
			"/heartbeat --deliver",
			"/heartbeat --deliver=",
			"/heartbeat check status --deliver",
			"/heartbeat check status --deliver=",
		]) {
			expect(() => parseHeartbeatCommand(command)).toThrow('Heartbeat delivery mode must be "steer" or "follow_up"');
		}
		expect(() => parseHeartbeatCommand("/heartbeat --deliver later check status")).toThrow(
			'Heartbeat delivery mode must be "steer" or "follow_up"',
		);
		expect(() => parseHeartbeatCommand("/heartbeat check status --deliver=later")).toThrow(
			'Heartbeat delivery mode must be "steer" or "follow_up"',
		);
		expect(() => parseHeartbeatCommand("/heartbeat every 10m --deliver later check status")).toThrow(
			'Heartbeat delivery mode must be "steer" or "follow_up"',
		);
	});

	it("keeps delivery-like flags in the middle of an instruction as instruction text", () => {
		expect(parseHeartbeatCommand("/heartbeat remind me to mention --follow-up in docs")).toEqual({
			type: "set",
			schedule: "every 5m",
			instruction: "remind me to mention --follow-up in docs",
		});
	});

	it("accepts an explicit --steer flag that keeps the default delivery mode", () => {
		expect(parseHeartbeatCommand("/heartbeat --steer check on me")).toEqual({
			type: "set",
			schedule: "every 5m",
			instruction: "check on me",
			deliveryMode: "steer",
		});
	});
});

describe("AgentCronJobStore", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each(["claimed", "invalid time"] as const)("pi-hpdal checks a %s once-job schedule", async (condition) => {
		const path = makeStorePath(tempDirs);
		const store = new AgentCronJobStore(path);
		const job = await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1m",
			prompt: "run once",
			now: start,
		});
		if (condition === "claimed") {
			expect(await store.claimDue(new Date("2026-01-01T12:35:00.000Z"))).toHaveLength(1);
			const entries = store.listForRestartReadiness();
			expect(entries).toMatchObject([{ id: job.id, status: "active" }]);
			expect(entries[0]).not.toHaveProperty("nextRunAt");
		} else {
			writeFileSync(path, JSON.stringify({ jobs: [{ ...job, nextRunAt: "not a date" }] }));
			expect(() => store.listForRestartReadiness()).toThrow("Invalid scheduled jobs");
		}
	});

	it("persists, reloads, and cancels jobs", async () => {
		const storePath = makeStorePath(tempDirs);
		const store = new AgentCronJobStore(storePath);
		const job = await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1h",
			prompt: "check the long run",
			now: start,
		});

		expect(job.nextRunAt).toBe("2026-01-01T13:34:00.000Z");
		expect(new AgentCronJobStore(storePath).list()).toMatchObject([
			{
				id: job.id,
				status: "active",
				prompt: "check the long run",
			},
		]);

		const cancelled = await store.cancel(job.id, new Date("2026-01-01T12:40:00.000Z"));

		expect(cancelled).toMatchObject({ id: job.id, status: "cancelled" });
		expect(store.list()[0]).toMatchObject({ id: job.id, status: "cancelled" });
		expect(store.list()[0]).not.toHaveProperty("nextRunAt");
	});

	it("isolates worker-owned jobs in registered session artifact stores", async () => {
		const root = makeTempDir(tempDirs);
		const firstArtifactDir = join(root, "session-artifacts", "session-1");
		const secondArtifactDir = join(root, "session-artifacts", "session-2");
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact("session-1", firstArtifactDir);
		store.registerSessionArtifact("session-2", secondArtifactDir);
		const first = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: join(root, "sessions", "session-1.jsonl"),
			cwd: root,
			scheduleText: "every 5m",
			prompt: "first heartbeat",
			now: start,
		});
		const second = await store.createHeartbeat({
			activeSessionId: "active-2",
			sessionId: "session-2",
			sessionFile: join(root, "sessions", "session-2.jsonl"),
			cwd: root,
			scheduleText: "every 5m",
			prompt: "second heartbeat",
			now: start,
		});

		const firstOnly = AgentCronJobStore.forSessionArtifacts();
		firstOnly.registerSessionArtifact("session-1", firstArtifactDir);
		expect(firstOnly.list().map((job) => job.id)).toEqual([first.id]);
		expect(firstOnly.list().map((job) => job.id)).not.toContain(second.id);
		expect(existsSync(join(firstArtifactDir, SESSION_SCHEDULED_JOBS_FILENAME))).toBe(true);
		expect(existsSync(join(secondArtifactDir, SESSION_SCHEDULED_JOBS_FILENAME))).toBe(true);
		expect(join(firstArtifactDir, SESSION_SCHEDULED_JOBS_FILENAME)).not.toBe(
			join(secondArtifactDir, SESSION_SCHEDULED_JOBS_FILENAME),
		);
	});

	it("moves active-session jobs to the replacement session artifact store", async () => {
		const root = makeTempDir(tempDirs);
		const firstArtifactDir = join(root, "session-artifacts", "session-1");
		const secondArtifactDir = join(root, "session-artifacts", "session-2");
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact("session-1", firstArtifactDir);
		store.registerSessionArtifact("session-2", secondArtifactDir);
		const heartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: join(root, "sessions", "session-1.jsonl"),
			cwd: root,
			scheduleText: "every 5m",
			prompt: "follow the active root",
			now: start,
		});

		await store.rebindSessionJobs({
			activeSessionId: "active-1",
			sessionId: "session-2",
			sessionFile: join(root, "sessions", "session-2.jsonl"),
			cwd: root,
		});

		const firstOnly = AgentCronJobStore.forSessionArtifacts();
		firstOnly.registerSessionArtifact("session-1", firstArtifactDir);
		expect(firstOnly.list()).toEqual([]);
		const secondOnly = AgentCronJobStore.forSessionArtifacts();
		secondOnly.registerSessionArtifact("session-2", secondArtifactDir);
		expect(secondOnly.list()).toEqual([
			expect.objectContaining({ id: heartbeat.id, sessionId: "session-2", activeSessionId: "active-1" }),
		]);
	});

	it("migrates the legacy global store into per-session artifact stores", async () => {
		const root = makeTempDir(tempDirs);
		const legacyPath = join(root, "cron-jobs.json");
		const legacy = new AgentCronJobStore(legacyPath);
		const first = await legacy.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: join(root, "sessions", "session-1.jsonl"),
			cwd: root,
			scheduleText: "in 1h",
			prompt: "first migrated job",
			now: start,
		});
		const second = await legacy.create({
			activeSessionId: "active-2",
			sessionId: "session-2",
			sessionFile: join(root, "sessions", "session-2.jsonl"),
			cwd: root,
			scheduleText: "in 2h",
			prompt: "second migrated job",
			now: start,
		});

		expect(migrateLegacyCronJobsToSessionArtifacts(legacyPath)).toBe(2);
		expect(existsSync(legacyPath)).toBe(false);
		const migrated = AgentCronJobStore.forSessionArtifacts();
		migrated.registerSessionArtifact("session-1", join(root, "session-artifacts", "session-1"));
		migrated.registerSessionArtifact("session-2", join(root, "session-artifacts", "session-2"));
		expect(migrated.list().map((job) => job.id)).toEqual(expect.arrayContaining([first.id, second.id]));
	});

	it("marks in-flight legacy dispatches interrupted during migration", async () => {
		const root = makeTempDir(tempDirs);
		const legacyPath = join(root, "cron-jobs.json");
		const legacy = new AgentCronJobStore(legacyPath);
		const heartbeat = await legacy.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: join(root, "sessions", "session-1.jsonl"),
			cwd: root,
			scheduleText: "every 10s",
			prompt: "migrated heartbeat",
			now: start,
		});
		await legacy.claimDue(new Date("2026-01-01T12:34:10.000Z"));

		expect(
			migrateLegacyCronJobsToSessionArtifacts(legacyPath, {
				now: new Date("2026-01-01T12:34:11.000Z"),
			}),
		).toBe(1);
		const migrated = AgentCronJobStore.forSessionArtifacts();
		migrated.registerSessionArtifact("session-1", join(root, "session-artifacts", "session-1"));
		expect(migrated.list()).toEqual([
			expect.objectContaining({
				id: heartbeat.id,
				lastError: "Interrupted before scheduled operation completion",
				nextRunAt: "2026-01-01T12:34:20.000Z",
			}),
		]);
	});

	it("keeps overdue jobs eligible for the scheduler after restart", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1m",
			prompt: "check the long run",
			now: start,
		});

		expect(store.nextActiveRunAt()?.toISOString()).toBe("2026-01-01T12:35:00.000Z");
	});

	it("keeps one persistent heartbeat per active session", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const first = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 30s",
			prompt: "check on me",
			now: start,
		});
		const second = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "continue the work",
			now: new Date("2026-01-01T12:35:00.000Z"),
		});

		expect(store.getHeartbeat("active-1")).toMatchObject({ id: second.id, prompt: "continue the work" });
		expect(store.list().find((job) => job.id === first.id)).toMatchObject({ status: "cancelled" });
	});

	it("keeps one heartbeat when two creates for a session overlap", async () => {
		const root = makeTempDir(tempDirs);
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact("session-1", join(root, "artifacts", "session-1"));
		const input = {
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
		};
		await Promise.all([
			store.createHeartbeat({ ...input, prompt: "first", now: start }),
			store.createHeartbeat({ ...input, prompt: "second", now: new Date("2026-01-01T12:35:00.000Z") }),
		]);

		expect(
			store
				.list()
				.map((job) => job.status)
				.sort(),
		).toEqual(["active", "cancelled"]);
	});

	it("keeps a claimed dispatch with its job when another catalog write lands", async () => {
		const root = makeTempDir(tempDirs);
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact("session-1", join(root, "artifacts", "session-1"));
		const heartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 10s",
			prompt: "check progress",
			now: start,
		});
		const oneShot = await store.create({
			activeSessionId: "active-2",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1h",
			prompt: "one shot",
			now: start,
		});

		const [dispatch] = await store.claimDue(new Date("2026-01-01T12:34:10.000Z"));
		if (!dispatch) throw new Error("Expected heartbeat dispatch");
		await store.cancel(oneShot.id);

		expect(store.getClaimedJob(heartbeat.id)).toBeDefined();
		expect(await store.recordDispatchResult(dispatch.id, { outcome: "ran" })).toMatchObject({
			id: heartbeat.id,
			runCount: 1,
		});
	});

	it("defaults heartbeats to steer delivery and persists an explicit follow_up opt-out", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const steerHeartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "steer by default",
			now: start,
		});
		expect(steerHeartbeat.deliveryMode).toBe("steer");

		const followUpHeartbeat = await store.createHeartbeat({
			activeSessionId: "active-2",
			sessionId: "session-2",
			sessionFile: "/tmp/session-2.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "queue as follow-up",
			deliveryMode: "follow_up",
			now: start,
		});
		expect(followUpHeartbeat.deliveryMode).toBe("follow_up");
		expect(store.getHeartbeat("active-2")).toMatchObject({ deliveryMode: "follow_up" });
	});

	it("defaults RLM heartbeats to steer delivery and updates the delivery mode", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const rlmHeartbeat = await store.createRlmHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "watch progress",
			now: start,
		});
		expect(rlmHeartbeat.deliveryMode).toBe("steer");

		const updated = await store.updateRlmHeartbeat("active-1", rlmHeartbeat.id, {
			deliveryMode: "follow_up",
			now: new Date("2026-01-01T12:35:00.000Z"),
		});
		expect(updated).toMatchObject({ id: rlmHeartbeat.id, deliveryMode: "follow_up" });
		expect(store.listRlmHeartbeats("active-1")[0]).toMatchObject({ deliveryMode: "follow_up" });
	});

	it("pauses, resumes, and clears heartbeat state", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 30s",
			prompt: "check on me",
			now: start,
		});

		expect(await store.pauseHeartbeat("active-1", new Date("2026-01-01T12:34:10.000Z"))).toMatchObject({
			id: job.id,
			status: "paused",
		});
		expect(store.getHeartbeat("active-1")).not.toHaveProperty("nextRunAt");
		expect(await store.resumeHeartbeat("active-1", new Date("2026-01-01T12:35:00.000Z"))).toMatchObject({
			id: job.id,
			status: "active",
			nextRunAt: "2026-01-01T12:35:30.000Z",
		});
		expect(await store.clearHeartbeat("active-1", new Date("2026-01-01T12:36:00.000Z"))).toMatchObject({
			id: job.id,
			status: "cancelled",
		});
		expect(store.getHeartbeat("active-1")).toBeUndefined();
		expect(store.getLatestHeartbeat("active-1")).toMatchObject({ id: job.id, status: "cancelled" });
	});

	it("rejects one-shot heartbeat schedules", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));

		await expect(
			store.createHeartbeat({
				activeSessionId: "active-1",
				sessionId: "session-1",
				sessionFile: "/tmp/session.jsonl",
				cwd: "/tmp/project",
				scheduleText: "in 5m",
				prompt: "check on me",
				now: start,
			}),
		).rejects.toThrow("Heartbeat schedule must be recurring");
	});

	it("rebinds persisted session jobs to a new daemon active session id", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const userHeartbeat = await store.createHeartbeat({
			activeSessionId: "old-active",
			sessionId: "old-session",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "check on the user",
			now: start,
		});
		const rlmHeartbeat = await store.createRlmHeartbeat({
			activeSessionId: "old-active",
			sessionId: "old-session",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			label: "review",
			scheduleText: "every 10m",
			prompt: "review the latest output",
			now: start,
		});
		await store.createHeartbeat({
			activeSessionId: "other-active",
			sessionId: "other-session",
			sessionFile: "/tmp/other-session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "check on a different session",
			now: start,
		});

		const rebound = await store.rebindSessionJobs({
			activeSessionId: "new-active",
			sessionId: "new-session",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project-restored",
		});

		expect(rebound.map((job) => job.id)).toEqual(expect.arrayContaining([userHeartbeat.id, rlmHeartbeat.id]));
		expect(store.getHeartbeat("old-active")).toBeUndefined();
		expect(store.getHeartbeat("new-active")).toMatchObject({
			id: userHeartbeat.id,
			sessionId: "new-session",
			cwd: "/tmp/project-restored",
		});
		expect(store.listRlmHeartbeats("new-active")[0]).toMatchObject({
			id: rlmHeartbeat.id,
			sessionId: "new-session",
			cwd: "/tmp/project-restored",
		});
		expect(store.getHeartbeat("other-active")).toMatchObject({ prompt: "check on a different session" });
	});

	it("moves live session jobs to a replacement session file", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const cronJob = await store.create({
			activeSessionId: "active-1",
			sessionId: "old-session",
			sessionFile: "/tmp/old-session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1h",
			prompt: "continue the audit",
			now: start,
		});
		const userHeartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "old-session",
			sessionFile: "/tmp/old-session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "check on the user",
			now: start,
		});
		const rlmHeartbeat = await store.createRlmHeartbeat({
			activeSessionId: "active-1",
			sessionId: "old-session",
			sessionFile: "/tmp/old-session.jsonl",
			cwd: "/tmp/project",
			label: "review",
			scheduleText: "every 10m",
			prompt: "review the latest output",
			now: start,
		});

		const rebound = await store.rebindSessionJobs({
			activeSessionId: "active-1",
			sessionId: "new-session",
			sessionFile: "/tmp/new-session.jsonl",
			cwd: "/tmp/project",
		});

		expect(rebound.map((job) => job.id)).toEqual(
			expect.arrayContaining([cronJob.id, userHeartbeat.id, rlmHeartbeat.id]),
		);
		expect(store.list().filter((job) => job.activeSessionId === "active-1")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: cronJob.id,
					sessionId: "new-session",
					sessionFile: "/tmp/new-session.jsonl",
				}),
				expect.objectContaining({
					id: userHeartbeat.id,
					sessionId: "new-session",
					sessionFile: "/tmp/new-session.jsonl",
				}),
				expect.objectContaining({
					id: rlmHeartbeat.id,
					sessionId: "new-session",
					sessionFile: "/tmp/new-session.jsonl",
				}),
			]),
		);
	});

	it("keeps multiple RLM heartbeats separate from the single user heartbeat", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const userHeartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "check on the user",
			now: start,
		});
		const firstRlmHeartbeat = await store.createRlmHeartbeat({
			activeSessionId: "rlm-1",
			sessionId: "session-rlm-1",
			sessionFile: "/tmp/session-rlm.jsonl",
			cwd: "/tmp/project",
			label: "tests",
			scheduleText: "every 30s",
			prompt: "rerun focused tests",
			now: start,
		});
		const secondRlmHeartbeat = await store.createRlmHeartbeat({
			activeSessionId: "rlm-1",
			sessionId: "session-rlm-1",
			sessionFile: "/tmp/session-rlm.jsonl",
			cwd: "/tmp/project",
			label: "review",
			scheduleText: "every 10m",
			prompt: "review the latest output",
			now: start,
		});

		expect(store.getHeartbeat("active-1")).toMatchObject({ id: userHeartbeat.id, source: "heartbeat" });
		expect(store.listRlmHeartbeats("active-1")).toEqual([]);
		expect(store.listRlmHeartbeats("rlm-1")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: firstRlmHeartbeat.id, source: "rlm_heartbeat", label: "tests" }),
				expect.objectContaining({ id: secondRlmHeartbeat.id, source: "rlm_heartbeat", label: "review" }),
			]),
		);
		expect(store.getHeartbeat("active-1")).toMatchObject({ id: userHeartbeat.id, status: "active" });
	});

	it("cancels active RLM heartbeats for a released session", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const active = await store.createRlmHeartbeat({
			activeSessionId: "subagent-1",
			sessionId: "session-rlm-1",
			sessionFile: "/tmp/session-rlm.jsonl",
			cwd: "/tmp/project",
			runtimeKind: "subagent",
			label: "active",
			scheduleText: "every 30s",
			prompt: "continue active work",
			now: start,
		});
		const paused = await store.createRlmHeartbeat({
			activeSessionId: "subagent-1",
			sessionId: "session-rlm-1",
			sessionFile: "/tmp/session-rlm.jsonl",
			cwd: "/tmp/project",
			runtimeKind: "subagent",
			label: "paused",
			scheduleText: "every 10m",
			prompt: "continue paused work",
			now: start,
		});
		await store.updateRlmHeartbeat("subagent-1", paused.id, { status: "pause", now: start });
		await store.createRlmHeartbeat({
			activeSessionId: "top-level-1",
			sessionId: "top-level-session",
			sessionFile: "/tmp/top-level.jsonl",
			cwd: "/tmp/project",
			runtimeKind: "top-level",
			label: "top-level",
			scheduleText: "every 5m",
			prompt: "continue top-level work",
			now: start,
		});

		const cancelled = await store.cancelRlmHeartbeatsForSession("subagent-1", new Date("2026-01-01T12:40:00.000Z"));

		expect(cancelled.map((job) => job.id)).toEqual(expect.arrayContaining([active.id, paused.id]));
		expect(store.listRlmHeartbeats("subagent-1")).toEqual([]);
		expect(store.listRlmHeartbeats("subagent-1", { includeInactive: true })).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: active.id, status: "cancelled" }),
				expect.objectContaining({ id: paused.id, status: "cancelled" }),
			]),
		);
		expect(store.listRlmHeartbeats("top-level-1")[0]).toMatchObject({ status: "active" });
	});

	it("cancels active and paused jobs for a removed session", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const sessionFile = "/tmp/session-to-remove.jsonl";
		const cron = await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile,
			cwd: "/tmp/project",
			scheduleText: "in 1h",
			prompt: "check the long run",
			now: start,
		});
		const heartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile,
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "continue the session",
			now: start,
		});
		await store.pauseHeartbeat("active-1", new Date("2026-01-01T12:35:00.000Z"));
		const rlmHeartbeat = await store.createRlmHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile,
			cwd: "/tmp/project",
			runtimeKind: "top-level",
			label: "rlm",
			scheduleText: "every 10m",
			prompt: "continue internal work",
			now: start,
		});
		const unrelated = await store.create({
			activeSessionId: "active-2",
			sessionId: "session-2",
			sessionFile: "/tmp/other-session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 2h",
			prompt: "keep other session alive",
			now: start,
		});

		const cancelled = await store.cancelJobsForSession(
			{ sessionId: "session-1" },
			new Date("2026-01-01T12:40:00.000Z"),
		);

		expect(cancelled.map((job) => job.id)).toEqual(expect.arrayContaining([cron.id, heartbeat.id, rlmHeartbeat.id]));
		for (const id of [cron.id, heartbeat.id, rlmHeartbeat.id]) {
			expect(store.list().find((job) => job.id === id)).toMatchObject({
				status: "cancelled",
				updatedAt: "2026-01-01T12:40:00.000Z",
			});
			expect(store.list().find((job) => job.id === id)).not.toHaveProperty("nextRunAt");
		}
		expect(store.list().find((job) => job.id === unrelated.id)).toMatchObject({ status: "active" });
	});

	it("returns undefined when updating inactive RLM heartbeats", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const rlmHeartbeat = await store.createRlmHeartbeat({
			activeSessionId: "rlm-1",
			sessionId: "session-rlm-1",
			sessionFile: "/tmp/session-rlm.jsonl",
			cwd: "/tmp/project",
			label: "tests",
			scheduleText: "every 30s",
			prompt: "rerun focused tests",
			now: start,
		});
		await store.deleteRlmHeartbeat("rlm-1", rlmHeartbeat.id, new Date("2026-01-01T12:35:00.000Z"));

		expect(
			await store.updateRlmHeartbeat("rlm-1", rlmHeartbeat.id, {
				prompt: "try to update cancelled heartbeat",
				now: new Date("2026-01-01T12:36:00.000Z"),
			}),
		).toBeUndefined();
		expect(store.listRlmHeartbeats("rlm-1", { includeInactive: true })[0]).toMatchObject({
			id: rlmHeartbeat.id,
			status: "cancelled",
			prompt: "rerun focused tests",
		});
	});

	it("updates and deletes only RLM heartbeats in the matching RLM session", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const userHeartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "check on the user",
			now: start,
		});
		const rlmHeartbeat = await store.createRlmHeartbeat({
			activeSessionId: "rlm-1",
			sessionId: "session-rlm-1",
			sessionFile: "/tmp/session-rlm.jsonl",
			cwd: "/tmp/project",
			label: "tests",
			scheduleText: "every 30s",
			prompt: "rerun focused tests",
			now: start,
		});

		expect(
			await store.updateRlmHeartbeat("active-1", userHeartbeat.id, {
				prompt: "try to mutate user heartbeat",
				now: new Date("2026-01-01T12:35:00.000Z"),
			}),
		).toBeUndefined();
		expect(
			await store.updateRlmHeartbeat("rlm-2", rlmHeartbeat.id, {
				prompt: "try wrong RLM session",
				now: new Date("2026-01-01T12:35:00.000Z"),
			}),
		).toBeUndefined();

		const updated = await store.updateRlmHeartbeat("rlm-1", rlmHeartbeat.id, {
			label: "focused-tests",
			prompt: "rerun focused tests and inspect failures",
			scheduleText: "every 10m",
			status: "pause",
			now: new Date("2026-01-01T12:35:00.000Z"),
		});

		expect(updated).toMatchObject({
			id: rlmHeartbeat.id,
			label: "focused-tests",
			prompt: "rerun focused tests and inspect failures",
			status: "paused",
			schedule: { expression: "every 10m" },
		});
		expect(updated).not.toHaveProperty("nextRunAt");
		expect(store.getHeartbeat("active-1")).toMatchObject({
			id: userHeartbeat.id,
			prompt: "check on the user",
			status: "active",
		});

		expect(await store.deleteRlmHeartbeat("active-1", userHeartbeat.id)).toBeUndefined();
		expect(
			await store.deleteRlmHeartbeat("rlm-1", rlmHeartbeat.id, new Date("2026-01-01T12:36:00.000Z")),
		).toMatchObject({
			id: rlmHeartbeat.id,
			status: "cancelled",
		});
		expect(store.listRlmHeartbeats("rlm-1")).toEqual([]);
		expect(store.listRlmHeartbeats("rlm-1", { includeInactive: true })[0]).toMatchObject({
			id: rlmHeartbeat.id,
			status: "cancelled",
		});
	});
});

describe("AgentCronScheduler", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runs due one-shot jobs and marks them completed", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1m",
			prompt: "continue the audit",
			now: start,
		});
		const prompts: string[] = [];
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:35:00.000Z"),
			runJob: async (dueJob) => {
				prompts.push(dueJob.prompt);
				return undefined;
			},
		});

		await scheduler.runDue(new Date("2026-01-01T12:35:00.000Z"));

		expect(prompts).toEqual(["continue the audit"]);
		expect(store.list()[0]).toMatchObject({
			id: job.id,
			status: "completed",
			runCount: 1,
			lastRunAt: "2026-01-01T12:35:00.000Z",
		});
		expect(store.list()[0]).not.toHaveProperty("nextRunAt");
	});

	it("does not claim new jobs after a started scheduler is stopped", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1m",
			prompt: "do not claim",
			now: start,
		});
		const runJob = vi.fn(async () => undefined);
		const scheduler = new AgentCronScheduler(store, { runJob });
		scheduler.start();
		scheduler.stop();

		expect(await scheduler.runDue(new Date("2026-01-01T12:35:00.000Z"))).toBe(0);
		expect(runJob).not.toHaveBeenCalled();
		expect(store.list()[0]).toMatchObject({ id: job.id, status: "active", runCount: 0 });
	});

	it("releases leases and recovers the whole claimed batch when setup fails", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const unrelated = await store.create({
			activeSessionId: "unrelated",
			sessionId: "unrelated",
			sessionFile: "/tmp/unrelated.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 10s",
			prompt: "unrelated",
			now: start,
		});
		const [unrelatedDispatch] = await store.claimDue(new Date("2026-01-01T12:34:10.000Z"));
		if (!unrelatedDispatch) throw new Error("Expected unrelated dispatch");
		const createBatchJob = (activeSessionId: string) =>
			store.create({
				activeSessionId,
				sessionId: activeSessionId,
				sessionFile: `/tmp/${activeSessionId}.jsonl`,
				cwd: "/tmp/project",
				scheduleText: "in 1m",
				prompt: activeSessionId,
				now: start,
			});
		const batch = [
			await createBatchJob("active-1"),
			await createBatchJob("active-2"),
			await createBatchJob("active-3"),
		];
		const endDispatch = vi.fn();
		const beginDispatch = vi.fn((dispatch) => {
			if (dispatch.job.activeSessionId === "active-2") throw new Error("lease setup failed");
			return endDispatch;
		});
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:35:00.000Z"),
			runJob: vi.fn(async () => undefined),
			beginDispatch,
		});

		await expect(scheduler.runDue(new Date("2026-01-01T12:35:00.000Z"))).rejects.toThrow("lease setup failed");
		expect(beginDispatch).toHaveBeenCalledTimes(2);
		expect(endDispatch).toHaveBeenCalledOnce();
		for (const job of batch) {
			expect(store.getClaimedJob(job.id)).toBeUndefined();
			expect(store.list().find((candidate) => candidate.id === job.id)).toMatchObject({
				status: "completed",
				lastError: "Interrupted before scheduled operation completion",
			});
		}
		expect(store.getClaimedJob(unrelated.id)).toMatchObject({ id: unrelated.id });
		expect(await store.recordDispatchResult(unrelatedDispatch.id, { outcome: "ran" })).toMatchObject({
			id: unrelated.id,
		});
	});

	it("reschedules recurring jobs after each run", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "* * * * *",
			prompt: "poll status",
			now: new Date("2026-01-01T12:34:00.000Z"),
		});
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:35:00.000Z"),
			runJob: async () => undefined,
		});

		await scheduler.runDue(new Date("2026-01-01T12:35:00.000Z"));

		expect(store.list()[0]).toMatchObject({
			status: "active",
			runCount: 1,
			lastRunAt: "2026-01-01T12:35:00.000Z",
			nextRunAt: "2026-01-01T12:36:00.000Z",
		});
	});

	it("reschedules interval heartbeats after each run", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 30s",
			prompt: "check on me",
			now: start,
		});
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:34:30.000Z"),
			runJob: async () => undefined,
		});

		await scheduler.runDue(new Date("2026-01-01T12:34:30.000Z"));

		expect(store.list()[0]).toMatchObject({
			status: "active",
			runCount: 1,
			lastRunAt: "2026-01-01T12:34:30.000Z",
			nextRunAt: "2026-01-01T12:35:00.000Z",
		});
	});

	it("does not run an RLM heartbeat that was deleted before it became due", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await store.createRlmHeartbeat({
			activeSessionId: "rlm-1",
			sessionId: "session-rlm-1",
			sessionFile: "/tmp/session-rlm.jsonl",
			cwd: "/tmp/project",
			label: "delete-before-fire",
			scheduleText: "every 30s",
			prompt: "this should never run",
			now: start,
		});
		await store.deleteRlmHeartbeat("rlm-1", job.id, new Date("2026-01-01T12:34:10.000Z"));
		const prompts: string[] = [];
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:34:31.000Z"),
			runJob: async (dueJob) => {
				prompts.push(dueJob.prompt);
				return undefined;
			},
		});

		const handled = await scheduler.runDue(new Date("2026-01-01T12:34:31.000Z"));

		expect(handled).toBe(0);
		expect(prompts).toEqual([]);
		expect(store.listRlmHeartbeats("rlm-1")).toEqual([]);
		expect(store.listRlmHeartbeats("rlm-1", { includeInactive: true })[0]).toMatchObject({
			id: job.id,
			status: "cancelled",
			runCount: 0,
		});
	});

	it("reschedules skipped jobs without recording a run", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 5m",
			prompt: "check on me",
			now: start,
		});
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:40:00.000Z"),
			runJob: async () => "skipped",
		});

		const handled = await scheduler.runDue(new Date("2026-01-01T12:39:00.000Z"));

		expect(handled).toBe(0);
		expect(store.getHeartbeat("active-1")).toMatchObject({
			id: job.id,
			status: "active",
			nextRunAt: "2026-01-01T12:45:00.000Z",
			lastSkippedAt: "2026-01-01T12:40:00.000Z",
			runCount: 0,
		});
		expect(store.getHeartbeat("active-1")).not.toHaveProperty("lastRunAt");
	});

	it("skips jobs cancelled while earlier due jobs are running", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const first = await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1m",
			prompt: "first",
			now: start,
		});
		const second = await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "in 1m",
			prompt: "second",
			now: start,
		});
		const prompts: string[] = [];
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:35:00.000Z"),
			runJob: async (dueJob) => {
				prompts.push(dueJob.prompt);
				if (dueJob.id === first.id) {
					await store.cancel(second.id, new Date("2026-01-01T12:35:00.000Z"));
				}
				return undefined;
			},
		});

		const handled = await scheduler.runDue(new Date("2026-01-01T12:35:00.000Z"));

		expect(handled).toBe(1);
		expect(prompts).toEqual(["first"]);
		expect(store.list()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: first.id, status: "completed", runCount: 1 }),
				expect.objectContaining({ id: second.id, status: "cancelled", runCount: 0 }),
			]),
		);
	});

	it("dispatches different sessions concurrently and advances their schedules before completion", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		for (const index of [1, 2]) {
			await store.createHeartbeat({
				activeSessionId: `active-${index}`,
				sessionId: `session-${index}`,
				sessionFile: `/tmp/session-${index}.jsonl`,
				cwd: "/tmp/project",
				scheduleText: "every 10s",
				prompt: `heartbeat ${index}`,
				now: start,
			});
		}
		const started: string[] = [];
		const releases = new Map<string, () => void>();
		const startedSignals = new Map<string, () => void>();
		const whenBothStarted = Promise.all(
			["active-1", "active-2"].map((id) => new Promise<void>((resolve) => startedSignals.set(id, resolve))),
		);
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:34:10.000Z"),
			runJob: async (job) => {
				started.push(job.activeSessionId);
				startedSignals.get(job.activeSessionId)?.();
				await new Promise<void>((resolve) => releases.set(job.activeSessionId, resolve));
				return undefined;
			},
		});

		const run = scheduler.runDue(new Date("2026-01-01T12:34:10.000Z"));
		// The async lock spans a few I/O ticks; wait for both runJob invocations.
		await whenBothStarted;

		expect(started).toEqual(expect.arrayContaining(["active-1", "active-2"]));
		expect(store.list().map((job) => job.nextRunAt)).toEqual([
			"2026-01-01T12:34:20.000Z",
			"2026-01-01T12:34:20.000Z",
		]);
		for (const release of releases.values()) {
			release();
		}
		await run;
	});

	it("#673 claims one job of a session at a time, the earliest, and the next when that one ends", async () => {
		vi.useFakeTimers({ now: new Date("2026-01-01T12:37:00.000Z"), toFake: ["Date"] });
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const create = (prompt: string, scheduleText: string) => createSessionJob(store, prompt, scheduleText);
		const later = await create("later", "in 2m");
		await create("earlier", "in 1m");
		const started = createDeferred<void>();
		const release = createDeferred<void>();
		const nextSaved = createDeferred<void>();
		const save = store.recordDispatchResult.bind(store);
		let saves = 0;
		vi.spyOn(store, "recordDispatchResult").mockImplementation(async (...args) => {
			const saved = await save(...args);
			if (++saves === 2) nextSaved.resolve();
			return saved;
		});
		const ran: string[] = [];
		const scheduler = new AgentCronScheduler(store, {
			runJob: async (job) => {
				ran.push(job.prompt);
				if (job.prompt === "earlier") {
					started.resolve();
					await release.promise;
				}
				return undefined;
			},
		});
		try {
			scheduler.start();
			await started.promise;
			expect(store.getClaimedJob(later.id)).toBeUndefined();
			expect(store.list().find(({ id }) => id === later.id)?.nextRunAt).toBe(later.nextRunAt);
			release.resolve();
			await nextSaved.promise;
			expect(ran).toEqual(["earlier", "later"]);
		} finally {
			release.resolve();
			scheduler.stop();
			await waitForCronJobsStateLocks();
		}
	});

	it("#673 waits for the running job's own next time, not for other jobs of its session", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		await createSessionJob(store, "running", "every 10s");
		await createSessionJob(store, "waiting", "in 1m");
		await store.claimDue(new Date("2026-01-01T12:35:00.000Z"));
		expect(store.nextActiveRunAt()).toEqual(new Date("2026-01-01T12:35:10.000Z"));
		expect(await store.claimDue(new Date("2026-01-01T12:35:10.000Z"))).toEqual([]);
	});

	it("#673 leaves a held job due and arms no timer for it, only for later jobs", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const held = await createSessionJob(store, "held", "in 1m");
		const runJob = vi.fn(async () => undefined);
		const due = new Date("2026-01-01T12:36:00.000Z");
		const scheduler = new AgentCronScheduler(store, { now: () => due, runJob, isHeld: () => true });
		try {
			scheduler.start();
			await scheduler.runDue(due);
			await scheduler.runDue(due);
			expect(runJob).not.toHaveBeenCalled();
			expect(store.list()).toEqual([held]);
			expect(vi.getTimerCount()).toBe(0);
			await createSessionJob(store, "future", "in 5m");
			await scheduler.runDue(due);
			expect(vi.getTimerCount()).toBe(1);
		} finally {
			scheduler.stop();
			vi.useRealTimers();
		}
	});

	it.each(["in 1m", "every 30s"])(
		"#673 runs a held %s job again at its old due time, also when the hold ended before the save",
		async (scheduleText) => {
			vi.useFakeTimers({ now: new Date("2026-01-01T12:36:00.000Z"), toFake: ["Date"] });
			const store = new AgentCronJobStore(makeStorePath(tempDirs));
			const job = await createSessionJob(store, "held once", scheduleText);
			const savedTwice = createDeferred<void>();
			const save = store.recordDispatchResult.bind(store);
			let saves = 0;
			vi.spyOn(store, "recordDispatchResult").mockImplementation(async (...args) => {
				const saved = await save(...args);
				if (++saves === 2) savedTwice.resolve();
				return saved;
			});
			const seen: AgentCronJob[] = [];
			const scheduledFor: string[] = [];
			const runJob = vi.fn(async (_job: AgentCronJob, time: string) => {
				scheduledFor.push(time);
				if (scheduledFor.length === 1) return "held" as const;
				seen.push(...store.list());
				return undefined;
			});
			const scheduler = new AgentCronScheduler(store, { runJob });
			try {
				scheduler.start();
				await savedTwice.promise;
				expect(scheduledFor).toEqual([job.nextRunAt, job.nextRunAt]);
				expect(seen[0]).toMatchObject({ status: "active", runCount: 0 });
				expect(seen[0]).not.toHaveProperty("lastSkippedAt");
			} finally {
				scheduler.stop();
				await waitForCronJobsStateLocks();
			}
		},
	);

	it.each(["a schedule edit", "the same schedule again", "a pause and resume", "a label edit"] as const)(
		"#673 restores a held run's due time unless the schedule changed (%s)",
		async (change) => {
			const store = new AgentCronJobStore(makeStorePath(tempDirs));
			const job = await store.createRlmHeartbeat({
				activeSessionId: "active-1",
				sessionId: "session-1",
				sessionFile: "/tmp/session.jsonl",
				cwd: "/tmp/project",
				prompt: "held heartbeat",
				scheduleText: "every 1m",
				now: start,
			});
			const [dispatch] = await store.claimDue(new Date("2026-01-01T12:36:00.000Z"));
			const now = new Date("2026-01-01T12:36:10.000Z");
			const update = (changes: { scheduleText?: string; label?: string; status?: "pause" | "resume" }) =>
				store.updateRlmHeartbeat("active-1", job.id, { ...changes, now });
			if (change === "a schedule edit") await update({ scheduleText: "every 5m" });
			if (change === "the same schedule again") await update({ scheduleText: "every 1m" });
			if (change === "a label edit") await update({ label: "renamed" });
			if (change === "a pause and resume") {
				await update({ status: "pause" });
				await update({ status: "resume" });
			}
			const changed = store.list()[0]!.nextRunAt;
			await store.recordDispatchResult(dispatch!.id, { outcome: "held" });
			expect(store.list()[0]!.nextRunAt).toBe(change === "a schedule edit" ? changed : job.nextRunAt);
		},
	);

	it.each([
		["a schedule edit", "the newer time"],
		["a label edit", "the held time"],
		["a prompt edit", "the held time"],
		["a pause and resume", "the held time"],
	] as const)("#673 handles a held run of a cron schedule after %s with %s", async (change, result) => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await store.createRlmHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			prompt: "held heartbeat",
			scheduleText: "0 9 * * *",
			now: new Date(2026, 0, 1, 8, 0, 0),
		});
		const [dispatch] = await store.claimDue(new Date(2026, 0, 1, 9, 0, 1));
		const now = new Date(2026, 0, 1, 9, 0, 5);
		const update = (changes: {
			scheduleText?: string;
			label?: string;
			prompt?: string;
			status?: "pause" | "resume";
		}) => store.updateRlmHeartbeat("active-1", job.id, { ...changes, now });
		if (change === "a schedule edit") await update({ scheduleText: "0 10 * * *" });
		if (change === "a label edit") await update({ label: "renamed" });
		if (change === "a prompt edit") await update({ prompt: "new instruction" });
		if (change === "a pause and resume") {
			await update({ status: "pause" });
			await update({ status: "resume" });
		}
		const changed = store.list()[0]!.nextRunAt;
		await store.recordDispatchResult(dispatch!.id, { outcome: "held" });
		expect(store.list()[0]!.nextRunAt).toBe(result === "the held time" ? job.nextRunAt : changed);
	});

	it("#673 restores a held run whose job fell due again while it waited", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await createSessionJob(store, "held heartbeat", "every 1m");
		const [dispatch] = await store.claimDue(new Date("2026-01-01T12:36:00.000Z"));
		await store.claimDue(new Date("2026-01-01T12:38:00.000Z"));
		expect(store.list()[0]!.lastSkippedAt).toBeDefined();
		await store.recordDispatchResult(dispatch!.id, { outcome: "held" });
		expect(store.list()[0]!.nextRunAt).toBe(job.nextRunAt);
	});

	it("#673 keeps a claimed job due when its claim cannot be read back", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await createSessionJob(store, "unread", "in 1m");
		const due = new Date("2026-01-01T12:36:00.000Z");
		vi.spyOn(store, "getClaimedJob").mockImplementationOnce(() => {
			throw new Error("unreadable jobs file");
		});
		const runJob = vi.fn(async () => undefined);
		const scheduler = new AgentCronScheduler(store, { now: () => due, runJob });
		await expect(scheduler.runDue(due)).rejects.toThrow("unreadable jobs file");
		expect(runJob).not.toHaveBeenCalled();
		expect(store.list()[0]).toMatchObject({ status: "active", runCount: 0, nextRunAt: job.nextRunAt });
		expect(await scheduler.runDue(due)).toBe(1);
		expect(runJob).toHaveBeenCalledOnce();
	});

	/** One due claim per session, each in its own jobs file. */
	async function claimInSessionArtifacts(sessionIds: string[]) {
		const root = makeTempDir(tempDirs);
		const store = AgentCronJobStore.forSessionArtifacts();
		const paths = [];
		for (const sessionId of sessionIds) {
			const folder = join(root, sessionId);
			store.registerSessionArtifact(sessionId, folder);
			paths.push(join(folder, SESSION_SCHEDULED_JOBS_FILENAME));
			await store.create({
				activeSessionId: sessionId,
				sessionId,
				sessionFile: join(root, `${sessionId}.jsonl`),
				cwd: root,
				prompt: sessionId,
				scheduleText: "in 1m",
				now: start,
			});
		}
		await store.claimDue(new Date("2026-01-01T12:36:00.000Z"));
		return { store, paths };
	}

	it("#673 holds a claim at exit without waiting for another claim's locked file", async () => {
		const { store, paths } = await claimInSessionArtifacts(["locked", "open"]);
		const release = await lock(paths[0]!, { realpath: false, lockfilePath: `${paths[0]}.lock`, stale: 30_000 });
		const events: string[] = [];
		const save = store.recordDispatchResult.bind(store);
		vi.spyOn(store, "recordDispatchResult").mockImplementation(async (...args) => {
			const saved = await save(...args);
			events.push("saved");
			return saved;
		});
		try {
			await store.holdUnacceptedClaims(() => events.push("failed"));
		} finally {
			await release();
		}
		expect(events).toEqual(["saved", "failed"]);
	});

	it("#673 holds several claims of one jobs file at exit", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		for (const activeSessionId of ["one", "two", "three", "four"]) {
			await store.create({
				activeSessionId,
				sessionId: activeSessionId,
				sessionFile: "/tmp/session.jsonl",
				cwd: "/tmp/project",
				prompt: activeSessionId,
				scheduleText: "in 1m",
				now: start,
			});
		}
		await store.claimDue(new Date("2026-01-01T12:36:00.000Z"));
		const onError = vi.fn();
		await store.holdUnacceptedClaims(onError);
		expect(onError).not.toHaveBeenCalled();
		expect(store.list().filter((job) => job.nextRunAt !== undefined)).toHaveLength(4);
		expect(store.listClaimed()).toEqual([]);
	});

	it("#673 counts a session's own unaccepted claim as a waiting job, and nothing else", async () => {
		const path = makeStorePath(tempDirs);
		const store = new AgentCronJobStore(path);
		const job = await createSessionJob(store, "claimed once", "in 1m");
		const due = new Date("2026-01-01T12:36:00.000Z");
		expect(store.hasWaitingJob("session-1", start)).toBe(false);
		await store.claimDue(due);
		expect(store.hasWaitingJob("session-1", due)).toBe(true);
		expect(store.hasWaitingJob("session-2", due)).toBe(false);
		// A claim that another process left is not this store's to run.
		expect(new AgentCronJobStore(path).hasWaitingJob("session-1", due)).toBe(false);
		await store.cancel(job.id);
		expect(store.hasWaitingJob("session-1", due)).toBe(false);
		expect(AgentCronJobStore.forSessionArtifacts().hasWaitingJob("unknown")).toBe(false);
	});

	it.each(["held", "ran"] as const)(
		"#673 saves a %s result although another session's jobs file is broken",
		async (outcome) => {
			const { store, paths } = await claimInSessionArtifacts(["broken", "healthy"]);
			const saved = () => JSON.parse(readFileSync(paths[1]!, "utf8"));
			const due = saved().dispatches[0].scheduledFor;
			const id = saved().dispatches[0].id;
			writeFileSync(paths[0]!, "{");
			// "held" goes through the exit path, "ran" is the result of a run that finished.
			const onError = vi.fn();
			if (outcome === "held") await store.holdUnacceptedClaims(onError);
			else await store.recordDispatchResult(id, { outcome });
			// Only the broken session's own claim reports its file.
			expect(onError).toHaveBeenCalledTimes(outcome === "held" ? 1 : 0);
			expect(saved().jobs[0]).toMatchObject(
				outcome === "held" ? { status: "active", runCount: 0, nextRunAt: due } : { runCount: 1 },
			);
			expect(saved().dispatches).toEqual([]);
			// A claim still needs every file.
			await expect(store.claimDue(new Date("2026-01-01T13:00:00.000Z"))).rejects.toThrow(SyntaxError);
		},
	);

	it("#673 reports a broken jobs file of the claim itself before it takes any lock", async () => {
		const { store, paths } = await claimInSessionArtifacts(["broken", "healthy"]);
		const id = JSON.parse(readFileSync(paths[0]!, "utf8")).dispatches[0].id;
		writeFileSync(paths[0]!, "{");
		const release = await lock(paths[1]!, { realpath: false, lockfilePath: `${paths[1]}.lock`, stale: 30_000 });
		try {
			await expect(store.recordDispatchResult(id, { outcome: "held" })).rejects.toThrow(SyntaxError);
		} finally {
			await release();
		}
	});

	it("#673 recovers nothing when one of the jobs files is broken", async () => {
		const { store, paths } = await claimInSessionArtifacts(["broken", "healthy"]);
		const ids = paths.map((path) => JSON.parse(readFileSync(path, "utf8")).dispatches[0].id);
		writeFileSync(paths[0]!, "{");
		// A save before the error would end the run and lose the recovered job from the answer.
		await expect(store.recoverInterruptedDispatchesById(ids)).rejects.toThrow(SyntaxError);
		expect(JSON.parse(readFileSync(paths[1]!, "utf8")).dispatches).toHaveLength(1);
	});

	it.each(["after the claim", "after a saved result"] as const)(
		"#673 still runs a claimed job when the timer read fails %s",
		async (when) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const store = new AgentCronJobStore(makeStorePath(tempDirs));
			await createSessionJob(store, "claimed", "every 1m");
			const due = new Date("2026-01-01T12:36:00.000Z");
			const fail = () => {
				vi.spyOn(store, "nextActiveRunAt").mockImplementation(() => {
					throw new Error("unreadable jobs file");
				});
			};
			const boundary = when === "after the claim" ? "claimDue" : "recordDispatchResult";
			const original = store[boundary].bind(store) as (...args: unknown[]) => Promise<never>;
			vi.spyOn(store, boundary).mockImplementation(async (...args: unknown[]) => {
				const result = await original(...args);
				fail();
				return result;
			});
			const runJob = vi.fn(async () => undefined);
			const onRunDueError = vi.fn();
			const scheduler = new AgentCronScheduler(store, { now: () => due, runJob, onRunDueError });
			try {
				scheduler.start();
				await expect(scheduler.runDue(due)).resolves.toBe(1);
				expect(runJob).toHaveBeenCalledOnce();
				expect(store.list()[0]).toMatchObject({ runCount: 1 });
				expect(onRunDueError).toHaveBeenCalled();
				expect(vi.getTimerCount()).toBe(1);
			} finally {
				scheduler.stop();
				await waitForCronJobsStateLocks();
				vi.useRealTimers();
			}
		},
	);

	it("#673 claims no second job of a session while the first result is not saved", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		await createSessionJob(store, "first", "in 1m");
		await createSessionJob(store, "second", "in 2m");
		const due = new Date("2026-01-01T12:40:00.000Z");
		const busy = new Error("store busy");
		// The save fails twice while the claim's own save works, as with a passing lock or disk error.
		const save = vi.spyOn(store, "recordDispatchResult").mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
		const ran: string[] = [];
		const scheduler = new AgentCronScheduler(store, {
			now: () => due,
			runJob: async (job) => {
				ran.push(job.prompt);
				return "held" as const;
			},
		});
		try {
			await expect(scheduler.runDue(due)).rejects.toThrow("store busy");
			await scheduler.runDue(due);
			expect(save).toHaveBeenCalledTimes(2);
			expect(ran).toEqual(["first"]);
		} finally {
			scheduler.stop();
			await waitForCronJobsStateLocks();
			vi.useRealTimers();
		}
	});

	it("#673 holds the other claims when one cannot be saved at exit", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		for (const activeSessionId of ["one", "two"]) {
			await store.create({
				activeSessionId,
				sessionId: activeSessionId,
				sessionFile: "/tmp/session.jsonl",
				cwd: "/tmp/project",
				prompt: activeSessionId,
				scheduleText: "in 1m",
				now: start,
			});
		}
		await store.claimDue(new Date("2026-01-01T12:36:00.000Z"));
		vi.spyOn(store, "recordDispatchResult").mockRejectedValueOnce(new Error("store busy"));
		const onError = vi.fn();
		await store.holdUnacceptedClaims(onError);
		expect(onError).toHaveBeenCalledOnce();
		expect(store.list().filter((job) => job.nextRunAt !== undefined)).toHaveLength(1);
	});

	it("#673 keeps a job cancelled when its claimed run is reported as held", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const job = await createSessionJob(store, "cancelled", "in 1m");
		const [dispatch] = await store.claimDue(new Date("2026-01-01T12:36:00.000Z"));
		await store.cancel(job.id);
		await store.recordDispatchResult(dispatch!.id, { outcome: "held" });
		expect(store.list()[0]).toMatchObject({ status: "cancelled", runCount: 0 });
		expect(store.list()[0]).not.toHaveProperty("nextRunAt");
	});

	function createSessionJob(store: AgentCronJobStore, prompt: string, scheduleText: string): Promise<AgentCronJob> {
		return store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText,
			prompt,
			now: start,
		});
	}

	it("serializes simultaneous jobs that target the same session", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		for (const prompt of ["first", "second"]) {
			await store.create({
				activeSessionId: "active-1",
				sessionId: "session-1",
				sessionFile: "/tmp/session.jsonl",
				cwd: "/tmp/project",
				scheduleText: "in 1m",
				prompt,
				now: start,
			});
		}
		const started: string[] = [];
		let releaseFirst: () => void = () => {};
		let firstStarted: () => void = () => {};
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:35:00.000Z"),
			runJob: async (job) => {
				started.push(job.prompt);
				if (job.prompt === "first") {
					firstStarted();
					await new Promise<void>((resolve) => {
						releaseFirst = resolve;
					});
				}
				return undefined;
			},
		});

		const run = scheduler.runDue(new Date("2026-01-01T12:35:00.000Z"));
		// The async lock spans a few I/O ticks; wait for the first runJob invocation.
		await new Promise<void>((resolve) => {
			firstStarted = resolve;
		});
		expect(started).toEqual(["first"]);
		releaseFirst();
		await run;
		await scheduler.runDue(new Date("2026-01-01T12:35:00.000Z"));
		expect(started).toEqual(["first", "second"]);
	});

	it("coalesces a missed interval while its previous dispatch is still active", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const heartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 10s",
			prompt: "check progress",
			now: start,
		});

		expect(await store.claimDue(new Date("2026-01-01T12:34:10.000Z"))).toHaveLength(1);
		expect(await store.claimDue(new Date("2026-01-01T12:34:20.000Z"))).toEqual([]);
		expect(store.list().find((job) => job.id === heartbeat.id)).toMatchObject({
			nextRunAt: "2026-01-01T12:34:30.000Z",
			lastSkippedAt: "2026-01-01T12:34:20.000Z",
			runCount: 0,
		});
	});

	it("reschedules a skipped dispatch from the skip time", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		const heartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 10s",
			prompt: "check progress",
			now: start,
		});
		const [dispatch] = await store.claimDue(new Date("2026-01-01T12:34:10.000Z"));
		if (!dispatch) {
			throw new Error("Expected heartbeat dispatch");
		}

		await store.recordDispatchResult(dispatch.id, {
			now: new Date("2026-01-01T12:34:17.000Z"),
			outcome: "skipped",
		});

		expect(store.list().find((job) => job.id === heartbeat.id)).toMatchObject({
			nextRunAt: "2026-01-01T12:34:27.000Z",
			lastSkippedAt: "2026-01-01T12:34:17.000Z",
			runCount: 0,
		});
	});

	it.each([
		["missing", undefined, "An older failed run", ". Earlier error: An older failed run"],
		["invalid", "not a date", "An older failed run", ". Earlier error: An older failed run"],
		["null", null, "An older failed run", ". Earlier error: An older failed run"],
		["missing (damaged error)", undefined, 42, ""],
	])(
		"peterkc/prime-agent#281 a job with a %s stored next time shows an error and others run",
		async (_name, nextRunAt, savedError, shownError) => {
			const storePath = makeStorePath(tempDirs);
			const input = {
				activeSessionId: "active-1",
				sessionId: "session-1",
				sessionFile: "/tmp/s.jsonl",
				cwd: "/tmp",
				now: start,
			};
			const created = new AgentCronJobStore(storePath);
			const bad = await created.createHeartbeat({ ...input, scheduleText: "every 10s", prompt: "bad" });
			const good = await created.create({ ...input, scheduleText: "*/5 * * * *", prompt: "good" });
			const saved = JSON.parse(readFileSync(storePath, "utf8"));
			saved.jobs = saved.jobs.map((job: AgentCronJob) =>
				job.id === bad.id ? { ...job, nextRunAt, lastError: savedError } : job,
			);
			writeFileSync(storePath, JSON.stringify(saved));

			const store = new AgentCronJobStore(storePath);
			const dueAt = new Date("2026-01-01T12:40:00.000Z");
			expect((await store.claimDue(dueAt)).map(({ job }) => job.id)).toEqual([good.id]);
			const listed = store.list().find((job) => job.id === bad.id);
			expect(listed).toMatchObject({
				status: "active",
				lastError: `Missing or invalid next run time${shownError}`,
			});
			expect(listed?.nextRunAt).toBeUndefined();

			await store.resumeHeartbeat("active-1", dueAt);
			expect(store.list().find((job) => job.id === bad.id)?.nextRunAt).toBe("2026-01-01T12:40:10.000Z");
		},
	);

	it.each([
		["failed", "REAL FAILURE"],
		["interrupted", "Interrupted before scheduled operation completion"],
	])("peterkc/prime-agent#281 a job that stops keeps the error of its %s last run", async (outcome, runError) => {
		const storePath = makeStorePath(tempDirs);
		const input = {
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/s.jsonl",
			cwd: "/tmp",
			now: start,
		};
		const bad = await new AgentCronJobStore(storePath).create({ ...input, scheduleText: "* * * * *", prompt: "bad" });
		writeFileSync(storePath, readFileSync(storePath, "utf8").replace('"* * * * *"', '"10/15 * * * *"'));

		const store = new AgentCronJobStore(storePath);
		const dueAt = new Date("2026-01-01T12:35:00.000Z");
		const [dispatch] = await store.claimDue(dueAt);
		await (outcome === "failed"
			? store.recordDispatchResult(dispatch!.id, { now: dueAt, outcome: "ran", error: new Error(runError) })
			: store.recoverInterruptedDispatches(dueAt));
		// Later writes of the same file.
		await store.create({ ...input, scheduleText: "@hourly", prompt: "one" });
		await new AgentCronJobStore(storePath).create({ ...input, scheduleText: "@hourly", prompt: "two" });

		const lastError = `Invalid cron step: 10/15. Earlier error: ${runError}`;
		expect(store.list().find((job) => job.id === bad.id)).toMatchObject({ lastError });
		const saved = JSON.parse(readFileSync(storePath, "utf8")).jobs as AgentCronJob[];
		// The schedule error is only shown, not saved.
		expect(saved.find((job) => job.id === bad.id)).toMatchObject({ lastError: runError });
	});

	describe.each([
		["missing", undefined, undefined],
		["null", null, "An older failed run"],
		["number", 7, undefined],
	])("peterkc/prime-agent#281 a heartbeat with a %s stored next time", (_name, nextRunAt, runError) => {
		const at = new Date("2026-01-01T12:40:00.000Z");
		it.each<[string, (store: AgentCronJobStore, id: string) => Promise<AgentCronJob | undefined>]>([
			["resume", (store) => store.resumeHeartbeat("active-1", at)],
			["managed resume", (store, id) => store.manageHeartbeat("active-1", id, "resume", at)],
			["pause", (store) => store.pauseHeartbeat("active-1", at)],
			[
				"schedule update",
				(store, id) => store.updateRlmHeartbeat("active-1", id, { scheduleText: "every 1m", now: at }),
			],
		])("loses its schedule error on %s", async (action, change) => {
			const storePath = makeStorePath(tempDirs);
			const input = {
				activeSessionId: "active-1",
				sessionId: "session-1",
				sessionFile: "/tmp/s.jsonl",
				cwd: "/tmp",
				scheduleText: "every 10s",
				prompt: "check",
				now: start,
			};
			const created = new AgentCronJobStore(storePath);
			const { id } = await (action === "schedule update"
				? created.createRlmHeartbeat(input)
				: created.createHeartbeat(input));
			const file = JSON.parse(readFileSync(storePath, "utf8"));
			file.jobs = [{ ...file.jobs[0], nextRunAt, lastError: runError }];
			writeFileSync(storePath, JSON.stringify(file));

			const store = new AgentCronJobStore(storePath);
			expect(store.list()[0]?.lastError).toMatch(/^Missing or invalid next run time/);
			expect(store.nextActiveRunAt()).toBeUndefined();
			expect(await store.claimDue(at)).toEqual([]);
			// A write that does not change the job.
			await store.create({ ...input, activeSessionId: "active-2", scheduleText: "@hourly" });

			expect((await change(store, id))?.lastError).toBe(runError);
			expect(store.list().find((job) => job.id === id)?.lastError).toBe(runError);
			const saved = JSON.parse(readFileSync(storePath, "utf8")).jobs as AgentCronJob[];
			expect(saved.find((job) => job.id === id)?.lastError).toBe(runError);
		});
	});

	it("peterkc/prime-agent#281 a changed label keeps showing why a heartbeat cannot run", async () => {
		const storePath = makeStorePath(tempDirs);
		const created = await new AgentCronJobStore(storePath).createRlmHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/s.jsonl",
			cwd: "/tmp",
			scheduleText: "every 10s",
			prompt: "check",
			now: start,
		});
		const file = JSON.parse(readFileSync(storePath, "utf8"));
		file.jobs = [{ ...file.jobs[0], nextRunAt: null, lastError: "An older failed run" }];
		writeFileSync(storePath, JSON.stringify(file));

		const store = new AgentCronJobStore(storePath);
		const updated = await store.updateRlmHeartbeat("active-1", created.id, { label: "new" });
		const lastError = "Missing or invalid next run time. Earlier error: An older failed run";
		expect(updated).toMatchObject({ label: "new", status: "active", lastError });
		const [listed] = store.list();
		expect(listed).toEqual(updated);
		expect(Object.isFrozen(listed)).toBe(true);
		const [saved] = JSON.parse(readFileSync(storePath, "utf8")).jobs as AgentCronJob[];
		expect(saved).toMatchObject({ label: "new", lastError: "An older failed run" });
	});

	it("peterkc/prime-agent#281 a running one-time job shows no error", async () => {
		const storePath = makeStorePath(tempDirs);
		const created = await new AgentCronJobStore(storePath).create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/s.jsonl",
			cwd: "/tmp",
			scheduleText: "in 1m",
			prompt: "once",
			now: start,
		});
		const store = new AgentCronJobStore(storePath);
		await store.claimDue(new Date("2026-01-01T12:35:00.000Z"));

		const [running] = new AgentCronJobStore(storePath).list();
		expect(running).toMatchObject({ id: created.id, status: "active" });
		expect(running?.lastError).toBeUndefined();
	});

	it.each(["ran", "skipped"] as const)(
		"peterkc/prime-agent#281 a job without a next time stops alone and shows its error (%s)",
		async (outcome) => {
			const storePath = makeStorePath(tempDirs);
			const input = {
				activeSessionId: "active-1",
				sessionId: "session-1",
				sessionFile: "/tmp/s.jsonl",
				cwd: "/tmp",
				now: start,
			};
			const created = new AgentCronJobStore(storePath);
			const bad = await created.create({ ...input, scheduleText: "* * * * *", prompt: "bad" });
			// Another session, so that one claim call takes both jobs.
			const good = await created.create({
				...input,
				activeSessionId: "active-2",
				scheduleText: "*/5 * * * *",
				prompt: "good",
			});
			// A damaged file: there is no weekday 9.
			writeFileSync(storePath, readFileSync(storePath, "utf8").replace('"* * * * *"', '"* * * * 9"'));

			const store = new AgentCronJobStore(storePath);
			const dueAt = new Date("2026-01-01T12:35:00.000Z");
			const dispatches = await store.claimDue(dueAt);
			expect(dispatches.map(({ job }) => job.id).sort()).toEqual([bad.id, good.id].sort());
			for (const { id } of dispatches) await store.recordDispatchResult(id, { now: dueAt, outcome });

			const jobs = new Map(store.list().map((job) => [job.id, job]));
			expect(jobs.get(bad.id)).toMatchObject({ status: "active", lastError: "Cron number out of range: 9" });
			expect(jobs.get(bad.id)?.nextRunAt).toBeUndefined();
			expect(jobs.get(good.id)).toMatchObject({ nextRunAt: "2026-01-01T12:40:00.000Z" });
			expect(jobs.get(good.id)?.lastError).toBeUndefined();
			expect(await store.claimDue(new Date("2026-01-01T12:40:00.000Z"))).toHaveLength(1);
		},
	);

	it("does not replay an uncertain claimed dispatch after recovery", async () => {
		const storePath = makeStorePath(tempDirs);
		const store = new AgentCronJobStore(storePath);
		const heartbeat = await store.createHeartbeat({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 10s",
			prompt: "check progress",
			now: start,
		});
		await store.claimDue(new Date("2026-01-01T12:34:10.000Z"));

		const recovered = new AgentCronJobStore(storePath);
		expect(await recovered.recoverInterruptedDispatches(new Date("2026-01-01T12:34:11.000Z"))).toEqual([
			expect.objectContaining({ id: heartbeat.id, lastError: "Interrupted before scheduled operation completion" }),
		]);
		expect(recovered.getClaimedJob(heartbeat.id)).toBeUndefined();
		expect(recovered.getDueJob(heartbeat.id, new Date("2026-01-01T12:34:11.000Z"))).toBeUndefined();
	});

	it("retries a failed startup recovery before the next claim instead of skipping the stale dispatch", async () => {
		vi.useFakeTimers();
		try {
			const store = new AgentCronJobStore(makeStorePath(tempDirs));
			const heartbeat = await store.createHeartbeat({
				activeSessionId: "active-1",
				sessionId: "session-1",
				sessionFile: "/tmp/session.jsonl",
				cwd: "/tmp/project",
				scheduleText: "every 10s",
				prompt: "check progress",
				now: start,
			});
			await store.claimDue(new Date("2026-01-01T12:34:10.000Z"));
			vi.spyOn(store, "recoverInterruptedDispatches").mockRejectedValueOnce(new Error("store busy"));
			const runJob = vi.fn(async () => undefined);
			const scheduler = new AgentCronScheduler(store, { now: () => new Date("2026-01-01T12:34:30.000Z"), runJob });
			scheduler.start();

			await expect(scheduler.runDue(new Date("2026-01-01T12:34:30.000Z"))).rejects.toThrow("store busy");
			expect(store.getClaimedJob(heartbeat.id)).toBeDefined();

			expect(await scheduler.runDue(new Date("2026-01-01T12:34:30.000Z"))).toBe(1);
			expect(runJob).toHaveBeenCalledOnce();
			scheduler.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["first", "last"])(
		"#710 runs the due jobs of other sessions when the save of the %s one fails",
		async (position) => {
			const root = makeTempDir(tempDirs);
			const store = AgentCronJobStore.forSessionArtifacts();
			for (const id of ["a", "b", "c"]) {
				store.registerSessionArtifact(id, join(root, id));
				await store.create({
					activeSessionId: id,
					sessionId: id,
					sessionFile: join(root, `${id}.jsonl`),
					cwd: root,
					scheduleText: "in 1m",
					prompt: id,
					now: start,
				});
			}
			const failing = position === "first" ? "a" : "c";
			const write = atomicFile.writeFileAtomicSync;
			const save = vi.spyOn(atomicFile, "writeFileAtomicSync").mockImplementation((path, ...rest) => {
				if (path.startsWith(join(root, failing))) throw new Error("disk full");
				write(path, ...rest);
			});
			const ran: string[] = [];
			const scheduler = new AgentCronScheduler(store, {
				now: () => new Date("2026-01-01T12:35:00.000Z"),
				runJob: async (job) => {
					ran.push(job.prompt);
					return undefined;
				},
			});
			const others = ["a", "b", "c"].filter((id) => id !== failing);
			// Only the explicit calls below run due jobs, not the scheduler's own timer.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				expect(await scheduler.runDue()).toBe(2);
				expect(ran.sort()).toEqual(others);
				await expect(scheduler.runDue()).rejects.toThrow("disk full");
				save.mockRestore();
				expect(await scheduler.runDue()).toBe(1);
				expect(ran).toEqual([...others, failing]);
				expect(store.list().map(({ status, runCount }) => [status, runCount])).toEqual(
					Array(3).fill(["completed", 1]),
				);
			} finally {
				save.mockRestore();
				scheduler.stop();
			}
		},
	);

	it.each(["a", "b"])("#710 claims nothing when job file %s is unreadable under the lock", async (bad) => {
		const root = makeTempDir(tempDirs);
		const store = AgentCronJobStore.forSessionArtifacts();
		for (const id of ["a", "b"]) {
			store.registerSessionArtifact(id, join(root, id));
			await store.create({
				activeSessionId: id,
				sessionId: id,
				sessionFile: join(root, `${id}.jsonl`),
				cwd: root,
				scheduleText: "in 1m",
				prompt: id,
				now: start,
			});
		}
		const file = join(root, bad, SESSION_SCHEDULED_JOBS_FILENAME);
		const good = JSON.stringify(store["readState"](file));
		const ran: string[] = [];
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const scheduler = new AgentCronScheduler(store, {
			now: () => new Date("2026-01-01T12:35:00.000Z"),
			runJob: async (job) => {
				ran.push(job.prompt);
				return undefined;
			},
		});
		const mkdir = lockFs.mkdir;
		const lock = vi.spyOn(lockFs, "mkdir").mockImplementationOnce(((
			path: string,
			callback: (error: Error | null) => void,
		) => {
			writeFileSync(file, "{ damaged");
			mkdir(path, callback);
		}) as typeof lockFs.mkdir);
		try {
			await expect(scheduler.runDue()).rejects.toThrow(SyntaxError);
			expect(ran).toEqual([]);
			writeFileSync(file, good);
			await scheduler.runDue();
			expect(ran.sort()).toEqual(["a", "b"]);
		} finally {
			scheduler.stop();
			lock.mockRestore();
			vi.useRealTimers();
		}
	});

	it("#710 claimDue returns its claims when a job file is damaged after the last save", async () => {
		const root = makeTempDir(tempDirs);
		const store = AgentCronJobStore.forSessionArtifacts();
		for (const id of ["a", "b"]) {
			store.registerSessionArtifact(id, join(root, id));
			await store.create({
				activeSessionId: id,
				sessionId: id,
				sessionFile: join(root, `${id}.jsonl`),
				cwd: root,
				scheduleText: "in 1m",
				prompt: id,
				now: start,
			});
		}
		const write = atomicFile.writeFileAtomicSync;
		const save = vi.spyOn(atomicFile, "writeFileAtomicSync").mockImplementation((path, ...rest) => {
			write(path, ...rest);
			if (path.startsWith(join(root, "b")))
				writeFileSync(join(root, "a", SESSION_SCHEDULED_JOBS_FILENAME), "{ damaged");
		});
		try {
			const claims = await store.claimDue(new Date("2026-01-01T12:35:00.000Z"));
			expect(claims.map(({ job }) => job.prompt)).toEqual(["a", "b"]);
		} finally {
			save.mockRestore();
		}
	});

	it("reports a timer-run store error and retries in 30s instead of rejecting unhandled (pi-wdod5)", async () => {
		vi.useFakeTimers();
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		vi.spyOn(store, "recoverInterruptedDispatches").mockRejectedValue(new Error("EEXIST"));
		const onRunDueError = vi.fn();
		new AgentCronScheduler(store, { runJob: vi.fn(), onRunDueError }).start();
		await vi.advanceTimersByTimeAsync(0);
		expect(onRunDueError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "EEXIST" }));
		await vi.advanceTimersByTimeAsync(29_999);
		expect(onRunDueError).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(onRunDueError).toHaveBeenCalledTimes(2);
	});

	it("rewrites a failed run result before the next claim instead of skipping the job (pi-wdod5)", async () => {
		const store = new AgentCronJobStore(makeStorePath(tempDirs));
		await store.create({
			activeSessionId: "active-1",
			sessionId: "session-1",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp/project",
			scheduleText: "every 1m",
			prompt: "check progress",
			now: start,
		});
		vi.spyOn(store, "recordDispatchResult").mockRejectedValueOnce(new Error("EEXIST"));
		let clock = new Date("2026-01-01T12:35:00.000Z");
		const scheduler = new AgentCronScheduler(store, { now: () => clock, runJob: vi.fn(async () => undefined) });
		await expect(scheduler.runDue()).rejects.toThrow("EEXIST");
		clock = new Date("2026-01-01T12:36:00.000Z");
		expect(await scheduler.runDue()).toBe(1);
		expect(store.list()[0]).toMatchObject({ runCount: 2 });
	});

	describe("peterkc/prime-agent#716: results that cannot be saved", () => {
		const setup = async (schedules: Record<string, string>) => {
			// File access stays real, so `advance` lets it finish after each step.
			vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout"] });
			const root = makeTempDir(tempDirs);
			const store = AgentCronJobStore.forSessionArtifacts();
			for (const [id, scheduleText] of Object.entries(schedules)) {
				store.registerSessionArtifact(id, join(root, id));
				await store.create({
					activeSessionId: id,
					sessionId: id,
					sessionFile: join(root, `${id}.jsonl`),
					cwd: root,
					scheduleText,
					prompt: id,
					now: start,
				});
			}
			const write = atomicFile.writeFileAtomicSync;
			const broken = new Set<string>();
			vi.spyOn(atomicFile, "writeFileAtomicSync").mockImplementation((path, ...rest) => {
				if ([...broken].some((id) => path.startsWith(join(root, id)))) throw new Error("disk full");
				write(path, ...rest);
			});
			const ran: string[] = [];
			const onRunDueError = vi.fn();
			const runJob = vi.fn(async (job: AgentCronJob): Promise<undefined> => {
				ran.push(job.prompt);
			});
			const scheduler = new AgentCronScheduler(store, { runJob, onRunDueError });
			const advance = async (seconds: number) => {
				for (let elapsed = 0; elapsed < seconds; elapsed += 10) {
					await vi.advanceTimersByTimeAsync(10_000);
					await waitForCronJobsStateLocks();
				}
			};
			const jobState = (id: string) => {
				const job = store.list().find(({ prompt }) => prompt === id);
				return [job?.status, job?.runCount];
			};
			return { store, scheduler, broken, ran, runJob, onRunDueError, advance, jobState };
		};

		it("runs the due jobs of other sessions while one result cannot be saved", async () => {
			const { scheduler, broken, ran, runJob, onRunDueError, advance, jobState } = await setup({
				a: "in 1m",
				b: "in 3m",
				c: "in 4m",
			});
			runJob.mockImplementationOnce(async (job) => {
				ran.push(job.prompt);
				broken.add("a");
			});
			scheduler.start();
			await advance(60);
			expect(ran).toEqual(["a"]);
			await advance(180);
			expect(ran).toEqual(["a", "b", "c"]);
			expect([jobState("a"), jobState("b"), jobState("c")]).toEqual([
				["active", 0],
				["completed", 1],
				["completed", 1],
			]);
			// The first failure, then one report for each 30 seconds.
			expect(onRunDueError.mock.calls.map(([error]) => (error as Error).message)).toEqual(
				Array(7).fill("disk full"),
			);
			broken.clear();
			await advance(30);
			expect(jobState("a")).toEqual(["completed", 1]);
			expect(onRunDueError).toHaveBeenCalledTimes(7);
			expect(ran).toEqual(["a", "b", "c"]);
			scheduler.stop();
		});

		it("saves the result 30 seconds later when a check that was already running ends after the failure", async () => {
			const { store, scheduler, advance, jobState } = await setup({ a: "in 1m" });
			const saving = createDeferred<void>();
			const checking = createDeferred<void>();
			vi.spyOn(store, "recordDispatchResult").mockImplementationOnce(async () => {
				await saving.promise;
				throw new Error("disk full");
			});
			scheduler.start();
			await advance(60);
			const claimDue = store.claimDue.bind(store);
			vi.spyOn(store, "claimDue").mockImplementationOnce(async (...args) => {
				await checking.promise;
				return claimDue(...args);
			});
			scheduler.wake();
			await vi.advanceTimersByTimeAsync(0);
			saving.resolve();
			await vi.advanceTimersByTimeAsync(0);
			checking.resolve();
			await waitForCronJobsStateLocks();
			await advance(20);
			expect(jobState("a")).toEqual(["active", 0]);
			await advance(10);
			expect(jobState("a")).toEqual(["completed", 1]);
			scheduler.stop();
		});

		it.each([
			["ends the retries when one fails after a stop", true, 1, ["active", 0]],
			["saves the other results when a retry succeeds after a stop", false, 3, ["completed", 1]],
		] as const)("%s", async (_title, fails, attempts, state) => {
			const { store, scheduler, broken, runJob, advance, jobState } = await setup({
				a: "in 1m",
				b: "in 1m",
				c: "in 1m",
			});
			runJob.mockImplementation(async (job) => {
				broken.add(job.prompt);
			});
			scheduler.start();
			await advance(60);
			broken.clear();
			const save = store.recordDispatchResult.bind(store);
			const record = vi.spyOn(store, "recordDispatchResult").mockImplementation(async (id, result) => {
				scheduler.stop();
				if (fails) throw new Error("locked");
				return save(id, result);
			});
			await advance(30);
			expect(record).toHaveBeenCalledTimes(attempts);
			expect(["a", "b", "c"].map(jobState)).toEqual([state, state, state]);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("saves another result while an earlier one still cannot be saved", async () => {
			const { scheduler, broken, runJob, advance, jobState } = await setup({ a: "in 1m", b: "in 1m" });
			runJob.mockImplementation(async (job) => {
				broken.add(job.prompt);
			});
			scheduler.start();
			await advance(60);
			expect([jobState("a"), jobState("b")]).toEqual([
				["active", 0],
				["active", 0],
			]);
			broken.delete("b");
			await advance(30);
			expect([jobState("a"), jobState("b")]).toEqual([
				["active", 0],
				["completed", 1],
			]);
			scheduler.stop();
		});

		it("does not retry a result in the check during which its save failed", async () => {
			const { store, scheduler, runJob, advance, jobState } = await setup({ a: "in 1m", b: "in 1m" });
			const slow = createDeferred<void>();
			const retry = createDeferred<void>();
			runJob.mockImplementation(async (job) => {
				if (job.prompt === "b") await slow.promise;
			});
			const save = store.recordDispatchResult.bind(store);
			const record = vi.spyOn(store, "recordDispatchResult").mockRejectedValueOnce(new Error("locked"));
			scheduler.start();
			await advance(60);
			record.mockImplementationOnce(async () => {
				await retry.promise;
				throw new Error("locked");
			});
			await advance(30);
			expect(record).toHaveBeenCalledTimes(2);
			record.mockRejectedValueOnce(new Error("locked"));
			slow.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(record).toHaveBeenCalledTimes(3);
			record.mockImplementation(save);
			retry.resolve();
			await vi.advanceTimersByTimeAsync(0);
			await waitForCronJobsStateLocks();
			expect(record).toHaveBeenCalledTimes(3);
			await advance(30);
			expect([jobState("a"), jobState("b")]).toEqual([
				["completed", 1],
				["completed", 1],
			]);
			scheduler.stop();
		});

		it("runs a job on time that is due less than 30 seconds after a failed retry", async () => {
			const { scheduler, broken, ran, runJob, advance } = await setup({ a: "every 40s", b: "in 2m" });
			runJob.mockImplementation(async (job) => {
				ran.push(job.prompt);
				if (job.prompt === "a") broken.add("a");
			});
			scheduler.start();
			// The save fails at 40 seconds, and its retries at 70 and 100 seconds.
			await advance(110);
			expect(ran).toEqual(["a"]);
			await advance(10);
			expect(ran).toEqual(["a", "b"]);
			scheduler.stop();
		});

		it("saves the result after the scheduler was stopped during the run and started again", async () => {
			const { store, scheduler, runJob, advance, jobState } = await setup({ a: "in 1m" });
			const running = createDeferred<undefined>();
			runJob.mockImplementationOnce(() => running.promise);
			vi.spyOn(store, "recordDispatchResult").mockRejectedValueOnce(new Error("disk full"));
			scheduler.start();
			await advance(60);
			scheduler.stop();
			running.resolve(undefined);
			await vi.advanceTimersByTimeAsync(0);
			expect(vi.getTimerCount()).toBe(0);
			expect(jobState("a")).toEqual(["active", 0]);
			scheduler.start();
			await advance(30);
			expect(jobState("a")).toEqual(["completed", 1]);
			scheduler.stop();
		});

		it("keeps the retry time of an earlier result when a second run of the same batch cannot be saved", async () => {
			const { scheduler, broken, runJob, advance, jobState } = await setup({ a: "in 1m", b: "in 1m" });
			const slow = createDeferred<void>();
			runJob.mockImplementation(async (job) => {
				if (job.prompt === "b") await slow.promise;
				broken.add(job.prompt);
			});
			scheduler.start();
			await advance(80);
			slow.resolve();
			await vi.advanceTimersByTimeAsync(0);
			await waitForCronJobsStateLocks();
			expect([jobState("a"), jobState("b")]).toEqual([
				["active", 0],
				["active", 0],
			]);
			broken.clear();
			// 30 seconds after the first failure, 10 seconds after the second.
			await advance(10);
			expect([jobState("a"), jobState("b")]).toEqual([
				["completed", 1],
				["completed", 1],
			]);
			scheduler.stop();
		});

		it.each([
			["retries within 30 seconds without a timer", undefined, 30, ["a", "b"], ["completed", 1]],
			["retries within 30 seconds", "in 1h", 30, ["a", "b"], ["completed", 1]],
			["keeps the next job on time", "in 2m", 10, ["a", "b", "c"], ["completed", 1]],
		] as const)(
			"%s when the job files cannot be read as a later save fails",
			async (_title, next, wait, runs, state) => {
				const { store, scheduler, broken, ran, runJob, advance, jobState } = await setup({
					a: "in 1m",
					b: "in 1m",
					...(next && { c: next }),
				});
				const slow = createDeferred<void>();
				runJob.mockImplementation(async (job) => {
					ran.push(job.prompt);
					if (job.prompt === "b") await slow.promise;
					if (job.prompt !== "c") broken.add(job.prompt);
				});
				scheduler.start();
				await advance(60);
				broken.clear();
				await advance(50);
				expect(jobState("a")).toEqual(["completed", 1]);
				expect(vi.getTimerCount()).toBe(next ? 1 : 0);
				const unreadable = vi.spyOn(store, "nextActiveRunAt").mockImplementation(() => {
					throw new Error("unreadable");
				});
				slow.resolve();
				await vi.advanceTimersByTimeAsync(0);
				await waitForCronJobsStateLocks();
				unreadable.mockRestore();
				expect(jobState("b")).toEqual(["active", 0]);
				broken.clear();
				await advance(wait);
				expect(ran).toEqual(runs);
				expect(jobState("b")).toEqual(state);
				scheduler.stop();
			},
		);

		it("keeps a repeating job due while its last result cannot be saved, without checking in a loop", async () => {
			const { store, scheduler, ran, advance } = await setup({ a: "every 1m", b: "in 2m" });
			const claims = vi.spyOn(store, "claimDue");
			const save = store.recordDispatchResult.bind(store);
			let locked = true;
			let firstRun: string | undefined;
			// Only the first run's result fails; its file can still be written, as after a lock conflict.
			vi.spyOn(store, "recordDispatchResult").mockImplementation(async (id, result) => {
				firstRun ??= id;
				if (locked && id === firstRun) throw new Error("locked");
				return save(id, result);
			});
			scheduler.start();
			await advance(60);
			expect(ran).toEqual(["a"]);
			await advance(120);
			expect(ran).toEqual(["a", "b"]);
			// At 0, 60, 90, 120, 150 and 180 seconds.
			expect(claims).toHaveBeenCalledTimes(6);
			locked = false;
			await advance(30);
			expect(ran).toEqual(["a", "b", "a"]);
			const job = store.list().find(({ prompt }) => prompt === "a");
			expect(job?.runCount).toBe(2);
			expect(job).not.toHaveProperty("lastSkippedAt");
			scheduler.stop();
		});
	});
});

describe("shouldDeferHeartbeatCronJob", () => {
	const baseJob: AgentCronJob = {
		id: "job-1",
		status: "active",
		activeSessionId: "active-1",
		sessionId: "session-1",
		sessionFile: "/tmp/session.jsonl",
		cwd: "/tmp/project",
		prompt: "check progress",
		schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
		createdAt: "2026-01-01T12:34:00.000Z",
		updatedAt: "2026-01-01T12:34:00.000Z",
		nextRunAt: "2026-01-01T12:39:00.000Z",
		runCount: 0,
	};

	it("defers follow-up heartbeats while the target session is working", () => {
		for (const source of ["heartbeat", "rlm_heartbeat"] as const) {
			const job = { ...baseJob, source, deliveryMode: "follow_up" as const };

			expect(
				shouldDeferHeartbeatCronJob(job, {
					isStreaming: true,
					isBashRunning: false,
					hasPendingSessionWork: false,
					unfinishedActionCount: 0,
				}),
			).toBe(true);
			expect(
				shouldDeferHeartbeatCronJob(job, {
					isStreaming: false,
					isBashRunning: true,
					hasPendingSessionWork: false,
					unfinishedActionCount: 0,
				}),
			).toBe(true);
			expect(
				shouldDeferHeartbeatCronJob(job, {
					isStreaming: false,
					isBashRunning: false,
					hasPendingSessionWork: false,
					unfinishedActionCount: 1,
				}),
			).toBe(true);
		}
	});

	it("lets steer heartbeats interrupt a plain streaming turn", () => {
		for (const source of ["heartbeat", "rlm_heartbeat"] as const) {
			// Default (undefined) delivery mode is steer.
			for (const job of [
				{ ...baseJob, source },
				{ ...baseJob, source, deliveryMode: "steer" as const },
			]) {
				expect(
					shouldDeferHeartbeatCronJob(job, {
						isStreaming: true,
						isBashRunning: false,
						hasPendingSessionWork: false,
						unfinishedActionCount: 1,
					}),
				).toBe(false);
			}
		}
	});

	it("defers steer heartbeats when delivering would be unsafe or would stack work", () => {
		const job = { ...baseJob, source: "heartbeat" as const, deliveryMode: "steer" as const };

		expect(
			shouldDeferHeartbeatCronJob(job, {
				isStreaming: true,
				isCompacting: true,
				isBashRunning: false,
				hasPendingSessionWork: false,
				unfinishedActionCount: 0,
			}),
		).toBe(true);
		expect(
			shouldDeferHeartbeatCronJob(job, {
				isStreaming: false,
				isBashRunning: true,
				hasPendingSessionWork: false,
				unfinishedActionCount: 0,
			}),
		).toBe(true);
		expect(
			shouldDeferHeartbeatCronJob(job, {
				isStreaming: false,
				isBashRunning: false,
				hasPendingSessionWork: false,
				unfinishedActionCount: 1,
			}),
		).toBe(true);
		expect(
			shouldDeferHeartbeatCronJob(job, {
				isStreaming: false,
				isRetrying: true,
				isBashRunning: false,
				hasPendingSessionWork: false,
				unfinishedActionCount: 0,
			}),
		).toBe(true);
		expect(
			shouldDeferHeartbeatCronJob(job, {
				isStreaming: true,
				isBashRunning: false,
				hasPendingSessionWork: true,
				unfinishedActionCount: 2,
			}),
		).toBe(true);
	});

	it("allows heartbeats when the target session is idle", () => {
		expect(
			shouldDeferHeartbeatCronJob(
				{ ...baseJob, source: "heartbeat" },
				{ isStreaming: false, isBashRunning: false, hasPendingSessionWork: false, unfinishedActionCount: 0 },
			),
		).toBe(false);
	});

	it("does not defer ordinary cron jobs", () => {
		expect(
			shouldDeferHeartbeatCronJob(
				{ ...baseJob, source: "cron" },
				{ isStreaming: true, isBashRunning: true, hasPendingSessionWork: true, unfinishedActionCount: 2 },
			),
		).toBe(false);
	});
});

describe("heartbeat delivery mode", () => {
	it("normalizes valid delivery modes and rejects invalid ones", () => {
		expect(normalizeHeartbeatDeliveryMode(undefined)).toBeUndefined();
		expect(normalizeHeartbeatDeliveryMode(null)).toBeUndefined();
		expect(normalizeHeartbeatDeliveryMode("steer")).toBe("steer");
		expect(normalizeHeartbeatDeliveryMode("follow_up")).toBe("follow_up");
		expect(() => normalizeHeartbeatDeliveryMode("followup")).toThrow(
			'Heartbeat delivery mode must be "steer" or "follow_up"',
		);
	});

	it("resolves delivery mode to a streaming behavior, defaulting to steer", () => {
		expect(resolveHeartbeatStreamingBehavior(undefined)).toBe("steer");
		expect(resolveHeartbeatStreamingBehavior("steer")).toBe("steer");
		expect(resolveHeartbeatStreamingBehavior("follow_up")).toBe("followUp");
	});
});

function makeStorePath(tempDirs: string[]): string {
	const dir = makeTempDir(tempDirs);
	return join(dir, "cron-jobs.json");
}

function makeTempDir(tempDirs: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "prime-agent-cron-"));
	tempDirs.push(dir);
	return dir;
}

// Data-loss guard folded in from the deleted ENG-4519 one-off regression file:
// a due heartbeat must never resurrect a session the user archived or deleted.
describe("AgentCronScheduler session resurrection guard (ENG-4519)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	interface CronDaemonInternals {
		cronStore: AgentCronJobStore;
		cronScheduler: AgentCronScheduler;
		sessions: Map<string, ActiveSessionState>;
	}

	async function createDueHeartbeatDaemon(options: {
		sessionId: (harness: Harness) => string;
		sessionFile: (harness: Harness) => string;
		persistStates?: readonly ("active" | "archived")[];
	}): Promise<{
		harness: Harness;
		internals: CronDaemonInternals;
		createRuntime: ReturnType<typeof vi.fn>;
		jobId: string;
	}> {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		for (const status of options.persistStates ?? []) {
			harness.sessionManager.appendSessionState({ status });
		}
		const createRuntime = vi.fn<CreateAgentSessionRuntimeFactory>(async () => {
			throw new Error("unreachable sessions must not be reopened");
		});
		const daemon = new AgentDaemon(join(harness.tempDir, "daemon.sock"), {
			defaultSessionConfig: {
				agentDir: harness.tempDir,
				cwd: harness.tempDir,
				sessionDir: join(harness.tempDir, "sessions"),
			},
			createRuntime,
		});
		const internals = daemon as unknown as CronDaemonInternals;
		const job = await internals.cronStore.createHeartbeat({
			activeSessionId: "old-active",
			sessionId: options.sessionId(harness),
			sessionFile: options.sessionFile(harness),
			cwd: harness.tempDir,
			scheduleText: "every 10s",
			prompt: "continue scheduled work",
			now: new Date(Date.now() - 20_000),
		});
		return { harness, internals, createRuntime, jobId: job.id };
	}

	it("cancels legacy jobs instead of reopening an archived session", async () => {
		const { harness, internals, createRuntime, jobId } = await createDueHeartbeatDaemon({
			sessionId: (h) => h.session.sessionId,
			sessionFile: (h) => h.session.sessionFile!,
			persistStates: ["active", "archived"],
		});
		const pausedHeartbeat = await internals.cronStore.createRlmHeartbeat({
			activeSessionId: "old-active",
			sessionId: harness.session.sessionId,
			sessionFile: harness.session.sessionFile!,
			cwd: harness.tempDir,
			scheduleText: "every 1m",
			prompt: "check internal work",
			now: new Date(),
		});
		await internals.cronStore.updateRlmHeartbeat("old-active", pausedHeartbeat.id, { status: "pause" });

		await expect(internals.cronScheduler.runDue(new Date())).resolves.toBe(0);

		expect(createRuntime).not.toHaveBeenCalled();
		expect(internals.sessions.size).toBe(0);
		for (const id of [jobId, pausedHeartbeat.id]) {
			expect(internals.cronStore.list().find((job) => job.id === id)).toMatchObject({ status: "cancelled" });
		}
	});

	it("cancels a job without recreating its deleted session file", async () => {
		const deletedSessionFile = (harness: Harness) => join(harness.tempDir, "sessions", "deleted-session.jsonl");
		const { harness, internals, createRuntime, jobId } = await createDueHeartbeatDaemon({
			sessionId: () => "deleted-session",
			sessionFile: deletedSessionFile,
		});

		await expect(internals.cronScheduler.runDue(new Date())).resolves.toBe(0);

		expect(createRuntime).not.toHaveBeenCalled();
		expect(existsSync(deletedSessionFile(harness))).toBe(false);
		expect(internals.sessions.size).toBe(0);
		expect(internals.cronStore.list().find((job) => job.id === jobId)).toMatchObject({ status: "cancelled" });
	});
});

describe("AgentCronJobStore mutation locks", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	const holdLock = (path: string) => lock(path, { realpath: false, lockfilePath: `${path}.lock`, stale: 30_000 });

	it("locks only the path a mutation writes", async () => {
		const root = makeTempDir(tempDirs);
		const store = AgentCronJobStore.forSessionArtifacts();
		const seed = async (sessionId: string) => {
			mkdirSync(join(root, "artifacts", sessionId), { recursive: true });
			store.registerSessionArtifact(sessionId, join(root, "artifacts", sessionId));
			return store.create({
				activeSessionId: `active-${sessionId.split("-")[1]}`,
				sessionId,
				sessionFile: `/tmp/${sessionId}.jsonl`,
				cwd: "/tmp/project",
				scheduleText: "every 5m",
				prompt: sessionId,
			});
		};
		const first = await seed("session-1");
		await Promise.all([seed("session-2"), seed("session-3")]);
		const held = await Promise.all(
			["session-2", "session-3"].map((sessionId) =>
				holdLock(join(root, "artifacts", sessionId, SESSION_SCHEDULED_JOBS_FILENAME)),
			),
		);
		try {
			await store.cancel(first.id);
			expect(store.list().find((job) => job.id === first.id)?.status).toBe("cancelled");
			expect(store.list().find((job) => job.id !== first.id)?.status).toBe("active");
		} finally {
			await Promise.all(held.map((release) => release()));
		}
	});

	it("retries a contended lock without blocking the event loop and fsyncs once per write", async () => {
		vi.useFakeTimers();
		try {
			const root = makeTempDir(tempDirs);
			const store = new AgentCronJobStore(join(root, "cron-jobs.json"));
			const writeFileAtomicSync = vi.spyOn(atomicFile, "writeFileAtomicSync");
			const job = await store.create({
				activeSessionId: "active-1",
				sessionId: "session-1",
				sessionFile: "/tmp/session.jsonl",
				cwd: "/tmp/project",
				scheduleText: "every 5m",
				prompt: "contended",
			});
			const held = await holdLock(join(root, "cron-jobs.json"));
			let settled = false;
			const cancelling = store.cancel(job.id).finally(() => (settled = true));
			await held();
			await vi.advanceTimersByTimeAsync(0);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(50);
			await expect(cancelling).resolves.toMatchObject({ id: job.id, status: "cancelled" });
			for (const options of writeFileAtomicSync.mock.calls.map((call) => call[2])) {
				expect(options).toMatchObject({ fsync: true, mode: 0o600 });
				expect(options).not.toHaveProperty("fsyncDir");
			}
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("peterkc/prime-agent#533: scheduled jobs of a deleted session", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function fixture() {
		const root = makeTempDir(tempDirs);
		const store = AgentCronJobStore.forSessionArtifacts();
		const session = (id: string) => {
			const folder = join(root, "session-artifacts", id);
			store.registerSessionArtifact(id, folder);
			const heartbeat = {
				activeSessionId: `active-${id}`,
				sessionId: id,
				sessionFile: join(root, "sessions", `${id}.jsonl`),
				cwd: root,
				scheduleText: "every 5m",
				prompt: "check",
				now: start,
			};
			return { folder, heartbeat, remove: () => rmSync(folder, { recursive: true, force: true }) };
		};
		return { store, session, deleted: session("deleted"), kept: session("kept") };
	}

	/** Deletes the folder during its next save, after the read under the lock. */
	function removeDuringSave({ folder, remove }: { folder: string; remove: () => void }) {
		const write = atomicFile.writeFileAtomicSync;
		vi.spyOn(atomicFile, "writeFileAtomicSync").mockImplementation((path, ...rest) => {
			if (path.startsWith(folder)) remove();
			write(path, ...rest);
		});
	}

	const realMkdir = lockFs.mkdir;

	/** Runs `action` after the next lock request has started, before the lock is taken. */
	function onNextLock(action: () => Promise<void>) {
		vi.spyOn(lockFs, "mkdir").mockImplementationOnce(((path: string, callback: (error: Error | null) => void) => {
			void action().then(() => realMkdir(path, callback), callback);
		}) as typeof lockFs.mkdir);
	}

	it("creates a folder only for the first job, not when no job changes", async () => {
		const { store, deleted, kept } = fixture();
		await store.createHeartbeat(deleted.heartbeat);
		const job = await store.createHeartbeat(kept.heartbeat);
		deleted.remove();

		await store.clearHeartbeat("unknown");
		await store.claimDue(new Date(0));
		expect(existsSync(deleted.folder)).toBe(false);
		expect(store.list().map(({ id }) => id)).toEqual([job.id]);
	});

	it.each(["before the lock", "under the lock"])("drops a job change when the folder goes %s", async (moment) => {
		const { store, deleted } = fixture();
		await store.createHeartbeat(deleted.heartbeat);
		const now = new Date(start);
		if (moment === "under the lock") removeDuringSave(deleted);
		else {
			// The store formats the time after its first read, before it takes the lock.
			vi.spyOn(now, "toISOString").mockImplementationOnce(() => {
				deleted.remove();
				return start.toISOString();
			});
		}
		await store.clearHeartbeat("active-deleted", now);
		expect(existsSync(deleted.folder)).toBe(false);
		expect(store.list()).toEqual([]);
	});

	it("does not start a due job when the folder goes under the lock", async () => {
		const { store, deleted, kept } = fixture();
		await store.createHeartbeat(deleted.heartbeat);
		const job = await store.createHeartbeat(kept.heartbeat);
		removeDuringSave(deleted);
		expect((await store.claimDue()).map((dispatch) => dispatch.job.id)).toEqual([job.id]);
		expect(existsSync(deleted.folder)).toBe(false);
	});

	it("refuses a new job when the folder goes under the lock, also after earlier jobs", async () => {
		const { store, deleted } = fixture();
		await store.createHeartbeat(deleted.heartbeat);
		removeDuringSave(deleted);
		await expect(store.create(deleted.heartbeat)).rejects.toThrow("its folder was deleted");
		expect(existsSync(deleted.folder)).toBe(false);
	});

	it.each([
		["before the lock", "changed concurrently"],
		["during the save", "its folder was deleted"],
	])("keeps a job in its session when the folder it moves to goes %s", async (moment, error) => {
		// The old session is registered first, so only the save order protects its job.
		const { store, deleted: source, kept: target } = fixture();
		// The target has a job of its own, so the move does not create its folder.
		await store.createHeartbeat({ ...target.heartbeat, activeSessionId: "other" });
		const job = await store.createHeartbeat(source.heartbeat);
		if (moment === "during the save") removeDuringSave(target);
		else {
			const mkdir = lockFs.mkdir;
			vi.spyOn(lockFs, "mkdir").mockImplementationOnce(((path: string, callback: (error: Error | null) => void) => {
				target.remove();
				mkdir(path, callback);
			}) as typeof lockFs.mkdir);
		}
		await expect(
			store.rebindSessionJobs({ ...target.heartbeat, activeSessionId: source.heartbeat.activeSessionId }),
		).rejects.toThrow(error);
		expect(store.list()).toMatchObject([{ id: job.id, sessionId: "deleted" }]);
	});

	it.each([
		["result", "stays"],
		["result", "is deleted"],
		["recovery", "stays"],
		["recovery", "is deleted"],
	])("saves the %s of a run whose job moves before the lock and whose old session %s (#706)", async (kind, end) => {
		const { store, deleted: source, kept: target } = fixture();
		const job = await store.createHeartbeat(source.heartbeat);
		const [dispatch] = await store.claimDue(new Date(start.getTime() + 300_000));
		const onChange = vi.fn();
		store.onHeartbeatChange(onChange);
		onNextLock(async () => {
			await store.rebindSessionJobs({ ...target.heartbeat, activeSessionId: source.heartbeat.activeSessionId });
			if (end === "is deleted") source.remove();
		});
		if (kind === "result") {
			expect(await store.recordDispatchResult(dispatch.id, { outcome: "ran" })).toMatchObject({ runCount: 1 });
		} else {
			expect(await store.recoverInterruptedDispatchesById([dispatch.id])).toMatchObject([{ id: job.id }]);
		}
		// Only the move changes the heartbeat list.
		expect(onChange).toHaveBeenCalledOnce();
		expect(store.getClaimedJob(job.id)).toBeUndefined();
		expect(store.list()).toMatchObject([{ id: job.id, sessionId: "kept", status: "active" }]);
		expect(await store.claimDue(new Date(start.getTime() + 86_400_000))).toHaveLength(1);
	});

	it("recovers every interrupted run when one job of a shared file moves before the lock (#706)", async () => {
		const { store, deleted: source, kept: target } = fixture();
		await store.createHeartbeat(source.heartbeat);
		await store.createHeartbeat({ ...source.heartbeat, activeSessionId: "other" });
		const claims = await store.claimDue(new Date(start.getTime() + 300_000));
		onNextLock(async () => {
			await store.rebindSessionJobs({ ...target.heartbeat, activeSessionId: source.heartbeat.activeSessionId });
		});
		expect(await store.recoverInterruptedDispatches()).toHaveLength(2);
		expect(claims.map(({ job }) => store.getClaimedJob(job.id))).toEqual([undefined, undefined]);
	});

	it("lists its own claim from the save until the result is saved (#684)", async () => {
		const { store, deleted: source } = fixture();
		const job = await store.createHeartbeat(source.heartbeat);
		const due = new Date(start.getTime() + 300_000);
		const internals = store as unknown as {
			writeState(path: string, state: unknown): boolean;
			ownDispatchIds: Set<string>;
		};
		const write = internals.writeState.bind(store);
		const save = vi.spyOn(internals, "writeState");
		save.mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		await expect(store.claimDue(due)).rejects.toThrow("disk full");
		expect(internals.ownDispatchIds.size).toBe(0);

		const afterSave: string[][] = [];
		save.mockImplementationOnce((path, state) => {
			// The first moment at which other code, such as the restart check, can run after the save.
			queueMicrotask(() => afterSave.push(store.listClaimed().map(({ id }) => id)));
			return write(path, state);
		});
		const [dispatch] = await store.claimDue(due);
		expect(afterSave).toEqual([[job.id]]);
		expect(store.listClaimed()).toMatchObject([{ id: job.id }]);

		await store.recordDispatchResult(dispatch!.id, { outcome: "ran" });
		expect(store.listClaimed()).toEqual([]);
		expect(internals.ownDispatchIds.size).toBe(0);
	});

	it("leaves a new run alone when recovery looks again for a moved one (#706)", async () => {
		const { store, deleted: source, kept: target } = fixture();
		const old = await store.createHeartbeat(source.heartbeat);
		const due = new Date(start.getTime() + 300_000);
		await store.claimDue(due);
		let live = "";
		onNextLock(async () => {
			await store.rebindSessionJobs({ ...target.heartbeat, activeSessionId: source.heartbeat.activeSessionId });
			live = (await store.createHeartbeat({ ...target.heartbeat, activeSessionId: "live" })).id;
			await store.claimDue(due);
		});
		await store.recoverInterruptedDispatches();
		expect(store.getClaimedJob(old.id)).toBeUndefined();
		expect(store.getClaimedJob(live)).toMatchObject({ id: live });
	});

	it.each([
		["had no folder", "again"],
		["was not registered", "later"],
	])("reports a second move to a session that %s, and saves the result on retry (#706)", async (state, id) => {
		const { store, session, deleted: source, kept: target } = fixture();
		const last = state === "had no folder" ? session(id) : undefined;
		const job = await store.createHeartbeat(source.heartbeat);
		const [dispatch] = await store.claimDue(new Date(start.getTime() + 300_000));
		const moveTo = ({ heartbeat }: { heartbeat: typeof source.heartbeat }) =>
			store.rebindSessionJobs({ ...heartbeat, activeSessionId: source.heartbeat.activeSessionId });
		onNextLock(async () => {
			await moveTo(target);
			const secondMove = () =>
				onNextLock(async () => {
					await moveTo(last ?? session(id));
				});
			// The second pass locks in name order: "again" fails without a folder, then "deleted" is next.
			if (last) onNextLock(async () => secondMove());
			else secondMove();
		});
		await expect(store.recordDispatchResult(dispatch.id, { outcome: "ran" })).rejects.toThrow("changed concurrently");
		expect(await store.recordDispatchResult(dispatch.id, { outcome: "ran" })).toMatchObject({
			id: job.id,
			sessionId: id,
		});
		expect(store.getClaimedJob(job.id)).toBeUndefined();
	});

	it("locks no other session for the result of a job cancelled during its run (#706)", async () => {
		const { store, deleted: other, kept } = fixture();
		await store.createHeartbeat(other.heartbeat);
		const job = await store.createHeartbeat({ ...kept.heartbeat, now: new Date(start.getTime() - 60_000) });
		const [dispatch] = await store.claimDue(new Date(start.getTime() + 240_000));
		await store.cancel(job.id);
		const mkdir = vi.spyOn(lockFs, "mkdir");
		await store.recordDispatchResult(dispatch.id, { outcome: "ran" });
		expect(mkdir.mock.calls.map(([path]) => String(path).startsWith(kept.folder))).toEqual([true]);
		expect(store.list().find(({ id }) => id === job.id)).toMatchObject({ status: "cancelled", runCount: 0 });
	});

	it("recovers a moved run although the same pass recovers one that the scan missed (#706)", async () => {
		const { store, deleted: source, kept: target } = fixture();
		const moved = await store.createHeartbeat(source.heartbeat);
		const due = new Date(start.getTime() + 300_000);
		await store.claimDue(due);
		let missed = "";
		onNextLock(async () => {
			await store.rebindSessionJobs({ ...target.heartbeat, activeSessionId: source.heartbeat.activeSessionId });
			// Claimed after the scan, in the file that the first pass is about to lock.
			missed = (await store.createHeartbeat({ ...source.heartbeat, activeSessionId: "missed" })).id;
			await store.claimDue(due);
		});
		await store.recoverInterruptedDispatches();
		expect([moved.id, missed].map((id) => store.getClaimedJob(id))).toEqual([undefined, undefined]);
	});

	it("#711 leaves a run alone that another process started before a failed recovery is retried", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { store, deleted: source, kept: target } = fixture();
		const due = new Date(start.getTime() + 300_000);
		const moved = await store.createHeartbeat(source.heartbeat);
		const stayed = await store.createHeartbeat({ ...source.heartbeat, activeSessionId: "stayed" });
		await store.claimDue(due);
		const scheduler = new AgentCronScheduler(store, { now: () => due, runJob: vi.fn() });
		scheduler.start();
		try {
			onNextLock(async () => {
				await store.rebindSessionJobs({ ...target.heartbeat, activeSessionId: source.heartbeat.activeSessionId });
				// The first pass ends the run that stayed; the second pass fails.
				onNextLock(async () => onNextLock(() => Promise.reject(new Error("denied"))));
			});
			await expect(scheduler.runDue()).rejects.toThrow("denied");
			expect([moved.id, stayed.id].map((id) => store.getClaimedJob(id)?.id)).toEqual([moved.id, undefined]);

			const other = AgentCronJobStore.forSessionArtifacts();
			other.registerSessionArtifact("kept", target.folder);
			const fresh = await other.create({ ...target.heartbeat, scheduleText: "in 1m", now: due });
			await other.claimDue(new Date(due.getTime() + 60_000));
			await scheduler.runDue();
			expect(store.getClaimedJob(moved.id)).toBeUndefined();
			expect(store.getClaimedJob(fresh.id)).toMatchObject({ id: fresh.id, status: "active" });
		} finally {
			scheduler.stop();
			vi.useRealTimers();
		}
	});

	it("sends only the notice of the move when recovery also ends another heartbeat (#710)", async () => {
		const { store, deleted: source, kept: target } = fixture();
		await store.createHeartbeat(source.heartbeat);
		await store.createHeartbeat({ ...source.heartbeat, activeSessionId: "stayed" });
		await store.claimDue(new Date(start.getTime() + 300_000));
		const onChange = vi.fn();
		store.onHeartbeatChange(onChange);
		onNextLock(async () => {
			await store.rebindSessionJobs({ ...target.heartbeat, activeSessionId: source.heartbeat.activeSessionId });
		});
		expect(await store.recoverInterruptedDispatches()).toHaveLength(2);
		expect(onChange).toHaveBeenCalledOnce();
	});

	it("saves a run result although its job tries to move before every lock (#706)", async () => {
		const { store, deleted: source, kept: target } = fixture();
		const job = await store.createHeartbeat(source.heartbeat);
		const [dispatch] = await store.claimDue(new Date(start.getTime() + 300_000));
		const mkdir = lockFs.mkdir;
		let locks = 0;
		let moving = false;
		vi.spyOn(lockFs, "mkdir").mockImplementation(((path: string, callback: (error: Error | null) => void) => {
			if (moving) return mkdir(path, callback);
			if (++locks > 10) return callback(Object.assign(new Error("no end"), { code: "EIO" }));
			moving = true;
			// Move away from the file that is about to be locked. A lock that is already held refuses the move.
			const to = path.startsWith(source.folder) ? target : source;
			const move = store.rebindSessionJobs({ ...to.heartbeat, activeSessionId: source.heartbeat.activeSessionId });
			void move
				.catch(() => undefined)
				.then(() => {
					moving = false;
					mkdir(path, callback);
				});
		}) as typeof lockFs.mkdir);
		expect(await store.recordDispatchResult(dispatch.id, { outcome: "ran" })).toMatchObject({
			id: job.id,
			runCount: 1,
		});
		expect(store.getClaimedJob(job.id)).toBeUndefined();
	});

	it("recovers a run that the first scan missed during a move between processes (#706)", async () => {
		const { store, kept } = fixture();
		const job = await store.createHeartbeat(kept.heartbeat);
		await store.claimDue(new Date(start.getTime() + 300_000));
		// Another process moved the run from a file not yet read to one already read.
		vi.spyOn(store as unknown as { readStates(): unknown[] }, "readStates").mockReturnValueOnce([]);
		expect(await store.recoverInterruptedDispatches()).toMatchObject([{ id: job.id }]);
		expect(store.getClaimedJob(job.id)).toBeUndefined();
	});

	it("saves no run result when its dispatch ends before the lock (#706)", async () => {
		const { store, kept } = fixture();
		await store.createHeartbeat(kept.heartbeat);
		const [dispatch] = await store.claimDue(new Date(start.getTime() + 300_000));
		onNextLock(async () => {
			await store.recoverInterruptedDispatchesById([dispatch.id]);
		});
		expect(await store.recordDispatchResult(dispatch.id, { outcome: "ran" })).toBeUndefined();
		expect(store.list()).toMatchObject([{ runCount: 0 }]);
	});

	it.each(["session folders", "one file"])("reports a failed save with %s", async (mode) => {
		const { store: sessions, kept } = fixture();
		const folder = join(makeTempDir(tempDirs), "jobs");
		const store = mode === "one file" ? new AgentCronJobStore(join(folder, "jobs.json")) : sessions;
		await store.createHeartbeat(kept.heartbeat);
		const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
		vi.spyOn(atomicFile, "writeFileAtomicSync").mockImplementationOnce(() => {
			// In a session store, a missing folder means a deleted session; here only the single-file store loses it.
			if (mode === "one file") rmSync(folder, { recursive: true });
			throw missing;
		});
		await expect(store.claimDue(new Date(start.getTime() + 300_000))).rejects.toBe(missing);
	});

	it("reports a lock that another process removed, and keeps the job", async () => {
		const { store, kept } = fixture();
		const job = await store.createHeartbeat(kept.heartbeat);
		const mkdir = lockFs.mkdir;
		vi.spyOn(lockFs, "mkdir").mockImplementationOnce(((path: string, callback: (error: Error | null) => void) => {
			mkdir(path, (error) => {
				rmSync(path, { recursive: true });
				callback(error);
			});
		}) as typeof lockFs.mkdir);
		await expect(store.recordRunResult(job.id, {})).rejects.toMatchObject({ code: "ENOENT" });
		expect(await store.recordRunResult(job.id, {})).toMatchObject({ id: job.id, runCount: 1 });
	});
});

describe("scheduled-jobs lock at daemon exit (#381)", () => {
	const tempDirs: string[] = [];
	const heldSteps: Array<() => void> = [];
	const startedWork: Promise<unknown>[] = [];

	afterEach(async () => {
		// After a failed assertion, work still in progress must end before the real process.exit is back.
		for (const release of heldSteps.splice(0)) release();
		await Promise.allSettled(startedWork.splice(0));
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	interface ExitInternals {
		cronStore: AgentCronJobStore;
		cronScheduler: AgentCronScheduler;
		autoReloadScheduler: { stop(): Promise<void> };
		runCronJob(job: AgentCronJob): Promise<undefined>;
		shutdown(exitCode: number): Promise<never>;
	}

	function track<T>(work: Promise<T>): Promise<T> {
		startedWork.push(work);
		return work;
	}

	const shutDown = (daemon: ExitInternals) => track(expect(daemon.shutdown(0)).rejects.toThrow("process exit"));

	/** Holds the nth lock acquisition after its mkdir, before proper-lockfile has registered the lock. */
	function holdLockAcquisition(nth: number): { held: Promise<void>; release: () => void } {
		let markHeld = () => {};
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			markHeld = resolve;
		});
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		heldSteps.push(release);
		const mkdir = lockFs.mkdir;
		let acquisitions = 0;
		vi.spyOn(lockFs, "mkdir").mockImplementation(((path: string, callback: (error: Error | null) => void) => {
			mkdir(path, (error) => {
				if (error || ++acquisitions !== nth) return callback(error);
				markHeld();
				void released.then(() => callback(null));
			});
		}) as typeof lockFs.mkdir);
		return { held, release };
	}

	const settle = async () => {
		for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
	};

	const jobInput = (scheduleText: string) => ({
		activeSessionId: "active-1",
		sessionId: "session-1",
		sessionFile: "/tmp/session.jsonl",
		cwd: "/tmp/project",
		scheduleText,
		prompt: "scheduled work",
		now: new Date(Date.now() - 120_000),
	});

	async function exitFixture(scheduleText = "in 1m") {
		const root = makeTempDir(tempDirs);
		const daemon = new AgentDaemon(join(root, "daemon.sock"), {
			defaultSessionConfig: { agentDir: root, cwd: root },
			createRuntime: async () => {
				throw new Error("unexpected runtime creation");
			},
		}) as unknown as ExitInternals;
		const job = await daemon.cronStore.create(jobInput(scheduleText));
		const runJob = vi.spyOn(daemon, "runCronJob").mockResolvedValue(undefined);
		// A real exit never returns; throwing keeps shutdown from running on past it.
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			throw new Error("process exit");
		});
		return { daemon, job, runJob, exit, storePath: join(root, "cron-jobs.json") };
	}

	// The scheduler's lock acquisitions in order: startup recovery, claim, result write.
	it.each([
		["startup recovery", 1, 1],
		["a claim", 2, 1],
		["a result write", 3, 1],
		["a claim, with a second shutdown request", 2, 2],
	])("#381 exits only after the lock is released by %s", async (_name, nth, requests) => {
		const { daemon, exit, storePath } = await exitFixture();
		const probe = holdLockAcquisition(nth);
		daemon.cronScheduler.start();
		await probe.held;

		const shutdowns: Promise<void>[] = [];
		for (let request = 0; request < requests; request++) {
			shutdowns.push(shutDown(daemon));
			await settle();
		}
		expect(exit).not.toHaveBeenCalled();

		probe.release();
		await Promise.all(shutdowns);
		expect(exit).toHaveBeenCalledTimes(requests);
		expect(existsSync(`${storePath}.lock`)).toBe(false);
		await expect(new AgentCronJobStore(storePath).create(jobInput("every 5m"))).resolves.toBeDefined();
	});

	it.each([
		["a command write", (store: AgentCronJobStore) => store.create(jobInput("every 5m"))],
		[
			"the write that follows a recovery",
			(store: AgentCronJobStore) =>
				store.recoverInterruptedDispatches().then(() => store.create(jobInput("every 5m"))),
		],
	])("#381 exits only after %s outside the scheduler released its lock", async (_name, write) => {
		const { daemon, exit } = await exitFixture();
		let written = false;
		let writtenAtExit: boolean | undefined;
		exit.mockImplementation(() => {
			writtenAtExit = written;
			throw new Error("process exit");
		});
		const probe = holdLockAcquisition(1);
		const writing = track(
			write(daemon.cronStore).then(() => {
				written = true;
			}),
		);
		await probe.held;

		const shutdown = shutDown(daemon);
		await settle();
		expect(exit).not.toHaveBeenCalled();

		probe.release();
		await Promise.all([shutdown, writing]);
		expect(writtenAtExit).toBe(true);
	});

	it("#381 claims nothing once shutdown began, so the next start runs the job once", async () => {
		const { daemon, job, runJob, storePath } = await exitFixture();
		const probe = holdLockAcquisition(2);
		daemon.cronScheduler.start();
		await probe.held;
		// An active auto reload keeps shutdown waiting while the claim gets its lock.
		let endAutoReload = () => {};
		const autoReloadEnded = new Promise<void>((resolve) => {
			endAutoReload = resolve;
		});
		heldSteps.push(endAutoReload);
		vi.spyOn(daemon.autoReloadScheduler, "stop").mockReturnValue(autoReloadEnded);

		const shutdown = shutDown(daemon);
		probe.release();
		await waitForCronJobsStateLocks();

		const store = new AgentCronJobStore(storePath);
		expect(runJob).not.toHaveBeenCalled();
		expect(store.list()).toEqual([job]);

		endAutoReload();
		await shutdown;

		let markRecorded = () => {};
		const recorded = new Promise<void>((resolve) => {
			markRecorded = resolve;
		});
		const record = store.recordDispatchResult.bind(store);
		vi.spyOn(store, "recordDispatchResult").mockImplementation(async (...args) => {
			const updated = await record(...args);
			markRecorded();
			return updated;
		});
		const nextRunJob = vi.fn(async () => undefined);
		const next = new AgentCronScheduler(store, { runJob: nextRunJob });
		next.start();
		await recorded;
		next.stop();
		expect(store.list()[0]).toMatchObject({ status: "completed", runCount: 1 });
		expect(nextRunJob).toHaveBeenCalledOnce();
	});

	it("#381 does not delay the exit for a running job", async () => {
		const { daemon, runJob, exit } = await exitFixture();
		let markRunning = () => {};
		const running = new Promise<void>((resolve) => {
			markRunning = resolve;
		});
		runJob.mockImplementation(() => {
			markRunning();
			return new Promise<never>(() => {});
		});
		daemon.cronScheduler.start();
		await running;

		await expect(daemon.shutdown(0)).rejects.toThrow("process exit");

		expect(exit).toHaveBeenCalledExactlyOnceWith(0);
	});

	it("#381 exits at once when the scheduler is idle", async () => {
		const { daemon, exit } = await exitFixture("every 1h");
		await daemon.cronStore.cancel(daemon.cronStore.list()[0]!.id);
		daemon.cronScheduler.start();
		await waitForCronJobsStateLocks();

		await expect(daemon.shutdown(0)).rejects.toThrow("process exit");

		expect(exit).toHaveBeenCalledExactlyOnceWith(0);
	});
});
