import { createHash } from "node:crypto";
import stripAnsi from "strip-ansi";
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

import { DaemonRestartPolicyRefusedError } from "./daemon-errors.js";

const BlockerId = Type.String({ pattern: "^[a-f0-9]{64}$" });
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
		dialogBlockerIds: Type.Optional(Type.Array(BlockerId)),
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
		blockerIds: Type.Optional(Type.Array(BlockerId)),
	},
	{ additionalProperties: false },
);

const RestartPolicy = Type.Object(
	{ horizonMinutes: Type.Integer({ minimum: 0 }), confirmed: Type.Array(BlockerId) },
	{ additionalProperties: false },
);
export type RestartPolicy = Static<typeof RestartPolicy>;
export function parseRestartPolicy(value: unknown): RestartPolicy {
	if (!Value.Check(RestartPolicy, value) || restartReadinessDeadline(Date.now(), value.horizonMinutes) === undefined) {
		throw new DaemonRestartPolicyRefusedError("Invalid restart policy");
	}
	return value;
}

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

interface RestartBlocker {
	readonly id: string;
	readonly label: string;
}

export function restartBlocker(label: string, ...identity: string[]): RestartBlocker {
	return {
		label: stripAnsi(label).replace(/[\u0000-\u001F\u007F-\u009F]+/g, " "),
		id: createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
	};
}

export function sessionRestartBlockers(session: RestartReadinessSession): RestartBlocker[] {
	const label = stripAnsi(session.sessionName ?? session.activeSessionId ?? session.sessionId).replace(
		/[\u0000-\u001F\u007F-\u009F]+/g,
		" ",
	);
	const identity = [session.sessionId, session.activeSessionId ?? ""];
	const blockers = [];
	if (session.busyReasons.length > 0) {
		blockers.push(restartBlocker(`${label}: ${session.busyReasons.join("; ")}`, "busy", ...identity));
	}
	for (const [i, method] of session.waitingOnUser.entries()) {
		const id = session.dialogBlockerIds?.[i];
		if (!id) throw new DaemonRestartPolicyRefusedError(`${label}: dialog identity unavailable`);
		blockers.push({ id, label: `${label}: waiting on user (${method})` });
	}
	for (const child of session.children) {
		if (child.status === "queued" || child.status === "running") {
			blockers.push(
				restartBlocker(
					`${label}: child ${child.sessionName ?? child.id} (${child.status})`,
					"child",
					...identity,
					child.id,
				),
			);
		}
	}
	for (const job of session.dueJobs) {
		blockers.push(
			restartBlocker(
				`${label}: ${job.kind} ${job.id} due ${job.nextRunAt}`,
				"job",
				session.sessionId,
				job.id,
				job.nextRunAt,
			),
		);
	}
	if (session.unknown)
		blockers.push(restartBlocker(`${label}: ${session.unknown}`, "unknown", ...identity, session.unknown));
	return blockers;
}

export function assertRestartPolicy(policy: RestartPolicy, blockers: readonly RestartBlocker[]): void {
	const confirmed = new Set(policy.confirmed);
	const unconfirmed = blockers.filter(({ id }) => !confirmed.has(id));
	if (unconfirmed.length > 0) {
		throw new DaemonRestartPolicyRefusedError(
			`Restart refused: unconfirmed blockers: ${unconfirmed.map(({ label }) => label).join("; ")}`,
		);
	}
}
