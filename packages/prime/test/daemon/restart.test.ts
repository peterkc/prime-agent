import { type ChildProcess, fork } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, {
	chmodSync,
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import {
	AgentSession,
	CURRENT_SESSION_VERSION,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ModelRuntime,
	resolveLocations,
	type SessionInput,
	type SessionInputPort,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonInput, type HeartbeatActivity } from "../../src/daemon/input.ts";
import { acquireSessionLease, type SessionLease } from "../../src/daemon/lease.ts";
import { AGENT_MESSAGE_CUSTOM_TYPE } from "../../src/daemon/messages.ts";
import {
	type Descriptor,
	type OpenMode,
	type Reply,
	request,
	type WorkerCommand,
	type WorkerOutbound,
} from "../../src/daemon/protocol.ts";
import { DaemonStorage } from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { openHostedSession, serveWorker } from "../../src/daemon/worker.ts";
import ipython from "../../src/ipython.ts";
import { ReplKernelManager } from "../../src/kernel/repl-manager.ts";

const kernelVenvVariable = `${ENV_PREFIX}_KERNEL_VENV`;
let dir: string;
let trace: { label: string; ms: number }[];
let bodyStart = 0;
async function timed<T>(label: string, action: () => Promise<T>) {
	const start = performance.now();
	try {
		return await action();
	} finally {
		trace.push({ label, ms: Math.round(performance.now() - start) });
	}
}
const cleanups: (() => void | Promise<void>)[] = [];
beforeEach(() => {
	trace = [];
	bodyStart = performance.now();
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-restart-")));
	vi.stubEnv(ENV_AGENT_DIR, join(dir, "a"));
	vi.stubEnv("PI_AGENT_HOME", join(dir, "a"));
	vi.stubEnv(
		kernelVenvVariable,
		process.env[kernelVenvVariable] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)),
	);
	mkdirSync(join(dir, "a"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
});
afterEach(async ({ task }) => {
	const body = Math.round(performance.now() - bodyStart);
	const start = performance.now();
	try {
		while (cleanups.length) await cleanups.pop()!();
	} finally {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		vi.unstubAllEnvs();
		console.info("restart timing", task.name, { body, cleanup: Math.round(performance.now() - start), trace });
	}
});

type Root = { activeSessionId: string; sessionPath: string; workerPid: number };
const heldPath = (root: Pick<Root, "sessionPath">) => `${root.sessionPath}.held-inputs.json`;
function transcript(root: Pick<Root, "sessionPath">) {
	return SessionManager.open(root.sessionPath).buildSessionContext().messages;
}
function users(root: Pick<Root, "sessionPath">) {
	return transcript(root)
		.filter((m) => m.role === "user")
		.map((m) =>
			typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
		);
}
async function localModel() {
	const requests: string[] = [];
	const agent = join(dir, "a");
	const held = Promise.withResolvers<void>();
	const preflight = Promise.withResolvers<void>();
	const busyStarted = Promise.withResolvers<void>();
	const busyMarker = join(dir, "busy-marker.log");
	let port = 0;
	const server = createServer(async (req, res) => {
		if (req.url === "/preflight") {
			preflight.resolve();
			return;
		}
		if (req.url === "/busy-started") {
			busyStarted.resolve();
			res.end("ok");
			return;
		}
		let body = "";
		for await (const piece of req) body += piece;
		const last = JSON.parse(body).messages.at(-1);
		const content = typeof last.content === "string" ? last.content : last.content?.[0]?.text;
		requests.push(content);
		if (content === "hold") {
			held.resolve();
			return;
		}
		const busyCode = [
			"import asyncio, http.client",
			`with open(${JSON.stringify(busyMarker)}, "a", encoding="utf-8") as _f:`,
			'    _f.write("started\\n")',
			`_conn = http.client.HTTPConnection("127.0.0.1", ${port})`,
			'_conn.request("GET", "/busy-started")',
			"_conn.getresponse().read()",
			"_conn.close()",
			"await asyncio.Event().wait()",
			"after_busy = 99",
		].join("\n");
		const code =
			last.role === "user"
				? content === "set"
					? "restart_value = 41"
					: content === "read"
						? "print(restart_value + 1)"
						: content === "set-saved"
							? "saved = 41"
							: content === "busy"
								? busyCode
								: content === "read-saved"
									? `print(f"saved={saved}|after={'after_busy' in globals()}")`
									: undefined
				: undefined;
		const delta = code
			? {
					tool_calls: [
						{
							index: 0,
							id: "call_kernel",
							type: "function",
							function: { name: "ipython", arguments: JSON.stringify({ code }) },
						},
					],
				}
			: { content: `answer: ${content}` };
		res.setHeader("content-type", "text/event-stream");
		res.end(
			`data: ${JSON.stringify({ id: "local", object: "chat.completion.chunk", model: "echo", choices: [{ index: 0, delta, finish_reason: code ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	port = (server.address() as AddressInfo).port;
	const url = `http://127.0.0.1:${port}`;
	writeFileSync(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				local: { baseUrl: `${url}/v1`, api: "openai-completions", apiKey: "faux-key", models: [{ id: "echo" }] },
			},
		}),
	);
	writeFileSync(
		join(agent, "settings.json"),
		JSON.stringify({
			defaultProvider: "local",
			defaultModel: "echo",
			retry: { enabled: false, provider: { maxRetries: 0 } },
		}),
	);
	mkdirSync(join(agent, "extensions"));
	writeFileSync(
		join(agent, "extensions", "barrier.ts"),
		`import { existsSync } from 'node:fs'; export default pi => {pi.on('before_agent_start', async e=>{if(e.prompt === 'crash' && existsSync(${JSON.stringify(join(dir, "arm"))})){await fetch(${JSON.stringify(`${url}/preflight`)});}});};`,
	);
	return {
		held: held.promise,
		requests,
		preflight: preflight.promise,
		busyStarted: busyStarted.promise,
		busyMarker,
	};
}

async function daemonFixture(
	launch = () =>
		fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			execArgv: [],
		}),
) {
	const model = await localModel();
	const workers: ChildProcess[] = [];
	let running: Promise<void> | undefined;
	const stop = async () => {
		if (running) {
			await request({ type: "shutdown" });
			await running;
			running = undefined;
		}
	};
	cleanups.push(stop);
	const start = async () => {
		const ready = Promise.withResolvers<void>();
		running = supervise(
			() => {
				const child = launch();
				workers.push(child);
				return child;
			},
			() => ready.resolve(),
		);
		await Promise.race([ready.promise, running]);
	};
	await start();
	const root = (await timed("create", () => request({ type: "create", cwd: dir, name: "lead" }))) as Root;
	const prompt = (message: string) =>
		timed(`prompt ${message}`, () => request({ type: "prompt", activeSessionId: root.activeSessionId, message }));
	const wait = () => timed("wait", () => request({ type: "wait_for_idle", activeSessionId: root.activeSessionId }));
	const restart = () => timed("restart", () => request({ type: "restart", activeSessionId: root.activeSessionId }));
	return { root, prompt, wait, start, stop, restart, workers, ...model };
}

describe("daemon recovery", () => {
	let f: Awaited<ReturnType<typeof daemonFixture>>;
	beforeEach(async () => {
		f = await timed("fixture", () => daemonFixture());
		bodyStart = performance.now();
	});
	it.each(["shutdown", "restart"] as const)(
		"holds local inputs and restores one transcript and kernel after %s",
		async (mode) => {
			await f.prompt("set");
			await f.wait();
			await f.prompt("hold");
			await f.held;
			await f.prompt("one");
			await f.prompt("two");
			if (mode === "shutdown") {
				await timed("stop", f.stop);
				const held = JSON.parse(readFileSync(heldPath(f.root), "utf8"));
				expect(held.map((e: { input: { text: string } }) => e.input.text)).toEqual(["one", "two"]);
				expect(new Set(held.map((e: { id: string }) => e.id)).size).toBe(2);
				expect(statSync(heldPath(f.root)).mode & 0o777).toBe(0o600);
				await timed("start", f.start);
			} else await f.restart();
			await f.wait();
			expect(users(f.root)).toEqual(["set", "hold", "one", "two"]);
			expect(JSON.parse(readFileSync(heldPath(f.root), "utf8"))).toEqual([]);
			const manager = SessionManager.open(f.root.sessionPath);
			expect(manager.getSessionId()).toBe(f.root.activeSessionId);
			expect(manager.getSessionName()).toBe("lead");
			expect(manager.getHeader()).toMatchObject({ rlmDepth: 0 });
			expect(transcript(f.root)).toContainEqual(
				expect.objectContaining({ role: "assistant", stopReason: "aborted" }),
			);
			await f.prompt("read");
			await f.wait();
			expect(transcript(f.root)).toContainEqual(
				expect.objectContaining({
					role: "toolResult",
					content: [expect.objectContaining({ type: "text", text: expect.stringContaining("42") })],
				}),
			);
		},
	);

	it.each(["admission", "recovery"] as const)("does not replay after SIGKILL during %s", async (when) => {
		if (when === "recovery") {
			await f.prompt("hold");
			await f.held;
			await f.prompt("crash");
			await timed("stop", f.stop);
			writeFileSync(join(dir, "arm"), "");
			await timed("start", f.start);
		} else writeFileSync(join(dir, "arm"), "");
		const waiting = when === "admission" ? f.prompt("crash") : f.wait();
		// Settle now and assert after the kill, so a timed-out body leaves no dangling assertion.
		const outcome = waiting.then(
			() => undefined,
			(error: unknown) => error,
		);
		await f.preflight;
		const list = (await request({ type: "list" })) as { sessions: Root[] };
		try {
			if (when === "recovery") expect(JSON.parse(readFileSync(heldPath(f.root), "utf8"))).toEqual([]);
		} finally {
			process.kill(list.sessions[0].workerPid, "SIGKILL");
			expect(await outcome).toMatchObject({ code: "command_result_uncertain" });
		}
		rmSync(join(dir, "arm"));
		await f.wait();
		expect(users(f.root)).not.toContain("crash");
	});

	it("AC-5 hosted restart: preserves prior kernel state and interrupts a busy cell without replay through daemon restart", async () => {
		await f.prompt("set-saved");
		await f.wait();
		await f.prompt("busy");
		await f.busyStarted;
		await f.restart();
		await f.wait();

		expect(readFileSync(f.busyMarker, "utf8").trim().split("\n")).toEqual(["started"]);
		const resultsAfterRestart = transcript(f.root).filter((m): m is ToolResultMessage => m.role === "toolResult");
		expect(resultsAfterRestart).toHaveLength(2);
		expect(resultsAfterRestart[0]?.isError).toBe(false);
		expect(resultsAfterRestart[1]?.isError).toBe(true);

		await f.prompt("read-saved");
		await f.wait();
		const finalResult = transcript(f.root).findLast((m): m is ToolResultMessage => m.role === "toolResult");
		expect(finalResult?.isError).toBe(false);
		expect(finalResult?.content).toEqual([
			expect.objectContaining({ type: "text", text: expect.stringContaining("saved=41|after=False") }),
		]);
		expect(readFileSync(f.busyMarker, "utf8").trim().split("\n")).toEqual(["started"]);
	});

	it.each(["snapshot failure", "preservation failure"] as const)(
		"AC-5 %s (supervisor kill): returns snapshot error to caller and lets a second kill succeed",
		async (save) => {
			const snapshots = join(dir, "a", "session-artifacts", f.root.activeSessionId);
			const snapPath = join(snapshots, "kernel-state.dill");
			if (save === "preservation failure") {
				mkdirSync(snapshots, { recursive: true });
				writeFileSync(snapPath, "broken snapshot");
				chmodSync(snapshots, 0o500);
				cleanups.push(() => chmodSync(snapshots, 0o700));
			}
			await f.prompt("set-saved");
			await f.wait();
			expect(transcript(f.root).filter((m) => m.role === "toolResult")).toMatchObject([{ isError: false }]);
			if (save === "snapshot failure") {
				rmSync(snapPath, { force: true });
				mkdirSync(snapPath, { recursive: true });
			}

			const kill = () => request({ type: "kill", activeSessionId: f.root.activeSessionId });
			const firstError = await kill().catch((error: unknown) => error);
			expect(firstError).toBeInstanceOf(Error);
			const message = (firstError as Error).message;
			expect(message).toMatch(/Final Python snapshot failed/i);
			if (save === "preservation failure") {
				expect(message).toContain(`could not keep the previous snapshot at ${snapPath}.unrestored-`);
				expect(message).toContain("EACCES");
				expect(readFileSync(snapPath, "utf8")).toBe("broken snapshot");
			} else expect(message).not.toMatch(/\bsaved\b/i);
			expect(await kill()).toEqual({ closed: true });
			const listed = (await request({ type: "list" })) as { sessions: Root[] };
			expect(listed.sessions.map((row) => row.activeSessionId)).not.toContain(f.root.activeSessionId);
		},
	);

	it("AC-5 failed save (supervisor restart): returns snapshot error without claiming saved and opens intact on second restart after repair", async () => {
		await f.prompt("set-saved");
		await f.wait();
		const snapPath = join(dir, "a", "session-artifacts", f.root.activeSessionId, "kernel-state.dill");
		rmSync(snapPath, { force: true });
		mkdirSync(snapPath, { recursive: true });

		const firstError = await f.restart().then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(firstError).toBeInstanceOf(Error);
		expect((firstError as Error).message).toMatch(/Final Python snapshot failed/i);
		expect((firstError as Error).message).not.toMatch(/\bsaved\b/i);

		rmSync(snapPath, { recursive: true, force: true });
		const reopened = (await f.restart()) as Root & { state: string };
		expect(reopened).toMatchObject({ activeSessionId: f.root.activeSessionId, state: "running" });
		await f.wait();
		expect(users(f.root)).toEqual(["set-saved"]);

		await f.prompt("after-repair");
		await f.wait();
		expect(users(f.root)).toEqual(["set-saved", "after-repair"]);
	});
});

