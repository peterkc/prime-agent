import { AsyncLocalStorage } from "node:async_hooks";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "fs";
import { createRequire } from "module";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from "path";
import { fileURLToPath } from "url";
import { spawnProcessSync } from "./utils/child-process.ts";
import { normalizePath, pathsEqual } from "./utils/paths.ts";
import { stripBom } from "./utils/text.ts";

// =============================================================================
// Package Detection
// =============================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Detect if we're running as a Bun compiled binary.
 * Bun binaries have import.meta.url containing "$bunfs", "~BUN", or "%7EBUN" (Bun's virtual filesystem path)
 */
export const isBunBinary =
	import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN") || import.meta.url.includes("%7EBUN");

/** Detect if Bun is the runtime (compiled binary or bun run) */
export const isBunRuntime = !!process.versions.bun;

/** Detect the esbuild-bundled Node.js distribution. */
declare const PI_BUNDLED_NODE: boolean;
export const isBundledNode = typeof PI_BUNDLED_NODE !== "undefined" && PI_BUNDLED_NODE;

// =============================================================================
// Install Method Detection
// =============================================================================

export type InstallMethod = "bun-binary" | "npm" | "pnpm" | "yarn" | "bun" | "unknown";

interface SelfUpdateCommandStep {
	command: string;
	args: string[];
	display: string;
}

export interface SelfUpdateCommand extends SelfUpdateCommandStep {
	steps?: SelfUpdateCommandStep[];
}

export type SelfUpdatePackageTarget = string | { packageName: string; installSpec?: string };

function normalizeSelfUpdatePackageTarget(target: SelfUpdatePackageTarget): {
	packageName: string;
	installSpec: string;
} {
	if (typeof target === "string") {
		return { packageName: target, installSpec: target };
	}
	return { packageName: target.packageName, installSpec: target.installSpec ?? target.packageName };
}

function makeSelfUpdateCommand(
	installStep: SelfUpdateCommandStep,
	uninstallStep?: SelfUpdateCommandStep,
): SelfUpdateCommand {
	if (!uninstallStep) return installStep;
	return {
		...installStep,
		display: `${uninstallStep.display} && ${installStep.display}`,
		steps: [uninstallStep, installStep],
	};
}

function makeSelfUpdateCommandStep(command: string, args: string[]): SelfUpdateCommandStep {
	return {
		command,
		args,
		display: [command, ...args].map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" "),
	};
}

export function detectInstallMethod(): InstallMethod {
	if (isBunBinary) {
		return "bun-binary";
	}

	const resolvedPath = `${__dirname}\0${process.execPath || ""}`.toLowerCase().replace(/\\/g, "/");

	if (resolvedPath.includes("/pnpm/") || resolvedPath.includes("/.pnpm/")) {
		return "pnpm";
	}
	if (resolvedPath.includes("/yarn/") || resolvedPath.includes("/.yarn/")) {
		return "yarn";
	}
	if (isBunRuntime || resolvedPath.includes("/install/global/node_modules/")) {
		return "bun";
	}
	if (resolvedPath.includes("/npm/") || resolvedPath.includes("/node_modules/")) {
		return "npm";
	}

	return "unknown";
}

function getInferredNpmInstall(): { root: string; prefix: string } | undefined {
	const packageDir = getPackageDir();
	const path = process.platform === "win32" || packageDir.includes("\\") ? win32 : { basename, dirname };
	const parent = path.dirname(packageDir);
	let root: string | undefined;
	if (path.basename(parent).startsWith("@") && path.basename(path.dirname(parent)) === "node_modules") {
		root = path.dirname(parent);
	} else if (path.basename(parent) === "node_modules") {
		root = parent;
	}
	if (!root) return undefined;
	const rootParent = path.dirname(root);
	if (path.basename(rootParent) === "lib") return { root, prefix: path.dirname(rootParent) };
	// Windows global npm prefixes use `<prefix>\\node_modules`, which is
	// indistinguishable from local project installs by path shape alone. Do not
	// infer unsupported Windows custom prefixes without `npm root -g` evidence.
	return undefined;
}

