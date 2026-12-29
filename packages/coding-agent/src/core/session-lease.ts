import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { lockSync } from "proper-lockfile";
import { execFileSyncHidden, isProcessAlive } from "../utils/child-process.js";
import { readFileChunksSync, splitBufferLines } from "../utils/file-lines.js";
import { readSessionHeaderLineSync as readFirstLineSync } from "./session-rotation-state.js";
import { canonicalStoragePath, isSessionArchivePath } from "./session-storage-paths.js";

export const SESSION_LEASES_ENABLED_ENV = "PRIME_AGENT_INTERNAL_SESSION_LEASES";
export const SESSION_LEASE_OWNER_ID_ENV = "PRIME_AGENT_INTERNAL_SESSION_LEASE_OWNER_ID";

interface SessionLeaseOwner {
	version: 1;
	token: string;
	pid: number;
	processStartId?: string;
	activeSessionId?: string;
	sessionPath: string;
	createdAt: string;
}

export class SessionAlreadyActiveError extends Error {
	readonly code = "session_already_active" as const;

	constructor(
		readonly sessionPath: string,
		readonly activeSessionId?: string,
	) {
		super(
			activeSessionId
				? `Session is already active in ${activeSessionId}: ${sessionPath}`
				: `Session is already active in another process: ${sessionPath}`,
		);
		this.name = "SessionAlreadyActiveError";
	}
}

/** Where to put the lock beside a transcript: create a missing parent folder, or leave it missing. */
export type TranscriptLock = "create-folder" | "existing-folder";

interface LeaseClaim {
	readonly directory: string;
	readonly token: string;
}

/** `<transcript>.lock` and the guard, candidate and quarantine folders that lockers put beside it. */
export function isSessionLeaseDirectoryName(name: string): boolean {
	return /\.jsonl\.lock(\.guard|\.candidate-.*|\.stale-.*)?$/.test(name);
}

const ownedSessionLeases = new Map<string, SessionLease>();
const runtimeWriterLeases = new WeakMap<object, SessionLease>();

export class SessionLease {
	private released = false;
	private writer: object | undefined;

	bindWriter(manager: object): void {
		this.writer = manager;
	}
	isWriter(manager: object): boolean {
		return this.writer === manager;
	}

	constructor(
		readonly sessionPath: string,
		private readonly directory: string,
		private readonly token: string,
		private readonly transcriptClaim?: LeaseClaim,
	) {
		ownedSessionLeases.set(directory, this);
	}

	isHeld(): boolean {
		if (this.released) return false;
		return (
			isClaimHeld({ directory: this.directory, token: this.token }) &&
			(!this.transcriptClaim || isClaimHeld(this.transcriptClaim))
		);
	}

	release(movedTranscriptPath?: string): void {
		if (this.released) {
			return;
		}
		this.released = true;
		if (ownedSessionLeases.get(this.directory) === this) ownedSessionLeases.delete(this.directory);
		if (this.transcriptClaim) {
			const { directory, token } = this.transcriptClaim;
			releaseClaim({ directory: movedTranscriptPath ? `${movedTranscriptPath}.lock` : directory, token });
		}
		releaseClaim({ directory: this.directory, token: this.token });
	}
}

function isClaimHeld({ directory, token }: LeaseClaim): boolean {
	const owner = readLeaseOwner(directory);
	return typeof owner === "object" && owner.token === token && owner.pid === process.pid;
}

function releaseClaim({ directory, token }: LeaseClaim): void {
	try {
		withLeaseGuard(directory, () => {
			const owner = readLeaseOwner(directory);
			if (typeof owner === "object" && owner.token === token) {
				reclaimStaleLease(directory);
			}
		});
	} catch {
		// Lease cleanup is best-effort. A stale owner is reclaimed by the next process.
		// A deleted or moved folder took the lock with it; the guard does not recreate it.
	}
}