describe.each([
	{ operation: "snapshot", side: "before", held: [], final: ["hold"] },
	{ operation: "snapshot", side: "after", held: ["one", "two"], final: ["hold", "one", "two"] },
	{ operation: "dequeue", side: "before", held: ["one", "two"], final: ["hold", "one", "two"] },
	{ operation: "dequeue", side: "after", held: ["two"], final: ["hold", "two"] },
])("held-input $operation rename ($side)", ({ operation, side, held, final }) => {
	let f: Awaited<ReturnType<typeof daemonFixture>>;
	let arm: string;
	let boundary: ReturnType<typeof Promise.withResolvers<ChildProcess>>;
	beforeEach(async () => {
		arm = join(dir, "held-rename");
		boundary = Promise.withResolvers<ChildProcess>();
		const script = join(dir, "held-rename.mjs");
		writeFileSync(
			script,
			`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { serveWorker } from ${JSON.stringify(new URL("../../dist/daemon/worker.js", import.meta.url).href)};
const rename = fs.renameSync;
fs.renameSync = function (from, to) {
  if (!to.endsWith(".held-inputs.json") || !fs.existsSync(${JSON.stringify(arm)})) return rename(from, to);
  if (${JSON.stringify(side)} === "after") rename(from, to);
  process.send({ testBoundary: true });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
syncBuiltinESMExports();
await serveWorker(process);
process.exit(0);`,
		);
		f = await daemonFixture(() => {
			const child = fork(script, [], { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
			child.on("message", (frame: object) => {
				if ("testBoundary" in frame) {
					boundary.resolve(child);
					// A failed row must not leave the synchronous fault barrier armed in cleanup.
					cleanups.push(async () => {
						if (child.exitCode !== null || child.signalCode !== null) return;
						const exit = once(child, "exit");
						child.kill("SIGKILL");
						await exit;
					});
				}
			});
			return child;
		});
		await f.prompt("hold");
		await f.held;
		await f.prompt("one");
		await f.prompt("two");
		if (operation === "dequeue") await f.stop();
		writeFileSync(arm, "");
		if (operation === "dequeue") await f.start();
		bodyStart = performance.now();
	});

	it("keeps only the inputs owned by the last published snapshot after SIGKILL", async () => {
		const lost = `Session ${f.root.activeSessionId} did not confirm the close (Worker exited after dispatch); unsaved Python variables may be lost`;
		const stopped = operation === "snapshot" ? expect(f.stop()).rejects.toMatchObject({ message: lost }) : undefined;
		const worker = await boundary.promise;
		const exited = once(worker, "exit");
		rmSync(arm);
		worker.kill("SIGKILL");
		expect(await exited).toEqual([null, "SIGKILL"]);
		await stopped;
		const path = heldPath(f.root);
		const state = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
		expect(state.map((item: { input: { text: string } }) => item.input.text)).toEqual(held);
		expect(users(f.root)).toEqual(["hold"]);
		if (operation === "snapshot") await f.start();
		else await f.restart();
		await f.wait();
		expect(users(f.root)).toEqual(final);
		expect(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : []).toEqual([]);
	});
});

const disposalCases = ["runtime", "session", "empty-ID runtime"] as const;
it.each(disposalCases)("closing one %s keeps another equal-ID kernel alive", async (mode) => {
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: join(dir, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const factory = async ({ sessionManager }: { sessionManager: SessionManager }) => {
		const services = await createAgentSessionServices({
			cwd: dir,
			modelRuntime,
			settingsManager: SettingsManager.inMemory({
				compaction: { enabled: false },
				cacheWarming: "off",
				retry: { enabled: false },
			}),
			resourceLoaderOptions: {
				extensionFactories: [ipython],
				noExtensions: true,
				noSkills: true,
				noContextFiles: true,
			},
		});
		return {
			...(await createAgentSessionFromServices({
				services,
				sessionManager,
				model: faux.getModel(),
				tools: ["ipython"],
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const open = async (sessionManager: SessionManager) => {
		const runtime = await createAgentSessionRuntime(factory, {
			cwd: dir,
			agentDir: join(dir, "a"),
			sessionManager,
		});
		await runtime.session.bindExtensions({});
		cleanups.push(() => runtime.dispose());
		return runtime;
	};
	const empty = () =>
		SessionManager.inMemory(dir, undefined, [
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: "",
				timestamp: new Date().toISOString(),
				cwd: dir,
			},
		]);
	const firstManager = mode === "empty-ID runtime" ? empty() : SessionManager.create(dir, join(dir, "sessions"));
	const path = firstManager.getSessionFile();
	if (path) {
		firstManager.appendSessionInfo("lead");
		firstManager.flushStorage();
	}
	const first = await open(firstManager);
	const second = await open(path ? SessionManager.open(path) : empty());
	expect(first.session.sessionId).toBe(second.session.sessionId);
	if (mode === "empty-ID runtime") expect(first.session.sessionId).toBe("");
	async function cell(runtime: typeof first, code: string) {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await runtime.session.prompt("execute cell");
		const result = runtime.session.messages.findLast((m): m is ToolResultMessage => m.role === "toolResult");
		expect(result?.isError).toBe(false);
		return result?.content;
	}
	await cell(first, "first_value = 1");
	await cell(second, "second_value = 41");
	if (mode === "session") first.session.dispose();
	else await first.dispose();
	expect(await cell(second, "print(second_value + 1)")).toEqual([
		expect.objectContaining({ type: "text", text: expect.stringContaining("42") }),
	]);
});

it.each(["success", "repair failure"] as const)("repairs torn append before writing (%s)", async (mode) => {
	const path = join(dir, "transcript.jsonl");
	const lease = acquireSessionLease(path);
	cleanups.push(() => lease.release());
	const storage = new DaemonStorage(lease);
	storage.createHeader(dir, "id", 0, 2);
	const before = readFileSync(path);
	const writer = join(dir, "writer.cjs");
	writeFileSync(
		writer,
		`require('node:fs').appendFileSync(process.argv[2], '{"type":"custom",\\n');process.send('torn');process.on('message',()=>{});`,
	);
	const child = fork(writer, [path], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
	const exited = once(child, "exit");
	try {
		await once(child, "message");
	} finally {
		child.kill("SIGKILL");
		await exited;
	}
	lease.release();
	const damaged = readFileSync(path);
	const rename = fs.renameSync;
	const fault =
		mode === "repair failure"
			? vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
					if (to === path) throw new Error("repair failed");
					rename(from, to);
				})
			: undefined;
	syncBuiltinESMExports();
	const worker = workerFixture(path);
	const entry = {
		type: "custom" as const,
		customType: "next",
		id: "entry",
		parentId: null,
		timestamp: new Date().toISOString(),
	};
	if (fault) {
		try {
			expect(await worker.open("reopen")).toMatchObject({ success: false, error: "repair failed" });
			expect(readFileSync(path)).toEqual(damaged);
		} finally {
			fault.mockRestore();
			syncBuiltinESMExports();
		}
	} else {
		expect(await worker.open("reopen")).toMatchObject({ success: true });
		await worker.close();
		const reopenedLease = acquireSessionLease(path);
		cleanups.push(() => reopenedLease.release());
		const reopened = new DaemonStorage(reopenedLease);
		reopened.append(path, entry);
		expect(readFileSync(path).subarray(0, before.length)).toEqual(before);
		expect(reopened.read(path)?.at(-1)).toEqual(entry);
	}
});

it("appends without joining a complete entry that lost its final newline", () => {
	const lease = acquireSessionLease(join(dir, "fallback.jsonl"));
	cleanups.push(() => lease.release());
	const path = lease.sessionPath;
	const storage = new DaemonStorage(lease);
	storage.createHeader(dir, "fallback", 0, 2);
	storage.repair(path);
	const before = storage.read(path);
	expect(before).toMatchObject([{ type: "session", id: "fallback" }]);
	const entry = {
		type: "custom" as const,
		customType: "fixture",
		id: "first",
		parentId: null,
		timestamp: "2026-12-06T00:00:00.000Z",
	};
	storage.append(path, entry);
	writeFileSync(path, readFileSync(path, "utf8").trimEnd());
	const next = { ...entry, id: "second", parentId: entry.id };
	storage.append(path, next);
	expect(storage.read(path)).toEqual([...before!, entry, next]);
});

function workerFixture(sessionPath = join(dir, "session.jsonl")) {
	const root: Descriptor = { activeSessionId: "worker-test", cwd: dir, sessionPath };
	const replies: Reply[] = [];
	let paint = "";
	const channel = Object.assign(new EventEmitter(), {
		connected: true,
		send(reply: WorkerOutbound, flushed: () => void) {
			if (reply.type === "session_name_at_open") {
				channel.emit("message", { type: "family_result", reply: { id: reply.id, success: true } });
			} else if (reply.type === "terminal_output") {
				paint += Buffer.from(reply.bytes, "base64").toString("utf8");
				channel.emit("paint");
			} else if (reply.type === "terminal_paint_end") {
				queueMicrotask(() =>
					channel.emit("message", {
						type: "terminal_paint_flushed",
						bindingId: reply.bindingId,
						sequence: reply.sequence,
					}),
				);
			} else if (
				reply.type !== "terminal_mode" &&
				reply.type !== "terminal_question" &&
				reply.type !== "terminal_action" &&
				reply.type !== "terminal_settings" &&
				reply.type !== "terminal_status" &&
				reply.type !== "terminal_closed"
			) {
				if (reply.type === undefined) replies.push(reply);
				channel.emit(reply.id, reply);
			}
			flushed();
			return true;
		},
	});
	const disconnectSignal = new AbortController();
	const running = serveWorker(channel);
	// A failed close is reported to its requester and also rejects worker exit.
	void running.catch(() => {});
	function disconnect() {
		if (channel.connected) {
			channel.connected = false;
			channel.emit("disconnect");
			disconnectSignal.abort();
		}
		return running;
	}
	cleanups.push(async () => {
		await disconnect().catch(() => {});
	});
	let next = 0;
	async function send(command: WorkerCommand): Promise<Reply> {
		const id = String(++next);
		const response = once(channel, id, { signal: disconnectSignal.signal });
		channel.emit("message", { id, command });
		const [reply] = await response;
		return reply;
	}
	return {
		root,
		replies,
		disconnect,
		open: (mode: OpenMode) =>
			send({ type: "open", descriptor: root, locations: resolveLocations(), sessionSetting: null, mode }),
		attach: async (bindingId: string) => {
			const ready = send({ type: "attach_terminal", bindingId });
			channel.emit("message", {
				type: "terminal_capabilities",
				bindingId,
				columns: 120,
				rows: 24,
				kittyProtocolActive: false,
				trueColor: false,
				hyperlinks: false,
				images: null,
			});
			expect(await ready).toMatchObject({ success: true });
			expect(await send({ type: "activate_terminal", bindingId })).toMatchObject({ success: true });
		},
		type: (bindingId: string, text: string) =>
			channel.emit("message", {
				type: "terminal_input",
				bindingId,
				bytes: [Buffer.from(text).toString("base64"), "DQ=="],
			}),
		async rendered(text: string) {
			while (!paint.includes(text)) await once(channel, "paint", { signal: disconnectSignal.signal });
			return paint;
		},
		prompt: (message: string) => send({ type: "prompt", activeSessionId: root.activeSessionId, message }),
		wait: () => send({ type: "wait_for_idle" }),
		abort: () => send({ type: "abort" }),
		close: async () => {
			const reply = await send({ type: "close" });
			await disconnect().catch(() => {});
			return reply;
		},
	};
}

async function openWorkerSession(worker: ReturnType<typeof workerFixture>, mode: OpenMode = "create") {
	let session: AgentSession | undefined;
	const bind = AgentSession.prototype.bindExtensions;
	const observe = vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementationOnce(async function (
		this: AgentSession,
		...args
	) {
		session = this;
		await bind.apply(this, args);
	});
	try {
		expect(await worker.open(mode)).toMatchObject({ success: true });
		if (!session) throw new Error("Worker did not bind extensions");
		return session;
	} finally {
		observe.mockRestore();
	}
}

function heldPrompt(text: string, id = "held-id") {
	return { kind: "local", id, input: { type: "user", text, behavior: "followUp" } };
}
function makeTranscript(worker: ReturnType<typeof workerFixture>) {
	const lease = acquireSessionLease(worker.root.sessionPath);
	try {
		new DaemonStorage(lease).createHeader(dir, worker.root.activeSessionId, 0, 2);
	} finally {
		lease.release();
	}
	return heldPath(worker.root);
}

it.each(["held item", "pause only"] as const)("disconnect during bind preserves %s", async (kind) => {
	await localModel();
	const worker = workerFixture();
	const path = makeTranscript(worker);
	const held = JSON.stringify(kind === "pause only" ? { paused: true } : [heldPrompt("saved")]);
	writeFileSync(path, held);
	const entering = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const closing = Promise.withResolvers<void>();
	const bind = AgentSession.prototype.bindExtensions;
	vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementationOnce(async function (
		this: AgentSession,
		...args
	) {
		await bind.apply(this, args);
		entering.resolve();
		await release.promise;
	});
	const suspend = DaemonInput.prototype.suspend;
	vi.spyOn(DaemonInput.prototype, "suspend").mockImplementationOnce(function (this: DaemonInput, reason) {
		suspend.call(this, reason);
		closing.resolve();
	});
	const rename = fs.renameSync;
	const heldWrites: string[] = [];
	vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (to === path) heldWrites.push(readFileSync(from, "utf8"));
		rename(from, to);
	});
	syncBuiltinESMExports();
	void worker.open("reopen").catch(() => {});
	await entering.promise;
	const disconnected = worker.disconnect();
	await closing.promise;
	release.resolve();
	await disconnected;
	expect(heldWrites).toEqual([]);
	expect(readFileSync(path, "utf8")).toBe(held);
	const reopened = workerFixture(worker.root.sessionPath);
	expect(await reopened.open("reopen")).toMatchObject({ success: true });
	await reopened.wait();
	if (kind === "pause only") {
		expect(await reopened.close()).toMatchObject({ success: true });
		expect(readFileSync(path, "utf8")).toBe(held);
	} else expect(users(worker.root)).toEqual(["saved"]);
});

it.each(["hold", "abort"] as const)("runs final snapshot and reports a failure in %s", async (fault) => {
	const model = await localModel();
	const worker = workerFixture();
	expect(await worker.open("create")).toMatchObject({ success: true });
	await worker.prompt("set");
	await worker.wait();
	const stopKernel = vi.spyOn(ReplKernelManager.prototype, "shutdown");
	let shutdown: Promise<Reply>;
	if (fault === "hold") {
		vi.spyOn(DaemonInput.prototype, "hold").mockImplementationOnce(() => {
			throw new Error("disk refused");
		});
		shutdown = worker.close();
	} else {
		await worker.prompt("hold");
		await model.held;
		await worker.prompt("saved");
		await worker.abort();
		vi.spyOn(AgentSession.prototype, "abort").mockRejectedValueOnce(new Error("abort rejected"));
		shutdown = worker.close();
	}
	const error = vi.spyOn(console, "error");
	const result = await shutdown;
	const reason = fault === "hold" ? "Hold session input: Error: disk refused" : "Abort session: Error: abort rejected";
	expect(result).toMatchObject({ success: false, error: reason });
	expect(error).toHaveBeenCalledWith(reason);
	expect(stopKernel).toHaveBeenCalledWith(expect.objectContaining({ snapshot: true }));
	expect(existsSync(join(dir, "a", "session-artifacts", worker.root.activeSessionId, "kernel-state.dill"))).toBe(true);
	if (fault === "abort")
		expect(JSON.parse(readFileSync(heldPath(worker.root), "utf8"))).toMatchObject([
			{ input: { text: "saved" }, paused: true },
		]);
});

it("AC-5 hosted stop: preserves prior kernel state and interrupts a busy cell without replay across controlled close and reopen", async () => {
	const model = await localModel();
	const worker = workerFixture();
	expect(await worker.open("create")).toMatchObject({ success: true });
	await worker.prompt("set-saved");
	await worker.wait();
	await worker.prompt("busy");
	await model.busyStarted;
	expect(await worker.close()).toMatchObject({ success: true });

	expect(readFileSync(model.busyMarker, "utf8").trim().split("\n")).toEqual(["started"]);
	const resultsAfterStop = transcript(worker.root).filter((m): m is ToolResultMessage => m.role === "toolResult");
	expect(resultsAfterStop).toHaveLength(2);
	expect(resultsAfterStop[0]?.isError).toBe(false);
	expect(resultsAfterStop[1]?.isError).toBe(true);

	const reopened = workerFixture(worker.root.sessionPath);
	expect(await reopened.open("reopen")).toMatchObject({ success: true });
	await reopened.wait();
	await reopened.prompt("read-saved");
	await reopened.wait();
	const finalResult = transcript(worker.root).findLast((m): m is ToolResultMessage => m.role === "toolResult");
	expect(finalResult?.isError).toBe(false);
	expect(finalResult?.content).toEqual([
		expect.objectContaining({ type: "text", text: expect.stringContaining("saved=41|after=False") }),
	]);
	expect(readFileSync(model.busyMarker, "utf8").trim().split("\n")).toEqual(["started"]);
});

it("AC-5 failed save (worker close): returns snapshot error, logs to stderr, and releases the session lease", async () => {
	await localModel();
	const worker = workerFixture();
	expect(await worker.open("create")).toMatchObject({ success: true });
	await worker.prompt("set-saved");
	await worker.wait();

	const snapPath = join(dir, "a", "session-artifacts", worker.root.activeSessionId, "kernel-state.dill");
	rmSync(snapPath, { force: true });
	mkdirSync(snapPath, { recursive: true });

	const consoleError = vi.spyOn(console, "error");
	const reply = await worker.close();
	expect(reply).toMatchObject({
		success: false,
		error: expect.stringMatching(/Final Python snapshot failed/i),
	});
	if (!reply.success) expect(reply.error).not.toMatch(/\bsaved\b/i);
	const logged = consoleError.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
	expect(logged).toMatch(/Extension error \(.*\): Final Python snapshot failed/i);
	expect(statSync(snapPath).isDirectory()).toBe(true);

	const lease = acquireSessionLease(worker.root.sessionPath);
	lease.release();
});

describe("AC-5 failed save (supervisor shutdown)", () => {
	let first: { child: ChildProcess; exited: Promise<unknown[]> };
	let root: Root;

	const launchSupervisor = async () => {
		const child = fork(new URL("../../dist/daemon/supervisor.js", import.meta.url), [], {
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			execArgv: [],
		});
		const exited = once(child, "exit");
		cleanups.push(async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			await request({ type: "shutdown" }).catch(() => {
				child.kill("SIGKILL");
			});
			await exited;
		});
		const [ready] = await once(child, "message");
		expect(ready).toMatchObject({ ready: true });
		return { child, exited };
	};

	beforeEach(async () => {
		await localModel();
		first = await launchSupervisor();
		root = (await request({ type: "create", cwd: dir, name: "lead" })) as Root;
		await request({ type: "prompt", activeSessionId: root.activeSessionId, message: "set-saved" });
		await request({ type: "wait_for_idle", activeSessionId: root.activeSessionId });
		bodyStart = performance.now();
	});

	it("returns snapshot error, exits the supervisor process, and lists the session on a new supervisor", async () => {
		const snapPath = join(dir, "a", "session-artifacts", root.activeSessionId, "kernel-state.dill");
		rmSync(snapPath, { force: true });
		mkdirSync(snapPath, { recursive: true });

		const shutdownError = await request({ type: "shutdown" }).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(shutdownError).toBeInstanceOf(Error);
		expect((shutdownError as Error).message).toMatch(/Final Python snapshot failed/i);
		expect((shutdownError as Error).message).not.toMatch(/\bsaved\b/i);
		expect(await first.exited).toEqual([0, null]);

		rmSync(snapPath, { recursive: true, force: true });
		await launchSupervisor();
		const listed = (await request({ type: "list" })) as { sessions: Root[] };
		expect(listed.sessions).toContainEqual(expect.objectContaining({ activeSessionId: root.activeSessionId }));
	});

	it("names both session IDs and exits the supervisor when two hosted sessions fail to save snapshots", async () => {
		const second = (await request({ type: "create", cwd: dir, name: "second" })) as Root;
		await request({ type: "prompt", activeSessionId: second.activeSessionId, message: "set-saved" });
		await request({ type: "wait_for_idle", activeSessionId: second.activeSessionId });

		const snapPaths = [root.activeSessionId, second.activeSessionId].map((id) =>
			join(dir, "a", "session-artifacts", id, "kernel-state.dill"),
		);
		for (const snapPath of snapPaths) {
			rmSync(snapPath, { force: true });
			mkdirSync(snapPath, { recursive: true });
		}

		const shutdownError = await request({ type: "shutdown" }).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(shutdownError).toBeInstanceOf(Error);
		const message = (shutdownError as Error).message;
		expect(message).toContain(root.activeSessionId);
		expect(message).toContain(second.activeSessionId);
		expect(message).toMatch(/Final Python snapshot failed/i);
		expect(await first.exited).toEqual([0, null]);
	});
});

it("AC-5 failed save (other extension shutdown throw): keeps close succeeding and logs the extension error", async () => {
	await localModel();
	writeFileSync(
		join(dir, "a", "extensions", "shutdown-boom.ts"),
		`export default pi => { pi.on("session_shutdown", () => { throw new Error("other extension shutdown boom"); }); };`,
	);
	const worker = workerFixture();
	expect(await worker.open("create")).toMatchObject({ success: true });
	await worker.prompt("set-saved");
	await worker.wait();

	const consoleError = vi.spyOn(console, "error");
	expect(await worker.close()).toMatchObject({ success: true, data: { closed: true } });
	const logged = consoleError.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
	expect(logged).toMatch(/Extension error \(.*shutdown-boom\.ts\): other extension shutdown boom/);
});

it.each(["healthy snapshot", "never started Python"] as const)(
	"AC-5 close hygiene (%s): closes cleanly with no error output",
	async (mode) => {
		await localModel();
		const worker = workerFixture();
		expect(await worker.open("create")).toMatchObject({ success: true });
		await worker.prompt(mode === "healthy snapshot" ? "set-saved" : "hello");
		await worker.wait();

		const consoleError = vi.spyOn(console, "error");
		const stderrWrite = vi.spyOn(process.stderr, "write");
		expect(await worker.close()).toMatchObject({ success: true, data: { closed: true } });
		expect(consoleError).not.toHaveBeenCalled();
		expect(stderrWrite).not.toHaveBeenCalled();

		const snapPath = join(dir, "a", "session-artifacts", worker.root.activeSessionId, "kernel-state.dill");
		if (mode === "healthy snapshot") expect(statSync(snapPath).isFile()).toBe(true);
		else expect(existsSync(snapPath)).toBe(false);
	},
);

it("a user-stopped queue remains paused until a new prompt after reopen", async () => {
	const model = await localModel();
	const worker = workerFixture();
	expect(await worker.open("create")).toMatchObject({ success: true });
	await worker.prompt("hold");
	await model.held;
	await worker.prompt("saved");
	await worker.abort();
	await worker.close();
	const reopened = workerFixture(worker.root.sessionPath);
	expect(await reopened.open("reopen")).toMatchObject({ success: true });
	await reopened.wait();
	expect(users(worker.root)).toEqual(["hold"]);
	await reopened.prompt("resume");
	await reopened.wait();
	expect(users(worker.root)).toEqual(["hold", "saved", "resume"]);
});

it.each(["worker crash", "worker restart", "supervisor restart", "kill and reopen"] as const)(
	"preserves user stop through %s (#298)",
	async (transition) => {
		const f = await daemonFixture();
		const { activeSessionId, sessionPath } = f.root;
		const path = heldPath(f.root);
		await f.prompt("hold");
		await f.held;
		if (transition === "worker crash") {
			// An older snapshot already owns this row. Stop must not replace it with RAM-only work.
			writeFileSync(path, JSON.stringify([heldPrompt("saved")]));
			await f.prompt("memory only");
		} else await f.prompt("saved");
		await request({ type: "abort", activeSessionId });
		let resumedId = activeSessionId;
		if (transition === "worker crash") {
			expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject([{ ...heldPrompt("saved"), paused: true }]);
			const child = f.workers[0];
			const exited = once(child, "exit");
			child.kill("SIGKILL");
			expect(await exited).toEqual([null, "SIGKILL"]);
		} else if (transition === "worker restart") await f.restart();
		else if (transition === "supervisor restart") {
			await f.stop();
			await f.start();
		} else {
			await request({ type: "kill", activeSessionId });
			resumedId = ((await request({ type: "create", cwd: dir, sessionPath })) as Root).activeSessionId;
		}
		await request({ type: "wait_for_idle", activeSessionId: resumedId });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ paused: true });
		expect(f.requests).toEqual(["hold"]);
		expect(users(f.root)).toEqual(["hold"]);
		await request({ type: "prompt", activeSessionId: resumedId, message: "resume" });
		await request({ type: "wait_for_idle", activeSessionId: resumedId });
		expect(users(f.root)).toEqual(["hold", "saved", "resume"]);
	},
);

it("restores the pause before session_start can send input, and keeps it through a second crash (#298)", async () => {
	const f = await daemonFixture();
	const { activeSessionId } = f.root;
	await request({ type: "abort", activeSessionId });
	writeFileSync(
		join(dir, "a", "extensions", "startup.ts"),
		`export default pi => {
		pi.on("session_start", () => pi.sendUserMessage("startup"));
	};`,
	);
	for (const index of [0, 1]) {
		const child = f.workers[index];
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		expect(await exited).toEqual([null, "SIGKILL"]);
		await f.wait();
		expect(JSON.parse(readFileSync(heldPath(f.root), "utf8"))).toEqual({ paused: true });
		expect(f.requests).toEqual([]);
	}
	await f.prompt("resume");
	await f.wait();
	expect(users(f.root)).toEqual(["startup", "resume"]);
});

it("keeps recovered context-only rows through a second crash and appends them only after resume", async () => {
	const f = await daemonFixture();
	const path = heldPath(f.root);
	await request({ type: "abort", activeSessionId: f.root.activeSessionId });
	const saved = ["first", "second"].map((content) => ({
		kind: "local",
		id: content,
		paused: true,
		input: {
			type: "custom",
			message: { customType: "stop-note", display: true, content },
			behavior: "steer",
			triggerTurn: false,
		},
	}));
	writeFileSync(path, JSON.stringify(saved));
	const notes = () => transcript(f.root).flatMap((message) => (message.role === "custom" ? [message.content] : []));
	for (const index of [0, 1]) {
		const child = f.workers[index];
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		expect(await exited).toEqual([null, "SIGKILL"]);
		await f.wait();
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(saved);
		expect(notes()).toEqual([]);
		expect(f.requests).toEqual([]);
	}
	await f.prompt("resume");
	await f.wait();
	expect(notes()).toEqual(["first", "second"]);
	expect(f.requests).toEqual(["resume"]);
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([]);
});

it.each(["handled", "command", "extension message"] as const)(
	"does not resume held work for %s (#250)",
	async (kind) => {
		const model = await localModel();
		writeFileSync(
			join(dir, "a", "extensions", "stop.ts"),
			`export default pi => {
			pi.on("input", ({ text }) => text === "handled" ? { action: "handled" } : undefined);
			pi.registerCommand("command", { handler: () => pi.appendEntry("command-ran", {}) });
		};`,
		);
		const worker = workerFixture();
		const path = makeTranscript(worker);
		writeFileSync(path, JSON.stringify([{ ...heldPrompt("saved"), paused: true }]));
		const session = await openWorkerSession(worker, "reopen");
		if (kind === "extension message") await session.sendUserMessage("extension input");
		else {
			const prompt = kind === "command" ? "/command" : "handled";
			expect(await worker.prompt(prompt)).toMatchObject({ success: true, data: { disposition: "handled" } });
			if (kind === "command")
				expect(session.sessionManager.getEntries()).toContainEqual(
					expect.objectContaining({ customType: "command-ran" }),
				);
		}
		await worker.wait();
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ paused: true });
		expect(model.requests).toEqual([]);
		expect(users(worker.root)).toEqual([]);
		await worker.prompt("resume");
		await worker.wait();
		expect(users(worker.root)).toEqual(
			kind === "extension message" ? ["saved", "extension input", "resume"] : ["saved", "resume"],
		);
	},
);

