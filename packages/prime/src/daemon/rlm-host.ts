import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Api, clampThinkingLevel, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type CreateAgentSessionOptions,
	getAgentDir,
	type InputTicket,
	ModelRegistry,
	type ModelRuntime,
	type SessionInput,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { errorMessage, type HostRequestHandlers, isRecord } from "../kernel/shared.ts";
import { type DaemonInput, holdsFirstTask, isFirstTaskInput, markCompactionResumeInput } from "./input.ts";
import { canonicalSessionPath, type SessionLease } from "./lease.ts";
import { DaemonError, request, rootCreated, THINKING_LEVELS, type ThinkingLevel, topLevelRoster } from "./protocol.ts";
import {
	type ChildRecord,
	childSessionPath,
	quarantineChildLedger,
	readChildLedger,
	writeChildLedger,
} from "./storage.ts";

const RLM_SUBAGENT_SESSION_NAME_MAX_LENGTH = 64;
const RLM_MODEL_ERROR_SUGGESTION_LIMIT = 3;
const RLM_PROGRESS_NOTE_MAX_LENGTH = 512;
const RLM_PROGRESS_NOTE_MIN_INTERVAL_MS = 10_000;
const DELETED_BY_PARENT = "Deleted by parent orchestrator";
const CANCELLED_BY_RESTART = "Child worker exited before the run settled";

interface Selection {
	readonly model: NonNullable<CreateAgentSessionOptions["model"]>;
	readonly thinkingLevel: ThinkingLevel;
}
interface ChildRuntime {
	readonly session: AgentSession;
	readonly inputController: DaemonInput;
	readonly recovered: readonly { input: SessionInput; ticket: InputTicket }[];
	close(reason: "restart" | "delete"): Promise<void>;
}
interface LiveChild {
	opening?: Promise<void>;
	run?: Promise<void>;
	runtime?: ChildRuntime;
	/** No first task runs here: it ended, even if saving that failed, or a reopened child has none to continue. */
	ended?: boolean;
}
type TerminalStatus = NonNullable<ChildRecord["noticePending"]>["status"];
type TerminalResult = { status: "done" | "error"; answer_preview?: string; error?: string };
type DeleteReceipt = { subagent: ReturnType<RlmHost["rosterEntry"]>; outcome: "deleted" };

type OpenChild = (record: ChildRecord, path: string, selection?: Selection) => Promise<ChildRuntime>;

function isDepth(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function resolveRlmMaxDepth(session: AgentSession): number {
	const header = session.sessionManager.getHeader() as { rlmMaxDepth?: unknown } | null;
	const branch = session.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (
			entry.type === "custom" &&
			entry.customType === "rlm_max_depth_state" &&
			isRecord(entry.data) &&
			isDepth(entry.data.maxDepth)
		)
			return entry.data.maxDepth;
	}
	if (isDepth(header?.rlmMaxDepth)) return header.rlmMaxDepth;
	const settings: { rlmMaxDepth?: unknown } = session.settingsManager.getSettings() as { rlmMaxDepth?: unknown };
	if (isDepth(settings.rlmMaxDepth)) return settings.rlmMaxDepth;
	return 2;
}

export function sessionDepth(session: AgentSession): number {
	const header = session.sessionManager.getHeader() as { rlmDepth?: unknown } | null;
	return isDepth(header?.rlmDepth) ? header.rlmDepth : 0;
}

/** One registry per leased parent. The transcript is the authority for the runtime's depth. */
export class RlmHost {
	private readonly records = new Map<string, ChildRecord>();
	private ledgerError?: DaemonError;
	private readonly live = new Map<string, LiveChild>();
	private readonly reservations = new Set<string>();
	private readonly deleting = new Map<string, Promise<DeleteReceipt>>();
	private readonly noticesInFlight = new Set<string>();
	private readonly scheduleReopen: (open: () => Promise<void>) => Promise<void>;
	private closing = false;
	private lastNoteAt?: number;

	constructor(
		parent: AgentSession,
		lease: SessionLease,
		models: ModelRuntime,
		input: DaemonInput,
		openChild: OpenChild,
		note: (note: string) => void,
		scheduleReopen: (open: () => Promise<void>) => Promise<void>,
		deleteEnrollment?: (id: string, path: string) => Promise<void>,
	) {
		this.parent = parent;
		this.lease = lease;
		this.models = models;
		this.input = input;
		this.openChild = openChild;
		this.note = note;
		this.scheduleReopen = scheduleReopen;
		this.deleteEnrollment = deleteEnrollment;
		this.loadLedger();
		for (const [name, handler] of Object.entries(this.handlers)) {
			this.handlers[name] = (payload) => {
				if (this.ledgerError) {
					this.loadLedger();
					if (this.ledgerError) return Promise.reject(this.ledgerError);
					this.recover();
				}
				return handler(payload);
			};
		}
	}
	private readonly parent: AgentSession;
	private readonly lease: SessionLease;
	private readonly models: ModelRuntime;
	private readonly input: DaemonInput;
	private readonly openChild: OpenChild;
	private readonly note: (note: string) => void;
	private readonly deleteEnrollment?: (id: string, path: string) => Promise<void>;

