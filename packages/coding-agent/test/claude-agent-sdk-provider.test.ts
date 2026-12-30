import { ChildProcess, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import type { HookInput, Options, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
	type AssistantMessageEvent,
	type Context,
	calculateCost,
	fauxAssistantMessage,
	getApiProvider,
	isContextOverflow,
	type Model,
	resetApiProviders,
	setLogSink,
} from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { getAgentDir } from "../src/config.js";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ClaudeSdkProvider } from "../src/core/extensions/builtin/claude-agent-sdk.js";
import { profileExhaustion } from "../src/core/extensions/builtin/claude-agent-sdk-fallback.js";
import { type ClaudeQuery, runCacheBeat } from "../src/core/extensions/builtin/claude-agent-sdk-keepalive.js";
import * as claudeOps from "../src/core/extensions/builtin/claude-agent-sdk-ops.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { resolveCliModel } from "../src/core/model-resolver.js";
import { providerStreamFailureDetails } from "../src/core/provider-retry.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import * as processes from "../src/utils/child-process.js";
import * as shell from "../src/utils/shell.js";
import { configure, pair, record, recordPath, seedRecord } from "./helpers/claude-sdk-profile.js";
import { createHarness } from "./suite/harness.js";
import { createDeferred } from "./suite/scheduling.js";

const model: Model<string> = {
	id: "fixture",
	name: "fixture",
	provider: "claude-sdk",
	api: "claude-agent-sdk",
	baseUrl: "https://example.invalid",
	contextWindow: 20000,
	maxTokens: 1000,
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 4 },
};
const context: Context = {
	systemPrompt: "Prime instructions",
	messages: [{ role: "user", content: "Hello", timestamp: 0 }],
};
const usage = { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 };
const result = (stop_reason = "end_turn") => ({
	type: "result",
	subtype: "success",
	is_error: false,
	usage,
	stop_reason,
});
const raw = (type: string, fields: Record<string, unknown> = {}) => ({
	type: "stream_event",
	event: { type, ...fields },
});
function* textTurn(stop: string) {
	yield raw("message_start", { message: { usage: { ...usage, output_tokens: 1 } } });
	for (const [index, type, field, value] of [
		[0, "thinking", "thinking", "hmm"],
		[1, "text", "text", "yes"],
	] as const) {
		yield raw("content_block_start", { index, content_block: { type, [field]: "" } });
		yield raw("content_block_delta", { index, delta: { type: `${type}_delta`, [field]: value } });
		yield raw("content_block_stop", { index });
	}
	yield raw("message_delta", { delta: { stop_reason: stop }, usage });
	yield raw("message_stop");
	// Result usage is session-wide, not a single assistant turn.
	yield { ...result(stop), usage: { ...usage, input_tokens: 999 } };
}
type Args = { options: Options; prompt: AsyncIterable<SDKUserMessage> };
type Fake = (args: Args) => AsyncIterable<unknown>;
function fixture(
	query: Fake,
	initializationResult: () => Promise<{ claude_code_version?: string }> = async () => ({
		claude_code_version: "2.1.327",
	}),
) {
	const dir = mkdtempSync(join(getAgentDir(), "instance-"));
	const path = join(dir, "claude");
	writeFileSync(path, "fixture", { mode: 0o700 });
	chmodSync(path, 0o700);
	writeFileSync(join(dir, "claude-sdk.json"), JSON.stringify({ enabled: true, claudePath: path }));
	return {
		dir,
		path,
		provider: new ClaudeSdkProvider(dir, (args) =>
			Object.assign(query(args) as AsyncIterable<SDKMessage>, { initializationResult }),
		),
	};
}
beforeEach(() => {
	resetApiProviders();
	vi.stubEnv("PI_OFFLINE", "1");
	vi.spyOn(claudeOps, "readClaudeVersion").mockResolvedValue({ version: "2.1.347" });
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
it.each([
	["end_turn", "stop"],
	["max_tokens", "length"],
])("streams %s with catalog cost", async (stop, reason) => {
	let options: Options | undefined;
	const f = fixture(async function* (args) {
		options = args.options;
		yield* textTurn(stop);
	});
	const stream = f.provider.streamSimple(model, context, { reasoning: "high" });
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	const message = await stream.result();
	expect(events).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ type: "text_delta", delta: "yes" }),
			expect.objectContaining({ type: "thinking_delta", delta: "hmm" }),
		]),
	);
	expect(events.at(-1)?.type).toBe("done");
	expect(message.stopReason).toBe(reason);
	expect(message.usage).toMatchObject({ input: 11, output: 7, cacheRead: 5, cacheWrite: 3, totalTokens: 26 });
	expect(message.usage.cost.total).toBeGreaterThan(0);
	expect(message.usage.cost).toEqual(
		calculateCost(model, { ...message.usage, cost: { ...message.usage.cost, total: 0 } }),
	);
	expect(options).toMatchObject({
		pathToClaudeCodeExecutable: f.path,
		model: model.id,
		effort: "high",
		systemPrompt: context.systemPrompt,
		tools: [],
		settingSources: [],
		strictMcpConfig: true,
		settingsDelivery: "initialize",
		settings: { disableClaudeAiConnectors: true },
		verbatimPrompts: true,
		maxTurns: 1,
	});
});
it.each([undefined])("disables thinking when reasoning is %s", async (reasoning) => {
	let thinking: Options["thinking"];
	const f = fixture(async function* ({ options }) {
		thinking = options.thinking;
		yield* textTurn("end_turn");
	});
	await f.provider.streamSimple(model, context, { reasoning, maxTokens: 64 }).result();
	expect(thinking).toEqual({ type: "disabled" });
});
const tools = [
	{ name: "one", description: "first", parameters: Type.Object({ nested: Type.Object({ count: Type.Number() }) }) },
	{ name: "two", description: "second", parameters: Type.Object({}) },
];
it.each(["tool list"])("preserves the MCP %s and refuses direct calls", async () => {
	const f = fixture(async function* ({ options }) {
		const server = options.mcpServers?.prime;
		if (server?.type !== "sdk") throw Error("missing server");
		const client = new Client({ name: "fixture", version: "1" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.instance.connect(a);
		try {
			await client.connect(b);
			expect((await client.listTools()).tools).toEqual(
				tools.map((t) => ({
					name: t.name,
					description: t.description,
					inputSchema: t.parameters,
					_meta: { "anthropic/alwaysLoad": true },
				})),
			);
			expect((await client.callTool({ name: "one", arguments: { nested: { count: 1 } } })).isError).toBe(true);
		} finally {
			await client.close();
			await server.instance.close();
		}
		yield* textTurn("end_turn");
	});
	expect((await f.provider.streamSimple(model, { ...context, tools }).result()).stopReason).toBe("stop");
});
it.each(["two calls", "two calls with max_tokens", "no calls", "cancel"])(
	"handles held denials: %s",
	async (scenario) => {
		const controller = new AbortController();
		let querySignal: AbortSignal | undefined;
		const order: string[] = [];
		const f = fixture(async function* ({ options }) {
			yield raw("message_start");
			const hook = options.hooks?.PreToolUse?.[0].hooks[0];
			if (!hook) throw Error("missing hook");
			const denials: Promise<unknown>[] = [];
			if (scenario !== "no calls")
				for (const [index, t] of tools.entries()) {
					const id = `call-${index}`,
						name = `mcp__prime__${t.name}`,
						input = { n: index };
					yield raw("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } });
					yield raw("content_block_stop", { index });
					const promise = hook(
						{ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id } as HookInput,
						id,
						{ signal: controller.signal },
					);
					denials.push(
						promise.then((response) => {
							expect(response).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
							order.push(id);
						}),
					);
				}
			await Promise.resolve();
			order.push("boundary");
			if (scenario === "cancel") {
				controller.abort();
				querySignal = options.abortController?.signal;
			} else yield raw("message_delta", { delta: { stop_reason: "tool_use" }, usage });
			await Promise.all(denials);
			yield {
				type: "result",
				subtype: "error_max_turns",
				is_error: true,
				errors: [],
				stop_reason: scenario === "two calls with max_tokens" ? "max_tokens" : null,
			};
			throw Error("SDK exited after one turn");
		});
		const msg = await f.provider.streamSimple(model, { ...context, tools }, { signal: controller.signal }).result();
		expect(msg.stopReason).toBe(
			scenario === "cancel" ? "aborted" : scenario.startsWith("two calls") ? "toolUse" : "error",
		);
		if (scenario === "cancel") expect(querySignal?.aborted).toBe(true);
		if (scenario !== "no calls") expect(order).toEqual(["boundary", "call-0", "call-1"]);
		if (scenario.startsWith("two calls"))
			expect(msg.content.filter((b) => b.type === "toolCall")).toEqual(
				tools.map((t, n) => ({ type: "toolCall", id: `call-${n}`, name: t.name, arguments: { n } })),
			);
	},
);
it.each(["missing binary", "superseded output", "execution error with max_tokens"])(
	"fails visibly: %s",
	async (scenario) => {
		let calls = 0;
		const f = fixture(async function* () {
			calls++;
			if (scenario === "superseded output") {
				yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "retracted" } });
				yield { type: "assistant", uuid: checkpointAt };
				yield { type: "assistant", uuid: forkedSession, supersedes: [checkpointAt] };
				yield result();
				return;
			}
			if (scenario === "execution error with max_tokens") {
				yield {
					type: "result",
					subtype: "error_during_execution",
					is_error: true,
					errors: ["execution failed"],
					stop_reason: "max_tokens",
				};
				return;
			}
		});
		if (scenario === "missing binary") {
			writeFileSync(join(f.dir, "claude-sdk.json"), JSON.stringify({ enabled: true }));
			vi.stubEnv("PATH", join(f.dir, "empty"));
		}
		const msg = await f.provider.streamSimple(model, context).result();
		expect(msg.stopReason).toBe("error");
		if (scenario === "missing binary") {
			expect(msg.errorMessage).toMatch(/PATH.*claudePath|claudePath.*PATH/);
			expect(providerStreamFailureDetails(msg)?.kind).toBe("invalid_request");
		} else {
			expect(msg.errorMessage).toMatch(scenario === "superseded output" ? /superseded/i : /execution failed/);
		}
		expect(calls).toBe(scenario === "missing binary" ? 0 : 1);
		expect(msg.content).toEqual([]);
	},
);
it.each(
	[
		{ shape: "implicit", keys: {} },
		{ shape: "listed", keys: { profiles: [{ name: "login" }] } },
	].flatMap(({ shape, keys }) => [undefined, "/inherited"].map((inherited) => ({ shape, keys, inherited }))),
)("AC-57 $shape missing login with $inherited", async ({ keys, inherited }) => {
	vi.stubEnv("CLAUDE_CONFIG_DIR", inherited);
	const query = vi.fn(async function* () {
		yield { type: "assistant", error: "authentication_failed", message: { content: [] } };
	});
	const f = fixture(query);
	configure(f, keys);
	const msg = await f.provider.streamSimple(model, context).result();
	expect(msg.stopReason).toBe("error");
	expect(msg.errorMessage).toBe(
		inherited === undefined
			? "Claude is not logged in. Run claude auth login."
			: "Claude is not logged in. Run CLAUDE_CONFIG_DIR=/inherited claude auth login.",
	);
	expect(providerStreamFailureDetails(msg)).toMatchObject({
		kind: "permission",
		providerErrorType: "authentication_failed",
	});
	expect(query).toHaveBeenCalledTimes(1);
	expect(msg.content).toEqual([]);
});
it.each([
	["oauth_org_not_allowed", "permission"],
	["account_on_hold", "permission"],
	["verification_required", "permission"],
	["billing_error", "permission"],
	["invalid_request", "invalid_request"],
	["model_not_found", "invalid_request"],
	["rate_limit", "rate_limit"],
])("reports the SDK error %s as %s", async (error, kind) => {
	const f = fixture(async function* () {
		yield { type: "assistant", error, message: { content: [] } };
	});
	const msg = await f.provider.streamSimple(model, context).result();
	expect(providerStreamFailureDetails(msg)).toMatchObject({ kind, providerErrorType: error });
});
it.each([
	["model_not_found", ["This model is unavailable.", "Choose a different model."], false, "invalid_request"],
	["invalid_request", ["Prompt is too long"], true, "invalid_request"],
	["server_error", ["API Error: Opus 5.6's safeguards flagged this session"], false, "safety"],
	["unknown", ["API Error: Opus 5.6's safeguards flagged this session"], false, "safety"],
	["server_error", ["This model's safeguards flagged this message."], false, "safety"],
] as const)("#408: preserves Claude Code error text for %s", async (error, text, overflow, kind) => {
	const f = fixture(async function* () {
		yield { type: "assistant", error, message: { content: text.map((text) => ({ type: "text", text })) } };
	});
	const msg = await f.provider.streamSimple(model, context).result();
	expect(isContextOverflow(msg)).toBe(overflow);
	expect(msg.errorMessage).toBe(text.join("\n"));
	expect(providerStreamFailureDetails(msg)).toMatchObject({ kind, providerErrorType: error });
});
it("refuses a turn after opt-out before /reload", async () => {
	const query = vi.fn(async function* () {
		yield result();
	});
	const f = fixture(query);
	vi.stubEnv("PATH", f.dir);
	const file = join(f.dir, "claude-sdk.json");
	writeFileSync(file, JSON.stringify({ enabled: false }));
	const msg = await f.provider.streamSimple(model, context).result();
	expect(msg.errorMessage).toBe(`claude-sdk is switched off in ${file}. Run /reload.`);
	expect(providerStreamFailureDetails(msg)?.kind).toBe("invalid_request");
	expect(query).not.toHaveBeenCalled();
});
it.each(["bad settings", "unsupported image"])("reports %s as invalid input", async (scenario) => {
	const f = fixture(async function* () {
		yield result();
	});
	const messages: Context["messages"] =
		scenario === "unsupported image"
			? [{ role: "user", content: [{ type: "image", mimeType: "image/svg+xml", data: "" }], timestamp: 0 }]
			: context.messages;
	if (scenario === "bad settings") writeFileSync(join(f.dir, "claude-sdk.json"), "{bad");
	const msg = await f.provider.streamSimple(model, { messages }).result();
	expect(msg.stopReason).toBe("error");
	expect(providerStreamFailureDetails(msg)?.kind).toBe("invalid_request");
});
it.each([
	["2.1.326", "reported: 2.1.326"],
	[undefined, "Prime cannot confirm the version"],
] as const)("AC-50 checks the initialized version %s when the probe cannot read it", async (version, detail) => {
	vi.mocked(claudeOps.readClaudeVersion).mockResolvedValueOnce({ error: "unrecognized version" });
	let input: Promise<SDKUserMessage[]> | undefined;
	const f = fixture(
		({ prompt }) => {
			input = collectPrompt(prompt);
			return (async function* () {
				yield result();
			})();
		},
		async () => ({ claude_code_version: version }),
	);
	const msg = await f.provider.streamSimple(model, context).result();
	expect(await input).toEqual([]);
	expect(claudeOps.readClaudeVersion).toHaveBeenCalledTimes(1);
	expect(msg.stopReason).toBe("error");
	expect(msg.errorMessage).toBe(`Claude Code 2.1.327 or later is required (${detail})`);
	expect(providerStreamFailureDetails(msg)?.kind).toBe("invalid_request");
});
it.each([
	["2.1.326", 0, "invalid_request", "Claude Code 2.1.327 or later is required (reported: 2.1.326)"],
	["2.1.327", 1, undefined, undefined],
	["2.1.347", 1, "unknown", "Claude Code process exited with code 1"],
] as const)("AC-50 checks CLI %s before starting a turn query", async (version, starts, kind, errorMessage) => {
	vi.mocked(claudeOps.readClaudeVersion).mockResolvedValueOnce({ version });
	const query = vi.fn(async function* () {
		yield* textTurn("end_turn");
	});
	const f = fixture(query, async () => {
		if (errorMessage) throw Error("Claude Code process exited with code 1");
		return { claude_code_version: version };
	});
	const msg = await f.provider.streamSimple(model, context).result();
	expect(query).toHaveBeenCalledTimes(starts);
	expect(msg.stopReason).toBe(kind ? "error" : "stop");
	expect(providerStreamFailureDetails(msg)?.kind).toBe(kind);
	expect(msg.errorMessage).toBe(errorMessage);
});
it.each([
	{ initial: "2.1.347", stop: "stop", calls: "--version\n" },
	{ initial: "2.1.326", stop: "error", calls: "--version\n--version\n" },
])("AC-50 re-probes CLI $initial after an update only if it was refused", async ({ initial, stop, calls }) => {
	vi.mocked(claudeOps.readClaudeVersion).mockRestore();
	const f = fixture(async function* () {
		yield* textTurn("end_turn");
	});
	const writeVersion = (version: string) =>
		writeFileSync(
			f.path,
			`#!/bin/sh\nprintf '%s\\n' "$1" >> "${f.path}.calls"\nprintf '${version} (Claude Code)\\n'\n`,
		);
	writeVersion(initial);
	const turn = () => f.provider.streamSimple(model, context).result();
	const first = await turn();
	expect(first.stopReason).toBe(stop);
	expect(providerStreamFailureDetails(first)?.kind).toBe(initial === "2.1.326" ? "invalid_request" : undefined);
	writeVersion("2.1.347");
	expect((await turn()).stopReason).toBe("stop");
	expect(readFileSync(`${f.path}.calls`, "utf8")).toBe(calls);
});

it("AC-50 checks a changed CLI path again before starting a turn query", async () => {
	const query = vi.fn(async function* () {
		yield* textTurn("end_turn");
	});
	const f = fixture(query);
	const replacement = join(f.dir, "old-claude");
	writeFileSync(replacement, "fixture", { mode: 0o700 });
	vi.mocked(claudeOps.readClaudeVersion)
		.mockImplementationOnce(async () => {
			configure(f, { claudePath: replacement });
			return { version: "2.1.347" };
		})
		.mockResolvedValueOnce({ version: "2.1.326" });
	const msg = await f.provider.streamSimple(model, context).result();
	expect(msg).toMatchObject({
		stopReason: "error",
		errorMessage: "Claude Code 2.1.327 or later is required (reported: 2.1.326)",
	});
	expect(query).not.toHaveBeenCalled();
	expect(vi.mocked(claudeOps.readClaudeVersion).mock.calls.map(([path]) => path)).toEqual([f.path, replacement]);
});

function stalledVersionProbe() {
	const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), pid: 2_000_000_000 });
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	vi.mocked(claudeOps.readClaudeVersion).mockRestore();
	const spawn = vi.spyOn(processes, "spawnHidden").mockReturnValueOnce(child);
	vi.spyOn(shell, "trackDetachedChild").mockImplementation(() => {});
	vi.spyOn(shell, "untrackDetachedChild").mockImplementation(() => {});
	vi.spyOn(processes, "processGroupExists").mockReturnValue(false);
	const stop = vi.spyOn(shell, "killDetachedChild").mockImplementation(() => {
		queueMicrotask(() => child.emit("exit", null, "SIGKILL"));
	});
	function close() {
		child.emit("close", 1);
		child.stdout.destroy();
	}
	return { child, spawn, stop, close };
}

async function expectFreeSlot(limit: typeof claudeOps.claudeQueryLimit) {
	const controller = new AbortController();
	const lease = limit.acquire(1, controller.signal);
	if (typeof lease === "function") lease();
	else {
		controller.abort();
		await expect(lease).rejects.toMatchObject({ name: "AbortError" });
	}
	expect(typeof lease).toBe("function");
}

