import { createHash } from "node:crypto";
import { chmodSync, constants, existsSync, lstatSync, mkdirSync, type Stats, statSync, unlinkSync } from "node:fs";
import { access } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { normalizeSocketPath } from "../../utils/daemon-socket-path.js";

export { normalizeSocketPath } from "../../utils/daemon-socket-path.js";

const DAEMON_SOCKET_MODE = 0o600;
const DAEMON_SOCKET_DIR_MODE = 0o700;
const WORKER_SOCKET_NAME = "worker-000000000000-000000000000.sock";
const DAEMON_SOCKET_RELEASE_GRACE_MS = 1000;
const DAEMON_SOCKET_RELEASE_POLL_MS = 25;
const DAEMON_SOCKET_LOCK_STALE_MS = 5000;
const DAEMON_SOCKET_LOCK_UPDATE_MS = 1000;

type DaemonSocketCompromiseListener = (error: Error) => void;

export class DaemonSocketPathLease {
	private released = false;
	private compromisedError?: Error;
	private readonly compromiseListeners = new Set<DaemonSocketCompromiseListener>();

	constructor(
		readonly socketPath: string,
		private readonly releaseLock: () => Promise<void>,
	) {}

	get compromise(): Error | undefined {
		return this.compromisedError;
	}

	onCompromised(listener: DaemonSocketCompromiseListener): () => void {
		if (this.compromisedError) {
			this.notifyCompromiseListener(listener, this.compromisedError);
			return () => {};
		}
		this.compromiseListeners.add(listener);
		return () => this.compromiseListeners.delete(listener);
	}

	recordCompromise(error: Error): void {
		if (this.compromisedError) return;
		this.compromisedError = error;
		const listeners = [...this.compromiseListeners];
		this.compromiseListeners.clear();
		for (const listener of listeners) this.notifyCompromiseListener(listener, error);
	}

	async release(): Promise<void> {
		if (this.released) return;
		this.released = true;
		this.compromiseListeners.clear();
		await this.releaseLock();
	}

	private notifyCompromiseListener(listener: DaemonSocketCompromiseListener, error: Error): void {
		try {
			listener(error);
		} catch {
			// A lease callback must not rethrow from proper-lockfile's refresh callback.
		}
	}
}

export interface DaemonSocketIdentity {
	dev: number;
	ino: number;
}

export function defaultDaemonSocketPath(): string {
	if (process.platform === "win32") {
		return "\\\\.\\pipe\\prime-agent-daemon";
	}
	return join(defaultDaemonSocketDir(), "daemon.sock");
}

export async function acquireDaemonSocketPathLease(socketPath: string): Promise<DaemonSocketPathLease | undefined> {
	ensureDefaultDaemonSocketDir(socketPath);
	if (process.platform === "win32") {
		return undefined;
	}
	// The lock below retries every error, so report a folder that cannot hold it first. "/." makes a file fail too.
	await access(`${dirname(socketPath)}/.`, constants.W_OK | constants.X_OK);
	let lease: DaemonSocketPathLease | undefined;
	let pendingCompromise: Error | undefined;
	const releaseLock = await lockfile.lock(socketPath, {
		realpath: false,
		stale: DAEMON_SOCKET_LOCK_STALE_MS,
		update: DAEMON_SOCKET_LOCK_UPDATE_MS,
		onCompromised: (error) => {
			if (lease) lease.recordCompromise(error);
			else pendingCompromise = error;
		},
		retries: {
			retries: 600,
			factor: 1,
			minTimeout: DAEMON_SOCKET_RELEASE_POLL_MS,
			maxTimeout: DAEMON_SOCKET_RELEASE_POLL_MS,
		},
	});
	lease = new DaemonSocketPathLease(socketPath, releaseLock);
	if (pendingCompromise) lease.recordCompromise(pendingCompromise);
	return lease;
}

