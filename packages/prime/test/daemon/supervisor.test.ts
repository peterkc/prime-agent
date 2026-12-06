import { ChildProcess, execFile, fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ENV_AGENT_DIR } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DaemonInput } from "../../src/daemon/input.ts";
import { failure, protocol, request, socketPath, type WorkerRequest } from "../../src/daemon/protocol.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { serveWorkerIpc } from "../../src/daemon/worker.ts";

let dir: string, running: Promise<void> | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pd-unit-"));
	vi.stubEnv(ENV_AGENT_DIR, dir);
});
afterEach(async () => {
	vi.useRealTimers();
	try {
		if (existsSync(socketPath())) await request({ type: "shutdown" });
		await running;
	} finally {
		running = undefined;
		rmSync(dir, { recursive: true, force: true });
	}
});
type Receive = (child: ChildProcess, r: WorkerRequest) => boolean | undefined;
function childFor(receive?: Receive) {
	const child = new ChildProcess();
	Object.defineProperty(child, "pid", { value: 123 });
	Object.defineProperty(child, "connected", { value: true, writable: true });
	child.disconnect = () => {
		Object.assign(child, { connected: false });
		child.emit("exit", 0, null);
	};
	child.send = (frame) => {
		const r = frame as unknown as WorkerRequest;
		queueMicrotask(() => {
			if (!receive?.(child, r)) child.emit("message", { id: r.id, success: true, data: {} });
		});
		return true;
	};
	return child;
}
async function start(launch = () => childFor()) {
	const ready = Promise.withResolvers<void>();
	running = supervise(launch, () => ready.resolve());
	await Promise.race([ready.promise, running]);
}
const create = (name = "ok") => request({ type: "create", cwd: dir, name }) as Promise<{ activeSessionId: string }>;
const cli = (verb: string) =>
	promisify(execFile)(process.execPath, [
		fileURLToPath(new URL("../../dist/cli.js", import.meta.url)),
		"daemon",
		verb,
	]);
