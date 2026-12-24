import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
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
import { createServer } from "node:http";
import { type AddressInfo, createConnection, createServer as createSocketServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ENV_AGENT_DIR, resolveLocations, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { expect, it, type TestContext, vi } from "vitest";
import {
	type AttachEventFrame,
	attachEventFrame,
	attachmentSnapshot,
	type Command,
	type Descriptor,
	greeting,
	reply,
	request,
	workerLocationFrame,
} from "../../src/daemon/protocol.ts";
import * as storage from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { cliEntry, runCli, writeLocalModel } from "./fixtures.ts";
import { wire } from "./wire.ts";

type Cleanup = () => void | Promise<void>;

async function fixture(
	{ onTestFinished }: TestContext,
	options: {
		cancelSwitch?: true;
		holdSwitch?: true;
		finishCompaction?: true;
		sourceName?: string;
		hostedModels?: true;
	} = {},
) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "at-")));
	const cleanups: Cleanup[] = [];
	const releaseSwitch = Promise.withResolvers<void>();
	const releaseBeforeStart = Promise.withResolvers<void>();
	const releaseCompactionReport = Promise.withResolvers<void>();
	onTestFinished(async () => {
		releaseSwitch.resolve();
		releaseBeforeStart.resolve();
		releaseCompactionReport.resolve();
		try {
			for (const cleanup of cleanups.reverse()) await cleanup();
		} finally {
			vi.unstubAllEnvs();
			rmSync(dir, { recursive: true, force: true });
		}
	});
	const agent = join(dir, "agent");
	const path = join(dir, "daemon", "test.sock");
	const trace = join(dir, "extension.log");
	const env = {
		HOME: dir,
		TMPDIR: dir,
		[ENV_AGENT_DIR]: agent,
		PI_AGENT_HOME: dir,
		PI_AGENT_DAEMON_SOCKET: path,
		PI_AGENT_KERNEL_VENV: join(dir, "kernel"),
	};
	for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
	const releaseStream = Promise.withResolvers<void>();
	const toolStarted = Promise.withResolvers<void>();
	const compactionStarted = Promise.withResolvers<void>();
	const compactionCommitted = Promise.withResolvers<void>();
	const switchEntered = Promise.withResolvers<void>();
	const calls: string[] = [];
	const routed: Array<{ route: string; model: string; effort?: string | number }> = [];
	const workerErrors = new Map<number, string>();
	const provider = createServer(async (incoming, response) => {
		if (incoming.url === "/before-start") {
			await releaseBeforeStart.promise;
			response.end();
			return;
		}
		if (incoming.url === "/switch-entered") {
			switchEntered.resolve();
			await releaseSwitch.promise;
			response.end();
			return;
		}
		if (incoming.url === "/compaction-committed") {
			compactionCommitted.resolve();
			await releaseCompactionReport.promise;
			response.end();
			return;
		}
		if (incoming.url === "/compaction-started") {
			compactionStarted.resolve();
			return;
		}
		if (incoming.url === "/tool-started") {
			toolStarted.resolve();
			return;
		}
		let body = "";
		for await (const chunk of incoming) body += chunk;
		const payload = JSON.parse(body);
		if (incoming.url?.startsWith("/meridian/")) {
			routed.push({
				route: "meridian",
				model: payload.model,
				effort: payload.output_config?.effort ?? payload.thinking?.budget_tokens,
			});
			const events = [
				{
					type: "message_start",
					message: { id: "fixture-meridian", usage: { input_tokens: 1, output_tokens: 0 } },
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "meridian answer" } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			];
			response.setHeader("content-type", "text/event-stream");
			response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
			return;
		}
		if (incoming.url?.startsWith("/codex-lb/")) {
			routed.push({ route: "codex-lb", model: payload.model, effort: payload.reasoning?.effort });
			const id = `fixture-codex-${routed.length}`;
			const item = {
				type: "message",
				id: `msg_${id}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "codex-lb answer", annotations: [] }],
			};
			const events = [
				{ type: "response.created", response: { id } },
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.completed", response: { id, status: "completed" } },
			];
			response.setHeader("content-type", "text/event-stream");
			response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
			return;
		}
		const content = payload.messages.at(-1).content;
		const text: string = typeof content === "string" ? content : content[0].text;
		calls.push(text);
		const chunk = (delta: object, finish_reason: string | null) =>
			`data: ${JSON.stringify({
				id: "local",
				object: "chat.completion.chunk",
				model: "echo",
				choices: [{ index: 0, delta, finish_reason }],
			})}\n\n`;
		response.setHeader("content-type", "text/event-stream");
		if (text === "split" || text === "split-unicode") {
			response.write(chunk({ content: text === "split" ? "stream-first" : "initial\u2028unicode-delta" }, null));
			await releaseStream.promise;
			response.end(`${chunk({ content: " stream-last" }, "stop")}data: [DONE]\n\n`);
		} else if (text === "ask-dialog") {
			const call = {
				index: 0,
				id: "questionnaire",
				type: "function",
				function: { name: "questionnaire", arguments: "{}" },
			};
			response.end(`${chunk({ tool_calls: [call] }, "tool_calls")}data: [DONE]\n\n`);
		} else if (text === "ask-stop-dialog") {
			const call = {
				index: 0,
				id: "stop",
				type: "function",
				function: { name: "fixture_stop_dialog", arguments: "{}" },
			};
			response.end(`${chunk({ tool_calls: [call] }, "tool_calls")}data: [DONE]\n\n`);
		} else if (text === "wait-tool") {
			const call = { index: 0, id: "wait", type: "function", function: { name: "fixture_wait", arguments: "{}" } };
			response.end(`${chunk({ tool_calls: [call] }, "tool_calls")}data: [DONE]\n\n`);
		} else if (text === "burst") {
			response.end(
				`${chunk({ content: "one" }, null)}${chunk({ content: " two" }, null)}${chunk({ content: " three" }, "stop")}data: [DONE]\n\n`,
			);
		} else {
			const content = text === "unicode-answer" ? "answer\u2029separator" : `answer-${text}`;
			response.end(`${chunk({ content }, "stop")}data: [DONE]\n\n`);
		}
	});
	provider.listen(0, "127.0.0.1");
	await once(provider, "listening");
	cleanups.push(async () => {
		releaseStream.resolve();
		provider.closeAllConnections();
		await new Promise<void>((resolve) => provider.close(() => resolve()));
	});
	mkdirSync(join(agent, "extensions"), { recursive: true });
	const origin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
	writeLocalModel(agent, `${origin}/v1`, [{ id: "echo" }], {
		agentMessageTransport: "native",
	});
	const meridianPath = join(agent, "extensions", "meridian-fixture.ts");
	const meridianModel = {
		id: "claude-opus-5-5",
		name: "Fixture Opus",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high" },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 128_000,
	};
	function configureMeridian(state: "ready" | "no auth" | "removed") {
		if (state === "removed") {
			rmSync(meridianPath);
			return;
		}
		const config = {
			api: "anthropic-messages",
			baseUrl: `${origin}/meridian`,
			apiKey: state === "ready" ? "fixture-key" : "$FIXTURE_MERIDIAN_UNSET_KEY",
			models: [meridianModel],
		};
		writeFileSync(meridianPath, `export default pi => pi.registerProvider("meridian", ${JSON.stringify(config)});`);
	}
	if (options.hostedModels) {
		configureMeridian("ready");
		const modelsPath = join(agent, "models.json");
		const config = JSON.parse(readFileSync(modelsPath, "utf8"));
		config.providers["codex-lb"] = {
			baseUrl: `${origin}/codex-lb/v1`,
			api: "openai-responses",
			apiKey: "fixture-key",
			models: [{ id: "gpt-6.2-sol", reasoning: true }],
		};
		writeFileSync(modelsPath, JSON.stringify(config));
	}
	const settingsPath = join(agent, "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			...JSON.parse(readFileSync(settingsPath, "utf8")),
			compaction: { enabled: false, keepRecentTokens: 1 },
		}),
	);
	writeFileSync(
		join(agent, "extensions", "trace.ts"),
		`
import { appendFileSync } from "node:fs";
const write = (event) => appendFileSync(${JSON.stringify(trace)}, JSON.stringify({pid:process.pid,event}) + "\\n");
export default (pi) => {
    pi.on("session_start", () => { write("started"); });
    pi.on("input", async ({text}, ctx) => {
        write(text);
        if (text !== "hold input hook") return;
        ctx.ui.notify("Waiting in input hook");
        await fetch(${JSON.stringify(`${origin}/before-start`)});
        ctx.ui.notify("Released input hook");
    });
    pi.on("before_agent_start", async (event, ctx) => {
        if (event.prompt !== "hold before start") return;
        ctx.ui.notify("Waiting in before_agent_start");
        await fetch(${JSON.stringify(`${origin}/before-start`)});
    });
    pi.registerCommand("fixture-selection", { handler: async (args, ctx) => {
        const [selector, effort] = args.split(" ");
        const [provider, id] = selector.split("/");
        const model = ctx.modelRegistry.find(provider, id);
        if (!model || !await pi.setModel(model)) throw new Error("Unknown fixture model: " + selector);
        pi.setThinkingLevel(effort);
    } });
    pi.registerCommand("fixture-set-name", { handler: async (name) => { pi.setSessionName(name); } });
    pi.registerCommand("host-notice", { handler: async () => {
        pi.sendMessage({customType:"attach-fixture",content:"host-only notice",display:true}, { triggerTurn: false });
    } });
    pi.on("session_before_switch", async () => {
        if (${options.cancelSwitch === true}) return { cancel: true };
        if (${options.holdSwitch === true}) await fetch(${JSON.stringify(`${origin}/switch-entered`)});
    });
    let cachedUI;
    pi.registerCommand("fixture-cache-ui", { handler: async (_args, ctx) => { cachedUI = ctx.ui; } });
    pi.registerCommand("fixture-use-cached-ui", { handler: async () => {
        const answer = await cachedUI.select("Cached UI question", ["From window two"]);
        write("cached UI answer: " + answer);
    } });
    pi.registerCommand("fixture-window-state", { handler: async (_args, ctx) => {
        const response = await ctx.ui.confirm("Detached fixture", "Must not be shown");
        write("detached context: " + ctx.hasUI + "; confirm: " + response);
    } });
    pi.registerCommand("fixture-timeout", { handler: async (args, ctx) => {
        const answer = await ctx.ui.select("Timeout fixture", ["Answer"], { timeout: args === "string-500" ? "500" : Number(args) });
        pi.sendMessage({ customType: "fixture", content: "Timeout fixture result: " + answer, display: true }, { triggerTurn: false });
    } });
    pi.registerCommand("fixture-native-dialogs", { handler: async (_args, ctx) => {
        if (!(await ctx.ui.confirm("Native confirm fixture", "Choose Yes to edit"))) return;
        const value = await ctx.ui.editor("Native editor fixture", "Prefilled reply");
        pi.sendMessage({ customType: "fixture", content: "Native editor answered: " + value, display: true }, { triggerTurn: false });
    } });
    pi.registerCommand("try-replacement", { handler: async (_args, ctx) => {
        const results = [];
        for (const action of [() => ctx.newSession(), () => ctx.fork("missing"), () => ctx.switchSession("missing")]) {
            try { await action(); results.push("unexpected success"); }
            catch (error) { results.push(error.message); }
        }
        pi.sendMessage({ customType: "extension-refusal", content: results.join(" | "), display: true }, { triggerTurn: false });
    } });
    pi.registerCommand("start-compact", { handler: async (args, ctx) => {
        const finished = () => pi.sendMessage({ customType: "fixture", content: "compact operation finished", display: true }, { triggerTurn: false });
        ctx.compact({ onComplete: finished, onError: ${options.finishCompaction === true} ? finished : undefined });
        if (args === "with-dialog") ctx.ui.notify("Fixture compaction requested");
    } });
    pi.on("session_before_compact", async ({ signal, preparation }) => {
        if (${options.finishCompaction === true}) return { compaction: { summary: "fixture compaction summary", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
        try { await fetch(${JSON.stringify(`${origin}/compaction-started`)}, { signal }); } catch (error) { if (!signal.aborted) throw error; }
        return { cancel: true };
    });
    pi.on("session_compact", async () => {
        if (${options.finishCompaction === true}) await fetch(${JSON.stringify(`${origin}/compaction-committed`)});
    });
    pi.on("turn_end", ({ message }) => {
        if (message.content.some((part) => part.type === "text" && part.text === "answer-boundary"))
            return { entries: [{ type: "custom_message", customType: "boundary-draft", content: "fixture boundary draft", display: true }] };
    });
    pi.registerTool({ name: "questionnaire", label: "Fixture questionnaire", description: "Dialog wire fixture", parameters: { type: "object", properties: {} },
        async execute(_id, _params, signal, _update, ctx) {
            const finish = (text) => ({ content: [{ type: "text", text }], details: {}, terminate: true });
            if (!ctx.hasUI) return finish("No window");
            const custom = await ctx.ui.custom(() => { write("factory ran"); });
            if (custom !== undefined) return finish("Unexpected custom result");
            const saved = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === "fixture-saved-answer");
            const first = saved?.data ?? await ctx.ui.select("Fixture first question", ["Choice A", "Defer"], { signal });
            if (first === "Defer") return finish("Deferred without an answer");
            if (first === undefined) return finish("Cancelled");
            const second = await ctx.ui.input(saved ? "Saved answer: " + first : "Fixture second question", "Type here", { signal });
            if (second === "Defer") {
                pi.appendEntry("fixture-saved-answer", first);
                return finish("Progress saved; reopen explicitly");
            }
            return finish(second === undefined ? "Cancelled" : "Submitted: " + first + "; " + second);
        }
    });
    let abortDialogRun;
    pi.on("tool_call", (event, ctx) => {
        if (event.toolName === "fixture_stop_dialog") abortDialogRun = () => ctx.abort();
    });
    pi.registerCommand("fixture-abort", { handler: async (_args, ctx) => {
        abortDialogRun();
        ctx.ui.notify("Fixture abort requested");
    } });
    pi.registerTool({ name: "fixture_stop_dialog", label: "Stop dialog fixture", description: "Ask without an abort signal", parameters: { type: "object", properties: {} },
        async execute(_id, _params, _signal, _update, ctx) {
            const first = await ctx.ui.select("Stop dialog fixture", ["Answer"]);
            const second = await ctx.ui.select("Must not open while stopping", ["Answer"]);
            write("Stop dialog result: " + first + "; next: " + second);
            return { content: [], details: {} };
        }
    });
    pi.registerTool({ name: "fixture_wait", label: "Wait fixture", description: "Wait until stopped", parameters: { type: "object", properties: {} },
        async execute(_id, _params, signal) {
            await fetch(${JSON.stringify(`${origin}/tool-started`)}, { signal });
            return { content: [], details: {} };
        }
    });
};`,
	);
	const workers = new Map<number, ReturnType<typeof fork>>();
	const send = (command: Command) => request(command, agent, path);
	let daemon: Promise<void> | undefined;
	async function startDaemon() {
		const ready = Promise.withResolvers<void>();
		daemon = supervise(
			() => {
				const child = fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
					cwd: dir,
					env: { ...env, PATH: process.env.PATH, USER: process.env.USER, PI_OFFLINE: "1" },
					stdio: ["ignore", "ignore", options.hostedModels ? "pipe" : "inherit", "ipc"],
					execArgv: [],
				});
				const pid = child.pid;
				if (pid !== undefined) {
					workers.set(pid, child);
					child.stderr?.on("data", (data: Buffer) =>
						workerErrors.set(pid, (workerErrors.get(pid) ?? "") + data.toString()),
					);
				}
				return child;
			},
			() => ready.resolve(),
		);
		await Promise.race([
			ready.promise,
			daemon.then(() => {
				throw new Error("Supervisor closed before readiness");
			}),
		]);
	}
	async function stopDaemon() {
		if (!daemon) return;
		await send({ type: "shutdown" });
		await daemon;
		daemon = undefined;
	}
	await startDaemon();
	cleanups.push(stopDaemon);
	const root = (await send({
		type: "create",
		cwd: dir,
		model: "local/echo",
		message: "saved",
		name: options.sourceName,
	})) as Descriptor & {
		workerPid: number;
	};
	const { activeSessionId } = root;
	const wait = () => send({ type: "wait_for_idle", activeSessionId });
	await wait();
	const locations = workerLocationFrame(resolveLocations());
	async function connect() {
		const client = await wire(path);
		cleanups.push(client.close);
		return client;
	}
	const transcript = () => readFileSync(root.sessionPath, "utf8");
	return {
		activeSessionId,
		root,
		locations,
		wait,
		send,
		connect,
		transcript,
		trace,
		calls,
		routed,
		workerErrors,
		configureMeridian,
		async restartDaemon() {
			await stopDaemon();
			await startDaemon();
		},
		path,
		dir,
		env,
		cleanups,
		releaseStream,
		releaseBeforeStart,
		toolStarted: toolStarted.promise,
		compactionStarted: compactionStarted.promise,
		compactionCommitted: compactionCommitted.promise,
		releaseCompactionReport,
		switchEntered: switchEntered.promise,
		releaseSwitch,
		workers,
	};
}

type Client = Awaited<ReturnType<typeof wire>>;
async function attach(
	client: Client,
	activeSessionId: string,
	locations: Record<string, string>,
	sessionId = activeSessionId,
) {
	client.send("attach", { type: "attach", activeSessionId }, ["attach", "matching_locations"], locations);
	const result = await client.read();
	expect(result).toMatchObject({ id: "attach", success: true, data: { activeSessionId, sessionId } });
	if (!Check(reply, result) || !result.success || !Check(attachmentSnapshot, result.data))
		throw new Error("Invalid attachment snapshot");
	return result.data;
}

async function readThrough(client: Client, until: (event: AttachEventFrame["event"]) => boolean) {
	const frames: AttachEventFrame[] = [];
	for (;;) {
		const frame = await client.read();
		if (Check(attachEventFrame, frame)) {
			frames.push(frame);
			if (until(frame.event)) return frames;
		} else if (!Check(reply, frame) || !frame.success)
			throw new Error(`Unexpected attach frame: ${JSON.stringify(frame)}`);
	}
}

it("refuses mismatched, absent and competing claims and prompts, but keeps operator abort available", async (ctx) => {
	const f = await fixture(ctx);
	const { activeSessionId, locations } = f;
	const other = await f.connect();
	const before = f.transcript();
	other.send("wrong", { type: "attach", activeSessionId }, undefined, {
		...locations,
		productHome: join(f.dir, "other"),
	});
	expect(await other.read()).toMatchObject({ id: "wrong", success: false, code: "location_mismatch" });
	other.send("absent", { type: "attach", activeSessionId: "absent" }, undefined, locations);
	expect(await other.read()).toMatchObject({ id: "absent", success: false, code: "command_not_dispatched" });

	const window = await f.connect();
	const { bindingId, runActive } = await attach(window, activeSessionId, locations);
	expect(runActive).toBe(false);
	window.send("idle-escape", { type: "abort", activeSessionId, bindingId }, undefined, locations);
	expect(await window.read()).toEqual({ id: "idle-escape", success: true, data: { aborted: false } });
	expect(existsSync(`${f.root.sessionPath}.held-inputs.json`)).toBe(false);
	other.send("claim", { type: "attach", activeSessionId }, undefined, locations);
	expect(await other.read()).toMatchObject({ id: "claim", success: false, code: "session_already_active" });
	await expect(f.send({ type: "prompt", activeSessionId, message: "plain competitor" })).rejects.toMatchObject({
		code: "session_already_active",
	});
	other.send(
		"copy",
		{ type: "prompt", activeSessionId, bindingId, message: "copied competitor" },
		undefined,
		locations,
	);
	expect(await other.read()).toMatchObject({ id: "copy", success: false, code: "session_already_active" });
	expect(f.transcript()).toBe(before);

	window.send("held", { type: "prompt", activeSessionId, bindingId, message: "split" }, undefined, locations);
	const running = await readThrough(
		window,
		(event) => event.type === "assistant_delta" && event.delta === "stream-first",
	);
	expect(running).toContainEqual({ type: "attach_event", bindingId, event: { type: "run_state", active: true } });
	await expect(f.send({ type: "abort", activeSessionId })).resolves.toEqual({ aborted: true });
	const stopped = await readThrough(
		window,
		(event) =>
			event.type === "message" && event.message.role === "assistant" && event.message.stopReason === "aborted",
	);
	expect(stopped.at(-1)).toMatchObject({
		event: { type: "message", message: { role: "assistant", stopReason: "aborted" } },
	});
	const settled = await readThrough(window, (event) => event.type === "message" && event.message.role === "notice");
	expect(settled).toContainEqual({ type: "attach_event", bindingId, event: { type: "run_state", active: false } });
	expect(settled.at(-1)).toMatchObject({
		event: { type: "message", message: { role: "notice", text: "Run stopped." } },
	});
	window.send("next", { type: "prompt", activeSessionId, bindingId, message: "next" }, undefined, locations);
	await readThrough(window, (event) => event.type === "message" && event.message.role === "assistant");
	expect(await f.wait()).toEqual({ text: "answer-next" });
	expect(f.calls).toEqual(["saved", "split", "next"]);
});

it("reattaches during streaming with one current partial and displays host extension input", async (ctx) => {
	const f = await fixture(ctx);
	const { activeSessionId, locations } = f;
	const first = await f.connect();
	const { bindingId } = await attach(first, activeSessionId, locations);
	first.send("input", { type: "prompt", activeSessionId, bindingId, message: "/host-notice" }, undefined, locations);
	const notice = await readThrough(first, (event) => event.type === "message" && event.message.role === "notice");
	expect(notice.at(-1)).toMatchObject({
		event: { type: "message", message: { role: "notice", text: "host-only notice" } },
	});
	first.send("split", { type: "prompt", activeSessionId, bindingId, message: "split" }, undefined, locations);
	const started = await readThrough(
		first,
		(event) => event.type === "assistant_delta" && event.delta === "stream-first",
	);
	expect(started.at(-1)).toMatchObject({ event: { type: "assistant_delta", delta: "stream-first" } });
	await first.end();

	const second = await f.connect();
	const snap = await attach(second, activeSessionId, locations);
	expect(snap).not.toHaveProperty("bindingId", bindingId);
	expect(snap).toMatchObject({
		runActive: true,
		history: [
			{ role: "user", text: "saved" },
			{ role: "assistant", content: [{ type: "text", text: "answer-saved" }] },
			{ role: "notice", text: "host-only notice" },
			{ role: "user", text: "split" },
		],
		partial: { role: "assistant", content: [{ type: "text", text: "stream-first" }] },
	});
	f.releaseStream.resolve();
	const frames = await readThrough(second, (event) => event.type === "message" && event.message.role === "assistant");
	expect(frames).toMatchObject([
		{ bindingId: snap.bindingId, event: { type: "assistant_delta", delta: " stream-last" } },
		{
			bindingId: snap.bindingId,
			event: {
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: "stream-first stream-last" }] },
			},
		},
	]);
	expect(f.calls).toEqual(["saved", "split"]);
});

// Relay the test's piped stdin/stdout through a real PTY, waiting on rendered output (not a delay).
const pty = `
import errno, fcntl, os, pty, select, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 120, 0, 0))
inputs = [fd, 0]
try:
    while True:
        ready, _, _ = select.select(inputs, [], [])
        if 0 in ready:
            keys = os.read(0, 65536)
            if keys: os.write(fd, keys)
            else: break
        if fd in ready:
            data = os.read(fd, 65536)
            if not data: break
            os.write(1, data)
except OSError as error:
    if error.errno != errno.EIO: raise
finally:
    os.close(fd)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;

function terminal(f: Awaited<ReturnType<typeof fixture>>, path: string, target = f.activeSessionId) {
	const python = fileURLToPath(new URL("../../runtime/.venv/bin/python", import.meta.url));
	const child = spawn(python, ["-c", pty, process.execPath, cliEntry, "daemon", "attach", target, "--socket", path], {
		cwd: f.dir,
		env: {
			...f.env,
			PATH: process.env.PATH,
			USER: process.env.USER,
			TERM: "xterm-256color",
			PI_TRUE_COLOR: "1",
			PI_OFFLINE: "1",
		},
	});
	const exit = once(child, "close");
	f.cleanups.push(async () => {
		child.kill();
		await exit;
	});
	let output = "";
	function append(data: Buffer) {
		output += data.toString();
	}
	child.stdout.on("data", append);
	child.stderr.on("data", append);
	async function rendered(text: string | RegExp) {
		const seen = Promise.withResolvers<void>();
		const matches = () => (typeof text === "string" ? output.includes(text) : text.test(output));
		function check() {
			if (matches()) seen.resolve();
		}
		child.stdout.on("data", check);
		child.stderr.on("data", check);
		try {
			check();
			await Promise.race([
				seen.promise,
				exit.then(([code]) => {
					check();
					if (!matches()) throw new Error(`Window exited (${code}) before ${text}: ${output}`);
				}),
			]);
		} finally {
			child.stdout.off("data", check);
			child.stderr.off("data", check);
		}
	}
	return {
		exit,
		rendered,
		output: () => output,
		send: (text: string) => child.stdin.write(text),
		async disconnect() {
			child.stdin.end();
			await exit;
		},
	};
}

async function dropPromptReply(f: Awaited<ReturnType<typeof fixture>>) {
	const path = join(f.dir, "proxy.sock");
	const sockets = new Set<Socket>();
	const proxy = createSocketServer((window) => {
		const daemon = createConnection(f.path);
		for (const socket of [window, daemon]) {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		}
		window.on("close", () => daemon.destroy());
		daemon.on("close", () => window.destroy());
		let promptId: string | undefined;
		createInterface({ input: window }).on("line", (line) => {
			const request = JSON.parse(line);
			if (request.command.type === "prompt") promptId = request.id;
			daemon.write(`${line}\n`);
		});
		createInterface({ input: daemon }).on("line", (line) => {
			const reply = JSON.parse(line);
			if (promptId !== undefined && reply.id === promptId && reply.success) daemon.end();
			else window.write(`${line}\n`);
		});
	});
	proxy.listen(path);
	await once(proxy, "listening");
	f.cleanups.push(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => proxy.close(() => resolve()));
	});
	return path;
}

it("runs the packaged terminal as a data-only window and does not replay on reconnect after a lost reply", async (ctx) => {
	const f = await fixture(ctx);
	const first = terminal(f, await dropPromptReply(f));
	await first.rendered("answer-saved");
	first.send("lost\r");
	await first.rendered("command_result_uncertain");
	expect(await first.exit).toEqual([1, null]);
	await f.wait();

	const second = terminal(f, f.path);
	await second.rendered("answer-lost");
	const competitor = terminal(f, f.path);
	await competitor.rendered("session_already_active");
	expect(await competitor.exit).toEqual([1, null]);
	second.send("split\r");
	await second.rendered("stream-first");
	f.releaseStream.resolve();
	await second.rendered("stream-last");
	await f.wait();
	second.send("\x04");
	expect(await second.exit).toEqual([0, null]);
	expect(f.calls).toEqual(["saved", "lost", "split"]);
	const messages = f
		.transcript()
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(messages.filter((entry) => entry.type === "message" && entry.message.role === "user")).toHaveLength(3);
	expect(
		readFileSync(f.trace, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line)),
	).toEqual(["started", "saved", "lost", "split"].map((event) => ({ event, pid: f.root.workerPid })));
});

