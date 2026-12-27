import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import type * as NodeFs from "node:fs";
import {
	accessSync,
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { PassThrough } from "node:stream";
import lockfile from "proper-lockfile";
import { expect, it, type MockInstance, vi } from "vitest";
import { repositorySocketPath } from "../src/cli/repository-daemon.js";
import { getDaemonLogPath } from "../src/config.js";
import { getProcessStartId } from "../src/core/session-lease.js";
import { DaemonClient, getDaemonSocketCloseReason } from "../src/modes/daemon/daemon-client.js";
import { direnvLookup } from "../src/modes/daemon/daemon-environment.js";
import { type DaemonSocketPathLease, defaultDaemonSocketDir } from "../src/modes/daemon/daemon-socket.js";
import { DaemonSupervisor } from "../src/modes/daemon/daemon-supervisor.js";
import * as supervisorOwnership from "../src/modes/daemon/daemon-supervisor-ownership.js";
import {
	acquireDaemonShutdownAdmission,
	acquireDaemonSupervisorOwnership,
} from "../src/modes/daemon/daemon-supervisor-ownership.js";
import type { DaemonWorkerDescriptor } from "../src/modes/daemon/daemon-worker-protocol.js";
import * as childProcesses from "../src/utils/child-process.js";
import { createDeferred } from "./suite/scheduling.js";

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof NodeFs>();
	return { ...fs, accessSync: vi.fn(fs.accessSync) };
});

const spawnActual = childProcesses.spawnHidden;
const defaultInstallFolders = direnvLookup.installFolders;

const signals: NodeJS.Signals[] =
	process.platform === "win32" ? ["SIGTERM", "SIGINT"] : ["SIGTERM", "SIGINT", "SIGHUP"];
const protectedNames = [
	"HOME",
	"TMPDIR",
	"TMP",
	"TEMP",
	"PRIME_AGENT_CODING_AGENT_DIR",
	"PRIME_AGENT_SESSION_DIR",
	"PRIME_AGENT_CODING_AGENT_SESSION_DIR",
	"PRIME_AGENT_INTERNAL_FIXTURE",
	"RLM_FIXTURE",
	"PRIME_AGENT_DIRENV",
];
const tracked = {
	DIRENV_DIR: "new-dir",
	DIRENV_FILE: "new-file",
	DIRENV_DIFF: "new-diff",
	DIRENV_WATCHES: "new-watches",
};
const fake = `
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(DIRENV_|CALLER_ONLY|FIXTURE_|PWD$)/.test(name)));
const pgid = process.platform === "win32" ? null : Number(execFileSync("ps", ["-p", String(process.pid), "-o", "pgid="], {encoding: "utf8"}).trim());
fs.appendFileSync("calls", JSON.stringify({args, env, pid: process.pid, pgid, cwd: process.cwd()}) + "\\n");
process.stdout.write(fs.readFileSync(args[0]));
process.exitCode = fs.existsSync(args[0] + "-fails") ? 1 : 0;
`;
interface Fixture {
	bin: string;
	executable: string;
	installFolders: string[];
	candidates: string[];
	root: string;
	socket: string;
	log(): string;
	start(): Promise<void>;
	create(launchEnv?: Record<string, string>): Promise<NodeJS.ProcessEnv>;
	internals: {
		socketLease: DaemonSocketPathLease;
		ready: Promise<void>;
		ownership: Awaited<ReturnType<typeof acquireDaemonSupervisorOwnership>>;
		markReady(): void;
		seedRosterLedger(): Promise<void>;
		connectWorker(worker: object): Promise<void>;
		preparedSocket: boolean;
		assertSocketLeaseHeld(): void;
		assertSupervisorServing(): void;
		mesh?: { stop(): Promise<void>; disconnect(worker: object): void };
		listen(): Promise<void>;
		catalog: { stop(): Promise<void> };
		idleEvictionSweep?: Promise<void>;
		cleanupSupervisorResources(): Promise<void>;
		shutdown(exitCode: number, fate: { kind: "handoff"; relaunch?: true } | { kind: "archive" }): Promise<never>;
		shutdownPromise?: Promise<never>;
		startedAt: number;
		updateRestartPhase?: "prepared";
		loadWorkerDescriptors(): void;
		adoptOrRecoverWorker(worker: object): Promise<void>;
		workers: Map<
			string,
			{
				descriptor: { pid: number; lifecycle: string };
				launchEnv: NodeJS.ProcessEnv;
				client?: {
					request(command: { type: "shutdown" }, timeout: number): Promise<void>;
					requestWorker?(command: { type: "worker_archive_and_shutdown" }, timeout: number): Promise<void>;
					close(): void;
				};
			}
		>;
	};
	spawn: MockInstance<typeof childProcesses.spawnHidden>;
	calls(): Array<{ args: string[]; env: NodeJS.ProcessEnv; cwd: string; pid: number; pgid: number }>;
}

async function fixture(run: (f: Fixture) => Promise<void>, location: "root" | "subfolder" | "unknown" = "root") {
	const previous = process.env;
	const previousLookup = { ...direnvLookup };
	const cwd = process.cwd();
	const temp = realpathSync(mkdtempSync(join(tmpdir(), "pa-env-")));
	const root = join(temp, "repo");
	let supervisor: Fixture["internals"] | undefined;
	try {
		process.env = { ...previous };
		for (const name of Object.keys(process.env)) if (name.startsWith("DIRENV_")) delete process.env[name];
		delete process.env.PRIME_AGENT_DIRENV;
		mkdirSync(root);
		const bin = join(temp, "bin");
		mkdirSync(bin);
		const executable = join(bin, "direnv");
		writeFileSync(executable, `#!${process.execPath}\n${fake}`, { mode: 0o755 });
		const installFolders = [join(temp, "install")];
		mkdirSync(installFolders[0]);
		symlinkSync(executable, join(installFolders[0], "direnv"), "file");
		const candidates: string[] = [];
		direnvLookup.platform = process.platform === "darwin" ? "darwin" : "linux";
		direnvLookup.installFolders = function* () {
			for (const folder of installFolders) {
				candidates.push(join(folder, "direnv"));
				yield folder;
			}
		};
		const file = join(root, ".envrc");
		Object.assign(process.env, {
			PRIME_AGENT_CODING_AGENT_DIR: root,
			PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR: join(root, "owners"),
			PRIME_AGENT_SESSION_DIR: join(root, "sessions"),
			CALLER_ONLY: "1",
			FIXTURE_REPO: "window",
			DIRENV_FILE: file,
			DIRENV_DIFF: "shell-diff",
			DIRENV_WATCHES: "shell-watches",
		});
		writeFileSync(file, "");
		writeFileSync(join(root, "status"), JSON.stringify({ state: { foundRC: { path: file, allowed: 0 } } }));
		writeFileSync(
			join(root, "export"),
			JSON.stringify({
				FIXTURE_REPO: "1",
				FIXTURE_ONLY_REPO: "1",
				CALLER_ONLY: null,
				PRIME_AGENT_TELEMETRY: "0",
				...tracked,
				...Object.fromEntries(protectedNames.map((name) => [name, join(root, "never-log-this")])),
			}),
		);
		writeFileSync(join(root, "settings.json"), JSON.stringify({ agentMessageTransport: "native" }));
		execFileSync("git", ["init", "--quiet", root]);
		const sub = join(root, "sub");
		mkdirSync(sub);
		process.chdir(location === "subfolder" ? sub : root);
		const socket = repositorySocketPath(location === "unknown" ? sub : root);
		const logPath = getDaemonLogPath(socket);
		const s = new DaemonSupervisor(socket, {
			defaultSessionConfig: { cwd: root, agentDir: root, sessionDir: process.env.PRIME_AGENT_SESSION_DIR },
			descriptorDir: join(root, "workers"),
		});
		supervisor = s as unknown as Fixture["internals"];
		let workerEnv: NodeJS.ProcessEnv | undefined;
		const spawn = vi.spyOn(childProcesses, "spawnHidden").mockImplementation((command, args, options) => {
			if (command.startsWith(`${temp}${sep}`) && basename(command) === "direnv")
				return process.platform === "win32"
					? spawnActual(process.execPath, [command, ...args], options)
					: spawnActual(command, args, options);
			if (args.includes("--daemon-socket")) {
				workerEnv = options?.env;
				throw new Error("captured worker launch");
			}
			throw new Error("unexpected child launch");
		});
		await run({
			bin,
			executable,
			installFolders,
			candidates,
			root,
			socket,
			log: () => readFileSync(logPath, "utf8"),
			start: () => s.start(),
			internals: supervisor,
			spawn,
			calls: () =>
				existsSync(join(root, "calls"))
					? readFileSync(join(root, "calls"), "utf8")
							.trimEnd()
							.split("\n")
							.map((line) => JSON.parse(line))
					: [],
			async create(launchEnv) {
				const client = new DaemonClient(socket);
				try {
					await client.connect();
					await client.waitForHello();
					workerEnv = undefined;
					await client.request({ type: "create", noSession: true, launchEnv });
					if (!workerEnv) throw new Error("worker spawn not observed");
					return workerEnv;
				} finally {
					client.close();
				}
			},
		});
	} finally {
		try {
			await supervisor?.cleanupSupervisorResources();
		} finally {
			vi.restoreAllMocks();
			vi.useRealTimers();
			process.chdir(cwd);
			process.env = previous;
			Object.assign(direnvLookup, previousLookup);
			rmSync(temp, { recursive: true, force: true });
		}
	}
}

