import { type ChildProcess, fork, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import {
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	DefaultPackageManager,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	getCapabilities,
	InteractiveMode,
	ModelRuntime,
	ProjectTrustStore,
	parseSessionEntries,
	resolveLocations,
	SessionManager,
	setCapabilities,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import * as cotal from "../../src/daemon/cotal.ts";
import { CotalMesh } from "../../src/daemon/cotal.ts";
import { acquireSessionLease } from "../../src/daemon/lease.ts";
import {
	type Command,
	type Descriptor,
	request,
	socketPath,
	type WorkerRequest,
	workerLocationFrame,
} from "../../src/daemon/protocol.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { WorkerTerminalRelay } from "../../src/daemon/terminal-relay.ts";
import { loadWorkerResources, openHostedSession } from "../../src/daemon/worker.ts";
import { ReplKernelManager } from "../../src/kernel/repl-manager.ts";
import { BASH_ACTIVITY_DISPLAY_MIME, isRecord } from "../../src/kernel/shared.ts";
import { isProcessAlive } from "../../src/utils/child-process.ts";
import { runCli, writeLocalModel } from "./fixtures.ts";
import { nextWireWindow, wire, wirePaint } from "./wire.ts";

// test-policy: allow explicit-test-timeout -- Bounds hung real-process tests and hooks; readiness and exit are awaited as events.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

type Root = Descriptor & { workerPid: number };

async function localModel(agent: string) {
	const calls: string[] = [];
	const requestedModels: string[] = [];
	const requestedEfforts: (string | undefined)[] = [];
	let releasePlain!: () => void;
	const plainCanAnswer = new Promise<void>((resolve) => {
		releasePlain = resolve;
	});
	let reportHeld!: () => void;
	const held = new Promise<void>((done) => {
		reportHeld = done;
	});
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const piece of req) body += piece;
		const payload = JSON.parse(body);
		const last = payload.messages.at(-1).content;
		requestedModels.push(payload.model);
		requestedEfforts.push(payload.reasoning_effort);
		const text = typeof last === "string" ? last : last[0].text;
		calls.push(text);
		if (text === "hold") {
			reportHeld();
			return;
		}
		if (text === "plain") {
			reportHeld();
			await plainCanAnswer;
		}
		res.setHeader("content-type", "text/event-stream");
		res.end(
			`data: ${JSON.stringify({ id: "local", object: "chat.completion.chunk", model: "echo", choices: [{ index: 0, delta: { content: `answer: ${text}` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	writeLocalModel(
		agent,
		`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		[{ id: "echo" }, { id: "other", reasoning: true }],
		{ agentMessageTransport: "native" },
	);
	return {
		calls,
		requestedModels,
		requestedEfforts,
		held,
		releasePlain,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((done) => server.close(() => done()));
		},
	};
}

function fixture(signal: AbortSignal) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-")));
	const agent = join(dir, "a");
	mkdirSync(agent);
	vi.stubEnv(ENV_AGENT_DIR, agent);
	vi.stubEnv("PI_AGENT_HOME", agent);
	const path = socketPath();
	const env = { ...process.env, HOME: dir, RLM_DEPTH: "1" };
	const worker = () =>
		fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
			cwd: dir,
			env,
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			execArgv: [],
		});
	let running: Promise<void> | undefined;
	const supervisors: { child: ChildProcess; exited: Promise<unknown[]>; ready: boolean }[] = [];
	let model: Awaited<ReturnType<typeof localModel>> | undefined;
	const trace: { verb: string; ms: number | "pending" }[] = [];
	function reportFailure() {
		console.error("CLI calls:", trace);
		for (const file of globSync("{a/sessions/**/*.jsonl,plain.jsonl}", { cwd: dir })) {
			try {
				const lines = readFileSync(join(dir, file), "utf8").trim().split("\n");
				let last: { stopReason?: string; errorMessage?: string } | undefined;
				for (const line of lines) {
					const e = JSON.parse(line);
					if (e.type === "message" && e.message?.role === "assistant") last = e.message;
				}
				console.error(file, { stopReason: last?.stopReason, errorMessage: last?.errorMessage });
			} catch (error) {
				console.error("Cannot read transcript", file, String(error));
			}
		}
	}
	const run = async (...args: string[]) => {
		const callTrace: { verb: string; ms: number | "pending" } = {
			verb: args.includes("daemon") ? args[args.indexOf("daemon") + 1] : "plain",
			ms: "pending",
		};
		trace.push(callTrace);
		const start = performance.now();
		try {
			return (await runCli(args, { cwd: dir, env, signal })).trim();
		} finally {
			callTrace.ms = Math.round(performance.now() - start);
		}
	};
	const cli = async (...args: string[]) => JSON.parse(await run("daemon", ...args));
	async function start() {
		const ready = Promise.withResolvers<void>();
		running = supervise(worker, () => ready.resolve());
		await Promise.race([ready.promise, running]);
	}
	async function launchSupervisor(script: URL | string = new URL("../../dist/daemon/supervisor.js", import.meta.url)) {
		const child = fork(script, [], {
			cwd: dir,
			env,
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			execArgv: [],
		});
		const exited = once(child, "exit");
		const closed = once(child, "close");
		child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
		const supervisor = { child, exited, ready: false };
		supervisors.push(supervisor);
		const [ready] = await Promise.race([
			once(child, "message"),
			exited.then(([code]) => {
				throw new Error(`Supervisor exited before ready: ${code}`);
			}),
		]);
		expect(ready).toEqual({
			ready: true,
			pid: child.pid,
			notice: expect.stringContaining("using native agent messages until restart"),
		});
		supervisor.ready = true;
		return { child, exited, closed };
	}
	return {
		dir,
		agent,
		path,
		env: env as NodeJS.ProcessEnv,
		cli,
		run,
		start,
		launchSupervisor,
		worker,
		async startModel() {
			model = await localModel(agent);
			return model;
		},
		reportFailure,
		create: (options: Omit<Extract<Command, { type: "create" }>, "type" | "cwd"> = {}) =>
			request({ type: "create", cwd: dir, ...options }) as Promise<Root>,
		async clean() {
			try {
				if (existsSync(path)) await request({ type: "shutdown" });
			} finally {
				for (const { child, ready } of supervisors) if (!ready) child.kill();
				try {
					await Promise.all(supervisors.map(({ exited }) => exited));
					await running;
				} finally {
					await model?.close();
					rmSync(dir, { recursive: true, force: true });
				}
			}
		},
	};
}

let f: ReturnType<typeof fixture>;
beforeEach(({ signal }) => {
	f = fixture(signal);
});
afterEach(async ({ task }) => {
	if (task.result?.state === "fail") f.reportFailure();
	await f.clean();
});

it.for([
	{ outcome: "close", model: "local/echo" },
	{ outcome: "open refusal", model: "missing-provider-4a80993e/no-such-model-4a80993e" },
])(
	"#682: worker with a live handle exits without a signal after $outcome",
	async ({ outcome, model }, { onTestFinished, signal }) => {
		writeLocalModel(f.agent, "http://127.0.0.1", [{ id: "echo" }], {
			agentMessageTransport: "native",
			cacheWarming: "off",
		});
		const marker = join(f.dir, "listening");
		const extensions = join(f.agent, "extensions");
		mkdirSync(extensions);
		writeFileSync(
			join(extensions, "keep-alive.ts"),
			`import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
export default async function () {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  writeFileSync(${JSON.stringify(marker)}, "listening");
}
`,
		);
		const child = f.worker();
		const exited = once(child, "exit").catch((error: unknown) => ({ error }));
		onTestFinished(async () => {
			if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await exited;
		});
		const messages = on(child, "message", { close: ["disconnect", "exit"], signal });
		async function exchange(frame: WorkerRequest) {
			child.send(frame);
			const next = await messages.next();
			if (next.done) throw new Error(`Worker disconnected or exited before replying to ${frame.id}`);
			return next.value[0];
		}
		const opened = await exchange({
			id: "open",
			command: {
				type: "open",
				mode: "create",
				descriptor: { activeSessionId: randomUUID(), cwd: f.dir, sessionPath: join(f.dir, "session.jsonl"), model },
				locations: resolveLocations(),
				sessionSetting: null,
			},
		});
		expect(readFileSync(marker, "utf8")).toBe("listening");
		if (outcome === "close") {
			expect(opened).toMatchObject({ id: "open", success: true, data: { opened: true } });
			expect(await exchange({ id: "close", command: { type: "close" } })).toEqual({
				id: "close",
				success: true,
				data: { closed: true },
			});
		} else {
			expect(opened).toMatchObject({ id: "open", success: false, code: "unknown_model" });
		}
		child.disconnect();
		expect(await exited).toEqual([0, null]);
	},
);

function pythonCell(code: string) {
	return fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
}

