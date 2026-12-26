// One worker owns the writer lease beside each canonical session file.
import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { lockSync } from "proper-lockfile";
import { getProcessStartId } from "../orphan-process-journal.ts";
import { isProcessAlive } from "../utils/child-process.ts";

export interface SessionLease {
	readonly sessionPath: string;
	assertHeld(): void;
	release(): void;
}

export interface SessionFileIdentity {
	readonly requested: string;
	readonly sessionId: string;
	readonly path: string;
	readonly dev: number;
	readonly ino: number;
}

/** Recheck the selected file and path under its writer lease immediately before a picker write. */
export function assertSessionFile(lease: SessionLease, expected: SessionFileIdentity): void {
	lease.assertHeld();
	const file = lstatSync(expected.path, { throwIfNoEntry: false });
	if (
		lease.sessionPath !== expected.path ||
		canonicalSessionPath(expected.requested) !== expected.path ||
		!file?.isFile() ||
		file.dev !== expected.dev ||
		file.ino !== expected.ino
	)
		throw new Error("Session file changed before the picker write");
}

interface SessionLeaseOwner {
	version: 1;
	token: string;
	pid: number;
	processStartId?: string;
	sessionPath: string;
	createdAt: string;
}

export class SessionAlreadyActiveError extends Error {
	readonly code = "session_already_active";
	readonly sessionPath: string;

	constructor(sessionPath: string) {
		super(`Session is already active in another process: ${sessionPath}`);
		this.name = "SessionAlreadyActiveError";
		this.sessionPath = sessionPath;
	}
}

