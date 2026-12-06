import type {
	InputTicket,
	SessionInput,
	SessionInputController,
	SessionInputPort,
} from "@earendil-works/pi-coding-agent";

import { DaemonError } from "./protocol.ts";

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
function action(input: SessionInput) {
	return { input, accepted: deferred<Disposition>(), delivered: deferred<void>(), completed: deferred<void>() };
}
type Action = ReturnType<typeof action>;

/** Queue state lives with the root worker. Pi owns preparation, transcript append and model execution. */
export class DaemonInput implements SessionInputController {
	private port!: SessionInputPort;
	private readonly actions = new Map<SessionInput, Action>();
	private queue: Action[] = [];
	private injected: Action[] = [];
	private running?: Promise<void>;
	private suspended?: "restart" | "user-stop" | "dispose";
	private epoch = 0;
	bind(port: SessionInputPort) {
		this.port = port;
	}
	admit(input: SessionInput): InputTicket {
		if (this.suspended === "dispose" || this.suspended === "restart") throw new Error("Session input is suspended");
		if (input.behavior === "prompt" && this.suspended === "user-stop") this.suspended = undefined;
		const a = action(input);
		this.actions.set(input, a);
		if (input.type === "custom" && input.behavior !== "nextTurn" && !input.triggerTurn) {
			try {
				this.port.append(input);
				a.accepted.resolve("queued");
			} catch (error) {
				this.notDelivered(input, { error });
			}
		} else {
			if (this.running || this.suspended || this.port.busy() || input.behavior !== "prompt")
				a.accepted.resolve("queued");
			this.queue.push(a);
			this.schedule();
		}
		return { accepted: a.accepted.promise, delivered: a.delivered.promise, completed: a.completed.promise };
	}
	started(inputs: readonly SessionInput[]) {
		for (const input of inputs) this.actions.get(input)?.accepted.resolve("started");
	}
	delivered(input: SessionInput) {
		const a = this.actions.get(input);
		if (!a) return;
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
		this.suspended = reason;
		this.epoch++;
		if (reason === "dispose")
			for (const a of this.actions.values()) this.notDelivered(a.input, { error: new Error("Session disposed") });
	}
	async drain(point: "turn_end" | "settled") {
		if (point === "settled") {
			this.schedule();
			return;
		}
		if (this.suspended) return;
		const i = this.queue.findIndex((a) => a.input.behavior === "steer");
		if (i < 0) return;
		const [a] = this.queue.splice(i, 1);
		this.injected.push(a);
		await this.port.inject([a.input]);
	}
	async waitForIdle() {
		while (this.running) await this.running;
	}
	private schedule() {
		if (
			this.running ||
			this.suspended ||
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
		while (!this.suspended && !this.port.busy()) {
			const i = this.queue.findIndex((a) => a.input.behavior !== "nextTurn");
			if (i < 0) return;
			const batch = this.queue.splice(i, 1).concat(this.queue.filter((a) => a.input.behavior === "nextTurn"));
			this.queue = this.queue.filter((a) => a.input.behavior !== "nextTurn");
			const epoch = this.epoch;
			try {
				const committed = await this.port.run(
					batch.map((a) => a.input),
					() => epoch === this.epoch,
				);
				if (!committed) {
					const error = new DaemonError("input_not_delivered", "Input interrupted before delivery");
					for (const a of this.injected) this.notDelivered(a.input, { error });
					if (epoch !== this.epoch) {
						for (const a of batch) if (this.actions.has(a.input)) this.notDelivered(a.input, { error });
					} else this.queue.unshift(...batch.filter((a) => this.actions.has(a.input)));
					return;
				}
				for (const a of [...batch, ...this.injected]) {
					a.completed.resolve();
					this.actions.delete(a.input);
				}
			} catch (error) {
				for (const a of [...batch, ...this.injected]) this.notDelivered(a.input, { error });
			} finally {
				this.injected = [];
			}
		}
	}
}
