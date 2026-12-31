import { ChildProcess, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createConnection, createServer, Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import {
	AgentSession,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	getCapabilities,
	resolveLocations,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import * as cotal from "../../src/daemon/cotal.ts";
import { readSessionHeader } from "../../src/daemon/cotal-names.ts";
import { DaemonInput } from "../../src/daemon/input.ts";
import * as leases from "../../src/daemon/lease.ts";
import { acquireSessionLease } from "../../src/daemon/lease.ts";
import {
	type Descriptor,
	failure,
	protocol,
	request,
	socketPath,
	TERMINAL_BACKLOG_BYTES,
	TERMINAL_CLOSE_REASON_CHARS,
	TERMINAL_OUTPUT_LIMIT_NOTICE,
	type WorkerCommand,
	type WorkerRequest,
	workerLocationFrame,
} from "../../src/daemon/protocol.ts";
import * as storage from "../../src/daemon/storage.ts";
import { childSessionPath, writeChildLedger } from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import type { WorkerTerminalRelay } from "../../src/daemon/terminal-relay.ts";
import { serveWorker, serveWorkerIpc } from "../../src/daemon/worker.ts";
import * as processIdentity from "../../src/orphan-process-journal.ts";
import { attachWireWindow, nextWireWindow, whileWorkersLive, wire } from "./wire.ts";

let dir: string, running: Promise<void> | undefined;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-unit-")));
	vi.stubEnv(ENV_AGENT_DIR, dir);
	vi.stubEnv("PI_AGENT_HOME", dir);
	vi.stubEnv("PI_AGENT_DAEMON_SOCKET", undefined);
});
afterEach(async () => {
	vi.useRealTimers();
	// A failed selector test must still shut down the daemon in the default folder.
	vi.stubEnv("PI_AGENT_DAEMON_SOCKET", undefined);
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
	child.send = (frame, ...args) => {
		const r = frame as unknown as WorkerRequest;
		const inbound = frame as { type?: string; reply?: unknown };
		queueMicrotask(() => {
			if (inbound.type === "family_result") child.emit("family-result", inbound.reply);
			else if (inbound.type === undefined && !receive?.(child, r))
				child.emit("message", { id: r.id, success: true, data: {} });
			const callback = args.at(-1);
			if (typeof callback === "function") callback(null);
		});
		return true;
	};
	return child;
}
async function moveFrom(child: ChildProcess, bindingId: string, id: string, operation: object) {
	const result = Promise.withResolvers<unknown>();
	function seen(frame: { id: string }) {
		if (frame.id === id) result.resolve(frame);
	}
	child.on("family-result", seen);
	child.emit("message", { type: "window_move", id, bindingId, operation });
	try {
		return await result.promise;
	} finally {
		child.off("family-result", seen);
	}
}
async function finishWireMove(client: Awaited<ReturnType<typeof wire>>, id: string, sessionId: string) {
	const reserved = await client.read();
	expect(reserved).toMatchObject({ type: "terminal_reserved", id });
	const { bindingId } = reserved as { bindingId: string };
	client.sendFrame({
		type: "terminal_capabilities",
		bindingId,
		columns: 120,
		rows: 24,
		kittyProtocolActive: false,
		trueColor: false,
		hyperlinks: false,
		images: null,
	});
	expect(await client.read()).toMatchObject({ id, success: true, data: { bindingId, sessionId } });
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
	expect(await request({ type: "list" })).toEqual({
		pid: process.pid,
		name: "default",
		socket: socketPath(),
		sessions: [],
	});
});

it.each(["folder", "file", "dangling link"])(
	"refuses a %s as its socket without changing the parent mode",
	async (kind) => {
		const path = join(dir, "custom.sock");
		vi.stubEnv("PI_AGENT_DAEMON_SOCKET", path);
		if (kind === "folder") mkdirSync(path);
		else if (kind === "file") writeFileSync(path, "ordinary");
		else symlinkSync(join(dir, "missing"), path);
		chmodSync(dir, 0o750);
		const inode = lstatSync(path).ino;
		const ready = Promise.withResolvers<void>();
		let published = false;
		const starting = supervise(undefined, () => {
			published = true;
			ready.resolve();
		});
		try {
			await expect(Promise.race([starting, ready.promise])).rejects.toThrow("not a socket");
			expect(lstatSync(dir).mode & 0o777).toBe(0o750);
			expect(lstatSync(path).ino).toBe(inode);
		} finally {
			if (published) await request({ type: "shutdown" });
			await starting.catch(() => {});
		}
	},
);

