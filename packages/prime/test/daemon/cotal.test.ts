import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, fork, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer as createModelServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
	CotalEndpoint,
	type CotalMessage,
	createSpaceAuth,
	type Delivery,
	dmDurable,
	dmStream,
	type MessageMeta,
	mintCreds,
	newIdentity,
	type SpaceAuth,
	serverConfig,
	setupSpaceStreams,
	standaloneConnectOpts,
	stripSpaceAuth,
} from "@cotal-ai/core";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import * as compat from "@earendil-works/pi-ai/compat";
import { ENV_AGENT_DIR, ENV_PREFIX, ModelRuntime, type SessionInput } from "@earendil-works/pi-coding-agent";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CotalMesh, type MeshSession, selectMessageTransport, withMeshName } from "../../src/daemon/cotal.ts";
import { DaemonInput } from "../../src/daemon/input.ts";
import { acquireSessionLease } from "../../src/daemon/lease.ts";
import { deliverCotalMessage, familyMessageHostHandlers } from "../../src/daemon/messages.ts";
import { request, type WorkerInbound, type WorkerOutbound } from "../../src/daemon/protocol.ts";
import { childSessionPath, readChildLedger } from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { openHostedSession, serveWorker } from "../../src/daemon/worker.ts";
import { ReplKernelManager } from "../../src/kernel/repl-manager.ts";

let root: string;
let meshRoot: string;
let bin: string;
let cleanups: (() => void | Promise<void>)[];
let bodyAt: number;
let setupAt: number;
beforeEach(() => {
	setupAt = performance.now();
	root = realpathSync(mkdtempSync(join(tmpdir(), "ct-")));
	meshRoot = join(root, "mesh");
	bin = join(root, "bin");
	mkdirSync(meshRoot);
	mkdirSync(bin);
	cleanups = [() => rmSync(root, { recursive: true, force: true })];
	bodyAt = performance.now();
});
afterEach(async ({ task }) => {
	const done = performance.now();
	try {
		const errors: unknown[] = [];
		for (const cleanup of cleanups.reverse()) {
			try {
				await cleanup();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length) throw new AggregateError(errors, "Cotal fixture did not close");
	} finally {
		vi.restoreAllMocks();
		console.info("cotal timing", task.name, {
			setup: Math.round(bodyAt - setupAt),
			body: Math.round(done - bodyAt),
			cleanup: Math.round(performance.now() - done),
		});
	}
});

function installCliFixture() {
	writeFileSync(join(bin, process.platform === "win32" ? "cotal.cmd" : "cotal"), "#!/bin/sh\nexit 91\n", {
		mode: 0o700,
	});
}

function configure(auth: SpaceAuth, server: string) {
	writeFileSync(join(meshRoot, "mesh.json"), JSON.stringify({ space: auth.space, server }));
	writeFileSync(join(meshRoot, "signer.json"), JSON.stringify(stripSpaceAuth(auth)), { mode: 0o600 });
	installCliFixture();
}

function createMesh(socket: string) {
	const selected = selectMessageTransport(root, bin);
	if (selected.kind !== "cotal") throw new Error(`Mesh not selected: ${JSON.stringify(selected)}`);
	const mesh = new CotalMesh(selected, join(root, `${socket}.sock`));
	cleanups.push(() => mesh.close());
	return mesh;
}

function session(id: string, name = id, parent?: string): MeshSession {
	const path = join(root, `${id}.jsonl`);
	writeFileSync(
		path,
		[
			JSON.stringify({ type: "session", id, cwd: root, parentSession: parent, rlmDepth: parent ? 1 : 0 }),
			JSON.stringify({ type: "session_info", name }),
			"",
		].join("\n"),
	);
	return { path, endpoint: { sessionId: id, sessionName: name, runtimeKind: parent ? "subagent" : "top-level" } };
}

const receiveNothing = () => {
	throw new Error("Unexpected mesh delivery");
};

async function reserveLoopback() {
	const server = createServer();
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string" || address.port === 0 || address.port === 4222)
			throw new Error("Test must use an isolated non-default loopback port");
		return address.port;
	} finally {
		if (server.listening)
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

async function waitForBroker(process: ChildProcess) {
	if (!process.stderr) throw new Error("Broker log is required for readiness");
	const lines = createInterface({ input: process.stderr });
	try {
		for await (const line of lines) {
			if (line.includes("Server is ready")) return;
			if (line.includes("[FTL]")) throw new Error(line);
		}
		throw new Error("Broker exited before readiness");
	} finally {
		lines.close();
		process.stderr.resume();
	}
}

async function startBroker(auth: SpaceAuth, port: number) {
	// Resolve from the CLI that declares the optional platform broker.
	const cliPackage = createRequire(import.meta.resolve("@cotal-ai/cli"));
	const pkg = `@eplightning/nats-server-${process.platform}-${process.arch}`;
	const binary = join(
		dirname(cliPackage.resolve(pkg)),
		"bin",
		process.platform === "win32" ? "nats-server.exe" : "nats-server",
	);
	const config = join(root, "nats.conf");
	writeFileSync(
		config,
		serverConfig(auth, [auth], {
			host: "127.0.0.1",
			port,
			storeDir: join(root, "store"),
			transport: { kind: "plaintext" },
		}),
		{ mode: 0o600 },
	);
	const broker = spawn(binary, ["-c", config], { stdio: ["ignore", "ignore", "pipe"] });
	const exited = once(broker, "close");
	cleanups.push(async () => {
		if (broker.exitCode === null && broker.signalCode === null) broker.kill("SIGTERM");
		await exited;
	});
	const ready = performance.now();
	await Promise.race([
		waitForBroker(broker),
		exited.then(() => {
			throw new Error("Broker exited before readiness");
		}),
	]);
	console.info("disposable broker ready", { port, ms: Math.round(performance.now() - ready) });
}

it("reports native startup without a cotal executable", () => {
	expect(selectMessageTransport(root, bin)).toMatchObject({ kind: "native", notice: expect.stringContaining("PATH") });
});

it("reports native startup without mesh configuration, then selects Cotal at the next start", async () => {
	installCliFixture();
	const started = selectMessageTransport(root, bin);
	expect(started).toMatchObject({ kind: "native", notice: expect.stringContaining("configuration") });
	const auth = await createSpaceAuth("prime");
	configure(auth, `nats://127.0.0.1:${await reserveLoopback()}`);
	expect(started.kind).toBe("native");
	expect(selectMessageTransport(root, bin).kind).toBe("cotal");
});

it("honors explicit native even with a present but unusable mesh", () => {
	installCliFixture();
	writeFileSync(join(meshRoot, "mesh.json"), "not configuration");
	writeFileSync(join(root, "settings.json"), '{"agentMessageTransport":"native"}');
	expect(selectMessageTransport(root, bin)).toEqual({ kind: "native" });
});

it("refuses sends to a configured but non-listening broker", async () => {
	const auth = await createSpaceAuth("prime");
	configure(auth, `nats://127.0.0.1:${await reserveLoopback()}`);
	const mesh = createMesh("local");
	const owner = {};
	await mesh.register(session("a"), owner, receiveNothing);
	expect(mesh.reason).toMatch(/refused/i);
	await expect(mesh.send("a", owner, "b", "hello", {})).rejects.toMatchObject({ code: "mesh_not_stored" });
});

it("parses a stored send display emitted by the Python kernel", async () => {
	const venv =
		process.env[`${ENV_PREFIX}_KERNEL_VENV`] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url));
	const receipt = {
		id: "agentmsg_abc",
		message: "hello",
		deliveryStatus: "stored",
		target: { activeSessionId: "b", sessionId: "b" },
	};
	const python = new ReplKernelManager({
		cwd: root,
		python: join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python"),
		orphanJournalParent: root,
		env: { PRIME_AGENT_KERNEL_FAMILY: "1" },
		hostHandlers: { "agent_message.send": async () => receipt },
	});
	cleanups.push(async () => {
		await python.shutdown();
	});
	await python.start();
	const result = await python.execute('await agent_message.send("hello", receiver_name="b")');
	expect(result.status, JSON.stringify(result)).toBe("ok");
	expect(result.sentAgentMessages).toEqual([receipt]);
});

