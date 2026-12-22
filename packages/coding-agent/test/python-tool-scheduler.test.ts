import { describe, expect, it } from "vitest";
import { createDeferred } from "../src/core/kernel/shared.js";
import { PYTHON_TOOL_CONCURRENCY_LIMIT, PythonToolScheduler } from "../src/core/tools/python-tool-scheduler.js";

describe("PythonToolScheduler", () => {
	it("bounds concurrent parallel calls to width 4 and completes all gathered calls (#392)", async () => {
		const scheduler = new PythonToolScheduler();
		const controller = new AbortController();
		const gates = Array.from({ length: PYTHON_TOOL_CONCURRENCY_LIMIT + 5 }, () => createDeferred<void>());
		const firstWave = createDeferred<void>();
		const started: number[] = [];
		let active = 0;
		let peak = 0;

		const tasks = gates.map((gate, index) =>
			(async () => {
				const release = await scheduler.acquire(false, controller.signal);
				try {
					started.push(index);
					active += 1;
					peak = Math.max(peak, active);
					if (started.length === PYTHON_TOOL_CONCURRENCY_LIMIT) firstWave.resolve();
					await gate.promise;
				} finally {
					active -= 1;
					release();
				}
			})(),
		);

		await firstWave.promise;
		expect(active).toBe(PYTHON_TOOL_CONCURRENCY_LIMIT);
		expect(started).toEqual([0, 1, 2, 3]);

		for (const gate of gates) gate.resolve();
		await Promise.all(tasks);
		expect(peak).toBe(PYTHON_TOOL_CONCURRENCY_LIMIT);
		expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
		expect(active).toBe(0);
	});

	it("orders barriers after all earlier calls and before all later calls (#392)", async () => {
		const scheduler = new PythonToolScheduler();
		const controller = new AbortController();
		const events: string[] = [];
		const r1Gate = createDeferred<void>();
		const r2Gate = createDeferred<void>();
		const wGate = createDeferred<void>();
		const r3Gate = createDeferred<void>();
		const r4Gate = createDeferred<void>();
		const beforeOverlap = createDeferred<void>();
		const wStarted = createDeferred<void>();
		const afterOverlap = createDeferred<void>();
		let active = 0;

		const run = async (name: string, barrier: boolean, gate: ReturnType<typeof createDeferred<void>>) => {
			const release = await scheduler.acquire(barrier, controller.signal);
			try {
				events.push(`start:${name}`);
				active += 1;
				if ((name === "r1" || name === "r2") && active === 2) beforeOverlap.resolve();
				if (name === "w") wStarted.resolve();
				if ((name === "r3" || name === "r4") && active === 2) afterOverlap.resolve();
				await gate.promise;
				events.push(`end:${name}`);
			} finally {
				active -= 1;
				release();
			}
		};

		const tasks = [
			run("r1", false, r1Gate),
			run("r2", false, r2Gate),
			run("w", true, wGate),
			run("r3", false, r3Gate),
			run("r4", false, r4Gate),
		];

		await beforeOverlap.promise;
		expect(events).toEqual(["start:r1", "start:r2"]);

		r1Gate.resolve();
		await tasks[0];
		expect(events).toEqual(["start:r1", "start:r2", "end:r1"]);

		r2Gate.resolve();
		await wStarted.promise;
		expect(events).toEqual(["start:r1", "start:r2", "end:r1", "end:r2", "start:w"]);

		wGate.resolve();
		await afterOverlap.promise;
		r3Gate.resolve();
		r4Gate.resolve();
		await Promise.all(tasks);

		const wStart = events.indexOf("start:w");
		const wEnd = events.indexOf("end:w");
		expect(events.indexOf("end:r1")).toBeLessThan(wStart);
		expect(events.indexOf("end:r2")).toBeLessThan(wStart);
		expect(wEnd).toBeLessThan(events.indexOf("start:r3"));
		expect(wEnd).toBeLessThan(events.indexOf("start:r4"));
	});

	it.each([false, true])("acquires and releases a single call (barrier=%s) (#392)", async (barrier) => {
		const scheduler = new PythonToolScheduler();
		const controller = new AbortController();
		const release = await scheduler.acquire(barrier, controller.signal);
		// Calling release twice must be idempotent and never inflate available slots.
		release();
		release();

		const releases = await Promise.all(
			Array.from({ length: PYTHON_TOOL_CONCURRENCY_LIMIT }, () => scheduler.acquire(false, controller.signal)),
		);
		const extraController = new AbortController();
		const fifth = scheduler.acquire(false, extraController.signal);
		extraController.abort();
		await expect(fifth).rejects.toThrow("Tool call aborted");
		for (const done of releases) done();
	});

	it.each(["slot-wait", "barrier-waiting-on-parallel", "parallel-waiting-on-barrier", "pre-aborted"] as const)(
		"cancels waiting calls cleanly without leaking slots: %s (#392)",
		async (scenario) => {
			const scheduler = new PythonToolScheduler();
			const controller = new AbortController();

			if (scenario === "pre-aborted") {
				controller.abort();
				await expect(scheduler.acquire(false, controller.signal)).rejects.toThrow("Tool call aborted");
				const fresh = new AbortController();
				const release = await scheduler.acquire(true, fresh.signal);
				release();
				return;
			}

			const held: Array<() => void> = [];
			const waiting: Array<Promise<() => void>> = [];
			if (scenario === "slot-wait") {
				for (let i = 0; i < PYTHON_TOOL_CONCURRENCY_LIMIT; i += 1) {
					held.push(await scheduler.acquire(false, controller.signal));
				}
				waiting.push(scheduler.acquire(false, controller.signal), scheduler.acquire(false, controller.signal));
			} else if (scenario === "barrier-waiting-on-parallel") {
				held.push(await scheduler.acquire(false, controller.signal));
				waiting.push(scheduler.acquire(true, controller.signal), scheduler.acquire(false, controller.signal));
			} else {
				held.push(await scheduler.acquire(true, controller.signal));
				waiting.push(scheduler.acquire(false, controller.signal), scheduler.acquire(true, controller.signal));
			}

			controller.abort();
			const outcomes = await Promise.allSettled(waiting);
			expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(true);
			for (const release of held) release();

			// All slots must be available again after cancellation and release.
			const fresh = new AbortController();
			const reacquired = await Promise.all(
				Array.from({ length: PYTHON_TOOL_CONCURRENCY_LIMIT }, () => scheduler.acquire(false, fresh.signal)),
			);
			for (const release of reacquired) release();
			const barrierRelease = await scheduler.acquire(true, fresh.signal);
			barrierRelease();
		},
	);

	it("pumps a live parallel waiter when only an earlier queued barrier aborts (#392)", async () => {
		const scheduler = new PythonToolScheduler();
		const first = new AbortController();
		const barrierController = new AbortController();
		const trailing = new AbortController();

		const releaseFirst = await scheduler.acquire(false, first.signal);
		const waitingBarrier = scheduler.acquire(true, barrierController.signal);
		const waitingParallel = scheduler.acquire(false, trailing.signal);

		barrierController.abort();
		await expect(waitingBarrier).rejects.toThrow("Tool call aborted");
		const releaseTrailing = await waitingParallel;
		releaseFirst();
		releaseTrailing();
	});

	it("rejects non-positive or non-integer concurrency limits (#392)", () => {
		for (const invalid of [0, -1, 1.5, Number.NaN]) {
			expect(() => new PythonToolScheduler(invalid)).toThrow(/positive integer/);
		}
	});
});
