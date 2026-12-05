// Throwaway file-backed host for the storage hook spike; not a production host port.
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
	buildContextEntries,
	type FileEntry,
	parseSessionEntries,
	type SessionEntry,
	type SessionHeader,
	type SessionInfo,
	type SessionRotationResult,
	type SessionStorageBackend,
} from "../../src/core/session-manager.ts";

export const ROTATION_THRESHOLD = 16_384;
interface RotationHeader extends SessionHeader {
	rotation?: { segment: number; originalParents: Record<string, string | null>; usage: number };
}

function canonicalPath(path: string, depth = 0): string {
	if (depth > 32) throw new Error("cyclic alias");
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		try {
			if (lstatSync(absolute).isSymbolicLink())
				return canonicalPath(resolve(dirname(absolute), readlinkSync(absolute)), depth + 1);
		} catch (missing) {
			if ((missing as NodeJS.ErrnoException).code !== "ENOENT") throw missing;
		}
		const parent = dirname(absolute);
		return parent === absolute ? absolute : join(canonicalPath(parent, depth + 1), basename(absolute));
	}
}

function assertActive(path: string): string {
	const canonical = canonicalPath(path);
	if (/(?:^|\/)archive\/[0-9a-f]{8}-[0-9a-f-]{27,}(?:\/|$)/i.test(canonical)) throw new Error("archive is read-only");
	return canonical;
}

function serialize(entries: readonly FileEntry[]): string {
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function atomicWrite(path: string, text: string, fault?: string): void {
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, fault === "repair" ? text.slice(0, 12) : text, { flag: "wx" });
		if (fault === "repair") throw new Error("repair failed");
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function messageSummary(entries: readonly FileEntry[]) {
	let messageCount = 0;
	let firstMessage = "";
	const allMessages: string[] = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		messageCount++;
		const { message } = entry;
		if (message.role !== "user" && message.role !== "assistant") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join(" ");
		if (!text) continue;
		allMessages.push(text);
		if (!firstMessage && message.role === "user") firstMessage = text;
	}
	return { messageCount, firstMessage: firstMessage || "(no messages)", allMessagesText: allMessages.join(" ") };
}

function totalUsage(entries: readonly SessionEntry[]): number {
	let total = 0;
	for (const entry of entries)
		if (entry.type === "message" && entry.message.role === "assistant") {
			for (const value of [
				entry.message.usage.input,
				entry.message.usage.output,
				entry.message.usage.cacheRead,
				entry.message.usage.cacheWrite,
				entry.message.usage.cost.total,
			]) {
				if (!Number.isFinite(value) || value < 0) throw new Error("negative or invalid usage");
			}
			total +=
				entry.message.usage.input +
				entry.message.usage.output +
				entry.message.usage.cacheRead +
				entry.message.usage.cacheWrite;
		}
	return total;
}

export class FileStorageBackend implements SessionStorageBackend {
	readonly writers = new Set<string>();
	appendFault: "none" | "torn" | "torn-and-repair" | "kill" | "repair" = "none";
	publicationFault: string | undefined;

	prepareDirectory(path: string): void {
		mkdirSync(assertActive(path), { recursive: true });
	}

	bind(path: string): void {
		this.writers.add(assertActive(path));
	}
	release(path: string): void {
		this.writers.delete(assertActive(path));
	}

	read(path: string): FileEntry[] | undefined {
		const active = assertActive(path);
		if (!existsSync(active)) return undefined;
		const text = readFileSync(active, "utf8");
		if (!text) return [];
		const entries = parseSessionEntries(text);
		const first = entries[0];
		if (first?.type !== "session" || typeof first.id !== "string") throw new Error("invalid session");
		return entries;
	}

	rewrite(path: string, entries: readonly FileEntry[], mode: "create" | "replace"): void {
		const active = assertActive(path);
		if (mode === "create" && existsSync(active)) throw new Error("session already exists");
		atomicWrite(active, serialize(entries));
	}

