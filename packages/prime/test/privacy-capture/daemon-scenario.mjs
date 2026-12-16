// Drive the real daemon and Python host handlers against a local scripted model.
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createSpaceAuth } from "@cotal-ai/core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { request } from "../../dist/daemon/protocol.js";
import { childSessionPath, readChildLedger } from "../../dist/daemon/storage.js";
import { bootstrapBroker, cliEntry, startBroker, writeLocalModel, writeMeshConfig } from "../daemon/fixtures.ts";

const childName = "capture-child";
const payload = "CAPTURE_DAEMON_DELIVERY";
const checkPrompt = "CAPTURE_DAEMON_CHECK";
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const jobsFile = (path) => join(`${path}.artifacts`, "scheduled-jobs.json");

// Keep the real CLI's supervisor observable. Relay worker failures even while
// the socket is idle and the driver is waiting for a durable write.
if (!import.meta.main) {
	const fork = childProcess.fork;
	const launcher = process.argv[2] === "daemon" && process.argv[3] === "start";
	childProcess.fork = (entry, args, options) => {
		const child = fork(entry, args, launcher ? { ...options, stdio: ["ignore", "inherit", "inherit", "ipc"] } : options);
		const report = (event) => console.log(`CAPTURE_PROCESS ${JSON.stringify({ role: launcher ? "supervisor" : "worker", pid: child.pid, ...event })}`);
		if (launcher) child.unref = () => {};
		report({ kind: "start" });
		child.once("exit", (code, signal) => report({ kind: "exit", code, signal }));
		child.once("error", (error) => report({ kind: "error", error: error.message }));
		return child;
	};
	syncBuiltinESMExports();
}

