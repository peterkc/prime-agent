import { ChildProcess, fork } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_AGENT_DIR, ENV_PREFIX } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DaemonInput } from "../../src/daemon/input.ts";
import { acquireSessionLease } from "../../src/daemon/lease.ts";
import { failure, request, socketPath, type WorkerRequest } from "../../src/daemon/protocol.ts";
import { childSessionPath, writeChildLedger } from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { serveWorkerIpc } from "../../src/daemon/worker.ts";
import { wire } from "./wire.ts";

let dir: string, running: Promise<void> | undefined;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-unit-")));
	vi.stubEnv(ENV_AGENT_DIR, dir);
	vi.stubEnv("PI_AGENT_HOME", dir);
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
const roster = () => join(dir, "daemon", "roster.json");

it("refuses to replace a live supervisor", async () => {
	await start();
	await expect(supervise()).rejects.toMatchObject({ code: "ELOCKED" });
	expect(await request({ type: "list" })).toEqual({ pid: process.pid, sessions: [] });
});

it("preserves a non-socket at the startup path", async () => {
	mkdirSync(join(dir, "daemon"));
	writeFileSync(socketPath(), "ordinary");
	try {
		await expect(supervise()).rejects.toThrow("not a socket");
		expect(readFileSync(socketPath(), "utf8")).toBe("ordinary");
	} finally {
		rmSync(socketPath(), { force: true });
	}
});

it("advertises commands and optional features and rejects unsupported requests before dispatch", async () => {
	const launch = vi.fn(() => childFor());
	await start(launch);
	const c = await wire(socketPath());
	try {
		expect(c.hello).toEqual({
			type: "hello",
			protocol: { name: "prime.sdk.daemon", version: 1 },
			capabilities: [
				"list",
				"create",
				"prompt",
				"abort",
				"wait_for_idle",
				"kill",
				"restart",
				"shutdown",
				"create_thinking",
				"list_children",
				"matching_locations",
			],
		});
		c.send("unknown", { type: "invalid" });
		expect(await c.read()).toMatchObject({ id: "unknown", code: "unknown_command" });
		c.send("cap", { type: "create", cwd: dir }, ["missing"]);
		expect(await c.read()).toMatchObject({ id: "cap", code: "unsupported_capability" });
		c.send("missing", { type: "prompt", activeSessionId: "missing", message: "missing" });
		expect(await c.read()).toMatchObject({ id: "missing", code: "location_mismatch" });
		await expect(request({ type: "prompt", activeSessionId: "missing", message: "missing" })).rejects.toMatchObject({
			code: "command_not_dispatched",
		});
		expect(launch).not.toHaveBeenCalled();
	} finally {
		c.close();
	}
});

it.each(["prompt", "restart", "wait_for_idle", "abort"] as const)(
	"pi-n5ryg.69.3: a mismatched %s cannot reopen a stopped worker",
	async (type) => {
		const launches: ChildProcess[] = [];
		await start(() => {
			const child = childFor();
			launches.push(child);
			return child;
		});
		const { activeSessionId } = await create();
		const [child] = launches;
		Object.assign(child, { connected: false, signalCode: "SIGKILL" });
		child.emit("exit", null, "SIGKILL");
		const before = readFileSync(roster(), "utf8");
		vi.stubEnv(ENV_AGENT_DIR, join(dir, "different-agent"));
		try {
			await expect(
				request(type === "prompt" ? { type, activeSessionId, message: "do not send" } : { type, activeSessionId }),
			).rejects.toMatchObject({ code: "location_mismatch" });
			expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, state: "stopped" }] });
			expect(launches).toHaveLength(1);
			expect(readFileSync(roster(), "utf8")).toBe(before);
		} finally {
			vi.stubEnv(ENV_AGENT_DIR, dir);
		}
	},
);

it("pi-n5ryg.69.3: the interpreter matches before worker creation, but listing only selects the socket", async () => {
	const launch = vi.fn(() => childFor());
	await start(launch);
	const variable = `${ENV_PREFIX}_KERNEL_PYTHON`;
	vi.stubEnv(variable, process.execPath);
	try {
		await expect(create()).rejects.toMatchObject({
			code: "location_mismatch",
			message: expect.stringContaining("kernelPython"),
		});
		vi.stubEnv(variable, join(dir, "missing-interpreter"));
		expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
		expect(launch).not.toHaveBeenCalled();
		expect(existsSync(roster())).toBe(false);
	} finally {
		vi.stubEnv(variable, undefined);
	}
});

