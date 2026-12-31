/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import type { ImageContent } from "@earendil-works/pi-ai";
import { setCapabilityOverrides, takeProgramResumeToken } from "@earendil-works/pi-tui";
import chalk from "chalk";
import { applyAgentDirArg } from "./cli/agent-dir-arg.ts";
import { type Args, type Mode, normalizeSessionName, parseArgs, printHelp } from "./cli/args.ts";
import {
	type AuthCheckResult,
	checkProviderAuth,
	createAuthCheckModelRuntime,
	getProviderCredential,
} from "./cli/auth-check.ts";
import {
	type AuthCommand,
	AuthCommandError,
	getAuthCommandName,
	getAuthCommandUsage,
	isAuthCommandHelp,
	parseAuthCommand,
	printAuthCommandHelp,
	validateAuthCommandArgs,
} from "./cli/auth-command.ts";
import { runAuthLogin } from "./cli/auth-login.ts";
import { runAuthLogout } from "./cli/auth-logout.ts";
import { createProcessLoginTerminal } from "./cli/auth-terminal.ts";
import { resolveCredentialForPrint } from "./cli/credential-print.ts";
import { processFileArguments } from "./cli/file-processor.ts";
import { buildInitialMessage, type LaunchInput } from "./cli/initial-message.ts";
import { listModels } from "./cli/list-models.ts";
import { createProjectTrustContext } from "./cli/project-trust.ts";
import { selectSession } from "./cli/session-picker.ts";
import { shouldRunFirstTimeSetup, showFirstTimeSetup, showStartupSelector } from "./cli/startup-ui.ts";
import {
	APP_NAME,
	ENV_PREFIX,
	ENV_SESSION_DIR,
	getAgentDir,
	getPackageDir,
	getProjectConfigDir,
	type ResolvedLocations,
	resolveLocations,
	resolveSessionLocation,
	VERSION,
	withResolvedLocations,
} from "./config.ts";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "./core/agent-session-runtime.ts";
import {
	type AgentSessionRuntimeDiagnostic,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./core/auth-guidance.ts";
import { AuthStorage, ReadOnlyAuthStorage } from "./core/auth-storage.ts";
import { createEventBus, type EventBus } from "./core/event-bus.ts";
import { exportFromFile } from "./core/export-html/index.ts";
import type { InlineExtension, LoadExtensionsResult, ProjectTrustContext } from "./core/extensions/types.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { resolveCliModel, resolveStartupModelScope } from "./core/model-resolver.ts";
import { ModelRuntime } from "./core/model-runtime.ts";
import { restoreStdout, takeOverStdout } from "./core/output-guard.ts";
import type { ProgressEvent } from "./core/package-manager.ts";
import { type AppMode, resolveProjectTrusted } from "./core/project-trust.ts";
import { DefaultResourceLoader, type DefaultResourceLoaderOptions } from "./core/resource-loader.ts";
import type { CreateAgentSessionOptions } from "./core/sdk.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	getMissingSessionCwdOptions,
	MissingSessionCwdError,
} from "./core/session-cwd.ts";
import {
	assertValidSessionId,
	findMostRecentSession,
	readSessionHeader,
	SessionManager,
} from "./core/session-manager.ts";
import { collectSettingsDiagnostics, deduplicateDiagnostics } from "./core/settings-diagnostics.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { printTimings, resetTimings, time } from "./core/timings.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore, type ProjectTrustUpdate } from "./core/trust-manager.ts";
import { builtInExtensions } from "./extensions/index.ts";
import { loadMcpCommand } from "./extensions/mcp/cli.lazy.ts";
import { isSameConfigFolder, withCliResolvedLocations } from "./locations.ts";
import { writeDiagnosticsToStderr } from "./modes/diagnostics-stderr.ts";
import { InteractiveMode, runPrintMode, runRpcMode } from "./modes/index.ts";
import { initTheme, setThemeJsonValidator, stopThemeWatcher } from "./modes/interactive/theme/theme.ts";
import { validateThemeJson } from "./modes/interactive/theme/theme-schema.ts";
import { cleanupManagedInstall, handleConfigCommand, handlePackageCommand } from "./package-manager-cli.ts";
import { canonicalizePath, isLocalPath, pathsEqual, resolvePath } from "./utils/paths.ts";
import { cleanupWindowsSelfUpdateQuarantine } from "./utils/windows-self-update.ts";

const EXTENSION_LOAD_FAILURE_HINT = `Hint: Start without extensions using "${APP_NAME} -ne".`;

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean): AppMode {
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc"> {
	return appMode === "json" ? "json" : "text";
}

function isPlainRuntimeMetadataCommand(parsed: Args): boolean {
	return !parsed.print && parsed.mode === undefined && (parsed.help === true || parsed.listModels !== undefined);
}

async function runAuthLoginCommand(args: string[]): Promise<number> {
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());
	const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, signal: AbortSignal.timeout(15_000) });

	const controller = new AbortController();
	const interrupt = () => controller.abort();
	process.on("SIGINT", interrupt);
	try {
		return await runAuthLogin(args, {
			modelRuntime,
			terminal: createProcessLoginTerminal(interrupt),
			agentDir,
			cwd,
			getDeviceId: () => settingsManager.getOrCreateDeviceId(),
			signal: controller.signal,
		});
	} finally {
		process.off("SIGINT", interrupt);
	}
}

async function runAuthLogoutCommand(args: string[]): Promise<number> {
	const signal = AbortSignal.timeout(15_000);
	const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, signal });
	return runAuthLogout(args, {
		modelRuntime,
		terminal: { write: (line) => console.log(line), error: (line) => console.error(line) },
		signal,
	});
}

