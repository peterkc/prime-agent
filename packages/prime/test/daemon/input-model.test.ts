import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InputTicket, SessionInput, SessionInputPort } from "@earendil-works/pi-coding-agent";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DaemonInput, type HeartbeatActivity } from "../../src/daemon/input.ts";
import { acquireSessionLease, type SessionLease } from "../../src/daemon/lease.ts";
import { AGENT_MESSAGE_CUSTOM_TYPE } from "../../src/daemon/messages.ts";
import { DaemonError } from "../../src/daemon/protocol.ts";

// ---------------------------------------------------------------------------
// Deterministic in-process test harness (zero wall-clock timers)
// ---------------------------------------------------------------------------

interface ActiveRun {
	readonly inputs: readonly SessionInput[];
	readonly shouldContinue: () => boolean;
	readonly injected: SessionInput[];
	readonly resolve: (chargeMiss: boolean) => void;
	readonly reject: (error: Error) => void;
	settled: boolean;
}

class ControlledPort implements SessionInputPort {
	activeRun?: ActiveRun;
	private controller!: DaemonInput;
	readonly transcript = () => [];

	bind(controller: DaemonInput) {
		this.controller = controller;
		controller.bind(this);
	}

	busy(): boolean {
		return this.activeRun !== undefined;
	}

	append(input: SessionInput): void {
		this.controller.delivered(input);
	}

	async inject(inputs: readonly SessionInput[]): Promise<void> {
		if (!this.activeRun) throw new Error("Injected with no active run");
		this.activeRun.injected.push(...inputs);
	}

	run(inputs: readonly SessionInput[], shouldContinue: () => boolean): Promise<boolean> {
		if (this.activeRun) throw new Error("Overlapping port.run invocations");
		const { promise, resolve, reject } = Promise.withResolvers<boolean>();
		this.activeRun = {
			inputs,
			shouldContinue,
			injected: [],
			resolve: (chargeMiss) => {
				if (this.activeRun && !this.activeRun.settled) {
					this.activeRun.settled = true;
					this.activeRun = undefined;
				}
				resolve(chargeMiss);
			},
			reject: (error) => {
				if (this.activeRun && !this.activeRun.settled) {
					this.activeRun.settled = true;
					this.activeRun = undefined;
				}
				reject(error);
			},
			settled: false,
		};
		return promise;
	}
}

async function flushMicrotasks(turns = 8): Promise<void> {
	for (let i = 0; i < turns; i++) await Promise.resolve();
}

function idleActivity(): HeartbeatActivity {
	return {
		isCompacting: false,
		isRetrying: false,
		isBashRunning: false,
		hasPendingBashMessages: false,
		pendingMessageCount: 0,
		isStreaming: false,
	};
}

function userInput(tag: string, behavior: "prompt" | "steer" | "followUp"): SessionInput {
	return { type: "user", text: tag, behavior };
}

function nextTurnInput(tag: string): Extract<SessionInput, { type: "custom" }> {
	return {
		type: "custom",
		message: { customType: "note", content: tag, display: false },
		triggerTurn: false,
		behavior: "nextTurn",
	};
}

function agentMessage(id: string, body = `msg:${id}`): Extract<SessionInput, { type: "custom" }>["message"] {
	return {
		customType: AGENT_MESSAGE_CUSTOM_TYPE,
		content: body,
		display: true,
		details: { id, message: body },
	};
}

function heartbeatInput(key: `heartbeat:${string}`, seq = 0): Extract<SessionInput, { type: "custom" }> {
	return {
		type: "custom",
		message: { customType: "heartbeat_prompt", content: `${key}#${seq}`, display: false },
		triggerTurn: true,
		behavior: "followUp",
	};
}

function inputTag(input: SessionInput): string {
	if (input.type === "user") return input.text;
	const details = input.message.details as { id?: string } | undefined;
	if (details?.id) return `agent:${details.id}`;
	return typeof input.message.content === "string" ? input.message.content : JSON.stringify(input.message.content);
}

