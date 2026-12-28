import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ensureInteractiveDaemonRunning,
	maybeStartDaemonEarly,
	probeDaemonVersion,
	probeRunningDaemonSessions,
	shouldStartDaemonEarly,
	shutdownDaemonAndWait,
} from "../src/cli/daemon-launch.js";
import * as repository from "../src/cli/repository-daemon.js";
import { DAEMON_EXIT_WHEN_IDLE_ENV } from "../src/cli/subprocess-launch.js";
import { ENV_AGENT_DIR, getDaemonLogPath, VERSION } from "../src/config.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import { DAEMON_PROTOCOL_VERSION, DAEMON_SCHEMA_ID } from "../src/modes/daemon/daemon-protocol.js";
import {
	DaemonSocketDirectoryError,
	defaultDaemonSocketDir,
	defaultDaemonSocketPath,
} from "../src/modes/daemon/daemon-socket.js";
import * as childProcess from "../src/utils/child-process.js";

vi.mock("node:fs", { spy: true });

interface FakeDaemonOptions {
	/** Sessions returned for a `list` command. */
	sessions?: Array<Record<string, unknown>>;
	busyClientOwnedSessionCount?: number;
	/** When true, the `list` command responds with a failure. */
	failList?: boolean;
	/** Data returned for a `restart_readiness` command. Null makes the command fail. */
	readiness?: Record<string, unknown> | null;
	/** When true, the server accepts `shutdown` but stays up. */
	ignoreShutdown?: boolean;
	protocolVersion?: number;
	appVersion?: string;
	schemaId?: string;
	schemaRevision?: number;
	firstSchemaId?: string;
	serverCapabilities?: string[];
	shouldSendHello?: (connectionIndex: number) => boolean;
	onConnection?: (connectionIndex: number) => void;
	onCommand?: (command: { type: string }) => void;
}

interface FakeDaemon {
	socketPath: string;
	close: () => Promise<void>;
}

function send(socket: Socket, message: unknown): void {
	socket.write(`${JSON.stringify(message)}\n`);
}

async function startFakeDaemon(options: FakeDaemonOptions = {}): Promise<FakeDaemon> {
	const dir = mkdtempSync(join(tmpdir(), "pa-launch-"));
	const socketPath = join(dir, "d.sock");
	let connectionIndex = 0;
	const server: Server = createServer((socket) => {
		const currentConnectionIndex = connectionIndex++;
		options.onConnection?.(currentConnectionIndex);
		socket.on("error", () => undefined);
		if (options.shouldSendHello?.(currentConnectionIndex) ?? true) {
			send(socket, {
				type: "daemon_hello",
				socketPath,
				protocol: { name: "prime-agent.daemon", version: options.protocolVersion ?? DAEMON_PROTOCOL_VERSION },
				appVersion: options.appVersion,
				schemaId:
					currentConnectionIndex === 0 && options.firstSchemaId
						? options.firstSchemaId
						: (options.schemaId ?? DAEMON_SCHEMA_ID),
				...(options.schemaRevision === undefined ? {} : { schemaRevision: options.schemaRevision }),
				clientId: "fake-client",
				serverCapabilities: options.serverCapabilities ?? [],
			});
		}
		let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk.toString();
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line.trim()) {
					continue;
				}
				const wire = JSON.parse(line) as {
					type: string;
					id: string;
					command?: { type: string; id: string };
				};
				const command = wire.type === "command" && wire.command ? wire.command : wire;
				options.onCommand?.(command);
				if (command.type === "list") {
					send(socket, {
						type: "response",
						command: "list",
						id: wire.id,
						...(options.failList
							? { success: false, error: "list failed" }
							: {
									success: true,
									data: {
										sessions: options.sessions ?? [],
										busyClientOwnedSessionCount: options.busyClientOwnedSessionCount ?? 0,
									},
								}),
					});
				} else if (command.type === "restart_readiness") {
					send(socket, {
						type: "response",
						command: command.type,
						id: wire.id,
						...(options.readiness
							? { success: true, data: options.readiness }
							: { success: false, error: "failed" }),
					});
				} else if (command.type === "shutdown") {
					send(socket, { type: "response", command: "shutdown", id: wire.id, success: true });
					if (options.ignoreShutdown) {
						continue;
					}
					server.close();
					socket.end();
				}
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	return {
		socketPath,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				rmSync(dir, { recursive: true, force: true });
			}),
	};
}

