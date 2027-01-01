/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { type Api, type ImageContent, type Model, modelsAreEqual } from "@earendil-works/pi-ai";
import { registerBuiltinMcpOAuthProviders } from "@earendil-works/pi-ai/mcp";
import { ProcessTerminal, setKeybindings, TUI } from "@earendil-works/pi-tui";
import chalk from "chalk";
import { type Args, type Mode, parseArgs } from "./cli/args.js";
import { formatTopLevelHelp } from "./cli/command-registry.js";
import {
	ensureInteractiveDaemonRunning,
	formatDaemonNotStoppedMessage,
	formatStopDaemonCommand,
	isDaemonSessionSummary,
	listActiveDaemonSessionSummaries,
	probeRunningDaemonSessions,
	StaleDaemonError,
	shutdownDaemonAndWait,
} from "./cli/daemon-launch.js";
import {
	confirmDaemonSessionLoss,
	type DaemonSessionLossCopy,
	mayLoseSessionWork,
	pluralizeSessions,
} from "./cli/daemon-stop-confirm.js";
import { processFileArguments } from "./cli/file-processor.js";
import { buildInitialMessage } from "./cli/initial-message.js";
import { listModels } from "./cli/list-models.js";
import { installOwnedSessionRecoveryTracking, isOwnedSessionWorkerProcess } from "./cli/owned-session-worker.js";
import { handlePublicCommand } from "./cli/public-command.js";
import { repositoryDaemon } from "./cli/repository-daemon.js";
import {
	looksLikeSessionPath,
	resolveSessionPath,
	SessionSelectorError,
	SessionSelectorNotFoundError,
} from "./cli/session-resolver.js";
import { DAEMON_EXIT_WHEN_IDLE_ENV } from "./cli/subprocess-launch.js";
import { APP_NAME, expandTildePath, getAgentDir, getSessionDirEnvOverride, VERSION } from "./config.js";
import {
	type AgentExecutionMode,
	type AgentSessionRuntimeConfig,
	mergeAgentSessionRuntimeConfig,
	mergeAutonomousConfig,
} from "./core/agent-session-config.js";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
	type ModelOnReplacement,
} from "./core/agent-session-runtime.js";
import {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.js";
import { formatNoModelsAvailableMessage, hasResolvedModel } from "./core/auth-guidance.js";
import { AuthStorage } from "./core/auth-storage.js";
import { exportFromFile } from "./core/export-html/index.js";
import type { ExtensionFactory } from "./core/extensions/types.js";
import { KeybindingsManager } from "./core/keybindings.js";
import { installFileLogSink, setLogContext } from "./core/logging.js";
import type { ModelRegistry } from "./core/model-registry.js";
import {
	cliModelProviderPrefix,
	findCliProvider,
	findInitialModel,
	resolveCliModel,
	resolveModelScope,
	type ScopedModel,
	SESSION_MODEL_RESTORE_READINESS_TIMEOUT_MS,
} from "./core/model-resolver.js";
import { restoreStdout, takeOverStdout } from "./core/output-guard.js";
import { PRIME_INFERENCE_PROVIDER_ID } from "./core/prime-inference-auth.js";
import type { CreateAgentSessionOptions } from "./core/sdk.js";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	MissingSessionCwdError,
	type SessionCwdIssue,
} from "./core/session-cwd.js";
import { canonicalSessionPath, SessionAlreadyActiveError } from "./core/session-lease.js";
import {
	findMostRecentSessionForCwd,
	getDefaultSessionDir,
	loadEntriesFromFile,
	SessionManager,
} from "./core/session-manager.js";
import { SettingsManager } from "./core/settings-manager.js";
import { isTelemetryEnabled } from "./core/telemetry.js";
import { printTimings, resetTimings, time } from "./core/timings.js";
import { runMigrations, showDeprecationWarnings } from "./migrations.js";
import { assertOnlySessionFile, SessionCopyError } from "./modes/daemon/cotal/mesh-shared.js";
import { isDaemonCatalogProcess, runDaemonCatalogProcess } from "./modes/daemon/daemon-catalog-process.js";
import {
	DaemonSessionCreateError,
	deserializeDaemonCreateError,
	deserializeDaemonError,
} from "./modes/daemon/daemon-errors.js";
import { collectDaemonClientEnv, collectDaemonLaunchEnv, type DaemonResponse } from "./modes/daemon/daemon-protocol.js";
import {
	DAEMON_WORKER_ACTIVE_SESSION_ID_ENV,
	daemonWorkerInstanceId,
	isDaemonWorkerProcess,
	requireDaemonWorkerAuthenticationToken,
	waitForDaemonWorkerStartupGate,
} from "./modes/daemon/daemon-worker-protocol.js";
import {
	type AgentConnection,
	type AgentsViewRestart,
	type AgentsViewScopeKey,
	ClientPromptStashStore,
	createInteractiveModeLocalSessionHost,
	createInteractiveModeUiServicesFromServices,
	DaemonAgentConnection,
	DaemonCapabilityUnavailableError,
	DaemonClient,
	defaultDaemonSocketPath,
	InProcessAgentConnection,
	InteractiveMode,
	normalizeSocketPath,
	resolveAttachModelFallbackMessage,
	runAcpMode,
	runAcpModeWithConnection,
	runAgentsViewMode,
	runDaemonMode,
	runDaemonSupervisorMode,
	runPrintMode,
	runPrintModeWithConnection,
	runRpcMode,
	runRpcModeWithConnection,
	type SessionSummary,
} from "./modes/index.js";
import { ExtensionSelectorComponent } from "./modes/interactive/components/extension-selector.js";
import { shouldRunOnboarding } from "./modes/interactive/onboarding.js";
import { initTheme, preloadCodeHighlighter, stopThemeWatcher } from "./modes/interactive/theme/theme.js";
import { handleConfigCommand } from "./package-manager-cli.js";
import { isLocalPath } from "./utils/paths.js";
import { readPipedStdin } from "./utils/piped-stdin.js";

function collectSettingsDiagnostics(
	settingsManager: SettingsManager,
	context: string,
): AgentSessionRuntimeDiagnostic[] {
	return settingsManager.drainErrors().map(({ scope, error }) => ({
		type: "warning",
		message: `(${context}, ${scope} settings) ${error.message}`,
	}));
}

function reportDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

export type ClientMode = AgentExecutionMode;
/** Compatibility view of the CLI's internal daemon process entrypoint. */
export type AppMode = ClientMode | "daemon";

export function shouldRejectNonInteractiveAttach(attachAgent: string | undefined, appMode: AppMode): boolean {
	return attachAgent !== undefined && appMode !== "interactive";
}

export function shouldRejectNonInteractiveBareResume(resume: true | string | undefined, appMode: AppMode): boolean {
	return resume === true && appMode !== "interactive";
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean): AppMode {
	if (parsed.mode === "daemon") {
		return "daemon";
	}
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "acp") {
		return "acp";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc" | "acp" | "daemon"> {
	return appMode === "json" ? "json" : "text";
}

export function isClientOwnedDaemonSession(appMode: AppMode, noSession?: boolean): boolean {
	return appMode !== "acp" || noSession === true;
}

// `prime-agent agents` opens the agents view directly.
export function parseAgentsViewCommand(args: string[]): { explicitAgentsView: boolean; args: string[] } {
	if (args[0] === "agents") {
		return { explicitAgentsView: true, args: args.slice(1) };
	}
	return { explicitAgentsView: false, args };
}

export interface DaemonClientStartupDecision {
	appMode: AppMode;
	startupBenchmark: boolean;
	noSession?: boolean;
	help?: boolean;
	listModels?: string | true;
}

export function shouldUseDaemonClient(options: DaemonClientStartupDecision): boolean {
	return (
		options.appMode !== "daemon" && !options.startupBenchmark && !options.help && options.listModels === undefined
	);
}

export function shouldUseDaemonClientRuntime(
	options: DaemonClientStartupDecision & {
		ownedSessionWorker?: boolean;
		hasProcessLocalExtensionFactories?: boolean;
	},
): boolean {
	return shouldUseDaemonClient(options) && !options.ownedSessionWorker && !options.hasProcessLocalExtensionFactories;
}

