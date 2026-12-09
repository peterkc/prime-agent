/**
 * Tests for ExtensionRunner - conflict detection, error handling, tool wrapping.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	AGENT_MESSAGE_SOURCE,
	type AgentSessionMessageDeliveryStatus,
	type AgentSessionMessageEndpoint,
	type AgentSessionMessageListResult,
	createAgentSessionMessage,
	createAgentSessionMessageReceipt,
} from "../src/core/agent-messages.js";
import type { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { createExtensionRuntime, discoverAndLoadExtensions } from "../src/core/extensions/loader.js";
import { ExtensionRunner } from "../src/core/extensions/runner.js";
import type {
	ExecuteToolResult,
	ExtensionActions,
	ExtensionContextActions,
	ExtensionToolContext,
	ProviderConfig,
} from "../src/core/extensions/types.js";
import { createDeferred, type HostRequestHandlers } from "../src/core/kernel/shared.js";
import { KeybindingsManager, type KeyId } from "../src/core/keybindings.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SessionManager } from "../src/core/session-manager.js";
import type { ChildStatus } from "../src/index.js";
import { createHarness } from "./suite/harness.js";
import { createTestResourceLoader } from "./utilities.js";

describe("ExtensionRunner", () => {
	let tempDir: string;
	let extensionsDir: string;
	let sessionManager: SessionManager;
	let modelRegistry: ModelRegistry;
	const defaultKeybindings = new KeybindingsManager().getEffectiveConfig();

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-test-"));
		extensionsDir = path.join(tempDir, "extensions");
		fs.mkdirSync(extensionsDir);
		sessionManager = SessionManager.inMemory();
		modelRegistry = ModelRegistry.create(AuthStorage.create(path.join(tempDir, "auth.json")));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	const providerModelConfig: ProviderConfig = {
		baseUrl: "https://provider.test/v1",
		apiKey: "PROVIDER_TEST_KEY",
		api: "openai-completions",
		models: [
			{
				id: "instant-model",
				name: "Instant Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
		],
	};

	const extensionActions: ExtensionActions = {
		sendMessage: () => {},
		sendUserMessage: () => {},
		appendEntry: () => {},
		setSessionName: () => {},
		getSessionName: () => undefined,
		setLabel: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools: () => {},
		refreshTools: () => {},
		getCommands: () => [],
		setModel: async () => false,
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
	};

	const extensionContextActions: ExtensionContextActions = {
		getModel: () => undefined,
		isIdle: () => true,
		getSignal: () => undefined,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
	};

	const writeExt = (file: string, code: string) => fs.writeFileSync(path.join(extensionsDir, file), code);
	const shortcutExt = (key: string) =>
		`export default function(pi) { pi.registerShortcut("${key}", { description: "x", handler: async () => {} }); }`;
	const toolExt = (name: string, description: string) => `
		import { Type } from "typebox";
		export default function(pi) {
			pi.registerTool({
				name: "${name}",
				label: "${name}",
				description: "${description}",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			});
		}
	`;

	async function loadRunner() {
		const result = await discoverAndLoadExtensions([], tempDir, tempDir);
		expect(result.errors).toEqual([]);
		return {
			result,
			runner: new ExtensionRunner(result.extensions, result.runtime, tempDir, sessionManager, modelRegistry),
		};
	}

	const pasteImageKey = (
		Array.isArray(defaultKeybindings["app.clipboard.pasteImage"])
			? (defaultKeybindings["app.clipboard.pasteImage"][0] ?? "")
			: defaultKeybindings["app.clipboard.pasteImage"]
	) as KeyId;

	// An extension may take over a non-reserved built-in key (with a warning); reserved actions win outright.
	const CONFLICT = "conflicts with built-in";
	const OVERRIDE = "built-in shortcut for app.clipboard.pasteImage";
	it.each([
		{ name: "built-in reserved default", key: "ctrl+c", overrides: {}, allowed: false, warning: CONFLICT },
		{
			name: "reserved default freed by a rebind",
			key: "ctrl+l",
			overrides: { "app.model.select": "ctrl+n" },
			allowed: true,
			warning: null,
		},
		{ name: "non-reserved built-in key", key: pasteImageKey, overrides: {}, allowed: true, warning: OVERRIDE },
		{
			name: "rebound reserved action",
			key: "ctrl+x",
			overrides: { "app.interrupt": "ctrl+x" },
			allowed: false,
			warning: CONFLICT,
		},
		{
			name: "key shared with a reserved default",
			key: "ctrl+o",
			overrides: { "app.clipboard.pasteImage": "ctrl+o" },
			allowed: false,
			warning: CONFLICT,
		},
		{ name: "model cycle forward", key: "alt+m", overrides: {}, allowed: false, warning: CONFLICT },
		{ name: "model cycle backward", key: "shift+alt+m", overrides: {}, allowed: false, warning: CONFLICT },
		{
			name: "reserved action with several keys",
			key: "ctrl+y",
			overrides: { "app.clear": ["ctrl+x", "ctrl+y"] },
			allowed: false,
			warning: CONFLICT,
		},
		{
			name: "non-reserved action with several keys",
			key: "ctrl+y",
			overrides: { "app.clipboard.pasteImage": ["ctrl+x", "ctrl+y"] },
			allowed: true,
			warning: OVERRIDE,
		},
	])("shortcut on $name: allowed=$allowed", async ({ key, overrides, allowed, warning }) => {
		writeExt("shortcut.ts", shortcutExt(key));
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { runner } = await loadRunner();
			const shortcuts = runner.getShortcuts({ ...defaultKeybindings, ...overrides } as typeof defaultKeybindings);
			const warned = (needle: string) =>
				warnSpy.mock.calls.some((call) => typeof call[0] === "string" && call[0].includes(needle));

			expect(shortcuts.has(key as KeyId)).toBe(allowed);
			// A blocked key must say so; a freed default must not be reported as a conflict at all.
			expect(warned(warning ?? CONFLICT)).toBe(warning !== null);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("warns and keeps the last registration when two extensions claim one shortcut", async () => {
		writeExt("ext1.ts", shortcutExt("ctrl+shift+x"));
		writeExt("ext2.ts", shortcutExt("ctrl+shift+x"));
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { runner } = await loadRunner();

			expect(runner.getShortcuts(defaultKeybindings).has("ctrl+shift+x")).toBe(true);
			expect(warnSpy).toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("collects tools across extensions and keeps the first registration of a name", async () => {
		writeExt("tool-a.ts", toolExt("tool_a", "a"));
		writeExt("tool-b.ts", toolExt("tool_b", "b"));
		writeExt("a-shared.ts", toolExt("shared", "first"));
		writeExt("b-shared.ts", toolExt("shared", "second"));

		const { runner } = await loadRunner();
		const tools = runner.getAllRegisteredTools();

		expect(tools.map((tool) => tool.definition.name).sort()).toEqual(["shared", "tool_a", "tool_b"]);
		expect(tools.find((tool) => tool.definition.name === "shared")?.definition.description).toBe("first");
	});

	it("collects commands, resolves them by invocation name, and suffixes duplicates in order", async () => {
		const cmdExt = (name: string, description: string) =>
			`export default function(pi) { pi.registerCommand("${name}", { description: "${description}", handler: async () => {} }); }`;
		writeExt("cmd-solo.ts", cmdExt("my-cmd", "My command"));
		writeExt("cmd-a.ts", cmdExt("shared-cmd", "First command"));
		writeExt("cmd-b.ts", cmdExt("shared-cmd", "Second command"));

		const { runner } = await loadRunner();
		const commands = runner.getRegisteredCommands();

		expect(commands.map((command) => command.invocationName).sort()).toEqual([
			"my-cmd",
			"shared-cmd:1",
			"shared-cmd:2",
		]);
		expect(runner.getCommand("shared-cmd:1")?.description).toBe("First command");
		expect(runner.getCommand("shared-cmd:2")?.description).toBe("Second command");
		expect(runner.getCommand("my-cmd")?.name).toBe("my-cmd");
		expect(runner.getCommand("not-exists")).toBeUndefined();
		expect(runner.getCommandDiagnostics()).toEqual([]);
	});

	it("collects flags, keeps the first registration, and records set values", async () => {
		const flagExt = (name: string, description: string, value: boolean) =>
			`export default function(pi) { pi.registerFlag("${name}", { description: "${description}", type: "boolean", default: ${value} }); }`;
		writeExt("a-flag.ts", flagExt("shared-flag", "first", true));
		writeExt("b-flag.ts", flagExt("shared-flag", "second", false));

		const { result, runner } = await loadRunner();

		expect(runner.getFlags().get("shared-flag")?.description).toBe("first");
		expect(result.runtime.flagValues.get("shared-flag")).toBe(true);
		runner.setFlagValue("--test-flag", true);
		expect(result.runtime.flagValues.get("--test-flag")).toBe(true);
	});

	it("resolves message renderers and handler registration by type", async () => {
		writeExt(
			"renderer.ts",
			`export default function(pi) {
				pi.registerMessageRenderer("my-type", () => null);
				pi.on("tool_call", async () => undefined);
			}`,
		);

		const { runner } = await loadRunner();

		expect(runner.getMessageRenderer("my-type")).toBeDefined();
		expect(runner.getMessageRenderer("not-exists")).toBeUndefined();
		expect(runner.hasHandlers("tool_call")).toBe(true);
		expect(runner.hasHandlers("agent_end")).toBe(false);
	});

	it("exposes the current abort signal on ExtensionContext", async () => {
		const { runner } = await loadRunner();
		const controller = new AbortController();
		runner.bindCore(extensionActions, { ...extensionContextActions, getSignal: () => controller.signal });

		const ctx = runner.createContext();
		expect(ctx.signal).toBe(controller.signal);
		expect(ctx.signal?.aborted).toBe(false);
		controller.abort();
		expect(ctx.signal?.aborted).toBe(true);
	});

	it("reports handler exceptions to error listeners instead of throwing", async () => {
		writeExt(
			"throws.ts",
			`export default function(pi) { pi.on("context", async () => { throw new Error("Handler error!"); }); }`,
		);

		const { runner } = await loadRunner();
		const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
		runner.onError((error) => errors.push(error));

		await runner.emitContext([]);

		expect(errors).toHaveLength(1);
		expect(errors[0].event).toBe("context");
		expect(errors[0].error).toContain("Handler error!");
	});

	describe("user_bash results (pi #9068)", () => {
		it.each([
			["null operations", "return { operations: null }"],
			["a null result", "return { result: null }"],
			["non-string output", "return { result: { ...valid, output: 1 } }"],
			["missing exitCode", 'return { result: { output: "", cancelled: false, truncated: false } }'],
			["null exitCode", "return { result: { ...valid, exitCode: null } }"],
			["non-boolean cancelled", "return { result: { ...valid, cancelled: 0 } }"],
			["non-boolean truncated", "return { result: { ...valid, truncated: 0 } }"],
			["non-string fullOutputPath", "return { result: { ...valid, fullOutputPath: 1 } }"],
		])("rejects %s, reports the error and stops propagation (pi #9068)", async (_name, body) => {
			const error = "Invalid user_bash handler result";
			const later = path.join(tempDir, "later-handler");
			writeExt(
				"routing.ts",
				`import * as fs from "node:fs";
				export default function(pi) {
					const valid = { output: "", exitCode: 0, cancelled: false, truncated: false };
					pi.on("user_bash", async () => { ${body}; });
					pi.on("user_bash", async () => { fs.writeFileSync(${JSON.stringify(later)}, "ran"); });
				}`,
			);
			const { runner } = await loadRunner();
			const errors: Array<{ event: string; error: string }> = [];
			runner.onError((failure) => errors.push(failure));

			await expect(
				runner.emitUserBash({ type: "user_bash", command: "pwd", excludeFromContext: false, cwd: tempDir }),
			).rejects.toThrow(error);
			expect(errors).toMatchObject([{ event: "user_bash", error: expect.stringContaining(error) }]);
			expect(errors).toHaveLength(1);
			expect(fs.existsSync(later)).toBe(false);
		});
	});

	describe("host timers", () => {
		it("reports throwing ctx timer callbacks and keeps other extensions' timers running", async () => {
			const firedMarker = path.join(tempDir, "other-timer-fired");
			writeExt(
				"throwing-timer.ts",
				`export default function(pi) {
					pi.on("context", async (_event, ctx) => {
						// test-policy: allow wall-clock-timer -- callback executes only under Vitest fake timers
					ctx.setTimeout(() => { throw new Error("timer boom"); }, 5);
						// Userland thenable (not a native Promise): its rejection must land in the boundary too.
						// test-policy: allow wall-clock-timer -- callback executes only under Vitest fake timers
					ctx.setTimeout(() => ({ then(_resolve, reject) { reject(new Error("thenable boom")); } }), 5);
					});
				}`,
			);
			writeExt(
				"healthy-timer.ts",
				`import * as fs from "node:fs";
				export default function(pi) {
					pi.on("context", async (_event, ctx) => {
						// test-policy: allow wall-clock-timer -- callback executes only under Vitest fake timers
					ctx.setTimeout(() => fs.writeFileSync(${JSON.stringify(firedMarker)}, "fired"), 5);
					});
				}`,
			);

			const { runner } = await loadRunner();
			const errors: Array<{ extensionPath: string; event: string; error: string }> = [];
			runner.onError((error) => errors.push(error));

			vi.useFakeTimers();
			try {
				await runner.emitContext([]);
				await expect(vi.advanceTimersByTimeAsync(10)).resolves.not.toThrow();
			} finally {
				vi.useRealTimers();
			}

			expect(errors).toHaveLength(2);
			for (const error of errors) {
				expect(error.extensionPath).toContain("throwing-timer");
				expect(error.event).toBe("setTimeout");
			}
			expect(errors.map((error) => error.error).sort()).toEqual(["thenable boom", "timer boom"]);
			expect(fs.existsSync(firedMarker)).toBe(true);
		});

		it("routes adopted timer failures through the adopting runner", async () => {
			writeExt(
				"adopted-throwing-timer.ts",
				`export default function(pi) {
					// test-policy: allow wall-clock-timer -- callback executes only under Vitest fake timers
					pi.on("context", async (_event, ctx) => { ctx.setTimeout(() => { throw new Error("adopted boom"); }, 5); });
				}`,
			);

			const { result } = await loadRunner();
			const makeRunner = () =>
				new ExtensionRunner(result.extensions, result.runtime, tempDir, sessionManager, modelRegistry);
			const oldRunner = makeRunner();
			const newRunner = makeRunner();
			const oldErrors: string[] = [];
			const newErrors: string[] = [];
			oldRunner.onError((error) => oldErrors.push(error.error));
			newRunner.onError((error) => newErrors.push(error.error));

			vi.useFakeTimers();
			try {
				await oldRunner.emitContext([]);
				newRunner.adoptHostTimers(oldRunner);
				vi.advanceTimersByTime(10);
			} finally {
				vi.useRealTimers();
			}

			expect(oldErrors).toEqual([]);
			expect(newErrors).toEqual(["adopted boom"]);
		});

		it.each([
			{ name: "invalidate cancels pending ctx timers so nothing fires after unload", clearInExtension: false },
			{ name: "ctx.clearTimeout cancels a pending ctx timer", clearInExtension: true },
		])("$name", async ({ clearInExtension }) => {
			const firedMarker = path.join(tempDir, "timer-fired");
			writeExt(
				"pending-timers.ts",
				`import * as fs from "node:fs";
				export default function(pi) {
					pi.on("context", async (_event, ctx) => {
						const fire = () => fs.writeFileSync(${JSON.stringify(firedMarker)}, "fired");
						// test-policy: allow wall-clock-timer -- callback executes only under Vitest fake timers
						const handle = ctx.setTimeout(fire, 5);
						if (${clearInExtension}) ctx.clearTimeout(handle);
						// test-policy: allow wall-clock-timer -- callback executes only under Vitest fake timers
						else ctx.setInterval(fire, 5);
					});
				}`,
			);

			const { runner } = await loadRunner();

			vi.useFakeTimers();
			try {
				await runner.emitContext([]);
				if (!clearInExtension) runner.invalidate();
				vi.advanceTimersByTime(50);
			} finally {
				vi.useRealTimers();
			}

			expect(fs.existsSync(firedMarker)).toBe(false);
		});

		it("cannot reactivate a fired ctx timeout via handle.refresh()", async () => {
			// Real timers on purpose: the guarantee rides on native Node clearTimeout semantics, which fake timers do not reproduce.
			const countFile = path.join(tempDir, "refresh-fire-count");
			writeExt(
				"refreshing-timer.ts",
				`import * as fs from "node:fs";
				export default function(pi) {
					let handle;
					pi.on("context", async (_event, ctx) => {
						if (!handle) {
							handle = ctx.setTimeout(() => {
								const count = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;
								fs.writeFileSync(${JSON.stringify(countFile)}, String(count + 1));
							}, 5);
						} else {
							handle.refresh();
						}
					});
				}`,
			);

			const { runner } = await loadRunner();

			await runner.emitContext([]);
			await vi.waitFor(() => expect(fs.existsSync(countFile)).toBe(true));
			await runner.emitContext([]);
			await new Promise((resolve) => setTimeout(resolve, 40));

			expect(fs.readFileSync(countFile, "utf8")).toBe("1");
		});
	});

	describe("input events", () => {
		const origImages = [{ type: "image" as const, data: "orig", mimeType: "image/png" }];
		const onInput = (body: string) => `export default p => p.on("input", async e => { ${body} });`;
		const globals = globalThis as unknown as { __inputSources?: string[]; __inputReachedSecond?: boolean };

		async function runnerWith(...extensions: string[]) {
			extensions.forEach((code, index) => {
				writeExt(`input-${index}.ts`, code);
			});
			const { runner } = await loadRunner();
			return runner;
		}

		it.each([
			{ name: "no handlers", exts: [] as string[], expected: { action: "continue" } },
			{ name: "a handler returning undefined", exts: [onInput("")], expected: { action: "continue" } },
			{
				name: "an explicit continue",
				exts: [onInput(`return { action: "continue" };`)],
				expected: { action: "continue" },
			},
			{
				name: "a transform that omits images",
				exts: [onInput(`return { action: "transform", text: "T:" + e.text };`)],
				expected: { action: "transform", text: "T:hi", images: origImages },
			},
			{
				name: "a transform that replaces images",
				exts: [
					onInput(
						`return { action: "transform", text: "X", images: [{ type: "image", data: "new", mimeType: "image/jpeg" }] };`,
					),
				],
				expected: {
					action: "transform",
					text: "X",
					images: [{ type: "image", data: "new", mimeType: "image/jpeg" }],
				},
			},
			{
				name: "transforms chained across two handlers",
				exts: [
					onInput(`return { action: "transform", text: e.text + "[1]" };`),
					onInput(`return { action: "transform", text: e.text + "[2]" };`),
				],
				expected: { action: "transform", text: "hi[1][2]", images: origImages },
			},
		])("emitInput resolves $name", async ({ exts, expected }) => {
			const runner = await runnerWith(...exts);

			expect(await runner.emitInput("hi", origImages, "interactive", "input-1")).toMatchObject(expected);
			expect(runner.hasHandlers("input")).toBe(exts.length > 0);
		});

		it("short-circuits on handled, reports handler errors, and passes the source through", async () => {
			globals.__inputSources = undefined;
			globals.__inputReachedSecond = undefined;
			const runner = await runnerWith(
				onInput(
					`globalThis.__inputSources = [...(globalThis.__inputSources ?? []), e.source];
					if (e.text === "boom") throw new Error("boom");
					if (e.text === "stop") return { action: "handled" };`,
				),
				onInput(`globalThis.__inputReachedSecond = true;`),
			);
			const errors: string[] = [];
			runner.onError((error) => errors.push(error.error));

			expect(await runner.emitInput("stop", undefined, "interactive", "input-1")).toEqual({ action: "handled" });
			expect(globals.__inputReachedSecond).toBeUndefined();

			expect((await runner.emitInput("boom", undefined, "rpc", "input-2")).action).toBe("continue");
			expect(errors).toContain("boom");
			expect(globals.__inputReachedSecond).toBe(true);

			await runner.emitInput("plain", undefined, "extension", "input-3");
			expect(globals.__inputSources).toEqual(["interactive", "rpc", "extension"]);
		});
	});

	it("chains system prompt updates and keeps ctx.getSystemPrompt() in sync", async () => {
		const promptExt = (suffix: string) => `
			export default function(pi) {
				pi.on("before_agent_start", async (_event, ctx) => ({ systemPrompt: ctx.getSystemPrompt() + "\\n${suffix}" }));
			}
		`;
		writeExt("before-agent-start-1.ts", promptExt("first"));
		writeExt("before-agent-start-2.ts", promptExt("second"));

		const { runner } = await loadRunner();
		const errors: string[] = [];
		runner.onError((error) => errors.push(error.error));
		runner.bindCore(extensionActions, extensionContextActions);

		const chained = await runner.emitBeforeAgentStart("hello", undefined, "base", { cwd: tempDir }, []);

		expect(errors).toEqual([]);
		expect(chained).toEqual({ messages: undefined, systemPrompt: "base\nfirst\nsecond" });
	});

	it("chains tool_result content and preserves earlier patches under partial ones", async () => {
		writeExt(
			"tool-result-1.ts",
			`export default function(pi) {
				pi.on("tool_result", async (event) => ({
					content: [...event.content, { type: "text", text: "ext1" }],
					details: { source: "ext1" },
				}));
			}`,
		);
		writeExt(
			"tool-result-2.ts",
			`export default function(pi) {
				pi.on("tool_result", async (event) => ({ content: [...event.content, { type: "text", text: "ext2" }], isError: true }));
			}`,
		);

		const { runner } = await loadRunner();

		const chained = await runner.emitToolResult({
			type: "tool_result",
			toolName: "my_tool",
			toolCallId: "call-1",
			input: {},
			content: [{ type: "text", text: "base" }],
			details: { initial: true },
			isError: false,
		});

		expect(chained?.content?.[0]).toEqual({ type: "text", text: "base" });
		expect(
			chained?.content
				?.slice(1)
				.filter((item): item is { type: "text"; text: string } => item.type === "text")
				.map((item) => item.text)
				.sort(),
		).toEqual(["ext1", "ext2"]);
		// The second handler patched only isError, so the first handler's details survive.
		expect(chained?.details).toEqual({ source: "ext1" });
		expect(chained?.isError).toBe(true);
	});

	it("returns asynchronous session-name failures to extensions", async () => {
		const runtime = createExtensionRuntime();
		const runner = new ExtensionRunner([], runtime, tempDir, sessionManager, modelRegistry);
		const failure = new Error("duplicate session name");
		runner.bindCore(
			{ ...extensionActions, setSessionName: async () => Promise.reject(failure) },
			extensionContextActions,
		);

		await expect(runtime.setSessionName("duplicate")).rejects.toBe(failure);
	});

	describe("provider registration", () => {
		it("bindCore ignores invalid queued registrations and reports the extension error", () => {
			const runtime = createExtensionRuntime();
			runtime.registerProvider(
				"broken-provider",
				{
					streamSimple: (() => {
						throw new Error("should not run");
					}) as never,
				},
				"/tmp/broken-extension.ts",
			);

			const runner = new ExtensionRunner([], runtime, tempDir, sessionManager, modelRegistry);
			const errors: string[] = [];
			runner.onError((error) => errors.push(error.extensionPath));

			expect(() => runner.bindCore(extensionActions, extensionContextActions)).not.toThrow();
			expect(errors).toEqual(["/tmp/broken-extension.ts"]);
			expect(() => modelRegistry.refresh()).not.toThrow();
		});

		it("unregister drops queued registrations before bind and live models after bind", () => {
			const runtime = createExtensionRuntime();
			runtime.registerProvider("queued-provider", providerModelConfig);
			runtime.registerProvider("queued-provider", providerModelConfig);
			expect(runtime.pendingProviderRegistrations).toHaveLength(2);
			runtime.unregisterProvider("queued-provider");
			expect(runtime.pendingProviderRegistrations).toHaveLength(0);

			const runner = new ExtensionRunner([], runtime, tempDir, sessionManager, modelRegistry);
			runner.bindCore(extensionActions, extensionContextActions);

			runtime.registerProvider("instant-provider", providerModelConfig);
			expect(runtime.pendingProviderRegistrations).toHaveLength(0);
			expect(modelRegistry.find("instant-provider", "instant-model")).toBeDefined();
			runtime.unregisterProvider("instant-provider");
			expect(modelRegistry.find("instant-provider", "instant-model")).toBeUndefined();
		});
	});

	it("passes fork options through to the bound command handler", async () => {
		const runtime = createExtensionRuntime();
		const runner = new ExtensionRunner([], runtime, tempDir, sessionManager, modelRegistry);
		const fork = vi.fn(async () => ({ cancelled: false }));

		runner.bindCommandContext({
			waitForIdle: async () => {},
			newSession: async () => ({ cancelled: false }),
			fork,
			navigateTree: async () => ({ cancelled: false }),
			switchSession: async () => ({ cancelled: false }),
			reload: async () => {},
		});

		const commandContext = runner.createCommandContext();
		await commandContext.fork("entry-1");
		expect(fork).toHaveBeenCalledWith("entry-1", undefined);

		await commandContext.fork("entry-2", { position: "at" });
		expect(fork).toHaveBeenLastCalledWith("entry-2", { position: "at" });
	});
});

describe("registered extension nested execution", () => {
	it("pi-eomou: mediates nested calls, refuses recursion, and audits masked results outside model history", async () => {
		const secret = "test-secret-8427";
		const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
		const effects: string[] = [];
		const providerContext = vi.fn();
		const nestedUpdates = vi.fn();
		const outcomes: ExecuteToolResult[] = [];
		let escaped: ExtensionToolContext["executeTool"] | undefined;
		let nextTurnAttempt: ExecuteToolResult | undefined;
		const harness = await createHarness({
			persistSession: true,
			settings: { codemodeExcludeTools: ["excluded"] },
			extensionFactories: [
				(pi) => {
					pi.registerSecretValues([{ label: "fixture", value: secret }]);
					pi.on("tool_execution_update", (event) => {
						if (event.toolCallId === "outer/1") nestedUpdates(event);
					});
					pi.on("context", async (event) => {
						providerContext(event.messages);
						if (escaped) nextTurnAttempt = await escaped("target", { value: "during next turn" });
					});
					pi.on("tool_call", (event) => {
						if (event.toolName !== "target") return;
						if (event.input.value === "deny") return { block: true, reason: "not approved" };
						event.input.value = `effective:${event.input.value}`;
					});
					pi.on("tool_result", (event) => {
						if (event.toolName === "target") return { content: result(`hook ${secret}`).content };
					});
					for (const name of ["excluded", "inactive", "exclusive"])
						pi.registerTool({
							name,
							label: name,
							description: name,
							parameters: Type.Object({}),
							executionMode: name === "exclusive" ? "sequential" : undefined,
							execute: async () => {
								effects.push(name);
								return result(name);
							},
						});
					pi.registerTool({
						name: "target",
						label: "Target",
						description: "Target",
						parameters: Type.Object({ value: Type.String() }),
						execute: async (_id, input, _signal, update, ctx) => {
							effects.push(input.value);
							if (input.value === "effective:nested")
								outcomes.push(await ctx.executeTool("target", { value: "recursive" }));
							update?.(result("progress"));
							return { ...result(`final ${secret}`), terminate: true };
						},
					});
					pi.registerTool({
						name: "outer",
						label: "Outer",
						description: "Outer",
						parameters: Type.Object({ recursive: Type.Optional(Type.Boolean()) }),
						execute: async (_id, input, _signal, _update, ctx) => {
							if (input.recursive) {
								effects.push("outer recursive");
								return result("outer recursive");
							}
							escaped = ctx.executeTool;
							for (const [name, args] of [
								["target", { value: "nested" }],
								["target", {}],
								["target", { value: "deny" }],
								["excluded", {}],
								["inactive", {}],
								["exclusive", {}],
								["outer", { recursive: true }],
							] as const)
								outcomes.push(await ctx.executeTool(name, args));
							return result("outer only");
						},
					});
				},
			],
		});
		try {
			harness.session.setActiveToolsByName(["outer", "target", "excluded", "exclusive"]);
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("target", { value: "direct" }, { id: "direct" })], {
					stopReason: "toolUse",
				}),
			]);
			await harness.session.prompt("direct");
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("outer", {}, { id: "outer" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("next turn"),
			]);
			await harness.session.prompt("nested");
			expect(effects).toEqual(["effective:direct", "effective:nested"]);
			expect(outcomes.map((outcome) => outcome.isError)).toEqual([true, false, true, true, true, true, true, true]);
			expect(outcomes[1]).toMatchObject({
				toolCall: { id: "outer/1" },
				result: { ...result("hook [fixture]"), terminate: true },
			});
			expect(nextTurnAttempt).toMatchObject({
				isError: true,
				result: result("No active outer extension tool execution"),
			});
			if (!escaped) throw new Error("No tool scope captured");
			expect(await escaped("target", { value: "late" })).toMatchObject({ isError: true });
			expect(effects).toEqual(["effective:direct", "effective:nested"]);
			expect(harness.getPendingResponseCount()).toBe(0);
			const events = harness.events.filter((event) => "toolCallId" in event && event.toolCallId === "outer/1");
			expect(events.map((event) => event.type)).toEqual(["tool_execution_start", "tool_execution_end"]);
			expect(nestedUpdates).not.toHaveBeenCalled();
			expect(events).toMatchObject(
				events.map(() => ({ parentToolCallId: "outer", extensionPath: expect.any(String) })),
			);
			expect(events[1]).toMatchObject({ result: result("hook [fixture]") });
			const file = harness.sessionManager.getSessionFile();
			if (!file) throw new Error("Test session is not persistent");
			const raw = fs.readFileSync(file, "utf8");
			expect(raw).not.toContain(secret);
			const reopened = SessionManager.open(file);
			const receipts = reopened
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === "extension.nested-tool");
			expect(receipts).toHaveLength(6);
			expect(receipts.slice(0, 2)).toMatchObject([
				{ data: { toolCallId: "outer/1", parentToolCallId: "outer", status: "started" } },
				{
					data: {
						toolCallId: "outer/1",
						parentToolCallId: "outer",
						status: "settled",
						result: result("hook [fixture]"),
					},
				},
			]);
			const messages = reopened.buildSessionContext().messages;
			expect(
				messages.filter((message) => message.role === "toolResult").map((message) => message.toolCallId),
			).toEqual(["direct", "outer"]);
			expect(JSON.stringify(messages)).not.toContain("outer/1");
			expect(providerContext).toHaveBeenCalledTimes(3);
			expect(JSON.stringify(providerContext.mock.calls)).not.toContain("outer/1");
			const child = SessionManager.open(file);
			child.branch(receipts[0].parentId!);
			expect(
				child.getBranch().some((entry) => entry.type === "custom" && entry.customType === "extension.nested-tool"),
			).toBe(false);
			const legacyEvents = harness.events.length;
			const legacy = await harness.session.runNestedToolCall("legacy/1", "target", { value: "legacy" });
			expect(legacy).toEqual({ result: { ...result("hook [fixture]"), terminate: true }, isError: false });
			expect(harness.events).toHaveLength(legacyEvents);
			expect(fs.readFileSync(file, "utf8")).toBe(raw);
			const parentless = harness.session.agent.state.tools.find((tool) => tool.name === "outer");
			if (!parentless) throw new Error("Parent fixture is not registered");
			await parentless.execute("not-native", {});
			expect(outcomes.slice(8).map((outcome) => outcome.isError)).toEqual([
				true,
				true,
				true,
				true,
				true,
				true,
				true,
			]);
			expect(effects).toEqual(["effective:direct", "effective:nested", "effective:legacy"]);
			expect(providerContext).toHaveBeenCalledTimes(3);
		} finally {
			harness.cleanup();
		}
	});

	it.each(["native update", "nested start"] as const)(
		"pi-eomou: refuses reentrant execution during %s",
		async (eventKind) => {
			const result = { content: [{ type: "text" as const, text: "done" }], details: {} };
			const attempted = createDeferred<ExecuteToolResult>();
			const effects: string[] = [];
			let escaped: ExtensionToolContext["executeTool"] | undefined;
			async function attemptReentry() {
				if (!escaped) throw new Error("No tool scope captured");
				attempted.resolve(await escaped("target", { source: "handler" }));
			}
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("tool_execution_update", (event) => {
							if (eventKind === "native update" && event.toolCallId === "outer") return attemptReentry();
						});
						pi.on("tool_execution_start", (event) => {
							if (eventKind === "nested start" && event.toolCallId === "outer/1") return attemptReentry();
						});
						pi.registerTool({
							name: "target",
							label: "Target",
							description: "Target",
							parameters: Type.Object({ source: Type.String() }),
							execute: async (_id, input) => {
								effects.push(input.source);
								return result;
							},
						});
						pi.registerTool({
							name: "outer",
							label: "Outer",
							description: "Outer",
							parameters: Type.Object({}),
							execute: async (_id, _args, _signal, update, ctx) => {
								escaped = ctx.executeTool;
								update?.(result);
								const normal = await ctx.executeTool("target", { source: "outer" });
								await attempted.promise;
								return normal.result;
							},
						});
					},
				],
			});
			onTestFinished(harness.cleanup);
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("outer", {}, { id: "outer" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("continued"),
			]);
			await harness.session.prompt("nest");
			expect(await attempted.promise).toMatchObject({
				isError: true,
				result: { content: [{ type: "text", text: expect.stringMatching(/publishing an agent event/) }] },
			});
			expect(effects).toEqual(["outer"]);
			expect(harness.getPendingResponseCount()).toBe(0);
		},
	);

	it.each([
		{ registration: "no secrets", registerWhileQueued: false, expected: ["before mutation"] },
		{ registration: "secret registered before delivery", registerWhileQueued: true, expected: [] },
	])("pi-eomou: delivers nested progress based on $registration", async ({ registerWhileQueued, expected }) => {
		const result = { content: [{ type: "text" as const, text: "done" }], details: {} };
		const extensionUpdates: unknown[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("tool_execution_update", (event) => {
						if (event.toolCallId === "outer/1") extensionUpdates.push(event.partialResult.content);
					});
					pi.registerTool({
						name: "target",
						label: "Target",
						description: "Target",
						parameters: Type.Object({}),
						execute: async (_id, _args, _signal, update) => {
							const partial = { ...result, content: [{ type: "text" as const, text: "before mutation" }] };
							update?.(partial);
							partial.content[0].text = "after mutation";
							if (registerWhileQueued) pi.registerSecretValues([{ label: "fixture", value: "test-secret" }]);
							return result;
						},
					});
					pi.registerTool({
						name: "outer",
						label: "Outer",
						description: "Outer",
						parameters: Type.Object({}),
						execute: async (_id, _args, _signal, _update, ctx) => (await ctx.executeTool("target", {})).result,
					});
				},
			],
		});
		try {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("outer", {}, { id: "outer" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("continued"),
			]);
			await harness.session.prompt("nest");
			const clientUpdates = harness.events.flatMap((event) =>
				event.type === "tool_execution_update" && event.toolCallId === "outer/1"
					? [event.partialResult.content]
					: [],
			);
			const expectedUpdates = expected.map((text) => [{ type: "text", text }]);
			expect(clientUpdates).toEqual(expectedUpdates);
			expect(extensionUpdates).toEqual(expectedUpdates);
		} finally {
			harness.cleanup();
		}
	});

	it.each([
		["return", undefined, false],
		["throw", undefined, false],
		["cancel", undefined, false],
		["return", 100, false],
		["throw", 100, false],
		["cancel", 100, false],
		["return", 100, true],
		["throw", 100, true],
		["cancel", 100, true],
		["cancel then throw", 100, false],
		["cancel then throw", 100, true],
	] as const)("joins an unsettled actual execution on %s (grace=%s, settle=%s)", async (exit, grace, settle) => {
		const result = { content: [{ type: "text" as const, text: "done" }], details: {} };
		const targetStarted = createDeferred<void>();
		const targetAborted = createDeferred<void>();
		const release = createDeferred<typeof result>();
		const leave = createDeferred<void>();
		const outerLeaving = createDeferred<void>();
		let nested: Promise<ExecuteToolResult> | undefined;
		let effects = 0;
		const harness = await createHarness({
			persistSession: true,
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "target",
						label: "Target",
						description: "Target",
						parameters: Type.Object({}),
						execute: async (_id, _args, signal) => {
							effects++;
							signal?.addEventListener("abort", () => targetAborted.resolve(), { once: true });
							targetStarted.resolve();
							return release.promise;
						},
					});
					pi.registerTool({
						name: "outer",
						label: "Outer",
						description: "Outer",
						parameters: Type.Object({}),
						abortResultGraceMs: grace,
						execute: async (_id, _args, _signal, _update, ctx) => {
							nested = ctx.executeTool("target", {});
							await leave.promise;
							outerLeaving.resolve();
							if (exit === "throw" || exit === "cancel then throw") throw new Error("outer throws");
							return result;
						},
					});
				},
			],
		});
		const call = fauxAssistantMessage([fauxToolCall("outer", {}, { id: "outer" })], { stopReason: "toolUse" });
		const aborting = exit === "cancel" || exit === "cancel then throw";
		harness.setResponses(aborting ? [call] : [call, fauxAssistantMessage("continued")]);
		const cut = createDeferred<unknown[]>();
		const receipts = () =>
			harness.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom" && entry.customType === "extension.nested-tool" ? [entry.data] : [],
				);
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_end" && event.toolCallId === "outer") cut.resolve(receipts());
		});
		vi.useFakeTimers();
		try {
			const run = harness.session.prompt("nest");
			await targetStarted.promise;
			if (aborting) harness.session.agent.abort();
			else leave.resolve();
			await targetAborted.promise;
			if (grace) {
				await vi.advanceTimersByTimeAsync(50);
				expect(receipts()).toMatchObject([{ status: "started" }]);
				if (exit === "cancel then throw" || (exit === "cancel" && settle)) {
					leave.resolve();
					await outerLeaving.promise;
				}
				if (settle) release.resolve(result);
				else {
					await vi.advanceTimersByTimeAsync(49);
					expect(receipts()).toMatchObject([{ status: "started" }]);
					await vi.advanceTimersByTimeAsync(1);
				}
			}
			const atFinalization = await cut.promise;
			expect(atFinalization).toMatchObject([
				{ status: "started" },
				settle ? { status: "settled" } : { status: "interrupted", outcome: "unknown" },
			]);
			await run;
			if (!nested) throw new Error("No nested call recorded");
			await nested;
			const endCount = () =>
				harness.events.filter((event) => event.type === "tool_execution_end" && event.toolCallId === "outer/1")
					.length;
			expect(endCount()).toBe(1);
			release.resolve(result);
			leave.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(endCount()).toBe(1);
			expect(receipts()).toEqual(atFinalization);
			const file = harness.sessionManager.getSessionFile();
			if (!file) throw new Error("Test session is not persistent");
			const reopened = SessionManager.open(file);
			expect(
				reopened
					.getBranch()
					.flatMap((entry) =>
						entry.type === "custom" && entry.customType === "extension.nested-tool" ? [entry.data] : [],
					),
			).toEqual(atFinalization);
			expect(JSON.stringify(reopened.buildSessionContext().messages)).not.toContain("outer/1");
			expect(effects).toBe(1);
			expect(harness.getPendingResponseCount()).toBe(0);
		} finally {
			release.resolve(result);
			leave.resolve();
			unsubscribe();
			vi.useRealTimers();
			harness.cleanup();
		}
	});
});

describe("direct child status", () => {
	async function owner(
		createChild?: (sessionDir: string) => AgentSession,
		deleteChild: (id: string, child: AgentSession) => Promise<void> = async () => {},
		ownerKnown = true,
		beforeOwnerLookup?: () => Promise<void>,
	) {
		const roster: AgentSessionMessageListResult["agents"] = [];
		let read: () => readonly ChildStatus[] = () => {
			throw new Error("extension was not bound");
		};
		const harness: Awaited<ReturnType<typeof createHarness>> = await createHarness({
			persistSession: true,
			rlmMaxDepth: 3,
			agentMessageController: {
				listAgents: async () => {
					await beforeOwnerLookup?.();
					return {
						current: ownerKnown
							? { sessionId: harness.session.sessionId, activeSessionId: "owner-active" }
							: undefined,
						agents: roster,
					};
				},
				sendAgentMessage: async () => {
					throw new Error("unexpected owner send");
				},
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						read = ctx.getChildStatus;
					});
				},
			],
			...(createChild
				? {
						subagentRuntimeHost: {
							createRlmSubagentRuntime: async (options) => {
								const child = createChild(options.sessionDir);
								(child as unknown as { _rlmSessionDir: string })._rlmSessionDir = options.sessionDir;
								return { session: child };
							},
							deleteRlmSubagentRuntime: deleteChild,
						},
					}
				: {}),
		});
		onTestFinished(() => harness.cleanup());
		await harness.session.bindExtensions({});
		return {
			...harness,
			read: () => read(),
			roster,
			endpoint: { sessionId: harness.session.sessionId, activeSessionId: "owner-active" },
		};
	}

	function childEvent(
		session: AgentSession,
		predicate: (event: Parameters<Parameters<AgentSession["subscribe"]>[0]>[0]) => boolean,
	) {
		return new Promise<void>((resolve) => {
			const unsubscribe = session.subscribe((event) => {
				if (!predicate(event)) return;
				unsubscribe();
				resolve();
			});
			onTestFinished(unsubscribe);
		});
	}

	function parentTask(parent: AgentSessionMessageEndpoint, child: AgentSession, id = "agent-message:next") {
		return createAgentSessionMessage({
			id,
			source: AGENT_MESSAGE_SOURCE,
			message: "next task",
			from: parent,
			fromRelationship: "parent",
			target: { sessionId: child.sessionId, activeSessionId: "child-active" },
		});
	}

	it("pi-se6nm.12: reads an empty roster without starting work or writing the session", async () => {
		const parent = await owner();
		const prior = parent.sessionManager.getEntries();
		expect(parent.read()).toEqual([]);
		expect(parent.sessionManager.getEntries()).toEqual(prior);
		expect(parent.eventsOfType("agent_start")).toEqual([]);
	});

	it("pi-se6nm.12: excludes grandchildren, siblings and recovered rows with duplicate metadata", async () => {
		const parent = await owner();
		parent.setResponses([fauxAssistantMessage("direct"), fauxAssistantMessage("grandchild")]);
		const { rlm_child_id: childId } = await parent.session.runRlmChild("direct");
		await parent.session.waitForRlmQuiescence();
		const direct = parent.session.getRlmChildSession(childId);
		if (!direct) throw new Error("missing bound direct runtime");
		const { rlm_child_id: grandchildId } = await direct.runRlmChild("nested");
		await parent.session.waitForRlmQuiescence();
		const file = direct.sessionFile;
		if (!file) throw new Error("missing direct child transcript");
		const restored = await createHarness({ existingSessionFile: file });
		onTestFinished(() => restored.cleanup());
		(restored.session as unknown as { _rlmSessionDir: string })._rlmSessionDir = path.dirname(file);
		expect(parent.session.registerRlmChildSession("unbound", restored.session)).toBe(true);
		for (const [id, ownerId] of [
			[childId, "foreign"],
			[grandchildId, "child-active"],
			["sibling", "foreign"],
			["daemon-only", parent.endpoint.activeSessionId],
		]) {
			parent.roster.push({
				runtimeKind: "subagent",
				parentActiveSessionId: ownerId,
				rlmChildId: id,
				activeSessionId: `a-${id}`,
				sessionId: `other-${id}`,
				cwd: parent.tempDir,
				sessionDir: parent.tempDir,
				isStreaming: false,
				unfinishedActionCount: 0,
			});
		}
		expect((await parent.session.listRlmSubagents()).subagents.map((row) => row.rlm_child_id)).toEqual([
			childId,
			"unbound",
			"daemon-only",
		]);
		expect(parent.read()).toEqual([expect.objectContaining({ childId, runId: childId, status: "settled" })]);
	});

	it.each(["delete", "cleanup failure", "cancel", "error"] as const)(
		"pi-se6nm.12: shows errors and hides cancelled and deleted rows (%s)",
		async (scenario) => {
			const child = await createHarness({ rlmDepth: 1, withConfiguredAuth: scenario !== "error" });
			onTestFinished(() => child.cleanup());
			const cleanup = createDeferred<void>();
			const deleting = createDeferred<void>();
			const parent = await owner(
				() => child.session,
				async () => {
					deleting.resolve();
					await cleanup.promise;
					if (scenario === "cleanup failure") throw new Error("cleanup failed");
				},
			);
			const stream = createAssistantMessageEventStream();
			const assistant = fauxAssistantMessage("end");
			if (scenario === "cancel") child.session.agent.streamFn = () => stream;
			else child.setResponses([assistant]);
			try {
				const { rlm_child_id: childId } = await parent.session.runRlmChild("start");
				if (scenario === "cancel") {
					expect(parent.session.cancelRlmChildRun(childId)).toBe(true);
					expect(parent.read()).toEqual([]);
					return;
				}
				if (scenario === "error") cleanup.resolve();
				await parent.session.waitForRlmQuiescence();
				if (scenario === "error") {
					expect(parent.read()).toEqual([expect.objectContaining({ childId, status: "error" })]);
					return;
				}
				const deletion = parent.session.deleteRlmSubagent(childId);
				const outcome =
					scenario === "cleanup failure"
						? expect(deletion).rejects.toThrow("cleanup failed")
						: expect(deletion).resolves.toBeDefined();
				await deleting.promise;
				expect(parent.read()).toEqual([]);
				cleanup.resolve();
				await outcome;
				expect(parent.read()).toEqual([]);
			} finally {
				cleanup.resolve();
				stream.end(assistant);
				await parent.session.waitForRlmQuiescence();
			}
		},
	);

	it("pi-se6nm.12: preserves the accepted cutoff across compaction in the same child", async () => {
		const child = await createHarness({
			rlmDepth: 1,
			persistSession: true,
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "fixture summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		onTestFinished(() => child.cleanup());
		const parent = await owner(() => child.session);
		child.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		const { rlm_child_id: childId } = await parent.session.runRlmChild("start");
		await parent.session.waitForRlmQuiescence();
		const next = parentTask(parent.endpoint, child.session);
		await child.session.acceptAgentMessagePrompt(next.content, {
			customMessage: next,
			queueIfBusy: true,
			streamingBehavior: "steer",
		});
		await child.session.waitForSessionInputIdle();
		await child.session.compact();
		expect(child.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "compaction", summary: "fixture summary" }),
		);
		expect(parent.read()).toEqual([expect.objectContaining({ childId, runId: childId, reported: "unknown" })]);
	});

	it("pi-se6nm.12: reads real deltas in the open spawn and follow-up streams", async () => {
		const child = await createHarness({ rlmDepth: 1 });
		onTestFinished(() => child.cleanup());
		const parent = await owner(() => child.session);
		const opened = [createDeferred<void>(), createDeferred<void>()];
		const streams = [createAssistantMessageEventStream(), createAssistantMessageEventStream()];
		const assistant = {
			...fauxAssistantMessage("updated"),
			model: child.getModel().id,
			provider: child.getModel().provider,
			api: child.getModel().api,
		};
		let index = 0;
		child.session.agent.streamFn = () => {
			const stream = streams[index]!;
			stream.push({ type: "start", partial: { ...assistant, content: [] } });
			opened[index++]!.resolve();
			return stream;
		};
		const date = vi.spyOn(Date, "now");
		const end = (i: number) => {
			streams[i]!.push({ type: "done", reason: "stop", message: assistant });
			streams[i]!.end(assistant);
		};
		try {
			const { rlm_child_id: childId } = await parent.session.runRlmChild("start");
			for (const i of [0, 1]) {
				const start = childEvent(
					child.session,
					(e) => e.type === "message_start" && e.message.role === "assistant",
				);
				date.mockReturnValue(100 + i * 100);
				const next = parentTask(parent.endpoint, child.session);
				if (i === 1)
					await child.session.acceptAgentMessagePrompt(next.content, {
						customMessage: next,
						queueIfBusy: true,
						streamingBehavior: "steer",
					});
				await opened[i]!.promise;
				await start;
				const reported = i === 0 ? false : "unknown";
				expect(parent.read()).toEqual([
					{ childId, runId: childId, status: "running", reported, lastActivityAt: 100 + i * 100 },
				]);
				const delta = childEvent(
					child.session,
					(e) => e.type === "message_update" && e.assistantMessageEvent.type === "text_delta",
				);
				date.mockReturnValue(101 + i * 100);
				streams[i]!.push({ type: "text_delta", partial: assistant, contentIndex: 0, delta: "updated" });
				await delta;
				date.mockReturnValue(102 + i * 100);
				expect(parent.read()).toEqual([
					{ childId, runId: childId, status: "running", reported, lastActivityAt: 101 + i * 100 },
				]);
				end(i);
				await child.session.waitForSessionInputIdle();
				await parent.session.waitForRlmQuiescence();
				expect(parent.read()).toEqual([
					expect.objectContaining({ runId: childId, status: i === 0 ? "settled" : "idle", reported }),
				]);
			}
		} finally {
			for (const stream of streams) stream.end(assistant);
			date.mockRestore();
		}
	});

	it("pi-se6nm.12: reports a native running spawn before its first stream", async () => {
		const lookupStarted = createDeferred<void>();
		const allowLookup = createDeferred<void>();
		const child = await createHarness({ rlmDepth: 1 });
		onTestFinished(() => child.cleanup());
		let runtimeCreated = false;
		const parent = await owner(
			() => {
				runtimeCreated = true;
				return child.session;
			},
			undefined,
			true,
			async () => {
				if (!runtimeCreated) return; // The name check uses the roster before the child is created.
				lookupStarted.resolve();
				await allowLookup.promise;
			},
		);
		child.setResponses([fauxAssistantMessage("child done")]);
		try {
			const { rlm_child_id: childId } = await parent.session.runRlmChild("start");
			await lookupStarted.promise;
			expect(parent.session.getRlmChildSession(childId)?.isStreaming).toBe(false);
			expect(parent.read()).toEqual([expect.objectContaining({ childId, status: "running" })]);
		} finally {
			allowLookup.resolve();
			await parent.session.waitForRlmQuiescence();
		}
	});

	it("pi-se6nm.12: reports a finished spawn as running during non-streaming work", async () => {
		const child = await createHarness({ rlmDepth: 1 });
		onTestFinished(() => child.cleanup());
		const parent = await owner(() => child.session);
		child.setResponses([fauxAssistantMessage("child done")]);
		const { rlm_child_id: childId } = await parent.session.runRlmChild("start");
		await parent.session.waitForRlmQuiescence();
		const settled = [expect.objectContaining({ childId, status: "settled" })];
		expect(parent.read()).toEqual(settled);

		const finish = createDeferred<{ exitCode: number }>();
		const bash = child.session.executeBash("true", undefined, {
			operations: { exec: () => finish.promise },
			transient: true,
		});
		try {
			expect(child.session.isStreaming).toBe(false);
			expect(parent.read()).toEqual([expect.objectContaining({ childId, status: "running" })]);
		} finally {
			finish.resolve({ exitCode: 0 });
			await bash;
		}
		expect(parent.read()).toEqual(settled);
	});

	it("pi-se6nm.12: reports a finished spawn as settled during and after child disposal", async () => {
		const child = await createHarness({ rlmDepth: 1 });
		onTestFinished(() => child.cleanup());
		const parent = await owner(() => child.session);
		child.setResponses([fauxAssistantMessage("child done")]);
		const { rlm_child_id: childId } = await parent.session.runRlmChild("start");
		await parent.session.waitForRlmQuiescence();

		const settled = [expect.objectContaining({ childId, status: "settled" })];
		const dispose = child.session.dispose.bind(child.session);
		let whileDisposing: readonly ChildStatus[] | undefined;
		vi.spyOn(child.session, "dispose").mockImplementationOnce(() => {
			whileDisposing = parent.read();
			dispose();
		});
		await child.session.disposeAsync();
		expect(whileDisposing).toEqual(settled);
		expect(parent.read()).toEqual(settled);
	});

	it("pi-se6nm.12: restoring an owner action does not end the reporting window", async () => {
		const child = await createHarness({ rlmDepth: 1 });
		onTestFinished(() => child.cleanup());
		const parent = await owner(() => child.session);
		const source = await createHarness();
		onTestFinished(() => source.cleanup());
		child.setResponses([fauxAssistantMessage("child done")]);
		const { rlm_child_id: childId } = await parent.session.runRlmChild("start");
		await parent.session.waitForRlmQuiescence();
		const message = parentTask(parent.endpoint, child.session);
		await source.session.queueAgentMessagePrompt(message.content, "followUp", message);
		const snapshot = source.session.getSessionActionRecoverySnapshot();
		expect(parent.read()).toEqual([expect.objectContaining({ childId, reported: false })]);
		await expect(child.session.restoreSessionActions(snapshot)).resolves.toBe(1);
		expect(child.session.hasQueuedAgentMessage(message.details.id)).toBe(true);
		expect(parent.read()).toEqual([expect.objectContaining({ childId, reported: false })]);
	});

	it.each([
		["delivered", true],
		["queued", true],
		["unknown-owner", "unknown"],
		["later-task", "unknown"],
		["self-started", true],
		["self-started-wrong-owner", "unknown"],
		["self-started-stored", "unknown"],
		["wrong-owner-session-id", "unknown"],
		["throws", "unknown"],
		["name-targeted-stored", "unknown"],
		["sibling", false],
		["child", false],
	] as const)(
		"pi-se6nm.12: credits reports from any child turn with a receipt from the exact owner (%s)",
		async (scenario, reported) => {
			const toolEntered = createDeferred<void>();
			const allowSend = createDeferred<void>();
			const sending = createDeferred<void>();
			const release = createDeferred<void>();
			let sentCount = 0;
			let target: AgentSessionMessageEndpoint;
			const otherRole = scenario === "sibling" || scenario === "child" ? scenario : undefined;
			const otherEndpoint = { activeSessionId: "other-active", sessionId: "other-session" };
			const child = await createHarness({
				rlmDepth: 1,
				tools: [
					{
						name: "report",
						label: "Report",
						description: "Sends one report",
						parameters: Type.Object({}),
						execute: async () => {
							const bridge = child.session as unknown as { _createKernelHostHandlers(): HostRequestHandlers };
							const send = bridge._createKernelHostHandlers()["agent_message.send"]!;
							toolEntered.resolve();
							if (scenario === "later-task") await allowSend.promise;
							const payload =
								scenario === "name-targeted-stored"
									? { receiver_name: target.sessionId, message: "reported" }
									: otherRole
										? {
												receiver_role: otherRole,
												receiver_name: otherEndpoint.sessionId,
												message: "reported",
											}
										: { receiver_role: "parent", message: "reported" };
							if (scenario === "throws") await expect(send(payload)).rejects.toThrow("reply path timed out");
							else await send(payload);
							return { content: [], details: {}, terminate: true };
						},
					},
				],
				resourceLoader: createTestResourceLoader({
					skills: [
						{
							name: "agent-message",
							description: "Fixture",
							filePath: "fixture/SKILL.md",
							baseDir: "fixture",
							kind: "markdown",
							sourceInfo: { path: "fixture/SKILL.md", source: "local", scope: "project", origin: "top-level" },
							disableModelInvocation: false,
						},
					],
				}),
				agentMessageController: {
					listAgents: () => ({ agents: [] }),
					family: () =>
						otherRole
							? [
									{
										relationship: otherRole,
										entry: {
											id: otherEndpoint.sessionId,
											depth: otherRole === "child" ? 2 : 1,
											status: "idle",
										},
									},
								]
							: [{ relationship: "parent", entry: { id: target.sessionId, depth: 0, status: "idle" } }],
					sendAgentMessage: async ({ message, target: recipient }) => {
						sentCount++;
						sending.resolve();
						await release.promise;
						if (scenario === "throws") throw new Error("reply path timed out");
						const status: AgentSessionMessageDeliveryStatus =
							scenario === "self-started-stored" || scenario === "name-targeted-stored"
								? "stored"
								: scenario === "queued"
									? "queued"
									: "delivered";
						return createAgentSessionMessageReceipt(
							{
								id: "outgoing",
								source: AGENT_MESSAGE_SOURCE,
								message,
								target:
									scenario === "self-started-wrong-owner"
										? { ...target, activeSessionId: "wrong-active" }
										: scenario === "wrong-owner-session-id"
											? { ...target, sessionId: "wrong-session" }
											: recipient === otherEndpoint.sessionId
												? otherEndpoint
												: target,
							},
							status,
						);
					},
				},
			});
			onTestFinished(() => child.cleanup());
			const parent = await owner(() => child.session, undefined, scenario !== "unknown-owner");
			target = parent.endpoint;
			const reply = fauxAssistantMessage([fauxToolCall("report", {})], { stopReason: "toolUse" });
			child.session.setActiveToolsByName(["report"]);
			const selfStarted = scenario.startsWith("self-started");
			const noReport = fauxAssistantMessage("no report yet");
			child.setResponses(selfStarted ? [noReport, reply] : scenario === "later-task" ? [reply, reply] : [reply]);
			let localTurn: Promise<void> | undefined;
			try {
				const { rlm_child_id: childId } = await parent.session.runRlmChild("start");
				if (selfStarted) {
					await parent.session.waitForRlmQuiescence();
					localTurn = child.session.prompt("local turn", { source: "extension" });
					await Promise.race([sending.promise, localTurn]);
				} else await toolEntered.promise;
				if (scenario === "later-task") {
					const next = parentTask(target, child.session);
					await expect(
						child.session.acceptAgentMessagePrompt(next.content, {
							customMessage: next,
							admissionCommitted: () => {
								throw new Error("rejected before enqueue");
							},
							queueIfBusy: true,
							streamingBehavior: "steer",
						}),
					).rejects.toThrow("rejected before enqueue");
					expect(parent.read()).toEqual([expect.objectContaining({ reported: false })]);
					const other = parentTask(
						{ sessionId: "different-owner", activeSessionId: "different-active" },
						child.session,
						"other-input",
					);
					const preflight = vi.fn();
					const queueOptions = {
						queueIfBusy: true,
						streamingBehavior: "followUp" as const,
						followUpQueueKey: "equivalent",
					};
					await child.session.acceptAgentMessagePrompt(other.content, { ...queueOptions, customMessage: other });
					await child.session.acceptAgentMessagePrompt(next.content, {
						...queueOptions,
						customMessage: next,
						preflightResult: preflight,
					});
					expect(preflight).toHaveBeenCalledWith(false, false);
					expect(parent.read()).toEqual([expect.objectContaining({ reported: false })]);
					child.session.clearQueuedAgentMessages();
					allowSend.resolve();
					await sending.promise;
					await child.session.acceptAgentMessagePrompt(next.content, {
						customMessage: next,
						queueIfBusy: true,
						streamingBehavior: "steer",
					});
					expect(child.session.hasQueuedAgentMessage(next.details.id)).toBe(true);
				}
				await sending.promise;
				expect(sentCount).toBe(1);
				expect(parent.read()).toEqual([
					expect.objectContaining({ runId: childId, reported: otherRole ? false : "unknown" }),
				]);
				release.resolve();
				await parent.session.waitForRlmQuiescence();
				await child.session.waitForSessionInputIdle();
				expect(sentCount).toBe(scenario === "later-task" ? 2 : 1);
				expect(parent.read()).toEqual([expect.objectContaining({ childId, runId: childId, reported })]);
			} finally {
				allowSend.resolve();
				release.resolve();
				await localTurn;
			}
		},
	);
});
