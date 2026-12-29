import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { getMissingSessionCwdIssue, MissingSessionCwdError } from "../src/core/session-cwd.js";
import { acquireSessionLease } from "../src/core/session-lease.js";
import { SessionManager } from "../src/core/session-manager.js";
import { createSessionManager } from "../src/main.js";

function createTempDir(name: string): string {
	const dir = join(tmpdir(), `${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function writeSessionFile(path: string, cwd: string): void {
	writeFileSync(
		path,
		`${JSON.stringify({
			type: "session",
			version: 3,
			id: "session-id",
			timestamp: new Date().toISOString(),
			cwd,
		})}\n`,
	);
}

describe("session cwd handling", () => {
	const cleanupPaths: string[] = [];

	afterEach(() => {
		vi.unstubAllEnvs();
		for (const path of cleanupPaths.splice(0)) {
			rmSync(path, { recursive: true, force: true });
		}
	});

	it("throws a controlled error before runtime creation when the stored cwd is missing", async () => {
		const fallbackCwd = createTempDir("pi-session-cwd-runtime");
		const sessionDir = createTempDir("pi-session-cwd-runtime-session-dir");
		const sessionFile = join(sessionDir, "session.jsonl");
		cleanupPaths.push(fallbackCwd, sessionDir);
		writeSessionFile(sessionFile, join(fallbackCwd, "does-not-exist"));

		let createRuntimeCalled = false;
		const createRuntime: CreateAgentSessionRuntimeFactory = async () => {
			createRuntimeCalled = true;
			throw new Error("should not be called");
		};

		await expect(
			createAgentSessionRuntime(createRuntime, {
				cwd: fallbackCwd,
				agentDir: fallbackCwd,
				sessionManager: SessionManager.open(sessionFile),
			}),
		).rejects.toBeInstanceOf(MissingSessionCwdError);
		expect(createRuntimeCalled).toBe(false);
	});

	// Readonly startup must never repair, migrate, or follow-and-rewrite the transcript on disk.
	it.each([2, 3])(
		"reads version %s resume files without repairing, migrating, or changing symlinks",
		async (version) => {
			const dir = createTempDir("pi-readonly-resume");
			cleanupPaths.push(dir);
			const storedCwd = join(dir, "missing-project");
			const path = join(dir, "session.jsonl");
			const alias = join(dir, "alias.jsonl");
			const original = `not-json\n${JSON.stringify({ type: "session", version, id: "readonly", timestamp: "2026-01-01T00:00:00Z", cwd: storedCwd })}\n${JSON.stringify({ type: "session_info", id: "name", parentId: null, timestamp: "2026-01-01T00:00:00Z", name: "Reader name" })}\n{"type":"message","id":"torn`;
			writeFileSync(path, original);
			symlinkSync(path, alias);

			const manager = await createSessionManager(parseArgs(["--resume", alias]), dir, dir, true);

			expect(manager.isPersisted()).toBe(false);
			expect(manager.getCwd()).toBe(storedCwd);
			expect(manager.getSessionName()).toBe("Reader name");
			expect(manager.getSessionFile()).toBe(alias);
			expect(manager.getEntries()).toHaveLength(1);
			expect(getMissingSessionCwdIssue(manager, dir)?.sessionCwd).toBe(storedCwd);

			// An explicit --cwd overrides the stored cwd instead of reporting it missing.
			const overridden = await createSessionManager(parseArgs(["--cwd", dir, "--resume", alias]), dir, dir, true);
			expect(overridden.getCwd()).toBe(dir);
			expect(getMissingSessionCwdIssue(overridden, dir)).toBeUndefined();

			expect(lstatSync(alias).isSymbolicLink()).toBe(true);
			expect(readFileSync(path, "utf8")).toBe(original);
		},
	);

	it("continues the latest matching cwd without mutating its transcript", async () => {
		const dir = createTempDir("pi-readonly-continue");
		cleanupPaths.push(dir);
		const older = join(dir, "older.jsonl");
		const latest = join(dir, "latest.jsonl");
		const other = join(dir, "other.jsonl");
		writeSessionFile(older, dir);
		writeSessionFile(latest, dir);
		writeSessionFile(other, join(dir, "other-project"));
		const original = `${readFileSync(latest, "utf8")}{"type":"message","id":"torn`;
		writeFileSync(latest, original);
		utimesSync(older, 100, 100);
		utimesSync(latest, 200, 200);
		utimesSync(other, 300, 300);

		const manager = await createSessionManager(parseArgs(["--continue"]), dir, dir, true);

		expect(manager.getSessionFile()).toBe(latest);
		expect(manager.getCwd()).toBe(dir);
		expect(manager.isPersisted()).toBe(false);
		expect(readFileSync(latest, "utf8")).toBe(original);
	});

	it("keeps a no-match readonly continue as an in-memory draft", async () => {
		const dir = createTempDir("pi-readonly-continue-empty");
		cleanupPaths.push(dir);
		writeSessionFile(join(dir, "other.jsonl"), join(dir, "other-project"));

		const manager = await createSessionManager(parseArgs(["--continue"]), dir, dir, true);

		expect(manager.isPersisted()).toBe(false);
		expect(manager.getSessionFile()).toBeUndefined();
		expect(manager.getSessionDir()).toBe(dir);
		expect(manager.getCwd()).toBe(dir);
	});

	it("keeps fork output writable when startup reads are readonly", async () => {
		const dir = createTempDir("pi-readonly-fork");
		cleanupPaths.push(dir);
		const source = join(dir, "source.jsonl");
		writeSessionFile(source, dir);

		const manager = await createSessionManager(parseArgs(["--fork", source]), dir, dir, true);

		expect(manager.isPersisted()).toBe(true);
		expect(manager.getSessionFile()).not.toBe(source);
		expect(existsSync(manager.getSessionFile()!)).toBe(true);
		manager.appendSessionInfo("Writable fork");
		expect(SessionManager.open(manager.getSessionFile()!).getSessionName()).toBe("Writable fork");
	});

	it("preserves writer-owned crash repair for default startup", async () => {
		const dir = createTempDir("pi-writer-resume");
		cleanupPaths.push(dir);
		const path = join(dir, "session.jsonl");
		writeSessionFile(path, dir);
		const kept = readFileSync(path, "utf8");
		writeFileSync(path, `${kept}{"type":"message","id":"torn`);

		const manager = await createSessionManager(parseArgs(["--resume", path]), dir, dir);

		expect(manager.isPersisted()).toBe(true);
		expect(readFileSync(path, "utf8")).toBe(kept);
		manager.appendSessionInfo("After repair");
		expect(SessionManager.open(path).getSessionName()).toBe("After repair");
	});

	it.each(["open", "enrolled"] as const)(
		"refuses a direct run on a copy while the original is %s (peterkc/prime-agent#275)",
		async (state) => {
			const dir = createTempDir("pi-direct-copy");
			cleanupPaths.push(dir);
			const original = join(dir, "original", "session.jsonl");
			const copies = join(dir, "copies");
			const copy = join(copies, "copy.jsonl");
			const meshRoot = join(dir, "mesh");
			for (const folder of [join(dir, "original"), copies, join(meshRoot, "enrollments")])
				mkdirSync(folder, { recursive: true });
			for (const path of [original, copy]) writeSessionFile(path, dir);
			// A damaged tail that a writable open repairs, so an open before the check would change the file.
			writeFileSync(copy, `${readFileSync(copy, "utf8")}{"type":"message","id":"torn`);
			const before = readFileSync(copy);
			vi.stubEnv(ENV_AGENT_DIR, dir);
			vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
			const lease = state === "open" ? acquireSessionLease(original, dir) : undefined;
			if (state === "enrolled")
				writeFileSync(
					join(meshRoot, "enrollments", "session-id.json"),
					JSON.stringify({ sessionId: "session-id", sessionFile: original }),
				);
			const start = (args: string[], readOnly = false) =>
				createSessionManager(parseArgs(args), dir, copies, readOnly, meshRoot);
			try {
				for (const args of [["--resume", copy], ["--continue"]]) {
					await expect(start(args)).rejects.toThrow("Another file already holds this session: ");
					expect(readFileSync(copy)).toEqual(before);
					expect((await start(args, true)).getSessionId()).toBe("session-id");
				}
				expect((await start(["--fork", copy])).getSessionId()).not.toBe("session-id");
			} finally {
				lease?.release();
			}
			rmSync(original);
			for (const args of [["--resume", copy], ["--continue"]]) {
				utimesSync(copy, new Date(), new Date(Date.now() + 60_000));
				const manager = await start(args);
				expect(manager.isPersisted()).toBe(true);
				expect(manager.getSessionFile()).toBe(copy);
			}
		},
	);
});
