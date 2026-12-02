import childProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getWindowsProcessStartId, reapKernelOrphanProcesses } from "../src/orphan-process-journal.ts";

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

it.each([
	["D:\\Windows", "ready", "D:\\Windows"],
	["D:\\Windows", "timeout", "D:\\Windows"],
	[undefined, "ready", "C:\\Windows"],
] as const)("pi-dbmoi: queries System32 PowerShell for SystemRoot %s (%s)", (root, mode, windows) => {
	vi.stubEnv("SystemRoot", root);
	const exec = vi.spyOn(childProcess, "execFileSync").mockImplementation(() => {
		if (mode === "timeout") throw Object.assign(new Error("probe timed out"), { code: "ETIMEDOUT" });
		return "638995968000000000\r\n";
	});
	syncBuiltinESMExports();
	expect(getWindowsProcessStartId(42)).toBe(mode === "ready" ? "win:638995968000000000" : undefined);
	expect(exec).toHaveBeenCalledExactlyOnceWith(
		`${windows}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
		["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", expect.stringContaining("GetProcessById(42)")],
		expect.objectContaining({ cwd: `${windows}\\System32`, timeout: 5_000, windowsHide: true }),
	);
});

it("pi-dbmoi: refuses to run the Windows probe from a relative SystemRoot", () => {
	vi.stubEnv("SystemRoot", "D:Windows");
	const query = vi.fn(() => "638995968000000000");
	expect(getWindowsProcessStartId(42, query)).toBeUndefined();
	expect(query).not.toHaveBeenCalled();
});

it("pi-106yx: does not reap when ps cannot verify a journaled identity", () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-orphan-journal-"));
	try {
		const path = join(dir, "processes.jsonl");
		const pid = 2_147_000_000;
		const kernelPid = 42;
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				pid,
				ownerPid: process.pid,
				kernelPid,
				processStartId: "ps:Wed Dec  2 12:00:00 2026",
				active: true,
				recordedAt: "2026-12-02T12:00:00Z",
			}),
		);
		const exec = vi.spyOn(childProcess, "execFileSync").mockImplementation(() => {
			throw Object.assign(new Error("ps blocked"), { code: "EACCES" });
		});
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		syncBuiltinESMExports();
		reapKernelOrphanProcesses(kernelPid, path);
		expect(exec).toHaveBeenCalledExactlyOnceWith("ps", ["-p", String(pid), "-o", "lstart="], expect.any(Object));
		expect(kill).not.toHaveBeenCalled();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
