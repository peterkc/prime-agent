import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionInput } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { HostRequestHandlers } from "../kernel/shared.ts";
import type { DaemonInput, HeartbeatActivity } from "./input.ts";
import type { SessionLease } from "./lease.ts";
import { quarantineFile, writeAtomic } from "./storage.ts";

const HEARTBEAT_PROMPT_CUSTOM_TYPE = "heartbeat_prompt";

const DELIVERY_MODE = Type.Union([Type.Literal("steer"), Type.Literal("follow_up")]);
const scheduleSchema = Type.Union([
	Type.Object({ kind: Type.Literal("interval"), expression: Type.String(), intervalMs: Type.Number() }),
	Type.Object({ kind: Type.Literal("cron"), expression: Type.String() }),
]);
const jobSchema = Type.Object({
	id: Type.String(),
	status: Type.Union([
		Type.Literal("active"),
		Type.Literal("paused"),
		Type.Literal("cancelled"),
		Type.Literal("completed"),
	]),
	source: Type.Literal("rlm_heartbeat"),
	runtimeKind: Type.Union([Type.Literal("top-level"), Type.Literal("subagent")]),
	deliveryMode: Type.Optional(DELIVERY_MODE),
	activeSessionId: Type.String(),
	sessionId: Type.String(),
	sessionFile: Type.String(),
	cwd: Type.String(),
	label: Type.Optional(Type.String()),
	prompt: Type.String(),
	schedule: scheduleSchema,
	createdAt: Type.String(),
	updatedAt: Type.String(),
	nextRunAt: Type.Optional(Type.String()),
	lastRunAt: Type.Optional(Type.String()),
	lastSkippedAt: Type.Optional(Type.String()),
	lastError: Type.Optional(Type.String()),
	runCount: Type.Integer({ minimum: 0 }),
});
const dispatchSchema = Type.Object({
	id: Type.String(),
	jobId: Type.String(),
	claimedAt: Type.String(),
	scheduledFor: Type.String(),
});
const stateSchema = Type.Object({ jobs: Type.Array(jobSchema), dispatches: Type.Array(dispatchSchema) });

type Job = Static<typeof jobSchema>;
type Schedule = Static<typeof scheduleSchema>;
type Dispatch = Static<typeof dispatchSchema>;
type State = Static<typeof stateSchema>;
type Owner = Pick<Job, "activeSessionId" | "sessionId" | "cwd" | "runtimeKind">;

export function scheduledJobsPath(sessionPath: string): string {
	return join(`${sessionPath}.artifacts`, "scheduled-jobs.json");
}

class Store {
	private readonly lease: SessionLease;
	private readonly path: string;
	private readonly owner: Owner;

	constructor(lease: SessionLease, owner: Owner) {
		this.lease = lease;
		this.path = scheduledJobsPath(lease.sessionPath);
		this.owner = owner;
	}

