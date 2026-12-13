import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DaemonInfo, discoverDaemons } from "../src/cli/daemon-ps.js";
import { runRestart, runRestartReadiness } from "../src/cli/daemon-restart.js";
import type * as StopConfirm from "../src/cli/daemon-stop-confirm.js";
import { promptYesNo } from "../src/cli/daemon-stop-confirm.js";
import type * as Coordinator from "../src/cli/daemon-update-restart.js";
import {
	buildDaemonUpdateRestartReport,
	type DaemonUpdateRestartStatus,
	launchDaemonUpdateRestartCoordinator,
} from "../src/cli/daemon-update-restart.js";
import { ENV_AGENT_DIR, ENV_SESSION_DIR, getSessionDirEnvOverride, VERSION } from "../src/config.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import { DAEMON_PROTOCOL_INFO, type DaemonCommand, success } from "../src/modes/daemon/daemon-protocol.js";
import type * as Supervisor from "../src/modes/daemon/daemon-supervisor.js";
import { readPersistedDaemonFolders } from "../src/modes/daemon/daemon-supervisor.js";
import { DAEMON_WORKER_SUPERVISOR_SOCKET_ENV } from "../src/modes/daemon/daemon-worker-protocol.js";
import { createDeferred } from "./suite/scheduling.js";

vi.mock("../src/cli/daemon-ps.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/cli/daemon-ps.js")>()),
	discoverDaemons: vi.fn(),
}));
vi.mock("../src/cli/daemon-stop-confirm.js", async (importOriginal) => ({
	...(await importOriginal<typeof StopConfirm>()),
	promptYesNo: vi.fn(),
}));
vi.mock("../src/cli/daemon-update-restart.js", async (importOriginal) => ({
	...(await importOriginal<typeof Coordinator>()),
	launchDaemonUpdateRestartCoordinator: vi.fn(),
}));
vi.mock("../src/modes/daemon/daemon-supervisor.js", () => ({ readPersistedDaemonFolders: vi.fn() }));

const defaultPath = "/tmp/default.sock";
const workPath = "/tmp/work-123.sock";
const workNames = [workPath, "/tmp/./work-123.sock", "work-123.sock", "work-123", "work"];
const invalidArguments = [["work", "--daemon-socket", defaultPath], ["--unknown"]];
const confirmations = [
	["prompt", "complete"],
	["declined", "declined"],
	["failed", "error"],
	["json-error", "refused"],
	["tty-error", "refused"],
	["force", "complete"],
	["empty", "empty"],
] as const;
const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const daemon = (socketPath: string, status: DaemonInfo["status"] = "current"): DaemonInfo => ({
	socketPath,
	status,
	isDefault: socketPath === defaultPath,
	sessionCount: 2,
});
const complete: DaemonUpdateRestartStatus = {
	version: 1,
	requestId: "request",
	socketPath: defaultPath,
	phase: "complete",
	coordinator: { pid: 42 },
	counts: { total: 2, restored: 2, resumed: 1, failed: 0 },
	startedAt: "now",
	updatedAt: "now",
};
const discover = vi.mocked(discoverDaemons);
const launch = vi.mocked(launchDaemonUpdateRestartCoordinator);
const prompt = vi.mocked(promptYesNo);
const calledPaths = () => launch.mock.calls.map(([options]) => options.socketPath);
const runId = /^[a-f0-9-]{36}$/;
const runStart = { event: "run-start", cwd: process.cwd(), binary: process.execPath, version: VERSION };
let logPath: string;

