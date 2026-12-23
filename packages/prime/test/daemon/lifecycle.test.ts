import { type ChildProcess, fork, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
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
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONFIG_DIR_NAME,
	DefaultPackageManager,
	ENV_AGENT_DIR,
	resolveLocations,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Command, type Descriptor, request, socketPath, workerLocationFrame } from "../../src/daemon/protocol.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { loadWorkerResources } from "../../src/daemon/worker.ts";
import { isProcessAlive } from "../../src/utils/child-process.ts";
import { runCli, writeLocalModel } from "./fixtures.ts";
import { wire } from "./wire.ts";

type Root = Descriptor & { workerPid: number };

async function localModel(agent: string) {
	const calls: string[] = [];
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
		const last = JSON.parse(body).messages.at(-1).content;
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
		held,
		releasePlain,
		async close() {
			server.closeAllConnections();
			await new Promise<void>((done) => server.close(() => done()));
		},
	};
}

function fixture() {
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
			return (await runCli(args, { cwd: dir, env, timeout: 30000 })).trim();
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
		cli,
		run,
		start,
		launchSupervisor,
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
beforeEach(() => {
	f = fixture();
});
afterEach(async ({ task }) => {
	if (task.result?.state === "fail") f.reportFailure();
	await f.clean();
});

const wait = (activeSessionId: string) => request({ type: "wait_for_idle", activeSessionId });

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

	describe("a second start with a live owner", () => {
		let start: PromiseSettledResult<string>;
		beforeEach(async () => {
			// Use the hook for cold starts under load: the body allows 5 s, and the hook still fails after 10 s.
			[start] = await Promise.allSettled([f.run("daemon", "start")]);
		});
		it("propagates a startup refusal from supervisor IPC to the CLI", async () => {
			expect(start).toMatchObject({
				status: "rejected",
				reason: { code: 1, stderr: "ELOCKED: Error: Supervisor already running\n" },
			});
			expect(await request({ type: "list" })).toEqual({
				pid: original.child.pid,
				name: "default",
				socket: f.path,
				sessions: [],
			});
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
	let dir: string;
	let start: PromiseSettledResult<string>;
	beforeEach(async () => {
		dir = join(f.dir, "alternate");
		mkdirSync(dir);
		writeFileSync(join(dir, "settings.json"), '{"agentMessageTransport":"native"}');
		const args =
			order === "before" ? ["--agent-dir", dir, "daemon", "start"] : ["daemon", "start", "--agent-dir", dir];
		// Use the hook for cold starts under load: the body allows 5 s, and the hook still fails after 10 s.
		[start] = await Promise.allSettled([f.run(...args)]);
	});
	it(`uses --agent-dir ${order} the daemon command without moving its socket`, async () => {
		if (start.status === "rejected") throw start.reason;
		const { pid } = JSON.parse(start.value);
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