export function acquireSessionLease(sessionFile: string): SessionLease {
	const sessionPath = canonicalSessionPath(sessionFile);
	const directory = `${sessionPath}.lock`;
	mkdirSync(dirname(sessionPath), { recursive: true, mode: 0o700 });
	return withLeaseGuard(directory, () => {
		// POSIX rename can replace an empty directory. Inspect even an ownerless lock before publishing.
		if (lstatSync(directory, { throwIfNoEntry: false })) {
			const owner = readLeaseOwner(directory, sessionPath);
			if (isLeaseOwnerAlive(owner)) throw new SessionAlreadyActiveError(sessionPath);
			if (!reclaimStaleLease(directory)) throw new Error(`Could not reclaim session lease: ${sessionPath}`);
		}
		const owner: SessionLeaseOwner = {
			version: 1,
			token: randomUUID(),
			pid: process.pid,
			processStartId: getProcessStartId(process.pid),
			sessionPath,
			createdAt: new Date().toISOString(),
		};
		const candidate = `${directory}.candidate-${process.pid}-${owner.token}`;
		mkdirSync(candidate, { mode: 0o700 });
		try {
			writeFileSync(join(candidate, "owner.json"), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
			renameSync(candidate, directory);
		} catch (error) {
			rmSync(candidate, { recursive: true, force: true });
			if (
				isRenameTargetContention(directory, (error as NodeJS.ErrnoException).code) &&
				isLeaseOwnerAlive(readLeaseOwner(directory, sessionPath))
			) {
				throw new SessionAlreadyActiveError(sessionPath);
			}
			throw error;
		}
		let released = false;
		const ownsRecord = () => {
			const current = readLeaseOwner(directory, sessionPath);
			return current.token === owner.token && current.pid === process.pid;
		};
		return {
			sessionPath,
			assertHeld() {
				if (released || !ownsRecord()) throw new Error(`Session lease not held: ${sessionPath}`);
			},
			release() {
				if (released) return;
				withLeaseGuard(directory, () => {
					if (ownsRecord() && !reclaimStaleLease(directory)) {
						throw new Error(`Could not release session lease: ${sessionPath}`);
					}
				});
				released = true;
			},
		};
	});
}

/** Run a plain CLI write without taking or reclaiming the worker's lease. */
export function withPlainSessionWrite<T>(path: string, write: () => T): T {
	const sessionPath = canonicalSessionPath(path);
	const directory = `${sessionPath}.lock`;
	const writeIfUnheld = () => {
		if (
			lstatSync(directory, { throwIfNoEntry: false }) &&
			isLeaseOwnerAlive(readLeaseOwner(directory, sessionPath))
		) {
			const error = new SessionAlreadyActiveError(sessionPath);
			throw new Error(`${error.code}: ${error.message}`, { cause: error });
		}
		return write();
	};
	// If this process cannot create the guard, neither can a worker with the same permissions.
	return withLeaseGuard(directory, writeIfUnheld, writeIfUnheld);
}

/** Resolve missing descendants too, without replacing or creating a symlink. */
export function canonicalSessionPath(path: string, seen = new Set<string>()): string {
	const absolute = resolve(path);
	if (seen.has(absolute)) throw new Error(`Cyclic session storage symlink: ${path}`);
	seen.add(absolute);
	try {
		return realpathSync(absolute);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	try {
		if (lstatSync(absolute).isSymbolicLink()) {
			return canonicalSessionPath(resolve(dirname(absolute), readlinkSync(absolute)), seen);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const parent = dirname(absolute);
	return parent === absolute ? absolute : join(canonicalSessionPath(parent, seen), basename(absolute));
}

function readLeaseOwner(directory: string, sessionPath: string): SessionLeaseOwner {
	const ownerPath = join(directory, "owner.json");
	let raw: string;
	try {
		raw = readFileSync(ownerPath, "utf8");
	} catch (cause) {
		throw new Error(`Could not read session lease owner: ${ownerPath}`, { cause });
	}
	try {
		const parsed = JSON.parse(raw) as Partial<SessionLeaseOwner> | null;
		if (
			parsed?.version !== 1 ||
			typeof parsed.token !== "string" ||
			!parsed.token ||
			typeof parsed.pid !== "number" ||
			!Number.isInteger(parsed.pid) ||
			parsed.pid <= 0 ||
			parsed.pid > 2_147_483_647 ||
			(parsed.processStartId !== undefined && typeof parsed.processStartId !== "string") ||
			parsed.sessionPath !== sessionPath ||
			typeof parsed.createdAt !== "string"
		) {
			throw new Error("missing or invalid required fields");
		}
		return parsed as SessionLeaseOwner;
	} catch (cause) {
		throw new Error(`Corrupt session lease owner file: ${ownerPath}`, { cause });
	}
}

function isLeaseOwnerAlive(owner: SessionLeaseOwner): boolean {
	if (!isProcessAlive(owner.pid)) {
		return false;
	}
	if (!owner.processStartId) {
		return true;
	}
	const currentStartId = getProcessStartId(owner.pid);
	// A fallback query (ps instead of /proc) cannot disprove the recorded identity.
	return (
		!currentStartId ||
		currentStartId.split(":", 1)[0] !== owner.processStartId.split(":", 1)[0] ||
		currentStartId === owner.processStartId
	);
}

/** Extend the existing bounded synchronous lease retry to worker-owned coordination only. */
export function waitForSessionLease(path: string): SessionLease {
	return spinLeaseSync(
		() => acquireSessionLease(path),
		(error) => error instanceof SessionAlreadyActiveError,
	);
}

function spinLeaseSync<T>(acquire: () => T, contended: (error: unknown) => boolean, failure?: () => Error): T {
	for (let attempt = 0; ; attempt++) {
		try {
			return acquire();
		} catch (error) {
			if (!contended(error)) throw error;
			if (attempt === 99) throw failure ? failure() : error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
}

function withLeaseGuard<T>(directory: string, action: () => T, onUnwritable?: () => T): T {
	let guardCompromised = false;
	let mkdirAttempted = false;
	let initialMkdirDenied: unknown;
	// A stat, mtime probe, stale cleanup, or release can fail with the same code as mkdir.
	const fs = onUnwritable && {
		mkdirSync(path: string) {
			const initial = !mkdirAttempted;
			mkdirAttempted = true;
			try {
				mkdirSync(path);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (initial && (code === "EACCES" || code === "EROFS")) initialMkdirDenied = error;
				throw error;
			}
		},
		realpathSync,
		rmdirSync,
		statSync,
		utimesSync,
	};
	let release: () => void;
	try {
		release = spinLeaseSync(
			() =>
				lockSync(directory, {
					...(fs && { fs }),
					realpath: false,
					lockfilePath: `${directory}.guard`,
					stale: 5000,
					onCompromised: () => {
						guardCompromised = true;
					},
				}),
			(error) => (error as NodeJS.ErrnoException).code === "ELOCKED",
			() => new Error(`Could not coordinate session lease: ${directory}`),
		);
	} catch (error) {
		if (onUnwritable && initialMkdirDenied === error) return onUnwritable();
		throw error;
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
