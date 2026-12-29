import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { lock } from "proper-lockfile";
import { writeFileAtomicSync } from "../utils/atomic-file.js";
import { getSessionArtifactPathForFile } from "./session-manager.js";

export type AgentCronJobStatus = "active" | "paused" | "completed" | "cancelled";
export type AgentCronScheduleKind = "once" | "cron" | "interval";
export type AgentCronJobSource = "cron" | "heartbeat" | "rlm_heartbeat";
export type AgentCronJobRuntimeKind = "top-level" | "subagent";
export type AgentHeartbeatUpdateAction = "pause" | "resume" | "clear";
export type AgentHeartbeatManagementAction = "pause" | "resume" | "stop";
export type AgentRlmHeartbeatStatusUpdate = "pause" | "resume";
/**
 * How a scheduled heartbeat prompt is delivered when the target session is busy:
 * "steer" interrupts the current turn, "follow_up" waits for it to finish.
 */
export type AgentHeartbeatDeliveryMode = "steer" | "follow_up";

export interface AgentCronSchedule {
	kind: AgentCronScheduleKind;
	expression: string;
	intervalMs?: number;
}

export interface AgentCronJob {
	id: string;
	status: AgentCronJobStatus;
	source?: AgentCronJobSource;
	runtimeKind?: AgentCronJobRuntimeKind;
	/** Delivery mode for heartbeat/rlm_heartbeat jobs when the session is busy. Defaults to "steer". */
	deliveryMode?: AgentHeartbeatDeliveryMode;
	activeSessionId: string;
	sessionId: string;
	sessionFile: string;
	cwd: string;
	label?: string;
	prompt: string;
	schedule: AgentCronSchedule;
	createdAt: string;
	updatedAt: string;
	nextRunAt?: string;
	lastRunAt?: string;
	lastSkippedAt?: string;
	lastError?: string;
	runCount: number;
}

export interface CreateAgentCronJobInput {
	activeSessionId: string;
	sessionId: string;
	sessionFile: string;
	cwd: string;
	label?: string;
	prompt: string;
	scheduleText: string;
	source?: AgentCronJobSource;
	runtimeKind?: AgentCronJobRuntimeKind;
	deliveryMode?: AgentHeartbeatDeliveryMode;
	now?: Date;
}

/** "held": the session's user stop kept the job from starting, so it stays due. */
export type AgentCronJobRunResult = "ran" | "skipped" | "held";

export interface AgentCronDispatch {
	id: string;
	job: AgentCronJob;
	/** The due time that this claim took. */
	scheduledFor: string;
}

export interface AgentCronSchedulerHooks {
	/** `accept` tells the store that the session has taken the prompt. */
	runJob: (job: AgentCronJob, scheduledFor: string, accept: () => void) => Promise<AgentCronJobRunResult | undefined>;
	/** A held job is not claimed while it is held; it stays due. */
	isHeld?: (job: AgentCronJob) => boolean;
	beginDispatch?: (dispatch: AgentCronDispatch) => (() => void) | undefined;
	now?: () => Date;
	onError?: (job: AgentCronJob, error: unknown) => void;
	/** A timer-started check failed, or a result could not be saved again; a scheduler that is not stopped checks again. */
	onRunDueError?: (error: unknown) => void;
}

export const RUN_DUE_RETRY_MS = 30_000;

export interface HeartbeatCronSessionActivity {
	isStreaming: boolean;
	isCompacting?: boolean;
	isRetrying?: boolean;
	isBashRunning: boolean;
	hasPendingSessionWork: boolean;
	unfinishedActionCount: number;
}

interface CronJobsFile {
	jobs?: unknown;
	dispatches?: unknown;
}

interface AgentCronDispatchRecord {
	id: string;
	jobId: string;
	claimedAt: string;
	scheduledFor: string;
}

interface CronJobsState {
	jobs: AgentCronJob[];
	dispatches: AgentCronDispatchRecord[];
}

/** Stat identity of a jobs file: every writer replaces the inode and bumps the mtime, so equality means a parse is still current. */
interface CronJobsFileIdentity {
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
}

interface CronJobsStateSnapshot {
	identity: CronJobsFileIdentity;
	state: CronJobsState;
}

/** Mutators must return all outcomes here: mutateStates probes them once and discards that pass's results. */
interface CronJobsStateMutation<T> {
	dispatches: AgentCronDispatch[];
	results: T[];
}

export const SESSION_SCHEDULED_JOBS_FILENAME = "scheduled-jobs.json";

const MAX_TIMEOUT_MS = 2_147_483_647;
const ONE_SECOND_MS = 1000;
const ONE_MINUTE_MS = 60_000;
export const DEFAULT_HEARTBEAT_SCHEDULE = "every 5m";
export const DEFAULT_HEARTBEAT_DELIVERY_MODE: AgentHeartbeatDeliveryMode = "steer";

export type ParsedHeartbeatCommand =
	| { type: "status" }
	| { type: "pause" }
	| { type: "resume" }
	| { type: "clear" }
	| { type: "set"; schedule: string; instruction: string; deliveryMode?: AgentHeartbeatDeliveryMode };

export interface AgentRlmHeartbeatController {
	listRlmHeartbeats(options?: { includeInactive?: boolean }): AgentCronJob[];
	createRlmHeartbeat(input: {
		instruction: string;
		interval?: string;
		label?: string;
		deliveryMode?: AgentHeartbeatDeliveryMode;
	}): Promise<AgentCronJob>;
	updateRlmHeartbeat(input: {
		id: string;
		instruction?: string;
		interval?: string;
		label?: string;
		status?: AgentRlmHeartbeatStatusUpdate;
		deliveryMode?: AgentHeartbeatDeliveryMode;
	}): Promise<AgentCronJob | undefined>;
	deleteRlmHeartbeat(id: string): Promise<AgentCronJob | undefined>;
}

function heartbeatCatalogSignature(jobs: readonly AgentCronJob[]): string {
	return JSON.stringify(
		jobs
			.filter((job) => isHeartbeatCronJob(job) && (job.status === "active" || job.status === "paused"))
			.sort((left, right) => left.id.localeCompare(right.id))
			.map((job) => ({
				id: job.id,
				status: job.status,
				source: job.source,
				runtimeKind: job.runtimeKind,
				deliveryMode: job.deliveryMode,
				activeSessionId: job.activeSessionId,
				sessionId: job.sessionId,
				sessionFile: job.sessionFile,
				cwd: job.cwd,
				label: job.label,
				prompt: job.prompt,
				schedule: job.schedule,
				createdAt: job.createdAt,
			})),
	);
}

function isLiveHeartbeatFor(job: AgentCronJob, activeSessionId: string): boolean {
	return (
		job.activeSessionId === activeSessionId &&
		job.source === "heartbeat" &&
		(job.status === "active" || job.status === "paused")
	);
}

function latestHeartbeat(jobs: readonly AgentCronJob[], activeSessionId: string): AgentCronJob | undefined {
	return jobs
		.filter((job) => isLiveHeartbeatFor(job, activeSessionId))
		.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
}

export class AgentCronJobStore {
	private readonly sessionArtifactFiles = new Map<string, string>();
	private readonly heartbeatChangeListeners = new Set<() => void>();
	/** The runs that a recovery found first; kept until it succeeds. */
	private interruptedDispatchIds: readonly string[] | undefined;
	/** Runs that this store claimed and has not saved a result for, with the schedule at the claim. A saved claim alone can be left over or belong to another process. */
	private readonly ownDispatchIds = new Map<string, AgentCronJob["schedule"]>();
	/** Runs whose prompt a session has taken; the others can still be held. */
	private readonly acceptedDispatchIds = new Set<string>();
	/** Parsed-state snapshot per jobs file, keyed by path; the stat identity decides when a snapshot is still current. */
	private readonly stateSnapshots = new Map<string, CronJobsStateSnapshot>();

	constructor(
		private readonly filePath?: string,
		private readonly sessionArtifactMode = false,
	) {
		if (!filePath && !sessionArtifactMode) {
			throw new Error("Cron job store requires a file path");
		}
	}

	static forSessionArtifacts(): AgentCronJobStore {
		return new AgentCronJobStore(undefined, true);
	}

	onHeartbeatChange(listener: () => void): () => void {
		this.heartbeatChangeListeners.add(listener);
		return () => this.heartbeatChangeListeners.delete(listener);
	}

	registerSessionArtifact(sessionId: string, artifactDir: string): boolean {
		if (!this.sessionArtifactMode) {
			return false;
		}
		const path = join(artifactDir, SESSION_SCHEDULED_JOBS_FILENAME);
		if (this.sessionArtifactFiles.get(sessionId) === path) {
			return false;
		}
		this.sessionArtifactFiles.set(sessionId, path);
		return true;
	}

	async recoverSessionArtifact(sessionId: string, now = new Date()): Promise<AgentCronJob[]> {
		const path = this.sessionArtifactFiles.get(sessionId);
		if (!path) {
			return [];
		}
		return withCronJobsStateLocks([path], (locked) => {
			if (!locked.has(path)) return [];
			const state = roundTripJobsState(this.readState(path));
			const recovered: AgentCronJob[] = [];
			if (state.dispatches.length > 0) {
				recoverInterruptedInState(state, now, recovered);
				this.writeState(path, state);
			}
			return recovered;
		});
	}

	list(): AgentCronJob[] {
		return this.readJobs().sort((a, b) => compareOptionalIso(a.nextRunAt, b.nextRunAt));
	}

