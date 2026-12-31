import { isUtf8 } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, Message, ServiceTier, TextContent, Usage } from "@earendil-works/pi-ai";
import { createHash, randomUUID } from "crypto";
import {
	chownSync,
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	type Stats,
	statSync,
	writeSync,
} from "fs";
import { readdir, readFile, stat } from "fs/promises";
import { basename, dirname, join, resolve } from "path";
import { v7 as uuidv7 } from "uuid";
import { getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.js";
import { realpathIfPresentSync, writeFileAtomicSync } from "../utils/atomic-file.js";
import { isProcessAlive } from "../utils/child-process.js";
import { readBytesSync, readFileChunksSync, readLinesAsBuffers, splitBufferLines } from "../utils/file-lines.js";
import { captureGitContext, type GitContext, gitContextsEqual } from "../utils/git.js";
import { GOAL_CONTEXT_CUSTOM_TYPE, GOAL_HISTORY_PLACEHOLDER } from "./goals.js";
import {
	type BashExecutionMessage,
	BEADS_CONTEXT_CUSTOM_TYPE,
	type CustomMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
	HARNESS_DIGEST_CUSTOM_TYPE,
	IPYTHON_STATE_CUSTOM_TYPE,
	IPYTHON_STATE_RESTORED_CUSTOM_TYPE,
	STATE_PLACEHOLDER_CUSTOM_TYPE,
} from "./messages.js";
import {
	acquireSessionLease,
	ownsSessionLease,
	SESSION_LEASES_ENABLED_ENV,
	SessionAlreadyActiveError,
} from "./session-lease.js";
import { assertSessionNameAvailable } from "./session-name-holder.js";
import {
	assertSessionHeaderBound,
	isDroppedOnMove,
	originalParent,
	parentWithoutDroppedGit,
	projectAccounting,
	type RotationRestart,
	RotationRestartReader,
	readSessionHeaderLineSync as readFirstLineSync,
	restartOf,
	rotationAssistants,
	rotationOf,
	rotationUsageEntries,
	SESSION_ROTATION_MIN_REMOVABLE_FRACTION,
	SESSION_ROTATION_THRESHOLD_BYTES,
	SESSION_STREAMING_LOAD_THRESHOLD_BYTES,
	type SessionArchiveRef,
	type SessionRotation,
	serializeSessionEntries,
	serializeSessionLines,
	validateRotationEntries,
	withRotationRestart,
} from "./session-rotation-state.js";
import {
	assertSessionArchiveOwnerAvailable,
	canonicalStoragePath,
	isRotatableSessionId,
	isSessionArchivePath,
	requireActiveSessionPath,
	sessionArchiveOwnerId,
	sessionArchivePath,
} from "./session-storage-paths.js";
import {
	addAssistantUsage,
	cloneUsage,
	emptyUsage,
	type SessionUsageSummary,
	sessionUsageSummaryFrom,
	subtractAssistantUsage,
} from "./usage.js";

export type { SessionArchiveRef, SessionRotation } from "./session-rotation-state.js";
export { rotationUsageEntries, SESSION_ROTATION_THRESHOLD_BYTES } from "./session-rotation-state.js";

export const CURRENT_SESSION_VERSION = 3;
const SESSION_LIST_SEARCH_TEXT_MAX_CHARS = 64 * 1024;
const ROTATION_PREVIEW_MAX_BYTES = 64 * 1024;

function rotationPreview(message: Message): string {
	const text = extractTextContent(message);
	let preview = "";
	let bytes = 0;
	for (const point of text) {
		const size = Buffer.byteLength(JSON.stringify(point)) - 2;
		if (bytes + size > ROTATION_PREVIEW_MAX_BYTES) break;
		preview += point;
		bytes += size;
	}
	return preview;
}
const SESSION_LIST_PARSE_MAX_LINE_CHARS = 1024 * 1024;
const SESSION_LIST_LARGE_MESSAGE_PREVIEW_MAX_CHARS = 256;
const SESSION_ASYNC_PARSE_YIELD_BYTES = 4 * 1024 * 1024;

// Entry types that can represent user intent (vs. daemon bookkeeping like
// session_state/agent_status/git_state/child_usage_attributed). Used by
// hasUserContent to decide whether a message-less draft is safe to discard.
const CONTENT_ENTRY_TYPES = new Set([
	"message",
	"custom_message",
	"custom",
	"model_change",
	"thinking_level_change",
	"service_tier_change",
	"session_info",
	"label",
	"compaction",
	"branch_summary",
]);

function statMetadataIfPresent(path: string): { mode: number; uid: number; gid: number } | undefined {
	try {
		const { mode, uid, gid } = statSync(path);
		return { mode: mode & 0o777, uid, gid };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export interface SessionHeader {
	type: "session";
	version?: number; // v1 sessions don't have this
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
	rlmDepth?: number;
	git?: GitContext;
	rotation?: SessionRotation;
	previousSessionPaths?: readonly string[];
}

export type SessionRotationResult =
	| { readonly status: "skipped"; readonly reason?: string }
	| { readonly status: "rotated"; readonly segment: number }
	| { readonly status: "failed" | "committed-with-warning"; readonly step: string; readonly reason: string };

export interface NewSessionOptions {
	id?: string;
	parentSession?: string;
	rlmDepth?: number;
}

export type SessionPersistListener = (sessionFile: string) => void;

export interface SessionEntryBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
	type: "message";
	message: AgentMessage;
}

type AssistantSessionMessageEntry = SessionMessageEntry & { message: AssistantMessage };

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
	type: "thinking_level_change";
	thinkingLevel: string;
}

export interface ServiceTierChangeEntry extends SessionEntryBase {
	type: "service_tier_change";
	serviceTier: ServiceTier;
}

export interface ModelChangeEntry extends SessionEntryBase {
	type: "model_change";
	provider: string;
	modelId: string;
}

export interface CompactionEntry<T = unknown> extends SessionEntryBase {
	type: "compaction";
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	details?: T;
	fromHook?: boolean;
	customInstructions?: string;
	usage?: Usage;
	/** Harness digest snapshot taken at compaction time; rendered before the summary in LLM context. */
	harnessDigest?: string;
	/** Fingerprint of the harness state behind `harnessDigest` at compaction time; lets cold boundaries skip re-delivery. */
	harnessStateFingerprint?: string;
}

export interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
	details?: T;
	fromHook?: boolean;
	usage?: Usage;
}

export interface CustomEntry<T = unknown> extends SessionEntryBase {
	type: "custom";
	customType: string;
	data?: T;
}

/**
 * Records usage folded into a parent assistant message after an RLM child run.
 * The child usage is kept separately so audit/UI code can explain why the
 * parent turn's aggregate usage exceeds the parent model response itself.
 */
export interface ChildUsageAttributionEntry extends SessionEntryBase {
	type: "child_usage_attributed";
	targetId: string;
	childUsage: Usage;
	aggregateUsage: Usage;
	origin?: "spawn_task" | "agent_message" | "direct_user";
}

export interface LabelEntry extends SessionEntryBase {
	type: "label";
	targetId: string;
	label: string | undefined;
}

export interface SessionInfoEntry extends SessionEntryBase {
	type: "session_info";
	name?: string;
}

export type SessionStateStatus = "active" | "archived" | "crash";

export interface SessionState {
	status: SessionStateStatus;
}

export interface SessionStateEntry extends SessionEntryBase {
	type: "session_state";
	state: SessionState;
}

export type AgentTaskState = "needs_input" | "completed" | "error";

export interface AgentStatus {
	summary: string;
	taskState?: AgentTaskState;
	basedOnMessageCount: number;
}

export interface AgentStatusEntry extends SessionEntryBase {
	type: "agent_status";
	status: AgentStatus;
}

export interface GitStateEntry extends SessionEntryBase {
	type: "git_state";
	git: GitContext;
}

export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	details?: T;
	display: boolean;
}

export type SessionEntry =
	| SessionMessageEntry
	| ThinkingLevelChangeEntry
	| ServiceTierChangeEntry
	| ModelChangeEntry
	| CompactionEntry
	| BranchSummaryEntry
	| CustomEntry
	| ChildUsageAttributionEntry
	| CustomMessageEntry
	| LabelEntry
	| SessionInfoEntry
	| SessionStateEntry
	| AgentStatusEntry
	| GitStateEntry;

export type FileEntry = SessionHeader | SessionEntry;

interface EvidenceOperation {
	readonly archives: Map<SessionManager, Map<string, SessionEntry>>;
	readonly identities: Map<SessionManager, { readonly key: string; readonly paths: readonly string[] }>;
	readonly generations: Map<SessionManager, string>;
	readonly parents: Map<SessionManager, SessionManager>;
}
function evidenceOperation(): EvidenceOperation {
	return { archives: new Map(), identities: new Map(), generations: new Map(), parents: new Map() };
}

export interface SessionTreeFlatNode {
	entry: SessionEntry;
	label?: string;
	labelTimestamp?: string;
}

export interface SessionTreeNode extends SessionTreeFlatNode {
	children: SessionTreeNode[];
}

export interface SessionContext {
	messages: AgentMessage[];
	thinkingLevel: string;
	serviceTier: ServiceTier;
	model: { provider: string; modelId: string } | null;
}

export interface SessionModelRef {
	provider: string;
	modelId: string;
}

export interface SessionInfo {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	state?: SessionState;
	/** Last model the session ran with, from model_change entries and assistant messages. */
	model?: SessionModelRef;
	parentSessionPath?: string;
	rlmDepth: number;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
	agentStatus?: AgentStatus;
	usage?: SessionUsageSummary;
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "isEntryOnBranch"
	| "getLabel"
	| "getBranch"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getSessionName"
>;

function createSessionId(): string {
	return uuidv7();
}

/** Absolute: subagents record this path, and its readers can run in another directory. */
function getSessionFilePath(sessionDir: string, sessionId: string): string {
	return resolve(join(sessionDir, `${sessionId}.jsonl`));
}

function createUniqueSessionFileTarget(sessionDir: string): { sessionId: string; sessionFile: string } {
	for (let i = 0; i < 100; i++) {
		const sessionId = createSessionId();
		const sessionFile = getSessionFilePath(sessionDir, sessionId);
		if (!existsSync(sessionFile)) {
			return { sessionId, sessionFile };
		}
	}
	throw new Error("Unable to create a unique session file");
}

// writeSync may return a short count without throwing; a torn line would
// corrupt the forked JSONL on reopen, so loop until the whole buffer lands.
function writeAllSync(descriptor: number, data: string, path: string): void {
	const bytes = Buffer.from(data, "utf8");
	let offset = 0;
	while (offset < bytes.length) {
		const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
		if (written <= 0) throw new Error(`Short write persisting ${path}`);
		offset += written;
	}
}

/** A failed save left bytes in the file. A caller that needs to know what is on disk must stop. */
export class LeftoverRowError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
	}
}

/** `at` is -1 while the place in the file is unknown. */
interface WrittenPiece {
	at: number;
	readonly bytes: Buffer;
}

/**
 * Appends one row on its own line. Throws if another writer broke that. The file never gets shorter, so rows of others
 * stay. Only a row that no reader can ever read is blanked: a whole one stays even after a failure, because another
 * writer can already have taken it as the parent of its next entry.
 */
function appendRowSync(path: string, entry: SessionEntry): void {
	const bytes = Buffer.from(`\n${JSON.stringify(entry)}\n`, "utf8");
	const descriptor = openSync(path, "a+");
	let file!: Stats;
	const pieces: WrittenPiece[] = [];
	let whole = false;
	try {
		try {
			file = fstatSync(descriptor);
			let { size } = file;
			let end = endsWithNewline(descriptor, size) ? 1 : 0;
			// Where the row is in the file, without the newlines around it: those can land apart from it.
			let rowStart = 0;
			let rowEnd = 0;
			while (end < bytes.length) {
				const count = writeSync(descriptor, bytes, end, bytes.length - end);
				if (count <= 0) throw new Error(`Short write persisting ${path}`);
				const row = bytes.subarray(Math.max(end, 1), Math.min(end + count, bytes.length - 1));
				const piece = { at: -1, bytes: row };
				if (row.length > 0) pieces.push(piece);
				const before = size;
				size = fstatSync(descriptor).size;
				// If the file grew by this write alone, its place needs no file position.
				const at = size === before + count ? before : endOfLastWrite(descriptor) - count;
				if (row.length > 0) {
					piece.at = end === 0 ? at + 1 : at;
					if (pieces.length === 1) rowStart = piece.at;
					else if (piece.at !== rowEnd) throw new Error(`Another writer interrupted the save of ${path}`);
					rowEnd = piece.at + row.length;
				}
				end += count;
				whole = end >= bytes.length - 1;
			}
			// The newlines around the row can be those of another writer.
			if (!endsWithNewline(descriptor, rowStart) || !endsWithNewline(descriptor, rowEnd + 1))
				throw new Error(`Another writer interrupted the save of ${path}`);
		} finally {
			closeSync(descriptor);
		}
	} catch (error) {
		if (pieces.length === 0) throw error;
		if (whole || !blankPieces(path, file, pieces)) throw new LeftoverRowError(error);
		throw error;
	}
}

/** The file position is behind the bytes that this descriptor wrote last, also when others have appended since. */
function endOfLastWrite(descriptor: number): number {
	const behind = Buffer.allocUnsafe(4096);
	let read = 0;
	for (;;) {
		const { size } = fstatSync(descriptor);
		const count = readSync(descriptor, behind, 0, behind.length, null);
		if (count === 0) return size - read;
		read += count;
	}
}

function endsWithNewline(descriptor: number, size: number): boolean {
	const last = Buffer.alloc(1);
	return size === 0 || (readSync(descriptor, last, 0, 1, size - 1) === 1 && last[0] === 0x0a);
}

/** Turns these pieces into blank lines, which every reader skips. */
function blankPieces(path: string, file: Stats, pieces: WrittenPiece[]): boolean {
	// A piece at an unknown place can complete a row that others can read.
	if (pieces.some(({ at }) => at < 0)) return false;
	try {
		const descriptor = openSync(path, "r+");
		try {
			const current = fstatSync(descriptor);
			// Another file can have taken over the path.
			if (current.dev !== file.dev || current.ino !== file.ino) return false;
			for (const { at, bytes } of pieces) {
				const found = Buffer.alloc(bytes.length);
				if (readSync(descriptor, found, 0, found.length, at) !== found.length || !found.equals(bytes)) return false;
				const blank = Buffer.alloc(bytes.length, " ");
				blank[blank.length - 1] = 0x0a;
				for (let done = 0; done < blank.length; ) {
					const count = writeSync(descriptor, blank, done, blank.length - done, at + done);
					if (count <= 0) return false;
					done += count;
				}
			}
			return true;
		} finally {
			closeSync(descriptor);
		}
	} catch {
		return false;
	}
}

export function getSessionArtifactsRoot(sessionDir: string): string {
	return join(dirname(sessionDir), "session-artifacts");
}

export function getSessionArtifactPath(sessionDir: string, sessionId: string): string {
	return join(getSessionArtifactsRoot(sessionDir), sessionId);
}

export function getSessionArtifactPathForFile(sessionFile: string, sessionId?: string): string {
	return getSessionArtifactPath(dirname(sessionFile), sessionId ?? basename(sessionFile).replace(/\.jsonl$/, ""));
}

/**
 * The folder a delete of this session may remove. Undefined when the file name does not lead to a folder directly
 * in `session-artifacts`: ".jsonl" and "..jsonl" lead to that folder itself, "...jsonl" to its parent.
 */
export function getDeletableSessionArtifactPath(sessionFile: string): string | undefined {
	const artifacts = getSessionArtifactPathForFile(sessionFile);
	// Windows can drop a trailing dot or space, which would lead to another folder.
	if (process.platform === "win32" && /[. ]$/.test(artifacts)) return undefined;
	return dirname(artifacts) === getSessionArtifactsRoot(dirname(sessionFile)) ? artifacts : undefined;
}

function assertRotationHeaderBeforeWrite(path: string): void {
	if (!existsSync(path)) return;
	let header: SessionHeader;
	try {
		header = JSON.parse(readFirstLineSync(path) ?? "null") as SessionHeader;
	} catch (error) {
		if (error instanceof SyntaxError) return;
		throw error;
	}
	if (header?.type === "session") rotationOf(header);
}

function entryIndex(entries: readonly SessionEntry[]): Map<string, SessionEntry> {
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		if (
			!entry ||
			typeof entry.id !== "string" ||
			!entry.id ||
			index.has(entry.id) ||
			(entry.parentId !== null && typeof entry.parentId !== "string")
		)
			throw new Error("Invalid or duplicate session entry ID");
		index.set(entry.id, entry);
	}
	const complete = new Set<string>();
	for (const entry of entries) {
		const path = new Set<string>();
		let current: SessionEntry | undefined = entry;
		while (current && !complete.has(current.id)) {
			if (path.has(current.id)) throw new Error(`Cyclic session entry ancestry at ${current.id}`);
			path.add(current.id);
			current = current.parentId === null ? undefined : index.get(current.parentId);
		}
		for (const id of path) complete.add(id);
	}
	return index;
}

export function parseStoredSegment(bytes: Buffer): FileEntry[] {
	if (!isUtf8(bytes)) throw new Error("Stored session segment is not valid UTF-8");
	return validateStoredEntries(parseEntriesFromBuffer(bytes, true));
}

function validateStoredEntries(entries: FileEntry[]): FileEntry[] {
	if (entries[0]?.type !== "session" || typeof entries[0].id !== "string")
		throw new Error("Missing session segment header");
	if (entries.slice(1).some((entry) => entry.type === "session")) throw new Error("Duplicate session segment header");
	entryIndex(entries.slice(1) as SessionEntry[]);
	return entries;
}

type SegmentDigest = Pick<SessionArchiveRef, "bytes" | "sha256">;

function digestChunks(chunks: Iterable<Buffer>): SegmentDigest {
	const hash = createHash("sha256");
	let bytes = 0;
	for (const chunk of chunks) {
		hash.update(chunk);
		bytes += chunk.length;
	}
	return { bytes, sha256: hash.digest("hex") };
}

