import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_RLM_EXTRA_IMPORT_NAMES,
	DEFAULT_RLM_EXTRA_UV_ARGS,
	ensureKernelPython,
	type KernelPythonSkill,
	kernelVenvPython,
	resolveRuntimeIdentity,
} from "../src/core/kernel/bootstrap.js";
import { snapshotPathIn } from "../src/core/kernel/state-snapshot.js";
import { IpythonKernelProvisioner } from "../src/core/tools/ipython.js";
import { canSignalPid } from "../src/utils/child-process.js";

const renameFault = vi.hoisted(() => ({ remaining: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const rename: typeof actual.rename = async (from, to) => {
		if (renameFault.remaining === 0) return actual.rename(from, to);
		renameFault.remaining -= 1;
		throw new Error("EBUSY: marker held open");
	};
	return { ...actual, rename };
});

const tsxPath = resolve(__dirname, "../../../node_modules/tsx/dist/cli.mjs");
const kernelSyncChildPath = resolve(__dirname, "helpers/kernel-sync-child.ts");

let tempDir = "";
let originalEnv: NodeJS.ProcessEnv;
let runtimeIdentity = "";

function pyprojectHash(pyprojectPath: string): string {
	return `sha256:${createHash("sha256").update(readFileSync(pyprojectPath)).digest("hex")}`;
}

function writeExecutable(filePath: string, content: string): void {
	writeFileSync(filePath, content);
	chmodSync(filePath, 0o755);
}

function writeBootstrapVersion(venv: string, pythonSkills: readonly KernelPythonSkill[] = [], schema = 10): void {
	writeFileSync(
		join(venv, ".bootstrap-version"),
		`${JSON.stringify({
			schema,
			runtime: runtimeIdentity,
			snapshot: "dill",
			extraUvArgs: DEFAULT_RLM_EXTRA_UV_ARGS,
			pythonSkills: pythonSkills.map((skill) => ({
				importName: skill.importName,
				packagePath: skill.packagePath,
				pyprojectPath: skill.pyprojectPath,
				pyprojectHash: pyprojectHash(skill.pyprojectPath),
			})),
		})}\n`,
	);
}

function createPythonSkill(name = "web-search"): KernelPythonSkill {
	const packagePath = join(tempDir, "skills", name);
	const importName = name.replaceAll("-", "_");
	const pyprojectPath = join(packagePath, "pyproject.toml");
	mkdirSync(join(packagePath, "src", importName), { recursive: true });
	writeFileSync(
		pyprojectPath,
		`[project]
name = "${name}"
version = "0.1.0"
`,
	);
	writeFileSync(join(packagePath, "src", importName, "__init__.py"), "async def run():\n    return 'ok'\n");
	return {
		name,
		importName,
		packagePath,
		pyprojectPath,
	};
}

function createPythonSkillWithDependency(name: string, dependencyName: string): KernelPythonSkill {
	const skill = createPythonSkill(name);
	writeFileSync(
		skill.pyprojectPath,
		`[project]
name = "${name}"
version = "0.1.0"
dependencies = ["${dependencyName}"]
`,
	);
	return skill;
}

function writeFakePython(
	filePath: string,
	importableModules: readonly string[],
	deniedProbes: readonly string[] = [],
): void {
	const cases = importableModules.map((moduleName) => `    "import ${moduleName}") exit 0 ;;`).join("\n");
	const denyCases = deniedProbes.map((probe) => `    *"${probe}"*) exit 1 ;;`).join("\n");
	const runtimeCase =
		importableModules.includes("rlm") && !deniedProbes.includes("_harness_methods")
			? '    *"_harness_methods"*) exit 0 ;;'
			: "";
	writeExecutable(
		filePath,
		[
			"#!/bin/sh",
			'if [ "$1" = "-c" ]; then',
			'  case "$2" in',
			cases,
			denyCases,
			runtimeCase,
			"    *) exit 1 ;;",
			"  esac",
			"fi",
			"exit 0",
			"",
		].join("\n"),
	);
}

function installFakeUv(): string {
	const binDir = join(tempDir, "bin");
	mkdirSync(binDir, { recursive: true });
	const logPath = join(tempDir, "uv.log");
	const extraImportCases = DEFAULT_RLM_EXTRA_IMPORT_NAMES.map((moduleName) => `    "import ${moduleName}") exit 0 ;;`);
	process.env.UV_LOG = logPath;
	process.env.PATH = `${binDir}${process.env.PATH ? `:${process.env.PATH}` : ""}`;
	writeExecutable(
		join(binDir, "uv"),
		[
			"#!/bin/sh",
			"set -e",
			'printf "%s\\n" "$*" >> "$UV_LOG"',
			'if [ "$1" = "python" ]; then',
			"  exit 0",
			"fi",
			'if [ "$1" = "venv" ]; then',
			'  venv="$2"',
			'  mkdir -p "$venv/bin"',
			"  cat > \"$venv/bin/python\" <<'PY'",
			"#!/bin/sh",
			'if [ "$1" = "-c" ]; then',
			'  case "$2" in',
			'    "import rlm") exit 0 ;;',
			...extraImportCases,
			'    *"_harness_methods"*) exit 0 ;;',
			"    *) exit 1 ;;",
			"  esac",
			"fi",
			"exit 0",
			"PY",
			'  chmod +x "$venv/bin/python"',
			"  exit 0",
			"fi",
			'if [ "$1" = "pip" ]; then',
			'  marker_file=""',
			'  seen_editable=""',
			'  prev=""',
			'  for arg in "$@"; do',
			'    if [ "$prev" = "--python" ]; then',
			'      marker_file="$(dirname "$arg")/../.bootstrap-version"',
			"    fi",
			'    if [ "$arg" = "--editable" ]; then',
			"      seen_editable=1",
			"    fi",
			'    if [ "$UV_HANG_ARG" != "" ] && [ "$arg" = "$UV_HANG_ARG" ]; then',
			"      sleep 30",
			"    fi",
			'    if [ "$UV_FAIL_ARG" != "" ] && [ "$arg" = "$UV_FAIL_ARG" ]; then',
			"      exit 1",
			"    fi",
			'    prev="$arg"',
			"  done",
			'  if [ "$seen_editable" != "" ] && [ "$marker_file" != "" ]; then',
			'    if [ -f "$marker_file" ]; then',
			'      printf "MARKER %s\n" "$(cat "$marker_file")" >> "$UV_LOG"',
			"    else",
			'      printf "MARKER missing\n" >> "$UV_LOG"',
			"    fi",
			"  fi",
			"  exit 0",
			"fi",
			"exit 2",
			"",
		].join("\n"),
	);
	return logPath;
}

function writeReadyVenv(venv: string): void {
	mkdirSync(join(venv, "bin"), { recursive: true });
	writeFakePython(kernelVenvPython(venv), ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]);
	writeBootstrapVersion(venv);
}