	private loadLedger() {
		try {
			for (const record of readChildLedger(this.lease.sessionPath)) this.records.set(record.id, record);
			this.ledgerError = undefined;
		} catch (error) {
			let quarantined = error instanceof DaemonError && error.code === "rlm_ledger_rejected";
			if (error instanceof DaemonError && error.code === "rlm_ledger_invalid") {
				try {
					quarantineChildLedger(this.lease);
					quarantined = true;
				} catch (failure) {
					console.error(`Could not quarantine RLM child ledger: ${errorMessage(failure)}`);
				}
			}
			this.ledgerError = new DaemonError(
				"rlm_ledger_rejected",
				quarantined
					? `RLM child ledger unavailable: ${errorMessage(error)}. Fix the .rejected file (or its suffixed copy) and rename it back to the original ledger path, or write {"version":1,"children":[]} there to start an empty roster. An empty roster orphans the old child directories.`
					: `RLM child ledger unavailable at ${this.lease.sessionPath}.rlm-children.json: ${errorMessage(error)}`,
			);
		}
	}

	readonly handlers: HostRequestHandlers = {
		"rlm.run": async (payload) => this.spawn(parseRun(payload, "rlm.spawn")),
		"rlm.create_session": async (payload) => this.createSession(parseRun(payload, "rlm.create_session")),
		"rlm.find_models": async ({ query, limit = 8 }) => {
			if (typeof query !== "string") throw new Error("rlm.find_models query must be a string");
			if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 20)
				throw new Error("rlm.find_models limit must be an integer from 1 to 20");
			return { models: findRlmModelMatches(query, await this.availableModels(), limit) };
		},
		"rlm.list_subagents": async () => ({
			subagents: [...this.records.values()]
				.filter((record) => record.status !== "cancelled")
				.map((record) => this.rosterEntry(record)),
		}),
		"rlm.collect": async (payload) => this.collect(...parseCollect(payload)),
		"rlm.delete_subagent": async ({ target }) => {
			if (typeof target !== "string" || !target.trim())
				throw new Error("rlm.delete_subagent target must be a non-empty string");
			return this.delete(target.trim());
		},
		"rlm.progress.note": async ({ message: raw }) => {
			if (typeof raw !== "string" || !raw.trim())
				throw new Error("rlm.progress.note message must be a non-empty string");
			const message = raw.trim();
			if (message.length > RLM_PROGRESS_NOTE_MAX_LENGTH)
				throw new Error(`rlm.progress.note message must be at most ${RLM_PROGRESS_NOTE_MAX_LENGTH} characters`);
			const now = Date.now();
			if (this.lastNoteAt !== undefined && now - this.lastNoteAt < RLM_PROGRESS_NOTE_MIN_INTERVAL_MS)
				return { accepted: false, retry_after_ms: RLM_PROGRESS_NOTE_MIN_INTERVAL_MS - (now - this.lastNoteAt) };
			this.lastNoteAt = now;
			this.note(message);
			return { accepted: true };
		},
	};

	// Start each child after the parent opens. Queued opens are shared across the worker tree.
	recover(recovered: ChildRuntime["recovered"] = []): void {
		for (const { input, ticket } of recovered) {
			if (input.type !== "custom") continue;
			const notice = terminalNoticeIdentity(input.message.customType, input.message.details);
			if (notice) this.trackNotice(notice.id, notice.status, ticket);
		}
		const pending = [...this.records.values()].flatMap((record) =>
			record.noticePending ? [{ record, status: record.noticePending.status }] : [],
		);
		if (pending.length) {
			const written = new Set(
				this.parent.sessionManager.getEntries().flatMap((entry) => {
					const notice =
						entry.type === "custom_message" ? terminalNoticeIdentity(entry.customType, entry.details) : undefined;
					return notice ? [terminalNoticeKey(notice.id, notice.status)] : [];
				}),
			);
			for (const { record, status } of pending) {
				const key = terminalNoticeKey(record.id, status);
				if (written.has(key)) this.ackNotice(record.id, key);
				else this.notice(record);
			}
		}
		for (const record of this.records.values()) {
			if (record.status === "cancelled" && !record.cleanupPending) continue;
			const path = childSessionPath(this.lease.sessionPath, record.id);
			const live: LiveChild = { ended: true };
			this.live.set(record.id, live);
			live.opening = this.scheduleReopen(async () => {
				const current = this.records.get(record.id);
				if (this.closing || !current || this.deleting.has(record.id)) return;
				try {
					if (current.status === "cancelled") {
						if (!current.cleanupPending) return;
						await this.cleanupDeleted(path, current.sessionId);
						const cleaned = { ...current, cleanupPending: undefined };
						this.save(cleaned);
						this.live.delete(record.id);
						this.notice(cleaned);
					} else {
						// Only a held first prompt continues the first task. Read it before opening can send to the parent.
						live.ended = !(current.status === "running" && holdsFirstTask(canonicalSessionPath(path)));
						live.runtime = await this.openChild(current, path);
					}
				} catch (error) {
					if (current.status === "cancelled") this.reportCleanupFailure(current, error);
					else this.finish(record.id, live, { status: "error", error: errorMessage(error) });
				}
			});
			live.run = live.opening.then(async () => {
				if (settled(record) || !live.runtime || this.closing) return;
				const recovered = live.runtime.recovered.find(({ input }) => isFirstTaskInput(input));
				await this.settleRun(record.id, live, async () => {
					if (recovered) await recovered.ticket.completed;
					else {
						const last = live.runtime!.session.messages.at(-1);
						if (last?.role !== "assistant" || last.stopReason === "toolUse")
							throw new Error(CANCELLED_BY_RESTART);
					}
				});
			});
			this.observeRun(record.id, live.run);
		}
	}

	async close(reason: "restart" | "delete"): Promise<void> {
		this.closing = true;
		const results = await Promise.allSettled([
			...this.deleting.values(),
			...[...this.live]
				.filter(([id]) => !this.deleting.has(id))
				.map(async ([, child]) => {
					// The run records an open failure; there is no runtime to close in that case.
					await child.opening?.catch(() => {});
					await child.runtime?.close(reason);
					await child.run;
				}),
		]);
		const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		if (errors.length) throw new AggregateError(errors, "Could not close retained children");
	}

	updateProgress(childId: string, progress_note: string): void {
		const record = this.records.get(childId);
		if (!record || settled(record)) return;
		this.save({ ...record, progress_note });
	}

	/** Only the initial run is marked. The send is already acknowledged, so a failed save must not fail it. */
	markReplied(childId: string): void {
		const record = this.records.get(childId);
		if (!record || settled(record) || record.replied || this.live.get(childId)?.ended) return;
		try {
			this.save({ ...record, replied: true });
		} catch (error) {
			console.error(`RLM child ${childId} reply mark was not saved: ${errorMessage(error)}`);
		}
	}

	private save(record: ChildRecord): void {
		const records = new Map(this.records).set(record.id, record);
		writeChildLedger(this.lease, [...records.values()]);
		this.records.set(record.id, record);
	}

	private unresolvedStoredAuth(model: Model<Api>): boolean {
		const status = this.models.getProviderAuthStatus(model.provider);
		return status.source === "stored" && !status.configured;
	}

	private async availableModels() {
		return (await this.models.getAvailable()).filter((model) => !this.unresolvedStoredAuth(model));
	}

	private async selectModel(reference: string | undefined, requested: ThinkingLevel | undefined, target: string) {
		const parentModel = this.parent.model;
		if (!parentModel) throw new Error("No model selected");
		let model = parentModel;
		if (reference) {
			const normalized = reference.toLowerCase();
			if (selector(parentModel).toLowerCase() !== normalized) {
				const candidates = await this.availableModels();
				const resolved =
					candidates.find((candidate) => selector(candidate).toLowerCase() === normalized) ??
					findUniqueRlmShortFormModelMatch(reference, candidates, parentModel);
				if (!resolved) throw new Error(formatRlmModelUnavailableError(reference, target, candidates));
				model = resolved;
			}
			if (this.unresolvedStoredAuth(model))
				throw new Error(`Requested ${target} model "${reference}" is unavailable, unauthenticated, or expired`);
			const auth = await new ModelRegistry(this.models).getApiKeyAndHeaders(model);
			if (!auth.ok) throw new Error(`Requested ${target} model "${reference}" failed authentication preflight`);
		}
		const supported = getSupportedThinkingLevels(model);
		if (requested !== undefined && !supported.includes(requested))
			throw new Error(
				`Requested thinking level "${requested}" is not supported by model "${selector(model)}"; supported levels: ${supported.join(", ")}`,
			);
		return { model, thinkingLevel: requested ?? clampThinkingLevel(model, this.parent.thinkingLevel) };
	}

	private async assertTopLevelNameAvailable(name: string): Promise<void> {
		const raw = await request({ type: "list" });
		if (!Check(topLevelRoster, raw)) throw new Error("Invalid daemon roster reply");
		const holder = raw.sessions.find(
			(row) => row.runtimeKind !== "subagent" && row.name?.toLowerCase() === name.toLowerCase(),
		);
		if (holder)
			throw new Error(`Agent name "${name}" is already used by top-level session ${holder.activeSessionId}`);
	}

	private async spawn({ prompt, name, model, thinking }: ReturnType<typeof parseRun>) {
		const depth = sessionDepth(this.parent);
		const maxDepth = resolveRlmMaxDepth(this.parent);
		if (depth >= maxDepth)
			throw new Error(`RLM recursion depth limit reached (depth=${depth}, rlmMaxDepth=${maxDepth})`);
		const id = `sub-${randomUUID()}`;
		const label = name ?? createDefaultRlmSubagentSessionName(prompt, id);
		const key = label.toLowerCase();
		if (
			this.reservations.has(key) ||
			[...this.records.values()].some((row) => row.status !== "cancelled" && row.name.toLowerCase() === key)
		)
			throw new Error(
				`Agent name "${label}" is unavailable: an agent of that name already exists at depth ${depth + 1} under this parent`,
			);
		this.reservations.add(key);
		try {
			if (name) await this.assertTopLevelNameAvailable(name);
			const { subagentDefaultModel: configured } = this.parent.settingsManager.getSettings() as {
				subagentDefaultModel?: unknown;
			};
			const selection = await this.selectModel(
				model ?? (typeof configured === "string" ? configured.trim() : undefined),
				thinking,
				"subagent",
			);
			if (this.closing) throw new Error("Cannot spawn a subagent after its parent was disposed");
			const record: ChildRecord = {
				id,
				sessionId: randomUUID(),
				name: label,
				label: compactRlmText(prompt),
				depth: depth + 1,
				maxDepth,
				status: "queued",
				startedAt: Date.now(),
			};
			const path = childSessionPath(this.lease.sessionPath, id);
			this.save(record);
			const live: LiveChild = {};
			live.opening = this.openChild(record, path, selection).then((runtime) => {
				live.runtime = runtime;
			});
			live.run = this.settleRun(id, live, async () => {
				await live.opening;
				// Opening can save a reply mark or a progress note.
				const current = this.records.get(id)!;
				if (current.status === "cancelled") return;
				this.save({ ...current, status: "running" });
				// Admit before an awaiting close can suspend the newly opened child.
				await live.runtime!.inputController.admit({ type: "user", text: prompt, source: "rpc", behavior: "prompt" })
					.completed;
			});
			this.live.set(id, live);
			this.observeRun(id, live.run);
			return { rlm_child_id: id, name: label, session_dir: dirname(path), model: selector(selection.model) };
		} finally {
			this.reservations.delete(key);
		}
	}

	private observeRun(id: string, run: Promise<void>): void {
		void run.catch((error) => console.error(`RLM child ${id}: ${errorMessage(error)}`));
	}

	private async settleRun(id: string, live: LiveChild, run: () => Promise<void>): Promise<void> {
		let result: TerminalResult;
		try {
			await run();
			const session = live.runtime?.session;
			const last = session?.messages.findLast((message) => message.role === "assistant");
			if (last?.stopReason === "error" || last?.stopReason === "aborted")
				throw new Error(last.errorMessage ?? `Child run ${last.stopReason}`);
			const answer = session?.getLastAssistantText();
			result = { status: "done", answer_preview: answer && compactRlmText(answer) };
		} catch (error) {
			result = { status: "error", error: errorMessage(error) };
		}
		this.finish(id, live, result);
	}

	private finish(id: string, live: LiveChild, result: TerminalResult): void {
		const record = this.records.get(id)!;
		// Closing may dispose a ticket after holding its unwritten input. Recovery owns that result.
		if (record.status === "cancelled" || this.closing) return;
		live.ended = true;
		const final = {
			...record,
			...result,
			// A child that reported to its parent was not silent. Failed runs keep their notice.
			noticePending:
				result.status === "done" && record.replied
					? undefined
					: { name: this.childName(record), status: result.status, error: result.error },
			duration_ms: Date.now() - record.startedAt,
			tool_use_count: live.runtime?.session.messages.filter((m) => m.role === "toolResult").length,
		};
		this.save(final);
		this.notice(final);
	}

	private notice(record: ChildRecord): void {
		const pending = record.noticePending;
		if (!pending || this.closing || record.cleanupPending) return;
		if (this.noticesInFlight.has(terminalNoticeKey(record.id, pending.status))) return;
		const name = pending.name.replace(/[\s,:[\]]+/g, " ").trim();
		const failed = pending.status === "error";
		const kind = pending.status === "cancelled" ? "cancelled" : "completed_without_reply";
		const content = failed
			? `[child-failed child:${name}]\n\n${pending.error}`
			: kind === "cancelled"
				? `[child-exited: cancelled child:${name}]\n\n${pending.error}`
				: `[child-exited: no-reply child:${name}]${record.answer_preview ? `\n\nLast assistant text: ${record.answer_preview}` : ""}`;
		const details = failed
			? { error: pending.error }
			: kind === "cancelled"
				? { kind, reason: pending.error }
				: { kind, lastAssistantTextPreview: record.answer_preview };
		try {
			this.trackNotice(
				record.id,
				pending.status,
				this.input.admit(
					markCompactionResumeInput({
						type: "custom",
						behavior: "steer",
						triggerTurn: true,
						message: {
							customType: failed ? "rlm_child_failure" : "rlm_child_terminal_notice",
							content,
							display: true,
							details: { ...details, childId: record.id, sessionName: pending.name, terminalNotice: true },
						},
					}),
				),
			);
		} catch (error) {
			console.error(`RLM terminal notice: ${errorMessage(error)}`);
		}
	}

	private trackNotice(id: string, status: TerminalStatus, ticket: InputTicket): void {
		const key = terminalNoticeKey(id, status);
		this.noticesInFlight.add(key);
		// Admission can precede a crash. Clear only the notice that reached the transcript.
		void ticket.delivered
			.then(() => this.ackNotice(id, key))
			.catch((error) => console.error(`RLM terminal notice: ${errorMessage(error)}`))
			.finally(() => this.noticesInFlight.delete(key));
	}

	private ackNotice(id: string, key: string): void {
		const record = this.records.get(id);
		if (!record?.noticePending || terminalNoticeKey(id, record.noticePending.status) !== key) return;
		try {
			this.save({ ...record, noticePending: undefined });
		} catch (error) {
			// The transcript already has the notice. An acknowledgement failure must not stop reopen.
			console.error(`RLM terminal notice acknowledgement: ${errorMessage(error)}`);
		}
	}

	private async createSession({ prompt, name, model, thinking, cwd }: ReturnType<typeof parseRun>) {
		if (!prompt.trim()) throw new Error("rlm.create_session prompt must not be empty");
		if (sessionDepth(this.parent) !== 0)
			throw new Error("rlm.create_session is available only from a depth-0 session");
		const key = name?.toLowerCase();
		if (key && this.reservations.has(key))
			throw new Error(`Agent name "${name}" is already reserved under this parent`);
		if (key) this.reservations.add(key);
		try {
			if (name) await this.assertTopLevelNameAvailable(name);
			const selection = await this.selectModel(model, thinking, "top-level session");
			if (this.closing) throw new Error("Cannot create a top-level session after the current session was disposed");
			const raw = await request({
				type: "create",
				name,
				model: selector(selection.model),
				thinking: selection.thinkingLevel,
				cwd: resolve(this.parent.sessionManager.getHeader()!.cwd, cwd ?? "."),
				message: prompt,
			});
			if (!Check(rootCreated, raw)) throw new Error("Invalid daemon create reply");
			if (raw.promptError) throw new Error(raw.promptError.message);
			return {
				active_session_id: raw.activeSessionId,
				session_id: raw.activeSessionId,
				name: raw.name ?? raw.activeSessionId,
				session_file: raw.sessionPath,
				model: selector(selection.model),
			};
		} finally {
			if (key) this.reservations.delete(key);
		}
	}

	/** Every retained direct child, including one whose existing reopen is still pending. */
	familyChildren() {
		return [...this.records.values()].flatMap((record) => {
			if (record.status === "cancelled" || this.deleting.has(record.id)) return [];
			const live = this.live.get(record.id);
			const path = childSessionPath(this.lease.sessionPath, record.id);
			if (!live && !existsSync(path)) return [];
			return [
				{
					record,
					path,
					name: this.childName(record),
					runtime: live?.runtime,
					awaitRuntime: async () => {
						await live?.opening;
						const current = this.records.get(record.id);
						return current && current.status !== "cancelled" && !this.deleting.has(record.id) && !this.closing
							? live?.runtime
							: undefined;
					},
				},
			];
		});
	}

	private rosterEntry(record: ChildRecord) {
		const runtime = this.live.get(record.id)?.runtime;
		return {
			rlm_child_id: record.id,
			session_id:
				runtime?.session.sessionId ??
				(existsSync(childSessionPath(this.lease.sessionPath, record.id)) ? record.sessionId : null),
			active_session_id: runtime?.session.sessionId ?? null,
			session_name: this.childName(record),
			session_dir: dirname(childSessionPath(this.lease.sessionPath, record.id)),
			status: record.status === "error" ? "error" : settled(record) ? "completed" : "running",
			replied_since_task: record.replied === true,
			...(runtime || !settled(record)
				? {
						answer_preview: record.answer_preview,
						duration_ms: record.duration_ms,
						tool_use_count: record.tool_use_count,
						progress_note: record.progress_note,
						label: record.label,
						last_activity_at: record.startedAt + (record.duration_ms ?? 0),
					}
				: {}),
		};
	}

	private childName(record: ChildRecord): string {
		return this.live.get(record.id)?.runtime?.session.sessionName ?? record.deletedSessionName ?? record.name;
	}

	private matches(record: ChildRecord, target: string): boolean {
		const name = target.toLowerCase();
		return (
			record.id === target ||
			record.sessionId === target ||
			record.name.toLowerCase() === name ||
			this.childName(record).toLowerCase() === name
		);
	}

	private select(target: string, allowDeleted: boolean) {
		const matches = [...this.records.values()].filter((record) => this.matches(record, target));
		const retained = matches.filter((record) => record.status !== "cancelled");
		const selected = retained[0] ?? (allowDeleted ? matches.at(-1) : undefined);
		if (retained.length > 1)
			throw new Error(`RLM subagent selector "${target}" is ambiguous in the current parent session`);
		if (!selected) throw new Error(`No direct RLM child matches "${target}" in the current parent session`);
		return selected;
	}

	private async collect(targets: string[], timeout: number) {
		const selected = targets.length
			? targets.map((target) => this.select(target, true))
			: [...this.records.values()].filter((record) => record.status !== "cancelled");
		const ids = [...new Set(selected.map((record) => record.id))];
		const pending = ids.flatMap((id) =>
			this.records.get(id)?.status !== "cancelled" && this.live.get(id)?.run ? [this.live.get(id)!.run!] : [],
		);
		if (timeout && pending.length) {
			const timer = new AbortController();
			try {
				await Promise.race([Promise.all(pending), delay(timeout, undefined, { signal: timer.signal })]);
			} finally {
				timer.abort();
			}
		}
		return {
			results: ids.map((id) => {
				const record = this.records.get(id)!;
				return {
					rlm_child_id: record.id,
					session_name: this.childName(record),
					session_dir: dirname(childSessionPath(this.lease.sessionPath, id)),
					status: record.status,
					settled: settled(record),
					answer_preview: record.answer_preview,
					error: record.error,
					duration_ms: record.duration_ms,
					tool_use_count: record.tool_use_count,
					replied_since_task: record.replied === true,
				};
			}),
		};
	}

	private async delete(target: string): Promise<DeleteReceipt> {
		// A same-name respawn must not steal the selector from an admitted delete.
		const exact = [...this.records.values()].find((record) => record.id === target || record.sessionId === target);
		for (const [id, cleanup] of this.deleting) {
			if (exact ? exact.id === id : this.matches(this.records.get(id)!, target)) return cleanup;
		}
		const record = exact?.cleanupPending ? exact : this.select(target, false);
		const subagent = this.rosterEntry(record);
		const cancelled: ChildRecord = {
			...record,
			status: "cancelled",
			error: DELETED_BY_PARENT,
			deletedSessionName: subagent.session_name,
			cleanupPending: true,
			noticePending: settled(record)
				? record.noticePending
				: { name: subagent.session_name, status: "cancelled", error: DELETED_BY_PARENT },
		};
		this.save(cancelled);
		const child = this.live.get(record.id);
		const cleanup = Promise.resolve().then(async () => {
			try {
				await child?.opening?.catch(() => {});
				try {
					await child?.runtime?.close("delete");
				} finally {
					this.live.delete(record.id);
				}
				await child?.run;
				await this.cleanupDeleted(childSessionPath(this.lease.sessionPath, record.id), record.sessionId);
				const cleaned = { ...this.records.get(record.id)!, cleanupPending: undefined };
				this.save(cleaned);
				this.notice(cleaned);
				return { subagent, outcome: "deleted" as const };
			} catch (error) {
				this.reportCleanupFailure(cancelled, error);
				throw error;
			}
		});
		this.deleting.set(record.id, cleanup);
		try {
			return await cleanup;
		} finally {
			this.deleting.delete(record.id);
		}
	}

	private reportCleanupFailure(record: ChildRecord, error: unknown): void {
		const message = `RLM child ${record.id} deletion cleanup failed: ${errorMessage(error)}. Retry by child ID.`;
		console.error(message);
		if (this.closing) return;
		// The parent may be collecting in its current cell; never wait for that turn to finish.
		void this.parent
			.sendCustomMessage(
				{
					customType: "rlm_child_failure",
					content: message,
					display: true,
					details: { childId: record.id, sessionName: this.childName(record), error: errorMessage(error) },
				},
				{ triggerTurn: true, deliverAs: "steer" },
			)
			.catch((error) => console.error(`RLM terminal notice: ${errorMessage(error)}`));
	}

	private async cleanupDeleted(path: string, sessionId: string) {
		this.lease.assertHeld();
		let children: readonly ChildRecord[] = [];
		try {
			children = readChildLedger(path);
		} catch (error) {
			// The directory is still ours to remove; the unreadable roster cannot identify descendant artifacts.
			console.error(`Cannot scan child ledger during deletion: ${errorMessage(error)}`);
		}
		for (const child of children) await this.cleanupDeleted(childSessionPath(path, child.id), child.sessionId);
		rmSync(join(getAgentDir(), "session-artifacts", sessionId), { recursive: true, force: true });
		rmSync(dirname(path), { recursive: true, force: true });
		await this.deleteEnrollment?.(sessionId, path);
	}
}

