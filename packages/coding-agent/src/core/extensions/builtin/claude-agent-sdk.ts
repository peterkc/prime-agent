/*!
 * Adapted from rynfar/meridian src/proxy/server.ts at commit 510da1d9 (MIT, per its README).
 * Adapted from rynfar/meridian src/proxy/query.ts at commit 510da1d9 (MIT, per its README).
 * Adapted from rynfar/meridian src/proxy/turnOutcome.ts at commit 510da1d9 (MIT, per its README).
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
import { join, resolve } from "node:path";
import type {
	Options,
	SDKMessage,
	SDKRateLimitInfo,
	SDKUserMessage,
	query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	appendAssistantMessageDiagnostic,
	type Context,
	calculateCost,
	classifyStreamFailure,
	createAssistantMessageEventStream,
	formatStreamFailureMessage,
	type Model,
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
import { readClaudeSettings } from "./claude-agent-sdk-config.js";
import {
	claudeChildEnv,
	claudeQueryLimit,
	recordClaudeLimit,
	resolveClaudeExecutable,
} from "./claude-agent-sdk-ops.js";
import { guardClaudeInit, guardClaudeStream } from "./claude-agent-sdk-stream-guard.js";
import { aliasPrimeTools, primeMcpPrefix, repairToolInput } from "./claude-agent-sdk-tool-input.js";

type Query = (args: { options: Options; prompt: AsyncIterable<SDKUserMessage> }) => AsyncIterable<SDKMessage> & {
	initializationResult(): Promise<{ claude_code_version?: string }>;
	close?(): void;
	return?(): Promise<IteratorResult<SDKMessage, void>>;
};
const defaultQuery: Query = (args) => {
	// FR-1: load only on the first turn; Bun's bundler needs a literal require.
	const sdk: { query: typeof sdkQuery } =
		typeof require === "function"
			? require("@anthropic-ai/claude-agent-sdk")
			: createRequire(import.meta.url)("@anthropic-ai/claude-agent-sdk");
	return sdk.query(args);
};
interface SessionWork {
	readonly running: Set<AbortController>;
	getNotify?: () => ((text: string) => void) | undefined;
}
const sessions = new Map<string, SessionWork & { readonly provider: ClaudeSdkProvider }>();

const modelVersionRefusal =
	/^Claude Code \d+\.\d+\.\d+ does not support this model; version \d+\.\d+\.\d+ or newer is required\. Run ['"]claude update['"]/;

function readTurnSettings(agentDir: string) {
	const settings = readClaudeSettings(agentDir);
	if (!settings.enabled)
		throw new StreamFailureError(
			`claude-sdk is switched off in ${resolve(agentDir, "claude-sdk.json")}. Run /reload.`,
			{
				kind: "invalid_request",
			},
		);
	return settings;
}

function closeSession(id: string) {
	const entry = sessions.get(id);
	if (!entry) return;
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
function resumePoint(model: Model<string>, context: Context) {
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
		parts.length === 3 &&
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
		private readonly query: Query = defaultQuery,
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
		registerClaudeSdkCommand(pi, this.agentDir, !!missingAuthMessage);
		pi.on("session_start", (_event, ctx) => {
			owner.getNotify = () => {
				try {
					return ctx.hasUI ? (text) => ctx.ui.notify(text, "warning") : undefined;
				} catch {
					// A stale ctx (session replaced or disposed) has no UI to warn; the snapshot is still recorded.
					return undefined;
				}
			};
			ownerId = ctx.sessionManager.getSessionId();
			sessions.set(ownerId, owner);
		});
		pi.on("session_shutdown", (event) => {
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
			let settings = readTurnSettings(this.agentDir);
			const slot = claudeQueryLimit.acquire(settings.maxConcurrentQueries, ctrl.signal);
			if (typeof slot === "function") releaseSlot = slot;
			else {
				releaseSlot = await slot;
				settings = readTurnSettings(this.agentDir);
			}
			const path = resolveClaudeExecutable(settings.claudePath);
			const debugFile = settings.debugLogging ? join(this.agentDir, "claude-sdk", "debug.log") : undefined;
			if (debugFile) mkdirSync(join(this.agentDir, "claude-sdk"), { recursive: true, mode: 0o700 });
			const tools = aliasPrimeTools(context.tools ?? []);
			const maxTokens = options?.maxTokens ?? model.maxTokens;
			const capped = (message: string) => /Claude's response exceeded the \d+ output token maximum\./.test(message);
			const recordLimit = (info: SDKRateLimitInfo) => {
				try {
					recordClaudeLimit(this.agentDir, "default", info, session?.getNotify?.());
				} catch (error) {
					appendAssistantMessageDiagnostic(msg, {
						type: "claude_sdk_limits_error",
						error: { message: formatStreamFailureMessage(error) },
						timestamp: Date.now(),
					});
				}
			};
			const fallbackModel = settings.fallbackModel === model.id ? undefined : settings.fallbackModel;
			let point = resumePoint(model, context);
			stream.push({ type: "start", partial: msg });
			for (;;) {
				ctrl.signal.throwIfAborted();
				server = primeServer(tools);
				const level = options?.reasoning;
				const attempt = new AbortController(),
					abortAttempt = () => attempt.abort(),
					abortIdleAttempt = () => {
						release();
						abortAttempt();
					};
				const sdkOptions: Options = {
					...(point ? { resume: point.resume, resumeSessionAt: point.resumeSessionAt, forkSession: true } : {}),
					pathToClaudeCodeExecutable: path,
					model: model.id,
					effort: level === "minimal" ? "low" : level === "off" ? undefined : level,
					thinking: !level || level === "off" ? { type: "disabled" } : undefined,
					systemPrompt: context.systemPrompt ?? "",
					tools: [],
					settingSources: [],
					strictMcpConfig: true,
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
					env: claudeChildEnv(maxTokens),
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
				let limitAfterTools = false,
					completed = false;
				let query: ReturnType<Query> | undefined;
				let allowPrompt!: (allowed: boolean) => void;
				const versionAccepted = new Promise<boolean>((resolve) => {
					allowPrompt = resolve;
				});
				ctrl.signal.addEventListener("abort", abortAttempt, { once: true });
				try {
					const prompt = promptFor(point ? context.messages.slice(point.index + 1) : context.messages, !!point);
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
						for await (const m of guardClaudeStream(query, settings.idleTimeoutSeconds, abortIdleAttempt)) {
							if (m.type === "rate_limit_event") recordLimit(m.rate_limit_info);
							if (m.type === "result" && m.subtype !== "success") {
								if (m.subtype === "error_max_budget_usd") throw budgetError(settings.maxBudgetUsd);
								if (m.errors.length) throw Error(m.errors.join("; "));
							}
						}
						throw error;
					}
					if ((comparePackageVersions(version ?? "", "2.1.248") ?? -1) < 0)
						throw new StreamFailureError(
							`Claude Code 2.1.248 or later is required for verbatim prompts (${version ? `reported: ${version}` : "Prime cannot confirm the version"})`,
							{ kind: "invalid_request" },
						);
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
									: classifyStreamFailure(error);
							const text = m.message.content
								.flatMap((block) => (block.type === "text" ? [block.text] : []))
								.join("\n");
							throw new StreamFailureError(
								error === "authentication_failed"
									? "Claude is not logged in. Run claude auth login."
									: text || formatStreamFailureMessage(Error(error)),
								{ kind: modelVersionRefusal.test(text) ? "invalid_request" : kind, providerErrorType: error },
							);
						}
						if (m.type === "assistant" && !m.parent_tool_use_id) {
							sessionId = m.session_id;
							assistantUuid = m.uuid;
							const answered = m.message?.model;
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
							recordLimit(m.rate_limit_info);
							continue;
						}
						if (m.type === "result") {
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
							msg.usage.input = usage.input_tokens ?? msg.usage.input;
							msg.usage.output = usage.output_tokens ?? msg.usage.output;
							msg.usage.cacheRead = usage.cache_read_input_tokens ?? msg.usage.cacheRead;
							msg.usage.cacheWrite = usage.cache_creation_input_tokens ?? msg.usage.cacheWrite;
							msg.usage.totalTokens =
								msg.usage.input + msg.usage.output + msg.usage.cacheRead + msg.usage.cacheWrite;
							calculateCost(model, msg.usage);
						}

						if (ev.type === "message_start") {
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
					if (capped(message)) {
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
						point = undefined;
						toolOrder.clear();
						msg.diagnostics = [{ type: "claude_sdk_resume_fallback", timestamp: Date.now() }];
						continue;
					} else if (!limitAfterTools) throw error;
				} finally {
					ctrl.signal.removeEventListener("abort", abortAttempt);
					query?.close?.();
					// The SDK iterator is separate from the Query. Join the Query's cleanup before releasing its permit.
					await query?.return?.();
				}
				ctrl.signal.throwIfAborted();
				if (!completed) throw Error("Claude query ended without a result");
				const allToolsCaptured = [...toolOrder.keys()].every((id) => captured.has(id));
				if (msg.stopReason !== "length") {
					if (!allToolsCaptured) throw Error("Claude rejected a tool call before Prime could capture it");
					if (!captured.size && !msg.content.some((block) => block.type === "text" && block.text.length > 0))
						throw new StreamFailureError("Claude returned nothing.", { kind: "invalid_request" });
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
				if (allToolsCaptured && sessionId && assistantUuid && uuid.test(sessionId) && uuid.test(assistantUuid))
					msg.responseId = `${sessionId}.${assistantUuid}.${historyHash(model, context, [...context.messages, msg])}`;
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