it("recovers at startup after worker exit or restart but not after kill", async () => {
	const launches: ChildProcess[] = [];
	await start(() => {
		const child = childFor();
		launches.push(child);
		return child;
	});
	const a = await create("removed");
	const b = await create("recoverable");
	expect(await request({ type: "restart", activeSessionId: b.activeSessionId })).toMatchObject({
		activeSessionId: b.activeSessionId,
		state: "running",
	});
	expect(launches).toHaveLength(3);
	// Model a worker exit without a kill command: its descriptor must stay on disk.
	const crashed = launches[2];
	Object.assign(crashed, { connected: false, signalCode: "SIGKILL" });
	crashed.emit("exit", null, "SIGKILL");
	expect(await request({ type: "list" })).toMatchObject({
		sessions: [
			{ activeSessionId: a.activeSessionId, state: "running" },
			{ activeSessionId: b.activeSessionId, state: "stopped" },
		],
	});
	await request({ type: "kill", activeSessionId: a.activeSessionId });
	await request({ type: "shutdown" });
	await running;
	await start();
	expect(await request({ type: "list" })).toMatchObject({
		sessions: [{ activeSessionId: b.activeSessionId, state: "running" }],
	});
});

it("clears a provisional startup name conflict without losing the real worker error", async () => {
	mkdirSync(join(dir, "daemon"));
	writeFileSync(
		roster(),
		JSON.stringify([
			{ activeSessionId: "a", cwd: dir, sessionPath: join(dir, "a"), name: "x" },
			{ activeSessionId: "b", cwd: dir, sessionPath: join(dir, "b"), name: "y" },
		]),
	);
	const reportA = Promise.withResolvers<() => void>();
	const bExited = Promise.withResolvers<void>();
	await start(() =>
		childFor((child, r) => {
			if (r.command?.type !== "open") return;
			if (r.command.descriptor.activeSessionId === "a") {
				reportA.resolve(() => {
					child.emit("message", { type: "session_name_at_open", id: "name-a", name: "w" });
					child.emit("message", { id: r.id, success: true, data: {} });
				});
			} else {
				child.once("exit", () => bExited.resolve());
				child.emit("message", { type: "session_name_at_open", id: "name-b", name: "x" });
				child.emit("message", { id: r.id, success: false, code: "daemon_error", error: "Worker open failed" });
			}
			return true;
		}),
	);
	const finishA = await reportA.promise;
	let provisional: unknown;
	try {
		await bExited.promise;
		provisional = await request({ type: "list" });
	} finally {
		finishA();
	}
	expect(provisional).toMatchObject({
		sessions: [
			{ activeSessionId: "a", error: expect.stringContaining("top-level session b") },
			{ activeSessionId: "b", error: expect.stringMatching(/Worker open failed.*top-level session a/) },
		],
	});
	await request({ type: "wait_for_idle", activeSessionId: "a" });
	const settled = (await request({ type: "list" })) as { sessions: { activeSessionId: string; error?: string }[] };
	expect(settled.sessions.map(({ activeSessionId, error }) => [activeSessionId, error])).toEqual([
		["a", undefined],
		["b", "Error: Worker open failed"],
	]);
});

it("refuses a conflicting explicit import name before launching a worker", async () => {
	const launch = vi.fn(() => childFor());
	await start(launch);
	await create("taken");
	await expect(
		request({ type: "create", cwd: dir, sessionPath: "stopped.jsonl", name: "TAKEN" }),
	).rejects.toMatchObject({
		code: "session_name_in_use",
	});
	expect(launch).toHaveBeenCalledTimes(1);
});

