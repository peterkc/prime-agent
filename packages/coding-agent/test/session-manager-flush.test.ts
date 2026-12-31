import {
	chmodSync,
	type chownSync,
	existsSync,
	type fchmodSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	type renameSync,
	rmSync,
	statSync,
	symlinkSync,
	type truncateSync,
	type writeFileSync,
	type writeSync as writeSyncFs,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type FchmodSync = typeof fchmodSync;
type ChownSync = typeof chownSync;
type RenameSync = typeof renameSync;
type TruncateSync = typeof truncateSync;
type WriteFileSync = typeof writeFileSync;
type WriteSync = typeof writeSyncFs;

const fsMocks = vi.hoisted(() => ({
	actualWriteFileSync: undefined as WriteFileSync | undefined,
	actualWriteSync: undefined as WriteSync | undefined,
	actualFchmodSync: undefined as FchmodSync | undefined,
	fchmodSync: vi.fn<FchmodSync>(),
	chownSync: vi.fn<ChownSync>(),
	renameSync: vi.fn<RenameSync>(),
	truncateSync: vi.fn<TruncateSync>(),
	writeFileSync: vi.fn<WriteFileSync>(),
	writeSync: vi.fn<WriteSync>(),
}));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	fsMocks.actualWriteFileSync = actual.writeFileSync;
	fsMocks.actualWriteSync = actual.writeSync;
	fsMocks.actualFchmodSync = actual.fchmodSync;
	fsMocks.fchmodSync.mockImplementation(actual.fchmodSync);
	fsMocks.chownSync.mockImplementation(actual.chownSync);
	fsMocks.renameSync.mockImplementation(actual.renameSync);
	fsMocks.truncateSync.mockImplementation(actual.truncateSync);
	fsMocks.writeFileSync.mockImplementation(actual.writeFileSync);
	fsMocks.writeSync.mockImplementation(actual.writeSync);
	return {
		...actual,
		fchmodSync: fsMocks.fchmodSync,
		chownSync: fsMocks.chownSync,
		renameSync: fsMocks.renameSync,
		truncateSync: fsMocks.truncateSync,
		writeFileSync: fsMocks.writeFileSync,
		writeSync: fsMocks.writeSync,
	};
});

import { SessionManager } from "../src/core/session-manager.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-flush-test-"));
	tempDirs.push(dir);
	return dir;
}

