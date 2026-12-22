export const PYTHON_TOOL_CONCURRENCY_LIMIT = 4;

interface SchedulerWaiter {
	readonly barrier: boolean;
	readonly signal: AbortSignal;
	grant(): void;
	abort(): void;
}

/**
 * Per-cell bounded concurrency and barrier scheduler for Python tool calls (`rlm.tools` and `monty`).
 *
 * Only non-barrier (`executionMode: "parallel"`) calls overlap, up to `maxConcurrent` at once.
 * Any barrier call waits for all earlier calls in the cell to complete and holds all later calls
 * until it finishes.
 */
export class PythonToolScheduler {
	private active = 0;
	private barrierActive = false;
	private readonly queue: SchedulerWaiter[] = [];

	constructor(private readonly maxConcurrent = PYTHON_TOOL_CONCURRENCY_LIMIT) {
		if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
			throw new Error(`maxConcurrent must be a positive integer, got ${maxConcurrent}`);
		}
	}

	async acquire(barrier: boolean, signal: AbortSignal): Promise<() => void> {
		if (signal.aborted) {
			throw new Error("Tool call aborted");
		}
		if (this.queue.length === 0 && !this.barrierActive) {
			if (!barrier && this.active < this.maxConcurrent) {
				this.active += 1;
				return this.createRelease(false);
			}
			if (barrier && this.active === 0) {
				this.barrierActive = true;
				this.active = 1;
				return this.createRelease(true);
			}
		}

		return new Promise<() => void>((resolve, reject) => {
			let settled = false;
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				const index = this.queue.indexOf(waiter);
				if (index !== -1) this.queue.splice(index, 1);
				signal.removeEventListener("abort", onAbort);
				reject(new Error("Tool call aborted"));
				this.pump();
			};
			const waiter: SchedulerWaiter = {
				barrier,
				signal,
				grant: () => {
					if (settled) return;
					settled = true;
					signal.removeEventListener("abort", onAbort);
					resolve(this.createRelease(barrier));
				},
				abort: () => {
					if (settled) return;
					settled = true;
					signal.removeEventListener("abort", onAbort);
					reject(new Error("Tool call aborted"));
				},
			};
			this.queue.push(waiter);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	private createRelease(barrier: boolean): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (barrier) {
				this.barrierActive = false;
			}
			this.active -= 1;
			this.pump();
		};
	}

	private pump(): void {
		while (this.queue.length > 0 && !this.barrierActive) {
			const next = this.queue[0]!;
			if (next.signal.aborted) {
				this.queue.shift();
				next.abort();
				continue;
			}
			if (next.barrier) {
				if (this.active > 0) return;
				this.queue.shift();
				this.barrierActive = true;
				this.active = 1;
				next.grant();
				return;
			}
			if (this.active >= this.maxConcurrent) return;
			this.queue.shift();
			this.active += 1;
			next.grant();
		}
	}
}
