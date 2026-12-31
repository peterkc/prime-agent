import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	acquireSessionLease,
	bindSessionWriterLease,
	SESSION_LEASES_ENABLED_ENV,
} from "../../src/core/session-lease.js";
import { canonicalStoragePath, sessionArchivePath } from "../../src/core/session-storage-paths.js";
import * as atomicFile from "../../src/utils/atomic-file.js";
import { assistantMsg, userMsg } from "../utilities.js";

const streaming = vi.hoisted(() => ({ threshold: undefined as number | undefined }));
vi.mock("../../src/core/session-rotation-state.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/core/session-rotation-state.js")>();
	return {
		...actual,
		get SESSION_ROTATION_THRESHOLD_BYTES() {
			return streaming.threshold ?? actual.SESSION_ROTATION_THRESHOLD_BYTES;
		},
		get SESSION_STREAMING_LOAD_THRESHOLD_BYTES() {
			return streaming.threshold ?? actual.SESSION_STREAMING_LOAD_THRESHOLD_BYTES;
		},
	};
});

const nextUuids = vi.hoisted((): string[] => []);
vi.mock("crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("crypto")>();
	return { ...actual, randomUUID: () => nextUuids.shift() ?? actual.randomUUID() };
});

const fullReadCounter = vi.hoisted(() => ({
	suffix: undefined as string | undefined,
	count: 0,
	archiveReads: 0,
	archiveFullReads: 0,
	archiveStats: 0,
}));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		statSync: ((path: Parameters<typeof actual.statSync>[0], options?: never) => {
			if (String(path).includes("/archive/")) fullReadCounter.archiveStats++;
			return actual.statSync(path, options);
		}) as typeof actual.statSync,
		openSync: ((path: Parameters<typeof actual.openSync>[0], flags: string | number, mode?: number) => {
			if (String(path).includes("/archive/")) fullReadCounter.archiveReads++;
			return actual.openSync(path, flags, mode);
		}) as typeof actual.openSync,
		readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], options?: never) => {
			if (String(path).includes("/archive/")) {
				fullReadCounter.archiveReads++;
				fullReadCounter.archiveFullReads++;
			}
			// Suffix match: repair resolves the realpath (/private/var vs /var on macOS).
			if (fullReadCounter.suffix !== undefined && String(path).endsWith(fullReadCounter.suffix)) {
				fullReadCounter.count++;
			}
			return actual.readFileSync(path, options);
		}) as typeof actual.readFileSync,
	};
});

import { findAgentTraceFiles } from "../../src/core/agent-traces.js";
import { computeOwnAndTotalUsage, loadContextTreeChildFromDisk } from "../../src/core/context-tree.js";
import {
	appendCustomMessageToExistingFile,
	appendSessionInfoToExistingFile,
	appendSessionStateToExistingFile,
	type FileEntry,
	findMostRecentSessionForCwd,
	loadEntriesFromFile,
	loadEntriesFromFileAsync,
	migrateSessionEntries,
	readSessionInfo,
	resolveSessionRlmDepth,
	SESSION_ROTATION_THRESHOLD_BYTES,
	SessionManager,
} from "../../src/core/session-manager.js";
import { sessionUsageSummaryFrom } from "../../src/core/usage.js";

describe("loadEntriesFromFile", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	const HEADER = '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}';
	const MESSAGE =
		'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}';

	it.each<[string, string | undefined, string[]]>([
		["a missing file", undefined, []],
		["a file without a session header", `${MESSAGE}\n`, []],
		["a valid session file", `${HEADER}\n${MESSAGE}\n`, ["session", "message"]],
		[
			"a file with a malformed line between valid ones",
			`${HEADER}\nnot valid json\n${MESSAGE}\n`,
			["session", "message"],
		],
	])("loads %s", (_label, content, expectedTypes) => {
		const file = join(tempDir, "session.jsonl");
		if (content !== undefined) writeFileSync(file, content);

		expect(loadEntriesFromFile(file).map((entry) => entry.type)).toEqual(expectedTypes);
	});

	it("yields while parsing a multi-megabyte session below the streaming threshold", async () => {
		const file = join(tempDir, "buffered.jsonl");
		writeFileSync(
			file,
			[
				'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}',
				JSON.stringify({
					type: "message",
					id: "1",
					parentId: null,
					timestamp: "2025-01-01T00:00:01Z",
					message: { role: "user", content: "x".repeat(5 * 1024 * 1024), timestamp: 1 },
				}),
			].join("\n"),
		);
		const setImmediateSpy = vi.spyOn(globalThis, "setImmediate");
		try {
			const entries = await loadEntriesFromFileAsync(file, { streamThresholdBytes: Number.MAX_SAFE_INTEGER });
			expect(entries).toHaveLength(2);
			expect(setImmediateSpy).toHaveBeenCalled();
		} finally {
			setImmediateSpy.mockRestore();
		}
	});

	it("streams large sessions with the same parsing semantics as the Buffer loader", async () => {
		const file = join(tempDir, "streamed.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\r\n' +
				"\r\n" +
				"not valid json\n" +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"héllo 世界","timestamp":1}}',
		);

		const streamed = await loadEntriesFromFileAsync(file, { streamThresholdBytes: 0 });
		expect(streamed).toEqual(loadEntriesFromFile(file));
	});

	it("only treats LF bytes as JSONL record boundaries", async () => {
		const file = join(tempDir, "unicode-separators.jsonl");
		const content = "before\u2028middle\u2029after";
		writeFileSync(
			file,
			[
				'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}',
				JSON.stringify({
					type: "message",
					id: "1",
					parentId: null,
					timestamp: "2025-01-01T00:00:01Z",
					message: { role: "user", content, timestamp: 1 },
				}),
			].join("\n"),
		);

		const streamed = await loadEntriesFromFileAsync(file, { streamThresholdBytes: 0 });
		expect(streamed).toEqual(loadEntriesFromFile(file));
		expect(streamed[1]).toMatchObject({ type: "message", message: { content } });
		expect((await readSessionInfo(file))?.firstMessage).toBe(content);
	});

	it("streams a multi-megabyte JSONL record without losing following entries", async () => {
		const file = join(tempDir, "large-record.jsonl");
		const largeContent = "x".repeat(2 * 1024 * 1024);
		writeFileSync(
			file,
			[
				'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}',
				JSON.stringify({
					type: "message",
					id: "1",
					parentId: null,
					timestamp: "2025-01-01T00:00:01Z",
					message: { role: "user", content: largeContent, timestamp: 1 },
				}),
				'{"type":"message","id":"2","parentId":"1","timestamp":"2025-01-01T00:00:02Z","message":{"role":"user","content":"after","timestamp":2}}',
			].join("\n"),
		);

		const entries = await loadEntriesFromFileAsync(file, { streamThresholdBytes: 0 });
		expect(entries).toHaveLength(3);
		expect(entries[2]).toMatchObject({ type: "message", id: "2" });
	});
});

