import { constants as bufferConstants } from "buffer";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	APP_NAME,
	ENV_AGENT_DIR,
	getSessionRoot,
	getSessionsDir,
	LocationError,
	projectSessionLocation,
	resolveLocations,
	resolveSessionLocation,
	withResolvedLocations,
} from "../../src/config.ts";
import {
	findMostRecentSession,
	loadEntriesFromFile,
	SessionManager,
	type SessionStorageBackend,
	setSessionWriteGuard,
} from "../../src/core/session-manager.ts";
import { assistantMsg, readSessionFileRoles, userMsg } from "../utilities.ts";

const HEADER_SCAN_LIMIT_BYTES = 1024 * 1024;

describe("loadEntriesFromFile", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function writeSessionHeader(file: string, cwd: string, id: string, prefix = ""): void {
		writeFileSync(
			file,
			`${prefix}${JSON.stringify({
				type: "session",
				version: 3,
				id,
				timestamp: "2025-01-01T00:00:00Z",
				cwd,
			})}\n`,
		);
	}

	it("returns empty array for non-existent file", () => {
		const entries = loadEntriesFromFile(join(tempDir, "nonexistent.jsonl"));
		expect(entries).toEqual([]);
	});

	it("returns empty array for empty file", () => {
		const file = join(tempDir, "empty.jsonl");
		writeFileSync(file, "");
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("returns empty array for file without valid session header", () => {
		const file = join(tempDir, "no-header.jsonl");
		writeFileSync(file, '{"type":"message","id":"1"}\n');
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("returns empty array for malformed JSON", () => {
		const file = join(tempDir, "malformed.jsonl");
		writeFileSync(file, "not json\n");
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("loads valid session file", () => {
		const file = join(tempDir, "valid.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
		expect(entries[0].type).toBe("session");
		expect(entries[1].type).toBe("message");
	});

	it("skips malformed lines but keeps valid ones", () => {
		const file = join(tempDir, "mixed.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				"not valid json\n" +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
	});

	it("adds a newline after an unterminated valid record", () => {
		const file = join(tempDir, "unterminated.jsonl");
		const content =
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toHaveLength(2);
		expect(readFileSync(file, "utf8")).toBe(`${content}\n`);
	});

	it("adds a newline after an unterminated malformed final fragment", () => {
		const file = join(tempDir, "malformed-tail.jsonl");
		const content =
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' + '{"type":"message"';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toHaveLength(1);
		expect(readFileSync(file, "utf8")).toBe(`${content}\n`);
	});

	it("does not modify an unterminated non-session file", () => {
		const file = join(tempDir, "invalid.jsonl");
		const content = '{"type":"message","id":"1"}';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it.each([
		["leading blank lines", "\n  \n", "leading-blank"],
		["leading malformed lines", "not json\n{broken json\n", "leading-malformed"],
		["a multi-buffer header", "", "a".repeat(8192)],
	])("reads cwd from a session with %s", (_description, prefix, sessionId) => {
		const file = join(tempDir, "header.jsonl");
		const storedCwd = join(tempDir, "stored-project");
		writeSessionHeader(file, storedCwd, sessionId, prefix);

		const sessionManager = SessionManager.open(file, tempDir);
		expect(sessionManager.getSessionId()).toBe(sessionId);
		expect(sessionManager.getCwd()).toBe(storedCwd);
	});

	it("opens compatible sessions beyond the discovery scan limit", () => {
		const storedCwd = join(tempDir, "stored-project");
		const overrideCwd = join(tempDir, "override-project");
		const cases = [
			{ name: "large-header", id: "a".repeat(HEADER_SCAN_LIMIT_BYTES + 1), prefix: "" },
			{
				name: "large-prefix",
				id: "large-prefix",
				prefix: `${"x".repeat(HEADER_SCAN_LIMIT_BYTES + 1)}\n`,
			},
		];

		for (const { name, id, prefix } of cases) {
			const file = join(tempDir, `${name}.jsonl`);
			writeSessionHeader(file, storedCwd, id, prefix);
			for (const cwdOverride of [undefined, overrideCwd]) {
				const sessionManager = SessionManager.open(file, tempDir, cwdOverride);
				expect(sessionManager.getSessionId()).toBe(id);
				expect(sessionManager.getCwd()).toBe(cwdOverride ?? storedCwd);
			}
		}
	});

	it("opens session files larger than Node's max string length", () => {
		const file = join(tempDir, "large.jsonl");
		writeFileSync(
			file,
			'{"type":"session","version":3,"id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n',
		);

		const fd = openSync(file, "r+");
		try {
			const newline = Buffer.from("\n");
			const stride = 16 * 1024 * 1024;
			for (let offset = stride; offset <= bufferConstants.MAX_STRING_LENGTH + stride; offset += stride) {
				writeSync(fd, newline, 0, newline.length, offset);
			}
		} finally {
			closeSync(fd);
		}

		appendFileSync(
			file,
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);

		const sessionManager = SessionManager.open(file, tempDir);
		expect(sessionManager.getSessionId()).toBe("abc");
		expect(sessionManager.getEntries()).toHaveLength(1);
		expect(sessionManager.buildSessionContext().messages).toEqual([{ role: "user", content: "hi", timestamp: 1 }]);
	});
});

describe("findMostRecentSession", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("returns null for empty directory", () => {
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("returns null for non-existent directory", () => {
		expect(findMostRecentSession(join(tempDir, "nonexistent"))).toBeNull();
	});

	it("ignores non-jsonl files", () => {
		writeFileSync(join(tempDir, "file.txt"), "hello");
		writeFileSync(join(tempDir, "file.json"), "{}");
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("ignores jsonl files without valid session header", () => {
		writeFileSync(join(tempDir, "invalid.jsonl"), '{"type":"message"}\n');
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("returns single valid session file", () => {
		const file = join(tempDir, "session.jsonl");
		writeFileSync(file, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
		expect(findMostRecentSession(tempDir)).toBe(file);
	});

	it("returns most recently modified session", async () => {
		const file1 = join(tempDir, "older.jsonl");
		const file2 = join(tempDir, "newer.jsonl");

		writeFileSync(file1, '{"type":"session","id":"old","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
		// Small delay to ensure different mtime
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(file2, '{"type":"session","id":"new","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(file2);
	});

	it("skips invalid files and returns valid one", async () => {
		const invalid = join(tempDir, "invalid.jsonl");
		const valid = join(tempDir, "valid.jsonl");

		writeFileSync(invalid, '{"type":"not-session"}\n');
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(valid, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("skips oversized corrupt files and returns a valid session", () => {
		const invalid = join(tempDir, "oversized.jsonl");
		const valid = join(tempDir, "valid.jsonl");
		writeFileSync(invalid, "x".repeat(HEADER_SCAN_LIMIT_BYTES + 1));
		writeFileSync(valid, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("filters most recent session by cwd", async () => {
		const projectA = join(tempDir, "project-a");
		const projectB = join(tempDir, "project-b");
		const fileA = join(tempDir, "a.jsonl");
		const fileB = join(tempDir, "b.jsonl");

		writeFileSync(
			fileA,
			`${JSON.stringify({ type: "session", id: "a", timestamp: "2025-01-01T00:00:00Z", cwd: projectA })}\n`,
		);
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(
			fileB,
			`${JSON.stringify({ type: "session", id: "b", timestamp: "2025-01-01T00:00:00Z", cwd: projectB })}\n`,
		);

		expect(findMostRecentSession(tempDir, projectA)).toBe(fileA);
		expect(findMostRecentSession(tempDir, projectB)).toBe(fileB);
	});
});

describe("SessionManager custom flat session directory", () => {
	let tempDir: string;
	let projectA: string;
	let projectB: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		projectA = join(tempDir, "project-a");
		projectB = join(tempDir, "project-b");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function createPersistedSession(cwd: string, label: string): string {
		const session = SessionManager.create(cwd, tempDir);
		session.appendMessage({ role: "user", content: label, timestamp: Date.now() });
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `reply to ${label}` }],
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
			timestamp: Date.now(),
		});
		const sessionFile = session.getSessionFile();
		if (!sessionFile) {
			throw new Error("Expected persisted session file");
		}
		return sessionFile;
	}

	it("scopes current-folder APIs by cwd while listing all flat sessions", async () => {
		const sessionA = createPersistedSession(projectA, "from A");
		await new Promise((r) => setTimeout(r, 10));
		const sessionB = createPersistedSession(projectB, "from B");

		const currentA = await SessionManager.list(projectA, tempDir);
		expect(currentA.map((session) => session.path)).toEqual([sessionA]);

		const all = await SessionManager.listAll(tempDir);
		expect(new Set(all.map((session) => session.path))).toEqual(new Set([sessionA, sessionB]));

		const continuedA = SessionManager.continueRecent(projectA, tempDir);
		expect(continuedA.getSessionFile()).toBe(sessionA);
	});

	it("rejects a cancelled session listing", async () => {
		createPersistedSession(projectA, "from A");
		createPersistedSession(projectB, "from B");
		const controller = new AbortController();
		const listing = SessionManager.listAll(
			tempDir,
			(_loaded, _total, partialSessions) => {
				if (partialSessions) controller.abort();
			},
			controller.signal,
		);

		await expect(listing).rejects.toMatchObject({ name: "AbortError" });
		await expect(SessionManager.listAll(undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
	});
});

describe("SessionManager session directory", () => {
	let tempDir: string;
	let projectA: string;
	let projectB: string;
	let savedAgentDir: string | undefined;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "session-dir-"));
		savedAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(tempDir, "agent");
		projectA = join(tempDir, "a");
		projectB = join(tempDir, "b");
		mkdirSync(projectA);
		mkdirSync(projectB);
	});

	afterEach(() => {
		if (savedAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = savedAgentDir;
		rmSync(tempDir, { recursive: true, force: true });
	});

	function createSessionFile(cwd: string, sessionDir?: string): string {
		const session = SessionManager.create(cwd, sessionDir);
		session.appendMessage(userMsg("hello"));
		return session.getSessionFile()!;
	}

	// "Continue in current cwd" at the missing-cwd prompt opens the session with another cwd.
	it("creates new sessions in the default directory of the cwd a session is opened with", () => {
		const reopened = SessionManager.open(createSessionFile(projectA), undefined, projectB);

		const defaultDirB = SessionManager.create(projectB).getSessionDir();
		expect(reopened.getSessionDir()).toBe(defaultDirB);
		expect(reopened.usesDefaultSessionDir()).toBe(true);
		expect(reopened.getCustomSessionDir()).toBeUndefined();

		reopened.newSession();
		reopened.appendMessage(userMsg("new"));
		expect(dirname(reopened.getSessionFile()!)).toBe(defaultDirB);
	});

	it("keeps a custom session directory", () => {
		const customDir = join(tempDir, "custom");
		const reopened = SessionManager.open(createSessionFile(projectA, customDir), customDir, projectB);

		expect(reopened.getSessionDir()).toBe(customDir);
		expect(reopened.getCustomSessionDir()).toBe(customDir);
		expect(reopened.usesDefaultSessionDir()).toBe(false);
	});

	it("treats the cwd's default pathname as flat when explicitly passed", () => {
		const defaultDirA = SessionManager.create(projectA).getSessionDir();
		const session = SessionManager.create(projectA, defaultDirA);

		expect(session.getSessionDir()).toBe(defaultDirA);
		expect(session.usesDefaultSessionDir()).toBe(false);
	});

	it("creates the session directory only when the first session file is written", () => {
		const file = createSessionFile(projectA);
		const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
		header.cwd = join(tempDir, "missing");
		writeFileSync(file, `${JSON.stringify(header)}\n`);
		const foldersBefore = readdirSync(getSessionsDir());

		const opened = SessionManager.open(file);
		expect(readdirSync(getSessionsDir())).toEqual(foldersBefore);

		opened.newSession();
		opened.appendMessage(userMsg("new"));
		expect(existsSync(opened.getSessionFile()!)).toBe(true);
	});
});

describe("SessionManager.setSessionFile with corrupted files", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("open with an expected session ID creates nothing for a missing folder", () => {
		const gone = join(tempDir, "gone");
		const restore = setSessionWriteGuard((_path, write) => write());
		try {
			expect(() =>
				SessionManager.open(join(gone, "session.jsonl"), tempDir, undefined, undefined, "expected-id"),
			).toThrow("Session file changed after lookup");
			expect(existsSync(gone)).toBe(false);
		} finally {
			restore();
		}
	});

	it.each([
		["a missing record", undefined],
		["an empty record", []],
		["another session", [{ type: "session", version: 1, id: "other-id", timestamp: "", cwd: "/" }]],
	] as [string, ReturnType<SessionStorageBackend["read"]>][])(
		"open with an expected session ID changes nothing in a storage backend with %s",
		(_case, entries) => {
			const calls: string[] = [];
			const unexpected = (name: string) => (): never => {
				calls.push(name);
				throw new Error(`Unexpected ${name}`);
			};
			const storage: SessionStorageBackend = {
				read: () => entries,
				prepareDirectory: () => void calls.push("prepareDirectory"),
				rewrite: () => void calls.push("rewrite"),
				append: unexpected("append"),
				list: unexpected("list"),
				createEntryId: () => "entry-id",
				archive: unexpected("archive"),
				rotate: unexpected("rotate"),
			};
			expect(() =>
				SessionManager.open(join(tempDir, "session.jsonl"), tempDir, undefined, storage, "expected-id"),
			).toThrow("Session file changed after lookup");
			expect(calls).toEqual([]);
		},
	);

	it("truncates and rewrites empty file with valid header", () => {
		const emptyFile = join(tempDir, "empty.jsonl");
		writeFileSync(emptyFile, "");

		const sm = SessionManager.open(emptyFile, tempDir);

		// Should have created a new session with valid header
		expect(sm.getSessionId()).toBeTruthy();
		expect(sm.getHeader()).toBeTruthy();
		expect(sm.getHeader()?.type).toBe("session");

		// File should now contain a valid header
		const content = readFileSync(emptyFile, "utf-8");
		const lines = content.trim().split("\n").filter(Boolean);
		expect(lines.length).toBe(1);
		const header = JSON.parse(lines[0]);
		expect(header.type).toBe("session");
		expect(header.id).toBe(sm.getSessionId());
	});

	it("throws and preserves non-empty file without valid header", () => {
		const noHeaderFile = join(tempDir, "no-header.jsonl");
		const originalContent =
			'{"type":"message","id":"abc","parentId":"orphaned","timestamp":"2025-01-01T00:00:00Z","message":{"role":"assistant","content":"test"}}\n';
		writeFileSync(noHeaderFile, originalContent);

		expect(() => SessionManager.open(noHeaderFile, tempDir)).toThrow(
			`Session file is not a valid ${APP_NAME} session: ${noHeaderFile}`,
		);
		expect(readFileSync(noHeaderFile, "utf-8")).toBe(originalContent);
	});

	it("throws and preserves non-session JSONL files", () => {
		const nonSessionFile = join(tempDir, "not-a-session.log");
		const originalContent = '{"type":"event","data":"not a session"}\n';
		writeFileSync(nonSessionFile, originalContent);

		expect(() => SessionManager.open(nonSessionFile, tempDir)).toThrow(
			`Session file is not a valid ${APP_NAME} session: ${nonSessionFile}`,
		);
		expect(readFileSync(nonSessionFile, "utf-8")).toBe(originalContent);
	});

	it("preserves explicit session file path when recovering from corrupted file", () => {
		const explicitPath = join(tempDir, "my-session.jsonl");
		writeFileSync(explicitPath, "");

		const sm = SessionManager.open(explicitPath, tempDir);

		// The session file path should be preserved
		expect(sm.getSessionFile()).toBe(explicitPath);
	});

	it("subsequent loads of initialized empty file work correctly", () => {
		const emptyFile = join(tempDir, "empty.jsonl");
		writeFileSync(emptyFile, "");

		const sm1 = SessionManager.open(emptyFile, tempDir);
		const sessionId = sm1.getSessionId();

		const sm2 = SessionManager.open(emptyFile, tempDir);
		expect(sm2.getSessionId()).toBe(sessionId);
		expect(sm2.getHeader()?.type).toBe("session");
	});
});

describe("SessionManager session file creation", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-session-persist-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("does not create a file for a session with only setup entries", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendModelChange("anthropic", "claude-sonnet-4-5");
		session.appendThinkingLevelChange("off");

		expect(existsSync(session.getSessionFile()!)).toBe(false);
	});

	// #10000: the first prompt must survive a first turn that never produces an assistant message
	it("creates the file when the first user message is appended", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendModelChange("anthropic", "claude-sonnet-4-5");
		session.appendMessage(userMsg("first question"));

		const file = session.getSessionFile()!;
		expect(readSessionFileRoles(file)).toEqual(["session", "model_change", "user"]);
		expect(SessionManager.open(file, tempDir).buildSessionContext().messages).toHaveLength(1);
	});

	it("appends later entries to the file without rewriting earlier ones", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("first question"));
		session.appendCustomEntry("preset-state", { name: "plan" });
		session.appendMessage(assistantMsg("first answer"));

		expect(readSessionFileRoles(session.getSessionFile()!)).toEqual(["session", "user", "custom", "assistant"]);
	});

	// #10166, #10661, #11460: a failed write must not leave later entries pointing to a missing parent
	it("does not keep an entry in memory when writing it fails", () => {
		const session = SessionManager.create(tempDir, tempDir);
		const firstId = session.appendMessage(userMsg("first question"));
		const file = session.getSessionFile()!;

		chmodSync(file, 0o444);
		expect(() => session.appendMessage(assistantMsg("lost answer"))).toThrow();
		expect(session.getLeafId()).toBe(firstId);
		expect(session.getEntries().map((entry) => entry.id)).toEqual([firstId]);

		chmodSync(file, 0o644);
		const secondId = session.appendMessage(assistantMsg("second answer"));
		expect(session.getEntry(secondId)?.parentId).toBe(firstId);

		const reopened = SessionManager.open(file, tempDir);
		expect(reopened.getBranch().map((entry) => entry.id)).toEqual([firstId, secondId]);
	});

	it("does not keep an entry in memory when creating the file fails", () => {
		const sessionDir = join(tempDir, "sessions");
		mkdirSync(sessionDir);
		const session = SessionManager.create(tempDir, sessionDir);
		const modelChangeId = session.appendModelChange("anthropic", "claude-sonnet-4-5");

		chmodSync(sessionDir, 0o555);
		try {
			expect(() => session.appendMessage(userMsg("first question"))).toThrow();
		} finally {
			chmodSync(sessionDir, 0o755);
		}
		expect(session.getLeafId()).toBe(modelChangeId);
		expect(session.getEntries().map((entry) => entry.id)).toEqual([modelChangeId]);

		session.appendMessage(userMsg("second question"));
		expect(readSessionFileRoles(session.getSessionFile()!)).toEqual(["session", "model_change", "user"]);
	});
});

describe("SessionManager listing abort", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "session-list-abort-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	// #11956
	it("does not crash when aborted after a file that is not a session was skipped", async () => {
		// Larger than one 64 KB stream chunk, so the file is still being read when the listing skips it.
		writeFileSync(join(tempDir, "other.jsonl"), `{"type":"other"}\n${"x".repeat(1024 * 1024)}\n`);
		const controller = new AbortController();
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		try {
			expect(await SessionManager.listAll(tempDir, undefined, controller.signal)).toEqual([]);
			// The session picker aborts its loads when it closes, after files were skipped.
			controller.abort();
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			process.off("uncaughtException", onUncaught);
		}
		expect(uncaught).toEqual([]);
	});
});

describe("public SessionManager location selection", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-session-resolver-"));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	it("filters a flat default-path alias by project for continue, list and exact-ID lookup", async () => {
		vi.stubEnv("PI_AGENT_HOME", root);
		const a = join(root, "a");
		const b = join(root, "b");
		const dir = projectSessionLocation(getSessionRoot(), a).path;
		vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", dir);
		mkdirSync(dir, { recursive: true });
		const aFile = join(dir, "2025-01-01T00-00-01_a.jsonl");
		for (const [file, cwd, id, timestamp] of [
			[aFile, a, "session-a", "2025-01-01T00:00:01Z"],
			[join(dir, "2025-01-01T00-00-02_b.jsonl"), b, "session-b", "2025-01-01T00:00:02Z"],
		]) {
			writeFileSync(
				file,
				`${JSON.stringify({ type: "session", version: 3, cwd, id, timestamp })}\n${JSON.stringify({ type: "message", id: "message", parentId: null, timestamp, message: userMsg(id) })}\n`,
			);
			utimesSync(file, new Date(timestamp), new Date(timestamp));
		}
		const resumed = SessionManager.continueRecent(a);
		expect(resumed.getSessionFile()).toBe(aFile);
		expect(resumed.getCustomSessionDir()).toBe(dir);
		expect((await SessionManager.list(a)).map(({ id }) => id)).toEqual(["session-a"]);
		expect(SessionManager.findById(a, "session-b")).toBeUndefined();
		expect(SessionManager.findById(a, "session-a")).toBe(aFile);
	});

	it("uses only a deliberately selected settings file for its default session location", () => {
		vi.stubEnv("PI_AGENT_HOME", join(root, "home"));
		vi.stubEnv("PI_AGENT_CODING_AGENT_DIR", root);
		const cwd = join(root, "project");
		writeFileSync(join(root, "settings.json"), '{"sessionDir":"shared"}');
		expect(SessionManager.create(cwd).usesDefaultSessionDir()).toBe(true);
		const selected = join(root, "chosen.json");
		writeFileSync(selected, '{"sessionDir":"./private-sessions"}');
		vi.stubEnv("PI_AGENT_SETTINGS_FILE", selected);
		expect(SessionManager.create(cwd).getSessionDir()).toBe(join(cwd, "private-sessions"));
	});

	it("lists all sessions from selected settings and refuses an invalid selection", async () => {
		const home = join(root, "product");
		const selected = join(root, "chosen.json");
		const sessions = join(root, "transcripts");
		vi.stubEnv("PI_AGENT_HOME", home);
		vi.stubEnv("PI_AGENT_SETTINGS_FILE", selected);
		writeFileSync(selected, JSON.stringify({ sessionDir: sessions }));
		const session = SessionManager.create(process.cwd());
		session.appendMessage(userMsg("fixture"));
		expect((await SessionManager.listAll()).map(({ id }) => id)).toEqual([session.getSessionId()]);
		const wrong = join(root, "file");
		writeFileSync(wrong, "marker");
		writeFileSync(selected, JSON.stringify({ sessionDir: wrong }));
		await expect(SessionManager.listAll()).rejects.toBeInstanceOf(LocationError);
		expect((await SessionManager.listAll(sessions)).map(({ id }) => id)).toEqual([session.getSessionId()]);
		expect(existsSync(home)).toBe(false);
	});

	it.each(["default", "flag", "environment", "selected settings"] as const)(
		"lists all sessions from the %s location after the startup folder is removed",
		async (source) => {
			const cwd = join(root, "project");
			const sessions = join(root, "transcripts");
			const settings = join(root, "selected.json");
			mkdirSync(cwd);
			vi.stubEnv("PI_AGENT_HOME", join(root, "product"));
			const session = SessionManager.create(cwd, source === "default" ? undefined : sessions);
			session.appendMessage(userMsg("fixture"));
			if (source === "environment") vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", sessions);
			if (source === "selected settings") {
				writeFileSync(settings, JSON.stringify({ sessionDir: sessions }));
				vi.stubEnv("PI_AGENT_SETTINGS_FILE", settings);
			}
			const bound = source === "flag" ? resolveLocations({ sessionDirFlag: sessions }) : undefined;
			rmSync(cwd, { recursive: true });
			const cwdSpy = vi.spyOn(process, "cwd").mockImplementation(() => {
				throw Object.assign(new Error("ENOENT: no such file or directory, uv_cwd"), { code: "ENOENT" });
			});
			try {
				const list = () => SessionManager.listAll();
				const discovered = await (bound ? withResolvedLocations(bound, list) : list());
				expect(discovered.map(({ id }) => id)).toEqual([session.getSessionId()]);
				if (source === "selected settings") {
					writeFileSync(settings, JSON.stringify({ sessionDir: settings }));
					await expect(list()).rejects.toBeInstanceOf(LocationError);
				}
			} finally {
				cwdSpy.mockRestore();
			}
		},
	);

	it("ignores a bound project's transcript directory for all-sessions listing", async () => {
		vi.stubEnv("PI_AGENT_HOME", join(root, "product"));
		const cwd = process.cwd();
		const projectDir = join(root, "project-only");
		const shared = SessionManager.create(cwd);
		shared.appendMessage(userMsg("fixture"));
		const separate = SessionManager.create(cwd, projectDir);
		separate.appendMessage(userMsg("fixture in the project directory"));
		const locations = resolveLocations();
		await withResolvedLocations(locations, async () => {
			expect(resolveSessionLocation(locations, cwd, projectDir).source).toBe("project settings");
			expect((await SessionManager.listAll()).map(({ id }) => id)).toEqual([shared.getSessionId()]);
		});
	});

	it("refuses a wrong-kind environment override without opening the default root", async () => {
		const home = join(root, "product");
		const invalid = join(root, "file");
		vi.stubEnv("PI_AGENT_HOME", home);
		vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", invalid);
		writeFileSync(invalid, "marker");
		const cwd = join(root, "project");
		for (const open of [
			() => SessionManager.create(cwd),
			() => SessionManager.continueRecent(cwd),
			() => SessionManager.findById(cwd, "session"),
		]) {
			expect(open).toThrow("PI_AGENT_CODING_AGENT_SESSION_DIR");
		}
		await expect(SessionManager.list(cwd)).rejects.toThrow("PI_AGENT_CODING_AGENT_SESSION_DIR");
		expect(existsSync(home)).toBe(false);
		expect(readFileSync(invalid, "utf8")).toBe("marker");
	});
});

describe("SessionManager depth", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "session-depth-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function source(depth: number | undefined): string {
		const path = join(tempDir, "source.jsonl");
		const header = { type: "session", version: 3, id: "source", timestamp: new Date(0).toISOString(), cwd: tempDir };
		const entry = { type: "message", id: "a", parentId: null, timestamp: header.timestamp, message: userMsg("hi") };
		writeFileSync(path, `${JSON.stringify({ ...header, rlmDepth: depth })}\n${JSON.stringify(entry)}\n`);
		return path;
	}

	it.each([0, 1, undefined])("keeps source depth %s through open, fork and branch", (depth) => {
		const path = source(depth);
		const bytes = readFileSync(path, "utf8");
		expect(SessionManager.open(path, tempDir).getHeader()?.rlmDepth).toBe(depth);
		expect(SessionManager.continueRecent(tempDir, tempDir).getHeader()?.rlmDepth).toBe(depth);
		expect(SessionManager.forkFrom(path, tempDir, tempDir).getHeader()?.rlmDepth).toBe(depth);
		const branched = SessionManager.open(path, tempDir);
		branched.createBranchedSession("a");
		expect(branched.getHeader()?.rlmDepth).toBe(depth);
		expect(readFileSync(path, "utf8")).toBe(bytes);
	});

	it("does not mark a file it has to initialize on open", () => {
		const empty = join(tempDir, "empty.jsonl");
		writeFileSync(empty, "");
		expect(SessionManager.open(empty, tempDir).getHeader()?.rlmDepth).toBeUndefined();
		expect(SessionManager.open(join(tempDir, "missing.jsonl"), tempDir).getHeader()?.rlmDepth).toBeUndefined();
	});
});
