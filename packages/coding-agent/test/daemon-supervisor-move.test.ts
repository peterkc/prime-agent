import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as core from "@cotal-ai/core";
import * as lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repositorySocketPath } from "../src/cli/repository-daemon.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AgentCronJobStore } from "../src/core/cron-jobs.js";
import { acquireSessionLease, SESSION_LEASES_ENABLED_ENV } from "../src/core/session-lease.js";
import { CURRENT_SESSION_VERSION, SessionManager } from "../src/core/session-manager.js";
import {
	acquireSessionMoveLeases,
	type SessionMoveJournal,
	type SessionMoveReport,
	sessionMovePaths,
} from "../src/core/session-move.js";
import * as enrollment from "../src/modes/daemon/cotal/enrollment.js";
import { type MeshEndpointOptions, MeshEndpoints } from "../src/modes/daemon/cotal/mesh-endpoints.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import {
	createDaemonCommandEnvelope,
	DAEMON_SCHEMA_REVISION,
	type DaemonCommand,
	type DaemonResponse,
} from "../src/modes/daemon/daemon-protocol.js";
import { DaemonSupervisor } from "../src/modes/daemon/daemon-supervisor.js";
import { RlmSpawnLedger } from "../src/modes/daemon/rlm-ledger.js";
import { serializeJsonLine } from "../src/modes/rpc/jsonl.js";
import * as atomic from "../src/utils/atomic-file.js";