describe("session tree metadata", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-tree-test-${Date.now()}-${Math.random()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(tempDir, { recursive: true, force: true });
	});

	/** Writes a legacy JSONL header (no rlmDepth unless supplied) and returns the file path. */
	function writeLegacySession(relativePath: string, header: Record<string, unknown>): string {
		const file = join(tempDir, relativePath);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(
			file,
			`${JSON.stringify({ type: "session", timestamp: "2025-01-01T00:00:00Z", cwd: tempDir, ...header })}\n`,
		);
		return file;
	}

	function headerOf(file: string): Record<string, unknown> {
		return JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "{}");
	}

	it.each(["2.5", "2oops", "9007199254740993"])("rejects invalid RLM_DEPTH value %s", (value) => {
		vi.stubEnv("RLM_DEPTH", value);
		expect(() => SessionManager.create(tempDir, tempDir)).toThrow("RLM_DEPTH must be a non-negative integer");
	});

	// An unsafe parent depth must not be persisted as a derived child depth.
	it.each<[number, number | undefined]>([
		[2, 3],
		[Number.MAX_SAFE_INTEGER, undefined],
	])("derives a child depth from parent depth %s", async (parentDepth, expected) => {
		const parent = SessionManager.create(tempDir, tempDir);
		parent.newSession({ rlmDepth: parentDepth });
		parent.flushNow();
		const parentFile = parent.getSessionFile();
		if (!parentFile) throw new Error("Missing parent session file");

		const child = SessionManager.create(tempDir, tempDir);
		child.newSession({ parentSession: parentFile });
		child.flushNow();
		const childFile = child.getSessionFile();
		if (!childFile) throw new Error("Missing child session file");

		expect(child.getHeader()?.rlmDepth).toBe(expected);
		expect(headerOf(childFile)).toMatchObject({ parentSession: parentFile });
		expect(headerOf(childFile).rlmDepth).toBe(expected);
		expect(await readSessionInfo(childFile)).toMatchObject({ parentSessionPath: parentFile });
	});

	// A legacy source (no rlmDepth) resolves to root depth on both reference edges.
	it.each([0, 2, undefined])("copies source depth %s across branch and fork reference edges", (depth) => {
		const source = SessionManager.create(tempDir, tempDir);
		source.newSession({ rlmDepth: depth });
		const leafId = source.appendMessage({ role: "user", content: "fork here", timestamp: 1 });
		source.flushNow();
		const sourceFile = source.getSessionFile();
		if (!sourceFile) throw new Error("Missing source session file");
		const expected = depth ?? 0;

		expect(SessionManager.forkFrom(sourceFile, tempDir, tempDir).getHeader()?.rlmDepth).toBe(expected);

		const branched = SessionManager.open(sourceFile, tempDir);
		branched.createBranchedSession(leafId);
		expect(branched.getHeader()?.rlmDepth).toBe(expected);
	});

	it("leaves derived child depth unknown when a legacy parent has no depth", () => {
		const parentFile = writeLegacySession("legacy-parent.jsonl", { id: "parent" });
		const child = SessionManager.create(tempDir, tempDir);
		child.newSession({ parentSession: parentFile });

		expect(child.getHeader()).toMatchObject({ parentSession: parentFile });
		expect(child.getHeader()?.rlmDepth).toBeUndefined();
	});

	it("infers root depth when materializing a legacy fork", () => {
		const session = SessionManager.inMemory(tempDir);
		session.newSession({ parentSession: join(tempDir, "legacy-parent.jsonl"), rlmDepth: undefined });

		const header = headerOf(session.materializeSessionFile(tempDir));

		expect(header).toMatchObject({ parentSession: join(tempDir, "legacy-parent.jsonl"), rlmDepth: 0 });
	});

	/**
	 * Legacy depth inference: nested `sub-*` directories under the session root
	 * count as depth, a readable parent header wins over path inference, and a
	 * persisted depth wins over both.
	 */
	it.each<[string, () => { header: Record<string, unknown>; file: string; expected: number }]>([
		[
			"counts nested subagent directories",
			() => ({
				header: { parentSession: join(tempDir, "missing-parent.jsonl") },
				file: join(tempDir, "session-artifacts", "root", "sub-1234abcd", "sub-deadbeef", "child.jsonl"),
				expected: 2,
			}),
		],
		[
			"ignores a matching segment outside the trailing subagent path",
			() => ({
				header: { parentSession: join(tempDir, "missing-parent.jsonl") },
				file: join(tempDir, "sub-deadbeef", "sessions", "child.jsonl"),
				expected: 0,
			}),
		],
		[
			"prefers the parent header depth over path inference",
			() => ({
				header: { parentSession: writeLegacySession("parent.jsonl", { id: "parent", rlmDepth: 4 }) },
				file: join(tempDir, "sub-1234abcd", "sub-deadbeef", "child.jsonl"),
				expected: 5,
			}),
		],
		[
			"resolves relative parent paths from each legacy session directory",
			() => {
				writeLegacySession("grandparent.jsonl", { id: "grandparent", rlmDepth: 4 });
				writeLegacySession("parent.jsonl", { id: "parent", parentSession: "grandparent.jsonl" });
				return {
					header: { parentSession: "../parent.jsonl" },
					file: join(tempDir, "sub-1234abcd", "child.jsonl"),
					expected: 5,
				};
			},
		],
		[
			"prefers a valid persisted depth over path inference",
			() => ({
				header: { parentSession: join(tempDir, "parent.jsonl"), rlmDepth: 7 },
				file: join(tempDir, "sub-1234abcd", "sub-deadbeef", "session.jsonl"),
				expected: 7,
			}),
		],
	])("resolveSessionRlmDepth %s", (_label, build) => {
		const { header, file, expected } = build();

		expect(resolveSessionRlmDepth(header, file)).toBe(expected);
	});

	/** Reading or opening a legacy session infers its depth; only open() backfills it on disk. */
	it.each<[string, { setup: () => string; expected: number }]>([
		[
			"a nested subagent child",
			{
				// The parent file is missing, so only the nested path carries the depth.
				setup: () =>
					writeLegacySession(join("session-artifacts", "root", "sub-1234abcd", "sub-deadbeef", "child.jsonl"), {
						id: "child",
						parentSession: join(tempDir, "missing-parent.jsonl"),
					}),
				expected: 2,
			},
		],
		[
			"a legacy fork with a readable source depth",
			{
				setup: () => {
					const sourceFile = writeLegacySession("source.jsonl", { id: "source", rlmDepth: 2 });
					return writeLegacySession("fork.jsonl", { id: "fork", parentSession: sourceFile });
				},
				expected: 2,
			},
		],
		[
			"a legacy fork whose source is missing",
			{
				setup: () => writeLegacySession("fork.jsonl", { id: "fork", parentSession: join(tempDir, "source.jsonl") }),
				expected: 0,
			},
		],
	])("infers and backfills the depth of %s on open", async (_label, { setup, expected }) => {
		const file = setup();

		expect(resolveSessionRlmDepth(headerOf(file), file)).toBe(expected);
		expect((await readSessionInfo(file))?.rlmDepth).toBe(expected);
		// readSessionInfo must not rewrite the file.
		expect(headerOf(file).rlmDepth).toBeUndefined();

		expect(SessionManager.open(file).getHeader()?.rlmDepth).toBe(expected);
		expect(headerOf(file).rlmDepth).toBe(expected);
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

	// The suspicion gate must keep clean opens at ONE full read (the loader's own).
	it.each([
		[
			"a clean large session",
			(): string[] => {
				const filler = "x".repeat(2048);
				const lines: string[] = [];
				for (let index = 0; index < 2000; index++) {
					lines.push(
						JSON.stringify({
							type: "message",
							id: `m${index}`,
							parentId: index === 0 ? null : `m${index - 1}`,
							message: { role: "user", content: filler, timestamp: index },
						}),
					);
				}
				return lines;
			},
		],
		[
			"a benign trailing blank line",
			(): string[] => [
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					message: { role: "user", content: "hi", timestamp: 1 },
				}),
				"",
			],
		],
	])("opens %s with exactly one full read", (_name, buildLines) => {
		const file = join(tempDir, "gate.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "gate-session",
			timestamp: "2026-01-01T00:00:00Z",
			cwd: "/tmp",
		};
		writeFileSync(file, `${[JSON.stringify(header), ...buildLines()].join("\n")}\n`);
		fullReadCounter.suffix = "gate.jsonl";
		fullReadCounter.count = 0;

		try {
			SessionManager.open(file, tempDir);
			expect(fullReadCounter.count).toBe(1);
		} finally {
			fullReadCounter.suffix = undefined;
		}
	});

	it("repairs crash damage at open: torn tail truncated, zero-filled record recovered, appends stay separate lines", () => {
		const file = join(tempDir, "crashed.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "crashed-session",
			timestamp: "2026-01-01T00:00:00Z",
			cwd: "/tmp",
		};
		const kept = {
			type: "message",
			id: "m1",
			parentId: null,
			message: { role: "user", content: "kept", timestamp: 1 },
		};
		const zeroFilled = {
			type: "message",
			id: "m2",
			parentId: "m1",
			message: { role: "user", content: "recovered", timestamp: 2 },
		};
		const damaged = `${JSON.stringify(header)}\n${JSON.stringify(kept)}\n\u0000\u0000\u0000\u0000${JSON.stringify(zeroFilled)}\n{"type":"message","id":"torn`;
		writeFileSync(file, damaged);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			const sm = SessionManager.open(file, tempDir);
			expect(sm.getHeader()?.id).toBe("crashed-session");
			expect(sm.getEntries().map((entry) => entry.id)).toEqual(["m1", "m2"]);
			sm.appendMessage({ role: "user", content: "after crash", timestamp: 3 });
			sm.flushNow();

			const lines = readFileSync(file, "utf-8").split("\n").filter(Boolean);
			const parsed = lines.map((line) => JSON.parse(line));
			expect(parsed.map((entry) => entry.id ?? entry.type)).toEqual([
				"crashed-session",
				"m1",
				"m2",
				expect.any(String),
			]);
			expect(parsed.at(-1)?.message?.content).toBe("after crash");
			expect(errorSpy).toHaveBeenCalledTimes(1);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("repairs a damaged transcript through its symlink alias at the real file", () => {
		const realFile = join(tempDir, "real.jsonl");
		const alias = join(tempDir, "alias.jsonl");
		const header = { type: "session", version: 3, id: "sym-session", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" };
		writeFileSync(realFile, `${JSON.stringify(header)}\n{"type":"message","id":"torn`);
		chmodSync(realFile, 0o600);
		symlinkSync(realFile, alias);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			SessionManager.open(alias, tempDir);
			expect(lstatSync(alias).isSymbolicLink()).toBe(true);
			const repaired = readFileSync(realFile, "utf-8");
			expect(repaired.endsWith("\n")).toBe(true);
			expect(repaired).not.toContain("torn");
			expect(statSync(realFile).mode & 0o777).toBe(0o600);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it.each<[string, string]>([
		["an empty file", ""],
		["a file of zeros", "\0".repeat(4096)],
		["blank lines", " \t\r\n\n"],
	])("starts a new session in %s at the explicit path", (_label, content) => {
		const file = join(tempDir, "recovered.jsonl");
		writeFileSync(file, content);

		const sm = SessionManager.open(file, tempDir);

		expect(sm.getSessionFile()).toBe(file);
		expect(sm.getSessionId()).toBeTruthy();
		expect(sm.getHeader()?.type).toBe("session");
		const persisted = readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
		expect(persisted).toHaveLength(1);
		expect(JSON.parse(persisted[0])).toMatchObject({ type: "session", id: sm.getSessionId() });
		// Reopening the recovered file resumes the same session.
		expect(SessionManager.open(file, tempDir).getSessionId()).toBe(sm.getSessionId());
	});

	const sessionHeader = (extra: object = {}) =>
		JSON.stringify({
			type: "session",
			version: 3,
			id: "zero-header",
			timestamp: "2026-01-01T00:00:00Z",
			cwd: "/tmp",
			...extra,
		});
	const message = (id: string) =>
		`${JSON.stringify({ type: "message", id, parentId: null, message: { role: "user", content: id, timestamp: 1 } })}\n`;
	it.each<[string, string]>([
		["a damaged first line", `{"type":"session","id":"cut\n${message("m1")}${message("m2")}`],
		["a header without an ID", `{"type":"session"}\n${message("m1")}`],
		["no header", message("m1")],
		// The repair of a torn last line must not touch a file that is then refused.
		["a damaged first line and a torn last line", `damaged\n${message("m1")}{"type":"message","id":"torn`],
		["text without a newline", "notes"],
		["text after a large block of zeros", `${"\0".repeat(70 * 1024)}notes`],
	])("refuses a file with %s and leaves it unchanged (peterkc/prime-agent#816)", async (_label, content) => {
		const file = join(tempDir, "headerless.jsonl");
		writeFileSync(file, content);
		const refusal = `Session file has no valid session header: ${file}`;

		expect(() => SessionManager.open(file, tempDir)).toThrow(refusal);
		await expect(SessionManager.openAsync(file, tempDir)).rejects.toThrow(refusal);
		expect(() => appendSessionInfoToExistingFile(file, "renamed", tempDir)).toThrow(refusal);
		expect(readFileSync(file, "utf-8")).toBe(content);
	});

	it.each<[string, Buffer, string]>([
		[
			"an object before the header once its zeros are removed",
			Buffer.from(`\0{}\n${sessionHeader()}\n${message("m1").trimEnd()}`),
			"Session file has no valid session header",
		],
		[
			"a zero-prefixed header with invalid rotation data and a torn last line",
			Buffer.from(`\0${sessionHeader({ rotation: {} })}\n${message("m1")}{"type":"message","id":"torn`),
			"Unsafe rotated session identity",
		],
		[
			"an invalid byte that Latin-1 reads as a blank",
			Buffer.from([0x00, 0xa0, 0x0a]),
			"Session file has no valid session header",
		],
	])("does not repair or replace a file with %s (peterkc/prime-agent#816)", async (_label, content, refusal) => {
		const file = join(tempDir, "unrepairable.jsonl");
		writeFileSync(file, content);

		expect(() => SessionManager.open(file, tempDir)).toThrow(refusal);
		await expect(SessionManager.openAsync(file, tempDir)).rejects.toThrow(refusal);
		expect(() => appendSessionInfoToExistingFile(file, "renamed", tempDir)).toThrow(refusal);
		expect(readFileSync(file).equals(content)).toBe(true);
	});

	it("still recovers a zero-filled header (peterkc/prime-agent#816)", () => {
		const file = join(tempDir, "zero-header.jsonl");
		writeFileSync(file, `\0\0\0\0${sessionHeader()}\n${message("m1")}`);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			const sm = SessionManager.open(file, tempDir);
			expect(sm.getSessionId()).toBe("zero-header");
			expect(sm.getEntries().map((entry) => entry.id)).toEqual(["m1"]);
		} finally {
			errorSpy.mockRestore();
		}
	});
});

describe("session info usage totals", () => {
	it("scan and resident computation agree on whole-file own spend, forks and attributions included", async () => {
		const tempDir = join(tmpdir(), `session-usage-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		try {
			const usage = (input: number, output: number, cost: number, cacheRead = 10, cacheWrite = 5) => ({
				input,
				output,
				cacheRead,
				cacheWrite,
				totalTokens: input + output,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
			});
			const msg = (id: string, parentId: string | null, role: string, u?: unknown) =>
				({ type: "message", id, parentId, message: { role, content: "x", timestamp: 1, usage: u } }) as const;
			const file = join(tempDir, "usage.jsonl");
			const lines = [
				{ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" },
				msg("m1", null, "user"),
				msg("m2", "m1", "assistant", usage(1000, 200, 0.5)),
				// On-disk original usage; the loader folds the aggregate below onto it in memory.
				msg("m3", "m1", "assistant", usage(2000, 300, 1.0)),
				{
					type: "child_usage_attributed",
					id: "a1",
					parentId: "m3",
					targetId: "m3",
					childUsage: usage(500, 100, 0.4),
					aggregateUsage: usage(2500, 400, 1.4, 20, 10),
				},
				{
					type: "compaction",
					id: "c1",
					parentId: "m3",
					summary: "compacted",
					firstKeptEntryId: "m3",
					tokensBefore: 5000,
					usage: usage(100, 20, 0.05),
				},
				{
					type: "branch_summary",
					id: "b1",
					parentId: "c1",
					fromId: "m1",
					summary: "left",
					usage: usage(60, 8, 0.02),
				},
			];
			writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);

			const entries = SessionManager.open(file).getEntries();
			const resident = sessionUsageSummaryFrom(computeOwnAndTotalUsage(entries, entries).ownUsage);

			const scanned = (await readSessionInfo(file))?.usage;
			expect(scanned).toMatchObject({ inputTokens: 3220, outputTokens: 528 });
			expect(scanned?.cost).toBeCloseTo(1.57);
			expect(resident).toEqual(scanned);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

describe("readSessionInfo incremental scans", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-scan-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	const header = { type: "session", version: 3, id: "scan1", timestamp: "2026-01-01T00:00:00Z", cwd: "/tmp" };
	const msg = (id: string, parentId: string | null, role: string, text: string) => ({
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:01Z",
		message: { role, content: text, timestamp: 1 },
	});
	const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;

	it("scans the last recorded model from model_change entries and assistant messages", async () => {
		const file = join(tempDir, "model.jsonl");
		writeFileSync(
			file,
			[
				line(header),
				line({ type: "model_change", id: "mc1", parentId: null, provider: "openai", modelId: "gpt-4o" }),
				line(msg("m1", "mc1", "user", "hi")),
				line({
					type: "message",
					id: "m2",
					parentId: "m1",
					message: {
						role: "assistant",
						content: "x",
						timestamp: 1,
						provider: "prime-inference",
						model: "glm-4.7",
					},
				}),
			].join(""),
		);
		expect((await readSessionInfo(file))?.model).toEqual({ provider: "prime-inference", modelId: "glm-4.7" });

		const bare = join(tempDir, "bare.jsonl");
		writeFileSync(bare, line(header));
		expect((await readSessionInfo(bare))?.model).toBeUndefined();
	});

	it("coalesces concurrent unchanged readers and gives post-append readers the fresh snapshot", async () => {
		const file = join(tempDir, "serialized.jsonl");
		let content = line(header);
		for (let i = 0; i < 20000; i++) {
			content += line(msg(`m${i}`, i === 0 ? null : `m${i - 1}`, "user", `filler message ${i} ${"x".repeat(120)}`));
		}
		writeFileSync(file, content);

		const [first, second] = await Promise.all([readSessionInfo(file), readSessionInfo(file)]);
		expect(first?.messageCount).toBe(20000);
		expect(second).toBe(first);

		const early = readSessionInfo(file);
		// Let the scan stat the file and start streaming before the append.
		await new Promise((resolveTick) => setImmediate(resolveTick));
		appendFileSync(file, line(msg("late", "m19999", "assistant", "post-append entry")));
		const late = await readSessionInfo(file);
		expect(late?.messageCount).toBe(20001);
		expect((await early)?.messageCount).toBeLessThanOrEqual(20001);
	});

	it("resumes from the scanned offset: prefix never re-read, torn tail folded exactly once", async () => {
		const file = join(tempDir, "incremental.jsonl");
		const torn = line(msg("m2", "m1", "assistant", "answer"));
		writeFileSync(file, line(header) + line(msg("m1", null, "user", "original question")) + torn.slice(0, 20));
		expect((await readSessionInfo(file))?.messageCount).toBe(1);

		// Same-length positional write into the scanned prefix, keeping the inode:
		// outside the writer model, so consumed bytes are never re-read.
		const position = readFileSync(file, "utf8").indexOf("original question");
		const fd = openSync(file, "r+");
		try {
			writeSync(fd, Buffer.from("modified question"), 0, 17, position);
		} finally {
			closeSync(fd);
		}
		appendFileSync(file, torn.slice(20));

		const info = await readSessionInfo(file);
		expect(info?.messageCount).toBe(2);
		expect(info?.firstMessage).toBe("original question");
	});

	// The rename row preserves the 16 bytes before the old offset, so only the
	// replaced inode identifies it; the truncate row keeps the inode, so only
	// the changed prefix tail does.
	it.each([
		{ mode: "rename", first: "name variant AAAA", rewrittenFirst: "name variant BBBB" },
		{ mode: "truncate", first: "first draft AAAAAA", rewrittenFirst: "rewritten opening line" },
	])("rescans from byte 0 after a grown $mode rewrite", async ({ mode, first, rewrittenFirst }) => {
		const file = join(tempDir, `${mode}-rewrite.jsonl`);
		writeFileSync(
			file,
			line(header) + line(msg("m1", null, "user", first)) + line(msg("m2", "m1", "assistant", "stable reply")),
		);
		expect((await readSessionInfo(file))?.firstMessage).toBe(first);

		const rewritten =
			line(header) +
			line(msg("m1", null, "user", rewrittenFirst)) +
			line(msg("m2", "m1", "assistant", "stable reply")) +
			line(msg("m3", "m2", "assistant", "appended"));
		if (mode === "rename") {
			const tempPath = join(tempDir, "rewrite.tmp");
			writeFileSync(tempPath, rewritten);
			renameSync(tempPath, file);
		} else {
			writeFileSync(file, rewritten);
		}

		const info = await readSessionInfo(file);
		expect(info?.messageCount).toBe(3);
		expect(info?.firstMessage).toBe(rewrittenFirst);
	});

	it("invalidates scanned bytes after crash repair and resumes later appends", async () => {
		const file = join(tempDir, "repaired-scan.jsonl");
		writeFileSync(
			file,
			line(header) +
				line(msg("m1", null, "user", "kept")) +
				"\0\0" +
				line(msg("m2", "m1", "user", "recovered")) +
				'{"type":"message","id":"torn',
		);
		expect((await readSessionInfo(file))?.messageCount).toBe(1);
		const manager = SessionManager.open(file, tempDir);
		expect((await readSessionInfo(file))?.messageCount).toBe(2);
		manager.appendMessage({ role: "user", content: "after repair", timestamp: 3 });
		manager.flushNow();
		const scanned = await readSessionInfo(file);
		expect(scanned?.messageCount).toBe(3);
		expect(scanned?.allMessagesText).toContain("recovered");
		expect(scanned?.allMessagesText).toContain("after repair");
	});

	it("evicts scan state when the file disappears so a recreated file rescans", async () => {
		const file = join(tempDir, "recreated.jsonl");
		writeFileSync(file, line(header) + line(msg("m1", null, "user", "before delete")));
		const fixedTime = new Date("2026-01-02T00:00:00Z");
		utimesSync(file, fixedTime, fixedTime);
		expect((await readSessionInfo(file))?.firstMessage).toBe("before delete");

		rmSync(file);
		expect(await readSessionInfo(file)).toBeNull();

		writeFileSync(file, line(header) + line(msg("m1", null, "user", "after recreate")));
		utimesSync(file, fixedTime, fixedTime);
		expect((await readSessionInfo(file))?.firstMessage).toBe("after recreate");
	});
	describe("tool-result entries counted from their headers", () => {
		const prompt = line(header) + line(msg("u", null, "user", "hello")) + line(msg("a", "u", "assistant", "reply"));
		const tool = (idFirst = false, tear = false, payload = "x") =>
			`${idFirst ? `{"id":"t1","parentId":"a1","timestamp":"${header.timestamp}","type":"message",` : `{"type":"message","id":"t1","parentId":"a1","timestamp":"${header.timestamp}",`}"message":{"role":"toolResult","content":"${payload}"${tear ? "],}\n" : "}\n"}`;
		const scan = (body: string) => {
			const file = join(tempDir, "counted.jsonl");
			writeFileSync(file, body);
			return readSessionInfo(file);
		};
		const shadowed = `{"type":"message","meta":{"message":{"role":"toolResult"}},"message":{"role":"user","content":"kept","timestamp":1}}`;
		const boundary = (length: number) =>
			`{"type":"message","id":"${"x".repeat(length)}","parentId":null,"timestamp":"${header.timestamp}","message":{"role":"user","content":"kept","timestamp":1}}`;
		const boundaryId = 512 - 19 - boundary(0).indexOf('"message":{"role":"');
		it.each([
			["an unparsed tool result", prompt + tool(false, true), 3, "hello reply"],
			["an oversized tool result", prompt + tool(false, false, "y".repeat(1024 * 1024)), 3, "hello reply"],
			["id-first tool results", prompt + tool(true) + tool(true, true), 4, "hello reply"],
			["a container before the role marker", `${line(header)}${shadowed}\n`, 1, "kept"],
			["the role at the prefix boundary", `${line(header)}${boundary(boundaryId)}\n`, 1, "kept"],
		])("counts %s from its header", async (_case, body, messageCount, allMessagesText) => {
			expect(await scan(body)).toMatchObject({ messageCount, allMessagesText });
		});
		it("drops a damaged session whose first entry is a tool result, even when a header follows", async () => {
			expect(await scan(line(msg("t1", null, "toolResult", "x")) + line(header))).toBeNull();
			expect(await SessionManager.listAll(undefined, tempDir)).toEqual([]);
		});
	});
});
describe("migrateSessionEntries", () => {
	const assistant = {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		api: "test",
		provider: "test",
		model: "test",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		stopReason: "stop",
		timestamp: 2,
	};

	it("stamps the current version and links v1 entries into a parent chain", () => {
		const entries = [
			{ type: "session", id: "sess-1", timestamp: "2025-01-01T00:00:00Z", cwd: "/tmp" },
			{ type: "message", timestamp: "2025-01-01T00:00:01Z", message: { role: "user", content: "hi", timestamp: 1 } },
			{ type: "message", timestamp: "2025-01-01T00:00:02Z", message: assistant },
		] as unknown as FileEntry[];

		migrateSessionEntries(entries);

		const [header, first, second] = entries as unknown as Array<Record<string, unknown>>;
		// v3 is current after the hookMessage->custom migration.
		expect(header!.version).toBe(3);
		expect(String(first!.id)).toHaveLength(8);
		expect(first!.parentId).toBeNull();
		expect(String(second!.id)).toHaveLength(8);
		expect(second!.parentId).toBe(first!.id);
	});

	it("peterkc/prime-agent#805 gives v1 entries unique ids when a random id repeats", () => {
		nextUuids.push("aaaaaaaa", "bbbbbbbb", "aaaaaaaa", "cccccccc");
		const entries = [
			{ type: "session", id: "sess-1", timestamp: "2025-01-01T00:00:00Z", cwd: "/tmp" },
			...["one", "two", "three"].map((content) => ({
				type: "message",
				timestamp: "2025-01-01T00:00:01Z",
				message: { role: "user", content, timestamp: 1 },
			})),
		] as unknown as FileEntry[];

		migrateSessionEntries(entries);

		expect(nextUuids).toEqual([]);
		expect(entries.slice(1)).toMatchObject([
			{ id: "aaaaaaaa", parentId: null },
			{ id: "bbbbbbbb", parentId: "aaaaaaaa" },
			{ id: "cccccccc", parentId: "bbbbbbbb" },
		]);
	});

	it("is idempotent for entries that already carry ids", () => {
		const entries = [
			{ type: "session", id: "sess-1", version: 2, timestamp: "2025-01-01T00:00:00Z", cwd: "/tmp" },
			{
				type: "message",
				id: "abc12345",
				parentId: null,
				timestamp: "2025-01-01T00:00:01Z",
				message: { role: "user", content: "hi", timestamp: 1 },
			},
			{
				type: "message",
				id: "def67890",
				parentId: "abc12345",
				timestamp: "2025-01-01T00:00:02Z",
				message: assistant,
			},
		] as unknown as FileEntry[];

		migrateSessionEntries(entries);

		const [, first, second] = entries as unknown as Array<Record<string, unknown>>;
		expect(first!.id).toBe("abc12345");
		expect(second!.id).toBe("def67890");
		expect(second!.parentId).toBe("abc12345");
	});
});
describe("archive admission", () => {
	it("keeps unreadable cyclic aliases absent from readonly scanners", async () => {
		const root = mkdtempSync(join(tmpdir(), "scanner-cycle-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const a = join(root, "a");
		const b = join(root, "b");
		symlinkSync(b, a);
		symlinkSync(a, b);
		expect(await readSessionInfo(a)).toBeNull();
		expect(findMostRecentSessionForCwd(a, root)).toBeNull();
		expect(await SessionManager.listAll(undefined, a)).toEqual([]);
		expect(await findAgentTraceFiles(a)).toEqual([]);
	});
	it.each([
		["archive", "project", "sessions", "live.jsonl"],
		["archive", "not-a-uuid", "x.jsonl"],
	])("keeps ordinary paths outside the archive identity: %s", (...parts) => {
		const root = mkdtempSync(join(tmpdir(), "ordinary-archive-name-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const path = join(root, ...parts);
		mkdirSync(join(path, ".."), { recursive: true });
		const header = `${JSON.stringify({ type: "session", version: 3, id: "sdk-custom-id", timestamp: "2026-11-02", cwd: root, rlmDepth: 0, opaque: { preserved: true } })}\n`;
		writeFileSync(path, header);
		const manager = SessionManager.open(path);
		const id = manager.appendSessionInfo("ordinary append");
		expect(readFileSync(path, "utf8")).toBe(`${header}${JSON.stringify(manager.getEntry(id))}\n`);
		expect(manager.getHeader()?.rotation).toBeUndefined();
		expect(existsSync(join(path, "..", "archive"))).toBe(false);
	});
	it.each(["valid", "corrupt", "missing"])(
		"refuses %s archive files through every manager/metadata/lease admission",
		async (kind) => {
			const root = mkdtempSync(join(tmpdir(), "archive-admission-"));
			onTestFinished(() => rmSync(root, { recursive: true, force: true }));
			const sessions = join(root, "sessions");
			const agentDir = join(root, "agent");
			const archiveDir = join(sessions, "archive", "019a3e10-1234-7123-8123-123456789abc");
			const archive = join(archiveDir, "0.jsonl");
			mkdirSync(archiveDir, { recursive: true });
			if (kind !== "missing")
				writeFileSync(
					archive,
					kind === "corrupt"
						? '{"type":"session"'
						: `${JSON.stringify({ type: "session", version: 3, id: "019a3e10-1234-7123-8123-123456789abc", timestamp: "2026-11-02", cwd: root })}\n`,
				);
			const parentAlias = join(root, "parent-alias");
			const fileAlias = join(sessions, "alias.jsonl");
			symlinkSync(archiveDir, parentAlias);
			symlinkSync(archive, fileAlias);
			const before = existsSync(archive) ? readFileSync(archive) : undefined;
			const listing = readdirSync(archiveDir);
			const manager = SessionManager.inMemory(root);
			for (const path of [archive, relative(process.cwd(), archive), fileAlias, join(parentAlias, "0.jsonl")]) {
				expect(() => SessionManager.open(path, join(root, "must-not-create"))).toThrow(/archive/);
				await expect(SessionManager.openAsync(path)).rejects.toThrow(/archive/);
				expect(() => manager.setSessionFile(path)).toThrow(/archive/);
				expect(() => SessionManager.forkFrom(path, root, join(root, "forks"))).toThrow(/archive/);
				expect(() => appendSessionInfoToExistingFile(path, "rename", agentDir)).toThrow(/archive/);
				expect(() => appendSessionStateToExistingFile(path, { status: "crash" }, agentDir)).toThrow(/archive/);
				expect(() =>
					appendCustomMessageToExistingFile(path, "interruption", "notice", false, {}, agentDir),
				).toThrow(/archive/);
				for (const enabled of ["0", "1"])
					expect(() => acquireSessionLease(path, agentDir, { [SESSION_LEASES_ENABLED_ENV]: enabled })).toThrow(
						/archive/,
					);
				expect(await readSessionInfo(path)).toBeNull();
			}
			expect(() => SessionManager.create(root, archiveDir)).toThrow(/archive/);
			expect(() => SessionManager.continueRecent(root, archiveDir)).toThrow(/archive/);
			expect(() => manager.materializeSessionFile(archiveDir)).toThrow(/archive/);
			const normal = join(sessions, "normal.jsonl");
			const child = join(root, "session-artifacts", "root", "sub-deadbeef", "child.jsonl");
			const header = `${JSON.stringify({ type: "session", version: 3, id: "normal", timestamp: "2026-11-02", cwd: root })}\n`;
			writeFileSync(normal, header);
			expect(() => SessionManager.forkFrom(normal, root, join(archiveDir, "must-not-create"))).toThrow(/archive/);
			expect(existsSync(join(archiveDir, "must-not-create"))).toBe(false);
			mkdirSync(join(child, ".."), { recursive: true });
			writeFileSync(child, header);
			expect(await findAgentTraceFiles(sessions)).toEqual([normal, child].sort());
			expect(await findAgentTraceFiles(archiveDir)).toEqual([]);
			expect(loadContextTreeChildFromDisk(archiveDir, () => 1000)).toBeUndefined();
			await expect(SessionManager.listAll(undefined, archiveDir)).resolves.toEqual([]);
			expect(findMostRecentSessionForCwd(archiveDir, root)).toBeNull();
			expect(existsSync(agentDir)).toBe(false);
			expect(existsSync(join(root, "must-not-create"))).toBe(false);
			expect(existsSync(join(root, "forks"))).toBe(false);
			expect(readdirSync(archiveDir)).toEqual(listing);
			if (before) expect(readFileSync(archive).equals(before)).toBe(true);
			else expect(existsSync(archive)).toBe(false);
		},
	);
});
function lookupFixture(directory: string, count: number) {
	const manager = SessionManager.create(directory, join(directory, "sessions"));
	const ids = Array.from({ length: count }, (_, i) =>
		manager.appendMessage(i % 2 ? assistantMsg("reply") : userMsg("user")),
	);
	const agentDir = join(directory, "agent");
	const lease = acquireSessionLease(manager.getSessionFile()!, agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" });
	bindSessionWriterLease(manager, lease);
	let keep = "";
	onTestFinished(() => lease?.release());
	for (let segment = 0; segment < 2; segment++) {
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "pad",
			toolName: "fixture",
			content: [{ type: "text", text: "x".repeat(SESSION_ROTATION_THRESHOLD_BYTES) }],
			isError: false,
			timestamp: 1,
		});
		keep = manager.appendMessage(userMsg("keep"));
		manager.appendMessage(assistantMsg("answer"));
		const compact = manager.appendCompaction("summary", keep, 100);
		expect(manager.rotateAfterCompaction(compact, agentDir).status).toBe("rotated");
	}
	return { path: manager.getSessionFile()!, id: manager.getSessionId(), first: ids[0], last: ids.at(-1)!, keep };
}
describe("streamed session rotation", () => {
	function fixture({ oldText = "x".repeat(70 * 1024), stateBytes = 0, realThreshold = false } = {}) {
		const directory = mkdtempSync(join(tmpdir(), "streamed-rotation-"));
		onTestFinished(() => {
			streaming.threshold = undefined;
			rmSync(directory, { recursive: true, force: true });
		});
		if (!realThreshold) streaming.threshold = 4096;
		const manager = SessionManager.create(directory, join(directory, "sessions"));
		manager.appendMessage(userMsg("start"));
		manager.appendMessage(assistantMsg("answer"));
		const padding = manager.appendMessage(userMsg(oldText));
		if (stateBytes > 0) manager.appendCustomEntry("retained state", { padding: "x".repeat(stateBytes) });
		const kept = manager.appendMessage(userMsg("keep"));
		manager.appendMessage(assistantMsg("last answer"));
		const compaction = manager.appendCompaction("summary", kept, 100);
		const path = manager.getSessionFile()!;
		const archive = sessionArchivePath(path, manager.getSessionId(), 0);
		const agentDir = join(directory, "agent");
		const lease = acquireSessionLease(path, agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" });
		onTestFinished(() => lease?.release());
		function rotate(opened: SessionManager, compactionId = compaction) {
			bindSessionWriterLease(opened, lease);
			return opened.rotateAfterCompaction(compactionId, agentDir);
		}
		return { manager, path, padding, kept, archive, rotate, directory };
	}

	it("peterkc/prime-agent#419 skips a mostly retained log over 32 MiB without changing files", () => {
		const f = fixture({ realThreshold: true, stateBytes: SESSION_ROTATION_THRESHOLD_BYTES });
		const original = readFileSync(f.path);
		const diagnostic = vi.spyOn(console, "error");
		onTestFinished(() => diagnostic.mockRestore());
		expect(original.length).toBeGreaterThan(32 * 1024 * 1024);
		expect(f.rotate(f.manager)).toMatchObject({ status: "skipped", reason: expect.stringContaining("25%") });
		expect(readFileSync(f.path).equals(original)).toBe(true);
		expect(existsSync(join(f.manager.getSessionDir(), "archive"))).toBe(false);
		expect(diagnostic).not.toHaveBeenCalled();
	});

	it.each([
		{ label: "one byte below", extra: 1, status: "skipped" },
		{ label: "exactly at", extra: 0, status: "rotated" },
	])("peterkc/prime-agent#419 checks rotation $label the 25% limit", ({ extra, status }) => {
		const f = fixture({ oldText: "x".repeat(2048), stateBytes: 1 });
		const raw = readFileSync(f.path, "utf8");
		let cut = false;
		let removableBytes = 0;
		for (const line of raw.trimEnd().split("\n")) {
			const row = JSON.parse(line);
			if (row.id === f.kept) cut = true;
			if (!cut && row.type === "message") removableBytes += Buffer.byteLength(`${line}\n`);
		}
		const wantedSize = 4 * removableBytes + extra;
		const padding = "x".repeat(wantedSize - Buffer.byteLength(raw) + 1);
		writeFileSync(f.path, raw.replace('"padding":"x"', `"padding":"${padding}"`));
		expect(statSync(f.path).size).toBe(wantedSize);
		expect(f.rotate(SessionManager.open(f.path)).status).toBe(status);
		expect(existsSync(f.archive)).toBe(status === "rotated");
	});

	it("peterkc/prime-agent#419 rotates when multibyte text supplies enough removable bytes", () => {
		const f = fixture({ oldText: "\u{1f4a1}".repeat(1024), stateBytes: 8192 });
		const original = readFileSync(f.path);
		expect(f.rotate(f.manager)).toEqual({ status: "rotated", segment: 1 });
		expect(readFileSync(f.archive).equals(original)).toBe(true);
		expect(f.manager.getEntries().some((entry) => entry.id === f.padding)).toBe(false);
	});

	it("peterkc/prime-agent#419 rotates after repeated compactions build up enough old messages", () => {
		const f = fixture({ oldText: "short", stateBytes: 8192 });
		const { manager } = f;
		expect(f.rotate(manager).status).toBe("skipped");
		manager.appendMessage(userMsg("short again"));
		expect(f.rotate(manager, manager.appendCompaction("next", f.kept, 100)).status).toBe("skipped");
		const old = manager.appendMessage(userMsg("x".repeat(8192)));
		const kept = manager.appendMessage(userMsg("keep next"));
		const compact = manager.appendCompaction("next", kept, 100);
		const original = readFileSync(f.path);
		expect(f.rotate(manager, compact)).toEqual({ status: "rotated", segment: 1 });
		expect(readFileSync(f.archive).equals(original)).toBe(true);
		expect(manager.getEntries().some((entry) => entry.id === old)).toBe(false);
	});

	it("peterkc/prime-agent#419 skips without reading a missing archive but still refuses an eligible rotation", () => {
		const f = fixture({ stateBytes: 8192 });
		const { manager } = f;
		expect(f.rotate(manager).status).toBe("rotated");
		rmSync(f.archive);
		const small = manager.appendCompaction("next", f.kept, 100);
		const original = readFileSync(f.path);
		expect(f.rotate(manager, small)).toMatchObject({ status: "skipped", reason: expect.stringContaining("25%") });
		expect(readFileSync(f.path).equals(original)).toBe(true);
		manager.appendMessage(userMsg("x".repeat(8192)));
		const kept = manager.appendMessage(userMsg("keep next"));
		const big = manager.appendCompaction("next", kept, 100);
		const beforeRefusal = readFileSync(f.path);
		expect(f.rotate(manager, big)).toMatchObject({ status: "failed", reason: expect.stringContaining("archive") });
		expect(readFileSync(f.path).equals(beforeRefusal)).toBe(true);
		expect(readdirSync(dirname(f.archive))).toEqual([]);
	});

	it("peterkc/prime-agent#419 forks a skipped log without losing older entries", () => {
		const f = fixture({ oldText: "old evidence", stateBytes: 8192 });
		const original = readFileSync(f.path);
		expect(f.rotate(f.manager).status).toBe("skipped");
		const fork = SessionManager.forkFrom(f.path, f.directory, join(f.directory, "fork"));
		expect(fork.getEntry(f.padding)).toEqual(f.manager.getEntry(f.padding));
		expect(fork.buildSessionContext()).toEqual(f.manager.buildSessionContext());
		expect(readFileSync(f.path).equals(original)).toBe(true);
	});

	it("still refuses a nonshrinking replacement when restart accounting exceeds the removed rows", () => {
		const f = fixture({ oldText: "short" });
		for (let i = 0; i < 24; i++) f.manager.appendMessage({ ...assistantMsg(""), content: [] });
		const keep = f.manager.appendMessage(userMsg("keep next"));
		const compact = f.manager.appendCompaction("next", keep, 100);
		const original = readFileSync(f.path);
		expect(f.rotate(f.manager, compact)).toMatchObject({
			status: "failed",
			reason: expect.stringContaining("Retained session state cannot shrink"),
		});
		expect(readFileSync(f.path).equals(original)).toBe(true);
		expect(existsSync(f.archive)).toBe(false);
	});

	it("rotates without a whole-file read and records the exact archive digest", () => {
		const f = fixture();
		const original = readFileSync(f.path);
		expect(original.length).toBeGreaterThan(SESSION_ROTATION_THRESHOLD_BYTES);
		fullReadCounter.suffix = f.path;
		fullReadCounter.count = 0;
		onTestFinished(() => {
			fullReadCounter.suffix = undefined;
		});
		expect(f.rotate(f.manager)).toEqual({ status: "rotated", segment: 1 });
		expect(fullReadCounter.count).toBe(0);
		expect(f.manager.getHeader()?.rotation?.archives).toEqual([
			{ segment: 0, bytes: original.length, sha256: createHash("sha256").update(original).digest("hex") },
		]);
		expect(readFileSync(f.archive).equals(original)).toBe(true);
		expect(statSync(f.path).size).toBeLessThan(original.length);
	});

	it.each([
		["invalid UTF-8", "Stored session segment is not valid UTF-8"],
		["different in-memory entry", "Active session entries changed; reopen before rotation"],
	])("refuses an oversized segment with %s without publishing an archive", (kind, reason) => {
		const f = fixture();
		const bytes = readFileSync(f.path);
		let opened = f.manager;
		if (kind === "invalid UTF-8") {
			bytes[bytes.indexOf("xxxxxxxx")] = 0xff;
			writeFileSync(f.path, bytes);
			opened = SessionManager.open(f.path);
		} else {
			const entry = opened.getEntry(f.padding);
			if (entry?.type !== "message") throw new Error("missing fixture message");
			entry.message = userMsg("y".repeat(70 * 1024));
		}
		expect(f.rotate(opened)).toEqual({ status: "failed", step: "snapshot", reason });
		expect(existsSync(f.archive)).toBe(false);
		expect(readFileSync(f.path).equals(bytes)).toBe(true);
	});

	function withChangedMessage(original: Buffer): Buffer {
		const changed = Buffer.from(original);
		const offset = changed.indexOf("xxxxxxxx");
		if (offset < 0) throw new Error("missing fixture message text");
		changed[offset] = "y".charCodeAt(0);
		return changed;
	}

	it.each([
		["archive", "Archive bytes differ before publication"],
		["active", "Active generation changed before publication"],
	] as const)("refuses %s publication when its input bytes change", (target, reason) => {
		const f = fixture();
		const original = readFileSync(f.path);
		const changed = withChangedMessage(original);
		const activePath = canonicalStoragePath(f.path);
		const destination = target === "archive" ? f.archive : activePath;
		const write = atomicFile.writeFileAtomicSync;
		const writer = vi.spyOn(atomicFile, "writeFileAtomicSync").mockImplementation((path, data, options) => {
			if (path !== destination) return write(path, data, options);
			return write(path, data, {
				...options,
				beforeRename: (temp) => {
					writeFileSync(target === "archive" ? temp : activePath, changed);
					options?.beforeRename?.(temp);
				},
			});
		});
		onTestFinished(() => writer.mockRestore());

		expect(f.rotate(f.manager)).toEqual({ status: "failed", step: `${target} publication`, reason });
		if (target === "archive") {
			expect(existsSync(f.archive)).toBe(false);
			expect(readFileSync(f.path).equals(original)).toBe(true);
		} else {
			expect(readFileSync(f.archive).equals(original)).toBe(true);
			expect(readFileSync(f.path).equals(changed)).toBe(true);
		}
	});

	it("refuses a cold lookup after a same-length edit to valid archive JSONL", () => {
		const f = fixture();
		expect(f.rotate(f.manager)).toEqual({ status: "rotated", segment: 1 });
		writeFileSync(f.archive, withChangedMessage(readFileSync(f.archive)));
		const reopened = SessionManager.open(f.path);
		expect(() => reopened.getEntry(f.padding)).toThrow(/Committed session archive digest differs/);
	});

	it("decodes a four-byte UTF-8 character split across chunks", () => {
		const f = fixture();
		const bytes = readFileSync(f.path);
		const point = "💡";
		const offset = 64 * 1024 - 2;
		expect(bytes.subarray(offset, offset + 4).toString()).toBe("xxxx");
		bytes.write(point, offset);
		writeFileSync(f.path, bytes);
		const opened = SessionManager.open(f.path);
		const entry = opened.getEntry(f.padding);
		if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("missing fixture user message");
		const split = offset - bytes.indexOf("xxxxxxxx");
		expect(entry.message.content).toBe(`${"x".repeat(split)}${point}${"x".repeat(70 * 1024 - split - 4)}`);
		expect(f.rotate(opened)).toEqual({ status: "rotated", segment: 1 });
		expect(readFileSync(f.archive).equals(bytes)).toBe(true);
	});

	it("streams large active loads and cold archive lookups after rotation", () => {
		const f = fixture();
		fullReadCounter.suffix = f.path;
		fullReadCounter.count = 0;
		onTestFinished(() => {
			fullReadCounter.suffix = undefined;
		});
		const opened = SessionManager.open(f.path);
		expect(fullReadCounter.count).toBe(0);
		const archived = opened.getEntry(f.padding);
		expect(archived?.type).toBe("message");
		expect(f.rotate(opened)).toEqual({ status: "rotated", segment: 1 });
		fullReadCounter.archiveFullReads = 0;
		const reopened = SessionManager.open(f.path);
		expect(reopened.getEntries().some((entry) => entry.id === f.padding)).toBe(false);
		expect(reopened.getEntry(f.padding)).toEqual(archived);
		expect(fullReadCounter.archiveFullReads).toBe(0);
	});
});

describe("bounded lookup work", () => {
	it.each([2000, 4000])(
		"visits relevant ancestry linearly through two segments and fork-of-fork (%i entries)",
		(size) => {
			const directory = mkdtempSync(join(tmpdir(), "lookup-work-"));
			onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
			const parse = JSON.parse;
			let visits = 0,
				restartParses = 0;
			const parser = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
				const value = parse(text, reviver);
				if (value && typeof value === "object") {
					if (value.type === "rotation_state") restartParses++;
					if (typeof value.id === "string" && Object.hasOwn(value, "parentId")) {
						const parent = value.parentId;
						Object.defineProperty(value, "parentId", {
							enumerable: true,
							configurable: true,
							get() {
								visits++;
								return parent;
							},
							set(v) {
								Object.defineProperty(value, "parentId", {
									value: v,
									writable: true,
								});
							},
						});
					}
				}
				return value;
			});
			onTestFinished(() => parser.mockRestore());
			const f = lookupFixture(directory, size);
			const first = SessionManager.forkFrom(f.path, directory, join(directory, "fork1"));
			const second = SessionManager.forkFrom(first.getSessionFile()!, directory, join(directory, "fork2"));
			const cold = SessionManager.open(second.getSessionFile()!);
			visits = 0;
			restartParses = 0;
			Object.assign(fullReadCounter, { archiveReads: 0, archiveStats: 0 });
			expect(cold.isEntryOnBranch(f.first)).toBe(true);
			expect(visits).toBeLessThan(size * 40);
			expect(restartParses).toBeLessThan(30);
			expect(fullReadCounter.archiveReads).toBe(2);
			expect(fullReadCounter.archiveStats).toBe(2);
			const coldWork = {
				visits,
				restartParses,
				archiveReads: fullReadCounter.archiveReads,
				archiveStats: fullReadCounter.archiveStats,
			};
			visits = 0;
			restartParses = 0;
			Object.assign(fullReadCounter, { archiveReads: 0, archiveStats: 0 });
			expect(cold.isEntryOnBranch(f.last)).toBe(true);
			expect(visits).toBe(0);
			expect(restartParses).toBe(0);
			expect(fullReadCounter.archiveReads).toBe(0);
			expect(fullReadCounter.archiveStats).toBe(2);
			const local = cold.appendCustomEntry("local", {});
			expect(cold.isEntryOnBranch(local)).toBe(true);
			cold.branch(f.keep);
			expect(cold.isEntryOnBranch(local)).toBe(false);
			const branch = cold.appendCustomEntry("other branch", {});
			expect(SessionManager.open(second.getSessionFile()!).isEntryOnBranch(branch)).toBe(true);
			const later = first.appendCustomEntry("after cutoff", {});
			expect(cold.isEntryOnBranch(later)).toBe(false);
			expect(cold.isEntryOnBranch(f.first)).toBe(true);
			console.log(
				`lookup-work size=${size} cold=${JSON.stringify(coldWork)} bound=${size * 40} warm_visits=0 archives_per_operation=2`,
			);
		},
	);
	it.each(["missing", "corrupt"])("returns active hits with no archive I/O when archives are %s", (kind) => {
		const directory = mkdtempSync(join(tmpdir(), "active-hit-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		const f = lookupFixture(directory, 20);
		const manager = SessionManager.open(f.path);
		const archive = sessionArchivePath(f.path, f.id, 0);
		if (kind === "missing") rmSync(archive);
		else writeFileSync(archive, "corrupt");
		Object.assign(fullReadCounter, { archiveReads: 0, archiveStats: 0 });
		expect(manager.getEntry(f.keep)?.id).toBe(f.keep);
		expect(manager.isEntryOnBranch(f.keep)).toBe(true);
		expect(fullReadCounter.archiveReads).toBe(0);
		expect(fullReadCounter.archiveStats).toBe(0);
		expect(() => manager.getEntry(f.first)).toThrow(/archive/);
		expect(() => manager.isEntryOnBranch(f.first)).toThrow(/archive/);
		expect(() => manager.createBranchedSession(manager.getLeafId()!)).toThrow(/archive/);
	});
});
