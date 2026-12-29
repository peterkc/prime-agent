import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lockSync } from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { acquireSessionDeleteLeases } from "../src/core/session-file-actions.js";
import {
	acquireSessionLease,
	bindSessionWriterLease,
	canonicalSessionPath,
	findLiveSessionCopy,
	getProcessStartId,
	getWindowsProcessStartId,
	hasSessionLease,
	isRenameTargetContention,
	ownsSessionLease,
	SESSION_LEASE_OWNER_ID_ENV,
	SESSION_LEASES_ENABLED_ENV,
	SessionAlreadyActiveError,
} from "../src/core/session-lease.js";
import {
	appendSessionInfoToExistingFile,
	appendSessionStateToExistingFile,
	SessionManager,
} from "../src/core/session-manager.js";
import { assertOnlySessionFile } from "../src/modes/daemon/cotal/mesh-shared.js";
import { spawnHidden } from "../src/utils/child-process.js";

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

function enabledEnvironment(owner: string): NodeJS.ProcessEnv {
	return {
		[SESSION_LEASES_ENABLED_ENV]: "1",
		[SESSION_LEASE_OWNER_ID_ENV]: owner,
	};
}

describe("session leases", () => {
	it("an SDK object cannot borrow the runtime lease, including after replacement or release", () => {
		const agentDir = createTempDir();
		const path = join(agentDir, "session.jsonl");
		const lease = acquireSessionLease(path, agentDir, enabledEnvironment("runtime"));
		const first = {};
		const replacement = {};
		const sdk = {};
		try {
			bindSessionWriterLease(first, lease);
			expect(ownsSessionLease(first, path, agentDir)).toBe(true);
			expect(ownsSessionLease(sdk, path, agentDir)).toBe(false);
			bindSessionWriterLease(replacement, lease);
			expect(ownsSessionLease(first, path, agentDir)).toBe(false);
			expect(ownsSessionLease(replacement, path, agentDir)).toBe(true);
			lease?.release();
			expect(ownsSessionLease(replacement, path, agentDir)).toBe(false);
		} finally {
			lease?.release();
		}
	});

	it.each([
		["live", process.pid, false, "valid", true],
		["dead", 2_147_483_647, false, "valid", false],
		["same path", process.pid, true, "valid", false],
		["unwritten file", process.pid, false, "unwritten", false],
		["unreadable owner", process.pid, false, "owner", false],
		["unreadable header", process.pid, false, "header", false],
		["different ID", process.pid, false, "different", false],
	] as const)("checks %s copy leases without reclaiming them", (_name, pid, samePath, kind, conflict) => {
		const agentDir = createTempDir();
		const target = join(agentDir, "saved.jsonl");
		const other = samePath ? target : join(agentDir, "live.jsonl");
		writeFileSync(target, `${JSON.stringify({ type: "session", id: "T" })}\n`);
		writeFileSync(
			other,
			kind === "header"
				? "unreadable"
				: `${JSON.stringify({ type: "session", id: kind === "different" ? "U" : "T" })}\n`,
		);
		if (kind === "unwritten") rmSync(other);
		const key = createHash("sha256").update(canonicalSessionPath(other)).digest("hex");
		const directory = join(agentDir, "session-leases", `${key}.lock`);
		mkdirSync(directory, { recursive: true });
		const ownerPath = join(directory, "owner.json");
		if (kind === "owner") mkdirSync(ownerPath);
		else
			writeFileSync(
				ownerPath,
				JSON.stringify({ version: 1, token: "owner", pid, sessionPath: other, createdAt: "" }),
			);
		const skipped: string[] = [];
		expect(findLiveSessionCopy(target, agentDir, (path) => skipped.push(path))).toBe(
			conflict ? canonicalSessionPath(other) : undefined,
		);
		expect(skipped).toEqual(kind === "owner" || kind === "header" ? [directory] : []);
		expect(existsSync(directory)).toBe(true);
	});

	it("treats two paths with one native path as the same file (peterkc/prime-agent#275)", () => {
		const agentDir = createTempDir();
		const meshRoot = join(agentDir, "mesh");
		const [original, saved, alias] = ["original.jsonl", "saved.jsonl", "alias.jsonl"].map((name) =>
			canonicalSessionPath(join(agentDir, name)),
		) as [string, string, string];
		for (const path of [original, saved, alias])
			writeFileSync(path, `${JSON.stringify({ type: "session", id: "T" })}\n`);
		mkdirSync(join(meshRoot, "enrollments"), { recursive: true });
		const enroll = (sessionFile: string) =>
			writeFileSync(join(meshRoot, "enrollments", "T.json"), JSON.stringify({ sessionFile }));
		const check = (path: string, root?: string) => assertOnlySessionFile(path, agentDir, root, () => undefined);
		const lease = acquireSessionLease(alias, agentDir, enabledEnvironment("alias"));
		// Stands in for two letter cases of one file, so that this also runs on a case-sensitive volume.
		const native = vi
			.spyOn(realpathSync, "native")
			.mockImplementation((path) => (String(path) === alias ? saved : String(path)));
		try {
			expect(findLiveSessionCopy(saved, agentDir, () => undefined)).toBeUndefined();
			expect(() => check(saved)).not.toThrow();
			enroll(original);
			expect(() => check(saved, meshRoot)).toThrow(
				`Another file already holds this session: ${original}. Open that file`,
			);
			enroll(saved);
			expect(() => check(alias, meshRoot)).not.toThrow();
		} finally {
			native.mockRestore();
			lease?.release();
		}
	});

	it("recognizes its own file when the native path lookup fails (peterkc/prime-agent#275)", () => {
		const agentDir = createTempDir();
		const meshRoot = join(agentDir, "mesh");
		const [own, copy] = ["own.jsonl", "session copy.jsonl"].map((name) =>
			canonicalSessionPath(join(agentDir, name)),
		) as [string, string];
		for (const path of [own, copy]) writeFileSync(path, `${JSON.stringify({ type: "session", id: "T" })}\n`);
		mkdirSync(join(meshRoot, "enrollments"), { recursive: true });
		writeFileSync(join(meshRoot, "enrollments", "T.json"), JSON.stringify({ sessionFile: own }));
		const lease = acquireSessionLease(own, agentDir, enabledEnvironment("own"));
		const native = vi.spyOn(realpathSync, "native").mockImplementation(() => {
			throw new Error("native lookup failed");
		});
		const check = (path: string) => assertOnlySessionFile(path, agentDir, meshRoot, () => undefined);
		const refusal = `Open that file, or use --fork "${copy}" to start`;
		try {
			expect(() => check(own)).not.toThrow();
			expect(() => check(copy)).toThrow(refusal);
			lease?.release();
			// Now only the enrollment names the original.
			expect(() => check(own)).not.toThrow();
			expect(() => check(copy)).toThrow(refusal);
		} finally {
			native.mockRestore();
			lease?.release();
		}
	});

	it("reads an invariant process start identity on Windows", () => {
		const calls: Array<{ command: string; args: string[] }> = [];
		const processStartId = getWindowsProcessStartId(42, (command, args) => {
			calls.push({ command, args });
			return "638880485801234567\r\n";
		});

		expect(processStartId).toBe("win:638880485801234567");
		expect(calls).toEqual([
			{
				command: "powershell.exe",
				args: [
					"-NoLogo",
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					"([System.Diagnostics.Process]::GetProcessById(42)).StartTime.ToUniversalTime().Ticks",
				],
			},
		]);
	});

	it("rejects invalid Windows process start identities", () => {
		let queryCount = 0;
		const query = () => {
			queryCount++;
			return "not-a-start-time";
		};

		expect(getWindowsProcessStartId(42, query)).toBeUndefined();
		expect(getWindowsProcessStartId(0, query)).toBeUndefined();
		expect(queryCount).toBe(1);
	});

	it("rejects a second live owner with a typed active-session error", () => {
		const agentDir = createTempDir();
		const sessionPath = join(agentDir, "session.jsonl");
		const first = acquireSessionLease(sessionPath, agentDir, enabledEnvironment("resident-a"));

		expect(() => acquireSessionLease(sessionPath, agentDir, enabledEnvironment("owned-b"))).toThrow(
			SessionAlreadyActiveError,
		);
		try {
			acquireSessionLease(sessionPath, agentDir, enabledEnvironment("owned-b"));
		} catch (error) {
			expect(error).toMatchObject({
				code: "session_already_active",
				activeSessionId: "resident-a",
				sessionPath: canonicalSessionPath(sessionPath),
			});
		}

		first?.release();
		const second = acquireSessionLease(sessionPath, agentDir, enabledEnvironment("owned-b"));
		expect(second?.sessionPath).toBe(canonicalSessionPath(sessionPath));
		second?.release();
	});

	it("reclaims a lease whose owner process is gone", () => {
		const agentDir = createTempDir();
		const sessionPath = canonicalSessionPath(resolve(agentDir, "stale.jsonl"));
		const key = createHash("sha256").update(sessionPath).digest("hex");
		const lockDirectory = join(agentDir, "session-leases", `${key}.lock`);
		mkdirSync(lockDirectory, { recursive: true });
		writeFileSync(
			join(lockDirectory, "owner.json"),
			JSON.stringify({
				version: 1,
				token: "stale",
				pid: 2_147_483_647,
				activeSessionId: "dead-owner",
				sessionPath,
				createdAt: new Date(0).toISOString(),
			}),
		);

		const lease = acquireSessionLease(sessionPath, agentDir, enabledEnvironment("replacement"));
		expect(lease?.sessionPath).toBe(sessionPath);
		lease?.release();
	});

	it("never reclaims a lease whose owner file cannot be read", () => {
		const agentDir = createTempDir();
		const sessionPath = canonicalSessionPath(resolve(agentDir, "unreadable.jsonl"));
		const key = createHash("sha256").update(sessionPath).digest("hex");
		const lockDirectory = join(agentDir, "session-leases", `${key}.lock`);
		// owner.json as a directory: every read fails with a non-ENOENT error, the
		// same shape as a transient EPERM/EBUSY on Windows. That may be a LIVE
		// lease, so acquisition must fail instead of destroying it.
		mkdirSync(join(lockDirectory, "owner.json"), { recursive: true });

		expect(() => acquireSessionLease(sessionPath, agentDir, enabledEnvironment("intruder"))).toThrow(
			"Could not acquire session lease",
		);
		expect(existsSync(join(lockDirectory, "owner.json"))).toBe(true);
	});

	it("reports guard contention as a coordination failure", () => {
		const agentDir = createTempDir();
		const sessionPath = canonicalSessionPath(join(agentDir, "session.jsonl"));
		const key = createHash("sha256").update(sessionPath).digest("hex");
		const leaseRoot = join(agentDir, "session-leases");
		const lockDirectory = join(leaseRoot, `${key}.lock`);
		mkdirSync(leaseRoot, { recursive: true });
		const release = lockSync(lockDirectory, {
			realpath: false,
			lockfilePath: `${lockDirectory}.guard`,
			stale: 5000,
		});
		// Keep the owner fresh while exercising the bounded synchronous retry count.
		const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
		try {
			let thrown: unknown;
			try {
				acquireSessionLease(sessionPath, agentDir, enabledEnvironment("resident-a"));
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(Error);
			expect(thrown).not.toBeInstanceOf(SessionAlreadyActiveError);
			expect((thrown as Error).message).toContain("Could not coordinate session lease");
		} finally {
			wait.mockRestore();
			release();
		}
	});

	it("treats symlink aliases as the same persisted session", () => {
		const agentDir = createTempDir();
		const sessionPath = join(agentDir, "session.jsonl");
		const aliasPath = join(agentDir, "session-alias.jsonl");
		writeFileSync(sessionPath, "");
		symlinkSync(sessionPath, aliasPath);
		const first = acquireSessionLease(sessionPath, agentDir, enabledEnvironment("resident-a"));

		expect(() => acquireSessionLease(aliasPath, agentDir, enabledEnvironment("owned-b"))).toThrow(
			SessionAlreadyActiveError,
		);
		first?.release();
	});

	it("reclaims a lease after its pid has been reused", () => {
		const agentDir = createTempDir();
		const sessionPath = canonicalSessionPath(resolve(agentDir, "reused-pid.jsonl"));
		const key = createHash("sha256").update(sessionPath).digest("hex");
		const lockDirectory = join(agentDir, "session-leases", `${key}.lock`);
		mkdirSync(lockDirectory, { recursive: true });
		writeFileSync(
			join(lockDirectory, "owner.json"),
			JSON.stringify({
				version: 1,
				token: "stale",
				pid: process.pid,
				// Same kind of identity as this platform records, with another start time.
				processStartId: `${getProcessStartId(process.pid)?.split(":", 1)[0]}:another-start`,
				activeSessionId: "old-owner",
				sessionPath,
				createdAt: new Date(0).toISOString(),
			}),
		);

		const lease = acquireSessionLease(sessionPath, agentDir, enabledEnvironment("replacement"));
		expect(lease?.sessionPath).toBe(sessionPath);
		lease?.release();
	});

	it("fails closed on corrupt owner.json instead of reclaiming the lease", () => {
		const agentDir = createTempDir();
		const sessionPath = canonicalSessionPath(resolve(agentDir, "corrupt.jsonl"));
		const key = createHash("sha256").update(sessionPath).digest("hex");
		const lockDirectory = join(agentDir, "session-leases", `${key}.lock`);
		mkdirSync(lockDirectory, { recursive: true });
		writeFileSync(join(lockDirectory, "owner.json"), "this is not json");
		expect(() => acquireSessionLease(sessionPath, agentDir, enabledEnvironment("replacement"))).toThrow("Corrupt");
	});

	it("fails closed on owner.json with missing required fields", () => {
		const agentDir = createTempDir();
		const sessionPath = canonicalSessionPath(resolve(agentDir, "partial.jsonl"));
		const key = createHash("sha256").update(sessionPath).digest("hex");
		const lockDirectory = join(agentDir, "session-leases", `${key}.lock`);
		mkdirSync(lockDirectory, { recursive: true });
		writeFileSync(join(lockDirectory, "owner.json"), JSON.stringify({ version: 1, token: "orphan" }));
		expect(() => acquireSessionLease(sessionPath, agentDir, enabledEnvironment("replacement"))).toThrow("Corrupt");
	});

	it("reclaims a lease when owner.json is absent", () => {
		const agentDir = createTempDir();
		const sessionPath = canonicalSessionPath(resolve(agentDir, "absent-lock.jsonl"));
		const key = createHash("sha256").update(sessionPath).digest("hex");
		const lockDirectory = join(agentDir, "session-leases", `${key}.lock`);
		mkdirSync(lockDirectory, { recursive: true });
		const lease = acquireSessionLease(sessionPath, agentDir, enabledEnvironment("replacement"));
		expect(lease?.sessionPath).toBe(sessionPath);
		lease?.release();
	});

	it("isRenameTargetContention returns true for EEXIST and ENOTEMPTY", () => {
		expect(isRenameTargetContention("/tmp", "EEXIST")).toBe(true);
		expect(isRenameTargetContention("/tmp", "ENOTEMPTY")).toBe(true);
	});

	it("isRenameTargetContention returns false for EPERM on a nonexistent target", () => {
		const dir = createTempDir();
		const missing = join(dir, "nonexistent.lock");
		// Target does not exist, so EPERM is a real permission error.
		// No existing target and platform does not matter for that case.
		expect(isRenameTargetContention(missing, "EPERM")).toBe(false);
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
		expect(isRenameTargetContention(missing, "EACCES")).toBe(false);
	});

	it("isRenameTargetContention returns false for unrelated error codes", () => {
		expect(isRenameTargetContention("/tmp", "EIO")).toBe(false);
		expect(isRenameTargetContention("/tmp", "EBUSY")).toBe(false);
		expect(isRenameTargetContention("/tmp", undefined)).toBe(false);
	});

	it("is inert for direct SDK runtimes unless worker isolation enables it", () => {
		const agentDir = createTempDir();
		expect(acquireSessionLease(join(agentDir, "session.jsonl"), agentDir, {})).toBeUndefined();
	});
});

/** Two daemons with their own agent folders and one session folder between them. */
function twoDaemons() {
	const root = canonicalSessionPath(createTempDir());
	const [agentX, agentY, folder] = ["agent-x", "agent-y", "sessions"].map((name) => join(root, name));
	mkdirSync(folder);
	const path = join(folder, "session.jsonl");
	writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: "shared", cwd: root })}\n`);
	const take = (agentDir: string, file = path, mode: "create-folder" | "existing-folder" = "create-folder") =>
		acquireSessionLease(file, agentDir, enabledEnvironment(agentDir), mode);
	return { root, agentX, agentY, folder, path, take };
}

function writeSharedOwner(path: string, owner: object): void {
	mkdirSync(`${path}.lock`);
	writeFileSync(
		join(`${path}.lock`, "owner.json"),
		JSON.stringify({ version: 1, token: "other", sessionPath: path, createdAt: "", ...owner }),
	);
}

function refusal(action: () => unknown): unknown {
	try {
		action();
	} catch (error) {
		return error;
	}
	return undefined;
}

// A guard that a killed locker left behind: old enough that the next one removes it.
function leaveStaleGuard(path: string): void {
	mkdirSync(`${path}.lock.guard`);
	utimesSync(`${path}.lock.guard`, new Date(0), new Date(0));
}

describe("session leases shared by daemons with other agent folders", () => {
	it("refuses a second agent folder and leaves the session folder unchanged", () => {
		const { agentX, agentY, folder, path, take } = twoDaemons();
		const jobs = join(folder, "scheduled-jobs.json");
		const state = join(folder, "kernel-state.pkl");
		writeFileSync(jobs, '{"jobs":[]}');
		writeFileSync(state, "python state");
		const held = take(agentX);
		try {
			const before = [path, jobs, state].map((file) => readFileSync(file));
			expect(() => take(agentY)).toThrow(SessionAlreadyActiveError);
			expect([path, jobs, state].map((file) => readFileSync(file))).toEqual(before);
		} finally {
			held?.release();
		}
	});

	// The ID names a session of the refusing daemon's peers. Another daemon's ID would send a client to it.
	it("names the owner's active session only to a daemon with the same agent folder", () => {
		const { agentX, agentY, folder, take } = twoDaemons();
		const held = take(agentX);
		try {
			expect(refusal(() => take(agentY))).toMatchObject({
				code: "session_already_active",
				activeSessionId: undefined,
			});
			expect(readdirSync(join(agentY, "session-leases"))).toEqual([]);
			expect(refusal(() => take(agentX))).toMatchObject({ activeSessionId: agentX });
			chmodSync(folder, 0o500);
			expect(refusal(() => take(agentX))).toMatchObject({ activeSessionId: agentX });
		} finally {
			chmodSync(folder, 0o700);
			held?.release();
		}
	});

	it("admits the next daemon after release and leaves nothing beside the transcript", () => {
		const { agentX, agentY, folder, take } = twoDaemons();
		take(agentX)?.release();
		const next = take(agentY);
		expect(next?.isHeld()).toBe(true);
		next?.release();
		expect(readdirSync(folder)).toEqual(["session.jsonl"]);
	});

	it("is no longer held once the lock beside the transcript is gone", () => {
		const { agentX, path, take } = twoDaemons();
		const held = take(agentX);
		try {
			rmSync(`${path}.lock`, { recursive: true });
			expect(held?.isHeld()).toBe(false);
		} finally {
			held?.release();
		}
	});

	it.each([
		["a dead owner", { pid: 2_147_483_647 }],
		["a reused PID", { pid: process.pid, processStartId: "reused" }],
	])("reclaims the shared lock of %s", (_name, owner) => {
		const { agentX, path, take } = twoDaemons();
		const kind = getProcessStartId(process.pid)?.split(":", 1)[0];
		writeSharedOwner(path, "processStartId" in owner ? { ...owner, processStartId: `${kind}:earlier` } : owner);
		const lease = take(agentX);
		expect(lease?.isHeld()).toBe(true);
		expect(JSON.parse(readFileSync(join(`${path}.lock`, "owner.json"), "utf8")).token).not.toBe("other");
		lease?.release();
	});

	it.each([
		["has no active session ID", getProcessStartId(process.pid)],
		["records another kind of start ID", "win:1"],
	])("refuses a live shared owner that %s", (_name, processStartId) => {
		const { agentX, path, take } = twoDaemons();
		writeSharedOwner(path, { pid: process.pid, processStartId });
		expect(() => take(agentX)).toThrow(SessionAlreadyActiveError);
		expect(JSON.parse(readFileSync(join(`${path}.lock`, "owner.json"), "utf8")).token).toBe("other");
	});

	it("does not keep the shared lock when the agent folder lease refuses", () => {
		const { agentX, folder, path } = twoDaemons();
		const held = acquireSessionLease(path, agentX, enabledEnvironment("old-build"));
		try {
			expect(() => acquireSessionLease(path, agentX, enabledEnvironment("new"), "create-folder")).toThrow(
				SessionAlreadyActiveError,
			);
			expect(readdirSync(folder)).toEqual(["session.jsonl"]);
		} finally {
			held?.release();
		}
	});

	it("excludes a daemon that reaches the transcript through a symlinked folder", () => {
		const { root, agentX, agentY, folder, take } = twoDaemons();
		symlinkSync(folder, join(root, "alias"));
		const held = take(agentX, join(root, "alias", "session.jsonl"));
		try {
			expect(() => take(agentY)).toThrow(SessionAlreadyActiveError);
		} finally {
			held?.release();
		}
	});

	it("lets two sessions of one folder open at the same time", () => {
		const { agentX, agentY, folder, take } = twoDaemons();
		const first = take(agentX);
		const second = take(agentY, join(folder, "other.jsonl"));
		expect([first?.isHeld(), second?.isHeld()]).toEqual([true, true]);
		first?.release();
		second?.release();
	});

	// Root and Windows ignore folder modes; the assertions hold there too, without reaching the fallback.
	it("opens a session whose folder cannot be written with the agent folder lease only", () => {
		const { agentX, folder, take } = twoDaemons();
		chmodSync(folder, 0o500);
		try {
			const lease = take(agentX);
			expect(lease?.isHeld()).toBe(true);
			expect(() => take(agentX)).toThrow(SessionAlreadyActiveError);
			lease?.release();
			expect(readdirSync(folder)).toEqual(["session.jsonl"]);
		} finally {
			chmodSync(folder, 0o700);
		}
	});

	it("refuses a live lock in a folder that was made read-only afterwards", () => {
		const { agentX, agentY, folder, take } = twoDaemons();
		const held = take(agentX);
		chmodSync(folder, 0o500);
		try {
			expect(() => take(agentY)).toThrow(SessionAlreadyActiveError);
		} finally {
			chmodSync(folder, 0o700);
			held?.release();
		}
	});

	it("opens a session whose unwritable folder holds a stale guard", () => {
		const { agentX, folder, path, take } = twoDaemons();
		leaveStaleGuard(path);
		chmodSync(folder, 0o500);
		try {
			const lease = take(agentX);
			expect(lease?.isHeld()).toBe(true);
			lease?.release();
		} finally {
			chmodSync(folder, 0o700);
		}
	});

	it("refuses a live lock behind a stale guard in a folder that cannot be written", () => {
		const { agentX, agentY, folder, path, take } = twoDaemons();
		const held = take(agentX);
		leaveStaleGuard(path);
		chmodSync(folder, 0o500);
		try {
			expect(() => take(agentY)).toThrow(SessionAlreadyActiveError);
		} finally {
			chmodSync(folder, 0o700);
			held?.release();
		}
	});

	// A umask without owner write makes the candidate folder unwritable. Root and Windows ignore it.
	it("leaves no candidate folder when the owner record cannot be written", () => {
		const { agentX, folder, take } = twoDaemons();
		take(agentX)?.release();
		const previous = process.umask(0o200);
		try {
			take(agentX)?.release();
		} catch (error) {
			expect((error as NodeJS.ErrnoException).code).toBe("EACCES");
		} finally {
			process.umask(previous);
		}
		expect(readdirSync(folder)).toEqual(["session.jsonl"]);
	});

	it("keeps one identity for a session whose folder is created below a symlinked folder", async () => {
		const { root, agentX, folder } = twoDaemons();
		symlinkSync(folder, join(root, "alias"));
		const path = join(root, "alias", "new", "session.jsonl");
		const manager = SessionManager.inMemory(root);
		vi.stubEnv(SESSION_LEASES_ENABLED_ENV, "1");
		const runtime = await createAgentSessionRuntime(
			async () =>
				({
					session: { sessionManager: manager, setSubagentRuntimeHost: () => {} },
					services: { agentDir: agentX },
					diagnostics: [],
				}) as never,
			{ cwd: root, agentDir: agentX, sessionManager: manager },
		);
		const lease = acquireSessionLease(path, agentX, process.env, "create-folder");
		try {
			bindSessionWriterLease(manager, lease);
			expect(ownsSessionLease(manager, path, agentX)).toBe(true);
			// A replacement by the same session reuses the lease instead of refusing its own lock.
			Reflect.set(runtime, "_sessionLease", lease);
			expect(Reflect.get(runtime, "acquireReplacementLease").call(runtime, path)).toBe(lease);
		} finally {
			lease?.release();
			vi.unstubAllEnvs();
		}
	});

	it("locks the target of a dangling transcript symlink, not the alias", () => {
		const { root, agentX, agentY, folder, take } = twoDaemons();
		const target = join(folder, "later.jsonl");
		const alias = join(root, "alias.jsonl");
		symlinkSync(target, alias);
		const held = take(agentX, alias);
		try {
			const manager = {};
			bindSessionWriterLease(manager, held);
			expect(ownsSessionLease(manager, alias, agentX)).toBe(true);
			expect(hasSessionLease(alias, agentX)).toBe(true);
			expect(() => take(agentY, target)).toThrow(SessionAlreadyActiveError);
		} finally {
			held?.release();
		}
	});

	it("refuses a looped transcript link before it locks anything", () => {
		const { agentX, folder, take } = twoDaemons();
		const loop = join(folder, "loop.jsonl");
		symlinkSync(loop, loop);
		expect(() => take(agentX, loop)).toThrow("ELOOP");
		expect(hasSessionLease(loop, agentX)).toBe(false);
		expect(readdirSync(folder).sort()).toEqual(["loop.jsonl", "session.jsonl"]);
		expect(existsSync(join(agentX, "session-leases"))).toBe(false);
	});

	it.each(["a looped link", "a dangling link to the missing transcript"])(
		"deletes past %s in the artifacts",
		(kind) => {
			const { agentX, folder, path } = twoDaemons();
			const artifacts = join(folder, "..", "session-artifacts", "session");
			mkdirSync(artifacts, { recursive: true });
			const link = join(artifacts, "link.jsonl");
			if (kind === "a looped link") symlinkSync(link, link);
			else {
				rmSync(path);
				symlinkSync(path, link);
			}
			acquireSessionDeleteLeases(path, agentX).release();
			expect(readdirSync(artifacts)).toEqual(["link.jsonl"]);
		},
	);

	it("refuses a saved rename, archive or delete of a session another daemon holds", () => {
		const { agentX, agentY, path, take } = twoDaemons();
		const held = take(agentX);
		try {
			const before = readFileSync(path);
			expect(() => appendSessionInfoToExistingFile(path, "renamed", agentY)).toThrow("open or being moved");
			expect(() => appendSessionStateToExistingFile(path, { status: "archived" }, agentY)).toThrow(
				"open or being moved",
			);
			expect(() => acquireSessionDeleteLeases(path, agentY)).toThrow(SessionAlreadyActiveError);
			expect(readFileSync(path)).toEqual(before);
		} finally {
			held?.release();
		}
		appendSessionInfoToExistingFile(path, "renamed", agentY);
		expect(SessionManager.open(path).getSessionName()).toBe("renamed");
	});

	it("refuses to delete a parent while another daemon holds its child, and allows it afterwards", () => {
		const { agentX, agentY, folder, path, take } = twoDaemons();
		const child = join(folder, "..", "session-artifacts", "session", "sub-1", "child.jsonl");
		mkdirSync(join(child, ".."), { recursive: true });
		writeFileSync(child, `${JSON.stringify({ type: "session", id: "child" })}\n`);
		const held = take(agentY, child);
		try {
			expect(() => acquireSessionDeleteLeases(path, agentX)).toThrow(SessionAlreadyActiveError);
			expect(() => appendSessionInfoToExistingFile(child, "renamed", agentX)).toThrow("open or being moved");
			expect(readdirSync(folder)).toEqual(["session.jsonl"]);
		} finally {
			held?.release();
		}
		acquireSessionDeleteLeases(path, agentX).release();
		expect(readdirSync(folder)).toEqual(["session.jsonl"]);
		expect(readdirSync(join(child, ".."))).toEqual(["child.jsonl"]);
	});

	it("refuses a delete whose artifacts link without the suffix to a transcript another daemon holds", () => {
		const { root, agentX, agentY, folder, path, take } = twoDaemons();
		const target = join(folder, "linked.jsonl");
		writeFileSync(target, `${JSON.stringify({ type: "session", id: "linked" })}\n`);
		const artifacts = join(root, "session-artifacts", "session");
		mkdirSync(artifacts, { recursive: true });
		symlinkSync(target, join(artifacts, "link"));
		const held = take(agentY, target);
		try {
			expect(() => acquireSessionDeleteLeases(path, agentX)).toThrow(SessionAlreadyActiveError);
		} finally {
			held?.release();
		}
		acquireSessionDeleteLeases(path, agentX).release();
		expect(readdirSync(folder).sort()).toEqual(["linked.jsonl", "session.jsonl"]);
	});

	it("keeps the results of a delete or saved edit for a missing file or folder", () => {
		const { root, agentX, folder } = twoDaemons();
		for (const missing of [join(folder, "gone.jsonl"), join(root, "gone", "gone.jsonl")]) {
			expect(() => appendSessionInfoToExistingFile(missing, "name", agentX)).toThrow(
				"Cannot append to missing session file",
			);
			acquireSessionDeleteLeases(missing, agentX).release();
		}
		expect(existsSync(join(root, "gone"))).toBe(false);
		expect(readdirSync(folder)).toEqual(["session.jsonl"]);
	});

	it("refuses a runtime switch into a session that another daemon holds", async () => {
		const { root, agentX, agentY, path, take } = twoDaemons();
		vi.stubEnv(SESSION_LEASES_ENABLED_ENV, "1");
		const manager = SessionManager.create(root, join(root, "own-sessions"));
		const runtime = await createAgentSessionRuntime(
			async () =>
				({
					session: {
						sessionManager: manager,
						setSubagentRuntimeHost: () => {},
						extensionRunner: { hasHandlers: () => false },
					},
					services: { agentDir: agentX },
					diagnostics: [],
				}) as never,
			{ cwd: root, agentDir: agentX, sessionManager: manager },
		);
		const held = take(agentY);
		try {
			await expect(runtime.switchSession(path)).rejects.toThrow(SessionAlreadyActiveError);
		} finally {
			held?.release();
			vi.unstubAllEnvs();
		}
	});

	it("locks a new child transcript beside it, as a spawned subagent opens it", async () => {
		const { root, agentX, agentY, take } = twoDaemons();
		vi.stubEnv(SESSION_LEASES_ENABLED_ENV, "1");
		const manager = SessionManager.create(root, join(root, "session-artifacts", "parent", "sub-1"));
		manager.newSession({ parentSession: join(root, "sessions", "session.jsonl"), rlmDepth: 1 });
		const runtime = await createAgentSessionRuntime(
			async () =>
				({
					session: { sessionManager: manager, setSubagentRuntimeHost: () => {}, sessionFile: undefined },
					services: { agentDir: agentX },
					diagnostics: [],
				}) as never,
			{ cwd: root, agentDir: agentX, sessionManager: manager },
		);
		try {
			expect(runtime).toBeDefined();
			expect(() => take(agentY, manager.getSessionFile())).toThrow(SessionAlreadyActiveError);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("gives the lock to exactly one of two processes that start together", async () => {
		const { agentX, agentY, path } = twoDaemons();
		const moduleUrl = new URL("../src/core/session-lease.ts", import.meta.url).href;
		const script = `import { acquireSessionLease, SESSION_LEASES_ENABLED_ENV } from ${JSON.stringify(moduleUrl)};
let lease;
process.on("message", (message) => {
	if (message === "exit") { lease?.release(); process.exit(0); }
	try {
		lease = acquireSessionLease(process.argv[1], process.argv[2], { [SESSION_LEASES_ENABLED_ENV]: "1" }, "create-folder");
		process.send("held");
	} catch (error) { process.send(error.code ?? String(error)); }
});
process.send("ready");`;
		const children = [agentX, agentY].map((agentDir) =>
			spawnHidden(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, path, agentDir], {
				stdio: ["ignore", "ignore", "inherit", "ipc"],
			}),
		);
		const exits = children.map((child) => once(child, "exit"));
		try {
			await Promise.all(children.map((child) => once(child, "message")));
			const results = children.map((child) => once(child, "message"));
			for (const child of children) child.send("acquire");
			expect((await Promise.all(results)).map(([result]) => result).sort()).toEqual([
				"held",
				"session_already_active",
			]);
		} finally {
			for (const child of children) if (child.connected) child.send("exit");
			await Promise.all(exits);
		}
	});
});
