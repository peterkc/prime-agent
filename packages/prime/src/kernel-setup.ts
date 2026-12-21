import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	APP_NAME,
	ENV_PREFIX,
	getKernelVenv,
	loadSkills,
	ProjectTrustStore,
	resolveLocations,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { spawnSyncHidden } from "./utils/child-process.ts";

const uvInstall = "uv is missing from PATH. Install uv: https://docs.astral.sh/uv/getting-started/installation/";
const usage = `Usage: ${APP_NAME} [--agent-dir <dir>] kernel setup`;
const PYTHON_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface PythonSkillSpec {
	readonly name: string;
	readonly importName: string;
	readonly baseDir: string;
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
	skills: readonly { readonly name: string; readonly baseDir: string }[],
): PythonSkillSpec[] {
	const seen = new Set<string>();
	const detected: PythonSkillSpec[] = [];
	for (const skill of skills) {
		const importName = skill.name.replaceAll("-", "_");
		if (!PYTHON_IDENTIFIER.test(importName) || seen.has(importName)) continue;
		if (!isFile(join(skill.baseDir, "pyproject.toml"))) continue;
		const hasPackage =
			isFile(join(skill.baseDir, "src", importName, "__init__.py")) ||
			isFile(join(skill.baseDir, importName, "__init__.py"));
		if (!hasPackage) continue;
		seen.add(importName);
		detected.push({ name: skill.name, importName, baseDir: skill.baseDir });
	}
	return detected;
}

function discoverSetupPythonSkills(cwd: string): PythonSkillSpec[] {
	const locations = resolveLocations();
	const agentDir = locations.agent.path;
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const savedTrust = new ProjectTrustStore(agentDir).get(cwd);
	const projectTrusted = savedTrust !== null ? savedTrust : settingsManager.getDefaultProjectTrust() === "always";
	if (projectTrusted) {
		settingsManager.setProjectTrusted(true);
		settingsManager.reload();
	}
	const skillPaths: string[] = [];
	if (projectTrusted) {
		const projectSkillsDir = join(locations.project.path, "skills");
		if (existsSync(projectSkillsDir)) skillPaths.push(projectSkillsDir);
	}
	if (existsSync(locations.files.skills.path)) skillPaths.push(locations.files.skills.path);
	skillPaths.push(...settingsManager.getSkillPaths());
	if (skillPaths.length === 0) return [];
	const loaded = loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false });
	return detectPythonSkills(loaded.skills);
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

/** Recognize only the Prime subcommand; pi handles all other CLI arguments. */
export function runKernelSetup(argv: string[]): number | undefined {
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
	const result = spawnSyncHidden(uv, ["sync", "--locked", "--python", "3.14"], {
		cwd: fileURLToPath(new URL("../runtime/", import.meta.url)),
		env,
		stdio: "inherit",
	});
	if (result.error) console.error(`Kernel setup failed: ${result.error.message}`);
	else if (result.signal) console.error(`Kernel setup failed: uv was terminated by ${result.signal}`);
	if ((result.status ?? 1) !== 0) return result.status ?? 1;

	const pythonSkills = discoverSetupPythonSkills(process.cwd());
	if (pythonSkills.length === 0) return 0;

	const venvPython = join(
		venvDir,
		process.platform === "win32" ? "Scripts" : "bin",
		process.platform === "win32" ? "python.exe" : "python",
	);
	const failures: Array<{ readonly skill: PythonSkillSpec; readonly detail: string }> = [];
	for (const skill of pythonSkills) {
		const install = spawnSyncHidden(uv, ["pip", "install", "--python", venvPython, "--editable", skill.baseDir], {
			cwd: skill.baseDir,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (install.stdout) process.stdout.write(install.stdout);
		if (install.stderr) process.stderr.write(install.stderr);
		if (install.error) {
			failures.push({ skill, detail: install.error.message });
		} else if (install.signal) {
			failures.push({ skill, detail: `uv was terminated by ${install.signal}` });
		} else if ((install.status ?? 1) !== 0) {
			const detail = install.stderr?.trim() || `uv exited with code ${install.status ?? 1}`;
			failures.push({ skill, detail });
		}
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
