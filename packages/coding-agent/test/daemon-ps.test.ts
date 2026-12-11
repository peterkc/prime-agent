import * as cp from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";
import { describe, expect, it, vi } from "vitest";
import {
	type DaemonInfo,
	discoverDaemons,
	evaluateShutdownQuietPeriod,
	findSharedSessionFolders,
	isWorkerSocketPath,
	persistedSessionDir,
	planReap,
	planShutdownAll,
	planShutdownConfirmation,
	runPs,
	runReap,
	runShutdownAll,
	verifyHelloSupervisorPid,
} from "../src/cli/daemon-ps.js";
import { formatDaemonListTable } from "../src/cli/daemon-ps-format.js";
import { APP_NAME, ENV_AGENT_DIR, ENV_SESSION_DIR, VERSION } from "../src/config.js";
import * as sessionLease from "../src/core/session-lease.js";
import { getProcessStartId } from "../src/core/session-lease.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import { DAEMON_PROTOCOL_INFO, DAEMON_SCHEMA_ID } from "../src/modes/daemon/daemon-protocol.js";

import { defaultDaemonSocketDir, ensureSharedDefaultDaemonSocketDir } from "../src/modes/daemon/daemon-socket.js";
import * as childProcess from "../src/utils/child-process.js";

vi.mock("node:child_process", { spy: true });
vi.mock("../src/core/session-lease.js", { spy: true });
vi.mock("../src/utils/child-process.js", { spy: true });