function readRestartLog(): Record<string, unknown>[] {
	return readFileSync(logPath, "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
}

function expectRestartLog(entries: readonly object[]): void {
	const log = readRestartLog();
	const run = log[0]?.run;
	expect(run).toMatch(runId);
	expect(log).toEqual(
		[runStart, ...entries].map((entry) => ({ time: expect.stringMatching(/^\d{4}-.*Z$/), run, ...entry })),
	);
}

describe("daemon restart", () => {
	let agentDir: string;
	beforeEach(() => {
		vi.resetAllMocks();
		agentDir = mkdtempSync(join(tmpdir(), "pp-restart-log-"));
		logPath = join(agentDir, "logs", "restart.jsonl");
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubEnv(DAEMON_WORKER_SUPERVISOR_SOCKET_ENV, "");
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		process.exitCode = undefined;
		discover.mockResolvedValue([daemon(defaultPath), daemon(workPath)]);
		launch.mockResolvedValue(complete);
		vi.mocked(readPersistedDaemonFolders).mockReturnValue({ cwd: process.cwd(), agentDir: process.cwd() });
		prompt.mockResolvedValue(true);
		readinessDaemon(false);
	});
	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
		process.exitCode = undefined;
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdin, "isTTY");
	});
	function readinessDaemon(capable: boolean, sessions: unknown[] = [], blockerIds?: string[], unknown: string[] = []) {
		const request = vi.fn(async (input: DaemonCommand) =>
			success(input.id, input.type, {
				sampledAt: "2026-01-01T00:00:00.000Z",
				horizonMinutes: input.type === "restart_readiness" ? input.horizonMinutes : 15,
				sessions,
				unknown,
				...(blockerIds === undefined ? {} : { blockerIds }),
			}),
		);
		vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async function (this: DaemonClient) {
			Object.assign(this, {
				socket: { destroyed: false, destroy: vi.fn(), end: vi.fn() },
				requestWire: request,
				helloMessage: {
					protocol: DAEMON_PROTOCOL_INFO,
					schemaRevision: blockerIds ? 44 : capable ? 43 : 42,
					serverCapabilities: blockerIds
						? ["restart_readiness", "restart_policy"]
						: capable
							? ["restart_readiness"]
							: [],
				},
			});
		});
		return request;
	}

	it.each(["legacy", "guarded", "unknown"] as const)(
		"pi-hpdal handles a failed readiness probe from a %s daemon",
		async (kind) => {
			const wire = readinessDaemon(true, [], kind === "legacy" ? undefined : []);
			if (kind === "unknown") vi.mocked(DaemonClient.prototype.connect).mockRejectedValueOnce(new Error("no hello"));
			else wire.mockRejectedValueOnce(new Error("readiness failed"));
			await runRestart(["default"]);
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("restart readiness is unknown"));
			expect(prompt).toHaveBeenCalledOnce();
			expect(launch).toHaveBeenCalledOnce();
			const options = launch.mock.calls[0]?.[0];
			if (kind === "legacy") expect(options).not.toHaveProperty("restartPolicy");
			else expect(options?.restartPolicy).toEqual({ horizonMinutes: 15, confirmed: [] });
		},
	);

	it.each([true, false])(
		"#178 printed recovery command selects the same daemon (successor: %s)",
		async (successor) => {
			const report = buildDaemonUpdateRestartReport({
				...complete,
				phase: "failed",
				socketPath: workPath,
				counts: { total: 2, restored: 1, resumed: 0, failed: 1 },
				recoveryDisposition: "retryable",
				...(successor ? { successor: { pid: 42 } } : {}),
			});
			const guidance = report.warnings.join("\n");
			const command = guidance.match(/`prime-agent ([^`]+)`/)?.[1];
			expect(command).toBeDefined();
			const [subcommand, ...args] = command!.split(" ");
			expect(subcommand).toBe("restart");
			await runRestart(args);
			expect(calledPaths()).toEqual([workPath]);
			expect(launch.mock.calls[0]?.[0]).not.toHaveProperty("restartPolicy");
		},
	);

	it.each(["retryable", "unknown", "archived"] as const)(
		"#178 restart guidance follows %s checkpoint",
		async (recoveryDisposition) => {
			launch.mockResolvedValue({
				...complete,
				phase: "failed",
				counts: { total: 1, restored: 0, resumed: 0, failed: 1 },
				failures: [{ sessionFile: "/tmp/session.jsonl", message: "restore failed" }],
				recoveryDisposition,
			});
			await runRestart(["--force", "--daemon-socket", workPath]);
			const errors = vi.mocked(console.error).mock.calls.flat().join("\n");
			if (recoveryDisposition === "retryable") expect(errors).toContain("prime-agent restart --force");
			else expect(errors).not.toContain("prime-agent restart --force");
		},
	);

	it("#178 reports archived recovery on a successful restart", async () => {
		const warning = "Recovery manifest kept for inspection at /tmp/example.json.2026-12-10";
		launch.mockResolvedValue({ ...complete, warnings: [warning] } as DaemonUpdateRestartStatus);
		await runRestart(["--force", "--daemon-socket", workPath]);
		expect(console.error).toHaveBeenCalledWith(warning);
		expect(process.exitCode).toBeUndefined();
	});

	it("pi-hpdal restarts a ready daemon without prompting", async () => {
		const wire = readinessDaemon(true, [], []);
		await runRestart(["default"]);
		expect(wire.mock.calls[0]?.[0]).toEqual({ type: "restart_readiness", horizonMinutes: 15, includeBlockers: true });
		expect(prompt).not.toHaveBeenCalled();
		expect(launch).toHaveBeenCalledWith(
			expect.objectContaining({ restartPolicy: { horizonMinutes: 15, confirmed: [] } }),
		);
		expect(readRestartLog().at(-1)).toMatchObject({ event: "run-end", outcome: "complete" });
	});

	it.each([false, true])(
		"pi-hpdal lists busy, waiting and unknown blockers before confirmation (confirm: %s)",
		async (accepted) => {
			const blockerIds = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
			const wire = readinessDaemon(
				true,
				[
					{
						sessionId: "review-session",
						busyReasons: ["running tools"],
						waitingOnUser: ["questionnaire"],
						children: [],
						dueJobs: [],
					},
				],
				blockerIds,
				["passive schedules unavailable"],
			);
			prompt.mockImplementation(async () => {
				const output = vi.mocked(console.log).mock.calls.flat().join("\n");
				for (const reason of ["running tools", "waiting on user (questionnaire)", "passive schedules unavailable"])
					expect(output).toContain(reason);
				expect(launch).not.toHaveBeenCalled();
				expect(wire.mock.calls.map(([command]) => command.type)).toEqual(["restart_readiness"]);
				return accepted;
			});
			await runRestart(["default"]);
			if (accepted)
				expect(launch).toHaveBeenCalledWith(
					expect.objectContaining({ restartPolicy: { horizonMinutes: 15, confirmed: blockerIds } }),
				);
			else expect(launch).not.toHaveBeenCalled();
		},
	);

	it.each(["queued", "running"] as const)(
		"pi-hpdal lists a session with only a %s child as not ready",
		async (status) => {
			readinessDaemon(
				true,
				[
					{
						sessionId: "parent",
						busyReasons: [],
						waitingOnUser: [],
						children: [{ id: "child", status }],
						dueJobs: [],
					},
				],
				["a".repeat(64)],
			);
			let outputAtPrompt: string[] = [];
			prompt.mockImplementation(async () => {
				outputAtPrompt = vi.mocked(console.log).mock.calls.flat();
				return false;
			});
			await runRestart(["default"]);
			expect(prompt).toHaveBeenCalledOnce();
			expect(outputAtPrompt).toContain(`default: parent: children: child (${status})`);
			expect(outputAtPrompt).toContainEqual(expect.stringContaining("0 ready, 1 not ready, 0 unknown"));
			expect(launch).not.toHaveBeenCalled();
		},
	);

	it("pi-hpdal refuses a ready non-interactive restart unless forced, and force skips the check", async () => {
		Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
		const wire = readinessDaemon(true, [], []);
		await runRestart(["default"]);
		expect(process.exitCode).toBe(1);
		expect(launch).not.toHaveBeenCalled();
		expect(wire).toHaveBeenCalledOnce();
		await runRestart(["default", "--force"]);
		expect(wire).toHaveBeenCalledOnce();
		expect(launch).toHaveBeenCalledOnce();
		expect(launch.mock.calls[0]?.[0]).not.toHaveProperty("restartPolicy");
	});

	it("pi-hpdal reports unavailable readiness and confirms before restarting an old daemon", async () => {
		const wire = readinessDaemon(false);
		prompt.mockImplementation(async () => {
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("restart readiness is unavailable"));
			expect(launch).not.toHaveBeenCalled();
			return true;
		});
		await runRestart(["default"]);
		expect(prompt).toHaveBeenCalledOnce();
		expect(wire).not.toHaveBeenCalled();
		expect(launch).toHaveBeenCalledOnce();
		expect(launch.mock.calls[0]?.[0]).not.toHaveProperty("restartPolicy");
	});

	it("pi-hpdal stops a multi-daemon restart at the first prepare refusal and logs it", async () => {
		readinessDaemon(true, [], []);
		launch.mockResolvedValueOnce({
			...complete,
			phase: "failed",
			message: "Restart refused: unconfirmed new dialog",
		});
		await runRestart([]);
		expect(calledPaths()).toEqual([defaultPath]);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("unconfirmed new dialog"));
		expect(process.exitCode).toBe(1);
		expect(readRestartLog().map(({ event }) => event)).toEqual([
			"run-start",
			"target-start",
			"target-result",
			"run-end",
		]);
		expect(readRestartLog().at(-1)).toMatchObject({ event: "run-end", outcome: "stopped" });
	});

	it("pi-hpdal reports an idle session with a completed child as ready and writes no restart files", async () => {
		readinessDaemon(true, [
			{
				sessionId: "idle-session",
				busyReasons: [],
				waitingOnUser: [],
				children: [{ id: "child", status: "done" }],
				dueJobs: [],
			},
		]);
		await runRestartReadiness(["--check", "--daemon-socket", defaultPath]);
		expect(console.log).toHaveBeenNthCalledWith(1, "default: idle-session: ready; children: child (done)");
		expect(console.log).toHaveBeenNthCalledWith(2, expect.stringContaining("1 ready, 0 not ready, 0 unknown"));
		expect(process.exitCode).toBeUndefined();
		expect(launch).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
		expect(existsSync(logPath)).toBe(false);
		expect(existsSync(join(agentDir, "update-restarts"))).toBe(false);
	});

	it("pi-hpdal keeps readiness output on one line per session despite terminal controls", async () => {
		readinessDaemon(true, [
			{
				sessionId: "active-session",
				sessionName: "review\n\u001B[2Jsession",
				busyReasons: [],
				waitingOnUser: [],
				children: [],
				dueJobs: [],
			},
		]);
		discover.mockResolvedValue([daemon("/tmp/work\n\u001B[2Jdaemon.sock")]);
		await runRestartReadiness(["--check"]);
		expect(vi.mocked(console.log).mock.calls).toEqual([
			["work daemon: review session: ready"],
			["work daemon: 1 ready, 0 not ready, 0 unknown (sampled 2026-01-01T00:00:00.000Z; horizon 15 min)"],
		]);
	});

	it("reports each selected daemon by name in JSON without requiring force", async () => {
		const wire = readinessDaemon(true);
		const suffixOnly = "/tmp/-123.sock";
		discover.mockResolvedValue([daemon(defaultPath), daemon(workPath), daemon(suffixOnly)]);
		await runRestartReadiness(["--check", "work", "default", suffixOnly, "--horizon", "30", "--json"]);
		expect(wire.mock.calls.map(([input]) => input)).toEqual(
			Array(3).fill({ type: "restart_readiness", horizonMinutes: 30 }),
		);
		const output = vi.mocked(console.log).mock.calls;
		expect(output).toHaveLength(1);
		expect(JSON.parse(output[0]![0])).toEqual([
			{
				name: "work",
				socketPath: workPath,
				sampledAt: "2026-01-01T00:00:00.000Z",
				horizonMinutes: 30,
				sessions: [],
				unknown: [],
			},
			{
				name: "default",
				socketPath: defaultPath,
				sampledAt: "2026-01-01T00:00:00.000Z",
				horizonMinutes: 30,
				sessions: [],
				unknown: [],
			},
			{
				name: "",
				socketPath: suffixOnly,
				sampledAt: "2026-01-01T00:00:00.000Z",
				horizonMinutes: 30,
				sessions: [],
				unknown: [],
			},
		]);
		expect(process.exitCode).toBeUndefined();
	});

	it.each(["text", "json"] as const)("pi-hpdal shows unprobed daemons as unknown in %s output", async (format) => {
		const wire = readinessDaemon(true);
		discover.mockResolvedValue([
			daemon(defaultPath),
			daemon(workPath, "unreachable"),
			daemon("/tmp/orphan.sock", "orphan-file"),
		]);
		await runRestartReadiness(format === "json" ? ["--check", "--json"] : ["--check"]);
		expect(wire).toHaveBeenCalledOnce();
		expect(process.exitCode).toBeUndefined();
		if (format === "json") {
			const output = vi.mocked(console.log).mock.calls;
			expect(output).toHaveLength(1);
			expect(JSON.parse(output[0]![0])).toMatchObject([
				{ name: "default", sessions: [] },
				{ name: "work", socketPath: workPath, status: "unknown", reason: "unreachable" },
				{ name: "orphan", socketPath: "/tmp/orphan.sock", status: "unknown", reason: "orphan-file" },
			]);
		} else {
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("work: unknown (unreachable"));
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("orphan: unknown (orphan-file"));
		}
	});

	it("pi-hpdal prints unknown entries and fails if no discovered daemon can be checked", async () => {
		const wire = readinessDaemon(true);
		discover.mockResolvedValue([daemon(workPath, "unreachable")]);
		await runRestartReadiness(["--check", "--json"]);
		expect(wire).not.toHaveBeenCalled();
		const output = vi.mocked(console.log).mock.calls;
		expect(output).toHaveLength(1);
		expect(JSON.parse(output[0]![0])).toMatchObject([{ name: "work", status: "unknown" }]);
		expect(process.exitCode).toBe(1);
	});

	it("pi-hpdal tells the operator when an old daemon lacks readiness", async () => {
		const wire = readinessDaemon(false);
		await runRestartReadiness(["--check", "default"]);
		expect(wire).not.toHaveBeenCalled();
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining("Restart readiness is unavailable on default"),
		);
		expect(console.log).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});

	it.each(
		[["--horizon"], ["--horizon", "-1"], ["--horizon", "2e3"], ["--horizon", "4", "--horizon", "5"], ["--force"]].map(
			(args) => [args],
		),
	)("pi-hpdal refuses invalid check options %j without discovery", async (args) => {
		await runRestartReadiness(["--check", ...args]);
		expect(discover).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});

	it.each([
		["valid", true, "/saved/sessions"],
		["no-session-dir", true, ""],
		["missing-file", false, "/caller/sessions"],
		["invalid-file", false, "/caller/sessions"],
		["wrong-socket", false, "/caller/sessions"],
		["missing-cwd", false, "/saved/sessions"],
		["missing-folder", false, "/saved/sessions"],
		["not-folder", false, "/saved/sessions"],
		["throws-absent", true, "/saved/sessions"],
		["throws-empty", true, "/saved/sessions"],
		["throws-set", true, "/saved/sessions"],
	])("preserves folders and caller state: %s", async (kind, useSavedCwd, expected) => {
		const actual = await vi.importActual<typeof Supervisor>("../src/modes/daemon/daemon-supervisor.js");
		const agentDir = mkdtempSync(join(tmpdir(), "pp-restart-folder-"));
		const original = kind === "throws-absent" ? undefined : kind === "throws-empty" ? "" : "/caller/sessions";
		const inheritedOverride = original === undefined ? "/legacy/sessions" : original || undefined;
		vi.stubEnv("PRIME_AGENT_CODING_AGENT_DIR", agentDir);
		vi.stubEnv(ENV_SESSION_DIR, original);
		vi.stubEnv("PRIME_AGENT_CODING_AGENT_SESSION_DIR", "/legacy/sessions");
		try {
			const key = createHash("sha256").update(workPath).digest("hex").slice(0, 12);
			const descriptorDir = join(agentDir, "daemon-workers", key);
			mkdirSync(descriptorDir, { recursive: true });
			const configPath = join(descriptorDir, "supervisor-config");
			const alternateCwds: Record<string, string | undefined> = {
				"missing-cwd": undefined,
				"missing-folder": join(agentDir, "missing"),
				"not-folder": configPath,
			};
			const cwd = kind in alternateCwds ? alternateCwds[kind] : agentDir;
			const savedSessionDir = kind === "no-session-dir" ? undefined : "/saved/sessions";
			const config = {
				version: 1,
				socketPath: kind === "wrong-socket" ? "/other.sock" : workPath,
				defaultSessionConfig: { cwd, agentDir, sessionDir: savedSessionDir },
			};
			if (kind !== "missing-file") writeFileSync(configPath, kind === "invalid-file" ? "{" : JSON.stringify(config));
			vi.mocked(readPersistedDaemonFolders).mockImplementation(actual.readPersistedDaemonFolders);
			const seen: unknown[] = [];
			launch.mockImplementation(async ({ cwd: launchedCwd, socketPath }) => {
				const current = process.env[ENV_SESSION_DIR];
				seen.push([launchedCwd, current, getSessionDirEnvOverride()]);
				if (kind.startsWith("throws-") && socketPath === workPath) throw new Error("launch failed");
				return complete;
			});
			await runRestart(["work", "default", "--force"]);
			expect(seen).toEqual([
				[useSavedCwd ? agentDir : process.cwd(), expected, expected || undefined],
				...(kind.startsWith("throws-") ? [] : [[process.cwd(), original, inheritedOverride]]),
			]);
			expect(process.env[ENV_SESSION_DIR]).toBe(original);
			expect(process.exitCode).toBe(kind.startsWith("throws-") ? 1 : undefined);
			const warning = `work: saved default folder is unavailable; using ${process.cwd()}.`;
			expect(vi.mocked(console.error).mock.calls.some(([message]) => message === warning)).toBe(!useSavedCwd);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
	it.each(["existing", "missing", "file"])(
		"uses the reported root as a missing saved folder fallback when it is a directory: %s",
		async (kind) => {
			const root = join(agentDir, "reported-root");
			if (kind === "existing") mkdirSync(root);
			if (kind === "file") writeFileSync(root, "not a directory");
			discover.mockResolvedValue([{ ...daemon(workPath), root }]);
			vi.mocked(readPersistedDaemonFolders).mockReturnValue(undefined);

			await runRestart(["work", "--force"]);

			expect(launch).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ cwd: kind === "existing" ? root : process.cwd() }),
			);
		},
	);
	it.each<[string[], string[]]>([
		...workNames.map((name): [string[], string[]] => [[name], [workPath]]),
		[["default"], [defaultPath]],
		[["--daemon-socket", workPath], [workPath]],
		[[], [defaultPath, workPath]],
		[["work", "work-123.sock"], [workPath]],
	])("resolves targets %j to %j", async (args, paths) => {
		discover.mockResolvedValue([
			daemon(defaultPath),
			{ ...daemon(workPath, "stale"), sessionCount: 1 },
			daemon("/tmp/down.sock", "unreachable"),
			daemon("/tmp/orphan.sock", "orphan-file"),
		]);
		await runRestart([...args, "--force"]);
		expect(calledPaths()).toEqual(paths);
		if (paths.includes(workPath)) expect(console.log).toHaveBeenCalledWith(`work: ${workPath} (1 session)`);
	});
	it.each(["unknown", "work"])("rejects unknown or ambiguous %s before any restart", async (name) => {
		discover.mockResolvedValue([daemon(workPath), daemon("/tmp/work-456.sock")]);
		await runRestart(["work-123", name, "--force"]);
		expect(process.exitCode).toBe(1);
		expect(launch).not.toHaveBeenCalled();
		const errors = vi.mocked(console.error).mock.calls.flat().join("\n");
		for (const text of [name, "work", workPath, "/tmp/work-456.sock"]) expect(errors).toContain(text);
		if (name === "unknown") expect(errors).toContain("No reachable daemon matches: unknown");
		expectRestartLog([{ event: "run-end", outcome: "refused" }]);
	});
	it.each(invalidArguments)("rejects invalid arguments %j after logging run-start", async (...args) => {
		const first = args[0];
		Object.defineProperty(args, 0, {
			get: () => {
				expect(readRestartLog()[0]).toMatchObject(runStart);
				return first;
			},
		});
		args.push("--force", "--json");
		await runRestart(args);
		expect(process.exitCode).toBe(1);
		expect(launch).not.toHaveBeenCalled();
		expect(console.log).toHaveBeenCalledExactlyOnceWith("[]");
		expectRestartLog([{ event: "run-end", outcome: "refused" }]);
	});
	it("restarts the caller daemon last and waits for each coordinator", async () => {
		vi.stubEnv(DAEMON_WORKER_SUPERVISOR_SOCKET_ENV, defaultPath.replace(/\/([^/]*)$/, "/./$1"));
		const first = createDeferred<DaemonUpdateRestartStatus>();
		const started = createDeferred();
		launch.mockImplementationOnce(() => {
			started.resolve();
			return first.promise;
		});
		const running = runRestart(["default", "work", "--force"]);
		await started.promise;
		expect(calledPaths()).toEqual([workPath]);
		first.resolve(complete);
		await running;
		expect(calledPaths()).toEqual([workPath, defaultPath]);
	});
	it.each(confirmations)("confirms restart: %s", async (kind, outcome) => {
		Object.defineProperty(process.stdin, "isTTY", { value: kind !== "tty-error", configurable: true });
		if (kind === "empty") discover.mockResolvedValue([]);
		prompt.mockImplementation(async () => {
			expect(console.log).toHaveBeenCalledWith(`default: ${defaultPath} (2 sessions)`);
			expect(launch).not.toHaveBeenCalled();
			if (kind === "failed") throw new Error("confirmation failed");
			return kind !== "declined";
		});
		await runRestart(kind === "json-error" ? ["--json"] : kind === "force" ? ["--force"] : []);
		expect(prompt).toHaveBeenCalledTimes(["prompt", "declined", "failed"].includes(kind) ? 1 : 0);
		expect(calledPaths()).toEqual(["prompt", "force"].includes(kind) ? [defaultPath, workPath] : []);
		expect(process.exitCode).toBe(["failed", "json-error", "tty-error"].includes(kind) ? 1 : undefined);
		if (kind === "json-error") expect(console.log).toHaveBeenCalledExactlyOnceWith("[]");
		if (outcome !== "complete") expectRestartLog([{ event: "run-end", outcome }]);
	});
	it("completes a restart and warns once when the log folder cannot be written", async () => {
		writeFileSync(join(agentDir, "logs"), "blocks log directory creation");

		await runRestart(["--force"]);

		expect(calledPaths()).toEqual([defaultPath, workPath]);
		expect(process.exitCode).toBeUndefined();
		expect(vi.mocked(console.error).mock.calls.flat()).toEqual([
			expect.stringContaining(`could not write restart log at ${logPath}`),
		]);
	});
	it.each([
		["failed", "failed", 0, "coordinator-failed", 1],
		["throws", "failed", 0, "launch-error", 1],
		["skipped", "skipped", 0, "skipped", undefined],
		["complete-with-failures", "complete", 1, "restore-failed", 1],
	] as const)("reports %s and stops before a later daemon on failure", async (kind, phase, failed, code, exitCode) => {
		const thirdPath = "/tmp/later.sock";
		const root = agentDir;
		discover.mockResolvedValue([daemon(defaultPath), { ...daemon(workPath), root }, daemon(thirdPath)]);
		const json = kind === "failed";
		const stop = exitCode === 1;
		const fixtureSecret = "s3cr3t-value";
		const message = `restart failed: ${fixtureSecret}`;
		const failures = [{ sessionFile: "/session.jsonl", message: `restore failed: ${fixtureSecret}` }];
		const counts =
			kind === "throws" ? { total: 0, restored: 0, resumed: 0, failed: 0 } : { ...complete.counts, failed };
		const print = json ? console.error : console.log;
		const starts: object[] = [];
		function expectPreLaunch(name: string, socket: string, reportedRoot: string | null, statusFile?: string) {
			const log = readRestartLog();
			const run = log[0]?.run;
			expect(run).toMatch(runId);
			if (!statusFile) throw new Error("Missing planned status path");
			expect(dirname(statusFile)).toBe(join(agentDir, "update-restarts"));
			expect(basename(statusFile)).toMatch(/^[a-f0-9]{16}-[a-f0-9-]{36}\.json$/);
			const entry = { event: "target-start", daemon: name, socket, root: reportedRoot, statusFile };
			expect(log.at(-1)).toEqual({ time: expect.stringMatching(/^\d{4}-.*Z$/), run, ...entry });
			const fields = [String(run), name, socket, reportedRoot ?? "(none)", statusFile];
			expect(vi.mocked(print).mock.calls.some(([line]) => fields.every((field) => line.includes(field)))).toBe(true);
			starts.push(entry);
		}
		launch
			.mockImplementationOnce(async ({ statusPath }) => {
				expectPreLaunch("default", defaultPath, null, statusPath);
				return complete;
			})
			.mockImplementationOnce(async ({ statusPath }) => {
				expectPreLaunch("work", workPath, root, statusPath);
				if (kind === "throws") throw new Error(message);
				return {
					...complete,
					phase,
					counts,
					failures,
					message,
					...(kind === "failed" || failed ? { recoveryDisposition: "retryable" as const } : {}),
				};
			})
			.mockImplementationOnce(async ({ statusPath }) => {
				expectPreLaunch("later", thirdPath, null, statusPath);
				return complete;
			});

		await runRestart(json ? ["--force", "--json"] : ["--force"]);

		expect(calledPaths()).toEqual(stop ? [defaultPath, workPath] : [defaultPath, workPath, thirdPath]);
		expect(process.exitCode).toBe(exitCode);
		const errors = vi.mocked(console.error).mock.calls.flat().join("\n");
		if (stop) {
			const statusPath = launch.mock.calls[1]?.[0].statusPath;
			expect(errors).toContain(`status file: ${statusPath}`);
			if (kind !== "throws") {
				expect(errors).toContain(failures[0].sessionFile);
				expect(errors).toContain("prime-agent restart --force --daemon-socket");
			}
		}
		if (json) {
			expect(console.log).toHaveBeenCalledTimes(1);
			expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])).toEqual([
				{ name: "default", socketPath: defaultPath, phase: "complete", counts: complete.counts },
				{
					name: "work",
					socketPath: workPath,
					phase,
					counts,
					failures,
					message,
					...(kind === "failed" || failed ? { recoveryDisposition: "retryable" } : {}),
				},
			]);
			expect(console.error).toHaveBeenCalledWith(`later: ${thirdPath} (2 sessions)`);
		} else {
			const text = kind === "throws" ? `failed: ${message}` : kind === "skipped" ? "not running" : "restarted";
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`work: ${text}`));
		}
		expectRestartLog([
			starts[0],
			{ event: "target-result", daemon: "default", phase: "complete", ...complete.counts, code: "ok" },
			starts[1],
			{ event: "target-result", daemon: "work", phase, ...counts, code },
			...(stop
				? []
				: [
						starts[2],
						{ event: "target-result", daemon: "later", phase: "complete", ...complete.counts, code: "ok" },
					]),
			{ event: "run-end", outcome: stop ? "stopped" : "complete" },
		]);
		expect(readFileSync(logPath, "utf8")).not.toContain(fixtureSecret);
	});
});
