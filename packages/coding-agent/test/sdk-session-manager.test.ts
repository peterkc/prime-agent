import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";

describe("createAgentSession session manager defaults", () => {
	let tempDir: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-sdk-session-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cwd = join(tempDir, "project");
		agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps default persisted sessions in the product home when agentDir changes", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
		});

		const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
		const expectedSessionDir = join(process.env.PI_AGENT_HOME!, "sessions", safePath);
		expect(existsSync(join(agentDir, "sessions"))).toBe(false);
		const sessionDir = session.sessionManager.getSessionDir();
		const sessionFile = session.sessionManager.getSessionFile();

		expect(sessionDir).toBe(expectedSessionDir);
		expect(sessionFile?.startsWith(`${expectedSessionDir}/`)).toBe(true);

		session.dispose();
	});

	describe.each(["default", "saved session"] as const)("the %s names an extension model", (source) => {
		it.each([
			["is signed in", "named"],
			["is not signed in", "other"],
			["fails its check", "other"],
		] as const)("a provider that %s opens the %s model while a refresh is pending", async (auth, expected) => {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pending: Promise<unknown>[] = [];
			const modelRuntime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } }),
				modelsPath: null,
				allowModelNetwork: false,
			});
			const { provider } = fauxProvider({ provider: "extension" });
			const named = provider.getModels()[0]!;
			let checks = 0;
			provider.auth.apiKey!.check = async () => {
				// One refresh checks the provider twice: for its models and for its auth. Hold both.
				if (checks++ < 2) {
					started.resolve();
					await release.promise;
				}
				if (auth === "fails its check") throw new Error("fixture auth failed");
				return auth === "is signed in" ? { type: "api_key", source: "fixture" } : undefined;
			};
			const refresh = modelRuntime.refresh.bind(modelRuntime);
			vi.spyOn(modelRuntime, "refresh").mockImplementation((options) => {
				const pass = refresh(options);
				pending.push(pass);
				return pass;
			});
			modelRuntime.registerNativeProvider(provider);
			await started.promise;
			expect(modelRuntime.hasConfiguredAuth("extension")).toBe(false);
			const sessionManager = SessionManager.inMemory(cwd);
			if (source === "saved session") {
				sessionManager.appendModelChange("extension", named.id);
				sessionManager.appendMessage({ role: "user", content: "earlier prompt", timestamp: 0 });
			}
			const settings = source === "default" ? { defaultProvider: "extension", defaultModel: named.id } : {};
			try {
				const { session, modelFallbackMessage } = await createAgentSession({
					cwd,
					agentDir,
					modelRuntime,
					sessionManager,
					settingsManager: SettingsManager.inMemory(settings),
				});
				try {
					expect(await Promise.race([pending[0], "pending"])).toBe("pending");
					expect(session.model?.provider).toBe(expected === "named" ? "extension" : "anthropic");
					if (source === "saved session" && expected === "other")
						expect(modelFallbackMessage).toContain(`Could not restore model extension/${named.id}`);
					else expect(modelFallbackMessage).toBeUndefined();
				} finally {
					session.dispose();
				}
			} finally {
				release.resolve();
				await Promise.allSettled(pending);
			}
		});
	});

	it("honors a flat session directory override without moving the agent folder", async () => {
		const sessions = join(tempDir, "override");
		vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", sessions);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-6")!,
		});
		try {
			expect(session.sessionManager.getSessionDir()).toBe(sessions);
			expect(existsSync(join(agentDir, "sessions"))).toBe(false);
		} finally {
			session.dispose();
		}
	});

	it.each(["yes", "no"] as const)("final SDK trust %s controls the session directory", async (decision) => {
		const local = join(cwd, ".prime", "agent");
		mkdirSync(local, { recursive: true });
		const target = join(cwd, "project-sessions");
		writeFileSync(join(local, "settings.json"), JSON.stringify({ sessionDir: target }));
		mkdirSync(join(agentDir, "extensions"));
		writeFileSync(
			join(agentDir, "extensions", "trust.ts"),
			`export default (pi) => pi.on("project_trust", () => ({trusted: ${JSON.stringify(decision)}}));`,
		);
		new ProjectTrustStore(agentDir).set(cwd, decision === "no");
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-6")!,
		});
		try {
			const selected = session.sessionManager.getSessionDir();
			if (decision === "yes") expect(selected).toBe(target);
			else expect(selected).toContain(`${join(process.env.PI_AGENT_HOME!, "sessions")}/`);
		} finally {
			session.dispose();
		}
	});

	it.each([true, false])(
		"a supplied loader still leaves SDK settings subject to saved trust (%s)",
		async (trusted) => {
			const local = join(cwd, ".prime", "agent");
			mkdirSync(local, { recursive: true });
			const target = join(cwd, "project-sessions");
			writeFileSync(
				join(local, "settings.json"),
				JSON.stringify({ defaultModel: "project-model", sessionDir: target }),
			);
			new ProjectTrustStore(agentDir).set(cwd, trusted);
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
			});
			await resourceLoader.reload();
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				resourceLoader,
				model: getModel("anthropic", "claude-sonnet-4-6")!,
			});
			try {
				expect(session.settingsManager.getDefaultModel()).toBe(trusted ? "project-model" : undefined);
				if (trusted) expect(session.sessionManager.getSessionDir()).toBe(target);
				else
					expect(session.sessionManager.getSessionDir()).toContain(
						`${join(process.env.PI_AGENT_HOME!, "sessions")}/`,
					);
			} finally {
				session.dispose();
			}
		},
	);

	it("trust and settings resolve a relative project folder from the same symlinked cwd", async () => {
		const container = join(tempDir, "alias");
		const linkedCwd = join(container, "link");
		const selectedProject = join(container, "local-resources");
		mkdirSync(selectedProject, { recursive: true });
		symlinkSync(cwd, linkedCwd, "junction");
		writeFileSync(join(tempDir, "local-resources"), "not the selected folder");
		const sessionDir = join(tempDir, "trusted-sessions");
		writeFileSync(join(selectedProject, "settings.json"), JSON.stringify({ sessionDir }));
		new ProjectTrustStore(agentDir).set(cwd, true);
		vi.stubEnv("PI_AGENT_PROJECT_DIR", "../local-resources");
		const { session } = await createAgentSession({
			cwd: linkedCwd,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-6")!,
		});
		try {
			expect(session.sessionManager.getSessionDir()).toBe(sessionDir);
		} finally {
			session.dispose();
		}
	});

	it("keeps an explicit sessionManager override", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			sessionManager,
		});

		expect(session.sessionManager).toBe(sessionManager);
		expect(session.sessionManager.isPersisted()).toBe(false);

		session.dispose();
	});

	it("derives cwd from an explicit sessionManager when cwd is omitted", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const sessionCwd = join(tempDir, "session-project");
		mkdirSync(sessionCwd, { recursive: true });
		const sessionManager = SessionManager.inMemory(sessionCwd);
		const { session } = await createAgentSession({
			agentDir,
			model: model!,
			sessionManager,
		});

		expect(session.sessionManager).toBe(sessionManager);
		expect(session.systemPrompt).toContain(`<cwd>\n${sessionCwd}\n</cwd>`);

		const bashTool = session.agent.state.tools.find((tool) => tool.name === "bash");
		expect(bashTool).toBeTruthy();
		const result = await bashTool!.execute("test", { command: "pwd" });
		const output = result.content
			.filter((item): item is { type: "text"; text: string } => item.type === "text")
			.map((item) => item.text)
			.join("");

		expect(realpathSync(output.trim())).toBe(realpathSync(sessionCwd));

		session.dispose();
	});

	it("exposes current session state to the built-in bash tool", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			thinkingLevel: "high",
		});
		expect(session.sessionFile).toBeTruthy();
		expect(session.systemPrompt).toContain(
			"You can inspect PI_* environment variables for current model and session details.",
		);

		const bashTool = session.agent.state.tools.find((tool) => tool.name === "bash");
		expect(bashTool).toBeTruthy();
		const result = await bashTool!.execute("test", {
			command: `printf '%s\\n' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_PROVIDER" "$PI_MODEL" "$PI_REASONING_LEVEL"`,
		});
		const output = result.content
			.filter((item): item is { type: "text"; text: string } => item.type === "text")
			.map((item) => item.text)
			.join("");

		expect(output.trim().split("\n")).toEqual([
			session.sessionId,
			session.sessionFile,
			model!.provider,
			model!.id,
			session.thinkingLevel,
		]);

		session.dispose();
	});
});
