import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
	AgentSession,
	InputTicket,
	SessionInput,
	SessionInputController,
	SessionInputPort,
} from "@earendil-works/pi-coding-agent";

import { Type } from "typebox";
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
const heldSchema = Type.Array(
	Type.Object({
		kind: Type.Literal("local"),
		id: Type.String({ minLength: 1 }),
		input: inputSchema,
		paused: Type.Optional(Type.Boolean()),
	}),
);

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

type ActionCustody = { readonly kind: "local" | "broker"; readonly id: string };

type UnwrittenPhase =
	| { readonly kind: "queued"; readonly missedNextTurn: boolean }
	| { readonly kind: "started"; readonly missedNextTurn: boolean };

type ActionPhase = UnwrittenPhase | { readonly kind: "written" };

interface Action {
	readonly custody: ActionCustody;
	readonly input: SessionInput;
	phase: ActionPhase;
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
			const exhaustive: never = a.custody.kind;
			return exhaustive;
		}
	}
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
	private readonly actions = new Map<SessionInput, Action>();
	private queue: Action[] = [];
	private injected: Action[] = [];
	private running?: Promise<void>;
	private suspended?: "restart" | "dispose";
	private paused = false;
	private epoch = 0;
	bind(port: SessionInputPort) {
		this.port = port;
	}
	admit(input: SessionInput): InputTicket {
		if (!this.suspended && input.behavior === "prompt") this.paused = false;
		return this.admitLocal(input, randomUUID());
	}
	get queuedCount(): number {
		return this.queue.length;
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
		const ticket = this.admitLocal(
			markCompactionResumeInput({ type: "custom", message, triggerTurn: true, behavior }),
			randomUUID(),
			true,
		);
		await ticket.delivered;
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
		await this.admitLocal(markCompactionResumeInput(input), key).accepted;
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
	private admitLocal(input: SessionInput, id: string, broker = false): InputTicket {
		if (this.suspended) throw new Error("Session input is suspended");
		const a = createAction(input, { kind: broker ? "broker" : "local", id });
		this.actions.set(input, a);
		if (input.type === "custom" && input.behavior !== "nextTurn" && !input.triggerTurn) {
			try {
				this.port.append(input);
				a.accepted.resolve("queued");
			} catch (error) {
				this.notDelivered(input, { error });
			}
		} else {
			if (this.running || this.suspended || this.paused || this.port.busy() || input.behavior !== "prompt")
				a.accepted.resolve("queued");
			this.queue.push(a);
			this.schedule();
		}
		return { accepted: a.accepted.promise, delivered: a.delivered.promise, completed: a.completed.promise };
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
		if (input.type === "custom" && input.behavior !== "nextTurn" && !input.triggerTurn) {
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
		if (reason === "abort") return;
		if (reason === "user-stop") this.paused = true;
		else this.suspended = reason;
		this.epoch++;
		for (const a of this.actions.values())
			if (reason === "dispose" || (reason === "restart" && a.custody.kind === "broker" && !isWritten(a)))
				this.notDelivered(a.input, { error: sessionDisposed });
	}
	async drain(point: "turn_end" | "settled") {
		if (point === "settled") {
			this.schedule();
			return;
		}
		if (this.suspended || this.paused) return;
		const i = this.queue.findIndex((a) => a.input.behavior === "steer");
		if (i < 0) return;
		const [a] = this.queue.splice(i, 1);
		this.injected.push(a);
		await this.port.inject([a.input]);
	}
	/** Snapshot only admitted local work whose transcript append has not completed. */
	hold(lease: SessionLease) {
		const pending = Array.from(this.actions.values()).flatMap((a) => {
			const row = toHeldRow(a, this.paused);
			return row ? [row] : [];
		});
		lease.assertHeld();
		// The broker holds its own messages, so a paused queue may have no local rows.
		writeAtomic(
			`${lease.sessionPath}.held-inputs.json`,
			JSON.stringify(this.paused && !pending.length ? { paused: true } : pending),
		);
	}
	/** Dequeue durably before submitting; a crash may lose the item but cannot replay it. */
	recover(lease: SessionLease): { input: SessionInput; ticket: InputTicket }[] {
		const path = `${lease.sessionPath}.held-inputs.json`;
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		let held: ReturnType<typeof decodeHeldInputs>;
		try {
			held = decodeHeldInputs(raw);
		} catch (error) {
			lease.assertHeld();
			const destination = quarantineFile(path);
			console.error(`Held input file moved to ${destination}: ${String(error)}`);
			return [];
		}
		const recovered: { input: SessionInput; ticket: InputTicket }[] = [];
		if (this.suspended && (held.paused || held.items.length)) throw new Error("Session input is suspended");
		this.paused ||= held.paused;
		if (held.paused && !held.items.length) {
			lease.assertHeld();
			writeAtomic(path, "[]");
		}
		for (const [index, item] of held.items.entries()) {
			if (this.suspended) throw new Error("Session input is suspended");
			lease.assertHeld();
			writeAtomic(path, JSON.stringify(held.items.slice(index + 1)));
			let ticket: InputTicket;
			try {
				// Pi takes display as given at runtime, even when an untyped extension omits it.
				ticket = this.admitLocal(markCompactionResumeInput(item.input as SessionInput), item.id);
			} catch (error) {
				lease.assertHeld();
				writeAtomic(path, JSON.stringify(held.items.slice(index)));
				throw error;
			}
			recovered.push({ input: item.input as SessionInput, ticket });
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
	private async run() {
		while (!this.suspended && !this.paused && !this.port.busy()) {
			const i = this.queue.findIndex((a) => a.input.behavior !== "nextTurn");
			if (i < 0) return;
			const [trigger] = this.queue.splice(i, 1);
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
						batch.every((a) => !a.custody.id.startsWith("heartbeat:") || this.actions.has(a.input)),
				);
				if (!chargeMiss) {
					if (this.suspended === "restart") return;
					// At cutoff, pi can persist an extension trigger as context without starting a turn.
					// Leave nextTurn notes untouched and continue to any ready trigger.
					if (isWritten(trigger)) {
						trigger.completed.resolve();
						this.actions.delete(trigger.input);
						continue;
					}
					const error = new DaemonError("input_not_delivered", "Input interrupted before delivery");
					for (const a of this.injected) this.notDelivered(a.input, { error });
					if (epoch !== this.epoch) this.notDelivered(trigger.input, { error });
					else if (this.actions.has(trigger.input)) this.queue.unshift(trigger);
					return;
				}
				for (const a of [trigger, ...this.injected]) {
					if (this.suspended === "restart" && !isWritten(a)) continue;
					if (a === trigger && a.custody.kind === "broker" && !isWritten(a)) {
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
				for (const a of [trigger, ...this.injected]) this.notDelivered(a.input, { error });
			} finally {
				// Restart snapshots still-owned notes from actions; only a live worker puts them back in the queue.
				const unwritten: Action[] = [];
				for (const note of notes) {
					if (this.actions.get(note.input) !== note) continue;
					if (note.phase.kind === "written") {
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