	/** A read-only probe must distinguish an absent artifact from a failed read. */
	listForRestartReadiness(): AgentCronJob[] {
		const paths = this.sessionArtifactMode ? [...this.sessionArtifactFiles.values()] : [this.requireFilePath()];
		return paths.flatMap((path) => {
			let content: string;
			try {
				content = readFileSync(path, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			const jobs: unknown = (JSON.parse(content) as CronJobsFile | null)?.jobs;
			if (
				!Array.isArray(jobs) ||
				!jobs.every(isAgentCronJob) ||
				jobs.some(
					(job) =>
						job.nextRunAt !== undefined &&
						(typeof job.nextRunAt !== "string" || !Number.isFinite(Date.parse(job.nextRunAt))),
				)
			) {
				throw new Error(`Invalid scheduled jobs: ${path}`);
			}
			return jobs;
		});
	}

	async create(input: CreateAgentCronJobInput): Promise<AgentCronJob> {
		const now = input.now ?? new Date();
		const prompt = input.prompt.trim();
		if (!prompt) {
			throw new Error("Cron job prompt cannot be empty");
		}
		const parsed = parseAgentCronSchedule(input.scheduleText, now);
		const nowIso = now.toISOString();
		const job: AgentCronJob = {
			id: randomUUID(),
			status: "active",
			source: input.source ?? "cron",
			runtimeKind: input.runtimeKind,
			activeSessionId: input.activeSessionId,
			sessionId: input.sessionId,
			sessionFile: input.sessionFile,
			cwd: input.cwd,
			label: normalizeOptionalLabel(input.label),
			prompt,
			schedule: parsed.schedule,
			createdAt: nowIso,
			updatedAt: nowIso,
			nextRunAt: parsed.nextRunAt.toISOString(),
			runCount: 0,
		};
		await this.writeJobs((jobs) => ({ jobs: [...jobs, job], result: undefined }));
		return job;
	}

	/**
	 * Active session ids are daemon-local. When a persisted session is restored,
	 * bind jobs stored for its stable session file to the new live session id.
	 * When a live session switches to another persisted file, move jobs stored for
	 * its stable active session id to the new file so future restores target the
	 * current session instead of the previous one.
	 */
	async rebindSessionJobs(input: {
		activeSessionId: string;
		sessionId: string;
		sessionFile: string;
		cwd: string;
	}): Promise<AgentCronJob[]> {
		const targetSessionFile = resolve(input.sessionFile);
		return this.writeJobs((jobs) => {
			const reboundJobs: AgentCronJob[] = [];
			const next = jobs.map((job) => {
				if (job.activeSessionId !== input.activeSessionId && resolve(job.sessionFile) !== targetSessionFile) {
					return job;
				}
				if (
					job.activeSessionId === input.activeSessionId &&
					job.sessionId === input.sessionId &&
					resolve(job.sessionFile) === targetSessionFile &&
					job.cwd === input.cwd
				) {
					return job;
				}
				const rebound = {
					...job,
					activeSessionId: input.activeSessionId,
					sessionId: input.sessionId,
					sessionFile: input.sessionFile,
					cwd: input.cwd,
				};
				reboundJobs.push(rebound);
				return rebound;
			});
			return { jobs: next, result: reboundJobs };
		});
	}

	getHeartbeat(activeSessionId: string): AgentCronJob | undefined {
		return latestHeartbeat(this.readJobs(), activeSessionId);
	}

	getLatestHeartbeat(activeSessionId: string): AgentCronJob | undefined {
		return this.readJobs()
			.filter((job) => job.activeSessionId === activeSessionId && job.source === "heartbeat")
			.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
	}

	async createHeartbeat(input: CreateAgentCronJobInput): Promise<AgentCronJob> {
		const now = input.now ?? new Date();
		const parsed = parseAgentCronSchedule(input.scheduleText, now);
		if (parsed.schedule.kind === "once") {
			throw new Error("Heartbeat schedule must be recurring");
		}
		const prompt = input.prompt.trim();
		if (!prompt) {
			throw new Error("Heartbeat instruction cannot be empty");
		}
		const nowIso = now.toISOString();
		const job: AgentCronJob = {
			id: randomUUID(),
			status: "active",
			source: "heartbeat",
			runtimeKind: input.runtimeKind,
			deliveryMode: input.deliveryMode ?? DEFAULT_HEARTBEAT_DELIVERY_MODE,
			activeSessionId: input.activeSessionId,
			sessionId: input.sessionId,
			sessionFile: input.sessionFile,
			cwd: input.cwd,
			label: normalizeOptionalLabel(input.label),
			prompt,
			schedule: parsed.schedule,
			createdAt: nowIso,
			updatedAt: nowIso,
			nextRunAt: parsed.nextRunAt.toISOString(),
			runCount: 0,
		};
		await this.writeJobs((jobs) => ({
			jobs: [
				...jobs.map((job) =>
					isLiveHeartbeatFor(job, input.activeSessionId)
						? { ...job, status: "cancelled" as const, nextRunAt: undefined, updatedAt: nowIso }
						: job,
				),
				job,
			],
			result: undefined,
		}));
		return job;
	}

	listRlmHeartbeats(activeSessionId: string, options: { includeInactive?: boolean } = {}): AgentCronJob[] {
		return this.readJobs()
			.filter((job) => {
				if (job.activeSessionId !== activeSessionId || job.source !== "rlm_heartbeat") {
					return false;
				}
				if (options.includeInactive) {
					return true;
				}
				return job.status === "active" || job.status === "paused";
			})
			.sort((a, b) => compareOptionalIso(a.nextRunAt, b.nextRunAt));
	}

	async createRlmHeartbeat(input: CreateAgentCronJobInput): Promise<AgentCronJob> {
		const now = input.now ?? new Date();
		const parsed = parseAgentCronSchedule(input.scheduleText, now);
		if (parsed.schedule.kind === "once") {
			throw new Error("RLM heartbeat schedule must be recurring");
		}
		const prompt = input.prompt.trim();
		if (!prompt) {
			throw new Error("RLM heartbeat instruction cannot be empty");
		}
		const nowIso = now.toISOString();
		const job: AgentCronJob = {
			id: randomUUID(),
			status: "active",
			source: "rlm_heartbeat",
			runtimeKind: input.runtimeKind,
			deliveryMode: input.deliveryMode ?? DEFAULT_HEARTBEAT_DELIVERY_MODE,
			activeSessionId: input.activeSessionId,
			sessionId: input.sessionId,
			sessionFile: input.sessionFile,
			cwd: input.cwd,
			label: normalizeOptionalLabel(input.label),
			prompt,
			schedule: parsed.schedule,
			createdAt: nowIso,
			updatedAt: nowIso,
			nextRunAt: parsed.nextRunAt.toISOString(),
			runCount: 0,
		};
		await this.writeJobs((jobs) => ({ jobs: [...jobs, job], result: undefined }));
		return job;
	}

	async updateRlmHeartbeat(
		activeSessionId: string,
		id: string,
		update: {
			label?: string;
			prompt?: string;
			scheduleText?: string;
			status?: AgentRlmHeartbeatStatusUpdate;
			deliveryMode?: AgentHeartbeatDeliveryMode;
			now?: Date;
		},
	): Promise<AgentCronJob | undefined> {
		const now = update.now ?? new Date();
		const updated = await this.writeJobs((jobs) => {
			let updated: AgentCronJob | undefined;
			const next = jobs.map((job) => {
				if (job.id !== id || job.activeSessionId !== activeSessionId || job.source !== "rlm_heartbeat") {
					return job;
				}
				if (job.status === "cancelled" || job.status === "completed") {
					return job;
				}
				let nextJob: AgentCronJob = { ...job };
				if (update.label !== undefined) {
					nextJob = { ...nextJob, label: normalizeOptionalLabel(update.label) };
				}
				if (update.deliveryMode !== undefined) {
					nextJob = { ...nextJob, deliveryMode: update.deliveryMode };
				}
				if (update.prompt !== undefined) {
					const prompt = update.prompt.trim();
					if (!prompt) {
						throw new Error("RLM heartbeat instruction cannot be empty");
					}
					nextJob = { ...nextJob, prompt };
				}
				if (update.scheduleText !== undefined) {
					const parsed = parseAgentCronSchedule(update.scheduleText, now);
					if (parsed.schedule.kind === "once") {
						throw new Error("RLM heartbeat schedule must be recurring");
					}
					nextJob =
						nextJob.status === "paused"
							? withoutNextRunAt({ ...nextJob, schedule: parsed.schedule })
							: { ...nextJob, schedule: parsed.schedule, nextRunAt: parsed.nextRunAt.toISOString() };
				}
				if (update.status === "pause") {
					nextJob = withoutNextRunAt({ ...nextJob, status: "paused" });
				} else if (update.status === "resume") {
					const nextRunAt = nextRunAtForSchedule(nextJob.schedule, now);
					if (!nextRunAt) {
						throw new Error("RLM heartbeat schedule must be recurring");
					}
					nextJob = { ...nextJob, status: "active", nextRunAt: nextRunAt.toISOString() };
				}
				updated = { ...nextJob, updatedAt: now.toISOString() };
				return updated;
			});
			return { jobs: next, result: updated };
		});
		if (!updated) return undefined;
		// The new label or prompt of a job that cannot run must not hide why.
		const dispatches = this.readStates().flatMap((state) => state.dispatches);
		return withScheduleErrors({ jobs: [updated], dispatches })[0];
	}

	async deleteRlmHeartbeat(activeSessionId: string, id: string, now = new Date()): Promise<AgentCronJob | undefined> {
		const deleted = await this.writeJobs((jobs) => {
			let deleted: AgentCronJob | undefined;
			const next = jobs.map((job) => {
				if (job.id !== id || job.activeSessionId !== activeSessionId || job.source !== "rlm_heartbeat") {
					return job;
				}
				deleted = withoutNextRunAt({ ...job, status: "cancelled", updatedAt: now.toISOString() });
				return deleted;
			});
			return { jobs: next, result: deleted };
		});
		return deleted;
	}

	async cancelRlmHeartbeatsForSession(activeSessionId: string, now = new Date()): Promise<AgentCronJob[]> {
		return this.writeJobs((jobs) => {
			const cancelled: AgentCronJob[] = [];
			const next = jobs.map((job) => {
				if (
					job.activeSessionId !== activeSessionId ||
					job.source !== "rlm_heartbeat" ||
					(job.status !== "active" && job.status !== "paused")
				) {
					return job;
				}
				const cancelledJob = withoutNextRunAt({ ...job, status: "cancelled", updatedAt: now.toISOString() });
				cancelled.push(cancelledJob);
				return cancelledJob;
			});
			return { jobs: next, result: cancelled };
		});
	}

	async cancelJobsForSession(
		input: { activeSessionId?: string; sessionId?: string; sessionFile?: string },
		now = new Date(),
		/** Re-evaluated with the state locked; false leaves the catalog unchanged and returns no result. */
		stillWanted?: () => boolean,
	): Promise<AgentCronJob[]> {
		const targetSessionFile = input.sessionFile ? resolve(input.sessionFile) : undefined;
		return this.writeJobs((jobs) => {
			if (stillWanted && !stillWanted()) {
				return { jobs, result: [] };
			}
			const cancelled: AgentCronJob[] = [];
			const next = jobs.map((job) => {
				const matches =
					(input.activeSessionId !== undefined && job.activeSessionId === input.activeSessionId) ||
					(input.sessionId !== undefined && job.sessionId === input.sessionId) ||
					(targetSessionFile !== undefined && resolve(job.sessionFile) === targetSessionFile);
				if (!matches || (job.status !== "active" && job.status !== "paused")) {
					return job;
				}
				const cancelledJob = withoutNextRunAt({ ...job, status: "cancelled", updatedAt: now.toISOString() });
				cancelled.push(cancelledJob);
				return cancelledJob;
			});
			return { jobs: next, result: cancelled };
		});
	}

	async pauseHeartbeat(activeSessionId: string, now = new Date()): Promise<AgentCronJob | undefined> {
		const paused = await this.writeJobs((jobs) => {
			const current = latestHeartbeat(jobs, activeSessionId);
			if (!current) {
				return { jobs, result: undefined };
			}
			const paused = { ...current, status: "paused" as const, nextRunAt: undefined, updatedAt: now.toISOString() };
			return { jobs: jobs.map((job) => (job.id === current.id ? paused : job)), result: paused };
		});
		return paused;
	}

	async resumeHeartbeat(activeSessionId: string, now = new Date()): Promise<AgentCronJob | undefined> {
		const resumed = await this.writeJobs((jobs) => {
			const current = latestHeartbeat(jobs, activeSessionId);
			if (!current) {
				return { jobs, result: undefined };
			}
			const nextRunAt = nextRunAtForSchedule(current.schedule, now);
			if (!nextRunAt) {
				throw new Error("Heartbeat schedule must be recurring");
			}
			const resumed = {
				...current,
				status: "active" as const,
				nextRunAt: nextRunAt.toISOString(),
				updatedAt: now.toISOString(),
			};
			return { jobs: jobs.map((job) => (job.id === current.id ? resumed : job)), result: resumed };
		});
		return resumed;
	}

	async clearHeartbeat(activeSessionId: string, now = new Date()): Promise<AgentCronJob | undefined> {
		const cleared = await this.writeJobs((jobs) => {
			const current = latestHeartbeat(jobs, activeSessionId);
			if (!current) {
				return { jobs, result: undefined };
			}
			const cleared = {
				...current,
				status: "cancelled" as const,
				nextRunAt: undefined,
				updatedAt: now.toISOString(),
			};
			return { jobs: jobs.map((job) => (job.id === current.id ? cleared : job)), result: cleared };
		});
		return cleared;
	}

	async manageHeartbeat(
		activeSessionId: string,
		id: string,
		action: AgentHeartbeatManagementAction,
		now = new Date(),
		/** Re-evaluated with the state locked; false leaves the catalog unchanged and returns no result. */
		stillWanted?: () => boolean,
	): Promise<AgentCronJob | undefined> {
		const updated = await this.writeJobs((jobs) => {
			if (stillWanted && !stillWanted()) {
				return { jobs, result: undefined };
			}
			let updated: AgentCronJob | undefined;
			const next = jobs.map((job) => {
				if (job.id !== id || job.activeSessionId !== activeSessionId || !isHeartbeatCronJob(job)) {
					return job;
				}
				if (job.status === "cancelled" || job.status === "completed") {
					return job;
				}
				if (action === "pause") {
					updated = withoutNextRunAt({ ...job, status: "paused", updatedAt: now.toISOString() });
					return updated;
				}
				if (action === "stop") {
					updated = withoutNextRunAt({ ...job, status: "cancelled", updatedAt: now.toISOString() });
					return updated;
				}
				const nextRunAt = nextRunAtForSchedule(job.schedule, now);
				if (!nextRunAt) {
					throw new Error("Heartbeat schedule must be recurring");
				}
				updated = {
					...job,
					status: "active",
					nextRunAt: nextRunAt.toISOString(),
					updatedAt: now.toISOString(),
				};
				return updated;
			});
			return { jobs: next, result: updated };
		});
		return updated;
	}

	/** `assertAllowed` runs again with the state locked; when it throws, nothing is changed. */
	async cancel(id: string, now = new Date(), assertAllowed?: () => void): Promise<AgentCronJob | undefined> {
		const cancelled = await this.writeJobs((jobs) => {
			assertAllowed?.();
			let cancelled: AgentCronJob | undefined;
			const next = jobs.map((job) => {
				if (job.id !== id || job.status === "cancelled") {
					return job;
				}
				cancelled = { ...job, status: "cancelled", nextRunAt: undefined, updatedAt: now.toISOString() };
				return cancelled;
			});
			return { jobs: next, result: cancelled };
		});
		return cancelled;
	}

	async recordRunResult(id: string, result: { now?: Date; error?: unknown }): Promise<AgentCronJob | undefined> {
		const now = result.now ?? new Date();
		const updated = await this.writeJobs((jobs) => {
			let updated: AgentCronJob | undefined;
			const next = jobs.map((job) => {
				if (job.id !== id) {
					return job;
				}
				if (job.status !== "active") {
					updated = job;
					return job;
				}
				const lastError = result.error === undefined ? undefined : errorMessage(result.error);
				const nextRunAt =
					job.schedule.kind === "cron"
						? nextRunAtForSchedule(job.schedule, new Date(now.getTime() + 1))
						: job.schedule.kind === "interval"
							? nextRunAtForSchedule(job.schedule, now)
							: undefined;
				updated = {
					...job,
					status: job.schedule.kind === "once" ? "completed" : "active",
					nextRunAt: nextRunAt?.toISOString(),
					lastRunAt: now.toISOString(),
					lastError,
					runCount: job.runCount + 1,
					updatedAt: now.toISOString(),
				};
				return updated;
			});
			return { jobs: next, result: updated };
		});
		return updated;
	}

	async recordSkipResult(id: string, result: { now?: Date }): Promise<AgentCronJob | undefined> {
		const now = result.now ?? new Date();
		const updated = await this.writeJobs((jobs) => {
			let updated: AgentCronJob | undefined;
			const next = jobs.map((job) => {
				if (job.id !== id) {
					return job;
				}
				if (job.status !== "active") {
					updated = job;
					return job;
				}
				const nextRunAt = nextRunAtForSchedule(job.schedule, now);
				updated = {
					...job,
					nextRunAt: nextRunAt?.toISOString(),
					lastSkippedAt: now.toISOString(),
					updatedAt: now.toISOString(),
				};
				return updated;
			});
			return { jobs: next, result: updated };
		});
		return updated;
	}

	due(now = new Date()): AgentCronJob[] {
		return this.readJobs().filter((job) => isDueJob(job, now));
	}

	/**
	 * `mayClaim` is read under the state lock: false claims nothing, so due jobs stay due.
	 * A job of `unsavedDispatches` stays due too: its run has ended, so it is not a run to skip.
	 * A session gets one claim at a time: a worker exit then normally ends only one claimed job per session.
	 */
	async claimDue(
		dueAt = new Date(),
		claimedAt = dueAt,
		mayClaim = () => true,
		unsavedDispatches?: UnsavedDispatches,
		isHeld: (job: AgentCronJob) => boolean = () => false,
	): Promise<AgentCronDispatch[]> {
		const { dispatches } = await this.mutateStates((state) => ({
			dispatches: mayClaim() ? claimDueInState(state, dueAt, claimedAt, unsavedDispatches, isHeld) : [],
			results: [] as AgentCronDispatch[],
		}));
		return dispatches;
	}

	/** Jobs that this store claimed and has no saved result for yet. A claim advances the due time, so they no longer look due. */
	listClaimed(): AgentCronJob[] {
		return this.readStates().flatMap(({ jobs, dispatches }) =>
			jobs.filter((job) => dispatches.some(({ id, jobId }) => jobId === job.id && this.ownDispatchIds.has(id))),
		);
	}

	/** A due job, or a claim that no session took. Reads only the session's own jobs file. */
	hasWaitingJob(sessionId: string, now = new Date()): boolean {
		const path = this.sessionArtifactMode ? this.sessionArtifactFiles.get(sessionId) : this.requireFilePath();
		if (!path) return false;
		const { jobs, dispatches } = this.readState(path);
		const open = (jobId: string) =>
			dispatches.some(
				(dispatch) =>
					dispatch.jobId === jobId &&
					this.ownDispatchIds.has(dispatch.id) &&
					!this.acceptedDispatchIds.has(dispatch.id),
			);
		return jobs.some(
			(job) => job.sessionId === sessionId && job.status === "active" && (isDueJob(job, now) || open(job.id)),
		);
	}

	getClaimedJob(id: string): AgentCronJob | undefined {
		for (const state of this.readStates()) {
			if (!state.dispatches.some((dispatch) => dispatch.jobId === id)) {
				continue;
			}
			return state.jobs.find((job) => job.id === id && job.status === "active");
		}
		return undefined;
	}

	async recordDispatchResult(
		dispatchId: string,
		result: { now?: Date; outcome: AgentCronJobRunResult; error?: unknown },
	): Promise<AgentCronJob | undefined> {
		const record = (state: CronJobsState) =>
			recordDispatchResultInState(state, dispatchId, result, this.ownDispatchIds.get(dispatchId));
		const results = await this.mutateDispatches([dispatchId], record, record, true);
		this.ownDispatchIds.delete(dispatchId);
		this.acceptedDispatchIds.delete(dispatchId);
		return results[0];
	}

	acceptDispatch(dispatchId: string): void {
		this.acceptedDispatchIds.add(dispatchId);
	}

	/**
	 * For a process that is about to exit: a claim whose prompt no session took stays due.
	 * A claim is listed in the same step as its save, so a stopped scheduler adds no more.
	 */
	async holdUnacceptedClaims(onError: (error: unknown) => void): Promise<void> {
		// Together, so that one locked file does not delay the others past the time the process gets to exit.
		const open = [...this.ownDispatchIds.keys()].filter((id) => !this.acceptedDispatchIds.has(id));
		await Promise.all(open.map((id) => this.recordDispatchResult(id, { outcome: "held" }).catch(onError)));
	}

	async recoverInterruptedDispatches(now = new Date()): Promise<AgentCronJob[]> {
		// A retry after a failure must not end a run that started meanwhile, so it takes only the runs of the first scan.
		const isRetry = this.interruptedDispatchIds !== undefined;
		this.interruptedDispatchIds ??= this.readStates().flatMap((state) => state.dispatches.map(({ id }) => id));
		const recoverListed = recoverDispatches(now, new Set(this.interruptedDispatchIds));
		// The scan reads without locks and can miss a moving dispatch, so the first pass takes every dispatch.
		const firstPass = isRetry ? recoverListed : recoverDispatches(now);
		const recovered = await this.mutateDispatches(this.interruptedDispatchIds, recoverListed, firstPass);
		this.interruptedDispatchIds = undefined;
		return recovered;
	}

	async recoverInterruptedDispatchesById(dispatchIds: readonly string[], now = new Date()): Promise<AgentCronJob[]> {
		return this.mutateDispatches(dispatchIds, recoverDispatches(now, new Set(dispatchIds)));
	}

	/**
	 * Ends the given dispatches. One can move to another file while the first pass waits for its locks.
	 * If any is missing, a second pass locks every file, so that none can move.
	 */
	private async mutateDispatches(
		dispatchIds: readonly string[],
		mutator: (state: CronJobsState) => AgentCronJob[],
		firstMutator = mutator,
		skipUnreadable = false,
	): Promise<AgentCronJob[]> {
		const pass = async (mutate: typeof mutator, lockAll: boolean) => {
			const { results } = await this.mutateStates(
				(state) => {
					const before = state.dispatches;
					const jobs = mutate(state);
					return {
						dispatches: [],
						results: [{ jobs, ended: before.filter((entry) => !state.dispatches.includes(entry)) }],
					};
				},
				lockAll,
				skipUnreadable,
			);
			return {
				jobs: results.flatMap(({ jobs }) => jobs),
				endedIds: new Set(results.flatMap(({ ended }) => ended.map(({ id }) => id))),
			};
		};
		const { jobs, endedIds } = await pass(firstMutator, false);
		if (dispatchIds.every((id) => endedIds.has(id))) return jobs;
		return [...jobs, ...(await pass(mutator, true)).jobs];
	}

	getDueJob(id: string, now = new Date()): AgentCronJob | undefined {
		return this.readJobs().find((job) => job.id === id && isDueJob(job, now));
	}

	/** Leaves out the jobs that `claimDue` would leave due: of `unsavedDispatches`, of a busy session, and held ones. */
	nextActiveRunAt(
		unsavedDispatches?: UnsavedDispatches,
		isHeld: (job: AgentCronJob) => boolean = () => false,
		now = new Date(),
	): Date | undefined {
		const times = this.readStates()
			.flatMap((state) => {
				const unsaved = unsavedJobIds(state, unsavedDispatches);
				const { jobIds, sessionIds } = openClaims(state);
				// The claimed job itself stays in: a next time during its own run is recorded as skipped.
				return state.jobs.filter(
					(job) => !unsaved.has(job.id) && (jobIds.has(job.id) || !sessionIds.has(job.activeSessionId)),
				);
			})
			.filter((job) => job.status === "active" && hasNextRunAt(job))
			.filter((job) => !(isDueJob(job, now) && isHeld(job)))
			.map((job) => new Date(job.nextRunAt!))
			.sort((a, b) => a.getTime() - b.getTime());
		return times[0];
	}

	/**
	 * Read the parsed state, serving the in-memory snapshot while the file's stat
	 * identity is unchanged. Polls (agents view, scheduler) then cost one stat
	 * instead of a full read+parse; a changed identity falls back to the disk.
	 * The snapshot and every returned state are deeply frozen: callers get a
	 * read-only view, so an in-place edit of a listed job can reach neither the
	 * snapshot nor a later publish. Mutators clone before editing.
	 */
	private readState(path: string): CronJobsState {
		const identity = statJobsFileIdentity(path);
		if (!identity) {
			this.stateSnapshots.delete(path);
			return EMPTY_JOBS_STATE;
		}
		const snapshot = this.stateSnapshots.get(path);
		if (snapshot && isSameJobsFileIdentity(snapshot.identity, identity)) {
			return snapshot.state;
		}
		const state = deepFreezeJobsState(readJobsState(path));
		// A concurrent writer can replace the file during the read; cache only a parse bracketed by one file identity.
		const after = statJobsFileIdentity(path);
		if (after && isSameJobsFileIdentity(identity, after)) {
			this.stateSnapshots.set(path, { identity: after, state });
		} else {
			this.stateSnapshots.delete(path);
		}
		return state;
	}

	/**
	 * Persist a state and publish it as the frozen snapshot for subsequent reads,
	 * so mutations do not re-read what they just wrote. Runs under the state lock,
	 * where conforming writers cannot replace the file between write and stat.
	 * The snapshot is published only when the post-write stat matches the identity
	 * this write produced; an external replacement landing between write and stat
	 * invalidates the snapshot instead of pairing its identity with stale state.
	 * Returns false when the session folder is gone: the session was deleted, and its jobs with it.
	 */
	private writeState(path: string, state: CronJobsState): boolean {
		let written: CronJobsFileIdentity | undefined;
		try {
			written = writeJobsState(path, state);
		} catch (error) {
			// An unpersisted state must not survive in the snapshot.
			this.stateSnapshots.delete(path);
			if (
				this.sessionArtifactMode &&
				(error as NodeJS.ErrnoException).code === "ENOENT" &&
				!existsSync(dirname(path))
			)
				return false;
			throw error;
		}
		const identity = statJobsFileIdentity(path);
		if (identity && written && isSameJobsFileIdentity(written, identity)) {
			this.stateSnapshots.set(path, { identity, state: deepFreezeJobsState(roundTripJobsState(state)) });
		} else {
			this.stateSnapshots.delete(path);
		}
		return true;
	}

	private readJobs(): AgentCronJob[] {
		return this.readStates().flatMap(withScheduleErrors);
	}

	private readStates(): CronJobsState[] {
		if (this.sessionArtifactMode) {
			return [...this.sessionArtifactFiles.values()].map((path) => this.readState(path));
		}
		return [this.readState(this.requireFilePath())];
	}

	/**
	 * Applies the mutator twice (lock-free probe to find changeable paths, then for
	 * real under those paths' locks); the mutator must be pure apart from its return value.
	 */
	private async mutateStates<T>(
		mutator: (state: CronJobsState) => CronJobsStateMutation<T>,
		lockAll = false,
		skipUnreadable = false,
	): Promise<CronJobsStateMutation<T>> {
		const paths = this.sessionArtifactMode ? [...this.sessionArtifactFiles.values()] : [this.requireFilePath()];
		const changedPaths: string[] = [];
		let unreadable: { error: unknown } | undefined;
		for (const path of lockAll ? [] : paths) {
			let current: CronJobsState;
			try {
				current = this.readState(path);
			} catch (error) {
				if (!skipUnreadable) throw error;
				unreadable = { error };
				continue;
			}
			const probe = roundTripJobsState(current);
			const before = JSON.stringify(probe);
			mutator(probe);
			if (JSON.stringify(probe) !== before) {
				changedPaths.push(path);
			}
		}
		// Another session's broken file must not stop a save. With nothing else to save, its error is the answer.
		if (unreadable && changedPaths.length === 0) throw unreadable.error;
		// An empty probe locks every path instead: a change landing in the
		// probe->lock gap is applied under the locks, not missed until restart.
		const pathsToLock = changedPaths.length > 0 ? changedPaths : paths;
		let heartbeatsChanged = false;
		const outcome = await withCronJobsStateLocks(pathsToLock, (locked) => {
			const mutation: CronJobsStateMutation<T> = { dispatches: [], results: [] };
			// A job can have moved to a session that had no folder, or was not registered, when the locks were taken.
			const unlocked = [...this.sessionArtifactFiles.values()].find(
				(path) => lockAll && !locked.has(path) && existsSync(dirname(path)),
			);
			if (unlocked !== undefined) throw new Error(`Cron jobs state changed concurrently: ${unlocked}`);
			// Read every locked file before the first save, so that an unreadable one stops the call while nothing is changed.
			const currentStates = [...locked].map((path) => ({ path, current: this.readState(path) }));
			const failures: unknown[] = [];
			for (const { path, current } of currentStates) {
				try {
					// Mutators work on a private clone, so a mid-edit throw or a cached read
					// never leaks into the published snapshot; the frozen view stays intact.
					const state = roundTripJobsState(current);
					const before = JSON.stringify(state);
					const mutated = mutator(state);
					if (JSON.stringify(state) !== before) {
						if (!this.writeState(path, state)) continue;
						heartbeatsChanged ||=
							heartbeatCatalogSignature(state.jobs) !== heartbeatCatalogSignature(current.jobs);
					}
					mutation.dispatches.push(...mutated.dispatches);
					// In the same step as the save, so that a job never looks neither due nor claimed.
					for (const { id, job } of mutated.dispatches) this.ownDispatchIds.set(id, job.schedule);
					mutation.results.push(...mutated.results);
				} catch (error) {
					failures.push(error);
				}
			}
			// Saved claims must reach the scheduler. A job whose save failed stays due, so a later claim that saves nothing reports the error.
			if (failures.length > 0 && mutation.dispatches.length === 0) throw failures[0];
			return mutation;
		});
		// Only this mutation's own writes notify; an external racing write must not fire a spurious event.
		if (heartbeatsChanged) this.notifyHeartbeatChange();
		return outcome;
	}

	/**
	 * Recomputes the mutation from the state read under the changed paths' locks (all
	 * paths when the probe changes nothing). The mutator must be pure apart from its
	 * return value; only the locked pass's result is returned.
	 */
	private async writeJobs<T>(
		mutate: (current: readonly AgentCronJob[]) => { jobs: readonly AgentCronJob[]; result: T },
	): Promise<T> {
		const previousHeartbeats = heartbeatCatalogSignature(this.readJobs());
		let result: T;
		if (this.sessionArtifactMode) {
			const apply = (currentBySessionId: ReadonlyMap<string, CronJobsState>) => {
				const mutation = mutate([...currentBySessionId.values()].flatMap((state) => state.jobs));
				const unregistered = mutation.jobs.find((job) => !this.sessionArtifactFiles.has(job.sessionId));
				if (unregistered) {
					throw new Error(`Cron job ${unregistered.id} targets an unregistered session artifact`);
				}
				const next = partitionJobsStates(currentBySessionId, mutation.jobs);
				const changedSessionIds = [...this.sessionArtifactFiles.keys()].filter(
					(sessionId) => JSON.stringify(currentBySessionId.get(sessionId)) !== JSON.stringify(next.get(sessionId)),
				);
				return { mutation, next, changedSessionIds };
			};
			const readAll = () =>
				new Map([...this.sessionArtifactFiles].map(([sessionId, path]) => [sessionId, this.readState(path)]));
			const before = readAll();
			const probe = apply(before);
			// Empty probe: lock every path, as mutateStates does.
			const lockedSessionIds =
				probe.changedSessionIds.length > 0 ? probe.changedSessionIds : [...this.sessionArtifactFiles.keys()];
			const pathsToLock = lockedSessionIds.map((sessionId) => this.sessionArtifactFiles.get(sessionId)!);
			// Only a first job may create the folder. A session that had jobs can be deleted by now.
			for (const sessionId of probe.changedSessionIds) {
				const { jobs, dispatches } = before.get(sessionId)!;
				if (jobs.length + dispatches.length === 0) createJobsFolder(this.sessionArtifactFiles.get(sessionId)!);
			}
			result = await withCronJobsStateLocks(pathsToLock, (locked) => {
				const current = readAll();
				const { mutation, next, changedSessionIds } = apply(current);
				// A concurrent writer must not make an unlocked path changeable: fail closed, before the first save.
				const unlocked = changedSessionIds.find(
					(sessionId) => !locked.has(this.sessionArtifactFiles.get(sessionId)!),
				);
				if (unlocked !== undefined) {
					throw new Error(`Cron jobs state changed concurrently for session ${unlocked}`);
				}
				const gainsJob = (sessionId: string) => {
					const knownIds = new Set(current.get(sessionId)!.jobs.map((job) => job.id));
					return next.get(sessionId)!.jobs.some((job) => !knownIds.has(job.id));
				};
				// Save a moved job in its new session first, so a refused move leaves it in the old one.
				const gaining = changedSessionIds.filter(gainsJob);
				for (const sessionId of new Set([...gaining, ...changedSessionIds])) {
					const written = this.writeState(this.sessionArtifactFiles.get(sessionId)!, next.get(sessionId)!);
					if (!written && gaining.includes(sessionId)) {
						throw new Error(`Cannot save a new job for session ${sessionId}: its folder was deleted`);
					}
				}
				return mutation.result;
			});
		} else {
			const path = this.requireFilePath();
			createJobsFolder(path);
			result = await withCronJobsStateLocks([path], () => {
				const current = this.readState(path);
				const mutation = mutate(current.jobs);
				const next: CronJobsState = { jobs: [...mutation.jobs], dispatches: current.dispatches };
				if (JSON.stringify(next) !== JSON.stringify(current)) {
					this.writeState(path, next);
				}
				return mutation.result;
			});
		}
		if (heartbeatCatalogSignature(this.readJobs()) !== previousHeartbeats) {
			this.notifyHeartbeatChange();
		}
		return result;
	}

	private notifyHeartbeatChange(): void {
		for (const listener of this.heartbeatChangeListeners) {
			listener();
		}
	}

	private requireFilePath(): string {
		if (!this.filePath) {
			throw new Error("Cron job store does not have a legacy file path");
		}
		return this.filePath;
	}
}

export function migrateLegacyCronJobsToSessionArtifacts(
	filePath: string,
	options: { isSessionOwned?: (job: AgentCronJob) => boolean; now?: Date } = {},
): number {
	const now = options.now ?? new Date();
	const legacyState = readJobsState(filePath);
	recoverInterruptedInState(legacyState, now, []);
	const jobs = legacyState.jobs.map((job) => {
		if (
			!options.isSessionOwned ||
			options.isSessionOwned(job) ||
			(job.status !== "active" && job.status !== "paused")
		) {
			return job;
		}
		return withoutNextRunAt({ ...job, status: "cancelled", updatedAt: now.toISOString() });
	});
	if (jobs.length === 0) {
		return 0;
	}
	const jobsByArtifact = new Map<string, AgentCronJob[]>();
	for (const job of jobs) {
		const artifactPath = join(
			getSessionArtifactPathForFile(resolve(job.sessionFile), job.sessionId),
			SESSION_SCHEDULED_JOBS_FILENAME,
		);
		const grouped = jobsByArtifact.get(artifactPath) ?? [];
		grouped.push(job);
		jobsByArtifact.set(artifactPath, grouped);
	}
	for (const [artifactPath, artifactJobs] of jobsByArtifact) {
		writeJobsFile(artifactPath, artifactJobs, true);
	}
	renameSync(filePath, `${filePath}.migrated-${Date.now()}`);
	return jobs.length;
}

export class AgentCronScheduler {
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** When the current timer is due, in milliseconds since the epoch. */
	private nextCheckAt: number | undefined;
	private running = false;
	private stopped = true;
	private hasStarted = false;
	private readonly dispatchLanes = new Map<string, Promise<void>>();
	/** Set once startup recovery landed; a failed recovery is retried by the next claim instead of being skipped. */
	private recovered = false;
	/** Results whose write failed; a dispatch record left behind would make every later claim skip its job. */
	private readonly unrecordedResults = new Map<string, Parameters<AgentCronJobStore["recordDispatchResult"]>[1]>();

	constructor(
		private readonly store: AgentCronJobStore,
		private readonly hooks: AgentCronSchedulerHooks,
	) {}

	start(): void {
		this.stopped = false;
		this.hasStarted = true;
		// A stale dispatch record would make claimDue skip a due job, so the first claim recovers first.
		this.scheduleNext(this.recovered ? undefined : 0);
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	wake(): void {
		if (this.stopped) {
			return;
		}
		this.scheduleNext(0);
	}

	async runDue(now = this.now()): Promise<number> {
		if (this.running || (this.stopped && this.hasStarted)) {
			return 0;
		}
		this.running = true;
		const dispatches: Array<{ dispatch: AgentCronDispatch; endDispatch?: () => void }> = [];
		let claimedDispatches: AgentCronDispatch[] | undefined;
		try {
			if (this.hasStarted && !this.recovered) {
				await this.store.recoverInterruptedDispatches(this.now());
				this.recovered = true;
				if (this.stopped) return 0;
			}
			// A copy, so that a result whose save fails during this loop waits for the next check.
			for (const [dispatchId, result] of [...this.unrecordedResults]) {
				// A job file that cannot be saved must not hold back the jobs of other sessions.
				try {
					await this.store.recordDispatchResult(dispatchId, result);
					this.unrecordedResults.delete(dispatchId);
				} catch (error) {
					this.reportRunDueError(error);
					if (this.stopped && this.hasStarted) return 0;
				}
			}
			if (this.stopped && this.hasStarted) return 0;
			claimedDispatches = await this.store.claimDue(
				now,
				this.now(),
				() => !(this.stopped && this.hasStarted),
				this.unrecordedResults,
				this.hooks.isHeld,
			);
			for (const dispatch of claimedDispatches) {
				dispatches.push({ dispatch, endDispatch: this.hooks.beginDispatch?.(dispatch) });
			}
		} catch (error) {
			for (const claimed of dispatches) claimed.endDispatch?.();
			if (claimedDispatches) {
				await this.store.recoverInterruptedDispatchesById(
					claimedDispatches.map((dispatch) => dispatch.id),
					this.now(),
				);
			}
			throw error;
		} finally {
			this.running = false;
			if (!this.stopped) {
				this.scheduleNext();
			}
		}
		const results = await Promise.all(
			dispatches.map(({ dispatch, endDispatch }) => this.queueDispatch(dispatch, endDispatch)),
		);
		return results.filter((result) => result !== "skipped" && result !== "held").length;
	}

	private queueDispatch(
		dispatch: AgentCronDispatch,
		endDispatch?: () => void,
	): Promise<AgentCronJobRunResult | undefined> {
		const laneKey = dispatch.job.activeSessionId;
		const previous = this.dispatchLanes.get(laneKey) ?? Promise.resolve();
		const task = previous
			.catch(() => undefined)
			.then(async (): Promise<AgentCronJobRunResult | undefined> => {
				try {
					let job: AgentCronJob | undefined;
					try {
						job = this.store.getClaimedJob(dispatch.job.id);
					} catch (error) {
						// Nobody took the prompt, so the job stays due.
						await this.recordResult(dispatch.id, { now: this.now(), outcome: "held" });
						throw error;
					}
					if (!job) {
						await this.recordResult(dispatch.id, { now: this.now(), outcome: "skipped" });
						return "skipped";
					}
					let runResult: AgentCronJobRunResult | undefined;
					let error: unknown;
					try {
						runResult = await this.hooks.runJob(job, dispatch.scheduledFor, () =>
							this.store.acceptDispatch(dispatch.id),
						);
					} catch (runError) {
						error = runError;
						this.hooks.onError?.(job, runError);
					}
					await this.recordResult(dispatch.id, {
						now: this.now(),
						outcome: error === undefined ? (runResult ?? "ran") : "ran",
						error,
					});
					return runResult;
				} finally {
					endDispatch?.();
				}
			});
		const lane = task.then(
			() => undefined,
			() => undefined,
		);
		this.dispatchLanes.set(laneKey, lane);
		void lane.finally(() => {
			if (this.dispatchLanes.get(laneKey) === lane) {
				this.dispatchLanes.delete(laneKey);
			}
		});
		return task;
	}

	private async recordResult(
		dispatchId: string,
		result: Parameters<AgentCronJobStore["recordDispatchResult"]>[1],
	): Promise<void> {
		try {
			await this.store.recordDispatchResult(dispatchId, result);
		} catch (error) {
			this.unrecordedResults.set(dispatchId, result);
			// runDue rejects only for the first failure of a batch, so a later one needs its own retry.
			// An earlier check stays; it also covers the next due job, so no job file is read here.
			if (!this.stopped) this.scheduleNoLaterThan(RUN_DUE_RETRY_MS);
			throw error;
		}
		// The session can take its next job now, and the hold on a "held" one can have ended meanwhile.
		const delay = this.stopped ? undefined : this.nextCheckDelay();
		if (delay !== undefined) this.scheduleNoLaterThan(delay);
	}

	private scheduleNoLaterThan(delayMs: number): void {
		const checkIn = (this.nextCheckAt ?? Number.POSITIVE_INFINITY) - this.now().getTime();
		this.scheduleNext(Math.max(0, Math.min(checkIn, delayMs)));
	}

	private reportRunDueError(error: unknown): void {
		try {
			this.hooks.onRunDueError?.(error);
		} catch {
			// A throwing report hook must not end the worker or stop other sessions' jobs.
		}
	}

	private scheduleNext(delayMs?: number): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.nextCheckAt = undefined;
		const nextDelay = delayMs ?? this.nextCheckDelay();
		if (nextDelay === undefined) {
			return;
		}
		this.nextCheckAt = this.now().getTime() + nextDelay;
		this.timer = setTimeout(
			() => {
				// A store error must not become an unhandled rejection, which ends a daemon worker.
				this.runDue().catch((error: unknown) => {
					if (!this.stopped) this.scheduleNext(RUN_DUE_RETRY_MS);
					this.reportRunDueError(error);
				});
			},
			Math.min(nextDelay, MAX_TIMEOUT_MS),
		);
	}

	private nextCheckDelay(): number | undefined {
		let next: Date | undefined;
		try {
			next = this.store.nextActiveRunAt(this.unrecordedResults, this.hooks.isHeld, this.now());
		} catch (error) {
			// A failed read must not stop a claimed job from being dispatched.
			this.reportRunDueError(error);
			return RUN_DUE_RETRY_MS;
		}
		const dueIn = next && Math.max(0, next.getTime() - this.now().getTime());
		// An unsaved result needs a retry even when no job is due.
		return this.unrecordedResults.size > 0 ? Math.min(dueIn ?? RUN_DUE_RETRY_MS, RUN_DUE_RETRY_MS) : dueIn;
	}

	private now(): Date {
		return this.hooks.now?.() ?? new Date();
	}
}

export function parseAgentCronSchedule(
	input: string,
	now = new Date(),
): { schedule: AgentCronSchedule; nextRunAt: Date } {
	const text = stripMatchingQuotes(input.trim());
	if (!text) {
		throw new Error("Cron schedule cannot be empty");
	}

	const inMatch = /^in\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i.exec(text);
	if (inMatch) {
		const amount = Number.parseInt(inMatch[1]!, 10);
		const unit = inMatch[2]!.toLowerCase();
		const multiplier = unit.startsWith("m")
			? ONE_MINUTE_MS
			: unit.startsWith("h")
				? 60 * ONE_MINUTE_MS
				: 24 * 60 * ONE_MINUTE_MS;
		return {
			schedule: { kind: "once", expression: text },
			nextRunAt: new Date(now.getTime() + amount * multiplier),
		};
	}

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
		if (intervalMs < 10 * ONE_SECOND_MS) {
			throw new Error("Recurring interval must be at least 10 seconds");
		}
		return {
			schedule: { kind: "interval", expression: text, intervalMs },
			nextRunAt: new Date(now.getTime() + intervalMs),
		};
	}

	if (text.toLowerCase().startsWith("at ")) {
		const when = new Date(text.slice(3).trim());
		if (!Number.isFinite(when.getTime())) {
			throw new Error("Invalid one-shot schedule. Use: at <ISO date>");
		}
		if (when.getTime() <= now.getTime()) {
			throw new Error("One-shot schedule must be in the future");
		}
		return { schedule: { kind: "once", expression: text }, nextRunAt: when };
	}

	const expression = normalizeCronAlias(text);
	const nextRunAt = nextCronRunAfter(expression, now);
	return { schedule: { kind: "cron", expression }, nextRunAt };
}

export function normalizeHeartbeatSchedule(input: string | undefined): string {
	const text = input?.trim();
	if (!text) {
		return DEFAULT_HEARTBEAT_SCHEDULE;
	}
	if (/^\d+\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.test(text)) {
		return `every ${text}`;
	}
	return text;
}

export function normalizeHeartbeatDeliveryMode(value: unknown): AgentHeartbeatDeliveryMode | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (value === "steer" || value === "follow_up") {
		return value;
	}
	throw new Error('Heartbeat delivery mode must be "steer" or "follow_up"');
}

