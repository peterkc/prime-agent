import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AGENT_MESSAGE_SKILL_NAME, type AgentSessionMessageController } from "../src/core/agent-messages.js";
import { AGENT_OBSERVE_SKILL_NAME, type AgentObserveController } from "../src/core/agent-observe.js";
import type { AgentSession } from "../src/core/agent-session.js";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { AgentRlmHeartbeatController } from "../src/core/cron-jobs.js";
import type { ExtensionFactory } from "../src/core/extensions/types.js";
import { McpConnectionStore } from "../src/core/mcp/connection-store.js";
import { McpManager } from "../src/core/mcp/mcp-manager.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { digestReloadInputs } from "../src/core/reload-inputs.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { startSideQuestion } from "../src/core/side-question.js";
import { createSyntheticSourceInfo } from "../src/core/source-info.js";
import { createHarness } from "./suite/harness.js";
import { createDeferred } from "./suite/scheduling.js";

describe("createAgentSessionFromServices", () => {
	const cleanupPaths: string[] = [];
	const unregisters: Array<() => void> = [];
	const noResources = { noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true };

	afterEach(() => {
		vi.unstubAllEnvs();
		while (unregisters.length > 0) {
			unregisters.pop()?.();
		}
		while (cleanupPaths.length > 0) {
			const path = cleanupPaths.pop();
			if (path && existsSync(path)) {
				rmSync(path, { recursive: true, force: true });
			}
		}
	});

	it("#177 refreshes generic current and scoped models and leaves ordinary metadata alone", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const harness = await createHarness();
		const { session, authStorage } = harness;
		const model = harness.getModel();
		const registry = session.modelRegistry;
		const credential = { access: "fake", refresh: "fake", expires: Date.now() + 60_000 };
		try {
			registry.registerProvider(model.provider, {
				oauth: {
					name: "Faux OAuth",
					login: async () => credential,
					refreshToken: async () => credential,
					getApiKey: (value) => value.access,
					modifyModels: (rows) => rows.map((row) => ({ ...row, maxTokens: 123 })),
				},
			});
			const ordinary = { ...model, provider: "ordinary" };
			session.setScopedModels([{ model }, { model: ordinary }]);
			const initial = session.model;
			session.refreshModelMetadata();
			expect(session.model).toBe(initial);
			authStorage.removeRuntimeApiKey(model.provider);
			authStorage.set(model.provider, { type: "oauth", ...credential });
			session.refreshModelMetadata();
			expect(session.model?.maxTokens).toBe(123);
			expect(session.scopedModels[0]?.model.maxTokens).toBe(123);
			expect(session.scopedModels[1]?.model).toBe(ordinary);
			const selected = session.model;
			session.refreshModelMetadata();
			expect(session.model).toBe(selected);
			authStorage.remove(model.provider);
			session.refreshModelMetadata();
			expect(session.model?.maxTokens).toBe(model.maxTokens);
			expect(session.scopedModels[0]?.model.maxTokens).toBe(model.maxTokens);
		} finally {
			registry.unregisterProvider(model.provider);
			harness.cleanup();
		}
	});

	it.each(["enableBuiltinExtensions", "observationPack", "herdrAgentState"])(
		"TM-52: %s reloads both ways and preserves data",
		async (key) => {
			const root = mkdtempSync(join(tmpdir(), "builtin-reload-"));
			cleanupPaths.push(root);
			vi.stubEnv("HERDR_ENV", "1");
			vi.stubEnv("HERDR_SOCKET_PATH", join(root, "unused.sock"));
			vi.stubEnv("HERDR_PANE_ID", "test");
			const settingsPath = join(root, "settings.json");
			const save = (enabled: boolean) =>
				writeFileSync(
					settingsPath,
					JSON.stringify(
						key === "enableBuiltinExtensions" ? { [key]: enabled } : { bundledExtensions: { [key]: enabled } },
					),
				);
			save(false);
			const faux = registerFauxProvider();
			unregisters.push(() => faux.unregister());
			const authStorage = AuthStorage.inMemory();
			const services = await createAgentSessionServices({
				cwd: root,
				agentDir: root,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				telemetryDisabled: true,
				resourceLoaderOptions: noResources,
			});
			const sm = SessionManager.create(root, join(root, "sessions"));
			const result: ToolResultMessage = {
				role: "toolResult",
				toolName: "ipython",
				toolCallId: "large",
				content: [{ type: "text", text: "x".repeat(12000) }],
				isError: false,
				timestamp: 1,
			};
			const kept = sm.appendMessage(result);
			sm.appendCompaction("summary", kept, 20000);
			const { session } = await createAgentSessionFromServices({
				services,
				sessionManager: sm,
				model: faux.getModel(),
				prewarmIpythonKernel: false,
			});
			let archived = false;
			try {
				let previous = digestReloadInputs(services.resourceLoader.getReloadInputSnapshot!()!).settings;
				for (const enabled of [false, true, false, true]) {
					save(enabled);
					await session.reload();
					const current = digestReloadInputs(services.resourceLoader.getReloadInputSnapshot!()!).settings;
					if (enabled || archived) expect(current).not.toBe(previous);
					previous = current;
					const observationOn = key === "herdrAgentState" || enabled;
					expect(session.extensionRunner.hasHandlers("agent_start")).toBe(key === "observationPack" || enabled);
					const projected = await session.extensionRunner.emitContext([result]);
					expect(projected).toHaveLength(1);
					if (observationOn) expect(JSON.stringify(projected)).toContain("[large tool result shrunk");
					else expect(projected).toEqual([result]);
					const archiveDir = join(sm.getSessionDir(), "observation-pack", sm.getSessionId());
					archived ||= observationOn;
					expect(existsSync(archiveDir)).toBe(archived);
					if (archived) {
						expect(readdirSync(archiveDir)).toHaveLength(1);
						expect(readFileSync(join(archiveDir, readdirSync(archiveDir)[0]), "utf8")).toBe("x".repeat(12000));
						expect(
							sm
								.getEntries()
								.filter((entry) => entry.type === "custom" && entry.customType === "observation-pack-cycle"),
						).toHaveLength(1);
					}
				}
			} finally {
				session.dispose();
			}
		},
	);

	it.each(["noExtensions", "noBuiltinHerdrReporter", "settings-off"])(
		"TM-54: %s keeps user factories independent",
		async (mode) => {
			const root = mkdtempSync(join(tmpdir(), "builtin-optout-"));
			cleanupPaths.push(root);
			vi.stubEnv("HERDR_ENV", "1");
			vi.stubEnv("HERDR_SOCKET_PATH", join(root, "unused.sock"));
			vi.stubEnv("HERDR_PANE_ID", "test");
			const authStorage = AuthStorage.inMemory();
			const services = await createAgentSessionServices({
				cwd: root,
				agentDir: root,
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				telemetryDisabled: true,
				settingsManager: SettingsManager.inMemory({ enableBuiltinExtensions: mode !== "settings-off" }),
				noBuiltinHerdrReporter: mode === "noBuiltinHerdrReporter",
				resourceLoaderOptions: {
					noExtensions: mode === "noExtensions",
					...noResources,
					extensionFactories: [
						(pi) => {
							pi.registerFlag("user-still-loaded", { type: "boolean", default: true });
						},
					],
				},
			});
			const loaded = services.resourceLoader.getExtensions();
			expect(loaded.errors).toEqual([]);
			expect(loaded.runtime.flagValues.get("user-still-loaded")).toBe(true);
			expect(loaded.extensions.flatMap((extension) => extension.handlers.get("context") ?? [])).toHaveLength(
				mode === "noBuiltinHerdrReporter" ? 1 : 0,
			);
			expect(loaded.extensions.flatMap((extension) => extension.handlers.get("agent_start") ?? [])).toHaveLength(0);
		},
	);

	it("enables CLI login reuse only for default services storage", async () => {
		const tempDir = join(tmpdir(), `pi-default-services-auth-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);
		vi.stubEnv("HOME", tempDir);
		vi.stubEnv(ENV_AGENT_DIR, "");
		const injected = AuthStorage.inMemory();
		for (const options of [{}, { agentDir: join(tempDir, "custom") }, { authStorage: injected }]) {
			const services = await createAgentSessionServices({
				cwd: tempDir,
				...options,
				telemetryDisabled: true,
				resourceLoaderOptions: {
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			});
			expect(services.modelRegistry.authStorage).toBe(services.authStorage);
			expect(services.authStorage.getPrimeCliConfigPath()).toBe(
				"agentDir" in options || "authStorage" in options ? undefined : join(tempDir, ".prime", "config.json"),
			);
			if ("authStorage" in options) expect(services.authStorage).toBe(injected);
		}
	});

	it("shows the telemetry disclosure independently of the Herdr reporter", async () => {
		vi.stubEnv("DO_NOT_TRACK", "0");
		vi.stubEnv("PRIME_AGENT_TELEMETRY", "1");
		const tempDir = join(tmpdir(), `pi-session-telemetry-notice-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);
		const settingsManager = SettingsManager.inMemory();
		settingsManager.setOnboardingShown(true);

		const services = await createAgentSessionServices({
			cwd: tempDir,
			agentDir: tempDir,
			settingsManager,
			noBuiltinHerdrReporter: true,
			resourceLoaderOptions: { noPromptTemplates: true, noThemes: true },
		});

		expect(services.diagnostics).toContainEqual(
			expect.objectContaining({ type: "info", message: expect.stringContaining("pseudonymous usage") }),
		);
		expect(settingsManager.getTelemetryNoticeShown()).toBe(true);
	});

	it("defers the telemetry disclosure on a first interactive launch", async () => {
		vi.stubEnv("DO_NOT_TRACK", "0");
		vi.stubEnv("PRIME_AGENT_TELEMETRY", "1");
		const tempDir = join(tmpdir(), `pi-session-telemetry-first-run-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);
		// A settings profile that has never seen onboarding: the notice would land
		// on the welcome screen, so it waits for the next launch.
		const settingsManager = SettingsManager.inMemory();

		const services = await createAgentSessionServices({
			cwd: tempDir,
			agentDir: tempDir,
			settingsManager,
			noBuiltinHerdrReporter: true,
			deferTelemetryNoticeForOnboarding: true,
			resourceLoaderOptions: { noPromptTemplates: true, noThemes: true },
		});

		expect(services.diagnostics).not.toContainEqual(
			expect.objectContaining({ message: expect.stringContaining("pseudonymous usage") }),
		);
		expect(settingsManager.getTelemetryNoticeShown()).toBe(false);
	});

	it("discloses telemetry immediately for sessions that never onboard", async () => {
		vi.stubEnv("DO_NOT_TRACK", "0");
		vi.stubEnv("PRIME_AGENT_TELEMETRY", "1");
		const tempDir = join(tmpdir(), `pi-session-telemetry-headless-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);
		// No onboarding will run here, so holding the notice back would hide it forever.
		const settingsManager = SettingsManager.inMemory();

		const services = await createAgentSessionServices({
			cwd: tempDir,
			agentDir: tempDir,
			settingsManager,
			noBuiltinHerdrReporter: true,
			resourceLoaderOptions: { noPromptTemplates: true, noThemes: true },
		});

		expect(services.diagnostics).toContainEqual(
			expect.objectContaining({ message: expect.stringContaining("pseudonymous usage") }),
		);
		expect(settingsManager.getTelemetryNoticeShown()).toBe(true);
	});

	it("honors an explicit daemon-carried telemetry opt-out", async () => {
		vi.stubEnv("DO_NOT_TRACK", "0");
		vi.stubEnv("PRIME_AGENT_TELEMETRY", "1");
		const tempDir = join(tmpdir(), `pi-session-daemon-telemetry-opt-out-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);
		const settingsManager = SettingsManager.inMemory();
		const services = await createAgentSessionServices({
			cwd: tempDir,
			agentDir: tempDir,
			settingsManager,
			telemetryDisabled: true,
			resourceLoaderOptions: { noPromptTemplates: true, noThemes: true },
		});

		expect(services.diagnostics).not.toContainEqual(
			expect.objectContaining({ message: expect.stringContaining("pseudonymous usage") }),
		);
		expect(settingsManager.getTelemetryNoticeShown()).toBe(false);

		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.create(tempDir, join(tempDir, "sessions")),
			telemetryDisabled: true,
		});
		try {
			expect(existsSync(join(tempDir, "telemetry.json"))).toBe(false);
		} finally {
			session.dispose();
		}
	});

	it("does not install top-level telemetry for a resumed child session", async () => {
		vi.stubEnv("DO_NOT_TRACK", "0");
		vi.stubEnv("PRIME_AGENT_TELEMETRY", "1");
		const tempDir = join(tmpdir(), `pi-session-child-telemetry-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);
		const services = await createAgentSessionServices({
			cwd: tempDir,
			agentDir: tempDir,
			settingsManager: SettingsManager.inMemory({ telemetry: { noticeShown: true } }),
			resourceLoaderOptions: { noPromptTemplates: true, noThemes: true },
		});
		const sessionManager = SessionManager.create(tempDir, join(tempDir, "sessions"));
		sessionManager.newSession({ rlmDepth: 1 });

		const { session } = await createAgentSessionFromServices({ services, sessionManager });
		try {
			expect(session.rlmDepth).toBe(1);
			expect(existsSync(join(tempDir, "telemetry.json"))).toBe(false);
		} finally {
			session.dispose();
		}
	});

	it("advertises enabled generic MCP servers and refreshes the prompt on reload", async () => {
		/**
		 * The enabled-generic-servers line: user-declared servers plus per-account
		 * records; a catalog entry appears only when it is explicitly public
		 * no-auth AND setup-ready (credential-free dispatch — api_key and
		 * requires-setup rows fail closed). The exact catalog contents evolve, so
		 * the contract pins WHICH servers appear, not the full list.
		 */
		const enabledServersLine = (prompt: string): string => {
			const match = prompt.match(/Enabled generic MCP servers: ([^\n]*)\./);
			return match?.[1] ?? "";
		};

		const tempDir = join(tmpdir(), `pi-session-mcp-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const projectDir = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(join(projectDir, ".prime", "agent"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		cleanupPaths.push(tempDir);

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				mcpServers: {
					zebra: { type: "http", url: "https://secret.example/mcp", headers: { Authorization: "secret" } },
					filesystem: {
						type: "stdio",
						command: "/secret/bin/filesystem",
						args: ["/private/data"],
						cwd: "/secret/cwd",
						env: { TOKEN: { env: "FILESYSTEM_SECRET" } },
					},
					disabled: { type: "stdio", command: "disabled-secret", enabled: false },
					linear: { type: "stdio", command: "reserved-secret" },
				},
			}),
		);
		writeFileSync(
			join(projectDir, ".prime", "agent", "settings.json"),
			JSON.stringify({ mcpServers: { projectOnly: { type: "stdio", command: "project-secret" } } }),
		);

		const settingsManager = SettingsManager.create(projectDir, agentDir);
		const services = await createAgentSessionServices({
			cwd: projectDir,
			agentDir,
			settingsManager,
			resourceLoaderOptions: { noPromptTemplates: true, noThemes: true },
		});
		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.create(projectDir, join(tempDir, "sessions")),
		});

		try {
			const initialPrompt = session.systemPrompt;
			expect(initialPrompt).toContain(
				"Generic MCP connections are accessed through the pre-imported Python `mcp` object in the Python REPL, not as top-level native tool namespaces or installed Python skills.",
			);
			// Zero none+ready catalog rows exist today, so the enabled line is exactly the user-declared servers.
			expect(enabledServersLine(initialPrompt)).toBe("`filesystem`, `zebra`");
			expect(initialPrompt).toContain('await mcp.list_tools("filesystem")');
			expect(initialPrompt).toContain('await mcp.call_tool("filesystem", "<tool>", arguments)');
			for (const hidden of [
				"disabled",
				"projectOnly",
				"https://secret.example/mcp",
				"Authorization",
				"/secret/bin/filesystem",
				"/private/data",
				"/secret/cwd",
				"FILESYSTEM_SECRET",
				"reserved-secret",
			]) {
				expect(initialPrompt).not.toContain(hidden);
			}
			expect(initialPrompt).not.toContain("Enabled generic MCP servers: `linear`");

			const rebuildRuntime = vi.spyOn(
				session as unknown as { _rebuildRuntimeForAcpMcpServers(): void },
				"_rebuildRuntimeForAcpMcpServers",
			);
			session.replaceAcpMcpServers(
				[
					{
						name: "task",
						type: "http",
						url: "https://task-secret.example/mcp",
						headers: { Authorization: "Bearer task-secret" },
					},
				],
				"owner-a",
			);
			expect(enabledServersLine(session.systemPrompt)).toBe("`filesystem`, `zebra`");
			expect(session.systemPrompt).not.toContain('await mcp.list_tools("task")');
			expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["mcp_list_tools_task", "mcp_call_task"]));
			expect(session.systemPrompt).not.toContain("task-secret");
			rebuildRuntime.mockClear();
			const waitForIdle = vi.spyOn(session.agent, "waitForIdle");
			await session.releaseAcpMcpServers("unknown-owner", ["task"]);
			expect(waitForIdle).not.toHaveBeenCalled();
			const originalProvisioner = Reflect.get(session, "_ipythonKernelProvisioner");
			const execute = vi.fn(async (_code: string) => ({ status: "ok" }));
			let running = false;
			Reflect.set(session, "_ipythonKernelProvisioner", {
				manager: {
					get isRunning() {
						return running;
					},
					waitForIdleShutdown: async () => {
						running = true;
					},
					execute,
				},
			});
			await session.releaseAcpMcpServers("owner-a", ["task"]);
			Reflect.set(session, "_ipythonKernelProvisioner", originalProvisioner);
			expect(rebuildRuntime).not.toHaveBeenCalled();
			expect(execute).toHaveBeenCalledOnce();
			expect(execute.mock.calls[0]?.[0]).toContain("await _prime_mcp.reload(_prime_mcp_name)");
			expect(execute.mock.calls[0]?.[0]).toContain('["task"]');
			expect(enabledServersLine(session.systemPrompt)).toBe("`filesystem`, `zebra`");
			expect(session.getAllTools().map((tool) => tool.name)).not.toContain("mcp_call_task");
			expect(session.getActiveToolNames()).not.toContain("mcp_call_task");

			settingsManager.setGlobalMcpServer("added", { type: "stdio", command: "new-secret" });
			settingsManager.removeGlobalMcpServer("filesystem");
			await settingsManager.flush();
			await session.reload();

			expect(enabledServersLine(session.systemPrompt)).toBe("`added`, `zebra`");
			expect(session.systemPrompt).toContain('await mcp.list_tools("added")');
			expect(session.systemPrompt).not.toContain('await mcp.list_tools("filesystem")');
			expect(session.systemPrompt).not.toContain("new-secret");
		} finally {
			session.dispose();
		}
	});

	it("ENG-6108: activates a verified catalog connection in the live conversation after /plugins login", async () => {
		// A /plugins login must become usable in the current (daemon-backed) conversation without a restart: credentials
		// land in the shared credential store, the connection is verified with a real MCP handshake (token presence alone
		// is never Connected), and the session reload the picker triggers rebuilds the system prompt and serves the catalog
		// service through the generic mcp route.
		const tempDir = join(
			tmpdir(),
			`pi-session-catalog-activation-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);
		const faux = registerFauxProvider({ provider: "faux-eng6108" });
		unregisters.push(() => faux.unregister());
		const authStorage = AuthStorage.inMemory();
		const store = McpConnectionStore.open(join(tempDir, "mcp-connections.json"));
		// Pin a minimal catalog: this exercises connect-then-activate, not the merged catalog's breadth.
		const mcpManager = new McpManager({
			authStorage,
			connectionStore: store,
			getServiceCatalog: () => [
				{
					serviceId: "notion",
					label: "Notion",
					aliases: [],
					transport: { type: "http", url: "https://mcp.notion.com/mcp" },
					authStrategy: "oauth",
					setup: { status: "ready" },
					metadataReviewed: true,
					legacyBuiltin: true,
				},
			],
			noBackgroundVerification: true,
			probeConnection: async () => ({ ok: true, toolCount: 3 }),
		});
		const model = faux.getModel();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((registeredModel) => ({
				id: registeredModel.id,
				name: registeredModel.name,
				api: registeredModel.api,
				reasoning: registeredModel.reasoning,
				input: registeredModel.input,
				cost: registeredModel.cost,
				contextWindow: registeredModel.contextWindow,
				maxTokens: registeredModel.maxTokens,
				baseUrl: registeredModel.baseUrl,
			})),
		});
		const services = await createAgentSessionServices({
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			authStorage,
			settingsManager: SettingsManager.inMemory(),
			modelRegistry,
			mcpManager,
			telemetryDisabled: true,
			noBuiltinHerdrReporter: true,
			resourceLoaderOptions: { noExtensions: true },
		});
		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.inMemory(),
			model,
		});
		try {
			expect(session.agent.state.systemPrompt).not.toContain("Enabled generic MCP servers");
			expect(services.mcpManager.getDisabledBuiltinSkillOverrides()).toContain("-notion/SKILL.md");

			// The /plugins connect flow, minus the UI: browser OAuth writes the
			// shared credential, then the host verifies with a real handshake.
			authStorage.set("mcp:notion", {
				type: "oauth",
				access: "notion-access",
				refresh: "notion-refresh",
				expires: Date.now() + 3600_000,
				endpoint: "https://mcp.notion.com/mcp",
			});
			const record = await services.mcpManager.verifyConnection("notion");
			expect(record.status).toBe("connected");

			// The picker triggers the same session reload the interactive client performs: the prompt now
			// advertises the service and the authored skill override clears.
			await session.reload();
			const promptAfter = session.agent.state.systemPrompt;
			expect(promptAfter).toContain("Enabled generic MCP servers");
			expect(promptAfter).toContain('await mcp.list_tools("notion")');
			expect(services.mcpManager.getDisabledBuiltinSkillOverrides()).not.toContain("-notion/SKILL.md");
		} finally {
			session.dispose();
		}
	});

	it("forwards daemon-backed agent message controllers into AgentSession", async () => {
		const tempDir = join(tmpdir(), `pi-session-services-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);

		const faux = registerFauxProvider();
		unregisters.push(() => faux.unregister());

		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const services = await createAgentSessionServices({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			resourceLoaderOptions: {
				noPromptTemplates: true,
				noThemes: true,
				skillsOverride: () => ({
					skills: [
						{
							name: AGENT_MESSAGE_SKILL_NAME,
							description: "hidden agent message skill",
							filePath: "<test:agent-message>",
							baseDir: tempDir,
							sourceInfo: createSyntheticSourceInfo("<test:agent-message>", { source: "test" }),
							disableModelInvocation: true,
							kind: "python" as const,
							python: {
								importName: "agent_message",
								packagePath: tempDir,
								pyprojectPath: join(tempDir, "pyproject.toml"),
							},
						},
					],
					diagnostics: [],
				}),
			},
		});
		services.modelRegistry.registerProvider(faux.getModel().provider, {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models,
		});

		const agentMessageController: AgentSessionMessageController = {
			listAgents: () => ({
				current: { activeSessionId: "current", sessionId: "session-current", runtimeKind: "top-level" },
				agents: [
					{
						activeSessionId: "worker",
						sessionId: "session-worker",
						runtimeKind: "top-level",
						cwd: tempDir,
						isStreaming: false,
						unfinishedActionCount: 0,
					},
				],
			}),
			sendAgentMessage: async () => {
				throw new Error("not used");
			},
		};

		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.create(tempDir, join(tempDir, "sessions")),
			model: faux.getModel(),
			agentMessageController,
		});

		try {
			expect(() => session.handleAgentMessageHostRequest("agent_message.list")).toThrow(
				"unknown agent message request",
			);
			expect(
				(
					session as unknown as {
						_createKernelHostHandlers(): Record<string, unknown>;
					}
				)._createKernelHostHandlers(),
			).not.toHaveProperty("agent_message.send");
		} finally {
			session.dispose();
		}
	});

	it("hides daemon-backed orchestration skills unless their host bridges are available", async () => {
		const tempDir = join(tmpdir(), `pi-session-skills-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		cleanupPaths.push(tempDir);

		const authStorage = AuthStorage.inMemory();
		const services = await createAgentSessionServices({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			resourceLoaderOptions: {
				noPromptTemplates: true,
				noThemes: true,
			},
		});

		const createSession = async (options: Parameters<typeof createAgentSessionFromServices>[0]) => {
			const { session } = await createAgentSessionFromServices(options);
			return session;
		};
		const visibleSkillNames = (session: unknown) =>
			(
				session as {
					_modelVisibleSkills(): Array<{ name: string }>;
				}
			)
				._modelVisibleSkills()
				.map((skill) => skill.name);
		const kernelHostHandlers = (session: unknown) =>
			(
				session as {
					_createKernelHostHandlers(): Record<string, unknown>;
				}
			)._createKernelHostHandlers();

		const withoutControllers = await createSession({
			services,
			sessionManager: SessionManager.create(tempDir, join(tempDir, "sessions-without")),
		});
		try {
			expect(visibleSkillNames(withoutControllers)).not.toContain(AGENT_MESSAGE_SKILL_NAME);
			expect(visibleSkillNames(withoutControllers)).not.toContain(AGENT_OBSERVE_SKILL_NAME);
		} finally {
			withoutControllers.dispose();
		}

		const agentObserveController: AgentObserveController = {
			listAgents: () => ({
				current: {
					activeSessionId: "current",
					sessionId: "session-current",
					runtimeKind: "top-level",
					cwd: tempDir,
					status: "idle",
					isCurrent: true,
					isStreaming: false,
					isCompacting: false,
					attachedClients: 1,
					messageCount: 0,
					queuedCount: 0,
					isSessionActive: false,
				},
				agents: [],
			}),
			getAgent: () => {
				throw new Error("not used");
			},
			recentMessages: () => {
				throw new Error("not used");
			},
		};
		const withControllers = await createSession({
			services,
			sessionManager: SessionManager.create(tempDir, join(tempDir, "sessions-with")),
			agentObserveController,
		});
		try {
			expect(visibleSkillNames(withControllers)).toContain(AGENT_OBSERVE_SKILL_NAME);
			expect(visibleSkillNames(withControllers)).not.toContain(AGENT_MESSAGE_SKILL_NAME);
		} finally {
			withControllers.dispose();
		}

		const agentMessageController: AgentSessionMessageController = {
			listAgents: () => ({
				current: { activeSessionId: "current", sessionId: "session-current" },
				agents: [],
			}),
			sendAgentMessage: async () => {
				throw new Error("not used");
			},
		};
		const withMessageController = await createSession({
			services,
			sessionManager: SessionManager.create(tempDir, join(tempDir, "sessions-with-message")),
			agentMessageController,
		});
		try {
			expect(visibleSkillNames(withMessageController)).toContain(AGENT_MESSAGE_SKILL_NAME);
			expect(kernelHostHandlers(withMessageController)).toHaveProperty("agent_message.send");
		} finally {
			withMessageController.dispose();
		}
	});

	const createExtensionSession = async (extension: ExtensionFactory) => {
		const root = mkdtempSync(join(tmpdir(), "context-order-"));
		cleanupPaths.push(root);
		const faux = registerFauxProvider();
		unregisters.push(() => faux.unregister());
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const services = await createAgentSessionServices({
			cwd: root,
			agentDir: root,
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			telemetryDisabled: true,
			settingsManager: SettingsManager.inMemory({ enableBuiltinExtensions: false }),
			resourceLoaderOptions: { ...noResources, extensionFactories: [extension] },
		});
		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.inMemory(root),
			model: faux.getModel(),
			prewarmIpythonKernel: false,
		});
		await session.bindExtensions({});
		return { faux, session };
	};

	describe("#916 a closed session stops its run", () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		const openHarness = async (...options: Parameters<typeof createHarness>) => {
			const harness = await createHarness(...options);
			unregisters.push(() => harness.cleanup());
			return harness;
		};

		const close = {
			"dispose()": async (session: AgentSession, _duringSave: () => Promise<void>) => session.dispose(),
			"disposeAsync() while it saves the Python state": async (
				session: AgentSession,
				duringSave: () => Promise<void>,
			) => {
				Object.assign(session, { _ipythonKernelProvisioner: { dispose: duringSave } });
				await session.disposeAsync();
			},
		};

		it.each(Object.entries(close))("stops a run that waits in a tool: %s", async (_name, closeSession) => {
			const reached = createDeferred<void>();
			const release = createDeferred<void>();
			let tools = 0;
			let toolSignal: AbortSignal | undefined;
			const { faux, session } = await createExtensionSession((pi) => {
				pi.registerTool({
					name: "echo",
					label: "Echo",
					description: "Echo",
					parameters: Type.Object({}),
					execute: async (_id, _params, signal) => {
						tools++;
						toolSignal = signal;
						reached.resolve();
						await release.promise;
						return { content: [{ type: "text", text: "echo" }], details: {} };
					},
				});
			});
			const useTool = () => fauxAssistantMessage(fauxToolCall("echo", {}), { stopReason: "toolUse" });
			faux.setResponses([useTool(), useTool(), fauxAssistantMessage("done")]);
			const finishRun = async () => {
				release.resolve();
				await session.agent.waitForIdle();
			};
			const run = session.prompt("old").catch(() => {});
			await reached.promise;
			await closeSession(session, finishRun);
			await finishRun();
			await run;
			expect({ requests: faux.state.callCount, tools, aborted: toolSignal?.aborted }).toEqual({
				requests: 1,
				tools: 1,
				aborted: true,
			});
		});

		it.each(Object.entries(close))("drops a retry that waits: %s", async (_name, closeSession) => {
			const { faux, session } = await createExtensionSession(() => {});
			session.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000 } });
			faux.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded_error" }),
				fauxAssistantMessage("late"),
			]);
			const waiting = createDeferred<number>();
			session.subscribe((event) => {
				if (event.type === "auto_retry_start") waiting.resolve(event.delayMs);
			});
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const run = session.prompt("old").catch(() => {});
			const delayMs = await waiting.promise;
			const passDelay = async () => {
				await vi.advanceTimersByTimeAsync(delayMs + 1);
				await session.agent.waitForIdle();
			};
			await closeSession(session, passDelay);
			await passDelay();
			await run;
			expect(faux.state.callCount).toBe(1);
		});

		it.each(["before", "after"])(
			"sends no continuation that waits for the refinement of the close, checked %s the run is stopped",
			async (when) => {
				const { session, setResponses, faux } = await openHarness();
				setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("late")]);
				await session.prompt("first");
				const requests = faux.state.callCount;
				const refined = createDeferred<void>();
				const drained = createDeferred<void>();
				const saved = createDeferred<void>();
				const internals = session as unknown as {
					_refineInFlight?: Promise<void>;
					_schedulePostCompactionContinue(): void;
					_drainPendingRefinementForDisposal(): Promise<void>;
				};
				internals._refineInFlight = refined.promise.then(() => {
					internals._refineInFlight = undefined;
				});
				session.agent.state.messages = session.agent.state.messages.slice(0, 1);
				internals._schedulePostCompactionContinue();
				const settle = () => new Promise((resolve) => setImmediate(resolve));
				// The close may start another refinement after the one in progress, or stop the run at once.
				const drain = internals._drainPendingRefinementForDisposal.bind(session);
				internals._drainPendingRefinementForDisposal = async () => {
					if (when === "before") {
						await drain();
						await drained.promise;
					}
				};
				Object.assign(session, { _ipythonKernelProvisioner: { dispose: () => saved.promise } });
				const closing = session.disposeAsync();
				await settle();
				refined.resolve();
				await settle();
				expect(session.isSessionActive).toBe(false);
				drained.resolve();
				await settle();
				saved.resolve();
				await closing;
				expect(faux.state.callCount).toBe(requests);
			},
		);

		it.each(["before the end of the run is reported", "when the end of the run is reported"])(
			"starts no retry when the close begins %s",
			async (moment) => {
				let closing: Promise<void> | undefined;
				const { session, setResponses, faux, eventsOfType } = await openHarness({
					settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
					extensionFactories: [
						(pi) => {
							pi.on("agent_end", () => {
								if (moment.startsWith("before")) closing = session.disposeAsync();
							});
						},
					],
				});
				// Keeps the close from stopping the run, so that only the retry decision counts.
				const refined = createDeferred<void>();
				Object.assign(session, { _drainPendingRefinementForDisposal: () => refined.promise });
				setResponses([
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded_error" }),
					fauxAssistantMessage("late"),
				]);
				session.subscribe((event) => {
					if (event.type === "agent_end") closing ??= session.disposeAsync();
				});
				await session.prompt("work").catch(() => {});
				expect(eventsOfType("agent_end")[0]?.outcome).toBe(moment.startsWith("before") ? "cancelled" : "retrying");
				expect(eventsOfType("auto_retry_start")).toEqual([]);
				expect(eventsOfType("auto_retry_end")).toMatchObject(
					moment.startsWith("before") ? [] : [{ success: false, cancelled: true }],
				);
				refined.resolve();
				await closing;
				expect(faux.state.callCount).toBe(1);
			},
		);

		it.each(["dispose", "disposeAsync"] as const)(
			"still aborts the run and closes with %s when the end of a backup-model retry cannot be saved",
			async (method) => {
				const harness = await openHarness({
					models: [{ id: "faux-1" }, { id: "faux-backup" }],
					settings: {
						providerBackupModel: "faux/faux-backup",
						retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
					},
				});
				const { session } = harness;
				const reached = createDeferred<AbortSignal | undefined>();
				const release = createDeferred<void>();
				harness.setResponses([
					{
						...fauxAssistantMessage("", {
							stopReason: "error",
							errorMessage: "429 You have hit your ChatGPT usage limit",
						}),
						diagnostics: [
							{ type: "provider_stream_failure", timestamp: 0, details: { kind: "rate_limit", status: 429 } },
						],
					},
					async (_context, options) => {
						reached.resolve(options?.signal);
						await release.promise;
						return fauxAssistantMessage("late");
					},
				]);
				const run = session.prompt("old").catch(() => {});
				const signal = await reached.promise;
				expect(session.model?.id).toBe("faux-backup");
				vi.spyOn(session.sessionManager, "appendModelChange").mockImplementation(() => {
					throw new Error("disk full");
				});
				const saved = vi.fn(async () => {});
				Object.assign(session, { _ipythonKernelProvisioner: { dispose: saved } });
				const cleared = vi.spyOn(session.agent, "clearAllQueues");
				const ended: Array<{ success: boolean }> = [];
				session.subscribe((event) => {
					if (event.type !== "auto_retry_end") return;
					ended.push(event);
					// A listener may close the session again.
					if (ended.length === 1) session.dispose();
				});
				await session[method]();
				release.resolve();
				await run;
				expect(signal?.aborted).toBe(true);
				expect(ended.map(({ success }) => success)).toEqual([false]);
				expect(cleared).toHaveBeenCalled();
				if (method === "disposeAsync") expect(saved).toHaveBeenCalledTimes(1);
			},
		);

		it.each([
			["dispose", "followUp"],
			["dispose", "prompt"],
			["disposeAsync", "followUp"],
			["disposeAsync", "prompt"],
		] as const)(
			"sends no request when a queue listener calls %s before the run of a %s starts",
			async (method, input) => {
				const { faux, session } = await createExtensionSession(() => {});
				faux.setResponses([fauxAssistantMessage("late")]);
				let closing: void | Promise<void> | undefined;
				const closed = createDeferred<void>();
				const internals = session as unknown as {
					_refineInFlight?: Promise<void>;
					_actionStore: { unfinishedActions(): Array<{ lifecycle: { state: string } }> };
				};
				const refined = createDeferred<void>();
				const update = () => {
					const actions = internals._actionStore.unfinishedActions();
					if (closing || !actions.some(({ lifecycle }) => lifecycle.state === "committing")) return;
					// A refinement in progress delays the abort of disposeAsync().
					internals._refineInFlight = refined.promise.then(() => {
						internals._refineInFlight = undefined;
					});
					closing = session[method]() ?? Promise.resolve();
					closed.resolve();
				};
				session.subscribeSessionInputCheckpoint(update);
				const sent =
					input === "prompt"
						? session.prompt("direct")
						: session.followUp("queued", undefined, { resumeIfIdle: true });
				const settled = sent.then(
					() => undefined,
					() => undefined,
				);
				await closed.promise;
				const idle = session.waitForIdle();
				await new Promise((resolve) => setImmediate(resolve));
				refined.resolve();
				await closing;
				await settled;
				await idle;
				expect(session.unfinishedActionCount).toBe(0);
				expect(faux.state.callCount).toBe(0);
			},
		);

		it.each(["_refinePlanInFlight", "_autoRefineOperations"] as const)(
			"holds queued input while closing waits for %s",
			async (field) => {
				const { faux, session } = await createExtensionSession(() => {});
				faux.setResponses([fauxAssistantMessage("late")]);
				const internals = session as unknown as {
					_refinePlanInFlight?: Promise<void>;
					_autoRefineOperations: Set<Promise<void>>;
					_actionStore: { unfinishedActions(): Array<{ lifecycle: { state: string } }> };
				};
				const refined = createDeferred<void>();
				if (field === "_autoRefineOperations") internals._autoRefineOperations.add(refined.promise);
				else {
					internals._refinePlanInFlight = refined.promise.then(() => {
						internals._refinePlanInFlight = undefined;
					});
				}
				let attempts = 0;
				session.subscribe((event) => {
					if (event.type !== "session_action_update") return;
					const actions = internals._actionStore.unfinishedActions();
					if (!actions.some(({ lifecycle }) => lifecycle.state === "committing")) return;
					// Endless attempts would block the timers, and with them the time limit of this test.
					if (++attempts === 100) session.dispose();
				});
				const closing = session.disposeAsync();
				await session.followUp("queued", undefined, { resumeIfIdle: true });
				const idle = session.waitForIdle();
				await new Promise((resolve) => setImmediate(resolve));
				expect(attempts).toBe(0);
				expect(session.unfinishedActionCount).toBe(1);
				refined.resolve();
				await closing;
				await idle;
				expect(session.unfinishedActionCount).toBe(0);
				expect(faux.state.callCount).toBe(0);
			},
		);

		it.each(["a compaction", "a branch summary"])("stops %s and saves no summary", async (kind) => {
			const harness = await openHarness({
				settings: { compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 1 } },
			});
			const { session } = harness;
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			await session.prompt("first");
			await session.prompt("second");
			const reached = createDeferred<AbortSignal | undefined>();
			const release = createDeferred<void>();
			harness.setResponses([
				async (_context, options) => {
					reached.resolve(options?.signal);
					await release.promise;
					return fauxAssistantMessage("summary");
				},
			]);
			const first = harness.sessionManager.getEntries().find((entry) => entry.type === "message")!;
			const work = (
				kind === "a compaction" ? session.compact() : session.navigateTree(first.id, { summarize: true })
			).catch(() => undefined);
			const signal = await reached.promise;
			session.dispose();
			release.resolve();
			await work;
			expect(signal?.aborted).toBe(true);
			expect(harness.sessionManager.getEntries().map((entry) => entry.type)).not.toContain(
				kind === "a compaction" ? "compaction" : "branch_summary",
			);
		});

		it("keeps the final answer when the session closes during the compaction after it", async () => {
			const harness = await openHarness({
				models: [{ id: "faux-1", contextWindow: 10_000 }],
				settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
			});
			const { session } = harness;
			harness.setResponses([fauxAssistantMessage(`done ${"x".repeat(9_000)}`), fauxAssistantMessage("summary")]);
			let closing: Promise<void> | undefined;
			session.subscribe((event) => {
				if (event.type === "compaction_start") closing = session.disposeAsync();
			});
			await session.prompt("work");
			await closing;
			expect(closing).toBeDefined();
			expect(session.messages.filter((message) => message.role === "assistant")).toMatchObject([
				{ stopReason: "stop" },
			]);
			expect(harness.sessionManager.getEntries().map((entry) => entry.type)).not.toContain("compaction");
		});

		it.each(["requested", "threshold"])(
			"starts no %s compaction when disposeAsync() is called at the end of the run, and still refines",
			async (reason) => {
				const harness = await openHarness({
					models: [{ id: "faux-1", contextWindow: reason === "threshold" ? 10_000 : 100_000 }],
					settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
				});
				const { session } = harness;
				// The close runs a requested refinement itself; a finished run would call refine().
				const refine = vi.spyOn(session, "refine").mockResolvedValue({} as never);
				const refineAtClose = vi.fn(async () => {});
				Object.assign(session, { _runSerializedRefine: refineAtClose });
				let requests = 0;
				const answer = (text: string, act?: () => void) => () => {
					requests++;
					act?.();
					return fauxAssistantMessage(`${text} ${"x".repeat(9_000)}`);
				};
				if (reason === "requested") {
					harness.setResponses([fauxAssistantMessage("x".repeat(9_000))]);
					await session.prompt("earlier work");
				}
				harness.setResponses([
					answer("done", () => {
						expect(session.handleRefineHostRequest("refine.run").scheduled).toBe(true);
						if (reason === "requested") {
							expect(session.handleCompactHostRequest("compact.run").scheduled).toBe(true);
						}
					}),
					answer("summary"),
				]);
				let closing: Promise<void> | undefined;
				session.subscribe((event) => {
					if (event.type === "agent_end") closing ??= session.disposeAsync();
				});
				await session.prompt("work");
				await closing;
				expect(closing).toBeDefined();
				const refinements = refine.mock.calls.length + refineAtClose.mock.calls.length;
				expect({ requests, refinements }).toEqual({ requests: 1, refinements: 1 });
				expect(harness.eventsOfType("compaction_start")).toEqual([]);
				expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			},
		);

		it("completes the prompt when dispose() follows a final answer over the compaction threshold", async () => {
			const harness = await openHarness({
				models: [{ id: "faux-1", contextWindow: 10_000 }],
				settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
			});
			const { session } = harness;
			harness.setResponses([fauxAssistantMessage(`done ${"x".repeat(9_000)}`), fauxAssistantMessage("summary")]);
			session.subscribe((event) => {
				if (event.type === "agent_end") session.dispose();
			});
			await session.prompt("work");
			const messages = harness.sessionManager.getEntries().filter((entry) => entry.type === "message");
			expect(messages.map(({ message }) => message.role)).toEqual(["user", "assistant"]);
			expect(harness.sessionManager.getEntries().map((entry) => entry.type)).not.toContain("compaction");
		});

		it.each(["message_end", "turn_end", "agent_end"] as const)(
			"keeps a finished answer when the session closes at its final %s",
			async (event) => {
				let closing: Promise<void> | undefined;
				const { faux, session } = await createExtensionSession((pi) => {
					const closeNow = () => {
						closing = session.disposeAsync();
					};
					if (event === "message_end")
						pi.on(event, ({ message }) => (message.role === "assistant" ? closeNow() : undefined));
					else if (event === "turn_end") pi.on(event, closeNow);
					else pi.on(event, closeNow);
				});
				faux.setResponses([fauxAssistantMessage("answer")]);
				await session.prompt("question").catch(() => {});
				await closing;
				const saved = session.sessionManager
					.getEntries()
					.flatMap((entry) =>
						entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
					);
				expect(closing).toBeDefined();
				expect(saved).toMatchObject([{ stopReason: "stop", content: [{ type: "text", text: "answer" }] }]);
			},
		);
	});

	describe("#237 context handlers and queued message events", () => {
		it("runs context after the handlers of the run's earlier events", async () => {
			const log: string[] = [];
			const slow = (entry: string) => async () => {
				await new Promise((resolve) => setImmediate(resolve));
				log.push(entry);
			};
			const { faux, session } = await createExtensionSession((pi) => {
				pi.registerTool({
					name: "echo",
					label: "Echo",
					description: "Echo",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "echo" }], details: {} }),
				});
				pi.on("message_start", ({ message }) =>
					message.role === "custom" ? undefined : slow(`start ${message.role}`)(),
				);
				pi.on("message_end", async ({ message }) => {
					if (message.role !== "custom") await slow(`end ${message.role}`)();
				});
				pi.on("tool_execution_end", slow("tool end"));
				pi.on("context", () => {
					log.push("context");
				});
			});
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("echo", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const reply = ["start assistant", "end assistant"];
			try {
				await session.prompt("run");
				expect(log).toEqual([
					...["start user", "end user", "context", ...reply],
					...["tool end", "start toolResult", "end toolResult", "context", ...reply],
				]);
			} finally {
				session.dispose();
			}
		});

		it("sends the request when a message could not be saved", async () => {
			const { faux, session } = await createExtensionSession((pi) => {
				pi.on("context", () => {});
			});
			faux.setResponses([fauxAssistantMessage("answer")]);
			vi.spyOn(session.sessionManager, "appendMessage").mockImplementationOnce(() => {
				throw new Error("disk full");
			});
			try {
				await session.prompt("question").catch(() => {});
				expect(faux.state.callCount).toBe(1);
			} finally {
				session.dispose();
			}
		});

		it("sends the context event to the runner that a rebuild during the wait installed", async () => {
			const controller = {} as AgentRlmHeartbeatController;
			let rebuild: (() => void) | undefined;
			let contextCalls = 0;
			const { faux, session } = await createExtensionSession((pi) => {
				pi.on("message_start", async () => {
					await new Promise((resolve) => setImmediate(resolve));
					rebuild?.();
				});
				pi.on("context", () => {
					contextCalls++;
				});
			});
			faux.setResponses([fauxAssistantMessage("answer")]);
			const oldRunner = session.extensionRunner;
			const oldContext = vi.spyOn(oldRunner, "emitContext");
			rebuild = () => session.setRlmHeartbeatController(controller);
			try {
				await session.prompt("question");
				expect(session.extensionRunner).not.toBe(oldRunner);
				expect(oldContext).not.toHaveBeenCalled();
				expect(contextCalls).toBe(1);
				expect(faux.state.callCount).toBe(1);
			} finally {
				session.dispose();
			}
		});

		it("ends a stopped run without a late context call", async () => {
			const blocked = createDeferred<void>();
			const release = createDeferred<void>();
			let contextCalls = 0;
			const { session } = await createExtensionSession((pi) => {
				pi.on("message_start", async () => {
					blocked.resolve();
					await release.promise;
				});
				pi.on("context", () => {
					contextCalls++;
				});
			});
			try {
				const run = session.prompt("stop me");
				await blocked.promise;
				// Let the run reach its context step before the stop.
				await new Promise((resolve) => setImmediate(resolve));
				session.agent.abort();
				await session.agent.waitForIdle();
				release.resolve();
				await run;
				await session.waitForAgentEventPublication();
				expect(contextCalls).toBe(0);
			} finally {
				release.resolve();
				session.dispose();
			}
		});

		it("sends nothing when the session closes while the run waits for a message handler", async () => {
			const blocked = createDeferred<void>();
			const release = createDeferred<void>();
			let contextCalls = 0;
			const { faux, session } = await createExtensionSession((pi) => {
				pi.on("message_start", async () => {
					blocked.resolve();
					await release.promise;
				});
				pi.on("context", () => {
					contextCalls++;
				});
			});
			faux.setResponses([fauxAssistantMessage("late")]);
			try {
				const run = session.prompt("close me").catch(() => {});
				await blocked.promise;
				// Let the run reach its context step before the close.
				await new Promise((resolve) => setImmediate(resolve));
				await session.disposeAsync({ kernelSnapshot: false });
				release.resolve();
				await run;
				await session.agent.waitForIdle();
				expect({ requests: faux.state.callCount, contextCalls }).toEqual({ requests: 0, contextCalls: 0 });
			} finally {
				release.resolve();
				session.dispose();
			}
		});

		it("answers a side question while a message handler of the session is still running", async () => {
			const blocked = createDeferred<void>();
			const release = createDeferred<void>();
			const { faux, session } = await createExtensionSession((pi) => {
				pi.on("message_start", async () => {
					blocked.resolve();
					await release.promise;
				});
				pi.on("context", () => {});
			});
			faux.setResponses([fauxAssistantMessage("answer"), fauxAssistantMessage("answer")]);
			const answers: string[] = [];
			try {
				const run = session.prompt("main question");
				await blocked.promise;
				await startSideQuestion(session.agent, "side", "side question", (event) => {
					if (event.status === "complete") answers.push(event.answer);
				}).done;
				expect(answers).toEqual(["answer"]);
				release.resolve();
				await run;
			} finally {
				release.resolve();
				session.dispose();
			}
		});
	});
});