it("advertises commands and optional features and rejects unsupported requests before dispatch", async () => {
	const launch = vi.fn(() => childFor());
	await start(launch);
	const c = await wire(socketPath());
	try {
		expect(c.hello).toEqual({
			type: "hello",
			protocol: { name: "prime.sdk.daemon", version: 2 },
			capabilities: [
				"list",
				"create",
				"prompt",
				"notify",
				"attach",
				"launch",
				"abort",
				"wait_for_idle",
				"kill",
				"delete",
				"restart",
				"shutdown",
				"create_thinking",
				"list_children",
				"matching_locations",
				"terminal_relay",
			],
		});
		for (const type of ["invalid", "move", "extension_ui_response"]) {
			c.send(type, { type });
			expect(await c.read()).toMatchObject({ id: type, code: "unknown_command" });
		}
		c.send("legacy-attach", { type: "attach", activeSessionId: "missing" });
		expect(await c.read()).toMatchObject({ id: "legacy-attach", code: "invalid_command" });
		c.send("headless-launch", { type: "launch", cwd: dir, target: { type: "create" } });
		expect(await c.read()).toMatchObject({ id: "headless-launch", code: "invalid_command" });
		for (const type of ["prompt", "abort"]) {
			c.send(type, {
				type,
				activeSessionId: "missing",
				bindingId: "old",
				...(type === "prompt" && { message: "old" }),
			});
			expect(await c.read()).toMatchObject({ id: type, code: "invalid_command" });
		}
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

it("handles the complete supervisor command before a cut and discards the command without LF", async () => {
	await start();
	const socket = createConnection(socketPath());
	const lines = createInterface({ input: socket });
	const iterator = lines[Symbol.asyncIterator]();
	try {
		const command = (id: string, type: "list" | "shutdown") =>
			JSON.stringify({ type: "command", id, protocol, command: { type } });
		expect(JSON.parse((await iterator.next()).value)).toMatchObject({ type: "hello" });
		socket.write(`${command("complete", "list")}\n${command("cut", "shutdown")}`);
		expect(JSON.parse((await iterator.next()).value)).toMatchObject({ id: "complete", success: true });
		const closed = once(socket, "close");
		socket.end();
		await closed;
		await expect(request({ type: "list" })).resolves.toMatchObject({ sessions: [] });
	} finally {
		lines.close();
		socket.destroy();
	}
});

it.each(["prompt", "restart", "wait_for_idle", "abort"] as const)(
	"a mismatched %s cannot reopen a stopped worker",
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

it("the interpreter matches before worker creation, but listing only selects the socket", async () => {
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

it("refuses a second rename while the disconnected window's rename is pending", async () => {
	const firstRename = Promise.withResolvers<() => void>();
	const detached = Promise.withResolvers<void>();
	const worker = sessionChild((child, { id, command }) => {
		if (command.type === "detach") detached.resolve();
		if (command.type !== "rename" || command.name !== "first title") return;
		firstRename.resolve(() => child.emit("message", { id, success: true, data: { name: command.name } }));
		return true;
	});
	await start(() => worker);
	const root = await openTranscript(transcript("root"));
	const first = await wire(socketPath());
	const second = await wire(socketPath());
	try {
		const id = await bind(first, root, "root");
		const naming = moveFrom(worker, id, "first", { type: "rename", name: "first title" });
		const finish = await firstRename.promise;
		try {
			await first.end();
			await detached.promise;
			const next = await bind(second, root, "root");
			expect(await moveFrom(worker, next, "second", { type: "rename", name: "second title" })).toMatchObject({
				id: "second",
				success: false,
				code: "session_change_pending",
			});
		} finally {
			finish();
		}
		expect(await naming).toMatchObject({ id: "first", success: true });
	} finally {
		first.close();
		second.close();
	}
});

function sessionChild(receive?: Receive) {
	let activeSessionId: string, sessionId: string;
	return childFor((child, frame) => {
		if (receive?.(child, frame)) return true;
		const { id, command } = frame;
		if (command.type === "open") {
			({ activeSessionId } = command.descriptor);
			try {
				({ sessionId } = readSessionHeader(command.descriptor.sessionPath));
			} catch (error) {
				child.emit("message", failure(id, error));
				return true;
			}
			child.emit("message", { id, success: true, data: { opened: true, endpoint: { activeSessionId, sessionId } } });
			return true;
		}
		if (command.type === "park_terminal") {
			child.emit("message", { id, success: true, data: { text: "", images: [] } });
			return true;
		}
	});
}

function transcript(name: string) {
	const sessionPath = join(dir, `${name}.jsonl`);
	writeFileSync(sessionPath, `${JSON.stringify({ type: "session", id: name, cwd: dir })}\n`);
	return sessionPath;
}

function sendLaunch(client: Awaited<ReturnType<typeof wire>>, target: object, options = {}, id = "launch") {
	client.send(
		id,
		{ type: "launch", window: true, cwd: dir, target, ...options },
		["launch"],
		workerLocationFrame(resolveLocations()),
	);
}

async function openDiscardFixture(options = {}, receive?: Receive, source?: "saved" | "imported") {
	let retire: { child: ChildProcess; id: string; moved?: boolean } | undefined;
	let size = 0;
	const launch = vi.fn(() =>
		sessionChild((child, frame) => {
			if (receive?.(child, frame)) return true;
			if (frame.command.type === "open" && frame.command.mode === "create") {
				const { activeSessionId: id, sessionPath, cwd } = frame.command.descriptor;
				mkdirSync(dirname(sessionPath), { recursive: true });
				writeFileSync(sessionPath, `${JSON.stringify({ type: "session", id, cwd, rlmDepth: 0 })}\n`, {
					flag: "wx",
				});
				size = lstatSync(sessionPath).size;
			}
			const command = frame.command as { type: string; moved?: boolean };
			if (command.type === "retire_if_unused") {
				retire = { child, id: frame.id, moved: command.moved };
				return true;
			}
		}),
	);
	await start(launch);
	let existing: Pick<Descriptor, "sessionPath" | "activeSessionId"> | undefined;
	if (source === "saved") existing = (await request({ type: "create", cwd: dir })) as Descriptor;
	else if (source === "imported") existing = { sessionPath: transcript(source), activeSessionId: source };
	const target = existing
		? { type: "open", path: existing.sessionPath, sessionId: existing.activeSessionId }
		: { type: "create" };
	const window = await wire(socketPath());
	sendLaunch(window, target, options);
	const binding = await nextWireWindow(window);
	const child = launch.mock.results[0].value;
	const lastWorker = () => launch.mock.results.at(-1)!.value;
	const retireReply = (data: unknown) => {
		const held = retire;
		retire = undefined;
		if (held?.child.connected) held.child.emit("message", { id: held.id, success: true, data });
	};
	return {
		window,
		binding,
		child,
		size,
		lastWorker,
		retireReply,
		get retiring() {
			return !!retire;
		},
		get retiringAfterMove() {
			return retire?.moved;
		},
	};
}

it("AC-58: a second attach cannot displace a marked draft's answering window", async () => {
	const fixture = await openDiscardFixture();
	const { window, child, binding } = fixture;
	const contender = await wire(socketPath());
	try {
		const beforeRoster = readFileSync(roster(), "utf8");
		const [{ sessionPath }] = JSON.parse(beforeRoster);
		const before = readFileSync(sessionPath, "utf8");
		contender.send(
			"attach",
			{ type: "attach", activeSessionId: binding.activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		expect(await contender.read()).toMatchObject({ id: "attach", success: false, code: "session_already_active" });
		expect(await moveFrom(child, binding.bindingId, "bound", { type: "switch", targetId: "absent" })).toMatchObject({
			success: false,
			error: expect.stringContaining("absent"),
		});
		expect(fixture.retiring).toBe(false);
		expect(readFileSync(sessionPath, "utf8")).toBe(before);
		expect(readFileSync(roster(), "utf8")).toBe(beforeRoster);
		child.emit("message", { type: "terminal_closed", bindingId: binding.bindingId });
		expect(await window.read()).toMatchObject({ type: "terminal_closed", bindingId: binding.bindingId });
		expect(fixture.retiring).toBe(true);
	} finally {
		fixture.retireReply(false);
		contender.close();
		window.close();
	}
});

it.each([
	["AC-133", "used"],
	["AC-132", "unused"],
	["AC-133", "exited"],
])("%s: an attach waits for the draft decision (%s)", async (_id, state) => {
	const fixture = await openDiscardFixture();
	const { window, binding, child, retireReply } = fixture;
	const contender = await wire(socketPath());
	try {
		const beforeRoster = readFileSync(roster(), "utf8");
		const [{ sessionPath }] = JSON.parse(beforeRoster);
		const before = readFileSync(sessionPath, "utf8");
		child.emit("message", { type: "terminal_closed", bindingId: binding.bindingId });
		expect(await window.read()).toMatchObject({ type: "terminal_closed", bindingId: binding.bindingId });
		expect(fixture.retiring).toBe(true);
		contender.send(
			"attach",
			{ type: "attach", activeSessionId: binding.activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		// This reply follows the attach request on the same socket. No reservation may precede it.
		contender.send("barrier", { type: "list" });
		expect(await contender.read()).toMatchObject({ id: "barrier", success: true });
		if (state === "exited") child.disconnect();
		else retireReply(state === "used" ? false : { size: fixture.size });
		if (state === "unused") {
			expect(await contender.read()).toMatchObject({ id: "attach", success: false, code: "command_not_dispatched" });
		} else {
			const next = await nextWireWindow(contender);
			expect(next).toMatchObject({ activeSessionId: binding.activeSessionId });
			if (state === "used") {
				child.emit("message", { type: "terminal_closed", bindingId: next.bindingId });
				expect(await contender.read()).toMatchObject({ type: "terminal_closed", bindingId: next.bindingId });
				expect(fixture.retiring).toBe(false);
				expect(await request({ type: "list" })).toMatchObject({
					sessions: [{ activeSessionId: binding.activeSessionId, sessionPath }],
				});
				expect(readFileSync(sessionPath, "utf8")).toBe(before);
				expect(readFileSync(roster(), "utf8")).toBe(beforeRoster);
			}
		}
	} finally {
		retireReply(false);
		window.close();
		contender.close();
	}
});

it("an unused launch with a model still discards its draft", async () => {
	const fixture = await openDiscardFixture({ model: "fixture/other" });
	const { window, child, binding, retireReply } = fixture;
	const contender = await wire(socketPath());
	try {
		const { sessions } = (await request({ type: "list" })) as { sessions: { sessionPath: string }[] };
		const path = sessions[0]!.sessionPath;
		expect(existsSync(path)).toBe(true);
		child.emit("message", { type: "terminal_closed", bindingId: binding.bindingId });
		expect(await window.read()).toMatchObject({ type: "terminal_closed" });
		expect(fixture.retiring).toBe(true);
		contender.send(
			"attach",
			{ type: "attach", activeSessionId: binding.activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		contender.send("barrier", { type: "list" });
		expect(await contender.read()).toMatchObject({ id: "barrier", success: true });
		retireReply({ size: fixture.size });
		expect(await contender.read()).toMatchObject({ id: "attach", code: "command_not_dispatched" });
		expect(existsSync(path)).toBe(false);
	} finally {
		retireReply(false);
		window.close();
		contender.close();
	}
});

it.each([{ name: "kept" }, { input: { files: [], messages: ["initial text"] } }])(
	"AC-55: a named launch or one with input is not marked (%j)",
	async (options) => {
		const fixture = await openDiscardFixture(options);
		try {
			fixture.child.emit("message", { type: "terminal_closed", bindingId: fixture.binding.bindingId });
			expect(await fixture.window.read()).toMatchObject({ type: "terminal_closed" });
			expect(fixture.retiring).toBe(false);
		} finally {
			fixture.retireReply(false);
			fixture.window.close();
		}
	},
);

it("AC-55: restarting a marked worker keeps its transcript after the replacement window detaches", async () => {
	const fixture = await openDiscardFixture();
	const { window, child, binding, lastWorker } = fixture;
	const replacement = await wire(socketPath());
	try {
		const beforeRoster = readFileSync(roster(), "utf8");
		const [owner] = JSON.parse(beforeRoster);
		const before = readFileSync(owner.sessionPath, "utf8");
		await request({ type: "restart", activeSessionId: binding.activeSessionId });
		expect(await window.read()).toMatchObject({
			type: "terminal_closed",
			reason: expect.stringContaining("restarted"),
		});
		expect(lastWorker()).not.toBe(child);
		const attached = await attachWireWindow(
			replacement,
			binding.activeSessionId,
			workerLocationFrame(resolveLocations()),
		);
		lastWorker().emit("message", { type: "terminal_closed", bindingId: attached.bindingId });
		expect(await replacement.read()).toMatchObject({ type: "terminal_closed" });
		expect(fixture.retiring).toBe(false);
		expect(readFileSync(owner.sessionPath, "utf8")).toBe(before);
		expect(readFileSync(roster(), "utf8")).toBe(beforeRoster);
	} finally {
		fixture.retireReply(false);
		window.close();
		replacement.close();
	}
});

async function discardWorker(openSource: string) {
	const agent = join(dir, "extensions");
	mkdirSync(agent);
	writeFileSync(join(agent, "draft.js"), openSource);
	const channel = Object.assign(new EventEmitter(), {
		connected: true,
		send(frame: { id?: string; type?: string; bindingId?: string; sequence?: number }, done: () => void) {
			if (frame.type === "terminal_paint_end")
				queueMicrotask(() =>
					channel.emit("message", {
						type: "terminal_paint_flushed",
						bindingId: frame.bindingId,
						sequence: frame.sequence,
					}),
				);
			if (frame.type === undefined) channel.emit(`reply:${frame.id}`, frame);
			if (frame.type === "window_move") channel.emit("move", frame);
			done();
			return true;
		},
	});
	const running = serveWorker(channel);
	const descriptor = { activeSessionId: "draft", cwd: dir, sessionPath: join(dir, "draft.jsonl") };
	let next = 0;
	async function send(command: WorkerRequest["command"]) {
		const id = String(++next);
		const result = once(channel, `reply:${id}`);
		channel.emit("message", { id, command });
		return (await result)[0];
	}
	async function close() {
		channel.connected = false;
		channel.emit("disconnect");
		await running;
	}
	function capabilities(bindingId: string) {
		channel.emit("message", {
			type: "terminal_capabilities",
			bindingId,
			columns: 100,
			rows: 30,
			kittyProtocolActive: false,
			trueColor: true,
			hyperlinks: false,
			images: null,
		});
	}
	try {
		const open = send({
			type: "open",
			mode: "create",
			descriptor,
			windowBinding: "draft",
			sessionSetting: null,
			locations: resolveLocations(),
			launch: { cwd: dir, target: { type: "create" } },
		});
		capabilities("draft");
		expect(await open).toMatchObject({ success: true });
		expect(await send({ type: "activate_terminal", bindingId: "draft" })).toMatchObject({ success: true });
		return {
			send,
			close,
			descriptor,
			capabilities,
			moving: () => once(channel, "move"),
			type(text: string) {
				channel.emit("message", {
					type: "terminal_input",
					bindingId: "draft",
					bytes: [Buffer.from(text).toString("base64")],
				});
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}

it.each([
	"idle",
	"startup entry",
	"editor draft",
	"extension command",
	"extension shortcut",
	"terminal input listener",
	"custom editor key",
	"running Pi Bash hook",
	"job file",
])("AC-54/55: the worker's discard decision for %s", async (state) => {
	const worker = await discardWorker(`export default function (pi) {
			pi.on("session_start", () => { ${state === "startup entry" ? 'pi.appendEntry("startup-fixture");' : ""} });
			pi.registerCommand("draft-keep", { description: "Record use without a transcript entry", handler() {} });
			pi.registerShortcut("f8", { description: "Use the draft", handler() {} });
			${state === "terminal input listener" ? `pi.on("session_start", (_event, ctx) => ctx.ui.onTerminalInput(() => ({ consume: true })));` : ""}
			${
				state === "custom editor key"
					? `pi.on("session_start", (_event, ctx) => ctx.ui.setEditorComponent(() => ({
				getText: () => "", setText() {}, render: () => [""], invalidate() {}, handleInput() {},
			})));`
					: ""
			}
			${
				state === "running Pi Bash hook"
					? `pi.on("user_bash", () => new Promise(resolve => {
				process.emit("draft-test-bash", () => resolve({ result: { output: "", exitCode: 0, cancelled: false, truncated: false } }));
			}));`
					: ""
			}
		}`);
	const { send, descriptor, capabilities } = worker;
	const prompt = { type: "prompt" as const, activeSessionId: descriptor.activeSessionId, message: "/draft-keep" };
	let finishBash: (() => void) | undefined;
	try {
		if (state === "extension shortcut") worker.type("\x1b[19~");
		if (state === "terminal input listener" || state === "custom editor key") worker.type("x");
		if (state === "running Pi Bash hook") {
			const entered = once(process, "draft-test-bash");
			worker.type("!fixture");
			worker.type("\r");
			[finishBash] = await entered;
		}
		if (state === "editor draft") worker.type("unsent composer text");
		if (state === "extension command") expect(await send(prompt)).toMatchObject({ success: true });
		if (state === "job file") {
			mkdirSync(`${descriptor.sessionPath}.artifacts`);
			writeFileSync(`${descriptor.sessionPath}.artifacts/scheduled-jobs.json`, "unreadable job state");
		}
		await send({ type: "detach", bindingId: "draft" });
		const decision = await send({ type: "retire_if_unused", moved: false });
		if (state === "idle") {
			expect(decision).toMatchObject({ success: true, data: { size: lstatSync(descriptor.sessionPath).size } });
			expect(await send(prompt)).toMatchObject({ success: false, code: "command_not_dispatched" });
		} else {
			expect(decision).toMatchObject({ success: true, data: false });
			if (state === "startup entry")
				expect(readFileSync(descriptor.sessionPath, "utf8")).toContain("startup-fixture");
			expect(await send(prompt)).toMatchObject({ success: true });
			const attached = send({ type: "attach_terminal", bindingId: "kept" });
			capabilities("kept");
			expect(await attached).toMatchObject({ success: true });
		}
	} finally {
		finishBash?.();
		await worker.close();
	}
});

it.each([false, true])("AC-54: a moved draft differs from late source text (%s)", async (late) => {
	let setText: ((text: string) => void) | undefined;
	const bind = AgentSession.prototype.bindExtensions;
	const observe = vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementationOnce(async function (
		this: AgentSession,
		bindings,
	) {
		setText = bindings.uiContext?.setEditorText;
		await bind.call(this, bindings);
	});
	const worker = await discardWorker("export default function () {}");
	try {
		const move = worker.moving();
		worker.type("/new");
		worker.type("\r");
		await move;
		worker.type("parked draft");
		const { send } = worker;
		expect(await send({ type: "park_terminal", bindingId: "draft" })).toMatchObject({
			success: true,
			data: { text: "parked draft" },
		});
		if (late) {
			if (!setText) throw new Error("Missing editor setter");
			setText("parked draft with a late edit");
		}
		expect(await send({ type: "retire_if_unused", moved: true })).toMatchObject({
			success: true,
			data: late ? false : { size: expect.any(Number) },
		});
	} finally {
		observe.mockRestore();
		await worker.close();
	}
});

it.each(["marked", "saved", "imported"] as const)("AC-109: a failed open keeps the %s source bound", async (source) => {
	const target = transcript("failed-target");
	const targetBefore = readFileSync(target, "utf8");
	const fixture = await openDiscardFixture(
		{},
		(child, { id, command }) => {
			if (command.type !== "open" || command.descriptor.sessionPath !== target) return;
			child.emit("message", failure(id, new Error("fixture refused to open the target")));
			return true;
		},
		source === "marked" ? undefined : source,
	);
	const { window, binding, child } = fixture;
	try {
		const beforeRoster = readFileSync(roster(), "utf8");
		const [owner] = JSON.parse(beforeRoster);
		const before = readFileSync(owner.sessionPath, "utf8");
		const move = moveFrom(child, binding.bindingId, "failed-open", { type: "import", path: target });
		expect(await window.read()).toMatchObject({ type: "terminal_reserved", id: "failed-open" });
		expect(await window.read()).toMatchObject({ id: "failed-open", success: false });
		expect(await move).toMatchObject({ success: false, error: expect.stringContaining("fixture refused") });
		// The same binding can still ask its original worker to perform a session operation.
		expect(await moveFrom(child, binding.bindingId, "probe", { type: "switch", targetId: "absent" })).toMatchObject({
			success: false,
			error: expect.stringContaining("absent"),
		});
		expect(fixture.retiring).toBe(false);
		expect(readFileSync(owner.sessionPath, "utf8")).toBe(before);
		expect(readFileSync(target, "utf8")).toBe(targetBefore);
		expect(readFileSync(roster(), "utf8")).toBe(beforeRoster);
		if (source !== "marked") {
			child.emit("message", { type: "terminal_closed", bindingId: binding.bindingId });
			expect(await window.read()).toMatchObject({ type: "terminal_closed" });
			expect(fixture.retiring).toBe(false);
			expect(readFileSync(owner.sessionPath, "utf8")).toBe(before);
			expect(readFileSync(roster(), "utf8")).toBe(beforeRoster);
		}
	} finally {
		fixture.retireReply(false);
		window.close();
	}
});

it.each([false, true])("AC-131: a failed move never discards an unused source (window closes: %s)", async (closes) => {
	const parked = Promise.withResolvers<void>();
	const fixture = await openDiscardFixture({}, (child, { id, command }) => {
		if (command.type !== (closes ? "park_terminal" : "before_switch")) return;
		if (closes) parked.resolve();
		else
			child.emit("message", {
				id,
				success: false,
				code: "session_change_cancelled",
				error: "held move refused",
			});
		return true;
	});
	const { window, binding, child, retireReply } = fixture;
	try {
		const [owner] = JSON.parse(readFileSync(roster(), "utf8"));
		const before = readFileSync(owner.sessionPath, "utf8");
		if (closes) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const move = moveFrom(child, binding.bindingId, "move", { type: "new" });
		if (closes) {
			await parked.promise;
			expect(await window.read()).toMatchObject({ type: "terminal_reserved" });
			await vi.advanceTimersByTimeAsync(60_000);
			expect(await window.read()).toMatchObject({
				type: "terminal_closed",
				reason: expect.stringContaining("finish parking"),
			});
		}
		expect(await move).toMatchObject({ success: false });
		if (!closes)
			expect(await moveFrom(child, binding.bindingId, "again", { type: "new" })).toMatchObject({
				code: "session_change_cancelled",
			});
		expect(fixture.retiring).toBe(false);
		const status = await request({ type: "list" });
		expect(status).toMatchObject({
			sessions: [
				expect.objectContaining({ activeSessionId: binding.activeSessionId }),
				...(closes ? [expect.any(Object)] : []),
			],
		});
		expect(JSON.parse(readFileSync(roster(), "utf8"))[0]).toEqual(owner);
		expect(readFileSync(owner.sessionPath, "utf8")).toBe(before);
	} finally {
		retireReply(false);
		window.close();
	}
});

it.each([true, false])(
	"AC-55: admission keeps a draft even after the unwritten queue is empty (%s)",
	async (admitted) => {
		const controller = new DaemonInput();
		controller.bind({
			busy: () => false,
			transcript: () => [],
			append: () => {},
			inject: async () => {},
			run: async () => false,
		});
		const draft = { type: "user", text: "held text", behavior: "followUp" } as const;
		if (admitted) {
			controller.suspend("user-stop");
			const ticket = controller.admit(draft);
			expect(await ticket.accepted).toBe("queued");
			expect(controller.restoreWindowInput(() => {})).toBe(1);
			await ticket.completed;
		}
		expect(controller.fenceUnused()).toBe(!admitted);
		if (!admitted) {
			try {
				expect(() => controller.admit(draft)).toThrow("Session input is suspended");
			} finally {
				controller.suspend("dispose");
			}
		}
	},
);

it("AC-54: losing an unused native launch removes its file and saved roster row", async () => {
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ agentMessageTransport: "native" }));
	const removed = Promise.withResolvers<void>();
	const write = storage.writeAtomic;
	const observe = vi.spyOn(storage, "writeAtomic").mockImplementation((path, contents, ...rest) => {
		write(path, contents, ...rest);
		if (path === roster() && contents === "[]") removed.resolve();
	});
	const reached = Promise.withResolvers<void>();
	let release: (() => void) | undefined;
	await start(() => {
		const child = fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], { execArgv: [] });
		const send = child.send.bind(child);
		vi.spyOn(child, "send").mockImplementation((frame, ...args) => {
			if ((frame as WorkerRequest).command?.type !== "retire_if_unused") return send(frame, ...args);
			release = () => {
				send(frame, ...args);
			};
			reached.resolve();
			return true;
		});
		return child;
	});
	const window = await wire(socketPath());
	const contender = await wire(socketPath());
	try {
		sendLaunch(window, { type: "create" });
		const { activeSessionId } = await nextWireWindow(window);
		const {
			sessions: [{ sessionPath }],
		} = (await request({ type: "list" })) as { sessions: Descriptor[] };
		expect(existsSync(sessionPath)).toBe(true);
		await window.end();
		await reached.promise;
		contender.send(
			"attach",
			{ type: "attach", activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		contender.send("barrier", { type: "list" });
		expect(await contender.read()).toMatchObject({ id: "barrier", success: true });
		release?.();
		release = undefined;
		expect(await contender.read()).toMatchObject({ id: "attach", success: false, code: "command_not_dispatched" });
		await removed.promise;
		expect(existsSync(sessionPath)).toBe(false);
		expect(readFileSync(roster(), "utf8")).not.toContain(activeSessionId);
		expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
	} finally {
		release?.();
		window.close();
		contender.close();
		observe.mockRestore();
	}
});

it.each(["closed", "moved", "partial proof", "deprovision failed"])("AC-54: Cotal draft cleanup: %s", async (state) => {
	const transport = vi.spyOn(cotal, "selectMessageTransport").mockReturnValue({
		kind: "cotal",
		meshRoot: dir,
		config: { space: "fixture", server: "nats://127.0.0.1:1" },
		followUp: false,
	});
	const deprovision = vi.spyOn(
		cotal.CotalMesh.prototype as unknown as { deprovision(): Promise<void> },
		"deprovision",
	);
	if (state === "deprovision failed") deprovision.mockRejectedValue(new Error("deprovision refused"));
	else deprovision.mockResolvedValue(undefined);
	const cleaned = Promise.withResolvers<void>();
	const remove = cotal.CotalMesh.prototype.deleteOwnedRoot;
	const observe = vi.spyOn(cotal.CotalMesh.prototype, "deleteOwnedRoot").mockImplementation(async function (
		this: cotal.CotalMesh,
		...args
	) {
		try {
			await remove.apply(this, args);
		} finally {
			cleaned.resolve();
		}
	});
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const fixture = await openDiscardFixture();
	const { window, child, binding, retireReply } = fixture;
	const targetPath = state === "moved" ? transcript("move-target") : undefined;
	try {
		const {
			sessions: [{ sessionPath }],
		} = (await request({ type: "list" })) as { sessions: Descriptor[] };
		const principal = `U${"A".repeat(55)}`;
		const record = join(dir, "enrollments", `${binding.sessionId}.json`);
		const directory = join(dir, "directory", `${binding.sessionId}.json`);
		mkdirSync(dirname(record));
		mkdirSync(dirname(directory));
		writeFileSync(
			record,
			JSON.stringify({
				sessionId: binding.sessionId,
				sessionFile: sessionPath,
				identity: { id: principal, seed: "fixture" },
				lifecycleUid: "a".repeat(26),
				allowSubscribe: [],
			}),
			{ mode: 0o600 },
		);
		if (state !== "partial proof")
			writeFileSync(
				directory,
				JSON.stringify({
					sessionId: binding.sessionId,
					principal: `local.${principal}`,
					homeSocket: socketPath(),
				}),
			);
		const targetBefore = targetPath && readFileSync(targetPath, "utf8");
		if (targetPath) {
			const target = (await request({ type: "create", cwd: dir, sessionPath: targetPath })) as Descriptor;
			const moved = moveFrom(child, binding.bindingId, "move", {
				type: "switch",
				targetId: target.activeSessionId,
			});
			await finishWireMove(window, "move", "move-target");
			await moved;
		} else {
			child.emit("message", { type: "terminal_closed", bindingId: binding.bindingId });
			expect(await window.read()).toMatchObject({ type: "terminal_closed" });
		}
		if (state === "partial proof") {
			expect(fixture.retiring).toBe(false);
			expect(existsSync(sessionPath)).toBe(true);
			expect(existsSync(record)).toBe(true);
		} else {
			expect(fixture.retiringAfterMove).toBe(state === "moved");
			retireReply({ size: fixture.size });
			await cleaned.promise;
			expect(existsSync(sessionPath)).toBe(false);
			expect([existsSync(record), existsSync(directory)]).toEqual(Array(2).fill(state === "deprovision failed"));
			if (state === "deprovision failed") {
				await expect(
					request({ type: "prompt", activeSessionId: binding.activeSessionId, message: "unavailable" }),
				).rejects.toThrow("Session is not available");
				expect(readFileSync(roster(), "utf8")).toContain(binding.activeSessionId);
				expect(log).toHaveBeenCalledWith(expect.stringContaining("broker deprovision"));
			} else if (targetPath) {
				expect(await request({ type: "list" })).toMatchObject({ sessions: [{ sessionPath: targetPath }] });
				expect(JSON.parse(readFileSync(roster(), "utf8"))).toMatchObject([{ sessionPath: targetPath }]);
				expect(readFileSync(targetPath, "utf8")).toBe(targetBefore);
			} else expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
		}
	} finally {
		retireReply(false);
		window.close();
		observe.mockRestore();
		deprovision.mockRestore();
		transport.mockRestore();
		log.mockRestore();
	}
});

it.each(["same file", "same exact ID", "detached winner"])(
	"AC-51: launch reserves one worker for the %s",
	async (kind) => {
		const target =
			kind !== "same exact ID"
				? { type: "open", path: transcript("shared"), sessionId: "shared" }
				: { type: "create", sessionId: "shared" };
		const held = Promise.withResolvers<{ child: ChildProcess; frame: WorkerRequest }>();
		const launch = vi.fn(() =>
			childFor((child, frame) => {
				if (frame.command.type !== "open") return;
				held.resolve({ child, frame });
				return true;
			}),
		);
		await start(launch);
		const winner = await wire(socketPath());
		const other = await wire(socketPath());
		let finish: (() => void) | undefined;
		try {
			sendLaunch(winner, target);
			const reserved = await winner.read();
			expect(reserved).toMatchObject({ type: "terminal_reserved" });
			const { child, frame } = await held.promise;
			if (frame.command.type !== "open") throw new Error("Fixture did not hold open");
			const { descriptor } = frame.command;
			finish = () =>
				child.emit("message", {
					id: frame.id,
					success: true,
					data: { opened: true, endpoint: { activeSessionId: descriptor.activeSessionId, sessionId: "shared" } },
				});
			if (kind === "detached winner") {
				await winner.end();
				sendLaunch(other, target);
				finish();
				finish = undefined;
				expect(await nextWireWindow(other)).toMatchObject({
					activeSessionId: descriptor.activeSessionId,
					sessionId: "shared",
				});
			} else {
				sendLaunch(other, target);
				expect(await other.read()).toMatchObject({ id: "launch", success: false, code: "session_already_active" });
				finish();
				finish = undefined;
				expect(await winner.read()).toMatchObject({ id: "launch", success: true, data: { sessionId: "shared" } });
			}
			expect(launch).toHaveBeenCalledTimes(1);
		} finally {
			finish?.();
			winner.close();
			other.close();
		}
	},
);

it("AC-53: launch refuses a blank name before reserving a window or opening a transcript", async () => {
	const launch = vi.fn(() => sessionChild());
	await start(launch);
	const client = await wire(socketPath());
	try {
		const path = join(dir, "unopened.jsonl");
		sendLaunch(client, { type: "create", path }, { name: " \r\n " });
		expect(await client.read()).toEqual({
			id: "launch",
			success: false,
			code: "invalid_command",
			error: "--name requires a non-empty value",
		});
		expect(launch).not.toHaveBeenCalled();
		expect(existsSync(path)).toBe(false);
	} finally {
		client.close();
	}
});

it("AC-53: launch preserves the header but drops custody when the worker fails after writing", async () => {
	const path = join(dir, "late.jsonl");
	const header = `${JSON.stringify({ type: "session", id: "late", cwd: dir })}\n`;
	const child = childFor((worker, { id, command }) => {
		if (command.type !== "open") return;
		writeFileSync(command.descriptor.sessionPath, header);
		worker.emit("message", failure(id, new Error("after writing fixture header")));
		return true;
	});
	await start(() => child);
	const client = await wire(socketPath());
	try {
		sendLaunch(client, { type: "create", path, sessionId: "late" });
		expect(await client.read()).toMatchObject({ type: "terminal_reserved" });
		expect(await client.read()).toMatchObject({
			id: "launch",
			success: false,
			error: "after writing fixture header",
		});
		expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
		expect(existsSync(roster())).toBe(false);
		expect(child.connected).toBe(false);
		expect(readFileSync(path, "utf8")).toBe(header);
	} finally {
		client.close();
	}
});

it("AC-53: launch keeps the worker after socket loss during the successful roster save", async () => {
	const path = transcript("saved");
	const child = sessionChild();
	await start(() => child);
	let serverSocket: Socket | undefined;
	const emit = Server.prototype.emit;
	const observeConnection = vi.spyOn(Server.prototype as EventEmitter, "emit").mockImplementation(function (
		this: Server,
		event,
		...args
	) {
		if (event === "connection" && args[0] instanceof Socket) serverSocket = args[0];
		return Reflect.apply(emit, this, [event, ...args]);
	});
	const saved = Promise.withResolvers<void>();
	const write = storage.writeAtomic;
	const observeSave = vi.spyOn(storage, "writeAtomic").mockImplementationOnce((path, data) => {
		write(path, data);
		expect(path).toBe(roster());
		if (!serverSocket) throw new Error("Missing window socket at roster save");
		serverSocket.destroy();
		saved.resolve();
	});
	const client = await wire(socketPath());
	try {
		sendLaunch(client, { type: "open", path, sessionId: "saved" });
		const reservation = await client.read();
		expect(reservation).toMatchObject({ type: "terminal_reserved" });
		await saved.promise;
		await expect(client.read()).rejects.toThrow("Socket closed before reply");
		expect(await request({ type: "list" })).toMatchObject({ sessions: [{ sessionPath: path, state: "running" }] });
		expect(JSON.parse(readFileSync(roster(), "utf8"))).toMatchObject([{ sessionPath: path }]);
		expect(child.connected).toBe(true);
	} finally {
		observeConnection.mockRestore();
		observeSave.mockRestore();
		client.close();
	}
});

it("AC-97: launch refuses a selected path redirected to a different file with the same ID", async () => {
	const launch = vi.fn(() => sessionChild());
	await start(launch);
	const path = transcript("selected");
	const original = readFileSync(path, "utf8");
	const other = join(dir, "other.jsonl");
	writeFileSync(other, original);
	rmSync(path);
	symlinkSync(other, path);
	const client = await wire(socketPath());
	try {
		sendLaunch(client, { type: "open", path, sessionId: "selected" });
		expect(await client.read()).toMatchObject({ success: false, code: "location_mismatch" });
		expect(launch).not.toHaveBeenCalled();
		expect(readFileSync(other, "utf8")).toBe(original);
	} finally {
		client.close();
	}
});

it("AC-43: a launch refuses an occupied roster name without applying resident options", async () => {
	let applications = 0;
	await start(() =>
		sessionChild((_, { command }) => {
			if (command.type === "apply_launch_options") applications++;
		}),
	);
	const path = transcript("target");
	await openTranscript(path);
	await request({ type: "create", cwd: dir, sessionPath: transcript("other"), name: "Taken" });
	const client = await wire(socketPath());
	try {
		sendLaunch(
			client,
			{ type: "open", path, sessionId: "target" },
			{ name: "taken", model: "other", thinking: "high" },
		);
		expect(await client.read()).toMatchObject({ success: false, code: "session_name_in_use" });
		expect(applications).toBe(0);
	} finally {
		client.close();
	}
});

it.each(["before options", "after options"])(
	"AC-53: launch window loss %s preserves the right state",
	async (point) => {
		const paused = Promise.withResolvers<() => void>();
		const detached = Promise.withResolvers<void>();
		const pauseAt = point === "before options" ? "attach_terminal" : "apply_launch_options";
		let applications = 0;
		const path = transcript("target");
		const child = sessionChild((worker, { id, command }) => {
			if (command.type === "detach") detached.resolve();
			if (command.type === "apply_launch_options" && command.check) return;
			if (command.type === "apply_launch_options") {
				applications++;
				writeFileSync(path, "applied", { flag: "a" });
			}
			if (command.type !== pauseAt) return;
			paused.resolve(() => worker.emit("message", { id, success: true, data: { trusted: false } }));
			return true;
		});
		await start(() => child);
		await openTranscript(path);
		const client = await wire(socketPath());
		let resume: (() => void) | undefined;
		try {
			sendLaunch(client, { type: "open", path, sessionId: "target" }, { model: "other" });
			expect(await client.read()).toMatchObject({ type: "terminal_reserved" });
			resume = await paused.promise;
			await client.end();
			await detached.promise;
			resume();
			resume = undefined;
			expect(await request({ type: "list" })).toMatchObject({ sessions: [{ sessionPath: path, state: "running" }] });
			expect(applications).toBe(point === "before options" ? 0 : 1);
			expect(readFileSync(path, "utf8").endsWith("applied")).toBe(point === "after options");
		} finally {
			resume?.();
			client.close();
		}
	},
);

it("a launch lost while checking options never attaches or writes", async () => {
	const validation = Promise.withResolvers<() => void>();
	const effects: string[] = [];
	const child = sessionChild((worker, { id, command }) => {
		if (command.type === "apply_launch_options" && command.check) {
			validation.resolve(() => worker.emit("message", { id, success: true, data: { trusted: false } }));
			return true;
		}
		if (command.type === "attach_terminal" || command.type === "apply_launch_options") effects.push(command.type);
	});
	await start(() => child);
	const path = transcript("target");
	const before = readFileSync(path, "utf8");
	await openTranscript(path);
	const client = await wire(socketPath());
	try {
		sendLaunch(client, { type: "open", path, sessionId: "target" }, { thinking: "high" });
		const ready = await Promise.race([validation.promise, client.read()]);
		expect(ready).toEqual(expect.any(Function));
		await client.end();
		(ready as () => void)();
		await request({ type: "list" });
		expect(effects).toEqual([]);
		expect(readFileSync(path, "utf8")).toBe(before);
	} finally {
		client.close();
	}
});

it("a launch names the different hosting folder and attach ID", async () => {
	await start(() => sessionChild());
	const path = transcript("target");
	const before = readFileSync(path, "utf8");
	const cwd = join(dir, "hosting");
	mkdirSync(cwd);
	const root = (await request({ type: "create", cwd, sessionPath: path })) as Descriptor;
	const rosterBefore = await request({ type: "list" });
	const client = await wire(socketPath());
	try {
		sendLaunch(client, { type: "open", path, sessionId: "target" }, { model: "other" });
		const refusal = await client.read();
		expect(refusal).toMatchObject({ success: false, code: "location_mismatch", error: expect.stringContaining(cwd) });
		expect(refusal).toMatchObject({
			error: expect.stringContaining(`pi-agent daemon attach ${root.activeSessionId}`),
		});
		expect(await request({ type: "list" })).toEqual(rosterBefore);
		expect(readFileSync(path, "utf8")).toBe(before);
	} finally {
		client.close();
	}
});

it.each(["another root", "this parked root"] as const)(
	"launch a stopped root with an ID registered to %s",
	async (owner) => {
		writeRoster(["a"]);
		const path = join(dir, "a");
		const before = `${JSON.stringify({ type: "session", id: "mesh-a", cwd: dir })}\n`;
		writeFileSync(path, before);
		const endpoint = { sessionId: "mesh-a", activeSessionId: "a", runtimeKind: "top-level" } as const;
		const tried = Promise.withResolvers<void>();
		const transport = vi.spyOn(cotal, "selectMessageTransport").mockReturnValue({
			kind: "cotal",
			meshRoot: dir,
			config: { space: "fixture", server: "nats://127.0.0.1:1" },
			followUp: false,
		});
		const enrolled = vi.spyOn(cotal.CotalMesh.prototype, "enrolledRoot").mockImplementation(() => {
			tried.resolve();
			return owner === "this parked root" ? { endpoint, path } : undefined;
		});
		const register = vi.spyOn(cotal.CotalMesh.prototype, "register").mockResolvedValue();
		const active = vi.spyOn(cotal.CotalMesh.prototype, "hasRegistration").mockImplementation((id) => id === "mesh-a");
		const launch = vi
			.fn(() => sessionChild())
			.mockReturnValueOnce(
				childFor((worker, { id, command }) => {
					if (command.type !== "open") return;
					worker.emit("message", {
						id,
						success: false,
						code: "session_already_active",
						error: "startup writer busy",
					});
					return true;
				}),
			);
		try {
			await start(launch);
			await tried.promise;
			const client = await wire(socketPath());
			try {
				sendLaunch(client, { type: "open", path, sessionId: "mesh-a" });
				if (owner === "another root") {
					expect(await client.read()).toMatchObject({ success: false, code: "session_already_active" });
					expect(launch).toHaveBeenCalledTimes(1);
				} else {
					expect(await nextWireWindow(client)).toMatchObject({ activeSessionId: "a", sessionId: "mesh-a" });
					expect(register).toHaveBeenCalledWith(
						expect.objectContaining({ endpoint }),
						expect.anything(),
						expect.any(Function),
					);
					expect(launch).toHaveBeenCalledTimes(2);
				}
				expect(readFileSync(path, "utf8")).toBe(before);
			} finally {
				client.close();
			}
		} finally {
			active.mockRestore();
			register.mockRestore();
			enrolled.mockRestore();
			transport.mockRestore();
		}
	},
);

it("AC-73: launch reports only its own mesh failure and refuses an already registered exact ID", async () => {
	const meshRoot = join(dir, "mesh");
	const transport = vi.spyOn(cotal, "selectMessageTransport").mockReturnValue({
		kind: "cotal",
		meshRoot,
		config: { space: "fixture", server: "nats://127.0.0.1:1" },
		followUp: false,
	});
	const activation = new Map<string, string[]>();
	const launch = vi.fn(() => {
		let sessionId: string;
		return childFor((child, { id, command }) => {
			if (command.type === "activate_terminal") activation.set(sessionId, command.notices ?? []);
			if (command.type !== "open") return;
			const { activeSessionId, sessionPath: path } = command.descriptor;
			sessionId = command.launch?.target.sessionId ?? "first";
			if (command.mode === "create")
				writeFileSync(path, `${JSON.stringify({ type: "session", id: sessionId, cwd: dir })}\n`);
			const endpoint = { activeSessionId, sessionId, runtimeKind: "top-level" };
			child.once("family-result", (reply) => {
				child.emit(
					"message",
					reply.success ? { id, success: true, data: { opened: true, endpoint } } : { ...reply, id },
				);
			});
			child.emit("message", { type: "mesh_register", id: "register", session: { endpoint, path } });
			return true;
		});
	});
	try {
		await start(launch);
		const first = transcript("first");
		writeFileSync(
			first,
			`${readFileSync(first, "utf8")
				.trimEnd()
				.padEnd(64 * 1024)}\n`,
		);
		await openTranscript(first);
		expect(await request({ type: "list", status: true })).toMatchObject({
			meshError: "Enrollment transcript identity mismatch",
		});
		const next = transcript("next");
		writeFileSync(next, `\n${readFileSync(next, "utf8")}`);
		const client = await wire(socketPath());
		const duplicate = await wire(socketPath());
		try {
			sendLaunch(client, { type: "open", path: next, sessionId: "next" });
			expect(await nextWireWindow(client)).toMatchObject({ sessionId: "next" });
			expect(activation.get("next")).toEqual([expect.stringMatching(/Unexpected end of JSON/)]);
			const path = join(dir, "duplicate.jsonl");
			sendLaunch(duplicate, { type: "create", path, sessionId: "first" });
			expect(await duplicate.read()).toMatchObject({
				success: false,
				code: "session_already_active",
				error: expect.stringContaining("already registered in this daemon"),
			});
			expect(existsSync(path)).toBe(false);
			expect(existsSync(join(meshRoot, "enrollments", "first.json"))).toBe(false);
			expect(launch).toHaveBeenCalledTimes(2);

			mkdirSync(join(meshRoot, "enrollments"), { recursive: true });
			const enrollment = join(meshRoot, "enrollments", "foreign.json");
			const foreign = JSON.stringify({
				sessionId: "foreign",
				sessionFile: transcript("other-folder"),
				identity: { id: `U${"A".repeat(55)}`, seed: "unused" },
				lifecycleUid: "fixture",
				allowSubscribe: [],
			});
			writeFileSync(enrollment, foreign, { mode: 0o600 });
			const fresh = await wire(socketPath());
			try {
				sendLaunch(fresh, { type: "create", path: join(dir, "foreign-local.jsonl"), sessionId: "foreign" });
				expect(await nextWireWindow(fresh)).toMatchObject({ sessionId: "foreign" });
				expect(activation.get("foreign")).toEqual(["Enrollment belongs to a different transcript"]);
				expect(readFileSync(enrollment, "utf8")).toBe(foreign);
			} finally {
				fresh.close();
			}
		} finally {
			client.close();
			duplicate.close();
		}
	} finally {
		transport.mockRestore();
	}
});

function relayChild(
	receive?: (frame: { bindingId: string; bytes: string }) => void,
	command?: Receive,
	geometry?: (frame: object) => void,
) {
	const child = sessionChild(command);
	const send = child.send.bind(child);
	vi.spyOn(child, "send").mockImplementation((frame, ...args) => {
		if (typeof frame === "object" && frame !== null && "type" in frame && frame.type === "terminal_input") {
			const { bindingId, bytes: events } = frame as unknown as { bindingId: string; bytes: string[] };
			for (const event of events) {
				receive?.({ bindingId, bytes: event });
				const bytes = event.length > 16 * 1024 ? "bGFyZ2UtcGFzdGU=" : event;
				queueMicrotask(() => child.emit("message", { type: "terminal_output", bindingId, bytes }));
			}
			const done = args.at(-1);
			if (typeof done === "function") queueMicrotask(() => done(null));
			return true;
		}
		if (
			typeof frame === "object" &&
			frame !== null &&
			"type" in frame &&
			(frame.type === "terminal_resize" ||
				frame.type === "terminal_capabilities" ||
				frame.type === "terminal_question_seen")
		) {
			geometry?.(frame);
			const done = args.at(-1);
			if (typeof done === "function") queueMicrotask(() => done(null));
			return true;
		}
		return send(frame);
	});
	return child;
}

it.each(["shown", "unacknowledged", "none"] as const)(
	"applies the open budget to a %s startup question",
	async (question) => {
		const opened = Promise.withResolvers<{ child: ChildProcess; id: string; bindingId: string }>();
		await start(() =>
			childFor((child, { id, command }) => {
				if (!command) return true; // Terminal profile and question acknowledgment are not IPC requests.
				if (command.type !== "open") return false;
				opened.resolve({ child, id, bindingId: command.windowBinding! });
				return true;
			}),
		);
		const client = await wire(socketPath());
		try {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			client.send(
				"window",
				{ type: "create", cwd: dir, window: true },
				["attach"],
				workerLocationFrame(resolveLocations()),
			);
			const reserved = (await client.read()) as { type: string; bindingId: string; activeSessionId: string };
			expect(reserved).toMatchObject({ type: "terminal_reserved", id: "window" });
			const { child, id, bindingId } = await opened.promise;
			expect(bindingId).toBe(reserved.bindingId);
			await vi.advanceTimersByTimeAsync(10_000);
			if (question !== "none") {
				const frame = { type: "terminal_question", bindingId, shown: true, sequence: 1 };
				child.emit("message", frame);
				expect(await client.read()).toEqual(frame);
			}
			if (question === "shown") {
				client.sendFrame({ type: "terminal_question_seen", bindingId, sequence: 1 });
				client.send("before", { type: "list" });
				expect(await client.read()).toMatchObject({ id: "before", success: false });
				await vi.advanceTimersByTimeAsync(65_000);
				client.send("still-opening", { type: "list" });
				expect(await client.read()).toMatchObject({ id: "still-opening", success: false });
				const clear = { type: "terminal_question", bindingId, shown: false, sequence: 2 };
				child.emit("message", clear);
				expect(await client.read()).toEqual(clear);
				await vi.advanceTimersByTimeAsync(49_999);
				client.send("time-left", { type: "list" });
				expect(await client.read()).toMatchObject({ id: "time-left", success: false });
				await vi.advanceTimersByTimeAsync(1);
			} else await vi.advanceTimersByTimeAsync(50_000);
			expect(await client.read()).toMatchObject({
				id: "window",
				success: false,
				code: "worker_timeout",
				error: "Worker did not open",
			});
			expect(child.connected).toBe(false);
			// Late IPC cannot resurrect a reservation or publish a row.
			child.emit("message", { id, success: true, data: {} });
			expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
		} finally {
			client.close();
			vi.useRealTimers();
		}
	},
);

it("relays ordered terminal bytes and refuses oversized input without dropping the current window", async () => {
	const admitted: string[] = [];
	const worker = relayChild(({ bytes }) => admitted.push(bytes));
	await start(() => worker);
	const root = await openTranscript(transcript("relay"));
	const client = await wire(socketPath());
	const competing = await wire(socketPath());
	try {
		const bindingId = await bind(client, root, "relay");
		competing.send(
			"occupied",
			{ type: "attach", activeSessionId: root.activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		expect(await competing.read()).toMatchObject({ id: "occupied", code: "session_already_active" });
		const input = (bytes: string) => ({ type: "terminal_input", bindingId, bytes: [bytes] });
		const encoded = (input: string) => Buffer.from(input).toString("base64");
		const keys = [encoded("α\x1b[200~β"), encoded("💡\x1b[201~"), encoded("\x1b[13u")];
		for (const bytes of keys) client.sendFrame(input(bytes));
		for (const bytes of keys) expect(await client.read()).toEqual({ type: "terminal_output", bindingId, bytes });
		const paste = (length: number) => encoded(`\x1b[200~${"x".repeat(length - 12)}\x1b[201~`);
		const atLimit = paste(1024 * 1024);
		client.sendFrame(input(atLimit));
		expect(await client.read()).toEqual({ type: "terminal_output", bindingId, bytes: encoded("large-paste") });
		client.sendFrame(input(paste(1024 * 1024 + 1)));
		expect(await client.read()).toMatchObject({
			type: "terminal_notice",
			bindingId,
			code: "terminal_input_too_large",
		});
		client.sendFrame(input(keys[0]!));
		expect(await client.read()).toEqual({ type: "terminal_output", bindingId, bytes: keys[0] });
		expect(admitted).toEqual([...keys, atLimit, keys[0]]);
	} finally {
		competing.close();
		client.close();
	}
});

it("rejects a second attach on a bound connection before opening a stopped root", async () => {
	const launch = vi.fn(() => sessionChild());
	await start(launch);
	const source = await openTranscript(transcript("source"));
	const stopped = await openTranscript(transcript("stopped"));
	launch.mock.results[1]!.value.disconnect();
	const client = await wire(socketPath());
	try {
		await bind(client, source, "source");
		const before = await request({ type: "list" });
		client.send(
			"duplicate",
			{ type: "attach", activeSessionId: stopped.activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		expect(await client.read()).toMatchObject({ id: "duplicate", success: false, code: "session_already_active" });
		expect.soft(launch).toHaveBeenCalledTimes(2);
		expect(await request({ type: "list" })).toEqual(before);
	} finally {
		client.close();
	}
});

it("attaches after joining a prompt reopening the stopped root during mesh close", async () => {
	const transport = vi.spyOn(cotal, "selectMessageTransport").mockReturnValue({
		kind: "cotal",
		meshRoot: dir,
		config: { space: "test", server: "nats://127.0.0.1:1" },
		followUp: false,
	});
	const held = Promise.withResolvers<void>();
	const close = vi
		.spyOn(cotal.CotalMesh.prototype, "close")
		.mockResolvedValue(undefined)
		.mockReturnValueOnce(held.promise);
	const launch = vi.fn(() => sessionChild());
	let client: Awaited<ReturnType<typeof wire>> | undefined;
	try {
		await start(launch);
		const { activeSessionId } = await openTranscript(transcript("joined"));
		launch.mock.results[0]!.value.disconnect();
		client = await wire(socketPath());
		const locations = workerLocationFrame(resolveLocations());
		client.send("prompt", { type: "prompt", activeSessionId, message: "open first" }, undefined, locations);
		client.send("attach", { type: "attach", activeSessionId, window: true }, ["attach"], locations);
		client.send("ordered", { type: "list" });
		expect(await client.read()).toMatchObject({ id: "ordered", success: true });
		expect(launch).toHaveBeenCalledTimes(1);
		held.resolve();
		let attached: unknown, prompt: unknown;
		while (!attached || !prompt) {
			const frame = (await client.read()) as { type?: string; id: string; bindingId: string };
			if (frame.type === "terminal_reserved") {
				client.sendFrame({
					type: "terminal_capabilities",
					bindingId: frame.bindingId,
					columns: 80,
					rows: 24,
					kittyProtocolActive: false,
					trueColor: false,
					hyperlinks: false,
					images: null,
				});
			} else if (frame.id === "prompt") prompt = frame;
			else if (frame.id === "attach") attached = frame;
			else throw new Error(`Unexpected frame: ${JSON.stringify(frame)}`);
		}
		expect(prompt).toMatchObject({ id: "prompt", success: true });
		expect(attached).toMatchObject({ id: "attach", success: true, data: { activeSessionId, sessionId: "joined" } });
		expect(launch).toHaveBeenCalledTimes(2);
	} finally {
		held.resolve();
		client?.close();
		close.mockRestore();
		transport.mockRestore();
	}
});

it.for(["switch", "rename"] as const)(
	"uses the established window locations for %s after settings change",
	async (operation, ctx) => {
		const settings = join(dir, "selected.json");
		vi.stubEnv(`${ENV_PREFIX}_SETTINGS_FILE`, settings);
		ctx.onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		writeFileSync(settings, JSON.stringify({ sessionDir: join(dir, "original") }));
		const launch = vi.fn(() => sessionChild());
		await start(launch);
		const source = await openTranscript(transcript("source"));
		const target = await openTranscript(transcript("target"));
		const client = await wire(socketPath());
		try {
			const bindingId = await bind(client, source, "source");
			writeFileSync(settings, operation === "rename" ? "{" : JSON.stringify({ sessionDir: join(dir, "changed") }));
			const moved = moveFrom(
				launch.mock.results[0]!.value,
				bindingId,
				"operation",
				operation === "switch"
					? { type: "switch", targetId: target.activeSessionId }
					: { type: "rename", name: "renamed" },
			);
			if (operation === "switch") {
				await Promise.all([
					finishWireMove(client, "operation", "target"),
					moved.then((frame) => {
						expect(frame).toMatchObject({ success: true });
					}),
				]);
			}
			expect(await moved).toMatchObject({ success: true });
		} finally {
			client.close();
		}
	},
);

it("pauses the move open budget for the shown target question and drops retired source keys after commit", async () => {
	const admitted: string[] = [];
	const targetOpen = Promise.withResolvers<{ child: ChildProcess; id: string; activeSessionId: string }>();
	const first = relayChild(undefined, (child, { id, command }) => {
		if (command?.type !== "park_terminal") return false;
		child.emit("message", { id, success: true, data: { text: "", images: [] } });
		return true;
	});
	const target = relayChild(
		({ bytes }) => admitted.push(bytes),
		(child, { id, command }) => {
			if (command?.type !== "open") return false;
			targetOpen.resolve({ child, id, activeSessionId: command.descriptor.activeSessionId });
			return true;
		},
	);
	const workers = [first, target];
	await start(() => workers.shift()!);
	const source = await openTranscript(transcript("old"));
	const client = await wire(socketPath());
	try {
		client.send(
			"attach",
			{ type: "attach", activeSessionId: source.activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		const { bindingId } = (await client.read()) as { bindingId: string };
		expect(await client.read()).toMatchObject({ id: "attach", success: true, data: { bindingId } });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		first.emit("message", { id: "move", type: "window_move", bindingId, operation: { type: "new" } });
		const reservation = (await client.read()) as { bindingId: string; activeSessionId: string };
		expect(reservation).toMatchObject({ id: "move", type: "terminal_reserved" });
		const pending = await targetOpen.promise;
		const current = reservation.bindingId;
		expect(current).not.toBe(bindingId);
		await vi.advanceTimersByTimeAsync(10_000);
		client.sendFrame({ type: "terminal_input", bindingId: current, bytes: ["eA=="] });
		const shown = { type: "terminal_question", bindingId: current, shown: true, sequence: 1 };
		target.emit("message", shown);
		expect(await client.read()).toEqual(shown);
		client.sendFrame({ type: "terminal_question_seen", bindingId: current, sequence: 1 });
		client.send("barrier", { type: "list" });
		expect(await client.read()).toMatchObject({ id: "barrier", success: false });
		await vi.advanceTimersByTimeAsync(65_000);
		expect(target.connected).toBe(true);
		client.sendFrame({ type: "terminal_input", bindingId: current, bytes: ["DQ=="] });
		expect(await client.read()).toEqual({ type: "terminal_output", bindingId: current, bytes: "DQ==" });
		target.emit("message", { ...shown, shown: false, sequence: 2 });
		expect(await client.read()).toMatchObject({ type: "terminal_question", shown: false });
		pending.child.emit("message", {
			id: pending.id,
			success: true,
			data: {
				opened: true,
				endpoint: { activeSessionId: pending.activeSessionId, sessionId: pending.activeSessionId },
			},
		});
		expect(await client.read()).toMatchObject({
			id: "move",
			success: true,
			data: { bindingId: current, activeSessionId: pending.activeSessionId },
		});
		client.sendFrame({ type: "terminal_input", bindingId, bytes: ["eA=="] });
		client.sendFrame({ type: "terminal_input", bindingId: current, bytes: ["eQ=="] });
		expect(await client.read()).toEqual({ type: "terminal_output", bindingId: current, bytes: "eQ==" });
		expect(admitted).toEqual(["DQ==", "eQ=="]);
	} finally {
		client.close();
		vi.useRealTimers();
	}
});

it.each(["still missing", "folder returned", "session replaced"])(
	"AC-64/107: a second move to recover a missing project (%s)",
	async (scenario) => {
		const cwd = join(dir, "removed");
		const path = join(dir, "target.jsonl");
		const saved = `${JSON.stringify({ type: "session", id: "target", cwd })}\n`;
		writeFileSync(path, saved);
		const sourceWorker = relayChild();
		const opened = vi.fn((child: ChildProcess, { id, command }: WorkerRequest) => {
			if (command.type !== "open") return false;
			const { activeSessionId } = command.descriptor;
			child.emit("message", {
				id,
				success: true,
				data: { opened: true, endpoint: { activeSessionId, sessionId: "fork-id" } },
			});
			return true;
		});
		const launch = vi.fn(() => relayChild(undefined, opened)).mockReturnValueOnce(sourceWorker);
		await start(launch);
		const source = await openTranscript(transcript("source"));
		const client = await wire(socketPath());
		try {
			const bindingId = await bind(client, source, "source");
			const target = { path, cwd, sessionId: "target" };
			await expect(moveFrom(sourceWorker, bindingId, "resume", { type: "import", path })).resolves.toMatchObject({
				id: "resume",
				success: false,
				code: "missing_session_cwd",
				missingProject: target,
			});
			expect(launch).toHaveBeenCalledTimes(1);
			if (scenario === "folder returned") mkdirSync(cwd);
			if (scenario === "session replaced") writeFileSync(path, saved.replace('"target"', '"replacement"'));
			const before = readFileSync(path, "utf8");
			const fork = moveFrom(sourceWorker, bindingId, "fork", {
				type: "fork_missing",
				target,
				cwd: join(dir, "bogus"),
			});
			if (scenario === "still missing") {
				await Promise.all([
					finishWireMove(client, "fork", "fork-id"),
					expect(fork).resolves.toMatchObject({ id: "fork", success: true }),
				]);
				expect(opened).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						command: expect.objectContaining({
							mode: "create",
							descriptor: expect.objectContaining({ cwd: dir }),
							launch: { cwd: dir, target: { type: "fork", sourcePath: path } },
						}),
					}),
				);
			} else {
				await expect(Promise.race([fork, client.read()])).resolves.toMatchObject({
					id: "fork",
					success: false,
					code: "location_mismatch",
				});
				expect(launch).toHaveBeenCalledTimes(1);
			}
			expect(readFileSync(path, "utf8")).toBe(before);
		} finally {
			client.close();
		}
	},
);

it("refuses picker rename if the selected alias changes under the lease", async () => {
	const worker = sessionChild();
	await start(() => worker);
	const source = await openTranscript(transcript("picker-source"));
	const before = transcript("picker-before");
	const after = transcript("picker-after");
	const contents = [readFileSync(before, "utf8"), readFileSync(after, "utf8")];
	const alias = join(dir, "picker-alias.jsonl");
	symlinkSync(before, alias);
	const client = await wire(socketPath());
	const acquire = acquireSessionLease;
	const changed = vi.spyOn(leases, "acquireSessionLease").mockImplementation((path) => {
		const held = acquire(path);
		if (path === before) {
			rmSync(alias);
			symlinkSync(after, alias);
		}
		return held;
	});
	try {
		client.send(
			"attach",
			{ type: "attach", activeSessionId: source.activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		const { bindingId } = (await client.read()) as { bindingId: string };
		expect(await client.read()).toMatchObject({ id: "attach", success: true, data: { bindingId } });
		expect(
			await moveFrom(worker, bindingId, "picker", { type: "rename_file", path: alias, name: "refuse me" }),
		).toMatchObject({
			success: false,
			error: "Session file changed before the picker write",
		});
		expect(realpathSync(alias)).toBe(after);
		expect([readFileSync(before, "utf8"), readFileSync(after, "utf8")]).toEqual(contents);
	} finally {
		changed.mockRestore();
		client.close();
	}
});

it.each(["commit", "refuse", "close"] as const)(
	"parks accepted source input in order before a move can %s",
	async (outcome) => {
		let draft = "";
		const targetDrafts: string[] = [];
		const sourceBinder = Promise.withResolvers<void>();
		const targetAttaching = Promise.withResolvers<void>();
		const held = Promise.withResolvers<() => void>();
		let restoring = false;
		const sourceWorker = relayChild(undefined, (child, { id, command }) => {
			if (command.type === "park_terminal") {
				child.emit("message", { id, success: true, data: { text: draft, images: [] } });
				return true;
			}
			if (command.type === "attach_terminal" && restoring) sourceBinder.resolve();
			return false;
		});
		const send = sourceWorker.send.bind(sourceWorker);
		const sourceIpc: unknown[] = [];
		const original = sourceWorker.send;
		sourceWorker.send = (frame, ...args) => {
			sourceIpc.push(frame);
			if (
				!frame ||
				typeof frame !== "object" ||
				!("type" in frame) ||
				frame.type !== "terminal_input" ||
				!("bytes" in frame)
			)
				return Reflect.apply(send, undefined, [frame, ...args]);
			const bytes = frame.bytes as string[];
			const text = bytes.map((value) => Buffer.from(value, "base64").toString()).join("");
			const flushed = args.at(-1);
			if (typeof flushed !== "function") throw new Error("Missing terminal IPC send callback");
			if (text === "first")
				held.resolve(() => {
					draft += text;
					flushed(null);
				});
			else {
				draft += text;
				queueMicrotask(() => flushed(null));
			}
			return true;
		};
		const targetWorker = relayChild(undefined, (child, { id, command }) => {
			if (command.type === "attach_terminal") {
				targetAttaching.resolve();
				if (outcome === "refuse") {
					child.emit("message", failure(id, new Error("target refused")));
					return true;
				}
			}
			if (command.type === "prepare_terminal_move") targetDrafts.push(command.text);
			return false;
		});
		const workers = [sourceWorker, targetWorker];
		await start(() => workers.shift()!);
		const source = await openTranscript(transcript("ordered-source"));
		const target = await openTranscript(transcript("ordered-target"));
		const client = await wire(socketPath());
		let flush: (() => void) | undefined;
		try {
			const bindingId = await bind(client, source, "ordered-source");
			const key = (text: string) =>
				client.sendFrame({
					type: "terminal_input",
					bindingId,
					bytes: [Buffer.from(text).toString("base64")],
				});
			key("first");
			flush = await held.promise;
			key(" second");
			key(" third");
			// A command reply on the same socket proves that both frames reached the supervisor.
			client.send("accepted", { type: "list" });
			expect(await client.read()).toMatchObject({ id: "accepted", success: false });
			restoring = true;
			const result = moveFrom(sourceWorker, bindingId, "move", { type: "switch", targetId: target.activeSessionId });
			expect(await client.read()).toMatchObject({ type: "terminal_reserved", id: "move" });
			await targetAttaching.promise;
			// An independent reply also lets the target's failure reach the supervisor before we unblock input.
			await request({ type: "list" });
			// The source keys are still in flight; neither park nor a rollback attach can pass them.
			expect
				.soft(sourceIpc.filter((frame) => (frame as WorkerRequest).command?.type === "park_terminal"))
				.toEqual([]);
			expect
				.soft(sourceIpc.filter((frame) => (frame as WorkerRequest).command?.type === "attach_terminal"))
				.toHaveLength(1);
			if (outcome === "close") {
				await client.end();
				expect(await result).toMatchObject({ success: false, code: "command_not_dispatched" });
				return;
			}
			flush();
			flush = undefined;
			expect(await result).toMatchObject({ success: outcome === "commit" });
			if (outcome === "commit") expect(targetDrafts).toEqual(["first second third"]);
			else {
				await sourceBinder.promise;
				expect(targetDrafts).toEqual([]);
				expect(draft).toBe("first second third");
				key(" usable");
				client.send("usable", { type: "list" });
				for (;;) if (((await client.read()) as { id?: string }).id === "usable") break;
				expect(draft).toBe("first second third usable");
			}
		} finally {
			flush?.();
			client.close();
			sourceWorker.send = original;
		}
	},
);

it("closes only the window when a refused move cannot finish parking the source", async () => {
	const parked = Promise.withResolvers<() => void>();
	const targetRefused = Promise.withResolvers<void>();
	const sourceWorker = relayChild(undefined, (child, { id, command }) => {
		if (command.type !== "park_terminal") return false;
		parked.resolve(() => child.emit("message", { id, success: true, data: { text: "", images: [] } }));
		return true;
	});
	const targetWorker = relayChild(undefined, (child, { id, command }) => {
		if (command.type !== "attach_terminal") return false;
		child.emit("message", failure(id, new Error("target refused")));
		targetRefused.resolve();
		return true;
	});
	const workers = [sourceWorker, targetWorker];
	await start(() => workers.shift()!);
	const source = await openTranscript(transcript("stalled-park"));
	const target = await openTranscript(transcript("refused-move"));
	const client = await wire(socketPath());
	const writes = vi.spyOn(Socket.prototype, "end");
	let late: (() => void) | undefined;
	try {
		const bindingId = await bind(client, source, "stalled-park");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const result = moveFrom(sourceWorker, bindingId, "stalled", { type: "switch", targetId: target.activeSessionId });
		const reserved = (await client.read()) as { bindingId: string };
		expect(reserved).toMatchObject({ type: "terminal_reserved" });
		late = await parked.promise;
		await targetRefused.promise;
		await vi.advanceTimersByTimeAsync(60_000);
		const close = writes.mock.calls.find(
			([line]) => typeof line === "string" && line.includes('"type":"terminal_closed"'),
		);
		expect(close?.[0]).toContain("The session still runs.");
		const closed = await client.read();
		expect(closed).toMatchObject({ type: "terminal_closed", bindingId: reserved.bindingId });
		await expect(client.read()).rejects.toThrow("Socket closed before reply");
		expect(await result).toMatchObject({ success: false });
		late();
		late = undefined;
		const reopened = await wire(socketPath());
		try {
			await bind(reopened, source, "stalled-park");
			expect(await request({ type: "list" })).toMatchObject({
				sessions: [{ state: "running" }, { state: "running" }],
			});
		} finally {
			reopened.close();
		}
	} finally {
		late?.();
		writes.mockRestore();
		vi.useRealTimers();
		client.close();
	}
});

it.each(["park times out", "target open fails"] as const)(
	"keeps a reopened target independent of source parking when %s",
	async (outcome) => {
		const parked = Promise.withResolvers<() => void>();
		const opened = Promise.withResolvers<void>();
		const source = relayChild(undefined, (child, { id, command }) => {
			if (command.type !== "park_terminal") return false;
			const reply = () => child.emit("message", { id, success: true, data: { text: "", images: [] } });
			if (outcome === "target open fails") reply();
			parked.resolve(reply);
			return true;
		});
		const stopped = relayChild();
		let recoveredWork: string | undefined;
		const reopened = relayChild(undefined, (child, { id, command }) => {
			if (command.type === "open") {
				expect(command.mode).toBe("reopen");
				opened.resolve();
				if (outcome === "target open fails") {
					child.emit("message", failure(id, new Error("target open failed")));
					return true;
				}
				recoveredWork = "recovered work";
			}
			if (command.type === "wait_for_idle") {
				child.emit("message", { id, success: true, data: { text: recoveredWork } });
				return true;
			}
			return false;
		});
		const workers = [source, stopped, reopened];
		await start(() => workers.shift()!);
		const from = await openTranscript(transcript("park-source"));
		const to = await openTranscript(transcript("park-target"));
		stopped.disconnect();
		const window = await wire(socketPath());
		try {
			const bindingId = await bind(window, from, "park-source");
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			const result = moveFrom(source, bindingId, "park-switch", { type: "switch", targetId: to.activeSessionId });
			const reservation = (await window.read()) as { bindingId: string };
			expect(reservation).toMatchObject({ type: "terminal_reserved", id: "park-switch" });
			const latePark = await parked.promise;
			await opened.promise;
			if (outcome === "park times out") {
				await vi.advanceTimersByTimeAsync(60_000);
				expect(await window.read()).toMatchObject({
					type: "terminal_closed",
					bindingId: reservation.bindingId,
					reason: expect.stringContaining("The session still runs."),
				});
				await expect(window.read()).rejects.toThrow("Socket closed before reply");
				expect(await result).toMatchObject({ success: false });
				latePark();
				expect(reopened.connected).toBe(true);
				expect(await request({ type: "list" })).toMatchObject({
					sessions: [{ state: "running" }, { state: "running" }],
				});
				expect(await request({ type: "wait_for_idle", activeSessionId: to.activeSessionId })).toEqual({
					text: "recovered work",
				});
			} else {
				expect(await window.read()).toMatchObject({
					id: "park-switch",
					success: false,
					error: "target open failed",
				});
				expect(await result).toMatchObject({ success: false });
				expect(reopened.connected).toBe(false);
				expect(await request({ type: "list" })).toMatchObject({
					sessions: [{ state: "running" }, { state: "stopped" }],
				});
			}
		} finally {
			vi.useRealTimers();
			window.close();
		}
	},
);

it("bounds the close reason when a refused move cannot restore the source", async () => {
	const restoreError = `restore source: ${"x".repeat(TERMINAL_CLOSE_REASON_CHARS)}`;
	let restoring = false;
	const sourceWorker = relayChild(undefined, (child, { id, command }) => {
		if (command.type !== "attach_terminal" || !restoring) return false;
		child.emit("message", failure(id, new Error(restoreError)));
		return true;
	});
	const targetWorker = relayChild(undefined, (child, { id, command }) => {
		if (command.type !== "attach_terminal") return false;
		child.emit("message", failure(id, new Error("target refused")));
		return true;
	});
	const workers = [sourceWorker, targetWorker];
	await start(() => workers.shift()!);
	const source = await openTranscript(transcript("restore-source"));
	const target = await openTranscript(transcript("refuse-target"));
	const client = await wire(socketPath());
	try {
		const bindingId = await bind(client, source, "restore-source");
		restoring = true;
		const result = moveFrom(sourceWorker, bindingId, "move", { type: "switch", targetId: target.activeSessionId });
		expect(await client.read()).toMatchObject({ type: "terminal_reserved", id: "move" });
		expect(await client.read()).toMatchObject({ id: "move", success: false, error: "target refused" });
		const closed = (await client.read()) as { reason: string };
		expect(closed).toMatchObject({
			type: "terminal_closed",
			bindingId,
			reason: expect.stringContaining("restore source:"),
		});
		expect(closed.reason).toHaveLength(TERMINAL_CLOSE_REASON_CHARS);
		expect(await result).toMatchObject({ success: false });
	} finally {
		client.close();
	}
});

it("keeps geometry and capabilities current through a refused move", async () => {
	const veto = Promise.withResolvers<() => void>();
	const geometry: object[] = [];
	const initialProfile = Promise.withResolvers<void>();
	const movedProfile = Promise.withResolvers<void>();
	const workers = [
		relayChild(
			undefined,
			(child, { id, command }) => {
				if (command.type !== "before_switch") return false;
				veto.resolve(() => child.emit("message", failure(id, new Error("move vetoed"))));
				return true;
			},
			(frame) => {
				geometry.push(frame);
				if (
					typeof frame === "object" &&
					frame !== null &&
					"type" in frame &&
					frame.type === "terminal_capabilities"
				) {
					if ("columns" in frame && frame.columns === 120) initialProfile.resolve();
					else movedProfile.resolve();
				}
			},
		),
		relayChild(),
	];
	const [initiatingWorker, otherWorker] = workers as [ChildProcess, ChildProcess];
	await start(() => workers.shift()!);
	const source = await openTranscript(transcript("stay"));
	const target = await openTranscript(transcript("refused"));
	const client = await wire(socketPath());
	let refuse: (() => void) | undefined;
	try {
		const bindingId = await bind(client, source, "stay");
		await initialProfile.promise;
		geometry.length = 0;
		expect(await moveFrom(otherWorker, bindingId, "foreign", { type: "new" })).toMatchObject({
			id: "foreign",
			success: false,
			code: "command_not_dispatched",
		});
		const pending = moveFrom(initiatingWorker, bindingId, "move", {
			type: "switch",
			targetId: target.activeSessionId,
		});
		refuse = await veto.promise;
		const resize = { type: "terminal_resize", bindingId, columns: 100, rows: 50 };
		const profile = {
			...resize,
			type: "terminal_capabilities",
			kittyProtocolActive: true,
			trueColor: true,
			hyperlinks: false,
			images: null,
		};
		client.sendFrame(resize);
		client.sendFrame(profile);
		await movedProfile.promise;
		expect(geometry).toEqual([resize, profile]);
		refuse();
		refuse = undefined;
		expect(await pending).toMatchObject({ id: "move", success: false, error: "move vetoed" });
		client.sendFrame({ type: "terminal_input", bindingId, bytes: ["eA=="] });
		expect(await client.read()).toEqual({ type: "terminal_output", bindingId, bytes: "eA==" });
	} finally {
		refuse?.();
		client.close();
	}
});

it.each(["malformed bytes", "missing frame kind", "too many events"] as const)(
	"detaches a window sending %s without forwarding input",
	async (fault) => {
		const admitted: string[] = [];
		const worker = relayChild(({ bytes }) => admitted.push(bytes));
		await start(() => worker);
		const root = await openTranscript(transcript("fence"));
		const first = await wire(socketPath());
		await bind(first, root, "fence");
		await first.end();
		const client = await wire(socketPath());
		try {
			const bindingId = await bind(client, root, "fence");
			client.sendFrame({
				...(fault === "missing frame kind" ? {} : { type: "terminal_input" }),
				bindingId,
				bytes:
					fault === "too many events"
						? Array<string>(4_097).fill("eA==")
						: [fault === "malformed bytes" ? "!bad" : "eA=="],
			});
			await expect(client.read()).rejects.toThrow("Socket closed before reply");
			expect(admitted).toEqual([]);
			expect(await request({ type: "list" })).toMatchObject({
				sessions: [{ activeSessionId: root.activeSessionId, state: "running" }],
			});
		} finally {
			client.close();
		}
	},
);

it("checks the next terminal output against the socket backlog before enqueueing it", async () => {
	const worker = relayChild();
	await start(() => worker);
	const root = await openTranscript(transcript("pressure"));
	const client = await wire(socketPath());
	const writes = vi.spyOn(Socket.prototype, "write");
	let endpoint: Socket | undefined;
	try {
		const bindingId = await bind(client, root, "pressure");
		const snapshotWrite = writes.mock.calls.findIndex(
			([line]) => typeof line === "string" && line.includes(bindingId),
		);
		const context = writes.mock.contexts[snapshotWrite];
		if (!(context instanceof Socket)) throw new Error("Missing output socket");
		endpoint = context;
		// The ordinary frame fits the overall cap, but not the cap with room for a close reason.
		Object.defineProperty(endpoint, "writableLength", {
			get: () => TERMINAL_BACKLOG_BYTES - 1024,
			configurable: true,
		});
		worker.emit("message", { type: "terminal_output", bindingId, bytes: "eA==" });
		expect(await client.read()).toEqual({ type: "terminal_closed", bindingId, reason: TERMINAL_OUTPUT_LIMIT_NOTICE });
		await expect(client.read()).rejects.toThrow("Socket closed before reply");
		expect(
			writes.mock.calls.some(([line]) => typeof line === "string" && line.includes('"type":"terminal_output"')),
		).toBe(false);
		expect(await request({ type: "list" })).toMatchObject({
			sessions: [{ activeSessionId: root.activeSessionId, state: "running" }],
		});
	} finally {
		if (endpoint) Reflect.deleteProperty(endpoint, "writableLength");
		writes.mockRestore();
		client.close();
	}
});

it("flushes a queued window close reason even when a late terminal key arrives", async () => {
	const admitted: string[] = [];
	const worker = relayChild(({ bytes }) => admitted.push(bytes));
	await start(() => worker);
	const root = await openTranscript(transcript("close-reason"));
	const client = await wire(socketPath());
	const unbound = await wire(socketPath());
	const writes = vi.spyOn(Socket.prototype, "write");
	try {
		client.send(
			"window",
			{ type: "attach", activeSessionId: root.activeSessionId, window: true },
			["attach"],
			workerLocationFrame(resolveLocations()),
		);
		const reserved = (await client.read()) as { bindingId: string };
		const { bindingId } = reserved;
		expect(reserved).toMatchObject({ type: "terminal_reserved", id: "window" });
		expect(await client.read()).toMatchObject({ id: "window", success: true, data: { bindingId } });
		const index = writes.mock.calls.findIndex(([line]) => typeof line === "string" && line.includes(bindingId));
		const endpoint = writes.mock.contexts[index];
		if (!(endpoint instanceof Socket)) throw new Error("Missing supervisor window socket");
		const key = { type: "terminal_input", bindingId, bytes: ["eA=="] };
		unbound.sendFrame(key);
		await expect(unbound.read()).rejects.toThrow("Socket closed before reply");

		client.pause();
		const fragment = { type: "terminal_output", bindingId, bytes: Buffer.alloc(16 * 1024, 120).toString("base64") };
		for (let i = 0; i < 128; i++) worker.emit("message", fragment);
		expect(endpoint.writableLength).toBeGreaterThan(0);
		const closed = { type: "terminal_closed", bindingId, reason: "Window closed with pending output" };
		worker.emit("message", closed);
		expect(endpoint.writableEnded).toBe(true);
		expect(endpoint.writableLength).toBeGreaterThan(0);
		const late = once(endpoint, "data");
		client.sendFrame(key);
		await late;
		// Let the async line reader handle the received key while the client still is not reading.
		await new Promise<void>((resolve) => setImmediate(resolve));
		client.resume();
		for (let i = 0; i < 128; i++) expect(await client.read()).toEqual(fragment);
		expect(await client.read()).toEqual(closed);
		await expect(client.read()).rejects.toThrow("Socket closed before reply");
		expect(admitted).toEqual([]);
	} finally {
		writes.mockRestore();
		unbound.close();
		client.close();
	}
});

function workerRelayFixture() {
	let terminal: WorkerTerminalRelay | undefined;
	const channel = Object.assign(new EventEmitter(), {
		connected: true,
		send: vi.fn((_frame: unknown, flushed: (error?: Error | null) => void) => {
			queueMicrotask(flushed);
			return true;
		}),
	});
	const work = serveWorkerIpc(
		channel,
		async () => {},
		async () => {},
		undefined,
		(active) => {
			terminal = active;
		},
	);
	return {
		channel,
		get terminal() {
			if (!terminal) throw new Error("Worker IPC did not expose an ordered terminal relay");
			return terminal;
		},
		async close() {
			channel.connected = false;
			channel.emit("disconnect");
			await work;
		},
	};
}

it("refreshes the worker terminal on a new binding and drops old worker input", async () => {
	const fixture = workerRelayFixture();
	try {
		const { channel, terminal } = fixture;
		const data: string[] = [];
		const sizes: [number, number, boolean, boolean][] = [];
		terminal.start(
			(text) => data.push(text),
			() => sizes.push([terminal.columns, terminal.rows, getCapabilities().trueColor, terminal.kittyProtocolActive]),
		);
		terminal.claim("first");
		const profile = {
			type: "terminal_capabilities",
			bindingId: "first",
			columns: 88,
			rows: 24,
			trueColor: false,
			kittyProtocolActive: false,
			hyperlinks: true,
			images: null,
		};
		channel.emit("message", profile);
		terminal.retire("first");
		terminal.claim("second");
		channel.emit("message", { ...profile, columns: 99 });
		channel.emit("message", {
			...profile,
			bindingId: "second",
			columns: 113,
			rows: 33,
			trueColor: true,
			kittyProtocolActive: true,
		});
		channel.emit("message", { type: "terminal_input", bindingId: "first", bytes: ["eA=="] });
		channel.emit("message", { type: "terminal_input", bindingId: "second", bytes: ["eQ=="] });
		expect(sizes).toEqual([
			[88, 24, false, false],
			[113, 33, true, true],
		]);
		expect(data).toEqual(["y"]);
	} finally {
		await fixture.close();
	}
});

it("keeps a full multi-image-sized repaint ordered through a worker process and socket", async () => {
	const script = join(dir, "terminal-worker.mjs");
	const module = new URL("../../dist/daemon/worker.js", import.meta.url).href;
	writeFileSync(
		script,
		`
import { serveWorkerIpc } from ${JSON.stringify(module)};
let terminal, activeSessionId;
await serveWorkerIpc(process, async command => {
	if (command.type === "open") {
		activeSessionId = command.descriptor.activeSessionId;
		return { opened: true, endpoint: { activeSessionId, sessionId: "repaint" } };
	}
	if (command.type === "attach_terminal") {
		if (!terminal) throw new Error("Compiled worker did not bind terminal IPC");
		terminal.claim(command.bindingId, true, false);
		await terminal.waitForProfile();
	}
	if (command.type === "activate_terminal") terminal.activate(command.bindingId);
	if (command.type === "detach") terminal.retire(command.bindingId);
}, async () => {}, undefined, relay => {
	terminal = relay;
	terminal.start(() => {
		terminal.write("x".repeat(16 * 1024 - 1) + "💡");
		const image = "\x1b_G" + "A".repeat(4_500_000) + "\x1b\\\\";
		for (let i = 0; i < 8; i++) terminal.write(image);
		terminal.write("💡 Frame complete");
	}, () => {});
});
`,
	);
	let worker: ChildProcess | undefined;
	await start(() => {
		worker = fork(script, [], { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
		return worker;
	});
	const root = await openTranscript(transcript("repaint"));
	if (!worker) throw new Error("Missing terminal worker");
	const first = await wire(socketPath());
	try {
		await whileWorkersLive(bind(first, root, "repaint"), "first attachment", worker);
		await first.end();
	} finally {
		first.close();
	}
	const client = await wire(socketPath());
	try {
		const bindingId = await whileWorkersLive(bind(client, root, "repaint"), "reattachment", worker);
		const outputFrame = Type.Object({
			type: Type.Literal("terminal_output"),
			bindingId: Type.Literal(bindingId),
			bytes: Type.String(),
		});
		const digest = createHash("sha256");
		const expected = createHash("sha256");
		const image = `\x1b_G${"A".repeat(4_500_000)}\x1b\\`;
		const suffix = "💡 Frame complete";
		const split = `${"x".repeat(16 * 1024 - 1)}💡`;
		expected.update(split);
		for (let i = 0; i < 8; i++) expected.update(image);
		expected.update(suffix);
		const expectedBytes = Buffer.byteLength(split) + Buffer.byteLength(image) * 8 + Buffer.byteLength(suffix);
		let rawBytes = 0;
		let wireBytes = 0;
		let maxFrame = 0;
		client.sendFrame({ type: "terminal_input", bindingId, bytes: ["eA=="] });
		await whileWorkersLive(
			(async () => {
				while (rawBytes < expectedBytes) {
					const frame = await client.read();
					if (!Check(outputFrame, frame)) throw new Error("Expected a terminal output frame");
					const bytes = Buffer.from(frame.bytes, "base64");
					digest.update(bytes);
					maxFrame = Math.max(maxFrame, bytes.byteLength);
					rawBytes += bytes.byteLength;
					wireBytes += Buffer.byteLength(JSON.stringify(frame)) + 1;
				}
			})(),
			"full repaint",
			worker,
		);
		expect(digest.digest("hex")).toBe(expected.digest("hex"));
		expect(rawBytes).toBe(expectedBytes);
		expect(maxFrame).toBe(16 * 1024);
		expect(wireBytes).toBeLessThan(64 * 1024 * 1024);
		console.info(
			`Terminal repaint fixture: ${rawBytes} decoded, ${wireBytes} encoded bytes per hop, ${maxFrame} max decoded frame`,
		);
	} finally {
		client.close();
	}
});

it("bounds worker terminal IPC while keeping the command path live", async () => {
	const fixture = workerRelayFixture();
	let flushTerminal: (() => void) | undefined;
	try {
		const { channel, terminal } = fixture;
		const closed = Promise.withResolvers<void>();
		const command = Promise.withResolvers<void>();
		channel.send.mockImplementation((frame, flushed) => {
			if (typeof frame !== "object" || frame === null) throw new Error("Expected an IPC envelope");
			if ("type" in frame && frame.type === "terminal_output") {
				if (flushTerminal) throw new Error("Terminal IPC burst passed the blocked send");
				flushTerminal = flushed;
				return false;
			}
			if ("type" in frame && frame.type === "terminal_closed") closed.resolve();
			if ("id" in frame && frame.id === "still-responsive") command.resolve();
			queueMicrotask(flushed);
			return true;
		});
		terminal.claim("first");
		const fragment = "x".repeat(16 * 1024);
		// 3,200 full fragments exceed 64 MiB only after base64 + IPC envelope accounting.
		for (let i = 0; i < 3200; i++) terminal.write(fragment);
		await closed.promise;
		channel.emit("message", { id: "still-responsive", command: { type: "wait_for_idle" } });
		await command.promise;
		expect(channel.send.mock.calls.map(([frame]) => frame)).toEqual([
			expect.objectContaining({ type: "terminal_output", bindingId: "first" }),
			{
				type: "terminal_closed",
				bindingId: "first",
				reason:
					"Window closed: terminal output exceeded 64 MiB. The session still runs. For large transcripts, use fullscreen mode.",
			},
			expect.objectContaining({ id: "still-responsive", success: true }),
		]);
	} finally {
		flushTerminal?.();
		await fixture.close();
	}
});

async function openTranscript(sessionPath: string) {
	return (await request({ type: "create", cwd: dir, sessionPath })) as Descriptor;
}

async function bind(client: Awaited<ReturnType<typeof wire>>, root: Descriptor, sessionId: string) {
	return (await attachWireWindow(client, root.activeSessionId, workerLocationFrame(resolveLocations()), sessionId))
		.bindingId;
}

it.each(
	(["direct", "symlink", "relative"] as const).flatMap((spelling) =>
		(["import", "create"] as const).map((command) => ({ spelling, command })),
	),
)("refuses $command for a stopped transcript via $spelling path", async ({ spelling, command }) => {
	const launch = vi.fn(() => sessionChild());
	await start(launch);
	const source = await openTranscript(transcript("source"));
	const owned = await openTranscript(transcript("owned"));
	const owner = launch.mock.results[1].value;
	Object.assign(owner, { connected: false, signalCode: "SIGKILL" });
	owner.emit("exit", null, "SIGKILL");
	const before = await request({ type: "list" });
	expect(before).toMatchObject({
		sessions: [
			{ activeSessionId: source.activeSessionId, state: "running" },
			{ activeSessionId: owned.activeSessionId, state: "stopped" },
		],
	});
	const link = join(dir, "alias.jsonl");
	if (spelling === "symlink") symlinkSync(owned.sessionPath, link);
	const path =
		spelling === "relative" ? relative(dir, owned.sessionPath) : spelling === "symlink" ? link : owned.sessionPath;
	const client = await wire(socketPath());
	const sourceCalls = vi.spyOn(launch.mock.results[0].value, "send");
	try {
		const bindingId = await bind(client, source, "source");
		const worker = launch.mock.results[0].value;
		const importPath = () => moveFrom(worker, bindingId, "import", { type: "import", path });
		const code = "session_already_active";
		const message = expect.stringContaining(owned.activeSessionId);
		if (command === "import") {
			expect(await importPath()).toMatchObject({ id: "import", success: false, code, error: message });
			expect(sourceCalls.mock.calls.map(([frame]) => frame)).not.toContainEqual(
				expect.objectContaining({ command: expect.objectContaining({ type: "before_switch" }) }),
			);
		} else {
			await expect(openTranscript(path)).rejects.toMatchObject({ code, message });
		}
		expect(launch).toHaveBeenCalledTimes(2);
		expect(await request({ type: "list" })).toEqual(before);
		await request({ type: "kill", activeSessionId: owned.activeSessionId });
		const result = importPath();
		await finishWireMove(client, "import", "owned");
		expect(await result).toMatchObject({ id: "import", success: true });
	} finally {
		sourceCalls.mockRestore();
		client.close();
	}
});

it.each(["import", "create"] as const)(
	"allows %s despite an unrelated hosted transcript's cyclic path",
	async (command) => {
		const launch = vi.fn(() => sessionChild());
		await start(launch);
		const source = await openTranscript(transcript("source"));
		const damaged = await openTranscript(transcript("damaged"));
		rmSync(damaged.sessionPath);
		symlinkSync(damaged.sessionPath, damaged.sessionPath);
		const target = transcript("target");
		const alias = join(dir, "alias.jsonl");
		symlinkSync(source.sessionPath, alias);
		const code = "session_already_active";
		const message = expect.stringContaining(source.activeSessionId);
		if (command === "create") {
			await expect(openTranscript(damaged.sessionPath)).rejects.toThrow("ELOOP");
			await expect(openTranscript(alias)).rejects.toMatchObject({ code, message });
			expect(await openTranscript(target)).toMatchObject({ sessionPath: target });
		} else {
			const client = await wire(socketPath());
			try {
				const bindingId = await bind(client, source, "source");
				const importFrom = (path: string) =>
					moveFrom(launch.mock.results[0].value, bindingId, "import", { type: "import", path });
				expect(await importFrom(damaged.sessionPath)).toMatchObject({
					id: "import",
					success: false,
					error: expect.stringContaining("ELOOP"),
				});
				expect(await importFrom(alias)).toMatchObject({ id: "import", success: false, code, error: message });
				const accepted = importFrom(target);
				await finishWireMove(client, "import", "target");
				expect(await accepted).toMatchObject({ id: "import", success: true });
			} finally {
				client.close();
			}
		}
		expect(launch).toHaveBeenCalledTimes(3);
	},
);

it("preserves independent custody when the window disconnects before the provisional target is ready", async () => {
	const targetReadiness = Promise.withResolvers<() => void>();
	const sourceWorker = sessionChild();
	let held = false;
	const targetWorker = sessionChild((child, { id, command }) => {
		if (command.type !== "attach_terminal" || held) return;
		held = true;
		targetReadiness.resolve(() => child.emit("message", { id, success: true }));
		return true;
	});
	const launch = vi.fn().mockReturnValueOnce(sourceWorker).mockReturnValueOnce(targetWorker);
	await start(launch);
	const source = await openTranscript(transcript("source"));
	const target = await openTranscript(transcript("target"));
	const client = await wire(socketPath());
	let finish: (() => void) | undefined;
	try {
		const bindingId = await bind(client, source, "source");
		const settled = moveFrom(sourceWorker, bindingId, "move", { type: "switch", targetId: target.activeSessionId });
		expect(await client.read()).toMatchObject({
			type: "terminal_reserved",
			id: "move",
			activeSessionId: target.activeSessionId,
		});
		const early = settled.then((result) => {
			throw new Error(`Move settled before target readiness: ${JSON.stringify(result)}`);
		});
		finish = await whileWorkersLive(
			Promise.race([targetReadiness.promise, early]),
			"Provisional target",
			sourceWorker,
			targetWorker,
		);
		await client.end();
		// Neither new claim can rely on the old move's finally block.
		for (const [root, name] of [
			[target, "target"],
			[source, "source"],
		] as const) {
			const fresh = await wire(socketPath());
			try {
				await bind(fresh, root, name);
			} finally {
				await fresh.end();
			}
		}
		expect(launch).toHaveBeenCalledTimes(2);
		finish();
		finish = undefined;
		expect(await settled).toMatchObject({ id: "move", success: false });
	} finally {
		client.close();
		finish?.();
	}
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
		await expect(request({ type: "attach", activeSessionId: "child", window: true })).rejects.toMatchObject({
			code: "command_not_dispatched",
			message: expect.stringContaining("No session matches"),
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
	// An older daemon could save duplicate rows. Keep testing how that roster is listed.
	mkdirSync(join(dir, "daemon"));
	writeFileSync(
		roster(),
		JSON.stringify([
			{ activeSessionId: "alias", cwd: dir, sessionPath: alias },
			{ activeSessionId: "original", cwd: dir, sessionPath: path },
		]),
	);
	await start();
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
// A worker that exits when it gets `close`, before it answers. Its replacements behave.
function diesClosing() {
	let launched = 0;
	return () =>
		launched++
			? childFor()
			: childFor((child, r) => {
					if (r.command.type !== "close") return;
					Object.assign(child, { connected: false, exitCode: 1 });
					child.emit("exit", 1, null);
					return true;
				});
}
const lostCloseText = (id: string) =>
	`Session ${id} did not confirm the close (Worker exited after dispatch); unsaved Python variables may be lost`;
const lostClose = (id: string) => ({ code: "command_result_uncertain", message: lostCloseText(id) });
it.each(["kill", "restart"] as const)(
	"reports a worker that dies during %s and finishes when run again",
	async (verb) => {
		await start(diesClosing());
		const { activeSessionId } = await create();
		await expect(request({ type: verb, activeSessionId })).rejects.toMatchObject(lostClose(activeSessionId));
		expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, state: "stopped" }] });
		await request({ type: verb, activeSessionId });
		expect(await request({ type: "list" })).toMatchObject({
			sessions: verb === "kill" ? [] : [{ activeSessionId, state: "running" }],
		});
	},
);
it("reports a worker that dies during daemon stop", async () => {
	await start(diesClosing());
	const { activeSessionId } = await create();
	await expect(request({ type: "shutdown" })).rejects.toMatchObject(lostClose(activeSessionId));
	await running;
});
it("names every session whose worker dies during daemon stop", async () => {
	const first = diesClosing(),
		second = diesClosing();
	let launched = 0;
	await start(() => (launched++ ? second() : first()));
	const ids = [(await create("first")).activeSessionId, (await create("second")).activeSessionId];
	await expect(request({ type: "shutdown" })).rejects.toMatchObject({
		message: ids.map(lostCloseText).join("; "),
	});
	await running;
});
it.each(["kill", "shutdown"] as const)("stays silent on %s when the worker was already gone", async (verb) => {
	const child = childFor();
	await start(() => child);
	const { activeSessionId } = await create();
	Object.assign(child, { connected: false, signalCode: "SIGKILL" });
	child.emit("exit", null, "SIGKILL");
	expect(await request(verb === "kill" ? { type: verb, activeSessionId } : { type: verb })).toEqual(
		verb === "kill" ? { closed: true } : { stopped: true },
	);
});
it("stays silent on daemon stop when a worker is gone before close is sent", async () => {
	writeRoster(["a"]);
	const opening = Promise.withResolvers<() => void>();
	await start(() =>
		childFor((child, r) => {
			if (r.command.type !== "open") return;
			// The open succeeds and the worker exits before the waiting stop can send `close`.
			opening.resolve(() => {
				child.emit("message", { id: r.id, success: true, data: {} });
				Object.assign(child, { connected: false, exitCode: 1 });
				child.emit("exit", 1, null);
			});
			return true;
		}),
	);
	const openThenExit = await opening.promise;
	const c = await wire(socketPath());
	try {
		c.send("stop", { type: "shutdown" });
		c.send("barrier", { type: "list" });
		expect(await c.read()).toMatchObject({ id: "barrier", code: "command_not_dispatched" });
		openThenExit();
		expect(await c.read()).toMatchObject({ id: "stop", success: true, data: { stopped: true } });
	} finally {
		c.close();
		await running;
	}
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
// Holds one root's open until the test answers it, and records whether its worker was closed and released.
function heldOpenChild() {
	const opening = Promise.withResolvers<{ id: string; succeed: () => void }>();
	const commands: string[] = [];
	const child = childFor((ch, r) => {
		commands.push(r.command.type);
		if (r.command.type !== "open") return;
		opening.resolve({
			id: r.command.descriptor.activeSessionId,
			succeed: () => ch.emit("message", { id: r.id, success: true, data: {} }),
		});
		return true;
	});
	return { child, opening: opening.promise, commands };
}
it("neither saves nor lists a root that is still opening", async () => {
	const held = heldOpenChild();
	let launched = 0;
	await start(() => (launched++ ? childFor() : held.child));
	const first = create("first");
	const open = await held.opening;
	try {
		const { activeSessionId } = await create("second");
		expect(JSON.parse(readFileSync(roster(), "utf8"))).toMatchObject([{ activeSessionId }]);
		expect(JSON.parse(readFileSync(roster(), "utf8"))).toHaveLength(1);
		expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId }] });
		await expect(request({ type: "kill", activeSessionId: open.id })).rejects.toMatchObject({
			code: "command_not_dispatched",
		});
	} finally {
		open.succeed();
		await first;
	}
	const names = [{ name: "second" }, { name: "first" }];
	expect(JSON.parse(readFileSync(roster(), "utf8"))).toMatchObject(names);
	expect(await request({ type: "list" })).toMatchObject({ sessions: names });
});
it.each(["answers", "fails", "never answers"] as const)(
	"releases the worker and keeps the create error when the roster cannot be saved and close %s",
	async (close) => {
		const closing = Promise.withResolvers<void>();
		const child = childFor((ch, r) => {
			if (r.command.type !== "close") return;
			closing.resolve();
			if (close === "never answers") return true;
			if (close === "answers") return;
			ch.emit("message", { id: r.id, success: false, code: "close_failed", error: "fixture" });
			return true;
		});
		if (close === "never answers") {
			child.disconnect = () => Object.assign(child, { connected: false });
			child.kill = (signal) => {
				if (signal === "SIGKILL") child.emit("exit", null, signal);
				return true;
			};
		}
		let launched = 0;
		await start(() => (launched++ ? childFor() : child));
		// A folder in the roster's place makes both the publishing save and any later save fail.
		mkdirSync(roster());
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const failed = create("lead").catch((e) => e);
		await closing.promise;
		if (close === "never answers") await vi.advanceTimersByTimeAsync(40_000);
		expect(await failed).toMatchObject({ code: "EISDIR" });
		expect(child.connected).toBe(false);
		expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
		rmSync(roster(), { recursive: true });
		const { activeSessionId } = await create("lead");
		expect(JSON.parse(readFileSync(roster(), "utf8"))).toMatchObject([{ activeSessionId }]);
	},
);
it("removes the row when a save fails after it replaced the roster", async () => {
	await start();
	const write = storage.writeAtomic;
	const spy = vi.spyOn(storage, "writeAtomic").mockImplementationOnce((path, data) => {
		write(path, data);
		throw new Error("injected directory sync failure");
	});
	try {
		await expect(create()).rejects.toMatchObject({ message: "injected directory sync failure" });
	} finally {
		spy.mockRestore();
	}
	expect(JSON.parse(readFileSync(roster(), "utf8"))).toEqual([]);
});
it("releases the worker and the name when an open fails", async () => {
	const child = childFor((ch, r) => {
		if (r.command.type !== "open") return;
		ch.emit("message", { id: r.id, success: false, code: "open_failed", error: "fixture" });
		return true;
	});
	let launched = 0;
	await start(() => (launched++ ? childFor() : child));
	await expect(create("lead")).rejects.toMatchObject({ code: "open_failed" });
	expect(child.connected).toBe(false);
	expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
	const { activeSessionId } = await create("lead");
	expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId }] });
});
it("reaps a root that is still opening on daemon stop, without saving it", async () => {
	const held = heldOpenChild();
	await start(() => held.child);
	const first = create().catch((e) => e);
	const open = await held.opening;
	const c = await wire(socketPath());
	try {
		c.send("stop", { type: "shutdown" });
		c.send("barrier", { type: "list" });
		expect(await c.read()).toMatchObject({ id: "barrier", code: "command_not_dispatched" });
		// The daemon waits for the opening root, so it still owns its socket.
		expect(existsSync(socketPath())).toBe(true);
		open.succeed();
		expect(await c.read()).toMatchObject({ id: "stop", success: true, data: { stopped: true } });
	} finally {
		open.succeed();
		c.close();
		await running;
	}
	expect(held.commands).toEqual(["open", "close"]);
	expect(held.child.connected).toBe(false);
	expect(existsSync(roster())).toBe(false);
	await first;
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
it.each(["release", "SIGTERM"] as const)(
	"#893 holds ready until every root has reopened, unless a stop came first (%s)",
	async (end) => {
		const kill = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("unexpected kill");
		});
		onTestFinished(() => kill.mockRestore());
		writeRoster(["a", "b"]);
		const held = [heldOpenChild(), heldOpenChild()];
		let launched = 0;
		const ready = Promise.withResolvers<void>();
		const announce = vi.fn(() => ready.resolve());
		running = supervise(() => held[launched++]!.child, announce, undefined, true);
		const [first, second] = await Promise.all(held.map((root) => root.opening));
		const client = await wire(socketPath());
		try {
			first!.succeed();
			client.send("first", { type: "list" });
			expect(await client.read()).toMatchObject({
				data: { sessions: [{ state: "running" }, { state: "starting" }] },
			});
			expect(announce).not.toHaveBeenCalled();
			if (end === "release") {
				second!.succeed();
				await ready.promise;
				expect(announce).toHaveBeenCalledOnce();
				return;
			}
			process.emit("SIGTERM");
			second!.succeed();
			await running;
			expect(announce).not.toHaveBeenCalled();
			expect(kill).not.toHaveBeenCalled();
		} finally {
			second!.succeed();
			client.close();
		}
	},
);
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
function unresponsiveChild(receive?: Receive) {
	const closing = Promise.withResolvers<void>();
	const signals: string[] = [];
	const child = childFor((ch, r) => {
		if (r.command.type !== "close") return receive?.(ch, r);
		closing.resolve();
		return true;
	});
	child.disconnect = () => Object.assign(child, { connected: false });
	child.kill = (signal) => {
		signals.push(String(signal));
		if (signal === "SIGKILL") child.emit("exit", null, signal);
		return true;
	};
	return { child, closing: closing.promise, signals };
}
it.each([
	{ outcome: "exits before TERM", signals: [] },
	{ outcome: "exits after TERM", signals: ["SIGTERM"] },
	{ outcome: "exits after KILL", signals: ["SIGTERM", "SIGKILL"] },
	{ outcome: "survives KILL", signals: ["SIGTERM", "SIGKILL"] },
	{ outcome: "reports a refused open and exits after KILL", signals: ["SIGTERM", "SIGKILL"] },
] as const)("#682: stops an answered worker that $outcome", async ({ outcome, signals }) => {
	const startId = vi.spyOn(processIdentity, "getProcessStartId").mockReturnValue("ps:fixture");
	onTestFinished(() => {
		startId.mockRestore();
	});
	const refusesOpen = outcome === "reports a refused open and exits after KILL";
	const openError = { code: "unknown_model", message: "Fixture refused open" };
	const child = childFor((worker, r) => {
		if (!refusesOpen || r.command.type !== "open") return;
		worker.emit("message", { id: r.id, success: false, code: openError.code, error: openError.message });
		return true;
	});
	const disconnected = Promise.withResolvers<void>();
	child.disconnect = () => {
		Object.assign(child, { connected: false });
		disconnected.resolve();
	};
	const kill = vi.spyOn(child, "kill").mockReturnValue(true);
	function exit(signal: NodeJS.Signals | null = null) {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const code = signal === null ? 0 : null;
		Object.assign(child, { connected: false, exitCode: code, signalCode: signal });
		child.emit("exit", code, signal);
	}
	await start(() => child);
	const existing = refusesOpen ? undefined : await create();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const result = (existing ? request({ type: "kill", activeSessionId: existing.activeSessionId }) : create()).catch(
		(error: unknown) => error,
	);
	let replied = false;
	void result.then(() => {
		replied = true;
	});
	try {
		await Promise.race([
			disconnected.promise,
			result.then(() => {
				throw new Error("Supervisor replied without disconnecting the answered worker");
			}),
		]);
		for (let step = 0; step < 2; step++) {
			await vi.advanceTimersByTimeAsync(4_999);
			expect(kill.mock.calls).toEqual(signals.slice(0, step).map((signal) => [signal]));
			if (step === signals.length) break;
			await vi.advanceTimersByTimeAsync(1);
			expect(kill.mock.calls).toEqual(signals.slice(0, step + 1).map((signal) => [signal]));
		}
		// The supervisor answers only after the worker is gone or the last deadline has passed.
		// A second round trip lets an early answer arrive first.
		await request({ type: "list" });
		expect(replied).toBe(false);
		if (outcome === "survives KILL") {
			await vi.advanceTimersByTimeAsync(4_999);
			await request({ type: "list" });
			expect(replied).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(await result).toMatchObject({ code: "worker_timeout", message: "Worker survived SIGKILL" });
		} else {
			exit(signals.at(-1));
			await vi.advanceTimersByTimeAsync(15_000);
			if (refusesOpen) expect(await result).toMatchObject(openError);
			else expect(await result).toEqual({ closed: true });
		}
		expect(kill.mock.calls).toEqual(signals.map((signal) => [signal]));
	} finally {
		exit();
		vi.useRealTimers();
	}
});
const timedOut = (id: string) => ({
	code: "worker_timeout",
	message: `Session ${id} did not close in time and was terminated; unsaved Python variables may be lost`,
});
it.each(["kill", "restart", "shutdown"] as const)("escalates an unresponsive worker on %s", async (verb) => {
	const { child, closing, signals } = unresponsiveChild();
	let launched = 0;
	await start(() => (launched++ ? childFor() : child));
	const { activeSessionId } = await create();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const result = request(verb === "shutdown" ? { type: verb } : { type: verb, activeSessionId }).catch((e) => e);
	await closing;
	await vi.advanceTimersByTimeAsync(40_000);
	expect(await result).toMatchObject(timedOut(activeSessionId));
	expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
	if (verb === "shutdown") return await running;
	expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, state: "stopped" }] });
	// Running the command again finishes.
	await request({ type: verb, activeSessionId });
	expect(await request({ type: "list" })).toMatchObject({
		sessions: verb === "kill" ? [] : [{ activeSessionId, state: "running" }],
	});
});
it("closes every other session on daemon stop when one does not close", async () => {
	const stuck = unresponsiveChild();
	const closed: string[] = [];
	let launched = 0;
	await start(() =>
		launched++
			? childFor((_, r) => {
					if (r.command.type === "close") closed.push("other");
					return undefined;
				})
			: stuck.child,
	);
	const { activeSessionId } = await create("stuck");
	await create("other");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const result = request({ type: "shutdown" }).catch((e) => e);
	await stuck.closing;
	await vi.advanceTimersByTimeAsync(40_000);
	expect(await result).toMatchObject(timedOut(activeSessionId));
	expect(closed).toEqual(["other"]);
	await running;
});
it.each(["succeeds", "fails"] as const)(
	"releases a woken root's mesh wake when its close times out and the release %s",
	async (release) => {
		writeRoster(["a"]);
		const transport = vi.spyOn(cotal, "selectMessageTransport").mockReturnValue({
			kind: "cotal",
			meshRoot: dir,
			config: { space: "test", server: "nats://127.0.0.1:1" },
			followUp: false,
		});
		const endpoint = { sessionId: "mesh-a", activeSessionId: "a", runtimeKind: "top-level" } as const;
		const enrolled = vi
			.spyOn(cotal.CotalMesh.prototype, "enrolledRoot")
			.mockReturnValue({ endpoint, path: join(dir, "a") });
		const parked = Promise.withResolvers<Parameters<cotal.CotalMesh["register"]>[2]>();
		const register = vi.spyOn(cotal.CotalMesh.prototype, "register").mockImplementation(async (_, __, handoff) => {
			parked.resolve(handoff);
		});
		const remove = vi.spyOn(cotal.CotalMesh.prototype, "remove").mockImplementation(async () => {
			if (release === "fails") throw new Error("fixture release failure");
		});
		try {
			const lost = childFor((child, r) => {
				if (r.command.type !== "open") return;
				child.emit("message", { id: r.id, success: false, code: "session_already_active", error: "fixture" });
				return true;
			});
			const { child: woken, closing } = unresponsiveChild((child, r) => {
				if (r.command.type !== "mesh_deliver") return;
				child.emit("message", { id: r.id, success: true, data: { persisted: true } });
				return true;
			});
			let launched = 0;
			await start(() => [lost, woken][launched++] ?? childFor());
			const handoff = await parked.promise;
			const wake = () => handoff({} as Parameters<typeof handoff>[0], "offer", "steer");
			await wake();
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const killed = request({ type: "kill", activeSessionId: "a" }).catch((e) => e);
			await closing;
			await vi.advanceTimersByTimeAsync(40_000);
			expect(await killed).toMatchObject(timedOut("a"));
			expect(remove).toHaveBeenCalledWith("mesh-a", expect.anything());
			await expect(wake()).rejects.toMatchObject({ message: "Mesh recipient is closing" });
			expect(launched).toBe(2);
		} finally {
			transport.mockRestore();
			enrolled.mockRestore();
			register.mockRestore();
			remove.mockRestore();
		}
	},
);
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
it("restores the exact queue on a failed editor handoff and never takes notes", async () => {
	const controller = new DaemonInput();
	controller.bind({
		busy: () => true,
		transcript: () => [],
		append: () => {},
		inject: async () => {},
		run: async () => false,
	});
	controller.suspend("user-stop");
	const first = controller.admit({ type: "user", behavior: "followUp", text: "first" });
	const broker = controller.admitCotal({ customType: "fixture", content: "broker note", display: true }, "followUp");
	const local = controller.admit({
		type: "custom",
		behavior: "nextTurn",
		message: { customType: "fixture", content: "local note", display: true },
	});
	const last = controller.admit({ type: "user", behavior: "steer", text: "last" });
	const original = controller.windowInput();
	const cannotRestore = new Error("editor refused draft");
	expect(() =>
		controller.restoreWindowInput((inputs) => {
			expect(inputs.map(({ text }) => text)).toEqual(["first", "last"]);
			expect(controller.windowInput()).toMatchObject({ paused: true, count: 2, user: [] });
			throw cannotRestore;
		}),
	).toThrow(cannotRestore);
	expect(controller.windowInput()).toEqual(original);
	expect(
		controller.restoreWindowInput((inputs) => expect(inputs.map(({ text }) => text)).toEqual(["first", "last"])),
	).toBe(2);
	await expect(first.completed).resolves.toBeUndefined();
	await expect(last.completed).resolves.toBeUndefined();
	expect(controller.windowInput()).toMatchObject({ paused: true, count: 2, user: [], canRestore: false });
	controller.suspend("dispose");
	await expect(broker).rejects.toThrow("Session disposed");
	await expect(local.completed).rejects.toThrow("Session disposed");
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

// Lease loss is driven by hand: an operator removes the lock and the socket, then starts a successor.
function removeOwnership() {
	rmSync(`${socketPath()}.lock`, { recursive: true });
	rmSync(socketPath());
}
const stateFolder = () => {
	const folder = join(dir, "daemon");
	return {
		names: readdirSync(folder).sort(),
		roster: readFileSync(roster(), "utf8"),
		owner: readFileSync(`${socketPath()}.lock/owner.json`, "utf8"),
		socket: lstatSync(socketPath()).ino,
	};
};

it("refuses another socket in an owned state folder before any write, also through a folder alias", async () => {
	mkdirSync(join(dir, "daemon"));
	chmodSync(join(dir, "daemon"), 0o755);
	await start();
	const mode = () => lstatSync(join(dir, "daemon")).mode & 0o777;
	expect(mode()).toBe(0o700);
	await create();
	// A later mode change must survive a refused start.
	chmodSync(join(dir, "daemon"), 0o750);
	const before = stateFolder();
	symlinkSync(dir, join(dir, "alias"), "dir");
	for (const folder of ["daemon", "alias/daemon"]) {
		vi.stubEnv("PI_AGENT_DAEMON_SOCKET", join(dir, folder, "other.sock"));
		await expect(supervise()).rejects.toMatchObject({ code: "ELOCKED" });
	}
	vi.stubEnv("PI_AGENT_DAEMON_SOCKET", undefined);
	expect(stateFolder()).toEqual(before);
	expect(mode()).toBe(0o750);
});

// A build without --socket holds only the lock beside its default socket.
it.each([
	["the lock of a build without --socket", true, { code: "ELOCKED" }],
	["no lock", false, { message: "Daemon socket already in use" }],
] as const)("never replaces a live daemon's socket when it holds %s", async (_, locked, refusal) => {
	mkdirSync(join(dir, "daemon"));
	const path = socketPath();
	const live = createServer((socket) => socket.end());
	live.listen(path);
	await once(live, "listening");
	const lease = locked ? acquireSessionLease(path) : undefined;
	try {
		const before = lstatSync(path).ino;
		await expect(supervise()).rejects.toMatchObject(refusal);
		expect(lstatSync(path).ino).toBe(before);
		const client = createConnection(path);
		await once(client, "connect");
		client.destroy();
	} finally {
		lease?.release();
		live.close();
		await once(live, "close");
	}
});

// The operating system sets the longest socket path, so find where a plain server stops binding.
async function binds(path: string) {
	const server = createServer();
	const bound = await new Promise<boolean>((resolve) => {
		server.once("error", () => resolve(false));
		server.listen(path, () => resolve(true));
	});
	if (bound) await new Promise((done) => server.close(done));
	return bound;
}

it("refuses a socket path too long to connect to, before it reports ready", async () => {
	mkdirSync(join(dir, "daemon"));
	let path = join(dir, "daemon", "x");
	while (await binds(path)) path += "x";
	vi.stubEnv("PI_AGENT_DAEMON_SOCKET", path);
	const ready = Promise.withResolvers<"ready">();
	const supervised = supervise(
		() => childFor(),
		() => ready.resolve("ready"),
	);
	const outcome = await Promise.race([supervised.catch((error: unknown) => error), ready.promise]);
	try {
		expect(outcome).toMatchObject({ code: "EINVAL" });
		expect(readdirSync(join(dir, "daemon"))).toEqual([]);
	} finally {
		// Only a signal reaches a daemon whose socket path cannot be connected to.
		if (outcome === "ready") {
			process.emit("SIGTERM");
			await supervised;
		}
	}
});

it("leaves no socket when the lease is lost before the socket is published", async () => {
	const listen = Server.prototype.listen;
	const spy = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (this: Server, ...args: unknown[]) {
		const record = `${socketPath()}.lock/owner.json`;
		writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), token: "successor" }));
		return Reflect.apply(listen, this, args);
	});
	const ready = vi.fn();
	try {
		await expect(supervise(() => childFor(), ready)).rejects.toThrow("Session lease not held");
	} finally {
		spy.mockRestore();
	}
	expect(ready).not.toHaveBeenCalled();
	// Only the successor's lock is left: no socket, under either name.
	expect(readdirSync(join(dir, "daemon"))).toEqual(["sdk-v1.sock.lock"]);
});

it("a supervisor that lost its lease changes nothing of its successor's", async () => {
	const held = Promise.withResolvers<() => void>();
	const closed: string[] = [];
	await start(() =>
		childFor((child, r) => {
			if (r.command.type === "close") closed.push("stale");
			if (r.command.type !== "open" || r.command.descriptor.name !== "pending") return;
			held.resolve(() => child.emit("message", { id: r.id, success: true, data: {} }));
			return true;
		}),
	);
	const { activeSessionId } = await create("first");
	const stale = running!;
	const locations = workerLocationFrame(resolveLocations());
	const c = await wire(socketPath());
	try {
		c.send("pending", { type: "create", cwd: dir, name: "pending" }, [], locations);
		const finishOpen = await held.promise;
		removeOwnership();
		await start();
		await create("second");
		const before = stateFolder();

		// The create that was already past the check cannot reach the roster, and its worker is closed.
		finishOpen();
		expect(await c.read()).toMatchObject({
			id: "pending",
			success: false,
			error: expect.stringContaining("Session lease not held"),
		});
		expect(closed).toEqual(["stale"]);
		for (const command of [
			{ type: "create", cwd: dir, name: "late" },
			{ type: "kill", activeSessionId },
			{ type: "restart", activeSessionId },
			{ type: "prompt", activeSessionId, message: "late" },
		]) {
			c.send(command.type, command, [], locations);
			expect(await c.read()).toMatchObject({
				id: command.type,
				success: false,
				error: expect.stringContaining("Session lease not held"),
			});
		}
		expect(stateFolder()).toEqual(before);

		c.send("stop", { type: "shutdown" });
		expect(await c.read()).toMatchObject({ id: "stop", success: true });
		await stale;
		expect(stateFolder()).toEqual(before);
		expect(await request({ type: "list" })).toMatchObject({ sessions: [{ name: "first" }, { name: "second" }] });
	} finally {
		c.close();
	}
});

function takeLease() {
	const record = `${socketPath()}.lock/owner.json`;
	writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), token: "successor" }));
}
// A socket file with no listener, as a killed supervisor leaves it.
async function leaveDeadSocket(path: string) {
	const server = createServer();
	server.listen(`${path}.bound`);
	await once(server, "listening");
	renameSync(`${path}.bound`, path);
	await new Promise((done) => server.close(done));
}

it("replaces a dead socket at its path on start", async () => {
	mkdirSync(join(dir, "daemon"));
	await leaveDeadSocket(socketPath());
	await start();
	expect(await request({ type: "list" })).toMatchObject({ pid: process.pid });
});

it("keeps a successor's socket that appears while a dead one is being probed", async () => {
	mkdirSync(join(dir, "daemon"));
	await leaveDeadSocket(socketPath());
	const successor = createServer((socket) => socket.end());
	const next = join(dir, "daemon", "next");
	successor.listen(next);
	await once(successor, "listening");
	const inode = lstatSync(next).ino;
	const connect = Socket.prototype.connect;
	// The probe is the first connection. Its refusal is handled before the supervisor resumes.
	const spy = vi.spyOn(Socket.prototype, "connect").mockImplementationOnce(function (
		this: Socket,
		...args: unknown[]
	) {
		this.prependOnceListener("error", () => {
			takeLease();
			renameSync(next, socketPath());
		});
		return Reflect.apply(connect, this, args);
	});
	try {
		await expect(supervise(() => childFor())).rejects.toThrow("Session lease not held");
		expect(lstatSync(socketPath()).ino).toBe(inode);
		const client = createConnection(socketPath());
		await once(client, "connect");
		client.destroy();
	} finally {
		spy.mockRestore();
		successor.close();
		await once(successor, "close");
		// Closing unlinks only the name it bound; the renamed socket would make teardown send a shutdown.
		rmSync(socketPath(), { force: true });
	}
});

it("launches no worker for a restart that loses the lease while the old worker closes", async () => {
	const held = Promise.withResolvers<() => void>();
	let holding = true;
	const launch = vi.fn(() =>
		childFor((child, r) => {
			// Hold only the restart's close; a later shutdown closes normally.
			if (r.command.type !== "close" || !holding) return;
			holding = false;
			held.resolve(() => child.emit("message", { id: r.id, success: true, data: {} }));
			return true;
		}),
	);
	await start(launch);
	const { activeSessionId } = await create();
	const restarted = request({ type: "restart", activeSessionId }).catch((error: unknown) => error);
	const finishClose = await held.promise;
	takeLease();
	finishClose();
	expect(await restarted).toMatchObject({ message: expect.stringContaining("Session lease not held") });
	expect(launch).toHaveBeenCalledTimes(1);
	expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, state: "stopped" }] });
});