it.each(["closing", "user stop"] as const)(
	"handles a streaming prompt across %s without running it (#250)",
	async (boundary) => {
		const model = await localModel();
		const worker = workerFixture();
		const session = await openWorkerSession(worker);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(session.extensionRunner, "hasHandlers").mockImplementation((event) => event === "input");
		vi.spyOn(session.extensionRunner, "emitInput").mockImplementation(async (text) => {
			if (text !== "handled") return { action: "continue" };
			entered.resolve();
			await release.promise;
			return { action: "handled" };
		});
		await worker.prompt("hold");
		await model.held;
		if (boundary === "user stop") await worker.prompt("saved");
		const disposition = vi.fn();
		const prompt = session.prompt("handled", { source: "extension", preflightResult: disposition });
		try {
			await entered.promise;
			if (boundary === "user stop") expect(await worker.abort()).toMatchObject({ success: true });
			else {
				const abort = session.abort.bind(session);
				vi.spyOn(session, "abort").mockImplementationOnce(async (...args) => {
					// Closing has suspended the input controller, but must not finish before the hook answers.
					release.resolve();
					await Promise.allSettled([prompt]);
					await abort(...args);
				});
				expect(await worker.close()).toMatchObject({ success: true });
			}
		} finally {
			release.resolve();
			await prompt;
		}
		expect(disposition).toHaveBeenCalledExactlyOnceWith("handled");
		if (boundary === "user stop") {
			await worker.wait();
			expect(JSON.parse(readFileSync(heldPath(worker.root), "utf8"))).toEqual({ paused: true });
		}
		expect(model.requests).toEqual(["hold"]);
		expect(users(worker.root)).toEqual(["hold"]);
	},
);

it("saves the clear before the held run, and prepares concurrent resume prompts once in delivery order (#298)", async () => {
	await localModel();
	writeFileSync(
		join(dir, "a", "extensions", "observe-input.ts"),
		'export default pi => { pi.on("input", () => {}); };',
	);
	const worker = workerFixture();
	const path = makeTranscript(worker);
	writeFileSync(path, JSON.stringify([{ ...heldPrompt("saved"), paused: true }]));
	const session = await openWorkerSession(worker, "reopen");
	const ready = Promise.withResolvers<void>();
	const first = Promise.withResolvers<void>();
	const prepared: string[] = [];
	const prepare = vi.spyOn(session.extensionRunner, "emitInput").mockImplementation(async (text) => {
		prepared.push(text);
		if (text === "first") {
			ready.resolve();
			await first.promise;
		}
		return { action: "continue" };
	});
	const clears: unknown[] = [];
	const rename = fs.renameSync;
	const observe = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (to === path) clears.push(JSON.parse(readFileSync(from, "utf8")));
		rename(from, to);
	});
	syncBuiltinESMExports();
	const markersAtStart: unknown[] = [];
	const emitBeforeAgentStart = session.extensionRunner.emitBeforeAgentStart.bind(session.extensionRunner);
	const heldRun = vi.spyOn(session.extensionRunner, "emitBeforeAgentStart").mockImplementation((trigger, options) => {
		markersAtStart.push(JSON.parse(readFileSync(path, "utf8")));
		return emitBeforeAgentStart(trigger, options);
	});
	const firstReply = worker.prompt("first");
	try {
		await ready.promise;
		expect(await worker.prompt("second")).toMatchObject({ success: true, data: { disposition: "queued" } });
		const markerAtSecondAdmission = JSON.parse(readFileSync(path, "utf8"));
		expect(markerAtSecondAdmission).toEqual([]);
	} finally {
		first.resolve();
		await firstReply;
		try {
			await worker.wait();
		} finally {
			heldRun.mockRestore();
			observe.mockRestore();
			syncBuiltinESMExports();
			prepare.mockRestore();
		}
	}
	expect(await firstReply).toMatchObject({ success: true, data: { disposition: "queued" } });
	expect(clears).toEqual([[]]);
	expect(markersAtStart).toEqual([[], [], []]);
	expect(prepared).toEqual(["first", "second", "saved"]);
	expect(users(worker.root)).toEqual(["saved", "first", "second"]);
});