function leasesEnabled(environment: NodeJS.ProcessEnv): boolean {
	const value = environment[SESSION_LEASES_ENABLED_ENV]?.toLowerCase();
	return value === "1" || value === "true" || value === "yes";
}

function leaseDirectory(agentDir: string, sessionPath: string): string {
	const key = createHash("sha256").update(sessionPath).digest("hex");
	return join(agentDir, "session-leases", `${key}.lock`);
}

export function canonicalSessionPath(sessionPath: string): string {
	const resolvedPath = resolve(sessionPath);
	try {
		return realpathSync(resolvedPath);
	} catch {
		try {
			return join(realpathSync(dirname(resolvedPath)), basename(resolvedPath));
		} catch {
			return resolvedPath;
		}
	}
}

/**
 * The identity a lease is keyed on: missing folders and dangling links resolve to where the file will be.
 * A path that cannot be resolved, such as a link loop or a file used as a folder, falls back to
 * canonicalSessionPath so that those callers keep their results. Acquiring still refuses such a path.
 */
export function leaseSessionPath(sessionPath: string): string {
	try {
		return canonicalStoragePath(sessionPath);
	} catch {
		return canonicalSessionPath(sessionPath);
	}
}

/** The runtime binds its existing lease; an unrelated SDK manager cannot borrow it by pathname. */
export function bindSessionWriterLease(manager: object, lease: SessionLease | undefined): void {
	if (lease) {
		lease.bindWriter(manager);
		runtimeWriterLeases.set(manager, lease);
	} else runtimeWriterLeases.delete(manager);
}

export function ownsSessionLease(manager: object, sessionPath: string, agentDir: string): boolean {
	const path = leaseSessionPath(sessionPath);
	const lease = runtimeWriterLeases.get(manager);
	return (
		lease !== undefined &&
		lease.sessionPath === path &&
		ownedSessionLeases.get(leaseDirectory(agentDir, path)) === lease &&
		lease.isWriter(manager) &&
		lease.isHeld()
	);
}

/** Conservative presence; acquisition decides whether an owner permits the operation. */
export function hasSessionLease(sessionPath: string, agentDir: string): boolean {
	try {
		statSync(leaseDirectory(agentDir, leaseSessionPath(sessionPath)));
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

// An unreadable owner may hold a live lease. Only a missing owner is safely absent.
function readLeaseOwner(directory: string): SessionLeaseOwner | "absent" | "unreadable" {
	const ownerPath = join(directory, "owner.json");
	let raw: string;
	try {
		raw = readFileSync(ownerPath, "utf8");
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
	}
	try {
		const parsed = JSON.parse(raw) as Partial<SessionLeaseOwner>;
		if (
			parsed.version !== 1 ||
			typeof parsed.token !== "string" ||
			typeof parsed.pid !== "number" ||
			typeof parsed.sessionPath !== "string" ||
			typeof parsed.createdAt !== "string"
		) {
			throw new TypeError(`Corrupt session lease owner file: ${ownerPath} (missing or invalid required fields)`);
		}
		return parsed as SessionLeaseOwner;
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof TypeError) {
			throw new Error(`Corrupt session lease owner file: ${ownerPath} - ${error.message}`);
		}
		throw error;
	}
}

interface ProcessQueryOptions {
	env?: NodeJS.ProcessEnv;
}

type ProcessQuery = (command: string, args: string[], options?: ProcessQueryOptions) => string;

function runProcessQuery(command: string, args: string[], options?: ProcessQueryOptions): string {
	return execFileSyncHidden(command, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		env: options?.env,
	});
}

export function getWindowsProcessStartId(pid: number, query: ProcessQuery = runProcessQuery): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) {
		return undefined;
	}
	try {
		const startTicks = query("powershell.exe", [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`([System.Diagnostics.Process]::GetProcessById(${pid})).StartTime.ToUniversalTime().Ticks`,
		]).trim();
		return /^\d+$/.test(startTicks) ? `win:${startTicks}` : undefined;
	} catch {
		return undefined;
	}
}

