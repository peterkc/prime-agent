import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall, type ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import type { AgentAutonomousStatus } from "../src/core/autonomous.js";
import * as autonomous from "../src/core/autonomous.js";
import {
	createCompactionOutcomeMessage,
	createCustomMessage,
	createHarnessDigestMessage,
	createRefinementOutcomeMessage,
	createSessionSlashCommandResultMessage,
} from "../src/core/messages.js";
import type { AgentSessionEventListener, SessionShutdownEvent } from "../src/index.js";
import { InProcessAgentConnection } from "../src/modes/agent-connection/in-process-agent-connection.js";
import type { AgentConnectionEventListener, AgentConnectionSnapshot } from "../src/modes/agent-connection/types.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import { selectHeadlessTerminalResult } from "../src/modes/headless-completion.js";
import { runPrintMode, runPrintModeWithConnection } from "../src/modes/print-mode.js";
import type * as shell from "../src/utils/shell.js";
import { useKernelPython } from "./helpers/kernel-bootstrap-timeout.js";
import { createHarness, type Harness } from "./suite/harness.js";
import { createDeferred } from "./suite/scheduling.js";

const output = vi.hoisted(() => ({ write: vi.fn(), flush: vi.fn(async () => {}) }));
vi.mock("../src/core/output-guard.js", () => ({
	writeRawStdout: output.write,
	flushRawStdout: output.flush,
}));
vi.mock("../src/utils/shell.js", async (importOriginal) => ({
	...(await importOriginal<typeof shell>()),
	killTrackedDetachedChildren: vi.fn(),
}));

type EmitEvent = SessionShutdownEvent;

type FakeExtensionRunner = {
	hasHandlers: (eventType: string) => boolean;
	emit: ReturnType<typeof vi.fn<(event: EmitEvent) => Promise<void>>>;
};

type FakeSession = {
	sessionManager: { getHeader: () => object | undefined };
	agent: { waitForIdle: ReturnType<typeof vi.fn<() => Promise<void>>> };
	waitForIdle: ReturnType<typeof vi.fn<() => Promise<void>>>;
	waitForRlmQuiescence: ReturnType<typeof vi.fn<() => Promise<void>>>;
	state: { messages: AgentMessage[] };
	messages: AgentMessage[];
	extensionRunner: FakeExtensionRunner;
	bindExtensions: ReturnType<typeof vi.fn>;
	subscribe: ReturnType<typeof vi.fn<(listener: AgentSessionEventListener) => () => void>>;
	prompt: ReturnType<typeof vi.fn>;
	promptAndWait: ReturnType<typeof vi.fn>;
	reload: ReturnType<typeof vi.fn>;
	getAutonomousStatus: ReturnType<typeof vi.fn<() => AgentAutonomousStatus>>;
	recordHostAutonomousContinuation: ReturnType<typeof vi.fn>;
	refreshAutonomousGates: ReturnType<typeof vi.fn>;
};

type FakeRuntimeHost = {
	session: FakeSession;
	newSession: ReturnType<typeof vi.fn>;
	fork: ReturnType<typeof vi.fn>;
	switchSession: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	setRebindSession: ReturnType<typeof vi.fn>;
};