async function withPrivateSocketDir(run: (dir: string, root: string) => Promise<void>): Promise<void> {
	const root = mkdtempSync("/tmp/pa175-effects-");
	vi.stubEnv("TMPDIR", join(root, "é".repeat(60)));
	vi.stubEnv(ENV_AGENT_DIR, root);
	const dir = defaultDaemonSocketDir();
	const exitCode = process.exitCode;
	try {
		mkdirSync(dir, { mode: 0o700 });
		await run(dir, root);
	} finally {
		vi.mocked(sessionLease.getProcessStartId).mockReset();
		vi.mocked(childProcess.processIdExists).mockReset();
		vi.mocked(childProcess.isProcessAlive).mockReset();
		vi.mocked(childProcess.processGroupHasLiveMember).mockReset();
		vi.mocked(childProcess.signalProcessGroupIfHeld).mockReset();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		process.exitCode = exitCode;
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
}

function scanFixture(stdout = ""): ReturnType<typeof cp.spawnSync> {
	return { pid: 123, status: 0, signal: null, output: [], stderr: "", stdout };
}

// test-policy: allow conditional-or-disabled-test -- Unix socket files and modes are not used by Windows named pipes.
it.skipIf(process.platform === "win32").each(["unlink", "shutdown RPC"] as const)(
	"#175 reap refuses %s after its discovery probe",
	async (effect) =>
		withPrivateSocketDir(async (dir) => {
			const socketPath = join(dir, "repo.sock");
			const listener = createServer();
			try {
				await new Promise<void>((resolve, reject) => listener.listen(socketPath, resolve).once("error", reject));
				vi.spyOn(cp, "spawnSync").mockReturnValue(scanFixture());
				let attempts = 0;
				vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async () => {
					if (effect === "shutdown RPC" && ++attempts === 3) chmodSync(dir, 0o755);
					ensureSharedDefaultDaemonSocketDir(socketPath);
					if (effect === "unlink") {
						if (++attempts === 2) chmodSync(dir, 0o755);
						throw new Error("socket did not accept connection");
					}
				});
				vi.spyOn(DaemonClient.prototype, "waitForHello").mockResolvedValue({
					type: "daemon_hello",
					socketPath,
					protocol: DAEMON_PROTOCOL_INFO,
					appVersion: VERSION,
					schemaId: DAEMON_SCHEMA_ID,
					clientId: "test",
					serverCapabilities: [],
				});
				const request = vi.spyOn(DaemonClient.prototype, "request").mockResolvedValue({
					type: "response",
					command: "list",
					success: true,
					data: { sessions: [] },
				});
				const result = await runReap(true, false).catch((error: unknown) => error);
				expect(existsSync(socketPath)).toBe(true);
				expect(request.mock.calls.every(([command]) => command.type === "list")).toBe(true);
				expect(result).toBeInstanceOf(Error);
				expect(String(result)).toContain("0700 permissions");
			} finally {
				await new Promise<void>((resolve) => listener.close(() => resolve()));
			}
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket directories and signals are not used on Windows.
it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGKILL"] as const)(
	"#175 forced shutdown refuses residual %s after directory permission change",
	async (blocked) =>
		withPrivateSocketDir(async (dir) => {
			const socketPath = join(dir, "repo.sock");
			const pid = 23456;
			let scans = 0;
			vi.spyOn(cp, "spawnSync").mockImplementation((command) =>
				scanFixture(
					command === "ss" && ++scans >= 4
						? `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=${pid},fd=3))`
						: "",
				),
			);
			const { getProcessStartId: startId } =
				await vi.importActual<typeof sessionLease>("../src/core/session-lease.js");
			let permissionChanged = false;
			vi.spyOn(sessionLease, "getProcessStartId").mockImplementation((observedPid) => {
				if (observedPid !== pid) return startId(observedPid);
				if (blocked === "SIGTERM" && !permissionChanged) {
					permissionChanged = true;
					chmodSync(dir, 0o755);
				}
				return "residual-start";
			});
			const signal = vi.spyOn(process, "kill").mockImplementation((target, kind) => {
				if (target === pid && kind === "SIGTERM") {
					if (blocked === "SIGKILL") chmodSync(dir, 0o755);
					const now = Date.now();
					vi.spyOn(Date, "now")
						.mockReturnValueOnce(now)
						.mockReturnValueOnce(now + 1001);
				}
				return true;
			});
			const result = await runShutdownAll(true, true).catch((error: unknown) => error);
			expect(signal.mock.calls.filter(([target]) => target === pid)).toEqual(
				blocked === "SIGKILL" ? [[pid, "SIGTERM"]] : [],
			);
			expect(String(result)).toContain("0700 permissions");
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket modes and signals are not used on Windows.
it.skipIf(process.platform === "win32").each(["shutdown unreachable", "shutdown unresponsive", "reap"] as const)(
	"#175 %s refuses TERM when the shared socket directory becomes unsafe",
	async (action) =>
		withPrivateSocketDir(async (dir) => {
			const socketPath = join(dir, "repo.sock");
			const pid = 23456;
			vi.spyOn(cp, "spawnSync").mockImplementation((command) =>
				scanFixture(
					command === "ss"
						? `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=${pid},fd=3))`
						: "",
				),
			);
			let probes = 0;
			vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async () => {
				if (action === "shutdown unresponsive") {
					++probes;
					if (probes === 3) {
						vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5001);
					}
					if (probes === 4) {
						vi.mocked(Date.now).mockRestore();
						chmodSync(dir, 0o755);
					}
					return;
				}
				if (++probes === (action === "reap" ? 2 : 3)) chmodSync(dir, 0o755);
				throw new Error("ECONNREFUSED");
			});
			vi.spyOn(DaemonClient.prototype, "waitForHello").mockResolvedValue({
				type: "daemon_hello",
				socketPath,
				protocol: { ...DAEMON_PROTOCOL_INFO, version: 0 },
				appVersion: VERSION,
				clientId: "test",
				serverCapabilities: [],
			});
			vi.spyOn(DaemonClient.prototype, "request").mockResolvedValue({
				type: "response",
				command: "list",
				success: true,
				data: { sessions: [] },
			});
			vi.spyOn(childProcess, "isProcessAlive").mockImplementation((target) => target === process.pid);
			const signal = vi.spyOn(process, "kill").mockReturnValue(true);
			const result = await (action === "reap" ? runReap(true, true) : runShutdownAll(true, true)).catch(
				(error: unknown) => error,
			);
			expect(signal.mock.calls.filter(([target]) => target === pid)).toEqual([]);
			expect(String(result)).toContain("0700 permissions");
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket directories and process groups are not used on Windows.
it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGKILL"] as const)(
	"#175 forced shutdown preserves workers when %s is refused in a newly unsafe shared directory",
	async (blocked) =>
		withPrivateSocketDir(async (dir, root) => {
			const supervisorSocketPath = join(root, "custom.sock");
			const pid = 23456;
			const workerDir = join(root, "daemon-workers", "custom");
			mkdirSync(workerDir, { recursive: true });
			const descriptorPath = join(workerDir, "worker.json");
			writeFileSync(
				descriptorPath,
				JSON.stringify({
					version: 1,
					pid,
					workerId: "worker",
					processStartId: "worker-start",
					supervisorSocketPath,
					socketPath: join(dir, "worker-fixture.sock"),
					recoveryJournalPath: join(root, "journal"),
				}),
			);
			vi.spyOn(cp, "spawnSync").mockReturnValue(scanFixture());
			let probes = 0;
			vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async () => {
				if (++probes === 3 && blocked === "SIGTERM") chmodSync(dir, 0o755);
				throw new Error("supervisor not listening");
			});
			let running = true;
			vi.spyOn(childProcess, "processIdExists").mockImplementation((target) => target === process.pid);
			vi.spyOn(childProcess, "isProcessAlive").mockImplementation(
				(target) => target === process.pid || (target === pid && running),
			);
			vi.spyOn(childProcess, "processGroupHasLiveMember").mockReturnValue(false);
			const signal = vi.spyOn(childProcess, "signalProcessGroupIfHeld").mockImplementation((_pid, kind) => {
				if (blocked === "SIGKILL" && kind === "SIGTERM") {
					chmodSync(dir, 0o755);
					return true;
				}
				running = false;
				return true;
			});
			const result = await runShutdownAll(true, true).catch((error: unknown) => error);
			expect(signal.mock.calls).toEqual(blocked === "SIGKILL" ? [[pid, "SIGTERM"]] : []);
			expect(existsSync(descriptorPath)).toBe(true);
			expect(String(result)).toContain("0700 permissions");
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket files and directory modes are not used by Windows named pipes.
it.skipIf(process.platform === "win32").each(["ps", "reap", "force", "during probe", "empty dir"] as const)(
	"#175 %s refuses an unsafe shared directory without changing its listener",
	async (action) =>
		withPrivateSocketDir(async (dir) => {
			const socketPath = join(dir, "repo.sock");
			const server = createServer((socket) => socket.destroy());
			try {
				if (action !== "empty dir") {
					await new Promise<void>((resolve, reject) => server.listen(socketPath, resolve).once("error", reject));
				}
				if (action === "during probe") {
					const connect = DaemonClient.prototype.connect;
					vi.spyOn(DaemonClient.prototype, "connect").mockImplementationOnce(async function (
						this: DaemonClient,
						timeoutMs,
					) {
						chmodSync(dir, 0o755);
						await connect.call(this, timeoutMs);
					});
				} else chmodSync(dir, 0o755);
				vi.spyOn(cp, "spawnSync").mockReturnValue(
					scanFixture(
						action === "force"
							? `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=123,fd=3))`
							: "",
					),
				);
				const kill = vi.spyOn(process, "kill").mockReturnValue(true);
				const task = action === "reap" || action === "force" ? runReap(true, action === "force") : runPs(true);
				await expect(task).rejects.toThrow(/0700 permissions/);
				expect(existsSync(socketPath)).toBe(action !== "empty dir");
				expect(server.listening).toBe(action !== "empty dir");
				expect(kill).not.toHaveBeenCalled();
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		}),
);

describe("pi-dkwcu shared session folders", () => {
	it("reads a daemon's folder from its saved config, defaulting to its own agent folder, never the caller's variable", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "prime-saved-folder-")));
		try {
			vi.stubEnv(ENV_SESSION_DIR, join(root, "repo", "sessions"));
			function save(socketPath: string, config: object): void {
				const folder = join(
					root,
					"daemon-workers",
					createHash("sha256").update(socketPath).digest("hex").slice(0, 12),
				);
				mkdirSync(folder, { recursive: true });
				writeFileSync(
					join(folder, "supervisor-config"),
					JSON.stringify({ version: 1, socketPath, defaultSessionConfig: config }),
				);
			}
			save("/run/default.sock", { agentDir: join(root, "agent") });
			save("/run/repo.sock", { agentDir: join(root, "agent"), sessionDir: join(root, "repo", "sessions") });
			expect(persistedSessionDir(root, "/run/default.sock")).toBe(join(root, "agent", "sessions"));
			expect(persistedSessionDir(root, "/run/repo.sock")).toBe(join(root, "repo", "sessions"));
			expect(persistedSessionDir(root, "/run/unknown.sock")).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports reachable daemons that resolve to one folder, through a symlink too, and skips the rest", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "prime-shared-folder-")));
		try {
			const shared = join(root, "sessions");
			mkdirSync(shared);
			mkdirSync(join(root, "own"));
			symlinkSync(shared, join(root, "link"));
			const folders: Record<string, string | undefined> = {
				"default.sock": shared,
				"prime.sock": join(root, "link"),
				"repo.sock": join(root, "own"),
				"hung.sock": shared,
				"unknown.sock": undefined,
			};
			const daemons = [
				makeDaemon({ socketPath: "default.sock", status: "current", isDefault: true }),
				makeDaemon({ socketPath: "prime.sock", status: "stale" }),
				makeDaemon({ socketPath: "repo.sock", status: "current" }),
				makeDaemon({ socketPath: "hung.sock", status: "unreachable" }),
				makeDaemon({ socketPath: "unknown.sock", status: "current" }),
			];
			expect(findSharedSessionFolders(daemons, (socket) => folders[socket])).toEqual([
				{ sessionDir: shared, socketPaths: ["default.sock", "prime.sock"] },
			]);
			expect(findSharedSessionFolders(daemons.slice(2), (socket) => folders[socket])).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

it("shows repository roots and keeps the default marker with an empty root cell", () => {
	const table = formatDaemonListTable([
		makeDaemon({ socketPath: "repo.sock", status: "current", root: "/srv/beads" }),
		makeDaemon({ socketPath: "default.sock", status: "current", isDefault: true }),
		makeDaemon({ socketPath: "wide.sock", status: "current", root: "/srv/資料/🧪/e\u0301", pid: 456 }),
		makeDaemon({ socketPath: "control.sock", status: "current", root: "/srv/\n\u001b[2J\u009b31m" }),
	]);
	expect(table).toContain("/srv/beads");
	expect(table.split("\n")[2]!.slice(table.indexOf("root"), table.indexOf("pid")).trim()).toBe("");
	expect(table).toMatch(/default\.sock \*[\s\S]+\* default background service/);
	const lines = stripAnsi(table).split("\n");
	expect(lines).toHaveLength(7);
	expect(lines[4]).toContain("/srv/\\u000a\\u001b[2J\\u009b31m");
	expect(visibleWidth(lines[3]!.split("456")[0]!)).toBe(lines[0]!.indexOf("pid"));
});

it.each([
	[37, {}, undefined],
	[38, { root: "/srv/beads" }, "/srv/beads"],
	[38, { root: null }, undefined],
	[38, { root: 42 }, undefined],
	[38, { root: {} }, undefined],
] as const)("status-root schema %s metadata %j survives discovery and JSON", async (schemaRevision, metadata, root) => {
	const temp = mkdtempSync(join(tmpdir(), "prime-status-root-"));
	try {
		vi.stubEnv("TMPDIR", temp);
		vi.stubEnv(ENV_AGENT_DIR, temp);
		vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const socketPath = join(temp, "server.sock");
		vi.spyOn(cp, "spawnSync").mockReturnValue({
			pid: 123,
			status: 0,
			signal: null,
			output: [],
			stderr: "",
			stdout: `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=123,fd=3))`,
		});
		vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue();
		vi.spyOn(DaemonClient.prototype, "waitForHello").mockResolvedValue(
			JSON.parse(
				JSON.stringify({
					type: "daemon_hello",
					socketPath,
					protocol: DAEMON_PROTOCOL_INFO,
					appVersion: VERSION,
					schemaRevision,
					schemaId: schemaRevision === 37 ? "protocol-7-schema-37-mesh-notify" : DAEMON_SCHEMA_ID,
					clientId: "status",
					serverCapabilities: [],
					...metadata,
				}),
			),
		);
		vi.spyOn(DaemonClient.prototype, "request").mockResolvedValue({
			type: "response",
			command: "list",
			success: true,
			data: { sessions: [] },
		});
		vi.spyOn(DaemonClient.prototype, "close").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const daemons = await discoverDaemons();
		expect(daemons).toHaveLength(1);
		expect(daemons[0]).toMatchObject({ socketPath, pid: 123, sessionCount: 0 });
		expect(daemons[0]!.root).toBe(root);
		expect(Object.hasOwn(daemons[0]!, "root")).toBe(typeof root === "string");
		await runPs(true);
		expect(JSON.parse(log.mock.calls[0]![0])).toEqual(JSON.parse(JSON.stringify(daemons)));
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(temp, { recursive: true, force: true });
	}
});

it("recognizes Windows worker named pipes on every platform", () => {
	expect(isWorkerSocketPath("\\\\.\\pipe\\prime-agent-worker-98ed5cb228d2-5b1d3aeb91ee")).toBe(true);
	expect(isWorkerSocketPath("\\\\.\\pipe\\prime-agent-daemon")).toBe(false);
});

describe("evaluateShutdownQuietPeriod", () => {
	it("requires a full quiet period independently of the convergence window", () => {
		expect(evaluateShutdownQuietPeriod(10_500, 10_000)).toBe("waiting");
		expect(evaluateShutdownQuietPeriod(11_000, 10_000)).toBe("complete");
	});
});

describe("verifyHelloSupervisorPid", () => {
	it("accepts the hello pid only while its process identity still matches", () => {
		const processStartId = getProcessStartId(process.pid);
		expect(verifyHelloSupervisorPid(process.pid, processStartId)).toBe(process.pid);
		if (processStartId) {
			expect(verifyHelloSupervisorPid(process.pid, `${processStartId}-stale`)).toBeUndefined();
		}
	});
});

describe("planReap", () => {
	it("never touches the default daemon or daemons with live sessions", () => {
		const plan = planReap(
			[
				makeDaemon({ socketPath: "/tmp/default.sock", status: "stale", isDefault: true, sessionCount: 0, pid: 1 }),
				makeDaemon({ socketPath: "/tmp/busy.sock", status: "current", sessionCount: 3, pid: 2 }),
			],
			true,
		);
		expect(plan.map((action) => action.kind)).toEqual(["skip", "skip"]);
	});

	it("removes orphan files and stops reachable idle non-default daemons", () => {
		const plan = planReap(
			[
				makeDaemon({ socketPath: "/tmp/idle.sock", status: "current", sessionCount: 0, pid: 5 }),
				makeDaemon({ socketPath: "/tmp/orphan.sock", status: "orphan-file" }),
			],
			false,
		);
		expect(plan.map((action) => action.kind)).toEqual(["shutdown", "remove-file"]);
	});

	it("removes a stale default socket file", () => {
		const plan = planReap(
			[makeDaemon({ socketPath: "/tmp/default.sock", status: "orphan-file", isDefault: true })],
			true,
		);
		expect(plan[0]!.kind).toBe("remove-file");
	});

	it("only kills unreachable daemons with --force", () => {
		const daemon = makeDaemon({ socketPath: "/tmp/hung.sock", status: "unreachable", pid: 7 });
		const skipped = planReap([daemon], false)[0]!;
		expect(skipped.kind).toBe("skip");
		expect(skipped.kind === "skip" ? skipped.reason : "").toContain("prime-agent shutdown --force");
		expect(planReap([daemon], true)[0]!.kind).toBe("kill");
	});

	it("refuses to kill a pid that backs more than one discovered daemon", () => {
		const plan = planReap(
			[
				makeDaemon({ socketPath: "/tmp/listening.sock", status: "current", sessionCount: 4, pid: 99 }),
				makeDaemon({ socketPath: "/tmp/phantom.sock", status: "unreachable", pid: 99 }),
			],
			true,
		);
		const phantom = plan.find((action) => action.daemon.socketPath === "/tmp/phantom.sock");
		expect(phantom?.kind).toBe("skip");
		expect(phantom && phantom.kind === "skip" ? phantom.reason : "").toContain("also backs another daemon");
	});
});

describe("planShutdownAll", () => {
	it("targets every service when forced", () => {
		const plan = planShutdownAll(
			[
				makeDaemon({
					socketPath: "/tmp/default.sock",
					status: "current",
					isDefault: true,
					sessionCount: 0,
					pid: 1,
				}),
				makeDaemon({ socketPath: "/tmp/busy.sock", status: "current", sessionCount: 3, pid: 2 }),
				makeDaemon({ socketPath: "/tmp/hung.sock", status: "unreachable", pid: 7 }),
				makeDaemon({ socketPath: "/tmp/orphan.sock", status: "orphan-file" }),
			],
			true,
		);
		expect(plan.map((action) => action.kind)).toEqual(["shutdown", "shutdown", "kill", "remove-file"]);
	});

	it("never skips a service when forced", () => {
		const plan = planShutdownAll(
			[
				makeDaemon({ socketPath: "/tmp/a.sock", status: "stale", pid: 9 }),
				makeDaemon({ socketPath: "/tmp/b.sock", status: "unreachable", pid: 10 }),
			],
			true,
		);
		expect(plan.some((action) => action.kind === "skip")).toBe(false);
	});

	it("removes the socket file for an unreachable daemon with no pid", () => {
		const plan = planShutdownAll([makeDaemon({ socketPath: "/tmp/c.sock", status: "unreachable" })], false);
		expect(plan[0]!.kind).toBe("remove-file");
	});

	it("requires force for unreachable tracked workers", () => {
		const daemon = makeDaemon({
			socketPath: "/tmp/worker-only.sock",
			status: "unreachable",
			hasTrackedWorkers: true,
		});
		expect(planShutdownAll([daemon], false)[0]!.kind).toBe("skip");
		expect(planShutdownAll([daemon], true)[0]!.kind).toBe("remove-file");
	});
});

describe("planShutdownConfirmation", () => {
	it("never prompts when JSON output was requested", () => {
		expect(planShutdownConfirmation(1, true, false, true)).toBe("json-error");
	});

	it("prompts only for non-JSON shutdown at a TTY", () => {
		expect(planShutdownConfirmation(1, false, false, true)).toBe("prompt");
		expect(planShutdownConfirmation(1, false, false, false)).toBe("tty-error");
		expect(planShutdownConfirmation(1, true, true, true)).toBe("none");
		expect(planShutdownConfirmation(0, false, false, true)).toBe("none");
	});
});

function makeDaemon(options: Partial<DaemonInfo> & { socketPath: string; status: DaemonInfo["status"] }): DaemonInfo {
	return {
		isDefault: false,
		...options,
	};
}