	read(): State {
		let raw: string;
		try {
			raw = readFileSync(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { jobs: [], dispatches: [] };
			throw error;
		}
		try {
			const state: unknown = JSON.parse(raw);
			if (!Check(stateSchema, state) || state.jobs.some((job) => job.sessionId !== this.owner.sessionId)) {
				throw new Error("Invalid scheduled-jobs.json for this session");
			}
			return state;
		} catch (error) {
			this.lease.assertHeld();
			const destination = quarantineFile(this.path);
			console.error(`Scheduled jobs file moved to ${destination}: ${String(error)}`);
			return { jobs: [], dispatches: [] };
		}
	}

	write(state: State) {
		this.lease.assertHeld();
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		writeAtomic(this.path, JSON.stringify(state));
	}

	create(
		prompt: string,
		interval: string | undefined,
		label: string | undefined,
		deliveryMode: Job["deliveryMode"],
		now: Date,
	) {
		const schedule = parseSchedule(interval);
		const job: Job = {
			...this.owner,
			sessionFile: this.lease.sessionPath,
			id: randomUUID(),
			status: "active",
			source: "rlm_heartbeat",
			deliveryMode: deliveryMode ?? "steer",
			label: label?.trim() || undefined,
			prompt: instruction(prompt),
			schedule,
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
			nextRunAt: nextRunAtForSchedule(schedule, now).toISOString(),
			runCount: 0,
		};
		const state = this.read();
		this.write({ ...state, jobs: [...state.jobs, job] });
		return job;
	}

	edit(id: string, change: (job: Job) => Job) {
		const state = this.read();
		const job = state.jobs.find((job) => job.id === id);
		if (!job) return;
		const updated = change(job);
		if (updated === job) return;
		this.write({
			jobs: state.jobs.map((candidate) => (candidate === job ? updated : candidate)),
			dispatches: state.dispatches.filter((dispatch) => dispatch.jobId !== id),
		});
		return updated;
	}

	claimDue(now: Date): Dispatch[] {
		const state = this.read();
		const claimed: Dispatch[] = [];
		let advanced = false;
		const claimedJobIds = new Set(state.dispatches.map((dispatch) => dispatch.jobId));
		const iso = now.toISOString();
		const jobs = state.jobs.map((job) => {
			if (job.status !== "active" || job.nextRunAt === undefined || !(Date.parse(job.nextRunAt) <= now.getTime()))
				return job;
			advanced = true;
			// A schedule without a next run stops only this job, not the claim of the others.
			let nextRunAt: string | undefined;
			try {
				nextRunAt = nextRunAtForSchedule(job.schedule, now).toISOString();
			} catch {
				// withScheduleError shows the reason.
			}
			if (claimedJobIds.has(job.id)) return { ...job, nextRunAt, updatedAt: iso, lastSkippedAt: iso };
			claimed.push({ id: randomUUID(), jobId: job.id, claimedAt: iso, scheduledFor: job.nextRunAt });
			return { ...job, nextRunAt, updatedAt: iso };
		});
		// Dequeue the due time and claim it in the same atomic write, before submitting any input.
		if (advanced) this.write({ jobs, dispatches: [...state.dispatches, ...claimed] });
		return claimed;
	}

	claimedJob(dispatch: Dispatch) {
		const state = this.read();
		if (state.dispatches.some(({ id }) => id === dispatch.id)) {
			return state.jobs.find((job) => job.id === dispatch.jobId && job.status === "active");
		}
	}

	record(dispatch: Dispatch, result: { kind: "skipped" } | { kind: "ran"; error?: string }, now: Date) {
		const state = this.read();
		if (!state.dispatches.some(({ id }) => id === dispatch.id)) return;
		const iso = now.toISOString();
		const jobs = state.jobs.map((job) => {
			if (job.id !== dispatch.jobId || job.status !== "active") return job;
			return result.kind === "skipped"
				? { ...job, lastSkippedAt: iso, updatedAt: iso }
				: { ...job, lastRunAt: iso, lastError: result.error, runCount: job.runCount + 1, updatedAt: iso };
		});
		this.write({ jobs, dispatches: state.dispatches.filter(({ id }) => id !== dispatch.id) });
	}

	recoverInterruptedDispatches(now: Date) {
		const state = this.read();
		if (state.dispatches.length === 0) return;
		const interruptedIds = new Set(state.dispatches.map(({ jobId }) => jobId));
		const jobs = state.jobs.map((job) =>
			interruptedIds.has(job.id) && job.status === "active"
				? { ...job, lastError: "Interrupted before scheduled operation completion", updatedAt: now.toISOString() }
				: job,
		);
		this.write({ jobs, dispatches: [] });
	}
}

const RETRY_MS = 30_000;

/** A hosted session owns its timer and dispatch lane, including when it shares a worker with its parent. */
export class SessionHeartbeats {
	readonly handlers: HostRequestHandlers;
	private readonly store: Store;
	private readonly input: DaemonInput;
	private readonly activity: HeartbeatActivity;
	private readonly now: () => number;
	private timer?: ReturnType<typeof setTimeout>;
	private retryTimer?: ReturnType<typeof setTimeout>;
	private lane = Promise.resolve();
	private readonly unrecorded = new Map<Dispatch, Parameters<Store["record"]>[1]>();
	private stopped = true;