describe("SessionManager.flushNow", () => {
	it("writes the session file with all in-memory entries before any assistant message", () => {
		const dir = createTempDir();
		const sessionDir = join(dir, "sessions");
		const mgr = SessionManager.create(dir, sessionDir);

		// Append a custom entry (goal state) — normally suppressed by _persist
		// because no assistant message exists yet.
		mgr.appendCustomEntry("thread_goal_state", { active: true, status: "active" });
		expect(mgr.rewritesOnNextPersist()).toBe(true);

		const file = mgr.getSessionFile()!;
		expect(existsSync(file)).toBe(false);

		// flushNow forces a write despite the no-assistant guard
		mgr.flushNow();
		expect(existsSync(file)).toBe(true);
		expect(mgr.rewritesOnNextPersist()).toBe(true);

		const content = readFileSync(file, "utf8");
		const lines = content.trim().split("\n");
		expect(lines.length).toBe(2); // header + custom entry

		const header = JSON.parse(lines[0]!);
		expect(header.type).toBe("session");

		const custom = JSON.parse(lines[1]!);
		expect(custom.type).toBe("custom");
		expect(custom.customType).toBe("thread_goal_state");
		expect(custom.data).toEqual({ active: true, status: "active" });
	});

	it("preserves live bytes and cleans up the temp file when a rewrite fails", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));
		mgr.appendCustomEntry("before_failure");
		mgr.flushNow();
		const file = mgr.getSessionFile()!;
		const before = readFileSync(file);
		const tempPrefix = `${basename(file)}.`;

		mgr.appendMessage({ role: "user", content: "pending", timestamp: Date.now() });
		fsMocks.writeSync.mockImplementationOnce(((fd: number, data: string) => {
			fsMocks.actualWriteSync!(fd, Buffer.from(String(data)).subarray(0, 12));
			throw new Error("disk full");
		}) as unknown as WriteSync);

		expect(() => mgr.flushNow()).toThrow("disk full");
		expect(readFileSync(file)).toEqual(before);
		expect(readdirSync(dirname(file)).filter((name) => name.startsWith(tempPrefix) && name.endsWith(".tmp"))).toEqual(
			[],
		);
	});

	it("preserves live-file metadata before atomically replacing it", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));
		mgr.appendCustomEntry("before_metadata_check");
		mgr.flushNow();
		const file = mgr.getSessionFile()!;
		chmodSync(file, 0o660);
		const before = statSync(file);
		fsMocks.chownSync.mockClear();
		fsMocks.chownSync.mockImplementationOnce(() => undefined);
		fsMocks.fchmodSync.mockClear();
		let chmodInode: number | undefined;
		fsMocks.fchmodSync.mockImplementationOnce((descriptor, mode) => {
			chmodInode = fstatSync(descriptor).ino;
			fsMocks.actualFchmodSync!(descriptor, mode);
		});
		fsMocks.renameSync.mockClear();

		mgr.appendMessage({ role: "user", content: "pending", timestamp: Date.now() });
		mgr.flushNow();

		const tempPath = fsMocks.chownSync.mock.calls[0]?.[0];
		expect(tempPath).toEqual(expect.any(String));
		expect(fsMocks.chownSync).toHaveBeenCalledWith(tempPath, before.uid, before.gid);
		expect(fsMocks.fchmodSync).toHaveBeenCalledWith(expect.any(Number), before.mode & 0o777);
		expect(fsMocks.renameSync).toHaveBeenCalledWith(tempPath, join(dirname(tempPath as string), basename(file)));
		expect(fsMocks.chownSync.mock.invocationCallOrder[0]!).toBeLessThan(
			fsMocks.renameSync.mock.invocationCallOrder[0]!,
		);
		expect(fsMocks.fchmodSync.mock.invocationCallOrder[0]!).toBeLessThan(
			fsMocks.renameSync.mock.invocationCallOrder[0]!,
		);
		const after = statSync(file);
		expect(after.ino).toBe(chmodInode);
		expect({ mode: after.mode & 0o777, uid: after.uid, gid: after.gid }).toEqual({
			mode: before.mode & 0o777,
			uid: before.uid,
			gid: before.gid,
		});
	});

	it("preserves live bytes and cleans the temp file when restoring ownership fails", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));
		mgr.appendCustomEntry("before_ownership_failure");
		mgr.flushNow();
		const file = mgr.getSessionFile()!;
		const before = readFileSync(file);
		const tempPrefix = `${basename(file)}.`;
		const permissionError = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		fsMocks.chownSync.mockImplementationOnce(() => {
			throw permissionError;
		});
		fsMocks.renameSync.mockClear();

		mgr.appendMessage({ role: "user", content: "pending", timestamp: Date.now() });

		expect(() => mgr.flushNow()).toThrow(permissionError);
		expect(fsMocks.renameSync).not.toHaveBeenCalled();
		expect(readFileSync(file)).toEqual(before);
		expect(readdirSync(dirname(file)).filter((name) => name.startsWith(tempPrefix) && name.endsWith(".tmp"))).toEqual(
			[],
		);
	});

	it("rewrites a cross-directory symlink target without replacing the alias", () => {
		const dir = createTempDir();
		const targetDir = join(dir, "targets");
		const aliasDir = join(dir, "aliases");
		mkdirSync(targetDir);
		mkdirSync(aliasDir);
		const target = join(targetDir, "session.jsonl");
		const alias = join(aliasDir, "session.jsonl");
		fsMocks.actualWriteFileSync!(
			target,
			`${JSON.stringify({
				type: "session",
				version: 2,
				id: "symlink-session",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: dir,
			})}\n`,
		);
		chmodSync(target, 0o640);
		symlinkSync(target, alias);

		const mgr = SessionManager.open(alias);

		expect(mgr.getSessionFile()).toBe(alias);
		expect(lstatSync(alias).isSymbolicLink()).toBe(true);
		expect(JSON.parse(readFileSync(target, "utf8")).version).toBe(3);
		expect(statSync(target).mode & 0o777).toBe(0o640);
	});

	it("is a no-op for in-memory (non-persisted) sessions", () => {
		const mgr = SessionManager.inMemory("/tmp");
		mgr.appendCustomEntry("thread_goal_state", { active: true });
		mgr.flushNow();
		expect(mgr.getSessionFile()).toBeUndefined();
	});

	it("preserves subsequent rewrite behavior after flush with user then assistant", () => {
		const dir = createTempDir();
		const sessionDir = join(dir, "sessions");
		const mgr = SessionManager.create(dir, sessionDir);

		mgr.appendCustomEntry("thread_goal_state", { active: true, status: "active" });
		mgr.flushNow();

		const file = mgr.getSessionFile()!;
		expect(existsSync(file)).toBe(true);

		// Append a USER message first — this sets flushed=false because
		// no assistant exists yet, exercising the pending full-rewrite path.
		mgr.appendMessage({
			role: "user",
			content: [{ type: "text", text: "hello" }],
			timestamp: Date.now(),
		});

		expect(mgr.rewritesOnNextPersist()).toBe(true);
		// Then append an ASSISTANT message — this triggers the full rewrite
		// (not appendFileSync) because flushed is false.
		mgr.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			api: "openai-completions",
			provider: "openai",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});

		expect(mgr.rewritesOnNextPersist()).toBe(false);
		const content = readFileSync(file, "utf8");
		const lines = content.trim().split("\n");
		expect(lines.length).toBe(4);

		const header = JSON.parse(lines[0]!);
		expect(header.type).toBe("session");

		const custom = JSON.parse(lines[1]!);
		expect(custom.type).toBe("custom");
		expect(custom.customType).toBe("thread_goal_state");

		const userMsg = JSON.parse(lines[2]!);
		expect(userMsg.type).toBe("message");
		expect(userMsg.message.role).toBe("user");

		const assistantMsg = JSON.parse(lines[3]!);
		expect(assistantMsg.type).toBe("message");
		expect(assistantMsg.message.role).toBe("assistant");

		expect(custom.parentId).toBeNull();
		expect(userMsg.parentId).toBe(custom.id);
		expect(assistantMsg.parentId).toBe(userMsg.id);
	});

	it("does not rewrite an already-flushed session after an appended entry", () => {
		const dir = createTempDir();
		const sessionDir = join(dir, "sessions");
		const mgr = SessionManager.create(dir, sessionDir);

		mgr.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ready" }],
			api: "openai-completions",
			provider: "openai",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const rewriteFile = vi.spyOn(mgr as unknown as { _rewriteFile(): void }, "_rewriteFile");

		mgr.appendCustomEntry("thread_goal_state", { active: true, status: "active" });
		mgr.flushNow();

		expect(rewriteFile).not.toHaveBeenCalled();
		const entries = readFileSync(mgr.getSessionFile()!, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(entries.at(-1)).toMatchObject({
			type: "custom",
			customType: "thread_goal_state",
			data: { active: true, status: "active" },
		});
	});
});