// The window's environment (#857). Dummy values only; assert on single names, never a whole environment.
function environmentDaemon() {
	const commands: WorkerCommand[] = [];
	const control: { fail?: string; hold?: boolean; held?: () => void } = {};
	let opening = Promise.withResolvers<void>();
	const launch = vi.fn((_env?: NodeJS.ProcessEnv) =>
		sessionChild((child, { id, command }) => {
			commands.push(command);
			if (command.type === "project_fork") {
				child.emit("message", { id, success: true, data: { entries: [], parentSession: "source" } });
				return true;
			}
			if (command.type !== "open") return;
			const { activeSessionId, sessionPath, cwd } = command.descriptor;
			const succeed = () => {
				if (command.mode === "create" && !existsSync(sessionPath)) {
					mkdirSync(dirname(sessionPath), { recursive: true });
					const header = { type: "session", id: activeSessionId, cwd, rlmDepth: 0 };
					writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
				}
				const { id: sessionId } = JSON.parse(readFileSync(sessionPath, "utf8").split("\n")[0]) as { id: string };
				child.emit("message", { id, success: true, data: { endpoint: { activeSessionId, sessionId } } });
			};
			if (control.fail) child.emit("message", { id, success: false, code: "open_failed", error: control.fail });
			else if (control.hold) {
				control.held = succeed;
				opening.resolve();
			} else succeed();
			return true;
		}),
	);
	return {
		launch,
		commands,
		control,
		async held() {
			await opening.promise;
			opening = Promise.withResolvers();
		},
		/** One name in the fork environment of the newest worker. */
		value: (name = "DUMMY_NAME") => launch.mock.calls.at(-1)![0]?.[name],
		child: (index = -1) => launch.mock.results.at(index)!.value as ChildProcess,
		exit(index = -1) {
			const child = this.child(index);
			Object.assign(child, { connected: false, signalCode: "SIGKILL" });
			child.emit("exit", null, "SIGKILL");
		},
	};
}

