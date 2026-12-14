import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer as createModelServer } from "node:http";
import { createRequire } from "node:module";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	accountCensusInboxPrefix,
	connzRequestSubject,
	createSpaceAuth,
	dmDurable,
	dmStream,
	mintAccountCensusCreds,
	mintCreds,
	newIdentity,
	serverConfig,
	setupSpaceStreams,
	standaloneConnectOpts,
	stripSpaceAuth,
} from "@cotal-ai/core";
import { ENV_AGENT_DIR, SessionManager } from "@earendil-works/pi-coding-agent";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scheduledJobsPath } from "../../src/daemon/heartbeats.ts";
import { request } from "../../src/daemon/protocol.ts";
import { isProcessAlive } from "../../src/utils/child-process.ts";

const execute = promisify(execFile);
const cliEntry = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const bin = fileURLToPath(new URL("../../../../node_modules/.bin", import.meta.url));
const inputEntry = new URL("../../dist/daemon/input.js", import.meta.url).href;
const childReply = "retained child reply";
const wakeMessage = "wake the idle peer";
const heldMessage = "hold for the stopped peer";

const cells = new Map([
	[
		"spawn retained",
		`child = await rlm.spawn('send reply', name='retained')
print(json.dumps(await retained(), default=str))`,
	],
	["read retained", "print(json.dumps(await retained(), default=str))"],
	["send reply", `print(json.dumps(await agent_message.send(${JSON.stringify(childReply)}, receiver_role='parent')))`],
	[
		"wake peer",
		`wake = await agent_message.send(${JSON.stringify(wakeMessage)}, receiver_name='peer')
print(json.dumps(wake))`,
	],
	["read wake receipt", "print(json.dumps(wake))"],
	[
		"send to stopped",
		`print(json.dumps(await agent_message.send(${JSON.stringify(heldMessage)}, receiver_name='peer', can_wait=True)))`,
	],
	["schedule check", "print(json.dumps(await rlm_heartbeat.create('check progress', interval='5m')))"],
	[
		"spawn disposable",
		`child = await rlm.spawn('schedule check', name='disposable')
print(json.dumps(await retained(), default=str))`,
	],
	["delete disposable", "print(json.dumps(asdict(await rlm.delete_subagent(child)), default=str))"],
]);
const cellPrelude = `import json
from dataclasses import asdict
async def retained():
    return asdict((await rlm.collect(child, timeout_ms=1500))[0])
`;

interface SessionRow {
	readonly activeSessionId: string;
	readonly sessionPath: string;
	readonly name: string;
	readonly workerPid: number;
}

interface ChildRow {
	readonly sessionId: string;
	readonly sessionPath: string;
	readonly rlmChildId: string;
	readonly name: string;
	readonly workerPid: number;
}

interface Receipt {
	readonly id: string;
	readonly cotalId: string;
	readonly from: { readonly sessionName: string };
	readonly target: { readonly sessionName: string };
}

const cleanups: (() => void | Promise<void>)[] = [];
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	f = await fixture();
});
afterEach(async () => {
	const errors: unknown[] = [];
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length) throw new AggregateError(errors, "Exit trace fixture did not close");
});

it("reopens the persisted lead and retained child with the same reply (AC-31)", async () => {
	const lead = await f.a.create("lead", "spawn retained");
	await f.a.wait(lead);
	const retained = cellResult(lead.sessionPath);
	expect(retained, "the retained child settled successfully").toMatchObject({
		session_name: "retained",
		status: "done",
		settled: true,
	});
	const child = (await f.a.list()).sessions[1] as ChildRow;
	expect(child, "the retained child belongs to the lead's worker").toMatchObject({
		name: "retained",
		workerPid: lead.workerPid,
		parentSessionPath: lead.sessionPath,
		rlmChildId: retained.rlm_child_id,
	});
	const reply = storedReceipt(child.sessionPath, "retained", "lead");
	await f.admitted(reply);
	await f.a.wait(lead);
	expect(deliveries(lead.sessionPath, reply), "the lead received the child's reply once").toEqual([childReply]);

	await f.a.restart();
	await f.a.turn(lead, "read retained");
	expect(
		(await f.a.list()).sessions,
		"startup reopens the same lead and retained child with their original names",
	).toEqual([
		expect.objectContaining({
			name: lead.name,
			activeSessionId: lead.activeSessionId,
			sessionPath: lead.sessionPath,
			state: "running",
		}),
		expect.objectContaining({
			name: child.name,
			sessionId: child.sessionId,
			rlmChildId: child.rlmChildId,
			sessionPath: child.sessionPath,
			state: "running",
		}),
	]);
	expect(cellResult(lead.sessionPath), "the restored lead kernel can collect the same child result").toEqual(retained);
	expect(
		storedReceipt(child.sessionPath, "retained", "lead"),
		"the retained child's transcript kept the same reply receipt",
	).toEqual(reply);
	expect(deliveries(lead.sessionPath, reply), "restart did not duplicate the child reply").toEqual([childReply]);
	expect(
		f.calls.filter((text) => text === "send reply"),
		"restart did not rerun the retained child's task",
	).toEqual(["send reply"]);
});

