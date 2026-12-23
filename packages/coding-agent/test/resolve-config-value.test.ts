import { existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	clearConfigValueCache,
	resolveConfigValue,
	resolveConfigValueOrThrowAsync,
	resolveConfigValueUncached,
	resolveConfigValueUncachedAsync,
} from "../src/core/resolve-config-value.ts";
import * as shellModule from "../src/utils/shell.ts";

describe("resolveConfigValue", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-config-value-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		clearConfigValueCache();
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
		clearConfigValueCache();
		vi.restoreAllMocks();
	});

	test("resolves literals, environment templates, and escapes", () => {
		process.env.TEST_CONFIG_LEFT = "left";
		process.env.TEST_CONFIG_RIGHT = "right";
		try {
			expect(resolveConfigValue("literal-key")).toBe("literal-key");
			expect(resolveConfigValue("$TEST_CONFIG_LEFT")).toBe("left");
			expect(resolveConfigValue("$" + "{TEST_CONFIG_LEFT}_$TEST_CONFIG_RIGHT")).toBe("left_right");
			expect(resolveConfigValue("$$TEST_CONFIG_LEFT")).toBe("$TEST_CONFIG_LEFT");
			expect(resolveConfigValue("$!literal-$TEST_CONFIG_RIGHT")).toBe("!literal-right");
		} finally {
			delete process.env.TEST_CONFIG_LEFT;
			delete process.env.TEST_CONFIG_RIGHT;
		}
	});

	test("uses credential-scoped environment before process.env", () => {
		process.env.TEST_CONFIG_SCOPED = "process";
		try {
			expect(resolveConfigValue("$TEST_CONFIG_SCOPED", { TEST_CONFIG_SCOPED: "credential" })).toBe("credential");
		} finally {
			delete process.env.TEST_CONFIG_SCOPED;
		}
	});

	test("executes shell commands and trims their output", () => {
		expect(resolveConfigValue("!echo '  spaced-key  '")).toBe("spaced-key");
		expect(resolveConfigValue("!printf 'line1\\nline2'")).toBe("line1\nline2");
		expect(resolveConfigValue("!echo 'hello world' | tr ' ' '-'")).toBe("hello-world");
	});

	test.each(["!exit 1", "!nonexistent-command-12345", "!printf ''"])(
		"returns undefined when command resolution fails: %s",
		(command) => {
			expect(resolveConfigValue(command)).toBeUndefined();
		},
	);

	test("caches successful and failed commands until explicitly cleared", () => {
		const counterFile = join(tempDir, "counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const success = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; echo value'`;

		expect(resolveConfigValue(success)).toBe("value");
		expect(resolveConfigValue(success)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("1");

		clearConfigValueCache();
		expect(resolveConfigValue(success)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("2");

		const failure = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; exit 1'`;
		expect(resolveConfigValue(failure)).toBeUndefined();
		expect(resolveConfigValue(failure)).toBeUndefined();
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("3");
	});

	test("does not cache environment values", () => {
		process.env.TEST_CONFIG_DYNAMIC = "first";
		try {
			expect(resolveConfigValue("$TEST_CONFIG_DYNAMIC")).toBe("first");
			process.env.TEST_CONFIG_DYNAMIC = "second";
			expect(resolveConfigValue("$TEST_CONFIG_DYNAMIC")).toBe("second");
		} finally {
			delete process.env.TEST_CONFIG_DYNAMIC;
		}
	});

	test("uncached resolution executes a command on every call", () => {
		const counterFile = join(tempDir, "uncached-counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const command = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; echo value'`;
		expect(resolveConfigValueUncached(command)).toBe("value");
		expect(resolveConfigValueUncached(command)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("2");
	});

	test("uses stdin when the configured Windows shell requires it", () => {
		if (process.platform === "win32") return;
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		vi.spyOn(shellModule, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-s"],
			commandTransport: "stdin",
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			const expansion = "$" + "{name}";
			expect(resolveConfigValueUncached(`!name='World'; echo "Hello, ${expansion}!"`)).toBe("Hello, World!");
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	// #12340: Git Bash cuts quoted arguments after about 8 KB and splits unquoted ones at newlines.
	const hostBash = process.platform === "win32" ? `${process.env.ProgramFiles}\\Git\\bin\\bash.exe` : "/bin/bash";
	test.skipIf(!existsSync(hostBash))("passes the command in an environment variable to Windows bash", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		const config = shellModule.getShellConfig(hostBash);
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		expect(config.commandTransport).toBe("env");
		vi.spyOn(shellModule, "getShellConfig").mockReturnValue(config);

		expect(resolveConfigValueUncached(`!# ${"a ".repeat(10_000)}\necho value`)).toBe("value");
		expect(resolveConfigValueUncached("!true\nfalse")).toBeUndefined();
	});

	test("async command resolution returns typed resolution errors on sync spawn failures instead of ReferenceError", async () => {
		for (const badCommand of ["!", "!echo secret\0value"]) {
			let caught: unknown;
			try {
				await resolveConfigValueOrThrowAsync(badCommand, 'MCP server "demo" header "Authorization"');
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).name).toBe("ConfigValueResolutionError");
			expect((caught as { safeMessage?: string }).safeMessage).toBe(
				'Failed to resolve MCP server "demo" header "Authorization" from shell command',
			);
			expect((caught as Error).message).not.toContain("before initialization");
		}
	});

	test("async stdin transport tolerates missing or early-exiting shells without unhandled stdin errors", async () => {
		const realPlatform = process.platform;
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const spy = vi.spyOn(shellModule, "getShellConfig");
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });

			spy.mockReturnValue({
				shell: join(tempDir, "missing-shell-executable"),
				args: ["-s"],
				commandTransport: "stdin",
			});
			expect(await resolveConfigValueUncachedAsync("!echo fallback-ok")).toBe(
				realPlatform === "win32" ? "fallback-ok" : undefined,
			);

			spy.mockReturnValue({
				shell: process.execPath,
				args: ["-e", "process.exit(0)"],
				commandTransport: "stdin",
			});
			expect(await resolveConfigValueUncachedAsync(`!${"x".repeat(256 * 1024)}`)).toBeUndefined();
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	test("async command resolution bounds stdout like maxBuffer and destroys streams on timeout", async () => {
		// Output over 1 MiB is rejected instead of buffering without limit.
		const bigCmd = `!${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(1024 * 1024 + 64))"`;
		expect(await resolveConfigValueUncachedAsync(bigCmd)).toBeUndefined();

		// Timeout destroys stdout immediately so a surviving grandchild cannot keep the pipe open.
		const pidFile = join(tempDir, "grandchild.pid");
		const pidTmpFile = join(tempDir, "grandchild.pid.tmp");
		const spawnGrandchild = join(tempDir, "spawn-grandchild.mjs");
		writeFileSync(
			spawnGrandchild,
			[
				'import { spawn } from "node:child_process";',
				'import { renameSync, writeFileSync } from "node:fs";',
				`const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", 1, "ignore"], detached: true });`,
				`writeFileSync(${JSON.stringify(pidTmpFile)}, String(child.pid));`,
				`renameSync(${JSON.stringify(pidTmpFile)}, ${JSON.stringify(pidFile)});`,
				"child.unref();",
				"setInterval(() => {}, 1000);",
			].join("\n"),
		);
		const readPid = () => {
			if (!existsSync(pidFile)) return undefined;
			const parsed = Number(readFileSync(pidFile, "utf-8").trim());
			return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
		};
		const beforePipes = process.getActiveResourcesInfo().filter((r) => r === "PipeWrap").length;
		// Fake only setTimeout/clearTimeout so real OS fs.watch detects the grandchild PID file deterministically.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let watcher: ReturnType<typeof watch> | undefined;
		try {
			const pidReady = new Promise<number>((resolvePid) => {
				const check = () => {
					const pid = readPid();
					if (pid !== undefined) resolvePid(pid);
				};
				watcher = watch(tempDir, check);
				check();
			});
			const pending = resolveConfigValueUncachedAsync(
				`!${JSON.stringify(process.execPath)} ${JSON.stringify(spawnGrandchild)}`,
			);
			const grandchildPid = await pidReady;
			watcher?.close();
			watcher = undefined;
			// Confirm the detached grandchild is live and holding stdout open before triggering timeout.
			expect(() => process.kill(grandchildPid, 0)).not.toThrow();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await pending).toBeUndefined();
			const afterPipes = process.getActiveResourcesInfo().filter((r) => r === "PipeWrap").length;
			expect(afterPipes).toBeLessThanOrEqual(beforePipes);
		} finally {
			watcher?.close();
			vi.useRealTimers();
			const grandchildPid = readPid();
			if (grandchildPid !== undefined) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		}
	});
});
