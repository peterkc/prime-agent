import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { getAgentDir } from "../src/config.js";
import { readClaudeSettings } from "../src/core/extensions/builtin/claude-agent-sdk-config.js";
import { configure, pair, record, seedRecord } from "./helpers/claude-sdk-profile.js";

it.each(["global only", "malformed", "relative", "~/claude"])("reads claudePath: %s", (mode) => {
	const agentDir = getAgentDir();
	const project = join(agentDir, "project");
	mkdirSync(project, { recursive: true });
	const previous = process.cwd();
	process.chdir(project);
	try {
		for (const path of [join(agentDir, "settings.json"), join(project, "settings.json")])
			writeFileSync(path, JSON.stringify({ claudeAgentSdk: { claudePath: "ignored" } }));
		writeFileSync(join(project, "claude-sdk.json"), JSON.stringify({ claudePath: "ignored" }));
		const file = join(agentDir, "claude-sdk.json");
		writeFileSync(
			file,
			mode === "malformed"
				? "{bad"
				: JSON.stringify({ enabled: true, claudePath: mode === "global only" ? "/owned" : mode }),
		);
		if (mode === "global only") expect(readClaudeSettings(agentDir).claudePath).toBe("/owned");
		else expect(() => readClaudeSettings(agentDir)).toThrow(`Cannot read ${file}:`);
	} finally {
		process.chdir(previous);
	}
});

it.each([
	[{ enabled: true }, 300],
	[{ enabled: true, idleTimeoutSeconds: 17 }, 17],
	[{ enabled: true, idleTimeoutSeconds: 0 }, "invalid"],
	[{ enabled: false, idleTimeoutSeconds: 0 }, 300],
] as const)("reads idleTimeoutSeconds from %j", (settings, expected) => {
	const path = join(getAgentDir(), "claude-sdk.json");
	writeFileSync(path, JSON.stringify(settings));
	if (expected === "invalid") expect(() => readClaudeSettings(getAgentDir())).toThrow(/idleTimeoutSeconds/);
	else expect(readClaudeSettings(getAgentDir())).toMatchObject({ idleTimeoutSeconds: expected });
});

it("AC-54 reads the budget only from the global agent-folder file", () => {
	const dir = mkdtempSync(join(getAgentDir(), "sdk-config-"));
	const project = join(dir, "project");
	mkdirSync(project);
	const cwd = process.cwd();
	process.chdir(project);
	try {
		for (const path of [join(dir, "settings.json"), join(project, "settings.json")])
			writeFileSync(path, JSON.stringify({ claudeAgentSdk: { claudePath: "/ignored", maxBudgetUsd: 30 } }));
		writeFileSync(
			join(project, "claude-sdk.json"),
			JSON.stringify({ enabled: true, claudePath: "/project", maxBudgetUsd: 50 }),
		);
		const globalFile = join(dir, "claude-sdk.json");
		writeFileSync(globalFile, JSON.stringify({ enabled: true, claudePath: "/owned", maxBudgetUsd: 0.5 }));
		expect(readClaudeSettings(dir)).toMatchObject({ claudePath: "/owned", maxBudgetUsd: 0.5 });
		writeFileSync(globalFile, '{"enabled": true, "claudePath": "/owned", "maxBudgetUsd": 0.5,');
		expect(() => readClaudeSettings(dir)).toThrow(`Cannot read ${globalFile}:`);
	} finally {
		process.chdir(cwd);
	}
});