it("applies a forced first export before listen and preserves protected names", () =>
	fixture(async (f) => {
		process.env.PRIME_AGENT_DIRENV = f.executable;
		const startProtected = Object.fromEntries(protectedNames.map((name) => [name, process.env[name]]));
		const logPath = getDaemonLogPath(f.socket),
			socketDir = defaultDaemonSocketDir();
		const listen = f.internals.listen.bind(f.internals);
		vi.spyOn(f.internals, "listen").mockImplementation(() => {
			expect(process.env).toMatchObject({ FIXTURE_REPO: "1", PRIME_AGENT_TELEMETRY: "0", ...tracked });
			expect(process.env.CALLER_ONLY).toBeUndefined();
			return listen();
		});
		const counts = signals.map((s) => process.listenerCount(s));
		await f.start();
		expect(signals.map((s) => process.listenerCount(s))).toEqual(counts.map((n) => n + 1));
		const calls = f.calls();
		expect(calls.map((c) => c.args)).toEqual([
			["status", "--json"],
			["export", "json"],
		]);
		expect(f.spawn.mock.calls.map(([, , opts]) => opts?.stdio)).toEqual([
			["ignore", "pipe", "ignore"],
			["ignore", "pipe", "ignore"],
		]);
		const { DIRENV_FILE, DIRENV_WATCHES, ...forced } = calls[0].env;
		expect(DIRENV_WATCHES).toBe("shell-watches");
		expect(DIRENV_FILE).toBe(join(f.root, ".envrc"));
		expect(calls[1].env).toStrictEqual(forced);
		expect(calls[1].env.DIRENV_DIFF).toBe("shell-diff");
		for (const name of protectedNames) {
			expect(process.env[name]).toBe(startProtected[name]);
			expect(f.log()).toContain(`"${name}"`);
		}
		expect(f.log()).not.toContain("never-log-this");
		expect(getDaemonLogPath(f.socket)).toBe(logPath);
		expect(defaultDaemonSocketDir()).toBe(socketDir);
		expect((await f.create()).FIXTURE_REPO).toBe("1");
	}));

it("applies pending values to a new worker", () =>
	fixture(async (f) => {
		writeFileSync(
			join(f.root, "export"),
			JSON.stringify({ FIXTURE_REPO: "pending", DIRENV_REQUIRED: "approval-needed" }),
		);
		await f.start();
		expect(f.log()).toContain("pending approval");
		expect((await f.create()).FIXTURE_REPO).toBe("pending");
	}));

it("uses window and forwarded parent overrides and keeps other repository defaults", () =>
	fixture(async (f) => {
		await f.start();
		for (const value of ["window", "parent"])
			expect(await f.create({ FIXTURE_REPO: value })).toMatchObject({ FIXTURE_REPO: value, FIXTURE_ONLY_REPO: "1" });
	}));

it("loads from the containing Git root with isolated command process groups", () =>
	fixture(async (f) => {
		await f.start();
		expect(process.env.FIXTURE_REPO).toBe("1");
		const calls = f.calls();
		expect(calls.map((c) => c.cwd)).toEqual([f.root, f.root]);
		for (const c of calls) expect(c.pgid).toBe(process.platform === "win32" ? null : c.pid);
	}, "subfolder"));

it("records a successful load when export has no changes", () =>
	fixture(async (f) => {
		writeFileSync(join(f.root, "export"), " \t\n");
		const before = { ...process.env };
		await f.start();
		expect({ ...process.env }).toEqual(before);
		expect(f.log()).toMatch(/direnv loaded .*changed=\[\] ignored=\[\]/);
	}));

it.each([
	["unknown root", "no known root", 0],
	["missing executable", "direnv not found; set PRIME_AGENT_DIRENV", 0],
	["disabled 1", "DIRENV_DISABLE", 0],
	["disabled TRUE", "DIRENV_DISABLE", 0],
	["missing .envrc", "no .envrc", 0],
	["ancestor", "another file", 1],
	["unapproved", "not allowed", 1],
	["denied", "not allowed", 1],
	["empty status", "status: invalid JSON", 1],
	["status shape", "invalid status", 1],
	["status failure", "status: unsuccessful exit", 1],
	["export failure", "export: unsuccessful exit", 2],
	["malformed JSON", "invalid JSON", 2],
	["export shape", "invalid export", 2],
	["export value", "invalid export", 2],
	["invalid environment name", "invalid export", 2],
	["oversized output", "output limit", 2],
] as const)("keeps the launch environment on %s", (kind, reason, count) =>
	fixture(
		async (f) => {
			const file = join(f.root, ".envrc");
			switch (kind) {
				case "missing executable":
					rmSync(join(f.installFolders[0], "direnv"));
					break;
				case "disabled 1":
				case "disabled TRUE":
					process.env.DIRENV_DISABLE = kind.split(" ")[1];
					break;
				case "missing .envrc":
					rmSync(file);
					break;
				case "ancestor":
				case "denied":
				case "unapproved":
					writeFileSync(
						join(f.root, "status"),
						JSON.stringify({
							state: {
								foundRC: {
									path: kind === "ancestor" ? join(dirname(f.root), ".envrc") : file,
									allowed: kind === "denied" ? 2 : kind === "unapproved" ? 1 : 0,
								},
							},
						}),
					);
					break;
				case "empty status":
					writeFileSync(join(f.root, "status"), "");
					break;
				case "status shape":
					writeFileSync(join(f.root, "status"), "{}");
					break;
				case "status failure":
				case "export failure":
					writeFileSync(join(f.root, `${kind.split(" ")[0]}-fails`), "");
					break;
				case "malformed JSON":
					writeFileSync(join(f.root, "export"), "{");
					break;
				case "export shape":
					writeFileSync(join(f.root, "export"), "[]");
					break;
				case "invalid environment name":
					writeFileSync(
						join(f.root, "export"),
						JSON.stringify({ FIXTURE_REPO: "partial", "not=a=name": "invalid" }),
					);
					break;
				case "export value":
					writeFileSync(join(f.root, "export"), JSON.stringify({ FIXTURE_REPO: "partial", BAD: 42 }));
					break;
				case "oversized output":
					writeFileSync(join(f.root, "export"), JSON.stringify({ FIXTURE_REPO: "v".repeat(1024 * 1024) }));
					break;
			}
			const before = { ...process.env };
			await f.start();
			expect({ ...process.env }).toEqual(before);
			expect(f.log()).toContain(reason);
			expect(f.calls()).toHaveLength(count);
			expect(await f.create()).toMatchObject({
				FIXTURE_REPO: "window",
				CALLER_ONLY: "1",
				DIRENV_DIFF: "shell-diff",
			});
		},
		kind === "unknown root" ? "unknown" : "root",
	),
);

