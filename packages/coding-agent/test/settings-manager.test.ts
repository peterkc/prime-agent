import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.js";

describe("SettingsManager", () => {
	const testDir = mkdtempSync(join(tmpdir(), "prime-settings-test-"));
	const agentDir = join(testDir, "agent");
	const projectDir = join(testDir, "project");
	const globalPath = join(agentDir, "settings.json");
	const projectPath = join(projectDir, ".prime", "agent", "settings.json");

	beforeEach(() => {
		if (existsSync(testDir)) rmSync(testDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".prime", "agent"), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(testDir)) rmSync(testDir, { recursive: true });
	});

	const writeSettings = (path: string, value: unknown): void => writeFileSync(path, JSON.stringify(value));
	const readSettings = (path: string): Record<string, unknown> =>
		JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;

	it.each(["false", "true", 1])("session-model save-model policy accepts only boolean true: %s", (value) => {
		writeSettings(globalPath, { saveModelChangesAsDefault: value });
		expect(SettingsManager.create(projectDir, agentDir).getSaveModelChangesAsDefault()).toBe(false);
	});

	it("save-model default policy is global-only, defaults off and persists toggles", async () => {
		writeSettings(projectPath, { saveModelChangesAsDefault: true });
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getSaveModelChangesAsDefault()).toBe(false);
		manager.setSaveModelChangesAsDefault(true);
		await manager.flush();
		expect(readSettings(globalPath).saveModelChangesAsDefault).toBe(true);
		expect(SettingsManager.create(projectDir, agentDir).getSaveModelChangesAsDefault()).toBe(true);
		manager.setSaveModelChangesAsDefault(false);
		await manager.flush();
		expect(SettingsManager.create(projectDir, agentDir).getSaveModelChangesAsDefault()).toBe(false);
		writeSettings(globalPath, { saveModelChangesAsDefault: false, defaultProvider: "other", defaultModel: "other" });
		manager.recordModelUse("provider", "model");
		await manager.flush();
		expect(readSettings(globalPath)).toEqual({
			saveModelChangesAsDefault: false,
			defaultProvider: "other",
			defaultModel: "other",
			recentModels: ["provider/model"],
		});
		writeSettings(globalPath, { saveModelChangesAsDefault: true });
		await manager.reload();
		expect(manager.getSaveModelChangesAsDefault()).toBe(true);
	});

	it.each([
		["default", {}, true],
		["off", { agentMessageCanWait: false }, false],
		["invalid string", { agentMessageCanWait: "off" }, false],
		["invalid number", { agentMessageCanWait: 1 }, false],
	] as const)("can-wait switch global policy: %s", async (_name, global, expected) => {
		writeSettings(globalPath, global);
		writeSettings(projectPath, { agentMessageCanWait: !expected });
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getAgentMessageCanWait()).toBe(expected);
			expect(manager.getAgentMessageCanWait()).toBe(expected);
			expect(warning.mock.calls).toEqual(
				_name.startsWith("invalid") ? [["Warning: agentMessageCanWait is not a boolean; treating it as off."]] : [],
			);
		} finally {
			warning.mockRestore();
		}
	});

	it.each([
		["defaults invalid maxChars", { maxChars: "6144" }, 6144],
		["clamps maxChars above the host cap", { maxChars: 100_000 }, 65_536],
		["rejects non-array sessions", { sessions: "fixture-session" }, undefined],
	])("ipython spill %s", (_case, trial, expected) => {
		writeSettings(globalPath, { ipythonOutputSpill: { enabled: true, ...trial } });
		expect(SettingsManager.create(projectDir, agentDir).getIpythonOutputSpillCap(() => "fixture-session")).toBe(
			expected,
		);
	});

	it("can-wait switch stays off when a later settings edit cannot be parsed", async () => {
		writeSettings(globalPath, { agentMessageCanWait: false });
		const manager = SettingsManager.create(projectDir, agentDir);
		writeFileSync(globalPath, "{ broken");
		await manager.reload();
		expect(manager.getAgentMessageCanWait()).toBe(false);
	});

	it("notification settings default on, reject non-booleans, and persist independently", async () => {
		writeSettings(globalPath, { terminal: { notifyOnCompletion: "off", notifyOnError: 0, notifyOnInput: false } });
		writeSettings(projectPath, { terminal: { notifyOnCompletion: false } });
		const manager = SettingsManager.create(projectDir, agentDir);
		expect([manager.getNotifyOnCompletion(), manager.getNotifyOnError(), manager.getNotifyOnInput()]).toEqual([
			false,
			true,
			false,
		]);
		manager.setNotifyOnCompletion(true);
		manager.setNotifyOnError(false);
		manager.setNotifyOnInput(true);
		await manager.flush();
		expect(readSettings(globalPath).terminal).toEqual({
			notifyOnCompletion: true,
			notifyOnError: false,
			notifyOnInput: true,
		});
		const defaults = SettingsManager.inMemory();
		expect([defaults.getNotifyOnCompletion(), defaults.getNotifyOnError(), defaults.getNotifyOnInput()]).toEqual([
			true,
			true,
			true,
		]);
	});

	it.each([
		["thinkingLevel", "unknown"],
		["thinkingLevel", 3],
		["summaryInstructions", false],
		["summaryInstructions", null],
	])("TM-36 invalid compaction.%s (%s) warns once and acts as absent", (key, value) => {
		writeSettings(globalPath, { compaction: { [key]: value } });
		const manager = SettingsManager.create(projectDir, agentDir);
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			for (let read = 0; read < 2; read++) {
				expect(manager.getCompactionThinkingLevel()).toBeUndefined();
				expect(manager.getCompactionSummaryInstructions()).toBeUndefined();
			}
			expect(warning.mock.calls).toEqual([[`Warning: compaction.${key} is invalid; ignoring it.`]]);
		} finally {
			warning.mockRestore();
		}
	});

	it.each(
		["enableBuiltinExtensions", "observationPack", "herdrAgentState"].flatMap((key) =>
			["false", 0, null, {}].map((value) => ({ key, value })),
		),
	)("TM-53: invalid $key=$value warns once and defaults on", ({ key, value }) => {
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const defaults = SettingsManager.inMemory();
			expect(defaults.getEnableBuiltinExtensions()).toBe(true);
			expect(defaults.getBundledExtensions()).toEqual({ observationPack: true, herdrAgentState: true });
			const bundled = {
				observationPack: false,
				herdrAgentState: false,
				...(key === "enableBuiltinExtensions" ? {} : { [key]: value }),
			};
			writeSettings(globalPath, {
				enableBuiltinExtensions: key === "enableBuiltinExtensions" ? value : false,
				bundledExtensions: bundled,
			});
			const manager = SettingsManager.create(projectDir, agentDir);
			for (let read = 0; read < 2; read++)
				expect([manager.getEnableBuiltinExtensions(), ...Object.values(manager.getBundledExtensions())]).toEqual(
					["enableBuiltinExtensions", "observationPack", "herdrAgentState"].map((field) => field === key),
				);
			expect(warning.mock.calls).toEqual([
				[
					`Warning: ${key === "enableBuiltinExtensions" ? key : `bundledExtensions.${key}`} is invalid; ignoring it.`,
				],
			]);
		} finally {
			warning.mockRestore();
		}
	});

	describe("on-disk settings file", () => {
		it("preserves keys it does not own, including ones written after load", async () => {
			writeSettings(globalPath, { theme: "dark", defaultModel: "claude-sonnet" });
			const manager = SettingsManager.create(projectDir, agentDir);

			// A second writer (another process, or the user's editor) adds keys after load.
			writeSettings(globalPath, {
				...readSettings(globalPath),
				enabledModels: ["claude-opus-4-5", "gpt-5.2-codex"],
				shellPath: "/bin/zsh",
				extensions: ["/path/to/extension.ts"],
				defaultThinkingLevel: "low",
			});

			manager.setDefaultThinkingLevel("high");
			manager.setTheme("light");
			await manager.flush();

			expect(readSettings(globalPath)).toEqual({
				theme: "light",
				defaultModel: "claude-sonnet",
				enabledModels: ["claude-opus-4-5", "gpt-5.2-codex"],
				shellPath: "/bin/zsh",
				extensions: ["/path/to/extension.ts"],
				// In-memory changes win for keys the manager owns.
				defaultThinkingLevel: "high",
			});
		});

		it("reloads rewritten settings from disk", async () => {
			writeSettings(globalPath, { theme: "dark", extensions: ["/before.ts"] });
			const manager = SettingsManager.create(projectDir, agentDir);

			writeSettings(globalPath, { theme: "light", extensions: ["/after.ts"], defaultModel: "claude-sonnet" });
			await manager.reload();

			expect(manager.getTheme()).toBe("light");
			expect(manager.getExtensionPaths()).toEqual(["/after.ts"]);
			expect(manager.getDefaultModel()).toBe("claude-sonnet");
		});

		// An unparsable file must never be clobbered: the user's settings would be lost.
		it.each<[string, string, (manager: SettingsManager) => void, string]>([
			["global", globalPath, (manager) => manager.setRlmMaxDepth(3), "Global settings not saved"],
			[
				"project",
				projectPath,
				(manager) => manager.setProjectPackages(["npm:test-pkg"]),
				"Project settings not saved",
			],
		])("keeps invalid %s settings on disk and reports the failed save", async (scope, path, mutate, message) => {
			const invalid = `{ invalid ${scope} json`;
			writeFileSync(path, invalid);

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.drainErrors().map((entry) => entry.scope)).toEqual([scope]);
			if (scope === "global") expect(() => manager.getCodemodeOpenAPI()).toThrow("settings failed to parse");
			else expect(manager.getCodemodeOpenAPI()).toEqual({ entries: undefined, directory: agentDir });
			expect(manager.drainErrors()).toEqual([]);

			mutate(manager);
			await manager.flush();

			const errors = manager.drainErrors();
			expect(errors).toHaveLength(1);
			expect(errors[0]?.scope).toBe(scope);
			expect(errors[0]?.error.message).toContain(message);
			expect(readFileSync(path, "utf-8")).toBe(invalid);
		});

		it("keeps the previously loaded values when a reload finds invalid JSON", async () => {
			writeSettings(globalPath, { theme: "dark" });
			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(globalPath, "{ invalid json");
			await manager.reload();

			expect(manager.getTheme()).toBe("dark");
			expect(() => manager.getCodemodeOpenAPI()).toThrow("settings failed to parse");
		});

		it("drains errors per scope", () => {
			writeFileSync(globalPath, "{ invalid global json");
			writeFileSync(projectPath, "{ invalid project json");
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.drainErrors("global").map((entry) => entry.scope)).toEqual(["global"]);
			expect(manager.drainErrors().map((entry) => entry.scope)).toEqual(["project"]);
		});

		it("creates the project settings directory only when project settings are written", async () => {
			writeSettings(globalPath, { theme: "dark" });
			rmSync(join(projectDir, ".prime", "agent"), { recursive: true });

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(existsSync(join(projectDir, ".prime", "agent"))).toBe(false);
			expect(manager.getTheme()).toBe("dark");

			manager.setProjectPackages([{ source: "npm:test-pkg" }]);
			await manager.flush();

			expect(existsSync(projectPath)).toBe(true);
		});
	});

	it.each([
		["unset", {}, {}, "off"],
		["global idle", { autoReload: "idle" }, { autoReload: "off" }, "idle"],
		["project only", {}, { autoReload: "idle" }, "off"],
		["invalid", { autoReload: true }, { autoReload: "idle" }, "off"],
	])("TM-12 autoReload scope: %s", async (_label, global, project, expected) => {
		writeSettings(globalPath, global);
		writeSettings(projectPath, project);
		const manager = SettingsManager.create(projectDir, agentDir);
		manager.applyOverrides({ autoReload: "idle" });
		expect(manager.getAutoReload()).toBe(expected);
		writeFileSync(globalPath, "{ malformed");
		await manager.reload();
		expect(manager.getAutoReload()).toBe("off");
	});

	describe("project vs global precedence", () => {
		it.each<[string, unknown, unknown, (manager: SettingsManager) => unknown, unknown]>([
			[
				"project sessionDir overrides global",
				{ sessionDir: "/global/sessions" },
				{ sessionDir: "./sessions" },
				(manager) => manager.getSessionDir(),
				"./sessions",
			],
			[
				"global sessionDir expands ~",
				{ sessionDir: "~/sessions" },
				{},
				(manager) => manager.getSessionDir(),
				join(homedir(), "sessions"),
			],
			[
				"mcpServers stay global-only",
				{ mcpServers: { shared: { type: "http", url: "https://global.shared/mcp" } } },
				{ mcpServers: { shared: { type: "http", url: "https://project.shared/mcp" } } },
				(manager) => manager.getGlobalMcpServers(),
				{ shared: { type: "http", url: "https://global.shared/mcp" } },
			],
			[
				"kernel idle shutdown stays global-only",
				{ kernelIdleShutdownMinutes: 30 },
				{ kernelIdleShutdownMinutes: 10 },
				(manager) => manager.getKernelIdleShutdownMinutes(),
				30,
			],
			[
				"invalid kernel idle shutdown stays off",
				{ kernelIdleShutdownMinutes: -1 },
				{ kernelIdleShutdownMinutes: 10 },
				(manager) => manager.getKernelIdleShutdownMinutes(),
				"off",
			],
			[
				"zero kernel idle shutdown stays off",
				{ kernelIdleShutdownMinutes: 0 },
				{ kernelIdleShutdownMinutes: 10 },
				(manager) => manager.getKernelIdleShutdownMinutes(),
				"off",
			],
			[
				"idle eviction stays global-only",
				{ idleEvictionMinutes: 60 },
				{ idleEvictionMinutes: 30 },
				(manager) => manager.getIdleEvictionMinutes(),
				60,
			],
			[
				"autonomous limits merge project over global, dropping invalid entries",
				{ autonomous: { maxContinuations: 10, maxTurns: 40 } },
				{ autonomous: { maxContinuations: "unlimited", maxTokens: "one million" } },
				(manager) => manager.getAutonomousLimits(),
				{
					maxContinuations: Number.MAX_SAFE_INTEGER,
					maxTurns: 40,
					maxTokens: undefined,
					timeoutMs: undefined,
				},
			],
		])("%s", (_label, global, project, read, expected) => {
			writeSettings(globalPath, global);
			writeSettings(projectPath, project);

			expect(read(SettingsManager.create(projectDir, agentDir))).toEqual(expected);
		});
	});

	describe("codemode OpenAPI source scope", () => {
		it.each(["global", "project-only", "ignored", "ignored[]", "runtime", "runtime-empty"])("D19 %s", (scope) => {
			const global = [{ name: "global", specFile: "global.json", baseUrl: "https://example.invalid" }];
			const project = [{ name: "project", specFile: "project.yaml", baseUrl: "https://example.invalid" }];
			writeSettings(globalPath, scope === "project-only" ? {} : { codemodeOpenAPI: global });
			writeSettings(projectPath, scope === "global" ? {} : { codemodeOpenAPI: scope.endsWith("[]") ? [] : project });
			const manager = SettingsManager.create(projectDir, agentDir);
			const override = scope === "runtime-empty" ? [] : project;
			if (scope.startsWith("runtime")) manager.applyOverrides({ codemodeOpenAPI: override });
			expect(manager.getCodemodeOpenAPI()).toEqual({
				entries: scope.startsWith("runtime") ? override : scope === "project-only" ? undefined : global,
				directory: scope.startsWith("runtime") ? undefined : agentDir,
			});
		});
	});

	// Telemetry may only ever be narrowed: no project file or runtime override can opt a user back in.
	describe("telemetry privacy controls", () => {
		it.each<[string, unknown, unknown, boolean]>([
			[
				"a global opt-out survives project opt-in",
				{ enabled: false, noticeShown: false },
				{ enabled: true, noticeShown: true },
				false,
			],
			["a project opt-out disables globally enabled telemetry", { enabled: true }, { enabled: false }, false],
			["both enabled keeps telemetry on", { enabled: true }, { enabled: true }, true],
		])("%s", (_label, global, project, expected) => {
			writeSettings(globalPath, { telemetry: global });
			writeSettings(projectPath, { telemetry: project });

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTelemetryEnabled()).toBe(expected);
			if (!expected) expect(manager.getTelemetryNoticeShown()).toBe(false);
		});

		it.each<[string, boolean, boolean, boolean]>([
			["further disable telemetry", true, false, false],
			["not re-enable a global opt-out", false, true, false],
		])("runtime overrides can %s", (_label, globalEnabled, overrideEnabled, expected) => {
			writeSettings(globalPath, { telemetry: { enabled: globalEnabled, noticeShown: true } });
			const manager = SettingsManager.create(projectDir, agentDir);

			manager.applyOverrides({ telemetry: { enabled: overrideEnabled, noticeShown: overrideEnabled } });

			expect(manager.getTelemetryEnabled()).toBe(expected);
		});
	});

	// Park bounds are clamped like the other wait bounds: one week per park at most,
	// and non-finite park settings fall back to the defaults.
	describe("provider park bounds", () => {
		it("clamps park bounds and falls back to defaults on invalid values", () => {
			const wait = SettingsManager.inMemory({
				retry: { provider: { waitForUsage: { maxPauseMs: 365 * 86_400_000, maxParks: 99 } } },
			}).getProviderWaitSettings();
			expect([wait.pauseUntilReset, wait.maxPauseMs, wait.maxParks]).toEqual([true, 7 * 86_400_000, 99]);
			const invalid = SettingsManager.inMemory({
				retry: { provider: { waitForUsage: { maxPauseMs: Number.NaN, maxParks: -1 } } },
			}).getProviderWaitSettings();
			expect([invalid.maxPauseMs, invalid.maxParks]).toEqual([86_400_000, 0]);
		});
	});
});
