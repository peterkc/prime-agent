import { ChildProcess, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { getAgentDir } from "../src/config.js";
import {
	claudeCodeVersion,
	claudeQueryLimit,
	readClaudeLimits,
	readClaudeVersion,
	recordClaudeLimit,
} from "../src/core/extensions/builtin/claude-agent-sdk-ops.js";

import * as processes from "../src/utils/child-process.js";
import * as shell from "../src/utils/shell.js";

function fixture() {
	return mkdtempSync(join(getAgentDir(), "ops-"));
}
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

it("AC-25 queues in order, drops an aborted waiter, and does not limit unset", async () => {
	const abort = new AbortController();
	const signal = new AbortController().signal;
	const order: string[] = [];
	const acquire = (name: string, limit?: number, turnSignal = signal) =>
		Promise.resolve(claudeQueryLimit.acquire(limit, turnSignal)).then((release) => {
			order.push(name);
			return release;
		});
	const one = await acquire("one", 2);
	const two = await acquire("two", 2);
	const three = acquire("three", 2);
	const cancelled = acquire("cancelled", 2, abort.signal);
	const cancellation = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
	const four = acquire("four", 2);
	try {
		await Promise.resolve();
		expect(order).toEqual(["one", "two"]);
		abort.abort();
		await cancellation;
		one();
		const releaseThree = await three;
		expect(order).toEqual(["one", "two", "three"]);
		releaseThree();
		(await four)();
		expect(order).toEqual(["one", "two", "three", "four"]);
	} finally {
		abort.abort();
		one();
		two();
		(await three)();
		(await four)();
		await cancellation.catch(() => {});
	}
	const unlimited = await Promise.all(["a", "b", "c"].map((name) => acquire(name)));
	try {
		expect(order.slice(-3)).toEqual(["a", "b", "c"]);
	} finally {
		for (const release of unlimited) release();
	}
});

it("AC-28 warns once for each profile, limit type and reset window", () => {
	const dir = fixture();
	const notify = vi.fn();
	const warning: SDKRateLimitInfo = {
		status: "allowed_warning",
		rateLimitType: "five_hour",
		utilization: 0.85,
		resetsAt: 2_000_000_000,
	};
	for (const [profile, info] of [
		["default", warning],
		["default", warning],
		["other", warning],
		["default", { ...warning, resetsAt: 2_000_020_000 }],
		["default", warning],
		["default", { status: "allowed_warning", rateLimitType: "seven_day" }],
		["default", { ...warning, rateLimitType: "overage", overageStatus: "allowed_warning" }],
	] as const)
		recordClaudeLimit(dir, profile, info, notify);
	expect(notify.mock.calls.map(([message]) => message)).toEqual([
		expect.stringMatching(/default.*five_hour.*85%.*2033/),
		expect.stringMatching(/other.*five_hour.*85%.*2033/),
		expect.stringMatching(/default.*five_hour.*85%.*2033/),
		expect.stringMatching(/default.*seven_day.*unknown.*unknown/),
		expect.stringMatching(/default.*overage.*85%.*2033/),
	]);
});

it("AC-28 warns once even when limits storage fails", () => {
	const dir = fixture();
	writeFileSync(join(dir, "claude-sdk"), "not a directory");
	const notify = vi.fn();
	for (let i = 0; i < 2; i++) {
		expect(() => recordClaudeLimit(dir, "default", { status: "allowed_warning" }, notify)).toThrow();
	}
	expect(notify).toHaveBeenCalledTimes(1);
});

it("AC-28 stores the snapshot and can warn again after a notifier throws", () => {
	const dir = fixture();
	const info = { status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 123 } as const;
	const notify = vi.fn().mockImplementationOnce(() => {
		throw Error("stale context");
	});
	expect(() => recordClaudeLimit(dir, "default", info, notify)).toThrow("stale context");
	expect(readClaudeLimits(dir, "default").five_hour).toMatchObject(info);
	recordClaudeLimit(dir, "default", info, notify);
	recordClaudeLimit(dir, "default", info, notify);
	expect(notify).toHaveBeenCalledTimes(2);
});

it.each(["{", "null"])("AC-27 replaces malformed limits data %s on the next event", (contents) => {
	const dir = fixture();
	const limits = join(dir, "claude-sdk", "limits");
	mkdirSync(limits, { recursive: true });
	const file = join(limits, "default.json");
	writeFileSync(file, contents);
	const event = { status: "allowed", rateLimitType: "five_hour" } as const;
	recordClaudeLimit(dir, "default", event);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ five_hour: { ...event, seenAt: expect.any(Number) } });
});

