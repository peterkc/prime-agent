import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { uptime } from "node:os";
import { basename, join, win32 } from "node:path";
import { execFileSyncHidden, spawnSyncHidden } from "./utils/child-process.ts";

export const ORPHAN_PROCESS_JOURNAL_ENV = "PRIME_AGENT_INTERNAL_ORPHAN_PROCESS_JOURNAL";

interface OrphanProcessRecord {
	version: 1;
	pid: number;
	ownerPid: number;
	/** Set on records written by a kernel (e.g. bash() children) so the host can reap per kernel. */
	kernelPid?: number;
	processStartId?: unknown;
	active: boolean;
	recordedAt: string;
}

export interface ActiveOrphanProcess {
	pid: number;
	kernelPid?: number;
	/** Missing on identity-free records from old journals (kernels no longer write pid-only records). */
	processStartId?: string;
}

function parseProcessRecord(line: string): OrphanProcessRecord | undefined {
	try {
		const record = JSON.parse(line) as Partial<OrphanProcessRecord> | null;
		if (
			record?.version === 1 &&
			typeof record.pid === "number" &&
			Number.isInteger(record.pid) &&
			record.pid > 1 &&
			record.pid <= 0x7fff_ffff &&
			typeof record.ownerPid === "number" &&
			Number.isInteger(record.ownerPid) &&
			record.ownerPid > 0 &&
			record.ownerPid <= 0x7fff_ffff &&
			typeof record.active === "boolean" &&
			typeof record.recordedAt === "string"
		) {
			return {
				...record,
				version: 1,
				pid: record.pid,
				ownerPid: record.ownerPid,
				active: record.active,
				recordedAt: record.recordedAt,
			};
		}
	} catch {
		// A crash can truncate the final append.
	}
	return undefined;
}

export function readActiveOrphanProcesses(path: string, ownerPid: number): ActiveOrphanProcess[] {
	let contents: string;
	try {
		contents = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return [];
		}
		throw error;
	}
	const latest = new Map<number, OrphanProcessRecord>();
	for (const line of contents.split("\n")) {
		if (!line) {
			continue;
		}
		const record = parseProcessRecord(line);
		if (record?.ownerPid === ownerPid) latest.set(record.pid, record);
	}
	// Pid-only actives (no processStartId) still surface from old journals;
	// reapers decide per-platform.
	return [...latest.values()]
		.filter(
			(record) =>
				record.active && (record.processStartId === undefined || typeof record.processStartId === "string"),
		)
		.map((record) => ({
			pid: record.pid,
			...(Number.isInteger(record.kernelPid) ? { kernelPid: record.kernelPid } : {}),
			...(typeof record.processStartId === "string" ? { processStartId: record.processStartId } : {}),
		}));
}

function reapStaleJournal(dir: string): void {
	try {
		const path = join(dir, "processes.jsonl");
		const folder = lstatSync(dir);
		const file = lstatSync(path);
		if (!folder.isDirectory() || !file.isFile()) return;
		if (process.getuid) {
			const uid = process.getuid();
			if (folder.uid !== uid || file.uid !== uid || ((folder.mode | file.mode) & 0o022) !== 0) return;
		}
		let ownerPid: number | undefined;
		const latest = new Map<number, OrphanProcessRecord>();
		for (const line of readFileSync(path, "utf8").split("\n")) {
			if (!line) continue;
			const record = parseProcessRecord(line);
			if (!record || (ownerPid !== undefined && record.ownerPid !== ownerPid)) return;
			ownerPid = record.ownerPid;
			latest.set(record.pid, record);
		}
		if (ownerPid === undefined || !isOwnerDead(ownerPid)) return;

		// Prove the whole journal before signaling any group. A legacy PID-only entry is not proof.
		const active = [...latest.values()].filter((record) => record.active);
		// Linux proc start IDs are boot-relative. Allow five seconds of clock skew at boot.
		const earliestRecordTime = Date.now() - uptime() * 1_000 - 5_000;
		if (
			!active.every(
				({ pid, processStartId, recordedAt }) =>
					Date.parse(recordedAt) >= earliestRecordTime &&
					typeof processStartId === "string" &&
					processStartId.length > 0 &&
					getProcessStartId(pid) === processStartId,
			)
		)
			return;
		let allSignaled = true;
		for (const { pid } of active) {
			if (!killOrphanGroup(pid)) allSignaled = false;
		}
		if (allSignaled) rmSync(dir, { recursive: true });
	} catch {
		// An unreadable or concurrently removed journal is not proof of ownership.
	}
}

function isOwnerDead(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

function journalDirectories(path: string): string[] {
	try {
		const stat = lstatSync(path);
		if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))) {
			return [];
		}
		return readdirSync(path, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(path, entry.name));
	} catch {
		return [];
	}
}