export function shouldEnsureInteractiveDaemonForStartup(
	useDaemonInteractive: boolean,
	attachAgent: string | undefined,
): boolean {
	return useDaemonInteractive && attachAgent === undefined;
}

export interface AgentsViewStartupDecision {
	useDaemonInteractive: boolean;
	needsOnboarding: boolean;
	explicitAgentsView?: boolean;
	resume?: true | string;
	continue?: boolean;
	fork?: string;
}

export function shouldOpenAgentsViewForDaemonInteractive(options: AgentsViewStartupDecision): boolean {
	const bareResume = options.resume === true;
	const requestsAgentsView = bareResume || (options.explicitAgentsView && !options.needsOnboarding);
	return (
		options.useDaemonInteractive &&
		// A selector, continuation, or fork must open its target directly rather than the agents view.
		!!requestsAgentsView &&
		typeof options.resume !== "string" &&
		!options.continue &&
		!options.fork
	);
}

export interface DaemonInteractiveSessionManagerDecision {
	resume?: true | string;
	continue?: boolean;
	fork?: string;
	hasActiveDaemonSession?: boolean;
}

export function shouldUseEphemeralSessionManagerForDaemonInteractive(
	options: DaemonInteractiveSessionManagerDecision,
): boolean {
	return (
		!options.hasActiveDaemonSession &&
		(options.resume === undefined || options.resume === true) &&
		!options.continue &&
		!options.fork
	);
}

export interface DaemonActiveSessionLookupDecision {
	useDaemonInteractive: boolean;
	resumeSelector?: string;
	explicitAttach?: boolean;
}

export function shouldEnsureDaemonBeforeActiveSessionLookup(options: DaemonActiveSessionLookupDecision): boolean {
	return (
		options.useDaemonInteractive &&
		options.resumeSelector !== undefined &&
		(options.explicitAttach || !looksLikeSessionPath(options.resumeSelector))
	);
}

interface ActiveDaemonSessionSummaryLookupOptions {
	fallbackOnError?: boolean;
}

async function findActiveDaemonSessionSummaryForInteractiveStartup(
	socketPath: string,
	selector: string,
	options: ActiveDaemonSessionSummaryLookupOptions = {},
): Promise<SessionSummary | undefined> {
	try {
		return await findActiveDaemonSessionSummary(socketPath, selector);
	} catch (error) {
		if (options.fallbackOnError === false) {
			throw error;
		}
		return undefined;
	}
}

async function prepareInitialMessage(
	parsed: Args,
	autoResizeImages: boolean,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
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

// Only busy sessions (streaming, compacting, or pending messages) lose work;
// idle loaded sessions reload from disk on the fresh daemon.
const startupSessionLossCopy = (socketPath: string): DaemonSessionLossCopy => ({
	busyDetail(count) {
		const { noun, pronoun } = pluralizeSessions(count);
		return `A background service from a different Prime Agent version is running with ${count} busy ${noun}. Stopping it will terminate ${pronoun}.`;
	},
	unlistableDetail:
		"A background service from a different Prime Agent version is running and may have active sessions. Stopping it may terminate active sessions.",
	question: "Stop it and continue?",
	nonTtyHint: `To stop only this service, run:\n${formatStopDaemonCommand(socketPath)}\nThe command does not ask first and interrupts any active work. Then retry.`,
});

// The promise to keep after awaiting readiness. Wrapped in an object so it
// survives `await` (which would otherwise flatten a returned Promise to void).
type DaemonReadyResult = { ready: Promise<void> | undefined };

// A stale-version daemon couldn't be taken over automatically (busy or stuck).
// Offer to stop it (default No) and start a fresh daemon, or exit. Returns the
// fresh ready promise so callers stop re-handling the original rejection.
async function takeOverStaleDaemonOrExit(socketPath: string): Promise<DaemonReadyResult> {
	const probe = await probeRunningDaemonSessions(socketPath, { checkUnlistedWork: true });
	// Stop the daemon here only with the user's consent. Without a question to ask,
	// startup checks the daemon again and replaces it only when it is idle.
	if (mayLoseSessionWork(probe)) {
		const confirmed = await confirmDaemonSessionLoss(probe, {
			force: false,
			copy: startupSessionLossCopy(socketPath),
		});
		if (!confirmed) {
			// Non-TTY already printed the reason; at a TTY the user declined.
			if (process.stdin.isTTY) {
				console.error(chalk.dim("Cancelled."));
			}
			process.exit(1);
		}
		if (!(await shutdownDaemonAndWait(socketPath))) {
			console.error(chalk.red(formatDaemonNotStoppedMessage(socketPath)));
			process.exit(1);
		}
	}
	const ready = ensureInteractiveDaemonRunning(socketPath);
	try {
		await ready;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Could not start the background service: ${message}`));
		process.exit(1);
	}
	return { ready };
}

// Resolves the daemon-ready promise, returning the promise to keep (the same
// one on success, or the fresh one from a stale-daemon takeover) so repeat
// calls don't re-handle the original rejection.
async function awaitDaemonReady(daemonReady: Promise<void> | undefined): Promise<DaemonReadyResult> {
	if (!daemonReady) {
		return { ready: daemonReady };
	}
	try {
		await daemonReady;
		return { ready: daemonReady };
	} catch (error) {
		if (error instanceof StaleDaemonError) {
			return takeOverStaleDaemonOrExit(error.socketPath);
		}
		throw error;
	}
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function getResumeSelector(parsed: Pick<Args, "resume">): string | undefined {
	return typeof parsed.resume === "string" ? parsed.resume : undefined;
}

function readSessionManager(path: string, sessionDir?: string, cwdOverride?: string): SessionManager {
	const entries = loadEntriesFromFile(path);
	const header = entries.find((entry) => entry.type === "session");
	const manager = SessionManager.inMemory(
		cwdOverride ?? header?.cwd ?? process.cwd(),
		sessionDir ?? dirname(resolve(path)),
	);
	manager.setSessionFile(path, entries);
	return manager;
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	readOnly = false,
	meshRoot?: string,
): Promise<SessionManager> {
	const explicitCwdOverride = parsed.cwd ? cwd : undefined;
	// The lease is taken later, so two direct runs that start at once can still open a file and its copy.
	const openOnly = (path: string, dir: string | undefined, cwdOverride: string | undefined) => {
		if (existsSync(path)) assertOnlySessionFile(path, getAgentDir(), meshRoot, () => undefined);
		return SessionManager.open(path, dir, cwdOverride);
	};

	if (parsed.noSession) {
		return SessionManager.inMemory();
	}

	if (parsed.fork) {
		const resolved = await resolveSessionPath(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSessionOrExit(resolved.path, cwd, sessionDir);
		}
	}

	const resumeSelector = getResumeSelector(parsed);
	if (resumeSelector) {
		const resolved = await resolveSessionPath(resumeSelector, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return readOnly
					? readSessionManager(resolved.path, sessionDir, explicitCwdOverride)
					: openOnly(resolved.path, sessionDir, explicitCwdOverride);

			case "global": {
				if (!process.stdin.isTTY) {
					// The fork confirm reads stdin; without a TTY it would hang boot forever.
					console.error(
						chalk.red(
							`Error: session ${resumeSelector} belongs to a different project (${resolved.cwd}). Pass --fork ${resumeSelector} to use it here, or run from that project's directory.`,
						),
					);
					process.exit(1);
				}
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return forkSessionOrExit(resolved.path, cwd, sessionDir);
			}
		}
	}

	if (parsed.continue) {
		const dir = sessionDir ?? getDefaultSessionDir(cwd);
		const path = findMostRecentSessionForCwd(dir, cwd);
		if (readOnly) return path ? readSessionManager(path, dir, cwd) : SessionManager.inMemory(cwd, dir);
		// Opens the checked file: a second scan could find another one.
		return path ? openOnly(path, dir, cwd) : SessionManager.create(cwd, dir);
	}

	return readOnly ? SessionManager.inMemory(cwd, sessionDir) : SessionManager.create(cwd, sessionDir);
}

class StartupModelError extends Error {}

