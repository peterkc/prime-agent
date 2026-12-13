import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInput, SessionInputPort } from "@earendil-works/pi-coding-agent";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DaemonInput, HeartbeatActivity } from "../../src/daemon/input.ts";
import type { SessionLease } from "../../src/daemon/lease.ts";
import { AGENT_MESSAGE_CUSTOM_TYPE } from "../../src/daemon/messages.ts";
import { createController, createControllerFixture } from "./controller-fixture.ts";

// ---------------------------------------------------------------------------
// Controllable port built on the shared controller fixture (concrete promises)
// ---------------------------------------------------------------------------

interface ActiveRun {
	readonly inputs: readonly SessionInput[];
	readonly shouldContinue: () => boolean;
	readonly injected: SessionInput[];
	readonly resolve: (chargeMiss: boolean) => void;
	readonly reject: (error: Error) => void;
}

interface ControlledPortHandle {
	readonly portOverrides: Partial<SessionInputPort>;
	readonly getActiveRun: () => ActiveRun | undefined;
	readonly waitForRun: () => Promise<ActiveRun>;
}

function createControlledPort(deliveredTags: ReadonlySet<string>, replayedTags: string[]): ControlledPortHandle {
	let activeRun: ActiveRun | undefined;
	let nextRun = Promise.withResolvers<ActiveRun>();

	const checkReplay = (inputs: readonly SessionInput[]) => {
		for (const input of inputs) {
			const tag = inputTag(input);
			if (deliveredTags.has(tag)) replayedTags.push(tag);
		}
	};

	const portOverrides: Partial<SessionInputPort> = {
		busy: () => activeRun !== undefined,
		append: (input) => {
			checkReplay([input]);
		},
		inject: async (inputs) => {
			checkReplay(inputs);
			if (!activeRun) throw new Error("Injected with no active run");
			activeRun.injected.push(...inputs);
		},
		run: (inputs, shouldContinue) => {
			checkReplay(inputs);
			if (activeRun) throw new Error("Overlapping port.run invocations");
			const { promise, resolve, reject } = Promise.withResolvers<boolean>();
			const run: ActiveRun = {
				inputs,
				shouldContinue,
				injected: [],
				resolve: (chargeMiss) => {
					if (activeRun === run) {
						activeRun = undefined;
						nextRun = Promise.withResolvers<ActiveRun>();
					}
					resolve(chargeMiss);
				},
				reject: (error) => {
					if (activeRun === run) {
						activeRun = undefined;
						nextRun = Promise.withResolvers<ActiveRun>();
					}
					reject(error);
				},
			};
			activeRun = run;
			nextRun.resolve(run);
			return promise;
		},
	};

	return {
		portOverrides,
		getActiveRun: () => activeRun,
		waitForRun: () => nextRun.promise,
	};
}

