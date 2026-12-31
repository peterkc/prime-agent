import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
	AgentSession,
	InputTicket,
	SessionInput,
	SessionInputController,
	SessionInputPort,
} from "@earendil-works/pi-coding-agent";

import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { SessionLease } from "./lease.ts";
import { AGENT_MESSAGE_CUSTOM_TYPE } from "./messages.ts";
import { DaemonError } from "./protocol.ts";
import { quarantineFile, writeAtomic } from "./storage.ts";

export type HeartbeatActivity = Pick<
	AgentSession,
	"isCompacting" | "isRetrying" | "isBashRunning" | "hasPendingBashMessages" | "pendingMessageCount" | "isStreaming"
>;

const sessionDisposed = new Error("Session disposed");
const inputInterrupted = new DaemonError("input_not_delivered", "Input interrupted before delivery");
const compactionResumeInput = Symbol.for("peterkc/prime-agent.compaction-resume-input");

/** Internal admission marker; never serialized with held input or a transcript. */
export function markCompactionResumeInput<T extends SessionInput>(input: T): T {
	if (input.type === "custom" && input.triggerTurn && input.behavior !== "nextTurn") {
		Object.defineProperty(input, compactionResumeInput, { value: true });
	}
	return input;
}

type Disposition = Awaited<InputTicket["accepted"]>;
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	void promise.catch(() => {});
	return { promise, resolve, reject };
}
const image = Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() });
const text = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const inputSchema = Type.Union([
	Type.Object({
		type: Type.Literal("user"),
		text: Type.String(),
		images: Type.Optional(Type.Array(image)),
		source: Type.Optional(Type.Union([Type.Literal("interactive"), Type.Literal("rpc"), Type.Literal("extension")])),
		expandPromptTemplates: Type.Optional(Type.Boolean()),
		behavior: Type.Union([Type.Literal("prompt"), Type.Literal("steer"), Type.Literal("followUp")]),
	}),
	Type.Object({
		type: Type.Literal("custom"),
		message: Type.Object({
			customType: Type.String(),
			content: Type.Union([Type.String(), Type.Array(Type.Union([text, image]))]),
			display: Type.Optional(Type.Boolean()),
			details: Type.Optional(Type.Unknown()),
		}),
		triggerTurn: Type.Optional(Type.Boolean()),
		behavior: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp"), Type.Literal("nextTurn")])),
	}),
]);
const heldRowSchema = Type.Object({
	kind: Type.Literal("local"),
	id: Type.String({ minLength: 1 }),
	input: inputSchema,
	paused: Type.Optional(Type.Boolean()),
});
const heldSchema = Type.Array(heldRowSchema);

const pausedQueue = Type.Object({ paused: Type.Literal(true) }, { additionalProperties: false });

function decodeHeldInputs(raw: string) {
	const held: unknown = JSON.parse(raw);
	if (Check(pausedQueue, held)) return { paused: true, items: [] };
	if (!Check(heldSchema, held)) throw new Error("Invalid held input file");
	const ids = new Set<string>();
	for (const item of held) {
		if (ids.has(item.id)) throw new Error(`Duplicate held input id: ${item.id}`);
		ids.add(item.id);
	}
	return { paused: held.some((item) => item.paused), items: held };
}

/** A child's first task: spawn admits it with source "rpc". */
export function isFirstTaskInput(input: SessionInput): boolean {
	return input.type === "user" && input.behavior === "prompt" && input.source === "rpc";
}

function heldPath(lease: Pick<SessionLease, "sessionPath">): string {
	return `${lease.sessionPath}.held-inputs.json`;
}

