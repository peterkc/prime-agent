import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	APP_NAME,
	DefaultResourceLoader,
	ENV_PREFIX,
	getKernelVenv,
	type ResolvedLocations,
	resolveLocations,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { spawnSyncHidden } from "./utils/child-process.ts";

const uvInstall = "uv is missing from PATH. Install uv: https://docs.astral.sh/uv/getting-started/installation/";
const usage = `Usage: ${APP_NAME} [--agent-dir <dir>] kernel setup`;
const PYTHON_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PINNED_REQUIREMENT = /^[A-Za-z0-9._-]+==/;
export const KERNEL_PYTHON_MINOR = "3.14";

// Defined only by the standalone build; ordinary Node and Bun source runs keep the module-relative path.
declare const PRIME_BUN_BINARY: boolean;

export interface PythonSkillSpec {
	readonly name: string;
	readonly importName: string;
	readonly baseDir: string;
	readonly packageRoot: string;
	readonly scope?: "user" | "project" | "temporary";
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Detect local Python-backed skills in caller precedence order (first wins per import name). */
export function detectPythonSkills(
	skills: readonly {
		readonly name: string;
		readonly baseDir: string;
		readonly scope?: "user" | "project" | "temporary";
	}[],
): PythonSkillSpec[] {
	const seen = new Set<string>();
	const detected: PythonSkillSpec[] = [];
	for (const skill of skills) {
		const importName = skill.name.replaceAll("-", "_");
		if (!PYTHON_IDENTIFIER.test(importName) || seen.has(importName)) continue;
		if (!isFile(join(skill.baseDir, "pyproject.toml"))) continue;
		const srcRoot = join(skill.baseDir, "src");
		const packageRoot = isFile(join(srcRoot, importName, "__init__.py"))
			? srcRoot
			: isFile(join(skill.baseDir, importName, "__init__.py"))
				? skill.baseDir
				: undefined;
		if (!packageRoot) continue;
		seen.add(importName);
		detected.push({ name: skill.name, importName, baseDir: skill.baseDir, packageRoot, scope: skill.scope });
	}
	return detected;
}

async function discoverUserPythonSkills(cwd: string): Promise<PythonSkillSpec[]> {
	const agentDir = resolveLocations().agent.path;
	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	try {
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		return detectPythonSkills(
			resourceLoader
				.getSkills()
				.skills.filter((skill) => skill.sourceInfo.scope !== "project")
				.map((skill) => ({
					name: skill.name,
					baseDir: skill.baseDir,
					scope: skill.sourceInfo.scope,
				})),
		);
	} finally {
		if (previousOffline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = previousOffline;
	}
}

function findUv(): string | undefined {
	const executable = process.platform === "win32" ? "uv.exe" : "uv";
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const path = resolve(dir, executable);
		try {
			if (!statSync(path).isFile()) continue;
			accessSync(path, constants.X_OK);
			return path;
		} catch {
			// Not an executable on this PATH entry.
		}
	}
	return undefined;
}

export function kernelSetupHint(): string {
	const setup = `Run ${APP_NAME} kernel setup with ${ENV_PREFIX}_KERNEL_VENV set to "${getKernelVenv()}".`;
	return findUv() ? setup : `${setup} ${uvInstall}`;
}

export function pythonSkillSetupHint(locations: ResolvedLocations): string {
	if (locations.kernelPython.source === "environment") {
		return `Install the Python skill into ${locations.kernelPython.path}, or unset ${ENV_PREFIX}_KERNEL_PYTHON and run ${APP_NAME} kernel setup.`;
	}
	return kernelSetupHint();
}

/** Recognize only the Prime subcommand; pi handles all other CLI arguments. */
export async function runKernelSetup(argv: string[]): Promise<number | undefined> {
	if (argv[0] !== "kernel" || argv[1] !== "setup") return undefined;
	if (argv.length !== 2) {
		console.error(usage);
		return 1;
	}
	const uv = findUv();
	if (!uv) {
		console.error(uvInstall);
		return 1;
	}
	const venvDir = getKernelVenv();
	const env: NodeJS.ProcessEnv = { ...process.env, UV_PROJECT_ENVIRONMENT: venvDir };
	delete env.OSC7577_TOKEN;
	const runtimeDir =
		typeof PRIME_BUN_BINARY !== "undefined" && PRIME_BUN_BINARY
			? join(dirname(realpathSync(process.execPath)), "runtime")
			: fileURLToPath(new URL("../runtime/", import.meta.url));
	const result = spawnSyncHidden(uv, ["sync", "--locked", "--python", KERNEL_PYTHON_MINOR], {
		cwd: runtimeDir,
		env,
		stdio: "inherit",
	});
	if (result.error) console.error(`Kernel setup failed: ${result.error.message}`);
	else if (result.signal) console.error(`Kernel setup failed: uv was terminated by ${result.signal}`);
	if ((result.status ?? 1) !== 0) return result.status ?? 1;

	const userSkills = await discoverUserPythonSkills(process.cwd());
	if (userSkills.length === 0) return 0;

	const venvPython = join(
		venvDir,
		process.platform === "win32" ? "Scripts" : "bin",
		process.platform === "win32" ? "python.exe" : "python",
	);
	const freeze = spawnSyncHidden(uv, ["pip", "freeze", "--exclude-editable", "--python", venvPython], {
		cwd: runtimeDir,
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (freeze.error || freeze.signal || (freeze.status ?? 1) !== 0) {
		const detail =
			freeze.error?.message ||
			(freeze.signal ? `uv was terminated by ${freeze.signal}` : freeze.stderr?.trim()) ||
			`uv exited with code ${freeze.status ?? 1}`;
		console.error(`Kernel setup failed to read locked runtime constraints: ${detail}`);
		return 1;
	}
	const constraints = (freeze.stdout ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => PINNED_REQUIREMENT.test(line));
	const tempDir = mkdtempSync(join(tmpdir(), "prime-kernel-constraints-"));
	const constraintsFile = join(tempDir, "runtime-constraints.txt");

	const failures: Array<{ readonly skill: PythonSkillSpec; readonly detail: string }> = [];
	try {
		writeFileSync(constraintsFile, `${constraints.join("\n")}\n`);
		for (const skill of userSkills) {
			const install = spawnSyncHidden(
				uv,
				["pip", "install", "--python", venvPython, "--constraints", constraintsFile, "--editable", skill.baseDir],
				{
					cwd: skill.baseDir,
					env,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			if (install.stdout) process.stdout.write(install.stdout);
			if (install.stderr) process.stderr.write(install.stderr);
			const detail = install.error
				? install.error.message
				: install.signal
					? `uv was terminated by ${install.signal}`
					: (install.status ?? 1) !== 0
						? install.stderr?.trim() || `uv exited with code ${install.status ?? 1}`
						: undefined;
			if (detail) failures.push({ skill, detail });
		}
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}

	if (failures.length > 0) {
		for (const failure of failures) {
			console.error(
				`Failed to install Python skill "${failure.skill.name}" (${failure.skill.importName}): ${failure.detail}`,
			);
		}
		return 1;
	}
	return 0;
}
