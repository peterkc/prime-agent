import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	AGENT_MESSAGE_CAN_WAIT_HEADER,
	DEFAULT_AGENT_MESSAGE_MAX_CHARS,
	parseAgentMessageScheduling,
} from "../../../core/agent-messages.js";
import { findLiveSessionCopy, isSameSessionFile, readPersistedSessionId } from "../../../core/session-lease.js";

/** The refusal text when another process holds a session's mesh claim. `prime-agent move` matches it. */
export const CLAIMED_BY_ANOTHER_DAEMON = "claimed by another daemon";

function sessionKey(sessionId: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("Invalid mesh session ID");
	return sessionId;
}

export function enrollmentPath(meshRoot: string, sessionId: string): string {
	return join(meshRoot, "enrollments", `${sessionKey(sessionId)}.json`);
}

export function directoryPath(meshRoot: string, sessionId: string): string {
	return join(meshRoot, "directory", `${sessionKey(sessionId)}.json`);
}

/** "unverified" means that the file is there, but its header does not show which session it holds. */
function sessionFileState(sessionFile: string, sessionId: string): "holds" | "unverified" | "gone" {
	try {
		return readPersistedSessionId(sessionFile) === sessionId ? "holds" : "gone";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR" ? "gone" : "unverified";
	}
}

/** Whether a file still holds this session. An unreadable or unreachable file counts, because nothing shows that it was replaced. */
export function holdsSession(sessionFile: string, sessionId: string): boolean {
	return sessionFileState(sessionFile, sessionId) !== "gone";
}

/** Why the transcript that is enrolled for this session rules out opening another file, if it does. */
function enrolledFileRefusal(meshRoot: string, sessionPath: string): string | undefined {
	const sessionId = readPersistedSessionId(sessionPath);
	const path = enrollmentPath(meshRoot, sessionId);
	if (!existsSync(path)) return undefined;
	const { sessionFile } = JSON.parse(readFileSync(path, "utf8")) as { sessionFile?: unknown };
	if (typeof sessionFile !== "string" || isSameSessionFile(sessionFile, sessionPath)) return undefined;
	const state = sessionFileState(sessionFile, sessionId);
	if (state === "gone") return undefined;
	// Opening a file with a damaged header can replace its contents.
	return state === "holds"
		? openHolderText(sessionFile)
		: `Another file is enrolled for this session, but its header cannot be verified: ${sessionFile}. Back up that file before you open it`;
}

function openHolderText(holder: string): string {
	return `Another file already holds this session: ${holder}. Open that file`;
}

/** Another file holds the same saved session. The message names that file. */
export class SessionCopyError extends Error {}

/**
 * Refuses a second file with a saved session's ID. A caller that holds the lease of its own file first also
 * sees another open that started at the same time. `meshRoot` is set only with mesh messaging.
 */
export function assertOnlySessionFile(
	sessionPath: string,
	agentDir: string,
	meshRoot: string | undefined,
	log: (message: string) => void,
): void {
	const liveCopy = findLiveSessionCopy(sessionPath, agentDir, (path) =>
		log(`Session copy check skipped unreadable file: ${path}`),
	);
	let refusal = liveCopy && openHolderText(liveCopy);
	if (!refusal && meshRoot) {
		try {
			refusal = enrolledFileRefusal(meshRoot, sessionPath);
		} catch {
			// Parser errors can quote the transcript or the enrollment's identity seed.
			log(`Session copy check skipped the mesh enrollment: cannot read it or the header of ${sessionPath}`);
		}
	}
	if (refusal) {
		throw new SessionCopyError(`${refusal}, or use --fork "${sessionPath}" to start a new session from this one.`);
	}
}