describe("authenticated standalone broker", () => {
	let server: string;
	let auth: SpaceAuth;
	beforeEach(async () => {
		const port = await reserveLoopback();
		server = `nats://127.0.0.1:${port}`;
		auth = await createSpaceAuth("prime");
		await startBroker(auth, port);
		await setupSpaceStreams({
			servers: server,
			space: auth.space,
			creds: await mintCreds(auth, newIdentity(), "provisioner"),
		});
		configure(auth, server);
		bodyAt = performance.now();
	});

	it("publishes from one daemon context to another and acknowledges only after the recipient confirms", async () => {
		const sender = createMesh("source");
		const receiver = createMesh("target");
		const sourceOwner = {};
		const delivered = Promise.withResolvers<string>();
		const durable = Promise.withResolvers<void>();
		const acked = Promise.withResolvers<void>();
		const duplicateAck = vi.fn();
		let confirmed = false;
		const on = CotalEndpoint.prototype.on;
		vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, listener) {
			if (name !== "message") return on.call(this, name, listener);
			return on.call(this, name, (msg, delivery, meta) => {
				listener(
					msg,
					{
						...delivery,
						ack() {
							confirmed = true;
							delivery.ack();
							acked.resolve();
						},
					},
					meta,
				);
				listener(msg, { ...delivery, ack: duplicateAck }, meta);
			});
		});
		await sender.register(session("a"), sourceOwner, receiveNothing);
		const handoffs = vi.fn(async (input: { message: string }) => {
			delivered.resolve(input.message);
			await durable.promise;
		});
		await receiver.register(session("b", "Target"), {}, handoffs);
		const { origin, requests } = trackSendRequests();
		const sending = familyMessageHostHandlers(
			() => ({ kind: "local", cwd: root, endpoint: { sessionId: "a", runtimeKind: "top-level" } }),
			async () => [],
			(target, message, scheduling) => sender.send("a", sourceOwner, target, message, scheduling),
		)["agent_message.send"]!;
		const receipt = await origin.run("name-only Cotal send", () =>
			sending({ receiver_name: "target", message: "hello" }),
		);
		expect(requests).toEqual([]);
		expect(receipt).toMatchObject({ from: { sessionId: "a" }, target: { sessionId: "b" }, deliveryStatus: "stored" });
		try {
			expect(await delivered.promise).toBe("hello");
			await new Promise<void>((done) => setImmediate(done));
			expect(confirmed).toBe(false);
		} finally {
			durable.resolve();
		}
		await acked.promise;
		expect(handoffs).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ message: "hello" }),
			expect.any(String),
			"steer",
		);
		expect(duplicateAck).not.toHaveBeenCalled();
	});

	describe("recipient process recovery", () => {
		let worker: ChildProcess;
		let rootSession: { activeSessionId: string; sessionPath: string };
		let source: CotalMesh;
		let sourceOwner: object;
		let reached: ReturnType<typeof Promise.withResolvers<void>>;
		let acked: ReturnType<typeof Promise.withResolvers<number>>;
		let mode: "before" | "after" | "stop";
		beforeEach(async ({ task }) => {
			mode = task.name.includes("before write") ? "before" : task.name.includes("after write") ? "after" : "stop";
			vi.stubEnv(ENV_AGENT_DIR, root);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
			await configureLocalModel();
			const script = join(root, "worker.mjs");
			writeFileSync(script, workerScript(mode));
			reached = Promise.withResolvers<void>();
			acked = Promise.withResolvers<number>();
			const on = CotalEndpoint.prototype.on;
			vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, handler) {
				if (name !== "message") return on.call(this, name, handler);
				return on.call(this, name, (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
					handler(
						msg,
						{
							...delivery,
							ack() {
								delivery.ack();
								acked.resolve(delivery.redelivery?.deliveryCount ?? 0);
							},
						},
						meta,
					);
				});
			});
			const ready = Promise.withResolvers<void>();
			let first = true;
			const running = supervise(
				() => {
					const child = fork(first ? script : new URL("../../dist/daemon/worker.js", import.meta.url), [], {
						stdio: ["ignore", "ignore", "inherit", "ipc"],
						execArgv: [],
					});
					if (first) {
						first = false;
						worker = child;
						child.on("message", (message: object) => {
							if ("testBoundary" in message) reached.resolve();
						});
					}
					return child;
				},
				() => ready.resolve(),
			);
			await Promise.race([running, ready.promise]);
			cleanups.push(async () => {
				if (worker.connected && mode !== "stop") worker.kill("SIGKILL");
				await request({ type: "shutdown" });
				await running;
			});
			rootSession = (await request({ type: "create", cwd: root, name: "target" })) as typeof rootSession;
			await setBrokerAckWait(server, auth, rootSession.activeSessionId);
			source = createMesh("external-sender");
			sourceOwner = {};
			await source.register(session("sender"), sourceOwner, receiveNothing);
			bodyAt = performance.now();
		});

		it.each(["before write", "after write"])("redelivers once after SIGKILL %s", async (boundary) => {
			const receipt = await source.send("sender", sourceOwner, "target", "replay", {});
			await reached.promise;
			expect(entriesFor(rootSession.sessionPath, receipt.cotalId)).toHaveLength(boundary === "before write" ? 0 : 1);
			const exited = once(worker, "exit");
			worker.kill("SIGKILL");
			expect(await exited).toEqual([null, "SIGKILL"]);
			await request({ type: "restart", activeSessionId: rootSession.activeSessionId });
			expect(await acked.promise).toBeGreaterThan(1);
			expect(entriesFor(rootSession.sessionPath, receipt.cotalId)).toHaveLength(1);
		});

		it("keeps broker custody when controlled restart interrupts an admitted input", async () => {
			const receipt = await source.send("sender", sourceOwner, "target", "paused", { canWait: true });
			await reached.promise;
			await request({ type: "kill", activeSessionId: rootSession.activeSessionId });
			expect(JSON.parse(readFileSync(`${rootSession.sessionPath}.held-inputs.json`, "utf8"))).toEqual([]);
			await request({ type: "create", cwd: root, sessionPath: rootSession.sessionPath });
			expect(await acked.promise).toBeGreaterThan(1);
			expect(entriesFor(rootSession.sessionPath, receipt.cotalId)).toHaveLength(1);
		});
	});

	it("keeps new workers native until the supervisor itself restarts", async () => {
		const config = readFileSync(join(meshRoot, "mesh.json"), "utf8");
		rmSync(join(meshRoot, "mesh.json"));
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		await configureLocalModel();
		let stop = await startSupervisorFixture();
		const start = vi.spyOn(CotalEndpoint.prototype, "start");
		const native = await request({ type: "list", status: true });
		expect(native).toMatchObject({
			agentMessageTransport: "native",
			notice: expect.stringContaining("configuration"),
		});
		writeFileSync(join(meshRoot, "mesh.json"), config);
		const worker = await request({ type: "create", cwd: root, name: "native-worker" });
		expect(worker).toMatchObject({ state: "running" });
		expect(start).not.toHaveBeenCalled();
		expect(await request({ type: "list", status: true })).toMatchObject({ agentMessageTransport: "native" });
		await stop();
		stop = await startSupervisorFixture();
		expect(await request({ type: "list", status: true })).toMatchObject({ agentMessageTransport: "cotal" });
		await stop();
	});

	it("never republishes after a lost publish acknowledgment, including after supervisor replacement", async () => {
		const sender = createMesh("sender-before-restart");
		const receiver = createMesh("recipient");
		const source = session("a");
		const owner = {};
		const delivered = Promise.withResolvers<void>();
		const handoff = vi.fn(async () => delivered.resolve());
		await sender.register(source, owner, receiveNothing);
		await receiver.register(session("b"), {}, handoff);
		const unicast = CotalEndpoint.prototype.unicastAttributed;
		const publish = vi.spyOn(CotalEndpoint.prototype, "unicastAttributed").mockImplementationOnce(async function (
			this: CotalEndpoint,
			...args
		) {
			await unicast.apply(this, args);
			throw new Error("publish acknowledgment lost");
		});
		await expect(sender.send("a", owner, "b", "sent once", {})).rejects.toMatchObject({
			code: "command_result_uncertain",
		});
		await delivered.promise;
		await sender.close();
		const restarted = createMesh("sender-after-restart");
		await restarted.register(source, owner, receiveNothing);
		expect(publish).toHaveBeenCalledTimes(1);
		expect(handoff).toHaveBeenCalledTimes(1);
	});

	it("uses deterministic Cotal scheduling for siblings, unmarked messages, replies and both parent-child directions", async () => {
		const mesh = createMesh("family");
		const owner = {};
		const parent = session("parent");
		const child = session("child", "child", parent.path);
		const sibling = session("sibling");
		const modes = new Map<string, string>();
		const received = Promise.withResolvers<void>();
		const receive = async (message: { message: string }, _id: string, mode: string) => {
			modes.set(message.message, mode);
			if (modes.size === 5) received.resolve();
		};
		await mesh.register(parent, owner, receive);
		await mesh.register(child, owner, receive);
		await mesh.register(sibling, owner, receive);
		const { origin, requests } = trackSendRequests();
		const family = familyMessageHostHandlers(
			() => ({ kind: "local", cwd: root, endpoint: parent.endpoint }),
			async () => [{ kind: "local", cwd: root, endpoint: sibling.endpoint, relationship: "sibling" }],
			(target, message, scheduling) => mesh.send("parent", owner, target, message, scheduling),
		)["agent_message.send"]!;
		const receipt = await origin.run("sibling", () =>
			family({ receiver_role: "sibling", receiver_name: "sibling", message: "sibling", can_wait: true }),
		);
		expect(receipt).toMatchObject({ deliveryStatus: "stored" });
		await origin.run("unmarked", () => mesh.send("parent", owner, "sibling", "unmarked", {}));
		await origin.run("reply", () =>
			mesh.send("parent", owner, "sibling", "reply", { canWait: true, replyTo: "abc" }),
		);
		await origin.run("parent", () => mesh.send("parent", owner, "child", "from parent", { canWait: true }));
		await origin.run("child", () => mesh.send("child", owner, "parent", "from child", { canWait: true }));
		await received.promise;
		expect(modes).toEqual(
			new Map([
				["sibling", "follow_up"],
				["unmarked", "steer"],
				["reply", "steer"],
				["from parent", "steer"],
				["from child", "steer"],
			]),
		);
		expect(requests).toEqual([]);
	});

	it("holds a Cotal sibling follow-up through the active turn and acks its durable entry once", async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		const turn = await configureLocalModel("hold active turn");
		const modelRuntime = await ModelRuntime.create();
		const path = join(root, "target.jsonl");
		const target = await openHostedSession({
			descriptor: { activeSessionId: "target", cwd: root, sessionPath: path, name: "target" },
			modelRuntime,
			agentDir: root,
			create: { depth: 0 },
		});
		cleanups.push(() => target.close("restart"));
		const mesh = createMesh("hold");
		const owner = {};
		const source = session("source");
		const offered = Promise.withResolvers<void>();
		const acks: string[][] = [];
		const acked = Promise.withResolvers<void>();
		const on = CotalEndpoint.prototype.on;
		vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, handler) {
			if (name !== "message") return on.call(this, name, handler);
			return on.call(this, name, (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
				handler(
					msg,
					{
						...delivery,
						ack() {
							acks.push(entriesFor(path, msg.id));
							delivery.ack();
							acked.resolve();
						},
					},
					meta,
				);
			});
		});
		await mesh.register(source, owner, receiveNothing);
		await mesh.register({ path, endpoint: target.current().endpoint }, owner, async (delivery, id, mode) => {
			const pending = deliverCotalMessage(target, target.current().endpoint, delivery, id, mode);
			offered.resolve();
			await pending;
		});
		const { origin, requests } = trackSendRequests();
		const active = target.session.prompt("hold active turn");
		try {
			await turn.held;
			const receipt = await origin.run("busy recipient sibling", () =>
				mesh.send("source", owner, "target", "follow after", { canWait: true }),
			);
			await offered.promise;
			await target.inputController.drain("turn_end");
			expect(entriesFor(path, receipt.cotalId)).toEqual([]);
			expect(acks).toEqual([]);
			turn.release();
			await acked.promise;
			await active;
			await target.inputController.waitForIdle();
			expect(entriesFor(path, receipt.cotalId)).toHaveLength(1);
			expect(acks).toEqual([entriesFor(path, receipt.cotalId)]);
			expect(JSON.parse(acks[0]![0]!).details.deliveryMode).toBe("follow_up");
			expect(requests).toEqual([]);
		} finally {
			turn.release();
			await active;
		}
	});

	it("shares one 30-second deadline between reconnect and a pending publish", async () => {
		const mesh = createMesh("deadline");
		const owner = {};
		const start = CotalEndpoint.prototype.start;
		let sender: CotalEndpoint | undefined;
		vi.spyOn(CotalEndpoint.prototype, "start").mockImplementation(function (this: CotalEndpoint) {
			if (this.card.name === "a") sender = this;
			return start.call(this);
		});
		await mesh.register(session("a"), owner, receiveNothing);
		await mesh.register(session("b"), owner, receiveNothing);
		if (!sender) throw new Error("No session endpoint");
		const publish = Promise.withResolvers<Awaited<ReturnType<CotalEndpoint["unicastAttributed"]>>>();
		void publish.promise.catch(() => {});
		const called = vi.spyOn(sender, "unicastAttributed").mockReturnValueOnce(publish.promise);
		const failed = vi.fn();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		sender.emit("connection", { connected: false });
		const pending = mesh.send("a", owner, "b", "hello", {}).catch(failed);
		try {
			await vi.advanceTimersByTimeAsync(8_000);
			expect(called).not.toHaveBeenCalled();
			sender.emit("connection", { connected: true });
			await vi.advanceTimersByTimeAsync(21_999);
			expect(failed).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(called).toHaveBeenCalledTimes(1);
			expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "command_result_uncertain" }));
		} finally {
			publish.reject(new Error("fixture stopped"));
			await pending;
			vi.useRealTimers();
		}
	});

	it("aborts a parked enrollment before removing only the deleted child's inbox", async () => {
		const mesh = createMesh("deletion");
		const owner = {};
		const child = session("retire", "retire", join(root, "parent.jsonl"));
		await mesh.register(session("keep"), owner, receiveNothing);
		const start = CotalEndpoint.prototype.start;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(CotalEndpoint.prototype, "start").mockImplementation(async function (this: CotalEndpoint) {
			if (this.card.name === "retire") {
				entered.resolve();
				await release.promise;
			}
			await start.call(this);
		});
		const opening = mesh.register(child, owner, receiveNothing);
		await entered.promise;
		const keep = join(meshRoot, "enrollments", "keep.json");
		const record = join(meshRoot, "enrollments", "retire.json");
		const { identity, lifecycleUid } = JSON.parse(readFileSync(record, "utf8"));
		const malformed = join(meshRoot, "enrollments", "bad name.json");
		writeFileSync(malformed, "{", { mode: 0o600 });
		try {
			await mesh.delete("retire", child.path);
			await mesh.delete("retire", join(root, "stale-copy.jsonl"));
			expect(existsSync(record)).toBe(true);
			rmSync(child.path);
			const deletion = mesh.delete("retire", child.path);
			release.resolve();
			await Promise.all([opening, deletion]);
			await expect(brokerInbox(server, auth, identity.id, lifecycleUid)).rejects.toThrow(/consumer not found/i);
			expect(existsSync(record)).toBe(false);
			expect(existsSync(join(meshRoot, "directory", "retire.json"))).toBe(false);
			expect(existsSync(keep)).toBe(true);
			expect(existsSync(malformed)).toBe(true);
			const released = acquireSessionLease(record);
			released.release();
		} finally {
			release.resolve();
			await opening;
		}
	});

	it("waits for a concurrent name claim during enrollment", async () => {
		const mesh = createMesh("names-contention");
		const owner = {};
		const deliver = Promise.withResolvers<void>();
		await mesh.register(session("receiver"), owner, async () => deliver.resolve());
		const blocked = Promise.withResolvers<void>();
		const schedule = globalThis.setTimeout;
		const lock = acquireSessionLease(join(meshRoot, "names"));
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((run, ms, ...args) => {
			if (ms === 10) blocked.resolve();
			return schedule(run, ms, ...args);
		});
		const registered = mesh.register(session("sender"), owner, receiveNothing);
		try {
			expect(await Promise.race([registered.then(() => "registered"), blocked.promise.then(() => "blocked")])).toBe(
				"blocked",
			);
		} finally {
			lock.release();
			timer.mockRestore();
			await registered;
		}
		await expect(mesh.send("sender", owner, "receiver", "message", {})).resolves.toMatchObject({
			deliveryStatus: "stored",
		});
		await deliver.promise;
	});

	it.each([
		["non-text part", { parts: [{ kind: "image" }] }],
		["empty text", { parts: [{ kind: "text", text: " " }] }],
		["overlong text", { parts: [{ kind: "text", text: "x".repeat(16_385) }] }],
		["bad reply", { replyTo: "!!" }],
		["bad ID", { id: "!!" }],
	])("records and acknowledges a permanent rejection: %s", async (_, patch) => {
		const mesh = createMesh("reject-invalid");
		const owner = {};
		const on = CotalEndpoint.prototype.on;
		const events: string[] = [];
		let rejectedLog = "";
		let expectedIds: string[] = [];
		const marked = Promise.withResolvers<void>();
		vi.spyOn(console, "warn").mockImplementation((line) => {
			if (String(line).startsWith("Rejected mesh delivery")) {
				events.push("record");
				rejectedLog = String(line);
			}
		});
		vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, listener) {
			if (name !== "message") return on.call(this, name, listener);
			return on.call(this, name, (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
				const invalid = { ...msg, ...patch };
				expectedIds = [invalid.id, invalid.from.id, "receiver"];
				listener(
					invalid,
					{
						...delivery,
						ack() {
							events.push("ack");
							delivery.ack();
						},
					},
					meta,
				);
				// The validator and immediate permanent disposition are synchronous at this seam.
				marked.resolve();
			});
		});
		const handoff = vi.fn(receiveNothing);
		await mesh.register(session("source"), owner, receiveNothing);
		await mesh.register(session("receiver"), owner, handoff);
		await mesh.send("source", owner, "receiver", "invalid after ingress", {});
		await marked.promise;
		expect(events).toEqual(["record", "ack"]);
		for (const id of expectedIds) expect(rejectedLog).toContain(JSON.stringify(id));
		expect(handoff).not.toHaveBeenCalled();
	});

	it("skips a deleted root's stale name and parses only header and name entries", async () => {
		const mesh = createMesh("stale-names");
		const owner = {};
		const old = session("old", "shared");
		await mesh.register(old, owner, receiveNothing);
		await mesh.remove("old", owner);
		rmSync(old.path);
		const fresh = session("fresh", "shared");
		const longMessage = JSON.stringify({ type: "message", message: "a".repeat(40_000) });
		writeFileSync(fresh.path, `${longMessage}\n`, { flag: "a" });
		const parse = JSON.parse;
		const parsedMessage = vi.fn();
		vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
			if (text === longMessage) parsedMessage();
			return parse(text, reviver);
		});
		await mesh.register(session("sender"), owner, receiveNothing);
		const received = Promise.withResolvers<void>();
		await mesh.register(fresh, owner, async () => received.resolve());
		await expect(mesh.send("sender", owner, "shared", "message", {})).resolves.toMatchObject({
			target: { sessionId: "fresh" },
		});
		await received.promise;
		expect(parsedMessage).not.toHaveBeenCalled();
	});

	it("enrolls a pre-existing conflicting session by ID without admitting the conflicting name", async () => {
		const mesh = createMesh("legacy-names");
		const owner = {};
		const legacy = session("legacy", "Shared", join(root, "parent.jsonl"));
		const routed: string[] = [];
		const received = Promise.withResolvers<void>();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await mesh.register(session("holder", "shared"), owner, async () => {
			routed.push("holder");
			received.resolve();
		});
		await mesh.register(legacy, owner, async () => {
			routed.push("legacy");
		});
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("only by ID"));
		await expect(mesh.send("legacy", owner, "shared", "by name", {})).resolves.toMatchObject({
			target: { sessionId: "holder" },
		});
		await received.promise;
		await expect(mesh.send("holder", owner, "legacy", "by ID", {})).resolves.toMatchObject({
			target: { sessionId: "legacy" },
		});
		expect(routed[0]).toBe("holder");
	});

	it("retries enrollment on the next send after the names-lease wait expires", async () => {
		const mesh = createMesh("names-late-release");
		const owner = {};
		const deliver = Promise.withResolvers<void>();
		await mesh.register(session("receiver"), owner, async () => deliver.resolve());
		const lock = acquireSessionLease(join(meshRoot, "names"));
		const schedule = globalThis.setTimeout;
		let waits = 0;
		// Exercise all 100 attempts without spending the test budget on real timer delays.
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((run, ms, ...args) => {
			if (ms !== 10) return schedule(run, ms, ...args);
			waits++;
			return setImmediate(run, ...args) as unknown as NodeJS.Timeout;
		});
		try {
			await mesh.register(session("sender"), owner, receiveNothing);
			expect(waits).toBe(99);
			expect(existsSync(join(meshRoot, "directory", "sender.json"))).toBe(false);
		} finally {
			timer.mockRestore();
			lock.release();
		}
		await expect(mesh.send("sender", owner, "receiver", "message", {})).resolves.toMatchObject({
			deliveryStatus: "stored",
		});
		await deliver.promise;
	});

	it("does not reread an unchanged transcript on a second name lookup", async () => {
		const mesh = createMesh("name-cache");
		const owner = {};
		const target = session("receiver", "first");
		await mesh.register(session("sender"), owner, receiveNothing);
		await mesh.register(target, owner, async () => {});
		writeFileSync(target.path, '{"type":"session_info","name":"renamed"}\n', { flag: "a" });
		const read = vi.spyOn(fs, "readFileSync");
		syncBuiltinESMExports();
		try {
			await mesh.send("sender", owner, "renamed", "first lookup", {});
			expect(read.mock.calls.filter(([path]) => path === target.path)).toHaveLength(1);
			await mesh.send("sender", owner, "renamed", "second lookup", {});
			expect(read.mock.calls.filter(([path]) => path === target.path)).toHaveLength(1);
		} finally {
			read.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("refuses a new conflicting name instead of enrolling it by ID", async () => {
		const mesh = createMesh("new-name-conflict");
		const owner = {};
		await mesh.register(session("holder", "shared"), owner, receiveNothing);
		await mesh.register({ ...session("created", "Shared"), creating: true }, owner, receiveNothing);
		expect(mesh.reason).toContain("session_name_in_use");
		await expect(mesh.send("created", owner, "holder", "must not store", {})).rejects.toMatchObject({
			code: "mesh_not_stored",
		});
	});

	it("restores a stopped root before admitting a broker message queued while it was down", async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		const model = await configureLocalModel();
		const mesh = createMesh("reopening-worker");
		const owner = {};
		const target = session("reopen");
		await mesh.register(session("sender"), owner, receiveNothing);
		await mesh.register(target, owner, receiveNothing);
		await mesh.remove("reopen", owner);
		const heldPath = `${target.path}.held-inputs.json`;
		writeFileSync(
			heldPath,
			JSON.stringify([
				{ kind: "local", paused: true, id: "held", input: { type: "user", text: "parked", behavior: "prompt" } },
			]),
		);
		const receipt = await mesh.send("sender", owner, "reopen", "must stay queued", {});
		const offered = Promise.withResolvers<void>();
		const admitted = Promise.withResolvers<void>();
		const order: string[] = [];
		const recover = DaemonInput.prototype.recover;
		vi.spyOn(DaemonInput.prototype, "recover").mockImplementation(function (this: DaemonInput, lease) {
			const result = recover.call(this, lease);
			order.push("recovered");
			return result;
		});
		const admit = DaemonInput.prototype.admitCotal;
		vi.spyOn(DaemonInput.prototype, "admitCotal").mockImplementation(function (this: DaemonInput, message, behavior) {
			const result = admit.call(this, message, behavior);
			order.push("admitted");
			admitted.resolve();
			return result;
		});
		const channel = new EventEmitter();
		const port = Object.assign(channel, {
			connected: true,
			send(frame: WorkerOutbound, flushed: (error?: Error | null) => void) {
				flushed();
				if (frame.type === "mesh_register") {
					void (async () => {
						await mesh.register(frame.session, owner, async (delivery, cotalId, mode) => {
							channel.emit("message", {
								id: "delivery",
								command: { type: "mesh_deliver", sessionId: "reopen", delivery, cotalId, mode },
							});
							offered.resolve();
							await checkedReply(channel, "delivery");
						});
						await offered.promise;
						channel.emit("message", {
							type: "family_result",
							reply: { success: true, id: frame.id, data: undefined },
						});
					})();
				} else if (frame.type === "mesh_close") {
					void mesh.remove(frame.sessionId, owner).then(() =>
						channel.emit("message", {
							type: "family_result",
							reply: { success: true, id: frame.id, data: undefined },
						}),
					);
				} else channel.emit("reply", frame);
				return true;
			},
		});
		const running = serveWorker(port);
		try {
			const open = checkedReply(channel, "open");
			channel.emit("message", {
				id: "open",
				command: {
					type: "open",
					create: false,
					mesh: { root: meshRoot },
					descriptor: { activeSessionId: "reopen", sessionPath: target.path, cwd: root },
				},
			});
			await open;
			await admitted.promise;
			expect(order).toEqual(["recovered", "admitted"]);
			expect(entriesFor(target.path, receipt.cotalId)).toEqual([]);
			const closed = checkedReply(channel, "close");
			channel.emit("message", { id: "close", command: { type: "close" } });
			await closed;
			expect(JSON.parse(readFileSync(heldPath, "utf8"))).toEqual([
				expect.objectContaining({ id: "held", paused: true }),
			]);
			expect(model.requests).toEqual([]);
		} finally {
			port.connected = false;
			channel.emit("disconnect");
			await running;
		}
	});

	it("skips a peer with unreadable enrollment during an unrelated name lookup", async () => {
		const mesh = createMesh("unreadable-directory");
		const owner = {};
		await mesh.register(session("sender"), owner, receiveNothing);
		await mesh.register(session("broken"), owner, receiveNothing);
		await mesh.register(session("target", "correct name"), owner, async () => {});
		chmodSync(join(meshRoot, "enrollments", "broken.json"), 0o644);
		await expect(mesh.send("sender", owner, "correct name", "healthy", {})).resolves.toMatchObject({
			deliveryStatus: "stored",
		});
	});

	it("acknowledges a delivered DM when sender enrollment cannot enrich its label", async () => {
		const mesh = createMesh("unreadable-sender");
		const owner = {};
		const source = session("sender");
		const arrived = Promise.withResolvers<void>();
		const ack = Promise.withResolvers<void>();
		const on = CotalEndpoint.prototype.on;
		vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, listener) {
			if (name !== "message") return on.call(this, name, listener);
			return on.call(this, name, (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
				chmodSync(join(meshRoot, "enrollments", "sender.json"), 0o644);
				listener(
					msg,
					{
						...delivery,
						ack() {
							delivery.ack();
							ack.resolve();
						},
					},
					meta,
				);
				arrived.resolve();
			});
		});
		const handoff = vi.fn(async () => {});
		await mesh.register(source, owner, receiveNothing);
		await mesh.register(session("target"), owner, handoff);
		await mesh.send("sender", owner, "target", "message", {});
		await arrived.promise;
		expect(handoff).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ fromRelationship: undefined }),
			expect.any(String),
			"steer",
		);
		await ack.promise;
	});

	it("labels only distinct same-parent or same-daemon roots as siblings", async () => {
		const local = createMesh("local");
		const remote = createMesh("remote");
		const owner = {};
		const observed = new Map<string, string | undefined>();
		const done = Promise.withResolvers<void>();
		const receive = async (entry: { message: string; fromRelationship?: string }) => {
			observed.set(entry.message, entry.fromRelationship);
			if (observed.size === 5) done.resolve();
		};
		for (const [mesh, ctx] of [
			[local, session("target")],
			[local, session("sibling")],
			[remote, session("remote")],
			[local, session("child-a", "child-a", join(root, "parent-a.jsonl"))],
			[local, session("child-b", "child-b", join(root, "parent-a.jsonl"))],
			[local, session("cousin", "cousin", join(root, "parent-b.jsonl"))],
		] as const)
			await mesh.register(ctx, owner, receive);
		await local.send("sibling", owner, "target", "same daemon", {});
		await remote.send("remote", owner, "target", "different daemon", {});
		await local.send("target", owner, "target", "itself", {});
		await local.send("child-a", owner, "child-b", "same parent", {});
		await local.send("cousin", owner, "child-b", "different parent", {});
		await done.promise;
		expect(observed).toEqual(
			new Map([
				["same daemon", "sibling"],
				["different daemon", undefined],
				["itself", undefined],
				["same parent", "sibling"],
				["different parent", undefined],
			]),
		);
	});

	it("retains the failure for an untrusted signer and does not retry enrollment on a send", async () => {
		configure(await createSpaceAuth("prime"), server);
		const mesh = createMesh("bad-auth");
		const start = vi.spyOn(CotalEndpoint.prototype, "start");
		const owner = {};
		await mesh.register(session("a"), owner, receiveNothing);
		expect(mesh.reason).toMatch(/authorization|authentication/i);
		await expect(mesh.send("a", owner, "b", "hello", {})).rejects.toMatchObject({ code: "mesh_not_stored" });
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("retries only a refused claim and takes custody after that claim is released", async () => {
		const mesh = createMesh("trying");
		const receiver = createMesh("target");
		const owner = {};
		const delivered = Promise.withResolvers<void>();
		const claim = acquireSessionLease(join(meshRoot, "enrollments", "a.json"));
		cleanups.push(() => claim.release());
		await mesh.register(session("a"), owner, receiveNothing);
		await expect(mesh.send("a", owner, "b", "not stored", {})).rejects.toThrow("claimed by another daemon");
		claim.release();
		await receiver.register(session("b"), {}, async () => delivered.resolve());
		await expect(mesh.send("a", owner, "b", "stored", {})).resolves.toMatchObject({ deliveryStatus: "stored" });
		await delivered.promise;
	});

	it("rejects root and same-parent name conflicts but permits different parents", async () => {
		const mesh = createMesh("names");
		const one = session("one", "Shared", join(root, "p1.jsonl"));
		await mesh.register(one, {}, receiveNothing);
		const writes = vi.fn();
		expect(() => withMeshName(meshRoot, { sessionId: "root", depth: 0 }, "shared", writes)).toThrow("already used");
		expect(() =>
			withMeshName(meshRoot, { sessionId: "child", depth: 1, parent: join(root, "p1.jsonl") }, "SHARED", writes),
		).toThrow("already used");
		withMeshName(meshRoot, { sessionId: "child", depth: 1, parent: join(root, "p2.jsonl") }, "shared", writes);
		expect(writes).toHaveBeenCalledTimes(1);
		expect(readFileSync(one.path, "utf8")).toContain('"name":"Shared"');
	});
});