function versionFixture(version: string) {
	const dir = fixture();
	const path = join(dir, "fake-claude");
	const starts = join(dir, "starts");
	const writeVersion = (version: string) =>
		writeFileSync(
			path,
			`#!/bin/sh\nprintf '%s:%s\\n' "$1" "$ANTHROPIC_API_KEY" >> '${starts}'\nprintf '%s\\n' '${version}'\n`,
			{ mode: 0o700 },
		);
	writeVersion(version);
	return { path, starts, writeVersion };
}

it("AC-50 caches each executable's version for ten minutes under the restricted environment", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.stubEnv("ANTHROPIC_API_KEY", "must-not-be-in-child");
	const a = versionFixture("2.1.327 (Claude Code)");
	const b = versionFixture("2.1.347 (Claude Code)");
	expect(await readClaudeVersion(a.path)).toEqual({ version: "2.1.327" });
	expect(await readClaudeVersion(b.path)).toEqual({ version: "2.1.347" });
	vi.advanceTimersByTime(599_999);
	expect(await readClaudeVersion(a.path)).toEqual({ version: "2.1.327" });
	expect(readFileSync(a.starts, "utf8")).toBe("--version:\n");
	vi.advanceTimersByTime(1);
	expect(await readClaudeVersion(a.path)).toEqual({ version: "2.1.327" });
	expect(readFileSync(a.starts, "utf8")).toBe("--version:\n--version:\n");
	expect(readFileSync(b.starts, "utf8")).toBe("--version:\n");
});

it("AC-50 re-probes the same executable after a below-minimum version", async () => {
	const f = versionFixture("2.1.326");
	expect(await readClaudeVersion(f.path)).toEqual({ version: "2.1.326" });
	f.writeVersion("2.1.347");
	expect(await readClaudeVersion(f.path)).toEqual({ version: "2.1.347" });
	expect(readFileSync(f.starts, "utf8")).toBe("--version:\n--version:\n");
});

it("AC-50 reads the version from a wrapper that waits for stdin EOF", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
	const path = join(fixture(), "wrapper");
	writeFileSync(path, "#!/bin/sh\ncat >/dev/null\necho 2.1.330\n", { mode: 0o700 });
	const probe = readClaudeVersion(path);
	vi.advanceTimersByTime(40_000);
	expect(await probe).toEqual({ version: "2.1.330" });
});

it("AC-50 reports a synchronous version-probe launch error", async () => {
	const spawn = vi.spyOn(processes, "spawnHidden").mockImplementation(() => {
		throw Object.assign(Error("spawn ENOEXEC"), { code: "ENOEXEC" });
	});
	try {
		await expect(readClaudeVersion("/fake-claude")).resolves.toEqual({ error: "spawn ENOEXEC" });
	} finally {
		spawn.mockRestore();
	}
});

it("AC-50 refuses unparsable --version output with a diagnostic", async () => {
	const f = versionFixture("NOT A VERSION");
	expect(await readClaudeVersion(f.path)).toEqual({
		error: expect.stringMatching(/version.*(could not|did not|unrecognized)/i),
	});
});