export function reapStaleKernelJournals(agentDir: string): void {
	const parents = [join(agentDir, "kernel-journals"), ...journalDirectories(join(agentDir, "session-artifacts"))];
	for (const parent of parents) {
		for (const dir of journalDirectories(parent)) {
			if (/^prime-kernel-[A-Za-z0-9]{6}$/.test(basename(dir))) reapStaleJournal(dir);
		}
	}
}

function isOrphanProcessIdentityCurrent(orphan: ActiveOrphanProcess): boolean {
	// Pid-only records can never claim identity (undefined === undefined must not match).
	return orphan.processStartId !== undefined && getProcessStartId(orphan.pid) === orphan.processStartId;
}

/**
 * Identity-free records cannot prove the pid still names the journaled process.
 * On win32 the kernel's kill-on-close job already reaped its tree when it died,
 * so a bare-pid taskkill only risks killing a reused pid. POSIX keeps the
 * best-effort kill (group-scoped; only older runtimes write pid-only actives).
 */
function shouldReapOrphanProcess(orphan: ActiveOrphanProcess): boolean {
	if (orphan.processStartId === undefined) {
		return process.platform !== "win32";
	}
	return isOrphanProcessIdentityCurrent(orphan);
}

// Kills still-active bash() children journaled by the given kernel pid; sibling kernels' records are untouched.
export function reapKernelOrphanProcesses(kernelPid: number, path: string): void {
	if (!Number.isInteger(kernelPid) || kernelPid <= 0) {
		return;
	}
	let orphans: ActiveOrphanProcess[];
	try {
		orphans = readActiveOrphanProcesses(path, process.pid);
	} catch {
		return;
	}
	for (const orphan of orphans) {
		if (orphan.kernelPid !== kernelPid || orphan.pid === kernelPid) {
			continue;
		}
		if (!shouldReapOrphanProcess(orphan)) {
			continue;
		}
		if (!killOrphanGroup(orphan.pid) && process.platform !== "win32") {
			try {
				process.kill(orphan.pid, "SIGKILL");
			} catch {
				// The orphan may already have exited.
			}
		}
	}
}

// Stale journals may only signal a group, never fall back to a bare PID on POSIX.
function killOrphanGroup(pid: number): boolean {
	if (process.platform === "win32") {
		// In-kernel bash() kill paths use taskkill /T; the reaper must kill the same tree, not just the shell pid.
		const root = process.env.SystemRoot ?? "C:\\Windows";
		if (!/^[a-z]:[\\/]/i.test(root)) return false;
		return (
			spawnSyncHidden(win32.join(root, "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
				stdio: "ignore",
				timeout: 10_000,
				env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" },
			}).status === 0
		);
	}
	try {
		return process.kill(-pid, "SIGKILL");
	} catch {
		return false;
	}
}

interface ProcessQueryOptions {
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	timeout?: number;
}

type ProcessQuery = (command: string, args: string[], options?: ProcessQueryOptions) => string;

function runProcessQuery(command: string, args: string[], options?: ProcessQueryOptions): string {
	return execFileSyncHidden(command, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		...options,
	});
}

export function getWindowsProcessStartId(pid: number, query: ProcessQuery = runProcessQuery): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) {
		return undefined;
	}
	const root = process.env.SystemRoot ?? "C:\\Windows";
	if (!/^[a-z]:[\\/]/i.test(root)) return undefined;
	const system32 = win32.join(root, "System32");
	try {
		const startTicks = query(
			win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"),
			[
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`([System.Diagnostics.Process]::GetProcessById(${pid})).StartTime.ToUniversalTime().Ticks`,
			],
			{ cwd: system32, timeout: 5_000 },
		).trim();
		return /^\d+$/.test(startTicks) ? `win:${startTicks}` : undefined;
	} catch {
		return undefined;
	}
}

export function getPsProcessStartId(pid: number, query: ProcessQuery = runProcessQuery): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) {
		return undefined;
	}
	try {
		// `lstart` is rendered in the subprocess timezone and locale, so pin both for a durable identity.
		const startTime = query("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
			timeout: 5_000,
			env: { ...process.env, LC_ALL: "C", LC_TIME: "C", LANG: "C", TZ: "UTC" },
		}).trim();
		return startTime ? `ps:${startTime}` : undefined;
	} catch {
		return undefined;
	}
}

export function getProcessStartId(pid: number): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) {
		return undefined;
	}
	if (process.platform === "win32") {
		return getWindowsProcessStartId(pid);
	}
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const commandEnd = stat.lastIndexOf(")");
		const fields = stat.slice(commandEnd + 2).split(" ");
		const startTime = fields[19];
		if (startTime) {
			return `proc:${startTime}`;
		}
	} catch {
		// Fall through to the portable process listing used on macOS and BSD.
	}
	return getPsProcessStartId(pid);
}