function trackSendRequests() {
	const origin = new AsyncLocalStorage<string>();
	const requests: { send: string; model: string }[] = [];
	for (const owner of [
		ModelRuntime.prototype,
		Object.getPrototypeOf(createModels()) as Pick<ModelRuntime, "stream" | "streamSimple">,
	]) {
		const stream = owner.stream;
		const simple = owner.streamSimple;
		vi.spyOn(owner, "stream").mockImplementation(function (this: ModelRuntime, model, context, options) {
			const send = origin.getStore();
			if (send) requests.push({ send, model: model.id });
			return stream.call(this, model, context, options);
		});
		vi.spyOn(owner, "streamSimple").mockImplementation(function (this: ModelRuntime, model, context, options) {
			const send = origin.getStore();
			if (send) requests.push({ send, model: model.id });
			return simple.call(this, model, context, options);
		});
	}
	const stream = compat.stream;
	const simple = compat.streamSimple;
	vi.spyOn(compat, "stream").mockImplementation((model, context, options) => {
		const send = origin.getStore();
		if (send) requests.push({ send, model: model.id });
		return stream(model, context, options);
	});
	vi.spyOn(compat, "streamSimple").mockImplementation((model, context, options) => {
		const send = origin.getStore();
		if (send) requests.push({ send, model: model.id });
		return simple(model, context, options);
	});
	return { origin, requests };
}

