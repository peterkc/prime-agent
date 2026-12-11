import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toolState = vi.hoisted(() => ({
	toolsDir: "",
	platform: "linux",
	architecture: "x64",
	extractZip: async (_source: string, _directory: string): Promise<void> => {},
}));

vi.mock("../src/config.js", () => ({
	APP_NAME: "prime-agent",
	getBinDir: () => (toolState.toolsDir ||= mkdtempSync(join(os.tmpdir(), "prime-agent-tools-manager-"))),
}));

vi.mock("os", async (importOriginal) => ({
	...(await importOriginal<typeof os>()),
	arch: () => toolState.architecture,
	platform: () => toolState.platform,
}));

vi.mock("../src/utils/extract-tool-zip.js", () => ({
	extractToolZip: (source: string, directory: string) => toolState.extractZip(source, directory),
}));

import { ensureTool, ensureToolWithStatus, getToolPath } from "../src/utils/tools-manager.js";

const originalPath = process.env.PATH;
const pathDir = join(toolState.toolsDir, "path");

function writeExecutable(filePath: string, exitCode = 0): void {
	writeFileSync(filePath, `#!/bin/sh\nexit ${exitCode}\n`, "utf8");
	chmodSync(filePath, 0o755);
}

describe("tools manager", () => {
	beforeEach(() => {
		rmSync(toolState.toolsDir, { recursive: true, force: true });
		mkdirSync(pathDir, { recursive: true });
		vi.stubEnv("PATH", pathDir);
		vi.stubEnv("PI_OFFLINE", undefined);
		toolState.platform = "linux";
		toolState.architecture = "x64";
		toolState.extractZip = async () => {};
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		rmSync(toolState.toolsDir, { recursive: true, force: true });
	});

	it("accepts managed and PATH tools only when their version check succeeds", () => {
		const managedPath = join(toolState.toolsDir, "rg");
		writeExecutable(managedPath);
		expect(getToolPath("rg")).toBe(managedPath);

		writeExecutable(managedPath, 1);
		const pathBinary = join(pathDir, "rg");
		writeExecutable(pathBinary);
		expect(getToolPath("rg")).toBe("rg");

		writeExecutable(pathBinary, 1);
		expect(getToolPath("rg")).toBeNull();
	});

	it.each([
		["reports a downloaded binary that passes its version check", 0, { status: "available" }, true],
		[
			"removes a downloaded binary that fails its version check",
			1,
			{ status: "unavailable", reason: "download_failed" },
			false,
		],
	])("%s", async (_label, extractedExitCode, expected, kept) => {
		toolState.platform = "win32";
		// A stale binary from an earlier run must not short-circuit the download.
		writeExecutable(join(toolState.toolsDir, "rg.exe"), 1);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ tag_name: "15.1.0" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		toolState.extractZip = async (_source, directory) => {
			writeExecutable(join(directory, "rg.exe"), extractedExitCode);
		};

		await expect(ensureToolWithStatus("rg")).resolves.toMatchObject(expected);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(existsSync(join(toolState.toolsDir, "rg.exe"))).toBe(kept);
	});

	it.each(["darwin", "linux"])("installs a %s tar.gz helper unchanged (#179)", async (platform) => {
		toolState.platform = platform;
		const fixtureFile = join(toolState.toolsDir, "fixture.tar.gz");
		writeExecutable(join(toolState.toolsDir, "fd"));
		execFileSync("tar", ["czf", fixtureFile, "-C", toolState.toolsDir, "fd"], {
			env: { ...process.env, PATH: originalPath },
		});
		rmSync(join(toolState.toolsDir, "fd"));
		// GNU tar uses gzip from PATH; expose only those two programs.
		for (const program of ["tar", "gzip"]) {
			const executable = execFileSync("which", [program], {
				encoding: "utf8",
				env: { ...process.env, PATH: originalPath },
			}).trim();
			symlinkSync(executable, join(pathDir, program), "file");
		}
		const bytes = readFileSync(fixtureFile);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({ tag_name: "v10.3.0" })))
			.mockResolvedValueOnce(new Response(new Uint8Array(bytes)));
		vi.stubGlobal("fetch", fetchMock);
		const mustNotExtractZip = vi.fn();
		toolState.extractZip = mustNotExtractZip;
		const localPath = join(toolState.toolsDir, "fd");
		await expect(ensureTool("fd")).resolves.toBe(localPath);
		expect(readFileSync(localPath, "utf8")).toBe("#!/bin/sh\nexit 0\n");
		expect(fetchMock.mock.calls[1]?.[0]).toBe(
			`https://github.com/sharkdp/fd/releases/download/v10.3.0/fd-v10.3.0-x86_64-${platform === "darwin" ? "apple-darwin" : "unknown-linux-gnu"}.tar.gz`,
		);
		expect(mustNotExtractZip).not.toHaveBeenCalled();
	});

	it("preserves the path-only and status APIs for unavailable helpers (#179)", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		await expect(ensureTool("fd")).resolves.toBeUndefined();
		await expect(ensureToolWithStatus("rg")).resolves.toMatchObject({ status: "unavailable", reason: "offline" });
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