it("wakes an idle peer in a second daemon and preserves its one delivery on restart (AC-31)", async () => {
	await f.b.start();
	const [lead, peer] = await Promise.all([f.a.create("lead"), f.b.create("peer", "initial peer turn")]);
	expect(await f.b.wait(peer), "the peer has finished its initial turn and is idle").toEqual({ text: "faux answer" });
	await f.a.turn(lead, "wake peer");
	const wake = storedReceipt(lead.sessionPath, "lead", "peer");
	await f.admitted(wake);
	await f.b.wait(peer);
	expect(deliveries(peer.sessionPath, wake), "the other daemon persisted the cross-context message once").toEqual([
		wakeMessage,
	]);
	expect(
		f.calls.filter((text) => text.includes(wakeMessage)),
		"the broker message itself started one turn in the idle peer",
	).toHaveLength(1);

	await Promise.all([f.a.restart(), f.b.restart()]);
	await Promise.all([f.a.turn(lead, "read wake receipt"), f.b.wait(peer)]);
	expect((await f.b.list()).sessions, "the second daemon reopens the same peer under its original name").toEqual([
		expect.objectContaining({
			name: peer.name,
			activeSessionId: peer.activeSessionId,
			sessionPath: peer.sessionPath,
			state: "running",
		}),
	]);
	expect(
		storedReceipt(lead.sessionPath, "lead", "peer"),
		"the restored lead kernel kept the same broker receipt",
	).toEqual(wake);
	expect(deliveries(peer.sessionPath, wake), "restart did not duplicate the peer delivery").toEqual([wakeMessage]);
});

it("refuses a second daemon owner without writing to the live owner's session (AC-31)", async () => {
	// Use native transport for the contender so only the session's writer lease can refuse it.
	writeFileSync(join(f.b.agent, "settings.json"), JSON.stringify({ agentMessageTransport: "native" }));
	await f.b.start();
	const lead = await f.a.create("lead", "initial lead turn");
	await f.a.wait(lead);
	const transcript = readFileSync(lead.sessionPath);
	const ownerFile = join(`${lead.sessionPath}.lock`, "owner.json");
	const lease = readFileSync(ownerFile);
	await expect(
		f.b.cli("create", "--session", lead.sessionPath),
		"the second daemon refuses the live writer lease",
	).rejects.toMatchObject({
		code: 1,
		stderr: expect.stringMatching(/^session_already_active:/),
	});
	expect((await f.b.list()).sessions, "the refused daemon did not retain a roster entry").toEqual([]);
	expect(readFileSync(ownerFile), "the first daemon still owns the same lease").toEqual(lease);
	expect(readFileSync(lead.sessionPath), "the rejected open did not change the first owner's transcript").toEqual(
		transcript,
	);
});

it("holds the broker offer without resuming the user-stopped recipient (AC-31)", async () => {
	const lead = await f.a.create("lead");
	await f.b.start();
	const peer = await f.b.create("peer", "hold model");
	await f.held;
	// The CLI does not expose user abort. Use the same daemon command as an attached client.
	vi.stubEnv(ENV_AGENT_DIR, f.b.agent);
	expect(
		await request({ type: "abort", activeSessionId: peer.activeSessionId }),
		"user stop completed before the send",
	).toEqual({ aborted: true });
	await f.a.turn(lead, "send to stopped");
	const receipt = storedReceipt(lead.sessionPath, "lead", "peer");
	await f.admitted(receipt);
	await f.b.wait(peer);
	expect(
		deliveries(peer.sessionPath, receipt),
		"an admitted held message does not resume or write to the stopped peer",
	).toEqual([]);
	expect(
		f.calls.filter((text) => text.includes(heldMessage)),
		"the stopped peer makes no model call for the held offer",
	).toEqual([]);
	expect(await f.inbox(peer.activeSessionId), "the broker still owns the unacknowledged offer").toMatchObject({
		num_ack_pending: 1,
	});
	await f.b.turn(peer, "explicit resume");
	expect(
		deliveries(peer.sessionPath, receipt),
		"an explicit prompt resumes and delivers the same held offer once",
	).toEqual([heldMessage]);
});