vi.mock("node:fs", async (original) => ({ ...(await original<typeof fs>()) }));
vi.mock("node:fs/promises", async (original) => ({ ...(await original<typeof fsp>()) }));
vi.mock("proper-lockfile", async (original) => ({ ...(await original<typeof lockfile>()) }));
vi.mock("../src/utils/atomic-file.js", async (original) => ({ ...(await original<typeof atomic>()) }));
vi.mock("@cotal-ai/core", async (original) => ({
	...(await original<typeof core>()),
	CotalEndpoint: function (options: core.EndpointOptions) {
		if (!new.target) throw new TypeError("CotalEndpoint requires new");
		return new Endpoint(options);
	},
}));
class Endpoint extends EventEmitter {
	static instances: Endpoint[] = [];
	readonly start = vi.fn(async () => undefined);
	readonly stop = vi.fn(async () => undefined);
	readonly provisionDmInbox = vi.fn(async () => undefined);
	readonly provisionDlvInbox = vi.fn(async () => undefined);
	readonly reissueAcl = vi.fn(async () => undefined);
	readonly unicastAttributed = vi.fn(async () => ({ msg: { id: "published" }, ack: { seq: 1, duplicate: false } }));
	constructor(readonly options: core.EndpointOptions) {
		super();
		Endpoint.instances.push(this);
	}
}
interface Harness {
	handoffMeshMessage: MeshEndpointOptions["handoff"];
	mesh: MeshEndpoints;
	workers: Map<string, unknown>;
	roster(): { write(entry: object): void };
	recoverSessionMoves(): Promise<SessionMoveReport[]>;
	cleanupSupervisorResources(): Promise<void>;
	finishShutdown(fate: { kind: "archive" }): Promise<void>;
	withEvictionFence(message: string, action: () => Promise<void>): Promise<void>;
	stopSessionMoves(): Promise<void>;
	commitWorkerFate(): Promise<void>;
	sessionMoves: Promise<unknown>;
	mutationDrain: { waitForDrain(...args: unknown[]): Promise<void> };
	shuttingDown: boolean;
	updateRestartPhase?: string;
	stopSignal?: string;
}
const roots: string[] = [];
const supervisors: DaemonSupervisor[] = [];
const clients: DaemonClient[] = [];
const startupReports = new WeakMap<DaemonSupervisor, SessionMoveReport[]>();
function harness(supervisor: DaemonSupervisor): Harness {
	return supervisor as unknown as Harness;
}
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	for (const supervisor of supervisors.splice(0).reverse()) await harness(supervisor).cleanupSupervisorResources();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.useRealTimers();
	Endpoint.instances = [];
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
async function start(
	root: string,
	sessionDir: string,
	socket: string,
	descriptorDir = join(root, `workers-${supervisors.length}`),
) {
	const supervisor = new DaemonSupervisor(socket, {
		defaultSessionConfig: { agentDir: root, cwd: root, sessionDir },
		descriptorDir,
	});
	supervisors.push(supervisor);
	const recovery = vi.spyOn(harness(supervisor), "recoverSessionMoves");
	await supervisor.start();
	startupReports.set(supervisor, await recovery.mock.results[0]!.value);
	recovery.mockRestore();
	return supervisor;
}
async function fixture(startNow = true, id: string = randomUUID()) {
	const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "prime-move-")));
	roots.push(root);
	vi.stubEnv(ENV_AGENT_DIR, root);
	vi.stubEnv("PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR", join(root, "owners"));
	fs.mkdirSync(join(root, "bin"));
	vi.stubEnv("PATH", join(root, "bin"));
	fs.writeFileSync(join(root, "settings.json"), JSON.stringify({ agentMessageTransport: "cotal" }));
	const sourceDir = join(root, "source", "sessions");
	const targetDir = join(root, "target", "sessions");
	fs.mkdirSync(sourceDir, { recursive: true });
	fs.mkdirSync(targetDir, { recursive: true });
	const sourceFile = join(sourceDir, `${id}.jsonl`);
	fs.writeFileSync(
		sourceFile,
		`${JSON.stringify({ type: "session", id, version: CURRENT_SESSION_VERSION, cwd: root, timestamp: new Date().toISOString() })}\n${JSON.stringify({ type: "session_info", id: "name", parentId: null, timestamp: new Date().toISOString(), name: "moving" })}\n`,
	);
	const checked = sessionMovePaths({
		sessionId: id,
		agentDir: root,
		sourceSessionDir: sourceDir,
		sourceFile,
		targetSessionDir: targetDir,
	});
	if (!checked.ok) throw new Error(checked.reason);
	const paths = checked.value;
	fs.mkdirSync(paths.sourceArtifacts, { recursive: true });
	fs.writeFileSync(join(paths.sourceArtifacts, "keep.txt"), "artifact");
	const meshRoot = join(root, "mesh");
	fs.mkdirSync(meshRoot);
	fs.writeFileSync(join(meshRoot, "mesh.json"), JSON.stringify({ space: "prime", server: "nats://127.0.0.1:1" }));
	fs.writeFileSync(
		join(meshRoot, "signer.json"),
		JSON.stringify(core.stripSpaceAuth(await core.createSpaceAuth("prime"))),
		{ mode: 0o600 },
	);
	const socket = join(root, "source.sock");
	const targetSocket = join(root, "target.sock");
	await enrollment.publishDirectory(meshRoot, enrollment.ensureEnrollmentRecord(meshRoot, id, sourceFile), socket);
	const supervisor = startNow ? await start(root, sourceDir, socket) : undefined;
	if (supervisor) await harness(supervisor).mesh.openSession(id, sourceFile);
	const command = {
		type: "move_saved_session" as const,
		sessionPath: sourceFile,
		targetSessionDir: targetDir,
		targetCwd: join(root, "target"),
		targetSocket,
	};
	return { root, paths, meshRoot, id, sourceDir, targetDir, socket, targetSocket, supervisor, command };
}
/** Holds the first artifact copy open until `release`, as a large file would. */
function holdCopy() {
	const started = deferred();
	const held = deferred();
	const copyFile = fsp.copyFile;
	vi.spyOn(fsp, "copyFile").mockImplementationOnce(async (...args) => {
		started.resolve();
		await held.promise;
		return copyFile(...args);
	});
	return { started: started.promise, release: held.resolve };
}
async function dispatch(
	f: Awaited<ReturnType<typeof fixture>>,
	command: DaemonCommand = f.command,
): Promise<DaemonResponse> {
	const client = new DaemonClient(f.socket);
	clients.push(client);
	await client.connect();
	await client.waitForHello();
	return client.request(command);
}
/** A stored session whose jobs file holds one finished job that the daemon has listed. */
async function finishedJob() {
	const f = await fixture(false);
	const store = AgentCronJobStore.forSessionArtifacts();
	store.registerSessionArtifact(f.id, f.paths.sourceArtifacts);
	const job = await store.create({
		sessionId: f.id,
		activeSessionId: f.id,
		sessionFile: f.paths.sourceFile,
		cwd: f.root,
		prompt: "done",
		source: "heartbeat",
		scheduleText: "in 1 day",
	});
	const file = join(f.paths.sourceArtifacts, "scheduled-jobs.json");
	fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"active"', '"completed"'));
	const before = fs.readFileSync(file, "utf8");
	await start(f.root, f.sourceDir, f.socket);
	// A listing with inactive jobs lets the cancel find a finished one.
	await dispatch(f, { type: "cron_list", includeInactive: true });
	return { f, file, before, job };
}
function freeLeases(paths: Awaited<ReturnType<typeof fixture>>["paths"]) {
	const lease = acquireSessionMoveLeases(paths, paths.agentDir);
	lease.release();
}
function freeClaim(f: Awaited<ReturnType<typeof fixture>>) {
	const claim = enrollment.claimEnrollment(f.meshRoot, f.id, f.paths.targetFile);
	claim.release();
}
function writeJournal(f: Awaited<ReturnType<typeof fixture>>, phase: SessionMoveJournal["phase"], published = false) {
	const bytes = fs.readFileSync(f.paths.sourceFile);
	const journal: SessionMoveJournal = {
		...f.paths,
		version: 1,
		phase,
		endpointSuspended: true,
		artifactsPresent: true,
		createdDirectories: [],
		targetCwd: f.command.targetCwd,
		targetSocket: f.targetSocket,
		fileBytes: bytes.length,
		fileSha256: createHash("sha256").update(bytes).digest("hex"),
	};
	fs.mkdirSync(join(f.root, "session-moves"), { recursive: true });
	if (published) fs.renameSync(f.paths.sourceFile, f.paths.targetFile);
	else if (phase !== "suspending") {
		fs.copyFileSync(f.paths.sourceFile, f.paths.fileTemporary);
		fs.mkdirSync(f.paths.targetArtifactRoot, { recursive: true });
		fs.cpSync(f.paths.sourceArtifacts, f.paths.artifactTemporary, { recursive: true });
		const { dev, ino } = fs.lstatSync(f.paths.artifactTemporary, { bigint: true });
		Object.assign(journal, { artifactIdentity: `${dev}:${ino}` });
		if (phase === "committing" || phase === "committed") {
			fs.renameSync(f.paths.sourceFile, f.paths.sourceBackup);
			fs.renameSync(f.paths.artifactTemporary, f.paths.targetArtifacts);
		}
	}
	fs.writeFileSync(f.paths.journalPath, JSON.stringify(journal));
	return journal;
}
describe("supervisor session move", () => {
	it.each(["success", "record-failure", "foreign-claim"])(
		"fork move transfers only an existing retained-child enrollment (%s)",
		async (state) => {
			const f = await fixture();
			const id = randomUUID();
			const source = join(f.paths.sourceArtifacts, "sub-retained", `${id}.jsonl`);
			fs.mkdirSync(dirname(source), { recursive: true });
			fs.writeFileSync(
				source,
				`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, cwd: f.root, parentSession: f.paths.sourceFile, rlmDepth: 1, timestamp: "t1" })}\n`,
			);
			const original = enrollment.ensureEnrollmentRecord(f.meshRoot, id, source);
			await enrollment.publishDirectory(f.meshRoot, original, f.socket);
			let claim: ReturnType<typeof enrollment.claimEnrollment> | undefined;
			if (state === "foreign-claim") claim = enrollment.claimEnrollment(f.meshRoot, id, source);
			else await harness(f.supervisor!).mesh.openSession(id, source);
			const update = enrollment.updateEnrollmentPath;
			if (state === "record-failure")
				vi.spyOn(enrollment, "updateEnrollmentPath").mockImplementation(async (root, sessionId, file) => {
					if (sessionId === id) throw new Error("child transfer refused");
					return update(root, sessionId, file);
				});
			try {
				const result = await dispatch(f);
				if (state === "foreign-claim") {
					expect(result).toMatchObject({
						success: false,
						error: expect.stringContaining("claimed by another daemon"),
					});
					expect(fs.existsSync(source)).toBe(true);
					expect(fs.existsSync(f.paths.targetFile)).toBe(false);
				} else {
					expect(result).toMatchObject({
						success: true,
						data: { moved: true, recoveryPending: state === "record-failure" },
					});
					if (state === "record-failure") {
						vi.mocked(enrollment.updateEnrollmentPath).mockRestore();
						await harness(f.supervisor!).recoverSessionMoves();
					}
					expect(enrollment.readEnrollment(f.meshRoot, id)).toEqual({
						...original,
						sessionFile: join(f.paths.targetArtifacts, "sub-retained", `${id}.jsonl`),
					});
					expect(enrollment.readDirectory(f.meshRoot, id)).toMatchObject({ homeSocket: f.targetSocket });
					expect(await new RlmSpawnLedger(f.root, f.targetDir).liveEdges()).toEqual([]);
				}
			} finally {
				claim?.release();
			}
		},
	);

	it("fork move carries a deliberately deleted child without re-enrollment, including explicit reopen and restart", async () => {
		const f = await fixture();
		const id = randomUUID();
		const child = join(f.paths.sourceArtifacts, "sub-deleted", `${id}.jsonl`);
		fs.mkdirSync(dirname(child), { recursive: true });
		fs.writeFileSync(
			child,
			`${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, cwd: f.root, parentSession: f.paths.sourceFile, rlmDepth: 1, timestamp: "t1" })}\n`,
		);
		const ledger = new RlmSpawnLedger(f.root, f.sourceDir);
		await ledger.appendSpawn({
			childId: "deleted-child",
			parent: f.paths.sourceFile,
			child,
			depth: 1,
			name: "retained",
		});
		await ledger.appendDelete({ childId: "deleted-child", child, reason: "user" });
		expect(await dispatch(f)).toMatchObject({ success: true, data: { moved: true, original: { deleted: true } } });
		const targetChild = join(f.paths.targetArtifacts, "sub-deleted", `${id}.jsonl`);
		expect(fs.existsSync(child)).toBe(false);
		expect(fs.existsSync(targetChild)).toBe(true);
		const target = await start(f.root, f.targetDir, f.targetSocket);
		await expect(harness(target).mesh.openSession(id, targetChild)).rejects.toThrow(
			"RLM child was deliberately deleted",
		);
		expect(fs.existsSync(enrollment.enrollmentPath(f.meshRoot, id))).toBe(false);
		expect(fs.existsSync(enrollment.directoryPath(f.meshRoot, id))).toBe(false);
		expect(await new RlmSpawnLedger(f.root, f.targetDir).liveEdges()).toEqual([]);
	});

	it.each(
		["win32", "darwin"].flatMap((platform) =>
			["directory", "file"].flatMap((kind) => ["relocation", "mesh"].map((scope) => ({ platform, kind, scope }))),
		),
	)("F11 $platform $kind $scope fsync keeps the platform failure boundary", async ({ platform, kind, scope }) => {
		const f = await fixture();
		const sync = fs.fsyncSync,
			open = fs.openSync;
		const handles = new Map<number, string>();
		const record = enrollment.enrollmentPath(f.meshRoot, f.id);
		const fault =
			scope === "mesh"
				? kind === "directory"
					? dirname(record)
					: record
				: kind === "directory"
					? f.root
					: join(f.paths.artifactTemporary, "keep.txt");
		vi.spyOn(process, "platform", "get").mockReturnValue(platform as NodeJS.Platform);
		vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
			const fd = open(path, flags, mode);
			handles.set(fd, String(path));
			return fd;
		});
		vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
			if (handles.get(fd) === fault) throw new Error("fsync refused");
			return sync(fd);
		});
		const openFile = fsp.open;
		vi.spyOn(fsp, "open").mockImplementation(async (path, flags, mode) => {
			const file = await openFile(path, flags, mode);
			if (path === fault) vi.spyOn(file, "sync").mockRejectedValue(new Error("fsync refused"));
			return file;
		});
		const response = await dispatch(f);
		const supported = platform === "win32" && kind === "directory";
		if (supported || scope === "mesh")
			expect(response).toMatchObject({
				success: true,
				data: { moved: true, mesh: { status: supported ? "updated" : "failed" } },
			});
		else expect(response).toMatchObject({ success: false });
		if (!supported) expect(JSON.stringify(response)).toContain("fsync refused");
	});
	it.each([true, false])("F6 move success=%s reports only its own recovery pass", async (valid) => {
		const f = await fixture(false);
		writeJournal(f, "suspending");
		await start(f.root, f.sourceDir, f.socket);
		writeJournal(f, "copying");
		const command = valid ? f.command : { ...f.command, targetSessionDir: f.sourceDir };
		const first = await dispatch(f, command);
		expect(first).toMatchObject({ success: valid, data: { recovered: [{ status: "rolled_back" }] } });
		expect((first.data as { recovered: unknown[] }).recovered).toHaveLength(1);
		expect(await dispatch(f, command)).toMatchObject({ success: false, data: { recovered: [] } });
	});

	it("AC-15 move waits for the actual paused handoff and prevents a late worker wake", async () => {
		const f = await fixture();
		const sup = harness(f.supervisor!);
		const handoff = deferred();
		const entered = deferred();
		const stopped = deferred();
		const deliver = sup.handoffMeshMessage.bind(sup);
		vi.spyOn(sup, "handoffMeshMessage").mockImplementation(async (...args) => {
			entered.resolve();
			await handoff.promise;
			return deliver(...args);
		});
		const endpoint = Endpoint.instances.find(
			(instance) => instance.options.card?.id === enrollment.readEnrollment(f.meshRoot, f.id).identity.id,
		)!;
		endpoint.stop.mockImplementationOnce(async () => {
			stopped.resolve();
		});
		endpoint.emit(
			"message",
			{ id: "held", parts: [{ kind: "text", text: "hello" }], from: { id: "local.sender", name: "sender" } },
			{ durable: true, ack: vi.fn() },
			{ kind: "dm" },
		);
		await entered.promise;
		const moving = dispatch(f);
		let response: DaemonResponse;
		try {
			await stopped.promise;
			vi.useFakeTimers();
			await vi.advanceTimersByTimeAsync(0);
			expect(fs.existsSync(f.paths.targetFile)).toBe(false);
			expect(JSON.parse(fs.readFileSync(f.paths.journalPath, "utf8")).phase).toBe("suspending");
			expect(() => enrollment.claimEnrollment(f.meshRoot, f.id, f.paths.sourceFile)).toThrow();
		} finally {
			handoff.resolve();
			vi.useRealTimers();
			response = await moving;
		}
		expect(response).toMatchObject({ success: true, data: { moved: true } });
		expect(sup.workers.size).toBe(0);
		freeClaim(f);
		freeLeases(f.paths);
	});
	/** A daemon other than the session's home, with the session's claim held elsewhere until `release`. */
	async function claimedElsewhere() {
		const f = await fixture(false);
		const claim = enrollment.claimEnrollment(f.meshRoot, f.id, f.paths.sourceFile);
		const socket = join(f.root, "archiq.sock");
		const supervisor = harness(await start(f.root, f.sourceDir, socket)) as unknown as Harness & {
			writeRosterEntry(entry: object): void;
		};
		const sessions = (supervisor.mesh as unknown as { sessions: Map<string, unknown> }).sessions;
		const summary = {
			id: "active",
			activeSessionId: "active",
			sessionId: f.id,
			sessionFile: f.paths.sourceFile,
			cwd: f.root,
		};
		return { f, claim, socket, supervisor, sessions, summary };
	}

	it("pi-dkwcu a roster change enrolls a session again after another daemon releases its claim, at most every 30 seconds", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { f, claim, supervisor, sessions, summary } = await claimedElsewhere();
		const first = vi.spyOn(supervisor.mesh, "enqueueEnrollment");
		const retry = vi.spyOn(supervisor.mesh, "retryClaimedEnrollment");
		const entry = { agentId: f.id, summary };
		try {
			supervisor.writeRosterEntry(entry);
			await first.mock.results[0]!.value;
		} finally {
			claim.release();
		}
		supervisor.writeRosterEntry(entry);
		await retry.mock.results[0]!.value;
		expect(sessions.has(f.id)).toBe(false);
		vi.setSystemTime(Date.now() + 30_000);
		supervisor.writeRosterEntry(entry);
		await retry.mock.results[1]!.value;
		expect(sessions.has(f.id)).toBe(true);
	});

	it("pi-dkwcu mesh_send enrolls the sender again at once after another daemon releases its claim", async () => {
		const { f, claim, socket, supervisor, summary } = await claimedElsewhere();
		const targetFile = join(f.sourceDir, "target.jsonl");
		fs.writeFileSync(targetFile, fs.readFileSync(f.paths.sourceFile, "utf8").replace(f.id, "target"));
		await supervisor.mesh.openSession("target", targetFile);
		await supervisor.mesh.openSession(f.id, f.paths.sourceFile);
		Object.assign(supervisor, {
			findWorkerForClient: async () => ({
				worker: { meshDeliveryCapable: true, meshReplacementCapable: true },
				summary,
			}),
		});
		const client = new DaemonClient(socket);
		clients.push(client);
		await client.connect();
		const send = () =>
			client.request({ type: "mesh_send", fromActiveSessionId: "active", targetSessionId: "target", message: "hi" });
		try {
			expect(await send()).toMatchObject({
				success: false,
				error: expect.stringContaining("claimed by another daemon"),
			});
		} finally {
			claim.release();
		}
		const stored = await send();
		expect(stored).toMatchObject({ success: true, data: { deliveryStatus: "stored", cotalId: "published" } });
		// The retry needs the file; the receipt goes back to the worker and must not carry a local path.
		expect((stored as { data: { from: object } }).data.from).not.toHaveProperty("sessionFile");
		expect(Endpoint.instances.at(-1)!.unicastAttributed).toHaveBeenCalledExactlyOnceWith(
			enrollment.readDirectory(f.meshRoot, "target")!.principal,
			"hi",
		);
	});

	it("#550 serves other requests while a move copies artifacts", async () => {
		const f = await fixture();
		const copy = holdCopy();
		const move = dispatch(f);
		await copy.started;
		const listed = await dispatch(f, { type: "list" });
		const during = fs.existsSync(f.paths.targetFile);
		copy.release();
		expect(listed).toMatchObject({ success: true });
		expect(during).toBe(false);
		expect(await move).toMatchObject({ success: true, data: { moved: true } });
		expect(fs.readFileSync(join(f.paths.targetArtifacts, "keep.txt"), "utf8")).toBe("artifact");
	});

	it.each(["shutdown", "lease loss"])(
		"#550 a daemon %s during a copy rolls the move back before it gives up the mesh",
		async (stop) => {
			const f = await fixture();
			const supervisor = harness(f.supervisor!);
			const copy = holdCopy();
			const move = dispatch(f).catch(() => undefined);
			await copy.started;
			const atMeshStop: object[] = [];
			const stopMesh = supervisor.mesh.stop.bind(supervisor.mesh);
			vi.spyOn(supervisor.mesh, "stop").mockImplementation(async () => {
				atMeshStop.push({
					source: fs.existsSync(f.paths.sourceFile),
					copy: fs.existsSync(f.paths.artifactTemporary),
					journal: fs.existsSync(f.paths.journalPath),
				});
				await stopMesh();
			});
			const stopped =
				stop === "shutdown"
					? supervisor.finishShutdown({ kind: "archive" })
					: supervisor.cleanupSupervisorResources();
			copy.release();
			await stopped;
			await move;
			expect(atMeshStop).toEqual([{ source: true, copy: false, journal: false }]);
			expect(fs.existsSync(f.paths.targetFile)).toBe(false);
			expect(fs.readFileSync(join(f.paths.sourceArtifacts, "keep.txt"), "utf8")).toBe("artifact");
			freeLeases(f.paths);
		},
	);

	it("#550 a SIGTERM stops the move before it waits for the workers", async () => {
		const f = await fixture();
		const supervisor = harness(f.supervisor!);
		const copy = holdCopy();
		const move = dispatch(f).catch(() => undefined);
		await copy.started;
		supervisor.stopSignal = "SIGTERM";
		const published: boolean[] = [];
		vi.spyOn(supervisor, "commitWorkerFate").mockImplementationOnce(async () => {
			copy.release();
			await supervisor.sessionMoves;
			published.push(fs.existsSync(f.paths.targetFile));
		});
		await supervisor.finishShutdown({ kind: "archive" });
		await move;
		expect(published).toEqual([false]);
		expect(fs.readFileSync(join(f.paths.sourceArtifacts, "keep.txt"), "utf8")).toBe("artifact");
	});

	it("#550 a stop during startup waits for move recovery", async () => {
		const f = await fixture(false);
		const supervisor = new DaemonSupervisor(f.socket, {
			defaultSessionConfig: { agentDir: f.root, cwd: f.root, sessionDir: f.sourceDir },
			descriptorDir: join(f.root, "workers-startup"),
		});
		supervisors.push(supervisor);
		const started = deferred();
		const held = deferred();
		const order: string[] = [];
		vi.spyOn(harness(supervisor), "recoverSessionMoves").mockImplementationOnce(async () => {
			started.resolve();
			await held.promise;
			order.push("recovered");
			return [];
		});
		const startup = supervisor.start();
		await started.promise;
		const stopped = harness(supervisor)
			.stopSessionMoves()
			.then(() => order.push("stopped"));
		// A full turn of the event loop: a stop that does not wait has ended by then.
		await new Promise((resolve) => setImmediate(resolve));
		held.resolve();
		await Promise.all([startup, stopped]);
		expect(order).toEqual(["recovered", "stopped"]);
	});

	it("#550 a job cancel that gets its lock during a move is refused and changes nothing", async () => {
		const { f, file, before, job } = await finishedJob();
		const copy = holdCopy();
		const waiting = deferred();
		const lock = lockfile.lock;
		vi.spyOn(lockfile, "lock").mockImplementation(async (...args) => {
			if (args[0] !== file) return lock(...args);
			waiting.resolve();
			await copy.started;
			return lock(...args);
		});
		const cancelling = dispatch(f, { type: "cron_cancel", jobId: job.id });
		await waiting.promise;
		const move = dispatch(f);
		const cancelled = await cancelling;
		const during = fs.readFileSync(file, "utf8");
		copy.release();
		expect(await move).toMatchObject({ success: true, data: { moved: true, original: { deleted: true } } });
		expect(cancelled).toMatchObject({
			success: false,
			error: "The session of this job is being moved; try again when the move ends",
		});
		expect(before).toContain('"completed"');
		expect(during).toBe(before);
	});

	it.each(["the original folder is kept", "the mesh records are refused"])(
		"#550 a job cancel that gets its lock after a move is refused when %s",
		async (left) => {
			const { f, file, before, job } = await finishedJob();
			const remove = fs.rmSync;
			vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
				if (path === f.paths.sourceArtifacts) throw new Error("artifact removal refused");
				return remove(path, options);
			});
			if (left === "the mesh records are refused")
				vi.spyOn(enrollment, "updateEnrollmentPath").mockRejectedValue(new Error("record refused"));
			const waiting = deferred();
			const moved = deferred();
			const lock = lockfile.lock;
			vi.spyOn(lockfile, "lock").mockImplementation(async (...args) => {
				if (args[0] !== file) return lock(...args);
				waiting.resolve();
				await moved.promise;
				return lock(...args);
			});
			const cancelling = dispatch(f, { type: "cron_cancel", jobId: job.id });
			await waiting.promise;
			const move = await dispatch(f);
			moved.resolve();
			expect(await cancelling).toMatchObject({
				success: false,
				error: "The session of this job was moved or deleted; list the jobs again",
			});
			expect(move).toMatchObject({
				success: true,
				data: {
					moved: true,
					mesh: { status: left === "the mesh records are refused" ? "failed" : "updated" },
					original: { deleted: false },
				},
			});
			expect(fs.readFileSync(file, "utf8")).toBe(before);
		},
	);

	it("#550 a second move waits for the first, so two sessions cannot take one name in the target", async () => {
		const f = await fixture();
		const id = randomUUID();
		const sessionPath = join(f.sourceDir, `${id}.jsonl`);
		fs.writeFileSync(sessionPath, fs.readFileSync(f.paths.sourceFile, "utf8").replace(f.id, id));
		const copy = holdCopy();
		const first = dispatch(f);
		await copy.started;
		const second = dispatch(f, { ...f.command, sessionPath });
		await dispatch(f, { type: "list" });
		copy.release();
		expect(await first).toMatchObject({ success: true });
		expect(await second).toMatchObject({
			success: false,
			error: "Target already has a top-level session named moving",
		});
		expect(fs.existsSync(sessionPath)).toBe(true);
	});

	it("#550 an update restart is refused during a move and prepared after it", async () => {
		const f = await fixture();
		const copy = holdCopy();
		const move = dispatch(f);
		await copy.started;
		const readiness = { type: "restart_readiness" as const, horizonMinutes: 5 };
		const checked = await dispatch(f, readiness);
		const during = await dispatch(f, { type: "prepare_update_restart" });
		const checkedRestart = await dispatch(f, {
			type: "prepare_update_restart",
			restartPolicy: { horizonMinutes: 5, confirmed: [] },
		});
		copy.release();
		expect(await move).toMatchObject({ success: true });
		expect(during).toMatchObject({
			success: false,
			error: "Cannot prepare update restart while a session move is running; try again when it ends",
		});
		expect(checkedRestart).toMatchObject({ success: false, errorInfo: { code: "restart_policy_refused" } });
		expect(checked).toMatchObject({ success: true, data: { unknown: ["session move in progress"] } });
		expect(await dispatch(f, readiness)).toMatchObject({ success: true, data: { unknown: [] } });
		expect(await dispatch(f, { type: "prepare_update_restart" })).toMatchObject({ success: true });
	});

	it("#550 idle eviction waits for a move without blocking other mutations", async () => {
		const f = await fixture();
		const copy = holdCopy();
		const move = dispatch(f);
		await copy.started;
		const order: string[] = [];
		const evicted = harness(f.supervisor!).withEvictionFence("drain", async () => {
			order.push("evicted");
		});
		const renamed = await dispatch(f, { type: "rename_saved_session", sessionPath: "/missing.jsonl", name: "x" });
		order.push("mutation answered");
		copy.release();
		await Promise.all([move, evicted]);
		expect(renamed).toMatchObject({ success: false });
		expect(order).toEqual(["mutation answered", "evicted"]);
	});

	it.each([{ shuttingDown: true }, { updateRestartPhase: "draining" }])(
		"#550 an eviction that waited for a move does nothing once the daemon is stopping (%j)",
		async (stopping) => {
			const f = await fixture();
			const supervisor = harness(f.supervisor!);
			const copy = holdCopy();
			const move = dispatch(f);
			await copy.started;
			const drain = vi.spyOn(supervisor.mutationDrain, "waitForDrain");
			const evict = vi.fn(async () => undefined);
			const evicted = supervisor.withEvictionFence("drain", evict);
			Object.assign(supervisor, stopping);
			copy.release();
			await Promise.all([move, evicted]);
			const drains = drain.mock.calls.length;
			Object.assign(supervisor, { shuttingDown: false, updateRestartPhase: undefined });
			expect(drains).toBe(0);
			expect(evict).not.toHaveBeenCalled();
			// The fence is free again.
			await supervisor.withEvictionFence("drain", evict);
			expect(evict).toHaveBeenCalledOnce();
		},
	);

	it("AC-13/#55 dispatch moves an enrolled ID and releases custody", async () => {
		const f = await fixture();
		const response = await dispatch(f);
		expect(response).toMatchObject({
			success: true,
			data: {
				moved: true,
				sessionId: f.id,
				targetFile: f.paths.targetFile,
				original: { deleted: true, method: "unlink" },
				mesh: { status: "updated" },
			},
		});
		expect(fs.existsSync(f.paths.sourceFile)).toBe(false);
		expect(fs.existsSync(f.paths.sourceBackup)).toBe(false);
		expect(fs.existsSync(f.paths.sourceArtifacts)).toBe(false);
		expect(fs.existsSync(f.paths.journalPath)).toBe(false);
		expect(fs.readFileSync(join(f.paths.targetArtifacts, "keep.txt"), "utf8")).toBe("artifact");
		expect(enrollment.readEnrollment(f.meshRoot, f.id).sessionFile).toBe(f.paths.targetFile);
		expect(enrollment.readDirectory(f.meshRoot, f.id)?.homeSocket).toBe(f.targetSocket);
		freeClaim(f);
		freeLeases(f.paths);
	});
	it.each(["native", "cotal", "unavailable"])(
		"moves an unenrolled session with %s mesh configuration",
		async (transport) => {
			const f = await fixture(false);
			fs.unlinkSync(enrollment.enrollmentPath(f.meshRoot, f.id));
			fs.unlinkSync(enrollment.directoryPath(f.meshRoot, f.id));
			fs.writeFileSync(
				join(f.root, "settings.json"),
				JSON.stringify({ agentMessageTransport: transport === "native" ? "native" : "cotal" }),
			);
			if (transport === "unavailable") fs.writeFileSync(join(f.meshRoot, "signer.json"), "{}");
			await start(f.root, f.sourceDir, f.socket);
			expect(await dispatch(f)).toMatchObject({
				success: true,
				data: { moved: true, mesh: { status: "not_enrolled" } },
			});
			expect(fs.existsSync(f.paths.targetFile)).toBe(true);
			freeLeases(f.paths);
		},
	);
	it.each([
		["open", "currently active"],
		["worker", "worker is recovering"],
		["lease", "open or being written elsewhere"],
		["child", "RLM child session"],
		["dotted", "moves require mesh-compatible IDs"],
		["children", "RLM children"],
		["artifact-child", "duplicate child session ID"],
		["artifact-active", "currently active"],
		["artifact-worker", "worker is recovering"],
		["active", "active or paused scheduled job"],
		["paused", "active or paused scheduled job"],
		["foreign", "claimed by another daemon"],
		["replacement", "replacement is pending"],
		["refused", "space and server are required"],
		["target-id", "already holds session"],
		["target-name", "named moving"],
	])("AC-14/#55 refuses %s without changing session or mesh records", async (state, reason) => {
		const f = await fixture(state !== "foreign" && state !== "refused");
		const before = fs.readFileSync(f.paths.sourceFile);
		let claim: ReturnType<typeof enrollment.claimEnrollment> | undefined;
		let jobId: string | undefined;
		if (state === "foreign" || state === "refused") {
			if (state === "foreign") claim = enrollment.claimEnrollment(f.meshRoot, f.id, f.paths.sourceFile);
			else fs.writeFileSync(join(f.meshRoot, "mesh.json"), "{}");
			f.supervisor = await start(f.root, f.sourceDir, f.socket);
		}
		const sup = harness(f.supervisor!);
		if (state === "lease")
			claim = acquireSessionLease(f.paths.sourceFile, f.root, { [SESSION_LEASES_ENABLED_ENV]: "1" }) ?? undefined;
		if (state === "open")
			sup.roster().write({
				agentId: f.id,
				summary: {
					id: f.id,
					activeSessionId: "open",
					sessionId: f.id,
					sessionFile: f.paths.sourceFile,
					cwd: f.root,
				},
			});
		if (state === "worker")
			sup.workers.set("owner", {
				descriptor: {
					workerId: "owner",
					lifecycle: "recovering",
					sessionFile: f.paths.sourceFile,
					createCommand: {},
				},
			});
		if (state === "dotted") fs.writeFileSync(f.paths.sourceFile, before.toString().replace(f.id, "session.1"));
		if (state === "child")
			fs.writeFileSync(f.paths.sourceFile, before.toString().replace('"version":', '"rlmDepth":1,"version":'));
		if (state === "artifact-child") fs.copyFileSync(f.paths.sourceFile, join(f.paths.sourceArtifacts, "child.data"));
		if (state === "artifact-active" || state === "artifact-worker") {
			const child = join(f.paths.sourceArtifacts, "child.jsonl");
			fs.writeFileSync(child, before.toString().replace(f.id, randomUUID()));
			if (state === "artifact-active")
				sup.roster().write({
					agentId: "child",
					summary: {
						id: "child",
						sessionId: "child",
						activeSessionId: "child-open",
						sessionFile: child,
						cwd: f.root,
					},
				});
			else
				sup.workers.set("child", {
					descriptor: { workerId: "child", lifecycle: "recovering", sessionFile: child, createCommand: {} },
				});
		}
		if (state === "children") {
			const child = join(f.paths.sourceArtifacts, "child.jsonl");
			fs.copyFileSync(f.paths.sourceFile, child);
			await new RlmSpawnLedger(f.root, f.sourceDir).appendSpawn({
				childId: "child",
				parent: f.paths.sourceFile,
				child,
				depth: 1,
				name: "child",
			});
		}
		if (state === "active" || state === "paused") {
			const store = AgentCronJobStore.forSessionArtifacts();
			store.registerSessionArtifact(f.id, f.paths.sourceArtifacts);
			const job = await store.create({
				sessionId: f.id,
				activeSessionId: f.id,
				sessionFile: f.paths.sourceFile,
				cwd: f.root,
				prompt: "never wake",
				source: "heartbeat",
				scheduleText: "in 1 day",
			});
			if (state === "paused") await store.manageHeartbeat(f.id, job.id, "pause");
			expect(store.list()[0]?.status).toBe(state);
			jobId = job.id;
		}
		if (state === "replacement") await sup.mesh.beginReplacement(f.id, {}, "test-replacement");
		if (state.startsWith("target-"))
			fs.writeFileSync(
				join(f.targetDir, "other.jsonl"),
				state === "target-id" ? before : before.toString().replace(f.id, randomUUID()),
			);
		const source = fs.readFileSync(f.paths.sourceFile);
		const record = fs.readFileSync(enrollment.enrollmentPath(f.meshRoot, f.id));
		const directory = fs.readFileSync(enrollment.directoryPath(f.meshRoot, f.id));
		const claims = vi.spyOn(enrollment, "claimEnrollment");
		try {
			const refused = await dispatch(f);
			expect(refused).toMatchObject({ success: false, error: expect.stringContaining(reason) });
			if (jobId)
				expect(refused).toMatchObject({ error: expect.stringContaining(`cancel these jobs first: ${jobId}`) });
			expect(fs.readFileSync(f.paths.sourceFile)).toEqual(source);
			expect(fs.readFileSync(enrollment.enrollmentPath(f.meshRoot, f.id))).toEqual(record);
			expect(fs.readFileSync(enrollment.directoryPath(f.meshRoot, f.id))).toEqual(directory);
			expect(fs.existsSync(f.paths.targetFile)).toBe(false);
			expect(fs.existsSync(f.paths.journalPath)).toBe(false);
			if (state === "replacement" || state === "dotted") expect(claims).not.toHaveBeenCalled();
		} finally {
			claim?.release();
			sup.workers.clear();
			freeLeases(f.paths);
		}
	});
	it.each([false, true])("AC-16/#55 restart=%s preserves mesh custody", async (restart) => {
		const f = await fixture(!restart);
		if (restart) {
			writeJournal(f, "committing");
			const held = acquireSessionMoveLeases(f.paths, f.root);
			try {
				f.supervisor = await start(f.root, f.sourceDir, f.socket);
				await harness(f.supervisor).mesh.start();
				expect(Endpoint.instances.filter((instance) => instance.options.card?.kind === "agent")).toHaveLength(0);
			} finally {
				held.release();
			}
		} else {
			const endpoint = Endpoint.instances.find((instance) => instance.options.card?.kind === "agent")!;
			endpoint.stop.mockRejectedValue(new Error("stop failed"));
			const failed = await dispatch(f);
			expect(failed).toMatchObject({ success: false, error: expect.stringContaining("recovery is pending") });
			expect(() => enrollment.claimEnrollment(f.meshRoot, f.id, f.paths.sourceFile)).toThrow();
		}
		expect(fs.existsSync(f.paths.sourceFile)).toBe(!restart);
		expect(fs.existsSync(f.paths.journalPath)).toBe(true);
		expect(fs.existsSync(f.paths.targetFile)).toBe(false);
		freeLeases(f.paths);
		const later = await dispatch(f, { ...f.command, targetSessionDir: f.sourceDir });
		const status = restart ? "rolled_back" : "pending";
		expect(later).toMatchObject({ success: false, data: { recovered: [{ status }] } });
		expect(fs.existsSync(f.paths.journalPath)).toBe(!restart);
		const resumed = Endpoint.instances.filter((instance) => instance.options.card?.kind === "agent");
		expect(resumed).toHaveLength(1);
		if (!restart) expect(() => enrollment.claimEnrollment(f.meshRoot, f.id, f.paths.sourceFile)).toThrow();
		expect(resumed.at(-1)!.start).toHaveBeenCalledOnce();
	});
	it.each(["enrollment", "directory", "journal", "enrollment-only"])(
		"AC-17 %s failure after publication keeps committed journal and originals",
		async (step) => {
			const f = await fixture();
			const failedStep = step === "enrollment-only" ? "enrollment" : step;
			if (step === "journal") {
				const write = atomic.writeFileAtomicSync;
				vi.spyOn(atomic, "writeFileAtomicSync").mockImplementation((path, data, options) => {
					if (path === f.paths.journalPath && typeof data === "string" && JSON.parse(data).phase === "committed")
						throw new Error("record refused");
					return write(path, data, options);
				});
			} else
				vi.spyOn(
					enrollment,
					failedStep === "enrollment" ? "updateEnrollmentPath" : "publishDirectory",
				).mockRejectedValueOnce(new Error("record refused"));
			expect(await dispatch(f)).toMatchObject({
				success: true,
				data: {
					moved: true,
					mesh: {
						status: "failed",
						step: failedStep === "journal" ? "enrollment" : failedStep,
						reason: expect.stringContaining("record refused"),
					},
				},
			});
			expect(JSON.parse(fs.readFileSync(f.paths.journalPath, "utf8")).phase).toBe(
				step === "journal" ? "committing" : "committed",
			);
			expect(fs.existsSync(f.paths.sourceBackup)).toBe(true);
			expect(fs.existsSync(f.paths.sourceArtifacts)).toBe(true);
			freeLeases(f.paths);
			freeClaim(f);
			if (step === "enrollment-only")
				await enrollment.publishDirectory(
					f.meshRoot,
					{ ...enrollment.readEnrollment(f.meshRoot, f.id), sessionFile: f.paths.targetFile },
					f.targetSocket,
				);
			const correctPath =
				step === "directory"
					? enrollment.enrollmentPath(f.meshRoot, f.id)
					: enrollment.directoryPath(f.meshRoot, f.id);
			const before = fs.readFileSync(correctPath);
			expect(await harness(f.supervisor!).recoverSessionMoves()).toMatchObject([
				{ status: "moved", backups: [{ path: f.paths.sourceBackup }, { path: f.paths.sourceArtifacts }] },
			]);
			expect(enrollment.readEnrollment(f.meshRoot, f.id).sessionFile).toBe(f.paths.targetFile);
			if (step === "directory" || step === "enrollment-only") expect(fs.readFileSync(correctPath)).toEqual(before);
			expect(enrollment.readDirectory(f.meshRoot, f.id)?.homeSocket).toBe(f.targetSocket);
			freeClaim(f);
		},
	);
	it("AC-17 journal cleanup failure is not reported as a mesh failure", async () => {
		const f = await fixture();
		const unlink = fs.unlinkSync;
		vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
			if (path === f.paths.journalPath) throw new Error("journal removal refused");
			return unlink(path);
		});
		expect(await dispatch(f)).toMatchObject({
			success: true,
			data: {
				moved: true,
				recoveryPending: true,
				mesh: { status: "updated" },
				original: { deleted: true },
				messages: expect.arrayContaining(["journal removal refused"]),
			},
		});
		freeLeases(f.paths);
		freeClaim(f);
	});
	it.each(["file", "artifacts"])("AC-17 failed %s removal keeps and reports the remaining original", async (step) => {
		const f = await fixture();
		if (step === "file") {
			const trash = join(f.root, "bin", "trash");
			fs.writeFileSync(trash, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
		} else {
			const remove = fs.rmSync;
			vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
				if (path === f.paths.sourceArtifacts) throw new Error("artifact removal refused");
				return remove(path, options);
			});
		}
		expect(await dispatch(f)).toMatchObject({
			success: true,
			data: {
				moved: true,
				mesh: { status: "updated" },
				original: {
					deleted: false,
					backups: expect.arrayContaining([expect.objectContaining({ path: f.paths.sourceArtifacts })]),
				},
			},
		});
		expect(fs.existsSync(f.paths.sourceBackup)).toBe(step === "file");
		expect(fs.existsSync(f.paths.sourceArtifacts)).toBe(true);
		expect(fs.existsSync(f.paths.journalPath)).toBe(false);
		freeLeases(f.paths);
		freeClaim(f);
	});
	it.each(["suspending", "copying", "committing", "committed", "skipped"] as const)(
		"AC-18 startup recovers %s before adopting its descriptor or hosting mesh",
		async (phase) => {
			const f = await fixture(false);
			writeJournal(f, phase === "skipped" ? "suspending" : phase);
			const held = phase === "skipped" ? acquireSessionMoveLeases(f.paths, f.root) : undefined;
			const adopt = vi
				.spyOn(
					DaemonSupervisor.prototype as unknown as { adoptOrRecoverWorker(): Promise<void> },
					"adoptOrRecoverWorker",
				)
				.mockResolvedValue();
			const descriptors = join(f.root, "workers-0");
			fs.mkdirSync(descriptors);
			fs.writeFileSync(
				join(descriptors, "stale.json"),
				JSON.stringify({
					version: 2,
					workerId: "stale",
					pid: process.pid,
					supervisorSocketPath: f.socket,
					socketPath: join(f.root, "worker.sock"),
					authenticationToken: "unused",
					rootActiveSessionId: "stale",
					sessionFile: f.paths.sourceFile,
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
					consecutiveFailures: 0,
					createCommand: { type: "create", sessionPath: f.paths.sourceFile },
				}),
			);
			const resume = vi.spyOn(MeshEndpoints.prototype, "resumeSession");
			try {
				const fStarted = await start(f.root, f.sourceDir, f.socket);
				expect(harness(fStarted).workers.size).toBe(phase === "skipped" ? 1 : 0);
				expect(resume).not.toHaveBeenCalled();
				expect(startupReports.get(fStarted)).toMatchObject([
					{ status: phase === "skipped" ? "skipped" : "rolled_back", sourceFile: f.paths.sourceFile },
				]);
				expect(fs.existsSync(join(descriptors, "stale.json"))).toBe(phase === "skipped");
				expect(fs.existsSync(f.paths.journalPath)).toBe(phase === "skipped");
				expect(fs.existsSync(f.paths.sourceFile)).toBe(true);
				await harness(fStarted).cleanupSupervisorResources();
				const second = await start(f.root, f.sourceDir, f.socket, descriptors);
				expect(harness(second).workers.size).toBe(phase === "skipped" ? 1 : 0);
				expect(adopt).toHaveBeenCalledTimes(phase === "skipped" ? 2 : 0);
			} finally {
				held?.release();
			}
		},
	);
	it("AC-27/AC-31 target open repairs records; source recovery never deletes either backup and repeats as a no-op", async () => {
		const f = await fixture();
		const failure = vi.spyOn(enrollment, "updateEnrollmentPath").mockRejectedValueOnce(new Error("record refused"));
		expect(await dispatch(f)).toMatchObject({ success: true, data: { moved: true } });
		failure.mockRestore();
		const target = await start(f.root, f.targetDir, f.targetSocket);
		SessionManager.open(f.paths.targetFile, f.targetDir);
		await harness(target).mesh.openSession(f.id, f.paths.targetFile);
		expect(enrollment.readEnrollment(f.meshRoot, f.id).sessionFile).toBe(f.paths.targetFile);
		expect(enrollment.readDirectory(f.meshRoot, f.id)?.homeSocket).toBe(f.targetSocket);
		await harness(f.supervisor!).cleanupSupervisorResources();
		const remove = vi.spyOn(fs, "rmSync");
		const restarted = await start(f.root, f.sourceDir, f.socket);
		expect(remove).not.toHaveBeenCalledWith(f.paths.sourceArtifacts, expect.anything());
		const reports = startupReports.get(restarted);
		expect(reports).toMatchObject([
			{ status: "moved", backups: [{ path: f.paths.sourceBackup }, { path: f.paths.sourceArtifacts }] },
		]);
		expect(fs.existsSync(f.paths.sourceBackup)).toBe(true);
		expect(fs.existsSync(f.paths.sourceArtifacts)).toBe(true);
		expect(fs.existsSync(f.paths.journalPath)).toBe(false);
		expect(() => enrollment.claimEnrollment(f.meshRoot, f.id, f.paths.targetFile)).toThrow();
		expect(await harness(restarted).recoverSessionMoves()).toEqual([]);
	});

	it.each(["manual", "repository"])(
		"AC-19/#887 old protocol-7 client lists and draft unload is refused on new %s daemon",
		async (kind) => {
			const f = await fixture(false);
			const root = join(f.root, "checkout");
			fs.mkdirSync(root);
			vi.stubEnv("TMPDIR", f.root);
			vi.spyOn(process, "cwd").mockReturnValue(root);
			const socket = kind === "repository" ? repositorySocketPath(root) : f.socket;
			await start(f.root, f.sourceDir, socket);
			const client = new DaemonClient(socket);
			clients.push(client);
			await client.connect();
			const hello = await client.waitForHello();
			expect(hello.schemaRevision).toBe(DAEMON_SCHEMA_REVISION);
			expect(hello.root).toBe(kind === "repository" ? root : undefined);
			expect(hello.serverCapabilities).toContain("session_move");
			expect(hello.serverCapabilities).toContain("restart_session");
			expect(hello.serverCapabilities).not.toContain("unload_session");
			const request = (wire: { id: string }) =>
				new Promise<DaemonResponse>((done) => {
					const off = client.onMessage((message) => {
						if (message.type === "response" && message.id === wire.id) {
							off();
							done(message);
						}
					});
					const socket = Reflect.get(client, "socket") as Socket;
					socket.write(serializeJsonLine(wire));
				});
			const wire = createDaemonCommandEnvelope({ type: "list" }, "old-client", "old-client", 7);
			await expect(request(wire)).resolves.toMatchObject({ success: true, data: { sessions: [] } });
			const obsolete = {
				...wire,
				id: "draft-unload",
				command: { type: "unload_session", activeSessionId: "draft" },
			};
			await expect(request(obsolete)).resolves.toMatchObject({
				command: "unload_session",
				success: false,
				error: expect.stringContaining("Unknown daemon command"),
			});
		},
	);
});