it.each(["ready", "no auth", "second stop"] as const)(
	"prepares a resume sent while the stopped run settles: %s (#298)",
	async (outcome) => {
		const model = await localModel();
		writeFileSync(
			join(dir, "a", "extensions", "observe-input.ts"),
			'export default pi => { pi.on("input", () => {}); };',
		);
		const worker = workerFixture();
		const session = await openWorkerSession(worker);
		const path = heldPath(worker.root);
		const ending = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<void>();
		const markers: unknown[] = [];
		const emit = session.extensionRunner.emit.bind(session.extensionRunner);
		vi.spyOn(session.extensionRunner, "emit").mockImplementation(async (event) => {
			if (event.type === "agent_end" && session.isStreaming && model.requests.length === 1) {
				ending.resolve();
				await finish.promise;
			}
			return emit(event);
		});
		const input = session.extensionRunner.emitInput.bind(session.extensionRunner);
		const inputs = vi.spyOn(session.extensionRunner, "emitInput").mockImplementation(async (...args) => {
			if (args[0] === "resume") {
				preparing.resolve();
				if (outcome === "second stop") await prepared.promise;
				resumed.resolve();
			}
			return input(...args);
		});
		await worker.prompt("hold");
		await model.held;
		await worker.prompt("saved");
		const stop = worker.abort();
		try {
			await ending.promise;
			const start = session.extensionRunner.emitBeforeAgentStart.bind(session.extensionRunner);
			vi.spyOn(session.extensionRunner, "emitBeforeAgentStart").mockImplementation((...args) => {
				markers.push(JSON.parse(readFileSync(path, "utf8")));
				return start(...args);
			});
			if (outcome === "no auth") {
				vi.spyOn(session.modelRuntime, "hasConfiguredAuth").mockReturnValue(false);
				vi.spyOn(session.modelRuntime, "checkAuth").mockResolvedValue(undefined);
			}
			const reply = worker.prompt("resume");
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ paused: true });
			expect(inputs.mock.calls.map(([text]) => text)).toEqual(["hold", "saved"]);
			finish.resolve();
			await stop;
			if (outcome === "second stop") {
				expect(await Promise.race([preparing.promise.then(() => "preparing"), reply])).toBe("preparing");
				await worker.abort();
				prepared.resolve();
				await resumed.promise;
				expect(await reply).toMatchObject({ success: false, code: "input_not_delivered" });
			} else if (outcome === "no auth") {
				expect(await reply).toMatchObject({ success: false, error: expect.stringContaining("No API key found") });
			} else expect(await reply).toMatchObject({ success: true, data: { disposition: "queued" } });
			await worker.wait();
			const called = inputs.mock.calls.map(([text]) => text);
			expect(called).toEqual(["hold", "saved", "resume"]);
			if (outcome === "ready") {
				expect(markers).toEqual([[], []]);
				expect(users(worker.root)).toEqual(["hold", "saved", "resume"]);
			} else {
				expect(markers).toEqual([]);
				expect(model.requests).toEqual(["hold"]);
				expect(users(worker.root)).toEqual(["hold"]);
				expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ paused: true });
			}
		} finally {
			finish.resolve();
			prepared.resolve();
			await stop;
		}
	},
);

it("a stop before the scheduled pump answers a held prompt without starting it (#298)", async () => {
	const model = await localModel();
	const worker = workerFixture();
	await openWorkerSession(worker);
	const reply = worker.prompt("saved");
	expect(await worker.abort()).toMatchObject({ success: true });
	expect(await reply).toMatchObject({ success: true, data: { disposition: "queued" } });
	expect(JSON.parse(readFileSync(heldPath(worker.root), "utf8"))).toEqual({ paused: true });
	expect(model.requests).toEqual([]);
	await worker.prompt("resume");
	await worker.wait();
	expect(users(worker.root)).toEqual(["saved", "resume"]);
});

it("keeps attached input interactive through hold and resume without repeating its hook (#505)", async () => {
	const model = await localModel();
	const inputs = join(dir, "inputs.log");
	writeFileSync(
		join(dir, "a", "extensions", "observe-source.ts"),
		`import { appendFileSync } from "node:fs";
		 export default pi => pi.on("input", ({ text, source }) =>
			 appendFileSync(${JSON.stringify(inputs)}, text + ":" + source + ${JSON.stringify("\n")}));`,
	);
	const worker = workerFixture();
	await openWorkerSession(worker);
	await worker.prompt("hold");
	await model.held;
	const bindingId = "window";
	await worker.attach(bindingId);
	worker.type(bindingId, "saved");
	await worker.rendered("saved");
	expect(await worker.abort()).toMatchObject({ success: true });
	worker.type(bindingId, "resume");
	await worker.rendered("answer: resume");
	await worker.wait();
	expect(readFileSync(inputs, "utf8")).toBe("hold:rpc\nsaved:interactive\nresume:interactive\n");
	expect(model.requests).toEqual(["hold", "saved", "resume"]);
	expect(users(worker.root)).toEqual(["hold", "saved", "resume"]);
});

it.each([
	["RPC", undefined],
	["attached window", "window"],
] as const)("returns the stop error once to a deferred %s prompt (#505)", async (_client, bindingId) => {
	const model = await localModel();
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	if (bindingId) await worker.attach(bindingId);
	const settling = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const emit = session.extensionRunner.emit.bind(session.extensionRunner);
	vi.spyOn(session.extensionRunner, "emit").mockImplementation(async (event) => {
		if (event.type === "agent_settled") {
			settling.resolve();
			await finish.promise;
		}
		return emit(event);
	});
	let reply: Promise<Reply | undefined> | undefined;
	try {
		if (bindingId) worker.type(bindingId, "first");
		else await worker.prompt("first");
		await settling.promise;
		if (bindingId) worker.type(bindingId, "late");
		else reply = worker.prompt("late").catch(() => undefined);
		expect(await worker.abort()).toMatchObject({ success: true });
	} finally {
		finish.resolve();
		await worker.wait();
	}
	expect(JSON.parse(readFileSync(heldPath(worker.root), "utf8"))).toEqual({ paused: true });
	if (bindingId) {
		const paint = await worker.rendered("Input interrupted before delivery");
		expect(paint.match(/Input interrupted before delivery/g)).toHaveLength(1);
	}
	// Disconnect releases a pending IPC request if the worker never answered it.
	expect(await worker.close()).toMatchObject({ success: true });
	if (!bindingId) {
		const refused = await reply;
		expect(refused).toMatchObject({ success: false, error: "Input interrupted before delivery" });
		expect(worker.replies.filter(({ id }) => id === refused?.id)).toEqual([refused]);
	}
	expect(model.requests).toEqual(["first"]);
	expect(users(worker.root)).toEqual(["first"]);
});

it("blocks commands deferred before a user stop but accepts new commands (#298)", async () => {
	const model = await localModel();
	writeFileSync(
		join(dir, "a", "extensions", "record.ts"),
		`export default pi => {
		pi.registerCommand("record", { handler: (text) => pi.appendEntry("command-ran", text) });
		pi.on("agent_settled", () => { pi.sendUserMessage("/record from extension", { expandPromptTemplates: true }); });
	};`,
	);
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	const settling = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const emit = session.extensionRunner.emit.bind(session.extensionRunner);
	vi.spyOn(session.extensionRunner, "emit").mockImplementation(async (event) => {
		const result = await emit(event);
		if (event.type === "agent_settled") {
			settling.resolve();
			await finish.promise;
		}
		return result;
	});
	const reported = vi.spyOn(session.extensionRunner, "emitError");
	const recorded = () =>
		session.sessionManager
			.getEntries()
			.flatMap((entry) => (entry.type === "custom" && entry.customType === "command-ran" ? [entry.data] : []));
	try {
		await worker.prompt("first");
		await settling.promise;
		const reply = worker.prompt("/record before stop");
		expect(await worker.abort()).toMatchObject({ success: true });
		finish.resolve();
		expect(await reply).toMatchObject({ success: false, error: "Input interrupted before delivery" });
		expect(reported).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				event: "send_user_message",
				error: "Input interrupted before delivery",
			}),
		);
		expect(recorded()).toEqual([]);
		expect(await worker.prompt("/record after stop")).toMatchObject({
			success: true,
			data: { disposition: "handled" },
		});
		expect(recorded()).toEqual(["after stop"]);
		expect(model.requests).toEqual(["first"]);
	} finally {
		finish.resolve();
		await worker.wait();
	}
});

it("a second stop rejects a resume still in its input hook (#298)", async () => {
	const model = await localModel();
	writeFileSync(
		join(dir, "a", "extensions", "observe-input.ts"),
		'export default pi => { pi.on("input", () => {}); };',
	);
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	expect(await worker.abort()).toMatchObject({ success: true });
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	const hooks = vi.spyOn(session.extensionRunner, "emitInput").mockImplementationOnce(async () => {
		preparing.resolve();
		await release.promise;
		finished.resolve();
		return { action: "continue" };
	});
	const stale = worker.prompt("interrupted resume");
	try {
		await preparing.promise;
		expect(await worker.abort()).toMatchObject({ success: true });
	} finally {
		release.resolve();
		await finished.promise;
		hooks.mockRestore();
	}
	expect(await stale).toMatchObject({ success: false, code: "input_not_delivered" });
	await worker.wait();
	expect(JSON.parse(readFileSync(heldPath(worker.root), "utf8"))).toEqual({ paused: true });
	expect(model.requests).toEqual([]);
	expect(await worker.prompt("resume")).toMatchObject({ success: true, data: { disposition: "started" } });
	await worker.wait();
	expect(users(worker.root)).toEqual(["resume"]);
});

it("a stop during preparation of a selected follow-up prevents its delivery and replay (#253)", async () => {
	const model = await localModel();
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	const starting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const emitBeforeAgentStart = session.extensionRunner.emitBeforeAgentStart.bind(session.extensionRunner);
	const hook = vi
		.spyOn(session.extensionRunner, "emitBeforeAgentStart")
		.mockImplementation(async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "late follow-up") {
				starting.resolve();
				await release.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		});
	const runStarted = vi.fn();
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "agent_start") runStarted();
	});
	const queued = session.followUp("late follow-up");
	try {
		await starting.promise;
		expect(await queued).toBe("queued");
		const stopping = worker.abort();
		release.resolve();
		expect(await stopping).toMatchObject({ success: true });
		await worker.wait();
		expect(model.requests).toEqual([]);
		expect(runStarted).not.toHaveBeenCalled();
	} finally {
		release.resolve();
		await worker.wait();
		hook.mockRestore();
		unsubscribe();
	}
	await worker.prompt("resume");
	await worker.wait();
	expect(users(worker.root)).toEqual(["resume"]);
});

it("appends context-only notes while stopped but holds nextTurn for the next trigger", async () => {
	const model = await localModel();
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	await worker.abort();
	const note = (text: string) => ({ customType: "test-note", content: text, display: true });
	const notes = () =>
		transcript(worker.root).flatMap((message) => (message.role === "custom" ? [message.content] : []));
	await session.sendCustomMessage(note("next"), { deliverAs: "nextTurn" });
	await session.sendCustomMessage(note("now"));
	await worker.wait();
	expect(model.requests).toEqual([]);
	expect(notes()).toEqual(["now"]);
	await worker.prompt("resume");
	await worker.wait();
	expect(users(worker.root)).toEqual(["resume"]);
	expect(notes()).toEqual(["now", "next"]);
});

it("acknowledges repeated stops with no run active (#298)", async () => {
	const model = await localModel();
	const worker = workerFixture();
	await openWorkerSession(worker);
	for (let stop = 0; stop < 2; stop++) {
		expect(await worker.abort()).toMatchObject({ success: true, data: { aborted: true } });
		expect(JSON.parse(readFileSync(heldPath(worker.root), "utf8"))).toEqual({ paused: true });
	}
	await worker.wait();
	expect(model.requests).toEqual([]);
});

it.each(["stop", "resume"] as const)("a failed %s save does not allow delivery (#298)", async (operation) => {
	const model = await localModel();
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	const path = heldPath(worker.root);
	const rename = fs.renameSync;
	let fail = false;
	const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (fail && to === path) throw new Error("held file save failed");
		rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		await worker.prompt("hold");
		await model.held;
		await worker.prompt("saved");
		fail = operation === "stop";
		const stopped = await worker.abort();
		if (operation === "stop") expect(stopped).toMatchObject({ success: false, error: "held file save failed" });
		else expect(stopped).toMatchObject({ success: true });
		await worker.wait();
		expect(transcript(worker.root).at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(users(worker.root)).toEqual(["hold"]);
		await session.sendUserMessage("held while stopped");
		if (operation === "resume") {
			fail = true;
			expect(await worker.prompt("failed resume")).toMatchObject({ success: false, error: "held file save failed" });
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ paused: true });
		}
		await worker.wait();
		expect(model.requests).toEqual(["hold"]);
		fail = false;
		expect(await worker.abort()).toMatchObject({ success: true });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ paused: true });
		await worker.prompt("resume");
		await worker.wait();
		expect(users(worker.root)).toEqual(["hold", "saved", "held while stopped", "resume"]);
	} finally {
		fault.mockRestore();
		syncBuiltinESMExports();
	}
});

it("does not clear the pause when prompt preparation fails", async () => {
	const model = await localModel();
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	await worker.abort();
	const missing = vi.spyOn(session, "model", "get").mockReturnValue(undefined);
	try {
		expect(await worker.prompt("no model")).toMatchObject({
			success: false,
			error: expect.stringContaining("No model selected"),
		});
	} finally {
		missing.mockRestore();
	}
	await worker.wait();
	expect(model.requests).toEqual([]);
	expect(JSON.parse(readFileSync(heldPath(worker.root), "utf8"))).toEqual({ paused: true });
	expect(await worker.prompt("resume")).toMatchObject({ success: true, data: { disposition: "started" } });
	await worker.wait();
	expect(users(worker.root)).toEqual(["resume"]);
});

it.each(["schema mismatch", "duplicate ID"] as const)("opens after quarantining held file: %s", async (kind) => {
	const model = await localModel();
	const worker = workerFixture();
	const path = makeTranscript(worker);
	const data =
		kind === "schema mismatch" ? '[{"kind":"invalid"}]\n' : JSON.stringify([heldPrompt("one"), heldPrompt("two")]);
	writeFileSync(path, data);
	const rejected = `${path}.rejected`;
	if (kind === "duplicate ID") writeFileSync(rejected, "previous rejection");
	const error = vi.spyOn(console, "error");
	expect(await worker.open("reopen")).toMatchObject({ success: true });
	const moved = kind === "schema mismatch" ? rejected : globSync(`${rejected}.*`)[0];
	expect(moved, "rejected held file").toBeDefined();
	expect(readFileSync(moved, "utf8")).toBe(data);
	if (kind === "duplicate ID") expect(readFileSync(rejected, "utf8")).toBe("previous rejection");
	expect(error.mock.calls.filter(([line]) => String(line).includes("Held input file moved"))).toHaveLength(1);
	await worker.prompt("hold");
	await model.held;
	await worker.prompt("new input");
	await worker.close();
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject([{ input: { text: "new input" } }]);
});

it("replays a queued custom message without display on the next prompt", async () => {
	await localModel();
	const extension = join(dir, "a", "extensions", "next-turn.ts");
	writeFileSync(
		extension,
		`export default pi => pi.on("session_start", async () => {
		await pi.sendMessage({ customType: "queued-note", content: "held note" }, { deliverAs: "nextTurn" });
	});`,
	);
	const worker = workerFixture();
	expect(await worker.open("create")).toMatchObject({ success: true });
	expect(await worker.close()).toMatchObject({ success: true });
	const path = heldPath(worker.root);
	const pending = JSON.parse(readFileSync(path, "utf8"));
	expect(pending).toMatchObject([
		{ input: { behavior: "nextTurn", message: { customType: "queued-note", content: "held note" } } },
	]);
	expect(pending[0].input.message).not.toHaveProperty("display");
	rmSync(extension);
	const reopened = workerFixture(worker.root.sessionPath);
	expect(await reopened.open("reopen")).toMatchObject({ success: true });
	expect(existsSync(`${path}.rejected`)).toBe(false);
	await reopened.prompt("continue");
	await reopened.wait();
	expect(transcript(worker.root).filter((entry) => entry.role === "custom")).toMatchObject([
		{ customType: "queued-note", content: "held note" },
	]);
});

it("saves the good held rows beside unreadable ones and runs them once after reopen (#222)", async () => {
	const model = await localModel();
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	await worker.prompt("hold");
	await model.held;
	// The property name is what the circular encoding error quotes.
	const circular: Record<string, unknown> = {};
	circular.PRIVATE = circular;
	const note = (content: string, details?: unknown) =>
		session.sendCustomMessage({ customType: "note", content, display: true, details }, { deliverAs: "nextTurn" });
	await note("first good");
	await note("PRIVATE bigint", 1n);
	await note("PRIVATE circular", circular);
	await note("PRIVATE schema", {
		toJSON: () => {
			throw new Error("PRIVATE toJSON");
		},
	});
	// Readable as the live object, but not as the text it encodes to.
	const content = [{ type: "text" as const, text: "PRIVATE" }];
	await session.sendCustomMessage(
		{ customType: "note", content: Object.assign(content, { toJSON: () => [{ type: "PRIVATE" }] }), display: true },
		{ deliverAs: "nextTurn" },
	);
	await note("second good");
	await worker.prompt("saved");
	const error = vi.spyOn(console, "error");
	const reason = "Hold session input: Error: Invalid held inputs not saved: 4";
	expect(await worker.close()).toMatchObject({ success: false, error: reason });
	expect(error.mock.calls.flat().join("\n")).not.toContain("PRIVATE");
	const saved = readFileSync(heldPath(worker.root), "utf8");
	expect(saved).not.toContain("PRIVATE");
	expect(JSON.parse(saved)).toMatchObject([
		{ input: { message: { content: "first good" } } },
		{ input: { message: { content: "second good" } } },
		{ input: { text: "saved" } },
	]);
	const reopened = workerFixture(worker.root.sessionPath);
	expect(await reopened.open("reopen")).toMatchObject({ success: true });
	await reopened.wait();
	expect(users(worker.root)).toEqual(["hold", "saved"]);
	expect(transcript(worker.root).flatMap((m) => (m.role === "custom" ? [m.content] : []))).toEqual([
		"first good",
		"second good",
	]);
	expect(existsSync(`${heldPath(worker.root)}.rejected`)).toBe(false);
});

