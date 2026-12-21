import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	APP_NAME,
	DefaultResourceLoader,
	ENV_PREFIX,
	getKernelVenv,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	type ResolvedLocations,
	resolveLocations,
	resolveProjectTrusted,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { spawnSyncHidden } from "./utils/child-process.ts";

const uvInstall = "uv is missing from PATH. Install uv: https://docs.astral.sh/uv/getting-started/installation/";
const usage = `Usage: ${APP_NAME} [--agent-dir <dir>] kernel setup`;
const PYTHON_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PINNED_REQUIREMENT = /^[A-Za-z0-9._-]+==/;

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

function canonicalDir(dir: string): string {
	const resolved = resolve(dir);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

/** Per-project site directory under private product state so trusted project skills stay isolated across cwds. */
export function projectSkillSiteDir(cwd: string, productHome = resolveLocations().product.path): string {
	const hash = createHash("sha256").update(canonicalDir(cwd)).digest("hex").slice(0, 16);
	return join(productHome, "project-skills", hash);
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

async function discoverSetupPythonSkills(
	cwd: string,
): Promise<{ readonly globalSkills: PythonSkillSpec[]; readonly projectSkills: PythonSkillSpec[] }> {
	const locations = resolveLocations();
	const agentDir = locations.agent.path;
	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	try {
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noPromptTemplates: true,
			noThemes: true,
		});
		await resourceLoader.reload();
		const globalSkills = detectPythonSkills(resourceLoader.getSkills().skills);
		const preTrustExtensions = resourceLoader.getExtensions();
		const trustStore = new ProjectTrustStore(agentDir);
		const defaultProjectTrust = settingsManager.getDefaultProjectTrust();
		const projectTrusted = hasTrustRequiringProjectResources(cwd)
			? await resolveProjectTrusted({
					cwd,
					trustStore,
					defaultProjectTrust,
					extensionsResult: preTrustExtensions,
					projectTrustContext: {
						cwd,
						mode: "rpc",
						hasUI: false,
						ui: {
							select: async () => undefined,
							confirm: async () => false,
							input: async () => undefined,
							notify: () => undefined,
						},
					},
					onExtensionError: console.error,
				})
			: (trustStore.get(cwd) ?? defaultProjectTrust === "always");
		if (!projectTrusted) {
			return { globalSkills, projectSkills: [] };
		}
		settingsManager.setProjectTrusted(true);
		await resourceLoader.reload({ preTrustExtensions });
		const projectSkills = detectPythonSkills(
			resourceLoader.getSkills().skills.filter((skill) => skill.sourceInfo.scope === "project"),
		);
		return { globalSkills, projectSkills };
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
	const result = spawnSyncHidden(uv, ["sync", "--locked", "--python", "3.14"], {
		cwd: fileURLToPath(new URL("../runtime/", import.meta.url)),
		env,
		stdio: "inherit",
	});
	if (result.error) console.error(`Kernel setup failed: ${result.error.message}`);
	else if (result.signal) console.error(`Kernel setup failed: uv was terminated by ${result.signal}`);
	if ((result.status ?? 1) !== 0) return result.status ?? 1;

	const { globalSkills, projectSkills } = await discoverSetupPythonSkills(process.cwd());
	if (globalSkills.length === 0 && projectSkills.length === 0) return 0;

	const venvPython = join(
		venvDir,
		process.platform === "win32" ? "Scripts" : "bin",
		process.platform === "win32" ? "python.exe" : "python",
	);
	const freeze = spawnSyncHidden(uv, ["pip", "freeze", "--exclude-editable", "--python", venvPython], {
		cwd: fileURLToPath(new URL("../runtime/", import.meta.url)),
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (freeze.error || freeze.signal || (freeze.status ?? 1) !== 0) {
		const detail =
			freeze.error?.message ??
			(freeze.signal ? `uv was terminated by ${freeze.signal}` : freeze.stderr?.trim()) ??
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
	writeFileSync(constraintsFile, `${constraints.join("\n")}\n`);

	const failures: Array<{ readonly skill: PythonSkillSpec; readonly detail: string }> = [];
	try {
		const runSkillInstall = (skill: PythonSkillSpec, args: string[]) => {
			const install = spawnSyncHidden(uv, args, {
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
		};

		for (const skill of globalSkills) {
			runSkillInstall(skill, [
				"pip",
				"install",
				"--python",
				venvPython,
				"--constraints",
				constraintsFile,
				"--editable",
				skill.baseDir,
			]);
		}

		if (projectSkills.length > 0) {
			const targetDir = projectSkillSiteDir(process.cwd());
			if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
			mkdirSync(targetDir, { recursive: true });
			for (const skill of projectSkills) {
				runSkillInstall(skill, [
					"pip",
					"install",
					"--python",
					venvPython,
					"--constraints",
					constraintsFile,
					"--target",
					targetDir,
					skill.baseDir,
				]);
			}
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