	append(path: string, entry: SessionEntry): void {
		const active = assertActive(path);
		let before = readFileSync(active, "utf8");
		const fault = this.appendFault;
		this.appendFault = "none";
		if (!before.endsWith("\n")) {
			before = before.slice(0, before.lastIndexOf("\n") + 1);
			atomicWrite(active, before, fault);
		}
		try {
			if (fault !== "none") {
				appendFileSync(active, '{"type":"custom_message","truncat');
				if (fault === "kill") process.kill(process.pid, "SIGKILL");
				throw new Error("append failed");
			}
			appendFileSync(active, `${JSON.stringify(entry)}\n`);
		} catch (error) {
			try {
				atomicWrite(active, before, fault === "torn-and-repair" ? "repair" : undefined);
			} catch (repair) {
				throw new AggregateError([error, repair], "append failed; repair failed");
			}
			throw error;
		}
	}

	createEntryId(path: string): string {
		const entries = this.read(path);
		const segment = (entries?.[0] as RotationHeader | undefined)?.rotation?.segment ?? 0;
		return `${segment ? `s${segment}-` : ""}${randomUUID()}`;
	}

	list(directory: string): SessionInfo[] {
		const dir = assertActive(directory);
		if (!existsSync(dir)) return [];
		const sessions: SessionInfo[] = [];
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".jsonl")) continue;
			const path = join(dir, name);
			let entries: FileEntry[] | undefined;
			try {
				entries = this.read(path);
			} catch {
				continue;
			}
			if (!entries) continue;
			const header = entries[0];
			if (header?.type !== "session") continue;
			const latestInfo = entries.findLast((entry) => entry.type === "session_info");
			sessions.push({
				path,
				id: header.id,
				cwd: header.cwd,
				name: latestInfo?.type === "session_info" ? latestInfo.name : undefined,
				parentSessionPath: header.parentSession,
				created: new Date(header.timestamp),
				modified: statSync(path).mtime,
				...messageSummary(entries),
			});
		}
		return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
	}

	archive(path: string): string {
		const active = assertActive(path);
		const entries = this.read(active);
		if (!entries?.length || entries[0].type !== "session") throw new Error("missing session");
		const target = join(dirname(active), "archive", entries[0].id, "closed.jsonl");
		if (existsSync(target)) throw new Error("archive already exists");
		mkdirSync(dirname(target), { recursive: true });
		renameSync(active, target);
		return target;
	}

	rotate(path: string, compactionId: string): SessionRotationResult {
		const active = assertActive(path);
		if (!this.writers.has(active)) return { status: "skipped", reason: "writer lease is not bound" };
		const entries = this.read(active);
		if (!entries?.length || entries[0].type !== "session") return { status: "skipped", reason: "missing session" };
		const raw = readFileSync(active, "utf8");
		if (Buffer.byteLength(raw) <= ROTATION_THRESHOLD)
			return { status: "skipped", reason: "below rotation threshold" };
		const header = entries[0] as RotationHeader;
		const body = entries.slice(1) as SessionEntry[];
		const compaction = body.find((entry) => entry.id === compactionId);
		if (compaction?.type !== "compaction") return { status: "skipped", reason: "missing compaction" };
		const known = new Set([
			"message",
			"thinking_level_change",
			"model_change",
			"usage",
			"compaction",
			"branch_summary",
			"custom",
			"custom_message",
			"context_edit",
			"label",
			"session_info",
		]);
		if (body.some((entry) => !known.has(entry.type))) return { status: "skipped", reason: "unknown top-level entry" };
		let usage: number;
		try {
			usage = totalUsage(body) + (header.rotation?.usage ?? 0);
		} catch (error) {
			return { status: "skipped", reason: String(error) };
		}
		const keep = new Set(buildContextEntries(body).map((entry) => entry.id));
		// Preserve all ordered state, including state outside the active branch, without interpreting it.
		const retained = body.filter((entry) => entry.type !== "message" || keep.has(entry.id));
		const originalParents = Object.fromEntries(retained.map((entry) => [entry.id, entry.parentId]));
		const ids = new Set(retained.map((entry) => entry.id));
		const parents = new Map(body.map((entry) => [entry.id, entry.parentId]));
		const rewritten = retained.map((entry) => {
			let parentId = entry.parentId;
			while (parentId && !ids.has(parentId)) parentId = parents.get(parentId) ?? null;
			return { ...entry, parentId };
		});
		const segment = (header.rotation?.segment ?? 0) + 1;
		const next = serialize([
			{ ...header, rotation: { segment, originalParents, usage: usage - totalUsage(retained) } } as RotationHeader,
			...rewritten,
		]);
		if (Buffer.byteLength(next) >= Buffer.byteLength(raw))
			return { status: "skipped", reason: "rotation would not shrink" };
		const archive = join(dirname(active), "archive", header.id, `${segment - 1}.jsonl`);
		const existing = existsSync(archive) ? readFileSync(archive, "utf8") : undefined;
		if (existing !== undefined && !raw.startsWith(existing))
			return { status: "failed", step: "archive publication", reason: "Existing archive segment differs" };
		mkdirSync(dirname(archive), { recursive: true });
		this.publish(archive, raw, "archive");
		this.publish(active, next, "active");
		return { status: "rotated", segment };
	}

	private publish(path: string, text: string, kind: string): void {
		const temporary = `${path}.${process.pid}.publication.tmp`;
		writeFileSync(temporary, text);
		if (this.publicationFault === `${kind}-before`) process.exit(86);
		renameSync(temporary, path);
		if (this.publicationFault === `${kind}-after`) process.exit(86);
	}

	cleanup(path: string): void {
		const active = assertActive(path);
		const header = this.read(active)?.[0];
		if (header?.type !== "session") throw new Error("missing session");
		for (const dir of [dirname(active), join(dirname(active), "archive", header.id)]) {
			if (!existsSync(dir)) continue;
			for (const name of readdirSync(dir)) if (/\.\d+\.publication\.tmp$/.test(name)) rmSync(join(dir, name));
		}
	}
}