function model() {
	const failed = Promise.withResolvers();
	void failed.promise.catch(() => {});
	const cells = new Map([
		["spawn a child", `from dataclasses import asdict\nprint(json.dumps(asdict(await rlm.spawn('finish the child turn', name='${childName}')), default=str))`],
		["send a Cotal message", `print(json.dumps(await agent_message.send('${payload}', receiver_name='${childName}')))`],
		["send a native message", `print(json.dumps(await agent_message.send('${payload}', receiver_role='child', receiver_name='${childName}')))`],
		["schedule a check", `print(json.dumps(await rlm_heartbeat.create('${checkPrompt}', interval='5m')))`],
	]);
	const server = createServer(async (req, res) => {
		console.log(`REQUEST ${JSON.stringify({ method: req.method, path: req.url })}`);
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404).end();
			return;
		}
		try {
			let body = "";
			for await (const chunk of req) body += chunk;
			const { model: id, messages } = JSON.parse(body);
			const last = messages.at(-1);
			const content = typeof last.content === "string" ? last.content : last.content?.[0]?.text;
			const code = last.role === "user" ? cells.get(content) : undefined;
			const delta = code
				? { tool_calls: [{ index: 0, id: "capture_cell", type: "function", function: { name: "ipython", arguments: JSON.stringify({ code: `import json\n${code}` }) } }] }
				: { content: "CAPTURE_DAEMON_ANSWER" };
			console.log(`CHAT ${JSON.stringify({ role: last.role, content })}`);
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(`data: ${JSON.stringify({ id: "capture", object: "chat.completion.chunk", model: id, choices: [{ index: 0, delta, finish_reason: code ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
		} catch (error) {
			failed.reject(error);
			res.destroy();
			server.closeAllConnections();
		}
	});
	server.once("error", failed.reject);
	// test-policy: allow fixed-resource -- The container stub publishes no host port and owns its network namespace.
	server.listen(8080, "0.0.0.0");
	return { server, failed: failed.promise };
}

function startDaemon(env, cwd) {
	const launcher = spawn(process.execPath, [cliEntry, "daemon", "start"], { cwd, env, stdio: ["ignore", "pipe", "inherit"] });
	const ready = Promise.withResolvers();
	const failed = Promise.withResolvers();
	// The supervisor exit event is relayed on stdout; drain it before counting.
	const closed = once(launcher, "close");
	void ready.promise.catch(() => {});
	void failed.promise.catch(() => {});
	const processes = [];
	let supervisor;
	let stopping = false;
	const lines = createInterface({ input: launcher.stdout });
	lines.on("line", (line) => {
		console.log(line);
		try {
			if (line.startsWith("CAPTURE_PROCESS ")) {
				const event = JSON.parse(line.slice(16));
				processes.push(event);
				if (event.role === "supervisor" && event.kind === "start") supervisor = event.pid;
				if (event.kind === "error" || (event.kind === "exit" && (!stopping || event.code !== 0))) {
					failed.reject(new Error(`${event.role} ${event.pid} ${event.kind}: ${event.signal ?? event.error ?? event.code}`));
				}
			} else if (line.startsWith("{")) {
				const reply = JSON.parse(line);
				assert.equal(reply.pid, supervisor);
				assert.equal(reply.notice, undefined);
				ready.resolve(reply.pid);
			}
		} catch (error) {
			failed.reject(error);
		}
	});
	void closed.then(([code, signal]) => {
		if (!stopping || code !== 0) failed.reject(new Error(`Daemon launcher exited: ${signal ?? code}`));
	}, failed.reject);
	return {
		ready: ready.promise, failed: failed.promise, processes,
		async stop() {
			stopping = true;
			try {
				await Promise.race([ready.promise, failed.promise]);
				assert.deepEqual(await Promise.race([request({ type: "shutdown" }), failed.promise]), { stopped: true });
				assert.deepEqual(await closed, [0, null]);
				for (const { role, pid, kind, code, signal } of processes) {
					if (kind === "exit") assert.equal(code, 0, `${role} ${pid} exited during shutdown: ${signal ?? code}`);
				}
				assert.equal(processes.filter((p) => p.kind === "start").length, processes.filter((p) => p.kind === "exit").length);
			} catch (error) {
				if (supervisor && !processes.some((p) => p.pid === supervisor && p.kind === "exit")) {
					try { process.kill(-supervisor, "SIGKILL"); } catch (kill) { if (kill.code !== "ESRCH") throw kill; }
				}
				launcher.kill();
				await Promise.allSettled([closed]);
				throw error;
			} finally {
				lines.close();
			}
		},
	};
}

async function untilFile(path, inspect, whileRunning) {
	const found = Promise.withResolvers();
	function read() {
		try {
			const value = inspect();
			if (value) found.resolve(value);
		} catch (error) {
			found.reject(error);
		}
	}
	// Atomic replacements and transcript appends both notify the parent directory.
	const watcher = watch(dirname(path), read);
	watcher.once("error", found.reject);
	try {
		read();
		return await whileRunning(found.promise);
	} finally {
		watcher.close();
	}
}

function cellResult(path) {
	const last = SessionManager.open(path).buildSessionContext().messages.findLast(({ role }) => role === "toolResult");
	const text = last?.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	assert.equal(last?.isError, false, `Python cell failed: ${text}`);
	const line = text.split("\n").findLast((line) => line.startsWith("{"));
	assert.ok(line, `Missing Python result: ${text}`);
	return JSON.parse(line);
}

async function scenario(mode, stub) {
	assert.ok(mode === "cotal" || mode === "native", "Expected cotal or native");
	assert.equal(process.env.PRIME_AGENT_NETWORK, undefined);
	assert.ok(process.env.PRIME_AGENT_KERNEL_VENV, "Set PRIME_AGENT_KERNEL_VENV to the disposable, populated kernel venv");
	const require = createRequire(import.meta.url);
	const versions = {
		core: readJson(join(dirname(fileURLToPath(import.meta.resolve("@cotal-ai/core"))), "../package.json")).version,
		cli: readJson(require.resolve("cotal-ai/package.json")).version,
	};
	assert.deepEqual(versions, { core: "0.202.8", cli: "0.202.8" });
	const root = mkdtempSync(join(tmpdir(), "pc-"));
	const agent = join(root, "agent");
	const originalCwd = process.cwd();
	const bin = join(root, "bin");
	const mesh = join(agent, "mesh");
	const cleanups = [() => { process.chdir(originalCwd); rmSync(root, { recursive: true, force: true }); }];
	const failures = [];
	const daemonRuns = [];
	let daemon;
	let broker = null;
	let stopBroker;
	let scenarioError;
	const whileRunning = (work) => Promise.race([work, daemon.failed, ...failures]);
	const send = (command) => whileRunning(request(command));
	async function stop() {
		const active = daemon;
		daemon = undefined;
		if (active) await active.stop();
	}
	try {
		process.chdir(root);
		process.env.COTAL_HOME = join(root, "cotal");
		mkdirSync(agent);
		mkdirSync(bin);
		// Presence only. If anything invokes this marker, it leaves a failure artifact.
		const invoked = join(root, "cotal-invoked");
		writeFileSync(join(bin, "cotal"), `#!/bin/sh\ntouch '${invoked}'\nexit 1\n`, { mode: 0o700 });
		if (mode === "cotal") {
			// Container runs have the port declared in their isolated boundary rules.
			const port = Number(process.env.CAPTURE_BROKER_PORT);
			assert.ok(Number.isInteger(port) && port > 1024 && port !== 4222 && port <= 65535, "Set CAPTURE_BROKER_PORT to the fixture's non-default port");
			const server = `nats://127.0.0.1:${port}`;
			const auth = await createSpaceAuth("capture");
			mkdirSync(mesh, { mode: 0o700 });
			writeMeshConfig(mesh, auth, server);
			const cliRequire = createRequire(import.meta.resolve("@cotal-ai/cli"));
			const binary = join(dirname(cliRequire.resolve(`@eplightning/nats-server-${process.platform}-${process.arch}`)), "bin/nats-server");
			const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
			assert.match(version, /^nats-server: v\d/);
			const running = await startBroker(root, auth, port, cleanups);
			stopBroker = running.stop;
			failures.push(running.failed);
			await Promise.race([running.failed, bootstrapBroker(server, auth)]);
			assert.ok(existsSync(join(root, "store")));
			broker = { binary, version, port };
			console.log(`CAPTURE_BROKER ${JSON.stringify(broker)}`);
		}
		writeLocalModel(agent, stub, [{ id: "echo" }], { agentMessageTransport: mode === "native" ? "native" : undefined, cacheWarming: "off" });
		process.env.PRIME_AGENT_CODING_AGENT_DIR = agent;
		const env = { ...process.env, PATH: [bin, "/usr/bin", "/bin"].join(delimiter), NODE_OPTIONS: `--import=${import.meta.url}` };
		cleanups.push(stop);
		async function start() {
			daemon = startDaemon(env, root);
			daemonRuns.push(daemon.processes);
			await whileRunning(daemon.ready);
			const status = await send({ type: "list", status: true });
			assert.equal(status.agentMessageTransport, mode);
			assert.equal(status.notice ?? status.meshError, undefined);
		}
		await start();
		const lead = await send({ type: "create", cwd: root, name: "capture-lead" });
		const idle = () => send({ type: "wait_for_idle", activeSessionId: lead.activeSessionId });
		async function turn(message) {
			await send({ type: "prompt", activeSessionId: lead.activeSessionId, message });
			await idle();
			return cellResult(lead.sessionPath);
		}
		const child = await turn("spawn a child");
		const childId = child.rlm_child_id;
		assert.ok(childId);
		const childPath = childSessionPath(lead.sessionPath, childId);
		const childState = await untilFile(lead.sessionPath, () =>
			readChildLedger(lead.sessionPath).find(({ id, status }) => id === childId && status !== "queued" && status !== "running"), whileRunning);
		assert.equal(childState.status, "done", `Child ${childId} did not complete`);
		const receipt = await turn(mode === "cotal" ? "send a Cotal message" : "send a native message");
		if (mode === "cotal") {
			assert.equal(receipt.deliveryStatus, "stored");
			assert.ok(receipt.cotalId);
		} else {
			assert.ok(["delivered", "queued"].includes(receipt.deliveryStatus));
		}
		const recipientDelivery = await untilFile(childPath, () => {
			return SessionManager.open(childPath).buildSessionContext().messages.find((message) => message.role === "custom" && typeof message.content === "string" && message.content.includes(payload));
		}, whileRunning);
		const job = await turn("schedule a check");
		const path = jobsFile(lead.sessionPath);
		await stop();
		const state = readJson(path);
		assert.equal(state.jobs.length, 1);
		assert.equal(state.jobs[0].runCount, 0);
		assert.deepEqual(state.jobs[0].schedule, { kind: "interval", expression: "every 5m", intervalMs: 300_000 });
		assert.equal(state.jobs[0].id, job.heartbeat.id);
		// Make the persisted job due while its only writer is stopped. The real
		// scheduler claims it at restart; a watch observes durable completion.
		state.jobs[0].nextRunAt = new Date(0).toISOString();
		writeFileSync(path, JSON.stringify(state));
		await start();
		const ran = await untilFile(path, () => {
			const current = readJson(path).jobs.find(({ id }) => id === job.heartbeat.id);
			assert.ok(current, "Scheduled check disappeared from the store");
			if (current.status !== "active" || current.runCount > 0 || current.lastSkippedAt || current.lastError) return current;
		}, whileRunning);
		assert.equal(ran.status, "active", "Scheduled check stopped before it ran");
		assert.equal(ran.lastSkippedAt, undefined, "Scheduled check was skipped");
		assert.equal(ran.lastError, undefined, "Scheduled check failed");
		assert.equal(ran.runCount, 1, "Expected one completed scheduled check");
		await idle();
		assert.ok(SessionManager.open(lead.sessionPath).buildSessionContext().messages.some((message) => message.role === "custom" && typeof message.content === "string" && message.content.includes(checkPrompt)));
		await stop();
		if (stopBroker) assert.deepEqual(await stopBroker(), [0, null], "Broker did not shut down cleanly");
		assert.ok(!existsSync(invoked), "Cotal CLI presence marker was executed");
		return { mode, versions, broker, daemonRuns, childId, receipt, recipientDelivery: recipientDelivery.content, job, runCount: ran.runCount };
	} catch (error) {
		scenarioError = error;
		throw error;
	} finally {
		const errors = [];
		for (const dispose of cleanups.reverse()) {
			try { await dispose(); } catch (error) { errors.push(error); }
		}
		if (errors.length) throw new AggregateError(scenarioError ? [scenarioError, ...errors] : errors, "Daemon scenario cleanup failed");
	}
}

if (import.meta.main) {
	const [mode, path, stub] = process.argv.slice(2);
	if (mode === "stub") {
		const { server, failed } = model();
		await Promise.race([once(server, "listening"), failed]);
		console.log("STUB_READY");
		await failed;
	} else {
		assert.ok(path && stub, "Usage: node daemon-scenario.mjs <cotal|native> <result.json> <stub-base-url>");
		const result = await scenario(mode, stub);
		writeFileSync(resolve(path), `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
	}
}
