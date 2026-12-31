import {
	type closeSync,
	existsSync,
	mkdtempSync,
	type openSync,
	readFileSync,
	type readSync,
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
type ReadSync = typeof readSync;
type WriteSync = typeof writeSync;

const fsMocks = vi.hoisted(() => ({
	actualCloseSync: undefined as CloseSync | undefined,
	actualReadSync: undefined as ReadSync | undefined,
	actualWriteSync: undefined as WriteSync | undefined,
	closeSync: vi.fn<CloseSync>(),
	openSync: vi.fn<OpenSync>(),
	readSync: vi.fn<ReadSync>(),
	writeSync: vi.fn<WriteSync>(),
	/** Real fs behavior again, also for a queued failure that a test did not use. */
	reset: () => {},
}));

// Passthrough spies: real fs behavior everywhere, per-call interception for
// tests that pin write behavior (write descriptors, short write counts).
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	fsMocks.actualCloseSync = actual.closeSync;
	fsMocks.actualReadSync = actual.readSync;
	fsMocks.actualWriteSync = actual.writeSync;
	fsMocks.reset = () => {
		for (const name of ["closeSync", "openSync", "readSync", "writeSync"] as const)
			fsMocks[name].mockReset().mockImplementation(actual[name] as never);
	};
	fsMocks.reset();
	return {
		...actual,
		closeSync: fsMocks.closeSync,
		openSync: fsMocks.openSync,
		readSync: fsMocks.readSync,
		writeSync: fsMocks.writeSync,
	};
});

