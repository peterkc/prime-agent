import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSilentRunReporter } from "./silent-run-watchdog.js";

const vitestCli = fileURLToPath(new URL("../../../node_modules/vitest/vitest.mjs", import.meta.url));
const fixtureConfig = fileURLToPath(new URL("./fixtures/silent-run/vitest.config.ts", import.meta.url));

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("silent run watchdog", () => {
	afterEach(() => vi.useRealTimers());

	it.each(["import", "test"])("ends a run stuck in a loop at %s and every process it started", async (stuckAt) => {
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
			expect(run.code).toBe(1);
			expect(pids.filter(isAlive)).toEqual([]);
		} finally {
			for (const pid of pids.filter(isAlive)) process.kill(pid, "SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("restarts the limit on each event and ignores time with no file running", () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => {});
		const stop = vi.fn();
		const reporter = createSilentRunReporter(60_000, stop);
		const file = { moduleId: "/a.test.ts", relativeModuleId: "a.test.ts" } as never;
		reporter.onInit?.({} as never);
		vi.advanceTimersByTime(120_000);
		reporter.onTestModuleQueued?.(file);
		vi.advanceTimersByTime(59_000);
		reporter.onTestCaseReady?.({} as never);
		vi.advanceTimersByTime(59_000);
		expect(stop).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1_000);
		expect(stop).toHaveBeenCalledOnce();
		reporter.onTestModuleEnd?.(file);
		vi.advanceTimersByTime(120_000);
		expect(stop).toHaveBeenCalledOnce();
	});
});