function sameDigest(a: SegmentDigest, b: SegmentDigest): boolean {
	return a.bytes === b.bytes && a.sha256 === b.sha256;
}

function readStoredSegment(
	path: string,
	options: { archive?: SessionArchiveRef; activeId?: string } = {},
): { entries: FileEntry[]; digest: SegmentDigest; headerBytes: number } {
	const hash = createHash("sha256");
	let bytes = 0;
	function* hashedChunks() {
		for (const chunk of readFileChunksSync(path)) {
			hash.update(chunk);
			bytes += chunk.length;
			yield chunk;
		}
	}
	const parser = new SessionEntriesParser(true);
	let headerBytes = 0;
	let validUtf8 = true;
	let parseError: { cause: unknown } | undefined;
	for (const { line, terminated } of splitBufferLines(hashedChunks())) {
		if (options.activeId !== undefined && headerBytes === 0) {
			headerBytes = line.length + 1;
			if (!terminated || headerBytes >= 64 * 1024)
				throw new Error("Archive input header exceeds the 64 KiB first-line bound");
			const header = JSON.parse(line.toString("utf8")) as SessionHeader;
			if (header?.type !== "session" || header.id !== options.activeId)
				throw new Error("Archive input must begin with its session header");
		}
		// LF cannot appear in a multi-byte character. Validate after rejoining split lines.
		validUtf8 &&= isUtf8(line);
		if (!validUtf8 || parseError) continue;
		try {
			parser.add(line, terminated);
		} catch (cause) {
			parseError = { cause };
		}
	}
	const digest = { bytes, sha256: hash.digest("hex") };
	if (options.archive && !sameDigest(digest, options.archive))
		throw new Error(`Committed session archive digest differs: ${path}; restore the original archive bytes`);
	if (options.activeId !== undefined && headerBytes === 0)
		throw new Error("Archive input header exceeds the 64 KiB first-line bound");
	if (!validUtf8) throw new Error("Stored session segment is not valid UTF-8");
	if (parseError) throw parseError.cause;
	return { entries: validateStoredEntries(parser.finish()), digest, headerBytes };
}

function* sessionLineBytes(entries: readonly FileEntry[]): Generator<Buffer> {
	for (const line of serializeSessionLines(entries)) yield Buffer.from(`${line}\n`);
}

function sameSerializedRows<T>(a: readonly T[], b: readonly T[]): boolean {
	return a.length === b.length && a.every((value, i) => JSON.stringify(value) === JSON.stringify(b[i]));
}

// The digest chain pins old headers. Their move histories must be prefixes of the
// active header's ordered paths before they can explain any differing parent.
function moveHistoryLength(header: SessionHeader | null, history: readonly string[]): number {
	const paths = header?.previousSessionPaths ?? [];
	return Array.isArray(paths) && paths.every((path, i) => path === history[i]) ? paths.length : -1;
}

function segmentId(segment: number, id: string): string {
	return segment === 0 ? id : `s${segment}-${id}`;
}

function generateId(byId: { has(id: string): boolean }, segment = 0): string {
	for (let i = 0; i < 100; i++) {
		const id = segmentId(segment, randomUUID().slice(0, 8));
		if (!byId.has(id)) return id;
	}
	const id = segmentId(segment, randomUUID());
	if (byId.has(id)) throw new Error("Unable to create a unique session entry ID");
	return id;
}

function migrateV1ToV2(entries: FileEntry[]): void {
	const ids = new Set<string>();
	let prevId: string | null = null;

	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 2;
			continue;
		}

		entry.id = generateId(ids);
		ids.add(entry.id);
		entry.parentId = prevId;
		prevId = entry.id;

		if (entry.type === "compaction") {
			const comp = entry as CompactionEntry & { firstKeptEntryIndex?: number };
			if (typeof comp.firstKeptEntryIndex === "number") {
				const targetEntry = entries[comp.firstKeptEntryIndex];
				if (targetEntry && targetEntry.type !== "session") {
					comp.firstKeptEntryId = targetEntry.id;
				}
				delete comp.firstKeptEntryIndex;
			}
		}
	}
}

function migrateV2ToV3(entries: FileEntry[]): void {
	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 3;
			continue;
		}

		if (entry.type === "message") {
			const msgEntry = entry as SessionMessageEntry;
			if (msgEntry.message && (msgEntry.message as { role: string }).role === "hookMessage") {
				(msgEntry.message as { role: string }).role = "custom";
			}
		}
	}
}

function migrateToCurrentVersion(entries: FileEntry[]): boolean {
	const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;
	const version = header?.version ?? 1;

	if (version >= CURRENT_SESSION_VERSION) return false;

	if (version < 2) migrateV1ToV2(entries);
	if (version < 3) migrateV2ToV3(entries);

	return true;
}

export function migrateSessionEntries(entries: FileEntry[]): void {
	migrateToCurrentVersion(entries);
}

export function parseSessionEntries(content: string): FileEntry[] {
	const entries = parseEntriesFromBuffer(Buffer.from(content));
	applyChildUsageAttributions(entries);
	return entries;
}

function applyChildUsageAttributions(entries: FileEntry[]): void {
	const assistantEntriesById = new Map<string, AssistantSessionMessageEntry>();
	const header = entries.find((entry) => entry.type === "session") as SessionHeader | undefined;
	for (const entry of rotationAssistants(header)) assistantEntriesById.set(entry.id, entry);
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			assistantEntriesById.set(entry.id, entry as AssistantSessionMessageEntry);
		}
	}

	for (const entry of entries) {
		if (entry.type !== "child_usage_attributed") continue;
		const target = assistantEntriesById.get(entry.targetId);
		if (!target) continue;
		target.message.usage = cloneUsage(entry.aggregateUsage);
	}
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	if (!byId) {
		byId = new Map<string, SessionEntry>();
		for (const entry of entries) {
			byId.set(entry.id, entry);
		}
	}

	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		return { messages: [], thinkingLevel: "off", serviceTier: "default", model: null };
	}
	if (leafId) {
		leaf = byId.get(leafId);
	}
	if (!leaf) {
		leaf = entries[entries.length - 1];
	}

	if (!leaf) {
		return { messages: [], thinkingLevel: "off", serviceTier: "default", model: null };
	}

	// push+reverse, not unshift-per-entry: unshift is O(n), making this O(n^2) on long sessions.
	const path: SessionEntry[] = [];
	let current: SessionEntry | undefined = leaf;
	while (current) {
		path.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	path.reverse();

	let thinkingLevel = "off";
	let serviceTier: ServiceTier = "default";
	let model: { provider: string; modelId: string } | null = null;
	let compaction: CompactionEntry | null = null;

	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "service_tier_change") {
			serviceTier = entry.serviceTier;
		} else if (entry.type === "model_change") {
			model = { provider: entry.provider, modelId: entry.modelId };
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		} else if (entry.type === "compaction") {
			compaction = entry;
		}
	}

	// Harness digests are regenerable snapshots of persistent state, so only the
	// newest one belongs in the built context: older digest custom messages are
	// skipped at assembly time, and a compaction-entry snapshot yields to any
	// digest appended after the compaction. Persisted entries keep every copy;
	// the newest digest is authoritative and is re-delivered at cold boundaries.
	let newestDigestEntryId: string | undefined;
	let newestDigestIdx = -1;
	for (let i = path.length - 1; i >= 0; i--) {
		const entry = path[i];
		if (entry.type === "custom_message" && entry.customType === HARNESS_DIGEST_CUSTOM_TYPE) {
			newestDigestEntryId = entry.id;
			newestDigestIdx = i;
			break;
		}
	}

	const compactionIdx = compaction ? path.findIndex((e) => e.type === "compaction" && e.id === compaction.id) : -1;
	// True when the compaction snapshot is the newest digest in context, so every
	// digest custom message is older and skipped entirely.
	const snapshotOutranksDigest =
		compaction?.harnessDigest !== undefined && (newestDigestIdx === -1 || newestDigestIdx < compactionIdx);
	const keepDigestEntryId = snapshotOutranksDigest ? undefined : newestDigestEntryId;
	const summaryHarnessDigest = newestDigestIdx > compactionIdx ? undefined : compaction?.harnessDigest;

	// Build messages and collect corresponding entries
	// When there's a compaction, model context remains summary-first while the
	// summary records where clients should present it among retained messages.
	const messages: AgentMessage[] = [];

	const appendMessage = (entry: SessionEntry, target = messages) => {
		if (entry.type === "message") {
			target.push(entry.message);
		} else if (entry.type === "custom_message") {
			if (entry.customType === HARNESS_DIGEST_CUSTOM_TYPE && entry.id !== keepDigestEntryId) {
				return;
			}
			target.push(
				createCustomMessage(entry.customType, entry.content, entry.display, entry.details, entry.timestamp),
			);
		} else if (entry.type === "branch_summary" && entry.summary) {
			target.push(createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp));
		}
	};

	if (compaction) {
		// Collect kept messages (before compaction, starting from firstKeptEntryId).
		// The context remains summary-first for the model; retainedMessageCount records
		// the exact chronological presentation boundary for clients.
		const retainedMessages: AgentMessage[] = [];
		const firstKept = path.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
		const seen = new Set<string>();
		for (let i = compactionIdx - 1; firstKept >= 0 && i >= firstKept; i--) {
			const entry = path[i];
			if (entry.type === "custom_message") {
				const type = entry.customType;
				if (type === IPYTHON_STATE_RESTORED_CUSTOM_TYPE) continue;
				if (type === IPYTHON_STATE_CUSTOM_TYPE || seen.has(type)) {
					const stub =
						type === GOAL_CONTEXT_CUSTOM_TYPE
							? GOAL_HISTORY_PLACEHOLDER
							: type === BEADS_CONTEXT_CUSTOM_TYPE
								? "[beads-context: superseded]"
								: "[python-state: superseded]";
					retainedMessages.push(
						createCustomMessage(STATE_PLACEHOLDER_CUSTOM_TYPE, stub, false, undefined, entry.timestamp),
					);
					continue;
				}
				if (type === GOAL_CONTEXT_CUSTOM_TYPE || type === BEADS_CONTEXT_CUSTOM_TYPE) seen.add(type);
			}
			appendMessage(entry, retainedMessages);
		}
		retainedMessages.reverse();

		messages.push(
			createCompactionSummaryMessage(
				compaction.summary,
				compaction.tokensBefore,
				compaction.timestamp,
				compaction.customInstructions,
				retainedMessages.length,
				summaryHarnessDigest,
				summaryHarnessDigest === undefined ? undefined : compaction.harnessStateFingerprint,
			),
			...retainedMessages,
		);

		for (let i = compactionIdx + 1; i < path.length; i++) {
			const entry = path[i];
			appendMessage(entry);
		}
	} else {
		for (const entry of path) {
			appendMessage(entry);
		}
	}

	return { messages, thinkingLevel, serviceTier, model };
}

