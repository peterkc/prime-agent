import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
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
const RUNTIME_PACKAGE_NAME = "prime-agent-runtime";
export const KERNEL_PYTHON_MINOR = "3.14";

export interface PythonSkillSpec {
	readonly name: string;
	readonly importName: string;
	readonly baseDir: string;
	readonly scope?: "user" | "project" | "temporary";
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

function projectSkillsRoot(productHome: string, pythonMinor = KERNEL_PYTHON_MINOR): string {
	return join(productHome, "project-skills", `py${pythonMinor}`);
}

/** Per-skill site directory keyed by canonical skill baseDir and Python minor ABI. */
export function projectSkillSiteDir(
	skillBaseDir: string,
	productHome = resolveLocations().product.path,
	pythonMinor = KERNEL_PYTHON_MINOR,
): string {
	const hash = createHash("sha256").update(canonicalDir(skillBaseDir)).digest("hex").slice(0, 16);
	return join(projectSkillsRoot(productHome, pythonMinor), hash);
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
		const hasPackage =
			isFile(join(skill.baseDir, "src", importName, "__init__.py")) ||
			isFile(join(skill.baseDir, importName, "__init__.py"));
		if (!hasPackage) continue;
		seen.add(importName);
		detected.push({ name: skill.name, importName, baseDir: skill.baseDir, scope: skill.scope });
	}
	return detected;
}

function pruneMissingProjectSkillSites(productHome: string): void {
	const root = projectSkillsRoot(productHome);
	if (!existsSync(root)) return;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name.startsWith(".tmp-")) continue;
		const sitePath = join(root, entry.name);
		const sourceFile = join(sitePath, "source.json");
		if (!isFile(sourceFile)) continue;
		try {
			const parsed = JSON.parse(readFileSync(sourceFile, "utf8")) as { baseDir?: unknown };
			if (typeof parsed.baseDir === "string" && parsed.baseDir && !existsSync(parsed.baseDir)) {
				rmSync(sitePath, { recursive: true, force: true });
			}
		} catch {
			// Leave unreadable site metadata untouched rather than guessing.
		}
	}
}