async function launchWith(environment: unknown, target: object, options = {}) {
	const client = await wire(socketPath());
	sendLaunch(client, target, { ...options, ...(environment === undefined ? {} : { environment }) });
	return client;
}

/** Launch a window with these values, wait for the attachment and close it. */
async function launchAndDetach(value: string | undefined, target: object, options = {}) {
	const client = await launchWith(value === undefined ? undefined : { DUMMY_NAME: value }, target, options);
	try {
		const attached = await nextWireWindow(client);
		await client.end();
		return attached;
	} finally {
		client.close();
	}
}

async function launchReply(client: Awaited<ReturnType<typeof wire>>) {
	for (;;) {
		const frame = await client.read();
		if (typeof frame === "object" && frame !== null && "success" in frame) return frame;
	}
}

it("#857: joins and attach leave the kept environment, and every reopen reuses it", async () => {
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const target = { type: "open", path: transcript("kept"), sessionId: "kept" };
	const { activeSessionId } = await launchAndDetach("first", target);
	expect(daemon.value()).toBe("first");

	await launchAndDetach("joining-running", target);
	const viewer = await wire(socketPath());
	await attachWireWindow(viewer, activeSessionId, workerLocationFrame(resolveLocations()), "kept");
	await viewer.end();
	expect(daemon.launch).toHaveBeenCalledTimes(1);

	await request({ type: "restart", activeSessionId });
	expect(daemon.value()).toBe("first");

	daemon.exit();
	daemon.control.hold = true;
	const woken = request({ type: "wait_for_idle", activeSessionId });
	await daemon.held();
	const joiner = await launchWith({ DUMMY_NAME: "joining-opening" }, target);
	// The join has been read once a later command on the same socket is answered.
	joiner.send("seen", { type: "list" });
	await expect(joiner.read()).resolves.toMatchObject({ id: "seen", success: true });
	daemon.control.hold = false;
	daemon.control.held!();
	await woken;
	await nextWireWindow(joiner);
	await joiner.end();
	expect(daemon.value()).toBe("first");
	expect(daemon.launch).toHaveBeenCalledTimes(3);
	await request({ type: "restart", activeSessionId });
	expect(daemon.value()).toBe("first");

	// A family message wakes the stopped root.
	const sender = await openTranscript(transcript("sender"));
	const senderWorker = daemon.child();
	daemon.exit(-2);
	const sent = once(senderWorker, "family-result");
	senderWorker.emit("message", {
		type: "family_send",
		id: "wake",
		target: activeSessionId,
		delivery: { id: "message", message: "hello" },
	});
	await sent;
	expect(sender.activeSessionId).not.toBe(activeSessionId);
	expect(daemon.value()).toBe("first");

	expect(daemon.commands.map(({ type }) => type)).toEqual(expect.arrayContaining(["open", "apply_launch_options"]));
	expect(JSON.stringify(daemon.commands)).not.toMatch(/DUMMY_NAME|"environment":/);
});