// ---------------------------------------------------------------------------
// Pure reference model (simpler than DaemonInput, checked differentially)
// ---------------------------------------------------------------------------

type TrackedOutcome = { state: "pending" } | { state: "resolved" } | { state: "rejected"; error: unknown };

interface ModelItem {
	readonly seq: number;
	readonly tag: string;
	readonly kind: "local" | "broker" | "heartbeat";
	heartbeatKey?: `heartbeat:${string}`;
	readonly behavior: "prompt" | "steer" | "followUp" | "nextTurn";
	readonly input: SessionInput;
	started: boolean;
	written: boolean;
	missedNextTurn: boolean;
}

interface RefModel {
	paused: boolean;
	suspended: "none" | "restart" | "dispose";
	epoch: number;
	queue: ModelItem[];
	active: {
		trigger: ModelItem;
		notes: ModelItem[];
		injected: ModelItem[];
		epoch: number;
	} | null;
	writtenTags: Set<string>;
	brokerOutcomes: Map<string, TrackedOutcome>;
	nextSeq: number;
}

interface RealSystem {
	controller: DaemonInput;
	port: ControlledPort;
	lease: SessionLease;
	sessionPath: string;
	heldPath: string;
	transcript: string[];
	brokerPromises: Map<string, TrackedOutcome>;
}

function createModel(): RefModel {
	return {
		paused: false,
		suspended: "none",
		epoch: 0,
		queue: [],
		active: null,
		writtenTags: new Set(),
		brokerOutcomes: new Map(),
		nextSeq: 1,
	};
}

function trackedItems(m: RefModel): ModelItem[] {
	const items = [...m.queue];
	if (m.active) {
		items.push(m.active.trigger, ...m.active.notes, ...m.active.injected);
	}
	return items;
}

function tryStartRunInModel(m: RefModel): void {
	if (m.active || m.suspended !== "none" || m.paused) return;
	const idx = m.queue.findIndex((item) => item.behavior !== "nextTurn");
	if (idx < 0) return;
	const [trigger] = m.queue.splice(idx, 1);
	const notes = m.queue.filter((item) => item.behavior === "nextTurn");
	m.queue = m.queue.filter((item) => item.behavior !== "nextTurn");
	m.active = { trigger, notes, injected: [], epoch: m.epoch };
}

function checkInvariants(m: RefModel, r: RealSystem): void {
	// 1. Exact queue length equivalence with reference model
	expect(r.controller.queuedCount).toBe(m.queue.length);

	// 2. Active run presence matches model (never running while paused when idle)
	expect(r.port.activeRun !== undefined).toBe(m.active !== null);
	if (m.active && r.port.activeRun) {
		const expectedBatch = [m.active.trigger, ...m.active.notes].map((it) => it.tag);
		const actualBatch = r.port.activeRun.inputs.map(inputTag);
		expect(actualBatch).toEqual(expectedBatch);
		const expectedContinue =
			m.active.epoch === m.epoch &&
			[m.active.trigger, ...m.active.notes].every((it) => it.kind !== "heartbeat" || it.heartbeatKey !== undefined);
		expect(r.port.activeRun.shouldContinue()).toBe(expectedContinue);
	}

	// 3. No-replay invariant: durable transcript has no duplicate item tags
	const uniqueTranscript = new Set(r.transcript);
	expect(uniqueTranscript.size).toBe(r.transcript.length);
	expect(uniqueTranscript).toEqual(m.writtenTags);

	// 4. Broker custody invariant: admitCotal resolves iff written; never resolves unwritten
	for (const [tag, outcome] of r.brokerPromises.entries()) {
		const expected = m.brokerOutcomes.get(tag);
		expect(outcome.state).toBe(expected?.state);
		if (outcome.state === "resolved") {
			expect(m.writtenTags.has(tag)).toBe(true);
		}
	}

	// 5. Heartbeat deferral invariant: nextTurn notes alone must never defer a heartbeat
	const defer = r.controller.heartbeatDeferral(idleActivity());
	const hasOtherQueuedTrigger = m.queue.some(
		(it) => !it.started && !it.written && it.behavior !== "nextTurn" && it.heartbeatKey !== "heartbeat:probe",
	);
	const expectedDefer = m.active !== null || hasOtherQueuedTrigger;
	expect(defer("heartbeat:probe", "followUp")).toBe(expectedDefer);
}