async function bashFixture({ onTestFinished }: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "bash-host-")));
	const cleanups: Array<() => void | Promise<void>> = [];
	let hosted: Awaited<ReturnType<typeof openHostedSession>> | undefined;
	const holdReply = Promise.withResolvers<void>();
	let deferCompletionReply = false;
	onTestFinished(async () => {
		holdReply.resolve();
		try {
			while (cleanups.length) await cleanups.pop()!();
		} finally {
			try {
				await hosted?.close("delete");
			} finally {
				vi.restoreAllMocks();
				vi.unstubAllEnvs();
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 128_000 },
			cacheWarming: "off",
		}),
	);
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv(`${ENV_PREFIX}_HOME`, join(dir, "product"));
	vi.stubEnv(`${ENV_PREFIX}_KERNEL_PYTHON`, fileURLToPath(new URL("../../runtime/.venv/bin/python", import.meta.url)));
	const locations = resolveLocations();
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: locations.files.auth.path,
		modelsPath: locations.files.models.path,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const model = faux.getModel();
	const descriptor = { activeSessionId: randomUUID(), cwd: dir, sessionPath: join(dir, "session.jsonl") };
	async function open(mode: "create" | "reopen") {
		hosted = await withResolvedLocations(locations, () =>
			openHostedSession({ descriptor, agentDir, modelRuntime, mode, selection: { model } }),
		);
		return hosted;
	}

	interface KernelWire {
		handleEvent(event: Record<string, unknown>): void;
		writeLine(frame: Record<string, unknown>): Promise<void>;
	}
	const frames: Record<string, unknown>[] = [];
	const observers = new Set<(frame: Record<string, unknown>) => void>();
	function record(frame: Record<string, unknown>) {
		frames.push(frame);
		for (const observe of observers) observe(frame);
	}
	function when(predicate: (frame: Record<string, unknown>) => boolean) {
		const seen = frames.find(predicate);
		if (seen) return Promise.resolve(seen);
		return new Promise<Record<string, unknown>>((resolve) => {
			function observe(frame: Record<string, unknown>) {
				if (!predicate(frame)) return;
				observers.delete(observe);
				resolve(frame);
			}
			observers.add(observe);
		});
	}
	function isNotice(frame: Record<string, unknown>, type: string) {
		return frame.event === "host_request" && isRecord(frame.data) && frame.data.type === type;
	}
	const proto = ReplKernelManager.prototype as unknown as KernelWire;
	const { handleEvent, writeLine } = proto;
	vi.spyOn(proto, "handleEvent").mockImplementation(function (this: KernelWire, event) {
		handleEvent.call(this, event);
		record(event);
	});
	vi.spyOn(proto, "writeLine").mockImplementation(async function (this: KernelWire, frame) {
		if (frame.type !== "host_reply") {
			if (frame.type === "execute") record(frame);
			return writeLine.call(this, frame);
		}
		const completion = frames.some((event) => event.id === frame.id && isNotice(event, "bash.completed"));
		if (completion && deferCompletionReply) {
			record(frame);
			await holdReply.promise;
			return writeLine.call(this, frame);
		}
		await writeLine.call(this, frame);
		record(frame);
	});
	async function gate() {
		const connected = Promise.withResolvers<Socket>();
		const server = createTcpServer((socket) => {
			cleanups.push(() => {
				socket.destroy();
			});
			connected.resolve(socket);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		cleanups.push(
			() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
		);
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP address");
		return { client: connected.promise, port: address.port };
	}
	const { session, inputController, close, stopWindowRun } = await open("create");
	async function startHandle(setup = "") {
		const commandGate = await gate();
		const shellCode = `import socket; s=socket.create_connection(('127.0.0.1', ${commandGate.port})); s.recv(1); print('hosted result')`;
		faux.setResponses([
			pythonCell(
				`from shlex import join\nfrom sys import executable\nh = bash(join([executable, '-c', ${JSON.stringify(shellCode)}]))\n${setup}\nh.pid`,
			),
			fauxAssistantMessage("Handle started"),
		]);
		await session.prompt("Start the detached command.");
		expect(session.messages.findLast((message) => message.role === "toolResult")).toMatchObject({ isError: false });
		return commandGate;
	}
	async function completion(exitCode = 0) {
		const request = await when(
			(frame) => isNotice(frame, "bash.completed") && isRecord(frame.data) && frame.data.exitCode === exitCode,
		);
		expect(await when((frame) => frame.type === "host_reply" && frame.id === request.id)).toMatchObject({
			data: { status: "ok" },
		});
		return request;
	}
	function shellNotices(current = session) {
		return current.messages.filter(
			(message) => message.role === "custom" && message.customType === "async_bash_completion",
		);
	}
	return {
		faux,
		session,
		inputController,
		stopWindowRun,
		close,
		gate,
		startHandle,
		completion,
		shellNotices,
		when,
		isNotice,
		frames,
		deferReply: () => {
			deferCompletionReply = true;
		},
		allowReply: holdReply.resolve,
		reopen: () => open("reopen"),
		heldPath: `${descriptor.sessionPath}.held-inputs.json`,
	};
}

it("#254: one unread Bash exit wakes one idle hosted turn", async (ctx) => {
	const { faux, session, inputController, startHandle, completion, shellNotices, frames, isNotice } =
		await bashFixture(ctx);
	const command = await startHandle();
	const before = faux.state.callCount;
	faux.setResponses([fauxAssistantMessage("Saw completion")]);
	(await command.client).end("x");
	await completion();
	await inputController.waitForIdle();
	expect(session.getLastAssistantText()).toBe("Saw completion");
	expect(faux.state.callCount - before).toBe(1);
	expect(shellNotices()).toEqual([expect.objectContaining({ details: expect.objectContaining({ exitCode: 0 }) })]);

	faux.setResponses([pythonCell("h.output().strip()"), fauxAssistantMessage("Read delivered result")]);
	await session.prompt("Read the handle that already woke the session.");
	await inputController.waitForIdle();
	expect(frames.filter((frame) => isNotice(frame, "bash.consumed"))).toHaveLength(1);
	expect(shellNotices()).toHaveLength(1);
	expect(faux.state.callCount - before).toBe(3);
});

it("#254: a cell cannot disable Bash notices by clearing the startup flag", async (ctx) => {
	const { faux, session, inputController, startHandle, shellNotices, when } = await bashFixture(ctx);
	faux.setResponses([
		pythonCell('import os\nassert os.environ.pop("PI_AGENT_KERNEL_BASH_COMPLETION") == "1"'),
		fauxAssistantMessage("Cleared the environment flag"),
	]);
	await session.prompt("Clear the environment flag.");
	expect(session.messages.findLast((message) => message.role === "toolResult")).toMatchObject({ isError: false });
	const command = await startHandle();
	const before = faux.state.callCount;
	faux.setResponses([fauxAssistantMessage("Saw completion")]);
	(await command.client).end("x");
	await when((frame) => {
		const activity = isRecord(frame.data) ? frame.data[BASH_ACTIVITY_DISPLAY_MIME] : undefined;
		return isRecord(activity) && activity.active === false;
	});
	await inputController.waitForIdle();
	expect(shellNotices()).toEqual([expect.objectContaining({ details: expect.objectContaining({ exitCode: 0 }) })]);
	expect(faux.state.callCount - before).toBe(1);
});

it("#254: two unread Bash handles finishing together each deliver their own notice", async (ctx) => {
	const { faux, inputController, gate, startHandle, completion, shellNotices } = await bashFixture(ctx);
	const other = await gate();
	const otherCode = `import socket; s=socket.create_connection(('127.0.0.1', ${other.port})); s.recv(1); raise SystemExit(4)`;
	const command = await startHandle(`other = bash(join([executable, '-c', ${JSON.stringify(otherCode)}]))`);
	const clients = await Promise.all([command.client, other.client]);
	const before = faux.state.callCount;
	faux.setResponses([fauxAssistantMessage("First notice"), fauxAssistantMessage("Second notice")]);
	for (const socket of clients) socket.end("x");
	await Promise.all([completion(), completion(4)]);
	await inputController.waitForIdle();
	const notices = shellNotices();
	expect(notices).toHaveLength(2);
	expect(notices).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ details: expect.objectContaining({ exitCode: 0 }) }),
			expect.objectContaining({ details: expect.objectContaining({ exitCode: 4 }) }),
		]),
	);
	expect(faux.state.callCount - before).toBe(2);
});

const readBetweenWriteAndArm = `from rlm import repl
from threading import Event
read_requested, read_completed = Event(), Event()
send_frame = repl._send
def hold_after_send(frame):
    send_frame(frame)
    if frame.get('event') == 'host_request' and frame.get('data', {}).get('type') == 'bash.completed':
        read_requested.set()
        if not read_completed.wait(5):
            raise RuntimeError('thread did not read between completion send and arm')
repl._send = hold_after_send
def read_in_thread():
    if not read_requested.wait(5):
        raise RuntimeError('completion frame was not written')
    try:
        return h.output().strip()
    finally:
        read_completed.set()`;

const interruptAfterCompletionWrite = `from rlm import repl
send_frame = repl._send
def interrupt_after_completion_write(frame):
    send_frame(frame)
    if frame.get('event') == 'host_request' and frame.get('data', {}).get('type') == 'bash.completed':
        repl._send = send_frame
        raise KeyboardInterrupt
repl._send = interrupt_after_completion_write`;

it.for(["acknowledged", "reply held", "thread read inside send", "interrupted after write"] as const)(
	"#254: a hosted cell withdraws the completion before done (%s)",
	async (mode, ctx) => {
		const {
			faux,
			session,
			inputController,
			gate,
			startHandle,
			completion,
			shellNotices,
			when,
			frames,
			isNotice,
			deferReply,
			allowReply,
		} = await bashFixture(ctx);
		const thread = mode === "thread read inside send";
		const setup = thread
			? readBetweenWriteAndArm
			: mode === "interrupted after write"
				? interruptAfterCompletionWrite
				: "";
		const command = await startHandle(setup);
		if (mode !== "acknowledged") deferReply();
		const reader = await gate();
		const before = faux.state.callCount;
		const code = `reader, writer = await asyncio.open_connection('127.0.0.1', ${reader.port})\n${thread ? "result = await asyncio.to_thread(read_in_thread)" : "await reader.read(1)\nresult = h.output().strip()"}\nwriter.close()\nresult`;
		faux.setResponses([pythonCell(code), fauxAssistantMessage("Read the handle")]);
		const prompt = session.prompt("Read the handle after it reaps.");
		let active: Socket | undefined;
		try {
			active = await Promise.race([
				reader.client,
				prompt.then(() => {
					throw new Error("Reader cell ended before its gate");
				}),
			]);
			(await command.client).end("x");
			await completion();
			if (mode === "acknowledged") {
				await when((frame) => {
					const activity = isRecord(frame.data) ? frame.data[BASH_ACTIVITY_DISPLAY_MIME] : undefined;
					return isRecord(activity) && activity.active === false;
				});
			}
			if (!thread) {
				expect(inputController.queuedCount).toBe(1);
				active.end("x");
			}
			await prompt;
			await inputController.waitForIdle();
			const withdraw = frames.findIndex((frame) => isNotice(frame, "bash.consumed"));
			expect(withdraw).toBeGreaterThan(-1);
			const readerCall = frames.find((frame) => frame.type === "execute" && frame.code === code);
			expect(readerCall?.id).toEqual(expect.any(String));
			const readerDone = frames.findIndex((frame) => frame.event === "done" && frame.id === readerCall?.id);
			expect(readerDone).toBeGreaterThan(withdraw);
			expect(shellNotices()).toEqual([]);
			expect(faux.state.callCount - before).toBe(2);
			expect(session.messages.findLast((message) => message.role === "toolResult")).toMatchObject({
				content: [{ type: "text", text: "'hosted result'" }],
				isError: false,
			});
		} finally {
			allowReply();
			active?.destroy();
			await Promise.allSettled([prompt]);
		}
	},
);

it("#254: oldest exact Bash notice is withdrawn and the others steer the active run", async (ctx) => {
	const { faux, session, inputController, gate, startHandle, completion, shellNotices } = await bashFixture(ctx);
	const command = await startHandle();
	const reader = await gate();
	const before = faux.state.callCount;
	const code = `from rlm import repl
reader, writer = await asyncio.open_connection('127.0.0.1', ${reader.port})
reply = await repl.host_request({'type': 'bash.completed', 'pid': h.pid + 1, 'command': h.command, 'exitCode': 5})
assert reply['status'] == 'ok', reply
await reader.read(1)
writer.close()
for command, exit_code in [(h.command + ' other', 7), (h.command, 9)]:
    reply = await repl.host_request({'type': 'bash.completed', 'pid': h.pid, 'command': command, 'exitCode': exit_code})
    assert reply['status'] == 'ok', reply
h.output().strip()`;
	let runs = 0;
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "agent_start") runs++;
	});
	faux.setResponses([
		pythonCell(code),
		(context) => {
			expect(contentText(context.messages.at(-1)!.content)).toMatch(/^\[bash-done pid:\d+ exit:5\]/);
			return fauxAssistantMessage("Saw the same command with a different PID");
		},
		(context) => {
			expect(contentText(context.messages.at(-1)!.content)).toMatch(/^\[bash-done pid:\d+ exit:7\]/);
			return fauxAssistantMessage("Saw the same PID with a different command");
		},
		(context) => {
			expect(contentText(context.messages.at(-1)!.content)).toMatch(/^\[bash-done pid:\d+ exit:9\]/);
			return fauxAssistantMessage("Saw the newer exact match");
		},
	]);
	const prompt = session.prompt("Read one result and continue.");
	let active: Socket | undefined;
	try {
		active = await Promise.race([
			reader.client,
			prompt.then(() => {
				throw new Error("Reader cell ended before its gate");
			}),
		]);
		await completion(5);
		(await command.client).end("x");
		await completion();
		active.end("x");
		await prompt;
		await inputController.waitForIdle();
		expect(shellNotices()).toEqual([
			expect.objectContaining({ details: expect.objectContaining({ exitCode: 5 }) }),
			expect.objectContaining({ details: expect.objectContaining({ exitCode: 7 }) }),
			expect.objectContaining({ details: expect.objectContaining({ exitCode: 9 }) }),
		]);
		expect(session.getLastAssistantText()).toBe("Saw the newer exact match");
		expect(faux.state.callCount - before).toBe(4);
		expect(runs).toBe(1);
	} finally {
		unsubscribe();
		active?.destroy();
		await Promise.allSettled([prompt]);
	}
});

it.for(["resume", "restart"] as const)("#254: paused Bash notices stay memory-only through %s", async (mode, ctx) => {
	const {
		faux,
		session,
		inputController,
		stopWindowRun,
		close,
		reopen,
		startHandle,
		completion,
		shellNotices,
		heldPath,
	} = await bashFixture(ctx);
	const command = await startHandle();
	const before = faux.state.callCount;
	await stopWindowRun(); // The daemon abort command calls this same production operation.
	(await command.client).end("x");
	await completion();
	await inputController.waitForIdle();
	expect(faux.state.callCount).toBe(before);
	expect(inputController.windowInput()).toMatchObject({ paused: true, count: 1, canRestore: false, user: [] });
	const restore = vi.fn();
	expect(inputController.restoreWindowInput(restore)).toBe(0);
	expect(restore).not.toHaveBeenCalled();
	expect(JSON.parse(readFileSync(heldPath, "utf8"))).toEqual({ paused: true });

	if (mode === "restart") {
		await close("restart");
		expect(JSON.parse(readFileSync(heldPath, "utf8"))).toEqual({ paused: true });
	}
	const current = mode === "restart" ? await reopen() : { session, inputController };
	faux.setResponses([
		(context) => {
			expect(contentText(context.messages.at(-1)!.content)).toBe("Resume with my own input.");
			return fauxAssistantMessage("Resumed on user input");
		},
		fauxAssistantMessage("Then Bash"),
	]);
	await current.session.prompt("Resume with my own input.");
	await current.inputController.waitForIdle();
	expect(current.inputController.windowInput()).toMatchObject({ paused: false, count: 0 });
	expect(faux.state.callCount - before).toBe(mode === "restart" ? 1 : 2);
	expect(shellNotices(current.session)).toHaveLength(mode === "restart" ? 0 : 1);
	expect(current.session.getLastAssistantText()).toBe(mode === "restart" ? "Resumed on user input" : "Then Bash");
});