async function discoverSetupPythonSkills(
	cwd: string,
): Promise<{ readonly globalSkills: PythonSkillSpec[]; readonly projectSkills: PythonSkillSpec[] }> {
	const locations = resolveLocations();
	const agentDir = locations.agent.path;
	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	const reportedExtensionErrors = new Set<string>();
	const reportExtensionErrors = (errors: readonly { readonly path: string; readonly error: string }[]) => {
		for (const { path, error } of errors) {
			const message = `Failed to load extension "${path}": ${error}`;
			if (reportedExtensionErrors.has(message)) continue;
			reportedExtensionErrors.add(message);
			console.error(message);
		}
	};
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
		const preTrustExtensions = resourceLoader.getExtensions();
		reportExtensionErrors(preTrustExtensions.errors);
		const globalSkills = detectPythonSkills(
			resourceLoader.getSkills().skills.map((skill) => ({
				name: skill.name,
				baseDir: skill.baseDir,
				scope: skill.sourceInfo.scope,
			})),
		);
		const trustStore = new ProjectTrustStore(agentDir);
		const defaultProjectTrust = settingsManager.getDefaultProjectTrust();
		const hasProjectResources = hasTrustRequiringProjectResources(cwd);
		const projectTrusted = hasProjectResources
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
			if (hasProjectResources) {
				console.error(`Project "${cwd}" is not persistently trusted; skipping project Python skills.`);
			}
			return { globalSkills, projectSkills: [] };
		}
		settingsManager.setProjectTrusted(true);
		await resourceLoader.reload({ preTrustExtensions });
		reportExtensionErrors(resourceLoader.getExtensions().errors);
		const projectSkills = detectPythonSkills(
			resourceLoader
				.getSkills()
				.skills.filter((skill) => skill.sourceInfo.scope === "project")
				.map((skill) => ({
					name: skill.name,
					baseDir: skill.baseDir,
					scope: skill.sourceInfo.scope,
				})),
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

export function pythonSkillSetupHint(
	locations: ResolvedLocations,
	options?: { readonly cwd?: string; readonly hasProjectSkills?: boolean },
): string {
	if (locations.kernelPython.source === "environment") {
		return `Install the Python skill into ${locations.kernelPython.path}, or unset ${ENV_PREFIX}_KERNEL_PYTHON and run ${APP_NAME} kernel setup.`;
	}
	if (options?.hasProjectSkills && options.cwd) {
		const setup = `Run ${APP_NAME} kernel setup from "${options.cwd}" after trusting this project (persistent trust or project_trust hook) with ${ENV_PREFIX}_KERNEL_VENV set to "${getKernelVenv()}".`;
		return findUv() ? setup : `${setup} ${uvInstall}`;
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
	const productHome = resolveLocations().product.path;
	const env: NodeJS.ProcessEnv = { ...process.env, UV_PROJECT_ENVIRONMENT: venvDir };
	delete env.OSC7577_TOKEN;
	const result = spawnSyncHidden(uv, ["sync", "--locked", "--python", KERNEL_PYTHON_MINOR], {
		cwd: fileURLToPath(new URL("../runtime/", import.meta.url)),
		env,
		stdio: "inherit",
	});
	if (result.error) console.error(`Kernel setup failed: ${result.error.message}`);
	else if (result.signal) console.error(`Kernel setup failed: uv was terminated by ${result.signal}`);
	if ((result.status ?? 1) !== 0) return result.status ?? 1;

	pruneMissingProjectSkillSites(productHome);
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
	const runtimeExcludes = [RUNTIME_PACKAGE_NAME, ...constraints.map((line) => line.split("==")[0]!)];
	const tempDir = mkdtempSync(join(tmpdir(), "prime-kernel-constraints-"));
	const constraintsFile = join(tempDir, "runtime-constraints.txt");
	const excludesFile = join(tempDir, "runtime-excludes.txt");
	writeFileSync(constraintsFile, `${constraints.join("\n")}\n`);
	writeFileSync(excludesFile, `${runtimeExcludes.join("\n")}\n`);

	const failures: Array<{ readonly skill: PythonSkillSpec; readonly detail: string }> = [];
	try {
		const runUvInstall = (skill: PythonSkillSpec, args: string[]): string | undefined => {
			const install = spawnSyncHidden(uv, args, {
				cwd: skill.baseDir,
				env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
			if (install.stdout) process.stdout.write(install.stdout);
			if (install.stderr) process.stderr.write(install.stderr);
			if (install.error) return install.error.message;
			if (install.signal) return `uv was terminated by ${install.signal}`;
			if ((install.status ?? 1) !== 0) {
				return install.stderr?.trim() || `uv exited with code ${install.status ?? 1}`;
			}
			return undefined;
		};

		for (const skill of globalSkills) {
			const error = runUvInstall(skill, [
				"pip",
				"install",
				"--python",
				venvPython,
				"--constraints",
				constraintsFile,
				"--editable",
				skill.baseDir,
			]);
			if (error) failures.push({ skill, detail: error });
		}

		for (const skill of projectSkills) {
			const siteDir = projectSkillSiteDir(skill.baseDir, productHome);
			const sitesParent = dirname(siteDir);
			mkdirSync(sitesParent, { recursive: true });
			const stagingDir = mkdtempSync(join(sitesParent, ".tmp-"));
			let swapped = false;
			try {
				const pkgDir = join(stagingDir, "pkg");
				const depsDir = join(stagingDir, "deps");
				const pkgError = runUvInstall(skill, [
					"pip",
					"install",
					"--python",
					venvPython,
					"--no-deps",
					"--target",
					pkgDir,
					skill.baseDir,
				]);
				if (pkgError) {
					failures.push({ skill, detail: pkgError });
					continue;
				}
				const depsError = runUvInstall(skill, [
					"pip",
					"install",
					"--python",
					venvPython,
					"--constraints",
					constraintsFile,
					"--excludes",
					excludesFile,
					"--target",
					depsDir,
					skill.baseDir,
				]);
				if (depsError) {
					failures.push({ skill, detail: depsError });
					continue;
				}
				writeFileSync(join(stagingDir, "source.json"), JSON.stringify({ baseDir: canonicalDir(skill.baseDir) }));
				if (existsSync(siteDir)) rmSync(siteDir, { recursive: true, force: true });
				renameSync(stagingDir, siteDir);
				swapped = true;
			} finally {
				if (!swapped && existsSync(stagingDir)) {
					rmSync(stagingDir, { recursive: true, force: true });
				}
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
