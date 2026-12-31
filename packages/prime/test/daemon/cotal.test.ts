import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess, fork } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer as createModelServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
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
	mintLifecycleUid,
	mkSecretDir,
	newIdentity,
	type SpaceAuth,
	standaloneConnectOpts,
	writeSecretFileCreateOnly,
} from "@cotal-ai/core";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import * as compat from "@earendil-works/pi-ai/compat";
import {
	CURRENT_SESSION_VERSION,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ModelRuntime,
	resolveLocations,
	type SessionInput,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CotalMesh, type MeshSession, selectMessageTransport, withMeshName } from "../../src/daemon/cotal.ts";
import { assertMeshNameAvailable, directoryPath, readSessionHeader, recordPath } from "../../src/daemon/cotal-names.ts";
import { DaemonInput } from "../../src/daemon/input.ts";
import { acquireSessionLease } from "../../src/daemon/lease.ts";
import {
	AGENT_MESSAGE_CUSTOM_TYPE,
	type AgentMessageDelivery,
	type AgentMessageReceipt,
	deliverCotalMessage,
	familyMessageHostHandlers,
} from "../../src/daemon/messages.ts";
import {
	type Descriptor,
	type Reply,
	request,
	socketPath,
	type WorkerInbound,
	type WorkerOutbound,
	type WorkerRequest,
	workerLocationFrame,
} from "../../src/daemon/protocol.ts";
import * as storage from "../../src/daemon/storage.ts";
import { childSessionPath, DaemonStorage, readChildLedger, writeChildLedger } from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { openHostedSession, serveWorker } from "../../src/daemon/worker.ts";
import { ReplKernelManager } from "../../src/kernel/repl-manager.ts";
import { beforeFourthCompaction, cutoffFixture, cutoffModel } from "./compaction-fixture.ts";
import {
	bootstrapBroker,
	brokerInbox,
	observeCotalAdmission,
	reserveLoopback,
	runCli,
	startBroker,
	writeLocalModel,
	writeMeshConfig,
} from "./fixtures.ts";
import { attachWireWindow, nextWireWindow, whileWorkersLive, wire, wirePaint, wireType } from "./wire.ts";

// test-policy: allow explicit-test-timeout -- Bounds hung real-process tests and hooks; readiness and exit are awaited as events.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let root: string;
let meshRoot: string;
let bin: string;
let cleanups: (() => void | Promise<void>)[];
let brokerFailed: Promise<never>;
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
	vi.stubEnv(
		`${ENV_PREFIX}_KERNEL_VENV`,
		process.env[`${ENV_PREFIX}_KERNEL_VENV`] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)),
	);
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
	writeMeshConfig(meshRoot, auth, server);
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

const storedReceipt = (
	from: AgentMessageReceipt["from"],
	target: AgentMessageReceipt["target"],
	message: string,
): AgentMessageReceipt => ({
	id: "agentmsg_receipt",
	source: AGENT_MESSAGE_CUSTOM_TYPE,
	from,
	target,
	message,
	deliveryStatus: "stored",
	deliveryMode: "steer",
});

const receiveNothing = () => {
	throw new Error("Unexpected mesh delivery");
};

async function flushDeliveryAck(endpoint: CotalEndpoint) {
	// Flush on the connection that sent the ack. Cotal 0.202.8 keeps it in private state
	// (core/dist/endpoint.js:63 and core/dist/endpoint-connection.js:245).
	const state: { nc: Awaited<ReturnType<typeof connect>> } = Reflect.get(endpoint, "conn");
	await state.nc.flush();
}

/** Replaces fields of one message as it arrives, and returns at its handoff or at an acknowledgement without one. */
async function receivePatched(patch: Partial<CotalMessage>) {
	const mesh = createMesh("long-text");
	const owner = {};
	const on = CotalEndpoint.prototype.on;
	const events: string[] = [];
	const first = Promise.withResolvers<void>();
	const acked = Promise.withResolvers<void>();
	const intake = Promise.withResolvers<void>();
	vi.spyOn(console, "warn").mockImplementation((line) => {
		if (String(line).startsWith("Rejected mesh delivery")) events.push(String(line));
	});
	vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, listener) {
		if (name !== "message") return on.call(this, name, listener);
		return on.call(this, name, (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
			const ack = () => {
				events.push("ack");
				delivery.ack();
				first.resolve();
				acked.resolve();
			};
			listener({ ...msg, ...patch }, { ...delivery, ack }, meta);
		});
	});
	const handoff = vi.fn(async (_: AgentMessageDelivery, _id: string, _mode: "steer" | "follow_up") => {
		events.push("handoff");
		first.resolve();
		await intake.promise;
	});
	await mesh.register(session("source"), owner, receiveNothing);
	await mesh.register(session("receiver"), owner, handoff);
	cleanups.push(() => intake.resolve());
	const { id } = await mesh.send("source", owner, "receiver", "replaced on arrival", {});
	await Promise.race([first.promise, brokerFailed]);
	return {
		id,
		events,
		handoff,
		acked: Promise.race([acked.promise, brokerFailed]),
		finishIntake: () => intake.resolve(),
	};
}

const textParts = (...texts: string[]) => texts.map((text) => ({ kind: "text" as const, text }));
const canWaitHeader = "[prime-agent-message v1 can_wait=true]";
const cutNotice = (length: number) =>
	`[This message was cut: it was ${length} characters and the limit is 16384. Ask the sender to resend it in smaller messages before you act on it.]\n\n`;
// Every five characters differ, so only the true start of the text matches.
const numbered = (length: number) =>
	Array.from({ length: Math.ceil(length / 5) }, (_, i) => String(i).padStart(5, "0"))
		.join("")
		.slice(0, length);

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

it("refuses notify when two local roots have the gate-watcher name", async () => {
	vi.stubEnv(ENV_AGENT_DIR, root);
	vi.stubEnv("PI_AGENT_HOME", root);
	vi.stubEnv("PI_AGENT_DAEMON_SOCKET", join(root, "daemon", "notify.sock"));
	const path = join(root, "daemon", "roster.json");
	mkdirSync(join(root, "daemon"));
	writeFileSync(
		path,
		JSON.stringify(
			["first", "second"].map((id) => ({
				activeSessionId: id,
				cwd: root,
				name: "gate-watcher",
				sessionPath: session(id).path,
			})),
		),
	);
	await startSupervisorFixture(undefined, () => {
		throw new Error("There is no worker in this fixture");
	});
	await expect(request({ type: "notify", target: "recipient", message: "text" })).rejects.toMatchObject({
		code: "mesh_not_stored",
		message: "This daemon has more than one session named gate-watcher",
	});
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
		env: { PI_AGENT_KERNEL_FAMILY: "1" },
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

async function startDeleteDaemon(transport?: "native") {
	vi.stubEnv(ENV_AGENT_DIR, root);
	vi.stubEnv("PI_AGENT_HOME", root);
	vi.stubEnv("HOME", root);
	vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
	await configureLocalModel();
	if (transport === "native")
		writeFileSync(join(root, "settings.json"), JSON.stringify({ agentMessageTransport: "native" }));
	const workers = new Map<number, ChildProcess>();
	const stop = await startSupervisorFixture(undefined, () => {
		const worker = fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
			cwd: root,
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			execArgv: [],
		});
		if (worker.pid !== undefined) workers.set(worker.pid, worker);
		return worker;
	});
	const locations = workerLocationFrame(resolveLocations());
	const create = (name: string, sessionPath?: string, message?: string) =>
		request({ type: "create", cwd: root, name, model: "local/echo", sessionPath, message }) as Promise<
			Descriptor & { workerPid: number }
		>;
	async function deleteRoot(id: string, extra?: object) {
		const c = await wire(socketPath());
		try {
			c.send("delete", { type: "delete", activeSessionId: id, ...extra }, undefined, locations);
			return await c.read();
		} finally {
			c.close();
		}
	}
	return { create, deleteRoot, workers, locations, stop };
}

function rootMeshFiles(id: string) {
	return [join(meshRoot, "enrollments", `${id}.json`), join(meshRoot, "directory", `${id}.json`)] as const;
}

it("refuses owned deletion on native-only transport without closing the session", async () => {
	const daemon = await startDeleteDaemon("native");
	const live = await daemon.create("native-keep");
	const before = readFileSync(live.sessionPath, "utf8");
	expect(await daemon.deleteRoot(live.activeSessionId)).toMatchObject({
		success: false,
		error: expect.stringContaining("Delete needs the shared mesh"),
	});
	expect(readFileSync(live.sessionPath, "utf8")).toBe(before);
	expect(await request({ type: "list" })).toMatchObject({
		sessions: [{ activeSessionId: live.activeSessionId, workerPid: live.workerPid }],
	});
});

// Seed the on-disk records written by enrollment and name publication, without contacting a broker.
function seedMeshNameClaim({ path, endpoint }: MeshSession, socket: string) {
	const sessionId = endpoint.sessionId;
	const identity = newIdentity();
	mkSecretDir(join(meshRoot, "enrollments"));
	mkSecretDir(join(meshRoot, "directory"));
	writeSecretFileCreateOnly(
		recordPath(meshRoot, sessionId),
		`${JSON.stringify({ sessionId, sessionFile: path, identity, lifecycleUid: mintLifecycleUid(), allowSubscribe: [] })}\n`,
	);
	storage.writeAtomic(
		directoryPath(meshRoot, sessionId),
		JSON.stringify({
			sessionId,
			name: endpoint.sessionName ?? sessionId,
			principal: `local.${identity.id}`,
			homeSocket: join(root, `${socket}.sock`),
			idOnly: false,
		}),
	);
}