it.each([
	["status", "throw"],
	["export", "throw"],
	["status", "error event"],
	["status", "EMFILE with no stdio"],
] as const)("keeps the launch environment when direnv %s fails to spawn (%s)", (stage, failure) =>
	fixture(async (f) => {
		const spawn = f.spawn.getMockImplementation()!;
		const error = Object.assign(new Error("spawn failed"), { code: "E2BIG" });
		f.spawn.mockImplementation((cmd, args, opts) => {
			if (args[0] !== stage) return spawn(cmd, args, opts);
			if (failure === "throw") throw error;
			if (failure === "EMFILE with no stdio") {
				const child = new ChildProcess();
				Object.assign(child, { stdout: undefined, stderr: undefined });
				process.nextTick(() => child.emit("error", Object.assign(error, { code: "EMFILE" })));
				return child;
			}
			return spawnActual(join(f.root, "missing-direnv"), args, opts);
		});
		const before = { ...process.env };
		await f.start();
		expect({ ...process.env }).toEqual(before);
		expect(f.log()).toContain(`Repository environment: ${stage}: could not run command`);
		expect((await f.create()).FIXTURE_REPO).toBe("window");
	}),
);

it.each([
	["darwin", undefined],
	["linux", ""],
] as const)("loads the first executable install candidate on %s with setting %j", (platform, setting) =>
	fixture(async (f) => {
		direnvLookup.platform = platform;
		if (setting !== undefined) process.env.PRIME_AGENT_DIRENV = setting;
		const earlier = join(dirname(f.bin), "earlier");
		mkdirSync(earlier);
		writeFileSync(join(earlier, "direnv"), "", { mode: 0o644 });
		const chosen = join(f.installFolders[0], "direnv");
		f.installFolders.unshift(earlier);
		f.installFolders.push(f.bin);
		await f.start();
		expect(f.candidates).toEqual([join(earlier, "direnv"), chosen]);
		expect(f.spawn.mock.calls.map(([command, args]) => [command, args])).toEqual([
			[chosen, ["status", "--json"]],
			[chosen, ["export", "json"]],
		]);
		expect(process.env.FIXTURE_REPO).toBe("1");
	}),
);

it("ignores direnv in PATH both outside and inside the root", () =>
	fixture(async (f) => {
		rmSync(join(f.installFolders[0], "direnv"));
		copyFileSync(f.executable, join(f.root, "direnv"));
		// These decoys must never run. Neither is in an install folder.
		process.env.PATH = [f.bin, f.root, process.env.PATH].join(delimiter);
		await f.start();
		expect(f.candidates).toEqual([join(f.installFolders[0], "direnv")]);
		expect(f.spawn).not.toHaveBeenCalled();
		expect(f.log()).toContain("Repository environment: direnv not found; set PRIME_AGENT_DIRENV");
	}));

it("uses the explicit direnv without reading install folders", () =>
	fixture(async (f) => {
		process.env.PRIME_AGENT_DIRENV = f.executable;
		await f.start();
		expect(f.candidates).toEqual([]);
		expect(f.spawn.mock.calls.map(([command]) => command)).toEqual([f.executable, f.executable]);
		expect(process.env.FIXTURE_REPO).toBe("1");
	}));

it.each(["relative", "missing", "directory", "not executable"] as const)(
	"rejects a %s PRIME_AGENT_DIRENV without reading install folders",
	(kind) =>
		fixture(async (f) => {
			const nonExecutable = join(f.bin, "non-executable");
			writeFileSync(nonExecutable, "", { mode: 0o644 });
			process.env.PRIME_AGENT_DIRENV = {
				relative: "../bin/direnv",
				missing: join(f.bin, "missing"),
				directory: f.bin,
				"not executable": nonExecutable,
			}[kind];
			const before = { ...process.env };
			await f.start();
			expect(f.candidates).toEqual([]);
			expect(f.spawn).not.toHaveBeenCalled();
			expect({ ...process.env }).toEqual(before);
			expect(f.log()).toContain("Repository environment: PRIME_AGENT_DIRENV invalid");
		}),
);

it.each([
	"account available",
	"account unavailable",
	"empty home",
	"relative home",
	"name with a slash",
	"name ..",
] as const)("uses the default install folders with %s", (kind) =>
	fixture(async (f) => {
		direnvLookup.installFolders = defaultInstallFolders;
		process.env.HOME = join(f.bin, "decoy-home");
		process.env.USER = "decoy-user";
		const homedir = join(f.bin, "account-home");
		const username = "account-user";
		// Bun returns HOME and USER here, so unsafe values must not leave the fixed folders.
		const account = {
			"account available": { homedir, username },
			"account unavailable": undefined,
			"empty home": { homedir: "", username },
			"relative home": { homedir: "relative-home", username },
			"name with a slash": { homedir, username: "../../tmp/evil" },
			"name ..": { homedir, username: ".." },
		}[kind];
		direnvLookup.userInfo = () => {
			if (!account) throw new Error("no account entry");
			return account;
		};
		const homeFolder = account && account.homedir === homedir ? [join(homedir, ".nix-profile", "bin")] : [];
		const userFolder = account?.username === username ? ["/etc/profiles/per-user/account-user/bin"] : [];
		const folders = [
			"/opt/homebrew/bin",
			"/usr/local/bin",
			...homeFolder,
			...userFolder,
			"/nix/var/nix/profiles/default/bin",
			"/run/current-system/sw/bin",
			"/usr/bin",
		];
		const mock = vi.mocked(accessSync);
		const access = mock.getMockImplementation()!;
		mock.mockImplementation((path, mode) => {
			if (mode === constants.X_OK && typeof path === "string" && basename(path) === "direnv") {
				f.candidates.push(path);
				throw new Error("no fixture candidate");
			}
			return access(path, mode);
		});
		try {
			await f.start();
		} finally {
			mock.mockReset();
		}
		expect(f.candidates).toEqual(folders.map((folder) => join(folder, "direnv")));
		expect(f.spawn).not.toHaveBeenCalled();
		expect(f.log()).toContain("Repository environment: direnv not found; set PRIME_AGENT_DIRENV");
	}),
);

it.each(["unset", "invalid", "valid", "disabled", "missing .envrc", "unknown root"] as const)(
	"does not check or run direnv on Windows (%s)",
	(kind) =>
		fixture(
			async (f) => {
				direnvLookup.platform = "win32";
				if (kind === "invalid") process.env.PRIME_AGENT_DIRENV = "relative";
				if (kind === "valid") process.env.PRIME_AGENT_DIRENV = f.executable;
				if (kind === "disabled") process.env.DIRENV_DISABLE = "1";
				if (kind === "missing .envrc") rmSync(join(f.root, ".envrc"));
				const before = { ...process.env };
				vi.mocked(accessSync).mockClear();
				await f.start();
				expect(f.candidates).toEqual([]);
				expect(accessSync).not.toHaveBeenCalledWith(f.executable, constants.X_OK);
				expect(f.spawn).not.toHaveBeenCalled();
				expect({ ...process.env }).toEqual(before);
				expect(f.log()).toContain(
					`Repository environment: ${kind === "unknown root" ? "no known root" : "direnv not loaded on Windows"}`,
				);
			},
			kind === "unknown root" ? "unknown" : "root",
		),
);

it("sets PWD for both direnv commands without changing the symlinked launch PWD", () =>
	fixture(async (f) => {
		const link = join(f.root, "linked-root");
		symlinkSync(f.root, link, "junction");
		process.env.PWD = link;
		await f.start();
		expect(f.calls().map(({ env }) => env.PWD)).toEqual([f.root, f.root]);
		expect(process.env.FIXTURE_REPO).toBe("1");
		expect(process.env.PWD).toBe(link);
	}));

function mockExport(f: Fixture) {
	const held = createDeferred();
	const child = Object.assign(new ChildProcess(), {
		pid: 1_000_000_000,
		exitCode: null as number | null,
		stdout: new PassThrough(),
		stderr: null,
	});
	const originalKill = process.kill.bind(process);
	const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (pid === -child.pid) throw Object.assign(new Error("no such process group"), { code: "ESRCH" });
		return pid === child.pid ? true : originalKill(pid, signal);
	});
	const childKill = vi.spyOn(child, "kill").mockReturnValue(true);
	const spawn = f.spawn.getMockImplementation()!;
	f.spawn.mockImplementation((cmd, args, opts) => {
		if (args[0] !== "export") return spawn(cmd, args, opts);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		held.resolve();
		return child;
	});
	const startup = f.start();
	return {
		child,
		childKill,
		signalled: () => kill.mock.calls.filter(([pid]) => Math.abs(pid) === child.pid),
		startup,
		exportStarted: Promise.race([
			held.promise,
			startup.then(() => {
				throw new Error("started before export");
			}),
		]),
	};
}