	constructor(
		lease: SessionLease,
		owner: Owner,
		input: DaemonInput,
		activity: HeartbeatActivity,
		now = () => Date.now(),
	) {
		this.store = new Store(lease, owner);
		this.input = input;
		this.activity = activity;
		this.now = now;
		this.handlers = {
			"rlm_heartbeat.list": async (payload) => {
				const { jobs, dispatches } = this.store.read();
				const now = new Date(this.now());
				return {
					heartbeats: jobs
						.filter(
							(job) =>
								payload.include_inactive === true ||
								payload.includeInactive === true ||
								job.status === "active" ||
								job.status === "paused",
						)
						.map((job) => withScheduleError(job, dispatches, now))
						.sort((a, b) => (a.nextRunAt ?? "\uffff").localeCompare(b.nextRunAt ?? "\uffff"))
						.map(hostResponse),
				};
			},
			"rlm_heartbeat.create": async (payload) => {
				this.assertOpen();
				const job = this.store.create(
					requiredString(payload, "instruction"),
					optionalString(payload, "interval"),
					optionalString(payload, "label"),
					deliveryMode(payload.delivery_mode ?? payload.deliveryMode),
					new Date(this.now()),
				);
				this.scheduleNext();
				return { heartbeat: hostResponse(job) };
			},
			"rlm_heartbeat.update": async (payload) => {
				const id = requiredString(payload, "id");
				const prompt = optionalString(payload, "instruction");
				const interval = optionalString(payload, "interval");
				const label = optionalString(payload, "label");
				const status = payload.status;
				if (status !== undefined && status !== "pause" && status !== "resume") {
					throw new Error('rlm_heartbeat.update status must be "pause" or "resume" when provided');
				}
				const mode = payload.delivery_mode ?? payload.deliveryMode;
				const delivery = deliveryMode(mode);
				if (
					prompt === undefined &&
					interval === undefined &&
					label === undefined &&
					status === undefined &&
					mode === undefined
				) {
					throw new Error("rlm_heartbeat.update requires at least one field to update");
				}
				const now = new Date(this.now());
				return this.edit(id, (job) => {
					if (job.status !== "active" && job.status !== "paused") return job;
					const schedule = interval === undefined ? job.schedule : parseSchedule(interval);
					const nextRunAt =
						interval !== undefined || status === "resume"
							? nextRunAtForSchedule(schedule, now).toISOString()
							: job.nextRunAt;
					const nextStatus = status === "pause" ? "paused" : status === "resume" ? "active" : job.status;
					return {
						...job,
						schedule,
						status: nextStatus,
						updatedAt: now.toISOString(),
						prompt: prompt === undefined ? job.prompt : instruction(prompt),
						label: label === undefined ? job.label : label.trim() || undefined,
						deliveryMode: delivery ?? job.deliveryMode,
						nextRunAt: nextStatus === "paused" ? undefined : nextRunAt,
					};
				});
			},
			"rlm_heartbeat.delete": async (payload) =>
				this.edit(requiredString(payload, "id"), (job) => ({
					...job,
					status: "cancelled",
					nextRunAt: undefined,
					updatedAt: new Date(this.now()).toISOString(),
				})),
		};
	}

	start() {
		this.store.recoverInterruptedDispatches(new Date(this.now()));
		this.stopped = false;
		this.scheduleNext();
	}

	stop() {
		this.stopped = true;
		clearTimeout(this.timer);
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		this.input.retractHeartbeats();
		return this.lane;
	}

	async runDue() {
		if (this.stopped) return;
		const now = new Date(this.now());
		this.saveUnrecorded(now);
		const defer = this.input.heartbeatDeferral(this.activity);
		const claimed = this.store.claimDue(now);
		const run = this.lane.then(async () => {
			for (const dispatch of claimed) await this.dispatch(dispatch, defer);
		});
		// A failed result write must not block future claims or the rest of the lane.
		this.lane = run.catch((error: unknown) => console.error(`Heartbeat dispatch failed: ${String(error)}`));
		this.scheduleNext();
		await run;
	}

	private saveUnrecorded(now: Date) {
		for (const [dispatch, result] of this.unrecorded) {
			this.store.record(dispatch, result, now);
			this.unrecorded.delete(dispatch);
		}
	}

	/** A job without a next run has no timer that would save its result later. Edits and due jobs do not move this one. */
	private retryUnrecorded() {
		if (this.stopped) return;
		this.retryTimer ??= setTimeout(() => {
			this.retryTimer = undefined;
			try {
				this.saveUnrecorded(new Date(this.now()));
			} catch (error) {
				console.error(`Could not record heartbeat results: ${String(error)}`);
				this.retryUnrecorded();
			}
		}, RETRY_MS);
	}

	private assertOpen() {
		if (this.stopped) throw new Error("Heartbeat session is closed");
	}

