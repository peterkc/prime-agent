import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CONFIG_DIR_NAME, DefaultPackageManager, ENV_AGENT_DIR } from "@earendil-works/pi-coding-agent";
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
					models: [{ id: "echo" }],
				},
			},
		}),
	);
	writeFileSync(
		join(agent, "settings.json"),
		JSON.stringify({ defaultProvider: "local", defaultModel: "echo", agentMessageTransport: "native" }),
	);
	const run = async (...args: string[]) => {
		const call = execute(process.execPath, [entry, ...args], {
			cwd: dir,
			env: { ...process.env, [ENV_AGENT_DIR]: agent, HOME: dir, RLM_DEPTH: "1" },
			timeout: 30000,
		});
		call.child.stdin?.end();
		return (await call).stdout.trim();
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
		path,
		cli,
		run,
		releasePlain,
		wire,
		held,
		calls,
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
	afterEach(async () => {
		await f.clean();
	});
	it("listens on a private local socket without a TCP listener", () => {
		expect(statSync(f.path).mode & 0o777).toBe(0o600);
		const files = spawnSync("lsof", ["-nP", "-a", "-p", String(pid), "-F", "ntT"], { encoding: "utf8" });
		expect(files.status).toBe(0);
		expect(files.stdout).toContain(f.path);
		expect(files.stdout).not.toContain("TST=LISTEN");
	});
	describe("the CLI", () => {
		let root: { activeSessionId: string; sessionPath: string; workerPid: number };
		beforeEach(async () => {
			root = await f.cli("create", "--name", "lead", "--model", "local/echo", "one");
		});
		it("answers both the first and a later prompt", async () => {
			const id = root.activeSessionId;
			expect(await f.cli("wait", id)).toEqual({ text: "answer: one" });
			await f.cli("prompt", id, "two");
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
