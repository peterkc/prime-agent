import { spawn } from "node:child_process";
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
	watch,
	writeFileSync,
} from "node:fs";
import { createServer as createModelServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
	accountCensusInboxPrefix,
	connzRequestSubject,
	createSpaceAuth,
	mintAccountCensusCreds,
	newIdentity,
	standaloneConnectOpts,
} from "@cotal-ai/core";
import { ENV_AGENT_DIR, ENV_PREFIX, SessionManager } from "@earendil-works/pi-coding-agent";
import { connect, createInbox } from "@nats-io/transport-node";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scheduledJobsPath } from "../../src/daemon/heartbeats.ts";
import { type Command, request } from "../../src/daemon/protocol.ts";
import { readChildLedger } from "../../src/daemon/storage.ts";
import { isProcessAlive, signalProcessGroupIfHeld } from "../../src/utils/child-process.ts";

import {
	bootstrapBroker,
	brokerInbox,
	cliEntry,
	observeCotalAdmission,
	reserveLoopback,
	runCli,
	startBroker,
	writeLocalModel,
	writeMeshConfig,
} from "./fixtures.ts";

const bin = fileURLToPath(new URL("../../../../node_modules/.bin", import.meta.url));
const inputEntry = new URL("../../dist/daemon/input.js", import.meta.url).href;
const childReply = "retained child reply";
const childProbe = "wake the reopened child";
const wakeMessage = "wake the idle peer";
const heldMessage = "hold for the stopped peer";

// test-policy: allow explicit-test-timeout -- The user exempted this file from Vitest time limits so speed cannot decide a row. The CI job limit bounds hangs.
vi.setConfig({ testTimeout: 0, hookTimeout: 0 });