function createPersistedSessionForRollbackTest(): { mgr: SessionManager; file: string; before: Buffer } {
	const dir = createTempDir();
	const mgr = SessionManager.create(dir, join(dir, "sessions"));
	mgr.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
	mgr.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		api: "openai-completions",
		provider: "openai",
		model: "test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	const file = mgr.getSessionFile()!;
	return { mgr, file, before: readFileSync(file) };
}

/** The next append writes part of its row and then fails. */
function tearNextAppend(): void {
	fsMocks.writeSync
		.mockImplementationOnce(((fd: number, data: Buffer, offset: number) =>
			fsMocks.actualWriteSync!(fd, data, offset, 33)) as never)
		.mockImplementationOnce(() => {
			throw new Error("append failed");
		});
}

describe("SessionManager.isEntryPersisted", () => {
	it("does not vouch for a failed append until a later append saved it too, and records full rewrites and loads", () => {
		const { mgr, file } = createPersistedSessionForRollbackTest();
		const notices: boolean[] = [];
		let failedId: string;
		const unsubscribe = mgr.onPersist(() => notices.push(mgr.isEntryPersisted(failedId)));
		const failOnce = () =>
			fsMocks.writeSync.mockImplementationOnce(() => {
				throw new Error("append failed");
			});
		failOnce();
		expect(() => mgr.appendCustomEntry("mesh_failed")).toThrow("append failed");
		failedId = mgr.getLeafId()!;
		failOnce();
		expect(() => mgr.appendCustomEntry("mesh_failed_too")).toThrow("append failed");
		expect(mgr.isEntryPersisted(failedId)).toBe(false);
		expect(notices).toEqual([]);
		const savedId = mgr.appendCustomEntry("mesh_saved");
		expect(mgr.isEntryPersisted(savedId)).toBe(true);
		expect(mgr.isEntryPersisted(failedId)).toBe(true);
		expect(readFileSync(file, "utf8")).toContain(failedId);
		expect(notices).toEqual([true]);
		(mgr as unknown as { _rewriteFile(): void })._rewriteFile();
		expect(mgr.getEntries().every((entry) => mgr.isEntryPersisted(entry.id))).toBe(true);
		expect(notices).toEqual([true, true]);
		unsubscribe();
		const reopened = SessionManager.open(file);
		expect(reopened.isEntryPersisted(failedId)).toBe(true);
		expect(reopened.isEntryPersisted(savedId)).toBe(true);
		mgr.newSession();
		expect(mgr.isEntryPersisted(savedId)).toBe(false);
	});
});

