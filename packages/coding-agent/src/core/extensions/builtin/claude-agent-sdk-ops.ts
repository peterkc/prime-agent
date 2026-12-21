/*!
 * Adapted from rynfar/meridian src/proxy/concurrency.ts at commit 510da1d9 (MIT, per its README)
 * Adapted from rynfar/meridian src/proxy/models.ts at commit 510da1d9 (MIT, per its README)
 * Adapted from rynfar/meridian src/proxy/authStatusProcess.ts at commit 510da1d9 (MIT, per its README)
 * Adapted from rynfar/meridian src/proxy/rateLimitStore.ts at commit 510da1d9 (MIT, per its README)
 * Adapted from rynfar/meridian src/proxy/server.ts at commit 510da1d9 (MIT, per its README)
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
import { accessSync, constants, mkdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { StreamFailureError } from "@earendil-works/pi-ai";
import { writeFileAtomicSync } from "../../../utils/atomic-file.js";
import { processGroupExists, spawnHidden } from "../../../utils/child-process.js";
import { killProcessTree, trackDetachedChildPid, untrackDetachedChildPid } from "../../../utils/shell.js";
import { comparePackageVersions } from "../../../utils/version-check.js";

export function claudeChildEnv(maxTokens?: number, configDir?: string) {
	const env: Record<string, string | undefined> = {
		DISABLE_AUTO_COMPACT: "1",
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
	for (const key of Object.keys(process.env))
		if (
			/^(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TERM|LANG|LC_.*|TZ|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|CLAUDE_CONFIG_DIR)$/.test(
				key,
			)
		)
			env[key] = process.env[key];
	if (maxTokens !== undefined) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxTokens);
	if (configDir !== undefined) env.CLAUDE_CONFIG_DIR = configDir;
	return env;
}
export function resolveClaudeExecutable(configured?: string) {
	const candidates = configured
		? [configured]
		: (process.env.PATH ?? "")
				.split(delimiter)
				.filter(Boolean)
				.map((p) => resolve(p, "claude"));
	for (const path of candidates) {
		try {
			accessSync(path, constants.X_OK);
			if (statSync(path).isFile()) return path;
		} catch {
			/* Try the next PATH entry. */
		}
	}
	throw new StreamFailureError("Cannot find the claude executable. Check PATH or the claudePath setting.", {
		kind: "invalid_request",
	});
}

type Release = () => void;
interface Waiter {
	readonly signal: AbortSignal;
	readonly grant: (release: Release) => void;
	readonly onAbort: () => void;
}

// One shared FIFO. Updating the limit never invalidates an outstanding lease.
class ClaudeQueryLimit {
	private active = 0;
	private limit = Infinity;
	private readonly waiting: Waiter[] = [];

	acquire(limit: number | undefined, signal: AbortSignal): Release | Promise<Release> {
		signal.throwIfAborted();
		this.limit = limit ?? Infinity;
		this.grantNext();
		if (this.active < this.limit) return this.lease();
		return new Promise((grant, reject) => {
			const onAbort = () => {
				this.waiting.splice(this.waiting.indexOf(waiter), 1);
				reject(signal.reason);
			};
			const waiter = { signal, grant, onAbort };
			signal.addEventListener("abort", onAbort, { once: true });
			this.waiting.push(waiter);
		});
	}

	private lease(): Release {
		this.active++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active--;
			this.grantNext();
		};
	}

	private grantNext() {
		while (this.active < this.limit) {
			const next = this.waiting.shift();
			if (!next) return;
			next.signal.removeEventListener("abort", next.onAbort);
			next.grant(this.lease());
		}
	}
}

export const claudeQueryLimit = new ClaudeQueryLimit();
export const claudeBeatLimit = new ClaudeQueryLimit();
export const minimumClaudeCodeVersion = "2.1.327";
export const claudeCodeVersion = "2.1.347";
const versionTimeoutMs = 60_000;
const authTimeoutMs = 90_000;
const versionTtlMs = 600_000;
const versions = new Map<string, { readonly at: number; readonly version: string }>();

