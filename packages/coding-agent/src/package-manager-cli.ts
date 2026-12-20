import { randomUUID } from "node:crypto";
import type { ImageContent, TextContent, UserMessage } from "@earendil-works/pi-ai";
import chalk from "chalk";
import { spawn } from "child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync } from "fs";
import { dirname, resolve, sep } from "path";
import { selectConfig } from "./cli/config-selector.js";
import {
	ensureInteractiveDaemonRunning,
	isDaemonSessionSummary,
	isSessionBusy,
	probeRunningDaemonSessions,
	type RunningDaemonProbe,
	shutdownConnectedDaemonAndWait,
} from "./cli/daemon-launch.js";
import {
	confirmDaemonSessionLoss,
	type DaemonSessionLossCopy,
	pluralizeSessions,
	promptYesNo,
} from "./cli/daemon-stop-confirm.js";
import {
	acquireDaemonUpdateRestartCoordinator,
	buildDaemonUpdateRestartReport,
	DAEMON_UPDATE_RESTART_COORDINATOR_FLAG,
	DAEMON_UPDATE_RESTART_ORIGIN_FLAG,
	DAEMON_UPDATE_RESTART_POLICY_FLAG,
	DAEMON_UPDATE_RESTART_STATUS_FLAG,
	DaemonUpdateRestartCoordinatorAlreadyRunningError,
	type DaemonUpdateRestartCounts,
	type DaemonUpdateRestartFailure,
	type DaemonUpdateRestartProcessIdentity,
	type DaemonUpdateRestartStatus,
	DaemonUpdateRestartStatusWriter,
	launchDaemonUpdateRestartCoordinator,
	waitForActiveDaemonUpdateRestartCoordinator,
} from "./cli/daemon-update-restart.js";
import { getNativeUpdatePlan, NativeReleaseUnavailableError } from "./cli/native-update.js";
import {
	APP_NAME,
	CONFIG_DIR_NAME,
	getAgentDir,
	getDaemonUpdateRestartManifestPath,
	getLegacyDaemonUpdateRestartManifestPath,
	getSelfUpdateCommand,
	getSelfUpdateUnavailableInstruction,
	isBunBinary,
	PACKAGE_NAME,
	SELF_UPDATE_INTERACTIVE_CHILD_ENV,
	SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE,
	type SelfUpdateCommand,
	VERSION,
} from "./config.js";
import type { SessionActionRecoverySnapshot } from "./core/agent-session.js";
import {
	classifyNextTurnContext,
	isRlmTerminalNotice,
	SESSION_ACTION_RECOVERY_FORMAT_VERSION,
} from "./core/agent-session.js";
import type { AgentSessionRuntimeMetadata } from "./core/agent-session-runtime.js";
import { type CustomMessage, isSessionSlashCommand } from "./core/messages.js";
import { DefaultPackageManager } from "./core/package-manager.js";
import { readUserStop } from "./core/session-input-stop.js";
import { getSessionArtifactPath } from "./core/session-manager.js";
import { SettingsManager } from "./core/settings-manager.js";
import {
	DaemonCapabilityUnavailableError,
	DaemonClient,
	type DaemonCommandBody,
	DaemonCommandNotSentError,
	type DaemonHello,
} from "./modes/daemon/daemon-client.js";
import { DaemonRestartPolicyRefusedError, deserializeDaemonError } from "./modes/daemon/daemon-errors.js";
import {
	DAEMON_PROTOCOL_VERSION,
	DAEMON_SCHEMA_ID,
	DAEMON_UPDATE_RESTART_FORMAT_VERSION,
	type DaemonUpdateRestartManifest,
	type DaemonUpdateRestartSession,
	isUnknownDaemonCommandError,
} from "./modes/daemon/daemon-protocol.js";
import {
	DaemonSocketDirectoryError,
	defaultDaemonSocketPath,
	normalizeSocketPath,
} from "./modes/daemon/daemon-socket.js";
import { readPersistedDaemonFolders } from "./modes/daemon/daemon-supervisor.js";
import {
	acquireDaemonShutdownAdmission,
	persistDaemonStartupFenceFromOwner,
	waitForDaemonStartupFence,
} from "./modes/daemon/daemon-supervisor-ownership.js";
import {
	DAEMON_WORKER_ACTIVE_SESSION_ID_ENV,
	DAEMON_WORKER_SUPERVISOR_SOCKET_ENV,
} from "./modes/daemon/daemon-worker-protocol.js";
import { parseRestartPolicy, type RestartPolicy } from "./modes/daemon/restart-readiness.js";
import { writeFileAtomicSync } from "./utils/atomic-file.js";
import { shouldUseWindowsShell } from "./utils/child-process.js";
import {
	getLatestPiRelease,
	isBaseVersionDowngrade,
	isForkBuild,
	isReleaseUpdateCandidate,
	resolveUpdateChannel,
	type UpdateChannel,
} from "./utils/version-check.js";

export type PackageCommand = "install" | "remove" | "update" | "list";

const UPDATE_RESTART_PREDECESSOR_FENCE_TIMEOUT_MS = 60_000;

type UpdateTarget = { type: "all" } | { type: "self" } | { type: "extensions"; source?: string };

export function isSelfUpdateSource(source: string): boolean {
	return source === "self" || source === "pi" || source === APP_NAME;
}

interface PackageCommandOptions {
	command: PackageCommand;
	source?: string;
	updateTarget?: UpdateTarget;
	local: boolean;
	force: boolean;
	rollback: boolean;
	channel?: UpdateChannel;
	help: boolean;
	daemonSocketPath?: string;
	restartCoordinator: boolean;
	restartStatusPath?: string;
	restartPolicyJson?: string;
	restartOriginActiveSessionId?: string;
	invalidOption?: string;
	invalidArgument?: string;
	missingOptionValue?: string;
	conflictingOptions?: string;
}

function reportSettingsErrors(settingsManager: SettingsManager, context: string): void {
	const errors = settingsManager.drainErrors();
	for (const { scope, error } of errors) {
		console.error(chalk.yellow(`Warning (${context}, ${scope} settings): ${error.message}`));
		if (error.stack) {
			console.error(chalk.dim(error.stack));
		}
	}
}

function getPackageCommandUsage(command: PackageCommand): string {
	switch (command) {
		case "install":
			return `${APP_NAME} package install <source> [--local]`;
		case "remove":
			return `${APP_NAME} package remove <source> [--local]`;
		case "update":
			return `${APP_NAME} update [--force] [--rollback] [--nightly|--stable] or ${APP_NAME} package update [source]`;
		case "list":
			return `${APP_NAME} package list`;
	}
}

function printPackageCommandHelp(command: PackageCommand): void {
	switch (command) {
		case "install":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("install")}

Install a package and add it to settings.

Options:
  --local    Install project-locally (${CONFIG_DIR_NAME}/settings.json)

Examples:
  ${APP_NAME} package install npm:@foo/bar
  ${APP_NAME} package install git:github.com/user/repo
  ${APP_NAME} package install git:git@github.com:user/repo
  ${APP_NAME} package install https://github.com/user/repo
  ${APP_NAME} package install ssh://git@github.com/user/repo
  ${APP_NAME} package install ./local/path
`);
			return;

		case "remove":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("remove")}

Remove a package and its source from settings.

Options:
  --local    Remove from project settings (${CONFIG_DIR_NAME}/settings.json)

Examples:
  ${APP_NAME} package remove npm:@foo/bar
`);
			return;

		case "update":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("update")}

Update ${APP_NAME} or installed packages.

Options:
  --self                  Update ${APP_NAME} only
  --extensions            Update installed packages only
  --extension <source>    Update one package only
  --force                 Reinstall ${APP_NAME} even if the current version is latest
  --rollback              Restore the previous compiled release
  --nightly               Switch updates to the nightly channel (unreleased builds, may be broken)
  --stable                Return updates to the stable channel
  --daemon-socket <path>  Restart the daemon listening on this exact socket

Commands:
  ${APP_NAME} update                Update ${APP_NAME}
  ${APP_NAME} package update        Update installed packages
  ${APP_NAME} package update <source> Update one package
`);
			return;

		case "list":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("list")}

List installed packages from user and project settings.
`);
			return;
	}
}