async function waitForPortOrIdle(r: RealSystem): Promise<void> {
	await Promise.race([r.port.waitForRun(), r.controller.waitForIdle()]);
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

function heartbeatInput(key: `heartbeat:${string}`, seq: number): Extract<SessionInput, { type: "custom" }> {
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
// Pure reference model (checked differentially against DaemonInput)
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
	port: ControlledPortHandle;
	lease: SessionLease;
	heldPath: string;
	deliveredTags: Set<string>;
	replayedTags: string[];
	brokerOutcomes: Map<string, TrackedOutcome>;
	brokerSettled: Map<string, Promise<void>>;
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
	const activeRun = r.port.getActiveRun();

	// 1. Exact queue length equivalence with reference model
	expect(r.controller.queuedCount).toBe(m.queue.length);

	// 2. Active run presence, batch order, and shouldContinue() match reference model
	expect(activeRun !== undefined).toBe(m.active !== null);
	if (m.active && activeRun) {
		const expectedBatch = [m.active.trigger, ...m.active.notes].map((it) => it.tag);
		expect(activeRun.inputs.map(inputTag)).toEqual(expectedBatch);
		const expectedContinue =
			m.active.epoch === m.epoch &&
			[m.active.trigger, ...m.active.notes].every((it) => it.kind !== "heartbeat" || it.heartbeatKey !== undefined);
		expect(activeRun.shouldContinue()).toBe(expectedContinue);
	}

	// 3. No-replay invariant observed at the SessionInputPort boundary
	expect(r.replayedTags).toEqual([]);

	// 4. Broker custody invariant: admitCotal resolves iff written; never resolves unwritten
	for (const [tag, outcome] of r.brokerOutcomes.entries()) {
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
		const wasActive = m.active !== null;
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
		if (!wasActive) await waitForPortOrIdle(r);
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
		const wasActive = m.active !== null;
		const seq = m.nextSeq++;
		const id = `cotal-${seq}`;
		const tag = `agent:${id}`;
		const msg = agentMessage(id);
		const pendingBroker = trackedItems(m).filter((it) => it.kind === "broker" && !it.written).length;

		if (pendingBroker >= 20) {
			await expect(r.controller.admitCotal(msg, this.behavior)).rejects.toThrow(/too many pending/i);
			checkInvariants(m, r);
			return;
		}

		r.brokerOutcomes.set(tag, { state: "pending" });
		m.brokerOutcomes.set(tag, { state: "pending" });

		const settled = r.controller.admitCotal(msg, this.behavior).then(
			() => {
				r.brokerOutcomes.set(tag, { state: "resolved" });
			},
			(error) => {
				r.brokerOutcomes.set(tag, { state: "rejected", error });
			},
		);
		r.brokerSettled.set(tag, settled);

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

		if (!wasActive) await waitForPortOrIdle(r);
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
		const wasActive = m.active !== null;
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
			if (!wasActive) await waitForPortOrIdle(r);
		}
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
				m.active.trigger.heartbeatKey = undefined;
			}
			m.active.notes = m.active.notes.filter((it) => !matches(it, false));
		}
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
		const run = r.port.getActiveRun()!;
		r.controller.started(run.inputs);
		active.trigger.started = true;
		for (const note of active.notes) note.started = true;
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
		const run = r.port.getActiveRun()!;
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

		r.deliveredTags.add(modelItem.tag);
		r.controller.delivered(realInput);
		modelItem.written = true;
		m.writtenTags.add(modelItem.tag);
		if (modelItem.kind === "broker") {
			m.brokerOutcomes.set(modelItem.tag, { state: "resolved" });
			await r.brokerSettled.get(modelItem.tag)!;
		}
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
		if (!m.active) return false;
		// Per SessionInputPort.run contract, pi never returns false after calling started() or delivered() on the trigger.
		if (this.outcome === "interrupted") {
			return !m.active.trigger.started && !m.active.trigger.written;
		}
		return true;
	}
	async run(m: RefModel, r: RealSystem): Promise<void> {
		const active = m.active!;
		const run = r.port.getActiveRun()!;
		m.active = null;
		const newlyRejectedBroker: string[] = [];
		const rejectBroker = (item: ModelItem, reason: string) => {
			if (item.kind === "broker" && !item.written) {
				m.brokerOutcomes.set(item.tag, { state: "rejected", error: reason });
				newlyRejectedBroker.push(item.tag);
			}
		};

		let chargeMiss = false;
		if (this.outcome === "complete") {
			chargeMiss = true;
			run.resolve(true);
			if (m.suspended !== "restart") rejectBroker(active.trigger, "unwritten");
		} else if (this.outcome === "interrupted") {
			chargeMiss = false;
			run.resolve(false);
			if (m.suspended !== "restart") {
				for (const inj of active.injected) rejectBroker(inj, "interrupted");
				if (active.epoch !== m.epoch) {
					rejectBroker(active.trigger, "epoch");
				} else if (active.trigger.kind !== "heartbeat" || active.trigger.heartbeatKey !== undefined) {
					m.queue.unshift(active.trigger);
				}
			}
		} else {
			chargeMiss = active.trigger.written;
			run.reject(new Error("simulated run failure"));
			for (const it of [active.trigger, ...active.injected]) rejectBroker(it, "throw");
		}

		// Finally: unwritten nextTurn notes (bounded 1 retry when chargeMiss && same epoch)
		const requeuedNotes: ModelItem[] = [];
		for (const note of active.notes) {
			if (note.written) continue;
			if (m.suspended !== "none") continue;
			if (chargeMiss && active.epoch === m.epoch) {
				if (note.missedNextTurn) continue;
				note.missedNextTurn = true;
			}
			note.started = false;
			requeuedNotes.push(note);
		}
		m.queue.unshift(...requeuedNotes);
		tryStartRunInModel(m);

		await waitForPortOrIdle(r);
		await Promise.all(newlyRejectedBroker.map((tag) => r.brokerSettled.get(tag)!));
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
		const oldController = r.controller;
		const oldRun = r.port.getActiveRun();

		oldController.suspend("restart");
		m.suspended = "restart";
		m.epoch++;

		const allTracked = trackedItems(m)
			.filter((it) => it.kind !== "heartbeat" || it.heartbeatKey !== undefined)
			.sort((a, b) => a.seq - b.seq);

		const newlyRejectedBroker: string[] = [];
		for (const it of allTracked) {
			if (it.kind === "broker" && !it.written) {
				m.brokerOutcomes.set(it.tag, { state: "rejected", error: "restart" });
				newlyRejectedBroker.push(it.tag);
			}
		}
		oldController.hold(r.lease);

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
		if (oldRun) {
			oldRun.resolve(false);
			await oldController.waitForIdle();
		}
		m.active = null;
		await Promise.all(newlyRejectedBroker.map((tag) => r.brokerSettled.get(tag)!));

		// Boot a fresh DaemonInput worker via the shared fixture helper and recover from disk.
		const nextPort = createControlledPort(r.deliveredTags, r.replayedTags);
		const nextController = createController(nextPort.portOverrides);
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

		await waitForPortOrIdle(r);
		checkInvariants(m, r);
	}
	toString(): string {
		return "RestartWorker";
	}
}