it("traps a synthetic send-origin request on the other model route", async () => {
	const { origin, requests } = trackSendRequests();
	const faux = fauxProvider({ provider: "faux-cotal", models: [{ id: "recipient" }, { id: "other" }] });
	const runtime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: join(root, "models.json"),
	});
	runtime.registerNativeProvider(faux.provider);
	faux.setResponses([fauxAssistantMessage("ok")]);
	const other = faux.getModel("other");
	if (!other) throw new Error("Synthetic route is unavailable");
	await origin.run("synthetic send", () => runtime.stream(other, { messages: [] }).result());
	expect(requests).toContainEqual({ send: "synthetic send", model: "other" });
});

it("persists a broker follow-up after turn settlement and does not put broker work in held inputs", async () => {
	const input = new DaemonInput();
	const target = session("held");
	const lease = acquireSessionLease(target.path);
	cleanups.push(() => lease.release());
	const injected: SessionInput[] = [];
	const ran: SessionInput[] = [];
	let busy = true;
	input.bind({
		busy: () => busy,
		transcript: () => [],
		append: vi.fn(),
		async run(inputs) {
			for (const item of inputs) {
				ran.push(item);
				input.delivered(item);
			}
			return true;
		},
		async inject(inputs) {
			injected.push(...inputs);
		},
	});
	const message = { customType: "agent_message", content: "follow", display: true, details: { cotalId: "held" } };
	const follows = input.admitCotal(message, "followUp");
	const local = input.admit({ type: "user", text: "local retained", behavior: "followUp" });
	input.hold(lease);
	const held = JSON.parse(readFileSync(`${lease.sessionPath}.held-inputs.json`, "utf8"));
	expect(held).toEqual([expect.objectContaining({ input: expect.objectContaining({ text: "local retained" }) })]);
	await input.drain("turn_end");
	expect(injected).toEqual([]);
	expect(ran).toEqual([]);
	busy = false;
	await input.drain("settled");
	await follows;
	await local.completed;
	expect(ran).toHaveLength(2);
	expect(ran[0]).toMatchObject({ type: "custom", behavior: "followUp", message });
});