const cells = new Map([
	[
		"spawn retained",
		`child = await rlm.spawn('send reply', name='retained')
print(json.dumps(asdict(child), default=str))`,
	],
	["read retained", "print(json.dumps(await retained(), default=str))"],
	[
		"probe retained",
		`print(json.dumps(await agent_message.send(${JSON.stringify(childProbe)}, receiver_role='child', receiver_name='retained')))`,
	],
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
print(json.dumps(asdict(child), default=str))`,
	],
	["delete disposable", "print(json.dumps(asdict(await rlm.delete_subagent(child)), default=str))"],
]);
const cellPrelude = `import json
from dataclasses import asdict
async def retained():
    return asdict((await rlm.collect(child))[0])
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
beforeEach(async ({ task }) => {
	console.info(`exit-trace: starting ${task.name}`);
	f = await fixture();
});
afterEach(async ({ task }) => {
	console.info(`exit-trace: cleaning up ${task.name}`);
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
	await f.a.start();
	const lead = await f.a.create("lead", "spawn retained");
	await f.a.wait(lead);
	await f.a.childSettled(lead, cellResult(lead.sessionPath).rlm_child_id);
	await f.a.turn(lead, "read retained");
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
	await f.a.whileRunning(f.admitted(reply), lead.workerPid);
	await f.a.wait(lead);
	expect(deliveries(lead.sessionPath, reply), "the lead received the child's reply once").toEqual([childReply]);

	await f.a.restart();
	await f.a.turn(lead, "read retained");
	const reopenedSessions = (await f.a.list()).sessions;
	expect(reopenedSessions, "startup reopens the same lead and retained child with their original names").toEqual([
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
	const reopened = reopenedSessions[0] as SessionRow;
	await f.a.turn(reopened, "probe retained");
	const probe = storedReceipt(lead.sessionPath, "lead", "retained");
	await f.a.whileRunning(f.childWoken, reopened.workerPid);
	expect(deliveries(child.sessionPath, probe), "the reopened child handled the new message").toEqual([childProbe]);
	expect(
		f.calls.filter((text) => text === "send reply"),
		"restart did not rerun the retained child's task",
	).toEqual(["send reply"]);
});

it("wakes an idle peer in a second daemon and delivers its message once (AC-31)", async () => {
	await f.startPair();
	const [lead, peer] = await Promise.all([f.a.create("lead"), f.b.create("peer", "initial peer turn")]);
	expect(await f.b.wait(peer), "the peer has finished its initial turn and is idle").toEqual({ text: "faux answer" });
	await f.a.turn(lead, "wake peer");
	const wake = await waitForWake(lead, peer);
	expect(deliveries(peer.sessionPath, wake), "the other daemon persisted the cross-context message once").toEqual([
		wakeMessage,
	]);
	expect(
		f.calls.filter((text) => text.includes(wakeMessage)),
		"the broker message itself started one turn in the idle peer",
	).toHaveLength(1);
});

it("reopens the cross-daemon sessions with the same receipt and no duplicate delivery (AC-31)", async () => {
	await f.startPair();
	// The wake row covers the CLI client. Here, both sessions use the socket protocol.
	const [lead, peer] = await Promise.all([
		f.a.send({ type: "create", cwd: f.a.agent, name: "lead" }) as Promise<SessionRow>,
		f.b.send({ type: "create", cwd: f.b.agent, name: "peer" }) as Promise<SessionRow>,
	]);
	await f.a.send({ type: "prompt", activeSessionId: lead.activeSessionId, message: "wake peer" });
	await f.a.wait(lead);
	const wake = await waitForWake(lead, peer);
	expect(deliveries(peer.sessionPath, wake), "the peer received the message before restart").toEqual([wakeMessage]);

	for (const result of await Promise.allSettled([f.a.restart(), f.b.restart()])) {
		if (result.status === "rejected") throw result.reason;
	}
	await f.a.send({ type: "prompt", activeSessionId: lead.activeSessionId, message: "read wake receipt" });
	await Promise.all([f.a.wait(lead), f.b.wait(peer)]);
	expect((await f.a.list()).sessions, "the first daemon reopens the same lead under its original name").toEqual([
		expect.objectContaining({
			name: lead.name,
			activeSessionId: lead.activeSessionId,
			sessionPath: lead.sessionPath,
			state: "running",
		}),
	]);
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
	await f.a.start();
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
	await f.a.start();
	const lead = await f.a.create("lead");
	await f.b.start();
	const peer = await f.b.create("peer", "hold model");
	await f.b.whileRunning(f.held, peer.workerPid);
	// The CLI does not expose user abort. Use the same daemon command as an attached client.
	expect(
		await f.b.send({ type: "abort", activeSessionId: peer.activeSessionId }),
		"user stop completed before the send",
	).toEqual({ aborted: true });
	await f.a.turn(lead, "send to stopped");
	const receipt = storedReceipt(lead.sessionPath, "lead", "peer");
	await f.b.whileRunning(f.admitted(receipt), peer.workerPid);
	await f.b.wait(peer);
	expect(
		deliveries(peer.sessionPath, receipt),
		"an admitted held message does not resume or write to the stopped peer",
	).toEqual([]);
	expect(
		f.calls.filter((text) => text.includes(heldMessage)),
		"the stopped peer makes no model call for the held offer",
	).toEqual([]);
	expect(
		await f.b.whileRunning(f.inbox(peer.activeSessionId), peer.workerPid),
		"the broker still owns the unacknowledged offer",
	).toMatchObject({
		num_ack_pending: 1,
	});
	await f.b.turn(peer, "explicit resume");
	expect(
		deliveries(peer.sessionPath, receipt),
		"an explicit prompt resumes and delivers the same held offer once",
	).toEqual([heldMessage]);
});

it("keeps a killed root's held inputs, checks and enrollment without reopening it (AC-38)", async () => {
	await f.a.start();
	const root = await f.a.create("kill-target", "schedule check");
	await f.a.wait(root);
	const checkId = activeCheck(root);
	const enrollment = f.enrollment(root.activeSessionId);
	const record = readFileSync(enrollment);
	expect(await f.a.whileRunning(f.connections()), "the root is connected to the broker before kill").toContain(
		"cotal:kill-target",
	);
	await f.a.cli("prompt", root.activeSessionId, "hold model");
	await f.a.whileRunning(f.held, root.workerPid);
	expect(
		await f.a.cli("prompt", root.activeSessionId, "keep this local input"),
		"the root accepted input behind its blocked turn",
	).toEqual({ disposition: "queued" });
	expect(await f.a.cli("kill", root.activeSessionId), "the CLI kill closed the worker").toEqual({ closed: true });
	expect(
		await f.a.whileRunning(f.connections()),
		"kill closed the root's broker connection while the daemon was still up",
	).not.toContain("cotal:kill-target");

	expect(isProcessAlive(root.workerPid), "kill stopped the worker before supervisor shutdown").toBe(false);

	await f.a.restart();
	expect((await f.a.list()).sessions, "startup does not reopen the killed root or start its checks").toEqual([]);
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
	expect(activeCheck(root), "kill preserves the same check definition after restart").toBe(checkId);
	expect(readFileSync(enrollment), "kill preserves the stopped root's enrollment record").toEqual(record);
	expect(
		await f.a.whileRunning(f.connections()),
		"startup did not reconnect the killed root to the broker",
	).not.toContain("cotal:kill-target");
});

it("deletes a child's held inputs, checks and enrollment without reopening it (AC-38)", async () => {
	await f.a.start();
	const lead = await f.a.create("lead", "spawn disposable");
	await f.a.wait(lead);
	await f.a.childSettled(lead, cellResult(lead.sessionPath).rlm_child_id);
	await f.a.turn(lead, "read retained");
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
	expect(await f.a.whileRunning(f.connections()), "the disposable child is connected before deletion").toContain(
		"cotal:disposable",
	);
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
	expect(
		await f.a.whileRunning(f.connections()),
		"deletion closed the child's connection while the daemon was still up",
	).toEqual(["cotal:lead"]);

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
	expect(
		await f.a.whileRunning(f.connections()),
		"startup reconnected only the retained lead, not the deleted child",
	).toEqual(["cotal:lead"]);
});

async function waitForWake(lead: SessionRow, peer: SessionRow) {
	const wake = storedReceipt(lead.sessionPath, "lead", "peer");
	await f.b.whileRunning(f.admitted(wake), peer.workerPid);
	await f.b.wait(peer);
	return wake;
}

function activeCheck({ sessionPath, name }: SessionRow | ChildRow) {
	const state = JSON.parse(readFileSync(scheduledJobsPath(sessionPath), "utf8"));
	// Run history and the next due time may change; the active definition must not.
	expect(state, `${name} has a real active five-minute check`).toMatchObject({
		jobs: [{ id: expect.any(String), prompt: "check progress", status: "active", schedule: { intervalMs: 300_000 } }],
	});
	return state.jobs[0].id as string;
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
	const broker = await startBroker(root, auth, port, cleanups);
	await Promise.race([broker.failed, bootstrapBroker(server, auth)]);
	writeMeshConfig(mesh, auth, server);

	const model = await startModel();
	const fixtureFailed = Promise.race([broker.failed, model.failed]);
	void fixtureFailed.catch(() => {});
	const observe = join(root, "observe.mjs");
	// The same worker admission seam as cotal.test.ts, with a loopback notification so
	// the real CLI can start the supervisor and its workers without a test-only command.
	writeFileSync(
		observe,
		`import childProcess from "node:child_process";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const startsDaemon = process.argv[2] === "daemon" && process.argv[3] === "start";
const isSupervisor = process.argv[1]?.endsWith("/daemon/supervisor.js");
if (startsDaemon || isSupervisor) {
  const fork = childProcess.fork;
  childProcess.fork = (entry, args, options) => {
    // Keep the launcher as the sole writer on its supervisor event pipe.
    // Worker events use a separate pipe inherited by the supervisor at fd 4.
    const child = fork(entry, args, startsDaemon ? { ...options, stdio: [...options.stdio, 4] } : options);
    const report = (status) => writeSync(startsDaemon ? 3 : 4, JSON.stringify({
      role: startsDaemon ? "Supervisor" : "Worker", pid: child.pid, ...status,
    }) + "\\n");
    if (startsDaemon) {
      child.unref = () => {};
      report({ kind: "launched" });
    }
    child.once("exit", (code, signal) => report({ kind: "exit", code, signal }));
    child.once("error", (error) => report({ kind: "error", error: error.message }));
    return child;
  };
  syncBuiltinESMExports();
}
if (process.argv[1]?.endsWith("/daemon/worker.js")) {
  const { DaemonInput } = await import(${JSON.stringify(inputEntry)});
  ${observeCotalAdmission(`void fetch(${JSON.stringify(`${model.url}/admitted/`)} + args[0].details.cotalId).catch((error) => {
      console.error(error);
      process.exit(1);
    });`)}
}`,
	);
	const a = daemon(join(root, "a"), mesh, model.url, observe, fixtureFailed);
	const b = daemon(join(root, "b"), mesh, model.url, observe, fixtureFailed);
	const enrollment = (id: string) => join(mesh, "enrollments", `${id}.json`);
	return {
		a,
		b,
		async startPair() {
			const results = await Promise.allSettled([a.start(), b.start()]);
			for (const result of results) {
				if (result.status === "rejected") throw result.reason;
			}
		},
		enrollment,
		calls: model.calls,
		held: model.held,
		childWoken: model.childWoken,
		admitted: (receipt: Receipt) => Promise.race([fixtureFailed, model.admitted(receipt.cotalId)]),
		async connections() {
			const account = auth.account.pub;
			const creds = await mintAccountCensusCreds(auth, newIdentity());
			const nc = await connect({
				servers: server,
				...standaloneConnectOpts({ creds, tls: false }),
				reconnect: false,
			});
			try {
				const inbox = createInbox(accountCensusInboxPrefix(account));
				const replies = nc.subscribe(inbox, { max: 1 });
				nc.publish(connzRequestSubject(account), JSON.stringify({ limit: 20 }), { reply: inbox });
				for await (const reply of replies) {
					const { data } = reply.json<{ data: { connections: { name: string }[] } }>();
					return data.connections.map(({ name }) => name);
				}
				throw new Error("Broker disconnected before the connection census reply");
			} finally {
				await nc.close();
			}
		},
		async inbox(id: string) {
			const { identity, lifecycleUid } = JSON.parse(readFileSync(enrollment(id), "utf8"));
			// JetStream uses the broker client's own request timeout, which cannot be disabled.
			return brokerInbox(server, auth, identity.id, lifecycleUid);
		},
	};
}

function daemon(agent: string, mesh: string, url: string, observe: string, fixtureFailed: Promise<never>) {
	mkdirSync(agent);
	symlinkSync(mesh, join(agent, "mesh"), "dir");
	writeLocalModel(agent, `${url}/v1`, [{ id: "echo" }], { cacheWarming: "off" });
	const env = {
		...process.env,
		HOME: dirname(agent),
		PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
		[ENV_AGENT_DIR]: agent,
		PI_AGENT_HOME: agent,
		[`${ENV_PREFIX}_KERNEL_VENV`]:
			process.env[`${ENV_PREFIX}_KERNEL_VENV`] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)),
		NODE_OPTIONS: `--import=${observe}`,
	};
	let supervisor: ReturnType<typeof startSupervisor> | undefined;
	function whileRunning<T>(work: Promise<T>, workerPid?: number): Promise<T> {
		if (!supervisor) throw new Error("Supervisor has not started");
		return Promise.race([
			supervisor.failed,
			fixtureFailed,
			...(workerPid === undefined ? [] : [supervisor.workerFailed(workerPid)]),
			work,
		]);
	}
	async function cli(...args: string[]) {
		return JSON.parse(await whileRunning(runCli(["daemon", ...args], { cwd: agent, env })));
	}
	async function start() {
		supervisor = startSupervisor(agent, env);
		await whileRunning(supervisor.ready);
	}
	async function stop() {
		if (!supervisor) return;
		let cliStop: Promise<string> | undefined;
		try {
			await supervisor.ready;
			if (supervisor.hasExited()) await supervisor.failed;
			const stopping = runCli(["daemon", "stop"], { cwd: agent, env });
			cliStop = stopping;
			// A clean exit is expected during stop, even if it precedes the CLI's reply.
			const reply = await Promise.race([
				supervisor.exited.then((exit) => {
					if (exit.code !== 0) throw processFailure(exit);
					return stopping;
				}),
				stopping,
			]);
			expect(JSON.parse(reply), "the supervisor stopped").toEqual({ stopped: true });
			const exit = await supervisor.exited;
			if (exit.code !== 0) throw processFailure(exit);
			await supervisor.launcherExit;
		} catch (error) {
			// End the launcher and drain its supervisor pipe before reading the last reported PID.
			supervisor.killLauncher();
			await Promise.allSettled([supervisor.exited, supervisor.launcherExit]);
			const pid = supervisor.pid();
			if (pid !== undefined) signalProcessGroupIfHeld(pid, "SIGKILL");
			// A stop that raced the crash may already have a CLI waiting on the daemon socket.
			await cliStop?.catch(() => {});
			throw error;
		} finally {
			supervisor.closeEvents();
			supervisor = undefined;
		}
	}
	cleanups.push(stop);
	function send(command: Command) {
		const previous = process.env[ENV_AGENT_DIR];
		const previousHome = process.env.PI_AGENT_HOME;
		const kernelVenv = `${ENV_PREFIX}_KERNEL_VENV`;
		const previousVenv = process.env[kernelVenv];
		vi.stubEnv(ENV_AGENT_DIR, agent);
		vi.stubEnv("PI_AGENT_HOME", agent);
		vi.stubEnv(kernelVenv, env[kernelVenv]);
		try {
			// request() selects and connects to the socket before its first await.
			return whileRunning(request(command));
		} finally {
			vi.stubEnv(ENV_AGENT_DIR, previous);
			vi.stubEnv("PI_AGENT_HOME", previousHome);
			vi.stubEnv(kernelVenv, previousVenv);
		}
	}
	const wait = (row: SessionRow) => send({ type: "wait_for_idle", activeSessionId: row.activeSessionId });
	return {
		agent,
		cli,
		wait,
		whileRunning,
		async childSettled(lead: SessionRow, id: string) {
			const settled = Promise.withResolvers<void>();
			function read() {
				try {
					const child = readChildLedger(lead.sessionPath).find((row) => row.id === id);
					if (!child) throw new Error(`Spawned child ${id} is missing from the ledger`);
					if (child.status !== "queued" && child.status !== "running") settled.resolve();
				} catch (error) {
					settled.reject(error);
				}
			}
			// Watch the directory before reading; the ledger is replaced atomically.
			const watcher = watch(dirname(lead.sessionPath), read);
			watcher.once("error", settled.reject);
			try {
				read();
				await whileRunning(settled.promise, lead.workerPid);
			} finally {
				watcher.close();
			}
		},
		start,
		send,
		async restart() {
			await stop();
			await start();
		},
		list: () => send({ type: "list" }) as Promise<{ sessions: (SessionRow | ChildRow)[] }>,
		create: async (name: string, message?: string): Promise<SessionRow> =>
			cli("create", "--name", name, ...(message ? [message] : [])),
		async turn(row: SessionRow, prompt: string) {
			await cli("prompt", row.activeSessionId, prompt);
			await wait(row);
		},
	};
}

type ProcessEvent = { role: "Supervisor" | "Worker"; pid?: number } & (
	| { kind: "launched" }
	| { kind: "exit"; code: number | null; signal: string | null }
	| { kind: "error"; error: string }
);
type ProcessExit = Extract<ProcessEvent, { kind: "exit" }>;

function processFailure(event: Exclude<ProcessEvent, { kind: "launched" }>) {
	const reason = event.kind === "error" ? event.error : (event.signal ?? `code ${event.code}`);
	return new Error(`${event.role} ${event.pid ?? "(no PID)"} exited or failed: ${reason}`);
}

function startSupervisor(cwd: string, env: NodeJS.ProcessEnv) {
	const launcher = spawn(process.execPath, [cliEntry, "daemon", "start"], {
		cwd,
		env,
		stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
	});
	// spawn() does not type the extra pipe; the stdio layout above fixes its direction.
	const reply = createInterface({ input: launcher.stdout! });
	const supervisorPipe = launcher.stdio[3] as Readable;
	const workerPipe = launcher.stdio[4] as Readable;
	const supervisorEvents = createInterface({ input: supervisorPipe });
	const workerEvents = createInterface({ input: workerPipe });
	const ready = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<ProcessExit>();
	const failed = Promise.withResolvers<never>();
	const workers = new Map<number, ReturnType<typeof Promise.withResolvers<never>>>();
	function worker(pid: number) {
		let event = workers.get(pid);
		if (!event) {
			event = Promise.withResolvers<never>();
			void event.promise.catch(() => {});
			workers.set(pid, event);
		}
		return event;
	}
	let pid: number | undefined;
	let supervisorEnded = false;
	let stderr = "";
	launcher.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const launcherExit = once(launcher, "exit").then(([code, signal]) => {
		if (code !== 0) throw new Error(`daemon start failed (${signal ?? `code ${code}`}): ${stderr}`);
	});
	void launcherExit.then(() => failed.reject(new Error("Daemon launcher exited")), failed.reject);
	// Only the launcher owns this pipe. Drain any buffered supervisor events before declaring a missing relay.
	supervisorEvents.once("error", exited.reject);
	supervisorEvents.once("close", () => {
		supervisorEnded = true;
		void launcherExit.then(
			() => exited.reject(new Error("Daemon launcher closed its pipe without a supervisor exit event")),
			exited.reject,
		);
	});
	reply.once("error", ready.reject);
	reply.once("line", (line) => {
		try {
			const started: { pid: number } = JSON.parse(line);
			pid = started.pid;
			ready.resolve();
		} catch (error) {
			ready.reject(error);
		}
	});
	supervisorEvents.on("line", (line) => {
		const event: ProcessEvent = JSON.parse(line);
		if (event.kind === "launched") pid = event.pid;
		else {
			supervisorEnded = true;
			if (event.kind === "exit") exited.resolve(event);
			else exited.reject(processFailure(event));
		}
	});
	workerEvents.once("error", failed.reject);
	workerEvents.on("line", (line) => {
		const event: ProcessEvent = JSON.parse(line);
		if (event.kind !== "launched" && event.pid !== undefined) worker(event.pid).reject(processFailure(event));
	});
	void exited.promise.then((event) => failed.reject(processFailure(event)), failed.reject);
	void failed.promise.catch(() => {});
	return {
		ready: Promise.race([failed.promise, ready.promise]),
		exited: exited.promise,
		failed: failed.promise,
		launcherExit,
		hasExited: () => supervisorEnded,
		killLauncher: () => launcher.kill("SIGKILL"),
		closeEvents: () => {
			supervisorPipe.destroy();
			workerPipe.destroy();
		},
		pid: () => pid,
		workerFailed: (workerPid: number) => worker(workerPid).promise,
	};
}

async function startModel() {
	const calls: string[] = [];
	const held = Promise.withResolvers<void>();
	const childWoken = Promise.withResolvers<void>();
	const failed = Promise.withResolvers<never>();
	void failed.promise.catch(() => {});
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
		try {
			let raw = "";
			for await (const chunk of req) raw += chunk;
			const last = JSON.parse(raw).messages.at(-1);
			const text = typeof last.content === "string" ? last.content : last.content?.[0]?.text;
			if (last.role === "user" && typeof text === "string") {
				calls.push(text);
				if (text.includes(childProbe)) childWoken.resolve();
			}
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
		} catch (error) {
			failed.reject(new Error("Faux model request failed", { cause: error }));
			res.destroy();
		}
	});
	model.on("error", failed.reject);
	model.listen(0, "127.0.0.1");
	cleanups.push(async () => {
		model.closeAllConnections();
		await new Promise<void>((resolve) => model.close(() => resolve()));
	});
	await Promise.race([failed.promise, once(model, "listening")]);
	return {
		calls,
		url: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
		held: held.promise,
		childWoken: childWoken.promise,
		failed: failed.promise,
		admitted: (id: string) => admission(id).promise,
	};
}