it("#857: only a successful worker open replaces the kept environment", async () => {
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const target = { type: "open", path: transcript("kept"), sessionId: "kept" };
	const { activeSessionId } = await launchAndDetach("first", target);
	daemon.exit();

	daemon.control.fail = "startup failed: first";
	const client = await launchWith({ DUMMY_NAME: "second" }, target);
	try {
		await expect(launchReply(client)).resolves.toMatchObject({
			success: false,
			code: "open_failed",
			error: "startup failed: first",
		});
	} finally {
		client.close();
	}
	// One attempt, with the supplied values and no fallback.
	expect(daemon.launch).toHaveBeenCalledTimes(2);
	expect(daemon.value()).toBe("second");

	daemon.control.fail = undefined;
	await request({ type: "wait_for_idle", activeSessionId });
	expect(daemon.value()).toBe("first");
	daemon.exit();
	await launchAndDetach("third", target);
	await request({ type: "restart", activeSessionId });
	expect(daemon.value()).toBe("third");
});

it.each(["kill", "delete"] as const)("#857: %s drops the kept environment", async (verb) => {
	if (verb === "delete") {
		const transport = vi.spyOn(cotal, "selectMessageTransport").mockReturnValue({
			kind: "cotal",
			meshRoot: dir,
			config: { space: "fixture", server: "nats://127.0.0.1:1" },
			followUp: false,
		});
		const proof = { sessionId: "kept", path: "", principal: "", lifecycleUid: "", publishedName: undefined };
		const enrollment = vi.spyOn(cotal.CotalMesh.prototype, "rootEnrollment").mockReturnValue(proof);
		const remove = vi
			.spyOn(cotal.CotalMesh.prototype, "deleteOwnedRoot")
			.mockImplementation(async (_proof, assertCustody, unlink) => {
				assertCustody();
				unlink();
			});
		onTestFinished(() => {
			for (const spy of [transport, enrollment, remove]) spy.mockRestore();
		});
	}
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const { activeSessionId } = await launchAndDetach("first", { type: "create" }, { name: "kept" });
	const [{ sessionPath }] = ((await request({ type: "list" })) as { sessions: Descriptor[] }).sessions;
	await request({ type: verb, activeSessionId });
	await request({ type: "create", cwd: dir, ...(verb === "kill" && { sessionPath }), name: "kept" });
	expect(daemon.launch).toHaveBeenCalledTimes(2);
	expect(daemon.launch.mock.calls[1][0]).toBeUndefined();
});

