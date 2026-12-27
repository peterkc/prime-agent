/**
 * Model registry - manages built-in and custom models, provides API key resolution.
 */

import { Buffer } from "node:buffer";
import { createHash, createHmac } from "node:crypto";
import {
	type AnthropicMessagesCompat,
	type Api,
	type AssistantMessageEventStream,
	type Context,
	getModels,
	getProviders,
	type KnownProvider,
	type Model,
	type OAuthProviderInterface,
	type OpenAICompletionsCompat,
	type OpenAIResponsesCompat,
	parsePrimeInferenceModelCatalog,
	registerApiProvider,
	resetApiProviders,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { registerBuiltinMcpOAuthProviders } from "@earendil-works/pi-ai/mcp";
import {
	getOAuthProvider,
	getXaiSubscriptionModel,
	registerOAuthProvider,
	resetOAuthProviders,
} from "@earendil-works/pi-ai/oauth";
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { type Static, type TProperties, Type } from "typebox";
import type { Validator } from "typebox/compile";
import type { TLocalizedValidationError } from "typebox/error";
import { Value } from "typebox/value";
import { getAgentDir } from "../config.js";
import { writeFileAtomicSync } from "../utils/atomic-file.js";
import type { AuthSourceToken, AuthStatus, AuthStorage, OAuthCredential } from "./auth-storage.js";
import { getBundledModels } from "./bundled-model-catalog.js";
import { refreshDefaultModelCatalog } from "./default-model-catalog.js";
import { CATALOG_REFRESH_INTERVAL_MS, CatalogCache, isCatalogOffline } from "./model-catalog-cache.js";
import { PRIME_INFERENCE_PROVIDER_ID } from "./prime-inference-auth.js";
import {
	buildPrimeInferenceModels,
	mergePrimeInferenceModels,
	readCachedPrimeInferenceModels,
	refreshPrimeInferenceModels,
} from "./prime-inference-model-catalog.js";
import {
	fetchAuthorizedPrivatePrimeInferenceModels,
	getPrivatePrimeInferenceModels,
	isPrivatePrimeInferenceModel,
} from "./prime-inference-models.js";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "./provider-display-names.js";
import { PROVIDER_MODEL_CATALOG_URL, parseProviderModelCatalog } from "./provider-model-catalog.js";
import {
	resolveConfigValueOrThrow,
	resolveConfigValueUncached,
	resolveHeadersOrThrow,
} from "./resolve-config-value.js";

const PercentileCutoffsSchema = Type.Object({
	p50: Type.Optional(Type.Number()),
	p75: Type.Optional(Type.Number()),
	p90: Type.Optional(Type.Number()),
	p99: Type.Optional(Type.Number()),
});

const OpenRouterRoutingSchema = Type.Object({
	allow_fallbacks: Type.Optional(Type.Boolean()),
	require_parameters: Type.Optional(Type.Boolean()),
	data_collection: Type.Optional(Type.Union([Type.Literal("deny"), Type.Literal("allow")])),
	zdr: Type.Optional(Type.Boolean()),
	enforce_distillable_text: Type.Optional(Type.Boolean()),
	order: Type.Optional(Type.Array(Type.String())),
	only: Type.Optional(Type.Array(Type.String())),
	ignore: Type.Optional(Type.Array(Type.String())),
	quantizations: Type.Optional(Type.Array(Type.String())),
	sort: Type.Optional(
		Type.Union([
			Type.String(),
			Type.Object({
				by: Type.Optional(Type.String()),
				partition: Type.Optional(Type.Union([Type.String(), Type.Null()])),
			}),
		]),
	),
	max_price: Type.Optional(
		Type.Object({
			prompt: Type.Optional(Type.Union([Type.Number(), Type.String()])),
			completion: Type.Optional(Type.Union([Type.Number(), Type.String()])),
			image: Type.Optional(Type.Union([Type.Number(), Type.String()])),
			audio: Type.Optional(Type.Union([Type.Number(), Type.String()])),
			request: Type.Optional(Type.Union([Type.Number(), Type.String()])),
		}),
	),
	preferred_min_throughput: Type.Optional(Type.Union([Type.Number(), PercentileCutoffsSchema])),
	preferred_max_latency: Type.Optional(Type.Union([Type.Number(), PercentileCutoffsSchema])),
});

const VercelGatewayRoutingSchema = Type.Object({
	only: Type.Optional(Type.Array(Type.String())),
	order: Type.Optional(Type.Array(Type.String())),
});

const ThinkingLevelMapValueSchema = Type.Union([Type.String(), Type.Null()]);
const ThinkingLevelMapSchema = Type.Object({
	off: Type.Optional(ThinkingLevelMapValueSchema),
	minimal: Type.Optional(ThinkingLevelMapValueSchema),
	low: Type.Optional(ThinkingLevelMapValueSchema),
	medium: Type.Optional(ThinkingLevelMapValueSchema),
	high: Type.Optional(ThinkingLevelMapValueSchema),
	xhigh: Type.Optional(ThinkingLevelMapValueSchema),
	max: Type.Optional(ThinkingLevelMapValueSchema),
});

const OpenAICompletionsCompatSchema = Type.Object({
	supportsStore: Type.Optional(Type.Boolean()),
	supportsDeveloperRole: Type.Optional(Type.Boolean()),
	supportsReasoningEffort: Type.Optional(Type.Boolean()),
	supportsUsageInStreaming: Type.Optional(Type.Boolean()),
	maxTokensField: Type.Optional(Type.Union([Type.Literal("max_completion_tokens"), Type.Literal("max_tokens")])),
	requiresToolResultName: Type.Optional(Type.Boolean()),
	requiresAssistantAfterToolResult: Type.Optional(Type.Boolean()),
	requiresThinkingAsText: Type.Optional(Type.Boolean()),
	requiresReasoningContentOnAssistantMessages: Type.Optional(Type.Boolean()),
	thinkingFormat: Type.Optional(
		Type.Union([
			Type.Literal("openai"),
			Type.Literal("openrouter"),
			Type.Literal("deepseek"),
			Type.Literal("zai"),
			Type.Literal("qwen"),
			Type.Literal("qwen-chat-template"),
		]),
	),
	cacheControlFormat: Type.Optional(Type.Literal("anthropic")),
	openRouterRouting: Type.Optional(OpenRouterRoutingSchema),
	vercelGatewayRouting: Type.Optional(VercelGatewayRoutingSchema),
	supportsStrictMode: Type.Optional(Type.Boolean()),
	supportsLongCacheRetention: Type.Optional(Type.Boolean()),
});

const OpenAIResponsesCompatSchema = Type.Object({
	sendSessionIdHeader: Type.Optional(Type.Boolean()),
	supportsLongCacheRetention: Type.Optional(Type.Boolean()),
});

const AnthropicMessagesCompatSchema = Type.Object({
	supportsEagerToolInputStreaming: Type.Optional(Type.Boolean()),
	supportsLongCacheRetention: Type.Optional(Type.Boolean()),
});

const ProviderCompatSchema = Type.Union([
	OpenAICompletionsCompatSchema,
	OpenAIResponsesCompatSchema,
	AnthropicMessagesCompatSchema,
]);

// Most fields are optional with sensible defaults for local models (Ollama, LM Studio, etc.)
const ModelDefinitionSchema = Type.Object({
	id: Type.String({ minLength: 1 }),
	name: Type.Optional(Type.String({ minLength: 1 })),
	api: Type.Optional(Type.String({ minLength: 1 })),
	baseUrl: Type.Optional(Type.String({ minLength: 1 })),
	reasoning: Type.Optional(Type.Boolean()),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	input: Type.Optional(Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]))),
	cost: Type.Optional(
		Type.Object({
			input: Type.Number(),
			output: Type.Number(),
			cacheRead: Type.Number(),
			cacheWrite: Type.Number(),
		}),
	),
	contextWindow: Type.Optional(Type.Number()),
	maxTokens: Type.Optional(Type.Number()),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	compat: Type.Optional(ProviderCompatSchema),
});

const ModelOverrideSchema = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1 })),
	reasoning: Type.Optional(Type.Boolean()),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	input: Type.Optional(Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]))),
	cost: Type.Optional(
		Type.Object({
			input: Type.Optional(Type.Number()),
			output: Type.Optional(Type.Number()),
			cacheRead: Type.Optional(Type.Number()),
			cacheWrite: Type.Optional(Type.Number()),
		}),
	),
	contextWindow: Type.Optional(Type.Number()),
	maxTokens: Type.Optional(Type.Number()),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	compat: Type.Optional(ProviderCompatSchema),
});

type ModelOverride = Static<typeof ModelOverrideSchema>;

const DiscoverSchema = Type.Object({
	defaults: Type.Optional(
		Type.Object({
			contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
			maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
			input: ModelDefinitionSchema.properties.input,
			reasoning: ModelDefinitionSchema.properties.reasoning,
			cost: ModelDefinitionSchema.properties.cost,
		}),
	),
});

const ProviderConfigSchema = Type.Object({
	name: Type.Optional(Type.String({ minLength: 1 })),
	baseUrl: Type.Optional(Type.String({ minLength: 1 })),
	apiKey: Type.Optional(Type.String({ minLength: 1 })),
	api: Type.Optional(Type.String({ minLength: 1 })),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	compat: Type.Optional(ProviderCompatSchema),
	authHeader: Type.Optional(Type.Boolean()),
	models: Type.Optional(Type.Array(ModelDefinitionSchema)),
	modelOverrides: Type.Optional(Type.Record(Type.String(), ModelOverrideSchema)),
	discover: Type.Optional(DiscoverSchema),
});

const ModelsConfigSchema = Type.Object({
	providers: Type.Record(Type.String(), ProviderConfigSchema),
});

// typebox/compile costs ~300ms to import, so the models.json validator loads
// lazily. The first load of an existing models.json proceeds on JSON parsing +
// validateConfig() and reports schema errors asynchronously once the validator
// is ready; subsequent refreshes validate synchronously.
let validateModelsConfig: Validator<TProperties, typeof ModelsConfigSchema> | undefined;
let modelsValidatorPromise: Promise<void> | undefined;

function preloadModelsConfigValidator(): Promise<void> {
	modelsValidatorPromise ??= import("typebox/compile").then(({ Compile }) => {
		validateModelsConfig = Compile(ModelsConfigSchema);
	});
	return modelsValidatorPromise;
}

type ModelsConfig = Static<typeof ModelsConfigSchema>;

function formatValidationPath(error: TLocalizedValidationError): string {
	if (error.keyword === "required") {
		const requiredProperties = (error.params as { requiredProperties?: string[] }).requiredProperties;
		const requiredProperty = requiredProperties?.[0];
		if (requiredProperty) {
			const basePath = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
			return basePath ? `${basePath}.${requiredProperty}` : requiredProperty;
		}
	}
	const path = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
	return path || "root";
}

/** Strip `//` line comments and trailing commas from JSON, leaving string literals untouched. */
function stripJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => tail ?? (m[0] === '"' ? m : ""));
}

/** Provider override config (baseUrl, compat) without request auth/headers */
interface ProviderOverride {
	baseUrl?: string;
	compat?: Model<Api>["compat"];
}

interface ProviderRequestConfig {
	apiKey?: string;
	headers?: Record<string, string>;
	authHeader?: boolean;
	/** Set for configs an extension registered: their header values are sent as written. */
	fromExtension?: boolean;
}