export async function prepareDaemonSocketPath(socketPath: string, lease?: DaemonSocketPathLease): Promise<void> {
	ensureDefaultDaemonSocketDir(socketPath);

	if (process.platform === "win32") {
		return;
	}
	if (lease) {
		assertSocketLease(socketPath, lease);
		assertSocketLeaseHeld(socketPath, lease);
		await prepareUnixDaemonSocketPath(socketPath, lease);
		return;
	}
	if (!existsSync(socketPath)) {
		return;
	}
	if (await canConnectToUnixSocket(socketPath)) {
		throw new Error(`Daemon socket already in use: ${socketPath}`);
	}
	const ownedLease = await acquireDaemonSocketPathLease(socketPath);
	try {
		await prepareUnixDaemonSocketPath(socketPath, ownedLease);
	} finally {
		await ownedLease?.release();
	}
}

async function prepareUnixDaemonSocketPath(socketPath: string, lease?: DaemonSocketPathLease): Promise<void> {
	if (!existsSync(socketPath)) {
		return;
	}

	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return;
		}
		throw error;
	}
	if (!stat.isSocket()) {
		throw new Error(`Daemon socket path exists and is not a socket: ${socketPath}`);
	}

	const staleIdentity: DaemonSocketIdentity = { dev: stat.dev, ino: stat.ino };
	if (await canConnectToUnixSocket(socketPath)) {
		throw new Error(`Daemon socket already in use: ${socketPath}`);
	}
	const deadline = Date.now() + DAEMON_SOCKET_RELEASE_GRACE_MS;
	while (Date.now() < deadline) {
		await delay(DAEMON_SOCKET_RELEASE_POLL_MS);
		if (!existsSync(socketPath)) {
			return;
		}
		let currentIdentity: DaemonSocketIdentity | undefined;
		try {
			currentIdentity = getDaemonSocketIdentity(socketPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return;
			}
			throw error;
		}
		if (!currentIdentity || currentIdentity.dev !== staleIdentity.dev || currentIdentity.ino !== staleIdentity.ino) {
			throw new Error(`Daemon socket changed ownership while waiting for cleanup: ${socketPath}`);
		}
		if (await canConnectToUnixSocket(socketPath)) {
			throw new Error(`Daemon socket already in use: ${socketPath}`);
		}
	}

	if (lease) assertSocketLeaseHeld(socketPath, lease);
	withCheckedDaemonSocketDir(socketPath, () => unlinkSync(socketPath));
}

export function restrictDaemonSocketPath(socketPath: string): void {
	if (process.platform === "win32") {
		return;
	}
	chmodSync(socketPath, DAEMON_SOCKET_MODE);
}

export function getDaemonSocketIdentity(socketPath: string): DaemonSocketIdentity | undefined {
	if (process.platform === "win32") {
		return undefined;
	}
	const stat = lstatSync(socketPath);
	return { dev: stat.dev, ino: stat.ino };
}

export function cleanupDaemonSocketPath(
	socketPath: string,
	expectedIdentity?: DaemonSocketIdentity,
	lease?: DaemonSocketPathLease,
): void {
	if (process.platform === "win32") {
		return;
	}
	if (lease) {
		assertSocketLease(socketPath, lease);
		if (lease.compromise) {
			return;
		}
		try {
			cleanupUnixDaemonSocketPath(socketPath, expectedIdentity);
		} catch {
			// Best effort cleanup; shutdown should not be blocked by socket unlink failures.
		}
		return;
	}
	try {
		assertExistingSharedDefaultDaemonSocketDir(socketPath);
	} catch {
		return;
	}
	let releaseLock: (() => void) | undefined;
	let lockCompromised = false;
	try {
		releaseLock = lockfile.lockSync(socketPath, {
			realpath: false,
			stale: DAEMON_SOCKET_LOCK_STALE_MS,
			update: DAEMON_SOCKET_LOCK_UPDATE_MS,
			onCompromised: () => {
				lockCompromised = true;
			},
			retries: 0,
		});
	} catch {
		return;
	}
	if (lockCompromised) {
		try {
			releaseLock();
		} catch {
			// Best effort release.
		}
		return;
	}
	try {
		cleanupUnixDaemonSocketPath(socketPath, expectedIdentity);
	} catch {
		// Best effort cleanup; shutdown should not be blocked by socket unlink failures.
	} finally {
		try {
			releaseLock();
		} catch {
			// Best effort cleanup; a failed release is recoverable as a stale lock.
		}
	}
}