it("keeps a killed root's held inputs, checks and enrollment without reopening it (AC-38)", async () => {
	const root = await f.a.create("kill-target", "schedule check");
	await f.a.wait(root);
	const jobs = activeCheck(root);
	const enrollment = f.enrollment(root.activeSessionId);
	const record = readFileSync(enrollment);
	expect(await f.connections(), "the root is connected to the broker before kill").toContain("cotal:kill-target");
	await f.a.cli("prompt", root.activeSessionId, "hold model");
	await f.held;
	expect(
		await f.a.cli("prompt", root.activeSessionId, "keep this local input"),
		"the root accepted input behind its blocked turn",
	).toEqual({ disposition: "queued" });
	expect(await f.a.cli("kill", root.activeSessionId), "the CLI kill closed the worker").toEqual({ closed: true });
	expect(
		await f.connections(),
		"kill closed the root's broker connection while the daemon was still up",
	).not.toContain("cotal:kill-target");

	await f.a.restart();
	expect((await f.a.list()).sessions, "startup does not reopen the killed root or start its checks").toEqual([]);
	expect(isProcessAlive(root.workerPid), "the killed root's original worker and check runner are gone").toBe(false);
	expect(
		JSON.parse(readFileSync(heldPath(root.sessionPath), "utf8")),
		"the killed root's undelivered input still waits in its file",
	).toEqual([
		expect.objectContaining({
			kind: "local",
			input: {
				type: "user",
				behavior: "followUp",
				text: "keep this local input",
				source: "rpc",
				expandPromptTemplates: true,
			},
		}),
	]);
	expect(statSync(heldPath(root.sessionPath)).mode & 0o777, "the killed root's held inputs remain private").toBe(
		0o600,
	);
	expect(
		readFileSync(scheduledJobsPath(root.sessionPath)),
		"kill preserves the stopped root's check definitions",
	).toEqual(jobs);
	expect(readFileSync(enrollment), "kill preserves the stopped root's enrollment record").toEqual(record);
	expect(await f.connections(), "startup did not reconnect the killed root to the broker").not.toContain(
		"cotal:kill-target",
	);
});

it("deletes a child's held inputs, checks and enrollment without reopening it (AC-38)", async () => {
	const lead = await f.a.create("lead", "spawn disposable");
	await f.a.wait(lead);
	const result = cellResult(lead.sessionPath);
	expect(result, "the disposable child completed its job-creation cell").toMatchObject({
		status: "done",
		settled: true,
	});
	const child = (await f.a.list()).sessions[1] as ChildRow;
	expect(child, "the selected child is the one whose job was created").toMatchObject({
		name: "disposable",
		rlmChildId: result.rlm_child_id,
	});
	activeCheck(child);
	const enrollment = f.enrollment(child.sessionId);
	expect(existsSync(enrollment), "the disposable child has a durable enrollment before deletion").toBe(true);
	expect(await f.connections(), "the disposable child is connected before deletion").toContain("cotal:disposable");
	// The CLI cannot prompt a child. Seed a held input for the delete to remove.
	const held = heldPath(child.sessionPath);
	writeFileSync(
		held,
		JSON.stringify([
			{
				kind: "local",
				id: "child-held",
				input: { type: "user", behavior: "prompt", text: "do not replay this child input" },
			},
		]),
		{ mode: 0o600 },
	);
	await f.a.turn(lead, "delete disposable");
	expect(cellResult(lead.sessionPath), "Python deletion returned the selected child").toMatchObject({
		rlm_child_id: child.rlmChildId,
		session_name: child.name,
	});
	expect(await f.connections(), "deletion closed the child's connection while the daemon was still up").toEqual([
		"cotal:lead",
	]);

	await f.a.restart();
	await f.a.wait(lead);
	expect((await f.a.list()).sessions, "startup reopens the lead but does not reopen the deleted child").toEqual([
		expect.objectContaining({ activeSessionId: lead.activeSessionId, state: "running" }),
	]);
	expect(existsSync(held), "deletion removed the child's held input file").toBe(false);
	expect(existsSync(scheduledJobsPath(child.sessionPath)), "deletion removed the child's check definitions").toBe(
		false,
	);
	expect(existsSync(enrollment), "the deleted child's enrollment is gone and not recreated on restart").toBe(false);
	expect(await f.connections(), "startup reconnected only the retained lead, not the deleted child").toEqual([
		"cotal:lead",
	]);
});

