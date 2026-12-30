/*!
 * Adapted from rynfar/meridian src/proxy/server.ts at commit 510da1d9 (MIT, per its README).
 * Adapted from rynfar/meridian src/proxy/query.ts at commit 510da1d9 (MIT, per its README).
 * Adapted from rynfar/meridian src/proxy/turnOutcome.ts at commit 510da1d9 (MIT, per its README).
 * Adapted from rynfar/meridian src/proxy/server.ts at commit 4c345af6.
 * The copyright line is from the upstream LICENSE added after 510da1d9.
 *
 * MIT License
 *
 * Copyright (c) 2026 Trevor Walker
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Options, SDKRateLimitInfo, SDKUserMessage, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	appendAssistantMessageDiagnostic,
	type Context,
	calculateCost,
	classifyStreamFailure,
	createAssistantMessageEventStream,
	formatStreamFailureMessage,
	getLogger,
	type Model,
	type ModelThinkingLevel,
	modelsAreEqual,
	recordStreamFailure,
	registerSessionResourceCleanup,
	type SimpleStreamOptions,
	StreamFailureError,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { comparePackageVersions } from "../../../utils/version-check.js";
import type { ExtensionFactory } from "../types.js";
import { registerClaudeSdkCommand } from "./claude-agent-sdk-command.js";
import {
	type ClaudeSettings,
	readClaudeProfileRecord,
	readClaudeSettings,
	readTurnSettings,
	selectClaudeProfile,
} from "./claude-agent-sdk-config.js";
import {
	claudeModelFamily,
	cooldownForRejection,
	fallbackOrder,
	limitedSessionNotes,
	observeLimit,
	profileExhaustion,
	readFallbackLimits,
} from "./claude-agent-sdk-fallback.js";
import {
	ClaudeCacheKeepalive,
	type ClaudeQuery,
	runCacheBeat,
	writesOneHourTier,
} from "./claude-agent-sdk-keepalive.js";
import {
	claudeChildEnv,
	claudeQueryLimit,
	minimumClaudeCodeVersion,
	readClaudeVersion,
	recordClaudeLimit,
	resolveClaudeExecutable,
} from "./claude-agent-sdk-ops.js";
import {
	type ClaudeProfile,
	claudeConfigDir,
	claudeFolderKey,
	listedProfiles,
	loginError,
	type ProfileRecord,
	selectProfile,
} from "./claude-agent-sdk-profiles.js";
import { guardClaudeInit, guardClaudeStream } from "./claude-agent-sdk-stream-guard.js";
import { aliasPrimeTools, primeMcpPrefix, repairToolInput } from "./claude-agent-sdk-tool-input.js";

const defaultQuery: ClaudeQuery = (args) => {
	// FR-1: load only on the first turn; Bun's bundler needs a literal require.
	const sdk: { query: typeof sdkQuery } =
		typeof require === "function"
			? require("@anthropic-ai/claude-agent-sdk")
			: createRequire(import.meta.url)("@anthropic-ai/claude-agent-sdk");
	return sdk.query(args);
};
interface SessionWork {
	readonly running: Set<AbortController>;
	readonly keepalive: ClaudeCacheKeepalive;
	getSelection?: () => { readonly model: Model<string> | undefined; readonly level: ModelThinkingLevel };
	getNotify?: () => ((text: string) => void) | undefined;
}
const sessions = new Map<string, SessionWork & { readonly provider: ClaudeSdkProvider }>();

const recoveryNudge =
	"Your previous turn produced no visible output — no text and no tool call — so the client received " +
	"nothing to act on. Any earlier instruction to end your turn without further text applied only to " +
	"that turn and is now discharged. Answer now, in text, addressing the most recent request and any " +
	"tool results above it. If a tool call is still required, make it.";

class ClaudeLimitRejection extends StreamFailureError {
	readonly observation: ReturnType<typeof observeLimit>;
	constructor(
		readonly profile: ClaudeProfile,
		info: SDKRateLimitInfo,
	) {
		const observation = observeLimit(info);
		const delay = (observation.resetsAt ?? 0) - Date.now();
		super(
			`Claude rate limit reached for profile ${profile.name}.${delay > 0 ? ` Resets at ${new Date(observation.resetsAt!).toISOString()}.` : ""}`,
			{ kind: "rate_limit", ...(delay > 0 ? { retryAfterMs: delay } : {}) },
		);
		this.observation = observation;
	}
}

function emptyTurnError() {
	return new StreamFailureError("Claude returned nothing.", { kind: "invalid_request" });
}

function unsupportedClaudeVersion(version?: string) {
	return new StreamFailureError(
		`Claude Code ${minimumClaudeCodeVersion} or later is required (${version ? `reported: ${version}` : "Prime cannot confirm the version"})`,
		{ kind: "invalid_request" },
	);
}

const modelVersionRefusal =
	/^Claude Code \d+\.\d+\.\d+ does not support this model; version \d+\.\d+\.\d+ or newer is required\. Run ['"]claude update['"]/;

function closeSession(id: string) {
	const entry = sessions.get(id);
	if (!entry) return;
	entry.keepalive.cancel();
	for (const controller of entry.running) controller.abort();
	sessions.delete(id);
}
registerSessionResourceCleanup((id) => {
	if (id !== undefined) closeSession(id);
	else for (const key of sessions.keys()) closeSession(key);
});

function budgetError(maxBudgetUsd: number | undefined): StreamFailureError {
	return new StreamFailureError(
		`Claude stopped at the query budget${maxBudgetUsd === undefined ? "" : ` ($${maxBudgetUsd})`}.`,
		{ kind: "permission" },
	);
}

function primeServer(tools: ReturnType<typeof aliasPrimeTools>) {
	const server = new McpServer({ name: "prime", version: "1" }, { capabilities: { tools: {} } });
	server.server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: [...tools].map(([name, t]) => ({
			name,
			description: t.description,
			inputSchema: t.parameters,
			_meta: { "anthropic/alwaysLoad": true },
		})),
	}));
	server.server.setRequestHandler(CallToolRequestSchema, () => ({
		isError: true,
		content: [{ type: "text", text: "Only Prime executes tools." }],
	}));
	return server;
}
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
function historyHash(model: Model<string>, context: Context, messages: Context["messages"]) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				model.provider,
				model.api,
				model.id,
				context.systemPrompt ?? "",
				(context.tools ?? []).map((t) => [t.name, t.description, t.parameters]),
				messages.map((m) =>
					m.role === "toolResult" ? [m.role, m.toolCallId, m.toolName, m.isError, m.content] : [m.role, m.content],
				),
			]),
		)
		.digest("hex");
}
function resumePoint(model: Model<string>, context: Context, profile: string) {
	let index = context.messages.length - 1;
	while (index >= 0 && context.messages[index].role !== "assistant") index--;
	const m = context.messages[index];
	if (
		m?.role !== "assistant" ||
		m.provider !== model.provider ||
		m.api !== model.api ||
		m.model !== model.id ||
		!["stop", "length", "toolUse"].includes(m.stopReason)
	)
		return;
	if (typeof m.responseId !== "string") return;
	const calls = m.content.filter((block) => block.type === "toolCall");
	let matched = 0;
	for (const tail of context.messages.slice(index + 1)) {
		if (tail.role === "user") continue;
		if (tail.role !== "toolResult" || tail.toolCallId !== calls[matched++]?.id) return;
	}
	if (matched !== calls.length) return;
	const parts = m.responseId.split(".");
	if (
		(parts.length === 3 || parts.length === 4) &&
		(parts[3] ?? "default") === profile &&
		uuid.test(parts[0]) &&
		uuid.test(parts[1]) &&
		parts[2] === historyHash(model, context, context.messages.slice(0, index + 1))
	)
		return { resume: parts[0], resumeSessionAt: parts[1], index };
}
type Block = Exclude<SDKUserMessage["message"]["content"], string>[number];
function imageBlock(part: { mimeType: string; data: string }) {
	const media = part.mimeType;
	if (media !== "image/png" && media !== "image/jpeg" && media !== "image/gif" && media !== "image/webp")
		throw new StreamFailureError(`Unsupported image type ${media}`, { kind: "invalid_request" });
	return { type: "image", source: { type: "base64", media_type: media, data: part.data } } as const;
}
function promptFor(messages: Context["messages"], resumed: boolean): SDKUserMessage {
	const content: Block[] = [];
	for (const msg of messages) {
		if (resumed && msg.role === "toolResult") {
			content.push({
				type: "tool_result",
				tool_use_id: msg.toolCallId,
				is_error: msg.isError,
				content: msg.content.map((p) => (p.type === "image" ? imageBlock(p) : { type: "text", text: p.text })),
			});
			continue;
		}
		if (!resumed && messages.length > 1)
			content.push({
				type: "text",
				text: msg.role === "toolResult" ? `Tool result ${msg.toolName} (${msg.toolCallId}):` : `${msg.role}:`,
			});
		if (typeof msg.content === "string") content.push({ type: "text", text: msg.content });
		else
			for (const part of msg.content) {
				if (part.type === "text") content.push({ type: "text", text: part.text });
				else if (part.type === "image") content.push(imageBlock(part));
				else if (part.type === "toolCall") content.push({ type: "text", text: JSON.stringify(part) });
			}
	}
	return { type: "user", parent_tool_use_id: null, message: { role: "user", content } };
}

export class ClaudeSdkProvider {
	constructor(
		private readonly agentDir: string,
		private readonly query: ClaudeQuery = defaultQuery,
	) {}
	extension: ExtensionFactory = (pi) => {
		let missingAuthMessage = "";
		try {
			const settings = readClaudeSettings(this.agentDir);
			if (!settings.enabled) return;
			resolveClaudeExecutable(settings.claudePath);
		} catch (error) {
			missingAuthMessage = error instanceof Error ? error.message : String(error);
		}
		const owner: SessionWork & { readonly provider: ClaudeSdkProvider } = {
			provider: this,
			running: new Set<AbortController>(),
			keepalive: new ClaudeCacheKeepalive(),
		};
		let ownerId: string | undefined;
		pi.registerProvider("claude-sdk", {
			api: "claude-agent-sdk",
			modelsFrom: "anthropic",
			baseUrl: "https://claude-sdk.invalid",
			// An empty value clears the previous registration; undefined would preserve it.
			apiKey: missingAuthMessage ? "" : "local-claude",
			missingAuthMessage,
			streamSimple: (model, context, options) => {
				const id = options?.sessionId;
				const session = (id ? sessions.get(id) : undefined) ?? owner;
				return session.provider.streamSimple(model, context, options, session);
			},
		});
		const cancelKeepalive = () => owner.keepalive.cancel();
		registerClaudeSdkCommand(pi, this.agentDir, !!missingAuthMessage, cancelKeepalive);
		pi.on("session_start", (_event, ctx) => {
			owner.getNotify = () => {
				try {
					return ctx.hasUI ? (text) => ctx.ui.notify(text, "warning") : undefined;
				} catch {
					// A stale ctx (session replaced or disposed) has no UI to warn; the snapshot is still recorded.
					return undefined;
				}
			};
			owner.getSelection = () => ({ model: ctx.model, level: pi.getThinkingLevel() });
			ownerId = ctx.sessionManager.getSessionId();
			sessions.set(ownerId, owner);
		});
		pi.on("model_select", cancelKeepalive);
		pi.on("agent_start", cancelKeepalive);
		pi.on("turn_start", cancelKeepalive);
		pi.on("session_before_compact", cancelKeepalive);
		pi.on("session_compact", cancelKeepalive);
		pi.on("session_before_tree", cancelKeepalive);
		pi.on("session_tree", cancelKeepalive);
		pi.on("agent_end", ({ messages }, ctx) => {
			// FR-34: RLM child sessions (depth above 0) keep no cache warm; only sessions the user works in do.
			const header = ctx.sessionManager.getHeader();
			if (!header || (header.rlmDepth ?? (header.parentSession ? 1 : 0)) !== 0) return;
			for (let i = messages.length - 1; i >= 0; i--) {
				const message = messages[i];
				if (message.role === "assistant") {
					owner.keepalive.schedule(message);
					break;
				}
			}
		});
		pi.on("session_shutdown", (event) => {
			owner.keepalive.cancel();
			if (event.reason === "reload") pi.unregisterProvider("claude-sdk");
			if (ownerId !== undefined && sessions.get(ownerId) === owner) closeSession(ownerId);
			else for (const controller of owner.running) controller.abort();
		});
	};
	streamSimple = (
		model: Model<string>,
		context: Context,
		options?: SimpleStreamOptions,
		session?: SessionWork,
	): AssistantMessageEventStream => {
		const stream = createAssistantMessageEventStream();
		void this.run(stream, model, context, options, session);
		return stream;
	};
	private async run(
		stream: AssistantMessageEventStream,
		model: Model<string>,
		context: Context,
		options?: SimpleStreamOptions,
		session?: SessionWork,
	) {
		const msg: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const ctrl = new AbortController(),
			abort = () => ctrl.abort();
		const primeSessionId = options?.sessionId;
		const note = primeSessionId ? limitedSessionNotes.get(primeSessionId) : undefined;
		if (primeSessionId) limitedSessionNotes.delete(primeSessionId);
		const keepalive = primeSessionId && sessions.get(primeSessionId) === session ? session?.keepalive : undefined;
		const indices = new Map<number, number>();
		const captured = new Map<string, ToolCall>();
		const toolOrder = new Map<string, number>();
		let hold: Promise<void> | undefined;
		let releaseHold: (() => void) | undefined;
		const release = () => {
			releaseHold?.();
			hold = undefined;
			releaseHold = undefined;
		};
		session?.running.add(ctrl);
		options?.signal?.addEventListener("abort", abort, { once: true });
		ctrl.signal.addEventListener("abort", release, { once: true });
		let server: McpServer | undefined;
		let releaseSlot: (() => void) | undefined;
		try {
			if (options?.signal?.aborted) ctrl.abort();
			ctrl.signal.throwIfAborted();
			const initialSettings = readTurnSettings(this.agentDir);
			const { maxConcurrentQueries } = initialSettings;
			const family = claudeModelFamily(model.id);
			const initialList = initialSettings.modelProfiles?.[family];
			const listed = listedProfiles(initialSettings);
			const candidates = initialList ? initialList.map((name) => listed.find((p) => p.name === name)!) : listed;
			const currentRoute = (settings: ClaudeSettings) => {
				if (!initialList) return;
				const list = settings.modelProfiles?.[family];
				const current = listedProfiles(settings);
				return candidates.filter(
					(p) =>
						(!list || list.includes(p.name)) &&
						current.some((c) => c.name === p.name && claudeFolderKey(c) === claudeFolderKey(p)),
				);
			};
			const settingsChanged = () =>
				new StreamFailureError("claude-sdk.json changed during this call; send the message again.", {
					kind: "invalid_request",
				});
			const maxQueries = candidates.length + 1;
			let queriesStarted = 0;
			const tried = new Set<string>();
			const snapshots = new Map<string, ReturnType<typeof readFallbackLimits>>();
			const snapshotErrors = new Set<string>();
			let movingFrom: ClaudeLimitRejection | undefined;
			function limitedError(settings: ClaudeSettings) {
				const cooling = (initialList ? candidates : listedProfiles(settings)).flatMap((p) => {
					const mark = profileExhaustion.live(p, family, Date.now());
					return mark ? [{ name: p.name, reset: mark.reportedReset }] : [];
				});
				const reset = Math.min(...cooling.map((p) => p.reset));
				if (Number.isFinite(reset)) {
					const names = initialList && !tried.size ? cooling.map((p) => p.name) : [...tried];
					return new StreamFailureError(
						`Claude usage limit reached for profiles ${names.join(", ")}. Resets at ${new Date(reset).toISOString()}.`,
						{ kind: "rate_limit", retryAfterMs: reset - Date.now() },
					);
				}
				appendAssistantMessageDiagnostic(msg, {
					type: "claude_sdk_profile_limited",
					details: { profiles: [...tried] },
					timestamp: Date.now(),
				});
				return new StreamFailureError("Claude usage limit reached.", { kind: "rate_limit" });
			}
			const loadSnapshot = (profile: string) => {
				try {
					snapshots.set(profile, readFallbackLimits(this.agentDir, profile));
				} catch (error) {
					snapshots.delete(profile);
					if (!snapshotErrors.has(profile))
						appendAssistantMessageDiagnostic(msg, {
							type: "claude_sdk_limits_error",
							error: { message: formatStreamFailureMessage(error) },
							details: { profile },
							timestamp: Date.now(),
						});
					snapshotErrors.add(profile);
				}
			};
			const choose = (settings: ClaudeSettings, record?: ProfileRecord) => {
				if (record?.pinned) {
					if (movingFrom) throw movingFrom;
					return selectProfile(settings, record);
				}
				const route = currentRoute(settings);
				if (movingFrom && !settings.profileFallback) throw movingFrom;
				if (route && !route.length && !movingFrom) throw settingsChanged();
				if (!initialSettings.profileFallback || !settings.profileFallback)
					return selectProfile(settings, record, route);
				if (note && !tried.size && (!initialList || initialList.includes(note.profile))) tried.add(note.profile);
				snapshots.clear();
				for (const profile of route ?? listedProfiles(settings)) loadSnapshot(profile.name);
				const { order, available, lastResort } = fallbackOrder(
					route ? { profiles: route } : settings,
					candidates,
					family,
					tried,
					snapshots,
					Date.now(),
				);
				if (!order.length && !movingFrom) return selectProfile(settings, record);
				const stored = order.find((p) => p.name === record?.profile);
				const eligible = order.find(available);
				const current = stored && available(stored) && !lastResort.has(stored.name) ? stored : undefined;
				const profile = current ?? eligible ?? (!movingFrom && !note ? (stored ?? order[0]) : undefined);
				if (!profile) {
					if (route && movingFrom && candidates.some(available)) throw settingsChanged();
					throw limitedError(settings);
				}
				const selected = selectProfile(settings, record, route?.length ? route : undefined);
				const from = movingFrom?.profile.name ?? stored?.name;
				const reason = movingFrom
					? (movingFrom.observation.rateLimitType ?? "unknown")
					: ((note && from === note.profile ? note.reason : undefined) ??
						(stored && profileExhaustion.live(stored, family, Date.now())?.reason) ??
						"overage");
				return {
					profile,
					removed: selected.removed,
					routedFrom: movingFrom ? undefined : selected.routedFrom,
					...(from && from !== profile.name ? { move: { from, reason } } : {}),
				};
			};
			const preflightPath = resolveClaudeExecutable(initialSettings.claudePath);
			// Older clients can exit before acknowledging settings on stdin or reporting a version.
			const preflight = await readClaudeVersion(preflightPath, ctrl.signal);
			ctrl.signal.throwIfAborted();
			if ("version" in preflight && (comparePackageVersions(preflight.version, minimumClaudeCodeVersion) ?? 0) < 0)
				throw unsupportedClaudeVersion(preflight.version);
			const slot = claudeQueryLimit.acquire(maxConcurrentQueries, ctrl.signal);
			if (typeof slot === "function") releaseSlot = slot;
			else {
				releaseSlot = await slot;
				// Refusal check only: a file broken while this turn waited fails here, before any start.
				readTurnSettings(this.agentDir);
			}
			const tools = aliasPrimeTools(context.tools ?? []);
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			const capped = (message: string) => /Claude's response exceeded the \d+ output token maximum\./.test(message);
			const recordLimit = (profile: string, info: SDKRateLimitInfo) => {
				try {
					recordClaudeLimit(this.agentDir, profile, info, session?.getNotify?.());
				} catch (error) {
					appendAssistantMessageDiagnostic(msg, {
						type: "claude_sdk_limits_error",
						error: { message: formatStreamFailureMessage(error) },
						timestamp: Date.now(),
					});
				}
			};
			let replayOn: { profile: ClaudeProfile; pinned: boolean } | undefined;
			let secondQuery:
				| "replay"
				| {
						readonly resume: string;
						readonly profile: ClaudeProfile;
						readonly pinned: boolean;
						readonly configDir?: string;
				  }
				| undefined;
			stream.push({ type: "start", partial: msg });
			for (;;) {
				ctrl.signal.throwIfAborted();
				if (queriesStarted >= maxQueries) {
					const settings = readTurnSettings(this.agentDir);
					if (
						movingFrom &&
						(!settings.profileFallback ||
							(primeSessionId && readClaudeProfileRecord(this.agentDir, primeSessionId)?.pinned))
					)
						throw movingFrom;
					throw limitedError(settings);
				}
				const recovery = secondQuery && secondQuery !== "replay" ? secondQuery : undefined;
				const { profile, pinned, removed, settings, move, routedFrom } = recovery
					? {
							profile: recovery.profile,
							pinned: recovery.pinned,
							removed: undefined,
							routedFrom: undefined,
							move: undefined,
							settings: readTurnSettings(this.agentDir),
						}
					: await selectClaudeProfile(
							this.agentDir,
							primeSessionId,
							secondQuery === "replay" && !movingFrom
								? (settings, record) => {
										if (replayOn && !replayOn.pinned && !record?.pinned) {
											const route = currentRoute(settings);
											if (route && !route.some((p) => p.name === replayOn?.profile.name))
												throw settingsChanged();
											if (route)
												return record
													? selectProfile(settings, record, route)
													: { profile: replayOn.profile };
											// With fallback, that profile can differ from the active one, which can be cooling.
											if (!record && initialSettings.profileFallback && settings.profileFallback) {
												const folder = claudeFolderKey(replayOn.profile);
												const same = listedProfiles(settings).find((p) => claudeFolderKey(p) === folder);
												if (same) return { profile: same };
											}
										}
										return selectProfile(settings, record);
									}
								: choose,
						);
				ctrl.signal.throwIfAborted();
				if (recovery && !pinned && initialList && !currentRoute(settings)?.some((p) => p.name === profile.name))
					throw settingsChanged();
				if (
					recovery &&
					(!settings.emptyTurnRecovery ||
						!listedProfiles(settings).some(
							(p) => p.name === profile.name && claudeConfigDir(p) === recovery.configDir,
						))
				)
					throw emptyTurnError();
				const routing = initialSettings.profileFallback && settings.profileFallback && !pinned;
				if (routedFrom || move) {
					const from = routedFrom ?? move?.from;
					appendAssistantMessageDiagnostic(msg, {
						type: routedFrom ? "claude_sdk_profile_routed" : "claude_sdk_profile_fallback",
						details: { from, to: profile.name, ...(routedFrom ? { family } : { reason: move?.reason }) },
						timestamp: Date.now(),
					});
					if (primeSessionId && sessions.get(primeSessionId) === session)
						session?.getNotify?.()?.(
							`Claude SDK profile ${routedFrom ? "routed" : "fallback"}: ${from} → ${profile.name}.`,
						);
				}
				movingFrom = undefined;
				tried.add(profile.name);
				const previousCost = recovery ? { ...msg.usage.cost } : undefined;
				const attemptUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
				const path = resolveClaudeExecutable(settings.claudePath);
				const installed = path === preflightPath ? preflight : await readClaudeVersion(path, ctrl.signal);
				ctrl.signal.throwIfAborted();
				if (
					"version" in installed &&
					(comparePackageVersions(installed.version, minimumClaudeCodeVersion) ?? 0) < 0
				)
					throw unsupportedClaudeVersion(installed.version);
				const debugFile = settings.debugLogging ? join(this.agentDir, "claude-sdk", "debug.log") : undefined;
				if (debugFile) mkdirSync(join(this.agentDir, "claude-sdk"), { recursive: true, mode: 0o700 });
				const fallbackModel = settings.fallbackModel === model.id ? undefined : settings.fallbackModel;

				if (removed)
					appendAssistantMessageDiagnostic(msg, {
						type: "claude_sdk_profile_removed",
						details: { removed, profile: profile.name },
						timestamp: Date.now(),
					});
				const point = secondQuery || move ? undefined : resumePoint(model, context, profile.name);
				const onLimit = (info: SDKRateLimitInfo) => {
					recordLimit(profile.name, info);
					if (info.status !== "rejected" || info.isUsingOverage === true) return;
					if (routing) loadSnapshot(profile.name);
					return new ClaudeLimitRejection(profile, info);
				};
				server = primeServer(tools);
				const level = options?.reasoning;
				const attempt = new AbortController(),
					abortAttempt = () => attempt.abort(),
					abortIdleAttempt = () => {
						release();
						abortAttempt();
					};
				const sdkOptions: Options = {
					...(point
						? { resume: point.resume, resumeSessionAt: point.resumeSessionAt, forkSession: true }
						: recovery
							? { resume: recovery.resume }
							: {}),
					pathToClaudeCodeExecutable: path,
					model: model.id,
					effort: level === "minimal" ? "low" : level === "off" ? undefined : level,
					thinking: !level || level === "off" ? { type: "disabled" } : undefined,
					systemPrompt: context.systemPrompt ?? "",
					tools: [],
					settingSources: [],
					strictMcpConfig: true,
					settingsDelivery: "initialize",
					settings: {
						disableClaudeAiConnectors: true,
						...(settings.transcriptRetentionDays === undefined
							? {}
							: { cleanupPeriodDays: settings.transcriptRetentionDays }),
					},
					...(settings.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: settings.maxBudgetUsd }),
					...(fallbackModel ? { fallbackModel } : {}),
					...(debugFile ? { debug: true, debugFile } : {}),
					verbatimPrompts: true,
					maxTurns: 1,
					includePartialMessages: true,
					env: claudeChildEnv(maxTokens, profile.config_dir),
					abortController: attempt,
					mcpServers: { prime: { type: "sdk", name: "prime", instance: server } },
					hooks: {
						PreToolUse: [
							{
								hooks: [
									async (input, id) => {
										if (
											input.hook_event_name === "PreToolUse" &&
											input.tool_name.startsWith(primeMcpPrefix)
										) {
											const tool = tools.get(input.tool_name.slice(primeMcpPrefix.length));
											const args = input.tool_input;
											if (tool && id && args !== null && typeof args === "object" && !Array.isArray(args))
												captured.set(id, {
													type: "toolCall",
													id,
													name: tool.name,
													arguments: repairToolInput(args as Record<string, unknown>, tool.parameters),
												});
										}
										// An early denial cancels generation of later parallel calls. Release at the raw message boundary, not at an assistant block.
										await hold;
										return {
											hookSpecificOutput: {
												hookEventName: "PreToolUse",
												permissionDecision: "deny",
												permissionDecisionReason: "Prime runs tools after the turn.",
											},
										};
									},
								],
							},
						],
					},
				};
				let sessionId: string | undefined, assistantUuid: string | undefined;
				let cacheTierUsage: Parameters<typeof writesOneHourTier>[0];
				let answeredModel = model.id;
				let startedAt = Date.now();
				let limitAfterTools = false,
					completed = false;
				let query: ReturnType<ClaudeQuery> | undefined;
				let rejection: ClaudeLimitRejection | undefined;
				let allowPrompt!: (allowed: boolean) => void;
				const versionAccepted = new Promise<boolean>((resolve) => {
					allowPrompt = resolve;
				});
				ctrl.signal.addEventListener("abort", abortAttempt, { once: true });
				try {
					const prompt = recovery
						? promptFor([{ role: "user", content: recoveryNudge, timestamp: Date.now() }], false)
						: promptFor(point ? context.messages.slice(point.index + 1) : context.messages, !!point);
					startedAt = Date.now();
					queriesStarted++;
					query = this.query({
						prompt: (async function* () {
							if (await versionAccepted) yield prompt;
						})(),
						options: sdkOptions,
					});
					let version: string | undefined;
					try {
						version = (
							await guardClaudeInit(query.initializationResult(), settings.idleTimeoutSeconds, abortIdleAttempt)
						).claude_code_version;
					} catch (error) {
						allowPrompt(false);
						ctrl.signal.throwIfAborted();
						// An idle timeout aborted the attempt; there is no startup result to read.
						if (attempt.signal.aborted) throw error;
						// The CLI can emit a startup failure result before the SDK rejects its control response.
						let rejection: StreamFailureError | undefined;
						let startupError = error;
						try {
							for await (const m of guardClaudeStream(query, settings.idleTimeoutSeconds, abortIdleAttempt)) {
								if (m.type === "rate_limit_event") rejection = onLimit(m.rate_limit_info) ?? rejection;
								if (m.type === "assistant" && m.error === "authentication_failed")
									throw new StreamFailureError(loginError(profile), {
										kind: "permission",
										providerErrorType: m.error,
									});
								if (m.type === "result" && m.subtype !== "success") {
									if (m.subtype === "error_max_budget_usd") throw budgetError(settings.maxBudgetUsd);
									if (m.errors.length) {
										startupError = Error(m.errors.join("; "));
										break;
									}
								}
							}
						} catch (drainError) {
							startupError = drainError;
						}
						if (
							startupError instanceof StreamFailureError ||
							(startupError instanceof Error && modelVersionRefusal.test(startupError.message))
						)
							throw startupError;
						if (
							startupError instanceof Error &&
							/^(?:not logged in|Claude is not logged in)\b/i.test(startupError.message)
						)
							throw new StreamFailureError(loginError(profile), { kind: "permission" });
						throw rejection ?? startupError;
					}
					if ((comparePackageVersions(version ?? "", minimumClaudeCodeVersion) ?? -1) < 0)
						throw unsupportedClaudeVersion(version);
					ctrl.signal.throwIfAborted();
					allowPrompt(true);
					for await (const m of guardClaudeStream(query, settings.idleTimeoutSeconds, abortIdleAttempt)) {
						ctrl.signal.throwIfAborted();
						if (m.type === "assistant" && m.supersedes?.length) {
							// Stream deltas and hooks do not identify their owning assistant UUID.
							msg.content = [];
							throw Error("Claude superseded earlier output; discarding this turn");
						}
						if (m.type === "assistant" && m.error === "max_output_tokens") {
							release();
							assistantUuid = undefined;
							msg.stopReason = "length";
							completed = true;
							break;
						}
						if (m.type === "assistant" && m.error) {
							const error = m.error;
							const text = m.message.content
								.flatMap((block) => (block.type === "text" ? [block.text] : []))
								.join("\n");
							// Claude owns login. Prime's one auth retry cannot refresh it.
							const kind = [
								"authentication_failed",
								"oauth_org_not_allowed",
								"account_on_hold",
								"verification_required",
								"billing_error",
							].includes(error)
								? "permission"
								: error === "model_not_found"
									? "invalid_request"
									: classifyStreamFailure(error, undefined, text);
							throw new StreamFailureError(
								error === "authentication_failed"
									? loginError(profile)
									: text || formatStreamFailureMessage(Error(error)),
								{ kind: modelVersionRefusal.test(text) ? "invalid_request" : kind, providerErrorType: error },
							);
						}
						if (m.type === "assistant" && !m.parent_tool_use_id) {
							cacheTierUsage = m.message?.usage ?? cacheTierUsage;
							sessionId = m.session_id;
							assistantUuid = m.uuid;
							const answered = m.message?.model;
							if (answered) answeredModel = answered;
							if (
								fallbackModel &&
								answered &&
								answered !== model.id &&
								!msg.diagnostics?.some(
									(entry) => entry.type === "claude_sdk_fallback_model" && entry.details?.model === answered,
								)
							) {
								appendAssistantMessageDiagnostic(msg, {
									type: "claude_sdk_fallback_model",
									details: { model: answered },
									timestamp: Date.now(),
								});
							}
						}
						if (m.type === "rate_limit_event") {
							const rejection = onLimit(m.rate_limit_info);
							if (rejection) {
								release();
								throw rejection;
							}
							continue;
						}
						if (m.type === "result") {
							sessionId ??= m.session_id;
							cacheTierUsage ??= m.usage;
							release();
							if (m.subtype === "error_max_budget_usd") throw budgetError(settings.maxBudgetUsd);
							if (m.subtype === "error_max_turns" && captured.size) {
								limitAfterTools = true;
							} else if (m.subtype !== "success" || m.is_error) {
								throw Error(m.subtype === "success" ? m.result : m.errors.join("; ") || m.subtype);
							} else if (m.stop_reason === "max_tokens") {
								msg.stopReason = "length";
							}
							completed = true;
							continue;
						}
						if (m.type !== "stream_event") continue;
						const ev = m.event;
						const usage =
							ev.type === "message_start"
								? ev.message?.usage
								: ev.type === "message_delta"
									? ev.usage
									: undefined;
						if (usage) {
							attemptUsage.input = usage.input_tokens ?? attemptUsage.input;
							attemptUsage.output = usage.output_tokens ?? attemptUsage.output;
							attemptUsage.cacheRead = usage.cache_read_input_tokens ?? attemptUsage.cacheRead;
							attemptUsage.cacheWrite = usage.cache_creation_input_tokens ?? attemptUsage.cacheWrite;
							Object.assign(msg.usage, attemptUsage);
							msg.usage.totalTokens =
								msg.usage.input + msg.usage.output + msg.usage.cacheRead + msg.usage.cacheWrite;
							calculateCost(model, msg.usage);
							if (previousCost) {
								for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
									msg.usage.cost[key] += previousCost[key];
							}
						}

						if (ev.type === "message_start") {
							cacheTierUsage = ev.message?.usage;
							release();
							hold = new Promise<void>((resolve) => {
								releaseHold = resolve;
							});
							continue;
						}
						if (ev.type === "message_stop" || ev.type === "message_delta") {
							release();
							if (ev.type === "message_delta" && ev.delta.stop_reason === "max_tokens")
								msg.stopReason = "length";
							continue;
						}
						if (ev.type === "content_block_start") {
							const b = ev.content_block;
							const index = msg.content.length;
							if (b.type === "text" || b.type === "thinking") {
								indices.set(ev.index, index);
								if (b.type === "text") {
									msg.content.push({ type: "text", text: b.text });
									stream.push({ type: "text_start", contentIndex: index, partial: msg });
								} else {
									msg.content.push({ type: "thinking", thinking: b.thinking });
									stream.push({ type: "thinking_start", contentIndex: index, partial: msg });
								}
							} else if (b.type === "tool_use") toolOrder.set(b.id, ev.index);
							continue;
						}
						if (ev.type !== "content_block_delta" && ev.type !== "content_block_stop") continue;
						const index = indices.get(ev.index);
						if (index === undefined) continue;
						const b = msg.content[index];
						if (ev.type === "content_block_stop") {
							indices.delete(ev.index);
							if (b.type === "text")
								stream.push({ type: "text_end", contentIndex: index, content: b.text, partial: msg });
							else if (b.type === "thinking")
								stream.push({ type: "thinking_end", contentIndex: index, content: b.thinking, partial: msg });
							continue;
						}
						if (ev.delta.type === "text_delta" && b.type === "text") {
							b.text += ev.delta.text;
							stream.push({ type: "text_delta", contentIndex: index, delta: ev.delta.text, partial: msg });
						} else if (ev.delta.type === "thinking_delta" && b.type === "thinking") {
							b.thinking += ev.delta.thinking;
							stream.push({
								type: "thinking_delta",
								contentIndex: index,
								delta: ev.delta.thinking,
								partial: msg,
							});
						}
					}
				} catch (error) {
					allowPrompt(false);
					const message = error instanceof Error ? error.message : String(error);
					if (attempt.signal.aborted) throw error;
					if (error instanceof ClaudeLimitRejection && routing) rejection = error;
					else if (error instanceof StreamFailureError && error.info.kind === "rate_limit") throw error;
					else if (capped(message)) {
						assistantUuid = undefined;
						msg.stopReason = "length";
						completed = true;
					} else if (
						point &&
						!captured.size &&
						!msg.content.length &&
						/^(?:No conversation found with session ID|No message found with message\.uuid of)\b/.test(message)
					) {
						release();
						await server.close();
						replayOn = { profile, pinned };
						secondQuery = "replay";
						toolOrder.clear();
						appendAssistantMessageDiagnostic(msg, { type: "claude_sdk_resume_fallback", timestamp: Date.now() });
						continue;
					} else if (!limitAfterTools) throw error;
				} finally {
					ctrl.signal.removeEventListener("abort", abortAttempt);
					query?.close?.();
					// The SDK iterator is separate from the Query. Join the Query's cleanup before releasing its permit.
					await query?.return?.();
				}
				ctrl.signal.throwIfAborted();
				if (rejection) {
					const mark = cooldownForRejection(
						rejection.observation,
						snapshots.get(profile.name) ?? [],
						family,
						Date.now(),
					);
					if (mark) profileExhaustion.mark(profile, mark);
					if (msg.content.length || captured.size || recovery) {
						const current = readClaudeSettings(this.agentDir);
						if (
							!current.profileFallback ||
							(primeSessionId && readClaudeProfileRecord(this.agentDir, primeSessionId)?.pinned)
						)
							throw rejection;
						const route = currentRoute(current);
						const next = fallbackOrder(
							route ? { profiles: route } : current,
							candidates,
							family,
							new Set([profile.name]),
							new Map(),
							Date.now(),
						);
						if (primeSessionId && next.order.some(next.available)) {
							const reason = rejection.observation.rateLimitType ?? "unknown";
							limitedSessionNotes.set(primeSessionId, { profile: profile.name, reason });
							appendAssistantMessageDiagnostic(msg, {
								type: "claude_sdk_profile_limited",
								details: {
									profile: profile.name,
									rateLimitType: reason,
									resetsAt: rejection.observation.resetsAt,
								},
								timestamp: Date.now(),
							});
							throw new StreamFailureError("Claude usage limit reached on this profile.", {
								kind: "rate_limit",
							});
						}
						throw limitedError(current);
					}
					release();
					await server.close();
					indices.clear();
					toolOrder.clear();
					movingFrom = rejection;
					continue;
				}
				if (!completed) throw Error("Claude query ended without a result");
				const allToolsCaptured = [...toolOrder.keys()].every((id) => captured.has(id));
				if (msg.stopReason !== "length") {
					if (!allToolsCaptured) throw Error("Claude rejected a tool call before Prime could capture it");
					if (!captured.size && !msg.content.some((block) => block.type === "text" && block.text.length > 0)) {
						if (settings.emptyTurnRecovery && !secondQuery && sessionId && uuid.test(sessionId)) {
							release();
							await server.close();
							indices.clear();
							secondQuery = { resume: sessionId, profile, pinned, configDir: sdkOptions.env?.CLAUDE_CONFIG_DIR };
							continue;
						}
						throw emptyTurnError();
					}
					msg.stopReason = captured.size ? "toolUse" : "stop";
				}
				for (const call of [...captured.values()].sort(
					(a, b) => (toolOrder.get(a.id) ?? Infinity) - (toolOrder.get(b.id) ?? Infinity),
				)) {
					const contentIndex = msg.content.length;
					msg.content.push(call);
					stream.push({ type: "toolcall_start", contentIndex, partial: msg });
					stream.push({ type: "toolcall_end", toolCall: call, contentIndex, partial: msg });
				}
				if (allToolsCaptured && sessionId && assistantUuid && uuid.test(sessionId) && uuid.test(assistantUuid)) {
					msg.responseId = `${sessionId}.${assistantUuid}.${historyHash(model, context, [...context.messages, msg])}.${profile.name}`;
					const eligible =
						primeSessionId && keepalive && settings.cacheKeepalive && writesOneHourTier(cacheTierUsage);
					if (eligible && (!fallbackModel || answeredModel === model.id)) {
						const { abortController: _abort, hooks: _hooks, mcpServers: _servers, ...shape } = sdkOptions;
						const beatOptions = {
							...shape,
							model: answeredModel,
							resume: sessionId,
							resumeSessionAt: assistantUuid,
						};
						const matchesSession = () => {
							const record = readClaudeProfileRecord(this.agentDir, primeSessionId);
							const current = session?.getSelection?.();
							return (
								record?.profile === profile.name &&
								record.pinned === pinned &&
								current?.model?.api === model.api &&
								modelsAreEqual(current.model, model) &&
								current.level === (level ?? "off")
							);
						};
						keepalive.candidates.set(msg, {
							startedAt,
							beat: (signal, expiresAt) =>
								runCacheBeat(
									this.query,
									this.agentDir,
									beatOptions,
									profile.name,
									pinned,
									matchesSession,
									() => primeServer(tools),
									signal,
									expiresAt,
								),
						});
					} else if (eligible) {
						getLogger("claude-sdk.keepalive").info(
							"Skipping cache keepalive: a different model answered with fallback configured",
							{ selectedModel: model.id, answeredModel },
						);
					}
				}
				stream.push({
					type: "done",
					reason: msg.stopReason,
					message: msg,
				});
				break;
			}
		} catch (error) {
			msg.stopReason = ctrl.signal.aborted ? "aborted" : "error";
			const failure =
				error instanceof Error && !(error instanceof StreamFailureError) && modelVersionRefusal.test(error.message)
					? new StreamFailureError(error.message, { kind: "invalid_request" })
					: error;
			msg.errorMessage = formatStreamFailureMessage(failure);
			recordStreamFailure(model, msg, failure);
			stream.push({ type: "error", reason: msg.stopReason, error: msg });
		} finally {
			release();
			session?.running.delete(ctrl);
			options?.signal?.removeEventListener("abort", abort);
			ctrl.signal.removeEventListener("abort", release);
			stream.end();
			try {
				await server?.close();
			} finally {
				releaseSlot?.();
			}
		}
	}
}