export function getPsProcessStartId(pid: number, query: ProcessQuery = runProcessQuery): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) {
		return undefined;
	}
	try {
		// `lstart` is rendered in the subprocess timezone and locale, so pin both for a durable identity.
		const startTime = query("ps", ["-p", String(pid), "-o", "lstart="], {
			env: { ...process.env, LC_ALL: "C", LC_TIME: "C", LANG: "C", TZ: "UTC" },
		}).trim();
		return startTime ? `ps:${startTime}` : undefined;
	} catch {
		return undefined;
	}
}

export function getProcessStartId(pid: number): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) {
		return undefined;
	}
	if (process.platform === "win32") {
		return getWindowsProcessStartId(pid);
	}
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const commandEnd = stat.lastIndexOf(")");
		const fields = stat.slice(commandEnd + 2).split(" ");
		const startTime = fields[19];
		if (startTime) {
			return `proc:${startTime}`;
		}
	} catch {
		// Fall through to the portable process listing used on macOS and BSD.
	}
	return getPsProcessStartId(pid);
}

let currentProcessStartId: string | undefined;
let currentProcessStartIdRead = false;

function getCurrentProcessStartId(): string | undefined {
	if (!currentProcessStartIdRead) {
		currentProcessStartId = getProcessStartId(process.pid);
		currentProcessStartIdRead = true;
	}
	return currentProcessStartId;
}

function isLeaseOwnerAlive(owner: SessionLeaseOwner): boolean {
	if (!isProcessAlive(owner.pid)) {
		return false;
	}
	if (!owner.processStartId) {
		return true;
	}
	const currentStartId = getProcessStartId(owner.pid);
	// A query of another kind (ps instead of /proc) cannot disprove the recorded identity.
	return (
		currentStartId === undefined ||
		currentStartId.split(":", 1)[0] !== owner.processStartId.split(":", 1)[0] ||
		currentStartId === owner.processStartId
	);
}

function withLeaseGuard<T>(directory: string, action: () => T): T;
function withLeaseGuard<T>(directory: string, action: () => T, onUnwritable: () => T): T;
function withLeaseGuard<T>(directory: string, action: () => T, onUnwritable?: () => T): T {
	let release: (() => void) | undefined;
	let guardCompromised = false;
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			release = lockSync(directory, {
				realpath: false,
				lockfilePath: `${directory}.guard`,
				stale: 5000,
				onCompromised: () => {
					guardCompromised = true;
				},
			});
			break;
		} catch (error) {
			const { code, syscall } = error as NodeJS.ErrnoException;
			// rmdir: proper-lockfile could not remove a stale guard.
			if (onUnwritable && (syscall === "mkdir" || syscall === "rmdir") && isUnwritableCode(code)) {
				return onUnwritable();
			}
			if (code !== "ELOCKED") {
				throw error;
			}
			if (attempt === 99) {
				throw new Error(`Could not coordinate session lease: ${directory}`);
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	if (!release) {
		throw new Error(`Could not coordinate session lease: ${directory}`);
	}
	const assertGuardHeld = () => {
		if (guardCompromised) throw new Error(`Session lease guard was compromised: ${directory}`);
	};
	try {
		assertGuardHeld();
		const result = action();
		assertGuardHeld();
		return result;
	} finally {
		if (guardCompromised) {
			try {
				release();
			} catch {
				// The compromised guard no longer owns a lock that can be safely released.
			}
		} else {
			release();
		}
	}
}

export function isRenameTargetContention(
	directory: string,
	code: string | undefined,
	platform: string = process.platform,
): boolean {
	// POSIX: renameSync into an existing directory raises EEXIST or ENOTEMPTY.
	if (code === "EEXIST" || code === "ENOTEMPTY") {
		return true;
	}
	// Windows: renameSync into an existing directory raises EPERM or EACCES
	// instead of EEXIST.  Only treat them as contention when the target
	// actually exists so real permission errors still propagate.
	if ((code === "EPERM" || code === "EACCES") && platform === "win32") {
		try {
			return existsSync(directory);
		} catch {
			return false;
		}
	}
	return false;
}

function reclaimStaleLease(directory: string): boolean {
	const stalePath = `${directory}.stale-${process.pid}-${randomUUID()}`;
	const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 1; ; attempt++) {
		try {
			renameSync(directory, stalePath);
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return true;
			const transient = process.platform === "win32" && (code === "EBUSY" || code === "EPERM" || code === "EACCES");
			if (!transient || attempt >= 8) return false;
			Atomics.wait(sleepBuffer, 0, 0, 10 * attempt);
		}
	}
	try {
		rmSync(stalePath, { recursive: true, force: true, maxRetries: 8, retryDelay: 10 });
	} catch {
		// The quarantined directory no longer owns the lease path.
	}
	return true;
}