it.each([
	["kills and joins a hanging --version", ">/dev/null 2>&1", "exec /bin/sleep 600"],
	["finishes when a wrapper's grandchild holds stdout", "", "wait"],
])("AC-50 %s at Meridian's deadline", async (_label, redirect, hang) => {
	let probe: ReturnType<typeof readClaudeVersion> | undefined;
	let pids: number[] = [];
	try {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
		const dir = fixture();
		const path = join(dir, "wrapper");
		const ready = join(dir, "ready");
		execFileSync("mkfifo", [ready]);
		writeFileSync(path, `#!/bin/sh\n/bin/sleep 600 ${redirect} &\necho "$$ $!" > '${ready}'\n${hang}\n`, {
			mode: 0o700,
		});
		probe = readClaudeVersion(path);
		pids = (await readFile(ready, "utf8")).trim().split(" ").map(Number);
		expect(pids).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(60_000);
		const result = await probe;
		for (const [index, pid] of pids.entries())
			expect(() => process.kill(pid, 0), `${index === 0 ? "child" : "grandchild"} PID ${pid} still exists`).toThrow(
				expect.objectContaining({ code: "ESRCH" }),
			);
		expect(result).toEqual({ error: "claude --version timed out after 60 seconds." });
	} catch (error) {
		if (pids.length)
			console.error(
				spawnSync("ps", ["-o", "pid,ppid,pgid,stat", "-p", pids.join(",")], { encoding: "utf8" }).stdout,
			);
		throw error;
	} finally {
		for (const pid of pids) {
			if (!(pid > 1)) continue;
			try {
				process.kill(pid, "SIGKILL");
			} catch (error) {
				expect(error).toMatchObject({ code: "ESRCH" });
			}
		}
		await probe;
	}
});

it("AC-50 warns at the two-second cleanup bound when a group still exists", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let markChecked!: () => void;
	const checked = new Promise<void>((resolve) => {
		markChecked = resolve;
	});
	const kill = process.kill.bind(process);
	const group = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (pid < 0 && signal === 0) {
			markChecked();
			throw Object.assign(Error("not permitted"), { code: "EPERM" });
		}
		return kill(pid, signal);
	});
	let probe: ReturnType<typeof readClaudeVersion> | undefined;
	try {
		const path = join(fixture(), "fake-claude");
		writeFileSync(path, "#!/bin/sh\nexec /bin/sleep 600\n", { mode: 0o700 });
		probe = readClaudeVersion(path);
		vi.advanceTimersByTime(60_000);
		await Promise.race([probe, checked]);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(await Promise.race([probe, "pending"])).toBe("pending");
		await vi.advanceTimersByTimeAsync(1);
		expect(await probe).toEqual({
			error: "claude --version timed out after 60 seconds. Some Claude Code processes may still be running.",
		});
	} finally {
		group.mockRestore();
		await vi.runAllTimersAsync();
		await probe;
	}
});

async function withProbe(run: (child: ChildProcess & { stdout: PassThrough; pid: number }) => Promise<void>) {
	const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), pid: 2_000_000_000 });
	try {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.spyOn(processes, "spawnHidden").mockReturnValue(child);
		vi.spyOn(shell, "trackDetachedChild").mockImplementation(() => {});
		vi.spyOn(shell, "untrackDetachedChild").mockImplementation(() => {});
		await run(child);
	} finally {
		child.stdout.destroy();
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
}

it("AC-50 does not spawn an already-aborted version probe", async () => {
	await withProbe(async (child) => {
		vi.spyOn(shell, "killDetachedChild").mockImplementation(() => {
			queueMicrotask(() => child.emit("exit", null, "SIGKILL"));
		});
		vi.spyOn(processes, "processGroupExists").mockReturnValue(false);
		const stopped = readClaudeVersion("/fake-claude", AbortSignal.abort());
		try {
			expect(processes.spawnHidden).not.toHaveBeenCalled();
			await expect(stopped).resolves.toHaveProperty("error");
		} finally {
			child.emit("close", 1);
			await stopped;
		}
	});
});

it("AC-50 does not cache a successful probe aborted before it returns", async () => {
	await withProbe(async (child) => {
		const controller = new AbortController();
		const first = readClaudeVersion("/aborted-version", controller.signal);
		child.stdout.write("2.1.347");
		child.emit("close", 0);
		controller.abort();
		await first;
		const second = readClaudeVersion("/aborted-version");
		child.emit("close", 0);
		await second;
		expect(processes.spawnHidden).toHaveBeenCalledTimes(2);
	});
});