// Waits for a prewarm without ensure(), which would count as a tool call.
async function prewarmSettled(provisioner: IpythonKernelProvisioner): Promise<void> {
	await (Reflect.get(provisioner, "managerPromise") as Promise<unknown> | undefined)?.catch(() => {});
}

async function failSetup(uvBody: string): Promise<string> {
	installFakeUv();
	writeExecutable(join(tempDir, "bin", "uv"), `#!/bin/sh\n${uvBody}\n`);
	process.env.PRIME_AGENT_KERNEL_VENV = join(tempDir, "kernel-venv");
	return ensureKernelPython().then(
		() => "resolved",
		(error: Error) => error.message,
	);
}

describe("kernel bootstrap", () => {
	beforeEach(async () => {
		runtimeIdentity = await resolveRuntimeIdentity();
		originalEnv = { ...process.env };
		tempDir = mkdtempSync(join(tmpdir(), "prime-agent-kernel-bootstrap-"));
		process.env.HOME = tempDir;
		process.env.PATH = originalEnv.PATH ?? "";
		delete process.env.PRIME_AGENT_KERNEL_PYTHON;
		delete process.env.PRIME_AGENT_KERNEL_VENV;
		delete process.env.XDG_DATA_HOME;
	});

	afterEach(() => {
		renameFault.remaining = 0;
		process.env = originalEnv;
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	it("bootstraps a missing venv with uv, the runtime, extras and editable Python skills", async () => {
		const logPath = installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		const pythonSkill = createPythonSkill();
		process.env.PRIME_AGENT_KERNEL_VENV = venv;

		await expect(ensureKernelPython({ pythonSkills: [pythonSkill] })).resolves.toBe(join(venv, "bin", "python"));

		const log = readFileSync(logPath, "utf8");
		expect(log).toContain("python install 3.14");
		expect(log).toContain(`venv ${venv} --python 3.14`);
		expect(log).not.toContain("--seed");
		expect(log).toContain("pip install --python");
		expect(log).not.toContain("ipykernel");
		expect(log).toContain("prime-agent-runtime");
		expect(log).toContain("dill");
		expect(log).toContain(`--editable ${pythonSkill.packagePath}`);
		for (const uvArg of DEFAULT_RLM_EXTRA_UV_ARGS) {
			expect(log).toContain(uvArg);
		}

		// The on-disk manifest is what every later warm-start decision reads.
		const version = JSON.parse(readFileSync(join(venv, ".bootstrap-version"), "utf8"));
		expect(version).toEqual({
			schema: 10,
			runtime: runtimeIdentity,
			snapshot: "dill",
			extraUvArgs: DEFAULT_RLM_EXTRA_UV_ARGS,
			pythonSkills: [
				{
					importName: pythonSkill.importName,
					packagePath: pythonSkill.packagePath,
					pyprojectPath: pythonSkill.pyprojectPath,
					pyprojectHash: pyprojectHash(pythonSkill.pyprojectPath),
				},
			],
		});
		expect(version.runtime).toMatch(/^sha256:/);
	});

	it.each([
		{ name: "a sibling skill directory", packageName: undefined, dependency: "attach-image" },
		{
			name: "a sibling whose package and directory names differ",
			packageName: "prime-agent-skill-attach-image",
			dependency: "prime-agent-skill-attach-image",
		},
		{
			name: "a dependency declared with extras and a version bound",
			packageName: undefined,
			dependency: "attach-image[httpx]>4.0.0",
		},
	])("installs $name as an editable package", async ({ packageName, dependency }) => {
		const logPath = installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		const dependencySkill = createPythonSkill("attach-image");
		if (packageName) {
			writeFileSync(dependencySkill.pyprojectPath, `[project]\nname = "${packageName}"\nversion = "0.1.0"\n`);
		}
		const dependentSkill = createPythonSkillWithDependency("orchestration-heartbeat", dependency);
		process.env.PRIME_AGENT_KERNEL_VENV = venv;

		await expect(ensureKernelPython({ pythonSkills: [dependentSkill] })).resolves.toBe(join(venv, "bin", "python"));

		const log = readFileSync(logPath, "utf8");
		expect(log).toContain(`--editable ${dependencySkill.packagePath}`);
		expect(log).toContain(`--editable ${dependentSkill.packagePath}`);
	});

	it("keeps the previous marker and surfaces the error when every marker swap fails", async () => {
		installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		const python = join(venv, "bin", "python");
		const markerPath = join(venv, ".bootstrap-version");
		mkdirSync(join(venv, "bin"), { recursive: true });
		writeFakePython(python, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]);
		writeBootstrapVersion(venv, [createPythonSkill()]);
		const marker = readFileSync(markerPath, "utf8");
		process.env.PRIME_AGENT_KERNEL_VENV = venv;
		renameFault.remaining = 3;

		await expect(ensureKernelPython({ pythonSkills: [createPythonSkill("agent-b")] })).rejects.toThrow(/EBUSY/);

		expect(readFileSync(markerPath, "utf8")).toBe(marker);
		expect(existsSync(`${markerPath}.tmp`)).toBe(false);
	});

	it("keeps a synced venv with a sibling dependency zero-cost across later and no-skill calls", async () => {
		const logPath = installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		createPythonSkill("agent-b");
		const pythonSkill = createPythonSkillWithDependency("agent-a", "agent-b");
		process.env.PRIME_AGENT_KERNEL_VENV = venv;

		await expect(ensureKernelPython({ pythonSkills: [pythonSkill] })).resolves.toBe(join(venv, "bin", "python"));
		const syncedLog = readFileSync(logPath, "utf8");
		await utimes(join(venv, ".bootstrap-version"), 0, 0);

		await expect(ensureKernelPython()).resolves.toBe(join(venv, "bin", "python"));
		await expect(ensureKernelPython({ pythonSkills: [pythonSkill] })).resolves.toBe(join(venv, "bin", "python"));

		expect(readFileSync(logPath, "utf8")).toBe(syncedLog);
		expect((await stat(join(venv, ".bootstrap-version"))).mtimeMs).toBe(0);
	});

	it("retries a busy marker swap before the first install and keeps a failed skill out of the record", async () => {
		const logPath = installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		const installedSkill = createPythonSkill("agent-a");
		const brokenSkill = createPythonSkill("agent-b");
		process.env.PRIME_AGENT_KERNEL_VENV = venv;
		process.env.UV_FAIL_ARG = brokenSkill.packagePath;
		renameFault.remaining = 2;

		await expect(ensureKernelPython({ pythonSkills: [installedSkill, brokenSkill] })).resolves.toBe(
			join(venv, "bin", "python"),
		);
		const markers = readFileSync(logPath, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("MARKER "))
			.map((probe) => probe.slice("MARKER ".length));
		expect(JSON.parse(markers[0]).pythonSkills).toEqual([]);
		const version = JSON.parse(readFileSync(join(venv, ".bootstrap-version"), "utf8"));
		expect(version.pythonSkills.map((skill: { importName: string }) => skill.importName)).toEqual([
			installedSkill.importName,
		]);
	});

	// test-policy: allow explicit-test-timeout -- bounds real killed tsx respawn and resume variance, not the assertion
	it("resumes a real killed mid-sync process without rebuilding the venv", { timeout: 60_000 }, async () => {
		const logPath = installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		const python = join(venv, "bin", "python");
		const staleSkill = createPythonSkill("agent-a");
		const recordedSkill = createPythonSkill("agent-b");
		const hangingSkill = createPythonSkill("agent-c");
		mkdirSync(join(venv, "bin"), { recursive: true });
		writeFakePython(python, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]);
		writeBootstrapVersion(venv, [staleSkill, recordedSkill]);
		writeFileSync(staleSkill.pyprojectPath, `[project]\nname = "${staleSkill.name}"\nversion = "0.2.0"\n`);
		process.env.PRIME_AGENT_KERNEL_VENV = venv;

		const child = spawn(process.execPath, [tsxPath, kernelSyncChildPath], {
			env: {
				...process.env,
				KERNEL_SYNC_CHILD_SKILLS: JSON.stringify([staleSkill, recordedSkill, hangingSkill]),
				TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
				UV_HANG_ARG: hangingSkill.packagePath,
			},
			stdio: "ignore",
			detached: true,
		});
		try {
			const deadline = Date.now() + 30_000;
			while (Date.now() < deadline) {
				if (child.exitCode !== null || child.signalCode !== null) break;
				const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
				if (
					log.includes(`--editable ${staleSkill.packagePath}`) &&
					log.includes(`--editable ${hangingSkill.packagePath}`)
				) {
					break;
				}
				// test-policy: allow wall-clock-sleep -- polls the external fake-uv log appends; no in-process signal exists
				await sleep(50);
			}
		} finally {
			const pid = child.pid;
			if (pid !== undefined) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			}
			await new Promise((resolve) => child.once("exit", resolve));
		}
		const versionAtKill = JSON.parse(readFileSync(join(venv, ".bootstrap-version"), "utf8"));
		expect(versionAtKill.pythonSkills.map((skill: { importName: string }) => skill.importName)).toEqual([
			staleSkill.importName,
			recordedSkill.importName,
		]);
		expect(versionAtKill.pythonSkills[0].pyprojectHash).toBe(pyprojectHash(staleSkill.pyprojectPath));

		await expect(ensureKernelPython({ pythonSkills: [staleSkill, recordedSkill, hangingSkill] })).resolves.toBe(
			python,
		);

		const lines = readFileSync(logPath, "utf8").split("\n");
		expect(lines.some((line) => line.startsWith(`venv ${venv} `))).toBe(false);
		expect(lines.filter((line) => line.includes(`--editable ${staleSkill.packagePath}`))).toHaveLength(1);
		expect(lines.filter((line) => line.includes(`--editable ${recordedSkill.packagePath}`))).toHaveLength(0);
		expect(lines.filter((line) => line.includes(`--editable ${hangingSkill.packagePath}`))).toHaveLength(2);
		const version = JSON.parse(readFileSync(join(venv, ".bootstrap-version"), "utf8"));
		expect(version.pythonSkills.map((skill: { importName: string }) => skill.importName)).toEqual([
			staleSkill.importName,
			recordedSkill.importName,
			hangingSkill.importName,
		]);
	});

	it("shares concurrent bootstrap work in one process", async () => {
		const logPath = installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		const python = join(venv, "bin", "python");
		process.env.PRIME_AGENT_KERNEL_VENV = venv;

		await expect(Promise.all([ensureKernelPython(), ensureKernelPython()])).resolves.toEqual([python, python]);

		const log = readFileSync(logPath, "utf8");
		expect(log.split("\n").filter((line) => line.startsWith(`venv ${venv} `))).toHaveLength(1);
	});

	it.each([
		{ name: "there is no venv", prepare: () => [] },
		{
			name: "the runtime source changed",
			prepare: (venv: string) => {
				writeReadyVenv(venv);
				runtimeIdentity = "sha256:stale";
				writeBootstrapVersion(venv);
				return [];
			},
		},
		{
			name: "a skill is not installed yet",
			prepare: (venv: string) => {
				writeReadyVenv(venv);
				return [createPythonSkill()];
			},
		},
	])("skips an offline prewarm when $name (peterkc/prime-agent#338)", async ({ prepare }) => {
		const logPath = installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		process.env.PRIME_AGENT_KERNEL_VENV = venv;
		process.env.PI_OFFLINE = "1";
		const pythonSkills = prepare(venv);
		const hadVenv = existsSync(venv);
		const provisioner = new IpythonKernelProvisioner(tempDir, { pythonSkills });
		try {
			provisioner.prewarm();
			await prewarmSettled(provisioner);
			expect(existsSync(logPath)).toBe(false);
			expect(existsSync(venv)).toBe(hadVenv);
			// An explicit call afterwards sets up as usual.
			await provisioner.ensure().catch(() => {});
			expect(readFileSync(logPath, "utf8")).toContain("pip install");
		} finally {
			await provisioner.dispose();
		}
	});

	it.each([
		{ name: "a tool call arrives during the offline check", offline: "1", toolCall: true },
		{ name: "the session is online", offline: "0", toolCall: false },
	])("sets Python up when $name (peterkc/prime-agent#338)", async ({ offline, toolCall }) => {
		const logPath = installFakeUv();
		process.env.PRIME_AGENT_KERNEL_VENV = join(tempDir, "kernel-venv");
		process.env.PI_OFFLINE = offline;
		const provisioner = new IpythonKernelProvisioner(tempDir);
		try {
			provisioner.prewarm();
			// The fake kernel exits at once, so the startup itself fails after the setup.
			await (toolCall ? provisioner.ensure().catch(() => {}) : prewarmSettled(provisioner));
			expect(readFileSync(logPath, "utf8")).toContain("pip install");
		} finally {
			await provisioner.dispose();
		}
	});

	it("sets Python up for a caller that shares work which refused the setup (peterkc/prime-agent#338)", async () => {
		installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		process.env.PRIME_AGENT_KERNEL_VENV = venv;

		const refused = ensureKernelPython({ noSetup: () => true });
		const explicit = ensureKernelPython();

		await expect(refused).rejects.toThrow("setup skipped");
		await expect(explicit).resolves.toBe(kernelVenvPython(venv));
	});

	it("keeps the listeners of a startup that replaced a failing one (peterkc/prime-agent#338)", async () => {
		let release = () => {};
		const readyGate = new Promise<void>((resolveGate) => {
			release = resolveGate;
		});
		const provisioner = new IpythonKernelProvisioner(tempDir, { python: join(tempDir, "no-python"), readyGate });
		const controller = new AbortController();
		const replaced = provisioner.ensure(undefined, controller.signal).catch(() => {});
		const replacedStartup = Reflect.get(provisioner, "managerPromise") as Promise<unknown>;
		void provisioner.kill();
		const messages: string[] = [];
		const current = provisioner.ensure((message) => messages.push(message));

		controller.abort();
		await Promise.all([replaced, replacedStartup.catch(() => {})]);
		release();
		await current.catch(() => {});

		expect(messages).toContain("Starting Python kernel...");
	});

	it("keeps a newer startup when a replaced offline prewarm skips the setup (peterkc/prime-agent#338)", async () => {
		installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		process.env.PRIME_AGENT_KERNEL_VENV = venv;
		process.env.PI_OFFLINE = "1";
		writeReadyVenv(venv);
		// Each readiness probe reports unready once the test lets it answer. It also ends when the venv is removed.
		writeExecutable(
			kernelVenvPython(venv),
			'#!/bin/sh\nwhile [ -e "$0" ] && ! rm "$0.answer" 2>/dev/null; do sleep 0.02; done\nexit 1\n',
		);
		const answerProbe = () => writeFileSync(`${kernelVenvPython(venv)}.answer`, "");
		const provisioner = new IpythonKernelProvisioner(tempDir);
		try {
			provisioner.prewarm();
			const replaced = Reflect.get(provisioner, "managerPromise") as Promise<unknown>;
			void provisioner.kill();
			provisioner.prewarm();
			const current = Reflect.get(provisioner, "managerPromise") as Promise<unknown>;

			answerProbe();
			await replaced.catch(() => {});
			// The newer startup still waits for its own probe, so dispose() and later calls must find it.
			expect(Reflect.get(provisioner, "managerPromise")).toBe(current);

			answerProbe();
			await current.catch(() => {});
		} finally {
			await provisioner.dispose();
		}
	});

	it("restores a snapshot in an offline prewarm when the venv is ready (peterkc/prime-agent#338)", async () => {
		const venv = join(tempDir, "kernel-venv");
		process.env.PRIME_AGENT_KERNEL_VENV = venv;
		process.env.PI_OFFLINE = "1";
		writeReadyVenv(venv);
		// A kernel that answers the readiness probe, then the restore and bootstrap requests.
		writeExecutable(
			kernelVenvPython(venv),
			`#!/usr/bin/env node
if (process.argv[2] === "-c") process.exit(0);
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "ready", protocol: 3 });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, type } = JSON.parse(line);
	emit({ event: "done", id, status: "ok", restored: type === "restore" ? ["rows"] : [], failed: [], saved: [], skipped: [] });
	if (type === "shutdown") process.exit(0);
});
`,
		);
		const snapshotDir = join(tempDir, "snapshot");
		mkdirSync(snapshotDir);
		writeFileSync(snapshotPathIn(snapshotDir), "");
		const onRestore = vi.fn();
		const provisioner = new IpythonKernelProvisioner(tempDir, { snapshotDir, onRestore });
		try {
			provisioner.prewarm();
			await prewarmSettled(provisioner);
			expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({ restored: ["rows"] }));
		} finally {
			await provisioner.dispose({ snapshot: false });
		}
	});

	it.each([
		{
			name: "reuses a current warm venv without invoking uv",
			rebuilds: false,
			prepare: (venv: string, python: string) => {
				writeFakePython(python, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]);
				writeBootstrapVersion(venv);
			},
		},
		{
			name: "rebuilds when the recorded runtime hash no longer matches local source",
			rebuilds: true,
			prepare: (venv: string, python: string) => {
				writeFakePython(python, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]);
				writeFileSync(
					join(venv, ".bootstrap-version"),
					`${JSON.stringify({
						schema: 10,
						runtime: "sha256:stale",
						snapshot: "dill",
						extraUvArgs: DEFAULT_RLM_EXTRA_UV_ARGS,
						pythonSkills: [],
					})}\n`,
				);
			},
		},
		{
			name: "rebuilds a current venv recorded by the Python 3.11 bootstrap (schema 9)",
			rebuilds: true,
			prepare: (venv: string, python: string) => {
				writeFakePython(python, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]);
				writeBootstrapVersion(venv, [], 9);
			},
		},
		{
			name: "rebuilds a legacy unhashed Python skill manifest",
			rebuilds: true,
			prepare: (venv: string, python: string) => {
				const pythonSkill = createPythonSkill();
				writeFakePython(python, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]);
				writeFileSync(
					join(venv, ".bootstrap-version"),
					`${JSON.stringify({
						schema: 4,
						runtime: "prime-agent-runtime",
						extraUvArgs: DEFAULT_RLM_EXTRA_UV_ARGS,
						pythonSkills: [
							{
								importName: pythonSkill.importName,
								packagePath: pythonSkill.packagePath,
								pyprojectPath: pythonSkill.pyprojectPath,
							},
						],
					})}\n`,
				);
			},
		},
		{
			name: "rebuilds a venv whose rlm runtime is stale",
			rebuilds: true,
			prepare: (venv: string, python: string) => {
				// Imports rlm but fails the runtime-capability probe.
				writeFakePython(python, ["rlm"], ["_harness_methods"]);
				writeBootstrapVersion(venv);
			},
		},
		{
			name: "rebuilds a venv whose interpreter is missing entirely",
			rebuilds: true,
			prepare: (venv: string) => {
				writeBootstrapVersion(venv);
			},
		},
	])("$name", async ({ rebuilds, prepare }) => {
		const logPath = installFakeUv();
		const venv = join(tempDir, "kernel-venv");
		const python = join(venv, "bin", "python");
		mkdirSync(join(venv, "bin"), { recursive: true });
		prepare(venv, python);
		process.env.PRIME_AGENT_KERNEL_VENV = venv;

		await expect(ensureKernelPython()).resolves.toBe(python);

		// A warm venv that needs no work never runs uv, so the log may not exist at all.
		const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
		expect(log.includes(`venv ${venv} --python 3.14`)).toBe(rebuilds);
		if (rebuilds) {
			expect(JSON.parse(readFileSync(join(venv, ".bootstrap-version"), "utf8")).runtime).toBe(runtimeIdentity);
		}
	});

	it.each([
		{
			name: "accepts an interpreter carrying the runtime and every default extra",
			write: (path: string) => writeFakePython(path, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]),
			withSkill: false,
			error: undefined,
		},
		{
			name: "accepts an interpreter that cannot import the Python skills",
			write: (path: string) => writeFakePython(path, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES]),
			withSkill: true,
			error: undefined,
		},
		{
			name: "rejects an interpreter missing a default extra package",
			write: (path: string) =>
				writeFakePython(path, ["rlm", ...DEFAULT_RLM_EXTRA_IMPORT_NAMES.filter((module) => module !== "yaml")]),
			withSkill: false,
			error: /default Python packages \(yaml \(PyYAML\)\)/,
		},
		{
			name: "rejects an interpreter with a stale rlm runtime",
			write: (path: string) => writeFakePython(path, ["dill"]),
			withSkill: false,
			error: /current prime-agent-runtime with callable rlm\.spawn/,
		},
		{
			name: "rejects an interpreter exposing only the legacy harness API",
			write: (path: string) => writeFakePython(path, ["rlm"], ["_harness_methods"]),
			withSkill: false,
			error: /current prime-agent-runtime with callable rlm\.spawn/,
		},
		{
			name: "rejects an interpreter with a pre-progress-note rlm runtime",
			write: (path: string) => writeFakePython(path, ["rlm"], ["progress_note"]),
			withSkill: false,
			error: /current prime-agent-runtime with callable rlm\.spawn, rlm\.create_session, rlm\.host_request, rlm\.progress_note/,
		},
		{
			name: "rejects an interpreter missing the runtime, without bootstrapping a venv",
			write: (path: string) => writeFakePython(path, []),
			withSkill: false,
			error: /PRIME_AGENT_KERNEL_PYTHON points to a Python missing/,
		},
	])("PRIME_AGENT_KERNEL_PYTHON $name", async ({ write, withSkill, error }) => {
		const overridePython = join(tempDir, "override-python");
		write(overridePython);
		process.env.PRIME_AGENT_KERNEL_PYTHON = overridePython;
		const options = withSkill ? { pythonSkills: [createPythonSkill()] } : {};

		if (error) {
			await expect(ensureKernelPython(options)).rejects.toThrow(error);
		} else {
			await expect(ensureKernelPython(options)).resolves.toBe(overridePython);
		}
	});

	it.each([
		{
			name: "appends stderr without colors",
			uv: "printf '\\033[31merror: boom\\033[0m\\r\\n' >&2; exit 2",
			end: "exit code 2:\nerror: boom",
		},
		{ name: "keeps the old text for empty stderr", uv: "echo ignored; exit 2", end: "exit code 2" },
		{
			name: "masks the credentials of an index URL",
			uv: `cat >&2 <<'END'
error: invalid value 'http://user:FAKE/p@w#1 '"\`x@127.0.0.1:1/simple': invalid port number
END
exit 2`,
			end: "exit code 2:\nerror: invalid value 'http://***@127.0.0.1:1/simple': invalid port number",
		},
		{ name: "names the signal", uv: "echo dying >&2; kill -TERM $$", end: "signal SIGTERM:\ndying" },
		{
			name: "does not wait for a grandchild holding stderr",
			uv: 'sleep 30 & echo $! > "$HOME/grandchild"; echo held >&2; exit 2',
			end: "exit code 2:\nheld",
		},
	])("setup failure $name (peterkc/prime-agent#400)", async ({ uv, end }) => {
		try {
			await expect(failSetup(uv)).resolves.toContain(`python install 3.14 failed with ${end}\nFirst-time setup`);
		} finally {
			const pidFile = join(tempDir, "grandchild");
			const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
			if (canSignalPid(pid)) process.kill(pid);
		}
	});

	it("keeps only the last lines of a long setup stderr (peterkc/prime-agent#400)", async () => {
		const message = await failSetup("seq -f 'line %g' 20000 >&2; exit 2");

		expect(message).toContain("line 20000\nFirst-time setup");
		expect(message).not.toContain("line 1\n");
		expect(message.length).toBeLessThan(5000);
	});

	it("drops a URL that the stderr limit cuts before its password (peterkc/prime-agent#400)", async () => {
		// 4,096 characters are kept: the padding puts the cut between "://" and the password.
		const url = "http://user:FAKEPASS@127.0.0.1/simple";
		const afterCut = "FAKEPASS@127.0.0.1/simple\n".length;
		const message = await failSetup(
			`echo '${url}' >&2; printf '%${4096 - afterCut - 5}s' x | tr ' ' x >&2; printf '\\nend\\n' >&2; exit 2`,
		);

		expect(message).toContain("x\nend\nFirst-time setup");
		expect(message).not.toContain("FAKEPASS");
	});

	it("resolves the venv python under Scripts\\python.exe on win32 (uv layout)", () => {
		const venv = join(tempDir, "kernel-venv");
		expect(kernelVenvPython(venv, "win32")).toBe(join(venv, "Scripts", "python.exe"));
		expect(kernelVenvPython(venv, "linux")).toBe(join(venv, "bin", "python"));
	});
});
