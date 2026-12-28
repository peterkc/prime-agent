/**
 * Daemon launch/readiness helpers.
 *
 * This module stays light on imports so clients can start a cold daemon before
 * the heavy main module graph loads. main.ts reuses the same memoized promise.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { appendRotatingLog, getClientErrorLogPath, getDaemonLogPath, VERSION } from "../config.js";
import { ORPHAN_PROCESS_JOURNAL_ENV } from "../core/orphan-process-journal.js";
import { getProcessStartId, SESSION_LEASE_OWNER_ID_ENV, SESSION_LEASES_ENABLED_ENV } from "../core/session-lease.js";
import { DaemonClient, type DaemonHello } from "../modes/daemon/daemon-client.js";
import { DAEMON_PROTOCOL_VERSION, DAEMON_SCHEMA_ID } from "../modes/daemon/daemon-protocol.js";
import { getDaemonRuntimeIdentity } from "../modes/daemon/daemon-runtime-identity.js";
import { isSessionSummaryBusy, type SessionSummary } from "../modes/daemon/daemon-session-list.js";
import {
	canConnectToDaemon,
	connectDaemonIfListening,
	defaultDaemonSocketPath,
	ensureSharedDefaultDaemonSocketDir,
	isDefaultDaemonSocketPath,
	normalizeSocketPath,
} from "../modes/daemon/daemon-socket.js";
import {
	DAEMON_WORKER_ACTIVE_SESSION_ID_ENV,
	DAEMON_WORKER_RECOVERY_JOURNAL_ENV,
	DAEMON_WORKER_ROLE_ENV,
	DAEMON_WORKER_SUPERVISOR_SOCKET_ENV,
	DAEMON_WORKER_TOKEN_ENV,
} from "../modes/daemon/daemon-worker-protocol.js";
import { parseRestartReadinessReport } from "../modes/daemon/restart-readiness.js";
import { spawnHidden } from "../utils/child-process.js";
import {
	extractHelpCommandPath,
	findFirstPositionalArgument,
	isCommandPositional,
	PROMPT_RUN_FLAGS,
} from "./global-flags.js";
import { repositoryDaemon, repositoryDaemonRoot, repositoryRootForSocket } from "./repository-daemon.js";
import { createCliSubprocessEnv, DAEMON_EXIT_WHEN_IDLE_ENV, formatCurrentCliCommand } from "./subprocess-launch.js";

export const DAEMON_STARTUP_TIMEOUT_MS = 30_000;
const DAEMON_STARTUP_LOG_TAIL_BYTES = 4 * 1024;
const DAEMON_STARTUP_EXIT_GRACE_MS = 2_000;

export function isDaemonSessionSummary(value: unknown): value is SessionSummary {
	if (!value || typeof value !== "object") {
		return false;
	}
	const summary = value as { activeSessionId?: unknown; id?: unknown };
	return typeof summary.activeSessionId === "string" || typeof summary.id === "string";
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// Daemon replacement used to be silent (no crash, no log), so a daemon dying
// out from under another window looked "random". Trace the decisions to the
// client-errors log so replacements are attributable after the fact.
function logDaemonLaunch(message: string): void {
	appendRotatingLog(getClientErrorLogPath(), `[${new Date().toISOString()}] daemon-launch: ${message}`);
}

type DaemonVersionProbe =
	| { status: "absent" }
	| { status: "current"; hello: DaemonHello }
	| { status: "stale"; hello: DaemonHello }
	| { status: "unresponsive" };

function isCurrentDaemonHello(hello: DaemonHello): boolean {
	return (
		hello.protocol.version === DAEMON_PROTOCOL_VERSION &&
		hello.schemaId === DAEMON_SCHEMA_ID &&
		hello.appVersion === VERSION
	);
}

/** Connect to a running daemon and check whether it matches this client's protocol and app version. */
export async function probeDaemonVersion(socketPath: string, helloTimeoutMs = 2000): Promise<DaemonVersionProbe> {
	let client: DaemonClient | undefined;
	for (const timeoutMs of [250, 2000]) {
		const candidate = new DaemonClient(socketPath);
		if (await connectDaemonIfListening(candidate, timeoutMs)) {
			client = candidate;
			break;
		}
	}
	if (!client) {
		return { status: "absent" };
	}
	try {
		const hello = await client.waitForHello(helloTimeoutMs);
		const current = isCurrentDaemonHello(hello);
		if (!current) {
			logDaemonLaunch(
				`running daemon on ${socketPath} is stale: daemon v${hello.appVersion}/proto${hello.protocol.version}` +
					`/schema ${hello.schemaId ?? "legacy"}/build ${hello.runtime?.buildId ?? "unknown"} vs client ` +
					`v${VERSION}/proto${DAEMON_PROTOCOL_VERSION}/schema ${DAEMON_SCHEMA_ID}/build ${getDaemonRuntimeIdentity().buildId}`,
			);
		}
		if (current) {
			return { status: "current", hello };
		}
		return { status: "stale", hello };
	} catch {
		// The supervisor accepts connections before startup and worker adoption finish.
		logDaemonLaunch(`running daemon on ${socketPath} sent no recognizable hello; waiting for startup`);
		return { status: "unresponsive" };
	} finally {
		client.close();
	}
}