it.each([0, 1])("settles direnv exit %i after stdio grace while stdout stays open", (code) =>
	fixture(async (f) => {
		const listen = vi.spyOn(f.internals, "listen");
		const { child, childKill, signalled, startup, exportStarted } = mockExport(f);
		await exportStarted;
		child.stdout.write('{"FIXTURE_REPO":"applied"}');
		child.exitCode = code;
		child.emit("exit", code);
		await vi.advanceTimersByTimeAsync(99);
		expect(listen).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		try {
			expect(listen).toHaveBeenCalledOnce();
		} finally {
			child.emit("close", code);
			await startup;
		}
		expect(signalled()).toEqual([]);
		expect(childKill).not.toHaveBeenCalled();
		expect(f.log()).toContain(code === 0 ? "direnv loaded" : "export: unsuccessful exit");
		expect(process.env.FIXTURE_REPO).toBe(code === 0 ? "applied" : "window");
	}),
);

it.each(["timeout", "lease", "timeout after exit", "lease after exit", ...signals])(
	"cancels a held export on %s",
	(why) =>
		fixture(async (f) => {
			const before = signals.map((s) => process.listenerCount(s));
			const listen = vi.spyOn(f.internals, "listen");
			const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
				throw new Error(`exit ${code}`);
			});
			const { child, childKill, signalled, startup, exportStarted } = mockExport(f);
			await exportStarted;
			expect(existsSync(f.socket)).toBe(false);
			const afterExit = why.endsWith(" after exit");
			const timeout = why.startsWith("timeout");
			const lease = why.startsWith("lease");
			if (afterExit || timeout) vi.advanceTimersByTime(9_999);
			if (afterExit) {
				child.exitCode = 0;
				child.emit("exit", 0);
			}
			if (timeout) {
				expect(signalled()).toEqual([]);
				vi.advanceTimersByTime(1);
			} else if (lease) f.internals.socketLease.recordCompromise(new Error("test lease lost"));
			else process.emit(why as NodeJS.Signals, why as NodeJS.Signals);
			if (afterExit) {
				expect(childKill).not.toHaveBeenCalled();
				expect(signalled()).toEqual([]);
			} else
				expect(signalled()).toEqual([
					[-child.pid, "SIGINT"],
					[-child.pid, "SIGKILL"],
				]);
			child.emit("close", 0);
			vi.useRealTimers();
			if (timeout) {
				await startup;
				expect(f.log()).toContain("export: timed out");
				expect((await f.create()).FIXTURE_REPO).toBe("window");
			} else {
				await expect(startup).rejects.toThrow(
					lease ? "lease was compromised" : `exit ${why === "SIGINT" ? 130 : why === "SIGHUP" ? 129 : 143}`,
				);
				expect(exit).toHaveBeenCalledTimes(lease ? 0 : 1);
				expect(listen).not.toHaveBeenCalled();
				expect(existsSync(f.socket)).toBe(false);
				expect(signals.map((s) => process.listenerCount(s))).toEqual(before);
			}
			child.stdout.emit("data", Buffer.from('{"FIXTURE_REPO":"late"}'));
			expect(process.env.FIXTURE_REPO).toBe("window");
		}),
);

function holdCatalogStop(f: Fixture) {
	const reached = createDeferred();
	const release = createDeferred();
	const stop = f.internals.catalog.stop.bind(f.internals.catalog);
	const catalogStop = vi.spyOn(f.internals.catalog, "stop").mockImplementation(async () => {
		reached.resolve();
		await release.promise;
		await stop();
	});
	return { reached: reached.promise, release, catalogStop };
}

function writeWorkerDescriptor(f: Fixture, pid: number, processStartId: string | undefined): string {
	const now = new Date().toISOString();
	const workersDir = join(f.root, "workers");
	const descriptorPath = join(workersDir, "worker.json");
	const descriptor: DaemonWorkerDescriptor = {
		version: 2,
		workerId: "worker",
		pid,
		processStartId,
		socketPath: join(f.root, "worker.sock"),
		recoveryJournalPath: join(workersDir, "worker.recovery.jsonl"),
		supervisorSocketPath: f.socket,
		authenticationToken: "fixture",
		rootActiveSessionId: "active",
		createdAt: now,
		updatedAt: now,
		lifecycle: "ready",
		createCommand: { type: "create", noSession: true },
		consecutiveFailures: 0,
	};
	mkdirSync(workersDir, { recursive: true });
	writeFileSync(descriptorPath, JSON.stringify(descriptor));
	return descriptorPath;
}

it.each([
	["all daemons", false],
	["this daemon", false],
	["another daemon", true],
] as const)("#573 a shutdown of %s before the listener opens (start finishes: %j)", (target, starts) =>
	fixture(async (f) => {
		const socket = { "all daemons": undefined, "this daemon": f.socket, "another daemon": `${f.socket}-other` }[
			target
		];
		const listen = f.internals.listen.bind(f.internals);
		let admission: Awaited<ReturnType<typeof acquireDaemonShutdownAdmission>> | undefined;
		vi.spyOn(f.internals, "listen").mockImplementation(async () => {
			admission = await acquireDaemonShutdownAdmission(socket);
			await listen();
		});
		const ready = f.internals.ready.then(
			() => true,
			() => false,
		);
		try {
			const failure = await f.start().then(
				() => undefined,
				(error: Error) => error.message,
			);
			expect(failure).toBe(starts ? undefined : "Daemon shutdown is in progress");
			expect(await ready).toBe(starts);
			expect(existsSync(f.socket)).toBe(starts);
		} finally {
			await admission?.release();
		}
	}),
);

it.each([
	["all daemons", "before", false],
	["this daemon", "before", false],
	["another daemon", "before", true],
	["this daemon", "after", true],
] as const)(
	"#717 a shutdown of %s that ended before the listener opens (process started %s it, serves: %j)",
	(target, started, serves) =>
		fixture(async (f) => {
			const socket = { "all daemons": undefined, "this daemon": f.socket, "another daemon": `${f.socket}-other` }[
				target
			];
			const listen = f.internals.listen.bind(f.internals);
			vi.spyOn(f.internals, "listen").mockImplementation(async () => {
				await (await acquireDaemonShutdownAdmission(socket)).release({ shutdownEnded: true });
				if (started === "after") f.internals.startedAt = Date.now();
				await listen();
			});
			const failure = await f.start().then(
				() => undefined,
				(error: Error) => error.message,
			);
			expect(failure).toBe(serves ? undefined : "The daemon was shut down while it was starting");
			expect(existsSync(f.socket)).toBe(serves);
		}),
);

it.each([
	["the shutdown command", false],
	["the shutdown command of a prepared update", true],
	["the restart command", true],
	["an idle exit", true],
] as const)("#717 a daemon that waits for the socket lock during %s (serves: %j)", (how, serves) =>
	fixture(async (f) => {
		await f.start();
		vi.spyOn(process, "exit").mockReturnValue(undefined as never);
		f.spawn.mockReturnValue({ unref() {} } as ReturnType<typeof childProcesses.spawnHidden>);
		const waiting = new DaemonSupervisor(f.socket, {
			defaultSessionConfig: { cwd: f.root, agentDir: f.root, sessionDir: process.env.PRIME_AGENT_SESSION_DIR },
			descriptorDir: join(f.root, "workers"),
		});
		const internals = waiting as unknown as Fixture["internals"];
		internals.ready.catch(() => undefined);
		// The old daemon releases its owner record after the socket lock.
		vi.spyOn(supervisorOwnership, "waitForDaemonStartupFence").mockImplementation(async () => {
			await f.internals.shutdownPromise;
		});
		const outcome = waiting.start().then(
			() => undefined,
			(error: Error) => error.message,
		);
		try {
			if (how === "an idle exit") void f.internals.shutdown(0, { kind: "archive" });
			else {
				const client = new DaemonClient(f.socket);
				try {
					await client.connect();
					await client.waitForHello();
					if (how === "the shutdown command of a prepared update") f.internals.updateRestartPhase = "prepared";
					await client.request({ type: how === "the restart command" ? "restart" : "shutdown" });
				} finally {
					client.close();
				}
			}
			expect(await outcome).toBe(serves ? undefined : "The daemon was shut down while it was starting");
			// It stops before it touches the socket path.
			expect(internals.preparedSocket).toBe(serves);
			expect(existsSync(f.socket)).toBe(serves);
		} finally {
			await internals.cleanupSupervisorResources();
		}
	}),
);