it.for([
	{ boundary: "idle preparation", afterStop: "resume", exits: [0] },
	{ boundary: "idle agent_start", afterStop: "read", exits: [0] },
	{ boundary: "idle compaction", afterStop: "restart", exits: [0] },
	{ boundary: "between-turn compaction", afterStop: "resume", exits: [0, 4] },
	{ boundary: "between-turn compaction", afterStop: "read", exits: [0] },
] as const)(
	"#254: an unwritten Bash notice survives a stop in $boundary ($afterStop)",
	async ({ boundary, afterStop, exits }, ctx) => {
		const {
			faux,
			session,
			inputController,
			stopWindowRun,
			close,
			reopen,
			gate,
			startHandle,
			completion,
			shellNotices,
			heldPath,
		} = await bashFixture(ctx);
		const boundaryHeld = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		ctx.onTestFinished(() => release.resolve());
		const runner = session.extensionRunner;
		if (boundary === "idle preparation") {
			const before = runner.emitBeforeAgentStart.bind(runner);
			vi.spyOn(runner, "emitBeforeAgentStart").mockImplementation(async (...args) => {
				if (args[0]?.messageType === "custom" && args[0].message.customType === "async_bash_completion") {
					boundaryHeld.resolve();
					await release.promise;
				}
				return before(...args);
			});
		} else if (boundary !== "idle agent_start") {
			const handles = runner.hasHandlers.bind(runner);
			vi.spyOn(runner, "hasHandlers").mockImplementation(
				(event) => event === "session_before_compact" || handles(event),
			);
			const emit = runner.emit.bind(runner);
			vi.spyOn(runner, "emit").mockImplementation(async (event) => {
				if (event.type === "session_before_compact") {
					boundaryHeld.resolve();
					await release.promise;
					return { cancel: true };
				}
				return emit(event);
			});
		}
		faux.setResponses([fauxAssistantMessage("First answer")]);
		await session.prompt(`Seed compactable history. ${"earlier context ".repeat(40)}`);
		const second = exits.length === 2 ? await gate() : undefined;
		const secondCode =
			second &&
			`import socket; s=socket.create_connection(('127.0.0.1', ${second.port})); s.recv(1); raise SystemExit(4)`;
		const command = await startHandle(
			secondCode ? `second = bash(join([executable, '-c', ${JSON.stringify(secondCode)}]))` : "",
		);
		if (boundary === "idle agent_start") {
			const emit = runner.emit.bind(runner);
			vi.spyOn(runner, "emit").mockImplementation(async (event) => {
				if (event.type === "agent_start") {
					boundaryHeld.resolve();
					await release.promise;
				}
				return emit(event);
			});
		}
		let busy: Promise<void> | undefined;
		let cellGate: Socket | undefined;
		try {
			if (boundary === "between-turn compaction") {
				const reader = await gate();
				faux.setResponses([
					pythonCell(
						`r, w = await asyncio.open_connection('127.0.0.1', ${reader.port})\nawait r.read(1)\nw.close()`,
					),
				]);
				busy = session.prompt("Keep this turn open until the notice is queued.");
				cellGate = await Promise.race([
					reader.client,
					busy.then(() => {
						throw new Error("Busy turn ended before its tool gate");
					}),
				]);
				expect(session.requestCompaction()).toMatchObject({ scheduled: true });
			} else if (boundary === "idle compaction") {
				session.setAutoCompactionEnabled(true);
			}
			(await command.client).end("x");
			await completion();
			if (cellGate) {
				expect(inputController.queuedCount).toBe(1);
				cellGate.end("x");
			}
			await Promise.race([
				boundaryHeld.promise,
				inputController.waitForIdle().then(() => {
					throw new Error("Input settled before the stop boundary");
				}),
			]);
			expect(inputController.queuedCount).toBe(0);
			expect(shellNotices()).toEqual([]);
			if (second) {
				(await second.client).end("x");
				await completion(4);
				expect(inputController.queuedCount).toBe(1);
			}
			const countAtStop = faux.state.callCount;
			const stopping = stopWindowRun();
			release.resolve();
			await stopping;
			await inputController.waitForIdle();
			expect(faux.state.callCount).toBe(countAtStop);
			expect(shellNotices()).toEqual([]);
			expect(inputController.windowInput()).toMatchObject({ paused: true, count: exits.length, canRestore: false });
			session.setAutoCompactionEnabled(false);
			if (afterStop === "restart") {
				await close("restart");
				expect(JSON.parse(readFileSync(heldPath, "utf8"))).toEqual({ paused: true });
			}
			const current = afterStop === "restart" ? await reopen() : { session, inputController };
			faux.setResponses([
				(context) => {
					expect(contentText(context.messages.at(-1)!.content)).toBe("Resume with my own input.");
					return afterStop === "read"
						? pythonCell("h.output().strip()")
						: fauxAssistantMessage("User input first");
				},
				...(afterStop === "read" ? [fauxAssistantMessage("Handle read")] : []),
				...(afterStop === "resume" ? exits.map(() => fauxAssistantMessage("Saw one notice")) : []),
			]);
			await current.session.prompt("Resume with my own input.");
			await current.inputController.waitForIdle();
			const persisted = current.session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "async_bash_completion");
			expect(persisted).toEqual(
				afterStop === "resume"
					? exits.map((exitCode) => expect.objectContaining({ details: expect.objectContaining({ exitCode }) }))
					: [],
			);
			expect(faux.state.callCount - countAtStop).toBe(
				afterStop === "resume" ? 1 + exits.length : afterStop === "read" ? 2 : 1,
			);
			if (afterStop === "read") {
				expect(current.session.messages.findLast((message) => message.role === "toolResult")).toMatchObject({
					content: [{ type: "text", text: "'hosted result'" }],
					isError: false,
				});
			}
		} finally {
			release.resolve();
			cellGate?.destroy();
			await busy;
		}
	},
);

it("#254: a saved Bash notice is not replayed after stop and resume", async (ctx) => {
	const { faux, session, inputController, stopWindowRun, startHandle, completion } = await bashFixture(ctx);
	const command = await startHandle();
	const responding = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	faux.setResponses([
		async () => {
			responding.resolve();
			await release.promise;
			return fauxAssistantMessage("Stopped notice turn");
		},
	]);
	const savedNotices = () =>
		SessionManager.open(session.sessionFile!)
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "async_bash_completion");
	try {
		(await command.client).end("x");
		await completion();
		await Promise.race([
			responding.promise,
			inputController.waitForIdle().then(() => {
				throw new Error("Notice turn settled before the model responded");
			}),
		]);
		expect(savedNotices()).toHaveLength(1);
		const stopping = stopWindowRun();
		release.resolve();
		await stopping;
		await inputController.waitForIdle();

		faux.setResponses([fauxAssistantMessage("Resumed on user input"), fauxAssistantMessage("Repeated notice")]);
		await session.prompt("Resume with my own input.");
		await inputController.waitForIdle();
		expect(savedNotices()).toHaveLength(1);
		expect(session.getLastAssistantText()).toBe("Resumed on user input");
	} finally {
		release.resolve();
		await inputController.waitForIdle();
	}
});

const wait = (activeSessionId: string) => request({ type: "wait_for_idle", activeSessionId });