it("refuses a broker persistence confirmation if controlled stop interrupts it", async () => {
	const input = new DaemonInput();
	const target = session("closed");
	const lease = acquireSessionLease(target.path);
	cleanups.push(() => lease.release());
	input.bind({ busy: () => true, transcript: () => [], append: vi.fn(), run: vi.fn(), inject: vi.fn() });
	const pending = input.admitCotal({ customType: "agent_message", content: "parked", display: true }, "followUp");
	input.suspend("restart");
	await expect(pending).rejects.toThrow("Session disposed");
	input.hold(lease);
	expect(JSON.parse(readFileSync(`${lease.sessionPath}.held-inputs.json`, "utf8"))).toEqual([]);
});

async function configureLocalModel(hold?: string, cell?: string) {
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const requests: string[] = [];
	const server = createModelServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const last = JSON.parse(body).messages.at(-1)?.content;
		const prompt = typeof last === "string" ? last : last?.[0]?.text;
		requests.push(prompt);
		if (hold !== undefined && prompt === hold) {
			held.resolve();
			await release.promise;
		}
		if (!res.destroyed) {
			res.setHeader("content-type", "text/event-stream");
			const chunk = {
				id: "local",
				object: "chat.completion.chunk",
				model: "echo",
				choices: [
					{
						index: 0,
						...(cell && prompt === "send while refused"
							? {
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "call_send",
												type: "function",
												function: { name: "ipython", arguments: JSON.stringify({ code: cell }) },
											},
										],
									},
									finish_reason: "tool_calls",
								}
							: { delta: { content: "ack" }, finish_reason: "stop" }),
					},
				],
			};
			res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const { port } = server.address() as AddressInfo;
	writeFileSync(
		join(root, "models.json"),
		JSON.stringify({
			providers: {
				local: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					apiKey: "faux",
					models: [{ id: "echo" }],
				},
			},
		}),
	);
	writeFileSync(
		join(root, "settings.json"),
		JSON.stringify({
			defaultProvider: "local",
			defaultModel: "echo",
			retry: { enabled: false, provider: { maxRetries: 0 } },
			cacheWarming: "off",
		}),
	);
	return { held: held.promise, release: release.resolve, requests };
}