function createAssistantMessage(options?: {
	text?: string;
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: options?.text ? [{ type: "text", text: options.text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? "stop",
		errorMessage: options?.errorMessage,
		timestamp: Date.now(),
	};
}

function createRuntimeHost(
	assistantMessage: AgentMessage | AgentMessage[],
	autonomousStatus: AgentAutonomousStatus = {
		enabled: false,
		continuationsUsed: 0,
		turnsUsed: 0,
		tokensUsed: 0,
		limits: { maxContinuations: 3, maxTurns: 12, maxTokens: 80_000, timeoutMs: 1_800_000 },
		gates: { commands: [], maxRetries: 3, timeoutMs: 300_000 },
		gateAttempts: {},
	},
): FakeRuntimeHost {
	const extensionRunner: FakeExtensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_shutdown",
		emit: vi.fn(async () => {}),
	};

	const state = { messages: Array.isArray(assistantMessage) ? assistantMessage : [assistantMessage] };
	const waitForIdle = vi.fn(async () => {});

	const session: FakeSession = {
		sessionManager: { getHeader: () => undefined },
		agent: { waitForIdle: vi.fn(async () => {}) },
		waitForIdle,
		waitForRlmQuiescence: waitForIdle,
		state,
		messages: state.messages,
		extensionRunner,
		bindExtensions: vi.fn(async () => {}),
		subscribe: vi.fn((_listener: AgentSessionEventListener) => () => {}),
		prompt: vi.fn(async () => {}),
		promptAndWait: vi.fn(async () => {}),
		reload: vi.fn(async () => {}),
		getAutonomousStatus: vi.fn(() => autonomousStatus),
		recordHostAutonomousContinuation: vi.fn(),
		refreshAutonomousGates: vi.fn(),
	};

	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

type RunOptions = Parameters<typeof runPrintMode>[1];

const run = (host: FakeRuntimeHost, options: RunOptions = { mode: "text" }) =>
	runPrintMode(host as unknown as Parameters<typeof runPrintMode>[0], options);

const AUTONOMOUS_LIMITS = { maxContinuations: 10, maxTurns: 20, maxTokens: 100_000, timeoutMs: 60_000 };

const gateFailure = (attempt: number, exitText = "exited 1", output = "0/9") => ({
	command: "verify-public",
	attempt,
	exitText,
	output,
});

const gateStatus = (over: Partial<AgentAutonomousStatus> = {}): AgentAutonomousStatus => ({
	enabled: true,
	continuationsUsed: 1,
	turnsUsed: 2,
	tokensUsed: 100,
	startedAt: Date.now(),
	limits: AUTONOMOUS_LIMITS,
	gates: { commands: ["verify-public"], maxRetries: 3, timeoutMs: 300_000 },
	gateAttempts: { "verify-public": 1 },
	lastGateFailure: gateFailure(1),
	...over,
});

const STALLED_GATE = gateFailure(
	1,
	"not rerun: workspace unchanged since previous failed gate",
	"edit source files before attempting to finish again",
);

const sessionCommandResult = (text: string, success: boolean) =>
	createSessionSlashCommandResultMessage(text, {
		command: { name: "goal", args: "status", text: "/goal status" },
		success,
		severity: success ? "info" : "error",
		...(success ? {} : { error: "bad arguments" }),
	});

const compactionOutcome = (text: string, outcome: "skipped" | "failed") =>
	createCompactionOutcomeMessage(text, { reason: "requested", outcome });

const noProgressStop = (reason: "threshold" | "overflow" = "threshold") =>
	createCompactionOutcomeMessage("Auto-compaction stopped", {
		reason,
		outcome: "skipped",
		stoppedForNoProgress: true,
	});

function recordPromptMessages(session: FakeSession, messages: AgentMessage[]): void {
	session.promptAndWait.mockImplementationOnce(async () => {
		const [listener] = session.subscribe.mock.calls[0];
		for (const message of messages) {
			session.state.messages.push(message);
			listener({ type: "message_end", message });
		}
	});
}

const refinementOutcome = () =>
	createRefinementOutcomeMessage({
		id: "refine-1",
		summary: "Added a local memory.",
		rationale: "",
		expectedOutcome: "",
		appliedEdits: [],
		harnessStatePath: "/tmp/harness/state.json",
		scope: "local",
	});

describe("selectHeadlessTerminalResult", () => {
	const assistant = createAssistantMessage({ text: "final answer" });
	const failed = compactionOutcome("Compaction failed", "failed");
	const skipped = compactionOutcome("Requested compaction skipped", "skipped");

	it.each([
		[
			"skips a malformed terminal outcome without hiding an earlier valid failure",
			[assistant, failed, { ...failed, details: { reason: "unknown", outcome: "failed" } } as AgentMessage],
			{ primary: assistant, compactionOutcomes: [failed] },
		],
		[
			"selects the saved assistant output past a resume-injected harness digest",
			[assistant, createHarnessDigestMessage("# Continual Harness State\n\nmemory: 0")],
			{ primary: assistant, compactionOutcomes: [] },
		],
		[
			"does not select a result across a user-message barrier",
			[assistant, { role: "user", content: "next request", timestamp: Date.now() } as AgentMessage, skipped],
			{ primary: undefined, compactionOutcomes: [skipped] },
		],
		[
			"does not select a result across a custom-message barrier",
			[
				assistant,
				createCustomMessage("extension.notice", "unrelated", true, undefined, new Date().toISOString()),
				skipped,
			],
			{ primary: undefined, compactionOutcomes: [skipped] },
		],
	])("%s", (_label, messages, expected) => {
		expect(selectHeadlessTerminalResult(messages)).toEqual(expected);
	});
});

describe("runPrintMode exit codes", () => {
	it.each([
		["text", "threshold"],
		["text", "overflow"],
		["json", "threshold"],
		["json", "overflow"],
	] as const)("#372: exits 1 in %s mode when the governor stops %s compaction", async (mode, reason) => {
		const runtimeHost = createRuntimeHost([]);
		recordPromptMessages(runtimeHost.session, [noProgressStop(reason)]);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(run(runtimeHost, { mode, initialMessage: "Run" })).resolves.toBe(1);
		expect(error.mock.calls).toEqual([[expect.stringMatching(/auto-compaction stopped/i)]]);
	});

	it.each([
		["followed by a tool result", false, 1],
		["only in saved history", true, 0],
	] as const)("#372: handles a governor stop %s", async (_label, historical, expected) => {
		const stop = noProgressStop();
		const runtimeHost = createRuntimeHost(historical ? [stop] : []);
		if (!historical) {
			runtimeHost.session.promptAndWait.mockImplementationOnce(async () => {
				runtimeHost.session.state.messages.push(stop, {
					role: "toolResult",
					toolCallId: "read-1",
					toolName: "read",
					content: [],
					isError: false,
					timestamp: 0,
				});
			});
		}
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(run(runtimeHost, { mode: "text", initialMessage: "Run" })).resolves.toBe(expected);
		expect(error.mock.calls).toEqual([[expect.stringMatching(/auto-compaction stopped/i)]]);
	});

	it("#372: preserves a live governor stop removed from the final context by a later prompt", async () => {
		const runtimeHost = createRuntimeHost([]);
		const { session } = runtimeHost;
		recordPromptMessages(session, [noProgressStop()]);
		session.promptAndWait.mockImplementationOnce(async () => {
			session.state.messages = [createAssistantMessage({ text: "done" })];
		});

		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(run(runtimeHost, { mode: "text", initialMessage: "Run", messages: ["Continue"] })).resolves.toBe(1);
		expect(error.mock.calls).toEqual([[expect.stringMatching(/auto-compaction stopped/i)]]);
	});

	it.each([
		["assistant output", () => [createAssistantMessage({ text: "done" })], 0],
		["a successful session command result", () => [sessionCommandResult("No active goal.", true)], 0],
		["a failed session command result", () => [sessionCommandResult("Command failed: bad arguments", false)], 1],
		[
			"an assistant error",
			() => [createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" })],
			1,
		],
		[
			"assistant output followed by a skipped compaction outcome",
			() => [createAssistantMessage({ text: "done" }), compactionOutcome("Requested compaction skipped", "skipped")],
			0,
		],
		[
			"assistant output followed by a refinement outcome",
			() => [createAssistantMessage({ text: "done" }), refinementOutcome()],
			0,
		],
		["an outcome-only failure", () => [compactionOutcome("Context overflow recovery failed", "failed")], 1],
		[
			"a session command result followed by a compaction outcome",
			() => [
				sessionCommandResult("No active goal.", true),
				compactionOutcome("Requested compaction skipped", "skipped"),
			],
			0,
		],
	])("exits %s => %s", async (_label, makeMessages, expected) => {
		const runtimeHost = createRuntimeHost(makeMessages());
		vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(run(runtimeHost)).resolves.toBe(expected);
	});

	it.each([
		[
			"text",
			{
				mode: "text" as const,
				initialMessage: "Say done",
				initialImages: [{ type: "image", mimeType: "image/png", data: "abc" }] as ImageContent[],
			},
			"Say done",
			{ images: [{ type: "image", mimeType: "image/png", data: "abc" }] },
		],
		["json", { mode: "json" as const, messages: ["hello"] }, "hello", {}],
	])("forwards an interactive prompt in %s mode", async (_mode, options, expectedMessage, expectedOptions) => {
		const runtimeHost = createRuntimeHost([createAssistantMessage({ text: "done" })]);
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(run(runtimeHost, options)).resolves.toBe(0);
		expect(stderr).not.toHaveBeenCalled();
		expect(runtimeHost.session.promptAndWait).toHaveBeenCalledWith(expectedMessage, {
			...expectedOptions,
			source: "interactive",
			liftUserStop: true,
		});
	});

	it.each(["terminal", "recovers"] as const)(
		"peterkc/prime-agent#411: handles mocked daemon connection events during completion: %s",
		async (outcome) => {
			const runtime = createRuntimeHost(createAssistantMessage({ text: "Final response." }));
			const connection = new InProcessAgentConnection(runtime as unknown as AgentSessionRuntime);
			const started = createDeferred();
			const finish = createDeferred<AgentAutonomousStatus>();
			let publish: AgentConnectionEventListener | undefined;
			vi.spyOn(connection, "subscribe").mockImplementation((listener) => {
				publish = listener;
				return () => {};
			});
			vi.spyOn(connection, "waitForHeadlessCompletion").mockImplementation(() => {
				started.resolve();
				return finish.promise;
			});
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const run = runPrintModeWithConnection(connection, { mode: "text" });
			try {
				await started.promise;
				if (!publish) throw new Error("Print did not subscribe");
				await publish({ type: "connection_status", status: "reconnecting" });
				if (outcome === "terminal") {
					await publish({ type: "closed", error: "Daemon could not reconnect." });
					await setImmediate();
					expect(
						runtime.dispose,
						"terminal close must dispose without waiting for a daemon response",
					).toHaveBeenCalledOnce();
					await expect(run).resolves.toBe(1);
					expect(error).toHaveBeenCalledWith("Daemon could not reconnect.");
				} else {
					await publish({ type: "connection_status", status: "connected" });
					await setImmediate();
					expect(runtime.dispose).not.toHaveBeenCalled();
					finish.resolve(runtime.session.getAutonomousStatus());
					await expect(run).resolves.toBe(0);
					expect(output.write).toHaveBeenLastCalledWith("Final response.\n");
				}
			} finally {
				finish.resolve(runtime.session.getAutonomousStatus());
				await run;
			}
		},
	);

	it.each([
		["json", "a resync", 1],
		["json", "an outage without a resync", 1],
		["text", "a resync", 0],
		["text", "an outage without a resync", 0],
	] as const)("peterkc/prime-agent#604: %s mode after %s exits %i", async (mode, cause, expected) => {
		const runtime = createRuntimeHost(createAssistantMessage({ text: "Final response." }));
		const connection = new InProcessAgentConnection(runtime as unknown as AgentSessionRuntime);
		vi.spyOn(connection, "subscribe").mockImplementation((listener) => {
			void listener(
				cause === "a resync"
					? { type: "session_resynced", snapshot: {} as AgentConnectionSnapshot }
					: { type: "connection_status", status: "reconnecting" },
			);
			return () => {};
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(runPrintModeWithConnection(connection, { mode })).resolves.toBe(expected);

		if (mode === "json") {
			expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("JSON output may be missing events"));
		} else expect(error).not.toHaveBeenCalled();
	});

	it("disposes the connection before exiting on SIGINT", async () => {
		const runtimeHost = createRuntimeHost([createAssistantMessage({ text: "done" })]);
		const { session } = runtimeHost;
		let resolvePrompt: (() => void) | undefined;
		session.promptAndWait.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					resolvePrompt = resolve;
				}),
		);
		const onSpy = vi.spyOn(process, "on");
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);

		const runPromise = run(runtimeHost, { mode: "text", initialMessage: "Wait" });
		await vi.waitFor(() => expect(session.promptAndWait).toHaveBeenCalled());
		const handler = onSpy.mock.calls.find(([event]) => event === "SIGINT")?.[1];
		if (typeof handler !== "function") throw new Error("SIGINT handler was not registered");

		handler();

		await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130));
		expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
		resolvePrompt?.();
		await expect(runPromise).resolves.toBe(0);
	});
});

