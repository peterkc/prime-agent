import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BASH_ACTIVITY_DISPLAY_MIME, type HostRequestHandlers, ReplKernelManager } from "../src/core/kernel/index.js";
import {
	createDeferred,
	KERNEL_SHUTDOWN_TIMEOUT_MS,
	SNAPSHOT_EXECUTION_TIMEOUT_MS,
} from "../src/core/kernel/shared.js";

type ShutdownInternals = {
	state: "running";
	idleShutdownSupported: boolean;
	resetIdleShutdownTimer: () => void;
	failProtocolFrame: (child: ShutdownInternals["child"], diagnostic: string) => void;
	writeLine: (request: Record<string, unknown>) => Promise<void>;
	handleEvent: (event: Record<string, unknown>) => void;
	wireChild: (child: ShutdownInternals["child"]) => void;
	pendingDoneWaiters: Map<string, () => void>;
	inFlightHostRequests: Set<Promise<void>>;
	kernelStderr: string;
	child: EventEmitter & {
		exitCode: number | null;
		signalCode: NodeJS.Signals | null;
		kill: (signal?: NodeJS.Signals | number) => boolean;
		pid?: number;
		stdin: {
			destroyed: boolean;
			destroy: () => void;
			on: (event: string, listener: (...args: unknown[]) => void) => void;
		};
		stdout?: { destroy: () => void; on: (event: string, listener: (...args: unknown[]) => void) => void };
		stderr?: {
			destroy: () => void;
			on: (event: string, listener: (...args: unknown[]) => void) => void;
			once: (event: string, listener: (...args: unknown[]) => void) => void;
		};
	};
};

function configuredManager(
	onSend: (request: Record<string, unknown>, internals: ShutdownInternals) => void | Promise<void>,
	hostHandlers?: HostRequestHandlers,
	withSnapshot = false,
	kernelIdleShutdownMinutes?: number | "off",
): {
	manager: ReplKernelManager;
	internals: ShutdownInternals;
} {
	const manager = new ReplKernelManager({
		cwd: process.cwd(),
		hostHandlers,
		kernelIdleShutdownMinutes,
		snapshot: withSnapshot ? { path: "/tmp/shutdown-test.dill", manifestPath: "/tmp/shutdown-test.json" } : undefined,
	});
	const internals = manager as unknown as ShutdownInternals;
	const child = Object.assign(new EventEmitter(), {
		exitCode: null,
		signalCode: null,
		kill: vi.fn(() => true),
		pid: undefined,
		stdin: { destroyed: false, destroy: vi.fn(), on: vi.fn() },
		stdout: { destroy: vi.fn(), on: vi.fn() },
		stderr: { destroy: vi.fn(), on: vi.fn(), once: vi.fn() },
	});
	Object.assign(internals, {
		state: "running",
		writeLine: vi.fn(async (request: Record<string, unknown>) => onSend(request, internals)),
		child,
	});
	// Attach the real exit/error handlers so teardown-ownership races are exercised.
	internals.wireChild(child);
	return { manager, internals };
}