export function getDefaultSessionDir(_cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getSessionsDir(agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

// Decode per line off a Buffer: toString("utf8") on a whole large file is far slower
// (one giant UTF-16 string). Splitting on 0x0a is UTF-8-safe.
class SessionEntriesParser {
	readonly entries: FileEntry[] = [];
	private restart: RotationRestartReader | undefined;
	private segmented = false;
	private physicalLines = 0;
	constructor(private readonly strict = false) {}
	add(line: Buffer, terminated = true): void {
		const firstLine = this.physicalLines++ === 0;
		if (this.restart?.read(line, terminated)) return;
		if (!line.length) return;
		let entry: FileEntry;
		try {
			entry = JSON.parse(line.toString("utf8")) as FileEntry;
		} catch (error) {
			if (this.strict && line.toString("utf8").trim()) throw error;
			return;
		}
		if (entry.type === "session" && entry.rotation !== undefined && !firstLine)
			throw new Error("Segmented session header must be the first physical line");
		if (this.entries.length === 0 && entry.type === "session") {
			this.segmented = entry.rotation !== undefined;
			assertSessionHeaderBound(entry);
			this.restart = new RotationRestartReader(entry);
		} else if (this.segmented && (entry as { type: string }).type === "rotation_state")
			throw new Error("Unexpected rotation storage record outside the restart prefix");
		this.entries.push(entry);
	}
	finish(): FileEntry[] {
		this.restart?.finish();
		const header = this.entries[0];
		if (header?.type === "session") validateRotationEntries(header, this.entries.slice(1) as SessionEntry[]);
		return this.entries;
	}
}

function parseEntriesFromBuffer(buffer: Buffer, strict = false): FileEntry[] {
	const parser = new SessionEntriesParser(strict);
	let start = 0;
	while (start < buffer.length) {
		const newline = buffer.indexOf(0x0a, start);
		const end = newline === -1 ? buffer.length : newline;
		parser.add(buffer.subarray(start, end), newline !== -1);
		start = end + 1;
	}
	return parser.finish();
}
async function parseEntriesFromBufferAsync(buffer: Buffer): Promise<FileEntry[]> {
	const parser = new SessionEntriesParser();
	let start = 0;
	let bytesSinceYield = 0;
	while (start < buffer.length) {
		const newline = buffer.indexOf(0x0a, start);
		const end = newline === -1 ? buffer.length : newline;
		parser.add(buffer.subarray(start, end), newline !== -1);
		bytesSinceYield += end - start + 1;
		start = end + 1;
		if (bytesSinceYield >= SESSION_ASYNC_PARSE_YIELD_BYTES) {
			bytesSinceYield = 0;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}
	return parser.finish();
}

// Crash damage (torn tail, zero-filled append) poisons the NEXT append into the
// same physical line, so the file is repaired once at open, not tolerated in memory.
const REPAIR_SUSPICION_WINDOW_BYTES = 1024 * 1024;

// A bounded tail read gates the full repair scan: clean opens stay O(window).
function tailLooksDamaged(targetPath: string): boolean {
	let descriptor: number;
	try {
		descriptor = openSync(targetPath, "r");
	} catch {
		return false;
	}
	try {
		const size = fstatSync(descriptor).size;
		if (size === 0) return false;
		const windowBytes = Math.min(size, REPAIR_SUSPICION_WINDOW_BYTES);
		const window = Buffer.allocUnsafe(windowBytes);
		readSync(descriptor, window, 0, windowBytes, size - windowBytes);
		if (window.includes(0)) return true;
		if (window[windowBytes - 1] !== 0x0a) return true;
		const previousNewline = window.lastIndexOf(0x0a, windowBytes - 2);
		// No boundary inside the window: the final line exceeds it; scan to be sure.
		if (previousNewline === -1 && windowBytes < size) return true;
		const lastLine = window.subarray(previousNewline + 1, windowBytes - 1);
		// A blank final line is benign (the loader skips it) and appends stay safe.
		return isBrokenLine(lastLine);
	} catch {
		return true;
	} finally {
		closeSync(descriptor);
	}
}

/** An empty file, or one that a crash left filled with zeros, has nothing to lose when a new session replaces it. */
function assertNothingToLose(filePath: string): void {
	// Bytes, not text: decoding would turn some invalid bytes into blanks.
	const isBlank = (byte: number) => byte === 0 || (byte >= 0x09 && byte <= 0x0d) || byte === 0x20;
	for (const chunk of readFileChunksSync(filePath)) {
		if (!chunk.every(isBlank))
			throw new Error(`Session file has no valid session header: ${filePath}. It was left unchanged.`);
	}
}

/** With `write: false`, changes nothing and returns the entries that the repair would leave, if one is needed. */
function repairJsonlDamage(filePath: string, options: { write: boolean } = { write: true }): FileEntry[] | undefined {
	requireNormalSessionPath(filePath);
	const targetPath = realpathIfPresentSync(filePath);
	if (!tailLooksDamaged(targetPath)) return;

	let buffer: Buffer;
	let snapshot: { size: number; mtimeMs: number };
	try {
		buffer = readFileSync(targetPath);
		const measured = statSync(targetPath);
		snapshot = { size: measured.size, mtimeMs: measured.mtimeMs };
	} catch {
		return;
	}
	if (buffer.length === 0 || snapshot.size !== buffer.length) return;
	parseEntriesFromBuffer(buffer);
	const keptLines: Buffer[] = [];
	let recoveredNulLines = 0;
	let droppedLines = 0;
	let repairedTail = false;
	let dirty = false;
	let start = 0;
	while (start < buffer.length) {
		let end = buffer.indexOf(0x0a, start);
		const terminated = end !== -1;
		if (!terminated) end = buffer.length;
		let lineStart = start;
		while (lineStart < end && buffer[lineStart] === 0) lineStart++;
		const line = buffer.subarray(lineStart, end);
		if (lineStart > start) {
			dirty = true;
			if (line.length > 0 && parsesAsJson(line)) {
				keptLines.push(line);
				recoveredNulLines++;
			} else {
				droppedLines++;
			}
		} else if (!terminated) {
			// An unterminated tail merges with the next append: re-terminate or truncate.
			dirty = true;
			if (line.length > 0 && parsesAsJson(line)) {
				keptLines.push(line);
				repairedTail = true;
			} else {
				droppedLines++;
			}
		} else if (end + 1 >= buffer.length && isBrokenLine(line)) {
			dirty = true;
			droppedLines++;
		} else {
			keptLines.push(line);
		}
		start = end + 1;
	}
	if (!dirty) return;
	// Load the repaired bytes before writing them: a file that is refused must stay as it is.
	const repaired = Buffer.concat(keptLines.map((kept) => Buffer.from(`${kept.toString("utf8")}\n`)));
	const entries = loadEntriesFromBuffer(repaired);
	if (entries.length === 0) {
		assertNothingToLose(filePath);
		return;
	}
	if (!options.write) return entries;
	const metadata = statMetadataIfPresent(targetPath);
	try {
		writeFileAtomicSync(targetPath, [repaired], {
			...(metadata === undefined ? {} : { mode: metadata.mode }),
			beforeRename: (tempPath) => {
				if (metadata !== undefined) chownSync(tempPath, metadata.uid, metadata.gid);
				// A concurrent appender wins; skipping the repair is safe (next open retries).
				const current = statSync(targetPath);
				if (current.size !== snapshot.size || current.mtimeMs !== snapshot.mtimeMs) {
					throw new RepairSupersededError();
				}
			},
		});
	} catch (error) {
		if (error instanceof RepairSupersededError) return;
		throw error;
	}
	console.error(
		`Repaired crash damage in ${targetPath}: recovered ${recoveredNulLines} zero-filled line(s), dropped ${droppedLines} unrecoverable line(s)${repairedTail ? ", restored the trailing newline" : ""}`,
	);
}

class RepairSupersededError extends Error {}

/** A line of spaces is not broken: a refused save leaves one. */
function isBrokenLine(line: Buffer): boolean {
	return line.toString("utf8").trim().length > 0 && !parsesAsJson(line);
}

function parsesAsJson(line: Buffer): boolean {
	try {
		JSON.parse(line.toString("utf8"));
		return true;
	} catch {
		return false;
	}
}

function finalizeLoadedEntries(entries: FileEntry[]): FileEntry[] {
	if (entries.length === 0) return entries;
	const header = entries[0];
	if (header.type !== "session" || typeof (header as any).id !== "string") {
		return [];
	}
	applyChildUsageAttributions(entries);
	return entries;
}

export function loadEntriesFromFile(filePath: string): FileEntry[] {
	if (!existsSync(filePath)) return [];
	if (statSync(filePath).size < SESSION_STREAMING_LOAD_THRESHOLD_BYTES)
		return finalizeLoadedEntries(parseEntriesFromBuffer(readFileSync(filePath)));
	const parser = new SessionEntriesParser();
	for (const { line, terminated } of splitBufferLines(readFileChunksSync(filePath))) parser.add(line, terminated);
	return finalizeLoadedEntries(parser.finish());
}

// Buffer variant for callers that must verify the byte count they read (parse caches).
export function loadEntriesFromBuffer(buffer: Buffer): FileEntry[] {
	return finalizeLoadedEntries(parseEntriesFromBuffer(buffer));
}

// Async loader for the daemon: reads off the event loop and yields while parsing so a
// large load doesn't freeze other sessions. Large files stream to avoid retaining both
// the full input Buffer and the parsed entry graph at the same time.
export async function loadEntriesFromFileAsync(
	filePath: string,
	options: { streamThresholdBytes?: number } = {},
): Promise<FileEntry[]> {
	if (!existsSync(filePath)) return [];
	const streamThresholdBytes = options.streamThresholdBytes ?? SESSION_STREAMING_LOAD_THRESHOLD_BYTES;
	if ((await stat(filePath)).size < streamThresholdBytes) {
		return finalizeLoadedEntries(await parseEntriesFromBufferAsync(await readFile(filePath)));
	}

	const parser = new SessionEntriesParser();
	const size = (await stat(filePath)).size;
	let offset = 0;
	let bytesSinceYield = 0;
	for await (const line of readLinesAsBuffers(filePath)) {
		offset += line.length + 1;
		parser.add(line, offset <= size);
		bytesSinceYield += line.length + 1;
		if (bytesSinceYield >= SESSION_ASYNC_PARSE_YIELD_BYTES) {
			bytesSinceYield = 0;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}
	return finalizeLoadedEntries(parser.finish());
}

// --- Append-only metadata writes for closed sessions -------------------------
//
// Catalog metadata operations (rename, archive, mark_interrupted) append a
// single entry to a file no live session holds. Opening a SessionManager for
// that parses and indexes the entire transcript — an O(session) stall and a
// memory spike proportional to session size for every routine UI action. The
// fast path below reads only a leading header window and a bounded tail window
// instead, and falls back to a full open whenever those two windows cannot place
// the entry (a file version this build does not write, a header beyond the
// window, or a tail too large to resolve the leaf).

const APPEND_HEADER_WINDOW_BYTES = 64 * 1024;
const APPEND_TAIL_WINDOW_BYTES = 256 * 1024;

/** Ids and timestamps shared by live appends and the append-only fast path. */
interface AppendEntrySeed {
	leafId: string | null;
	newId(): string;
	timestamp: string;
}

function buildSessionInfoEntry(name: string, seed: AppendEntrySeed): SessionInfoEntry {
	return {
		type: "session_info",
		id: seed.newId(),
		parentId: seed.leafId,
		timestamp: seed.timestamp,
		name: name.trim(),
	};
}

function buildSessionStateEntry(state: SessionState, seed: AppendEntrySeed): SessionStateEntry {
	return {
		type: "session_state",
		id: seed.newId(),
		parentId: seed.leafId,
		timestamp: seed.timestamp,
		state: { status: state.status },
	};
}

function buildCustomMessageEntry<T>(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: T | undefined,
	seed: AppendEntrySeed,
): CustomMessageEntry<T> {
	return {
		type: "custom_message",
		customType,
		content,
		display,
		details,
		id: seed.newId(),
		parentId: seed.leafId,
		timestamp: seed.timestamp,
	};
}

/**
 * First line that parses as JSON in the leading window, mirroring how the
 * loader skips malformed or blank leading lines. Returns "window-truncated"
 * when the window held no parseable line but stopped before the end of the
 * file: a longer leading line may hide the header past it, and only a full
 * load can tell.
 */
function readFirstParseableLine(
	filePath: string,
): { type?: unknown; id?: unknown; version?: unknown } | "window-truncated" | undefined {
	const buffer = readBytesSync(filePath, 0, APPEND_HEADER_WINDOW_BYTES);
	let start = 0;
	while (start < buffer.length) {
		let end = buffer.indexOf(0x0a, start);
		if (end === -1) end = buffer.length;
		const line = buffer.subarray(start, end);
		if (line.length > 0) {
			try {
				return JSON.parse(line.toString("utf8")) as { type?: unknown; id?: unknown; version?: unknown };
			} catch {
				// Skip malformed or blank lines like appendEntryFromBuffer.
			}
		}
		start = end + 1;
	}
	// A window shorter than the cap means the read reached EOF, so the file
	// really has no parseable leading line.
	return buffer.length < APPEND_HEADER_WINDOW_BYTES ? undefined : "window-truncated";
}

/**
 * Reads a bounded tail window and returns the id of the file's current leaf
 * entry: the last line that parses as a non-session entry, like _buildIndex
 * computes on a full load. Returns null for a legacy leaf without an id or a
 * file without entries, and undefined when the window is too small to decide —
 * the caller then falls back to a full load.
 */
function readTailLeafId(filePath: string, fileSize: number): string | null | undefined {
	const windowBytes = Math.min(fileSize, APPEND_TAIL_WINDOW_BYTES);
	const buffer = readBytesSync(filePath, fileSize - windowBytes, fileSize);
	const lines: Buffer[] = [];
	let start = 0;
	while (start < buffer.length) {
		let end = buffer.indexOf(0x0a, start);
		if (end === -1) end = buffer.length;
		lines.push(buffer.subarray(start, end));
		start = end + 1;
	}
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!;
		if (line.length === 0) continue;
		let parsed: { type?: unknown; id?: unknown };
		try {
			parsed = JSON.parse(line.toString("utf8")) as { type?: unknown; id?: unknown };
		} catch {
			continue;
		}
		if (parsed.type === "session" || parsed.type === "rotation_state") continue;
		return typeof parsed.id === "string" ? parsed.id : null;
	}
	return windowBytes === fileSize ? null : undefined;
}

function requireNormalSessionPath(path: string): void {
	requireActiveSessionPath(path);
	assertRotationHeaderBeforeWrite(path);
}

function appendEntryToExistingFile(
	sessionFile: string,
	buildEntry: (seed: AppendEntrySeed) => SessionEntry,
	fallback: () => string,
	agentDir: string,
): string {
	requireNormalSessionPath(sessionFile);
	let lease: ReturnType<typeof acquireSessionLease>;
	try {
		lease = acquireSessionLease(sessionFile, agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" }, "existing-folder");
	} catch (error) {
		if (error instanceof SessionAlreadyActiveError) {
			throw new Error(`Session is open or being moved: ${sessionFile}`, { cause: error });
		}
		throw error;
	}
	try {
		return appendEntryWithoutLease(sessionFile, buildEntry) ?? fallback();
	} finally {
		lease?.release();
	}
}

/**
 * Appends one metadata entry to an existing session file without parsing the
 * transcript. Repairs crash damage like a full open would, validates the
 * session header, then appends the entry in one line. Throws when the file is
 * missing or its header is invalid; returns undefined whenever only a full open
 * can place the entry (an older or newer version, a header beyond the window,
 * or a tail too large to resolve the leaf), so the caller can fall back.
 */
function appendEntryWithoutLease(
	sessionFile: string,
	buildEntry: (seed: AppendEntrySeed) => SessionEntry,
): string | undefined {
	const targetPath = resolve(sessionFile);
	if (!existsSync(targetPath)) {
		throw new Error(`Cannot append to missing session file: ${sessionFile}`);
	}
	repairJsonlDamage(targetPath);
	const header = readFirstParseableLine(targetPath);
	if (header === "window-truncated") {
		return undefined;
	}
	if (!header || header.type !== "session" || typeof header.id !== "string") {
		throw new Error(`Session file has no valid session header: ${sessionFile}`);
	}
	// Append directly only to a file this build writes: a v1/v2 file needs the
	// migration a full open performs and may not carry the ids an appended
	// parentId chains to, and a future version may change the entry shape.
	if (header.version !== CURRENT_SESSION_VERSION) {
		return undefined;
	}
	const leafId = readTailLeafId(targetPath, statSync(targetPath).size);
	if (leafId === undefined) {
		return undefined;
	}
	// generateId checks the in-memory entry index, which only a full parse can
	// build; without it, take generateId's guaranteed-unique fallback form. A
	// duplicate short id would cycle the leaf-to-root walk in buildSessionContext.
	const segment = rotationOf(header as SessionHeader)?.segment ?? 0;
	const entry = buildEntry({
		leafId,
		newId: () => segmentId(segment, randomUUID()),
		timestamp: new Date().toISOString(),
	});
	mkdirSync(dirname(targetPath), { recursive: true });
	appendRowSync(targetPath, entry);
	return entry.id;
}

/**
 * Appends a rename (session_info) entry to a closed session file without a
 * full transcript parse; falls back to opening a SessionManager when only a
 * full open can place the entry.
 */
export function appendSessionInfoToExistingFile(
	sessionFile: string,
	name: string,
	agentDir: string = getDefaultAgentDir(),
): string {
	let header: Partial<SessionHeader> | undefined;
	try {
		header = readSessionHeader(sessionFile);
	} catch {
		// The append below reports a missing or damaged file.
	}
	if (typeof header?.id === "string")
		assertSessionNameAvailable(agentDir, header.id, name, resolveSessionRlmDepth(header, sessionFile));
	return appendEntryToExistingFile(
		sessionFile,
		(seed) => buildSessionInfoEntry(name, seed),
		() => SessionManager.open(sessionFile).appendSessionInfo(name),
		agentDir,
	);
}

/**
 * Appends a lifecycle (session_state) entry to a closed session file without a
 * full transcript parse; falls back like appendSessionInfoToExistingFile.
 */
export function appendSessionStateToExistingFile(
	sessionFile: string,
	state: SessionState,
	agentDir: string = getDefaultAgentDir(),
): string {
	return appendEntryToExistingFile(
		sessionFile,
		(seed) => buildSessionStateEntry(state, seed),
		() => SessionManager.open(sessionFile).appendSessionState(state),
		agentDir,
	);
}

/**
 * Appends a custom message entry to a closed session file without a full
 * transcript parse; falls back like appendSessionInfoToExistingFile. Unlike a
 * live append, this writes even when the file has no assistant entry yet:
 * SessionManager._persist suppresses custom entries until then, which would
 * drop the notice on the floor for a session whose first reply never landed.
 * A session that falls back to a full open keeps the full-open behavior: with
 * no assistant entry, _persist drops the entry and nothing is appended.
 */
export function appendCustomMessageToExistingFile<T = unknown>(
	sessionFile: string,
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details?: T,
	agentDir: string = getDefaultAgentDir(),
): string {
	return appendEntryToExistingFile(
		sessionFile,
		(seed) => buildCustomMessageEntry(customType, content, display, details, seed),
		() => SessionManager.open(sessionFile).appendCustomMessageEntry(customType, content, display, details),
		agentDir,
	);
}

function readSessionHeader(filePath: string): Partial<SessionHeader> | undefined {
	const firstLine = readFirstLineSync(filePath);
	if (!firstLine) {
		return undefined;
	}
	return JSON.parse(firstLine) as Partial<SessionHeader>;
}

function isValidRlmDepth(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function resolveSessionRlmDepth(
	header: { rlmDepth?: number; parentSession?: string },
	sessionPath: string,
): number {
	return resolveLegacySessionRlmDepth(header, sessionPath, new Set()) ?? legacyChildDepthFromPath(sessionPath);
}

function resolveLegacySessionRlmDepth(
	header: { rlmDepth?: number; parentSession?: string },
	sessionPath: string,
	visitedPaths: Set<string>,
): number | undefined {
	if (isValidRlmDepth(header.rlmDepth)) {
		return header.rlmDepth;
	}
	if (!header.parentSession) {
		return 0;
	}

	const resolvedSessionPath = resolve(sessionPath);
	if (visitedPaths.has(resolvedSessionPath)) {
		return undefined;
	}
	visitedPaths.add(resolvedSessionPath);

	const pathDepth = legacyChildDepthFromPath(sessionPath);
	const parentSessionPath = resolve(dirname(sessionPath), header.parentSession);
	try {
		const parentHeader = readSessionHeader(parentSessionPath);
		if (parentHeader) {
			const parentDepth = resolveLegacySessionRlmDepth(parentHeader, parentSessionPath, visitedPaths);
			if (parentDepth !== undefined) {
				return pathDepth > 0 ? parentDepth + 1 : parentDepth;
			}
		}
	} catch {
		// Fall back to artifact ancestry for unavailable or invalid legacy parents.
	} finally {
		visitedPaths.delete(resolvedSessionPath);
	}
	return pathDepth;
}

function legacyChildDepthFromPath(sessionPath: string): number {
	let depth = 0;
	for (const segment of dirname(sessionPath)
		.split(/[\\/]+/)
		.reverse()) {
		if (!/^sub-[0-9a-f]{8}$/.test(segment)) {
			break;
		}
		depth += 1;
	}
	return depth;
}

function deriveChildRlmDepth(parentHeader: Partial<SessionHeader> | undefined): number | undefined {
	const depth = parentHeader?.rlmDepth;
	return isValidRlmDepth(depth) && depth < Number.MAX_SAFE_INTEGER ? depth + 1 : undefined;
}

function rootRlmDepthFromEnv(): number {
	const value = process.env.RLM_DEPTH;
	if (value === undefined || value === "") {
		return 0;
	}
	const parsed = Number(value);
	if (!/^\d+$/.test(value) || !isValidRlmDepth(parsed)) {
		throw new Error("RLM_DEPTH must be a non-negative integer");
	}
	return parsed;
}

function normalizeCwd(cwd: string): string {
	return resolve(cwd);
}

function sessionInfoMatchesCwd(session: SessionInfo, cwd: string): boolean {
	return !!session.cwd && normalizeCwd(session.cwd) === normalizeCwd(cwd);
}

function sessionHeaderMatchesCwd(header: Partial<SessionHeader> | undefined, cwd: string): boolean {
	return (
		header?.type === "session" &&
		typeof header.id === "string" &&
		typeof header.cwd === "string" &&
		normalizeCwd(header.cwd) === normalizeCwd(cwd)
	);
}

export function findMostRecentSessionForCwd(sessionDir: string, cwd: string): string | null {
	try {
		if (isSessionArchivePath(sessionDir)) return null;
		const files = readdirSync(sessionDir)
			.filter((f) => f.endsWith(".jsonl"))
			.map((f) => join(sessionDir, f))
			.map((path) => {
				try {
					if (isSessionArchivePath(path)) return undefined;
					const header = readSessionHeader(path);
					if (!sessionHeaderMatchesCwd(header, cwd)) {
						return undefined;
					}
					return { path, mtime: statSync(path).mtime };
				} catch {
					return undefined;
				}
			})
			.filter((entry): entry is { path: string; mtime: Date } => entry !== undefined)
			.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());

		return files[0]?.path || null;
	} catch {
		return null;
	}
}

function isMessageWithContent(message: AgentMessage): message is Message {
	return typeof (message as Message).role === "string" && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function normalizeSessionStateStatus(value: unknown): SessionStateStatus | undefined {
	if (value === "active" || value === "archived" || value === "crash") {
		return value;
	}
	if (value === "hidden" || value === "sleep") {
		return "archived";
	}
	return undefined;
}

function updateLastActivityTime(lastActivityTime: number | undefined, entry: FileEntry): number | undefined {
	if (entry.type !== "message") {
		return lastActivityTime;
	}

	const message = (entry as SessionMessageEntry).message;
	if (!isMessageWithContent(message)) {
		return lastActivityTime;
	}
	if (message.role !== "user" && message.role !== "assistant") {
		return lastActivityTime;
	}

	const msgTimestamp = (message as { timestamp?: number }).timestamp;
	if (typeof msgTimestamp === "number") {
		return Math.max(lastActivityTime ?? 0, msgTimestamp);
	}

	const entryTimestamp = (entry as SessionEntryBase).timestamp;
	if (typeof entryTimestamp === "string") {
		const t = new Date(entryTimestamp).getTime();
		if (!Number.isNaN(t)) {
			return Math.max(lastActivityTime ?? 0, t);
		}
	}

	return lastActivityTime;
}

function getSessionModifiedDateFromLastActivity(
	lastActivityTime: number | undefined,
	header: SessionHeader,
	statsMtime: Date,
): Date {
	if (typeof lastActivityTime === "number" && lastActivityTime > 0) {
		return new Date(lastActivityTime);
	}

	const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
	return !Number.isNaN(headerTime) ? new Date(headerTime) : statsMtime;
}

function appendCappedSearchText(current: string, text: string): string {
	if (!text || current.length >= SESSION_LIST_SEARCH_TEXT_MAX_CHARS) {
		return current;
	}
	const next = current ? ` ${text}` : text;
	return current + next.slice(0, SESSION_LIST_SEARCH_TEXT_MAX_CHARS - current.length);
}

function looksLikeMessageEntry(line: string): boolean {
	return line.includes('"type":"message"') || line.includes('"type": "message"');
}

function extractJsonStringPropertyPrefix(
	text: string,
	propertyName: string,
	maxChars: number,
	startIndex = 0,
): string | undefined {
	const propertyIndex = text.indexOf(`"${propertyName}"`, startIndex);
	if (propertyIndex < 0) {
		return undefined;
	}
	let index = propertyIndex + propertyName.length + 2;
	while (index < text.length && /\s/.test(text[index] ?? "")) index++;
	if (text[index] !== ":") {
		return undefined;
	}
	index++;
	while (index < text.length && /\s/.test(text[index] ?? "")) index++;
	if (text[index] !== '"') {
		return undefined;
	}
	index++;

	let result = "";
	let escaped = false;
	for (; index < text.length && result.length < maxChars; index++) {
		const char = text[index];
		if (escaped) {
			result += char;
			escaped = false;
			continue;
		}
		if (char === "\\") {
			escaped = true;
			continue;
		}
		if (char === '"') {
			break;
		}
		result += char;
	}
	return result;
}

function extractOversizedMessageSummary(line: string): {
	role?: string;
	timestamp?: number;
	textPreview?: string;
} {
	const timestampText = extractJsonStringPropertyPrefix(line, "timestamp", 64);
	const timestamp = timestampText ? new Date(timestampText).getTime() : NaN;
	const messageIndex = line.indexOf('"message"');
	const role =
		messageIndex >= 0
			? extractJsonStringPropertyPrefix(line, "role", 64, messageIndex)
			: extractJsonStringPropertyPrefix(line, "role", 64);
	let textPreview: string | undefined;
	if (messageIndex >= 0) {
		textPreview =
			extractJsonStringPropertyPrefix(line, "content", SESSION_LIST_LARGE_MESSAGE_PREVIEW_MAX_CHARS, messageIndex) ??
			extractJsonStringPropertyPrefix(line, "text", SESSION_LIST_LARGE_MESSAGE_PREVIEW_MAX_CHARS, messageIndex);
	}
	return {
		role,
		...(Number.isNaN(timestamp) ? {} : { timestamp }),
		...(textPreview ? { textPreview } : {}),
	};
}

interface SessionScanAccumulator {
	header?: SessionHeader;
	restart?: RotationRestartReader;
	model?: SessionModelRef;
	/** The first parsed entry was not a session header; appends cannot repair this. */
	invalid: boolean;
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
	name?: string;
	state?: SessionState;
	agentStatus?: AgentStatus;
	lastActivityTime?: number;
	// Fold attribution aggregates like the loader: either disk representation cancels to the same own spend.
	assistantUsageById: Map<string, Usage>;
	attributedChildUsage: Usage;
	summarizationUsage: Usage;
}

interface SessionScanState {
	fileSize: number;
	mtimeMs: number;
	/** Identity of the scanned file: a rename rewrite replaces the inode and invalidates the resume state. */
	dev: number;
	ino: number;
	/** Bytes consumed as complete newline-terminated lines; the resume point for the next scan. */
	offset: number;
	/** Last bytes of the consumed prefix; a resume only proceeds while the file still starts with them. */
	tail: Buffer;
	acc: SessionScanAccumulator;
	info: SessionInfo | null;
	/** Usage entries counted against the retained bound at the last store. */
	accountedUsageEntries: number;
}

const SESSION_SCAN_RESUME_TAIL_BYTES = 16;
const NEWLINE_BUFFER = Buffer.from("\n");
// Memory/performance budget: whole-state LRU eviction can force a full catalog rescan every refresh.
// Keep large families (~2k sessions, 150k usage entries) and growth headroom resident.
const SESSION_SCAN_MAX_RETAINED_USAGE_ENTRIES = 400_000;

// Session files are append-only between whole-file rewrites, so scans resume
// from the last consumed byte offset; rewrites are detected by shrink,
// same-size mtime change, replaced inode, or a changed prefix tail. A failed
// append blanks its torn bytes in place. If a scan counted them first and the
// file grows before the next scan, that count can stay until a full rescan.
const sessionScanStates = new Map<string, SessionScanState>();
// Scans of a path run one at a time; a later caller chains its own pass (its
// stat sees every prior append) instead of joining an earlier scan's result.
const sessionScanQueue = new Map<string, Promise<SessionInfo | null>>();

export function readSessionInfo(filePath: string): Promise<SessionInfo | null> {
	try {
		if (isSessionArchivePath(filePath) || filePath.endsWith(".relocated")) return Promise.resolve(null);
	} catch {
		return Promise.resolve(null);
	}
	const previous = sessionScanQueue.get(filePath);
	const scan = previous
		? previous.then(
				() => scanSessionInfo(filePath),
				() => scanSessionInfo(filePath),
			)
		: scanSessionInfo(filePath);
	sessionScanQueue.set(filePath, scan);
	void scan.finally(() => {
		if (sessionScanQueue.get(filePath) === scan) sessionScanQueue.delete(filePath);
	});
	return scan;
}

let retainedUsageEntries = 0;

function dropSessionScanState(filePath: string): void {
	const state = sessionScanStates.get(filePath);
	if (!state) return;
	retainedUsageEntries -= state.accountedUsageEntries;
	sessionScanStates.delete(filePath);
}

/** Refresh LRU recency and enforce the retained-usage bound. */
function storeSessionScanState(filePath: string, state: SessionScanState): void {
	dropSessionScanState(filePath);
	state.accountedUsageEntries = state.acc.assistantUsageById.size;
	retainedUsageEntries += state.accountedUsageEntries;
	sessionScanStates.set(filePath, state);
	for (const key of sessionScanStates.keys()) {
		if (retainedUsageEntries <= SESSION_SCAN_MAX_RETAINED_USAGE_ENTRIES) break;
		dropSessionScanState(key);
	}
}

function createSessionScanAccumulator(): SessionScanAccumulator {
	return {
		invalid: false,
		messageCount: 0,
		firstMessage: "",
		allMessagesText: "",
		assistantUsageById: new Map<string, Usage>(),
		attributedChildUsage: emptyUsage(),
		summarizationUsage: emptyUsage(),
	};
}

function scannedPrefixIntact(filePath: string, state: SessionScanState): boolean {
	if (state.offset === 0) return true;
	try {
		const start = Math.max(0, state.offset - SESSION_SCAN_RESUME_TAIL_BYTES);
		return readBytesSync(filePath, start, state.offset).equals(state.tail);
	} catch {
		return false;
	}
}

/** Last bytes of the consumed prefix after appending one line and its newline, copied out of the stream chunk. */
function advanceScanTail(tail: Buffer, line: Buffer): Buffer {
	if (line.length >= SESSION_SCAN_RESUME_TAIL_BYTES - 1) {
		return Buffer.concat([line.subarray(line.length - (SESSION_SCAN_RESUME_TAIL_BYTES - 1)), NEWLINE_BUFFER]);
	}
	const combined = Buffer.concat([tail, line, NEWLINE_BUFFER]);
	return combined.length <= SESSION_SCAN_RESUME_TAIL_BYTES
		? combined
		: Buffer.from(combined.subarray(combined.length - SESSION_SCAN_RESUME_TAIL_BYTES));
}

async function scanSessionInfo(filePath: string, retryOnReplacement = true): Promise<SessionInfo | null> {
	let stats: Awaited<ReturnType<typeof stat>>;
	try {
		stats = await stat(filePath);
	} catch {
		dropSessionScanState(filePath);
		return null;
	}
	const previous = sessionScanStates.get(filePath);
	const sameFile = previous !== undefined && previous.dev === stats.dev && previous.ino === stats.ino;
	if (sameFile && previous.fileSize === stats.size && previous.mtimeMs === stats.mtimeMs) {
		storeSessionScanState(filePath, previous);
		return previous.info;
	}
	const resume = sameFile && stats.size > previous.fileSize && scannedPrefixIntact(filePath, previous);
	const state: SessionScanState = resume
		? previous
		: {
				fileSize: 0,
				mtimeMs: 0,
				dev: stats.dev,
				ino: stats.ino,
				offset: 0,
				tail: Buffer.alloc(0),
				acc: createSessionScanAccumulator(),
				info: null,
				accountedUsageEntries: 0,
			};
	try {
		const tornTail = await scanSessionLines(filePath, state, stats.size);
		state.info = snapshotSessionInfo(state.acc, tornTail, filePath, stats);
	} catch {
		dropSessionScanState(filePath);
		return null;
	}
	// A rename rewrite racing the scan can mix two files' bytes into one
	// accumulator: a changed inode afterwards discards the state and rescans.
	let after: Awaited<ReturnType<typeof stat>> | undefined;
	try {
		after = await stat(filePath);
	} catch {
		after = undefined;
	}
	if (!after || after.dev !== stats.dev || after.ino !== stats.ino) {
		dropSessionScanState(filePath);
		return retryOnReplacement ? scanSessionInfo(filePath, false) : null;
	}
	state.fileSize = stats.size;
	state.mtimeMs = stats.mtimeMs;
	storeSessionScanState(filePath, state);
	return state.info;
}

/**
 * Fold the complete lines in [state.offset, size) into the accumulator. An
 * unterminated final line may be an in-progress append: it is returned for
 * snapshot-only folding, never consumed into the resumable accumulator.
 */
async function scanSessionLines(filePath: string, state: SessionScanState, size: number): Promise<Buffer | undefined> {
	if (state.acc.invalid || state.offset >= size) return undefined;
	for await (const lineBuffer of readLinesAsBuffers(filePath, { start: state.offset, end: size - 1 })) {
		const lineEnd = state.offset + lineBuffer.length;
		if (lineEnd >= size) return lineBuffer;
		foldSessionScanLine(state.acc, lineBuffer);
		state.tail = advanceScanTail(state.tail, lineBuffer);
		state.offset = lineEnd + 1;
		if (state.acc.invalid) break;
	}
	return undefined;
}

// Entry headers are serialized before any payload, so a message entry's own
// type key and its message role both land in the first few hundred bytes.
const SESSION_LIST_HEADER_PREFIX_MAX_CHARS = 512;
const SESSION_LIST_MESSAGE_TYPE_HEADER = '"type":"message"';
const SESSION_LIST_MESSAGE_ROLE_HEADER = '"message":{"role":"';
const SESSION_LIST_USER_ROLE = 'user"';
const SESSION_LIST_ASSISTANT_ROLE = 'assistant"';

/**
 * Return true when a line's serialized header proves the entry is a message
 * whose role can only contribute its message count.
 *
 * Tool results (and extension message roles) carry no usage, model, name, state,
 * activity timestamp, or search text, yet records commit them verbatim: they are
 * the largest single share of the bytes a cold catalog scan parses for nothing.
 * Counting them from the header also spares the oversize branch its preview
 * scans for multi-megabyte tool results.
 *
 * `"` is escaped inside a JSON string, so a header that matches here can only be
 * structural. Every layout the file writer does not produce — spacing, another
 * key order, a nested container before the role marker, a role that runs past the
 * prefix — falls through to the full parse.
 */
function isCountOnlyMessageLine(line: string): boolean {
	// Only the entry header decides this, and the header always fits in the
	// prefix: bounding the search keeps a file written in another layout
	// (spacing, a different key order) from paying a full scan per line.
	const prefix =
		line.length > SESSION_LIST_HEADER_PREFIX_MAX_CHARS ? line.slice(0, SESSION_LIST_HEADER_PREFIX_MAX_CHARS) : line;
	const typeIndex = prefix.indexOf(SESSION_LIST_MESSAGE_TYPE_HEADER);
	if (typeIndex < 0) return false;
	const roleMarkerIndex = prefix.indexOf(SESSION_LIST_MESSAGE_ROLE_HEADER, typeIndex);
	if (roleMarkerIndex < 0) return false;
	// The role marker carries the message object's own brace, so any earlier
	// container belongs to another object: an entry that nests a payload before
	// its type key, or one that quotes this header before its own message key.
	// Either way the role found below is not the entry's message role.
	const containerIndex = prefix.indexOf("{", 1);
	if (containerIndex >= 0 && containerIndex < roleMarkerIndex) return false;
	const roleIndex = roleMarkerIndex + SESSION_LIST_MESSAGE_ROLE_HEADER.length;
	// A role that reaches past the prefix cannot be compared, so it takes the full parse.
	if (roleIndex + SESSION_LIST_ASSISTANT_ROLE.length > prefix.length) return false;
	return (
		!prefix.startsWith(SESSION_LIST_USER_ROLE, roleIndex) &&
		!prefix.startsWith(SESSION_LIST_ASSISTANT_ROLE, roleIndex)
	);
}

function foldSessionScanLine(acc: SessionScanAccumulator, lineBuffer: Buffer, terminated = true): void {
	if (acc.restart?.read(lineBuffer, terminated)) return;
	if (acc.restart) {
		acc.restart.finish();
		for (const assistant of rotationAssistants(acc.header))
			acc.assistantUsageById.set(assistant.id, assistant.message.usage);
		acc.firstMessage ||= restartOf(acc.header)?.firstMessage ?? "";
		acc.restart = undefined;
	}
	const line = lineBuffer.toString("utf8");
	// Every entry ends with a brace. A torn row must not reach the shortcuts below, which do not parse it.
	if (!line.trimEnd().endsWith("}")) return;

	// Guarded on the header so damaged-file detection still sees the first entry parsed.
	if (acc.header !== undefined && isCountOnlyMessageLine(line)) {
		acc.messageCount++;
		return;
	}

	// Large tool-result entries can be many MB. They do not carry the
	// session-list metadata we need, and parsing them during every refresh
	// can exhaust the daemon heap.
	if (acc.header !== undefined && line.length > SESSION_LIST_PARSE_MAX_LINE_CHARS) {
		if (looksLikeMessageEntry(line)) {
			acc.messageCount++;
			const summary = extractOversizedMessageSummary(line);
			if (typeof summary.timestamp === "number" && (summary.role === "user" || summary.role === "assistant")) {
				acc.lastActivityTime = Math.max(acc.lastActivityTime ?? 0, summary.timestamp);
			}
			if (summary.role === "user" && !acc.firstMessage) {
				acc.firstMessage = summary.textPreview || "(large message)";
			}
		}
		return;
	}

	const trimmed = line.trim();
	let entry: FileEntry;
	try {
		entry = JSON.parse(trimmed) as FileEntry;
	} catch {
		return;
	}

	if (acc.header?.rotation && (entry as { type: string }).type === "rotation_state")
		throw new Error("Unexpected rotation storage record outside the restart prefix");
	if (entry.type === "session_info") {
		const infoEntry = entry as SessionInfoEntry;
		acc.name = infoEntry.name?.trim() || undefined;
	}
	if (entry.type === "session_state") {
		const stateEntry = entry as SessionStateEntry;
		const status = normalizeSessionStateStatus(stateEntry.state?.status);
		if (status) {
			acc.state = { status };
		}
	}
	// Keep the latest recap/verdict so off-daemon sessions don't all show as
	// unjudged in the agents view. Append-only, so last seen wins.
	if (entry.type === "agent_status") {
		acc.agentStatus = (entry as AgentStatusEntry).status;
	}
	if (entry.type === "model_change") {
		const modelEntry = entry as ModelChangeEntry;
		acc.model = { provider: modelEntry.provider, modelId: modelEntry.modelId };
	}
	if (entry.type === "child_usage_attributed") {
		const attribution = entry as ChildUsageAttributionEntry;
		if (acc.assistantUsageById.has(attribution.targetId)) {
			acc.assistantUsageById.set(attribution.targetId, attribution.aggregateUsage);
			addAssistantUsage(acc.attributedChildUsage, attribution.childUsage);
		}
	}
	if (entry.type === "compaction" || entry.type === "branch_summary") {
		const summarizationUsage = (entry as CompactionEntry | BranchSummaryEntry).usage;
		if (summarizationUsage) addAssistantUsage(acc.summarizationUsage, summarizationUsage);
	}
	if (!acc.header) {
		if (entry.type !== "session") {
			acc.invalid = true;
			return;
		}
		acc.header = entry as SessionHeader;
		const accounting = rotationOf(acc.header)?.accounting;
		if (accounting) {
			acc.messageCount = accounting.messageCount;
			acc.lastActivityTime = accounting.lastActivityTime;
			acc.restart = new RotationRestartReader(acc.header);
		}
	}

	acc.lastActivityTime = updateLastActivityTime(acc.lastActivityTime, entry);

	if (entry.type !== "message") return;
	acc.messageCount++;

	const message = (entry as SessionMessageEntry).message;
	if (message.role === "assistant" && (message as { usage?: Usage }).usage) {
		acc.assistantUsageById.set(entry.id, (message as { usage: Usage }).usage);
	}
	if (message.role === "assistant") {
		const assistant = message as { provider?: string; model?: string };
		if (typeof assistant.provider === "string" && typeof assistant.model === "string") {
			acc.model = { provider: assistant.provider, modelId: assistant.model };
		}
	}
	if (!isMessageWithContent(message)) return;
	if (message.role !== "user" && message.role !== "assistant") return;

	const textContent = extractTextContent(message);
	if (!textContent) return;

	acc.allMessagesText = appendCappedSearchText(acc.allMessagesText, textContent);
	if (!acc.firstMessage && message.role === "user") {
		acc.firstMessage = textContent;
	}
}

function snapshotSessionInfo(
	persistent: SessionScanAccumulator,
	tornTail: Buffer | undefined,
	filePath: string,
	stats: Awaited<ReturnType<typeof stat>>,
): SessionInfo | null {
	let acc = persistent;
	if (tornTail !== undefined && tornTail.length > 0 && !acc.invalid) {
		acc = {
			...persistent,
			assistantUsageById: new Map(persistent.assistantUsageById),
			attributedChildUsage: cloneUsage(persistent.attributedChildUsage),
			summarizationUsage: cloneUsage(persistent.summarizationUsage),
		};
		foldSessionScanLine(acc, tornTail, false);
	}
	if (acc.invalid || !acc.header) return null;
	if (acc.restart) {
		acc.restart.finish();
		for (const assistant of rotationAssistants(acc.header))
			if (!acc.assistantUsageById.has(assistant.id))
				acc.assistantUsageById.set(assistant.id, assistant.message.usage);
		acc.firstMessage ||= restartOf(acc.header)?.firstMessage ?? "";
	}
	const usageTotal = emptyUsage();
	for (const usage of acc.assistantUsageById.values()) {
		addAssistantUsage(usageTotal, usage);
	}
	addAssistantUsage(usageTotal, acc.summarizationUsage);
	subtractAssistantUsage(usageTotal, acc.attributedChildUsage);
	const header = acc.header;
	const cwd = typeof header.cwd === "string" ? header.cwd : "";
	const parentSessionPath = header.parentSession;
	const rlmDepth = resolveSessionRlmDepth(header, filePath);
	const modified = getSessionModifiedDateFromLastActivity(acc.lastActivityTime, header, stats.mtime);

	return {
		path: filePath,
		id: header.id,
		cwd,
		name: acc.name,
		state: acc.state,
		model: acc.model,
		parentSessionPath,
		rlmDepth,
		created: new Date(header.timestamp),
		modified,
		messageCount: acc.messageCount,
		firstMessage: acc.firstMessage || "(no messages)",
		allMessagesText: acc.allMessagesText,
		agentStatus: acc.agentStatus,
		usage: sessionUsageSummaryFrom(usageTotal),
	};
}

export type SessionListProgress = (loaded: number, total: number) => void;
export type SessionListItem = (session: SessionInfo) => void;

export interface SessionListCallbacks {
	onProgress?: SessionListProgress;
	onSession?: SessionListItem;
}

async function listSessionsFromDir(
	dir: string,
	callbacks?: SessionListCallbacks,
	progressOffset = 0,
	progressTotal?: number,
): Promise<SessionInfo[]> {
	const sessions: SessionInfo[] = [];
	if (!existsSync(dir)) {
		for (const key of sessionScanStates.keys()) {
			if (dirname(key) === dir) dropSessionScanState(key);
		}
		return sessions;
	}

	try {
		if (isSessionArchivePath(dir)) return sessions;
		const dirEntries = await readdir(dir);
		const files = dirEntries.filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
		const total = progressTotal ?? files.length;

		const present = new Set(files);
		for (const key of sessionScanStates.keys()) {
			if (dirname(key) === dir && !present.has(key)) {
				dropSessionScanState(key);
			}
		}

		let loaded = 0;
		for (const file of files) {
			const info = await readSessionInfo(file);
			loaded++;
			callbacks?.onProgress?.(progressOffset + loaded, total);
			if (info) {
				sessions.push(info);
				callbacks?.onSession?.(info);
			}
		}
	} catch {
		// Return no sessions when the directory cannot be read.
	}

	return sessions;
}

export class SessionManager {
	private sessionId: string = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	private cwd: string;
	private persist: boolean;
	private flushed: boolean = false;
	// Flip-once cache for the no-assistant guard in _persist: true from the first
	// assistant message on. Refreshed on every fileEntries reassignment; hot
	// appends only ever set it to true, keeping _persist O(1).
	private hasAssistantEntry = false;
	private fileEntries: FileEntry[] = [];
	private byId: Map<string, SessionEntry> = new Map();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private leafId: string | null = null;
	// Cache of the live leaf's branch path, so the per-turn compaction check and the
	// context-usage state build get an O(1) lookup instead of a leaf-to-root walk.
	// Appends extend the cached array in place; every other leafId write drops the
	// cache. The array is handed out as-is, so callers must treat it as read-only
	// and must not hold it across an append.
	private leafBranchCache: { leafId: string | null; entries: SessionEntry[] } | null = null;
	private persistListeners = new Set<SessionPersistListener>();
	private persistedEntryIds = new Set<string>();
	private storageGeneration?: string;
	private storageWriteError?: Error;
	private logicalBranchCache?: { leafId: string | null; key: string; parents: Map<string, string | null> };
	private parentEvidenceCache?: { key: string; manager: SessionManager };

	private _generation(): string | undefined {
		if (!this.sessionFile || !existsSync(this.sessionFile)) return undefined;
		const stat = statSync(this.sessionFile);
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
	}

	private constructor(
		cwd: string,
		sessionDir: string,
		sessionFile: string | undefined,
		persist: boolean,
		preloadedEntries?: FileEntry[],
	) {
		if (persist && sessionDir) requireActiveSessionPath(sessionDir);
		this.cwd = cwd;
		this.sessionDir = sessionDir;
		this.persist = persist;
		if (persist && sessionDir && !existsSync(sessionDir)) {
			mkdirSync(sessionDir, { recursive: true });
		}

		if (sessionFile) {
			this.setSessionFile(sessionFile, preloadedEntries);
		} else {
			this.newSession();
		}
	}

	/**
	 * Switch to a different session file (used for resume and branching).
	 * preloadedEntries must be loadEntriesFromFile(sessionFile) for the same path; it
	 * lets the async daemon path skip the synchronous re-read.
	 */
	setSessionFile(sessionFile: string, preloadedEntries?: FileEntry[]): void {
		requireNormalSessionPath(sessionFile);
		const resolvedFile = resolve(sessionFile);
		let loaded = preloadedEntries;
		if (existsSync(resolvedFile)) {
			if (this.persist && loaded === undefined) repairJsonlDamage(resolvedFile);
			loaded ??= loadEntriesFromFile(resolvedFile);
			if (this.persist && loaded.length === 0) assertNothingToLose(resolvedFile);
			if (loaded[0]?.type === "session") validateRotationEntries(loaded[0], loaded.slice(1) as SessionEntry[]);
		}
		this.persistedEntryIds.clear();
		this.logicalBranchCache = undefined;
		this.parentEvidenceCache = undefined;
		this.storageWriteError = undefined;
		this.sessionFile = resolvedFile;
		if (loaded !== undefined) {
			this.fileEntries = loaded;
			this._refreshHasAssistantEntry();

			// Start fresh in a file with no contents, to avoid appending messages
			// without a session header (which breaks the session)
			if (this.fileEntries.length === 0) {
				const explicitPath = this.sessionFile;
				this.newSession();
				this.sessionFile = explicitPath;
				this._rewriteFile();
				this.flushed = true;
				return;
			}

			const header = this.fileEntries.find((e) => e.type === "session") as SessionHeader | undefined;
			this.sessionId = header?.id ?? createSessionId();

			let shouldRewrite = migrateToCurrentVersion(this.fileEntries);
			if (header?.parentSession && !isValidRlmDepth(header.rlmDepth)) {
				header.rlmDepth = resolveSessionRlmDepth(header, this.sessionFile);
				shouldRewrite = true;
			}
			if (shouldRewrite) {
				this._rewriteFile();
			}

			this._buildIndex();
			this.persistedEntryIds = new Set(this.getEntries().map((entry) => entry.id));
			this.storageGeneration = this._generation();
			this.flushed = true;
		} else {
			const explicitPath = this.sessionFile;
			this.newSession();
			this.sessionFile = explicitPath; // preserve explicit path from --resume selector
		}
	}

	newSession(options?: NewSessionOptions): string | undefined {
		let sessionId = options?.id ?? createSessionId();
		let sessionFile: string | undefined;
		const hasExplicitRlmDepth = options !== undefined && Object.hasOwn(options, "rlmDepth");
		let parentHeader: Partial<SessionHeader> | undefined;
		if (options?.parentSession && !hasExplicitRlmDepth) {
			try {
				parentHeader = readSessionHeader(options.parentSession);
			} catch {
				// Unavailable parent metadata leaves the child depth unknown.
			}
		}
		if (this.persist) {
			if (options?.id) {
				sessionFile = getSessionFilePath(this.getSessionDir(), sessionId);
				if (existsSync(sessionFile)) {
					throw new Error(`Session file already exists for id "${sessionId}": ${sessionFile}`);
				}
			} else {
				const target = createUniqueSessionFileTarget(this.getSessionDir());
				sessionId = target.sessionId;
				sessionFile = target.sessionFile;
			}
		}

		this.sessionId = sessionId;
		const timestamp = new Date().toISOString();
		const git = this.persist ? (captureGitContext(this.cwd) ?? undefined) : undefined;
		const rlmDepth = hasExplicitRlmDepth
			? options?.rlmDepth
			: options?.parentSession
				? deriveChildRlmDepth(parentHeader)
				: rootRlmDepthFromEnv();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: options?.parentSession,
			rlmDepth,
			git,
		};
		this.fileEntries = [header];
		this.storageGeneration = undefined;
		this.storageWriteError = undefined;
		this.logicalBranchCache = undefined;
		this.parentEvidenceCache = undefined;
		this.persistedEntryIds.clear();
		this.hasAssistantEntry = false;
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		this.leafBranchCache = null;
		this.flushed = false;

		if (this.persist) {
			this.sessionFile = sessionFile;
		}
		return this.sessionFile;
	}

	// Cold-path recompute of the flip-once has-assistant cache. Hot appends keep
	// it O(1) in _appendEntry; every fileEntries reassignment (open, branch,
	// rollback) refreshes it here.
	private _refreshHasAssistantEntry(): void {
		this.hasAssistantEntry =
			this.fileEntries.some((e) => e.type === "message" && e.message.role === "assistant") ||
			rotationAssistants(this.getHeader()).length > 0;
	}

	private _buildIndex(): void {
		if (rotationOf(this.getHeader())) entryIndex(this.getEntries());
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		this.leafBranchCache = null;
		for (const entry of this.fileEntries) {
			if (entry.type === "session") continue;
			this.byId.set(entry.id, entry);
			this.leafId = entry.id;
			if (entry.type === "label") {
				if (entry.label) {
					this.labelsById.set(entry.targetId, entry.label);
					this.labelTimestampsById.set(entry.targetId, entry.timestamp);
				} else {
					this.labelsById.delete(entry.targetId);
					this.labelTimestampsById.delete(entry.targetId);
				}
			}
		}
	}

	private _rewriteFile(): void {
		if (!this.persist || !this.sessionFile) return;
		if (this.storageWriteError) throw this.storageWriteError;
		requireNormalSessionPath(this.sessionFile);
		const content = serializeSessionEntries(this.fileEntries);
		const targetPath = realpathIfPresentSync(this.sessionFile);
		const directory = dirname(targetPath);
		mkdirSync(directory, { recursive: true });
		const metadata = statMetadataIfPresent(targetPath);
		writeFileAtomicSync(targetPath, content, {
			...(metadata === undefined ? {} : { mode: metadata.mode }),
			beforeRename: (tempPath) => {
				if (metadata !== undefined) chownSync(tempPath, metadata.uid, metadata.gid);
			},
		});
		this.persistedEntryIds = new Set(this.getEntries().map((entry) => entry.id));
		this._notifyPersistListeners();
	}

	/** Runs after the rows are in the file, so a failure here must not look like a refused save. */
	private _notifyPersistListeners(): void {
		try {
			this.storageGeneration = this._generation();
		} catch (error) {
			throw new LeftoverRowError(error);
		}
		if (!this.sessionFile) {
			return;
		}
		for (const listener of this.persistListeners) {
			try {
				listener(this.sessionFile);
			} catch {
				// Persistence observers must not break session writes.
			}
		}
	}

	onPersist(listener: SessionPersistListener): () => void {
		this.persistListeners.add(listener);
		return () => {
			this.persistListeners.delete(listener);
		};
	}

	isPersisted(): boolean {
		return this.persist;
	}

	/** Whether the next persisted entry rewrites the file, also persisting earlier buffered entries. */
	rewritesOnNextPersist(): boolean {
		return !this.flushed || !this.hasAssistantEntry;
	}

	/** A successful append, rewrite or file load covered this entry, not merely another entry. */
	isEntryPersisted(entryId: string): boolean {
		return this.persistedEntryIds.has(entryId);
	}

	getCwd(): string {
		return this.cwd;
	}

	getSessionDir(): string {
		return this.sessionDir;
	}

	getSessionId(): string {
		return this.sessionId;
	}

	getSessionFile(): string | undefined {
		return this.sessionFile;
	}

	materializeSessionFile(sessionDir?: string): string {
		if (this.sessionFile) {
			return this.sessionFile;
		}
		const dir = sessionDir ?? (this.sessionDir || getDefaultSessionDir(this.cwd));
		requireActiveSessionPath(dir);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		const previousHeader = this.getHeader();
		const target = createUniqueSessionFileTarget(dir);
		this.sessionDir = dir;
		this.sessionId = target.sessionId;
		this.sessionFile = target.sessionFile;
		this.persist = true;
		const timestamp = new Date().toISOString();
		const git = captureGitContext(this.cwd) ?? undefined;
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: previousHeader?.parentSession,
			rlmDepth: resolveSessionRlmDepth(previousHeader ?? {}, target.sessionFile),
			git,
		};
		this.fileEntries = [header, ...this.getEntries()];
		this._refreshHasAssistantEntry();
		this._rewriteFile();
		this.flushed = true;
		return this.sessionFile;
	}

	getSessionArtifactDir(): string | undefined {
		return this.persist ? getSessionArtifactPath(this.sessionDir, this.sessionId) : undefined;
	}

	/**
	 * Force-write all in-memory entries to the session file immediately.
	 * This bypasses the no-assistant guard in {@link _persist} so that
	 * pre-model entries (session header, goal state, settings changes)
	 * are durable on disk before the first assistant response.
	 * No-op for in-memory (non-persisted) sessions.
	 */
	flushNow(): void {
		if (!this.persist || !this.sessionFile) return;
		if (this.flushed && existsSync(this.sessionFile)) return;
		this._rewriteFile();
		this.flushed = true;
	}

	_persist(entry: SessionEntry): void {
		if (!this.persist || !this.sessionFile) return;
		if (this.storageWriteError) throw this.storageWriteError;
		requireActiveSessionPath(this.sessionFile);

		const shouldPersistWithoutAssistant = entry.type === "session_state" || entry.type === "session_info";
		if (!this.hasAssistantEntry && !shouldPersistWithoutAssistant) {
			this.flushed = false;
			return;
		}

		// The existsSync check is what lets the next append recover from the session
		// file being deleted underneath a live session: without it an append
		// would recreate a headerless stub (pinned by session-state.test.ts's
		// "rewrites the full session if the session file disappears after flushing").
		if (!this.flushed || !existsSync(this.sessionFile)) {
			this._rewriteFile();
			this.flushed = true;
		} else {
			mkdirSync(dirname(this.sessionFile), { recursive: true });
			appendRowSync(this.sessionFile, entry);
			this.persistedEntryIds.add(entry.id);
			this._notifyPersistListeners();
		}
	}

	private _newEntryId(): string {
		const rotation = rotationOf(this.getHeader());
		return generateId(this.byId, rotation?.segment ?? 0);
	}

	private appendEntrySeed(): AppendEntrySeed {
		return {
			leafId: this.leafId,
			newId: () => this._newEntryId(),
			timestamp: new Date().toISOString(),
		};
	}

	private _appendEntry(entry: SessionEntry): void {
		this.fileEntries.push(entry);
		if (entry.type === "message" && entry.message.role === "assistant") {
			this.hasAssistantEntry = true;
		}
		const previousLeafId = this.leafId;
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
		try {
			this._persist(entry);
		} catch (error) {
			// A later row must not name a refused row as its parent, or a reopen loses the branch before it.
			// A message stays, because its turn goes on. So does any row that the next save writes with the whole file.
			const isMessage = entry.type === "message" || entry.type === "custom_message";
			if (!isMessage && this.flushed && existsSync(this.sessionFile!)) this._undoAppendInMemory(previousLeafId);
			throw error;
		}
		// After _persist: a throwing persist can undo the append, and the cache must
		// not grow past a leaf that never survived it.
		this._extendLeafBranchCache(entry);
	}

	// Appends only ever extend the live branch path, so the leaf branch cache grows
	// in place. Anything other than a straight append off the cached leaf drops it.
	private _extendLeafBranchCache(entry: SessionEntry): void {
		const cache = this.leafBranchCache;
		if (cache && cache.leafId === entry.parentId) {
			cache.leafId = entry.id;
			cache.entries.push(entry);
		} else {
			this.leafBranchCache = null;
		}
	}

	appendMessage(message: Message | CustomMessage | BashExecutionMessage): string {
		const entry: SessionMessageEntry = {
			type: "message",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			message,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	appendThinkingLevelChange(thinkingLevel: string): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			thinkingLevel,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	appendServiceTierChange(serviceTier: ServiceTier): string {
		const entry: ServiceTierChangeEntry = {
			type: "service_tier_change",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			serviceTier,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	appendModelChange(provider: string, modelId: string): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			provider,
			modelId,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	appendCompaction<T = unknown>(
		summary: string,
		firstKeptEntryId: string,
		tokensBefore: number,
		details?: T,
		fromHook?: boolean,
		customInstructions?: string,
		usage?: Usage,
		harnessDigest?: string,
		harnessStateFingerprint?: string,
	): string {
		const entry: CompactionEntry<T> = {
			type: "compaction",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			summary,
			firstKeptEntryId,
			tokensBefore,
			details,
			fromHook,
			customInstructions,
			usage,
			harnessDigest,
			harnessStateFingerprint,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	appendCustomEntry(customType: string, data?: unknown): string {
		return this._appendCustomEntry(customType, data, this._newEntryId());
	}

	private _appendCustomEntry(customType: string, data: unknown, id: string): string {
		const entry: CustomEntry = {
			type: "custom",
			customType,
			data,
			id,
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	appendCustomEntryWithRollback(customType: string, data?: unknown): string {
		return this._appendEntryWithRollback(() => this.appendCustomEntry(customType, data));
	}

	/** Persist a record referring to its exact immediate legacy successor. */
	appendPairedCustomEntries(customType: string, first: (secondId: string) => unknown, second: unknown): void {
		const firstId = this._newEntryId();
		let secondId = this._newEntryId();
		while (secondId === firstId) secondId = this._newEntryId();
		const written = this._appendEntryWithRollback(() =>
			this._appendCustomEntry(customType, first(secondId), firstId),
		);
		this.verifyLastPersistedEntry(written);
		this._appendEntryWithRollback(() => this._appendCustomEntry(customType, second, secondId));
		this.verifyLastPersistedEntry(secondId);
	}

	verifyLastPersistedEntry(entryId: string): void {
		const file = this.sessionFile;
		const entry = this.getLeafEntry();
		if (!file || entry?.id !== entryId || !this.isEntryPersisted(entryId)) {
			throw new Error("Goal work needs a writable saved session.");
		}
		const end = statSync(file).size;
		const bytes = Buffer.from(`${JSON.stringify(entry)}\n`);
		if (end < bytes.length || !readBytesSync(file, end - bytes.length, end).equals(bytes)) {
			throw new Error("The saved goal entry could not be verified.");
		}
	}

	appendChildUsageAttribution(
		targetId: string,
		childUsage: Usage,
		aggregateUsage: Usage,
		origin?: ChildUsageAttributionEntry["origin"],
	): string {
		const target =
			this.byId.get(targetId) ?? rotationAssistants(this.getHeader()).find((entry) => entry.id === targetId);
		if (target?.type !== "message" || target.message.role !== "assistant") {
			throw new Error(`Assistant message entry ${targetId} not found`);
		}

		const entry: ChildUsageAttributionEntry = {
			type: "child_usage_attributed",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			childUsage: cloneUsage(childUsage),
			aggregateUsage: cloneUsage(aggregateUsage),
			...(origin ? { origin } : {}),
		};
		const previousUsage = target.message.usage;
		target.message.usage = cloneUsage(aggregateUsage);
		try {
			this._appendEntry(entry);
		} catch (error) {
			// Without its row, nothing would subtract the child's share from the aggregate again.
			if (!this.byId.has(entry.id)) target.message.usage = previousUsage;
			throw error;
		}
		return entry.id;
	}

	appendSessionInfo(name: string): string {
		const entry = buildSessionInfoEntry(name, this.appendEntrySeed());
		this._appendEntry(entry);
		return entry.id;
	}

	appendSessionState(state: SessionState): string {
		const entry = buildSessionStateEntry(state, this.appendEntrySeed());
		this._appendEntry(entry);
		return entry.id;
	}

	/** Best effort: a refused row leaves memory again, and the file is not rewritten. */
	tryAppendSessionState(state: SessionState): void {
		const previousLeafId = this.leafId;
		try {
			this.appendSessionState(state);
		} catch {
			this._undoAppendInMemory(previousLeafId);
		}
	}

	getSessionName(): string | undefined {
		const entries = this.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type === "session_info") {
				return entry.name?.trim() || undefined;
			}
		}
		return undefined;
	}

	getSessionState(): SessionState | undefined {
		const entries = this.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type === "session_state") {
				const status = normalizeSessionStateStatus(entry.state?.status);
				if (status) {
					return { status };
				}
			}
		}
		return undefined;
	}

	/**
	 * True when the session holds user-meaningful persisted content, as opposed to
	 * only daemon-written bookkeeping (session_state, agent_status, git_state) or
	 * the default model/thinking entries every new session is created with. Used by
	 * the daemon discard guard to decide whether a message-less draft is safe to
	 * delete (that guard always also requires zero messages).
	 *
	 * createAgentSession opens a new session with an optional leading `model_change`
	 * followed by `thinking_level_change` and `service_tier_change`. That creation
	 * prefix is skipped; anything beyond it is user content.
	 */
	hasUserContent(): boolean {
		const contentEntries = this.getEntries().filter((entry) => CONTENT_ENTRY_TYPES.has(entry.type));
		let start = 0;
		if (contentEntries[start]?.type === "model_change") {
			start++;
		}
		if (contentEntries[start]?.type === "thinking_level_change") {
			start++;
		}
		if (contentEntries[start]?.type === "service_tier_change") {
			start++;
		}
		return contentEntries.length > start;
	}

	appendAgentStatus(status: AgentStatus): string {
		const entry: AgentStatusEntry = {
			type: "agent_status",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			status: {
				summary: status.summary,
				taskState: status.taskState,
				basedOnMessageCount: status.basedOnMessageCount,
			},
		};
		this._appendEntry(entry);
		return entry.id;
	}

	appendGitState(git: GitContext): string {
		const entry: GitStateEntry = {
			type: "git_state",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			git,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	recordGitStateIfChanged(): string | undefined {
		if (!this.persist) return undefined;
		const git = captureGitContext(this.cwd);
		if (!git) return undefined;
		const last = this.getActiveGitContext();
		if (last && gitContextsEqual(last, git)) return undefined;
		return this.appendGitState(git);
	}

	private getActiveGitContext(): GitContext | undefined {
		let current = this.leafId ? this.byId.get(this.leafId) : undefined;
		while (current) {
			if (current.type === "git_state") return current.git;
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		const header = this.fileEntries[0];
		return header?.type === "session" ? header.git : undefined;
	}

	getLatestAgentStatus(): AgentStatus | undefined {
		// Walk the current leaf to root so we only read status on the active branch,
		// not a sibling branch's status that happens to sit later in the file.
		let current = this.leafId ? this.byId.get(this.leafId) : undefined;
		while (current) {
			if (current.type === "agent_status") {
				return { ...current.status };
			}
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		return undefined;
	}

	appendCustomMessageEntry<T = unknown>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
	): string {
		const entry: CustomMessageEntry<T> = buildCustomMessageEntry(
			customType,
			content,
			display,
			details,
			this.appendEntrySeed(),
		);
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Append a custom message, undoing the append if persistence fails so a
	 * best-effort record never leaves an unsaved leaf for later entries.
	 */
	appendCustomMessageEntryWithRollback<T = unknown>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
	): string {
		return this._appendEntryWithRollback(() => this.appendCustomMessageEntry(customType, content, display, details));
	}

	/** The append indexes the entry before persisting it; undo exactly that. */
	private _undoAppendInMemory(previousLeafId: string | null): void {
		if (this.leafId === null || this.leafId === previousLeafId) return;
		const rolledBackId = this.leafId;
		this.byId.delete(rolledBackId);
		this.fileEntries.pop();
		this._refreshHasAssistantEntry();
		// A cache extended by the append is live, so drop the rolled-back entry from
		// the array a caller may already hold before invalidating the cache.
		const cache = this.leafBranchCache;
		if (cache && cache.entries[cache.entries.length - 1]?.id === rolledBackId) {
			cache.entries.pop();
		}
		this.leafId = previousLeafId;
		this.leafBranchCache = null;
	}

	private _appendEntryWithRollback(append: () => string): string {
		const previousLeafId = this.leafId;
		try {
			const entryId = append();
			this.flushNow();
			return entryId;
		} catch (error) {
			// Never change the file here: it can hold newer rows than memory, also rows that build on the refused one.
			this._undoAppendInMemory(previousLeafId);
			throw error;
		}
	}

	getLeafId(): string | null {
		return this.leafId;
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.leafId ? this.byId.get(this.leafId) : undefined;
	}

	getEntry(id: string): SessionEntry | undefined {
		const active = this.byId.get(id);
		if (active) return active;
		const entry = this._entryWithEvidence(id, evidenceOperation(), new Set());
		if (entry?.type !== "message" || entry.message.role !== "assistant") return entry;
		const accounting = rotationAssistants(this.getHeader()).find((row) => row.id === id);
		return accounting
			? { ...entry, message: { ...entry.message, usage: cloneUsage(accounting.message.usage) } }
			: entry;
	}

	private _archiveIdentity(operation: EvidenceOperation): { key: string; paths: readonly string[] } {
		const cached = operation.identities.get(this);
		if (cached) return cached;
		const rotation = rotationOf(this.getHeader());
		const paths = (rotation?.archives ?? []).map((ref) =>
			sessionArchivePath(this.sessionFile!, this.sessionId, ref.segment),
		);
		let key: string;
		try {
			key = paths
				.map((path) => {
					const s = statSync(path);
					return `${path}:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
				})
				.join("|");
		} catch (error) {
			throw new Error(
				`Committed session archive is unavailable for ${this.sessionFile}; restore its archive directory`,
				{ cause: error },
			);
		}
		const identity = { key, paths };
		operation.identities.set(this, identity);
		return identity;
	}

	private _archives(operation: EvidenceOperation): Map<string, SessionEntry> {
		const cached = operation.archives.get(this);
		if (cached) return cached;
		const { paths } = this._archiveIdentity(operation);
		const index = SessionManager._indexArchives(this.getHeader(), this.byId, this.sessionFile, paths);
		operation.archives.set(this, index);
		return index;
	}

	private static _indexArchives(
		activeHeader: SessionHeader | null,
		active: ReadonlyMap<string, SessionEntry>,
		activePath: string | undefined,
		paths: readonly string[],
	): Map<string, SessionEntry> {
		const index = new Map<string, SessionEntry>();
		if (!paths.length) return index;
		const rotation = rotationOf(activeHeader)!;
		const attributions = new Map<string, Usage>();
		for (const entry of active.values())
			if (entry.type === "child_usage_attributed") attributions.set(entry.targetId, entry.aggregateUsage);
		const history = activeHeader?.previousSessionPaths ?? [];
		const locations =
			Array.isArray(history) && history.length && activePath ? [...history, canonicalStoragePath(activePath)] : [];
		const validHistory =
			locations.length > 0 &&
			new Set(history).size === history.length &&
			locations.every(
				(path, i) =>
					typeof path === "string" &&
					resolve(path) === path &&
					(i === locations.length - 1 || sessionArchiveOwnerId(path) === activeHeader?.id) &&
					(i === 0 || dirname(path) !== dirname(locations[i - 1])),
			);
		let previousMoves = -1;
		let previousGitParents = new Map<string, string | null>();
		for (let i = 0; i <= paths.length; i++) {
			const path = paths[i];
			let header = activeHeader;
			let segment = active;
			if (path) {
				const ref = rotation.archives[i];
				const { entries } = readStoredSegment(path, { archive: ref });
				applyChildUsageAttributions(entries);
				header = entries[0] as SessionHeader;
				const archived = rotationOf(header);
				if (
					header.id !== activeHeader?.id ||
					(archived?.segment ?? 0) !== ref.segment ||
					!isDeepStrictEqual(archived?.archives ?? [], rotation.archives.slice(0, i))
				)
					throw new Error(`Foreign or inconsistent session archive lineage: ${path}`);
				segment = new Map((entries.slice(1) as SessionEntry[]).map((entry) => [entry.id, entry]));
			}
			const moves = validHistory ? moveHistoryLength(header, history) : -1;
			if (previousMoves >= 0 && moves > previousMoves) {
				for (const id of previousGitParents.keys()) if (segment.has(id)) previousGitParents.delete(id);
				if (previousGitParents.size) {
					for (const [id, entry] of index) {
						const parentId = parentWithoutDroppedGit(entry.parentId, previousGitParents);
						if (entry.parentId !== parentId) index.set(id, { ...entry, parentId });
					}
				}
			}
			previousMoves = moves;
			previousGitParents = new Map();
			const restart = restartOf(header);
			for (const entry of segment.values()) {
				const parentId = originalParent(entry, restart);
				const previous = index.get(entry.id);
				if (
					previous &&
					(previous.parentId !== parentId || !SessionManager._sameLogicalEntry(previous, entry, attributions))
				)
					throw new Error(
						path
							? `Conflicting archived session ancestry or entry: ${entry.id}`
							: `Conflicting active/archive session entry: ${entry.id}`,
					);
				if (!path) continue;
				if (moves >= 0 && isDroppedOnMove(entry)) previousGitParents.set(entry.id, parentId);
				index.set(entry.id, parentId === entry.parentId ? entry : { ...entry, parentId });
			}
		}
		return index;
	}

	private static _sameLogicalEntry(
		a: SessionEntry,
		b: SessionEntry,
		attributions: ReadonlyMap<string, Usage>,
	): boolean {
		const normalized = (entry: SessionEntry): SessionEntry => {
			let value = { ...entry, parentId: null };
			if (entry.type === "message" && entry.message.role === "assistant") {
				const usage = attributions.get(entry.id) ?? entry.message.usage;
				value = { ...entry, parentId: null, message: { ...entry.message, usage } };
			}
			return value;
		};
		return isDeepStrictEqual(normalized(a), normalized(b));
	}

	private _parentEvidence(operation: EvidenceOperation): SessionManager {
		const existing = operation.parents.get(this);
		if (existing) return existing;
		const header = this.getHeader();
		const parent = rotationOf(header)?.parent;
		if (!parent || !header?.parentSession || !this.sessionFile)
			throw new Error("Missing inherited session archive boundary");
		let path = canonicalStoragePath(resolve(dirname(this.sessionFile), header.parentSession));
		const visited = new Set<string>();
		while (!existsSync(path)) {
			requireActiveSessionPath(path);
			if (visited.has(path)) throw new Error(`Cyclic parent session relocation: ${path}`);
			visited.add(path);
			const redirect = `${path}.relocated`;
			if (!existsSync(redirect)) break;
			if (canonicalStoragePath(redirect) !== redirect || !lstatSync(redirect).isFile())
				throw new Error(`Unsafe parent session relocation: ${redirect}`);
			const record: unknown = JSON.parse(readFileSync(redirect, "utf8"));
			if (
				!record ||
				typeof record !== "object" ||
				!("version" in record) ||
				record.version !== 1 ||
				!("sessionId" in record) ||
				record.sessionId !== parent.sessionId ||
				!("target" in record) ||
				typeof record.target !== "string" ||
				resolve(record.target) !== record.target ||
				canonicalStoragePath(record.target) !== record.target
			)
				throw new Error(`Invalid parent session relocation: ${redirect}`);
			path = record.target;
		}
		requireActiveSessionPath(path);
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(path);
		} catch (error) {
			throw new Error(
				`Parent session evidence is unavailable: ${path}; its permanent deletion removes inherited archive access`,
				{ cause: error },
			);
		}
		const key = `${path}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
		if (this.parentEvidenceCache?.key === key) {
			operation.parents.set(this, this.parentEvidenceCache.manager);
			return this.parentEvidenceCache.manager;
		}
		const { entries } = readStoredSegment(path);
		const source = entries[0] as SessionHeader;
		if (
			source.id !== parent.sessionId ||
			(rotationOf(source)?.segment ?? 0) < parent.segment ||
			[...visited].some((old) => !source.previousSessionPaths?.includes(old))
		) {
			throw new Error(`Parent session evidence identity differs: ${path}`);
		}
		const manager = new SessionManager(source.cwd, dirname(path), path, false, entries);
		this.parentEvidenceCache = { key, manager };
		operation.parents.set(this, manager);
		return manager;
	}

	private _entryWithEvidence(
		id: string,
		operation: EvidenceOperation,
		lineage: Set<string>,
	): SessionEntry | undefined {
		const active = this.byId.get(id);
		if (active) return active;
		const archived = this._archives(operation).get(id);
		if (archived) return archived;
		const rotation = rotationOf(this.getHeader());
		if (!rotation?.parent) return undefined;
		const path = canonicalStoragePath(this.sessionFile!);
		if (lineage.has(path)) throw new Error(`Cyclic inherited session archive lineage: ${path}`);
		const next = new Set(lineage).add(path);
		const parent = this._parentEvidence(operation);
		if (!parent._logicalBranch(rotation.parent.leafId, operation, next).has(id)) return undefined;
		return parent._entryWithEvidence(id, operation, next);
	}

	private _evidenceGeneration(operation: EvidenceOperation, lineage: Set<string>): string {
		const cached = operation.generations.get(this);
		if (cached !== undefined) return cached;
		const path = this.sessionFile ? canonicalStoragePath(this.sessionFile) : "memory";
		if (lineage.has(path)) throw new Error(`Cyclic inherited session archive lineage: ${path}`);
		const rotation = rotationOf(this.getHeader());
		const parentKey = rotation?.parent
			? this._parentEvidence(operation)._evidenceGeneration(operation, new Set(lineage).add(path))
			: "";
		const key = `${this.storageGeneration}:${this.fileEntries.length}:${this._archiveIdentity(operation).key}:${parentKey}`;
		operation.generations.set(this, key);
		return key;
	}

	private _logicalBranch(
		leafId: string | null,
		operation = evidenceOperation(),
		lineage = new Set<string>(),
	): Map<string, string | null> {
		const key = this._evidenceGeneration(operation, lineage);
		const cached = this.logicalBranchCache;
		if (cached?.leafId === leafId && cached.key === key) return cached.parents;
		const parents = new Map<string, string | null>();
		const restart = restartOf(this.getHeader());
		let id = leafId;
		while (id !== null) {
			if (parents.has(id)) throw new Error(`Cyclic logical session ancestry at ${id}`);
			const entry = this._entryWithEvidence(id, operation, lineage);
			if (!entry) throw new Error(`Session ancestry entry is missing: ${id}`);
			let parentId = originalParent(entry, restart);
			const inherited = rotationOf(this.getHeader())?.parent;
			if (inherited && !this.byId.has(id) && !this._archives(operation).has(id)) {
				// Inherited active control entries use their owner's restart cuts, not this fork's.
				const sourceParents = this._parentEvidence(operation)._logicalBranch(
					inherited.leafId,
					operation,
					new Set(lineage).add(canonicalStoragePath(this.sessionFile!)),
				);
				parentId = sourceParents.get(id)!;
			}
			parents.set(id, parentId);
			id = parentId;
		}
		for (const entry of this.getBranch(leafId ?? undefined))
			if (!parents.has(entry.id)) parents.set(entry.id, entry.parentId);
		this.logicalBranchCache = { leafId, key, parents };
		return parents;
	}

	isEntryOnBranch(id: string): boolean {
		if (this.byId.has(id)) return this.getBranch().some((entry) => entry.id === id);
		const logical = this._logicalBranch(this.leafId);
		return logical.has(id);
	}

	/** Remove only this transcript's recognizable atomic temps from dead processes, under its runtime lease. */
	cleanupRotationTemps(agentDir = getDefaultAgentDir()): void {
		try {
			if (!this.sessionFile || !ownsSessionLease(this, this.sessionFile, agentDir)) return;
			const rotation = rotationOf(this.getHeader());
			if (sessionArchiveOwnerId(canonicalStoragePath(this.sessionFile)) !== this.sessionId) return;
			const archiveRoot = dirname(sessionArchivePath(this.sessionFile, this.sessionId, rotation?.segment ?? 0));
			if (!rotation && !existsSync(archiveRoot)) return;
			const destinations = [canonicalStoragePath(this.sessionFile)];
			if (rotation) {
				for (const segment of [...rotation.archives.map((ref) => ref.segment), rotation.segment]) {
					destinations.push(sessionArchivePath(this.sessionFile, this.sessionId, segment));
				}
			} else {
				destinations.push(sessionArchivePath(this.sessionFile, this.sessionId, 0));
			}
			for (const destination of destinations) {
				if (!existsSync(dirname(destination))) continue;
				const prefix = `${basename(destination)}.`;
				for (const entry of readdirSync(dirname(destination), { withFileTypes: true })) {
					if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
					const suffix = entry.name.slice(prefix.length).split(".");
					if (
						suffix.length !== 3 ||
						!/^[1-9][0-9]*$/.test(suffix[0]) ||
						!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(suffix[1]) ||
						suffix[2] !== "tmp"
					)
						continue;
					const pid = Number(suffix[0]);
					if (Number.isSafeInteger(pid) && !isProcessAlive(pid)) rmSync(join(dirname(destination), entry.name));
				}
			}
		} catch (error) {
			console.error(
				`Session rotation temp cleanup skipped: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/** Called only at the shared successful-compaction boundary; all manager persistence is synchronous. */
	rotateAfterCompaction(
		compactionId: string,
		agentDir = getDefaultAgentDir(),
		pendingChildUsageParents = 0,
	): SessionRotationResult {
		if (!this.persist || !this.sessionFile || !existsSync(this.sessionFile)) return { status: "skipped" };
		let step = "eligibility";
		let candidate: FileEntry[] | undefined;
		let nextSegment: number | undefined;
		try {
			const header = this.getHeader();
			const current = rotationOf(header);
			if (current?.compactionId === compactionId) return { status: "skipped" };
			const activeBytes = statSync(this.sessionFile).size;
			if (activeBytes <= SESSION_ROTATION_THRESHOLD_BYTES) return { status: "skipped" };
			if (!isRotatableSessionId(this.sessionId)) {
				const reason = "custom session ID is not a generated v4/v7 UUID; compaction is kept without rotation";
				console.error(`Session rotation skipped: ${reason}`);
				return { status: "skipped", reason };
			}
			if (sessionArchiveOwnerId(canonicalStoragePath(this.sessionFile)) !== this.sessionId) {
				const reason = "transcript filename is not the archive owner; compaction is kept without rotation";
				console.error(`Session rotation skipped: ${reason}`);
				return { status: "skipped", reason };
			}
			if (pendingChildUsageParents > 0) {
				const reason = "child usage batch is pending persistence; rotation waits for its flush";
				console.error(`Session rotation skipped: ${reason}`);
				return { status: "skipped", reason };
			}
			nextSegment = (current?.segment ?? 0) + 1;
			step = "lease";
			if (!ownsSessionLease(this, this.sessionFile, agentDir)) {
				const reason = "exclusive canonical writer lease is not held by this runtime";
				console.error(`Session rotation skipped: ${reason}`);
				return { status: "skipped", reason };
			}
			step = "snapshot";
			if (!header || this.storageGeneration !== this._generation())
				throw new Error("Active session generation changed; reopen before rotation");
			const compaction = this.byId.get(compactionId);
			if (compaction?.type !== "compaction" || !this.isEntryPersisted(compactionId))
				throw new Error("Successful compaction is not persisted");
			const branch = this.getBranch();
			const boundary = branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
			if (boundary < 0 || !branch.includes(compaction))
				throw new Error("Compaction keep boundary is not on the active branch");
			const kept = new Set(branch.slice(boundary).map((entry) => entry.id));
			const retain = (entry: FileEntry) => entry.type !== "message" || kept.has(entry.id);
			const minimumRemovableBytes = activeBytes * SESSION_ROTATION_MIN_REMOVABLE_FRACTION;
			let removableBytes = 0;
			for (const entry of this.fileEntries) {
				if (retain(entry)) continue;
				removableBytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
				if (removableBytes >= minimumRemovableBytes) break;
			}
			if (removableBytes < minimumRemovableBytes) {
				return {
					status: "skipped",
					reason: `less than ${SESSION_ROTATION_MIN_REMOVABLE_FRACTION * 100}% of the active log would move to the archive`,
				};
			}
			if (current?.archives.length) this._archives(evidenceOperation());
			const {
				entries: persisted,
				digest,
				headerBytes,
			} = readStoredSegment(this.sessionFile, {
				activeId: this.sessionId,
			});
			applyChildUsageAttributions(persisted);
			assertSessionHeaderBound(header);
			validateRotationEntries(header, this.getEntries());
			if (
				!sameSerializedRows(persisted, this.fileEntries) ||
				!isDeepStrictEqual(restartOf(persisted[0] as SessionHeader)?.lines ?? [], restartOf(header)?.lines ?? [])
			)
				throw new Error("Active session entries changed; reopen before rotation");
			const supported = new Set([
				...CONTENT_ENTRY_TYPES,
				"session_state",
				"agent_status",
				"git_state",
				"child_usage_attributed",
			]);
			const originalParents: Record<string, string | null> = Object.create(null);

			const entries = this.getEntries();
			entryIndex(entries);
			for (const entry of entries) {
				if (!supported.has(entry.type))
					throw new Error(`Unknown top-level session entry type; retained unchanged without rotation`);
			}
			const retained = entries.filter(retain);
			const retainedIds = new Set(retained.map((entry) => entry.id));
			const activeIndex = new Map(entries.map((entry) => [entry.id, entry]));
			const nearest = (parentId: string | null): string | null => {
				let id = parentId;
				while (id !== null && !retainedIds.has(id)) id = activeIndex.get(id)?.parentId ?? null;
				return id;
			};
			let replacement = retained.map((entry) => ({ ...entry, parentId: nearest(entry.parentId) }));
			let model: SessionModelRef | null = null;
			let retainedModel: SessionModelRef | null = null;
			for (const entry of branch.slice(0, boundary)) {
				if (entry.type === "model_change")
					model = retainedModel = { provider: entry.provider, modelId: entry.modelId };
				if (entry.type === "message" && entry.message.role === "assistant")
					model = { provider: entry.message.provider, modelId: entry.message.model };
			}
			if (model && !isDeepStrictEqual(model, retainedModel)) {
				const position = replacement.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
				const first = replacement[position];
				const checkpoint: ModelChangeEntry = {
					type: "model_change",
					id: generateId(this.byId, nextSegment),
					parentId: first.parentId,
					timestamp: first.timestamp,
					provider: model.provider,
					modelId: model.modelId,
				};
				replacement[position] = { ...first, parentId: checkpoint.id };
				replacement = [...replacement.slice(0, position), checkpoint, ...replacement.slice(position)];
			}
			const previousRestart = restartOf(header);
			for (const entry of replacement) {
				const originalEntry = activeIndex.get(entry.id);
				if (!originalEntry) continue;
				const parent = originalParent(originalEntry, previousRestart);
				if (entry.parentId !== parent) originalParents[entry.id] = parent;
			}
			const assistants = new Map(rotationAssistants(header).map((entry) => [entry.id, entry]));
			let messageCount = current?.accounting.messageCount ?? 0;
			let firstMessage = previousRestart?.firstMessage ?? "";
			let lastActivityTime = current?.accounting.lastActivityTime;
			for (const entry of entries) {
				if (entry.type !== "message" || retainedIds.has(entry.id)) continue;
				messageCount++;
				lastActivityTime = updateLastActivityTime(lastActivityTime, entry);
				if (!firstMessage && entry.message.role === "user") firstMessage = rotationPreview(entry.message);
				if (entry.message.role === "assistant") {
					const { api, provider, model, stopReason, timestamp, usage } = entry.message;
					assistants.set(entry.id, {
						...entry,
						message: {
							role: "assistant",
							content: [],
							api,
							provider,
							model,
							stopReason,
							timestamp,
							usage: cloneUsage(usage),
						},
					});
				}
			}
			const archive: SessionArchiveRef = {
				segment: current?.segment ?? 0,
				...digest,
			};
			const rotation: SessionRotation = {
				version: 1,
				segment: nextSegment,
				archives: [...(current?.archives ?? []), archive],
				restart: { version: 1, count: 0, sha256: createHash("sha256").digest("hex") },
				compactionId,
				...(current?.parent ? { parent: current.parent } : {}),
				accounting: { messageCount, lastActivityTime },
			};
			const projected = projectAccounting(header, entries, assistants, originalParents);
			const replacementSegment = [
				withRotationRestart({ ...header, rotation }, { originalParents, accounting: projected, firstMessage }),
				...replacement,
			];
			const parser = new SessionEntriesParser(true);
			let replacementBytes = 0;
			for (const line of sessionLineBytes(replacementSegment)) {
				replacementBytes += line.length;
				parser.add(line.subarray(0, -1));
			}
			if (replacementBytes >= archive.bytes)
				throw new Error(`Retained session state cannot shrink the active file (${replacementBytes} bytes)`);
			candidate = validateStoredEntries(parser.finish());
			applyChildUsageAttributions(candidate);
			const { messages, ...context } = this.buildSessionContext();
			const { messages: nextMessages, ...nextContext } = buildSessionContext(
				candidate.slice(1) as SessionEntry[],
				this.leafId,
			);
			if (JSON.stringify(context) !== JSON.stringify(nextContext) || !sameSerializedRows(messages, nextMessages))
				throw new Error("Replacement context differs; rotation refused");
			const archivePath = sessionArchivePath(this.sessionFile, this.sessionId, archive.segment);
			const metadata = statMetadataIfPresent(this.sessionFile)!;
			step = "archive publication";
			// Another transcript with this session ID in this directory shares the archive path.
			assertSessionArchiveOwnerAvailable(this.sessionFile, this.sessionId);
			mkdirSync(dirname(archivePath), { recursive: true });
			writeFileAtomicSync(archivePath, readFileChunksSync(this.sessionFile), {
				mode: metadata.mode,
				fsync: true,
				fsyncDir: true,
				beforeRename: (temp) => {
					chownSync(temp, metadata.uid, metadata.gid);
					if (!sameDigest(digestChunks(readFileChunksSync(temp)), archive))
						throw new Error("Archive bytes differ before publication");
					if (existsSync(archivePath)) {
						const existing = digestChunks(readFileChunksSync(archivePath));
						const sameHeaderPrefix =
							existing.bytes >= headerBytes &&
							existing.bytes < archive.bytes &&
							sameDigest(existing, digestChunks(readFileChunksSync(temp, existing.bytes)));
						if (!sameDigest(existing, archive) && !sameHeaderPrefix)
							throw new Error(`Existing archive segment differs; publication refused: ${archivePath}`);
					}
				},
			});
			step = "active publication";
			const activePath = canonicalStoragePath(this.sessionFile);
			writeFileAtomicSync(activePath, sessionLineBytes(replacementSegment), {
				mode: metadata.mode,
				fsync: true,
				fsyncDir: true,
				beforeRename: (temp) => {
					chownSync(temp, metadata.uid, metadata.gid);
					if (!sameDigest(digestChunks(readFileChunksSync(activePath)), archive))
						throw new Error("Active generation changed before publication");
					if (!isDeepStrictEqual(finalizeLoadedEntries(readStoredSegment(temp).entries), candidate))
						throw new Error("Replacement validation differs");
				},
			});
			step = "index refresh";
			this._adoptPublishedSegment(candidate);
			return { status: "rotated", segment: nextSegment };
		} catch (error) {
			let committed = false;
			try {
				const rotation = rotationOf(readSessionHeader(this.sessionFile) as SessionHeader | undefined);
				committed =
					nextSegment !== undefined && rotation?.segment === nextSegment && rotation.compactionId === compactionId;
				if (committed)
					this._adoptPublishedSegment(finalizeLoadedEntries(readStoredSegment(this.sessionFile).entries));
			} catch (reconcileError) {
				if (committed)
					this.storageWriteError = new Error(
						"Rotation committed but indexes cannot be restored; stop writing and reopen",
						{ cause: reconcileError },
					);
			}
			const reason =
				error instanceof SyntaxError
					? "invalid stored JSON"
					: error instanceof Error
						? error.message
						: "unknown storage failure";
			const status = committed ? "committed-with-warning" : "failed";
			console.error(`Session rotation ${status} at ${step}: ${reason}`);
			return { status, step, reason };
		}
	}

	private _adoptPublishedSegment(entries: FileEntry[]): void {
		validateRotationEntries(entries[0] as SessionHeader, entries.slice(1) as SessionEntry[]);
		this.fileEntries = entries;
		this.logicalBranchCache = undefined;
		this._refreshHasAssistantEntry();
		this._buildIndex();
		this.persistedEntryIds = new Set(this.getEntries().map((entry) => entry.id));
		this.flushed = true;
		this._notifyPersistListeners();
	}

	getChildren(parentId: string): SessionEntry[] {
		const children: SessionEntry[] = [];
		for (const entry of this.byId.values()) {
			if (entry.parentId === parentId) {
				children.push(entry);
			}
		}
		return children;
	}

	getLabel(id: string): string | undefined {
		return this.labelsById.get(id);
	}

	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.byId.has(targetId)) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const entry: LabelEntry = {
			type: "label",
			id: this._newEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			label,
		};
		this._appendEntry(entry);
		if (label) {
			this.labelsById.set(targetId, label);
			this.labelTimestampsById.set(targetId, entry.timestamp);
		} else {
			this.labelsById.delete(targetId);
			this.labelTimestampsById.delete(targetId);
		}
		return entry.id;
	}

	/**
	 * Entries on the active branch, root to leaf. A leaf read returns the live
	 * leaf-branch cache: treat the result as read-only and do not hold it across
	 * appends.
	 */
	getBranch(fromId?: string): SessionEntry[] {
		// Leaf-path reads are the per-turn hot path (compaction checks, context
		// usage); a read for another entry walks the chain instead.
		const isLeafPath = fromId === undefined || fromId === this.leafId;
		if (isLeafPath && this.leafBranchCache?.leafId === this.leafId) {
			return this.leafBranchCache.entries;
		}
		// push+reverse, not unshift-per-entry: unshift is O(n), which makes this O(n^2) on long sessions.
		const path: SessionEntry[] = [];
		const startId = fromId ?? this.leafId;
		let current = startId ? this.byId.get(startId) : undefined;
		while (current) {
			path.push(current);
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		path.reverse();
		if (isLeafPath) {
			this.leafBranchCache = { leafId: this.leafId, entries: path };
		}
		return path;
	}

	buildSessionContext(): SessionContext {
		// Pass fileEntries directly rather than getEntries(): the resolved context
		// is computed from the leaf-to-root walk over byId (which already excludes
		// the header), so the entries argument is only a fallback for an undefined
		// leaf — never hit here since leafId is always set or null. Avoids an O(n)
		// array copy on every call (attach, get_session_context, agent init, ...).
		return buildSessionContext(this.fileEntries as SessionEntry[], this.leafId, this.byId);
	}

	getHeader(): SessionHeader | null {
		const h = this.fileEntries.find((e) => e.type === "session");
		return h ? (h as SessionHeader) : null;
	}

	getEntries(): SessionEntry[] {
		return this.fileEntries.filter((e): e is SessionEntry => e.type !== "session");
	}

	getFlatTree(): SessionTreeFlatNode[] {
		return this.getEntries().map((entry) => ({
			entry,
			label: this.labelsById.get(entry.id),
			labelTimestamp: this.labelTimestampsById.get(entry.id),
		}));
	}

	getTree(): SessionTreeNode[] {
		const entries = this.getFlatTree();
		const nodeMap = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		for (const flatNode of entries) {
			nodeMap.set(flatNode.entry.id, { ...flatNode, children: [] });
		}

		for (const flatNode of entries) {
			const entry = flatNode.entry;
			const node = nodeMap.get(entry.id)!;
			if (entry.parentId === null || entry.parentId === entry.id) {
				roots.push(node);
			} else {
				const parent = nodeMap.get(entry.parentId);
				if (parent) {
					parent.children.push(node);
				} else {
					roots.push(node);
				}
			}
		}

		// Sort children by timestamp (oldest first, newest at bottom)
		// Use iterative approach to avoid stack overflow on deep trees
		const stack: SessionTreeNode[] = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
			stack.push(...node.children);
		}

		return roots;
	}

	branch(branchFromId: string): void {
		if (!this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		this.leafId = branchFromId;
		this.leafBranchCache = null;
	}

	resetLeaf(): void {
		this.leafId = null;
		this.leafBranchCache = null;
	}

	branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		if (branchFromId !== null && !this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: this._newEntryId(),
			parentId: branchFromId,
			timestamp: new Date().toISOString(),
			fromId: branchFromId ?? "root",
			summary,
			details,
			fromHook,
			usage,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	private _forkRotation(
		leafId: string,
		copiedEntries: readonly SessionEntry[],
	): { rotation: SessionRotation; restart: RotationRestart; parentSession: string | undefined } | undefined {
		const header = this.getHeader()!;
		const source = rotationOf(header);
		if (!source || (!source.archives.length && !source.parent)) return undefined;
		const inheritedOnly = !source.archives.length && !!source.parent;
		const active = this.getBranch(leafId);
		const state = restartOf(header)!;
		const operation = evidenceOperation();
		const parents = inheritedOnly
			? new Map(active.map((entry) => [entry.id, originalParent(entry, state)]))
			: this._logicalBranch(leafId, operation);
		const copied = new Set(copiedEntries.map((entry) => entry.id));
		const dropped = new Set(
			this.getEntries()
				.filter((entry) => (entry.type === "git_state" || entry.type === "label") && !copied.has(entry.id))
				.map((entry) => entry.id),
		);
		while (!inheritedOnly && dropped.has(leafId)) {
			const parent = parents.get(leafId);
			if (!parent) return undefined;
			leafId = parent;
		}
		const assistants: AssistantSessionMessageEntry[] = inheritedOnly
			? [...rotationUsageEntries(header, active, this.getEntries())]
			: [];
		const accountedUsage = new Map(
			rotationAssistants(this.getHeader()).map((entry) => [entry.id, entry.message.usage]),
		);
		let messageCount = inheritedOnly ? source.accounting.messageCount : 0;
		let firstMessage = inheritedOnly ? state.firstMessage : "";
		let lastActivityTime = inheritedOnly ? source.accounting.lastActivityTime : undefined;
		for (const id of [...parents.keys()].reverse()) {
			const entry = this._entryWithEvidence(id, operation, new Set())!;
			if (entry.type !== "message") continue;
			if (!firstMessage && entry.message.role === "user") firstMessage = rotationPreview(entry.message);
			if (copied.has(id)) continue;
			messageCount++;
			lastActivityTime = updateLastActivityTime(lastActivityTime, entry);
			if (entry.message.role === "assistant") {
				const { api, provider, model, stopReason, timestamp, usage } = entry.message;
				assistants.push({
					...entry,
					message: {
						role: "assistant",
						content: [],
						api,
						provider,
						model,
						stopReason,
						timestamp,
						usage: cloneUsage(accountedUsage.get(entry.id) ?? usage),
					},
				});
			}
		}
		const originalParents: Record<string, string | null> = Object.create(null);
		for (const entry of copiedEntries) {
			let parent = parents.get(entry.id);
			while (parent !== undefined && parent !== null && dropped.has(parent)) parent = parents.get(parent);
			if (parent !== undefined && parent !== entry.parentId) originalParents[entry.id] = parent;
		}
		const accounting = projectAccounting(
			this.getHeader()!,
			this.getEntries(),
			new Map(assistants.map((entry) => [entry.id, entry])),
			originalParents,
			parents,
		);
		return {
			parentSession: inheritedOnly ? header.parentSession : this.sessionFile,
			rotation: inheritedOnly
				? source
				: {
						version: 1,
						segment: source.segment + 1,
						archives: [],
						restart: { version: 1, count: 0, sha256: createHash("sha256").digest("hex") },
						parent: { sessionId: this.sessionId, leafId, segment: source.segment },
						accounting: { messageCount, lastActivityTime },
					},
			restart: { originalParents, accounting, firstMessage },
		};
	}

	/** Classify active ancestry once, without loading archived conversation. */
	private _unrestorableContextIds(): Set<string> {
		const refused = new Set<string>();
		const state = restartOf(this.getHeader());
		if (!state) return refused;
		const children = new Map<string | null, SessionEntry[]>();
		for (const entry of this.getEntries()) {
			const parent = entry.parentId && this.byId.has(entry.parentId) ? entry.parentId : null;
			const siblings = children.get(parent) ?? [];
			siblings.push(entry);
			children.set(parent, siblings);
		}
		const depths = new Map<string, number>();
		const stack = (children.get(null) ?? []).map((entry) => ({ entry, cut: -1, boundary: -1, exit: false }));
		while (stack.length) {
			const frame = stack.pop()!;
			const { entry } = frame;
			if (frame.exit) {
				depths.delete(entry.id);
				continue;
			}
			const depth = depths.size;
			depths.set(entry.id, depth);
			const cut = Object.hasOwn(state.originalParents, entry.id) ? depth : frame.cut;
			const boundary = entry.type === "compaction" ? (depths.get(entry.firstKeptEntryId) ?? -1) : frame.boundary;
			if (cut > boundary) refused.add(entry.id);
			stack.push({ ...frame, exit: true });
			for (const child of children.get(entry.id) ?? []) stack.push({ entry: child, cut, boundary, exit: false });
		}
		return refused;
	}

	/** Refuse active targets whose shortened ancestry has no covering compaction. */
	assertRestorableContext(leafId: string): void {
		if (this._unrestorableContextIds().has(leafId))
			throw new Error(`Cannot restore entry ${leafId}: archived ancestry is not covered by a compaction`);
	}

	createBranchedSession(leafId: string): string | undefined {
		this.assertRestorableContext(leafId);
		const previousSessionFile = this.sessionFile;
		const path = this.getBranch(leafId);
		if (path.length === 0) {
			throw new Error(`Entry ${leafId} not found`);
		}

		let pathWithoutLabels = path.filter((e) => e.type !== "label");
		const sourceRotation = rotationOf(this.getHeader());
		if (sourceRotation?.archives.length || sourceRotation?.parent) {
			const copied = new Set(pathWithoutLabels.map((entry) => entry.id));
			pathWithoutLabels = pathWithoutLabels.map((entry) => {
				let parentId = entry.parentId;
				while (parentId !== null && !copied.has(parentId) && this.byId.has(parentId))
					parentId = this.byId.get(parentId)!.parentId;
				return parentId === entry.parentId ? entry : { ...entry, parentId };
			});
		}
		const forkRotation = this._forkRotation(leafId, pathWithoutLabels);

		const target = this.persist
			? createUniqueSessionFileTarget(this.getSessionDir())
			: { sessionId: createSessionId(), sessionFile: undefined };
		const newSessionId = target.sessionId;
		const timestamp = new Date().toISOString();
		const newSessionFile = target.sessionFile;

		let header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: this.persist ? (forkRotation?.parentSession ?? previousSessionFile) : undefined,
			rlmDepth: resolveSessionRlmDepth(this.getHeader() ?? {}, previousSessionFile ?? newSessionFile ?? ""),
			git: this.persist ? (captureGitContext(this.cwd) ?? undefined) : undefined,
			...(forkRotation ? { rotation: forkRotation.rotation } : {}),
		};

		if (forkRotation) header = withRotationRestart(header, forkRotation.restart);
		assertSessionHeaderBound(header);
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		const labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }> = [];
		for (const [targetId, label] of this.labelsById) {
			if (pathEntryIds.has(targetId)) {
				labelsToWrite.push({ targetId, label, timestamp: this.labelTimestampsById.get(targetId)! });
			}
		}

		if (this.persist) {
			const lastEntryId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
			let parentId = lastEntryId;
			const labelEntries: LabelEntry[] = [];
			for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
				const labelEntry: LabelEntry = {
					type: "label",
					id: generateId(new Set(pathEntryIds), forkRotation?.rotation.segment ?? 0),
					parentId,
					timestamp: labelTimestamp,
					targetId,
					label,
				};
				pathEntryIds.add(labelEntry.id);
				labelEntries.push(labelEntry);
				parentId = labelEntry.id;
			}

			this.persistedEntryIds.clear();
			this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
			this._refreshHasAssistantEntry();
			this.sessionId = newSessionId;
			this.sessionFile = newSessionFile;
			this._buildIndex();

			// Only write the file now if it contains an assistant message.
			// Otherwise defer to _persist(), which creates the file on the
			// first assistant response, matching the newSession() contract
			// and avoiding the duplicate-header bug when _persist()'s
			// no-assistant guard later resets flushed to false.
			if (this.hasAssistantEntry) {
				this._rewriteFile();
				this.flushed = true;
			} else {
				this.flushed = false;
			}

			return newSessionFile;
		}

		const labelEntries: LabelEntry[] = [];
		let parentId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
		for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(
					new Set([...pathEntryIds, ...labelEntries.map((e) => e.id)]),
					forkRotation?.rotation.segment ?? 0,
				),
				parentId,
				timestamp: labelTimestamp,
				targetId,
				label,
			};
			labelEntries.push(labelEntry);
			parentId = labelEntry.id;
		}
		this.persistedEntryIds.clear();
		this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
		this._refreshHasAssistantEntry();
		this.sessionId = newSessionId;
		this._buildIndex();
		return undefined;
	}

	static create(cwd: string, sessionDir?: string): SessionManager {
		const dir = sessionDir ?? getDefaultSessionDir(cwd);
		return new SessionManager(cwd, dir, undefined, true);
	}

	static open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager {
		requireNormalSessionPath(path);
		// Only the header's cwd is needed to construct the manager; the constructor
		// (setSessionFile) performs the full parse. Read just the first line here
		// instead of parsing the entire file a second time — that double parse is a
		// needless O(n) cost on open and is noticeable for long sessions.
		let cwd = cwdOverride;
		if (cwd === undefined) {
			let header: Partial<SessionHeader> | undefined;
			try {
				header = readSessionHeader(path);
			} catch {
				header = undefined;
			}
			// readSessionHeader only inspects the first physical line. If that isn't a
			// valid session header (e.g. a leading blank/whitespace or malformed line),
			// fall back to the full loader, which trims and skips such lines exactly
			// like setSessionFile does — so this.cwd stays consistent with the header
			// the session is actually loaded with. This slow path is rare.
			if (header?.type !== "session" || typeof header.id !== "string") {
				header = loadEntriesFromFile(path).find((e) => e.type === "session") as SessionHeader | undefined;
			}
			cwd = header?.cwd;
		}
		const dir = sessionDir ?? resolve(path, "..");
		return new SessionManager(cwd ?? process.cwd(), dir, path, true);
	}

	static async openAsync(path: string, sessionDir?: string, cwdOverride?: string): Promise<SessionManager> {
		requireNormalSessionPath(path);
		if (!existsSync(path)) {
			return SessionManager.open(path, sessionDir, cwdOverride);
		}
		repairJsonlDamage(path);
		const entries = await loadEntriesFromFileAsync(path);
		if (entries.length === 0) {
			return SessionManager.open(path, sessionDir, cwdOverride);
		}
		const cwd = cwdOverride ?? (entries[0] as SessionHeader).cwd;
		const dir = sessionDir ?? resolve(path, "..");
		return new SessionManager(cwd ?? process.cwd(), dir, path, true, entries);
	}

	static continueRecent(cwd: string, sessionDir?: string): SessionManager {
		const dir = sessionDir ?? getDefaultSessionDir(cwd);
		const mostRecent = findMostRecentSessionForCwd(dir, cwd);
		if (mostRecent) {
			return new SessionManager(cwd, dir, mostRecent, true);
		}
		return new SessionManager(cwd, dir, undefined, true);
	}

	static inMemory(cwd: string = process.cwd(), sessionDir = ""): SessionManager {
		return new SessionManager(cwd, sessionDir, undefined, false);
	}

	/** Validate the unpublished moved segment against its verified temporary archive copy. */
	static assertMoveArchiveEvidence(targetPath: string, entries: readonly FileEntry[], archiveDir: string): void {
		const header = entries[0] as SessionHeader;
		const refs = rotationOf(header)?.archives ?? [];
		if (!refs.length) return;
		const active = entryIndex(entries.slice(1) as SessionEntry[]);
		SessionManager._indexArchives(
			header,
			active,
			targetPath,
			refs.map((ref) => join(archiveDir, `${ref.segment}.jsonl`)),
		);
	}

	/** Refuses what open() would refuse and returns the saved ID and working directory. Writes nothing. */
	static readImportHeader(path: string): Pick<SessionHeader, "id" | "cwd"> | undefined {
		const entries = repairJsonlDamage(path, { write: false }) ?? loadEntriesFromFile(path);
		if (entries.length === 0) {
			assertNothingToLose(path);
			return undefined;
		}
		const { id, cwd } = entries[0] as SessionHeader;
		// Load the entries as open() does: a valid first line does not mean that the rest can be opened.
		new SessionManager(cwd, dirname(path), path, false, entries);
		return { id, cwd };
	}

	static assertImportEvidence(sourcePath: string, destinationPath: string): void {
		let header: Partial<SessionHeader> | undefined;
		try {
			header = readSessionHeader(sourcePath);
		} catch (error) {
			if (error instanceof SyntaxError) return;
			throw error;
		}
		if (header?.id) assertSessionArchiveOwnerAvailable(destinationPath, header.id);
		if (!header?.rotation) return;
		try {
			const entries = loadEntriesFromFile(sourcePath);
			const manager = new SessionManager(header.cwd!, dirname(destinationPath), destinationPath, false, entries);
			const operation = evidenceOperation();
			manager._archives(operation);
			const parent = rotationOf(manager.getHeader())?.parent;
			if (parent)
				manager
					._parentEvidence(operation)
					._logicalBranch(parent.leafId, operation, new Set([canonicalStoragePath(destinationPath)]));
		} catch (error) {
			throw new Error(
				`Cannot import segmented session without destination evidence: ${destinationPath}; ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	}

	static forkFrom(sourcePath: string, targetCwd: string, sessionDir?: string): SessionManager {
		requireNormalSessionPath(sourcePath);
		const sourceEntries = loadEntriesFromFile(sourcePath);
		if (sourceEntries.length === 0) {
			throw new Error(`Cannot fork: source session file is empty or invalid: ${sourcePath}`);
		}

		const sourceHeader = sourceEntries.find((e) => e.type === "session") as SessionHeader | undefined;
		if (!sourceHeader) {
			throw new Error(`Cannot fork: source session has no header: ${sourcePath}`);
		}
		migrateToCurrentVersion(sourceEntries);
		const sourceManager = new SessionManager(sourceHeader.cwd, dirname(sourcePath), sourcePath, false, sourceEntries);
		if (sourceManager.getLeafId()) sourceManager.assertRestorableContext(sourceManager.getLeafId()!);
		const leafBranch = new Set(sourceHeader.rotation ? sourceManager.getBranch().map((entry) => entry.id) : []);
		const omitted = sourceManager._unrestorableContextIds();
		for (const id of leafBranch) omitted.delete(id);
		const entries = sourceManager.getEntries();
		const children = new Map<string, string[]>();
		for (const entry of omitted.size ? entries : []) {
			if (entry.parentId === null) continue;
			const siblings = children.get(entry.parentId) ?? [];
			siblings.push(entry.id);
			children.set(entry.parentId, siblings);
		}
		const omittedSubtree = [...omitted];
		while (omittedSubtree.length) {
			for (const id of children.get(omittedSubtree.pop()!) ?? []) {
				if (omitted.has(id)) continue;
				omitted.add(id);
				omittedSubtree.push(id);
			}
		}
		const repointedLabels = new Map<string, string>();
		if (sourceHeader.rotation) {
			const labelsByTarget = new Map<string, LabelEntry[]>();
			for (const entry of entries) {
				if (entry.type !== "label" || !omitted.has(entry.id)) continue;
				const labels = labelsByTarget.get(entry.targetId) ?? [];
				labels.push(entry);
				labelsByTarget.set(entry.targetId, labels);
			}
			const kept = entries
				.filter((entry) => entry.type !== "git_state" && !omitted.has(entry.id))
				.map((entry) => entry.id);
			while (kept.length) {
				const target = kept.pop()!;
				for (const label of labelsByTarget.get(target) ?? []) {
					omitted.delete(label.id);
					repointedLabels.set(label.id, target);
					kept.push(label.id);
				}
			}
		}
		const droppedParent = new Map<string, string | null>();
		for (const entry of entries) {
			if (entry.type === "git_state" || (entry.type === "label" && omitted.has(entry.id)))
				droppedParent.set(entry.id, entry.parentId);
		}
		const copiedEntries = entries
			.filter((entry) => entry.type !== "git_state" && !omitted.has(entry.id))
			.map((entry) => {
				let parentId = repointedLabels.get(entry.id) ?? entry.parentId;
				while (parentId !== null && droppedParent.has(parentId)) parentId = droppedParent.get(parentId) ?? null;
				return parentId === entry.parentId ? entry : { ...entry, parentId };
			});

		const forkRotation = sourceManager.getLeafId()
			? sourceManager._forkRotation(sourceManager.getLeafId()!, copiedEntries)
			: undefined;

		const dir = sessionDir ?? getDefaultSessionDir(targetCwd);
		requireActiveSessionPath(dir);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		const target = createUniqueSessionFileTarget(dir);
		const newSessionId = target.sessionId;
		const timestamp = new Date().toISOString();
		const newSessionFile = target.sessionFile;

		let newHeader: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: targetCwd,
			parentSession: forkRotation?.parentSession ?? resolve(sourcePath),
			rlmDepth: resolveSessionRlmDepth(sourceHeader, sourcePath),
			git: captureGitContext(targetCwd) ?? undefined,
			...(forkRotation ? { rotation: forkRotation.rotation } : {}),
		};
		if (forkRotation) newHeader = withRotationRestart(newHeader, forkRotation.restart);
		const content = serializeSessionEntries([newHeader, ...copiedEntries]);
		if (forkRotation) {
			writeFileAtomicSync(newSessionFile, content);
		} else {
			const descriptor = openSync(newSessionFile, "w");
			try {
				writeAllSync(descriptor, content, newSessionFile);
			} finally {
				closeSync(descriptor);
			}
		}

		return new SessionManager(targetCwd, dir, newSessionFile, true);
	}

	static async list(cwd: string, sessionDir?: string, callbacks?: SessionListCallbacks): Promise<SessionInfo[]> {
		const dir = sessionDir ?? getDefaultSessionDir(cwd);
		const matchesCwd = (session: SessionInfo) => sessionInfoMatchesCwd(session, cwd);
		const sessions = (
			await listSessionsFromDir(dir, {
				onProgress: callbacks?.onProgress,
				onSession: callbacks?.onSession
					? (session) => {
							if (matchesCwd(session)) {
								callbacks.onSession?.(session);
							}
						}
					: undefined,
			})
		).filter(matchesCwd);
		sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
		return sessions;
	}

	static async listAll(callbacks?: SessionListCallbacks, sessionDir?: string): Promise<SessionInfo[]> {
		const sessionsDir = sessionDir ?? getSessionsDir();
		const sessions = await listSessionsFromDir(sessionsDir, callbacks);
		sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
		return sessions;
	}
}