async function runAuthCommand(args: string[]): Promise<boolean> {
	if (isAuthCommandHelp(args)) {
		printAuthCommandHelp();
		return true;
	}
	if (args[0] === "auth" && args[1] === "login") {
		// main() already applied --offline.
		process.exitCode = await runAuthLoginCommand(args.slice(2).filter((arg) => arg !== "--offline"));
		return true;
	}
	if (args[0] === "auth" && args[1] === "logout") {
		process.exitCode = await runAuthLogoutCommand(args.slice(2).filter((arg) => arg !== "--offline"));
		return true;
	}

	let command: AuthCommand | undefined;
	try {
		command = parseAuthCommand(args);
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to parse auth command";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
	if (!command) return false;

	const parsed = parseArgs(command.args);
	if (parsed.unknownFlags.size > 0) {
		const option = parsed.unknownFlags.keys().next().value;
		console.error(chalk.red(`Unknown option --${option} for "${getAuthCommandName(command.kind)}".`));
		console.error(chalk.dim(`Use "${APP_NAME} --help" or "${getAuthCommandUsage(command.kind)}".`));
		process.exitCode = 1;
		return true;
	}
	try {
		if (parsed.diagnostics.length > 0) {
			throw new AuthCommandError(parsed.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
		}
		if (command.kind !== "check") {
			const signal = AbortSignal.timeout(15_000);
			const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false, signal });
			const credential = await resolveCredentialForPrint(
				parsed,
				modelRuntime,
				command.kind,
				command.minExpiryMs,
				signal,
			);
			process.stdout.write(`${credential}\n`);
			return true;
		}

		const requestedAuth = validateAuthCommandArgs(parsed, command.kind);
		let result: AuthCheckResult;
		let credential: string | undefined;
		try {
			const credentials = command.noRefresh ? new ReadOnlyAuthStorage() : AuthStorage.create();
			const modelRuntime = await createAuthCheckModelRuntime(credentials);
			result = await checkProviderAuth(parsed, modelRuntime, { refresh: !command.noRefresh });
			if (command.credentials && result.status === "ready") {
				credential = await getProviderCredential(result.provider, modelRuntime, credentials, {
					refresh: !command.noRefresh,
				});
				if (!credential) {
					result = { status: "not_ready", provider: result.provider, reason: "credential_not_available" };
				}
			}
		} catch {
			result = {
				status: "invalid",
				provider: requestedAuth.provider ?? requestedAuth.model!,
				reason: "invalid_state",
			};
		}
		const output = command.json
			? JSON.stringify({ ...result, ...(credential ? { credentials: credential } : {}) })
			: (credential ?? result.status);
		process.stdout.write(`${output}\n`);
		process.exitCode = result.status === "ready" ? 0 : result.status === "not_ready" ? 1 : 2;
	} catch (error) {
		const message = error instanceof AuthCommandError ? error.message : "Failed to resolve credential";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = command.kind === "check" ? 2 : 1;
	}
	return true;
}

async function prepareInitialMessage(
	parsed: Args,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	// AgentSession resizes these after extension hooks select the request model.
	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages: false });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Result from resolving a session argument */
type ResolvedSession =
	| { type: "path"; path: string } // Direct file path
	| { type: "local"; path: string } // Found in current project
	| { type: "global"; path: string; cwd: string } // Found in different project
	| { type: "not_found"; arg: string }; // Not found anywhere

/**
 * Resolve a session argument to a file path.
 * If it looks like a path, use as-is. Otherwise try to match as session ID prefix.
 */
function findLocalSessionByExactId(
	sessionId: string,
	cwd: string,
	sessionDir?: string,
): { type: "local"; path: string } | undefined {
	const path = SessionManager.findById(cwd, sessionId, sessionDir);
	return path ? { type: "local", path } : undefined;
}