async function startCrashingDaemon(): Promise<FakeDaemon> {
	const dir = mkdtempSync(join(tmpdir(), "pa-launch-crash-"));
	const socketPath = join(dir, "d.sock");
	const child = spawn(
		process.execPath,
		[
			"-e",
			`const { createServer } = require("node:net");
const socketPath = process.argv[1];
const send = (socket, message) => socket.write(JSON.stringify(message) + "\\n");
const server = createServer((socket) => {
	send(socket, {
		type: "daemon_hello",
		socketPath,
		protocol: { name: "prime-agent.daemon", version: ${DAEMON_PROTOCOL_VERSION} },
		schemaId: ${JSON.stringify(DAEMON_SCHEMA_ID)},
	});
	let buffer = "";
	socket.on("data", (chunk) => {
		buffer += chunk.toString();
		const newline = buffer.indexOf("\\n");
		if (newline === -1) return;
		const wire = JSON.parse(buffer.slice(0, newline));
		const command = wire.command ?? wire;
		if (command.type !== "shutdown") return;
		send(socket, { type: "response", command: "shutdown", id: wire.id ?? command.id, success: true });
		socket.end(() => process.kill(process.pid, "SIGKILL"));
	});
});
server.listen(socketPath, () => process.stdout.write("ready\\n"));`,
			socketPath,
		],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	await new Promise<void>((resolve, reject) => {
		child.stdout?.once("data", () => resolve());
		child.once("error", reject);
		child.once("exit", (code, signal) => reject(new Error(`Daemon exited before listening: ${code ?? signal}`)));
	});
	return {
		socketPath,
		close: async () => {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
				await new Promise<void>((resolve) => child.once("close", () => resolve()));
			}
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

// test-policy: allow conditional-or-disabled-test -- Unix directory modes do not apply to Windows named pipes.
it.skipIf(process.platform === "win32").each([
	["session probe", probeRunningDaemonSessions],
	["version probe", probeDaemonVersion],
	["shutdown probe", shutdownDaemonAndWait],
] as const)("#175 %s surfaces shared directory refusal", async (_name, probe) => {
	const root = mkdtempSync("/tmp/pa175-probe-");
	vi.stubEnv("TMPDIR", join(root, "é".repeat(60)));
	const dir = defaultDaemonSocketDir();
	try {
		mkdirSync(dir, { mode: 0o700 });
		fs.chmodSync(dir, 0o755);
		await expect(probe(join(dir, "daemon.sock"))).rejects.toThrow(/0700 permissions/);
	} finally {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
});

it("#175 shutdown reports the first connection's directory refusal", async () => {
	const error = new DaemonSocketDirectoryError("unsafe directory");
	const connection = vi
		.spyOn(DaemonClient.prototype, "connect")
		.mockRejectedValueOnce(error)
		.mockRejectedValue(new Error("ECONNREFUSED"));
	try {
		await expect(shutdownDaemonAndWait("unused.sock")).rejects.toBe(error);
	} finally {
		connection.mockRestore();
	}
});

// test-policy: allow conditional-or-disabled-test -- Unix socket paths are not used on Windows.
it.skipIf(process.platform === "win32").each(["absent", "not listening"] as const)(
	"#175 accepts a genuinely %s endpoint",
	async (kind) => {
		const dir = mkdtempSync(join(tmpdir(), "pa175-probe-"));
		const socketPath = join(dir, "daemon.sock");
		try {
			if (kind === "not listening") writeFileSync(socketPath, "");
			await expect(probeDaemonVersion(socketPath)).resolves.toEqual({ status: "absent" });
			await expect(probeRunningDaemonSessions(socketPath)).resolves.toEqual({ reachable: false });
			await expect(shutdownDaemonAndWait(socketPath)).resolves.toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it("#175 stale-daemon replacement reports its connection refusal", async () => {
	const error = new DaemonSocketDirectoryError("unsafe directory");
	const connection = vi
		.spyOn(DaemonClient.prototype, "connect")
		.mockResolvedValueOnce()
		.mockRejectedValueOnce(error)
		.mockRejectedValue(new Error("ECONNREFUSED"));
	const greeting = vi.spyOn(DaemonClient.prototype, "waitForHello").mockResolvedValue({
		type: "daemon_hello",
		socketPath: "unused.sock",
		protocol: { name: "prime-agent.daemon", version: DAEMON_PROTOCOL_VERSION },
		appVersion: VERSION,
		schemaId: "old",
		clientId: "test",
		serverCapabilities: [],
	});
	const spawn = vi.spyOn(childProcess, "spawnHidden").mockImplementation(() => {
		throw new Error("unexpected spawn");
	});
	try {
		await expect(ensureInteractiveDaemonRunning("unused.sock")).rejects.toBe(error);
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		connection.mockRestore();
		greeting.mockRestore();
		spawn.mockRestore();
	}
});

describe("probeRunningDaemonSessions", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		await Promise.all(cleanups.splice(0).map((fn) => fn()));
	});

	it("reports unreachable when no daemon is running", async () => {
		const result = await probeRunningDaemonSessions(join(tmpdir(), "pa-launch-missing.sock"));
		expect(result).toEqual({ reachable: false });
	});

	it("returns only sessions that have an activeSessionId", async () => {
		const daemon = await startFakeDaemon({
			sessions: [
				{ id: "a", activeSessionId: "a", isStreaming: true },
				{ id: "b" }, // saved-only, no activeSessionId
				{ id: "c", activeSessionId: "c", isStreaming: false },
			],
		});
		cleanups.push(daemon.close);
		const result = await probeRunningDaemonSessions(daemon.socketPath);
		expect(result.reachable).toBe(true);
		expect(result.reachable ? result.activeSessions?.map((session) => session.activeSessionId) : undefined).toEqual([
			"a",
			"c",
		]);
	});

	it("returns an empty list when the daemon is reachable but idle", async () => {
		const daemon = await startFakeDaemon({ sessions: [] });
		cleanups.push(daemon.close);
		expect(await probeRunningDaemonSessions(daemon.socketPath)).toEqual({ reachable: true, activeSessions: [] });
	});

	it("leaves activeSessions undefined when reachable but the list fails", async () => {
		const daemon = await startFakeDaemon({ failList: true });
		cleanups.push(daemon.close);
		expect(await probeRunningDaemonSessions(daemon.socketPath)).toEqual({ reachable: true });
	});
});

describe("shouldStartDaemonEarly", () => {
	it.each([
		["--cwd", "B"],
		["--cwd", "A", "--cwd", "B"],
		["--goal", "--cwd", "B"],
		["--", "--cwd", "B"],
		["--session-dir", "sessions"],
		["--no-session"],
		[],
	])("TM-19 early start %j", async (...args) => {
		const temp = mkdtempSync(join(tmpdir(), "pa-early-"));
		const socketPath = join(temp, "d.sock");
		const route = vi
			.spyOn(repository, "repositoryDaemon")
			.mockReturnValue({ root: temp, socketPath, sessionDir: temp });
		vi.spyOn(process, "cwd").mockReturnValue(temp);
		let finish = () => {};
		const settled = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const connects = vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue();
		vi.spyOn(DaemonClient.prototype, "waitForHello").mockResolvedValue({
			type: "daemon_hello",
			socketPath,
			clientId: "fake-client",
			serverCapabilities: [],
			protocol: { name: "prime-agent.daemon", version: DAEMON_PROTOCOL_VERSION },
			schemaId: DAEMON_SCHEMA_ID,
			appVersion: VERSION,
		});
		vi.spyOn(DaemonClient.prototype, "close").mockImplementation(finish);
		const spawn = vi
			.spyOn(childProcess, "spawnHidden")
			.mockReturnValue({} as ReturnType<typeof childProcess.spawnHidden>);
		try {
			maybeStartDaemonEarly(args);
			if (args.length) {
				expect(route).not.toHaveBeenCalled();
				expect(spawn).not.toHaveBeenCalled();
			} else {
				expect(route).toHaveBeenCalledExactlyOnceWith(temp);
				await settled;
				expect(connects.mock.contexts[0]).toMatchObject({ socketPath });
				expect(spawn).not.toHaveBeenCalled();
			}
		} finally {
			vi.restoreAllMocks();
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it.each([
		["interactive", []],
		["print", ["--print", "hello"]],
		["json", ["--mode", "json", "hello"]],
		["rpc", ["--mode", "rpc"]],
		["no-session", ["--no-session"]],
		["escaped command word", ["--", "status"]],
		["print with a command word", ["--print", "status"]],
		["escaped help words", ["--", "help", "create"]],
		["help with an escaped topic", ["help", "--", "status"]],
		["print with help words", ["-p", "help", "create"]],
		["agents view", ["agents"]],
		["prompt that only starts like a command", ["--offline", "statuses", "of", "my", "agents"]],
		["extension flag with a command-like value", ["--extension-option", "status"]],
		["value flag before a -- separator", ["--cwd", "--", "status"]],
		["resume selector that is an @file reference", ["--resume", "@prompt.md", "status"]],
		["prompt-value flag before a command word", ["--system-prompt", "be terse", "status"]],
		["appended prompt-value flag before a command word", ["--append-system-prompt", "be terse", "status"]],
	])("starts early for the %s client", (_label, args) => {
		expect(shouldStartDaemonEarly(args, false)).toBe(true);
	});

	it.each([
		["daemon process", ["--mode", "daemon"]],
		["help", ["--help"]],
		["version", ["--version"]],
		["model listing", ["--list-models"]],
		["management command after global flags", ["--daemon-socket", "/tmp/prime.sock", "status"]],
		["nested command after global flags", ["--offline", "model", "list"]],
		["help after global flags", ["--offline", "help"]],
		["nested help after global flags", ["--offline", "help", "status"]],
		["help before global flags", ["help", "--verbose"]],
		["unknown help topic", ["help", "create"]],
		["unknown help topic after global flags", ["--offline", "help", "create"]],
		["unknown help topic with a trailing print flag", ["help", "create", "--print"]],
		["removed daemon command", ["daemon", "list"]],
		["boolean run flag before the command", ["--verbose", "model", "list"]],
		["unknown short option before the command", ["-x", "model", "list"]],
		["inline extension flag before the command", ["--extension-option=status", "model", "list"]],
		["startup benchmark", []],
	])("does not start early for %s", (label, args) => {
		expect(shouldStartDaemonEarly(args, label === "startup benchmark")).toBe(false);
	});
});

describe("ensureInteractiveDaemonRunning", () => {
	// test-policy: allow conditional-or-disabled-test -- Unix directory ownership and permissions do not apply to Windows named pipes.
	it.skipIf(process.platform === "win32").each([
		["loose", "existing", /0700 permissions/],
		["foreign-owned", "existing", /not owned by the current user/],
		["loose", "creation conflict", /0700 permissions/],
		["foreign-owned", "creation conflict", /not owned by the current user/],
	] as const)("#175 refuses a %s default socket directory (%s) before connecting", async (kind, state, error) => {
		const root = mkdtempSync("/tmp/pa175-client-");
		try {
			vi.stubEnv("TMPDIR", join(root, "é".repeat(60)));
			const parent = fs.lstatSync("/tmp");
			const directory = fs.lstatSync(root);
			if (kind === "loose") directory.mode = 0o040755;
			else directory.uid += 1;
			let creationConflict = state === "creation conflict";
			vi.spyOn(fs, "lstatSync").mockImplementation((path) => {
				if (path === "/tmp") return parent;
				return creationConflict ? undefined : directory;
			});
			if (creationConflict) {
				vi.spyOn(fs, "mkdirSync").mockImplementationOnce(() => {
					creationConflict = false;
					throw Object.assign(new Error("directory exists"), { code: "EEXIST" });
				});
			}
			const connects = vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue();
			const spawn = vi.spyOn(childProcess, "spawnHidden").mockImplementation(() => {
				throw new Error("unexpected spawn");
			});
			await expect(ensureInteractiveDaemonRunning(defaultDaemonSocketPath())).rejects.toThrow(error);
			expect(connects).not.toHaveBeenCalled();
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			vi.mocked(fs.lstatSync).mockReset();
			vi.mocked(fs.mkdirSync).mockReset();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		await Promise.all(cleanups.splice(0).map((fn) => fn()));
	});

	async function checkIdleExit(kind: string, marksIdle: boolean) {
		const directory = mkdtempSync(join(tmpdir(), "pa-launch-idle-"));
		try {
			vi.stubEnv(DAEMON_EXIT_WHEN_IDLE_ENV, "1");
			if (kind === "#175 explicit with unsafe fallback parent") {
				vi.stubEnv("TMPDIR", join(directory, "é".repeat(60)));
				const unsafeParent = Object.assign(fs.statSync("/tmp"), { uid: 1 });
				vi.spyOn(fs, "statSync").mockReturnValueOnce(unsafeParent);
			}
			vi.spyOn(DaemonClient.prototype, "connect").mockRejectedValue(new Error("no listener"));
			const spawn = vi.spyOn(childProcess, "spawnHidden").mockImplementation(() => {
				throw new Error("captured spawn");
			});
			const socket =
				kind === "shared default"
					? defaultDaemonSocketPath()
					: kind === "repository"
						? repository.repositorySocketPath(directory)
						: join(directory, "custom.sock");
			await expect(
				ensureInteractiveDaemonRunning(socket, {
					spawnCwd: directory,
					exitWhenIdle: kind !== "external restart successor",
				}),
			).rejects.toThrow("captured spawn");
			expect(spawn.mock.calls[0]![2]?.env?.[DAEMON_EXIT_WHEN_IDLE_ENV]).toBe(marksIdle ? "1" : undefined);
		} finally {
			vi.mocked(fs.statSync).mockReset();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		}
	}

	it.each([
		["client auto-start", true],
		["shared default", false],
		["repository", false],
		["external restart successor", false],
	] as const)("pi-5bkna: sets idle exit only for a custom socket auto-start (%s)", checkIdleExit);

	// test-policy: allow conditional-or-disabled-test -- Unix /tmp ownership does not apply to Windows named pipes.
	it.skipIf(process.platform === "win32")("#175 explicit custom socket ignores an unsafe fallback parent", () =>
		checkIdleExit("#175 explicit with unsafe fallback parent", true),
	);

	it("pi-5bkna: marks a custom socket on stale-client replacement", async () => {
		const daemon = await startFakeDaemon({ appVersion: VERSION, schemaId: "stale-schema" });
		cleanups.push(daemon.close);
		const spawn = vi.spyOn(childProcess, "spawnHidden").mockImplementation(() => {
			throw new Error("captured replacement");
		});
		try {
			await expect(ensureInteractiveDaemonRunning(daemon.socketPath)).rejects.toThrow("captured replacement");
			expect(spawn.mock.calls[0]![2]?.env?.[DAEMON_EXIT_WHEN_IDLE_ENV]).toBe("1");
		} finally {
			spawn.mockRestore();
		}
	});

	it("rejects a busy pre-session-action daemon before attach", async () => {
		const commands: string[] = [];
		const daemon = await startFakeDaemon({
			protocolVersion: 3,
			appVersion: VERSION,
			sessions: [{ id: "active-1", activeSessionId: "active-1", isStreaming: true }],
			onCommand: (command) => commands.push(command.type),
		});
		cleanups.push(daemon.close);

		await expect(ensureInteractiveDaemonRunning(daemon.socketPath)).rejects.toThrow("incompatible");
		expect(commands).not.toContain("list");
		expect(commands).not.toContain("shutdown");
	});

	it("does not replace a stale daemon with busy private client sessions", async () => {
		const commands: string[] = [];
		const daemon = await startFakeDaemon({
			protocolVersion: DAEMON_PROTOCOL_VERSION,
			appVersion: VERSION,
			schemaId: "stale-schema",
			busyClientOwnedSessionCount: 1,
			onCommand: (command) => commands.push(command.type),
		});
		cleanups.push(daemon.close);

		await expect(ensureInteractiveDaemonRunning(daemon.socketPath)).rejects.toThrow("stale");
		expect(commands).toContain("list");
		expect(commands).not.toContain("shutdown");
	});

	const row = { sessionId: "s", busyReasons: [], waitingOnUser: [], children: [], dueJobs: [] };
	const report = (sessions: unknown[], unknown: string[] = []) => ({
		sampledAt: "2026-12-26T00:00:00.000Z",
		horizonMinutes: 0,
		sessions,
		unknown,
	});
	const readinessDaemon = (readiness: Record<string, unknown> | null, onCommand: (type: string) => void) =>
		startFakeDaemon({
			appVersion: VERSION,
			schemaId: "stale-schema",
			schemaRevision: 49,
			serverCapabilities: ["client_owned_sessions", "restart_readiness"],
			sessions: [{ id: "s", activeSessionId: "s" }],
			readiness,
			onCommand: (command) => onCommand(command.type),
		});

	it.each([
		["a client-owned session", report([row], ["client-owned sessions not inspected"])],
		["a busy session", report([{ ...row, busyReasons: ["streaming"] }])],
		["a session waiting on the user", report([{ ...row, waitingOnUser: ["select"] }])],
		["a queued child", report([{ ...row, children: [{ id: "c", status: "queued" }] }])],
		["a session that did not answer", report([{ ...row, unknown: "worker unavailable" }])],
		["an invalid report", { sessions: [] }],
		["a failed check", null],
	])("peterkc/prime-agent#476: keeps a stale daemon that lists idle but reports %s", async (_name, readiness) => {
		const commands: string[] = [];
		const daemon = await readinessDaemon(readiness, (type) => commands.push(type));
		cleanups.push(daemon.close);

		await expect(ensureInteractiveDaemonRunning(daemon.socketPath)).rejects.toThrow(
			/^(?!.*shutdown --force).*incompatible.*shutdown --socket/s,
		);
		// Startup asks again before it offers to stop the daemon.
		expect(await probeRunningDaemonSessions(daemon.socketPath, { checkUnlistedWork: true })).toEqual({
			reachable: true,
		});
		expect(commands).toEqual(["list", "restart_readiness", "list", "restart_readiness"]);
	});

	it("peterkc/prime-agent#476: replaces a stale daemon with only idle sessions, finished children and due jobs", async () => {
		const commands: string[] = [];
		const idle = {
			...row,
			children: [{ id: "c", status: "done" }],
			dueJobs: [{ id: "j", kind: "cron", nextRunAt: "2026-12-26T00:00:00.000Z" }],
		};
		const daemon = await readinessDaemon(report([idle]), (type) => commands.push(type));
		cleanups.push(daemon.close);
		expect(await probeRunningDaemonSessions(daemon.socketPath, { checkUnlistedWork: true })).toMatchObject({
			activeSessions: [{ activeSessionId: "s" }],
		});
		const spawn = vi.spyOn(childProcess, "spawnHidden").mockImplementation(() => {
			throw new Error("captured replacement");
		});
		try {
			await expect(ensureInteractiveDaemonRunning(daemon.socketPath)).rejects.toThrow("captured replacement");
			expect(commands).toContain("shutdown");
		} finally {
			spawn.mockRestore();
		}
	});

	it("peterkc/prime-agent#763: names both stop commands when an idle stale daemon does not stop", async () => {
		const commands: string[] = [];
		vi.useFakeTimers({ toFake: ["Date"] });
		const daemon = await startFakeDaemon({
			appVersion: VERSION,
			schemaId: "stale-schema",
			ignoreShutdown: true,
			onCommand: (command) => commands.push(command.type),
			// The first connection after the stop request belongs to the wait for the daemon to go away.
			onConnection: () => {
				if (commands.includes("shutdown")) vi.setSystemTime(Date.now() + 5000);
			},
		});
		cleanups.push(daemon.close);
		try {
			await expect(ensureInteractiveDaemonRunning(daemon.socketPath)).rejects.toThrow(
				/incompatible.*did not stop.*shutdown --socket.*stops only that daemon.*interrupts any active work.*every background service.*does not ask first and interrupts any active work in all of them:\n.*shutdown --force\n/s,
			);
			expect(commands).toContain("shutdown");
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not treat a live daemon as absent when cold startup delays the first connection", async () => {
		const daemon = await startFakeDaemon({
			protocolVersion: DAEMON_PROTOCOL_VERSION,
			appVersion: VERSION,
			schemaId: DAEMON_SCHEMA_ID,
		});
		cleanups.push(daemon.close);

		const probe = probeDaemonVersion(daemon.socketPath);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

		await expect(probe).resolves.toMatchObject({ status: "current" });
	});

	it("classifies a connected daemon without hello as unresponsive", async () => {
		const daemon = await startFakeDaemon({ shouldSendHello: () => false });
		cleanups.push(daemon.close);

		await expect(probeDaemonVersion(daemon.socketPath, 10)).resolves.toEqual({ status: "unresponsive" });
	});

	it("reuses a daemon that becomes current inside the startup window", async () => {
		vi.useFakeTimers();
		let resolveFirstConnection = () => {};
		let resolveSecondConnection = () => {};
		const firstConnection = new Promise<void>((resolve) => {
			resolveFirstConnection = resolve;
		});
		const secondConnection = new Promise<void>((resolve) => {
			resolveSecondConnection = resolve;
		});
		const daemon = await startFakeDaemon({
			appVersion: VERSION,
			shouldSendHello: (connectionIndex) => connectionIndex > 0,
			onConnection: (connectionIndex) => {
				if (connectionIndex === 0) resolveFirstConnection();
				if (connectionIndex === 1) resolveSecondConnection();
			},
		});
		cleanups.push(daemon.close);

		try {
			const ensuring = ensureInteractiveDaemonRunning(daemon.socketPath);
			await firstConnection;
			await vi.advanceTimersByTimeAsync(2000);
			await secondConnection;
			await expect(ensuring).resolves.toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves a connected unresponsive daemon running after the startup window", async () => {
		vi.useFakeTimers();
		const connections: Array<() => void> = [];
		const connected = [0, 1].map(
			(index) =>
				new Promise<void>((resolve) => {
					connections[index] = resolve;
				}),
		);
		const commands: string[] = [];
		const daemon = await startFakeDaemon({
			shouldSendHello: () => false,
			onConnection: (connectionIndex) => connections[connectionIndex]?.(),
			onCommand: (command) => commands.push(command.type),
		});
		cleanups.push(daemon.close);

		try {
			const ensuring = ensureInteractiveDaemonRunning(daemon.socketPath);
			const rejected = expect(ensuring).rejects.toThrow(
				/accepted connections but did not finish startup.*every background service.*does not ask first and interrupts any active work in all of them:\n.*shutdown --force\n/s,
			);
			await connected[0];
			await vi.advanceTimersByTimeAsync(2000);
			await connected[1];
			await vi.advanceTimersByTimeAsync(30_000);
			await rejected;
			expect(commands).not.toContain("list");
			expect(commands).not.toContain("shutdown");
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels replacement when a stale-looking daemon becomes current", async () => {
		const commands: string[] = [];
		const daemon = await startFakeDaemon({
			appVersion: VERSION,
			firstSchemaId: "stale-schema",
			schemaId: DAEMON_SCHEMA_ID,
			onCommand: (command) => commands.push(command.type),
		});
		cleanups.push(daemon.close);

		await expect(ensureInteractiveDaemonRunning(daemon.socketPath)).resolves.toBeUndefined();
		expect(commands).toContain("list");
		expect(commands).not.toContain("shutdown");
	});

	it("fails fast with the daemon log tail when the spawned daemon exits during startup", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pa-launch-startup-crash-"));
		const entrypoint = join(dir, "crash.mjs");
		const socketPath = join(dir, "d.sock");
		const originalAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(dir, "agent");
		const logPath = getDaemonLogPath(socketPath);
		mkdirSync(dirname(logPath), { recursive: true });
		const script = `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(logPath)}, "supervisor: fatal startup failure\\n"); process.exit(23);`;
		writeFileSync(entrypoint, script);
		const originalEntrypoint = process.argv[1]!;
		process.argv[1] = entrypoint;
		const startedAt = Date.now();

		try {
			await expect(ensureInteractiveDaemonRunning(socketPath, { spawnCwd: dir })).rejects.toThrow(
				/Prime Agent daemon exited during startup \(code 23\)\.[\s\S]*fatal startup failure/,
			);
			expect(Date.now() - startedAt).toBeLessThan(10_000);
		} finally {
			process.argv[1] = originalEntrypoint;
			if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = originalAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("names the missing daemon log when the daemon crashes before logging", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pa-launch-startup-silent-"));
		const entrypoint = join(dir, "crash.mjs");
		const socketPath = join(dir, "d.sock");
		const originalAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(dir, "agent");
		writeFileSync(entrypoint, "process.exit(7);");
		const originalEntrypoint = process.argv[1]!;
		process.argv[1] = entrypoint;

		try {
			await expect(ensureInteractiveDaemonRunning(socketPath, { spawnCwd: dir })).rejects.toThrow(
				/exited during startup \(code 7\)\. The daemon wrote nothing to its log/,
			);
		} finally {
			process.argv[1] = originalEntrypoint;
			if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = originalAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("surfaces a spawn error when the child never emits exit", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pa-launch-spawn-error-"));
		const socketPath = join(dir, "d.sock");
		const originalAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(dir, "agent");

		try {
			await expect(
				ensureInteractiveDaemonRunning(socketPath, { spawnCwd: join(dir, "missing-cwd") }),
			).rejects.toThrow(/Failed to spawn Prime Agent daemon: .*ENOENT/);
		} finally {
			if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = originalAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("succeeds when the spawned child loses the race to an already-serving daemon", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pa-launch-startup-race-"));
		const entrypoint = join(dir, "loser.mjs");
		const socketPath = join(dir, "d.sock");
		const originalAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(dir, "agent");
		writeFileSync(entrypoint, "process.exit(7);");
		const originalEntrypoint = process.argv[1]!;
		process.argv[1] = entrypoint;
		const server: Server = createServer((socket) => {
			socket.on("error", () => undefined);
			send(socket, {
				type: "daemon_hello",
				socketPath,
				protocol: { name: "prime-agent.daemon", version: DAEMON_PROTOCOL_VERSION },
				appVersion: VERSION,
				schemaId: DAEMON_SCHEMA_ID,
				clientId: "fake-client",
				serverCapabilities: [],
			});
		});

		try {
			const ensurePromise = ensureInteractiveDaemonRunning(socketPath, { spawnCwd: dir });
			// Let the child exit first, then bring up the winning daemon inside
			// the exit grace window.
			await new Promise((resolve) => setTimeout(resolve, 300));
			await new Promise<void>((resolve) => server.listen(socketPath, resolve));
			await expect(ensurePromise).resolves.toBeUndefined();
		} finally {
			process.argv[1] = originalEntrypoint;
			if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = originalAgentDir;
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not attribute a previous run's log to a daemon that crashed before logging", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pa-launch-startup-stale-"));
		const entrypoint = join(dir, "crash.mjs");
		const socketPath = join(dir, "d.sock");
		const originalAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(dir, "agent");
		const logPath = getDaemonLogPath(socketPath);
		mkdirSync(dirname(logPath), { recursive: true });
		writeFileSync(logPath, "supervisor: error from an earlier run in /tmp/\u00fcml\u00e4ut-p\u00e4th\n");
		writeFileSync(entrypoint, "process.exit(7);");
		const originalEntrypoint = process.argv[1]!;
		process.argv[1] = entrypoint;

		try {
			await expect(ensureInteractiveDaemonRunning(socketPath, { spawnCwd: dir })).rejects.toThrow(
				/exited during startup \(code 7\)\. The daemon wrote nothing to its log/,
			);
		} finally {
			process.argv[1] = originalEntrypoint;
			if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = originalAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("shutdownDaemonAndWait", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		await Promise.all(cleanups.splice(0).map((fn) => fn()));
	});

	it("returns true immediately when no daemon is running", async () => {
		expect(await shutdownDaemonAndWait(join(tmpdir(), "pa-launch-missing2.sock"))).toBe(true);
	});

	it("stops a running daemon and returns true", async () => {
		const daemon = await startFakeDaemon({ sessions: [{ id: "a", activeSessionId: "a", isStreaming: false }] });
		cleanups.push(daemon.close);
		expect(await shutdownDaemonAndWait(daemon.socketPath)).toBe(true);
	});

	it("accepts an exited daemon that leaves a stale socket behind", async () => {
		if (process.platform === "win32") {
			return;
		}

		const daemon = await startCrashingDaemon();
		cleanups.push(daemon.close);
		expect(await shutdownDaemonAndWait(daemon.socketPath, 100)).toBe(true);
		expect(existsSync(daemon.socketPath)).toBe(true);
	});
});
