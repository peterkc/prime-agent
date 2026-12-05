/** Host policy fixture for the input-controller frozen seeds. */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { PromptDisposition } from "../../src/core/agent-session.ts";
import type {
	InputTicket,
	SessionInput,
	SessionInputController,
	SessionInputPort,
} from "../../src/core/input-controller.ts";

export function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

export class TicketLeg<T> {
	readonly deferred = deferred<T>();
	settled = false;
	settle(value: T, error?: unknown): boolean {
		if (this.settled) return false;
		this.settled = true;
		if (error !== undefined) this.deferred.reject(error);
		else this.deferred.resolve(value);
		return true;
	}
}

export type Lifecycle =
	| "queued"
	| "selected"
	| "preparing"
	| "committing"
	| "running"
	| "completed"
	| "failed"
	| "cancelled";
export const transitions: Record<Lifecycle, readonly Lifecycle[]> = {
	queued: ["selected", "failed", "cancelled"],
	selected: ["queued", "preparing", "running", "failed", "cancelled"],
	preparing: ["queued", "committing", "failed", "cancelled"],
	committing: ["queued", "running", "failed", "cancelled"],
	running: ["completed", "failed", "cancelled"],
	completed: [],
	failed: [],
	cancelled: [],
};

export interface HostAction {
	readonly input: SessionInput;
	readonly key?: string;
	readonly machine?: string;
	readonly priority: "normal" | "background";
	readonly command?: () => Promise<void>;
	state: Lifecycle;
	primary?: AgentMessage;
	readonly accepted: TicketLeg<PromptDisposition>;
	readonly delivered: TicketLeg<void>;
	readonly completed: TicketLeg<void>;
	readonly ticket: InputTicket;
}

export function transition(
	action: HostAction,
	next: Lifecycle,
	proof?: { settled: boolean; transcript: readonly AgentMessage[] },
): void {
	if (!transitions[action.state].includes(next)) throw new Error(`Illegal ${action.state} -> ${next}`);
	if (action.state === "committing" && next === "queued") {
		if (!proof?.settled) throw new Error("rollback requires settled dispatch and transcript proof");
		if (action.primary && proof.transcript.includes(action.primary)) throw new Error("primary is durable");
	}
	action.state = next;
}

export function user(text: string, behavior: "prompt" | "steer" | "followUp" = "followUp"): SessionInput {
	return { type: "user", text, behavior };
}

export function inputText(input: SessionInput): string {
	return input.type === "user" ? input.text : typeof input.message.content === "string" ? input.message.content : "";
}

export class TestInputController implements SessionInputController {
	port?: SessionInputPort;
	readonly actions: HostAction[] = [];
	readonly admissions: SessionInput[] = [];
	readonly drains: string[] = [];
	readonly commands = new Map<string, () => Promise<void>>();
	readonly byInput = new Map<SessionInput, HostAction>();
	followAll = false;
	steerAll = false;
	pauseCount = 0;
	suspension: "user-stop" | "restart" | undefined;
	goal: "active" | "paused" | "cleared" = "active";
	pumping?: Promise<void>;
	private injected: HostAction[] = [];

	bind(port: SessionInputPort): void {
		this.port = port;
	}
	admit(input: SessionInput): InputTicket {
		return this.enqueue(input).ticket;
	}