function parsePackageCommand(args: string[]): PackageCommandOptions | undefined {
	const [rawCommand, ...rest] = args;
	let command: PackageCommand | undefined;
	if (rawCommand === "uninstall") {
		command = "remove";
	} else if (rawCommand === "install" || rawCommand === "remove" || rawCommand === "update" || rawCommand === "list") {
		command = rawCommand;
	}
	if (!command) {
		return undefined;
	}

	let local = false;
	let force = false;
	let rollback = false;
	let channel: UpdateChannel | undefined;
	let help = false;
	let invalidOption: string | undefined;
	let invalidArgument: string | undefined;
	let missingOptionValue: string | undefined;
	let conflictingOptions: string | undefined;
	let source: string | undefined;
	let selfFlag = false;
	let extensionsFlag = false;
	let extensionFlagSource: string | undefined;
	let daemonSocketPath: string | undefined;
	let restartCoordinator = false;
	let restartStatusPath: string | undefined;
	let restartPolicyJson: string | undefined;
	let restartOriginActiveSessionId: string | undefined;

	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index];
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}

		if (arg === "--local") {
			if (command === "install" || command === "remove") {
				local = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--self") {
			if (command === "update") {
				selfFlag = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--extensions") {
			if (command === "update") {
				extensionsFlag = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--force") {
			if (command === "update") {
				force = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}
		if (arg === "--rollback") {
			if (command === "update") {
				rollback = true;
				selfFlag = true;
			} else invalidOption = invalidOption ?? arg;
			continue;
		}

		if (arg === "--nightly" || arg === "--stable") {
			if (command !== "update") {
				invalidOption = invalidOption ?? arg;
				continue;
			}
			const requested: UpdateChannel = arg === "--nightly" ? "nightly" : "stable";
			if (channel && channel !== requested) {
				conflictingOptions = conflictingOptions ?? "--nightly and --stable cannot be combined";
			}
			channel = requested;
			continue;
		}

		if (arg === "--daemon-socket") {
			if (command !== "update") {
				invalidOption = invalidOption ?? arg;
				continue;
			}
			const value = rest[index + 1];
			if (!value || value.startsWith("-")) {
				missingOptionValue = missingOptionValue ?? arg;
			} else if (daemonSocketPath) {
				conflictingOptions = conflictingOptions ?? "--daemon-socket can only be provided once";
				index++;
			} else {
				daemonSocketPath = normalizeSocketPath(value);
				index++;
			}
			continue;
		}

		if (arg === DAEMON_UPDATE_RESTART_COORDINATOR_FLAG) {
			if (command === "update") {
				restartCoordinator = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (
			arg === DAEMON_UPDATE_RESTART_STATUS_FLAG ||
			arg === DAEMON_UPDATE_RESTART_ORIGIN_FLAG ||
			arg === DAEMON_UPDATE_RESTART_POLICY_FLAG
		) {
			if (command !== "update") {
				invalidOption = invalidOption ?? arg;
				continue;
			}
			const value = rest[index + 1];
			if (!value || value.startsWith("-")) {
				missingOptionValue = missingOptionValue ?? arg;
				continue;
			}
			if (arg === DAEMON_UPDATE_RESTART_STATUS_FLAG) {
				restartStatusPath = value;
			} else if (arg === DAEMON_UPDATE_RESTART_POLICY_FLAG) {
				restartPolicyJson = value;
			} else {
				restartOriginActiveSessionId = value;
			}
			index++;
			continue;
		}

		if (arg === "--extension") {
			if (command !== "update") {
				invalidOption = invalidOption ?? arg;
				continue;
			}

			const value = rest[index + 1];
			if (!value || value.startsWith("-")) {
				missingOptionValue = missingOptionValue ?? arg;
			} else if (extensionFlagSource) {
				conflictingOptions = conflictingOptions ?? "--extension can only be provided once";
				index++;
			} else {
				extensionFlagSource = value;
				index++;
			}
			continue;
		}

		if (arg.startsWith("-")) {
			invalidOption = invalidOption ?? arg;
			continue;
		}

		if (!source) {
			source = arg;
		} else {
			invalidArgument = invalidArgument ?? arg;
		}
	}

	let updateTarget: UpdateTarget | undefined;
	if (command === "update") {
		if (extensionFlagSource) {
			if (selfFlag || extensionsFlag) {
				conflictingOptions = conflictingOptions ?? "--extension cannot be combined with --self or --extensions";
			}
			if (source) {
				conflictingOptions = conflictingOptions ?? "--extension cannot be combined with a positional source";
			}
			updateTarget = { type: "extensions", source: extensionFlagSource };
		} else if (source) {
			const sourceIsSelf = isSelfUpdateSource(source);
			if (sourceIsSelf) {
				updateTarget = extensionsFlag ? { type: "all" } : { type: "self" };
			} else {
				if (extensionsFlag || selfFlag) {
					conflictingOptions =
						conflictingOptions ?? "positional update targets cannot be combined with --self or --extensions";
				}
				updateTarget = { type: "extensions", source };
			}
		} else if (selfFlag && extensionsFlag) {
			updateTarget = { type: "all" };
		} else if (selfFlag) {
			updateTarget = { type: "self" };
		} else if (extensionsFlag) {
			updateTarget = { type: "extensions" };
		} else {
			updateTarget = { type: "all" };
		}
	}

	if (rollback && (extensionsFlag || extensionFlagSource || (source && !isSelfUpdateSource(source))))
		conflictingOptions = "--rollback only applies to Prime Agent itself";
	if (channel && (extensionsFlag || extensionFlagSource || (source && !isSelfUpdateSource(source))))
		conflictingOptions = conflictingOptions ?? "--nightly and --stable only apply to Prime Agent itself";
	return {
		command,
		source,
		updateTarget,
		local,
		force,
		rollback,
		channel,
		help,
		daemonSocketPath,
		restartCoordinator,
		restartStatusPath,
		restartPolicyJson,
		restartOriginActiveSessionId,
		invalidOption,
		invalidArgument,
		missingOptionValue,
		conflictingOptions,
	};
}

function updateTargetIncludesSelf(target: UpdateTarget): boolean {
	return target.type === "all" || target.type === "self";
}

function updateTargetIncludesExtensions(target: UpdateTarget): boolean {
	return target.type === "all" || target.type === "extensions";
}

export function resolveUpdateDaemonSocketPath(explicitSocketPath?: string): string {
	return normalizeSocketPath(
		explicitSocketPath ?? process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV] ?? defaultDaemonSocketPath(),
	);
}

function reportDaemonUpdateRestartStatus(status: DaemonUpdateRestartStatus): void {
	const report = buildDaemonUpdateRestartReport(status);
	for (const message of report.info) {
		console.log(chalk.green(message));
	}
	for (const warning of report.warnings) {
		console.error(chalk.yellow(`Warning: ${warning}`));
	}
}

function printSelfUpdateUnavailable(
	npmCommand?: string[],
	updateSpec = PACKAGE_NAME,
	updatePackageName = updateSpec,
): void {
	console.error(`error: ${APP_NAME} cannot self-update this installation.`);
	console.error(getSelfUpdateUnavailableInstruction(PACKAGE_NAME, npmCommand, updateSpec, updatePackageName));

	const entrypoint = process.argv[1];
	if (entrypoint) {
		console.error("");
		console.error(`Location of pi executable: ${entrypoint}`);
	}
}

function printSelfUpdateFallback(command: SelfUpdateCommand): void {
	console.error(chalk.dim(`If this keeps failing, run this command yourself: ${command.display}`));
}

interface SelfUpdatePlan {
	installSpec: string;
	packageName: string;
	shouldRun: boolean;
	targetVersion?: string;
	command?: SelfUpdateCommand;
	/** The requested channel could not be resolved; nothing was installed and nothing should be persisted. */
	unavailable?: boolean;
}

/** A cancelled or refused self-update: the interactive parent must not relaunch, a shell caller gets a failure. */
function setSelfUpdateAbortedExitCode(): void {
	process.exitCode = process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] === "1" ? SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE : 1;
}

/**
 * The channel's current release has a lower base version than what is installed. Never install
 * it. Without --force that is simply "nothing to update"; with --force it is an explicit request
 * we refuse, since --force is also how a channel switch is scripted without a TTY.
 */
function behindChannelPlan(latestVersion: string, force: boolean, channel: UpdateChannel | undefined): SelfUpdatePlan {
	const plan = { installSpec: PACKAGE_NAME, packageName: PACKAGE_NAME };
	if (force) {
		console.error(
			chalk.red(
				`Refusing to move from v${VERSION} to v${latestVersion}: that is a downgrade, and --force does not override it. ${APP_NAME} was not updated and the update channel was not changed.${isBunBinary ? " Use --rollback to restore the previous compiled release." : ""}`,
			),
		);
		return { ...plan, shouldRun: false, unavailable: true };
	}
	console.log(
		chalk.green(
			`${APP_NAME} v${VERSION} is ahead of the ${resolveUpdateChannel(VERSION, channel)} channel (v${latestVersion}); nothing to update.`,
		),
	);
	return { ...plan, shouldRun: false };
}

function nightlyReleaseUnavailablePlan(): SelfUpdatePlan {
	console.error(
		chalk.red(
			`Could not resolve a nightly release from the release manifest. ${APP_NAME} was not updated and the update channel was not changed.`,
		),
	);
	return { installSpec: PACKAGE_NAME, packageName: PACKAGE_NAME, shouldRun: false, unavailable: true };
}

function setSelfUpdateNoChangeExitCode(): void {
	process.exitCode =
		process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] === "1" ? SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE : undefined;
}

async function getSelfUpdatePlan(force: boolean, rollback = false, channel?: UpdateChannel): Promise<SelfUpdatePlan> {
	// A -beta install with no saved preference is on the nightly channel too; a missing manifest
	// must never push it onto the stable registry package.
	const effectiveChannel = resolveUpdateChannel(VERSION, channel);
	if (isBunBinary) {
		try {
			const plan = await getNativeUpdatePlan({ force, rollback, channel });
			if (plan.refusedDowngradeTo) return behindChannelPlan(plan.refusedDowngradeTo, force, channel);
			if (!plan.command) console.log(chalk.green(`${APP_NAME} is already up to date (v${plan.targetVersion})`));
			return { installSpec: PACKAGE_NAME, packageName: PACKAGE_NAME, shouldRun: !!plan.command, ...plan };
		} catch (error) {
			if (effectiveChannel === "nightly" && error instanceof NativeReleaseUnavailableError)
				return nightlyReleaseUnavailablePlan();
			throw error;
		}
	}
	if (rollback) throw new Error("Rollback is only available for managed compiled installations.");
	try {
		const latestRelease = await getLatestPiRelease(VERSION, { channel });
		// The registry default resolves to the stable package, so a missing nightly manifest must not fall through to it.
		if (!latestRelease && effectiveChannel === "nightly") return nightlyReleaseUnavailablePlan();
		const packageName = latestRelease?.packageName ?? PACKAGE_NAME;
		const installSpec = latestRelease?.installSpec ?? packageName;
		const packageRenameRequiresUpdate = !latestRelease?.installSpec && packageName !== PACKAGE_NAME;
		if (latestRelease && isBaseVersionDowngrade(latestRelease.version, VERSION))
			return behindChannelPlan(latestRelease.version, force, channel);
		if (
			force ||
			!latestRelease ||
			packageRenameRequiresUpdate ||
			isReleaseUpdateCandidate(latestRelease.version, VERSION, channel)
		) {
			return { installSpec, packageName, shouldRun: true, targetVersion: latestRelease?.version };
		}
	} catch {
		if (effectiveChannel === "nightly") return nightlyReleaseUnavailablePlan();
		return { installSpec: PACKAGE_NAME, packageName: PACKAGE_NAME, shouldRun: true };
	}

	console.log(chalk.green(`${APP_NAME} is already up to date (v${VERSION})`));
	return { installSpec: PACKAGE_NAME, packageName: PACKAGE_NAME, shouldRun: false };
}

async function runSelfUpdate(command: SelfUpdateCommand): Promise<void> {
	console.log(chalk.dim(`Updating ${APP_NAME} with ${command.display}...`));
	for (const step of command.steps ?? [command]) {
		await new Promise<void>((resolve, reject) => {
			// Windows package managers are commonly .cmd shims. Use the shell so Node can execute them.
			const child = spawn(step.command, step.args, {
				stdio: "inherit",
				shell: shouldUseWindowsShell(step.command),
			});
			child.on("error", (error) => {
				reject(error);
			});
			child.on("close", (code, signal) => {
				if (code === 0) {
					resolve();
				} else if (signal) {
					reject(new Error(`${step.display} terminated by signal ${signal}`));
				} else {
					reject(new Error(`${step.display} exited with code ${code ?? "unknown"}`));
				}
			});
		});
	}
}

const UPDATE_RESTART_CONTINUATION_PROMPT =
	"Prime Agent restarted after an update. Continue the interrupted task from the saved transcript and restored tool/kernel state. Inspect current state before retrying commands when needed.";

const UPDATE_SESSION_LOSS_COPY: DaemonSessionLossCopy = {
	busyDetail(count) {
		const { noun, pronoun } = pluralizeSessions(count);
		return `Prime Agent has ${count} busy ${noun}. After the update installs, it will stop ${pronoun}, restart its background service, and resume interrupted work.`;
	},
	unlistableDetail:
		"Running agents could not be listed. After the update installs, Prime Agent will stop resident agents, restart its background service, and resume interrupted work where possible.",
	question: "Continue?",
	nonTtyHint: "Re-run with --force to proceed.",
};

// Returns false when the update should be aborted to avoid terminating live sessions.
function confirmDaemonSessionLossBeforeUpdate(probe: RunningDaemonProbe, force: boolean): Promise<boolean> {
	return confirmDaemonSessionLoss(probe, { force, copy: UPDATE_SESSION_LOSS_COPY });
}

function daemonProbeMayHaveBusySessions(probe: RunningDaemonProbe): boolean {
	return (
		probe.reachable &&
		(probe.activeSessions === undefined ||
			(probe.busyClientOwnedSessionCount ?? 0) > 0 ||
			probe.activeSessions.some(isSessionBusy))
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringEnum(value: unknown, allowed: readonly string[]): boolean {
	return typeof value === "string" && allowed.includes(value);
}

function readString(value: unknown, fieldName: string): string {
	if (typeof value !== "string") {
		throw new Error(`Daemon update restart response is missing ${fieldName}`);
	}
	return value;
}

function readOptionalString(value: unknown, fieldName: string): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`Daemon update restart response is missing ${fieldName}`);
	}
	return value;
}

