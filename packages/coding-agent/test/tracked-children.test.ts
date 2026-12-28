import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnHidden } from "../src/utils/child-process.js";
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

afterEach(() => {
	vi.restoreAllMocks();
	killTrackedDetachedChildren();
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
		const old = fakeChild();
		trackDetachedChild(old);
		old.emit("exit", 0);
		groups.add(PID);
		trackDetachedChild(fakeChild());

		untrackDetachedChild(old);
		killTrackedDetachedChildren();
		expect(sent).toEqual([-PID]);
	});

	// test-policy: allow conditional-or-disabled-test -- Windows has no process groups.
	it.skipIf(process.platform === "win32")(
		"peterkc/prime-agent#291 a shutdown still kills a group member after its leader exited",
		async () => {
			// The background sleep holds the output pipe, so "close" comes only after its end.
			const child = spawnHidden("/bin/sh", ["-c", "sleep 600 & exit 0"], {
				detached: true,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const closed = once(child, "close");
			trackDetachedChild(child);
			await once(child, "exit");

			killTrackedDetachedChildren();
			await closed;
			expect(() => process.kill(-child.pid!, 0)).toThrow("ESRCH");
		},
	);
});