describe("native launch worker", () => {
	async function launchFixture() {
		const locations = resolveLocations();
		const modelRuntime = await ModelRuntime.create({
			authPath: locations.files.auth.path,
			modelsPath: locations.files.models.path,
		});
		const descriptor: Descriptor = {
			activeSessionId: randomUUID(),
			cwd: f.dir,
			sessionPath: join(f.dir, "launch.jsonl"),
		};
		return {
			descriptor,
			modelRuntime,
			open: (
				options: Pick<
					Parameters<typeof openHostedSession>[0],
					"launch" | "mesh" | "parent" | "selection" | "recovering" | "syncRootName"
				> & {
					mode: "create" | "import" | "reopen";
				},
			) =>
				withResolvedLocations(locations, () =>
					openHostedSession({ descriptor, agentDir: f.agent, modelRuntime, ...options }),
				),
		};
	}

	it.each(["long", "blank", "malformed prefix", "damaged body"] as const)(
		"AC-40: checks a %s launch transcript under its lease",
		async (kind) => {
			const { descriptor, open } = await launchFixture();
			const path = descriptor.sessionPath;
			const header = JSON.stringify({
				type: "session",
				version: 3,
				id: "selected",
				cwd: f.dir,
				timestamp: new Date().toISOString(),
			});
			const info = JSON.stringify({
				type: "session_info",
				id: "name",
				parentId: null,
				timestamp: new Date().toISOString(),
				name: "Kept name",
			});
			const named = kind === "long" || kind === "blank";
			const prefix =
				kind === "long"
					? `${header.padEnd(64 * 1024)}\n`
					: kind === "blank"
						? `\n${header}\n`
						: kind === "malformed prefix"
							? `not JSON\n${header}\n`
							: `${header}\nbad body\n`;
			const before = `${prefix}${info}\n`;
			writeFileSync(path, before);
			const root = join(f.dir, "mesh");
			const owner = {};
			const cotal = named
				? new CotalMesh(
						{
							kind: "cotal",
							meshRoot: root,
							config: { space: "fixture", server: "nats://127.0.0.1:1" },
							followUp: false,
						},
						f.path,
					)
				: undefined;
			const mesh = cotal && {
				root,
				register: (session: Parameters<CotalMesh["register"]>[0]) => cotal.register(session, owner, async () => {}),
				close: (id: string) => cotal.remove(id, owner),
				delete: async () => {},
				send: async () => {
					throw new Error("Unexpected message");
				},
			};
			const opened = open({
				mode: "import",
				launch: { cwd: f.dir, target: { type: "open", path, sessionId: "selected" } },
				mesh,
			});
			if (!named) {
				await expect(opened).rejects.toThrow(`at ${path}:${kind === "malformed prefix" ? 1 : 2}`);
			} else {
				const hosted = await opened;
				try {
					expect(hosted.session.sessionId).toBe("selected");
					expect(hosted.session.sessionManager.getCwd()).toBe(f.dir);
					expect(hosted.session.sessionName).toBe("Kept name");
					expect(cotal?.reason).toMatch(kind === "long" ? /Enrollment transcript identity mismatch/ : /JSON/);
					expect(existsSync(join(root, "enrollments", "selected.json"))).toBe(false);
				} finally {
					await hosted.close("delete");
				}
			}
			expect(readFileSync(path, "utf8")).toBe(before);
		},
	);

	it.each(["absent", "empty"] as const)("AC-41: opens an exact ID at an %s explicit path", async (kind) => {
		const { descriptor, open } = await launchFixture();
		const path = descriptor.sessionPath;
		if (kind === "empty") writeFileSync(path, "");
		const hosted = await open({
			mode: "create",
			launch: { cwd: f.dir, target: { type: "create", path, sessionId: "native-id" } },
		});
		try {
			expect(hosted.current().endpoint).toMatchObject({
				sessionId: "native-id",
				activeSessionId: descriptor.activeSessionId,
			});
			expect(JSON.parse(readFileSync(path, "utf8").split("\n")[0]!)).toMatchObject({
				id: "native-id",
				cwd: f.dir,
				rlmDepth: 0,
			});
		} finally {
			await hosted.close("delete");
		}
	});

	it("AC-53: validates a launch before writing an explicit path", async () => {
		const { descriptor, open } = await launchFixture();
		const path = descriptor.sessionPath;
		const target = { type: "create", path } as const;
		const other = join(f.dir, "other");
		mkdirSync(other);
		writeFileSync(path, "");
		await expect(
			open({ mode: "create", launch: { cwd: other, target, trust: { kind: "explicit", trusted: true } } }),
		).rejects.toMatchObject({ code: "location_mismatch" });
		await expect(
			open({ mode: "create", launch: { cwd: f.dir, target, provider: "not-a-provider", model: "unknown" } }),
		).rejects.toThrow("Unknown provider");
		await expect(
			open({ mode: "create", launch: { cwd: f.dir, target: { ...target, sessionId: "a/b" } } }),
		).rejects.toThrow("Session id must");
		expect(readFileSync(path, "utf8")).toBe("");
		writeFileSync(path, "populated");
		await expect(open({ mode: "create", launch: { cwd: f.dir, target } })).rejects.toMatchObject({ code: "EEXIST" });
		expect(readFileSync(path, "utf8")).toBe("populated");
	});

	it("a launch reopen takes its name from the saved transcript", async () => {
		const { descriptor, open } = await launchFixture();
		const initial = await open({ mode: "create" });
		const sessionId = initial.session.sessionId;
		await initial.close("restart");
		descriptor.name = "older roster name";
		SessionManager.open(descriptor.sessionPath).appendSessionInfo("offline rename");
		const before = readFileSync(descriptor.sessionPath, "utf8");
		const hosted = await open({
			mode: "reopen",
			launch: { cwd: f.dir, target: { type: "open", path: descriptor.sessionPath, sessionId } },
		});
		try {
			expect(hosted.session.sessionName).toBe("offline rename");
			expect(readFileSync(descriptor.sessionPath, "utf8")).toBe(before);
		} finally {
			await hosted.close("delete");
		}
	});

	function writeSavedModel({ cwd, sessionPath }: Descriptor) {
		const timestamp = new Date(0).toISOString();
		writeFileSync(
			sessionPath,
			[
				{ type: "session", version: 3, id: "previous", cwd, timestamp },
				{ type: "model_change", id: "model", parentId: null, provider: "local", modelId: "echo", timestamp },
			]
				.map((row) => `${JSON.stringify(row)}\n`)
				.join(""),
		);
	}

	function claimFixtureName(meshRoot: string, name: string) {
		const sessionFile = join(f.dir, "holder.jsonl");
		const sessionId = "other";
		const id = `U${"A".repeat(55)}`;
		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: sessionId, cwd: f.dir, rlmDepth: 0 })}\n`);
		mkdirSync(join(meshRoot, "directory"), { recursive: true, mode: 0o700 });
		mkdirSync(join(meshRoot, "enrollments"), { recursive: true, mode: 0o700 });
		writeFileSync(
			join(meshRoot, "directory", `${sessionId}.json`),
			JSON.stringify({ sessionId, name, principal: `local.${id}`, homeSocket: f.path }),
		);
		writeFileSync(
			join(meshRoot, "enrollments", `${sessionId}.json`),
			JSON.stringify({
				sessionId,
				sessionFile,
				identity: { id, seed: "fixture only" },
				lifecycleUid: "fixture",
				allowSubscribe: [],
			}),
			{ mode: 0o600 },
		);
	}

	function testMesh() {
		return {
			root: join(f.dir, "mesh"),
			register: vi.fn<NonNullable<Parameters<typeof openHostedSession>[0]["mesh"]>["register"]>(async () => {}),
			close: async () => {},
			delete: async () => {},
			send: async () => {
				throw new Error("Unexpected message");
			},
		};
	}

	it.each(["stopped roster session", "import", "explicit name"] as const)(
		"checks a taken mesh name for %s",
		async (scenario) => {
			const { descriptor, open } = await launchFixture();
			writeSavedModel(descriptor);
			SessionManager.open(descriptor.sessionPath).appendSessionInfo("Taken");
			const mesh = testMesh();
			claimFixtureName(mesh.root, "Taken");
			const opened = open({
				mode: scenario === "import" ? "import" : "reopen",
				launch: {
					cwd: f.dir,
					target: { type: "open", path: descriptor.sessionPath, sessionId: "previous" },
					name: scenario === "explicit name" ? "Taken" : undefined,
				},
				mesh,
			});
			if (scenario !== "stopped roster session") {
				await expect(opened).rejects.toMatchObject({ code: "session_name_in_use" });
				expect(mesh.register).not.toHaveBeenCalled();
				return;
			}
			const hosted = await opened;
			try {
				expect(hosted.session.sessionName).toBe("Taken");
				// A non-creating registration falls back to ID-only on a name conflict.
				expect(mesh.register).toHaveBeenCalledWith(
					expect.objectContaining({
						creating: false,
						endpoint: expect.objectContaining({ sessionId: "previous", sessionName: "Taken" }),
					}),
					expect.any(Function),
					expect.any(Promise),
				);
			} finally {
				await hosted.close("restart");
			}
		},
	);

	it.each(["fails", "succeeds"] as const)(
		"keeps roster and transcript in sync when a launch rename %s",
		async (outcome) => {
			const { descriptor, open } = await launchFixture();
			descriptor.name = "Original";
			writeSavedModel(descriptor);
			SessionManager.open(descriptor.sessionPath).appendSessionInfo("Original");
			const roster = join(f.agent, "daemon", "roster.json");
			mkdirSync(dirname(roster), { recursive: true, mode: 0o700 });
			writeFileSync(roster, JSON.stringify([descriptor]));
			const mesh = testMesh();
			const syncRootName = vi.fn(async (name: string | undefined) => {
				writeFileSync(roster, JSON.stringify([{ ...descriptor, name }]));
				if (outcome === "fails") claimFixtureName(mesh.root, "New name");
			});
			const opened = open({
				mode: "reopen",
				mesh,
				syncRootName,
				launch: {
					cwd: f.dir,
					target: { type: "open", path: descriptor.sessionPath, sessionId: "previous" },
					name: "New name",
				},
			});
			if (outcome === "fails") await expect(opened).rejects.toMatchObject({ code: "session_name_in_use" });
			else await (await opened).close("restart");
			const expected = outcome === "fails" ? "Original" : "New name";
			expect(SessionManager.open(descriptor.sessionPath).getSessionName()).toBe(expected);
			expect(JSON.parse(readFileSync(roster, "utf8"))).toMatchObject([{ name: expected }]);
			expect(syncRootName.mock.calls.map(([name]) => name)).toEqual(
				outcome === "fails" ? ["Original"] : ["Original", "New name"],
			);
			if (outcome === "succeeds") {
				await f.start();
				await wait(descriptor.activeSessionId);
				expect(await request({ type: "list" })).toMatchObject({
					sessions: [{ activeSessionId: descriptor.activeSessionId, name: expected, state: "running" }],
				});
				expect(SessionManager.open(descriptor.sessionPath).getSessionName()).toBe(expected);
			}
		},
	);

	it.each([
		{ join: "no effort", thinking: undefined, expected: "high" },
		{ join: "the clamped effort", thinking: "off", expected: "off" },
	] as const)("saves the requested effort without model credentials, then a join with $join", async (row) => {
		await f.startModel();
		const modelPath = join(f.agent, "models.json");
		const models = JSON.parse(readFileSync(modelPath, "utf8"));
		const { apiKey, ...gone } = models.providers.local;
		models.providers.gone = gone;
		writeFileSync(modelPath, JSON.stringify(models));
		const first = await launchFixture();
		const path = first.descriptor.sessionPath;
		writeSavedModel(first.descriptor);
		const saved = SessionManager.open(path);
		saved.appendModelChange("gone", "other");
		saved.appendThinkingLevelChange("low");
		const target = { type: "open", path, sessionId: "previous" } as const;
		const fallback = await first.open({ mode: "reopen", launch: { cwd: f.dir, target, thinking: "high" } });
		try {
			expect(fallback.session.model).toMatchObject({ provider: "local", id: "echo" });
			expect(fallback.session.thinkingLevel).toBe("off");
			await fallback.applyLaunchOptions({ cwd: f.dir, target, thinking: row.thinking });
			expect(fallback.session.thinkingLevel).toBe("off");
		} finally {
			await fallback.close("restart");
		}
		models.providers.gone.apiKey = apiKey;
		writeFileSync(modelPath, JSON.stringify(models));
		const restored = await (await launchFixture()).open({ mode: "reopen", launch: { cwd: f.dir, target } });
		try {
			expect(restored.session.model).toMatchObject({ provider: "gone", id: "other" });
			expect(restored.session.thinkingLevel).toBe(row.expected);
		} finally {
			await restored.close("restart");
		}
	});

	it.each(["stopped", "fork"] as const)(
		"keeps the %s model and effort on restart before any turn",
		async (scenario) => {
			await f.startModel();
			const { descriptor, open } = await launchFixture();
			const sourcePath = scenario === "fork" ? join(f.dir, "source.jsonl") : descriptor.sessionPath;
			writeSavedModel({ ...descriptor, sessionPath: sourcePath });
			SessionManager.open(sourcePath).appendThinkingLevelChange("off");
			const initial = readFileSync(sourcePath, "utf8");
			const selectionEntries = (path: string) =>
				SessionManager.open(path)
					.getBranch()
					.filter((entry) => entry.type === "model_change" || entry.type === "thinking_level_change");
			const saved = selectionEntries(sourcePath);
			const target =
				scenario === "fork"
					? ({ type: "fork", sourcePath } as const)
					: ({ type: "open", path: sourcePath, sessionId: "previous" } as const);
			const launch = { cwd: f.dir, target };
			const mode = scenario === "fork" ? "create" : "reopen";
			const hosted = await open({ mode, launch: { ...launch, model: "local/other", thinking: "high" } });
			try {
				expect(hosted.session.model?.id).toBe("other");
				expect(hosted.session.thinkingLevel).toBe("high");
			} finally {
				await hosted.close("restart");
			}
			const restarted = await open({ mode: "reopen", recovering: true });
			try {
				expect(restarted.session.model?.id).toBe("other");
				expect(restarted.session.thinkingLevel).toBe("high");
				expect(selectionEntries(descriptor.sessionPath).slice(saved.length)).toEqual([
					expect.objectContaining({ type: "model_change", provider: "local", modelId: "other" }),
					expect.objectContaining({ type: "thinking_level_change", thinkingLevel: "high" }),
				]);
			} finally {
				await restarted.close("restart");
			}
			if (scenario === "fork") expect(readFileSync(sourcePath, "utf8")).toBe(initial);
			if (scenario === "fork") descriptor.sessionPath = join(f.dir, "fresh-fork.jsonl");
			const reopened = await open({ mode, launch });
			try {
				expect(selectionEntries(descriptor.sessionPath)).toHaveLength(
					saved.length + (scenario === "stopped" ? 2 : 0),
				);
			} finally {
				await reopened.close("restart");
			}
		},
	);

	it.each(["create", "reopen"] as const)("refreshes a stale native extension model scope on %s", async (mode) => {
		await f.startModel();
		const { descriptor, modelRuntime, open } = await launchFixture();
		const providerId = "scope-fixture";
		const model = fauxProvider({ provider: providerId }).getModel();
		const env = "PRIME_TEST_SCOPE_KEY";
		vi.stubEnv(env, "faux-key");
		const extensions = join(f.agent, "extensions");
		mkdirSync(extensions);
		writeFileSync(
			join(extensions, "scope.js"),
			`