function terminalNoticeKey(id: string, status: TerminalStatus): string {
	return `${id}:${status}`;
}

function terminalNoticeIdentity(
	customType: string,
	details: unknown,
): { id: string; status: TerminalStatus } | undefined {
	if (!isRecord(details) || details.terminalNotice !== true || typeof details.childId !== "string") return undefined;
	// Derive the status from existing transcript and held-input fields.
	if (customType === "rlm_child_failure") return { id: details.childId, status: "error" };
	if (customType !== "rlm_child_terminal_notice") return undefined;
	if (details.kind === "cancelled") return { id: details.childId, status: "cancelled" };
	if (details.kind === "completed_without_reply") return { id: details.childId, status: "done" };
	return undefined;
}

function settled(record: ChildRecord): boolean {
	return record.status !== "queued" && record.status !== "running";
}

function selector(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

function compactRlmText(text: string): string {
	const compact = text.replace(/\s+/g, " ").trim();
	return compact.length <= 160 ? compact : `${compact.slice(0, 157)}...`;
}

function parseRun(payload: Record<string, unknown>, operation: "rlm.spawn" | "rlm.create_session") {
	if (typeof payload.prompt !== "string") throw new Error(`${operation} prompt must be a string`);
	const kwargs = isRecord(payload.kwargs) ? payload.kwargs : {};
	const allowed = operation === "rlm.spawn" ? ["name", "model", "thinking"] : ["name", "model", "thinking", "cwd"];
	const unsupported = Object.keys(kwargs).filter((key) => !allowed.includes(key));
	if (unsupported.length) throw new Error(`Unsupported ${operation} kwargs: ${unsupported.sort().join(", ")}`);
	const name = normalizeRequestedRlmSubagentSessionName(kwargs.name, operation);
	if (name?.toLowerCase() === "all") throw new Error("Broadcast agent messaging is not supported");
	if (kwargs.cwd !== undefined && (typeof kwargs.cwd !== "string" || !kwargs.cwd.trim()))
		throw new Error("rlm.create_session cwd must be a non-empty string");
	return {
		prompt: payload.prompt,
		name,
		model: normalizeRequestedRlmSubagentModel(kwargs.model, operation),
		thinking: normalizeRequestedRlmSubagentThinkingLevel(kwargs.thinking, operation),
		cwd: kwargs.cwd?.trim(),
	};
}

function parseCollect({ targets, timeout_ms: timeout }: Record<string, unknown>): [string[], number] {
	if (targets != null && !Array.isArray(targets))
		throw new Error("rlm.collect targets must be an array of child ids or names");
	const selected = (targets ?? []).map((target) => {
		if (typeof target !== "string" || !target.trim())
			throw new Error("rlm.collect targets must be non-empty strings");
		return target.trim();
	});
	if (timeout == null) return [selected, 0];
	if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2_147_483_647)
		throw new Error("rlm.collect timeout_ms must be a non-negative integer up to 2147483647");
	return [selected, timeout];
}