it("lists a root's child beside the canonical transcript, including through a symlink", async () => {
	const path = join(dir, "root.jsonl");
	const alias = join(dir, "alias.jsonl");
	const id = "sub-11111111-1111-1111-1111-111111111111";
	const sessionId = "22222222-2222-2222-2222-222222222222";
	const childPath = childSessionPath(path, id);
	writeFileSync(path, "");
	symlinkSync(path, alias);
	mkdirSync(join(childPath, ".."), { recursive: true });
	writeFileSync(childPath, "");
	const lease = acquireSessionLease(path);
	try {
		writeChildLedger(lease, [
			{ id, sessionId, name: "child", label: "child", depth: 1, maxDepth: 1, startedAt: 0, status: "done" },
		]);
	} finally {
		lease.release();
	}
	await start();
	for (const sessionPath of [path, alias]) {
		const { activeSessionId } = (await request({ type: "create", cwd: dir, sessionPath })) as {
			activeSessionId: string;
		};
		expect(await request({ type: "list" })).toMatchObject({
			sessions: [
				{ activeSessionId, sessionPath },
				{ sessionId, sessionPath: childPath, parentSessionPath: path, name: "child" },
			],
		});
		await request({ type: "kill", activeSessionId });
	}
});

it("lists a canonical child tree once and skips a child symlink to an ancestor", async () => {
	const path = join(dir, "root.jsonl");
	const alias = join(dir, "alias.jsonl");
	writeFileSync(path, "");
	symlinkSync(path, alias);
	const children = ["11111111", "22222222"].map((prefix, index) => ({
		id: `sub-${prefix}-1111-1111-1111-111111111111`,
		sessionId: `${prefix}-2222-2222-2222-222222222222`,
		name: index === 0 ? "child" : "cycle",
		label: "child",
		depth: 1,
		maxDepth: 1,
		startedAt: 0,
		status: "done" as const,
	}));
	const lease = acquireSessionLease(path);
	try {
		writeChildLedger(lease, children);
		for (const [index, child] of children.entries()) {
			const file = childSessionPath(path, child.id);
			mkdirSync(join(file, ".."), { recursive: true });
			if (index === 0) writeFileSync(file, "");
			else symlinkSync(path, file);
		}
	} finally {
		lease.release();
	}
	await start();
	await request({ type: "create", cwd: dir, sessionPath: alias });
	await request({ type: "create", cwd: dir, sessionPath: path });
	for (const status of [false, true]) {
		expect(await request({ type: "list", status })).toMatchObject({
			sessions: [{ sessionPath: alias }, { sessionPath: path }, { sessionId: children[0].sessionId, name: "child" }],
		});
	}
});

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
it.each([
	{ variant: "case", requested: "Researcher", duplicate: "researcher", stored: "Researcher" },
	{ variant: "whitespace", requested: " Research\r\nLead ", duplicate: "Research Lead", stored: "Research Lead" },
])("refuses a $variant variant while a concurrent root create is opening", async ({ requested, duplicate, stored }) => {
	const opening = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let firstOpen = true;
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "open" || !firstOpen) return;
			firstOpen = false;
			opening.resolve();
			void release.promise.then(() => child.emit("message", { id: r.id, success: true, data: {} }));
			return true;
		}),
	);
	const first = create(requested);
	try {
		await opening.promise;
		await expect(create(duplicate)).rejects.toMatchObject({ code: "session_name_in_use" });
	} finally {
		release.resolve();
		await first;
	}
	const { activeSessionId } = await first;
	expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, name: stored }] });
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
	const c = await wire(socketPath());
	try {
		c.send("closing", verb === "kill" ? { type: verb, activeSessionId: "deleted" } : { type: verb });
		c.send("barrier", { type: "list" });
		const barrier = await c.read();
		if (verb === "shutdown") {
			await expect(request({ type: "list" })).rejects.toMatchObject({
				code: "command_not_dispatched",
				message: "Supervisor is shutting down",
			});
			await expect(supervise()).rejects.toMatchObject({ code: "ELOCKED" });
		}
		expect(barrier).toMatchObject(
			verb === "kill"
				? { id: "barrier", data: { sessions: [{ state: "stopping" }] } }
				: { id: "barrier", code: "command_not_dispatched" },
		);
		fail();
		expect(await c.read()).toMatchObject({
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
		try {
			if (verb === "shutdown") await running;
		} finally {
			c.close();
		}
	}
	if (verb === "kill") expect(JSON.parse(readFileSync(roster(), "utf8"))).toEqual([]);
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
	await expect(request({ type: "shutdown" })).rejects.toMatchObject({ code: "x", message: "y" });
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