describe("configured mesh without a broker", () => {
	beforeEach(async () => {
		configure(await createSpaceAuth("prime"), `nats://127.0.0.1:${await reserveLoopback()}`);
	});

	it("rejects a transcript header without a newline in the first 64 KiB", async () => {
		const hosted = session("long-header");
		const { path } = hosted;
		const header = readFileSync(path, "utf8").split("\n")[0]!;
		writeFileSync(path, `${header.padEnd(64 * 1024 - 1)}\n`);
		expect(readSessionHeader(path, "long-header")).toMatchObject({ sessionId: "long-header" });
		writeFileSync(path, `${header.padEnd(64 * 1024)}\n`);
		expect(() => readSessionHeader(path, "long-header")).toThrow("Enrollment transcript identity mismatch");
		const mesh = createMesh("long-header");
		await mesh.register(hosted, {}, receiveNothing);
		expect(mesh.reason).toBe("Enrollment transcript identity mismatch");
		expect(existsSync(recordPath(meshRoot, "long-header"))).toBe(false);
	});

	it("refuses to enroll a session if its transcript header has a different ID", async () => {
		const mesh = createMesh("mismatched-header");
		const wrong = session("wrong");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		await mesh.register({ ...wrong, endpoint: { ...wrong.endpoint, sessionId: "claimed" } }, {}, receiveNothing);
		expect(mesh.reason).toBe("Enrollment transcript identity mismatch");
		expect(error).toHaveBeenCalledWith("Mesh session claimed: Enrollment transcript identity mismatch");
		expect(existsSync(join(meshRoot, "enrollments", "claimed.json"))).toBe(false);
	});

	it.each([
		["root", 0, true],
		["child", 1, false],
	])("scopes the name of a plain fork of a %s by the depth it keeps", (_kind, depth, refused) => {
		seedMeshNameClaim(session("holder", "shared", join(root, "other-parent.jsonl")), "plain-fork-names");
		const source = session("source", "source", depth ? join(root, "parent.jsonl") : undefined);
		const fork = SessionManager.forkFrom(source.path, root, root, { id: "forked" }).getSessionFile()!;
		const claim = () => assertMeshNameAvailable(meshRoot, readSessionHeader(fork, "forked"), "Shared");
		if (refused) expect(claim).toThrow("already used");
		else expect(claim).not.toThrow();
	});

	it("rejects root and same-parent name conflicts but permits different parents", () => {
		const one = session("one", "Shared", join(root, "p1.jsonl"));
		seedMeshNameClaim(one, "names");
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

describe("authenticated standalone broker", () => {
	let server: string;
	let port: number;
	let auth: SpaceAuth;
	let stopBroker: Awaited<ReturnType<typeof startBroker>>["stop"];
	beforeEach(async () => {
		port = await reserveLoopback();
		server = `nats://127.0.0.1:${port}`;
		auth = await createSpaceAuth("prime");
		({ stop: stopBroker, failed: brokerFailed } = await startBroker(root, auth, port, cleanups));
		await bootstrapBroker(server, auth);
		configure(auth, server);
		bodyAt = performance.now();
	});

	it("deletes just the owned root's transcript, enrollment, directory row and broker inbox by CLI ID", async () => {
		const daemon = await startDeleteDaemon();
		const retired = await daemon.create("retire-root");
		const kept = await daemon.create("keep-root");
		const [enrollment, directory] = rootMeshFiles(retired.activeSessionId);
		const keptFiles = [kept.sessionPath, ...rootMeshFiles(kept.activeSessionId)];
		const unchanged = keptFiles.map((path) => readFileSync(path, "utf8"));
		const peer = JSON.parse(unchanged[1]);
		const { identity, lifecycleUid } = JSON.parse(readFileSync(enrollment, "utf8"));
		await brokerInbox(server, auth, identity.id, lifecycleUid);
		const result = await runCli(["daemon", "delete", retired.activeSessionId, "--socket", socketPath()], {
			cwd: root,
			env: process.env,
		});
		expect(JSON.parse(result)).toEqual({ deleted: true });
		expect([retired.sessionPath, enrollment, directory].filter(existsSync)).toEqual([]);
		await expect(brokerInbox(server, auth, identity.id, lifecycleUid)).rejects.toThrow(/consumer not found/i);
		expect(keptFiles.map((path) => readFileSync(path, "utf8"))).toEqual(unchanged);
		await expect(brokerInbox(server, auth, peer.identity.id, peer.lifecycleUid)).resolves.toBeDefined();
		expect(await request({ type: "list" })).toMatchObject({
			sessions: [{ activeSessionId: kept.activeSessionId, workerPid: kept.workerPid }],
		});
		expect(JSON.parse(readFileSync(join(root, "daemon", "roster.json"), "utf8"))).toMatchObject([
			{ activeSessionId: kept.activeSessionId },
		]);
	});

	it("refuses imported, attached, and forked roots without changing their transcript, enrollment or directory row", async () => {
		const daemon = await startDeleteDaemon();
		const foreignPath = join(root, "foreign.jsonl");
		writeFileSync(
			foreignPath,
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "foreign-session", cwd: root, timestamp: new Date().toISOString() })}\n`,
		);
		const imported = await daemon.create("imported", foreignPath);
		// A plain root's depth mark names no daemon custody.
		const markedPath = join(root, "marked.jsonl");
		writeFileSync(
			markedPath,
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "marked-session", cwd: root, rlmDepth: 0, timestamp: new Date().toISOString() })}\n`,
		);
		const marked = await daemon.create("marked", markedPath);
		const attached = await daemon.create("attached", undefined, "forkable root");
		await request({ type: "wait_for_idle", activeSessionId: attached.activeSessionId });
		const c = await wire(socketPath());
		cleanups.push(c.close);
		const sourceWindow = await attachWireWindow(c, attached.activeSessionId, daemon.locations);
		const attachedFiles = [attached.sessionPath, ...rootMeshFiles(attached.activeSessionId)];
		const before = attachedFiles.map((path) => readFileSync(path, "utf8"));
		expect(await daemon.deleteRoot(attached.activeSessionId)).toMatchObject({
			success: false,
			error: expect.stringMatching(/attached window/i),
		});
		expect(await daemon.deleteRoot(attached.activeSessionId, { path: foreignPath })).toMatchObject({
			success: false,
			code: "invalid_command",
		});
		expect(attachedFiles.map((path) => readFileSync(path, "utf8"))).toEqual(before);
		wireType(c, sourceWindow.bindingId, "/clone");
		const forked = await nextWireWindow(c);
		await c.end();
		const roster = (await request({ type: "list" })) as { sessions: Descriptor[] };
		const fork = roster.sessions.find(({ activeSessionId }) => activeSessionId === forked.activeSessionId);
		if (!fork) throw new Error("Fork not found");
		for (const [row, sessionId] of [
			[imported, "foreign-session"],
			[marked, "marked-session"],
			[fork, fork.activeSessionId],
		] as const) {
			const files = [row.sessionPath, ...rootMeshFiles(sessionId)];
			const bytes = files.map((path) => readFileSync(path, "utf8"));
			expect(await daemon.deleteRoot(row.activeSessionId)).toMatchObject({
				success: false,
				code: "session_not_owned",
			});
			expect(files.map((path) => readFileSync(path, "utf8"))).toEqual(bytes);
		}
	});

	it("refuses to delete a stopped root with a listed child and names the child ID", async () => {
		const daemon = await startDeleteDaemon();
		const parent = await daemon.create("keep-parent");
		const worker = daemon.workers.get(parent.workerPid);
		if (!worker) throw new Error("Missing root worker");
		const exited = once(worker, "exit");
		worker.kill("SIGKILL");
		await exited;
		const id = "sub-11111111-1111-4111-8111-111111111111";
		const sessionId = "22222222-2222-4222-8222-222222222222";
		const file = childSessionPath(parent.sessionPath, id);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(
			file,
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, cwd: root, parentSession: parent.sessionPath, rlmDepth: 1, timestamp: new Date().toISOString() })}\n`,
		);
		const lease = acquireSessionLease(parent.sessionPath);
		try {
			writeChildLedger(lease, [
				{ id, sessionId, name: "child", label: "child", depth: 1, maxDepth: 2, startedAt: 1, status: "done" },
			]);
		} finally {
			lease.release();
		}
		const childMesh = createMesh("child-owner");
		await childMesh.register({ path: file, endpoint: { sessionId, runtimeKind: "subagent" } }, {}, receiveNothing);
		expect(await request({ type: "list" })).toMatchObject({
			sessions: [
				{ activeSessionId: parent.activeSessionId, state: "stopped" },
				{ rlmChildId: id, sessionId, state: "stopped" },
			],
		});
		const files = [parent.sessionPath, file, ...rootMeshFiles(parent.activeSessionId), ...rootMeshFiles(sessionId)];
		const before = files.map((path) => readFileSync(path, "utf8"));
		expect(await daemon.deleteRoot(parent.activeSessionId)).toMatchObject({
			success: false,
			error: expect.stringContaining(id),
		});
		expect(await daemon.deleteRoot(sessionId)).toMatchObject({ success: false });
		expect(files.map((path) => readFileSync(path, "utf8"))).toEqual(before);
	});

	it.for(["transcript unlink", "directory row removal"] as const)(
		"reports what remains after owned delete fails at %s",
		async (step) => {
			const daemon = await startDeleteDaemon();
			const retired = await daemon.create("partial-root");
			const [enrollment, directory] = rootMeshFiles(retired.activeSessionId);
			const { identity, lifecycleUid } = JSON.parse(readFileSync(enrollment, "utf8"));
			const bytes = [enrollment, directory].map((path) => readFileSync(path, "utf8"));
			const unlink = fs.unlinkSync;
			const rm = fs.rmSync;
			const mock =
				step === "transcript unlink"
					? vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
							if (path === retired.sessionPath) throw new Error("fixture unlink refused");
							unlink(path);
						})
					: vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
							if (path === directory) throw new Error("fixture directory removal refused");
							rm(path, options);
						});
			syncBuiltinESMExports();
			try {
				const deleting = await daemon.deleteRoot(retired.activeSessionId);
				expect(deleting).toMatchObject({
					success: false,
					code: "delete_incomplete",
					error: expect.stringContaining(step),
				});
				expect([enrollment, directory].map((path) => readFileSync(path, "utf8"))).toEqual(bytes);
				expect(await request({ type: "list" })).toMatchObject({
					sessions: [{ activeSessionId: retired.activeSessionId, state: "stopped" }],
				});
				if (step === "transcript unlink") {
					expect(deleting).toMatchObject({ error: expect.stringContaining("Confirmed removed: none") });
					expect(existsSync(retired.sessionPath)).toBe(true);
					await expect(brokerInbox(server, auth, identity.id, lifecycleUid)).resolves.toBeDefined();
				} else {
					expect(deleting).toMatchObject({
						error: expect.stringContaining("Confirmed removed: transcript, broker enrollment"),
					});
					expect(existsSync(retired.sessionPath)).toBe(false);
					await expect(brokerInbox(server, auth, identity.id, lifecycleUid)).rejects.toThrow(
						/consumer not found/i,
					);
					expect(await daemon.deleteRoot(retired.activeSessionId)).toMatchObject({
						success: false,
						code: "command_not_dispatched",
					});
					expect(mock.mock.calls.filter(([path]) => path === directory)).toHaveLength(1);
				}
			} finally {
				mock.mockRestore();
				syncBuiltinESMExports();
			}
		},
	);

	it.for(["enrolled lifecycle UID", "transcript inode"] as const)(
		"refuses deletion if the %s changes while its worker closes",
		async (changed) => {
			const daemon = await startDeleteDaemon();
			const retired = await daemon.create("changed-identity");
			const [enrollment, directory] = rootMeshFiles(retired.activeSessionId);
			const bytes = [retired.sessionPath, directory].map((path) => readFileSync(path, "utf8"));
			const original = readFileSync(enrollment, "utf8");
			const record = JSON.parse(original);
			const stop = CotalEndpoint.prototype.stop;
			const modified =
				changed === "enrolled lifecycle UID"
					? JSON.stringify({
							...record,
							lifecycleUid: record.lifecycleUid === "a".repeat(26) ? "b".repeat(26) : "a".repeat(26),
						})
					: original;
			const mock = vi.spyOn(CotalEndpoint.prototype, "stop").mockImplementation(async function (
				this: CotalEndpoint,
			) {
				await stop.call(this);
				if (this.card.id !== `local.${record.identity.id}`) return;
				if (changed === "enrolled lifecycle UID") writeFileSync(enrollment, modified);
				else {
					const replacement = `${retired.sessionPath}.fixture-replacement`;
					writeFileSync(replacement, bytes[0]);
					fs.renameSync(replacement, retired.sessionPath);
				}
			});
			try {
				const error =
					changed === "enrolled lifecycle UID" ? "Mesh identity changed" : "Transcript identity changed";
				expect(await daemon.deleteRoot(retired.activeSessionId)).toMatchObject({
					success: false,
					code: "delete_incomplete",
					error: expect.stringContaining(error),
				});
				expect([retired.sessionPath, directory].map((path) => readFileSync(path, "utf8"))).toEqual(bytes);
				expect(readFileSync(enrollment, "utf8")).toBe(modified);
				await expect(brokerInbox(server, auth, record.identity.id, record.lifecycleUid)).resolves.toBeDefined();
			} finally {
				mock.mockRestore();
			}
		},
	);

	it("keeps the state-folder lease until an admitted delete settles during shutdown", async () => {
		const daemon = await startDeleteDaemon();
		const retired = await daemon.create("shutdown-delete");
		const c = await wire(socketPath());
		cleanups.push(c.close);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const decommission = CotalMesh.prototype.deleteOwnedRoot;
		const holding = vi.spyOn(CotalMesh.prototype, "deleteOwnedRoot").mockImplementation(async function (
			this: CotalMesh,
			...args
		) {
			reached.resolve();
			await release.promise;
			await decommission.apply(this, args);
		});
		const deletion = daemon.deleteRoot(retired.activeSessionId);
		const observedStop = Promise.withResolvers<void>();
		let stopped: Promise<void> | undefined;
		let finished: [PromiseSettledResult<unknown>, PromiseSettledResult<unknown>];
		try {
			await Promise.race([
				reached.promise,
				deletion.then((result) => {
					throw new Error(`Delete replied before its close boundary: ${JSON.stringify(result)}`);
				}),
			]);
			stopped = daemon.stop(async () => {
				c.send("shutdown", { type: "shutdown" });
				c.send("barrier", { type: "list" });
				expect(await c.read()).toMatchObject({
					id: "barrier",
					success: false,
					error: expect.stringContaining("shutting down"),
				});
				observedStop.resolve();
				expect(await c.read()).toMatchObject({ id: "shutdown", success: true });
			});
			await Promise.race([observedStop.promise, stopped]);
			expect(() => acquireSessionLease(join(root, "daemon", "sdk-v1.sock")).release()).toThrow(/already active/i);
		} finally {
			release.resolve();
			finished = await Promise.allSettled([deletion, stopped]);
			holding.mockRestore();
		}
		const [deleted, shutdown] = finished;
		if (shutdown.status === "rejected") throw shutdown.reason;
		expect(deleted).toMatchObject({ status: "fulfilled", value: { success: true, data: { deleted: true } } });
	});

	it("notifies only from the selected daemon despite a same-named foreign enrollment", async () => {
		const daemon = await startDeleteDaemon();
		const watcher = await daemon.create("gate-watcher");
		const other = createMesh("foreign-daemon");
		const received = Promise.withResolvers<AgentMessageDelivery>();
		const uncertainDelivery = Promise.withResolvers<AgentMessageDelivery>();
		const intended = vi.fn(async (message: AgentMessageDelivery) => {
			if (message.message === "one notification") received.resolve(message);
			else uncertainDelivery.resolve(message);
		});
		const unrelated = vi.fn(receiveNothing);
		await other.register(session("notify-recipient"), {}, intended);
		await other.register(session("foreign-watcher"), {}, unrelated);
		const foreign = rootMeshFiles("foreign-watcher")[1];
		writeFileSync(foreign, JSON.stringify({ ...JSON.parse(readFileSync(foreign, "utf8")), name: "gate-watcher" }));
		const args = ["notify", "--daemon-socket", socketPath(), "--json"];
		const addressed = [...args, "notify-recipient", "--"];
		const options = { cwd: root, env: process.env };
		const unicast = CotalEndpoint.prototype.unicastAttributed;
		const publish = vi.spyOn(CotalEndpoint.prototype, "unicastAttributed");
		const result = await runCli([...addressed, "one notification"], options);
		expect(JSON.parse(result)).toMatchObject({
			outcome: "stored",
			receipt: { from: { sessionId: watcher.activeSessionId }, sequence: expect.any(Number) },
		});
		expect(await received.promise).toMatchObject({
			from: { sessionId: watcher.activeSessionId },
			message: "one notification",
		});
		publish.mockImplementationOnce(async function (this: CotalEndpoint, ...call) {
			await unicast.apply(this, call);
			throw new Error("fixture lost publish acknowledgement");
		});
		await expect(runCli([...addressed, "receipt lost"], options)).rejects.toMatchObject({
			code: 2,
			stdout: expect.stringContaining('"outcome":"unknown"'),
		});
		expect(await uncertainDelivery.promise).toMatchObject({ message: "receipt lost" });
		await expect(
			runCli([...args, "no-such-recipient", "--", "must not find another recipient"], options),
		).rejects.toMatchObject({
			code: 1,
			stdout: expect.stringContaining('"outcome":"failed"'),
		});
		const ownDirectory = rootMeshFiles(watcher.activeSessionId)[1];
		const ownRow = readFileSync(ownDirectory, "utf8");
		writeFileSync(ownDirectory, JSON.stringify({ ...JSON.parse(ownRow), homeSocket: foreign }));
		try {
			await expect(
				request({ type: "notify", target: "notify-recipient", message: "must not publish from an unowned sender" }),
			).rejects.toMatchObject({
				code: "mesh_not_stored",
				message: "This daemon has no enrolled session named gate-watcher",
			});
		} finally {
			writeFileSync(ownDirectory, ownRow);
		}
		await request({ type: "kill", activeSessionId: watcher.activeSessionId });
		await expect(runCli([...addressed, "must not borrow foreign sender"], options)).rejects.toMatchObject({
			code: 1,
			stdout: expect.stringContaining("This daemon has no enrolled session named gate-watcher"),
		});
		expect(publish).toHaveBeenCalledTimes(2);
		expect(intended).toHaveBeenCalledTimes(2);
		expect(unrelated).not.toHaveBeenCalled();
	});

	it.each([
		{ kind: "an ID-only watcher", row: { idOnly: true } },
		{ kind: "a watcher with a stale published name", row: { idOnly: false, name: "old-watcher" } },
	])("refuses notify from $kind without blocking deletion", async ({ row }) => {
		const daemon = await startDeleteDaemon();
		const watcher = await daemon.create("gate-watcher");
		await createMesh("notify-directory-target").register(session("recipient"), {}, receiveNothing);
		const directory = rootMeshFiles(watcher.activeSessionId)[1];
		writeFileSync(directory, JSON.stringify({ ...JSON.parse(readFileSync(directory, "utf8")), ...row }));
		const publish = vi.spyOn(CotalEndpoint.prototype, "unicastAttributed");
		await expect(
			runCli(["notify", "--daemon-socket", socketPath(), "--json", "recipient", "--", "do not publish"], {
				cwd: root,
				env: process.env,
			}),
		).rejects.toMatchObject({
			code: 1,
			stdout: expect.stringContaining('"outcome":"failed","error":"mesh_not_stored:'),
		});
		expect(publish).not.toHaveBeenCalled();
		expect(await daemon.deleteRoot(watcher.activeSessionId)).toMatchObject({
			success: true,
			data: { deleted: true },
		});
	});

	it("refuses notify during parked watcher startup before publishing its name", async () => {
		const daemon = await startDeleteDaemon();
		const { activeSessionId } = await daemon.create("gate-watcher");
		const directory = rootMeshFiles(activeSessionId)[1];
		const previous = readFileSync(directory, "utf8");
		await daemon.stop();
		await createMesh("notify-startup-target").register(session("recipient"), {}, async () => {});

		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const registered = Promise.withResolvers<void>();
		const start = CotalEndpoint.prototype.start;
		vi.spyOn(CotalEndpoint.prototype, "start").mockImplementation(async function (this: CotalEndpoint) {
			await start.call(this);
			if (this.card.name === "gate-watcher") {
				held.resolve();
				await release.promise;
			}
		});
		const register = CotalMesh.prototype.register;
		vi.spyOn(CotalMesh.prototype, "register").mockImplementationOnce(async function (this: CotalMesh, ...args) {
			try {
				await register.apply(this, args);
			} finally {
				registered.resolve();
			}
		});
		const publish = vi.spyOn(CotalEndpoint.prototype, "unicastAttributed");
		await startSupervisorFixture(undefined, () => {
			const child = new ChildProcess();
			Object.defineProperty(child, "connected", { value: true, writable: true });
			child.disconnect = () => {
				Object.assign(child, { connected: false });
				child.emit("exit", 0, null);
			};
			// Drive the real supervisor's parking path without waiting out a transcript lease.
			child.send = (frame) => {
				const { id } = frame as unknown as WorkerRequest;
				queueMicrotask(() =>
					child.emit("message", { id, success: false, code: "session_already_active", error: "fixture" }),
				);
				return true;
			};
			return child;
		});
		const notify = () => request({ type: "notify", target: "recipient", message: "parked notice" });
		try {
			expect(await Promise.race([held.promise.then(() => "held"), registered.promise.then(() => "finished")])).toBe(
				"held",
			);
			expect(readFileSync(directory, "utf8")).toBe(previous);
			await expect(notify()).rejects.toMatchObject({ code: "mesh_not_stored" });
			expect(publish).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await registered.promise;
		}
		await expect(notify()).resolves.toMatchObject({ deliveryStatus: "stored" });
		expect(publish).toHaveBeenCalledTimes(1);
	});

	it("refuses notify until the roster and mesh agree on the watcher name", async () => {
		const daemon = await startDeleteDaemon();
		const { activeSessionId, workerPid } = await daemon.create("original-name");
		const worker = daemon.workers.get(workerPid);
		if (!worker) throw new Error("Missing watcher worker");
		const recipient = createMesh("notify-target");
		const received = Promise.withResolvers<AgentMessageDelivery>();
		await recipient.register(session("recipient"), {}, async (delivery) => received.resolve(delivery));
		const originalRename = CotalMesh.prototype.rename;
		const rename = vi.spyOn(CotalMesh.prototype, "rename");
		const publish = vi.spyOn(CotalEndpoint.prototype, "unicastAttributed");
		const window = await wire(socketPath());
		try {
			const attached = await whileWorkersLive(
				attachWireWindow(window, activeSessionId, daemon.locations),
				"watcher attachment",
				worker,
			);
			async function refuseDuringRename(name: string) {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				rename.mockImplementationOnce(async function (this: CotalMesh, ...args) {
					entered.resolve();
					await release.promise;
					await originalRename.apply(this, args);
				});
				wireType(window, attached.bindingId, `/name ${name}`);
				try {
					await whileWorkersLive(entered.promise, "watcher rename before mesh update", worker!);
					expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, name }] });
					await expect(
						request({ type: "notify", target: "recipient", message: "must not publish during rename" }),
					).rejects.toMatchObject({
						code: "mesh_not_stored",
						message: "This daemon has no enrolled session named gate-watcher",
					});
				} finally {
					release.resolve();
				}
				await whileWorkersLive(wirePaint(window, `Session name set: ${name}`), "watcher rename completed", worker!);
			}
			await refuseDuringRename("gate-watcher");
			expect(publish).not.toHaveBeenCalled();
			await expect(
				request({ type: "notify", target: "recipient", message: "send only after the rename" }),
			).resolves.toMatchObject({
				from: { sessionName: "gate-watcher" },
				deliveryStatus: "stored",
			});
			expect(await received.promise).toMatchObject({ message: "send only after the rename" });
			await refuseDuringRename("new-name");
			expect(publish).toHaveBeenCalledTimes(1);
		} finally {
			window.close();
		}
	});

	it.each(["rename", "lost ownership"] as const)("refuses notify after %s during reconnect", async (change) => {
		const start = CotalEndpoint.prototype.start;
		let sender: CotalEndpoint | undefined;
		vi.spyOn(CotalEndpoint.prototype, "start").mockImplementation(function (this: CotalEndpoint) {
			if (this.card.name === "gate-watcher") sender = this;
			return start.call(this);
		});
		const daemon = await startDeleteDaemon();
		const { activeSessionId, workerPid } = await daemon.create("gate-watcher");
		const worker = daemon.workers.get(workerPid);
		if (!worker || !sender) throw new Error("Missing watcher worker or endpoint");
		await createMesh("notify-reconnect-target").register(session("recipient"), {}, receiveNothing);
		const waiting = Promise.withResolvers<void>();
		const on = sender.on;
		vi.spyOn(sender, "on").mockImplementation(function (this: CotalEndpoint, event, listener) {
			const result = on.call(this, event, listener);
			if (event === "transport") waiting.resolve();
			return result;
		});
		const publish = vi.spyOn(sender, "unicastAttributed");
		const directory = rootMeshFiles(activeSessionId)[1];
		const originalRow = readFileSync(directory, "utf8");
		const window = await wire(socketPath());
		try {
			const attached = await whileWorkersLive(
				attachWireWindow(window, activeSessionId, daemon.locations),
				"watcher attachment",
				worker,
			);
			sender.emit("connection", { connected: false });
			const pending = request({ type: "notify", target: "recipient", message: "do not publish" });
			try {
				expect(await Promise.race([waiting.promise.then(() => "waiting"), pending.then(() => "settled")])).toBe(
					"waiting",
				);
				if (change === "rename") {
					const name = "renamed-watcher";
					wireType(window, attached.bindingId, `/name ${name}`);
					await whileWorkersLive(
						wirePaint(window, `Session name set: ${name}`),
						"watcher rename completed",
						worker,
					);
				} else {
					writeFileSync(
						directory,
						JSON.stringify({ ...JSON.parse(originalRow), homeSocket: join(root, "foreign.sock") }),
					);
				}
				sender.emit("connection", { connected: true });
				await expect(pending).rejects.toMatchObject({ code: "mesh_not_stored" });
				expect(publish).not.toHaveBeenCalled();
			} finally {
				sender.emit("connection", { connected: true });
				await pending.catch(() => {});
				if (change === "lost ownership") writeFileSync(directory, originalRow);
			}
		} finally {
			window.close();
		}
	});

	it("delivers to a verified external marker and rejects mismatched marker addresses before publishing", async () => {
		const from = createMesh("ordinary-source");
		const to = createMesh("recipient-home");
		const owner = {};
		const delivered = Promise.withResolvers<AgentMessageDelivery>();
		const external = session("agy-fixture");
		const handed = vi.fn(async (message: AgentMessageDelivery) => delivered.resolve(message));
		const wrong = vi.fn(receiveNothing);
		await from.register(session("source"), owner, receiveNothing);
		await to.register(external, {}, handed);
		await to.register(session("ordinary-decoy"), {}, wrong);
		const [enrollment, directory] = rootMeshFiles("agy-fixture");
		const row = JSON.parse(readFileSync(directory, "utf8"));
		const marker = join(root, "agy-fixture.marker");
		writeFileSync(
			enrollment,
			JSON.stringify({ ...JSON.parse(readFileSync(enrollment, "utf8")), sessionFile: marker }),
		);
		const externalRow = { ...row, homeSocket: "external:agy" };
		const goodMarker = { peer: "agy-fixture", kind: "external-agy" };
		writeFileSync(directory, JSON.stringify(externalRow));
		writeFileSync(marker, JSON.stringify(goodMarker), { mode: 0o600 });
		const publish = vi.spyOn(CotalEndpoint.prototype, "unicastAttributed");
		await expect(from.send("source", owner, "prime/AGY-FIXTURE", "marker delivery", {})).resolves.toMatchObject({
			target: { sessionId: "agy-fixture", runtimeKind: "top-level" },
			deliveryStatus: "stored",
		});
		expect(await delivered.promise).toMatchObject({ message: "marker delivery" });
		for (const [badRow, badMarker] of [
			[externalRow, { ...goodMarker, peer: "ordinary-decoy" }],
			[externalRow, { ...goodMarker, kind: "ordinary" }],
			[
				{
					...externalRow,
					principal: JSON.parse(readFileSync(rootMeshFiles("ordinary-decoy")[1], "utf8")).principal,
				},
				goodMarker,
			],
			[{ ...externalRow, homeSocket: row.homeSocket }, goodMarker],
		]) {
			writeFileSync(directory, JSON.stringify(badRow));
			writeFileSync(marker, JSON.stringify(badMarker));
			await expect(from.send("source", owner, "agy-fixture", "must not publish", {})).rejects.toMatchObject({
				code: "mesh_not_stored",
			});
		}
		expect(publish).toHaveBeenCalledTimes(1);
		expect(handed).toHaveBeenCalledTimes(1);
		expect(wrong).not.toHaveBeenCalled();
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

	it.each([
		{ outcome: "confirmation after rebinding", failure: "the endpoint has no open connection" },
		{ outcome: "recipient abort", failure: "the current connection has not finished binding the consumer" },
		{ outcome: "confirmation without redelivery support", failure: undefined },
	])("#215 keeps durable delivery settlement tied to $outcome", async ({ outcome, failure }) => {
		const mesh = createMesh("renewal");
		const owner = {};
		const offered = Promise.withResolvers<void>();
		const durable = Promise.withResolvers<void>();
		const handoff = vi.fn(() => {
			offered.resolve();
			return durable.promise;
		});
		const ack = vi.fn();
		const nak = vi.fn();
		const working = vi.fn();
		const duplicate = { ack: vi.fn(), nak: vi.fn(), working: vi.fn() };
		const on = CotalEndpoint.prototype.on;
		vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, listener) {
			if (name !== "message") return on.call(this, name, listener);
			return on.call(this, name, (msg, delivery, meta) => {
				working.mockImplementation(() => delivery.redelivery?.working());
				if (failure) {
					working.mockImplementationOnce(() => {
						throw new Error(`${failure}\n${"x".repeat(600)}`);
					});
				}
				ack.mockImplementation(() => delivery.ack());
				const redelivery = failure ? { deliveryCount: 1, ackWaitMs: 40, working } : undefined;
				listener(msg, { ...delivery, ack, nak, redelivery }, meta);
				listener(
					msg,
					{
						...delivery,
						ack: duplicate.ack,
						nak: duplicate.nak,
						redelivery: { deliveryCount: 2, ackWaitMs: 40, working: duplicate.working },
					},
					meta,
				);
			});
		});
		await mesh.register(session("source"), owner, receiveNothing);
		await mesh.register(session("target"), owner, handoff);
		const report = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const text = "fixture payload must not appear in renewal diagnostics";
			await mesh.send("source", owner, "target", text, {});
			await offered.promise;
			await vi.advanceTimersByTimeAsync(20);
			expect(handoff).toHaveBeenCalledTimes(1);
			expect(working).toHaveBeenCalledTimes(failure ? 1 : 0);
			expect(report).toHaveBeenCalledTimes(failure ? 1 : 0);
			if (failure) {
				const [line] = report.mock.calls[0]!;
				expect(line).toContain(failure);
				expect(line).not.toContain(text);
				expect(line).not.toContain("\n");
				expect(line.length).toBeLessThan(600);
			}
			if (outcome === "confirmation after rebinding") {
				await vi.advanceTimersByTimeAsync(20);
				expect(working).toHaveBeenCalledTimes(2);
			}
			expect(ack).not.toHaveBeenCalled();
			if (outcome === "recipient abort") {
				await mesh.remove("target", owner);
				await vi.advanceTimersByTimeAsync(20);
				expect(ack).not.toHaveBeenCalled();
				expect(working).toHaveBeenCalledTimes(1);
			}
			durable.resolve();
			await vi.advanceTimersByTimeAsync(40);
			expect(working).toHaveBeenCalledTimes(outcome === "confirmation after rebinding" ? 2 : failure ? 1 : 0);
			expect(ack).toHaveBeenCalledTimes(outcome === "recipient abort" ? 0 : 1);
			expect(nak).not.toHaveBeenCalled();
			expect(duplicate.ack).not.toHaveBeenCalled();
			expect(duplicate.nak).not.toHaveBeenCalled();
			expect(duplicate.working).not.toHaveBeenCalled();
			expect(report).toHaveBeenCalledTimes(failure ? 1 : 0);
		} finally {
			durable.resolve();
			vi.useRealTimers();
		}
	});

	describe("recipient process recovery", () => {
		let worker: ChildProcess;
		let rootSession: { activeSessionId: string; sessionPath: string };
		let source: CotalMesh;
		let sourceOwner: object;
		let reached: ReturnType<typeof Promise.withResolvers<void>>;
		let acked: ReturnType<typeof Promise.withResolvers<number>>;
		let reoffered: ReturnType<typeof Promise.withResolvers<void>>;
		let acks: string[];
		let model: Awaited<ReturnType<typeof configureLocalModel>>;
		let mode: WorkerBoundary;
		let blockAck: boolean;
		beforeEach(async ({ task }) => {
			const title = task.name;
			mode = title.includes("before write")
				? "before"
				: title.includes("after write")
					? "after"
					: title.includes("torn JSONL")
						? "torn"
						: title.includes("delivery notification")
							? "notified"
							: title.includes("persistence reply")
								? "ack"
								: "stop";
			blockAck = mode === "ack";
			vi.stubEnv(ENV_AGENT_DIR, root);
			vi.stubEnv("PI_AGENT_HOME", root);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
			model = await configureLocalModel();
			const script = join(root, "worker.mjs");
			writeFileSync(script, workerScript(mode));
			reached = Promise.withResolvers<void>();
			reoffered = Promise.withResolvers<void>();
			acked = Promise.withResolvers<number>();
			acks = [];
			const on = CotalEndpoint.prototype.on;
			vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, handler) {
				if (name !== "message") return on.call(this, name, handler);
				return on.call(this, name, (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
					handler(
						msg,
						{
							...delivery,
							ack: () => {
								if (blockAck) {
									reached.resolve();
									return;
								}
								delivery.ack();
								acks.push(msg.id);
								// Round-trip on the same connection as the ack before reading the durable cursor.
								void flushDeliveryAck(this).then(
									() => acked.resolve(delivery.redelivery?.deliveryCount ?? 0),
									acked.reject,
								);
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
					const child = fork(
						first || mode === "stop" ? script : new URL("../../dist/daemon/worker.js", import.meta.url),
						[],
						{
							stdio: ["ignore", "ignore", "inherit", "ipc"],
							execArgv: [],
						},
					);
					const boundary = first ? reached : reoffered;
					child.on("message", (message: object) => {
						if ("testBoundary" in message) boundary.resolve();
					});
					if (first) worker = child;
					first = false;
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

		it.each([
			{ boundary: "before write", count: 0 },
			{ boundary: "after write", count: 1 },
			{ boundary: "during torn JSONL append", count: 0 },
			{ boundary: "after worker delivery notification", count: 1 },
		])("redelivers once after SIGKILL $boundary", async ({ count }) => {
			const receipt = await source.send("sender", sourceOwner, "target", "replay", {});
			await reached.promise;
			const { sessionPath, activeSessionId } = rootSession;
			if (mode === "torn") {
				const tail = readFileSync(sessionPath, "utf8").split("\n").at(-1)!;
				expect(tail).toMatch(/^\{"type":"custom_message"/);
				expect(() => JSON.parse(tail)).toThrow(SyntaxError);
			} else expect(entriesFor(sessionPath, receipt.cotalId)).toHaveLength(count);
			expect(acks).toEqual([]);
			const exited = once(worker, "exit");
			worker.kill("SIGKILL");
			expect(await exited).toEqual([null, "SIGKILL"]);
			await request({ type: "restart", activeSessionId });
			expect(await acked.promise).toBeGreaterThan(1);
			expect(entriesFor(sessionPath, receipt.cotalId)).toHaveLength(1);
			expect(acks).toEqual([receipt.cotalId]);
		});

		describe.each([
			{ boundary: "before write", count: 0 },
			{ boundary: "after persistence reply before ack", count: 1 },
		])("broker restart with a pending ID $boundary", ({ boundary, count }) => {
			let cotalId: string | undefined;
			let inbox: () => ReturnType<typeof brokerInbox>;
			beforeEach(async () => {
				const { activeSessionId, sessionPath } = rootSession;
				const receipt = await source.send("sender", sourceOwner, "target", "broker restart", {});
				cotalId = receipt.cotalId;
				await reached.promise;
				expect(entriesFor(sessionPath, cotalId)).toHaveLength(count);
				expect(acks).toEqual([]);
				expect(await stopBroker("SIGKILL")).toEqual([null, "SIGKILL"]);
				if (!count) {
					const exited = once(worker, "exit");
					worker.kill("SIGKILL");
					expect(await exited).toEqual([null, "SIGKILL"]);
				}
				await startBroker(root, auth, port, cleanups);
				// The broker keeps DM state, but Cotal's memory-only presence bucket needs bootstrapping.
				await bootstrapBroker(server, auth);
				await request({ type: "kill", activeSessionId });
				const { identity, lifecycleUid } = JSON.parse(
					readFileSync(join(meshRoot, "enrollments", `${activeSessionId}.json`), "utf8"),
				);
				inbox = () => brokerInbox(server, auth, identity.id, lifecycleUid);
				const pending = await inbox();
				expect(pending.num_pending + pending.num_ack_pending).toBe(1);
				blockAck = false;
				await request({ type: "create", cwd: root, sessionPath });
				bodyAt = performance.now();
			});

			it(`redelivers once after broker SIGKILL ${boundary}`, async () => {
				// The broker can lose an unflushed delivery count without losing the message.
				await acked.promise;
				expect(await inbox()).toMatchObject({ num_pending: 0, num_ack_pending: 0 });
				expect(entriesFor(rootSession.sessionPath, cotalId)).toHaveLength(1);
				expect(acks).toEqual([cotalId]);
			});
		});

		it("keeps a user-stopped Cotal follow-up paused across a controlled reopen until resume", async () => {
			const { activeSessionId, sessionPath } = rootSession;
			await request({ type: "abort", activeSessionId });
			const receipt = await source.send("sender", sourceOwner, "target", "paused", { canWait: true });
			await reached.promise;
			await request({ type: "kill", activeSessionId });
			const path = `${sessionPath}.held-inputs.json`;
			const snapshot = JSON.parse(readFileSync(path, "utf8"));
			expect(statSync(path).mode & 0o777).toBe(0o600);
			const reopened = (await request({ type: "create", cwd: root, sessionPath })) as typeof rootSession;
			await reoffered.promise;
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ paused: true });
			await request({ type: "wait_for_idle", activeSessionId: reopened.activeSessionId });
			expect(model.requests).toEqual([]);
			expect(entriesFor(sessionPath, receipt.cotalId)).toEqual([]);
			expect(acks).toEqual([]);
			expect(snapshot).toEqual({ paused: true });
			await request({ type: "prompt", activeSessionId: reopened.activeSessionId, message: "resume" });
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([]);
			expect(await acked.promise).toBeGreaterThan(1);
			await request({ type: "wait_for_idle", activeSessionId: reopened.activeSessionId });
			expect(entriesFor(sessionPath, receipt.cotalId)).toHaveLength(1);
			expect(acks).toEqual([receipt.cotalId]);
		});
	});

	it.for(["before worker handoff", "while admitted", "before broker ack"] as const)(
		"redelivers after recipient supervisor SIGKILL %s (AC-36)",
		async (boundary, { signal }) => {
			vi.stubEnv(ENV_AGENT_DIR, root);
			vi.stubEnv("PI_AGENT_HOME", root);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
			const model = await configureLocalModel("hold active turn");
			cleanups.push(model.release);
			const worker = join(root, "supervisor-stop-worker.mjs");
			writeFileSync(worker, workerScript("stop"));
			const { reached, acked, acks, observe } = observeSupervisorStop();
			const script = writeStopSupervisor(join(root, `supervisor-${boundary}.mjs`), {
				stop:
					boundary === "before worker handoff" ? "handoff" : boundary === "before broker ack" ? "ack" : undefined,
				worker: boundary === "while admitted" ? worker : undefined,
			});
			const original = await forkSupervisor(script, observe, { signal });
			const { activeSessionId, sessionPath } = (await request({ type: "create", cwd: root, name: "target" })) as {
				activeSessionId: string;
				sessionPath: string;
			};
			await setBrokerAckWait(server, auth, activeSessionId);
			const { identity, lifecycleUid } = JSON.parse(
				readFileSync(join(meshRoot, "enrollments", `${activeSessionId}.json`), "utf8"),
			);
			const source = createMesh("supervisor-stop-sender");
			const owner = {};
			await source.register(session("sender"), owner, receiveNothing);
			const admitted = boundary === "while admitted";
			if (admitted) {
				await request({ type: "prompt", activeSessionId, message: "hold active turn" });
				await model.held;
			}
			const { cotalId } = await source.send("sender", owner, "target", "replay after supervisor stop", {
				canWait: admitted,
			});
			await reached.promise;
			signal.throwIfAborted();
			const persisted = boundary === "before broker ack" ? 1 : 0;
			expect(entriesFor(sessionPath, cotalId)).toHaveLength(persisted);
			expect(acks).toEqual([]);
			expect(await brokerInbox(server, auth, identity.id, lifecycleUid)).toMatchObject({ num_ack_pending: 1 });
			original.crash();
			expect(await original.exited).toEqual([null, "SIGKILL"]);
			await original.closed;
			if (!persisted) {
				expect(entriesFor(sessionPath, cotalId)).toHaveLength(0);
				expect(JSON.parse(readFileSync(`${sessionPath}.held-inputs.json`, "utf8"))).toEqual([]);
			}
			const replacement = writeStopSupervisor(join(root, "supervisor-replacement.mjs"), { flushAck: true });
			await forkSupervisor(replacement, observe, { signal });
			expect(await acked.promise).toBeGreaterThan(1);
			expect(entriesFor(sessionPath, cotalId)).toHaveLength(1);
			expect(acks).toEqual([cotalId]);
			expect(await brokerInbox(server, auth, identity.id, lifecycleUid)).toMatchObject({
				num_pending: 0,
				num_ack_pending: 0,
			});
		},
	);

	it.for(["before write", "after write"] as const)(
		"redelivers after first root create is interrupted %s (C13 / AC-36)",
		async (boundary, { signal }) => {
			vi.stubEnv(ENV_AGENT_DIR, root);
			vi.stubEnv("PI_AGENT_HOME", root);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
			await configureLocalModel();
			const source = createMesh("root-create-sender");
			const owner = {};
			await source.register(session("sender"), owner, receiveNothing);
			const { opened, reached, acked, acks, observe } = observeSupervisorStop();
			const script = writeStopSupervisor(join(root, `root-create-supervisor-${boundary}.mjs`), {
				stop: boundary === "before write" ? "handoff" : "ack",
				dropOpenReply: true,
			});
			const original = await forkSupervisor(script, observe, { signal });
			const create = request({ type: "create", cwd: root, name: "target" });
			let cotalId: string;
			let sequence: number;
			let sessionPath: string;
			let inbox: () => ReturnType<typeof brokerInbox>;
			const roster = join(root, "daemon", "roster.json");
			const persisted = boundary === "after write" ? 1 : 0;
			try {
				const sessionId = await Promise.race([
					opened.promise,
					create.then(() => {
						throw new Error("Root create completed before the open reply was held");
					}),
				]);
				const directory = JSON.parse(readFileSync(join(meshRoot, "directory", `${sessionId}.json`), "utf8"));
				const { identity, lifecycleUid, sessionFile } = JSON.parse(
					readFileSync(join(meshRoot, "enrollments", `${sessionId}.json`), "utf8"),
				);
				sessionPath = sessionFile;
				expect(directory).toMatchObject({
					sessionId,
					name: "target",
					principal: `local.${identity.id}`,
					idOnly: false,
				});
				await setBrokerAckWait(server, auth, sessionId);
				inbox = () => brokerInbox(server, auth, identity.id, lifecycleUid);
				const receipt = await source.send("sender", owner, "target", "replay after interrupted root create", {});
				if (receipt.cotalId === undefined || receipt.sequence === undefined)
					throw new Error("Missing broker receipt");
				({ cotalId, sequence } = receipt);
				expect(receipt).toMatchObject({ deliveryStatus: "stored", target: { sessionId } });
				expect(await reached.promise).toBe(cotalId);
				signal.throwIfAborted();
				console.info("C13 reached", boundary, { cotalId, sequence, sessionId });
				expect(existsSync(roster)).toBe(false);
				expect(entriesFor(sessionPath, cotalId)).toHaveLength(persisted);
				expect(acks).toEqual([]);
				expect(await inbox()).toMatchObject({ delivered: { stream_seq: sequence }, num_ack_pending: 1 });
			} finally {
				original.crash();
				await original.closed;
			}
			expect(await original.exited).toEqual([null, "SIGKILL"]);
			await expect(create).rejects.toMatchObject({ code: "command_result_uncertain" });
			expect(existsSync(roster)).toBe(false);
			const replacement = writeStopSupervisor(join(root, "root-create-supervisor-replacement.mjs"), {
				flushAck: true,
			});
			await forkSupervisor(replacement, observe, { signal });
			expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
			expect(await inbox()).toMatchObject({ delivered: { stream_seq: sequence }, num_ack_pending: 1 });
			expect(acks).toEqual([]);
			expect(JSON.parse(readFileSync(`${sessionPath}.held-inputs.json`, "utf8"))).toEqual([]);
			await request({ type: "create", cwd: root, sessionPath });
			const deliveryCount = await acked.promise;
			expect(deliveryCount).toBeGreaterThan(1);
			expect(entriesFor(sessionPath, cotalId)).toHaveLength(1);
			expect(acks).toEqual([cotalId]);
			expect(await inbox()).toMatchObject({
				ack_floor: { stream_seq: sequence },
				num_pending: 0,
				num_ack_pending: 0,
			});
			console.info("C13 recovered after explicit open", boundary, { cotalId, sequence, deliveryCount });
		},
	);

	it("keeps new workers native until the supervisor itself restarts", async () => {
		const config = readFileSync(join(meshRoot, "mesh.json"), "utf8");
		rmSync(join(meshRoot, "mesh.json"));
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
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

	describe("sender SIGKILL before its publish receipt", () => {
		let target: { activeSessionId: string; sessionPath: string };
		let sender: typeof target;
		let stored: { cotalId: string; sequence: number };
		let model: Awaited<ReturnType<typeof configureLocalModel>>;
		beforeEach(async () => {
			vi.stubEnv(ENV_AGENT_DIR, root);
			vi.stubEnv("PI_AGENT_HOME", root);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
			model = await configureLocalModel(
				undefined,
				`await agent_message.send(
    "no sender replay", receiver_role="sibling", receiver_name="target"
)`,
			);
			const script = join(root, "publisher.mjs");
			writeFileSync(
				script,
				`import { JetStreamClientImpl } from ${JSON.stringify(import.meta.resolve("@nats-io/jetstream/internal"))};
import { CotalEndpoint } from ${JSON.stringify(import.meta.resolve("@cotal-ai/core"))};
import { supervise } from ${JSON.stringify(new URL("../../dist/daemon/supervisor.js", import.meta.url).href)};
const on = CotalEndpoint.prototype.on;
CotalEndpoint.prototype.on = function (event, receive) {
  if (event !== "message") return on.call(this, event, receive);
  return on.call(this, event, (message, delivery, meta) => receive(message, {
    ...delivery,
    ack() {
      delivery.ack();
      process.send({ persisted: message.id });
    },
  }, meta));
};
const publish = JetStreamClientImpl.prototype.publish;
JetStreamClientImpl.prototype.publish = async function (...args) {
  const ack = await publish.apply(this, args);
  if (ack.stream !== ${JSON.stringify(dmStream(auth.space))}) return ack;
  const message = JSON.parse(Buffer.from(args[1]).toString("utf8"));
  process.send({ cotalId: message.id, sequence: ack.seq });
  // Withhold the JetStream receipt from Cotal and Prime after the broker stores it.
  return new Promise(() => {});
};
await supervise();
process.disconnect();`,
			);
			const original = await forkSupervisor(script);
			const published = Promise.withResolvers<typeof stored>();
			const persisted = Promise.withResolvers<string>();
			original.child.on("message", (frame: typeof stored | { persisted: string }) => {
				if ("persisted" in frame) persisted.resolve(frame.persisted);
				else published.resolve(frame);
			});
			target = (await request({ type: "create", cwd: root, name: "target" })) as typeof target;
			sender = (await request({ type: "create", cwd: root, name: "sender" })) as typeof sender;
			await request({ type: "prompt", activeSessionId: sender.activeSessionId, message: "send while refused" });
			stored = await published.promise;
			const confirmed = await persisted.promise;
			original.child.kill("SIGKILL");
			expect(await original.exited).toEqual([null, "SIGKILL"]);
			await original.closed;
			expect(confirmed).toBe(stored.cotalId);
			expect(await brokerDmSequence(server, auth)).toBe(stored.sequence);
			await forkSupervisor(new URL("../../dist/daemon/supervisor.js", import.meta.url));
			bodyAt = performance.now();
		});

		it("does not publish again or fall back to native delivery", async () => {
			await request({ type: "wait_for_idle", activeSessionId: sender.activeSessionId });
			await request({ type: "wait_for_idle", activeSessionId: target.activeSessionId });
			const messages = readFileSync(target.sessionPath, "utf8")
				.split("\n")
				.filter((line) => line.includes('"customType":"agent_message"'));
			expect(messages).toHaveLength(1);
			expect(entriesFor(target.sessionPath, stored.cotalId)).toEqual(messages);
			expect(await brokerDmSequence(server, auth)).toBe(stored.sequence);
			expect(model.requests.filter((prompt) => prompt === "send while refused")).toHaveLength(1);
		});
	});

	describe("Cotal wake after the startup writer lease wait expires", () => {
		const earlyCleanup = "releases the original writer before replacement startup (#219)";
		let original: Awaited<ReturnType<typeof forkWakeSupervisor>>;
		let abandonOriginal: () => void;
		let target: { activeSessionId: string; sessionPath: string; workerPid: number };
		let received: ReturnType<typeof Promise.withResolvers<string>>;
		let parkedNotice: ReturnType<typeof Promise.withResolvers<AgentMessageDelivery>>;
		let mesh: CotalMesh;
		let owner: object;
		let stored: Awaited<ReturnType<CotalMesh["send"]>>;
		let closed: typeof target;
		let closedStored: typeof stored;
		let registered: ReturnType<typeof Promise.withResolvers<void>>;
		let failedRecover: ReturnType<typeof Promise.withResolvers<Reply>>;
		let outbound: ReturnType<typeof Promise.withResolvers<Reply>>;
		let wakeOpen: ReturnType<typeof Promise.withResolvers<Reply>>;
		let renamed: ReturnType<typeof Promise.withResolvers<Reply>>;
		let renamedAgain: ReturnType<typeof Promise.withResolvers<Reply>>;
		let senderEndpoint: CotalEndpoint | undefined;
		let enrollment: string;
		let removed: ReturnType<typeof Promise.withResolvers<void>>;
		let workerClosed: ReturnType<typeof Promise.withResolvers<void>>;
		let releaseStop: () => void;
		const inbox = (id = target.activeSessionId) => {
			const path = join(meshRoot, "enrollments", `${id}.json`);
			const { identity, lifecycleUid } = JSON.parse(readFileSync(path, "utf8"));
			return brokerInbox(server, auth, identity.id, lifecycleUid);
		};
		const sendFromTarget = () =>
			request({ type: "prompt", activeSessionId: target.activeSessionId, message: "send while refused" });
		beforeEach(async ({ task, signal }) => {
			vi.stubEnv(ENV_AGENT_DIR, root);
			vi.stubEnv("PI_AGENT_HOME", root);
			vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
			const checksRenameOrder = task.name.includes("keeps the last of two parked renames");
			await configureLocalModel(
				undefined,
				checksRenameOrder
					? 'await agent_message.send("test local name", receiver_name="second name")'
					: 'await agent_message.send("from the recovered root", receiver_name="sender")',
			);
			signal.throwIfAborted();
			mkdirSync(join(root, "extensions"));
			writeFileSync(
				join(root, "extensions", "rename-on-prompt.js"),
				`export default (pi) => pi.on("before_agent_start", ({ prompt }) => {
  if (prompt === "republish name") pi.setSessionName("recovered name");
  if (prompt === "rename twice") {
    pi.setSessionName("first name");
    pi.setSessionName("second name");
  }
});`,
			);
			const plainSupervisor = new URL("../../dist/daemon/supervisor.js", import.meta.url);
			const abandoned = task.name === earlyCleanup ? new AbortController() : undefined;
			const releaseOn = abandoned ? AbortSignal.any([signal, abandoned.signal]) : signal;
			const sendsWhileHeld = task.name.includes("sends from a woken root");
			const notifiesFromParked = task.name.includes("notifies from the parked gate-watcher");
			const started = await forkWakeSupervisor(plainSupervisor, releaseOn);
			signal.throwIfAborted();
			const opened = (await request({
				type: "create",
				cwd: root,
				name: notifiesFromParked ? "gate-watcher" : "target",
			})) as typeof target;
			signal.throwIfAborted();
			target = opened;
			if (notifiesFromParked) await request({ type: "abort", activeSessionId: target.activeSessionId });
			if (abandoned) {
				original = started;
				abandonOriginal = () => abandoned.abort();
				bodyAt = performance.now();
				return;
			}
			enrollment = join(meshRoot, "enrollments", `${target.activeSessionId}.json`);
			if (sendsWhileHeld) {
				const control = (await request({ type: "create", cwd: root, name: "closed" })) as typeof target;
				signal.throwIfAborted();
				closed = control;
				await request({ type: "kill", activeSessionId: closed.activeSessionId });
				signal.throwIfAborted();
			}
			await setBrokerAckWait(server, auth, target.activeSessionId);
			signal.throwIfAborted();
			mesh = createMesh("waiting-sender");
			owner = {};
			const startEndpoint = vi.spyOn(CotalEndpoint.prototype, "start");
			try {
				parkedNotice = Promise.withResolvers<AgentMessageDelivery>();
				await mesh.register(session("sender"), owner, async (delivery) => parkedNotice.resolve(delivery));
				senderEndpoint = startEndpoint.mock.contexts.find(
					(endpoint): endpoint is CotalEndpoint =>
						endpoint instanceof CotalEndpoint && endpoint.card.name === "sender",
				);
			} finally {
				startEndpoint.mockRestore();
			}
			signal.throwIfAborted();
			received = Promise.withResolvers<string>();
			failedRecover = Promise.withResolvers<Reply>();
			outbound = Promise.withResolvers<Reply>();
			wakeOpen = Promise.withResolvers<Reply>();
			renamed = Promise.withResolvers<Reply>();
			renamedAgain = Promise.withResolvers<Reply>();
			const parked = Promise.withResolvers<NonNullable<SupervisorFixtureFrame["parked"]>>();
			registered = Promise.withResolvers<void>();
			const startupOpen = Promise.withResolvers<Reply>();
			const failRecoverOnce = join(root, "fail-recover-once");
			const workerScript = join(root, "recovery-worker.mjs");
			if (task.name.includes("failed worker recovery")) writeFileSync(failRecoverOnce, "");
			writeFileSync(
				workerScript,
				`import { existsSync, unlinkSync } from "node:fs";
import { DaemonInput } from ${JSON.stringify(new URL("../../dist/daemon/input.js", import.meta.url).href)};
import { serveWorker } from ${JSON.stringify(new URL("../../dist/daemon/worker.js", import.meta.url).href)};
if (!process.connected) process.exit(0);
const recover = DaemonInput.prototype.recover;
DaemonInput.prototype.recover = function (...args) {
  const flag = ${JSON.stringify(failRecoverOnce)};
  if (existsSync(flag)) {
    unlinkSync(flag);
    throw new Error("injected worker recovery failure");
  }
  return recover.apply(this, args);
};
await serveWorker(process);
process.exit(0);`,
			);
			const replacement = join(root, "replacement.mjs");
			const killDuringRegister = task.name.includes("worker exits during parked registration");
			const killDuringStop = task.name.includes("worker exits during parked teardown");
			const refuseParked = task.name.includes("failed parked enrollment") || killDuringRegister;
			const enrollmentFailure = "injected parked enrollment failure";
			removed = Promise.withResolvers<void>();
			workerClosed = Promise.withResolvers<void>();
			writeFileSync(
				replacement,
				`import { fork } from "node:child_process";
import { once } from "node:events";
import { CotalEndpoint } from ${JSON.stringify(import.meta.resolve("@cotal-ai/core"))};
import { CotalMesh } from ${JSON.stringify(new URL("../../dist/daemon/cotal.js", import.meta.url).href)};
import { supervise } from ${JSON.stringify(plainSupervisor.href)};
const targetId = ${JSON.stringify(target.activeSessionId)};
const enrollmentFailure = ${JSON.stringify(enrollmentFailure)};
const hasEndpoint = CotalMesh.prototype.hasEndpoint;
let parkedTarget;
let targetWorker;
let refreshFailed = false;
const firstCard = Promise.withResolvers();
const releaseFirst = Promise.withResolvers();
let secondStarted = false;
const refreshName = CotalMesh.prototype.refreshParkedName;
CotalMesh.prototype.refreshParkedName = function (id, owner, name, ...rest) {
  const result = refreshName.call(this, id, owner, name, ...rest);
  if (name === "second name") {
    // A concurrent setter has entered by the time the first setter and this request have both yielded.
    // Let that request finish before releasing the first. A queued setter cannot have entered yet.
    void firstCard.promise.then(() => releaseFirst.resolve(secondStarted ? result : undefined));
  }
  return result;
};
const setCardName = CotalEndpoint.prototype.setCardName;
CotalEndpoint.prototype.setCardName = async function (name) {
  if (name === "first name") {
    firstCard.resolve();
    await releaseFirst.promise;
  }
  if (name === "second name") secondStarted = true;
  if (name === "unpublished name") throw new Error("injected parked rename failure");
  if (name === "recovered name" && !refreshFailed) {
    refreshFailed = true;
    throw new Error("injected parked-name refresh failure");
  }
  return setCardName.call(this, name);
};
let killDuringRegister = ${killDuringRegister};
let killDuringStop = ${killDuringStop};
let refuse = ${refuseParked};
if (killDuringRegister) {
  const remove = CotalMesh.prototype.remove;
  CotalMesh.prototype.hasEndpoint = async function (id, owner) {
    const worker = targetWorker;
    const reusable = await hasEndpoint.call(this, id, owner);
    if (killDuringRegister && !reusable && worker?.connected && worker === targetWorker &&
        id === parkedTarget?.id && owner === parkedTarget?.owner &&
        parkedTarget.outcome?.kind === "refused" && parkedTarget.outcome.reason === enrollmentFailure) {
      killDuringRegister = false;
      const exited = once(worker, "exit");
      worker.kill("SIGKILL");
      await exited;
    }
    return reusable;
  };
  CotalMesh.prototype.remove = async function (id, owner) {
    await remove.call(this, id, owner);
    if (id === parkedTarget?.id && owner === parkedTarget?.owner)
      setImmediate(() => process.send({ removed: true }));
  };
}
if (killDuringStop) {
  const stop = CotalEndpoint.prototype.stop;
  const close = CotalMesh.prototype.close;
  let stoppingWorker = false;
  const released = once(process, "message");
  CotalEndpoint.prototype.stop = async function (...args) {
    if (killDuringStop && parkedTarget?.outcome?.kind === "usable" &&
        targetWorker?.connected && this.card.name === "target") {
      killDuringStop = false;
      stoppingWorker = true;
      targetWorker.kill("SIGKILL");
      await released;
    }
    return stop.apply(this, args);
  };
  CotalMesh.prototype.close = async function (owner) {
    await close.call(this, owner);
    if (stoppingWorker && owner) {
      stoppingWorker = false;
      // Run after the restart's worker-exit continuations, before releasing the stop.
      setImmediate(() => process.send({ workerClosed: true }));
    }
  };
}
const start = CotalEndpoint.prototype.start;
CotalEndpoint.prototype.start = function (...args) {
  if (refuse && parkedTarget && !parkedTarget.outcome && this.card.name === "target") {
    refuse = false;
    throw new Error(enrollmentFailure);
  }
  return start.apply(this, args);
};
const register = CotalMesh.prototype.register;
CotalMesh.prototype.register = async function (session, owner, handoff) {
  if (session.endpoint.activeSessionId !== targetId) return register.call(this, session, owner, handoff);
  if (typeof owner.send === "function") {
    await register.call(this, session, owner, handoff);
    process.send({ owner: "worker" });
    return;
  }
  if (parkedTarget) return register.call(this, session, owner, handoff);
  const id = session.endpoint.sessionId;
  parkedTarget = { id, owner };
  try {
    await register.call(this, session, owner, handoff);
    // register can resolve without a usable endpoint. Only the target is enrolled at this point.
    parkedTarget.outcome = await hasEndpoint.call(this, id, owner)
      ? { kind: "usable" }
      : { kind: "refused", reason: this.reason ?? "endpoint unavailable (no enrollment reason)" };
  } catch (error) {
    process.send({ parked: { kind: "error", reason: String(error) } });
    throw error;
  }
  process.send({ parked: parkedTarget.outcome });
};
const on = CotalEndpoint.prototype.on;
CotalEndpoint.prototype.on = function (event, receive) {
  if (event !== "message") return on.call(this, event, receive);
  return on.call(this, event, (message, delivery, meta) => receive(message, {
    ...delivery,
    ack() {
      delivery.ack();
      process.send({ acked: message.id });
    },
  }, meta));
};
await supervise(() => {
  const worker = fork(${JSON.stringify(workerScript)}, [],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
  const send = worker.send.bind(worker);
  let openId;
  let sendId;
  const renameIds = new Set();
  worker.send = (frame, ...args) => {
    if (frame.command?.type === "open" && frame.command.descriptor.activeSessionId === targetId) {
      targetWorker = worker;
      openId = frame.id;
    }
    if (frame.type === "family_result") {
      if (frame.reply.id === sendId) process.send({ sendReply: frame.reply });
      if (renameIds.delete(frame.reply.id)) process.send({ renameReply: frame.reply });
    }
    return send(frame, ...args);
  };
  worker.on("message", (reply) => {
    if (reply.type === "mesh_send") sendId = reply.id;
    if (reply.type === "session_renamed") renameIds.add(reply.id);
    if (reply.id !== openId) return;
    if (reply.error === "injected worker recovery failure") {
      worker.once("exit", () => setImmediate(() => process.send({ openReply: reply })));
    } else process.send({ openReply: reply });
  });
  return worker;
});
process.disconnect();`,
			);
			try {
				started.crash();
				expect(await started.exited).toEqual([null, "SIGKILL"]);
				signal.throwIfAborted();
				let startupSettled = false;
				let sawRename = false;
				const observe = (frame: SupervisorFixtureFrame) => {
					if (signal.aborted) return;
					if (frame.removed) removed.resolve();
					if (frame.workerClosed) workerClosed.resolve();
					if (frame.acked) received.resolve(frame.acked);
					if (frame.parked) parked.resolve(frame.parked);
					if (frame.owner === "worker") registered.resolve();
					if (frame.openReply) {
						if (startupSettled) wakeOpen.resolve(frame.openReply);
						else startupOpen.resolve(frame.openReply);
						if (!frame.openReply.success && frame.openReply.error === "injected worker recovery failure")
							failedRecover.resolve(frame.openReply);
					}
					if (frame.sendReply) outbound.resolve(frame.sendReply);
					if (frame.renameReply) {
						(sawRename ? renamedAgain : renamed).resolve(frame.renameReply);
						sawRename = true;
					}
				};
				const supervisor = await forkSupervisor(replacement, observe, { signal });
				signal.throwIfAborted();
				if (killDuringStop) {
					let released = false;
					releaseStop = () => {
						if (released || !supervisor.child.connected) return;
						released = true;
						supervisor.child.send({ release: true });
					};
					cleanups.push(releaseStop);
				}
				const replacementExited = supervisor.exited.then(() => {
					throw new Error("Replacement supervisor exited before the root was parked");
				});
				expect(await Promise.race([startupOpen.promise, replacementExited])).toMatchObject({
					success: false,
					code: "session_already_active",
				});
				startupSettled = true;
				signal.throwIfAborted();
				expect(JSON.parse(readFileSync(join(`${target.sessionPath}.lock`, "owner.json"), "utf8"))).toMatchObject({
					pid: target.workerPid,
				});
				expect(await Promise.race([parked.promise, replacementExited]), "Initial target enrollment").toEqual(
					refuseParked ? { kind: "refused", reason: enrollmentFailure } : { kind: "usable" },
				);
				signal.throwIfAborted();
				if (sendsWhileHeld) {
					const wake = await mesh.send("sender", owner, "target", "wake the hosted root", {});
					signal.throwIfAborted();
					const control = await mesh.send("sender", owner, "closed", "remain closed", {});
					signal.throwIfAborted();
					stored = wake;
					closedStored = control;
					expect(entriesFor(target.sessionPath, stored.cotalId)).toEqual([]);
				}
			} finally {
				await started.stop();
			}
			signal.throwIfAborted();
			bodyAt = performance.now();
		});

		it(earlyCleanup, async () => {
			const lock = `${target.sessionPath}.lock`;
			original.crash();
			expect(await original.exited).toEqual([null, "SIGKILL"]);
			expect(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"))).toMatchObject({ pid: target.workerPid });
			abandonOriginal();
			await original.closed;
			await original.stop();
			await original.stop();
			expect(existsSync(lock)).toBe(false);
		});

		it("sends from a woken root without an explicit open", async () => {
			expect(await received.promise).toBe(stored.cotalId);
			expect(entriesFor(target.sessionPath, stored.cotalId)).toHaveLength(1);
			await sendFromTarget();
			expect(await outbound.promise).toMatchObject({
				success: true,
				data: { deliveryStatus: "stored", cotalId: expect.any(String) },
			});
			expect(entriesFor(closed.sessionPath, closedStored.cotalId)).toEqual([]);
			expect(await inbox(closed.activeSessionId)).toMatchObject({ num_pending: 1, num_ack_pending: 0 });
			await request({ type: "kill", activeSessionId: target.activeSessionId });
			const next = await mesh.send("sender", owner, "target", "remain closed after wake", {});
			expect(await inbox()).toMatchObject({ num_pending: 1, num_ack_pending: 0 });
			expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
			expect(entriesFor(target.sessionPath, next.cotalId)).toEqual([]);
		});

		it("notifies from the parked gate-watcher without waking it or clearing its stop", async () => {
			const heldPath = `${target.sessionPath}.held-inputs.json`;
			const held = readFileSync(heldPath, "utf8");
			const transcript = readFileSync(target.sessionPath, "utf8");
			expect(JSON.parse(held)).toEqual({ paused: true });
			const reply = await request({ type: "notify", target: "sender", message: "notice from the parked root" });
			expect(reply).toMatchObject({ from: { sessionName: "gate-watcher" }, deliveryStatus: "stored" });
			expect(await parkedNotice.promise).toMatchObject({ message: "notice from the parked root" });
			expect(await request({ type: "list" })).toMatchObject({
				sessions: [{ name: "gate-watcher", state: "stopped" }],
			});
			expect(readFileSync(target.sessionPath, "utf8")).toBe(transcript);
			expect(readFileSync(heldPath, "utf8")).toBe(held);
		});

		async function wakeWithName(name: string) {
			const { activeSessionId, sessionPath } = target;
			SessionManager.open(sessionPath).appendSessionInfo(name);
			const receipt = await mesh.send("sender", owner, activeSessionId, "wake the renamed root", {});
			expect(await wakeOpen.promise).toMatchObject({ success: true });
			expect(await received.promise).toBe(receipt.cotalId);
			return receipt;
		}

		it("refreshes the directory and roster when a parked root wakes with an offline name", async () => {
			const { activeSessionId } = target;
			const directory = join(meshRoot, "directory", `${activeSessionId}.json`);
			const { principal } = JSON.parse(readFileSync(directory, "utf8"));
			await wakeWithName("changed");
			const renamed = { activeSessionId, name: "changed" };
			expect(await request({ type: "list" })).toMatchObject({ sessions: [{ ...renamed, state: "running" }] });
			expect(JSON.parse(readFileSync(join(root, "daemon", "roster.json"), "utf8"))).toMatchObject([renamed]);
			expect(JSON.parse(readFileSync(directory, "utf8"))).toMatchObject({ principal, name: "changed" });
			expect(senderEndpoint).toBeDefined();
			expect((await senderEndpoint!.readPresence()).find(({ card }) => card.id === principal)).toMatchObject({
				card: { name: "changed" },
			});
		});

		it("wakes and delivers when a parked root's stored name conflicts with a running root", async () => {
			const holder = (await request({ type: "create", cwd: root, name: "held name" })) as typeof target;
			const receipt = await wakeWithName("held name");
			expect(entriesFor(target.sessionPath, receipt.cotalId)).toHaveLength(1);
			expect(await request({ type: "list" })).toMatchObject({
				sessions: [
					{
						activeSessionId: target.activeSessionId,
						name: "held name",
						state: "running",
						error: expect.stringContaining(holder.activeSessionId),
					},
					{
						activeSessionId: holder.activeSessionId,
						name: "held name",
						state: "running",
						error: expect.stringContaining(target.activeSessionId),
					},
				],
			});
			expect(
				JSON.parse(readFileSync(join(meshRoot, "directory", `${target.activeSessionId}.json`), "utf8")),
			).toMatchObject({
				name: "held name",
				idOnly: true,
			});
		});

		it("keeps the last of two parked renames in the directory, card and local lookup (#348)", async () => {
			const { activeSessionId } = target;
			await wakeWithName("changed");
			await request({ type: "prompt", activeSessionId, message: "rename twice" });
			const replies = await Promise.all([renamed.promise, renamedAgain.promise]);
			expect(replies).toMatchObject([{ success: true }, { success: true }]);

			const directory = join(meshRoot, "directory", `${activeSessionId}.json`);
			const { principal, name } = JSON.parse(readFileSync(directory, "utf8"));
			expect.soft(name).toBe("second name");
			expect.soft((await senderEndpoint!.readPresence()).find(({ card }) => card.id === principal)).toMatchObject({
				card: { name: "second name" },
			});
			const sender = (await request({ type: "create", cwd: root, name: "local-source" })) as typeof target;
			await request({ type: "prompt", activeSessionId: sender.activeSessionId, message: "send while refused" });
			expect(await outbound.promise).toMatchObject({
				success: true,
				data: { target: { sessionId: activeSessionId, sessionName: "second name" } },
			});
			await request({ type: "wait_for_idle", activeSessionId: sender.activeSessionId });
		});

		it("keeps a parked open after a name refresh fails and republishes on rename", async () => {
			const { activeSessionId } = target;
			const directory = join(meshRoot, "directory", `${activeSessionId}.json`);
			await wakeWithName("recovered name");
			expect(await request({ type: "list", status: true })).toMatchObject({
				meshError: "injected parked-name refresh failure",
				sessions: [{ activeSessionId, name: "recovered name", state: "running" }],
			});
			expect(JSON.parse(readFileSync(directory, "utf8"))).toMatchObject({ name: "target" });
			await request({ type: "prompt", activeSessionId, message: "republish name" });
			await request({ type: "wait_for_idle", activeSessionId });
			expect(await renamed.promise).toMatchObject({ success: true });
			const { principal, name } = JSON.parse(readFileSync(directory, "utf8"));
			expect(name).toBe("recovered name");
			expect((await senderEndpoint!.readPresence()).find(({ card }) => card.id === principal)).toMatchObject({
				card: { name: "recovered name" },
			});
			expect(await request({ type: "list", status: true })).not.toHaveProperty("meshError");
		});

		it("reports a partial attached rename when parked name publication fails", async () => {
			const { activeSessionId, sessionPath } = target;
			await wakeWithName("changed");
			await request({ type: "wait_for_idle", activeSessionId });
			const window = await wire(socketPath());
			try {
				const locations = workerLocationFrame(resolveLocations());
				const attached = await attachWireWindow(window, activeSessionId, locations);
				wireType(window, attached.bindingId, "/name unpublished name");
				const painted = await wirePaint(window, /injected parked rename failure|Session name set/);
				expect(painted).toContain("Name saved to the transcript; publication failed");
				expect(painted).toContain("injected parked rename failure");
				expect(JSON.parse(readFileSync(sessionPath, "utf8").trimEnd().split("\n").at(-1)!)).toMatchObject({
					type: "session_info",
					name: "unpublished name",
				});
			} finally {
				window.close();
			}
		});

		it("enrolls again after a failed worker recovery closes the parked endpoint", async () => {
			const receipt = await mesh.send("sender", owner, "target", "deliver after failed open", {});
			await failedRecover.promise;
			const activeSessionId = target.activeSessionId;
			await request({ type: "wait_for_idle", activeSessionId });
			await sendFromTarget();
			expect(await outbound.promise).toMatchObject({ success: true, data: { deliveryStatus: "stored" } });
			expect(await received.promise).toBe(receipt.cotalId);
			expect(entriesFor(target.sessionPath, receipt.cotalId)).toHaveLength(1);
		});

		it("replaces a failed parked enrollment when a client opens the root", async () => {
			await sendFromTarget();
			expect(await outbound.promise).toMatchObject({ success: true, data: { deliveryStatus: "stored" } });
		});

		it("reopens when a worker exits during parked registration", async () => {
			const activeSessionId = target.activeSessionId;
			await expect(request({ type: "wait_for_idle", activeSessionId })).rejects.toMatchObject({
				code: "command_result_uncertain",
			});
			await removed.promise;
			await request({ type: "wait_for_idle", activeSessionId });
			const result = await mesh.send("sender", owner, "target", "after worker exit", {});
			expect(await received.promise).toBe(result.cotalId);
			expect(entriesFor(target.sessionPath, result.cotalId)).toHaveLength(1);
		});

		it("reports a failed restart when a worker exits during parked teardown, then restarts", async () => {
			const activeSessionId = target.activeSessionId;
			await request({ type: "wait_for_idle", activeSessionId });
			const restarted = request({ type: "restart", activeSessionId });
			void restarted.catch(() => {});
			try {
				await workerClosed.promise;
				expect(await request({ type: "list" })).toMatchObject({
					sessions: [{ activeSessionId, state: "stopping" }],
				});
			} finally {
				releaseStop();
			}
			await expect(restarted).rejects.toMatchObject({
				code: "command_result_uncertain",
				message: `Session ${activeSessionId} did not confirm the close (Worker exited after dispatch); unsaved Python variables may be lost`,
			});
			expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, state: "stopped" }] });
			expect(await request({ type: "restart", activeSessionId })).toMatchObject({
				activeSessionId,
				state: "running",
			});
			const result = await mesh.send("sender", owner, "target", "after parked teardown", {});
			expect(await received.promise).toBe(result.cotalId);
			expect(entriesFor(target.sessionPath, result.cotalId)).toHaveLength(1);
		});

		it("refuses create for a startup-parked root and names its roster owner", async () => {
			const { activeSessionId, sessionPath } = target;
			expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, state: "stopped" }] });
			await expect(request({ type: "create", cwd: root, sessionPath, name: "second name" })).rejects.toMatchObject({
				code: "session_already_active",
				message: expect.stringContaining(activeSessionId),
			});
			expect(await request({ type: "list" })).toMatchObject({ sessions: [{ activeSessionId, state: "stopped" }] });
			expect(existsSync(`${enrollment}.lock`)).toBe(true);
		});

		it("kills a parked root before any offer and leaves its inbox pending", async () => {
			expect(existsSync(`${enrollment}.lock`)).toBe(true);
			await request({ type: "kill", activeSessionId: target.activeSessionId });
			expect(existsSync(`${enrollment}.lock`)).toBe(false);
			const result = await mesh.send("sender", owner, "target", "remain closed", {});
			expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
			expect(await inbox()).toMatchObject({ num_pending: 1, num_ack_pending: 0 });
			expect(entriesFor(target.sessionPath, result.cotalId)).toEqual([]);
		});

		it("restarts a parked root before any offer with a worker-owned endpoint", async () => {
			await request({ type: "restart", activeSessionId: target.activeSessionId });
			await registered.promise;
			const result = await mesh.send("sender", owner, "target", "after restart", {});
			expect(await received.promise).toBe(result.cotalId);
			expect(entriesFor(target.sessionPath, result.cotalId)).toHaveLength(1);
		});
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
		vi.stubEnv("PI_AGENT_HOME", root);
		const turn = await configureLocalModel("hold active turn");
		const modelRuntime = await ModelRuntime.create();
		const path = join(root, "target.jsonl");
		const target = await openHostedSession({
			descriptor: { activeSessionId: "target", cwd: root, sessionPath: path, name: "target" },
			modelRuntime,
			agentDir: root,
			mode: "create",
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

	it.each(["written", "selected"] as const)(
		"#174 Cotal recipient capacity counts only unwritten typed inputs (%s)",
		async (state) => {
			const input = new DaemonInput();
			const target = session("capacity-target");
			const mesh = createMesh("capacity");
			const owner = {};
			const selected = Promise.withResolvers<SessionInput>();
			const release = Promise.withResolvers<void>();
			input.bind({
				busy: () => false,
				transcript: () => [],
				append: vi.fn(),
				inject: vi.fn(),
				async run(inputs) {
					selected.resolve(inputs[0]!);
					await release.promise;
					return true;
				},
			});
			const acks: string[] = [];
			const acked = Promise.withResolvers<void>();
			const on = CotalEndpoint.prototype.on;
			vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, handler) {
				if (name !== "message") return on.call(this, name, handler);
				const endpoint = this;
				return on.call(this, name, (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) =>
					handler(
						msg,
						{
							...delivery,
							ack() {
								expect(entriesFor(target.path, msg.id)).toHaveLength(1);
								acks.push(msg.id);
								delivery.ack();
								void flushDeliveryAck(endpoint).then(acked.resolve, acked.reject);
							},
						},
						meta,
					),
				);
			});
			await mesh.register(session("capacity-source"), owner, receiveNothing);
			let offered = Promise.withResolvers<number>();
			let refused = Promise.withResolvers<unknown>();
			await mesh.register(target, owner, async (delivery, cotalId) => {
				const pending = input.admitCotal(
					{
						customType: AGENT_MESSAGE_CUSTOM_TYPE,
						content: delivery.message,
						display: true,
						details: { ...delivery, cotalId },
					},
					"steer",
				);
				offered.resolve(input.queuedCount);
				try {
					await pending;
				} catch (error) {
					refused.resolve(error);
					throw error;
				}
			});
			async function sendOne(message: string) {
				offered = Promise.withResolvers<number>();
				refused = Promise.withResolvers<unknown>();
				const receipt = await mesh.send("capacity-source", owner, "capacity-target", message, {});
				expect(receipt.deliveryStatus).toBe("stored");
				return { receipt, count: await offered.promise };
			}
			const lease = acquireSessionLease(target.path);
			try {
				const first = await sendOne("first");
				const held = await selected.promise;
				const deliver = async () => {
					if (held.type !== "custom") throw new Error("Expected broker input");
					new DaemonStorage(lease).append(target.path, {
						type: "custom_message",
						id: "held",
						parentId: null,
						timestamp: new Date().toISOString(),
						...held.message,
					});
					input.delivered(held);
					await acked.promise;
				};
				if (state === "written") await deliver();
				for (let i = 0; i < 20; i++) input.admit({ type: "user", text: `held ${i}`, behavior: "followUp" });
				await input.admitHeartbeat("heartbeat:fixture", () => ({
					type: "custom",
					message: { customType: "heartbeat", content: "tick", display: true },
					behavior: "followUp",
					triggerTurn: true,
				}));
				for (const customType of ["other", AGENT_MESSAGE_CUSTOM_TYPE])
					input.admit({
						type: "custom",
						message: { customType, content: "parked", display: true, details: { id: "malformed" } },
						behavior: "nextTurn",
					});
				const count = state === "written" ? 20 : 19;
				for (let i = 0; i < count; i++) expect((await sendOne(`message-${i}`)).count).toBe(24 + i);
				const snapshot = () => {
					input.hold(lease);
					return readFileSync(`${lease.sessionPath}.held-inputs.json`, "utf8");
				};
				const before = snapshot();
				const full = 23 + count;
				expect((await sendOne("overflow")).count).toBe(full);
				await expect(refused.promise).resolves.toMatchObject({
					message: expect.stringContaining("too many pending messages"),
				});
				expect(snapshot()).toBe(before);
				expect(acks).toEqual(state === "written" ? [first.receipt.cotalId] : []);
				if (state === "selected") {
					await deliver();
					expect((await sendOne("replacement")).count).toBe(full + 1);
					expect((await sendOne("overflow again")).count).toBe(full + 1);
					await expect(refused.promise).resolves.toMatchObject({
						message: expect.stringContaining("too many pending messages"),
					});
					expect(snapshot()).toBe(before);
					expect(acks).toEqual([first.receipt.cotalId]);
				}
				const { identity, lifecycleUid } = JSON.parse(
					readFileSync(join(meshRoot, "enrollments", "capacity-target.json"), "utf8"),
				);
				const inbox = await brokerInbox(server, auth, identity.id, lifecycleUid);
				expect(inbox.num_pending + inbox.num_ack_pending).toBe(state === "written" ? 21 : 22);
			} finally {
				input.suspend("dispose");
				release.resolve();
				await input.waitForIdle();
				lease.release();
			}
		},
	);

	it.each(["own append", "later append"] as const)(
		"#180 Cotal terminal handoff after %s failure (#197/#199)",
		async (failure) => {
			vi.stubEnv(ENV_AGENT_DIR, root);
			vi.stubEnv("PI_AGENT_HOME", root);
			await configureLocalModel();
			const modelRuntime = await ModelRuntime.create();
			const path = join(root, "terminal.jsonl");
			const returned = Promise.withResolvers<boolean>();
			const bind = DaemonInput.prototype.bind;
			vi.spyOn(DaemonInput.prototype, "bind").mockImplementation(function (this: DaemonInput, port) {
				bind.call(this, {
					...port,
					async run(inputs, valid) {
						const result = await port.run(inputs, valid);
						returned.resolve(result);
						return result;
					},
				});
			});
			const target = await openHostedSession({
				descriptor: { activeSessionId: "terminal", cwd: root, sessionPath: path, name: "terminal" },
				modelRuntime,
				agentDir: root,
				mode: "create",
			});
			cleanups.push(() => target.close("restart"));
			const append = DaemonStorage.prototype.append;
			const injected = vi.fn(() => {
				throw new Error("fixture append failed once");
			});
			vi.spyOn(DaemonStorage.prototype, "append").mockImplementation(function (this: DaemonStorage, file, entry) {
				const matches =
					failure === "own append"
						? entry.type === "custom_message" && entry.customType === AGENT_MESSAGE_CUSTOM_TYPE
						: entry.type === "message" && entry.message.role === "assistant";
				if (file === path && matches && !injected.mock.calls.length) injected();
				append.call(this, file, entry);
			});
			const mesh = createMesh("terminal");
			const owner = {};
			const acks: { id: string; entries: string[] }[] = [];
			const acked = Promise.withResolvers<void>();
			const on = CotalEndpoint.prototype.on;
			vi.spyOn(CotalEndpoint.prototype, "on").mockImplementation(function (this: CotalEndpoint, name, handler) {
				if (name !== "message") return on.call(this, name, handler);
				const thisEndpoint = this;
				return on.call(this, name, (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) =>
					handler(
						msg,
						{
							...delivery,
							ack() {
								acks.push({ id: msg.id, entries: entriesFor(path, msg.id) });
								delivery.ack();
								void flushDeliveryAck(thisEndpoint).then(acked.resolve, acked.reject);
							},
						},
						meta,
					),
				);
			});
			await mesh.register(session("terminal-source"), owner, receiveNothing);
			const offered = Promise.withResolvers<void>();
			const fresh = Promise.withResolvers<void>();
			cleanups.push(() => fresh.resolve());
			const handoffs: { id: string; outcome: unknown; entries: string[] }[] = [];
			await mesh.register({ path, endpoint: target.current().endpoint }, owner, async (delivery, id, mode) => {
				if (handoffs.length) await fresh.promise;
				offered.resolve();
				try {
					await deliverCotalMessage(target, target.current().endpoint, delivery, id, mode);
					handoffs.push({ id, outcome: "delivered", entries: entriesFor(path, id) });
				} catch (error) {
					handoffs.push({ id, outcome: error, entries: entriesFor(path, id) });
					throw error;
				}
			});
			if (failure === "own append") await setBrokerAckWait(server, auth, "terminal");
			const receipt = await mesh.send("terminal-source", owner, "terminal", "terminal message", {});
			await offered.promise;
			expect(await returned.promise).toBe(true);
			await target.inputController.waitForIdle();
			expect(injected).toHaveBeenCalledTimes(1);
			if (failure === "own append") {
				expect(handoffs).toEqual([
					{ id: receipt.cotalId, outcome: expect.objectContaining({ code: "input_not_delivered" }), entries: [] },
				]);
				expect(entriesFor(path, receipt.cotalId)).toEqual([]);
				expect(acks).toEqual([]);
				expect(
					target.session.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === AGENT_MESSAGE_CUSTOM_TYPE),
				).toEqual([]);
			}
			fresh.resolve();
			await acked.promise;
			await target.inputController.waitForIdle();
			const durable = entriesFor(path, receipt.cotalId);
			expect(durable).toHaveLength(1);
			expect(acks).toEqual([{ id: receipt.cotalId, entries: durable }]);
			expect(handoffs.at(-1)).toEqual({ id: receipt.cotalId, outcome: "delivered", entries: durable });
			expect(handoffs).toHaveLength(failure === "own append" ? 2 : 1);
			const { identity, lifecycleUid } = JSON.parse(
				readFileSync(join(meshRoot, "enrollments", "terminal.json"), "utf8"),
			);
			expect(await brokerInbox(server, auth, identity.id, lifecycleUid)).toMatchObject({
				num_ack_pending: 0,
				num_pending: 0,
			});
		},
	);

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

	describe("sends after a reconnect (#217)", () => {
		const owner = {};

		function captureEndpoint(name: string) {
			const start = CotalEndpoint.prototype.start;
			let endpoint: CotalEndpoint | undefined;
			vi.spyOn(CotalEndpoint.prototype, "start").mockImplementation(function (this: CotalEndpoint) {
				if (this.card.name === name) endpoint = this;
				return start.call(this);
			});
			return () => {
				if (!endpoint) throw new Error(`No endpoint for ${name}`);
				return endpoint;
			};
		}

		async function residentPair(deliver: () => Promise<void> = async () => {}) {
			const mesh = createMesh("reconnect");
			const captured = captureEndpoint("a");
			await mesh.register(session("a"), owner, receiveNothing);
			await mesh.register(session("b"), owner, deliver);
			const sender = captured();
			return {
				sender,
				publish: vi.spyOn(sender, "unicastAttributed"),
				send: () => mesh.send("a", owner, "b", "hello", {}),
			};
		}

		it("#217 sends once after a credential refresh reconnects the bound connection in place", async () => {
			const delivered = Promise.withResolvers<void>();
			const deliver = vi.fn(async () => delivered.resolve());
			const { sender, publish, send } = await residentPair(deliver);
			const events: string[] = [];
			const returned = Promise.withResolvers<void>();
			sender.on("connection", ({ connected }) => events.push(`connection ${connected}`));
			sender.on("transport", ({ connected }) => {
				events.push(`transport ${connected}`);
				if (connected) returned.resolve();
			});
			await sender.refreshCredsRequestSafe();
			await returned.promise;
			await expect(send()).resolves.toMatchObject({ deliveryStatus: "stored" });
			await delivered.promise;
			expect(events).toEqual(["transport false", "transport true"]);
			expect(publish).toHaveBeenCalledTimes(1);
			expect(deliver).toHaveBeenCalledTimes(1);
		});

		it("#217 holds a waiting send until the lost bind returns, not just the transport", async () => {
			const { sender, publish, send } = await residentPair();
			sender.emit("connection", { connected: false });
			const pending = send();
			try {
				sender.emit("transport", { connected: true });
				await nextTurn();
				expect(publish, "published before the bind").not.toHaveBeenCalled();
				sender.emit("connection", { connected: true });
				await expect(pending).resolves.toMatchObject({ deliveryStatus: "stored" });
				expect(publish).toHaveBeenCalledTimes(1);
			} finally {
				sender.emit("connection", { connected: true });
				await pending.catch(() => {});
			}
		});

		it("#217 fails a waiting send as not stored when only the transport returns for 30 seconds", async () => {
			const { sender, publish, send } = await residentPair();
			publish.mockRejectedValue(new Error("fixture publish"));
			const failed = vi.fn();
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
			sender.emit("connection", { connected: false });
			const pending = send().catch(failed);
			try {
				sender.emit("transport", { connected: true });
				await vi.advanceTimersByTimeAsync(29_999);
				expect(publish, "published before the bind").not.toHaveBeenCalled();
				expect(failed).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "mesh_not_stored" }));
				expect(publish).not.toHaveBeenCalled();
			} finally {
				await vi.advanceTimersByTimeAsync(30_000);
				await pending;
				vi.useRealTimers();
			}
		});

		it("#217 sends a waiting message once when the dropped transport of a bound endpoint returns", async () => {
			const { sender, publish, send } = await residentPair();
			sender.emit("transport", { connected: false });
			const pending = send();
			try {
				await nextTurn();
				expect(publish).not.toHaveBeenCalled();
				sender.emit("transport", { connected: true });
				await nextTurn();
				expect(publish, "still waiting after the transport returned").toHaveBeenCalledTimes(1);
				await expect(pending).resolves.toMatchObject({ deliveryStatus: "stored" });
			} finally {
				sender.emit("connection", { connected: true });
				await pending.catch(() => {});
			}
		});

		it("#217 keeps a transport drop during start-up when the start-up ends", async () => {
			const mesh = createMesh("startup-drop");
			await mesh.register(session("b"), owner, async () => {});
			const captured = captureEndpoint("a");
			const blocked = Promise.withResolvers<void>();
			const schedule = globalThis.setTimeout;
			const lock = acquireSessionLease(join(meshRoot, "names"));
			const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((run, ms, ...args) => {
				if (ms === 10) blocked.resolve();
				return schedule(run, ms, ...args);
			});
			const registered = mesh.register(session("a"), owner, receiveNothing);
			try {
				expect(
					await Promise.race([registered.then(() => "registered"), blocked.promise.then(() => "blocked")]),
				).toBe("blocked");
				captured().emit("transport", { connected: false });
			} finally {
				lock.release();
				timer.mockRestore();
				await registered;
			}
			const sender = captured();
			const publish = vi.spyOn(sender, "unicastAttributed");
			const pending = mesh.send("a", owner, "b", "hello", {});
			try {
				await nextTurn();
				expect(publish, "publish tried while the transport is down").not.toHaveBeenCalled();
				sender.emit("transport", { connected: true });
				await expect(pending).resolves.toMatchObject({ deliveryStatus: "stored" });
				expect(publish).toHaveBeenCalledTimes(1);
			} finally {
				sender.emit("connection", { connected: true });
				await pending.catch(() => {});
			}
		});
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

	it("#504 hands over an over-long text as a notice and its exact start", async () => {
		const text = numbered(20_000);
		const { events, handoff } = await receivePatched({ parts: textParts(`  ${text}  `) });
		expect(events).toEqual(["handoff"]);
		const { message } = handoff.mock.calls[0]![0];
		expect(message).toBe(cutNotice(20_000) + text.slice(0, 16_384 - cutNotice(20_000).length));
		expect(message).toHaveLength(16_384);
	});

	it.each([
		["an even", ""],
		["an odd", "a"],
	])("#504 never cuts a surrogate pair of an over-long text at %s offset", async (_, offset) => {
		const text = offset + "\u{1F600}".repeat(10_000);
		const { events, handoff } = await receivePatched({ parts: textParts(text) });
		expect(events).toEqual(["handoff"]);
		const { message } = handoff.mock.calls[0]![0];
		const notice = cutNotice(text.length);
		expect(message).not.toMatch(/\p{Surrogate}/u);
		expect(message.startsWith(notice)).toBe(true);
		expect(text.startsWith(message.slice(notice.length))).toBe(true);
		// One unit short of the limit when the limit falls inside a pair.
		expect(message).toHaveLength((16_384 - notice.length - offset.length) % 2 ? 16_383 : 16_384);
	});

	it("#504 keeps the can-wait mark, reply link, sender and ID of an over-long text", async () => {
		const text = numbered(20_000);
		const parts = textParts(canWaitHeader, text);
		const { id, events, handoff } = await receivePatched({ parts, replyTo: "abc" });
		expect(events).toEqual(["handoff"]);
		expect(handoff.mock.calls[0]![0]).toMatchObject({
			id,
			from: { sessionId: "source" },
			message: cutNotice(20_000) + text.slice(0, 16_384 - cutNotice(20_000).length),
			canWait: true,
			replyTo: "abc",
		});
	});

	it("#504 acknowledges an over-long text once, only after the session took it in", async () => {
		const { events, acked, finishIntake } = await receivePatched({ parts: textParts(numbered(20_000)) });
		expect(events).toEqual(["handoff"]);
		await nextTurn();
		expect(events).toEqual(["handoff"]);
		finishIntake();
		await acked;
		expect(events).toEqual(["handoff", "ack"]);
	});

	it.each([
		["plain", []],
		["marked as can-wait", [canWaitHeader]],
	])("#504 hands over a text of exactly the limit unchanged, %s", async (_, header) => {
		const text = numbered(16_384);
		const { events, handoff } = await receivePatched({ parts: textParts(...header, text) });
		expect(events).toEqual(["handoff"]);
		const delivery = handoff.mock.calls[0]![0];
		expect(delivery.message).toBe(text);
		expect(delivery.canWait).toBe(header.length === 1);
	});

	it("#504 measures the joined and trimmed text, not the raw parts", async () => {
		const [start, end] = [numbered(10_000), numbered(6_383)];
		const parts = textParts(canWaitHeader, `  ${start}`, `${end}  `);
		const { events, handoff } = await receivePatched({ parts });
		expect(events).toEqual(["handoff"]);
		expect(handoff.mock.calls[0]![0]).toMatchObject({ message: `${start}\n${end}`, canWait: true });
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
		const received = Promise.withResolvers<AgentMessageDelivery>();
		const replied = Promise.withResolvers<AgentMessageDelivery>();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await mesh.register(session("holder", "shared"), owner, async (message) => received.resolve(message));
		await mesh.register(legacy, owner, async (message) => replied.resolve(message));
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("only by ID"));
		await expect(mesh.send("legacy", owner, "shared", "by name", {})).resolves.toMatchObject({
			target: { sessionId: "holder" },
		});
		const { from } = await received.promise;
		expect(from).toMatchObject({ sessionId: "legacy", sessionName: "legacy" });
		await expect(mesh.send("holder", owner, from.sessionName!, "reply", {})).resolves.toMatchObject({
			target: { sessionId: "legacy", sessionName: "legacy" },
		});
		expect(await replied.promise).toMatchObject({ message: "reply" });
	});

	it("still routes locally by the old name after a parked card refresh fails", async () => {
		const mesh = createMesh("parked-card-write");
		const owner = {};
		const delivered = Promise.withResolvers<AgentMessageDelivery>();
		const replied = Promise.withResolvers<AgentMessageDelivery>();
		await mesh.register(session("sender", "held name"), owner, async (message) => replied.resolve(message));
		await mesh.register(session("parked", "old name"), owner, async (message) => delivered.resolve(message));
		vi.spyOn(CotalEndpoint.prototype, "setCardName").mockRejectedValueOnce(new Error("card write failed"));

		await mesh.refreshParkedName("parked", owner, "held name");
		expect(mesh.reason).toBe("card write failed");
		await expect(mesh.send("sender", owner, "old name", "use last published name", {})).resolves.toMatchObject({
			target: { sessionId: "parked" },
		});
		expect(await delivered.promise).toMatchObject({ message: "use last published name" });
		await expect(mesh.send("parked", owner, "sender", "reply", {})).resolves.toMatchObject({
			from: { sessionName: "old name" },
		});
		expect(await replied.promise).toMatchObject({ message: "reply" });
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

	it("sends and receives with hosted names without reading either transcript body", async () => {
		const mesh = createMesh("resident-names");
		const owner = {};
		const sender = session("sender", "Sender Name");
		const target = session("receiver", "Receiver Name");
		const delivered = Promise.withResolvers<AgentMessageDelivery>();
		await mesh.register(sender, owner, receiveNothing);
		await mesh.register(target, owner, async (message) => delivered.resolve(message));
		const paths = [sender.path, target.path];
		for (const path of paths)
			writeFileSync(path, `${JSON.stringify({ type: "message", content: "x".repeat(1_000_000) })}\n`, { flag: "a" });
		const read = vi.spyOn(fs, "readFileSync");
		const open = vi.spyOn(fs, "openSync");
		syncBuiltinESMExports();
		try {
			await expect(mesh.send("sender", owner, "Receiver Name", "message", {})).resolves.toMatchObject({
				from: { sessionName: "Sender Name" },
				target: { sessionName: "Receiver Name" },
			});
			expect(await delivered.promise).toMatchObject({ from: { sessionName: "Sender Name" }, message: "message" });
			for (const path of paths) {
				const bytes = read.mock.calls.reduce((total, [file], index) => {
					const result = read.mock.results[index];
					return file === path && result?.type === "return" ? total + Buffer.byteLength(result.value) : total;
				}, 0);
				expect(bytes, `bytes read from ${path}`).toBe(0);
				expect(
					open.mock.calls.some(([file]) => file === path),
					`opened ${path}`,
				).toBe(false);
			}
		} finally {
			open.mockRestore();
			read.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it.each(["local", "remote"])(
		"uses the directory name for a %s peer before the resident name changes",
		async (location) => {
			const local = createMesh("name-local");
			const remote = location === "local" ? local : createMesh("name-remote");
			const owner = {};
			const delivered = Promise.withResolvers<AgentMessageDelivery>();
			await local.register(session("local"), owner, async (message) => delivered.resolve(message));
			await remote.register(session("remote", "old remote name"), owner, async () => {});
			const path = join(meshRoot, "directory", "remote.json");
			writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), name: "published name" }));
			await expect(local.send("local", owner, "published name", "to remote", {})).resolves.toMatchObject({
				target: { sessionId: "remote", sessionName: "published name" },
			});
			await remote.send("remote", owner, "local", "from remote", {});
			expect(await delivered.promise).toMatchObject({
				from: { sessionId: "remote", sessionName: "published name" },
			});
		},
	);

	it("uses a worker's renamed session on its next Cotal message", async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		await configureLocalModel(undefined, 'await agent_message.send("renamed sender", receiver_name="target")');
		const delivered = Promise.withResolvers<AgentMessageDelivery>();
		mkdirSync(join(root, "extensions"));
		writeFileSync(
			join(root, "extensions", "rename.js"),
			`
export default function (pi) {
  pi.on("before_agent_start", (event) => {
    if (event.prompt === "send while refused") pi.setSessionName("updated source");
  });
}
`,
		);
		await startSupervisorFixture((frame) => {
			if (frame.type === undefined && frame.command.type === "mesh_deliver")
				delivered.resolve(frame.command.delivery);
		});
		await request({ type: "create", cwd: root, name: "target" });
		const { activeSessionId } = (await request({ type: "create", cwd: root, name: "source" })) as {
			activeSessionId: string;
		};
		await request({ type: "prompt", activeSessionId, message: "send while refused" });
		await request({ type: "wait_for_idle", activeSessionId });
		expect(await delivered.promise).toMatchObject({
			from: { sessionName: "updated source" },
			message: "renamed sender",
		});
		expect(JSON.parse(readFileSync(join(meshRoot, "directory", `${activeSessionId}.json`), "utf8"))).toMatchObject({
			name: "updated source",
		});
		const renamed = { activeSessionId, name: "updated source" };
		expect(await request({ type: "list" })).toMatchObject({ sessions: [{ name: "target" }, renamed] });
		expect(JSON.parse(readFileSync(join(root, "daemon", "roster.json"), "utf8"))).toMatchObject([
			{ name: "target" },
			renamed,
		]);
		await expect(request({ type: "create", cwd: root, name: "updated source" })).rejects.toMatchObject({
			code: "session_name_in_use",
		});
	});

	it("keeps a root rename reported while the worker is opening", async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		await configureLocalModel();
		mkdirSync(join(root, "extensions"));
		writeFileSync(
			join(root, "extensions", "rename-on-open.js"),
			`export default (pi) => pi.on("session_start", () => { pi.setSessionName("opened name"); });`,
		);
		await startSupervisorFixture();
		const { activeSessionId } = (await request({ type: "create", cwd: root, name: "requested" })) as {
			activeSessionId: string;
		};
		const renamed = { activeSessionId, name: "opened name" };
		expect(await request({ type: "list" })).toMatchObject({ sessions: [renamed] });
		expect(JSON.parse(readFileSync(join(root, "daemon", "roster.json"), "utf8"))).toMatchObject([renamed]);
		expect(JSON.parse(readFileSync(join(meshRoot, "directory", `${activeSessionId}.json`), "utf8"))).toMatchObject({
			name: "opened name",
		});
	});

	it("refuses a conflicting stored name on import before admitting held input or enrolling", async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		const model = await configureLocalModel();
		const stopped = session("stopped", "ALPHA");
		SessionManager.open(stopped.path);
		const transcript = readFileSync(stopped.path, "utf8");
		const heldPath = `${stopped.path}.held-inputs.json`;
		const held = JSON.stringify([
			{ kind: "local", id: "held", input: { type: "user", text: "held prompt", behavior: "prompt" } },
		]);
		writeFileSync(heldPath, held, { mode: 0o600 });
		const started = join(root, "started");
		mkdirSync(join(root, "extensions"));
		writeFileSync(
			join(root, "extensions", "observe-start.js"),
			`import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.sessionManager.getSessionFile() === ${JSON.stringify(stopped.path)})
      writeFileSync(${JSON.stringify(started)}, "session_start");
  });
}
`,
		);
		const workers: ChildProcess[] = [];
		await startSupervisorFixture(undefined, () => {
			const child = fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				execArgv: [],
			});
			workers.push(child);
			return child;
		});
		const { activeSessionId } = (await request({ type: "create", cwd: root, name: "alpha" })) as {
			activeSessionId: string;
		};
		expect(existsSync(join(meshRoot, "directory", `${activeSessionId}.json`))).toBe(true);
		const rosterPath = join(root, "daemon", "roster.json");
		const persisted = readFileSync(rosterPath, "utf8");
		const listed = await request({ type: "list" });

		await expect(request({ type: "create", cwd: root, sessionPath: stopped.path })).rejects.toMatchObject({
			code: "session_name_in_use",
		});
		expect(readFileSync(heldPath, "utf8")).toBe(held);
		expect(readFileSync(stopped.path, "utf8")).toBe(transcript);
		expect(existsSync(started)).toBe(false);
		expect(model.requests).toEqual([]);
		expect(existsSync(join(meshRoot, "enrollments", "stopped.json"))).toBe(false);
		expect(existsSync(join(meshRoot, "directory", "stopped.json"))).toBe(false);
		expect(workers).toHaveLength(2);
		// The refusal arrives only after the worker is gone. lifecycle.test.ts checks a clean exit after a refused open, with its own worker.
		expect(workers[1].exitCode ?? workers[1].signalCode).not.toBeNull();
		expect(await request({ type: "list" })).toEqual(listed);
		expect(readFileSync(rosterPath, "utf8")).toBe(persisted);
	});

	it("publishes the session ID when a hosted name is cleared under the names lease", async () => {
		const mesh = createMesh("clear-name");
		const hosted = session("cleared", "old name");
		await mesh.register(hosted, {}, receiveNothing);
		const lease = acquireSessionLease(hosted.path);
		try {
			const storage = new DaemonStorage(lease, (name, write) =>
				withMeshName(meshRoot, { sessionId: "cleared", depth: 0 }, name, () => {
					expect(existsSync(join(meshRoot, "names.lock"))).toBe(true);
					write();
				}),
			);
			storage.append(hosted.path, {
				type: "session_info",
				id: "clear",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				name: "",
			});
			expect(JSON.parse(readFileSync(join(meshRoot, "directory", "cleared.json"), "utf8"))).toMatchObject({
				name: "cleared",
			});
		} finally {
			lease.release();
		}
	});

	it("publishes the worker's new name when renamed during first enrollment (#348)", async () => {
		const mesh = createMesh("rename-during-enrollment");
		const owner = {};
		const starting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let agent: CotalEndpoint | undefined;
		const start = CotalEndpoint.prototype.start;
		const spy = vi.spyOn(CotalEndpoint.prototype, "start").mockImplementation(async function (this: CotalEndpoint) {
			if (this.card.name === "prime-mesh-provisioner") {
				starting.resolve();
				await release.promise;
			} else {
				agent = this;
			}
			await start.call(this);
		});
		const opening = mesh.register({ ...session("target", "N0"), creating: true }, owner, async () => {});
		try {
			await Promise.race([starting.promise, opening]);
			const renamed = mesh.rename("target", owner, "N1");
			release.resolve();
			await Promise.all([opening, renamed]);
		} finally {
			release.resolve();
			spy.mockRestore();
			await opening;
		}

		const entry = JSON.parse(readFileSync(join(meshRoot, "directory", "target.json"), "utf8"));
		expect.soft(entry).toMatchObject({ name: "N1", idOnly: false });
		expect.soft(agent?.card).toMatchObject({ name: "N1" });
		await expect
			.soft(mesh.register({ ...session("replacement", "N0"), creating: true }, owner, receiveNothing))
			.resolves.toBeUndefined();
		await mesh.register(session("sender"), owner, receiveNothing);
		await expect.soft(mesh.send("sender", owner, "N1", "hello", {})).resolves.toMatchObject({
			deliveryStatus: "stored",
			target: { sessionId: "target", sessionName: "N1" },
		});
	});

	it("releases a refused mesh registration for retry without removing its owner (#348)", async () => {
		const mesh = createMesh("new-name-conflict");
		const owner = {};
		await mesh.register(session("holder", "shared"), owner, receiveNothing);
		const created = { ...session("created", "Shared"), creating: true };
		await expect(mesh.register(created, owner, receiveNothing)).rejects.toMatchObject({
			code: "session_name_in_use",
		});
		expect(existsSync(join(meshRoot, "directory", "created.json"))).toBe(false);
		await expect(mesh.send("created", owner, "holder", "must not store", {})).rejects.toMatchObject({
			code: "mesh_not_stored",
		});
		await mesh.refreshParkedName("holder", owner, "renamed");
		const nextOwner = {};
		await mesh.register(created, nextOwner, receiveNothing);
		expect(await mesh.hasEndpoint("created", nextOwner)).toBe(true);
	});

	it("retries a conflicting import closed during mesh startup", async () => {
		const mesh = createMesh("import-close");
		const holder = createMesh("import-holder");
		const holderOwner = {};
		await holder.register(session("holder", "shared"), holderOwner, receiveNothing);
		const imported = { ...session("imported", "Shared"), creating: true };
		const stopping = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const stop = CotalEndpoint.prototype.stop;
		const spy = vi.spyOn(CotalEndpoint.prototype, "stop").mockImplementation(async function (this: CotalEndpoint) {
			// Hold the failed startup in its real cleanup after the name claim is refused.
			if (this.card.name === "Shared") {
				stopping.resolve();
				await release.promise;
			}
			await stop.call(this);
		});
		const owner = {};
		const opening = mesh.register(imported, owner, receiveNothing);
		try {
			await Promise.race([stopping.promise, opening]);
			const closing = mesh.close(owner);
			release.resolve();
			const [opened, closed] = await Promise.allSettled([opening, closing]);
			expect(opened).toMatchObject({ status: "rejected", reason: { code: "session_name_in_use" } });
			expect.soft(closed).toEqual({ status: "fulfilled", value: undefined });
		} finally {
			release.resolve();
			spy.mockRestore();
		}

		await holder.refreshParkedName("holder", holderOwner, "renamed");
		const nextOwner = {};
		await mesh.register(imported, nextOwner, receiveNothing);
		expect(await mesh.hasEndpoint("imported", nextOwner)).toBe(true);
		await mesh.close(nextOwner);
	});

	it("allows an immediate daemon import retry after worker exit during Cotal name refusal (#348)", async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		await configureLocalModel();
		const holder = createMesh("late-import-holder");
		const holderOwner = {};
		const imported = session("imported", "Shared");
		const conflicting = session("holder", "shared");
		const register = CotalMesh.prototype.register;
		let first = true;
		vi.spyOn(CotalMesh.prototype, "register").mockImplementation(async function (
			this: CotalMesh,
			value,
			owner,
			handoff,
		) {
			if (value.endpoint.sessionId === "imported" && first) {
				first = false;
				// The holder publishes after the import's early name check, but before enrollment.
				await register.call(holder, conflicting, holderOwner, receiveNothing);
			}
			await register.call(this, value, owner, handoff);
		});
		let firstWorker: ChildProcess | undefined;
		await startSupervisorFixture(undefined, () => {
			const child = fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				execArgv: [],
			});
			firstWorker ??= child;
			return child;
		});
		const stopping = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const stop = CotalEndpoint.prototype.stop;
		const spy = vi.spyOn(CotalEndpoint.prototype, "stop").mockImplementation(async function (this: CotalEndpoint) {
			if (this.card.name === "Shared" && firstWorker?.connected) {
				stopping.resolve();
				await release.promise;
			}
			await stop.call(this);
		});
		const client = await wire(socketPath());
		const command = { type: "create", cwd: root, sessionPath: imported.path } as const;
		try {
			client.send("import", command, ["matching_locations"], workerLocationFrame(resolveLocations()));
			const importReply = client.read() as Promise<Reply>;
			await Promise.race([
				stopping.promise,
				importReply.then((reply) => {
					throw new Error(`Import replied before the refusal cleanup: ${JSON.stringify(reply)}`);
				}),
			]);
			const worker = firstWorker!;
			const exited = once(worker, "exit");
			worker.kill("SIGKILL");
			await exited;
			await holder.refreshParkedName("holder", holderOwner, "renamed");
			// While the close is held, list can answer but the failed import must not.
			client.send("list", { type: "list" });
			const reply = await importReply;
			if (reply.id === "list") release.resolve();
			const failed = reply.id === "import" ? reply : await client.read();
			expect(failed).toMatchObject({ id: "import", success: false, code: "command_result_uncertain" });
			await expect(request(command)).resolves.toMatchObject({ name: "Shared", state: "running" });
			expect(reply).toMatchObject({ id: "list", success: true, data: { sessions: [] } });
		} finally {
			release.resolve();
			client.close();
			spy.mockRestore();
		}
	});

	it.each([{}, { name: "Shared" }])("refuses a mesh-only import name conflict (%j)", async (override) => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		const model = await configureLocalModel();
		const remote = createMesh("remote-import-holder");
		await remote.register(session("holder", "shared"), {}, receiveNothing);
		const imported = session("imported", "Shared");
		expect(SessionManager.open(imported.path).getSessionName()).toBe("Shared");
		const started = join(root, "started");
		mkdirSync(join(root, "extensions"));
		writeFileSync(
			join(root, "extensions", "observe-start.js"),
			`import { writeFileSync } from "node:fs";
