import { ChildProcess, fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_AGENT_DIR } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DaemonInput } from "../../src/daemon/input.ts";
import { request, socketPath, type WorkerRequest } from "../../src/daemon/protocol.ts";
import { supervise } from "../../src/daemon/supervisor.ts";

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
it("opens the socket and other roots independently of stalled recovery", async () => {
	const stalled = Promise.withResolvers<() => void>();
	mkdirSync(join(dir, "daemon"));
	const ids = ["stalled", "good"];
	writeFileSync(
		roster(),
		JSON.stringify(
			ids.map((activeSessionId) => ({ activeSessionId, cwd: dir, sessionPath: join(dir, activeSessionId) })),
		),
	);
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
	await vi.advanceTimersByTimeAsync(25000);
	await result;
	expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
	if (verb === "kill") expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
	else await running;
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