export function resolveHeartbeatStreamingBehavior(
	deliveryMode: AgentHeartbeatDeliveryMode | undefined,
): "steer" | "followUp" {
	return (deliveryMode ?? DEFAULT_HEARTBEAT_DELIVERY_MODE) === "follow_up" ? "followUp" : "steer";
}

export function parseHeartbeatCommand(input: string): ParsedHeartbeatCommand {
	const text = input.replace(/^\/heartbeat\b/, "").trim();
	if (!text || text === "status") {
		return { type: "status" };
	}
	if (text === "pause") {
		return { type: "pause" };
	}
	if (text === "resume") {
		return { type: "resume" };
	}
	if (text === "clear" || text === "stop") {
		return { type: "clear" };
	}

	const leadingDelivery = consumeDeliveryOption(text);
	let deliveryMode = leadingDelivery.deliveryMode;
	let remaining = leadingDelivery.rest;

	const option = consumeEveryOption(remaining);
	if (option) {
		const trailingDelivery = consumeDeliveryOption(option.rest);
		deliveryMode = trailingDelivery.deliveryMode ?? deliveryMode;
		if (!trailingDelivery.rest) {
			throw new Error("Usage: /heartbeat [--every <interval>] [--steer|--follow-up] <instruction>");
		}
		return {
			type: "set",
			schedule: normalizeHeartbeatSchedule(option.interval),
			instruction: trailingDelivery.rest,
			...(deliveryMode ? { deliveryMode } : {}),
		};
	}

	const leadingSchedule = consumeLeadingEverySchedule(remaining);
	if (leadingSchedule) {
		const trailingDelivery = consumeDeliveryOption(leadingSchedule.rest);
		deliveryMode = trailingDelivery.deliveryMode ?? deliveryMode;
		if (!trailingDelivery.rest) {
			throw new Error("Usage: /heartbeat [--every <interval>] [--steer|--follow-up] <instruction>");
		}
		return {
			type: "set",
			schedule: normalizeHeartbeatSchedule(leadingSchedule.interval),
			instruction: trailingDelivery.rest,
			...(deliveryMode ? { deliveryMode } : {}),
		};
	}

	remaining = remaining.trim();
	if (!remaining) {
		throw new Error("Usage: /heartbeat [--every <interval>] [--steer|--follow-up] <instruction>");
	}
	return {
		type: "set",
		schedule: DEFAULT_HEARTBEAT_SCHEDULE,
		instruction: remaining,
		...(deliveryMode ? { deliveryMode } : {}),
	};
}