export default (pi) => pi.on("session_start", () => writeFileSync(${JSON.stringify(started)}, "started"));`,
		);
		const heldPath = `${imported.path}.held-inputs.json`;
		const held = JSON.stringify([
			{ kind: "local", id: "held", input: { type: "user", text: "held prompt", behavior: "prompt" } },
		]);
		writeFileSync(heldPath, held, { mode: 0o600 });
		await startSupervisorFixture();

		await expect(
			request({ type: "create", cwd: root, sessionPath: imported.path, ...override }),
		).rejects.toMatchObject({
			code: "session_name_in_use",
		});
		expect(await request({ type: "list" })).toMatchObject({ sessions: [] });
		expect(existsSync(join(meshRoot, "directory", "imported.json"))).toBe(false);
		expect(existsSync(started)).toBe(false);
		expect(existsSync(join(meshRoot, "enrollments", "imported.json"))).toBe(false);
		expect(readFileSync(heldPath, "utf8")).toBe(held);
		expect(model.requests).toEqual([]);
	});

	it("restores a stopped root before admitting a broker message queued while it was down", async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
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
				} else if (frame.type === "session_name_at_open") {
					channel.emit("message", { type: "family_result", reply: { id: frame.id, success: true } });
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
					locations: resolveLocations(),
					mode: "reopen",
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

	it("treats fork provenance as sibling delivery without changing child links or name conflicts", async () => {
		const mesh = createMesh("fork-relations");
		const owner = {};
		const source = session("source");
		const fork = session("fork");
		const child = session("child", "Shared", source.path);
		const legacy = session("legacy", "legacy", source.path);
		writeFileSync(
			fork.path,
			`${JSON.stringify({ type: "session", id: "fork", cwd: root, rlmDepth: 0, parentSession: source.path })}\n`,
		);
		writeFileSync(
			legacy.path,
			`${JSON.stringify({ type: "session", id: "legacy", cwd: root, parentSession: source.path })}\n`,
		);
		const received = new Map<string, { relationship?: string; mode: string }>();
		const done = Promise.withResolvers<void>();
		for (const ctx of [source, fork, child, legacy]) {
			await mesh.register(ctx, owner, async ({ message, fromRelationship }, _id, mode) => {
				received.set(message, { relationship: fromRelationship, mode });
				if (received.size === 4) done.resolve();
			});
		}
		const claimant = readSessionHeader(fork.path);
		expect(claimant.unparentedRoot).toBe(false);
		const write = vi.fn();
		expect(() => withMeshName(meshRoot, claimant, "shared", write)).toThrow("already used");
		expect(write).not.toHaveBeenCalled();
		await mesh.send("source", owner, "fork", "to fork", { canWait: true });
		await mesh.send("fork", owner, "source", "from fork", { canWait: true });
		await mesh.send("source", owner, "child", "to child", { canWait: true });
		await mesh.send("source", owner, "legacy", "to legacy child", { canWait: true });
		await done.promise;
		expect(received).toEqual(
			new Map([
				["to fork", { relationship: "sibling", mode: "follow_up" }],
				["from fork", { relationship: "sibling", mode: "follow_up" }],
				["to child", { relationship: "parent", mode: "steer" }],
				["to legacy child", { relationship: "parent", mode: "steer" }],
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
	writeLocalModel(root, `http://127.0.0.1:${port}/v1`, [{ id: "echo" }], { cacheWarming: "off", apiKey: "faux" });
	return { held: held.promise, release: release.resolve, requests };
}