function readBoolean(value: unknown, fieldName: string): boolean {
	if (typeof value !== "boolean") {
		throw new Error(`Daemon update restart response is missing ${fieldName}`);
	}
	return value;
}

function readNumber(value: unknown, fieldName: string): number {
	if (typeof value !== "number") {
		throw new Error(`Daemon update restart response is missing ${fieldName}`);
	}
	return value;
}

function readOptionalStringRecord(value: unknown, fieldName: string): Record<string, string> | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isRecord(value) || !Object.values(value).every((entry): entry is string => typeof entry === "string")) {
		throw new Error(`Daemon update restart response is missing ${fieldName}`);
	}
	return value as Record<string, string>;
}

function isMessageContentBlock(value: unknown): value is TextContent | ImageContent {
	return (
		isRecord(value) &&
		((value.type === "text" && typeof value.text === "string") ||
			(value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"))
	);
}

function isImageContent(value: unknown): value is ImageContent {
	return isMessageContentBlock(value) && value.type === "image";
}

function isCustomMessage(value: unknown): value is CustomMessage {
	return (
		isRecord(value) &&
		value.role === "custom" &&
		typeof value.customType === "string" &&
		(typeof value.content === "string" ||
			(Array.isArray(value.content) && value.content.every(isMessageContentBlock))) &&
		typeof value.display === "boolean" &&
		typeof value.timestamp === "number"
	);
}

function isUserMessage(value: unknown): value is UserMessage {
	return (
		isRecord(value) &&
		value.role === "user" &&
		(typeof value.content === "string" ||
			(Array.isArray(value.content) && value.content.every(isMessageContentBlock))) &&
		typeof value.timestamp === "number"
	);
}

function isQueuedAgentMessage(value: unknown): value is UserMessage | CustomMessage {
	return isUserMessage(value) || isCustomMessage(value);
}

function readCustomMessages(value: unknown, fieldName: string): CustomMessage[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every(isCustomMessage)) {
		throw new Error(`Daemon update restart response is missing ${fieldName}`);
	}
	return value;
}

function isSessionActionRecoveryAction(value: unknown): value is SessionActionRecoverySnapshot["actions"][number] {
	if (
		!isRecord(value) ||
		typeof value.id !== "string" ||
		typeof value.source !== "string" ||
		(value.delivery !== "next_turn_boundary" && value.delivery !== "when_run_idle") ||
		(value.priority !== undefined && !isStringEnum(value.priority, ["pinned", "user", "background"])) ||
		(value.wake !== "immediate" && value.wake !== "on_lower_boundary" && value.wake !== "external_resume") ||
		!isRecord(value.payload) ||
		typeof value.payload.text !== "string" ||
		(value.payload.images !== undefined &&
			(!Array.isArray(value.payload.images) || !value.payload.images.every(isImageContent)))
	) {
		return false;
	}
	if (value.payload.kind === "session_command") return isSessionSlashCommand(value.payload.command);
	return (
		value.payload.kind === "turn" &&
		Array.isArray(value.payload.records) &&
		value.payload.records.filter((record) => isRecord(record) && record.role === "primary").length === 1 &&
		value.payload.records.every(
			(record) =>
				isRecord(record) &&
				typeof record.id === "string" &&
				(record.role === "primary" || record.role === "prefix" || record.role === "next_turn") &&
				(record.recovered === undefined || record.recovered === true) &&
				record.ownerActionId === value.id &&
				isQueuedAgentMessage(record.message),
		) &&
		(value.payload.content === undefined ||
			(Array.isArray(value.payload.content) && value.payload.content.every(isMessageContentBlock))) &&
		(value.payload.customMessage === undefined || isCustomMessage(value.payload.customMessage)) &&
		isRecord(value.payload.executionPolicy) &&
		isRecord(value.payload.executionPolicy.preparation) &&
		isStringEnum(value.payload.executionPolicy.preparation.initialRefineBarrier, ["always", "ifInFlight", "skip"]) &&
		typeof value.payload.executionPolicy.preparation.flushPendingBashBeforeValidation === "boolean" &&
		typeof value.payload.executionPolicy.preparation.validateModelAndAuth === "boolean" &&
		typeof value.payload.executionPolicy.preparation.awaitPendingModelSelection === "boolean" &&
		isStringEnum(value.payload.executionPolicy.preparation.preTurnCompaction, [
			"beforeModelSelection",
			"afterModelSelection",
			"skip",
		]) &&
		isStringEnum(value.payload.executionPolicy.preparation.finalRefineBarrier, ["always", "ifInFlight", "skip"]) &&
		typeof value.payload.executionPolicy.runBeforeAgentStart === "boolean" &&
		isStringEnum(value.payload.executionPolicy.nextTurnContextTiming, ["preparation", "commit", "skip"]) &&
		typeof value.payload.executionPolicy.preserveEmptyExtensionPrompt === "boolean" &&
		typeof value.payload.executionPolicy.completionIncludesRetryChain === "boolean" &&
		typeof value.payload.queueVisible === "boolean" &&
		typeof value.payload.acceptedAgentMessage === "boolean" &&
		typeof value.payload.acceptedBeforeCompletion === "boolean"
	);
}

function parseSessionActionRecoverySnapshot(value: unknown): SessionActionRecoverySnapshot {
	if (!isRecord(value)) throw new Error("Daemon update restart response contains invalid session actions");
	if (value.formatVersion !== SESSION_ACTION_RECOVERY_FORMAT_VERSION) {
		throw new Error(`Unsupported session action recovery format version: ${String(value.formatVersion)}`);
	}
	if (!Array.isArray(value.actions) || !value.actions.every(isSessionActionRecoveryAction)) {
		throw new Error("Daemon update restart response is missing session actions");
	}
	return {
		formatVersion: SESSION_ACTION_RECOVERY_FORMAT_VERSION,
		actions: value.actions,
	};
}

function parseDaemonUpdateRestartRuntimeMetadata(value: unknown): AgentSessionRuntimeMetadata | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isRecord(value)) {
		throw new Error("Daemon update restart response contains invalid runtime metadata");
	}
	const kind = readString(value.kind, "runtimeMetadata.kind");
	if (kind !== "top-level" && kind !== "subagent") {
		throw new Error("Daemon update restart response contains invalid runtime metadata kind");
	}
	const parentActiveSessionId = readOptionalString(
		value.parentActiveSessionId,
		"runtimeMetadata.parentActiveSessionId",
	);
	const parentSessionId = readOptionalString(value.parentSessionId, "runtimeMetadata.parentSessionId");
	const parentSessionFile = readOptionalString(value.parentSessionFile, "runtimeMetadata.parentSessionFile");
	const rlmChildId = readOptionalString(value.rlmChildId, "runtimeMetadata.rlmChildId");
	const rlmParentNodeId = readOptionalString(value.rlmParentNodeId, "runtimeMetadata.rlmParentNodeId");
	const prompt = readOptionalString(value.prompt, "runtimeMetadata.prompt");
	const spawnCode = readOptionalString(value.spawnCode, "runtimeMetadata.spawnCode");
	const sessionDir = readOptionalString(value.sessionDir, "runtimeMetadata.sessionDir");
	return {
		kind,
		createdAt: readNumber(value.createdAt, "runtimeMetadata.createdAt"),
		...(parentActiveSessionId ? { parentActiveSessionId } : {}),
		...(parentSessionId ? { parentSessionId } : {}),
		...(parentSessionFile ? { parentSessionFile } : {}),
		...(rlmChildId ? { rlmChildId } : {}),
		...(rlmParentNodeId ? { rlmParentNodeId } : {}),
		...(prompt ? { prompt } : {}),
		...(spawnCode ? { spawnCode } : {}),
		...(sessionDir ? { sessionDir } : {}),
	};
}