function workerScript(mode: "before" | "after" | "stop") {
	return `import { serveWorker } from ${JSON.stringify(new URL("../../dist/daemon/worker.js", import.meta.url).href)};
import { DaemonStorage } from ${JSON.stringify(new URL("../../dist/daemon/storage.js", import.meta.url).href)};
import { DaemonInput } from ${JSON.stringify(new URL("../../dist/daemon/input.js", import.meta.url).href)};
const mode = ${JSON.stringify(mode)};
if (mode === "stop") {
  const admit = DaemonInput.prototype.admitCotal;
  DaemonInput.prototype.admitCotal = function (...args) {
    this.suspend("user-stop");
    const pending = admit.apply(this, args);
    process.send({ testBoundary: true });
    return pending;
  };
} else {
  const append = DaemonStorage.prototype.append;
  DaemonStorage.prototype.append = function (path, entry) {
    if (entry.type !== "custom_message" || entry.customType !== "agent_message") return append.call(this, path, entry);
    if (mode === "after") append.call(this, path, entry);
    process.send({ testBoundary: true });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
}
await serveWorker(process);
process.exit(0);`;
}

async function setBrokerAckWait(server: string, auth: SpaceAuth, sessionId: string) {
	const { identity, lifecycleUid } = JSON.parse(
		readFileSync(join(meshRoot, "enrollments", `${sessionId}.json`), "utf8"),
	);
	const creds = await mintCreds(auth, newIdentity(), "provisioner");
	const nc = await connect({ servers: server, ...standaloneConnectOpts({ creds, tls: false }) });
	try {
		const manager = await jetstreamManager(nc);
		await manager.consumers.update(dmStream(auth.space), dmDurable("local", identity.id, lifecycleUid), {
			ack_wait: 500_000_000,
		});
	} finally {
		await nc.close();
	}
}

