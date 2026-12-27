import { randomUUID } from "node:crypto";
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { rename, rm, unlink } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { spawnSyncHidden } from "../utils/child-process.js";
import {
	acquireSessionLease,
	hasSessionLease,
	isSessionLeaseDirectoryName,
	leaseSessionPath,
	SESSION_LEASES_ENABLED_ENV,
	type SessionLease,
} from "./session-lease.js";
import { getSessionArtifactPathForFile, type SessionHeader } from "./session-manager.js";
import { readSessionHeaderLineSync as readFirstLineSync } from "./session-rotation-state.js";
import {
	assertSessionArchiveOwnerAvailable,
	canonicalStoragePath,
	DELETED_ARTIFACTS_PREFIX,
	IPYTHON_OUTPUT_DIRECTORY,
	isDisposableSessionArchiveFile,
	isSessionArchivePath,
	sessionArchiveOwnerId,
	sessionArchivePath,
} from "./session-storage-paths.js";

function hasSessionArtifactHeader(line: string | undefined): boolean {
	const header = JSON.parse(line ?? "null") as { type?: unknown } | null;
	return header?.type === "session";
}

/**
 * Session headers in artifact files, plus already-leased files when deleting.
 * Strict callers also inspect unreadable .jsonl candidates and receive I/O failures.
 */
export function* sessionArtifactFiles(
	artifactDirectory: string,
	agentDir?: string,
	options: { readonly strict?: boolean } = {},
): Generator<string> {
	const directories = [artifactDirectory];
	while (directories.length > 0) {
		const directory = directories.pop()!;
		let entries: Dirent[];
		try {
			// rm removes directory symlinks themselves, not the trees they point at.
			if (!lstatSync(directory).isDirectory()) continue;
			if (isSessionArchivePath(directory)) continue;
			entries = readdirSync(directory, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && (!options.strict || directory === artifactDirectory))
				continue;
			throw error;
		}
		for (const entry of entries) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== IPYTHON_OUTPUT_DIRECTORY && !isSessionLeaseDirectoryName(entry.name))
					directories.push(path);
				continue;
			}
			if (!agentDir || !hasSessionLease(path, agentDir)) {
				if (!entry.isFile() && !entry.isSymbolicLink()) continue;
				try {
					if (isSessionArchivePath(path)) continue;
					if (entry.isSymbolicLink() && !statSync(path).isFile()) continue;
					const line = readFirstLineSync(path);
					if (!hasSessionArtifactHeader(line) && !(options.strict && path.endsWith(".jsonl") && !line)) continue;
				} catch (error) {
					if (options.strict) {
						if (!(error instanceof SyntaxError))
							throw new Error(`Cannot read session artifact ${path}: ${String(error)}`, { cause: error });
						if (path.endsWith(".jsonl")) yield path;
					}
					// No existing lease: a failed probe identifies no owner to protect.
					continue;
				}
			}
			yield path;
		}
	}
}

/** Reserve the target and artifact files before a recursive saved-session delete. */
export function acquireSessionDeleteLeases(sessionPath: string, agentDir: string): { release(): void } {
	const leases: SessionLease[] = [];
	const paths = new Set<string>();
	const release = () => {
		for (const lease of leases.reverse()) lease.release();
	};
	const acquire = (path: string, transcript: boolean) => {
		if (paths.has(leaseSessionPath(path))) return;
		const lease = acquireSessionLease(
			path,
			agentDir,
			{ [SESSION_LEASES_ENABLED_ENV]: "1" },
			transcript ? "existing-folder" : undefined,
		);
		if (lease) {
			leases.push(lease);
			paths.add(lease.sessionPath);
		}
	};
	try {
		acquire(sessionPath, true);
		if (basename(sessionPath).replace(/\.jsonl$/, "")) {
			for (const path of sessionArtifactFiles(getSessionArtifactPathForFile(sessionPath), agentDir))
				acquire(path, leaseSessionPath(path).endsWith(".jsonl"));
		}
		return { release };
	} catch (error) {
		release();
		throw error;
	}
}

export type DeleteSessionFileResult = { ok: true; method: "trash" | "unlink" } | { ok: false; error: string };

export interface DeleteSessionFileOptions {
	afterFileRemoved?: () => void | Promise<void>;
}

/**
 * Permanently remove a session's artifact directory (durable schedule state,
 * kernel snapshot, RLM scratch files, …), which lives at
 * `<dirname(sessionDir)>/session-artifacts/<id>`.
 * Only invoked on delete, never on deactivation.
 */