// ---------------------------------------------------------------------------
// Stateful reference-model test suite (fast-check asyncModelRun)
// ---------------------------------------------------------------------------

describe("DaemonInput stateful reference-model verification", () => {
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

	const memoryCommands = [
		fc.constantFrom<"prompt" | "steer" | "followUp">("prompt", "steer", "followUp").map((b) => new AdmitLocalCmd(b)),
		fc.constant(new AdmitLocalCmd("nextTurn")),
		fc.constantFrom<"steer" | "followUp">("steer", "followUp").map((b) => new AdmitCotalCmd(b)),
		fc.constantFrom<"a" | "b">("a", "b").map((slot) => new AdmitHeartbeatCmd(slot)),
		fc.constantFrom<"a" | "b" | undefined>("a", "b", undefined).map((slot) => new RetractHeartbeatCmd(slot)),
		fc.constant(new StartRunCmd()),
		fc.constant(new DeliverItemCmd("trigger")),
		fc.constant(new DeliverItemCmd("firstNote")),
		fc.constant(new DeliverItemCmd("firstInjected")),
		fc.constant(new DrainTurnEndCmd()),
		fc
			.constantFrom<"complete" | "interrupted" | "throw">("complete", "interrupted", "throw")
			.map((o) => new FinishRunCmd(o)),
		fc.constant(new UserStopCmd()),
	];

	function initSystem(lease: SessionLease): RealSystem {
		const deliveredTags = new Set<string>();
		const replayedTags: string[] = [];
		const port = createControlledPort(deliveredTags, replayedTags);
		const controller = createController(port.portOverrides);
		return {
			controller,
			port,
			lease,
			heldPath: `${lease.sessionPath}.held-inputs.json`,
			deliveredTags,
			replayedTags,
			brokerOutcomes: new Map(),
			brokerSettled: new Map(),
		};
	}

	it("preserves queue, custody, pause, retry, and heartbeat invariants across in-memory interleavings", async () => {
		const commands = fc.commands(memoryCommands, { maxCommands: 30, size: "max" });
		const sessionPath = join(dir, "fc-mem.jsonl");
		writeFileSync(sessionPath, "");
		const fixture = createControllerFixture(sessionPath);
		leases.push(fixture.lease);

		await fc.assert(
			fc.asyncProperty(commands, async (cmds) => {
				const sys = initSystem(fixture.lease);
				const model = createModel();
				await fc.asyncModelRun(() => ({ model, real: sys }), cmds);
			}),
			{ numRuns: 200, seed: 20261213 },
		);
	});

	it("preserves pause, broker-custody, and no-replay invariants across mid-run hold/recover restarts", async () => {
		const commands = fc.commands(
			[...memoryCommands, fc.constant(new RestartWorkerCmd()), fc.constant(new RestartWorkerCmd())],
			{ maxCommands: 20, size: "max" },
		);
		const sessionPath = join(dir, "fc-restart.jsonl");
		writeFileSync(sessionPath, "");
		const fixture = createControllerFixture(sessionPath);
		leases.push(fixture.lease);
		const heldPath = `${sessionPath}.held-inputs.json`;

		await fc.assert(
			fc.asyncProperty(commands, async (cmds) => {
				rmSync(heldPath, { force: true });
				rmSync(`${heldPath}.rejected`, { force: true });
				const sys = initSystem(fixture.lease);
				const model = createModel();
				await fc.asyncModelRun(() => ({ model, real: sys }), cmds);
			}),
			{ numRuns: 25, seed: 20261214 },
		);
	});
});