it("#717 a restart request that follows a shutdown request starts no replacement", () =>
	fixture(async (f) => {
		await f.start();
		vi.spyOn(process, "exit").mockReturnValue(undefined as never);
		const registry = join(f.root, "owners");
		// The shutdown needs this guard to record its time.
		const releaseGuard = await lockfile.lock(registry, { realpath: false, lockfilePath: join(registry, ".guard") });
		const client = new DaemonClient(f.socket);
		let shutdown: Promise<unknown> | undefined;
		try {
			await client.connect();
			await client.waitForHello();
			// Both are open at once: a shutdown that waits for the guard before it starts lets the restart win.
			shutdown = client.request({ type: "shutdown" }).catch(() => undefined);
			await client.request({ type: "restart" }).catch(() => undefined);
		} finally {
			await releaseGuard();
			await shutdown;
			client.close();
		}
		await f.internals.shutdownPromise;
		expect(existsSync(f.socket)).toBe(false);
		expect(f.spawn.mock.calls.filter(([, args]) => args.includes("--daemon-socket"))).toEqual([]);
	}));

it("stops the previous generation on SIGTERM after socket preparation but before descriptor load", () =>
	fixture(async (f) => {
		const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			detached: true,
			stdio: "ignore",
		});
		const closed = once(worker, "close");
		try {
			await once(worker, "spawn");
			const pid = worker.pid!;
			const processStartId = getProcessStartId(pid);
			if (!processStartId) throw new Error("Fixture worker process identity missing");
			const path = writeWorkerDescriptor(f, pid, processStartId);
			const checkLease = f.internals.assertSocketLeaseHeld.bind(f.internals);
			const assertLease = vi.spyOn(f.internals, "assertSocketLeaseHeld").mockImplementation(() => {
				checkLease();
				if (!f.internals.preparedSocket) return;
				assertLease.mockRestore();
				process.emit("SIGTERM", "SIGTERM");
			});
			const signals = childProcesses.signalProcessGroupOrProcess;
			const records: unknown[] = [];
			vi.spyOn(childProcesses, "signalProcessGroupOrProcess").mockImplementation((target, signal) => {
				if (target === pid) records.push(JSON.parse(readFileSync(path, "utf8")));
				return signals(target, signal);
			});
			const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
			await f.start();
			expect(exit.mock.calls).toEqual([[143]]);
			expect(records).toEqual([expect.objectContaining({ pid, stopRequestedBySigterm: true })]);
			expect(await closed).toEqual([null, "SIGTERM"]);
			expect(existsSync(path)).toBe(false);
			expect(f.spawn.mock.calls).toEqual([]);
		} finally {
			if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
			await closed;
		}
	}));

it.each([
	["false", 5000],
	[true, 1000],
] as const)("uses the expected archive shutdown grace for force=%j", (force, timeout) =>
	fixture(async (f) => {
		await f.start();
		writeWorkerDescriptor(f, process.pid, "previous-incarnation");
		f.internals.loadWorkerDescriptors();
		const requestWorker = vi.fn(async (_command: { type: "worker_archive_and_shutdown" }, _timeout: number) => {});
		f.internals.workers.get("worker")!.client = { requestWorker, request: async () => {}, close() {} };
		const exited = createDeferred<number | undefined>();
		vi.spyOn(process, "exit").mockImplementation((code) => {
			exited.resolve(code as number | undefined);
			return undefined as never;
		});
		const client = new DaemonClient(f.socket);
		try {
			await client.connect();
			await client.waitForHello();
			expect(await client.request({ type: "shutdown", force: force as unknown as boolean })).toMatchObject({
				success: true,
			});
			expect(await exited.promise).toBe(0);
			expect(requestWorker.mock.calls).toEqual([[{ type: "worker_archive_and_shutdown" }, timeout]]);
		} finally {
			client.close();
			await f.internals.shutdownPromise;
		}
	}),
);

it.each([
	["verified", ["SIGTERM"], undefined],
	["unverifiable", ["SIGTERM"], undefined],
	["verified", ["SIGINT", "SIGTERM"], undefined],
	...signals.filter((signal) => signal !== "SIGTERM").map((signal) => ["verified", [signal], "SIGTERM"] as const),
	["verified", ["SIGINT"], "no signal"],
] as const)(
	"handles a %s no-session worker on startup signals %j then %s at handoff",
	(identity, stopSignals, atHandoff) =>
		fixture(async (f) => {
			const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				detached: true,
				stdio: "ignore",
			});
			const spawned = once(worker, "spawn");
			const closed = once(worker, "close");
			try {
				await spawned;
				const pid = worker.pid!;
				const processStartId = getProcessStartId(pid);
				if (!processStartId) throw new Error("Fixture worker process identity missing");
				const descriptorPath = writeWorkerDescriptor(f, pid, identity === "verified" ? processStartId : undefined);
				const gate = holdCatalogStop(f);
				const handoff = createDeferred();
				const resumeHandoff = createDeferred();
				if (atHandoff) {
					f.internals.mesh = {
						async stop() {
							handoff.resolve();
							await resumeHandoff.promise;
						},
						disconnect() {},
					};
				}
				vi.spyOn(process, "exit").mockImplementation((code) => {
					throw new Error(`exit ${code}`);
				});
				const { child, startup, exportStarted } = mockExport(f);
				const requested = createDeferred<number>();
				const reply = createDeferred();
				try {
					await exportStarted;
					if (identity === "verified") {
						f.internals.workers.get("worker")!.client = {
							request: async (_command, timeout) => {
								requested.resolve(timeout);
								await reply.promise;
							},
							close() {},
						};
					}
					for (const signal of stopSignals) process.emit(signal, signal);
					child.emit("close", 0);
					vi.useRealTimers();
					if (atHandoff) {
						await Promise.race([handoff.promise, startup]);
						if (atHandoff === "SIGTERM") process.emit("SIGTERM", "SIGTERM");
						resumeHandoff.resolve();
					}
					if (identity === "verified" && atHandoff !== "no signal") {
						const timeout = await Promise.race([requested.promise, gate.reached, startup]);
						expect(timeout, "worker must be asked to stop before handoff").toBe(5_000);
						expect(JSON.parse(readFileSync(descriptorPath, "utf8"))).toMatchObject({
							pid,
							stopRequestedAt: expect.any(String),
							archiveOnStop: false,
						});
						expect(process.kill(pid, 0)).toBe(true);
						worker.kill("SIGTERM");
						await closed;
						reply.resolve();
					}
					await Promise.race([gate.reached, startup]);
					if (atHandoff === "no signal") {
						expect(JSON.parse(readFileSync(descriptorPath, "utf8"))).not.toHaveProperty("stopRequestedAt");
						expect(process.kill(pid, 0)).toBe(true);
					} else if (identity === "unverifiable") {
						expect(JSON.parse(readFileSync(descriptorPath, "utf8"))).toMatchObject({
							pid,
							stopRequestedAt: expect.any(String),
							archiveOnStop: false,
						});
						expect(process.kill(pid, 0)).toBe(true);
					} else {
						expect(existsSync(descriptorPath)).toBe(false);
						expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
						expect(await closed).toEqual([null, "SIGTERM"]);
					}
					expect(existsSync(f.socket)).toBe(false);
				} finally {
					resumeHandoff.resolve();
					reply.resolve();
					gate.release.resolve();
					await expect.soft(startup).rejects.toThrow(atHandoff === "no signal" ? "exit 130" : "exit 143");
				}
			} finally {
				if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
				await closed;
			}
		}),
);

