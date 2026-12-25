import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
// Config owns package identity. This module reads it only when a location is requested.
import { CONFIG_DIR_NAME, ENV_AGENT_DIR, ENV_PREFIX, ENV_PRODUCT_HOME, ENV_SESSION_DIR } from "./config.ts";
import { normalizePath, pathsEqual } from "./utils/paths.ts";
import { stripBom } from "./utils/text.ts";

type PathKind = "directory" | "file" | "input file" | "socket";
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
	let path: string;
	try {
		const normalized = normalizePath(raw);
		path = cwd === undefined ? resolve(normalized) : resolve(cwd, normalized);
	} catch (error) {
		throw new LocationError(`${source} must name an accessible ${kind}: ${raw}`, { cause: error });
	}
	// The daemon and its clients report what is at a socket path when they open it.
	if (kind === "socket") return path;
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

function selectAgentPath(key: AgentLocation, agentDir: string, overrideKind?: PathKind): SelectedLocation {
	const [variable, relative, kind] = agentFiles[key];
	return selectedPath(`${ENV_PREFIX}_${variable}`, join(agentDir, relative), overrideKind ?? kind);
}

export interface ResolvedLocations {
	readonly agent: SelectedLocation;
	readonly product: SelectedLocation;
	readonly project: SelectedLocation;
	readonly kernelVenv: SelectedLocation;
	readonly kernelPython: SelectedLocation;
	readonly sessionRoot: SessionLocation;
	readonly daemonSocket: SelectedLocation;
	readonly sessionArtifacts: string;
	readonly harness: string;
	readonly kernelJournals: string;
	readonly changelogVersions: string;
	readonly files: Readonly<Record<AgentLocation, SelectedLocation>>;
}

interface LocationScope {
	readonly locations: ResolvedLocations;
	readonly sessionSetting: string | null | undefined;
	readonly projectPaths: Map<string, string | undefined>;
	readonly sessions: Map<string, SessionLocation>;
}

const locationsScope = new AsyncLocalStorage<LocationScope>();
let cliLocationScope: LocationScope | undefined;

function currentLocationScope(): LocationScope | undefined {
	return locationsScope.getStore() ?? cliLocationScope;
}

/** Bind locations for a CLI, SDK, or worker callback. A null session setting records that the daemon saw no setting. */
export function withResolvedLocations<T>(
	locations: ResolvedLocations,
	use: () => T,
	sessionSetting?: string | null,
): T {
	const current = locationsScope.getStore();
	return current?.locations === locations &&
		(sessionSetting === undefined || current.sessionSetting === sessionSetting)
		? use()
		: locationsScope.run({ locations, sessionSetting, projectPaths: new Map(), sessions: new Map() }, use);
}

/** Keep the executable's exact location scope available to input and other callbacks outside its async context. */
export function withCliResolvedLocations<T>(locations: ResolvedLocations, use: () => Promise<T>): Promise<T> {
	return withResolvedLocations(locations, async () => {
		const previous = cliLocationScope;
		cliLocationScope = locationsScope.getStore();
		try {
			return await use();
		} finally {
			cliLocationScope = previous;
		}
	});
}

function projectSelector(): SelectedLocation {
	const projectVariable = `${ENV_PREFIX}_PROJECT_DIR`;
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
		: checkedPath(`${ENV_PREFIX}_PROJECT_DIR`, project.path, "directory", cwd);
}

// Compute defaults only; getters still validate just the overrides they consume.
function defaultLocation(
	key: "agent" | "product" | "kernelVenv" | "sessions" | "daemonSocket" | "changelogVersions",
	productHome?: string,
): string {
	const home = productHome ?? join(homedir(), ".pi-agent");
	switch (key) {
		case "agent":
			return join(home, "agent");
		case "product":
			return home;
		case "kernelVenv":
			return join(home, "kernel-venv");
		case "sessions":
			return join(home, "sessions");
		case "daemonSocket":
			return join(home, "daemon", "sdk-v1.sock");
		case "changelogVersions":
			return join(home, "changelog-versions.json");
	}
}

function selectSessionRoot(productHome: string, sessionDirFlag?: string): SessionLocation {
	if (sessionDirFlag !== undefined) {
		return { path: checkedPath("--session-dir", sessionDirFlag, "directory"), source: "flag", layout: "flat" };
	}
	const selected = selectedPath(ENV_SESSION_DIR, defaultLocation("sessions", productHome), "directory");
	return { ...selected, layout: selected.source === "default" ? "per-project" : "flat" };
}

function selectDaemonSocket(productHome: string, flag?: string): SelectedLocation {
	return flag === undefined
		? selectedPath(`${ENV_PREFIX}_DAEMON_SOCKET`, defaultLocation("daemonSocket", productHome), "socket")
		: { path: checkedPath("--socket", flag, "socket"), source: "flag" };
}