type ProbeResult = { readonly stdout: string } | { readonly error: string };
function probe(
	path: string,
	args: string[],
	timeoutMs: number,
	configDir?: string,
	signal?: AbortSignal,
): Promise<ProbeResult> {
	return new Promise((resolve) => {
		const command = `claude ${args.join(" ")}`;
		const failed = (reason: string | number) => ({ error: `${command} did not complete successfully (${reason}).` });
		if (signal?.aborted) {
			resolve(failed("aborted"));
			return;
		}
		const child = spawnHidden(path, args, {
			env: claudeChildEnv(undefined, configDir),
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (child.pid) trackDetachedChildPid(child.pid);
		let settled = false;
		function complete(result: ProbeResult) {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			if (child.pid) untrackDetachedChildPid(child.pid);
			resolve(result);
		}
		const onAbort = () => stop(failed("aborted"));
		let stopped = false;
		function stop(error: { error: string }) {
			if (stopped) return;
			stopped = true;
			clearTimeout(timer);
			const groupPid = process.platform !== "win32" ? child.pid : undefined;
			const exited = () => child.exitCode !== null || child.signalCode !== null;
			let check: NodeJS.Timeout | undefined;
			function finish(stillRunning: boolean) {
				clearTimeout(check);
				clearTimeout(bound);
				child.off("exit", onExit);
				complete(
					stillRunning ? { error: `${error.error} Some Claude Code processes may still be running.` } : error,
				);
			}
			function onExit() {
				if (groupPid && processGroupExists(groupPid)) check = setTimeout(onExit, 20);
				else finish(false);
			}
			if (!exited()) {
				if (child.pid) killProcessTree(child.pid);
			} else if (groupPid) {
				try {
					process.kill(-groupPid, "SIGKILL");
				} catch {
					// The group may already be gone. Never fall back to the former leader's PID.
				}
			}
			const bound = setTimeout(() => finish(groupPid ? processGroupExists(groupPid) : !exited()), 2_000);
			child.stdout?.destroy();
			child.stderr?.destroy();
			// A wrapper can exit before its descendants close their pipes or get reaped.
			// On Windows there is no group to check; an exited leader with open pipes means a writer is still alive.
			if (!exited()) child.once("exit", onExit);
			else if (groupPid) onExit();
			else finish(true);
		}
		const timer = setTimeout(
			() => stop({ error: `${command} timed out after ${timeoutMs / 1000} seconds.` }),
			timeoutMs,
		);
		const stdout: Buffer[] = [];
		for (const pipe of [child.stdout, child.stderr]) {
			let bytes = 0;
			pipe?.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > 64 * 1024) stop(failed("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"));
				else if (pipe === child.stdout) stdout.push(chunk);
			});
		}
		function onError(error: NodeJS.ErrnoException) {
			clearTimeout(timer);
			if (!stopped) complete(failed(error.code ?? "unknown error"));
		}
		child.once("error", onError);
		child.once("close", (code, childSignal) => {
			child.off("error", onError);
			clearTimeout(timer);
			if (stopped) return;
			if (code === 0 || (args[0] === "auth" && args[1] === "status" && code === 1))
				complete({ stdout: Buffer.concat(stdout).toString() });
			else complete(failed(code ?? childSignal ?? "unknown error"));
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
	});
}

export async function readClaudeVersion(
	path: string,
	signal?: AbortSignal,
): Promise<{ readonly version: string } | { readonly error: string }> {
	const remembered = versions.get(path);
	if (!signal?.aborted && remembered && Date.now() - remembered.at < versionTtlMs)
		return { version: remembered.version };
	const answer = await probe(path, ["--version"], versionTimeoutMs, undefined, signal).catch((error: unknown) => ({
		error: error instanceof Error ? error.message : String(error),
	}));
	if ("error" in answer) return answer;
	const match = /^(\d+\.\d+\.\d+)(?:\s+\(Claude Code\))?$/.exec(answer.stdout.trim());
	if (!match) return { error: "claude --version did not print a recognized Claude Code version." };
	const version = match[1];
	if (!signal?.aborted && (comparePackageVersions(version, minimumClaudeCodeVersion) ?? -1) >= 0)
		versions.set(path, { at: Date.now(), version });
	return { version };
}

export async function claudeVersionSummary(claudePath: string | undefined): Promise<string> {
	let answer: Awaited<ReturnType<typeof readClaudeVersion>>;
	try {
		answer = await readClaudeVersion(resolveClaudeExecutable(claudePath));
	} catch (error) {
		answer = { error: error instanceof Error ? error.message : String(error) };
	}
	const installed = "version" in answer ? answer.version : `unknown (${answer.error})`;
	const older = "version" in answer && (comparePackageVersions(answer.version, claudeCodeVersion) ?? 0) < 0;
	return `Claude Code: ${installed}\nSDK target: ${claudeCodeVersion}${older ? "\nInstalled Claude Code is older than the SDK target. Run claude update." : ""}`;
}

export async function readClaudeAuthStatus(
	path: string,
	configDir?: string,
): Promise<{ readonly loggedIn: boolean } | { readonly error: string }> {
	const answer = await probe(path, ["auth", "status"], authTimeoutMs, configDir);
	if ("error" in answer) return answer;
	try {
		const status: unknown = JSON.parse(answer.stdout);
		if (status && typeof status === "object" && "loggedIn" in status && typeof status.loggedIn === "boolean")
			return { loggedIn: status.loggedIn };
	} catch {
		// Do not surface auth output; it can contain account details.
	}
	return { error: "claude auth status did not report a login state." };
}

export async function logoutClaudeProfile(path: string, configDir?: string) {
	const answer = await probe(path, ["auth", "logout"], authTimeoutMs, configDir);
	if ("error" in answer) throw Error(answer.error);
}

type LimitEntry = SDKRateLimitInfo & { readonly seenAt: number };
const warnings = new Map<string, Set<number | undefined>>();
const limitFile = (agentDir: string, profile: string) => join(agentDir, "claude-sdk", "limits", `${profile}.json`);

export function readClaudeLimits(agentDir: string, profile: string): Record<string, LimitEntry> {
	const path = limitFile(agentDir, profile);
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new SyntaxError(`Invalid limits file: ${path}`);
		return value as Record<string, LimitEntry>;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
		throw error;
	}
}