	private edit(id: string, change: (job: Job) => Job) {
		this.assertOpen();
		const job = this.store.edit(id, change);
		if (!job) return { heartbeat: null };
		this.input.retractHeartbeats(`heartbeat:${id}`);
		this.scheduleNext();
		// The edit dropped any claim of this job. A new label or prompt must not hide why it cannot run.
		return { heartbeat: hostResponse(withScheduleError(job, [], new Date(this.now()))) };
	}

	private async dispatch(dispatch: Dispatch, defer: ReturnType<DaemonInput["heartbeatDeferral"]>) {
		let result: Parameters<Store["record"]>[1];
		try {
			const key = `heartbeat:${dispatch.jobId}` as const;
			const submitted = await this.input.admitHeartbeat(key, () => {
				const job = this.stopped ? undefined : this.store.claimedJob(dispatch);
				if (!job) return;
				const input = heartbeatInput(job);
				return defer(key, input.behavior) ? undefined : input;
			});
			result = submitted ? { kind: "ran" } : { kind: "skipped" };
		} catch (error) {
			result = { kind: "ran", error: error instanceof Error ? error.message : String(error) };
		}
		try {
			this.store.record(dispatch, result, new Date(this.now()));
		} catch (error) {
			this.unrecorded.set(dispatch, result);
			this.retryUnrecorded();
			console.error(`Could not record heartbeat ${dispatch.jobId}: ${String(error)}`);
		}
	}

