import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const vitest = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
const cwd = resolve(__dirname, "..");

function runSetupFiles(dir: string, overrides: NodeJS.ProcessEnv = {}) {
	const home = join(dir, "home");
	mkdirSync(home);
	for (const name of ["first", "second"]) {
		writeFileSync(
			join(dir, `${name}.test.ts`),
			`import { existsSync, writeFileSync } from "node:fs";
			import { homedir } from "node:os";
			import { delimiter, dirname, join } from "node:path";
			it("records the worker environment", () => {
				const paths = (process.env.PATH ?? "").split(delimiter);
				const uvPath = paths.map(dir => join(dir, process.platform === "win32" ? "uv.exe" : "uv")).find(existsSync);
				writeFileSync(${JSON.stringify(join(dir, name))}, JSON.stringify({
					uvVisible: Boolean(uvPath),
					claudeVisible: paths.some(dir => existsSync(join(dir, "claude"))),
					home: homedir(),
					agent: process.env.PRIME_AGENT_CODING_AGENT_DIR,
					venv: process.env.PRIME_AGENT_KERNEL_VENV,
					rootExists: process.env.PRIME_AGENT_KERNEL_VENV
						? existsSync(dirname(process.env.PRIME_AGENT_KERNEL_VENV))
						: false,
					python: process.env.PRIME_AGENT_KERNEL_PYTHON,
				}));
			});`,
		);
	}
	const child = spawnSync(process.execPath, [vitest, "run", "--dir", dir, "--maxWorkers=2"], {
		cwd,
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			HOME: home,
			USERPROFILE: home,
			TMPDIR: dir,
			TEMP: dir,
			PRIME_AGENT_CODING_AGENT_DIR: join(home, "unused-agent"),
			...overrides,
		},
		encoding: "utf8",
		timeout: 20_000,
	});
	expect(child.status, `${child.error ?? ""}\n${child.stdout}\n${child.stderr}`).toBe(0);
	return ["first", "second"].map((name) => {
		const env: {
			home: string;
			agent: string;
			venv?: string;
			python?: string;
			rootExists: boolean;
			uvVisible: boolean;
			claudeVisible: boolean;
		} = JSON.parse(readFileSync(join(dir, name), "utf8"));
		expect(env.home).toBe(home);
		expect(dirname(env.agent)).toBe(dir);
		expect(existsSync(env.agent)).toBe(false);
		return env;
	});
}

describe("coding-agent test setup (pi-hid6k)", () => {
	it("shares one temporary kernel venv across files and removes it after the run", () => {
		const dir = mkdtempSync(join(tmpdir(), "kernel-env-test-"));
		try {
			const [first, second] = runSetupFiles(dir);
			expect(first.agent).not.toBe(second.agent);
			expect(first.venv).toBeDefined();
			expect(second.venv).toBe(first.venv);
			expect(first.rootExists).toBe(true);
			expect(second.rootExists).toBe(true);
			expect(dirname(dirname(first.venv!))).toBe(dir);
			expect(existsSync(dirname(first.venv!))).toBe(false);
			expect(first.python).toBeUndefined();
			expect(second.python).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each(["PRIME_AGENT_KERNEL_VENV", "PRIME_AGENT_KERNEL_PYTHON"])("keeps a caller-supplied %s", (key) => {
		const dir = mkdtempSync(join(tmpdir(), "kernel-env-test-"));
		try {
			const override = join(dir, "caller-owned");
			mkdirSync(override);
			for (const env of runSetupFiles(dir, { [key]: override })) {
				expect({ venv: env.venv, python: env.python }).toEqual(
					key === "PRIME_AGENT_KERNEL_VENV" ? { venv: override } : { python: override },
				);
			}
			expect(existsSync(override)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each([true, false])("keeps Claude hidden and finds uv only when present (%s)", (withUv) => {
		const dir = mkdtempSync(join(tmpdir(), "kernel-env-test-"));
		try {
			const bin = join(dir, "bin");
			mkdirSync(bin);
			writeFileSync(join(bin, "claude"), "fixture", { mode: 0o755 });
			writeFileSync(join(bin, "node"), "fixture", { mode: 0o755 });
			if (withUv)
				writeFileSync(join(bin, process.platform === "win32" ? "uv.exe" : "uv"), "fixture", { mode: 0o755 });
			for (const env of runSetupFiles(dir, { PATH: bin })) {
				expect(env.uvVisible).toBe(withUv);
				expect(env.claudeVisible).toBe(false);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
