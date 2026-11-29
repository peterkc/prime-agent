import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { getAgentDir } from "../src/config.js";
import { readClaudeSettings } from "../src/core/extensions/builtin/claude-agent-sdk-config.js";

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

it("AC-38 merges independently staged edits from two Prime processes", async () => {
	const dir = mkdtempSync(join(getAgentDir(), "sdk-config-"));
	const path = join(dir, "claude-sdk.json");
	writeFileSync(path, JSON.stringify({ enabled: true, kept: 17 }));
	const worker = new URL("./helpers/claude-sdk-settings-writer.ts", import.meta.url);
	const writers = [
		["maxBudgetUsd", "0.5"],
		["debugLogging", "true"],
	].map((args) => {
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
	});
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