	enqueue(
		input: SessionInput,
		options: {
			key?: string;
			machine?: string;
			priority?: "normal" | "background";
			literal?: boolean;
			envelope?: string;
			restoring?: boolean;
		} = {},
	): HostAction {
		const accepted = new TicketLeg<PromptDisposition>();
		const delivered = new TicketLeg<void>();
		const completed = new TicketLeg<void>();
		// Public prompt calls observe completion only for a started input; the host retains every leg.
		void delivered.deferred.promise.catch(() => {});
		void completed.deferred.promise.catch(() => {});
		const ticket = {
			accepted: accepted.deferred.promise,
			delivered: delivered.deferred.promise,
			completed: completed.deferred.promise,
		};
		const command =
			options.literal || (options.envelope !== undefined && options.envelope !== inputText(input))
				? undefined
				: this.commands.get(inputText(input));
		const action: HostAction = {
			input,
			...options,
			priority: options.priority ?? "normal",
			command,
			state: "queued",
			accepted,
			delivered,
			completed,
			ticket,
		};
		this.admissions.push(input);
		if (
			this.suspension === "restart" &&
			input.type === "custom" &&
			input.behavior !== "nextTurn" &&
			input.triggerTurn &&
			!options.restoring
		) {
			const error = new Error("queued session input is suspended");
			accepted.settle("handled", error);
			delivered.settle(undefined, error);
			completed.settle(undefined, error);
			return action;
		}
		const duplicate =
			options.key && input.behavior !== "steer" && this.pending().find((candidate) => candidate.key === options.key);
		if (duplicate) {
			const error = new Error("equivalent follow-up is already pending");
			accepted.settle("handled", error);
			delivered.settle(undefined, error);
			completed.settle(undefined, error);
			return action;
		}
		if (input.type === "user" && input.behavior === "prompt" && this.suspension === "user-stop") {
			this.suspension = undefined;
			this.goal = "cleared";
		}
		this.actions.push(action);
		this.byInput.set(input, action);
		if (input.type === "custom" && input.behavior !== "nextTurn" && input.triggerTurn !== true) {
			transition(action, "selected");
			transition(action, "running");
			try {
				this.requiredPort().append(input);
				action.accepted.settle("queued");
			} catch (error) {
				transition(action, "failed");
				action.accepted.settle("handled", error);
				action.delivered.settle(undefined, error);
				action.completed.settle(undefined, error);
			}
			return action;
		}
		// Run direct commands even while paused or pumping. Explicit steer/followUp stays queued for S1 ordering.
		if (command && input.behavior === "prompt" && !this.suspension && (this.pauseCount || this.pumping)) {
			void this.runCommand(action, command);
			return action;
		}
		const started =
			!this.port?.busy() && !this.pumping && !this.pauseCount && !this.suspension && input.behavior === "prompt";
		if (!started) accepted.settle("queued");
		this.schedule();
		return action;
	}