describe("runPrintMode autonomous gate loop", () => {
	const PROMPT_OPTIONS = {
		streamingBehavior: "followUp",
		internalPrompt: true,
		suppressAutonomousContinuation: true,
	};

	type GateExpectation = { exitCode: number; prompts: number; errorContains?: string };

	it.each<[string, AgentAutonomousStatus[], GateExpectation]>([
		[
			"stops once the gate retry budget is exhausted",
			[gateStatus({ gateAttempts: { "verify-public": 4 }, lastGateFailure: { ...STALLED_GATE, attempt: 4 } })],
			{ exitCode: 1, prompts: 0, errorContains: "still failing after attempt 4/3" },
		],
		[
			"stops once maxContinuations is reached",
			[
				gateStatus({
					continuationsUsed: 3,
					limits: { ...AUTONOMOUS_LIMITS, maxContinuations: 3 },
				}),
			],
			{ exitCode: 1, prompts: 0, errorContains: "maxContinuations reached (3/3)" },
		],
		[
			"names the limit that stopped a still-failing gate",
			[
				gateStatus({
					continuationsUsed: 34,
					tokensUsed: 2_000_000,
					limits: { maxContinuations: 999, maxTurns: 1000, maxTokens: 2_000_000, timeoutMs: 1_800_000 },
					gates: { commands: ["verify-public"], maxRetries: 999, timeoutMs: 300_000 },
					gateAttempts: { "verify-public": 34 },
					lastGateFailure: gateFailure(34),
				}),
			],
			{ exitCode: 1, prompts: 0, errorContains: "maxTokens reached (2000000/2000000)" },
		],
		[
			"stops an ungated autonomous run at its limit",
			[
				gateStatus({
					continuationsUsed: 3,
					limits: { ...AUTONOMOUS_LIMITS, maxContinuations: 3 },
					gates: { commands: [], maxRetries: 3, timeoutMs: 300_000 },
					gateAttempts: {},
					lastGateFailure: undefined,
				}),
			],
			{ exitCode: 1, prompts: 0, errorContains: "Autonomous run stopped before terminal evidence" },
		],
		[
			"keeps prompting while the gate fails below its retry limit, then finishes",
			[
				gateStatus(),
				gateStatus({
					continuationsUsed: 2,
					turnsUsed: 3,
					gateAttempts: { "verify-public": 2 },
					lastGateFailure: gateFailure(2, "exited 1", "0/9 summary"),
				}),
				gateStatus({
					continuationsUsed: 2,
					turnsUsed: 4,
					gateAttempts: { "verify-public": 2 },
					lastGateFailure: undefined,
				}),
			],
			{ exitCode: 0, prompts: 2 },
		],
		[
			"continues prompting when gate attempts stall but autonomous usage advances",
			[
				gateStatus(),
				gateStatus({ continuationsUsed: 2, turnsUsed: 3, lastGateFailure: STALLED_GATE }),
				gateStatus({ continuationsUsed: 3, turnsUsed: 4, lastGateFailure: STALLED_GATE }),
				gateStatus({ continuationsUsed: 10, turnsUsed: 5, lastGateFailure: STALLED_GATE }),
			],
			{ exitCode: 1, prompts: 3 },
		],
		[
			"keeps prompting on repeated gate progress until a limit stops the run",
			[7, 8, 9, 10].map((continuationsUsed) =>
				gateStatus({
					continuationsUsed,
					turnsUsed: continuationsUsed + 1,
					gates: { commands: ["verify-public"], maxRetries: 20, timeoutMs: 300_000 },
					gateAttempts: { "verify-public": 7 },
					lastGateFailure: { ...STALLED_GATE, attempt: 7 },
				}),
			),
			{ exitCode: 1, prompts: 3 },
		],
	])("%s", async (_label, statuses, expected) => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "still failing" }), statuses[0]);
		const { session } = runtimeHost;
		let statusIndex = 0;
		session.getAutonomousStatus.mockImplementation(
			() => statuses[Math.min(statusIndex++, statuses.length - 1)] as AgentAutonomousStatus,
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(run(runtimeHost)).resolves.toBe(expected.exitCode);
		expect(session.prompt).toHaveBeenCalledTimes(expected.prompts);
		expect(session.recordHostAutonomousContinuation).toHaveBeenCalledTimes(expected.prompts);
		if (expected.prompts > 0) {
			expect(session.waitForIdle).toHaveBeenCalledBefore(session.prompt);
			expect(session.prompt.mock.calls[0][1]).toEqual(PROMPT_OPTIONS);
		}
		if (expected.errorContains) {
			expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(expected.errorContains));
		}
	});

	it("re-runs the gates after a host-driven retry and exits clean when they pass", async () => {
		const failing = gateStatus({ continuationsUsed: 0, turnsUsed: 1 });
		const passing = gateStatus({
			continuationsUsed: 1,
			turnsUsed: 2,
			tokensUsed: 200,
			gateAttempts: { "verify-public": 0 },
			lastGateFailure: undefined,
		});
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "fixed the gate" }), failing);
		const { session } = runtimeHost;
		let currentStatus = failing;
		session.getAutonomousStatus.mockImplementation(() => currentStatus);
		session.refreshAutonomousGates.mockImplementation(() => {
			currentStatus = passing;
		});

		await expect(run(runtimeHost)).resolves.toBe(0);
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(session.recordHostAutonomousContinuation).toHaveBeenCalledTimes(1);
		expect(session.refreshAutonomousGates).toHaveBeenCalledTimes(1);
	});

	it("keeps gate prompting after a transient assistant error while limits remain", async () => {
		const statuses = [
			gateStatus(),
			gateStatus({
				turnsUsed: 3,
				tokensUsed: 200,
				gateAttempts: { "verify-public": 2 },
				lastGateFailure: gateFailure(2),
			}),
			gateStatus({
				turnsUsed: 4,
				tokensUsed: 300,
				gateAttempts: { "verify-public": 2 },
				lastGateFailure: gateFailure(2),
			}),
			gateStatus({
				turnsUsed: 5,
				tokensUsed: 400,
				gateAttempts: { "verify-public": 2 },
				lastGateFailure: undefined,
			}),
		];
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "still failing" }), statuses[0]);
		const { session } = runtimeHost;
		let statusIndex = 0;
		session.getAutonomousStatus.mockImplementation(
			() => statuses[Math.min(statusIndex++, statuses.length - 1)] as AgentAutonomousStatus,
		);
		session.prompt.mockImplementationOnce(async () => {
			session.state.messages = [
				createAssistantMessage({ stopReason: "error", errorMessage: "provider down" }),
				compactionOutcome("Auto-compaction failed", "failed"),
			];
		});
		session.prompt.mockImplementationOnce(async () => {
			session.state.messages = [createAssistantMessage({ text: "still failing" })];
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		// The transient error is not terminal: the loop keeps its gate budget.
		await expect(run(runtimeHost)).resolves.toBe(0);
		expect(session.prompt).toHaveBeenCalledTimes(2);
		expect(session.recordHostAutonomousContinuation).toHaveBeenCalledTimes(2);
		expect(errorSpy).not.toHaveBeenCalledWith("provider down");
	});

	it("waits for a queued follow-up turn before evaluating transient assistant errors", async () => {
		const statuses = [
			gateStatus({ continuationsUsed: 0, turnsUsed: 1, limits: { ...AUTONOMOUS_LIMITS, maxContinuations: 1 } }),
			gateStatus({
				continuationsUsed: 1,
				tokensUsed: 200,
				limits: { ...AUTONOMOUS_LIMITS, maxContinuations: 1 },
				lastGateFailure: undefined,
			}),
		];
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider down" }),
			statuses[0],
		);
		const { session } = runtimeHost;
		let statusIndex = 0;
		session.getAutonomousStatus.mockImplementation(
			() => statuses[Math.min(statusIndex++, statuses.length - 1)] as AgentAutonomousStatus,
		);
		let waitCount = 0;
		session.waitForIdle.mockImplementation(async () => {
			waitCount++;
			if (waitCount === 2) {
				session.state.messages = [createAssistantMessage({ text: "queued retry completed" })];
			}
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(run(runtimeHost)).resolves.toBe(0);
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(session.waitForIdle).toHaveBeenCalledTimes(3);
		expect(errorSpy).not.toHaveBeenCalledWith("provider down");
	});
});