it("AC-50 aborts a stuck turn version probe without holding a query slot", async () => {
	const query = vi.fn(async function* () {
		yield* textTurn("end_turn");
	});
	const f = fixture(query);
	configure(f, { maxConcurrentQueries: 1 });
	const probe = stalledVersionProbe();
	const controller = new AbortController();
	const turn = f.provider.streamSimple(model, context, { signal: controller.signal }).result();
	try {
		await vi.advanceTimersByTimeAsync(0);
		expect(probe.spawn).toHaveBeenCalledExactlyOnceWith(f.path, ["--version"], expect.anything());
		await expectFreeSlot(claudeOps.claudeQueryLimit);
		controller.abort();
		await vi.advanceTimersByTimeAsync(0);
		expect(probe.stop).toHaveBeenCalledExactlyOnceWith(probe.child);
		expect(await Promise.race([turn, "pending"])).toMatchObject({
			stopReason: "aborted",
			errorMessage: controller.signal.reason.message,
		});
		expect(query).not.toHaveBeenCalled();
		writeFileSync(f.path, "#!/bin/sh\necho 2.1.347\n");
		expect((await f.provider.streamSimple(model, context).result()).stopReason).toBe("stop");
	} finally {
		probe.close();
		await turn;
	}
});
const quietEnvironment = {
	CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	DISABLE_TELEMETRY: "1",
	DISABLE_ERROR_REPORTING: "1",
	DISABLE_FEEDBACK_COMMAND: "1",
	CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
	DISABLE_AUTOUPDATER: "1",
	CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
	CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
	ENABLE_CLAUDEAI_MCP_SERVERS: "false",
	CLAUDE_CODE_MAX_RETRIES: "0",
	CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
};
it.each(["allowlist"])("restricts the child environment by %s", async () => {
	for (const key of [
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_BASE_URL",
		"CLAUDE_CODE_OAUTH_TOKEN",
		"CLAUDE_CODE_SESSION_ACCESS_TOKEN",
		"CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
		"CLAUDE_CODE_USE_BEDROCK",
		"CLAUDE_UNRELATED",
		"ANTHROPIC_UNRELATED",
		"CLAUDE_CODE_MAX_OUTPUT_TOKENS",
		...Object.keys(quietEnvironment),
		"DISABLE_AUTO_COMPACT",
		"OTHER",
	])
		vi.stubEnv(key, "sentinel");
	vi.stubEnv("LC_FIXTURE", "kept");
	let env: Options["env"];
	const f = fixture(async function* ({ options }) {
		env = options.env;
		yield* textTurn("end_turn");
	});
	await f.provider.streamSimple(model, context, { maxTokens: 64 }).result();
	expect(env).toMatchObject({
		...quietEnvironment,
		CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64",
		LC_FIXTURE: "kept",
		DISABLE_AUTO_COMPACT: "1",
	});
	expect(
		Object.keys(env ?? {}).filter(
			(k) =>
				!Object.hasOwn(quietEnvironment, k) &&
				k !== "CLAUDE_CODE_MAX_OUTPUT_TOKENS" &&
				!/^(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TERM|LANG|LC_.*|TZ|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|CLAUDE_CONFIG_DIR|DISABLE_AUTO_COMPACT)$/.test(
					k,
				),
		),
	).toEqual([]);
	expect(Object.values(env ?? {})).not.toContain("sentinel");
});
it.each(["images"])("retains user and tool-result %s", async () => {
	const blocks: unknown[] = [];
	const f = fixture(async function* ({ prompt }) {
		for await (const user of prompt) {
			if (Array.isArray(user.message.content)) blocks.push(...user.message.content);
		}
		yield* textTurn("end_turn");
	});
	const pic = (mimeType: string) => ({ type: "image" as const, mimeType, data: "YQ==" });
	await f.provider
		.streamSimple(model, {
			messages: [
				{ role: "user", content: [pic("image/png")], timestamp: 1 },
				{
					role: "toolResult",
					toolName: "one",
					toolCallId: "x",
					content: [pic("image/jpeg")],
					isError: false,
					timestamp: 2,
				},
			],
		})
		.result();
	expect(blocks.filter((b) => typeof b === "object" && b !== null && "type" in b && b.type === "image")).toEqual(
		["image/png", "image/jpeg"].map((media_type) => ({
			type: "image",
			source: { type: "base64", media_type, data: "YQ==" },
		})),
	);
});
it.each(["availability at registration"])("loads three source models only when builtins are enabled: %s", async () => {
	const dir = mkdtempSync(join(getAgentDir(), "path-"));
	vi.stubEnv("PATH", dir);
	for (const [enabled, installed] of [
		[true, false],
		[true, true],
		[false, true],
	]) {
		writeFileSync(join(dir, "claude-sdk.json"), JSON.stringify({ enabled: true }));
		if (installed) writeFileSync(join(dir, "claude"), "fixture", { mode: 0o700 });
		const authStorage = AuthStorage.inMemory(),
			modelRegistry = ModelRegistry.inMemory(authStorage);
		modelRegistry.registerProvider("anthropic", {
			...model,
			apiKey: "local",
			models: ["a", "b", "c"].map((id) => ({ ...model, id })),
		});
		const services = await createAgentSessionServices({
			cwd: dir,
			agentDir: dir,
			authStorage,
			modelRegistry,
			settingsManager: SettingsManager.inMemory({ enableBuiltinExtensions: enabled }),
			telemetryDisabled: true,
		});
		try {
			expect(
				modelRegistry
					.getAll()
					.filter((m) => m.provider === "claude-sdk")
					.map((m) => [m.id, m.api]),
			).toEqual(enabled ? ["a", "b", "c"].map((id) => [id, "claude-agent-sdk"]) : []);
			expect(
				modelRegistry
					.getAvailable()
					.filter((m) => m.provider === "claude-sdk")
					.map((m) => m.id),
			).toEqual(enabled && installed ? ["a", "b", "c"] : []);
		} finally {
			services.mcpManager.dispose();
		}
	}
});
it.each([undefined, { enabled: false }, { enabled: false, claudePath: "bin/claude" }, { claudePath: "~/bin/claude" }])(
	"does not register a provider with settings %j even with claude on PATH",
	async (settings) => {
		const dir = mkdtempSync(join(getAgentDir(), "opt-in-"));
		vi.stubEnv("PATH", dir);
		writeFileSync(join(dir, "claude"), "fixture", { mode: 0o700 });
		if (settings) writeFileSync(join(dir, "claude-sdk.json"), JSON.stringify(settings));
		const authStorage = AuthStorage.inMemory(),
			modelRegistry = ModelRegistry.inMemory(authStorage);
		const cliModel = modelRegistry.getAll().find((m) => m.provider === "anthropic")!.id;
		const baseline = resolveCliModel({ cliModel, modelRegistry });
		const services = await createAgentSessionServices({
			cwd: dir,
			agentDir: dir,
			authStorage,
			modelRegistry,
			telemetryDisabled: true,
		});
		try {
			expect(modelRegistry.hasProvider("claude-sdk")).toBe(false);
			expect(modelRegistry.getAll().some((m) => m.provider === "claude-sdk")).toBe(false);
			expect(resolveCliModel({ cliModel, modelRegistry })).toEqual(baseline);
		} finally {
			services.mcpManager.dispose();
		}
	},
);
function clearProviderEnv() {
	for (const key of Object.keys(process.env)) {
		if (/(?:_API_KEY|_TOKEN)$/.test(key) || /^(?:AWS_|GOOGLE_CLOUD_|GCLOUD_)/.test(key)) vi.stubEnv(key, undefined);
	}
}
it.each(["restored", "default", "none", "compact", "restart after opt-out"])(
	"explains why there is no model (saved provider: %s)",
	async (source) => {
		clearProviderEnv();
		const dir = mkdtempSync(join(getAgentDir(), "no-model-"));
		writeFileSync(
			join(dir, "claude-sdk.json"),
			JSON.stringify({ enabled: source !== "restart after opt-out", claudePath: join(dir, "missing") }),
		);
		const services = await createAgentSessionServices({
			cwd: dir,
			agentDir: dir,
			authStorage: AuthStorage.inMemory(),
			settingsManager: SettingsManager.inMemory(
				source === "default" ? { defaultModel: "claude", defaultProvider: "claude-sdk" } : {},
			),
			telemetryDisabled: true,
		});
		const sessionManager = SessionManager.inMemory(dir);
		if (source !== "default" && source !== "none") sessionManager.appendModelChange("claude-sdk", "claude");
		const { session, modelFallbackMessage } = await createAgentSessionFromServices({
			services,
			sessionManager,
			telemetryDisabled: true,
		});
		try {
			if (source === "none") {
				await expect(session.prompt("test")).rejects.toThrow(
					/No API key found for the selected model\.[\s\S]*Use \/login/,
				);
				return;
			}
			if (source === "restart after opt-out") {
				expect(modelFallbackMessage).toBe(
					"Provider claude-sdk is not registered. Use /model to pick another model.",
				);
			} else {
				expect(modelFallbackMessage).toContain("Cannot find the claude executable");
			}
			expect(modelFallbackMessage).not.toMatch(/API key|\/login/i);
			expect(session.model?.provider).toBe("unknown");
			const request = source === "compact" ? session.compact() : session.prompt("test");
			await expect(request).rejects.not.toThrow(/API key|\/login/i);
			await expect(request).rejects.toEqual(Error(modelFallbackMessage));
		} finally {
			session.dispose();
			await session.modelRegistry.waitForPendingModelRefreshes(2_000);
		}
	},
);
it.each(["absent", "discovery down", "config only"])("reports the saved provider state: %s", async (state) => {
	clearProviderEnv();
	const dir = mkdtempSync(join(getAgentDir(), "absent-"));
	const provider = "custom-provider";
	if (state !== "absent") {
		const config = {
			baseUrl: "https://discovery.invalid",
			api: "openai-completions",
			discover: state === "discovery down" ? {} : undefined,
		};
		writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [provider]: config } }));
	}
	vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
	const services = await createAgentSessionServices({
		cwd: dir,
		agentDir: dir,
		authStorage: AuthStorage.inMemory(),
		telemetryDisabled: true,
		settingsManager: SettingsManager.inMemory({ defaultModel: "gone", defaultProvider: provider }),
	});
	const { session, modelFallbackMessage } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(dir),
		telemetryDisabled: true,
	});
	try {
		expect(session.modelRegistry.getAll().some((m) => m.provider === provider)).toBe(false);
		if (state === "absent") {
			expect(modelFallbackMessage).toBe(
				"Provider custom-provider is not registered. Use /model to pick another model.",
			);
		} else {
			expect.soft(modelFallbackMessage).toMatch(/^No models available\. Use \/login/);
			session.agent.state.model = { ...model, provider };
			await expect(session.prompt("test")).rejects.toThrow(/No API key found for custom-provider\./);
		}
	} finally {
		session.dispose();
		await session.modelRegistry.waitForPendingModelRefreshes(2_000);
	}
});
it.each(["prompt", "compact"])("removes the provider on /reload after opt-out: %s", async (operation) => {
	clearProviderEnv();
	const dir = mkdtempSync(join(getAgentDir(), "reload-"));
	const file = join(dir, "claude-sdk.json");
	const path = join(dir, "claude");
	writeFileSync(path, "fixture", { mode: 0o700 });
	writeFileSync(file, JSON.stringify({ enabled: true, claudePath: path }));
	const services = await createAgentSessionServices({
		cwd: dir,
		agentDir: dir,
		authStorage: AuthStorage.inMemory(),
		telemetryDisabled: true,
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(dir),
		telemetryDisabled: true,
	});
	try {
		const hasRows = () => session.modelRegistry.getAll().some((m) => m.provider === "claude-sdk");
		expect(hasRows()).toBe(true);
		await session.setModel(session.modelRegistry.getAvailable().find((m) => m.provider === "claude-sdk")!);
		writeFileSync(file, JSON.stringify({ enabled: false }));
		await session.reload();
		expect(hasRows()).toBe(false);
		const request = operation === "compact" ? session.compact() : session.prompt("test");
		await expect(request).rejects.not.toThrow(/API key|\/login/i);
		await expect(request).rejects.toEqual(
			Error("Provider claude-sdk is not registered. Use /model to pick another model."),
		);
	} finally {
		session.dispose();
		await session.modelRegistry.waitForPendingModelRefreshes(2_000);
	}
});
it.each([true, false])("R2-2 re-registers when claude was initially available=%s", async (initiallyAvailable) => {
	const dir = mkdtempSync(join(getAgentDir(), "reregister-"));
	const authStorage = AuthStorage.inMemory(),
		modelRegistry = ModelRegistry.inMemory(authStorage);
	const path = join(dir, "claude");
	writeFileSync(path, "fixture", { mode: 0o700 });
	for (const available of [initiallyAvailable, !initiallyAvailable]) {
		writeFileSync(
			join(dir, "claude-sdk.json"),
			JSON.stringify({ enabled: true, claudePath: available ? path : join(dir, "missing") }),
		);
		const services = await createAgentSessionServices({
			cwd: dir,
			agentDir: dir,
			authStorage,
			modelRegistry,
			telemetryDisabled: true,
		});
		try {
			expect(modelRegistry.getAvailable().some((m) => m.provider === "claude-sdk")).toBe(available);
			expect(modelRegistry.getProviderMissingAuthMessage("claude-sdk")).toEqual(
				available ? undefined : expect.stringContaining("claudePath"),
			);
		} finally {
			services.mcpManager.dispose();
		}
	}
});
it.each([
	['{"enabled":true}', /PATH.*claudePath/],
	['{"enabled":"false"}', /claude-sdk\.json: expected a boolean enabled/],
	["{", /Cannot read .*claude-sdk\.json/],
] as const)("R2-2 reports the registration failure for settings %s", async (settings, cause) => {
	const dir = mkdtempSync(join(getAgentDir(), "unavailable-"));
	// Use the PATH from setup-env: registration must not discover the host’s claude.
	writeFileSync(join(dir, "claude-sdk.json"), settings);
	const h = await createHarness({ extensionFactories: [new ClaudeSdkProvider(dir).extension] });
	try {
		await h.session.bindExtensions({});
		const selected = h.session.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!;
		await expect(h.session.setModel(selected)).rejects.toThrow(cause);
		h.session.agent.state.model = selected;
		await expect(h.session.prompt("test")).rejects.toThrow(cause);
	} finally {
		h.cleanup();
	}
});
it.each(["transient"])("AgentSession retries a late %s failure", async () => {
	let calls = 0;
	const f = fixture(async function* () {
		calls++;
		if (calls === 1) {
			yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
			yield raw("content_block_delta", { index: 0, delta: { type: "text_delta", text: "partial" } });
			throw Error("temporary failure");
		}
		yield* textTurn("end_turn");
	});
	const h = await createHarness({
		settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		extensionFactories: [f.provider.extension],
	});
	try {
		await h.session.bindExtensions({});
		const selected = h.session.modelRegistry.getAll().find((m) => m.provider === "claude-sdk");
		if (!selected) throw Error("no claude-sdk model");
		await h.session.setModel(selected);
		await h.session.prompt("test");
		expect(h.eventsOfType("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
		expect(calls).toBe(2);
	} finally {
		h.cleanup();
	}
});

it.each(["unbound after inline child disposal", "bound after an in-memory fork"])(
	"routes a turn with an unknown session ID: %s",
	async (scenario) => {
		const f = fixture(async function* () {
			yield* textTurn("end_turn");
		});
		const h = await createHarness({ extensionFactories: [f.provider.extension] });
		try {
			const handler = getApiProvider(model.api)!.streamSimple;
			if (scenario === "unbound after inline child disposal") {
				const turn = () => handler(model, context, { sessionId: h.session.sessionId }).result();
				expect((await turn()).stopReason).toBe("stop");
				// Inline children share their parent's resource loader and extension runtime.
				const child = await createHarness({ resourceLoader: h.session.resourceLoader });
				child.cleanup();
				expect((await turn()).stopReason).toBe("stop");
			} else {
				await h.session.bindExtensions({});
				h.session.sessionManager.newSession();
				await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "fork" });
				await h.session.bindExtensions({});
				expect((await handler(model, context, { sessionId: "inline-child" }).result()).stopReason).toBe("stop");
			}
		} finally {
			h.cleanup();
		}
	},
);
it.each(["sessions"])("isolates %s under the last handler, including compaction", async () => {
	const release = createDeferred();
	const paths: string[] = [];
	const started = [createDeferred(), createDeferred()];
	let held = 0;
	let hold = false;
	const generate: Fake = ({ options }) => {
		paths.push(String(options.pathToClaudeCodeExecutable));
		return (async function* () {
			if (hold) {
				started[held++].resolve();
				await release.promise;
			}
			yield* textTurn("end_turn");
		})();
	};
	const a = fixture(generate),
		b = fixture(generate);
	const ha = await createHarness({
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [a.provider.extension],
	});
	const hb = await createHarness({ extensionFactories: [b.provider.extension] });
	try {
		// createHarness does not set Agent.sessionId; createAgentSession in sdk.ts does.
		ha.session.agent.sessionId = ha.session.sessionId;
		hb.session.agent.sessionId = hb.session.sessionId;
		await ha.session.bindExtensions({});
		await hb.session.bindExtensions({});
		const selected = ha.session.modelRegistry.getAll().find((m) => m.provider === "claude-sdk");
		if (!selected) throw Error("missing model");
		await ha.session.setModel(selected);
		await ha.session.prompt("first");
		await ha.session.prompt("second");
		await ha.session.compact();
		expect(paths.length).toBeGreaterThan(2);
		expect(new Set(paths)).toEqual(new Set([a.path]));
		const handler = getApiProvider(model.api)!.streamSimple;
		await handler(model, context, { sessionId: hb.session.sessionId }).result();
		await handler(model, context).result();
		expect(paths.slice(-2)).toEqual([b.path, b.path]);
		hold = true;
		const stream = handler(model, context, { sessionId: ha.session.sessionId });
		await started[0].promise;
		const closing = handler(model, context, { sessionId: hb.session.sessionId });
		await started[1].promise;
		hold = false;
		expect(paths.slice(-2)).toEqual([a.path, b.path]);
		const aId = ha.session.sessionId;
		const bId = hb.session.sessionId;
		hb.session.sessionManager.newSession();
		await hb.session.extensionRunner.emit({ type: "session_shutdown", reason: "fork" });
		release.resolve();
		expect((await stream.result()).stopReason).toBe("stop");
		expect((await closing.result()).stopReason).toBe("aborted");
		expect((await handler(model, context).result()).stopReason).toBe("stop");
		expect(paths.at(-1)).toBe(b.path);
		ha.session.modelRegistry.refresh();
		const aHandler = getApiProvider(model.api)!.streamSimple;
		expect((await aHandler(model, context, { sessionId: bId }).result()).stopReason).toBe("stop");
		expect(paths.at(-1)).toBe(a.path);
		ha.session.dispose();
		expect((await handler(model, context, { sessionId: aId }).result()).stopReason).toBe("stop");
		expect(paths.at(-1)).toBe(b.path);
	} finally {
		release.resolve();
		ha.cleanup();
		hb.cleanup();
	}
});

const sourceSession = "11111111-1111-4111-a111-111111111111";
const forkedSession = "22222222-2222-4222-a222-222222222222";
const checkpointAt = "33333333-3333-4333-a333-333333333333";
const toolCalls = tools.map((tool, i) => ({
	type: "toolCall" as const,
	id: `call-${i}`,
	name: tool.name,
	arguments: { n: i },
}));
const toolResults = toolCalls.map((call, i) => ({
	role: "toolResult" as const,
	toolCallId: call.id,
	toolName: call.name,
	isError: i === 1,
	timestamp: i,
	content: [{ type: "text" as const, text: `answer ${i}` }],
}));
const picture = { type: "image" as const, mimeType: "image/png", data: "YQ==" };
const initial: Context = {
	...context,
	tools,
	messages: [{ role: "user", content: [{ type: "text", text: "Hello" }, picture], timestamp: 0 }],
};
async function checkpointFixture(profile = "default") {
	const f = fixture(async function* ({ options }) {
		for (const call of toolCalls) {
			await options.hooks?.PreToolUse?.[0].hooks[0](
				{
					hook_event_name: "PreToolUse",
					tool_name: `mcp__prime__${call.name}`,
					tool_input: call.arguments,
				} as HookInput,
				call.id,
				{ signal: new AbortController().signal },
			);
			yield {
				type: "assistant",
				session_id: sourceSession,
				uuid: call.id === "call-1" ? checkpointAt : forkedSession,
			};
		}
		yield result();
	});
	if (profile !== "default") configure(f, { profiles: pair });
	const checkpoint = await f.provider.streamSimple(model, initial).result();
	expect(checkpoint.stopReason).toBe("toolUse");
	// This projection is built from the input fixtures, not the provider serializer.
	const hash = createHash("sha256")
		.update(
			JSON.stringify([
				"claude-sdk",
				"claude-agent-sdk",
				"fixture",
				"Prime instructions",
				tools.map((t) => [t.name, t.description, t.parameters]),
				[
					["user", initial.messages[0].content],
					["assistant", toolCalls],
				],
			]),
		)
		.digest("hex");
	expect(checkpoint.responseId).toBe(`${sourceSession}.${checkpointAt}.${hash}.${profile}`);
	return {
		checkpoint,
		history: { ...initial, messages: [...initial.messages, checkpoint, ...toolResults] },
		dir: f.dir,
	};
}
const collectPrompt = async (prompt: Args["prompt"]) => {
	const messages: SDKUserMessage[] = [];
	for await (const m of prompt) messages.push(m);
	return messages;
};
it.each(["in memory", "disk round trip"])("forks the tool checkpoint: %s", async (scenario) => {
	const { history, dir } = await checkpointFixture();
	if (scenario === "disk round trip") {
		const session = SessionManager.create(dir, dir);
		for (const m of history.messages) session.appendMessage(m);
		history.messages = SessionManager.open(session.getSessionFile()!).buildSessionContext()
			.messages as Context["messages"];
	}
	const calls: Options[] = [];
	const prompts: SDKUserMessage[][] = [];
	const f = fixture(async function* ({ options, prompt }) {
		calls.push(options);
		prompts.push(await collectPrompt(prompt));
		yield { type: "assistant", uuid: checkpointAt, session_id: forkedSession };
		yield* textTurn("end_turn");
	});
	const reply = await f.provider.streamSimple(model, history).result();
	expect(calls[0]).toMatchObject({ resume: sourceSession, resumeSessionAt: checkpointAt, forkSession: true });
	expect(prompts[0]).toEqual([
		{
			type: "user",
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: toolResults.map((r) => ({
					type: "tool_result",
					tool_use_id: r.toolCallId,
					is_error: r.isError,
					content: r.content,
				})),
			},
		},
	]);
	await f.provider
		.streamSimple(model, { ...history, messages: [...history.messages, reply, ...context.messages] })
		.result();
	expect(calls[1].resume).toBe(forkedSession);
});
it.each([
	"no state",
	"foreign",
	"error",
	"unparsable",
	"system prompt",
	"tools",
	"earlier message",
	"checkpoint message",
	"model",
	"tool tail",
])("replays divergent history: %s", async (scenario) => {
	const { checkpoint, history } = await checkpointFixture();
	let selected = model;
	const newer = { type: "text" as const, text: "edited checkpoint" };
	if (scenario === "no state") delete checkpoint.responseId;
	if (scenario === "tool tail") history.messages.pop();
	if (scenario === "foreign") checkpoint.provider = "foreign";
	if (scenario === "error") checkpoint.stopReason = "error";
	if (scenario === "unparsable") checkpoint.responseId = "not-sdk-state";
	if (scenario === "system prompt") history.systemPrompt = "different";
	if (scenario === "tools") history.tools = tools.slice(1);
	if (scenario === "earlier message")
		history.messages[0] = { role: "user", content: [{ type: "text", text: "Edited" }, picture], timestamp: 1 };
	if (scenario === "checkpoint message") checkpoint.content.push(newer);
	if (scenario === "model") selected = { ...model, id: "other" };
	let opts: Options | undefined;
	let users: SDKUserMessage[] = [];
	const f = fixture(async function* ({ options, prompt }) {
		opts = options;
		users = await collectPrompt(prompt);
		yield* textTurn("end_turn");
	});
	expect((await f.provider.streamSimple(selected, history).result()).stopReason).toBe("stop");
	expect(opts?.resume).toBeUndefined();
	expect(opts?.forkSession).toBeUndefined();
	expect(opts?.resumeSessionAt).toBeUndefined();
	const text = (value: string) => ({ type: "text", text: value });
	expect(users.map((u) => u.message.content)).toEqual([
		[
			text("user:"),
			text(scenario === "earlier message" ? "Edited" : "Hello"),
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "YQ==" } },
			text("assistant:"),
			...toolCalls.map((c) => text(JSON.stringify(c))),
			...(scenario === "checkpoint message" ? [newer] : []),
			text("Tool result one (call-0):"),
			text("answer 0"),
			...(scenario === "tool tail" ? [] : [text("Tool result two (call-1):"), text("answer 1")]),
		],
	]);
});
it.each([
	["CLI configuration is invalid", false],
	["No conversation found with session ID", true],
] as const)("R2-1 handles startup result %s", async (error, replay) => {
	const { history } = await checkpointFixture();
	const inputs: SDKUserMessage[][] = [];
	const f = fixture(
		async function* ({ options, prompt }) {
			inputs.push(await collectPrompt(prompt));
			if (options.resume) yield { type: "result", subtype: "error_during_execution", errors: [error] };
			else yield* textTurn("end_turn");
		},
		vi
			.fn()
			.mockRejectedValueOnce(Error("control response closed"))
			.mockResolvedValue({ claude_code_version: "2.1.327" }),
	);
	const reply = await f.provider.streamSimple(model, history).result();
	if (replay) {
		expect(reply.stopReason).toBe("stop");
		expect(inputs[1]).toHaveLength(1);
	} else {
		expect(reply.errorMessage).toContain(error);
		expect(inputs).toHaveLength(1);
	}
	expect(inputs[0]).toEqual([]);
});
it.each([
	["No conversation found with session ID", false, true],
	["No message found with message.uuid of", false, true],
	["login required", false, false],
	["No conversation found with session ID", true, false],
] as const)("resume error %s after output=%s retries=%s", async (error, late, retry) => {
	const { history } = await checkpointFixture();
	const calls: Options[] = [];
	const prompts: SDKUserMessage[][] = [];
	const order: string[] = [];
	const f = fixture(async function* ({ options, prompt }) {
		calls.push(options);
		prompts.push(await collectPrompt(prompt));
		order.push("start");
		try {
			if (calls.length === 1) {
				if (late) yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
				yield { type: "result", subtype: "error_during_execution", errors: [error] };
			} else yield* textTurn("end_turn");
		} finally {
			order.push("closed");
		}
	});
	const reply = await f.provider.streamSimple(model, history).result();
	expect(calls[0].resume).toBe(sourceSession);
	expect(reply.stopReason).toBe(retry ? "stop" : "error");
	expect(order).toEqual(retry ? ["start", "closed", "start", "closed"] : ["start", "closed"]);
	if (retry) {
		expect(calls[1].resume).toBeUndefined();
		expect(reply.diagnostics?.length).toBeGreaterThan(0);
		expect(prompts[1]).toHaveLength(1);
		expect(prompts[1][0].message.content).toEqual(
			expect.arrayContaining([
				{ type: "text", text: "Hello" },
				{ type: "text", text: "answer 1" },
			]),
		);
	} else expect(reply.errorMessage).toContain(error);
});

it.each(["arguments and pre-hook rejection"])("AC-20 repairs hook %s without salvaging a rejected tool", async () => {
	const tool = {
		name: "repair",
		description: "repair fixture",
		parameters: Type.Object({ file_path: Type.String() }),
	};
	const input = { filePath: "project" };
	let calls = 0;
	const f = fixture(async function* ({ options }) {
		const id = `call-${++calls}`;
		const name = "mcp__prime__repair";
		await options.hooks?.PreToolUse?.[0].hooks[0](
			{ hook_event_name: "PreToolUse", tool_name: name, tool_input: input } as HookInput,
			id,
			{ signal: new AbortController().signal },
		);
		if (calls === 2) {
			yield raw("content_block_start", {
				index: 0,
				content_block: { type: "tool_use", id: "rejected", name, input: {} },
			});
			yield raw("content_block_stop", { index: 0 });
		}
		yield { type: "result", subtype: "error_max_turns", is_error: true, errors: [] };
	});
	const ctx = { ...context, tools: [tool] };
	const repaired = await f.provider.streamSimple(model, ctx).result();
	const rejected = await f.provider.streamSimple(model, ctx).result();
	expect(rejected.stopReason).toBe("error");
	expect(rejected.content.filter((block) => block.type === "toolCall")).toEqual([]);
	expect(calls).toBe(2);
	expect(repaired.stopReason).toBe("toolUse");
	expect(repaired.content).toEqual([
		{
			type: "toolCall",
			id: "call-1",
			name: "repair",
			arguments: { file_path: "project" },
		},
	]);
});

