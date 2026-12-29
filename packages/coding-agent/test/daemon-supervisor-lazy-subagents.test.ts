import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AgentFamilyCatalogEntry,
	assertAgentFamilyReach,
	sessionNameReservationKey,
} from "../src/core/agent-messages.js";
import { acquireSessionLease, canonicalSessionPath, SESSION_LEASES_ENABLED_ENV } from "../src/core/session-lease.js";
import { getSessionArtifactPathForFile, readSessionInfo, SessionManager } from "../src/core/session-manager.js";
import { sessionArchivePath } from "../src/core/session-storage-paths.js";
import { type WorkerRosterEntry, workerRosterEntryFromSummary } from "../src/modes/daemon/agent-roster.js";
import { DaemonCatalogClient } from "../src/modes/daemon/daemon-catalog-process.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import { AgentDaemon } from "../src/modes/daemon/daemon-mode.js";
import { success } from "../src/modes/daemon/daemon-protocol.js";
import type { SessionSummary } from "../src/modes/daemon/daemon-session-list.js";
import { DaemonSupervisor } from "../src/modes/daemon/daemon-supervisor.js";
import { DAEMON_WORKER_SUPERVISOR_SOCKET_ENV } from "../src/modes/daemon/daemon-worker-protocol.js";
import { RlmSpawnLedger } from "../src/modes/daemon/rlm-ledger.js";
import { seedSupervisorRoster } from "./fixtures/roster-seed.js";

interface SupervisorInternals {
	workers: Map<string, WorkerFixture>;
	start(): Promise<void>;
	cleanupSupervisorResources(): Promise<void>;
	refreshWorkerSummaries(worker: WorkerFixture): Promise<void>;
	findSummaryInWorker(worker: WorkerFixture, selector: string): SessionSummary | undefined;
	createOrReuseWorker(
		clientId: string,
		command: {
			type: "create";
			name?: string;
			sessionPath?: string;
			continueRecent?: boolean;
			noSession?: boolean;
			lifecycle?: "client_owned";
		},
	): Promise<WorkerFixture>;
	assertSupervisorSavedSessionNameAvailable(sessionPath: string, name: string): Promise<void>;
	assertSavedSiblingNameAvailable(
		siblings: Array<Record<string, unknown>>,
		target: Record<string, unknown>,
		name: string,
	): void;
	familyCatalogEntry(summary: SessionSummary): AgentFamilyCatalogEntry;
	handleCommand(client: object, command: Record<string, unknown>): Promise<unknown>;
	seedRosterLedger(): Promise<void>;
	writeRosterEntry(entry: WorkerRosterEntry, worker: WorkerFixture): unknown;
}

interface WorkerFixture {
	descriptor: {
		workerId: string;
		lifecycle: "ready" | "starting" | "recovering";
		rootActiveSessionId: string;
		rootSessionId: string;
		pid: number;
		authenticationToken: string;
		ownerClientId?: string;
		createCommand: { config: { cwd: string }; sessionPath?: string };
	};
	client: {
		request: ReturnType<typeof vi.fn>;
		requestWorker: ReturnType<typeof vi.fn>;
	};
	summaries: Map<string, SessionSummary>;
}

const tempDirs: string[] = [];

afterEach(() => {
	for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function summary(overrides: Partial<SessionSummary> & Pick<SessionSummary, "id" | "sessionId">): SessionSummary {
	return {
		lifecycle: "live",
		activity: "idle",
		isSessionActive: false,
		cwd: "/tmp/project",
		isStreaming: false,
		isCompacting: false,
		attachedClients: 0,
		messageCount: 1,
		sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		...overrides,
	};
}

function worker(workerId: string, summaries: SessionSummary[] = []): WorkerFixture {
	return {
		descriptor: {
			workerId,
			lifecycle: "ready",
			rootActiveSessionId: `${workerId}-root-active`,
			rootSessionId: `${workerId}-root-session`,
			pid: 1,
			authenticationToken: `${workerId}-token`,
			createCommand: { config: { cwd: "/tmp/project" } },
		},
		client: {
			request: vi.fn(),
			requestWorker: vi.fn(),
		},
		summaries: new Map(summaries.map((entry) => [entry.activeSessionId ?? entry.id, entry])),
	};
}

function workerSourceFixture(seedSource = true) {
	const directory = mkdtempSync(join(tmpdir(), "prime-worker-source-"));
	tempDirs.push(directory);
	const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
		defaultSessionConfig: { agentDir: directory, cwd: directory },
		descriptorDir: join(directory, "workers"),
	}) as unknown as SupervisorInternals;
	const sourceSummary = summary({
		id: "owned-active-aabbccdd",
		sessionId: "owned-saved",
		sessionName: "owned-name",
		rlmDepth: 0,
		sessionFile: join(directory, "source.jsonl"),
	});
	const source = worker("owned", [sourceSummary]);
	source.descriptor.ownerClientId = "owner";
	source.client.request.mockResolvedValue(success(undefined, "list", { sessions: [sourceSummary] }));
	const target = worker("resident", [summary({ id: "resident-active", sessionId: "resident-saved", rlmDepth: 0 })]);
	target.client.request.mockImplementation(async ({ type }: { type: string }) =>
		type === "list" ? success(undefined, "list", { sessions: [] }) : success(undefined, "send_message"),
	);
	target.client.requestWorker.mockResolvedValue({
		type: "response",
		command: "worker_deliver_message",
		success: true,
	});
	supervisor.workers.set("owned", source);
	supervisor.workers.set("resident", target);
	seedSupervisorRoster(supervisor, ...(seedSource ? [source, target] : [target]));
	const send = {
		type: "send_message",
		fromActiveSessionId: sourceSummary.id,
		targetActiveSessionId: "resident-active",
		message: "hello",
		agentOrigin: true,
	};
	const replaceFile = {
		type: "mesh_replace",
		fromActiveSessionId: sourceSummary.id,
		sessionId: sourceSummary.sessionId,
		sessionFile: sourceSummary.sessionFile,
		token: "barrier-token",
	};
	const meshSend = {
		type: "mesh_send",
		fromActiveSessionId: sourceSummary.id,
		targetSessionId: "resident-saved",
		message: "hello",
	};
	const mesh = {
		resolveAddress: vi.fn(async (address: string) => address),
		send: vi.fn(async () => ({ cotalId: "stored" })),
		beginReplacement: vi.fn(async () => "barrier-token"),
		finishReplacement: vi.fn(async () => "finished"),
		releaseDeferral: vi.fn(),
		hasQueuedFollowUps: vi.fn(() => false),
		retryClaimedEnrollment: vi.fn(async () => {}),
	};
	return { directory, supervisor, source, sourceSummary, target, send, replaceFile, meshSend, mesh };
}