function exitOnStartupModelError(error: unknown): never {
	if (error instanceof StartupModelError) {
		console.error(chalk.red(`Error: ${error.message}`));
		process.exit(1);
	}
	throw error;
}

async function buildSessionOptions(
	config: AgentSessionRuntimeConfig,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	modelRegistry: ModelRegistry,
	settingsManager: SettingsManager,
	modelLookup: { savedModel: boolean; replacement?: ModelOnReplacement },
): Promise<{
	options: CreateAgentSessionOptions;
	/** Whether --model was given and found; a fallback model does not count. */
	cliModelResolved: boolean;
	cliThinkingFromModel: boolean;
	modelFallback: "saved" | "replacement" | undefined;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}> {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliModelResolved = false;
	let cliThinkingFromModel = false;
	let modelFallback: "saved" | "replacement" | undefined;

	if (config.model) {
		const selection = { cliProvider: config.provider, cliModel: config.model, modelRegistry };
		const prefix = cliModelProviderPrefix(config.provider, config.model);
		const prefixProvider = prefix ? findCliProvider(modelRegistry, prefix) : undefined;
		let discoveryProvider =
			prefixProvider && modelRegistry.hasModelDiscovery(prefixProvider) ? prefixProvider : undefined;
		if (discoveryProvider) await modelRegistry.refreshModelDiscovery(discoveryProvider);
		let resolved = resolveCliModel(selection);
		if (!discoveryProvider && resolved.model && modelRegistry.hasModelDiscovery(resolved.model.provider)) {
			discoveryProvider = resolved.model.provider;
			await modelRegistry.refreshModelDiscovery(discoveryProvider);
			resolved = resolveCliModel(selection);
		}
		if ((resolved.error || resolved.warning) && prefix?.toLowerCase() === PRIME_INFERENCE_PROVIDER_ID) {
			// A fresh worker may not have loaded this team's authorized models yet.
			await modelRegistry.refreshAvailableModels({ skipDiscovery: true });
			await modelRegistry.waitForPendingModelRefreshes(SESSION_MODEL_RESTORE_READINESS_TIMEOUT_MS);
			resolved = resolveCliModel(selection);
		}
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			if (discoveryProvider) {
				if (modelLookup.savedModel) {
					modelFallback = "saved";
				} else if (modelLookup.replacement) {
					options.model = modelLookup.replacement.model;
					modelFallback = "replacement";
				} else {
					throw new StartupModelError(resolved.error);
				}
			}
			diagnostics.push({ type: modelFallback ? "warning" : "error", message: resolved.error });
		} else if (resolved.model) {
			options.model = resolved.model;
			cliModelResolved = true;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!config.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !hasExistingSession) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRegistry.find(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		if (savedInScope) {
			options.model = savedInScope.model;
			// Use thinking level from scoped model config if explicitly set
			if (!config.thinking && savedInScope.thinkingLevel) {
				options.thinkingLevel = savedInScope.thinkingLevel;
			}
		} else {
			options.model = scopedModels[0].model;
			// Use thinking level from first scoped model if explicitly set
			if (!config.thinking && scopedModels[0].thinkingLevel) {
				options.thinkingLevel = scopedModels[0].thinkingLevel;
			}
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (config.thinking) {
		options.thinkingLevel = config.thinking;
	}

	// Scoped models for Alt+M cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
		}));
	}

	// API key from CLI - set in authStorage
	// (handled by caller before createAgentSession)

	// Tools
	if (config.noTools) {
		options.noTools = "all";
	} else if (config.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (config.tools) {
		options.tools = [...config.tools];
	}
	if (config.autonomous) {
		options.autonomous = mergeAutonomousConfig(undefined, config.autonomous);
	}

	return { options, cliModelResolved, cliThinkingFromModel, modelFallback, diagnostics };
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolve(cwd, value) : value));
}

function runtimeAutonomousConfigFromArgs(parsed: Args): AgentSessionRuntimeConfig["autonomous"] {
	const hasAutonomousOptions =
		parsed.autonomous === true ||
		parsed.autonomousGates !== undefined ||
		parsed.autonomousGateRetries !== undefined ||
		parsed.autonomousGateTimeoutMs !== undefined ||
		parsed.autonomousMaxContinuations !== undefined ||
		parsed.autonomousMaxTurns !== undefined ||
		parsed.autonomousMaxTokens !== undefined ||
		parsed.autonomousTimeoutMs !== undefined;
	if (!hasAutonomousOptions) {
		return undefined;
	}
	const hasGateOptions =
		parsed.autonomousGates !== undefined ||
		parsed.autonomousGateRetries !== undefined ||
		parsed.autonomousGateTimeoutMs !== undefined;
	return {
		enabled: true,
		maxContinuations: parsed.autonomousMaxContinuations,
		maxTurns: parsed.autonomousMaxTurns,
		maxTokens: parsed.autonomousMaxTokens,
		timeoutMs: parsed.autonomousTimeoutMs,
		gates: hasGateOptions
			? {
					commands: parsed.autonomousGates,
					maxRetries: parsed.autonomousGateRetries,
					timeoutMs: parsed.autonomousGateTimeoutMs,
				}
			: undefined,
	};
}

function runtimeConfigFromArgs(
	parsed: Args,
	cwd: string,
	agentDir: string,
	sessionDir: string | undefined,
	appMode: AppMode,
	telemetryDisabled?: true,
): AgentSessionRuntimeConfig {
	return {
		cwd,
		agentDir,
		sessionDir,
		provider: parsed.provider,
		model: parsed.model,
		apiKey: parsed.apiKey,
		systemPrompt: parsed.systemPrompt,
		appendSystemPrompt: parsed.appendSystemPrompt,
		thinking: parsed.thinking,
		models: parsed.models,
		tools: parsed.tools,
		noTools: parsed.noTools,
		noBuiltinTools: parsed.noBuiltinTools,
		extensions: resolveCliPaths(cwd, parsed.extensions),
		noExtensions: parsed.noExtensions,
		skills: resolveCliPaths(cwd, parsed.skills),
		noSkills: parsed.noSkills,
		promptTemplates: resolveCliPaths(cwd, parsed.promptTemplates),
		noPromptTemplates: parsed.noPromptTemplates,
		themes: resolveCliPaths(cwd, parsed.themes),
		noThemes: parsed.noThemes,
		noContextFiles: parsed.noContextFiles,
		autonomous: runtimeAutonomousConfigFromArgs(parsed),
		extensionFlagValues: parsed.unknownFlags.size > 0 ? Object.fromEntries(parsed.unknownFlags.entries()) : undefined,
		executionMode: appMode === "daemon" ? undefined : appMode,
		telemetryDisabled,
		// Serialized refine for print/json/rpc: the client's appMode is NOT
		// "daemon" here — it's "print", "json", or "rpc". The daemon worker
		// receives this flag via AgentSessionRuntimeConfig and uses it
		// instead of its own appMode="daemon".
		serializedRefine: appMode !== "interactive" && appMode !== "daemon",
		initialGoal: parsed.goal ? { objective: parsed.goal, tokenBudget: parsed.goalTokenBudget } : undefined,
	};
}

interface PreparedRuntimeServices {
	services: AgentSessionServices;
	scopedModels: ScopedModel[];
	sessionOptions: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	readonly cliApiKeyProvider?: string;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}

export function daemonServerDefaultSessionConfig(config: AgentSessionRuntimeConfig): AgentSessionRuntimeConfig {
	return { ...config, initialGoal: undefined };
}