	private scheduleNext(delay?: number) {
		clearTimeout(this.timer);
		if (this.stopped) return;
		if (delay === undefined) {
			const next = this.store
				.read()
				.jobs.reduce(
					(earliest, job) =>
						job.status === "active" ? Math.min(earliest, nextRunTime(job) ?? Infinity) : earliest,
					Infinity,
				);
			if (!Number.isFinite(next)) return;
			delay = Math.max(0, next - this.now());
		}
		this.timer = setTimeout(
			() => {
				void this.runDue().catch((error: unknown) => {
					console.error(`Heartbeat timer failed: ${String(error)}`);
					if (!this.stopped) this.scheduleNext(RETRY_MS);
				});
			},
			Math.min(delay, 2_147_483_647),
		);
	}
}

/** The saved next time in milliseconds. A saved file can hold a missing or unreadable one. */
function nextRunTime(job: Job): number | undefined {
	const time = job.nextRunAt === undefined ? Number.NaN : Date.parse(job.nextRunAt);
	return Number.isFinite(time) ? time : undefined;
}

/**
 * The job as readers see it. An active job without a usable next time never runs, so its error says why.
 * This error is never saved, so it ends with its cause. A running job may have no next time.
 */
function withScheduleError(job: Job, dispatches: readonly Dispatch[], now: Date): Job {
	if (job.status !== "active" || nextRunTime(job) !== undefined || dispatches.some(({ jobId }) => jobId === job.id))
		return job;
	let lastError = "Missing or invalid next run time";
	try {
		nextRunAtForSchedule(job.schedule, now);
	} catch (error) {
		lastError = error instanceof Error ? error.message : String(error);
	}
	if (job.lastError) lastError += `. Earlier error: ${job.lastError}`;
	return { ...job, nextRunAt: undefined, lastError };
}

function heartbeatInput(job: Job): Extract<SessionInput, { type: "custom" }> {
	const schedule = job.schedule.expression.replace(/[\s,:[\]]+/g, " ").trim();
	return {
		type: "custom",
		triggerTurn: true,
		behavior: job.deliveryMode === "follow_up" ? "followUp" : "steer",
		message: {
			customType: HEARTBEAT_PROMPT_CUSTOM_TYPE,
			content: `[heartbeat: ${schedule} run#${job.runCount}]\n\n${job.prompt}`,
			display: true,
			details: {
				jobId: job.id,
				schedule: job.schedule.expression,
				status: job.status,
				runCount: job.runCount,
				nextRunAt: job.nextRunAt,
				lastRunAt: job.lastRunAt,
			},
		},
	};
}

function hostResponse(job: Job) {
	return {
		id: job.id,
		status: job.status,
		label: job.label ?? null,
		delivery_mode: job.deliveryMode ?? "steer",
		instruction: job.prompt,
		schedule: job.schedule,
		created_at: job.createdAt,
		updated_at: job.updatedAt,
		next_run_at: job.nextRunAt ?? null,
		last_run_at: job.lastRunAt ?? null,
		last_error: job.lastError ?? null,
		run_count: job.runCount,
	};
}

function requiredString(payload: Record<string, unknown>, field: string): string {
	const value = payload[field];
	if (typeof value !== "string") throw new Error(`rlm_heartbeat ${field} must be a string`);
	return value;
}

function optionalString(payload: Record<string, unknown>, field: string): string | undefined {
	return payload[field] === undefined ? undefined : requiredString(payload, field);
}

function instruction(prompt: string): string {
	const text = prompt.trim();
	if (!text) throw new Error("RLM heartbeat instruction cannot be empty");
	return text;
}

function deliveryMode(value: unknown): Job["deliveryMode"] {
	if (value === undefined || value === null) return;
	if (value === "steer" || value === "follow_up") return value;
	throw new Error('Heartbeat delivery mode must be "steer" or "follow_up"');
}

const ONE_SECOND_MS = 1000;
const ONE_MINUTE_MS = 60_000;
const DEFAULT_HEARTBEAT_SCHEDULE = "every 5m";

function parseSchedule(input: string | undefined): Schedule {
	const text = stripMatchingQuotes(normalizeHeartbeatSchedule(input));
	if (/^(?:in |at )/i.test(text)) throw new Error("RLM heartbeat schedule must be recurring");
	const everyMatch =
		/^(?:every|each)\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.exec(
			text,
		);
	if (everyMatch) {
		const amount = Number.parseInt(everyMatch[1]!, 10);
		const unit = everyMatch[2]!.toLowerCase();
		const multiplier = unit.startsWith("s")
			? ONE_SECOND_MS
			: unit.startsWith("m")
				? ONE_MINUTE_MS
				: 60 * ONE_MINUTE_MS;
		const intervalMs = amount * multiplier;
		if (intervalMs < 10 * ONE_SECOND_MS) throw new Error("Recurring interval must be at least 10 seconds");
		return { kind: "interval", expression: text, intervalMs };
	}
	return { kind: "cron", expression: normalizeCronAlias(text) };
}

function nextRunAtForSchedule(schedule: Schedule, after: Date): Date {
	if (schedule.kind === "interval") {
		if (!schedule.intervalMs || schedule.intervalMs <= 0)
			throw new Error(`Invalid interval schedule: ${schedule.expression}`);
		return new Date(after.getTime() + schedule.intervalMs);
	}
	return nextCronRunAfter(schedule.expression, after);
}

function normalizeHeartbeatSchedule(input: string | undefined): string {
	const text = input?.trim();
	if (!text) {
		return DEFAULT_HEARTBEAT_SCHEDULE;
	}
	if (/^\d+\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.test(text)) {
		return `every ${text}`;
	}
	return text;
}

/** Long enough for every leap day: 2096 is followed by 2104. */
const CRON_SEARCH_YEARS = 9;

function nextCronRunAfter(expression: string, after: Date): Date {
	const fields = parseCronExpression(expression);
	const deadline = new Date(after);
	deadline.setFullYear(deadline.getFullYear() + CRON_SEARCH_YEARS);
	// Steps in absolute time, so that a repeated local hour is visited twice.
	let candidate = new Date((Math.floor(after.getTime() / ONE_MINUTE_MS) + 1) * ONE_MINUTE_MS);
	// A job for every hour runs in a repeated hour too and makes up no run. Other jobs run once.
	const everyHour = fields.hour.size === 24;
	while (candidate <= deadline) {
		const wall = localWallTime(candidate);
		if (!everyHour && matchesSkippedTime(candidate, wall, fields)) return candidate;
		if (!matchesCronDay(wall, fields)) {
			candidate = new Date(candidate.getFullYear(), candidate.getMonth(), candidate.getDate() + 1);
			continue;
		}
		if (matchesCronTime(wall, fields) && (everyHour || !isRepeatedLocalTime(candidate))) {
			return candidate;
		}
		candidate = new Date(candidate.getTime() + ONE_MINUTE_MS);
	}
	throw new Error(`Cron schedule did not match within ${CRON_SEARCH_YEARS} years: ${expression}`);
}

function parseCronExpression(expression: string): CronFields {
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5) {
		throw new Error(
			"Unsupported heartbeat schedule. Use 'every 5m' or '5m', @hourly, @daily, @weekly, @monthly, or five cron fields: minute hour day month weekday",
		);
	}
	return {
		minute: parseCronField(parts[0]!, 0, 59),
		hour: parseCronField(parts[1]!, 0, 23),
		dayOfMonth: parseCronField(parts[2]!, 1, 31),
		month: parseCronField(parts[3]!, 1, 12),
		dayOfWeek: parseCronField(parts[4]!, 0, 7),
		eitherDay: !parts[2]!.startsWith("*") && !parts[4]!.startsWith("*"),
	};
}