function entriesFor(path: string, cotalId: string | undefined): string[] {
	if (!cotalId) throw new Error("Cotal receipt needs a broker ID");
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.filter((line) => {
			const entry = JSON.parse(line);
			return entry.type === "custom_message" && entry.details?.cotalId === cotalId;
		});
}

async function startSupervisorFixture(inspectReply?: (frame: WorkerInbound) => void) {
	const ready = Promise.withResolvers<void>();
	const running = supervise(
		() => {
			const child = fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				execArgv: [],
			});
			if (inspectReply) {
				const send = child.send.bind(child);
				child.send = ((frame: WorkerInbound, done: (error: Error | null) => void) => {
					inspectReply(frame);
					return send(frame, done);
				}) as ChildProcess["send"];
			}
			return child;
		},
		() => ready.resolve(),
	);
	let active = true;
	const stop = async () => {
		if (!active) return;
		active = false;
		await request({ type: "shutdown" });
		await running;
	};
	await Promise.race([running, ready.promise]);
	cleanups.push(stop);
	return stop;
}

async function brokerInbox(server: string, auth: SpaceAuth, identity: string, lifecycleUid: string) {
	const creds = await mintCreds(auth, newIdentity(), "provisioner");
	const nc = await connect({ servers: server, ...standaloneConnectOpts({ creds, tls: false }) });
	try {
		const manager = await jetstreamManager(nc);
		return await manager.consumers.info(dmStream(auth.space), dmDurable("local", identity, lifecycleUid));
	} finally {
		await nc.close();
	}
}