function parseDaemonUpdateRestartSession(value: unknown): DaemonUpdateRestartSession {
	if (!isRecord(value)) {
		throw new Error("Daemon update restart response contains an invalid session");
	}
	const queue = value.queue;
	if (!isRecord(queue)) {
		throw new Error("Daemon update restart response contains an invalid queue");
	}
	const config = value.config;
	if (!isRecord(config)) {
		throw new Error("Daemon update restart response contains an invalid session config");
	}
	const clientEnv = readOptionalStringRecord(value.clientEnv, "clientEnv");
	const runtimeMetadata = parseDaemonUpdateRestartRuntimeMetadata(value.runtimeMetadata);
	return {
		activeSessionId: readString(value.activeSessionId, "activeSessionId"),
		sessionId: readString(value.sessionId, "sessionId"),
		sessionFile: readString(value.sessionFile, "sessionFile"),
		cwd: readString(value.cwd, "cwd"),
		config: config as DaemonUpdateRestartSession["config"],
		...(runtimeMetadata ? { runtimeMetadata } : {}),
		...(clientEnv ? { clientEnv } : {}),
		queue: {
			actions: parseSessionActionRecoverySnapshot(queue.actions),
			nextTurn: readCustomMessages(queue.nextTurn, "queue.nextTurn"),
			...(queue.ordinaryNextTurn !== undefined
				? { ordinaryNextTurn: readCustomMessages(queue.ordinaryNextTurn, "queue.ordinaryNextTurn") }
				: {}),
		},
		shouldResume: readBoolean(value.shouldResume, "shouldResume"),
		wasStreaming: readBoolean(value.wasStreaming, "wasStreaming"),
		wasCompacting: readBoolean(value.wasCompacting, "wasCompacting"),
		wasBashRunning: readBoolean(value.wasBashRunning, "wasBashRunning"),
		hadRunningRlmChildren: readBoolean(value.hadRunningRlmChildren, "hadRunningRlmChildren"),
		wasRetrying: readBoolean(value.wasRetrying, "wasRetrying"),
		hadAcceptedPromptInFlight: readBoolean(value.hadAcceptedPromptInFlight, "hadAcceptedPromptInFlight"),
	};
}

const RESTORE_STEPS = [
	"append_custom_message",
	"restore_next_turn",
	"stage_next_turn",
	"restore_actions",
	"prompt",
	"resume_queue",
] as const;
type RestoreStep = (typeof RESTORE_STEPS)[number];

interface SessionRestoreProgress {
	activeSessionId?: string;
	completed: RestoreStep[];
	inFlight?: RestoreStep;
	complete?: boolean;
}

interface PreparedRestartManifest extends DaemonUpdateRestartManifest {
	recovery?: {
		ownerToken?: string;
		successorStarted: boolean;
		entries: SessionRestoreProgress[];
		releaseReason?: string;
	};
}

function isRestoreStep(value: unknown): value is RestoreStep {
	return RESTORE_STEPS.some((step) => step === value);
}

function parseRestoreProgress(value: unknown, total: number): PreparedRestartManifest["recovery"] {
	if (value === undefined) return undefined;
	if (
		!isRecord(value) ||
		typeof value.successorStarted !== "boolean" ||
		!Array.isArray(value.entries) ||
		value.entries.length !== total
	) {
		throw new Error("Invalid restart manifest recovery progress");
	}
	const ownerToken = readOptionalString(value.ownerToken, "recovery.ownerToken");
	const entries = value.entries.map((entry: unknown): SessionRestoreProgress => {
		if (
			!isRecord(entry) ||
			!Array.isArray(entry.completed) ||
			!entry.completed.every(isRestoreStep) ||
			(entry.inFlight !== undefined && !isRestoreStep(entry.inFlight)) ||
			(entry.complete !== undefined && typeof entry.complete !== "boolean")
		) {
			throw new Error("Invalid restart manifest session recovery progress");
		}
		const activeSessionId = readOptionalString(entry.activeSessionId, "recovery.activeSessionId");
		if (
			(!activeSessionId && (entry.complete || entry.completed.length > 0 || entry.inFlight)) ||
			(entry.complete && entry.inFlight)
		) {
			throw new Error("Invalid restart manifest session recovery progress");
		}
		return { activeSessionId, completed: entry.completed, inFlight: entry.inFlight, complete: entry.complete };
	});
	return {
		ownerToken,
		successorStarted: value.successorStarted,
		entries,
		releaseReason: readOptionalString(value.releaseReason, "recovery.releaseReason"),
	};
}

function parseDaemonUpdateRestartManifest(value: unknown): PreparedRestartManifest {
	if (!isRecord(value)) {
		throw new Error("Daemon update restart response is invalid");
	}
	if (value.formatVersion !== DAEMON_UPDATE_RESTART_FORMAT_VERSION) {
		throw new Error(`Unsupported daemon update restart format version: ${String(value.formatVersion)}`);
	}
	const sessions = value.sessions;
	if (!Array.isArray(sessions)) {
		throw new Error("Daemon update restart response is missing sessions");
	}
	const recovery = parseRestoreProgress(value.recovery, sessions.length);
	return {
		formatVersion: DAEMON_UPDATE_RESTART_FORMAT_VERSION,
		createdAt: readString(value.createdAt, "createdAt"),
		sessions: sessions.map(parseDaemonUpdateRestartSession),
		...(recovery ? { recovery } : {}),
	};
}

function clearPreparedDaemonUpdateRestartManifest(socketPath: string, agentDir: string): void {
	for (const manifestPath of [
		getDaemonUpdateRestartManifestPath(socketPath, agentDir),
		getLegacyDaemonUpdateRestartManifestPath(agentDir),
	]) {
		try {
			rmSync(manifestPath, { force: true });
		} catch {
			// Best effort only; the mtime guard below prevents stale fallback use.
		}
	}
}