it.each([
	{ move: "new", expected: "source" },
	{ move: "fork", expected: "source" },
	{ move: "fork of a missing project", expected: "source" },
	{ move: "import", expected: undefined },
	{ move: "import from another folder", expected: undefined },
	{ move: "switch to a root with values", expected: "own" },
	{ move: "switch to a root without values", expected: undefined },
])("#857: $move gives the target environment $expected", async ({ move, expected }) => {
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const other = join(dir, "other");
	mkdirSync(other);
	const saved = (name: string, cwd: string) => {
		const path = join(dir, `${name}.jsonl`);
		writeFileSync(path, `${JSON.stringify({ type: "session", id: name, cwd })}\n`);
		return path;
	};
	let existing: string | undefined;
	if (move === "switch to a root with values")
		existing = (await launchAndDetach("own", { type: "open", path: saved("hosted", dir), sessionId: "hosted" }))
			.activeSessionId;
	if (move === "switch to a root without values")
		existing = (await openTranscript(saved("hosted", dir))).activeSessionId;
	// The target's worker is gone, so the switch starts it.
	if (existing) daemon.exit();
	const client = await launchWith(
		{ DUMMY_NAME: "source" },
		{ type: "open", path: saved("source", dir), sessionId: "source" },
	);
	try {
		const source = await nextWireWindow(client);
		const sourceWorker = daemon.child();
		let operation: object = { type: "new" };
		if (move === "fork") operation = { type: "fork", entryId: "entry", position: "before" };
		if (existing) operation = { type: "switch", targetId: existing };
		if (move === "import") operation = { type: "import", path: saved("imported", dir) };
		if (move === "import from another folder") operation = { type: "import", path: saved("imported", other) };
		if (move === "fork of a missing project") {
			const cwd = join(dir, "removed");
			operation = { type: "fork_missing", target: { path: saved("missing", cwd), cwd, sessionId: "missing" } };
		}
		const started = daemon.launch.mock.calls.length;
		const reply = moveFrom(sourceWorker, source.bindingId, "move", operation);
		const reserved = (await client.read()) as { bindingId: string; activeSessionId: string };
		client.sendFrame({
			type: "terminal_capabilities",
			bindingId: reserved.bindingId,
			columns: 120,
			rows: 24,
			kittyProtocolActive: false,
			trueColor: false,
			hyperlinks: false,
			images: null,
		});
		await expect(reply).resolves.toMatchObject({ id: "move", success: true });
		expect(daemon.launch).toHaveBeenCalledTimes(started + 1);
		expect(daemon.value()).toBe(expected);
		await request({ type: "restart", activeSessionId: reserved.activeSessionId });
		expect(reserved.activeSessionId).not.toBe(source.activeSessionId);
		expect(daemon.value()).toBe(expected);
	} finally {
		client.close();
	}
});

