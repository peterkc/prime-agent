import { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

const recordedWindowsHide = vi.hoisted(() => [] as Array<boolean | undefined>);

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const wrap =
		<A extends unknown[], R>(fn: (...args: A) => R, optionsIndex: number) =>
		(...args: A): R => {
			recordedWindowsHide.push((args[optionsIndex] as { windowsHide?: boolean } | undefined)?.windowsHide);
			return fn(...args);
		};
	return {
		...actual,
		spawn: vi.fn(wrap(actual.spawn, 2)),
		spawnSync: wrap(actual.spawnSync, 2),
		execSync: wrap(actual.execSync, 1),
		execFileSync: wrap(actual.execFileSync, 2),
		execFile: wrap(actual.execFile, 2),
	};
});

import { execCommand } from "../src/core/exec.js";
import { killOrphanProcess } from "../src/core/orphan-process-journal.js";
import {
	execFileHidden,
	execFileSyncHidden,
	execSyncHidden,
	isProcessAlive,
	isZombieProcess,
	processGroupExists,
	processGroupHasLiveMember,
	signalProcessGroupIfHeld,
	signalProcessGroupOrProcess,
	spawnHidden,
	spawnSyncHidden,
	waitForChildProcess,
} from "../src/utils/child-process.js";
import { killProcessTree } from "../src/utils/shell.js";
import { spawnZombieProcess } from "./fixtures/zombie-process.js";

const SIGKILL_EXIT_CODE = 128 + constants.signals.SIGKILL;

