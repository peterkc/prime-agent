import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getLogsDir } from "../config.js";
import type { DaemonUpdateRestartPhase } from "./daemon-update-restart.js";

export type RestartOutcome = "complete" | "stopped" | "refused" | "declined" | "empty" | "error";
export type RestartResultCode = "ok" | "skipped" | "restore-failed" | "coordinator-failed" | "launch-error";

interface RunStart {
	readonly event: "run-start";
	readonly cwd: string;
	readonly binary: string;
	readonly version: string;
}

interface TargetStart {
	readonly event: "target-start";
	readonly daemon: string;
	readonly socket: string;
	readonly root: string | null;
	readonly statusFile: string;
}

interface TargetResult {
	readonly event: "target-result";
	readonly daemon: string;
	readonly phase: DaemonUpdateRestartPhase;
	readonly total: number;
	readonly restored: number;
	readonly resumed: number;
	readonly failed: number;
	readonly code: RestartResultCode;
}

interface RunEnd {
	readonly event: "run-end";
	readonly outcome: RestartOutcome;
}

export function createRestartLog(run: string): (entry: RunStart | TargetStart | TargetResult | RunEnd) => void {
	const directory = getLogsDir();
	const path = join(directory, "restart.jsonl");
	let warned = false;
	return (entry) => {
		try {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			appendFileSync(path, `${JSON.stringify({ time: new Date().toISOString(), run, ...entry })}\n`, {
				mode: 0o600,
			});
		} catch {
			if (!warned) {
				warned = true;
				console.error(`Warning: could not write restart log at ${path}.`);
			}
		}
	};
}
