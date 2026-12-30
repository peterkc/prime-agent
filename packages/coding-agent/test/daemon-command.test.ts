import * as cp from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import * as timers from "node:timers/promises";
import stripAnsi from "strip-ansi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repositoryDaemon } from "../src/cli/repository-daemon.js";
import type * as SessionHosts from "../src/cli/session-hosts.js";
import { ENV_AGENT_DIR, getDefaultAgentDir } from "../src/config.js";
import { emptyGoalState } from "../src/core/goals.js";
import { SemanticEdgeRecorder } from "../src/core/semantic-edges.js";
import { getSessionArtifactPathForFile, readSessionInfo } from "../src/core/session-manager.js";
import { DaemonCommandNotSentError, DaemonRequestTimeoutError } from "../src/modes/daemon/daemon-client.js";
import {
	defaultDaemonSocketPath,
	ensureSharedDefaultDaemonSocketDir,
	normalizeSocketPath,
} from "../src/modes/daemon/daemon-socket.js";
import { RlmSpawnLedger, withPassiveRlmDescendantInfos } from "../src/modes/daemon/rlm-ledger.js";

const daemonClientMock = vi.hoisted(() => {
	type Listener = (message: { type: string; activeSessionId?: string; event?: { type: string } }) => void;
	type CloseListener = (error: Error) => void;
	type Command = {
		type: string;
		name?: string;
		activeSessionId?: string;
		targetActiveSessionId?: string;
		fromActiveSessionId?: string;
		deliveryMode?: string;
		message?: string;
		schedule?: string;
		prompt?: string;
		includeInactive?: boolean;
		all?: boolean;
		sessionPath?: string;
		config?: {
			extensionFlagValues?: Record<string, boolean | string>;
			initialGoal?: { objective: string; tokenBudget?: number };
		};
	};
	type Response =
		| { type: "response"; command: string; success: true; data?: unknown }
		| { type: "response"; command: string; success: false; error: string; errorInfo?: { code: string } };

	const instances: MockDaemonClient[] = [];
	const behavior = {
		promptSucceeds: false,
		emitStaleAgentEndOnAttach: false,
		connectFails: false,
		sessions: [] as Array<Record<string, unknown>>,
		savedSessions: [] as Array<Record<string, unknown>>,
		deleteError: undefined as string | undefined,
		deleteResult: { ok: true, method: "trash" } as { ok: boolean; method?: string; error?: string },
		/** Optional live-session summary returned by the mocked create request. */
		createdSession: undefined as Record<string, unknown> | undefined,
		notifyCapable: true,
		notifyData: undefined as unknown,
		notifyError: undefined as Error | undefined,
		notifyEnvelopeFailure: undefined as Extract<Response, { success: false }> | undefined,
		killError: undefined as string | undefined,
	};

	class MockDaemonClient {
		readonly messageListeners = new Set<Listener>();
		readonly closeListeners = new Set<CloseListener>();
		readonly requests: Command[] = [];
		readonly notifyRequests: Array<{ timeoutMs?: number; options?: { recoverable?: boolean } }> = [];

		async waitForHello() {
			return {
				protocol: { name: "prime-agent.daemon", version: 7 },
				schemaRevision: behavior.notifyCapable ? 37 : 36,
				serverCapabilities: behavior.notifyCapable ? ["mesh_notify"] : ["session_move"],
			};
		}
		messageListenerCountAtClose: number | undefined;
		closeListenerCountAtClose: number | undefined;

		constructor(readonly socketPath: string) {
			instances.push(this);
		}

		async connect(): Promise<void> {
			if (behavior.connectFails) throw new Error("mock connect failed");
		}

		async request(command: Command, timeoutMs?: number, options?: { recoverable?: boolean }): Promise<Response> {
			this.requests.push(command);
			if (command.type === "mesh_notify") {
				this.notifyRequests.push({ timeoutMs, options });
				if (behavior.notifyError) throw behavior.notifyError;
				if (behavior.notifyEnvelopeFailure) return behavior.notifyEnvelopeFailure;
				return { type: "response", command: command.type, success: true, data: behavior.notifyData };
			}
			if (command.type === "kill" && behavior.killError)
				return { type: "response", command: command.type, success: false, error: behavior.killError };
			if (command.type === "list") {
				return { type: "response", command: command.type, success: true, data: { sessions: behavior.sessions } };
			}
			if (command.type === "list_saved_sessions")
				return {
					type: "response",
					command: command.type,
					success: true,
					data: { sessions: behavior.savedSessions },
				};
			if (command.type === "delete_saved_session") {
				if (behavior.deleteError)
					return { type: "response", command: command.type, success: false, error: behavior.deleteError };
				if (behavior.deleteResult.ok)
					behavior.savedSessions = behavior.savedSessions.filter(
						(session) => session.path !== command.sessionPath,
					);
				return { type: "response", command: command.type, success: true, data: behavior.deleteResult };
			}
			if (command.type === "create" && behavior.createdSession !== undefined) {
				return { type: "response", command: command.type, success: true, data: behavior.createdSession };
			}
			if (command.type === "attach" && behavior.emitStaleAgentEndOnAttach) {
				this.emitMessage({ type: "session_event", activeSessionId: "active-1", event: { type: "agent_end" } });
			}
			if (command.type === "prompt") {
				if (behavior.promptSucceeds) {
					return { type: "response", command: command.type, success: true };
				}
				return { type: "response", command: command.type, success: false, error: "prompt failed" };
			}
			return { type: "response", command: command.type, success: true };
		}

		onMessage(listener: Listener): () => void {
			this.messageListeners.add(listener);
			return () => {
				this.messageListeners.delete(listener);
			};
		}

		onClose(listener: CloseListener): () => void {
			this.closeListeners.add(listener);
			return () => {
				this.closeListeners.delete(listener);
			};
		}

		emitMessage(message: Parameters<Listener>[0]): void {
			for (const listener of [...this.messageListeners]) {
				listener(message);
			}
		}

		close(): void {
			this.messageListenerCountAtClose = this.messageListeners.size;
			this.closeListenerCountAtClose = this.closeListeners.size;
			for (const listener of [...this.closeListeners]) {
				listener(new Error("closed"));
			}
		}
	}

	return { MockDaemonClient, behavior, instances };
});

vi.mock("../src/modes/daemon/daemon-client.js", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	DaemonClient: daemonClientMock.MockDaemonClient,
}));

const spawnMock = vi.hoisted(() => {
	const calls: string[][] = [];
	return {
		calls,
		mockSpawn: (...args: unknown[]) => {
			calls.push(args[1] as string[]);
			return {
				unref: () => {},
				kill: () => {},
				pid: 99999,
				stdout: null,
				stderr: null,
				stdin: null,
				on: () => {},
				once: () => {},
			};
		},
	};
});

vi.mock("node:os", { spy: true });

vi.mock("node:fs", async (original) => ({ ...(await original<typeof fs>()) }));

vi.mock("node:timers/promises", async (importOriginal) => {
	const original = await importOriginal<typeof timers>();
	return { ...original, setTimeout: vi.fn(original.setTimeout) };
});

vi.mock("node:child_process", async (importOriginal) => {
	const original = (await importOriginal()) as Record<string, unknown>;
	return { ...original, spawn: spawnMock.mockSpawn as never };
});

vi.mock("../src/cli/session-hosts.js", async (original) => ({
	...(await original<typeof SessionHosts>()),
	findSessionHosts: vi.fn(async () => []),
}));