export interface MeshDirectoryEntry {
	readonly sessionId: string;
	readonly name: string;
	readonly principal: string;
	readonly homeSocket: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export async function readDirectoryAsync(meshRoot: string, sessionId: string): Promise<MeshDirectoryEntry | undefined> {
	const path = directoryPath(meshRoot, sessionId);
	let value: unknown;
	try {
		value = JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Mesh directory ${path}: cannot read valid JSON`);
	}
	return parseDirectoryEntry(path, sessionId, value);
}

export async function scanMeshDirectory(
	meshRoot: string,
	onInvalidEntry?: (file: string) => void,
): Promise<MeshDirectoryEntry[]> {
	const directory = join(meshRoot, "directory");
	const entries: MeshDirectoryEntry[] = [];
	let files: string[];
	try {
		files = await readdir(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return [];
	}
	for (const file of files.sort()) {
		if (!file.endsWith(".json")) continue;
		try {
			const entry = await readDirectoryAsync(meshRoot, file.slice(0, -5));
			if (entry) entries.push(entry);
		} catch {
			onInvalidEntry?.(file);
		}
	}
	return entries;
}

export function parseMeshPrincipalKey(key: string): { owner: string; actor: string } | null {
	const dot = key.indexOf(".");
	if (dot <= 0 || dot >= key.length - 1) return null;
	const owner = key.slice(0, dot);
	const actor = key.slice(dot + 1);
	if (!/^[A-Za-z0-9_]+$/.test(owner) || !/^[A-Za-z0-9_]+$/.test(actor)) return null;
	return { owner, actor };
}

export function parseDirectoryEntry(path: string, sessionId: string, input: unknown): MeshDirectoryEntry {
	const value = object(input);
	if (
		value?.sessionId !== sessionId ||
		typeof value.name !== "string" ||
		typeof value.principal !== "string" ||
		!parseMeshPrincipalKey(value.principal) ||
		typeof value.homeSocket !== "string"
	)
		throw new Error(`Mesh directory ${path}: invalid entry`);
	return { sessionId, name: value.name, principal: value.principal, homeSocket: value.homeSocket };
}

export interface MeshIdentityRecord {
	readonly identity: { readonly id: string; readonly seed: string };
	readonly lifecycleUid: string;
	readonly allowSubscribe: string[];
}

export interface EnrollmentRecord extends MeshIdentityRecord {
	readonly sessionId: string;
	readonly sessionFile: string;
}

export interface GateWatcherRecord extends MeshIdentityRecord {
	readonly name: "gate-watcher";
}

export class MeshNotStoredError extends Error {}
export class MeshStorageUnknownError extends Error {}

/** Preserve diagnostic fields, never a request-bearing cause or credential material. */
export function redactMeshError(error: unknown, includeMessage = true): string {
	const fields =
		error !== null && typeof error === "object" && !Array.isArray(error)
			? (error as Record<string, unknown>)
			: undefined;
	const redact = (value: string) =>
		value
			.replace(/-----BEGIN NATS USER JWT-----[\s\S]*?-----END USER NKEY SEED-----/g, "[redacted credentials]")
			.replace(/S[A-Z2-7]{57}/g, "[redacted seed]")
			.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted JWT]")
			.replace(/[\r\n]+/g, " ")
			.slice(0, 512);
	const name = redact(typeof fields?.name === "string" ? fields.name : "Error");
	const code = typeof fields?.code === "string" ? ` (${redact(fields.code)})` : "";
	const message = typeof error === "string" ? error : fields?.message;
	return `${name}${code}${includeMessage && typeof message === "string" ? `: ${redact(message)}` : ""}`;
}

export class MeshTransferRecordError extends Error {
	constructor(
		readonly step: "enrollment" | "directory",
		cause: unknown,
	) {
		super(`Mesh ${step} transfer failed: ${redactMeshError(cause)}`, { cause });
	}
}

/** Only payload-validation failures are permanent; residency and I/O failures may recover. */
export class InvalidMeshPayloadError extends Error {}

/** Oversized text is cut, not refused: an acknowledged message is never redelivered, so a refusal would lose it. */
function inboundMeshText(parts: readonly { readonly text: string }[]): string {
	const text = parts
		.map((part) => part.text)
		.join("\n")
		.trim();
	if (!text) throw new InvalidMeshPayloadError("Mesh text is empty");
	if (text.length <= DEFAULT_AGENT_MESSAGE_MAX_CHARS) return text;
	const notice = `[This message was cut: it was ${text.length} characters and the limit is ${DEFAULT_AGENT_MESSAGE_MAX_CHARS}. Ask the sender to resend it in smaller messages before you act on it.]\n\n`;
	let end = DEFAULT_AGENT_MESSAGE_MAX_CHARS - notice.length;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--;
	return notice + text.slice(0, end);
}

export function meshMessagePayload(message: unknown): { text: string; canWait: boolean; replyTo?: string } {
	if (!message || typeof message !== "object") throw new InvalidMeshPayloadError("Malformed mesh payload");
	const value = message as Record<string, unknown>;
	const from = value.from as Record<string, unknown> | undefined;
	if (
		typeof value.id !== "string" ||
		!value.id ||
		!from ||
		typeof from !== "object" ||
		typeof from.id !== "string" ||
		typeof from.name !== "string" ||
		!Array.isArray(value.parts) ||
		value.parts.some(
			(part: unknown) =>
				!part ||
				typeof part !== "object" ||
				!("kind" in part) ||
				part.kind !== "text" ||
				!("text" in part) ||
				typeof part.text !== "string",
		)
	)
		throw new InvalidMeshPayloadError("Unsupported mesh payload shape");
	const parts = value.parts as { kind: "text"; text: string }[];
	const text = inboundMeshText(parts);
	let replyTo: string | undefined;
	try {
		replyTo = parseAgentMessageScheduling({ replyTo: value.replyTo }).replyTo;
	} catch {
		return { text, canWait: false };
	}
	const marked = parts.length >= 2 && parts[0]?.text === AGENT_MESSAGE_CAN_WAIT_HEADER;
	const body = marked ? inboundMeshText(parts.slice(1)) : text;
	return {
		text: body,
		canWait: marked,
		...(replyTo !== undefined ? { replyTo } : {}),
	};
}

export function meshMessageText(message: unknown): string {
	return meshMessagePayload(message).text;
}