export function resolveRuntimeSessionOptions(
	sessionOptions: CreateAgentSessionOptions,
	runtimeSessionOptions?: CreateAgentSessionOptions,
): CreateAgentSessionOptions {
	return {
		model: runtimeSessionOptions?.model ?? sessionOptions.model,
		thinkingLevel: runtimeSessionOptions?.thinkingLevel ?? sessionOptions.thinkingLevel,
		serviceTier: runtimeSessionOptions?.serviceTier ?? sessionOptions.serviceTier,
		scopedModels: runtimeSessionOptions?.scopedModels ?? sessionOptions.scopedModels,
		tools: runtimeSessionOptions?.tools ?? sessionOptions.tools,
		noTools: runtimeSessionOptions?.noTools ?? sessionOptions.noTools,
		customTools: runtimeSessionOptions?.customTools ?? sessionOptions.customTools,
		initialActiveToolNames: runtimeSessionOptions?.initialActiveToolNames,
		allowedToolNames: runtimeSessionOptions?.allowedToolNames,
		includeGoals: runtimeSessionOptions?.includeGoals,
		includeCompactSkill: runtimeSessionOptions?.includeCompactSkill,
		rlmHeartbeatController: runtimeSessionOptions?.rlmHeartbeatController,
		agentMessageController: runtimeSessionOptions?.agentMessageController,
		agentObserveController: runtimeSessionOptions?.agentObserveController,
		autonomous:
			(runtimeSessionOptions?.rlmDepth ?? 0) > 0
				? mergeAutonomousConfig(sessionOptions.autonomous, { ...runtimeSessionOptions?.autonomous, enabled: false })
				: mergeAutonomousConfig(sessionOptions.autonomous, runtimeSessionOptions?.autonomous),
		rlmDepth: runtimeSessionOptions?.rlmDepth,
		rlmMaxDepth: runtimeSessionOptions?.rlmMaxDepth,
		rlmSessionDir: runtimeSessionOptions?.rlmSessionDir,
		rlmParentNodeId: runtimeSessionOptions?.rlmParentNodeId,
		rlmParentAgent: runtimeSessionOptions?.rlmParentAgent,
		semanticParentSessionId: runtimeSessionOptions?.semanticParentSessionId,
		semanticSpawnedByRequestId: runtimeSessionOptions?.semanticSpawnedByRequestId,
		subagentRuntimeHost: runtimeSessionOptions?.subagentRuntimeHost,
	};
}

/** The production runtime factory: every daemon-hosted and runtime-hosted session is created through this path. */
export function createDefaultRuntimeFactory(
	runtimeDefaultSessionConfig: AgentSessionRuntimeConfig,
	extensionFactories?: ExtensionFactory[],
): CreateAgentSessionRuntimeFactory {
	return async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
		sessionConfig,
		sessionOptions: runtimeSessionOptions,
		runtimeMetadata,
		modelOnReplacement,
		cliApiKeyProvider,
		keepSessionModel,
	}) => {
		const config = keepSessionModel
			? { ...sessionConfig, model: undefined, thinking: undefined, initialGoal: undefined }
			: mergeAgentSessionRuntimeConfig(runtimeDefaultSessionConfig, sessionConfig);
		const prepared = await prepareRuntimeServices({
			config,
			cwd,
			agentDir,
			sessionManager,
			extensionFactories,
			sessionOptionsOverride: runtimeSessionOptions,
			rehydratedSubagent: runtimeMetadata?.rehydratedCompleted,
			modelOnReplacement,
			cliApiKeyProvider,
			keepSessionModel,
			derivedRuntime: modelOnReplacement !== undefined || runtimeMetadata?.kind === "subagent",
		});
		const { services, sessionOptions, diagnostics } = prepared;
		const resolvedSessionOptions = resolveRuntimeSessionOptions(sessionOptions, runtimeSessionOptions);
		const carriedModel = runtimeSessionOptions?.model;
		if (carriedModel && !services.modelRegistry.hasProvider(carriedModel.provider)) {
			// Keep the stale provider for missing-model guidance only if there is no saved selection to restore.
			if (hasResolvedModel(carriedModel) && !sessionManager.buildSessionContext().model) {
				sessionManager.appendModelChange(carriedModel.provider, carriedModel.id);
			}
			resolvedSessionOptions.model = undefined;
		}

		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			...resolvedSessionOptions,
			// Main agents boot their kernel in the background at session creation;
			// subagent sessions (rlmDepth > 0) keep the lazy first-call start.
			prewarmIpythonKernel: true,
			// Read serializedRefine from the merged runtime config (passed
			// from the JSON/print client through AgentSessionRuntimeConfig)
			// so it survives the daemon worker's appMode="daemon" context.
			serializedRefine: config.serializedRefine ?? false,
			executionMode: config.executionMode,
			telemetryDisabled: config.telemetryDisabled,
			// Only seed initial goal for top-level sessions (rlmDepth 0).
			initialGoal: (runtimeSessionOptions?.rlmDepth ?? 0) === 0 ? config.initialGoal : undefined,
		});
		const cliThinkingOverride = config.thinking !== undefined || prepared.cliThinkingFromModel;
		if (created.session.model && cliThinkingOverride) {
			created.session.setThinkingLevel(created.session.thinkingLevel);
		}

		return {
			...created,
			services,
			diagnostics,
			cliApiKeyProvider: prepared.cliApiKeyProvider,
		};
	};
}

async function prepareRuntimeServices(options: {
	config: AgentSessionRuntimeConfig;
	cwd: string;
	agentDir: string;
	sessionManager: SessionManager;
	extensionFactories?: ExtensionFactory[];
	sessionOptionsOverride?: CreateAgentSessionOptions;
	rehydratedSubagent?: boolean;
	modelOnReplacement?: ModelOnReplacement;
	cliApiKeyProvider?: string;
	keepSessionModel?: boolean;
	/** A replacement or subagent runtime, whose session model does not say whose --api-key it is. */
	derivedRuntime?: boolean;
	servicesOnly?: true;
}): Promise<PreparedRuntimeServices> {
	const { config, sessionManager, modelOnReplacement } = options;
	const effectiveAgentDir = config.agentDir ?? options.agentDir;
	const authStorage = AuthStorage.create(join(effectiveAgentDir, "auth.json"), {
		usePrimeCliConfig: effectiveAgentDir === options.agentDir,
	});
	const services = await createAgentSessionServices({
		cwd: options.cwd,
		agentDir: effectiveAgentDir,
		authStorage,
		extensionFlagValues: new Map(Object.entries(config.extensionFlagValues ?? {})),
		// Subagents share the parent's Herdr pane; their own reporter would race
		// the parent's and a subagent quit would release the still-active pane.
		noBuiltinHerdrReporter: (options.sessionOptionsOverride?.rlmDepth ?? 0) > 0,
		telemetryDisabled: config.telemetryDisabled,
		// Interactive launches hold the notice back for onboarding, which marks
		// itself shown; every other mode discloses immediately. Deriving it from
		// the session config covers the daemon-hosted path too, which creates the
		// session the TUI actually talks to.
		deferTelemetryNoticeForOnboarding: config.executionMode === "interactive",
		resourceLoaderOptions: {
			additionalExtensionPaths: config.extensions,
			additionalSkillPaths: config.skills,
			additionalPromptTemplatePaths: config.promptTemplates,
			additionalThemePaths: config.themes,
			noExtensions: config.noExtensions,
			noSkills: config.noSkills,
			noPromptTemplates: config.noPromptTemplates,
			noThemes: config.noThemes,
			noContextFiles: config.noContextFiles,
			systemPrompt: config.systemPrompt,
			appendSystemPrompt: config.appendSystemPrompt,
			extensionFactories: options.extensionFactories,
		},
	});
	const { settingsManager, modelRegistry, resourceLoader } = services;
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [
		...services.diagnostics,
		...collectSettingsDiagnostics(settingsManager, "runtime creation"),
		...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
			type: "error" as const,
			message: `Failed to load extension "${path}": ${error}`,
		})),
	];

	if (options.servicesOnly) {
		return { services, diagnostics, scopedModels: [], sessionOptions: {}, cliThinkingFromModel: false };
	}

	// Rehydrated subagents restore from their own session, not the parent's CLI model.
	const resolveModel = !options.sessionOptionsOverride?.model && !options.rehydratedSubagent;
	// The --api-key belongs to one provider for every runtime, whatever model each one runs.
	const namedProvider =
		config.provider &&
		(findCliProvider(modelRegistry, config.provider) ??
			(config.provider.toLowerCase() === PRIME_INFERENCE_PROVIDER_ID ? PRIME_INFERENCE_PROVIDER_ID : undefined));
	// Even an unknown --provider stops the session model's provider from getting the key.
	let cliApiKeyProvider = options.keepSessionModel
		? options.cliApiKeyProvider
		: (options.cliApiKeyProvider ?? namedProvider ?? config.provider);
	if (config.apiKey && cliApiKeyProvider) authStorage.setRuntimeApiKey(cliApiKeyProvider, config.apiKey);

	const modelPatterns = config.models ?? settingsManager.getEnabledModels();
	const scopedModels =
		modelPatterns && modelPatterns.length > 0 ? await resolveModelScope(modelPatterns, modelRegistry) : [];
	const existingSession = sessionManager.buildSessionContext();
	const hasExistingSession = existingSession.messages.length > 0 || existingSession.model !== null;
	const {
		options: sessionOptions,
		cliModelResolved,
		cliThinkingFromModel,
		modelFallback,
		diagnostics: sessionOptionDiagnostics,
	} = await buildSessionOptions(
		resolveModel ? config : { ...config, model: undefined },
		scopedModels,
		hasExistingSession,
		modelRegistry,
		settingsManager,
		{ savedModel: existingSession.model !== null, replacement: modelOnReplacement },
	);
	diagnostics.push(...sessionOptionDiagnostics);

	const effectiveSessionModel = options.sessionOptionsOverride?.model ?? sessionOptions.model;
	if (config.apiKey && !options.keepSessionModel) {
		const effectiveProvider =
			effectiveSessionModel?.provider ?? (modelFallback === "saved" ? existingSession.model?.provider : undefined);
		if (effectiveProvider === undefined && !options.rehydratedSubagent && !modelFallback) {
			diagnostics.push({
				type: "error",
				message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
			});
		}
		// With --model, the resolver reports an unknown provider itself.
		if (config.provider && !namedProvider && !options.derivedRuntime && !(resolveModel && config.model)) {
			diagnostics.push({
				type: "warning",
				message: `Unknown provider "${config.provider}". The --api-key value is not used.`,
			});
		}
		// Without --provider, a --model that was found names the key's provider in any runtime (an update restart
		// recreates subagents without it). Without --model, only the first root's session model does.
		const namesKeyProvider = config.model ? cliModelResolved : !options.derivedRuntime;
		if (!cliApiKeyProvider && namesKeyProvider && effectiveSessionModel) {
			cliApiKeyProvider = effectiveSessionModel.provider;
			authStorage.setRuntimeApiKey(cliApiKeyProvider, config.apiKey);
		}
	}

	return {
		services,
		scopedModels,
		sessionOptions,
		cliThinkingFromModel,
		cliApiKeyProvider,
		diagnostics,
	};
}