function nextTurnNote(content: string) {
	return {
		type: "custom",
		behavior: "nextTurn",
		message: { customType: "queued-note", content, display: false },
	} as const;
}

async function queuedAuthFixture() {
	const faux = fauxProvider();
	const provider = faux.getModel().provider;
	const agentDir = join(dir, "a");
	const authPath = join(agentDir, "auth.json");
	writeFileSync(authPath, JSON.stringify({ [provider]: { type: "api_key", key: "queued-test-key" } }));
	const modelRuntime = await ModelRuntime.create({ authPath, modelsPath: null });
	modelRuntime.registerNativeProvider({
		...faux.provider,
		auth: {
			apiKey: {
				name: "Faux key",
				resolve: async ({ credential }) => (credential ? { auth: { apiKey: credential.key } } : undefined),
			},
		},
	});
	await modelRuntime.refresh({ providers: [provider], allowNetwork: false });
	mkdirSync(join(agentDir, "extensions"));
	writeFileSync(
		join(agentDir, "extensions", "observe-input.ts"),
		'export default pi => { pi.on("input", () => {}); };',
	);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
	const descriptor = { activeSessionId: "queued-auth", cwd: dir, sessionPath: join(dir, "queued-auth.jsonl") };
	async function open(mode: "create" | "reopen") {
		const hosted = await openHostedSession({
			descriptor,
			agentDir,
			modelRuntime,
			selection: { model: faux.getModel() },
			mode,
		});
		cleanups.push(() => hosted.close("restart"));
		return hosted;
	}
	return { faux, provider, descriptor, open, modelRuntime, ...(await open("create")) };
}

it.each(["finish", "restart", "user-stop"] as const)(
	"hands an earlier preparing resume to the run before %s (#298)",
	async (ending) => {
		const selected = Promise.withResolvers<void>();
		const bind = DaemonInput.prototype.bind;
		vi.spyOn(DaemonInput.prototype, "bind").mockImplementationOnce(function (this: DaemonInput, port) {
			bind.call(this, {
				...port,
				run(inputs, valid) {
					if (inputs[0]?.type === "user" && inputs[0].text === "first") selected.resolve();
					return port.run(inputs, valid);
				},
			});
		});
		const { faux, descriptor, session, inputController, close, open } = await queuedAuthFixture();
		faux.setResponses([
			fauxAssistantMessage("warm"),
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("second reply"),
		]);
		await session.prompt("warm");
		await inputController.waitForIdle();
		await session.abort({ reason: "user-stop" });
		inputController.savePause(true);
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const emitInput = session.extensionRunner.emitInput.bind(session.extensionRunner);
		const prepare = vi.spyOn(session.extensionRunner, "emitInput").mockImplementation(async (...args) => {
			if (args[0] === "first") {
				preparing.resolve();
				await release.promise;
			}
			return emitInput(...args);
		});
		const rejected = vi.spyOn(inputController, "notDelivered");
		const preflightResult = vi.fn();
		const first = session.prompt("first", { source: "rpc", preflightResult }).then(
			() => ({ disposition: preflightResult.mock.calls[0]?.[0] }),
			(error: unknown) => ({ error }),
		);
		let closing: Promise<void> | undefined;
		try {
			await preparing.promise;
			await session.prompt("second");
			await selected.promise;
			if (ending === "restart") closing = close("restart");
			if (ending === "user-stop") {
				await session.abort({ reason: "user-stop" });
				inputController.savePause(true);
			}
			// Once the run took first, suspension must let the run settle it or retain it for restart.
			expect(rejected).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await inputController.waitForIdle();
			await closing;
		}
		expect(prepare.mock.calls.map(([text]) => text)).toEqual(["first", "second"]);
		if (ending === "user-stop") {
			expect(await first).toEqual({
				error: expect.objectContaining({ message: "Input interrupted before delivery" }),
			});
			expect(preflightResult).not.toHaveBeenCalled();
			expect(JSON.parse(readFileSync(heldPath(descriptor), "utf8"))).toEqual({ paused: true });
			expect(users(descriptor)).toEqual(["warm"]);
			expect(faux.state.callCount).toBe(1);
			return;
		}
		if (ending === "restart") {
			expect(await first).toEqual({ disposition: "queued" });
			expect(preflightResult).toHaveBeenCalledExactlyOnceWith("queued");
			expect(JSON.parse(readFileSync(heldPath(descriptor), "utf8"))).toMatchObject([
				{ input: { text: "first" } },
				{ input: { text: "second" } },
			]);
			const reopened = await open("reopen");
			await reopened.inputController.waitForIdle();
		} else {
			expect(await first).toEqual({ disposition: "started" });
			expect(preflightResult).toHaveBeenCalledExactlyOnceWith("started");
		}
		expect(users(descriptor)).toEqual(["warm", "first", "second"]);
		expect(faux.state.callCount).toBe(3);
	},
);

it.each(["taken", "still queued", "save fails"] as const)(
	"answers a normal daemon prompt at restart when %s (#298)",
	async (outcome) => {
		const model = await localModel();
		writeFileSync(
			join(dir, "a", "extensions", "observe-input.ts"),
			'export default pi => { pi.on("input", () => {}); };',
		);
		const worker = workerFixture();
		const session = await openWorkerSession(worker);
		expect(await worker.prompt("warm")).toMatchObject({ success: true });
		await worker.wait();
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const emitInput = session.extensionRunner.emitInput.bind(session.extensionRunner);
		const hook = vi.spyOn(session.extensionRunner, "emitInput").mockImplementation(async (...args) => {
			preparing.resolve();
			await release.promise;
			return emitInput(...args);
		});
		const rename = fs.renameSync;
		const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (outcome === "save fails" && to === heldPath(worker.root)) throw new Error("held file save failed");
			rename(from, to);
		});
		syncBuiltinESMExports();
		const reply = worker.prompt("pending");
		try {
			if (outcome !== "still queued") {
				expect(await Promise.race([preparing.promise.then(() => "preparing"), reply])).toBe("preparing");
			}
			const closing = worker.close();
			release.resolve();
			const closed = await closing;
			expect(hook).toHaveBeenCalledTimes(outcome === "still queued" ? 0 : 1);
			if (outcome === "taken") {
				expect(await reply).toMatchObject({ success: true, data: { disposition: "queued" } });
			} else expect(await reply).toMatchObject({ success: false, error: "Session disposed" });
			if (outcome === "save fails") {
				expect(closed).toMatchObject({ success: false, error: expect.stringContaining("held file save failed") });
				expect(existsSync(heldPath(worker.root))).toBe(false);
			} else {
				expect(closed).toMatchObject({ success: true });
				expect(JSON.parse(readFileSync(heldPath(worker.root), "utf8"))).toMatchObject([
					{ input: { text: "pending" } },
				]);
			}
		} finally {
			release.resolve();
			fault.mockRestore();
			syncBuiltinESMExports();
			hook.mockRestore();
		}
		const reopened = workerFixture(worker.root.sessionPath);
		await openWorkerSession(reopened, "reopen");
		await reopened.wait();
		const expected = outcome === "save fails" ? ["warm"] : ["warm", "pending"];
		expect(model.requests).toEqual(expected);
		expect(users(worker.root)).toEqual(expected);
	},
);

it("uses replacement credentials for a queued follow-up (#251)", async () => {
	const { faux, provider, descriptor, inputController, session, modelRuntime } = await queuedAuthFixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const keys: (string | undefined)[] = [];
	faux.setResponses([
		async (_context, options) => {
			keys.push(options?.apiKey);
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("first reply");
		},
		(_context, options) => {
			keys.push(options?.apiKey);
			return fauxAssistantMessage("queued reply");
		},
	]);
	const first = session.prompt("first");
	try {
		expect(await Promise.race([entered.promise.then(() => "entered"), first.then(() => "finished")])).toBe("entered");
		expect(await session.followUp("queued")).toBe("queued");
		await modelRuntime.setRuntimeApiKey(provider, "replacement-test-key");
	} finally {
		release.resolve();
		await first;
		await inputController.waitForIdle();
	}
	expect(keys).toEqual(["queued-test-key", "replacement-test-key"]);
	expect(users(descriptor)).toEqual(["first", "queued"]);
	expect(session.getLastAssistantText()).toBe("queued reply");
});

it("records each queued prompt refused after credentials are removed and delivers its held note later (#251)", async () => {
	const { faux, provider, descriptor, inputController, session, modelRuntime } = await queuedAuthFixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	faux.setResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("first reply");
		},
	]);
	const input = vi.spyOn(session.extensionRunner, "emitInput");
	const starting = vi.spyOn(session.extensionRunner, "emitBeforeAgentStart");
	const first = session.prompt("first");
	let note: ReturnType<DaemonInput["admit"]>;
	try {
		expect(await Promise.race([entered.promise.then(() => "entered"), first.then(() => "finished")])).toBe("entered");
		for (const text of ["held user input", "second held input"]) {
			const disposition = vi.fn();
			await session.prompt(text, { source: "rpc", streamingBehavior: "followUp", preflightResult: disposition });
			expect(disposition).toHaveBeenCalledExactlyOnceWith("queued");
		}
		note = inputController.admit(nextTurnNote("held note"));
		await modelRuntime.logout(provider);
	} finally {
		release.resolve();
		await first;
		await inputController.waitForIdle();
	}
	expect(faux.state.callCount).toBe(1);
	expect(starting).toHaveBeenCalledTimes(1);
	expect(input.mock.calls.map(([text]) => text)).toEqual(["first", "held user input", "second held input"]);
	const refusedReply = {
		role: "assistant",
		stopReason: "error",
		provider,
		model: faux.getModel().id,
		errorMessage: expect.stringContaining(`No API key found for ${provider}`),
	};
	expect(transcript(descriptor).slice(-4)).toMatchObject([
		{ role: "user", content: [{ type: "text", text: "held user input" }] },
		refusedReply,
		{ role: "user", content: [{ type: "text", text: "second held input" }] },
		refusedReply,
	]);
	expect(transcript(descriptor).filter((message) => message.role === "custom")).toEqual([]);

	await modelRuntime.setRuntimeApiKey(provider, "replacement-test-key");
	faux.setResponses([fauxAssistantMessage("resume reply")]);
	await session.prompt("new trigger");
	await inputController.waitForIdle();
	await expect(note.completed).resolves.toBeUndefined();
	expect(users(descriptor)).toEqual(["first", "held user input", "second held input", "new trigger"]);
	expect(transcript(descriptor).filter((message) => message.role === "custom")).toMatchObject([
		{ content: "held note" },
	]);
});

function queuedCustomTrigger(content: string) {
	return {
		type: "custom",
		triggerTurn: true,
		message: { customType: "queued-trigger", content, display: true },
	} as const;
}

it("does not count a recovered extension prompt as outside input at the compaction limit (#251)", async () => {
	const { faux, descriptor, close, open } = await queuedAuthFixture();
	await close("restart");
	const saved = heldPrompt("extension prompt");
	writeFileSync(heldPath(descriptor), JSON.stringify([{ ...saved, input: { ...saved.input, source: "extension" } }]));
	const bind = AgentSession.prototype.bindExtensions;
	vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementationOnce(async function (
		this: AgentSession,
		...args
	) {
		await bind.apply(this, args);
		// Seed the exhausted budget before the next request makes the cutoff decision.
		Object.assign(this, { _unproductiveThresholdCompactions: 3 });
	});
	faux.setResponses([fauxAssistantMessage("unexpected continuation")]);
	const reopened = await open("reopen");
	await reopened.inputController.waitForIdle();
	expect(users(descriptor)).toEqual(["extension prompt"]);
	expect(faux.state.callCount).toBe(0);
});

it("a user stop during run-start auth prevents even the start hook (#251)", async () => {
	const { faux, descriptor, inputController, session, modelRuntime } = await queuedAuthFixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(false);
	vi.spyOn(modelRuntime, "checkAuth").mockImplementationOnce(async () => {
		entered.resolve();
		await release.promise;
		return { type: "api_key" };
	});
	const starting = vi.spyOn(session.extensionRunner, "emitBeforeAgentStart");
	const ticket = inputController.admit(queuedCustomTrigger("interrupted"));
	try {
		expect(await Promise.race([entered.promise.then(() => "entered"), ticket.completed.then(() => "finished")])).toBe(
			"entered",
		);
		await session.abort({ reason: "user-stop" });
		inputController.savePause(true);
	} finally {
		release.resolve();
		await inputController.waitForIdle();
	}
	await expect(ticket.completed).rejects.toThrow("Input interrupted before delivery");
	expect(starting).not.toHaveBeenCalled();
	expect(faux.state.callCount).toBe(0);
	expect(transcript(descriptor)).toEqual([]);
	expect(JSON.parse(readFileSync(heldPath(descriptor), "utf8"))).toEqual({ paused: true });
});

it("retains a selected row when restart interrupts a rejected auth check (#251)", async () => {
	const { faux, descriptor, inputController, session, modelRuntime, close, open } = await queuedAuthFixture();
	faux.setResponses([fauxAssistantMessage("ready")]);
	await session.prompt("first");
	await inputController.waitForIdle();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(false);
	vi.spyOn(modelRuntime, "checkAuth").mockImplementationOnce(async () => {
		entered.resolve();
		await release.promise;
		throw new Error("auth failed during restart");
	});
	const input = queuedCustomTrigger("restart-held trigger");
	const ticket = inputController.admit(input);
	try {
		expect(await Promise.race([entered.promise.then(() => "entered"), ticket.completed.then(() => "finished")])).toBe(
			"entered",
		);
		const closing = close("restart");
		release.resolve();
		await closing;
	} finally {
		release.resolve();
		await inputController.waitForIdle();
	}
	expect(JSON.parse(readFileSync(heldPath(descriptor), "utf8"))).toMatchObject([{ input }]);
	faux.setResponses([fauxAssistantMessage("restored reply")]);
	const reopened = await open("reopen");
	await reopened.recovered[0].ticket.completed;
	await reopened.inputController.waitForIdle();
	expect(faux.state.callCount).toBe(2);
	expect(transcript(descriptor).filter((message) => message.role === "custom")).toMatchObject([
		{ content: "restart-held trigger" },
	]);
});

it("records a recovered custom trigger and its missing-credentials error on reopen (#251)", async () => {
	const { faux, provider, descriptor, inputController, session, modelRuntime, close, open } =
		await queuedAuthFixture();
	faux.setResponses([fauxAssistantMessage("ready")]);
	await session.prompt("first");
	await inputController.waitForIdle();
	await close("restart");
	const input = queuedCustomTrigger("recovered trigger");
	writeFileSync(heldPath(descriptor), JSON.stringify([{ kind: "local", id: "saved-trigger", input }]));
	await modelRuntime.logout(provider);
	const reopened = await open("reopen");
	expect(reopened.recovered.map((row) => row.input)).toEqual([input]);
	await reopened.recovered[0].ticket.completed;
	await reopened.inputController.waitForIdle();
	expect(JSON.parse(readFileSync(heldPath(descriptor), "utf8"))).toEqual([]);
	expect(faux.state.callCount).toBe(1);
	expect(transcript(descriptor).slice(-2)).toMatchObject([
		{ role: "custom", content: "recovered trigger" },
		{
			role: "assistant",
			stopReason: "error",
			errorMessage: expect.stringContaining(`No API key found for ${provider}`),
		},
	]);
});

