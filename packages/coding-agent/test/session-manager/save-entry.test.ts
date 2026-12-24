import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type CustomEntry, loadEntriesFromFile, SessionManager } from "../../src/core/session-manager.ts";
import { virtualStorage } from "../fixtures/host-storage-backend.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

function fileSession(): { root: string; session: SessionManager; file: string } {
	const root = fs.mkdtempSync(join(tmpdir(), "session-save-"));
	onTestFinished(() => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
	});
	const session = SessionManager.create(root, join(root, "sessions"));
	return { root, session, file: session.getSessionFile()! };
}

/** The next session write stores only a prefix of its data, then fails. */
function failNextWrite(): void {
	const write = fs.writeFileSync;
	vi.spyOn(fs, "writeFileSync").mockImplementationOnce((target, data) => {
		write(target, String(data).slice(0, 20));
		throw new Error("ENOSPC: injected write failure");
	});
	syncBuiltinESMExports();
}

function savedIds(file: string): string[] {
	return SessionManager.open(file)
		.getEntries()
		.map((entry) => entry.id);
}

describe("SessionManager local save failure (fork #303)", () => {
	it("reopens every entry in order with its parent after normal appends", () => {
		const { session, file } = fileSession();
		const first = session.appendMessage(userMsg("first"));
		const second = session.appendMessage(assistantMsg("second"));
		const third = session.appendMessage(userMsg("third"));

		expect(fs.readFileSync(file, "utf8").endsWith("\n")).toBe(true);
		const entries = SessionManager.open(file).getEntries();

		expect(entries.map((entry) => [entry.id, entry.parentId])).toEqual([
			[first, null],
			[second, first],
			[third, second],
		]);
	});

	it("keeps earlier entries and saves the next one once after a partial append", () => {
		const { session, file } = fileSession();
		const first = session.appendMessage(userMsg("first"));
		const before = fs.readFileSync(file, "utf8");
		failNextWrite();

		expect(() => session.appendMessage(assistantMsg("lost"))).toThrow("ENOSPC");
		expect(fs.readFileSync(file, "utf8")).toBe(before);
		expect(session.getLeafId()).toBe(first);

		const next = session.appendMessage(userMsg("next"));
		expect(savedIds(file)).toEqual([first, next]);
		expect(SessionManager.open(file).getEntry(next)?.parentId).toBe(first);
	});

	it("keeps the leaf and entries when a branch summary save fails (#482)", () => {
		const { session, file } = fileSession();
		const branchPoint = session.appendMessage(userMsg("branch point"));
		const leaf = session.appendMessage(assistantMsg("current leaf"));
		const entries = session.getEntries();
		const before = fs.readFileSync(file, "utf8");
		failNextWrite();

		expect(() => session.branchWithSummary(branchPoint, "refused summary")).toThrow("ENOSPC");
		expect(fs.readFileSync(file, "utf8")).toBe(before);
		expect(session.getEntries()).toEqual(entries);
		expect(session.getLeafId()).toBe(leaf);
	});

	it.each(["existing entry", "root"] as const)(
		"saves a branch summary from %s and advances the leaf (#482)",
		(target) => {
			const { session, file } = fileSession();
			const first = session.appendMessage(userMsg("first"));
			const leaf = session.appendMessage(assistantMsg("old leaf"));
			const parentId = target === "root" ? null : first;

			const summaryId = session.branchWithSummary(parentId, "saved summary");

			expect(session.getLeafId()).toBe(summaryId);
			const reopened = SessionManager.open(file);
			expect(reopened.getEntries().map((entry) => entry.id)).toEqual([first, leaf, summaryId]);
			expect(reopened.getLeafEntry()).toMatchObject({
				type: "branch_summary",
				id: summaryId,
				parentId,
				fromId: leaf,
				summary: "saved summary",
			});
		},
	);

	it("removes a partly created file so the next save creates a readable log", () => {
		const { session, file } = fileSession();
		failNextWrite();

		expect(() => session.appendMessage(userMsg("lost"))).toThrow("ENOSPC");
		expect(fs.existsSync(file)).toBe(false);

		const next = session.appendMessage(userMsg("next"));
		expect(loadEntriesFromFile(file)[0]?.type).toBe("session");
		expect(savedIds(file)).toEqual([next]);
	});

	it("reports both errors when the rollback fails, and still saves the next entry once", () => {
		const { session, file } = fileSession();
		const first = session.appendMessage(userMsg("first"));
		failNextWrite();
		vi.spyOn(fs, "ftruncateSync").mockImplementationOnce(() => {
			throw new Error("EIO: injected truncate failure");
		});
		syncBuiltinESMExports();

		expect(() => session.appendMessage(assistantMsg("lost"))).toThrow(/ENOSPC.*EIO/);

		const next = session.appendMessage(userMsg("next"));
		expect(savedIds(file)).toEqual([first, next]);
	});

	it("reports both errors when a partly created file cannot be removed", () => {
		const { session } = fileSession();
		failNextWrite();
		vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
			throw new Error("EPERM: injected remove failure");
		});
		syncBuiltinESMExports();

		expect(() => session.appendMessage(userMsg("lost"))).toThrow(/ENOSPC.*EPERM/);
	});

	it("never removes a file that already exists when creating the log", () => {
		const { root, session, file } = fileSession();
		fs.mkdirSync(join(root, "sessions"), { recursive: true });
		fs.writeFileSync(file, "someone else's log\n");

		expect(() => session.appendMessage(userMsg("lost"))).toThrow("EEXIST");
		expect(fs.readFileSync(file, "utf8")).toBe("someone else's log\n");
	});

	it("leaves hosted storage saves and their errors to the backend", () => {
		const root = fs.mkdtempSync(join(tmpdir(), "session-save-"));
		onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
		const { backend } = virtualStorage();
		const session = SessionManager.create(root, join(root, "sessions"), { storage: backend });
		const first = session.appendMessage(userMsg("first"));
		const failure = new Error("host append failed");
		vi.spyOn(backend, "append").mockImplementationOnce(() => {
			throw failure;
		});

		expect(() => session.appendMessage(assistantMsg("lost"))).toThrow(failure);
		const next = session.appendMessage(userMsg("next"));

		expect(backend.read(session.getSessionFile()!)?.map((entry) => entry.type === "session" || entry.id)).toEqual([
			true,
			first,
			next,
		]);
		expect(fs.existsSync(session.getSessionFile()!)).toBe(false);
	});
});