async function resolvePreparedStartupModel(options: {
	prepared: PreparedRuntimeServices;
	sessionManager: SessionManager;
}): Promise<{ model: Model<Api> | undefined; modelFallbackMessage: string | undefined }> {
	const { prepared, sessionManager } = options;
	const { modelRegistry, settingsManager } = prepared.services;
	const existingSession = sessionManager.buildSessionContext();
	const hasExistingSession = existingSession.messages.length > 0 || existingSession.model !== null;

	let model = prepared.sessionOptions.model;
	let modelFallbackMessage: string | undefined;

	if (!model && hasExistingSession && existingSession.model) {
		const restoredModel = modelRegistry.find(existingSession.model.provider, existingSession.model.modelId);
		if (restoredModel && modelRegistry.hasConfiguredAuth(restoredModel)) {
			model = restoredModel;
		}
		if (!model) {
			modelFallbackMessage = `Could not restore model ${existingSession.model.provider}/${existingSession.model.modelId}`;
		}
	}

	if (!model) {
		const result = await findInitialModel({
			scopedModels: prepared.scopedModels,
			isContinuing: hasExistingSession,
			defaultProvider: settingsManager.getDefaultProvider(),
			defaultModelId: settingsManager.getDefaultModel(),
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelRegistry,
		});
		model = result.model;
		if (!model) {
			modelFallbackMessage = formatNoModelsAvailableMessage({
				provider: existingSession.model?.provider ?? settingsManager.getDefaultProvider(),
				registry: modelRegistry,
			});
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
		}
	}

	return { model, modelFallbackMessage };
}

async function promptForMissingSessionCwd(
	issue: SessionCwdIssue,
	settingsManager: SettingsManager,
): Promise<string | undefined> {
	initTheme(settingsManager.getTheme());
	setKeybindings(KeybindingsManager.create());

	return new Promise((resolve) => {
		const ui = new TUI(new ProcessTerminal(), settingsManager.getShowHardwareCursor());
		ui.setClearOnShrink(settingsManager.getClearOnShrink());

		let settled = false;
		const finish = (result: string | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			ui.stop();
			resolve(result);
		};

		const selector = new ExtensionSelectorComponent(
			formatMissingSessionCwdPrompt(issue),
			["Continue", "Cancel"],
			(option) => finish(option === "Continue" ? issue.fallbackCwd : undefined),
			() => finish(undefined),
			{ tui: ui },
		);
		ui.addChild(selector);
		ui.setFocus(selector);
		ui.start();
	});
}

function getDaemonSummaryActiveSessionId(summary: SessionSummary): string {
	return summary.activeSessionId ?? summary.id;
}

function isUnknownActiveSessionError(message: string): boolean {
	return message.startsWith("Unknown active session:");
}

/**
 * Unknown falls back to the saved-session path (whose create/open route retries recovery); recovering
 * throws typed so an explicit --attach-agent surfaces the retryable state, not "No active agent found".
 */
export function resolveActiveSessionLookupFailure(
	response: Extract<DaemonResponse, { success: false }>,
): Error | undefined {
	if (response.errorInfo?.code === "session_recovering") {
		return deserializeDaemonError(response);
	}
	if (isUnknownActiveSessionError(response.error)) {
		return undefined;
	}
	return new Error(response.error);
}

async function findActiveDaemonSessionSummary(
	socketPath: string,
	selector: string,
): Promise<SessionSummary | undefined> {
	const client = new DaemonClient(socketPath);
	await client.connect(250);

	try {
		const response = await client.request({ type: "get_state", activeSessionId: selector }, 3000);
		if (!response.success) {
			const failure = resolveActiveSessionLookupFailure(response);
			if (failure) {
				throw failure;
			}
			return undefined;
		}
		if (!isDaemonSessionSummary(response.data)) {
			throw new Error("Daemon returned an invalid active session summary");
		}
		return response.data;
	} finally {
		client.close();
	}
}

function createSessionManagerForActiveDaemonSummary(summary: SessionSummary, fallbackCwd: string): SessionManager {
	const cwd = summary.cwd || fallbackCwd;
	if (summary.sessionFile) {
		try {
			return readSessionManager(summary.sessionFile, undefined, cwd);
		} catch {
			return SessionManager.inMemory(cwd);
		}
	}
	return SessionManager.inMemory(cwd);
}

function getInteractiveDaemonSessionPath(parsed: Args, sessionManager: SessionManager): string | undefined {
	if (!parsed.resume && !parsed.continue && !parsed.fork) {
		return undefined;
	}
	return sessionManager.getSessionFile();
}

export function findActiveDaemonSessionSummaryForSessionFile(
	summaries: readonly SessionSummary[],
	sessionPath: string,
): SessionSummary | undefined {
	const resolvedSessionPath = canonicalSessionPath(sessionPath);
	return summaries.find(
		(summary) =>
			summary.activeSessionId !== undefined &&
			summary.sessionFile !== undefined &&
			canonicalSessionPath(summary.sessionFile) === resolvedSessionPath,
	);
}