export default (pi) => pi.registerProvider({
	id: ${JSON.stringify(providerId)}, name: "Scope fixture",
	getModels: () => [${JSON.stringify(model)}],
	auth: { apiKey: {
		name: "Fixture environment key",
		check: async ({ ctx }) => await ctx.env(${JSON.stringify(env)}) ? { type: "api_key", source: "fixture env" } : undefined,
		resolve: async ({ ctx }) => ({ auth: { apiKey: await ctx.env(${JSON.stringify(env)}) } }),
	} },
	stream() { throw new Error("Scope test must not request a model response"); },
	streamSimple() { throw new Error("Scope test must not request a model response"); },
});`,
		);
		writeFileSync(
			join(f.agent, "settings.json"),
			JSON.stringify({ enabledModels: [`${providerId}/${model.id}`, "local/other"] }),
		);
		if (mode === "reopen") writeSavedModel(descriptor);

		// Force the extension's background refresh to supersede the awaited services refresh.
		// Leave the newer auth pass pending until after open; a scope availability pass gets a fresh signal.
		const firstStarted = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let first: AbortSignal | undefined;
		let second: AbortSignal | undefined;
		let registering: string | undefined;
		const pending: Promise<unknown>[] = [];
		const refresh = modelRuntime.refresh.bind(modelRuntime);
		vi.spyOn(modelRuntime, "refresh").mockImplementation((options) => {
			if (!registering) return refresh(options);
			const pass = (registering === providerId ? firstStarted.promise : release.promise).then(() =>
				refresh(options),
			);
			pending.push(pass);
			return pass;
		});
		const register = modelRuntime.registerNativeProvider.bind(modelRuntime);
		vi.spyOn(modelRuntime, "registerNativeProvider").mockImplementation((provider) => {
			registering = provider.id;
			try {
				if (provider.id !== providerId) return register(provider);
				const apiKey = provider.auth.apiKey!;
				register({
					...provider,
					auth: {
						apiKey: {
							...apiKey,
							async check(input) {
								if (!first) {
									first = input.signal;
									firstStarted.resolve();
								} else if (input.signal !== first && !second) {
									second = input.signal;
									secondStarted.resolve();
								}
								if (input.signal === first) await secondStarted.promise;
								if (input.signal === second) await release.promise;
								return apiKey.check!(input);
							},
						},
					},
				});
			} finally {
				registering = undefined;
			}
		});
		try {
			const hosted = await open({
				mode,
				launch: {
					cwd: f.dir,
					target:
						mode === "create"
							? { type: "create" }
							: {
									type: "open",
									path: descriptor.sessionPath,
									sessionId: "previous",
								},
				},
			});
			try {
				expect(hosted.session.model).toMatchObject(
					mode === "create" ? { provider: providerId, id: model.id } : { provider: "local", id: "echo" },
				);
				expect(hosted.session.scopedModels.map(({ model }) => `${model.provider}/${model.id}`)).toEqual([
					`${providerId}/${model.id}`,
					"local/other",
				]);
				if (mode === "create")
					expect(await hosted.session.cycleModel()).toMatchObject({ model: { id: "other" }, isScoped: true });
			} finally {
				await hosted.close("delete");
			}
		} finally {
			firstStarted.resolve();
			secondStarted.resolve();
			release.resolve();
			await Promise.all(pending);
		}
	});

	it.each([
		["no patterns", undefined, undefined],
		["unmatched pattern", ["scope-fixture/nonexistent-witness"], "No models match pattern"],
		["invalid pattern", [1], "Could not resolve model scope"],
		[
			"availability fails during recovery",
			["local/other"],
			"Could not resolve model scope: Error: fixture auth failed",
		],
	] as const)("preserves the default model when %s", async (scenario, enabledModels, warning) => {
		await f.startModel();
		const { descriptor, modelRuntime, open } = await launchFixture();
		writeFileSync(
			join(f.agent, "settings.json"),
			JSON.stringify({ enabledModels, defaultProvider: "local", defaultModel: "echo" }),
		);
		const available = vi.spyOn(modelRuntime, "getAvailable");
		const recovering = scenario === "availability fails during recovery";
		if (recovering) {
			writeSavedModel(descriptor);
			available.mockRejectedValueOnce(new Error("fixture auth failed"));
		}
		const hosted = await open(recovering ? { mode: "reopen", recovering: true } : { mode: "create" });
		const caps = getCapabilities();
		const terminal = new WorkerTerminalRelay(async () => {});
		const showWarning = vi.spyOn(InteractiveMode.prototype, "showWarning");
		try {
			expect(hosted.session.model).toMatchObject({ provider: "local", id: "echo" });
			expect(hosted.session.scopedModels).toEqual([]);
			if (!enabledModels) expect(available).not.toHaveBeenCalled();
			if (recovering)
				expect(available).toHaveBeenCalledExactlyOnceWith(undefined, { signal: expect.any(AbortSignal) });
			if (warning) {
				terminal.claim("test");
				terminal.receive({
					type: "terminal_capabilities",
					bindingId: "test",
					columns: 120,
					rows: 40,
					images: null,
					trueColor: false,
					hyperlinks: false,
					kittyProtocolActive: false,
				});
				expect(await hosted.showWindow(terminal)).toBe(true);
				expect(showWarning).toHaveBeenCalledWith(expect.stringContaining(warning));
			}
		} finally {
			showWarning.mockRestore();
			terminal.retire();
			setCapabilities(caps);
			await hosted.close("delete");
		}
	});

	it.each([
		["first in list", ["local/other:high", "local/echo"], undefined, undefined, "other", ["other", "echo"]],
		["saved default in list", ["local/other", "local/echo"], "echo", undefined, "echo", ["other", "echo"]],
		["explicit outside list", ["local/other"], undefined, "local/echo", "echo", ["other"]],
		["reopen saved empty", ["local/other"], undefined, undefined, "echo", ["other"]],
	] as const)(
		"root model scope at open (%s)",
		async (scenario, enabledModels, defaultModel, model, expected, scope) => {
			await f.startModel();
			const { descriptor, open } = await launchFixture();
			writeFileSync(
				join(f.agent, "settings.json"),
				JSON.stringify({ enabledModels, defaultProvider: "local", defaultModel }),
			);
			const previous = scenario === "reopen saved empty";
			if (previous) writeSavedModel(descriptor);
			const hosted = await open({
				mode: previous ? "reopen" : "create",
				launch: {
					cwd: f.dir,
					target: previous
						? { type: "open", path: descriptor.sessionPath, sessionId: "previous" }
						: { type: "create" },
					model,
				},
			});
			try {
				expect(hosted.session.model?.id).toBe(expected);
				expect(hosted.session.scopedModels.map(({ model }) => model.id)).toEqual(scope);
				if (scenario === "first in list") expect(hosted.session.thinkingLevel).toBe("high");
			} finally {
				await hosted.close("delete");
			}
		},
	);

	it("a child inherits its model without the root's model scope", async () => {
		await f.startModel();
		writeFileSync(join(f.agent, "settings.json"), '{"enabledModels":["local/other"]}');
		const root = await (await launchFixture()).open({
			mode: "create",
			launch: { cwd: f.dir, target: { type: "create" }, model: "local/echo" },
		});
		try {
			const next = await launchFixture();
			const available = vi.spyOn(next.modelRuntime, "getAvailable");
			next.descriptor.sessionPath = join(f.dir, "child.jsonl");
			const child = await next.open({
				mode: "create",
				parent: { current: root.current, children: () => [] },
				selection: { model: root.session.model, thinkingLevel: root.session.thinkingLevel },
			});
			try {
				expect(root.session.scopedModels.map(({ model }) => model.id)).toEqual(["other"]);
				expect(child.session.model?.id).toBe("echo");
				expect(child.session.scopedModels).toEqual([]);
				expect(available).not.toHaveBeenCalled();
			} finally {
				await child.close("delete");
			}
		} finally {
			await root.close("delete");
		}
	});

	it.each([true, false])("AC-70: request-local trust %s is not inherited by reopen", async (trusted) => {
		const { open } = await launchFixture();
		const project = join(f.dir, CONFIG_DIR_NAME);
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "settings.json"), '{"theme":"dark"}');
		const store = new ProjectTrustStore(f.agent);
		writeFileSync(
			join(f.agent, "settings.json"),
			JSON.stringify({ defaultProjectTrust: trusted ? "never" : "always" }),
		);
		const hosted = await open({
			mode: "create",
			launch: { cwd: f.dir, target: { type: "create" }, trust: { kind: "choice", trusted } },
		});
		try {
			expect(hosted.session.settingsManager.isProjectTrusted()).toBe(trusted);
			expect(store.get(f.dir)).toBeNull();
		} finally {
			await hosted.close("restart");
		}
		const restored = await open({ mode: "reopen" });
		try {
			expect(restored.session.settingsManager.isProjectTrusted()).toBe(!trusted);
			expect(store.get(f.dir)).toBeNull();
		} finally {
			await restored.close("delete");
		}
	});

	it.each([false, true])(
		"AC-42: keeps fork history without the source name (late failure=%s)",
		async (lateFailure) => {
			const { descriptor, open } = await launchFixture();
			const sourcePath = join(f.dir, "source.jsonl");
			const history = {
				type: "custom",
				customType: "fixture",
				data: 7,
				id: "entry",
				parentId: null,
				timestamp: new Date().toISOString(),
			};
			const before = [
				{ type: "session", id: "source-id", version: 3, rlmDepth: 2, cwd: f.dir, timestamp: history.timestamp },
				history,
				{ type: "session_info", name: "source name", id: "name", parentId: "entry", timestamp: history.timestamp },
			]
				.map((line) => JSON.stringify(line))
				.join("\n");
			writeFileSync(sourcePath, before);
			const refusal = new Error("fixture refused mesh registration after creating header");
			const mesh = lateFailure
				? {
						register: async () => {
							throw refusal;
						},
						close: async () => {},
						delete: async () => {},
						send: async () => {
							throw new Error("Unexpected message");
						},
					}
				: undefined;
			const opened = open({ mode: "create", launch: { cwd: f.dir, target: { type: "fork", sourcePath } }, mesh });
			if (lateFailure) await expect(opened).rejects.toBe(refusal);
			else {
				const hosted = await opened;
				try {
					expect(hosted.session.sessionName).toBeUndefined();
				} finally {
					await hosted.close("delete");
				}
			}
			const entries = readFileSync(descriptor.sessionPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(entries[0]).toMatchObject({ parentSession: sourcePath, rlmDepth: 0 });
			expect(entries).toContainEqual(history);
			expect(readFileSync(sourcePath, "utf8")).toBe(before);
		},
	);

	it("AC-106: launch model suffix, explicit effort and custom ID reach the first request", async () => {
		const provider = await f.startModel();
		const { open } = await launchFixture();
		const hosted = await open({
			mode: "create",
			launch: {
				cwd: f.dir,
				target: { type: "create" },
				provider: "local",
				model: "fixture-custom:high",
				thinking: "low",
			},
		});
		try {
			expect(hosted.session.thinkingLevel).toBe("low");
			await hosted.session.prompt("launch fixture");
			expect(provider.requestedModels).toEqual(["fixture-custom:high"]);
		} finally {
			await hosted.close("delete");
		}
	});

	it("AC-106: standalone launch effort reaches the first provider request", async () => {
		const provider = await f.startModel();
		const settingsPath = join(f.agent, "settings.json");
		const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
		writeFileSync(settingsPath, JSON.stringify({ ...settings, defaultModel: "other", defaultThinkingLevel: "low" }));
		const { open } = await launchFixture();
		const hosted = await open({
			mode: "create",
			launch: { cwd: f.dir, target: { type: "create" }, thinking: "high" },
		});
		try {
			await hosted.session.prompt("thinking witness");
			expect(provider.requestedEfforts).toEqual(["high"]);
		} finally {
			await hosted.close("delete");
		}
	});

	it("AC-106: validates resident options before changes and clamps its new effort", async () => {
		const provider = await f.startModel();
		const { descriptor, open } = await launchFixture();
		const hosted = await open({ mode: "create" });
		try {
			const target = { type: "open", path: descriptor.sessionPath, sessionId: hosted.session.sessionId } as const;
			const launch = { cwd: f.dir, target, name: "changed" } as const;
			const before = readFileSync(descriptor.sessionPath, "utf8");
			await expect(
				hosted.applyLaunchOptions({ ...launch, trust: { kind: "explicit", trusted: true } }),
			).rejects.toMatchObject({ code: "trust_mismatch" });
			await expect(
				hosted.applyLaunchOptions({ ...launch, provider: "not-a-provider", model: "unknown" }),
			).rejects.toThrow("Unknown provider");
			expect(readFileSync(descriptor.sessionPath, "utf8")).toBe(before);
			expect(
				await hosted.applyLaunchOptions({
					...launch,
					model: "echo:high",
					thinking: "max",
					trust: { kind: "choice", trusted: true },
				}),
			).toEqual({ trusted: false });
			expect(hosted.session.sessionName).toBe("changed");
			expect(hosted.session.model?.id).toBe("echo");
			expect(hosted.session.thinkingLevel).toBe("off");
			await hosted.applyLaunchOptions({ ...launch, model: "other:high" });
			expect(hosted.session.thinkingLevel).toBe("high");
			await hosted.session.prompt("resident fixture");
			expect(provider.requestedModels).toEqual(["other"]);
		} finally {
			await hosted.close("delete");
		}
	});
});

it("AC-36: a real launch keeps its notices on the painted window", async () => {
	await f.startModel();
	const meshReason = `Mesh fixture warning: ${"context of the mesh refusal ".repeat(10)}end of the mesh reason.`;
	const transport = vi.spyOn(cotal, "selectMessageTransport").mockReturnValue({ kind: "refused", reason: meshReason });
	try {
		await f.start();
	} finally {
		transport.mockRestore();
	}
	const client = await wire(f.path);
	const path = join(f.dir, "explicit.jsonl");
	try {
		client.send(
			"launch",
			{
				type: "launch",
				window: true,
				cwd: f.dir,
				target: { type: "create", path, sessionId: "picked" },
				name: "Launch name",
				provider: "local",
				model: "other:high",
				thinking: "low",
				trust: { kind: "explicit", trusted: false },
			},
			["launch"],
			workerLocationFrame(resolveLocations()),
		);
		const window = await nextWireWindow(client);
		expect(client.hello).toMatchObject({ capabilities: expect.arrayContaining(["launch"]) });
		expect(window.sessionId).toBe("picked");
		expect(window.activeSessionId).not.toBe("picked");
		const saved = SessionManager.inMemory(f.dir, undefined, parseSessionEntries(readFileSync(path, "utf8")));
		expect(saved.getSessionName()).toBe("Launch name");
		expect(saved.buildSessionContext()).toMatchObject({
			model: { provider: "local", modelId: "other" },
			thinkingLevel: "low",
		});
		await client.end();
		const resume = await wire(f.path);
		try {
			resume.send(
				"resume",
				{
					type: "launch",
					window: true,
					cwd: f.dir,
					target: { type: "open", path, sessionId: "picked" },
					trust: { kind: "choice", trusted: true },
					model: "local/fixture-custom:high",
				},
				["launch"],
				workerLocationFrame(resolveLocations()),
			);
			await nextWireWindow(
				resume,
				{ id: "resume", activeSessionId: window.activeSessionId, sessionId: "picked" },
				{
					columns: 400,
					rows: 24,
					kittyProtocolActive: false,
					trueColor: true,
				},
			);
			const paint = await wirePaint(resume, /\x1b\[\?2026l/);
			expect(paint).toContain("The running session stays untrusted.");
			expect(paint).toContain("Using custom model id");
			expect(paint).toContain(meshReason);
			await resume.end();
		} finally {
			resume.close();
		}
		const contradiction = await wire(f.path);
		try {
			const before = readFileSync(path, "utf8");
			contradiction.send(
				"contradict",
				{
					type: "launch",
					window: true,
					cwd: f.dir,
					target: { type: "open", path, sessionId: "picked" },
					trust: { kind: "explicit", trusted: true },
					model: "echo",
					name: "Unwanted",
				},
				["launch"],
				workerLocationFrame(resolveLocations()),
			);
			expect(await contradiction.read()).toMatchObject({ id: "contradict", success: false, code: "trust_mismatch" });
			expect(readFileSync(path, "utf8")).toBe(before);
		} finally {
			contradiction.close();
		}
	} finally {
		client.close();
	}
});

it.each([{ selector: "cfg" }, { selector: undefined }])(
	"#857: a new worker starts with the window's environment (project selector $selector)",
	async ({ selector }) => {
		// Dummy values only. The extension records these names when a worker first loads it.
		const names = [
			"ONLY_A",
			"ONLY_B",
			"AI_AGENT",
			"PI_CODING_AGENT",
			"PI_OFFLINE",
			"HTTP_PROXY",
			"RLM_MAX_DEPTH",
			"PI_AGENT_CODING_AGENT_DIR",
			"PI_AGENT_SETTINGS_FILE",
			"PI_AGENT_DAEMON_SOCKET",
			"PI_AGENT_PROJECT_DIR",
		];
		const witness = join(f.dir, "environment.jsonl");
		mkdirSync(join(f.agent, "extensions"));
		writeFileSync(
			join(f.agent, "extensions", "environment.ts"),
			`import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(witness)}, JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, process.env[name] ?? null]))) + "\\n");