function getSelfUpdateCommandForMethod(
	method: InstallMethod,
	installedPackageName: string,
	updatePackageTarget: SelfUpdatePackageTarget = installedPackageName,
	npmCommand?: string[],
): SelfUpdateCommand | undefined {
	const target = normalizeSelfUpdatePackageTarget(updatePackageTarget);
	switch (method) {
		case "bun-binary":
			return undefined;
		case "pnpm": {
			const match = readCommandOutput("pnpm", ["root", "-g"])
				? undefined
				: /^(.*[\\/]global[\\/][^\\/]+)[\\/]\.pnpm[\\/]/.exec(getPackageDir());
			const binDirArgs = match
				? [`--config.global-bin-dir=${process.env.PNPM_HOME || dirname(dirname(match[1]))}`]
				: [];
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("pnpm", [
					"install",
					"-g",
					"--ignore-scripts",
					"--config.minimumReleaseAge=0",
					...binDirArgs,
					target.installSpec,
				]),
				target.packageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("pnpm", ["remove", "-g", ...binDirArgs, installedPackageName]),
			);
		}
		case "yarn":
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("yarn", ["global", "add", "--ignore-scripts", target.installSpec]),
				target.packageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("yarn", ["global", "remove", installedPackageName]),
			);
		case "bun":
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("bun", [
					"install",
					"-g",
					"--ignore-scripts",
					"--minimum-release-age=0",
					target.installSpec,
				]),
				target.packageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("bun", ["uninstall", "-g", installedPackageName]),
			);
		case "npm": {
			const [command = "npm", ...npmArgs] = npmCommand ?? [];
			const inferred = npmCommand?.length ? undefined : getInferredNpmInstall();
			const prefixArgs = [...npmArgs, ...(inferred ? ["--prefix", inferred.prefix] : [])];
			// pi.dev advertises releases immediately, so a configured npm age gate would
			// block the update. npm has no per-package age gate, so this also lets new
			// transitive dependency releases through. Managed installs avoid this.
			const installStep = makeSelfUpdateCommandStep(command, [
				...prefixArgs,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				target.installSpec,
			]);
			const uninstallStep =
				target.packageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep(command, [...prefixArgs, "uninstall", "-g", installedPackageName]);
			return makeSelfUpdateCommand(installStep, uninstallStep);
		}
		case "unknown":
			return undefined;
	}
}