type WorkerBoundary = "before" | "after" | "stop" | "torn" | "notified" | "ack";

function workerScript(mode: WorkerBoundary) {
	return `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { serveWorker } from ${JSON.stringify(new URL("../../dist/daemon/worker.js", import.meta.url).href)};
import { DaemonStorage } from ${JSON.stringify(new URL("../../dist/daemon/storage.js", import.meta.url).href)};
import { DaemonInput } from ${JSON.stringify(new URL("../../dist/daemon/input.js", import.meta.url).href)};
const mode = ${JSON.stringify(mode)};
function stopAtBoundary() {
  process.send({ testBoundary: true });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
if (mode === "stop") {
  ${observeCotalAdmission("process.send({ testBoundary: args[0].details.cotalId });")}
} else if (mode === "torn") {
  const write = fs.writeFileSync;
  fs.writeFileSync = function (fd, data, ...args) {
    if (typeof fd === "number" && typeof data === "string" && data.startsWith('{"type":"custom_message"') && data.includes('"customType":"agent_message"')) {
      write(fd, data.slice(0, Math.floor(data.length / 2)));
      stopAtBoundary();
    }
    return write(fd, data, ...args);
  };
  syncBuiltinESMExports();
} else if (mode === "notified") {
  const delivered = DaemonInput.prototype.delivered;
  DaemonInput.prototype.delivered = function (input) {
    delivered.call(this, input);
    if (input.message?.customType === "agent_message") stopAtBoundary();
  };
} else if (mode !== "ack") {
  const append = DaemonStorage.prototype.append;
  DaemonStorage.prototype.append = function (path, entry) {
    if (entry.type !== "custom_message" || entry.customType !== "agent_message") return append.call(this, path, entry);
    if (mode === "after") append.call(this, path, entry);
    stopAtBoundary();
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

async function startSupervisorFixture(
	inspectReply?: (frame: WorkerInbound) => void,
	launch = () =>
		fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			execArgv: [],
		}),
) {
	const ready = Promise.withResolvers<void>();
	const running = supervise(
		() => {
			const child = launch();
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
	const stop = async (shutdown = () => request({ type: "shutdown" })) => {
		if (!active) return;
		active = false;
		await shutdown();
		await running;
	};
	await Promise.race([running, ready.promise]);
	cleanups.push(stop);
	return stop;
}

interface SupervisorFixtureFrame {
	readonly removed?: boolean;
	readonly workerClosed?: boolean;
	readonly acked?: string;
	readonly openReply?: Reply;
	readonly sendReply?: Reply;
	readonly renameReply?: Reply;
	readonly owner?: "worker";
	readonly parked?: { readonly kind: "usable" } | { readonly kind: "refused" | "error"; readonly reason: string };
}

function writeStopSupervisor(
	script: string,
	options: {
		readonly stop?: "handoff" | "ack";
		readonly worker?: string;
		readonly dropOpenReply?: true;
		readonly flushAck?: true;
	},
) {
	writeFileSync(
		script,
		`import { fork } from "node:child_process";
import { CotalEndpoint } from ${JSON.stringify(import.meta.resolve("@cotal-ai/core"))};
import { supervise } from ${JSON.stringify(new URL("../../dist/daemon/supervisor.js", import.meta.url).href)};
const { stop, worker, dropOpenReply, flushAck } = ${JSON.stringify(options)};
const on = CotalEndpoint.prototype.on;
CotalEndpoint.prototype.on = function (event, receive) {
  if (event !== "message") return on.call(this, event, receive);
  return on.call(this, event, (message, delivery, meta) => receive(message, {
    ...delivery,
    ack: () => {
      if (stop === "ack") {
        process.send({ reached: message.id });
        return;
      }
      delivery.ack();
      if (!flushAck) process.send({ acked: message.id });
      else void Reflect.get(this, "conn").nc.flush().then(() => {
        process.send({ acked: message.id, deliveryCount: delivery.redelivery?.deliveryCount ?? 0 });
      });
    },
  }, meta));
};
await supervise(() => {
  const child = fork(worker ?? new URL(${JSON.stringify(new URL("../../dist/daemon/worker.js", import.meta.url).href)}), [],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
  if (dropOpenReply) {
    // Registration and worker readiness must finish; only the open reply would release the roster write.
    const emit = child.emit;
    child.emit = function (event, frame, ...args) {
      if (event === "message" && frame.type === undefined && frame.success && frame.data?.opened === true) {
        process.send({ opened: frame.data.endpoint.sessionId });
        return true;
      }
      return emit.call(this, event, frame, ...args);
    };
  }
  if (stop === "handoff") {
    const send = child.send;
    child.send = function (frame, ...args) {
      if (frame.command?.type !== "mesh_deliver") return send.call(this, frame, ...args);
      process.send({ reached: frame.command.cotalId });
      return true;
    };
  }
  if (worker) child.on("message", frame => {
    if (frame.testBoundary) process.send({ reached: frame.testBoundary });
  });
  return child;
});
process.disconnect();`,
	);
	return script;
}

function observeSupervisorStop() {
	const opened = Promise.withResolvers<string>();
	const reached = Promise.withResolvers<string>();
	const acked = Promise.withResolvers<number>();
	const acks: string[] = [];
	const observe = (frame: SupervisorFixtureFrame & { opened?: string; reached?: string; deliveryCount?: number }) => {
		if (frame.opened) opened.resolve(frame.opened);
		if (frame.reached) reached.resolve(frame.reached);
		if (frame.acked) {
			acks.push(frame.acked);
			if (frame.deliveryCount !== undefined) acked.resolve(frame.deliveryCount);
		}
	};
	return { opened, reached, acked, acks, observe };
}

function forkWakeSupervisor(supervisor: URL, signal: AbortSignal) {
	const script = join(root, "wake-original.mjs");
	const worker = join(root, "wake-original-worker.mjs");
	const plainWorker = new URL("../../dist/daemon/worker.js", import.meta.url);
	writeFileSync(
		worker,
		`import { once } from "node:events";
import { serveWorker } from ${JSON.stringify(plainWorker.href)};
if (!process.connected) process.exit(0);
const canClose = Promise.all([once(process, "disconnect"), once(process.stdin, "end")]);
process.stdin.resume();
await serveWorker({
  get connected() { return process.connected; },
  on: process.on.bind(process),
  send: process.send.bind(process),
  once(_event, close) { void canClose.then(close); },
});
process.exit(0);`,
	);
	writeFileSync(
		script,
		`import { fork } from "node:child_process";
import { supervise } from ${JSON.stringify(supervisor.href)};
let first = true;
await supervise(() => {
  // The first create is the target. Pass only its worker the runner's FD 4 gate.
  const child = fork(first ? ${JSON.stringify(worker)} : new URL(${JSON.stringify(plainWorker.href)}), [],
    { stdio: [first ? 4 : "ignore", "ignore", "inherit", "ipc"], execArgv: [] });
  first = false;
  return child;
});
process.disconnect();`,
	);
	return forkSupervisor(script, undefined, { signal, holdWorker: true });
}

async function forkSupervisor(
	script: string | URL,
	observe?: (message: SupervisorFixtureFrame) => void,
	wake?: { readonly signal: AbortSignal; readonly holdWorker?: true },
) {
	wake?.signal.throwIfAborted();
	const child = fork(script, [], {
		stdio: wake?.holdWorker ? ["ignore", "ignore", "pipe", "ipc", "pipe"] : ["ignore", "ignore", "pipe", "ipc"],
		execArgv: [],
	});
	if (observe) child.on("message", observe);
	child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
	const exited = once(child, "exit");
	const closed = once(child, "close");
	const gate = child.stdio[4];
	const crash = () => {
		if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	};
	const release = () => {
		if (gate && !gate.destroyed) gate.destroy();
		crash();
	};
	// Vitest can enter teardown while the beforeEach promise is still blocked.
	wake?.signal.addEventListener("abort", release, { once: true });
	let ready = false;
	async function close() {
		try {
			if (wake && (wake.holdWorker || !ready || wake.signal.aborted)) release();
			else if (child.exitCode === null && child.signalCode === null) {
				if (ready) await request({ type: "shutdown" });
				else child.kill("SIGTERM");
			}
			// The workers inherit stderr; close waits for them as well as the supervisor.
			await closed;
		} catch (error) {
			if (wake) {
				release();
				await closed;
			}
			throw error;
		} finally {
			wake?.signal.removeEventListener("abort", release);
		}
	}
	let stopping: Promise<void> | undefined;
	const stop = () => {
		stopping ??= close();
		return stopping;
	};
	cleanups.push(stop);
	const [frame] = await Promise.race([once(child, "message"), exited]);
	expect(frame).toMatchObject({ ready: true, pid: child.pid });
	ready = true;
	return { child, exited, closed, crash, stop };
}

async function brokerDmSequence(server: string, auth: SpaceAuth) {
	const creds = await mintCreds(auth, newIdentity(), "provisioner");
	const nc = await connect({ servers: server, ...standaloneConnectOpts({ creds, tls: false }) });
	try {
		const manager = await jetstreamManager(nc);
		return (await manager.streams.info(dmStream(auth.space))).state.last_seq;
	} finally {
		await nc.close();
	}
}

describe.each(["recipient SIGKILL", "controlled restart"])("native family %s", (stop) => {
	let recipient: { activeSessionId: string; sessionPath: string };
	let sender: typeof recipient;
	let model: Awaited<ReturnType<typeof configureLocalModel>>;
	let result: ReturnType<typeof Promise.withResolvers<unknown>>;
	let reached: ReturnType<typeof Promise.withResolvers<void>>;
	let recipientWorker: ChildProcess | undefined;
	beforeEach(async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
		model = await configureLocalModel(
			"hold",
			`await agent_message.send(
    "native relay", receiver_role="sibling", receiver_name="target"
)`,
		);
		result = Promise.withResolvers<unknown>();
		reached = Promise.withResolvers<void>();
		recipientWorker = undefined;
		const fault = join(root, "recipient.mjs");
		writeFileSync(fault, workerScript("before"));
		await startSupervisorFixture(
			(frame) => {
				if (frame.type !== "family_result") return;
				const reply = frame.reply;
				if (!reply.success || (typeof reply.data === "object" && reply.data && "deliveryStatus" in reply.data))
					result.resolve(reply);
			},
			() => {
				const inject = !recipientWorker && stop === "recipient SIGKILL";
				const child = fork(inject ? fault : new URL("../../dist/daemon/worker.js", import.meta.url), [], {
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					execArgv: [],
				});
				if (inject) {
					recipientWorker = child;
					child.on("message", (frame: object) => {
						if ("testBoundary" in frame) reached.resolve();
					});
				}
				return child;
			},
		);
		cleanups.push(async () => {
			const child = recipientWorker;
			if (!child || child.exitCode !== null || child.signalCode !== null) return;
			const exit = once(child, "exit");
			child.kill("SIGKILL");
			await exit;
		});
		recipient = (await request({ type: "create", cwd: root, name: "target" })) as typeof recipient;
		sender = (await request({ type: "create", cwd: root, name: "sender" })) as typeof sender;
		bodyAt = performance.now();
	});

	it("settles an in-flight cross-worker family send without replaying it twice", async () => {
		const { activeSessionId, sessionPath } = recipient;
		if (stop === "controlled restart") {
			await request({ type: "prompt", activeSessionId, message: "hold" });
			await model.held;
		}
		await request({ type: "prompt", activeSessionId: sender.activeSessionId, message: "send while refused" });
		const entries = () =>
			readFileSync(sessionPath, "utf8")
				.split("\n")
				.filter((line) => line.includes('"customType":"agent_message"'));
		if (recipientWorker) {
			// If the worker uses an unpatched class, the real delivery finishes instead of stopping.
			const fired = await Promise.race([reached.promise.then(() => true), result.promise.then(() => false)]);
			expect(fired, "DaemonStorage.append fault did not fire before the family result").toBe(true);
			expect(entries()).toEqual([]);
			const exited = once(recipientWorker, "exit");
			recipientWorker.kill("SIGKILL");
			expect(await exited).toEqual([null, "SIGKILL"]);
			expect(await result.promise).toMatchObject({ success: false, code: "command_result_uncertain" });
		} else {
			expect(await result.promise).toMatchObject({ success: true, data: { deliveryStatus: "queued" } });
			expect(entries()).toEqual([]);
		}
		await request({ type: "restart", activeSessionId });
		model.release();
		await request({ type: "wait_for_idle", activeSessionId });
		const messages = entries().map((line) => JSON.parse(line).details.message);
		expect(messages).toEqual(stop === "controlled restart" ? ["native relay"] : []);
	});
});

describe("refused mesh in a real worker", () => {
	let refusalCodes: string[];
	let parent: { activeSessionId: string; sessionPath: string };
	beforeEach(async () => {
		vi.stubEnv(ENV_AGENT_DIR, root);
		vi.stubEnv("PI_AGENT_HOME", root);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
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
	const lowerTarget = session("lower", "worker").endpoint;
	const upperTarget = session("upper", "Worker").endpoint;
	const lower = vi.fn(async (sent: AgentMessageDelivery) => storedReceipt(me.endpoint, lowerTarget, sent.message));
	const upper = vi.fn(async (sent: AgentMessageDelivery) => storedReceipt(me.endpoint, upperTarget, sent.message));
	const handlers = familyMessageHostHandlers(
		() => me,
		async () => [
			{
				kind: "remote",
				relationship: "sibling",
				active: true,
				cwd: root,
				endpoint: lowerTarget,
				send: lower,
			},
			{
				kind: "remote",
				relationship: "sibling",
				active: true,
				cwd: root,
				endpoint: upperTarget,
				send: upper,
			},
		],
	);
	await handlers["agent_message.send"]!({ message: "only lower", receiver_role: "sibling", receiver_name: "worker" });
	expect(lower).toHaveBeenCalledOnce();
	expect(upper).not.toHaveBeenCalled();
});

const cutoffArrivals = ["idle", "routed", "reoffered", "user-stopped"] as const;
it.each(cutoffArrivals)("#372 Cotal custody after cutoff: %s", async (arrival) => {
	vi.stubEnv(ENV_AGENT_DIR, root);
	writeFileSync(join(root, "settings.json"), JSON.stringify({ retry: { enabled: false }, cacheWarming: "off" }));
	const faux = fauxProvider({ provider: "faux-cotal-cutoff", models: [{ id: "echo", ...cutoffModel }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: join(root, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const routed = arrival === "routed" || arrival === "reoffered";
	const fixture = cutoffFixture(root, root, faux, routed, cleanups);
	const path = join(root, "receiver.jsonl");
	const options = {
		descriptor: { activeSessionId: "receiver", sessionPath: path, cwd: root, name: "receiver" },
		modelRuntime,
		agentDir: root,
		selection: { model: faux.getModel() },
	};
	let target = await openHostedSession({ ...options, mode: "create" });
	const created = target;
	cleanups.push(() => created.close("restart"));
	const marker = "offered Cotal work";
	const id = "offer-372";
	const delivery: AgentMessageDelivery = {
		id: "agentmsg_cotal-372",
		from: session("sender").endpoint,
		message: marker,
	};
	const receive = () => deliverCotalMessage(target, target.current().endpoint, delivery, id, "follow_up");
	const acks: string[][] = [];
	const offer = () =>
		receive().then(() => {
			acks.push(entriesFor(path, id));
		});
	if (arrival === "reoffered") {
		created.inputController.suspend("user-stop");
		const refused = expect(offer()).rejects.toThrow();
		await created.close("restart");
		await refused;
		expect(acks).toEqual([]);
		expect(readFileSync(`${path}.held-inputs.json`, "utf8")).toBe('{"paused":true}');
		target = await openHostedSession({ ...options, mode: "reopen" });
		cleanups.push(() => target.close("restart"));
	}
	await fixture.bind(target);
	fixture.resumeBy(marker);
	let acknowledged: Promise<void> | undefined;
	if (routed)
		beforeFourthCompaction(fixture, async () => {
			acknowledged = offer();
			expect(target.inputController.queuedCount).toBe(1);
			expect(entriesFor(path, id)).toEqual([]);
			expect(acks).toEqual([]);
		});
	await target.session.prompt("Read all three files before answering.");
	if (!routed) {
		fixture.assertCutoff();
		expect(fixture.requests).toHaveLength(6);
		if (arrival === "user-stopped") {
			await target.session.abort({ reason: "user-stop" });
			target.inputController.savePause(true);
		}
		acknowledged = offer();
		if (arrival === "user-stopped") {
			await target.inputController.waitForIdle();
			expect(fixture.requests).toHaveLength(6);
			expect(entriesFor(path, id)).toEqual([]);
			expect(acks).toEqual([]);
			await target.session.prompt("explicit resume");
			await acknowledged;
			await target.inputController.waitForIdle();
			const firstAfterResume = JSON.stringify(fixture.requests[6].context.messages);
			expect(firstAfterResume).toContain(marker);
			expect(firstAfterResume).not.toContain("explicit resume");
			expect(entriesFor(path, id)).toHaveLength(1);
			return;
		}
	}
	await acknowledged;
	await target.inputController.waitForIdle();
	fixture.expectInput(marker);
	fixture.assertCutoff();
	expect(acks).toEqual([[expect.stringContaining(marker)]]);
	await receive(); // Broker redelivery after the append gets no second turn or append.
	expect(entriesFor(path, id)).toEqual(acks[0]);
	expect(fixture.requests).toHaveLength(11);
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
		mode: "create",
		depth: 1,
		selection: { model: faux.getModel() },
	});
	cleanups.push(() => runtime.close("restart"));
	const opening = Promise.withResolvers<typeof runtime>();
	const waiting = Promise.withResolvers<void>();
	const send = vi.fn(async (_target: string, message: string) =>
		storedReceipt(parent.endpoint, runtime.current().endpoint, message),
	);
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

it("keeps the committed rename as the parent after a mesh directory write fails", async () => {
	const sessionPath = join(root, "named.jsonl");
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: join(root, "models.json"),
	});
	const hosted = await openHostedSession({
		descriptor: { activeSessionId: "named", sessionPath, cwd: root },
		agentDir: root,
		modelRuntime,
		mode: "create",
		mesh: { root: meshRoot, register: vi.fn(), close: vi.fn(), delete: vi.fn(), send: vi.fn() },
	});
	cleanups.push(() => hosted.close("restart"));
	const entries = join(meshRoot, "directory");
	mkdirSync(entries);
	writeFileSync(join(entries, "named.json"), '{"name":"old"}');
	const changed = vi.fn();
	hosted.session.subscribe((event) => {
		if (event.type === "session_info_changed") changed(event.name);
	});
	vi.spyOn(storage, "writeAtomic").mockImplementationOnce(() => {
		throw new Error("refused directory update");
	});
	await expect(hosted.rename("saved title")).rejects.toMatchObject({
		code: "rename_partial",
		message: expect.stringContaining("refused directory update"),
	});
	hosted.session.sessionManager.appendCustomEntry("fixture-next");
	const [rename, next] = readFileSync(sessionPath, "utf8")
		.trimEnd()
		.split("\n")
		.slice(-2)
		.map((line) => JSON.parse(line));
	expect(rename).toMatchObject({ type: "session_info", name: "saved title" });
	expect(next).toMatchObject({ type: "custom", customType: "fixture-next", parentId: rename.id });
	expect(changed).toHaveBeenCalledExactlyOnceWith("saved title");
	expect(hosted.session.sessionName).toBe("saved title");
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
			mode: "create",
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
			if (frame.type !== undefined || frame.id !== id) return;
			channel.off("reply", reply);
			if (frame.success) resolve();
			else reject(new Error(frame.error));
		}
		channel.on("reply", reply);
	});
}