function cleanupUnixDaemonSocketPath(socketPath: string, expectedIdentity?: DaemonSocketIdentity): void {
	if (!existsSync(socketPath)) {
		return;
	}
	if (expectedIdentity) {
		const currentIdentity = getDaemonSocketIdentity(socketPath);
		if (
			!currentIdentity ||
			currentIdentity.dev !== expectedIdentity.dev ||
			currentIdentity.ino !== expectedIdentity.ino
		) {
			return;
		}
	}
	withCheckedDaemonSocketDir(socketPath, () => unlinkSync(socketPath));
}

function assertSocketLease(socketPath: string, lease: DaemonSocketPathLease): void {
	if (lease.socketPath !== socketPath) {
		throw new Error(`Daemon socket lease does not match ${socketPath}`);
	}
}

function assertSocketLeaseHeld(socketPath: string, lease: DaemonSocketPathLease): void {
	if (lease.compromise) {
		throw new Error(`Daemon socket lease for ${socketPath} was compromised: ${lease.compromise.message}`);
	}
}

function daemonSocketPathLimit(): number {
	return process.platform === "linux" ? 107 : 103;
}

function defaultDaemonSocketLocation(): { dir: string; sharedParent: boolean } {
	const suffix = typeof process.getuid === "function" ? String(process.getuid()) : "user";
	const tempRoot = process.platform === "win32" ? tmpdir() : resolve(tmpdir());
	const dir = join(tempRoot, `prime-agent-${suffix}`);
	if (process.platform === "win32" || Buffer.byteLength(join(dir, WORKER_SOCKET_NAME)) <= daemonSocketPathLimit()) {
		return { dir, sharedParent: process.platform !== "win32" && dirname(dir) === "/tmp" };
	}
	const key = createHash("sha256").update(tempRoot).digest("hex").slice(0, 12);
	return { dir: join("/tmp", `prime-agent-${suffix}-${key}`), sharedParent: true };
}

export function isInDefaultDaemonSocketDir(socketPath: string): boolean {
	return normalizeSocketPath(dirname(socketPath)) === normalizeSocketPath(defaultDaemonSocketLocation().dir);
}

export function isDefaultDaemonSocketPath(socketPath: string): boolean {
	const path =
		process.platform === "win32"
			? "\\\\.\\pipe\\prime-agent-daemon"
			: join(defaultDaemonSocketLocation().dir, "daemon.sock");
	return normalizeSocketPath(socketPath) === normalizeSocketPath(path);
}

export function defaultDaemonSocketDir(): string {
	return defaultDaemonSocketLocation().dir;
}

export class DaemonSocketDirectoryError extends Error {}

interface DaemonProbeClient {
	connect(timeoutMs: number): Promise<void>;
	close(): void;
}

/** Only classify failures from the connection attempt, not subsequent RPCs. */
export async function connectDaemonIfListening(client: DaemonProbeClient, timeoutMs: number): Promise<boolean> {
	try {
		await client.connect(timeoutMs);
		return true;
	} catch (error) {
		client.close();
		if (error instanceof DaemonSocketDirectoryError) throw error;
		return false;
	}
}

export async function canConnectToDaemon(client: DaemonProbeClient, timeoutMs: number): Promise<boolean> {
	if (!(await connectDaemonIfListening(client, timeoutMs))) return false;
	client.close();
	return true;
}

export function ensureSharedDefaultDaemonSocketDir(socketPath?: string): void {
	if (process.platform === "win32") return;
	const { dir, sharedParent } = defaultDaemonSocketLocation();
	if (!sharedParent || (socketPath !== undefined && dirname(normalizeSocketPath(socketPath)) !== dir)) return;
	try {
		ensureSharedDaemonSocketDir(dir);
	} catch (error) {
		throw new DaemonSocketDirectoryError(error instanceof Error ? error.message : String(error), { cause: error });
	}
}