it.each(["close", "error", "timeout"])("AC-50 tracks the probe until %s and untracks once", async (end) => {
	await withProbe(async (child) => {
		vi.spyOn(shell, "killDetachedChild").mockImplementation(() => {});
		vi.spyOn(processes, "processGroupExists").mockReturnValue(false);
		const probe = readClaudeVersion("/fake-claude");
		expect(shell.trackDetachedChild).toHaveBeenCalledExactlyOnceWith(child);
		expect(shell.untrackDetachedChild).not.toHaveBeenCalled();
		if (end === "timeout") {
			vi.advanceTimersByTime(60_000);
			expect(shell.untrackDetachedChild).not.toHaveBeenCalled();
			child.emit("exit", null, "SIGKILL");
		} else if (end === "error") child.emit("error", Error("spawn failed"));
		else child.emit("close", 0);
		await probe;
		expect(shell.untrackDetachedChild).toHaveBeenCalledExactlyOnceWith(child);
		child.emit("close", 1);
		expect(shell.untrackDetachedChild).toHaveBeenCalledTimes(1);
	});
});

it.each([
	["win32", "timeout"],
	["linux", "overflow"],
] as const)("AC-50 bounds %s %s without an exit event", async (platform, reason) => {
	await withProbe(async (child) => {
		vi.spyOn(process, "platform", "get").mockReturnValue(platform);
		vi.spyOn(shell, "killDetachedChild").mockImplementation(() => {});
		const group = vi.spyOn(processes, "processGroupExists").mockReturnValue(true);
		const probe = readClaudeVersion("/fake-claude");
		if (reason === "timeout") vi.advanceTimersByTime(60_000);
		else child.stdout.write(Buffer.alloc(64 * 1024 + 1));
		await vi.advanceTimersByTimeAsync(1_999);
		expect(await Promise.race([probe, "pending"])).toBe("pending");
		await vi.advanceTimersByTimeAsync(1);
		const message =
			reason === "timeout"
				? "timed out after 60 seconds"
				: "did not complete successfully (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)";
		expect(await Promise.race([probe, "pending"])).toEqual({
			error: `claude --version ${message}. Some Claude Code processes may still be running.`,
		});
		if (platform === "win32") expect(group).not.toHaveBeenCalled();
	});
});

it.each([
	["signals only the group while a member survives", true],
	["sends no signal once the group is gone", false],
])("AC-50 %s after the probe leader exits", async (_name, survivor) => {
	await withProbe(async (child) => {
		vi.mocked(shell.trackDetachedChild).mockRestore();
		vi.mocked(shell.untrackDetachedChild).mockRestore();
		vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		let alive = survivor;
		const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
			if (!alive) throw Object.assign(Error("no such process"), { code: "ESRCH" });
			alive = signal === 0;
			return true;
		});
		const probe = readClaudeVersion("/fake-claude");
		Object.defineProperty(child, "exitCode", { value: 0, configurable: true });
		child.emit("exit", 0);
		vi.advanceTimersByTime(60_000);
		expect(await probe).toEqual({ error: "claude --version timed out after 60 seconds." });
		expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual(survivor ? [[-child.pid, "SIGKILL"]] : []);
	});
});

it("AC-50 reports a possible survivor when a Windows probe leader exited before the stop", async () => {
	await withProbe(async (child) => {
		vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		vi.mocked(shell.trackDetachedChild).mockRestore();
		vi.mocked(shell.untrackDetachedChild).mockRestore();
		const probe = readClaudeVersion("/fake-claude");
		Object.defineProperty(child, "exitCode", { value: 0, configurable: true });
		child.emit("exit", 0);
		vi.advanceTimersByTime(60_000);
		expect(await probe).toEqual({
			error: "claude --version timed out after 60 seconds. Some Claude Code processes may still be running.",
		});
		// Only the probe itself was started, no taskkill for the exited leader.
		expect(processes.spawnHidden).toHaveBeenCalledTimes(1);
	});
});

it("AC-50 keeps the version target aligned with the pinned local SDK metadata", () => {
	const metadata: unknown = JSON.parse(
		readFileSync(new URL("../node_modules/@anthropic-ai/claude-agent-sdk/package.json", import.meta.url), "utf8"),
	);
	expect(metadata).toHaveProperty("claudeCodeVersion", claudeCodeVersion);
	expect(claudeCodeVersion).toMatch(/^\d+\.\d+\.\d+$/);
});
