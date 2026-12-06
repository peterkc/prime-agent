import { fork } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ENV_AGENT_DIR,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonInput } from "../../src/daemon/input.ts";
import { acquireSessionLease } from "../../src/daemon/lease.ts";
import { request } from "../../src/daemon/protocol.ts";
import { DaemonStorage } from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import ipython from "../../src/ipython.ts";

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
	dir = mkdtempSync(join(tmpdir(), "pd-restart-"));
	vi.stubEnv(ENV_AGENT_DIR, join(dir, "a"));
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
const heldPath = (root: Root) => `${root.sessionPath}.held-inputs.json`;
function transcript(root: Root) {
	return SessionManager.open(root.sessionPath).buildSessionContext().messages;
}
function users(root: Root) {
	return transcript(root)
		.filter((m) => m.role === "user")
		.map((m) =>
			typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
		);
}
async function daemonFixture() {
	const agent = join(dir, "a");
	const held = Promise.withResolvers<void>();
	const preflight = Promise.withResolvers<void>();
	const server = createServer(async (req, res) => {
		if (req.url === "/preflight") {
			preflight.resolve();
			return;
		}
		let body = "";
		for await (const piece of req) body += piece;
		const last = JSON.parse(body).messages.at(-1);
		const content = typeof last.content === "string" ? last.content : last.content?.[0]?.text;
		if (content === "hold") {
			held.resolve();
			return;
		}
		const code =
			last.role === "user"
				? content === "set"
					? "restart_value = 41"
					: content === "read"
						? "print(restart_value + 1)"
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
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
			() =>
				fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					execArgv: [],
				}),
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
	return { root, prompt, wait, start, stop, restart, held: held.promise, preflight: preflight.promise };
}

it("rejects duplicate held IDs before removing or submitting anything", () => {
	const path = join(dir, "held.json");
	const item = { kind: "local", id: "same", input: { type: "user", text: "one", behavior: "prompt" } };
	const data = JSON.stringify([item, item]);
	writeFileSync(path, data);
	const input = new DaemonInput();
	input.bind({
		busy: () => true,
		transcript: () => [],
		run: async () => true,
		inject: async () => {},
		append: () => {},
	});
	expect(() => input.recover(path)).toThrow("Duplicate held input id");
	expect(readFileSync(path, "utf8")).toBe(data);
});

describe("daemon recovery", () => {
	let f: Awaited<ReturnType<typeof daemonFixture>>;
	beforeEach(async () => {
		f = await timed("fixture", daemonFixture);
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
		const uncertain = expect(waiting).rejects.toMatchObject({ code: "command_result_uncertain" });
		await f.preflight;
		const list = (await request({ type: "list" })) as { sessions: Root[] };
		try {
			if (when === "recovery") expect(JSON.parse(readFileSync(heldPath(f.root), "utf8"))).toEqual([]);
		} finally {
			process.kill(list.sessions[0].workerPid, "SIGKILL");
			await uncertain;
		}
		rmSync(join(dir, "arm"));
		await f.wait();
		expect(users(f.root)).not.toContain("crash");
	});
});

it.each(["runtime", "session"] as const)("closing one %s keeps another equal-ID kernel alive", async (mode) => {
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
	const firstManager = SessionManager.create(dir, join(dir, "sessions"));
	firstManager.appendSessionInfo("lead");
	firstManager.flushStorage();
	const path = firstManager.getSessionFile()!;
	const open = async (sessionManager: SessionManager) => {
		const runtime = await createAgentSessionRuntime(factory, { cwd: dir, agentDir: join(dir, "a"), sessionManager });
		await runtime.session.bindExtensions({});
		cleanups.push(() => runtime.dispose());
		return runtime;
	};
	const first = await open(firstManager);
	const second = await open(SessionManager.open(path));
	expect(first.session.sessionId).toBe(second.session.sessionId);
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
	if (mode === "runtime") await first.dispose();
	else first.session.dispose();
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
	const damaged = readFileSync(path);
	const fault =
		mode === "repair failure"
			? vi.spyOn(fs, "renameSync").mockImplementation(() => {
					throw new Error("repair failed");
				})
			: undefined;
	syncBuiltinESMExports();
	const entry = {
		type: "custom" as const,
		customType: "next",
		id: "entry",
		parentId: null,
		timestamp: new Date().toISOString(),
	};
	if (fault) {
		try {
			expect(() => storage.append(path, entry)).toThrow("repair failed");
			expect(readFileSync(path)).toEqual(damaged);
		} finally {
			fault.mockRestore();
			syncBuiltinESMExports();
		}
	} else {
		storage.append(path, entry);
		expect(readFileSync(path).subarray(0, before.length)).toEqual(before);
		expect(storage.read(path)?.at(-1)).toEqual(entry);
	}
});