it.each(["SIGTERM before failure", "SIGTERM during cleanup", "no signal"] as const)(
	"handles a worker adoption failure during startup with %s",
	(scenario) =>
		fixture(async (f) => {
			const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				detached: true,
				stdio: "ignore",
			});
			const closed = once(worker, "close");
			const adoption = createDeferred();
			const resumeAdoption = createDeferred();
			const workerStop = createDeferred();
			const stopping = createDeferred();
			const gate = holdCatalogStop(f);
			const baseline = process.listenerCount("SIGTERM");
			const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
				throw new Error(`exit ${code}`);
			});
			const failure = new Error("adoption failed");
			vi.spyOn(f.internals, "adoptOrRecoverWorker").mockImplementation(async () => {
				f.internals.workers.get("worker")!.client = {
					async request() {
						stopping.resolve();
						await workerStop.promise;
						worker.kill("SIGTERM");
						await closed;
					},
					close() {},
				};
				adoption.resolve();
				await resumeAdoption.promise;
				throw failure;
			});
			try {
				await once(worker, "spawn");
				const pid = worker.pid!;
				const processStartId = getProcessStartId(pid);
				if (!processStartId) throw new Error("Fixture worker process identity missing");
				const descriptorPath = writeWorkerDescriptor(f, pid, processStartId);
				const startup = f.start();
				void startup.catch(() => undefined);
				try {
					await Promise.race([adoption.promise, startup]);
					if (scenario === "SIGTERM before failure") process.emit("SIGTERM", "SIGTERM");
					resumeAdoption.resolve();
					if (scenario === "SIGTERM during cleanup") {
						await Promise.race([gate.reached, startup]);
						process.emit("SIGTERM", "SIGTERM");
					}
					gate.release.resolve();
					if (scenario !== "no signal") {
						await Promise.race([stopping.promise, startup]);
						process.emit("SIGTERM", "SIGTERM");
						expect.soft(exit).not.toHaveBeenCalled();
						expect.soft(JSON.parse(readFileSync(descriptorPath, "utf8"))).toMatchObject({
							stopRequestedAt: expect.any(String),
							stopRequestedBySigterm: true,
						});
					}
				} finally {
					resumeAdoption.resolve();
					workerStop.resolve();
					gate.release.resolve();
					await expect.soft(startup).rejects.toThrow(scenario === "no signal" ? "adoption failed" : "exit 143");
					await f.internals.shutdownPromise?.catch(() => undefined);
				}
				expect.soft(f.log()).toContain("Daemon supervisor startup failed: Error: adoption failed");
				expect
					.soft(
						await Promise.race([f.internals.ready.catch((error: unknown) => error), startup.catch(() => null)]),
					)
					.toBe(failure);
				expect(gate.catalogStop).toHaveBeenCalledTimes(1);
				expect.soft(exit.mock.calls).toEqual(scenario === "no signal" ? [] : [[143]]);
				expect.soft(existsSync(descriptorPath)).toBe(scenario === "no signal");
				expect.soft(worker.signalCode).toBe(scenario === "no signal" ? null : "SIGTERM");
				expect(process.listenerCount("SIGTERM")).toBe(baseline);
			} finally {
				if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
				await closed;
			}
		}),
);

it.each(["cancelled adoption", "empty roster"] as const)("does not finish startup after SIGTERM with %s", (scenario) =>
	fixture(async (f) => {
		const reached = createDeferred();
		const resume = createDeferred();
		const catalog = holdCatalogStop(f);
		const markReady = vi.spyOn(f.internals, "markReady");
		const pause = async () => {
			reached.resolve();
			await resume.promise;
		};
		if (scenario === "cancelled adoption") {
			writeWorkerDescriptor(f, process.pid, "previous-incarnation");
			vi.spyOn(f.internals, "connectWorker").mockImplementation(async () => {
				await pause();
				f.internals.assertSupervisorServing();
			});
		} else {
			vi.spyOn(f.internals, "seedRosterLedger").mockImplementation(pause);
		}
		const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
		const startup = f.start();
		void startup.catch(() => undefined);
		let updatePhase: MockInstance<Fixture["internals"]["ownership"]["updatePhase"]> | undefined;
		try {
			await Promise.race([reached.promise, startup]);
			updatePhase = vi.spyOn(f.internals.ownership, "updatePhase");
			process.emit("SIGTERM", "SIGTERM");
			resume.resolve();
			await Promise.race([catalog.reached, startup]);
		} finally {
			resume.resolve();
			catalog.release.resolve();
			await Promise.all([startup, f.internals.shutdownPromise]);
		}
		expect.soft(updatePhase).not.toHaveBeenCalledWith("owner");
		expect.soft(markReady).not.toHaveBeenCalled();
		expect(exit.mock.calls).toEqual([[143]]);
	}),
);

it("does not intercept SIGTERM or touch a rival owner's workers if startup fails before socket preparation", () =>
	fixture(async (f) => {
		const rival = createServer();
		try {
			await once(rival.listen(f.socket), "listening");
			const descriptorDir = join(f.root, "workers");
			const ownership = await acquireDaemonSupervisorOwnership({
				socketPath: f.socket,
				descriptorDir,
				agentDir: f.root,
				generation: "rival",
				appVersion: "0.0.0",
			});
			try {
				mkdirSync(descriptorDir, { recursive: true });
				const configPath = join(descriptorDir, "supervisor-config");
				writeFileSync(configPath, "{}");
				const catalog = holdCatalogStop(f);
				const stopWorkers = vi.spyOn(
					f.internals as unknown as { stopWorkersForSigterm(): Promise<void> },
					"stopWorkersForSigterm",
				);
				const listeners = process.listeners("SIGTERM");
				const startup = f.start();
				void startup.catch(() => undefined);
				try {
					await Promise.race([catalog.reached, startup]);
					expect.soft(process.listeners("SIGTERM")).toEqual(listeners);
				} finally {
					catalog.release.resolve();
					await expect(startup).rejects.toThrow();
				}
				expect.soft(stopWorkers).not.toHaveBeenCalled();
				expect(existsSync(configPath)).toBe(true);
				expect(rival.listening).toBe(true);
			} finally {
				await ownership.release();
			}
		} finally {
			if (rival.listening) await new Promise<void>((resolve) => rival.close(() => resolve()));
		}
	}));

it("honors SIGTERM when listen fails before the startup signal handoff", () =>
	fixture(async (f) => {
		writeWorkerDescriptor(f, process.pid, "previous-incarnation");
		vi.spyOn(f.internals, "listen").mockImplementation(async () => {
			process.emit("SIGTERM", "SIGTERM");
			throw new Error("listen failed");
		});
		const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
		await expect(f.start()).resolves.toBeUndefined();
		expect(exit.mock.calls).toEqual([[143]]);
		expect(existsSync(join(f.root, "workers", "worker.json"))).toBe(false);
	}));

it.each(signals)("ignores repeated SIGTERM during failed startup shutdown after %s", (signal) =>
	fixture(async (f) => {
		const baseline = process.listenerCount("SIGTERM");
		const gate = holdCatalogStop(f);
		gate.catalogStop.mockRejectedValueOnce(new Error("catalog stop failed"));
		const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
			throw new Error(`exit ${code}`);
		});
		const { child, startup, exportStarted } = mockExport(f);
		try {
			await exportStarted;
			process.emit(signal, signal);
			child.emit("close", 0);
			vi.useRealTimers();
			await Promise.race([gate.reached, startup]);
			process.emit("SIGTERM", "SIGTERM");
			process.emit("SIGTERM", "SIGTERM");
			expect(exit).not.toHaveBeenCalled();
		} finally {
			gate.release.resolve();
			await expect(startup).rejects.toThrow("exit 143");
		}
		expect(process.listenerCount("SIGTERM")).toBe(baseline);
	}),
);

