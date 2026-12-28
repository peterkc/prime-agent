import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createAutonomousRuntimeState, refreshAutonomousQualityGates } from "../src/core/autonomous.js";
import { createDeferred } from "../src/core/kernel/shared.js";
import { ORPHAN_PROCESS_JOURNAL_ENV, readActiveOrphanProcesses } from "../src/core/orphan-process-journal.js";
import { createLocalBashOperations } from "../src/core/tools/bash.js";
import * as processes from "../src/utils/child-process.js";
import {
	killDetachedChild,
	killTrackedDetachedChildren,
	trackDetachedChild,
	untrackDetachedChild,
} from "../src/utils/shell.js";

const PID = 2_000_000_000;

/** Groups that exist. Records each signal, and throws like the system for a missing process or group. */
function fakeKill(groups: Set<number>, sent: number[]) {
	vi.spyOn(process, "platform", "get").mockReturnValue("linux");
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (signal !== 0) sent.push(pid);
		if (!groups.has(-pid)) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
		return true;
	});
}

function fakeChild(): ChildProcess {
	return Object.assign(new ChildProcess(), { pid: PID });
}

/** Real callers. Each limits its command to 10 ms, so a test can also let it time out. */
const callers = {
	"bash tool": (signal: AbortSignal) =>
		createLocalBashOperations().exec("held", tmpdir(), { onData: () => {}, signal, timeout: 0.01 }),
	"quality gate": (signal: AbortSignal) =>
		refreshAutonomousQualityGates(
			createAutonomousRuntimeState({ enabled: true, gates: { commands: ["held"], timeoutMs: 10 } }),
			{ cwd: tmpdir(), signal },
		),
};

afterEach(() => {
	// While process.kill is still faked, or a failed test would signal the made-up number.
	killTrackedDetachedChildren();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("tracked detached children", () => {
	it("peterkc/prime-agent#291 never signals the old number of a child whose group is gone", () => {
		const groups = new Set<number>();
		const sent: number[] = [];
		fakeKill(groups, sent);
		const child = fakeChild();
		trackDetachedChild(child);
		child.emit("exit", 0);

		// An unrelated process group now has the number.
		groups.add(PID);
		killDetachedChild(child);
		killTrackedDetachedChildren();
		expect(sent).toEqual([]);
	});

	it("peterkc/prime-agent#291 signals no bare number when the group kill fails", () => {
		const sent: number[] = [];
		fakeKill(new Set(), sent);
		trackDetachedChild(fakeChild());
		killTrackedDetachedChildren();
		expect(sent).toEqual([-PID]);
	});

	it("peterkc/prime-agent#291 keeps a new child tracked when an old one with the same number settles", () => {
		const groups = new Set<number>();
		const sent: number[] = [];
		fakeKill(groups, sent);
		const folder = mkdtempSync(join(tmpdir(), "tracked-children-"));
		onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
		const journal = join(folder, "journal.jsonl");
		vi.stubEnv(ORPHAN_PROCESS_JOURNAL_ENV, journal);
		const old = fakeChild();
		trackDetachedChild(old);
		old.emit("exit", 0);
		groups.add(PID);
		trackDetachedChild(fakeChild());

		untrackDetachedChild(old);
		// Recovery after a crash still finds the new child.
		expect(readActiveOrphanProcesses(journal, process.pid).map(({ pid }) => pid)).toEqual([PID]);
		killTrackedDetachedChildren();
		expect(sent).toEqual([-PID]);
	});

	it.each([
		["bash tool", "abort"],
		["bash tool", "timeout"],
		["quality gate", "abort"],
		["quality gate", "timeout"],
	] as const)(
		"peterkc/prime-agent#291 %s sends no signal on %s once its command's group is gone",
		async (caller, stop) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const groups = new Set<number>();
			const sent: number[] = [];
			fakeKill(groups, sent);
			const started = createDeferred<ChildProcess>();
			vi.spyOn(processes, "spawnHidden").mockImplementation((command) => {
				const child = Object.assign(fakeChild(), { stdout: new PassThrough(), stderr: new PassThrough() });
				const endOutput = () => [child.stdout, child.stderr].map((stream) => stream.end());
				const git = command === "git";
				// The gate first asks git for the state of the folder. That fails here.
				queueMicrotask(() => (git ? [endOutput(), child.emit("exit", 1)] : started.resolve(child)));
				return child;
			});
			const controller = new AbortController();
			const run = Promise.allSettled([callers[caller](controller.signal)]);

			// The command exits, a process outside its group holds the output, and another group gets the number.
			const child = await started.promise;
			child.emit("exit", 0);
			groups.add(PID);
			const stops = { abort: () => controller.abort(), timeout: () => vi.advanceTimersByTime(10) };
			stops[stop]();
			expect(sent).toEqual([]);

			groups.clear();
			child.stdout!.emit("end");
			child.stderr!.emit("end");
			await run;
		},
	);

	// test-policy: allow conditional-or-disabled-test -- Windows has no process groups.
	it.skipIf(process.platform === "win32")(
		"peterkc/prime-agent#291 a shutdown still kills a group member after its leader exited",
		async () => {
			// The background sleep holds the output pipe, so "close" comes only after its end. It outlasts the test timeout.
			const child = processes.spawnHidden("/bin/sh", ["-c", "sleep 40 & exit 0"], {
				detached: true,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const closed = once(child, "close");
			trackDetachedChild(child);
			await once(child, "exit");

			expect(processes.processGroupHasLiveMember(child.pid!)).toBe(true);
			killTrackedDetachedChildren();
			expect(await closed).toEqual([0, null]);
		},
	);
});
