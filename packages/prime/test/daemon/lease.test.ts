// Exercise writer admission and conservative recovery on disposable session files.
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockSync } from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireSessionLease, isRenameTargetContention, SessionAlreadyActiveError } from "../../src/daemon/lease.ts";

import { DaemonStorage } from "../../src/daemon/storage.ts";
import { getProcessStartId } from "../../src/orphan-process-journal.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const directory of tempDirs.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function createTempDir(): string {
	const directory = mkdtempSync(join(tmpdir(), "prime-session-lease-test-"));
	tempDirs.push(directory);
	return directory;
}

function fixture() {
	const sessionPath = join(realpathSync(createTempDir()), "session.jsonl");
	const directory = `${sessionPath}.lock`;
	const ownerFile = join(directory, "owner.json");
	return { sessionPath, directory, ownerFile };
}

function plantOwner(record: ReturnType<typeof fixture>, pid: number, processStartId?: string): void {
	mkdirSync(record.directory);
	writeFileSync(
		record.ownerFile,
		JSON.stringify({ version: 1, token: "old", pid, processStartId, sessionPath: record.sessionPath, createdAt: "" }),
	);
}

describe("session listing", () => {
	function listing() {
		const dir = createTempDir();
		const lease = acquireSessionLease(join(dir, "good.jsonl"));
		const storage = new DaemonStorage(lease);
		try {
			storage.createHeader(dir, "good", 0, 1);
		} finally {
			lease.release();
		}
		return { dir, storage };
	}
	it("lists valid sessions beside unreadable transcripts", () => {
		const { dir, storage } = listing();
		writeFileSync(join(dir, "bad.jsonl"), "{broken\n{}\n");
		writeFileSync(join(dir, "no-header.jsonl"), '{"type":"session_info"}\n');
		expect(storage.list(dir).map((s) => s.id)).toEqual(["good"]);
	});
	it("ignores a non-string session name", () => {
		const { dir, storage } = listing();
		writeFileSync(join(dir, "good.jsonl"), '{"type":"session_info","name":42}\n', { flag: "a" });
		expect(storage.list(dir)).toMatchObject([{ id: "good", name: undefined }]);
	});
	it("lists other sessions when a transcript disappears after read", () => {
		const { dir, storage } = listing();
		const gone = join(dir, "gone.jsonl");
		writeFileSync(gone, readFileSync(join(dir, "good.jsonl")));
		const read = storage.read.bind(storage);
		vi.spyOn(storage, "read").mockImplementation((path) => {
			const entries = read(path);
			if (path === gone) rmSync(gone);
			return entries;
		});
		expect(storage.list(dir).map((s) => s.path)).toEqual([join(dir, "good.jsonl")]);
	});
	it("summarizes valid text beside malformed messages", () => {
		const { dir, storage } = listing();
		const file = join(dir, "good.jsonl");
		const messages = [undefined, { role: "user" }, { role: "user", content: "hello" }];
		writeFileSync(file, messages.map((message) => JSON.stringify({ type: "message", message })).join("\n") + "\n", {
			flag: "a",
		});
		expect(storage.list(dir)).toMatchObject([{ id: "good", firstMessage: "hello", allMessagesText: "hello" }]);
	});
});
describe("session leases", () => {
	it("refuses another daemon's agent folder without changing owner or transcript", () => {
		const { sessionPath, ownerFile } = fixture();
		writeFileSync(sessionPath, "original transcript\n");
		vi.stubEnv("PRIME_AGENT_CODING_AGENT_DIR", createTempDir());
		try {
			const first = acquireSessionLease(sessionPath);
			try {
				const owner = readFileSync(ownerFile, "utf8");
				expect(JSON.parse(owner)).toMatchObject({
					pid: process.pid,
					processStartId: getProcessStartId(process.pid),
				});
				vi.stubEnv("PRIME_AGENT_CODING_AGENT_DIR", createTempDir());
				expect(() => acquireSessionLease(sessionPath)).toThrowError(
					expect.objectContaining({
						name: "SessionAlreadyActiveError",
						code: "session_already_active",
						sessionPath,
					}),
				);
				expect(readFileSync(sessionPath, "utf8")).toBe("original transcript\n");
				expect(readFileSync(ownerFile, "utf8")).toBe(owner);
			} finally {
				first.release();
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("admits a new writer after release and never revives the released handle", () => {
		const { sessionPath, directory } = fixture();
		const first = acquireSessionLease(sessionPath);
		first.assertHeld();
		first.release();
		expect(existsSync(directory)).toBe(false);
		const second = acquireSessionLease(sessionPath);
		try {
			expect(() => first.assertHeld()).toThrow("not held");
			first.release();
			second.assertHeld();
		} finally {
			second.release();
		}
	});

	it("a superseded handle may neither write nor remove the replacement owner", () => {
		const { sessionPath, ownerFile } = fixture();
		const lease = acquireSessionLease(sessionPath);
		const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
		const replacement = JSON.stringify({ ...owner, token: "replacement" });
		writeFileSync(ownerFile, replacement);
		expect(() => lease.assertHeld()).toThrow("not held");
		lease.release();
		expect(readFileSync(ownerFile, "utf8")).toBe(replacement);
	});

	it.each([true, false])("follows session symlinks (target exists: %s)", (exists) => {
		const { sessionPath } = fixture();
		if (exists) writeFileSync(sessionPath, "");
		const alias = `${sessionPath}.alias`;
		symlinkSync(sessionPath, alias, "file");
		const first = acquireSessionLease(alias);
		try {
			expect(first.sessionPath).toBe(sessionPath);
			expect(() => acquireSessionLease(sessionPath)).toThrow(SessionAlreadyActiveError);
		} finally {
			first.release();
		}
	});

	it("reclaims a lease whose owner process is gone", () => {
		const record = fixture();
		plantOwner(record, 2_147_483_647);
		const lease = acquireSessionLease(record.sessionPath);
		try {
			lease.assertHeld();
		} finally {
			lease.release();
		}
	});

	it("reclaims a lease after PID reuse", () => {
		const record = fixture();
		const id = getProcessStartId(process.pid);
		expect(id).toBeDefined();
		plantOwner(record, process.pid, `${id}0`);
		const lease = acquireSessionLease(record.sessionPath);
		try {
			lease.assertHeld();
		} finally {
			lease.release();
		}
	});

	it("does not treat an incomparable start ID as proof of death", () => {
		const record = fixture();
		plantOwner(record, process.pid, "other-provider:123");
		expect(() => acquireSessionLease(record.sessionPath)).toThrow(SessionAlreadyActiveError);
	});

	it.each(["unreadable", "missing", "corrupt", "partial"] as const)("preserves a lock with a %s owner", (kind) => {
		const { sessionPath, directory, ownerFile } = fixture();
		mkdirSync(directory);
		const invalid = kind === "partial" ? '{"version":1,"token":"orphan"}' : "not json";
		if (kind === "unreadable") mkdirSync(ownerFile);
		if (kind === "corrupt" || kind === "partial") writeFileSync(ownerFile, invalid);
		const reason = kind === "corrupt" || kind === "partial" ? "Corrupt" : "Could not read";
		expect(() => acquireSessionLease(sessionPath)).toThrow(reason);
		expect(existsSync(directory)).toBe(true);
		if (kind === "unreadable") expect(lstatSync(ownerFile).isDirectory()).toBe(true);
		else if (kind === "missing") expect(existsSync(ownerFile)).toBe(false);
		else expect(readFileSync(ownerFile, "utf8")).toBe(invalid);
	});

	it("reports guard contention as a coordination failure", () => {
		const { sessionPath, directory } = fixture();
		const unlock = lockSync(directory, { realpath: false, lockfilePath: `${directory}.guard`, stale: 5000 });
		const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
		try {
			expect(() => acquireSessionLease(sessionPath)).toThrow("Could not coordinate session lease");
			expect(existsSync(directory)).toBe(false);
		} finally {
			wait.mockRestore();
			unlock();
		}
	});

	it("isRenameTargetContention returns true for EEXIST and ENOTEMPTY", () => {
		expect(isRenameTargetContention(tmpdir(), "EEXIST")).toBe(true);
		expect(isRenameTargetContention(tmpdir(), "ENOTEMPTY")).toBe(true);
	});

	it("isRenameTargetContention returns false for EPERM on a nonexistent target", () => {
		const dir = createTempDir();
		const missing = join(dir, "nonexistent.lock");
		// Target does not exist, so EPERM is a real permission error.
		// No existing target and platform does not matter for that case.
		expect(isRenameTargetContention(missing, "EPERM", "win32")).toBe(false);
	});

	it("isRenameTargetContention returns true for EPERM on an existing target", () => {
		const dir = createTempDir();
		const target = join(dir, "existing.lock");
		mkdirSync(target, { recursive: true });
		// Target exists, so EPERM from renameSync means contention on Windows.
		expect(isRenameTargetContention(target, "EPERM", "win32")).toBe(true);
		expect(isRenameTargetContention(target, "EPERM", "darwin")).toBe(false);
		expect(isRenameTargetContention(target, "EPERM", "linux")).toBe(false);
	});

	it("isRenameTargetContention returns true for EACCES on an existing target", () => {
		const dir = createTempDir();
		const target = join(dir, "existing-eacces.lock");
		mkdirSync(target, { recursive: true });
		expect(isRenameTargetContention(target, "EACCES", "win32")).toBe(true);
		expect(isRenameTargetContention(target, "EACCES", "darwin")).toBe(false);
		expect(isRenameTargetContention(target, "EACCES", "linux")).toBe(false);
	});

	it("isRenameTargetContention returns false for EACCES on a nonexistent target", () => {
		const dir = createTempDir();
		const missing = join(dir, "missing-eacces.lock");
		expect(isRenameTargetContention(missing, "EACCES", "win32")).toBe(false);
	});

	it("isRenameTargetContention returns false for unrelated error codes", () => {
		expect(isRenameTargetContention(tmpdir(), "EIO")).toBe(false);
		expect(isRenameTargetContention(tmpdir(), "EBUSY")).toBe(false);
		expect(isRenameTargetContention(tmpdir(), undefined)).toBe(false);
	});
});