function authClient(id = "worker-link") {
	return { id, attachedActiveSessionIds: new Set<string>() };
}

describe("daemon supervisor passive subagent topology", () => {
	it("child tombstone retains transcript and archives while deleting only runtime artifacts", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-child-archive-retention-"));
		tempDirs.push(directory);
		const sessions = join(directory, "sessions");
		const parent = SessionManager.create(directory, sessions);
		parent.flushNow();
		const child = SessionManager.create(directory, join(sessions, "sub-12345678"));
		child.newSession({ parentSession: parent.getSessionFile(), rlmDepth: 1 });
		child.flushNow();
		const file = child.getSessionFile()!;
		const bytes = readFileSync(file);
		const archive = sessionArchivePath(file, child.getSessionId(), 0);
		mkdirSync(dirname(archive), { recursive: true });
		writeFileSync(archive, bytes);
		const artifact = getSessionArtifactPathForFile(file);
		mkdirSync(artifact, { recursive: true });
		writeFileSync(join(artifact, "kernel"), "cache");
		const ledger = new RlmSpawnLedger(directory, sessions);
		await ledger.appendSpawn({
			childId: "child",
			parent: parent.getSessionFile()!,
			child: file,
			depth: 1,
			name: "child",
		});
		const daemon = new AgentDaemon(join(directory, "unused.sock"), {
			createRuntime: vi.fn(async () => {
				throw new Error("unexpected runtime");
			}),
			defaultSessionConfig: { cwd: directory, agentDir: directory, sessionDir: sessions },
		});
		Reflect.set(daemon, "rlmSpawnLedger", () => ledger);
		await Reflect.get(daemon, "recordRlmSubagentDeletion").call(
			daemon,
			{ runtime: { session: { sessionFile: parent.getSessionFile(), sessionId: parent.getSessionId() } } },
			"child",
		);
		expect((await ledger.edges(true))[0]?.deleted).toBeDefined();
		expect(readFileSync(file)).toEqual(bytes);
		expect(readFileSync(archive)).toEqual(bytes);
		expect(existsSync(artifact)).toBe(false);
	});

	it("finds a child summary by its displayed session ID suffix", () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-child-suffix-"));
		tempDirs.push(directory);
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const child = summary({
			id: "bbbb6666777788889999cccc",
			activeSessionId: "bbbb6666777788889999cccc",
			sessionId: "aaaa6666777788889999dddd",
		});
		const resident = worker("first", [child]);
		seedSupervisorRoster(supervisor, resident);

		expect(supervisor.findSummaryInWorker(resident, "88889999cccc")).toEqual({ ...child, rosterStatus: "idle" });
	});

	it("rejects an explicit root name that collides with a saved root", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-root-name-"));
		tempDirs.push(directory);
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const launchWorker = vi.fn();
		Object.assign(supervisor, {
			catalog: {
				list: vi.fn(async () => [
					{
						id: "saved-root",
						name: "duplicate-root",
						path: join(directory, "saved.jsonl"),
						cwd: directory,
						created: new Date(0),
						modified: new Date(0),
						messageCount: 0,
						firstMessage: "",
						allMessagesText: "",
					},
				]),
			},
			launchWorker,
		});
		await supervisor.seedRosterLedger();

		await expect(
			supervisor.createOrReuseWorker("client", { type: "create", name: "duplicate-root" }),
		).rejects.toThrow("an agent of that name already exists at depth 0 under this parent");
		expect(launchWorker).not.toHaveBeenCalled();
	});

	it("rejects a forked root name that collides with another saved root", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-forked-root-name-"));
		tempDirs.push(directory);
		const sourceManager = SessionManager.create(directory, join(directory, "sessions"));
		sourceManager.newSession({ rlmDepth: 0 });
		sourceManager.flushNow();
		const sourcePath = sourceManager.getSessionFile();
		if (!sourcePath) throw new Error("Missing source session path");
		const forkedManager = SessionManager.forkFrom(sourcePath, directory, join(directory, "sessions"));
		const forkedPath = forkedManager.getSessionFile();
		if (!forkedPath) throw new Error("Missing forked session path");
		const forkedInfo = await readSessionInfo(forkedPath);
		if (!forkedInfo) throw new Error("Missing forked session info");
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		Object.assign(supervisor, {
			catalog: {
				siblings: vi.fn(async () => [forkedInfo]),
				list: vi.fn(async () => [
					{
						id: "other-root",
						name: "duplicate-root",
						path: join(directory, "other.jsonl"),
						cwd: directory,
						created: new Date(0),
						modified: new Date(0),
						messageCount: 0,
						firstMessage: "",
						allMessagesText: "",
						rlmDepth: 0,
					},
				]),
			},
		});
		await supervisor.seedRosterLedger();

		await expect(supervisor.assertSupervisorSavedSessionNameAvailable(forkedPath, "duplicate-root")).rejects.toThrow(
			"an agent of that name already exists at depth 0 under this parent",
		);
	});

	it("normalizes explicit root names before supervisor validation and launch", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-normalized-root-name-"));
		tempDirs.push(directory);
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const launchWorker = vi.fn();
		Object.assign(supervisor, {
			catalog: {
				list: vi.fn(async () => [
					{
						id: "saved-root",
						name: "duplicate-root",
						path: join(directory, "saved.jsonl"),
						cwd: directory,
						created: new Date(0),
						modified: new Date(0),
						messageCount: 0,
						firstMessage: "",
						allMessagesText: "",
					},
				]),
			},
			launchWorker,
		});
		await supervisor.seedRosterLedger();

		await expect(
			supervisor.createOrReuseWorker("client", { type: "create", name: "  duplicate-root  " }),
		).rejects.toThrow('Agent name "duplicate-root" is unavailable');
		await expect(supervisor.createOrReuseWorker("client", { type: "create", name: "   " })).rejects.toThrow(
			"Session name cannot be empty",
		);
		expect(launchWorker).not.toHaveBeenCalled();
	});

	it("checks inactive root renames against every saved root", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-saved-root-rename-"));
		tempDirs.push(directory);
		const targetPath = join(directory, "target.jsonl");
		const duplicatePath = join(directory, "duplicate.jsonl");
		const target = {
			id: "target",
			path: targetPath,
			cwd: directory,
			created: new Date(0),
			modified: new Date(0),
			messageCount: 0,
			firstMessage: "",
			allMessagesText: "",
		};
		const duplicate = { ...target, id: "duplicate", path: duplicatePath, name: "taken" };
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		Object.assign(supervisor, {
			rlmLedgerSiblings: vi.fn(async () => [target]),
			catalog: {
				list: vi.fn(async () => [target, duplicate]),
			},
		});
		await supervisor.seedRosterLedger();

		await expect(supervisor.assertSupervisorSavedSessionNameAvailable(targetPath, "taken")).rejects.toThrow(
			"an agent of that name already exists at depth 0 under this parent",
		);
	});

	it("retains a legacy child's parent edge when its depth is unknown", () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-legacy-family-"));
		tempDirs.push(directory);
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const parentPath = join(directory, "parent.jsonl");
		const child = supervisor.familyCatalogEntry(
			summary({
				id: "legacy-child-active",
				sessionId: "legacy-child",
				parentSessionPath: parentPath,
			}),
		);
		const parent = supervisor.familyCatalogEntry(
			summary({ id: "parent-active", sessionId: "parent", sessionFile: parentPath, rlmDepth: 0 }),
		);
		const unrelated = supervisor.familyCatalogEntry(
			summary({ id: "unrelated-active", sessionId: "unrelated", rlmDepth: 0 }),
		);
		const forkedRoot = supervisor.familyCatalogEntry(
			summary({
				id: "forked-root-active",
				sessionId: "forked-root",
				parentSessionPath: parentPath,
				rlmDepth: 0,
			}),
		);

		expect(child).toMatchObject({ depth: 1, parentSessionPath: parent.sessionPath });
		expect(forkedRoot).not.toHaveProperty("parentSessionPath");
		expect(() => assertAgentFamilyReach(child, parent)).not.toThrow();
		expect(() => assertAgentFamilyReach(child, unrelated)).toThrow(
			"Agent reach is limited to parent, siblings, and children",
		);
	});

	it("compares legacy and modern saved siblings at one neutral depth", () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-legacy-sibling-name-"));
		tempDirs.push(directory);
		const parentSessionPath = join(directory, "parent.jsonl");
		const base = {
			cwd: directory,
			created: new Date(0),
			modified: new Date(0),
			messageCount: 0,
			firstMessage: "",
			allMessagesText: "",
		};
		const target = { ...base, id: "target", path: join(directory, "target.jsonl"), parentSessionPath, rlmDepth: 1 };
		const legacy = { ...base, id: "legacy", path: join(directory, "legacy.jsonl"), parentSessionPath, name: "taken" };
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;

		expect(() => supervisor.assertSavedSiblingNameAvailable([target, legacy], target, "taken")).toThrow(
			"an agent of that name already exists at depth 1 under this parent",
		);
	});

	it("publishes an opening reservation before named create validation awaits", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-named-create-race-"));
		tempDirs.push(directory);
		const sessionPath = join(directory, "session.jsonl");
		let releaseSiblings!: () => void;
		const siblingGate = new Promise<void>((resolve) => {
			releaseSiblings = resolve;
		});
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const resident = worker("opened");
		const launchWorker = vi.fn(async () => resident);
		Object.assign(supervisor, {
			catalog: {
				resolve: vi.fn(async () => sessionPath),
				siblings: vi.fn(async () => {
					await siblingGate;
					return [];
				}),
				list: vi.fn(async () => []),
			},
			launchWorker,
		});

		const first = supervisor.createOrReuseWorker("client", { type: "create", name: "named", sessionPath });
		const starting = worker("starting");
		starting.descriptor.lifecycle = "starting";
		starting.descriptor.createCommand = { config: { cwd: "/tmp/project" }, sessionPath };
		supervisor.workers.set(starting.descriptor.workerId, starting);
		const second = supervisor.createOrReuseWorker("client", { type: "create", sessionPath });
		releaseSiblings();
		expect(await Promise.all([first, second])).toEqual([resident, resident]);
		expect(launchWorker).toHaveBeenCalledOnce();
	});

	it("enforces session ownership when joining an in-flight open", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-pending-owner-"));
		tempDirs.push(directory);
		const sessionPath = join(directory, "session.jsonl");
		let releaseLaunch!: () => void;
		const launchGate = new Promise<void>((resolve) => {
			releaseLaunch = resolve;
		});
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const resident = worker("opened");
		resident.descriptor.ownerClientId = "owner";
		const launchWorker = vi.fn(async () => {
			await launchGate;
			return resident;
		});
		Object.assign(supervisor, { launchWorker });

		const create = { type: "create" as const, sessionPath, lifecycle: "client_owned" as const };
		const first = supervisor.createOrReuseWorker("owner", create);
		const sameOwner = supervisor.createOrReuseWorker("owner", create);
		const otherClient = supervisor.createOrReuseWorker("intruder", create);
		const expectations = Promise.all([
			expect(first).resolves.toBe(resident),
			expect(sameOwner).resolves.toBe(resident),
			expect(otherClient).rejects.toMatchObject({ code: "session_already_active" }),
		]);
		releaseLaunch();
		await expectations;
		expect(launchWorker).toHaveBeenCalledOnce();
	});

	it("rejoins an open registered while reclaiming a stale worker registration", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-reclaim-rejoin-"));
		tempDirs.push(directory);
		const sessionPath = join(directory, "session.jsonl");
		let releaseReclaim!: () => void;
		const reclaimGate = new Promise<void>((resolve) => {
			releaseReclaim = resolve;
		});
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const stale = worker("stale");
		stale.descriptor.createCommand = { config: { cwd: directory }, sessionPath };
		supervisor.workers.set(stale.descriptor.workerId, stale);
		const resident = worker("opened");
		resident.descriptor.ownerClientId = "owner";
		const launchWorker = vi.fn(async () => resident);
		const reclaimStaleWorkerRegistration = vi.fn(async () => {
			await reclaimGate;
			supervisor.workers.delete(stale.descriptor.workerId);
			return true;
		});
		Object.assign(supervisor, { launchWorker, reclaimStaleWorkerRegistration });

		const create = { type: "create" as const, sessionPath, lifecycle: "client_owned" as const };
		const first = supervisor.createOrReuseWorker("owner", create);
		const second = supervisor.createOrReuseWorker("owner", create);
		const intruder = supervisor.createOrReuseWorker("intruder", create);
		const expectations = Promise.all([
			expect(first).resolves.toBe(resident),
			expect(second).resolves.toBe(resident),
			expect(intruder).rejects.toMatchObject({ code: "session_already_active" }),
		]);
		releaseReclaim();
		await expectations;
		expect(launchWorker).toHaveBeenCalledOnce();
	});

	it("propagates an in-flight open failure to joiners", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-pending-failure-"));
		tempDirs.push(directory);
		const sessionPath = join(directory, "session.jsonl");
		let releaseLaunch!: () => void;
		const launchGate = new Promise<void>((resolve) => {
			releaseLaunch = resolve;
		});
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const launchWorker = vi.fn(async () => {
			await launchGate;
			throw new Error("launch exploded");
		});
		Object.assign(supervisor, { launchWorker });

		const create = { type: "create" as const, sessionPath, lifecycle: "client_owned" as const };
		const first = supervisor.createOrReuseWorker("owner", create);
		const joiner = supervisor.createOrReuseWorker("intruder", create);
		const expectations = Promise.all([
			expect(first).rejects.toThrow("launch exploded"),
			expect(joiner).rejects.toThrow("launch exploded"),
		]);
		releaseLaunch();
		await expectations;
	});

	it("uses injective structural session name reservation keys", () => {
		expect(sessionNameReservationKey({ name: "b:c", depth: 1, parentSessionPath: "/a" })).not.toBe(
			sessionNameReservationKey({ name: "c", depth: 1, parentSessionPath: "/a:b" }),
		);
		expect(sessionNameReservationKey({ name: "worker", depth: 1, parentSessionPath: "/a" })).toBe(
			sessionNameReservationKey({ name: "worker", depth: 1, parentSessionPath: "/a" }),
		);
	});

	it("holds a root rename reservation until the worker commits", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-root-rename-race-"));
		tempDirs.push(directory);
		const firstSummary = summary({
			id: "first-active",
			activeSessionId: "first-active",
			sessionId: "first-session",
			rlmDepth: 0,
		});
		const secondSummary = summary({
			id: "second-active",
			activeSessionId: "second-active",
			sessionId: "second-session",
			rlmDepth: 0,
		});
		let releaseRename: () => void = () => {};
		const renameGate = new Promise<void>((resolve) => {
			releaseRename = resolve;
		});
		const firstWorker = worker("first", [firstSummary]);
		firstWorker.client.request.mockImplementation(async (command: { type: string }) => {
			if (command.type === "list") return success(undefined, "list", { sessions: [firstSummary] });
			await renameGate;
			return success(undefined, "rename", firstSummary);
		});
		const secondWorker = worker("second", [secondSummary]);
		secondWorker.client.request.mockResolvedValue(success(undefined, "rename", secondSummary));
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		supervisor.workers.set("first", firstWorker);
		supervisor.workers.set("second", secondWorker);
		seedSupervisorRoster(supervisor, firstWorker, secondWorker);
		Object.assign(supervisor, { catalog: { list: vi.fn(async () => []) } });
		const client = { id: "client", attachedActiveSessionIds: new Set<string>() };

		const first = supervisor.handleCommand(client, {
			type: "rename",
			activeSessionId: "first-active",
			name: "shared-root",
		});
		await vi.waitFor(() =>
			expect(firstWorker.client.request).toHaveBeenCalledWith(
				expect.objectContaining({ type: "rename" }),
				expect.any(Number),
				undefined,
			),
		);
		await expect(
			supervisor.handleCommand(client, {
				type: "rename",
				activeSessionId: "second-active",
				name: "shared-root",
			}),
		).rejects.toThrow("an agent of that name already exists at depth 0 under this parent");
		expect(secondWorker.client.request).not.toHaveBeenCalled();
		releaseRename();
		await expect(first).resolves.toMatchObject({ success: true });
	});

	it("#176 delivers native mail from a client-owned worker over its private supervisor link", async () => {
		const { directory, supervisor, source, sourceSummary, target } = workerSourceFixture(false);
		const socketPath = join(directory, "daemon.sock");
		supervisor.workers.clear();
		const receipt = { id: "mail-1", deliveryStatus: "queued" };
		target.client.requestWorker.mockResolvedValue({
			type: "response",
			command: "worker_deliver_message",
			success: true,
			data: receipt,
		});
		const daemon = new AgentDaemon(join(directory, "worker.sock"), {
			createRuntime: vi.fn(),
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			worker: { authenticationToken: source.descriptor.authenticationToken },
		});
		const previousSocket = process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV];
		try {
			process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV] = socketPath;
			await supervisor.start();
			supervisor.workers.set("owned", source);
			supervisor.workers.set("resident", target);
			seedSupervisorRoster(supervisor, source, target);
			await expect(
				Reflect.get(daemon, "sendRemoteAgentSessionMessage").call(
					daemon,
					{ activeSessionId: sourceSummary.id },
					"resident-active",
					"hello sibling",
				),
			).resolves.toEqual(receipt);
			expect(target.client.requestWorker).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					type: "worker_deliver_message",
					targetActiveSessionId: "resident-active",
					message: "hello sibling",
					sender: expect.objectContaining({ activeSessionId: sourceSummary.id, sessionId: "owned-saved" }),
				}),
				expect.any(Number),
			);
		} finally {
			if (previousSocket === undefined) delete process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV];
			else process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV] = previousSocket;
			Reflect.get(daemon, "supervisorLinkInstance")?.close();
			supervisor.workers.clear();
			await supervisor.cleanupSupervisorResources();
		}
	});

	it.each([
		["forged", { workerToken: "forged" }],
		["prefix", { workerToken: "owned" }],
		["different case", { workerToken: "OWNED-TOKEN" }],
		["trailing space", { workerToken: "owned-token " }],
		["another worker’s", { workerToken: "resident-token" }],
		["empty", { workerToken: "" }],
		["null", { workerToken: null }],
		["non-string", { workerToken: 42 }],
		["without native agent origin", { workerToken: "owned-token", agentOrigin: false }],
		["without source", { workerToken: "owned-token", fromActiveSessionId: undefined }],
		["for a saved ID", { workerToken: "owned-token", fromActiveSessionId: "owned-saved" }],
		["for a name", { workerToken: "owned-token", fromActiveSessionId: "owned-name" }],
		["for a suffix", { workerToken: "owned-token", fromActiveSessionId: "aabbccdd" }],
		["for a queued child", { workerToken: "owned-token", fromActiveSessionId: "queued-child" }],
	] as const)("#176 rejects %s worker proof without delivery", async (kind, override) => {
		const { supervisor, source, sourceSummary, target, send } = workerSourceFixture();
		if (kind === "for a queued child") {
			const queued = summary({
				id: "queued-child",
				sessionId: "queued-child",
				runtimeKind: "subagent",
				rlmChildId: "queued-child",
				parentActiveSessionId: sourceSummary.id,
				parentSessionId: sourceSummary.sessionId,
				rlmDepth: 1,
			});
			supervisor.writeRosterEntry({ ...workerRosterEntryFromSummary(queued), queuedChild: true }, source);
		}
		await expect(supervisor.handleCommand(authClient("owner"), { ...send, ...override })).rejects.toThrow(
			"Worker authentication failed",
		);
		expect(target.client.requestWorker).not.toHaveBeenCalled();
		expect(target.client.request).not.toHaveBeenCalledWith(
			expect.objectContaining({ type: "send_message" }),
			expect.any(Number),
		);
	});

	it("#176 refuses proof from a stopping worker", async () => {
		const { supervisor, source, target, send } = workerSourceFixture();
		Object.assign(source, { intentionalStop: true });
		await expect(
			supervisor.handleCommand(authClient("owner"), { ...send, workerToken: "owned-token" }),
		).rejects.toThrow("Worker authentication failed");
		expect(target.client.requestWorker).not.toHaveBeenCalled();
	});

	it.each([
		["starting", "send_message"],
		["recovering", "send_message"],
		["disconnected", "send_message"],
		["recovering", "mesh_send"],
		["disconnected", "mesh_send"],
		["recovering", "mesh_replace"],
		["disconnected", "mesh_replace"],
	] as const)("#176 preserves resident %s source for %s with worker proof", async (state, type) => {
		const { supervisor, source, target, send, meshSend, replaceFile, mesh } = workerSourceFixture();
		delete source.descriptor.ownerClientId;
		if (state === "disconnected") Object.assign(source, { client: undefined });
		else source.descriptor.lifecycle = state;
		Object.assign(source, { meshDeliveryCapable: true, meshReplacementCapable: true });
		if (type !== "send_message") Object.assign(supervisor, { mesh });
		const command =
			type === "send_message"
				? send
				: type === "mesh_send"
					? meshSend
					: { ...replaceFile, phase: "begin", overwrite: true };
		const legacy = await supervisor.handleCommand(authClient(), command);
		expect(legacy).toMatchObject({ success: true });
		await expect(
			supervisor.handleCommand(authClient(), { ...command, workerToken: source.descriptor.authenticationToken }),
		).resolves.toEqual(legacy);
		if (type === "send_message") expect(target.client.requestWorker).toHaveBeenCalledTimes(2);
		if (type === "mesh_send") expect(mesh.send).toHaveBeenCalledTimes(2);
		if (type === "mesh_replace") expect(mesh.beginReplacement).toHaveBeenCalledTimes(2);
	});

	it("#176 requires a published source when the worker control connection is disconnected", async () => {
		const { supervisor, source, target, send } = workerSourceFixture(false);
		Object.assign(source, { client: undefined });
		await expect(supervisor.handleCommand(authClient(), { ...send, workerToken: "owned-token" })).rejects.toThrow(
			"Worker authentication failed",
		);
		expect(target.client.requestWorker).not.toHaveBeenCalled();
	});

	it.each([
		"published",
		"worker recovering",
		"connection changed",
		"ownership changed",
		"worker removed",
		"worker replaced",
		"worker stopping",
		"still absent",
	] as const)("#176 checks exact worker ownership after one roster refresh: %s", async (outcome) => {
		const { supervisor, source, sourceSummary, target, send } = workerSourceFixture(false);
		const oldClient = source.client;
		oldClient.request.mockImplementationOnce(async () => {
			if (outcome === "connection changed") {
				source.client = worker("new").client;
				seedSupervisorRoster(supervisor, source);
			}
			if (outcome === "ownership changed") seedSupervisorRoster(supervisor, worker("resident", [sourceSummary]));
			if (outcome === "worker removed" || outcome === "worker replaced") {
				seedSupervisorRoster(supervisor, source);
				if (outcome === "worker removed") supervisor.workers.delete("owned");
				else supervisor.workers.set("owned", worker("owned"));
			}
			if (outcome === "worker recovering") source.descriptor.lifecycle = "recovering";
			if (outcome === "worker stopping") Object.assign(source, { intentionalStop: true });
			return success(undefined, "list", { sessions: outcome === "still absent" ? [] : [sourceSummary] });
		});
		const result = supervisor.handleCommand(authClient(), { ...send, workerToken: "owned-token" });
		if (outcome === "published" || outcome === "worker recovering") {
			await expect(result).resolves.toMatchObject({ success: true });
			expect(target.client.requestWorker).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ sender: expect.objectContaining({ activeSessionId: sourceSummary.id }) }),
				expect.any(Number),
			);
		} else {
			await expect(result).rejects.toThrow("Worker authentication failed");
			expect(target.client.requestWorker).not.toHaveBeenCalled();
		}
		expect(oldClient.request).toHaveBeenCalledExactlyOnceWith({ type: "list" }, expect.any(Number));
		expect(target.client.request).not.toHaveBeenCalled();
	});

	it.each(["send_message", "mesh_send", "mesh_replace"] as const)(
		"#176 preserves old owner visibility for %s without proof",
		async (type) => {
			const { supervisor, source, send, meshSend, replaceFile, mesh } = workerSourceFixture();
			Object.assign(source, { meshDeliveryCapable: true, meshReplacementCapable: true });
			if (type !== "send_message") Object.assign(supervisor, { mesh });
			const command =
				type === "send_message"
					? send
					: type === "mesh_send"
						? meshSend
						: { ...replaceFile, phase: "begin", overwrite: true };
			const selector = type === "mesh_replace" ? command.fromActiveSessionId : "owned-name";
			const legacy = { ...command, fromActiveSessionId: selector };
			await expect(supervisor.handleCommand(authClient(), legacy)).rejects.toThrow(
				`Unknown active session: ${selector}`,
			);
			await expect(supervisor.handleCommand(authClient("owner"), legacy)).resolves.toMatchObject({ success: true });
		},
	);

	it("#176 preserves no-source native forwarding and the native family refusal", async () => {
		const { supervisor, target, send } = workerSourceFixture();
		const noSource = { ...send, agentOrigin: undefined, fromActiveSessionId: undefined };
		await expect(supervisor.handleCommand(authClient(), noSource)).resolves.toMatchObject({ success: true });
		expect(target.client.request).toHaveBeenCalledExactlyOnceWith(noSource, expect.any(Number), undefined);
		seedSupervisorRoster(
			supervisor,
			worker("resident", [
				summary({
					id: "resident-active",
					sessionId: "resident-saved",
					rlmDepth: 1,
					parentSessionId: "unrelated",
				}),
			]),
		);
		for (const workerToken of [undefined, "owned-token"]) {
			await expect(supervisor.handleCommand(authClient("owner"), { ...send, workerToken })).rejects.toThrow(
				"Agent reach is limited to parent, siblings, and children",
			);
		}
		expect(target.client.requestWorker).not.toHaveBeenCalled();
	});

	it("#176 authenticates Cotal send and every replacement phase without changing the barrier token", async () => {
		const { supervisor, source, sourceSummary, meshSend, replaceFile, mesh } = workerSourceFixture();
		Object.assign(supervisor, { mesh });
		const proof = { workerToken: "owned-token" };
		const begin = { ...replaceFile, phase: "begin", overwrite: true, ...proof };
		const send = { ...meshSend, ...proof };
		for (const [command, error] of [
			[send, "restart that session to use mesh messaging"],
			[begin, "Mesh replacement refused: restart that session"],
		] as const) {
			await expect(supervisor.handleCommand(authClient(), command)).rejects.toThrow(error);
			await expect(
				supervisor.handleCommand(authClient("owner"), { ...command, workerToken: "forged" }),
			).rejects.toThrow("Worker authentication failed");
		}
		expect(mesh.resolveAddress).not.toHaveBeenCalled();
		expect(mesh.beginReplacement).not.toHaveBeenCalled();
		Object.assign(source, { meshDeliveryCapable: true, meshReplacementCapable: true });
		await expect(supervisor.handleCommand(authClient(), send)).resolves.toMatchObject({
			data: { cotalId: "stored" },
		});
		expect(mesh.send).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ activeSessionId: sourceSummary.id, sessionId: sourceSummary.sessionId }),
			"resident-saved",
			"hello",
			expect.any(Object),
		);
		await expect(supervisor.handleCommand(authClient(), begin)).resolves.toMatchObject({
			data: { required: true, token: "barrier-token" },
		});
		expect(mesh.beginReplacement).toHaveBeenCalledExactlyOnceWith(sourceSummary.sessionId, source, "barrier-token");
		for (const phase of ["completed", "cancelled", "failed"] as const) {
			await expect(
				supervisor.handleCommand(authClient(), { ...replaceFile, phase, ...proof }),
			).resolves.toMatchObject({ data: { outcome: "finished" } });
		}
		expect(mesh.finishReplacement.mock.calls).toEqual(
			["completed", "cancelled", "failed"].map((phase) => [
				sourceSummary.sessionId,
				"barrier-token",
				phase,
				sourceSummary.sessionFile,
			]),
		);
	});

	it("allows only a resident worker token to rename a client-owned session", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-worker-rename-"));
		tempDirs.push(directory);
		const ownedSummary = summary({
			id: "owned-active",
			activeSessionId: "owned-active",
			sessionId: "owned-session",
			rlmDepth: 0,
		});
		const ownedWorker = worker("owned", [ownedSummary]);
		ownedWorker.descriptor.ownerClientId = "interactive-client";
		ownedWorker.client.request.mockResolvedValue(success(undefined, "set_session_name"));
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		supervisor.workers.set("owned", ownedWorker);
		seedSupervisorRoster(supervisor, ownedWorker);
		Object.assign(supervisor, { catalog: { list: vi.fn(async () => []) } });
		const workerClient = { id: "daemon-client:worker", attachedActiveSessionIds: new Set<string>() };

		await expect(
			supervisor.handleCommand(workerClient, {
				type: "set_session_name",
				activeSessionId: "owned-active",
				name: "renamed-by-worker",
				workerToken: "owned-token",
			}),
		).resolves.toMatchObject({ success: true });
		expect(ownedWorker.client.request).toHaveBeenCalledWith(
			expect.objectContaining({ type: "set_session_name", activeSessionId: "owned-active" }),
			expect.any(Number),
			undefined,
		);

		ownedWorker.client.request.mockClear();
		for (const workerToken of [undefined, "foreign-token"]) {
			await expect(
				supervisor.handleCommand(workerClient, {
					type: "set_session_name",
					activeSessionId: "owned-active",
					name: "unauthorized",
					...(workerToken ? { workerToken } : {}),
				}),
			).rejects.toThrow("Unknown active session: owned-active");
		}
		expect(ownedWorker.client.request).not.toHaveBeenCalledWith(
			expect.objectContaining({ type: "set_session_name" }),
			expect.any(Number),
		);
	});

	it("serializes active saved-session renames until the worker commits", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-active-saved-rename-race-"));
		tempDirs.push(directory);
		const parentSessionPath = join(directory, "parent.jsonl");
		const firstPath = join(directory, "first.jsonl");
		const secondPath = join(directory, "second.jsonl");
		const firstSummary = summary({
			id: "first-active",
			activeSessionId: "first-active",
			sessionId: "first-session",
			sessionFile: firstPath,
			parentSessionPath,
			rlmDepth: 1,
		});
		const secondSummary = summary({
			id: "second-active",
			activeSessionId: "second-active",
			sessionId: "second-session",
			sessionFile: secondPath,
			parentSessionPath,
			rlmDepth: 1,
		});
		let releaseRename: () => void = () => {};
		const renameGate = new Promise<void>((resolve) => {
			releaseRename = resolve;
		});
		const firstWorker = worker("first", [firstSummary]);
		firstWorker.client.request.mockImplementation(async () => {
			await renameGate;
			return success(undefined, "rename_saved_session", firstSummary);
		});
		const secondWorker = worker("second", [secondSummary]);
		secondWorker.client.request.mockResolvedValue(success(undefined, "rename_saved_session", secondSummary));
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		supervisor.workers.set("first", firstWorker);
		supervisor.workers.set("second", secondWorker);
		seedSupervisorRoster(supervisor, firstWorker, secondWorker);
		Object.assign(supervisor, {
			catalog: {
				siblings: vi.fn(async () => []),
				list: vi.fn(async () => []),
			},
		});
		const client = { id: "client", attachedActiveSessionIds: new Set<string>() };

		const first = supervisor.handleCommand(client, {
			type: "rename_saved_session",
			activeSessionId: "first-active",
			sessionPath: firstPath,
			name: "shared",
		});
		await vi.waitFor(() =>
			expect(firstWorker.client.request).toHaveBeenCalledWith(
				expect.objectContaining({ type: "rename_saved_session" }),
				expect.any(Number),
				undefined,
			),
		);
		await expect(
			supervisor.handleCommand(client, {
				type: "rename_saved_session",
				activeSessionId: "second-active",
				sessionPath: secondPath,
				name: "shared",
			}),
		).rejects.toThrow("an agent of that name already exists at depth 1 under this parent");
		expect(secondWorker.client.request).not.toHaveBeenCalled();
		releaseRename();
		await expect(first).resolves.toMatchObject({ success: true });
	});

	it("serializes same-scope inactive renames across catalog validation and commit", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-saved-rename-race-"));
		tempDirs.push(directory);
		const firstPath = join(directory, "first.jsonl");
		const secondPath = join(directory, "second.jsonl");
		const parentSessionPath = join(directory, "parent.jsonl");
		const saved = [firstPath, secondPath].map((path, index) => ({
			id: `saved-${index}`,
			path,
			cwd: directory,
			created: new Date(0),
			modified: new Date(0),
			messageCount: 0,
			firstMessage: "",
			allMessagesText: "",
			parentSessionPath,
			rlmDepth: 1,
		}));
		let releaseRename: () => void = () => {};
		const renameGate = new Promise<void>((resolve) => {
			releaseRename = resolve;
		});
		const rename = vi.fn(async () => renameGate);
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		Object.assign(supervisor, {
			rlmLedgerSiblings: vi.fn(async () => saved),
			rlmSpawnLedger: vi.fn(() => ({ appendRenameByChildPath: vi.fn(async () => {}) })),
			catalog: {
				rename,
			},
		});
		const client = {};

		const first = supervisor.handleCommand(client, {
			type: "rename_saved_session",
			sessionPath: firstPath,
			name: "shared",
		});
		await vi.waitFor(() => expect(rename).toHaveBeenCalledOnce());
		await expect(
			supervisor.handleCommand(client, {
				type: "rename_saved_session",
				sessionPath: secondPath,
				name: "shared",
			}),
		).rejects.toThrow("an agent of that name already exists at depth 1 under this parent");
		releaseRename();
		await expect(first).resolves.toMatchObject({ success: true });
	});

	it("reserves named child creates by parent scope until worker launch completes", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-child-create-race-"));
		tempDirs.push(directory);
		const parentSessionPath = join(directory, "parent.jsonl");
		const child = (id: string) => ({
			id,
			path: join(directory, `${id}.jsonl`),
			cwd: directory,
			created: new Date(0),
			modified: new Date(0),
			messageCount: 0,
			firstMessage: "",
			allMessagesText: "",
			parentSessionPath,
			rlmDepth: 1,
		});
		const firstChild = child("first-child");
		const secondChild = child("second-child");
		let releaseLaunch: () => void = () => {};
		const launchGate = new Promise<void>((resolve) => {
			releaseLaunch = resolve;
		});
		const launched = worker("opened");
		const launchWorker = vi.fn(async () => {
			await launchGate;
			return launched;
		});
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		Object.assign(supervisor, {
			rlmLedgerSiblings: vi.fn(async (path: string) => [path === firstChild.path ? firstChild : secondChild]),
			catalog: {
				resolve: vi.fn(async (path: string) => path),
			},
			launchWorker,
		});

		const first = supervisor.createOrReuseWorker("client", {
			type: "create",
			name: "shared-child",
			sessionPath: firstChild.path,
		});
		await vi.waitFor(() => expect(launchWorker).toHaveBeenCalledOnce());
		await expect(
			supervisor.createOrReuseWorker("client", {
				type: "create",
				name: "shared-child",
				sessionPath: secondChild.path,
			}),
		).rejects.toThrow("an agent of that name already exists at depth 1 under this parent");
		releaseLaunch();
		await expect(first).resolves.toBe(launched);
	});

	it("dispatches authenticated peer queries and excludes disconnected workers", async () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-passive-peers-"));
		tempDirs.push(directory);
		const socketPath = join(directory, "daemon.sock");
		const supervisor = new DaemonSupervisor(socketPath, {
			defaultSessionConfig: { agentDir: directory, cwd: directory },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const client = new DaemonClient(socketPath);
		const catalogStart = vi.spyOn(DaemonCatalogClient.prototype, "start").mockResolvedValue();

		const passive = summary({
			id: "passive-session",
			sessionId: "passive-session",
			sessionFile: join(directory, "passive.jsonl"),
			sessionName: "passive-worker",
			runtimeKind: "subagent",
			rlmChildId: "passive-child",
		});
		const firstRoot = summary({
			id: "first-root-active",
			activeSessionId: "first-root-active",
			sessionId: "first-root-session",
			runtimeKind: "top-level",
		});
		const secondRoot = summary({
			id: "second-root-active",
			activeSessionId: "second-root-active",
			sessionId: "second-root-session",
		});
		const disconnectedRoot = summary({
			id: "disconnected-root-active",
			activeSessionId: "disconnected-root-active",
			sessionId: "disconnected-root-session",
		});
		const first = worker("first", [firstRoot, passive]);
		const second = worker("second", [secondRoot]);
		const disconnected = worker("disconnected", [disconnectedRoot]);
		Object.assign(disconnected, { client: undefined });

		try {
			await supervisor.start();
			expect(catalogStart).not.toHaveBeenCalled();
			supervisor.workers.set("first", first);
			supervisor.workers.set("second", second);
			supervisor.workers.set("disconnected", disconnected);
			seedSupervisorRoster(supervisor, first, second, disconnected);
			await client.connect();
			await client.request({ type: "list_saved_sessions", cwd: directory, scope: "all" });
			expect(catalogStart).toHaveBeenCalledTimes(1);

			await expect(
				client.request({ type: "list_agent_peers", workerToken: "invalid-token" }),
			).resolves.toMatchObject({
				success: false,
				error: "Worker authentication failed",
			});
			const response = await client.request({
				type: "list_agent_peers",
				workerToken: second.descriptor.authenticationToken,
			});
			expect(response).toMatchObject({
				success: true,
				data: {
					peers: [
						expect.objectContaining({
							activeSessionId: "first-root-active",
							sessionId: "first-root-session",
							runtimeKind: "top-level",
						}),
					],
				},
			});
		} finally {
			client.close();
			supervisor.workers.clear();
			await supervisor.cleanupSupervisorResources();
		}
	});
});

