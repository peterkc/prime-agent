/*!
 * Adapted from rynfar/meridian src/proxy/cacheKeepalive.ts at commit 510da1d9 (MIT, per its README)
 * Adapted from rynfar/meridian src/proxy/cacheKeepaliveRunner.ts at commit 510da1d9 (MIT, per its README)
 * Adapted from rynfar/meridian src/proxy/cacheKeepalive.ts at commit 4c345af6.
 *
 * MIT License
 *
 * Copyright (c) 2026 Trevor Walker
 * (per the upstream LICENSE added after 510da1d9).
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
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { type AssistantMessage, getLogger } from "@earendil-works/pi-ai";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { comparePackageVersions } from "../../../utils/version-check.js";
import { readClaudeSettings } from "./claude-agent-sdk-config.js";
import {
	claudeModelFamily,
	drawsExtraUsage,
	profileExhaustion,
	readFallbackLimits,
} from "./claude-agent-sdk-fallback.js";
import {
	claudeBeatLimit,
	claudeQueryLimit,
	minimumClaudeCodeVersion,
	readClaudeVersion,
	resolveClaudeExecutable,
} from "./claude-agent-sdk-ops.js";
import { claudeConfigDir, listedProfiles } from "./claude-agent-sdk-profiles.js";
import { guardClaudeInit, guardClaudeStream } from "./claude-agent-sdk-stream-guard.js";

export type ClaudeQuery = (args: {
	options: Options;
	prompt: AsyncIterable<SDKUserMessage>;
}) => AsyncIterable<SDKMessage> & {
	initializationResult(): Promise<{ claude_code_version?: string }>;
	close?(): void;
	return?(): Promise<IteratorResult<SDKMessage, void>>;
};

const intervalMs = 55 * 60_000;
const ttlMs = 60 * 60_000;
const maxBeats = 3;
const timeoutMs = 45_000;
const log = getLogger("claude-sdk.keepalive");

interface CacheTierUsage {
	readonly cache_creation?: {
		readonly ephemeral_1h_input_tokens?: number | null;
		readonly ephemeral_5m_input_tokens?: number | null;
	} | null;
}
export function writesOneHourTier(usage: CacheTierUsage | undefined): boolean {
	return (
		(usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0 &&
		(usage?.cache_creation?.ephemeral_5m_input_tokens ?? 0) === 0
	);
}

interface BeatRecipe {
	readonly startedAt: number;
	readonly beat: (signal: AbortSignal, expiresAt: number) => Promise<number | undefined>;
}

/** One idle period per bound Prime session. The shared beat lease is held through SDK teardown. */
export class ClaudeCacheKeepalive {
	candidates = new WeakMap<AssistantMessage, BeatRecipe>();
	private timer?: ReturnType<typeof setTimeout>;
	private running?: AbortController;

	cancel() {
		this.candidates = new WeakMap();
		clearTimeout(this.timer);
		this.running?.abort();
		this.running = undefined;
	}

	schedule(message: AssistantMessage) {
		const recipe = this.candidates.get(message);
		this.cancel();
		if (!recipe) return;
		const controller = new AbortController();
		this.running = controller;
		let count = 0;
		const scheduleNext = (anchor: number) => {
			if (controller.signal.aborted || count >= maxBeats || Date.now() >= anchor + ttlMs) return;
			this.timer = setTimeout(() => void run(anchor), Math.max(0, anchor + intervalMs - Date.now()));
			this.timer.unref?.();
		};
		const run = async (anchor: number) => {
			const started = await recipe.beat(controller.signal, anchor + ttlMs);
			if (started === undefined) return;
			count++;
			scheduleNext(started);
		};
		scheduleNext(recipe.startedAt);
	}
}

