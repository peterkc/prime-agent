import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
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

export type SessionInfo = HostedName & { name?: string };
const transcriptInfo = new Map<
	string,
	{ size: number; modified: number; changed: number; inode: number; data: SessionInfo }
>();

export function sessionInfo(file: string, sessionId?: string): SessionInfo {
	const stat = statSync(file);
	const cached = transcriptInfo.get(file);
	if (
		cached &&
		(sessionId === undefined || cached.data.sessionId === sessionId) &&
		cached.size === stat.size &&
		cached.modified === stat.mtimeMs &&
		cached.changed === stat.ctimeMs &&
		cached.inode === stat.ino
	)
		return cached.data;
	const lines = readFileSync(file, "utf8").trimEnd().split("\n");
	const header = object(JSON.parse(lines[0]!));
	if (
		header?.type !== "session" ||
		typeof header.id !== "string" ||
		(sessionId !== undefined && header.id !== sessionId)
	)
		throw new Error("Enrollment transcript identity mismatch");
	const parent = typeof header.parentSession === "string" ? canonicalSessionPath(header.parentSession) : undefined;
	const depth = typeof header.rlmDepth === "number" ? header.rlmDepth : parent ? 1 : 0;
	let name: string | undefined;
	for (const [index, line] of lines.slice(1).entries()) {
		if (!/"type"\s*:\s*"session_info"/.test(line)) continue;
		try {
			const entry = object(JSON.parse(line));
			if (entry?.type === "session_info" && typeof entry.name === "string") name = entry.name.trim() || undefined;
		} catch (error) {
			if (index !== lines.length - 2) throw error;
		}
	}
	const data = { sessionId: header.id, depth, parent, name };
	// A supervisor can visit a shared directory over its lifetime; bound retained metadata.
	if (!cached && transcriptInfo.size >= 512) transcriptInfo.delete(transcriptInfo.keys().next().value!);
	transcriptInfo.set(file, { size: stat.size, modified: stat.mtimeMs, changed: stat.ctimeMs, inode: stat.ino, data });
	return data;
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
		for (const entry of directoryEntries(root)) {
			if (entry.sessionId === claimant.sessionId || entry.idOnly) continue;
			let holder: HostedName & { name?: string };
			try {
				const record = readEnrollment(root, entry.sessionId);
				if (!record || !existsSync(record.sessionFile)) continue;
				holder = sessionInfo(record.sessionFile, entry.sessionId);
			} catch {
				holder = { sessionId: entry.sessionId, name: entry.name, depth: 0 };
			}
			if ((holder.name ?? holder.sessionId).toLowerCase() !== name.toLowerCase()) continue;
			if (holder.depth === 0 || claimant.depth === 0 || holder.parent === claimant.parent)
				throw new DaemonError(
					"session_name_in_use",
					`Session name ${JSON.stringify(name)} is already used by ${holder.sessionId}`,
				);
		}
		const result = write();
		const ownPath = directoryPath(root, claimant.sessionId);
		const existing = json(ownPath);
		if (existing?.idOnly === true) writeAtomic(ownPath, JSON.stringify({ ...existing, name, idOnly: false }));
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