function writer(dir: string, args: string[]) {
	const worker = new URL(
		args[0] === "query" ? "./helpers/claude-sdk-delayed-query.ts" : "./helpers/claude-sdk-settings-writer.ts",
		import.meta.url,
	);

	const child = fork(worker, [dir, ...args], {
		execArgv: ["--import", "tsx"],
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	let stderr = "";
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	const closed = new Promise<number | null>((resolve) => {
		child.once("close", resolve);
	});
	const ready = Promise.race([
		new Promise((resolve) => {
			child.once("message", resolve);
		}),
		closed.then(() => {
			throw Error(`Writer exited before reading settings: ${stderr}`);
		}),
	]);
	return { child, ready, closed, stderr: () => stderr };
}

it("AC-38 merges independently staged edits from two Prime processes", async () => {
	const dir = mkdtempSync(join(getAgentDir(), "sdk-config-"));
	const path = join(dir, "claude-sdk.json");
	writeFileSync(path, JSON.stringify({ enabled: true, kept: 17 }));
	const writers = [
		["maxBudgetUsd", "0.5"],
		["debugLogging", "true"],
	].map((args) => writer(dir, args));
	try {
		const originals = await Promise.all(writers.map(({ ready }) => ready));
		expect(originals).toEqual([
			{ enabled: true, idleTimeoutSeconds: 300 },
			{ enabled: true, idleTimeoutSeconds: 300 },
		]);
		for (const { child } of writers) child.send("save");
		for (const { closed, stderr } of writers) {
			const code = await closed;
			expect(code, stderr()).toBe(0);
		}
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			enabled: true,
			kept: 17,
			maxBudgetUsd: 0.5,
			debugLogging: true,
		});
	} finally {
		for (const { child } of writers) child.kill();
		await Promise.all(writers.map(({ closed }) => closed));
	}
});

it.each(["pin", "assign", "pin newly added profile"])(
	"AC-42 honors the earlier %s from another writer at the locked reread",
	async (mode) => {
		const dir = mkdtempSync(join(getAgentDir(), "writers-"));
		const f = { dir, path: join(dir, "fixture") };
		writeFileSync(f.path, "fixture", { mode: 0o700 });
		configure(f, { profiles: mode === "pin newly added profile" ? [pair[0]] : pair, active: "one" });
		const delayed = writer(f.dir, ["query"]);
		let winner: ReturnType<typeof writer> | undefined;
		try {
			expect(await delayed.ready).toBe("before-lock");
			configure(f, { profiles: pair, active: "two" });
			winner = writer(f.dir, [mode.startsWith("pin") ? "pin" : "assign", "two"]);
			expect(await winner.ready).toMatchObject({ active: "two" });
			winner.child.send("save");
			expect(await winner.closed, winner.stderr()).toBe(0);
			const selected = Promise.race([
				new Promise((resolve) => delayed.child.once("message", resolve)),
				delayed.closed.then(() => "no query"),
			]);
			delayed.child.send("save");
			expect(await delayed.closed, delayed.stderr()).toBe(0);
			expect(await selected).toBe("/two");
			expect(record(f.dir, "shared")).toEqual({ profile: "two", pinned: mode.startsWith("pin") });
		} finally {
			delayed.child.kill();
			winner?.child.kill();
			await Promise.all([delayed.closed, winner?.closed]);
		}
	},
);

it.each(["emptyTurnRecovery", "cacheKeepalive"])("AC-45 refuses an invalid boolean %s", (key) => {
	const dir = mkdtempSync(join(getAgentDir(), "optin-settings-"));
	writeFileSync(join(dir, "claude-sdk.json"), JSON.stringify({ enabled: true, [key]: "true" }));
	expect(() => readClaudeSettings(dir)).toThrow(`expected a boolean ${key}`);
});

it.each([undefined, false, true, "yes"])("AC-61 reads profileFallback=%s only from the agent file", (value) => {
	const dir = mkdtempSync(join(getAgentDir(), "fallback-settings-"));
	const project = join(dir, "project");
	mkdirSync(project);
	writeFileSync(join(project, "claude-sdk.json"), JSON.stringify({ enabled: true, profileFallback: true }));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ claudeAgentSdk: { profileFallback: true } }));
	writeFileSync(join(dir, "claude-sdk.json"), JSON.stringify({ enabled: true, profileFallback: value }));
	const cwd = process.cwd();
	process.chdir(project);
	try {
		if (value === "yes") expect(() => readClaudeSettings(dir)).toThrow(/expected a boolean profileFallback/);
		else expect(readClaudeSettings(dir).profileFallback ?? false).toBe(value ?? false);
	} finally {
		process.chdir(cwd);
	}
});

