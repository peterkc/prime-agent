import {
	type closeSync,
	existsSync,
	type ftruncateSync,
	mkdtempSync,
	type openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	type writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type CloseSync = typeof closeSync;
type OpenSync = typeof openSync;
type FtruncateSync = typeof ftruncateSync;
type WriteSync = typeof writeSync;

const fsMocks = vi.hoisted(() => ({
	actualCloseSync: undefined as CloseSync | undefined,
	actualFtruncateSync: undefined as FtruncateSync | undefined,
	actualWriteSync: undefined as WriteSync | undefined,
	closeSync: vi.fn<CloseSync>(),
	openSync: vi.fn<OpenSync>(),
	ftruncateSync: vi.fn<FtruncateSync>(),
	writeSync: vi.fn<WriteSync>(),
	/** Real fs behavior again, also for a queued failure that a test did not use. */
	reset: () => {},
}));

// Passthrough spies: real fs behavior everywhere, per-call interception for
// tests that pin write behavior (write descriptors, short write counts).
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	fsMocks.actualCloseSync = actual.closeSync;
	fsMocks.actualFtruncateSync = actual.ftruncateSync;
	fsMocks.actualWriteSync = actual.writeSync;
	fsMocks.reset = () => {
		for (const name of ["closeSync", "openSync", "ftruncateSync", "writeSync"] as const)
			fsMocks[name].mockReset().mockImplementation(actual[name] as never);
	};
	fsMocks.reset();
	return {
		...actual,
		closeSync: fsMocks.closeSync,
		openSync: fsMocks.openSync,
		ftruncateSync: fsMocks.ftruncateSync,
		writeSync: fsMocks.writeSync,
	};
});

import {
	appendSessionInfoToExistingFile,
	loadEntriesFromFile,
	SessionManager,
} from "../../src/core/session-manager.js";

const tempDirs: string[] = [];