it("recovers one saved note and one model-context copy after a committed append failure (#211)", async () => {
	const faux = fauxProvider();
	const agentDir = join(dir, "a");
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
	const sessionPath = join(dir, "note-append.jsonl");
	const committed: boolean[] = [];
	const bind = DaemonInput.prototype.bind;
	vi.spyOn(DaemonInput.prototype, "bind").mockImplementationOnce(function (this: DaemonInput, port) {
		bind.call(this, {
			...port,
			async run(inputs, valid) {
				const result = await port.run(inputs, valid);
				committed.push(result);
				return result;
			},
		});
	});
	const { inputController, close } = await openHostedSession({
		descriptor: { activeSessionId: "note-append", cwd: dir, sessionPath },
		agentDir,
		modelRuntime,
		selection: { model: faux.getModel() },
		mode: "create",
	});
	cleanups.push(() => close("restart"));
	async function prompt(text: string) {
		await inputController.admit({ type: "user", behavior: "prompt", text }).accepted;
		await inputController.waitForIdle();
	}
	faux.setResponses([fauxAssistantMessage("ready")]);
	await prompt("warm up the transcript");

	const note = nextTurnNote("a unique next-turn note");
	const append = DaemonStorage.prototype.append;
	const injected = vi.fn(() => {
		throw new Error("one-shot note append failure");
	});
	vi.spyOn(DaemonStorage.prototype, "append").mockImplementation(function (this: DaemonStorage, path, entry) {
		if (
			path === sessionPath &&
			entry.type === "custom_message" &&
			entry.customType === note.message.customType &&
			!injected.mock.calls.length
		)
			injected();
		append.call(this, path, entry);
	});
	const savedNotes = () =>
		SessionManager.open(sessionPath)
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom_message" && entry.customType === note.message.customType ? [entry.content] : [],
			);
	const ticket = inputController.admit(note);
	await ticket.accepted;
	await prompt("first trigger");
	expect(injected).toHaveBeenCalledTimes(1);
	expect(committed).toEqual([true, true]);
	expect(savedNotes()).toEqual([]);

	const requestNoteCounts: number[] = [];
	faux.setResponses([
		(context) => {
			requestNoteCounts.push(
				context.messages
					.flatMap((message) => {
						if (message.role !== "user") return [];
						if (typeof message.content === "string") return [message.content];
						return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
					})
					.filter((text) => text === note.message.content).length,
			);
			return fauxAssistantMessage("continued");
		},
	]);
	await prompt("next trigger");
	expect({ durable: savedNotes(), requestNoteCounts }).toEqual({
		durable: [note.message.content],
		requestNoteCounts: [1],
	});
	await expect(ticket.completed).resolves.toBeUndefined();
});

it("records a recovered user prompt and its missing-credentials error without a run (#251)", async () => {
	const { faux, provider, descriptor, inputController, session, modelRuntime, close, open } =
		await queuedAuthFixture();
	faux.setResponses([fauxAssistantMessage("ready")]);
	await session.prompt("first");
	await inputController.waitForIdle();
	await close("restart");
	writeFileSync(heldPath(descriptor), JSON.stringify([heldPrompt("saved user prompt")]));
	writeFileSync(
		join(dir, "a", "extensions", "record-recovery.ts"),
		`export default pi => {
		pi.on("input", ({ text }) => { pi.appendEntry("input-seen", text); });
		pi.on("before_agent_start", () => { pi.appendEntry("start-seen", null); });
	};`,
	);
	await modelRuntime.logout(provider);

	const reopened = await open("reopen");
	await reopened.inputController.waitForIdle();
	const noKey = `No API key found for ${provider}`;
	expect(transcript(descriptor).slice(-2)).toMatchObject([
		{ role: "user", content: [{ type: "text", text: "saved user prompt" }] },
		{ role: "assistant", stopReason: "error", errorMessage: expect.stringContaining(noKey) },
	]);
	await expect(reopened.recovered[0].ticket.completed).resolves.toBeUndefined();
	await expect(reopened.session.prompt("fresh user prompt")).rejects.toThrow(noKey);
	await reopened.inputController.waitForIdle();
	expect(users(descriptor)).toEqual(["first", "saved user prompt"]);
	expect(
		reopened.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && ["input-seen", "start-seen"].includes(entry.customType)),
	).toMatchObject([
		{ customType: "input-seen", data: "saved user prompt" },
		{ customType: "input-seen", data: "fresh user prompt" },
	]);
	expect(faux.state.callCount).toBe(1);
	expect(JSON.parse(readFileSync(heldPath(descriptor), "utf8"))).toEqual([]);
});

it("restores the recorded model after a refusal while credentials were unavailable (#251)", async () => {
	const model = await localModel();
	const modelsPath = join(dir, "a", "models.json");
	const configured = JSON.parse(readFileSync(modelsPath, "utf8"));
	configured.providers.local.models.push({ id: "original" });
	writeFileSync(modelsPath, JSON.stringify(configured));
	const worker = workerFixture();
	const session = await openWorkerSession(worker);
	const original = session.modelRuntime.getModel("local", "original");
	if (!original) throw new Error("Missing original test model");
	await session.setModel(original);
	await worker.prompt("first");
	await worker.wait();
	expect(await worker.close()).toMatchObject({ success: true });

	const { apiKey: _key, ...withoutCredentials } = configured.providers.local;
	writeFileSync(modelsPath, JSON.stringify({ providers: { local: withoutCredentials } }));
	const input = queuedCustomTrigger("saved trigger");
	writeFileSync(heldPath(worker.root), JSON.stringify([{ kind: "local", id: "saved-trigger", input }]));
	const unavailable = workerFixture(worker.root.sessionPath);
	const offline = await openWorkerSession(unavailable, "reopen");
	await unavailable.wait();
	expect(offline.model).toMatchObject({ provider: "unknown", id: "unknown" });
	const refused = transcript(worker.root).slice(-2);
	expect(await unavailable.close()).toMatchObject({ success: true });

	writeFileSync(modelsPath, JSON.stringify(configured));
	const restored = workerFixture(worker.root.sessionPath);
	const reopened = await openWorkerSession(restored, "reopen");
	expect(reopened.model).toMatchObject({ provider: "local", id: "original" });
	expect(refused).toMatchObject([
		{ role: "custom", content: "saved trigger" },
		{ role: "assistant", stopReason: "error", provider: "local", model: "original" },
	]);
	expect(model.requests).toEqual(["first"]);
});

it("reports a missing transcript with the original reopen error", async () => {
	const worker = workerFixture();
	expect(await worker.open("reopen")).toMatchObject({
		success: false,
		code: "daemon_error",
		error: "Missing hosted session",
	});
});

function createController(port: Partial<SessionInputPort> = {}) {
	const controller = new DaemonInput();
	controller.bind({
		busy: () => false,
		transcript: () => [],
		run: async () => true,
		inject: async () => {},
		append: () => {},
		...port,
	});
	return controller;
}

function controllerFixture(port: Partial<SessionInputPort> = {}) {
	const lease = acquireSessionLease(join(dir, "input.jsonl"));
	cleanups.push(() => lease.release());
	const controller = createController(port);
	controller.loadPause(lease);
	const messages = () =>
		JSON.parse(readFileSync(`${lease.sessionPath}.held-inputs.json`, "utf8")).map(
			(item: { input: { text: string } }) => item.input.text,
		);
	return { lease, controller, messages };
}

it.each(["delivery", "restart"] as const)("answers a preparing steer at turn_end before %s (#298)", async (ending) => {
	const preparing = Promise.withResolvers<boolean>();
	const selected = Promise.withResolvers<SessionInput>();
	const steer = { type: "user", text: "steer", behavior: "steer" } as const;
	const f = controllerFixture({
		async inject([input]) {
			selected.resolve(input);
			await preparing.promise;
			if (ending === "delivery") f.controller.delivered(input);
		},
		async run([input], valid) {
			f.controller.started([input]);
			f.controller.delivered(input);
			await f.controller.drain("turn_end");
			return valid();
		},
	});
	f.controller.suspend("user-stop");
	f.controller.savePause(true);
	f.controller.admit({ type: "user", text: "held", behavior: "followUp" });
	const ticket = f.controller.admit(steer, () => preparing.promise);
	f.controller.admit({ type: "user", text: "resume", behavior: "prompt" }, async () => true);
	try {
		expect(await selected.promise).toBe(steer);
		const beforePreparationEnds = Promise.resolve().then(() => "still preparing");
		expect(await Promise.race([ticket.accepted, beforePreparationEnds])).toBe("queued");
		if (ending === "restart") f.controller.suspend("restart");
	} finally {
		preparing.resolve(true);
		await f.controller.waitForIdle();
	}
	if (ending === "restart") {
		f.controller.hold(f.lease);
		expect(f.messages()).toEqual(["steer", "resume"]);
		f.controller.suspend("dispose");
	} else await expect(ticket.delivered).resolves.toBeUndefined();
});

it("keeps an unanswered recovered row through another restart (#298)", async () => {
	const run = vi.fn<SessionInputPort["run"]>();
	const f = controllerFixture({ run });
	const saved = heldPrompt("recovered", "recovered-id");
	writeFileSync(heldPath(f.lease), JSON.stringify([{ ...saved, input: { ...saved.input, behavior: "prompt" } }]));
	const [recovered] = f.controller.recover(f.lease);
	// Restart before the scheduled pump can select the recovered row.
	f.controller.suspend("restart");
	await f.controller.waitForIdle();
	f.controller.hold(f.lease);
	f.controller.suspend("dispose");
	await expect(recovered.ticket.accepted).rejects.toThrow("Session disposed");
	expect(f.messages()).toEqual(["recovered"]);
	expect(run).not.toHaveBeenCalled();
	const replayed: SessionInput[] = [];
	const reopened = createController({
		async run(inputs) {
			replayed.push(...inputs);
			reopened.started(inputs);
			for (const input of inputs) reopened.delivered(input);
			return true;
		},
	});
	const [restored] = reopened.recover(f.lease);
	await restored.ticket.completed;
	expect(replayed.map((input) => input.type === "user" && input.text)).toEqual(["recovered"]);
});

it("answers a prepared resume as queued if its port became busy (#298)", async () => {
	const prepare = Promise.withResolvers<boolean>();
	const run = vi.fn<SessionInputPort["run"]>();
	let busy = false;
	const f = controllerFixture({ busy: () => busy, run });
	f.controller.suspend("user-stop");
	f.controller.savePause(true);
	const ticket = f.controller.admit({ type: "user", text: "resume", behavior: "prompt" }, () => prepare.promise);
	try {
		busy = true;
		prepare.resolve(true);
		await expect(ticket.accepted).resolves.toBe("queued");
		expect(run).not.toHaveBeenCalled();
		f.controller.suspend("user-stop");
		f.controller.hold(f.lease);
		expect(f.messages()).toEqual(["resume"]);
	} finally {
		f.controller.suspend("dispose");
	}
});

it.each(["throw", "partial throw", "committed return", "user stop"] as const)(
	"keeps only unwritten next-turn notes in order after %s (#211)",
	async (ending) => {
		const selected = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const first = nextTurnNote("first");
		const second = nextTurnNote("second");
		const later = nextTurnNote("later");
		const written: string[] = [];
		let runs = 0;
		const f = controllerFixture({
			async run(inputs, valid) {
				if (++runs === 1) {
					selected.resolve();
					await finish.promise;
					if (ending === "user stop") return valid();
					if (ending === "committed return") return true;
					if (ending === "partial throw") {
						const writtenNote = inputs.find((input) => input === first);
						if (!writtenNote) throw new Error("first note was not selected");
						deliver(writtenNote);
					}
					throw new Error("fixture run failed");
				}
				for (const input of inputs) if (input.type === "custom") deliver(input);
				return true;
			},
		});
		function deliver(input: SessionInput) {
			f.controller.delivered(input);
			if (input.type === "custom") written.push(String(input.message.content));
		}
		const firstTicket = f.controller.admit(first);
		f.controller.admit(second);
		f.controller.admit({ type: "user", behavior: "prompt", text: "interrupted" });
		await selected.promise;
		f.controller.admit(later);
		if (ending === "user stop") f.controller.suspend("user-stop");
		finish.resolve();
		await f.controller.waitForIdle();
		expect(runs).toBe(1);
		f.controller.admit({ type: "user", behavior: "prompt", text: "resume" }, async () => true);
		await firstTicket.completed;
		await f.controller.waitForIdle();
		expect(written).toEqual(["first", "second", "later"]);
		expect(runs).toBe(2);
	},
);

it("keeps a next-turn note queued after two throws before any write (#211)", async () => {
	const note = nextTurnNote("pending note");
	const error = new Error("fixture run failed before writing");
	const written: SessionInput[] = [];
	const run = vi
		.fn<SessionInputPort["run"]>(async (inputs) => {
			for (const input of inputs) {
				if (input.type === "custom") written.push(input);
				f.controller.delivered(input);
			}
			return true;
		})
		.mockRejectedValueOnce(error)
		.mockRejectedValueOnce(error);
	const f = controllerFixture({ run });
	const ticket = f.controller.admit(note);
	for (const text of ["first trigger", "second trigger"]) {
		const trigger = f.controller.admit({ type: "user", behavior: "prompt", text });
		await f.controller.waitForIdle();
		await expect(trigger.completed).rejects.toBe(error);
		expect(f.controller.queuedCount).toBe(1);
	}
	f.controller.admit({ type: "user", behavior: "prompt", text: "resume" });
	await f.controller.waitForIdle();
	expect(written).toEqual([note]);
	await expect(ticket.completed).resolves.toBeUndefined();
});

it("exhausts only the next-turn note that misses twice (#211)", async () => {
	const writtenEarly = nextTurnNote("already written");
	const exhausted = nextTurnNote("same content");
	const between = nextTurnNote("between");
	const sameContent = nextTurnNote("same content");
	const thrown = new Error("fixture run failed");
	const seen: (readonly SessionInput[])[] = [];
	const written: SessionInput[] = [];
	const inject = vi.fn<SessionInputPort["inject"]>(async () => {});
	const f = controllerFixture({
		inject,
		async run(inputs) {
			seen.push(inputs);
			if (seen.length === 1) {
				f.controller.delivered(firstTrigger);
				await f.controller.drain("turn_end");
				if (inputs.includes(writtenEarly)) {
					written.push(writtenEarly);
					f.controller.delivered(writtenEarly);
				}
				throw thrown;
			}
			if (seen.length === 2) return true;
			for (const input of inputs) {
				if (input.type === "custom") written.push(input);
				f.controller.delivered(input);
			}
			return true;
		},
	});
	const firstTrigger = { type: "user", behavior: "prompt", text: "throwing trigger" } as const;
	const steer = { type: "user", behavior: "steer", text: "injected" } as const;
	const earlyTicket = f.controller.admit(writtenEarly);
	const exhaustedTicket = f.controller.admit(exhausted);
	const completion = vi.fn();
	void exhaustedTicket.completed.then(() => completion("completed"), completion);
	const firstTicket = f.controller.admit(firstTrigger);
	const injectedTicket = f.controller.admit(steer);
	await f.controller.waitForIdle();
	expect(inject.mock.calls).toEqual([[[steer]]]);
	await expect(firstTicket.completed).rejects.toBe(thrown);
	await expect(injectedTicket.completed).rejects.toBe(thrown);
	await expect(earlyTicket.completed).resolves.toBeUndefined();
	expect(completion).not.toHaveBeenCalled();

	const betweenTicket = f.controller.admit(between);
	const sameTicket = f.controller.admit(sameContent);
	const brokerMessage = { customType: "agent_message", content: "unsaved broker trigger", display: true };
	const broker = f.controller.admitCotal(brokerMessage, "followUp");
	const brokerRejected = expect(broker).rejects.toMatchObject({ code: "input_not_delivered" });
	await f.controller.waitForIdle();
	await brokerRejected;
	const afterSecond = completion.mock.calls.slice();

	const thirdTrigger = { type: "user", behavior: "prompt", text: "third trigger" } as const;
	const thirdTicket = f.controller.admit(thirdTrigger);
	await f.controller.waitForIdle();
	expect({ afterSecond, seen, written }).toEqual({
		afterSecond: [[expect.objectContaining({ code: "input_not_delivered" })]],
		seen: [
			[firstTrigger, writtenEarly, exhausted],
			[
				{ type: "custom", message: brokerMessage, triggerTurn: true, behavior: "followUp" },
				exhausted,
				between,
				sameContent,
			],
			[thirdTrigger, between, sameContent],
		],
		written: [writtenEarly, between, sameContent],
	});
	expect(written.at(-1)).toBe(sameContent);
	await expect(exhaustedTicket.delivered).rejects.toMatchObject({ code: "input_not_delivered" });
	await Promise.all([betweenTicket.completed, sameTicket.completed, thirdTicket.completed]);
});

