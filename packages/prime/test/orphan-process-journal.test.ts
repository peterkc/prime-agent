import childProcess from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_AGENT_DIR } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ReplKernelManager } from "../src/kernel/repl-manager.ts";
import {
	getProcessStartId,
	getWindowsProcessStartId,
	reapKernelOrphanProcesses,
	reapStaleKernelJournals,
} from "../src/orphan-process-journal.ts";

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

it.each([
	["D:\\Windows", "ready", "D:\\Windows"],
	["D:\\Windows", "timeout", "D:\\Windows"],
	[undefined, "ready", "C:\\Windows"],
] as const)("pi-dbmoi: queries System32 PowerShell for SystemRoot %s (%s)", (root, mode, windows) => {
	vi.stubEnv("SystemRoot", root);
	const exec = vi.spyOn(childProcess, "execFileSync").mockImplementation(() => {
		if (mode === "timeout") throw Object.assign(new Error("probe timed out"), { code: "ETIMEDOUT" });
		return "638995968000000000\r\n";
	});
	syncBuiltinESMExports();
	expect(getWindowsProcessStartId(42)).toBe(mode === "ready" ? "win:638995968000000000" : undefined);
	expect(exec).toHaveBeenCalledExactlyOnceWith(
		`${windows}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
		["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", expect.stringContaining("GetProcessById(42)")],
		expect.objectContaining({ cwd: `${windows}\\System32`, timeout: 5_000, windowsHide: true }),
	);
});

it("pi-dbmoi: refuses to run the Windows probe from a relative SystemRoot", () => {
	vi.stubEnv("SystemRoot", "D:Windows");
	const query = vi.fn(() => "638995968000000000");
	expect(getWindowsProcessStartId(42, query)).toBeUndefined();
	expect(query).not.toHaveBeenCalled();
});

it("pi-106yx: uses a bounded ps probe and does not reap when it cannot verify identity", () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-orphan-journal-"));
	try {
		const path = join(dir, "processes.jsonl");
		const pid = 2_147_000_000;
		const kernelPid = 42;
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				pid,
				ownerPid: process.pid,
				kernelPid,
				processStartId: "ps:Wed Dec  2 12:00:00 2026",
				active: true,
				recordedAt: "2026-12-02T12:00:00Z",
			}),
		);
		const exec = vi.spyOn(childProcess, "execFileSync").mockImplementation(() => {
			throw Object.assign(new Error("ps blocked"), { code: "EACCES" });
		});
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);
		syncBuiltinESMExports();
		reapKernelOrphanProcesses(kernelPid, path);
		expect(exec).toHaveBeenCalledExactlyOnceWith(
			"/bin/ps",
			["-p", String(pid), "-o", "lstart="],
			expect.objectContaining({ timeout: 5_000 }),
		);
		expect(kill).not.toHaveBeenCalled();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(["stale", "per-kernel"] as const)("pi-n5ryg.12: %s reaper never signals a matched PID 1", (pathKind) => {
	const agent = mkdtempSync(join(tmpdir(), "prime-orphan-journal-"));
	try {
		const parent = join(agent, "kernel-journals");
		mkdirSync(parent, { mode: 0o700 });
		const path = join(mkdtempSync(join(parent, "prime-kernel-")), "processes.jsonl");
		// Mock every signal route. ESRCH also exercises the legacy leader fallback in the mutant.
		const kill = vi.spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("No such process"), { code: "ESRCH" });
		});
		const taskkill = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => {
			throw new Error("Unexpected taskkill");
		});
		vi.spyOn(childProcess, "execFileSync").mockReturnValue("1\n");
		syncBuiltinESMExports();
		const processStartId = getProcessStartId(1);
		expect(processStartId).toBeDefined();
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				pid: 1,
				ownerPid: pathKind === "stale" ? 42 : process.pid,
				kernelPid: 43,
				processStartId,
				active: true,
				recordedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		if (pathKind === "stale") reapStaleKernelJournals(agent);
		else reapKernelOrphanProcesses(43, path);
		expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
		expect(taskkill).not.toHaveBeenCalled();
		expect(existsSync(path)).toBe(true);
	} finally {
		rmSync(agent, { recursive: true, force: true });
	}
});

const python = fileURLToPath(new URL("../runtime/.venv/bin/python", import.meta.url));
const writer = `
import os
import sys
from rlm.bash import _record_journal

os.environ["PRIME_AGENT_INTERNAL_ORPHAN_PROCESS_JOURNAL"] = sys.argv[1]
os.environ["PRIME_AGENT_KERNEL_OWNER_PID"] = sys.argv[2] or str(os.getpid())
for pid in sys.argv[3:]:
    assert _record_journal(int(pid), True)
`;

it.each(["persisted", "in-memory"])("pi-n5ryg.12: kernel start only reaps proved %s journals", async (root) => {
	const agent = mkdtempSync(join(tmpdir(), "prime-stale-journals-"));
	vi.stubEnv(ENV_AGENT_DIR, agent);
	const persisted = join(agent, "session-artifacts", "saved-session");
	const inMemory = join(agent, "kernel-journals");
	const target = root === "persisted" ? persisted : inMemory;
	// Boot from the opposite root so the test fails if the manager only scans its own parent.
	const manager = new ReplKernelManager({
		python,
		cwd: agent,
		orphanJournalParent: target === persisted ? inMemory : persisted,
		orphanJournalAgentDir: agent,
	});
	const children: childProcess.ChildProcess[] = [];
	const startChild = async (detached = true) => {
		const child = childProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
			detached,
			stdio: ["pipe", "ignore", "ignore"],
		});
		children.push(child);
		await once(child, "spawn");
		return child;
	};
	const writeJournal = (pids: number[], owner?: number, parent = target) => {
		const dir = mkdtempSync(join(parent, "prime-kernel-"));
		const path = join(dir, "processes.jsonl");
		const result = childProcess.spawnSync(
			python,
			["-P", "-c", writer, path, owner?.toString() ?? "", ...pids.map(String)],
			{ encoding: "utf8" },
		);
		expect(result.status, result.stderr).toBe(0);
		return path;
	};
	try {
		mkdirSync(target, { recursive: true, mode: 0o700 });
		const matched = await startChild();
		const unproved = await startChild();
		const participant = await startChild();
		const nonLeader = await startChild(false);
		const killed = once(matched, "exit");
		const verified = writeJournal([matched.pid!]);
		const mismatch = writeJournal([unproved.pid!]);
		const missingStart = writeJournal([participant.pid!, unproved.pid!]);
		const noOwner = writeJournal([unproved.pid!]);
		const liveOwner = writeJournal([unproved.pid!], process.pid);
		const mixedOwners = writeJournal([participant.pid!, unproved.pid!]);
		const unreadableRow = writeJournal([participant.pid!, unproved.pid!]);
		const unavailable = writeJournal([participant.pid!, unproved.pid!]);
		const priorBoot = writeJournal([unproved.pid!]);
		const notGroupLeader = writeJournal([nonLeader.pid!]);
		const emptyFolder = mkdtempSync(join(target, "prime-kernel-"));

		const looseDir = writeJournal([unproved.pid!]);
		chmodSync(dirname(looseDir), 0o720);
		const looseFile = writeJournal([unproved.pid!]);
		chmodSync(looseFile, 0o602);
		const linkedDir = writeJournal([unproved.pid!]);
		const dirTarget = join(agent, "aliased-journal");
		renameSync(dirname(linkedDir), dirTarget);
		symlinkSync(dirTarget, dirname(linkedDir), "junction");
		const linkedFile = writeJournal([unproved.pid!]);
		const fileTarget = join(agent, "aliased-processes.jsonl");
		renameSync(linkedFile, fileTarget);
		symlinkSync(fileTarget, linkedFile, "file");
		const sessionTarget = join(agent, "aliased-session");
		const sessionAlias = join(agent, "session-artifacts", "session-link");
		mkdirSync(sessionTarget, { mode: 0o700 });
		mkdirSync(dirname(sessionAlias), { recursive: true, mode: 0o700 });
		symlinkSync(sessionTarget, sessionAlias, "junction");
		const linkedSession = join(
			sessionAlias,
			relative(sessionTarget, writeJournal([unproved.pid!], undefined, sessionTarget)),
		);
		// Reused PIDs and legacy/missing metadata cannot be emitted on demand by the current writer.
		writeFileSync(
			mismatch,
			readFileSync(mismatch, "utf8").replace(/"processStartId": "[^"]+"/, '"processStartId": "older start ID"'),
		);
		writeFileSync(
			missingStart,
			readFileSync(missingStart, "utf8").replace(/, "processStartId": "[^"]+"(?=[^\n]+\n$)/, ""),
		);
		writeFileSync(noOwner, readFileSync(noOwner, "utf8").replace(/, "ownerPid": \d+/, ""));
		writeFileSync(
			mixedOwners,
			readFileSync(mixedOwners, "utf8").replace(/"ownerPid": \d+/, `"ownerPid": ${process.pid}`),
		);
		writeFileSync(unreadableRow, readFileSync(unreadableRow, "utf8").replace(/, "ownerPid": \d+(?=[^\n]+\n$)/, ""));
		writeFileSync(
			priorBoot,
			readFileSync(priorBoot, "utf8").replace(
				/"recordedAt": "[^"]+"/,
				'"recordedAt": "1970-01-01T00:00:00.000001+00:00"',
			),
		);
		writeFileSync(
			unavailable,
			readFileSync(unavailable, "utf8").replace(`"pid": ${unproved.pid}`, '"pid": 2147000000'),
		);
		const unchangedPaths = [
			mismatch,
			missingStart,
			noOwner,
			liveOwner,
			mixedOwners,
			unreadableRow,
			unavailable,
			priorBoot,
			looseDir,
			looseFile,
			linkedDir,
			linkedFile,
			linkedSession,
			notGroupLeader,
		];
		const journalState = () =>
			unchangedPaths.map((path) => [lstatSync(dirname(path)).mode, lstatSync(path).mode, readFileSync(path)]);
		const before = journalState();
		const signals = vi.spyOn(process, "kill");
		const isolated = new ReplKernelManager({ python, cwd: agent, orphanJournalParent: join(agent, "isolated") });
		try {
			await isolated.start();
			expect(existsSync(dirname(verified))).toBe(true);
			expect(process.kill(matched.pid!, 0)).toBe(true);
		} finally {
			await isolated.kill();
		}
		await manager.start();
		expect(existsSync(dirname(verified))).toBe(false);
		await killed;
		const signalAttempts = () =>
			signals.mock.calls
				.filter(([, signal]) => signal === "SIGKILL")
				.map(([pid]) => pid)
				.sort();
		const expectedAttempts = process.platform === "win32" ? [] : [-matched.pid!, -nonLeader.pid!].sort();
		expect(signalAttempts()).toEqual(expectedAttempts);
		expect(journalState()).toEqual(before);
		expect(existsSync(emptyFolder)).toBe(true);
		expect(process.kill(unproved.pid!, 0)).toBe(true);
		expect(process.kill(participant.pid!, 0)).toBe(true);
		expect(process.kill(nonLeader.pid!, 0)).toBe(true);
		await manager.restart();
		// Restart may retry the intact non-leader journal, but not the removed proved journal.
		expect(signalAttempts()).toEqual(
			process.platform === "win32" ? [] : [...expectedAttempts, -nonLeader.pid!].sort(),
		);
	} finally {
		await manager.kill();
		for (const child of children) {
			if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue;
			const exited = once(child, "exit");
			child.kill("SIGKILL");
			await exited;
		}
		rmSync(agent, { recursive: true, force: true });
	}
});