import { computeOwnAndTotalUsage } from "../../src/core/context-tree.js";
import {
	appendSessionInfoToExistingFile,
	LeftoverRowError,
	loadEntriesFromFile,
	parseStoredSegment,
	readSessionInfo,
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

		/** The next append writes `count(row)` bytes, `other(row)` runs, the append fails, `beforeBlank` runs. */
		function failNextAppend(
			count: (row: string) => number,
			other: (row: string) => void = () => {},
			beforeBlank?: () => void,
		) {
			let row = "";
			const fail = () => {
				other(row);
				if (beforeBlank) {
					fsMocks.writeSync.mockImplementationOnce(((...args: Parameters<WriteSync>) => {
						beforeBlank();
						return fsMocks.actualWriteSync!(...args);
					}) as never);
				}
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
						return fail();
					});
				} else fsMocks.writeSync.mockImplementationOnce(fail as never);
				return bytes;
			}) as never);
		}

		const strictIds = (file: string) => parseStoredSegment(readFileSync(file)).map((entry) => entry.id);

		/** Nothing but blank lines came behind `before`, and the next open for writing does not repair anything. */
		function expectOnlyBlanksBehind(file: string, before: string) {
			const text = readFileSync(file, "utf8");
			expect(text.slice(0, before.length)).toBe(before);
			expect(text.slice(before.length).trim()).toBe("");
			SessionManager.open(file);
			expect(readFileSync(file, "utf8")).toBe(text);
		}

		const nothing = () => 0;
		// No rest of another row can complete it.
		const TORN = '{"type":"custom","torn":[';
		const half = (row: string) => Math.floor(row.length / 2);
		const whole = (row: string) => row.length;

		it.each([
			["refused", nothing],
			["torn", half],
		])("leaves every row as it was when the row is %s", (_name, count) => {
			const { mgr, file, before, inode } = twoWriters();
			failNextAppend(count);
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expectOnlyBlanksBehind(file, before);
			const id = mgr.appendMessage(userMsg("next"));
			expect(strictIds(file).at(-1)).toBe(id);
			expect(statSync(file).ino).toBe(inode);
		});

		it.each([
			["nothing", nothing],
			["the same first bytes", () => 12],
		])("keeps an unfinished row of another writer when the append wrote %s", (_name, count) => {
			const { mgr, file } = twoWriters();
			let rest = "";
			failNextAppend(count, (row) => {
				const other = `${JSON.stringify({ ...JSON.parse(row), id: "other" })}\n`;
				rest = other.slice(12);
				writeFileSync(file, other.slice(0, 12), { flag: "a" });
			});
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			writeFileSync(file, rest, { flag: "a" });
			expect(strictIds(file).at(-1)).toBe("other");
		});

		it("keeps the row that another writer saves behind a torn one readable", () => {
			const { mgr, file } = twoWriters();
			const other = SessionManager.open(file);
			failNextAppend(half, () => other.appendSessionInfo("newer name"));
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expect(SessionManager.open(file).getSessionName()).toBe("newer name");
		});

		const OTHER = JSON.stringify({ type: "custom", id: "other", parentId: null });

		describe.each([
			["ends with a newline", ""],
			["ends in a torn row", TORN],
		])("when the file %s", (_end, tail) => {
			it.each([
				["nothing", ""],
				["a whole row", `${OTHER}\n`],
				["a whole row on a new line", `\n${OTHER}\n`],
				["a torn row", TORN],
				["a torn row on a new line", `\n${TORN}`],
				["a row without its newline", OTHER],
				["a row on a new line without its newline", `\n${OTHER}`],
			])("keeps every readable row wherever another writer cuts in with %s", (_name, between) => {
				const { file, before } = twoWriters();
				const start = before + tail;
				const earlier = strictIds(file).slice(1);
				const inserted = between.replace("null", JSON.stringify(earlier.at(-1)));
				const write = fsMocks.actualWriteSync!;
				const readable = () =>
					readLines(file).flatMap((line) => {
						try {
							return [JSON.parse(line).id as string];
						} catch {
							return [];
						}
					});
				let length = 1;
				for (const third of [false, true]) {
					for (let cut = 0; cut <= length; cut++) {
						writeFileSync(file, before);
						const mgr = SessionManager.open(file);
						writeFileSync(file, tail, { flag: "a" });
						let id = "";
						let seen: string[] = [];
						let next: string | undefined;
						const finish = () => {
							seen = readable();
							if (third) next = SessionManager.open(file).appendSessionInfo("newer name");
						};
						// `finish` runs behind the last byte and before the append checks its row.
						fsMocks.writeSync.mockImplementationOnce(((
							descriptor: number,
							data: Buffer,
							offset: number,
							size: number,
						) => {
							length = size;
							id = JSON.parse(data.toString("utf8", offset)).id;
							if (cut > 0) write(descriptor, data, offset, cut);
							writeFileSync(file, inserted, { flag: "a" });
							if (cut > 0 && cut < size) {
								fsMocks.writeSync.mockImplementationOnce(((...args: Parameters<WriteSync>) => {
									const count = write(...args);
									finish();
									return count;
								}) as never);
								return cut;
							}
							const count = cut || write(descriptor, data, offset, size);
							finish();
							return count;
						}) as never);
						let saved = true;
						try {
							mgr.appendCustomEntryWithRollback("note", {});
						} catch (error) {
							expect(String(error)).toContain("interrupted the save");
							saved = false;
						}
						const at = `cut ${cut} of ${length}, third writer ${third}`;
						const now = readable();
						expect(now.filter((entry) => entry === id).length, at).toBe(saved ? 1 : 0);
						expect(now, at).toEqual(expect.arrayContaining(seen));
						expect(readFileSync(file, "utf8").startsWith(third ? before : start), at).toBe(true);
						if (next) {
							const branch = SessionManager.open(file).getBranch(next);
							expect(
								branch.map((entry) => entry.id),
								at,
							).toEqual(expect.arrayContaining(earlier));
						}
					}
				}
			});
		});

		/** Another writer tears a row after the check of the file end. The first `written` bytes of ours come before it. */
		function tearInBetween(file: string, written = 0) {
			const write = fsMocks.actualWriteSync!;
			fsMocks.writeSync.mockImplementationOnce(((
				descriptor: number,
				data: Buffer,
				offset: number,
				length: number,
			) => {
				if (written > 0) write(descriptor, data, offset, written);
				writeFileSync(file, TORN, { flag: "a" });
				return written || write(descriptor, data, offset, length);
			}) as never);
		}

		/** What the other writer does after its failure. */
		const blankTorn = (file: string) => {
			const text = readFileSync(file, "utf8").replace(TORN, `${" ".repeat(TORN.length - 1)}\n`);
			writeFileSync(file, text);
		};

		it("reports a row that joined a torn one, and leaves it for the other writer to free", () => {
			const { mgr, file } = twoWriters();
			tearInBetween(file);
			expect(() => mgr.appendMessage(userMsg("joined"))).toThrow("interrupted the save");
			const id = mgr.getLeafId();
			expect(() => strictIds(file)).toThrow(SyntaxError);
			blankTorn(file);
			mgr.appendMessage(userMsg("next"));
			expect(strictIds(file).filter((entry) => entry === id)).toHaveLength(1);
			const branch = SessionManager.open(file).getBranch();
			expect(branch.map((entry) => entry.id)).toEqual(mgr.getBranch().map((entry) => entry.id));
		});

		it("loses a joined row when the session is opened for writing before the other writer frees it", () => {
			const { mgr, file } = twoWriters();
			tearInBetween(file);
			expect(() => mgr.appendMessage(userMsg("joined"))).toThrow("interrupted the save");
			// Known limit: the repair on open drops a broken last line, and the reported row with it.
			SessionManager.open(file);
			expect(strictIds(file)).toHaveLength(3);
			expect(readFileSync(file, "utf8")).not.toContain("joined");
		});

		it("reports a row that another writer cut in two, and leaves nothing of it", () => {
			const { mgr, file } = twoWriters();
			tearInBetween(file, 20);
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("interrupted the save");
			expect(readFileSync(file, "utf8")).not.toContain('"note"');
			blankTorn(file);
			expect(strictIds(file)).toHaveLength(3);
		});

		it("keeps the whole conversation when another writer built on a joined row before its save failed", () => {
			const { mgr, file } = twoWriters();
			const earlier = mgr.getBranch().map((entry) => entry.id);
			tearInBetween(file);
			fsMocks.closeSync.mockImplementationOnce((descriptor) => {
				blankTorn(file);
				SessionManager.open(file).appendSessionInfo("newer name");
				fsMocks.actualCloseSync!(descriptor);
			});
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("interrupted the save");
			const reopened = SessionManager.open(file);
			expect(reopened.getSessionName()).toBe("newer name");
			expect(reopened.getBranch().map((entry) => entry.id)).toEqual(expect.arrayContaining(earlier));
		});

		it("does not blank the start of a row that may be whole", () => {
			const { mgr, file } = twoWriters();
			const write = fsMocks.actualWriteSync!;
			fsMocks.writeSync
				.mockImplementationOnce(((descriptor: number, data: Buffer, offset: number) =>
					write(descriptor, data, offset, 20)) as never)
				.mockImplementationOnce(((...args: Parameters<WriteSync>) => {
					const count = write(...args);
					writeFileSync(file, `${OTHER}\n`, {
						flag: "a",
					});
					fsMocks.readSync.mockImplementationOnce(() => {
						throw new Error("no file position");
					});
					return count;
				}) as never);
			let error: unknown;
			try {
				mgr.appendMessage(userMsg("whole"));
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(LeftoverRowError);
			expect(strictIds(file).slice(-2)).toEqual([mgr.getLeafId(), "other"]);
		});

		it("keeps the row that another writer saves while a torn row is blanked", () => {
			const { mgr, file } = twoWriters();
			const other = SessionManager.open(file);
			failNextAppend(half, undefined, () => other.appendSessionInfo("newer name"));
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expect(SessionManager.open(file).getSessionName()).toBe("newer name");
			expect(strictIds(file).at(-1)).toBe(other.getLeafId());
		});

		it("keeps the whole conversation when another writer built on a row that was refused after it was whole", () => {
			const { mgr, file } = twoWriters();
			const earlier = mgr.getBranch().map((entry) => entry.id);
			failNextAppend(whole, () => SessionManager.open(file).appendSessionInfo("newer name"));
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			const reopened = SessionManager.open(file);
			expect(reopened.getSessionName()).toBe("newer name");
			expect(reopened.getBranch().map((entry) => entry.id)).toEqual(expect.arrayContaining(earlier));
		});

		it("keeps a refused whole row off the branch once a later entry is saved", () => {
			const { mgr, file } = twoWriters();
			const branch = () => SessionManager.open(file).getBranch();
			failNextAppend(whole);
			let error: unknown;
			try {
				mgr.appendCustomEntryWithRollback("note", {});
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(LeftoverRowError);
			expect(branch().at(-1)).toMatchObject({ customType: "note" });
			mgr.appendMessage(userMsg("next"));
			expect(branch().map((entry) => entry.id)).toEqual(mgr.getBranch().map((entry) => entry.id));
		});

		it("does not count a torn tool result that another writer ended", async () => {
			const { mgr, file } = twoWriters();
			const before = (await readSessionInfo(file))!.messageCount;
			const tool = {
				role: "toolResult",
				toolCallId: "c",
				toolName: "t",
				content: [{ type: "text", text: "z".repeat(900) }],
			};
			const other = SessionManager.open(file);
			failNextAppend(half, () => {
				other.appendSessionInfo("newer name");
				// A copy keeps the torn row for the scans; the real one is blanked right after this.
				writeFileSync(`${file}.torn.jsonl`, readFileSync(file));
			});
			expect(() => mgr.appendMessage({ ...tool, isError: false, timestamp: 3 } as never)).toThrow("disk full");
			expect((await readSessionInfo(`${file}.torn.jsonl`))?.messageCount).toBe(before);
			// A resumed scan of the same file agrees with a new one.
			writeFileSync(`${file}.torn.jsonl`, `${JSON.stringify({ type: "custom", id: "later" })}\n`, { flag: "a" });
			expect((await readSessionInfo(`${file}.torn.jsonl`))?.messageCount).toBe(before);
		});

		it("saves without the file position when no other writer came in between", () => {
			const { mgr, file } = twoWriters();
			fsMocks.readSync.mockImplementation(((...args: Parameters<ReadSync>) => {
				if ((args as unknown[])[4] === null) throw new Error("no file position");
				return fsMocks.actualReadSync!(...args);
			}) as never);
			const id = mgr.appendMessage(userMsg("saved"));
			expect(strictIds(file).at(-1)).toBe(id);
		});

		it("uses the file position when another writer wrote behind the row", () => {
			const { mgr, file } = twoWriters();
			fsMocks.writeSync.mockImplementationOnce(((...args: Parameters<WriteSync>) => {
				const count = fsMocks.actualWriteSync!(...args);
				writeFileSync(file, `${OTHER}\n`, { flag: "a" });
				return count;
			}) as never);
			fsMocks.readSync.mockClear();
			const id = mgr.appendMessage(userMsg("saved"));
			expect(fsMocks.readSync.mock.calls.some((call: unknown[]) => call[4] === null)).toBe(true);
			expect(strictIds(file).slice(-2)).toEqual([id, "other"]);
		});

		it("frees the row of another writer that joined a single torn byte", () => {
			const { mgr, file } = twoWriters();
			failNextAppend(
				() => 1,
				(row) => writeFileSync(file, `${JSON.stringify({ ...JSON.parse(row), id: "other" })}\n`, { flag: "a" }),
			);
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expect(strictIds(file).at(-1)).toBe("other");
		});

		it("keeps the next row readable when the torn one could not be blanked", () => {
			const { mgr, file } = twoWriters();
			failNextAppend(half);
			fsMocks.writeSync.mockImplementationOnce(() => {
				throw new Error("disk full");
			});
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			fsMocks.writeSync.mockClear();
			const id = mgr.appendMessage(userMsg("next"));
			// It starts on its own line at once, so it does not depend on clearing a joined row.
			expect(fsMocks.writeSync).toHaveBeenCalledTimes(1);
			expect(SessionManager.open(file).getEntry(id)).toBeDefined();
		});

		it("does not blank other bytes that took the place of the torn ones", () => {
			const { mgr, file, before } = twoWriters();
			let replacement = "";
			failNextAppend(half, (row) => {
				replacement = `${before}${JSON.stringify({ type: "custom", id: "saved", data: row })}\n`;
				writeFileSync(file, replacement);
			});
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expect(readFileSync(file, "utf8")).toBe(replacement);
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

		it("does not write to a file that took over the path", () => {
			const { mgr, file, before } = twoWriters();
			let replacement = "";
			failNextAppend(half, (row) => {
				// The new file has the same torn bytes at the same place.
				writeFileSync(`${file}.new`, before + row);
				renameSync(`${file}.new`, file);
				replacement = before + row;
			});
			expect(() => mgr.appendCustomEntryWithRollback("note", {})).toThrow("disk full");
			expect(readFileSync(file, "utf8")).toBe(replacement);
		});

		it("keeps the saved first record of a pair when the second fails", () => {
			const { mgr, file, before } = twoWriters();
			fsMocks.writeSync.mockImplementationOnce(fsMocks.actualWriteSync!);
			failNextAppend(half);
			expect(() => mgr.appendPairedCustomEntries("goal", () => "first", "second")).toThrow("disk full");
			expect(strictIds(file)).toHaveLength(4);
			const added = readFileSync(file, "utf8").slice(before.length).trim().split("\n");
			expect(added.map((line) => JSON.parse(line).data)).toEqual(["first"]);
		});

		it("removes a torn row from a closed session file", () => {
			const { file, before } = twoWriters();
			failNextAppend(half);
			expect(() => appendSessionInfoToExistingFile(file, "new name")).toThrow("disk full");
			expectOnlyBlanksBehind(file, before);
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

describe("peterkc/prime-agent#977 a refused save", () => {
	function answered() {
		const dir = createTempDir();
		const mgr = SessionManager.create(dir, join(dir, "sessions"));
		const question = mgr.appendMessage(userMsg("question"));
		const answer = mgr.appendMessage(assistantMsg("answer"));
		return { mgr, question, answer, file: mgr.getSessionFile()! };
	}

	function refuse(append: () => unknown) {
		fsMocks.writeSync.mockImplementationOnce(() => {
			throw new Error("ENOSPC");
		});
		expect(append).toThrow("ENOSPC");
	}

	it.each<[string, (mgr: SessionManager, answer: string) => unknown]>([
		["custom", (mgr) => mgr.appendCustomEntry("note", {})],
		["model_change", (mgr) => mgr.appendModelChange("openai", "other")],
		["git_state", (mgr) => mgr.appendGitState({ branch: "main" } as never)],
		["session_info", (mgr) => mgr.appendSessionInfo("name")],
		["label", (mgr, answer) => mgr.appendLabelChange(answer, "mark")],
		["compaction", (mgr, answer) => mgr.appendCompaction("summary", answer, 1)],
	])("keeps the earlier branch when the next message follows a refused %s", (_type, append) => {
		const { mgr, question, answer, file } = answered();
		refuse(() => append(mgr, answer));
		expect(mgr.getLeafId()).toBe(answer);

		const next = mgr.appendMessage(userMsg("next"));
		for (const manager of [mgr, SessionManager.open(file)])
			expect(manager.getBranch().map((entry) => entry.id)).toEqual([question, answer, next]);
	});

	it("stays on the old branch when a branch summary is refused", () => {
		const { mgr, question, answer } = answered();
		refuse(() => mgr.branchWithSummary(question, "summary"));
		expect(mgr.getBranch().map((entry) => entry.id)).toEqual([question, answer]);
	});

	it("keeps a refused message in memory", () => {
		const { mgr } = answered();
		refuse(() => mgr.appendMessage(userMsg("unsaved")));
		expect(mgr.getLeafEntry()).toMatchObject({ type: "message", message: { content: "unsaved" } });
		refuse(() => mgr.appendCustomMessageEntry("note", "unsaved note", true));
		expect(mgr.getLeafEntry()).toMatchObject({ type: "custom_message", content: "unsaved note" });
	});

	it("keeps a refused row that the next save writes with the whole file", () => {
		const { mgr, file } = answered();
		renameSync(file, `${file}.away`);
		refuse(() => mgr.appendThinkingLevelChange("high"));
		mgr.appendMessage(userMsg("next"));
		expect(SessionManager.open(file).buildSessionContext()).toMatchObject({
			thinkingLevel: "high",
			messages: [{ content: "question" }, { role: "assistant" }, { content: "next" }],
		});
	});

	it.each([
		["leaves with its refused row", false],
		["stays with a row that the next save writes", true],
	])("child usage %s", (_name, rewrite) => {
		const { mgr, answer, file } = answered();
		const usage = (count: number) => ({ ...assistantMsg("").usage, input: count, output: count });
		const usageOf = (manager: SessionManager) => {
			const result = computeOwnAndTotalUsage(manager.getBranch(), manager.getEntries(), manager.getHeader());
			return { own: result.ownUsage.input, total: result.totalUsage.input };
		};
		mgr.appendChildUsageAttribution(answer, usage(2), usage(3));
		if (rewrite) renameSync(file, `${file}.away`);
		refuse(() => mgr.appendChildUsageAttribution(answer, usage(5), usage(8)));
		const expected = { own: 1, total: rewrite ? 8 : 3 };
		expect(usageOf(mgr)).toEqual(expected);

		// The next save writes the whole file, with the usage that is in memory.
		if (!rewrite) renameSync(file, `${file}.away`);
		mgr.appendMessage(userMsg("next"));
		expect(usageOf(SessionManager.open(file))).toEqual(expected);
	});
});