it.each(["no output", "thinking with empty text"])("AC-22 rejects an empty turn with %s", async (kind) => {
	let calls = 0;
	const f = fixture(async function* () {
		calls++;
		if (kind === "thinking with empty text") {
			yield raw("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "hmm" } });
			yield raw("content_block_stop", { index: 0 });
			yield raw("content_block_start", { index: 1, content_block: { type: "text", text: "" } });
			yield raw("content_block_stop", { index: 1 });
		}
		yield result();
	});
	const msg = await f.provider.streamSimple(model, context).result();
	expect(msg.stopReason).toBe("error");
	expect(msg.errorMessage).toMatch(/Claude returned nothing/i);
	expect(providerStreamFailureDetails(msg)?.kind).toBe("invalid_request");
	expect(calls).toBe(1);
});

it.each([false, true])("AC-34 recovery usage with early failure=%s", async (fails) => {
	const f = fixture(async function* ({ options }) {
		if (options.resume) {
			if (fails) throw Error("recovery failed before usage");
			yield* textTurn("end_turn");
		} else {
			yield raw("message_start", { message: { usage: { ...usage, input_tokens: 19 } } });
			yield { ...result(), session_id: sourceSession };
		}
	});
	configure(f, { emptyTurnRecovery: true });
	const reply = await f.provider.streamSimple(model, context).result();
	expect(reply.stopReason).toBe(fails ? "error" : "stop");
	if (fails) expect(reply.errorMessage).toContain("recovery failed before usage");
	expect(reply.usage).toMatchObject({
		input: fails ? 19 : 11,
		output: 7,
		cacheRead: 5,
		cacheWrite: 3,
		totalTokens: fails ? 34 : 26,
	});
	const combined = calculateCost(model, {
		...reply.usage,
		input: fails ? 19 : 30,
		output: fails ? 7 : 14,
		cacheRead: fails ? 5 : 10,
		cacheWrite: fails ? 3 : 6,
		cost: { ...reply.usage.cost },
	});
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
		expect(reply.usage.cost[key]).toBeCloseTo(combined[key], 12);
});

it.each([
	["empty", true, 2, "stop"],
	["thinking", true, 2, "stop"],
	["twice empty", true, 2, "error"],
	["profile folder changed", true, 1, "error"],
	["resume fallback", true, 2, "error"],
	["rejected limit", true, 1, "error"],
	["output cap", true, 1, "length"],
	["empty", false, 1, "error"],
] as const)("AC-34 AC-45 recovery after %s with opt-in %s", async (scenario, enabled, count, stopReason) => {
	const calls: Options[] = [];
	const prompts: SDKUserMessage[][] = [];
	const closed: number[] = [];
	const f = fixture(async function* ({ options, prompt }) {
		calls.push(options);
		const attempt = calls.length;
		prompts.push(await collectPrompt(prompt));
		try {
			if (scenario === "resume fallback" && attempt === 1) {
				yield {
					type: "result",
					subtype: "error_during_execution",
					errors: ["No conversation found with session ID"],
				};
				return;
			}
			if (scenario === "rejected limit") {
				yield rejected();
				return;
			}
			if (scenario === "thinking" && attempt === 1) {
				yield raw("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "prior" } });
				yield raw("content_block_stop", { index: 0 });
			}
			if (attempt === 2 && stopReason === "stop") {
				yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "answer" } });
				yield raw("content_block_stop", { index: 0 });
			}
			yield { type: "assistant", session_id: sourceSession, uuid: checkpointAt };
			yield { ...result(scenario === "output cap" ? "max_tokens" : "end_turn"), session_id: sourceSession };
		} finally {
			if (scenario === "profile folder changed")
				configure(f, { emptyTurnRecovery: true, profiles: [{ name: "default", config_dir: "/changed" }] });
			closed.push(attempt);
		}
	});
	configure(f, { emptyTurnRecovery: !enabled });
	configure(f, { emptyTurnRecovery: enabled });
	const history = scenario === "resume fallback" ? (await checkpointFixture()).history : context;
	const reply = await f.provider.streamSimple(model, history).result();
	expect(reply.stopReason).toBe(stopReason);
	expect(calls).toHaveLength(count);
	expect(closed).toEqual(count === 2 ? [1, 2] : [1]);
	if (stopReason === "stop") {
		expect(calls[1].resume).toBe(sourceSession);
		expect(prompts[1][0].message.content).toEqual([
			{
				type: "text",
				text: expect.stringContaining("Your previous turn produced no visible output"),
			},
		]);
		expect(reply.content).toEqual([
			...(scenario === "thinking" ? [{ type: "thinking", thinking: "prior" }] : []),
			{ type: "text", text: "answer" },
		]);
	} else if (scenario === "rejected limit") {
		expect(providerStreamFailureDetails(reply)?.kind).toBe("rate_limit");
	} else if (stopReason === "error") {
		expect(reply.errorMessage).toBe("Claude returned nothing.");
		expect(providerStreamFailureDetails(reply)?.kind).toBe("invalid_request");
	}
});

it.each(["keepalives"])("AC-22 aborts and closes a query stalled on %s", async () => {
	vi.useFakeTimers();
	const waitForClose = createDeferred();
	const releaseClose = createDeferred();
	const nextPing = createDeferred();
	const pending = createDeferred();
	let calls = 0;
	let signal: AbortSignal | undefined;
	let completed = false;
	let closed = false;
	const f = fixture(async function* ({ options }) {
		calls++;
		signal = options.abortController?.signal;
		signal?.addEventListener("abort", () => waitForClose.resolve(), { once: true });
		try {
			yield raw("ping");
			await nextPing.promise;
			yield raw("ping");
			pending.resolve();
			await waitForClose.promise;
		} finally {
			await releaseClose.promise;
			closed = true;
		}
	});
	writeFileSync(
		join(f.dir, "claude-sdk.json"),
		JSON.stringify({ enabled: true, claudePath: f.path, idleTimeoutSeconds: 2 }),
	);
	const response = f.provider
		.streamSimple(model, context)
		.result()
		.then((message) => {
			completed = true;
			return message;
		});
	try {
		await vi.advanceTimersByTimeAsync(1_000);
		nextPing.resolve();
		await pending.promise;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(signal?.aborted).toBe(true);
		expect(completed).toBe(false);
		releaseClose.resolve();
		const message = await response;
		expect(closed).toBe(true);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(/timed out/i);
		expect(calls).toBe(1);
	} finally {
		nextPing.resolve();
		waitForClose.resolve();
		releaseClose.resolve();
		await response;
		vi.useRealTimers();
	}
});

it.each(["initialization"])("AC-22 aborts a query whose %s stalls", async () => {
	vi.useFakeTimers();
	let input: Promise<SDKUserMessage[]> | undefined;
	let signal: AbortSignal | undefined;
	const f = fixture(
		({ prompt, options }) => {
			signal = options.abortController?.signal;
			input = collectPrompt(prompt);
			return (async function* () {
				yield result();
			})();
		},
		() => new Promise(() => {}),
	);
	writeFileSync(
		join(f.dir, "claude-sdk.json"),
		JSON.stringify({ enabled: true, claudePath: f.path, idleTimeoutSeconds: 2 }),
	);
	try {
		const response = f.provider.streamSimple(model, context).result();
		await vi.advanceTimersByTimeAsync(2_000);
		const message = await response;
		expect(signal?.aborted).toBe(true);
		expect(await input).toEqual([]);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(/timed out after 2 seconds/);
	} finally {
		vi.useRealTimers();
	}
});

it.each(["max_tokens result", "CLI cap assistant error", "CLI cap exception"])(
	"AC-22 discards the partial tool call on %s",
	async (terminal) => {
		let calls = 0;
		let cap: string | undefined;
		const f = fixture(async function* ({ options }) {
			calls++;
			cap = options.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
			yield { type: "assistant", session_id: sourceSession, uuid: checkpointAt };
			yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
			yield raw("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Before" } });
			yield raw("content_block_stop", { index: 0 });
			yield raw("content_block_start", {
				index: 1,
				content_block: { type: "tool_use", id: "cut", name: "mcp__prime__one", input: {} },
			});
			yield raw("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"nest' } });
			const capExceeded =
				"Claude's response exceeded the 32 output token maximum. To configure this limit, set CLAUDE_CODE_MAX_OUTPUT_TOKENS.";
			if (terminal === "CLI cap exception") throw Error(`Claude Code returned an error result: ${capExceeded}`);
			if (terminal === "CLI cap assistant error") {
				yield {
					type: "assistant",
					error: "max_output_tokens",
					message: { content: [{ type: "text", text: capExceeded }] },
					parent_tool_use_id: null,
				};
				yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [capExceeded] };
				throw Error("Claude Code exited with code 1");
			} else yield result("max_tokens");
		});
		const msg = await f.provider.streamSimple(model, { ...context, tools }, { maxTokens: 64 }).result();
		expect({ stop: msg.stopReason, calls, cap }).toEqual({ stop: "length", calls: 1, cap: "64" });
		expect(msg.content.map((b) => (b.type === "text" ? b.text : b.type))).toEqual(["Before"]);
		expect(msg.responseId).toBeUndefined();
	},
);

it.each(["assistant error", "exception"])("AC-22 does not checkpoint text cut by a CLI cap %s", async (terminal) => {
	const f = fixture(async function* () {
		yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "Before" } });
		yield raw("content_block_stop", { index: 0 });
		yield { type: "assistant", session_id: sourceSession, uuid: checkpointAt };
		yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
		yield raw("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Cut" } });
		const capExceeded = "Claude's response exceeded the 32 output token maximum.";
		if (terminal === "exception") throw Error(capExceeded);
		yield {
			type: "assistant",
			error: "max_output_tokens",
			message: { content: [{ type: "text", text: capExceeded }] },
		};
	});
	const msg = await f.provider.streamSimple(model, context).result();
	expect(msg.stopReason).toBe("length");
	expect(msg.content).toEqual([
		{ type: "text", text: "Before" },
		{ type: "text", text: "Cut" },
	]);
	expect(msg.responseId).toBeUndefined();
});

it.each(["long and colliding names"])("AC-23 aliases %s and replays the original names", async () => {
	const originals = ["read", "mcp__prime__read", "long-".repeat(16)];
	const collidingTools = originals.map((name, i) => ({ name, description: `tool ${i}`, parameters: Type.Object({}) }));
	const listed: string[] = [];
	const f = fixture(async function* ({ options }) {
		const server = options.mcpServers?.prime;
		if (server?.type !== "sdk") throw Error("missing server");
		const client = new Client({ name: "fixture", version: "1" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.instance.connect(a);
		try {
			await client.connect(b);
			const available = (await client.listTools()).tools;
			for (const [i, tool] of collidingTools.entries()) {
				const alias = available.find((entry) => entry.description === tool.description)?.name;
				if (!alias) throw Error(`missing ${tool.description}`);
				listed.push(`mcp__prime__${alias}`);
				await options.hooks?.PreToolUse?.[0].hooks[0](
					{ hook_event_name: "PreToolUse", tool_name: listed[i], tool_input: {} } as HookInput,
					`alias-${i}`,
					{ signal: new AbortController().signal },
				);
			}
		} finally {
			await client.close();
			await server.instance.close();
		}
		yield result();
	});
	const ctx = { ...context, tools: collidingTools };
	const msg = await f.provider.streamSimple(model, ctx).result();
	const captured = msg.content.filter((block) => block.type === "toolCall");
	let replay: SDKUserMessage[] = [];
	const replaying = fixture(async function* ({ prompt }) {
		replay = await collectPrompt(prompt);
		yield* textTurn("end_turn");
	});
	await replaying.provider.streamSimple(model, { ...ctx, messages: [...ctx.messages, msg] }).result();
	expect(captured.map((call) => call.name)).toEqual(originals);
	expect(new Set(listed).size).toBe(3);
	expect(listed[0]).toBe("mcp__prime__read");
	for (const name of listed) {
		expect(name).toMatch(/^mcp__prime__(?!mcp__prime__)[a-z0-9_-]+$/i);
		expect(name.length).toBeLessThanOrEqual(64);
	}
	expect(replay[0]?.message.content).toEqual([
		{ type: "text", text: "user:" },
		{ type: "text", text: "Hello" },
		{ type: "text", text: "assistant:" },
		...originals.map((name, i) => ({
			type: "text",
			text: JSON.stringify({ type: "toolCall", id: `alias-${i}`, name, arguments: {} }),
		})),
	]);
});

it("AC-22 aborts an idle startup drain after initialization rejects", async () => {
	vi.useFakeTimers();
	const closed = vi.fn();
	const started = createDeferred();
	const query = vi.fn(({ options }: Args) => {
		const iterator = {
			next: () => {
				started.resolve();
				return new Promise<IteratorResult<unknown>>((resolve) => {
					options.abortController?.signal.addEventListener("abort", () =>
						resolve({ done: true, value: undefined }),
					);
				});
			},
			return: async () => ({ done: true as const, value: undefined }),
		};
		return { [Symbol.asyncIterator]: () => iterator, close: closed };
	});
	const f = fixture(query, async () => {
		throw Error("initialization failed");
	});
	writeFileSync(
		join(f.dir, "claude-sdk.json"),
		JSON.stringify({ enabled: true, claudePath: f.path, idleTimeoutSeconds: 2 }),
	);
	const abort = new AbortController();
	const response = f.provider.streamSimple(model, context, { signal: abort.signal }).result();
	try {
		await started.promise;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(query.mock.calls[0][0].options.abortController?.signal.aborted).toBe(true);
		expect((await response).errorMessage).toMatch(/timed out after 2 seconds/);
		expect(query).toHaveBeenCalledTimes(1);
		expect(closed).toHaveBeenCalled();
	} finally {
		abort.abort();
		await response;
		vi.useRealTimers();
	}
});

it("AC-22 checkpoints a completed text-only max_tokens result", async () => {
	const f = fixture(async function* () {
		yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "first part" } });
		yield { type: "assistant", session_id: sourceSession, uuid: checkpointAt };
		yield result("max_tokens");
	});
	const msg = await f.provider.streamSimple(model, context).result();
	expect(msg).toMatchObject({ stopReason: "length", content: [{ type: "text", text: "first part" }] });
	expect(msg.responseId).toMatch(`${sourceSession}.${checkpointAt}.`);
});

it("AC-26 passes cleanupPeriodDays only when configured and leaves transcripts alone", async () => {
	const query = vi.fn(async function* (_args: Args) {
		yield* textTurn("end_turn");
	});
	const f = fixture(query);
	const marker = join(f.dir, "old-transcript.jsonl");
	writeFileSync(marker, "keep me");
	for (const transcriptRetentionDays of [14, undefined]) {
		writeFileSync(
			join(f.dir, "claude-sdk.json"),
			JSON.stringify({ enabled: true, claudePath: f.path, transcriptRetentionDays }),
		);
		await f.provider.streamSimple(model, context).result();
	}
	expect(query.mock.calls[0][0].options.settings).toHaveProperty("cleanupPeriodDays", 14);
	expect(query.mock.calls[1][0].options.settings).not.toHaveProperty("cleanupPeriodDays");
	expect(readFileSync(marker, "utf8")).toBe("keep me");
});

it("AC-27 records the latest SDK limit event per window in the agent folder", async () => {
	const f = fixture(async function* () {
		for (const [rateLimitType, utilization] of [
			["five_hour", 0.85],
			["seven_day", 0.5],
			["five_hour", 0.88],
		]) {
			yield {
				type: "rate_limit_event",
				rate_limit_info: { status: "allowed", rateLimitType, utilization, resetsAt: 2_000_000_000 },
			};
		}
		yield* textTurn("end_turn");
	});
	await f.provider.streamSimple(model, context).result();
	const windows: unknown = JSON.parse(readFileSync(join(f.dir, "claude-sdk", "limits", "default.json"), "utf8"));
	expect(windows).toEqual({
		five_hour: {
			status: "allowed",
			rateLimitType: "five_hour",
			utilization: 0.88,
			resetsAt: 2_000_000_000,
			seenAt: expect.any(Number),
		},
		seven_day: {
			status: "allowed",
			rateLimitType: "seven_day",
			utilization: 0.5,
			resetsAt: 2_000_000_000,
			seenAt: expect.any(Number),
		},
	});
});

it("FR-26 keeps the limits snapshot when the fallback owner's session is stale", async () => {
	const f = fixture(async function* () {
		yield {
			type: "rate_limit_event",
			rate_limit_info: { status: "allowed", rateLimitType: "five_hour", resetsAt: 2_000_000_000 },
		};
		yield* textTurn("end_turn");
	});
	const h = await createHarness({ extensionFactories: [f.provider.extension] });
	try {
		await h.session.bindExtensions({});
		h.session.extensionRunner.invalidate();
		const result = await getApiProvider(model.api)!.streamSimple(model, context, {}).result();
		expect(result.stopReason).toBe("stop");
		expect(JSON.parse(readFileSync(join(f.dir, "claude-sdk", "limits", "default.json"), "utf8"))).toHaveProperty(
			"five_hour.status",
			"allowed",
		);
	} finally {
		h.cleanup();
	}
});

it("FR-27 leaves a headless session's warning window available to a UI session", async () => {
	const f = fixture(async function* () {
		yield {
			type: "rate_limit_event",
			rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 2_000_000_000 },
		};
		yield* textTurn("end_turn");
	});
	const headless = await createHarness({ extensionFactories: [f.provider.extension] });
	const interactive = await createHarness({ extensionFactories: [f.provider.extension] });
	try {
		await headless.session.bindExtensions({});
		await interactive.session.bindExtensions({});
		const runner = interactive.session.extensionRunner;
		const notify = vi.fn();
		runner.setUIContext({ ...runner.getUIContext(), notify });
		const handler = getApiProvider(model.api)!.streamSimple;
		const turn = (sessionId: string) => handler(model, context, { sessionId }).result();
		expect((await turn(headless.session.sessionId)).stopReason).toBe("stop");
		expect(notify).not.toHaveBeenCalled();
		await turn(interactive.session.sessionId);
		await turn(interactive.session.sessionId);
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("default five_hour"), "warning");
	} finally {
		headless.cleanup();
		interactive.cleanup();
	}
});

it("AC-39 AC-53 passes the live budget to AgentSession and does not retry the budget error", async () => {
	const query = vi.fn(async function* ({ options }: Args) {
		if (options.maxBudgetUsd === undefined) yield* textTurn("end_turn");
		else yield { type: "result", subtype: "error_max_budget_usd", is_error: true, errors: [] };
	});
	const f = fixture(query);
	const h = await createHarness({
		settings: {
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { waitForUsage: { enabled: true } } },
		},
		extensionFactories: [f.provider.extension],
	});
	try {
		await h.session.bindExtensions({});
		const selected = h.session.modelRegistry.getAll().find((m) => m.provider === "claude-sdk");
		if (!selected) throw Error("no claude-sdk model");
		await h.session.setModel(selected);
		await h.session.prompt("without the budget");
		expect(query.mock.calls[0][0].options).not.toHaveProperty("maxBudgetUsd");
		writeFileSync(
			join(f.dir, "claude-sdk.json"),
			JSON.stringify({ enabled: true, claudePath: f.path, maxBudgetUsd: 0.5 }),
		);
		await h.session.prompt("with the budget");
		const msg = h.session.agent.state.messages.at(-1);
		if (msg?.role !== "assistant") throw Error("missing assistant message");
		expect(query.mock.calls[1][0].options.maxBudgetUsd).toBe(0.5);
		expect(msg.errorMessage).toMatch(/budget.*0\.5/i);
		expect(providerStreamFailureDetails(msg)?.kind).toBe("permission");
		expect(query).toHaveBeenCalledTimes(2);
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
	} finally {
		h.cleanup();
	}
});

it("AC-40 omits a fallback equal to the requested model", async () => {
	const query = vi.fn(async function* (_args: Args) {
		yield { type: "assistant", parent_tool_use_id: null, message: { model: "alternative" } };
		yield* textTurn("end_turn");
	});
	const f = fixture(query);
	writeFileSync(
		join(f.dir, "claude-sdk.json"),
		JSON.stringify({ enabled: true, claudePath: f.path, fallbackModel: model.id }),
	);
	const answer = await f.provider.streamSimple(model, context).result();
	expect(query.mock.calls[0][0].options).not.toHaveProperty("fallbackModel");
	expect(answer.diagnostics).toBeUndefined();
});

it("AC-40 passes the configured fallback and diagnoses only the model that answered", async () => {
	let answering = "fixture";
	const query = vi.fn(async function* (_args: Args) {
		yield { type: "assistant", parent_tool_use_id: "subquery", message: { model: "internal" } };
		yield { type: "assistant", parent_tool_use_id: null, message: { model: answering } };
		yield* textTurn("end_turn");
		yield { ...result(), modelUsage: { [model.id]: usage, alternative: usage } };
	});
	const f = fixture(query);
	const file = join(f.dir, "claude-sdk.json");
	writeFileSync(file, JSON.stringify({ enabled: true, claudePath: f.path, fallbackModel: "alternative" }));
	const mixed = await f.provider.streamSimple(model, context).result();
	expect(query.mock.calls[0][0].options).toHaveProperty("fallbackModel", "alternative");
	expect(mixed.diagnostics).toBeUndefined();
	answering = "alternative";
	const fallback = await f.provider.streamSimple(model, context).result();
	expect(fallback.diagnostics).toContainEqual(
		expect.objectContaining({ type: "claude_sdk_fallback_model", details: { model: answering } }),
	);
	writeFileSync(file, JSON.stringify({ enabled: true, claudePath: f.path }));
	const off = await f.provider.streamSimple(model, context).result();
	expect(query.mock.calls[2][0].options).not.toHaveProperty("fallbackModel");
	expect(off.diagnostics).toBeUndefined();
});

it("AC-41 routes opt-in debug output to the log without passing dropped env values", async () => {
	vi.stubEnv("ANTHROPIC_API_KEY", "fixture-secret-not-for-child");
	const query = vi.fn(async function* ({ options }: Args) {
		if (options.debugFile) writeFileSync(options.debugFile, `debug output\n${options.env?.ANTHROPIC_API_KEY ?? ""}`);
		yield* textTurn("end_turn");
	});
	const f = fixture(query);
	const log = join(f.dir, "claude-sdk", "debug.log");
	await f.provider.streamSimple(model, context).result();
	expect(query.mock.calls[0][0].options).not.toHaveProperty("debugFile");
	expect(existsSync(log)).toBe(false);
	writeFileSync(
		join(f.dir, "claude-sdk.json"),
		JSON.stringify({ enabled: true, claudePath: f.path, debugLogging: true }),
	);
	const msg = await f.provider.streamSimple(model, context).result();
	const options = query.mock.calls[1][0].options;
	expect(options.debug).toBe(true);
	expect(options.debugFile).toBe(log);
	expect(readFileSync(log, "utf8")).toBe("debug output\n");
	expect(msg.content).not.toContainEqual(expect.objectContaining({ text: expect.stringContaining("debug output") }));
});

it("AC-50 preserves Claude's update refusal and marks it non-retryable", async () => {
	const text =
		"Claude Code 2.1.198 does not support this model; version 2.1.251 or newer is required. Run 'claude update'";
	const query = vi.fn(async function* (_args: Args) {
		yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } };
		yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [text] };
	});
	const f = fixture(query, async () => {
		throw Error("initialization rejected");
	});
	const message = await f.provider.streamSimple(model, context).result();
	expect(message.errorMessage).toBe(text);
	expect(providerStreamFailureDetails(message)?.kind).toBe("invalid_request");
	expect(query).toHaveBeenCalledTimes(1);
	expect(JSON.parse(readFileSync(join(f.dir, "claude-sdk", "limits", "default.json"), "utf8"))).toMatchObject({
		five_hour: { status: "rejected", seenAt: expect.any(Number) },
	});
});

it("FR-24 releases the only query slot after a failed turn", async () => {
	let starts = 0;
	const f = fixture(async function* () {
		if (++starts === 1) throw Error("fixture query failed");
		yield* textTurn("end_turn");
	});
	writeFileSync(
		join(f.dir, "claude-sdk.json"),
		JSON.stringify({ enabled: true, claudePath: f.path, maxConcurrentQueries: 1 }),
	);
	const turn = () => f.provider.streamSimple(model, context).result();
	expect(await turn()).toMatchObject({ stopReason: "error", errorMessage: "fixture query failed" });
	expect((await turn()).stopReason).toBe("stop");
	expect(starts).toBe(2);
});