it.each(
	signals
		.filter((signal) => signal !== "SIGTERM")
		.flatMap(
			(signal) =>
				[
					[signal, "cancelled environment load"],
					[signal, "failed listen"],
				] as const,
		),
)("exits immediately on %s during pre-listen shutdown after %s", (signal, cause) =>
	fixture(async (f) => {
		const gate = holdCatalogStop(f);
		const failure = new Error("listen failed");
		const listen = vi.spyOn(f.internals, "listen").mockRejectedValueOnce(failure);
		const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
		const exporting = cause === "cancelled environment load" ? mockExport(f) : undefined;
		const startup = exporting?.startup ?? f.start();
		void startup.catch(() => undefined);
		try {
			if (exporting) {
				await exporting.exportStarted;
				process.emit(signal, signal);
				exporting.child.emit("close", 0);
				vi.useRealTimers();
			}
			await Promise.race([gate.reached, startup]);
			expect(listen).toHaveBeenCalledTimes(exporting ? 0 : 1);
			if (!exporting) {
				// A first signal during failed startup cleanup also has to exit immediately.
				await expect(f.internals.ready).rejects.toBe(failure);
			}
			expect(exit).not.toHaveBeenCalled();
			process.emit(signal, signal);
			expect(exit).toHaveBeenCalledExactlyOnceWith(signal === "SIGINT" ? 130 : 129);
		} finally {
			gate.release.resolve();
			await startup.catch(() => undefined);
		}
		if (exporting) await expect(startup).resolves.toBeUndefined();
		else await expect(startup).rejects.toBe(failure);
	}),
);

it.each(["restart", "SIGINT"] as const)("stops a resident worker when SIGTERM interrupts %s before handoff", (why) =>
	fixture(async (f) => {
		await f.start();
		const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			detached: true,
			stdio: "ignore",
		});
		const closed = once(worker, "close");
		try {
			await once(worker, "spawn");
			const pid = worker.pid!;
			const processStartId = getProcessStartId(pid);
			if (!processStartId) throw new Error("Fixture worker process identity missing");
			const descriptorPath = writeWorkerDescriptor(f, pid, processStartId);
			f.internals.loadWorkerDescriptors();
			f.internals.workers.get("worker")!.client = {
				async request() {
					worker.kill("SIGTERM");
					await closed;
				},
				close() {},
			};
			const sweep = createDeferred();
			f.internals.idleEvictionSweep = sweep.promise;
			const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
			try {
				if (why === "restart") void f.internals.shutdown(0, { kind: "handoff", relaunch: true });
				else process.emit(why, why);
				process.emit("SIGTERM", "SIGTERM");
			} finally {
				sweep.resolve();
				await f.internals.shutdownPromise;
			}
			expect.soft(worker.signalCode).toBe("SIGTERM");
			expect.soft(existsSync(descriptorPath)).toBe(false);
			expect(f.spawn.mock.calls.filter(([, args]) => args.includes("--daemon-socket"))).toEqual([]);
			expect(exit.mock.calls).toEqual([[143]]);
		} finally {
			if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
			await closed;
		}
	}),
);

it.each(["restart", "archive"] as const)("records SIGTERM after %s releases its workers", (operation) =>
	fixture(async (f) => {
		await f.start();
		const pid = process.pid;
		// A replaced PID is never signalled. Its descriptor still distinguishes handoff from stop.
		const path = writeWorkerDescriptor(f, pid, "previous-incarnation");
		f.internals.loadWorkerDescriptors();
		const gate = holdCatalogStop(f);
		const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
		const shutdown = f.internals.shutdown(
			0,
			operation === "restart" ? { kind: "handoff", relaunch: true } : { kind: "archive" },
		);
		try {
			await Promise.race([gate.reached, shutdown]);
			process.emit("SIGTERM", "SIGTERM");
			expect(exit).not.toHaveBeenCalled();
		} finally {
			gate.release.resolve();
			await shutdown;
		}
		expect(exit.mock.calls).toEqual([[143]]);
		expect(f.spawn.mock.calls.filter(([, args]) => args.includes("--daemon-socket"))).toEqual([]);
		if (operation === "restart") {
			expect(JSON.parse(readFileSync(path, "utf8"))).not.toHaveProperty("stopRequestedAt");
		} else {
			expect(existsSync(path)).toBe(false);
		}
	}),
);

it.each(signals.filter((signal) => signal !== "SIGTERM"))(
	"exits immediately on repeated %s during a stalled shutdown, while SIGTERM joins",
	(signal) =>
		fixture(async (f) => {
			await f.start();
			const gate = holdCatalogStop(f);
			const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
			process.emit(signal, signal);
			const shutdown = f.internals.shutdownPromise;
			if (!shutdown) throw new Error("Signal did not start shutdown");
			try {
				await Promise.race([gate.reached, shutdown]);
				process.emit("SIGTERM", "SIGTERM");
				expect(exit).not.toHaveBeenCalled();
				process.emit(signal, signal);
				expect(exit.mock.calls).toEqual([[signal === "SIGINT" ? 130 : 129]]);
			} finally {
				gate.release.resolve();
				await shutdown;
			}
		}),
);

it.each(signals.filter((signal) => signal !== "SIGTERM"))("exits nonzero when %s handoff cleanup fails", (signal) =>
	fixture(async (f) => {
		await f.start();
		vi.spyOn(f.internals.catalog, "stop").mockRejectedValueOnce(new Error("catalog stop failed"));
		const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
		process.emit(signal, signal);
		await f.internals.shutdownPromise;
		expect(existsSync(f.socket)).toBe(false);
		expect(exit.mock.calls).toEqual([[1]]);
	}),
);

it("does not treat a plain exit code 143 as SIGTERM", () =>
	fixture(async (f) => {
		await f.start();
		const client = new DaemonClient(f.socket);
		try {
			await client.connect();
			await client.waitForHello();
			const closed = new Promise<Error>((resolveClose) => client.onClose(resolveClose));
			vi.spyOn(process, "exit").mockImplementation((code) => {
				throw new Error(`exit ${code}`);
			});
			await expect(f.internals.shutdown(143, { kind: "handoff" })).rejects.toThrow("exit 143");
			expect(getDaemonSocketCloseReason(await closed)).toBeUndefined();
		} finally {
			client.close();
		}
	}));

const WATCH_PERIOD = 15_000;
const WATCH_CHILD_PID = 1_000_000_000;

function watchClock() {
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate"],
	});
	return { intervals: vi.spyOn(globalThis, "setInterval"), clears: vi.spyOn(globalThis, "clearInterval") };
}

async function startWatch(f: Fixture) {
	const clock = watchClock();
	await f.start();
	const startupIntervals = clock.intervals.mock.calls.length;
	await vi.advanceTimersByTimeAsync(0);
	const watch = clock.intervals.mock.results.slice(startupIntervals);
	expect(watch).toHaveLength(1);
	expect(clock.intervals.mock.calls[startupIntervals]?.[1]).toBe(WATCH_PERIOD);
	return { clears: clock.clears, timer: watch[0].value };
}

// Keep the real load/parser/cancel path, but deliver pipe output without waiting on a child clock.
function mockWatchCommands(f: Fixture, gates: Partial<Record<"status" | "export", Promise<void>>> = {}) {
	const spawn = f.spawn.getMockImplementation()!;
	f.spawn.mockClear();
	f.spawn.mockImplementation((cmd, args, opts) => {
		const stage = args[0];
		if (stage !== "status" && stage !== "export") return spawn(cmd, args, opts);
		const child = Object.assign(new ChildProcess(), {
			pid: WATCH_CHILD_PID,
			stdout: new PassThrough(),
			stderr: null,
		});
		function finish() {
			child.stdout.emit("data", readFileSync(join(f.root, stage)));
			child.emit("close", existsSync(join(f.root, `${stage}-fails`)) ? 1 : 0);
		}
		const gate = gates[stage];
		if (gate) void gate.then(finish);
		else queueMicrotask(finish);
		return child;
	});
	return () => f.spawn.mock.calls.map(([, args]) => args[0]);
}