// ---------------------------------------------------------------------------
// fast-check stateful commands driving real DaemonInput + RefModel in lockstep
// ---------------------------------------------------------------------------

class AdmitLocalCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	readonly behavior: "prompt" | "steer" | "followUp" | "nextTurn";
	constructor(behavior: "prompt" | "steer" | "followUp" | "nextTurn") {
		this.behavior = behavior;
	}
	check(m: Readonly<RefModel>): boolean {
		return m.suspended === "none";
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		const seq = m.nextSeq++;
		const tag = `local-${this.behavior}-${seq}`;
		const input = this.behavior === "nextTurn" ? nextTurnInput(tag) : userInput(tag, this.behavior);
		const item: ModelItem = {
			seq,
			tag,
			kind: "local",
			behavior: this.behavior,
			input,
			started: false,
			written: false,
			missedNextTurn: false,
		};

		if (this.behavior === "prompt") m.paused = false;
		m.queue.push(item);
		tryStartRunInModel(m);

		const ticket = r.controller.admit(input);
		void ticket.completed.catch(() => {});
		void ticket.delivered.catch(() => {});
		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return `AdmitLocal(${this.behavior})`;
	}
}

class AdmitCotalCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	readonly behavior: "steer" | "followUp";
	constructor(behavior: "steer" | "followUp") {
		this.behavior = behavior;
	}
	check(m: Readonly<RefModel>): boolean {
		return m.suspended === "none";
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		const seq = m.nextSeq++;
		const id = `cotal-${seq}`;
		const tag = `agent:${id}`;
		const msg = agentMessage(id);
		r.brokerPromises.set(tag, { state: "pending" });
		m.brokerOutcomes.set(tag, { state: "pending" });

		const promise = r.controller.admitCotal(msg, this.behavior);
		promise.then(
			() => {
				r.brokerPromises.set(tag, { state: "resolved" });
			},
			(error) => {
				r.brokerPromises.set(tag, { state: "rejected", error });
			},
		);

		const item: ModelItem = {
			seq,
			tag,
			kind: "broker",
			behavior: this.behavior,
			input: { type: "custom", message: msg, triggerTurn: true, behavior: this.behavior },
			started: false,
			written: false,
			missedNextTurn: false,
		};
		m.queue.push(item);
		tryStartRunInModel(m);

		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return `AdmitCotal(${this.behavior})`;
	}
}

class AdmitHeartbeatCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	readonly slot: "a" | "b";
	constructor(slot: "a" | "b") {
		this.slot = slot;
	}
	check(m: Readonly<RefModel>): boolean {
		return m.suspended === "none";
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		const key: `heartbeat:${string}` = `heartbeat:${this.slot}`;
		const duplicate = trackedItems(m).some((it) => it.heartbeatKey === key && !it.written);
		const seq = m.nextSeq++;
		const input = heartbeatInput(key, seq);
		const accepted = await r.controller.admitHeartbeat(key, () => input);
		expect(accepted).toBe(!duplicate);
		if (!duplicate) {
			const item: ModelItem = {
				seq,
				tag: `${key}#${seq}`,
				kind: "heartbeat",
				heartbeatKey: key,
				behavior: "followUp",
				input,
				started: false,
				written: false,
				missedNextTurn: false,
			};
			m.queue.push(item);
			tryStartRunInModel(m);
		}
		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return `AdmitHeartbeat(${this.slot})`;
	}
}

class RetractHeartbeatCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	readonly slot?: "a" | "b";
	constructor(slot?: "a" | "b") {
		this.slot = slot;
	}
	check(m: Readonly<RefModel>): boolean {
		return m.suspended === "none";
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		const key: `heartbeat:${string}` | undefined = this.slot ? `heartbeat:${this.slot}` : undefined;
		r.controller.retractHeartbeats(key);
		const matches = (it: ModelItem, inInjected: boolean) => {
			if (it.kind !== "heartbeat" || it.written) return false;
			if (key !== undefined && (it.started || inInjected)) return false;
			return key === undefined || it.heartbeatKey === key;
		};
		m.queue = m.queue.filter((it) => !matches(it, false));
		if (m.active) {
			if (matches(m.active.trigger, false)) {
				// Retracted active trigger stays in activeRun until run finishes, but removed from actions.
				// Mark written=false; if run returns false on shouldContinue, trigger won't be re-queued.
				m.active.trigger.heartbeatKey = undefined;
			}
			m.active.notes = m.active.notes.filter((it) => !matches(it, false));
		}
		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return `RetractHeartbeat(${this.slot ?? "all"})`;
	}
}

class StartRunCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	check(m: Readonly<RefModel>): boolean {
		return m.active !== null && !m.active.trigger.started;
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		const active = m.active!;
		const run = r.port.activeRun!;
		r.controller.started(run.inputs);
		active.trigger.started = true;
		for (const note of active.notes) note.started = true;
		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return "StartRun";
	}
}

class DeliverItemCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	readonly target: "trigger" | "firstNote" | "firstInjected";
	constructor(target: "trigger" | "firstNote" | "firstInjected") {
		this.target = target;
	}
	check(m: Readonly<RefModel>): boolean {
		if (!m.active) return false;
		if (this.target === "trigger") {
			return (
				!m.active.trigger.written &&
				(m.active.trigger.kind !== "heartbeat" || m.active.trigger.heartbeatKey !== undefined)
			);
		}
		if (this.target === "firstNote") return m.active.notes.some((n) => !n.written);
		return m.active.injected.some((inj) => !inj.written);
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		const active = m.active!;
		const run = r.port.activeRun!;
		let modelItem: ModelItem | undefined;
		let realInput: SessionInput | undefined;
		if (this.target === "trigger") {
			modelItem = active.trigger;
			realInput = run.inputs[0];
		} else if (this.target === "firstNote") {
			const idx = active.notes.findIndex((n) => !n.written);
			modelItem = active.notes[idx];
			realInput = run.inputs[idx + 1];
		} else {
			const idx = active.injected.findIndex((inj) => !inj.written);
			modelItem = active.injected[idx];
			realInput = run.injected[idx];
		}
		if (!modelItem || !realInput) return;

		r.controller.delivered(realInput);
		r.transcript.push(modelItem.tag);
		modelItem.written = true;
		m.writtenTags.add(modelItem.tag);
		if (modelItem.kind === "broker") {
			m.brokerOutcomes.set(modelItem.tag, { state: "resolved" });
		}
		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return `Deliver(${this.target})`;
	}
}

class DrainTurnEndCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	check(m: Readonly<RefModel>): boolean {
		return m.active !== null && m.suspended === "none" && !m.paused;
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		await r.controller.drain("turn_end");
		const idx = m.queue.findIndex((it) => it.behavior === "steer");
		if (idx >= 0) {
			const [steered] = m.queue.splice(idx, 1);
			m.active!.injected.push(steered);
		}
		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return "DrainTurnEnd";
	}
}

class FinishRunCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	readonly outcome: "complete" | "interrupted" | "throw";
	constructor(outcome: "complete" | "interrupted" | "throw") {
		this.outcome = outcome;
	}
	check(m: Readonly<RefModel>): boolean {
		return m.active !== null;
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		const active = m.active!;
		const run = r.port.activeRun!;
		m.active = null;

		let chargeMiss = false;
		if (this.outcome === "complete") {
			chargeMiss = true;
			run.resolve(true);
			if (active.trigger.kind === "broker" && !active.trigger.written && m.suspended !== "restart") {
				m.brokerOutcomes.set(active.trigger.tag, { state: "rejected", error: "unwritten" });
			}
		} else if (this.outcome === "interrupted") {
			chargeMiss = false;
			run.resolve(false);
			if (m.suspended !== "restart") {
				for (const inj of active.injected) {
					if (inj.kind === "broker" && !inj.written) {
						m.brokerOutcomes.set(inj.tag, { state: "rejected", error: "interrupted" });
					}
				}
				if (active.epoch !== m.epoch) {
					if (active.trigger.kind === "broker" && !active.trigger.written) {
						m.brokerOutcomes.set(active.trigger.tag, { state: "rejected", error: "epoch" });
					}
				} else if (active.trigger.kind !== "heartbeat" || active.trigger.heartbeatKey !== undefined) {
					active.trigger.started = false;
					m.queue.unshift(active.trigger);
				}
			}
		} else {
			chargeMiss = active.trigger.written;
			run.reject(new Error("simulated run failure"));
			for (const it of [active.trigger, ...active.injected]) {
				if (it.kind === "broker" && !it.written) {
					m.brokerOutcomes.set(it.tag, { state: "rejected", error: "throw" });
				}
			}
		}

		// Finally: unwritten nextTurn notes (bounded 1 retry when chargeMiss && same epoch)
		const requeuedNotes: ModelItem[] = [];
		for (const note of active.notes) {
			if (note.written) continue;
			if (m.suspended !== "none") continue;
			if (chargeMiss && active.epoch === m.epoch) {
				if (note.missedNextTurn) {
					continue;
				}
				note.missedNextTurn = true;
			}
			note.started = false;
			requeuedNotes.push(note);
		}
		m.queue.unshift(...requeuedNotes);
		tryStartRunInModel(m);

		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return `FinishRun(${this.outcome})`;
	}
}

class UserStopCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	check(m: Readonly<RefModel>): boolean {
		return m.suspended === "none";
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		r.controller.suspend("user-stop");
		m.paused = true;
		m.epoch++;
		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return "UserStop";
	}
}

class RestartWorkerCmd implements fc.AsyncCommand<RefModel, RealSystem> {
	check(m: Readonly<RefModel>): boolean {
		return m.suspended === "none";
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		r.controller.suspend("restart");
		m.suspended = "restart";
		m.epoch++;

		// All still-tracked items (queued + in-flight trigger/notes/injected) in admission order.
		const allTracked = trackedItems(m)
			.filter((it) => it.kind !== "heartbeat" || it.heartbeatKey !== undefined)
			.sort((a, b) => a.seq - b.seq);

		// Broker unwritten items reject on restart; local unwritten items are snapshotted.
		for (const it of allTracked) {
			if (it.kind === "broker" && !it.written) {
				m.brokerOutcomes.set(it.tag, { state: "rejected", error: "restart" });
			}
		}
		r.controller.hold(r.lease);

		// Verify .held-inputs.json invariants directly on disk: never contains broker or written items.
		const raw = JSON.parse(readFileSync(r.heldPath, "utf8")) as
			| { paused: true }
			| Array<{ kind: string; id: string; input: SessionInput; paused?: boolean }>;
		const expectedLocal = allTracked.filter((it) => it.kind !== "broker" && !it.written);
		if (m.paused && expectedLocal.length === 0) {
			expect(raw).toEqual({ paused: true });
		} else {
			expect(Array.isArray(raw)).toBe(true);
			const rows = raw as Array<{ kind: string; id: string; input: SessionInput; paused?: boolean }>;
			expect(rows.length).toBe(expectedLocal.length);
			for (const row of rows) {
				expect(row.kind).toBe("local");
				expect(row.paused).toBe(m.paused);
				expect(m.writtenTags.has(inputTag(row.input))).toBe(false);
			}
		}

		// Settle the old in-flight port run if restart happened mid-run.
		if (r.port.activeRun) {
			r.port.activeRun.resolve(false);
		}
		m.active = null;

		// Boot a fresh DaemonInput worker and recover from disk
		const nextPort = new ControlledPort();
		const nextController = new DaemonInput();
		nextPort.bind(nextController);
		r.controller = nextController;
		r.port = nextPort;
		r.controller.recover(r.lease);

		m.suspended = "none";
		m.queue = expectedLocal.map((it) => ({
			...it,
			seq: m.nextSeq++,
			started: false,
			missedNextTurn: false,
		}));
		tryStartRunInModel(m);

		await flushMicrotasks();
		checkInvariants(m, r);
	}
	toString(): string {
		return "RestartWorker";
	}
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("DaemonInput contracts and stateful reference-model verification", () => {
	let dir: string;
	let leases: SessionLease[];

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-input-model-")));
		leases = [];
	});

