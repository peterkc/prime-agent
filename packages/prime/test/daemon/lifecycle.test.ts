import { execFile, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CONFIG_DIR_NAME, DefaultPackageManager, ENV_AGENT_DIR, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadWorkerResources } from "../../src/daemon/worker.ts";
import { isProcessAlive } from "../../src/utils/child-process.ts";

const execute = promisify(execFile),
	entry = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
async function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "pd-")),
		agent = join(dir, "a"),
		path = join(agent, "daemon", "sdk-v1.sock");
	mkdirSync(agent);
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
	writeFileSync(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				local: {
					baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
					api: "openai-completions",
					apiKey: "faux-key",
					models: [{ id: "echo" }, { id: "other", reasoning: true }],
				},
			},
		}),
	);
	writeFileSync(
		join(agent, "settings.json"),
		JSON.stringify({
			defaultProvider: "local",
			defaultModel: "echo",
			agentMessageTransport: "native",
			retry: { enabled: false, provider: { maxRetries: 0 } },
		}),
	);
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
			verb: args[args.indexOf("daemon") + 1],
			ms: "pending",
		};
		trace.push(callTrace);
		const start = performance.now();
		const call = execute(process.execPath, [entry, ...args], {
			cwd: dir,
			env: { ...process.env, [ENV_AGENT_DIR]: agent, HOME: dir, RLM_DEPTH: "1" },
			timeout: 30000,
		});
		call.child.stdin?.end();
		try {
			return (await call).stdout.trim();
		} finally {
			callTrace.ms = Math.round(performance.now() - start);
		}
	};
	const cli = async (...args: string[]) => JSON.parse(await run("daemon", ...args));
	async function wire() {
		const socket = createConnection(path),
			lines = createInterface({ input: socket }),
			iterator = lines[Symbol.asyncIterator]();
		const read = async () => JSON.parse((await iterator.next()).value);
		const hello = await read();
		const send = (id: string, command: object, requires?: string[]) =>
			socket.write(`${JSON.stringify({ type: "command", id, protocol: hello.protocol, requires, command })}\n`);
		return {
			hello,
			send,
			read,
			close: () => {
				lines.close();
				socket.destroy();
			},
		};
	}
	return {
		dir,
		agent,
		path,
		cli,
		run,
		releasePlain,
		wire,
		held,
		calls,
		reportFailure,
		async clean() {
			try {
				if (existsSync(path)) await cli("stop");
			} finally {
				server.closeAllConnections();
				await new Promise<void>((done) => server.close(() => done()));
				rmSync(dir, { recursive: true, force: true });
			}
		},
	};
}
describe("hosted roots", () => {
	let f: Awaited<ReturnType<typeof fixture>>;
	let pid: number;
	beforeEach(async () => {
		f = await fixture();
		({ pid } = await f.cli("start"));
	});
	afterEach(async ({ task }) => {
		if (task.result?.state === "fail") f.reportFailure();
		await f.clean();
	});
	it("rejects an unknown create model without a transcript", async () => {
		await expect(
			f.cli("create", "--model", "missing-provider-4a80993e/no-such-model-4a80993e"),
		).rejects.toMatchObject({
			stderr: expect.stringContaining("unknown_model:"),
		});
		expect(globSync("sessions/**/*.jsonl", { cwd: f.agent })).toEqual([]);
	});
	it("starts a new supervisor immediately after stop", async () => {
		await f.cli("stop");
		expect(existsSync(f.path)).toBe(false);
		expect(existsSync(`${f.path}.lock`)).toBe(false);
		expect((await f.cli("start")).pid).not.toBe(pid);
	});
	it("refuses to replace a live supervisor", async () => {
		await expect(f.cli("start")).rejects.toMatchObject({ stderr: expect.stringContaining("ELOCKED:") });
		expect(await f.cli("status")).toMatchObject({ pid });
	});
	it("listens on a private local socket without a TCP listener", () => {
		expect(statSync(f.path).mode & 0o777).toBe(0o600);
		const forSupervisor = ["-nP", "-a", "-p", String(pid)];
		const unix = spawnSync("lsof", [...forSupervisor, "-U", "-Fn"], { encoding: "utf8" });
		if (unix.error) throw unix.error;
		expect(unix.status, unix.stderr).toBe(0);
		expect(unix.stdout).toContain(f.path);

		const tcp = spawnSync("lsof", [...forSupervisor, "-w", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" });
		if (tcp.error) throw tcp.error;
		expect(tcp.stdout).toBe("");
		expect(tcp.stderr).toBe("");
		expect(tcp.status).toBe(1); // lsof found no matching files.
	});
	describe("the CLI", () => {
		let root: { activeSessionId: string; sessionPath: string; workerPid: number };
		beforeEach(async () => {
			root = await f.cli("create", "--name", "lead", "--model", "local/echo", "one");
		});
		it("answers both the first and a later prompt", async () => {
			const id = root.activeSessionId;
			expect(await f.cli("wait", id)).toEqual({ text: "answer: one" });
			await f.cli("prompt", id, "--", "two");
			expect(await f.cli("wait", id)).toEqual({ text: "answer: two" });
			expect(f.calls).toEqual(["one", "two"]);
			expect(JSON.parse(readFileSync(root.sessionPath, "utf8").split("\n")[0])).toMatchObject({ id, rlmDepth: 0 });
		});
		it("lists the running session and reports its status", async () => {
			const id = root.activeSessionId;
			for (const verb of ["list", "status"])
				expect((await f.cli(verb)).sessions).toEqual([
					expect.objectContaining({ activeSessionId: id, name: "lead", state: "running" }),
				]);
		});
		it("releases the worker and its lease on kill and leaves no daemon process", async () => {
			const id = root.activeSessionId;
			expect(existsSync(`${root.sessionPath}.lock`)).toBe(true);
			await f.cli("kill", id);
			expect(existsSync(`${root.sessionPath}.lock`)).toBe(false);
			expect(isProcessAlive(root.workerPid)).toBe(false);
			await f.cli("stop");
			expect(await f.cli("status")).toEqual({ stopped: true });
			expect(existsSync(f.path)).toBe(false);
			expect(isProcessAlive(pid)).toBe(false);
			const users = spawnSync("lsof", ["-nP", "-t", "+D", f.dir], { encoding: "utf8" });
			expect(users.error).toBeUndefined();
			expect(users.stdout.trim()).toBe("");
		});
	});
	describe("the protocol", () => {
		let c: Awaited<ReturnType<typeof f.wire>>;
		beforeEach(async () => {
			c = await f.wire();
		});
		afterEach(() => c.close());
		async function rpc(command: object) {
			c.send("rpc", command);
			const result = await c.read();
			expect(result).toMatchObject({ id: "rpc", success: true });
			return result.data;
		}
		it("notifies a global extension of shutdown and exits despite its open handle", async () => {
			const mark = join(f.dir, "shutdown");
			const ext = join(f.agent, "extensions");
			mkdirSync(ext);
			writeFileSync(
				join(ext, "observe.ts"),
				`import {writeFileSync} from 'node:fs';import {createServer} from 'node:net';export default pi=>{pi.on('session_start',()=>{createServer().listen(0,'127.0.0.1');});pi.on('session_shutdown',e=>writeFileSync(${JSON.stringify(mark)},e.reason));}`,
			);
			const root = await rpc({ type: "create", cwd: f.dir });
			await rpc({ type: "kill", activeSessionId: root.activeSessionId });
			expect(readFileSync(mark, "utf8")).toBe("quit");
			expect(isProcessAlive(root.workerPid)).toBe(false);
		});
		it("restores the create model before the first message", async () => {
			const root = await rpc({ type: "create", cwd: f.dir, model: "local/other" });
			await rpc({ type: "restart", activeSessionId: root.activeSessionId });
			expect(SessionManager.open(root.sessionPath).buildSessionContext()).toMatchObject({
				model: { provider: "local", modelId: "other" },
				messages: [],
			});
		});
		it("restores the changed model and thinking before the first message", async () => {
			const ext = join(f.agent, "extensions");
			mkdirSync(ext);
			const file = join(ext, "select.ts");
			writeFileSync(
				file,
				`export default pi => {pi.on('session_start',async(_,ctx)=>{await pi.setModel(ctx.modelRegistry.find('local','other')); pi.setThinkingLevel('high');});}`,
			);
			const root = await rpc({ type: "create", cwd: f.dir, model: "local/echo" });
			rmSync(file);
			await rpc({ type: "restart", activeSessionId: root.activeSessionId });
			expect(SessionManager.open(root.sessionPath).buildSessionContext()).toMatchObject({
				model: { provider: "local", modelId: "other" },
				thinkingLevel: "high",
				messages: [],
			});
		});
		it("preserves a changed model and name on reopen without adding model entries", async () => {
			const root = await rpc({ type: "create", cwd: f.dir, model: "local/echo", name: "original", message: "one" });
			await rpc({ type: "wait_for_idle", activeSessionId: root.activeSessionId });
			await rpc({ type: "kill", activeSessionId: root.activeSessionId });
			const manager = SessionManager.open(root.sessionPath);
			manager.appendModelChange("local", "other");
			manager.appendSessionInfo("changed");
			const count = manager.getEntries().filter((e) => e.type === "model_change").length;
			// Restore the original hosted descriptor as at supervisor startup after an offline edit.
			await rpc({ type: "shutdown" });
			writeFileSync(join(f.agent, "daemon", "roster.json"), JSON.stringify([root]));
			await f.cli("start");
			c.close();
			c = await f.wire();
			await rpc({ type: "wait_for_idle", activeSessionId: root.activeSessionId });
			const restored = SessionManager.open(root.sessionPath);
			expect(restored.buildSessionContext().model).toEqual({ provider: "local", modelId: "other" });
			expect(restored.getSessionName()).toBe("changed");
			expect(restored.getEntries().filter((e) => e.type === "model_change")).toHaveLength(count);
		});
		it("advertises eight commands and rejects unknown or unsupported requests before dispatch", async () => {
			expect(c.hello).toEqual({
				type: "hello",
				protocol: { name: "prime.sdk.daemon", version: 1 },
				capabilities: ["list", "create", "prompt", "abort", "wait_for_idle", "kill", "restart", "shutdown"],
			});
			c.send("unknown", { type: "invalid" });
			expect(await c.read()).toMatchObject({ id: "unknown", code: "unknown_command" });
			c.send("cap", { type: "prompt", activeSessionId: "not-created", message: "forbidden" }, ["missing"]);
			expect(await c.read()).toMatchObject({ id: "cap", code: "unsupported_capability" });
			c.send("missing", { type: "prompt", activeSessionId: "missing", message: "missing" });
			expect(await c.read()).toMatchObject({ id: "missing", code: "command_not_dispatched" });
			expect(f.calls).toEqual([]);
		});
		describe("two roots", () => {
			type Root = { activeSessionId: string; sessionPath: string; workerPid: number };
			let a: Root, b: Root;
			beforeEach(async () => {
				a = await rpc({ type: "create", cwd: f.dir });
				b = await rpc({ type: "create", cwd: f.dir });
			});
			async function crashDuringWait(root: Root) {
				await rpc({ type: "prompt", activeSessionId: root.activeSessionId, message: "hold" });
				await f.held;
				c.send("waiting", { type: "wait_for_idle", activeSessionId: root.activeSessionId });
				c.send("barrier", { type: "list" });
				expect(await c.read()).toMatchObject({ id: "barrier", success: true });
				process.kill(root.workerPid, "SIGKILL");
				expect(await c.read()).toMatchObject({ id: "waiting", code: "command_result_uncertain" });
			}
			it("isolates worker failure and reopens on request without resending uncertain work", async () => {
				expect(a.workerPid).not.toBe(b.workerPid);
				await crashDuringWait(a);
				const rows = (await rpc({ type: "list" })).sessions;
				expect(rows).toEqual([
					expect.objectContaining({ activeSessionId: a.activeSessionId, state: "stopped" }),
					expect.objectContaining({
						activeSessionId: b.activeSessionId,
						workerPid: b.workerPid,
						state: "running",
					}),
				]);

				for (const [root, message] of [
					[b, "survivor"],
					[a, "reopen"],
				] as const) {
					await rpc({ type: "prompt", activeSessionId: root.activeSessionId, message });
					expect(await rpc({ type: "wait_for_idle", activeSessionId: root.activeSessionId })).toEqual({
						text: `answer: ${message}`,
					});
				}
				expect(f.calls).toEqual(["hold", "survivor", "reopen"]);
			});
			it("reopens a crashed worker at startup but not one closed with kill", async () => {
				await rpc({ type: "abort", activeSessionId: a.activeSessionId });
				const restarted = await rpc({ type: "restart", activeSessionId: a.activeSessionId });
				expect(restarted).toMatchObject({ activeSessionId: a.activeSessionId, state: "running" });
				await rpc({ type: "kill", activeSessionId: b.activeSessionId });
				await crashDuringWait(restarted);
				await rpc({ type: "shutdown" });
				await f.cli("start");
				c.close();
				c = await f.wire();
				await rpc({ type: "wait_for_idle", activeSessionId: a.activeSessionId });
				expect((await rpc({ type: "list" })).sessions).toEqual([
					expect.objectContaining({ activeSessionId: a.activeSessionId, state: "running" }),
				]);
				expect(f.calls).toEqual(["hold"]);
			});
			it("releases live leases on controlled stop", async () => {
				for (const root of [a, b]) expect(existsSync(`${root.sessionPath}.lock`)).toBe(true);
				await f.cli("stop");
				for (const root of [a, b]) expect(existsSync(`${root.sessionPath}.lock`)).toBe(false);
			});
		});
	});
});
describe("startup paths", () => {
	let f: Awaited<ReturnType<typeof fixture>>;
	beforeEach(async () => {
		f = await fixture();
	});
	afterEach(async ({ task }) => {
		if (task.result?.state === "fail") f.reportFailure();
		await f.clean();
	});
	it.each(["before", "after"])("uses --agent-dir %s the daemon command", async (order) => {
		const dir = join(f.dir, "alternate");
		const args =
			order === "before" ? ["--agent-dir", dir, "daemon", "start"] : ["daemon", "start", "--agent-dir", dir];
		await f.run(...args);
		try {
			expect(statSync(join(dir, "daemon", "sdk-v1.sock")).isSocket()).toBe(true);
			expect(existsSync(f.path)).toBe(false);
		} finally {
			if (existsSync(join(dir, "daemon", "sdk-v1.sock"))) await f.run("daemon", "stop", "--agent-dir", dir);
		}
	});

	it("preserves a non-socket at the startup path", async () => {
		mkdirSync(join(f.agent, "daemon"));
		writeFileSync(f.path, "ordinary");
		try {
			await expect(f.cli("start")).rejects.toThrow("not a socket");
			expect(readFileSync(f.path, "utf8")).toBe("ordinary");
		} finally {
			rmSync(f.path);
		}
	});
	it("reclaims a stale socket from a killed supervisor", async () => {
		const child = fork(new URL("../../dist/daemon/supervisor.js", import.meta.url), [], {
			cwd: f.dir,
			env: { ...process.env, [ENV_AGENT_DIR]: f.agent },
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: [],
		});
		try {
			await once(child, "message");
		} finally {
			const exited = once(child, "exit");
			child.kill("SIGKILL");
			await exited;
		}
		expect(statSync(f.path).isSocket()).toBe(true);
		const { pid } = await f.cli("start");
		expect(pid).not.toBe(child.pid);
		expect(await f.cli("status")).toMatchObject({ pid, sessions: [] });
	});
});
it("keeps non-daemon CLI writes unleased and their header unchanged", async () => {
	const f = await fixture();
	try {
		const path = join(f.dir, "plain.jsonl");
		const pending = f.run("--print", "--offline", "--session", path, "--model", "local/echo", "plain");
		try {
			await Promise.race([f.held, pending]);
			expect(existsSync(`${path}.lock`)).toBe(false);
		} finally {
			f.releasePlain();
			await pending;
		}
		expect(f.calls).toEqual(["plain"]);
		expect(JSON.parse(readFileSync(path, "utf8").split("\n")[0])).not.toHaveProperty("rlmDepth");
		expect(existsSync(`${path}.lock`)).toBe(false);
	} catch (error) {
		f.reportFailure();
		throw error;
	} finally {
		await f.clean();
	}
});

it("discovers global extensions but not project extensions for hosted sessions", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pd-settings-"));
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