it("AC-38 uses settings saved while a turn waits for a slot", async () => {
	const gate = createDeferred();
	const started = createDeferred<true>();
	const queued = createDeferred<boolean>();
	const budgets: Array<number | undefined> = [];
	const f = fixture(async function* ({ options }) {
		budgets.push(options.maxBudgetUsd);
		started.resolve(true);
		await gate.promise;
		yield* textTurn("end_turn");
	});
	const file = join(f.dir, "claude-sdk.json");
	const config = { enabled: true, claudePath: f.path, maxConcurrentQueries: 1 };
	writeFileSync(file, JSON.stringify(config));
	const first = f.provider.streamSimple(model, context).result();
	let next: typeof first | undefined;
	try {
		expect(await Promise.race([started.promise, first])).toBe(true);
		const limit = claudeOps.claudeQueryLimit;
		const acquire = limit.acquire.bind(limit);
		vi.spyOn(limit, "acquire").mockImplementationOnce((max, signal) => {
			const lease = acquire(max, signal);
			queued.resolve(typeof lease !== "function");
			return lease;
		});
		next = f.provider.streamSimple(model, context).result();
		expect(await Promise.race([queued.promise, next])).toBe(true);
		writeFileSync(file, JSON.stringify({ ...config, maxBudgetUsd: 2 }));
	} finally {
		gate.resolve();
		await Promise.all([first, next]);
	}
	expect(budgets).toEqual([undefined, 2]);
});

it("AC-52 holds the process-wide limit across sessions until the first query closes", async () => {
	const closing = createDeferred();
	const closed = createDeferred();
	const paths: string[] = [];
	const generate: Fake = ({ options }) => {
		paths.push(String(options.pathToClaudeCodeExecutable));
		const first = paths.length === 1;
		return {
			async *[Symbol.asyncIterator]() {
				yield* textTurn("end_turn");
			},
			async return() {
				if (first) {
					closing.resolve();
					await closed.promise;
				}
				return { done: true, value: undefined };
			},
		};
	};
	const a = fixture(generate);
	const b = fixture(generate);
	for (const f of [a, b])
		writeFileSync(
			join(f.dir, "claude-sdk.json"),
			JSON.stringify({ enabled: true, claudePath: f.path, maxConcurrentQueries: 1 }),
		);
	const ha = await createHarness({ extensionFactories: [a.provider.extension] });
	const hb = await createHarness({ extensionFactories: [b.provider.extension] });
	const tasks: Promise<unknown>[] = [];
	try {
		await ha.session.bindExtensions({});
		await hb.session.bindExtensions({});
		const handler = getApiProvider(model.api)!.streamSimple;
		const first = handler(model, context, { sessionId: ha.session.sessionId }).result();
		tasks.push(first);
		// If the query is published before cleanup, fail rather than waiting on an unreachable signal.
		const opening = await Promise.race([closing.promise.then(() => "closing"), first.then(() => "published")]);
		expect(opening).toBe("closing");
		const abort = new AbortController();
		const queued = handler(model, context, { sessionId: hb.session.sessionId, signal: abort.signal }).result();
		tasks.push(queued);
		const next = handler(model, context, { sessionId: hb.session.sessionId }).result();
		tasks.push(next);
		expect(paths).toEqual([a.path]);
		abort.abort();
		expect((await queued).stopReason).toBe("aborted");
		expect(paths).toEqual([a.path]);
		closed.resolve();
		await Promise.all(tasks);
		expect(paths).toEqual([a.path, b.path]);
	} finally {
		closed.resolve();
		await Promise.all(tasks);
		ha.cleanup();
		hb.cleanup();
	}
});

const profileSession = "session-A";
const normalTurn = () => textTurn("end_turn");
function profileFixture(
	generate: Fake = async function* () {
		yield* normalTurn();
	},
	init?: () => Promise<{ claude_code_version?: string }>,
) {
	const query = vi.fn(generate);
	const f = fixture(query, init);
	configure(f, { profiles: pair });
	const turn = (sessionId = profileSession, history = context, id = model.id) =>
		f.provider.streamSimple({ ...model, id }, history, { sessionId }).result();
	return { ...f, query, turn, folders: () => query.mock.calls.map(([args]) => args.options.env?.CLAUDE_CONFIG_DIR) };
}
const selectionCases = [
	["implicit", {}, "default", undefined],
	["first", { profiles: pair }, "one", "/one"],
	["active", { profiles: pair, active: "two" }, "two", "/two"],
	["folderless", { profiles: [{ name: "login" }, pair[1]] }, "login", undefined],
] as const;
it.each(
	selectionCases.flatMap(([name, keys, expected, folder]) =>
		[undefined, "/inherited"].map((parent) => ({ name, keys, expected, folder, parent })),
	),
)("AC-15 AC-21 $name with parent=$parent", async ({ keys, expected, folder, parent }) => {
	vi.stubEnv("CLAUDE_CONFIG_DIR", parent);
	for (const key of ["CLAUDE_UNRELATED", "ANTHROPIC_UNRELATED"]) vi.stubEnv(key, "sentinel");
	const f = profileFixture();
	configure(f, keys);
	expect((await f.turn()).stopReason).toBe("stop");
	expect(f.folders()).toEqual([folder ?? parent]);
	const env = f.query.mock.calls[0][0].options.env;
	expect(env).toMatchObject({ ...quietEnvironment, DISABLE_AUTO_COMPACT: "1" });
	expect(Object.values(env ?? {})).not.toContain("sentinel");
	expect(record(f.dir, profileSession)).toEqual({ profile: expected, pinned: false });
});
it.each([
	["unlisted active", { profiles: pair, active: "gone" }],
	["empty list", { profiles: [] }],
	["two folderless", { profiles: [{ name: "x" }, { name: "y" }] }],
	...["a/b", "one", "ONE", ""].map(
		(name) => [`name '${name}'`, { profiles: [pair[0], { name, config_dir: "/another" }] }] as const,
	),
	...["rel/dir", "~/x", "./x"].map(
		(config_dir) =>
			[
				`config_dir '${config_dir}'`,
				{ profiles: [{ name: "relative", config_dir }] },
				/absolute config_dir.*relative/,
			] as const,
	),
] as const)("AC-15 AC-42 refuses invalid %s before assigning or starting", async (_, keys, error?: RegExp) => {
	const f = profileFixture();
	configure(f, keys);
	const msg = await f.turn();
	expect(msg.errorMessage).toContain(join(f.dir, "claude-sdk.json"));
	if (error) expect(msg.errorMessage).toMatch(error);
	expect(providerStreamFailureDetails(msg)?.kind).toBe("invalid_request");
	expect(f.query).not.toHaveBeenCalled();
	expect(existsSync(recordPath(f.dir, profileSession))).toBe(false);
});
const rejected = (info: Partial<SDKRateLimitInfo> = {}) => ({
	type: "rate_limit_event",
	rate_limit_info: { status: "rejected", ...info },
});
const blockingCases = [
	"five_hour",
	"seven_day",
	"seven_day_sonnet",
	"seven_day_opus",
	"overage",
	"seven_day_overage_included",
] as const;
it.each([
	...blockingCases.map((type) => ({ scenario: type, info: { rateLimitType: type } })),
	...[
		"no type",
		"future reset",
		"past reset",
		"after text",
		"startup drain",
		"SDK error",
		"pinned limit",
		"login",
		"pinned login",
	].map((scenario) => ({ scenario, info: {} })),
])("AC-17 AC-37 AC-42 $scenario leaves this session on its profile", async ({ scenario, info }) => {
	const pinned = scenario.startsWith("pinned"),
		login = scenario.includes("login");
	const reset = Math.ceil(Date.now() / 1000) + (scenario === "past reset" ? -120 : 120);
	const hasReset = ["future reset", "past reset", "pinned limit"].includes(scenario);
	let fail = true;
	const f = profileFixture(
		async function* () {
			if (fail) {
				if (scenario === "after text")
					yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
				if (scenario === "SDK error" || login)
					yield {
						type: "assistant",
						error: login ? "authentication_failed" : "rate_limit",
						message: { content: [{ type: "text", text: "SDK rejection" }] },
					};
				else yield rejected({ ...info, ...(hasReset ? { resetsAt: reset } : {}) });
				return;
			}
			yield* normalTurn();
		},
		async () => {
			if (fail && scenario === "startup drain") throw Error("init rejected");
			return { claude_code_version: "2.1.327" };
		},
	);
	seedRecord(f.dir, profileSession, "one", pinned);
	const id =
		scenario === "seven_day_opus" ? "claude-opus" : scenario === "seven_day_sonnet" ? "claude-sonnet" : model.id;
	const msg = await f.turn(profileSession, context, id);
	expect(f.folders()).toEqual(["/one"]);
	expect(record(f.dir, profileSession)).toEqual({ profile: "one", pinned });
	const details = providerStreamFailureDetails(msg);
	expect(details?.kind).toBe(login ? "permission" : "rate_limit");
	if (login)
		expect(msg.errorMessage).toBe(
			"Claude is not logged in for profile one. Run CLAUDE_CONFIG_DIR=/one claude auth login.",
		);
	else if (scenario === "SDK error") expect(msg.errorMessage).toBe("SDK rejection");
	else {
		expect(msg.errorMessage).toContain("one");
		if (hasReset && scenario !== "past reset") {
			expect(msg.errorMessage).toContain(new Date(reset * 1000).toISOString());
			expect(details?.retryAfterMs).toBeGreaterThan(0);
		} else {
			expect(details?.retryAfterMs).toBeUndefined();
			expect(msg.errorMessage).not.toContain(new Date(reset * 1000).toISOString());
		}
	}
	fail = false;
	await f.turn();
	await f.turn("new");
	expect(f.folders()).toEqual(["/one", "/one", "/one"]);
	expect(record(f.dir, "new").profile).toBe("one");
});
it("AC-37 records a rejected event on allowed overage without stopping the turn", async () => {
	const f = profileFixture(async function* () {
		yield rejected({ isUsingOverage: true, overageStatus: "allowed" });
		yield* normalTurn();
	});
	seedRecord(f.dir, profileSession, "one");
	expect((await f.turn()).stopReason).toBe("stop");
	expect(f.folders()).toEqual(["/one"]);
	expect(record(f.dir, profileSession)).toEqual({ profile: "one", pinned: false });
	expect(JSON.parse(readFileSync(join(f.dir, "claude-sdk/limits/one.json"), "utf8")).unknown).toMatchObject({
		isUsingOverage: true,
		status: "rejected",
	});
});

it.each(["unmarked", "named", "removed", "resume miss"])("AC-16 AC-36 checkpoint on %s profile", async (scenario) => {
	const { checkpoint, history } = await checkpointFixture(scenario === "unmarked" ? "default" : "one");
	if (scenario === "unmarked") checkpoint.responseId = checkpoint.responseId!.split(".").slice(0, 3).join(".");
	const prompts: SDKUserMessage[][] = [];
	const f = profileFixture(async function* ({ prompt, options }) {
		prompts.push(await collectPrompt(prompt));
		if (scenario === "resume miss") {
			if (options.resume) throw Error("No conversation found with session ID missing");
			yield rejected();
			return;
		}
		yield* normalTurn();
	});
	configure(f, {
		profiles: scenario === "unmarked" ? [{ name: "default" }, pair[1]] : scenario === "removed" ? [pair[1]] : pair,
	});
	seedRecord(f.dir, profileSession, scenario === "unmarked" ? "default" : "one");
	const msg = await f.turn(profileSession, history);
	if (scenario === "resume miss") {
		expect(f.folders()).toEqual(["/one", "/one"]);
		expect(f.query.mock.calls.map(([{ options }]) => options.resume)).toEqual([sourceSession, undefined]);
		expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
		expect(msg.errorMessage).toContain("one");
		expect(record(f.dir, profileSession)).toEqual({ profile: "one", pinned: false });
		return;
	}
	if (scenario === "removed") {
		expect(JSON.stringify(msg.diagnostics)).toContain("one");
		expect(record(f.dir, profileSession)).toEqual({ profile: "two", pinned: false });
	} else {
		expect(f.query.mock.calls[0][0].options.resume).toBe(sourceSession);
		seedRecord(f.dir, profileSession, "two", true);
		await f.turn(profileSession, history);
	}
	expect(f.folders()).toEqual(
		scenario === "removed" ? ["/two"] : [scenario === "unmarked" ? undefined : "/one", "/two"],
	);
	expect(f.query.mock.calls.at(-1)?.[0].options.resume).toBeUndefined();
	expect(JSON.stringify(prompts.at(-1))).toContain("answer 1");
	expect(JSON.stringify(prompts.at(-1))).toContain("Hello");
});
it.each([
	[undefined, "/two"],
	[profileSession, "/one"],
] as const)("FR-14 uses updated settings on replay for session ID %s", async (sessionId, replayFolder) => {
	const { history } = await checkpointFixture("one");
	const f = profileFixture(async function* ({ options }) {
		if (options.resume) {
			configure(f, { profiles: pair, active: "two", transcriptRetentionDays: 17 });
			throw Error("No conversation found with session ID missing");
		}
		yield* normalTurn();
	});
	const msg = await f.provider.streamSimple(model, history, { sessionId }).result();
	expect(msg.stopReason).toBe("stop");
	expect(f.folders()).toEqual(["/one", replayFolder]);
	expect(f.query.mock.calls[1][0].options.settings).toMatchObject({ cleanupPeriodDays: 17 });
});
it("FR-14 keeps the removed-profile diagnostic when a resume miss triggers replay", async () => {
	const { history } = await checkpointFixture("one");
	const f = profileFixture(async function* ({ options }) {
		if (options.resume) throw Error("No conversation found with session ID missing");
		yield* normalTurn();
	});
	seedRecord(f.dir, profileSession, "gone");
	const msg = await f.turn(profileSession, history);
	expect(msg.stopReason).toBe("stop");
	expect(msg.diagnostics).toEqual([
		expect.objectContaining({ type: "claude_sdk_profile_removed", details: { removed: "gone", profile: "one" } }),
		expect.objectContaining({ type: "claude_sdk_resume_fallback" }),
	]);
});
it("AC-16 AC-43 AC-44 keeps stored choices across provider restart and ignored routing keys", async () => {
	const f = profileFixture();
	await f.turn();
	seedRecord(f.dir, "pinned", "one", true);
	configure(f, {
		profiles: [...pair].reverse(),
		active: "two",
		routing: "failover",
		failback: true,
		reserve_percent: 100,
	});
	const folders: Array<string | undefined> = [];
	const restarted = new ClaudeSdkProvider(f.dir, ({ options }) =>
		Object.assign(
			(async function* () {
				folders.push(options.env?.CLAUDE_CONFIG_DIR);
				yield* normalTurn();
			})() as AsyncIterable<SDKMessage>,
			{ initializationResult: async () => ({ claude_code_version: "2.1.327" }) },
		),
	);
	for (const sessionId of [profileSession, "pinned", "new"])
		await restarted.streamSimple(model, context, { sessionId }).result();
	expect(folders).toEqual(["/one", "/one", "/two"]);
	expect(record(f.dir, profileSession)).toEqual({ profile: "one", pinned: false });
	expect(record(f.dir, "new").profile).toBe("two");
});
it.each(["future reset", "no reset", "removed pin"])(
	"AC-53 AC-42 AgentSession uses native retry: %s",
	async (scenario) => {
		let starts = 0;
		const f = profileFixture(async function* () {
			if (++starts === 1) {
				yield rejected(scenario === "future reset" ? { resetsAt: Math.ceil(Date.now() / 1000) + 1 } : {});
				return;
			}
			yield* normalTurn();
		});
		const h = await createHarness({
			settings: {
				retry: { enabled: true, maxRetries: 1, provider: { waitForUsage: { enabled: true, baseDelayMs: 1 } } },
			},
			extensionFactories: [f.provider.extension],
		});
		try {
			const session = h.session;
			session.agent.sessionId = session.sessionId;
			await session.bindExtensions({});
			await session.setModel(session.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!);
			const original = f.provider.streamSimple;
			const calls: number[] = [];
			vi.spyOn(f.provider, "streamSimple").mockImplementation((...args) => {
				calls.push(f.query.mock.calls.length);
				return original(...args);
			});
			const removed = scenario === "removed pin";
			seedRecord(f.dir, session.sessionId, removed ? "gone" : "one", removed);
			const failures: Array<ReturnType<typeof providerStreamFailureDetails>> = [];
			const unsub = session.subscribe((event) => {
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.stopReason === "error"
				)
					failures.push(providerStreamFailureDetails(event.message));
			});
			await session.prompt("question");
			unsub();
			expect(calls).toEqual(removed ? [0] : [0, 1]);
			expect(failures).toHaveLength(1);
			expect(failures[0]?.kind).toBe(removed ? "invalid_request" : "rate_limit");
			if (scenario === "future reset") expect(failures[0]?.retryAfterMs).toBeGreaterThan(0);
			else expect(failures[0]?.retryAfterMs).toBeUndefined();
			expect(h.eventsOfType("auto_retry_start").map((e) => e.reason)).toEqual(removed ? [] : ["usage"]);
			expect(f.folders()).toEqual(removed ? [] : ["/one", "/one"]);
			expect(record(f.dir, session.sessionId)).toEqual({ profile: removed ? "gone" : "one", pinned: removed });
			if (removed) {
				const msg = session.agent.state.messages.at(-1);
				expect(msg?.role === "assistant" && msg.errorMessage).toContain("gone");
			}
		} finally {
			h.cleanup();
		}
	},
);
it("FR-48 layer-4 AC-52 isolates compaction, anonymous and unknown calls and rate limits", async () => {
	let reject = false;
	const a = profileFixture(async function* () {
			if (reject) yield rejected();
			else yield* normalTurn();
		}),
		b = profileFixture();
	const ha = await createHarness({
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [a.provider.extension],
	});
	const hb = await createHarness({ extensionFactories: [b.provider.extension] });
	try {
		const id = ha.session.sessionId;
		ha.session.agent.sessionId = id;
		seedRecord(a.dir, id, "two");
		await ha.session.bindExtensions({});
		await hb.session.bindExtensions({});
		await ha.session.setModel(ha.session.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!);
		await ha.session.prompt("first");
		await ha.session.prompt("second");
		const before = a.query.mock.calls.length;
		await ha.session.compact();
		expect(a.query.mock.calls.length).toBeGreaterThan(before);
		expect(new Set(a.folders())).toEqual(new Set(["/two"]));
		expect(record(a.dir, id)).toEqual({ profile: "two", pinned: false });
		const handler = getApiProvider(model.api)!.streamSimple;
		reject = true;
		const count = a.query.mock.calls.length;
		const msg = await handler(model, context, { sessionId: id }).result();
		expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
		expect(a.folders().slice(count)).toEqual(["/two"]);
		expect(record(a.dir, id)).toEqual({ profile: "two", pinned: false });
		await handler(model, context).result();
		expect(existsSync(join(b.dir, "claude-sdk/profiles-by-session"))).toBe(false);
		for (const sessionId of [hb.session.sessionId, "unknown/child"]) {
			await handler(model, context, { sessionId }).result();
			expect(record(b.dir, sessionId).profile).toBe("one");
		}
		expect(b.folders()).toEqual(["/one", "/one", "/one"]);
	} finally {
		ha.cleanup();
		hb.cleanup();
	}
});
it("AC-37 separates warnings and blocking snapshots by session profile", async () => {
	let status: SDKRateLimitInfo["status"] = "allowed_warning";
	const f = profileFixture(async function* () {
		yield { type: "rate_limit_event", rate_limit_info: { status, rateLimitType: "five_hour", resetsAt: 2000000000 } };
		yield* normalTurn();
	});
	const ha = await createHarness({ extensionFactories: [f.provider.extension] }),
		hb = await createHarness({ extensionFactories: [f.provider.extension] });
	try {
		await ha.session.bindExtensions({});
		await hb.session.bindExtensions({});
		const handler = getApiProvider(model.api)!.streamSimple;
		for (const [h, profile] of [
			[ha, "one"],
			[hb, "two"],
		] as const) {
			const id = h.session.sessionId;
			seedRecord(f.dir, id, profile);
			const notify = vi.fn();
			const runner = h.session.extensionRunner;
			runner.setUIContext({ ...runner.getUIContext(), notify });
			const turn = () => handler(model, context, { sessionId: id }).result();
			status = "allowed_warning";
			expect((await turn()).stopReason).toBe("stop");
			expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(profile), "warning");
			status = "rejected";
			const count = f.folders().length;
			const msg = await turn();
			expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
			expect(msg.errorMessage).toContain(profile);
			expect(f.folders().slice(count)).toEqual([`/${profile}`]);
			expect(record(f.dir, id)).toEqual({ profile, pinned: false });
			expect(
				JSON.parse(readFileSync(join(f.dir, `claude-sdk/limits/${profile}.json`), "utf8")).five_hour.status,
			).toBe("rejected");
			status = "allowed";
			await turn();
			expect(f.folders().at(-1)).toBe(`/${profile}`);
		}
	} finally {
		ha.cleanup();
		hb.cleanup();
	}
});

const beatInterval = 55 * 60_000;
const oneHourUsage = { ...usage, cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 0 } };
function keepaliveFixture(
	tier = oneHourUsage,
	gate?: ReturnType<typeof createDeferred<void>>,
	closeGate?: ReturnType<typeof createDeferred<void>>,
	holdTurn?: () => Promise<void>,
	beatRejection?: () => ReturnType<typeof rejected>,
) {
	const answerModel = vi.fn((requested: Options["model"]) => requested);
	const beats: Array<{ at: number; options: Options; prompt: Promise<SDKUserMessage[]> }> = [];
	const init = vi.fn(async () => ({ claude_code_version: "2.1.327" }));
	const generate: Fake = ({ options }) =>
		(async function* () {
			if (options.persistSession === false) {
				if (beatRejection) {
					yield beatRejection();
					return;
				}
				if (gate) {
					await Promise.race([
						gate.promise,
						new Promise<void>((resolve) => {
							options.abortController?.signal.addEventListener("abort", () => resolve(), { once: true });
						}),
					]);
				}
				yield raw("message_start", {
					message: { usage: { ...usage, cache_creation_input_tokens: 0, cache_read_input_tokens: 5 } },
				});
				return;
			}
			yield raw("message_start", { message: { usage: tier } });
			yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "real answer" } });
			if (holdTurn) await holdTurn();
			yield raw("content_block_stop", { index: 0 });
			yield {
				type: "assistant",
				session_id: sourceSession,
				uuid: checkpointAt,
				message: { model: answerModel(options.model), usage: tier },
			};
			yield { ...result(), usage: tier, session_id: sourceSession };
		})();
	const f = fixture((args) => {
		if (args.options.persistSession === false)
			beats.push({ at: Date.now(), options: args.options, prompt: collectPrompt(args.prompt) });
		const stream = generate(args);
		if (!closeGate || args.options.persistSession !== false) return stream;
		return {
			[Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
			async return() {
				await closeGate.promise;
				return { done: true, value: undefined };
			},
		};
	}, init);
	configure(f, { cacheKeepalive: true, profiles: pair });
	return { ...f, beats, init, answerModel };
}
it.each([
	{ probe: { version: "2.1.326" }, initialized: "2.1.347", starts: 0, hit: false },
	{ probe: { error: "unrecognized version" }, initialized: "2.1.326", starts: 1, hit: false },
	{ probe: { version: "2.1.327" }, initialized: "2.1.327", starts: 1, hit: true },
	{ probe: { version: "2.1.347" }, initialized: "2.1.347", starts: 1, hit: true },
])("AC-35 AC-50 checks $probe before starting a cache beat query", async ({ probe, initialized, starts, hit }) => {
	vi.mocked(claudeOps.readClaudeVersion).mockResolvedValueOnce(probe);
	const f = keepaliveFixture();
	const query = vi.fn<ClaudeQuery>(() => ({
		initializationResult: async () => ({ claude_code_version: initialized }),
		async *[Symbol.asyncIterator]() {
			yield {
				type: "stream_event",
				event: { type: "message_start", message: { usage: { cache_read_input_tokens: 5 } } },
			} as SDKMessage;
		},
	}));
	const warnings: unknown[] = [];
	setLogSink((entry) => {
		if (entry.component === "claude-sdk.keepalive") warnings.push(entry);
	});
	try {
		const started = await runCacheBeat(
			query,
			f.dir,
			{ model: model.id, env: { CLAUDE_CONFIG_DIR: "/two" } },
			"two",
			true,
			() => true,
			() => new McpServer({ name: "fixture", version: "1" }),
			new AbortController().signal,
			Date.now() + beatInterval,
		);
		expect(claudeOps.readClaudeVersion).toHaveBeenCalledTimes(1);
		expect(query).toHaveBeenCalledTimes(starts);
		expect(query.mock.calls.map(([args]) => args.options.settingsDelivery)).toEqual(starts ? ["initialize"] : []);
		expect(started).toEqual(hit ? expect.any(Number) : undefined);
		expect(warnings).toEqual(hit ? [] : [expect.objectContaining({ msg: "Claude SDK cache keepalive failed" })]);
	} finally {
		setLogSink(undefined);
	}
});