function readPreparedDaemonUpdateRestartManifest(
	socketPath: string,
	agentDir: string,
	notBeforeMs?: number,
	onUnreadable?: (path: string, reason: string) => void,
): PreparedRestartManifest | undefined {
	for (const manifestPath of [
		getDaemonUpdateRestartManifestPath(socketPath, agentDir),
		getLegacyDaemonUpdateRestartManifestPath(agentDir),
	]) {
		let modifiedAt: number;
		try {
			modifiedAt = statSync(manifestPath).mtimeMs;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		if (notBeforeMs !== undefined && modifiedAt < notBeforeMs - 1000) {
			continue;
		}
		try {
			const parsed = JSON.parse(readFileSync(manifestPath, "utf-8")) as unknown;
			return parseDaemonUpdateRestartManifest(parsed);
		} catch (error) {
			if (!onUnreadable)
				throw new Error(`Could not read restart manifest ${manifestPath}: ${formatUnknownError(error)}`);
			onUnreadable(manifestPath, `could not read restart manifest: ${formatUnknownError(error)}`);
		}
	}
	return undefined;
}

function hasRestorableDaemonUpdateRestart(manifest: DaemonUpdateRestartManifest | undefined): boolean {
	return manifest !== undefined && manifest.sessions.length > 0;
}

function responseHasActiveDaemonSessions(data: unknown): boolean {
	if (!isRecord(data) || !Array.isArray(data.sessions)) {
		return true;
	}
	return data.sessions.length > 0;
}

interface FixedDaemonSupervisorOwnerIdentity {
	supervisorGeneration: string;
	supervisorOwnerToken: string;
	supervisorPid: number;
	supervisorProcessStartId: string;
	supervisorSocketPath: string;
}

function hasFixedDaemonSupervisorOwnerIdentity(value: unknown): value is FixedDaemonSupervisorOwnerIdentity {
	if (!isRecord(value)) {
		return false;
	}
	return (
		typeof value.supervisorGeneration === "string" &&
		typeof value.supervisorOwnerToken === "string" &&
		Number.isInteger(value.supervisorPid) &&
		(value.supervisorPid as number) > 0 &&
		typeof value.supervisorProcessStartId === "string" &&
		typeof value.supervisorSocketPath === "string"
	);
}

async function prepareConnectedDaemonUpdateRestart(
	client: DaemonClient,
	socketPath: string,
	agentDir: string,
	hello: DaemonHello | undefined,
	restartPolicy?: RestartPolicy,
	archiveConflict?: () => void,
): Promise<PreparedRestartManifest> {
	const pendingManifest = readPreparedDaemonUpdateRestartManifest(socketPath, agentDir);
	let startedAt: number | undefined;
	let fixedOwnerIdentity: FixedDaemonSupervisorOwnerIdentity | undefined;
	let fencePersistenceStarted = false;
	const persistPreparedRestartFence = async () => {
		const currentHello = client.hello;
		if (hasFixedDaemonSupervisorOwnerIdentity(currentHello)) {
			fixedOwnerIdentity = currentHello;
		}
		if (!fixedOwnerIdentity) {
			return;
		}
		fencePersistenceStarted = true;
		await persistDaemonStartupFenceFromOwner(socketPath, fixedOwnerIdentity);
	};
	try {
		if (hasFixedDaemonSupervisorOwnerIdentity(hello)) {
			fixedOwnerIdentity = hello;
		}
		if (pendingManifest && pendingManifest.sessions.length > 0) {
			const listResponse = await client.request({ type: "list" }, 30000);
			if (!listResponse.success) throw new Error(`Could not verify pending restart: ${listResponse.error}`);
			if (restartPolicy)
				throw new DaemonRestartPolicyRefusedError("A previous restart is pending; use --force to resume it");
			if (pendingManifest.recovery || responseHasActiveDaemonSessions(listResponse.data)) {
				if (
					!pendingManifest.recovery &&
					archiveConflict &&
					isRecord(listResponse.data) &&
					Array.isArray(listResponse.data.sessions)
				) {
					archiveConflict();
				} else {
					throw new Error(
						"A previous restart is pending; cannot prepare while there are active sessions or partial recovery",
					);
				}
			} else {
				await persistPreparedRestartFence();
				return pendingManifest;
			}
		}
		clearPreparedDaemonUpdateRestartManifest(socketPath, agentDir);
		startedAt = Date.now();
		const response = await client.request(
			{ type: "prepare_update_restart", ...(restartPolicy ? { restartPolicy } : {}) },
			120000,
		);
		if (!response.success) {
			throw restartPolicy ? deserializeDaemonError(response) : new Error(response.error);
		}
		const manifest = parseDaemonUpdateRestartManifest(response.data);
		await persistPreparedRestartFence();
		return manifest;
	} catch (error) {
		if (fencePersistenceStarted || error instanceof DaemonRestartPolicyRefusedError) {
			throw error;
		}
		if (startedAt !== undefined) {
			const fallback = readPreparedDaemonUpdateRestartManifest(socketPath, agentDir, startedAt);
			if (fallback) {
				await persistPreparedRestartFence();
				return fallback;
			}
		}
		throw error;
	}
}

export async function prepareDaemonUpdateRestart(
	socketPath: string,
	agentDir: string,
): Promise<DaemonUpdateRestartManifest> {
	const pendingManifest = readPreparedDaemonUpdateRestartManifest(socketPath, agentDir);
	const client = new DaemonClient(socketPath);
	let connected = false;
	try {
		await client.connect(1000);
		connected = true;
		const hello = await client.waitForHello(2000).catch(() => undefined);
		return await prepareConnectedDaemonUpdateRestart(client, socketPath, agentDir, hello);
	} catch (error) {
		if (error instanceof DaemonSocketDirectoryError) throw error;
		if (!connected && pendingManifest && pendingManifest.sessions.length > 0) {
			return pendingManifest;
		}
		throw error;
	} finally {
		client.close();
	}
}

function readCreatedActiveSessionId(value: unknown): string {
	if (!isDaemonSessionSummary(value) || typeof value.activeSessionId !== "string") {
		throw new Error("Daemon returned an invalid session create response");
	}
	return value.activeSessionId;
}

interface RestoreDaemonUpdateRestartSessionResult {
	restored: boolean;
	resumed: boolean;
	failureMessage?: string;
}

interface RestoreDaemonUpdateRestartResult extends DaemonUpdateRestartCounts {
	failures: DaemonUpdateRestartFailure[];
}

function remapDaemonUpdateRestartRuntimeMetadata(
	session: DaemonUpdateRestartSession,
	restoredActiveSessionIds: ReadonlyMap<string, string>,
): AgentSessionRuntimeMetadata | undefined {
	const metadata = session.runtimeMetadata;
	if (!metadata) {
		return undefined;
	}
	if (metadata.kind !== "subagent") {
		return metadata;
	}
	const { parentActiveSessionId: oldParentActiveSessionId, ...runtimeMetadata } = metadata;
	const parentActiveSessionId = oldParentActiveSessionId
		? restoredActiveSessionIds.get(oldParentActiveSessionId)
		: undefined;
	return {
		...runtimeMetadata,
		...(parentActiveSessionId ? { parentActiveSessionId } : {}),
	};
}

function isSessionResumed(progress: SessionRestoreProgress): boolean {
	return progress.completed.includes("prompt") || progress.completed.includes("resume_queue");
}

async function restoreDaemonUpdateRestartSession(
	client: DaemonClient,
	session: DaemonUpdateRestartSession,
	progress: SessionRestoreProgress,
	checkpoint: () => void,
	restoredActiveSessionIds: Map<string, string>,
	restartOriginActiveSessionId?: string,
): Promise<RestoreDaemonUpdateRestartSessionResult> {
	if (progress.complete) return { restored: true, resumed: isSessionResumed(progress) };
	if (progress.inFlight) {
		return {
			restored: false,
			resumed: isSessionResumed(progress),
			failureMessage: `${progress.inFlight}: previous outcome unknown; inspect session before replay`,
		};
	}
	const metadata = session.runtimeMetadata;
	const config =
		metadata?.kind === "subagent"
			? { ...session.config, sessionDir: metadata.sessionDir ?? dirname(session.sessionFile) }
			: session.config;
	if (!progress.activeSessionId) {
		const runtimeMetadata = remapDaemonUpdateRestartRuntimeMetadata(session, restoredActiveSessionIds);
		const createResponse = await client.request(
			{
				type: "create",
				sessionPath: session.sessionFile,
				config,
				...(runtimeMetadata ? { runtimeMetadata } : {}),
				...(session.clientEnv ? { env: session.clientEnv } : {}),
			},
			120000,
		);
		if (!createResponse.success)
			return { restored: false, resumed: false, failureMessage: `create: ${createResponse.error}` };
		progress.activeSessionId = readCreatedActiveSessionId(createResponse.data);
		checkpoint();
	}
	const activeSessionId = progress.activeSessionId;
	restoredActiveSessionIds.set(session.activeSessionId, activeSessionId);
	const failures: string[] = [];
	const runStep = async (command: DaemonCommandBody & { type: RestoreStep }, timeoutMs: number): Promise<boolean> => {
		const step = command.type;
		if (progress.completed.includes(step)) return true;
		progress.inFlight = step;
		try {
			checkpoint();
		} catch (error) {
			progress.inFlight = undefined;
			throw error;
		}
		const clearInFlight = () => {
			progress.inFlight = undefined;
			try {
				checkpoint();
			} catch (error) {
				progress.inFlight = step;
				if (progress.completed.at(-1) === step) progress.completed.pop();
				throw error;
			}
		};
		const response = await client.request(command, timeoutMs).catch((error: unknown) => {
			if (
				error instanceof DaemonCommandNotSentError ||
				(error instanceof DaemonCapabilityUnavailableError && !error.afterReconnect)
			)
				clearInFlight();
			throw error;
		});
		if (
			!response.success &&
			(!client.hello || !isCurrentDaemon(client.hello) || response.errorInfo?.code === "command_result_uncertain")
		)
			throw new Error(response.error);
		if (response.success) progress.completed.push(step);
		clearInFlight();
		if (!response.success) failures.push(`${step}: ${response.error}`);
		return response.success;
	};
	if (
		session.activeSessionId === restartOriginActiveSessionId &&
		!progress.completed.includes("append_custom_message")
	) {
		// This notice is informational; it must not prevent actual recovery. Do not replay it after a failed attempt.
		progress.completed.push("append_custom_message");
		checkpoint();
		try {
			const noticeResponse = await client.request(
				{
					type: "append_custom_message",
					activeSessionId,
					message: {
						customType: "prime-agent.update_complete",
						content: `[update-complete]\n\nPrime Agent updated to v${VERSION}. This daemon session was restored after the update.`,
						display: true,
						details: { version: VERSION },
					},
				},
				30000,
			);
			if (!noticeResponse.success) throw new Error(noticeResponse.error);
		} catch (error) {
			console.error(
				chalk.yellow(
					`Warning: could not record update completion in ${session.sessionFile}: ${formatUnknownError(error)}`,
				),
			);
		}
	}
	const messages = [...(session.queue.ordinaryNextTurn ?? []), ...session.queue.nextTurn];
	const { ordinary, recovered } = classifyNextTurnContext(messages);
	const hasContext = recovered.length > 0 || ordinary.length > 0;
	if (hasContext && !client.hello) await client.waitForHello();
	const stageNextTurn =
		hasContext &&
		!progress.completed.includes("restore_next_turn") &&
		(progress.completed.includes("stage_next_turn") ||
			(!progress.completed.includes("restore_actions") &&
				client.supportsServerCapability("staged_next_turn_recovery")));
	if (hasContext) {
		const nextTurnRestored = await runStep(
			stageNextTurn
				? {
						type: "stage_next_turn",
						activeSessionId,
						messages: recovered,
						...(ordinary.length > 0 ? { ordinaryMessages: ordinary } : {}),
					}
				: { type: "restore_next_turn", activeSessionId, messages },
			30000,
		);
		if (stageNextTurn && !nextTurnRestored) {
			return { restored: false, resumed: isSessionResumed(progress), failureMessage: failures.join("; ") };
		}
	}
	const artifactDir = getSessionArtifactPath(config.sessionDir ?? dirname(session.sessionFile), session.sessionId);
	const stopped = readUserStop(artifactDir).status !== "missing";
	const actions = session.queue.actions;
	const restoredActions =
		(stageNextTurn || (session.shouldResume && actions.actions.length > 0)) &&
		(await runStep({ type: "restore_actions", activeSessionId, snapshot: actions }, 30000));
	if (stageNextTurn && !restoredActions) {
		return { restored: false, resumed: isSessionResumed(progress), failureMessage: failures.join("; ") };
	}
	const restoredTerminalNotices = stageNextTurn && recovered.some(isRlmTerminalNotice);
	if (!stopped && (session.shouldResume || restoredTerminalNotices)) {
		const needsContinuationPrompt =
			session.wasStreaming ||
			session.wasCompacting ||
			session.wasBashRunning ||
			session.hadRunningRlmChildren ||
			session.wasRetrying ||
			session.hadAcceptedPromptInFlight;
		const restoredQueuedWork = (actions.actions.length > 0 || restoredTerminalNotices) && restoredActions;
		const restoredAcceptedTurn =
			restoredQueuedWork &&
			session.queue.actions.actions.some(
				(action) =>
					action.payload.kind === "turn" &&
					!action.payload.queueVisible &&
					action.payload.acceptedBeforeCompletion,
			);
		const prompted =
			needsContinuationPrompt &&
			!progress.completed.includes("resume_queue") &&
			!restoredAcceptedTurn &&
			(await runStep(
				{
					type: "prompt",
					activeSessionId,
					message: UPDATE_RESTART_CONTINUATION_PROMPT,
					expandPromptTemplates: false,
					...(client.supportsServerCapability("staged_next_turn_recovery") ? { recoveryContinuation: true } : {}),
				},
				120000,
			));
		const promptIndex = progress.completed.indexOf("prompt");
		const actionsRestoredAfterPrompt =
			promptIndex >= 0 && promptIndex < progress.completed.indexOf("restore_actions");
		if (restoredQueuedWork && (!prompted || actionsRestoredAfterPrompt)) {
			await runStep({ type: "resume_queue", activeSessionId }, 30000);
		}
	}
	if (failures.length > 0) {
		return { restored: false, resumed: isSessionResumed(progress), failureMessage: failures.join("; ") };
	}
	progress.complete = true;
	checkpoint();
	return { restored: true, resumed: isSessionResumed(progress) };
}

async function restoreDaemonUpdateRestart(
	socketPath: string,
	manifest: PreparedRestartManifest,
	agentDir: string,
	ownerToken: string | undefined,
	successorStarted: boolean,
	restartOriginActiveSessionId?: string,
	onProgress?: (progress: RestoreDaemonUpdateRestartResult) => void,
): Promise<RestoreDaemonUpdateRestartResult> {
	const restoredActiveSessionIds = new Map<string, string>();
	if (manifest.sessions.length === 0) {
		return { total: 0, restored: 0, resumed: 0, failed: 0, failures: [] };
	}
	manifest.recovery ??= {
		ownerToken,
		successorStarted,
		entries: manifest.sessions.map((): SessionRestoreProgress => ({ completed: [] })),
	};
	const recovery = manifest.recovery;
	const path = getDaemonUpdateRestartManifestPath(socketPath, agentDir);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const checkpoint = () =>
		writeFileAtomicSync(path, `${JSON.stringify({ ...manifest, recovery })}\n`, {
			mode: 0o600,
			fsync: true,
			fsyncDir: true,
		});
	for (const [index, session] of manifest.sessions.entries()) {
		const activeSessionId = recovery.entries[index]?.activeSessionId;
		if (activeSessionId) restoredActiveSessionIds.set(session.activeSessionId, activeSessionId);
	}
	const client = new DaemonClient(socketPath);
	let restored = 0;
	let resumed = 0;
	const failures: DaemonUpdateRestartFailure[] = [];
	try {
		checkpoint();
		await client.connect(10000);
		if (ownerToken && (await client.waitForHello(2000)).supervisorOwnerToken !== ownerToken) {
			throw new Error("Recovery daemon identity changed before restoring");
		}
		// readQueuedSessionProgress relies on this serial manifest order and on the counts.total that
		// runDaemonUpdateRestartCoordinator publishes at "restoring".
		for (const [index, session] of manifest.sessions.entries()) {
			const entry = recovery.entries[index]!;
			try {
				const result = await restoreDaemonUpdateRestartSession(
					client,
					session,
					entry,
					checkpoint,
					restoredActiveSessionIds,
					restartOriginActiveSessionId,
				);
				if (result.restored) {
					restored++;
				}
				if (result.resumed) {
					resumed++;
				}
				if (!result.restored) {
					failures.push({
						sessionFile: session.sessionFile,
						message: result.failureMessage ?? "unknown restore error",
					});
				}
			} catch (error: unknown) {
				const message = `${entry.inFlight ? `${entry.inFlight}: ` : ""}${formatUnknownError(error)}`;
				console.error(chalk.yellow(`Warning: could not restore ${session.sessionFile}: ${message}`));
				if (isSessionResumed(entry)) resumed++;
				failures.push({ sessionFile: session.sessionFile, message });
			}
			onProgress?.({
				total: manifest.sessions.length,
				restored,
				resumed,
				failed: failures.length,
				failures: [...failures],
			});
		}
	} finally {
		client.close();
	}
	console.log(chalk.green(`Restored ${restored} agent session${restored === 1 ? "" : "s"}`));
	if (resumed > 0) {
		console.log(chalk.green(`Resumed ${resumed} interrupted session${resumed === 1 ? "" : "s"}`));
	}
	return {
		total: manifest.sessions.length,
		restored,
		resumed,
		failed: manifest.sessions.length - restored,
		failures,
	};
}

function formatUnknownError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function processIdentityFromDaemonHello(
	hello: DaemonHello | undefined,
): DaemonUpdateRestartProcessIdentity | undefined {
	if (!hello?.supervisorPid || !Number.isInteger(hello.supervisorPid) || hello.supervisorPid <= 0) {
		return undefined;
	}
	return {
		pid: hello.supervisorPid,
		...(hello.supervisorProcessStartId ? { processStartId: hello.supervisorProcessStartId } : {}),
		...(hello.supervisorGeneration ? { supervisorGeneration: hello.supervisorGeneration } : {}),
		...(hello.supervisorOwnerToken ? { supervisorOwnerToken: hello.supervisorOwnerToken } : {}),
	};
}

function isCurrentDaemon(hello: DaemonHello): boolean {
	return (
		hello.protocol.version === DAEMON_PROTOCOL_VERSION &&
		hello.schemaId === DAEMON_SCHEMA_ID &&
		hello.appVersion === VERSION
	);
}

function validateReplacementDaemon(
	socketPath: string,
	hello: DaemonHello,
	predecessor: DaemonUpdateRestartProcessIdentity | undefined,
): DaemonUpdateRestartProcessIdentity {
	if (!isCurrentDaemon(hello)) {
		throw new Error(
			`Replacement daemon is v${hello.appVersion}/proto${hello.protocol.version}/schema ${hello.schemaId ?? "legacy"}, ` +
				`expected v${VERSION}/proto${DAEMON_PROTOCOL_VERSION}/schema ${DAEMON_SCHEMA_ID}`,
		);
	}
	if (
		!hello.supervisorSocketPath ||
		normalizeSocketPath(hello.supervisorSocketPath) !== normalizeSocketPath(socketPath)
	) {
		throw new Error(`Replacement daemon identity does not match ${socketPath}`);
	}
	const successor = processIdentityFromDaemonHello(hello);
	if (!successor?.supervisorGeneration || !successor.supervisorOwnerToken) {
		throw new Error(`Replacement daemon on ${socketPath} did not provide an identity fence`);
	}
	if (
		predecessor &&
		((predecessor.supervisorGeneration !== undefined &&
			successor.supervisorGeneration === predecessor.supervisorGeneration) ||
			(predecessor.supervisorOwnerToken !== undefined &&
				successor.supervisorOwnerToken === predecessor.supervisorOwnerToken) ||
			(successor.pid === predecessor.pid &&
				predecessor.processStartId !== undefined &&
				successor.processStartId === predecessor.processStartId))
	) {
		throw new Error(`Replacement daemon on ${socketPath} still has the predecessor identity`);
	}
	return successor;
}

export async function runDaemonUpdateRestartCoordinator(options: {
	socketPath: string;
	agentDir: string;
	statusPath: string;
	originActiveSessionId?: string;
	restartPolicy?: RestartPolicy;
}): Promise<DaemonUpdateRestartStatus> {
	const statusWriter = new DaemonUpdateRestartStatusWriter(
		options.statusPath,
		`${process.pid}-${Date.now()}`,
		options.socketPath,
	);
	const stopStatusHeartbeat = statusWriter.startHeartbeat();
	let lease: Awaited<ReturnType<typeof acquireDaemonUpdateRestartCoordinator>> | undefined;
	let shutdownAdmission: Awaited<ReturnType<typeof acquireDaemonShutdownAdmission>> | undefined;
	let connectedClient: DaemonClient | undefined;
	let manifest: PreparedRestartManifest | undefined;
	const pendingManifestPath = () => {
		const path = getDaemonUpdateRestartManifestPath(options.socketPath, options.agentDir);
		try {
			statSync(path);
			return path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return getLegacyDaemonUpdateRestartManifestPath(options.agentDir);
		}
	};
	const reportRetained = (
		pending: PreparedRestartManifest,
		outcome: string | RestoreDaemonUpdateRestartResult = "Recovery not attempted",
	) => {
		const entries = pending.recovery?.entries;
		if (typeof outcome === "string") {
			const message = outcome;
			const failures = pending.sessions
				.filter((_session, index) => !entries?.[index]?.complete)
				.map((session) => ({ sessionFile: session.sessionFile, message }));
			outcome = {
				total: pending.sessions.length,
				restored: entries?.filter((entry) => entry.complete).length ?? 0,
				resumed: entries?.filter(isSessionResumed).length ?? 0,
				failed: failures.length,
				failures,
			};
		}
		const { failures, ...counts } = outcome;
		const path = pendingManifestPath();
		statusWriter.update({
			counts,
			failures,
			recoveryDisposition: entries?.some((entry) => entry.inFlight) ? "unknown" : "retryable",
			warnings: [...(statusWriter.current().warnings ?? []), `Recovery manifest retained at ${path}`],
		});
	};
	try {
		try {
			lease = await acquireDaemonUpdateRestartCoordinator({
				requestId: statusWriter.current().requestId,
				socketPath: options.socketPath,
				statusPath: options.statusPath,
			});
		} catch (error: unknown) {
			if (!(error instanceof DaemonUpdateRestartCoordinatorAlreadyRunningError)) {
				throw error;
			}
			if (options.restartPolicy) throw error;
			const activeStatus = await waitForActiveDaemonUpdateRestartCoordinator(error.record);
			statusWriter.update({
				phase: activeStatus.phase,
				counts: activeStatus.counts,
				...(activeStatus.predecessor ? { predecessor: activeStatus.predecessor } : {}),
				...(activeStatus.successor ? { successor: activeStatus.successor } : {}),
				...(activeStatus.failures ? { failures: activeStatus.failures } : {}),
				...(activeStatus.warnings ? { warnings: activeStatus.warnings } : {}),
				recoveryDisposition: activeStatus.recoveryDisposition,
				...(activeStatus.message ? { message: activeStatus.message } : {}),
			});
			return statusWriter.current();
		}
		shutdownAdmission = await acquireDaemonShutdownAdmission();
		const daemonProbe = await probeRunningDaemonSessions(options.socketPath);
		// A clean shutdown deletes the saved supervisor config, so read the start folder first.
		const savedCwd = readPersistedDaemonFolders(options.agentDir, options.socketPath)?.cwd;
		const reportRestoreProgress = (progress: RestoreDaemonUpdateRestartResult) => {
			const { failures, ...counts } = progress;
			statusWriter.update({ counts, failures });
		};
		const listRecoverySessions = async (
			client: DaemonClient,
			prepared: PreparedRestartManifest,
		): Promise<unknown[]> => {
			const listed = await client.request({ type: "list" }, 30000).catch((error: unknown) => {
				reportRetained(prepared);
				throw error;
			});
			if (!listed.success) {
				reportRetained(prepared);
				throw new Error(`Could not verify recovery sessions: ${listed.error}`);
			}
			if (!isRecord(listed.data) || !Array.isArray(listed.data.sessions)) {
				reportRetained(prepared);
				throw new Error("Could not verify recovery sessions: invalid session list");
			}
			return listed.data.sessions;
		};
		const releaseAbandonedContext = async (
			client: DaemonClient,
			prepared: PreparedRestartManifest,
			reason: string,
			sessions?: unknown[],
		) => {
			if (!client.supportsServerCapability("staged_next_turn_recovery")) return;
			sessions ??= await listRecoverySessions(client, prepared);
			let failed = false;
			for (const entry of prepared.recovery?.entries ?? []) {
				if (
					!entry.activeSessionId ||
					!sessions.some((summary) => isRecord(summary) && summary.activeSessionId === entry.activeSessionId) ||
					entry.completed.includes("restore_actions") ||
					(!entry.completed.includes("stage_next_turn") && entry.inFlight !== "stage_next_turn")
				)
					continue;
				try {
					const response = await client.request(
						{ type: "release_next_turn", activeSessionId: entry.activeSessionId },
						30000,
					);
					if (!response.success) throw new Error(response.error);
				} catch (error) {
					failed = true;
					statusWriter.update({
						warnings: [
							...(statusWriter.current().warnings ?? []),
							`Could not release staged recovery context for ${entry.activeSessionId}: ${formatUnknownError(error)}`,
						],
					});
				}
			}
			if (failed && prepared.recovery) {
				prepared.recovery.releaseReason = reason;
				writeFileAtomicSync(pendingManifestPath(), `${JSON.stringify(prepared)}\n`, {
					mode: 0o600,
					fsync: true,
					fsyncDir: true,
				});
				reportRetained(prepared, reason);
				throw new Error(
					"Could not release staged recovery context; retry to release it without replaying abandoned actions",
				);
			}
		};
		const restoreWithManifest = async (
			prepared: PreparedRestartManifest,
			ownerToken: string | undefined,
			successorStarted: boolean,
			currentSuccessor = successorStarted,
		): Promise<RestoreDaemonUpdateRestartResult> => {
			const path = getDaemonUpdateRestartManifestPath(options.socketPath, options.agentDir);
			const entries = prepared.recovery?.entries;
			const stepCount = (entry: SessionRestoreProgress) =>
				Number(!!entry.activeSessionId) + entry.completed.length + Number(!!entry.complete);
			const before = entries?.map(stepCount);
			let result: RestoreDaemonUpdateRestartResult;
			try {
				result = await restoreDaemonUpdateRestart(
					options.socketPath,
					prepared,
					options.agentDir,
					ownerToken,
					successorStarted,
					currentSuccessor ? options.originActiveSessionId : undefined,
					reportRestoreProgress,
				);
			} catch (error) {
				reportRetained(prepared, formatUnknownError(error));
				throw error;
			}
			if (result.failed === 0) {
				clearPreparedDaemonUpdateRestartManifest(options.socketPath, options.agentDir);
				statusWriter.update({ recoveryDisposition: undefined });
			} else if (entries && before && entries.every((entry, index) => stepCount(entry) === before[index])) {
				if (connectedClient) await releaseAbandonedContext(connectedClient, prepared, "a retry made no progress");
				archiveManifest(path, "a retry made no progress");
			} else reportRetained(prepared, result);
			return result;
		};
		const finishRestore = async (
			prepared: PreparedRestartManifest,
			ownerToken: string | undefined,
			successorStarted: boolean,
			currentSuccessor = successorStarted,
		) => {
			const { failures, ...counts } = await restoreWithManifest(
				prepared,
				ownerToken,
				successorStarted,
				currentSuccessor,
			);
			statusWriter.update({
				phase: counts.failed > 0 || !currentSuccessor ? "failed" : "complete",
				counts,
				failures,
				message: !currentSuccessor
					? `The daemon still runs the previous version; ${counts.failed > 0 ? "session recovery failed" : "sessions recovered, but restart still needed"}`
					: counts.failed > 0
						? `Restarted the daemon with ${counts.failed} session restore failure${counts.failed === 1 ? "" : "s"}`
						: "Restarted the daemon after the update",
			});
		};
		const archiveManifest = (path: string, reason: string) => {
			const archived = `${path}.${new Date().toISOString().replaceAll(":", "-")}.${randomUUID()}`;
			renameSync(path, archived);
			statusWriter.update({
				recoveryDisposition: "archived",
				warnings: [
					...(statusWriter.current().warnings ?? []),
					`Recovery manifest kept for inspection at ${archived} (${reason})`,
				],
			});
		};
		const readPending = () =>
			readPreparedDaemonUpdateRestartManifest(options.socketPath, options.agentDir, undefined, archiveManifest);
		const archivePending = (reason: string) => archiveManifest(pendingManifestPath(), reason);
		let predecessor: DaemonUpdateRestartProcessIdentity | undefined;
		if (daemonProbe.reachable) {
			connectedClient = new DaemonClient(options.socketPath);
			await connectedClient.connect(1000);
			const hello = await connectedClient.waitForHello(2000);
			predecessor = processIdentityFromDaemonHello(hello);
			statusWriter.update({ phase: "preparing", ...(predecessor ? { predecessor } : {}) });
			const pending = readPending();
			if (pending?.recovery) {
				const ownerToken = predecessor?.supervisorOwnerToken;
				if (!ownerToken || ownerToken !== pending.recovery.ownerToken) {
					archivePending("the recovery daemon identity changed");
				} else if (!pending.recovery.releaseReason && pending.recovery.entries.some((entry) => entry.inFlight)) {
					await releaseAbandonedContext(
						connectedClient,
						pending,
						"a previous restore step has an unknown outcome",
					);
					archivePending("a previous restore step has an unknown outcome");
				} else {
					const currentSuccessor = pending.recovery.successorStarted && isCurrentDaemon(hello);
					if (currentSuccessor) statusWriter.update({ successor: predecessor });
					const sessions = await listRecoverySessions(connectedClient, pending);
					if (pending.recovery.releaseReason) {
						await releaseAbandonedContext(connectedClient, pending, pending.recovery.releaseReason, sessions);
						archivePending(pending.recovery.releaseReason);
						statusWriter.update({ phase: "failed", message: pending.recovery.releaseReason });
						return statusWriter.current();
					}
					if (
						pending.recovery.entries.some(
							(entry) =>
								!entry.complete &&
								entry.activeSessionId &&
								!sessions.some(
									(summary) => isRecord(summary) && summary.activeSessionId === entry.activeSessionId,
								),
						)
					) {
						await releaseAbandonedContext(
							connectedClient,
							pending,
							"an incomplete recovery session is missing",
							sessions,
						);
						archivePending("an incomplete recovery session is missing");
						statusWriter.update({ successor: undefined });
					} else {
						if (options.restartPolicy) {
							reportRetained(pending);
							throw new DaemonRestartPolicyRefusedError(
								"A previous restart is pending; use --force to resume it",
							);
						}
						statusWriter.update({
							phase: "restoring",
							counts: { total: pending.sessions.length, restored: 0, resumed: 0, failed: 0 },
						});
						await shutdownAdmission.release();
						shutdownAdmission = undefined;
						await finishRestore(pending, ownerToken, pending.recovery.successorStarted, currentSuccessor);
						return statusWriter.current();
					}
				}
			}
			let archivedConflict = false;
			try {
				manifest = await prepareConnectedDaemonUpdateRestart(
					connectedClient,
					options.socketPath,
					options.agentDir,
					hello,
					options.restartPolicy,
					() => {
						archivePending("a prepared checkpoint conflicts with active sessions");
						archivedConflict = true;
					},
				);
				statusWriter.update({ recoveryDisposition: undefined });
			} catch (error: unknown) {
				if (pending && !pending.recovery && pending.sessions.length > 0 && !archivedConflict) {
					reportRetained(pending);
				} else statusWriter.update({ recoveryDisposition: undefined });
				const daemonLacksPrepareCommand = isUnknownDaemonCommandError(error, "prepare_update_restart");
				if (options.restartPolicy || daemonProbeMayHaveBusySessions(daemonProbe) || !daemonLacksPrepareCommand) {
					throw new Error(
						`Could not prepare daemon sessions for automatic resume; the previous daemon is still running (${formatUnknownError(error)})`,
					);
				}
			}
			statusWriter.update({
				phase: "stopping",
				counts: {
					total: manifest?.sessions.length ?? 0,
					restored: 0,
					resumed: 0,
					failed: 0,
				},
			});
			await shutdownAdmission.assertOrRenew();
			const stopped = await shutdownConnectedDaemonAndWait(connectedClient, options.socketPath, 10000, hello);
			connectedClient = undefined;
			if (!stopped) {
				const remainingDaemon = await probeRunningDaemonSessions(options.socketPath);
				if (remainingDaemon.reachable) {
					if (manifest) {
						await shutdownAdmission.release();
						shutdownAdmission = undefined;
						const prepared = manifest;
						manifest = undefined;
						try {
							const { failures: restoreFailures, ...counts } = await restoreWithManifest(
								prepared,
								predecessor?.supervisorOwnerToken,
								false,
							);
							statusWriter.update({
								counts,
								...(restoreFailures.length > 0 ? { failures: restoreFailures } : {}),
							});
						} catch {
							// Keep the manifest for a later recovery attempt when fallback restoration fails.
						}
					}
					throw new Error(`Could not stop the predecessor daemon on ${options.socketPath}`);
				}
			}
		} else {
			if (options.restartPolicy)
				throw new DaemonRestartPolicyRefusedError("Daemon became unreachable before prepare");
			manifest = readPending();
			if (manifest?.recovery) {
				archivePending("the recovery daemon is unreachable");
				manifest = undefined;
			}
			if (!hasRestorableDaemonUpdateRestart(manifest)) {
				statusWriter.update({ phase: "skipped", message: "No running daemon needed to be restarted" });
				return statusWriter.current();
			}
		}

		statusWriter.update({ phase: "starting_daemon" });
		await waitForDaemonStartupFence(options.socketPath, UPDATE_RESTART_PREDECESSOR_FENCE_TIMEOUT_MS);
		await shutdownAdmission.assertOrRenew();
		await shutdownAdmission.release();
		shutdownAdmission = undefined;
		await ensureInteractiveDaemonRunning(options.socketPath, { spawnCwd: savedCwd, exitWhenIdle: false });
		const successorClient = new DaemonClient(options.socketPath);
		let successor: DaemonUpdateRestartProcessIdentity;
		try {
			await successorClient.connect(1000);
			const successorHello = await successorClient.waitForHello(60000);
			successor = validateReplacementDaemon(options.socketPath, successorHello, predecessor);
		} finally {
			successorClient.close();
		}
		const counts: DaemonUpdateRestartCounts = {
			total: manifest?.sessions.length ?? 0,
			restored: 0,
			resumed: 0,
			failed: 0,
		};
		statusWriter.update({ phase: "restoring", successor, counts });
		if (manifest) {
			const prepared = manifest;
			manifest = undefined;
			await finishRestore(prepared, successor.supervisorOwnerToken, true);
		} else statusWriter.update({ phase: "complete", counts, message: "Restarted the daemon after the update" });
	} catch (error: unknown) {
		if (manifest?.sessions.length) reportRetained(manifest);
		statusWriter.update({ phase: "failed", message: formatUnknownError(error) });
	} finally {
		stopStatusHeartbeat();
		connectedClient?.close();
		await shutdownAdmission?.release();
		await lease?.release();
	}
	return statusWriter.current();
}

export async function handleConfigCommand(args: string[]): Promise<boolean> {
	if (args[0] !== "config") {
		return false;
	}

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir);
	reportSettingsErrors(settingsManager, "config command");
	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
	const resolvedPaths = await packageManager.resolve();

	await selectConfig({
		resolvedPaths,
		settingsManager,
		cwd,
		agentDir,
	});

	process.exit(0);
}