it.each([
	{ home: "another", anchored: true },
	{ home: "no", anchored: true },
	{ home: "the daemon's", anchored: false },
])("#857: a window with $home HOME keeps the daemon's default product home for child commands", async (row) => {
	const product = join(dir, ".pi-agent");
	vi.stubEnv("HOME", dir);
	vi.stubEnv("PI_AGENT_HOME", undefined);
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const selected = resolveLocations();
	expect(selected.product).toEqual({ path: product, source: "default" });
	const window: Record<string, string> = { PI_AGENT_HOME: join(dir, "not-this") };
	if (row.home !== "no") window.HOME = row.anchored ? join(dir, "window-home") : dir;
	const client = await launchWith(window, { type: "create" });
	try {
		await nextWireWindow(client);
	} finally {
		client.close();
	}
	expect(daemon.value("PI_AGENT_HOME")).toBe(row.anchored ? product : undefined);
	// What a command started by the worker resolves.
	for (const name of ["HOME", "PI_AGENT_HOME"]) vi.stubEnv(name, daemon.value(name));
	const child = resolveLocations();
	vi.stubEnv("HOME", dir);
	expect([child.product.path, child.daemonSocket.path, child.sessionRoot.path]).toEqual([
		product,
		selected.daemonSocket.path,
		selected.sessionRoot.path,
	]);
});