	pending(): HostAction[] {
		return this.actions.filter((action) => ["queued", "selected", "preparing"].includes(action.state));
	}
	pause(): { release: () => void } {
		this.pauseCount++;
		let released = false;
		return {
			release: () => {
				if (!released) {
					released = true;
					this.pauseCount--;
					this.schedule();
				}
			},
		};
	}
	removeKey(key: string): boolean {
		const found = this.pending().filter((action) => action.key === key);
		for (const action of found) this.cancel(action);
		return found.length > 0;
	}
	clearMachine(matches: (text: string) => boolean): string[] {
		const found = this.pending().filter((action) => action.machine && matches(inputText(action.input)));
		for (const action of found) this.cancel(action);
		return found.map((action) => inputText(action.input));
	}
	private cancel(action: HostAction): void {
		transition(action, "cancelled");
		const error = new Error("cleared before delivery");
		action.accepted.settle("handled", error);
		action.delivered.settle(undefined, error);
		action.completed.settle(undefined, error);
	}
	snapshot(): Array<{ input: SessionInput; key?: string; machine?: string; priority: "normal" | "background" }> {
		return this.pending().map(({ input, key, machine, priority }) => ({ input, key, machine, priority }));
	}
	restore(rows: ReturnType<TestInputController["snapshot"]>): void {
		for (const row of rows) this.enqueue(row.input, row);
	}
	suspend(reason: "user-stop" | "restart" | "abort" | "dispose"): void {
		if (reason === "dispose") {
			this.suspension = "restart";
			for (const action of this.pending()) this.cancel(action);
			return;
		}
		if (reason !== "abort") this.suspension = reason;
		if (reason === "user-stop") this.goal = "paused";
	}
	resume(): void {
		this.suspension = undefined;
		this.schedule();
	}
	started(inputs: readonly SessionInput[]): void {
		for (const input of inputs) {
			const action = this.byInput.get(input);
			if (action) {
				transition(action, "committing");
				transition(action, "running");
				action.accepted.settle("started");
			}
		}
	}
	notDelivered(input: SessionInput, result: { handled: true } | { error: unknown }): void {
		const action = this.byInput.get(input);
		if (!action || action.state === "cancelled") return;
		const error = "error" in result ? result.error : undefined;
		transition(action, error ? "failed" : "cancelled");
		action.accepted.settle("handled", error);
		action.delivered.settle(undefined, error ?? new Error("input handled before delivery"));
		action.completed.settle(undefined, error);
	}
	delivered(input: SessionInput, message: AgentMessage): void {
		const action = this.byInput.get(input);
		if (action) {
			action.primary = message;
			action.delivered.settle(undefined);
			if (input.type === "custom" && input.behavior !== "nextTurn" && input.triggerTurn !== true) {
				transition(action, "completed");
				action.completed.settle(undefined);
			}
		}
	}
	async drain(point: "turn_end" | "settled"): Promise<void> {
		this.drains.push(point);
		if (point === "settled") this.schedule();
		if (point !== "turn_end" || this.suspension || this.pauseCount) return;
		const steering = this.pending().filter(
			(action) => action.state === "queued" && action.input.behavior === "steer",
		);
		const batch = this.steerAll ? steering : steering.slice(0, 1);
		for (const action of batch) {
			transition(action, "selected");
			transition(action, "running");
		}
		this.injected.push(...batch);
		if (batch.length) await this.requiredPort().inject(batch.map((action) => action.input));
	}
	async waitForIdle(): Promise<void> {
		await this.pumping;
	}
	private requiredPort(): SessionInputPort {
		if (!this.port) throw new Error("input-controller hook was bypassed: no bound port");
		return this.port;
	}
	private schedule(): void {
		if (this.pumping || this.suspension || this.pauseCount || !this.port || this.port.busy()) return;
		if (!this.pending().some((action) => action.state === "queued" && action.input.behavior !== "nextTurn")) return;
		this.pumping = this.pump();
		void this.finishPump();
	}
	private async finishPump(): Promise<void> {
		try {
			await this.pumping;
		} finally {
			this.pumping = undefined;
		}
	}
	private select(): HostAction[] {
		const pending = this.pending().filter((action) => action.state === "queued");
		const queued = pending.filter((action) => action.input.behavior !== "nextTurn");
		const boundary = queued.findIndex((action) => action.command !== undefined);
		const head = boundary < 0 ? queued : boundary === 0 ? queued.slice(0, 1) : queued.slice(0, boundary);
		const ordered = head.sort((a, b) => Number(a.priority === "background") - Number(b.priority === "background"));
		const batch = this.followAll && !ordered[0]?.command ? ordered : ordered.slice(0, 1);
		if (!batch.length || batch[0].command) return batch;
		return [...batch, ...pending.filter((action) => action.input.behavior === "nextTurn")];
	}
	private async runCommand(action: HostAction, command: () => Promise<void>): Promise<void> {
		transition(action, "selected");
		transition(action, "preparing");
		try {
			this.started([action.input]);
			this.requiredPort().append({
				type: "custom",
				message: {
					customType: "session_slash_command",
					content: inputText(action.input),
					display: false,
					details: { command: inputText(action.input) },
				},
			});
			action.delivered.settle(undefined);
			await command();
			transition(action, "completed");
			action.completed.settle(undefined);
		} catch (error) {
			transition(action, "failed");
			action.accepted.settle("handled", error);
			action.delivered.settle(undefined, error);
			action.completed.settle(undefined, error);
		}
	}
	private async pump(): Promise<void> {
		while (!this.suspension && !this.pauseCount && !this.requiredPort().busy()) {
			const batch = this.select();
			if (!batch.length) return;
			if (batch[0].command) {
				await this.runCommand(batch[0], batch[0].command);
				continue;
			}
			for (const action of batch) {
				transition(action, "selected");
				transition(action, "preparing");
			}
			try {
				const committed = await this.requiredPort().run(
					batch.map((action) => action.input),
					() => batch.every((action) => action.state === "preparing") && !this.suspension,
				);
				if (!committed) {
					for (const action of batch) if (action.state === "preparing") transition(action, "queued");
					continue;
				}
				for (const action of [...batch, ...this.injected]) {
					if (action.state === "running") transition(action, "completed");
					action.completed.settle(undefined);
				}
			} catch (error) {
				for (const action of [...batch, ...this.injected]) {
					if (action.state !== "cancelled" && action.state !== "failed") transition(action, "failed");
					action.accepted.settle("handled", error);
					action.delivered.settle(undefined, error);
					action.completed.settle(undefined, error);
				}
			} finally {
				this.injected = [];
			}
		}
	}
}