it("applies a changed export only to new workers", () =>
	fixture(async (f) => {
		await startWatch(f);
		const residentEnv = await f.create();
		const resident = { descriptor: { pid: WATCH_CHILD_PID - 1, lifecycle: "ready" }, launchEnv: residentEnv };
		f.internals.workers.set("resident", resident);
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		const calls = mockWatchCommands(f);
		writeFileSync(
			join(f.root, "export"),
			JSON.stringify({ FIXTURE_REPO: "2", FIXTURE_ONLY_REPO: null, HOME: "decoy-home" }),
		);
		const home = process.env.HOME;
		try {
			await vi.advanceTimersByTimeAsync(WATCH_PERIOD - 1);
			expect(calls()).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(calls()).toEqual(["status", "export"]);
			const inputs = f.spawn.mock.calls.map(([, , opts]) => opts?.env);
			expect(inputs[0]).toMatchObject({ FIXTURE_REPO: "1", ...tracked });
			expect(inputs[1]).toEqual(inputs[0]);
			expect(f.spawn.mock.calls.map(([command]) => command)).toEqual([f.candidates[0], f.candidates[0]]);
			expect(f.candidates).toHaveLength(1);
			expect(f.internals.workers.get("resident")).toBe(resident);
			expect(resident.descriptor.lifecycle).toBe("ready");
			expect(residentEnv.FIXTURE_REPO).toBe("1");
			expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
			const newEnv = await f.create();
			expect(newEnv).toMatchObject({ FIXTURE_REPO: "2", HOME: home });
			expect(newEnv.FIXTURE_ONLY_REPO).toBeUndefined();
			expect(f.log()).toContain('changed=["FIXTURE_REPO","FIXTURE_ONLY_REPO"] ignored=["HOME"]');
		} finally {
			f.internals.workers.delete("resident");
		}
	}));

it("does not change the environment on an empty watch export", () =>
	fixture(async (f) => {
		await startWatch(f);
		const calls = mockWatchCommands(f);
		writeFileSync(join(f.root, "export"), "");
		const before = { ...process.env };
		const log = f.log();
		await vi.advanceTimersByTimeAsync(WATCH_PERIOD);
		expect(calls()).toEqual(["status", "export"]);
		expect(process.env).toEqual(before);
		expect(f.log()).toBe(log);
	}));

it("deduplicates a refused watch status until it is allowed again", () =>
	fixture(async (f) => {
		await startWatch(f);
		const calls = mockWatchCommands(f);
		const path = join(f.root, "status");
		const allowed = readFileSync(path);
		const ancestor = JSON.stringify({ state: { foundRC: { path: join(dirname(f.root), ".envrc"), allowed: 0 } } });
		writeFileSync(path, ancestor);
		writeFileSync(join(f.root, "export"), '{"FIXTURE_REPO":"2"}');
		await vi.advanceTimersByTimeAsync(2 * WATCH_PERIOD);
		expect(calls()).toEqual(["status", "status"]);
		expect(process.env.FIXTURE_REPO).toBe("1");
		expect(f.log().match(/status names another file/g)).toHaveLength(1);
		writeFileSync(path, allowed);
		await vi.advanceTimersByTimeAsync(WATCH_PERIOD);
		expect(process.env.FIXTURE_REPO).toBe("2");
		writeFileSync(path, ancestor);
		await vi.advanceTimersByTimeAsync(WATCH_PERIOD);
		expect(calls()).toEqual(["status", "status", "status", "export", "status"]);
		expect(f.log().match(/status names another file/g)).toHaveLength(2);
	}));

it("skips a tick while an environment check is in flight", () =>
	fixture(async (f) => {
		await startWatch(f);
		const status = createDeferred();
		const exported = createDeferred();
		const calls = mockWatchCommands(f, { status: status.promise, export: exported.promise });
		writeFileSync(join(f.root, "export"), '{"FIXTURE_REPO":"2"}');
		await vi.advanceTimersByTimeAsync(WATCH_PERIOD + 9_000);
		expect(calls()).toEqual(["status"]);
		status.resolve();
		await vi.advanceTimersByTimeAsync(WATCH_PERIOD - 9_000);
		expect(calls()).toEqual(["status", "export"]);
		expect(process.env.FIXTURE_REPO).toBe("1");
		exported.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(process.env.FIXTURE_REPO).toBe("2");
	}));

it.each([
	["failed export", "export: unsuccessful exit"],
	["timed-out export", "export: timed out"],
	["pending approval", "direnv pending approval"],
] as const)("keeps the last good environment and stops watching after %s", (kind, reason) =>
	fixture(async (f) => {
		writeFileSync(join(f.root, "export"), '{"FIXTURE_REPO":"2"}');
		const { clears, timer } = await startWatch(f);
		const exported = createDeferred();
		const timeout = kind === "timed-out export";
		const calls = mockWatchCommands(f, timeout ? { export: exported.promise } : {});
		vi.spyOn(process, "kill").mockReturnValue(true);
		writeFileSync(
			join(f.root, "export"),
			JSON.stringify({ FIXTURE_REPO: "bad", ...(kind === "pending approval" && { DIRENV_REQUIRED: "needed" }) }),
		);
		if (kind === "failed export") writeFileSync(join(f.root, "export-fails"), "");
		await vi.advanceTimersByTimeAsync(WATCH_PERIOD);
		expect(calls()).toEqual(["status", "export"]);
		if (timeout) {
			await vi.advanceTimersByTimeAsync(10_000);
			exported.resolve();
			await vi.advanceTimersByTimeAsync(0);
		}
		await vi.advanceTimersByTimeAsync(2 * WATCH_PERIOD);
		expect(calls()).toEqual(["status", "export"]);
		expect(clears).toHaveBeenCalledWith(timer);
		expect(f.log().split(reason)).toHaveLength(2);
		expect(process.env.DIRENV_REQUIRED).toBeUndefined();
		expect((await f.create()).FIXTURE_REPO).toBe("2");
	}),
);

it.each([
	["fallback", 0, 1, "DIRENV_DISABLE set"],
	["pending start", 2, 1, "direnv pending approval"],
	["failed start", 2, 0, "direnv loaded"],
	["unknown root", 0, 1, "no known root"],
] as const)("starts no environment timer after %s", (kind, initialCalls, initialIntervals, source) =>
	fixture(
		async (f) => {
			const { intervals } = watchClock();
			if (kind === "fallback") process.env.DIRENV_DISABLE = "1";
			if (kind === "pending start") writeFileSync(join(f.root, "export"), '{"DIRENV_REQUIRED":"needed"}');
			if (kind === "failed start") {
				vi.spyOn(f.internals, "listen").mockRejectedValueOnce(new Error("test listen failure"));
				await expect(f.start()).rejects.toThrow("test listen failure");
			} else await f.start();
			expect(f.log()).toContain(`Repository environment: ${source}`);
			await vi.advanceTimersByTimeAsync(2 * WATCH_PERIOD);
			expect(f.spawn).toHaveBeenCalledTimes(initialCalls);
			expect(intervals).toHaveBeenCalledTimes(initialIntervals);
		},
		kind === "unknown root" ? "unknown" : "root",
	),
);

it.each(["shutdown", "lease loss"] as const)("cancels an in-flight environment check on %s", (kind) =>
	fixture(async (f) => {
		const { clears, timer } = await startWatch(f);
		const exported = createDeferred();
		const calls = mockWatchCommands(f, { export: exported.promise });
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		writeFileSync(join(f.root, "export"), '{"FIXTURE_REPO":"late"}');
		await vi.advanceTimersByTimeAsync(WATCH_PERIOD);
		expect(calls()).toEqual(["status", "export"]);
		const log = f.log();
		if (kind === "shutdown") {
			vi.spyOn(process, "exit").mockImplementation(() => {
				throw new Error("test exit");
			});
			await expect(f.internals.shutdown(0, { kind: "handoff" })).rejects.toThrow("test exit");
		} else {
			vi.spyOn(process, "exit").mockReturnValue(undefined as never);
			f.internals.socketLease.recordCompromise(new Error("test lease lost"));
			await f.internals.cleanupSupervisorResources();
		}
		expect(clears).toHaveBeenCalledWith(timer);
		expect(kill.mock.calls.filter(([pid]) => Math.abs(pid) === WATCH_CHILD_PID)).toEqual([
			[-WATCH_CHILD_PID, "SIGINT"],
			[-WATCH_CHILD_PID, "SIGKILL"],
		]);
		exported.resolve();
		await vi.advanceTimersByTimeAsync(2 * WATCH_PERIOD);
		expect(calls()).toEqual(["status", "export"]);
		expect(process.env.FIXTURE_REPO).toBe("1");
		expect(f.log().slice(log.length)).not.toContain("Repository environment");
	}),
);