it("reports a daemon disconnect instead of parsing the cut attachment frame", async (ctx) => {
	const f = await fixture(ctx);
	const source = await f.connect();
	const snapshot = await attach(source, f.activeSessionId, f.locations);
	await source.end();
	const path = join(f.dir, "cut.sock");
	const connected = Promise.withResolvers<Socket>();
	const server = createSocketServer((socket) => {
		connected.resolve(socket);
		socket.write(`${JSON.stringify(greeting)}\n`);
		const lines = createInterface({ input: socket });
		lines.once("line", (line) => {
			lines.close();
			socket.write(`${JSON.stringify({ id: JSON.parse(line).id, success: true, data: snapshot })}\n`);
		});
	});
	server.listen(path);
	await once(server, "listening");
	f.cleanups.push(async () => {
		const closed = once(server, "close");
		server.close();
		await closed;
	});
	const window = terminal(f, path);
	const socket = await connected.promise;
	f.cleanups.push(() => {
		socket.destroy();
	});
	await window.rendered("answer-saved");
	socket.end('{"type":"attach_event","bindingId":"cut');
	expect(await window.exit).toEqual([1, null]);
	expect(window.output()).toContain("connection_closed: Daemon disconnected.");
	expect(window.output()).not.toContain("SyntaxError");
});