/** Resolve process-wide winners. The project selector stays relative until the session cwd is known. */
export function resolveLocations(
	options: {
		agentDir?: string;
		agentSource?: "flag" | "caller";
		sessionDirFlag?: string;
		daemonSocketFlag?: string;
		mcpConfigAccess?: "write";
	} = {},
): ResolvedLocations {
	const current = currentLocationScope()?.locations;
	if (
		current &&
		options.sessionDirFlag === undefined &&
		options.daemonSocketFlag === undefined &&
		options.mcpConfigAccess === undefined &&
		options.agentSource !== "flag" &&
		(options.agentDir === undefined || options.agentDir === current.agent.path)
	) {
		return current;
	}
	const product = selectedPath(ENV_PRODUCT_HOME, defaultLocation("product"), "directory");
	const agent: SelectedLocation =
		options.agentDir === undefined
			? selectedPath(ENV_AGENT_DIR, defaultLocation("agent", product.path), "directory")
			: {
					path: checkedPath(
						options.agentSource === "flag" ? "--agent-dir" : "agentDir",
						options.agentDir,
						"directory",
					),
					source: options.agentSource ?? "caller",
				};
	const kernelVenv = selectedPath(
		`${ENV_PREFIX}_KERNEL_VENV`,
		defaultLocation("kernelVenv", product.path),
		"directory",
	);
	const files = {
		settings: selectAgentPath("settings", agent.path),
		auth: selectAgentPath("auth", agent.path),
		models: selectAgentPath("models", agent.path),
		mcp: selectAgentPath("mcp", agent.path, options.mcpConfigAccess === "write" ? "file" : undefined),
		mesh: selectAgentPath("mesh", agent.path),
		skills: selectAgentPath("skills", agent.path),
		extensions: selectAgentPath("extensions", agent.path),
	};
	return {
		agent,
		product,
		project: projectSelector(),
		kernelVenv,
		kernelPython: selectedPath(
			`${ENV_PREFIX}_KERNEL_PYTHON`,
			join(kernelVenv.path, process.platform === "win32" ? "Scripts/python.exe" : "bin/python"),
			"input file",
		),
		sessionRoot: selectSessionRoot(product.path, options.sessionDirFlag),
		daemonSocket: selectDaemonSocket(product.path, options.daemonSocketFlag),
		sessionArtifacts: join(agent.path, "session-artifacts"),
		harness: join(agent.path, "harness"),
		kernelJournals: join(product.path, "kernel-journals"),
		changelogVersions: defaultLocation("changelogVersions", product.path),
		files,
	};
}

/** Keep explicit independent overrides anchored for child shells; derived paths follow the child's agent folder. */
export function locationEnvironment(locations: ResolvedLocations): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { [ENV_AGENT_DIR]: locations.agent.path };
	const overrides = {
		[ENV_PRODUCT_HOME]: locations.product,
		[ENV_SESSION_DIR]: locations.sessionRoot,
		[`${ENV_PREFIX}_DAEMON_SOCKET`]: locations.daemonSocket,
		[`${ENV_PREFIX}_KERNEL_VENV`]: locations.kernelVenv,
		[`${ENV_PREFIX}_KERNEL_PYTHON`]: locations.kernelPython,
	};
	for (const [variable, location] of Object.entries(overrides)) {
		if (location.source === "environment" || location.source === "flag") env[variable] = location.path;
	}
	for (const key of Object.keys(agentFiles) as AgentLocation[]) {
		const location = locations.files[key];
		if (location.source === "environment") env[`${ENV_PREFIX}_${agentFiles[key][0]}`] = location.path;
	}
	return env;
}

/** Only a user-selected settings file can supply a global session root. Workers keep the accepted selector. */
export function readSelectedSettingsSessionDir(settings: SelectedLocation): string | undefined {
	const scope = currentLocationScope();
	if (scope?.locations.files.settings === settings && scope.sessionSetting !== undefined) {
		return scope.sessionSetting ?? undefined;
	}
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
	if (sessionDir?.includes("\0")) throw new LocationError("Selected settings sessionDir must name a directory");
	return sessionDir?.trim() ? normalizePath(sessionDir) : undefined;
}

/** Resolve a transcript directory after native project trust. Do not inspect shadowed settings. */
export function resolveSessionLocation(
	locations: { readonly sessionRoot: SessionLocation; readonly files: { readonly settings: SelectedLocation } },
	cwd: string,
	trustedProjectSessionDir?: unknown,
	selectedSessionDir = () => readSelectedSettingsSessionDir(locations.files.settings),
): SessionLocation {
	const selected = chooseSessionLocation(locations.sessionRoot, cwd, trustedProjectSessionDir, selectedSessionDir);
	const scope = currentLocationScope();
	if (scope?.locations === locations) scope.sessions.set(resolve(cwd), selected);
	return selected;
}

function chooseSessionLocation(
	root: SessionLocation,
	cwd: string | undefined,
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
	return cwd === undefined ? root : projectSessionLocation(root, cwd);
}