describe("refused mesh in a real worker", () => {
	let refusalCodes: string[];
	let parent: { activeSessionId: string; sessionPath: string };
	beforeEach(async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		vi.stubEnv(
			`${ENV_PREFIX}_KERNEL_VENV`,
			process.env[`${ENV_PREFIX}_KERNEL_VENV`] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)),
		);
		configure(await createSpaceAuth("prime"), `nats://127.0.0.1:${await reserveLoopback()}`);
		writeFileSync(join(meshRoot, "signer.json"), "{}", { mode: 0o600 });
		await configureLocalModel(
			undefined,
			`await rlm.spawn("child work", name="target")
await agent_message.send("must not arrive", receiver_role="child", receiver_name="target")`,
		);
		refusalCodes = [];
		await startSupervisorFixture((frame) => {
			if (frame.type === "family_result" && !frame.reply.success) refusalCodes.push(frame.reply.code);
		});
		parent = (await request({ type: "create", cwd: root, name: "parent" })) as typeof parent;
		bodyAt = performance.now();
	});
	it("does not fall back to native delivery for a local child", async () => {
		await request({ type: "prompt", activeSessionId: parent.activeSessionId, message: "send while refused" });
		await request({ type: "wait_for_idle", activeSessionId: parent.activeSessionId });
		const records = readChildLedger(parent.sessionPath);
		expect(records).toHaveLength(1);
		expect(refusalCodes).toEqual(["mesh_not_stored"]);
		expect(readFileSync(parent.sessionPath, "utf8")).toContain("Message was not stored");
		expect(readFileSync(childSessionPath(parent.sessionPath, records[0]!.id), "utf8")).not.toContain(
			'"customType":"agent_message"',
		);
	});
});

it("preserves exact-case native selection of siblings", async () => {
	const me = { kind: "local" as const, cwd: root, endpoint: session("source").endpoint };
	const lower = vi.fn();
	const upper = vi.fn();
	const handlers = familyMessageHostHandlers(
		() => me,
		async () => [
			{
				kind: "remote",
				relationship: "sibling",
				active: true,
				cwd: root,
				endpoint: session("lower", "worker").endpoint,
				send: lower,
			},
			{
				kind: "remote",
				relationship: "sibling",
				active: true,
				cwd: root,
				endpoint: session("upper", "Worker").endpoint,
				send: upper,
			},
		],
	);
	await handlers["agent_message.send"]!({ message: "only lower", receiver_role: "sibling", receiver_name: "worker" });
	expect(lower).toHaveBeenCalledOnce();
	expect(upper).not.toHaveBeenCalled();
});

it("waits for a local child to finish opening before sending through Cotal", async () => {
	const parent = { kind: "local" as const, cwd: root, endpoint: session("parent").endpoint };
	const childPath = join(root, "child.jsonl");
	const faux = fauxProvider({ provider: "faux-cotal-opening", models: [{ id: "echo" }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: join(root, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const runtime = await openHostedSession({
		descriptor: { activeSessionId: "child", cwd: root, sessionPath: childPath, name: "child" },
		modelRuntime,
		agentDir: root,
		create: { depth: 1 },
		selection: { model: faux.getModel() },
	});
	cleanups.push(() => runtime.close("restart"));
	const opening = Promise.withResolvers<typeof runtime>();
	const waiting = Promise.withResolvers<void>();
	const send = vi.fn();
	const handlers = familyMessageHostHandlers(
		() => parent,
		async () => [
			{
				kind: "local",
				relationship: "child",
				cwd: root,
				endpoint: runtime.current().endpoint,
				awaitRuntime: async () => {
					waiting.resolve();
					return opening.promise;
				},
			},
		],
		send,
	);
	const sending = handlers["agent_message.send"]!({ message: "wait", receiver_role: "child", receiver_name: "child" });
	try {
		expect(await Promise.race([waiting.promise.then(() => "waiting"), sending.then(() => "sent")])).toBe("waiting");
		expect(send).not.toHaveBeenCalled();
	} finally {
		opening.resolve(runtime);
		await sending;
	}
	expect(send).toHaveBeenCalledExactlyOnceWith("child", "wait", {});
});

it("waits out a held names lease when creating a named hosted session", async () => {
	const faux = fauxProvider({ provider: "faux-named-open", models: [{ id: "echo" }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: join(root, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const lock = acquireSessionLease(join(meshRoot, "names"));
	const wait = vi.spyOn(Atomics, "wait").mockImplementationOnce(() => {
		lock.release();
		return "ok";
	});
	try {
		const hosted = await openHostedSession({
			descriptor: { activeSessionId: "named", sessionPath: join(root, "named.jsonl"), name: "named", cwd: root },
			agentDir: root,
			modelRuntime,
			create: { depth: 0 },
			selection: { model: faux.getModel() },
			mesh: { root: meshRoot, register: vi.fn(), close: vi.fn(), delete: vi.fn(), send: vi.fn() },
		});
		cleanups.push(() => hosted.close("restart"));
		expect(wait).toHaveBeenCalledWith(expect.any(Int32Array), 0, 0, 10);
		expect(hosted.session.sessionName).toBe("named");
	} finally {
		lock.release();
		wait.mockRestore();
	}
});

function checkedReply(channel: EventEmitter, id: string): Promise<void> {
	return new Promise((resolve, reject) => {
		function reply(frame: WorkerOutbound) {
			if (frame.id !== id || frame.type !== undefined) return;
			channel.off("reply", reply);
			if (frame.success) resolve();
			else reject(new Error(frame.error));
		}
		channel.on("reply", reply);
	});
}