function normalizeRequestedRlmSubagentSessionName(value: unknown, operation: string): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`${operation} name must be a string`);
	}
	const name = value.trim();
	if (!name) {
		throw new Error(`${operation} name must not be empty`);
	}
	if (name.length > RLM_SUBAGENT_SESSION_NAME_MAX_LENGTH) {
		throw new Error(`${operation} name must be at most ${RLM_SUBAGENT_SESSION_NAME_MAX_LENGTH} characters`);
	}
	return name;
}

function normalizeRequestedRlmSubagentThinkingLevel(value: unknown, operation: string): ThinkingLevel | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`${operation} thinking must be a string`);
	}
	const level = value.trim().toLowerCase();
	if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
		throw new Error(`${operation} thinking must be one of: ${THINKING_LEVELS.join(", ")}`);
	}
	return level as ThinkingLevel;
}

function normalizeRequestedRlmSubagentModel(value: unknown, operation: string): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`${operation} model must be a string`);
	}
	const model = value.trim();
	if (!model) {
		throw new Error(`${operation} model must not be empty`);
	}
	return model;
}

/** Create a readable, collision-resistant default name usable as an agent-message selector. */
function createDefaultRlmSubagentSessionName(prompt: string, childId: string): string {
	const promptSlug = prompt
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const idSuffix =
		childId
			.replace(/^sub-/, "")
			.replace(/[^A-Za-z0-9]+/g, "")
			.slice(-8) || "child";
	const fixedLength = "subagent--".length + idSuffix.length;
	const promptPart = (promptSlug || "worker")
		.slice(0, Math.max(1, RLM_SUBAGENT_SESSION_NAME_MAX_LENGTH - fixedLength))
		.replace(/-+$/g, "");
	return `subagent-${promptPart || "worker"}-${idSuffix}`;
}

