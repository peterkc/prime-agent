import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	CURRENT_SESSION_VERSION,
	type FileEntry,
	type SessionEntry,
	type SessionInfo,
	type SessionRotationResult,
	type SessionStorageBackend,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { canonicalSessionPath, type SessionLease } from "./lease.ts";
import { DaemonError } from "./protocol.ts";

// Fork main's adjacent temporary file. A hard link publishes a complete new file without replacing a winner.
function publish(path: string, data: string, mode: "create" | "replace"): void {
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	const fd = openSync(temporary, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, data);
			fchmodSync(fd, 0o600);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		if (mode === "create") linkSync(temporary, path);
		else renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
	const directory = openSync(dirname(path), "r");
	try {
		fsyncSync(directory);
	} finally {
		closeSync(directory);
	}
}

export function quarantineFile(path: string): string {
	const rejected = `${path}.rejected`;
	const destination = existsSync(rejected) ? `${rejected}.${randomUUID()}` : rejected;
	renameSync(path, destination);
	return destination;
}

export function writeAtomic(path: string, data: string): void {
	publish(path, data, "replace");
}

function parsesJson(line: string): boolean {
	try {
		JSON.parse(line);
		return true;
	} catch {
		return false;
	}
}

export class DaemonStorage implements SessionStorageBackend {
	private readonly lease: SessionLease;
	private readonly writeName?: (name: string, write: () => void) => void;

	constructor(lease: SessionLease, writeName?: (name: string, write: () => void) => void) {
		this.lease = lease;
		this.writeName = writeName;
	}

	private writablePath(path: string): string {
		this.lease.assertHeld();
		if (canonicalSessionPath(path) !== this.lease.sessionPath) throw new Error(`No writer lease for ${path}`);
		return this.lease.sessionPath;
	}

	prepareDirectory(path: string): void {
		this.lease.assertHeld();
		if (canonicalSessionPath(path) !== dirname(this.lease.sessionPath)) {
			throw new Error(`Not the leased session directory: ${path}`);
		}
		mkdirSync(path, { recursive: true, mode: 0o700 });
	}

	createHeader(
		cwd: string,
		sessionId: string,
		depth: number,
		maxDepth?: number,
		parentSession?: string,
		entries: readonly SessionEntry[] = [],
		allowEmpty = false,
	): void {
		const header = {
			type: "session" as const,
			version: CURRENT_SESSION_VERSION,
			id: sessionId,
			timestamp: new Date().toISOString(),
			cwd: resolve(cwd),
			parentSession,
			rlmDepth: depth,
			rlmMaxDepth: maxDepth,
		};
		const path = this.lease.sessionPath;
		const existing = allowEmpty ? statSync(this.writablePath(path), { throwIfNoEntry: false }) : undefined;
		this.rewrite(path, [header, ...entries], existing?.isFile() && existing.size === 0 ? "replace" : "create");
	}

	read(path: string): FileEntry[] | undefined {
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		if (!text) return [];
		const entries: FileEntry[] = [];
		const lines = text.split("\n");
		for (const [index, line] of lines.entries()) {
			if (!line.trim()) continue;
			let entry: unknown;
			try {
				entry = JSON.parse(line);
			} catch (error) {
				// A killed append can end inside its final JSON object, never inside an earlier one.
				if (entries.length && index === lines.length - 1) break;
				throw new Error(`Invalid session JSON at ${path}:${index + 1}`, { cause: error });
			}
			if (!entry || typeof entry !== "object" || !("type" in entry) || typeof entry.type !== "string") {
				throw new Error(`Invalid session entry at ${path}:${index + 1}`);
			}
			entries.push(entry as FileEntry);
		}
		const header = entries[0];
		if (header?.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") {
			throw new Error(`Missing session header: ${path}`);
		}
		return entries;
	}