function importTranscript(f: Awaited<ReturnType<typeof fixture>>, editEntry: (entry: SessionEntry) => void) {
	const sessionPath = join(f.dir, "old transcript.jsonl");
	const rows = f
		.transcript()
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	rows[0].id = randomUUID();
	for (const row of rows.slice(1)) editEntry(row);
	const bytes = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
	writeFileSync(sessionPath, bytes);
	return { sessionPath, sessionId: rows[0].id as string, bytes };
}

it("opens attachment history containing U+2028 and U+2029", async (ctx) => {
	const f = await fixture(ctx);
	const old = importTranscript(f, (row) => {
		if (row.type === "message" && row.message.role === "user") row.message.content = "past\u2028more\u2029history";
	});
	const imported = (await f.send({ type: "create", cwd: f.dir, sessionPath: old.sessionPath })) as Descriptor;
	const window = terminal(f, f.path, imported.activeSessionId);
	await window.rendered("answer-saved");
	expect(window.output()).toContain("past\u2028more\u2029history");
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
});

it("renders a streamed delta containing U+2028 before the answer completes", async (ctx) => {
	const f = await fixture(ctx);
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send("split-unicode\r");
	await window.rendered("unicode-delta");
	f.releaseStream.resolve();
	await window.rendered("stream-last");
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
});

it("sends an intact attached prompt containing U+2028", async (ctx) => {
	const f = await fixture(ctx);
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send("unicode\u2028request\r");
	await window.rendered("answer-unicode");
	expect(f.calls).toEqual(["saved", "unicode\u2028request"]);
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
});

it("reads a one-shot wait result containing U+2029", async (ctx) => {
	const f = await fixture(ctx);
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "unicode-answer" });
	await expect(f.wait()).resolves.toEqual({ text: "answer\u2029separator" });
});

it.for(["legacy usage", "null content"])(
	"attaches to an old transcript with %s without rewriting it",
	async (problem, ctx) => {
		const f = await fixture(ctx);
		const old = importTranscript(f, (row) => {
			if (row.type !== "message") return;
			if (problem === "legacy usage" && row.message.role === "assistant")
				Reflect.deleteProperty(row.message.usage, "totalTokens");
			if (problem === "null content") Object.assign(row.message, { content: null });
		});
		const imported = (await f.send({ type: "create", cwd: f.dir, sessionPath: old.sessionPath })) as Descriptor;
		const client = await f.connect();
		const snapshot = await attach(client, imported.activeSessionId, f.locations, old.sessionId);
		expect(snapshot.history).toMatchObject([
			{ role: "user", text: problem === "null content" ? "" : "saved" },
			{ role: "assistant", content: problem === "null content" ? [] : [{ type: "text", text: "answer-saved" }] },
		]);
		expect(readFileSync(old.sessionPath, "utf8")).toBe(old.bytes);
	},
);

it("stops a run on Escape while before_agent_start is still pending", async (ctx) => {
	const f = await fixture(ctx);
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send("hold before start\r");
	await window.rendered("Waiting in before_agent_start");
	window.send("\x1b[27u/name Escape observed\r");
	await window.rendered("Session renamed.");
	f.releaseBeforeStart.resolve();
	await window.rendered(/Input interrupted before delivery|answer-hold before start/);
	await f.wait();
	window.send("/host-notice\r");
	await window.rendered("host-only notice");
	expect(window.output().match(/Run stopped\./g)).toHaveLength(1);
	expect(f.calls).toEqual(["saved"]);
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
});

it.for(["open queue", "paused queue with held note"] as const)(
	"stops a bound prompt during the async input hook with a %s",
	async (state, ctx) => {
		const f = await fixture(ctx);
		const held = `${f.root.sessionPath}.held-inputs.json`;
		const paused = state === "paused queue with held note";
		if (paused) {
			// Operator abort still pauses a truly idle unbound session.
			expect(await f.send({ type: "abort", activeSessionId: f.activeSessionId })).toEqual({ aborted: true });
			expect(JSON.parse(readFileSync(held, "utf8"))).toEqual({ paused: true });
			const worker = f.workers.get(f.root.workerPid);
			if (!worker) throw new Error("Missing source worker");
			const exited = once(worker, "exit");
			worker.kill("SIGKILL");
			await exited;
			writeFileSync(
				held,
				JSON.stringify([
					{
						kind: "local",
						id: "held-note",
						paused: true,
						input: {
							type: "custom",
							behavior: "followUp",
							message: { customType: "fixture", content: "kept held note", display: true },
						},
					},
				]),
			);
			await f.send({ type: "restart", activeSessionId: f.activeSessionId });
		}
		const window = terminal(f, f.path);
		await window.rendered("answer-saved");
		if (paused) {
			const before = readFileSync(held, "utf8");
			window.send("\x1b[27u/host-notice\r");
			await window.rendered("host-only notice");
			expect(readFileSync(held, "utf8")).toBe(before);
			expect(window.output()).not.toContain("Run stopped.");
		}
		window.send("hold input hook\r");
		await window.rendered("Waiting in input hook");
		if (paused) {
			// A paused prompt rejects before the hook is released, so wait for the refusal itself.
			window.send("\x1b[27u");
			await window.rendered("Input interrupted before delivery");
		} else {
			window.send("\x1b[27u/name Escape observed\r");
			await window.rendered("Session renamed.");
		}
		f.releaseBeforeStart.resolve();
		await window.rendered("Released input hook");
		await window.rendered(/Input interrupted before delivery|answer-hold input hook/);
		expect(f.calls).toEqual(["saved"]);
		expect(window.output().match(/Run stopped\./g)).toHaveLength(1);
		expect(window.output()).toContain("Input interrupted before delivery");
		window.send("new prompt after stop\r");
		await window.rendered("answer-new prompt after stop");
		await f.wait();
		expect(f.calls).toEqual(["saved", "new prompt after stop"]);
		expect(f.transcript()).not.toContain('"text":"hold input hook"');
		if (paused) expect(f.transcript()).toContain("kept held note");
		window.send("\x04");
		expect(await window.exit).toEqual([0, null]);
	},
);

it("does not stop hosted input when Escape is pressed in an idle window", async (ctx) => {
	const f = await fixture(ctx);
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	const held = `${f.root.sessionPath}.held-inputs.json`;
	expect(existsSync(held)).toBe(false);
	// Send a complete Kitty Escape key, then wait for an extension command that does not start a run.
	window.send("\x1b[27u/host-notice\r");
	await window.rendered("host-only notice");
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
	expect(existsSync(held)).toBe(false);
});

it("can stop a run from a window opened while only a hosted tool is running", async (ctx) => {
	const f = await fixture(ctx);
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "wait-tool" });
	await f.toolStarted;
	const client = await f.connect();
	expect(await attach(client, f.activeSessionId, f.locations)).toMatchObject({ runActive: true });
	await client.end();
	const window = terminal(f, f.path);
	await window.rendered("wait-tool");
	window.send("\x1b[27u");
	await window.rendered("Run stopped.");
	await f.wait();
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
	expect(window.output().match(/Run stopped\./g)).toHaveLength(1);
	expect(f.calls).toEqual(["saved", "wait-tool"]);
});

it("keeps a reading window through a burst and drops only a window above the output cap", async (ctx) => {
	const f = await fixture(ctx);
	const window = await f.connect();
	const writes = vi.spyOn(Socket.prototype, "write");
	let bindingId: string;
	let output: Socket;
	try {
		({ bindingId } = await attach(window, f.activeSessionId, f.locations));
		const snapshotWrite = writes.mock.calls.findIndex(
			([line]) => typeof line === "string" && line.includes(bindingId),
		);
		const socket = writes.mock.contexts[snapshotWrite];
		if (!(socket instanceof Socket)) throw new Error("Could not identify the attachment's output socket");
		output = socket;
	} finally {
		writes.mockRestore();
	}
	// Report the queue size at the real socket boundary without filling 64 MiB of buffers in CI.
	let buffered = 64 * 1024 * 1024;
	Object.defineProperty(output, "writableLength", { get: () => buffered, configurable: true });
	ctx.onTestFinished(() => {
		Reflect.deleteProperty(output, "writableLength");
	});
	const prompt = (message: string) =>
		window.send(
			message,
			{ type: "prompt", activeSessionId: f.activeSessionId, bindingId, message },
			undefined,
			f.locations,
		);
	prompt("burst");
	const burst = await readThrough(window, (event) => event.type === "message" && event.message.role === "assistant");
	expect(burst.flatMap(({ event }) => (event.type === "assistant_delta" ? [event.delta] : []))).toEqual([
		"one",
		" two",
		" three",
	]);
	await f.wait();
	prompt("split");
	await readThrough(window, (event) => event.type === "assistant_delta" && event.delta === "stream-first");
	window.pause();
	buffered++;
	f.releaseStream.resolve();
	expect(await f.wait()).toEqual({ text: "stream-first stream-last" });
	window.resume();
	await expect(window.read()).rejects.toThrow("Socket closed before reply");

	const reconnected = await f.connect();
	const { history } = await attach(reconnected, f.activeSessionId, f.locations);
	expect(history.at(-1)).toMatchObject({
		role: "assistant",
		content: [{ type: "text", text: "stream-first stream-last" }],
	});
	expect(await f.send({ type: "list" })).toMatchObject({
		sessions: [{ activeSessionId: f.activeSessionId, workerPid: f.root.workerPid }],
	});
});

it("can stop compaction before a model run is streaming", async (ctx) => {
	const f = await fixture(ctx);
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "more history" });
	await f.wait();
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "/start-compact" });
	await f.compactionStarted;
	const client = await f.connect();
	expect(await attach(client, f.activeSessionId, f.locations)).toMatchObject({ runActive: true });
	await client.end();
	const window = terminal(f, f.path);
	await window.rendered("answer-more history");
	window.send("\x1b[27u");
	await window.rendered("Compaction stopped.");
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
	expect(f.calls).toEqual(["saved", "more history"]);
});

function change(
	client: Client,
	f: Awaited<ReturnType<typeof fixture>>,
	binding: { bindingId: string; activeSessionId: string },
	operation: object,
) {
	client.send(
		"move",
		{ type: "move", bindingId: binding.bindingId, activeSessionId: binding.activeSessionId, operation },
		["attach"],
		f.locations,
	);
	return client.read();
}

function moved(result: unknown) {
	expect(result).toMatchObject({ id: "move", success: true });
	if (!Check(reply, result) || !result.success || !Check(attachmentSnapshot, result.data))
		throw new Error("Move did not return the target snapshot");
	return result.data;
}

it("moves the answering window to a new root and back; refuses a target with another window without changing either", async (ctx) => {
	const f = await fixture(ctx);
	const client = await f.connect();
	const original = await attach(client, f.activeSessionId, f.locations);
	const other = await f.connect();
	const target = (await f.send({ type: "create", cwd: f.dir, name: "other", message: "other input" })) as Descriptor;
	await f.send({ type: "wait_for_idle", activeSessionId: target.activeSessionId });
	const otherView = await attach(other, target.activeSessionId, f.locations);
	const sourceBytes = f.transcript();
	await expect(change(client, f, original, { type: "rename", name: "Other" })).resolves.toMatchObject({
		success: false,
		code: "session_name_in_use",
	});
	await expect(change(client, f, original, { type: "import", path: target.sessionPath })).resolves.toMatchObject({
		success: false,
		code: "session_already_active",
	});
	expect(f.transcript()).toBe(sourceBytes);
	await expect(
		change(client, f, original, { type: "switch", targetId: target.activeSessionId }),
	).resolves.toMatchObject({ success: false, code: "session_already_active" });
	await expect(change(other, f, original, { type: "new" })).resolves.toMatchObject({ success: false });
	const fresh = moved(await change(client, f, original, { type: "new" }));
	expect(fresh.activeSessionId).not.toBe(original.activeSessionId);
	expect(fresh.history).toEqual([]);
	await expect(f.wait()).resolves.toEqual({ text: "answer-saved" });
	const switched = moved(await change(client, f, fresh, { type: "switch", targetId: original.activeSessionId }));
	expect(switched).toMatchObject({
		activeSessionId: original.activeSessionId,
		sessionId: original.sessionId,
		history: original.history,
	});
	expect(switched.bindingId).not.toBe(original.bindingId);
	other.send(
		"unmoved",
		{
			type: "prompt",
			activeSessionId: otherView.activeSessionId,
			bindingId: otherView.bindingId,
			message: "other still works",
		},
		undefined,
		f.locations,
	);
	await readThrough(other, (event) => event.type === "message" && event.message.role === "assistant");
	expect(await f.send({ type: "wait_for_idle", activeSessionId: otherView.activeSessionId })).toEqual({
		text: "answer-other still works",
	});
});

