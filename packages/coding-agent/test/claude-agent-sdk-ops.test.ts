import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { getAgentDir } from "../src/config.js";
import {
	claudeCodeVersion,
	claudeQueryLimit,
	readClaudeVersion,
	recordClaudeLimit,
} from "../src/core/extensions/builtin/claude-agent-sdk-ops.js";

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
	writeFileSync(
		path,
		`#!/bin/sh\nprintf '%s:%s\\n' "$1" "$ANTHROPIC_API_KEY" >> '${starts}'\nprintf '%s\\n' '${version}'\n`,
		{ mode: 0o700 },
	);
	return { path, starts };
}

it("AC-50 caches each executable's version for ten minutes under the restricted environment", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.stubEnv("ANTHROPIC_API_KEY", "must-not-be-in-child");
	const a = versionFixture("2.1.299 (Claude Code)");
	const b = versionFixture("2.1.325 (Claude Code)");
	expect(await readClaudeVersion(a.path)).toEqual({ version: "2.1.299" });
	expect(await readClaudeVersion(b.path)).toEqual({ version: "2.1.325" });
	vi.advanceTimersByTime(599_999);
	expect(await readClaudeVersion(a.path)).toEqual({ version: "2.1.299" });
	expect(readFileSync(a.starts, "utf8")).toBe("--version:\n");
	vi.advanceTimersByTime(1);
	expect(await readClaudeVersion(a.path)).toEqual({ version: "2.1.299" });
	expect(readFileSync(a.starts, "utf8")).toBe("--version:\n--version:\n");
	expect(readFileSync(b.starts, "utf8")).toBe("--version:\n");
});

it("AC-50 refuses unparsable --version output with a diagnostic", async () => {
	const f = versionFixture("NOT A VERSION");
	expect(await readClaudeVersion(f.path)).toEqual({
		error: expect.stringMatching(/version.*(could not|did not|unrecognized)/i),
	});
});

it("AC-50 kills and joins a hanging --version at Meridian's deadline", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const path = join(fixture(), "fake-claude");
	writeFileSync(path, "#!/bin/sh\nexec /bin/sleep 600\n", { mode: 0o700 });
	const probe = readClaudeVersion(path);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(await probe).toEqual({ error: expect.stringMatching(/timed out.*60/i) });
});

it("AC-50 finishes at the deadline when a wrapper's grandchild holds stdout", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const dir = fixture();
	const path = join(dir, "wrapper");
	const ready = join(dir, "ready");
	execFileSync("mkfifo", [ready]);
	writeFileSync(path, `#!/bin/sh\n/bin/sleep 60 &\necho $! > '${ready}'\nwait\n`, { mode: 0o700 });
	const probe = readClaudeVersion(path);
	const pid = Number(await readFile(ready, "utf8"));
	try {
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await Promise.race([probe, "still pending"])).toEqual({ error: expect.stringMatching(/timed out.*60/i) });
	} finally {
		process.kill(pid, "SIGKILL");
		await probe;
	}
});

it("AC-50 keeps the version target aligned with the pinned local SDK metadata", () => {
	const metadata: unknown = JSON.parse(
		readFileSync(new URL("../node_modules/@anthropic-ai/claude-agent-sdk/package.json", import.meta.url), "utf8"),
	);
	expect(metadata).toHaveProperty("claudeCodeVersion", claudeCodeVersion);
	expect(claudeCodeVersion).toMatch(/^\d+\.\d+\.\d+$/);
});