import { getCommandSpec } from "../src/cli/command-registry.js";
import { handleDaemonCommand } from "../src/cli/daemon-command.js";
import { formatListDaemonHeader } from "../src/cli/daemon-list-format.js";
import { findSessionHosts } from "../src/cli/session-hosts.js";

describe("daemon command", () => {
	const notifyArgs = ["daemon", "notify", "--daemon-socket", "/tmp/notify.sock"];
	const receipt = {
		id: "agentmsg_one",
		source: "agent_message",
		target: { activeSessionId: "b", sessionId: "b" },
		from: { sessionName: "gate-watcher", clientId: "local.sender" },
		message: "hello",
		deliveryStatus: "stored",
		sequence: 1,
		cotalId: "one",
	};

	it.each<[string, string, string?, string?]>([
		["stored", "stored"],
		["failed", "failed"],
		["unknown", "unknown"],
		["timeout", "unknown"],
		["close", "unknown"],
		["malformed", "unknown"],
		["bad-receipt", "unknown"],
		["journal", "unknown", "mesh_notify", "command_result_uncertain"],
		["update_restarting", "failed", "mesh_notify", "update_restarting"],
		["command_not_dispatched", "failed", "mesh_notify", "command_not_dispatched"],
		["dispatch", "failed", "dispatch"],
		["parse", "failed", "parse"],
		["wrong-label-not-dispatched", "unknown", "list", "command_not_dispatched"],
		["wrong-label-restarting", "unknown", "list", "update_restarting"],
		["unrecognized", "unknown", "mesh_notify", "unrecognized"],
		["untyped", "unknown", "mesh_notify"],
		["not-sent", "failed"],
		["old-daemon", "failed"],
		["connect", "failed"],
	])("mesh-notify JSON and exit code for %s", async (outcome, expected, command, code) => {
		daemonClientMock.behavior.notifyData =
			outcome === "stored"
				? { outcome, receipt }
				: outcome === "bad-receipt"
					? { outcome: "stored", receipt: { sequence: "1" } }
					: ["failed", "unknown"].includes(outcome)
						? { outcome, error: "visible reason" }
						: null;
		if (outcome === "timeout" || outcome === "close") daemonClientMock.behavior.notifyError = new Error(outcome);
		if (command)
			daemonClientMock.behavior.notifyEnvelopeFailure = {
				type: "response",
				command,
				success: false,
				error: "shutting down; retry the command",
				...(code ? { errorInfo: { code } } : {}),
			};
		if (outcome === "not-sent")
			daemonClientMock.behavior.notifyError = new DaemonCommandNotSentError("not connected");
		if (outcome === "old-daemon") daemonClientMock.behavior.notifyCapable = false;
		if (outcome === "connect") daemonClientMock.behavior.connectFails = true;
		const spawns = spawnMock.calls.length;
		await handleDaemonCommand([...notifyArgs, "--json", "b", "--", "hello"]);
		expect(console.log).toHaveBeenCalledTimes(1);
		expect(console.error).not.toHaveBeenCalled();
		const printed = JSON.parse(String(vi.mocked(console.log).mock.calls[0]![0]));
		expect(printed.outcome).toBe(expected);
		if (expected === "stored") expect(printed).toEqual({ outcome: "stored", receipt });
		else if (outcome === "old-daemon")
			expect(printed.error).toContain(
				"The running Prime Agent daemon does not support mesh_notify; restart the daemon",
			);
		else expect(printed.error).toEqual(expect.any(String));
		expect(process.exitCode).toBe(expected === "stored" ? 0 : expected === "failed" ? 1 : 2);
		const client = daemonClientMock.instances[0]!;
		expect(client.requests).toHaveLength(outcome === "old-daemon" || outcome === "connect" ? 0 : 1);
		if (client.requests.length)
			expect(client.notifyRequests).toEqual([{ timeoutMs: 35_000, options: { recoverable: false } }]);
		expect(spawnMock.calls).toHaveLength(spawns);
	});

	it.each([
		["--json", "--json", "b", "--", "hello"],
		["--daemon-socket", "a", "--daemon-socket", "b", "--json", "b", "--", "hello"],
		["--json", "b", "--from", "a", "--", "hello"],
		["--json", "--bogus", "b", "--", "hello"],
		["--json", "b", "extra", "--", "hello"],
		["--json", "--", "hello"],
		["--json", "b", "hello"],
		["--json", "b", "--", " "],
		["--json", "*", "--", "hello"],
		["--json", "b", "--", "x".repeat(16385)],
	])("mesh-notify rejects usage before connecting %#", async (...args) => {
		await handleDaemonCommand(["daemon", "notify", ...args]);
		expect(process.exitCode).toBe(1);
		expect(daemonClientMock.instances).toHaveLength(0);
		expect(console.log).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]![0])).outcome).toBe("failed");
		expect(String(vi.mocked(console.log).mock.calls[0]![0])).not.toContain("Message was not stored:");
	});

	it.each(["stored", "failed", "unknown"])(
		"mesh-notify human %s uses the right stream and preserves literal --json",
		async (outcome) => {
			daemonClientMock.behavior.notifyData =
				outcome === "stored" ? { outcome, receipt } : { outcome, error: "visible reason" };
			await handleDaemonCommand([...notifyArgs, "b", "--", "--json", "literal"]);
			const client = daemonClientMock.instances[0]!;
			expect(client.requests).toEqual([{ type: "mesh_notify", target: "b", message: "--json literal" }]);
			expect(console[outcome === "stored" ? "log" : "error"]).toHaveBeenCalledExactlyOnceWith(
				outcome === "stored" ? "Stored for b" : "visible reason",
			);
			expect(console[outcome === "stored" ? "error" : "log"]).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(outcome === "stored" ? 0 : outcome === "failed" ? 1 : 2);
		},
	);

	// Table-driven argv parsing: every row runs `daemon --socket <socket> <argv>` and pins the first
	// request the CLI puts on the wire.
	it.each([
		[
			"keeps the create session name after an unknown boolean extension flag",
			["create", "--unknown-typo", "my-session"],
			{ type: "create", name: "my-session", config: { extensionFlagValues: { "unknown-typo": true } } },
		],
		[
			"parses extension flag values with equals without consuming the create name",
			["create", "--ticket=123", "my-session"],
			{ type: "create", name: "my-session", config: { extensionFlagValues: { ticket: "123" } } },
		],
		[
			"keeps bare --resume values as session id selectors",
			["create", "--resume", "abc123"],
			{ type: "create", sessionPath: "abc123" },
		],
		[
			"supports the send separator after the target for flag-like message text",
			["send", "worker", "--", "--from", "literal", "--steer"],
			{
				type: "send_message",
				targetActiveSessionId: "worker",
				fromActiveSessionId: undefined,
				message: "--from literal --steer",
			},
		],
		[
			"supports the send separator before a flag-like target or message",
			["send", "--", "--target-like", "--from", "literal"],
			{ type: "send_message", targetActiveSessionId: "--target-like", message: "--from literal" },
		],
		[
			"parses send message text from an explicit --message value",
			["send", "--from", "planner", "worker", "--message", "please keep --from literal --steer"],
			{
				type: "send_message",
				targetActiveSessionId: "worker",
				fromActiveSessionId: "planner",
				message: "please keep --from literal --steer",
			},
		],
		[
			"preserves the cron add separator before the scheduled prompt",
			["cron", "add", "active-1", "in 5m", "--", "check status"],
			{ type: "cron_add", activeSessionId: "active-1", schedule: "in 5m", prompt: "check status" },
		],
	])("%s", async (_name, argv, expected) => {
		await expect(handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", ...argv])).resolves.toBe(true);

		expect(daemonClientMock.instances[0]?.requests[0]).toMatchObject(expected);
	});

	it.each(getCommandSpec(["send"])!.options!.map((o) => o.split(" ")))(
		"send accepts listed %s",
		async (flag, value) => {
			const argv = ["send", flag, ...(value === "<agent>" ? ["planner"] : []), "worker", "hello"];
			await handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", ...argv]);
			expect(daemonClientMock.instances[0]?.requests[0]).toMatchObject({ type: "send_message", message: "hello" });
		},
	);

	it.each([
		["create", "--goal", "Write tests"],
		["open", "--goal", "Write tests", "--json"],
		["create", "--goal-token-budget", "100", "--json"],
		["open", "--goal-token-budget=100"],
		["start", "--goal=Write tests"],
	])("#268: daemon %s rejects %s before starting work", async (command, option, ...args) => {
		const connect = vi.spyOn(daemonClientMock.MockDaemonClient.prototype, "connect");
		await expect(
			handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", command, option, ...args]),
		).resolves.toBe(true);
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining(`${option.split("=")[0]} requires an interactive terminal`),
		);
		expect(console.log).not.toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
	});

	// Rejected argv must never reach the daemon: a half-parsed command would run the wrong thing.
	it.each([
		["rejects unknown send options instead of folding them into the message", ["send", "worker", "--bogus", "hello"]],
		["rejects extra agent-messages status arguments", ["agent-messages", "pause", "active-1"]],
	])("%s", async (_name, argv) => {
		await handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", ...argv]);

		expect(daemonClientMock.instances[0]?.requests ?? []).toEqual([]);
	});

	let consoleErrorMessages: unknown[];

	beforeEach(() => {
		process.exitCode = undefined;
		daemonClientMock.instances.length = 0;
		daemonClientMock.behavior.promptSucceeds = false;
		daemonClientMock.behavior.emitStaleAgentEndOnAttach = false;
		daemonClientMock.behavior.connectFails = false;
		daemonClientMock.behavior.sessions = [];
		daemonClientMock.behavior.savedSessions = [];
		daemonClientMock.behavior.deleteError = undefined;
		daemonClientMock.behavior.deleteResult = { ok: true, method: "trash" };
		daemonClientMock.behavior.createdSession = undefined;
		daemonClientMock.behavior.notifyCapable = true;
		daemonClientMock.behavior.notifyData = undefined;
		daemonClientMock.behavior.notifyError = undefined;
		daemonClientMock.behavior.notifyEnvelopeFailure = undefined;
		daemonClientMock.behavior.killError = undefined;
		consoleErrorMessages = [];
		vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null | undefined) => {
			throw new Error(`exit ${code}`);
		}) as typeof process.exit);
		vi.spyOn(console, "error").mockImplementation((...messages: unknown[]) => {
			consoleErrorMessages.push(...messages);
		});
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		process.exitCode = undefined;
		vi.restoreAllMocks();
	});

	it.each(["kill", "detach"] as const)("peterkc/prime-agent#911 reports a %s request timeout", async (command) => {
		const timeout = `Timed out after 30000ms waiting for the Prime Agent daemon response to "${command}".`;
		vi.spyOn(daemonClientMock.MockDaemonClient.prototype, "request").mockRejectedValue(
			new DaemonRequestTimeoutError(timeout),
		);
		await handleDaemonCommand(["daemon", command, "arc-advisor"]);
		expect(process.exitCode).toBe(1);
		expect(consoleErrorMessages.join("\n")).toBe(
			command === "kill"
				? "Error: The stop request timed out. It may still be running in the daemon. Check with `prime-agent list`."
				: `Error: ${timeout}`,
		);
	});

	it("peterkc/prime-agent#911 suggests the same socket after a stop request timeout", async () => {
		const socketPath = join(tmpdir(), "other daemon's.sock");
		vi.spyOn(daemonClientMock.MockDaemonClient.prototype, "request").mockRejectedValue(
			new DaemonRequestTimeoutError("timeout"),
		);
		await handleDaemonCommand(["daemon", "kill", "arc-advisor", "--daemon-socket", socketPath]);
		expect(daemonClientMock.instances[0]?.socketPath).toBe(normalizeSocketPath(socketPath));
		expect(process.exitCode).toBe(1);
		expect(consoleErrorMessages.join("\n")).toBe(
			`Error: The stop request timed out. It may still be running in the daemon. Check with \`prime-agent list --daemon-socket '${join(tmpdir(), `other daemon'"'"'s.sock`)}'\`.`,
		);
	});

	it.each(["host", "no-host", "other"] as const)(
		"pi-dkwcu a failed stop names the daemon that runs the session (%s)",
		async (kind) => {
			vi.mocked(findSessionHosts).mockClear();
			daemonClientMock.behavior.killError =
				kind === "other" ? 'Ambiguous active session "arc"' : "Unknown active session: arc-advisor";
			if (kind === "host")
				vi.mocked(findSessionHosts).mockResolvedValueOnce([
					{
						socketPath: "/tmp/default.sock",
						activeSessionId: "0fe15d9b54cc",
						sessionId: "01a200dc",
						sessionName: "arc-advisor",
					},
				]);
			await handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", "kill", "arc-advisor"]);
			expect(process.exitCode).toBe(1);
			const printed = consoleErrorMessages.join("\n");
			if (kind === "other") expect(findSessionHosts).not.toHaveBeenCalled();
			else expect(findSessionHosts).toHaveBeenCalledExactlyOnceWith("arc-advisor", "/tmp/prime-agent.sock");
			if (kind === "host")
				for (const text of ["/tmp/default.sock", "prime-agent stop 0fe15d9b54cc --daemon-socket /tmp/default.sock"])
					expect(printed).toContain(text);
			else expect(printed.endsWith(daemonClientMock.behavior.killError)).toBe(true);
		},
	);

	it.each([
		["list", ["--json"], true],
		["list", [], true],
		["sessions", [], true],
		["list", ["--all"], false],
		["list", ["--daemon-socket", "explicit.sock", "--json"], false],
		["list", ["--json"], false],
	])("routes %s %j without starting a daemon (missing=%s)", async (command, flags, missing) => {
		const temp = mkdtempSync(join(tmpdir(), "pa-list-"));
		const env = { ...process.env };
		vi.spyOn(process, "cwd").mockReturnValue(temp);
		try {
			cp.execFileSync("git", ["init"], { cwd: temp });
			const socket = flags.includes("--daemon-socket")
				? join(temp, "explicit.sock")
				: repositoryDaemon(temp)!.socketPath;
			daemonClientMock.behavior.connectFails =
				missing || flags.includes("--all") || flags.includes("--daemon-socket");
			const git = vi.spyOn(cp, "spawnSync");
			const spawns = spawnMock.calls.length;
			await handleDaemonCommand(["daemon", command, ...flags]);
			expect(spawnMock.calls).toHaveLength(spawns);
			if (flags.includes("--daemon-socket")) expect(git).not.toHaveBeenCalled();
			expect(daemonClientMock.instances[0]?.socketPath).toBe(socket);
			expect(process.exitCode).toBe(!missing && daemonClientMock.behavior.connectFails ? 1 : undefined);
			if (command === "list" && (missing || !daemonClientMock.behavior.connectFails)) {
				expect(console.log).toHaveBeenCalledTimes(1);
				const output = String(vi.mocked(console.log).mock.calls[0]?.[0]);
				const name = basename(temp);
				if (flags.includes("--json")) {
					expect(JSON.parse(output)).toEqual({ sessions: [], daemon: { name, socketPath: socket } });
				} else {
					const [heading, roster] = stripAnsi(output).split("\n");
					expect(heading).toMatch(/^Daemon:/);
					expect(heading).toContain(name);
					expect(heading).toContain(socket);
					expect(roster).toMatch(/no active agents/i);
				}
			} else if (missing) {
				expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^no active agents[^\n]*$/i));
			}
		} finally {
			process.env = env;
			rmSync(temp, { recursive: true, force: true });
		}
	});

	describe("saved-session delete", () => {
		const sessionId = "12345678-1234-1234-1234-123456abcdef";
		let folder: string;
		let sessionPath: string;
		let enrollment: string;
		let directory: string;
		let control: string;
		beforeEach(async () => {
			folder = mkdtempSync(join(tmpdir(), "delete-"));
			const meshHome = join(folder, "mesh");
			for (const part of ["enrollments", "directory", "bin"]) mkdirSync(join(meshHome, part), { recursive: true });
			sessionPath = join(folder, "sessions", `${sessionId}.jsonl`);
			transcript(sessionId, sessionPath);
			enrollment = join(meshHome, "enrollments", `${sessionId}.json`);
			directory = join(meshHome, "directory", `${sessionId}.json`);
			writeJson(directory, { sessionId, name: "saved", principal: "local.test", homeSocket: "home" });
			writeJson(join(meshHome, "mesh.json"), { space: "prime", server: "nats://127.0.0.1:4222" });
			control = join(folder, "control.json");
			writeJson(control, { pending: 0, ackPending: 0 });
			writeFileSync(
				join(meshHome, "bin", "cotal"),
				`#!${process.execPath}
const { readFileSync, writeFileSync, unlinkSync } = require("node:fs");
const settings = JSON.parse(readFileSync(${JSON.stringify(control)}, "utf8"));
if (process.argv[2] === "--version") {
  if (settings.versionFail) process.exit(2);
  console.log(settings.versionOutput ?? "cotal-ai 0.202.6\\n  adapter test 9.9.9");
  process.exit(0);
}
settings.checked = [...(settings.checked ?? []), process.argv[4]];
writeFileSync(${JSON.stringify(control)}, JSON.stringify(settings));
const config = settings.sessions?.[process.argv[4]] ?? settings;
if (config.change) writeFileSync(${JSON.stringify(enrollment)}, "{}");
if (config.leave) unlinkSync(${JSON.stringify(enrollment)});
if (config.directory) writeFileSync(${JSON.stringify(directory)}, "{}");
if (config.fail) process.exit(1);
if (config.killed) process.kill(process.pid, "SIGKILL");
const durable = process.argv[process.argv.indexOf("--durable") + 1];
const result = { kind: "pending-dm-durable", durable, pending: config.pending, ackPending: config.ackPending, ...config.result };
console.log(config.invalid ? "bad counts" : JSON.stringify(config.receipt ?? { schemaVersion: 1, command: "deliver", outcome: "ok", completeness: "complete", result, ...config.envelope }));
`,
				{ mode: 0o700 },
			);
			vi.stubEnv(ENV_AGENT_DIR, folder);
			vi.stubEnv("PATH", join(meshHome, "bin"));
			daemonClientMock.behavior.savedSessions = [{ ...(await readSessionInfo(sessionPath))!, name: "saved" }];
		});
		afterEach(() => {
			vi.unstubAllEnvs();
			rmSync(folder, { recursive: true, force: true });
		});
		function enroll(id: string, path: string) {
			writeJson(join(folder, "mesh", "enrollments", `${id}.json`), {
				sessionId: id,
				sessionFile: path,
				identity: { id: "test" },
				lifecycleUid: "a".repeat(26),
			});
		}
		function writeJson(path: string, value: unknown) {
			writeFileSync(path, `${JSON.stringify(value)}\n`);
		}
		function transcript(id: string, path: string) {
			mkdirSync(join(path, ".."), { recursive: true });
			writeJson(path, { type: "session", version: 3, id, cwd: folder, timestamp: "2026-01-01" });
			enroll(id, path);
		}
		function deletions() {
			return daemonClientMock.instances
				.flatMap((client) => client.requests)
				.filter((command) => command.type === "delete_saved_session");
		}
		async function run(selector = "saved", ...flags: string[]) {
			await handleDaemonCommand(["daemon", "--socket", join(folder, "daemon.sock"), "delete", selector, ...flags]);
		}
		const closedKinds = ["name", "prefix", "full-id", "never-enrolled", "default-dir", "default-alias", "json"];
		it.each(closedKinds)("deletes a closed session (%s)", async (kind) => {
			const selector = kind === "prefix" ? "12345678" : kind === "full-id" ? sessionId : "saved";
			if (["never-enrolled", "default-dir", "default-alias"].includes(kind)) {
				rmSync(enrollment);
				rmSync(directory);
				rmSync(join(folder, "mesh", "bin", "cotal"));
				vi.stubEnv("HOME", folder);
				mkdirSync(getDefaultAgentDir(), { recursive: true });
				const alias = join(folder, "default-alias");
				symlinkSync(getDefaultAgentDir(), alias);
				vi.stubEnv(
					ENV_AGENT_DIR,
					kind === "never-enrolled" ? "" : kind === "default-dir" ? getDefaultAgentDir() : alias,
				);
				vi.spyOn(process, "cwd").mockReturnValue(folder);
				await handleDaemonCommand(["daemon", "delete", "saved"]);
			} else await run(selector, ...(kind === "json" ? ["--json"] : []));
			expect(deletions()).toEqual([{ type: "delete_saved_session", sessionPath }]);
			expect(process.exitCode ?? 0).toBe(0);
			expect(console.error).not.toHaveBeenCalled();
			await run();
			expect(process.exitCode).toBe(1);
			expect(deletions()).toHaveLength(1);
		});
		it.each([
			[{ versionOutput: "cotal-ai 0.79.0" }, "0.79.0"],
			[{ versionOutput: "unknown header" }, "unrecognized"],
			[{ versionFail: true }, "exit 2"],
		] as const)(
			"PR 198 refuses incompatible enrolled delete before a pending probe (%j)",
			async (version, reason) => {
				writeJson(control, { pending: 0, ackPending: 0, ...version });
				await run();
				expect(process.exitCode).toBe(1);
				expect(consoleErrorMessages.join(" ")).toContain("required 0.202.6");
				expect(consoleErrorMessages.join(" ")).toContain(reason);
				expect(JSON.parse(fs.readFileSync(control, "utf8")).checked).toBeUndefined();
				expect(deletions()).toEqual([]);
			},
		);

		it("W1 refuses a 7-character ID prefix before further daemon requests", async () => {
			await run("1234567");
			expect(process.exitCode).toBe(1);
			expect(JSON.parse(fs.readFileSync(control, "utf8")).checked).toBeUndefined();
			expect(daemonClientMock.instances[0]!.requests.map(({ type }) => type)).toEqual(["list_saved_sessions"]);
		});
		it.each(["id", "symlink"])("refuses a live session (%s)", async (match) => {
			const alias = join(folder, "alias.jsonl");
			symlinkSync(sessionPath, alias);
			daemonClientMock.behavior.sessions = [
				{ ...makeSessionSummary("active", match === "id" ? sessionId : "other", "saved"), sessionFile: alias },
			];
			await run();
			expect(process.exitCode).toBe(1);
			expect(consoleErrorMessages.join(" ")).toContain("stop it first");
			expect(deletions()).toEqual([]);
		});
		it.each([
			[3, 2],
			[0, 5],
			[5, 0],
		])("refuses %i pending plus %i ackPending", async (pending, ackPending) => {
			writeJson(control, { pending, ackPending });
			await run();
			expect(process.exitCode).toBe(1);
			expect(consoleErrorMessages.join(" ")).toContain("5 unacknowledged mesh messages");
			expect(deletions()).toEqual([]);
		});
		it.each([
			{ receipt: { pending: 0, ackPending: 0 } },
			{ envelope: { schemaVersion: 2 } },
			{ envelope: { command: "other" } },
			{ envelope: { outcome: "partial" } },
			{ envelope: { completeness: "partial" } },
			{ result: { kind: "wrong" } },
			{ result: { durable: "other" } },
			{ result: { pending: -1 } },
			{ result: { ackPending: 0.5 } },
			{ result: { pending: Number.MAX_SAFE_INTEGER, ackPending: 1 } },
		])("refuses invalid Cotal pending receipt %j without deletion", async (invalid) => {
			writeJson(control, { pending: 0, ackPending: 0, ...invalid });
			await run();
			expect(process.exitCode).toBe(1);
			expect(consoleErrorMessages.join(" ")).toContain("invalid counts");
			expect(deletions()).toEqual([]);
		});
		it.each([
			"pending",
			"unreadable",
			"grandchild",
			"zero",
			"unrelated",
			"ledger-error",
			"unlisted",
			"malformed",
			"empty",
			"dangling",
			"directory-error",
		])("checks deletion transcripts, not catalog descendants (%s)", async (kind) => {
			const artifacts = getSessionArtifactPathForFile(sessionPath);
			const child = {
				id: "child",
				path: join(kind === "unrelated" ? folder : artifacts, "sub-child", "child.jsonl"),
			};
			const grandchild = { id: "grandchild", path: join(child.path, "..", "nested", "grandchild.jsonl") };
			for (const member of [child, grandchild]) transcript(member.id, member.path);
			for (const [path, id] of [
				[artifacts, sessionId],
				[join(child.path, ".."), child.id],
			]) {
				mkdirSync(path, { recursive: true });
				new SemanticEdgeRecorder({ ledgerPath: join(path, "semantic-edges.jsonl"), sessionId: id });
			}
			writeFileSync(join(artifacts, "kernel.snapshot"), Buffer.from([0xff, 0x00, 0x7b]));
			writeFileSync(join(artifacts, "state.lock"), "");
			writeJson(join(artifacts, "rlm-subagents.jsonl"), {
				type: "rlm_subagent",
				childId: "sub-child",
				sessionName: "child",
				sessionDir: join(child.path, ".."),
				sessionFile: child.path,
				parentSessionId: sessionId,
				parentSessionFile: sessionPath,
				status: "completed",
				createdAt: 1,
				updatedAt: "2026-01-01T00:00:00.000Z",
			});
			const saved = { ...(await readSessionInfo(sessionPath))!, name: "saved" };
			if (kind === "ledger-error") {
				const ledger = new RlmSpawnLedger(folder, folder);
				vi.spyOn(ledger, "liveEdges").mockRejectedValue(new Error("ledger read failed"));
				const rows = await withPassiveRlmDescendantInfos([saved], ledger);
				daemonClientMock.behavior.savedSessions = rows.map((row) => ({ ...row }));
			} else if (kind !== "unlisted") {
				const rows = [grandchild, child, child].map((member) => ({
					...saved,
					...member,
					parentSessionPath: sessionPath,
					rlmDepth: 1,
				}));
				daemonClientMock.behavior.savedSessions.push(...rows);
			}
			if (kind === "malformed" || kind === "empty") writeFileSync(child.path, kind === "empty" ? "" : "{broken");
			if (kind === "dangling") {
				rmSync(child.path);
				symlinkSync(join(folder, "missing"), child.path);
			}
			if (kind === "directory-error")
				vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
					throw new Error("artifact listing denied");
				});
			const blocked = kind === "grandchild" ? "grandchild" : "child";
			writeJson(control, {
				pending: 0,
				ackPending: 0,
				sessions: { [blocked]: { pending: kind === "zero" ? 0 : 1, ackPending: 0, fail: kind === "unreadable" } },
			});
			await run();
			const checked = JSON.parse(fs.readFileSync(control, "utf8")).checked;
			if (kind === "zero") expect(checked.sort()).toEqual([sessionId, "child", "grandchild"]);
			const refused = kind !== "zero" && kind !== "unrelated";
			expect(process.exitCode ?? 0).toBe(refused ? 1 : 0);
			expect(deletions()).toEqual(refused ? [] : [{ type: "delete_saved_session", sessionPath }]);
			if (refused)
				expect(consoleErrorMessages.join(" ")).toContain(
					kind === "directory-error"
						? "Cannot enumerate"
						: kind === "malformed" || kind === "empty" || kind === "dangling"
							? child.path
							: `Cannot delete ${blocked}:`,
				);
		});
		it.each(["agent-dir", "socket", "socket-alias"])(
			"refuses absent enrollment with an override (%s)",
			async (kind) => {
				rmSync(enrollment);
				rmSync(directory);
				vi.stubEnv("HOME", folder);
				if (kind !== "agent-dir") vi.stubEnv(ENV_AGENT_DIR, "");
				vi.spyOn(process, "cwd").mockReturnValue(folder);
				await handleDaemonCommand([
					"daemon",
					...(kind === "agent-dir"
						? []
						: [kind === "socket" ? "--daemon-socket" : "--socket", join(folder, "daemon.sock")]),
					"delete",
					"saved",
				]);
				expect(process.exitCode).toBe(1);
				expect(deletions()).toEqual([]);
				expect(consoleErrorMessages.join(" ")).toContain("mesh enrollment is absent with an overridden");
			},
		);
		it.each(["unknown", "ambiguous", "suffix", "child"])("uses saved catalog resolution (%s)", async (kind) => {
			const saved = daemonClientMock.behavior.savedSessions[0]!;
			if (kind === "ambiguous") daemonClientMock.behavior.savedSessions.push({ ...saved, id: "12345678-other" });
			if (kind === "child") saved.rlmDepth = 1;
			await run(kind === "unknown" ? "missing" : kind === "suffix" ? "abcdef" : "saved");
			expect(process.exitCode).toBe(1);
			expect(consoleErrorMessages.join(" ")).toContain(
				kind === "ambiguous" ? 'Ambiguous session selector "saved"' : "No session found matching",
			);
			expect(deletions()).toEqual([]);
		});
		it("does not confuse a saved ID prefix with another session's stop-style suffix", async () => {
			const otherPath = join(folder, "other.jsonl");
			transcript("56abcdef-other", otherPath);
			daemonClientMock.behavior.savedSessions.push({ ...(await readSessionInfo(otherPath))!, name: "other" });
			await run("56abcdef");
			expect(process.exitCode ?? 0).toBe(0);
			expect(deletions()).toEqual([{ type: "delete_saved_session", sessionPath: otherPath }]);
		});
		it.each(["active-refusal", "unreachable", "file-failure"])("shows daemon failure (%s)", async (kind) => {
			if (kind === "active-refusal")
				daemonClientMock.behavior.deleteError = "Cannot delete the currently active session";
			if (kind === "unreachable") daemonClientMock.behavior.connectFails = true;
			if (kind === "file-failure")
				daemonClientMock.behavior.deleteResult = { ok: false, error: "delete permission denied" };
			await run();
			expect(process.exitCode).toBe(1);
			expect(consoleErrorMessages.join(" ")).toContain(
				kind === "unreachable"
					? "mock connect failed"
					: kind === "file-failure"
						? "delete permission denied"
						: "Cannot delete the currently active session",
			);
			expect(console.log).not.toHaveBeenCalled();
			expect(deletions()).toHaveLength(kind === "unreachable" ? 0 : 1);
		});
		it.each([
			"fail",
			"killed",
			"invalid",
			"change",
			"leave",
			"directory",
			"dangling",
			"missing-enrollment",
			"bad-enrollment",
			"bad-config",
			"bad-directory",
			"dangling-directory",
		])("pi-072fh refuses unreadable or changing mesh state (%s)", async (kind) => {
			writeJson(control, { pending: 0, ackPending: 0, [kind]: true });
			if (kind === "dangling") {
				rmSync(enrollment);
				symlinkSync(join(folder, "missing"), enrollment);
			}
			if (kind === "missing-enrollment") {
				rmSync(enrollment);
				writeFileSync(directory, "{}");
			}
			if (kind === "bad-enrollment") writeFileSync(enrollment, "{bad");
			if (kind === "bad-directory") writeFileSync(directory, "{bad");
			if (kind === "dangling-directory") {
				rmSync(directory);
				symlinkSync(join(folder, "missing"), directory);
			}
			if (kind === "bad-config") writeFileSync(join(folder, "mesh", "mesh.json"), "{}");
			await run();
			expect(process.exitCode).toBe(1);
			expect(consoleErrorMessages.join(" ")).toMatch(
				kind === "killed" ? /cotal deliver could not complete/ : /mesh|Mesh|counts|ENOENT/,
			);
			expect(deletions()).toEqual([]);
		});
	});

	it("ignores stale agent_end events before a daemon prompt starts", async () => {
		daemonClientMock.behavior.promptSucceeds = true;
		daemonClientMock.behavior.emitStaleAgentEndOnAttach = true;
		const command = handleDaemonCommand([
			"daemon",
			"--socket",
			"/tmp/prime-agent.sock",
			"prompt",
			"active-1",
			"hello",
		]);

		await flushPromises();

		const client = daemonClientMock.instances[0];
		expect(client?.requests.map((request) => request.type)).toEqual(["attach", "prompt"]);

		let resolved = false;
		void command.then(() => {
			resolved = true;
		});
		await flushPromises();
		expect(resolved).toBe(false);

		client?.emitMessage({ type: "session_event", activeSessionId: "active-1", event: { type: "agent_start" } });
		client?.emitMessage({ type: "session_event", activeSessionId: "active-1", event: { type: "agent_end" } });

		await expect(command).resolves.toBe(true);
		expect(client?.messageListenerCountAtClose).toBe(0);
		expect(client?.closeListenerCountAtClose).toBe(0);
	});

	it.each([
		["attach snapshot", "limit_reached"],
		["live update", "limit_reached"],
		["resync snapshot", "limit_reached"],
		["legacy attach", "idle"],
		["attach snapshot", "active"],
		["live update", "paused"],
		["resync snapshot", "paused"],
		["attach snapshot", "legacy"],
	] as const)("prints daemon attach goal status: %s (%s)", async (kind, status) => {
		const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const activeSessionId = "active-1";
		const goal = {
			...emptyGoalState(),
			status: status === "legacy" ? ("paused" as const) : status,
			...(status === "legacy"
				? { lastReason: "Saved goal needs confirmation. Use /goal." }
				: { turnsUsed: 2, maxTurns: status === "limit_reached" ? 2 : 3 }),
			...(status === "limit_reached" ? { lastReason: "Turn cap reached." } : {}),
			...(status === "paused" || status === "active"
				? {
						contract: {
							revision: "fixture",
							doneCondition: "ready",
							criteria: [],
							exclusions: [],
							stopAndAsk: [],
						},
					}
				: {}),
		};
		const state = makeSessionSummary(activeSessionId, "saved-1", "my-goal");
		const command = handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", "attach", activeSessionId]);
		try {
			await flushPromises();
			const client = daemonClientMock.instances[0];
			expect(client?.requests.map((request) => request.type)).toEqual(["attach"]);
			const attached = {
				type: "session_attached",
				activeSessionId,
				state,
				messages: [],
				...(kind === "attach snapshot" ? { snapshot: { state: { goal } } } : {}),
			};
			client?.emitMessage(attached);
			if (kind === "live update") {
				const event = { type: "goal_update", goal };
				client?.emitMessage({ type: "session_event", activeSessionId, event });
			} else if (kind === "resync snapshot") {
				const resynced = {
					type: "session_resynced",
					activeSessionId,
					snapshot: { state: { ...state, goal }, messages: [] },
				};
				client?.emitMessage(resynced);
			}
			const text = stripAnsi(output.mock.calls.map(([chunk]) => String(chunk)).join(""));
			expect(text).toContain("Attached to my-goal");
			if (kind === "legacy attach") {
				expect(text).not.toContain("Goal:");
			} else if (status === "limit_reached") {
				expect(text).toContain("2 / 2 turns");
				expect(text).toContain("Turn cap reached.");
				expect(text).toContain("Not verified");
				expect(text).toContain("TUI");
			} else if (status === "legacy") {
				expect(text).toContain("Goal paused · turns unavailable");
				expect(text).toContain("needs confirmation");
				expect(text).not.toContain("/goal resume");
			} else {
				expect(text).toContain(`Goal ${status} · 2/3`);
				if (status === "paused") expect(text).toContain("/goal resume");
				else expect(text).not.toContain("/goal resume");
			}
		} finally {
			const closed = { type: "session_closed", activeSessionId, reason: "Test complete" };
			daemonClientMock.instances[0]?.emitMessage(closed);
			try {
				await command;
			} finally {
				output.mockRestore();
				if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
				else Reflect.deleteProperty(process.stdin, "isTTY");
			}
		}
		expect(process.exitCode).toBeUndefined();
		expect(daemonClientMock.instances[0]?.requests.map((request) => request.type)).toEqual(["attach", "detach"]);
	});

	it.each([
		["with", { outcome: "retrying" }, { cancelled: true }],
		["without", {}, {}],
	])("daemon attach, which reads no run outcome, prints the same %s one (peterkc/prime-agent#278)", async (...row) => {
		const [, outcome, cancelled] = row;
		const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const activeSessionId = "active-1";
		const command = handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", "attach", activeSessionId]);
		try {
			await flushPromises();
			const client = daemonClientMock.instances[0];
			const state = makeSessionSummary(activeSessionId, "saved-1", "my-goal");
			const attached = { type: "session_attached", activeSessionId, state, messages: [] };
			client?.emitMessage(attached);
			output.mockClear();
			for (const event of [
				{ type: "agent_start" },
				{ type: "agent_end", messages: [], ...outcome },
				{ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled", ...cancelled },
			]) {
				client?.emitMessage({ type: "session_event", activeSessionId, event });
			}
			const text = stripAnsi(output.mock.calls.map(([chunk]) => String(chunk)).join(""));
			const lines = text.replaceAll("prime-agent> ", "").trim().split("\n");
			expect(lines).toEqual(["Agent started.", "Agent idle.", "Retry failed: Retry cancelled"]);
		} finally {
			const closed = { type: "session_closed", activeSessionId, reason: "Test complete" };
			daemonClientMock.instances[0]?.emitMessage(closed);
			try {
				await command;
			} finally {
				output.mockRestore();
				if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
				else Reflect.deleteProperty(process.stdin, "isTTY");
			}
		}
	});

	it("ends json attach when the session closes", async () => {
		const command = handleDaemonCommand([
			"daemon",
			"--socket",
			"/tmp/prime-agent.sock",
			"--json",
			"attach",
			"active-1",
		]);

		await flushPromises();

		const client = daemonClientMock.instances[0];
		expect(client?.requests.map((request) => request.type)).toEqual(["attach"]);

		client?.emitMessage({ type: "session_closed", activeSessionId: "active-1" });

		await expect(command).resolves.toBe(true);
		expect(client?.messageListenerCountAtClose).toBe(0);
		expect(client?.closeListenerCountAtClose).toBe(0);
	});

	it("chooses a terminating non-colliding default name past the safe-integer range", async () => {
		const unsafeIntegerName = "9007199254740992";
		daemonClientMock.behavior.sessions = [makeSessionSummary("active-1", "session-1", unsafeIntegerName)];

		await expect(handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock"])).resolves.toBe(true);

		const client = daemonClientMock.instances[1];
		expect(client?.requests[0]).toEqual({ type: "list", all: true });
		expect(client?.requests[1]).toMatchObject({ type: "create", name: "1" });
		expect(client?.requests[1]?.name).not.toBe(unsafeIntegerName);
	});

	it("resolves agent names before filtering scheduled prompts", async () => {
		daemonClientMock.behavior.sessions = [makeSessionSummary("active-1", "session-1", "alpha")];

		await expect(
			handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", "--json", "cron", "list", "alpha"]),
		).resolves.toBe(true);

		expect(daemonClientMock.instances[0]?.requests).toEqual([
			{ type: "list" },
			{ type: "cron_list", activeSessionId: "active-1", includeInactive: false },
		]);
	});

	it("lists the repository daemon and home-shortened session log", async () => {
		const repo = mkdtempSync(join(tmpdir(), "prime-list-"));
		const env = process.env.PRIME_AGENT_SESSION_DIR;
		try {
			cp.execFileSync("git", ["init"], { cwd: repo });
			vi.spyOn(process, "cwd").mockReturnValue(repo);
			const socket = repositoryDaemon(repo)!.socketPath;
			const name = basename(repo);
			const relativeLog = join(".prime", "agent", "sessions", "alpha.jsonl");
			daemonClientMock.behavior.sessions = [
				{ ...makeSessionSummary("active-1", "session-1", "alpha"), sessionFile: join(os.homedir(), relativeLog) },
			];

			await handleDaemonCommand(["daemon", "list"]);

			const lines = stripAnsi(String(vi.mocked(console.log).mock.calls[0]?.[0])).split("\n");
			expect(lines[0]).toBe(`Daemon: ${name} (${socket})`);
			expect(lines[1]?.trimEnd()).toMatch(/\bsession file$/);
			expect(lines[2]).toMatch(/^alpha\s+.*\bidle\b/);
			expect(lines[2]).toContain(join("~", relativeLog));
			expect(daemonClientMock.instances.map((client) => client.socketPath)).toEqual([socket, socket]);
			expect(daemonClientMock.instances.flatMap((client) => client.requests)).toEqual([
				{ type: "list", all: false },
			]);
		} finally {
			if (env === undefined) delete process.env.PRIME_AGENT_SESSION_DIR;
			else process.env.PRIME_AGENT_SESSION_DIR = env;
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("labels saved rows until the list reports them resident", async () => {
		const resident = makeSessionSummary("active-1", "session-1", "alpha");
		const log = join(tmpdir(), "beta.jsonl");
		const saved = {
			...makeSessionSummary("session-2", "session-2", "beta"),
			activeSessionId: undefined,
			lifecycle: "archived",
			sessionFile: log,
		};
		const argv = ["daemon", "list", "--all", "--socket", "/tmp/catalog-123.sock"];
		daemonClientMock.behavior.sessions = [resident, saved, { ...saved, sessionName: "gamma", lifecycle: "live" }];
		await handleDaemonCommand(argv);
		const first = stripAnsi(String(vi.mocked(console.log).mock.calls[0]?.[0])).split("\n");
		expect(first.find((line) => line.startsWith("alpha"))).toMatch(/\bidle\b/);
		expect(first.find((line) => line.startsWith("beta"))).toMatch(/archived \(saved\)/);
		expect(first.find((line) => line.startsWith("gamma"))).toMatch(/\bsaved\b/);

		daemonClientMock.behavior.sessions = [
			{ ...makeSessionSummary("active-2", "session-2", "beta"), sessionFile: log },
		];
		await handleDaemonCommand(argv);
		const second = stripAnsi(String(vi.mocked(console.log).mock.calls[1]?.[0]));
		expect(second).toMatch(/^beta\s+.*\bidle\b/m);
		expect(second).toContain(log);
		expect(second).not.toContain("saved");
		expect(daemonClientMock.instances.flatMap((client) => client.requests)).toEqual([
			{ type: "list", all: true },
			{ type: "list", all: true },
		]);
	});

	it.each([
		["empty", ""],
		["separator-only", sep],
	])("#243 keeps the absolute session file when home is %s", async (_kind, home) => {
		const sessionFile = join(sep, "logs", "alpha.jsonl");
		daemonClientMock.behavior.sessions = [{ ...makeSessionSummary("active-1", "session-1", "alpha"), sessionFile }];

		const homedir = vi.mocked(os.homedir).mockReturnValue(home);
		try {
			await handleDaemonCommand(["daemon", "list", "--socket", "/tmp/explicit.sock"]);
		} finally {
			homedir.mockReset();
		}

		const lines = String(vi.mocked(console.log).mock.calls[0]?.[0]).split("\n");
		expect(lines[2]).toContain(`  ${sessionFile}`);
	});

	it("renders a lookalike home path and control characters as one log cell", async () => {
		const path = join(`${os.homedir()}-backup`, "log\n\u001b[2J.jsonl");
		daemonClientMock.behavior.sessions = [
			{ ...makeSessionSummary("active-1", "session-1", "alpha"), sessionFile: path },
		];
		await handleDaemonCommand(["daemon", "list", "--socket", "/tmp/explicit.sock"]);

		const lines = String(vi.mocked(console.log).mock.calls[0]?.[0]).split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[2]).toContain(join(`${os.homedir()}-backup`, "log\\x0a\\x1b[2J.jsonl"));
	});

	it.each([
		["explicit", join(tmpdir(), "catalog-123.sock"), "catalog"],
		["suffix-only", join(tmpdir(), "-123.sock"), ""],
		["default", defaultDaemonSocketPath(), "default"],
	])("adds the %s daemon identity without changing JSON sessions", async (_kind, socketPath, name) => {
		const session = {
			...makeSessionSummary("active-1", "session-1", "alpha"),
			sessionFile: join(os.homedir(), "alpha.jsonl"),
		};
		const saved = {
			...makeSessionSummary("session-2", "session-2", "beta"),
			activeSessionId: undefined,
			lifecycle: "live",
			sessionFile: join(os.homedir(), "delayed\nreport.jsonl"),
		};
		const data = { sessions: [session, saved], busyClientOwnedSessionCount: 2 };
		vi.spyOn(daemonClientMock.MockDaemonClient.prototype, "request").mockResolvedValueOnce({
			type: "response",
			command: "list",
			success: true,
			data,
		});
		await handleDaemonCommand(["daemon", "list", "--all", "--json", "--socket", socketPath]);

		expect(console.log).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0]))).toEqual({
			...data,
			daemon: { name, socketPath: normalizeSocketPath(socketPath) },
		});
	});

	it("identifies a reachable daemon with no active sessions", async () => {
		const socketPath = defaultDaemonSocketPath();
		await handleDaemonCommand(["daemon", "list", "--socket", socketPath]);
		expect(console.log).toHaveBeenCalledExactlyOnceWith(
			`Daemon: default (${normalizeSocketPath(socketPath)})\nNo active agents.`,
		);
	});

	it("#243 lists a suffix-only daemon socket without a blank name", async () => {
		const socketPath = join(tmpdir(), "-123.sock");
		await handleDaemonCommand(["daemon", "list", "--socket", socketPath]);

		expect(console.log).toHaveBeenCalledExactlyOnceWith(
			`Daemon: (${normalizeSocketPath(socketPath)})\nNo active agents.`,
		);
	});

	it("#243 escapes a socket path with newline and CSI into one header line", () => {
		expect(formatListDaemonHeader("catalog", "/tmp/list\n\u001b[2J.sock")).toBe(
			"Daemon: catalog (/tmp/list\\x0a\\x1b[2J.sock)",
		);
	});

	const ALPHA_ROSTER = [makeSessionSummary("active-1", "session-1", "alpha")];
	it.each<[string, string[], boolean, boolean, Array<Record<string, unknown>>]>([
		["prints the sessions operator table", ["sessions"], false, false, ALPHA_ROSTER],
		["passes --all and dumps raw summaries with --json", ["--json", "sessions", "--all"], true, true, ALPHA_ROSTER],
		["reports an empty roster without a table", ["sessions"], false, false, []],
	])("%s", async (_name, argv, all, json, sessions) => {
		daemonClientMock.behavior.sessions = sessions;
		await expect(handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", ...argv])).resolves.toBe(true);

		expect(daemonClientMock.instances[0]?.requests).toEqual([{ type: "list", all }]);
		const logged = String(vi.mocked(console.log).mock.calls[0]?.[0]);
		if (json) {
			expect(JSON.parse(logged)).toEqual({ sessions });
		} else if (sessions.length === 0) {
			expect(logged).toBe("No active agents.");
		} else {
			expect(logged).toContain("alpha");
		}
	});

	it("rejects unknown sessions options", async () => {
		await handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", "sessions", "--bogus"]);
		expect(process.exitCode).toBe(1);
		expect(consoleErrorMessages.join(" ")).toContain("Unknown sessions option: --bogus");
	});

	// test-policy: allow conditional-or-disabled-test -- Unix fallback permissions are not used by Windows named pipes.
	it.skipIf(process.platform === "win32")(
		"#175 refuses an explicit shared socket before attempting a daemon start",
		async () => {
			const root = mkdtempSync("/tmp/pa175-start-");
			const longRoot = join(root, "é".repeat(60));
			const fallback = join(
				"/tmp",
				`prime-agent-${process.getuid?.()}-${createHash("sha256").update(longRoot).digest("hex").slice(0, 12)}`,
			);
			try {
				vi.spyOn(os, "tmpdir").mockReturnValue(longRoot);
				mkdirSync(fallback, { mode: 0o755 });
				fs.chmodSync(fallback, 0o755);
				spawnMock.calls.length = 0;
				await handleDaemonCommand(["daemon", "--socket", join(fallback, "explicit.sock"), "start"]);
				expect(process.exitCode).toBe(1);
				expect(consoleErrorMessages.join(" ")).toContain("0700 permissions");
				expect(daemonClientMock.instances).toHaveLength(0);
				expect(spawnMock.calls).toHaveLength(0);
				expect(fs.lstatSync(fallback).mode & 0o777).toBe(0o755);
			} finally {
				vi.mocked(os.tmpdir).mockReset();
				vi.restoreAllMocks();
				rmSync(fallback, { recursive: true, force: true });
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	// test-policy: allow conditional-or-disabled-test -- Unix directory modes are not used by Windows named pipes.
	it.skipIf(process.platform === "win32").each(["list", "sessions"])(
		"#175 %s reports a shared directory refusal instead of a missing daemon",
		async (command) => {
			const root = mkdtempSync("/tmp/pa175-probe-");
			const longRoot = join(root, "é".repeat(60));
			vi.spyOn(os, "tmpdir").mockReturnValue(longRoot);
			const dir = join(
				"/tmp",
				`prime-agent-${process.getuid?.()}-${createHash("sha256").update(longRoot).digest("hex").slice(0, 12)}`,
			);
			try {
				mkdirSync(dir, { mode: 0o700 });
				fs.chmodSync(dir, 0o755);
				cp.execFileSync("git", ["init"], { cwd: root });
				vi.spyOn(process, "cwd").mockReturnValue(root);
				vi.stubEnv("PRIME_AGENT_SESSION_DIR", undefined);
				vi.spyOn(daemonClientMock.MockDaemonClient.prototype, "connect").mockImplementation(async function (
					this: InstanceType<typeof daemonClientMock.MockDaemonClient>,
				) {
					ensureSharedDefaultDaemonSocketDir(this.socketPath);
				});
				const spawns = spawnMock.calls.length;
				await handleDaemonCommand(["daemon", command]);
				expect(process.exitCode).toBe(1);
				expect(consoleErrorMessages.join(" ")).toContain("0700 permissions");
				expect(spawnMock.calls).toHaveLength(spawns);
			} finally {
				vi.mocked(os.tmpdir).mockReset();
				vi.unstubAllEnvs();
				rmSync(dir, { recursive: true, force: true });
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("reports the startup timeout at 30 seconds when the daemon never listens", async () => {
		const socket = join(tmpdir(), `pa-start-${randomUUID()}.sock`);
		daemonClientMock.behavior.connectFails = true;
		vi.useFakeTimers({ toFake: ["Date"] });
		const delay = vi.mocked(timers.setTimeout);
		const original = delay.getMockImplementation()!;
		delay.mockImplementation(async (ms, value) => {
			vi.setSystemTime(Date.now() + ms!);
			return value;
		});
		try {
			const started = Date.now();
			await handleDaemonCommand(["daemon", "--socket", socket, "start"]);
			expect(Date.now() - started).toBe(30_000);
			expect(consoleErrorMessages.join("\n")).toBe(
				`Error: Timed out waiting for daemon to start on ${normalizeSocketPath(socket)}`,
			);
			expect(process.exitCode).toBe(1);
		} finally {
			delay.mockImplementation(original);
			vi.useRealTimers();
		}
	});

	it("prints the created session for non-interactive --json open instead of attaching", async () => {
		daemonClientMock.behavior.createdSession = makeSessionSummary("active-open-1", "session-open-1", "open-1");
		const logCalls: unknown[][] = [];
		vi.spyOn(console, "log").mockImplementation((...messages: unknown[]) => {
			logCalls.push(messages);
		});

		await expect(handleDaemonCommand(["daemon", "--socket", "/tmp/prime-agent.sock", "--json"])).resolves.toBe(true);

		// No attach-guard error: the machine-readable path prints the summary and exits.
		expect(process.exitCode).toBeUndefined();
		expect(consoleErrorMessages).toEqual([]);
		const client = daemonClientMock.instances.at(-1);
		expect(client?.requests.some((request) => request.type === "attach")).toBe(false);
		expect(logCalls.length).toBe(1);
		expect(() => JSON.parse(String(logCalls[0]?.[0]))).not.toThrow();
	});
});

function makeSessionSummary(activeSessionId: string, sessionId: string, sessionName: string): Record<string, unknown> {
	return {
		id: activeSessionId,
		activeSessionId,
		sessionId,
		sessionName,
		cwd: "/tmp/project",
		lifecycle: "ready",
		activity: "idle",
		isSessionActive: false,
		isStreaming: false,
		isCompacting: false,
		attachedClients: 0,
		messageCount: 0,
		sessionActions: { queuedCount: 0, steering: [], followUps: [] },
	};
}

async function flushPromises(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}