export async function listActiveDaemonSessionSummaries(
	client: DaemonClient,
	options: { includeClientOwned?: boolean } = {},
): Promise<SessionSummary[]> {
	return (await queryActiveDaemonSessions(client, options)).sessions;
}

async function queryActiveDaemonSessions(
	client: DaemonClient,
	options: { includeClientOwned?: boolean } = {},
): Promise<{ sessions: SessionSummary[]; busyClientOwnedSessionCount: number }> {
	const response = await client.request({ type: "list", includeClientOwned: options.includeClientOwned });
	if (!response.success) {
		throw new Error(response.error);
	}
	const data = response.data;
	if (!data || typeof data !== "object" || !("sessions" in data)) {
		throw new Error("Daemon returned an invalid session list response");
	}
	const sessions = (data as { sessions: unknown }).sessions;
	if (!Array.isArray(sessions)) {
		throw new Error("Daemon returned an invalid session list response");
	}
	if (!sessions.every(isDaemonSessionSummary)) {
		throw new Error("Daemon returned an invalid session list response");
	}
	const busyClientOwnedSessionCount = (data as { busyClientOwnedSessionCount?: unknown }).busyClientOwnedSessionCount;
	if (
		busyClientOwnedSessionCount !== undefined &&
		(typeof busyClientOwnedSessionCount !== "number" ||
			!Number.isInteger(busyClientOwnedSessionCount) ||
			busyClientOwnedSessionCount < 0)
	) {
		throw new Error("Daemon returned an invalid client-owned session count");
	}
	return { sessions, busyClientOwnedSessionCount: busyClientOwnedSessionCount ?? 0 };
}

/** Command that stops one daemon. It does not ask first. */
export function formatStopDaemonCommand(socketPath: string): string {
	return formatCurrentCliCommand(["shutdown", "--socket", socketPath]);
}

/** Completes a sentence whose subject is the command that stops every daemon. */
function formatStopEveryDaemon(): string {
	return (
		"stops every background service, not only this one. " +
		`It does not ask first and interrupts any active work in all of them:\n${formatCurrentCliCommand(["shutdown", "--force"])}`
	);
}

function formatLastResort(): string {
	return `If it still does not stop, use the last resort below. It ${formatStopEveryDaemon()}`;
}

/** Shown when a daemon did not stop. It names the command that stops every daemon as the last resort. */
export function formatDaemonNotStoppedMessage(socketPath: string): string {
	return (
		`Could not stop the background service on ${socketPath}. To try again, run:\n${formatStopDaemonCommand(socketPath)}\n\n` +
		`${formatLastResort()}\n\nThen retry.`
	);
}

/** Thrown when a stale-version daemon can't be replaced. The message is user-facing. */
export class StaleDaemonError extends Error {
	constructor(
		readonly socketPath: string,
		hello?: DaemonHello,
		stopFailed = false,
	) {
		const daemonIdentity = hello
			? `Daemon: v${hello.appVersion ?? "unknown"}, protocol ${hello.protocol.version}, schema ${hello.schemaId ?? "legacy"}, ` +
				`build ${hello.runtime?.buildId ?? "unknown"}, PID ${hello.supervisorPid ?? "unknown"}, ` +
				`executable ${hello.runtime?.launcherPath ?? hello.runtime?.entrypointPath ?? hello.runtime?.executablePath ?? "unknown"}`
			: `Daemon: unknown build on ${socketPath}`;
		const client = getDaemonRuntimeIdentity();
		super(
			`An incompatible Prime Agent daemon is running.\n\n${daemonIdentity}\n` +
				`Client: v${VERSION}, protocol ${DAEMON_PROTOCOL_VERSION}, schema ${DAEMON_SCHEMA_ID}, build ${client.buildId}, ` +
				`executable ${client.launcherPath ?? client.entrypointPath ?? client.executablePath}\n\n${stopFailed ? "It did not stop. To try again, run" : "Run"}:\n` +
				`${formatStopDaemonCommand(socketPath)}\n\n` +
				"This stops only that daemon. It does not ask first and interrupts any active work." +
				`${stopFailed ? `\n\n${formatLastResort()}\n\n` : " "}Then retry the original command.`,
		);
		this.name = "StaleDaemonError";
	}
}