it.each(["expiry", "cancellation"])(
	"AC-50 joins a stuck cache beat probe on %s without holding either slot",
	async (end) => {
		const f = keepaliveFixture();
		configure(f, { cacheKeepalive: true, profiles: pair, maxConcurrentQueries: 1 });
		const probe = stalledVersionProbe();
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		const controller = new AbortController();
		const query = vi.fn<ClaudeQuery>();
		const beat = runCacheBeat(
			query,
			f.dir,
			{ model: model.id, env: { CLAUDE_CONFIG_DIR: "/two" } },
			"two",
			true,
			() => true,
			() => new McpServer({ name: "fixture", version: "1" }),
			controller.signal,
			Date.now() + 100,
		);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(probe.spawn).toHaveBeenCalledExactlyOnceWith(f.path, ["--version"], expect.anything());
			await expectFreeSlot(claudeOps.claudeBeatLimit);
			await expectFreeSlot(claudeOps.claudeQueryLimit);
			expect(timeout).toHaveBeenCalledExactlyOnceWith(100);
			if (end === "expiry") {
				vi.advanceTimersByTime(100);
				deadline.abort();
			} else controller.abort();
			await vi.advanceTimersByTimeAsync(0);
			expect(probe.stop).toHaveBeenCalledExactlyOnceWith(probe.child);
			expect(await Promise.race([beat, "pending"])).toBeUndefined();
			expect(query).not.toHaveBeenCalled();
		} finally {
			probe.close();
			await beat;
		}
	},
);

async function openKeepalive(f: ReturnType<typeof keepaliveFixture>) {
	const h = await createHarness({ persistSession: true, extensionFactories: [f.provider.extension] });
	const id = h.session.sessionId;
	seedRecord(f.dir, id, "two", true);
	h.session.agent.sessionId = id;
	await h.session.bindExtensions({});
	await h.session.setModel(h.session.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!);
	return { h, id };
}
async function endKeepaliveTurn(h: Awaited<ReturnType<typeof openKeepalive>>["h"], sessionId?: string) {
	await h.session.extensionRunner.emit({ type: "agent_start", continuation: false });
	await h.session.extensionRunner.emit({ type: "turn_start", timestamp: Date.now(), turnIndex: 0 });
	const reply = await getApiProvider(model.api)!
		.streamSimple(h.session.model ?? model, context, { sessionId, reasoning: h.session.thinkingLevel })
		.result();
	expect(reply.stopReason).toBe("stop");
	await h.session.extensionRunner.emit({ type: "agent_end", messages: [reply] });
	return reply;
}

it("AC-35 schedules three serialized read-only beats from the latest start, retaining history and profile", async () => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const selected = h.session.model!;
		const before = Date.now();
		await h.session.prompt("real turn");
		const sessionFile = h.session.sessionManager.getSessionFile()!;
		const history = readFileSync(sessionFile, "utf8");
		expect(history).toContain("real answer");
		const profile = readFileSync(recordPath(f.dir, id), "utf8");
		await vi.advanceTimersByTimeAsync(beatInterval - 1);
		expect(f.beats).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1 + 2 * beatInterval);
		expect(f.beats.map((beat) => beat.at - before)).toEqual([beatInterval, 2 * beatInterval, 3 * beatInterval]);
		for (const { options, prompt } of f.beats) {
			expect(options).toMatchObject({
				resume: sourceSession,
				resumeSessionAt: checkpointAt,
				forkSession: true,
				persistSession: false,
				maxTurns: 1,
				model: selected.id,
				env: { CLAUDE_CONFIG_DIR: "/two" },
			});
			expect((await prompt).map((m) => m.message.content)).toEqual([[{ type: "text", text: "Reply with OK." }]]);
		}
		await vi.advanceTimersByTimeAsync(4 * beatInterval);
		expect(f.beats).toHaveLength(3);
		expect(readFileSync(sessionFile, "utf8")).toBe(history);
		expect(readFileSync(recordPath(f.dir, id), "utf8")).toBe(profile);
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it.each([
	["fallback answers", "alternative", "alternative", false],
	["selected answers with fallback", "alternative", undefined, true],
	["snapshot answers without fallback", undefined, "claude-snapshot-20261201", true],
] as const)("AC-35 keepalive when %s", async (_scenario, fallbackModel, answer, shouldSend) => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	const skipped: string[] = [];
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		configure(f, { cacheKeepalive: true, profiles: pair, fallbackModel });
		const answered = answer ?? h.session.model!.id;
		f.answerModel.mockReturnValue(answered);
		setLogSink((entry) => {
			if (entry.component === "claude-sdk.keepalive") skipped.push(entry.msg);
		});
		await endKeepaliveTurn(h, id);
		await vi.advanceTimersByTimeAsync(beatInterval);
		if (!shouldSend) {
			expect(f.beats).toHaveLength(0);
			expect(skipped).toEqual(["Skipping cache keepalive: a different model answered with fallback configured"]);
		} else {
			expect(f.beats).toHaveLength(1);
			expect(await f.beats[0].prompt).toHaveLength(1);
			expect(f.beats[0].options.model).toBe(answered);
			expect(skipped).toEqual([]);
		}
	} finally {
		setLogSink(undefined);
		h.cleanup();
		vi.useRealTimers();
	}
});

it("AC-35 schedules the final message after a delayed turn_start", async () => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const result = getApiProvider(model.api)!
			.streamSimple(h.session.model!, context, { sessionId: id, reasoning: h.session.thinkingLevel })
			.result();
		const runner = h.session.extensionRunner;
		await runner.emit({ type: "turn_start", turnIndex: 1, timestamp: Date.now() });
		await runner.emit({ type: "agent_end", messages: [await result] });
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(f.beats).toHaveLength(1);
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it("AC-35 sends no prompt when keepalive is disabled during beat init", async () => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	const init = createDeferred<void>();
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		await endKeepaliveTurn(h, id);
		f.init.mockImplementationOnce(async () => {
			await init.promise;
			return { claude_code_version: "2.1.327" };
		});
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(f.beats).toHaveLength(1);
		configure(f, { cacheKeepalive: false, profiles: pair });
		init.resolve();
		expect(await f.beats[0].prompt).toEqual([]);
	} finally {
		init.resolve();
		h.cleanup();
		vi.useRealTimers();
	}
});

it.each(["pin", "Profiles pin", "unpin", "model switch"])("AC-35 cancels the pending beat after %s", async (action) => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		await endKeepaliveTurn(h, id);
		const runner = h.session.extensionRunner;
		if (action === "model switch") {
			await runner.emit({
				type: "model_select",
				previousModel: model,
				model: { ...model, id: "other" },
				source: "set",
				persisted: false,
			});
		} else {
			const select = vi
				.fn()
				.mockResolvedValueOnce("Profiles")
				.mockResolvedValueOnce("one")
				.mockResolvedValueOnce(action === "unpin" ? "Unpin this session" : "Pin to this session");
			runner.setUIContext({ ...runner.getUIContext(), select, confirm: async () => true });
			await h.session.prompt(action === "pin" ? "/claude-sdk pin one" : "/claude-sdk");
			expect(record(f.dir, id)).toEqual(
				action === "unpin" ? { profile: "two", pinned: false } : { profile: "one", pinned: true },
			);
		}
		const saved = readFileSync(recordPath(f.dir, id), "utf8");
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(f.beats).toHaveLength(0);
		expect(readFileSync(recordPath(f.dir, id), "utf8")).toBe(saved);
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it.each([
	["pin", "streaming"],
	["unpin", "streaming"],
	["model switch", "streaming"],
	["claude-sdk model", "streaming"],
	["thinking level", "streaming"],
	["thinking level", "idle"],
] as const)("AC-35 sends no beat prompt after changing %s while %s", async (change, phase) => {
	const reached = createDeferred();
	const init = createDeferred<string>();
	const release = createDeferred();
	const f = keepaliveFixture(oneHourUsage, undefined, undefined, async () => {
		reached.resolve();
		await release.promise;
	});
	const { h, id } = await openKeepalive(f);
	let turn: Promise<void> | undefined;
	try {
		h.session.setThinkingLevel("off");
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		turn = h.session.prompt("real turn");
		await reached.promise;
		if (phase === "idle") {
			release.resolve();
			await turn;
			f.init.mockImplementationOnce(async () => ({ claude_code_version: await init.promise }));
			await vi.advanceTimersByTimeAsync(beatInterval);
			expect(f.beats).toHaveLength(1);
		}
		if (change === "pin") await h.session.prompt("/claude-sdk pin one");
		else if (change === "unpin") {
			const runner = h.session.extensionRunner;
			const select = vi
				.fn()
				.mockResolvedValueOnce("Profiles")
				.mockResolvedValueOnce("two")
				.mockResolvedValueOnce("Unpin this session");
			runner.setUIContext({ ...runner.getUIContext(), select });
			await h.session.prompt("/claude-sdk");
		} else if (change === "claude-sdk model" || change === "model switch") {
			const selected = h.session.model!;
			const level = h.session.thinkingLevel;
			const other = change === "claude-sdk model" ? { ...selected, id: `${selected.id}-other` } : h.getModel();
			await h.session.setModel(other);
			expect(h.session.model?.id).toBe(other.id);
			if (change === "claude-sdk model") expect(h.session.thinkingLevel).toBe(level);
		} else {
			h.session.setThinkingLevel("high");
			expect(h.session.thinkingLevel).toBe("high");
		}
		const saved = readFileSync(recordPath(f.dir, id), "utf8");
		if (change === "pin") expect(record(f.dir, id)).toEqual({ profile: "one", pinned: true });
		if (change === "unpin") expect(record(f.dir, id)).toEqual({ profile: "two", pinned: false });
		release.resolve();
		init.resolve("2.1.327");
		await turn;
		await vi.advanceTimersByTimeAsync(4 * beatInterval);
		expect((await Promise.all(f.beats.map((beat) => beat.prompt))).flat()).toEqual([]);
		expect(f.beats).toHaveLength(1);
		expect(readFileSync(recordPath(f.dir, id), "utf8")).toBe(saved);
	} finally {
		release.resolve();
		init.resolve("2.1.327");
		try {
			await turn;
		} finally {
			h.cleanup();
			vi.useRealTimers();
		}
	}
});

it("AC-35 the second idle session waits until the first beat closes", async () => {
	const gate = createDeferred();
	const a = keepaliveFixture(oneHourUsage, undefined, gate),
		b = keepaliveFixture();
	const ha = await openKeepalive(a),
		hb = await openKeepalive(b);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		await endKeepaliveTurn(ha.h, ha.id);
		await endKeepaliveTurn(hb.h, hb.id);
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(a.beats).toHaveLength(1);
		expect(b.beats).toHaveLength(0);
		gate.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(b.beats).toHaveLength(1);
	} finally {
		gate.resolve();
		ha.h.cleanup();
		hb.h.cleanup();
		vi.useRealTimers();
	}
});

it.each(["five minute", "mixed tier", "off", "disabled before due", "moved", "disposed", "anonymous", "unknown"])(
	"AC-35 AC-45 AC-52 schedules no beat for %s",
	async (scenario) => {
		const f = keepaliveFixture(
			scenario === "five minute" || scenario === "mixed tier"
				? {
						...usage,
						cache_creation: {
							ephemeral_1h_input_tokens: scenario === "mixed tier" ? 3 : 0,
							ephemeral_5m_input_tokens: 3,
						},
					}
				: oneHourUsage,
		);
		const { h, id } = await openKeepalive(f);
		try {
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
			if (scenario === "off") configure(f, { cacheKeepalive: false, profiles: pair });
			await endKeepaliveTurn(h, scenario === "anonymous" ? undefined : scenario === "unknown" ? "inline-child" : id);
			if (scenario === "disabled before due") configure(f, { cacheKeepalive: false, profiles: pair });
			if (scenario === "moved")
				configure(f, { cacheKeepalive: true, profiles: [pair[0], { name: "two", config_dir: "/changed" }] });
			if (scenario === "disposed") h.session.dispose();
			await vi.advanceTimersByTimeAsync(4 * beatInterval);
			expect(f.beats).toHaveLength(0);
		} finally {
			h.cleanup();
			vi.useRealTimers();
		}
	},
);

