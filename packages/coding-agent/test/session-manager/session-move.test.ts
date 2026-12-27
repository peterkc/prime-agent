import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.js";
import { findAgentTraceFiles } from "../../src/core/agent-traces.js";
import { AgentCronJobStore } from "../../src/core/cron-jobs.js";
import {
	acquireSessionDeleteLeases,
	deleteSessionFile,
	sessionArtifactFiles,
} from "../../src/core/session-file-actions.js";
import {
	acquireSessionLease,
	bindSessionWriterLease,
	hasSessionLease,
	SESSION_LEASES_ENABLED_ENV,
	SessionAlreadyActiveError,
	type SessionLease,
} from "../../src/core/session-lease.js";
import {
	appendCustomMessageToExistingFile,
	appendSessionInfoToExistingFile,
	appendSessionStateToExistingFile,
	type FileEntry,
	getSessionArtifactPathForFile,
	loadEntriesFromFile,
	parseStoredSegment,
	SESSION_ROTATION_THRESHOLD_BYTES,
	type SessionHeader,
	SessionManager,
} from "../../src/core/session-manager.js";
import {
	acquireSessionMoveLeases,
	preflightSessionMove,
	recoverSessionMove,
	relocateSession,
	rollbackSessionMove,
	type SessionMoveCallbacks,
	type SessionMoveJournal,
	type SessionMoveRecoveryCallbacks,
	sessionMovePaths,
	sessionMoveSize,
	transformSessionMoveEntries,
	verifySessionMoveCopy,
} from "../../src/core/session-move.js";
import { restartOf, serializeSessionEntries, withRotationRestart } from "../../src/core/session-rotation-state.js";
import { sessionArchivePath } from "../../src/core/session-storage-paths.js";
import { InProcessAgentConnection } from "../../src/modes/agent-connection/in-process-agent-connection.js";
import { AgentsViewMode } from "../../src/modes/agents-view/agents-view-mode.js";
import { AgentDaemon } from "../../src/modes/daemon/daemon-mode.js";
import {
	createRlmLedgerRegistrySeedSource,
	RlmSpawnLedger,
	readDeletedRlmChildPaths,
} from "../../src/modes/daemon/rlm-ledger.js";
import { writeFileAtomicSync } from "../../src/utils/atomic-file.js";
import { spawnHidden } from "../../src/utils/child-process.js";
import { assistantMsg, userMsg } from "../utilities.js";

let home: string;
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "session-move-")));
});
afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

function hash(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}
function jsonl(entries: readonly FileEntry[]): string {
	return serializeSessionEntries(entries);
}
function readEntries(path: string): FileEntry[] {
	return loadEntriesFromFile(path);
}
function fixture() {
	const sourceSessionDir = join(home, "source", "sessions");
	const targetSessionDir = join(home, "target", "sessions");
	const agentDir = join(home, "agent");
	const targetCwd = join(home, "repo");
	for (const path of [sourceSessionDir, targetSessionDir, agentDir, targetCwd]) mkdirSync(path, { recursive: true });
	const built = sessionMovePaths({
		sessionId: "session-1",
		sourceSessionDir,
		targetSessionDir,
		agentDir,
		sourceFile: join(sourceSessionDir, "session-1.jsonl"),
	});
	if (!built.ok) throw new Error(built.reason);
	const paths = built.value;
	const entries = [
		{
			type: "session",
			version: 3,
			id: "session-1",
			timestamp: "2026-01-01",
			cwd: home,
			parentSession: "parent.jsonl",
			rlmDepth: 0,
			git: { branch: "old" },
		},
		{ type: "session_info", id: "one", parentId: null, timestamp: "t1", name: "Named" },
		{ type: "git_state", id: "git-one", parentId: "one", timestamp: "t2", git: { branch: "old" } },
		{ type: "git_state", id: "git-two", parentId: "git-one", timestamp: "t3", git: { branch: "old" } },
		{
			type: "custom",
			id: "kept",
			parentId: "git-two",
			timestamp: "t4",
			customType: "fixture",
			data: { keep: [1, 2] },
		},
		{ type: "git_state", id: "trailing", parentId: "kept", timestamp: "t5", git: { branch: "old" } },
	] as const satisfies readonly FileEntry[];
	const expected = [
		{ ...entries[0], cwd: targetCwd, git: undefined },
		entries[1],
		{ ...entries[4], parentId: "one" },
	] as const satisfies readonly FileEntry[];
	writeFileSync(paths.sourceFile, jsonl(entries));
	mkdirSync(join(paths.sourceArtifacts, "nested"), { recursive: true });
	writeFileSync(join(paths.sourceArtifacts, "nested", "file.bin"), Buffer.from([1, 2, 3, 4]));
	const enrollment = join(agentDir, "enrollment.json");
	const directory = join(agentDir, "directory.json");
	writeFileSync(enrollment, JSON.stringify({ path: paths.sourceFile }));
	writeFileSync(directory, JSON.stringify({ socket: "old.sock" }));
	const events: string[] = [];
	const callbacks: { -readonly [K in keyof SessionMoveCallbacks]: SessionMoveCallbacks[K] } = {
		suspend: async () => {
			events.push("suspend");
			return true;
		},
		resume: async () => {
			events.push("resume");
		},
		writeMeshRecords: async (journal, writes) => {
			events.push("mesh");
			if (writes.enrollment)
				writeFileAtomicSync(enrollment, JSON.stringify({ path: journal.targetFile }), {
					fsync: true,
					fsyncDir: true,
				});
			if (writes.directory)
				writeFileAtomicSync(directory, JSON.stringify({ socket: journal.targetSocket }), {
					fsync: true,
					fsyncDir: true,
				});
		},
		releaseClaim: () => {
			events.push("release claim");
		},
		releaseLeases: () => {
			events.push("release leases");
		},
	};
	const recovery: { -readonly [K in keyof SessionMoveRecoveryCallbacks]: SessionMoveRecoveryCallbacks[K] } = {
		acquireLeases: (journal) => acquireSessionMoveLeases(journal, agentDir),
		readEnrollmentPath: () => JSON.parse(readFileSync(enrollment, "utf8")).path,
		readDirectorySocket: () => JSON.parse(readFileSync(directory, "utf8")).socket,
		acquireClaim: async () => {
			events.push("claim");
			return true;
		},
		writeMeshRecords: callbacks.writeMeshRecords,
		releaseClaim: callbacks.releaseClaim,
	};
	return { paths, entries, expected, targetCwd, events, callbacks, recovery, enrollment, directory };
}
type Fixture = ReturnType<typeof fixture>;
function journalState(
	f: Fixture,
	phase: SessionMoveJournal["phase"],
	state: "empty" | "file" | "artifacts" | "renamed" | "promoted" | "published" = "file",
): SessionMoveJournal {
	const bytes = Buffer.from(jsonl(f.expected));
	const journal: SessionMoveJournal = {
		...f.paths,
		version: 1,
		targetCwd: f.targetCwd,
		targetSocket: "new.sock",
		endpointSuspended: true,
		phase,
		artifactsPresent: true,
		createdDirectories: [],
		fileBytes: bytes.length,
		fileSha256: hash(bytes),
	};
	mkdirSync(dirname(journal.journalPath), { recursive: true });
	if (state !== "empty") writeFileSync(journal.fileTemporary, bytes);
	if (["artifacts", "renamed", "promoted", "published"].includes(state))
		cpSync(journal.sourceArtifacts, journal.artifactTemporary, { recursive: true });
	if (existsSync(journal.artifactTemporary)) {
		const { dev, ino } = lstatSync(journal.artifactTemporary, { bigint: true });
		Object.assign(journal, { artifactIdentity: `${dev}:${ino}` });
	}
	writeFileSync(journal.journalPath, JSON.stringify(journal));
	if (["renamed", "promoted", "published"].includes(state)) renameSync(journal.sourceFile, journal.sourceBackup);
	if (["promoted", "published"].includes(state)) renameSync(journal.artifactTemporary, journal.targetArtifacts);
	if (state === "published") renameSync(journal.fileTemporary, journal.targetFile);
	return journal;
}
function recover(f: Fixture) {
	return recoverSessionMove({ ...f.paths, callbacks: f.recovery });
}
async function move(f: Fixture, signal?: AbortSignal) {
	const leases = acquireSessionMoveLeases(f.paths, f.paths.agentDir);
	const releaseLeases = f.callbacks.releaseLeases;
	return relocateSession({
		paths: f.paths,
		targetCwd: f.targetCwd,
		targetSocket: "new.sock",
		signal,
		callbacks: {
			...f.callbacks,
			releaseLeases: async () => {
				leases.release();
				await releaseLeases();
			},
		},
	});
}
function noTrash() {
	const bin = join(home, "empty-bin");
	mkdirSync(bin);
	vi.stubEnv("PATH", bin);
}
function fakeTrash(f: Fixture, mode: "success" | "failure" | "broken-interpreter", lateWrite = false) {
	const bin = join(home, "bin");
	mkdirSync(bin);
	const script =
		mode === "broken-interpreter"
			? "#!/missing-interpreter\n"
			: `#!${process.execPath}\nconst fs = require('node:fs');\n${mode === "success" ? `if (!fs.existsSync(${JSON.stringify(f.paths.sourceArtifacts)})) process.exit(7); ${lateWrite ? `fs.writeFileSync(${JSON.stringify(join(f.paths.sourceArtifacts, "late"))}, "new artifact");` : ""} fs.renameSync(process.argv[2], ${JSON.stringify(join(home, "trashed"))});` : "process.stderr.write('refused'); process.exitCode = 9;"}\n`;
	writeFileSync(join(bin, "trash"), script, { mode: 0o755 });
	vi.stubEnv("PATH", bin);
}
function untouchedSource(f: Fixture) {
	expect(readEntries(f.paths.sourceFile)).toEqual(f.entries);
	for (const path of [
		f.paths.sourceBackup,
		f.paths.fileTemporary,
		f.paths.artifactTemporary,
		f.paths.targetFile,
		f.paths.targetArtifacts,
		f.paths.journalPath,
	])
		expect(existsSync(path)).toBe(false);
}