function activeCheck({ sessionPath, name }: SessionRow | ChildRow) {
	const data = readFileSync(scheduledJobsPath(sessionPath));
	expect(JSON.parse(data.toString("utf8")), `${name} has a real active five-minute check before close`).toMatchObject({
		jobs: [{ status: "active", schedule: { intervalMs: 300_000 } }],
		dispatches: [],
	});
	return data;
}

function heldPath(path: string) {
	return `${path}.held-inputs.json`;
}

function cellResult(path: string) {
	const last = SessionManager.open(path)
		.buildSessionContext()
		.messages.findLast((m) => m.role === "toolResult");
	const text = last?.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	expect(last?.isError, `Python produced a successful cell result in ${path}: ${text}`).toBe(false);
	const line = text?.split("\n").findLast((line) => line.startsWith("{"));
	if (!line) throw new Error(`No JSON result from Python in ${path}: ${text}`);
	return JSON.parse(line);
}

function storedReceipt(path: string, sender: string, recipient: string): Receipt {
	const receipt: Receipt = cellResult(path);
	expect(receipt, `${sender}'s Python cell received a stored receipt for ${recipient}`).toMatchObject({
		deliveryStatus: "stored",
		cotalId: expect.any(String),
		id: `agentmsg_${receipt.cotalId}`,
		from: { sessionName: sender },
		target: { sessionName: recipient },
	});
	return receipt;
}

function deliveries(path: string, receipt: Receipt): string[] {
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.flatMap((line) => {
			const entry = JSON.parse(line);
			return entry.type === "custom_message" && entry.details?.cotalId === receipt.cotalId
				? [entry.details.message]
				: [];
		});
}

async function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "xt-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const mesh = join(root, "mesh");
	mkdirSync(mesh, { mode: 0o700 });
	const port = await reserveLoopback();
	const server = `nats://127.0.0.1:${port}`;
	const auth = await createSpaceAuth("exittrace");
	await startBroker(root, auth, port);
	const provisioner = () => mintCreds(auth, newIdentity(), "provisioner");
	await setupSpaceStreams({ servers: server, space: auth.space, creds: await provisioner() });
	writeFileSync(join(mesh, "mesh.json"), JSON.stringify({ space: auth.space, server }));
	writeFileSync(join(mesh, "signer.json"), JSON.stringify(stripSpaceAuth(auth)), { mode: 0o600 });

	const model = await startModel();
	const observe = join(root, "observe.mjs");
	// The same worker admission seam as cotal.test.ts, with a loopback notification so
	// the real CLI can start the supervisor and its workers without a test-only command.
	writeFileSync(
		observe,
		`if (process.argv[1]?.endsWith("/daemon/worker.js")) {
  const { DaemonInput } = await import(${JSON.stringify(inputEntry)});
  const admit = DaemonInput.prototype.admitCotal;
  DaemonInput.prototype.admitCotal = function (...args) {
    const pending = admit.apply(this, args);
    void fetch(${JSON.stringify(`${model.url}/admitted/`)} + args[0].details.cotalId).catch(console.error);
    return pending;
  };
}`,
	);
	const a = daemon(join(root, "a"), mesh, model.url, observe);
	const b = daemon(join(root, "b"), mesh, model.url, observe);
	await a.start();
	const enrollment = (id: string) => join(mesh, "enrollments", `${id}.json`);
	return {
		a,
		b,
		enrollment,
		calls: model.calls,
		held: model.held,
		admitted: (receipt: Receipt) => model.admitted(receipt.cotalId),
		async connections() {
			const account = auth.account.pub;
			const creds = await mintAccountCensusCreds(auth, newIdentity());
			const nc = await connect({
				servers: server,
				...standaloneConnectOpts({ creds, tls: false }),
				inboxPrefix: accountCensusInboxPrefix(account),
			});
			try {
				const reply = await nc.request(connzRequestSubject(account), JSON.stringify({ limit: 20 }));
				const { data } = reply.json<{ data: { connections: { name: string }[] } }>();
				return data.connections.map(({ name }) => name);
			} finally {
				await nc.close();
			}
		},
		async inbox(id: string) {
			const { identity, lifecycleUid } = JSON.parse(readFileSync(enrollment(id), "utf8"));
			const nc = await connect({
				servers: server,
				...standaloneConnectOpts({ creds: await provisioner(), tls: false }),
			});
			try {
				return await (await jetstreamManager(nc)).consumers.info(
					dmStream(auth.space),
					dmDurable("local", identity.id, lifecycleUid),
				);
			} finally {
				await nc.close();
			}
		},
	};
}

