import childProcess, { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import {
	cleanupSessionResources,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	type AgentSessionRuntime,
	APP_NAME,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createMcpExtension,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ENV_PRODUCT_HOME,
	type ExtensionFactory,
	getAgentDir,
	type McpTransportFactory,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";
import { openHostedSession } from "../src/daemon/worker.ts";
import ipython from "../src/ipython.ts";
import { ReplKernelManager } from "../src/kernel/repl-manager.ts";
import {
	BASH_ACTIVITY_DISPLAY_MIME,
	DEFAULT_MAX_OUTPUT_CHARS,
	type ExecuteOptions,
	type ExecuteResult,
	isRecord,
} from "../src/kernel/shared.ts";
import { processGroupHasLiveMember } from "../src/utils/child-process.ts";

const python = fileURLToPath(new URL("../runtime/.venv/bin/python", import.meta.url));
const pythonVariable = `${ENV_PREFIX}_KERNEL_PYTHON`;
const venvVariable = `${ENV_PREFIX}_KERNEL_VENV`;
const cleanups: Array<() => Promise<void> | void> = [];

if (!existsSync(python))
	throw new Error("Missing kernel test interpreter. Run uv sync --locked in packages/prime/runtime.");
const check = childProcess.spawnSync(python, ["-c", "import rlm.repl, dill"], { encoding: "utf8" });
if (check.status !== 0) throw new Error(`Kernel test interpreter cannot import rlm.repl and dill: ${check.stderr}`);

afterEach(async () => {
	try {
		while (cleanups.length) await cleanups.pop()!();
	} finally {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	}
});

async function host(persisted = true, extensions: ExtensionFactory[] = [], tools: string[] | null = ["ipython"]) {
	vi.stubEnv(pythonVariable, python);
	const dir = mkdtempSync(join(tmpdir(), "prime-ipython-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	// ExtensionContext exposes no agentDir; getAgentDir reads this exported override.
	vi.stubEnv(ENV_AGENT_DIR, join(dir, "agent"));
	vi.stubEnv(ENV_PRODUCT_HOME, join(dir, "product"));
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: join(dir, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd: dir,
			agentDir: getAgentDir(),
			modelRuntime,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off" }),
			resourceLoaderOptions: {
				extensionFactories: [ipython, ...extensions],
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			},
		});
		return {
			...(await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model: faux.getModel(),
				...(tools ? { tools } : {}),
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const runtimes: AgentSessionRuntime[] = [];
	cleanups.push(async () => {
		for (const runtime of runtimes.reverse()) await runtime.dispose();
	});
	async function open(sessionManager: SessionManager) {
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: dir,
			agentDir: getAgentDir(),
			sessionManager,
		});
		runtimes.push(runtime);
		await runtime.session.bindExtensions({});
		return runtime;
	}
	const runtime = await open(
		persisted ? SessionManager.create(dir, join(dir, "sessions")) : SessionManager.inMemory(dir),
	);
	async function cell(code: string, current = runtime): Promise<ToolResultMessage> {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await current.session.prompt("Run the scripted Python cell.");
		const result = current.session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		if (!result) throw new Error("The faux model produced no ipython result");
		return result;
	}
	return { runtime, cell, dir, open, faux };
}

function text(result: ToolResultMessage): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

async function plainBashGate(afterReceive: string) {
	const connection = Promise.withResolvers<net.Socket>();
	const server = net.createServer((socket) => {
		cleanups.push(() => {
			socket.destroy();
		});
		connection.resolve(socket);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected a TCP address");
	const code = `import socket; s=socket.create_connection(('127.0.0.1', ${address.port})); s.recv(1); ${afterReceive}`;
	return { command: `exec ${JSON.stringify(python)} -c ${JSON.stringify(code)}`, connected: connection.promise };
}

function positiveProcessId(value: string): number {
	const pid = Number(value);
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid process ID: ${value}`);
	return pid;
}

function snapshot(runtime: AgentSessionRuntime): string {
	return join(getAgentDir(), "session-artifacts", runtime.session.sessionId, "kernel-state.dill");
}

function announcedRecovery(result: ToolResultMessage, path: string, manifestPath: string): string {
	const output = text(result);
	expect(output).toContain(path);
	expect(output).toContain(manifestPath);
	const planned = output.match(/^Recovery copy planned at (.+)$/m)?.[1];
	expect(planned).toMatch(`${path}.unrestored-`);
	return planned!;
}

interface KernelWire {
	readonly flushingSnapshotForDispose: boolean;
	writeLine(request: Record<string, unknown>): Promise<void>;
}

// Gate the final capture, not an earlier or concurrent debounced snapshot.
function holdFinalSnapshot(path: string) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const snapshotter = ReplKernelManager.prototype as unknown as {
		captureSnapshot(options?: { final?: boolean }): ReturnType<ReplKernelManager["snapshotState"]>;
	};
	const capture = snapshotter.captureSnapshot;
	const observations: string[] = [];
	vi.spyOn(snapshotter, "captureSnapshot").mockImplementation(async function (this: typeof snapshotter, options) {
		if (options?.final) {
			entered.resolve();
			await release.promise;
			observations.push("snapshot");
		}
		return capture.call(this, options);
	});
	const wire = ReplKernelManager.prototype as unknown as KernelWire;
	const write = wire.writeLine;
	vi.spyOn(wire, "writeLine").mockImplementation(function (this: KernelWire, request) {
		if (request.type === "shutdown") {
			expect(existsSync(path)).toBe(true);
			observations.push("shutdown");
		}
		return write.call(this, request);
	});
	cleanups.push(() => release.resolve());
	return { entered: entered.promise, release: release.resolve, observations };
}

describe("ipython extension boundary", () => {
	it.each([false, true])("AC-21/22: ignores inherited harness and depth state (persisted=%s)", async (persisted) => {
		const { cell, dir, runtime } = await host(persisted);
		const agent = getAgentDir();
		const global = join(dir, "foreign-global");
		const local = join(dir, "foreign-local");
		const inheritedSession = join(dir, "foreign-session");
		for (const path of [global, local, inheritedSession]) {
			mkdirSync(path);
			writeFileSync(join(path, "marker"), "foreign build");
		}
		vi.stubEnv("RLM_GLOBAL_HARNESS_STATE_DIR", global);
		vi.stubEnv("RLM_HARNESS_STATE_DIR", local);
		vi.stubEnv("RLM_SESSION_DIR", inheritedSession);
		vi.stubEnv("RLM_MAX_DEPTH", "42");
		const result = await cell(`
import os
assert "RLM_MAX_DEPTH" not in os.environ
rlm.harness.create_memory("global fixture", "global marker", global_=True)
try:
    rlm.harness.create_memory("local fixture", "local marker")
except RuntimeError as error:
    assert "no persistent local harness store" in str(error)
    print("not persisted")
else:
    print("persisted")
`);
		expect(result.isError, text(result)).toBe(false);
		expect(text(result)).toBe(persisted ? "persisted\n" : "not persisted\n");
		expect(readFileSync(join(agent, "harness", "harness_state.json"), "utf8")).toContain("global marker");
		const localState = join(agent, "session-artifacts", runtime.session.sessionId, "harness", "harness_state.json");
		if (persisted) expect(readFileSync(localState, "utf8")).toContain("local marker");
		else expect(existsSync(localState)).toBe(false);
		for (const path of [global, local, inheritedSession]) {
			expect(readdirSync(path)).toEqual(["marker"]);
			expect(readFileSync(join(path, "marker"), "utf8")).toBe("foreign build");
		}
	});

	it("finds the private user folder when no agent folder is passed", async () => {
		const { cell, dir } = await host(false);
		const result = await cell(`
import importlib
import os
from pathlib import Path
harness, mcp_base = (importlib.import_module("rlm." + name) for name in ("harness", "mcp_base"))

root = Path(${JSON.stringify(dir)}).resolve()
os.environ["HOME"] = str(root)
os.environ.pop("PI_AGENT_CODING_AGENT_DIR", None)
os.environ.pop("PI_AGENT_HOME", None)
for module in (harness, mcp_base):
    assert module._agent_dir() == root / ".pi-agent" / "agent", module._agent_dir()
os.environ["PI_AGENT_HOME"] = str(root / "product")
for module in (harness, mcp_base):
    assert module._agent_dir() == root / "product" / "agent", module._agent_dir()
print("private")
`);
		expect(result.isError, text(result)).toBe(false);
		expect(text(result)).toBe("private\n");
	});

	it.each([false, true])(
		"AC-22: a nested --agent-dir inherits auth only when the user overrides it (%s)",
		async (explicit) => {
			const { cell, dir } = await host(false);
			const nested = join(dir, "nested-agent");
			const product = join(dir, "product");
			const authVariable = `${ENV_PREFIX}_AUTH_FILE`;
			const auth = join(dir, "override-auth.json");
			vi.stubEnv("HOME", dir);
			vi.stubEnv(authVariable, explicit ? auth : undefined);
			for (const path of [getAgentDir(), nested]) mkdirSync(path, { recursive: true });
			const credential = '{"openai":{"type":"api_key","key":"fixture"}}';
			const parentAuth = join(getAgentDir(), "auth.json");
			writeFileSync(parentAuth, '{"openai":{"type":"api_key","key":"decoy"}}');
			writeFileSync(explicit ? auth : join(nested, "auth.json"), credential);
			const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
			const result = await cell(`
import json
from shlex import join
result = await bash(join(${JSON.stringify([process.execPath, cli, "--agent-dir", nested, "auth", "print-api-key", "--provider", "openai"])}))
assert result.exit_code == 0, result.output
print(result.output.strip())
`);
			expect(result.isError, text(result)).toBe(false);
			expect(text(result)).toBe("fixture\n");
			expect(readFileSync(parentAuth, "utf8")).toContain("decoy");
			expect(existsSync(join(nested, "auth.json"))).toBe(!explicit);
			expect(existsSync(join(product, "daemon"))).toBe(false);
		},
	);

	it.each(["default", "product-home", "override"] as const)(
		"AC-30: the next ipython cell uses the Python installed in the %s setup environment",
		async (mode) => {
			const { cell, dir } = await host(false);
			const home = join(dir, "home");
			mkdirSync(home);
			vi.stubEnv("HOME", home);
			vi.stubEnv(pythonVariable, undefined);
			vi.stubEnv(ENV_AGENT_DIR, undefined);
			vi.stubEnv(ENV_PRODUCT_HOME, mode === "product-home" ? join(dir, "selected") : undefined);
			const venv =
				mode === "override"
					? join(dir, "override")
					: join(mode === "product-home" ? join(dir, "selected") : join(home, ".pi-agent"), "kernel-venv");
			vi.stubEnv(venvVariable, mode === "override" ? venv : undefined);
			const bin = join(dir, "bin");
			mkdirSync(bin);
			const called = join(dir, "python-called");
			const uv = join(bin, "uv");
			writeFileSync(
				uv,
				`#!/bin/sh\n/bin/mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"\n/bin/cat > "$UV_PROJECT_ENVIRONMENT/bin/python" <<'PY'\n#!/bin/sh\nprintf '%s\\n' "$*" >> '${called}'\nexec '${python}' "$@"\nPY\n/bin/chmod +x "$UV_PROJECT_ENVIRONMENT/bin/python"\n`,
				{ mode: 0o700 },
			);
			const args = [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "kernel", "setup"];
			const setup = childProcess.spawnSync(process.execPath, args, {
				encoding: "utf8",
				env: { ...process.env, PATH: bin },
				timeout: 10_000,
			});
			expect(setup.status, setup.stderr).toBe(0);
			expect(existsSync(join(venv, "bin", "python"))).toBe(true);
			const result = await cell("21 * 2");
			expect(result.isError, text(result)).toBe(false);
			expect(text(result)).toBe("42");
			expect(readFileSync(called, "utf8")).toContain("-P -c import rlm.repl, dill");
			expect(readFileSync(called, "utf8")).toContain("-m rlm.repl");
		},
	);

	it.each([
		["missing", true],
		["missing", false],
		["incomplete", true],
		["incomplete", false],
		["import failure", true],
		["import failure", false],
	] as const)("AC-31: %s setup environment, uv=%s", async (mode, withUv) => {
		const { cell, dir } = await host(false);
		const home = join(dir, "home");
		mkdirSync(home);
		vi.stubEnv("HOME", home);
		vi.stubEnv(pythonVariable, undefined);
		vi.stubEnv(venvVariable, undefined);
		vi.stubEnv(ENV_PRODUCT_HOME, undefined);
		vi.stubEnv(ENV_AGENT_DIR, undefined);
		const venv = join(home, ".pi-agent", "kernel-venv");
		const decoy = join(home, ".prime", "agent", "kernel-venv", "bin");
		mkdirSync(decoy, { recursive: true });
		const decoyPython = join(decoy, "python");
		const decoyLaunch = join(dir, "shared-venv-called");
		const decoyScript = `#!/bin/sh\n: > '${decoyLaunch}'\nexec '${python}' "$@"\n`;
		writeFileSync(decoyPython, decoyScript, { mode: 0o700 });
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const called = join(dir, "uv-called");
		if (withUv) writeFileSync(join(bin, "uv"), `#!/bin/sh\n: > '${called}'\n`, { mode: 0o700 });
		if (mode !== "missing") mkdirSync(join(venv, "bin"), { recursive: true });
		const interpreter = join(venv, "bin", "python");
		if (mode === "import failure")
			writeFileSync(interpreter, `#!${python}\nraise ImportError('broken runtime')\n`, { mode: 0o700 });
		vi.stubEnv("PATH", bin);
		const result = await cell("42");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("Kernel venv interpreter");
		expect(text(result)).not.toContain(pythonVariable);
		expect(text(result)).toContain("pi-agent kernel setup");
		expect(text(result)).toContain(`${venvVariable} set to "${venv}"`);
		if (withUv) expect(text(result)).not.toContain("uv is missing");
		else {
			expect(text(result)).toContain("uv is missing");
			expect(text(result)).toContain("https://docs.astral.sh/uv/getting-started/installation/");
		}
		if (mode === "import failure") expect(text(result)).toContain("broken runtime");
		expect(existsSync(called)).toBe(false);
		expect(existsSync(venv)).toBe(mode !== "missing");
		expect(existsSync(decoyLaunch)).toBe(false);
		expect(readFileSync(decoyPython, "utf8")).toBe(decoyScript);
	});

	it("AC-31: a broken interpreter override tells the user to fix or unset it", async () => {
		const { cell, dir } = await host(false);
		const interpreter = join(dir, "broken-python");
		const venv = join(dir, "unused-venv");
		writeFileSync(interpreter, `#!${python}\nraise ImportError("fixture lacks runtime")\n`, { mode: 0o700 });
		vi.stubEnv(pythonVariable, interpreter);
		vi.stubEnv(venvVariable, venv);
		const result = await cell("42");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(`${pythonVariable} interpreter (${interpreter})`);
		expect(text(result)).toContain(`fix that interpreter or unset ${pythonVariable}`);
		expect(text(result)).not.toContain("pi-agent kernel setup");
		expect(existsSync(venv)).toBe(false);
	});

	it("AC-31: a protocol mismatch in a custom venv names its setup remedy", async () => {
		const { cell, dir } = await host(false);
		const venv = join(dir, "custom venv");
		vi.stubEnv(pythonVariable, undefined);
		vi.stubEnv(venvVariable, venv);
		mkdirSync(join(venv, "bin"), { recursive: true });
		writeFileSync(
			join(venv, "bin", "python"),
			`#!/bin/sh
if [ "$2" = -c ]; then exit 0; fi
printf '%s\\n' '{"event":"ready","protocol":0}'
IFS= read -r request
`,
			{ mode: 0o700 },
		);
		const result = await cell("42");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("Kernel runtime speaks protocol 0");
		expect(text(result)).toContain("pi-agent kernel setup");
		expect(text(result)).toContain(`${venvVariable} set to "${venv}"`);
		expect(text(result)).not.toContain(pythonVariable);
	});

	it("pi-zxra4: loads the installed runtime with a shadow module in the project cwd", async () => {
		const { cell, dir } = await host(false);
		writeFileSync(join(dir, "rlm.py"), "# Not the runtime package\n");
		const result = await cell(`import os\nprint(os.path.samefile(os.getcwd(), ${JSON.stringify(dir)}))`);
		expect(result.isError, text(result)).toBe(false);
		expect(text(result).trim()).toBe("True");
	});

	it("pi-zxra4: cells import project modules after installed and standard-library modules", async () => {
		const { cell, dir } = await host(false);
		writeFileSync(join(dir, "project_module.py"), "value = 42\n");
		writeFileSync(join(dir, "colorsys.py"), "raise AssertionError('shadowed stdlib')\n");
		const result = await cell("import colorsys, project_module\nproject_module.value");
		expect(result.isError, text(result)).toBe(false);
		expect(text(result).trim()).toBe("42");
	});

	it.each([
		["quit", true],
		["reload", true],
		["quit", false],
	] as const)("W1: failed %s flush with UI=%s defers stderr to exit only for quit with UI", async (reason, hasUI) => {
		const { runtime, cell } = await host();
		await cell("x = 41");
		const path = snapshot(runtime);
		rmSync(path, { force: true });
		mkdirSync(path, { recursive: true });
		vi.spyOn(runtime.session.extensionRunner, "hasUI").mockReturnValue(hasUI);
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const write = vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw new Error("injected EIO");
		});
		syncBuiltinESMExports();
		const previous = new Set(process.rawListeners("exit"));
		const errors: string[] = [];
		runtime.session.extensionRunner.onError((error) => errors.push(error.error));
		try {
			await runtime.session.extensionRunner.emit({ type: "session_shutdown", reason });
			expect(errors).toHaveLength(1);
			expect(errors[0]).toMatch(/Final Python snapshot failed:/);
			expect(stderr).not.toHaveBeenCalled();
			expect(write).not.toHaveBeenCalled();
			const listeners = process.rawListeners("exit").filter((listener) => !previous.has(listener));
			if (reason === "quit" && hasUI) {
				expect(listeners).toHaveLength(1);
				expect(() => listeners[0].call(process, 0)).not.toThrow();
				expect(write).toHaveBeenCalledExactlyOnceWith(
					2,
					expect.stringMatching(/^Final Python snapshot failed: [^\n]*\n$/),
				);
			} else expect(listeners).toEqual([]);
		} finally {
			for (const listener of process.rawListeners("exit")) {
				// Node's rawListeners type loses the exit callback signature.
				if (!previous.has(listener)) process.removeListener("exit", listener as (code: number) => void);
			}
		}
	});

	it.each([true, false])("R6-A: persisted=%s journal uses its private agent tree", async (persisted) => {
		const { dir, cell } = await host(persisted);
		const path = text(await cell("import os\nprint(os.environ['PI_AGENT_INTERNAL_ORPHAN_PROCESS_JOURNAL'])")).trim();
		const parent = join(dir, "product", "kernel-journals");
		expect(join(path, "../..")).toBe(parent);
		expect(fs.lstatSync(parent).mode & 0o777).toBe(0o700);
		expect(fs.lstatSync(join(path, "..")).mode & 0o777).toBe(0o700);
		expect((await cell("completed = await bash('printf private-journal')\ncompleted.output")).isError).toBe(false);
		expect(existsSync(path)).toBe(true);
	});

	it("R6-A: a request does not recreate a removed kernel journal directory", async () => {
		const { cell } = await host(false);
		const path = text(await cell("import os\nprint(os.environ['PI_AGENT_INTERNAL_ORPHAN_PROCESS_JOURNAL'])")).trim();
		rmSync(join(path, ".."), { recursive: true });
		expect(text(await cell("21 * 2")).trim()).toBe("42");
		expect(existsSync(join(path, ".."))).toBe(false);
		expect((await cell("await bash('printf must-not-run')")).isError).toBe(true);
		expect(existsSync(join(path, ".."))).toBe(false);
	});

	it("R7-1: a kernel restart re-creates a removed journal parent", async () => {
		const { dir } = await host(false);
		const parent = join(dir, "journal-parent");
		mkdirSync(parent, { mode: 0o700 });
		const manager = new ReplKernelManager({ python, cwd: dir, orphanJournalParent: parent });
		cleanups.push(() => manager.disposeSync());
		await manager.start();
		const internal = manager as unknown as { child: childProcess.ChildProcess; protocolRepairPromise: Promise<void> };
		rmSync(parent, { recursive: true, force: true });
		internal.child.stdout?.emit("data", Buffer.from("invalid-protocol-frame\n"));
		await internal.protocolRepairPromise;
		const result = await manager.execute("21 * 2");
		expect(result.status).toBe("ok");
		expect(fs.lstatSync(parent).mode & 0o777).toBe(0o700);
	});

	it("W4a: journal removal errors do not escape synchronous cleanup", async () => {
		const { dir } = await host(false);
		const manager = new ReplKernelManager({ python, cwd: dir, orphanJournalParent: dir });
		cleanups.push(() => manager.disposeSync());
		await manager.start();
		const internal = manager as unknown as { orphanJournalDir: string; kernelStderr: string };
		const journalDir = internal.orphanJournalDir;
		cleanups.push(() => rmSync(journalDir, { recursive: true, force: true }));
		const remove = fs.rmSync;
		const stub = vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
			if (path === journalDir) throw new Error("injected journal removal failure");
			return remove(path, options);
		});
		syncBuiltinESMExports();
		try {
			expect(() => manager.disposeSync()).not.toThrow();
			expect(internal.kernelStderr).toContain("injected journal removal failure");
			expect(manager.isDefunct).toBe(true);
		} finally {
			stub.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("W4b: failed journal creation during protocol repair leaves startup idle and usable", async () => {
		const { dir } = await host(false);
		const manager = new ReplKernelManager({ python, cwd: dir, orphanJournalParent: dir });
		cleanups.push(() => manager.disposeSync());
		await manager.start();
		const internal = manager as unknown as {
			child: childProcess.ChildProcess;
			protocolRepairPromise: Promise<void>;
			state: string;
		};
		const stub = vi.spyOn(fs, "mkdtempSync").mockImplementationOnce(() => {
			throw new Error("injected journal creation failure");
		});
		syncBuiltinESMExports();
		try {
			internal.child.stdout?.emit("data", Buffer.from("invalid-protocol-frame\n"));
			await internal.protocolRepairPromise;
			expect(internal.state).toBe("idle");
			const result = await manager.execute("21 * 2");
			expect(result.status).toBe("ok");
			expect(result.result).toBe("42");
		} finally {
			stub.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it.each(["partial", "rejected"] as const)(
		"#639: reports and preserves the %s snapshot after repair",
		async (mode) => {
			const { runtime, cell, dir } = await host();
			const restores = vi.spyOn(ReplKernelManager.prototype, "restoreState");
			writeFileSync(join(dir, "repair_module.py"), "class Value:\n    pass\n");
			expect(
				(await cell("import repair_module as _repair\nx = 41\nfailed_to_revive = _repair.Value()")).isError,
			).toBe(false);
			const manager = restores.mock.contexts[0] as ReplKernelManager;
			const wire = manager as unknown as KernelWire & {
				child: childProcess.ChildProcess;
				executionQueue: Promise<unknown>;
			};
			const path = snapshot(runtime);
			const manifestPath = path.replace(/\.dill$/, ".json");
			expect((await manager.snapshotState())?.saved).toEqual(["failed_to_revive", "x"]);
			rmSync(join(dir, "repair_module.py"));
			if (mode === "rejected") writeFileSync(path, "corrupt snapshot at protocol repair");
			const saved = readFileSync(path);
			const manifest = readFileSync(manifestPath);

			const entered = Promise.withResolvers<void>();
			const busy = manager
				.execute("print('entered', flush=True)\nawait asyncio.Event().wait()", {
					onStream: () => entered.resolve(),
				})
				.catch((error: unknown) => error);
			await Promise.race([
				entered.promise,
				busy.then((error) => {
					throw error;
				}),
			]);
			const writes = vi.spyOn(wire, "writeLine");
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const busySlot = wire.executionQueue;
				const queued = manager.snapshotState();
				await vi.advanceTimersByTimeAsync(0);
				expect(wire.executionQueue).not.toBe(busySlot);
				wire.child.stdout?.emit("data", Buffer.from("invalid-protocol-frame\n"));
				expect(await busy).toEqual(
					expect.objectContaining({ message: expect.stringContaining("Kernel protocol error") }),
				);
				expect(await queued).toBeNull();
				expect(writes.mock.calls.filter(([request]) => request.type === "snapshot")).toEqual([]);
				expect(readFileSync(path)).toEqual(saved);
				expect(readFileSync(manifestPath)).toEqual(manifest);
				expect(readdirSync(dirname(path)).sort()).toEqual([basename(path), basename(manifestPath)].sort());

				const result = await cell("new_value = 42\nnew_value");
				expect(result.isError, text(result)).toBe(false);
				expect(text(result)).toContain("Failed to revive: failed_to_revive");
				const recovery = announcedRecovery(result, path, manifestPath);
				expect(existsSync(recovery)).toBe(false);
				// The first snapshot frame must see both originals and the complete archive.
				writes.mockRestore();
				const write = wire.writeLine;
				const observed = vi.spyOn(wire, "writeLine").mockImplementation(function (this: KernelWire, request) {
					if (request.type === "snapshot") {
						expect(readFileSync(path)).toEqual(saved);
						expect(readFileSync(manifestPath)).toEqual(manifest);
						expect(readFileSync(join(recovery, basename(path)))).toEqual(saved);
						expect(readFileSync(join(recovery, basename(manifestPath)))).toEqual(manifest);
					}
					return write.call(this, request);
				});
				try {
					await runtime.dispose();
					expect(observed.mock.calls.filter(([request]) => request.type === "snapshot")).toHaveLength(1);
				} finally {
					observed.mockRestore();
				}
				expect(readFileSync(path)).not.toEqual(saved);
				expect(JSON.parse(readFileSync(manifestPath, "utf8")).savedNames).toContain("new_value");
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each(["timeout", "shutdown", "exit"] as const)("W5/pi-n5ryg.7: hung probe stops on %s", async (mode) => {
		const { runtime, cell, dir } = await host(false);
		const server = net.createServer();
		const connected = Promise.withResolvers<void>();
		server.once("connection", (socket) => {
			cleanups.push(() => {
				socket.destroy();
			});
			connected.resolve();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		cleanups.push(
			() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
		);
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP address");
		const hanging = join(dir, "ignores-sigterm-python");
		writeFileSync(
			hanging,
			`#!${python}\nimport signal, socket\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\ns = socket.create_connection(('127.0.0.1', ${address.port}))\ns.recv(1)\n`,
			{ mode: 0o700 },
		);
		vi.stubEnv(pythonVariable, hanging);
		const spawn = childProcess.spawn;
		const spawns = vi.spyOn(childProcess, "spawn").mockImplementation((command, args, options) => {
			expect(options?.timeout).toBe(5000);
			return spawn(command, args, { ...options, timeout: mode === "timeout" ? 25 : options?.timeout });
		});
		syncBuiltinESMExports();
		const exitListeners = new Set(process.rawListeners("exit"));
		const pending = cell("42");
		if (mode === "exit") {
			await connected.promise;
			const listeners = process.rawListeners("exit").filter((listener) => !exitListeners.has(listener));
			expect(listeners).toHaveLength(1);
			listeners[0].call(process, 0);
			const child = spawns.mock.results[0].value as childProcess.ChildProcess;
			expect(child.killed).toBe(true);
		} else if (mode === "shutdown") {
			await connected.promise;
			const child = spawns.mock.results[0].value as childProcess.ChildProcess;
			const shutdown = runtime.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			// emit starts handlers synchronously; a later timeout cannot satisfy this assertion.
			expect(child.killed).toBe(true);
			await shutdown;
		}
		const result = await pending;
		const child = spawns.mock.results[0].value as childProcess.ChildProcess;
		expect(result.isError).toBe(true);
		expect(child.signalCode).toBe("SIGKILL");
		if (mode === "timeout") expect(text(result)).toMatch(/timed out/i);
		if (mode === "shutdown") expect(text(result)).not.toContain("cannot import");
		expect(process.rawListeners("exit").filter((listener) => !exitListeners.has(listener))).toEqual([]);
	});

	it("pi-106yx: completes a partial stream frame before delivering SIGINT", async () => {
		const { cell } = await host(false);
		const result = await cell(`
import os
from rlm import repl
marker = 41
original_write = os.write

def interrupt_after_prefix(fd, data):
    if fd == repl._protocol_fd and b"interrupted-stream" in data.tobytes():
        os.write = original_write
        count = original_write(fd, data[:20])
        repl._request_interrupt(repl._current_cell.get())
        return count
    return original_write(fd, data)

os.write = interrupt_after_prefix
try:
    print("interrupted-stream")
finally:
    os.write = original_write
`);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("interrupted-stream");
		expect(text(result)).toContain("KeyboardInterrupt");
		expect(text(await cell("marker + 1")).trim()).toBe("42");
	});

	it("pi-106yx: routes forked-worker stdout through the raw output pipe", async () => {
		const { cell } = await host(false);
		const result = await cell(`
import os
import warnings
from rlm import repl
with warnings.catch_warnings():
    warnings.filterwarnings("ignore", category=DeprecationWarning, message="This process.*")
    pid = os.fork()
if pid == 0:
    print(f"worker protocol active: {repl.is_active()}")
    os._exit(0)
_, status = os.waitpid(pid, 0)
print(os.waitstatus_to_exitcode(status))
`);
		expect(result.isError, text(result)).toBe(false);
		expect(text(result).trim()).toBe("0\n\n[background output (unattributed)]\nworker protocol active: False");
	});

	it("pi-106yx: forked workers do not wait on the parent's held protocol locks", async () => {
		const { cell } = await host(false);
		const result = await cell(`
import os, signal, sys, threading, warnings
from rlm import repl

held, release = threading.Event(), threading.Event()

def hold_locks():
    with sys.stdout._frame_lock, repl._write_lock:
        held.set()
        release.wait()

thread = threading.Thread(target=hold_locks)
thread.start()
try:
    assert held.wait(2), "protocol locks were not acquired"
    with warnings.catch_warnings():
        warnings.filterwarnings(
            "ignore", category=DeprecationWarning, message="This process.*"
        )
        pid = os.fork()
    if pid == 0:
        signal.alarm(2)
        repl._send({"event": "stdout", "text": "not a protocol event"})
        print("forked child printed")
        os._exit(0)
    _, status = os.waitpid(pid, 0)
    assert os.waitstatus_to_exitcode(status) == 0, "forked child blocked"
finally:
    release.set()
    thread.join()
`);
		expect(result.isError, text(result)).toBe(false);
		expect(text(result).trim()).toBe("[background output (unattributed)]\nforked child printed");
	});

	it("L1: a silent nonzero interpreter probe reports its exit code", async () => {
		const { cell, dir } = await host(false);
		const failing = join(dir, "failing-python");
		writeFileSync(failing, `#!${python}\nraise SystemExit(7)\n`, { mode: 0o700 });
		vi.stubEnv(pythonVariable, failing);
		const result = await cell("42");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(pythonVariable);
		expect(text(result)).toContain("exit code 7");
	});

	it("L6: image-only cells omit empty text while empty cells keep a result block", async () => {
		const { cell } = await host(false);
		const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
		const result = await cell(
			"from rlm.repl import emit\nemit({'application/vnd.prime-agent.attachment+json': {'mime_type': 'image/png', 'data': 'aGVsbG8='}})",
		);
		expect(result.isError).toBe(false);
		expect(result.content).toEqual([image]);
		expect((await cell("pass")).content).toEqual([{ type: "text", text: "" }]);
		const mixed = await cell(
			"print('caption')\nemit({'application/vnd.prime-agent.attachment+json': {'mime_type': 'image/png', 'data': 'aGVsbG8='}})",
		);
		expect(mixed.content).toEqual([{ type: "text", text: "caption\n" }, image]);
	});

	it("R2-1: large streamed output keeps bounded partial-result tails", async () => {
		const { runtime, cell } = await host(false);
		const updates: string[] = [];
		runtime.session.subscribe((event) => {
			if (event.type === "tool_execution_update") {
				for (const block of event.partialResult.content) {
					if (block.type === "text") updates.push(block.text);
				}
			}
		});
		const result = await cell("print('x' * 200000, end='stream-tail', flush=True)");
		expect(result.isError).toBe(false);
		expect(updates.length).toBeGreaterThan(0);
		expect(updates.every((update) => update.length <= DEFAULT_MAX_OUTPUT_CHARS)).toBe(true);
		expect(updates.at(-1)).toBe(`${"x".repeat(DEFAULT_MAX_OUTPUT_CHARS - 11)}stream-tail`);
	});

	it.each(["ok", "reject", "W2 chunks"] as const)("R2-1/pi-n5ryg.7: bounds stream updates (%s)", async (mode) => {
		const { runtime, cell } = await host(false);
		await cell("0");
		const tool = runtime.session.agent.state.tools.find((tool) => tool.name === "ipython");
		if (!tool) throw new Error("ipython was not registered");
		const entered = Promise.withResolvers<ExecuteOptions>();
		const release = Promise.withResolvers<ExecuteResult>();
		vi.spyOn(ReplKernelManager.prototype, "execute").mockImplementationOnce((_code, options) => {
			entered.resolve(options ?? {});
			return release.promise;
		});
		const updates: string[] = [];
		const pending = tool.execute("stream", { code: "controlled stream" }, undefined, (update) => {
			for (const block of update.content) {
				if (block.type === "text") updates.push(block.text);
			}
		});
		const options = await entered.promise;
		vi.useFakeTimers({ now: 1000 });
		try {
			if (mode === "W2 chunks") {
				const chunks = Array.from({ length: 1000 }, (_, index) => `${index}:`.padEnd(300, "."));
				for (const chunk of chunks) options.onStream?.(chunk, "stdout");
				expect(updates).toEqual([chunks[0]]);
				await vi.advanceTimersByTimeAsync(100);
				release.resolve({ stdout: "", stderr: "", status: "ok", durationMs: 0 });
				await pending;
				expect(updates.every((update) => update.length <= DEFAULT_MAX_OUTPUT_CHARS)).toBe(true);
				expect(updates).toEqual([chunks[0], chunks.join("").slice(-DEFAULT_MAX_OUTPUT_CHARS)]);
				return;
			}
			options.onStream?.("first", "stdout");
			options.onStream?.("-second", "stderr");
			expect(updates).toEqual(["first"]);
			await vi.advanceTimersByTimeAsync(99);
			expect(updates).toEqual(["first"]);
			await vi.advanceTimersByTimeAsync(1);
			expect(updates).toEqual(["first", "first-second"]);
			options.onStream?.("-last", "stdout");
			if (mode === "ok") {
				release.resolve({ stdout: "first-last", stderr: "-second", status: "ok", durationMs: 0 });
				await pending;
			} else {
				const rejected = expect(pending).rejects.toThrow("stream failure");
				release.reject(new Error("stream failure"));
				await rejected;
			}
			expect(updates).toEqual(["first", "first-second", "first-second-last"]);
			expect(vi.getTimerCount()).toBe(0);
			options.onStream?.("-late within throttle window", "stdout");
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(100);
			options.onStream?.("-late after throttle window", "stdout");
			expect(updates).toEqual(["first", "first-second", "first-second-last"]);
		} finally {
			release.resolve({ stdout: "", stderr: "", status: "ok", durationMs: 0 });
			await pending.catch(() => undefined);
			vi.useRealTimers();
		}
	});

	it.each(["success", "partial"] as const)("R2-4: reports the final %s restore retry outcome", async (mode) => {
		const { runtime, cell, dir, open } = await host();
		writeFileSync(join(dir, "retry_module.py"), "class Value:\n    pass\n");
		await cell("import retry_module as _retry\nx = 41\nfailed_to_revive = _retry.Value()");
		const file = runtime.session.sessionFile;
		if (!file) throw new Error("Expected a saved session file");
		await runtime.dispose();
		const path = snapshot(runtime);
		const saved = readFileSync(path);
		writeFileSync(path, "broken-payload");
		if (mode === "partial") rmSync(join(dir, "retry_module.py"));
		const restore = ReplKernelManager.prototype.restoreState;
		vi.spyOn(ReplKernelManager.prototype, "restoreState").mockImplementation(async function (
			this: ReplKernelManager,
		) {
			const restored = await restore.call(this);
			expect(restored).toBeNull();
			writeFileSync(path, saved);
			return restored;
		});
		const writes = vi.spyOn(ReplKernelManager.prototype as unknown as KernelWire, "writeLine");
		const reopened = await open(SessionManager.open(file));
		const result = await cell("x", reopened);
		expect(result.isError).toBe(false);
		expect(writes.mock.calls.filter(([request]) => request.type === "restore")).toHaveLength(2);
		expect(text(result)).toContain("41");
		expect(text(result)).not.toContain("all saved names were lost");
		if (mode === "partial") expect(text(result)).toContain("Failed to revive: failed_to_revive");
		else {
			expect(text(result).trim()).toBe("Not saved: _retry\n41");
			expect(text(await cell("type(failed_to_revive).__name__", reopened)).trim()).toBe("'Value'");
		}
		expect(text(await cell("42", reopened)).trim()).toBe("42");
	});

	it.each(["bootstrap write failure", "user write succeeds"] as const)(
		"#639: announces payload-only recovery when the manifest is missing (%s)",
		async (mode) => {
			const { runtime, cell } = await host();
			const path = snapshot(runtime);
			const manifestPath = path.replace(/\.dill$/, ".json");
			mkdirSync(dirname(path), { recursive: true });
			const saved = Buffer.from("broken snapshot without manifest");
			writeFileSync(path, saved);
			if (mode === "bootstrap write failure") {
				const wire = ReplKernelManager.prototype as unknown as KernelWire;
				const write = wire.writeLine;
				vi.spyOn(wire, "writeLine").mockImplementation(function (this: KernelWire, request) {
					if (request.type === "execute") return Promise.reject(new Error("injected bootstrap write failure"));
					return write.call(this, request);
				});
			}
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const result = await cell("x = 42");
				expect(result.isError).toBe(mode === "bootstrap write failure");
				const recovery = announcedRecovery(result, path, manifestPath);
				expect(text(result)).toContain("payload-only");
				expect(readFileSync(path)).toEqual(saved);
				expect(existsSync(recovery)).toBe(false);
				await runtime.dispose();
				if (mode === "bootstrap write failure") {
					expect(text(result)).toContain("injected bootstrap write failure");
					expect(readFileSync(path)).toEqual(saved);
					expect(readdirSync(dirname(path))).toEqual([basename(path)]);
				} else {
					expect(readdirSync(recovery)).toEqual([basename(path)]);
					expect(readFileSync(join(recovery, basename(path)))).toEqual(saved);
					expect(JSON.parse(readFileSync(manifestPath, "utf8")).savedNames).toContain("x");
				}
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("#639: retries on the next tool call after a child exits during restore", async () => {
		const { runtime, cell, open } = await host();
		expect((await cell("x = 41")).isError).toBe(false);
		const file = runtime.session.sessionFile;
		if (!file) throw new Error("Expected a saved session file");
		await runtime.dispose();
		const path = snapshot(runtime);
		const manifestPath = path.replace(/\.dill$/, ".json");
		const payload = readFileSync(path);
		const manifest = readFileSync(manifestPath);
		const wire = ReplKernelManager.prototype as unknown as KernelWire & { child: childProcess.ChildProcess };
		const write = wire.writeLine;
		let attempts = 0;
		const transport = vi.spyOn(wire, "writeLine").mockImplementation(function (this: typeof wire, request) {
			if (request.type === "restore" && ++attempts === 1) {
				return write
					.call(this, { ...request, type: "execute", code: "import asyncio\nawait asyncio.Event().wait()" })
					.then(() => {
						this.child.kill();
					});
			}
			return write.call(this, request);
		});
		const reopened = await open(SessionManager.open(file));
		expect((await cell("x", reopened)).isError).toBe(true);
		expect(attempts).toBe(1);
		expect(transport.mock.calls.filter(([request]) => request.type === "snapshot")).toEqual([]);
		expect(readFileSync(path)).toEqual(payload);
		expect(readFileSync(manifestPath)).toEqual(manifest);
		expect(readdirSync(dirname(path)).sort()).toEqual([basename(path), basename(manifestPath)].sort());
		expect(text(await cell("x", reopened)).trim()).toBe("41");
		expect(attempts).toBe(2);
	});

	it("R2-5: a hanging interpreter probe reports its timeout", async () => {
		const { cell, dir } = await host(false);
		const hanging = join(dir, "hanging-python");
		writeFileSync(hanging, `#!${python}\nimport signal\nsignal.pause()\n`, { mode: 0o700 });
		vi.stubEnv(pythonVariable, hanging);
		const spawn = childProcess.spawn;
		const spawns = vi.spyOn(childProcess, "spawn").mockImplementation((command, args, options) => {
			expect(options?.timeout).toBe(5000);
			return spawn(command, args, { ...options, timeout: 25 });
		});
		syncBuiltinESMExports();
		const network = vi.fn(() => {
			throw new Error("No network is allowed");
		});
		vi.stubGlobal("fetch", network);
		const tcp = vi.spyOn(net, "connect");
		const secure = vi.spyOn(tls, "connect");
		syncBuiltinESMExports();
		const result = await cell("42");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(pythonVariable);
		expect(text(result)).toMatch(/timed out/i);
		expect(spawns.mock.calls).toHaveLength(1);
		expect(spawns.mock.calls[0][1]).toEqual(["-P", "-c", "import rlm.repl, dill"]);
		expect(network).not.toHaveBeenCalled();
		expect(tcp).not.toHaveBeenCalled();
		expect(secure).not.toHaveBeenCalled();
	});

	it("R3-1: an interpreter probe killed by a signal reports its stderr, not a timeout", async () => {
		const { cell, dir } = await host(false);
		const crashing = join(dir, "crashing-python");
		writeFileSync(
			crashing,
			`#!${python}\nimport os, signal, sys\nsys.stderr.write("native extension crashed\\n")\nsys.stderr.flush()\nos.kill(os.getpid(), signal.SIGTERM)\n`,
			{ mode: 0o700 },
		);
		vi.stubEnv(pythonVariable, crashing);
		const result = await cell("42");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(pythonVariable);
		expect(text(result)).toContain("native extension crashed");
		expect(text(result)).not.toMatch(/timed out/i);
	});

	it("F5: test services and snapshots use only the test agent directory", async () => {
		const { runtime, cell, dir } = await host();
		expect(getAgentDir()).toBe(join(dir, "agent"));
		await cell("42");
		await runtime.dispose();
		expect(existsSync(join(dir, "agent", "session-artifacts", runtime.session.sessionId, "kernel-state.dill"))).toBe(
			true,
		);
	});

	it.each(["snapshot", "queue"] as const)("F2: reports kernel exit during final %s wait", async (mode) => {
		const { runtime, cell } = await host();
		const spawns = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		await cell("x = 41");
		const child = spawns.mock.results[spawns.mock.calls.findIndex(([, args]) => args?.includes("rlm.repl"))].value;
		const errors: string[] = [];
		runtime.session.extensionRunner.onError((error) => errors.push(`${error.event}: ${error.error}`));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanups.push(() => release.resolve());
		if (mode === "snapshot") {
			const wire = ReplKernelManager.prototype as unknown as KernelWire;
			const write = wire.writeLine;
			vi.spyOn(wire, "writeLine").mockImplementation(async function (this: KernelWire, request) {
				if (request.type === "snapshot" && this.flushingSnapshotForDispose) {
					entered.resolve();
					await release.promise;
				}
				return write.call(this, request);
			});
		} else {
			const prototype = ReplKernelManager.prototype as unknown as {
				executionQueue: Promise<unknown>;
				runSnapshotFlushForDispose(): Promise<void>;
			};
			const flush = prototype.runSnapshotFlushForDispose;
			vi.spyOn(prototype, "runSnapshotFlushForDispose").mockImplementation(function (this: typeof prototype) {
				this.executionQueue = release.promise;
				const pending = flush.call(this);
				entered.resolve();
				return pending;
			});
		}
		const disposal = runtime.dispose();
		await entered.promise;
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
		release.resolve();
		await disposal;
		expect(errors.join("\n")).toMatch(/session_shutdown: .*snapshot/i);
	});

	it("#254: a plain kernel reaps and reads background Bash without completion traffic", async () => {
		const { cell } = await host(false);
		// A parent's hosted capability must not leak into a plain kernel.
		vi.stubEnv("PI_AGENT_KERNEL_BASH_COMPLETION", "1");
		const inactive = Promise.withResolvers<void>();
		const requests: string[] = [];
		const activityChanges: unknown[] = [];
		const stderr: string[] = [];
		interface KernelEvents {
			readonly kernelStderr: string;
			handleEvent(event: Record<string, unknown>): void;
		}
		const wire = ReplKernelManager.prototype as unknown as KernelEvents;
		const handleEvent = wire.handleEvent;
		let kernelStderr = "";
		vi.spyOn(wire, "handleEvent").mockImplementation(function (this: KernelEvents, event) {
			handleEvent.call(this, event);
			if (event.event === "stderr" && typeof event.text === "string") stderr.push(event.text);
			if (!isRecord(event.data)) return;
			if (
				event.event === "host_request" &&
				typeof event.data.type === "string" &&
				event.data.type.startsWith("bash.")
			)
				requests.push(event.data.type);
			const activity = event.data[BASH_ACTIVITY_DISPLAY_MIME];
			if (event.event === "display" && isRecord(activity)) {
				activityChanges.push(activity.active);
				if (activity.active === false) {
					kernelStderr = this.kernelStderr;
					inactive.resolve();
				}
			}
		});
		const { command, connected } = await plainBashGate("print('plain result')");
		expect((await cell(`h = bash(${JSON.stringify(command)})\nh.pid`)).isError).toBe(false);
		const socket = await connected;
		socket.end("x");
		await inactive.promise;
		const result = await cell("h.poll().exit_code, (await h).output.strip()");
		expect(result.isError).toBe(false);
		expect(text(result).trim()).toBe("(0, 'plain result')");
		expect(activityChanges).toEqual([true, false]);
		expect(requests).toEqual([]);
		expect(stderr.join("")).not.toContain("Background bash completion follow-up");
		expect(kernelStderr).not.toMatch(/host request failed|bash\.completed/);
	});

	it.for(["owned", "released"] as const)("#254: plain Bash keeps %s await cancellation behavior", async (mode) => {
		const { runtime, cell } = await host(false);
		const waiting = Promise.withResolvers<void>();
		const wire = ReplKernelManager.prototype as unknown as { handleEvent(event: Record<string, unknown>): void };
		const handleEvent = wire.handleEvent;
		vi.spyOn(wire, "handleEvent").mockImplementation(function (this: typeof wire, event) {
			handleEvent.call(this, event);
			if (event.event === "display" && isRecord(event.data) && event.data["test-bash-awaiting"] === true)
				waiting.resolve();
		});
		const { command, connected } = await plainBashGate("print('still here')");
		const cancelled = cell(`from rlm import repl
h = bash(${JSON.stringify(command)})
${mode === "released" ? "_ = h.pid" : ""}
entered = asyncio.Event()
async def wait_for_handle():
    entered.set()
    return await h
task = asyncio.create_task(wait_for_handle())
await entered.wait()
repl.emit({'test-bash-awaiting': True})
await task`);
		const [socket] = await Promise.race([
			Promise.all([connected, waiting.promise]),
			cancelled.then(() => {
				throw new Error("Awaiting cell ended before cancellation");
			}),
		]);
		const closed = once(socket, "close");
		await runtime.session.abort();
		expect((await cancelled).isError).toBe(true);
		if (mode === "released") {
			expect(socket.destroyed).toBe(false);
			socket.end("x");
			expect(text(await cell("(await h).output.strip()")).trim()).toBe("'still here'");
		}
		await closed;
	});

	it("F7: hard kernel kill reaps its bash process group", async () => {
		const { cell } = await host(false);
		const server = net.createServer();
		const accepted = once(server, "connection");
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		cleanups.push(
			() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
		);
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP address");
		const code = `import socket; s=socket.create_connection(('127.0.0.1', ${address.port})); s.recv(1)`;
		const command = `exec ${JSON.stringify(python)} -c ${JSON.stringify(code)}`;
		const spawned = await cell(`h = bash(${JSON.stringify(command)})\nh.pid`);
		const [socket] = await accepted;
		cleanups.push(() => socket.destroy());
		const pid = positiveProcessId(text(spawned).trim());
		const closed = once(socket, "close");
		expect((await cell("import os\nos._exit(9)")).isError).toBe(true);
		await closed;
		expect(processGroupHasLiveMember(pid)).toBe(false);
	});

	it("pi-n5ryg.7: reports that a replacement uses the last saved snapshot", async () => {
		const { cell } = await host();
		const starts = vi.spyOn(ReplKernelManager.prototype, "start");
		expect((await cell("x = 41")).isError).toBe(false);
		const manager = starts.mock.contexts[0] as ReplKernelManager;
		expect((await manager.snapshotState())?.saved).toContain("x");
		expect((await cell("x = 99\nimport os\nos._exit(7)")).isError).toBe(true);
		const next = await cell("x");
		expect(next.isError).toBe(false);
		expect(text(next)).toBe(
			"Python kernel exited. Variables were restored from the last saved snapshot; newer changes may be lost.\n41",
		);
		expect(text(await cell("42")).trim()).toBe("42");
	});

	it.each(["restore rejected", "replacement never starts"] as const)(
		"#639: a failed repair supersedes the replacement kernel's successful restore notice (%s)",
		async (mode) => {
			const { runtime, cell, dir } = await host();
			const restores = vi.spyOn(ReplKernelManager.prototype, "restoreState");
			expect((await cell("x = 41")).isError).toBe(false);
			const manager = restores.mock.contexts[0] as ReplKernelManager;
			expect((await manager.snapshotState())?.saved).toContain("x");
			await manager.kill();

			const code = "'x' in globals()";
			const execute = ReplKernelManager.prototype.execute;
			const path = snapshot(runtime);
			vi.spyOn(ReplKernelManager.prototype, "execute").mockImplementation(function (
				this: ReplKernelManager,
				source,
				opts,
			) {
				if (source === code) {
					const wire = this as unknown as { child: childProcess.ChildProcess };
					if (mode === "restore rejected") {
						renameSync(path, join(dir, "restore-fixture.dill"));
						writeFileSync(path, "corrupted after the replacement kernel restored");
					} else {
						vi.spyOn(this, "start")
							.mockRejectedValueOnce(new Error("injected repair start failure"))
							.mockRejectedValueOnce(new Error("injected lazy start failure"));
					}
					wire.child.stdout?.emit("data", Buffer.from("invalid-protocol-frame\n"));
				}
				return execute.call(this, source, opts);
			});
			const result = await cell(code);
			expect(text(result)).toContain("Python kernel exited.");
			expect(text(result)).not.toContain("Variables were restored from the last saved snapshot");
			if (mode === "restore rejected") {
				expect(result.isError, text(result)).toBe(false);
				expect(text(result)).toContain("all saved names were lost from the running namespace");
				expect(text(result)).toMatch(/\nFalse$/);
			} else {
				expect(result.isError, text(result)).toBe(true);
				expect(text(result)).toContain("injected lazy start failure");
			}
		},
	);

	it("#639: the first failed user send includes the pending restore notice once", async () => {
		const { runtime, cell } = await host();
		const path = snapshot(runtime);
		const manifestPath = path.replace(/\.dill$/, ".json");
		mkdirSync(dirname(path), { recursive: true });
		const original = Buffer.from("broken snapshot before a user send");
		writeFileSync(path, original);
		writeFileSync(manifestPath, '{"savedNames":["old_value"],"skipped":[]}');
		const code = "new_value = 42";
		const wire = ReplKernelManager.prototype as unknown as KernelWire;
		const write = wire.writeLine;
		vi.spyOn(wire, "writeLine").mockImplementation(function (this: KernelWire, request) {
			if (request.code === code) return Promise.reject(new Error("injected user write failure"));
			return write.call(this, request);
		});

		const result = await cell(code);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("injected user write failure");
		expect(text(result)).toContain("Failed to revive: old_value");
		const recovery = announcedRecovery(result, path, manifestPath);
		expect(text(result).match(/^Recovery copy planned at /gm)).toHaveLength(1);
		expect(readFileSync(path)).toEqual(original);
		expect(existsSync(recovery)).toBe(false);
		expect(text(await cell("42"))).toBe("42");
	});

	it("saves, lists and restores a user variable named compact in a native kernel", async () => {
		const { cell } = await host();
		const starts = vi.spyOn(ReplKernelManager.prototype, "start");
		expect((await cell("compact = 41")).isError).toBe(false);
		const manager = starts.mock.contexts[0] as ReplKernelManager;
		const names = await manager.listNamespaceNames();
		const saved = await manager.snapshotState();
		expect((await cell("import os\nos._exit(7)")).isError).toBe(true);
		const restored = await cell("print(compact)");
		expect.soft(names).toContain("compact");
		expect.soft(saved?.saved).toContain("compact");
		expect.soft(restored.isError).toBe(false);
		expect(text(restored)).toMatch(/\n41\n?$/);
	});

	it("pi-n5ryg.7: reports when a persisted idle kernel already exited before the final flush", async () => {
		const { runtime, cell } = await host();
		const spawns = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		expect((await cell("x = 41")).isError).toBe(false);
		const child = spawns.mock.results[spawns.mock.calls.findIndex(([, args]) => args?.includes("-m"))].value;
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
		const errors: string[] = [];
		runtime.session.extensionRunner.onError((error) => errors.push(error.error));
		await runtime.dispose();
		expect(errors.join("\n")).toContain(
			"Final Python snapshot failed: Python kernel exited before the final snapshot could be saved",
		);
	});

	it.each(["persisted", "in-memory"])(
		"F1 / pi-n5ryg.7: reports lost variables with no snapshot (%s session)",
		async (mode) => {
			const { cell, runtime } = await host(mode === "persisted");
			expect((await cell("import os\nx = 99\nos._exit(7)")).isError).toBe(true);
			expect(existsSync(snapshot(runtime))).toBe(false);
			const next = await cell("21 * 2 if 'x' not in globals() else 0");
			expect(next.isError).toBe(false);
			expect(text(next).trim()).toBe(
				"Python kernel exited. Previous variables were lost because no snapshot could be restored.\n42",
			);
			expect(text(await cell("42")).trim()).toBe("42");
		},
	);

	it.each(["corrupt", "legacy-code"] as const)("F3: reports a whole %s restore failure once", async (mode) => {
		const { runtime, cell, open } = await host();
		await cell("x = 41");
		const file = runtime.session.sessionFile;
		if (!file) throw new Error("Expected a saved session file");
		await runtime.dispose();
		const path = snapshot(runtime);
		if (mode === "corrupt") writeFileSync(path, "broken-payload");
		else {
			const legacy = childProcess.spawnSync(
				python,
				["-c", "import dill, sys; open(sys.argv[1], 'wb').write(dill.dumps({'x': lambda: 41}))", path],
				{ encoding: "utf8" },
			);
			expect(legacy.status, legacy.stderr).toBe(0);
		}
		const reopened = await open(SessionManager.open(file));
		const result = await cell("'x' in globals()", reopened);
		expect(result.isError).toBe(false);
		expect(text(result)).toContain("could not be restored; all saved names were lost");
		announcedRecovery(result, path, path.replace(/\.dill$/, ".json"));
		expect(text(result)).toContain("Failed to revive: x");
		expect(text(result)).toContain("False");
		expect(text(await cell("42", reopened)).trim()).toBe("42");
	});

	it.each(["json", "shape", "no-payload"] as const)(
		"F8: malformed manifest %s is a first-result warning",
		async (mode) => {
			const { runtime, cell, open } = await host();
			await cell("x = 41");
			const file = runtime.session.sessionFile;
			if (!file) throw new Error("Expected a saved session file");
			await runtime.dispose();
			writeFileSync(snapshot(runtime).replace(/\.dill$/, ".json"), mode === "shape" ? '{"skipped":[{}]}' : "{");
			if (mode === "no-payload") rmSync(snapshot(runtime));
			const reopened = await open(SessionManager.open(file));
			const result = await cell("42", reopened);
			expect(result.isError).toBe(false);
			expect(text(result)).toContain("snapshot manifest could not be read");
			expect(text(result)).toContain("42");
			expect(text(await cell("42", reopened)).trim()).toBe("42");
		},
	);

	it.each(["..", "../outside", "nested/id", "nested\\id", ""])(
		"F13: session ID %j gets no snapshot target",
		async (id) => {
			const { runtime, cell } = await host();
			vi.spyOn(SessionManager.prototype, "getSessionId").mockReturnValue(id);
			const restores = vi.spyOn(ReplKernelManager.prototype, "restoreState");
			const writes = vi.spyOn(ReplKernelManager.prototype as unknown as KernelWire, "writeLine");
			expect(text(await cell("42")).trim()).toBe("42");
			const journal = text(
				await cell("import os\nprint(os.environ['PI_AGENT_INTERNAL_ORPHAN_PROCESS_JOURNAL'])"),
			).trim();
			expect(join(journal, "../..")).toBe(join(process.env[ENV_PRODUCT_HOME]!, "kernel-journals"));
			await runtime.dispose();
			expect(restores).not.toHaveBeenCalled();
			expect(
				writes.mock.calls.filter(([request]) => request.type === "snapshot" || request.type === "restore"),
			).toEqual([]);
		},
	);

	it("F15: shutdown aborts startup while restore is held", async () => {
		const { runtime, cell } = await host();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const restore = ReplKernelManager.prototype.restoreState;
		vi.spyOn(ReplKernelManager.prototype, "restoreState").mockImplementation(async function (
			this: ReplKernelManager,
		) {
			entered.resolve();
			await release.promise;
			return restore.call(this);
		});
		cleanups.push(() => release.resolve());
		const pending = cell("42");
		await entered.promise;
		try {
			await runtime.dispose();
			expect((await pending).isError).toBe(true);
		} finally {
			release.resolve();
		}
	});

	it("AC-12: runs sequentially, streams output, supports await and keeps one lazy kernel", async () => {
		const { runtime, cell } = await host(false);
		const spawns = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		expect(spawns).not.toHaveBeenCalled();
		const updates: string[] = [];
		runtime.session.subscribe((event) => {
			if (event.type === "tool_execution_update") updates.push(JSON.stringify(event.partialResult));
		});
		expect(runtime.session.getToolDefinition("ipython")?.executionMode).toBe("sequential");
		const first = await cell(
			"import os, sys\nx = 41\nprint('stream-out')\nprint('stream-err', file=sys.stderr)\nos.getpid()",
		);
		expect(updates.at(-1)).toContain("stream-out");
		expect(updates.at(-1)).toContain("stream-err");
		const second = await cell("await asyncio.sleep(0)\nprint(os.getpid())\nx + 1");
		expect(first.isError).toBe(false);
		expect(text(first)).toContain("stream-err");
		expect(text(second)).toContain("42");
		const pid = text(first).trim().split("\n").at(-1);
		expect(text(second).trim().split("\n")[0]).toBe(pid);
		expect(updates.join("\n")).toContain("stream-out");
		expect(updates.join("\n")).toContain("stream-err");
		expect(spawns.mock.calls.filter(([, args]) => args?.includes("rlm.repl"))).toHaveLength(1);
		expect(existsSync(snapshot(runtime))).toBe(false);
		const bad = await cell("raise ValueError('cell-error')");
		expect(bad.isError).toBe(true);
		expect(text(bad)).toContain("ValueError: cell-error");
	});

	it.each(["reload", "reopen"] as const)(
		"AC-13: restores x and reports both lost-name sets after %s",
		async (mode) => {
			const { runtime, cell, dir, open } = await host();
			writeFileSync(join(dir, "lost_module.py"), "class Value:\n    pass\n");
			const first = await cell(
				"import sys\nsys.path.insert(0, '.')\nimport lost_module as _lost\nx = 41\nunsavable = (n for n in range(3))\nfailed_to_revive = _lost.Value()",
			);
			expect(first.isError).toBe(false);
			rmSync(join(dir, "lost_module.py"));
			let current = runtime;
			if (mode === "reload") await runtime.session.reload();
			else {
				const file = runtime.session.sessionFile;
				if (!file) throw new Error("Expected a saved session file");
				await runtime.dispose();
				current = await open(SessionManager.open(file));
			}
			const path = snapshot(current);
			const manifestPath = path.replace(/\.dill$/, ".json");
			const oldPayload = readFileSync(path);
			const oldManifest = readFileSync(manifestPath);
			const restored = await cell("x", current);
			expect(restored.isError).toBe(false);
			expect(text(restored)).toContain("41");
			expect(text(restored)).toContain("Not saved: _lost, unsavable");
			expect(text(restored)).toContain("Failed to revive: failed_to_revive");
			const recovery = announcedRecovery(restored, path, manifestPath);
			const next = await cell("replacement_value = 42\nx", current);
			expect(text(next).trim()).toBe("41");
			await current.dispose();
			expect(readFileSync(join(recovery, basename(path)))).toEqual(oldPayload);
			expect(readFileSync(join(recovery, basename(manifestPath)))).toEqual(oldManifest);
			expect(JSON.parse(readFileSync(manifestPath, "utf8")).savedNames).toContain("replacement_value");
		},
	);

	it("AC-14: rejects new calls during flush, writes before exit, and reload restores after flush", async () => {
		const { runtime, cell } = await host();
		expect((await cell("x = 41")).isError).toBe(false);
		const tool = runtime.session.agent.state.tools.find((tool) => tool.name === "ipython");
		if (!tool) throw new Error("ipython was not registered");
		const gate = holdFinalSnapshot(snapshot(runtime));
		const spawns = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		const reload = runtime.session.reload();
		await gate.entered;
		try {
			await expect(tool.execute("late", { code: "x = 0" })).rejects.toThrow("shutting down");
			expect(spawns).not.toHaveBeenCalled();
			expect(gate.observations).toEqual([]);
		} finally {
			gate.release();
		}
		await reload;
		expect(existsSync(snapshot(runtime))).toBe(true);
		expect(readFileSync(snapshot(runtime)).subarray(0, 33).toString()).toBe("PRIME-AGENT-KERNEL-SNAPSHOT-V3 py");
		expect(gate.observations).toEqual(["snapshot", "shutdown"]);
		expect(text(await cell("x"))).toContain("41");
	});

	it("AC-14: reports a failed final snapshot and still exits; repeated shutdown does not write again", async () => {
		const { runtime, cell } = await host();
		const spawns = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		expect((await cell("x = 41")).isError).toBe(false);
		const child = spawns.mock.results[spawns.mock.calls.findIndex(([, args]) => args?.includes("rlm.repl"))].value;
		const errors: string[] = [];
		runtime.session.extensionRunner.onError((error) => errors.push(`${error.event}: ${error.error}`));
		const path = snapshot(runtime);
		rmSync(path, { force: true });
		mkdirSync(path, { recursive: true });
		await runtime.dispose();
		expect(errors.join("\n")).toMatch(/session_shutdown: .*snapshot/i);
		expect(child.exitCode).toBe(0);
		const writes = vi.spyOn(ReplKernelManager.prototype as unknown as KernelWire, "writeLine");
		await runtime.dispose();
		expect(writes).not.toHaveBeenCalled();
	});

	it.each(["empty", "global"] as const)(
		"pi-n5ryg.7: %s resource cleanup only stops the intended kernels",
		async (mode) => {
			const { runtime, cell, open, dir } = await host(false);
			const starts = vi.spyOn(ReplKernelManager.prototype, "start");
			const stops = vi.spyOn(ReplKernelManager.prototype, "shutdown");
			expect((await cell("x = 41")).isError).toBe(false);
			const empty = await open(SessionManager.inMemory(dir));
			const id = vi.spyOn(SessionManager.prototype, "getSessionId").mockReturnValue("");
			try {
				expect((await cell("x = 7", empty)).isError).toBe(false);
			} finally {
				id.mockRestore();
			}
			const [otherManager, emptyManager] = new Set(starts.mock.contexts as ReplKernelManager[]);
			expect(otherManager.ownerSessionId).toBe(runtime.session.sessionId);
			expect(emptyManager.ownerSessionId).toBe("");
			cleanupSessionResources(mode === "empty" ? "" : undefined);
			if (mode === "empty") {
				expect(stops.mock.contexts).not.toContain(emptyManager);
				expect(stops.mock.contexts).not.toContain(otherManager);
				expect(text(await cell("x + 1", runtime)).trim()).toBe("42");
				expect(text(await cell("x + 1", empty)).trim()).toBe("8");
			} else {
				expect(stops.mock.contexts).toContain(emptyManager);
				expect(stops.mock.contexts).toContain(otherManager);
				expect((await cell("x + 1", runtime)).isError).toBe(true);
				expect((await cell("x + 1", empty)).isError).toBe(true);
			}
		},
	);

	it("AC-14: direct session disposal stops a kernel without starting a final snapshot", async () => {
		const { runtime, cell } = await host();
		const spawns = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		expect((await cell("x = 41")).isError).toBe(false);
		const child = spawns.mock.results[spawns.mock.calls.findIndex(([, args]) => args?.includes("rlm.repl"))].value;
		const exited = once(child, "exit");
		const writes = vi.spyOn(ReplKernelManager.prototype as unknown as KernelWire, "writeLine");
		runtime.session.dispose();
		await exited;
		expect(child.exitCode).toBe(0);
		expect(writes.mock.calls.filter(([request]) => request.type === "snapshot")).toEqual([]);
	});

	it("AC-15: unsupported host requests fail without hanging", async () => {
		const { cell } = await host(false);
		const result = await cell("import rlm\nawait rlm.host_request('rlm.run', {'prompt': 'not supported'})");
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(/rlm.run.*not available/);
	});

	it("AC-15: abort settles a hanging real cell", async () => {
		const { runtime, faux } = await host(false);
		const entered = Promise.withResolvers<void>();
		runtime.session.subscribe((event) => {
			if (event.type === "tool_execution_update" && JSON.stringify(event.partialResult).includes("cell-started"))
				entered.resolve();
		});
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("ipython", { code: "print('cell-started', flush=True)\nawait asyncio.Event().wait()" }),
				{ stopReason: "toolUse" },
			),
		]);
		const prompt = runtime.session.prompt("Run the hanging cell");
		await entered.promise;
		await runtime.session.abort();
		await prompt;
		const results = runtime.session.messages.filter((message) => message.role === "toolResult");
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
	});

	it.each(["unset", "missing", "without-runtime"] as const)(
		"AC-16: %s interpreter fails at import check without kernel or network",
		async (mode) => {
			const { cell, dir, open } = await host(false);
			if (mode === "unset") {
				vi.stubEnv(pythonVariable, undefined);
				vi.stubEnv(venvVariable, undefined);
			} else if (mode === "missing") vi.stubEnv(pythonVariable, join(dir, "missing-python"));
			else {
				const bare = join(dir, "bare");
				const created = childProcess.spawnSync(python, ["-m", "venv", "--without-pip", bare], { encoding: "utf8" });
				expect(created.status, created.stderr).toBe(0);
				vi.stubEnv(pythonVariable, join(bare, "bin", "python"));
			}
			const spawns = vi.spyOn(childProcess, "spawn");
			syncBuiltinESMExports();
			const syncImports = vi.spyOn(childProcess, "spawnSync");
			syncBuiltinESMExports();
			const network = vi.fn(() => {
				throw new Error("No network is allowed");
			});
			vi.stubGlobal("fetch", network);
			const tcp = vi.spyOn(net, "connect");
			const secure = vi.spyOn(tls, "connect");
			syncBuiltinESMExports();
			const result = await cell("42");
			expect(result.isError).toBe(true);
			expect(text(result)).toContain(mode === "unset" ? "Kernel venv interpreter" : pythonVariable);
			expect(spawns.mock.calls.filter(([, args]) => args?.includes("rlm.repl"))).toEqual([]);
			expect(network).not.toHaveBeenCalled();
			expect(tcp).not.toHaveBeenCalled();
			expect(secure).not.toHaveBeenCalled();
			if (mode === "without-runtime") {
				expect(syncImports).not.toHaveBeenCalled();
				expect(spawns.mock.calls).toHaveLength(1);
				expect(spawns.mock.calls[0][1]).toEqual(["-P", "-c", "import rlm.repl, dill"]);
				expect(text(result)).toContain("import");
			}
			vi.stubEnv(pythonVariable, python);
			const corrected = await open(SessionManager.inMemory(dir));
			expect(text(await cell("42", corrected)).trim()).toBe("42");
		},
	);

	it("AC-17: the entry passes the ipython factory to exported main and does pi's CLI setup", async () => {
		const title = process.title;
		const codingAgent = process.env.PI_CODING_AGENT;
		const aiAgent = process.env.AI_AGENT;
		const emitWarning = process.emitWarning;
		const dispatcher = getGlobalDispatcher();
		for (const name of [
			"fetch",
			"Headers",
			"Response",
			"Request",
			"FormData",
			"WebSocket",
			"CloseEvent",
			"ErrorEvent",
			"MessageEvent",
			"EventSource",
		] as const)
			vi.stubGlobal(name, globalThis[name]);
		const warned = vi.fn();
		try {
			delete process.env.PI_CODING_AGENT;
			delete process.env.AI_AGENT;
			process.emitWarning = warned as typeof process.emitWarning;
			const main = vi.fn(async () => {
				expect(process.env.PI_CODING_AGENT).toBe("true");
				expect(process.env.AI_AGENT).toBe("pi");
				process.emitWarning("ignored");
			});
			await run(["--version"], main);
			expect(main).toHaveBeenCalledWith(["--version"], {
				extensionFactories: [ipython],
				agentDirFlag: undefined,
				useCliLocationFallback: true,
				interactiveLaunch: { open: expect.any(Function), onPlainOptOut: expect.any(Function) },
			});
			expect(process.title).toBe(APP_NAME);
			expect(warned).not.toHaveBeenCalled();
			const entry = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
			expect(entry).toContain('from "@earendil-works/pi-coding-agent"');
			expect(entry).toContain("run(process.argv.slice(2), main)");
			// Run the package's declared bin target: npm links workspace bins only when the target exists at install.
			const packageDir = fileURLToPath(new URL("../", import.meta.url));
			const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
				bin?: Record<string, string>;
			};
			const binTarget = manifest.bin?.["pi-agent"];
			expect(binTarget).toBeTypeOf("string");
			const bin = join(packageDir, binTarget!);
			// The bin's main opens SettingsManager, which locks an existing settings.json: keep it off the real agent dir.
			const isolated = mkdtempSync(join(tmpdir(), "prime-agent-bin-"));
			cleanups.push(() => rmSync(isolated, { recursive: true, force: true }));
			const result = childProcess.spawnSync(process.execPath, [bin, "--version"], {
				encoding: "utf8",
				env: { ...process.env, HOME: isolated, [ENV_AGENT_DIR]: join(isolated, "agent") },
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim()).toBe(VERSION);
		} finally {
			const installed = getGlobalDispatcher();
			setGlobalDispatcher(dispatcher);
			if (installed !== dispatcher) await installed.destroy();
			process.title = title;
			process.emitWarning = emitWarning;
			if (codingAgent === undefined) delete process.env.PI_CODING_AGENT;
			else process.env.PI_CODING_AGENT = codingAgent;
			if (aiAgent === undefined) delete process.env.AI_AGENT;
			else process.env.AI_AGENT = aiAgent;
		}
	});

	it("AC-5 (#312): direct interactive CLI external SIGINT flushes final kernel snapshot without marking busy cell completed", async () => {
		// test-policy: allow environment-gated-path -- POSIX PTY and SIGINT delivery require a Unix platform; CI runs on Linux and macOS.
		if (process.platform === "win32") return;
		const packageDir = fileURLToPath(new URL("../", import.meta.url));
		const bin = join(packageDir, "dist", "cli.js");
		const dir = mkdtempSync(join(tmpdir(), "prime-sigint-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const agentDir = join(dir, "agent");
		const productDir = join(dir, "product");
		const projectDir = join(dir, "project");
		const sessionFile = join(productDir, "sessions", "sigint.jsonl");
		const busyLog = join(dir, "sigint-busy.log");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(productDir, "sessions"), { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off" }));

		const extPath = join(dir, "sigint-provider.mjs");
		writeFileSync(
			extPath,
			`import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
let step = 0;
export default function (pi) {
	pi.registerProvider("faux-sigint", {
		api: "faux-sigint-api",
		apiKey: "fixture",
		baseUrl: "http://127.0.0.1:1",
		models: [{ id: "faux-sigint-model", name: "Faux SIGINT", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
		streamSimple() {
			const stream = createAssistantMessageEventStream();
			const turn = step++;
			let msg;
			if (turn === 0) {
				msg = fauxAssistantMessage(fauxToolCall("ipython", { code: "saved = 41" }), { stopReason: "toolUse" });
			} else if (turn === 1) {
				const port = Number(process.env.TEST_SIGINT_READY_PORT);
				const busyCode = [
					"import socket",
					"from pathlib import Path",
					"with Path(" + JSON.stringify(process.env.TEST_SIGINT_BUSY_LOG) + ").open('a') as f:",
					"    f.write('busy\\\\n')",
					"with socket.create_connection(('127.0.0.1', " + port + ")) as s:",
					"    s.sendall(b'ready')",
					"await asyncio.Event().wait()",
					"after_busy = 99",
				].join("\\n");
				msg = fauxAssistantMessage(fauxToolCall("ipython", { code: busyCode }), { stopReason: "toolUse" });
			} else {
				msg = fauxAssistantMessage("done");
			}
			queueMicrotask(() => {
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "done", reason: msg.stopReason, message: msg });
				stream.end();
			});
			return stream;
		},
	});
}
`,
		);

		const driver = `
import errno, os, pty, select, signal, socket, struct, sys, termios, fcntl
srv = socket.create_server(("127.0.0.1", 0))
port = srv.getsockname()[1]
srv.setblocking(False)
pid, fd = pty.fork()
if pid == 0:
    os.environ["TEST_SIGINT_READY_PORT"] = str(port)
    os.execv(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 120, 0, 0))
sent = False
try:
    while True:
        watch = [fd] if sent else [fd, srv]
        readable, _, _ = select.select(watch, [], [])
        if srv in readable and not sent:
            conn, _ = srv.accept()
            conn.setblocking(True)
            conn.recv(16)
            conn.close()
            srv.close()
            os.kill(pid, signal.SIGINT)
            sent = True
        if fd in readable:
            try:
                data = os.read(fd, 65536)
            except OSError as err:
                if err.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            sys.stdout.buffer.write(data)
finally:
    os.close(fd)
    try:
        srv.close()
    except OSError:
        pass
_, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(os.WEXITSTATUS(status))
`;

		const runResult = childProcess.spawnSync(
			python,
			[
				"-c",
				driver,
				process.execPath,
				bin,
				"--session",
				sessionFile,
				"--provider",
				"faux-sigint",
				"--model",
				"faux-sigint-model",
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"-e",
				extPath,
				"run busy snapshot test",
			],
			{
				cwd: projectDir,
				env: {
					PATH: process.env.PATH,
					USER: process.env.USER,
					HOME: dir,
					TMPDIR: dir,
					TERM: "xterm-256color",
					COLORTERM: "truecolor",
					[ENV_AGENT_DIR]: agentDir,
					[ENV_PRODUCT_HOME]: productDir,
					[pythonVariable]: python,
					TEST_SIGINT_BUSY_LOG: busyLog,
				},
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		expect(runResult.error).toBeUndefined();
		expect(runResult.status, runResult.stderr || runResult.stdout).toBe(0);

		const loaded = SessionManager.open(sessionFile);
		const snapFile = join(agentDir, "session-artifacts", loaded.getSessionId(), "kernel-state.dill");
		expect(existsSync(snapFile)).toBe(true);
		const toolResults = loaded
			.buildSessionContext()
			.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
		expect(toolResults.length).toBeGreaterThanOrEqual(2);
		expect(toolResults[0].isError).toBe(false);
		expect(toolResults[1].isError).toBe(true);

		const verifyManager = new ReplKernelManager({
			python,
			cwd: projectDir,
			orphanJournalParent: dir,
			snapshot: {
				path: snapFile,
				manifestPath: join(agentDir, "session-artifacts", loaded.getSessionId(), "kernel-state.json"),
			},
		});
		cleanups.push(() => verifyManager.kill());
		await verifyManager.start();
		const restored = await verifyManager.restoreState();
		expect(restored?.restored).toContain("saved");
		expect((await verifyManager.execute("(saved, 'after_busy' in globals())")).result).toBe("(41, False)");
		expect(readFileSync(busyLog, "utf8").trim().split("\n")).toEqual(["busy"]);
	});

	it("AC-6: rlm.tools.call executes registered typed tools through ctx.executeTool with native nested traces across cells", async () => {
		const typedSpy = vi.fn(async (_id, params: { count: number; label: string }) => ({
			content: [{ type: "text" as const, text: `${params.label}:${params.count * 2}` }],
			structuredContent: { doubled: params.count * 2, tag: params.label },
			details: {},
		}));
		const plainSpy = vi.fn(async (_id, params: { msg: string }) => ({
			content: [{ type: "text" as const, text: `plain:${params.msg}` }],
			details: {},
		}));
		const imageSpy = vi.fn(async () => ({
			content: [{ type: "image" as const, data: "AA==", mimeType: "image/png" }],
			details: {},
		}));
		const { runtime, cell } = await host(
			false,
			[
				(pi) => {
					pi.registerTool({
						name: "typed_echo",
						label: "Typed Echo",
						description: "Doubles a count and returns typed output.",
						parameters: Type.Object({ count: Type.Number(), label: Type.String() }),
						outputSchema: Type.Object({ doubled: Type.Number(), tag: Type.String() }),
						execute: typedSpy,
					});
					pi.registerTool({
						name: "plain_echo",
						label: "Plain Echo",
						description: "Returns plain text.",
						parameters: Type.Object({ msg: Type.String() }),
						execute: plainSpy,
					});
					pi.registerTool({
						name: "image_echo",
						label: "Image Echo",
						description: "Returns an image block.",
						parameters: Type.Object({}),
						execute: imageSpy,
					});
				},
			],
			null,
		);

		const events: Array<{ type: string; toolName: string; toolCallId: string; parentToolCallId?: string }> = [];
		runtime.session.subscribe((event) => {
			if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
				events.push({
					type: event.type,
					toolName: event.toolName,
					toolCallId: event.toolCallId,
					parentToolCallId: event.parentToolCallId,
				});
			}
		});

		const first = await cell(`
import json, rlm
listed = [t["name"] for t in await rlm.tools.list()]
typed_val = await rlm.tools.call("typed_echo", {"count": 21, "label": "ok"})
plain_val = await rlm.tools.plain_echo(msg="hi")
image_val = await rlm.tools.call("image_echo", {})
print(json.dumps({"listed": listed, "typed": typed_val, "plain": plain_val, "image": image_val}))
`);
		expect(first.isError, text(first)).toBe(false);
		const parsedFirst = JSON.parse(text(first).trim());
		expect(parsedFirst.listed).toContain("typed_echo");
		expect(parsedFirst.listed).toContain("plain_echo");
		expect(parsedFirst.listed).not.toContain("ipython");
		expect(parsedFirst.typed).toEqual({ doubled: 42, tag: "ok" });
		expect(parsedFirst.plain).toBe("plain:hi");
		expect(parsedFirst.image).toBe("[image omitted: image/png]");
		expect(typedSpy).toHaveBeenCalledTimes(1);
		expect(plainSpy).toHaveBeenCalledTimes(1);
		expect(imageSpy).toHaveBeenCalledTimes(1);
		expect(first.nestedCalls?.complete).toBe(true);
		expect(first.nestedCalls?.calls.map((entry) => entry.name)).toEqual(["typed_echo", "plain_echo", "image_echo"]);
		const firstNestedStarts = events.filter(
			(e) => e.type === "tool_execution_start" && e.parentToolCallId === first.toolCallId,
		);
		expect(firstNestedStarts.map((e) => e.toolName)).toEqual(["typed_echo", "plain_echo", "image_echo"]);

		const second = await cell(`
import json, rlm
print(json.dumps(await rlm.tools.call("typed_echo", {"count": 3, "label": "two"})))
`);
		expect(second.isError, text(second)).toBe(false);
		expect(JSON.parse(text(second).trim())).toEqual({ doubled: 6, tag: "two" });
		expect(second.toolCallId).not.toBe(first.toolCallId);
		expect(second.nestedCalls?.complete).toBe(true);
		expect(second.nestedCalls?.calls.map((entry) => entry.name)).toEqual(["typed_echo"]);
		const secondNestedStarts = events.filter(
			(e) => e.type === "tool_execution_start" && e.parentToolCallId === second.toolCallId,
		);
		expect(secondNestedStarts.map((e) => e.toolName)).toEqual(["typed_echo"]);
	});

	it("AC-6: rlm.tools.call rejects malformed args, approval blocks, error results, excluded/unknown tools, detached tasks, and abort", async () => {
		const typedSpy = vi.fn(async (_id, params: { count: number }) => ({
			content: [{ type: "text" as const, text: String(params.count) }],
			structuredContent: { count: params.count },
			details: {},
		}));
		const failWithStructuredSpy = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "structured failure" }],
			structuredContent: { partial: true },
			isError: true,
			details: {},
		}));
		const slowStarted = Promise.withResolvers<void>();
		const slowAborted = Promise.withResolvers<void>();
		const cellEndStarted = Promise.withResolvers<void>();
		const cellEndAborted = Promise.withResolvers<void>();
		const { runtime, cell, faux } = await host(
			false,
			[
				(pi) => {
					pi.registerTool({
						name: "typed_guard",
						label: "Typed Guard",
						description: "Guarded typed tool.",
						parameters: Type.Object({ count: Type.Number() }),
						outputSchema: Type.Object({ count: Type.Number() }),
						execute: typedSpy,
					});
					pi.registerTool({
						name: "fail_structured",
						label: "Fail Structured",
						description: "Returns isError with structuredContent.",
						parameters: Type.Object({}),
						outputSchema: Type.Object({ partial: Type.Boolean() }),
						execute: failWithStructuredSpy,
					});
					pi.registerTool({
						name: "slow_wait",
						label: "Slow Wait",
						description: "Waits for abort.",
						parameters: Type.Object({ kind: Type.Optional(Type.String()) }),
						execute: async (_id, params: { kind?: string }, signal) => {
							const started = params.kind === "cell-end" ? cellEndStarted : slowStarted;
							const aborted = params.kind === "cell-end" ? cellEndAborted : slowAborted;
							started.resolve();
							await new Promise<void>((resolve) => {
								if (signal?.aborted) {
									aborted.resolve();
									resolve();
									return;
								}
								signal?.addEventListener(
									"abort",
									() => {
										aborted.resolve();
										resolve();
									},
									{ once: true },
								);
							});
							return { content: [{ type: "text", text: "cancelled" }], isError: true, details: {} };
						},
					});
					pi.on("tool_call", (event) => {
						if (event.toolName === "typed_guard" && (event.input as { count?: unknown }).count === 999) {
							return { block: true, reason: "denied by approval hook" };
						}
						return undefined;
					});
				},
			],
			null,
		);

		// Malformed args, non-object args, approval denial, excluded self-call, unknown tool, and isError+structuredContent.
		const rejections = await cell(`
import json, rlm
async def catch(coro):
    try:
        await coro
        return "UNEXPECTED_OK"
    except Exception as exc:
        return f"{type(exc).__name__}: {exc}"

results = {
    "bad_schema": await catch(rlm.tools.call("typed_guard", {"count": "not-a-number"})),
    "bad_args_type": await catch(rlm.tools.call("typed_guard", "not-a-dict")),
    "blocked": await catch(rlm.tools.call("typed_guard", {"count": 999})),
    "self_ipython": await catch(rlm.tools.call("ipython", {"code": "1"})),
    "unknown": await catch(rlm.tools.call("no_such_tool", {})),
    "error_structured": await catch(rlm.tools.call("fail_structured", {})),
}
print(json.dumps(results))
`);
		expect(rejections.isError, text(rejections)).toBe(false);
		const errs = JSON.parse(text(rejections).trim()) as Record<string, string>;
		expect(errs.bad_schema).not.toBe("UNEXPECTED_OK");
		expect(errs.bad_args_type).toMatch(/TypeError|object/);
		expect(errs.blocked).toContain("denied by approval hook");
		expect(errs.self_ipython).toContain("cannot be called from Python");
		expect(errs.unknown).toContain("not available");
		expect(errs.error_structured).toContain("structured failure");
		expect(typedSpy).not.toHaveBeenCalled();
		expect(failWithStructuredSpy).toHaveBeenCalledTimes(1);

		// Detached background task after cell completion must be refused without executing the tool.
		const scheduleDetached = await cell(`
import asyncio, rlm
_detached_gate = asyncio.Event()
async def _detached():
    await _detached_gate.wait()
    try:
        await rlm.tools.call("typed_guard", {"count": 1})
        return "UNEXPECTED_OK"
    except Exception as exc:
        return f"{type(exc).__name__}: {exc}"
_detached_task = asyncio.create_task(_detached())
"scheduled"
`);
		expect(scheduleDetached.isError, text(scheduleDetached)).toBe(false);
		const detachedOutcome = await cell(`
_detached_gate.set()
await _detached_task
`);
		expect(detachedOutcome.isError, text(detachedOutcome)).toBe(false);
		expect(text(detachedOutcome)).toContain("originating cell");
		expect(typedSpy).not.toHaveBeenCalled();

		// In-flight nested tool launched inside a cell must be aborted when its originating cell ends.
		const inflightCell = cell(`
import asyncio, rlm
_bg_tool = asyncio.create_task(rlm.tools.call("slow_wait", {"kind": "cell-end"}))
await asyncio.sleep(0)
"cell-finished"
`);
		await cellEndStarted.promise;
		const inflightResult = await inflightCell;
		expect(inflightResult.isError, text(inflightResult)).toBe(false);
		await cellEndAborted.promise;

		// Aborting the outer ipython cell cancels an in-flight nested tool via its AbortSignal.
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("ipython", { code: 'await rlm.tools.call("slow_wait", {})' }), {
				stopReason: "toolUse",
			}),
		]);
		const prompt = runtime.session.prompt("Run cancellable nested tool");
		await slowStarted.promise;
		await runtime.session.abort();
		await slowAborted.promise;
		await prompt;
	});

	it("AC-6: ipython reachesTools waits only for named connecting MCP servers or tools.list()", async () => {
		const fastListed = Promise.withResolvers<void>();
		const slowInitArrived = Promise.withResolvers<void>();
		const releaseSlow = Promise.withResolvers<void>();
		const slowerInitArrived = Promise.withResolvers<void>();
		const releaseSlower = Promise.withResolvers<void>();
		const slowCallEntered = Promise.withResolvers<void>();
		const listCallEntered = Promise.withResolvers<void>();
		cleanups.push(() => {
			releaseSlow.resolve();
			releaseSlower.resolve();
		});

		const makeTransport = (
			name: string,
			toolName: string,
			replyText: string,
			gate?: { arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> },
			onListed?: () => void,
		): ReturnType<McpTransportFactory> => {
			const listeners = new Set<(message: unknown) => void>();
			const closeListeners = new Set<() => void>();
			const emit = (message: unknown) => {
				for (const listener of listeners) listener(message);
			};
			return {
				async start() {},
				async send(message: unknown) {
					const req = message as {
						id?: number | string;
						method?: string;
						params?: { protocolVersion?: string };
					};
					if (req.id === undefined) return;
					if (req.method === "initialize") {
						const reply = () =>
							emit({
								jsonrpc: "2.0",
								id: req.id,
								result: {
									protocolVersion: req.params?.protocolVersion ?? "2025-11-25",
									capabilities: { tools: {} },
									serverInfo: { name, version: "1.0.0" },
								},
							});
						if (gate) {
							gate.arrived.resolve();
							void gate.release.promise.then(reply);
						} else {
							reply();
						}
						return;
					}
					if (req.method === "tools/list") {
						emit({
							jsonrpc: "2.0",
							id: req.id,
							result: {
								tools: [
									{
										name: toolName,
										description: `Call ${name}.`,
										inputSchema: { type: "object", properties: {} },
									},
								],
							},
						});
						onListed?.();
						return;
					}
					if (req.method === "tools/call") {
						emit({
							jsonrpc: "2.0",
							id: req.id,
							result: { content: [{ type: "text", text: replyText }] },
						});
					}
				},
				async close() {
					for (const listener of closeListeners) listener();
				},
				onMessage(listener) {
					listeners.add(listener as (message: unknown) => void);
					return () => {
						listeners.delete(listener as (message: unknown) => void);
					};
				},
				onError() {
					return () => {};
				},
				onClose(listener) {
					closeListeners.add(listener);
					return () => {
						closeListeners.delete(listener);
					};
				},
			};
		};

		const mcpExt = createMcpExtension({
			loadConfig: () => ({
				servers: [
					{ name: "fast", config: { url: "http://fast.invalid", exposure: "codemode" }, source: "test" },
					{ name: "slow", config: { url: "http://slow.invalid", exposure: "codemode" }, source: "test" },
					{ name: "slower", config: { url: "http://slower.invalid", exposure: "codemode" }, source: "test" },
				],
				errors: [],
			}),
			createTransport: (entry) => {
				if (entry.name === "fast") {
					return makeTransport("fast", "echo", "pong-from-fast", undefined, () => fastListed.resolve());
				}
				if (entry.name === "slow") {
					return makeTransport("slow", "ping", "pong-from-slow", {
						arrived: slowInitArrived,
						release: releaseSlow,
					});
				}
				return makeTransport("slower", "ping", "pong-from-slower", {
					arrived: slowerInitArrived,
					release: releaseSlower,
				});
			},
		});

		const localToolExt: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "local_echo",
				label: "Local Echo",
				description: "Local non-MCP tool.",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "local-ok" }], details: {} }),
			});
		};

		let toolsAfterSlowWait: string[] = [];
		let toolsAfterListWait: string[] = [];
		const beforeMcpExt: ExtensionFactory = (pi) => {
			pi.on("tool_call", (event) => {
				if (event.toolName !== "ipython") return;
				const code = String(event.input.code ?? "");
				if (code.includes("mcp__slow__ping")) slowCallEntered.resolve();
				if (code.includes("tools.list(")) listCallEntered.resolve();
			});
		};
		const afterMcpExt: ExtensionFactory = (pi) => {
			pi.on("tool_call", (event) => {
				if (event.toolName !== "ipython") return;
				const code = String(event.input.code ?? "");
				if (code.includes("mcp__slow__ping")) toolsAfterSlowWait = pi.getAllTools().map((tool) => tool.name);
				if (code.includes("tools.list(")) toolsAfterListWait = pi.getAllTools().map((tool) => tool.name);
			});
		};

		const { runtime, cell } = await host(false, [localToolExt, beforeMcpExt, mcpExt, afterMcpExt], null);
		await Promise.all([fastListed.promise, slowInitArrived.promise, slowerInitArrived.promise]);

		// Ordinary cell, non-MCP rlm.tools.call, and connected MCP server call must not wait on held servers.
		const ordinary = await cell("1 + 1");
		expect(ordinary.isError, text(ordinary)).toBe(false);
		expect(text(ordinary).trim()).toBe("2");

		const nonMcp = await cell('import rlm\nawait rlm.tools.call("local_echo", {})');
		expect(nonMcp.isError, text(nonMcp)).toBe(false);
		expect(text(nonMcp)).toContain("local-ok");

		const connectedMcp = await cell('import rlm\nawait rlm.tools.call("mcp__fast__echo", {})');
		expect(connectedMcp.isError, text(connectedMcp)).toBe(false);
		expect(text(connectedMcp)).toContain("pong-from-fast");
		expect(runtime.session.getCallableToolNames()).toContain("mcp__fast__echo");
		expect(runtime.session.getCallableToolNames()).not.toContain("mcp__slow__ping");
		expect(runtime.session.getCallableToolNames()).not.toContain("mcp__slower__ping");

		// Naming a held server (including via `from rlm import tools`) waits only for that server, not other held servers.
		const slowCall = cell('from rlm import tools\nawait tools.call("mcp__slow__ping", {})');
		await slowCallEntered.promise;
		expect(runtime.session.getCallableToolNames()).not.toContain("mcp__slow__ping");
		releaseSlow.resolve();
		const slowResult = await slowCall;
		expect(toolsAfterSlowWait).toContain("mcp__slow__ping");
		expect(toolsAfterSlowWait).not.toContain("mcp__slower__ping");
		expect(slowResult.isError, text(slowResult)).toBe(false);
		expect(text(slowResult)).toContain("pong-from-slow");

		// rlm.tools.list() waits for all remaining connecting servers before executing.
		const listCall = cell('import json, rlm\nprint(json.dumps([t["name"] for t in await rlm.tools.list()]))');
		await listCallEntered.promise;
		expect(runtime.session.getCallableToolNames()).not.toContain("mcp__slower__ping");
		releaseSlower.resolve();
		const listResult = await listCall;
		expect(toolsAfterListWait).toContain("mcp__slower__ping");
		expect(listResult.isError, text(listResult)).toBe(false);
		const listedNames = JSON.parse(text(listResult).trim()) as string[];
		expect(listedNames).toContain("mcp__slower__ping");
		expect(listedNames).toContain("mcp__slow__ping");
		expect(listedNames).toContain("mcp__fast__echo");
		expect(listedNames).toContain("local_echo");
	});

	function createOfflineSkillFixture() {
		const realUv = (process.env.PATH ?? "")
			.split(delimiter)
			.map((entry) => join(entry, process.platform === "win32" ? "uv.exe" : "uv"))
			.find((candidate) => existsSync(candidate));
		expect(realUv, "uv must be on PATH").toBeTruthy();

		const cliEntry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
		const dir = mkdtempSync(join(tmpdir(), "prime-proj-skill-e2e-"));
		const homeDir = join(dir, "home");
		const agentDir = join(dir, "agent");
		const productDir = join(dir, "product");
		const projectDir = join(dir, "project");
		const subDir = join(projectDir, "packages", "sub");
		const otherDir = join(dir, "other");
		const testVenv = join(dir, "test-venv");
		const shimBin = join(dir, "shim-bin");
		for (const p of [homeDir, agentDir, productDir, projectDir, subDir, otherDir, shimBin]) {
			mkdirSync(p, { recursive: true });
		}
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off" }));

		// Build a disposable venv inheriting the runtime venv's site-packages so real uv installs never mutate the shared venv.
		const venvCreate = spawnSync(python, ["-m", "venv", "--without-pip", testVenv], {
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(venvCreate.status, venvCreate.stderr).toBe(0);
		const testVenvPython = join(
			testVenv,
			process.platform === "win32" ? "Scripts" : "bin",
			process.platform === "win32" ? "python.exe" : "python",
		);
		// Importing mcp here compiles its bytecode in setup, not inside the first timed row of a freshly synced runtime.
		const baseSiteRes = spawnSync(
			python,
			[
				"-c",
				"import site, pathlib, rlm, mcp; print(site.getsitepackages()[0]); print(pathlib.Path(rlm.__file__).resolve().parents[1])",
			],
			{ encoding: "utf8", timeout: 10_000 },
		);
		expect(baseSiteRes.status, baseSiteRes.stderr).toBe(0);
		const testSiteRes = spawnSync(testVenvPython, ["-c", "import site; print(site.getsitepackages()[0])"], {
			encoding: "utf8",
			timeout: 10_000,
		});
		expect(testSiteRes.status, testSiteRes.stderr).toBe(0);
		writeFileSync(join(testSiteRes.stdout.trim(), "_prime_runtime_base.pth"), `${baseSiteRes.stdout.trim()}\n`);

		// Shim uv so `sync` keeps the disposable venv intact, `pip freeze` reads the real runtime venv's locked
		// packages, and `pip install` runs real uv --offline against the disposable venv.
		writeFileSync(
			join(shimBin, "uv"),
			`#!/bin/sh
if [ "$1" = "sync" ]; then
  exit 0
fi
if [ "$1" = "pip" ] && [ "$2" = "freeze" ]; then
  exec "${realUv}" pip freeze --exclude-editable --python "${python}"
fi
if [ "$1" = "pip" ] && [ "$2" = "install" ]; then
  shift 2
  exec "${realUv}" pip install --offline "$@"
fi
exec "${realUv}" "$@"
`,
			{ mode: 0o700 },
		);

		const writeOfflineSkill = (
			root: string,
			name: string,
			initSource: string,
			options: { readonly layout?: "src" | "flat" } = {},
		) => {
			const importName = name.replaceAll("-", "_");
			const layout = options.layout ?? "src";
			const skillDir = join(root, name);
			const pkgDir = layout === "src" ? join(skillDir, "src", importName) : join(skillDir, importName);
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(
				join(skillDir, "SKILL.md"),
				`---\nname: ${name}\ndescription: Offline Python skill ${name}\n---\nUse \`import ${importName}\`.\n`,
			);
			writeFileSync(
				join(skillDir, "pyproject.toml"),
				[
					"[project]",
					`name = ${JSON.stringify(name)}`,
					'version = "0.1.0"',
					'requires-python = ">=3.11"',
					"",
					"[build-system]",
					"requires = []",
					'build-backend = "_build"',
					'backend-path = ["."]',
				].join("\n"),
			);
			const editableRootExpr =
				layout === "src"
					? 'str((Path(__file__).parent / "src").resolve())'
					: "str(Path(__file__).parent.resolve())";
			writeFileSync(
				join(skillDir, "_build.py"),
				[
					"from pathlib import Path",
					"import zipfile",
					`DIST = ${JSON.stringify(importName)}`,
					`NAME = ${JSON.stringify(name)}`,
					"def _write_meta(zf):",
					'    zf.writestr(f"{DIST}-0.1.0.dist-info/METADATA", f"Metadata-Version: 2.1\\nName: {NAME}\\nVersion: 0.1.0\\n")',
					'    zf.writestr(f"{DIST}-0.1.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
					'    zf.writestr(f"{DIST}-0.1.0.dist-info/RECORD", "")',
					"def build_editable(wheel_directory, config_settings=None, metadata_directory=None):",
					'    wheel = f"{DIST}-0.1.0-py3-none-any.whl"',
					`    root = ${editableRootExpr}`,
					'    with zipfile.ZipFile(Path(wheel_directory) / wheel, "w") as zf:',
					'        zf.writestr(f"{DIST}.pth", root + "\\n")',
					"        _write_meta(zf)",
					"    return wheel",
				].join("\n"),
			);
			writeFileSync(join(pkgDir, "__init__.py"), initSource);
			return skillDir;
		};

		// User skill (installed editable by kernel setup).
		writeOfflineSkill(
			join(agentDir, "skills"),
			"shared-skill",
			'class SharedBox:\n    ORIGIN = "user"\n    def __init__(self, v):\n        self.v = v\ndef value():\n    return "from-user"\n',
		);

		// Project skills (never installed by kernel setup).
		const projOnlyDir = writeOfflineSkill(
			join(projectDir, ".agents", "skills"),
			"proj-only",
			'import dill\nclass ProjBox:\n    ORIGIN = "project-only"\n    def __init__(self, v):\n        self.v = v\ndef value():\n    return f"from-project-only:{bool(dill.dumps(1))}"\n',
		);
		const flatSkillDir = writeOfflineSkill(
			join(projectDir, ".agents", "skills"),
			"flat-skill",
			'def value():\n    return "from-flat-project"\n',
			{ layout: "flat" },
		);
		writeOfflineSkill(
			join(projectDir, ".agents", "skills"),
			"shared-skill",
			'class SharedBox:\n    ORIGIN = "project"\n    def __init__(self, v):\n        self.v = v\ndef value():\n    return "from-project"\n',
		);
		writeOfflineSkill(
			join(projectDir, ".agents", "skills"),
			"mcp",
			'SHADOWED_BY_PROJECT = True\ndef value():\n    return "fake-mcp"\n',
		);
		writeOfflineSkill(
			join(projectDir, ".agents", "skills"),
			"needs-missing-pkg",
			"import definitely_missing_pkg_xyz\n",
		);

		const runSetup = () => {
			new ProjectTrustStore(agentDir).set(projectDir, true);
			const res = spawnSync(process.execPath, [cliEntry, "kernel", "setup"], {
				cwd: projectDir,
				env: {
					...process.env,
					HOME: homeDir,
					PATH: `${shimBin}${delimiter}${process.env.PATH ?? ""}`,
					[ENV_AGENT_DIR]: agentDir,
					[ENV_PRODUCT_HOME]: productDir,
					[venvVariable]: testVenv,
					[pythonVariable]: undefined,
				},
				encoding: "utf8",
				timeout: 30_000,
			});
			expect(res.status, res.stderr).toBe(0);
		};

		const runCell = async (opts: {
			cwd: string;
			trusted: boolean;
			code: string;
			customPython?: string;
			sessionId?: string;
			sessionPath?: string;
			mode?: "create" | "reopen";
		}) => {
			vi.stubEnv(ENV_AGENT_DIR, agentDir);
			vi.stubEnv(ENV_PRODUCT_HOME, productDir);
			vi.stubEnv(venvVariable, testVenv);
			if (opts.customPython) vi.stubEnv(pythonVariable, opts.customPython);
			else vi.stubEnv(pythonVariable, undefined);
			new ProjectTrustStore(agentDir).set(projectDir, opts.trusted);
			const faux = fauxProvider();
			const modelRuntime = await ModelRuntime.create({
				authPath: join(dir, "auth.json"),
				modelsPath: join(dir, "models.json"),
			});
			modelRuntime.registerNativeProvider(faux.provider);
			const sessionId = opts.sessionId ?? randomUUID();
			const opened = await openHostedSession({
				descriptor: {
					activeSessionId: sessionId,
					cwd: opts.cwd,
					sessionPath: opts.sessionPath ?? join(productDir, "sessions", `${sessionId}.jsonl`),
				},
				agentDir,
				modelRuntime,
				mode: opts.mode ?? "create",
				selection: { model: faux.getModel() },
			});
			try {
				faux.setResponses([
					fauxAssistantMessage(fauxToolCall("ipython", { code: opts.code }), { stopReason: "toolUse" }),
					fauxAssistantMessage("done"),
				]);
				await opened.session.prompt("run skill check");
				return opened.session.messages.findLast((m): m is ToolResultMessage => m.role === "toolResult")!;
			} finally {
				await opened.close("restart");
			}
		};

		const dispose = () => rmSync(dir, { recursive: true, force: true });

		return { productDir, projectDir, subDir, otherDir, projOnlyDir, flatSkillDir, runSetup, runCell, dispose };
	}

	describe("AC-7: project skills without kernel setup", () => {
		let fixture: ReturnType<typeof createOfflineSkillFixture>;
		beforeAll(() => {
			fixture = createOfflineSkillFixture();
		});
		afterAll(() => {
			fixture?.dispose();
		});

		it("AC-7: trusted project skills (src and flat) import without setup, keep runtime packages ahead, and report missing deps plainly", async () => {
			const trustedRoot = await fixture.runCell({
				cwd: fixture.projectDir,
				trusted: true,
				code: `import mcp, proj_only, flat_skill, rlm, sys
from pathlib import Path
proj_src = str((Path(${JSON.stringify(fixture.projOnlyDir)}) / "src").resolve())
flat_root = str(Path(${JSON.stringify(fixture.flatSkillDir)}).resolve())
runtime_root = str(Path(rlm.__file__).resolve().parents[1])
resolved_path = [str(Path(p).resolve()) if p else "" for p in sys.path]
site_idx = max(i for i, p in enumerate(resolved_path) if Path(p).name in ("site-packages", "dist-packages"))
runtime_idx = resolved_path.index(runtime_root)
proj_idx = resolved_path.index(proj_src)
flat_idx = resolved_path.index(flat_root)
mcp_shadowed = getattr(mcp, "SHADOWED_BY_PROJECT", False)
try:
    import needs_missing_pkg
    missing_err = "unexpected"
except ModuleNotFoundError as exc:
    missing_err = f"{exc.name}|{exc}"
f"{proj_only.value()}|{flat_skill.value()}|{mcp_shadowed}|{site_idx < runtime_idx < flat_idx < proj_idx}|{missing_err}"`,
			});
			expect(trustedRoot.isError, text(trustedRoot)).toBe(false);
			expect(text(trustedRoot)).toContain(
				"from-project-only:True|from-flat-project|False|True|definitely_missing_pkg_xyz|",
			);
			expect(text(trustedRoot)).not.toContain("not installed in the kernel environment");
		});

		it("AC-7: trusted subdirectory discovers ancestor project skills without setup", async () => {
			const trustedSub = await fixture.runCell({
				cwd: fixture.subDir,
				trusted: true,
				code: "import proj_only, flat_skill\nf'{proj_only.value()}|{flat_skill.value()}'",
			});
			expect(trustedSub.isError, text(trustedSub)).toBe(false);
			expect(text(trustedSub)).toContain("from-project-only:True|from-flat-project");
		});

		it("AC-7: custom interpreter loads trusted project skills from sys.path without setup", async () => {
			const customInterp = await fixture.runCell({
				cwd: fixture.projectDir,
				trusted: true,
				customPython: python,
				code: "import proj_only, flat_skill\nf'{proj_only.value()}|{flat_skill.value()}'",
			});
			expect(customInterp.isError, text(customInterp)).toBe(false);
			expect(text(customInterp)).toContain("from-project-only:True|from-flat-project");
		});

		it("AC-7: untrusted sessions add no project paths and refuse project-only skills", async () => {
			const untrusted = await fixture.runCell({
				cwd: fixture.projectDir,
				trusted: false,
				code: `import sys
from pathlib import Path
proj_src = str((Path(${JSON.stringify(fixture.projOnlyDir)}) / "src").resolve())
in_path = any(p and str(Path(p).resolve()) == proj_src for p in sys.path)
try:
    import proj_only
    imported = "unexpected"
except ModuleNotFoundError:
    imported = "blocked"
f"{in_path}|{imported}"`,
			});
			expect(untrusted.isError, text(untrusted)).toBe(false);
			expect(text(untrusted)).toContain("False|blocked");
		});
	});

	describe("AC-7: project skills after kernel setup", () => {
		let fixture: ReturnType<typeof createOfflineSkillFixture>;
		beforeAll(() => {
			fixture = createOfflineSkillFixture();
			fixture.runSetup();
		});
		afterAll(() => {
			fixture?.dispose();
		});

		it("AC-7: trusted project skill overrides installed user skill and revives saved project instances across reopen", async () => {
			const sessionId = randomUUID();
			const sessionPath = join(fixture.productDir, "sessions", `${sessionId}.jsonl`);
			const inProject = await fixture.runCell({
				cwd: fixture.projectDir,
				trusted: true,
				sessionId,
				sessionPath,
				mode: "create",
				code: `import shared_skill, proj_only
pbox = proj_only.ProjBox(1)
sbox = shared_skill.SharedBox(2)
f"{shared_skill.value()}|{proj_only.value()}|{pbox.ORIGIN}:{pbox.v}|{sbox.ORIGIN}:{sbox.v}"`,
			});
			expect(inProject.isError, text(inProject)).toBe(false);
			expect(text(inProject)).toContain("from-project|from-project-only:True|project-only:1|project:2");

			const afterRestart = await fixture.runCell({
				cwd: fixture.projectDir,
				trusted: true,
				sessionId,
				sessionPath,
				mode: "reopen",
				code: `import os, proj_only, shared_skill
env_leaked = "PI_AGENT_KERNEL_PROJECT_SKILL_PATHS" in os.environ
f"{pbox.ORIGIN}:{pbox.v}|{sbox.ORIGIN}:{sbox.v}|{isinstance(pbox, proj_only.ProjBox)}|{isinstance(sbox, shared_skill.SharedBox)}|{env_leaked}"`,
			});
			expect(afterRestart.isError, text(afterRestart)).toBe(false);
			expect(text(afterRestart)).not.toContain("Failed to revive");
			expect(text(afterRestart)).toContain("project-only:1|project:2|True|True|False");
		});

		it("AC-7: outside the project the installed user skill wins and project-only skills are absent", async () => {
			const elsewhere = await fixture.runCell({
				cwd: fixture.otherDir,
				trusted: true,
				code: `import shared_skill
try:
    import proj_only
    p = "leaked"
except ModuleNotFoundError:
    p = "absent"
f"{shared_skill.value()}|{p}"`,
			});
			expect(elsewhere.isError, text(elsewhere)).toBe(false);
			expect(text(elsewhere)).toContain("from-user|absent");
		});

		it("AC-7: untrusted session inside the project falls back to installed user skill and blocks project-only skills", async () => {
			const untrusted = await fixture.runCell({
				cwd: fixture.projectDir,
				trusted: false,
				code: `import shared_skill
try:
    import proj_only
    p = "unexpected"
except ModuleNotFoundError:
    p = "blocked"
f"{shared_skill.value()}|{p}"`,
			});
			expect(untrusted.isError, text(untrusted)).toBe(false);
			expect(text(untrusted)).toContain("from-user|blocked");
		});
	});
});