/** Read-only consumers must not create the directory merely to inspect it. */
export function assertExistingSharedDefaultDaemonSocketDir(socketPath?: string): void {
	const { dir, sharedParent } = defaultDaemonSocketLocation();
	if (!sharedParent || (socketPath !== undefined && dirname(normalizeSocketPath(socketPath)) !== dir)) return;
	const existing = lstatSync(dir, { throwIfNoEntry: false });
	if (!existing) return;
	assertSafeSharedParent();
	assertDaemonSocketDir(dir, existing, true);
}

/** Recheck immediately before a destructive operation on a daemon or its socket. */
export function withCheckedDaemonSocketDir<T>(socketPath: string, action: () => T): T {
	assertExistingSharedDefaultDaemonSocketDir(socketPath);
	return action();
}

function ensureSharedDaemonSocketDir(dir: string): void {
	assertSafeSharedParent();
	const existing = lstatSync(dir, { throwIfNoEntry: false });
	if (!existing) {
		try {
			mkdirSync(dir, { mode: DAEMON_SOCKET_DIR_MODE });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	assertDaemonSocketDir(dir, existing ?? lstatSync(dir), true);
}

function assertSafeSharedParent(): void {
	// /tmp is a symlink on macOS. Verify both the link and the directory it resolves to.
	const uid = process.getuid?.();
	const link = lstatSync("/tmp");
	const parent = statSync("/tmp");
	if (
		(link.uid !== 0 && link.uid !== uid) ||
		!parent.isDirectory() ||
		(parent.uid !== 0 && parent.uid !== uid) ||
		((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)
	) {
		throw new Error(
			"Unsafe daemon socket fallback parent: /tmp must be owned by root or the current user and sticky if writable by others",
		);
	}
}

function assertDaemonSocketDir(dir: string, stat: Stats, sharedParent: boolean): void {
	if (!stat.isDirectory()) {
		throw new Error(`Daemon socket directory exists and is not a directory: ${dir}`);
	}
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error(`Daemon socket directory is not owned by the current user: ${dir}`);
	}
	// Linux mkdir can inherit setgid from the parent without widening access.
	if (sharedParent && (stat.mode & 0o5777) !== DAEMON_SOCKET_DIR_MODE) {
		throw new Error(`Daemon socket directory must have 0700 permissions: ${dir}`);
	}
}

function ensureDefaultDaemonSocketDir(socketPath: string): void {
	if (process.platform === "win32") return;
	const limit = daemonSocketPathLimit();
	if (Buffer.byteLength(socketPath) > limit) {
		throw new Error(`Daemon socket path is too long (maximum ${limit} UTF-8 bytes): ${socketPath}`);
	}
	const { dir, sharedParent } = defaultDaemonSocketLocation();
	if (dirname(normalizeSocketPath(socketPath)) !== normalizeSocketPath(dir)) return;
	if (sharedParent) {
		ensureSharedDaemonSocketDir(dir);
		return;
	}
	const existing = lstatSync(dir, { throwIfNoEntry: false });
	if (!existing) {
		mkdirSync(dir, { recursive: true, mode: DAEMON_SOCKET_DIR_MODE });
	}
	assertDaemonSocketDir(dir, existing ?? lstatSync(dir), false);
	chmodSync(dir, DAEMON_SOCKET_DIR_MODE);
}

function canConnectToUnixSocket(socketPath: string): Promise<boolean> {
	return new Promise((resolveConnect) => {
		const socket = createConnection(socketPath);
		let settled = false;
		let timeoutId: ReturnType<typeof setTimeout> | undefined;

		const finish = (canConnect: boolean) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timeoutId) {
				clearTimeout(timeoutId);
			}
			socket.removeAllListeners();
			socket.destroy();
			resolveConnect(canConnect);
		};

		timeoutId = setTimeout(() => finish(false), 250);
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