describe("a second file with a saved session's ID (peterkc/prime-agent#275)", () => {
	function copiedSession(copyPrefix = "") {
		const directory = mkdtempSync(join(tmpdir(), "prime-supervisor-session-copy-"));
		tempDirs.push(directory);
		const sessionDir = join(directory, "sessions");
		mkdirSync(sessionDir);
		const header = `${JSON.stringify({ type: "session", version: 3, id: "same-id", timestamp: new Date(0).toISOString(), cwd: directory })}\n`;
		const original = join(directory, "original.jsonl");
		const copy = join(sessionDir, "copy.jsonl");
		writeFileSync(original, header);
		writeFileSync(copy, copyPrefix + header);
		const supervisor = new DaemonSupervisor(join(directory, "daemon.sock"), {
			defaultSessionConfig: { agentDir: directory, cwd: directory, sessionDir },
			descriptorDir: join(directory, "workers"),
		}) as unknown as SupervisorInternals;
		const resident = worker("opened");
		const launchWorker = vi.fn(async (_command: object) => resident);
		Object.assign(supervisor, { launchWorker });
		const own = (path: string) => acquireSessionLease(path, directory, { [SESSION_LEASES_ENABLED_ENV]: "1" })!;
		return { directory, sessionDir, original, copy, supervisor, resident, launchWorker, own };
	}

	it.each([
		["an ordinary header", ""],
		["a blank first line", "\n"],
		["a malformed first line", '{"type":"sess\n'],
		["a header behind NUL bytes", "\0\0\0\0"],
	])("refuses a copy with %s while another owner has the original open", async (_name, prefix) => {
		const f = copiedSession(prefix);
		const before = readFileSync(f.copy);
		const lease = f.own(f.original);
		try {
			await expect(
				f.supervisor.createOrReuseWorker("client", { type: "create", sessionPath: f.copy }),
			).rejects.toThrow(
				`Another file already holds this session: ${canonicalSessionPath(f.original)}. Open that file, or use --fork ${f.copy}`,
			);
		} finally {
			lease.release();
		}
		expect(f.launchWorker).not.toHaveBeenCalled();
		expect(readFileSync(f.copy)).toEqual(before);

		// Without a mesh enrollment, nothing records which idle file is the original.
		await f.supervisor.createOrReuseWorker("client", { type: "create", sessionPath: f.copy });
		expect(f.launchWorker).toHaveBeenCalledOnce();
	});

	it("refuses a most recent session that is a copy, and launches the one file that it checked", async () => {
		const f = copiedSession();
		const lease = f.own(f.original);
		const continueRecent = () => f.supervisor.createOrReuseWorker("client", { type: "create", continueRecent: true });
		try {
			await expect(continueRecent()).rejects.toThrow("Another file already holds this session");
			expect(f.launchWorker).not.toHaveBeenCalled();
		} finally {
			lease.release();
		}

		const newer = join(f.sessionDir, "newer.jsonl");
		writeFileSync(newer, readFileSync(f.copy, "utf8").replace("same-id", "other-id"));
		utimesSync(f.copy, 1, 1);
		await continueRecent();
		expect(f.launchWorker.mock.lastCall![0]).toMatchObject({ sessionPath: newer, continueRecent: false });
	});

	it("starts a new session once when there is no recent one, and leaves an unsaved session alone", async () => {
		const f = copiedSession();
		const lease = f.own(f.original);
		try {
			await f.supervisor.createOrReuseWorker("client", { type: "create", continueRecent: true, noSession: true });
			expect(f.launchWorker.mock.lastCall![0]).toEqual({ type: "create", continueRecent: true, noSession: true });
		} finally {
			lease.release();
		}
		rmSync(f.copy);
		await f.supervisor.createOrReuseWorker("client", { type: "create", continueRecent: true });
		expect(f.launchWorker.mock.lastCall![0]).toEqual({ type: "create", continueRecent: false });
	});

	it("keeps the enrolled file as the session's file while it is closed", async () => {
		const f = copiedSession();
		const enrolledFile = vi.fn((_id: string): string | undefined => f.original);
		Object.assign(f.supervisor, { mesh: { enrolledFile } });
		const open = (sessionPath: string) => f.supervisor.createOrReuseWorker("client", { type: "create", sessionPath });
		await expect(open(f.copy)).rejects.toThrow("Another file already holds this session");
		expect(enrolledFile).toHaveBeenCalledWith("same-id");
		expect(f.launchWorker).not.toHaveBeenCalled();

		const link = join(f.directory, "link.jsonl");
		symlinkSync(f.original, link);
		await open(link);
		await open(f.original);
		expect(f.launchWorker).toHaveBeenCalledTimes(2);

		enrolledFile.mockReturnValue(undefined);
		await open(f.copy);
		expect(f.launchWorker).toHaveBeenCalledTimes(3);
	});
});