async function resolveSessionPath(sessionArg: string, cwd: string, sessionDir?: string): Promise<ResolvedSession> {
	// If it looks like a file path, resolve it before handing it to the session manager.
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		return { type: "path", path: resolvePath(sessionArg, cwd) };
	}

	// Exact IDs only require reading session headers. Fall back to the full
	// metadata listing for prefix matches.
	const exactLocalMatch = findLocalSessionByExactId(sessionArg, cwd, sessionDir);
	if (exactLocalMatch) {
		return exactLocalMatch;
	}

	const localSessions = await SessionManager.list(cwd, sessionDir);
	const localMatch = localSessions.find((s) => s.id.startsWith(sessionArg));

	if (localMatch) {
		return { type: "local", path: localMatch.path };
	}

	// Try global search across all projects
	const allSessions = await SessionManager.listAll(sessionDir);
	const globalMatch =
		allSessions.find((s) => s.id === sessionArg) ?? allSessions.find((s) => s.id.startsWith(sessionArg));

	if (globalMatch) {
		return { type: "global", path: globalMatch.path, cwd: globalMatch.cwd };
	}

	// Not found anywhere
	return { type: "not_found", arg: sessionArg };
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function validateResumeNameFlags(parsed: Args): void {
	if (parsed.resumeName === undefined) return;

	const conflictingFlags = [
		// An empty value is a given selector too.
		parsed.session !== undefined ? "--session" : undefined,
		parsed.fork !== undefined ? "--fork" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --resume NAME cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

/** The one saved session, in any project, with exactly this name. Exits when there is none or more than one. */
async function selectNamedSession(
	name: string,
	sessionDir: string | undefined,
	hosted: boolean,
): Promise<NamedSessionSelection> {
	const sessions = await SessionManager.listAll(sessionDir);
	// The listing does not validate what it read from the file, and a file without a session ID is no session.
	// A symlink lists one transcript twice.
	const matches = new Map(
		sessions
			.filter((s) => s.name === name && typeof s.id === "string" && s.id)
			.map((s) => [canonicalizePath(s.path), s] as const),
	);
	const [match, ...others] = matches;
	if (match && others.length === 0) return { type: "named", path: match[0], sessionId: match[1].id };
	const attach = hosted ? `, or ${APP_NAME} daemon attach NAME for a running session` : "";
	console.error(
		chalk.red(
			match
				? `Error: More than one session is named '${name}':\n${Array.from(matches, ([path, s]) => `  ${s.id}  ${s.cwd}  ${path}`).join("\n")}`
				: `Error: No session is named '${name}'. Use --resume without a name to pick one${attach}.`,
		),
	);
	process.exit(1);
}

function formatMissingNamedProject(sessionCwd: string): string {
	return `Session project folder does not exist: ${sessionCwd}`;
}

/** The header of the looked-up transcript. Throws unless it is still that session and its project folder exists. */
function assertNamedSession(path: string, sessionId: string) {
	const file = statSync(path, { throwIfNoEntry: false });
	const header =
		canonicalizePath(path) === path && file?.isFile() ? readSessionHeader(path, Number.POSITIVE_INFINITY) : null;
	if (!header || header.id !== sessionId) throw new Error(`Session file changed after lookup: ${path}`);
	if (header.cwd && !statSync(header.cwd, { throwIfNoEntry: false })?.isDirectory()) {
		throw new Error(formatMissingNamedProject(header.cwd));
	}
	return header;
}

function assertNamedSessionOrExit(path: string, sessionId: string): void {
	try {
		assertNamedSession(path, sessionId);
	} catch (error: unknown) {
		console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
		process.exit(1);
	}
}

/** Opening a missing or empty file would create a session, so the open itself requires the looked-up one. */
function openNamedSessionOrExit(path: string, sessionId: string, sessionDir?: string): SessionManager {
	try {
		assertNamedSession(path, sessionId);
		const sessionManager = SessionManager.open(path, sessionDir, undefined, undefined, sessionId);
		// The file can still disappear between the load and its use.
		if (sessionManager.getSessionId() !== sessionId) throw new Error(`Session file changed after lookup: ${path}`);
		return sessionManager;
	} catch (error: unknown) {
		console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
		process.exit(1);
	}
}

function validateSessionIdFlags(parsed: Args): void {
	if (parsed.sessionId === undefined) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --session-id cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}

	try {
		assertValidSessionId(parsed.sessionId);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function openSessionOrExit(path: string, sessionDir?: string): SessionManager {
	try {
		return SessionManager.open(path, sessionDir);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string, sessionId?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir, { id: sessionId });
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

type NewSessionSelection = { type: "create"; sessionId?: string };
type ForkSessionSelection = { type: "fork"; sourcePath: string; sessionId?: string };
type StartupSessionSelection =
	| NewSessionSelection
	| ForkSessionSelection
	| { type: "recent" }
	| { type: "open" | "session"; path: string }
	| NamedSessionSelection;

/** `--resume NAME`: the transcript must still be this session when it is opened. */
type NamedSessionSelection = { type: "named"; path: string; sessionId: string };

type HostedLaunchTarget =
	| (NewSessionSelection & { path?: string })
	| ForkSessionSelection
	| { type: "open"; path: string; sessionId: string };

type SessionLocation = ReturnType<typeof resolveSessionLocation>;

async function selectStartupSession(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
	hosted = false,
): Promise<StartupSessionSelection> {
	if (parsed.fork) {
		if (parsed.sessionId) {
			const existingTarget = findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
			if (existingTarget) {
				console.error(chalk.red(`Session already exists with id '${parsed.sessionId}'`));
				process.exit(1);
			}
		}

		const resolved = await resolveSessionPath(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return { type: "fork", sourcePath: resolved.path, sessionId: parsed.sessionId };

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.session) {
		const resolved = await resolveSessionPath(parsed.session, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return { type: "session", path: resolved.path };

			case "global": {
				if (hosted && resolved.cwd && !existsSync(resolved.cwd)) return { type: "session", path: resolved.path };
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return { type: "fork", sourcePath: resolved.path };
			}

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.resumeName !== undefined) return selectNamedSession(parsed.resumeName, sessionDir, hosted);

	if (parsed.resume) {
		try {
			const selectedPath = await selectSession(
				(onProgress, signal) => SessionManager.list(cwd, sessionDir, onProgress, signal),
				(onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal),
				settingsManager,
			);
			if (!selectedPath) {
				console.log(chalk.dim("No session selected"));
				process.exit(0);
			}
			return { type: "open", path: selectedPath };
		} finally {
			stopThemeWatcher();
		}
	}

	if (parsed.continue) {
		return { type: "recent" };
	}

	if (parsed.sessionId) {
		const existingSession = findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
		if (existingSession) {
			return { type: "open", path: existingSession.path };
		}
		console.error(
			chalk.yellow(
				`Warning: No project session found with id '${parsed.sessionId}'; creating a new session with that id.`,
			),
		);
	}

	return { type: "create", sessionId: parsed.sessionId };
}

function openStartupSession(
	selection: StartupSessionSelection,
	cwd: string,
	sessionDir: string | undefined,
): SessionManager {
	switch (selection.type) {
		case "session":
			return openSessionOrExit(selection.path, sessionDir);
		case "open":
			return SessionManager.open(selection.path, sessionDir);
		case "named":
			return openNamedSessionOrExit(selection.path, selection.sessionId, sessionDir);
		case "fork":
			return forkSessionOrExit(selection.sourcePath, cwd, sessionDir, selection.sessionId);
		case "recent":
			return SessionManager.continueRecent(cwd, sessionDir);
		case "create":
			return SessionManager.create(cwd, sessionDir, { id: selection.sessionId });
	}
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
): Promise<SessionManager> {
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined) {
		return SessionManager.inMemory(cwd, parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined);
	}
	return openStartupSession(await selectStartupSession(parsed, cwd, sessionDir, settingsManager), cwd, sessionDir);
}

function resolveHostedLaunchTarget(
	selection: StartupSessionSelection,
	cwd: string,
	sessionLocation: SessionLocation,
): { cwd: string; target: HostedLaunchTarget } {
	const launchCwd = canonicalizePath(cwd);
	if (selection.type === "create") return { cwd: launchCwd, target: selection };
	if (selection.type === "fork") {
		return { cwd: launchCwd, target: { ...selection, sourcePath: canonicalizePath(selection.sourcePath) } };
	}
	if (selection.type === "named") {
		// Built from the checked header only: reading the file again could turn the open into a create.
		const { path, sessionId } = selection;
		const header = assertNamedSession(path, sessionId);
		return {
			cwd: header.cwd ? canonicalizePath(resolvePath(header.cwd)) : launchCwd,
			target: { type: "open", path, sessionId },
		};
	}
	const selectedPath =
		selection.type === "recent"
			? findMostRecentSession(sessionLocation.path, sessionLocation.layout === "flat" ? cwd : undefined)
			: selection.path;
	if (!selectedPath) return { cwd: launchCwd, target: { type: "create" } };
	const path = canonicalizePath(selectedPath);
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat || (stat.isFile() && stat.size === 0)) return { cwd: launchCwd, target: { type: "create", path } };
	const header = stat.isFile() ? readSessionHeader(path, Number.POSITIVE_INFINITY) : undefined;
	if (!header) throw new Error(`Invalid session file: ${path}`);
	return {
		cwd: typeof header.cwd === "string" && header.cwd ? canonicalizePath(resolvePath(header.cwd)) : launchCwd,
		target: { type: "open", path, sessionId: header.id },
	};
}

function buildSessionOptions(
	parsed: Args,
	{ scopedModels, first }: ReturnType<typeof resolveStartupModelScope>,
	hasExistingSession: boolean,
	modelRuntime: ModelRuntime,
): {
	options: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (parsed.provider && !parsed.model) {
		diagnostics.push({
			type: "error",
			message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
		});
	}
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			cliThinking: parsed.thinking,
			inlineApiKey: Boolean(parsed.apiKey),
			modelRuntime,
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && !hasExistingSession && first) {
		options.model = first.model;
		if (!parsed.thinking && first.thinkingLevel) options.thinkingLevel = first.thinkingLevel;
	}
	if (parsed.thinking) options.thinkingLevel = parsed.thinking;
	if (scopedModels.length > 0) options.scopedModels = scopedModels;

	// API key from CLI - set as a non-persistent runtime override
	// (handled by caller before createAgentSession)

	// Tools
	if (parsed.noTools) {
		options.noTools = "all";
	} else if (parsed.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (parsed.tools) {
		options.tools = [...parsed.tools];
	}
	if (parsed.excludeTools) {
		options.excludeTools = [...parsed.excludeTools];
	}

	return { options, cliThinkingFromModel, diagnostics };
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

export interface MainOptions {
	extensionFactories?: InlineExtension[];
	/** Already consumed by the outer CLI. */
	agentDirFlag?: string;
	/** Executable entry points only: keep locations visible outside the startup async scope. */
	useCliLocationFallback?: boolean;
	/** Executable integration at the native interactive decision, before opening a transcript. */
	interactiveLaunch?: {
		readonly open?: (launch: {
			readonly args: Args;
			readonly input?: LaunchInput;
			readonly cwd: string;
			readonly locations: ResolvedLocations;
			readonly target: HostedLaunchTarget;
			readonly programResumeToken: ReturnType<typeof takeProgramResumeToken>;
			readonly resolveTrust: (
				resident: boolean,
			) => Promise<{ kind: "explicit" | "choice"; trusted: boolean } | undefined>;
			/** Called once the matching window open commits, not on refusal or interruption. */
			readonly onOpened: () => void;
		}) => Promise<void>;
		readonly onPlainOptOut?: (option: string) => void;
	};
}

function getConfigFolderCollisionMessage(cwd: string, agentDir: string): string | undefined {
	const projectDir = getProjectConfigDir(cwd);
	if (projectDir === undefined) return undefined;
	if (!isSameConfigFolder(projectDir, agentDir)) return undefined;
	return `The project configuration folder is also your user agent folder: ${agentDir}. Start in a project folder instead.`;
}

export async function main(cliArgs: string[], options?: MainOptions) {
	resetTimings();
	// First, before anything reads the agent dir, and before subcommands are recognized so the flag works with them.
	// Modules have already loaded at this point: a value they cached from getAgentDir() at load ignores the flag.
	const agentDirArg = applyAgentDirArg(cliArgs);
	if (agentDirArg.kind === "error") {
		console.error(chalk.red(`Error: ${agentDirArg.message}`));
		process.exit(1);
	}
	const args = agentDirArg.args;
	// Taken in every mode, before anything starts a child process: pi reports its own resume command, and
	// shells, editors and extension processes it starts must not replace it or register commands that later
	// run with the user's rights (OSC 7577).
	const programResumeToken = takeProgramResumeToken();
	// Commands and startup selectors can load user-authored themes before runtime creation.
	setThemeJsonValidator(validateThemeJson);
	const extensionFactories = [...builtInExtensions, ...(options?.extensionFactories ?? [])];
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.PI_OFFLINE);
	if (offlineMode) {
		process.env.PI_OFFLINE = "1";
		process.env.PI_SKIP_VERSION_CHECK = "1";
	}

	let cwd: string;
	try {
		cwd = process.cwd();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		console.error(
			chalk.red(
				"Error: The current working directory no longer exists. Change to an existing directory and try again.",
			),
		);
		process.exit(1);
	}
	const parsed = parseArgs(args);
	const locations = resolveLocations({
		agentDir: agentDirArg.agentDir ?? options?.agentDirFlag,
		agentSource: "flag",
		sessionDirFlag: parsed.sessionDir,
		mcpConfigAccess: args[0] === "mcp" && (args[1] === "add" || args[1] === "remove") ? "write" : undefined,
	});
	const bindLocations = options?.useCliLocationFallback ? withCliResolvedLocations : withResolvedLocations;
	return bindLocations(locations, () =>
		runMain(
			args,
			parsed,
			cwd,
			locations,
			extensionFactories,
			programResumeToken,
			offlineMode,
			options?.interactiveLaunch,
		),
	);
}

async function runMain(
	args: string[],
	parsed: Args,
	cwd: string,
	locations: ResolvedLocations,
	extensionFactories: InlineExtension[],
	programResumeToken: ReturnType<typeof takeProgramResumeToken>,
	offlineMode: boolean,
	interactiveLaunch: MainOptions["interactiveLaunch"],
) {
	const agentDir = locations.agent.path;
	const startupFolderMessage = getConfigFolderCollisionMessage(cwd, agentDir);
	if (startupFolderMessage) {
		console.error(chalk.red(`Error: ${startupFolderMessage}`));
		process.exit(1);
	}

	if (await runAuthCommand(args)) {
		return;
	}

	if (process.platform === "win32") {
		cleanupWindowsSelfUpdateQuarantine(getPackageDir());
	}
	cleanupManagedInstall();

	const bootstrapSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	applyHttpProxySettings(bootstrapSettingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher();

	if (await handlePackageCommand(args, { extensionFactories })) {
		const exitCode = process.exitCode ?? 0;
		if (process.platform === "win32" && exitCode === 0 && args[0] === "update") {
			// We normally prefer process.exit(0) for package commands so bad extensions cannot keep
			// one-shot commands alive. On Windows, Node can assert after fetch() if process.exit(0)
			// runs during teardown; let successful `pi update` drain naturally instead.
			// https://github.com/nodejs/node/issues/56645
			return;
		}
		process.exit(exitCode);
		return;
	}

	if (await handleConfigCommand(args, { extensionFactories })) {
		return;
	}

	if (args[0] === "mcp") {
		const { runMcpCommand } = await loadMcpCommand();
		process.exitCode = await runMcpCommand(args.slice(1), { cwd, agentDir });
		return;
	}

	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	time("parseArgs");

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}

	if (parsed.export) {
		let result: string;
		try {
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			result = await exportFromFile(parsed.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	let appMode = resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);
	const shouldTakeOverStdout = appMode !== "interactive" && !isPlainRuntimeMetadataCommand(parsed);
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);
	validateSessionIdFlags(parsed);
	validateResumeNameFlags(parsed);

	// Do not migrate files in a shared agent folder or project checkout on startup.
	const trustStore = new ProjectTrustStore(agentDir);
	const startupSettingsManager = bootstrapSettingsManager;

	// Experimental first-time setup: analytics opt-in.
	// Runs before any runtime services are created so the chosen settings apply everywhere.
	if (appMode === "interactive" && !parsed.help && parsed.listModels === undefined && shouldRunFirstTimeSetup()) {
		await showFirstTimeSetup(startupSettingsManager);
		time("firstTimeSetup");
	}

	function applyStartupTheme() {
		if (appMode === "interactive" && parsed.useTheme !== undefined) {
			startupSettingsManager.applyOverrides({ theme: parsed.useTheme });
		}
	}
	applyStartupTheme();

	const trustPromptMode: AppMode = parsed.help || parsed.listModels !== undefined ? "print" : appMode;
	const projectTrustByCwd = new Map<string, boolean>();
	const startupTrustDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
	function decideTrust(
		cwd: string,
		extensionsResult: LoadExtensionsResult,
		context: ProjectTrustContext,
		diagnostics: AgentSessionRuntimeDiagnostic[],
		onRemember?: (updates: ProjectTrustUpdate[]) => void,
	) {
		return resolveProjectTrusted({
			cwd,
			trustStore,
			onRemember,
			extensionsResult,
			projectTrustContext: context,
			defaultProjectTrust: startupSettingsManager.getDefaultProjectTrust(),
			onExtensionError: (message) => diagnostics.push({ type: "warning", message }),
		});
	}
	const packageCommandOutput = appMode === "interactive" ? "capture" : "inherit";
	let announcePackageInstalls = packageCommandOutput === "capture";
	const resourceLoaderOptions = {
		packageCommandOutput,
		onPackageProgress: (event: ProgressEvent) => {
			if (announcePackageInstalls && event.type === "start" && event.message) {
				console.error(chalk.dim(event.message));
			}
		},
		additionalExtensionPaths: resolveCliPaths(cwd, parsed.extensions),
		additionalSkillPaths: resolveCliPaths(cwd, parsed.skills),
		additionalPromptTemplatePaths: resolveCliPaths(cwd, parsed.promptTemplates),
		additionalThemePaths: resolveCliPaths(cwd, parsed.themes),
		noExtensions: parsed.noExtensions,
		disabledBuiltinExtensions: parsed.noMcp ? ["mcp"] : undefined,
		noSkills: parsed.noSkills,
		noPromptTemplates: parsed.noPromptTemplates,
		noThemes: parsed.noThemes,
		noContextFiles: parsed.noContextFiles,
		systemPrompt: parsed.systemPrompt,
		appendSystemPrompt: parsed.appendSystemPrompt,
		extensionFactories,
	} satisfies Omit<DefaultResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager">;

	function loadStartupTrustExtensions(cwd: string, settingsManager: SettingsManager, eventBus: EventBus) {
		return new DefaultResourceLoader({
			...resourceLoaderOptions,
			eventBus,
			cwd,
			agentDir,
			settingsManager,
		}).loadProjectTrustExtensions();
	}

	// Select the transcript after native trust, but defer project resource loading until the target cwd is known.
	let startupTrust: { extensions: LoadExtensionsResult; eventBus: EventBus; trusted: boolean } | undefined;
	let startupTrustUpdates: ProjectTrustUpdate[] | undefined;
	let startupTrusted = parsed.projectTrustOverride;
	if (
		locations.sessionRoot.layout !== "flat" &&
		!parsed.noSession &&
		!parsed.help &&
		parsed.listModels === undefined &&
		startupTrusted !== false &&
		startupSettingsManager.hasProjectSessionDir()
	) {
		if (startupTrusted === undefined) {
			const eventBus = createEventBus();
			const extensions = await loadStartupTrustExtensions(cwd, startupSettingsManager, eventBus);
			applyStartupTheme();
			startupTrusted = await decideTrust(
				cwd,
				extensions,
				createProjectTrustContext({
					cwd,
					mode: trustPromptMode,
					settingsManager: startupSettingsManager,
					hasUI: trustPromptMode === "interactive",
				}),
				startupTrustDiagnostics,
				(updates) => {
					startupTrustUpdates = updates;
				},
			);
			startupTrust = { extensions, eventBus, trusted: startupTrusted };
			projectTrustByCwd.set(cwd, startupTrusted);
		}
		if (startupTrusted) {
			startupSettingsManager.setProjectTrusted(true);
			await startupSettingsManager.reload();
			applyStartupTheme();
		}
	}
	const startupSettingsDiagnostics = [
		...startupTrustDiagnostics,
		...collectSettingsDiagnostics(startupSettingsManager),
	];
	if (
		locations.files.settings.source === "default" &&
		Object.hasOwn(startupSettingsManager.getGlobalSettings(), "sessionDir")
	) {
		startupSettingsDiagnostics.push({
			type: "warning",
			message: `Ignoring sessionDir in ${locations.files.settings.path}. Use --session-dir, ${ENV_SESSION_DIR}, or sessionDir in a file selected with ${ENV_PREFIX}_SETTINGS_FILE.`,
		});
	}
	const sessionLocation = resolveSessionLocation(
		locations,
		cwd,
		startupSettingsManager.getProjectSettings().sessionDir,
	);
	const launch =
		appMode === "interactive" &&
		!parsed.help &&
		parsed.listModels === undefined &&
		!parsed.noSession &&
		parsed.diagnostics.length === 0 &&
		!isTruthyEnvFlag(process.env.PI_STARTUP_BENCHMARK)
			? interactiveLaunch
			: undefined;
	const plainOptOut =
		parsed.plainOnlyOption ?? (sessionLocation.source === "project settings" ? "project sessionDir" : undefined);
	const sessionDir = sessionLocation.layout === "flat" ? sessionLocation.path : undefined;
	const sameStartupProject = (runtimeCwd: string) => pathsEqual(canonicalizePath(runtimeCwd), canonicalizePath(cwd));
	if (plainOptOut) launch?.onPlainOptOut?.(plainOptOut);
	else if (launch?.open && parsed.unknownFlags.size === 0) {
		if (parsed.name !== undefined && !normalizeSessionName(parsed.name)) {
			console.error(chalk.red("Error: --name requires a non-empty value"));
			process.exit(1);
		}
		const selection = await selectStartupSession(parsed, cwd, sessionDir, startupSettingsManager, true);
		let selected: ReturnType<typeof resolveHostedLaunchTarget>;
		try {
			selected = resolveHostedLaunchTarget(selection, cwd, sessionLocation);
		} catch (error) {
			console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
			process.exit(1);
		}
		// `--resume NAME` never offers a fork; the check before the launch refuses a missing folder.
		if (selection.type !== "named" && selected.target.type === "open" && !existsSync(selected.cwd)) {
			const issue = { sessionCwd: selected.cwd, fallbackCwd: cwd };
			const choice = await showStartupSelector(
				startupSettingsManager,
				formatMissingSessionCwdPrompt(issue),
				getMissingSessionCwdOptions(issue).filter(({ value }) => value !== "continue"),
			);
			if (choice !== "fork") process.exit(0);
			selected = { cwd: canonicalizePath(cwd), target: { type: "fork", sourcePath: selected.target.path } };
		}
		const collision = getConfigFolderCollisionMessage(selected.cwd, agentDir);
		if (collision) throw new Error(collision);
		const reuseStartupTrust = sameStartupProject(selected.cwd) ? startupTrust : undefined;
		let remember: ProjectTrustUpdate[] | undefined;
		const files = parsed.fileArgs.length
			? (await processFileArguments(parsed.fileArgs, { autoResizeImages: false }, cwd)).files
			: [];
		if (selection.type === "named") assertNamedSessionOrExit(selection.path, selection.sessionId);
		// A hosted refusal is terminal: never run the native transcript path after attempting it.
		return await launch.open({
			args: parsed,
			input: files.length || parsed.messages.length ? { files, messages: parsed.messages } : undefined,
			locations,
			programResumeToken,
			...selected,
			async resolveTrust(resident) {
				if (parsed.projectTrustOverride !== undefined)
					return { kind: "explicit", trusted: parsed.projectTrustOverride };
				if (reuseStartupTrust?.trusted !== false && !hasTrustRequiringProjectResources(selected.cwd)) return;
				if (reuseStartupTrust) {
					remember = startupTrustUpdates;
					return { kind: "choice", trusted: reuseStartupTrust.trusted };
				}
				if (resident) return;
				const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
				const extensions = await loadStartupTrustExtensions(
					selected.cwd,
					SettingsManager.create(selected.cwd, agentDir, { projectTrusted: false }),
					createEventBus(),
				);
				const trusted = await decideTrust(
					selected.cwd,
					extensions,
					createProjectTrustContext({
						cwd: selected.cwd,
						mode: "interactive",
						settingsManager: startupSettingsManager,
						hasUI: true,
					}),
					diagnostics,
					(updates) => {
						remember = updates;
					},
				);
				writeDiagnosticsToStderr(diagnostics);
				return { kind: "choice", trusted };
			},
			onOpened() {
				if (remember) trustStore.setMany(remember);
				remember = undefined;
			},
		});
	}
	let sessionManager = await createSessionManager(parsed, cwd, sessionDir, startupSettingsManager);
	const selectedFolderMessage = getConfigFolderCollisionMessage(sessionManager.getCwd(), agentDir);
	if (selectedFolderMessage) {
		console.error(chalk.red(`Error: ${selectedFolderMessage}`));
		process.exit(1);
	}
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		// `--resume NAME` never offers Continue or Fork.
		if (parsed.resumeName !== undefined) {
			console.error(chalk.red(`Error: ${formatMissingNamedProject(missingSessionCwdIssue.sessionCwd)}`));
			process.exit(1);
		}
		if (appMode === "interactive") {
			const sessionFile = missingSessionCwdIssue.sessionFile!;
			const choice = await showStartupSelector(
				startupSettingsManager,
				formatMissingSessionCwdPrompt(missingSessionCwdIssue),
				getMissingSessionCwdOptions(missingSessionCwdIssue),
			);
			switch (choice) {
				case "continue":
					sessionManager = SessionManager.open(sessionFile, sessionDir, cwd);
					break;
				// Fork like `--session <id>` from another project, so the choice sticks without rewriting history (#11060).
				case "fork":
					sessionManager = forkSessionOrExit(sessionFile, cwd, sessionDir);
					break;
				case undefined:
					process.exit(0);
			}
		} else {
			console.error(chalk.red(new MissingSessionCwdError(missingSessionCwdIssue).message));
			process.exit(1);
		}
	}
	if (parsed.name !== undefined) {
		const name = normalizeSessionName(parsed.name);
		if (name === undefined) {
			console.error(chalk.red("Error: --name requires a non-empty value"));
			process.exit(1);
		}
		sessionManager.appendSessionInfo(name);
	}
	time("createSessionManager");

	const sessionCwd = sessionManager.getCwd();
	const autoTrustOnReloadCwd =
		parsed.projectTrustOverride === undefined && !hasTrustRequiringProjectResources(sessionCwd)
			? sessionCwd
			: undefined;
	function takeStartupTrust(runtimeCwd: string) {
		const prepared = startupTrust;
		startupTrust = undefined;
		return sameStartupProject(runtimeCwd) ? prepared : undefined;
	}
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
		projectTrustContext,
	}) => {
		const folderCollisionMessage = getConfigFolderCollisionMessage(cwd, agentDir);
		if (folderCollisionMessage) throw new Error(folderCollisionMessage);
		const isInitialRuntime = sessionStartEvent === undefined;
		const projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const preparedTrust = isInitialRuntime ? takeStartupTrust(cwd) : undefined;
		if (preparedTrust) projectTrustByCwd.set(cwd, preparedTrust.trusted);
		const cachedProjectTrust = preparedTrust?.trusted ?? projectTrustByCwd.get(cwd);
		const hasTrustRequiringResources = hasTrustRequiringProjectResources(cwd);
		const shouldResolveProjectTrust =
			parsed.projectTrustOverride === undefined && cachedProjectTrust === undefined && hasTrustRequiringResources;
		const projectTrusted = shouldResolveProjectTrust
			? false
			: (cachedProjectTrust ?? parsed.projectTrustOverride ?? trustStore.get(cwd) ?? !hasTrustRequiringResources);
		const runtimeSettingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager: runtimeSettingsManager,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderReloadOptions: shouldResolveProjectTrust
				? {
						resolveProjectTrust: async ({ extensionsResult }) => {
							const trusted = await decideTrust(
								cwd,
								extensionsResult,
								projectTrustContext ??
									createProjectTrustContext({
										cwd,
										mode: isInitialRuntime ? trustPromptMode : appMode,
										settingsManager: startupSettingsManager,
										hasUI: isInitialRuntime && trustPromptMode === "interactive",
									}),
								projectTrustDiagnostics,
							);
							projectTrustByCwd.set(cwd, trusted);
							return trusted;
						},
					}
				: { preTrustExtensions: preparedTrust?.extensions },
			resourceLoaderOptions: {
				...resourceLoaderOptions,
				eventBus: preparedTrust?.eventBus,
			},
		});
		const { settingsManager, modelRuntime, resourceLoader } = services;
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [
			...projectTrustDiagnostics,
			...services.diagnostics,
			...collectSettingsDiagnostics(settingsManager),
			...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
				type: "error" as const,
				message: `Failed to load extension "${path}": ${error}`,
			})),
			...(resourceLoader.getExtensions().warnings ?? []).map(({ path, warning }) => ({
				type: "warning" as const,
				message: `Extension package "${path}": ${warning}`,
			})),
		];

		const modelPatterns = parsed.models ?? settingsManager.getEnabledModels();
		const available = modelPatterns?.length
			? await modelRuntime.getAvailable(undefined, { signal: AbortSignal.timeout(15_000) })
			: [];
		const modelScope = resolveStartupModelScope(modelPatterns, available, modelRuntime, settingsManager);
		// Returned as diagnostics instead of printed: this factory runs again on /new, /resume and /fork,
		// while the interactive TUI draws on the terminal (#11264).
		diagnostics.push(...modelScope.diagnostics);
		const {
			options: sessionOptions,
			cliThinkingFromModel,
			diagnostics: sessionOptionDiagnostics,
		} = buildSessionOptions(
			parsed,
			modelScope,
			sessionManager.buildSessionContext().messages.length > 0,
			modelRuntime,
		);
		diagnostics.push(...sessionOptionDiagnostics);

		if (parsed.apiKey) {
			if (!sessionOptions.model) {
				diagnostics.push({
					type: "error",
					message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
				});
			} else {
				await modelRuntime.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
			}
		}

		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			model: sessionOptions.model,
			thinkingLevel: sessionOptions.thinkingLevel,
			scopedModels: sessionOptions.scopedModels,
			tools: sessionOptions.tools,
			excludeTools: sessionOptions.excludeTools,
			noTools: sessionOptions.noTools,
			customTools: sessionOptions.customTools,
		});
		const cliThinkingOverride = parsed.thinking !== undefined || cliThinkingFromModel;
		if (created.session.model && cliThinkingOverride) {
			created.session.setThinkingLevel(created.session.thinkingLevel);
		}
		// "Could not restore model x/y. Using a/b." is set again on /resume and /fork. As a diagnostic, every
		// mode reports it at startup and after each replacement. Without any model, the message is login
		// guidance instead: interactive mode shows it at startup, the other modes exit with it below.
		if (created.modelFallbackMessage && created.session.model) {
			diagnostics.push({ type: "warning", message: created.modelFallbackMessage });
		}

		return {
			...created,
			services,
			diagnostics,
		};
	};
	time("createRuntime");
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: sessionManager.getCwd(),
		agentDir,
		sessionManager,
	});
	time("createAgentSessionRuntime");
	const { services, session, modelFallbackMessage } = runtime;
	const { settingsManager, modelRuntime, resourceLoader } = services;
	setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());
	applyHttpProxySettings(settingsManager.getGlobalSettings().httpProxy);
	configureHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());

	// Taking them marks them reported, so the modes do not report them again after a session replacement.
	const startupDiagnostics = deduplicateDiagnostics([
		...startupSettingsDiagnostics,
		...runtime.takeUnreportedDiagnostics(),
	]);
	const hasRuntimeErrors = runtime.diagnostics.some((diagnostic) => diagnostic.type === "error");
	// Unknown long options keep the native path. Announce only those it actually recognized.
	if (launch?.onPlainOptOut && !plainOptOut && !hasRuntimeErrors && parsed.unknownFlags.size > 0) {
		launch.onPlainOptOut(`--${parsed.unknownFlags.keys().next().value}`);
	}

	if (parsed.help) {
		writeDiagnosticsToStderr(startupDiagnostics);
		const extensionFlags = resourceLoader
			.getExtensions()
			.extensions.flatMap((extension) => Array.from(extension.flags.values()));
		printHelp(extensionFlags);
		process.exit(0);
	}

	if (parsed.listModels !== undefined) {
		writeDiagnosticsToStderr(startupDiagnostics);
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await listModels(modelRuntime, searchPattern, AbortSignal.timeout(15_000));
		process.exit(0);
	}

	// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC
	let stdinContent: string | undefined;
	if (appMode !== "rpc") {
		stdinContent = await readPipedStdin();
		if (stdinContent !== undefined && appMode === "interactive") {
			appMode = "print";
		}
	}
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(parsed, stdinContent);
	time("prepareInitialMessage");
	initTheme(settingsManager.getTheme(), appMode === "interactive");
	time("initTheme");

	time("resolveModelScope");
	if (appMode !== "interactive" || hasRuntimeErrors) {
		writeDiagnosticsToStderr(startupDiagnostics);
	}
	if (hasRuntimeErrors) {
		if (runtime.diagnostics.some((diagnostic) => diagnostic.message.includes("Failed to load extension"))) {
			console.error(chalk.yellow(EXTENSION_LOAD_FAILURE_HINT));
		}
		process.exit(1);
	}
	time("createAgentSession");

	if (appMode !== "interactive" && !session.model) {
		console.error(chalk.red(formatNoModelsAvailableMessage()));
		process.exit(1);
	}

	const startupBenchmark = isTruthyEnvFlag(process.env.PI_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: PI_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}

	// Remember only after the initial session opened and passed the startup refusal checks.
	if (startupTrustUpdates && sameStartupProject(sessionCwd)) trustStore.setMany(startupTrustUpdates);

	// RPC refreshes catalogs here in the background; interactive mode starts its refresh after TUI initialization.
	if (!offlineMode && appMode === "rpc") {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 15_000);
		void modelRuntime
			.refresh({ signal: controller.signal })
			.catch(() => {})
			.finally(() => clearTimeout(timeout));
	}

	if (appMode === "rpc") {
		printTimings();
		await runRpcMode(runtime);
	} else if (appMode === "interactive") {
		announcePackageInstalls = false;
		const interactiveMode = new InteractiveMode(runtime, {
			startupDiagnostics,
			// A fallback to another model is already in startupDiagnostics.
			modelFallbackMessage: session.model ? undefined : modelFallbackMessage,
			autoTrustOnReloadCwd,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
			tuiMode: parsed.tuiMode,
			initialThemeSetting: parsed.useTheme,
			programResumeToken,
			programResumeFlags: parsed.resumeFlags,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			// Give the TUI's stdin handler a brief chance to consume terminal query replies
			// (Kitty keyboard protocol, device attributes, cell size) before restoring the terminal.
			await new Promise((resolve) => setTimeout(resolve, 150));
			interactiveMode.stop();
			await runtime.dispose();
			stopThemeWatcher();
			printTimings();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const exitCode = await runPrintMode(runtime, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}
}