async function createDaemonClientConnection(options: {
	socketPath: string;
	config: AgentSessionRuntimeConfig;
	sessionPath?: string;
	continueRecent?: boolean;
	activeSessionId?: string;
	clientOwned?: boolean;
	noSession?: boolean;
	supportsExtensionUi?: boolean;
	supportsQuestionnaireUi?: boolean;
	tracksHeartbeats?: boolean;
}): Promise<{ connection: DaemonAgentConnection; summary: SessionSummary }> {
	// Caller must have awaited ensureInteractiveDaemonRunning for this socket.
	const client = new DaemonClient(options.socketPath);
	await client.connect();

	try {
		const attach = async (summary: SessionSummary) => {
			const connection = await DaemonAgentConnection.attach(client, getDaemonSummaryActiveSessionId(summary), {
				closeClientOnDispose: true,
				deferSessionEvents: options.config.executionMode === "interactive",
				sendClientEnv: true,
				ownedSession: options.clientOwned,
				ownedSessionRecoveryConfig: options.clientOwned ? options.config : undefined,
				restartReopenConfig: options.clientOwned ? undefined : options.config,
				supportsExtensionUi: options.supportsExtensionUi,
				supportsQuestionnaireUi: options.supportsQuestionnaireUi,
				tracksHeartbeats: options.tracksHeartbeats,
				recoverDaemon: () => ensureInteractiveDaemonRunning(options.socketPath),
				telemetryDisabled: options.config.telemetryDisabled,
			});
			return { connection, summary };
		};

		if (options.activeSessionId) {
			const summary = await findAttachedDaemonSessionSummary(client, options.activeSessionId);
			return await attach(summary);
		}

		if (options.sessionPath && !options.clientOwned) {
			const activeSummary = findActiveDaemonSessionSummaryForSessionFile(
				await listActiveDaemonSessionSummaries(client),
				options.sessionPath,
			);
			if (activeSummary && activeSummary.workerState !== "failed") {
				return await attach(activeSummary);
			}
		}
		if (options.clientOwned) {
			await client.waitForHello();
			if (!client.supportsServerCapability("client_owned_sessions")) {
				throw new DaemonCapabilityUnavailableError("create", "client_owned_sessions");
			}
		}

		const response = await client.request({
			type: "create",
			config: options.config,
			sessionPath: options.sessionPath,
			continueRecent: options.continueRecent,
			noSession: options.noSession,
			env: collectDaemonClientEnv(),
			lifecycle: options.clientOwned ? "client_owned" : "resident",
			launchEnv: collectDaemonLaunchEnv(),
		});
		if (!response.success) {
			throw deserializeDaemonCreateError(response);
		}
		if (!isDaemonSessionSummary(response.data)) {
			throw new Error("Daemon returned an invalid create response");
		}
		const summary = response.data;
		return await attach(summary);
	} catch (error) {
		client.close();
		throw error;
	}
}

async function findAttachedDaemonSessionSummary(
	client: DaemonClient,
	activeSessionId: string,
): Promise<SessionSummary> {
	const response = await client.request({ type: "get_state", activeSessionId });
	if (!response.success) {
		throw new Error(response.error);
	}
	if (!isDaemonSessionSummary(response.data)) {
		throw new Error("Daemon returned an invalid active session summary");
	}
	return response.data;
}

export interface MainOptions {
	extensionFactories?: ExtensionFactory[];
}