	afterEach(() => {
		for (const lease of leases) lease.release();
		rmSync(dir, { recursive: true, force: true });
	});

	function createSystem(name = "session"): RealSystem {
		const sessionPath = join(dir, `${name}.jsonl`);
		writeFileSync(sessionPath, "");
		const lease = acquireSessionLease(sessionPath);
		leases.push(lease);
		const port = new ControlledPort();
		const controller = new DaemonInput();
		port.bind(controller);
		return {
			controller,
			port,
			lease,
			sessionPath,
			heldPath: `${sessionPath}.held-inputs.json`,
			transcript: [],
			brokerPromises: new Map(),
		};
	}

	// -----------------------------------------------------------------------
	// Lightweight BDD boundary scenarios (Given / When / Then)
	// -----------------------------------------------------------------------

	describe("Given a paused session after user-stop with no local queued rows (#191)", () => {
		it("When the worker restarts and recovers, Then paused state survives and broker steer stays queued until a prompt arrives", async () => {
			const sys = createSystem("pause-restart");
			sys.controller.suspend("user-stop");
			sys.controller.suspend("restart");
			sys.controller.hold(sys.lease);
			expect(JSON.parse(readFileSync(sys.heldPath, "utf8"))).toEqual({ paused: true });

			const nextPort = new ControlledPort();
			const next = new DaemonInput();
			nextPort.bind(next);
			next.recover(sys.lease);

			const cotalDelivered = next.admitCotal(agentMessage("m1"), "steer");
			await flushMicrotasks();
			expect(nextPort.activeRun).toBeUndefined();
			expect(next.queuedCount).toBe(1);

			const promptTicket = next.admit(userInput("resume", "prompt"));
			await flushMicrotasks();
			expect(nextPort.activeRun?.inputs.map(inputTag)).toEqual(["agent:m1"]);

			next.started(nextPort.activeRun!.inputs);
			next.delivered(nextPort.activeRun!.inputs[0]);
			nextPort.activeRun!.resolve(true);
			await cotalDelivered;
			await flushMicrotasks();

			expect(nextPort.activeRun?.inputs.map(inputTag)).toEqual(["resume"]);
			next.delivered(nextPort.activeRun!.inputs[0]);
			nextPort.activeRun!.resolve(true);
			await promptTicket.completed;
		});
	});

	describe("Given an unwritten nextTurn note attached to a run (#223)", () => {
		it("When the first run ends without writing the note, Then it retries once and rejects with input_not_delivered on a second miss", async () => {
			const sys = createSystem("next-turn-retry");
			const note = nextTurnInput("carry-me");
			const noteTicket = sys.controller.admit(note);
			const noteRejection = noteTicket.completed.then(
				() => undefined,
				(err: unknown) => err,
			);

			const p1 = sys.controller.admit(userInput("turn-1", "prompt"));
			await flushMicrotasks();
			expect(sys.port.activeRun?.inputs.map(inputTag)).toEqual(["turn-1", "carry-me"]);
			sys.controller.started(sys.port.activeRun!.inputs);
			sys.controller.delivered(sys.port.activeRun!.inputs[0]);
			// First run finishes WITHOUT delivering the nextTurn note
			sys.port.activeRun!.resolve(true);
			await p1.completed;
			await flushMicrotasks();

			// Note must remain queued for one retry
			expect(sys.controller.queuedCount).toBe(1);

			const p2 = sys.controller.admit(userInput("turn-2", "prompt"));
			await flushMicrotasks();
			expect(sys.port.activeRun?.inputs.map(inputTag)).toEqual(["turn-2", "carry-me"]);
			sys.controller.started(sys.port.activeRun!.inputs);
			sys.controller.delivered(sys.port.activeRun!.inputs[0]);
			// Second run also finishes WITHOUT delivering the nextTurn note
			sys.port.activeRun!.resolve(true);
			await p2.completed;

			const err = await noteRejection;
			expect(err).toBeInstanceOf(DaemonError);
			expect((err as DaemonError).code).toBe("input_not_delivered");
			expect(sys.controller.queuedCount).toBe(0);
		});
	});