function testDeadline(ms: number, message: string) {
	const expired = once(AbortSignal.timeout(ms), "abort").then(() => {
		throw new Error(message);
	});
	return <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, expired]);
}

function connectionForHarness({ session }: Harness): InProcessAgentConnection {
	return new InProcessAgentConnection({
		session,
		setRebindSession() {},
		dispose: () => session.disposeAsync({ kernelSnapshot: false }),
	} as AgentSessionRuntime);
}

describe("runPrintMode with a live session", () => {
	it("peterkc/prime-agent#411: prints a saved answer when resuming a stopped session without a prompt", async () => {
		const original = await createHarness({ persistSession: true });
		let resumed: Harness | undefined;
		try {
			original.setResponses([fauxAssistantMessage("Saved answer.")]);
			await original.session.promptAndWait("Answer this.");
			original.session.requestAbort({ userStop: true });
			await original.session.disposeAsync({ kernelSnapshot: false });
			const existingSessionFile = original.sessionManager.getSessionFile();
			if (!existingSessionFile) throw new Error("Expected a saved session file");
			resumed = await createHarness({ existingSessionFile });
			expect(resumed.session.isUserStopped).toBe(true);
			const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
			await expect(runPrintModeWithConnection(connectionForHarness(resumed), { mode: "text" })).resolves.toBe(0);
			expect(output.write).toHaveBeenLastCalledWith("Saved answer.\n");
			expect(stderr).not.toHaveBeenCalled();
		} finally {
			resumed?.cleanup();
			original.cleanup();
		}
	});

	it("peterkc/prime-agent#427 waits for an in-flight autonomous gate before printing the final result", async () => {
		const child = await createHarness();
		const finishChild = createDeferred();
		const gateStarted = createDeferred();
		const finishGate = createDeferred();
		const parent = await createHarness({
			rlmMaxDepth: 1,
			autonomous: { enabled: true, gates: { commands: [`"${process.execPath}" -e "process.exit(0)"`] } },
			subagentRuntimeHost: {
				createRlmSubagentRuntime: async () => ({ session: child.session }),
				deleteRlmSubagentRuntime: async () => {},
			},
		});
		const { session } = parent;
		const decide = autonomous.shouldAutonomouslyContinue;
		vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
			gateStarted.resolve();
			await finishGate.promise;
			return decide(...args);
		});
		child.setResponses([
			async () => {
				await finishChild.promise;
				return fauxAssistantMessage("Child is done.");
			},
		]);
		parent.setResponses([fauxAssistantMessage("Waiting for the child."), fauxAssistantMessage("Read child result.")]);
		const connection = connectionForHarness(parent);
		const shutdown = vi.spyOn(connection, "dispose");
		const promptAndWait = connection.promptAndWait.bind(connection);
		vi.spyOn(connection, "promptAndWait").mockImplementationOnce(async (...args) => {
			await promptAndWait(...args);
			finishChild.resolve();
			await gateStarted.promise;
		});
		const printed = output.write.mock.calls.length;
		let run: Promise<number> | undefined;
		try {
			await session.runRlmChild("Do the child task.", { name: "worker" });
			run = runPrintModeWithConnection(connection, { mode: "text", initialMessage: "Do the work." });
			await gateStarted.promise;
			await setImmediate();
			expect(
				{ printed: output.write.mock.calls.slice(printed), shutdowns: shutdown.mock.calls.length },
				"print must not emit its final result or start shutdown before the gate decides",
			).toEqual({ printed: [], shutdowns: 0 });
			finishGate.resolve();
			await expect(run).resolves.toBe(0);
			expect(output.write).toHaveBeenLastCalledWith("Read child result.\n");
		} finally {
			finishChild.resolve();
			finishGate.resolve();
			await run;
			await session.disposeAsync({ kernelSnapshot: false });
			parent.cleanup();
			child.cleanup();
		}
	});

	describe("background bash() completion", () => {
		useKernelPython();

		it.each([
			["text", "finite", 0],
			["json", "finite", 0],
			["text", "provider error", 1],
			["json", "provider error", 0],
			["text", "detached process", 0],
			["text", "user stop", 1],
			["text", "stop before wait", 0],
			["text", "child command", 0],
			["text", "child provider error", 0],
		] as const)("peterkc/prime-agent#411: %s mode waits correctly for %s", async (mode, outcome, expected) => {
			const sockets = new Set<Socket>();
			const connected = createDeferred<{ socket: Socket; closed: Promise<unknown> }>();
			const server = createServer((socket) => {
				sockets.add(socket);
				connected.resolve({ socket, closed: once(socket, "close") });
			});
			const childOutcome = outcome === "child command" || outcome === "child provider error";
			const harness = await createHarness({ settings: { retry: { enabled: false } } });
			const child = childOutcome
				? await createHarness({ rlmDepth: 1, settings: { retry: { enabled: false } } })
				: undefined;
			const { session } = harness;
			const worker = child ?? harness;
			const connection = connectionForHarness(harness);
			if (outcome === "stop before wait") {
				const prompt = connection.promptAndWait.bind(connection);
				vi.spyOn(connection, "promptAndWait").mockImplementationOnce(async (...args) => {
					await prompt(...args);
					await connection.abort();
					expect(session.isUserStopped).toBe(true);
				});
			}
			const shutdown = vi.spyOn(connection, "dispose");
			const completionStarted = createDeferred<boolean>();
			const complete = connection.waitForHeadlessCompletion.bind(connection);
			vi.spyOn(connection, "waitForHeadlessCompletion").mockImplementationOnce((options) => {
				completionStarted.resolve(session.isSessionActive);
				return complete(options);
			});
			const wait = testDeadline(20_000, "The Bash fixture did not settle");
			const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
			const printed = output.write.mock.calls.length;
			let run: Promise<number> | undefined;
			let childTurn: Promise<void> | undefined;
			let bashPid: string | undefined;
			const followUpStarted = createDeferred();
			const releaseFollowUp = createDeferred();
			try {
				server.listen(0, "127.0.0.1");
				await once(server, "listening");
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
				const script = `/*\n\x1b[31mfixture-marker\x1b[0m ${"x".repeat(160)}*/ require("node:net").connect(${address.port}, "127.0.0.1").resume()`;
				const args = JSON.stringify([process.execPath, "-e", script]);
				const code =
					outcome === "detached process"
						? `import json, subprocess\nsubprocess.Popen(json.loads(${JSON.stringify(args)}), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)`
						: `import json, shlex\nfrom rlm import bash\njob = bash(shlex.join(json.loads(${JSON.stringify(args)})))\nprint(f"handle-pid:{job.pid}")`;
				worker.setResponses([
					fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" }),
					async (context) => {
						const result = context.messages.at(-1);
						if (result?.role !== "toolResult" || result.isError) {
							throw new Error("Expected the ipython tool to launch the command");
						}
						if (outcome !== "detached process") {
							const text = result.content.find((part) => part.type === "text")?.text;
							bashPid = text?.match(/handle-pid:([1-9]\d*)/)?.[1];
							if (!bashPid) throw new Error("The Bash fixture did not report its process number");
						}
						await wait(connected.promise);
						return outcome === "provider error" || outcome === "child provider error"
							? fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider rejected the turn" })
							: fauxAssistantMessage("The command is still running.");
					},
					async () => {
						followUpStarted.resolve();
						if (childOutcome) await wait(releaseFollowUp.promise);
						return fauxAssistantMessage("Read the completed command result.");
					},
				]);
				worker.session.setActiveToolsByName(["ipython"]);
				if (child) {
					expect(session.registerRlmChildSession("worker", child.session)).toBe(true);
					childTurn = child.session.promptAndWait("Start the command.", { source: "extension" });
					await wait(childTurn);
					await wait(child.session.waitForIdle());
					expect(child.session.messages.at(-1)).toMatchObject({
						role: "assistant",
						stopReason: outcome === "child provider error" ? "error" : "stop",
					});
					harness.setResponses([fauxAssistantMessage("Parent answer.")]);
				}
				run = runPrintModeWithConnection(connection, { mode, initialMessage: "Start the command." });
				const active = await wait(Promise.race([completionStarted.promise, run.then(() => null)]));
				expect(active).toBe(!childOutcome && outcome !== "detached process");
				const command = await wait(Promise.race([connected.promise, run.then(() => undefined)]));
				if (!command) throw new Error("Print exited before the command connected");
				const notice = `Waiting for background bash() (process ${bashPid}). Press Ctrl-C to end the run.`;
				if (outcome === "finite" || outcome === "user stop" || childOutcome) {
					await setImmediate();
					expect(shutdown, "print must not start shutdown while bash() is live").not.toHaveBeenCalled();
					if (mode === "text") expect(output.write.mock.calls.slice(printed)).toEqual([]);
					if (childOutcome) expect(stderr).toHaveBeenCalledWith(notice);
					if (outcome === "user stop") session.requestAbort({ userStop: true, persistUserStop: false });
					else command.socket.end();
				}
				if (childOutcome) {
					await wait(
						Promise.race([
							followUpStarted.promise,
							run.then(() => {
								throw new Error("Parent exited before child follow-up");
							}),
						]),
					);
					expect(shutdown).not.toHaveBeenCalled();
					releaseFollowUp.resolve();
				}
				if (outcome === "stop before wait") {
					await setImmediate();
					expect(shutdown, "a user stop before registration must not wait for bash()").toHaveBeenCalledOnce();
				}
				if (outcome === "provider error") {
					await setImmediate();
					expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
					expect(shutdown, "a terminal provider error must not wait for bash()").toHaveBeenCalledTimes(1);
				}
				await expect(wait(run)).resolves.toBe(expected);
				if (outcome !== "detached process") await wait(command.closed);
				const notices = stderr.mock.calls
					.flat()
					.filter((line) => String(line).includes("Waiting for background bash"));
				const shouldAnnounce = mode === "text" && (outcome === "finite" || outcome === "user stop" || childOutcome);
				expect(notices).toEqual(shouldAnnounce ? [notice] : []);
				expect(stderr.mock.calls.flat().join("\n")).not.toContain("fixture-marker");
				if (childOutcome) expect(output.write).toHaveBeenLastCalledWith("Parent answer.\n");
				if (outcome === "finite") {
					if (mode === "text")
						expect(output.write).toHaveBeenLastCalledWith("Read the completed command result.\n");
					else {
						const records = output.write.mock.calls.slice(printed).map(([line]) => JSON.parse(line));
						expect(records).toContainEqual(
							expect.objectContaining({
								type: "message_end",
								message: expect.objectContaining({
									content: [{ type: "text", text: "Read the completed command result." }],
								}),
							}),
						);
					}
				} else if (outcome === "provider error" && mode === "text") {
					expect(stderr).toHaveBeenCalledWith("provider rejected the turn");
				}
			} finally {
				releaseFollowUp.resolve();
				for (const socket of sockets) socket.destroy();
				if (server.listening) {
					server.close();
					await once(server, "close");
				}
				await session.disposeAsync({ kernelSnapshot: false });
				await childTurn;
				await run;
				harness.cleanup();
				child?.cleanup();
			}
		});
	});
});

