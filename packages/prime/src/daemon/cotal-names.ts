import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { mkSecretDir } from "@cotal-ai/core/secret-fs";
import { canonicalSessionPath, waitForSessionLease } from "./lease.ts";
import { DaemonError } from "./protocol.ts";
import { writeAtomic } from "./storage.ts";

interface HostedName {
	readonly sessionId: string;
	readonly depth: number;
	readonly parent?: string;
}

export interface Enrollment {
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly identity: { id: string; seed: string };
	readonly lifecycleUid: string;
	readonly allowSubscribe: string[];
}

export interface DirectoryEntry {
	readonly sessionId: string;
	readonly name: string;
	readonly principal: string;
	readonly homeSocket: string;
	readonly idOnly?: boolean;
}

export function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function json(path: string, secret = false): Record<string, unknown> | undefined {
	try {
		if (secret) {
			const stat = lstatSync(path);
			if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.())
				throw new Error("not a private file");
		}
		return object(JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${secret ? "private " : ""}mesh file ${path}`);
	}
}

function sessionKey(sessionId: string) {
	if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("Invalid mesh session ID");
	return `${sessionId}.json`;
}

export function recordPath(root: string, id: string) {
	return join(root, "enrollments", sessionKey(id));
}

export function directoryPath(root: string, id: string) {
	return join(root, "directory", sessionKey(id));
}

export function readEnrollment(root: string, id: string): Enrollment | undefined {
	const path = recordPath(root, id);
	const value = json(path, true);
	if (!value) return undefined;
	const identity = object(value.identity);
	if (
		value.sessionId !== id ||
		typeof value.sessionFile !== "string" ||
		typeof identity?.id !== "string" ||
		// Copy isUserNkey to avoid loading the @cotal-ai/core root.
		!/^U[A-Z2-7]{55}$/.test(identity.id) ||
		typeof identity?.seed !== "string" ||
		typeof value.lifecycleUid !== "string" ||
		!Array.isArray(value.allowSubscribe) ||
		!value.allowSubscribe.every((channel) => typeof channel === "string")
	)
		throw new Error(`Invalid mesh enrollment ${path}`);
	return {
		sessionId: id,
		sessionFile: value.sessionFile,
		identity: { id: identity.id, seed: identity.seed },
		lifecycleUid: value.lifecycleUid,
		allowSubscribe: value.allowSubscribe,
	};
}

export function directoryEntries(root: string): DirectoryEntry[] {
	const dir = join(root, "directory");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.sort()
		.flatMap((file) => {
			const id = file.slice(0, -5);
			if (!file.endsWith(".json") || !/^[A-Za-z0-9_-]+$/.test(id)) return [];
			try {
				const value = json(join(dir, file));
				if (
					value?.sessionId !== id ||
					typeof value.name !== "string" ||
					typeof value.principal !== "string" ||
					!/^local\.[A-Za-z0-9_]+$/.test(value.principal) ||
					typeof value.homeSocket !== "string"
				)
					return [];
				return [
					{
						sessionId: id,
						name: value.name,
						principal: value.principal,
						homeSocket: value.homeSocket,
						idOnly: value.idOnly === true,
					},
				];
			} catch (error) {
				console.error(meshError(error));
				return [];
			}
		});
}

/** Directory addresses are discoverable only while their private enrollment agrees. */
export function enrolledPeer(root: string, entry: DirectoryEntry): Enrollment {
	const record = readEnrollment(root, entry.sessionId);
	if (!record || entry.principal !== `local.${record.identity.id}` || !existsSync(record.sessionFile)) {
		throw new Error("Mesh peer does not match its enrollment");
	}
	return record;
}

export function listMeshPeers(root: string, self: string) {
	return directoryEntries(root).flatMap((entry) => {
		if (entry.sessionId === self) return [];
		try {
			if (entry.homeSocket === "external:agy") assertExternalAgyPeer(root, entry);
			else enrolledPeer(root, entry);
			return [
				{
					sessionId: entry.sessionId,
					sessionName: entry.idOnly ? entry.sessionId : entry.name,
					homeSocket: entry.homeSocket,
				},
			];
		} catch {
			return [];
		}
	});
}

/** Only an explicitly external recipient may prove its address with a bridge marker instead of a Pi header. */
export function assertExternalAgyPeer(root: string, entry: DirectoryEntry): void {
	const record = enrolledPeer(root, entry);
	const marker = json(record.sessionFile, true);
	if (entry.sessionId !== entry.name || marker?.kind !== "external-agy" || marker.peer !== entry.name) {
		throw new Error("External agy marker does not match its directory entry");
	}
}

/** A depth-zero fork keeps its source as provenance, not as a family link. */
export function sessionFamilyLink(rlmDepth: unknown, parentSession: unknown) {
	const parent = rlmDepth !== 0 && typeof parentSession === "string" ? canonicalSessionPath(parentSession) : undefined;
	return { depth: typeof rlmDepth === "number" ? rlmDepth : parent ? 1 : 0, parent };
}

export function readSessionHeader(
	file: string,
	sessionId?: string,
): HostedName & { readonly cwd?: string; readonly unparentedRoot: boolean } {
	const fd = openSync(file, "r");
	const byte = Buffer.allocUnsafe(1);
	const line: number[] = [];
	try {
		// A buffered line reader can read into the transcript body before returning its first line.
		while (readSync(fd, byte, 0, 1, null) && byte[0] !== 10) {
			line.push(byte[0]!);
			if (line.length === 64 * 1024) throw new Error("Enrollment transcript identity mismatch");
		}
	} finally {
		closeSync(fd);
	}
	const header = object(JSON.parse(Buffer.from(line).toString("utf8")));
	if (
		header?.type !== "session" ||
		typeof header.id !== "string" ||
		(sessionId !== undefined && header.id !== sessionId)
	)
		throw new Error("Enrollment transcript identity mismatch");
	return {
		sessionId: header.id,
		...sessionFamilyLink(header.rlmDepth, header.parentSession),
		cwd: typeof header.cwd === "string" ? header.cwd : undefined,
		unparentedRoot: header.rlmDepth === 0 && header.parentSession === undefined,
	};
}

/** Check current published name claims without changing the directory. */
export function assertMeshNameAvailable(root: string, claimant: HostedName, name: string) {
	for (const entry of name ? directoryEntries(root) : []) {
		if (entry.sessionId === claimant.sessionId || entry.idOnly || entry.name.toLowerCase() !== name.toLowerCase())
			continue;
		let holder: HostedName;
		try {
			const record = readEnrollment(root, entry.sessionId);
			if (!record || !existsSync(record.sessionFile)) continue;
			holder = readSessionHeader(record.sessionFile, entry.sessionId);
		} catch {
			holder = { sessionId: entry.sessionId, depth: 0 };
		}
		if (holder.depth === 0 || claimant.depth === 0 || holder.parent === claimant.parent)
			throw new DaemonError(
				"session_name_in_use",
				`Session name ${JSON.stringify(name)} is already used by ${holder.sessionId}`,
			);
	}
}

/** Serialize checking and publishing a name across daemons, including hosted storage writes. */
export function withMeshName<T>(
	root: string,
	claimant: HostedName,
	name: string,
	write: () => T,
	acquire = waitForSessionLease,
): T {
	mkSecretDir(root);
	const lock = acquire(join(root, "names"));
	try {
		assertMeshNameAvailable(root, claimant, name);
		const result = write();
		const ownPath = directoryPath(root, claimant.sessionId);
		const existing = json(ownPath);
		if (existing && (existing.name !== (name || claimant.sessionId) || existing.idOnly === true))
			writeAtomic(ownPath, JSON.stringify({ ...existing, name: name || claimant.sessionId, idOnly: false }));
		return result;
	} finally {
		lock.release();
	}
}

export function meshError(error: unknown) {
	const fields = object(error);
	return `${typeof fields?.code === "string" ? `${fields.code}: ` : ""}${typeof fields?.message === "string" ? fields.message : "Mesh operation failed"}`
		.replace(/-----BEGIN NATS USER JWT-----[\s\S]*?-----END USER NKEY SEED-----/g, "[redacted credentials]")
		.replace(/S[A-Z2-7]{57}/g, "[redacted seed]")
		.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted JWT]")
		.replace(/[\r\n]+/g, " ")
		.slice(0, 512);
}