const keepaliveHeaderCases = ["RLM child session", "parent without depth", "missing header"];
it.each(keepaliveHeaderCases)("AC-35 schedules no beat for %s", async (kind) => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const header = h.session.sessionManager.getHeader();
		if (!header) throw Error("missing header");
		if (kind === "missing header") vi.spyOn(h.session.sessionManager, "getHeader").mockReturnValueOnce(null);
		else if (kind === "parent without depth") {
			header.parentSession = "parent.jsonl";
			delete header.rlmDepth;
		} else header.rlmDepth = 1;
		await endKeepaliveTurn(h, id);
		await vi.advanceTimersByTimeAsync(4 * beatInterval);
		expect(f.beats).toHaveLength(0);
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it.each([
	["agent_start", false],
	["turn_start", false],
	["session_compact", false],
	["session_tree", false],
	["session_shutdown", false],
	["turn_start", true],
	["session_shutdown", true],
] as const)("AC-35 cancels at %s while running=%s", async (event, running) => {
	const gate = createDeferred();
	const f = keepaliveFixture(oneHourUsage, gate);
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		await endKeepaliveTurn(h, id);
		if (running) {
			await vi.advanceTimersByTimeAsync(beatInterval);
			expect(f.beats).toHaveLength(1);
		}
		const runner = h.session.extensionRunner;
		switch (event) {
			case "agent_start":
				await runner.emit({ type: event, continuation: false });
				break;
			case "turn_start":
				await runner.emit({ type: event, turnIndex: 1, timestamp: Date.now() });
				break;
			case "session_compact":
				await runner.emit({
					type: event,
					compactionEntry: {
						type: "compaction",
						id: "compact",
						parentId: null,
						timestamp: "",
						summary: "",
						firstKeptEntryId: "",
						tokensBefore: 0,
					},
					fromExtension: false,
				});
				break;
			case "session_tree":
				await runner.emit({ type: event, newLeafId: null, oldLeafId: null });
				break;
			case "session_shutdown":
				await runner.emit({ type: event, reason: "fork" });
				break;
		}
		if (running) expect(f.beats[0].options.abortController?.signal.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(4 * beatInterval);
		expect(f.beats).toHaveLength(running ? 1 : 0);
	} finally {
		gate.resolve();
		h.cleanup();
		vi.useRealTimers();
	}
});

// Each row owns different config folders, so process-wide cooldowns cannot leak between rows.
const hour = 60 * 60_000;
const day = 24 * hour;
const fallbackNow = 2_000_000_000_000;
function fallbackFixture(generate: Fake, count = 2, keys: Record<string, unknown> = {}) {
	const f = profileFixture(generate);
	const profiles = ["one", "two", "three"].slice(0, count).map((name) => ({ name, config_dir: join(f.dir, name) }));
	configure(f, { profiles, profileFallback: true, ...keys });
	const id = f.dir;
	seedRecord(f.dir, id, "one");
	const names = () => f.folders().map((folder) => profiles.find((p) => p.config_dir === folder)?.name);
	const turn = (sid = id, history = context, mid = model.id) => f.turn(sid, history, mid);
	return { ...f, id, profiles, names, turn };
}
function limitFile(f: { dir: string }, name: string, windows: Record<string, unknown> | string) {
	const dir = join(f.dir, "claude-sdk/limits");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.json`), typeof windows === "string" ? windows : JSON.stringify(windows));
}
function resetIn(ms: number) {
	return (Date.now() + ms) / 1000;
}
function limitDiagnostics(msg: Awaited<ReturnType<ReturnType<typeof profileFixture>["turn"]>>, type: string) {
	return msg.diagnostics?.filter((d) => d.type === type) ?? [];
}

it.each([undefined, false, true, "yes"])("AC-61 rejection with profileFallback=%s", async (profileFallback) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	let reject = true;
	const f = fallbackFixture(
		async function* ({ options }) {
			if (reject && options.env?.CLAUDE_CONFIG_DIR?.endsWith("/one"))
				yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
			else yield* normalTurn();
		},
		2,
		{ profileFallback },
	);
	const msg = await f.turn();
	if (profileFallback === "yes") {
		expect(f.names()).toEqual([]);
		expect(msg.errorMessage).toContain("claude-sdk.json");
		expect(providerStreamFailureDetails(msg)?.kind).toBe("invalid_request");
		return;
	}
	const moved = profileFallback === true;
	expect(f.names()).toEqual(moved ? ["one", "two"] : ["one"]);
	expect(record(f.dir, f.id)).toEqual({ profile: moved ? "two" : "one", pinned: false });
	if (!moved) expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
	else expect(msg.stopReason).toBe("stop");
	reject = false;
	await f.turn("new");
	expect(f.names().at(-1)).toBe(moved ? "two" : "one");
});

it.each([
	"one rejection",
	"two rejections",
	"server error",
	"resume miss",
	"thinking",
	"captured tool",
	"anonymous",
	"unknown",
])("AC-63 fallback on %s", async (mode) => {
	const { history } = await checkpointFixture("one");
	const prompts: SDKUserMessage[][] = [];
	const closed: string[] = [];
	let starts = 0;
	const f = fallbackFixture(async function* ({ options, prompt }) {
		const profile = options.env?.CLAUDE_CONFIG_DIR?.split("/").at(-1) ?? "missing";
		starts++;
		try {
			prompts.push(await collectPrompt(prompt));
			if (profile === "one" && mode === "resume miss" && options.resume)
				throw Error("No conversation found with session ID missing");
			if (profile === "one" || (profile === "two" && mode === "two rejections")) {
				if (mode === "thinking")
					yield raw("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "partial" } });
				if (mode === "captured tool")
					await options.hooks?.PreToolUse?.[0].hooks[0](
						{
							hook_event_name: "PreToolUse",
							tool_name: `mcp__prime__${tools[0].name}`,
							tool_input: {},
						} as HookInput,
						"call",
						{ signal: new AbortController().signal },
					);
				yield rejected();
				return;
			}
			if (mode === "server error") throw Error("server failed");
			yield* normalTurn();
		} finally {
			closed.push(profile);
		}
	}, 3);
	const sid = mode === "anonymous" ? undefined : mode === "unknown" ? "unknown/child" : f.id;
	const msg = await f.provider.streamSimple(model, history, { sessionId: sid }).result();
	const after = mode === "thinking" || mode === "captured tool";
	const expected = after
		? ["one"]
		: mode === "two rejections"
			? ["one", "two", "three"]
			: mode === "resume miss"
				? ["one", "one", "two"]
				: ["one", "two"];
	expect(f.names()).toEqual(expected);
	expect(starts).toBe(expected.length);
	expect(closed).toEqual(expected);
	if (mode === "server error") expect(msg.errorMessage).toBe("server failed");
	else if (after) {
		expect(msg.errorMessage).toBe("Claude usage limit reached on this profile.");
		expect(providerStreamFailureDetails(msg)?.retryAfterMs).toBeUndefined();
	} else {
		expect(msg.stopReason).toBe("stop");
		expect(f.query.mock.calls.at(-1)?.[0].options.resume).toBeUndefined();
		expect(JSON.stringify(prompts.at(-1))).toContain("Hello");
	}
	if (sid) expect(record(f.dir, sid)).toEqual({ profile: expected.at(-1), pinned: false });
	else expect(existsSync(recordPath(f.dir, "undefined"))).toBe(false);
});

it("FR-33 recovers an empty turn on the moved profile", async () => {
	let attempts = 0;
	const f = fallbackFixture(
		async function* () {
			switch (++attempts) {
				case 1:
					yield rejected();
					break;
				case 2:
					yield { ...result(), session_id: sourceSession };
					break;
				default:
					yield* normalTurn();
			}
		},
		2,
		{ emptyTurnRecovery: true },
	);
	const msg = await f.turn();
	expect(f.names()).toEqual(["one", "two", "two"]);
	expect(f.query.mock.calls.map(([args]) => args.options.resume)).toEqual([undefined, undefined, sourceSession]);
	expect(msg.stopReason).toBe("stop");
});

it.each([hour * 3, undefined])(
	"AC-64 after-output note is consumed on only the same session, reset %s",
	async (reset) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(fallbackNow);
		let fail = true;
		const f = fallbackFixture(async function* () {
			if (fail) {
				yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
				yield rejected({
					rateLimitType: "five_hour",
					...(reset === undefined ? {} : { resetsAt: resetIn(reset) }),
				});
			} else yield* normalTurn();
		});
		const before = readFileSync(recordPath(f.dir, f.id), "utf8");
		const msg = await f.turn();
		expect(f.names()).toEqual(["one"]);
		expect(msg.errorMessage).toBe("Claude usage limit reached on this profile.");
		expect(providerStreamFailureDetails(msg)).toMatchObject({ kind: "rate_limit" });
		expect(providerStreamFailureDetails(msg)?.retryAfterMs).toBeUndefined();
		expect(limitDiagnostics(msg, "claude_sdk_profile_limited")).toHaveLength(1);
		expect(readFileSync(recordPath(f.dir, f.id), "utf8")).toBe(before);
		fail = false;
		seedRecord(f.dir, "other", "one");
		await f.turn("other");
		await f.turn();
		expect(f.names()).toEqual(["one", reset ? "two" : "one", "two"]);
		expect(record(f.dir, f.id).profile).toBe("two");
		vi.setSystemTime(fallbackNow + day);
		seedRecord(f.dir, f.id, "one");
		await f.turn();
		expect(f.names().at(-1)).toBe("one");
	},
);

it.each(["off", "pin"])("AC-64 consumes the after-output note while %s", async (mode) => {
	let fail = true;
	const f = fallbackFixture(async function* () {
		if (fail) {
			yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
			yield rejected();
		} else yield* normalTurn();
	});
	expect((await f.turn()).errorMessage).toBe("Claude usage limit reached on this profile.");
	fail = false;
	if (mode === "pin") seedRecord(f.dir, f.id, "one", true);
	else configure(f, { profiles: f.profiles, profileFallback: false });
	await f.turn();
	seedRecord(f.dir, f.id, "one");
	configure(f, { profiles: f.profiles, profileFallback: true });
	await f.turn();
	expect(f.names()).toEqual(["one", "one", "one"]);
});

it.each(["pin", "off"])("AC-64 retains the profile rejection when changed to %s after output", async (mode) => {
	let fail = true;
	const f = fallbackFixture(async function* () {
		if (fail) {
			yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
			if (mode === "pin") seedRecord(f.dir, f.id, "one", true);
			else configure(f, { profiles: f.profiles, profileFallback: false });
			yield rejected();
		} else yield* normalTurn();
	});
	const msg = await f.turn();
	expect(f.names()).toEqual(["one"]);
	expect(msg.errorMessage).toBe("Claude rate limit reached for profile one.");
	expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
	fail = false;
	seedRecord(f.dir, f.id, "one");
	configure(f, { profiles: f.profiles, profileFallback: true });
	expect((await f.turn()).stopReason).toBe("stop");
	expect(f.names()).toEqual(["one", "one"]);
});

it.each([
	[3 * hour, hour, "five_hour"],
	[10 * day, 9 * day, "seven_day"],
	[undefined, undefined, undefined],
] as const)("AC-66 exhaustion returns earliest uncapped reset %s %s", async (one, two, type) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	const f = fallbackFixture(async function* ({ options }) {
		const delay = options.env?.CLAUDE_CONFIG_DIR?.endsWith("/one") ? one : two;
		yield rejected({ rateLimitType: type, resetsAt: delay === undefined ? undefined : resetIn(delay) });
	});
	const msg = await f.turn();
	expect(f.names()).toEqual(["one", "two"]);
	expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
	expect(providerStreamFailureDetails(msg)?.retryAfterMs).toBe(two);
	if (two) {
		expect(msg.errorMessage).toContain("one");
		expect(msg.errorMessage).toContain("two");
		expect(msg.errorMessage).toContain(new Date(fallbackNow + two).toISOString());
	} else {
		expect(msg.errorMessage).toBe("Claude usage limit reached.");
		expect(JSON.stringify(limitDiagnostics(msg, "claude_sdk_profile_limited"))).toContain("one");
		expect(JSON.stringify(limitDiagnostics(msg, "claude_sdk_profile_limited"))).toContain("two");
	}
	expect(record(f.dir, f.id).profile).toBe("two");
	if (two) {
		const second = await f.turn();
		expect(f.names()).toEqual(["one", "two", "two"]);
		expect(providerStreamFailureDetails(second)?.retryAfterMs).toBe(two);
	}
});

it.each(["changed folder", "changed folder with note", "enabled fallback"])(
	"AC-67 handles %s while a call waits for a query slot",
	async (mode) => {
		const gate = createDeferred();
		const started = createDeferred();
		const enabled = mode !== "enabled fallback";
		const withNote = mode === "changed folder with note";
		let notePending = withNote;
		let starts = 0;
		const f = fallbackFixture(
			async function* () {
				if (notePending) {
					notePending = false;
					yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
					yield rejected();
					return;
				}
				const attempt = ++starts;
				if (attempt === 1) {
					started.resolve();
					await gate.promise;
				}
				if (attempt === 2 && !enabled) yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
				else yield* normalTurn();
			},
			enabled && !withNote ? 1 : 2,
			{ profileFallback: enabled, maxConcurrentQueries: 1 },
		);
		if (withNote) expect((await f.turn()).errorMessage).toBe("Claude usage limit reached on this profile.");
		const first = f.turn("slot holder");
		let queued: ReturnType<typeof f.turn> | undefined;
		const newFolder = join(f.dir, "updated");
		try {
			expect(await Promise.race([started.promise.then(() => "started"), first.then(() => "finished")])).toBe(
				"started",
			);
			queued = f.turn();
			if (!enabled)
				limitFile(f, "one", {
					five_hour: {
						status: "allowed",
						rateLimitType: "five_hour",
						isUsingOverage: true,
						seenAt: Date.now(),
					},
				});
			configure(f, {
				profiles: enabled ? [{ name: "one", config_dir: newFolder }] : f.profiles,
				profileFallback: true,
				maxConcurrentQueries: 1,
			});
		} finally {
			gate.resolve();
			await Promise.all([first, queued]);
		}
		const msg = await queued;
		if (enabled) {
			expect(f.folders()).toEqual([
				...(withNote ? [f.profiles[0].config_dir] : []),
				f.profiles[0].config_dir,
				newFolder,
			]);
			expect(msg.stopReason).toBe("stop");
		} else {
			expect(f.names()).toEqual(["one", "one"]);
			expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
			limitFile(f, "one", {});
			expect((await f.turn()).stopReason).toBe("stop");
			expect(f.names()).toEqual(["one", "one", "one"]);
		}
	},
);

it("FR-56 caps recovery after profiles change twice during a queued call", async () => {
	const gate = createDeferred();
	const started = createDeferred();
	let starts = 0;
	const f = fallbackFixture(
		async function* () {
			switch (++starts) {
				case 1:
					started.resolve();
					await gate.promise;
					yield* normalTurn();
					break;
				case 2:
					configure(f, {
						profiles: f.profiles,
						profileFallback: true,
						maxConcurrentQueries: 1,
						emptyTurnRecovery: true,
					});
					yield rejected();
					break;
				case 3:
					yield { ...result(), session_id: sourceSession };
					break;
				default:
					yield* normalTurn();
			}
		},
		1,
		{ maxConcurrentQueries: 1, emptyTurnRecovery: true },
	);
	const first = f.turn("slot holder");
	let queued: ReturnType<typeof f.turn> | undefined;
	const replacement = join(f.dir, "replacement");
	try {
		expect(await Promise.race([started.promise.then(() => "started"), first.then(() => "finished")])).toBe("started");
		queued = f.turn();
		configure(f, {
			profiles: [
				{ name: "replacement", config_dir: replacement },
				{ name: "spare", config_dir: join(f.dir, "spare") },
			],
			profileFallback: true,
			maxConcurrentQueries: 1,
			emptyTurnRecovery: true,
		});
	} finally {
		gate.resolve();
		await Promise.all([first, queued]);
	}
	const msg = await queued;
	expect(f.folders()).toEqual([f.profiles[0].config_dir, replacement, f.profiles[0].config_dir]);
	expect(msg?.errorMessage).toBe("Claude usage limit reached.");
	expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
	expect(providerStreamFailureDetails(msg)?.retryAfterMs).toBeUndefined();
	expect(record(f.dir, f.id)).toEqual({ profile: "one", pinned: false });
});

it.each(["off", "pin", "remove", "previous assignment"])("AC-67 rereads %s during a rejection", async (mode) => {
	let n = 0;
	const f = fallbackFixture(async function* ({ options }) {
		const name = options.env?.CLAUDE_CONFIG_DIR?.split("/").at(-1);
		if (++n === 1) {
			if (mode === "off") configure(f, { profiles: f.profiles, profileFallback: false });
			if (mode === "pin") seedRecord(f.dir, f.id, "three", true);
			if (mode === "remove") configure(f, { profiles: [f.profiles[0], f.profiles[2]], profileFallback: true });
			yield rejected();
		} else if (mode === "previous assignment" && name === "two") {
			seedRecord(f.dir, f.id, "one");
			yield rejected();
		} else yield* normalTurn();
	}, 3);
	const msg = await f.turn();
	const expected =
		mode === "off" || mode === "pin" ? ["one"] : mode === "remove" ? ["one", "three"] : ["one", "two", "three"];
	expect(f.names()).toEqual(expected);
	expect(record(f.dir, f.id).profile).toBe(mode === "pin" ? "three" : expected.at(-1));
	if (mode === "off" || mode === "pin") expect(msg.errorMessage).toContain("one");
	else expect(msg.stopReason).toBe("stop");
});

it.each([
	{ label: "five hour", rateLimitType: "five_hour", age: 0, reset: hour, expected: "two" },
	{ label: "absent type", age: 0, reset: hour, expected: "two" },
	{ label: "overage", rateLimitType: "overage", age: 0, reset: hour, expected: "two" },
	{ label: "model", rateLimitType: "seven_day_opus", age: 0, reset: hour, expected: "one" },
	{ label: "included", rateLimitType: "seven_day_overage_included", age: 0, reset: hour, expected: "one" },
	{ label: "old reset", rateLimitType: "five_hour", age: 0, reset: -hour, expected: "one" },
	{ label: "61 minutes", age: 61 * 60_000, expected: "one" },
	{ label: "60 minutes", age: hour, expected: "two" },
	{ label: "59 minutes", age: 59 * 60_000, expected: "two" },
	{ label: "status only", age: 0, statusOnly: true, expected: "one" },
	{ label: "newer false", age: 2000, newerFalse: true, expected: "one" },
	{ label: "unreadable", age: 0, unreadable: true, expected: "one" },
] as const)("AC-70 next-call overage evidence $label", async (row) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	const f = fallbackFixture(async function* () {
		yield* normalTurn();
	});
	const windows: Record<string, unknown> = {
		notTheType: {
			status: "allowed",
			rateLimitType: "rateLimitType" in row ? row.rateLimitType : undefined,
			seenAt: Date.now() - row.age,
			...("reset" in row && row.reset !== undefined ? { resetsAt: resetIn(row.reset) } : {}),
			...("statusOnly" in row ? { overageStatus: "allowed" } : { isUsingOverage: true }),
		},
	};
	if ("newerFalse" in row)
		windows.latest = { status: "allowed", rateLimitType: "five_hour", isUsingOverage: false, seenAt: Date.now() };
	limitFile(f, "one", "unreadable" in row ? "{bad" : windows);
	const msg = await f.turn();
	await f.turn("new");
	expect(f.names()).toEqual([row.expected, row.expected]);
	expect(record(f.dir, f.id).profile).toBe(row.expected);
	expect(msg.stopReason).toBe("stop");
	if ("unreadable" in row) expect(limitDiagnostics(msg, "claude_sdk_limits_error")).toHaveLength(1);
	else if (row.expected === "two") expect(limitDiagnostics(msg, "claude_sdk_profile_fallback")).toHaveLength(1);
});

it.each([undefined, false, true, "pinned", "both"] as const)(
	"AC-71 AC-72 overage without available unpaid move: %s",
	async (mode) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(fallbackNow);
		const f = fallbackFixture(
			async function* () {
				yield* normalTurn();
			},
			2,
			{ profileFallback: mode === "pinned" || mode === "both" ? true : mode },
		);
		const evidence = {
			five_hour: {
				status: "allowed",
				rateLimitType: "five_hour",
				isUsingOverage: true,
				seenAt: Date.now(),
				resetsAt: resetIn(hour),
			},
		};
		limitFile(f, "one", evidence);
		if (mode === "both") limitFile(f, "two", evidence);
		if (mode === "pinned") seedRecord(f.dir, f.id, "one", true);
		await f.turn();
		const chosen = mode === true ? "two" : "one";
		expect(f.names()).toEqual([chosen]);
		expect(record(f.dir, f.id)).toEqual({ profile: chosen, pinned: mode === "pinned" });
	},
);

it.each(["only limit", "login", "update"])("AC-63 startup drain %s", async (mode) => {
	let starts = 0;
	const prompts: SDKUserMessage[][] = [];
	const f = fixture(
		async function* ({ prompt }) {
			prompts.push(await collectPrompt(prompt));
			if (starts === 1) {
				yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
				if (mode === "login") yield { type: "assistant", error: "authentication_failed", message: { content: [] } };
				if (mode === "update")
					yield {
						type: "result",
						subtype: "error_during_execution",
						errors: [
							"Claude Code 2.1.198 does not support this model; version 2.1.251 or newer is required. Run 'claude update'",
						],
					};
				return;
			}
			yield* normalTurn();
		},
		async () => {
			if (++starts === 1) throw Error("startup rejected");
			return { claude_code_version: "2.1.327" };
		},
	);
	const profiles = ["one", "two"].map((name) => ({ name, config_dir: join(f.dir, name) }));
	configure(f, { profiles, profileFallback: true });
	const msg = await f.provider.streamSimple(model, context, { sessionId: f.dir }).result();
	expect(prompts[0]).toEqual([]);
	expect(starts).toBe(mode === "only limit" ? 2 : 1);
	expect(record(f.dir, f.dir).profile).toBe(mode === "only limit" ? "two" : "one");
	if (mode === "only limit") expect(msg.stopReason).toBe("stop");
	else {
		expect(providerStreamFailureDetails(msg)?.kind).toBe(mode === "login" ? "permission" : "invalid_request");
		await f.provider.streamSimple(model, context, { sessionId: "new" }).result();
		expect(record(f.dir, "new").profile).toBe("one");
	}
});

it("AC-62 cooldown moves stored sessions, but expiration does not move them back", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	let fail = true;
	const f = fallbackFixture(async function* ({ options }) {
		if (fail && options.env?.CLAUDE_CONFIG_DIR?.endsWith("/one"))
			yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(2 * hour) });
		else yield* normalTurn();
	}, 3);
	await f.turn();
	fail = false;
	seedRecord(f.dir, "stored", "one");
	seedRecord(f.dir, "removed", "gone");
	await f.turn("new");
	const moved = await f.turn("stored");
	const removed = await f.turn("removed");
	expect(f.names()).toEqual(["one", "two", "two", "two", "two"]);
	expect(limitDiagnostics(moved, "claude_sdk_profile_fallback")).toHaveLength(1);
	expect(limitDiagnostics(removed, "claude_sdk_profile_removed")).toHaveLength(1);
	vi.setSystemTime(fallbackNow + 2 * hour - 1);
	await f.turn("still cooling");
	expect(f.names().at(-1)).toBe("two");
	vi.setSystemTime(fallbackNow + 2 * hour);
	await f.turn("stored");
	await f.turn("fresh");
	expect(f.names().slice(-2)).toEqual(["two", "one"]);
	configure(f, { profiles: f.profiles, profileFallback: true, active: "three" });
	await f.turn("active");
	expect(f.names().at(-1)).toBe("three");
});

it.each(["reset", "no reset", "recovery"])("AC-64 late rejection without a destination: %s", async (mode) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	let attempts = 0;
	const f = fallbackFixture(
		async function* ({ options }) {
			if (++attempts > (mode === "recovery" ? 2 : 1)) throw Error("Unexpected replay after rejection");
			if (mode === "recovery" && !options.resume) {
				yield { ...result(), session_id: sourceSession };
				return;
			}
			if (mode !== "recovery")
				yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
			yield rejected({
				rateLimitType: "five_hour",
				...(mode === "no reset" ? {} : { resetsAt: resetIn(3 * hour) }),
			});
		},
		mode === "recovery" ? 2 : 1,
		{ emptyTurnRecovery: mode === "recovery" },
	);
	const msg = mode === "recovery" ? await f.turn() : await f.provider.streamSimple(model, context).result();
	expect(f.names()).toEqual(mode === "recovery" ? ["one", "one"] : ["one"]);
	if (mode === "recovery") {
		expect(msg.errorMessage).toBe("Claude usage limit reached on this profile.");
		expect(providerStreamFailureDetails(msg)?.retryAfterMs).toBeUndefined();
	} else if (mode === "no reset") {
		expect(msg.errorMessage).toBe("Claude usage limit reached.");
		expect(providerStreamFailureDetails(msg)?.retryAfterMs).toBeUndefined();
	} else expect(providerStreamFailureDetails(msg)?.retryAfterMs).toBe(3 * hour);
});

it("AC-70 the turn reporting paid overage finishes on its profile and the next call moves", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	let report = true;
	const f = fallbackFixture(async function* () {
		if (report) yield rejected({ rateLimitType: "five_hour", isUsingOverage: true, resetsAt: resetIn(hour) });
		yield* normalTurn();
	});
	const msg = await f.turn();
	expect(msg.stopReason).toBe("stop");
	expect(f.names()).toEqual(["one"]);
	expect(record(f.dir, f.id).profile).toBe("one");
	report = false;
	const moved = await f.turn();
	await f.turn("new");
	expect(f.names()).toEqual(["one", "two", "two"]);
	expect(JSON.stringify(limitDiagnostics(moved, "claude_sdk_profile_fallback"))).toContain("overage");
	vi.setSystemTime(fallbackNow + hour);
	await f.turn();
	await f.turn("fresh");
	expect(f.names().slice(-2)).toEqual(["two", "one"]);
});

it.each([
	"after output reset",
	"after output no reset",
	"three calls",
	"retry off",
	"one remaining",
	"two before output",
	"overage destination",
])("AC-64 AC-66 AgentSession native retry: %s", async (mode) => {
	let starts = 0;
	const f = fallbackFixture(
		async function* () {
			const n = ++starts;
			if (mode === "two before output" && n <= 2) {
				yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn((n === 1 ? 90 : 60) * 1000) });
				return;
			}
			if (n === 1 || (mode === "three calls" && n === 2)) {
				yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial reply" } });
				yield rejected({
					rateLimitType: "five_hour",
					resetsAt:
						mode === "after output reset"
							? resetIn(3 * hour)
							: mode === "one remaining"
								? resetIn(60_000)
								: undefined,
				});
				return;
			}
			yield* normalTurn();
		},
		mode === "one remaining" ? 1 : 2,
	);
	const h = await createHarness({
		persistSession: true,
		settings: mode === "retry off" ? { retry: { enabled: false } } : {},
		extensionFactories: [f.provider.extension],
	});
	try {
		const s = h.session;
		s.agent.sessionId = s.sessionId;
		await s.bindExtensions({});
		await s.setModel(s.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!);
		seedRecord(f.dir, s.sessionId, "one");
		const notify = vi.fn();
		s.extensionRunner.setUIContext({ ...s.extensionRunner.getUIContext(), notify });
		const original = f.provider.streamSimple;
		const queriesAtCall: number[] = [];
		const partialInRetry: boolean[] = [];
		vi.spyOn(f.provider, "streamSimple").mockImplementation((...args) => {
			queriesAtCall.push(f.query.mock.calls.length);
			partialInRetry.push(JSON.stringify(args[1].messages).includes("partial reply"));
			return original(...args);
		});
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(fallbackNow);
		if (mode === "overage destination")
			limitFile(f, "two", {
				five_hour: { rateLimitType: "five_hour", status: "allowed", seenAt: Date.now(), isUsingOverage: true },
			});
		const retryEvents: number[] = [];
		let ready = createDeferred<void>();
		const unsub = s.subscribe((e) => {
			if (e.type === "auto_retry_start") {
				retryEvents.push(e.delayMs);
				ready.resolve();
			}
		});
		try {
			const prompting = s.prompt("question");
			if (mode !== "retry off") {
				await Promise.race([
					ready.promise,
					prompting.then(() => {
						throw Error("no usage retry scheduled");
					}),
				]);
				const first = retryEvents[0];
				expect(first).toBeDefined();
				if (mode === "one remaining" || mode === "two before output") expect(first).toBe(60_000);
				else expect(first).toBeLessThan(2000);
				ready = createDeferred<void>();
				await vi.advanceTimersByTimeAsync(first + 1);
				if (mode === "three calls") {
					await ready.promise;
					await vi.advanceTimersByTimeAsync(retryEvents[1] + 1);
				}
			}
			await prompting;
			if (mode === "retry off") {
				expect(f.names()).toEqual(["one"]);
				await s.prompt("next question");
				expect(f.names()).toEqual(["one", "two"]);
			} else if (mode === "one remaining") expect(f.names()).toEqual(["one", "one"]);
			else if (mode === "two before output") expect(queriesAtCall).toEqual([0, 2]);
			else {
				expect(f.names()).toEqual(mode === "three calls" ? ["one", "two", "one"] : ["one", "two"]);
				expect(queriesAtCall).toEqual(mode === "three calls" ? [0, 1, 2] : [0, 1]);
				expect(partialInRetry).toEqual(queriesAtCall.map(() => false));
				expect(readFileSync(s.sessionManager.getSessionFile()!, "utf8")).toContain("partial reply");
				expect(notify).toHaveBeenCalledTimes(mode === "three calls" ? 2 : 1);
			}
		} finally {
			unsub();
		}
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it.each([true, false])("AC-72 keepalive only skips paid overage with fallback=%s", async (profileFallback) => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(fallbackNow);
		configure(f, { profiles: pair, cacheKeepalive: true, profileFallback });
		await endKeepaliveTurn(h, id);
		limitFile(f, "two", {
			five_hour: {
				status: "allowed",
				rateLimitType: "five_hour",
				seenAt: Date.now(),
				isUsingOverage: true,
				resetsAt: resetIn(2 * hour),
			},
		});
		const before = record(f.dir, id);
		await vi.advanceTimersByTimeAsync(beatInterval);
		if (profileFallback) expect(f.beats).toHaveLength(0);
		else {
			expect(f.beats).toHaveLength(1);
			expect(await f.beats[0].prompt).toHaveLength(1);
		}
		expect(record(f.dir, id)).toEqual(before);
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it.each(["warning", "SDK error", "overage", "pinned", "unreadable"])(
	"AC-65 AC-67 rejection boundary %s",
	async (mode) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(fallbackNow);
		let fail = true;
		const f = fallbackFixture(async function* ({ options }) {
			if (fail && options.env?.CLAUDE_CONFIG_DIR?.endsWith("/one")) {
				if (mode === "SDK error") {
					yield {
						type: "assistant",
						error: "rate_limit",
						message: { content: [{ type: "text", text: "SDK rejection" }] },
					};
					return;
				}
				yield rejected({
					rateLimitType: "seven_day_opus",
					status: mode === "warning" ? "allowed_warning" : "rejected",
					isUsingOverage: mode === "overage",
					resetsAt: mode === "unreadable" ? undefined : resetIn(day),
				});
				if (mode === "pinned" || mode === "unreadable") return;
			}
			yield* normalTurn();
		});
		if (mode === "pinned") seedRecord(f.dir, f.id, "one", true);
		if (mode === "unreadable") limitFile(f, "one", "{broken");
		const msg = await f.turn(f.id, context, "claude-opus");
		expect(f.names()).toEqual(mode === "unreadable" ? ["one", "two"] : ["one"]);
		if (mode === "unreadable") expect(limitDiagnostics(msg, "claude_sdk_limits_error")).toHaveLength(1);
		if (mode === "pinned") expect(providerStreamFailureDetails(msg)?.kind).toBe("rate_limit");
		if (mode === "SDK error") expect(msg.errorMessage).toBe("SDK rejection");
		fail = false;
		await f.turn("new", context, "claude-opus");
		expect(f.names().at(-1)).toBe("one");
	},
);

it.each(["compaction", "branch", "known", "unknown", "anonymous"])(
	"AC-68 moves in %s and notifies only the calling session",
	async (mode) => {
		let failing = false;
		const prompts: SDKUserMessage[][] = [];
		const f = fallbackFixture(async function* ({ prompt, options }) {
			prompts.push(await collectPrompt(prompt));
			if (failing && options.env?.CLAUDE_CONFIG_DIR?.endsWith("/one")) {
				yield rejected();
				return;
			}
			yield* normalTurn();
		});
		const h = await createHarness({
			persistSession: true,
			settings: { compaction: { keepRecentTokens: 3 } },
			extensionFactories: [f.provider.extension],
		});
		try {
			const s = h.session;
			const id = s.sessionId;
			s.agent.sessionId = id;
			await s.bindExtensions({});
			await s.setModel(s.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!);
			seedRecord(f.dir, id, "one");
			const notify = vi.fn();
			s.extensionRunner.setUIContext({ ...s.extensionRunner.getUIContext(), notify });
			if (mode === "compaction" || mode === "branch") {
				await s.prompt("first");
				await s.prompt("second");
				await s.prompt("third");
			}
			const before = f.names().length;
			failing = true;
			if (mode === "compaction") await s.compact();
			else if (mode === "branch") {
				const [root] = s.sessionManager.getTree();
				const answer = await s.navigateTree(root.entry.id, { summarize: true });
				expect(answer.summaryEntry?.summary).toContain("yes");
			} else {
				const msg = await getApiProvider(model.api)!
					.streamSimple(
						model,
						context,
						mode === "anonymous" ? undefined : { sessionId: mode === "unknown" ? "unknown/child" : id },
					)
					.result();
				expect(msg.stopReason).toBe("stop");
				expect(limitDiagnostics(msg, "claude_sdk_profile_fallback")).toHaveLength(1);
			}
			expect(f.names().slice(before)).toEqual(["one", "two"]);
			expect(f.query.mock.calls[before + 1][0].options.resume).toBeUndefined();
			expect(prompts[before + 1]).toHaveLength(1);
			expect(notify).toHaveBeenCalledTimes(mode === "anonymous" || mode === "unknown" ? 0 : 1);
			expect(record(f.dir, id).profile).toBe(mode === "anonymous" || mode === "unknown" ? "one" : "two");
			if (mode === "unknown") expect(record(f.dir, "unknown/child").profile).toBe("two");
		} finally {
			h.cleanup();
		}
	},
);

it("AC-68 an idle beat sends no prompt while a different session has cooled its profile", async () => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(fallbackNow);
		const profiles = pair.map((p) => ({ ...p, config_dir: join(f.dir, p.name) }));
		configure(f, { profiles, cacheKeepalive: true, profileFallback: true });
		await endKeepaliveTurn(h, id);
		const g = new ClaudeSdkProvider(f.dir, ({ options }) =>
			Object.assign(
				(async function* () {
					if (options.env?.CLAUDE_CONFIG_DIR === profiles[1].config_dir)
						yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(2 * hour) });
					else yield* normalTurn();
				})() as AsyncIterable<SDKMessage>,
				{ initializationResult: async () => ({ claude_code_version: "2.1.327" }) },
			),
		);
		seedRecord(f.dir, "cooling", "two");
		await g.streamSimple(model, context, { sessionId: "cooling" }).result();
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(f.beats).toHaveLength(0);
		expect(record(f.dir, id)).toEqual({ profile: "two", pinned: true });
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it("AC-66 a note whose alternatives become exhausted starts no query", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	let phase = 0;
	const f = fallbackFixture(async function* () {
		if (phase === 0) {
			yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
			yield rejected();
			return;
		}
		if (phase === 1) {
			yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
			return;
		}
		yield* normalTurn();
	});
	expect((await f.turn()).errorMessage).toBe("Claude usage limit reached on this profile.");
	phase = 1;
	seedRecord(f.dir, "cooler", "two");
	await f.turn("cooler");
	phase = 2;
	const before = f.names().length;
	const msg = await f.turn();
	expect(f.names()).toHaveLength(before);
	expect(providerStreamFailureDetails(msg)?.retryAfterMs).toBe(hour);
	expect(record(f.dir, f.id).profile).toBe("one");
});

it.each(["both cooling", "unpaid cooling", "paid last resorts"])("AC-62 AC-71 fallback order with %s", async (mode) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	let failing = true;
	const f = fallbackFixture(
		async function* ({ options }) {
			const name = options.env?.CLAUDE_CONFIG_DIR?.split("/").at(-1);
			if (
				failing &&
				(mode === "both cooling" ||
					(mode === "unpaid cooling" && name === "two") ||
					(mode === "paid last resorts" && name === "three"))
			) {
				yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
				return;
			}
			yield* normalTurn();
		},
		mode === "paid last resorts" ? 3 : 2,
	);
	const evidence = {
		five_hour: {
			rateLimitType: "five_hour",
			status: "allowed",
			seenAt: Date.now(),
			isUsingOverage: true,
			resetsAt: resetIn(hour),
		},
	};
	if (mode !== "both cooling") limitFile(f, "one", evidence);
	if (mode === "paid last resorts") limitFile(f, "two", evidence);
	if (mode === "unpaid cooling") seedRecord(f.dir, f.id, "two");
	await f.turn(mode === "paid last resorts" ? "new" : f.id);
	failing = false;
	if (mode === "paid last resorts") {
		expect(f.names()).toEqual(["three", "one"]);
		expect(record(f.dir, "new").profile).toBe("one");
		return;
	}
	seedRecord(f.dir, "stored", "two");
	seedRecord(f.dir, "removed", "gone");
	if (mode === "unpaid cooling") seedRecord(f.dir, "stored", "one");
	await f.turn("stored");
	await f.turn("new");
	await f.turn("removed");
	expect(f.names().slice(-3)).toEqual(mode === "both cooling" ? ["two", "one", "one"] : ["one", "one", "one"]);
});

it("AC-61 invalid profileFallback registers unavailable after reload", async () => {
	clearProviderEnv();
	const dir = mkdtempSync(join(getAgentDir(), "reload-fallback-"));
	const path = join(dir, "fixture");
	writeFileSync(path, "fixture", { mode: 0o700 });
	const f = { dir, path };
	configure(f, { profiles: pair, profileFallback: true });
	const services = await createAgentSessionServices({
		cwd: dir,
		agentDir: dir,
		authStorage: AuthStorage.inMemory(),
		telemetryDisabled: true,
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(dir),
		telemetryDisabled: true,
	});
	try {
		expect(session.modelRegistry.getAvailable().some((m) => m.provider === "claude-sdk")).toBe(true);
		configure(f, { profiles: pair, profileFallback: "yes" });
		await session.reload();
		expect(session.modelRegistry.getAll().some((m) => m.provider === "claude-sdk")).toBe(true);
		expect(session.modelRegistry.getAvailable().some((m) => m.provider === "claude-sdk")).toBe(false);
		expect(session.modelRegistry.getProviderMissingAuthMessage("claude-sdk")).toContain(
			"expected a boolean profileFallback",
		);
	} finally {
		session.dispose();
		await session.modelRegistry.waitForPendingModelRefreshes(2_000);
	}
});

it.each(["cooldown at call start", "rejection in this call"])(
	"AC-62 AC-63 reuses profile-two checkpoint after %s",
	async (mode) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(fallbackNow);
		const { history } = await checkpointFixture("one");
		let failing = true;
		const prompts: SDKUserMessage[][] = [];
		const f = fallbackFixture(async function* ({ options, prompt }) {
			prompts.push(await collectPrompt(prompt));
			if (failing && options.env?.CLAUDE_CONFIG_DIR?.endsWith("/one")) {
				yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
				return;
			}
			yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "answer" } });
			yield raw("content_block_stop", { index: 0 });
			yield { type: "assistant", session_id: forkedSession, uuid: checkpointAt, message: { model: model.id } };
			yield { ...result(), session_id: forkedSession };
		});
		if (mode === "cooldown at call start") {
			await f.turn("cooler");
			failing = false;
		}
		const before = f.names().length;
		const moved = await f.turn(f.id, history);
		const offset = mode === "rejection in this call" ? 1 : 0;
		expect(f.names().slice(before)).toEqual(offset ? ["one", "two"] : ["two"]);
		expect(f.query.mock.calls[before + offset][0].options.resume).toBeUndefined();
		expect(JSON.stringify(prompts[before + offset])).toContain("Hello");
		expect(moved.responseId).toMatch(/\.two$/);
		expect(record(f.dir, f.id).profile).toBe("two");
		failing = false;
		if (mode === "cooldown at call start") vi.setSystemTime(fallbackNow + hour);
		const next: Context = {
			...history,
			messages: [...history.messages, moved, { role: "user", content: "next", timestamp: Date.now() }],
		};
		const reply = await f.turn(f.id, next);
		expect(reply.stopReason).toBe("stop");
		expect(f.names().at(-1)).toBe("two");
		expect(f.query.mock.calls.at(-1)?.[0].options).toMatchObject({
			resume: forkedSession,
			resumeSessionAt: checkpointAt,
		});
		expect(JSON.stringify(prompts.at(-1))).toContain("next");
		expect(JSON.stringify(prompts.at(-1))).not.toContain("Hello");
	},
);

it("AC-64 iii native backup-model retry leaves the rejecting profile stored", async () => {
	const f = fallbackFixture(async function* () {
		yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
		yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(3 * hour) });
	});
	const h = await createHarness({
		models: [{ id: "primary" }, { id: "backup" }],
		settings: { providerBackupModel: "faux/backup" },
		extensionFactories: [f.provider.extension],
	});
	try {
		const s = h.session;
		s.agent.sessionId = s.sessionId;
		await s.bindExtensions({});
		await s.setModel(s.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!);
		seedRecord(f.dir, s.sessionId, "one");
		h.setResponses([fauxAssistantMessage("backup answer")]);
		await s.prompt("question");
		expect(f.names()).toEqual(["one"]);
		expect(record(f.dir, s.sessionId)).toEqual({ profile: "one", pinned: false });
		expect(h.eventsOfType("auto_retry_start")).toEqual([
			expect.objectContaining({ reason: "backup", backupModel: "faux/backup" }),
		]);
		expect(s.messages.filter((m) => m.role === "assistant").at(-1)).toMatchObject({
			model: "backup",
			provider: "faux",
		});
	} finally {
		h.cleanup();
	}
});

it.each(["mixed moves", "time-like after output", "time-like both before output"])(
	"AC-64 iv vi native usage retry: %s",
	async (mode) => {
		let starts = 0;
		const f = fallbackFixture(
			async function* () {
				const n = ++starts;
				if (mode === "mixed moves" && (n === 1 || n === 3)) {
					yield rejected();
					return;
				}
				if (mode === "time-like both before output" && n <= 2) {
					yield rejected();
					return;
				}
				if (mode === "mixed moves" ? n === 2 : mode === "time-like after output" && n === 1) {
					yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
					yield rejected();
					return;
				}
				yield* normalTurn();
			},
			mode === "mixed moves" ? 3 : 2,
		);
		const initial = mode === "mixed moves" ? "one" : "available5minutes";
		if (initial !== "one") {
			f.profiles[0] = { ...f.profiles[0], name: initial };
			configure(f, { profiles: f.profiles, profileFallback: true });
		}
		const h = await createHarness({ extensionFactories: [f.provider.extension] });
		try {
			const s = h.session;
			s.agent.sessionId = s.sessionId;
			await s.bindExtensions({});
			await s.setModel(s.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!);
			seedRecord(f.dir, s.sessionId, initial);
			const notify = vi.fn();
			s.extensionRunner.setUIContext({ ...s.extensionRunner.getUIContext(), notify });
			const original = f.provider.streamSimple;
			const calls: number[] = [];
			vi.spyOn(f.provider, "streamSimple").mockImplementation((...args) => {
				calls.push(f.query.mock.calls.length);
				return original(...args);
			});
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
			vi.setSystemTime(fallbackNow);
			const ready = createDeferred<void>();
			const failed: string[] = [];
			const unsub = s.subscribe((e) => {
				if (e.type === "auto_retry_start") ready.resolve();
				if (e.type === "message_end" && e.message.role === "assistant" && e.message.stopReason === "error")
					failed.push(e.message.errorMessage ?? "");
			});
			try {
				const prompting = s.prompt("question");
				await Promise.race([
					ready.promise,
					prompting.then(() => {
						throw Error("expected usage retry, not park");
					}),
				]);
				const [retry] = h.eventsOfType("auto_retry_start");
				expect(retry.reason).toBe("usage");
				expect(retry.delayMs).toBeLessThan(2000);
				expect(failed).toEqual([
					mode === "time-like both before output"
						? "Claude usage limit reached."
						: "Claude usage limit reached on this profile.",
				]);
				expect(notify).toHaveBeenCalledTimes(
					mode === "mixed moves" || mode === "time-like both before output" ? 1 : 0,
				);
				await vi.advanceTimersByTimeAsync(retry.delayMs + 1);
				await prompting;
				expect(f.names()).toEqual(
					mode === "mixed moves"
						? ["one", "two", "one", "three"]
						: mode === "time-like both before output"
							? [initial, "two", "two"]
							: [initial, "two"],
				);
				expect(calls).toEqual(mode === "time-like after output" ? [0, 1] : [0, 2]);
				expect(record(f.dir, s.sessionId).profile).toBe(mode === "mixed moves" ? "three" : "two");
				expect(h.eventsOfType("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
			} finally {
				unsub();
			}
		} finally {
			h.cleanup();
			vi.useRealTimers();
		}
	},
);

it("AC-64 after output with other profile cooling uses earliest reset and keeps no note", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	let phase = 0;
	const f = fallbackFixture(async function* ({ options }) {
		if (phase === 0 && options.env?.CLAUDE_CONFIG_DIR?.endsWith("/two")) {
			yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
			return;
		}
		if (phase === 1) {
			yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
			yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(3 * hour) });
			return;
		}
		yield* normalTurn();
	});
	seedRecord(f.dir, "cooler", "two");
	await f.turn("cooler");
	phase = 1;
	const stat = statSync(recordPath(f.dir, f.id));
	const before = f.names().length;
	const msg = await f.turn();
	expect(f.names().slice(before)).toEqual(["one"]);
	expect(msg.errorMessage).toContain(new Date(fallbackNow + hour).toISOString());
	expect(providerStreamFailureDetails(msg)).toMatchObject({ kind: "rate_limit", retryAfterMs: hour });
	expect(record(f.dir, f.id).profile).toBe("one");
	expect(statSync(recordPath(f.dir, f.id)).ino).toBe(stat.ino);
	phase = 2;
	vi.setSystemTime(fallbackNow + 3 * hour);
	await f.turn();
	expect(f.names().at(-1)).toBe("one");
});

it.each(["stored two", "stored one", "reject one", "drop note"])("AC-64 xii-xv process restart: %s", async (mode) => {
	const f = fallbackFixture(async function* () {
		yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
		yield rejected();
	});
	const id = f.id;
	seedRecord(f.dir, id, mode === "stored two" ? "two" : "one");
	if (mode === "drop note") expect((await f.turn()).errorMessage).toBe("Claude usage limit reached on this profile.");
	const child = fork(
		new URL("./helpers/claude-sdk-delayed-query.ts", import.meta.url),
		[f.dir, "query", mode === "reject one" ? "restart-reject" : "restart-answer", f.profiles[0].config_dir, id],
		{ execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] },
	);
	const messages: unknown[] = [];
	let stderr = "";
	child.on("message", (m) => messages.push(m));
	child.stderr?.on("data", (chunk) => (stderr += chunk));
	const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
	try {
		expect(await closed, stderr).toBe(0);
		const names = mode === "stored two" ? ["two"] : mode === "reject one" ? ["one", "two"] : ["one"];
		expect(messages).toEqual([...names.map((name) => f.profiles.find((p) => p.name === name)?.config_dir), "stop"]);
		expect(record(f.dir, id)).toEqual({ profile: names.at(-1), pinned: false });
	} finally {
		child.kill();
		await closed;
	}
});

it("AC-68 a rejected beat does not set a cooldown or write the session record", async () => {
	const f = keepaliveFixture(oneHourUsage, undefined, undefined, undefined, () =>
		rejected({ rateLimitType: "five_hour", resetsAt: resetIn(2 * hour) }),
	);
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(fallbackNow);
		const profiles = pair.map((p) => ({ ...p, config_dir: join(f.dir, p.name) }));
		configure(f, { profiles, cacheKeepalive: true, profileFallback: true });
		seedRecord(f.dir, id, "one");
		await endKeepaliveTurn(h, id);
		const path = recordPath(f.dir, id);
		const before = statSync(path);
		const value = readFileSync(path, "utf8");
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(f.beats).toHaveLength(1);
		expect(await f.beats[0].prompt).toHaveLength(1);
		expect(statSync(path).ino).toBe(before.ino);
		expect(readFileSync(path, "utf8")).toBe(value);
		await getApiProvider(model.api)!.streamSimple(model, context, { sessionId: "new" }).result();
		expect(record(f.dir, "new").profile).toBe("one");
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

const fable = "fixture-fable";
const modelProfiles = { fable: ["two", "three"] };
const routedType = "claude_sdk_profile_routed";
function routeFixture(
	generate: Fake = async function* () {
		yield* normalTurn();
	},
	keys: Record<string, unknown> = {},
) {
	return fallbackFixture(generate, 3, { modelProfiles, ...keys });
}
type RouteMessage = Awaited<ReturnType<ReturnType<typeof routeFixture>["turn"]>>;
function sessionUI(s: Awaited<ReturnType<typeof createHarness>>["session"]) {
	const notify = vi.fn();
	s.extensionRunner.setUIContext({ ...s.extensionRunner.getUIContext(), notify });
	return { id: s.sessionId, notify };
}
async function boundRouteFixture(...args: Parameters<typeof routeFixture>) {
	const f = routeFixture(...args);
	const h = await createHarness({ extensionFactories: [f.provider.extension] });
	onTestFinished(() => h.cleanup());
	const s = h.session;
	s.agent.sessionId = s.sessionId;
	await s.bindExtensions({});
	const ui = sessionUI(s);
	seedRecord(f.dir, ui.id, "one");
	const turn = (sessionId = ui.id, history = context, id = model.id) =>
		getApiProvider(model.api)!
			.streamSimple({ ...model, id }, history, { sessionId })
			.result();
	return { ...f, ...ui, turn };
}
function expectRouteCall(
	f: { dir: string; id: string; notify: ReturnType<typeof vi.fn> },
	message: RouteMessage,
	id: string | undefined,
	profile: string,
	move?: { from: string; family?: string },
	pinned = false,
) {
	if (id) expect.soft(record(f.dir, id)).toEqual({ profile, pinned });
	else expect(existsSync(recordPath(f.dir, "undefined"))).toBe(false);
	const diagnostics =
		message.diagnostics?.filter((d) => d.type === routedType || d.type === "claude_sdk_profile_fallback") ?? [];
	expect(diagnostics).toMatchObject(
		move
			? [{ type: move.family ? routedType : "claude_sdk_profile_fallback", details: { ...move, to: profile } }]
			: [],
	);
	expect(f.notify).toHaveBeenCalledTimes(move && id === f.id ? 1 : 0);
	f.notify.mockClear();
}

function finishCheckpoint(id: string) {
	return { type: "assistant", session_id: sourceSession, uuid: checkpointAt, message: { model: id } };
}
it.each(
	[undefined, {}, modelProfiles, { fable: ["three", "two"], opus: ["two"] }].map((routes, i) => ({
		routes,
		expected: ["one", "one", "two", "three"][i],
	})),
)("AC-73 routes $routes on $expected", async ({ routes, expected }) => {
	const f = await boundRouteFixture(undefined, { modelProfiles: routes });
	const m = await f.turn(f.id, context, fable);
	expect(f.names()).toEqual([expected]);
	expectRouteCall(f, m, f.id, expected, expected === "one" ? undefined : { from: "one", family: "fable" });
});
it.each([undefined, false])(
	"AC-74 moves on fable and stays there on sonnet, profileFallback=%s",
	async (profileFallback) => {
		const prompts: SDKUserMessage[][] = [];
		const f = await boundRouteFixture(
			async function* ({ prompt, options }) {
				prompts.push(await collectPrompt(prompt));
				yield finishCheckpoint(options.model!);
				yield* normalTurn();
			},
			{ profileFallback },
		);
		const first = await f.turn();
		expectRouteCall(f, first, f.id, "one");
		const history = {
			...context,
			messages: [...context.messages, first, { role: "user" as const, content: "again", timestamp: 1 }],
		};
		const moved = await f.turn(f.id, history, fable);
		expect(f.names()).toEqual(["one", "two"]);
		expect(f.query.mock.calls[1][0].options.resume).toBeUndefined();
		expect(JSON.stringify(prompts[1])).toContain("Hello");
		expectRouteCall(f, moved, f.id, "two", { from: "one", family: "fable" });
		const next = {
			...history,
			messages: [...history.messages, moved, { role: "user" as const, content: "continue", timestamp: 2 }],
		};
		expectRouteCall(f, await f.turn(f.id, next, fable), f.id, "two");
		expect(f.query.mock.calls[2][0].options.resume).toBe(sourceSession);
		const sonnet = await f.turn(f.id, next);
		expect(f.names()).toEqual(["one", "two", "two", "two"]);
		expect(f.query.mock.calls[3][0].options.resume).toBeUndefined();
		expect(JSON.stringify(prompts[3])).toContain("Hello");
		expectRouteCall(f, sonnet, f.id, "two");
	},
);
it.each([false, true].flatMap((profileFallback) => ["one", "three", "gone"].map((pin) => ({ profileFallback, pin }))))(
	"AC-75 pinned $pin fallback=$profileFallback",
	async ({ profileFallback, pin }) => {
		let fail = false;
		const f = await boundRouteFixture(
			async function* () {
				if (fail) yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
				else yield* normalTurn();
			},
			{ profileFallback },
		);
		seedRecord(f.dir, f.id, pin, true);
		const msg = await f.turn(f.id, context, fable);
		expectRouteCall(f, msg, f.id, pin, undefined, true);
		if (pin === "gone") {
			expect(f.names()).toEqual([]);
			expect(providerStreamFailureDetails(msg)?.kind).toBe("invalid_request");
			expect(msg.errorMessage).toContain(pin);
			return;
		}
		expect(f.names()).toEqual([pin]);
		fail = true;
		const refusal = await f.turn(f.id, context, fable);
		expect(providerStreamFailureDetails(refusal)?.kind).toBe("rate_limit");
		expect(refusal.errorMessage).toContain(pin);
		expectRouteCall(f, refusal, f.id, pin, undefined, true);
		fail = false;
		expectRouteCall(f, await f.turn("new"), "new", "one");
		expect(f.names()).toEqual([pin, pin, "one"]);
	},
);
it.each(["route", "move after rejection", "move at start"])(
	"AC-75 AC-76 i/j checkpoint at destination: %s",
	async (mode) => {
		let reject = false;
		const prompts: SDKUserMessage[][] = [];
		const f = await boundRouteFixture(async function* ({ options, prompt }) {
			prompts.push(await collectPrompt(prompt));
			if (reject && options.env?.CLAUDE_CONFIG_DIR?.endsWith("/two")) {
				seedRecord(f.dir, f.id, "one");
				yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
				return;
			}
			yield finishCheckpoint(fable);
			yield* normalTurn();
		});
		const dest = mode === "route" ? "two" : "three";
		seedRecord(f.dir, f.id, dest);
		const checkpoint = await f.turn(f.id, context, fable);
		expectRouteCall(f, checkpoint, f.id, dest);
		seedRecord(f.dir, f.id, mode === "route" ? "one" : "two");
		reject = mode !== "route";
		if (mode === "move at start") {
			seedRecord(f.dir, "cooler", "two");
			expectRouteCall(f, await f.turn("cooler", context, fable), "cooler", "three", { from: "two" });
			seedRecord(f.dir, f.id, "two");
		}
		const before = f.names().length;
		const m = await f.turn(
			f.id,
			{ ...context, messages: [...context.messages, checkpoint, { role: "user", content: "next", timestamp: 1 }] },
			fable,
		);
		expect(f.names().slice(before)).toEqual(mode === "move after rejection" ? ["two", "three"] : [dest]);
		expect(record(f.dir, f.id).profile).toBe(dest);
		expect(f.query.mock.calls.at(-1)?.[0].options.resume).toBe(mode === "route" ? sourceSession : undefined);
		expect(JSON.stringify(prompts.at(-1)).includes("Hello")).toBe(mode !== "route");
		expectRouteCall(f, m, f.id, dest, mode === "route" ? { from: "one", family: "fable" } : { from: "two" });
	},
);
it.each([
	"both reject",
	"both cooling",
	"after output",
	"after output cooling",
	"all cooling outside stored",
	"overage",
	"overage with other cooling",
	"active",
	"model-specific",
])("AC-76 scoped order and limits: %s", async (mode) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	let run = false;
	const f = await boundRouteFixture(
		async function* ({ options }) {
			const name = options.env?.CLAUDE_CONFIG_DIR?.split("/").at(-1);
			if (run && (mode === "both reject" || mode === "both cooling" || mode.startsWith("after output"))) {
				if (mode.startsWith("after output"))
					yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
				yield rejected(
					mode.startsWith("after output")
						? {}
						: { rateLimitType: "five_hour", resetsAt: resetIn(name === "two" ? 3 * hour : 2 * hour) },
				);
				return;
			}
			yield* normalTurn();
		},
		{ active: mode === "active" ? "three" : undefined },
	);
	function cool(index: number, delay: number, family?: "sonnet" | "fable") {
		profileExhaustion.mark(f.profiles[index], {
			until: fallbackNow + delay,
			reportedReset: fallbackNow + delay,
			reason: "limit",
			family,
		});
	}
	if (mode === "both reject") cool(0, hour / 2);
	if (mode === "both cooling" || mode === "all cooling outside stored") {
		cool(1, 3 * hour, "fable");
		cool(2, 2 * hour, "fable");
	}
	if (mode === "after output cooling" || mode === "overage with other cooling") cool(2, hour);
	if (mode === "model-specific") cool(1, hour, "sonnet");
	if (mode.startsWith("overage"))
		limitFile(f, "two", {
			five_hour: {
				rateLimitType: "five_hour",
				status: "allowed",
				isUsingOverage: true,
				seenAt: fallbackNow,
				resetsAt: resetIn(hour),
			},
		});
	const id = ["both cooling", "active"].includes(mode) ? "new" : f.id;
	if (id === f.id && mode !== "all cooling outside stored") seedRecord(f.dir, id, "two");
	run = true;
	const m = await f.turn(id, context, mode === "model-specific" ? model.id : fable);
	run = false;
	if (mode === "both reject" || mode === "both cooling" || mode === "after output cooling") {
		const expected = mode === "both reject" ? ["two", "three"] : ["two"];
		const delay = mode === "after output cooling" ? hour : 2 * hour;
		expect(f.names()).toEqual(expected);
		expect(m.errorMessage).toBe(
			`Claude usage limit reached for profiles ${expected.join(", ")}. Resets at ${new Date(fallbackNow + delay).toISOString()}.`,
		);
		expect(providerStreamFailureDetails(m)).toMatchObject({ kind: "rate_limit", retryAfterMs: delay });
		expectRouteCall(f, m, id, expected.at(-1)!, mode === "both reject" ? { from: "two" } : undefined);
		if (mode === "both cooling") {
			expectRouteCall(f, await f.turn("sonnet"), "sonnet", "one");
			expect(f.names().at(-1)).toBe("one");
		}
		return;
	}
	if (mode === "after output") {
		expect(m.errorMessage).toBe("Claude usage limit reached on this profile.");
		expect(providerStreamFailureDetails(m)?.retryAfterMs).toBeUndefined();
		expectRouteCall(f, m, id, "two");
		const retry = await f.turn(id, context, fable);
		expect(f.names()).toEqual(["two", "three"]);
		expectRouteCall(f, retry, id, "three", { from: "two" });
		return;
	}
	const selected = mode === "model-specific" ? "one" : mode === "overage" ? "three" : "two";
	expect(f.names()).toEqual([selected]);
	expectRouteCall(
		f,
		m,
		id,
		selected,
		mode === "model-specific" || mode === "overage"
			? { from: "two" }
			: mode === "all cooling outside stored"
				? { from: "one", family: "fable" }
				: undefined,
	);
	if (mode === "overage")
		expect(limitDiagnostics(m, "claude_sdk_profile_fallback")).toMatchObject([{ details: { reason: "overage" } }]);
	if (mode === "active") {
		expectRouteCall(f, await f.turn("sonnet"), "sonnet", "three");
		expect(f.names()).toEqual(["two", "three"]);
	}
	if (mode === "model-specific") {
		const moved = await f.turn(id, context, fable);
		expect(f.names()).toEqual(["one", "two"]);
		expectRouteCall(f, moved, id, "two", { from: "one", family: "fable" });
	}
});

it.each([
	["fallback replace", ["one", "three"], false, "three"],
	["fallback empty", ["two"], false, "changed"],
	["fallback cooling", ["two"], false, "limited"],
	["fallback delete", undefined, false, "three"],
	["replay changed", ["three"], false, "changed"],
	["replay unchanged", ["two", "three"], false, "two"],
	["recovery changed", ["three"], false, "changed"],
	["replay pinned", ["three"], true, "one"],
	["recovery pinned", ["three"], true, "one"],
] as const)("AC-80 AC-75 %s", async (mode, list, pinned, end) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	const fallback = mode.startsWith("fallback"),
		recovery = mode.startsWith("recovery");
	let editing = false,
		edited = false;
	const f = await boundRouteFixture(
		async function* ({ options }) {
			if (editing && !edited) {
				edited = true;
				configure(f, {
					profiles: f.profiles,
					modelProfiles: list ? { fable: list } : {},
					profileFallback: fallback,
					emptyTurnRecovery: recovery,
				});
				if (fallback) {
					yield rejected();
					return;
				}
				if (recovery) {
					yield { ...result(), session_id: sourceSession };
					return;
				}
				throw Error("No conversation found with session ID fixture");
			}
			yield finishCheckpoint(options.model!);
			yield* normalTurn();
		},
		{ profileFallback: fallback, emptyTurnRecovery: recovery },
	);
	const name = pinned ? "one" : "two";
	seedRecord(f.dir, f.id, name, pinned);
	const checkpoint = await f.turn(f.id, context, fable);
	expectRouteCall(f, checkpoint, f.id, name, undefined, pinned);
	expect(f.names()).toEqual([name]);
	if (end === "limited")
		profileExhaustion.mark(f.profiles[2], {
			until: fallbackNow + hour,
			reportedReset: fallbackNow + hour,
			reason: "five_hour",
		});
	const path = recordPath(f.dir, f.id);
	const before = statSync(path);
	editing = true;
	const m = await f.turn(
		f.id,
		{ ...context, messages: [...context.messages, checkpoint, { role: "user", content: "next", timestamp: 1 }] },
		fable,
	);
	expect(f.query.mock.calls[1][0].options.resume).toBe(sourceSession);
	if (end === "changed" || end === "limited") {
		expect(f.names().slice(1)).toEqual([name]);
		expect(statSync(path).ino).toBe(before.ino);
		expectRouteCall(f, m, f.id, name, undefined, pinned);
		if (end === "changed") {
			expect(m.errorMessage).toBe("claude-sdk.json changed during this call; send the message again.");
			expect(providerStreamFailureDetails(m)?.kind).toBe("invalid_request");
			expect(providerStreamFailureDetails(m)?.retryAfterMs).toBeUndefined();
		} else {
			expect(m.errorMessage).toBe(
				`Claude usage limit reached for profiles two. Resets at ${new Date(fallbackNow + hour).toISOString()}.`,
			);
			expect(providerStreamFailureDetails(m)).toMatchObject({ kind: "rate_limit", retryAfterMs: hour });
		}
	} else {
		expect(f.names().slice(1)).toEqual([name, end]);
		expect(f.query.mock.calls[2][0].options.resume).toBe(recovery ? sourceSession : undefined);
		expectRouteCall(f, m, f.id, end, end === "three" ? { from: "two" } : undefined, pinned);
		expect(m.stopReason).toBe("stop");
	}
});
const usesFolder = (folder: string) => (f: ReturnType<typeof routeFixture>) => {
	const [one, two] = f.profiles;
	configure(f, { profiles: [one, { ...two, config_dir: join(f.dir, folder) }], profileFallback: true });
};
it.each([
	["FR-7 on the routed profile", { keys: {}, cooling: 1, folders: ["three", "three", "three"] }],
	["#283 on the first query's profile", { folders: ["two", "two", "two"] }],
	[
		"#283 on the first listed profile when that one is gone",
		{
			edit: (f) => configure(f, { profiles: [f.profiles[0]], profileFallback: true }),
			folders: ["two", "two", "one"],
		},
	],
	[
		"#283 on the first listed profile when that one moved",
		{
			edit: usesFolder("elsewhere"),
			folders: ["two", "two", "one"],
		},
	],
	[
		"#283 on the first query's profile, also with a slash added",
		{
			edit: usesFolder("two/"),
			folders: ["two", "two", "two"],
		},
	],
	[
		"#283 on a new active profile when fallback was off at the start",
		{
			keys: { modelProfiles: {}, profileFallback: false },
			edit: (f) => configure(f, { profiles: f.profiles, profileFallback: true, active: "two" }),
			folders: ["one", "one", "two"],
		},
	],
	[
		"#283 on the first listed profile when fallback was switched off",
		{
			edit: (f) => configure(f, { profiles: f.profiles, profileFallback: false }),
			folders: ["two", "two", "one"],
		},
	],
	[
		"#283 on the saved profile when that changed",
		{
			saved: true,
			edit: (f) => seedRecord(f.dir, f.id, "one"),
			folders: ["two", "two", "one"],
		},
	],
] as Array<
	[
		string,
		{
			keys?: Record<string, unknown>;
			cooling?: number;
			saved?: boolean;
			edit?: (f: ReturnType<typeof routeFixture>) => void;
			folders: string[];
		},
	]
>)("replays %s", async (_case, { keys = { modelProfiles: {} }, cooling = 0, saved, edit, folders }) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	const f = routeFixture(async function* ({ options }) {
		if (options.resume) {
			edit?.(f);
			throw Error("No conversation found with session ID fixture");
		}
		yield finishCheckpoint(fable);
		yield* normalTurn();
	}, keys);
	profileExhaustion.mark(f.profiles[cooling], {
		until: fallbackNow + hour,
		reportedReset: fallbackNow + hour,
		reason: "five_hour",
	});
	const target = { ...model, id: fable };
	const options = saved ? { sessionId: f.id } : undefined;
	const checkpoint = await f.provider.streamSimple(target, context, options).result();
	expect(checkpoint.stopReason).toBe("stop");
	const reply = await f.provider
		.streamSimple(
			target,
			{ ...context, messages: [...context.messages, checkpoint, { role: "user", content: "next", timestamp: 1 }] },
			options,
		)
		.result();
	expect(f.query.mock.calls.map(([{ options }]) => options.resume)).toEqual([undefined, sourceSession, undefined]);
	expect(f.folders().map((folder) => folder && basename(folder))).toEqual(folders);
	expect(reply.stopReason).toBe("stop");
});
it.each([
	["in-list", "two", "claude-opus", undefined],
	["out-of-list", "one", fable, hour],
] as const)(
	"AC-81 consumes a note (%s) even when the new family's list has no alternative",
	async (_case, from, target, reset) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(fallbackNow);
		let fail = true;
		const f = await boundRouteFixture(
			async function* () {
				if (fail) {
					yield raw("content_block_start", { index: 0, content_block: { type: "text", text: "partial" } });
					yield rejected();
				} else yield* normalTurn();
			},
			{ modelProfiles: { ...modelProfiles, opus: ["two"] } },
		);
		seedRecord(f.dir, f.id, from);
		const limited = await f.turn();
		expectRouteCall(f, limited, f.id, from);
		expect(limited.errorMessage).toBe("Claude usage limit reached on this profile.");
		if (reset !== undefined) {
			for (const [profile, delay] of [
				[f.profiles[1], reset],
				[f.profiles[2], 2 * reset],
			] as const) {
				profileExhaustion.mark(profile, {
					until: fallbackNow + delay,
					reportedReset: fallbackNow + delay,
					reason: "five_hour",
				});
			}
		}
		fail = false;
		const unavailable = await f.turn(f.id, context, target);
		expectRouteCall(f, unavailable, f.id, from);
		expect(providerStreamFailureDetails(unavailable)?.kind).toBe("rate_limit");
		expect(providerStreamFailureDetails(unavailable)?.retryAfterMs).toBe(reset);
		expect(f.names()).toEqual([from]);
		expect(unavailable.errorMessage).toBe(
			reset === undefined
				? "Claude usage limit reached."
				: `Claude usage limit reached for profiles two, three. Resets at ${new Date(fallbackNow + reset).toISOString()}.`,
		);
		const next = await f.turn(f.id, context, target);
		expectRouteCall(f, next, f.id, "two", from === "one" ? { from, family: "fable" } : undefined);
		expect(next.stopReason).toBe("stop");
		expect(f.names()).toEqual([from, "two"]);
		expect(record(f.dir, f.id).profile).toBe("two");
	},
);
it.each(["unknown", "unknown new", "anonymous", "removed", "known", "anonymous rejected", "known rejected"])(
	"AC-74 AC-77 AC-81 notification and record: %s",
	async (mode) => {
		const f = routeFixture(
			async function* ({ options }) {
				if (mode.endsWith("rejected") && options.env?.CLAUDE_CONFIG_DIR?.endsWith("/two"))
					yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
				else yield* normalTurn();
			},
			{ profileFallback: mode === "anonymous rejected" },
		);
		const h = await createHarness({ extensionFactories: [f.provider.extension] });
		try {
			const s = h.session;
			s.agent.sessionId = s.sessionId;
			await s.bindExtensions({});
			const ui = { dir: f.dir, ...sessionUI(s) };
			const id = mode.startsWith("unknown") ? "other" : mode.startsWith("anonymous") ? undefined : s.sessionId;
			if (id && mode !== "unknown new")
				seedRecord(f.dir, id, mode === "removed" ? "four" : mode === "known rejected" ? "two" : "one");
			const m = await getApiProvider(model.api)!
				.streamSimple({ ...model, id: fable }, context, { sessionId: id })
				.result();
			expect(f.names()).toEqual(mode === "anonymous rejected" ? ["two", "three"] : ["two"]);
			expectRouteCall(
				ui,
				m,
				id,
				mode === "anonymous rejected" ? "three" : "two",
				mode === "anonymous rejected"
					? { from: "two" }
					: mode === "known" || mode === "unknown"
						? { from: "one", family: "fable" }
						: undefined,
			);
			expect(limitDiagnostics(m, "claude_sdk_profile_removed")).toHaveLength(mode === "removed" ? 1 : 0);
			if (mode === "known rejected") {
				expect(providerStreamFailureDetails(m)?.kind).toBe("rate_limit");
				expect(m.errorMessage).toContain("two");
			} else expect(m.stopReason).toBe("stop");
		} finally {
			h.cleanup();
		}
	},
);
it.each([false, true])("AC-77 beat rereads the model list, pinned=%s", async (pinned) => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		seedRecord(f.dir, id, "one", pinned);
		await h.session.setModel({ ...h.session.model!, id: "fixture-sonnet" });
		const ui = { dir: f.dir, ...sessionUI(h.session) };
		expectRouteCall(ui, await endKeepaliveTurn(h, id), id, "one", undefined, pinned);
		configure(f, { profiles: pair, cacheKeepalive: true, modelProfiles: { sonnet: ["two"] } });
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(f.beats).toHaveLength(pinned ? 1 : 0);
		if (pinned) {
			expect(await f.beats[0].prompt).toHaveLength(1);
			expect(f.beats[0].options.env?.CLAUDE_CONFIG_DIR).toBe("/one");
		}
		expect(ui.notify).not.toHaveBeenCalled();
		expect(record(f.dir, id)).toEqual({ profile: "one", pinned });
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it.each(
	["compaction", "branch"].flatMap((kind) => [false, true].map((profileFallback) => ({ kind, profileFallback }))),
)("AC-77 $kind routes with fallback=$profileFallback", async ({ kind, profileFallback }) => {
	const f = routeFixture(undefined, { profileFallback });
	const h = await createHarness({
		persistSession: true,
		settings: { compaction: { keepRecentTokens: 3 } },
		extensionFactories: [f.provider.extension],
	});
	try {
		const s = h.session;
		s.agent.sessionId = s.sessionId;
		await s.bindExtensions({});
		await s.setModel({ ...s.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!, id: fable });
		const ui = { dir: f.dir, ...sessionUI(s) };
		const providerCalls = vi.spyOn(f.provider, "streamSimple");
		for (const text of ["first", "second", "third"]) {
			await s.prompt(text);
			expectRouteCall(ui, await providerCalls.mock.results.at(-1)!.value.result(), ui.id, "two");
		}
		seedRecord(f.dir, s.sessionId, "one");

		const before = f.names().length;
		if (kind === "compaction") await s.compact();
		else {
			const [root] = s.sessionManager.getTree();
			expect((await s.navigateTree(root.entry.id, { summarize: true })).summaryEntry?.summary).toContain("yes");
		}
		expect(f.names().slice(before)).toEqual(["two"]);
		expect(f.query.mock.calls[before][0].options.resume).toBeUndefined();
		expectRouteCall(ui, await providerCalls.mock.results.at(-1)!.value.result(), ui.id, "two", {
			from: "one",
			family: "fable",
		});
	} finally {
		h.cleanup();
	}
});
it.each([false, true])("AC-79 native retry of list exhaustion, backup=%s", async (backup) => {
	let n = 0;
	const f = routeFixture(
		async function* () {
			if (++n <= 2) yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(n === 1 ? 90_000 : 60_000) });
			else yield* normalTurn();
		},
		{ modelProfiles: { ...modelProfiles, sonnet: ["one"] } },
	);
	const h = await createHarness({
		settings: backup ? { providerBackupModel: "claude-sdk/fixture-sonnet" } : {},
		extensionFactories: [f.provider.extension],
	});
	try {
		const s = h.session;
		s.agent.sessionId = s.sessionId;
		await s.bindExtensions({});
		const registered = s.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!;
		const sonnet = { ...registered, id: "fixture-sonnet" };
		const available = s.modelRegistry.getAvailable.bind(s.modelRegistry);
		vi.spyOn(s.modelRegistry, "getAvailable").mockImplementation(() => [...available(), sonnet]);
		await s.setModel({ ...registered, id: fable });
		seedRecord(f.dir, s.sessionId, "two");
		const ui = { dir: f.dir, ...sessionUI(s) };
		const starts: number[] = [];
		const original = f.provider.streamSimple;
		const providerCalls = vi.spyOn(f.provider, "streamSimple").mockImplementation((...args) => {
			starts.push(n);
			return original(...args);
		});
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(fallbackNow);
		const ready = createDeferred<void>();
		const unsub = s.subscribe((e) => {
			if (e.type === "auto_retry_start") ready.resolve();
		});
		try {
			const turn = s.prompt("question");
			await Promise.race([
				ready.promise,
				turn.then(() => {
					throw Error("no retry");
				}),
			]);
			const [retry] = h.eventsOfType("auto_retry_start");
			const failure = await providerCalls.mock.results[0].value.result();
			expectRouteCall(ui, failure, ui.id, "three", { from: "two" });
			expect(providerStreamFailureDetails(failure)).toMatchObject({ kind: "rate_limit", retryAfterMs: 60_000 });
			await vi.advanceTimersByTimeAsync(retry.delayMs + 1);
			await turn;
			expect(retry.reason).toBe(backup ? "backup" : "usage");
			if (!backup) expect(retry.delayMs).toBe(60_000);
			expect(starts).toEqual([0, 2]);
			expect(f.names()).toEqual(["two", "three", backup ? "one" : "three"]);
			expectRouteCall(
				ui,
				await providerCalls.mock.results[1].value.result(),
				ui.id,
				backup ? "one" : "three",
				backup ? { from: "three", family: "sonnet" } : undefined,
			);
			expect(f.query.mock.calls.map(([args]) => args.options.model)).toEqual([
				fable,
				fable,
				backup ? sonnet.id : fable,
			]);
		} finally {
			unsub();
		}
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it.each(["resume", "drop cooldown"])("AC-77 process restart: %s", async (mode) => {
	const f = await boundRouteFixture(async function* () {
		yield finishCheckpoint(fable);
		yield* normalTurn();
	});
	const checkpoint = await f.turn(f.id, context, fable);
	expectRouteCall(f, checkpoint, f.id, "two", { from: "one", family: "fable" });
	expect(f.names()).toEqual(["two"]);
	const history = join(f.dir, "history.json");
	writeFileSync(
		history,
		JSON.stringify({
			...context,
			messages: [...context.messages, checkpoint, { role: "user", content: "continue", timestamp: 1 }],
		}),
	);
	if (mode === "drop cooldown") {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(fallbackNow);
		profileExhaustion.mark(f.profiles[1], {
			until: fallbackNow + hour,
			reportedReset: fallbackNow + hour,
			reason: "model",
			family: "fable",
		});
		seedRecord(f.dir, f.id, "one");
		const warm = await f.turn(f.id, context, fable);
		expect(f.names()).toEqual(["two", "three"]);
		expectRouteCall(f, warm, f.id, "three", { from: "one", family: "fable" });
		seedRecord(f.dir, f.id, "one");
	}
	const child = fork(
		new URL("./helpers/claude-sdk-delayed-query.ts", import.meta.url),
		[f.dir, "query", "restart-fable", history, f.id],
		{ execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] },
	);
	const messages: unknown[] = [];
	let stderr = "";
	child.on("message", (m) => messages.push(m));
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
	try {
		expect(await closed, stderr).toBe(0);
		expect(messages).toEqual([
			{ folder: f.profiles[1].config_dir, resume: sourceSession },
			{
				stop: "stop",
				diagnostics:
					mode === "resume" ? [] : [{ type: routedType, details: { from: "one", to: "two", family: "fable" } }],
			},
		]);
		expect(record(f.dir, f.id)).toEqual({ profile: "two", pinned: false });
		expect(f.notify).not.toHaveBeenCalled();
	} finally {
		child.kill();
		await closed;
	}
});
it.each(["two", "three"])("AC-75 auxiliary haiku summary moves a session whose checkpoint is on %s", async (stored) => {
	const prompts: SDKUserMessage[][] = [];
	const f = routeFixture(
		async function* ({ options, prompt }) {
			prompts.push(await collectPrompt(prompt));
			yield finishCheckpoint(options.model!);
			yield* normalTurn();
		},
		{ modelProfiles: { ...modelProfiles, haiku: ["one"] } },
	);
	const h = await createHarness({ persistSession: true, extensionFactories: [f.provider.extension] });
	try {
		const s = h.session;
		s.agent.sessionId = s.sessionId;
		await s.bindExtensions({});
		const registered = s.modelRegistry.getAll().find((m) => m.provider === "claude-sdk")!;
		await s.setModel({ ...registered, id: fable });
		seedRecord(f.dir, s.sessionId, stored);
		const ui = { dir: f.dir, ...sessionUI(s) };
		const providerCalls = vi.spyOn(f.provider, "streamSimple");
		for (const prompt of ["Hello", "again"]) {
			await s.prompt(prompt);
			expectRouteCall(ui, await providerCalls.mock.results.at(-1)!.value.result(), ui.id, stored);
		}
		const history: Context = { messages: [...context.messages] };
		const checkpoint = await f.turn(s.sessionId, history, fable);
		expectRouteCall(ui, checkpoint, ui.id, stored);
		await s.setModel({ ...registered, id: "fixture-haiku" });
		const before = f.names().length;
		const [root] = s.sessionManager.getTree();
		expect((await s.navigateTree(root.entry.id, { summarize: true })).summaryEntry?.summary).toContain("yes");
		expectRouteCall(ui, await providerCalls.mock.results.at(-1)!.value.result(), ui.id, "one", {
			from: stored,
			family: "haiku",
		});
		const moved = await getApiProvider(model.api)!
			.streamSimple(
				{ ...model, id: fable },
				{
					...history,
					messages: [...history.messages, checkpoint, { role: "user", content: "next", timestamp: 1 }],
				},
				{ sessionId: s.sessionId },
			)
			.result();
		expect(f.names().slice(before)).toEqual(["one", "two"]);
		expectRouteCall(ui, moved, ui.id, "two", { from: "one", family: "fable" });
		expect(f.query.mock.calls.at(-1)?.[0].options.resume).toBe(stored === "two" ? sourceSession : undefined);
		expect(JSON.stringify(prompts.at(-1)).includes("Hello")).toBe(stored !== "two");
	} finally {
		h.cleanup();
	}
});
it("AC-77 a model switch replaces the pending beat with the routed turn's profile", async () => {
	const f = keepaliveFixture();
	const { h, id } = await openKeepalive(f);
	try {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const s = h.session;
		const proto = s.model!;
		seedRecord(f.dir, id, "one");
		configure(f, { profiles: pair, modelProfiles: { fable: ["two"] }, cacheKeepalive: true });
		await s.setModel({ ...proto, id: "fixture-sonnet" });
		const ui = { dir: f.dir, ...sessionUI(s) };
		expectRouteCall(ui, await endKeepaliveTurn(h, id), id, "one");
		await s.setModel({ ...proto, id: fable });
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(f.beats).toHaveLength(0);
		expectRouteCall(ui, await endKeepaliveTurn(h, id), id, "two", { from: "one", family: "fable" });
		const before = statSync(recordPath(f.dir, id)).ino;
		await vi.advanceTimersByTimeAsync(beatInterval);
		expect(f.beats).toHaveLength(1);
		expect(await f.beats[0].prompt).toHaveLength(1);
		expect(f.beats[0].options.env?.CLAUDE_CONFIG_DIR).toBe("/two");
		expect(statSync(recordPath(f.dir, id)).ino).toBe(before);
		expect(ui.notify).not.toHaveBeenCalled();
	} finally {
		h.cleanup();
		vi.useRealTimers();
	}
});

it("AC-75 pin before fallback locked reread ends on the rejected profile", async () => {
	const f = await boundRouteFixture(async function* () {
		seedRecord(f.dir, f.id, "three", true);
		yield rejected({ rateLimitType: "five_hour", resetsAt: resetIn(hour) });
	});
	seedRecord(f.dir, f.id, "two");
	const m = await f.turn(f.id, context, fable);
	expect(f.names()).toEqual(["two"]);
	expectRouteCall(f, m, f.id, "three", undefined, true);
	expect(providerStreamFailureDetails(m)?.kind).toBe("rate_limit");
	expect(m.errorMessage).toContain("two");
});

it.each(
	[
		[],
		"bad",
		null,
		{ Fable: ["two"] },
		{ mythos: ["two"] },
		{ fable: [] },
		{ fable: [2] },
		{ fable: ["four"] },
		{ fable: ["Two"] },
		{ fable: ["two", "two"] },
	].map((value) => ({ value })),
)("AC-73 invalid routes $value start no query", async ({ value }) => {
	const f = await boundRouteFixture(undefined, { modelProfiles: value });
	const m = await f.turn(f.id, context, fable);
	expect(f.names()).toEqual([]);
	expect(m.errorMessage).toContain("claude-sdk.json");
	expect(providerStreamFailureDetails(m)?.kind).toBe("invalid_request");
	expectRouteCall(f, m, f.id, "one");
});
it.each(["stored three", "new", "new active", "new sonnet"])("AC-74 fallback off: %s", async (mode) => {
	const f = await boundRouteFixture(undefined, {
		profileFallback: false,
		active: mode.includes("active") || mode.includes("sonnet") ? "one" : undefined,
	});
	const id = "new";
	if (mode === "stored three") seedRecord(f.dir, id, "three");
	const selected = mode === "stored three" ? "three" : mode.includes("sonnet") ? "one" : "two";
	const m = await f.turn(id, context, mode.includes("sonnet") ? model.id : fable);
	expect(f.names()).toEqual([selected]);
	expectRouteCall(f, m, id, selected);
});
it("AC-76 a cooling list head routes the session to the next list profile", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(fallbackNow);
	const prompts: SDKUserMessage[][] = [];
	const f = await boundRouteFixture(async function* ({ prompt }) {
		prompts.push(await collectPrompt(prompt));
		yield* normalTurn();
	});
	profileExhaustion.mark(f.profiles[1], {
		until: fallbackNow + hour,
		reportedReset: fallbackNow + hour,
		reason: "model",
		family: "fable",
	});
	const { history } = await checkpointFixture("one");
	const m = await f.turn(f.id, history, fable);
	expect(f.names()).toEqual(["three"]);
	expect(record(f.dir, f.id).profile).toBe("three");
	expect(f.query.mock.calls[0][0].options.resume).toBeUndefined();
	expect(JSON.stringify(prompts)).toContain("Hello");
	expectRouteCall(f, m, f.id, "three", { from: "one", family: "fable" });
});