function normalizeModelSearchText(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function findRlmModelMatches(query: string, models: readonly Model<Api>[], limit: number) {
	const normalizedQuery = normalizeModelSearchText(query.trim());
	return models
		.map((model) => {
			const selector = `${model.provider}/${model.id}`;
			const fields = [selector, model.id, model.name || model.id];
			const normalizedFields = fields.map(normalizeModelSearchText);
			let score = normalizedQuery ? Number.POSITIVE_INFINITY : 0;
			if (normalizedQuery) {
				const exactIndex = normalizedFields.indexOf(normalizedQuery);
				const prefixIndex = normalizedFields.findIndex((field) => field.startsWith(normalizedQuery));
				const partialIndex = normalizedFields.findIndex((field) => field.includes(normalizedQuery));
				if (exactIndex >= 0) score = exactIndex;
				else if (prefixIndex >= 0) score = 3 + prefixIndex;
				else if (partialIndex >= 0) score = 6 + partialIndex;
			}
			return { model, selector, score };
		})
		.filter((candidate) => Number.isFinite(candidate.score))
		.sort((a, b) => a.score - b.score || a.selector.localeCompare(b.selector))
		.slice(0, limit)
		.map(({ model, selector }) => ({
			provider: model.provider,
			id: model.id,
			name: model.name || model.id,
			selector,
		}));
}

/**
 * Models whose full selector ends with the reference, so a bare model id like
 * "z-ai/glm-5.3" also matches "prime-inference/z-ai/glm-5.3".
 */
function findRlmShortFormModelMatches(reference: string, models: readonly Model<Api>[]): Model<Api>[] {
	const normalized = reference.trim().toLowerCase();
	if (!normalized) return [];
	return models.filter((model) => `${model.provider}/${model.id}`.toLowerCase().endsWith(`/${normalized}`));
}

/**
 * The single model a short-form reference resolves to: its unique match among
 * models, or the fallback model when no model matches. Stays undefined when
 * several models match, so an ambiguous reference is never auto-resolved.
 */
function findUniqueRlmShortFormModelMatch(
	reference: string,
	models: readonly Model<Api>[],
	fallback: Model<Api>,
): Model<Api> | undefined {
	const matches = findRlmShortFormModelMatches(reference, models);
	if (matches.length === 1) return matches[0];
	return matches.length === 0 ? findRlmShortFormModelMatches(reference, [fallback])[0] : undefined;
}

/**
 * Rejection message for an unresolved model reference: states that the model is
 * unavailable, unauthenticated, or expired, then the expected selector form and
 * close matches so the user can retry with a full selector.
 */
function formatRlmModelUnavailableError(reference: string, target: string, models: readonly Model<Api>[]): string {
	const base = `Requested ${target} model "${reference}" is unavailable, unauthenticated, or expired`;
	const hint = `selectors use the form "provider/model-id" (e.g. "prime-inference/z-ai/glm-5.3")`;
	const normalizedReference = normalizeModelSearchText(reference);
	const closeMatches = normalizedReference
		? findRlmModelMatches(reference, models, RLM_MODEL_ERROR_SUGGESTION_LIMIT).map((match) => match.selector)
		: [];
	if (closeMatches.length === 0) {
		return `${base}; ${hint}`;
	}
	return `${base}; ${hint}; close matches: ${closeMatches.map((selector) => `"${selector}"`).join(", ")}`;
}