function readCommandOutput(
	command: string,
	args: string[],
	options: { requireSuccess?: boolean } = {},
): string | undefined {
	const result = spawnProcessSync(command, args, {
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status === 0) return result.stdout.trim() || undefined;
	if (options.requireSuccess) {
		const reason = result.error?.message || result.stderr.trim() || `exit code ${result.status ?? "unknown"}`;
		throw new Error(`Failed to run ${[command, ...args].join(" ")}: ${reason}`);
	}
	return undefined;
}

function getGlobalPackageRoots(method: InstallMethod, _packageName: string, npmCommand?: string[]): string[] {
	switch (method) {
		case "npm": {
			const configured = !!npmCommand?.length;
			const [command = "npm", ...npmArgs] = npmCommand ?? [];
			if (configured && command === "bun") {
				const bunBin = readCommandOutput(command, [...npmArgs, "pm", "bin", "-g"], {
					requireSuccess: true,
				});
				const roots = [join(homedir(), ".bun", "install", "global", "node_modules")];
				if (bunBin) {
					roots.push(join(dirname(bunBin), "install", "global", "node_modules"));
				}
				return roots;
			}
			const root = readCommandOutput(command, [...npmArgs, "root", "-g"], {
				requireSuccess: configured,
			});
			const inferred = configured ? undefined : getInferredNpmInstall();
			return [root, inferred?.root].filter((x): x is string => !!x);
		}
		case "pnpm": {
			const root = readCommandOutput("pnpm", ["root", "-g"]);
			if (root) return [root, dirname(root)];
			const match = /^(.*[\\/]global[\\/][^\\/]+)[\\/]\.pnpm[\\/]/.exec(getPackageDir());
			return match ? [match[1]] : [];
		}
		case "yarn": {
			const dir = readCommandOutput("yarn", ["global", "dir"]);
			return dir ? [dir, join(dir, "node_modules")] : [];
		}
		case "bun": {
			const bunBin = readCommandOutput("bun", ["pm", "bin", "-g"]);
			const roots = [join(homedir(), ".bun", "install", "global", "node_modules")];
			if (bunBin) {
				roots.push(join(dirname(bunBin), "install", "global", "node_modules"));
			}
			return roots;
		}
		case "bun-binary":
		case "unknown":
			return [];
	}
}

function normalizeExistingPathForComparison(path: string, resolveSymlinks: boolean): string | undefined {
	const resolvedPath = resolve(path);
	if (!existsSync(resolvedPath)) {
		return undefined;
	}
	let normalizedPath = resolvedPath;
	if (resolveSymlinks) {
		try {
			normalizedPath = realpathSync(resolvedPath);
		} catch {
			return undefined;
		}
	}
	if (process.platform === "win32") {
		normalizedPath = normalizedPath.toLowerCase();
	}
	return normalizedPath;
}

function getPathComparisonCandidates(path: string): string[] {
	return Array.from(
		new Set(
			[normalizeExistingPathForComparison(path, false), normalizeExistingPathForComparison(path, true)].filter(
				(candidate): candidate is string => !!candidate,
			),
		),
	);
}

function getEntrypointPackageDir(): string | undefined {
	const entrypoint = process.argv[1];
	if (!entrypoint) return undefined;
	let dir = dirname(entrypoint);
	while (dir !== dirname(dir)) {
		if (existsSync(join(dir, "package.json"))) {
			return dir;
		}
		dir = dirname(dir);
	}
	return undefined;
}

function isSelfUpdatePathWritable(): boolean {
	const packageDir = getPackageDir();
	try {
		accessSync(packageDir, constants.W_OK);
		accessSync(dirname(packageDir), constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function isManagedByGlobalPackageManager(method: InstallMethod, packageName: string, npmCommand?: string[]): boolean {
	const packageDirs = [getPackageDir(), getEntrypointPackageDir()].filter((dir): dir is string => !!dir);
	const packageDirCandidates = packageDirs.flatMap((dir) => getPathComparisonCandidates(dir));
	return getGlobalPackageRoots(method, packageName, npmCommand).some((root) => {
		return getPathComparisonCandidates(root).some((normalizedRoot) => {
			const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
			return packageDirCandidates.some((packageDir) => packageDir.startsWith(rootPrefix));
		});
	});
}

export function getSelfUpdateCommand(
	packageName: string,
	npmCommand?: string[],
	updatePackageTarget: SelfUpdatePackageTarget = packageName,
): SelfUpdateCommand | undefined {
	const method = detectInstallMethod();
	const command = getSelfUpdateCommandForMethod(method, packageName, updatePackageTarget, npmCommand);
	if (!command || !isManagedByGlobalPackageManager(method, packageName, npmCommand) || !isSelfUpdatePathWritable()) {
		return undefined;
	}
	return command;
}

/**
 * The self-update command configured by the user: `PI_SELF_UPDATE_COMMAND` (whitespace-separated
 * argv, no quoting), else the global `selfUpdateCommand` setting. Overrides install-method detection.
 */
export function getConfiguredSelfUpdateArgv(setting: string[] | undefined): string[] | undefined {
	const fromEnv = process.env.PI_SELF_UPDATE_COMMAND?.trim().split(/\s+/).filter(Boolean);
	if (fromEnv?.length) return fromEnv;
	return setting?.length ? setting : undefined;
}

/** Fill the `{packageName}`, `{version}`, and `{installSpec}` placeholders of a configured self-update command. */
export function makeConfiguredSelfUpdateCommand(
	argv: string[],
	release: { packageName: string; version: string },
): SelfUpdateCommand {
	const values: Record<string, string> = {
		packageName: release.packageName,
		version: release.version,
		installSpec: `${release.packageName}@${release.version}`,
	};
	const [command = "", ...args] = argv.map((arg) =>
		arg.replace(/\{(packageName|version|installSpec)\}/g, (_, name: string) => values[name]),
	);
	return makeSelfUpdateCommandStep(command, args);
}

export function getSelfUpdateUnavailableInstruction(
	packageName: string,
	npmCommand?: string[],
	updatePackageTarget: SelfUpdatePackageTarget = packageName,
): string {
	const method = detectInstallMethod();
	const target = normalizeSelfUpdatePackageTarget(updatePackageTarget);
	if (method === "bun-binary") {
		return `Download from: https://github.com/earendil-works/pi/releases/latest`;
	}
	const command = getSelfUpdateCommandForMethod(method, packageName, target, npmCommand);
	// Path-based detection also matches installs that only live under a package manager's directory,
	// such as a wrapper under PNPM_HOME, so name the package manager only when it owns the install.
	if (command && isManagedByGlobalPackageManager(method, packageName, npmCommand) && !isSelfUpdatePathWritable()) {
		return `This installation is managed by a global ${method} install, but the install path is not writable. Update it yourself with: ${command.display}`;
	}
	return `Update ${target.installSpec} using the package manager, wrapper, or source checkout that provides this installation.`;
}

export function getUpdateInstruction(packageName: string): string {
	const method = detectInstallMethod();
	const command = getSelfUpdateCommandForMethod(method, packageName);
	if (command) {
		return `Run: ${command.display}`;
	}
	return getSelfUpdateUnavailableInstruction(packageName);
}

// =============================================================================
// Package Asset Paths (shipped with executable)
// =============================================================================

/**
 * Get the base directory for resolving package assets (themes, package.json, README.md, CHANGELOG.md).
 * - For Bun binary: returns the directory containing the executable
 * - For Node.js: returns the package root containing package.json
 * - Ignores Bun binary metadata copied into dist/ when the package root is available
 */
export function findNodePackageDir(startDir: string): string {
	let dir = startDir;
	while (dir !== dirname(dir)) {
		if (existsSync(join(dir, "package.json"))) {
			const parent = dirname(dir);
			// build:binary places Bun's metadata inside dist/. Node still needs the
			// package root so its dist-relative asset paths do not become dist/dist/.
			if (basename(dir) === "dist" && existsSync(join(parent, "package.json"))) {
				return parent;
			}
			return dir;
		}
		dir = dirname(dir);
	}
	return startDir;
}

export function getPackageDir(): string {
	// Allow override via environment variable (useful for Nix/Guix where store paths tokenize poorly)
	const envDir = process.env.PI_PACKAGE_DIR;
	if (envDir) {
		return normalizePath(envDir);
	}

	if (isBunBinary) {
		// Bun binary: process.execPath points to the compiled executable
		return dirname(process.execPath);
	}
	return findNodePackageDir(__dirname);
}

/**
 * Get path to built-in themes directory (shipped with package)
 * - For Bun binary: theme/ next to executable
 * - For Node.js (dist/): dist/modes/interactive/theme/
 * - For source (src/): src/modes/interactive/theme/
 */
export function getThemesDir(): string {
	if (isBunBinary) {
		return join(getPackageDir(), "theme");
	}
	// Theme is in modes/interactive/theme/ relative to src/ or dist/
	const packageDir = getPackageDir();
	const srcOrDist = existsSync(join(packageDir, "src")) ? "src" : "dist";
	return join(packageDir, srcOrDist, "modes", "interactive", "theme");
}

/**
 * Get path to HTML export template directory (shipped with package)
 * - For Bun binary: export-html/ next to executable
 * - For Node.js (dist/): dist/core/export-html/
 * - For source (src/): src/core/export-html/
 */
export function getExportTemplateDir(): string {
	if (isBunBinary) {
		return join(getPackageDir(), "export-html");
	}
	const packageDir = getPackageDir();
	const srcOrDist = existsSync(join(packageDir, "src")) ? "src" : "dist";
	return join(packageDir, srcOrDist, "core", "export-html");
}

/** Get path to package.json */
export function getPackageJsonPath(): string {
	return join(getPackageDir(), "package.json");
}

/** Get path to README.md */
export function getReadmePath(): string {
	return resolve(join(getPackageDir(), "README.md"));
}

/** Get path to docs directory */
export function getDocsPath(): string {
	return resolve(join(getPackageDir(), "docs"));
}

/** Get path to examples directory */
export function getExamplesPath(): string {
	return resolve(join(getPackageDir(), "examples"));
}

/** Get path to CHANGELOG.md */
export function getChangelogPath(): string {
	return resolve(join(getPackageDir(), "CHANGELOG.md"));
}

/**
 * Get path to built-in interactive assets directory.
 * - For Bun binary: assets/ next to executable
 * - For Node.js (dist/): dist/modes/interactive/assets/
 * - For source (src/): src/modes/interactive/assets/
 */
export function getInteractiveAssetsDir(): string {
	if (isBunBinary) {
		return join(getPackageDir(), "assets");
	}
	const packageDir = getPackageDir();
	const srcOrDist = existsSync(join(packageDir, "src")) ? "src" : "dist";
	return join(packageDir, srcOrDist, "modes", "interactive", "assets");
}

/** Get path to a bundled interactive asset */
export function getBundledInteractiveAssetPath(name: string): string {
	return join(getInteractiveAssetsDir(), name);
}

let quickJSWasmPath: string | undefined;

/** Called by the Bun entry with the path of the QuickJS wasm file embedded in the compiled executable. */
export function setEmbeddedQuickJSWasmPath(path: string): void {
	quickJSWasmPath = path;
}

/**
 * Get path to `quickjs-wasi/quickjs.wasm`, the VM that runs codemode scripts. Resolved once so the
 * compiled module cached per path keeps working after an update removes this install (#10439).
 */
export function getQuickJSWasmPath(): string {
	quickJSWasmPath ??= createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");
	return quickJSWasmPath;
}

/** Resolve the codemode worker entry for a release runtime. */
export function resolveCodemodeWorkerSpecifier(
	runtime: "bun-binary" | "bundled-node" | "unbundled",
	moduleUrl: string,
): string | URL | undefined {
	// Bun embeds explicit source entrypoints, but on Windows Bun 1.3 cannot map an absolute
	// B:\~BUN URL back to one. A relative string with the original source extension works on
	// every Bun platform.
	if (runtime === "bun-binary") return "./src/extensions/codemode/worker.ts";
	if (runtime === "bundled-node") return new URL("./codemode-worker.js", moduleUrl);
	return undefined;
}

let codemodeWorkerDataUrl: URL | undefined;

/**
 * Get the codemode worker entry, or undefined to use the worker that ships next to pi-codemode.
 * The Bun and Node release builds both pass the worker as an extra entrypoint.
 */
export function getCodemodeWorkerSpecifier(): string | URL | undefined {
	const runtime = isBunBinary ? "bun-binary" : isBundledNode ? "bundled-node" : "unbundled";
	const specifier = resolveCodemodeWorkerSpecifier(runtime, import.meta.url);
	if (runtime !== "bundled-node" || !(specifier instanceof URL)) return specifier;
	// Spawn workers from an in-memory copy. An update replaces or deletes the file while this
	// process keeps running (#10439). The bundle build keeps the worker free of relative imports
	// and import.meta, so it runs from a data: URL.
	codemodeWorkerDataUrl ??= new URL(`data:text/javascript;base64,${readFileSync(specifier).toString("base64")}`);
	return codemodeWorkerDataUrl;
}

export type InstallChange = { kind: "updated"; version: string } | { kind: "removed" };

/**
 * Detect that the package this process runs from changed on disk, for example after `pi update`
 * in another terminal. Code loaded on demand can then be missing or from another version.
 *
 * Checks the package.json read at startup. Resolving it again would walk up past a deleted install
 * and could find an unrelated package.json, such as one in the home directory.
 */
export function detectInstallChange(packageJsonPath = startupPackageJsonPath): InstallChange | undefined {
	// The Bun binary embeds its code, so replacing the executable does not affect this process.
	if (isBunBinary || !packageJsonPath) return undefined;
	let installed: PackageJson;
	try {
		installed = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8"))) as PackageJson;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "removed" } : undefined;
	}
	return installed.version && installed.version !== VERSION
		? { kind: "updated", version: installed.version }
		: undefined;
}

// =============================================================================
// App Config (from package.json piConfig)
// =============================================================================

interface PackageJson {
	name?: string;
	version?: string;
	piConfig?: {
		name?: string;
		configDir?: string;
	};
}

let pkg: PackageJson = {};
/** The package.json this process started from, if one existed. */
let startupPackageJsonPath: string | undefined;
try {
	const packageJsonPath = getPackageJsonPath();
	pkg = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8"))) as PackageJson;
	startupPackageJsonPath = packageJsonPath;
} catch (e: unknown) {
	const err = e as NodeJS.ErrnoException;
	if (err.code !== "ENOENT") throw e;
}

const piConfigName: string | undefined = pkg.piConfig?.name;
export const PACKAGE_NAME: string = pkg.name || "@earendil-works/pi-coding-agent";
export const APP_NAME: string = piConfigName || "pi";
export const APP_TITLE: string = piConfigName ? APP_NAME : "π";
export const CONFIG_DIR_NAME: string = pkg.piConfig?.configDir || ".pi";
export const VERSION: string = pkg.version || "0.0.0";

export const ENV_PREFIX =
	APP_NAME.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "") || "PI";
export const ENV_AGENT_DIR = `${ENV_PREFIX}_CODING_AGENT_DIR`;
export const ENV_SESSION_DIR = `${ENV_PREFIX}_CODING_AGENT_SESSION_DIR`;
export const ENV_PRODUCT_HOME = `${ENV_PREFIX}_HOME`;

type PathKind = "directory" | "file" | "input file";
type LocationSource = "default" | "environment" | "flag" | "caller" | "project settings" | "selected settings";

export interface SelectedLocation {
	readonly path: string;
	readonly source: LocationSource;
}

export interface SessionLocation extends SelectedLocation {
	readonly layout: "per-project" | "flat";
}

export class LocationError extends Error {}

function checkedPath(source: string, raw: string, kind: PathKind, cwd?: string): string {
	if (!raw.trim() || raw.includes("\0")) throw new LocationError(`${source} must name a ${kind}`);
	const path = resolve(cwd ?? process.cwd(), normalizePath(raw));
	try {
		const stat = statSync(path);
		if (kind === "directory" ? stat.isDirectory() : stat.isFile()) return path;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && kind !== "input file") return path;
		throw new LocationError(`${source} must name an accessible ${kind}: ${path}`, { cause: error });
	}
	throw new LocationError(`${source} must name a ${kind}: ${path}`);
}

function selectedPath(variable: string, fallback: string, kind: PathKind): SelectedLocation {
	const raw = process.env[variable];
	return raw === undefined
		? { path: fallback, source: "default" }
		: { path: checkedPath(variable, raw, kind), source: "environment" };
}

const agentFiles = {
	settings: ["SETTINGS_FILE", "settings.json", "file"],
	auth: ["AUTH_FILE", "auth.json", "file"],
	models: ["MODELS_FILE", "models.json", "input file"],
	mcp: ["MCP_CONFIG", "mcp.json", "input file"],
	mesh: ["MESH_DIR", "mesh", "directory"],
	skills: ["SKILLS_DIR", "skills", "directory"],
	extensions: ["EXTENSIONS_DIR", "extensions", "directory"],
} as const;
type AgentLocation = keyof typeof agentFiles;

function selectAgentPath(key: AgentLocation, agentDir: string): SelectedLocation {
	const [variable, relative, kind] = agentFiles[key];
	return selectedPath(`${ENV_PREFIX}_${variable}`, join(agentDir, relative), kind);
}

export interface ResolvedLocations {
	readonly agent: SelectedLocation;
	readonly product: SelectedLocation;
	readonly project: SelectedLocation;
	readonly kernelVenv: SelectedLocation;
	readonly kernelPython: SelectedLocation;
	readonly sessionRoot: SessionLocation;
	readonly daemonSocket: string;
	readonly trustStore: string;
	readonly sessionArtifacts: string;
	readonly harness: string;
	readonly kernelJournals: string;
	readonly changelogVersions: string;
	readonly files: Readonly<Record<AgentLocation, SelectedLocation>>;
}

const locationsScope = new AsyncLocalStorage<{
	readonly locations: ResolvedLocations;
	readonly projectPaths: Map<string, string>;
	readonly sessions: Map<string, SessionLocation>;
}>();

/** Bind one set to a CLI or worker process, or to a single SDK host. */
export function withResolvedLocations<T>(locations: ResolvedLocations, use: () => T): T {
	return locationsScope.getStore()?.locations === locations
		? use()
		: locationsScope.run({ locations, projectPaths: new Map(), sessions: new Map() }, use);
}

const projectVariable = `${ENV_PREFIX}_PROJECT_DIR`;

function projectSelector(): SelectedLocation {
	const raw = process.env[projectVariable];
	if (raw === undefined) return { path: CONFIG_DIR_NAME, source: "default" };
	if (!raw.trim() || raw.includes("\0")) throw new LocationError(`${projectVariable} must name a directory`);
	const path = normalizePath(raw);
	return { path: isAbsolute(path) ? checkedPath(projectVariable, path, "directory") : path, source: "environment" };
}

/** Apply a possibly relative selector only to the project it describes. */
export function resolveProjectLocation(project: SelectedLocation, cwd: string): string {
	return project.source === "default"
		? resolve(cwd, project.path)
		: checkedPath(projectVariable, project.path, "directory", cwd);
}

function selectSessionRoot(productHome: string, sessionDirFlag?: string): SessionLocation {
	if (sessionDirFlag) {
		return { path: checkedPath("--session-dir", sessionDirFlag, "directory"), source: "flag", layout: "flat" };
	}
	const selected = selectedPath(ENV_SESSION_DIR, join(productHome, "sessions"), "directory");
	return { ...selected, layout: selected.source === "default" ? "per-project" : "flat" };
}

/** Resolve process-wide winners. The project selector stays relative until the session cwd is known. */
export function resolveLocations(
	options: { agentDir?: string; agentSource?: "flag" | "caller"; sessionDirFlag?: string } = {},
): ResolvedLocations {
	const current = locationsScope.getStore()?.locations;
	if (
		current &&
		!options.sessionDirFlag &&
		options.agentSource !== "flag" &&
		(options.agentDir === undefined || options.agentDir === current.agent.path)
	) {
		return current;
	}
	const agent: SelectedLocation =
		options.agentDir === undefined
			? selectedPath(ENV_AGENT_DIR, getHomeAgentDir(), "directory")
			: {
					path: checkedPath(
						options.agentSource === "flag" ? "--agent-dir" : "agentDir",
						options.agentDir,
						"directory",
					),
					source: options.agentSource ?? "caller",
				};
	const product = selectedPath(ENV_PRODUCT_HOME, join(homedir(), ".pi-agent"), "directory");
	const kernelVenv = selectedPath(`${ENV_PREFIX}_KERNEL_VENV`, join(product.path, "kernel-venv"), "directory");
	const files = {
		settings: selectAgentPath("settings", agent.path),
		auth: selectAgentPath("auth", agent.path),
		models: selectAgentPath("models", agent.path),
		mcp: selectAgentPath("mcp", agent.path),
		mesh: selectAgentPath("mesh", agent.path),
		skills: selectAgentPath("skills", agent.path),
		extensions: selectAgentPath("extensions", agent.path),
	};
	return {
		agent,
		product,
		project: projectSelector(),
		kernelVenv,
		kernelPython: selectedPath(`${ENV_PREFIX}_KERNEL_PYTHON`, defaultKernelPython(kernelVenv.path), "input file"),
		sessionRoot: selectSessionRoot(product.path, options.sessionDirFlag),
		daemonSocket: productDaemonSocket(product.path),
		trustStore: join(agent.path, "trust.json"),
		sessionArtifacts: join(agent.path, "session-artifacts"),
		harness: join(agent.path, "harness"),
		kernelJournals: join(product.path, "kernel-journals"),
		changelogVersions: join(product.path, "changelog-versions.json"),
		files,
	};
}

/** Keep explicit independent overrides anchored for child shells; derived paths follow the child's agent folder. */
export function locationEnvironment(locations: ResolvedLocations): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { [ENV_AGENT_DIR]: locations.agent.path };
	const overrides = {
		[ENV_PRODUCT_HOME]: locations.product,
		[ENV_SESSION_DIR]: locations.sessionRoot,
		[`${ENV_PREFIX}_KERNEL_VENV`]: locations.kernelVenv,
		[`${ENV_PREFIX}_KERNEL_PYTHON`]: locations.kernelPython,
	};
	for (const [variable, location] of Object.entries(overrides)) {
		if (location.source === "environment") env[variable] = location.path;
	}
	for (const key of Object.keys(agentFiles) as AgentLocation[]) {
		const location = locations.files[key];
		if (location.source === "environment") env[`${ENV_PREFIX}_${agentFiles[key][0]}`] = location.path;
	}
	return env;
}

/** Only a user-selected settings file can supply a global session root. */
export function readSelectedSettingsSessionDir(settings: SelectedLocation): string | undefined {
	if (settings.source !== "environment") return undefined;
	let data: unknown;
	try {
		data = JSON.parse(stripBom(readFileSync(settings.path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new LocationError(`Cannot read sessionDir from ${settings.path}`, { cause: error });
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new LocationError(`${settings.path} must contain a settings object`);
	}
	const sessionDir = Object.hasOwn(data, "sessionDir") ? Reflect.get(data, "sessionDir") : undefined;
	if (sessionDir !== undefined && typeof sessionDir !== "string") {
		throw new LocationError(`sessionDir in ${settings.path} must name a directory`);
	}
	return sessionDir;
}

/** Resolve a transcript directory after native project trust. Do not inspect shadowed settings. */
export function resolveSessionLocation(
	locations: { readonly sessionRoot: SessionLocation; readonly files: { readonly settings: SelectedLocation } },
	cwd: string,
	trustedProjectSessionDir?: unknown,
	selectedSessionDir = () => readSelectedSettingsSessionDir(locations.files.settings),
): SessionLocation {
	const selected = chooseSessionLocation(locations.sessionRoot, cwd, trustedProjectSessionDir, selectedSessionDir);
	const scope = locationsScope.getStore();
	if (scope?.locations === locations) scope.sessions.set(resolve(cwd), selected);
	return selected;
}

function chooseSessionLocation(
	root: SessionLocation,
	cwd: string,
	trustedProjectSessionDir: unknown,
	selectedSessionDir: () => string | undefined,
): SessionLocation {
	if (root.layout === "flat") return root;
	if (trustedProjectSessionDir !== undefined && typeof trustedProjectSessionDir !== "string") {
		throw new LocationError("Project sessionDir must name a directory");
	}
	if (trustedProjectSessionDir?.trim()) {
		return {
			path: checkedPath("Project sessionDir", trustedProjectSessionDir, "directory", cwd),
			source: "project settings",
			layout: "flat",
		};
	}
	const selected = selectedSessionDir();
	if (selected?.trim()) {
		return {
			path: checkedPath("Selected settings sessionDir", selected, "directory", cwd),
			source: "selected settings",
			layout: "flat",
		};
	}
	return projectSessionLocation(root, cwd);
}

export function projectSessionLocation(root: SessionLocation, cwd: string): SessionLocation {
	if (root.layout === "flat") return root;
	const resolvedCwd = resolve(cwd);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return { ...root, path: join(root.path, safePath) };
}

function selectedAgentFile(key: AgentLocation, agentDir: string): string {
	const current = locationsScope.getStore()?.locations;
	return (current?.agent.path === agentDir ? current.files[key] : selectAgentPath(key, agentDir)).path;
}

function defaultKernelPython(venv: string): string {
	return join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
}

function productDaemonSocket(home: string): string {
	return join(home, "daemon", "sdk-v1.sock");
}

export function getDaemonSocket(): string {
	return locationsScope.getStore()?.locations.daemonSocket ?? productDaemonSocket(getProductHome());
}

export function getTrustStorePath(agentDir: string): string {
	const current = locationsScope.getStore()?.locations;
	return current?.agent.path === agentDir ? current.trustStore : join(agentDir, "trust.json");
}

export function getChangelogVersionsPath(): string {
	return locationsScope.getStore()?.locations.changelogVersions ?? join(getProductHome(), "changelog-versions.json");
}

export function expandTildePath(path: string): string {
	return normalizePath(path);
}

const DEFAULT_SHARE_VIEWER_URL = "https://pi.dev/session/";

/** Get the share viewer URL for a gist ID. */
export function getShareViewerUrl(gistId: string): string {
	const baseUrl = process.env.PI_SHARE_VIEWER_URL || DEFAULT_SHARE_VIEWER_URL;
	return `${baseUrl}#${gistId}`;
}

// =============================================================================
// User Config Paths (~/.pi/agent/*)
// Read these when needed, never into a module-level constant. main() applies --agent-dir by setting
// PI_CODING_AGENT_DIR after every module has loaded, so a value cached at load silently keeps ~/.pi/agent with the
// flag, and pi mixes two profiles (for example credentials from the wrong auth.json). With the variable set before
// pi starts it works, so tests that only set the variable do not catch it.
// =============================================================================

/**
 * Get the agent config directory (e.g., ~/.pi/agent/). `--agent-dir` sets PI_CODING_AGENT_DIR at startup, so this
 * reads both. Do not cache the result at module load (see above).
 */
export function getAgentDir(): string {
	return (
		locationsScope.getStore()?.locations.agent.path ??
		selectedPath(ENV_AGENT_DIR, getHomeAgentDir(), "directory").path
	);
}

/** True unless `--agent-dir` or the agent directory environment variable moved the agent config directory away from its default */
export function usesDefaultAgentDir(): boolean {
	return pathsEqual(getAgentDir(), getHomeAgentDir());
}

function getHomeAgentDir(): string {
	return join(homedir(), CONFIG_DIR_NAME);
}

/** Get path to user's custom themes directory */
export function getCustomThemesDir(): string {
	return join(getAgentDir(), "themes");
}

/** The home for pi-agent's private state, never the shared agent folder. */
export function getProductHome(): string {
	return (
		locationsScope.getStore()?.locations.product.path ??
		selectedPath(ENV_PRODUCT_HOME, join(homedir(), ".pi-agent"), "directory").path
	);
}

export function getProjectConfigDir(cwd: string): string {
	const scope = locationsScope.getStore();
	if (!scope) return resolveProjectLocation(projectSelector(), cwd);
	const cached = scope.projectPaths.get(cwd);
	if (cached !== undefined) return cached;
	const path = resolveProjectLocation(scope.locations.project, cwd);
	scope.projectPaths.set(cwd, path);
	return path;
}

export function getSkillsDir(agentDir = getAgentDir()): string {
	return selectedAgentFile("skills", agentDir);
}

export function getExtensionsDir(agentDir = getAgentDir()): string {
	return selectedAgentFile("extensions", agentDir);
}

export function getMeshDir(agentDir = getAgentDir()): string {
	return selectedAgentFile("mesh", agentDir);
}

export function getMcpConfigPath(agentDir = getAgentDir()): string {
	return selectedAgentFile("mcp", agentDir);
}

export function getKernelVenv(): string {
	return (
		locationsScope.getStore()?.locations.kernelVenv.path ??
		selectedPath(`${ENV_PREFIX}_KERNEL_VENV`, join(getProductHome(), "kernel-venv"), "directory").path
	);
}

/** Get path to models.json */
export function getModelsPath(agentDir = getAgentDir()): string {
	return selectedAgentFile("models", agentDir);
}

/** Get path to auth.json */
export function getAuthPath(agentDir = getAgentDir()): string {
	return selectedAgentFile("auth", agentDir);
}

/** Get path to settings.json */
export function getSettingsPath(agentDir = getAgentDir()): string {
	return selectedAgentFile("settings", agentDir);
}

/** Get path to tools directory */
export function getToolsDir(): string {
	return join(getAgentDir(), "tools");
}

/** Get path to managed binaries directory (fd, rg) */
export function getBinDir(): string {
	return join(getAgentDir(), "bin");
}

/** Get path to prompt templates directory */
export function getPromptsDir(): string {
	return join(getAgentDir(), "prompts");
}

/** Get the explicitly selected session directory, without the per-project default. */
export function getSessionDirOverride(): string | undefined {
	const root = getSessionRoot();
	return root.layout === "flat" ? root.path : undefined;
}

export function getSessionRoot(): SessionLocation {
	return locationsScope.getStore()?.locations.sessionRoot ?? selectSessionRoot(getProductHome());
}

/** Default for public SessionManager callers, which cannot grant project trust. */
export function getSessionLocation(cwd: string): SessionLocation {
	const sessionRoot = getSessionRoot();
	if (sessionRoot.layout === "flat") return sessionRoot;
	const scope = locationsScope.getStore();
	const selected = scope?.sessions.get(resolve(cwd));
	if (selected) return selected;
	if (!scope && process.env[`${ENV_PREFIX}_SETTINGS_FILE`] === undefined)
		return projectSessionLocation(sessionRoot, cwd);
	const settings = scope?.locations.files.settings ?? selectAgentPath("settings", getAgentDir());
	return chooseSessionLocation(sessionRoot, cwd, undefined, () => readSelectedSettingsSessionDir(settings));
}

export function getSessionsDir(): string {
	return getSessionRoot().path;
}

/** Get path to debug log file */
export function getDebugLogPath(): string {
	return join(getAgentDir(), `${APP_NAME}-debug.log`);
}