type ProviderRequestAuthSource = {
	source: "environment" | "models_json_key" | "models_json_command";
	configured: true;
	label?: string;
	identityFingerprint: string;
	valueFingerprint?: string;
	resolveValueFingerprint?: () => string | undefined;
};

export type ResolvedRequestAuth =
	| {
			ok: true;
			apiKey?: string;
			headers?: Record<string, string>;
			requestModel?: Model<Api>;
	  }
	| {
			ok: false;
			error: string;
	  };

export interface ModelCatalogSnapshot {
	models: Model<Api>[];
	configuredProviders: string[];
}

/** Result of loading custom models from models.json */
interface CustomModelsResult {
	models: Model<Api>[];
	/** Providers with baseUrl/headers/apiKey overrides for built-in models */
	overrides: Map<string, ProviderOverride>;
	/** Per-model overrides: provider -> modelId -> override */
	modelOverrides: Map<string, Map<string, ModelOverride>>;
	error: string | undefined;
}

function emptyCustomModelsResult(error?: string): CustomModelsResult {
	return { models: [], overrides: new Map(), modelOverrides: new Map(), error };
}

function mergeCompat(
	baseCompat: Model<Api>["compat"],
	overrideCompat: ModelOverride["compat"],
): Model<Api>["compat"] | undefined {
	if (!overrideCompat) return baseCompat;

	const base = baseCompat as OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat | undefined;
	const override = overrideCompat as OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat;
	const merged = { ...base, ...override } as OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat;

	const baseCompletions = base as OpenAICompletionsCompat | undefined;
	const overrideCompletions = override as OpenAICompletionsCompat;
	const mergedCompletions = merged as OpenAICompletionsCompat;

	if (baseCompletions?.openRouterRouting || overrideCompletions.openRouterRouting) {
		mergedCompletions.openRouterRouting = {
			...baseCompletions?.openRouterRouting,
			...overrideCompletions.openRouterRouting,
		};
	}

	if (baseCompletions?.vercelGatewayRouting || overrideCompletions.vercelGatewayRouting) {
		mergedCompletions.vercelGatewayRouting = {
			...baseCompletions?.vercelGatewayRouting,
			...overrideCompletions.vercelGatewayRouting,
		};
	}

	return merged as Model<Api>["compat"];
}

/**
 * Deep merge a model override into a model.
 * Handles nested objects (cost, compat) by merging rather than replacing.
 */
function applyModelOverride(model: Model<Api>, override: ModelOverride): Model<Api> {
	const result = { ...model };

	if (override.name !== undefined) result.name = override.name;
	if (override.reasoning !== undefined) result.reasoning = override.reasoning;
	if (override.thinkingLevelMap !== undefined) {
		result.thinkingLevelMap = { ...model.thinkingLevelMap, ...override.thinkingLevelMap };
	}
	if (override.input !== undefined) result.input = override.input as ("text" | "image")[];
	if (override.contextWindow !== undefined) result.contextWindow = override.contextWindow;
	if (override.maxTokens !== undefined) result.maxTokens = override.maxTokens;

	if (override.cost) {
		result.cost = {
			input: override.cost.input ?? model.cost.input,
			output: override.cost.output ?? model.cost.output,
			cacheRead: override.cost.cacheRead ?? model.cost.cacheRead,
			cacheWrite: override.cost.cacheWrite ?? model.cost.cacheWrite,
		};
	}

	result.compat = mergeCompat(model.compat, override.compat);

	return result;
}

const DiscoveryMetadataSchemas = {
	display_name: Type.String(),
	context_window: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
	max_output_tokens: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
	input_modalities: Type.Array(Type.String()),
	supported_reasoning_levels: Type.Array(Type.Object({ effort: Type.String() })),
	priority: Type.Number(),
};

function parseDiscoveredModels(
	value: unknown,
): { ok: true; models: Static<typeof ModelDefinitionSchema>[]; invalidFields: number } | { ok: false; kind: string } {
	if (!value || typeof value !== "object" || !("data" in value) || !Array.isArray(value.data)) {
		return { ok: false, kind: "invalid envelope" };
	}
	const rows: { model: Static<typeof ModelDefinitionSchema>; priority: number }[] = [];
	const seen = new Set<string>();
	let invalidFields = 0;
	for (const row of value.data) {
		if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
		seen.add(row.id);
		const model: Static<typeof ModelDefinitionSchema> = { id: row.id };
		let priority = Infinity;
		if (
			row.metadata !== undefined &&
			(!row.metadata || typeof row.metadata !== "object" || Array.isArray(row.metadata))
		) {
			invalidFields++;
		} else {
			const metadata: Record<string, unknown> = row.metadata ?? {};
			for (const [field, schema] of Object.entries(DiscoveryMetadataSchemas)) {
				const fieldValue = metadata[field];
				if (fieldValue === undefined) continue;
				if (!Value.Check(schema, fieldValue)) {
					invalidFields++;
					continue;
				}
				switch (field) {
					case "display_name":
						model.name = fieldValue as string;
						break;
					case "context_window":
						if (fieldValue !== null) model.contextWindow = fieldValue as number;
						break;
					case "max_output_tokens":
						if (fieldValue !== null) model.maxTokens = fieldValue as number;
						break;
					case "input_modalities": {
						const input = (fieldValue as string[]).filter(
							(modality): modality is "text" | "image" => modality === "text" || modality === "image",
						);
						model.input = input.length > 0 ? input : ["text"];
						break;
					}
					case "supported_reasoning_levels": {
						const efforts = (fieldValue as { effort: string }[]).map((entry) => entry.effort);
						model.reasoning = efforts.length > 0;
						model.thinkingLevelMap = { off: null, minimal: null };
						for (const effort of ["low", "medium", "high", "xhigh", "max"] as const)
							model.thinkingLevelMap[effort] = efforts.includes(effort) ? effort : null;
						break;
					}
					case "priority":
						priority = fieldValue as number;
						break;
				}
			}
		}
		rows.push({ model, priority });
	}
	return rows.length > 0
		? { ok: true, models: rows.sort((a, b) => a.priority - b.priority).map((row) => row.model), invalidFields }
		: { ok: false, kind: "no valid rows" };
}

function readOpenAICodexAccountId(token: string): string | undefined {
	try {
		const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
			"https://api.openai.com/auth"?: { chatgpt_account_id?: unknown };
		};
		const accountId = payload["https://api.openai.com/auth"]?.chatgpt_account_id;
		return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The Codex backend gates its model catalog on the reported client version: it answers HTTP 200 with a
 * catalog that grows as the version rises, so a low version yields a silently empty or partial list rather
 * than an error. Prime Agent's own package version is far below the Codex CLI's version line, so it must
 * report a supported Codex client version here instead.
 *
 * Model rows ship from the prime-agent-catalog repo through the live provider catalog fetch, so shipping
 * a new Codex subscription model needs no client-side model data. It still needs this constant raised to a
 * Codex CLI release whose catalog includes that model: `getExecutableModels()` below intersects the
 * registry with the discovered catalog, so a catalog model the backend omits is dropped.
 *
 * A stale constant fails silently and asymmetrically: `rlm` subagent delegation and `find_models()`
 * resolve through `getExecutableModels()` and lose the model, while `/model` reads the unfiltered
 * `getAvailable()` and keeps offering it.
 *
 * Catalog behaviour measured 2026-08-13 (#702: 0.153.x lists GPT-6 Astra) and 2026-09-24 (#2544: 0.155.x
 * and up also lists GPT-6 Sol and Luna); the constant tracks the current stable Codex CLI release.
 */
const OPENAI_CODEX_CLIENT_VERSION = "0.159.0";

function openAICodexModelsUrl(baseUrl: string): string {
	const normalized = baseUrl.replace(/\/+$/, "");
	let path: string;
	if (normalized.endsWith("/codex/responses")) {
		path = `${normalized.slice(0, -"/responses".length)}/models`;
	} else if (normalized.endsWith("/codex")) {
		path = `${normalized}/models`;
	} else {
		path = `${normalized}/codex/models`;
	}
	const url = new URL(path);
	url.searchParams.set("client_version", OPENAI_CODEX_CLIENT_VERSION);
	return url.toString();
}

function readOpenAICodexModelIds(value: unknown): Set<string> {
	if (!value || typeof value !== "object" || !("models" in value) || !Array.isArray(value.models)) {
		throw new Error("Invalid OpenAI Codex model catalog");
	}
	return new Set(
		value.models.flatMap((model) => {
			if (!model || typeof model !== "object" || !("slug" in model) || typeof model.slug !== "string") {
				return [];
			}
			return [model.slug];
		}),
	);
}

const PRIVATE_PRIME_AUTHORIZATION_CACHE_FILE = "prime-inference-private-models.json";
const PRIVATE_PRIME_AUTHORIZATION_CACHE_TTL_MS = 5 * 60_000;
const PRIVATE_PRIME_BACKGROUND_REFRESH_TIMEOUT_MS = 3_000;

interface PrivatePrimeAuthorizationCache {
	fingerprint: string;
	models: Model<"openai-completions">[];
	refreshedAt: number;
}

function privatePrimeAuthorizationFingerprint(apiKey: string, teamId: string): string {
	// Use the bearer token as a MAC key, not a password to hash. Keep the scope stable for disk cache reuse.
	return createHmac("sha256", apiKey)
		.update("prime-agent:private-prime-authorization:v1\0")
		.update(teamId)
		.digest("hex");
}

function isOfflineModeEnabled(): boolean {
	return isCatalogOffline();
}

/** How long a failed models.json discovery is skipped for the same settings and key. */
const DISCOVERY_RETRY_DELAY_MS = 30_000;

type DiscoveryRequest = {
	provider: string;
	baseUrl: string;
	settings: string;
	fingerprint: string;
	headers: Record<string, string>;
};
type DiscoveryResult = ReturnType<typeof parseDiscoveredModels>;

async function fetchDiscoveredModels({ baseUrl, headers }: DiscoveryRequest): Promise<DiscoveryResult> {
	let failure = "network or timeout";
	try {
		const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
			headers,
			signal: AbortSignal.timeout(5_000),
		});
		failure = `HTTP ${response.status}`;
		if (!response.ok) return { ok: false, kind: failure };
		failure = "invalid JSON";
		return parseDiscoveredModels(await response.json());
	} catch {
		return { ok: false, kind: failure };
	}
}

