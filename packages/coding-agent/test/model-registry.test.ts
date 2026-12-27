import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import { getApiProvider, getModels } from "@earendil-works/pi-ai";
import { getOAuthProvider, registerOAuthProvider, unregisterOAuthProvider } from "@earendil-works/pi-ai/oauth";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.js";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { getBundledModels } from "../src/core/bundled-model-catalog.js";
import { ModelRegistry, type ProviderConfigInput } from "../src/core/model-registry.js";
import { findSessionModelWithReadinessWait } from "../src/core/model-resolver.js";
import { InProcessAgentConnection } from "../src/modes/agent-connection/in-process-agent-connection.js";
import { createDeferred } from "./suite/scheduling.js";

const realFetch = globalThis.fetch;

describe("ModelRegistry", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-test-model-registry-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = join(tempDir, "models.json");
		authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	function providerConfig(
		baseUrl: string,
		models: Array<{ id: string; name?: string }>,
		api: string = "anthropic-messages",
	): ProviderConfigInput {
		return {
			baseUrl,
			apiKey: "TEST_KEY",
			api: api as Api,
			models: models.map((m) => ({
				id: m.id,
				name: m.name ?? m.id,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100000,
				maxTokens: 8000,
			})),
		};
	}

	function writeModelsJson(providers: Record<string, ReturnType<typeof providerConfig>>) {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	function getModelsForProvider(registry: ModelRegistry, provider: string) {
		return registry.getAll().filter((m) => m.provider === provider);
	}

	function toShPath(value: string): string {
		// Single pass: backslashes become separators and quotes are escaped, so no
		// escape sequence can be produced and then re-escaped by a later pass.
		return value.replace(/[\\"]/g, (ch) => (ch === "\\" ? "/" : '\\"'));
	}

	function overrideConfig(baseUrl: string, headers?: Record<string, string>) {
		return { baseUrl, ...(headers && { headers }) };
	}

	function writeRawModelsJson(providers: Record<string, unknown>) {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers }));
	}

	it.each([undefined, "https://alias.invalid"])("copies live source rows with base URL %s", (baseUrl) => {
		const source = (ids: string[]) =>
			providerConfig(
				"https://source.invalid",
				ids.map((id) => ({ id })),
			);
		writeModelsJson({ source: source(["one", "two"]) });
		const registry = ModelRegistry.create(authStorage, modelsJsonPath);
		const fetch = vi.fn(() => {
			throw new Error("unexpected request");
		});
		vi.stubGlobal("fetch", fetch);
		registry.registerProvider("copy", { modelsFrom: "source", api: "copy-api", baseUrl });
		const check = (ids: string[]) => {
			const rows = getModelsForProvider(registry, "source");
			expect(rows.map((row) => row.id)).toEqual(ids);
			expect(getModelsForProvider(registry, "copy")).toEqual(
				rows.map((row) => ({ ...row, provider: "copy", api: "copy-api", baseUrl: baseUrl ?? row.baseUrl })),
			);
		};
		check(["one", "two"]);
		writeModelsJson({ source: source(["two", "custom"]) });
		registry.refresh();
		check(["two", "custom"]);
		registry.registerProvider("copy", { modelsFrom: "missing", api: "copy-api" });
		expect(getModelsForProvider(registry, "copy")).toEqual([]);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("preserves the copy's routing when re-registering only modelsFrom", () => {
		writeModelsJson({
			source: providerConfig("https://source.invalid", [{ id: "old" }]),
			replacement: providerConfig("https://replacement.invalid", [{ id: "new" }]),
		});
		const registry = ModelRegistry.create(authStorage, modelsJsonPath);
		const routing = { api: "copy-api", baseUrl: "https://copy.invalid" };
		registry.registerProvider("copy", { modelsFrom: "source", ...routing, apiKey: "COPY_TEST_KEY" });
		registry.registerProvider("copy", { modelsFrom: "replacement" });
		const rows = getModelsForProvider(registry, "copy");
		expect(rows).toMatchObject([{ id: "new", ...routing }]);
		registry.refresh();
		expect(getModelsForProvider(registry, "copy")).toEqual(rows);
	});

	it.each(["combined", "successive"])("rejects %s models and modelsFrom without changing the registry", (mode) => {
		const registry = ModelRegistry.create(authStorage, modelsJsonPath);
		const initial = providerConfig("https://local.invalid", [{ id: "kept" }]);
		registry.registerProvider("copy", initial);
		const before = getModelsForProvider(registry, "copy");
		const conflicting = {
			modelsFrom: "anthropic",
			api: "invalid-copy",
			streamSimple: vi.fn(),
			...(mode === "combined" ? initial : {}),
		};
		expect(() => registry.registerProvider("copy", conflicting)).toThrow(/modelsFrom/);
		expect(getModelsForProvider(registry, "copy")).toEqual(before);
		registry.refresh();
		expect(getModelsForProvider(registry, "copy")).toEqual(before);
	});

	it.each(["self", "chain", "reverse chain", "cycle"])("rejects modelsFrom %s", (mode) => {
		const registry = ModelRegistry.create(authStorage, modelsJsonPath);
		if (mode === "chain") registry.registerProvider("source", { modelsFrom: "anthropic" });
		if (mode === "reverse chain") registry.registerProvider("other", { modelsFrom: "copy" });
		if (mode === "cycle") registry.registerProvider("source", { modelsFrom: "copy" });
		expect(() =>
			registry.registerProvider("copy", {
				modelsFrom: mode === "self" ? "copy" : "source",
				api: "copy-api",
				streamSimple: vi.fn(),
			}),
		).toThrow(/modelsFrom/);
		expect(getModelsForProvider(registry, "copy")).toEqual([]);
	});

	describe("models.json discovery (pi-3ctln)", () => {
		let server: Server;
		let baseUrl: string;
		let requests: IncomingMessage[];
		let respond: (response: ServerResponse) => void;
		const catalog = { data: [{ id: "remote" }] };
		const defaults = {
			contextWindow: 210000,
			maxTokens: 22000,
			reasoning: true,
			input: ["image"],
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
		};
		function configure(fields: Record<string, unknown> = {}) {
			writeRawModelsJson({
				discovery: { baseUrl, api: "openai-completions", apiKey: "dummy-key", discover: {}, ...fields },
			});
		}
		beforeEach(async () => {
			vi.stubEnv("PI_OFFLINE", "0");
			requests = [];
			respond = (response) => response.end(JSON.stringify(catalog));
			server = createServer((request, response) => {
				requests.push(request);
				respond(response);
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
			const localFetch = globalThis.fetch;
			vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
				url === `${baseUrl}/models` ? localFetch(url, init) : Promise.resolve(new Response(null, { status: 404 })),
			);
		});
		afterEach(async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
			vi.restoreAllMocks();
		});
		it("TM-41 loads a discovered model into available and RLM lists with a five-second request limit", async () => {
			configure({ modelOverrides: { remote: { headers: { "X-Override": "yes" } } } });
			const timeout = vi.spyOn(AbortSignal, "timeout");
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			expect(registry.getError()).toBeUndefined();
			expect(
				(await registry.refreshAvailableModels()).filter((m) => m.provider === "discovery").map((m) => m.id),
			).toEqual(["remote"]);
			expect(
				(await registry.getExecutableModels()).filter((m) => m.provider === "discovery").map((m) => m.id),
			).toEqual(["remote"]);
			expect(requests.map((r) => [r.method, r.url])).toEqual([["GET", "/v1/models"]]);
			expect(timeout).toHaveBeenCalledWith(5000);
			expect(await registry.getApiKeyAndHeaders(registry.find("discovery", "remote")!)).toMatchObject({
				ok: true,
				headers: { "X-Override": "yes" },
			});
		});
		const core = {
			name: "remote",
			contextWindow: 128000,
			maxTokens: 16384,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const responseLimits = { display_name: "Response", context_window: 310000, max_output_tokens: 33000 };
		const override = { name: "Override", contextWindow: 410000, maxTokens: 44000, cost: { output: 9 } };
		const explicit = { id: "remote", name: "Explicit", contextWindow: 510000, maxTokens: 55000 };
		const levels = { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" };
		it.each([
			["core defaults", {}, {}, {}, core, 0],
			[
				"configured defaults and null fields",
				{ context_window: null, max_output_tokens: null },
				defaults,
				{},
				defaults,
				0,
			],
			[
				"response fields",
				{
					...responseLimits,
					input_modalities: ["text", "image", "audio"],
					supported_reasoning_levels: [{ effort: "high" }, { effort: "max" }],
				},
				defaults,
				{},
				{
					name: "Response",
					contextWindow: 310000,
					maxTokens: 33000,
					input: ["text", "image"],
					reasoning: true,
					thinkingLevelMap: levels,
				},
				0,
			],
			[
				"empty modalities and reasoning",
				{ input_modalities: ["audio"], supported_reasoning_levels: [] },
				defaults,
				{},
				{ input: ["text"], reasoning: false },
				0,
			],
			[
				"invalid metadata fields",
				{
					display_name: 3,
					context_window: -1,
					max_output_tokens: 1.5,
					input_modalities: "image",
					supported_reasoning_levels: ["high"],
					priority: "first",
				},
				defaults,
				{},
				{ ...defaults, name: "remote" },
				6,
			],
			[
				"override precedence",
				responseLimits,
				defaults,
				{ modelOverrides: { remote: override } },
				{ ...override, cost: { input: 1, output: 9, cacheRead: 3, cacheWrite: 4 } },
				0,
			],
			[
				"explicit precedence",
				responseLimits,
				defaults,
				{ modelOverrides: { remote: override }, models: [explicit] },
				{ ...core, ...explicit },
				0,
			],
		] as const)("TM-42 maps %s", async (_label, metadata, configuredDefaults, fields, expected, warnings) => {
			configure({ discover: { defaults: configuredDefaults }, ...fields });
			respond = (response) => response.end(JSON.stringify({ data: [{ id: "remote", metadata }] }));
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshAvailableModels();
			expect(registry.find("discovery", "remote")).toMatchObject(expected);
			expect(warn).toHaveBeenCalledTimes(warnings ? 1 : 0);
			if (warnings)
				expect(warn.mock.calls).toEqual([
					[`Provider discovery: model discovery ignored ${warnings} invalid metadata fields`],
				]);
		});
		it("TM-42 keeps first duplicate before stable priority sorting and skips invalid IDs", async () => {
			configure();
			const data = [
				{ id: "last" },
				{ id: "tie-a", metadata: { priority: 2 } },
				{ id: "first", metadata: { priority: 1 } },
				{ id: "tie-b", metadata: { priority: 2 } },
				{ id: "last", metadata: { priority: 0, display_name: "Duplicate" } },
				{ id: "" },
				{},
				{ id: 2 },
				{ id: "unranked" },
			];
			respond = (response) => response.end(JSON.stringify({ data }));
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshAvailableModels();
			expect(getModelsForProvider(registry, "discovery").map((m) => [m.id, m.name])).toEqual(
				["first", "tie-a", "tie-b", "last", "unranked"].map((id) => [id, id]),
			);
		});
		it.each([
			["HTTP 500", 500, catalog],
			["invalid envelope", 200, []],
			["no valid rows", 200, { data: [{}] }],
			["empty list", 200, { data: [] }],
		] as const)("TM-43 cold failure: %s keeps explicit rows and warns safely", async (_kind, status, body) => {
			configure({ models: [{ id: "offline" }] });
			respond = (response) => {
				response.statusCode = status;
				response.end(JSON.stringify(body));
			};
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshAvailableModels();
			expect(getModelsForProvider(registry, "discovery").map((m) => m.id)).toEqual(["offline"]);
			expect(warn.mock.calls).toEqual([
				[`Provider discovery: model discovery failed (${_kind === "empty list" ? "no valid rows" : _kind})`],
			]);
		});
		it.each(["no discover config", "offline mode"])("TM-44 sends no discovery request with %s", async (mode) => {
			if (mode === "offline mode") vi.stubEnv("PI_OFFLINE", "1");
			configure({ discover: mode === "offline mode" ? {} : undefined, models: [{ id: "offline" }] });
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshAvailableModels();
			expect(requests).toHaveLength(0);
			expect(registry.find("discovery", "offline")).toBeDefined();
		});
		it.each([
			["settings", 200],
			["key", 200],
			["settings", 500],
			["key", 500],
		] as const)(
			"TM-45 drops cached rows and ignores a late response after a %s change (HTTP %i)",
			async (change, status) => {
				const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
				vi.spyOn(Date, "now").mockReturnValue(1000000);
				vi.stubEnv("DISCOVERY_TEST_KEY", "key-one");
				configure({ apiKey: "DISCOVERY_TEST_KEY" });
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);
				await registry.refreshAvailableModels();
				vi.mocked(Date.now).mockReturnValue(1300000);
				const received = new Promise<ServerResponse>((resolve) => {
					respond = resolve;
				});
				const pending = registry.refreshAvailableModels();
				const held = await received;
				if (change === "settings")
					configure({ apiKey: "DISCOVERY_TEST_KEY", discover: { defaults: { maxTokens: 777 } } });
				else vi.stubEnv("DISCOVERY_TEST_KEY", "key-two");
				registry.refresh();
				held.statusCode = status;
				held.end(JSON.stringify({ data: [{ id: "late" }] }));
				await pending;
				expect(getModelsForProvider(registry, "discovery")).toEqual([]);
				expect(warn).not.toHaveBeenCalled();
			},
		);
		it.each([
			["boolean", { discover: true }],
			["null", { discover: null }],
			["bad defaults", { discover: { defaults: { maxTokens: "wrong" } } }],
			["missing URL", { baseUrl: undefined }],
			["missing API", { api: undefined }],
		] as const)("TM-46 rejects %s before a request or usable custom row", async (_name, fields) => {
			configure(fields);
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			expect(registry.getError()).toMatch(/Invalid models.json schema|Provider discovery:/);
			if ("discover" in fields)
				expect(registry.getError()).toContain("providers.discovery.discover: invalid discover configuration");
			await registry.refreshAvailableModels();
			expect(getModelsForProvider(registry, "discovery")).toEqual([]);
			expect(requests).toHaveLength(0);
		});
		it.each([
			["key", "dummy-key", undefined, "Bearer dummy-key"],
			["explicit with key", "dummy-key", "Explicit header", "Explicit header"],
			["explicit without key", undefined, "Explicit header", "Explicit header"],
			["no key", undefined, undefined, undefined],
			["unset env is literal", "DISCOVERY_UNSET_KEY", undefined, "Bearer DISCOVERY_UNSET_KEY"],
			["command", "!printf command-key", undefined, "Bearer command-key"],
			["stored beats configured", "configured-key", undefined, "Bearer stored-key"],
		] as const)("TM-47 request auth: %s", async (label, apiKey, authorization, expected) => {
			vi.stubEnv("DISCOVERY_UNSET_KEY", undefined);
			if (label === "stored beats configured") authStorage.setRuntimeApiKey("discovery", "stored-key");
			configure({ apiKey, headers: { "X-Custom": "kept", ...(authorization ? { authorization } : {}) } });
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshAvailableModels();
			expect(requests).toHaveLength(1);
			expect(requests[0].headers.authorization).toBe(expected);
			expect(requests[0].headers["x-custom"]).toBe("kept");
		});
		it.each([false, true])(
			"TM-48 reuses successes and scopes fallback by key (key change: %s)",
			async (changeKey) => {
				const clock = vi.spyOn(Date, "now").mockReturnValue(1000000);
				vi.stubEnv("DISCOVERY_TEST_KEY", "key-one");
				const headers = { authorization: "Explicit header" };
				configure({ apiKey: "DISCOVERY_TEST_KEY", headers, models: [{ id: "offline" }] });
				const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);
				await registry.refreshAvailableModels();
				clock.mockReturnValue(1299999);
				await registry.refreshAvailableModels();
				expect(requests).toHaveLength(1);
				clock.mockReturnValue(changeKey ? 1299999 : 1300000);
				if (changeKey) vi.stubEnv("DISCOVERY_TEST_KEY", "key-two");
				respond = (response) => {
					response.statusCode = 500;
					response.end("private body");
				};
				await registry.refreshAvailableModels();
				expect(requests).toHaveLength(2);
				const expected = changeKey ? ["offline"] : ["remote", "offline"];
				expect(getModelsForProvider(registry, "discovery").map((m) => m.id)).toEqual(expected);
				expect(warn.mock.calls).toEqual([["Provider discovery: model discovery failed (HTTP 500)"]]);
			},
		);
		it("starts every provider's discovery without waiting for another one", async () => {
			const provider = (name: string) => ({
				baseUrl: `https://${name}.example.com/v1`,
				api: "openai-completions",
				apiKey: "dummy-key",
				discover: {},
			});
			writeRawModelsJson({ slow: provider("slow"), broken: provider("broken"), fast: provider("fast") });
			vi.spyOn(console, "warn").mockImplementation(() => {});
			let releaseSlow!: (response: Response) => void;
			let fastRequested!: () => void;
			const slowResponse = new Promise<Response>((resolve) => {
				releaseSlow = resolve;
			});
			const fastStarted = new Promise<void>((resolve) => {
				fastRequested = resolve;
			});
			vi.stubGlobal("fetch", async (url: string) => {
				if (url === "https://slow.example.com/v1/models") return slowResponse;
				if (url === "https://broken.example.com/v1/models") throw new Error("unreachable");
				if (url === "https://fast.example.com/v1/models") {
					fastRequested();
					return new Response(JSON.stringify({ data: [{ id: "fast-model" }] }));
				}
				return new Response(null, { status: 404 });
			});
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const refresh = registry.refreshAvailableModels();
			await fastStarted;
			releaseSlow(new Response(JSON.stringify({ data: [{ id: "slow-model" }] })));
			await refresh;
			expect(registry.find("slow", "slow-model")).toBeDefined();
			expect(registry.find("fast", "fast-model")).toBeDefined();
			expect(getModelsForProvider(registry, "broken")).toEqual([]);
		});
		it("skips a failed provider for 30 seconds, then asks it again", async () => {
			const clock = vi.spyOn(Date, "now").mockReturnValue(1000000);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			configure();
			respond = (response) => {
				response.statusCode = 500;
				response.end();
			};
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshAvailableModels();
			clock.mockReturnValue(1029999);
			await registry.refreshAvailableModels();
			expect(requests).toHaveLength(1);
			expect(warn).toHaveBeenCalledTimes(1);
			clock.mockReturnValue(1030000);
			respond = (response) => response.end(JSON.stringify(catalog));
			await registry.refreshAvailableModels();
			expect(requests).toHaveLength(2);
			expect(registry.find("discovery", "remote")).toBeDefined();
		});
		it.each(["key", "settings"])("asks a failed provider again at once after a %s change", async (change) => {
			vi.spyOn(Date, "now").mockReturnValue(1000000);
			vi.spyOn(console, "warn").mockImplementation(() => {});
			vi.stubEnv("DISCOVERY_TEST_KEY", "key-one");
			configure({ apiKey: "DISCOVERY_TEST_KEY" });
			respond = (response) => {
				response.statusCode = 401;
				response.end();
			};
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshAvailableModels();
			respond = (response) => response.end(JSON.stringify(catalog));
			if (change === "key") vi.stubEnv("DISCOVERY_TEST_KEY", "key-two");
			else configure({ apiKey: "DISCOVERY_TEST_KEY", discover: { defaults: { maxTokens: 777 } } });
			await registry.refreshAvailableModels();
			expect(requests).toHaveLength(2);
			expect(registry.find("discovery", "remote")).toBeDefined();
		});
		it("keeps the last discovered models while a failed provider is skipped", async () => {
			const clock = vi.spyOn(Date, "now").mockReturnValue(1000000);
			vi.spyOn(console, "warn").mockImplementation(() => {});
			configure();
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshAvailableModels();
			clock.mockReturnValue(1300000);
			respond = (response) => {
				response.statusCode = 500;
				response.end();
			};
			await registry.refreshAvailableModels();
			clock.mockReturnValue(1300001);
			await registry.refreshAvailableModels();
			expect(requests).toHaveLength(2);
			expect(registry.find("discovery", "remote")).toBeDefined();
		});
		it("does not count another provider's slow header command against a request's time limit", async () => {
			// A separate process answers, because the header command blocks this one.
			const script = `require("node:http").createServer((request, response) => {
				const id = request.url.split("/")[1];
				setTimeout(() => response.end(JSON.stringify({ data: [{ id: id + "-model" }] })), id === "delayed" ? 700 : 0);
			}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
			const child = spawn(process.execPath, ["--eval", script], { stdio: ["ignore", "pipe", "inherit"] });
			try {
				const [port] = await once(child.stdout, "data");
				const origin = `http://127.0.0.1:${String(port).trim()}`;
				const provider = (name: string) => ({
					baseUrl: `${origin}/${name}/v1`,
					api: "openai-completions",
					apiKey: "dummy-key",
					discover: {},
				});
				writeRawModelsJson({
					delayed: provider("delayed"),
					command: { ...provider("command"), headers: { "X-Slow": "!sleep 1.6; echo value" } },
				});
				vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
					url.startsWith(origin) ? realFetch(url, init) : Promise.resolve(new Response(null, { status: 404 })),
				);
				const timeout = AbortSignal.timeout.bind(AbortSignal);
				vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 5_000 ? 1_500 : ms));
				const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);
				await registry.refreshAvailableModels();
				expect(registry.find("command", "command-model")).toBeDefined();
				expect(registry.find("delayed", "delayed-model")).toBeDefined();
				expect(warn).not.toHaveBeenCalled();
			} finally {
				if (child.exitCode === null && child.signalCode === null) {
					const closed = once(child, "close");
					child.kill("SIGKILL");
					await closed;
				}
			}
		});
		it("keeps every rotated OAuth token of an in-memory auth store", async () => {
			const names = ["rotating-one", "rotating-two"];
			const usedTokens: string[] = [];
			const registerProviders = () => {
				for (const id of names) {
					registerOAuthProvider({
						id,
						name: id,
						login: async () => ({ access: "", refresh: "", expires: 0 }),
						refreshToken: async (credential) => {
							usedTokens.push(credential.refresh);
							return { access: `${id}-new`, refresh: `${id}-refresh-new`, expires: Date.now() + 3_600_000 };
						},
						getApiKey: (credential) => credential.access,
					});
				}
			};
			try {
				const storage = AuthStorage.inMemory(
					Object.fromEntries(
						names.map((id) => [
							id,
							{ type: "oauth" as const, access: `${id}-old`, refresh: `${id}-refresh-old`, expires: 0 },
						]),
					),
				);
				writeRawModelsJson(
					Object.fromEntries(names.map((id) => [id, { baseUrl, api: "openai-completions", discover: {} }])),
				);
				const registry = ModelRegistry.create(storage, modelsJsonPath);
				registry.setOnOAuthProvidersReset(registerProviders);
				await registry.refreshAvailableModels();
				// A provider accepts a refresh token once, so no old token may come back.
				expect.soft(usedTokens).toEqual(names.map((id) => `${id}-refresh-old`));
				for (const id of names) {
					expect.soft(storage.get(id)).toMatchObject({ refresh: `${id}-refresh-new` });
					expect.soft(registry.find(id, "remote")).toBeDefined();
				}
			} finally {
				for (const id of names) unregisterOAuthProvider(id);
			}
		});
		it.each(["a named lookup", "a session restore", "a model switch", "a subagent model"])(
			"asks a failed provider again at once for %s",
			async (lookup) => {
				vi.spyOn(Date, "now").mockReturnValue(1000000);
				vi.spyOn(console, "warn").mockImplementation(() => {});
				configure();
				respond = (response) => {
					response.statusCode = 500;
					response.end();
				};
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);
				await registry.refreshAvailableModels();
				respond = (response) => response.end(JSON.stringify(catalog));
				if (lookup === "a named lookup") await registry.refreshModelDiscovery("discovery");
				else if (lookup === "a session restore")
					expect(await findSessionModelWithReadinessWait(registry, "discovery", "remote", 0)).toBeDefined();
				else if (lookup === "a model switch") {
					const session = { modelRegistry: registry, setModel: async () => {}, subscribe: () => () => {} };
					const runtime = { session, setRebindSession: () => {} } as unknown as AgentSessionRuntime;
					await new InProcessAgentConnection(runtime).setModel("discovery", "remote");
				} else {
					const session = Object.assign(Object.create(AgentSession.prototype), {
						_modelRegistry: registry,
						agent: { state: { model: { provider: "other", id: "parent" } } },
					}) as { _resolveRlmSubagentModel(reference: string): Promise<object> };
					await session._resolveRlmSubagentModel("Discovery/remote");
				}
				expect(registry.find("discovery", "remote")).toBeDefined();
				expect(requests).toHaveLength(2);
			},
		);
		it("asks only the new address when a session restore follows a models.json change", async () => {
			const urls: string[] = [];
			vi.stubGlobal("fetch", async (url: string) => {
				if (url.startsWith(baseUrl)) urls.push(url);
				return Response.json(catalog);
			});
			configure({ baseUrl: `${baseUrl}/old` });
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			configure({ baseUrl: `${baseUrl}/new` });
			expect(await findSessionModelWithReadinessWait(registry, "discovery", "remote", 0)).toBeDefined();
			expect(urls).toEqual([`${baseUrl}/new/models`]);
		});
		it("uses the new address of a provider that a reload changes while an earlier key is resolved", async () => {
			const urls: string[] = [];
			vi.stubGlobal("fetch", async (url: string) => {
				if (url.startsWith(baseUrl)) urls.push(url.slice(baseUrl.length));
				return Response.json(catalog);
			});
			const provider = (name: string) => ({
				baseUrl: `${baseUrl}/${name}`,
				api: "openai-completions",
				apiKey: "dummy-key",
				discover: {},
			});
			const next = join(tempDir, "next-models.json");
			const first = { ...provider("first"), headers: { "X-Swap": `!cp '${next}' '${modelsJsonPath}'; echo value` } };
			writeFileSync(next, JSON.stringify({ providers: { first, second: provider("new") } }));
			writeRawModelsJson({ first, second: provider("old") });
			await ModelRegistry.create(authStorage, modelsJsonPath).refreshAvailableModels();
			expect(urls).toEqual(["/first/models", "/new/models"]);
		});
		it("asks the other providers at the same time as the one a session restore needs", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 5_000 ? 200 : ms));
			const siblingAsked = createDeferred();
			// The needed provider answers only once the sibling was asked too, or runs into its time limit.
			vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
				if (url === `${baseUrl}/sibling/models`) siblingAsked.resolve();
				if (url === `${baseUrl}/needed/models`) {
					const limit = new Promise((_, reject) => init?.signal?.addEventListener("abort", reject));
					await Promise.race([siblingAsked.promise, limit]);
				}
				return Response.json(catalog);
			});
			const provider = (name: string) => ({
				baseUrl: `${baseUrl}/${name}`,
				api: "openai-completions",
				apiKey: "dummy-key",
				discover: {},
			});
			writeRawModelsJson({ needed: provider("needed"), sibling: provider("sibling") });
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			expect(await findSessionModelWithReadinessWait(registry, "needed", "remote", 0)).toBeDefined();
		});
	});

	describe("baseUrl override (no custom models)", () => {
		test("overriding baseUrl keeps every built-in model and rewrites only that provider", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://my-proxy.example.com/v1"),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels.some((m) => m.id.includes("claude"))).toBe(true);
			expect(anthropicModels.every((m) => m.baseUrl === "https://my-proxy.example.com/v1")).toBe(true);
			expect(getModelsForProvider(registry, "google")[0].baseUrl).not.toBe("https://my-proxy.example.com/v1");
		});

		test.each<[string, Record<string, unknown>]>([
			[
				"a baseUrl plus headers override",
				overrideConfig("https://my-proxy.example.com/v1", { "X-Custom-Header": "custom-value" }),
			],
			["a headers-only override", { headers: { "X-Custom-Header": "custom-value" } }],
		])("%s resolves headers at request time", async (_name, config) => {
			writeRawModelsJson({ anthropic: config });

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			expect(registry.getError()).toBeUndefined();

			for (const model of getModelsForProvider(registry, "anthropic")) {
				await expect(registry.getApiKeyAndHeaders(model)).resolves.toMatchObject({
					ok: true,
					headers: { "X-Custom-Header": "custom-value" },
				});
			}
		});

		test("prime inference requests include selected Prime Agent team header", async () => {
			const primeAuthStorage = AuthStorage.inMemory({
				"prime-inference": {
					type: "api_key",
					key: "agent-key",
					primeTeam: { teamId: "team-1", name: "Research" },
				},
			});
			const registry = ModelRegistry.create(primeAuthStorage, modelsJsonPath);
			const model = getModelsForProvider(registry, "prime-inference")[0];
			expect(model).toBeDefined();

			const auth = await registry.getApiKeyAndHeaders(model!);

			expect(auth).toEqual({
				ok: true,
				apiKey: "agent-key",
				headers: { "X-Prime-Team-ID": "team-1" },
			});
		});

		test("refresh() picks up baseUrl override changes", () => {
			writeRawModelsJson({
				anthropic: overrideConfig("https://first-proxy.example.com/v1"),
			});
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(getModelsForProvider(registry, "anthropic")[0].baseUrl).toBe("https://first-proxy.example.com/v1");

			writeRawModelsJson({
				anthropic: overrideConfig("https://second-proxy.example.com/v1"),
			});
			registry.refresh();

			expect(getModelsForProvider(registry, "anthropic")[0].baseUrl).toBe("https://second-proxy.example.com/v1");
		});
	});

	describe("custom models merge behavior", () => {
		function demoProvider(providerFields: Record<string, unknown>, modelFields: Record<string, unknown> = {}) {
			return {
				baseUrl: "https://example.com/v1",
				apiKey: "DEMO_KEY",
				api: "openai-completions",
				...providerFields,
				models: [
					{
						id: "demo-model",
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1000,
						maxTokens: 100,
						...modelFields,
					},
				],
			};
		}

		test("built-in provider models inherit api and baseUrl while unknown providers must declare them", () => {
			writeRawModelsJson({
				openrouter: {
					models: [{ id: "fake-provider/fake-model", name: "Fake model", reasoning: true, input: ["text"] }],
				},
			});
			const inherited = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(inherited.getError()).toBeUndefined();
			expect(inherited.find("openrouter", "fake-provider/fake-model")).toMatchObject({
				api: "openai-completions",
				baseUrl: "https://openrouter.ai/api/v1",
			});

			writeRawModelsJson({
				"my-custom-provider": {
					models: [{ id: "my-model", api: "openai-completions", reasoning: false, input: ["text"] }],
				},
			});

			expect(ModelRegistry.create(authStorage, modelsJsonPath).getError()).toContain("baseUrl");
		});

		test("custom models merge into a built-in provider, replacing built-ins by id", () => {
			writeModelsJson({
				anthropic: providerConfig("https://merged-proxy.example.com/v1", [{ id: "claude-custom" }]),
				openrouter: providerConfig(
					"https://my-proxy.example.com/v1",
					[{ id: "anthropic/claude-sonnet-4" }],
					"openai-completions",
				),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const anthropicModels = getModelsForProvider(registry, "anthropic");

			expect(anthropicModels.length).toBeGreaterThan(1);
			expect(anthropicModels.some((m) => m.id === "claude-custom")).toBe(true);
			expect(anthropicModels.some((m) => m.id.includes("claude-"))).toBe(true);
			// Provider-level baseUrl reaches built-in and custom models alike.
			expect(anthropicModels.every((m) => m.baseUrl === "https://merged-proxy.example.com/v1")).toBe(true);
			// A custom model with a built-in id replaces it instead of duplicating it.
			expect(
				getModelsForProvider(registry, "openrouter").filter((m) => m.id === "anthropic/claude-sonnet-4"),
			).toHaveLength(1);
			// Unrelated providers keep their built-in catalogs.
			expect(getModelsForProvider(registry, "google").length).toBeGreaterThan(0);
		});

		const streamingCompat = { supportsUsageInStreaming: false, maxTokensField: "max_tokens" };
		const completionCompat = { supportsUsageInStreaming: true, maxTokensField: "max_completion_tokens" };
		const anthropicCompat = { supportsEagerToolInputStreaming: false, supportsLongCacheRetention: false };
		const thinkingModel = {
			thinkingLevelMap: { minimal: null, high: "max" },
			compat: { supportsStrictMode: false, cacheControlFormat: "anthropic" },
		};

		test.each<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]>([
			[
				"provider-level compat applies to custom models",
				{ compat: streamingCompat },
				{},
				{ compat: streamingCompat },
			],
			[
				"model-level compat overrides provider-level compat",
				{ compat: streamingCompat },
				{ compat: completionCompat },
				{ compat: completionCompat },
			],
			[
				"the schema accepts thinkingLevelMap plus strict-mode and cache-control compat",
				{},
				thinkingModel,
				thinkingModel,
			],
			[
				"the schema accepts the Anthropic streaming and cache-retention flags",
				{ api: "anthropic-messages", compat: anthropicCompat },
				{},
				{ compat: anthropicCompat },
			],
		])("%s", (_name, providerFields, modelFields, expected) => {
			writeRawModelsJson({ demo: demoProvider(providerFields, modelFields) });

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(registry.getError()).toBeUndefined();
			expect(registry.find("demo", "demo-model")).toMatchObject(expected);
		});

		test("provider-level compat applies to built-in models", () => {
			writeRawModelsJson({
				openrouter: { compat: { supportsUsageInStreaming: false, supportsStrictMode: false } },
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const models = getModelsForProvider(registry, "openrouter");

			expect(models.length).toBeGreaterThan(0);
			for (const model of models) {
				const compat = model.compat as OpenAICompletionsCompat | undefined;
				expect(compat?.supportsUsageInStreaming).toBe(false);
				expect(compat?.supportsStrictMode).toBe(false);
			}
		});

		test("model-level baseUrl overrides provider-level baseUrl for custom models", () => {
			writeRawModelsJson({
				"opencode-go": {
					baseUrl: "https://opencode.ai/zen/go/v1",
					apiKey: "TEST_KEY",
					models: [
						{
							id: "minimax-m2.5",
							api: "anthropic-messages",
							baseUrl: "https://opencode.ai/zen/go",
							reasoning: true,
							input: ["text"],
							cost: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
							contextWindow: 204800,
							maxTokens: 131072,
						},
						{
							id: "glm-5",
							api: "openai-completions",
							reasoning: true,
							input: ["text"],
							cost: { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 },
							contextWindow: 204800,
							maxTokens: 131072,
						},
					],
				},
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(registry.find("opencode-go", "minimax-m2.5")?.baseUrl).toBe("https://opencode.ai/zen/go");
			expect(registry.find("opencode-go", "glm-5")?.baseUrl).toBe("https://opencode.ai/zen/go/v1");
		});

		test("refresh() reloads merged custom models and restores built-ins when they are removed", () => {
			writeModelsJson({
				anthropic: providerConfig("https://first-proxy.example.com/v1", [{ id: "claude-custom" }]),
			});
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			expect(getModelsForProvider(registry, "anthropic").some((m) => m.id === "claude-custom")).toBe(true);

			writeModelsJson({});
			registry.refresh();

			const anthropicModels = getModelsForProvider(registry, "anthropic");
			expect(anthropicModels.some((m) => m.id === "claude-custom")).toBe(false);
			expect(anthropicModels.some((m) => m.id.includes("claude"))).toBe(true);
		});
	});

	describe("live Prime Inference models", () => {
		test("loads the cache without replacing external providers and applies local overrides", () => {
			const bundled = getModels("prime-inference") as Model<"openai-completions">[];
			const catalogEntries = bundled.map((model) => ({
				id: model.id,
				display_name: `Live ${model.name}`,
				pricing: { input_usd_per_mtok: model.cost.input, output_usd_per_mtok: model.cost.output },
				specs: {
					context_window: model.contextWindow,
					max_output_tokens: model.maxTokens,
					modalities: { input: model.input, output: ["text"] },
					supports_reasoning: model.reasoning,
				},
			}));
			catalogEntries.push({
				id: "test/live-added",
				display_name: "Live Added",
				pricing: { input_usd_per_mtok: 1, output_usd_per_mtok: 2 },
				specs: {
					context_window: 200_000,
					max_output_tokens: 20_000,
					modalities: { input: ["text"], output: ["text"] },
					supports_reasoning: false,
				},
			});
			mkdirSync(join(tempDir, "models"), { recursive: true });
			writeFileSync(
				join(tempDir, "models", "prime-inference-models-cache.json"),
				JSON.stringify({ object: "list", data: catalogEntries }),
			);
			writeRawModelsJson({
				"prime-inference": {
					baseUrl: "https://local-proxy.example.com/v1",
					modelOverrides: { "test/live-added": { name: "Local Added", contextWindow: 123_456 } },
				},
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			expect(registry.find("prime-inference", "test/live-added")).toMatchObject({
				name: "Local Added",
				baseUrl: "https://local-proxy.example.com/v1",
				contextWindow: 123_456,
				cost: { input: 1, output: 2 },
			});
			expect(getModelsForProvider(registry, "openrouter")).toHaveLength(
				getBundledModels().filter((model) => model.provider === "openrouter").length,
			);
		});

		test("restores cached private metadata only for matching credentials and team", async () => {
			vi.stubEnv("PI_OFFLINE", "0");
			const privateRoute = {
				id: "vendor/model:deployment",
				display_name: "Private Deployment",
				pricing: { input_usd_per_mtok: 1, output_usd_per_mtok: 2 },
				specs: {
					context_window: 200_000,
					max_output_tokens: 20_000,
					modalities: { input: ["text"], output: ["text"] },
					supports_reasoning: false,
				},
			};
			const credential = {
				type: "api_key" as const,
				key: "prime-key",
				primeTeam: { teamId: "research-team", name: "Research" },
			};
			authStorage.set("prime-inference", credential);
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async (_url: string | URL | Request, init?: RequestInit) =>
						new Response(
							JSON.stringify({ data: new Headers(init?.headers).has("Authorization") ? [privateRoute] : [] }),
						),
				),
			);
			const firstRegistry = ModelRegistry.create(authStorage, modelsJsonPath);
			expect(
				(await firstRegistry.refreshAvailableModels()).find((model) => model.id === privateRoute.id),
			).toMatchObject({ name: "Private Deployment", contextWindow: 200_000 });

			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					throw new Error("offline");
				}),
			);
			vi.stubEnv("PI_OFFLINE", "1");
			const restoredRegistry = ModelRegistry.create(AuthStorage.create(join(tempDir, "auth.json")), modelsJsonPath);
			expect(
				(await restoredRegistry.refreshAvailableModels()).find((model) => model.id === privateRoute.id),
			).toMatchObject({ name: "Private Deployment", contextWindow: 200_000 });

			for (const changed of [
				{ ...credential, key: "different-prime-key" },
				{ ...credential, primeTeam: { teamId: "other-team", name: "Other" } },
			]) {
				authStorage.set("prime-inference", changed);
				const changedRegistry = ModelRegistry.create(authStorage, modelsJsonPath);
				expect((await changedRegistry.refreshAvailableModels()).some((model) => model.id === privateRoute.id)).toBe(
					false,
				);
			}

			authStorage.set("prime-inference", credential);
			const cachePath = join(tempDir, "prime-inference-private-models.json");
			const cache = JSON.parse(readFileSync(cachePath, "utf8"));
			// Pre-HMAC SHA256("prime-key\0research-team") cache entries must miss safely on upgrade.
			cache.fingerprint = "9ffd3740e055c8cc8923a1d2653c6d02a4a9c95e6ab151bc179aeaa94dd046b4";
			writeFileSync(cachePath, JSON.stringify(cache));
			const legacyRegistry = ModelRegistry.create(authStorage, modelsJsonPath);
			expect((await legacyRegistry.refreshAvailableModels()).some((model) => model.id === privateRoute.id)).toBe(
				false,
			);
		});
	});

	describe("modelOverrides (per-model customization)", () => {
		const sonnetId = "anthropic/claude-sonnet-4";
		const opusId = "anthropic/claude-opus-4.5";

		function withOverrides(modelOverrides: Record<string, unknown>, providerFields: Record<string, unknown> = {}) {
			writeRawModelsJson({ openrouter: { ...providerFields, modelOverrides } });
			return ModelRegistry.create(authStorage, modelsJsonPath);
		}

		test.each<[string, Record<string, unknown>, Record<string, unknown>]>([
			["renames one built-in model", { name: "Custom Sonnet Name" }, { name: "Custom Sonnet Name" }],
			[
				"deep merges compat routing",
				{ compat: { openRouterRouting: { only: ["amazon-bedrock"] } } },
				{ compat: { openRouterRouting: { only: ["amazon-bedrock"] } } },
			],
			["changes cost fields partially", { cost: { input: 99 } }, { cost: { input: 99 } }],
		])("%s and leaves sibling models alone", (_name, override, expected) => {
			const registry = withOverrides({ [sonnetId]: override });

			expect(registry.find("openrouter", sonnetId)).toMatchObject(expected);
			expect(registry.find("openrouter", opusId)).not.toMatchObject(expected);
		});

		test("overrides combine with a provider baseUrl, add request headers, and ignore unknown ids", async () => {
			const registry = withOverrides(
				{
					[sonnetId]: { name: "Proxied Sonnet", headers: { "X-Custom-Model-Header": "value" } },
					"nonexistent/model-id": { name: "This should not appear" },
				},
				{ baseUrl: "https://my-proxy.example.com/v1" },
			);
			const sonnet = registry.find("openrouter", sonnetId);

			expect(registry.getError()).toBeUndefined();
			expect(sonnet).toMatchObject({ name: "Proxied Sonnet", baseUrl: "https://my-proxy.example.com/v1" });
			expect(registry.find("openrouter", opusId)).toMatchObject({ baseUrl: "https://my-proxy.example.com/v1" });
			expect(registry.find("openrouter", "nonexistent/model-id")).toBeUndefined();
			await expect(registry.getApiKeyAndHeaders(sonnet!)).resolves.toMatchObject({
				ok: true,
				headers: { "X-Custom-Model-Header": "value" },
			});
		});

		test("refresh() picks up changed overrides and restores built-in values once removed", () => {
			const registry = withOverrides({ [sonnetId]: { name: "First Name" } });
			expect(registry.find("openrouter", sonnetId)?.name).toBe("First Name");

			writeRawModelsJson({ openrouter: { modelOverrides: { [sonnetId]: { name: "Second Name" } } } });
			registry.refresh();
			expect(registry.find("openrouter", sonnetId)?.name).toBe("Second Name");

			writeRawModelsJson({});
			registry.refresh();
			expect(registry.find("openrouter", sonnetId)?.name).not.toBe("Second Name");
		});

		test("modelOverrides still apply when the provider also defines models", () => {
			writeRawModelsJson({
				openrouter: {
					baseUrl: "https://my-proxy.example.com/v1",
					apiKey: "OPENROUTER_API_KEY",
					api: "openai-completions",
					models: [
						{
							id: "custom/openrouter-model",
							name: "Custom OpenRouter Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
						},
					],
					modelOverrides: { [sonnetId]: { name: "Overridden Built-in Sonnet" } },
				},
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(registry.find("openrouter", "custom/openrouter-model")).toBeDefined();
			expect(registry.find("openrouter", sonnetId)?.name).toBe("Overridden Built-in Sonnet");
		});
	});

	describe("dynamic provider lifecycle", () => {
		const demoModels = () =>
			providerConfig("https://provider.test/v1", [{ id: "demo-model", name: "Demo Model" }], "openai-completions");
		const demoOAuth = (name: string) => ({
			name,
			login: async () => ({ access: "access", refresh: "refresh", expires: Date.now() + 60_000 }),
			refreshToken: async (credentials: { access: string; refresh: string; expires: number }) => credentials,
			getApiKey: (credentials: { access: string }) => credentials.access,
		});

		it.each(["runtime", "stale", "refresh", "stored"])("#177 follows %s OAuth routing", async (transition) => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-oauth-routing";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const credential = { type: "oauth" as const, access: "old", refresh: "refresh", expires: Date.now() + 60_000 };
			authStorage.set(provider, credential);
			registry.registerProvider(provider, {
				...demoModels(),
				oauth: {
					...demoOAuth(provider),
					refreshToken: async () => ({ ...credential, access: "fresh" }),
					modifyModels: (rows, cred) => rows.map((row) => ({ ...row, baseUrl: `https://${cred.access}.invalid` })),
				},
			});
			try {
				const selected = registry.find(provider, "demo-model")!;
				expect(selected.baseUrl).toBe("https://old.invalid");
				if (transition === "runtime") authStorage.setRuntimeApiKey(provider, "runtime-key");
				if (transition === "stale") expect(authStorage.markAuthStale(provider)).toBe(true);
				if (transition === "refresh") authStorage.set(provider, { ...credential, expires: 0 });
				const usingOAuth = transition === "stored" || transition === "refresh";
				const baseUrl = usingOAuth
					? `https://${transition === "refresh" ? "fresh" : "old"}.invalid`
					: "https://provider.test/v1";
				const request = await registry.getApiKeyAndHeaders(selected);
				expect(request).toMatchObject({
					ok: true,
					apiKey:
						transition === "runtime"
							? "runtime-key"
							: transition === "stale"
								? "TEST_KEY"
								: transition === "refresh"
									? "fresh"
									: "old",
				});
				if (!request.ok) throw new Error(request.error);
				expect((request.requestModel ?? selected).baseUrl).toBe(baseUrl);
				expect(registry.find(provider, "demo-model")?.baseUrl).toBe(baseUrl);
				expect(
					registry
						.getAll()
						.filter((row) => row.provider === provider)
						.map((row) => row.baseUrl),
				).toEqual([baseUrl]);
				expect(registry.getModelForCurrentAuth(selected).baseUrl).toBe(baseUrl);
				expect(registry.isUsingOAuth(selected)).toBe(usingOAuth);
			} finally {
				registry.unregisterProvider(provider);
			}
		});

		it("#177 uses the selected Copilot source for models loaded from disk", async () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "github-copilot";
			writeModelsJson({ [provider]: demoModels() });
			authStorage.set(provider, {
				type: "oauth",
				access: "proxy-ep=proxy.test.invalid;",
				refresh: "fake",
				expires: Date.now() + 60_000,
			});
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const selected = registry.find(provider, "demo-model")!;
			expect(selected.baseUrl).toBe("https://api.test.invalid");
			authStorage.setRuntimeApiKey(provider, "fake-runtime");
			expect(registry.isUsingOAuth(selected)).toBe(false);
			const result = await registry.getApiKeyAndHeaders(selected);
			expect(result).toMatchObject({
				ok: true,
				apiKey: "fake-runtime",
				requestModel: { baseUrl: "https://provider.test/v1" },
			});
			authStorage.removeRuntimeApiKey(provider);
			expect(registry.find(provider, "demo-model")?.baseUrl).toBe("https://api.test.invalid");
		});

		it.each(["credential changed", "model removed"])("#177 refuses OAuth request when %s", async (mode) => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-oauth-change";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const credential = { type: "oauth" as const, access: "old", refresh: "fake", expires: Date.now() + 60_000 };
			authStorage.set(provider, credential);
			registry.registerProvider(provider, {
				...demoModels(),
				oauth: {
					...demoOAuth(provider),
					modifyModels: (rows, cred) => (cred.access === "removed" ? [] : rows),
				},
			});
			const original = authStorage.getApiKeyWithSourceToken.bind(authStorage);
			try {
				const selected = registry.find(provider, "demo-model")!;
				if (mode === "credential changed") {
					vi.spyOn(authStorage, "getApiKeyWithSourceToken").mockImplementation(async (...args) => {
						const result = await original(...args);
						authStorage.set(provider, { ...credential, access: "new" });
						return result;
					});
				} else authStorage.set(provider, { ...credential, access: "removed" });
				expect(await registry.getApiKeyAndHeaders(selected)).toMatchObject({ ok: false });
			} finally {
				vi.restoreAllMocks();
				registry.unregisterProvider(provider);
			}
		});

		it("#177 refuses a modifier-created model with no canonical source", async () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-oauth-unmapped";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			authStorage.set(provider, { type: "oauth", access: "old", refresh: "refresh", expires: Date.now() + 60_000 });
			registry.registerProvider(provider, {
				...demoModels(),
				oauth: { ...demoOAuth(provider), modifyModels: (rows) => rows.map((row) => ({ ...row, id: "unmapped" })) },
			});
			try {
				const model = registry.find(provider, "unmapped")!;
				expect(model.id).toBe("unmapped");
				expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({ ok: false });
			} finally {
				registry.unregisterProvider(provider);
			}
		});

		it("#177 keeps expired OAuth classification without a fallback", async () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-oauth-expired";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			authStorage.set(provider, { type: "oauth", access: "old", refresh: "refresh", expires: Date.now() + 60_000 });
			registry.registerProvider(provider, { ...demoModels(), apiKey: undefined, oauth: demoOAuth(provider) });
			try {
				const model = registry.find(provider, "demo-model")!;
				expect(registry.isUsingOAuth(model)).toBe(true);
				expect(authStorage.markAuthStale(provider)).toBe(true);
				expect(registry.isUsingOAuth(model)).toBe(true);
				expect(await registry.getApiKeyAndHeaders(model)).toEqual({
					ok: true,
					apiKey: undefined,
					headers: undefined,
				});
			} finally {
				registry.unregisterProvider(provider);
			}
		});

		it("#177 omits foreign-provider modifier output", () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-oauth-filter";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			authStorage.set(provider, { type: "oauth", access: "old", refresh: "refresh", expires: Date.now() + 60_000 });
			registry.registerProvider(provider, {
				...demoModels(),
				oauth: {
					...demoOAuth(provider),
					modifyModels: (rows) => rows.map((row) => ({ ...row, provider: "foreign" })),
				},
			});
			try {
				expect(registry.getAll().filter((row) => row.provider === provider || row.provider === "foreign")).toEqual(
					[],
				);
				expect(registry.find("foreign", "demo-model")).toBeUndefined();
			} finally {
				registry.unregisterProvider(provider);
			}
		});

		it("#177 applies OAuth modifications to ad-hoc models", async () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-oauth-ad-hoc";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			registry.registerProvider(provider, {
				...demoModels(),
				oauth: {
					...demoOAuth(provider),
					modifyModels: (rows) => rows.map((row) => ({ ...row, baseUrl: "https://oauth.invalid" })),
				},
			});
			try {
				const model = { ...registry.find(provider, "demo-model")!, id: "ad-hoc" };
				authStorage.set(provider, {
					type: "oauth",
					access: "old",
					refresh: "refresh",
					expires: Date.now() + 60_000,
				});
				expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({
					ok: true,
					apiKey: "old",
					requestModel: { id: "ad-hoc", baseUrl: "https://oauth.invalid" },
				});
			} finally {
				registry.unregisterProvider(provider);
			}
		});

		it("#177 keeps modifier input separate from the stored credential", () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-modifier-input";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const credential = { type: "oauth" as const, access: "fake", refresh: "fake", expires: Date.now() + 60_000 };
			authStorage.set(provider, { ...credential, description: "Original" });
			registry.registerProvider(provider, {
				...demoModels(),
				oauth: {
					...demoOAuth(provider),
					modifyModels: (rows, input) => {
						input.description = "Presentation";
						return rows.map((row) => ({ ...row, name: String(input.description) }));
					},
				},
			});
			try {
				expect(registry.find(provider, "demo-model")?.name).toBe("Presentation");
				expect(authStorage.get(provider)).toEqual({ ...credential, description: "Original" });
			} finally {
				registry.unregisterProvider(provider);
			}
		});

		it("#177 resolves held OAuth metadata against the live registration", async () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-oauth-live";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			authStorage.set(provider, { type: "oauth", access: "fake", refresh: "fake", expires: Date.now() + 60_000 });
			registry.registerProvider(provider, {
				...demoModels(),
				oauth: {
					...demoOAuth(provider),
					modifyModels: (rows) => rows.map((row) => ({ ...row, name: "OAuth presentation" })),
				},
			});
			try {
				const held = registry.find(provider, "demo-model")!;
				registry.registerProvider(provider, { baseUrl: "https://updated.invalid" });
				authStorage.remove(provider);
				registry.refresh();
				const current = registry.find(provider, held.id);
				expect(current?.baseUrl).toBe("https://updated.invalid");
				expect(registry.getModelForCurrentAuth(held)).toEqual(current);
				expect(await registry.getApiKeyAndHeaders(held)).toMatchObject({ ok: true, requestModel: current });
			} finally {
				registry.unregisterProvider(provider);
			}
		});

		it("#177 preserves the caller's provider config across registration and refresh", () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const config = demoModels();
			const original = structuredClone(config);
			registry.registerProvider("demo-config", config);
			registry.registerProvider("demo-config", { baseUrl: "https://updated.invalid" });
			registry.refresh();
			expect(registry.find("demo-config", "demo-model")?.baseUrl).toBe("https://updated.invalid");
			expect(config).toEqual(original);
		});

		it("#177 preserves SDK host model overrides without OAuth", async () => {
			vi.stubEnv("PI_OFFLINE", "1");
			const provider = "demo-oauth-host";
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			registry.registerProvider(provider, {
				...demoModels(),
				oauth: { ...demoOAuth(provider), modifyModels: (rows) => rows },
			});
			try {
				const model = { ...registry.find(provider, "demo-model")!, baseUrl: "https://host.invalid", maxTokens: 7 };
				expect(registry.getModelForCurrentAuth(model)).toBe(model);
				expect(await registry.getApiKeyAndHeaders(model)).toEqual({
					ok: true,
					apiKey: "TEST_KEY",
					headers: undefined,
				});
				expect(registry.isUsingOAuth(model)).toBe(false);
			} finally {
				registry.unregisterProvider(provider);
			}
		});

		it.each(["explicit models", "modelsFrom", "unchanged"])("#177 preserves %s base URLs across refresh", (mode) => {
			vi.stubEnv("PI_OFFLINE", "1");
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const config = demoModels();
			config.models![0].baseUrl = "https://per-model.invalid";
			registry.registerProvider("demo-source", config);
			const provider = mode === "modelsFrom" ? "demo-copy" : "demo-source";
			if (mode === "modelsFrom") registry.registerProvider(provider, { modelsFrom: "demo-source" });
			const expected = mode === "unchanged" ? "https://per-model.invalid" : "https://updated.invalid";
			if (mode !== "unchanged") registry.registerProvider(provider, { baseUrl: expected });
			expect(registry.find(provider, "demo-model")?.baseUrl).toBe(expected);
			registry.refresh();
			expect(registry.find(provider, "demo-model")?.baseUrl).toBe(expected);
		});

		test("getProviderDisplayName resolves registered, OAuth, built-in, and fallback names", () => {
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(registry.getProviderDisplayName("openai")).toBe("OpenAI");
			expect(registry.getProviderDisplayName("github-copilot")).toBe("GitHub Copilot");
			expect(registry.getProviderDisplayName("unknown-provider")).toBe("unknown-provider");

			registry.registerProvider("named-provider", { ...demoModels(), name: "Named Provider" });
			expect(registry.getProviderDisplayName("named-provider")).toBe("Named Provider");

			registry.registerProvider("oauth-provider", { ...demoModels(), oauth: demoOAuth("OAuth Provider") });
			expect(registry.getProviderDisplayName("oauth-provider")).toBe("OAuth Provider");
		});

		test("failed registerProvider does not persist invalid streamSimple config", () => {
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(() =>
				registry.registerProvider("broken-provider", {
					streamSimple: (() => {
						throw new Error("should not run");
					}) as ProviderConfigInput["streamSimple"],
				}),
			).toThrow('Provider broken-provider: "api" is required when registering streamSimple.');

			expect(() => registry.refresh()).not.toThrow();
		});

		test("failed registerProvider does not remove existing provider models", () => {
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			registry.registerProvider("demo-provider", demoModels());
			expect(registry.find("demo-provider", "demo-model")).toBeDefined();

			expect(() =>
				registry.registerProvider("demo-provider", {
					baseUrl: "https://provider.test/v2",
					apiKey: "TEST_KEY",
					models: [
						{
							id: "broken-model",
							name: "Broken Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 4096,
						},
					],
				}),
			).toThrow('Provider demo-provider, model broken-model: no "api" specified.');

			expect(registry.find("demo-provider", "demo-model")).toBeDefined();
			expect(() => registry.refresh()).not.toThrow();
			expect(registry.find("demo-provider", "demo-model")).toBeDefined();
		});

		test("unregisterProvider restores the built-in OAuth provider", () => {
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const builtInOAuthProvider = getOAuthProvider("anthropic");
			expect(builtInOAuthProvider).toBeDefined();

			registry.registerProvider("anthropic", { oauth: demoOAuth("Custom Anthropic OAuth") });
			expect(getOAuthProvider("anthropic")?.name).toBe("Custom Anthropic OAuth");

			registry.unregisterProvider("anthropic");

			expect(getOAuthProvider("anthropic")).toBe(builtInOAuthProvider);
		});

		test("scheduled catalog refresh preserves other sessions' OAuth providers", async () => {
			vi.useFakeTimers();
			vi.stubEnv("PI_OFFLINE", "1");
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			await registry.refreshModelCatalog();
			const providerId = `sentinel-oauth-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			registerOAuthProvider({
				id: providerId,
				name: "Sentinel OAuth",
				async login() {
					throw new Error("Not used in this test");
				},
				async refreshToken(credentials: { access: string; refresh: string; expires: number }) {
					return credentials;
				},
				getApiKey(credentials: { access: string }) {
					return credentials.access;
				},
			});
			expect(getOAuthProvider(providerId)?.name).toBe("Sentinel OAuth");

			await vi.advanceTimersByTimeAsync(60 * 60_000);
			await Promise.resolve();

			expect(getOAuthProvider(providerId)?.name).toBe("Sentinel OAuth");
		});

		test("unregisterProvider restores the built-in API stream handler", () => {
			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const builtInApiProvider = getApiProvider("openai-completions");
			expect(builtInApiProvider).toBeDefined();
			const customStreamSimple = () => {
				throw new Error("custom streamSimple override");
			};

			registry.registerProvider("stream-override-provider", {
				api: "openai-completions",
				streamSimple: customStreamSimple,
			});
			const customApiProvider = getApiProvider("openai-completions");
			expect(customApiProvider).toBeDefined();
			expect(customApiProvider?.streamSimple).not.toBe(builtInApiProvider?.streamSimple);

			registry.unregisterProvider("stream-override-provider");

			const restoredApiProvider = getApiProvider("openai-completions");
			expect(restoredApiProvider).toBeDefined();
			expect(restoredApiProvider?.streamSimple).not.toBe(customApiProvider?.streamSimple);
			expect(restoredApiProvider?.streamSimple.name).toBe(builtInApiProvider?.streamSimple.name);
			expect(restoredApiProvider?.stream.name).toBe(builtInApiProvider?.stream.name);
		});

		describe("dynamic provider override persistence", () => {
			const customProvider = (): ProviderConfigInput =>
				providerConfig("https://custom.test/v1", [{ id: "custom-a" }, { id: "custom-b" }], "openai-completions");
			const customAnthropic = (): ProviderConfigInput => ({
				...providerConfig("https://custom.test/anthropic", [{ id: "custom-claude" }], "anthropic-messages"),
				baseUrl: "https://custom.test/anthropic",
			});

			test.each<[string, string, ProviderConfigInput[], string[] | null, string]>([
				[
					"a baseUrl-only override keeps built-in models",
					"anthropic",
					[{ baseUrl: "https://proxy.test/anthropic" }],
					null,
					"https://proxy.test/anthropic",
				],
				[
					"a models-only override replaces built-in models",
					"anthropic",
					[customAnthropic()],
					["custom-claude"],
					"https://custom.test/anthropic",
				],
				[
					"models plus a later baseUrl override replace built-in models",
					"anthropic",
					[customAnthropic(), { baseUrl: "https://proxy.test/anthropic" }],
					["custom-claude"],
					"https://proxy.test/anthropic",
				],
				[
					"a models-only custom provider registration survives",
					"custom-provider",
					[customProvider()],
					["custom-a", "custom-b"],
					"https://custom.test/v1",
				],
				[
					"a baseUrl-only override keeps custom provider models",
					"custom-provider",
					[customProvider(), { baseUrl: "https://proxy.test/custom" }],
					["custom-a", "custom-b"],
					"https://proxy.test/custom",
				],
			])("%s after refresh", (_name, provider, registrations, expectedIds, expectedBaseUrl) => {
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);

				for (const config of registrations) {
					registry.registerProvider(provider, config);
				}
				registry.refresh();

				const models = getModelsForProvider(registry, provider);
				if (expectedIds) {
					expect(models.map((m) => m.id)).toEqual(expectedIds);
				} else {
					expect(models.length).toBeGreaterThan(1);
				}
				expect(models.every((m) => m.baseUrl === expectedBaseUrl)).toBe(true);
			});

			test("an empty extension key preserves the models.json request key and headers", async () => {
				writeModelsJson({
					fixture: {
						...providerConfig("https://fixture.invalid", [{ id: "test" }]),
						apiKey: "fixture-key",
						headers: { "x-source": "file" },
					},
				});
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);
				registry.registerProvider("fixture", { apiKey: "" });
				expect(await registry.getApiKeyAndHeaders(registry.find("fixture", "test")!)).toMatchObject({
					ok: true,
					apiKey: "fixture-key",
					headers: { "x-source": "file" },
				});
			});
			test("headers-only override keeps custom provider models after refresh", async () => {
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);

				registry.registerProvider(
					"custom-provider",
					providerConfig("https://custom.test/v1", [{ id: "custom-a" }, { id: "custom-b" }], "openai-completions"),
				);
				registry.registerProvider("custom-provider", { headers: { "x-proxy": "enabled" } });
				registry.refresh();

				const models = getModelsForProvider(registry, "custom-provider");
				expect(models.map((m) => m.id)).toEqual(["custom-a", "custom-b"]);
				expect(models.every((m) => m.baseUrl === "https://custom.test/v1")).toBe(true);
				expect(await registry.getApiKeyAndHeaders(models[0])).toMatchObject({
					ok: true,
					headers: { "x-proxy": "enabled" },
				});
			});

			test("extension header values are sent as written, without a command or environment lookup", async () => {
				vi.stubEnv("PI_TEST_EXTENSION_HEADER_SECRET", "secret-value");
				const marker = join(tempDir, "command-ran");
				const values = { "x-command": `!touch "${marker}"`, "x-env": "PI_TEST_EXTENSION_HEADER_SECRET" };
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);

				registry.registerProvider("custom-provider", {
					...providerConfig("https://custom.test/v1", [{ id: "custom-a" }], "openai-completions"),
					headers: values,
				});
				const modelConfig = providerConfig("https://custom.test/v1", [{ id: "model-a" }], "openai-completions");
				registry.registerProvider("model-headers", {
					...modelConfig,
					models: [{ ...modelConfig.models![0], headers: values }],
				});

				for (const model of [
					registry.find("custom-provider", "custom-a")!,
					registry.find("model-headers", "model-a")!,
				]) {
					expect(await registry.getApiKeyAndHeaders(model)).toMatchObject({ ok: true, headers: values });
				}
				expect(existsSync(marker)).toBe(false);
			});
		});
	});

	describe("auth refresh across processes", () => {
		test("refreshAvailableModels returns while provider catalog refresh is still pending", async () => {
			vi.stubEnv("PI_OFFLINE", "0");
			vi.stubEnv("OPENAI_API_KEY", "test-openai-key");
			const registry = ModelRegistry.inMemory(authStorage);
			let providerCatalogRequested = false;
			vi.stubGlobal(
				"fetch",
				vi.fn((input: string | URL | Request) => {
					if (String(input).includes("prime-agent-catalog/main/models/catalog.v1.json"))
						providerCatalogRequested = true;
					return new Promise<Response>(() => {});
				}),
			);

			// Deterministic non-blocking proof: refreshAvailableModels resolves before the
			// pending fetch settles, and the fetch was started. A deferred promise stands in
			// for the network; no wall-clock timer is involved.
			const models = await registry.refreshAvailableModels();
			expect(models.length).toBeGreaterThan(0);
			expect(providerCatalogRequested).toBe(true);
			await registry.waitForPendingModelRefreshes(1_000).catch(() => undefined);
		});

		test("model catalog includes unauthenticated public models and hides private Prime routes", async () => {
			vi.stubEnv("PI_OFFLINE", "0");
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response("not found", { status: 404 })),
			);
			const savedPrimeApiKey = process.env.PRIME_API_KEY;
			const savedOpenAiApiKey = process.env.OPENAI_API_KEY;
			delete process.env.PRIME_API_KEY;
			delete process.env.OPENAI_API_KEY;
			try {
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);

				const unauthenticated = await registry.refreshModelCatalog();
				expect(unauthenticated.models.some((model) => model.provider === "openai")).toBe(true);
				expect(unauthenticated.configuredProviders).not.toContain("openai");
				expect(
					unauthenticated.models.some(
						(model) => model.provider === "prime-inference" && model.id.startsWith("internal/"),
					),
				).toBe(false);

				authStorage.setRuntimeApiKey("openai", "test-key");
				const authenticated = await registry.refreshModelCatalog();
				expect(authenticated.configuredProviders).toContain("openai");
			} finally {
				if (savedPrimeApiKey !== undefined) {
					process.env.PRIME_API_KEY = savedPrimeApiKey;
				}
				if (savedOpenAiApiKey !== undefined) {
					process.env.OPENAI_API_KEY = savedOpenAiApiKey;
				}
			}
		});

		test("refresh() picks up credentials written by another process", () => {
			const savedEnvKey = process.env.PRIME_API_KEY;
			delete process.env.PRIME_API_KEY;
			try {
				const registry = ModelRegistry.create(authStorage, modelsJsonPath);
				expect(registry.getAvailable().some((m) => m.provider === "prime-inference")).toBe(false);

				const otherProcessAuth = AuthStorage.create(join(tempDir, "auth.json"));
				otherProcessAuth.set("prime-inference", { type: "api_key", key: "test-key" });

				registry.refresh();
				expect(registry.getAvailable().some((m) => m.provider === "prime-inference")).toBe(true);
			} finally {
				if (savedEnvKey !== undefined) {
					process.env.PRIME_API_KEY = savedEnvKey;
				}
			}
		});
	});

	describe("API key resolution and stale auth", () => {
		function providerWithApiKey(apiKey: string) {
			return {
				baseUrl: "https://example.com/v1",
				apiKey,
				api: "anthropic-messages",
				models: [
					{
						id: "test-model",
						name: "Test Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 100000,
						maxTokens: 8000,
					},
				],
			};
		}

		test.each<[string, string, Record<string, unknown>]>([
			[
				"an environment variable name",
				"TEST_API_KEY_STATUS_TEST_98765",
				{ configured: true, source: "environment", label: "TEST_API_KEY_STATUS_TEST_98765" },
			],
			["a literal value", "literal_api_key_value", { configured: true, source: "models_json_key" }],
		])("provider auth status reports %s from models.json", (_name, apiKey, expected) => {
			vi.stubEnv("TEST_API_KEY_STATUS_TEST_98765", "status-test-key");
			writeRawModelsJson({ "custom-provider": providerWithApiKey(apiKey) });

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(registry.getProviderAuthStatus("custom-provider")).toEqual(expected);
		});

		test("provider auth status reports command apiKey values without executing them", () => {
			const counterFile = join(tempDir, "status-counter");
			writeFileSync(counterFile, "0");
			const counterPath = toShPath(counterFile);
			writeRawModelsJson({
				"custom-provider": providerWithApiKey(`!sh -c 'echo 1 > "${counterPath}"; echo key-value'`),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(registry.getProviderAuthStatus("custom-provider")).toEqual({
				configured: true,
				source: "models_json_command",
			});
			expect(readFileSync(counterFile, "utf-8")).toBe("0");
		});

		test("provider auth status reports stale command auth without executing it", () => {
			const counterFile = join(tempDir, "stale-status-counter");
			writeFileSync(counterFile, "0");
			const counterPath = toShPath(counterFile);
			const command = `!sh -c 'count=$(cat "${counterPath}"); echo $((count + 1)) > "${counterPath}"; echo key-value'`;
			writeRawModelsJson({
				"custom-provider": providerWithApiKey(command),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			expect(registry.markProviderAuthStale("custom-provider")).toBe(true);
			expect(readFileSync(counterFile, "utf-8").trim()).toBe("1");
			writeFileSync(counterFile, "0");

			expect(registry.getProviderAuthStatus("custom-provider")).toEqual({
				configured: false,
				source: "stale",
				label: "expired",
			});
			expect(readFileSync(counterFile, "utf-8").trim()).toBe("0");
		});

		test("provider auth status reports models.json auth when stored auth is stale", async () => {
			authStorage.setRuntimeApiKey("custom-provider", "stale-runtime-key");
			expect(authStorage.markAuthStale("custom-provider")).toBe(true);
			writeRawModelsJson({
				"custom-provider": providerWithApiKey("literal_api_key_value"),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const model = registry.find("custom-provider", "test-model");
			expect(model).toBeDefined();

			expect(registry.getProviderAuthStatus("custom-provider")).toEqual({
				configured: true,
				source: "models_json_key",
			});
			await expect(registry.getApiKeyForProvider("custom-provider")).resolves.toBe("literal_api_key_value");
			await expect(registry.getApiKeyAndHeaders(model!)).resolves.toMatchObject({
				ok: true,
				apiKey: "literal_api_key_value",
			});
		});

		test("stale marking uses the auth source resolved for the last request", async () => {
			const providerId = `test-oauth-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			registerOAuthProvider({
				id: providerId,
				name: "Test OAuth Fallback",
				async login() {
					throw new Error("Not used in this test");
				},
				async refreshToken() {
					throw new Error("refresh failed");
				},
				getApiKey(credentials) {
					return `Bearer ${credentials.access}`;
				},
			});
			authStorage.set(providerId, {
				type: "oauth",
				refresh: "refresh-token",
				access: "expired-access-token",
				expires: Date.now() - 10_000,
			});
			writeRawModelsJson({
				[providerId]: providerWithApiKey("literal_api_key_value"),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			await expect(registry.getApiKeyForProvider(providerId)).resolves.toBe("literal_api_key_value");
			const token = registry.getCurrentProviderAuthSourceToken(providerId);
			expect(token?.source).toBe("models_json_key");
			expect(token).toBeDefined();
			expect(registry.markProviderAuthSourceStale(token!)).toBe(true);

			await expect(registry.getApiKeyForProvider(providerId)).resolves.toBeUndefined();
			expect(authStorage.getAuthStatus(providerId)).toEqual({
				configured: true,
				source: "stored",
			});
		});

		test("changed literal models.json apiKey no longer matches stale provider marker", async () => {
			writeRawModelsJson({
				"custom-provider": providerWithApiKey("stale-key"),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			await expect(registry.getApiKeyForProvider("custom-provider")).resolves.toBe("stale-key");
			expect(registry.markProviderAuthStale("custom-provider")).toBe(true);
			expect(registry.getProviderAuthStatus("custom-provider")).toEqual({
				configured: false,
				source: "stale",
				label: "expired",
			});
			expect(registry.getAvailable().some((model) => model.provider === "custom-provider")).toBe(false);

			writeRawModelsJson({
				"custom-provider": providerWithApiKey("fresh-key"),
			});
			registry.refresh();

			expect(registry.getProviderAuthStatus("custom-provider")).toEqual({
				configured: true,
				source: "models_json_key",
			});
			expect(registry.getAvailable().some((model) => model.provider === "custom-provider")).toBe(true);
			await expect(registry.getApiKeyForProvider("custom-provider")).resolves.toBe("fresh-key");
		});

		test("clearProviderAuthStale restores availability for explicit model selection", async () => {
			writeRawModelsJson({
				"custom-provider": providerWithApiKey("literal_api_key_value"),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			await expect(registry.getApiKeyForProvider("custom-provider")).resolves.toBe("literal_api_key_value");
			expect(registry.markProviderAuthStale("custom-provider")).toBe(true);
			expect(registry.getAvailable().some((model) => model.provider === "custom-provider")).toBe(false);

			registry.clearProviderAuthStale("custom-provider");

			expect(registry.getAvailable().some((model) => model.provider === "custom-provider")).toBe(true);
			await expect(registry.getApiKeyForProvider("custom-provider")).resolves.toBe("literal_api_key_value");
		});

		test.each([
			"team change",
			"logout",
			"missing team",
			"missing credentials",
			"active credentials",
			"rotated credentials",
		] as const)("recovers stale Prime Agent private-model access but invalidates it after %s", async (change) => {
			vi.stubEnv("PRIME_API_KEY", "");
			vi.stubEnv("PRIME_TEAM_ID", "");
			vi.stubEnv("PI_OFFLINE", "0");
			const configPath = join(tempDir, "prime-config.json");
			writeFileSync(
				configPath,
				JSON.stringify({ api_key: "dev-key", team_id: "dev-team", base_url: "http://localhost:8000" }),
			);
			const agentAuth = AuthStorage.inMemory(
				{
					"prime-inference": {
						type: "api_key",
						key: "prime-test-key",
						primeTeam: { teamId: "team-a", name: "Research" },
					},
				},
				{ primeCliConfigPath: configPath, usePrimeCliConfig: true },
			);
			const registry = ModelRegistry.create(agentAuth, modelsJsonPath);
			const modelId = "internal/live-private-model";
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
				async () =>
					new Response(
						JSON.stringify({
							data: [
								{
									id: modelId,
									pricing: { input_usd_per_mtok: 1, output_usd_per_mtok: 2 },
									specs: {
										context_window: 200_000,
										max_output_tokens: 20_000,
										supports_reasoning: true,
										modalities: { input: ["text"], output: ["text"] },
									},
								},
							],
						}),
					),
			);
			try {
				registry.registerProvider("unrelated-extension", { baseUrl: "https://unused.invalid" });
				const model = (await registry.refreshAvailableModels()).find((candidate) => candidate.id === modelId)!;
				await registry.waitForPendingModelRefreshes(1000);
				expect(model).toBeDefined();
				const request = fetchSpy.mock.calls.find(([, init]) => new Headers(init?.headers).has("Authorization"));
				expect(String(request?.[0])).toBe("https://api.pinference.ai/api/v1/models");
				expect(new Headers(request?.[1]?.headers).get("Authorization")).toBe("Bearer prime-test-key");
				writeFileSync(
					configPath,
					JSON.stringify({
						api_key: "changed-dev-key",
						team_id: "changed-dev-team",
						base_url: "http://localhost:9000",
					}),
				);
				await expect(agentAuth.getApiKey("prime-inference")).resolves.toBe("prime-test-key");
				expect(agentAuth.getProviderHeaders("prime-inference")).toEqual({ "X-Prime-Team-ID": "team-a" });
				const authorizedFetchCount = fetchSpy.mock.calls.filter(([, init]) =>
					new Headers(init?.headers).has("Authorization"),
				).length;
				expect(authorizedFetchCount).toBeGreaterThan(0);
				expect(registry.markProviderAuthStale("prime-inference")).toBe(true);

				registry.unregisterProvider("unrelated-extension");
				await expect(registry.canUseModel(model, { assumeAuthConfigured: true })).resolves.toBe(true);
				await Promise.all([registry.refreshAvailableModels(), registry.refreshAvailableModels()]);
				expect(registry.find("prime-inference", modelId)).toEqual(model);

				expect(agentAuth.getProviderHeaders("prime-inference")).toEqual({ "X-Prime-Team-ID": "team-a" });
				expect(registry.hasConfiguredAuth(model)).toBe(false);
				await expect(agentAuth.getApiKey("prime-inference")).resolves.toBeUndefined();
				await expect(registry.canUseModel(model, { assumeAuthConfigured: true })).resolves.toBe(true);
				registry.clearProviderAuthStale("prime-inference");
				await expect(registry.canUseModel(model)).resolves.toBe(true);
				await expect(agentAuth.getApiKey("prime-inference")).resolves.toBe("prime-test-key");

				const invalidationFetchCount = fetchSpy.mock.calls.filter(([, init]) =>
					new Headers(init?.headers).has("Authorization"),
				).length;
				expect(registry.markProviderAuthStale("prime-inference")).toBe(true);
				switch (change) {
					case "team change":
						agentAuth.setPrimeInferenceTeamSelection({ teamId: "team-b", name: "Other team" });
						break;
					case "logout":
						agentAuth.logout("prime-inference");
						break;
					case "missing team":
						agentAuth.setPrimeInferenceTeamSelection(null);
						break;
					case "missing credentials":
						agentAuth.remove("prime-inference");
						break;
					case "active credentials":
						registry.clearProviderAuthStale("prime-inference");
						break;
					case "rotated credentials":
						agentAuth.setPrimeInferenceApiKey("rotated-key", { teamId: "team-a", name: "Research" });
						break;
				}
				registry.refresh();
				expect(registry.find("prime-inference", modelId)).toBeUndefined();
				await expect(registry.canUseModel(model, { assumeAuthConfigured: true })).resolves.toBe(false);
				expect(
					fetchSpy.mock.calls.filter(([, init]) => new Headers(init?.headers).has("Authorization")),
				).toHaveLength(invalidationFetchCount);
			} finally {
				fetchSpy.mockRestore();
				vi.unstubAllEnvs();
			}
		});

		test("resolves rotated environment and command credentials without caching", async () => {
			const envKey = "TEST_API_KEY_ROTATION_98765";
			const tokenFile = join(tempDir, "rotating-models-json-token");
			const tokenPath = toShPath(tokenFile);
			vi.stubEnv(envKey, "env-key-1");
			writeFileSync(tokenFile, "command-key-1");
			writeRawModelsJson({
				"env-provider": providerWithApiKey(envKey),
				"command-provider": {
					...providerWithApiKey(`!sh -c 'cat "${tokenPath}"'`),
					authHeader: true,
				},
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);
			const commandModel = registry.find("command-provider", "test-model");
			expect(commandModel).toBeDefined();
			await expect(registry.getApiKeyForProvider("env-provider")).resolves.toBe("env-key-1");
			await expect(registry.getApiKeyAndHeaders(commandModel!)).resolves.toEqual({
				ok: true,
				apiKey: "command-key-1",
				headers: { Authorization: "Bearer command-key-1" },
			});

			vi.stubEnv(envKey, "env-key-2");
			writeFileSync(tokenFile, "command-key-2");

			await expect(registry.getApiKeyForProvider("env-provider")).resolves.toBe("env-key-2");
			await expect(registry.getApiKeyAndHeaders(commandModel!)).resolves.toEqual({
				ok: true,
				apiKey: "command-key-2",
				headers: { Authorization: "Bearer command-key-2" },
			});
		});

		test("changed command-backed apiKey no longer matches stale models.json marker", async () => {
			const tokenFile = join(tempDir, "models-json-token");
			writeFileSync(tokenFile, "stale-key");
			const tokenPath = toShPath(tokenFile);

			writeRawModelsJson({
				"custom-provider": providerWithApiKey(`!sh -c 'cat "${tokenPath}"'`),
			});

			const registry = ModelRegistry.create(authStorage, modelsJsonPath);

			await expect(registry.getApiKeyForProvider("custom-provider")).resolves.toBe("stale-key");
			expect(registry.markProviderAuthStale("custom-provider")).toBe(true);
			await expect(registry.getApiKeyForProvider("custom-provider")).resolves.toBeUndefined();
			expect(registry.getProviderAuthStatus("custom-provider")).toEqual({
				configured: false,
				source: "stale",
				label: "expired",
			});

			writeFileSync(tokenFile, "fresh-key");

			await expect(registry.getApiKeyForProvider("custom-provider")).resolves.toBe("fresh-key");
			expect(registry.getProviderAuthStatus("custom-provider")).toEqual({
				configured: true,
				source: "models_json_command",
			});
		});
	});
});

describe("subagent Prime Inference discovery", () => {
	test("finds a newly fetched public Prime Inference model without opening the picker", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-subagent-models-"));
		try {
			vi.stubEnv("PI_OFFLINE", "0");
			const auth = AuthStorage.create(join(directory, "auth.json"));
			auth.set("prime-inference", { type: "api_key", key: "prime-key" });
			const registry = ModelRegistry.create(auth, join(directory, "models.json"));
			const bundled = getModels("prime-inference") as Model<"openai-completions">[];
			const entries = bundled.map((model) => ({
				id: model.id,
				display_name: model.name,
				pricing: { input_usd_per_mtok: model.cost.input, output_usd_per_mtok: model.cost.output },
				specs: {
					context_window: model.contextWindow,
					max_output_tokens: model.maxTokens,
					modalities: { input: model.input, output: ["text"] },
					supports_reasoning: model.reasoning,
				},
			}));
			entries.push({
				id: "test/new-public-model",
				display_name: "New public model",
				pricing: { input_usd_per_mtok: 1, output_usd_per_mtok: 2 },
				specs: {
					context_window: 200_000,
					max_output_tokens: 20_000,
					modalities: { input: ["text"], output: ["text"] },
					supports_reasoning: false,
				},
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(async (input: string | URL | Request) =>
					String(input).includes("api.pinference.ai/api/v1/models")
						? new Response(JSON.stringify({ object: "list", data: entries }))
						: new Response("not found", { status: 404 }),
				),
			);
			expect(
				(await registry.getExecutableModels()).some(
					(model) => model.provider === "prime-inference" && model.id === "test/new-public-model",
				),
			).toBe(true);
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

describe("issue #702 codex model discovery client version", () => {
	const originalFetch = globalThis.fetch;
	let codexTempDir: string;

	beforeEach(() => {
		vi.stubEnv("PI_OFFLINE", "0");
		codexTempDir = mkdtempSync(join(tmpdir(), "codex-client-version-"));
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.unstubAllEnvs();
		rmSync(codexTempDir, { recursive: true, force: true });
	});

	function codexAccessToken(accountId: string): string {
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		).toString("base64url");
		return `header.${payload}.signature`;
	}

	test("sends a Codex CLI client version on the discovery request instead of the package version", async () => {
		const authPath = join(codexTempDir, "auth.json");
		writeFileSync(
			authPath,
			JSON.stringify({
				"openai-codex": {
					type: "oauth",
					access: codexAccessToken("account-123"),
					refresh: "refresh-token",
					expires: Date.now() + 60 * 60 * 1000,
					accountId: "account-123",
				},
			}),
		);
		const registry = ModelRegistry.create(AuthStorage.create(authPath), join(codexTempDir, "models.json"));
		const codexModels = registry.getAvailable().filter((model) => model.provider === "openai-codex");
		expect(codexModels.length).toBeGreaterThan(0);
		const requestedUrls: string[] = [];
		globalThis.fetch = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
			requestedUrls.push(input instanceof Request ? input.url : input.toString());
			return new Response(JSON.stringify({ models: codexModels.map((model) => ({ slug: model.id })) }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof globalThis.fetch;

		const executable = await registry.getExecutableModels();

		const discoveryUrl = requestedUrls.find((url) => url.includes("/codex/models"));
		expect(discoveryUrl).toBeDefined();
		const clientVersion = new URL(discoveryUrl ?? "").searchParams.get("client_version");
		// Prime Agent's own version is 0.x well below this floor, so comparing against VERSION
		// would pass today and break silently once the package version reaches the pinned constant.
		expect(clientVersion).toMatch(/^\d+\.\d+\.\d+$/);
		const [major, minor] = (clientVersion ?? "0.0.0").split(".").map(Number);
		// 0.155.x is the floor at which ChatGPT discovery also lists GPT-6 Sol and Luna (discussion
		// #2544); 0.153.x only listed GPT-6 Astra (discussion #2062).
		expect((major ?? 0) > 0 || (minor ?? 0) >= 155).toBe(true);
		expect(executable.some((model) => model.provider === "openai-codex")).toBe(true);
	});
});