export function projectSessionLocation(root: SessionLocation, cwd: string): SessionLocation {
	if (root.layout === "flat") return root;
	const resolvedCwd = resolve(cwd);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return { ...root, path: join(root.path, safePath) };
}

function selectedAgentFile(key: AgentLocation, agentDir: string): string {
	const current = currentLocationScope()?.locations;
	return (current?.agent.path === agentDir ? current.files[key] : selectAgentPath(key, agentDir)).path;
}

export function getDaemonSocket(flag?: string): string {
	const scoped = currentLocationScope()?.locations.daemonSocket;
	return flag === undefined && scoped ? scoped.path : selectDaemonSocket(getProductHome(), flag).path;
}

export function getChangelogVersionsPath(): string {
	return currentLocationScope()?.locations.changelogVersions ?? defaultLocation("changelogVersions", getProductHome());
}

export function getAgentDir(): string {
	const scoped = currentLocationScope()?.locations.agent.path;
	if (scoped !== undefined) return scoped;
	const fallback = process.env[ENV_AGENT_DIR] === undefined ? getHomeAgentDir() : "";
	return selectedPath(ENV_AGENT_DIR, fallback, "directory").path;
}

export function getHomeAgentDir(): string {
	return defaultLocation("agent", getProductHome());
}

/** The home for pi-agent's private state, never the shared agent folder. */
export function getProductHome(): string {
	return (
		currentLocationScope()?.locations.product.path ??
		selectedPath(ENV_PRODUCT_HOME, defaultLocation("product"), "directory").path
	);
}

/** Resolve symlinks in the existing prefix of a configuration folder that may not exist yet. */
function resolveConfigFolder(path: string): string {
	let ancestor = resolve(path);
	const missing: string[] = [];
	while (!existsSync(ancestor)) {
		const parent = dirname(ancestor);
		if (parent === ancestor) break;
		missing.unshift(basename(ancestor));
		ancestor = parent;
	}
	try {
		return join(realpathSync.native(ancestor), ...missing);
	} catch {
		return join(ancestor, ...missing);
	}
}

export function isSameConfigFolder(left: string, right: string): boolean {
	return pathsEqual(resolveConfigFolder(left), resolveConfigFolder(right));
}

/** The default project folder is never HOME/.prime/agent, which is the user folder of other builds. */
function selectProjectDir(project: SelectedLocation, cwd: string): string | undefined {
	const path = resolveProjectLocation(project, cwd);
	return project.source === "default" && isSameConfigFolder(path, join(homedir(), CONFIG_DIR_NAME)) ? undefined : path;
}

export function getProjectConfigDir(cwd: string): string | undefined {
	const scope = currentLocationScope();
	if (!scope) return selectProjectDir(projectSelector(), cwd);
	if (scope.projectPaths.has(cwd)) return scope.projectPaths.get(cwd);
	const path = selectProjectDir(scope.locations.project, cwd);
	scope.projectPaths.set(cwd, path);
	return path;
}

export function noProjectFolderMessage(cwd: string): string {
	return `There is no project folder here: ${join(cwd, CONFIG_DIR_NAME)} is another build's user folder, as at your home folder or through a link to it. Start in another folder or set ${ENV_PREFIX}_PROJECT_DIR.`;
}

/** For project writes, which must stop before touching a file when there is no project folder. */
export function requireProjectConfigDir(cwd: string): string {
	const path = getProjectConfigDir(cwd);
	if (path === undefined) throw new LocationError(noProjectFolderMessage(cwd));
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
		currentLocationScope()?.locations.kernelVenv.path ??
		selectedPath(`${ENV_PREFIX}_KERNEL_VENV`, defaultLocation("kernelVenv", getProductHome()), "directory").path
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

/** Get the explicitly selected session directory, without the per-project default. */
export function getSessionDirOverride(): string | undefined {
	const root = getSessionRoot();
	return root.layout === "flat" ? root.path : undefined;
}

export function getSessionRoot(): SessionLocation {
	return currentLocationScope()?.locations.sessionRoot ?? selectSessionRoot(getProductHome());
}

/** Without a project cwd, choose the global root for all-sessions discovery. */
export function getSessionLocation(cwd?: string): SessionLocation {
	const sessionRoot = getSessionRoot();
	if (sessionRoot.layout === "flat") return sessionRoot;
	const scope = currentLocationScope();
	if (scope && cwd !== undefined) {
		const selected = scope.sessions.get(resolve(cwd));
		if (selected) return selected;
		if (scope.sessionSetting !== undefined) {
			return resolveSessionLocation(scope.locations, cwd, undefined, () => scope.sessionSetting ?? undefined);
		}
	}
	return chooseSessionLocation(sessionRoot, cwd, undefined, () => {
		if (!scope && process.env[`${ENV_PREFIX}_SETTINGS_FILE`] === undefined) return undefined;
		const settings = scope?.locations.files.settings ?? selectAgentPath("settings", getAgentDir());
		return readSelectedSettingsSessionDir(settings);
	});
}

export function getSessionsDir(): string {
	return getSessionRoot().path;
}