export async function runCacheBeat(
	query: ClaudeQuery,
	agentDir: string,
	options: Options,
	profile: string,
	pinned: boolean,
	matchesSession: () => boolean,
	createServer: () => McpServer,
	signal: AbortSignal,
	expiresAt: number,
): Promise<number | undefined> {
	let releaseBeat: (() => void) | undefined;
	let releaseQuery: (() => void) | undefined;
	let server: McpServer | undefined;
	let active: ReturnType<ClaudeQuery> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const controller = new AbortController();
	const abort = () => controller.abort();
	let allowPrompt!: (allowed: boolean) => void;
	const versionAccepted = new Promise<boolean>((resolve) => {
		allowPrompt = resolve;
	});
	function eligibleSettings() {
		const current = readClaudeSettings(agentDir);
		if (!current.enabled || !current.cacheKeepalive || Date.now() >= expiresAt) return;
		const selected = listedProfiles(current).find(
			(p) => p.name === profile && claudeConfigDir(p) === options.env?.CLAUDE_CONFIG_DIR,
		);
		const family = claudeModelFamily(options.model ?? "");
		const route = current.modelProfiles?.[family];
		if (!selected || (!pinned && route && !route.includes(profile))) return;
		if (current.profileFallback) {
			if (profileExhaustion.live(selected, family, Date.now())) return;
			try {
				if (drawsExtraUsage(readFallbackLimits(agentDir, profile), Date.now())) return;
			} catch (error) {
				report(error);
			}
		}
		return current;
	}
	const report = (error: unknown) => {
		if (!signal.aborted)
			log.warn("Claude SDK cache keepalive failed", {
				message: error instanceof Error ? error.message : String(error),
			});
	};
	signal.addEventListener("abort", abort, { once: true });
	try {
		signal.throwIfAborted();
		const initial = eligibleSettings();
		if (!initial) return;
		const preflightPath = resolveClaudeExecutable(initial.claudePath);
		const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, expiresAt - Date.now()))]);
		const preflight = await readClaudeVersion(preflightPath, probeSignal);
		signal.throwIfAborted();
		if (Date.now() >= expiresAt) return;
		if ("version" in preflight && (comparePackageVersions(preflight.version, minimumClaudeCodeVersion) ?? 0) < 0)
			throw Error("Unsupported Claude Code version");
		releaseBeat = await claudeBeatLimit.acquire(1, signal);
		const settings = readClaudeSettings(agentDir);
		if (!settings.enabled || !settings.cacheKeepalive || Date.now() >= expiresAt) return;
		releaseQuery = await claudeQueryLimit.acquire(settings.maxConcurrentQueries, signal);
		signal.throwIfAborted();
		const current = eligibleSettings();
		if (!current) return;
		const path = resolveClaudeExecutable(current.claudePath);
		const installed = path === preflightPath ? preflight : await readClaudeVersion(path, probeSignal);
		signal.throwIfAborted();
		if (Date.now() >= expiresAt) return;
		if ("version" in installed && (comparePackageVersions(installed.version, minimumClaudeCodeVersion) ?? 0) < 0)
			throw Error("Unsupported Claude Code version");
		const debugFile = current.debugLogging ? join(agentDir, "claude-sdk", "debug.log") : undefined;
		if (debugFile) mkdirSync(join(agentDir, "claude-sdk"), { recursive: true, mode: 0o700 });
		server = createServer();
		const startedAt = Date.now();
		const seconds = Math.min(timeoutMs / 1000, current.idleTimeoutSeconds);
		timer = setTimeout(abort, timeoutMs);
		timer.unref?.();
		active = query({
			options: {
				...options,
				pathToClaudeCodeExecutable: path,
				maxBudgetUsd: current.maxBudgetUsd,
				debug: debugFile ? true : undefined,
				debugFile,
				settingsDelivery: "initialize",
				settings: {
					disableClaudeAiConnectors: true,
					...(current.transcriptRetentionDays === undefined
						? {}
						: { cleanupPeriodDays: current.transcriptRetentionDays }),
				},
				abortController: controller,
				mcpServers: { prime: { type: "sdk", name: "prime", instance: server } },
				hooks: {
					PreToolUse: [
						{
							hooks: [
								async () => ({
									hookSpecificOutput: {
										hookEventName: "PreToolUse",
										permissionDecision: "deny",
										permissionDecisionReason: "Cache keepalive does not run tools.",
									},
								}),
							],
						},
					],
				},
				forkSession: true,
				persistSession: false,
				maxTurns: 1,
				includePartialMessages: true,
				fallbackModel: undefined,
			},
			prompt: (async function* () {
				if (await versionAccepted)
					yield {
						type: "user",
						parent_tool_use_id: null,
						message: { role: "user", content: [{ type: "text", text: "Reply with OK." }] },
					};
			})(),
		});
		const init = await guardClaudeInit(active.initializationResult(), seconds, abort);
		if ((comparePackageVersions(init.claude_code_version ?? "", minimumClaudeCodeVersion) ?? -1) < 0)
			throw Error("Unsupported Claude Code version");
		controller.signal.throwIfAborted();
		if (!eligibleSettings() || !matchesSession()) return;
		allowPrompt(true);
		for await (const message of guardClaudeStream(active, seconds, abort)) {
			controller.signal.throwIfAborted();
			if (message.type === "stream_event" && message.event.type === "message_start") {
				const usage = message.event.message.usage;
				if ((usage.cache_read_input_tokens ?? 0) > 0 && !(usage.cache_creation?.ephemeral_5m_input_tokens ?? 0))
					return startedAt;
				return;
			}
			if (message.type === "rate_limit_event" && message.rate_limit_info.status === "rejected") return;
			if (message.type === "result") return;
		}
	} catch (error) {
		report(error);
	} finally {
		allowPrompt(false);
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
		try {
			try {
				active?.close?.();
			} finally {
				await active?.return?.();
			}
		} catch (error) {
			report(error);
		} finally {
			try {
				await server?.close();
			} catch (error) {
				report(error);
			} finally {
				releaseQuery?.();
				releaseBeat?.();
			}
		}
	}
}
