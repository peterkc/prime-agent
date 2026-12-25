import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { ResolvedPaths } from "../src/core/package-manager.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { ConfigSelectorComponent } from "../src/modes/interactive/components/config-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("config selector search", () => {
	let tempDir: string;

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
		tempDir = mkdtempSync(join(tmpdir(), "pi-config-selector-"));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("shows the selected settings file for each scope", () => {
		const global = join(tempDir, "global.json");
		const project = join(tempDir, "custom-project");
		vi.stubEnv("PI_AGENT_SETTINGS_FILE", global);
		vi.stubEnv("PI_AGENT_PROJECT_DIR", project);
		const paths: ResolvedPaths = {
			extensions: [
				{
					path: join(project, "extensions", "fixture.ts"),
					enabled: true,
					metadata: { source: "auto", scope: "project", origin: "top-level" },
				},
			],
			skills: [],
			prompts: [],
			themes: [],
		};
		const selector = new ConfigSelectorComponent(
			{ global: paths, project: paths },
			SettingsManager.fromStorage(new InMemorySettingsStorage(), { projectTrusted: true }),
			tempDir,
			join(tempDir, "agent"),
			() => {},
			() => {},
			() => {},
		);
		const render = () => stripAnsi(selector.render(240).join("\n"));
		expect(render()).toContain(global);
		selector.getResourceList().handleInput("\t");
		expect(render()).toContain(join(project, "settings.json"));
		expect(render()).toContain(`Project (${project.replace(/\\/g, "/")}/)`);
	});

	it("keeps user overrides and offers no project scope at HOME", async () => {
		const home = realpathSync(tempDir);
		const agentDir = join(home, "agent");
		const main = join(home, CONFIG_DIR_NAME, "settings.json");
		mkdirSync(dirname(main), { recursive: true });
		writeFileSync(main, "{}");
		vi.stubEnv("HOME", home);
		vi.stubEnv("PI_AGENT_PROJECT_DIR", undefined);
		const settingsManager = SettingsManager.create(home, agentDir);
		const paths: ResolvedPaths = {
			extensions: [
				{
					path: join(agentDir, "extensions", "fixture.ts"),
					enabled: true,
					metadata: { source: "auto", scope: "user", origin: "top-level", baseDir: agentDir },
				},
			],
			skills: [],
			prompts: [],
			themes: [],
		};

		// An ancestor .agents skill is project scoped, and HOME has nowhere to save its override.
		const agents = join(home, ".agents");
		const projectPaths: ResolvedPaths = {
			extensions: [],
			skills: [
				{
					path: join(agents, "skills", "fixture", "SKILL.md"),
					enabled: true,
					metadata: { source: "auto", scope: "project", origin: "top-level", baseDir: agents },
				},
			],
			prompts: [],
			themes: [],
		};
		for (const writeScope of ["global", "project"] as const) {
			const selector = new ConfigSelectorComponent(
				{ global: projectPaths, project: projectPaths },
				settingsManager,
				home,
				agentDir,
				() => {},
				() => {},
				() => {},
				undefined,
				writeScope,
			);
			const shown = selector.render(240);
			selector.getResourceList().handleInput("\t");
			expect(() => selector.getResourceList().handleInput(" ")).not.toThrow();
			expect(selector.render(240)).toEqual(shown);
		}
		await settingsManager.flush();
		expect(settingsManager.drainErrors()).toEqual([]);
		expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
		expect(readFileSync(main, "utf8")).toBe("{}");

		for (const writeScope of ["global", "project"] as const) {
			const selector = new ConfigSelectorComponent(
				{ global: paths, project: paths },
				settingsManager,
				home,
				agentDir,
				() => {},
				() => {},
				() => {},
				undefined,
				writeScope,
			);
			selector.getResourceList().handleInput("\t");
			expect(stripAnsi(selector.render(240).join("\n"))).not.toContain(dirname(main));
			selector.getResourceList().handleInput(" ");
		}
		await settingsManager.flush();

		expect(settingsManager.drainErrors()).toEqual([]);
		expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toContain("extensions/fixture.ts");
		expect(readFileSync(main, "utf8")).toBe("{}");
	});

	it("keeps the selection when a cursor key leaves the query unchanged", () => {
		const packageRoot = join(tempDir, "pkg");
		const resolvedPaths: ResolvedPaths = {
			extensions: ["tool-a.ts", "tool-b.ts", "other.ts"].map((name) => ({
				path: join(packageRoot, "extensions", name),
				enabled: true,
				metadata: { source: "npm:pi-tools", scope: "user", origin: "package", baseDir: packageRoot },
			})),
			skills: [],
			prompts: [],
			themes: [],
		};
		const selector = new ConfigSelectorComponent(
			{ global: resolvedPaths, project: resolvedPaths },
			SettingsManager.fromStorage(new InMemorySettingsStorage(), { projectTrusted: true }),
			tempDir,
			join(tempDir, "agent"),
			() => {},
			() => {},
			() => {},
		);
		const list = selector.getResourceList();
		const selectedRow = () =>
			stripAnsi(list.render(120).join("\n"))
				.split("\n")
				.find((line) => line.startsWith(">") && line.includes(".ts"));

		for (const char of "tool") list.handleInput(char);
		list.handleInput("\x1b[B");
		expect(selectedRow()).toContain("tool-b");
		list.handleInput("\x1b[D"); // Left
		list.handleInput("\x1b[H"); // Home

		expect(selectedRow()).toContain("tool-b");
	});
});
