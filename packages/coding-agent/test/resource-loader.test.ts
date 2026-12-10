import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createJiti } from "jiti/static";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { resolveAliases } from "../src/core/extensions/loader.js";
import { ExtensionRunner } from "../src/core/extensions/runner.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";

describe("DefaultResourceLoader", () => {
	let tempDir: string;
	let agentDir: string;
	let cwd: string;
	let previousSerperApiKey: string | undefined;

	beforeEach(() => {
		tempDir = join(tmpdir(), `rl-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		cwd = join(tempDir, "project");
		previousSerperApiKey = process.env.SERPER_API_KEY;
		delete process.env.SERPER_API_KEY;
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		if (previousSerperApiKey === undefined) {
			delete process.env.SERPER_API_KEY;
		} else {
			process.env.SERPER_API_KEY = previousSerperApiKey;
		}
		rmSync(tempDir, { recursive: true, force: true });
	});

	describe("resource precedence", () => {
		it("should prefer project resources over user on name collisions", async () => {
			const userPromptsDir = join(agentDir, "prompts");
			const projectPromptsDir = join(cwd, ".prime", "agent", "prompts");
			mkdirSync(userPromptsDir, { recursive: true });
			mkdirSync(projectPromptsDir, { recursive: true });
			const userPromptPath = join(userPromptsDir, "commit.md");
			const projectPromptPath = join(projectPromptsDir, "commit.md");
			writeFileSync(userPromptPath, "User prompt");
			writeFileSync(projectPromptPath, "Project prompt");

			const userSkillDir = join(agentDir, "skills", "collision-skill");
			const projectSkillDir = join(cwd, ".prime", "agent", "skills", "collision-skill");
			mkdirSync(userSkillDir, { recursive: true });
			mkdirSync(projectSkillDir, { recursive: true });
			const userSkillPath = join(userSkillDir, "SKILL.md");
			const projectSkillPath = join(projectSkillDir, "SKILL.md");
			writeFileSync(
				userSkillPath,
				`---
name: collision-skill
description: user
---
User skill`,
			);
			writeFileSync(
				projectSkillPath,
				`---
name: collision-skill
description: project
---
Project skill`,
			);

			const baseTheme = JSON.parse(
				readFileSync(join(process.cwd(), "src", "modes", "interactive", "theme", "dark.json"), "utf-8"),
			) as { name: string; vars?: Record<string, string> };
			baseTheme.name = "collision-theme";
			const userThemePath = join(agentDir, "themes", "collision.json");
			const projectThemePath = join(cwd, ".prime", "agent", "themes", "collision.json");
			mkdirSync(join(agentDir, "themes"), { recursive: true });
			mkdirSync(join(cwd, ".prime", "agent", "themes"), { recursive: true });
			writeFileSync(userThemePath, JSON.stringify(baseTheme, null, 2));
			if (baseTheme.vars) {
				baseTheme.vars.accent = "#ff00ff";
			}
			writeFileSync(projectThemePath, JSON.stringify(baseTheme, null, 2));

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const prompt = loader.getPrompts().prompts.find((p) => p.name === "commit");
			expect(prompt?.filePath).toBe(projectPromptPath);

			const skill = loader.getSkills().skills.find((s) => s.name === "collision-skill");
			expect(skill?.filePath).toBe(projectSkillPath);

			const theme = loader.getThemes().themes.find((t) => t.name === "collision-theme");
			expect(theme?.sourcePath).toBe(projectThemePath);
		});

		it("should load symlinked user and project extensions once", async () => {
			const sharedExtDir = join(tempDir, "shared-extensions");
			mkdirSync(sharedExtDir, { recursive: true });
			writeFileSync(
				join(sharedExtDir, "shared.ts"),
				`export default function(pi) {
	pi.registerCommand("shared", {
		description: "shared command",
		handler: async () => {},
	});
}`,
			);

			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(cwd, ".prime", "agent"), { recursive: true });
			symlinkSync(sharedExtDir, join(agentDir, "extensions"), "dir");
			symlinkSync(sharedExtDir, join(cwd, ".prime", "agent", "extensions"), "dir");

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const extensionsResult = loader.getExtensions();
			expect(extensionsResult.extensions).toHaveLength(1);
			expect(extensionsResult.errors).toEqual([]);

			// mergePaths processes project paths before user paths, so the project
			// alias is the canonical survivor.
			expect(extensionsResult.extensions[0].path).toBe(join(cwd, ".prime", "agent", "extensions", "shared.ts"));
		});

		it("should let a project skill override the bundled websearch skill", async () => {
			const projectSkillDir = join(cwd, ".prime", "agent", "skills", "websearch");
			mkdirSync(projectSkillDir, { recursive: true });
			writeFileSync(
				join(projectSkillDir, "SKILL.md"),
				`---
name: websearch
description: Project-specific web search override.
---
Project override.`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const { skills, diagnostics } = loader.getSkills();
			const websearch = skills.find((s) => s.name === "websearch");
			expect(websearch).toBeDefined();
			expect(websearch?.filePath).toBe(join(projectSkillDir, "SKILL.md"));
			expect(websearch?.kind).toBe("markdown");
			expect(diagnostics.some((d) => d.type === "collision" && d.collision?.name === "websearch")).toBe(true);
		});
	});

	it.each([
		{ name: "dist loader", mode: "dist", siblingDir: "dist" },
		{ name: "src loader with built siblings", mode: "src", siblingDir: "dist" },
		{ name: "src loader without built siblings", mode: "src", siblingDir: "src" },
	])("#181 resolves workspace aliases in $name", async ({ mode, siblingDir }) => {
		const entries = {
			"pi-coding-agent": "coding-agent",
			"pi-agent-core": "agent",
			"pi-tui": "tui",
			"pi-ai": "ai",
			"pi-ai/oauth": "ai",
			...(mode === "src" ? { "pi-ai/mcp": "ai" } : {}),
		};
		for (const [specifier, pkg] of Object.entries(entries)) {
			const name = specifier.split("/")[1] ?? "index";
			for (const dir of siblingDir === "src" ? ["src"] : ["src", "dist"]) {
				const entry = join(tempDir, pkg, dir, `${name}.${dir === "src" ? "ts" : "js"}`);
				mkdirSync(dirname(entry), { recursive: true });
				writeFileSync(
					entry,
					`export const value = ${JSON.stringify(`${specifier}:${dir}`)};
export const providers = new Map();
export class Container {}`,
				);
			}
		}
		writeFileSync(join(tempDir, "package.json"), '{"type":"module"}');
		const filename = mode === "src" ? "loader.ts" : "loader.js";
		const loaderPath = join(tempDir, "coding-agent", mode, "core", "extensions", filename);
		const extension = join(tempDir, "extension.ts");
		const jiti = createJiti(loaderPath, { alias: resolveAliases(loaderPath), moduleCache: false });
		const require = createRequire(import.meta.url);
		for (const scope of ["@earendil-works", "@mariozechner"]) {
			const specifiers = Object.keys(entries).filter(
				(specifier) => specifier !== "pi-ai/mcp" || scope === "@earendil-works",
			);
			const imports = specifiers.map(
				(specifier, index) => `import { value as v${index} } from "${scope}/${specifier}";`,
			);
			const values = specifiers.map((_, index) => `v${index}`);
			writeFileSync(
				extension,
				`${imports.join("\n")}
import { providers } from "${scope}/pi-ai/oauth";
import { Container } from "${scope}/pi-tui";
providers.set(${JSON.stringify(scope)}, "review-181");
export default { values: [${values.join(",")}], container: new Container() };`,
			);
			const loaded = await jiti.import<{ values: string[]; container: object }>(extension, { default: true });
			expect(loaded.values).toEqual(
				specifiers.map((specifier) => `${specifier}:${specifier === "pi-coding-agent" ? mode : siblingDir}`),
			);
			if (siblingDir === "dist") {
				const hostOauth: { providers: Map<string, string> } = require(join(tempDir, "ai", "dist", "oauth.js"));
				const hostTui: { Container: new () => object } = require(join(tempDir, "tui", "dist", "index.js"));
				expect(hostOauth.providers.get(scope)).toBe("review-181");
				expect(loaded.container).toBeInstanceOf(hostTui.Container);
			}
		}
		writeFileSync(extension, 'import { missing } from "@earendil-works/pi-unknown-181"; export default missing;');
		await expect(jiti.import(extension, { default: true })).rejects.toThrow(
			"Cannot find module '@earendil-works/pi-unknown-181'",
		);
	});

	it.each(["@earendil-works", "@mariozechner"])(
		"#181 loads runtime workspace imports from %s and reloads",
		async (scope) => {
			const extensionPath = join(tempDir, "workspace.ts");
			// The alias fixture above exercises the coding-agent runtime entry without starting its full module graph.
			const source = `
import type { ExtensionAPI } from "${scope}/pi-coding-agent";
import { Type } from "${scope}/pi-ai";
import { Agent } from "${scope}/pi-agent-core";
import { visibleWidth } from "${scope}/pi-tui";
import { getOAuthProvider } from "${scope}/pi-ai/oauth";
export default function(pi: ExtensionAPI) {
  const description = [Type.String().type, typeof Agent, visibleWidth("abc"), getOAuthProvider("openai-codex")?.id].join(":");
  pi.registerCommand("workspace", { description, handler: async () => {} });
}`;
			writeFileSync(extensionPath, source);
			const loader = new DefaultResourceLoader({ cwd, agentDir, additionalExtensionPaths: [extensionPath] });
			await loader.reload();
			const result = loader.getExtensions();
			expect(result.errors).toEqual([]);
			expect(result.extensions).toHaveLength(1);
			expect(result.extensions[0].commands.get("workspace")?.description).toBe("string:function:3:openai-codex");

			writeFileSync(extensionPath, source.replace('"abc"', '"abcd"'));
			await loader.reload();
			const reloaded = loader.getExtensions();
			expect(reloaded.errors).toEqual([]);
			expect(reloaded.extensions).toHaveLength(1);
			expect(reloaded.extensions[0].commands.get("workspace")?.description).toBe("string:function:4:openai-codex");
		},
	);

	it("#181 reports an unknown workspace alias and still loads the next extension", async () => {
		const unknown = join(tempDir, "unknown.ts");
		const valid = join(tempDir, "valid.ts");
		writeFileSync(
			unknown,
			'import { missing } from "@earendil-works/pi-unknown-181"; export default function() { return missing; }',
		);
		writeFileSync(valid, 'export default function(pi) { pi.registerCommand("valid", { handler: async () => {} }); }');
		const loader = new DefaultResourceLoader({ cwd, agentDir, additionalExtensionPaths: [unknown, valid] });
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		expect(errors).toEqual([
			{ path: unknown, error: expect.stringContaining("Cannot find module '@earendil-works/pi-unknown-181'") },
		]);
		expect(extensions.map((extension) => [extension.path, [...extension.commands.keys()]])).toEqual([
			[valid, ["valid"]],
		]);
	});

	describe("extension conflict detection", () => {
		it("should keep both extensions loaded when command names collide", async () => {
			const userExtDir = join(agentDir, "extensions");
			const projectExtDir = join(cwd, ".prime", "agent", "extensions");
			mkdirSync(userExtDir, { recursive: true });
			mkdirSync(projectExtDir, { recursive: true });

			writeFileSync(
				join(projectExtDir, "project.ts"),
				`export default function(pi) {
	pi.registerCommand("deploy", {
		description: "project deploy",
		handler: async () => {},
	});
	pi.registerCommand("project-only", {
		description: "project only",
		handler: async () => {},
	});
}`,
			);

			writeFileSync(
				join(userExtDir, "user.ts"),
				`export default function(pi) {
	pi.registerCommand("deploy", {
		description: "user deploy",
		handler: async () => {},
	});
	pi.registerCommand("user-only", {
		description: "user only",
		handler: async () => {},
	});
}`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const extensionsResult = loader.getExtensions();
			expect(extensionsResult.extensions).toHaveLength(2);
			expect(extensionsResult.errors.some((e) => e.error.includes('Command "/deploy" conflicts'))).toBe(false);

			const sessionManager = SessionManager.inMemory();
			const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
			const modelRegistry = ModelRegistry.create(authStorage);
			const runner = new ExtensionRunner(
				extensionsResult.extensions,
				extensionsResult.runtime,
				cwd,
				sessionManager,
				modelRegistry,
			);

			expect(runner.getCommand("deploy:1")?.description).toBe("project deploy");
			expect(runner.getCommand("deploy:2")?.description).toBe("user deploy");
			expect(runner.getCommand("project-only")?.description).toBe("project only");
			expect(runner.getCommand("user-only")?.description).toBe("user only");

			const commands = runner.getRegisteredCommands();
			expect(commands.map((command) => command.invocationName)).toEqual([
				"deploy:1",
				"project-only",
				"deploy:2",
				"user-only",
			]);
		});

		it("should detect tool conflicts between extensions", async () => {
			const ext1Dir = join(agentDir, "extensions", "ext1");
			const ext2Dir = join(agentDir, "extensions", "ext2");
			mkdirSync(ext1Dir, { recursive: true });
			mkdirSync(ext2Dir, { recursive: true });

			writeFileSync(
				join(ext1Dir, "index.ts"),
				`
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi: ExtensionAPI) {
  pi.registerTool({
    name: "duplicate-tool",
    description: "First",
    parameters: Type.Object({}),
    execute: async () => ({ result: "1" }),
  });
}`,
			);

			writeFileSync(
				join(ext2Dir, "index.ts"),
				`
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi: ExtensionAPI) {
  pi.registerTool({
    name: "duplicate-tool",
    description: "Second",
    parameters: Type.Object({}),
    execute: async () => ({ result: "2" }),
  });
}`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const { errors } = loader.getExtensions();
			expect(errors.some((e) => e.error.includes("duplicate-tool") && e.error.includes("conflicts"))).toBe(true);
		});

		it("should prefer explicit CLI extensions over discovered extensions when commands and tools conflict", async () => {
			const globalExtDir = join(agentDir, "extensions");
			mkdirSync(globalExtDir, { recursive: true });
			const explicitExtPath = join(tempDir, "explicit-extension.ts");

			writeFileSync(
				join(globalExtDir, "global.ts"),
				`
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi: ExtensionAPI) {
  pi.registerTool({
    name: "duplicate-tool",
    description: "global tool",
    parameters: Type.Object({}),
    execute: async () => ({ result: "global" }),
  });
  pi.registerCommand("deploy", {
    description: "global command",
    handler: async () => {},
  });
}`,
			);

			writeFileSync(
				explicitExtPath,
				`
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi: ExtensionAPI) {
  pi.registerTool({
    name: "duplicate-tool",
    description: "explicit tool",
    parameters: Type.Object({}),
    execute: async () => ({ result: "explicit" }),
  });
  pi.registerCommand("deploy", {
    description: "explicit command",
    handler: async () => {},
  });
}`,
			);

			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				additionalExtensionPaths: [explicitExtPath],
			});
			await loader.reload();

			const extensionsResult = loader.getExtensions();
			expect(extensionsResult.extensions[0]?.path).toBe(explicitExtPath);

			const sessionManager = SessionManager.inMemory();
			const authStorage = AuthStorage.create(join(tempDir, "auth-explicit.json"));
			const modelRegistry = ModelRegistry.create(authStorage);
			const runner = new ExtensionRunner(
				extensionsResult.extensions,
				extensionsResult.runtime,
				cwd,
				sessionManager,
				modelRegistry,
			);

			expect(runner.getCommand("deploy:1")?.description).toBe("explicit command");
			expect(runner.getCommand("deploy:2")?.description).toBe("global command");
			expect(runner.getToolDefinition("duplicate-tool")?.description).toBe("explicit tool");
		});
	});
});

describe("settings reload regressions", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `rl-settings-reload-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(join(agentDir, "prompts"), { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function inMemoryLoaderSettings() {
		return SettingsManager.inMemory({
			defaultThinkingLevel: "high",
			images: { autoResize: false },
			compaction: { enabled: false },
		});
	}

	it("#2753: applies updated top-level prompt settings on reload after startup", async () => {
		writeFileSync(join(agentDir, "prompts", "test.md"), "Echo test prompt\n");
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
		});
		await loader.reload();
		expect(loader.getPrompts().prompts.map((prompt) => prompt.name)).toContain("test");

		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ prompts: ["-prompts/test.md"] }, null, 2)}\n`);
		await loader.reload();

		expect(settingsManager.getGlobalSettings().prompts).toEqual(["-prompts/test.md"]);
		expect(loader.getPrompts().prompts.map((prompt) => prompt.name)).not.toContain("test");
	});

	it.each([
		{
			name: "a direct settings reload",
			reload: async (settingsManager: SettingsManager) => {
				await settingsManager.reload();
			},
		},
		{
			name: "a resource loader reload",
			reload: async (settingsManager: SettingsManager, cwd: string, dir: string) => {
				await new DefaultResourceLoader({
					cwd,
					agentDir: dir,
					settingsManager,
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				}).reload();
			},
		},
		{
			name: "an unrelated setter, flush, and reload",
			reload: async (settingsManager: SettingsManager) => {
				settingsManager.setTheme("dark");
				await settingsManager.flush();
				await settingsManager.reload();
			},
		},
	])("#3616: in-memory settings survive $name", async ({ reload }) => {
		const settingsManager = inMemoryLoaderSettings();

		await reload(settingsManager, tempDir, agentDir);

		expect(settingsManager.getDefaultThinkingLevel()).toBe("high");
		expect(settingsManager.getImageAutoResize()).toBe(false);
		expect(settingsManager.getCompactionEnabled()).toBe(false);
		expect(settingsManager.getGlobalSettings()).toMatchObject({
			defaultThinkingLevel: "high",
			images: { autoResize: false },
			compaction: { enabled: false },
		});
	});
});
