import { execFileSync } from "node:child_process";
import type { Plugin } from "vitest/config";
import type { Reporter } from "vitest/node";

const TICK_MS = 1_000;

/** Every process below `root`, by parent pid, so that detached children are included. */
function descendantPids(root: number): number[] {
	const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
		.trim()
		.split("\n")
		.map((row) => row.trim().split(/\s+/).map(Number));
	const found = [root];
	for (const parent of found) {
		for (const [pid, ppid] of rows) if (ppid === parent) found.push(pid);
	}
	return found.slice(1);
}

function killDescendants(): void {
	for (const pid of descendantPids(process.pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
}

export function createSilentRunReporter(limitMs: number, stop: () => void = killDescendants): Reporter {
	const running = new Map<string, string>();
	let quietTicks = 0;
	const heard = () => {
		quietTicks = 0;
	};
	const started: Reporter["onTestModuleQueued"] = (file) => {
		running.set(file.moduleId, file.relativeModuleId);
		heard();
	};
	const tick = () => {
		if (running.size === 0) return;
		// Count ticks, not clock time: a computer that slept has not been silent.
		quietTicks += 1;
		if (quietTicks * TICK_MS < limitMs) return;
		console.error(
			`\nNo test or hook event for ${limitMs / 1_000} s. Killing all test processes. Files still running:\n${[...running.values()].map((file) => `  ${file}`).join("\n")}`,
		);
		heard();
		stop();
	};
	return {
		onInit() {
			// test-policy: allow wall-clock-timer -- bounds a run whose workers can no longer fire their own timers
			setInterval(tick, TICK_MS).unref();
		},
		onTestModuleQueued: started,
		onTestModuleStart: started,
		onTestModuleEnd(file) {
			running.delete(file.moduleId);
			heard();
		},
		onTestCaseReady: heard,
		onTestCaseResult: heard,
		onHookStart: heard,
		onHookEnd: heard,
	};
}

/**
 * Ends a Vitest run that has gone silent. A test that never returns to the event loop also blocks
 * Vitest's own test timeout, which runs in the same worker; this runs in Vitest's main process.
 * Added by a plugin so that `--reporter` cannot remove it. Not on Windows, which has no `ps`.
 */
export function silentRunWatchdog(limitMs: number): Plugin {
	return {
		name: "silent-run-watchdog",
		configureVitest({ vitest }) {
			if (process.platform !== "win32") vitest.config.reporters.push(createSilentRunReporter(limitMs));
		},
	};
}
