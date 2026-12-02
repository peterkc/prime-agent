import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_AGENT_DIR, ENV_PREFIX } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const runtime = fileURLToPath(new URL("../runtime", import.meta.url));
const venvVariable = `${ENV_PREFIX}_KERNEL_VENV`;
const pythonVariable = `${ENV_PREFIX}_KERNEL_PYTHON`;
let dir: string;
let path: string;
let log: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "prime-kernel-setup-"));
	path = join(dir, "bin");
	log = join(dir, "uv.log");
	for (const name of ["home", "agent", "bin"]) mkdirSync(join(dir, name));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function uvStub() {
	writeFileSync(
		join(path, "uv"),
		`#!/bin/sh\nprintf '%s\\n' "$PWD" "$UV_PROJECT_ENVIRONMENT" "$@" > "${log}"\n/bin/mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"\n: > "$UV_PROJECT_ENVIRONMENT/bin/python"\n`,
		{ mode: 0o700 },
	);
}

function cli(args: string[], venv?: string, input = "") {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: join(dir, "home"),
		PATH: `${path}:/usr/bin:/bin`,
		[ENV_AGENT_DIR]: join(dir, "agent"),
	};
	delete env[pythonVariable];
	if (venv === undefined) delete env[venvVariable];
	else env[venvVariable] = venv;
	return spawnSync(process.execPath, [entry, ...args], { env, cwd: dir, input, encoding: "utf8", timeout: 10_000 });
}

describe("kernel setup", () => {
	it.each(["default", "agent-dir", "override"] as const)("AC-30: installs into the %s environment", (mode) => {
		uvStub();
		const expected =
			mode === "override"
				? join(dir, "custom-venv")
				: join(dir, mode === "agent-dir" ? "other-agent" : "agent", "kernel-venv");
		const args =
			mode === "agent-dir"
				? ["--agent-dir", "unused", "kernel", "setup", "--agent-dir", "other-agent"]
				: ["kernel", "setup"];
		const result = cli(args, mode === "override" ? "custom-venv" : undefined);
		expect(result.status, result.stderr).toBe(0);
		expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
			runtime,
			expected,
			"sync",
			"--locked",
			"--python",
			"3.14",
		]);
		expect(existsSync(join(expected, "bin", "python"))).toBe(true);
	});

	it("AC-30: missing uv reports its installation page without creating a venv", () => {
		const result = cli(["kernel", "setup"]);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/uv is missing/i);
		expect(result.stderr).toContain("https://docs.astral.sh/uv/getting-started/installation/");
		expect(existsSync(join(dir, "agent", "kernel-venv"))).toBe(false);
	});

	it("AC-30: extra arguments fail before invoking uv", () => {
		uvStub();
		const result = cli(["kernel", "setup", "extra"]);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/Usage:.*kernel setup/);
		expect(existsSync(log)).toBe(false);
		expect(existsSync(join(dir, "agent", "kernel-venv"))).toBe(false);
	});

	it.each([true, false])("AC-30: session startup with uv=%s does not install or warn", (withUv) => {
		if (withUv) uvStub();
		const result = cli(
			["--mode", "rpc", "--offline", "--no-session"],
			undefined,
			'{"type":"get_state","id":"state"}\n',
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain('"id":"state"');
		expect(result.stdout + result.stderr).not.toMatch(/kernel setup|uv is missing|install.*uv/i);
		expect(existsSync(log)).toBe(false);
		expect(existsSync(join(dir, "agent", "kernel-venv"))).toBe(false);
	});
});