export function nextRunAtForSchedule(schedule: AgentCronSchedule, after: Date): Date | undefined {
	if (schedule.kind === "once") {
		return undefined;
	}
	if (schedule.kind === "interval") {
		if (!schedule.intervalMs || schedule.intervalMs <= 0) {
			throw new Error(`Invalid interval schedule: ${schedule.expression}`);
		}
		return new Date(after.getTime() + schedule.intervalMs);
	}
	return nextCronRunAfter(schedule.expression, after);
}

export function formatAgentCronJob(job: AgentCronJob): string {
	const next = job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : "-";
	const last = job.lastRunAt ? new Date(job.lastRunAt).toLocaleString() : "-";
	const preview = job.prompt.replace(/\s+/g, " ").slice(0, 80);
	const error = job.lastError ? ` error=${job.lastError}` : "";
	const label = job.label ? ` label="${job.label}"` : "";
	const skipped = job.lastSkippedAt ? ` skipped=${new Date(job.lastSkippedAt).toLocaleString()}` : "";
	return `${job.id} ${job.status}${label} next=${next} last=${last}${skipped} runs=${job.runCount} schedule="${job.schedule.expression}" prompt="${preview}"${error}`;
}

function consumeDeliveryOption(text: string): { deliveryMode: AgentHeartbeatDeliveryMode | undefined; rest: string } {
	let rest = text.trim();
	if (/(?:^|\s)--deliver=?$/i.test(rest)) {
		throw new Error('Heartbeat delivery mode must be "steer" or "follow_up"');
	}
	let deliveryMode: AgentHeartbeatDeliveryMode | undefined;
	let leading = consumeLeadingDeliveryFlag(rest);
	while (leading) {
		deliveryMode = leading.deliveryMode;
		rest = leading.rest.trim();
		leading = consumeLeadingDeliveryFlag(rest);
	}

	let trailing = consumeTrailingDeliveryFlag(rest);
	let trailingDeliveryMode: AgentHeartbeatDeliveryMode | undefined;
	while (trailing) {
		// Consume all trailing flags, but keep the rightmost flag's mode because it
		// is textually latest and should win over earlier flags.
		trailingDeliveryMode ??= trailing.deliveryMode;
		rest = trailing.rest.trim();
		trailing = consumeTrailingDeliveryFlag(rest);
	}
	return { deliveryMode: trailingDeliveryMode ?? deliveryMode, rest };
}