it("imports the original file using its header identity and cwd, then renames in place", async (ctx) => {
	const f = await fixture(ctx);
	const otherCwd = join(f.dir, "other-cwd");
	mkdirSync(otherCwd);
	const original = (await f.send({
		type: "create",
		cwd: otherCwd,
		name: "unhosted",
		message: "foreign history",
	})) as Descriptor;
	await f.send({ type: "wait_for_idle", activeSessionId: original.activeSessionId });
	await f.send({ type: "kill", activeSessionId: original.activeSessionId });
	const window = await f.connect();
	const source = await attach(window, f.activeSessionId, f.locations);
	const badPath = join(f.dir, "bad.jsonl");
	const badText = `${JSON.stringify({ type: "session", id: "bad", cwd: join(f.dir, "missing") })}\n`;
	writeFileSync(badPath, badText);
	expect(await change(window, f, source, { type: "import", path: badPath })).toMatchObject({ success: false });
	expect(readFileSync(badPath, "utf8")).toBe(badText);
	const imported = moved(await change(window, f, source, { type: "import", path: original.sessionPath }));
	expect(imported.activeSessionId).not.toBe(original.activeSessionId);
	expect(imported).toMatchObject({ sessionId: original.activeSessionId, name: "unhosted" });
	expect(await f.send({ type: "list" })).toMatchObject({
		sessions: [
			{ activeSessionId: f.activeSessionId },
			{ activeSessionId: imported.activeSessionId, cwd: otherCwd, sessionPath: original.sessionPath },
		],
	});
	window.send(
		"move",
		{
			type: "move",
			bindingId: imported.bindingId,
			activeSessionId: imported.activeSessionId,
			operation: { type: "rename", name: "renamed original" },
		},
		["attach"],
		f.locations,
	);
	const frames = [];
	for (;;) {
		const frame = await window.read();
		frames.push(frame);
		if (Check(reply, frame) && frame.id === "move") break;
	}
	expect(frames).toMatchObject([
		{ bindingId: imported.bindingId, event: { type: "name", name: "renamed original" } },
		{ success: true, id: "move" },
	]);
	expect(
		readFileSync(original.sessionPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.at(-1),
	).toMatchObject({ type: "session_info", name: "renamed original" });
	expect(await f.send({ type: "list" })).toMatchObject({
		sessions: [
			{ activeSessionId: f.activeSessionId },
			{ activeSessionId: imported.activeSessionId, name: "renamed original" },
		],
	});
});

it.for(["before any prompt", "before the first user entry", "with an unavailable saved model"])(
	"forks %s without replacing the saved model or effort",
	async (scenario, ctx) => {
		const f = await fixture(ctx, { hostedModels: true });
		const meridian = "meridian/claude-opus-5-5";
		const source = (await f.send({ type: "create", cwd: f.dir, model: meridian, thinking: "high" })) as Descriptor;
		let operation: object = { type: "fork", position: "at" };
		if (scenario === "before the first user entry") {
			await f.send({ type: "prompt", activeSessionId: source.activeSessionId, message: "source prompt" });
			await f.send({ type: "wait_for_idle", activeSessionId: source.activeSessionId });
			const first = SessionManager.open(source.sessionPath)
				.getBranch()
				.find((entry) => entry.type === "message" && entry.message.role === "user");
			if (first?.type !== "message" || first.message.role !== "user") throw new Error("Missing source prompt");
			operation = { type: "fork", entryId: first.id, position: "before" };
		}
		const unavailable = scenario === "with an unavailable saved model";
		if (unavailable) f.configureMeridian("removed");
		const window = await f.connect();
		const before = await attach(window, source.activeSessionId, f.locations);
		const fork = moved(await change(window, f, before, operation));
		const roster = (await f.send({ type: "list" })) as { sessions: Descriptor[] };
		const path = roster.sessions.find((row) => row.activeSessionId === fork.activeSessionId)?.sessionPath;
		if (!path) throw new Error("Missing fork transcript");
		const context = SessionManager.open(path).buildSessionContext();
		expect(context.messages.filter((message) => message.role === "user" || message.role === "assistant")).toEqual([]);
		expect(context).toMatchObject({
			model: { provider: "meridian", modelId: "claude-opus-5-5" },
			thinkingLevel: "high",
		});
		expect(fork.history).toEqual(unavailable ? [fallbackNotice] : []);
		if (!unavailable) {
			promptInWindow(window, fork, f.locations, "fork prompt");
			await readThrough(window, (event) => event.type === "message" && event.message.role === "assistant");
			expect(f.routed.at(-1)).toEqual({ route: "meridian", model: "claude-opus-5-5", effort: 16_384 });
		}
	},
);

const fallbackNotice = { role: "notice", text: "Could not restore model meridian/claude-opus-5-5. Using local/echo" };

it.for(["bound prompt", "operator model change"])(
	"retires the startup fallback notice after %s",
	async (action, ctx) => {
		const f = await fixture(ctx, { hostedModels: true });
		const { activeSessionId } = f;
		await f.send({ type: "prompt", activeSessionId, message: "/fixture-selection meridian/claude-opus-5-5 high" });
		f.configureMeridian("removed");
		const worker = f.workers.get(f.root.workerPid);
		if (!worker) throw new Error("Missing fixture worker");
		const exited = once(worker, "exit");
		worker.kill("SIGKILL");
		await exited;
		writeFileSync(
			`${f.root.sessionPath}.held-inputs.json`,
			JSON.stringify([
				{
					kind: "local",
					id: randomUUID(),
					input: { type: "user", text: "before first attach", behavior: "followUp" },
				},
			]),
		);
		await f.send({ type: "restart", activeSessionId });
		await expect(f.wait()).resolves.toEqual({ text: "answer-before first attach" });
		const first = await f.connect();
		const snapshot = await attach(first, activeSessionId, f.locations);
		expect(snapshot.history).toContainEqual(fallbackNotice);
		if (action === "bound prompt") {
			promptInWindow(first, snapshot, f.locations, "bound turn");
			await readThrough(first, (event) => event.type === "message" && event.message.role === "assistant");
			await first.end();
		} else {
			await first.end();
			await f.send({ type: "prompt", activeSessionId, message: "/fixture-selection codex-lb/gpt-6.2-sol low" });
		}
		const second = await f.connect();
		expect((await attach(second, activeSessionId, f.locations)).history).not.toContainEqual(fallbackNotice);
	},
);

it.for(["'~/old transcript.jsonl'", '"./old transcript.jsonl"'])(
	"imports %s with the attached terminal",
	async (argument, ctx) => {
		const f = await fixture(ctx);
		const original = importTranscript(f, () => {});
		const window = terminal(f, f.path);
		await window.rendered("answer-saved");
		window.send(`/import ${argument}\r`);
		await window.rendered(/Imported the original session file in place|ENOENT/);
		expect(window.output()).toContain("Imported the original session file in place");
		expect(await f.send({ type: "list" })).toMatchObject({
			sessions: [{ activeSessionId: f.activeSessionId }, { sessionPath: original.sessionPath }],
		});
		expect(SessionManager.open(original.sessionPath).getSessionId()).toBe(original.sessionId);
		window.send("\x04");
		expect(await window.exit).toEqual([0, null]);
	},
);

it("honors the attached terminal's configured theme and hardware cursor", async (ctx) => {
	const f = await fixture(ctx);
	const themeDir = join(f.env[ENV_AGENT_DIR], "themes");
	mkdirSync(themeDir);
	const builtIn = new URL("../../../coding-agent/src/modes/interactive/theme/light.json", import.meta.url);
	const theme = JSON.parse(readFileSync(builtIn, "utf8"));
	writeFileSync(
		join(themeDir, "fixture.json"),
		JSON.stringify({
			...theme,
			name: "fixture",
			colors: { ...theme.colors, userMessageBg: "#112233" },
		}),
	);
	const settingsPath = join(f.env[ENV_AGENT_DIR], "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			...JSON.parse(readFileSync(settingsPath, "utf8")),
			theme: "fixture",
			showHardwareCursor: true,
		}),
	);
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send("/host-notice\r");
	await window.rendered("host-only notice");
	expect.soft(window.output()).toContain("\x1b[48;2;17;34;51m");
	expect(window.output()).toContain("\x1b[?25h");
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
});

it("warns and falls back to the system theme for a theme from settings only", async (ctx) => {
	const f = await fixture(ctx);
	const themePath = join(f.dir, "settings-only.json");
	const builtIn = new URL("../../../coding-agent/src/modes/interactive/theme/light.json", import.meta.url);
	const theme = JSON.parse(readFileSync(builtIn, "utf8"));
	writeFileSync(
		themePath,
		JSON.stringify({ ...theme, name: "settings-only", colors: { ...theme.colors, userMessageBg: "#112233" } }),
	);
	const settingsPath = join(f.env[ENV_AGENT_DIR], "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			...JSON.parse(readFileSync(settingsPath, "utf8")),
			theme: "settings-only",
			themes: [themePath],
		}),
	);

	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send("/host-notice\r");
	await window.rendered("host-only notice");
	expect(window.output()).toContain('Failed to load theme "settings-only"');
	expect(window.output()).toContain("Fell back to the system theme.");
	// The PTY cannot report a palette: the system theme uses the terminal's default background.
	expect(window.output()).toContain("\x1b[49m \x1b[39msaved");
	expect(window.output()).not.toContain("\x1b[48;2;17;34;51m");
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
});

it("keeps the same identity refusal for direct attach and resume of a replaced stopped transcript", async (ctx) => {
	const f = await fixture(ctx);
	const target = (await f.send({ type: "create", cwd: f.dir, message: "target" })) as Descriptor & {
		workerPid: number;
	};
	await f.send({ type: "wait_for_idle", activeSessionId: target.activeSessionId });
	const worker = f.workers.get(target.workerPid);
	if (!worker) throw new Error("Missing target worker");
	const exited = once(worker, "exit");
	worker.kill("SIGKILL");
	await exited;
	const [header, ...entries] = readFileSync(target.sessionPath, "utf8").split("\n");
	writeFileSync(
		target.sessionPath,
		[JSON.stringify({ ...JSON.parse(header), id: randomUUID() }), ...entries].join("\n"),
	);
	const refused = {
		success: false,
		code: "location_mismatch",
		error: "Target session header differs from the hosted session",
	};
	const direct = await f.connect();
	direct.send("target", { type: "attach", activeSessionId: target.activeSessionId }, undefined, f.locations);
	expect(await direct.read()).toMatchObject({ id: "target", ...refused });
	const window = await f.connect();
	const source = await attach(window, f.activeSessionId, f.locations);
	expect(await change(window, f, source, { type: "switch", targetId: target.activeSessionId })).toMatchObject(refused);
	promptInWindow(window, source, f.locations, "still bound");
	await readThrough(window, (event) => event.type === "message" && event.message.role === "assistant");
	expect(f.calls.at(-1)).toBe("still bound");
});

it("creates an empty host transcript with /new in the attached terminal", async (ctx) => {
	const f = await fixture(ctx);
	const sourceBytes = readFileSync(f.root.sessionPath);
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send("/new\r");
	await window.rendered(/Session changed\.|Forked into an unnamed session/);
	const { sessions } = (await f.send({ type: "list" })) as { sessions: Descriptor[] };
	expect(sessions).toHaveLength(2);
	const target = sessions.find(({ activeSessionId }) => activeSessionId !== f.activeSessionId)!;
	const opened = SessionManager.open(target.sessionPath);
	expect(opened.getHeader()).toMatchObject({ id: target.activeSessionId, cwd: f.dir });
	expect(opened.getHeader()).not.toHaveProperty("parentSession");
	expect(opened.buildSessionContext().messages).toEqual([]);

	window.send("new only\r");
	await window.rendered("answer-new only");
	await expect(f.send({ type: "wait_for_idle", activeSessionId: target.activeSessionId })).resolves.toEqual({
		text: "answer-new only",
	});
	expect(readFileSync(f.root.sessionPath)).toEqual(sourceBytes);
	expect(f.calls).toEqual(["saved", "new only"]);
});

it.for(["before", "at"] as const)(
	"forks %s the selected user entry in the attached terminal",
	async (position, ctx) => {
		const f = await fixture(ctx);
		await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "second" });
		await f.wait();
		const sourceBytes = readFileSync(f.root.sessionPath);
		const source = SessionManager.open(f.root.sessionPath);
		const messages = source.getEntries().filter((entry) => entry.type === "message");
		const index = messages.findLastIndex(({ message }) => message.role === "user");
		const selected = messages[index];
		expect(selected.message).toMatchObject({ content: [{ type: "text", text: "second" }] });
		const window = terminal(f, f.path);
		await window.rendered("answer-second");
		window.send(`/fork ${selected.id} ${position}\r`);
		await window.rendered("Forked into an unnamed session");
		const { sessions } = (await f.send({ type: "list" })) as { sessions: Descriptor[] };
		expect(sessions).toHaveLength(2);
		const target = sessions.find(({ activeSessionId }) => activeSessionId !== f.activeSessionId)!;
		const opened = SessionManager.open(target.sessionPath);
		expect(opened.getHeader()).toMatchObject({ id: target.activeSessionId, parentSession: f.root.sessionPath });
		expect(opened.getEntries().filter((entry) => entry.type === "message")).toEqual(
			messages.slice(0, position === "before" ? index : index + 1),
		);

		// Before-fork restores the selected text as a draft. Replace it with a distinct witness.
		window.send("\x15fork only\r");
		await window.rendered("answer-fork only");
		await expect(f.send({ type: "wait_for_idle", activeSessionId: target.activeSessionId })).resolves.toEqual({
			text: "answer-fork only",
		});
		expect(readFileSync(f.root.sessionPath)).toEqual(sourceBytes);
		expect(f.calls).toEqual(["saved", "second", "fork only"]);
	},
);