const roster = () => join(dir, "daemon", "roster.json");
it("returns the created id alongside a rejected initial prompt", async () => {
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "prompt") return;
			child.emit("message", { id: r.id, success: false, code: "input_not_delivered", error: "not delivered" });
			return true;
		}),
	);
	const root = (await request({ type: "create", cwd: dir, message: "test" })) as { activeSessionId: string };
	expect(root).toMatchObject({ promptError: { code: "input_not_delivered" } });
	expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId: root.activeSessionId }] });
});
it("removes a worker that exits before replying to close", async () => {
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "close") return;
			Object.assign(child, { connected: false, exitCode: 1 });
			child.emit("exit", 1, null);
			return true;
		}),
	);
	const { activeSessionId } = await create();
	expect(await request({ type: "kill", activeSessionId })).toEqual({ closed: true });
	expect(JSON.parse(readFileSync(roster(), "utf8"))).toEqual([]);
});
it("keeps empty error fields valid on the wire", async () => {
	const error = Object.assign(new Error(""), { code: "" });
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "open") return;
			child.emit("message", failure(r.id, error));
			return true;
		}),
	);
	await expect(create()).rejects.toMatchObject({ code: "daemon_error", message: "Daemon command failed" });
});
it("rejects an open whose worker never spawned", async () => {
	await start(() => fork("not-started.cjs", [], { execPath: join(dir, "does-not-exist"), silent: true }));
	await expect(create()).rejects.toMatchObject({ code: "command_not_dispatched" });
});
it("persists removal of a failed concurrent create before next start", async () => {
	const rejected = Promise.withResolvers<() => void>();
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "open" || r.command.descriptor.name !== "bad") return;
			rejected.resolve(() =>
				child.emit("message", { id: r.id, success: false, code: "open_failed", error: "fixture" }),
			);
			return true;
		}),
	);
	const bad = create("bad");
	const fail = await rejected.promise;
	const good = await create();
	fail();
	await expect(bad).rejects.toMatchObject({ code: "open_failed" });
	expect(JSON.parse(readFileSync(roster(), "utf8"))).toMatchObject([{ activeSessionId: good.activeSessionId }]);
	await request({ type: "shutdown" });
	await running;
	await start();
	expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId: good.activeSessionId }] });
});
function writeRoster(ids: string[]) {
	mkdirSync(join(dir, "daemon"));
	writeFileSync(
		roster(),
		JSON.stringify(
			ids.map((activeSessionId) => ({ activeSessionId, cwd: dir, sessionPath: join(dir, activeSessionId) })),
		),
	);
}
it.each(["kill", "shutdown"] as const)("finishes %s during a failed roster reopen", async (verb) => {
	writeRoster(["deleted"]);
	const held = Promise.withResolvers<() => void>();
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "open") return;
			held.resolve(() =>
				child.emit("message", { id: r.id, success: false, code: "daemon_error", error: "Missing hosted session" }),
			);
			return true;
		}),
	);
	const fail = await held.promise;
	const socket = createConnection(socketPath());
	const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
	const read = async () => JSON.parse((await lines.next()).value);
	const send = (id: string, command: object) =>
		socket.write(`${JSON.stringify({ id, type: "command", protocol, command })}\n`);
	try {
		await read(); // greeting
		send("closing", verb === "kill" ? { type: verb, activeSessionId: "deleted" } : { type: verb });
		send("barrier", { type: "list" });
		const barrier = await read();
		if (verb === "shutdown") {
			await expect(cli("status")).rejects.toMatchObject({
				code: 1,
				stderr: expect.stringContaining("command_not_dispatched: Supervisor is shutting down"),
			});
			await expect(cli("start")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("ELOCKED:") });
		}
		expect(barrier).toMatchObject(
			verb === "kill"
				? { id: "barrier", data: { sessions: [{ state: "stopping" }] } }
				: { id: "barrier", code: "command_not_dispatched" },
		);
		fail();
		expect(await read()).toMatchObject({
			id: "closing",
			success: true,
			data: verb === "kill" ? { closed: true } : { stopped: true },
		});
		if (verb === "shutdown") {
			expect(existsSync(socketPath())).toBe(false);
			expect(existsSync(`${socketPath()}.lock`)).toBe(false);
		}
	} finally {
		fail();
		socket.destroy();
	}
	if (verb === "kill") expect(JSON.parse(readFileSync(roster(), "utf8"))).toEqual([]);
	else await running;
});
it("reports a failed worker close on daemon stop after releasing its socket and lease", async () => {
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "close") return;
			child.emit("message", { id: r.id, success: false, code: "x", error: "y" });
			return true;
		}),
	);
	await create();
	await expect(cli("stop")).rejects.toMatchObject({ code: 1, stderr: "x: y\n" });
	expect(existsSync(socketPath())).toBe(false);
	expect(existsSync(`${socketPath()}.lock`)).toBe(false);
});
it("continues recovery after a queued root is removed", async () => {
	writeRoster(["a", "b", "removed", "next"]);
	const release = Promise.withResolvers<void>();
	const next = Promise.withResolvers<void>();
	const opened: string[] = [];
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "open") return;
			const id = r.command.descriptor.activeSessionId;
			opened.push(id);
			if (id === "next") next.resolve();
			void release.promise.then(() => child.emit("message", { id: r.id, success: true, data: {} }));
			return true;
		}),
	);
	try {
		await request({ type: "kill", activeSessionId: "removed" });
	} finally {
		release.resolve();
	}
	await next.promise;
	expect(await request({ type: "list" })).toMatchObject({
		sessions: [{ state: "running" }, { state: "running" }, { activeSessionId: "next", state: "running" }],
	});
	expect(opened).toEqual(["a", "b", "next"]);
});
it("bounds concurrent roster reopens", async () => {
	const ids = ["a", "b", "c", "d", "e"];
	writeRoster(ids);
	const opened: string[] = [];
	let active = 0,
		peak = 0;
	const finished = Promise.withResolvers<void>();
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "open") return;
			opened.push(r.command.descriptor.activeSessionId);
			peak = Math.max(peak, ++active);
			queueMicrotask(() => {
				active--;
				child.emit("message", { id: r.id, success: true, data: {} });
				if (opened.length === ids.length && active === 0) finished.resolve();
			});
			return true;
		}),
	);
	await finished.promise;
	expect(opened).toEqual(ids);
	expect(peak).toBe(2);
});
it("lets a healthy worker finish beyond the old close deadline", async () => {
	const closing = Promise.withResolvers<() => void>();
	const child = childFor((ch, r) => {
		if (r.command.type !== "close") return;
		closing.resolve(() => ch.emit("message", { id: r.id, success: true, data: { closed: true } }));
		return true;
	});
	await start(() => child);
	const { activeSessionId } = await create();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const killed = request({ type: "kill", activeSessionId });
	const finish = await closing.promise;
	await vi.advanceTimersByTimeAsync(20_000);
	const stillConnected = child.connected;
	finish();
	await killed;
	expect(stillConnected).toBe(true);
});
it("opens the socket and other roots independently of stalled recovery", async () => {
	const stalled = Promise.withResolvers<() => void>();
	const ids = ["stalled", "good"];
	writeRoster(ids);
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "open" || r.command.descriptor.activeSessionId !== ids[0]) return;
			stalled.resolve(() => child.emit("message", { id: r.id, success: true, data: {} }));
			return true;
		}),
	);
	const release = await stalled.promise;
	try {
		expect(await request({ type: "list" })).toMatchObject({
			sessions: [{ state: "starting" }, { state: "running" }],
		});
	} finally {
		release();
	}
});
it("kill during restart cannot open an unlisted worker", async () => {
	const closing = Promise.withResolvers<() => void>();
	const launch = vi.fn(() =>
		childFor((child, r) => {
			if (r.command.type !== "close") return;
			closing.resolve(() => child.emit("message", { id: r.id, success: true, data: {} }));
			return true;
		}),
	);
	await start(launch);
	const { activeSessionId } = await create();
	const restarted = request({ type: "restart", activeSessionId }).catch((e) => e);
	const release = await closing.promise;
	const killed = request({ type: "kill", activeSessionId });
	await request({ type: "list" });
	release();
	await killed;
	expect(await restarted).toMatchObject({ code: "command_not_dispatched" });
	expect(launch).toHaveBeenCalledTimes(1);
	expect(JSON.parse(readFileSync(roster(), "utf8"))).toEqual([]);
});
it.each(["kill", "shutdown"] as const)("escalates an unresponsive worker on %s", async (verb) => {
	const closing = Promise.withResolvers<void>();
	const child = childFor((_, r) => {
		if (r.command.type !== "close") return;
		closing.resolve();
		return true;
	});
	child.disconnect = () => Object.assign(child, { connected: false });
	const signals: string[] = [];
	child.kill = (signal) => {
		signals.push(String(signal));
		if (signal === "SIGKILL") child.emit("exit", null, signal);
		return true;
	};
	await start(() => child);
	const { activeSessionId } = await create();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const result = request(verb === "kill" ? { type: verb, activeSessionId } : { type: verb });
	await closing.promise;
	await vi.advanceTimersByTimeAsync(40_000);
	await result;
	expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
	if (verb === "kill") expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
	else await running;
});
it("disposes once when IPC disconnects during close", async () => {
	const channel = Object.assign(new EventEmitter(), { connected: true });
	const held = Promise.withResolvers<void>();
	const dispose = vi.fn(() => held.promise);
	const done = serveWorkerIpc(channel, async () => {}, dispose);
	channel.emit("message", { id: "close", command: { type: "close" } });
	expect(dispose).toHaveBeenCalledTimes(1);
	channel.connected = false;
	channel.emit("disconnect");
	held.resolve();
	await done;
	expect(dispose).toHaveBeenCalledTimes(1);
});
it("flushes the final command reply before worker exit", async () => {
	const sent = Promise.withResolvers<() => void>();
	const events: string[] = [];
	const channel = Object.assign(new EventEmitter(), {
		connected: true,
		send(reply: unknown, flush: () => void) {
			sent.resolve(() => {
				expect(reply).toEqual({ id: "close", success: true, data: { closed: true } });
				events.push("reply");
				flush();
			});
			return true;
		},
	});
	const done = serveWorkerIpc(
		channel,
		async () => {},
		async () => {},
	).then(() => events.push("exit"));
	channel.emit("message", { id: "close", command: { type: "close" } });
	const deliver = await sent.promise;
	channel.connected = false;
	channel.emit("disconnect");
	await new Promise<void>((resolve) => setImmediate(resolve));
	deliver();
	await done;
	expect(events).toEqual(["reply", "exit"]);
});
it.each([true, false])("settles an injected steer after an uncommitted run (interrupted: %s)", async (interrupted) => {
	const controller = new DaemonInput();
	const preparing = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>();
	let attempt = 0;
	controller.bind({
		busy: () => false,
		transcript: () => [],
		inject: async () => {},
		append: () => {},
		run: async () => {
			if (++attempt > 1) return true;
			preparing.resolve();
			await resume.promise;
			return false;
		},
	});
	controller.admit({ type: "user", behavior: "prompt", text: "one" });
	await preparing.promise;
	const steer = controller.admit({ type: "user", behavior: "steer", text: "change" });
	await controller.drain("turn_end");
	if (interrupted) controller.suspend("user-stop");
	resume.resolve();
	await controller.waitForIdle();
	// Once the run is idle the ticket must already be settled.
	await expect(Promise.race([steer.completed, Promise.resolve("pending")])).rejects.toMatchObject({
		code: "input_not_delivered",
	});
});
it("rejects admission invalidated during prompt preparation", async () => {
	const controller = new DaemonInput();
	const preparing = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>();
	controller.bind({
		busy: () => false,
		transcript: () => [],
		inject: async () => {},
		append: () => {},
		run: async (_, valid) => {
			preparing.resolve();
			await resume.promise;
			return valid();
		},
	});
	const ticket = controller.admit({ type: "user", text: "test", behavior: "prompt" });
	await preparing.promise;
	controller.suspend("user-stop");
	resume.resolve();
	await controller.waitForIdle();
	await expect(ticket.accepted).rejects.toMatchObject({ code: "input_not_delivered" });
});