export default function () {}
`,
		);
		const seen = () => JSON.parse(readFileSync(witness, "utf8").trim().split("\n").at(-1)!) as object;
		vi.stubEnv("PI_AGENT_PROJECT_DIR", selector);
		f.env.PI_AGENT_PROJECT_DIR = selector;
		f.env.ONLY_A = "a";
		// A dummy, so the restarted daemon cannot put a real proxy value in the witness file.
		f.env.HTTP_PROXY = "http://127.0.0.1:8";
		const first = await f.launchSupervisor();
		const client = await wire(f.path);
		const window = {
			HOME: f.dir,
			TMPDIR: f.dir,
			PATH: process.env.PATH!,
			ONLY_B: "b",
			AI_AGENT: "window-agent",
			PI_CODING_AGENT: "window-coding",
			PI_OFFLINE: "1",
			HTTP_PROXY: "http://127.0.0.1:9",
			RLM_MAX_DEPTH: "7",
			PI_AGENT_CODING_AGENT_DIR: join(f.dir, "window-agent"),
			PI_AGENT_SETTINGS_FILE: join(f.dir, "window-settings.json"),
			PI_AGENT_DAEMON_SOCKET: join(f.dir, "window.sock"),
			PI_AGENT_PROJECT_DIR: "window-project",
		};
		const fromWindow = {
			ONLY_A: null,
			ONLY_B: "b",
			AI_AGENT: "window-agent",
			PI_CODING_AGENT: "window-coding",
			PI_OFFLINE: "1",
			HTTP_PROXY: "http://127.0.0.1:9",
			RLM_MAX_DEPTH: null,
			PI_AGENT_CODING_AGENT_DIR: f.agent,
			PI_AGENT_SETTINGS_FILE: null,
			PI_AGENT_DAEMON_SOCKET: null,
			PI_AGENT_PROJECT_DIR: selector ?? null,
		};
		let activeSessionId: string;
		try {
			client.send(
				"launch",
				{ type: "launch", window: true, cwd: f.dir, target: { type: "create" }, name: "kept", environment: window },
				["launch"],
				workerLocationFrame(resolveLocations()),
			);
			({ activeSessionId } = await nextWireWindow(client));
			expect(seen()).toEqual(fromWindow);
			await client.end();
		} finally {
			client.close();
		}

		await request({ type: "restart", activeSessionId });
		expect(seen()).toEqual(fromWindow);

		await request({ type: "shutdown" });
		await first.closed;
		// Neither the daemon nor the worker saved a window value.
		for (const entry of readdirSync(f.dir, { recursive: true, withFileTypes: true })) {
			const file = join(entry.parentPath, entry.name);
			if (entry.isFile() && file !== witness)
				expect(readFileSync(file, "utf8"), file).not.toMatch(/window-agent|window-coding/);
		}
		await f.launchSupervisor();
		// Joins the recovery open.
		await request({ type: "wait_for_idle", activeSessionId });
		expect(seen()).toMatchObject({ ONLY_A: "a", ONLY_B: null, HTTP_PROXY: "http://127.0.0.1:8" });
	},
);

it.each([
	{ trusted: true, answer: false, outcome: "refuse" },
	{ trusted: false, answer: false, outcome: "silent" },
	{ trusted: false, answer: true, outcome: "notice" },
	{ trusted: true, answer: true, outcome: "silent" },
] as const)(
	"a running session with trust=$trusted and choice=$answer: $outcome",
	async ({ trusted, answer, outcome }) => {
		const model = await f.startModel();
		await f.start();
		const path = join(f.dir, "choice-target.jsonl");
		const file = join(f.dir, "private-input.txt");
		writeFileSync(file, "fixture file input");
		const target = { type: "open", path, sessionId: "target" } as const;
		const startTrustedRoot = async () => {
			const first = await wire(f.path);
			try {
				first.send(
					"initial",
					{
						type: "launch",
						window: true,
						cwd: f.dir,
						target: { type: "create", path, sessionId: "target" },
						trust: { kind: "explicit", trusted },
						name: "Original",
						model: "local/echo",
					},
					["launch"],
					workerLocationFrame(resolveLocations()),
				);
				const root = await nextWireWindow(first);
				await first.end();
				return root;
			} finally {
				first.close();
			}
		};
		const root = await startTrustedRoot();
		const before = readFileSync(path, "utf8");
		const trust = new ProjectTrustStore(f.agent);
		const refuses = outcome === "refuse";
		const client = await wire(f.path);
		try {
			client.send(
				"choice",
				{
					type: "launch",
					window: true,
					cwd: f.dir,
					target,
					trust: { kind: "choice", trusted: answer },
					...(refuses && {
						name: "Unwanted",
						model: "local/other",
						thinking: "high",
						input: { files: [file], messages: ["Denied prompt"] },
					}),
				},
				["launch"],
				workerLocationFrame(resolveLocations()),
			);
			if (refuses) {
				expect(await client.read()).toMatchObject({
					id: "choice",
					success: false,
					code: "trust_mismatch",
					error: expect.stringContaining(`daemon attach ${root.activeSessionId}`),
				});
				expect(readFileSync(path, "utf8")).toBe(before);
				expect(await request({ type: "list" })).toMatchObject({
					sessions: [{ activeSessionId: root.activeSessionId, name: "Original" }],
				});
				expect(trust.get(f.dir)).toBeNull();
				expect(model.calls).toEqual([]);
			} else {
				await nextWireWindow(client, { id: "choice", activeSessionId: root.activeSessionId, sessionId: "target" });
				const paint = await wirePaint(client, /\x1b\[\?2026l/);
				if (outcome === "notice") expect(paint).toContain("The running session stays untrusted.");
				else expect(paint).not.toContain("The running session stays");
				await client.end();
			}
		} finally {
			client.close();
		}
	},
);

it.each(["trust", "unknown model", "missing credentials", "mesh name"] as const)(
	"a headless launch refusal sends no window reservation (%s)",
	async (fault) => {
		await f.startModel();
		const modelPath = join(f.agent, "models.json");
		const models = JSON.parse(readFileSync(modelPath, "utf8"));
		models.providers.unconfigured = { ...models.providers.local, apiKey: undefined };
		writeFileSync(modelPath, JSON.stringify(models));
		const meshRoot = join(f.dir, "mesh");
		const transport =
			fault === "mesh name"
				? vi.spyOn(cotal, "selectMessageTransport").mockReturnValue({
						kind: "cotal",
						meshRoot,
						config: { space: "fixture", server: "nats://127.0.0.1:1" },
						followUp: false,
					})
				: undefined;
		const register =
			fault === "mesh name" ? vi.spyOn(CotalMesh.prototype, "register").mockResolvedValue() : undefined;
		try {
			await f.start();
			const root = (await request({ type: "create", cwd: f.dir, model: "local/echo" })) as Root;
			const before = readFileSync(root.sessionPath, "utf8");
			const sessionId = SessionManager.open(root.sessionPath).getSessionId();
			if (fault === "mesh name") {
				const sessionFile = join(f.dir, "other.jsonl");
				writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "other", cwd: f.dir })}\n`);
				const id = `U${"A".repeat(55)}`;
				mkdirSync(join(meshRoot, "directory"), { recursive: true });
				mkdirSync(join(meshRoot, "enrollments"), { recursive: true });
				writeFileSync(
					join(meshRoot, "directory", "other.json"),
					JSON.stringify({
						sessionId: "other",
						name: "Taken",
						principal: `local.${id}`,
						homeSocket: f.path,
					}),
				);
				writeFileSync(
					join(meshRoot, "enrollments", "other.json"),
					JSON.stringify({
						sessionId: "other",
						sessionFile,
						identity: { id, seed: "fixture only" },
						lifecycleUid: "fixture",
						allowSubscribe: [],
					}),
					{ mode: 0o600 },
				);
			}
			const options = {
				trust: { trust: { kind: "explicit", trusted: true } },
				"unknown model": { model: "does-not-exist", provider: "not-a-provider" },
				"missing credentials": { model: "unconfigured/echo" },
				"mesh name": { name: "Taken" },
			}[fault];
			const reason = {
				trust: /Project trust differs/,
				"unknown model": /Unknown provider/,
				"missing credentials": /No API key for unconfigured\/echo/,
				"mesh name": /already used by other/,
			}[fault];
			const client = await wire(f.path);
			try {
				client.send(
					"refuse",
					{
						type: "launch",
						window: true,
						cwd: f.dir,
						target: { type: "open", path: root.sessionPath, sessionId },
						...options,
					},
					["launch"],
					workerLocationFrame(resolveLocations()),
				);
				expect(await client.read()).toMatchObject({
					id: "refuse",
					success: false,
					error: expect.stringMatching(reason),
				});
				expect(readFileSync(root.sessionPath, "utf8")).toBe(before);
			} finally {
				client.close();
			}
		} finally {
			register?.mockRestore();
			transport?.mockRestore();
		}
	},
);

