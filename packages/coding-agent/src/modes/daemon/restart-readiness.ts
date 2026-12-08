import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { type AgentCronJob, isHeartbeatCronJob } from "../../core/cron-jobs.js";

const Job = Type.Object(
	{
		id: Type.String(),
		kind: Type.Union([Type.Literal("cron"), Type.Literal("heartbeat")]),
		nextRunAt: Type.String(),
	},
	{ additionalProperties: false },
);
const Session = Type.Object(
	{
		sessionId: Type.String(),
		activeSessionId: Type.Optional(Type.String()),
		sessionName: Type.Optional(Type.String()),
		busyReasons: Type.Array(Type.String()),
		waitingOnUser: Type.Array(
			Type.Union([
				Type.Literal("select"),
				Type.Literal("confirm"),
				Type.Literal("input"),
				Type.Literal("editor"),
				Type.Literal("questionnaire"),
			]),
		),
		children: Type.Array(
			Type.Object(
				{
					id: Type.String(),
					parentId: Type.Optional(Type.String()),
					sessionName: Type.Optional(Type.String()),
					status: Type.Union([
						Type.Literal("queued"),
						Type.Literal("running"),
						Type.Literal("done"),
						Type.Literal("error"),
						Type.Literal("cancelled"),
					]),
				},
				{ additionalProperties: false },
			),
		),
		dueJobs: Type.Array(Job),
		unknown: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
const Sessions = Type.Array(Session);
const Report = Type.Object(
	{
		sampledAt: Type.String(),
		horizonMinutes: Type.Number(),
		sessions: Sessions,
		unknown: Type.Array(Type.String()),
	},
	{ additionalProperties: false },
);

export type RestartReadinessSession = Static<typeof Session>;
export type RestartReadinessReport = Static<typeof Report>;

export function parseRestartReadinessSessions(data: unknown): RestartReadinessSession[] | undefined {
	return Value.Check(Sessions, data) ? data : undefined;
}

export function parseRestartReadinessReport(data: unknown): RestartReadinessReport | undefined {
	return Value.Check(Report, data) ? data : undefined;
}

export function restartReadinessDeadline(sampledAt: number, horizonMinutes: number): number | undefined {
	const deadline = sampledAt + horizonMinutes * 60_000;
	return Number.isSafeInteger(horizonMinutes) && horizonMinutes >= 0 && Number.isSafeInteger(deadline)
		? deadline
		: undefined;
}

export function dueRestartJob(job: AgentCronJob, dueBefore: number): Static<typeof Job> | undefined {
	if (job.status !== "active" || !job.nextRunAt) return undefined;
	const dueAt = Date.parse(job.nextRunAt);
	if (!Number.isFinite(dueAt) || dueAt > dueBefore) return undefined;
	return { id: job.id, kind: isHeartbeatCronJob(job) ? "heartbeat" : "cron", nextRunAt: job.nextRunAt };
}

export function emptyRestartReadinessSession(sessionId: string): RestartReadinessSession {
	return { sessionId, busyReasons: [], waitingOnUser: [], children: [], dueJobs: [] };
}

// A job can keep running after its session passivates. Join on durable session ID,
// and include a schedule-only row if no resident session owns that ID.
export function addDueRestartJob(
	sessions: Map<string, RestartReadinessSession>,
	job: AgentCronJob,
	dueBefore: number,
	sessionName?: string,
): void {
	const due = dueRestartJob(job, dueBefore);
	if (!due) return;
	const session = sessions.get(job.sessionId) ?? { ...emptyRestartReadinessSession(job.sessionId), sessionName };
	session.dueJobs.push(due);
	sessions.set(job.sessionId, session);
}