export async function handlePackageCommand(args: string[]): Promise<boolean> {
	const options = parsePackageCommand(args);
	if (!options) {
		return false;
	}

	if (options.help) {
		printPackageCommandHelp(options.command);
		return true;
	}

	if (options.invalidOption) {
		if (options.invalidOption === "-l" && (options.command === "install" || options.command === "remove")) {
			console.error(chalk.red('Option -l was removed. Use "--local".'));
			process.exitCode = 1;
			return true;
		}
		console.error(chalk.red(`Unknown option ${options.invalidOption} for "${options.command}".`));
		console.error(chalk.dim(`Use "${APP_NAME} --help" or "${getPackageCommandUsage(options.command)}".`));
		process.exitCode = 1;
		return true;
	}

	if (options.missingOptionValue) {
		console.error(chalk.red(`Missing value for ${options.missingOptionValue}.`));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = 1;
		return true;
	}

	if (options.invalidArgument) {
		console.error(chalk.red(`Unexpected argument ${options.invalidArgument}.`));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = 1;
		return true;
	}

	if (options.conflictingOptions) {
		console.error(chalk.red(options.conflictingOptions));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = 1;
		return true;
	}

	if (
		options.command === "update" &&
		!options.restartCoordinator &&
		updateTargetIncludesSelf(options.updateTarget ?? { type: "all" }) &&
		isForkBuild(VERSION)
	) {
		console.error(
			chalk.red(
				`This is a local fork build (v${VERSION}). \`update\` would replace it with upstream Prime Agent. Rebuild the fork instead, and use \`package update\` for extensions.`,
			),
		);
		setSelfUpdateAbortedExitCode();
		return true;
	}

	if (options.restartCoordinator) {
		const agentDir = getAgentDir();
		const statusPath = options.restartStatusPath;
		const daemonSocketPath = options.daemonSocketPath;
		const restartDirectory = resolve(agentDir, "update-restarts");
		if (!statusPath || !daemonSocketPath || !resolve(statusPath).startsWith(`${restartDirectory}${sep}`)) {
			console.error(chalk.red("Invalid daemon update restart coordinator invocation."));
			process.exitCode = 1;
			return true;
		}
		let restartPolicy: RestartPolicy | undefined;
		if (options.restartPolicyJson !== undefined) {
			try {
				restartPolicy = parseRestartPolicy(JSON.parse(options.restartPolicyJson));
			} catch {
				console.error("Invalid daemon restart policy.");
				process.exitCode = 1;
				return true;
			}
		}
		const status = await runDaemonUpdateRestartCoordinator({
			socketPath: daemonSocketPath,
			agentDir,
			statusPath,
			originActiveSessionId: options.restartOriginActiveSessionId,
			restartPolicy,
		});
		if (status.phase === "failed") {
			process.exitCode = 1;
		}
		return true;
	}

	if (options.restartStatusPath || options.restartOriginActiveSessionId || options.restartPolicyJson !== undefined) {
		console.error(chalk.red("Invalid daemon update restart coordinator invocation."));
		process.exitCode = 1;
		return true;
	}

	const source = options.source;
	if ((options.command === "install" || options.command === "remove") && !source) {
		console.error(chalk.red(`Missing ${options.command} source.`));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = 1;
		return true;
	}

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir);
	reportSettingsErrors(settingsManager, "package command");
	const selfUpdateNpmCommand = settingsManager.getGlobalSettings().npmCommand;

	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });

	packageManager.setProgressCallback((event) => {
		if (event.type === "start") {
			process.stdout.write(chalk.dim(`${event.message}\n`));
		}
	});

	try {
		switch (options.command) {
			case "install":
				await packageManager.installAndPersist(source!, { local: options.local });
				console.log(chalk.green(`Installed ${source}`));
				return true;

			case "remove": {
				const removed = await packageManager.removeAndPersist(source!, { local: options.local });
				if (!removed) {
					console.error(chalk.red(`No matching package found for ${source}`));
					process.exitCode = 1;
					return true;
				}
				console.log(chalk.green(`Removed ${source}`));
				return true;
			}

			case "list": {
				const configuredPackages = packageManager.listConfiguredPackages();
				const userPackages = configuredPackages.filter((pkg) => pkg.scope === "user");
				const projectPackages = configuredPackages.filter((pkg) => pkg.scope === "project");

				if (configuredPackages.length === 0) {
					console.log(chalk.dim("No packages installed."));
					return true;
				}

				const formatPackage = (pkg: (typeof configuredPackages)[number]) => {
					const display = pkg.filtered ? `${pkg.source} (filtered)` : pkg.source;
					console.log(`  ${display}`);
					if (pkg.installedPath) {
						console.log(chalk.dim(`    ${pkg.installedPath}`));
					}
				};

				if (userPackages.length > 0) {
					console.log(chalk.bold("User packages:"));
					for (const pkg of userPackages) {
						formatPackage(pkg);
					}
				}

				if (projectPackages.length > 0) {
					if (userPackages.length > 0) console.log();
					console.log(chalk.bold("Project packages:"));
					for (const pkg of projectPackages) {
						formatPackage(pkg);
					}
				}

				return true;
			}

			case "update": {
				const target = options.updateTarget ?? { type: "all" };
				const includesSelf = updateTargetIncludesSelf(target);
				const persistedChannel = settingsManager.getUpdateChannel();
				// Warn and confirm before any update work so declining changes nothing, not even extensions.
				if (includesSelf && options.channel === "nightly" && persistedChannel !== "nightly") {
					console.log(
						chalk.yellow(
							`Nightly releases are unreleased ${APP_NAME} builds. They can be broken, and a broken update can leave ${APP_NAME} unusable until you roll back or reinstall.`,
						),
					);
					if (!options.force) {
						if (!process.stdin.isTTY) {
							console.error(
								chalk.red(
									"Switching to the nightly channel needs confirmation. Re-run with --force to proceed.",
								),
							);
							setSelfUpdateAbortedExitCode();
							return true;
						}
						if (!(await promptYesNo("Switch to the nightly channel and continue with the update?"))) {
							console.log(chalk.dim("Update cancelled. Nothing was changed."));
							setSelfUpdateAbortedExitCode();
							return true;
						}
					}
				}
				if (updateTargetIncludesExtensions(target)) {
					const updateSource = target.type === "extensions" ? target.source : undefined;
					await packageManager.update(updateSource);
					if (updateSource) {
						console.log(chalk.green(`Updated ${updateSource}`));
					} else {
						console.log(chalk.green("Updated packages"));
					}
				}
				if (includesSelf) {
					const updateChannel = options.channel ?? persistedChannel;
					const commitChannel = () => {
						if (options.channel && options.channel !== persistedChannel) {
							settingsManager.setUpdateChannel(options.channel);
							console.log(chalk.dim(`Updates now follow the ${options.channel} channel.`));
						}
					};
					const selfUpdatePlan = await getSelfUpdatePlan(options.force, options.rollback, updateChannel);
					if (selfUpdatePlan.unavailable) {
						// With an all target the extension half already succeeded; the message above
						// says Prime Agent itself was not updated, so do not fail the whole run for it.
						if (updateTargetIncludesExtensions(target)) setSelfUpdateNoChangeExitCode();
						else setSelfUpdateAbortedExitCode();
						return true;
					}
					if (!selfUpdatePlan.shouldRun) {
						commitChannel();
						setSelfUpdateNoChangeExitCode();
						return true;
					}
					const selfUpdateCommand =
						selfUpdatePlan.command ??
						getSelfUpdateCommand(
							PACKAGE_NAME,
							selfUpdateNpmCommand,
							selfUpdatePlan.installSpec,
							selfUpdatePlan.packageName,
						);
					if (!selfUpdateCommand) {
						// The channel switch was already confirmed; keep it even though this install must be updated by hand.
						commitChannel();
						printSelfUpdateUnavailable(
							selfUpdateNpmCommand,
							selfUpdatePlan.installSpec,
							selfUpdatePlan.packageName,
						);
						process.exitCode = 1;
						return true;
					}
					// Confirm before the install, since upgrading the daemon afterward stops and resumes busy work.
					const daemonSocketPath = resolveUpdateDaemonSocketPath(options.daemonSocketPath);
					const daemonProbe = await probeRunningDaemonSessions(daemonSocketPath).catch(
						(error): RunningDaemonProbe => {
							if (error instanceof DaemonSocketDirectoryError) {
								console.error(chalk.yellow(error.message));
								return { reachable: true };
							}
							throw error;
						},
					);
					if (!(await confirmDaemonSessionLossBeforeUpdate(daemonProbe, options.force))) {
						if (process.stdin.isTTY) {
							console.log(chalk.dim("Update cancelled."));
						}
						// Existing contract: a declined session-loss prompt is a failed update, not the no-change sentinel.
						process.exitCode = 1;
						return true;
					}
					commitChannel();
					try {
						await runSelfUpdate(selfUpdateCommand);
					} catch (error: unknown) {
						const message = error instanceof Error ? error.message : "Unknown package command error";
						console.error(chalk.red(`Error: ${message}`));
						printSelfUpdateFallback(selfUpdateCommand);
						process.exitCode = 1;
						return true;
					}
					const versionChange = selfUpdatePlan.targetVersion
						? ` from v${VERSION} to v${selfUpdatePlan.targetVersion}`
						: "";
					console.log(chalk.green(`Updated ${APP_NAME}${versionChange}`));
					if (process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] === "1") {
						return true;
					}
					try {
						const status = await launchDaemonUpdateRestartCoordinator({
							socketPath: daemonSocketPath,
							agentDir,
							cwd,
							originActiveSessionId: process.env[DAEMON_WORKER_ACTIVE_SESSION_ID_ENV],
						});
						reportDaemonUpdateRestartStatus(status);
					} catch (error: unknown) {
						console.error(
							chalk.yellow(
								`Warning: updated, but could not coordinate the daemon restart (${formatUnknownError(error)}).`,
							),
						);
					}
				}
				return true;
			}
		}
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : "Unknown package command error";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
}
