import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { getWindowsProcessStartId } from "../src/orphan-process-journal.ts";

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