it.each(["invalid model", "foreign lease"])("AC-53: launch refuses before writing (%s)", async (fault) => {
	await f.start();
	const client = await wire(f.path);
	const path = join(f.dir, "refused.jsonl");
	const held = fault === "foreign lease" ? acquireSessionLease(path) : undefined;
	try {
		client.send(
			"launch",
			{
				type: "launch",
				window: true,
				cwd: f.dir,
				target: { type: "create", path, sessionId: "refused" },
				...(held ? {} : { provider: "missing-fixture-provider", model: "unknown" }),
			},
			["launch"],
			workerLocationFrame(resolveLocations()),
		);
		expect(await client.read()).toMatchObject({ type: "terminal_reserved" });
		expect(await client.read()).toMatchObject({
			id: "launch",
			success: false,
			code: held ? "session_already_active" : "unknown_model",
		});
		expect(existsSync(path)).toBe(false);
		expect(existsSync(join(f.agent, "daemon", "roster.json"))).toBe(false);
		expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
	} finally {
		held?.release();
		client.close();
	}
});

describe("hosted roots", () => {
	let model: Awaited<ReturnType<typeof localModel>>;
	beforeEach(async () => {
		model = await f.startModel();
		await f.start();
	});

	it("renders a typed daemon failure and exits nonzero", async () => {
		await expect(f.cli("kill", "not-created")).rejects.toMatchObject({
			code: 1,
			stderr: "command_not_dispatched: Session is not available\n",
		});
	});

	it("reserves the stored name when the CLI reopens a stopped transcript", async () => {
		const original = await f.create({ name: "before" });
		await request({ type: "kill", activeSessionId: original.activeSessionId });
		SessionManager.open(original.sessionPath).appendSessionInfo("alpha");
		const reopened: Root = await f.cli("create", "--session", original.sessionPath);
		const unnamed = await f.create();
		await request({ type: "kill", activeSessionId: unnamed.activeSessionId });
		const other = await f.create({ sessionPath: unnamed.sessionPath });
		expect(await request({ type: "list" })).toMatchObject({
			sessions: [
				{ activeSessionId: reopened.activeSessionId, name: "alpha" },
				{ activeSessionId: other.activeSessionId },
			],
		});
		expect(other).not.toHaveProperty("name");
		await expect(f.create({ name: "ALPHA" })).rejects.toMatchObject({ code: "session_name_in_use" });
	});

	it.each(["alpha", undefined])("uses explicit --name on a transcript stored as %s", async (stored) => {
		const original = await f.create({ name: stored });
		await f.cli("kill", original.activeSessionId);
		const holder = await f.create({ name: "alpha" });
		const imported: Root = await f.cli("create", "--session", original.sessionPath, "--name", "beta");
		const names = [
			{ activeSessionId: holder.activeSessionId, name: "alpha" },
			{ activeSessionId: imported.activeSessionId, name: "beta" },
		];
		expect(await f.cli("list")).toMatchObject({ sessions: names });
		expect(JSON.parse(readFileSync(join(f.agent, "daemon", "roster.json"), "utf8"))).toMatchObject(names);
		expect(SessionManager.open(original.sessionPath).getSessionName()).toBe("beta");
	});

	it("releases the transcript lease when an opened create cannot be saved", async () => {
		const roster = join(f.agent, "daemon", "roster.json");
		const { activeSessionId: original, sessionPath } = await f.create();
		await request({ type: "kill", activeSessionId: original });
		// A folder in the roster's place fails the save that publishes the opened root.
		rmSync(roster);
		mkdirSync(roster);
		await expect(f.create({ sessionPath })).rejects.toMatchObject({ code: "EISDIR" });
		expect(existsSync(`${sessionPath}.lock`)).toBe(false);
		rmSync(roster, { recursive: true });
		const { activeSessionId } = await f.create({ sessionPath });
		expect(JSON.parse(readFileSync(roster, "utf8"))).toMatchObject([{ activeSessionId }]);
	});

	it("rejects an unknown create model without a transcript", async () => {
		await expect(f.create({ model: "missing-provider-4a80993e/no-such-model-4a80993e" })).rejects.toMatchObject({
			code: "unknown_model",
		});
		expect(globSync("sessions/**/*.jsonl", { cwd: f.agent })).toEqual([]);
	});

	describe("CLI create", () => {
		let root: Root;
		beforeEach(async () => {
			root = await f.cli("create", "--name", "lead", "--model", "local/echo", "one");
		});
		it("creates a hosted root and answers the initial CLI prompt", async () => {
			expect(root).toMatchObject({ name: "lead", model: "local/echo", state: "running" });
			expect(await wait(root.activeSessionId)).toEqual({ text: "answer: one" });
			expect(JSON.parse(readFileSync(root.sessionPath, "utf8").split("\n")[0])).toMatchObject({
				id: root.activeSessionId,
				rlmDepth: 0,
			});
		});
	});

	describe("a running root", () => {
		let root: Root;
		beforeEach(async () => {
			root = await f.create({ name: "lead", model: "local/echo", message: "one" });
		});

		it("answers both the first and a later prompt", async () => {
			const id = root.activeSessionId;
			expect(await wait(id)).toEqual({ text: "answer: one" });
			await f.cli("prompt", id, "--", "two");
			expect(await wait(id)).toEqual({ text: "answer: two" });
			expect(model.calls).toEqual(["one", "two"]);
		});

		it("returns the answer from CLI wait", async () => {
			expect(await f.cli("wait", root.activeSessionId)).toEqual({ text: "answer: one" });
		});

		it.each(["list", "status"])("lists the running session with CLI %s", async (verb) => {
			expect(await f.cli(verb)).toEqual({
				pid: process.pid,
				name: "default",
				socket: f.path,
				...(verb === "status" ? { agentMessageTransport: "native" } : {}),
				sessions: [
					expect.objectContaining({ activeSessionId: root.activeSessionId, name: "lead", state: "running" }),
				],
			});
		});
	});

	describe("a worker with an open handle", () => {
		let root: Root;
		let mark: string;
		beforeEach(async () => {
			mark = join(f.dir, "shutdown");
			const ext = join(f.agent, "extensions");
			mkdirSync(ext);
			writeFileSync(
				join(ext, "observe.ts"),
				`import {writeFileSync} from 'node:fs';import {createServer} from 'node:net';export default pi=>{pi.on('session_start',()=>{createServer().listen(0,'127.0.0.1');});pi.on('session_shutdown',e=>writeFileSync(${JSON.stringify(mark)},e.reason));}`,
			);
			root = await f.create();
		});
		it("shuts down an extension with an open handle and reaps its worker on CLI kill", async () => {
			expect(existsSync(`${root.sessionPath}.lock`)).toBe(true);
			expect(await f.cli("kill", root.activeSessionId)).toEqual({ closed: true });
			expect(existsSync(`${root.sessionPath}.lock`)).toBe(false);
			expect(readFileSync(mark, "utf8")).toBe("quit");
			expect(isProcessAlive(root.workerPid)).toBe(false);
		});
	});
	describe("restarting a root with a chosen model", () => {
		let root: Root;
		beforeEach(async () => {
			root = await f.create({ model: "local/other" });
		});
		it("restores the create model before the first message", async () => {
			await request({ type: "restart", activeSessionId: root.activeSessionId });
			expect(SessionManager.open(root.sessionPath).buildSessionContext()).toMatchObject({
				model: { provider: "local", modelId: "other" },
				messages: [],
			});
		});
	});
	describe("restarting a root after an extension changes its model and thinking", () => {
		let root: Root;
		beforeEach(async () => {
			const ext = join(f.agent, "extensions");
			mkdirSync(ext);
			const file = join(ext, "select.ts");
			writeFileSync(
				file,
				`export default pi => {pi.on('session_start',async(_,ctx)=>{await pi.setModel(ctx.modelRegistry.find('local','other')); pi.setThinkingLevel('high');});}`,
			);
			root = await f.create({ model: "local/echo" });
			rmSync(file);
		});
		it("restores the changed model and thinking before the first message", async () => {
			await request({ type: "restart", activeSessionId: root.activeSessionId });
			expect(SessionManager.open(root.sessionPath).buildSessionContext()).toMatchObject({
				model: { provider: "local", modelId: "other" },
				thinkingLevel: "high",
				messages: [],
			});
		});
	});
	describe("reopening a root after an offline transcript edit", () => {
		let root: Root;
		beforeEach(async () => {
			root = await f.create({ model: "local/echo", name: "original", message: "one" });
		});
		it("restores the offline transcript name and model on reopen without adding model entries", async () => {
			await request({ type: "wait_for_idle", activeSessionId: root.activeSessionId });
			await request({ type: "kill", activeSessionId: root.activeSessionId });
			const manager = SessionManager.open(root.sessionPath);
			manager.appendModelChange("local", "other");
			manager.appendSessionInfo("changed");
			const count = manager.getEntries().filter((e) => e.type === "model_change").length;
			// Restore the original hosted descriptor as at supervisor startup after an offline edit.
			await request({ type: "shutdown" });
			writeFileSync(join(f.agent, "daemon", "roster.json"), JSON.stringify([root]));
			await f.start();
			await request({ type: "wait_for_idle", activeSessionId: root.activeSessionId });
			const restored = SessionManager.open(root.sessionPath);
			expect(restored.buildSessionContext().model).toEqual({ provider: "local", modelId: "other" });
			expect(restored.getSessionName()).toBe("changed");
			expect(restored.getEntries().filter((e) => e.type === "model_change")).toHaveLength(count);
			const renamed = { activeSessionId: root.activeSessionId, name: "changed" };
			expect(await f.cli("list")).toMatchObject({ sessions: [renamed] });
			expect(JSON.parse(readFileSync(join(f.agent, "daemon", "roster.json"), "utf8"))).toMatchObject([renamed]);
		});

		it("clears the roster name when a transcript name was cleared offline", async () => {
			await wait(root.activeSessionId);
			await request({ type: "shutdown" });
			SessionManager.open(root.sessionPath).appendSessionInfo("");
			await f.start();
			await wait(root.activeSessionId);
			const { sessions } = await f.cli("list");
			expect(sessions).toMatchObject([{ activeSessionId: root.activeSessionId, state: "running" }]);
			expect(sessions[0]).not.toHaveProperty("name");
			const roster = JSON.parse(readFileSync(join(f.agent, "daemon", "roster.json"), "utf8"));
			expect(roster[0]).not.toHaveProperty("name");
			await expect(f.create({ name: "original" })).resolves.toMatchObject({ name: "original" });
		});
	});

	it("lists both reopened name conflicts until one root renames away", async () => {
		const extensions = join(f.agent, "extensions");
		mkdirSync(extensions);
		writeFileSync(
			join(extensions, "rename.js"),
			`export default (pi) => pi.on("before_agent_start", ({ prompt }) => pi.setSessionName(prompt));`,
		);
		const a = await f.create({ name: "alpha" });
		const b = await f.create({ name: "bravo" });
		for (const [{ activeSessionId, sessionPath }, name] of [
			[a, "shared"],
			[b, "SHARED"],
		] as const) {
			await request({ type: "prompt", activeSessionId, message: name });
			await wait(activeSessionId);
			expect(SessionManager.open(sessionPath).getSessionName()).toBe(name);
		}
		const conflict = (holder: Root) =>
			expect.stringContaining(`already used by top-level session ${holder.activeSessionId}`);
		const duplicates = {
			sessions: [
				{ activeSessionId: a.activeSessionId, name: "shared", state: "running", error: conflict(b) },
				{ activeSessionId: b.activeSessionId, name: "SHARED", state: "running", error: conflict(a) },
			],
		};
		expect(await request({ type: "list" })).toMatchObject(duplicates);
		await request({ type: "shutdown" });
		await f.start();
		await Promise.all([wait(a.activeSessionId), wait(b.activeSessionId)]);
		expect(await request({ type: "list" })).toMatchObject(duplicates);
		await expect(request({ type: "restart", activeSessionId: a.activeSessionId })).resolves.toMatchObject({
			state: "running",
			error: conflict(b),
		});
		await request({ type: "prompt", activeSessionId: b.activeSessionId, message: "unique" });
		await wait(b.activeSessionId);
		const listed = (await request({ type: "list" })) as { sessions: Root[] };
		expect(listed.sessions.map(({ activeSessionId, name }) => [activeSessionId, name])).toEqual([
			[a.activeSessionId, "shared"],
			[b.activeSessionId, "unique"],
		]);
		for (const row of listed.sessions) expect(row).not.toHaveProperty("error");

		await request({ type: "prompt", activeSessionId: b.activeSessionId, message: "SHARED" });
		await wait(b.activeSessionId);
		expect(await request({ type: "list" })).toMatchObject(duplicates);
		await request({ type: "kill", activeSessionId: a.activeSessionId });
		const surviving = (await request({ type: "list" })) as { sessions: Root[] };
		expect(surviving.sessions).toMatchObject([{ activeSessionId: b.activeSessionId, name: "SHARED" }]);
		expect(surviving.sessions[0]).not.toHaveProperty("error");
	});

	describe("two roots", () => {
		let a: Root, b: Root;
		beforeEach(async () => {
			a = await f.create();
			b = await f.create();
		});

		it("isolates worker failure and reopens on request without resending uncertain work", async () => {
			expect(a.workerPid).not.toBe(b.workerPid);
			expect(await request({ type: "abort", activeSessionId: a.activeSessionId })).toEqual({ aborted: true });
			await request({ type: "prompt", activeSessionId: a.activeSessionId, message: "hold" });
			await model.held;
			const c = await wire(f.path);
			try {
				c.send(
					"waiting",
					{ type: "wait_for_idle", activeSessionId: a.activeSessionId },
					["matching_locations"],
					workerLocationFrame(resolveLocations()),
				);
				c.send("barrier", { type: "list" });
				expect(await c.read()).toMatchObject({ id: "barrier", success: true });
				process.kill(a.workerPid, "SIGKILL");
				expect(await c.read()).toMatchObject({ id: "waiting", code: "command_result_uncertain" });
			} finally {
				c.close();
			}
			expect(await request({ type: "list" })).toMatchObject({
				sessions: [
					{ activeSessionId: a.activeSessionId, state: "stopped" },
					{ activeSessionId: b.activeSessionId, workerPid: b.workerPid, state: "running" },
				],
			});
			for (const [root, message] of [
				[b, "survivor"],
				[a, "reopen"],
			] as const) {
				await request({ type: "prompt", activeSessionId: root.activeSessionId, message });
				expect(await wait(root.activeSessionId)).toEqual({ text: `answer: ${message}` });
			}
			expect(model.calls).toEqual(["hold", "survivor", "reopen"]);
		});
	});
});