function parseHeaderLine(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

/** The first line that opening the session would parse: it strips leading NUL bytes and skips blank and malformed lines. */
function firstParsedLine(sessionPath: string): unknown {
	const value = parseHeaderLine(readFirstLineSync(sessionPath) ?? "");
	if (value !== undefined) return value;
	for (const { line } of splitBufferLines(readFileChunksSync(sessionPath))) {
		let start = 0;
		while (line[start] === 0) start++;
		const recovered = parseHeaderLine(line.toString("utf8", start));
		if (recovered !== undefined) return recovered;
	}
	return undefined;
}

export function readPersistedSessionId(sessionPath: string): string {
	const header = firstParsedLine(sessionPath) as { type?: unknown; id?: unknown } | null | undefined;
	if (header?.type !== "session" || typeof header.id !== "string" || header.id.length === 0) {
		throw new Error(`Invalid session header: ${sessionPath}`);
	}
	return header.id;
}

/** A snapshot check, not a reservation: another owner can start after this returns. */
export function findLiveSessionCopy(
	sessionPath: string,
	agentDir: string,
	onSkippedLease: (path: string) => void,
): string | undefined {
	const targetPath = canonicalSessionPath(sessionPath);
	let sessionId: string;
	try {
		sessionId = readPersistedSessionId(targetPath);
	} catch {
		onSkippedLease(targetPath);
		return undefined;
	}

	const root = join(agentDir, "session-leases");
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") onSkippedLease(root);
		return undefined;
	}

	for (const entry of entries) {
		if (!entry.endsWith(".lock")) continue;
		const directory = join(root, entry);
		try {
			const owner = readLeaseOwner(directory);
			if (owner === "absent") continue;
			if (owner === "unreadable") {
				onSkippedLease(directory);
				continue;
			}
			const ownerPath = canonicalSessionPath(owner.sessionPath);
			if (ownerPath === targetPath) continue;
			if (readPersistedSessionId(ownerPath) !== sessionId) continue;
			if (isLeaseOwnerAlive(owner)) return ownerPath;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			// Unattributable records must not block unrelated saved-session wakes or be reclaimed.
			onSkippedLease(directory);
		}
	}
	return undefined;
}

export function acquireSessionLease(
	sessionPath: string | undefined,
	agentDir: string,
	environment: NodeJS.ProcessEnv = process.env,
	transcriptLock?: TranscriptLock,
): SessionLease | undefined {
	if (sessionPath && isSessionArchivePath(sessionPath)) {
		throw new Error(`Cannot acquire a session archive lease: ${sessionPath}`);
	}
	if (!sessionPath || !leasesEnabled(environment)) {
		return undefined;
	}
	const canonicalPath = leaseSessionPath(sessionPath);
	const root = join(agentDir, "session-leases");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const directory = leaseDirectory(agentDir, canonicalPath);
	// The agent folder lease comes first: its refusal names an active session of this daemon's agent folder.
	const token = withLeaseGuard(directory, () => claimLeaseDirectory(directory, canonicalPath, environment));
	try {
		const transcriptClaim = transcriptLock && claimTranscriptLock(canonicalPath, transcriptLock, environment);
		return new SessionLease(canonicalPath, directory, token, transcriptClaim);
	} catch (error) {
		releaseClaim({ directory, token });
		// The owner of the lock beside the transcript belongs to another agent folder: its ID means nothing here.
		if (error instanceof SessionAlreadyActiveError) throw new SessionAlreadyActiveError(canonicalPath);
		throw error;
	}
}