	rewrite(path: string, entries: readonly FileEntry[], mode: "create" | "replace"): void {
		publish(this.writablePath(path), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), mode);
	}

	/** Port main's bounded tail suspicion scan and atomic JSONL repair; the writer lease excludes competing appends. */
	repair(path: string): void {
		const active = this.writablePath(path);
		const fd = openSync(active, "r");
		try {
			const size = fstatSync(fd).size;
			if (!size) throw new Error(`Missing session header: ${active}`);
			const length = Math.min(size, 1024 * 1024);
			const tail = Buffer.allocUnsafe(length);
			if (readSync(fd, tail, 0, length, size - length) !== length)
				throw new Error(`Cannot read session tail: ${active}`);
			const previous = tail.lastIndexOf(10, length - 2);
			if (!tail.includes(0) && tail[length - 1] === 10 && (previous >= 0 || length === size)) {
				const last = tail.subarray(previous + 1, length - 1).toString("utf8");
				if (!last.trim() || parsesJson(last)) return;
			}
		} finally {
			closeSync(fd);
		}
		const text = readFileSync(active, "utf8");
		const lines = text.split("\n");
		const kept: string[] = [];
		for (const [index, raw] of lines.entries()) {
			const line = raw.replace(/^\0+/, "");
			if (!line.trim()) continue;
			if (parsesJson(line)) kept.push(line);
			else if (raw === line && index < lines.length - (text.endsWith("\n") ? 2 : 1))
				throw new Error(`Invalid earlier session JSON at ${active}:${index + 1}`);
		}
		if (!kept.length || JSON.parse(kept[0]).type !== "session") throw new Error(`Missing session header: ${active}`);
		const repaired = `${kept.join("\n")}\n`;
		if (repaired !== text) publish(active, repaired, "replace");
	}

	append(path: string, entry: SessionEntry): void {
		if (entry.type === "session_info" && entry.name !== undefined && this.writeName) {
			this.writeName(entry.name, () => this.appendEntry(path, entry));
		} else this.appendEntry(path, entry);
	}

	private appendEntry(path: string, entry: SessionEntry): void {
		const active = this.writablePath(path);
		const fd = openSync(active, constants.O_RDWR | constants.O_APPEND);
		try {
			const size = fstatSync(fd).size;
			const tail = Buffer.alloc(1);
			if (!size) throw new Error(`Missing session header: ${active}`);
			if (readSync(fd, tail, 0, 1, size - 1) !== 1) throw new Error(`Cannot read session tail: ${active}`);
			if (tail[0] !== 10) {
				const entries = this.read(active);
				if (!entries?.length) throw new Error(`Missing session header: ${active}`);
				this.rewrite(active, [...entries, entry], "replace");
				return;
			}
			try {
				writeFileSync(fd, `${JSON.stringify(entry)}\n`);
				fsyncSync(fd);
			} catch (error) {
				try {
					ftruncateSync(fd, size);
					fsyncSync(fd);
				} catch (repair) {
					throw new AggregateError([error, repair], `Could not roll back failed append: ${active}`);
				}
				throw error;
			}
		} finally {
			closeSync(fd);
		}
	}

	list(directory: string): SessionInfo[] {
		const sessions: SessionInfo[] = [];
		let names: string[];
		try {
			names = readdirSync(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			const path = resolve(directory, name);
			let entries: FileEntry[] | undefined;
			let modified: Date;
			try {
				entries = this.read(path);
				modified = statSync(path).mtime;
			} catch {
				continue;
			}
			const header = entries?.[0];
			if (!entries || header?.type !== "session") continue;
			let messageCount = 0;
			let firstMessage = "";
			let sessionName: string | undefined;
			const messages: string[] = [];
			for (const entry of entries) {
				if (entry.type === "session_info" && typeof entry.name === "string")
					sessionName = entry.name.trim() || undefined;
				if (entry.type !== "message") continue;
				messageCount++;
				const { message } = entry;
				if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
				const text =
					typeof message.content === "string"
						? message.content
						: (Array.isArray(message.content) ? message.content : [])
								.filter((block) => block?.type === "text")
								.map((block) => block.text)
								.join(" ");
				if (!text) continue;
				messages.push(text);
				if (!firstMessage && message.role === "user") firstMessage = text;
			}
			sessions.push({
				path,
				id: header.id,
				cwd: resolve(header.cwd),
				name: sessionName,
				parentSessionPath: header.parentSession,
				created: new Date(header.timestamp),
				modified,
				messageCount,
				firstMessage: firstMessage || "(no messages)",
				allMessagesText: messages.join(" "),
			});
		}
		return sessions;
	}

	createEntryId(_path: string): string {
		return randomUUID();
	}

	archive(_path: string): never {
		throw new Error("A daemon worker cannot replace its leased session");
	}

	rotate(_path: string, _compactionId: string): SessionRotationResult {
		return { status: "skipped", reason: "Daemon transcripts retain the complete session history" };
	}
}