interface DaemonProcessIdentity {
	pid: number;
	processStartId?: string;
}

const PROCESS_START_ID_POLL_INTERVAL_MS = 1000;

function hasProcessIdentityExited(identity: DaemonProcessIdentity | undefined, verifyProcessStartId = true): boolean {
	if (!identity) {
		return true;
	}
	try {
		process.kill(identity.pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
	if (!identity.processStartId || !verifyProcessStartId) {
		return false;
	}
	const currentStartId = getProcessStartId(identity.pid);
	return currentStartId !== undefined && currentStartId !== identity.processStartId;
}

async function waitForDaemonGone(
	socketPath: string,
	timeoutMs = 5000,
	requireSocketCleanup = false,
	expectedIdentity?: DaemonProcessIdentity,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	let nextProcessStartIdPollAt = 0;
	const hasExpectedProcessExited = (forceStartIdPoll = false) => {
		const now = Date.now();
		const verifyProcessStartId = forceStartIdPoll || now >= nextProcessStartIdPollAt;
		if (verifyProcessStartId) {
			nextProcessStartIdPollAt = now + PROCESS_START_ID_POLL_INTERVAL_MS;
		}
		return hasProcessIdentityExited(expectedIdentity, verifyProcessStartId);
	};
	while (Date.now() < deadline) {
		if (
			!(await canConnectToDaemon(new DaemonClient(socketPath), 250)) &&
			(!requireSocketCleanup || process.platform === "win32" || !existsSync(socketPath)) &&
			hasExpectedProcessExited()
		) {
			return true;
		}
		await delay(25);
	}
	// A daemon can exit without removing its Unix socket (for example, after a crash
	// during shutdown). Once the cleanup grace has elapsed, a non-listening socket
	// is safe for the replacement daemon's guarded startup path to reclaim.
	return (
		requireSocketCleanup &&
		!(await canConnectToDaemon(new DaemonClient(socketPath), 250)) &&
		hasExpectedProcessExited(true)
	);
}

function processIdentityFromDaemonHello(hello: DaemonHello | undefined): DaemonProcessIdentity | undefined {
	if (!hello?.supervisorPid || !Number.isInteger(hello.supervisorPid) || hello.supervisorPid <= 0) {
		return undefined;
	}
	const processStartId = hello.supervisorProcessStartId ?? getProcessStartId(hello.supervisorPid);
	return {
		pid: hello.supervisorPid,
		...(processStartId ? { processStartId } : {}),
	};
}

export async function shutdownConnectedDaemonAndWait(
	client: DaemonClient,
	socketPath: string,
	timeoutMs = 5000,
	hello: DaemonHello | undefined = client.hello,
): Promise<boolean> {
	let shutdownAccepted = false;
	const expectedIdentity = processIdentityFromDaemonHello(hello);
	try {
		const response = await client.request({ type: "shutdown" }).catch(() => undefined);
		shutdownAccepted = response?.success === true;
	} catch {
		// A connect failure isn't treated as "gone"; waitForDaemonGone is the source of truth.
	} finally {
		client.close();
	}
	return waitForDaemonGone(socketPath, timeoutMs, shutdownAccepted, expectedIdentity);
}

export async function shutdownDaemonAndWait(socketPath: string, timeoutMs = 5000): Promise<boolean> {
	const client = new DaemonClient(socketPath);
	if (!(await connectDaemonIfListening(client, 1000))) {
		return waitForDaemonGone(socketPath, timeoutMs);
	}
	const hello = await client.waitForHello(2000).catch(() => undefined);
	return shutdownConnectedDaemonAndWait(client, socketPath, timeoutMs, hello);
}

// activeSessions is undefined when the daemon is reachable but its sessions couldn't
// be listed — callers must treat that as "possibly busy", not idle.
export type RunningDaemonProbe =
	| { reachable: false }
	| { reachable: true; activeSessions?: SessionSummary[]; busyClientOwnedSessionCount?: number };

export function isSessionBusy(summary: SessionSummary): boolean {
	return isSessionSummaryBusy(summary);
}

function hasBusySession(result: { sessions: SessionSummary[]; busyClientOwnedSessionCount: number }): boolean {
	return result.busyClientOwnedSessionCount !== 0 || result.sessions.some(isSessionBusy);
}

// The daemon waits up to 5 seconds for each worker, in parallel.
const READINESS_TIMEOUT_MS = 10_000;

// The session list can lag behind a session that just started working. The readiness
// check asks the workers. It cannot see into client-owned sessions, so those count as working.
async function mayHaveUnlistedWork(client: DaemonClient): Promise<boolean> {
	if (!client.supportsServerCapability("restart_readiness")) return false;
	const response = await client.request({ type: "restart_readiness", horizonMinutes: 0 }, READINESS_TIMEOUT_MS);
	const report = response.success ? parseRestartReadinessReport(response.data) : undefined;
	return (
		!report ||
		report.unknown.length > 0 ||
		report.sessions.some(
			({ unknown, busyReasons, waitingOnUser, children }) =>
				unknown !== undefined ||
				busyReasons.length > 0 ||
				waitingOnUser.length > 0 ||
				children.some(({ status }) => status === "queued" || status === "running"),
		)
	);
}

// With checkUnlistedWork, a daemon that lists no busy session but may still be
// working is reported like one whose sessions couldn't be listed.
export async function probeRunningDaemonSessions(
	socketPath: string,
	options: { checkUnlistedWork?: boolean } = {},
): Promise<RunningDaemonProbe> {
	const client = new DaemonClient(socketPath);
	if (!(await connectDaemonIfListening(client, 1000))) {
		return { reachable: false };
	}
	try {
		const result = await queryActiveDaemonSessions(client, { includeClientOwned: true });
		if (options.checkUnlistedWork && !hasBusySession(result) && (await mayHaveUnlistedWork(client))) {
			return { reachable: true };
		}
		return {
			reachable: true,
			activeSessions: result.sessions.filter((summary) => summary.activeSessionId !== undefined),
			...(result.busyClientOwnedSessionCount > 0
				? { busyClientOwnedSessionCount: result.busyClientOwnedSessionCount }
				: {}),
		};
	} catch {
		return { reachable: true };
	} finally {
		client.close();
	}
}

// Idle-but-loaded sessions reload from disk on the fresh daemon, so only a busy
// session blocks replacing a stale daemon.
type StaleDaemonDisposition = "current" | "stopped" | "busy" | "not-stopped";

async function shutdownStaleDaemonIfNotBusy(socketPath: string): Promise<StaleDaemonDisposition> {
	const client = new DaemonClient(socketPath);
	if (!(await connectDaemonIfListening(client, 1000))) {
		return (await waitForDaemonGone(socketPath)) ? "stopped" : "busy";
	}

	let loadedSessionCount = 0;
	let hasBusySessions = true;
	try {
		const result = await queryActiveDaemonSessions(client, { includeClientOwned: true });
		loadedSessionCount = result.sessions.length;
		hasBusySessions = hasBusySession(result) || (await mayHaveUnlistedWork(client));
	} catch {
		// An unresponsive daemon is not safe to replace.
	}

	const hello = client.hello;
	if (hello && isCurrentDaemonHello(hello)) {
		client.close();
		logDaemonLaunch(`daemon on ${socketPath} finished starting while staleness was being checked; reusing it`);
		return "current";
	}
	if (hasBusySessions) {
		client.close();
		logDaemonLaunch(`refusing to replace stale daemon on ${socketPath}: sessions are or may be busy`);
		return "busy";
	}
	logDaemonLaunch(
		`replacing stale daemon on ${socketPath} (idle): ${loadedSessionCount} loaded session(s) will reload`,
	);
	return (await shutdownConnectedDaemonAndWait(client, socketPath, 5000, hello)) ? "stopped" : "not-stopped";
}

interface DaemonLaunchOptions {
	readonly spawnCwd?: string;
	readonly exitWhenIdle?: boolean;
}

async function ensureDaemonRunning(socketPath: string, options: DaemonLaunchOptions): Promise<void> {
	ensureSharedDefaultDaemonSocketDir(socketPath);
	const probeStartedAt = Date.now();
	let probe = await probeDaemonVersion(socketPath);
	if (probe.status === "unresponsive") {
		const remainingStartupMs = Math.max(1, DAEMON_STARTUP_TIMEOUT_MS - (Date.now() - probeStartedAt));
		probe = await probeDaemonVersion(socketPath, remainingStartupMs);
	}
	if (probe.status === "current") {
		return;
	}
	if (probe.status === "unresponsive") {
		throw new Error(
			`Prime Agent daemon on ${socketPath} accepted connections but did not finish startup within ${DAEMON_STARTUP_TIMEOUT_MS / 1000} seconds. ` +
				`It was left running to avoid interrupting active work.

The command below ${formatStopEveryDaemon()}

Then retry the original command.`,
		);
	}
	if (probe.status === "stale") {
		const disposition = await shutdownStaleDaemonIfNotBusy(socketPath);
		if (disposition === "current") return;
		if (disposition !== "stopped") {
			throw new StaleDaemonError(socketPath, probe.hello, disposition === "not-stopped");
		}
	}

	const entrypoint = process.argv[1];
	if (!entrypoint) {
		throw new Error("Cannot determine current CLI entrypoint for daemon launch");
	}

	// Strip inherited daemon worker/supervisor role env vars so the spawned
	// daemon supervisor does not inherit worker-mode behavior. Without this,
	// a CLI running inside a daemon worker (e.g. a test spawned by the Prime
	// Agent daemon) would launch the supervisor in worker mode, which listens
	// on the socket but never sends the daemon_hello handshake.
	const env = createCliSubprocessEnv();
	delete env[DAEMON_WORKER_ROLE_ENV];
	delete env[DAEMON_WORKER_TOKEN_ENV];
	delete env[DAEMON_WORKER_ACTIVE_SESSION_ID_ENV];
	delete env[DAEMON_WORKER_RECOVERY_JOURNAL_ENV];
	delete env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV];
	delete env[ORPHAN_PROCESS_JOURNAL_ENV];
	delete env[SESSION_LEASES_ENABLED_ENV];
	delete env[SESSION_LEASE_OWNER_ID_ENV];

	const cwd = repositoryDaemonRoot(socketPath) ?? options.spawnCwd ?? process.cwd();
	if (
		options.exitWhenIdle !== false &&
		!isDefaultDaemonSocketPath(socketPath) &&
		repositoryRootForSocket(cwd, socketPath) === undefined
	) {
		env[DAEMON_EXIT_WHEN_IDLE_ENV] = "1";
	}

	const logOffset = currentDaemonLogSize(socketPath);
	const child = spawnHidden(
		process.execPath,
		[...process.execArgv, entrypoint, "--mode", "daemon", "--daemon-socket", socketPath],
		{
			cwd,
			detached: true,
			env,
			// A pipe would tie the daemon's stderr to this short-lived CLI
			// (EPIPE once it exits); crash details come from the daemon log,
			// which the supervisor writes to before rethrowing startup errors.
			stdio: "ignore",
		},
	);
	let childFailure:
		| { type: "error"; error: Error }
		| { type: "exit"; code: number | null; signal: NodeJS.Signals | null }
		| undefined;
	child.once("error", (error) => {
		childFailure ??= { type: "error", error };
	});
	child.once("exit", (code, signal) => {
		childFailure ??= { type: "exit", code, signal };
	});
	child.unref();

	const throwIfFailed = () => {
		if (!childFailure) {
			return;
		}
		const logTail = readDaemonLogTail(socketPath, logOffset);
		if (childFailure.type === "error") {
			throw new Error(`Failed to spawn Prime Agent daemon: ${childFailure.error.message}.${logTail}`);
		}
		const signal = childFailure.signal ? `, signal ${childFailure.signal}` : "";
		throw new Error(
			`Prime Agent daemon exited during startup (code ${childFailure.code ?? "unknown"}${signal}).${logTail}`,
		);
	};

	// A child exit is not immediately fatal: it may have lost the socket to a
	// concurrent launcher whose daemon is still booting. Keep probing for a
	// short grace window before attributing the failure to the exit.
	const deadline = Date.now() + DAEMON_STARTUP_TIMEOUT_MS;
	let exitDeadline: number | undefined;
	while (Date.now() < Math.min(deadline, exitDeadline ?? Number.POSITIVE_INFINITY)) {
		const started = await probeDaemonVersion(socketPath);
		if (started.status === "current") {
			return;
		}
		if (childFailure) {
			exitDeadline ??= Date.now() + DAEMON_STARTUP_EXIT_GRACE_MS;
		}
		await delay(25);
	}

	throwIfFailed();
	throw new Error(
		`Timed out waiting for daemon to start on ${socketPath}.${readDaemonLogTail(socketPath, logOffset)}`,
	);
}

function currentDaemonLogSize(socketPath: string): number {
	try {
		return statSync(getDaemonLogPath(socketPath)).size;
	} catch {
		return 0;
	}
}

/** Reads only log content written after `offset`, so stale content from earlier daemon runs is not misattributed to this startup attempt. */
function readDaemonLogTail(socketPath: string, offset: number): string {
	const logPath = getDaemonLogPath(socketPath);
	let tail = "";
	try {
		const content = readFileSync(logPath);
		// A rotation may have shrunk the file below the pre-spawn byte offset.
		tail = content
			.subarray(content.length < offset ? 0 : offset)
			.subarray(-DAEMON_STARTUP_LOG_TAIL_BYTES)
			.toString("utf8")
			.trim();
	} catch {
		// Missing log means the daemon crashed before logging was set up.
	}
	return tail ? ` Recent daemon log (${logPath}):\n${tail}` : ` The daemon wrote nothing to its log (${logPath}).`;
}

const ensurePromises = new Map<string, Promise<void>>();

/**
 * Ensure a current-version daemon is listening on socketPath, spawning one if
 * needed. Memoized per socket so the early kick from cli.ts and the await in
 * main.ts share one probe/spawn; failed attempts are forgotten so a later call
 * retries (and surfaces the real error at its await site).
 */
export function ensureInteractiveDaemonRunning(socketPath: string, options: DaemonLaunchOptions = {}): Promise<void> {
	let promise = ensurePromises.get(socketPath);
	if (!promise) {
		promise = ensureDaemonRunning(socketPath, options);
		ensurePromises.set(socketPath, promise);
		const clear = () => {
			if (ensurePromises.get(socketPath) === promise) {
				ensurePromises.delete(socketPath);
			}
		};
		promise.then(clear, clear);
	}
	return promise;
}

const EARLY_LAUNCH_EXCLUDED_FLAGS = new Set(["--help", "-h", "--version", "-v", "--list-models", "--export"]);

export function shouldStartDaemonEarly(args: readonly string[], startupBenchmark: boolean): boolean {
	if (startupBenchmark) {
		return false;
	}
	const modeIndex = args.indexOf("--mode");
	if (modeIndex !== -1 && args[modeIndex + 1] === "daemon") {
		return false;
	}
	if (args.some((arg) => EARLY_LAUNCH_EXCLUDED_FLAGS.has(arg))) {
		return false;
	}
	const firstPositional = findFirstPositionalArgument(args);
	if (!firstPositional || !isCommandPositional(firstPositional)) {
		return true;
	}
	// Prompt-run flags keep a following command word on the chat path (the
	// rotation skips them), so these runs need the early daemon boot too.
	if (args.slice(0, firstPositional.index).some((arg) => PROMPT_RUN_FLAGS.has(arg))) {
		return true;
	}
	if (firstPositional.value === "help") {
		return extractHelpCommandPath(args, firstPositional.index + 1) === undefined;
	}
	return firstPositional.value === "agents" || args.includes("--print") || args.includes("-p");
}

export function maybeStartDaemonEarly(args: readonly string[]): void {
	const benchmarkFlag = (process.env.PI_STARTUP_BENCHMARK ?? "").toLowerCase();
	const startupBenchmark = benchmarkFlag === "1" || benchmarkFlag === "true" || benchmarkFlag === "yes";
	if (!shouldStartDaemonEarly(args, startupBenchmark)) {
		return;
	}
	if (args.some((arg) => ["--", "--cwd", "--session-dir", "--no-session"].includes(arg))) return;
	const socketIndex = args.indexOf("--daemon-socket");
	const rawSocketPath =
		socketIndex !== -1
			? args[socketIndex + 1] || defaultDaemonSocketPath()
			: (repositoryDaemon(process.cwd())?.socketPath ?? defaultDaemonSocketPath());
	void ensureInteractiveDaemonRunning(normalizeSocketPath(rawSocketPath));
}