	describe("Given agent messages near the 20-message pending limit (#210)", () => {
		it("When an earlier agent message is written, Then it stops counting against the pending cap and an unwritten broker start settles on run end", async () => {
			const sys = createSystem("pending-cap");
			const tickets: InputTicket[] = [];
			for (let i = 0; i < 20; i++) {
				tickets.push(
					sys.controller.admit({
						type: "custom",
						message: agentMessage(`id-${i}`),
						triggerTurn: true,
						behavior: "steer",
					}),
				);
			}
			await flushMicrotasks();
			await expect(sys.controller.admitCotal(agentMessage("id-20"), "steer")).rejects.toThrow(/too many pending/i);

			// Deliver the active trigger: once written, pending count drops below 20
			sys.controller.delivered(sys.port.activeRun!.inputs[0]);
			const cotalPromise = sys.controller.admitCotal(agentMessage("id-20"), "steer");
			const cotalOutcome = cotalPromise.then(
				() => "delivered",
				(err: unknown) => err,
			);
			sys.port.activeRun!.resolve(true);
			await flushMicrotasks();

			// Drain remaining 19 local triggers, then end id-20's run WITHOUT delivering it
			for (let i = 0; i < 19; i++) {
				const run = sys.port.activeRun!;
				sys.controller.delivered(run.inputs[0]);
				run.resolve(true);
				await flushMicrotasks();
			}
			const cotalRun = sys.port.activeRun!;
			expect(inputTag(cotalRun.inputs[0])).toBe("agent:id-20");
			cotalRun.resolve(true);
			const result = await cotalOutcome;
			expect(result).toBeInstanceOf(DaemonError);
			expect((result as DaemonError).code).toBe("input_not_delivered");
			for (const t of tickets) await t.completed;
		});
	});

	describe("Given a held nextTurn note and keyed heartbeat prompts (#167)", () => {
		it("When heartbeatDeferral and retractHeartbeats run, Then nextTurn never defers heartbeats and keyed retraction skips started heartbeats", async () => {
			const sys = createSystem("heartbeat-contract");
			sys.controller.admit(nextTurnInput("background-note"));
			await flushMicrotasks();

			const defer = sys.controller.heartbeatDeferral(idleActivity());
			expect(defer("heartbeat:h1", "followUp")).toBe(false);

			expect(await sys.controller.admitHeartbeat("heartbeat:h1", () => heartbeatInput("heartbeat:h1"))).toBe(true);
			expect(await sys.controller.admitHeartbeat("heartbeat:h1", () => heartbeatInput("heartbeat:h1"))).toBe(false);
			await flushMicrotasks();

			// Start h1; keyed retraction must NOT retract a started heartbeat
			sys.controller.started(sys.port.activeRun!.inputs);
			sys.controller.retractHeartbeats("heartbeat:h1");
			expect(sys.port.activeRun!.shouldContinue()).toBe(true);

			// Unkeyed retraction (worker close) discards unwritten heartbeats
			sys.controller.retractHeartbeats();
			expect(sys.port.activeRun!.shouldContinue()).toBe(false);
			sys.port.activeRun!.resolve(false);
			await flushMicrotasks();
		});
	});

