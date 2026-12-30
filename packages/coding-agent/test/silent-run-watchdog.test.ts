import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canSignalPid } from "../src/utils/child-process.js";
import { createSilentRunReporter } from "./silent-run-watchdog.js";

const vitestCli = fileURLToPath(new URL("../../../node_modules/vitest/vitest.mjs", import.meta.url));
const fixtureConfig = fileURLToPath(new URL("./fixtures/silent-run/vitest.config.ts", import.meta.url));

const file = { moduleId: "/a.test.ts", relativeModuleId: "a.test.ts" } as never;

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function startReporter(stop: () => void) {
	vi.useFakeTimers();
	vi.spyOn(console, "error").mockImplementation(() => {});
	const reporter = createSilentRunReporter(60_000, stop);
	reporter.onInit?.({} as never);
	return reporter;
}

// test-policy: allow conditional-or-disabled-test -- the watchdog is off on Windows, which has no `ps`
const itWithPs = it.skipIf(process.platform === "win32");

describe("silent run watchdog", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	itWithPs.each(["import", "test"])("ends a run stuck in a loop at %s and all its processes", async (stuckAt) => {
		const dir = mkdtempSync(join(tmpdir(), "silent-run-"));
		const pidFile = join(dir, "pids");
		const env: NodeJS.ProcessEnv = { ...process.env, STUCK_AT: stuckAt, STUCK_PIDS: pidFile };
		for (const key of Object.keys(env)) if (key.startsWith("VITEST")) delete env[key];
		let pids: number[] = [];
		try {
			const run = await new Promise<{ code: unknown; output: string }>((resolve) => {
				const args = [vitestCli, "--run", "--config", fixtureConfig, "--reporter=dot"];
				execFile(process.execPath, args, { env, timeout: 25_000 }, (error, stdout, stderr) =>
					resolve({ code: error?.code, output: stdout + stderr }),
				);
			});
			pids = readFileSync(pidFile, "utf8").split(" ").map(Number);
			expect(run.output).toContain("Files still running:\n  stuck.fixture.ts");
			expect(run.output).not.toContain("Could not kill");
			expect(run.code).toBe(1);
			expect(pids.filter(isAlive)).toEqual([]);
		} finally {
			for (const pid of pids.filter(canSignalPid)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// Already gone, as expected.
				}
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	itWithPs("kills the other processes when one cannot be killed", async () => {
		const children = [1, 2].map(() => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]));
		const [refused, other] = children;
		const otherExit = new Promise((resolve) => other?.once("exit", (_code, signal) => resolve(signal)));
		const kill = process.kill.bind(process);
		vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === refused?.pid) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
			return kill(pid, signal);
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			const reporter = createSilentRunReporter(60_000);
			reporter.onInit?.({} as never);
			reporter.onTestModuleQueued?.(file);
			vi.advanceTimersByTime(60_000);
			expect(await otherExit).toBe("SIGKILL");
			expect(errors).toHaveBeenLastCalledWith(expect.stringContaining(`${refused?.pid}: Error: kill EPERM`));
		} finally {
			vi.restoreAllMocks();
			for (const child of children) child.kill("SIGKILL");
		}
	});

	it("restarts the limit on each event and ignores time with no file running", () => {
		const stop = vi.fn();
		const reporter = startReporter(stop);
		vi.advanceTimersByTime(120_000);
		reporter.onTestModuleQueued?.(file);
		vi.advanceTimersByTime(59_000);
		reporter.onTestCaseReady?.({} as never);
		vi.advanceTimersByTime(59_000);
		expect(stop).not.toHaveBeenCalled();
		reporter.onTestModuleEnd?.(file);
		vi.advanceTimersByTime(120_000);
		expect(stop).not.toHaveBeenCalled();
	});

	it("forgets killed files, but tries again after a failed kill", () => {
		const stop = vi.fn().mockImplementationOnce(() => {
			throw new Error("ps failed");
		});
		startReporter(stop).onTestModuleQueued?.(file);
		vi.advanceTimersByTime(60_000);
		expect(stop).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(59_000);
		expect(stop).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1_000);
		expect(stop).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(120_000);
		expect(stop).toHaveBeenCalledTimes(2);
	});

	it("forgets files without an end event when the run ends, and keeps one timer", () => {
		const stop = vi.fn();
		const reporter = startReporter(stop);
		reporter.onInit?.({} as never);
		reporter.onTestModuleQueued?.(file);
		vi.advanceTimersByTime(59_000);
		expect(stop).not.toHaveBeenCalled();
		reporter.onTestRunEnd?.([], [], "interrupted");
		vi.advanceTimersByTime(120_000);
		expect(stop).not.toHaveBeenCalled();
	});
});