it("refuses an unknown /fork entry in the attached terminal without moving the window", async (ctx) => {
	const f = await fixture(ctx);
	const sourceBytes = readFileSync(f.root.sessionPath);
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send("/fork missing at\r");
	await window.rendered(/invalid_session_entry|Forked into an unnamed session/);
	expect(window.output()).toContain("invalid_session_entry");
	expect(await f.send({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId: f.activeSessionId }] });
	expect(readFileSync(f.root.sessionPath)).toEqual(sourceBytes);

	window.send("original only\r");
	await window.rendered("answer-original only");
	await expect(f.wait()).resolves.toEqual({ text: "answer-original only" });
	expect(f.calls).toEqual(["saved", "original only"]);
});

it("forks a named source before and at an entry without inheriting its name", async (ctx) => {
	const f = await fixture(ctx, { sourceName: "named source" });
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "second" });
	await f.wait();
	const sourceBytes = f.transcript();
	const selected = sourceBytes
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.find(
			({ type, message }) =>
				type === "message" && message.role === "user" && JSON.stringify(message.content).includes("second"),
		);
	const window = await f.connect();
	const original = await attach(window, f.activeSessionId, f.locations);
	expect(original.name).toBe("named source");
	expect(await change(window, f, original, { type: "fork", entryId: "missing", position: "before" })).toMatchObject({
		success: false,
	});
	const before = moved(await change(window, f, original, { type: "fork", entryId: selected.id, position: "before" }));
	expect(before.history).toEqual(original.history.slice(0, 2));
	expect(before.name).toBeUndefined();
	const restored = moved(await change(window, f, before, { type: "switch", targetId: original.activeSessionId }));
	expect(restored.name).toBe("named source");
	const at = moved(await change(window, f, restored, { type: "fork", entryId: selected.id, position: "at" }));
	expect(at.history).toEqual(original.history.slice(0, 3));
	expect(at.name).toBeUndefined();
	const list = (await f.send({ type: "list" })) as { sessions: Descriptor[] };
	const forked = list.sessions.find((row) => row.activeSessionId === at.activeSessionId)!;
	expect(JSON.parse(readFileSync(forked.sessionPath, "utf8").split("\n")[0])).toMatchObject({
		id: at.sessionId,
		parentSession: f.root.sessionPath,
		rlmDepth: 0,
	});
	await window.end();
	for (const snapshot of [before, at]) {
		await f.send({ type: "restart", activeSessionId: snapshot.activeSessionId });
		const after = await f.connect();
		const opened = await attach(after, snapshot.activeSessionId, f.locations);
		expect(opened.name).toBeUndefined();
		expect(opened.history).toEqual(snapshot.history);
	}
	expect(f.transcript()).toBe(sourceBytes);
});

it("keeps the source usable when a hook cancels a move or an installed extension requests hosted replacement", async (ctx) => {
	const f = await fixture(ctx, { cancelSwitch: true });
	const window = await f.connect();
	const original = await attach(window, f.activeSessionId, f.locations);
	expect(await change(window, f, original, { type: "new" })).toMatchObject({
		success: false,
		code: "session_change_cancelled",
	});
	window.send(
		"extension",
		{
			type: "prompt",
			activeSessionId: original.activeSessionId,
			bindingId: original.bindingId,
			message: "/try-replacement",
		},
		undefined,
		f.locations,
	);
	const notices = await readThrough(window, (event) => event.type === "message" && event.message.role === "notice");
	expect(notices.at(-1)).toMatchObject({
		event: {
			type: "message",
			message: { role: "notice", text: Array(3).fill("Cannot replace a session using host storage").join(" | ") },
		},
	});
	window.send(
		"original",
		{
			type: "prompt",
			activeSessionId: original.activeSessionId,
			bindingId: original.bindingId,
			message: "still original",
		},
		undefined,
		f.locations,
	);
	await readThrough(window, (event) => event.type === "message" && event.message.role === "assistant");
	expect(await f.wait()).toEqual({ text: "answer-still original" });
});

it.for(
	(["direct", "symlink", "relative"] as const).flatMap((spelling) =>
		(["import", "create"] as const).map((command) => ({ spelling, command })),
	),
)("refuses $command for a stopped transcript via $spelling path", async ({ spelling, command }, ctx) => {
	const f = await fixture(ctx);
	const owner = (await f.send({ type: "create", cwd: f.dir, message: "already hosted" })) as Descriptor & {
		workerPid: number;
	};
	await f.send({ type: "wait_for_idle", activeSessionId: owner.activeSessionId });
	const ownerWorker = f.workers.get(owner.workerPid);
	const sourceWorker = f.workers.get(f.root.workerPid);
	if (!ownerWorker || !sourceWorker) throw new Error("Missing fixture worker");
	const exited = once(ownerWorker, "exit");
	ownerWorker.kill("SIGKILL");
	await exited;
	const roster = async () => (await f.send({ type: "list" })) as { sessions: (Descriptor & { state: string })[] };
	expect((await roster()).sessions).toMatchObject([
		{ activeSessionId: f.activeSessionId },
		{ activeSessionId: owner.activeSessionId, state: "stopped" },
	]);
	let path = owner.sessionPath;
	if (spelling === "relative") path = relative(f.dir, path);
	if (spelling === "symlink") {
		path = join(f.dir, "alias.jsonl");
		symlinkSync(owner.sessionPath, path);
	}
	const client = await f.connect();
	const source = await attach(client, f.activeSessionId, f.locations);
	const sourceCommands = vi.spyOn(sourceWorker, "send");
	try {
		const code = "session_already_active";
		const message = expect.stringContaining(owner.activeSessionId);
		if (command === "import") {
			expect(await change(client, f, source, { type: "import", path })).toMatchObject({
				success: false,
				code,
				error: message,
			});
			expect(sourceCommands.mock.calls.map(([frame]) => frame)).not.toContainEqual(
				expect.objectContaining({ command: expect.objectContaining({ type: "before_switch" }) }),
			);
		} else
			await expect(f.send({ type: "create", cwd: f.dir, sessionPath: path })).rejects.toMatchObject({
				code,
				message,
			});
		expect((await roster()).sessions.map((row) => row.activeSessionId)).toEqual([
			f.activeSessionId,
			owner.activeSessionId,
		]);
		promptInWindow(client, source, f.locations, "source still works");
		await readThrough(client, (event) => event.type === "run_state" && !event.active);
		expect(await f.wait()).toEqual({ text: "answer-source still works" });
		await f.send({ type: "kill", activeSessionId: owner.activeSessionId });
		expect(moved(await change(client, f, source, { type: "import", path })).sessionId).toBe(owner.activeSessionId);
	} finally {
		sourceCommands.mockRestore();
	}
});

it.for(["import", "create"] as const)(
	"allows %s despite an unrelated hosted transcript's cyclic path",
	async (command, ctx) => {
		const f = await fixture(ctx);
		const damaged = (await f.send({ type: "create", cwd: f.dir, message: "unrelated root" })) as Descriptor;
		await f.send({ type: "wait_for_idle", activeSessionId: damaged.activeSessionId });
		rmSync(damaged.sessionPath);
		symlinkSync(damaged.sessionPath, damaged.sessionPath);
		const target = importTranscript(f, () => {});
		const alias = join(f.dir, "alias to owned source.jsonl");
		symlinkSync(f.root.sessionPath, alias);
		const client = await f.connect();
		const source = await attach(client, f.activeSessionId, f.locations);
		if (command === "import") {
			expect(await change(client, f, source, { type: "import", path: damaged.sessionPath })).toMatchObject({
				success: false,
				error: expect.stringContaining("ELOOP"),
			});
			expect(await change(client, f, source, { type: "import", path: alias })).toMatchObject({
				success: false,
				code: "session_already_active",
				error: expect.stringContaining(f.activeSessionId),
			});
			expect(moved(await change(client, f, source, { type: "import", path: target.sessionPath })).sessionId).toBe(
				target.sessionId,
			);
		} else {
			await expect(f.send({ type: "create", cwd: f.dir, sessionPath: damaged.sessionPath })).rejects.toThrow(
				"ELOOP",
			);
			await expect(f.send({ type: "create", cwd: f.dir, sessionPath: alias })).rejects.toMatchObject({
				code: "session_already_active",
				message: expect.stringContaining(f.activeSessionId),
			});
			await expect(f.send({ type: "create", cwd: f.dir, sessionPath: target.sessionPath })).resolves.toMatchObject({
				sessionPath: target.sessionPath,
			});
		}
	},
);

it("makes concurrent creates of one transcript name the winner before a second worker opens", async (ctx) => {
	const f = await fixture(ctx);
	const old = importTranscript(f, () => {});
	const alias = join(f.dir, "same concurrent file.jsonl");
	symlinkSync(old.sessionPath, alias);
	const results = await Promise.allSettled(
		[old.sessionPath, alias].map((sessionPath) => f.send({ type: "create", cwd: f.dir, sessionPath })),
	);
	const winners = results.flatMap((result) => (result.status === "fulfilled" ? [result.value as Descriptor] : []));
	expect(winners).toHaveLength(1);
	expect(results).toContainEqual(
		expect.objectContaining({
			status: "rejected",
			reason: expect.objectContaining({
				code: "session_already_active",
				message: expect.stringContaining(winners[0].activeSessionId),
			}),
		}),
	);
	expect(f.workers.size).toBe(2);
});

it("refuses an import whose transcript becomes owned during before_switch", async (ctx) => {
	const f = await fixture(ctx, { holdSwitch: true });
	const old = importTranscript(f, () => {});
	const client = await f.connect();
	const source = await attach(client, f.activeSessionId, f.locations);
	const moving = change(client, f, source, { type: "import", path: old.sessionPath });
	await f.switchEntered;
	const owner = (await f.send({ type: "create", cwd: f.dir, sessionPath: old.sessionPath })) as Descriptor & {
		workerPid: number;
	};
	const worker = f.workers.get(owner.workerPid);
	if (!worker) throw new Error("Missing target worker");
	const exited = once(worker, "exit");
	worker.kill("SIGKILL");
	await exited;
	f.releaseSwitch.resolve();
	expect(await moving).toMatchObject({
		success: false,
		code: "session_already_active",
		error: expect.stringContaining(owner.activeSessionId),
	});
	expect(await f.send({ type: "list" })).toMatchObject({
		sessions: [{ activeSessionId: f.activeSessionId }, { activeSessionId: owner.activeSessionId }],
	});
	promptInWindow(client, source, f.locations, "after late owner");
	await readThrough(client, (event) => event.type === "message" && event.message.role === "assistant");
	expect(await f.wait()).toEqual({ text: "answer-after late owner" });
});

it("retains a prompt typed during a pending terminal import instead of sending it to either session", async (ctx) => {
	const f = await fixture(ctx, { holdSwitch: true });
	const other = (await f.send({
		type: "create",
		cwd: f.dir,
		name: "in-place target",
		message: "import history",
	})) as Descriptor;
	await f.send({ type: "wait_for_idle", activeSessionId: other.activeSessionId });
	await f.send({ type: "kill", activeSessionId: other.activeSessionId });
	const source = f.transcript();
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send(`/import ${other.sessionPath}\r`);
	await f.switchEntered;
	window.send("kept in editor\r");
	await window.rendered("Session change pending. Input was not sent.");
	f.releaseSwitch.resolve();
	await window.rendered("Imported the original session file in place. No copy was made.");
	expect(f.calls).toEqual(["saved", "import history"]);
	expect(f.transcript()).toBe(source);
	const roster = (await f.send({ type: "list" })) as { sessions: Descriptor[] };
	const imported = roster.sessions.find((row) => row.sessionPath === other.sessionPath);
	if (!imported) throw new Error("Imported root is missing");
	window.send("\r/host-notice\r");
	await window.rendered("host-only notice");
	await f.send({ type: "wait_for_idle", activeSessionId: imported.activeSessionId });
	expect(f.calls).toEqual(["saved", "import history", "kept in editor"]);
	await window.rendered("answer-kept in editor");
	window.send("\x04");
	expect(await window.exit).toEqual([0, null]);
	expect(f.transcript()).toBe(source);
	expect(f.calls).toEqual(["saved", "import history", "kept in editor"]);
});

it.for(["target closes", "window disconnects"] as const)(
	"preserves independent session custody when %s before a provisional snapshot",
	async (loss, ctx) => {
		const f = await fixture(ctx);
		const client = await f.connect();
		const source = await attach(client, f.activeSessionId, f.locations);
		const target = (await f.send({ type: "create", cwd: f.dir })) as Descriptor & { workerPid: number };
		const worker = f.workers.get(target.workerPid);
		if (!worker) throw new Error("Missing target worker");
		const waitingForSnapshot = Promise.withResolvers<void>();
		const gate = vi.spyOn(worker, "send").mockImplementationOnce(() => {
			waitingForSnapshot.resolve();
			return true;
		});
		try {
			client.send(
				"move",
				{
					type: "move",
					activeSessionId: source.activeSessionId,
					bindingId: source.bindingId,
					operation: { type: "switch", targetId: target.activeSessionId },
				},
				undefined,
				f.locations,
			);
			await waitingForSnapshot.promise;
		} finally {
			gate.mockRestore();
		}
		if (loss === "target closes") {
			client.send(
				"pending",
				{
					type: "prompt",
					activeSessionId: source.activeSessionId,
					bindingId: source.bindingId,
					message: "not dispatched",
				},
				undefined,
				f.locations,
			);
			expect(await client.read()).toMatchObject({ id: "pending", success: false, code: "session_change_pending" });
			await f.send({ type: "kill", activeSessionId: target.activeSessionId });
			expect(await client.read()).toMatchObject({ id: "move", success: false });
			client.send(
				"old",
				{
					type: "prompt",
					activeSessionId: source.activeSessionId,
					bindingId: source.bindingId,
					message: "kept working",
				},
				undefined,
				f.locations,
			);
			await readThrough(client, (event) => event.type === "message" && event.message.role === "assistant");
			expect(await f.wait()).toEqual({ text: "answer-kept working" });
		} else {
			await client.end();
			const targetWindow = await f.connect();
			await attach(targetWindow, target.activeSessionId, f.locations);
			const sourceWindow = await f.connect();
			await attach(sourceWindow, source.activeSessionId, f.locations);
		}
	},
);

