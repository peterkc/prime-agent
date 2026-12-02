import childProcess from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_AGENT_DIR } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ReplKernelManager } from "../src/kernel/repl-manager.ts";
import { getWindowsProcessStartId, reapKernelOrphanProcesses } from "../src/orphan-process-journal.ts";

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

it("pi-106yx: does not reap when ps cannot verify a journaled identity", () => {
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
		expect(exec).toHaveBeenCalledExactlyOnceWith("/bin/ps", ["-p", String(pid), "-o", "lstart="], expect.any(Object));
		expect(kill).not.toHaveBeenCalled();
	} finally {
		rmSync(dir, { recursive: true, force: true });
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
	const startGroup = async () => {
		const child = childProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
		});
		children.push(child);
		await once(child, "spawn");
		return child;
	};
	const writeJournal = (pids: number[], owner?: number) => {
		const dir = mkdtempSync(join(target, "prime-kernel-"));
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
		const matched = await startGroup();
		const unproved = await startGroup();
		const participant = await startGroup();
		const killed = once(matched, "exit");
		const verified = writeJournal([matched.pid!]);
		const mismatch = writeJournal([unproved.pid!]);
		const missingStart = writeJournal([participant.pid!, unproved.pid!]);
		const noOwner = writeJournal([unproved.pid!]);
		const liveOwner = writeJournal([unproved.pid!], process.pid);
		const mixedOwners = writeJournal([participant.pid!, unproved.pid!]);
		const unavailable = writeJournal([participant.pid!, unproved.pid!]);
		const emptyFolder = mkdtempSync(join(target, "prime-kernel-"));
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
			readFileSync(mixedOwners, "utf8").replace(/"ownerPid": \d+(?=[^\n]+\n$)/, `"ownerPid": ${process.pid}`),
		);
		writeFileSync(
			unavailable,
			readFileSync(unavailable, "utf8").replace(`"pid": ${unproved.pid}`, '"pid": 2147000000'),
		);
		const unchangedPaths = [mismatch, missingStart, noOwner, liveOwner, mixedOwners, unavailable];
		const before = unchangedPaths.map((path) => readFileSync(path));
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
		expect(unchangedPaths.map((path) => readFileSync(path))).toEqual(before);
		expect(existsSync(emptyFolder)).toBe(true);
		expect(process.kill(unproved.pid!, 0)).toBe(true);
		expect(process.kill(participant.pid!, 0)).toBe(true);
		const groupKills = () => signals.mock.calls.filter(([, signal]) => signal === "SIGKILL");
		expect(groupKills()).toEqual(process.platform === "win32" ? [] : [[-matched.pid!, "SIGKILL"]]);
		await manager.restart();
		expect(groupKills()).toEqual(process.platform === "win32" ? [] : [[-matched.pid!, "SIGKILL"]]);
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