/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
export class ModelRegistry {
	private readonly bundledCatalogModels = getBundledModels();
	private models: Model<Api>[] = [];
	private readonly modelsJsonProviders = new Set<string>();
	private readonly unregisteredProviders = new Set<string>();
	private discoveryConfigs = new Map<string, Static<typeof ProviderConfigSchema>>();
	private discoveryCache = new Map<
		string,
		{ settings: string; fingerprint: string; models: Static<typeof ModelDefinitionSchema>[]; refreshedAt: number }
	>();
	private readonly discoveryFailures = new Map<string, { fingerprint: string; failedAt: number }>();
	private xaiModelSources = new WeakMap<Model<Api>, Model<Api>>();
	private readonly oauthModelSources = new WeakMap<Model<Api>, Model<Api>>();
	private readonly unmappedOAuthModels = new WeakSet<Model<Api>>();
	private providerRequestConfigs: Map<string, ProviderRequestConfig> = new Map();
	private staleProviderRequestAuthSources: Map<string, AuthSourceToken[]> = new Map();
	private lastProviderAuthSourceTokens: Map<string, AuthSourceToken> = new Map();
	private modelRequestHeaders: Map<string, { headers: Record<string, string>; fromExtension: boolean }> = new Map();
	private registeredProviders: Map<string, ProviderConfigInput> = new Map();
	private authorizedPrivatePrimeInferenceModelIds = new Set<string>();
	private authorizedPrivatePrimeInferenceModels: Model<"openai-completions">[] = [];
	private authorizedPrivatePrimeInferenceTeamId: string | undefined;
	private explicitPrivatePrimeInferenceModelIds = new Set<string>();
	private openAICodexModelsCache: { authFingerprint: string; modelIds: Set<string>; refreshedAt: number } | undefined;
	private backgroundPrivatePrimeAuthorization: { fingerprint: string; promise: Promise<void> } | undefined;
	private livePrimeInferenceModels: Model<"openai-completions">[] | undefined;
	private pendingPrimeInferenceCatalogRefresh: Promise<void> | undefined;
	private pendingProviderCatalogRefresh: Promise<void> | undefined;
	private readonly providerCatalog: CatalogCache<Model<Api>[]>;
	private catalogRefreshTimer?: ReturnType<typeof setInterval>;
	private scheduledCatalogRefresh?: Promise<void>;
	private loadError: string | undefined = undefined;

	/** Re-register dynamic OAuth providers (e.g. user MCP servers) after refresh() resets the registry. */
	private onOAuthProvidersReset?: () => void;

	private constructor(
		readonly authStorage: AuthStorage,
		private modelsJsonPath: string | undefined,
	) {
		const cachePath = (name: string) => (modelsJsonPath ? join(dirname(modelsJsonPath), "models", name) : undefined);
		const legacyCachePaths = (name: string) =>
			modelsJsonPath ? [join(dirname(modelsJsonPath), name), join(dirname(modelsJsonPath), "catalog", name)] : [];
		this.providerCatalog = new CatalogCache(
			PROVIDER_MODEL_CATALOG_URL,
			cachePath("provider-model-catalog.v1.json"),
			(payload) => parseProviderModelCatalog(payload, this.bundledCatalogModels),
			legacyCachePaths("provider-model-catalog.v1.json"),
		);
		this.loadModels();
		const reference = new WeakRef(this);
		const unsubscribe = authStorage.onChange(() => {
			const registry = reference.deref();
			if (registry) void registry.scheduleCatalogRefresh().catch(() => {});
			else unsubscribe();
		});
	}

	setOnOAuthProvidersReset(hook: () => void): void {
		this.onOAuthProvidersReset = hook;
	}

	static create(authStorage: AuthStorage, modelsJsonPath: string = join(getAgentDir(), "models.json")): ModelRegistry {
		return new ModelRegistry(authStorage, modelsJsonPath);
	}

	static inMemory(authStorage: AuthStorage): ModelRegistry {
		return new ModelRegistry(authStorage, undefined);
	}

	/**
	 * Reload models from disk (built-in + custom from models.json).
	 */
	refresh(): void {
		this.providerRequestConfigs.clear();
		this.modelRequestHeaders.clear();
		this.lastProviderAuthSourceTokens.clear();
		this.explicitPrivatePrimeInferenceModelIds.clear();
		this.loadError = undefined;

		// Credentials may have been written by another process (e.g. the UI
		// process saving a login while the session lives in the daemon).
		this.authStorage.reload();
		const teamId = this.authStorage.getProviderHeaders(PRIME_INFERENCE_PROVIDER_ID)?.["X-Prime-Team-ID"];
		// Direct refreshes must preserve same-team stale recovery, but invalidate changed auth immediately.
		if (
			this.authStorage.getAuthStatus(PRIME_INFERENCE_PROVIDER_ID).source !== "stale" ||
			!teamId ||
			teamId !== this.authorizedPrivatePrimeInferenceTeamId
		) {
			this.authorizedPrivatePrimeInferenceModelIds.clear();
			this.authorizedPrivatePrimeInferenceModels = [];
			this.authorizedPrivatePrimeInferenceTeamId = undefined;
		}
		resetApiProviders();
		resetOAuthProviders();
		// reset drops everything but model-provider built-ins; re-add MCP integrations
		// (built-in catalog + this session's user-declared servers via the hook).
		// NOTE: the OAuth registry is process-global. Built-in MCP providers are
		// identical across sessions so they always survive; a user-declared server
		// unique to another daemon session is dropped here and re-registered on that
		// session's next refresh. Fully isolating it would require a session-scoped
		// registry in pi-ai (out of scope here).
		registerBuiltinMcpOAuthProviders();
		this.onOAuthProvidersReset?.();

		this.reloadModelsAfterCatalogChange();
	}

	private reloadModelsAfterCatalogChange(): void {
		this.loadModels();
		this.reapplyRegisteredProviders();
	}

	private reapplyRegisteredProviders(): void {
		for (const [providerName, config] of this.registeredProviders.entries()) {
			this.applyProviderConfig(providerName, config);
		}
	}

	private primeInferenceCatalogCachePath(): string | undefined {
		return this.modelsJsonPath
			? join(dirname(this.modelsJsonPath), "models", "prime-inference-models-cache.json")
			: undefined;
	}

	private bundledPrimeInferenceModels(): Model<"openai-completions">[] {
		return this.bundledCatalogModels.filter(
			(model): model is Model<"openai-completions"> =>
				model.provider === PRIME_INFERENCE_PROVIDER_ID && model.api === "openai-completions",
		);
	}

	/**
	 * Get any error from loading models.json (undefined if no error).
	 */
	getError(): string | undefined {
		return this.loadError;
	}

	private loadModels(): void {
		this.modelsJsonProviders.clear();
		this.discoveryConfigs.clear();
		const {
			models: customModels,
			overrides,
			modelOverrides,
			error,
		} = this.modelsJsonPath ? this.loadCustomModels(this.modelsJsonPath) : emptyCustomModelsResult();

		if (error) {
			this.loadError = error;
		}

		for (const [provider, cached] of this.discoveryCache) {
			if (cached.settings !== JSON.stringify(this.discoveryConfigs.get(provider)))
				this.discoveryCache.delete(provider);
		}
		this.explicitPrivatePrimeInferenceModelIds = new Set(
			customModels.filter(isPrivatePrimeInferenceModel).map((model) => model.id),
		);
		const cachePath = this.primeInferenceCatalogCachePath();
		this.livePrimeInferenceModels ??= cachePath
			? readCachedPrimeInferenceModels(cachePath, this.bundledPrimeInferenceModels())
			: undefined;
		const privateModels = new Map(
			[...getPrivatePrimeInferenceModels(), ...this.authorizedPrivatePrimeInferenceModels].map((model) => [
				model.id,
				model,
			]),
		);
		const builtInModels = [
			...this.loadBuiltInModels(overrides, modelOverrides, this.livePrimeInferenceModels),
			...privateModels.values(),
		];
		this.models = this.mergeCustomModels(builtInModels, customModels);
	}

	/** Load built-in models and apply provider/model overrides */
	private loadBuiltInModels(
		overrides: Map<string, ProviderOverride>,
		modelOverrides: Map<string, Map<string, ModelOverride>>,
		livePrimeInferenceModels?: Model<"openai-completions">[],
	): Model<Api>[] {
		const remote = this.providerCatalog.get("public");
		const bundledModels = remote ? [...remote, ...this.bundledPrimeInferenceModels()] : this.bundledCatalogModels;
		return mergePrimeInferenceModels(bundledModels, livePrimeInferenceModels).map((model) => {
			const providerOverride = overrides.get(model.provider);
			const perModelOverrides = modelOverrides.get(model.provider);
			let configuredModel = model;

			if (providerOverride) {
				configuredModel = {
					...configuredModel,
					baseUrl: providerOverride.baseUrl ?? configuredModel.baseUrl,
					compat: mergeCompat(configuredModel.compat, providerOverride.compat),
				};
			}

			const modelOverride = perModelOverrides?.get(model.id);
			return modelOverride ? applyModelOverride(configuredModel, modelOverride) : configuredModel;
		});
	}

	/** Merge custom models into built-in list by provider+id (custom wins on conflicts). */
	private mergeCustomModels(builtInModels: Model<Api>[], customModels: Model<Api>[]): Model<Api>[] {
		const merged = [...builtInModels];
		for (const customModel of customModels) {
			const existingIndex = merged.findIndex((m) => m.provider === customModel.provider && m.id === customModel.id);
			if (existingIndex >= 0) {
				merged[existingIndex] = customModel;
			} else {
				merged.push(customModel);
			}
		}
		return merged;
	}

	private loadCustomModels(modelsJsonPath: string): CustomModelsResult {
		if (!existsSync(modelsJsonPath)) {
			return emptyCustomModelsResult();
		}

		try {
			const content = readFileSync(modelsJsonPath, "utf-8");
			const parsed = JSON.parse(stripJsonComments(content)) as unknown;

			if (
				parsed &&
				typeof parsed === "object" &&
				"providers" in parsed &&
				parsed.providers &&
				typeof parsed.providers === "object"
			) {
				for (const [providerName, provider] of Object.entries(parsed.providers)) {
					if (
						provider &&
						typeof provider === "object" &&
						"discover" in provider &&
						!Value.Check(DiscoverSchema, provider.discover)
					) {
						return emptyCustomModelsResult(
							`Invalid models.json schema:\n  - providers.${providerName}.discover: invalid discover configuration\n\nFile: ${modelsJsonPath}`,
						);
					}
				}
			}

			if (!validateModelsConfig) {
				// Validator not loaded yet (first refresh during startup): proceed on
				// validateConfig() below and report schema errors asynchronously once
				// the validator is ready. Later refreshes validate synchronously.
				void preloadModelsConfigValidator().then(() => {
					if (validateModelsConfig && !validateModelsConfig.Check(parsed)) {
						const errors =
							validateModelsConfig
								.Errors(parsed)
								.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
								.join("\n") || "Unknown schema error";
						console.error(`Invalid models.json schema:\n${errors}\n\nFile: ${modelsJsonPath}`);
					}
				});
			} else if (!validateModelsConfig.Check(parsed)) {
				const errors =
					validateModelsConfig
						.Errors(parsed)
						.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
						.join("\n") || "Unknown schema error";
				return emptyCustomModelsResult(`Invalid models.json schema:\n${errors}\n\nFile: ${modelsJsonPath}`);
			}

			const config = parsed as ModelsConfig;

			this.validateConfig(config);

			const overrides = new Map<string, ProviderOverride>();
			const modelOverrides = new Map<string, Map<string, ModelOverride>>();

			for (const [providerName, providerConfig] of Object.entries(config.providers)) {
				if (providerConfig.baseUrl || providerConfig.compat) {
					overrides.set(providerName, {
						baseUrl: providerConfig.baseUrl,
						compat: providerConfig.compat,
					});
				}

				this.modelsJsonProviders.add(providerName);
				if (providerConfig.discover !== undefined) this.discoveryConfigs.set(providerName, providerConfig);
				this.storeProviderRequestConfig(providerName, providerConfig);

				if (providerConfig.modelOverrides) {
					modelOverrides.set(providerName, new Map(Object.entries(providerConfig.modelOverrides)));
					for (const [modelId, modelOverride] of Object.entries(providerConfig.modelOverrides)) {
						this.storeModelHeaders(providerName, modelId, modelOverride.headers);
					}
				}
			}

			return { models: this.parseModels(config), overrides, modelOverrides, error: undefined };
		} catch (error) {
			if (error instanceof SyntaxError) {
				return emptyCustomModelsResult(`Failed to parse models.json: ${error.message}\n\nFile: ${modelsJsonPath}`);
			}
			return emptyCustomModelsResult(
				`Failed to load models.json: ${error instanceof Error ? error.message : error}\n\nFile: ${modelsJsonPath}`,
			);
		}
	}