it("reports a rename whose transcript append succeeded but the roster could not be saved", async (ctx) => {
	const f = await fixture(ctx);
	const window = await f.connect();
	const original = await attach(window, f.activeSessionId, f.locations);
	const disk = join(f.dir, "daemon", "roster.json");
	const before = readFileSync(disk, "utf8");
	const save = vi.spyOn(storage, "writeAtomic").mockImplementationOnce(() => {
		throw new Error("roster write refused");
	});
	try {
		window.send(
			"rename",
			{
				type: "move",
				activeSessionId: original.activeSessionId,
				bindingId: original.bindingId,
				operation: { type: "rename", name: "saved title" },
			},
			undefined,
			f.locations,
		);
		expect(await window.read()).toMatchObject({
			type: "attach_event",
			bindingId: original.bindingId,
			event: { type: "name", name: "saved title" },
		});
		expect(await window.read()).toMatchObject({
			id: "rename",
			success: false,
			code: "rename_partial",
			error: expect.stringContaining("roster write refused"),
		});
		const entry = JSON.parse(f.transcript().trim().split("\n").at(-1)!);
		expect(entry).toMatchObject({ type: "session_info", name: "saved title" });
		expect(readFileSync(disk, "utf8")).toBe(before);
	} finally {
		save.mockRestore();
	}
});

it("shows only the newest compaction when its retained range contains an older one", async (ctx) => {
	const f = await fixture(ctx);
	const file = join(f.dir, "compacted.jsonl");
	const session = SessionManager.open(file);
	const firstKept = session.appendMessage({ role: "user", content: "retained message", timestamp: 0 });
	session.appendCompaction("superseded checkpoint", firstKept, 500);
	session.appendCompaction("latest checkpoint", firstKept, 1000);
	const window = await f.connect();
	const original = await attach(window, f.activeSessionId, f.locations);
	const snapshot = moved(await change(window, f, original, { type: "import", path: file }));
	expect(snapshot.history).toEqual([
		{ role: "notice", text: "latest checkpoint" },
		{ role: "user", text: "retained message" },
	]);
});

function noticeTexts(frames: AttachEventFrame[]) {
	return frames.flatMap(({ event }) =>
		event.type === "message" && event.message.role === "notice" ? [event.message.text] : [],
	);
}

it.for(["already attached", "attaches during session_compact"] as const)(
	"shows a persisted compaction summary exactly once when the window %s",
	async (timing, ctx) => {
		const f = await fixture(ctx, { finishCompaction: true });
		await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "more history" });
		await f.wait();
		const window = await f.connect();
		let history: ReturnType<typeof moved>["history"] = [];
		if (timing === "already attached") {
			const source = await attach(window, f.activeSessionId, f.locations);
			window.send(
				"compact",
				{
					type: "prompt",
					activeSessionId: source.activeSessionId,
					bindingId: source.bindingId,
					message: "/start-compact",
				},
				undefined,
				f.locations,
			);
			await f.compactionCommitted;
		} else {
			await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "/start-compact" });
			await f.compactionCommitted;
			({ history } = await attach(window, f.activeSessionId, f.locations));
		}
		f.releaseCompactionReport.resolve();
		const frames = await readThrough(
			window,
			(event) =>
				event.type === "message" &&
				event.message.role === "notice" &&
				event.message.text === "compact operation finished",
		);
		const allNotices = [
			...history.flatMap((message) => (message.role === "notice" ? [message.text] : [])),
			...noticeTexts(frames),
		];
		expect(allNotices).toEqual(["fixture compaction summary", "compact operation finished"]);
	},
);

it("shows a boundary draft and an ordinary custom message once each while the window stays attached", async (ctx) => {
	const f = await fixture(ctx);
	const window = await f.connect();
	const source = await attach(window, f.activeSessionId, f.locations);
	const prompt = (message: string) =>
		window.send(
			message,
			{ type: "prompt", activeSessionId: source.activeSessionId, bindingId: source.bindingId, message },
			undefined,
			f.locations,
		);
	prompt("/host-notice");
	const first = await readThrough(window, (event) => event.type === "message" && event.message.role === "notice");
	prompt("boundary");
	const second = await readThrough(window, (event) => event.type === "run_state" && !event.active);
	expect(noticeTexts([...first, ...second])).toEqual(["host-only notice", "fixture boundary draft"]);
});