describe("SessionManager.appendCustomMessageEntryWithRollback", () => {
	it("flushes rollback-aware value entries immediately", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));

		mgr.appendCustomEntryWithRollback("rlm_max_depth_state", { maxDepth: 2 });

		expect(readFileSync(mgr.getSessionFile()!, "utf8")).toContain(
			'"customType":"rlm_max_depth_state","data":{"maxDepth":2}',
		);
	});

	it("flushes rollback-aware custom messages before the first assistant response", () => {
		const dir = createTempDir();
		const sessionDir = join(dir, "sessions");
		const mgr = SessionManager.create(dir, sessionDir);

		mgr.appendCustomMessageEntryWithRollback("compaction_outcome", "failed early", true);

		const persisted = readFileSync(mgr.getSessionFile()!, "utf8");
		expect(persisted).toContain('"customType":"compaction_outcome"');
	});

	it("repairs the session file immediately after a torn append", () => {
		const dir = createTempDir();
		const sessionDir = join(dir, "sessions");
		const mgr = SessionManager.create(dir, sessionDir);
		mgr.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
		mgr.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			api: "openai-completions",
			provider: "openai",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const file = mgr.getSessionFile()!;
		const before = readFileSync(file, "utf8");

		tearNextAppend();
		expect(() => mgr.appendCustomMessageEntryWithRollback("test.outcome", "details", false)).toThrow("append failed");

		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("preserves old history when the torn row cannot be cut off, and saves the retry", () => {
		const { mgr, file, before } = createPersistedSessionForRollbackTest();
		tearNextAppend();
		fsMocks.truncateSync.mockImplementationOnce(() => {
			throw new Error("repair failed");
		});

		expect(() => mgr.appendCustomMessageEntryWithRollback("test.outcome", "details", false)).toThrow("append failed");
		expect(readFileSync(file).subarray(0, before.length)).toEqual(before);
		const id = mgr.appendCustomMessageEntryWithRollback("test.outcome", "details", false);
		expect(SessionManager.open(file).getEntries()).toEqual(mgr.getEntries());
		expect(mgr.getLeafId()).toBe(id);
	});
});