async function waitForFile(path: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!existsSync(path)) {
		if (Date.now() >= deadline) throw new Error("Child did not become ready");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("execCommand output", () => {
	it("reports spawn errors in stderr (pi #11085)", async () => {
		const result = await execCommand("pi-command-that-does-not-exist-11085", [], process.cwd());

		expect(result).toMatchObject({ stdout: "", code: 1, killed: false });
		expect(result.stderr).toMatch(/ENOENT/);
	});

	it("reports a spawn that fails without file descriptors (peterkc/prime-agent#594)", async () => {
		// Node returns such a child before it creates the streams, then emits "error" on the next tick.
		const child = new ChildProcess();
		const error = Object.assign(new Error("spawn mock-command EMFILE"), { code: "EMFILE" });
		vi.mocked(spawn).mockImplementationOnce(() => {
			process.nextTick(() => child.emit("error", error));
			return child;
		});

		expect(await execCommand("mock-command", [], process.cwd())).toEqual({
			stdout: "",
			stderr: "spawn mock-command EMFILE",
			code: 1,
			killed: false,
		});
	});

	it("keeps stderr empty when a command exits silently (pi #11085)", async () => {
		const result = await execCommand(process.execPath, ["-e", "process.exit(1)"], process.cwd());

		expect(result).toEqual({ stdout: "", stderr: "", code: 1, killed: false });
	});

	it.each([
		{
			name: "decodes split UTF-8 on both streams",
			chunks: [Buffer.from([0xe4]), Buffer.from([0xbd, 0xa0, 0xe5, 0xa5, 0xbd])],
			error: undefined,
			expected: "你好",
		},
		{
			name: "flushes both UTF-8 tails on success",
			chunks: [Buffer.from([0xe4, 0xbd])],
			error: undefined,
			expected: "\uFFFD",
		},
		{
			name: "flushes both UTF-8 tails on failure",
			chunks: [Buffer.from([0xe4, 0xbd])],
			error: new Error("wait failed"),
			expected: "\uFFFD",
		},
	])("$name (pi #11312)", async ({ chunks, error, expected }) => {
		const child = new ChildProcess();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		child.stdout = stdout;
		child.stderr = stderr;
		vi.mocked(spawn).mockReturnValueOnce(child);
		try {
			const resultPromise = execCommand("mock-command", [], process.cwd());
			for (const chunk of chunks) {
				stdout.write(chunk);
				stderr.write(chunk);
			}
			if (error) child.emit("error", error);
			else child.emit("close", 0);

			expect(await resultPromise).toEqual({
				stdout: expected,
				stderr: expected,
				code: error ? 1 : 0,
				killed: false,
			});
		} finally {
			stdout.destroy();
			stderr.destroy();
		}
	});
});

describe.skipIf(process.platform === "win32")("execCommand", () => {
	it("force kills a process that ignores SIGTERM and cleans up the fallback timer", async () => {
		const testDir = mkdtempSync(join(tmpdir(), "prime-agent-exec-test-"));
		const readyFile = join(testDir, "ready");
		const controller = new AbortController();
		let resultPromise: Promise<Awaited<ReturnType<typeof execCommand>>> | undefined;
		try {
			resultPromise = execCommand(
				process.execPath,
				[
					"-e",
					`const { writeFileSync } = require("node:fs"); process.on("SIGTERM", () => {}); writeFileSync(process.argv[1], ""); setInterval(() => {}, 1000);`,
					readyFile,
				],
				process.cwd(),
				{ signal: controller.signal },
			);
			await waitForFile(readyFile);

			vi.useFakeTimers();
			controller.abort();

			await vi.advanceTimersByTimeAsync(5000);
			const result = await resultPromise;

			expect(result.killed).toBe(true);
			expect(result.code).toBe(SIGKILL_EXIT_CODE);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
			controller.abort();
			await resultPromise;
			rmSync(testDir, { recursive: true, force: true });
		}
	});
});

describe("process lifecycle", () => {
	it("reports signaled already-exited children as failures", async () => {
		const child = Object.assign(new EventEmitter(), {
			stdout: null,
			stderr: null,
			exitCode: null,
			signalCode: "SIGTERM" as NodeJS.Signals,
		});

		await expect(waitForChildProcess(child as unknown as ChildProcess)).resolves.toBe(143);
	});

	it("separates live processes from exited ones", async () => {
		expect(isProcessAlive(process.pid)).toBe(true);
		expect(isZombieProcess(process.pid)).toBe(false);

		const child = spawn(process.execPath, ["--eval", "process.exit(0)"], { stdio: "ignore" });
		await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
		expect(isProcessAlive(child.pid!)).toBe(false);
	});

	// test-policy: allow conditional-or-disabled-test -- Windows has no POSIX zombie or process-group semantics
	it.skipIf(process.platform === "win32")(
		"treats an unreaped zombie as dead and not a live group member",
		async () => {
			// setpgrp makes the zombie its group's only member: the group exists, but a
			// stop waiting on it must complete because nothing is left running.
			const { zombiePid, dispose } = await spawnZombieProcess("setpgrp(0, 0);");
			try {
				expect(isZombieProcess(zombiePid)).toBe(true);
				expect(isProcessAlive(zombiePid)).toBe(false);
				expect(processGroupExists(zombiePid)).toBe(true);
				expect(processGroupHasLiveMember(zombiePid)).toBe(false);
			} finally {
				dispose();
			}
		},
	);

	// test-policy: allow conditional-or-disabled-test -- Windows has no POSIX detached process-group signaling
	it.skipIf(process.platform === "win32")("keeps a process group alive after its leader exits", async () => {
		const childless = spawn("sh", ["-c", "exit 0"], { detached: true, stdio: "ignore" });
		const childlessExited = new Promise<void>((resolveExit) => childless.once("exit", () => resolveExit()));
		const leader = spawn("sh", ["-c", "sleep 30 & echo started"], {
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const leaderExited = new Promise<void>((resolveExit) => leader.once("exit", () => resolveExit()));
		const leaderStdout = leader.stdout;
		if (!leaderStdout) throw new Error("Expected piped stdout from the process-group leader");
		const pgid = leader.pid!;
		try {
			await new Promise<void>((resolveStart) => leaderStdout.once("data", () => resolveStart()));
			await leaderExited;
			expect(isProcessAlive(pgid)).toBe(false);
			expect(processGroupExists(pgid)).toBe(true);
			expect(processGroupHasLiveMember(pgid)).toBe(true);
			// A held group signals; a fully-gone group refuses (pgid-reuse gate).
			expect(signalProcessGroupIfHeld(pgid, "SIGKILL")).toBe(true);
			await childlessExited;
			expect(processGroupExists(childless.pid!)).toBe(false);
			expect(signalProcessGroupIfHeld(childless.pid!, "SIGKILL")).toBe(false);
		} finally {
			signalProcessGroupOrProcess(pgid, "SIGKILL");
		}
	});

	const signalers = [
		["signalProcessGroupOrProcess", (pid: number) => signalProcessGroupOrProcess(pid, "SIGKILL")],
		["signalProcessGroupIfHeld", (pid: number) => signalProcessGroupIfHeld(pid, "SIGKILL")],
		["killProcessTree", killProcessTree],
		["killOrphanProcess", killOrphanProcess],
	] as const;

	it.each(signalers)("peterkc/prime-agent#914 %s sends no signal for an invalid process number", (_name, signal) => {
		// Never a real signal: -1 would reach every process of the user. The probe with signal 0 always succeeds.
		vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		try {
			for (const pid of [1, 0, -1, -4321, 1.5, Number.NaN]) signal(pid);
			expect(kill.mock.calls.filter(([, name]) => name !== 0)).toEqual([]);
			signal(4321);
			expect(kill.mock.calls.filter(([, name]) => name !== 0)).toEqual([[-4321, "SIGKILL"]]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("peterkc/prime-agent#914 signalProcessGroupIfHeld reports an invalid process number as not held", () => {
		// The probe would succeed, so only the number check can refuse.
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		try {
			for (const pid of [1, 0, -1, -4321, 1.5, Number.NaN]) {
				expect(signalProcessGroupIfHeld(pid, "SIGKILL")).toBe(false);
			}
			expect(kill).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("peterkc/prime-agent#914 falls back to the process number only when it is valid", () => {
		const kill = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("ESRCH");
		});
		try {
			for (const pid of [1, 0, -4321]) signalProcessGroupOrProcess(pid, "SIGTERM");
			expect(kill).not.toHaveBeenCalled();
			signalProcessGroupOrProcess(4321, "SIGTERM");
			expect(kill.mock.calls).toEqual([
				[-4321, "SIGTERM"],
				[4321, "SIGTERM"],
			]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("forces windowsHide on every wrapped spawn/exec form", async () => {
		recordedWindowsHide.length = 0;
		const child = spawnHidden(process.execPath, ["--version"], { stdio: "ignore" });
		await waitForChildProcess(child);
		spawnSyncHidden(process.execPath, ["--version"], { stdio: "ignore" });
		execSyncHidden(`"${process.execPath}" --version`, { stdio: "ignore" });
		execFileSyncHidden(process.execPath, ["--version"], { stdio: "ignore" });
		await new Promise<void>((resolveDone) => {
			execFileHidden(process.execPath, ["--version"], {}, () => resolveDone());
		});
		expect(recordedWindowsHide).toEqual([true, true, true, true, true]);
	});
});