function shownTime(value: number | undefined, scale = 1): string {
	const date = new Date(value === undefined ? NaN : value * scale);
	return Number.isFinite(date.getTime()) ? date.toISOString() : "unknown";
}

const shownUtilization = (value: number | undefined) =>
	typeof value === "number" && Number.isFinite(value) ? `${Math.round(value * 100)}%` : "unknown";
const unknown = "unknown";
export function describeClaudeLimit(info: LimitEntry): string {
	return `status ${info.status ?? unknown} · type ${info.rateLimitType ?? unknown} · utilization ${shownUtilization(info.utilization)} · resets ${shownTime(info.resetsAt, 1000)} · overage ${info.overageStatus ?? unknown} · seen ${shownTime(info.seenAt)}`;
}

export function recordClaudeLimit(
	agentDir: string,
	profile: string,
	info: SDKRateLimitInfo,
	notify?: (text: string) => void,
): void {
	const type = info.rateLimitType ?? unknown;
	const seenAt = Date.now();
	try {
		if (info.status === "allowed_warning" && notify) {
			const key = JSON.stringify([agentDir, profile, type]);
			const windowsWarned = warnings.get(key) ?? new Set<number | undefined>();
			if (!windowsWarned.has(info.resetsAt)) {
				notify(
					`Claude SDK ${profile} ${type}: utilization ${shownUtilization(info.utilization)}, resets ${shownTime(info.resetsAt, 1000)}.`,
				);
				windowsWarned.add(info.resetsAt);
				warnings.set(key, windowsWarned);
			}
		}
	} finally {
		writeLimitSnapshot(agentDir, profile, type, { ...info, seenAt });
	}
}

function writeLimitSnapshot(agentDir: string, profile: string, type: string, snapshot: LimitEntry) {
	let windows: Record<string, LimitEntry>;
	try {
		windows = readClaudeLimits(agentDir, profile);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		windows = {};
	}
	const path = limitFile(agentDir, profile);
	mkdirSync(join(agentDir, "claude-sdk", "limits"), { recursive: true, mode: 0o700 });
	windows[type] = snapshot;
	writeFileAtomicSync(path, `${JSON.stringify(windows, null, 2)}\n`, { mode: 0o600 });
}