export function virtualStorage() {
	const files = new Map<string, string>();
	const backend: SessionStorageBackend = {
		prepareDirectory() {},
		read(path) {
			const text = files.get(path);
			return text === undefined ? undefined : JSON.parse(text);
		},
		rewrite(path, entries, mode) {
			if (mode === "create" && files.has(path)) throw new Error("session already exists");
			files.set(path, JSON.stringify(entries));
		},
		append(path, entry) {
			const text = files.get(path);
			if (!text) throw new Error("missing virtual session");
			files.set(path, JSON.stringify([...JSON.parse(text), entry]));
		},
		createEntryId: (path) => `host-${basename(path)}-${randomUUID()}`,
		list(directory) {
			const sessions = [];
			for (const [path, text] of files) {
				if (dirname(path) !== directory || !path.endsWith(".jsonl")) continue;
				const entries = JSON.parse(text) as FileEntry[];
				const header = entries[0];
				if (header.type !== "session") throw new Error("missing virtual header");
				sessions.push({
					path,
					id: header.id,
					cwd: header.cwd,
					created: new Date(header.timestamp),
					modified: new Date(header.timestamp),
					...messageSummary(entries),
				});
			}
			return sessions;
		},
		archive(path) {
			const target = `${path}.archive`;
			const value = files.get(path);
			if (!value) throw new Error("missing archive source");
			files.set(target, value);
			files.delete(path);
			return target;
		},
		rotate(path) {
			const text = files.get(path);
			if (!text) throw new Error("missing rotation source");
			const entries = JSON.parse(text) as FileEntry[];
			files.set(`${path}.segment`, text);
			files.set(path, JSON.stringify(entries));
			return { status: "rotated", segment: 1 };
		},
	};
	return { backend, files };
}