function consumeLeadingDeliveryFlag(
	text: string,
): { deliveryMode: AgentHeartbeatDeliveryMode; rest: string } | undefined {
	const match = /^--(?:deliver(?:=|\s+)(\S+)|(steer)|(follow[-_]up))(?:\s+|$)([\s\S]*)$/i.exec(text);
	if (!match) {
		return undefined;
	}
	return {
		deliveryMode: parseDeliveryModeToken(match[1] ?? match[2] ?? match[3] ?? ""),
		rest: match[4]?.trim() ?? "",
	};
}

function consumeTrailingDeliveryFlag(
	text: string,
): { deliveryMode: AgentHeartbeatDeliveryMode; rest: string } | undefined {
	const deliverWithSpace = /^([\s\S]*?)\s+--deliver\s+(\S+)$/i.exec(text);
	if (deliverWithSpace) {
		return { deliveryMode: parseDeliveryModeToken(deliverWithSpace[2] ?? ""), rest: deliverWithSpace[1] ?? "" };
	}
	const deliverWithEquals = /^([\s\S]*?)\s+--deliver=(\S+)$/i.exec(text);
	if (deliverWithEquals) {
		return { deliveryMode: parseDeliveryModeToken(deliverWithEquals[2] ?? ""), rest: deliverWithEquals[1] ?? "" };
	}
	const shorthand = /^([\s\S]*?)\s+--(steer|follow[-_]up)$/i.exec(text);
	if (shorthand) {
		return { deliveryMode: parseDeliveryModeToken(shorthand[2] ?? ""), rest: shorthand[1] ?? "" };
	}
	return undefined;
}