it.each(["stopped commit", "stopped throw", "live handled trigger"] as const)(
	"preserves a missed next-turn note after a %s (#211)",
	async (ending) => {
		const selected = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const note = nextTurnNote("pending note");
		const written: SessionInput[] = [];
		const run = vi
			.fn<SessionInputPort["run"]>(async (inputs) => {
				for (const input of inputs) {
					if (input.type === "custom") written.push(input);
					f.controller.delivered(input);
				}
				return true;
			})
			.mockResolvedValueOnce(true)
			.mockImplementationOnce(async ([trigger]) => {
				selected.resolve();
				await finish.promise;
				if (ending === "stopped throw") throw new Error("fixture run failed after stop");
				if (ending === "stopped commit") return true;
				f.controller.notDelivered(trigger, { handled: true });
				return false;
			});
		const f = controllerFixture({ run });
		const ticket = f.controller.admit(note);
		const completion = vi.fn();
		void ticket.completed.then(completion, completion);
		f.controller.admit({ type: "user", behavior: "prompt", text: "first miss" });
		await f.controller.waitForIdle();
		expect(f.controller.queuedCount).toBe(1);
		f.controller.admit({ type: "user", behavior: "prompt", text: "interrupted" });
		await selected.promise;
		if (ending !== "live handled trigger") f.controller.suspend("user-stop");
		finish.resolve();
		await f.controller.waitForIdle();
		expect(run).toHaveBeenCalledTimes(2);
		expect(run.mock.calls[1][0]).toContain(note);
		expect(f.controller.queuedCount).toBe(1);
		expect(completion).not.toHaveBeenCalled();
		f.controller.admit({ type: "user", behavior: "prompt", text: "resume" }, async () => true);
		await expect(ticket.completed).resolves.toBeUndefined();
		await f.controller.waitForIdle();
		expect(written).toEqual([note]);
		expect(run).toHaveBeenCalledTimes(3);
	},
);

it("holds a selected note once when the suspended run throws, then restores it on a new trigger (#211)", async () => {
	const selected = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const note = nextTurnNote("selected note");
	const oldRun = vi
		.fn<SessionInputPort["run"]>(async (inputs) => {
			for (const input of inputs) if (input.type === "user") old.controller.delivered(input);
			selected.resolve();
			await finish.promise;
			throw new Error("fixture run failed during restart");
		})
		.mockResolvedValueOnce(true);
	const old = controllerFixture({ run: oldRun });
	old.controller.admit(note);
	old.controller.admit({ type: "user", behavior: "prompt", text: "first miss" });
	await old.controller.waitForIdle();
	old.controller.admit({ type: "user", behavior: "prompt", text: "interrupted" });
	await selected.promise;
	old.controller.suspend("restart");
	finish.resolve();
	await old.controller.waitForIdle();
	old.controller.hold(old.lease);
	const path = `${old.lease.sessionPath}.held-inputs.json`;
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject([{ input: note }]);
	expect(oldRun).toHaveBeenCalledTimes(2);
	expect(oldRun.mock.calls[1][0]).toContain(note);
	expect(old.controller.queuedCount).toBe(0);

	// Restart replaces the controller and uses the same durable held-input file.
	const written: SessionInput[] = [];
	const recovered = createController({
		async run(inputs) {
			for (const input of inputs) {
				if (input.type === "custom") written.push(input);
				recovered.delivered(input);
			}
			return true;
		},
	});
	recovered.recover(old.lease);
	await recovered.waitForIdle();
	expect(written).toEqual([]);
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([]);
	recovered.admit({ type: "user", behavior: "prompt", text: "resume" });
	await recovered.waitForIdle();
	expect(written).toEqual([note]);
});

it("holds the in-flight prompt that is interrupted during preparation", async () => {
	const preparing = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const f = controllerFixture({
		run: async (_, valid) => {
			preparing.resolve();
			await finish.promise;
			return valid();
		},
	});
	f.controller.admit({ type: "user", behavior: "prompt", text: "preparing" });
	await preparing.promise;
	f.controller.suspend("restart");
	finish.resolve();
	await f.controller.waitForIdle();
	f.controller.hold(f.lease);
	expect(f.messages()).toEqual(["preparing"]);
});

it("holds an undelivered steer when the interrupted run completes", async () => {
	const running = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const f = controllerFixture({
		run: async () => {
			running.resolve();
			await finish.promise;
			return true;
		},
	});
	const prompt = { type: "user", behavior: "prompt", text: "already written" } as const;
	f.controller.admit(prompt);
	await running.promise;
	f.controller.delivered(prompt);
	f.controller.admit({ type: "user", behavior: "steer", text: "injected" });
	await f.controller.drain("turn_end");
	f.controller.suspend("restart");
	finish.resolve();
	await f.controller.waitForIdle();
	f.controller.hold(f.lease);
	expect(f.messages()).toEqual(["injected"]);
});

it("does not hold a written input still tracked by its running ticket", () => {
	const f = controllerFixture({ busy: () => true });
	const prompt = { type: "user", behavior: "prompt", text: "written" } as const;
	f.controller.admit(prompt);
	f.controller.delivered(prompt);
	f.controller.suspend("restart");
	f.controller.hold(f.lease);
	expect(f.messages()).toEqual([]);
});

it.each([false, true])("rejects a bad row's ticket and holds only owned rows, paused %s (#222)", async (paused) => {
	const f = controllerFixture({ busy: () => true });
	const written = { type: "user", behavior: "prompt", text: "written" } as const;
	f.controller.admit(written);
	f.controller.delivered(written);
	void f.controller
		.admitCotal({ customType: "agent_message", content: "broker", display: true }, "followUp")
		.catch(() => {});
	const bad = nextTurnNote("bad");
	(bad.message as { details?: unknown }).details = 1n;
	const ticket = f.controller.admit(bad);
	const refused = Promise.all(
		[ticket.completed, ticket.delivered].map((result) =>
			expect(result).rejects.toMatchObject({ code: "input_not_delivered" }),
		),
	);
	if (paused) f.controller.suspend("user-stop");
	f.controller.suspend("restart");
	expect(() => f.controller.hold(f.lease)).toThrow("Invalid held inputs not saved: 1");
	await refused;
	expect(JSON.parse(readFileSync(`${f.lease.sessionPath}.held-inputs.json`, "utf8"))).toEqual(
		paused ? { paused: true } : [],
	);
});

it("restores the file if synchronous submission fails after a durable dequeue", () => {
	const f = controllerFixture({
		busy: () => {
			throw new Error("cannot submit");
		},
	});
	const path = `${f.lease.sessionPath}.held-inputs.json`;
	const data = JSON.stringify([heldPrompt("saved")]);
	writeFileSync(path, data);
	expect(() => f.controller.recover(f.lease)).toThrow("cannot submit");
	expect(readFileSync(path, "utf8")).toBe(data);
});

it("durably removes an input before submission and logs a preparation failure without replay", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const run = vi.fn<SessionInputPort["run"]>().mockRejectedValue(new Error("Input preparation failed"));
	const f = controllerFixture({
		busy: () => {
			expect(f.messages()).toEqual([]);
			return false;
		},
		run,
	});
	const path = `${f.lease.sessionPath}.held-inputs.json`;
	writeFileSync(path, JSON.stringify([heldPrompt("saved")]));
	f.controller.recover(f.lease);
	await f.controller.waitForIdle();
	expect(f.messages()).toEqual([]);
	expect(f.controller.recover(f.lease)).toEqual([]);
	expect(run).toHaveBeenCalledTimes(1);
	expect(error).toHaveBeenCalledExactlyOnceWith("Recovered input held-id failed: Error: Input preparation failed");
});

// ---------------------------------------------------------------------------
// Stateful reference-model verification for DaemonInput (fast-check)
// ---------------------------------------------------------------------------

interface ModelActiveRun {
	readonly inputs: readonly SessionInput[];
	readonly shouldContinue: () => boolean;
	readonly injected: SessionInput[];
	readonly resolve: (chargeMiss: boolean) => void;
	readonly reject: (error: Error) => void;
}

interface ControlledPortHandle {
	readonly portOverrides: Partial<SessionInputPort>;
	readonly getActiveRun: () => ModelActiveRun | undefined;
	readonly waitForRun: () => Promise<ModelActiveRun>;
}

type BrokerOutcome = "pending" | "resolved" | "rejected";

interface ModelItem {
	readonly seq: number;
	readonly tag: string;
	readonly kind: "local" | "broker" | "heartbeat";
	heartbeatKey?: `heartbeat:${string}`;
	readonly behavior: "prompt" | "steer" | "followUp" | "nextTurn";
	started: boolean;
	written: boolean;
	missedNextTurn: boolean;
}

interface DaemonInputModel {
	paused: boolean;
	epoch: number;
	queue: ModelItem[];
	active: {
		trigger: ModelItem;
		notes: ModelItem[];
		injected: ModelItem[];
		epoch: number;
	} | null;
	writtenTags: Set<string>;
	brokerOutcomes: Map<string, BrokerOutcome>;
	nextSeq: number;
}

interface DaemonInputSystem {
	controller: DaemonInput;
	port: ControlledPortHandle;
	deliveredTags: Set<string>;
	replayedTags: string[];
	brokerOutcomes: Map<string, BrokerOutcome>;
	brokerSettled: Map<string, Promise<void>>;
}

function modelInputTag(input: SessionInput): string {
	if (input.type === "user") return input.text;
	const details = input.message.details as { id?: string } | undefined;
	if (details?.id) return `agent:${details.id}`;
	return typeof input.message.content === "string" ? input.message.content : JSON.stringify(input.message.content);
}