export async function deleteSessionArtifacts(sessionPath: string): Promise<void> {
	// A degenerate name (".jsonl") would resolve to the artifacts root itself.
	if (!basename(sessionPath).replace(/\.jsonl$/, "")) return;
	const artifacts = getSessionArtifactPathForFile(sessionPath);
	// Move the folder away first: a scheduled-jobs lock taken in it during a recursive remove makes the remove fail.
	// The new name is short, because a longer one than the folder's own can exceed the file system's limit.
	const removed = join(dirname(artifacts), `${DELETED_ARTIFACTS_PREFIX}${randomUUID()}`);
	try {
		await rename(artifacts, removed);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	await rm(removed, { recursive: true, force: true });
}

/** Remove the session `.jsonl`, trying the `trash` CLI first, then falling back to unlink. */
async function removeSessionFile(sessionPath: string): Promise<DeleteSessionFileResult> {
	const trashArgs = sessionPath.startsWith("-") ? ["--", sessionPath] : [sessionPath];
	const trashResult = spawnSyncHidden("trash", trashArgs, { encoding: "utf-8" });

	const getTrashErrorHint = (): string | null => {
		const parts: string[] = [];
		if (trashResult.error) {
			parts.push(trashResult.error.message);
		}
		const stderr = trashResult.stderr?.trim();
		if (stderr) {
			parts.push(stderr.split("\n")[0] ?? stderr);
		}
		if (parts.length === 0) return null;
		return `trash: ${parts.join(" - ").slice(0, 200)}`;
	};

	if (trashResult.status === 0 || !existsSync(sessionPath)) {
		return { ok: true, method: "trash" };
	}

	try {
		await unlink(sessionPath);
		return { ok: true, method: "unlink" };
	} catch (err) {
		const unlinkError = err instanceof Error ? err.message : String(err);
		const trashErrorHint = getTrashErrorHint();
		const error = trashErrorHint ? `${unlinkError} (${trashErrorHint})` : unlinkError;
		return { ok: false, error };
	}
}

/** Unlike ordinary delete, a move backup is kept when an installed trash command fails. */
export async function removeMovedSessionFile(sessionPath: string): Promise<DeleteSessionFileResult> {
	const args = sessionPath.startsWith("-") ? ["--", sessionPath] : [sessionPath];
	const result = spawnSyncHidden("trash", args, { encoding: "utf-8" });
	if (!existsSync(sessionPath)) return { ok: true, method: "trash" };
	const extensions = process.platform === "win32" ? ["", ".exe", ".com", ".cmd", ".bat"] : [""];
	const installed = (process.env.PATH ?? "")
		.split(delimiter)
		.some((directory) => extensions.some((extension) => existsSync(join(directory, `trash${extension}`))));
	if ((result.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT" || installed) {
		return { ok: false, error: `trash failed: ${result.error?.message ?? (result.stderr?.trim() || result.status)}` };
	}
	try {
		await unlink(sessionPath);
		return { ok: true, method: "unlink" };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function sessionEvidencePaths(sessionPath: string, header: SessionHeader | undefined): string[] {
	if (!header) return [];
	const path = canonicalStoragePath(sessionPath);
	if (sessionArchiveOwnerId(path) !== header.id) return [];
	const archive = dirname(sessionArchivePath(path, header.id, 0));
	const previous = header.previousSessionPaths ?? [];
	if (!Array.isArray(previous) || new Set(previous).size !== previous.length)
		throw new Error(`Invalid previous paths; archive orphan: ${archive}`);
	const redirects = new Map<string, string>();
	for (const old of previous) {
		if (
			typeof old !== "string" ||
			resolve(old) !== old ||
			canonicalStoragePath(old) !== old ||
			old === path ||
			isSessionArchivePath(old)
		)
			throw new Error(`Unsafe previous path; archive orphan: ${archive}`);
		const redirect = `${old}.relocated`;
		let value: unknown;
		try {
			if (!lstatSync(redirect).isFile() || canonicalStoragePath(redirect) !== redirect)
				throw new Error(`Unsafe relocation orphan: ${redirect}`);
			value = JSON.parse(readFileSync(redirect, "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw new Error(`Invalid relocation orphan: ${redirect}; archive orphan: ${archive}`, { cause: error });
		}
		if (
			!value ||
			typeof value !== "object" ||
			!("version" in value) ||
			value.version !== 1 ||
			!("sessionId" in value) ||
			value.sessionId !== header.id ||
			!("target" in value) ||
			typeof value.target !== "string" ||
			(value.target !== path && !previous.includes(value.target))
		)
			throw new Error(`Foreign relocation orphan: ${redirect}`);
		redirects.set(old, value.target);
	}
	for (const old of redirects.keys()) {
		const visited = new Set<string>();
		let current = old;
		while (current !== path && redirects.has(current)) {
			if (visited.has(current)) throw new Error(`Cyclic relocation orphan: ${old}.relocated`);
			visited.add(current);
			current = redirects.get(current)!;
		}
	}
	if (existsSync(archive)) {
		if (!lstatSync(archive).isDirectory()) throw new Error(`Unsafe archive orphan: ${archive}`);
		for (const name of readdirSync(archive)) {
			const file = join(archive, name);
			const disposable = isDisposableSessionArchiveFile(name);
			if ((!/^(0|[1-9][0-9]*)\.jsonl$/.test(name) && !disposable) || !lstatSync(file).isFile())
				throw new Error(`Unrecognized archive orphan: ${file}`);
			if (disposable) continue;
			let value: SessionHeader | null;
			try {
				value = JSON.parse(readFirstLineSync(file) ?? "null") as SessionHeader | null;
			} catch (error) {
				throw new Error(`Invalid archive orphan: ${file}`, { cause: error });
			}
			if (
				value?.type !== "session" ||
				value.id !== header.id ||
				(value.rotation?.segment ?? 0) !== Number(name.slice(0, -6))
			)
				throw new Error(`Foreign archive orphan: ${file}`);
		}
	}
	return [...(existsSync(archive) ? [archive] : []), ...[...redirects.keys()].map((old) => `${old}.relocated`)];
}

async function deleteSessionEvidence(sessionPath: string, header: SessionHeader | undefined): Promise<void> {
	for (const path of sessionEvidencePaths(sessionPath, header)) {
		if (path.endsWith(".relocated")) await unlink(path);
		else {
			assertSessionArchiveOwnerAvailable(sessionPath, header!.id);
			await rm(path, { recursive: true });
		}
	}
}

/**
 * Delete a session file, trying the `trash` CLI first, then falling back to unlink.
 * Also permanently removes the session's artifact directory, but only
 * once the session file itself is gone — otherwise a failed delete would orphan a
 * session whose kernel snapshot has already been destroyed.
 * The caller must hold the canonical transcript reservation through this operation.
 */
export async function deleteSessionFile(
	sessionPath: string,
	options: DeleteSessionFileOptions = {},
): Promise<DeleteSessionFileResult> {
	if (isSessionArchivePath(sessionPath))
		return { ok: false, error: `Cannot delete a session archive: ${sessionPath}` };
	let header: SessionHeader | undefined;
	try {
		const value = JSON.parse(readFirstLineSync(sessionPath) ?? "null") as SessionHeader | null;
		if (value?.type === "session") header = value;
	} catch (error) {
		if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (!header && !existsSync(sessionPath)) {
		const id = sessionArchiveOwnerId(canonicalStoragePath(sessionPath));
		if (id) {
			try {
				const archive = dirname(sessionArchivePath(sessionPath, id, 0));
				if (existsSync(archive))
					return { ok: false, error: `Session transcript missing; inspect archive orphan: ${archive}` };
			} catch (error) {
				return {
					ok: false,
					error: `Cannot inspect archive orphan: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		}
	}
	const evidenceBacked = !!header?.rotation?.archives.length || !!header?.rotation?.parent;
	const transcript = evidenceBacked ? canonicalStoragePath(sessionPath) : sessionPath;
	if (evidenceBacked) {
		try {
			sessionEvidencePaths(transcript, header);
		} catch (error) {
			return {
				ok: false,
				error: `Cannot delete session: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	const result = await removeSessionFile(transcript);
	if (result.ok) {
		if (!evidenceBacked) {
			try {
				await deleteSessionEvidence(transcript, header);
			} catch (error) {
				console.error(
					`Session archive cleanup incomplete: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			await options.afterFileRemoved?.();
			await deleteSessionArtifacts(sessionPath);
			return result;
		}
		const failures: string[] = [];
		for (const cleanup of [
			() => options.afterFileRemoved?.(),
			() => deleteSessionEvidence(transcript, header),
			() => deleteSessionArtifacts(sessionPath),
		]) {
			try {
				await cleanup();
			} catch (error) {
				failures.push(error instanceof Error ? error.message : String(error));
			}
		}
		if (failures.length)
			return {
				ok: false,
				error: `Session transcript removed; cleanup incomplete; inspect ${join(dirname(transcript), "archive", header!.id)}: ${failures.join("; ")}`,
			};
	}
	return result;
}