	describe("Given a corrupt .held-inputs.json file on recovery", () => {
		it("When recover runs, Then the corrupt file is quarantined as .rejected and recovery returns empty without throwing", () => {
			const sys = createSystem("corrupt-held");
			writeFileSync(sys.heldPath, "{not valid json");
			const recovered = sys.controller.recover(sys.lease);
			expect(recovered).toEqual([]);
			expect(existsSync(sys.heldPath)).toBe(false);
			expect(existsSync(`${sys.heldPath}.rejected`)).toBe(true);
		});
	});

	// -----------------------------------------------------------------------
	// Lean-inspired differential stateful model test (fast-check asyncModelRun)
	// -----------------------------------------------------------------------

	const memoryCommands = [
		fc
			.constantFrom<"prompt" | "steer" | "followUp" | "nextTurn">("prompt", "steer", "followUp", "nextTurn")
			.map((b) => new AdmitLocalCmd(b)),
		fc.constantFrom<"steer" | "followUp">("steer", "followUp").map((b) => new AdmitCotalCmd(b)),
		fc.constantFrom<"a" | "b">("a", "b").map((slot) => new AdmitHeartbeatCmd(slot)),
		fc.constantFrom<"a" | "b" | undefined>("a", "b", undefined).map((slot) => new RetractHeartbeatCmd(slot)),
		fc.constant(new StartRunCmd()),
		fc
			.constantFrom<"trigger" | "firstNote" | "firstInjected">("trigger", "firstNote", "firstInjected")
			.map((t) => new DeliverItemCmd(t)),
		fc.constant(new DrainTurnEndCmd()),
		fc
			.constantFrom<"complete" | "interrupted" | "throw">("complete", "interrupted", "throw")
			.map((o) => new FinishRunCmd(o)),
		fc.constant(new UserStopCmd()),
	];

	it("preserves queue, custody, pause, retry, and heartbeat invariants across in-memory interleavings", async () => {
		const commands = fc.commands(memoryCommands, { maxCommands: 30 });
		const sharedSessionPath = join(dir, "fc-mem.jsonl");
		writeFileSync(sharedSessionPath, "");
		const sharedLease = acquireSessionLease(sharedSessionPath);
		leases.push(sharedLease);

		await fc.assert(
			fc.asyncProperty(commands, async (cmds) => {
				const port = new ControlledPort();
				const controller = new DaemonInput();
				port.bind(controller);
				const sys: RealSystem = {
					controller,
					port,
					lease: sharedLease,
					sessionPath: sharedSessionPath,
					heldPath: `${sharedSessionPath}.held-inputs.json`,
					transcript: [],
					brokerPromises: new Map(),
				};
				const model = createModel();
				await fc.asyncModelRun(() => ({ model, real: sys }), cmds);
			}),
			{ numRuns: 200, seed: 20261213 },
		);
	});

	it("preserves pause, broker-custody, and no-replay invariants across mid-run hold/recover restarts", async () => {
		const commands = fc.commands([...memoryCommands, fc.constant(new RestartWorkerCmd())], { maxCommands: 20 });
		const sharedSessionPath = join(dir, "fc-restart.jsonl");
		writeFileSync(sharedSessionPath, "");
		const sharedLease = acquireSessionLease(sharedSessionPath);
		leases.push(sharedLease);
		const sharedHeldPath = `${sharedSessionPath}.held-inputs.json`;

		await fc.assert(
			fc.asyncProperty(commands, async (cmds) => {
				rmSync(sharedHeldPath, { force: true });
				rmSync(`${sharedHeldPath}.rejected`, { force: true });
				const port = new ControlledPort();
				const controller = new DaemonInput();
				port.bind(controller);
				const sys: RealSystem = {
					controller,
					port,
					lease: sharedLease,
					sessionPath: sharedSessionPath,
					heldPath: sharedHeldPath,
					transcript: [],
					brokerPromises: new Map(),
				};
				const model = createModel();
				await fc.asyncModelRun(() => ({ model, real: sys }), cmds);
			}),
			{ numRuns: 40, seed: 20261214 },
		);
	});
});