function createControlledPort(deliveredTags: ReadonlySet<string>, replayedTags: string[]): ControlledPortHandle {
	let activeRun: ModelActiveRun | undefined;
	let nextRun = Promise.withResolvers<ModelActiveRun>();

	const checkReplay = (inputs: readonly SessionInput[]) => {
		for (const input of inputs) {
			const tag = modelInputTag(input);
			if (deliveredTags.has(tag)) replayedTags.push(tag);
		}
	};

	const portOverrides: Partial<SessionInputPort> = {
		busy: () => activeRun !== undefined,
		inject: async (inputs) => {
			checkReplay(inputs);
			if (!activeRun) throw new Error("Injected with no active run");
			activeRun.injected.push(...inputs);
		},
		run: (inputs, shouldContinue) => {
			checkReplay(inputs);
			if (activeRun) throw new Error("Overlapping port.run invocations");
			const { promise, resolve, reject } = Promise.withResolvers<boolean>();
			const run: ModelActiveRun = {
				inputs,
				shouldContinue,
				injected: [],
				resolve: (chargeMiss) => {
					if (activeRun === run) {
						activeRun = undefined;
						nextRun = Promise.withResolvers<ModelActiveRun>();
					}
					resolve(chargeMiss);
				},
				reject: (error) => {
					if (activeRun === run) {
						activeRun = undefined;
						nextRun = Promise.withResolvers<ModelActiveRun>();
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

async function waitForPortOrIdle(r: DaemonInputSystem): Promise<void> {
	await Promise.race([r.port.waitForRun(), r.controller.waitForIdle()]);
}

function idleHeartbeatActivity(): HeartbeatActivity {
	return {
		isCompacting: false,
		isRetrying: false,
		isBashRunning: false,
		hasPendingBashMessages: false,
		pendingMessageCount: 0,
		isStreaming: false,
	};
}

function modelAgentMessage(id: string): Extract<SessionInput, { type: "custom" }>["message"] {
	const body = `msg:${id}`;
	return {
		customType: AGENT_MESSAGE_CUSTOM_TYPE,
		content: body,
		display: true,
		details: { id, message: body },
	};
}

function modelHeartbeatInput(
	key: `heartbeat:${string}`,
	seq: number,
	behavior: "followUp" | "steer",
): Extract<SessionInput, { type: "custom" }> {
	return {
		type: "custom",
		message: { customType: "heartbeat_prompt", content: `${key}#${seq}`, display: false },
		triggerTurn: true,
		behavior,
	};
}

function createDaemonInputModel(): DaemonInputModel {
	return {
		paused: false,
		epoch: 0,
		queue: [],
		active: null,
		writtenTags: new Set(),
		brokerOutcomes: new Map(),
		nextSeq: 1,
	};
}

function modelTrackedItems(m: DaemonInputModel): ModelItem[] {
	const items = [...m.queue];
	if (m.active) items.push(m.active.trigger, ...m.active.notes, ...m.active.injected);
	return items;
}

function isRetainedItem(it: ModelItem): boolean {
	return it.kind !== "heartbeat" || it.heartbeatKey !== undefined;
}

function isDeliverableItem(it: ModelItem): boolean {
	return !it.written && isRetainedItem(it);
}

function tryStartRunInModel(m: DaemonInputModel): void {
	if (m.active || m.paused) return;
	const idx = m.queue.findIndex((item) => item.behavior !== "nextTurn");
	if (idx < 0) return;
	const [trigger] = m.queue.splice(idx, 1);
	const notes = m.queue.filter((item) => item.behavior === "nextTurn");
	m.queue = m.queue.filter((item) => item.behavior !== "nextTurn");
	m.active = { trigger, notes, injected: [], epoch: m.epoch };
}

function checkDaemonInputInvariants(m: DaemonInputModel, r: DaemonInputSystem): void {
	const activeRun = r.port.getActiveRun();

	// 1. Exact queue length equivalence with reference model
	expect(r.controller.queuedCount).toBe(m.queue.length);

	// 2. Active run presence, batch/injected order, and shouldContinue() match reference model
	expect(activeRun !== undefined).toBe(m.active !== null);
	if (m.active && activeRun) {
		const expectedBatch = [m.active.trigger, ...m.active.notes].map((it) => it.tag);
		expect(activeRun.inputs.map(modelInputTag)).toEqual(expectedBatch);
		expect(activeRun.injected.map(modelInputTag)).toEqual(m.active.injected.map((it) => it.tag));
		const expectedContinue =
			m.active.epoch === m.epoch && [m.active.trigger, ...m.active.notes].every(isRetainedItem);
		expect(activeRun.shouldContinue()).toBe(expectedContinue);
	}

	// 3. No-replay invariant observed at the SessionInputPort boundary
	expect(r.replayedTags).toEqual([]);

	// 4. Broker custody invariant: admitCotal resolves iff written; never resolves unwritten
	for (const [tag, outcome] of r.brokerOutcomes.entries()) {
		expect(outcome).toBe(m.brokerOutcomes.get(tag));
		if (outcome === "resolved") expect(m.writtenTags.has(tag)).toBe(true);
	}

	// 5. Heartbeat deferral invariant: idle and streaming/steer (exercises phase.kind === "queued" and self-key exclusion)
	const queuedPending = modelTrackedItems(m).filter(
		(it) => !it.started && isDeliverableItem(it) && it.behavior !== "nextTurn",
	);
	const idleDefer = r.controller.heartbeatDeferral(idleHeartbeatActivity());
	const streamingDefer = r.controller.heartbeatDeferral({ ...idleHeartbeatActivity(), isStreaming: true });
	for (const key of ["heartbeat:a", "heartbeat:b", "heartbeat:probe"] as const) {
		const hasOtherQueued = queuedPending.some((it) => it.heartbeatKey !== key);
		expect(idleDefer(key, "followUp")).toBe(m.active !== null || hasOtherQueued);
		expect(streamingDefer(key, "steer")).toBe(hasOtherQueued);
	}
}

class AdmitLocalCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	readonly behavior: "prompt" | "steer" | "followUp" | "nextTurn";
	constructor(behavior: "prompt" | "steer" | "followUp" | "nextTurn") {
		this.behavior = behavior;
	}
	check(): boolean {
		return true;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		const wasActive = m.active !== null;
		const seq = m.nextSeq++;
		const tag = `local-${this.behavior}-${seq}`;
		const input: SessionInput =
			this.behavior === "nextTurn" ? nextTurnNote(tag) : { type: "user", text: tag, behavior: this.behavior };
		const item: ModelItem = {
			seq,
			tag,
			kind: "local",
			behavior: this.behavior,
			started: false,
			written: false,
			missedNextTurn: false,
		};

		if (this.behavior === "prompt") m.paused = false;
		m.queue.push(item);
		tryStartRunInModel(m);

		const ticket = r.controller.admit(input, this.behavior === "prompt" ? async () => true : undefined);
		void ticket.completed.catch(() => {});
		void ticket.delivered.catch(() => {});
		if (!wasActive) await waitForPortOrIdle(r);
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return `AdmitLocal(${this.behavior})`;
	}
}

class AdmitCotalCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	readonly behavior: "steer" | "followUp";
	constructor(behavior: "steer" | "followUp") {
		this.behavior = behavior;
	}
	check(): boolean {
		return true;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		const wasActive = m.active !== null;
		const seq = m.nextSeq++;
		const id = `cotal-${seq}`;
		const tag = `agent:${id}`;
		const msg = modelAgentMessage(id);

		r.brokerOutcomes.set(tag, "pending");
		m.brokerOutcomes.set(tag, "pending");

		const settled = r.controller.admitCotal(msg, this.behavior).then(
			() => {
				r.brokerOutcomes.set(tag, "resolved");
			},
			() => {
				r.brokerOutcomes.set(tag, "rejected");
			},
		);
		r.brokerSettled.set(tag, settled);

		const item: ModelItem = {
			seq,
			tag,
			kind: "broker",
			behavior: this.behavior,
			started: false,
			written: false,
			missedNextTurn: false,
		};
		m.queue.push(item);
		tryStartRunInModel(m);

		if (!wasActive) await waitForPortOrIdle(r);
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return `AdmitCotal(${this.behavior})`;
	}
}

class AdmitHeartbeatCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	readonly slot: "a" | "b";
	readonly behavior: "followUp" | "steer";
	constructor(slot: "a" | "b", behavior: "followUp" | "steer") {
		this.slot = slot;
		this.behavior = behavior;
	}
	check(): boolean {
		return true;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		const wasActive = m.active !== null;
		const key: `heartbeat:${string}` = `heartbeat:${this.slot}`;
		const duplicate = modelTrackedItems(m).some((it) => it.heartbeatKey === key && !it.written);
		const seq = m.nextSeq++;
		const input = modelHeartbeatInput(key, seq, this.behavior);
		const accepted = await r.controller.admitHeartbeat(key, () => input);
		expect(accepted).toBe(!duplicate);
		if (!duplicate) {
			const item: ModelItem = {
				seq,
				tag: `${key}#${seq}`,
				kind: "heartbeat",
				heartbeatKey: key,
				behavior: this.behavior,
				started: false,
				written: false,
				missedNextTurn: false,
			};
			m.queue.push(item);
			tryStartRunInModel(m);
			if (!wasActive) await waitForPortOrIdle(r);
		}
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return `AdmitHeartbeat(${this.slot},${this.behavior})`;
	}
}

class RetractHeartbeatCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	readonly slot?: "a" | "b";
	constructor(slot?: "a" | "b") {
		this.slot = slot;
	}
	check(): boolean {
		return true;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		const key: `heartbeat:${string}` | undefined = this.slot ? `heartbeat:${this.slot}` : undefined;
		r.controller.retractHeartbeats(key);
		const matches = (it: ModelItem, inInjected: boolean) => {
			if (it.kind !== "heartbeat" || it.written) return false;
			if (key !== undefined && (it.started || inInjected)) return false;
			return key === undefined || it.heartbeatKey === key;
		};
		m.queue = m.queue.filter((it) => !matches(it, false));
		if (m.active) {
			if (matches(m.active.trigger, false)) m.active.trigger.heartbeatKey = undefined;
			for (const inj of m.active.injected) {
				if (matches(inj, true)) inj.heartbeatKey = undefined;
			}
		}
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return `RetractHeartbeat(${this.slot ?? "all"})`;
	}
}

class StartRunCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	check(m: Readonly<DaemonInputModel>): boolean {
		return m.active !== null && !m.active.trigger.started;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		const active = m.active!;
		const run = r.port.getActiveRun()!;
		r.controller.started(run.inputs);
		active.trigger.started = true;
		for (const note of active.notes) note.started = true;
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return "StartRun";
	}
}

class DeliverItemCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	readonly target: "trigger" | "firstNote" | "firstInjected";
	constructor(target: "trigger" | "firstNote" | "firstInjected") {
		this.target = target;
	}
	check(m: Readonly<DaemonInputModel>): boolean {
		if (!m.active) return false;
		if (this.target === "trigger") return isDeliverableItem(m.active.trigger);
		if (this.target === "firstNote") return m.active.notes.some((n) => !n.written);
		return m.active.injected.some(isDeliverableItem);
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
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
			const idx = active.injected.findIndex(isDeliverableItem);
			modelItem = active.injected[idx];
			realInput = run.injected[idx];
		}
		expect(modelItem).toBeDefined();
		expect(realInput).toBeDefined();
		const realTag = modelInputTag(realInput!);
		expect(realTag).toBe(modelItem!.tag);

		r.deliveredTags.add(realTag);
		r.controller.delivered(realInput!);
		modelItem!.written = true;
		m.writtenTags.add(modelItem!.tag);
		if (modelItem!.kind === "broker") {
			m.brokerOutcomes.set(modelItem!.tag, "resolved");
			await r.brokerSettled.get(modelItem!.tag)!;
		}
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return `Deliver(${this.target})`;
	}
}

class DrainTurnEndCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	check(m: Readonly<DaemonInputModel>): boolean {
		return m.active !== null;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		await r.controller.drain("turn_end");
		if (!m.paused) {
			const idx = m.queue.findIndex((it) => it.behavior === "steer");
			if (idx >= 0) {
				const [steered] = m.queue.splice(idx, 1);
				m.active!.injected.push(steered);
			}
		}
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return "DrainTurnEnd";
	}
}

class FinishRunCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	readonly outcome: "complete" | "interrupted" | "throw";
	constructor(outcome: "complete" | "interrupted" | "throw") {
		this.outcome = outcome;
	}
	check(m: Readonly<DaemonInputModel>): boolean {
		if (!m.active) return false;
		// Pi's _runControlledInputs/_startRun never returns false after calling started() or delivered() on the trigger.
		if (this.outcome === "interrupted") {
			return !m.active.trigger.started && !m.active.trigger.written;
		}
		return true;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		const active = m.active!;
		const run = r.port.getActiveRun()!;
		m.active = null;
		const newlyRejectedBroker: string[] = [];
		const rejectBroker = (item: ModelItem) => {
			if (item.kind === "broker" && !item.written) {
				m.brokerOutcomes.set(item.tag, "rejected");
				newlyRejectedBroker.push(item.tag);
			}
		};

		let chargeMiss = false;
		if (this.outcome === "complete") {
			chargeMiss = true;
			run.resolve(true);
			// Pre-existing bug tracked in peterkc/prime-agent#249: input.ts checks `a === trigger`,
			// so unwritten injected broker steers are deleted without rejecting delivered().
			rejectBroker(active.trigger);
			if (active.epoch !== m.epoch) for (const inj of active.injected) rejectBroker(inj);
		} else if (this.outcome === "interrupted") {
			chargeMiss = false;
			run.resolve(false);
			for (const inj of active.injected) rejectBroker(inj);
			if (active.epoch !== m.epoch) {
				rejectBroker(active.trigger);
			} else if (isRetainedItem(active.trigger)) {
				m.queue.unshift(active.trigger);
			}
		} else {
			chargeMiss = active.trigger.written;
			run.reject(new Error("simulated run failure"));
			for (const it of [active.trigger, ...active.injected]) rejectBroker(it);
		}

		const requeuedNotes: ModelItem[] = [];
		for (const note of active.notes) {
			if (note.written || (note.started && active.epoch !== m.epoch)) continue;
			if (chargeMiss && active.epoch === m.epoch) {
				if (note.missedNextTurn) continue;
				note.missedNextTurn = true;
			}
			requeuedNotes.push(note);
		}
		m.queue.unshift(...requeuedNotes);
		tryStartRunInModel(m);

		await waitForPortOrIdle(r);
		await Promise.all(newlyRejectedBroker.map((tag) => r.brokerSettled.get(tag)!));
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return `FinishRun(${this.outcome})`;
	}
}

class UserStopCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	check(): boolean {
		return true;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		r.controller.suspend("user-stop");
		m.paused = true;
		m.epoch++;
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return "UserStop";
	}
}

class RestartWorkerCmd implements fc.AsyncCommand<DaemonInputModel, DaemonInputSystem> {
	readonly lease: SessionLease;
	constructor(lease: SessionLease) {
		this.lease = lease;
	}
	check(): boolean {
		return true;
	}
	async run(m: DaemonInputModel, r: DaemonInputSystem): Promise<void> {
		const { lease } = this;
		const oldController = r.controller;
		const oldRun = r.port.getActiveRun();
		const cancelledByStop =
			m.active && m.active.epoch !== m.epoch
				? new Set([m.active.trigger, ...m.active.injected, ...m.active.notes.filter((note) => note.started)])
				: undefined;

		// Match production worker restart order: suspend, settle active run, waitForIdle, then hold.
		oldController.suspend("restart");
		m.epoch++;

		const allTracked = modelTrackedItems(m)
			.filter(isRetainedItem)
			.sort((a, b) => a.seq - b.seq);

		const newlyRejectedBroker: string[] = [];
		for (const it of allTracked) {
			if (it.kind === "broker" && !it.written) {
				m.brokerOutcomes.set(it.tag, "rejected");
				newlyRejectedBroker.push(it.tag);
			}
		}

		if (oldRun) {
			oldRun.resolve(m.active!.trigger.started || m.active!.trigger.written);
			await oldController.waitForIdle();
		}
		m.active = null;
		await Promise.all(newlyRejectedBroker.map((tag) => r.brokerSettled.get(tag)!));

		oldController.hold(lease);

		// Verify .held-inputs.json invariants directly on disk: exact local unwritten rows/order and pause state.
		const raw = JSON.parse(readFileSync(heldPath(lease), "utf8")) as
			| { paused: true }
			| Array<{ kind: string; id: string; input: SessionInput; paused?: boolean }>;
		const expectedLocal = allTracked.filter((it) => it.kind !== "broker" && !it.written && !cancelledByStop?.has(it));
		if (m.paused && expectedLocal.length === 0) {
			expect(raw).toEqual({ paused: true });
		} else {
			expect(Array.isArray(raw)).toBe(true);
			const rows = raw as Array<{ kind: string; id: string; input: SessionInput; paused?: boolean }>;
			expect(rows.map((row) => modelInputTag(row.input))).toEqual(expectedLocal.map((it) => it.tag));
			for (const [index, row] of rows.entries()) {
				expect(row.kind).toBe("local");
				expect(row.paused).toBe(m.paused);
				expect(m.writtenTags.has(modelInputTag(row.input))).toBe(false);
				const expectedKey = expectedLocal[index]?.heartbeatKey;
				if (expectedKey !== undefined) expect(row.id).toBe(expectedKey);
			}
		}

		// Boot a fresh DaemonInput worker and recover from disk.
		const nextPort = createControlledPort(r.deliveredTags, r.replayedTags);
		const nextController = createController(nextPort.portOverrides);
		r.controller = nextController;
		r.port = nextPort;
		r.controller.loadPause(lease);
		r.controller.recover(lease);

		m.queue = expectedLocal.map((it) => ({
			...it,
			seq: m.nextSeq++,
			started: false,
			missedNextTurn: false,
		}));
		tryStartRunInModel(m);

		await waitForPortOrIdle(r);
		checkDaemonInputInvariants(m, r);
	}
	toString(): string {
		return "RestartWorker";
	}
}

describe("DaemonInput stateful reference-model verification", () => {
	const memoryCommands = [
		fc.constantFrom<"prompt" | "steer" | "followUp">("prompt", "steer", "followUp").map((b) => new AdmitLocalCmd(b)),
		fc.constant(new AdmitLocalCmd("nextTurn")),
		fc.constantFrom<"steer" | "followUp">("steer", "followUp").map((b) => new AdmitCotalCmd(b)),
		fc.constantFrom<"a" | "b">("a", "b").map((slot) => new AdmitHeartbeatCmd(slot, "followUp")),
		fc.constantFrom<"a" | "b">("a", "b").map((slot) => new AdmitHeartbeatCmd(slot, "steer")),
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

	function initModelSystem(lease: SessionLease): DaemonInputSystem {
		const deliveredTags = new Set<string>();
		const replayedTags: string[] = [];
		const port = createControlledPort(deliveredTags, replayedTags);
		const controller = createController(port.portOverrides);
		controller.loadPause(lease);
		return {
			controller,
			port,
			deliveredTags,
			replayedTags,
			brokerOutcomes: new Map(),
			brokerSettled: new Map(),
		};
	}

	it("preserves queue, custody, pause, retry, and heartbeat invariants across in-memory interleavings", async () => {
		const commands = fc.commands(memoryCommands, { maxCommands: 30, size: "max" });
		const lease = acquireSessionLease(join(dir, "fc-memory.jsonl"));
		cleanups.push(() => lease.release());
		vi.spyOn(fs, "fsyncSync").mockImplementation(() => {});
		syncBuiltinESMExports();

		await fc.assert(
			fc.asyncProperty(commands, async (cmds) => {
				const sys = initModelSystem(lease);
				const model = createDaemonInputModel();
				await fc.asyncModelRun(() => ({ model, real: sys }), cmds);
			}),
			// 400 runs reaches steer-heartbeat injection + keyed retraction under the fixed seed.
			{ numRuns: 400, seed: 20261213 },
		);
	});

	it("preserves pause, broker-custody, and no-replay invariants across mid-run hold/recover restarts", async () => {
		// This checks reference-model invariants; crash tests cover durability, and flushes make runtime depend on disk speed.
		vi.spyOn(fs, "fsyncSync").mockImplementation(() => {});
		syncBuiltinESMExports();
		const sessionPath = join(dir, "fc-restart.jsonl");
		writeFileSync(sessionPath, "");
		const lease = acquireSessionLease(sessionPath);
		cleanups.push(() => lease.release());
		const held = heldPath(lease);
		const commands = fc.commands(
			[...memoryCommands, fc.constant(new RestartWorkerCmd(lease)), fc.constant(new RestartWorkerCmd(lease))],
			{ maxCommands: 20, size: "max" },
		);

		await fc.assert(
			fc.asyncProperty(commands, async (cmds) => {
				rmSync(held, { force: true });
				rmSync(`${held}.rejected`, { force: true });
				const sys = initModelSystem(lease);
				const model = createDaemonInputModel();
				await fc.asyncModelRun(() => ({ model, real: sys }), cmds);
			}),
			{ numRuns: 25, seed: 20261214 },
		);
	});
});