// test-policy: allow conditional-or-disabled-test -- Windows cannot deliver these POSIX signals to a Node child.
describe.runIf(process.platform !== "win32")("daemon-backed print shutdown", () => {
	useKernelPython();

	it.each(["large prompt", "parallel tools"])(
		"peterkc/prime-agent#604: JSON stdout has every event around one over 64 KiB (%s)",
		async (scenario) => {
			const root = mkdtempSync(join(tmpdir(), "print-json-"));
			const socketPath = join(root, "d.sock");
			const events = join(root, "events");
			const wait = testDeadline(20_000, "Timed out waiting for isolated JSON print CLI");
			let supervisor: ReturnType<typeof launch> | undefined;
			let frontend: ReturnType<typeof launch> | undefined;
			let client: DaemonClient | undefined;

			function launch(args: string[], daemon = false) {
				const child = spawn(
					process.execPath,
					[
						"--import",
						resolve(__dirname, "../../../node_modules/tsx/dist/loader.mjs"),
						...(daemon ? ["--import", resolve(__dirname, "fixtures/print-mode-json-socket.mjs")] : []),
						resolve(__dirname, "../src/cli.ts"),
						...args,
					],
					{
						cwd: root,
						env: {
							...process.env,
							HOME: root,
							[ENV_AGENT_DIR]: join(root, "agent"),
							PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR: join(root, "owners"),
							TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
							TEST_PRINT_JSON_CASE: scenario,
							TEST_PRINT_JSON_EVENTS: events,
						},
						stdio: ["pipe", "pipe", "pipe"],
					},
				);
				const closed = once(child, "close");
				const listening = createDeferred();
				let stdout = "";
				let stderr = "";
				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");
				child.stdout.on("data", (text) => {
					stdout += text;
				});
				child.stderr.on("data", (text) => {
					stderr += text;
					if (stderr.includes("listening on")) listening.resolve();
				});
				const ready = daemon
					? Promise.race([listening.promise, closed]).then((result) => {
							if (result) throw new Error(`Supervisor exited before listening: ${stderr}`);
						})
					: Promise.resolve();
				return { child, closed, stdout: () => stdout, stderr: () => stderr, ready };
			}

			try {
				supervisor = launch(["--mode", "daemon", "--daemon-socket", socketPath], true);
				await wait(supervisor.ready);
				client = new DaemonClient(socketPath);
				await client.connect();
				frontend = launch([
					"--daemon-socket",
					socketPath,
					"--offline",
					"--no-session",
					"--model",
					"faux/faux",
					"--extension",
					resolve(__dirname, "fixtures/print-mode-json-extension.ts"),
					"-p",
					"--mode",
					"json",
				]);
				frontend.child.stdin.end(scenario === "parallel tools" ? "Run the tools." : "x".repeat(200 * 1024));
				const [exitCode, signal] = await wait(frontend.closed);
				expect(signal).toBeNull();
				expect(frontend.stdout(), frontend.stderr()).not.toBe("");
				const records = frontend
					.stdout()
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				const produced = readFileSync(events, "utf8").trim().split("\n");
				const forwarded = records.flatMap((record) => {
					if (record.type === "tool_execution_start" || record.type === "tool_execution_end") {
						return [`${record.type}:${record.toolCallId}`];
					}
					if (record.type === "message_start" || record.type === "message_end") {
						const { role, toolCallId } = record.message;
						if (role === "custom") return [];
						return [`${record.type}:${role}${role === "toolResult" ? `:${toolCallId}` : ""}`];
					}
					return [];
				});
				expect(forwarded, frontend.stderr()).toEqual(produced);
				const messages = (type: string) =>
					forwarded.filter((event) => event.startsWith(type)).map((event) => event.slice(type.length));
				expect(messages("message_start:")).toEqual(messages("message_end:"));
				for (const id of scenario === "parallel tools" ? ["first", "second", "third"] : []) {
					expect(forwarded.filter((event) => event.endsWith(`:${id}`)).sort()).toEqual([
						`message_end:toolResult:${id}`,
						`message_start:toolResult:${id}`,
						`tool_execution_end:${id}`,
						`tool_execution_start:${id}`,
					]);
				}
				expect(exitCode, frontend.stderr()).toBe(0);
			} finally {
				frontend?.child.kill("SIGKILL");
				await frontend?.closed;
				try {
					if (client) {
						await client.request({ type: "shutdown" }, 5000);
						await Promise.race([supervisor?.closed, once(AbortSignal.timeout(5000), "abort")]);
					}
				} finally {
					client?.close();
					supervisor?.child.kill("SIGKILL");
					await supervisor?.closed;
					rmSync(root, { recursive: true, force: true });
				}
			}
		},
	);

	it.each([
		["SIGINT", 130],
		["SIGTERM", 143],
	] as const)("peterkc/prime-agent#411: %s ends the one-shot wait and reaps the command", async (signal, expected) => {
		const root = mkdtempSync(join(tmpdir(), "print-"));
		const socketPath = join(root, "d.sock");
		const sockets = new Set<Socket>();
		const command = createDeferred<{ pid: number; shellPid: number; closed: Promise<unknown> }>();
		const address = createServer((socket) => {
			sockets.add(socket);
			const closed = once(socket, "close");
			let line = "";
			socket.on("data", (part) => {
				line += part.toString("utf8");
				if (line.includes("\n")) {
					const [pid, shellPid] = line.trim().split(" ").map(Number);
					command.resolve({ pid, shellPid, closed });
				}
			});
		});
		const wait = testDeadline(20_000, "Timed out waiting for the isolated print CLI");
		let supervisor: ReturnType<typeof launch> | undefined;
		let frontend: ReturnType<typeof launch> | undefined;
		let supervisorReady = false;

		function launch(args: string[], marker: string, port: number) {
			const child = spawn(
				process.execPath,
				[
					"--import",
					resolve(__dirname, "../../../node_modules/tsx/dist/loader.mjs"),
					resolve(__dirname, "../src/cli.ts"),
					...args,
				],
				{
					cwd: root,
					env: {
						...process.env,
						HOME: root,
						[ENV_AGENT_DIR]: root,
						PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR: join(root, "owners"),
						TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
						TEST_PRINT_BASH_PORT: String(port),
					},
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			const closed = once(child, "close");
			const reached = createDeferred();
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (buffer) => {
				stdout += buffer.toString("utf8");
			});
			child.stderr.on("data", (buffer) => {
				stderr += buffer.toString("utf8");
				if (stderr.includes(marker)) reached.resolve();
			});
			const ready = Promise.race([
				reached.promise,
				closed.then(() => {
					throw new Error(`Child exited before ${marker}: ${stderr}`);
				}),
			]);
			return { child, ready, closed, stdout: () => stdout, stderr: () => stderr };
		}

		try {
			address.listen(0, "127.0.0.1");
			await wait(once(address, "listening"));
			const bound = address.address();
			if (!bound || typeof bound === "string") throw new Error("Expected a TCP listener");
			supervisor = launch(["--mode", "daemon", "--daemon-socket", socketPath], "listening on", bound.port);
			await wait(supervisor.ready);
			supervisorReady = true;
			frontend = launch(
				[
					"--daemon-socket",
					socketPath,
					"--offline",
					"--no-session",
					"--model",
					"faux/faux",
					"--extension",
					resolve(__dirname, "fixtures/print-mode-bash-extension.ts"),
					"-p",
					"Run the command.",
				],
				"Press Ctrl-C to end the run.",
				bound.port,
			);
			await wait(frontend.ready);
			const bash = await wait(command.promise);
			expect(bash.pid).toBeGreaterThan(1);
			expect(bash.shellPid).toBeGreaterThan(1);
			expect(frontend.child.exitCode).toBeNull();
			expect(frontend.stdout()).toBe("");
			frontend.child.kill(signal);
			expect(await wait(frontend.closed)).toEqual([expected, null]);
			await wait(bash.closed);
			expect(() => process.kill(bash.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
			const notices = frontend
				.stderr()
				.split("\n")
				.filter((line) => line.startsWith("Waiting for background bash()"));
			expect(notices).toEqual([
				`Waiting for background bash() (process ${bash.shellPid}). Press Ctrl-C to end the run.`,
			]);
			expect(frontend.stderr()).not.toContain("fixture-marker");
			expect(frontend.stdout()).toBe("");
		} finally {
			for (const socket of sockets) socket.destroy();
			if (address.listening) {
				address.close();
				await once(address, "close");
			}
			if (frontend?.child.exitCode === null && frontend.child.signalCode === null) frontend.child.kill("SIGKILL");
			await frontend?.closed;
			try {
				if (supervisorReady && supervisor?.child.exitCode === null) {
					const client = new DaemonClient(socketPath);
					try {
						await client.connect();
						await client.request({ type: "shutdown" }, 5000);
						if (supervisor.child.exitCode === null && supervisor.child.signalCode === null) {
							await once(supervisor.child, "close", { signal: AbortSignal.timeout(5000) });
						}
					} finally {
						client.close();
					}
				}
			} finally {
				if (supervisor?.child.exitCode === null && supervisor.child.signalCode === null)
					supervisor.child.kill("SIGKILL");
				await supervisor?.closed;
				rmSync(root, { recursive: true, force: true });
			}
		}
	});
});