function parseDeliveryModeToken(token: string): AgentHeartbeatDeliveryMode {
	const normalized = token.toLowerCase().replace("-", "_");
	if (normalized === "steer" || normalized === "follow_up") {
		return normalized;
	}
	throw new Error('Heartbeat delivery mode must be "steer" or "follow_up"');
}

function consumeEveryOption(text: string): { interval: string; rest: string } | undefined {
	const match =
		/^--every(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours))|(\S+))(?:\s+|$)([\s\S]*)$/i.exec(
			text,
		);
	if (!match) {
		return undefined;
	}
	return {
		interval: match[1] ?? match[2] ?? match[3] ?? match[4] ?? "",
		rest: match[5]?.trim() ?? "",
	};
}

function consumeLeadingEverySchedule(text: string): { interval: string; rest: string } | undefined {
	const match =
		/^(every|each)\s+\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\b/i.exec(text);
	if (!match) {
		return undefined;
	}
	return {
		interval: match[0],
		rest: text
			.slice(match[0].length)
			.trim()
			// Strip only a standalone "--" separator, never a flag like "--follow-up".
			.replace(/^--(?=\s|$)/, "")
			.trim(),
	};
}

export function isHeartbeatCronJob(job: AgentCronJob): boolean {
	return job.source === "heartbeat" || job.source === "rlm_heartbeat";
}