function readHeldFile(lease: Pick<SessionLease, "sessionPath">): string | undefined {
	try {
		return readFileSync(heldPath(lease), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/** Whether a session's held input still has its first task. Changes nothing; an invalid file has none. */
export function holdsFirstTask(sessionPath: string): boolean {
	const raw = readHeldFile({ sessionPath });
	if (raw === undefined) return false;
	try {
		return decodeHeldInputs(raw).items.some((item) => isFirstTaskInput(item.input as SessionInput));
	} catch {
		return false;
	}
}

function writeHeldFile(lease: SessionLease, items: ReturnType<typeof decodeHeldInputs>["items"], paused: boolean) {
	lease.assertHeld();
	const record = paused ? (items.length ? items.map((item) => ({ ...item, paused: true })) : { paused: true }) : items;
	writeAtomic(heldPath(lease), JSON.stringify(record));
}

interface BashCompletionKey {
	readonly pid: number;
	readonly command: string;
}

type ActionCustody =
	| { readonly kind: "local" | "broker"; readonly id: string }
	| { readonly kind: "bash"; readonly id: string; readonly key: BashCompletionKey };

type UnwrittenPhase =
	| { readonly kind: "queued"; readonly missedNextTurn: boolean }
	| { readonly kind: "started"; readonly missedNextTurn: boolean };

type ActionPhase = UnwrittenPhase | { readonly kind: "written" };

interface Action {
	readonly custody: ActionCustody;
	readonly input: SessionInput;
	phase: ActionPhase;
	preparingResume?: true;
	readonly accepted: ReturnType<typeof deferred<Disposition>>;
	readonly delivered: ReturnType<typeof deferred<void>>;
	readonly completed: ReturnType<typeof deferred<void>>;
}

function createAction(input: SessionInput, custody: ActionCustody): Action {
	return {
		custody,
		input,
		phase: { kind: "queued", missedNextTurn: false },
		accepted: deferred<Disposition>(),
		delivered: deferred<void>(),
		completed: deferred<void>(),
	};
}

function isWritten(a: Action): boolean {
	return a.phase.kind === "written";
}

type QueuedUserAction = Action & { input: Extract<SessionInput, { type: "user" }> };

function canReturnToEditor(action: Action): action is QueuedUserAction {
	return (
		action.phase.kind === "queued" &&
		!action.preparingResume &&
		action.custody.kind === "local" &&
		action.input.type === "user" &&
		action.input.source !== "extension"
	);
}

function markStarted(phase: ActionPhase): ActionPhase {
	switch (phase.kind) {
		case "queued":
			return { kind: "started", missedNextTurn: phase.missedNextTurn };
		case "started":
		case "written":
			return phase;
		default: {
			const exhaustive: never = phase;
			return exhaustive;
		}
	}
}

function requeueUnwritten(phase: UnwrittenPhase, chargeMiss: boolean): "exhausted" | UnwrittenPhase {
	if (!chargeMiss) return phase;
	if (phase.missedNextTurn) return "exhausted";
	return { ...phase, missedNextTurn: true };
}

function toHeldRow(a: Action, paused: boolean) {
	if (a.phase.kind === "written") return undefined;
	switch (a.custody.kind) {
		case "bash":
		case "broker":
			return undefined;
		case "local":
			return {
				kind: "local" as const,
				id: a.custody.id,
				input:
					a.input.type === "custom"
						? { ...a.input, message: { ...a.input.message, content: a.input.message.content ?? [] } }
						: a.input,
				paused,
			};
		default: {
			const exhaustive: never = a.custody;
			return exhaustive;
		}
	}
}

function contextOnly(input: SessionInput) {
	if (input.type === "custom" && input.behavior !== "nextTurn" && !input.triggerTurn) return input;
}

function agentMessageId(message: Extract<SessionInput, { type: "custom" }>["message"]): string | undefined {
	const details = message.details;
	if (
		message.customType === AGENT_MESSAGE_CUSTOM_TYPE &&
		details &&
		typeof details === "object" &&
		"id" in details &&
		typeof details.id === "string" &&
		"message" in details &&
		typeof details.message === "string"
	)
		return details.id;
}

/** Queue state lives with the root worker. Pi owns preparation, transcript append and model execution. */
export class DaemonInput implements SessionInputController {
	private port!: SessionInputPort;
	private used = false;
	noteDirectUserAction() {
		if (this.suspended) throw new Error("Session input is suspended");
		this.used = true;
	}
	fenceUnused(): boolean {
		if (this.used || this.suspended || this.busy || this.actions.size) return false;
		this.suspended = "dispose";
		return true;
	}
	private readonly actions = new Map<SessionInput, Action>();
	private queue: Action[] = [];
	private injected: Action[] = [];
	private running?: Promise<void>;
	private suspended?: "restart" | "dispose";
	private paused = false;
	private lease?: SessionLease;
	private epoch = 0;
	private lastStopEpoch = 0;
	private readonly onSuspend?: () => void;
	constructor(onSuspend?: () => void) {
		this.onSuspend = onSuspend;
	}
	bind(port: SessionInputPort) {
		this.port = port;
	}
	admit(input: SessionInput, prepareUser?: () => Promise<boolean>): InputTicket {
		return this.admitAction(input, { kind: "local", id: randomUUID() }, { prepareUser });
	}
	/** Read the stop before binding extensions; recovery still owns dequeue and quarantine. */
	loadPause(lease: SessionLease) {
		this.lease = lease;
		const raw = readHeldFile(lease);
		if (raw === undefined) return;
		try {
			this.paused ||= decodeHeldInputs(raw).paused;
		} catch {
			// Leave an invalid file untouched until recovery, even if extension binding fails.
		}
	}
	/** Write only the pause, not the worker's in-memory queue. */
	savePause(paused: boolean) {
		const lease = this.lease;
		if (!lease) throw new Error("Session input lease is not bound");
		const raw = readHeldFile(lease);
		const items = raw === undefined ? [] : decodeHeldInputs(raw).items;
		writeHeldFile(lease, paused ? items : items.map(({ paused: _paused, ...item }) => item), paused);
	}
	get busy(): boolean {
		return this.port.busy() || this.running !== undefined || this.queue.some((action) => action.preparingResume);
	}
	get queuedCount(): number {
		return this.queue.length;
	}
	/** A view of host-held work, never an admission or a copy that can be resubmitted. */
	windowInput() {
		return {
			busy: this.busy,
			paused: this.paused,
			count: this.queue.length,
			canRestore: this.queue.some(canReturnToEditor),
			user: this.queue.flatMap(({ input, preparingResume }) =>
				input.type === "user" && !preparingResume ? [{ text: input.text, behavior: input.behavior }] : [],
			),
		};
	}
	/** Move only unstarted local user input to the editor, without changing pause or note custody. */
	restoreWindowInput(restore: (inputs: readonly QueuedUserAction["input"][]) => void): number {
		const previous = this.queue;
		const selected = previous.filter(canReturnToEditor);
		if (selected.length === 0) return 0;
		this.queue = previous.filter((action) => !canReturnToEditor(action));
		try {
			restore(selected.map(({ input }) => input));
		} catch (error) {
			this.queue = previous;
			throw error;
		}
		for (const { input } of selected) this.notDelivered(input, { handled: true });
		return selected.length;
	}

	private pendingAgentMessages(message: Extract<SessionInput, { type: "custom" }>["message"]) {
		const ids = new Set<string>();
		let triggers = 0;
		for (const a of this.actions.values()) {
			if (isWritten(a) || a.input.type !== "custom") continue;
			const id = agentMessageId(a.input.message);
			if (id === undefined) continue;
			ids.add(id);
			if (a.input.triggerTurn && a.input.behavior !== "nextTurn") triggers++;
		}
		const incoming = agentMessageId(message);
		return Math.max(incoming !== undefined && ids.has(incoming) ? 0 : ids.size, triggers);
	}
	async admitAgentMessage(
		message: Extract<SessionInput, { type: "custom" }>["message"],
	): Promise<"queued" | "delivered"> {
		const pending = this.pendingAgentMessages(message);
		if (pending >= 20)
			throw new Error(`Target session has too many pending messages: ${pending} unfinished, limit is 20`);
		const queued = this.running !== undefined || this.paused || this.port.busy();
		const ticket = this.admit(
			markCompactionResumeInput({ type: "custom", message, triggerTurn: true, behavior: "steer" }),
		);
		if (queued) return "queued";
		// Steering admission alone is not proof that the idle recipient received it.
		return Promise.race([
			ticket.delivered.then(() => "delivered" as const),
			this.waitForIdle().then(() => {
				throw new DaemonError(
					"command_result_uncertain",
					"Session stopped before agent message delivery was confirmed",
				);
			}),
		]);
	}
	/** Broker custody ends only when pi reports its durable host append. */
	async admitCotal(message: Extract<SessionInput, { type: "custom" }>["message"], behavior: "steer" | "followUp") {
		if (this.pendingAgentMessages(message) >= 20) throw new Error("Target session has too many pending messages");
		const ticket = this.admitAction(
			markCompactionResumeInput({ type: "custom", message, triggerTurn: true, behavior }),
			{ kind: "broker", id: randomUUID() },
		);
		await ticket.delivered;
	}
	/** Acknowledge admission without waiting for the current cell or the next model turn. */
	admitBashCompletion(details: BashCompletionKey & { readonly exitCode: number }): void {
		this.admitAction(
			{
				type: "custom",
				message: {
					customType: "async_bash_completion",
					content: `[bash-done pid:${details.pid} exit:${details.exitCode}]\n\nCommand: ${JSON.stringify(details.command)}`,
					display: true,
					details,
				},
				triggerTurn: true,
				behavior: "steer",
			},
			{ kind: "bash", id: randomUUID(), key: details },
		);
	}
	/** Remove the oldest exact match that Pi has not started or taken as steering. */
	withdrawBashCompletion({ pid, command }: BashCompletionKey): void {
		for (const a of this.actions.values()) {
			if (a.custody.kind !== "bash" || a.phase.kind !== "queued" || this.injected.includes(a)) continue;
			if (a.custody.key.pid !== pid || a.custody.key.command !== command) continue;
			this.notDelivered(a.input, { handled: true });
			return;
		}
	}
	/** Capture outside activity before claiming a tick, so its own prompts cannot defer siblings. */
	heartbeatDeferral(activity: HeartbeatActivity) {
		const streaming = activity.isStreaming;
		const busyBesidesStreaming =
			activity.isCompacting ||
			activity.isRetrying ||
			activity.isBashRunning ||
			activity.hasPendingBashMessages ||
			activity.pendingMessageCount > 0 ||
			(!streaming && (this.port.busy() || this.running !== undefined));
		const pending = [...this.actions.values()]
			// A held nextTurn note needs a trigger; it does not block one.
			.filter((a) => a.phase.kind === "queued" && a.input.behavior !== "nextTurn")
			.map((a) => a.custody.id);
		return (key: string, behavior: Extract<SessionInput, { type: "custom" }>["behavior"]) =>
			busyBesidesStreaming || pending.some((id) => id !== key) || (streaming && behavior === "followUp");
	}
	/** Check a durable claim in the same synchronous step that submits its prompt. */
	async admitHeartbeat(
		key: `heartbeat:${string}`,
		prepare: () => Extract<SessionInput, { type: "custom" }> | undefined,
	): Promise<boolean> {
		if (this.suspended) return false;
		for (const a of this.actions.values()) if (a.custody.id === key && !isWritten(a)) return false;
		const input = prepare();
		if (!input) return false;
		await this.admitAction(markCompactionResumeInput(input), { kind: "local", id: key }).accepted;
		return true;
	}
	/** A keyed edit retracts host-held prompts. Close also discards submitted prompts from the restart snapshot. */
	retractHeartbeats(key?: `heartbeat:${string}`) {
		for (const a of this.actions.values()) {
			const { id } = a.custody;
			if (
				isWritten(a) ||
				(key !== undefined && (a.phase.kind === "started" || this.injected.includes(a))) ||
				!id.startsWith("heartbeat:")
			)
				continue;
			if (key === undefined || id === key) this.notDelivered(a.input, { error: new Error("Heartbeat retracted") });
		}
	}
	private admitAction(
		input: SessionInput,
		custody: ActionCustody,
		{ prepareUser, holdContext }: { prepareUser?: () => Promise<boolean>; holdContext?: boolean } = {},
	): InputTicket {
		this.noteDirectUserAction();
		const a = createAction(input, custody);
		this.actions.set(input, a);
		const note = contextOnly(input);
		if (note && !holdContext) {
			try {
				this.port.append(note);
				a.accepted.resolve("queued");
			} catch (error) {
				this.notDelivered(input, { error });
			}
		} else if (this.paused && prepareUser) {
			a.preparingResume = true;
			this.queue.push(a);
			void this.resume(a, prepareUser);
		} else {
			if (this.running || this.paused || this.port.busy() || input.behavior !== "prompt")
				a.accepted.resolve("queued");
			this.queue.push(a);
			this.schedule();
		}
		return { accepted: a.accepted.promise, delivered: a.delivered.promise, completed: a.completed.promise };
	}
	private async resume(a: Action, prepareUser: () => Promise<boolean>) {
		try {
			if (!(await prepareUser())) {
				this.notDelivered(a.input, { handled: true });
				return;
			}
			if (!this.queue.includes(a)) return;
			if (this.paused) {
				this.savePause(false);
				this.paused = false;
				// The user's input, not a stale notice, starts the resumed run.
				this.queue = [
					...this.queue.filter((item) => item.custody.kind !== "bash"),
					...this.queue.filter((item) => item.custody.kind === "bash"),
				];
			}
			a.preparingResume = undefined;
			if (
				this.running ||
				this.port.busy() ||
				a.input.behavior !== "prompt" ||
				this.queue.find((item) => item.input.behavior !== "nextTurn") !== a
			)
				a.accepted.resolve("queued");
			this.schedule();
		} catch (error) {
			this.notDelivered(a.input, { error });
		}
	}
	started(inputs: readonly SessionInput[]) {
		for (const input of inputs) {
			const a = this.actions.get(input);
			if (!a) continue;
			a.phase = markStarted(a.phase);
			a.accepted.resolve("started");
		}
	}
	delivered(input: SessionInput) {
		const a = this.actions.get(input);
		if (!a) return;
		a.phase = { kind: "written" };
		a.delivered.resolve();
		if (contextOnly(input)) {
			a.completed.resolve();
			this.actions.delete(input);
		}
	}
	notDelivered(input: SessionInput, result: { handled: true } | { error: unknown }) {
		const a = this.actions.get(input);
		if (!a) return;
		this.actions.delete(input);
		this.queue = this.queue.filter((item) => item !== a);
		if ("error" in result) {
			a.accepted.reject(result.error);
			a.completed.reject(result.error);
			a.delivered.reject(result.error);
		} else {
			a.accepted.resolve("handled");
			a.completed.resolve();
			a.delivered.reject(new Error("Input handled before delivery"));
		}
	}
	suspend(reason: "restart" | "user-stop" | "abort" | "dispose") {
		this.onSuspend?.();
		if (reason === "abort") return;
		this.epoch++;
		if (reason === "user-stop") {
			this.paused = true;
			this.lastStopEpoch = this.epoch;
		} else this.suspended = reason;
		for (const a of this.actions.values()) {
			if (a.preparingResume)
				this.notDelivered(a.input, { error: reason === "user-stop" ? inputInterrupted : sessionDisposed });
			else if (reason === "dispose" || (reason === "restart" && a.custody.kind !== "local" && !isWritten(a)))
				this.notDelivered(a.input, { error: sessionDisposed });
		}
		if (reason === "user-stop") for (const a of this.queue) a.accepted.resolve("queued");
	}
	async drain(point: "turn_end" | "settled") {
		if (point === "settled") {
			this.schedule();
			return;
		}
		if (this.suspended || this.paused) return;
		const i = this.queue.findIndex((a) => a.input.behavior === "steer" && !contextOnly(a.input));
		if (i < 0) return;
		const [a] = this.queue.splice(i, 1);
		a.preparingResume = undefined;
		a.accepted.resolve("queued");
		this.injected.push(a);
		await this.port.inject([a.input]);
	}
	/** Snapshot only admitted local work whose transcript append has not completed. */
	hold(lease: SessionLease) {
		const pending: { action: Action; row: Static<typeof heldRowSchema> }[] = [];
		const invalid: Action[] = [];
		for (const action of this.actions.values()) {
			try {
				const row = toHeldRow(action, this.paused);
				if (!row) continue;
				// Check what the next open will read: one unreadable row would quarantine the whole file.
				const stored: unknown = JSON.parse(JSON.stringify(row));
				if (Check(heldRowSchema, stored)) pending.push({ action, row: stored });
				else invalid.push(action);
			} catch {
				// An encoding error can quote the input, so only the count is reported.
				invalid.push(action);
			}
		}
		// The broker holds its own messages, so a paused queue may have no local rows.
		writeHeldFile(
			lease,
			pending.map(({ row }) => row),
			this.paused,
		);
		// Close has joined preparation only for actions that the run or drain already took.
		const queued = new Set(this.queue);
		for (const { action } of pending) if (!queued.has(action)) action.accepted.resolve("queued");
		if (!invalid.length) return;
		const error = new DaemonError("input_not_delivered", `Invalid held inputs not saved: ${invalid.length}`);
		for (const a of invalid) this.notDelivered(a.input, { error });
		throw error;
	}
	/** Dequeue durably before submitting; a crash may lose the item but cannot replay it. */
	recover(lease: SessionLease): { input: SessionInput; ticket: InputTicket }[] {
		const raw = readHeldFile(lease);
		if (raw === undefined) return [];
		let held: ReturnType<typeof decodeHeldInputs>;
		try {
			held = decodeHeldInputs(raw);
		} catch (error) {
			lease.assertHeld();
			const destination = quarantineFile(heldPath(lease));
			console.error(`Held input file moved to ${destination}: ${String(error)}`);
			return [];
		}
		const recovered: { input: SessionInput; ticket: InputTicket }[] = [];
		if (this.suspended && (held.paused || held.items.length)) throw new Error("Session input is suspended");
		this.paused ||= held.paused;
		const retained: typeof held.items = [];
		for (const [index, item] of held.items.entries()) {
			if (this.suspended) throw new Error("Session input is suspended");
			// Pi takes display as given at runtime, even when an untyped extension omits it.
			const input = item.input as SessionInput;
			// On user inputs this marker defers the auth check to run start, not compaction accounting.
			if (input.type === "user") Object.defineProperty(input, compactionResumeInput, { value: true });
			else markCompactionResumeInput(input);
			const holdContext = this.paused && contextOnly(input) !== undefined;
			if (holdContext) retained.push(item);
			else writeHeldFile(lease, [...retained, ...held.items.slice(index + 1)], this.paused);
			let ticket: InputTicket;
			try {
				ticket = this.admitAction(input, { kind: "local", id: item.id }, { holdContext });
			} catch (error) {
				if (!holdContext) writeHeldFile(lease, [...retained, ...held.items.slice(index)], this.paused);
				throw error;
			}
			recovered.push({ input, ticket });
			// Preparation and run failures reject completed even if accepted already settled.
			void ticket.completed.catch((error) => {
				if (error !== sessionDisposed) console.error(`Recovered input ${item.id} failed: ${String(error)}`);
			});
		}
		return recovered;
	}
	async waitForIdle() {
		while (this.running) await this.running;
	}
	private schedule() {
		if (
			this.running ||
			this.suspended ||
			this.paused ||
			this.port.busy() ||
			!this.queue.some((a) => a.input.behavior !== "nextTurn")
		)
			return;
		this.running = Promise.resolve()
			.then(() => this.run())
			.finally(() => {
				this.running = undefined;
				this.schedule();
			});
	}
	private appendRecoveredContext(a: Action, input: NonNullable<ReturnType<typeof contextOnly>>) {
		try {
			const lease = this.lease;
			if (!lease) throw new Error("Session input lease is not bound");
			const raw = readHeldFile(lease);
			if (raw === undefined) throw inputInterrupted;
			const { items } = decodeHeldInputs(raw);
			// As with other recovered rows, never append before consuming the saved row.
			const index = items.findIndex((item) => item.id === a.custody.id);
			if (index < 0) throw inputInterrupted;
			items.splice(index, 1);
			writeHeldFile(lease, items, false);
			this.port.append(input);
		} catch (error) {
			this.notDelivered(a.input, { error });
		}
	}
	private holdBashAfterStop(action: Action, epoch: number): boolean {
		if (
			action.custody.kind !== "bash" ||
			isWritten(action) ||
			epoch >= this.lastStopEpoch ||
			this.actions.get(action.input) !== action
		)
			return false;
		action.phase = { kind: "queued", missedNextTurn: false };
		// The actions map keeps admission order even after the run takes a notice.
		const order = [...this.actions.values()];
		const index = order.indexOf(action);
		const next = this.queue.findIndex((a) => a.custody.kind === "bash" && order.indexOf(a) > index);
		this.queue.splice(next < 0 ? this.queue.length : next, 0, action);
		return true;
	}
	private async run() {
		while (!this.suspended && !this.paused && !this.port.busy()) {
			const i = this.queue.findIndex((a) => a.input.behavior !== "nextTurn");
			if (i < 0) return;
			const [trigger] = this.queue.splice(i, 1);
			trigger.preparingResume = undefined;
			const context = contextOnly(trigger.input);
			if (context) {
				this.appendRecoveredContext(trigger, context);
				continue;
			}
			const notes = this.queue.filter((a) => a.input.behavior === "nextTurn");
			const batch = [trigger, ...notes];
			this.queue = this.queue.filter((a) => a.input.behavior !== "nextTurn");
			const epoch = this.epoch;
			let chargeMiss = false;
			try {
				chargeMiss = await this.port.run(
					batch.map((a) => a.input),
					() =>
						epoch === this.epoch &&
						batch.every(
							(a) =>
								(a.custody.kind !== "bash" && !a.custody.id.startsWith("heartbeat:")) ||
								this.actions.has(a.input),
						),
				);
				if (!chargeMiss) {
					// Pi already started and appended this context-only trigger. Only the held notes remain.
					if (isWritten(trigger)) {
						trigger.completed.resolve();
						this.actions.delete(trigger.input);
						continue;
					}
					if (this.suspended === "restart" && epoch >= this.lastStopEpoch) return;
					for (const a of this.injected) {
						if (!this.holdBashAfterStop(a, epoch)) this.notDelivered(a.input, { error: inputInterrupted });
					}
					if (epoch === this.epoch) {
						if (this.actions.has(trigger.input)) this.queue.unshift(trigger);
					} else if (!this.holdBashAfterStop(trigger, epoch)) {
						this.notDelivered(trigger.input, { error: inputInterrupted });
					}
					return;
				}
				for (const a of [trigger, ...this.injected]) {
					if (this.holdBashAfterStop(a, epoch)) continue;
					if (!isWritten(a) && epoch < this.lastStopEpoch) a.delivered.reject(inputInterrupted);
					else if (this.suspended === "restart" && !isWritten(a)) continue;
					else if (a === trigger && a.custody.kind === "broker" && !isWritten(a)) {
						this.notDelivered(a.input, {
							error: new DaemonError("input_not_delivered", "Run ended before message delivery"),
						});
						continue;
					}
					a.completed.resolve();
					this.actions.delete(a.input);
				}
			} catch (error) {
				// Pi writes the trigger before the notes. A throw before that write does not charge a miss.
				chargeMiss ||= isWritten(trigger);
				for (const a of [trigger, ...this.injected]) {
					if (!this.holdBashAfterStop(a, epoch)) this.notDelivered(a.input, { error });
				}
			} finally {
				// Restart snapshots still-owned notes from actions; only a live worker puts them back in the queue.
				const unwritten: Action[] = [];
				for (const note of notes) {
					if (this.actions.get(note.input) !== note) continue;
					if (note.phase.kind === "written" || (note.phase.kind === "started" && epoch < this.lastStopEpoch)) {
						if (!isWritten(note)) note.delivered.reject(inputInterrupted);
						note.completed.resolve();
						this.actions.delete(note.input);
						continue;
					}
					if (this.suspended) continue;
					const outcome = requeueUnwritten(note.phase, chargeMiss && epoch === this.epoch);
					if (outcome === "exhausted") {
						this.notDelivered(note.input, {
							error: new DaemonError("input_not_delivered", "Next-turn note not delivered after one retry"),
						});
						continue;
					}
					note.phase = outcome;
					unwritten.push(note);
				}
				this.queue.unshift(...unwritten);
				this.injected = [];
			}
		}
	}
}