describe("SessionManager local migration of an old log", () => {
	const oldLog = [
		{ type: "session", id: "old", timestamp: "2025-01-01T00:00:00.000Z", cwd: "/old" },
		{ type: "message", timestamp: "2025-01-01T00:00:01.000Z", message: userMsg("kept") },
	]
		.map((entry) => `${JSON.stringify(entry)}\n`)
		.join("");

	it("keeps the old log and leaves no temporary file when the rewrite fails", () => {
		const { root } = fileSession();
		const file = join(root, "old.jsonl");
		fs.writeFileSync(file, oldLog);
		failNextWrite();

		expect(() => SessionManager.open(file)).toThrow("ENOSPC");
		expect(fs.readFileSync(file, "utf8")).toBe(oldLog);
		expect(fs.readdirSync(root)).toEqual(["old.jsonl"]);

		expect(SessionManager.open(file).getEntries()).toMatchObject([{ message: { content: "kept" } }]);
		expect(loadEntriesFromFile(file)[0]).toMatchObject({ type: "session", version: 3 });
	});

	it("migrates through a symlink without replacing the link or widening the file mode", () => {
		const { root } = fileSession();
		const target = join(root, "target.jsonl");
		const link = join(root, "link.jsonl");
		fs.writeFileSync(target, oldLog);
		fs.chmodSync(target, 0o600);
		fs.symlinkSync(target, link);

		SessionManager.open(link);

		expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
		expect(fs.lstatSync(target).mode & 0o777).toBe(0o600);
		expect(loadEntriesFromFile(target)[0]).toMatchObject({ version: 3 });
		expect(fs.readdirSync(root).sort()).toEqual(["link.jsonl", "target.jsonl"]);
	});
});

describe("SessionManager.saveCustomEntry", () => {
	it("saves custom entries and includes them in tree traversal", () => {
		const session = SessionManager.inMemory();

		// Save a message
		const msgId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });

		// Save a custom entry
		const customId = session.appendCustomEntry("my_data", { foo: "bar" });

		// Save another message
		const msg2Id = session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			api: "anthropic-messages",
			provider: "anthropic",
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
			timestamp: 2,
		});

		// Custom entry should be in entries
		const entries = session.getEntries();
		expect(entries).toHaveLength(3);

		const customEntry = entries.find((e) => e.type === "custom") as CustomEntry;
		expect(customEntry).toBeDefined();
		expect(customEntry.customType).toBe("my_data");
		expect(customEntry.data).toEqual({ foo: "bar" });
		expect(customEntry.id).toBe(customId);
		expect(customEntry.parentId).toBe(msgId);

		// Tree structure should be correct
		const path = session.getBranch();
		expect(path).toHaveLength(3);
		expect(path[0].id).toBe(msgId);
		expect(path[1].id).toBe(customId);
		expect(path[2].id).toBe(msg2Id);

		// buildSessionContext should work (custom entries skipped in messages)
		const ctx = session.buildSessionContext();
		expect(ctx.messages).toHaveLength(2); // only message entries
	});
});