export function shouldDeferHeartbeatCronJob(job: AgentCronJob, activity: HeartbeatCronSessionActivity): boolean {
	if (!isHeartbeatCronJob(job)) {
		return false;
	}
	// States where delivering a heartbeat is unsafe or would stack redundant work,
	// regardless of delivery mode.
	const busyBesidesStreaming =
		activity.isCompacting === true ||
		activity.isRetrying === true ||
		activity.isBashRunning ||
		activity.hasPendingSessionWork ||
		(!activity.isStreaming && activity.unfinishedActionCount > 0);
	if (busyBesidesStreaming) {
		return true;
	}
	// "steer" heartbeats interrupt the current turn, so a plain streaming turn must
	// not defer them; "follow_up" heartbeats wait, so streaming still defers.
	if (resolveHeartbeatStreamingBehavior(job.deliveryMode) === "steer") {
		return false;
	}
	return activity.isStreaming;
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
			"Unsupported cron schedule. Use 'in 10m', 'at <ISO date>', @hourly, or five fields: minute hour day month weekday",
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

function isDueJob(job: AgentCronJob, now: Date): boolean {
	return job.status === "active" && hasNextRunAt(job) && Date.parse(job.nextRunAt!) <= now.getTime();
}

/** A saved file can hold a missing or damaged next time. */
function hasNextRunAt(job: AgentCronJob): boolean {
	return typeof job.nextRunAt === "string" && Number.isFinite(Date.parse(job.nextRunAt));
}

// A contended cross-process lock retries asynchronously so it never blocks the event loop.
const CRON_JOBS_LOCK_ATTEMPTS = 100;
const CRON_JOBS_LOCK_RETRY_MS = 10;

/** Returns undefined when the folder of the jobs file is gone, such as after a session delete. */
async function acquireCronJobsLock(path: string): Promise<(() => Promise<void>) | undefined> {
	for (let attempt = 0; attempt < CRON_JOBS_LOCK_ATTEMPTS; attempt++) {
		let lockCompromised = false;
		try {
			const release = await lock(path, {
				realpath: false,
				lockfilePath: `${path}.lock`,
				stale: 30_000,
				onCompromised: () => {
					lockCompromised = true;
				},
			});
			if (lockCompromised) {
				await release().catch(() => undefined);
				throw new Error(`Cron jobs lock compromised: ${path}`);
			}
			return release;
		} catch (error) {
			if (lockCompromised) {
				throw new Error(`Cron jobs lock compromised: ${path}`);
			}
			// ENOENT can also mean that another process removed the lock itself; that is an error.
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(dirname(path))) return undefined;
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || attempt === CRON_JOBS_LOCK_ATTEMPTS - 1) {
				throw error;
			}
			await new Promise((resolveDelay) => setTimeout(resolveDelay, CRON_JOBS_LOCK_RETRY_MS));
		}
	}
	throw new Error(`Could not coordinate scheduled jobs: ${path}`);
}

/** One entry per `withCronJobsStateLocks` call that has not released its locks yet. */
const stateLockCalls = new Set<Promise<void>>();

/**
 * Resolves once no state lock is held or being acquired. A process that exits right
 * after, without another await, leaves no lock directory behind.
 */
export async function waitForCronJobsStateLocks(): Promise<void> {
	do {
		await Promise.all(stateLockCalls);
		// A caller may start its next call from a continuation; let those run before looking again.
		await new Promise((resolveTurn) => setImmediate(resolveTurn));
	} while (stateLockCalls.size > 0);
}

/**
 * Serialize a read-modify-write against other processes: acquisition retries
 * asynchronously, and the critical section runs synchronously once held.
 * A path without a folder is not locked. A caller that may write a first job creates the folder before.
 */
async function withCronJobsStateLocks<T>(
	paths: readonly string[],
	action: (locked: ReadonlySet<string>) => T,
): Promise<T> {
	const releases: Array<() => Promise<void>> = [];
	const locked = new Set<string>();
	let endCall = () => {};
	const call = new Promise<void>((resolveCall) => {
		endCall = resolveCall;
	});
	stateLockCalls.add(call);
	try {
		for (const path of [...new Set(paths)].sort()) {
			const release = await acquireCronJobsLock(path);
			if (!release) continue;
			releases.push(release);
			locked.add(path);
		}
		return action(locked);
	} finally {
		for (const release of releases.reverse()) {
			await release().catch(() => undefined);
		}
		stateLockCalls.delete(call);
		endCall();
	}
}

/** Stat a jobs file for snapshot identity; a missing file has no identity and no snapshot. */
function statJobsFileIdentity(path: string): CronJobsFileIdentity | undefined {
	try {
		const stats = statSync(path);
		return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs };
	} catch {
		return undefined;
	}
}

function isSameJobsFileIdentity(left: CronJobsFileIdentity, right: CronJobsFileIdentity): boolean {
	return (
		left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs
	);
}

/** The bytes just written parse back to this state; a published snapshot must equal a fresh read of them (undefined-valued keys that serialization drops do not reappear). */
function roundTripJobsState(state: CronJobsState): CronJobsState {
	return JSON.parse(JSON.stringify(state)) as CronJobsState;
}

/**
 * Freeze a state graph (state, jobs, schedules, dispatches) in place so every
 * read serves a read-only view: an in-place edit of a returned job throws
 * instead of reaching the snapshot or a later publish.
 */
function deepFreezeJobsState(state: CronJobsState): CronJobsState {
	for (const job of state.jobs) {
		Object.freeze(job.schedule);
		Object.freeze(job);
	}
	for (const dispatch of state.dispatches) {
		Object.freeze(dispatch);
	}
	Object.freeze(state.jobs);
	Object.freeze(state.dispatches);
	return Object.freeze(state);
}

/** Served while a jobs file is missing; frozen like every other read view. */
const EMPTY_JOBS_STATE = deepFreezeJobsState({ jobs: [], dispatches: [] });

function readJobsState(path: string): CronJobsState {
	if (!existsSync(path)) {
		return { jobs: [], dispatches: [] };
	}
	const parsed = JSON.parse(readFileSync(path, "utf-8")) as CronJobsFile;
	return {
		jobs: Array.isArray(parsed.jobs) ? parsed.jobs.filter(isAgentCronJob) : [],
		dispatches: Array.isArray(parsed.dispatches) ? parsed.dispatches.filter(isAgentCronDispatchRecord) : [],
	};
}

/**
 * The jobs as readers see them. An active job without a usable next time never runs, so its error says why.
 * This error is never saved, so it ends with its cause. A running job may have no next time.
 */
function withScheduleErrors(state: CronJobsState): AgentCronJob[] {
	const running = new Set(state.dispatches.map(({ jobId }) => jobId));
	return state.jobs.map((job) => {
		if (job.status !== "active" || running.has(job.id) || hasNextRunAt(job)) return job;
		let lastError = "Missing or invalid next run time";
		try {
			nextRunAtForSchedule(job.schedule, new Date());
		} catch (error) {
			lastError = errorMessage(error);
		}
		if (job.lastError && typeof job.lastError === "string") lastError += `. Earlier error: ${job.lastError}`;
		return Object.freeze({ ...withoutNextRunAt(job), lastError });
	});
}

function createJobsFolder(path: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
}

function writeJobsFile(path: string, jobs: readonly AgentCronJob[], mergeCurrent: boolean): void {
	createJobsFolder(path);
	const current = readJobsState(path);
	writeJobsState(path, {
		jobs: mergeCurrent ? mergeFreshJobs(current.jobs, jobs) : [...jobs],
		dispatches: current.dispatches,
	});
}

/**
 * Persist a state atomically and report the stat identity the written file
 * carries after the rename (the temp file keeps dev/ino/size/mtime across it),
 * so a caller can verify that a later stat still shows this write's file.
 */
function writeJobsState(path: string, state: CronJobsState): CronJobsFileIdentity | undefined {
	let written: CronJobsFileIdentity | undefined;
	// One fsync per write: losing the atomic rename after a power failure rolls
	// back to the previous valid file, which recovery already tolerates.
	writeFileAtomicSync(path, `${JSON.stringify(state, null, 2)}\n`, {
		mode: 0o600,
		fsync: true,
		beforeRename: (tempPath) => {
			written = statJobsFileIdentity(tempPath);
		},
	});
	return written;
}