it("shows a compaction error without displaying it as a saved summary", async (ctx) => {
	const f = await fixture(ctx, { finishCompaction: true });
	const empty = (await f.send({ type: "create", cwd: f.dir })) as Descriptor;
	const window = await f.connect();
	const source = await attach(window, empty.activeSessionId, f.locations);
	window.send(
		"compact",
		{
			type: "prompt",
			bindingId: source.bindingId,
			activeSessionId: source.activeSessionId,
			message: "/start-compact",
		},
		undefined,
		f.locations,
	);
	const frames = await readThrough(
		window,
		(event) =>
			event.type === "message" &&
			event.message.role === "notice" &&
			event.message.text === "compact operation finished",
	);
	expect(noticeTexts(frames)).toEqual([
		"Compaction failed: Nothing to compact (session too small)",
		"compact operation finished",
	]);
	expect(
		readFileSync(empty.sessionPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter(({ type }) => type === "compaction"),
	).toEqual([]);
});

it.for(["live", "stopped"] as const)(
	"resumes a %s session imported with create --session from another folder",
	async (state, ctx) => {
		const f = await fixture(ctx);
		const original = (await f.send({
			type: "create",
			cwd: f.dir,
			message: "history from another folder",
		})) as Descriptor;
		await f.send({ type: "wait_for_idle", activeSessionId: original.activeSessionId });
		await f.send({ type: "kill", activeSessionId: original.activeSessionId });
		const cwd = join(f.dir, "caller-project");
		mkdirSync(cwd);
		const target = JSON.parse(
			await runCli(["daemon", "create", "--session", original.sessionPath], {
				cwd,
				env: { ...f.env, PATH: process.env.PATH, USER: process.env.USER, PI_OFFLINE: "1" },
			}),
		) as Descriptor & { workerPid: number };
		expect(target.cwd).toBe(cwd);
		const direct = await f.connect();
		const directView = await attach(direct, target.activeSessionId, f.locations, original.activeSessionId);
		await direct.end();
		if (state === "stopped") {
			const worker = f.workers.get(target.workerPid);
			if (!worker) throw new Error("Target did not start");
			const exited = once(worker, "exit");
			worker.kill("SIGKILL");
			await exited;
		}
		const window = await f.connect();
		const source = await attach(window, f.activeSessionId, f.locations);
		const resumed = moved(await change(window, f, source, { type: "switch", targetId: target.activeSessionId }));
		expect(resumed).toMatchObject({
			activeSessionId: target.activeSessionId,
			sessionId: original.activeSessionId,
			history: directView.history,
		});
		expect(await f.send({ type: "list" })).toMatchObject({
			sessions: [
				{ activeSessionId: f.activeSessionId },
				{ activeSessionId: target.activeSessionId, cwd, state: "running" },
			],
		});
	},
);

it("attaches a stopped named session across folders and resumes it from a live window", async (ctx) => {
	const f = await fixture(ctx);
	const cwd = join(f.dir, "another-project");
	mkdirSync(cwd);
	const target = (await f.send({
		type: "create",
		cwd,
		name: "Cross Project",
		message: "cross-project",
	})) as Descriptor & {
		workerPid: number;
	};
	await f.send({ type: "wait_for_idle", activeSessionId: target.activeSessionId });
	const stopped = f.workers.get(target.workerPid);
	if (!stopped) throw new Error("Missing fixture worker");
	const exit = once(stopped, "exit");
	stopped.kill("SIGKILL");
	await exit;

	const byName = terminal(f, f.path, "  CROSS PROJECT  ");
	await byName.rendered("answer-cross-project");
	await byName.disconnect();
	const window = terminal(f, f.path);
	await window.rendered("answer-saved");
	window.send("/resume Missing Session\r");
	await window.rendered("No session matches");
	window.send("after-refusal\r");
	await window.rendered("answer-after-refusal");
	window.send("/resume cross project\r");
	await window.rendered("answer-cross-project");
	window.send("after-resume\r");
	await window.rendered("answer-after-resume");
	await window.disconnect();
	const sourceText = f.transcript();
	expect(sourceText).toContain("after-refusal");
	expect(sourceText).not.toContain("after-resume");
	expect(readFileSync(target.sessionPath, "utf8")).toContain("after-resume");
});

it("refuses ambiguous and off-roster names without moving, and gives exact active IDs precedence", async (ctx) => {
	const f = await fixture(ctx);
	const first = (await f.send({
		type: "create",
		cwd: f.dir,
		name: "Same Name",
		message: "first match",
	})) as Descriptor;
	const second = (await f.send({ type: "create", cwd: f.dir, name: "other", message: "second match" })) as Descriptor;
	await f.send({ type: "wait_for_idle", activeSessionId: first.activeSessionId });
	await f.send({ type: "wait_for_idle", activeSessionId: second.activeSessionId });
	await f.send({ type: "prompt", activeSessionId: second.activeSessionId, message: "/fixture-set-name SAME NAME" });
	await f.send({ type: "create", cwd: f.dir, name: first.activeSessionId, message: "shadowed by ID" });
	const outside = join(f.dir, "unhosted.jsonl");
	writeFileSync(outside, f.transcript());
	SessionManager.open(outside).appendSessionInfo("Off Roster");
	const before = await f.send({ type: "list" });
	const window = await f.connect();
	const origin = await attach(window, f.activeSessionId, f.locations);
	const ambiguous = await change(window, f, origin, { type: "switch", targetId: " same name " });
	expect(ambiguous).toMatchObject({
		success: false,
		code: "command_not_dispatched",
		error: expect.stringContaining("Several sessions match"),
	});
	expect(ambiguous).toMatchObject({ error: expect.stringContaining(first.activeSessionId) });
	expect(ambiguous).toMatchObject({ error: expect.stringContaining(second.activeSessionId) });
	expect(await change(window, f, origin, { type: "switch", targetId: "Off Roster" })).toMatchObject({
		success: false,
		code: "command_not_dispatched",
		error: expect.stringContaining("No session matches"),
	});
	expect(await f.send({ type: "list" })).toEqual(before);
	const exact = moved(await change(window, f, origin, { type: "switch", targetId: first.activeSessionId }));
	expect(exact.activeSessionId).toBe(first.activeSessionId);
});

it.for([undefined, "local/retained"])(
	"keeps native defaults or the descriptor on a bare header (%s)",
	async (model, ctx) => {
		const f = await fixture(ctx);
		const modelsPath = join(f.dir, "agent", "models.json");
		const config = JSON.parse(readFileSync(modelsPath, "utf8"));
		config.providers.local.models.push({ id: "retained", reasoning: true });
		writeFileSync(modelsPath, JSON.stringify(config));
		const row = (await f.send({
			type: "create",
			cwd: f.dir,
			model,
			thinking: model ? "high" : undefined,
		})) as Descriptor & { workerPid: number };
		const child = f.workers.get(row.workerPid);
		if (!child) throw new Error("Missing fixture worker");
		const exit = once(child, "exit");
		child.kill("SIGKILL");
		await exit;
		const { activeSessionId, sessionPath } = row;
		const [header] = readFileSync(sessionPath, "utf8").split("\n");
		writeFileSync(sessionPath, `${header}\n`);
		await f.send({ type: "restart", activeSessionId });
		const startup = SessionManager.open(sessionPath);
		expect(startup.getSessionId()).toBe(activeSessionId);
		expect(startup.buildSessionContext()).toMatchObject({
			messages: [],
			model: { provider: "local", modelId: model ? "retained" : "echo" },
			thinkingLevel: model ? "high" : "off",
		});
	},
);

const routeCases = [
	{ route: "meridian", model: "claude-opus-5-5", wireEffort: 16_384 },
	{ route: "codex-lb", model: "gpt-6.2-sol", wireEffort: "high" },
];

it.for(routeCases.flatMap((route) => [false, true].map((populated) => ({ ...route, populated }))))(
	"restores $route and its effort (messages present: $populated)",
	async ({ route, model, populated, wireEffort }, ctx) => {
		const f = await fixture(ctx, { hostedModels: true });
		const row = JSON.parse(
			await runCli(["daemon", "create", "--model", `${route}/${model}`, "--name", "route fixture"], {
				cwd: f.dir,
				env: { ...f.env, PATH: process.env.PATH, USER: process.env.USER, PI_OFFLINE: "1" },
			}),
		) as Descriptor;
		const { activeSessionId } = row;
		const send = (message: string) => f.send({ type: "prompt", activeSessionId, message });
		const idle = () => f.send({ type: "wait_for_idle", activeSessionId });
		const entries = () => SessionManager.open(row.sessionPath).getEntries();
		expect(entries().filter((entry) => entry.type === "model_change")).toMatchObject([
			{ provider: route, modelId: model },
		]);
		await send(`/fixture-selection ${route}/${model} high`);
		expect(entries().findLast((entry) => entry.type === "thinking_level_change")).toMatchObject({
			thinkingLevel: "high",
		});
		if (populated) {
			await send("before recovery");
			await expect(idle()).resolves.toEqual({ text: `${route} answer` });
		} else expect(entries().some((entry) => entry.type === "message")).toBe(false);
		const before = readFileSync(row.sessionPath, "utf8");
		if (populated) await f.restartDaemon();
		else await f.send({ type: "restart", activeSessionId });
		await idle();
		const window = await f.connect();
		const resumed = await attach(window, activeSessionId, f.locations);
		expect(readFileSync(row.sessionPath, "utf8")).toBe(before);
		promptInWindow(window, resumed, f.locations, "after recovery");
		await readThrough(window, (event) => event.type === "message" && event.message.role === "assistant");
		await expect(idle()).resolves.toEqual({ text: `${route} answer` });
		expect(f.routed).toEqual(Array.from({ length: populated ? 2 : 1 }, () => ({ route, model, effort: wireEffort })));
		expect(f.calls).toEqual(["saved"]);
	},
);

it.for([
	{ unavailable: "removed", next: "no prompt" },
	{ unavailable: "no auth", next: "fallback prompt" },
	{ unavailable: "removed", next: "explicit choice" },
] as const)("warns on $unavailable and preserves native selection after $next", async ({ unavailable, next }, ctx) => {
	const f = await fixture(ctx, { hostedModels: true });
	const target = (await f.send({ type: "create", cwd: f.dir, model: "local/echo" })) as Descriptor;
	const { activeSessionId } = target;
	const send = (message: string) => f.send({ type: "prompt", activeSessionId, message });
	const restart = () => f.send({ type: "restart", activeSessionId });
	const idle = () => f.send({ type: "wait_for_idle", activeSessionId });
	const meridian = "meridian/claude-opus-5-5";
	await send(`/fixture-selection ${meridian} high`);
	if (next === "fallback prompt") {
		await send("before fallback");
		await expect(idle()).resolves.toEqual({ text: "meridian answer" });
	}
	const before = readFileSync(target.sessionPath, "utf8");
	f.configureMeridian(unavailable);
	await restart();
	const window = await f.connect();
	const fallback = await attach(window, activeSessionId, f.locations);
	expect(fallback.history).toContainEqual({
		role: "notice",
		text: `Could not restore model ${meridian}. Using local/echo`,
	});
	expect(readFileSync(target.sessionPath, "utf8")).toBe(before);
	await window.end();
	if (next === "fallback prompt") {
		await send("fallback turn");
		await expect(idle()).resolves.toEqual({ text: "answer-fallback turn" });
	} else if (next === "explicit choice") {
		await send("/fixture-selection codex-lb/gpt-6.2-sol low");
		expect(SessionManager.open(target.sessionPath).getEntries().slice(-2)).toMatchObject([
			{ type: "model_change", provider: "codex-lb", modelId: "gpt-6.2-sol" },
			{ type: "thinking_level_change", thinkingLevel: "low" },
		]);
	}
	f.configureMeridian("ready");
	await restart();
	await send("after restoring route");
	if (next === "fallback prompt") {
		await expect(idle()).resolves.toEqual({ text: "answer-after restoring route" });
		expect(f.routed).toEqual([{ route: "meridian", model: "claude-opus-5-5", effort: 16_384 }]);
		expect(f.calls).toEqual(["saved", "fallback turn", "after restoring route"]);
	} else {
		const expected =
			next === "explicit choice"
				? { route: "codex-lb", model: "gpt-6.2-sol", effort: "low" }
				: { route: "meridian", model: "claude-opus-5-5", effort: 16_384 };
		await expect(idle()).resolves.toEqual({ text: `${expected.route} answer` });
		expect(f.routed).toEqual([expected]);
	}
});

it("restores a metadata-only extension model on import after reserving the transcript name", async (ctx) => {
	const f = await fixture(ctx, { hostedModels: true });
	const row = (await f.send({ type: "create", cwd: f.dir, name: "Import route" })) as Descriptor;
	await f.send({
		type: "prompt",
		activeSessionId: row.activeSessionId,
		message: "/fixture-selection meridian/claude-opus-5-5 high",
	});
	await f.send({ type: "kill", activeSessionId: row.activeSessionId });
	const competing = (await f.send({ type: "create", cwd: f.dir, name: "IMPORT ROUTE" })) as Descriptor;
	const before = readFileSync(row.sessionPath, "utf8");
	const open = () => f.send({ type: "create", cwd: f.dir, sessionPath: row.sessionPath }) as Promise<Descriptor>;
	await expect(open()).rejects.toMatchObject({ code: "session_name_in_use" });
	expect(readFileSync(row.sessionPath, "utf8")).toBe(before);
	await f.send({ type: "kill", activeSessionId: competing.activeSessionId });
	const imported = await open();
	const window = await f.connect();
	const snapshot = await attach(window, imported.activeSessionId, f.locations, row.activeSessionId);
	expect(snapshot.name).toBe("Import route");
	expect(readFileSync(row.sessionPath, "utf8")).toBe(before);
	promptInWindow(window, snapshot, f.locations, "after import");
	await readThrough(window, (event) => event.type === "message" && event.message.role === "assistant");
	expect(f.routed).toEqual([{ route: "meridian", model: "claude-opus-5-5", effort: 16_384 }]);
});

it("selects an extension native provider before create, logs a broken registration once and restores the working model", async (ctx) => {
	const f = await fixture(ctx, { hostedModels: true });
	writeFileSync(join(f.dir, "agent", "models.json"), "{");
	writeFileSync(
		join(f.dir, "agent", "extensions", "broken-fixture.ts"),
		`export default pi => pi.registerProvider("broken-fixture", { streamSimple() {} });`,
	);
	writeFileSync(
		join(f.dir, "agent", "extensions", "native-fixture.ts"),
		`
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
export default pi => {
    const faux = fauxProvider({ provider: "native-fixture", models: [{ id: "echo" }] });
    faux.setResponses([fauxAssistantMessage("native answer")]);
    pi.registerProvider(faux.provider);
};`,
	);
	const row = JSON.parse(
		await runCli(["daemon", "create", "--model", "native-fixture/echo"], {
			cwd: f.dir,
			env: { ...f.env, PATH: process.env.PATH, USER: process.env.USER, PI_OFFLINE: "1" },
		}),
	) as Descriptor & { workerPid: number };
	const child = f.workers.get(row.workerPid);
	if (!child?.stderr) throw new Error("Missing fixture worker stderr");
	const drained = once(child.stderr, "end");
	const { activeSessionId } = row;
	await f.send({ type: "restart", activeSessionId });
	await drained;
	const diagnostic = f.workerErrors.get(row.workerPid) ?? "";
	expect(diagnostic.match(/broken-fixture\.ts" error: Provider broken-fixture: "api" is required/g)).toHaveLength(1);
	expect(diagnostic.match(/models\.json error:/g)).toHaveLength(1);
	const window = await f.connect();
	const reopened = await attach(window, activeSessionId, f.locations);
	promptInWindow(window, reopened, f.locations, "native route");
	await readThrough(window, (event) => event.type === "message" && event.message.role === "assistant");
	await expect(f.send({ type: "wait_for_idle", activeSessionId })).resolves.toEqual({ text: "native answer" });
	expect(f.calls).toEqual(["saved"]);
	expect(f.routed).toEqual([]);
});

async function resultFor(client: Client, id: string) {
	for (;;) {
		const frame = await client.read();
		if (Check(reply, frame) && frame.id === id) return frame;
	}
}

async function firstQuestion(
	client: Client,
	{ activeSessionId, bindingId }: { activeSessionId: string; bindingId: string },
	locations: Record<string, string>,
) {
	client.send("ask", { type: "prompt", activeSessionId, bindingId, message: "ask-dialog" }, undefined, locations);
	const frames = await readThrough(
		client,
		(event) => event.type === "ui_request" && event.request.method === "select",
	);
	const requests = frames.flatMap(({ event }) => (event.type === "ui_request" ? [event.request] : []));
	expect(requests).toEqual([
		{
			type: "extension_ui_request",
			method: "notify",
			id: expect.any(String),
			message: expect.stringContaining("Custom UI"),
			notifyType: "warning",
		},
		{
			type: "extension_ui_request",
			method: "select",
			id: expect.any(String),
			title: "Fixture first question",
			options: ["Choice A", "Defer"],
		},
	]);
	return requests[1];
}

function answerDialog(
	client: Client,
	id: string,
	binding: { activeSessionId: string; bindingId: string },
	question: string,
	answer: object,
) {
	client.send(id, {
		type: "extension_ui_response",
		activeSessionId: binding.activeSessionId,
		bindingId: binding.bindingId,
		response: { type: "extension_ui_response", id: question, ...answer },
	});
	return resultFor(client, id);
}

it("attaches native dialogs and rejects competing, malformed and duplicate answers without changing the form", async (ctx) => {
	const f = await fixture(ctx);
	const window = await f.connect();
	const original = await attach(window, f.activeSessionId, f.locations);
	expect(original.dialogs).toEqual([]);
	const first = await firstQuestion(window, original, f.locations);
	const before = f.transcript();
	const foreign = await f.connect();
	foreign.send("claim", { type: "attach", activeSessionId: original.activeSessionId }, undefined, f.locations);
	expect(await foreign.read()).toMatchObject({ id: "claim", success: false, code: "session_already_active" });
	expect(await answerDialog(foreign, "foreign", original, first.id, { value: "Choice A" })).toMatchObject({
		success: false,
		code: "command_not_dispatched",
	});
	for (const [answer, code] of [
		[{ cancelled: true, value: "Choice A" }, "invalid_command"],
		[{ confirmed: true }, "invalid_dialog_response"],
		[{ value: "Not offered" }, "invalid_dialog_response"],
	] as const) {
		expect(await answerDialog(window, "invalid", original, first.id, answer)).toMatchObject({ success: false, code });
	}
	expect(f.transcript()).toBe(before);
	window.send("valid", {
		type: "extension_ui_response",
		activeSessionId: original.activeSessionId,
		bindingId: original.bindingId,
		response: { type: "extension_ui_response", id: first.id, value: "Choice A" },
	});
	const events = await readThrough(window, (event) => event.type === "ui_request" && event.request.method === "input");
	const next = events.at(-1)?.event;
	if (next?.type !== "ui_request") throw new Error("Expected the next question");
	expect(events.map(({ event }) => event)).toContainEqual({ type: "ui_dismiss", id: first.id });
	expect(await answerDialog(window, "duplicate", original, first.id, { value: "Choice A" })).toMatchObject({
		success: false,
		code: "dialog_not_pending",
	});
	expect(await answerDialog(window, "complete", original, next.request.id, { value: "Edited answer" })).toMatchObject({
		success: true,
	});
	await f.wait();
	expect(f.transcript()).toContain("Submitted: Choice A; Edited answer");
	expect(readFileSync(f.trace, "utf8")).not.toContain("factory ran");
});

it("keeps a pending dialog through move-away, move-back and reconnect without accepting answers under old bindings", async (ctx) => {
	const f = await fixture(ctx);
	const window = await f.connect();
	const original = await attach(window, f.activeSessionId, f.locations);
	expect(original.dialogs).toEqual([]);
	const target = (await f.send({
		type: "create",
		cwd: f.dir,
		model: "local/echo",
		message: "target history",
	})) as Descriptor;
	await f.send({ type: "wait_for_idle", activeSessionId: target.activeSessionId });
	const first = await firstQuestion(window, original, f.locations);
	const sourceBefore = f.transcript();
	const targetBefore = readFileSync(target.sessionPath, "utf8");
	window.send(
		"away",
		{
			type: "move",
			activeSessionId: original.activeSessionId,
			bindingId: original.bindingId,
			operation: { type: "switch", targetId: target.activeSessionId },
		},
		undefined,
		f.locations,
	);
	const away = await resultFor(window, "away");
	if (!away.success || !Check(attachmentSnapshot, away.data)) throw new Error(JSON.stringify(away));
	expect(away.data.dialogs).toEqual([]);
	expect(await answerDialog(window, "wrong-session-dialog", away.data, first.id, { value: "Defer" })).toMatchObject({
		success: false,
		code: "dialog_not_pending",
	});
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "/fixture-window-state" });
	expect(readFileSync(f.trace, "utf8")).toContain("detached context: false; confirm: false");
	expect(await answerDialog(window, "old-while-away", original, first.id, { value: "Defer" })).toMatchObject({
		success: false,
		code: "command_not_dispatched",
	});
	expect(f.transcript()).toBe(sourceBefore);
	expect(readFileSync(target.sessionPath, "utf8")).toBe(targetBefore);
	window.send(
		"back",
		{
			type: "move",
			activeSessionId: target.activeSessionId,
			bindingId: away.data.bindingId,
			operation: { type: "switch", targetId: original.activeSessionId },
		},
		undefined,
		f.locations,
	);
	expect(await resultFor(window, "back")).toMatchObject({ success: true, data: { dialogs: [first] } });
	await window.end();
	const reopened = await f.connect();
	const current = await attach(reopened, original.activeSessionId, f.locations);
	expect(current.dialogs).toEqual([first]);
	expect(f.transcript()).toBe(sourceBefore);
	expect(await answerDialog(reopened, "old-on-new-socket", original, first.id, { value: "Defer" })).toMatchObject({
		success: false,
		code: "command_not_dispatched",
	});
	expect(await answerDialog(reopened, "defer", current, first.id, { value: "Defer" })).toMatchObject({
		success: true,
	});
	await f.wait();
	expect(f.transcript()).toContain("Deferred without an answer");
	expect(f.transcript()).not.toContain("Submitted:");
	await reopened.end();
	const fresh = await f.connect();
	expect((await attach(fresh, original.activeSessionId, f.locations)).dialogs).toEqual([]);
});

it("does not open new dialogs with no window and clears pending dialogs on abort or teardown", async (ctx) => {
	const f = await fixture(ctx);
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "ask-dialog" });
	await f.wait();
	expect(f.transcript()).toContain("No window");
	const window = await f.connect();
	const original = await attach(window, f.activeSessionId, f.locations);
	expect(original.dialogs).toEqual([]);
	const first = await firstQuestion(window, original, f.locations);
	await f.send({ type: "abort", activeSessionId: f.activeSessionId });
	await readThrough(window, (event) => event.type === "ui_dismiss" && event.id === first.id);
	expect(await answerDialog(window, "after-abort", original, first.id, { value: "Defer" })).toMatchObject({
		success: false,
		code: "dialog_not_pending",
	});
	await firstQuestion(window, original, f.locations);
	await window.end();
	await f.send({ type: "restart", activeSessionId: f.activeSessionId });
	const after = await f.connect();
	expect((await attach(after, f.activeSessionId, f.locations)).dialogs).toEqual([]);
});