afterEach(() => {
	fsMocks.reset();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-manager-append-"));
	tempDirs.push(dir);
	return dir;
}

function userMsg(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

function assistantMsg(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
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
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function readLines(file: string): string[] {
	return readFileSync(file, "utf8").trim().split("\n");
}

describe("SessionManager append hot path", () => {
	it("suppresses pre-assistant appends and writes the full history on the first assistant message", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));

		mgr.appendMessage(userMsg("one"));
		mgr.appendCustomEntry("thread_goal_state", { active: true });

		const file = mgr.getSessionFile()!;
		expect(existsSync(file)).toBe(false);

		mgr.appendMessage(assistantMsg("hi"));
		expect(existsSync(file)).toBe(true);

		const lines = readLines(file);
		expect(lines).toHaveLength(4); // header + user + custom + assistant
		expect(JSON.parse(lines[0]!).type).toBe("session");
		expect(JSON.parse(lines[1]!).message.role).toBe("user");
		expect(JSON.parse(lines[2]!).customType).toBe("thread_goal_state");
		expect(JSON.parse(lines[3]!).message.role).toBe("assistant");
	});

	it("persists session_state before any assistant message while suppressing message appends", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));

		mgr.appendMessage(userMsg("one"));
		mgr.appendSessionState({ status: "archived" });
		const file = mgr.getSessionFile()!;
		expect(existsSync(file)).toBe(true);
		expect(readLines(file)).toHaveLength(3); // header + user + session_state

		mgr.appendMessage(userMsg("two"));
		expect(readLines(file)).toHaveLength(3); // still suppressed

		mgr.appendMessage(assistantMsg("hi"));
		const lines = readLines(file);
		expect(lines).toHaveLength(5); // full rewrite, in memory order
		expect(JSON.parse(lines[3]!).message.role).toBe("user");
		expect(JSON.parse(lines[4]!).message.role).toBe("assistant");
	});

	it("recomputes the guard flag when reopening an existing session file", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));
		mgr.appendMessage(assistantMsg("hi"));
		const file = mgr.getSessionFile()!;
		expect(readLines(file)).toHaveLength(2);

		const reopened = SessionManager.open(file);
		reopened.appendMessage(userMsg("after reopen"));

		// The reopened session must append (guard armed from the loaded
		// entries), not suppress: the file grows by exactly one line.
		const lines = readLines(file);
		expect(lines).toHaveLength(3);
		expect(JSON.parse(lines[0]!).type).toBe("session");
		expect(JSON.parse(lines[2]!).message.role).toBe("user");
	});

	it("re-arms the guard when branching to a path without an assistant message", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));
		const userId = mgr.appendMessage(userMsg("one"));
		mgr.appendMessage(assistantMsg("hi"));
		mgr.appendMessage(userMsg("three"));

		mgr.createBranchedSession(userId);
		const branchedFile = mgr.getSessionFile()!;
		expect(existsSync(branchedFile)).toBe(false); // no assistant on the branch path

		mgr.appendMessage(userMsg("post-branch"));
		expect(existsSync(branchedFile)).toBe(false); // guard re-armed: suppressed

		mgr.appendMessage(assistantMsg("first reply"));
		const lines = readLines(branchedFile);
		expect(lines).toHaveLength(4); // header + user + suppressed user + assistant
		expect(JSON.parse(lines[1]!).message.role).toBe("user");
		expect(JSON.parse(lines[3]!).message.role).toBe("assistant");
	});

	it("keeps appending after a rolled-back custom append when an assistant message exists", () => {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));
		mgr.appendMessage(assistantMsg("hi"));
		const file = mgr.getSessionFile()!;
		expect(readLines(file)).toHaveLength(2);

		const internals = mgr as unknown as { _persist(entry: unknown): void };
		const originalPersist = internals._persist.bind(mgr);
		internals._persist = () => {
			throw new Error("append failed");
		};
		expect(() => mgr.appendCustomMessageEntryWithRollback("test.outcome", "details", false)).toThrow("append failed");
		internals._persist = originalPersist;

		// The rollback popped the failed custom entry and repaired the file;
		// the cached guard flag must still hold, so this message persists.
		mgr.appendMessage(userMsg("after rollback"));
		const lines = readLines(file);
		expect(lines).toHaveLength(3);
		expect(JSON.parse(lines[2]!).message.role).toBe("user");
	});

	describe("peterkc/prime-agent#951 a failed save", () => {
		/** Another manager saved a row after `mgr` last wrote. */
		function twoWriters() {
			const dir = createTempDir();
			const mgr = SessionManager.create(dir, join(dir, "sessions"));
			mgr.appendMessage(assistantMsg("hi"));
			const file = mgr.getSessionFile()!;
			SessionManager.open(file).appendSessionInfo("name from the other writer");
			return { mgr, file, before: readFileSync(file, "utf8"), inode: statSync(file).ino };
		}

		/** The next append writes `count(row)` bytes, then `other(row)` runs, then the append fails. */
		function failNextAppend(count: (row: string) => number, other: (row: string) => void = () => {}) {
			let row = "";
			const fail = () => {
				other(row);
				throw new Error("disk full");
			};
			fsMocks.writeSync.mockImplementationOnce(((
				descriptor: number,
				data: Buffer,
				offset: number,
				length: number,
			) => {
				row = data.toString("utf8", offset);
				const bytes = count(row);
				if (bytes === 0) return fail();
				fsMocks.actualWriteSync!(descriptor, data, offset, bytes);
				if (bytes === length) {
					fsMocks.closeSync.mockImplementationOnce((open) => {
						fsMocks.actualCloseSync!(open);
						throw new Error("disk full");
					});
				} else fsMocks.writeSync.mockImplementationOnce(fail as never);
				return bytes;
			}) as never);
		}

		const nothing = () => 0;
		const half = (row: string) => Math.floor(row.length / 2);
		const whole = (row: string) => row.length;

		it.each([
			["refused", nothing],
			["torn", half],
			["written whole before the close fails", whole],
		])("leaves the file as it was when the row is %s", (_name, count) => {
			const { mgr, file, before, inode } = twoWriters();
			failNextAppend(count);
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expect(readFileSync(file, "utf8")).toBe(before);
			expect(statSync(file).ino).toBe(inode);
		});

		it.each([
			["nothing", nothing],
			["the same first bytes", () => 12],
		])("keeps an unfinished row of another writer when the append wrote %s", (_name, count) => {
			const { mgr, file, before } = twoWriters();
			let start = "";
			let rest = "";
			failNextAppend(count, (row) => {
				const other = `${JSON.stringify({ ...JSON.parse(row), id: "other" })}\n`;
				start = other.slice(0, 12);
				rest = other.slice(12);
				writeFileSync(file, start, { flag: "a" });
			});
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			// Equal bytes are interchangeable: one start is left, and the other writer can finish its row.
			expect(readFileSync(file, "utf8")).toBe(before + start);
			writeFileSync(file, rest, { flag: "a" });
			expect(JSON.parse(readLines(file).at(-1)!).id).toBe("other");
		});

		it("keeps the row that another writer saves behind a torn one readable", () => {
			const { mgr, file } = twoWriters();
			const other = SessionManager.open(file);
			failNextAppend(half, () => other.appendSessionInfo("newer name"));
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expect(SessionManager.open(file).getSessionName()).toBe("newer name");
		});

		it.each([
			["before the row", 0],
			["inside the row", 20],
		])(
			"keeps its row readable when another writer tears one %s after the check of the file end",
			(_name, written) => {
				const { mgr, file } = twoWriters();
				const write = fsMocks.actualWriteSync!;
				fsMocks.writeSync.mockImplementationOnce(((
					descriptor: number,
					data: Buffer,
					offset: number,
					length: number,
				) => {
					if (written > 0) write(descriptor, data, offset, written);
					writeFileSync(file, '{"type":"custom","torn', { flag: "a" });
					return written || write(descriptor, data, offset, length);
				}) as never);
				const id = mgr.appendMessage(userMsg("saved"));
				const entries = SessionManager.open(file).getEntries();
				expect(entries.filter((entry) => entry.id === id)).toHaveLength(1);
			},
		);

		it("saves its row once when another writer saves a whole one after the check of the file end", () => {
			const { mgr, file } = twoWriters();
			const other = SessionManager.open(file);
			const write = fsMocks.actualWriteSync!;
			fsMocks.writeSync.mockImplementationOnce(((...args: Parameters<typeof write>) => {
				other.appendSessionInfo("newer name");
				return write(...args);
			}) as never);
			const id = mgr.appendMessage(userMsg("saved"));
			expect(readLines(file).filter((line) => line.includes(id))).toHaveLength(1);
			expect(SessionManager.open(file).getSessionName()).toBe("newer name");
		});

		it("keeps the next row readable when the torn one could not be cut off", () => {
			const { mgr, file } = twoWriters();
			failNextAppend(half);
			fsMocks.ftruncateSync.mockImplementationOnce(() => {
				throw new Error("disk full");
			});
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			const id = mgr.appendMessage(userMsg("next"));
			expect(SessionManager.open(file).getEntry(id)).toBeDefined();
		});

		it.each([
			["whole", whole],
			["whole except for its newline", (row: string) => row.length - 1],
		])("keeps the row of a message that is not undone when it was written %s", (_name, count) => {
			const { mgr, file } = twoWriters();
			failNextAppend(count);
			expect(() => mgr.appendMessage(userMsg("written"))).toThrow("disk full");
			mgr.appendMessage(userMsg("next"));
			const branch = SessionManager.open(file).getBranch();
			expect(branch.map((entry) => entry.id)).toEqual(mgr.getBranch().map((entry) => entry.id));
		});

		it("saves the next message after an entry that JSON cannot hold", () => {
			const { mgr, file } = twoWriters();
			expect(() => mgr.appendCustomEntry("note", 1n)).toThrow("BigInt");
			const id = mgr.appendMessage(userMsg("next"));
			expect(SessionManager.open(file).getEntry(id)).toBeDefined();
		});

		it("does not cut a file that replaced the checked one", () => {
			const { mgr, file, before } = twoWriters();
			const replacement = `${before}${JSON.stringify({ type: "custom", id: "saved", parentId: null, data: "x".repeat(500) })}\n`;
			failNextAppend(half);
			fsMocks.ftruncateSync.mockImplementationOnce((descriptor, length) => {
				writeFileSync(`${file}.new`, replacement);
				renameSync(`${file}.new`, file);
				fsMocks.actualFtruncateSync!(descriptor, length);
			});
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expect(readFileSync(file, "utf8")).toBe(replacement);
		});

		it("keeps the saved first record of a pair when the second fails", () => {
			const { mgr, file, before } = twoWriters();
			fsMocks.writeSync.mockImplementationOnce(fsMocks.actualWriteSync!);
			failNextAppend(half);
			expect(() => mgr.appendPairedCustomEntries("goal", () => "first", "second")).toThrow("disk full");
			const added = readFileSync(file, "utf8").slice(before.length).trim().split("\n");
			expect(added.map((line) => JSON.parse(line).data)).toEqual(["first"]);
		});

		it("removes a torn row from a closed session file", () => {
			const { file, before } = twoWriters();
			failNextAppend(half);
			expect(() => appendSessionInfoToExistingFile(file, "new name")).toThrow("disk full");
			expect(readFileSync(file, "utf8")).toBe(before);
		});
	});

	it("forks a session through a single write descriptor", () => {
		const dir = createTempDir();
		const sourcePath = join(dir, "source.jsonl");
		writeFileSync(
			sourcePath,
			`${[
				JSON.stringify({ type: "session", version: 3, id: "src", timestamp: "t", cwd: dir }),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "t",
					message: { role: "user", content: "hi", timestamp: 1 },
				}),
				JSON.stringify({
					type: "git_state",
					id: "g1",
					parentId: "m1",
					timestamp: "t",
					git: { commit: "sourcesha", branch: "main" },
				}),
				JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "g1",
					timestamp: "t",
					message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
				}),
			].join("\n")}\n`,
		);

		fsMocks.openSync.mockClear();
		const forked = SessionManager.forkFrom(sourcePath, dir, dir);
		const writes = fsMocks.openSync.mock.calls.filter(
			([path, flags]) => path === forked.getSessionFile() && flags !== "r",
		);
		expect(writes).toHaveLength(1);

		const entries = forked.getEntries();
		expect(entries.filter((e) => e.type === "git_state")).toHaveLength(0);
		expect(entries.find((e) => e.id === "m2")?.parentId).toBe("m1");
		expect(entries).toHaveLength(2);
		expect(loadEntriesFromFile(forked.getSessionFile()!).find((e) => e.type === "git_state")).toBeUndefined();
	});

	it("completes the fork when writeSync returns short counts", () => {
		const dir = createTempDir();
		const sourcePath = join(dir, "source.jsonl");
		writeFileSync(
			sourcePath,
			`${[
				JSON.stringify({ type: "session", version: 3, id: "src", timestamp: "t", cwd: dir }),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "t",
					message: { role: "user", content: "hi", timestamp: 1 },
				}),
				JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "t",
					message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 },
				}),
			].join("\n")}\n`,
		);

		// Inject a starving descriptor: at most 3 bytes land per buffer writeSync
		// call (one byte for the string form). The fork must loop until every
		// JSONL line is whole on disk instead of leaving a torn file that the
		// next reopen would treat as corrupt.
		let shortCounts = 0;
		const shortWrite = ((fd: number, data: Buffer | string, offset?: number, length?: number) => {
			if (typeof data === "string") {
				if (data.length > 1) shortCounts++;
				return fsMocks.actualWriteSync!(fd, data.slice(0, 1) as never);
			}
			const requested = length ?? data.byteLength - (offset ?? 0);
			const landed = Math.min(requested, 3);
			if (landed < requested) shortCounts++;
			return fsMocks.actualWriteSync!(fd, data, offset, landed);
		}) as unknown as WriteSync;
		fsMocks.writeSync.mockImplementation(shortWrite);
		try {
			const forked = SessionManager.forkFrom(sourcePath, dir, dir);
			const file = forked.getSessionFile()!;
			expect(shortCounts).toBeGreaterThan(0); // the mock really forced partial writes

			const lines = readLines(file);
			expect(lines).toHaveLength(3); // header + both messages, nothing torn
			expect(JSON.parse(lines[0]!).type).toBe("session");
			expect(JSON.parse(lines[1]!).message.role).toBe("user");
			expect(JSON.parse(lines[2]!).message.role).toBe("assistant");
			// A fresh reopen must load the completed fork intact (not repair it).
			const reopened = SessionManager.open(file);
			expect(reopened.getEntries().find((e) => e.id === "m2")?.parentId).toBe("m1");
		} finally {
			fsMocks.writeSync.mockImplementation(fsMocks.actualWriteSync!);
		}
	});

	it("keeps a forked pre-assistant session suppressed until its first assistant message", () => {
		const dir = createTempDir();
		const sourcePath = join(dir, "source.jsonl");
		writeFileSync(
			sourcePath,
			`${[
				JSON.stringify({ type: "session", version: 3, id: "src", timestamp: "t", cwd: dir }),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "t",
					message: { role: "user", content: "hi", timestamp: 1 },
				}),
				JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "t",
					message: { role: "user", content: "more", timestamp: 2 },
				}),
			].join("\n")}\n`,
		);

		const forked = SessionManager.forkFrom(sourcePath, dir, dir);
		const file = forked.getSessionFile()!;
		expect(readLines(file)).toHaveLength(3);

		forked.appendMessage(userMsg("post-fork"));
		expect(readLines(file)).toHaveLength(3); // guard armed from the forked entries

		forked.appendMessage(assistantMsg("hi"));
		const lines = readLines(file);
		expect(lines).toHaveLength(5);
		expect(JSON.parse(lines[4]!).message.role).toBe("assistant");
	});
});