describe("ReplKernelManager graceful shutdown", () => {
	it.each([
		["optional policy", {}],
		["snapshot-and-drain policy", { snapshot: true, drainHostRequests: true }],
	] as const)("uses the same diagnostic deadline for the %s", async (_label, options) => {
		vi.useFakeTimers();
		try {
			const { manager, internals } = configuredManager(() => new Promise<void>(() => {}), undefined, true);
			// The final flush snapshots through the private captureSnapshot (bounded, prune-free).
			vi.spyOn(manager as unknown as { captureSnapshot: () => Promise<null> }, "captureSnapshot").mockResolvedValue(
				null,
			);
			const shutdown = manager.shutdown(options);
			await vi.advanceTimersByTimeAsync(5_000);
			await expect(shutdown).resolves.toBe(true);
			expect(internals.kernelStderr).toContain("Kernel did not shut down within 5000ms");
			expect(internals.child).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not finish shutdown before the stdin write settles", async () => {
		let finishSend: (() => void) | undefined;
		const sendBlocked = new Promise<void>((resolve) => {
			finishSend = resolve;
		});
		const { manager, internals } = configuredManager(async (request, state) => {
			state.handleEvent({ event: "done", id: request.id, status: "ok" });
			await sendBlocked;
			state.child.exitCode = 0;
			state.child.emit("exit", 0, null);
		});

		let finished = false;
		const shutdown = manager.shutdown().then(() => {
			finished = true;
		});
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
		expect(finished).toBe(false);
		finishSend?.();
		await shutdown;
		expect(internals.pendingDoneWaiters.size).toBe(0);
	});

	it("finishes promptly when the runtime exits without a shutdown done", async () => {
		const { manager, internals } = configuredManager((_request, state) => {
			state.child.exitCode = 0;
			state.child.emit("exit", 0, null);
		});
		vi.useFakeTimers();
		try {
			const shutdown = manager.shutdown();
			await vi.advanceTimersByTimeAsync(100);
			// True = this call performed the cleanup: startup-failure recovery relies on it to resurrect to idle.
			await expect(shutdown).resolves.toBe(true);
			expect(internals.child).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("flushes a snapshot and drains host requests when session teardown selects both policies", async () => {
		let releaseHandler: (() => void) | undefined;
		const handlerBlocked = new Promise<void>((resolve) => {
			releaseHandler = resolve;
		});
		const sentReplies: Record<string, unknown>[] = [];
		const { manager, internals } = configuredManager(
			async (request, state) => {
				if (request.type === "host_reply") sentReplies.push(request);
				if (request.type === "shutdown") {
					state.handleEvent({ event: "done", id: request.id, status: "ok" });
					state.child.exitCode = 0;
					state.child.emit("exit", 0, null);
				}
			},
			{
				"test.slow": async () => {
					await handlerBlocked;
					return { answer: 42, status: "weird" };
				},
			},
			true,
		);
		const snapshot = vi
			.spyOn(manager as unknown as { captureSnapshot: () => Promise<null> }, "captureSnapshot")
			.mockResolvedValue(null);

		internals.handleEvent({ event: "host_request", id: "hr-1", data: { type: "test.slow" } });
		const shutdown = manager.shutdown({ snapshot: true, drainHostRequests: true });
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

		expect(snapshot).toHaveBeenCalledOnce();
		expect(internals.writeLine).not.toHaveBeenCalled();
		releaseHandler?.();
		await shutdown;

		expect(internals.inFlightHostRequests.size).toBe(0);
		expect(sentReplies).toEqual([
			{
				type: "host_reply",
				id: "hr-1",
				data: { status: "ok", result: { answer: 42, status: "weird" } },
			},
		]);
		expect(internals.child).toBeUndefined();
	});

	it("shutdown during an in-flight host request leaves no dangling task once the handler settles", async () => {
		let releaseHandler: (() => void) | undefined;
		const handlerBlocked = new Promise<void>((resolve) => {
			releaseHandler = resolve;
		});
		const { manager, internals } = configuredManager(
			(request, state) => {
				if (request.type !== "shutdown") return;
				state.handleEvent({ event: "done", id: request.id, status: "ok" });
				state.child.exitCode = 0;
				state.child.emit("exit", 0, null);
			},
			{
				"test.slow": async () => {
					await handlerBlocked;
					return { answer: 42 };
				},
			},
			true,
		);
		const snapshot = vi
			.spyOn(manager as unknown as { captureSnapshot: () => Promise<null> }, "captureSnapshot")
			.mockResolvedValue(null);

		internals.handleEvent({ event: "host_request", id: "hr-1", data: { type: "test.slow" } });
		const tracked = [...internals.inFlightHostRequests];
		expect(tracked).toHaveLength(1);

		await manager.shutdown();
		expect(snapshot).not.toHaveBeenCalled();
		expect(internals.child).toBeUndefined();

		// The reply write fails against the torn-down child; the task must still settle.
		releaseHandler?.();
		await Promise.all(tracked);
		expect(internals.inFlightHostRequests.size).toBe(0);
	});

	it("shares one wire exchange across concurrent graceful shutdown calls", async () => {
		let exitKernel: (() => void) | undefined;
		const { manager, internals } = configuredManager((request, state) => {
			state.handleEvent({ event: "done", id: request.id, status: "ok" });
			exitKernel = () => {
				state.child.exitCode = 0;
				state.child.emit("exit", 0, null);
			};
		});

		const owner = manager.shutdown();
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
		const concurrent = manager.shutdown();
		exitKernel?.();

		await expect(owner).resolves.toBe(true);
		await expect(concurrent).resolves.toBe(false);
		expect(internals.writeLine).toHaveBeenCalledOnce();
	});

	it("stands down when a hard teardown supersedes the snapshot flush", async () => {
		let releaseSnapshot: (() => void) | undefined;
		const snapshotBlocked = new Promise<null>((resolve) => {
			releaseSnapshot = () => resolve(null);
		});
		const { manager, internals } = configuredManager(() => undefined, undefined, true);
		vi.spyOn(manager as unknown as { captureSnapshot: () => Promise<null> }, "captureSnapshot").mockReturnValue(
			snapshotBlocked,
		);
		const child = internals.child;

		const shutdown = manager.shutdown({ snapshot: true });
		await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
		await manager.kill();
		releaseSnapshot?.();

		await expect(shutdown).resolves.toBe(false);
		expect(child.kill).toHaveBeenCalledOnce();
	});

	it("restart after a graceful shutdown starts the kernel again", async () => {
		const { manager, internals } = configuredManager((request, state) => {
			if (request.type !== "shutdown") return;
			state.handleEvent({ event: "done", id: request.id, status: "ok" });
			// The runtime exits after acking shutdown; the exit handler must not
			// steal teardown ownership from the in-flight graceful shutdown().
			state.child.exitCode = 0;
			state.child.emit("exit", 0, null);
		});
		const start = vi.spyOn(manager, "start").mockResolvedValue(undefined);

		await manager.restart();

		expect(internals.child).toBeUndefined();
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("restart does not resurrect a kernel a concurrent kill superseded", async () => {
		const { manager } = configuredManager((_request, state) => {
			// A concurrent kill supersedes the in-flight graceful shutdown.
			void manager.kill();
			state.child.emit("exit", null, "SIGKILL");
		});
		const start = vi.spyOn(manager, "start").mockResolvedValue(undefined);

		await manager.restart();

		expect(start).not.toHaveBeenCalled();
	});

	it("kill() destroys stderr only while the child has not exited", async () => {
		// Alive child: it may ignore the signal and never emit 'exit', so the
		// post-exit drain would never bound the pipe — teardown must.
		const alive = configuredManager(() => {});
		const aliveChild = alive.internals.child;
		await alive.manager.kill();
		expect(aliveChild.stderr?.destroy).toHaveBeenCalledTimes(1);

		// Exited child: the post-exit drain owns the stream; destroying it in
		// teardown would drop the kernel's buffered last words.
		const exited = configuredManager(() => {});
		const exitedChild = exited.internals.child;
		exitedChild.exitCode = 42;
		await exited.manager.kill();
		expect(exitedChild.stderr?.destroy).not.toHaveBeenCalled();
	});

	it("waits for the matching shutdown done and removes its waiter", async () => {
		const { manager, internals } = configuredManager(async (request, state) => {
			expect(request.type).toBe("shutdown");
			expect(request.id).toBeTypeOf("string");
			// An unrelated done must not release the shutdown waiter.
			state.handleEvent({ event: "done", id: "unrelated", status: "ok" });
			expect(state.pendingDoneWaiters.size).toBe(1);
			state.handleEvent({ event: "done", id: request.id, status: "ok" });
			queueMicrotask(() => {
				state.child.exitCode = 0;
				state.child.emit("exit", 0, null);
			});
		});

		await manager.shutdown();

		expect(internals.pendingDoneWaiters.size).toBe(0);
		expect(internals.child).toBeUndefined();
	});

	it("keeps the kernel MCP close budget strictly inside the host shutdown deadline", () => {
		const source = readFileSync(resolve(__dirname, "../../../prime-agent-runtime/src/rlm/mcp.py"), "utf8");
		const match = source.match(/^_SHUTDOWN_TIMEOUT = ([\d.]+)$/m);
		expect(match).not.toBeNull();
		// +1s dispatch slack in mcp.py close(); the sum must undercut the host's 5s kill deadline.
		expect((Number(match![1]) + 1) * 1000).toBeLessThan(5000);
	});
});

const MINUTE = 60_000;
const WINDOW = 30 * MINUTE;

function idleFixture(
	minutes: number | "off" | undefined,
	onExecute?: (request: Record<string, unknown>) => void,
	hostHandlers?: HostRequestHandlers,
	decline?: string,
) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	const requests: string[] = [];
	const { manager, internals } = configuredManager(
		(request, state) => {
			const type = String(request.type);
			requests.push(type);
			if (type === "execute" && onExecute) {
				onExecute(request);
				return;
			}
			if (type === "host_reply" || type === "interrupt") return;
			const reason = type === "idle_shutdown" ? decline : undefined;
			state.handleEvent({ event: "done", id: request.id, status: reason ? "error" : "ok", reason });
			if (type === "shutdown" || (type === "idle_shutdown" && !reason)) {
				state.child.exitCode = 0;
				state.child.emit("exit", 0, null);
				state.child.emit("close", 0, null);
			}
		},
		hostHandlers,
		true,
		minutes,
	);
	internals.idleShutdownSupported = true;
	internals.resetIdleShutdownTimer();
	return { manager, internals, requests };
}

describe("ReplKernelManager idle shutdown", () => {
	it.each([
		["parks a late commit and tells sent and queued cells to retry", true],
		["reports an ordinary crash when a late cell exits before the idle decline arrives", false],
	] as const)("%s", async (_label, commits) => {
		const sent = createDeferred<Record<string, unknown>>();
		const { manager, internals, requests } = idleFixture(30, sent.resolve);
		const child = internals.child;
		const idle = createDeferred<Record<string, unknown>>();
		const send = internals.writeLine;
		internals.writeLine = async (request) => {
			if (request.type === "idle_shutdown") idle.resolve(request);
			else await send(request);
		};
		try {
			await vi.advanceTimersByTimeAsync(WINDOW);
			const { id } = await idle.promise;
			await vi.advanceTimersByTimeAsync(SNAPSHOT_EXECUTION_TIMEOUT_MS);
			expect(manager.waitForIdleShutdown()).toBeUndefined();
			expect(child.kill).not.toHaveBeenCalled();
			const error = commits ? /retry the cell/i : "Kernel has been shut down";
			const first = expect(manager.execute("first")).rejects.toThrow(error);
			await sent.promise;
			const second = expect(manager.execute("second")).rejects.toThrow(error);
			await vi.advanceTimersByTimeAsync(0);
			// Node may report exit before draining the final stdout frame.
			child.exitCode = 0;
			child.emit("exit", 0, null);
			internals.handleEvent({ event: "done", id, status: commits ? "ok" : "error" });
			child.emit("close", 0, null);
			await Promise.all([first, second]);
			expect(requests).toEqual(["interrupt", "execute"]);
			if (commits) expect(child.kill).not.toHaveBeenCalled();
			expect(manager.isParkedForIdle).toBe(commits);
			expect(manager.isDefunct).toBe(!commits);
		} finally {
			await manager.kill();
			vi.useRealTimers();
		}
	});

	it("parks a late commit on exit alone without killing the child", async () => {
		const { manager, internals } = idleFixture(30);
		const child = internals.child;
		const request = createDeferred<Record<string, unknown>>();
		internals.writeLine = async (fields) => request.resolve(fields);
		try {
			await vi.advanceTimersByTimeAsync(WINDOW);
			const { id } = await request.promise;
			await vi.advanceTimersByTimeAsync(SNAPSHOT_EXECUTION_TIMEOUT_MS);
			internals.handleEvent({ event: "done", id, status: "ok" });
			await vi.advanceTimersByTimeAsync(KERNEL_SHUTDOWN_TIMEOUT_MS - 1);
			expect(child.kill).not.toHaveBeenCalled();
			expect(manager.isParkedForIdle).toBe(false);
			child.exitCode = 0;
			child.emit("exit", 0, null);
			await vi.advanceTimersByTimeAsync(KERNEL_SHUTDOWN_TIMEOUT_MS);
			expect(manager.isParkedForIdle).toBe(true);
			expect(child.kill).not.toHaveBeenCalled();
		} finally {
			await manager.kill();
			vi.useRealTimers();
		}
	});

	it("saves the final snapshot when disposal overlaps an idle decline", async () => {
		const { manager, internals, requests } = idleFixture(30);
		const send = internals.writeLine;
		const idle = createDeferred<Record<string, unknown>>();
		internals.writeLine = async (request) => {
			if (request.type === "idle_shutdown") idle.resolve(request);
			else await send(request);
		};
		try {
			await vi.advanceTimersByTimeAsync(WINDOW);
			const { id } = await idle.promise;
			const dispose = manager.shutdown({ snapshot: true });
			internals.handleEvent({ event: "done", id, status: "error", reason: "a child process is still running" });
			await dispose;
			expect(requests).toEqual(["snapshot", "shutdown"]);
		} finally {
			await manager.kill();
			vi.useRealTimers();
		}
	});

	it("does not keep a process that corrupts the protocol while declining idle shutdown", async () => {
		const { manager, internals } = idleFixture(30);
		const child = internals.child;
		internals.writeLine = async ({ id }) => {
			await Promise.resolve();
			internals.handleEvent({ event: "done", id, status: "error", reason: "busy" });
			internals.failProtocolFrame(child, "unparseable protocol line");
		};
		try {
			await vi.advanceTimersByTimeAsync(WINDOW);
			expect(child.kill).toHaveBeenCalledWith("SIGKILL");
			expect(manager.isDefunct).toBe(false);
			expect(manager.isParkedForIdle).toBe(false);
		} finally {
			await manager.kill();
			vi.useRealTimers();
		}
	});

	it("does not schedule an idle request without the ready capability", async () => {
		const { manager, internals, requests } = idleFixture(30);
		try {
			internals.handleEvent({ event: "ready", protocol: 3 });
			internals.resetIdleShutdownTimer();
			await vi.advanceTimersByTimeAsync(WINDOW);
			expect(requests).toEqual([]);
		} finally {
			await manager.shutdown();
			vi.useRealTimers();
		}
	});
	it("resets the idle window when a cell runs at minute 29", async () => {
		const { manager, requests } = idleFixture(30);
		try {
			await vi.advanceTimersByTimeAsync(29 * MINUTE);
			await manager.execute("work");
			await vi.advanceTimersByTimeAsync(MINUTE);
			expect(requests).not.toContain("idle_shutdown");
			await vi.advanceTimersByTimeAsync(29 * MINUTE);
			expect(requests.filter((request) => request === "idle_shutdown")).toHaveLength(1);
		} finally {
			await manager.shutdown();
			vi.useRealTimers();
		}
	});

	it.each(["a running cell", "a host request", "a bash handle"] as const)(
		"waits a fresh idle window after %s ends",
		async (work) => {
			const cellStarted = createDeferred<Record<string, unknown>>();
			const hostStarted = createDeferred<void>();
			const releaseHost = createDeferred<Record<string, unknown>>();
			const { manager, internals, requests } = idleFixture(30, cellStarted.resolve, {
				blocked: () => {
					hostStarted.resolve();
					return releaseHost.promise;
				},
			});
			const bashEvent = (active: boolean) =>
				internals.handleEvent({
					event: "display",
					data: {
						[BASH_ACTIVITY_DISPLAY_MIME]: { id: "a".repeat(32), pid: 42, active },
					},
				});
			let cell: Promise<unknown> | undefined;
			try {
				if (work === "a running cell") {
					cell = manager.execute("work");
					void cell.catch(() => undefined);
					await cellStarted.promise;
				} else if (work === "a host request") {
					internals.handleEvent({ event: "host_request", id: "req", data: { type: "blocked" } });
					await hostStarted.promise;
				} else {
					bashEvent(true);
				}
				await vi.advanceTimersByTimeAsync(WINDOW + MINUTE);
				expect(requests).not.toContain("idle_shutdown");
				if (cell) {
					const { id } = await cellStarted.promise;
					internals.handleEvent({ event: "done", id, status: "ok" });
					await cell;
				} else if (work === "a host request") {
					releaseHost.resolve({});
					await vi.advanceTimersByTimeAsync(0);
				} else {
					bashEvent(false);
				}
				await vi.advanceTimersByTimeAsync(WINDOW - 1);
				expect(requests).not.toContain("idle_shutdown");
				await vi.advanceTimersByTimeAsync(1);
				expect(requests.filter((request) => request === "idle_shutdown")).toHaveLength(1);
			} finally {
				releaseHost.resolve({});
				await manager.shutdown();
				await cell?.catch(() => undefined);
				vi.useRealTimers();
			}
		},
	);

	it("keeps the kernel and records the reason when the snapshot fails", async () => {
		const reason = "state snapshot failed: read-only directory";
		const { manager, internals, requests } = idleFixture(30, undefined, undefined, reason);
		try {
			await vi.advanceTimersByTimeAsync(WINDOW);
			expect(manager.isRunning).toBe(true);
			expect(internals.kernelStderr).toContain(reason);
			expect(requests).toEqual(["idle_shutdown"]);
			await vi.advanceTimersByTimeAsync(WINDOW);
			expect(requests).toEqual(["idle_shutdown", "idle_shutdown"]);
		} finally {
			await manager.shutdown();
			vi.useRealTimers();
		}
	});

	it.each([undefined, "off"] as const)("does not schedule idle shutdown when configured as %s", async (minutes) => {
		const { manager, requests } = idleFixture(minutes);
		try {
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(WINDOW * 2);
			expect(manager.isRunning).toBe(true);
			expect(requests).toEqual([]);
		} finally {
			await manager.shutdown();
			vi.useRealTimers();
		}
	});

	it("cancels the idle timer when disposed and stops the kernel only once", async () => {
		const { manager, requests } = idleFixture(30);
		try {
			await vi.advanceTimersByTimeAsync(29 * MINUTE);
			await manager.shutdown({ snapshot: true });
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(WINDOW);
			expect(requests).toEqual(["snapshot", "shutdown"]);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			await manager.shutdown();
			vi.useRealTimers();
		}
	});
});