// As on main, the ledger, not a child-supplied header, owns the family edge.
// Each parent's writer lease also owns its ledger. Readers see an atomic snapshot.
const childSchema = Type.Object({
	id: Type.String({ pattern: "^sub-[a-f0-9-]{36}$" }),
	sessionId: Type.String({ pattern: "^[a-f0-9-]{36}$" }),
	name: Type.String(),
	deletedSessionName: Type.Optional(Type.String()),
	cleanupPending: Type.Optional(Type.Literal(true)),
	// Legacy records have no pending notice and must not replay one.
	noticePending: Type.Optional(
		Type.Object({
			name: Type.String(),
			status: Type.Union([Type.Literal("done"), Type.Literal("error"), Type.Literal("cancelled")]),
			error: Type.Optional(Type.String()),
		}),
	),
	label: Type.String(),
	depth: Type.Integer({ minimum: 1 }),
	maxDepth: Type.Integer({ minimum: 0 }),
	startedAt: Type.Number(),
	status: Type.Union([
		Type.Literal("queued"),
		Type.Literal("running"),
		Type.Literal("done"),
		Type.Literal("error"),
		Type.Literal("cancelled"),
	]),
	answer_preview: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
	duration_ms: Type.Optional(Type.Number()),
	tool_use_count: Type.Optional(Type.Integer()),
	progress_note: Type.Optional(Type.String()),
	replied: Type.Optional(Type.Literal(true)),
});
const childLedger = Type.Object({ version: Type.Literal(1), children: Type.Array(childSchema) });
export type ChildRecord = Readonly<Static<typeof childSchema>>;

export function childSessionPath(parent: string, id: string): string {
	return join(`${parent}.rlm`, id, `${id}.jsonl`);
}

export function readChildLedger(parent: string): readonly ChildRecord[] {
	const path = `${parent}.rlm-children.json`;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (existsSync(`${path}.rejected`))
			throw new DaemonError("rlm_ledger_rejected", `RLM child ledger quarantined: ${path}`);
		return [];
	}
	function invalid() {
		return new DaemonError("rlm_ledger_invalid", `Invalid RLM child ledger: ${path}`);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw invalid();
	}
	if (!Check(childLedger, raw) || new Set(raw.children.map((record) => record.id)).size !== raw.children.length)
		throw invalid();
	return raw.children;
}

/** Only the parent lease holder may remove a bad roster from the live path. */
export function quarantineChildLedger(lease: SessionLease): void {
	lease.assertHeld();
	const destination = quarantineFile(`${lease.sessionPath}.rlm-children.json`);
	console.error(`Invalid RLM child ledger moved to ${destination}`);
}

export function writeChildLedger(lease: SessionLease, children: readonly ChildRecord[]): void {
	lease.assertHeld();
	writeAtomic(`${lease.sessionPath}.rlm-children.json`, JSON.stringify({ version: 1, children }));
}