it.each(["pin", "assign"])("AC-67 honors concurrent %s at the contested move", async (mode) => {
	const dir = mkdtempSync(join(getAgentDir(), "fallback-writers-"));
	const f = { dir, path: join(dir, "fixture") };
	writeFileSync(f.path, "fixture", { mode: 0o700 });
	const profiles = [...pair, { name: "three", config_dir: "/three" }];
	configure(f, { profiles, profileFallback: true });
	seedRecord(dir, "shared", "one");
	const delayed = writer(dir, ["query", "rejected"]);
	let winner: ReturnType<typeof writer> | undefined;
	const messages: unknown[] = [];
	delayed.child.on("message", (m) => messages.push(m));
	try {
		expect(await delayed.ready).toBe("before-lock");
		const contested = Promise.race([
			new Promise((resolve) =>
				delayed.child.on("message", (m) => {
					if (m === "before-move") resolve(m);
				}),
			),
			delayed.closed.then(() => "no move"),
		]);
		delayed.child.send("start");
		expect(await contested).toBe("before-move");
		if (mode === "assign") {
			configure(f, { profiles, profileFallback: false, active: "three" });
			seedRecord(dir, "shared", "removed");
		}
		winner = writer(dir, [mode === "pin" ? "pin" : "assign", mode === "pin" ? "one" : "three"]);
		await winner.ready;
		winner.child.send("save");
		expect(await winner.closed, winner.stderr()).toBe(0);
		configure(f, { profiles, profileFallback: true });
		delayed.child.send("move");
		expect(await delayed.closed, delayed.stderr()).toBe(0);
		expect(messages).toEqual(
			mode === "pin" ? ["before-lock", "/one", "before-move"] : ["before-lock", "/one", "before-move", "/three"],
		);
		expect(record(dir, "shared")).toEqual({ profile: mode === "pin" ? "one" : "three", pinned: mode === "pin" });
	} finally {
		delayed.child.kill();
		winner?.child.kill();
		await Promise.all([delayed.closed, winner?.closed]);
	}
});

it.each(
	[
		[],
		"invalid",
		null,
		{ Fable: ["two"] },
		{ mythos: ["two"] },
		{ fable: [] },
		{ fable: "two" },
		{ fable: [2] },
		{ fable: ["four"] },
		{ fable: ["Two"] },
		{ fable: ["two", "two"] },
	].map((modelProfiles) => ({ modelProfiles })),
)("AC-73 rejects invalid modelProfiles: $modelProfiles", ({ modelProfiles }) => {
	const dir = mkdtempSync(join(getAgentDir(), "model-routes-"));
	configure({ dir, path: "/unused" }, { profiles: pair, modelProfiles });
	expect(() => readClaudeSettings(dir)).toThrow(/claude-sdk\.json.*modelProfiles/);
});
it("AC-73 ignores invalid modelProfiles while disabled", () => {
	const dir = mkdtempSync(join(getAgentDir(), "model-routes-"));
	configure({ dir, path: "/unused" }, { enabled: false, modelProfiles: null });
	expect(readClaudeSettings(dir).enabled).toBe(false);
});

it.each(
	[false, true].flatMap((profileFallback) => ["pin", "inside", "outside"].map((mode) => ({ mode, profileFallback }))),
)("AC-75 locked reread: $mode, fallback=$profileFallback", async ({ mode, profileFallback }) => {
	const dir = mkdtempSync(join(getAgentDir(), "route-writers-"));
	const f = { dir, path: join(dir, "fixture") };
	writeFileSync(f.path, "fixture", { mode: 0o700 });
	const profiles = [...pair, { name: "three", config_dir: "/three" }];
	const active = mode === "inside" ? "three" : "one";
	configure(f, { profiles, active, profileFallback, modelProfiles: { fable: ["two", "three"] } });
	if (mode !== "outside") seedRecord(dir, "shared", "one");
	const delayed = writer(dir, ["query", "fable"]);
	let other: ReturnType<typeof writer> | undefined;
	const messages: unknown[] = [];
	delayed.child.on("message", (m) => messages.push(m));
	try {
		expect(await delayed.ready).toBe("before-lock");
		if (mode === "inside") seedRecord(dir, "shared", "gone");
		other = writer(dir, [mode === "pin" ? "pin" : "assign", active]);
		await other.ready;
		other.child.send("save");
		expect(await other.closed, other.stderr()).toBe(0);
		delayed.child.send("select");
		expect(await delayed.closed, delayed.stderr()).toBe(0);
		const name = mode === "outside" ? "two" : active;
		expect(messages).toEqual(["before-lock", `/${name}`]);
		expect(record(dir, "shared")).toEqual({ profile: name, pinned: mode === "pin" });
	} finally {
		delayed.child.kill();
		other?.child.kill();
		await Promise.all([delayed.closed, other?.closed]);
	}
});