describe("session relocation", () => {
	it.each(["deactivate", "in-process rename", "daemon rename"])(
		"F10 %s refuses a saved file held by another lease",
		async (writer) => {
			const f = fixture();
			const before = readFileSync(f.paths.sourceFile);
			const leases = acquireSessionMoveLeases(f.paths, f.paths.agentDir);
			try {
				if (writer === "deactivate") {
					const status = vi.fn();
					const view = Object.assign(Object.create(AgentsViewMode.prototype), {
						options: { config: { agentDir: f.paths.agentDir } },
						pendingDeleteAgent: { identity: "saved", sessionFile: f.paths.sourceFile },
						inactiveAgentIdentities: new Set(),
						setStatusMessage: status,
						clearDeleteConfirmation: vi.fn(),
						refreshSessions: vi.fn(),
						refreshSavedSessionsIfLoaded: vi.fn(),
					});
					await Reflect.get(view, "deactivatePendingAgent").call(view);
					expect(status).toHaveBeenLastCalledWith(expect.stringContaining("open or being moved"));
				} else if (writer === "in-process rename") {
					const connection = Object.create(InProcessAgentConnection.prototype) as InProcessAgentConnection;
					Reflect.set(connection, "runtimeHost", { session: {}, services: { agentDir: f.paths.agentDir } });
					await expect(connection.renameSavedSession(f.paths.sourceFile, "new")).rejects.toThrow(
						"open or being moved",
					);
				} else {
					const daemon = new AgentDaemon(join(home, "unused.sock"), {
						createRuntime: vi.fn(async () => {
							throw new Error("Unexpected runtime creation");
						}),
						defaultSessionConfig: {
							agentDir: f.paths.agentDir,
							cwd: f.targetCwd,
							sessionDir: f.paths.sourceSessionDir,
						},
					});
					const command = { type: "rename_saved_session", sessionPath: f.paths.sourceFile, name: "new" };
					await expect(Reflect.get(daemon, "handleCommand").call(daemon, {}, command)).rejects.toThrow(
						"open or being moved",
					);
				}
				expect(readFileSync(f.paths.sourceFile)).toEqual(before);
			} finally {
				leases.release();
			}
		},
	);

	it("AC-1 keeps the ID and header fields, transforms entries and the trailing git leaf, and copies artifact digests", async () => {
		const f = fixture();
		execFileSync("git", ["init", "--initial-branch=relocated", f.targetCwd]);
		execFileSync("git", ["-C", f.targetCwd, "remote", "add", "origin", "https://example.com/team/repo.git"]);
		const expected = [
			{ ...f.expected[0], git: { branch: "relocated", repoUrl: "https://example.com/team/repo.git" } },
			...f.expected.slice(1),
		];
		const inputBefore = structuredClone(f.entries);
		expect(
			transformSessionMoveEntries(f.entries, f.targetCwd, {
				branch: "relocated",
				repoUrl: "https://example.com/team/repo.git",
			}),
		).toEqual(expected);
		expect(f.entries).toEqual(inputBefore);
		const writeRecords = f.callbacks.writeMeshRecords;
		f.callbacks.writeMeshRecords = async (journal, writes) => {
			const durable = JSON.parse(readFileSync(journal.journalPath, "utf8"));
			expect(durable).toMatchObject({
				phase: "committed",
				endpointSuspended: true,
				fileBytes: readFileSync(journal.targetFile).length,
				fileSha256: hash(readFileSync(journal.targetFile)),
			});
			expect(existsSync(journal.sourceFile)).toBe(false);
			expect(existsSync(journal.sourceBackup)).toBe(true);
			expect(existsSync(journal.fileTemporary)).toBe(false);
			await writeRecords(journal, writes);
		};
		const result = await move(f);
		expect(result.status).toBe("moved");
		expect(readEntries(f.paths.targetFile)).toEqual(expected);
		expect(SessionManager.open(f.paths.targetFile).getLeafId()).toBe("kept");
		expect(readFileSync(join(f.paths.targetArtifacts, "nested", "file.bin"))).toEqual(Buffer.from([1, 2, 3, 4]));
		expect(f.events).toEqual(["suspend", "mesh", "release claim", "release leases"]);
	});
	it("moves and deletes a Python spill with a session header as an ordinary artifact", async () => {
		const f = fixture();
		noTrash();
		const spillPath = join("ipython-output", "cell.txt");
		const source = join(f.paths.sourceArtifacts, spillPath);
		const spilledText = `${JSON.stringify(f.entries[0])}\n${"output ".repeat(1000)}`;
		mkdirSync(dirname(source));
		writeFileSync(source, spilledText);

		expect((await move(f)).status).toBe("moved");
		expect(readFileSync(join(f.paths.targetArtifacts, spillPath), "utf8")).toBe(spilledText);
		expect([...sessionArtifactFiles(f.paths.targetArtifacts, undefined, { strict: true })]).toEqual([]);
		const leases = acquireSessionDeleteLeases(f.paths.targetFile, f.paths.agentDir);
		try {
			expect(await deleteSessionFile(f.paths.targetFile)).toEqual({ ok: true, method: "unlink" });
		} finally {
			leases.release();
		}
		expect(existsSync(f.paths.targetArtifacts)).toBe(false);
	});
	it("#550 a stop before the commit rolls back, and one after it lets the move finish", async () => {
		noTrash();
		const f = fixture();
		const stop = new AbortController();
		const { suspend, writeMeshRecords } = f.callbacks;
		f.callbacks.suspend = async (endpoint) => {
			stop.abort(new Error("stopping"));
			return suspend(endpoint);
		};
		const stopped = await move(f, stop.signal);
		expect(stopped).toMatchObject({ status: "rolled_back" });
		expect(stopped.messages[0]).toBe("stopping");
		untouchedSource(f);

		const late = new AbortController();
		f.callbacks.suspend = suspend;
		f.callbacks.writeMeshRecords = async (journal, writes) => {
			late.abort(new Error("stopping"));
			await writeMeshRecords(journal, writes);
		};
		expect(await move(f, late.signal)).toMatchObject({ status: "moved", backups: [] });
		expect(readEntries(f.paths.targetFile)).toEqual(f.expected);
		expect(existsSync(f.paths.sourceArtifacts)).toBe(false);
	});
	it.each(["entry", "artifact"] as const)("AC-2 rejects changed target %s bytes before any commit", async (kind) => {
		const f = fixture();
		const j = journalState(f, "copying", "artifacts");
		if (kind === "entry")
			writeFileSync(j.fileTemporary, jsonl([{ ...f.expected[0], cwd: "/wrong" }, ...f.expected.slice(1)]));
		else writeFileSync(join(j.artifactTemporary, "nested", "file.bin"), Buffer.from([4, 3, 2, 1]));
		const checked = await verifySessionMoveCopy(j, f.entries, undefined);
		expect(checked.ok).toBe(false);
		expect(readEntries(j.sourceFile)).toEqual(f.entries);
		expect(existsSync(j.targetFile)).toBe(false);
	});
	// test-policy: allow conditional-or-disabled-test -- fake trash needs POSIX shebang execution; Fork CI runs Ubuntu
	it.skipIf(process.platform === "win32").each(["success", "missing", "failure", "broken-interpreter"] as const)(
		"AC-3 trash %s removes artifacts only after the backup file is gone",
		async (mode) => {
			const f = fixture();
			if (mode === "missing") noTrash();
			else fakeTrash(f, mode);
			const result = await move(f);
			expect(result.status).toBe("moved");
			const kept = mode === "failure" || mode === "broken-interpreter";
			expect(result.originalMethod).toBe(kept ? undefined : mode === "success" ? "trash" : "unlink");
			expect(existsSync(f.paths.sourceBackup)).toBe(kept);
			expect(existsSync(f.paths.sourceArtifacts)).toBe(kept);
			expect(result.backups.map((backup) => backup.path)).toEqual(
				kept ? [f.paths.sourceBackup, f.paths.sourceArtifacts] : [],
			);
			expect(existsSync(join(home, "trashed"))).toBe(mode === "success");
			expect(existsSync(f.paths.journalPath)).toBe(false);
		},
	);
	it.each([
		{ step: "suspending journal", phase: "suspending", state: "empty" },
		{ step: "copying journal", phase: "copying", state: "empty" },
		{ step: "file temporary", phase: "copying", state: "file" },
		{ step: "artifact temporary", phase: "copying", state: "artifacts" },
		{ step: "committing journal", phase: "committing", state: "artifacts" },
		{ step: "source rename", phase: "committing", state: "renamed" },
		{ step: "artifact promotion", phase: "committing", state: "promoted" },
		{ step: "committed without target", phase: "committed", state: "promoted" },
		{ step: "symlinked agent directory", phase: "copying", state: "file" },
	] as const)("AC-4/AC-6/#55 recovers real pre-commit state $step twice", async ({ step, phase, state }) => {
		const f = fixture();
		journalState(f, phase, state);
		if (step === "symlinked agent directory") {
			const agentDir = join(home, "agent-alias");
			symlinkSync(f.paths.agentDir, agentDir, "dir");
			Object.assign(f.paths, { agentDir, journalPath: join(agentDir, "session-moves", "session-1.json") });
		}
		f.recovery.resume = f.callbacks.resume;
		expect((await recover(f)).status).toBe("rolled_back");
		expect(f.events).toEqual(["resume"]);
		untouchedSource(f);
		expect((await recover(f)).status).toBe("absent");
	});
	it.each(["suspend", "late-symlink", "preflight-child", "late-child"] as const)(
		"AC-4/#55 relocation refuses %s and preserves source artifacts",
		async (step) => {
			const f = fixture();
			const child = join(f.paths.sourceArtifacts, "nested", "child.jsonl");
			if (step === "preflight-child") writeFileSync(child, jsonl(f.entries));
			f.callbacks.suspend = async () => {
				if (step === "suspend") throw new Error("suspend failed");
				if (step === "late-child") writeFileSync(child, jsonl(f.entries));
				else if (step === "late-symlink") symlinkSync(f.paths.sourceFile, join(f.paths.sourceArtifacts, "link"));
				return true;
			};
			const result = await move(f);
			expect(result.status).toBe("rolled_back");
			if (step !== "preflight-child") expect(f.events).toContain("resume");
			if (step.endsWith("child")) expect(readEntries(child)).toEqual(f.entries);
			untouchedSource(f);
		},
	);
	it.each([false, true])("#55 rollback preserves foreign artifacts (source=%s)", async (artifactsPresent) => {
		const f = fixture();
		if (!artifactsPresent) rmSync(f.paths.sourceArtifacts, { recursive: true });
		const j = { ...journalState(f, "committing", artifactsPresent ? "artifacts" : "file"), artifactsPresent };
		mkdirSync(j.targetArtifacts, { recursive: true });
		writeFileSync(join(j.targetArtifacts, "foreign"), "keep");
		writeFileSync(j.journalPath, JSON.stringify(j));
		expect((await recover(f)).status).toBe("rolled_back");
		expect(readFileSync(join(j.targetArtifacts, "foreign"), "utf8")).toBe("keep");
		expect(readEntries(j.sourceFile)).toEqual(f.entries);
		expect((await recover(f)).status).toBe("absent");
	});
	it("AC-5 keeps the journal and foreign source when undo restore fails", async () => {
		const f = fixture();
		const j = journalState(f, "committing", "promoted");
		writeFileSync(j.sourceFile, "other writer");
		const result = await rollbackSessionMove(j, f.callbacks.resume);
		expect(result.status).toBe("pending");
		expect(result.messages.join(" ")).toContain("recovery is pending");
		expect(existsSync(j.journalPath)).toBe(true);
		expect(readFileSync(j.sourceFile, "utf8")).toBe("other writer");
	});
	it.each(["suspending", "copying", "committing", "committed", "appended"] as const)(
		"AC-7/#55 published target wins over %s state and recovery preserves both original backups",
		async (phase) => {
			const f = fixture();
			const j = journalState(f, phase === "appended" ? "committed" : phase, "published");
			if (phase === "appended") writeFileSync(j.targetFile, "\n", { flag: "a" });
			expect((await rollbackSessionMove(j)).status).toBe("pending");
			const result = await recover(f);
			expect(result.status).toBe("moved");
			expect(existsSync(j.sourceFile)).toBe(false);
			expect(readEntries(j.sourceBackup)).toEqual(f.entries);
			expect(result.backups.map((backup) => backup.path)).toEqual([j.sourceBackup, j.sourceArtifacts]);
			expect(readEntries(j.targetFile)).toEqual(JSON.parse(JSON.stringify(f.expected)));
			expect(readdirSync(f.paths.sourceSessionDir).filter((name) => name.endsWith(".jsonl"))).toEqual([]);
			expect((await recover(f)).status).toBe("absent");
		},
	);
	it.each(
		["", "not-json\n", '{"type":"session","id":"foreign"}\n', '{"type":"session"}\n', "{}\n"].concat([
			"truncated prefix",
			"changed prefix",
			"fileBytes",
			"fileSha256",
		]),
	)("AC-8/#55 keeps an invalid published target %j and changes no files", async (content) => {
		const f = fixture();
		const j = journalState(f, "committing", "promoted");
		if (content === "fileBytes" || content === "fileSha256") {
			writeFileSync(j.journalPath, JSON.stringify({ ...j, [content]: undefined }));
			content = jsonl(f.expected);
		}
		if (content === "truncated prefix") content = jsonl(f.expected).slice(0, -1);
		if (content === "changed prefix") content = jsonl(f.expected).replace("Named", "Other");
		writeFileSync(j.targetFile, content);
		const paths = [j.journalPath, j.sourceBackup, f.enrollment, f.directory];
		const before = paths.map((path) => readFileSync(path));
		const result = await recover(f);
		expect(result).toMatchObject({ status: "pending", messages: [expect.stringMatching(/header|prefix|SHA-256/)] });
		expect(f.events).toEqual([]);
		expect(paths.map((path) => readFileSync(path))).toEqual(before);
		expect(readFileSync(j.targetFile, "utf8")).toBe(content);
		expect(existsSync(j.sourceArtifacts)).toBe(true);
	});
	it("AC-9 skips rollback when another process holds a journal file lease", async () => {
		const f = fixture();
		const j = journalState(f, "copying", "artifacts");
		const moduleUrl = new URL("../../src/core/session-lease.ts", import.meta.url).href;
		const script = `import { acquireSessionLease, SESSION_LEASES_ENABLED_ENV } from ${JSON.stringify(moduleUrl)}; const lease = acquireSessionLease(process.argv[1], process.argv[2], { [SESSION_LEASES_ENABLED_ENV]: '1' }); process.on('message', () => { lease.release(); process.exit(0); }); process.send('held');`;
		const child = spawnHidden(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script, j.sourceFile, j.agentDir],
			{ stdio: ["ignore", "pipe", "pipe", "ipc"] },
		);
		const exited = once(child, "exit");
		try {
			expect(await once(child, "message")).toEqual(["held", undefined]);
			const before = readFileSync(j.journalPath);
			const result = await recover(f);
			expect(result.status).toBe("skipped");
			expect(readFileSync(j.journalPath)).toEqual(before);
			expect(existsSync(j.fileTemporary)).toBe(true);
			expect(existsSync(j.artifactTemporary)).toBe(true);
		} finally {
			child.send("release");
			await exited;
			child.stdout?.destroy();
			child.stderr?.destroy();
		}
	});
	it("AC-10 skips a published journal when the needed enrollment claim is held elsewhere", async () => {
		const f = fixture();
		const j = journalState(f, "committing", "published");
		f.recovery.acquireClaim = async () => false;
		expect((await recover(f)).status).toBe("skipped");
		expect(existsSync(j.journalPath)).toBe(true);
		expect(f.events).toEqual([]);
	});
	it.each([".moved", ".moving"])(
		"AC-11 open, openAsync, setSessionFile and offline writers refuse %s without changing bytes or manager state",
		async (suffix) => {
			const f = fixture();
			const path = `${f.paths.sourceFile}${suffix}`;
			writeFileSync(path, jsonl(f.entries));
			const bytes = readFileSync(path);
			const manager = SessionManager.create(home, f.paths.targetSessionDir);
			const originalPath = manager.getSessionFile();
			const originalId = manager.getSessionId();
			expect(() => SessionManager.open(path)).toThrow(/move backup or temporary/);
			await expect(SessionManager.openAsync(path)).rejects.toThrow(/move backup or temporary/);
			expect(() => manager.setSessionFile(path)).toThrow(/move backup or temporary/);
			for (const append of [
				() => appendSessionInfoToExistingFile(path, "name", f.paths.agentDir),
				() => appendSessionStateToExistingFile(path, { status: "archived" }, f.paths.agentDir),
				() => appendCustomMessageToExistingFile(path, "notice", "body", false, undefined, f.paths.agentDir),
			])
				expect(append).toThrow(/move backup or temporary/);
			expect(readFileSync(path)).toEqual(bytes);
			expect(manager.getSessionFile()).toBe(originalPath);
			expect(manager.getSessionId()).toBe(originalId);
			expect(existsSync(join(f.paths.agentDir, "session-leases"))).toBe(false);
		},
	);
	it.each([2, 3])("AC-12 a move lease blocks offline writes for version %s, including fallback", (version) => {
		const f = fixture();
		writeFileSync(f.paths.sourceFile, jsonl([{ ...f.entries[0], version }, ...f.entries.slice(1)]));
		const before = readFileSync(f.paths.sourceFile);
		const leases = acquireSessionMoveLeases(f.paths, f.paths.agentDir);
		try {
			expect(() => appendSessionInfoToExistingFile(f.paths.sourceFile, "new", f.paths.agentDir)).toThrow(
				/open or being moved/,
			);
			expect(readFileSync(f.paths.sourceFile)).toEqual(before);
		} finally {
			leases.release();
		}
		const open = SessionManager.open;
		const opened = vi.spyOn(SessionManager, "open").mockImplementation((...args) => {
			expect(() => acquireSessionMoveLeases(f.paths, f.paths.agentDir)).toThrow(SessionAlreadyActiveError);
			return open(...args);
		});
		appendSessionInfoToExistingFile(f.paths.sourceFile, "new", f.paths.agentDir);
		expect(opened).toHaveBeenCalledTimes(version === 2 ? 1 : 0);
		expect(readEntries(f.paths.sourceFile).at(-1)).toMatchObject({ name: "new", parentId: "trailing" });
	});
	// test-policy: allow conditional-or-disabled-test -- cleanup-race coverage executes a POSIX fake trash; Fork CI runs Ubuntu
	it.skipIf(process.platform === "win32").each(["prefix", "path", "artifacts", "during-removal"] as const)(
		"AC-29 normal relocation keeps originals and reports a failed %s check",
		async (kind) => {
			const f = fixture();
			noTrash();
			const outside = join(home, "unrelated");
			mkdirSync(outside);
			writeFileSync(join(outside, "keep"), "safe");
			const writeRecords = f.callbacks.writeMeshRecords;
			f.callbacks.writeMeshRecords = async (journal, writes) => {
				await writeRecords(journal, writes);
				if (kind === "prefix")
					writeFileSync(journal.targetFile, jsonl(f.expected).replace(f.targetCwd, "/changed"));
				else if (kind === "path") Object.assign(journal, { sourceArtifacts: outside });
				else if (kind === "artifacts") writeFileSync(join(journal.sourceArtifacts, "late"), "new artifact");
				else fakeTrash(f, "success", true);
			};
			const result = await move(f);
			expect(result.status).toBe("moved");
			expect(result.backups.length).toBeGreaterThan(0);
			expect(result.messages.join(" ")).toMatch(
				kind === "prefix"
					? /prefix changed/
					: kind === "path"
						? /Invalid journal path/
						: /Source artifacts changed/,
			);
			expect(existsSync(f.paths.sourceBackup)).toBe(kind !== "during-removal");
			expect(existsSync(f.paths.sourceArtifacts)).toBe(true);
			expect(readFileSync(join(outside, "keep"), "utf8")).toBe("safe");
			expect(existsSync(f.paths.journalPath)).toBe(false);
		},
	);
	it.each(["../escape", "a/b", "..", ".hidden"])(
		"AC-30 refuses unsafe ID %s before deriving or writing paths",
		async (sessionId) => {
			const f = fixture();
			const paths = { ...f.paths, sessionId };
			expect(sessionMovePaths(paths).ok).toBe(false);
			const result = await relocateSession({
				paths,
				targetCwd: f.targetCwd,
				targetSocket: "socket",
				callbacks: f.callbacks,
			});
			expect(result.status).toBe("rolled_back");
			untouchedSource(f);
			expect(f.events).toEqual(["release claim", "release leases"]);
		},
	);
	const escapedFields = [
		"sessionId",
		"artifactIdentity",
		"targetArtifactSha256",
		"sourceArtifacts",
		"targetFile",
		"fileTemporary",
		"artifactTemporary",
		"sourceBackup",
		"journalPath",
		"journal alias",
	] as const;
	it.each(escapedFields.flatMap((field) => (["promoted", "published"] as const).map((state) => ({ field, state }))))(
		"AC-30/#55 recovery keeps a journal with escaped or aliased $field in $state state and removes nothing",
		async ({ field, state }) => {
			const f = fixture();
			const j = journalState(f, "committing", state);
			const outside = join(home, "outside");
			writeFileSync(outside, "do not remove");
			if (field === "journal alias") {
				const journalPath = join(dirname(j.journalPath), "a.json");
				symlinkSync(j.journalPath, journalPath);
				Object.assign(f.paths, { journalPath });
			} else writeFileSync(j.journalPath, JSON.stringify({ ...j, [field]: outside }));
			const before = readFileSync(j.journalPath);
			expect((await recover(f)).status).toBe("pending");
			expect(readFileSync(j.journalPath)).toEqual(before);
			expect(readFileSync(outside, "utf8")).toBe("do not remove");
			expect(lstatSync(f.paths.journalPath).isSymbolicLink()).toBe(field === "journal alias");
			expect(existsSync(j.sourceBackup)).toBe(true);
			expect(existsSync(j.targetFile)).toBe(state === "published");
			expect(f.events).toEqual([]);
		},
	);
});
function segmentedFixture(gitEdge?: "direct" | "cut") {
	const f = fixture();
	const id = "11111111-1111-4111-8111-111111111111";
	const built = sessionMovePaths({
		...f.paths,
		sessionId: id,
		sourceFile: join(f.paths.sourceSessionDir, `${id}.jsonl`),
	});
	if (!built.ok) throw new Error(built.reason);
	renameSync(f.paths.sourceFile, built.value.sourceFile);
	Object.assign(f.paths, built.value);
	const header = { type: "session", version: 3, id, timestamp: "2026-01-01", cwd: home, rlmDepth: 0 } as const;
	const old = { type: "message", id: "old", parentId: null, timestamp: "t1", message: userMsg("original") } as const;
	const answer = { ...old, id: "answer", parentId: "old", timestamp: "t2", message: assistantMsg("original reply") };
	const kept = { type: "message", id: "kept", parentId: "answer", timestamp: "t3", message: userMsg("kept") } as const;
	const leaf = { ...answer, id: "leaf", parentId: "kept", timestamp: "t4", message: assistantMsg("last") } as const;
	const compact = {
		type: "compaction",
		id: "compact",
		parentId: "leaf",
		timestamp: "t5",
		summary: "summary",
		firstKeptEntryId: "kept",
		tokensBefore: 100,
	} as const;
	const git = {
		type: "git_state",
		id: "git-first",
		parentId: gitEdge === "cut" ? "answer" : "kept",
		timestamp: "t3",
		git: { branch: "old" },
	} as const;
	const chain = [git, { ...git, id: "git-last", parentId: git.id }];
	const keptRow = gitEdge === "cut" ? { ...kept, parentId: "git-last" } : kept;
	const leafRow = gitEdge === "direct" ? { ...leaf, parentId: "git-last" } : leaf;
	const sibling = { ...old, id: "sibling", parentId: "git-last", message: userMsg("archived branch") };
	const original = [
		header,
		old,
		answer,
		...(gitEdge === "cut" ? chain : []),
		keptRow,
		...(gitEdge === "direct" ? [...chain, sibling] : []),
		leafRow,
		compact,
	];
	const archive = sessionArchivePath(f.paths.sourceFile, id, 0);
	mkdirSync(dirname(archive), { recursive: true });
	const archiveBytes = Buffer.from(jsonl(original));
	writeFileSync(archive, archiveBytes);
	const reference = { segment: 0, bytes: archiveBytes.length, sha256: hash(archiveBytes) };
	const accounted = { ...answer, message: { ...answer.message, content: [] } };
	const segmentedHeader = withRotationRestart(
		{
			...header,
			rotation: {
				version: 1,
				segment: 1,
				archives: [reference],
				restart: { version: 1, count: 0, sha256: hash(Buffer.alloc(0)) },
				compactionId: "compact",
				accounting: { messageCount: gitEdge === "direct" ? 3 : 2 },
			},
		},
		{
			originalParents: gitEdge === "cut" ? { "git-first": "answer" } : { kept: "answer" },
			firstMessage: "original",
			accounting: [{ kind: "assistant", entry: accounted, accountingParentId: null }],
		},
	);
	writeFileSync(
		f.paths.sourceFile,
		jsonl([
			segmentedHeader,
			...(gitEdge === "cut" ? [{ ...git, parentId: null }, chain[1], keptRow] : [{ ...kept, parentId: null }]),
			...(gitEdge === "direct" ? chain : []),
			leafRow,
			compact,
		]),
	);
	return { ...f, archive, old };
}
async function moveCrash(f: ReturnType<typeof segmentedFixture>, point: string) {
	const moveUrl = new URL("../../src/core/session-move.ts", import.meta.url).href;
	const script = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
import {relocateSession,acquireSessionMoveLeases,recoverSessionMove} from ${JSON.stringify(moveUrl)};
const [paths,cwd,point]=JSON.parse(process.argv[1]); const rename=fs.renameSync;
fs.renameSync=(from,to)=>{ const archive=to.endsWith('/archive/'+paths.sessionId);
const active=to===paths.targetFile; const redirect=to===paths.sourceFile+'.relocated';
const childRedirect=to.startsWith(paths.sourceArtifacts+'/')&&to.endsWith('.relocated');
const journal=to===paths.journalPath?JSON.parse(fs.readFileSync(from,'utf8')):undefined;
const hit=point.startsWith('journal-')?journal&&(point==='journal-verified-after'?journal.phase==='copying'&&journal.children?.every(c=>c.fileSha256):point==='journal-'+journal.phase+'-after'):
point.startsWith('source-')?to===paths.sourceBackup:point.startsWith('artifacts-')?to===paths.targetArtifacts:
point.startsWith('child-redirect')?childRedirect:point.startsWith('archive')?archive:point.startsWith('active')?active:redirect;
if(hit&&point.endsWith('before'))process.exit(73); rename(from,to); if(hit&&point.endsWith('after'))process.exit(73); };
const copy=fs.copyFileSync;fs.copyFileSync=(...args)=>{copy(...args);if(point==='copy-after')process.exit(73);};
const link=fs.linkSync;fs.linkSync=(from,to)=>{
if(point==='ledger-link-before')process.exit(73);
if(point==='ledger-eexist-before-cleanup')fs.copyFileSync(from,to);
link(from,to);if(point==='ledger-link-after')process.exit(73);};
const rm=fs.rmSync;fs.rmSync=(path,...args)=>{if(point==='ledger-eexist-before-cleanup'&&path===paths.journalPath+'.ledger-moving')process.exit(73);return rm(path,...args);};
syncBuiltinESMExports(); const leases=acquireSessionMoveLeases(paths,paths.agentDir);
if(point==='kept-after') {
  await recoverSessionMove({...paths,callbacks:{acquireLeases:()=>({...leases,onRename:()=>process.exit(73)})}});
  process.exit(74);
}
await relocateSession({paths,targetCwd:cwd,targetSocket:'new.sock',callbacks:{suspend:async()=>true,resume:async()=>{},writeMeshRecords:async()=>{if(point==='mesh-after')process.exit(73);},releaseClaim:()=>{},releaseLeases:()=>leases.release()}}); process.exit(74);`;
	const child = spawnHidden(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", script, JSON.stringify([f.paths, f.targetCwd, point])],
		{ stdio: "ignore" },
	);
	expect((await once(child, "exit"))[0]).toBe(73);
}
async function recoverFresh(f: ReturnType<typeof segmentedFixture>) {
	const url = new URL("../../src/core/session-move.ts", import.meta.url).href;
	const script = `import {recoverSessionMove,acquireSessionMoveLeases} from ${JSON.stringify(url)};
const paths=JSON.parse(process.argv[1]);const result=await recoverSessionMove({...paths,callbacks:{acquireLeases:j=>acquireSessionMoveLeases(j,j.agentDir),readEnrollmentPath:j=>j.targetFile,readDirectorySocket:j=>j.targetSocket,acquireClaim:()=>true,writeMeshRecords:async()=>{},releaseClaim:()=>{}}});process.stdout.write(JSON.stringify(result));`;
	return JSON.parse(
		execFileSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", script, JSON.stringify(f.paths)],
			{ encoding: "utf8" },
		),
	) as { status: string; messages: string[] };
}
async function historyFixture() {
	const f = segmentedFixture();
	const completedDir = join(f.paths.sourceArtifacts, "sub-completed");
	const deletedDir = join(f.paths.sourceArtifacts, "sub-deleted");
	const nestedDir = join(completedDir, "sub-nested");
	const childFiles = [completedDir, deletedDir, nestedDir].map((dir, index) => {
		mkdirSync(dir, { recursive: true });
		const id = `22222222-2222-4222-8222-${String(index + 1).padStart(12, "0")}`;
		return join(dir, `${id}.jsonl`);
	});
	const [completed, deleted, nested] = childFiles;
	for (const [index, file] of childFiles.entries()) {
		const id = basename(file, ".jsonl");
		const header = {
			type: "session",
			version: 3,
			id,
			timestamp: "t1",
			cwd: home,
			parentSession: index === 2 ? completed : f.paths.sourceFile,
			rlmDepth: index === 2 ? 2 : 1,
		} as const;
		writeFileSync(
			file,
			jsonl([
				header,
				{ type: "session_info", id: "name", parentId: null, timestamp: "t2", name: `history-${index}` },
			]),
		);
		writeFileSync(
			join(dirname(file), "rlm-subagent.json"),
			JSON.stringify({
				type: "rlm_subagent",
				childId: `child-${index}`,
				sessionName: `history-${index}`,
				sessionDir: dirname(file),
				sessionFile: file,
				status: index === 1 ? "deleted" : "completed",
				createdAt: 0,
				updatedAt: "t1",
			}),
		);
	}
	const active = parseStoredSegment(readFileSync(f.paths.sourceFile));
	const old = parseStoredSegment(readFileSync(f.archive));
	const nestedId = basename(nested, ".jsonl");
	const nestedHeader = readEntries(nested)[0] as SessionHeader;
	old[0] = { ...(old[0] as SessionHeader), ...nestedHeader };
	const archiveBytes = Buffer.from(jsonl(old));
	const archive = sessionArchivePath(nested, nestedId, 0);
	mkdirSync(dirname(archive), { recursive: true });
	writeFileSync(archive, archiveBytes);
	const rootHeader = active[0] as SessionHeader;
	active[0] = withRotationRestart(
		{
			...rootHeader,
			...nestedHeader,
			rotation: {
				...rootHeader.rotation!,
				archives: [{ segment: 0, bytes: archiveBytes.length, sha256: hash(archiveBytes) }],
			},
		},
		restartOf(rootHeader)!,
	);
	writeFileSync(nested, jsonl(active));
	const ledger = new RlmSpawnLedger(f.paths.agentDir, f.paths.sourceSessionDir);
	await ledger.appendSpawn({
		childId: "child-1",
		child: deleted,
		parent: f.paths.sourceFile,
		depth: 1,
		name: "deleted",
	});
	await ledger.appendDelete({ childId: "child-1", child: deleted, reason: "parent-teardown" });
	writeFileSync(
		join(f.paths.sourceArtifacts, "rlm-subagents.jsonl"),
		`${JSON.stringify({ type: "rlm_subagent", childId: "child-0", sessionName: "history-0", sessionFile: completed, sessionDir: completedDir, parentSessionFile: f.paths.sourceFile, status: "completed" })}\n`,
	);
	const jobs = AgentCronJobStore.forSessionArtifacts();
	jobs.registerSessionArtifact(nestedId, getSessionArtifactPathForFile(nested));
	const job = await jobs.create({
		sessionId: nestedId,
		activeSessionId: nestedId,
		sessionFile: nested,
		cwd: home,
		prompt: "inactive",
		scheduleText: "in 1 day",
	});
	await jobs.cancel(job.id);
	const target = (file: string) => join(f.paths.targetArtifacts, file.slice(f.paths.sourceArtifacts.length + 1));
	return { ...f, completed, deleted, nested, childFiles, childArchive: archive, archiveBytes, target };
}

function assertMovedHistory(f: Awaited<ReturnType<typeof historyFixture>>) {
	for (const file of f.childFiles) {
		const header = readEntries(f.target(file))[0] as SessionHeader;
		expect(header.cwd).toBe(f.targetCwd);
		expect(header.parentSession).toBe(file === f.nested ? f.target(f.completed) : f.paths.targetFile);
		const display = JSON.parse(readFileSync(join(dirname(f.target(file)), "rlm-subagent.json"), "utf8"));
		expect(display).toMatchObject({
			sessionFile: f.target(file),
			sessionDir: dirname(f.target(file)),
			status: file === f.deleted ? "deleted" : "completed",
		});
	}
	expect(readFileSync(f.target(f.childArchive))).toEqual(f.archiveBytes);
	expect(SessionManager.open(f.target(f.nested)).getEntry("old")).toEqual(f.old);
	const legacy = JSON.parse(readFileSync(join(f.paths.targetArtifacts, "rlm-subagents.jsonl"), "utf8"));
	expect(legacy).toMatchObject({ sessionFile: f.target(f.completed), parentSessionFile: f.paths.targetFile });
	const jobs = AgentCronJobStore.forSessionArtifacts();
	jobs.registerSessionArtifact(basename(f.nested, ".jsonl"), getSessionArtifactPathForFile(f.target(f.nested)));
	expect(jobs.list()).toMatchObject([{ status: "cancelled", sessionFile: f.target(f.nested), cwd: f.targetCwd }]);
	expect(readDeletedRlmChildPaths(f.paths.agentDir).has(f.target(f.deleted))).toBe(true);
	expect(readDeletedRlmChildPaths(f.paths.agentDir).has(f.deleted)).toBe(true);
}

/** Every entry under the test home whose name marks it as part of a session lock. */
function lockFolders(): string[] {
	return fs
		.readdirSync(home, { recursive: true, encoding: "utf8" })
		.filter((path) => basename(path).includes(".jsonl.lock"));
}

describe("uncommitted move recovery (peterkc/prime-agent#625)", () => {
	async function interruptedMove() {
		const f = await historyFixture();
		const { paths } = f;
		const sourceParent = readFileSync(paths.sourceFile);
		const sourceChild = readFileSync(f.deleted);
		await preflightSessionMove(paths);
		await moveCrash(f, "artifacts-after");

		const copied = f.target(f.deleted);
		const journal = readFileSync(paths.journalPath);
		const record = JSON.parse(journal.toString()) as SessionMoveJournal;
		expect(record.phase).toBe("committing");
		expect(record.children?.some((child) => child.deletion?.child === f.deleted)).toBe(true);
		expect(readDeletedRlmChildPaths(paths.agentDir).has(copied)).toBe(true);
		expect(existsSync(paths.sourceFile)).toBe(false);
		expect(readFileSync(paths.sourceBackup)).toEqual(sourceParent);
		expect(existsSync(paths.targetFile)).toBe(false);
		return { f, copied, sourceParent, sourceChild, journal };
	}

	async function recoverWithBackup({ f, sourceParent, sourceChild }: Awaited<ReturnType<typeof interruptedMove>>) {
		const result = await recover(f);
		expect(result.status, result.messages.join("; ")).toBe("rolled_back");
		expect(readFileSync(f.paths.sourceFile)).toEqual(sourceParent);
		expect(readFileSync(f.deleted)).toEqual(sourceChild);
		for (const path of [f.paths.journalPath, f.paths.sourceBackup, f.paths.targetArtifacts, f.paths.targetFile])
			expect(existsSync(path)).toBe(false);
		expect(result.backups).toHaveLength(1);
		const kept = result.backups[0].path;
		expect(kept.startsWith(`${f.paths.targetArtifacts}.kept-`)).toBe(true);
		expect(dirname(kept)).toBe(f.paths.targetArtifactRoot);
		expect(result.messages.join(" ")).toContain(kept);
		return kept;
	}

	it.each([
		["copied", "same agent folder"],
		["copied", "different agent folder"],
		["destination-only", "same agent folder"],
		["destination-only", "different agent folder"],
		["copied", "closed after append"],
		["destination-only", "closed after append"],
	])("protects a %s child (%s)", async (child, writer) => {
		const state = await interruptedMove();
		const { f, copied, sourceParent, journal } = state;
		const { paths } = f;
		const nested =
			child === "destination-only"
				? SessionManager.create(f.targetCwd, join(getSessionArtifactPathForFile(copied), "sub-new"))
				: undefined;
		const target = nested?.newSession({ parentSession: copied, rlmDepth: 2 }) ?? copied;
		const agentDir = writer === "different agent folder" ? join(home, "other-agent") : paths.agentDir;
		const lease = acquireSessionLease(target, agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" }, "create-folder");
		let bytes: Buffer;
		try {
			const manager = nested ?? (await SessionManager.openAsync(target));
			bindSessionWriterLease(manager, lease);
			manager.appendSessionInfo("only at destination after crash");
			bytes = readFileSync(target);
			expect(bytes.toString()).toContain("only at destination after crash");
			if (writer !== "closed after append") {
				const owner = join(`${target}.lock`, "owner.json");
				const ownerBytes = readFileSync(owner);
				expect((await recover(f)).status).toBe("skipped");
				expect(readFileSync(paths.journalPath)).toEqual(journal);
				expect(readFileSync(paths.sourceBackup)).toEqual(sourceParent);
				expect(readFileSync(target)).toEqual(bytes);
				expect(readFileSync(owner)).toEqual(ownerBytes);
				expect(lease?.isHeld()).toBe(true);
			}
		} finally {
			lease?.release();
		}
		const kept = await recoverWithBackup(state);
		const keptChild = target.replace(paths.targetArtifacts, kept);
		expect(readFileSync(keptChild)).toEqual(bytes);
		const reopened = acquireSessionLease(
			keptChild,
			agentDir,
			{ [SESSION_LEASES_ENABLED_ENV]: "1" },
			"existing-folder",
		);
		try {
			expect(reopened?.isHeld()).toBe(true);
			expect(existsSync(`${keptChild}.lock`)).toBe(true);
			const manager = await SessionManager.openAsync(keptChild);
			expect(manager.getSessionName()).toBe("only at destination after crash");
		} finally {
			reopened?.release();
		}
	});

	it.each(["changed", "added", "removed", "unverifiable", "old journal"])("keeps artifacts: %s", async (kind) => {
		const state = await interruptedMove();
		const { paths } = state.f;
		const name = kind === "added" ? "extra.bin" : "rlm-subagents.jsonl";
		const path = join(paths.targetArtifacts, name);
		if (kind === "old journal") {
			const record = JSON.parse(state.journal.toString());
			delete record.targetArtifactSha256;
			writeFileSync(paths.journalPath, JSON.stringify(record));
		} else if (kind === "removed") rmSync(path);
		else if (kind === "unverifiable") symlinkSync(name, join(paths.targetArtifacts, "link"));
		else writeFileSync(path, Buffer.from([4, 3, 2, 1]));
		const bytes = kind === "removed" ? undefined : readFileSync(path);
		const copiedBytes = readFileSync(state.copied);
		const kept = await recoverWithBackup(state);
		expect(readFileSync(state.copied.replace(paths.targetArtifacts, kept))).toEqual(copiedBytes);
		if (bytes) expect(readFileSync(join(kept, name))).toEqual(bytes);
		else expect(existsSync(join(kept, name))).toBe(false);
		if (kind === "unverifiable") expect(fs.readlinkSync(join(kept, "link"))).toBe(name);
	});

	it.each([false, true])("removes the unchanged copy (dead writer lock: %s)", async (stale) => {
		const { f, copied, sourceParent } = await interruptedMove();
		if (stale) cpSync(`${f.deleted}.lock`, `${copied}.lock`, { recursive: true });
		const result = await recover(f);
		expect(result.status).toBe("rolled_back");
		expect(result.backups).toEqual([]);
		expect(readFileSync(f.paths.sourceFile)).toEqual(sourceParent);
		expect(existsSync(f.paths.targetArtifactRoot)).toBe(false);
	});

	it.each(["fsync failure", "process exit"])("reports the kept folder after a post-rename %s", async (failure) => {
		const state = await interruptedMove();
		const { f, journal } = state;
		const { paths } = f;
		writeFileSync(join(paths.targetArtifacts, "new"), "keep");
		const { dev, ino } = lstatSync(paths.targetArtifacts, { bigint: true });
		if (failure === "process exit") {
			await moveCrash(f, "kept-after");
			expect(existsSync(paths.sourceFile)).toBe(false);
		} else {
			const root = lstatSync(paths.targetArtifactRoot, { bigint: true });
			const sync = fs.fsyncSync;
			vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
				if (fs.fstatSync(fd, { bigint: true }).ino === root.ino) throw new Error("directory sync failed");
				sync(fd);
			});
			syncBuiltinESMExports();
			const failed = await recover(f);
			expect(failed.status).toBe("pending");
			expect(failed.messages.join(" ")).toContain("directory sync failed");
		}
		expect(readFileSync(paths.journalPath)).toEqual(journal);
		expect(existsSync(paths.targetArtifacts)).toBe(false);
		const kept = await recoverWithBackup(state);
		expect(kept).toBe(`${paths.targetArtifacts}.kept-${dev}-${ino}`);
		expect(readdirSync(paths.targetArtifactRoot)).toEqual([basename(kept)]);
		expect(readFileSync(join(kept, "new"), "utf8")).toBe("keep");
	});

	it("stays pending if the kept folder was replaced before retry", async () => {
		const f = fixture();
		const j = journalState(f, "committing", "promoted");
		const journal = readFileSync(j.journalPath);
		const { dev, ino } = lstatSync(j.targetArtifacts, { bigint: true });
		const kept = `${j.targetArtifacts}.kept-${dev}-${ino}`;
		renameSync(j.targetArtifacts, join(home, "moved-away"));
		mkdirSync(kept);
		writeFileSync(join(kept, "other"), "foreign");
		const result = await recover(f);
		expect(result.status).toBe("pending");
		expect(result.backups).toEqual([]);
		expect(result.messages.join(" ")).toContain(kept);
		expect(readFileSync(join(kept, "other"), "utf8")).toBe("foreign");
		expect(readFileSync(j.journalPath)).toEqual(journal);
	});

	it("keeps the last copies when a committed move loses its target transcript", async () => {
		const f = segmentedFixture();
		const { paths } = f;
		mkdirSync(paths.sourceArtifacts);
		writeFileSync(join(paths.sourceArtifacts, "only.bin"), "keep");
		await moveCrash(f, "journal-committed-after");
		rmSync(paths.sourceBackup);
		rmSync(paths.sourceArtifacts, { recursive: true });
		rmSync(dirname(f.archive), { recursive: true });
		rmSync(paths.targetFile);
		const archive = sessionArchivePath(paths.targetFile, paths.sessionId, 0);
		const files = [join(paths.targetArtifacts, "only.bin"), archive, paths.journalPath];
		const bytes = files.map((file) => readFileSync(file));
		const result = await recover(f);
		expect(result.status).toBe("pending");
		expect(result.messages.join(" ")).toContain("source transcript and its backup");
		expect(files.map((file) => readFileSync(file))).toEqual(bytes);
	});

	it("keeps the journal and changed folder when the backup rename fails", async () => {
		const { f, copied, journal, sourceParent } = await interruptedMove();
		const extra = join(f.paths.targetArtifacts, "new");
		writeFileSync(extra, "keep");
		const rename = fs.renameSync;
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (from === f.paths.targetArtifacts) {
				mkdirSync(to);
				writeFileSync(join(String(to), "occupied"), "foreign");
			}
			return rename(from, to);
		});
		syncBuiltinESMExports();
		expect((await recover(f)).status).toBe("pending");
		expect(readFileSync(f.paths.journalPath)).toEqual(journal);
		expect(readFileSync(extra, "utf8")).toBe("keep");
		expect(existsSync(`${copied}.lock`)).toBe(false);
		expect(hasSessionLease(copied, f.paths.agentDir)).toBe(false);
		expect(readFileSync(f.paths.sourceFile)).toEqual(sourceParent);
	});

	it("leaves a new owner's locks at the old and kept paths alone", async () => {
		const { f, copied } = await interruptedMove();
		const { paths } = f;
		writeFileSync(join(paths.targetArtifacts, "extra"), "keep");
		const replacements: SessionLease[] = [];
		f.recovery.resume = async () => {
			const kept = readdirSync(paths.targetArtifactRoot).find((name) => name.startsWith(`${paths.sessionId}.kept-`));
			if (!kept) throw new Error("Missing kept folder");
			const moved = copied.replace(paths.targetArtifacts, join(paths.targetArtifactRoot, kept));
			rmSync(`${moved}.lock`, { recursive: true });
			for (const path of [copied, moved]) {
				const lease = acquireSessionLease(
					path,
					join(home, "other"),
					{ [SESSION_LEASES_ENABLED_ENV]: "1" },
					"create-folder",
				);
				if (!lease) throw new Error("Missing replacement lease");
				replacements.push(lease);
			}
		};
		try {
			expect((await recover(f)).status).toBe("rolled_back");
			expect(replacements).toHaveLength(2);
			for (const lease of replacements) expect(lease.isHeld()).toBe(true);
			expect(hasSessionLease(copied, paths.agentDir)).toBe(false);
		} finally {
			for (const lease of replacements) lease.release();
		}
	});

	it("a second worker can open the copied child by path before source recovery", async () => {
		const { f, copied, sourceChild } = await interruptedMove();
		const agentDir = join(home, "other-agent");
		const stop = new Error("stop at the runtime factory");
		vi.stubEnv(SESSION_LEASES_ENABLED_ENV, "1");
		const worker = new AgentDaemon(join(home, "unused.sock"), {
			worker: { authenticationToken: "unused" },
			defaultSessionConfig: { agentDir, cwd: f.targetCwd, sessionDir: f.paths.targetSessionDir },
			createRuntime: async ({ sessionManager }) => {
				expect(sessionManager.getSessionFile()).toBe(copied);
				const owner = join(`${copied}.lock`, "owner.json");
				expect(JSON.parse(readFileSync(owner, "utf8"))).toMatchObject({ sessionPath: copied, pid: process.pid });
				sessionManager.appendSessionInfo("worker append");
				expect(readFileSync(copied, "utf8")).toContain("worker append");
				expect((await recover(f)).status).toBe("skipped");
				expect(readFileSync(copied, "utf8")).toContain("worker append");
				expect(existsSync(owner)).toBe(true);
				expect(readFileSync(f.deleted)).toEqual(sourceChild);
				throw stop;
			},
		});
		const command = { type: "create", sessionPath: copied };
		await expect(Reflect.get(worker, "handleCommand").call(worker, {}, command)).rejects.toBe(stop);
	});
});

describe("moving a session that daemons lock beside its transcripts", () => {
	function withChild() {
		const f = fixture();
		const child = join(f.paths.sourceArtifacts, "sub-1", "child.jsonl");
		mkdirSync(dirname(child), { recursive: true });
		writeFileSync(child, jsonl([{ ...f.entries[0], id: "child", rlmDepth: 1, parentSession: f.paths.sourceFile }]));
		return { ...f, child };
	}

	it.each(["sourceFile", "child"] as const)(
		"refuses the move while a daemon with another agent folder holds the %s",
		(held) => {
			const f = withChild();
			const path = held === "child" ? f.child : f.paths.sourceFile;
			const lease = acquireSessionLease(
				path,
				join(home, "other-agent"),
				{ [SESSION_LEASES_ENABLED_ENV]: "1" },
				"create-folder",
			);
			try {
				const before = [f.paths.sourceFile, f.child].map((file) => readFileSync(file));
				expect(() => acquireSessionMoveLeases(f.paths, f.paths.agentDir)).toThrow(SessionAlreadyActiveError);
				// Only the holder's lock is left.
				expect(lockFolders()).toEqual([expect.stringMatching(/\.jsonl\.lock$/)]);
				expect([f.paths.sourceFile, f.child].map((file) => readFileSync(file))).toEqual(before);
				expect(existsSync(f.paths.targetFile)).toBe(false);
				expect(existsSync(f.paths.targetArtifacts)).toBe(false);
			} finally {
				lease?.release();
			}
			expect(lockFolders()).toEqual([]);
		},
	);

	it("moves past left-over lock folders in the artifacts, copies none of them and removes the old folder", async () => {
		const f = withChild();
		noTrash();
		const gone = join(f.paths.sourceArtifacts, "sub-1", "gone.jsonl.lock");
		for (const path of [gone, `${gone}.guard`, `${gone}.candidate-1-a`, `${gone}.stale-1-b`]) {
			mkdirSync(path);
			writeFileSync(join(path, "owner.json"), "{}");
		}
		expect((await move(f)).status).toBe("moved");
		expect(existsSync(f.paths.sourceArtifacts)).toBe(false);
		expect(lockFolders()).toEqual([]);
		expect(readdirSync(join(f.paths.targetArtifacts, "sub-1"))).toEqual(["child.jsonl"]);
	});

	it("moves retained child history and leaves no lock folder behind", async () => {
		const f = await historyFixture();
		noTrash();
		// The old folder keeps relocation stubs, so a left-over lock folder has to be removed by name.
		const gone = join(dirname(f.completed), "gone.jsonl.lock");
		mkdirSync(gone);
		writeFileSync(join(gone, "owner.json"), "{}");
		expect((await move(f)).status).toBe("moved");
		assertMovedHistory(f);
		expect(lockFolders()).toEqual([]);
	});

	it("deletes a session with retained children and leaves no lock folder behind", () => {
		const f = withChild();
		const leases = acquireSessionDeleteLeases(f.paths.sourceFile, f.paths.agentDir);
		expect(existsSync(`${f.child}.lock`)).toBe(true);
		// The delete removes the artifact tree, locks and all; the release must not put it back.
		rmSync(f.paths.sourceArtifacts, { recursive: true });
		leases.release();
		expect(existsSync(f.paths.sourceArtifacts)).toBe(false);
		expect(lockFolders()).toEqual([]);
	});
});

describe("moving retained child history", () => {
	it("keeps the source when an enrolled child's archive evidence conflicts", async () => {
		const f = await historyFixture();
		noTrash();
		const enrollments = join(f.paths.agentDir, "mesh", "enrollments");
		mkdirSync(enrollments, { recursive: true });
		writeFileSync(
			join(enrollments, `${basename(f.nested, ".jsonl")}.json`),
			JSON.stringify({ sessionFile: f.nested }),
		);
		const rows = parseStoredSegment(readFileSync(f.nested));
		const leaf = rows.find((entry) => entry.id === "leaf");
		if (leaf?.type !== "message") throw new Error("missing fixture leaf");
		leaf.message = assistantMsg("changed child reply");
		const source = jsonl(rows);
		writeFileSync(f.nested, source);

		expect(await move(f)).toMatchObject({
			status: "rolled_back",
			messages: expect.arrayContaining(["Conflicting active/archive session entry: leaf"]),
		});
		expect(existsSync(f.paths.targetFile)).toBe(false);
		expect(existsSync(f.paths.targetArtifacts)).toBe(false);
		expect(readFileSync(f.nested, "utf8")).toBe(source);
		expect(readFileSync(f.childArchive)).toEqual(f.archiveBytes);
	});
	it("fork move F8 explains old stubs and supports preserving them aside before moving back", async () => {
		const f = await historyFixture();
		const outside = join(home, "outside");
		mkdirSync(outside);
		const external = SessionManager.forkFrom(f.nested, home, outside);
		expect((await move(f)).status).toBe("moved");
		const reverse = sessionMovePaths({
			...f.paths,
			sourceFile: f.paths.targetFile,
			sourceSessionDir: f.paths.targetSessionDir,
			targetSessionDir: f.paths.sourceSessionDir,
		});
		if (!reverse.ok) throw new Error(reverse.reason);
		await expect(preflightSessionMove(reverse.value)).rejects.toThrow(/relocation stubs.*Preserve this folder aside/);
		const saved = `${f.paths.sourceArtifacts}.preserved`;
		renameSync(f.paths.sourceArtifacts, saved);
		expect((await move({ ...f, paths: reverse.value })).status).toBe("moved");
		expect(external.getEntry("old")).toEqual(f.old);
		expect(existsSync(join(saved, "sub-completed", "sub-nested", `${basename(f.nested)}.relocated`))).toBe(true);
	});
	it("fork move F7 seeds other target legacy children without making moved history live", async () => {
		const f = await historyFixture();
		const parent = join(f.paths.targetSessionDir, "other.jsonl");
		const artifacts = getSessionArtifactPathForFile(parent);
		mkdirSync(artifacts, { recursive: true });
		const child = join(artifacts, "child.jsonl");
		writeFileSync(parent, jsonl([{ ...f.entries[0], id: "other", rlmDepth: 0 }]));
		writeFileSync(child, jsonl([{ ...f.entries[0], id: "other-child", rlmDepth: 1, parentSession: parent }]));
		writeFileSync(
			join(artifacts, "rlm-subagents.jsonl"),
			JSON.stringify({
				type: "rlm_subagent",
				childId: "other-child",
				sessionName: "other",
				sessionFile: child,
				status: "running",
			}),
		);
		expect((await move(f)).status).toBe("moved");
		const target = new RlmSpawnLedger(
			f.paths.agentDir,
			f.paths.targetSessionDir,
			createRlmLedgerRegistrySeedSource(),
		);
		expect((await target.liveEdges()).map((edge) => edge.child)).toEqual([child]);
		const next = join(home, "next", "sessions");
		mkdirSync(next, { recursive: true });
		await expect(
			preflightSessionMove({
				...f.paths,
				sourceFile: parent,
				sourceSessionDir: f.paths.targetSessionDir,
				targetSessionDir: next,
			}),
		).rejects.toThrow(/live RLM children.*other-child/);
	});
	it.each(["new", "appended", "existing"])(
		"fork move N1 rollback keeps the shared target ledger and tombstones (%s)",
		async (kind) => {
			const f = await historyFixture();
			const ledger = new RlmSpawnLedger(f.paths.agentDir, f.paths.targetSessionDir);
			if (kind === "existing") await ledger.importMoveTombstones([]);
			const other = join(home, "other.jsonl");
			const append = { v: 1, op: "delete", at: "t3", childId: "other", child: other, reason: "user" };
			let sharedBytes: Buffer | undefined;
			const rename = fs.renameSync;
			vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (to === f.paths.sourceBackup) {
					if (kind === "appended") writeFileSync(ledger.ledgerPath, `${JSON.stringify(append)}\n`, { flag: "a" });
					sharedBytes = readFileSync(ledger.ledgerPath);
					throw new Error("stop before publication");
				}
				return rename(from, to);
			});
			syncBuiltinESMExports();
			const result = await move(f);
			expect(result.status).toBe("rolled_back");
			expect(readFileSync(ledger.ledgerPath)).toEqual(sharedBytes);
			expect(result.messages.join(" ")).toContain("target ledger and imported tombstones remain");
			expect(readDeletedRlmChildPaths(f.paths.agentDir).has(f.target(f.deleted))).toBe(true);
			if (kind === "appended") expect(readDeletedRlmChildPaths(f.paths.agentDir).has(append.child)).toBe(true);
			expect(existsSync(`${f.paths.journalPath}.ledger-moving`)).toBe(false);
			expect((await recover(f)).status).toBe("absent");
			expect(existsSync(f.paths.sourceFile)).toBe(true);
			expect(existsSync(f.paths.targetFile)).toBe(false);
		},
	);
	it.each(["move", "recovery"])(
		"fork move N2 tolerates unrelated stale stored and deletion paths during %s",
		async (kind) => {
			const f = await historyFixture();
			const stale = join(home, "stale", "missing.jsonl");
			writeFileSync(dirname(stale), "not a directory");
			const metadata = join(dirname(f.completed), "rlm-subagent.json");
			writeFileSync(metadata, JSON.stringify({ ...JSON.parse(readFileSync(metadata, "utf8")), target: stale }));
			if (kind === "recovery") await moveCrash(f, "active-after");
			const ledger = new RlmSpawnLedger(f.paths.agentDir, f.paths.sourceSessionDir).ledgerPath;
			const record = { v: 1, op: "delete", at: "t3", childId: "stale", child: stale, reason: "user" };
			writeFileSync(ledger, readFileSync(ledger, "utf8").replace("\n", `\n${JSON.stringify(record)}\n`));
			expect((kind === "recovery" ? await recoverFresh(f) : await move(f)).status).toBe("moved");
			assertMovedHistory(f);
			expect(JSON.parse(readFileSync(f.target(metadata), "utf8")).target).toBe(stale);
			expect((await recoverFresh(f)).status).toBe("absent");
		},
	);
	it("fork move F1 keeps pending dispatch records for a childless session", async () => {
		const f = fixture();
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(f.paths.sessionId, f.paths.sourceArtifacts);
		const job = await store.create({
			sessionId: f.paths.sessionId,
			activeSessionId: "active",
			sessionFile: f.paths.sourceFile,
			cwd: home,
			prompt: "pending",
			scheduleText: "in 1 day",
		});
		await store.cancel(job.id);
		const file = join(f.paths.sourceArtifacts, "scheduled-jobs.json");
		const state = JSON.parse(readFileSync(file, "utf8"));
		const dispatches = [{ id: "dispatch", jobId: job.id, claimedAt: "t1", scheduledFor: "t2" }];
		writeFileSync(file, JSON.stringify({ ...state, dispatches }));
		expect((await move(f)).status).toBe("moved");
		expect(JSON.parse(readFileSync(join(f.paths.targetArtifacts, "scheduled-jobs.json"), "utf8")).dispatches).toEqual(
			dispatches,
		);
	});
	it("fork move F2 preserves private rewritten metadata modes", async () => {
		const f = await historyFixture();
		const files = [
			join(dirname(f.completed), "rlm-subagent.json"),
			join(getSessionArtifactPathForFile(f.nested), "scheduled-jobs.json"),
		];
		for (const file of files) fs.chmodSync(file, 0o600);
		expect((await move(f)).status).toBe("moved");
		for (const file of files) expect(fs.statSync(f.target(file)).mode & 0o777).toBe(0o600);
	});
	it("fork move F3 publishes child redirects even when original cleanup is refused", async () => {
		const f = await historyFixture();
		const externalDir = join(home, "external");
		mkdirSync(externalDir);
		const external = SessionManager.forkFrom(f.nested, home, externalDir);
		const write = f.callbacks.writeMeshRecords;
		f.callbacks.writeMeshRecords = async (journal, writes) => {
			await write(journal, writes);
			writeFileSync(join(f.paths.sourceArtifacts, "late"), "new");
		};
		const result = await move(f);
		expect(result.status).toBe("moved");
		expect(result.backups.length).toBeGreaterThan(0);
		expect(JSON.parse(readFileSync(`${f.nested}.relocated`, "utf8")).target).toBe(f.target(f.nested));
		for (const file of [f.nested, f.childArchive]) rmSync(file);
		expect(external.getEntry("old")).toEqual(f.old);
		expect((await recover(f)).status).toBe("absent");
	});
	it.each(["changed", "new"])(
		"#550 keeps and reports a %s original file after the last check of the folder",
		async (kind) => {
			const f = await historyFixture();
			const late = join(f.paths.sourceArtifacts, "late");
			const kept = kind === "new" ? join(f.paths.sourceArtifacts, "added", "file") : late;
			writeFileSync(late, "old");
			const write = f.callbacks.writeMeshRecords;
			const open = fsPromises.open;
			let reads = 0;
			f.callbacks.writeMeshRecords = async (journal, writes) => {
				await write(journal, writes);
				// The first two reads verify the folder; the third is the check of this file right before its removal.
				reads = 0;
				vi.spyOn(fsPromises, "open").mockImplementation(async (path, ...rest) => {
					if (path === late && ++reads === 3) {
						mkdirSync(dirname(kept), { recursive: true });
						writeFileSync(kept, "new");
					}
					return open(path, ...rest);
				});
				syncBuiltinESMExports();
			};
			const result = await move(f);
			expect(result.status).toBe("moved");
			expect(result.backups[0]).toEqual({
				path: f.paths.sourceArtifacts,
				reason: expect.stringContaining(
					kind === "new" ? `New original artifact was not copied: ${kept}` : `Original artifact changed: ${late}`,
				),
			});
			expect(readFileSync(kept, "utf8")).toBe("new");
			expect(readFileSync(f.target(late), "utf8")).toBe("old");
		},
	);
	it("fork move F4 maps aliased operational references, including missing targets, but not external ones", async () => {
		const f = await historyFixture();
		const alias = join(home, "alias");
		symlinkSync(join(home, "source"), alias, "dir");
		const parent = join(alias, "sessions", basename(f.paths.sourceFile));
		const entries = readEntries(f.completed);
		entries[0] = { ...(entries[0] as SessionHeader), parentSession: parent };
		writeFileSync(f.completed, jsonl(entries));
		const metadata = join(dirname(f.completed), "rlm-subagent.json");
		const record = JSON.parse(readFileSync(metadata, "utf8"));
		const missing = join(alias, "session-artifacts", f.paths.sessionId, "missing", "deeper", "file");
		const external = join(alias, "outside", "missing");
		writeFileSync(metadata, JSON.stringify({ ...record, target: missing, parentSessionFile: external }));
		expect((await move(f)).status).toBe("moved");
		expect((readEntries(f.target(f.completed))[0] as SessionHeader).parentSession).toBe(f.paths.targetFile);
		expect(JSON.parse(readFileSync(f.target(metadata), "utf8"))).toMatchObject({
			target: join(f.paths.targetArtifacts, "missing", "deeper", "file"),
			parentSessionFile: external,
		});
	});
	it.each(["source", "target", "rollback"])("fork move F5 canonicalizes artifact-root aliases (%s)", async (side) => {
		const f = await historyFixture();
		const root = side === "target" ? f.paths.targetArtifactRoot : f.paths.sourceArtifactRoot;
		const physical = join(home, "physical-artifacts");
		if (existsSync(root)) renameSync(root, physical);
		else mkdirSync(physical);
		symlinkSync(physical, root, "dir");
		const checked = sessionMovePaths(f.paths);
		if (!checked.ok) throw new Error(checked.reason);
		Object.assign(f.paths, checked.value);
		if (side === "rollback")
			f.callbacks.suspend = async () => {
				throw new Error("suspend failed");
			};
		const result = await move(f);
		expect(result.status).toBe(side === "rollback" ? "rolled_back" : "moved");
		expect(existsSync(f.paths.journalPath)).toBe(false);
		if (side !== "rollback") expect(result.backups).toEqual([]);
		if (side !== "rollback")
			expect(
				readDeletedRlmChildPaths(f.paths.agentDir).has(
					join(f.paths.targetArtifacts, "sub-deleted", basename(f.deleted)),
				),
			).toBe(true);
	});
	it("fork move F5 refuses a child symlink before writing a journal", async () => {
		const f = fixture();
		const outside = join(home, "outside.jsonl");
		writeFileSync(outside, jsonl([{ ...f.entries[0], id: "child", rlmDepth: 1 }]));
		symlinkSync(outside, join(f.paths.sourceArtifacts, "nested", "child.jsonl"));
		await expect(preflightSessionMove(f.paths)).rejects.toThrow(/Artifact is not a regular file or folder/);
		expect(existsSync(f.paths.journalPath)).toBe(false);
	});
	it.each(["registry", "unrelated-ledger"])("fork move F6 preserves childless moves with damaged %s", async (kind) => {
		const f = fixture();
		const file =
			kind === "registry"
				? join(f.paths.sourceArtifacts, "rlm-subagents.jsonl")
				: new RlmSpawnLedger(f.paths.agentDir, join(home, "unrelated")).ledgerPath;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "{torn\nnull\n");
		expect((await move(f)).status).toBe("moved");
		expect(
			readFileSync(kind === "registry" ? join(f.paths.targetArtifacts, "rlm-subagents.jsonl") : file, "utf8"),
		).toBe("{torn\nnull\n");
	});
	it("fork move preserves completed, deleted and nested archived transcripts without creating live children", async () => {
		const f = await historyFixture();
		const externalDir = join(home, "external");
		mkdirSync(externalDir);
		const external = SessionManager.open(SessionManager.forkFrom(f.nested, home, externalDir).getSessionFile()!);
		const size = sessionMoveSize(f.paths);
		expect(size.bytes).toBeGreaterThan(f.archiveBytes.length);
		expect(size.requiredBytes).toBeGreaterThan(size.bytes);
		expect(size.availableBytes).toBeGreaterThan(size.requiredBytes);
		expect((await move(f)).status).toBe("moved");
		assertMovedHistory(f);
		expect(external.getEntry("old")).toEqual(f.old);
		expect(await new RlmSpawnLedger(f.paths.agentDir, f.paths.targetSessionDir).liveEdges()).toEqual([]);
		for (const file of f.childFiles) expect(existsSync(file)).toBe(false);
		expect(JSON.parse(readFileSync(`${f.nested}.relocated`, "utf8"))).toMatchObject({ target: f.target(f.nested) });
		expect((await recover(f)).status).toBe("absent");
	});
	it("fork move keeps child evidence and deletion proof through a second move", async () => {
		const f = await historyFixture();
		const externalDir = join(home, "outside");
		mkdirSync(externalDir);
		const external = SessionManager.forkFrom(f.nested, home, externalDir);
		expect((await move(f)).status).toBe("moved");
		const targetSessionDir = join(home, "third", "sessions");
		mkdirSync(targetSessionDir, { recursive: true });
		const paths = sessionMovePaths({
			...f.paths,
			sourceFile: f.paths.targetFile,
			sourceSessionDir: f.paths.targetSessionDir,
			targetSessionDir,
		});
		if (!paths.ok) throw new Error(paths.reason);
		expect((await move({ ...f, paths: paths.value })).status).toBe("moved");
		expect(external.getEntry("old")).toEqual(f.old);
		const nested = join(paths.value.targetArtifacts, f.nested.slice(f.paths.sourceArtifacts.length + 1));
		expect(SessionManager.open(nested).getEntry("old")).toEqual(f.old);
		expect(
			readDeletedRlmChildPaths(f.paths.agentDir).has(
				join(paths.value.targetArtifacts, f.deleted.slice(f.paths.sourceArtifacts.length + 1)),
			),
		).toBe(true);
	});
	it("fork move keeps unregistered legacy history out of the target ledger seed", async () => {
		const f = fixture();
		const file = join(f.paths.sourceArtifacts, "nested", "history.jsonl");
		writeFileSync(file, jsonl([{ ...f.entries[0], id: "history", parentSession: f.paths.sourceFile, rlmDepth: 1 }]));
		writeFileSync(
			join(f.paths.sourceArtifacts, "rlm-subagents.jsonl"),
			`${JSON.stringify({ type: "rlm_subagent", childId: "history", sessionName: "history", sessionFile: file, sessionDir: dirname(file), status: "completed" })}\n`,
		);
		await new RlmSpawnLedger(f.paths.agentDir, f.paths.sourceSessionDir).importMoveTombstones([]);
		expect((await move(f)).status).toBe("moved");
		const target = new RlmSpawnLedger(
			f.paths.agentDir,
			f.paths.targetSessionDir,
			createRlmLedgerRegistrySeedSource(),
		);
		expect(await target.liveEdges()).toEqual([]);
		expect(readDeletedRlmChildPaths(f.paths.agentDir).size).toBe(0);
	});
	it.each([
		"journal-suspending-after",
		"journal-copying-after",
		"copy-after",
		"journal-verified-after",
		"ledger-link-before",
		"ledger-link-after",
		"ledger-eexist-before-cleanup",
		"journal-committing-after",
		"source-after",
		"artifacts-after",
		"active-after",
		"journal-committed-after",
		"mesh-after",
		"child-redirect-after",
	])("fork move recovers child history in a fresh process at %s", async (point) => {
		const f = await historyFixture();
		await moveCrash(f, point);
		const ledger = new RlmSpawnLedger(f.paths.agentDir, f.paths.targetSessionDir).ledgerPath;
		const shared = existsSync(ledger) ? readFileSync(ledger) : undefined;
		expect(existsSync(`${f.paths.journalPath}.ledger-moving`)).toBe(point.startsWith("ledger-"));
		const published = existsSync(f.paths.targetFile);
		expect((await recoverFresh(f)).status).toBe(published ? "moved" : "rolled_back");
		if (published) assertMovedHistory(f);
		else for (const file of f.childFiles) expect(existsSync(file)).toBe(true);
		expect(existsSync(`${f.paths.journalPath}.ledger-moving`)).toBe(false);
		expect(existsSync(ledger) ? readFileSync(ledger) : undefined).toEqual(shared);
		expect((await recoverFresh(f)).status).toBe("absent");
		if (point.startsWith("ledger-")) {
			expect((await move(f)).status).toBe("moved");
			assertMovedHistory(f);
		}
	});
	it.each(["escape", "duplicate", "deletion", "prefix", "archive"])(
		"fork move keeps backups when child recovery cannot prove %s",
		async (kind) => {
			const f = await historyFixture();
			await moveCrash(f, "active-after");
			const journal = JSON.parse(readFileSync(f.paths.journalPath, "utf8")) as SessionMoveJournal;
			if (kind === "prefix") writeFileSync(f.target(f.completed), "corrupt");
			else if (kind === "archive") writeFileSync(f.target(f.childArchive), "corrupt");
			else {
				const children = journal.children!.map((child) => ({ ...child }));
				if (kind === "escape") children[0].relative = "../outside.jsonl";
				if (kind === "duplicate") children.push(children[0]);
				if (kind === "deletion")
					children.find((child) => child.deletion)!.deletion = {
						...children.find((child) => child.deletion)!.deletion!,
						child: f.completed,
					};
				writeFileSync(f.paths.journalPath, JSON.stringify({ ...journal, children }));
			}
			expect((await recoverFresh(f)).status).toBe("pending");
			expect(existsSync(f.paths.journalPath)).toBe(true);
			for (const file of f.childFiles) expect(existsSync(file)).toBe(true);
		},
	);
	it.each([
		"completed-edge",
		"nested-edge",
		"nested-lease",
		"artifact-lease",
		"target-lease",
		"nested-job",
		"nested-paused",
		"target-child-id",
		"ledger-staging",
		"space",
	])("fork move refuses %s before changing original history", async (kind) => {
		const f = await historyFixture();
		let release = () => {};
		try {
			if (kind.endsWith("edge"))
				await new RlmSpawnLedger(f.paths.agentDir, f.paths.sourceSessionDir).appendSpawn({
					childId: "blocking",
					child: kind === "completed-edge" ? f.completed : f.nested,
					parent: kind === "completed-edge" ? f.paths.sourceFile : f.completed,
					depth: kind === "completed-edge" ? 1 : 2,
					name: "blocking",
				});
			if (kind.endsWith("lease")) {
				const held =
					kind === "nested-lease"
						? f.nested
						: kind === "target-lease"
							? f.target(f.nested)
							: join(f.paths.sourceArtifacts, "nested", "file.bin");
				if (kind === "artifact-lease") {
					mkdirSync(dirname(held), { recursive: true });
					writeFileSync(held, "leased artifact");
				}
				const lease = acquireSessionLease(held, f.paths.agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" })!;
				release = () => lease.release();
			}
			if (kind === "nested-job" || kind === "nested-paused") {
				const nestedId = basename(f.nested, ".jsonl");
				const store = AgentCronJobStore.forSessionArtifacts();
				store.registerSessionArtifact(nestedId, getSessionArtifactPathForFile(f.nested));
				const job = await store.create({
					sessionId: nestedId,
					activeSessionId: nestedId,
					sessionFile: f.nested,
					cwd: home,
					source: "heartbeat",
					prompt: "block",
					scheduleText: "in 1 day",
				});
				if (kind === "nested-paused") await store.manageHeartbeat(nestedId, job.id, "pause");
			}
			if (kind === "target-child-id")
				writeFileSync(join(f.paths.targetSessionDir, "conflict.jsonl"), readFileSync(f.completed));
			const staging = `${f.paths.journalPath}.ledger-moving`;
			if (kind === "ledger-staging") {
				mkdirSync(dirname(staging), { recursive: true });
				writeFileSync(staging, "keep");
			}
			if (kind === "space")
				vi.spyOn(fs, "statfsSync").mockReturnValue({ bavail: 0, bsize: 4096 } as ReturnType<typeof fs.statfsSync>);
			syncBuiltinESMExports();
			const before = f.childFiles.map((file) => readFileSync(file));
			const operation = kind.endsWith("lease") ? move(f) : preflightSessionMove(f.paths);
			await expect(operation).rejects.toThrow(
				kind.endsWith("edge")
					? /blocking.*Completed children/
					: kind === "space"
						? /Not enough target space/
						: kind === "ledger-staging"
							? /Move destination already exists/
							: kind === "target-child-id"
								? /Target already holds/
								: kind.endsWith("lease")
									? /already active/
									: /scheduled job/,
			);
			if (kind === "ledger-staging") {
				expect((await move(f)).status).toBe("rolled_back");
				expect(readFileSync(staging, "utf8")).toBe("keep");
				expect(existsSync(f.paths.journalPath)).toBe(false);
				expect(existsSync(f.paths.sourceFile)).toBe(true);
			}
			expect(f.childFiles.map((file) => readFileSync(file))).toEqual(before);
			expect(existsSync(f.paths.targetFile)).toBe(false);
		} finally {
			release();
		}
	});
});

describe("archive lifecycle", () => {
	it.each(["plain", "segmented", "collision"])(
		"peterkc/prime-agent#60 preserves the archive owner (%s copy)",
		async (kind) => {
			const f = segmentedFixture();
			noTrash();
			const bytes = readFileSync(f.archive);
			const path = join(f.paths.sourceSessionDir, "session-export.jsonl");
			writeFileSync(path, kind === "segmented" ? readFileSync(f.paths.sourceFile) : bytes);
			expect(() => SessionManager.assertImportEvidence(path, path)).not.toThrow();
			const paths = sessionMovePaths({ ...f.paths, sourceFile: path });
			if (!paths.ok) throw new Error(paths.reason);
			const legacy = join(f.paths.targetSessionDir, `2026-01-01_${f.paths.sessionId}.jsonl`);
			if (kind === "collision") writeFileSync(legacy, bytes);
			if (kind === "segmented") await expect(preflightSessionMove(paths.value)).rejects.toThrow(/archive owner/);
			if (kind !== "plain") {
				const moved = await move({ ...f, paths: paths.value });
				expect(moved.status).toBe("rolled_back");
				expect(moved.messages.join(" ")).toContain("archive owner");
				expect(existsSync(paths.value.journalPath) || existsSync(paths.value.targetFile)).toBe(false);
			}
			if (kind === "collision") expect(readFileSync(legacy)).toEqual(bytes);
			expect((await deleteSessionFile(path)).ok).toBe(true);
			expect(readFileSync(f.archive)).toEqual(bytes);
			expect(existsSync(f.paths.sourceFile)).toBe(true);
		},
	);
	it.each(["archive-before", "archive-after", "active-after", "redirect-before", "redirect-after"])(
		"recovers a fresh process at %s without changing archive bytes or later appends",
		async (point) => {
			const f = segmentedFixture();
			const bytes = readFileSync(f.archive);
			const source = readFileSync(f.paths.sourceFile);
			for (const name of [".DS_Store", "2.jsonl.999999.11111111-1111-4111-8111-111111111111.tmp"])
				writeFileSync(join(dirname(f.archive), name), "clutter");
			await moveCrash(f, point);
			const committed = point.startsWith("active") || point.startsWith("redirect");
			expect(await findAgentTraceFiles(f.paths.targetSessionDir)).toEqual(committed ? [f.paths.targetFile] : []);
			if (committed) SessionManager.open(f.paths.targetFile).appendCustomEntry("late", { keep: true });
			const appended = committed ? readFileSync(f.paths.targetFile) : undefined;
			const activeTarget = committed
				? acquireSessionLease(f.paths.targetFile, f.paths.agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" })
				: undefined;
			try {
				expect((await recoverFresh(f)).status).toBe(committed ? "moved" : "rolled_back");
			} finally {
				activeTarget?.release();
			}
			expect(
				readFileSync(committed ? sessionArchivePath(f.paths.targetFile, f.paths.sessionId, 0) : f.archive),
			).toEqual(bytes);
			if (committed) {
				expect(readFileSync(f.paths.targetFile)).toEqual(appended);
				expect(SessionManager.open(f.paths.targetFile).getEntry("old")).toEqual(f.old);
				expect(JSON.parse(readFileSync(`${f.paths.sourceFile}.relocated`, "utf8"))).toEqual({
					version: 1,
					sessionId: f.paths.sessionId,
					target: f.paths.targetFile,
				});
			} else {
				expect(readFileSync(f.paths.sourceFile)).toEqual(source);
				expect(existsSync(`${f.paths.sourceFile}.relocated`)).toBe(false);
			}
			expect((await recoverFresh(f)).status).toBe("absent");
		},
	);
	it.each(["forkFrom", "createBranchedSession"] as const)(
		"keeps bounded %s and fork-of-fork evidence across source moves, then reports permanent deletion",
		async (kind) => {
			const f = segmentedFixture();
			noTrash();
			const bytes = readFileSync(f.archive);
			const originalFile = f.paths.sourceFile;
			const source = SessionManager.open(f.paths.sourceFile);
			const fork =
				kind === "forkFrom"
					? SessionManager.forkFrom(f.paths.sourceFile, home, f.paths.sourceSessionDir)
					: SessionManager.open(source.createBranchedSession(source.getLeafId()!)!);
			const nested = SessionManager.forkFrom(fork.getSessionFile()!, home, f.paths.sourceSessionDir);
			const late = SessionManager.open(f.paths.sourceFile).appendMessage(userMsg("post-fork"));
			expect((await move(f)).status).toBe("moved");
			const after = SessionManager.forkFrom(f.paths.targetFile, home, f.paths.sourceSessionDir);
			const finalDir = join(home, "final", "sessions");
			mkdirSync(finalDir, { recursive: true });
			const again = sessionMovePaths({
				...f.paths,
				sourceSessionDir: f.paths.targetSessionDir,
				sourceFile: f.paths.targetFile,
				targetSessionDir: finalDir,
			});
			if (!again.ok) throw new Error(again.reason);
			Object.assign(f.paths, again.value);
			expect((await move(f)).status).toBe("moved");
			for (const child of [fork, nested, after]) {
				expect(child.getEntry("old")).toEqual(f.old);
				expect(child.isEntryOnBranch("old")).toBe(true);
				expect(child.getEntries().some((entry) => entry.id === "old")).toBe(false);
				expect(child.getTree().some((node) => node.entry.id === "old")).toBe(false);
				expect(existsSync(dirname(sessionArchivePath(child.getSessionFile()!, child.getSessionId(), 0)))).toBe(
					false,
				);
			}
			expect(fork.getEntry(late)).toBeUndefined();
			expect(nested.isEntryOnBranch(late)).toBe(false);
			expect(readFileSync(sessionArchivePath(f.paths.targetFile, f.paths.sessionId, 0))).toEqual(bytes);
			const ownBytes = readFileSync(fork.getSessionFile()!);
			const ownHeader = fork.getHeader()!;
			const ownRotation = ownHeader.rotation!;
			const ownArchive = sessionArchivePath(fork.getSessionFile()!, fork.getSessionId(), ownRotation.segment);
			mkdirSync(dirname(ownArchive), { recursive: true });
			writeFileSync(ownArchive, ownBytes);
			const reference = { segment: ownRotation.segment, bytes: ownBytes.length, sha256: hash(ownBytes) };
			const rotation = { ...ownRotation, segment: ownRotation.segment + 1, archives: [reference] };
			const archivedHeader = withRotationRestart({ ...ownHeader, rotation }, restartOf(ownHeader)!);
			writeFileSync(fork.getSessionFile()!, jsonl([archivedHeader, ...fork.getEntries()]));
			fork.setSessionFile(fork.getSessionFile()!);
			const connection = Object.create(InProcessAgentConnection.prototype) as InProcessAgentConnection;
			Reflect.set(connection, "runtimeHost", { services: { agentDir: f.paths.agentDir } });
			expect((await connection.deleteSavedSession(f.paths.targetFile)).ok).toBe(true);
			for (const file of [f.paths.sourceFile, originalFile]) expect(existsSync(`${file}.relocated`)).toBe(false);
			for (const child of [fork, nested, after]) {
				expect(child.getEntry("kept")?.id).toBe("kept");
				expect(() => child.getEntry("old")).toThrow(/permanent deletion/);
				const local = child.appendCustomEntry("usable", { keep: true });
				expect(child.getEntry(local)?.id).toBe(local);
				expect(child.isEntryOnBranch(local)).toBe(true);
				const header = child.getHeader()!;
				const files = readdirSync(child.getSessionDir());
				if (header.rotation!.archives.length) {
					const bytes = readFileSync(child.getSessionFile()!);
					expect(() => child.createBranchedSession(local)).toThrow(/permanent deletion/);
					expect(readFileSync(child.getSessionFile()!)).toEqual(bytes);
					expect(readdirSync(child.getSessionDir())).toEqual(files);
				} else {
					const cold = SessionManager.open(child.createBranchedSession(local)!);
					expect(cold.getHeader()).toMatchObject({
						parentSession: header.parentSession,
						rotation: header.rotation,
					});
					expect(cold.isEntryOnBranch(local)).toBe(true);
					expect(() => cold.getEntry("old")).toThrow(/permanent deletion/);
				}
			}
		},
	);
	it.each(["valid", "corrupt", "missing"])(
		"refuses %s archives and lexical/symlink aliases in move and raw delete",
		async (state) => {
			const f = segmentedFixture();
			if (state === "corrupt") writeFileSync(f.archive, "not-json");
			if (state === "missing") rmSync(f.archive);
			const alias = join(home, "archive-alias");
			symlinkSync(dirname(f.archive), alias, "dir");
			const paths = [
				f.archive,
				join(dirname(f.archive), "..", f.paths.sessionId, "0.jsonl"),
				join(alias, "0.jsonl"),
			];
			const before = existsSync(f.archive) ? readFileSync(f.archive) : undefined;
			for (const path of paths) {
				expect((await deleteSessionFile(path)).ok).toBe(false);
				expect(sessionMovePaths({ ...f.paths, sourceFile: path }).ok).toBe(false);
				expect(
					(
						await relocateSession({
							paths: { ...f.paths, sourceFile: path },
							targetCwd: f.targetCwd,
							targetSocket: "new.sock",
							callbacks: f.callbacks,
						})
					).status,
				).toBe("rolled_back");
			}
			expect(existsSync(f.archive) ? readFileSync(f.archive) : undefined).toEqual(before);
			expect(readdirSync(dirname(f.archive))).toEqual(state === "missing" ? [] : ["0.jsonl"]);
			expect(existsSync(join(f.paths.agentDir, "session-leases"))).toBe(false);
		},
	);
	it.each([
		"success",
		"transcript-failure",
		"cleanup-failure",
		"cleanup-json",
		"dead-temp",
		"finder-file",
		"late-failure",
		"cleanup-once",
		"legacy-late-failure",
		"legacy-cleanup-once",
		"owner-original",
		"owner-backup",
		"redirect",
		"missing-redirect",
		"live-temp",
	])(
		"validates evidence before saved deletion and reports %s without removing another session archive",
		async (scenario) => {
			const state = scenario.replace(/^legacy-/, "");
			let f = segmentedFixture();
			noTrash();
			if (scenario.startsWith("legacy-")) {
				const path = join(f.paths.sourceSessionDir, `2026-01-01_${f.paths.sessionId}.jsonl`);
				renameSync(f.paths.sourceFile, path);
				f = { ...f, paths: { ...f.paths, sourceFile: path } };
			}
			const duplicate = state.startsWith("owner-");
			if (duplicate) {
				const path = join(f.paths.sourceSessionDir, `backup_${f.paths.sessionId}.jsonl`);
				writeFileSync(path, readFileSync(f.paths.sourceFile));
				if (state === "owner-backup") f = { ...f, paths: { ...f.paths, sourceFile: path } };
				const paths = sessionMovePaths(f.paths);
				if (!paths.ok) throw new Error(paths.reason);
				f = { ...f, paths: paths.value };
			}
			const incomplete = duplicate || ["late-failure", "cleanup-once"].includes(state);
			const artifacts = getSessionArtifactPathForFile(f.paths.sourceFile);
			const other = join(dirname(dirname(f.archive)), "22222222-2222-4222-8222-222222222222");
			mkdirSync(other);
			writeFileSync(join(other, "0.jsonl"), "other");
			if (state === "cleanup-json") writeFileSync(f.archive, "{");
			if (state === "dead-temp")
				writeFileSync(join(dirname(f.archive), "2.jsonl.999999.11111111-1111-4111-8111-111111111111.tmp"), "torn");
			if (state === "finder-file") writeFileSync(join(dirname(f.archive), ".DS_Store"), "finder");
			mkdirSync(artifacts, { recursive: true });
			writeFileSync(join(artifacts, "keep"), "artifact");
			if (state === "live-temp")
				writeFileSync(`${f.archive}.${process.pid}.11111111-1111-4111-8111-111111111111.tmp`, "live");
			if (state === "redirect" || state === "missing-redirect") {
				const source = SessionManager.open(f.paths.sourceFile);
				source.getHeader()!.previousSessionPaths = [join(home, "previous.jsonl")];
				if (state === "redirect") writeFileSync(join(home, "previous.jsonl.relocated"), "{");
				writeFileSync(f.paths.sourceFile, jsonl([source.getHeader()!, ...source.getEntries()]));
			}
			const before = readFileSync(f.archive);
			if (state === "transcript-failure") {
				vi.spyOn(fsPromises, "unlink").mockRejectedValue(new Error("unlink refused"));
				syncBuiltinESMExports();
			}
			if (state === "cleanup-failure") symlinkSync(other, join(dirname(f.archive), "foreign"), "dir");
			if (duplicate || state === "cleanup-failure" || state === "live-temp") {
				const moved = await move(f);
				expect(moved.status).toBe("rolled_back");
				if (duplicate) expect(moved.messages.join(" ")).toContain("archive owner");
				expect(existsSync(f.paths.journalPath) || existsSync(f.paths.targetFile)).toBe(false);
			}
			if (state === "cleanup-once") {
				vi.spyOn(fsPromises, "rm").mockRejectedValueOnce(new Error("archive removal failed"));
				syncBuiltinESMExports();
			}
			const sourceBytes = readFileSync(f.paths.sourceFile);
			const reservation = acquireSessionDeleteLeases(f.paths.sourceFile, f.paths.agentDir);
			let removed = false;
			try {
				const result = await deleteSessionFile(f.paths.sourceFile, {
					afterFileRemoved: () => {
						removed = true;
						expect(existsSync(f.paths.sourceFile)).toBe(false);
						expect(readFileSync(f.archive)).toEqual(before);
						if (state === "late-failure") writeFileSync(join(dirname(f.archive), "late-unknown"), "keep");
					},
				});
				const refused = ["cleanup-failure", "cleanup-json", "redirect", "live-temp"].includes(state);
				expect(result.ok).toBe(!refused && state !== "transcript-failure" && !incomplete);
				if (refused) expect(readFileSync(f.paths.sourceFile).equals(sourceBytes)).toBe(true);
				if (!result.ok) {
					expect(result.error).toMatch(
						state === "transcript-failure"
							? /unlink refused/
							: incomplete
								? /transcript removed; cleanup incomplete/
								: /Cannot delete/,
					);
					if (state !== "transcript-failure") expect(result.error).toContain(dirname(f.archive));
					if (duplicate) expect(result.error).toContain("archive owner");
				}
			} finally {
				reservation.release();
			}
			const kept = ["transcript-failure", "cleanup-failure", "cleanup-json", "redirect", "live-temp"].includes(
				state,
			);
			expect(removed).toBe(!kept);
			expect(existsSync(artifacts)).toBe(kept);
			expect(existsSync(f.archive)).toBe(kept || incomplete);
			if (incomplete) {
				expect(readFileSync(f.archive)).toEqual(before);
				const retried = await deleteSessionFile(f.paths.sourceFile);
				expect(retried).toMatchObject({ ok: false, error: expect.stringContaining(dirname(f.archive)) });
				expect(existsSync(f.archive)).toBe(true);
			}
			expect(readFileSync(join(other, "0.jsonl"), "utf8")).toBe("other");
		},
	);
	it("reserves in-process saved deletion against a live canonical writer and permits it after release", async () => {
		const f = segmentedFixture();
		noTrash();
		const connection = Object.create(InProcessAgentConnection.prototype) as InProcessAgentConnection;
		Reflect.set(connection, "runtimeHost", { services: { agentDir: f.paths.agentDir } });
		const lease = acquireSessionLease(f.paths.sourceFile, f.paths.agentDir, {
			PRIME_AGENT_INTERNAL_SESSION_LEASES: "1",
		});
		try {
			await expect(connection.deleteSavedSession(f.paths.sourceFile)).rejects.toThrow(SessionAlreadyActiveError);
			expect(existsSync(f.archive)).toBe(true);
		} finally {
			lease?.release();
		}
		expect((await connection.deleteSavedSession(f.paths.sourceFile)).ok).toBe(true);
		expect(existsSync(f.archive)).toBe(false);
	});
	it.each(["digest", "identity", "incomplete", "path", "version", "owner"])(
		"keeps both archive sets when committed recovery cannot prove %s",
		async (kind) => {
			const f = segmentedFixture();
			await moveCrash(f, "active-after");
			const journal = JSON.parse(readFileSync(f.paths.journalPath, "utf8"));
			if (kind === "digest") writeFileSync(sessionArchivePath(f.paths.targetFile, f.paths.sessionId, 0), "damaged");
			else if (kind === "identity") journal.archiveMove.identity = "0:0";
			else if (kind === "incomplete") delete journal.archiveMove.sourceIdentity;
			else if (kind === "path") journal.archiveMove.source = home;
			else if (kind === "owner") {
				const paths = sessionMovePaths({
					...f.paths,
					sourceFile: join(f.paths.sourceSessionDir, "session-copy.jsonl"),
				});
				if (!paths.ok) throw new Error(paths.reason);
				Object.assign(journal, paths.value);
				journal.archiveMove.previousPaths = [paths.value.sourceFile];
			} else journal.archiveMove.version = 2;
			writeFileSync(f.paths.journalPath, JSON.stringify(journal));
			const before = readFileSync(f.paths.journalPath);
			expect((await recoverFresh(f)).status).toBe("pending");
			expect(readFileSync(f.paths.journalPath)).toEqual(before);
			expect(existsSync(f.archive)).toBe(true);
			expect(existsSync(sessionArchivePath(f.paths.targetFile, f.paths.sessionId, 0))).toBe(true);
		},
	);
	it("refuses a rollback temporary redirected to another session archive even with its copied directory identity", async () => {
		const f = segmentedFixture();
		await moveCrash(f, "archive-before");
		const journal = JSON.parse(readFileSync(f.paths.journalPath, "utf8"));
		const other = join(dirname(journal.archiveMove.target), "22222222-2222-4222-8222-222222222222");
		mkdirSync(other);
		const file = join(other, "0.jsonl");
		writeFileSync(
			file,
			readFileSync(f.archive, "utf8").replace(f.paths.sessionId, "22222222-2222-4222-8222-222222222222"),
		);
		const bytes = readFileSync(file);
		const stat = lstatSync(other, { bigint: true });
		journal.archiveMove.temporary = other;
		journal.archiveMove.identity = `${stat.dev}:${stat.ino}`;
		writeFileSync(f.paths.journalPath, JSON.stringify(journal));
		expect((await recoverFresh(f)).status).toBe("pending");
		expect(readFileSync(file)).toEqual(bytes);
		expect(existsSync(f.archive)).toBe(true);
	});
	it("moves an inherited-only fork without copying its parent's archives", async () => {
		const f = segmentedFixture();
		noTrash();
		const parent = f.paths.sourceFile;
		const fork = SessionManager.forkFrom(parent, home, f.paths.sourceSessionDir);
		const paths = sessionMovePaths({
			...f.paths,
			sessionId: fork.getSessionId(),
			sourceFile: fork.getSessionFile()!,
		});
		if (!paths.ok) throw new Error(paths.reason);
		Object.assign(f.paths, paths.value);
		expect((await move(f)).status).toBe("moved");
		const moved = SessionManager.open(f.paths.targetFile);
		expect(moved.getEntry("old")).toEqual(f.old);
		expect(existsSync(dirname(sessionArchivePath(f.paths.targetFile, moved.getSessionId(), 0)))).toBe(false);
		expect(existsSync(f.archive)).toBe(true);
	});
	it.each(["file", "folder"])("deletes through a %s symlink", async (kind) => {
		const f = segmentedFixture();
		noTrash();
		const folder = join(home, "logical", "sessions");
		mkdirSync(dirname(folder));
		if (kind === "folder") symlinkSync(f.paths.sourceSessionDir, folder, "dir");
		else mkdirSync(folder);
		const alias = join(folder, kind === "file" ? "alias.jsonl" : basename(f.paths.sourceFile));
		if (kind === "file") symlinkSync(f.paths.sourceFile, alias);
		const artifacts = join(dirname(folder), "session-artifacts", basename(alias).replace(/\.jsonl$/, ""));
		mkdirSync(artifacts, { recursive: true });
		writeFileSync(join(artifacts, "keep"), "artifact");
		const reservation = acquireSessionDeleteLeases(alias, f.paths.agentDir);
		try {
			expect((await deleteSessionFile(alias)).ok).toBe(true);
		} finally {
			reservation.release();
		}
		for (const path of [f.paths.sourceFile, f.archive, artifacts]) expect(existsSync(path)).toBe(false);
	});
});
function rotateMovedSession(f: Fixture, segment: number, gitBranch?: string): string {
	const manager = SessionManager.open(f.paths.targetFile);
	const lease = acquireSessionLease(f.paths.targetFile, f.paths.agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" });
	try {
		bindSessionWriterLease(manager, lease);
		manager.appendMessage(userMsg("x".repeat(SESSION_ROTATION_THRESHOLD_BYTES)));
		const kept = manager.appendMessage(userMsg("new kept"));
		if (gitBranch) manager.appendGitState({ branch: gitBranch });
		const reply = manager.appendMessage(assistantMsg("next reply"));
		const compact = manager.appendCompaction("next summary", kept, 100);
		expect(manager.rotateAfterCompaction(compact, f.paths.agentDir)).toEqual({ status: "rotated", segment });
		return reply;
	} finally {
		lease?.release();
	}
}

describe("moved archive ancestry", () => {
	it.each(["direct", "cut"] as const)("rotates and reopens after a move across a %s git_state edge", async (edge) => {
		const f = segmentedFixture(edge);
		noTrash();
		const before = readFileSync(f.archive);
		expect((await move(f)).status).toBe("moved");
		const moved = SessionManager.open(f.paths.targetFile);
		if (edge === "cut") expect(restartOf(moved.getHeader())?.originalParents.kept).toBe("answer");
		else expect(moved.getEntry("leaf")?.parentId).toBe("kept");
		rotateMovedSession(f, 2);
		const reopened = SessionManager.open(f.paths.targetFile);
		expect(reopened.getEntry("old")).toEqual(f.old);
		expect(readFileSync(sessionArchivePath(f.paths.targetFile, f.paths.sessionId, 0)).equals(before)).toBe(true);
	});

	it("resolves projected historical parents after two post-move rotations and reopen", async () => {
		const f = segmentedFixture("direct");
		noTrash();
		const before = readFileSync(f.archive);
		expect((await move(f)).status).toBe("moved");
		rotateMovedSession(f, 2);
		const secondArchive = sessionArchivePath(f.paths.targetFile, f.paths.sessionId, 1);
		const afterFirst = readFileSync(secondArchive);
		rotateMovedSession(f, 3);
		const reopened = SessionManager.open(f.paths.targetFile);
		for (const [id, parentId] of Object.entries({
			old: null,
			answer: "old",
			kept: "answer",
			"git-first": "kept",
			"git-last": "kept",
			sibling: "kept",
			leaf: "kept",
		}))
			expect(reopened.getEntry(id)).toMatchObject({ id, parentId });
		expect(reopened.isEntryOnBranch("old")).toBe(true);
		expect(reopened.isEntryOnBranch("git-last")).toBe(false);
		expect(reopened.isEntryOnBranch("sibling")).toBe(false);
		expect(readFileSync(sessionArchivePath(f.paths.targetFile, f.paths.sessionId, 0)).equals(before)).toBe(true);
		expect(readFileSync(secondArchive).equals(afterFirst)).toBe(true);
	});

	it("retains Git state through rotation and resolves archived ancestry after a second move and rotation", async () => {
		const f = segmentedFixture("direct");
		noTrash();
		expect((await move(f)).status).toBe("moved");
		const reply = rotateMovedSession(f, 2, "between-moves");
		const firstTarget = SessionManager.open(f.paths.targetFile);
		const git = firstTarget.getEntries().find((entry) => entry.type === "git_state");
		expect(git).toMatchObject({ git: { branch: "between-moves" } });
		expect(firstTarget.getEntry(reply)?.parentId).toBe(git!.id);

		const targetSessionDir = join(home, "final", "sessions");
		mkdirSync(targetSessionDir, { recursive: true });
		const again = sessionMovePaths({
			...f.paths,
			sourceFile: f.paths.targetFile,
			sourceSessionDir: f.paths.targetSessionDir,
			targetSessionDir,
		});
		if (!again.ok) throw new Error(again.reason);
		const second = { ...f, paths: again.value };
		expect((await move(second)).status).toBe("moved");
		rotateMovedSession(second, 3);
		const reopened = SessionManager.open(second.paths.targetFile);
		expect(reopened.getEntry("old")).toEqual(f.old);
		expect(reopened.getEntry(reply)).toMatchObject({ id: reply, parentId: git!.parentId });
	});

	it("rejects a non-prefix archive move history", async () => {
		const f = segmentedFixture("direct");
		noTrash();
		expect((await move(f)).status).toBe("moved");
		rotateMovedSession(f, 2);
		const rows = parseStoredSegment(readFileSync(f.paths.targetFile));
		(rows[0] as SessionHeader).previousSessionPaths = [join(home, "unrelated", basename(f.paths.sourceFile))];
		writeFileSync(f.paths.targetFile, jsonl(rows));
		expect(() => SessionManager.open(f.paths.targetFile).getEntry("old")).toThrow(
			"Conflicting archived session ancestry or entry: leaf",
		);
	});

	it.each([
		"unrelated parent",
		"retained git_state",
		"changed payload",
		"missing move history",
		"same-folder move history",
		"foreign-owner move history",
	])("still rejects a conflict with %s", async (kind) => {
		const f = segmentedFixture("direct");
		noTrash();
		const archived = parseStoredSegment(readFileSync(f.archive));
		expect((await move(f)).status).toBe("moved");
		const rows = parseStoredSegment(readFileSync(f.paths.targetFile));
		const leaf = rows.find((entry) => entry.id === "leaf");
		if (leaf?.type !== "message") throw new Error("missing fixture leaf");
		if (kind === "unrelated parent") leaf.parentId = null;
		else if (kind === "changed payload") leaf.message = assistantMsg("changed");
		else if (kind === "missing move history") Reflect.deleteProperty(rows[0], "previousSessionPaths");
		else if (kind === "same-folder move history")
			(rows[0] as SessionHeader).previousSessionPaths = [
				join(f.paths.targetSessionDir, `old_${basename(f.paths.targetFile)}`),
			];
		else if (kind === "foreign-owner move history")
			(rows[0] as SessionHeader).previousSessionPaths = [
				join(f.paths.sourceSessionDir, "22222222-2222-4222-8222-222222222222.jsonl"),
			];
		else rows.splice(rows.indexOf(leaf), 0, ...archived.filter((entry) => entry.type === "git_state"));
		writeFileSync(f.paths.targetFile, jsonl(rows));
		expect(() => SessionManager.open(f.paths.targetFile).getEntry("old")).toThrow(
			"Conflicting active/archive session entry: leaf",
		);
	});

	it("keeps the source when archive evidence conflicts before move publication", async () => {
		const f = segmentedFixture("direct");
		noTrash();
		const archived = readFileSync(f.archive);
		const rows = parseStoredSegment(readFileSync(f.paths.sourceFile));
		const leaf = rows.find((entry) => entry.id === "leaf");
		if (leaf?.type !== "message") throw new Error("missing fixture leaf");
		leaf.message = assistantMsg("changed");
		const source = jsonl(rows);
		writeFileSync(f.paths.sourceFile, source);
		expect(await move(f)).toMatchObject({
			status: "rolled_back",
			messages: expect.arrayContaining(["Conflicting active/archive session entry: leaf"]),
		});
		expect(existsSync(f.paths.targetFile)).toBe(false);
		expect(existsSync(sessionArchivePath(f.paths.targetFile, f.paths.sessionId, 0))).toBe(false);
		expect(readFileSync(f.paths.sourceFile, "utf8")).toBe(source);
		expect(readFileSync(f.archive)).toEqual(archived);
	});

	it("rejects a cycle through dropped git_state parents", () => {
		const f = fixture();
		const entries = f.entries.map((entry) => (entry.id === "git-one" ? { ...entry, parentId: "git-two" } : entry));
		expect(() => transformSessionMoveEntries(entries, f.targetCwd, undefined)).toThrow(
			"Cyclic git_state parent: git-two",
		);
	});
});

describe("lifecycle and segmented header bounds", () => {
	it.each(["own", "inherited"])("import checks %s evidence before writing its destination", async (kind) => {
		const f = segmentedFixture();
		const incoming = SessionManager.open(f.paths.sourceFile);
		if (kind === "inherited") incoming.createBranchedSession(incoming.getLeafId()!);
		const path = incoming.getSessionFile()!;
		const destination = join(home, "uncreated-import");
		const runtime = Object.create(AgentSessionRuntime.prototype) as AgentSessionRuntime;
		Reflect.set(runtime, "_session", { sessionManager: SessionManager.inMemory(home, destination) });
		const before = readFileSync(path);
		expect(() => SessionManager.assertImportEvidence(path, path)).not.toThrow();
		if (kind === "inherited") rmSync(f.paths.sourceFile);
		await expect(runtime.importFromJsonl(path)).rejects.toThrow(/without destination evidence/);
		expect(existsSync(destination)).toBe(false);
		expect(existsSync(join(f.paths.agentDir, "session-leases"))).toBe(false);
		expect(readFileSync(path).equals(before)).toBe(true);
	});
	it("segmented forkFrom never publishes a torn target", () => {
		const f = segmentedFixture();
		const directory = join(home, "forks");
		mkdirSync(directory);
		const write = fs.writeSync;
		vi.spyOn(fs, "writeSync").mockImplementationOnce((descriptor) => {
			write(descriptor, Buffer.from("{"));
			throw new Error("injected fork write failure");
		});
		syncBuiltinESMExports();
		expect(() => SessionManager.forkFrom(f.paths.sourceFile, home, directory)).toThrow(/injected fork write failure/);
		expect(readdirSync(directory)).toEqual([]);
		expect(SessionManager.open(f.paths.sourceFile).getEntry("old")).toEqual(f.old);
	});
	it.each(["move", "forkFrom"])("r2: %s skips dropped git_state ancestry after source move", async (kind) => {
		const f = segmentedFixture();
		const source = SessionManager.open(f.paths.sourceFile);
		const dropped = [source.appendGitState({ branch: "one" }), source.appendGitState({ branch: "two" })];
		const leaf = source.appendMessage(userMsg("after git"));
		dropped.push(source.appendGitState({ branch: "trailing" }));
		const fork =
			kind === "forkFrom" ? SessionManager.forkFrom(f.paths.sourceFile, home, f.paths.sourceSessionDir) : undefined;
		expect((await move(f)).status).toBe("moved");
		const view = SessionManager.open(fork?.getSessionFile() ?? f.paths.targetFile);
		for (const id of dropped) expect(view.isEntryOnBranch(id)).toBe(false);
		expect(view.isEntryOnBranch("old")).toBe(true);
		expect(view.getEntry("old")).toEqual(f.old);
		const cold = SessionManager.open(view.createBranchedSession(leaf)!);
		expect(cold.isEntryOnBranch("old")).toBe(true);
	});
	it.each(["symlink-loop", "archive-zero", "archive-temp", "unknown-temp", "no-archive"])(
		"never-rotated saved deletion preserves base outcome with %s",
		async (kind) => {
			const f = segmentedFixture();
			noTrash();
			writeFileSync(
				f.paths.sourceFile,
				jsonl([{ ...SessionManager.inMemory(home).getHeader()!, id: f.paths.sessionId }, f.old]),
			);
			const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
			const temp = `${f.archive}.${kind === "unknown-temp" ? "unknown" : "999999.11111111-1111-4111-8111-111111111111"}.tmp`;
			if (kind.endsWith("temp")) writeFileSync(temp, "uncommitted");
			if (kind === "no-archive") rmSync(dirname(f.archive), { recursive: true });
			if (kind === "symlink-loop") {
				mkdirSync(f.paths.sourceArtifacts, { recursive: true });
				symlinkSync("y", join(f.paths.sourceArtifacts, "x"));
				symlinkSync("x", join(f.paths.sourceArtifacts, "y"));
				expect([...sessionArtifactFiles(f.paths.sourceArtifacts)]).toEqual([]);
			}
			acquireSessionDeleteLeases(f.paths.sourceFile, f.paths.agentDir).release();
			expect(await deleteSessionFile(f.paths.sourceFile)).toEqual({ ok: true, method: "unlink" });
			expect(existsSync(f.paths.sourceFile) || existsSync(f.paths.sourceArtifacts)).toBe(false);
			expect(existsSync(dirname(f.archive))).toBe(kind === "unknown-temp");
			expect(diagnostic).toHaveBeenCalledTimes(Number(kind === "unknown-temp"));
			if (kind === "unknown-temp") {
				expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining(temp));
				expect(readFileSync(temp, "utf8")).toBe("uncommitted");
			}
		},
	);
	it("reserves nested child transcripts, never their archives or uncommitted temps", async () => {
		const f = segmentedFixture();
		const child = SessionManager.create(home, join(f.paths.sourceArtifacts, "sub-01234567"));
		child.appendMessage(userMsg("child"));
		child.appendMessage(assistantMsg("reply"));
		const path = child.getSessionFile()!;
		const archive = sessionArchivePath(path, child.getSessionId(), 0);
		mkdirSync(dirname(archive), { recursive: true });
		const bytes = readFileSync(path);
		writeFileSync(archive, bytes);
		writeFileSync(`${archive}.999999.11111111-1111-4111-8111-111111111111.tmp`, bytes);
		const rows = child.getEntries();
		const header = withRotationRestart(
			{
				...child.getHeader()!,
				rotation: {
					version: 1,
					segment: 1,
					archives: [{ segment: 0, bytes: bytes.length, sha256: hash(bytes) }],
					restart: { version: 1, count: 0, sha256: hash(Buffer.alloc(0)) },
					accounting: { messageCount: 0 },
				},
			},
			{ originalParents: {}, accounting: [], firstMessage: "" },
		);
		writeFileSync(path, serializeSessionEntries([header, ...rows]));
		const competing = acquireSessionLease(path, f.paths.agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" });
		try {
			expect(() => acquireSessionDeleteLeases(f.paths.sourceFile, f.paths.agentDir)).toThrow(
				SessionAlreadyActiveError,
			);
		} finally {
			competing?.release();
		}
		const reservation = acquireSessionDeleteLeases(f.paths.sourceFile, f.paths.agentDir);
		try {
			expect((await deleteSessionFile(f.paths.sourceFile)).ok).toBe(true);
		} finally {
			reservation.release();
		}
		for (const file of [path, archive, f.archive]) expect(existsSync(file)).toBe(false);
	});
	it.each(["callback", "artifacts"])("preserves never-rotated %s error rejection", async (kind) => {
		const f = fixture();
		const failure = new Error("ordinary cleanup failure");
		if (kind === "artifacts") vi.spyOn(fsPromises, "rm").mockRejectedValueOnce(failure);
		syncBuiltinESMExports();
		await expect(
			deleteSessionFile(f.paths.sourceFile, {
				afterFileRemoved:
					kind === "callback"
						? () => {
								throw failure;
							}
						: undefined,
			}),
		).rejects.toThrow(failure);
		expect(existsSync(f.paths.sourceFile)).toBe(false);
	});
	it.each(["move", "forkFrom", "createBranchedSession", "rewrite"])(
		"keeps authoritative bytes when %s transforms a near-bound segmented header",
		async (kind) => {
			const f = segmentedFixture();
			const archiveBytes = readFileSync(f.archive);
			const manager = SessionManager.open(f.paths.sourceFile);
			const entries = loadEntriesFromFile(f.paths.sourceFile);
			const header = entries[0];
			if (header.type !== "session") throw new Error("header");
			if (kind === "forkFrom" || kind === "createBranchedSession") {
				const before = readFileSync(f.paths.sourceFile);
				const files = readdirSync(f.paths.sourceSessionDir);
				const huge = "é".repeat(33000);
				if (kind === "forkFrom")
					expect(() => SessionManager.forkFrom(f.paths.sourceFile, huge, f.paths.sourceSessionDir)).toThrow(
						/header.*bound/,
					);
				else
					expect(() =>
						SessionManager.open(f.paths.sourceFile, undefined, huge).createBranchedSession(manager.getLeafId()!),
					).toThrow(/header.*bound/);
				expect(readFileSync(f.paths.sourceFile)).toEqual(before);
				expect(readdirSync(f.paths.sourceSessionDir)).toEqual(files);
				return;
			}
			const transformed = {
				...header,
				...(kind === "rewrite"
					? { parentSession: join(home, "missing-parent.jsonl"), rlmDepth: undefined }
					: { previousSessionPaths: Array.from({ length: 8 }, (_, i) => join(home, `previous-${i}.jsonl`)) }),
				opaque: "",
			};
			const size = Buffer.byteLength(`${JSON.stringify(transformed)}\n`);
			transformed.opaque = "x".repeat(65536 - size - 4);
			writeFileSync(f.paths.sourceFile, serializeSessionEntries([transformed, ...entries.slice(1)]));
			const before = readFileSync(f.paths.sourceFile);
			if (kind === "rewrite") expect(() => SessionManager.open(f.paths.sourceFile)).toThrow(/header.*bound/);
			else {
				const result = await relocateSession({
					paths: f.paths,
					targetCwd: f.targetCwd,
					targetSocket: "new.sock",
					callbacks: f.callbacks,
				});
				expect(result.status).toBe("rolled_back");
				expect(result.messages.join(" ")).toMatch(/header.*bound/);
				expect(existsSync(f.paths.targetFile)).toBe(false);
				expect(existsSync(f.paths.fileTemporary)).toBe(false);
			}
			expect(readFileSync(f.paths.sourceFile)).toEqual(before);
			expect(readFileSync(f.archive)).toEqual(archiveBytes);
		},
	);
});