function promptInWindow(
	window: Client,
	{ activeSessionId, bindingId }: { activeSessionId: string; bindingId: string },
	locations: Record<string, string>,
	message: string,
) {
	window.send(message, { type: "prompt", activeSessionId, bindingId, message }, undefined, locations);
}

async function openStopDialog(f: Awaited<ReturnType<typeof fixture>>, window: Client) {
	const source = await attach(window, f.activeSessionId, f.locations);
	promptInWindow(window, source, f.locations, "ask-stop-dialog");
	const event = (await readThrough(window, (event) => event.type === "ui_request")).at(-1)?.event;
	if (event?.type !== "ui_request") throw new Error("Missing dialog");
	expect(event.request).toMatchObject({ method: "select", title: "Stop dialog fixture" });
	return { source, request: event.request };
}

async function dismissBeforeNotice(window: Client, message: string, id: string) {
	const events = await readThrough(
		window,
		(event) => event.type === "ui_request" && event.request.method === "notify" && event.request.message === message,
	);
	expect(events.flatMap(({ event }) => (event.type === "ui_dismiss" ? [event.id] : []))).toEqual([id]);
}

it.for(["attached", "detached"])("clears a signal-less dialog on extension abort while %s", async (state, ctx) => {
	const f = await fixture(ctx);
	let window = await f.connect();
	const { source: initial, request } = await openStopDialog(f, window);
	let source = initial;
	if (state === "attached") {
		promptInWindow(window, source, f.locations, "/fixture-abort");
		await dismissBeforeNotice(window, "Fixture abort requested", request.id);
		const end = await readThrough(
			window,
			(event) => event.type === "ui_request" || (event.type === "run_state" && !event.active),
		);
		expect(end.at(-1)?.event).toEqual({ type: "run_state", active: false });
		expect(end.some(({ event }) => event.type === "ui_dismiss")).toBe(false);
	} else {
		await window.end();
		await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "/fixture-abort" });
		window = await f.connect();
		source = await attach(window, f.activeSessionId, f.locations);
		expect(source.dialogs).toEqual([]);
	}
	await f.wait();
	expect(readFileSync(f.trace, "utf8")).toContain("Stop dialog result: undefined; next: undefined");
	expect(existsSync(`${f.root.sessionPath}.held-inputs.json`)).toBe(false);
	const next = await firstQuestion(window, source, f.locations);
	expect(await answerDialog(window, "next-after-abort", source, next.id, { value: "Defer" })).toMatchObject({
		success: true,
	});
	await f.wait();
	expect(f.transcript()).toContain("Deferred without an answer");
});

it("dismisses a signal-less dialog before extension compaction proceeds", async (ctx) => {
	const f = await fixture(ctx, { finishCompaction: true });
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "more history" });
	await f.wait();
	const window = await f.connect();
	const { source, request } = await openStopDialog(f, window);
	promptInWindow(window, source, f.locations, "/start-compact with-dialog");
	await dismissBeforeNotice(window, "Fixture compaction requested", request.id);
	await f.compactionCommitted;
	f.releaseCompactionReport.resolve();
	await f.wait();
	expect(f.transcript()).toContain("fixture compaction summary");
});

it.for(["NaN", "Infinity"])(
	"keeps a dialog with timeout %s answerable before and after reconnect",
	async (timeout, ctx) => {
		const f = await fixture(ctx);
		const window = await f.connect();
		const original = await attach(window, f.activeSessionId, f.locations);
		async function ask() {
			promptInWindow(window, original, f.locations, `/fixture-timeout ${timeout}`);
			const event = (await readThrough(window, (event) => event.type === "ui_request")).at(-1)?.event;
			if (event?.type !== "ui_request") throw new Error("Missing dialog");
			expect(event.request).toMatchObject({ method: "select", title: "Timeout fixture" });
			expect(event.request).not.toHaveProperty("timeout");
			return event.request;
		}
		const answered = (event: AttachEventFrame["event"]) =>
			event.type === "message" &&
			event.message.role === "notice" &&
			event.message.text === "Timeout fixture result: Answer";
		const first = await ask();
		expect(await answerDialog(window, "answer-timeout", original, first.id, { value: "Answer" })).toMatchObject({
			success: true,
		});
		await readThrough(window, answered);
		const pending = await ask();
		await window.end();
		const reopened = await f.connect();
		const current = await attach(reopened, f.activeSessionId, f.locations);
		expect(current.dialogs).toEqual([pending]);
		expect(await answerDialog(reopened, "answer-reopened", current, pending.id, { value: "Answer" })).toMatchObject({
			success: true,
		});
		await readThrough(reopened, answered);
	},
);

it.for(["-1", "0", "2147483648"])("ignores out-of-range dialog timeout %s", async (timeout, ctx) => {
	const f = await fixture(ctx);
	const client = await f.connect();
	const source = await attach(client, f.activeSessionId, f.locations);
	promptInWindow(client, source, f.locations, `/fixture-timeout ${timeout}`);
	const event = (await readThrough(client, (event) => event.type === "ui_request")).at(-1)?.event;
	if (event?.type !== "ui_request") throw new Error("Missing timeout dialog");
	expect(event.request).not.toHaveProperty("timeout");
	expect(await answerDialog(client, "answer-valid", source, event.request.id, { value: "Answer" })).toMatchObject({
		success: true,
	});
	await readThrough(
		client,
		(event) =>
			event.type === "message" &&
			event.message.role === "notice" &&
			event.message.text === "Timeout fixture result: Answer",
	);
});

it("ignores a string timeout from a JavaScript extension without disconnecting the window", async (ctx) => {
	const f = await fixture(ctx);
	const ui = terminal(f, f.path);
	await ui.rendered("Attached to");
	ui.send("/fixture-timeout string-500\r");
	await ui.rendered("Timeout fixture");
	ui.send("\r");
	await ui.rendered("Timeout fixture result: Answer");
});

it("still cancels a dialog with a finite timeout", async (ctx) => {
	const f = await fixture(ctx);
	const window = await f.connect();
	const source = await attach(window, f.activeSessionId, f.locations);
	promptInWindow(window, source, f.locations, "/fixture-timeout 50");
	const frames = await readThrough(
		window,
		(event) =>
			event.type === "message" &&
			event.message.role === "notice" &&
			event.message.text === "Timeout fixture result: undefined",
	);
	const request = frames.map(({ event }) => event).find((event) => event.type === "ui_request");
	expect(request?.request).toMatchObject({ method: "select", timeout: 50, id: expect.any(String) });
	expect(frames.filter(({ event }) => event.type === "ui_dismiss").map(({ event }) => event)).toEqual([
		{ type: "ui_dismiss", id: request?.request.id },
	]);
});

it("renders native dialogs in the built terminal and preserves partial progress for an explicit reopen", async (ctx) => {
	const f = await fixture(ctx);
	const ui = terminal(f, f.path);
	await ui.rendered("Attached to");
	ui.send("/fixture-native-dialogs\r");
	await ui.rendered("Native confirm fixture");
	ui.send("\r");
	await ui.rendered("Native editor fixture");
	ui.send("\r");
	await ui.rendered("Native editor answered: Prefilled reply");
	ui.send("ask-dialog\r");
	await ui.rendered("Custom UI is not available");
	await ui.rendered("Fixture first question");
	ui.send("\r");
	await ui.rendered("Fixture second question");
	ui.send("Defer\r");
	await ui.rendered("Progress saved; reopen explicitly");
	await f.wait();
	expect(f.calls).toEqual(["saved", "ask-dialog"]);
	expect(f.transcript()).toContain('"customType":"fixture-saved-answer","data":"Choice A"');
	expect(f.transcript()).not.toContain("Submitted:");
	ui.send("ask-dialog\r");
	await ui.rendered("Saved answer: Choice A");
	await ui.disconnect();
	const wire = await f.connect();
	const now = await attach(wire, f.activeSessionId, f.locations);
	expect(now.dialogs).toEqual([expect.objectContaining({ method: "input", title: "Saved answer: Choice A" })]);
	expect(await answerDialog(wire, "finish", now, now.dialogs[0].id, { value: "Reopened reply" })).toMatchObject({
		success: true,
	});
	await f.wait();
	expect(f.transcript()).toContain("Submitted: Choice A; Reopened reply");
});

it.for(["answer", "dismiss", "reattach"] as const)("shows the oldest pending dialog (#486): %s", async (mode, ctx) => {
	const f = await fixture(ctx);
	const client = await f.connect();
	const snapshot = await attach(client, f.activeSessionId, f.locations);
	await client.end();
	const first = { type: "extension_ui_request", method: "input", id: "one", title: "First pending question" } as const;
	const second = {
		type: "extension_ui_request",
		method: "input",
		id: "two",
		title: "Second pending question",
	} as const;
	const socketPath = join(f.dir, "dialog-order.sock");
	const sockets = new Set<Socket>();
	const attached = Promise.withResolvers<Socket>();
	const answered = Promise.withResolvers<unknown>();
	const server = createSocketServer((socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		socket.write(`${JSON.stringify(greeting)}\n`);
		createInterface({ input: socket }).on("line", (line) => {
			const frame = JSON.parse(line);
			if (frame.command.type === "attach") {
				const dialogs = mode === "reattach" ? [first, second] : [first];
				socket.write(`${JSON.stringify({ id: frame.id, success: true, data: { ...snapshot, dialogs } })}\n`);
				attached.resolve(socket);
			} else if (frame.command.type === "extension_ui_response") {
				answered.resolve(frame.command.response);
				socket.write(`${JSON.stringify({ id: frame.id, success: true, data: null })}\n`);
			}
		});
	});
	server.listen(socketPath);
	await once(server, "listening");
	f.cleanups.push(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const ui = terminal(f, socketPath);
	const socket = await attached.promise;
	const send = (event: AttachEventFrame["event"]) =>
		socket.write(`${JSON.stringify({ type: "attach_event", bindingId: snapshot.bindingId, event })}\n`);
	if (mode !== "reattach") {
		await ui.rendered(first.title);
		ui.send("partial draft");
		await ui.rendered("partial draft");
		send({ type: "ui_request", request: second });
	}
	// This marker shares the socket with the opening event or reattach snapshot.
	send({ type: "message", message: { role: "notice", text: "Dialog delivery complete" } });
	await ui.rendered("Dialog delivery complete");
	expect(ui.output()).not.toContain(second.title);
	await ui.rendered(first.title);
	if (mode === "answer") {
		ui.send(" completed\r");
		expect(await answered.promise).toMatchObject({ id: first.id, value: "partial draft completed" });
	}
	// The worker sends the same dismissal event for an answer, abort signal, or timeout.
	send({ type: "ui_dismiss", id: first.id });
	await ui.rendered(second.title);
});

it("uses a cached UI context after reattach and returns no answer while detached", async (ctx) => {
	const f = await fixture(ctx);
	const first = await f.connect();
	const old = await attach(first, f.activeSessionId, f.locations);
	first.send(
		"cache",
		{ type: "prompt", activeSessionId: old.activeSessionId, bindingId: old.bindingId, message: "/fixture-cache-ui" },
		undefined,
		f.locations,
	);
	expect(await resultFor(first, "cache")).toMatchObject({ success: true });
	await first.end();
	await f.send({ type: "prompt", activeSessionId: f.activeSessionId, message: "/fixture-use-cached-ui" });
	const traceBefore = readFileSync(f.trace, "utf8");
	expect(traceBefore).toContain("cached UI answer: undefined");
	const second = await f.connect();
	const current = await attach(second, f.activeSessionId, f.locations);
	second.send(
		"use-cache",
		{
			type: "prompt",
			activeSessionId: current.activeSessionId,
			bindingId: current.bindingId,
			message: "/fixture-use-cached-ui",
		},
		undefined,
		f.locations,
	);
	const asking = await second.read();
	expect(asking).toMatchObject({
		bindingId: current.bindingId,
		event: { type: "ui_request", request: { method: "select", title: "Cached UI question" } },
	});
	if (!Check(attachEventFrame, asking) || asking.event.type !== "ui_request")
		throw new Error("Expected live question");
	second.send("answer-cache", {
		type: "extension_ui_response",
		activeSessionId: current.activeSessionId,
		bindingId: current.bindingId,
		response: { type: "extension_ui_response", id: asking.event.request.id, value: "From window two" },
	});
	expect(await resultFor(second, "use-cache")).toMatchObject({ success: true });
	const trace = readFileSync(f.trace, "utf8");
	expect(trace.slice(traceBefore.length)).toContain("cached UI answer: From window two");
});