describe("supervisor process", () => {
	let original: Awaited<ReturnType<typeof f.launchSupervisor>>;
	beforeEach(async () => {
		original = await f.launchSupervisor();
	});

	it("propagates a startup refusal from supervisor IPC to the CLI", async () => {
		await expect(f.run("daemon", "start")).rejects.toMatchObject({
			code: 1,
			stderr: "ELOCKED: Error: Supervisor already running\n",
		});
		expect(await request({ type: "list" })).toEqual({
			pid: original.child.pid,
			name: "default",
			socket: f.path,
			sessions: [],
		});
	});

	it("starts a new supervisor immediately after stop", async () => {
		expect(await request({ type: "shutdown" })).toEqual({ stopped: true });
		expect(existsSync(f.path)).toBe(false);
		expect(existsSync(`${f.path}.lock`)).toBe(false);
		const { child: replacement } = await f.launchSupervisor();
		const { pid } = replacement;
		expect(pid).not.toBe(original.child.pid);
		expect(await request({ type: "list" })).toEqual({ pid, name: "default", socket: f.path, sessions: [] });
	});

	describe("listener scope", () => {
		let unix: SpawnSyncReturns<string>;
		const forSupervisor = () => ["-nP", "-a", "-p", String(original.child.pid)];
		beforeEach(() => {
			unix = spawnSync("lsof", [...forSupervisor(), "-U", "-Fn"], { encoding: "utf8" });
		});

		it("listens on a private local socket without a TCP listener", () => {
			expect(statSync(f.path).mode & 0o777).toBe(0o600);
			if (unix.error) throw unix.error;
			expect(unix.status, unix.stderr).toBe(0);
			expect(unix.stdout).toContain(join(f.agent, "daemon", `.${original.child.pid}`));

			const tcp = spawnSync("lsof", [...forSupervisor(), "-w", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" });
			if (tcp.error) throw tcp.error;
			expect(tcp.stdout).toBe("");
			expect(tcp.stderr).toBe("");
			expect(tcp.status).toBe(1); // lsof found no matching files.
		});
	});

	it("reclaims a stale socket and its lease from a killed supervisor", async () => {
		original.child.kill("SIGKILL");
		expect(await original.exited).toEqual([null, "SIGKILL"]);
		expect(statSync(f.path).isSocket()).toBe(true);
		expect(existsSync(`${f.path}.lock`)).toBe(true);
		const { child: replacement } = await f.launchSupervisor();
		const { pid } = replacement;
		expect(pid).not.toBe(original.child.pid);
		expect(await request({ type: "list" })).toEqual({ pid, name: "default", socket: f.path, sessions: [] });
	});

	describe("a root still owned by a worker after supervisor SIGKILL", () => {
		let hosted: Root;
		let opened: unknown;
		let replacementPid: number | undefined;
		beforeEach(async () => {
			await f.startModel();
			const settings = join(f.agent, "settings.json");
			const config = JSON.parse(readFileSync(settings, "utf8"));
			delete config.agentMessageTransport;
			writeFileSync(settings, JSON.stringify(config));
			hosted = await f.create({ name: "leased" });
			const worker = join(f.dir, "contended-worker.mjs");
			writeFileSync(
				worker,
				`import { serveWorker } from ${JSON.stringify(new URL("../../dist/daemon/worker.js", import.meta.url).href)};
const wait = Atomics.wait;
Atomics.wait = (...args) => {
  // Release the old process only after the replacement has observed lease contention.
  Atomics.wait = wait;
  process.send({ leaseContended: true });
  process.kill(${hosted.workerPid}, "SIGCONT");
  return wait(...args);
};
await serveWorker(process);
process.exit(0);`,
			);
			const script = join(f.dir, "contended-supervisor.mjs");
			writeFileSync(
				script,
				`import { fork } from "node:child_process";
import { supervise } from ${JSON.stringify(new URL("../../dist/daemon/supervisor.js", import.meta.url).href)};
await supervise(() => {
  const worker = fork(${JSON.stringify(worker)}, [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  let leaseContended = false;
  function onMessage(reply) {
    if (reply.leaseContended) {
      leaseContended = true;
      return;
    }
    if (reply.type !== undefined) return;
    process.send({ openReply: reply, leaseContended });
    worker.off("message", onMessage);
  }
  worker.on("message", onMessage);
  return worker;
});
process.disconnect();`,
			);
			process.kill(hosted.workerPid, "SIGSTOP");
			try {
				original.child.kill("SIGKILL");
				expect(await original.exited).toEqual([null, "SIGKILL"]);
				const replacement = await f.launchSupervisor(script);
				replacementPid = replacement.child.pid;
				[opened] = await once(replacement.child, "message");
			} finally {
				if (isProcessAlive(hosted.workerPid)) process.kill(hosted.workerPid, "SIGCONT");
				await original.closed;
			}
		});

		it("automatically reopens the hosted root when the old worker releases its writer lease", async () => {
			expect(opened).toMatchObject({
				openReply: { success: true, data: { opened: true } },
				leaseContended: true,
			});
			const roster = await request({ type: "list" });
			expect(roster).toMatchObject({
				pid: replacementPid,
				sessions: [{ activeSessionId: hosted.activeSessionId, name: "leased", state: "running" }],
			});
			const owner = JSON.parse(readFileSync(join(`${hosted.sessionPath}.lock`, "owner.json"), "utf8"));
			expect(owner.pid).not.toBe(hosted.workerPid);
		});
	});

	describe("with live leases", () => {
		let roots: Root[];
		beforeEach(async () => {
			await f.startModel();
			roots = await Promise.all([f.create(), f.create()]);
		});
		it("releases live leases and exits on CLI stop", async () => {
			for (const root of roots) expect(existsSync(`${root.sessionPath}.lock`)).toBe(true);
			expect(await f.cli("stop")).toEqual({ stopped: true });
			expect(await original.exited).toEqual([0, null]);
			expect(existsSync(f.path)).toBe(false);
			expect(existsSync(`${f.path}.lock`)).toBe(false);
			for (const root of roots) {
				expect(existsSync(`${root.sessionPath}.lock`)).toBe(false);
				expect(isProcessAlive(root.workerPid)).toBe(false);
			}
		});
	});
});

describe.each(["before", "after"])("--agent-dir %s the daemon command", (order) => {
	it(`uses --agent-dir ${order} the daemon command without moving its socket`, async () => {
		const dir = join(f.dir, "alternate");
		mkdirSync(dir);
		writeFileSync(join(dir, "settings.json"), '{"agentMessageTransport":"native"}');
		const args =
			order === "before" ? ["--agent-dir", dir, "daemon", "start"] : ["daemon", "start", "--agent-dir", dir];
		const { pid } = JSON.parse(await f.run(...args));
		expect(statSync(f.path).isSocket()).toBe(true);
		expect(existsSync(join(dir, "daemon"))).toBe(false);
		expect(await request({ type: "list", status: true })).toEqual({
			pid,
			name: "default",
			socket: f.path,
			sessions: [],
			agentMessageTransport: "native",
		});
	});
});

it("reports stopped from CLI status without a daemon", async () => {
	expect(await f.cli("status")).toEqual({ stopped: true });
});

it("keeps non-daemon CLI writes unleased and their header unchanged", async () => {
	const model = await f.startModel();
	const path = join(f.dir, "plain.jsonl");
	const pending = f.run("--print", "--offline", "--session", path, "--model", "local/echo", "plain");
	try {
		await Promise.race([model.held, pending]);
		expect(existsSync(`${path}.lock`)).toBe(false);
	} finally {
		model.releasePlain();
		await pending;
	}
	expect(model.calls).toEqual(["plain"]);
	expect(JSON.parse(readFileSync(path, "utf8").split("\n")[0])).not.toHaveProperty("rlmDepth");
	expect(existsSync(`${path}.lock`)).toBe(false);
});

it("discovers global extensions but not project extensions for hosted sessions", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-settings-")));
	const agent = join(dir, "agent");
	const cwd = join(dir, "cwd");
	const project = join(cwd, CONFIG_DIR_NAME, "extensions");
	const global = join(agent, "extensions");
	mkdirSync(project, { recursive: true });
	mkdirSync(global, { recursive: true });
	const file = "discovery-marker.ts";
	for (const base of [project, global]) writeFileSync(join(base, file), "");
	const seen: string[] = [];
	const resolve = DefaultPackageManager.prototype.resolve;
	const spy = vi.spyOn(DefaultPackageManager.prototype, "resolve").mockImplementation(async function (
		this: DefaultPackageManager,
		...args
	) {
		const paths = await resolve.apply(this, args);
		// Record the real loader's choices, then remove the inert markers before module loading.
		for (const item of paths.extensions) if (item.enabled) seen.push(item.path);
		return { ...paths, extensions: paths.extensions.filter((item) => !item.path.endsWith(file)) };
	});
	try {
		await loadWorkerResources(cwd, agent);
		expect(seen).toContain(join(global, file));
		expect(seen).not.toContain(join(project, file));
	} finally {
		spy.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
});