	private validateConfig(config: ModelsConfig): void {
		const builtInProviders = new Set<string>(getProviders());

		for (const [providerName, providerConfig] of Object.entries(config.providers)) {
			if (
				providerConfig.discover !== undefined &&
				(typeof providerConfig.baseUrl !== "string" ||
					!providerConfig.baseUrl ||
					typeof providerConfig.api !== "string" ||
					!providerConfig.api)
			) {
				throw new Error(`Provider ${providerName}: "baseUrl" and "api" are required when using "discover".`);
			}
			const isBuiltIn = builtInProviders.has(providerName);
			const hasProviderApi = !!providerConfig.api;
			const models = providerConfig.models ?? [];
			const hasModelOverrides =
				providerConfig.modelOverrides && Object.keys(providerConfig.modelOverrides).length > 0;

			if (models.length === 0) {
				if (!providerConfig.baseUrl && !providerConfig.headers && !providerConfig.compat && !hasModelOverrides) {
					throw new Error(
						`Provider ${providerName}: must specify "baseUrl", "headers", "compat", "modelOverrides", or "models".`,
					);
				}
			} else if (!isBuiltIn) {
				if (!providerConfig.baseUrl) {
					throw new Error(`Provider ${providerName}: "baseUrl" is required when defining custom models.`);
				}
				if (!providerConfig.apiKey) {
					throw new Error(`Provider ${providerName}: "apiKey" is required when defining custom models.`);
				}
			}
			// inherited from built-in models. Auth comes from env vars / auth storage.

			for (const modelDef of models) {
				const hasModelApi = !!modelDef.api;

				if (!hasProviderApi && !hasModelApi && !isBuiltIn) {
					throw new Error(
						`Provider ${providerName}, model ${modelDef.id}: no "api" specified. Set at provider or model level.`,
					);
				}

				if (!modelDef.id) throw new Error(`Provider ${providerName}: model missing "id"`);
				if (modelDef.contextWindow !== undefined && modelDef.contextWindow <= 0)
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid contextWindow`);
				if (modelDef.maxTokens !== undefined && modelDef.maxTokens <= 0)
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid maxTokens`);
			}
		}
	}

	private parseModels(config: ModelsConfig): Model<Api>[] {
		const models: Model<Api>[] = [];
		const builtInProviders = new Set<string>(getProviders());

		const builtInDefaultsCache = new Map<string, { api: string; baseUrl: string }>();
		const getBuiltInDefaults = (providerName: string): { api: string; baseUrl: string } | undefined => {
			if (!builtInProviders.has(providerName)) return undefined;
			if (builtInDefaultsCache.has(providerName)) return builtInDefaultsCache.get(providerName);
			const builtIn = getModels(providerName as KnownProvider) as Model<Api>[];
			if (builtIn.length === 0) return undefined;
			const defaults = { api: builtIn[0].api, baseUrl: builtIn[0].baseUrl };
			builtInDefaultsCache.set(providerName, defaults);
			return defaults;
		};

		for (const [providerName, providerConfig] of Object.entries(config.providers)) {
			const cached = this.discoveryCache.get(providerName);
			const discovered =
				providerConfig.discover && cached?.settings === JSON.stringify(providerConfig)
					? cached.models
							.filter((model) => !providerConfig.models?.some((explicit) => explicit.id === model.id))
							.map((model) => ({ ...providerConfig.discover?.defaults, ...model }))
					: [];
			const modelDefs = [...discovered, ...(providerConfig.models ?? [])];
			if (modelDefs.length === 0) continue; // Override-only, no custom models

			const builtInDefaults = getBuiltInDefaults(providerName);

			for (const [index, modelDef] of modelDefs.entries()) {
				const api = modelDef.api ?? providerConfig.api ?? builtInDefaults?.api;
				if (!api) continue;

				const baseUrl = modelDef.baseUrl ?? providerConfig.baseUrl ?? builtInDefaults?.baseUrl;
				if (!baseUrl) continue;

				const compat = mergeCompat(providerConfig.compat, modelDef.compat);
				this.storeModelHeaders(
					providerName,
					modelDef.id,
					modelDef.headers ??
						(index < discovered.length ? providerConfig.modelOverrides?.[modelDef.id]?.headers : undefined),
				);

				const defaultCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
				const model = {
					id: modelDef.id,
					name: modelDef.name ?? modelDef.id,
					api: api as Api,
					provider: providerName,
					baseUrl,
					reasoning: modelDef.reasoning ?? false,
					thinkingLevelMap: modelDef.thinkingLevelMap,
					input: (modelDef.input ?? ["text"]) as ("text" | "image")[],
					cost: modelDef.cost ?? defaultCost,
					contextWindow: modelDef.contextWindow ?? 128000,
					maxTokens: modelDef.maxTokens ?? 16384,
					headers: undefined,
					compat,
				} as Model<Api>;
				const override = index < discovered.length ? providerConfig.modelOverrides?.[model.id] : undefined;
				models.push(override ? applyModelOverride(model, override) : model);
			}
		}

		return models;
	}

	/**
	 * Get all models (built-in + custom).
	 * If models.json had errors, returns only built-in models.
	 */
	getAll(): Model<Api>[] {
		const transformed = new Map<string, Model<Api>[]>();
		for (const provider of this.authStorage.getOAuthProviders()) {
			if (!provider.modifyModels || provider.id === "xai") continue;
			const credential = this.authStorage.getSelectedStoredOAuthCredential(provider.id);
			if (credential) transformed.set(provider.id, this.modifyOAuthModels(provider, credential));
		}
		const result: Model<Api>[] = [];
		for (const model of this.models) {
			const rows = transformed.get(model.provider);
			if (rows) {
				result.push(...rows);
				transformed.set(model.provider, []);
			} else {
				result.push(model.provider === "xai" ? this.getModelForCurrentAuth(model) : model);
			}
		}
		for (const rows of transformed.values()) result.push(...rows);
		return result;
	}

	private modifyOAuthModels(
		provider: OAuthProviderInterface,
		credential: OAuthCredential,
		adHoc?: Model<Api>,
	): Model<Api>[] {
		const canonical = this.models.filter((model) => model.provider === provider.id);
		if (adHoc && !canonical.some((model) => model.id === adHoc.id)) canonical.push(adHoc);
		const rows = provider.modifyModels!(structuredClone(canonical), structuredClone(credential)).filter(
			(model) => model.provider === provider.id,
		);
		for (const row of rows) {
			const source = canonical.find((model) => model.id === row.id);
			if (source) this.oauthModelSources.set(row, source);
			else this.unmappedOAuthModels.add(row);
		}
		return rows;
	}

	private getOAuthModelSource(model: Model<Api>): Model<Api> {
		return (
			this.models.find((row) => row.provider === model.provider && row.id === model.id) ??
			this.oauthModelSources.get(model) ??
			model
		);
	}

	getModelForCurrentAuth(model: Model<Api>): Model<Api> {
		if (model.provider !== "xai") {
			const provider = getOAuthProvider(model.provider);
			if (provider?.modifyModels && !this.unmappedOAuthModels.has(model)) {
				const credential = this.authStorage.getSelectedStoredOAuthCredential(model.provider);
				if (credential) {
					const canonical = this.getOAuthModelSource(model);
					return (
						this.modifyOAuthModels(provider, credential, canonical).find((row) => row.id === model.id) ??
						canonical
					);
				}
			}
			return this.oauthModelSources.has(model) ? this.getOAuthModelSource(model) : model;
		}
		const source = this.xaiModelSources.get(model) ?? model;
		return this.isUsingXaiSubscription(source) ? (this.getXaiSubscriptionModel(source) ?? source) : source;
	}

	private getXaiSubscriptionModel(model: Model<Api>): Model<Api> | undefined {
		const source = this.xaiModelSources.get(model) ?? model;
		const subscription = getXaiSubscriptionModel(source);
		if (subscription) this.xaiModelSources.set(subscription, source);
		return subscription;
	}

	private isUsingXaiSubscription(model: Model<Api>): boolean {
		return model.provider === "xai" && this.authStorage.getSelectedStoredOAuthCredential("xai") !== undefined;
	}

	/**
	 * Get only models that have auth configured.
	 * This is a fast check that doesn't refresh OAuth tokens.
	 */
	getAvailable(): Model<Api>[] {
		return this.getAll().filter((model) => {
			if (isPrivatePrimeInferenceModel(model) && !this.isAuthorizedPrivatePrimeInferenceModel(model)) {
				return false;
			}
			return this.hasConfiguredAuth(model);
		});
	}

	/**
	 * Reload local state and private authorization. Public Prime Inference models
	 * return from the disk/bundled fallback immediately and refresh in the background.
	 */
	async refreshAvailableModels(options?: {
		skipDiscovery?: boolean;
		/** Ask this provider for its models even if it failed moments ago. */
		neededProvider?: string;
	}): Promise<Model<Api>[]> {
		this.startCatalogRefreshTimer();
		return this.runSerializedEntitlementRefresh(async () => {
			const previousPrivateModelIds = new Set(this.authorizedPrivatePrimeInferenceModelIds);
			const previousTeamId = this.authorizedPrivatePrimeInferenceTeamId;
			const previousPrivateModels = this.authorizedPrivatePrimeInferenceModels;
			this.refresh();
			if (!options?.skipDiscovery) await this.refreshDiscoveredModels(options?.neededProvider);
			const cachePath = this.primeInferenceCatalogCachePath();
			if (cachePath) {
				const primeInferenceApiKey = await this.authStorage.getApiKey(PRIME_INFERENCE_PROVIDER_ID);
				const primeInferenceHeaders = primeInferenceApiKey
					? {
							...this.authStorage.getProviderHeaders(PRIME_INFERENCE_PROVIDER_ID),
							Authorization: `Bearer ${primeInferenceApiKey}`,
						}
					: undefined;
				// Track the in-flight catalog refresh so waitForPendingModelRefreshes()
				// can await it: session-model restore must observe the post-refresh
				// catalog, not the pre-refresh fallback (bundled/disk snapshot).
				this.pendingPrimeInferenceCatalogRefresh = refreshPrimeInferenceModels(
					cachePath,
					this.bundledPrimeInferenceModels(),
					{
						headers: primeInferenceHeaders,
						offline: isOfflineModeEnabled(),
					},
				)
					.then((models) => {
						if (!models) return;
						this.livePrimeInferenceModels = models;
						this.reloadModelsAfterCatalogChange();
					})
					// Settlement, not failure, is what the waiter observes.
					.catch(() => undefined);
			}
			await this.refreshPrivatePrimeInferenceAuthorization(
				previousPrivateModelIds,
				previousTeamId,
				previousPrivateModels,
			);
			this.pendingProviderCatalogRefresh = this.refreshProviderCatalog(false).catch(() => undefined);
			void this.pendingProviderCatalogRefresh;
			return this.getAvailable();
		});
	}

	private async discoveryFingerprint(provider: string, config: Static<typeof ProviderConfigSchema>) {
		const { apiKey } = await this.getProviderRequestAuth(provider);
		const headers = {
			...this.authStorage.getProviderHeaders(provider),
			...resolveHeadersOrThrow(config.headers, `provider "${provider}"`),
		};
		if (apiKey && !Object.keys(headers).some((name) => name.toLowerCase() === "authorization"))
			headers.Authorization = `Bearer ${apiKey}`;
		const settings = JSON.stringify(config);
		// Use the key as a MAC key, not a password to hash, as for private Prime authorization.
		const fingerprint = createHmac("sha256", apiKey ?? "")
			.update("prime-agent:models-json-discovery:v1\0")
			.update(JSON.stringify([settings, headers]))
			.digest("hex");
		return { settings, fingerprint, headers };
	}

	hasModelDiscovery(provider: string): boolean {
		return this.discoveryConfigs.has(provider);
	}

	findModelDiscoveryProvider(name: string): string | undefined {
		const lower = name.toLowerCase();
		return [...this.discoveryConfigs.keys()].find((provider) => provider.toLowerCase() === lower);
	}

	/** Refresh one provider's models.json discovery without starting the background catalog refreshes. */
	async refreshModelDiscovery(provider: string): Promise<void> {
		if (!isOfflineModeEnabled() && this.hasModelDiscovery(provider)) {
			await this.runSerializedEntitlementRefresh(() => this.refreshDiscoveredModels(provider, true));
		}
	}

	/** A recorded failure does not delay the needed provider: the caller cannot go on without it. */
	private async refreshDiscoveredModels(neededProvider?: string, onlyNeeded = false): Promise<void> {
		if (isOfflineModeEnabled()) return;
		const requests: DiscoveryRequest[] = [];
		for (const provider of [...this.discoveryConfigs.keys()]) {
			const isNeeded = provider.toLowerCase() === neededProvider?.toLowerCase();
			if (onlyNeeded && !isNeeded) continue;
			// A reload during an earlier step can change or remove this provider.
			const config = this.discoveryConfigs.get(provider);
			if (!config) continue;
			try {
				const request = await this.discoveryFingerprint(provider, config);
				const cached = this.discoveryCache.get(provider);
				if (cached?.fingerprint === request.fingerprint && Date.now() - cached.refreshedAt < 300_000) continue;
				const failed = this.discoveryFailures.get(provider);
				if (
					!isNeeded &&
					failed?.fingerprint === request.fingerprint &&
					Date.now() - failed.failedAt < DISCOVERY_RETRY_DELAY_MS
				)
					continue;
				if (cached?.fingerprint !== request.fingerprint) {
					this.discoveryCache.delete(provider);
					this.reloadModelsAfterCatalogChange();
				}
				requests.push({ provider, baseUrl: config.baseUrl!, ...request });
			} catch {
				this.dropUnresolvedDiscovery(provider);
			}
		}
		// Only the requests overlap. Key and header commands block the process, so none may run while a time limit counts.
		const responses = await Promise.all(requests.map(fetchDiscoveredModels));
		for (const [index, request] of requests.entries()) await this.storeDiscoveryResult(request, responses[index]);
	}

	private async storeDiscoveryResult(request: DiscoveryRequest, parsed: DiscoveryResult): Promise<void> {
		const { provider, settings, fingerprint } = request;
		try {
			// Neither an auth rotation nor a config reload may publish an old response.
			const current = this.discoveryConfigs.get(provider);
			if (!current || (await this.discoveryFingerprint(provider, current)).fingerprint !== fingerprint) {
				if (this.discoveryCache.get(provider)?.fingerprint === fingerprint) this.discoveryCache.delete(provider);
				this.reloadModelsAfterCatalogChange();
				return;
			}
		} catch {
			this.dropUnresolvedDiscovery(provider);
			return;
		}
		if (!parsed.ok) {
			this.discoveryFailures.set(provider, { fingerprint, failedAt: Date.now() });
			console.warn(`Provider ${provider}: model discovery failed (${parsed.kind})`);
			return;
		}
		this.discoveryFailures.delete(provider);
		this.discoveryCache.set(provider, { settings, fingerprint, models: parsed.models, refreshedAt: Date.now() });
		this.reloadModelsAfterCatalogChange();
		if (parsed.invalidFields)
			console.warn(`Provider ${provider}: model discovery ignored ${parsed.invalidFields} invalid metadata fields`);
	}

	private dropUnresolvedDiscovery(provider: string): void {
		this.discoveryCache.delete(provider);
		this.reloadModelsAfterCatalogChange();
		console.warn(`Provider ${provider}: model discovery failed (auth resolution)`);
	}

	private scheduleCatalogRefresh(): Promise<void> {
		this.scheduledCatalogRefresh ??= Promise.resolve().then(async () => {
			this.scheduledCatalogRefresh = undefined;
			this.startCatalogRefreshTimer();
			await this.refreshProviderCatalog(true);
		});
		return this.scheduledCatalogRefresh;
	}

	private async refreshProviderCatalog(force: boolean): Promise<void> {
		await this.providerCatalog.refresh("public", { force });
		// The catalog-defined default model rides the same cadence; failures keep the
		// cached value and never block model discovery.
		await refreshDefaultModelCatalog(force).catch(() => undefined);
		this.reloadModelsAfterCatalogChange();
	}

	private startCatalogRefreshTimer(): boolean {
		if (this.catalogRefreshTimer) return false;
		const reference = new WeakRef(this);
		const timer = setInterval(() => {
			const registry = reference.deref();
			if (registry) void registry.scheduleCatalogRefresh().catch(() => {});
			else clearInterval(timer);
		}, CATALOG_REFRESH_INTERVAL_MS);
		timer.unref();
		this.catalogRefreshTimer = timer;
		return true;
	}

	/**
	 * Wait (bounded by timeoutMs) for in-flight Prime Inference catalog and
	 * private-authorization refreshes to settle.
	 *
	 * refreshAvailableModels() returns while the catalog fetch and the stale-cache
	 * authorization refresh keep running in the background, so a decision taken
	 * right after it can still see pre-refresh state (e.g. restoring a session's
	 * saved model on a freshly restarted daemon). Returns immediately when
	 * nothing is pending; never waits longer than timeoutMs.
	 */
	async waitForPendingModelRefreshes(timeoutMs: number): Promise<void> {
		const pending: Promise<unknown>[] = [];
		if (this.pendingPrimeInferenceCatalogRefresh) pending.push(this.pendingPrimeInferenceCatalogRefresh);
		if (this.pendingProviderCatalogRefresh) pending.push(this.pendingProviderCatalogRefresh);
		if (this.backgroundPrivatePrimeAuthorization?.promise) {
			pending.push(this.backgroundPrivatePrimeAuthorization.promise);
		}
		if (pending.length === 0) return;
		await Promise.race([
			Promise.allSettled(pending),
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, timeoutMs);
				// The bounded wait must never keep the process alive on its own.
				if (typeof timer.unref === "function") timer.unref();
			}),
		]);
	}

	private entitlementRefreshChain: Promise<unknown> = Promise.resolve();

	private runSerializedEntitlementRefresh<T>(task: () => Promise<T>): Promise<T> {
		const run = this.entitlementRefreshChain.then(task, task);
		this.entitlementRefreshChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private async refreshPrivatePrimeInferenceAuthorization(
		previousPrivateModelIds = new Set(this.authorizedPrivatePrimeInferenceModelIds),
		previousTeamId = this.authorizedPrivatePrimeInferenceTeamId,
		previousPrivateModels = this.authorizedPrivatePrimeInferenceModels,
	): Promise<void> {
		const apiKey = await this.authStorage.getApiKey(PRIME_INFERENCE_PROVIDER_ID);
		const teamHeaders = this.authStorage.getProviderHeaders(PRIME_INFERENCE_PROVIDER_ID);
		const teamId = teamHeaders?.["X-Prime-Team-ID"];
		if (!apiKey || !teamHeaders || !teamId) {
			// Stale is not logout: keep fetched entitlements for explicit re-selection
			// (the auth filter still hides the models while stale) — but only for
			// the team they were fetched for; a team switch invalidates them.
			if (
				this.authStorage.getAuthStatus(PRIME_INFERENCE_PROVIDER_ID).source === "stale" &&
				teamId &&
				teamId === previousTeamId
			) {
				this.authorizedPrivatePrimeInferenceModelIds = previousPrivateModelIds;
				this.authorizedPrivatePrimeInferenceModels = previousPrivateModels;
				this.authorizedPrivatePrimeInferenceTeamId = previousTeamId;
				this.reloadModelsAfterCatalogChange();
				return;
			}
			this.authorizedPrivatePrimeInferenceModelIds.clear();
			this.authorizedPrivatePrimeInferenceModels = [];
			this.authorizedPrivatePrimeInferenceTeamId = undefined;
			this.reloadModelsAfterCatalogChange();
			return;
		}

		const fingerprint = privatePrimeAuthorizationFingerprint(apiKey, teamId);
		const cached = this.readPrivatePrimeAuthorizationCache();
		if (cached?.fingerprint === fingerprint) {
			// Serve the credential-scoped cache so startup and model lists don't
			// block on the network. Stale entries refresh in the background.
			this.authorizedPrivatePrimeInferenceModels = cached.models;
			this.authorizedPrivatePrimeInferenceModelIds = new Set(cached.models.map((model) => model.id));
			this.authorizedPrivatePrimeInferenceTeamId = teamId;
			this.reloadModelsAfterCatalogChange();
			const cacheIsFresh = Date.now() - cached.refreshedAt < PRIVATE_PRIME_AUTHORIZATION_CACHE_TTL_MS;
			if (isOfflineModeEnabled() || cacheIsFresh) return;
			this.startBackgroundPrivatePrimeAuthorizationRefresh(apiKey, teamHeaders, teamId, fingerprint);
			return;
		}
		if (isOfflineModeEnabled()) {
			this.authorizedPrivatePrimeInferenceModelIds.clear();
			this.authorizedPrivatePrimeInferenceModels = [];
			this.authorizedPrivatePrimeInferenceTeamId = undefined;
			this.reloadModelsAfterCatalogChange();
			return;
		}

		let authorizedModels: Model<"openai-completions">[] | undefined;
		try {
			authorizedModels = await fetchAuthorizedPrivatePrimeInferenceModels(
				apiKey,
				teamHeaders,
				new Set((this.livePrimeInferenceModels ?? this.bundledPrimeInferenceModels()).map((model) => model.id)),
			);
		} catch {
			// Fall back to the previous authorization below.
		}
		// Leave newer state untouched if the credentials changed while fetching.
		if ((await this.currentPrivatePrimeAuthorizationFingerprint()) !== fingerprint) {
			return;
		}
		if (authorizedModels) {
			this.authorizedPrivatePrimeInferenceModels = authorizedModels;
			this.authorizedPrivatePrimeInferenceModelIds = new Set(authorizedModels.map((model) => model.id));
			this.authorizedPrivatePrimeInferenceTeamId = teamId;
			this.reloadModelsAfterCatalogChange();
			this.writePrivatePrimeAuthorizationCache({ fingerprint, models: authorizedModels, refreshedAt: Date.now() });
		} else if (teamId === previousTeamId) {
			this.authorizedPrivatePrimeInferenceModelIds = previousPrivateModelIds;
			this.authorizedPrivatePrimeInferenceModels = previousPrivateModels;
			this.authorizedPrivatePrimeInferenceTeamId = teamId;
			this.reloadModelsAfterCatalogChange();
		} else {
			this.authorizedPrivatePrimeInferenceModelIds.clear();
			this.authorizedPrivatePrimeInferenceModels = [];
			this.authorizedPrivatePrimeInferenceTeamId = undefined;
			this.reloadModelsAfterCatalogChange();
		}
	}

	/**
	 * Stale cache hits refresh in the background; failures keep the cached ids.
	 * Refreshes for the same credentials are deduped, a changed-credentials
	 * refresh is queued after the in-flight one, and a result is only applied
	 * if the credentials it was fetched with are still current.
	 */
	private startBackgroundPrivatePrimeAuthorizationRefresh(
		apiKey: string,
		teamHeaders: Record<string, string>,
		teamId: string,
		fingerprint: string,
	): void {
		if (this.backgroundPrivatePrimeAuthorization?.fingerprint === fingerprint) {
			return;
		}
		const run = async () => {
			try {
				const authorizedModels = await fetchAuthorizedPrivatePrimeInferenceModels(
					apiKey,
					teamHeaders,
					new Set((this.livePrimeInferenceModels ?? this.bundledPrimeInferenceModels()).map((model) => model.id)),
					undefined,
					PRIVATE_PRIME_BACKGROUND_REFRESH_TIMEOUT_MS,
				);
				if ((await this.currentPrivatePrimeAuthorizationFingerprint()) !== fingerprint) {
					return;
				}
				this.authorizedPrivatePrimeInferenceModels = authorizedModels;
				this.authorizedPrivatePrimeInferenceModelIds = new Set(authorizedModels.map((model) => model.id));
				this.authorizedPrivatePrimeInferenceTeamId = teamId;
				this.reloadModelsAfterCatalogChange();
				this.writePrivatePrimeAuthorizationCache({
					fingerprint,
					models: authorizedModels,
					refreshedAt: Date.now(),
				});
			} catch {
				// Keep the cached authorization.
			}
		};
		const pending = this.backgroundPrivatePrimeAuthorization?.promise;
		const promise = (pending ?? Promise.resolve()).then(run);
		this.backgroundPrivatePrimeAuthorization = { fingerprint, promise };
		void promise.finally(() => {
			if (this.backgroundPrivatePrimeAuthorization?.promise === promise) {
				this.backgroundPrivatePrimeAuthorization = undefined;
			}
		});
	}

	private async currentPrivatePrimeAuthorizationFingerprint(): Promise<string | undefined> {
		const apiKey = await this.authStorage.getApiKey(PRIME_INFERENCE_PROVIDER_ID);
		const teamId = this.authStorage.getProviderHeaders(PRIME_INFERENCE_PROVIDER_ID)?.["X-Prime-Team-ID"];
		return apiKey && teamId ? privatePrimeAuthorizationFingerprint(apiKey, teamId) : undefined;
	}

	private privatePrimeAuthorizationCachePath(): string | undefined {
		if (!this.modelsJsonPath) {
			return undefined;
		}
		return join(dirname(this.modelsJsonPath), PRIVATE_PRIME_AUTHORIZATION_CACHE_FILE);
	}

	private readPrivatePrimeAuthorizationCache(): PrivatePrimeAuthorizationCache | undefined {
		const cachePath = this.privatePrimeAuthorizationCachePath();
		if (!cachePath) return undefined;
		try {
			const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as {
				fingerprint?: unknown;
				data?: unknown;
				refreshedAt?: unknown;
			};
			if (
				typeof parsed.fingerprint !== "string" ||
				!Array.isArray(parsed.data) ||
				typeof parsed.refreshedAt !== "number"
			) {
				return undefined;
			}
			const entries = parsePrimeInferenceModelCatalog({ data: parsed.data }, { allowEmpty: true }).filter((entry) =>
				isPrivatePrimeInferenceModel({ provider: PRIME_INFERENCE_PROVIDER_ID, id: entry.id }),
			);
			const models = buildPrimeInferenceModels(getPrivatePrimeInferenceModels(), entries, {
				includePrivate: true,
				minimumModels: 0,
			});
			return { fingerprint: parsed.fingerprint, models: models ?? [], refreshedAt: parsed.refreshedAt };
		} catch {
			return undefined;
		}
	}

	private writePrivatePrimeAuthorizationCache(cache: PrivatePrimeAuthorizationCache): void {
		const cachePath = this.privatePrimeAuthorizationCachePath();
		if (!cachePath) return;
		const data = cache.models.map((model) => ({
			id: model.id,
			display_name: model.name,
			pricing: {
				input_usd_per_mtok: model.cost.input,
				output_usd_per_mtok: model.cost.output,
				cache_read_usd_per_mtok: model.cost.cacheRead,
				cache_write_usd_per_mtok: model.cost.cacheWrite,
			},
			specs: {
				context_window: model.contextWindow,
				max_output_tokens: model.maxTokens,
				modalities: { input: model.input, output: ["text"] },
				supports_reasoning: model.reasoning,
			},
		}));
		try {
			writeFileAtomicSync(
				cachePath,
				JSON.stringify({ fingerprint: cache.fingerprint, data, refreshedAt: cache.refreshedAt }),
				{ mode: 0o600 },
			);
		} catch {
			// A failed cache write only requires a later refetch.
		}
	}

	async refreshModelCatalog(): Promise<ModelCatalogSnapshot> {
		this.startCatalogRefreshTimer();
		await this.refreshProviderCatalog(false);
		const availableModels = await this.refreshAvailableModels();
		const availablePrivateModels = new Set(
			availableModels.filter(isPrivatePrimeInferenceModel).map((model) => `${model.provider}/${model.id}`),
		);
		return {
			models: this.getAll().filter(
				(model) =>
					!isPrivatePrimeInferenceModel(model) || availablePrivateModels.has(`${model.provider}/${model.id}`),
			),
			configuredProviders: [...new Set(availableModels.map((model) => model.provider))],
		};
	}

	/** `assumeAuthConfigured` validates an explicit stale-provider selection BEFORE the clear commits. */
	async canUseModel(model: Model<Api>, options?: { assumeAuthConfigured?: boolean }): Promise<boolean> {
		if (options?.assumeAuthConfigured) {
			// Must be side-effect-free: a keyless refresh would drop the cached entitlements it needs.
			return !isPrivatePrimeInferenceModel(model) || this.isAuthorizedPrivatePrimeInferenceModel(model);
		}
		if (!this.hasConfiguredAuth(model)) {
			return false;
		}
		if (!isPrivatePrimeInferenceModel(model)) {
			return true;
		}

		const availableModels = await this.refreshAvailableModels();
		return availableModels.some((candidate) => candidate.provider === model.provider && candidate.id === model.id);
	}

	private isAuthorizedPrivatePrimeInferenceModel(model: Model<Api>): boolean {
		return (
			this.explicitPrivatePrimeInferenceModelIds.has(model.id) ||
			this.authorizedPrivatePrimeInferenceModelIds.has(model.id)
		);
	}

	async getExecutableModels(options?: { neededProvider?: string }): Promise<Model<Api>[]> {
		this.startCatalogRefreshTimer();
		await this.refreshProviderCatalog(false);
		// Subagent discovery must start the same credential-scoped Prime Inference
		// refresh as the picker, even when no picker has opened in this session.
		await this.refreshAvailableModels(options);
		await this.waitForPendingModelRefreshes(5_000);
		const availableModels = this.getAvailable();
		const codexModels = availableModels.filter((model) => model.provider === "openai-codex");
		if (codexModels.length === 0) {
			return availableModels;
		}

		const auth = await this.getApiKeyAndHeaders(codexModels[0]!);
		if (!auth.ok || !auth.apiKey) {
			return availableModels.filter((model) => model.provider !== "openai-codex");
		}
		const authFingerprint = createHmac("sha256", auth.apiKey)
			.update("prime-agent:openai-codex-models:v1")
			.digest("hex");
		const cached = this.openAICodexModelsCache;
		if (cached?.authFingerprint === authFingerprint && Date.now() - cached.refreshedAt < 300_000) {
			return availableModels.filter((model) => model.provider !== "openai-codex" || cached.modelIds.has(model.id));
		}

		const accountId = readOpenAICodexAccountId(auth.apiKey);
		if (!accountId) {
			return availableModels.filter((model) => model.provider !== "openai-codex");
		}
		try {
			const response = await fetch(openAICodexModelsUrl(codexModels[0]!.baseUrl), {
				headers: {
					...auth.headers,
					Authorization: `Bearer ${auth.apiKey}`,
					"chatgpt-account-id": accountId,
					originator: "pi",
				},
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) {
				throw new Error(`OpenAI Codex model discovery failed with HTTP ${response.status}`);
			}
			const modelIds = readOpenAICodexModelIds(await response.json());
			this.openAICodexModelsCache = { authFingerprint, modelIds, refreshedAt: Date.now() };
			return availableModels.filter((model) => model.provider !== "openai-codex" || modelIds.has(model.id));
		} catch {
			if (cached?.authFingerprint === authFingerprint && Date.now() - cached.refreshedAt < 300_000) {
				return availableModels.filter(
					(model) => model.provider !== "openai-codex" || cached.modelIds.has(model.id),
				);
			}
			return availableModels.filter((model) => model.provider !== "openai-codex");
		}
	}

	/**
	 * Find a model by provider and ID.
	 */
	find(provider: string, modelId: string): Model<Api> | undefined {
		const oauthProvider = getOAuthProvider(provider);
		if (provider !== "xai" && oauthProvider?.modifyModels) {
			const credential = this.authStorage.getSelectedStoredOAuthCredential(provider);
			if (credential) return this.modifyOAuthModels(oauthProvider, credential).find((model) => model.id === modelId);
		}
		const model = this.models.find((m) => m.provider === provider && m.id === modelId);
		return model && provider === "xai" ? this.getModelForCurrentAuth(model) : model;
	}

	/**
	 * Get API key for a model.
	 */
	hasConfiguredAuth(model: Model<Api>): boolean {
		return this.authStorage.hasAuth(model.provider) || this.hasConfiguredProviderRequestAuth(model.provider);
	}

	private fingerprintProviderRequestAuthSource(source: ProviderRequestAuthSource["source"], material: string): string {
		const digest = createHash("sha256").update(source).update("\0").update(material).digest("hex");
		return `${source}:${digest}`;
	}

	private createProviderRequestAuthSource(options: {
		source: ProviderRequestAuthSource["source"];
		identityMaterial: string;
		valueMaterial?: string;
		label?: string;
		resolveValueMaterial?: () => string | undefined;
	}): ProviderRequestAuthSource {
		return {
			configured: true,
			source: options.source,
			...(options.label ? { label: options.label } : {}),
			identityFingerprint: this.fingerprintProviderRequestAuthSource(
				options.source,
				`identity:${options.identityMaterial}`,
			),
			...(options.valueMaterial !== undefined
				? {
						valueFingerprint: this.fingerprintProviderRequestAuthSource(
							options.source,
							`value:${options.identityMaterial}\0${options.valueMaterial}`,
						),
					}
				: {}),
			...(options.resolveValueMaterial
				? {
						resolveValueFingerprint: () => {
							const valueMaterial = options.resolveValueMaterial?.();
							return valueMaterial === undefined
								? undefined
								: this.fingerprintProviderRequestAuthSource(
										options.source,
										`value:${options.identityMaterial}\0${valueMaterial}`,
									);
						},
					}
				: {}),
		};
	}

	private getProviderRequestAuthSource(
		provider: string,
		options?: { resolvedApiKey?: string },
	): ProviderRequestAuthSource | undefined {
		const providerApiKey = this.providerRequestConfigs.get(provider)?.apiKey;
		if (!providerApiKey) {
			return undefined;
		}

		if (providerApiKey.startsWith("!")) {
			return this.createProviderRequestAuthSource({
				source: "models_json_command",
				identityMaterial: providerApiKey,
				valueMaterial:
					options?.resolvedApiKey === undefined ? undefined : `${providerApiKey}\0${options.resolvedApiKey}`,
				resolveValueMaterial: () => {
					const resolved = resolveConfigValueUncached(providerApiKey);
					return resolved === undefined ? undefined : `${providerApiKey}\0${resolved}`;
				},
			});
		}

		const envValue = process.env[providerApiKey];
		if (envValue) {
			return this.createProviderRequestAuthSource({
				source: "environment",
				label: providerApiKey,
				identityMaterial: providerApiKey,
				valueMaterial: `${providerApiKey}\0${envValue}`,
			});
		}

		return this.createProviderRequestAuthSource({
			source: "models_json_key",
			identityMaterial: provider,
			valueMaterial: providerApiKey,
		});
	}

	private isProviderRequestAuthStale(provider: string, source: ProviderRequestAuthSource): boolean {
		const matchingStale = this.getMatchingStaleProviderRequestAuthSources(provider, source);
		if (matchingStale.length === 0) {
			return false;
		}
		const valueFingerprint = source.valueFingerprint ?? source.resolveValueFingerprint?.();
		return Boolean(valueFingerprint && matchingStale.some((token) => token.valueFingerprint === valueFingerprint));
	}

	private isProviderRequestAuthStaleForStatus(provider: string, source: ProviderRequestAuthSource): boolean {
		const matchingStale = this.getMatchingStaleProviderRequestAuthSources(provider, source);
		if (matchingStale.length === 0) {
			return false;
		}
		if (!source.valueFingerprint) {
			return true;
		}
		const isStale = matchingStale.some((token) => token.valueFingerprint === source.valueFingerprint);
		if (!isStale) {
			this.clearStaleProviderRequestAuthSource(provider, source);
		}
		return isStale;
	}

	private getMatchingStaleProviderRequestAuthSources(
		provider: string,
		source: ProviderRequestAuthSource,
	): AuthSourceToken[] {
		const stale = this.staleProviderRequestAuthSources.get(provider);
		if (!stale) {
			return [];
		}
		return stale.filter(
			(token) => token.source === source.source && token.identityFingerprint === source.identityFingerprint,
		);
	}

	private clearStaleProviderRequestAuthSource(provider: string, source: ProviderRequestAuthSource): void {
		const stale = this.staleProviderRequestAuthSources.get(provider);
		if (!stale) {
			return;
		}
		const next = stale.filter(
			(token) => token.source !== source.source || token.identityFingerprint !== source.identityFingerprint,
		);
		if (next.length === 0) {
			this.staleProviderRequestAuthSources.delete(provider);
		} else {
			this.staleProviderRequestAuthSources.set(provider, next);
		}
	}

	private getProviderRequestAuthSourceToken(
		provider: string,
		source: ProviderRequestAuthSource,
	): AuthSourceToken | undefined {
		const valueFingerprint = source.valueFingerprint ?? source.resolveValueFingerprint?.();
		if (!valueFingerprint) {
			return undefined;
		}
		return {
			provider,
			source: source.source,
			identityFingerprint: source.identityFingerprint,
			valueFingerprint,
		};
	}

	private setLastProviderAuthSourceToken(provider: string, token: AuthSourceToken | undefined): void {
		if (token) {
			this.lastProviderAuthSourceTokens.set(provider, token);
		} else {
			this.lastProviderAuthSourceTokens.delete(provider);
		}
	}

	private hasConfiguredProviderRequestAuth(provider: string): boolean {
		const source = this.getProviderRequestAuthSource(provider);
		return source !== undefined && !this.isProviderRequestAuthStaleForStatus(provider, source);
	}

	markProviderAuthStale(provider: string): boolean {
		if (this.authStorage.markAuthStale(provider)) {
			return true;
		}

		const token = this.getCurrentProviderAuthSourceToken(provider);
		return token ? this.markProviderAuthSourceStale(token) : false;
	}

	/** Forget stale-auth markings; a structured auth failure on the next request re-marks the provider. */
	clearProviderAuthStale(provider: string): void {
		this.staleProviderRequestAuthSources.delete(provider);
		this.authStorage.clearAuthStale(provider);
	}

	getCurrentProviderAuthSourceToken(provider: string): AuthSourceToken | undefined {
		const lastRequestToken = this.lastProviderAuthSourceTokens.get(provider);
		if (lastRequestToken) {
			return lastRequestToken;
		}

		const authStorageToken = this.authStorage.getCurrentAuthSourceToken(provider);
		if (authStorageToken) {
			return authStorageToken;
		}

		const providerApiKey = this.providerRequestConfigs.get(provider)?.apiKey;
		if (!providerApiKey) {
			return undefined;
		}
		const resolvedApiKey = resolveConfigValueUncached(providerApiKey);
		const source = this.getProviderRequestAuthSource(provider, { resolvedApiKey });
		const valueFingerprint = source?.valueFingerprint ?? source?.resolveValueFingerprint?.();
		if (!source || !valueFingerprint || this.isProviderRequestAuthStale(provider, source)) {
			return undefined;
		}

		return {
			provider,
			source: source.source,
			identityFingerprint: source.identityFingerprint,
			valueFingerprint,
		};
	}

	markProviderAuthSourceStale(token: AuthSourceToken): boolean {
		let marked = false;
		const providerRequestSource = this.getProviderRequestAuthSource(token.provider);
		if (
			providerRequestSource?.source === token.source &&
			providerRequestSource.identityFingerprint === token.identityFingerprint
		) {
			const stale = this.staleProviderRequestAuthSources.get(token.provider) ?? [];
			if (
				!stale.some(
					(existing) =>
						existing.source === token.source &&
						existing.identityFingerprint === token.identityFingerprint &&
						existing.valueFingerprint === token.valueFingerprint,
				)
			) {
				stale.push(token);
			}
			this.staleProviderRequestAuthSources.set(token.provider, stale);
			marked = true;
		}

		if (token.source !== "models_json_key" && token.source !== "models_json_command") {
			marked = this.authStorage.markAuthSourceStale(token) || marked;
		}

		return marked;
	}

	private getModelRequestKey(provider: string, modelId: string): string {
		return `${provider}:${modelId}`;
	}

	private storeProviderRequestConfig(
		providerName: string,
		config: {
			apiKey?: string;
			headers?: Record<string, string>;
			authHeader?: boolean;
		},
		fromExtension = false,
	): void {
		const clearsExtensionKey =
			fromExtension && config.apiKey === "" && this.providerRequestConfigs.get(providerName)?.fromExtension;
		if (!config.apiKey && !config.headers && !config.authHeader && !clearsExtensionKey) {
			return;
		}

		this.providerRequestConfigs.set(providerName, {
			apiKey: config.apiKey,
			headers: config.headers,
			authHeader: config.authHeader,
			fromExtension,
		});
	}

	private storeModelHeaders(
		providerName: string,
		modelId: string,
		headers?: Record<string, string>,
		fromExtension = false,
	): void {
		const key = this.getModelRequestKey(providerName, modelId);
		if (!headers || Object.keys(headers).length === 0) {
			this.modelRequestHeaders.delete(key);
			return;
		}
		this.modelRequestHeaders.set(key, { headers, fromExtension });
	}

	private async getProviderRequestAuth(provider: string) {
		const providerConfig = this.providerRequestConfigs.get(provider);
		const authStorageAuth = await this.authStorage.getApiKeyWithSourceToken(provider, {
			includeFallback: false,
		});
		let apiKey = authStorageAuth.apiKey;
		let authSourceToken = authStorageAuth.sourceToken;
		if (apiKey === undefined && providerConfig?.apiKey) {
			const resolvedApiKey = resolveConfigValueOrThrow(providerConfig.apiKey, `API key for provider "${provider}"`);
			const providerRequestAuthSource = this.getProviderRequestAuthSource(provider, { resolvedApiKey });
			if (providerRequestAuthSource && !this.isProviderRequestAuthStale(provider, providerRequestAuthSource)) {
				this.clearStaleProviderRequestAuthSource(provider, providerRequestAuthSource);
				apiKey = resolvedApiKey;
				authSourceToken = this.getProviderRequestAuthSourceToken(provider, providerRequestAuthSource);
			}
		}
		this.setLastProviderAuthSourceToken(provider, apiKey === undefined ? undefined : authSourceToken);
		return { apiKey, authSourceToken, credentialType: authStorageAuth.credentialType };
	}

	/**
	 * Get API key and request headers for a model.
	 */
	async getApiKeyAndHeaders(model: Model<Api>, requestHeaders?: Record<string, string>): Promise<ResolvedRequestAuth> {
		try {
			const providerConfig = this.providerRequestConfigs.get(model.provider);
			const { apiKey, authSourceToken, credentialType } = await this.getProviderRequestAuth(model.provider);

			let requestModel: Model<Api> | undefined;
			if (model.provider === "xai") {
				if (!apiKey) {
					return {
						ok: false,
						error: "No usable xAI credential. Use /login and select an xAI entry to sign in again or configure an API key.",
					};
				}
				const configuredModel = this.xaiModelSources.get(model) ?? model;
				const subscription = credentialType === "oauth" && authSourceToken?.source === "stored";
				requestModel = subscription ? this.getXaiSubscriptionModel(configuredModel) : configuredModel;
				if (!requestModel) {
					return {
						ok: false,
						error: `Cannot configure "${model.id}" for Grok subscription requests. Select an xAI model or use /login and select the xAI API-key entry.`,
					};
				}
			}

			if (model.provider !== "xai") {
				if (this.unmappedOAuthModels.has(model)) {
					return { ok: false, error: `No canonical model for OAuth model "${model.id}"` };
				}
				const provider = getOAuthProvider(model.provider);
				if (credentialType === "oauth" && provider?.modifyModels) {
					const canonical = this.getOAuthModelSource(model);
					const credential =
						authSourceToken && this.authStorage.getSelectedStoredOAuthCredential(model.provider, authSourceToken);
					if (!credential)
						return {
							ok: false,
							error: `OAuth credentials changed for "${model.provider}"; retry the request`,
						};
					requestModel = this.modifyOAuthModels(provider, credential, canonical).find(
						(row) => row.id === canonical.id,
					);
					if (!requestModel) return { ok: false, error: `OAuth provider no longer offers model "${model.id}"` };
				} else if (this.oauthModelSources.has(model)) {
					requestModel = this.getOAuthModelSource(model);
				}
			}

			const providerHeaders = resolveHeadersOrThrow(
				providerConfig?.headers,
				`provider "${model.provider}"`,
				providerConfig?.fromExtension,
			);
			const authStorageHeaders = this.authStorage.getProviderHeaders(model.provider);
			const storedModelHeaders = this.modelRequestHeaders.get(this.getModelRequestKey(model.provider, model.id));
			const modelHeaders = resolveHeadersOrThrow(
				storedModelHeaders?.headers,
				`model "${model.provider}/${model.id}"`,
				storedModelHeaders?.fromExtension,
			);

			const modelDefaults = model.provider !== "xai" && requestModel ? requestModel.headers : model.headers;
			let headers =
				modelDefaults || authStorageHeaders || providerHeaders || modelHeaders
					? { ...modelDefaults, ...authStorageHeaders, ...providerHeaders, ...modelHeaders }
					: undefined;

			if (providerConfig?.authHeader) {
				if (!apiKey) {
					return { ok: false, error: `No API key found for "${model.provider}"` };
				}
				headers = { ...headers, Authorization: `Bearer ${apiKey}` };
			}

			if (requestHeaders) headers = { ...headers, ...requestHeaders };
			if (model.provider === "xai" && credentialType === "oauth" && authSourceToken?.source === "stored") {
				for (const [name, value] of Object.entries(headers ?? {})) {
					if (name.toLowerCase() === "authorization" && value !== `Bearer ${apiKey}`) {
						return {
							ok: false,
							error: "Grok subscription cannot use a custom Authorization header. Remove the header or use /login and select the xAI API-key entry.",
						};
					}
				}
			}
			return {
				ok: true,
				apiKey,
				headers: headers && Object.keys(headers).length > 0 ? headers : undefined,
				...(requestModel ? { requestModel } : {}),
			};
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	/**
	 * Return auth status for a provider, including request auth configured in models.json.
	 * This intentionally does not execute command-backed config values.
	 */
	getProviderAuthStatus(provider: string): AuthStatus {
		const authStatus = this.authStorage.getAuthStatus(provider);
		if (authStatus.source && authStatus.source !== "stale") {
			return authStatus;
		}

		const source = this.getProviderRequestAuthSource(provider);
		if (!source) {
			return authStatus;
		}

		if (this.isProviderRequestAuthStaleForStatus(provider, source)) {
			return { configured: false, source: "stale", label: "expired" };
		}

		return {
			configured: true,
			source: source.source,
			...(source.label ? { label: source.label } : {}),
		};
	}

	hasExternalAuth(provider: string): boolean {
		return typeof this.registeredProviders.get(provider)?.missingAuthMessage === "string";
	}

	hasProvider(provider: string): boolean {
		return (
			this.registeredProviders.has(provider) ||
			this.modelsJsonProviders.has(provider) ||
			this.models.some((model) => model.provider === provider)
		);
	}

	/** Whether an extension unregistered this provider and nothing configures it now. */
	wasProviderRemoved(provider: string): boolean {
		return this.unregisteredProviders.has(provider) && !this.hasProvider(provider);
	}

	getProviderMissingAuthMessage(provider: string): string | undefined {
		return this.registeredProviders.get(provider)?.missingAuthMessage || undefined;
	}

	/**
	 * Get display name for a provider.
	 */
	getProviderDisplayName(provider: string): string {
		const registeredProvider = this.registeredProviders.get(provider);
		const oauthProvider = this.authStorage.getOAuthProviders().find((p) => p.id === provider);

		return (
			registeredProvider?.name ??
			registeredProvider?.oauth?.name ??
			oauthProvider?.name ??
			BUILT_IN_PROVIDER_DISPLAY_NAMES[provider] ??
			provider
		);
	}

	/**
	 * Get API key for a provider.
	 */
	async getApiKeyForProvider(provider: string): Promise<string | undefined> {
		const authStorageAuth = await this.authStorage.getApiKeyWithSourceToken(provider, { includeFallback: false });
		if (authStorageAuth.apiKey !== undefined) {
			this.setLastProviderAuthSourceToken(provider, authStorageAuth.sourceToken);
			return authStorageAuth.apiKey;
		}

		const providerApiKey = this.providerRequestConfigs.get(provider)?.apiKey;
		if (!providerApiKey) {
			this.setLastProviderAuthSourceToken(provider, undefined);
			return undefined;
		}

		const resolvedApiKey = resolveConfigValueUncached(providerApiKey);
		if (resolvedApiKey === undefined) {
			this.setLastProviderAuthSourceToken(provider, undefined);
			return undefined;
		}
		const source = this.getProviderRequestAuthSource(provider, { resolvedApiKey });
		if (!source || this.isProviderRequestAuthStale(provider, source)) {
			this.setLastProviderAuthSourceToken(provider, undefined);
			return undefined;
		}
		this.clearStaleProviderRequestAuthSource(provider, source);
		this.setLastProviderAuthSourceToken(provider, this.getProviderRequestAuthSourceToken(provider, source));

		return resolvedApiKey;
	}

	/**
	 * Check if a model is using OAuth credentials (subscription).
	 */
	isUsingOAuth(model: Model<Api>): boolean {
		if (model.provider === "xai") return this.isUsingXaiSubscription(model);
		return (
			this.authStorage.getSelectedStoredOAuthCredential(model.provider) !== undefined ||
			(this.authStorage.get(model.provider)?.type === "oauth" &&
				this.getProviderAuthStatus(model.provider).source === "stale")
		);
	}

	/**
	 * Register a provider dynamically (from extensions).
	 *
	 * If provider has models: replaces all existing models for this provider.
	 * If provider has only baseUrl/headers: overrides existing models' URLs.
	 * If provider has oauth: registers OAuth provider for /login support.
	 */
	registerProvider(providerName: string, config: ProviderConfigInput): void {
		this.validateProviderConfig(providerName, config);
		this.applyProviderConfig(providerName, config);
		this.upsertRegisteredProvider(providerName, config);
	}

	/**
	 * Unregister a previously registered provider.
	 *
	 * Removes the provider from the registry and reloads models from disk so that
	 * built-in models overridden by this provider are restored to their original state.
	 * Also resets dynamic OAuth and API stream registrations before reapplying
	 * remaining dynamic providers.
	 * Has no effect if the provider was never registered.
	 */
	unregisterProvider(providerName: string): void {
		if (!this.registeredProviders.has(providerName)) return;
		this.registeredProviders.delete(providerName);
		this.unregisteredProviders.add(providerName);
		this.refresh();
	}

	/**
	 * Upsert a provider config into registeredProviders.
	 * If the provider is already registered, defined values in the incoming config
	 * override existing ones; undefined values are preserved from the stored config.
	 * If the provider is not registered, the incoming config is copied.
	 */
	private upsertRegisteredProvider(providerName: string, config: ProviderConfigInput): void {
		const existing = this.registeredProviders.get(providerName);
		if (!existing) {
			this.registeredProviders.set(providerName, { ...config });
			return;
		}
		if (config.baseUrl && !config.models && existing.models) {
			existing.models = existing.models.map((model) => ({ ...model, baseUrl: config.baseUrl }));
		}
		for (const k of Object.keys(config) as (keyof ProviderConfigInput)[]) {
			if (config[k] !== undefined) {
				(existing as Record<string, unknown>)[k] = config[k];
			}
		}
	}

	private validateProviderConfig(providerName: string, config: ProviderConfigInput): void {
		const previous = this.registeredProviders.get(providerName);
		if (
			(config.models ?? previous?.models) !== undefined &&
			(config.modelsFrom ?? previous?.modelsFrom) !== undefined
		) {
			throw new Error(`Provider ${providerName}: models and modelsFrom cannot be combined.`);
		}
		if (config.modelsFrom === providerName) {
			throw new Error(`Provider ${providerName}: modelsFrom cannot name the provider itself.`);
		}
		if (
			config.modelsFrom !== undefined &&
			(this.registeredProviders.get(config.modelsFrom)?.modelsFrom !== undefined ||
				[...this.registeredProviders.values()].some((other) => other.modelsFrom === providerName))
		) {
			throw new Error(`Provider ${providerName}: modelsFrom cannot be chained.`);
		}
		if (config.streamSimple && !config.api) {
			throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
		}

		if (!config.models || config.models.length === 0) {
			return;
		}

		if (!config.baseUrl) {
			throw new Error(`Provider ${providerName}: "baseUrl" is required when defining models.`);
		}
		if (!config.apiKey && !config.oauth) {
			throw new Error(`Provider ${providerName}: "apiKey" or "oauth" is required when defining models.`);
		}

		for (const modelDef of config.models) {
			const api = modelDef.api || config.api;
			if (!api) {
				throw new Error(`Provider ${providerName}, model ${modelDef.id}: no "api" specified.`);
			}
		}
	}

	private applyProviderConfig(providerName: string, config: ProviderConfigInput): void {
		if (config.oauth) {
			const oauthProvider: OAuthProviderInterface = {
				...config.oauth,
				id: providerName,
			};
			registerOAuthProvider(oauthProvider);
		}

		if (config.streamSimple) {
			const streamSimple = config.streamSimple;
			registerApiProvider(
				{
					api: config.api!,
					stream: (model, context, options) => streamSimple(model, context, options as SimpleStreamOptions),
					streamSimple,
				},
				`provider:${providerName}`,
			);
		}

		this.storeProviderRequestConfig(providerName, config, true);

		const previous = this.registeredProviders.get(providerName);
		const modelsFrom = config.modelsFrom ?? previous?.modelsFrom;
		if (modelsFrom !== undefined) {
			const rows = this.models.filter((row) => row.provider === modelsFrom);
			const api = config.api ?? previous?.api;
			const baseUrl = config.baseUrl ?? previous?.baseUrl;
			this.models = this.models.filter((row) => row.provider !== providerName);
			for (const row of rows)
				this.models.push({
					...row,
					provider: providerName,
					api: api ?? row.api,
					baseUrl: baseUrl ?? row.baseUrl,
				});
		} else if (config.models && config.models.length > 0) {
			this.models = this.models.filter((m) => m.provider !== providerName);

			for (const modelDef of config.models) {
				const api = modelDef.api || config.api;
				this.storeModelHeaders(providerName, modelDef.id, modelDef.headers, true);

				this.models.push({
					id: modelDef.id,
					name: modelDef.name,
					api: api as Api,
					provider: providerName,
					baseUrl: modelDef.baseUrl ?? config.baseUrl!,
					reasoning: modelDef.reasoning,
					thinkingLevelMap: modelDef.thinkingLevelMap,
					input: modelDef.input as ("text" | "image")[],
					cost: modelDef.cost,
					contextWindow: modelDef.contextWindow,
					maxTokens: modelDef.maxTokens,
					headers: undefined,
					compat: modelDef.compat,
				} as Model<Api>);
			}
		} else if (config.baseUrl || config.headers) {
			this.models = this.models.map((m) => {
				if (m.provider !== providerName) return m;
				return {
					...m,
					baseUrl: config.baseUrl ?? m.baseUrl,
				};
			});
		}
	}
}

/**
 * Input type for registerProvider API.
 */
export interface ProviderConfigInput {
	/** Set this field for externally managed auth. Prime never offers login or API-key entry; use an empty string when available, or explain why the provider is unavailable. */
	missingAuthMessage?: string;
	modelsFrom?: string;
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	authHeader?: boolean;
	/** OAuth provider for /login support */
	oauth?: Omit<OAuthProviderInterface, "id">;
	models?: Array<{
		id: string;
		name: string;
		api?: Api;
		baseUrl?: string;
		reasoning: boolean;
		thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
		input: ("text" | "image")[];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow: number;
		maxTokens: number;
		headers?: Record<string, string>;
		compat?: Model<Api>["compat"];
	}>;
}