interface CronFields {
	minute: Set<number>;
	hour: Set<number>;
	dayOfMonth: Set<number>;
	month: Set<number>;
	dayOfWeek: Set<number>;
	/** Both day fields are restricted, so a match of either one is enough. */
	eitherDay: boolean;
}

function parseCronField(field: string, min: number, max: number): Set<number> {
	const values = new Set<number>();
	for (const part of field.split(",")) {
		if (!part) {
			throw new Error(`Invalid cron field: ${field}`);
		}
		const [rangeText, stepText, ...extraSteps] = part.split("/");
		if (extraSteps.length > 0 || (stepText !== undefined && rangeText !== "*" && !rangeText?.includes("-"))) {
			throw new Error(`Invalid cron step: ${part}`);
		}
		const step = stepText === undefined ? 1 : parseCronNumber(stepText, 1, max);
		let start: number;
		let end: number;
		if (rangeText === "*") {
			start = min;
			end = max;
		} else if (rangeText?.includes("-")) {
			const [startText, endText, ...extraEnds] = rangeText.split("-");
			if (extraEnds.length > 0) {
				throw new Error(`Invalid cron range: ${rangeText}`);
			}
			start = parseCronNumber(startText, min, max);
			end = parseCronNumber(endText, min, max);
			if (start > end) {
				throw new Error(`Invalid cron range: ${rangeText}`);
			}
		} else {
			start = parseCronNumber(rangeText, min, max);
			end = start;
		}
		for (let value = start; value <= end; value += step) {
			values.add(value);
		}
	}
	return values;
}

function parseCronNumber(value: string | undefined, min: number, max: number): number {
	if (!value || !/^\d+$/.test(value)) {
		throw new Error(`Invalid cron number: ${value ?? ""}`);
	}
	const parsed = Number.parseInt(value, 10);
	if (parsed < min || parsed > max) {
		throw new Error(`Cron number out of range: ${value}`);
	}
	return parsed;
}

/** The local time of a moment, readable with the UTC getters, so that a skipped local time keeps its own date. */
function localWallTime(date: Date): Date {
	return new Date(date.getTime() - date.getTimezoneOffset() * ONE_MINUTE_MS);
}

function matchesCronDay(wall: Date, fields: CronFields): boolean {
	const day = wall.getUTCDay();
	const weekdayMatches = fields.dayOfWeek.has(day) || (day === 0 && fields.dayOfWeek.has(7));
	const monthDayMatches = fields.dayOfMonth.has(wall.getUTCDate());
	return (
		fields.month.has(wall.getUTCMonth() + 1) &&
		(fields.eitherDay ? weekdayMatches || monthDayMatches : weekdayMatches && monthDayMatches)
	);
}

function matchesCronTime(wall: Date, fields: CronFields): boolean {
	return fields.hour.has(wall.getUTCHours()) && fields.minute.has(wall.getUTCMinutes());
}

/** True right after a skipped hour in which the job had a run. */
function matchesSkippedTime(date: Date, wall: Date, fields: CronFields): boolean {
	const skippedMinutes = new Date(date.getTime() - ONE_MINUTE_MS).getTimezoneOffset() - date.getTimezoneOffset();
	for (let minute = skippedMinutes; minute > 0; minute--) {
		const skipped = new Date(wall.getTime() - minute * ONE_MINUTE_MS);
		if (matchesCronDay(skipped, fields) && matchesCronTime(skipped, fields)) return true;
	}
	return false;
}

function isRepeatedLocalTime(date: Date): boolean {
	// The Date constructor takes the first of two equal local times.
	const first = new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes());
	return first.getTime() < date.getTime();
}

function normalizeCronAlias(text: string): string {
	switch (text) {
		case "@hourly":
			return "0 * * * *";
		case "@daily":
			return "0 0 * * *";
		case "@weekly":
			return "0 0 * * 0";
		case "@monthly":
			return "0 0 1 * *";
		default:
			return text;
	}
}

function stripMatchingQuotes(value: string): string {
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
	) {
		return value.slice(1, -1);
	}
	return value;
}