function recordDispatchResultInState(
	state: CronJobsState,
	dispatchId: string,
	result: { now?: Date; outcome: AgentCronJobRunResult; error?: unknown },
	claimedSchedule?: AgentCronJob["schedule"],
): AgentCronJob[] {
	const dispatch = state.dispatches.find((candidate) => candidate.id === dispatchId);
	if (!dispatch) {
		return [];
	}
	const now = result.now ?? new Date();
	state.dispatches = state.dispatches.filter((candidate) => candidate.id !== dispatchId);
	const updated: AgentCronJob[] = [];
	state.jobs = state.jobs.map((job) => {
		if (job.id !== dispatch.jobId || job.status !== "active") {
			return job;
		}
		if (result.outcome === "held") {
			// The run still waits when the job is still active and its schedule is the same as at the claim, also
			// after it fell due again, was paused and resumed, or got the same schedule set again.
			if (JSON.stringify(job.schedule) !== JSON.stringify(claimedSchedule ?? job.schedule)) return job;
			const held = { ...job, nextRunAt: dispatch.scheduledFor, updatedAt: now.toISOString() };
			updated.push(held);
			return held;
		}
		if (result.outcome === "skipped" && result.error === undefined) {
			const skipped = advanceSchedule(
				{
					...job,
					status: job.schedule.kind === "once" ? ("completed" as const) : job.status,
					lastSkippedAt: now.toISOString(),
					updatedAt: now.toISOString(),
				},
				now,
			);
			updated.push(skipped);
			return skipped;
		}
		const ran = {
			...job,
			status: job.schedule.kind === "once" ? ("completed" as const) : job.status,
			lastRunAt: now.toISOString(),
			lastError: result.error === undefined ? undefined : errorMessage(result.error),
			runCount: job.runCount + 1,
			updatedAt: now.toISOString(),
		};
		updated.push(ran);
		return ran;
	});
	return updated;
}

/** Dispatches whose run ended but whose result is not saved yet. */
type UnsavedDispatches = Pick<ReadonlyMap<string, unknown>, "has">;

function unsavedJobIds(state: CronJobsState, unsaved?: UnsavedDispatches): Set<string> {
	return new Set(state.dispatches.filter(({ id }) => unsaved?.has(id)).map(({ jobId }) => jobId));
}

/** Sets the next time of a job. A schedule without one stops only this job, not the claim of the others. */
function advanceSchedule(job: AgentCronJob, after: Date): AgentCronJob {
	try {
		const nextRunAt = nextRunAtForSchedule(job.schedule, after)?.toISOString();
		return nextRunAt ? { ...job, nextRunAt } : withoutNextRunAt(job);
	} catch {
		// withScheduleErrors shows the reason.
		return withoutNextRunAt(job);
	}
}

/** The claimed jobs, and the sessions with a claim that has no saved result. */
function openClaims(state: CronJobsState) {
	const jobIds = new Set(state.dispatches.map((dispatch) => dispatch.jobId));
	const running = state.jobs.filter((job) => jobIds.has(job.id));
	return { jobIds, sessionIds: new Set(running.map((job) => job.activeSessionId)) };
}

function claimDueInState(
	state: CronJobsState,
	dueAt: Date,
	claimedAt: Date,
	unsavedDispatches: UnsavedDispatches | undefined,
	isHeld: (job: AgentCronJob) => boolean,
): AgentCronDispatch[] {
	const dispatches: AgentCronDispatch[] = [];
	const unsaved = unsavedJobIds(state, unsavedDispatches);
	const { jobIds: claimedJobIds, sessionIds: busySessionIds } = openClaims(state);
	const claimable = state.jobs.filter((job) => isDueJob(job, dueAt) && !unsaved.has(job.id) && !isHeld(job));
	/** For each idle session, the job with the earliest due time. */
	const nextJobs = new Map<string, AgentCronJob>();
	for (const job of claimable) {
		if (claimedJobIds.has(job.id) || busySessionIds.has(job.activeSessionId)) continue;
		const earliest = nextJobs.get(job.activeSessionId);
		if (!earliest || compareOptionalIso(job.nextRunAt, earliest.nextRunAt) < 0) {
			nextJobs.set(job.activeSessionId, job);
		}
	}
	state.jobs = state.jobs.map((job) => {
		const isNext = nextJobs.get(job.activeSessionId) === job;
		if (!isNext && !(claimedJobIds.has(job.id) && claimable.includes(job))) {
			return job;
		}
		const scheduledFor = job.nextRunAt!;
		const advanced = advanceSchedule({ ...job, updatedAt: claimedAt.toISOString() }, claimedAt);
		if (!isNext) {
			return { ...advanced, lastSkippedAt: claimedAt.toISOString() };
		}
		const dispatch: AgentCronDispatchRecord = {
			id: randomUUID(),
			jobId: job.id,
			claimedAt: claimedAt.toISOString(),
			scheduledFor,
		};
		state.dispatches.push(dispatch);
		dispatches.push({ id: dispatch.id, job: advanced, scheduledFor });
		return advanced;
	});
	return dispatches;
}

function recoverDispatches(now: Date, dispatchIds?: ReadonlySet<string>): (state: CronJobsState) => AgentCronJob[] {
	return (state) => {
		const recovered: AgentCronJob[] = [];
		recoverInterruptedInState(state, now, recovered, dispatchIds);
		return recovered;
	};
}

function recoverInterruptedInState(
	state: CronJobsState,
	now: Date,
	recovered: AgentCronJob[],
	dispatchIds?: ReadonlySet<string>,
): void {
	const interrupted = dispatchIds
		? state.dispatches.filter((dispatch) => dispatchIds.has(dispatch.id))
		: state.dispatches;
	if (interrupted.length === 0) {
		return;
	}
	const interruptedIds = new Set(interrupted.map((dispatch) => dispatch.jobId));
	state.dispatches = dispatchIds ? state.dispatches.filter((dispatch) => !dispatchIds.has(dispatch.id)) : [];
	state.jobs = state.jobs.map((job) => {
		if (!interruptedIds.has(job.id) || job.status !== "active") {
			return job;
		}
		const next = {
			...job,
			status: job.schedule.kind === "once" ? ("completed" as const) : job.status,
			lastError: "Interrupted before scheduled operation completion",
			updatedAt: now.toISOString(),
		};
		recovered.push(next);
		return next;
	});
}

/** Partitions the next catalog by session id; each dispatch record follows its job's artifact. */
function partitionJobsStates(
	currentBySessionId: ReadonlyMap<string, CronJobsState>,
	jobs: readonly AgentCronJob[],
): Map<string, CronJobsState> {
	const sessionIdByJobId = new Map(jobs.map((job) => [job.id, job.sessionId] as const));
	const dispatches = [...currentBySessionId.values()].flatMap((state) => state.dispatches);
	const next = new Map<string, CronJobsState>();
	for (const sessionId of currentBySessionId.keys()) {
		next.set(sessionId, {
			jobs: jobs.filter((job) => job.sessionId === sessionId),
			dispatches: dispatches.filter((dispatch) => sessionIdByJobId.get(dispatch.jobId) === sessionId),
		});
	}
	return next;
}

function mergeFreshJobs(currentJobs: readonly AgentCronJob[], nextJobs: readonly AgentCronJob[]): AgentCronJob[] {
	const merged = new Map<string, AgentCronJob>();
	for (const job of currentJobs) {
		merged.set(job.id, job);
	}
	for (const job of nextJobs) {
		const current = merged.get(job.id);
		if (!current || isAtLeastAsFresh(job, current)) {
			merged.set(job.id, job);
		}
	}
	return [...merged.values()];
}

function isAtLeastAsFresh(candidate: AgentCronJob, current: AgentCronJob): boolean {
	const candidateTime = Date.parse(candidate.updatedAt);
	const currentTime = Date.parse(current.updatedAt);
	if (!Number.isFinite(currentTime)) {
		return true;
	}
	if (!Number.isFinite(candidateTime)) {
		return false;
	}
	return candidateTime >= currentTime;
}

function compareOptionalIso(left: string | undefined, right: string | undefined): number {
	if (left === right) {
		return 0;
	}
	if (left === undefined) {
		return 1;
	}
	if (right === undefined) {
		return -1;
	}
	return Date.parse(left) - Date.parse(right);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function normalizeOptionalLabel(label: string | undefined): string | undefined {
	const trimmed = label?.trim();
	return trimmed ? trimmed : undefined;
}

function withoutNextRunAt(job: AgentCronJob): AgentCronJob {
	const { nextRunAt: _nextRunAt, ...rest } = job;
	return rest;
}

function isAgentCronJob(value: unknown): value is AgentCronJob {
	if (!value || typeof value !== "object") {
		return false;
	}
	const candidate = value as Partial<AgentCronJob>;
	return (
		typeof candidate.id === "string" &&
		(candidate.status === "active" ||
			candidate.status === "paused" ||
			candidate.status === "completed" ||
			candidate.status === "cancelled") &&
		(candidate.source === undefined ||
			candidate.source === "cron" ||
			candidate.source === "heartbeat" ||
			candidate.source === "rlm_heartbeat") &&
		(candidate.runtimeKind === undefined ||
			candidate.runtimeKind === "top-level" ||
			candidate.runtimeKind === "subagent") &&
		(candidate.deliveryMode === undefined ||
			candidate.deliveryMode === "steer" ||
			candidate.deliveryMode === "follow_up") &&
		typeof candidate.activeSessionId === "string" &&
		typeof candidate.sessionId === "string" &&
		typeof candidate.sessionFile === "string" &&
		typeof candidate.cwd === "string" &&
		(candidate.label === undefined || typeof candidate.label === "string") &&
		typeof candidate.prompt === "string" &&
		typeof candidate.schedule === "object" &&
		candidate.schedule !== null &&
		(candidate.schedule.kind === "once" ||
			candidate.schedule.kind === "cron" ||
			(candidate.schedule.kind === "interval" &&
				typeof candidate.schedule.intervalMs === "number" &&
				candidate.schedule.intervalMs > 0)) &&
		typeof candidate.schedule.expression === "string" &&
		typeof candidate.createdAt === "string" &&
		typeof candidate.updatedAt === "string" &&
		typeof candidate.runCount === "number"
	);
}

function isAgentCronDispatchRecord(value: unknown): value is AgentCronDispatchRecord {
	if (!value || typeof value !== "object") {
		return false;
	}
	const candidate = value as Partial<AgentCronDispatchRecord>;
	return (
		typeof candidate.id === "string" &&
		typeof candidate.jobId === "string" &&
		typeof candidate.claimedAt === "string" &&
		typeof candidate.scheduledFor === "string"
	);
}