function daemon(agent: string, mesh: string, url: string, observe: string) {
	mkdirSync(agent);
	symlinkSync(mesh, join(agent, "mesh"), "dir");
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
			cacheWarming: "off",
		}),
	);
	const env = {
		...process.env,
		HOME: dirname(agent),
		PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
		[ENV_AGENT_DIR]: agent,
		NODE_OPTIONS: `--import=${observe}`,
	};
	async function cli(...args: string[]) {
		const call = execute(process.execPath, [cliEntry, "daemon", ...args], { cwd: agent, env, timeout: 30000 });
		call.child.stdin?.end();
		return JSON.parse((await call).stdout);
	}
	const start = () => cli("start");
	const stop = () => cli("stop");
	cleanups.push(async () => {
		if (existsSync(join(agent, "daemon", "sdk-v1.sock"))) await stop();
	});
	const wait = (row: SessionRow) => cli("wait", row.activeSessionId);
	return {
		agent,
		cli,
		stop,
		wait,
		start,
		async restart() {
			expect(await stop(), "the original supervisor stopped before its replacement starts").toEqual({
				stopped: true,
			});
			await start();
		},
		list: async (): Promise<{ sessions: (SessionRow | ChildRow)[] }> => cli("list"),
		create: async (name: string, message?: string): Promise<SessionRow> =>
			cli("create", "--name", name, ...(message ? [message] : [])),
		async turn(row: SessionRow, prompt: string) {
			await cli("prompt", row.activeSessionId, prompt);
			await wait(row);
		},
	};
}

async function startModel() {
	const calls: string[] = [];
	const held = Promise.withResolvers<void>();
	const admissions = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
	function admission(id: string) {
		let event = admissions.get(id);
		if (!event) {
			event = Promise.withResolvers<void>();
			admissions.set(id, event);
		}
		return event;
	}
	const model = createModelServer(async (req, res) => {
		if (req.url?.startsWith("/admitted/")) {
			admission(req.url.slice(10)).resolve();
			res.end();
			return;
		}
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const last = JSON.parse(raw).messages.at(-1);
		const text = typeof last.content === "string" ? last.content : last.content?.[0]?.text;
		if (last.role === "user" && typeof text === "string") calls.push(text);
		if (text === "hold model") {
			held.resolve();
			return;
		}
		const code = last.role === "user" ? cells.get(text) : undefined;
		const delta = code
			? {
					tool_calls: [
						{
							index: 0,
							id: "call_kernel",
							type: "function",
							function: { name: "ipython", arguments: JSON.stringify({ code: cellPrelude + code }) },
						},
					],
				}
			: { content: "faux answer" };
		res.setHeader("content-type", "text/event-stream");
		res.end(
			`data: ${JSON.stringify({ id: "local", object: "chat.completion.chunk", model: "echo", choices: [{ index: 0, delta, finish_reason: code ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
		);
	});
	model.listen(0, "127.0.0.1");
	cleanups.push(async () => {
		model.closeAllConnections();
		await new Promise<void>((resolve) => model.close(() => resolve()));
	});
	await once(model, "listening");
	return {
		calls,
		url: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
		held: held.promise,
		admitted: (id: string) => admission(id).promise,
	};
}

async function reserveLoopback() {
	const socket = createServer();
	try {
		socket.listen(0, "127.0.0.1");
		await once(socket, "listening");
		const { port } = socket.address() as AddressInfo;
		if (!port || port === 4222) throw new Error("Exit trace needs a non-default loopback port");
		return port;
	} finally {
		if (socket.listening)
			await new Promise<void>((resolve, reject) => socket.close((error) => (error ? reject(error) : resolve())));
	}
}

async function startBroker(root: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>, port: number) {
	const cliPackage = createRequire(import.meta.resolve("@cotal-ai/cli"));
	const binary = join(
		dirname(cliPackage.resolve(`@eplightning/nats-server-${process.platform}-${process.arch}`)),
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
		if (broker.exitCode === null && broker.signalCode === null) broker.kill();
		await exited;
	});
	const lines = createInterface({ input: broker.stderr });
	try {
		for await (const line of lines) {
			if (line.includes("Server is ready")) {
				console.info("disposable exit-trace broker ready", { port });
				return;
			}
			if (line.includes("[FTL]")) throw new Error(line);
		}
		throw new Error("Exit-trace broker closed before readiness");
	} finally {
		lines.close();
		broker.stderr.resume();
	}
}