it("#857: an empty environment is not a missing one", async () => {
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const target = { type: "open", path: transcript("empty"), sessionId: "empty" };
	const client = await launchWith({}, target);
	try {
		await nextWireWindow(client);
	} finally {
		client.close();
	}
	// Only the daemon's own location entries.
	expect(Object.keys(daemon.launch.mock.calls[0][0] ?? {}).length).toBe(2);
	expect(daemon.value(ENV_AGENT_DIR)).toBe(dir);
	await create("windowless");
	expect(daemon.launch.mock.calls[1][0]).toBeUndefined();
});

it.each(["DUMMY\nNAME", ""])("#857: accepts the environment name %j", async (name) => {
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const client = await launchWith({ [name]: "kept" }, { type: "create" });
	try {
		await nextWireWindow(client);
	} finally {
		client.close();
	}
	expect(daemon.value(name)).toBe("kept");
});

it.each([
	{ shape: "a string", environment: "DUMMY_NAME=dummy-secret" },
	{ shape: "a number value", environment: { DUMMY_NAME: 857 } },
	{ shape: "a number under a name with a newline", environment: { "DUMMY_NAME\n": 857 } },
	{ shape: "a name with =", environment: { "PI_AGENT_SETTINGS_FILE=/dummy": "dummy-secret" } },
	{ shape: "a name with NUL", environment: { "DUMMY\0NAME": "dummy-secret" } },
	{ shape: "a value with NUL", environment: { DUMMY_NAME: "dummy\0secret" } },
])("#857: refuses an environment that is $shape without naming its content", async ({ environment }) => {
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const client = await launchWith(environment, { type: "create" });
	try {
		expect(await client.read()).toEqual({
			id: "launch",
			success: false,
			code: "invalid_command",
			error: "Invalid command arguments",
		});
	} finally {
		client.close();
	}
	expect(daemon.launch).not.toHaveBeenCalled();
});

it("#857: the daemon writes no environment to a file, a reply or its output", async () => {
	const output = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
	onTestFinished(() => {
		for (const spy of output) spy.mockRestore();
	});
	const daemon = environmentDaemon();
	await start(daemon.launch);
	const target = { type: "open", path: transcript("private"), sessionId: "private" };
	const replies: unknown[] = [];
	for (const environment of [{ DUMMY_NAME: "dummy-secret" }, { DUMMY_NAME: "dummy-secret" }, { DUMMY_NAME: 857 }]) {
		const client = await launchWith(environment, target);
		const read = client.read;
		client.read = async () => {
			const frame = await read();
			replies.push(frame);
			return frame;
		};
		try {
			if (typeof environment.DUMMY_NAME === "number") await launchReply(client);
			else await nextWireWindow(client);
			await client.end();
		} finally {
			client.close();
		}
	}
	replies.push(await request({ type: "list", status: true }));
	await request({ type: "shutdown" });
	await running;
	const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
	expect(files.map((entry) => entry.name)).toContain("roster.json");
	const written = files.map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
	for (const text of [...written, JSON.stringify(replies), JSON.stringify(output.map((spy) => spy.mock.calls))])
		expect(text).not.toMatch(/DUMMY_NAME|dummy-secret/);
});