function isUnwritableCode(code: string | undefined): boolean {
	return code === "EACCES" || code === "EROFS";
}

/**
 * The lock beside the transcript, which daemons with other agent folders see too.
 * Undefined when the folder is missing or cannot be written: nothing is locked there.
 */
function claimTranscriptLock(
	sessionPath: string,
	mode: TranscriptLock,
	environment: NodeJS.ProcessEnv,
): LeaseClaim | undefined {
	const folder = dirname(sessionPath);
	if (mode === "existing-folder") {
		if (!existsSync(folder) || !statSync(folder).isDirectory()) return undefined;
	} else {
		try {
			mkdirSync(folder, { recursive: true });
		} catch (error) {
			if (isUnwritableCode((error as NodeJS.ErrnoException).code)) return undefined;
			throw error;
		}
	}
	const directory = `${sessionPath}.lock`;
	return withLeaseGuard(
		directory,
		() => ({ directory, token: claimLeaseDirectory(directory, sessionPath, environment) }),
		() => {
			// The folder cannot be written now, but a daemon may have locked it while it could.
			if (lstatSync(directory, { throwIfNoEntry: false })) {
				const owner = readLeaseOwner(directory);
				if (owner === "unreadable" || (owner !== "absent" && isLeaseOwnerAlive(owner))) {
					throw new SessionAlreadyActiveError(sessionPath);
				}
			}
			return undefined;
		},
	);
}

/** Publish an owner record at `directory`, reclaiming a dead one. Runs under the directory's guard. */
function claimLeaseDirectory(directory: string, sessionPath: string, environment: NodeJS.ProcessEnv): string {
	for (let attempt = 0; attempt < 3; attempt++) {
		const token = randomUUID();
		const candidateDirectory = `${directory}.candidate-${process.pid}-${token}`;
		const owner: SessionLeaseOwner = {
			version: 1,
			token,
			pid: process.pid,
			processStartId: getCurrentProcessStartId(),
			activeSessionId: environment[SESSION_LEASE_OWNER_ID_ENV],
			sessionPath,
			createdAt: new Date().toISOString(),
		};
		mkdirSync(candidateDirectory, { mode: 0o700 });
		try {
			writeFileSync(join(candidateDirectory, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, {
				mode: 0o600,
			});
			renameSync(candidateDirectory, directory);
			return token;
		} catch (error) {
			const err = error as NodeJS.ErrnoException;
			rmSync(candidateDirectory, { recursive: true, force: true });
			if (err.code === "ENOENT") {
				// Candidate vanished - treat as retryable race.
				continue;
			}
			if (isRenameTargetContention(directory, err.code)) {
				const existingOwner = readLeaseOwner(directory);
				if (existingOwner === "unreadable") {
					continue;
				}
				if (existingOwner !== "absent" && isLeaseOwnerAlive(existingOwner)) {
					throw new SessionAlreadyActiveError(sessionPath, existingOwner.activeSessionId);
				}
				reclaimStaleLease(directory);
				continue;
			}
			throw error;
		}
	}

	const owner = existsSync(directory) ? readLeaseOwner(directory) : undefined;
	if (typeof owner === "object" && isLeaseOwnerAlive(owner)) {
		throw new SessionAlreadyActiveError(sessionPath, owner.activeSessionId);
	}
	throw new Error(`Could not acquire session lease: ${sessionPath}`);
}