export async function main(args: string[], options?: MainOptions) {
	resetTimings();
	if (isDaemonWorkerProcess()) {
		waitForDaemonWorkerStartupGate();
	}
	installFileLogSink();
	if (isDaemonCatalogProcess()) {
		await runDaemonCatalogProcess();
		return;
	}
	// Client and daemon are separate processes; both need these in their registry.
	registerBuiltinMcpOAuthProviders();
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.PI_OFFLINE);
	if (offlineMode) {
		process.env.PI_OFFLINE = "1";
		process.env.PI_SKIP_VERSION_CHECK = "1";
	}

	const publicCommand = await handlePublicCommand(args);
	if (publicCommand.handled) {
		return;
	}
	args = publicCommand.args;

	if (await handleConfigCommand(args)) {
		return;
	}

	const explicitAgentsView = publicCommand.explicitAgentsView;

	const parsed = parseArgs(args);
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
	const appMode = resolveAppMode(parsed, process.stdin.isTTY);
	if (parsed.goal && appMode !== "interactive") {
		console.error(chalk.red("Error: --goal requires an interactive terminal. Use /goal in the interactive editor."));
		process.exit(1);
	}

	if (shouldRejectNonInteractiveAttach(publicCommand.attachAgent, appMode)) {
		console.error(chalk.red("Error: attach requires an interactive terminal"));
		process.exit(1);
	}
	if (shouldRejectNonInteractiveBareResume(parsed.resume, appMode)) {
		console.error(chalk.red("Error: --resume without a session selector requires an interactive terminal"));
		process.exit(1);
	}
	setLogContext({ mode: appMode });
	const shouldTakeOverStdout = appMode !== "interactive";
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}
	if (parsed.help) {
		console.log(formatTopLevelHelp());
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

	if ((parsed.mode === "rpc" || parsed.mode === "daemon") && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC or daemon mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);

	const cwd = parsed.cwd ? resolve(expandTildePath(parsed.cwd)) : process.cwd();
	if (parsed.cwd) {
		try {
			process.chdir(cwd);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(chalk.red(`Error: Cannot use cwd ${cwd}: ${message}`));
			process.exit(1);
		}
	}
	if (parsed.daemonSocket) {
		// After --cwd so a relative socket path resolves against the requested directory.
		parsed.daemonSocket = normalizeSocketPath(parsed.daemonSocket);
	}

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = runMigrations(cwd);
	time("runMigrations");

	const agentDir = getAgentDir();
	const startupSettingsManager = SettingsManager.create(cwd, agentDir);
	reportDiagnostics(collectSettingsDiagnostics(startupSettingsManager, "startup session lookup"));
	const startupBenchmark = isTruthyEnvFlag(process.env.PI_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: PI_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}
	// Programmatic factories are process-local functions and cannot be serialized to a daemon worker.
	const hasProcessLocalExtensionFactories = (options?.extensionFactories?.length ?? 0) > 0;
	const useDaemonClient = shouldUseDaemonClientRuntime({
		appMode,
		startupBenchmark,
		noSession: parsed.noSession,
		listModels: parsed.listModels,
		ownedSessionWorker: isOwnedSessionWorkerProcess(),
		hasProcessLocalExtensionFactories,
	});
	const useDaemonInteractive = useDaemonClient && appMode === "interactive";

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	const repository =
		useDaemonClient && !parsed.daemonSocket && !parsed.sessionDir && !parsed.noSession
			? repositoryDaemon(cwd)
			: undefined;
	const sessionDir =
		(parsed.sessionDir ? expandTildePath(parsed.sessionDir) : undefined) ??
		getSessionDirEnvOverride() ??
		startupSettingsManager.getSessionDir();
	let daemonSocketPath = parsed.daemonSocket ?? repository?.socketPath;
	function resolveDaemonSocketPath(): string {
		daemonSocketPath ??= defaultDaemonSocketPath();
		return daemonSocketPath;
	}
	// Kick off daemon spawn/readiness immediately so it overlaps session-manager
	// and runtime-services preparation; attach only connects to an existing daemon.
	let daemonReady = shouldEnsureInteractiveDaemonForStartup(useDaemonClient, publicCommand.attachAgent)
		? ensureInteractiveDaemonRunning(resolveDaemonSocketPath())
		: undefined;
	// Errors are rethrown at the await sites below; this only avoids an unhandled
	// rejection if startup exits before reaching them.
	daemonReady?.catch(() => {});
	const resumeSelector = getResumeSelector(parsed);
	const shouldLookupDaemonActiveSession = shouldEnsureDaemonBeforeActiveSessionLookup({
		useDaemonInteractive,
		resumeSelector,
		explicitAttach: publicCommand.attachAgent !== undefined,
	});
	if (shouldLookupDaemonActiveSession && daemonReady) {
		daemonReady = (await awaitDaemonReady(daemonReady)).ready;
	}
	let activeDaemonSessionSummary: SessionSummary | undefined;
	if (shouldLookupDaemonActiveSession && resumeSelector) {
		try {
			activeDaemonSessionSummary = await findActiveDaemonSessionSummaryForInteractiveStartup(
				resolveDaemonSocketPath(),
				resumeSelector,
				{ fallbackOnError: !publicCommand.attachAgent },
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(chalk.red(`Error: Could not look up active agent '${resumeSelector}': ${message}`));
			process.exit(1);
		}
	}
	if (publicCommand.attachAgent && !activeDaemonSessionSummary) {
		console.error(chalk.red(`Error: No active agent found matching '${publicCommand.attachAgent}'`));
		process.exit(1);
	}
	let sessionManager: SessionManager;
	if (activeDaemonSessionSummary) {
		sessionManager = createSessionManagerForActiveDaemonSummary(activeDaemonSessionSummary, cwd);
	} else if (
		useDaemonInteractive &&
		shouldUseEphemeralSessionManagerForDaemonInteractive({
			resume: parsed.resume,
			continue: parsed.continue,
			fork: parsed.fork,
		})
	) {
		sessionManager = SessionManager.inMemory(cwd);
	} else {
		try {
			sessionManager = await createSessionManager(
				parsed,
				cwd,
				sessionDir,
				useDaemonClient,
				startupSettingsManager.getAgentMessageTransport() === "cotal" ? join(agentDir, "mesh") : undefined,
			);
		} catch (error) {
			if (error instanceof SessionCopyError) {
				console.error(chalk.red(`Error: ${error.message}`));
				process.exit(1);
			}
			if (!(error instanceof SessionSelectorError)) {
				throw error;
			}
			const suggestion =
				error instanceof SessionSelectorNotFoundError && error.suggestion
					? ` Did you mean '${error.suggestion}'?`
					: "";
			console.error(chalk.red(`Error: ${error.message}.${suggestion}`));
			console.error(chalk.dim(`Open ${APP_NAME} and press left-arrow to browse sessions.`));
			process.exit(1);
		}
	}
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		if (appMode === "interactive") {
			const selectedCwd = await promptForMissingSessionCwd(missingSessionCwdIssue, startupSettingsManager);
			if (!selectedCwd) {
				process.exit(0);
			}
			sessionManager = useDaemonClient
				? readSessionManager(missingSessionCwdIssue.sessionFile!, sessionDir, selectedCwd)
				: SessionManager.open(missingSessionCwdIssue.sessionFile!, sessionDir, selectedCwd);
		} else {
			console.error(chalk.red(new MissingSessionCwdError(missingSessionCwdIssue).message));
			process.exit(1);
		}
	}
	time("createSessionManager");

	const telemetrySettingsManager =
		sessionManager.getCwd() === cwd
			? startupSettingsManager
			: SettingsManager.create(sessionManager.getCwd(), agentDir);
	const telemetryDisabled = isTelemetryEnabled(telemetrySettingsManager) ? undefined : true;
	const defaultSessionConfig = runtimeConfigFromArgs(
		parsed,
		sessionManager.getCwd(),
		agentDir,
		sessionDir,
		appMode,
		telemetryDisabled,
	);
	// Verifier/headless clients pass initialGoal in each create request. The long-lived
	// daemon fallback must not seed that goal into unrelated future sessions.
	const daemonDefaultSessionConfig = daemonServerDefaultSessionConfig(defaultSessionConfig);
	const runtimeDefaultSessionConfig = appMode === "daemon" ? daemonDefaultSessionConfig : defaultSessionConfig;
	const createRuntime = createDefaultRuntimeFactory(runtimeDefaultSessionConfig, options?.extensionFactories);
	time("createRuntime");
	// Daemon mode never uses the bootstrap runtime, so skip the heavy
	// createAgentSessionRuntime below and start listening immediately; sessions
	// are created on demand through the daemon protocol via createRuntime.
	// --list-models still takes the full path to print and exit.
	if (appMode === "daemon" && parsed.listModels === undefined) {
		printTimings();
		if (isDaemonWorkerProcess()) {
			await runDaemonMode({
				socketPath: parsed.daemonSocket,
				defaultSessionConfig: daemonDefaultSessionConfig,
				createRuntime,
				worker: {
					authenticationToken: requireDaemonWorkerAuthenticationToken(),
					workerInstanceId: daemonWorkerInstanceId(),
					restoreActiveSessionId: process.env[DAEMON_WORKER_ACTIVE_SESSION_ID_ENV],
				},
			});
		} else {
			const exitWhenIdle = process.env[DAEMON_EXIT_WHEN_IDLE_ENV] === "1";
			delete process.env[DAEMON_EXIT_WHEN_IDLE_ENV];
			await runDaemonSupervisorMode({
				socketPath: parsed.daemonSocket,
				defaultSessionConfig: daemonDefaultSessionConfig,
				exitWhenIdle,
			});
		}
		return;
	}
	if (useDaemonInteractive) {
		const prepared = await prepareRuntimeServices({
			config: defaultSessionConfig,
			cwd: sessionManager.getCwd(),
			agentDir,
			sessionManager,
			extensionFactories: options?.extensionFactories,
		}).catch(exitOnStartupModelError);
		const { services, scopedModels } = prepared;
		const { settingsManager } = services;

		const startupModel = await resolvePreparedStartupModel({ prepared, sessionManager });

		const stdinContent = await readPipedStdin();
		time("readPipedStdin");

		const { initialMessage, initialImages } = await prepareInitialMessage(
			parsed,
			settingsManager.getImageAutoResize(),
			stdinContent,
		);
		time("prepareInitialMessage");
		initTheme(settingsManager.getTheme(), true);
		time("initTheme");

		if (deprecationWarnings.length > 0) {
			await showDeprecationWarnings(deprecationWarnings);
		}

		reportDiagnostics(prepared.diagnostics);
		if (prepared.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
			process.exit(1);
		}
		time("prepareInteractiveServices");

		if (scopedModels.length > 0 && (parsed.verbose || !settingsManager.getQuietStartup())) {
			const modelList = scopedModels
				.map((sm) => {
					const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
					return `${sm.model.id}${thinkingStr}`;
				})
				.join(", ");
			console.log(chalk.dim(`Model scope: ${modelList} ${chalk.gray("(Alt+M to cycle)")}`));
		}

		const promptStashStore = new ClientPromptStashStore();
		const daemonUiServices = createInteractiveModeUiServicesFromServices({
			services,
			sessionManager,
		});
		const launchAgentsView = async (
			initialSession?: SessionSummary,
			initialScopeKey?: AgentsViewScopeKey,
			restart?: AgentsViewRestart,
		) => {
			await runAgentsViewMode({
				socketPath: resolveDaemonSocketPath(),
				config: defaultSessionConfig,
				uiServices: daemonUiServices,
				recoverDaemon: () => ensureInteractiveDaemonRunning(resolveDaemonSocketPath()),
				createUiServicesForSession: async (summary) => {
					const attachedSessionManager = createSessionManagerForActiveDaemonSummary(
						summary,
						sessionManager.getCwd(),
					);
					const attachedPrepared = await prepareRuntimeServices({
						config: mergeAgentSessionRuntimeConfig(defaultSessionConfig, {
							cwd: attachedSessionManager.getCwd(),
						}),
						cwd: attachedSessionManager.getCwd(),
						agentDir,
						sessionManager: attachedSessionManager,
						extensionFactories: options?.extensionFactories,
						servicesOnly: true,
					});
					return createInteractiveModeUiServicesFromServices({
						services: attachedPrepared.services,
						sessionManager: attachedSessionManager,
					});
				},
				migratedProviders,
				modelFallbackMessage: startupModel.modelFallbackMessage,
				promptStashStore,
				initialSession,
				initialScopeKey,
				restart,
				verbose: parsed.verbose,
			});
		};
		if (
			shouldOpenAgentsViewForDaemonInteractive({
				useDaemonInteractive: useDaemonInteractive && !parsed.noSession,
				explicitAgentsView,
				needsOnboarding: shouldRunOnboarding({
					settingsManager,
					modelRegistry: services.modelRegistry,
					model: startupModel.model,
				}),
				resume: parsed.resume,
				continue: parsed.continue,
				fork: parsed.fork,
			})
		) {
			daemonReady = (await awaitDaemonReady(daemonReady)).ready;
			await preloadCodeHighlighter();
			printTimings();
			await launchAgentsView();
			return;
		}

		daemonReady = (await awaitDaemonReady(daemonReady)).ready;
		// A fresh default chat opens a real but message-less session; the lifecycle
		// axis treats it as a draft (hidden, discarded on detach if never used), so
		// no DeferredAgentConnection is needed to avoid creating it up front.
		const isFreshDefaultSession =
			!activeDaemonSessionSummary && !getInteractiveDaemonSessionPath(parsed, sessionManager);
		let connection: DaemonAgentConnection;
		let summary: SessionSummary;
		try {
			({ connection, summary } = await createDaemonClientConnection({
				socketPath: resolveDaemonSocketPath(),
				config: defaultSessionConfig,
				activeSessionId: activeDaemonSessionSummary
					? getDaemonSummaryActiveSessionId(activeDaemonSessionSummary)
					: undefined,
				sessionPath: getInteractiveDaemonSessionPath(parsed, sessionManager),
				clientOwned: parsed.noSession,
				noSession: parsed.noSession,
				supportsExtensionUi: true,
				supportsQuestionnaireUi: InteractiveMode.supportsQuestionnaireUi,
			}));
		} catch (error) {
			if (error instanceof DaemonSessionCreateError) {
				console.error(chalk.red(`Error: ${error.message}`));
				process.exit(1);
			}
			throw error;
		}
		const agentConnection: AgentConnection = connection;
		const attachModelFallbackMessage = isFreshDefaultSession
			? startupModel.modelFallbackMessage
			: resolveAttachModelFallbackMessage(summary, startupModel.modelFallbackMessage);

		const interactiveMode = new InteractiveMode({
			agentConnection,
			daemonSocketPath: resolveDaemonSocketPath(),
			uiServices: daemonUiServices,
			promptStashStore,
			promptStashSessionId: summary.sessionId,
			bindLocalSessionExtensions: false,
			migratedProviders,
			modelFallbackMessage: attachModelFallbackMessage,
			startedWithoutModel: !hasResolvedModel(isFreshDefaultSession ? startupModel.model : summary.model),
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
			// Resumed/attached daemon sessions are part of the same fleet; left
			// arrow takes them to the agents view like any other session. The agents
			// view was not rendered here, so we intentionally leave
			// agentsViewOwnsStartupNotices unset and let the in-session fallback run.
			returnToAgentsView: !parsed.noSession,
			sessionDepth: summary.rlmDepth,
			// Direct launch has only the attached summary; the live+passive+saved
			// unified catalog index is not built until the agents view opens. Retained
			// child snapshots augment this running-child fallback inside chat.
			sessionHasChildren: summary.hasRunningRlmChildren === true,
		});

		await preloadCodeHighlighter();
		printTimings();
		const interactiveResult = await interactiveMode.run();
		if (parsed.noSession) {
			return;
		}
		const returnedSummary = {
			...summary,
			...interactiveResult.source,
			id: interactiveResult.source.activeSessionId ?? summary.id,
		};
		const initialScopeKey =
			interactiveResult.type === "scoped_agents_view"
				? {
						sessionId: interactiveResult.source.sessionId,
						activeSessionId: interactiveResult.source.activeSessionId,
					}
				: undefined;
		const restart =
			interactiveResult.type === "restart"
				? { summary: returnedSummary, fullscreen: interactiveResult.fullscreen === true }
				: undefined;
		await launchAgentsView(returnedSummary, initialScopeKey, restart);
		return;
	}
	if (useDaemonClient) {
		const settingsManager = SettingsManager.create(sessionManager.getCwd(), agentDir);
		let stdinContent: string | undefined;
		if (appMode !== "rpc" && appMode !== "acp") {
			stdinContent = await readPipedStdin();
		}
		time("readPipedStdin");
		const { initialMessage, initialImages } = await prepareInitialMessage(
			parsed,
			settingsManager.getImageAutoResize(),
			stdinContent,
		);
		time("prepareInitialMessage");
		initTheme(settingsManager.getTheme(), false);
		time("initTheme");

		daemonReady = (await awaitDaemonReady(daemonReady)).ready;
		let connection: DaemonAgentConnection;
		let summary: SessionSummary;
		try {
			({ connection, summary } = await createDaemonClientConnection({
				socketPath: resolveDaemonSocketPath(),
				config: defaultSessionConfig,
				sessionPath: parsed.noSession ? undefined : sessionManager.getSessionFile(),
				continueRecent: parsed.continue,
				clientOwned: isClientOwnedDaemonSession(appMode, parsed.noSession),
				noSession: parsed.noSession,
				supportsExtensionUi: appMode === "rpc",
				// ACP never issues a scheduled-job command, so attach opts it into heartbeats_changed pushes.
				tracksHeartbeats: appMode === "acp",
			}));
		} catch (error) {
			if (error instanceof SessionAlreadyActiveError || error instanceof DaemonSessionCreateError) {
				console.error(chalk.red(`Error: ${error.message}`));
				process.exit(1);
			}
			throw error;
		}
		const diagnostics = summary.diagnostics ?? [];
		reportDiagnostics(diagnostics);
		if (diagnostics.some((diagnostic) => diagnostic.type === "error")) {
			await connection.dispose();
			process.exit(1);
		}
		if (!summary.model) {
			console.error(chalk.red(summary.modelFallbackMessage ?? formatNoModelsAvailableMessage()));
			await connection.dispose();
			process.exit(1);
		}

		printTimings();
		if (appMode === "rpc") {
			return await runRpcModeWithConnection(connection);
		}
		if (appMode === "acp") {
			return await runAcpModeWithConnection(connection);
		}
		const exitCode = await runPrintModeWithConnection(connection, {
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

	let runtime: AgentSessionRuntime;
	try {
		runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: sessionManager.getCwd(),
			agentDir,
			sessionManager,
			sessionConfig: defaultSessionConfig,
		});
	} catch (error) {
		if (error instanceof SessionAlreadyActiveError) {
			console.error(chalk.red(`Error: ${error.message}`));
			process.exit(1);
		}
		return exitOnStartupModelError(error);
	}
	const { services, session } = runtime;
	installOwnedSessionRecoveryTracking(runtime);
	const { settingsManager, modelRegistry } = services;

	if (parsed.listModels !== undefined) {
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await listModels(modelRegistry, searchPattern);
		process.exit(0);
	}

	// Read piped stdin content (if any) - skip for RPC/daemon modes which use other transports
	let stdinContent: string | undefined;
	if (appMode !== "rpc" && appMode !== "acp" && appMode !== "daemon") {
		stdinContent = await readPipedStdin();
	}
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(
		parsed,
		settingsManager.getImageAutoResize(),
		stdinContent,
	);
	time("prepareInitialMessage");
	initTheme(settingsManager.getTheme(), appMode === "interactive");
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (appMode === "interactive" && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	const scopedModels = [...session.scopedModels];
	time("resolveModelScope");
	reportDiagnostics(runtime.diagnostics);
	if (runtime.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
		process.exit(1);
	}
	time("createAgentSession");

	if (appMode !== "interactive" && appMode !== "daemon" && !session.model) {
		console.error(chalk.red(runtime.modelFallbackMessage ?? formatNoModelsAvailableMessage()));
		process.exit(1);
	}

	if (appMode === "rpc") {
		printTimings();
		await runRpcMode(runtime);
	} else if (appMode === "acp") {
		printTimings();
		await runAcpMode(runtime);
	} else if (appMode === "interactive") {
		if (explicitAgentsView || parsed.resume === true) {
			console.error(chalk.yellow("Warning: the agents view needs the daemon; opening a normal chat instead"));
		}
		if (scopedModels.length > 0 && (parsed.verbose || !settingsManager.getQuietStartup())) {
			const modelList = scopedModels
				.map((sm) => {
					const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
					return `${sm.model.id}${thinkingStr}`;
				})
				.join(", ");
			console.log(chalk.dim(`Model scope: ${modelList} ${chalk.gray("(Alt+M to cycle)")}`));
		}

		const interactiveMode = new InteractiveMode({
			agentConnection: new InProcessAgentConnection(runtime),
			localSessionHost: createInteractiveModeLocalSessionHost(runtime),
			promptStashStore: new ClientPromptStashStore(),
			promptStashSessionId: session.sessionId,
			bindLocalSessionExtensions: true,
			migratedProviders,
			modelFallbackMessage: runtime.modelFallbackMessage,
			startedWithoutModel: !hasResolvedModel(session.model),
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			printTimings();
			interactiveMode.stop();
			stopThemeWatcher();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		await preloadCodeHighlighter();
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
