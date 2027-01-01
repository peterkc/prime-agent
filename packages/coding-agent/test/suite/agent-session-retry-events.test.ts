import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentContinueError, type AgentEvent, type AgentTool, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxThinking,
	fauxToolCall,
	formatStreamFailureMessage,
	type Model,
	recordStreamFailure,
	type ServiceTier,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentCronJobStore } from "../../src/core/cron-jobs.js";
import { restoreGoalState } from "../../src/core/goals.js";
import { SessionManager } from "../../src/core/session-manager.js";
import type { Settings } from "../../src/core/settings-manager.js";
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from "./harness.js";
import { createDeferred } from "./scheduling.js";

function normalizeEventOrder(events: Harness["events"]): string[] {
	const normalized: string[] = [];
	for (const event of events) {
		const label =
			event.type === "message_start" || event.type === "message_end"
				? `${event.type}:${event.message.role}`
				: event.type === "tool_execution_start" || event.type === "tool_execution_end"
					? `${event.type}:${event.toolName}`
					: event.type;
		if (label === "message_update" && normalized[normalized.length - 1] === "message_update") {
			continue;
		}
		normalized.push(label);
	}
	return normalized;
}

function structuredProviderFailure(
	kind: "auth" | "invalid_request" | "refusal" | "permission" | "safety" | "malformed_response",
): AssistantMessage {
	return {
		...fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: `provider ${kind} failure`,
		}),
		diagnostics: [
			{
				type: "provider_stream_failure",
				timestamp: Date.now(),
				details: { kind },
			},
		],
	};
}

function rateLimitedFailure(retryAfterMs: number): AssistantMessage {
	return {
		...fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limited" }),
		diagnostics: [
			{
				type: "provider_stream_failure",
				timestamp: Date.now(),
				details: { kind: "rate_limit", status: 429, retryAfterMs },
			},
		],
	};
}

type SessionRetryCompactionInternals = {
	_retryAttempt: number;
	_retryPromise: Promise<void> | undefined;
	_retryResolve: (() => void) | undefined;
	_autoCompactionAbortController: AbortController | undefined;
	_postCompactionContinuationScheduled: boolean;
	_processAgentEvent: (event: AgentEvent) => Promise<void>;
	_checkCompaction: (message: AssistantMessage) => Promise<"retry" | "no-retry" | "stopped">;
	_schedulePostCompactionContinue: () => void;
	_cancelPostCompactionContinue: () => void;
};

describe("AgentSession retry and event characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("retries after a transient error and succeeds, marking the retry's agent_start a continuation", async () => {
		const starts: boolean[] = [];
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
			extensionFactories: [(pi) => pi.on("agent_start", (event) => void starts.push(event.continuation))],
		});
		harnesses.push(harness);
		const retryEvents: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryEvents.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});

		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("test");

		expect(retryEvents).toEqual(["start:1", "end:true"]);
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.isRetrying).toBe(false);
		expect(starts).toEqual([false, true]);
	});

	it("ends the retry when the scheduled continue cannot run", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		const retryEvents: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryEvents.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}:${event.finalError}`);
		});
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })]);
		vi.spyOn(harness.session.agent, "continue").mockRejectedValue(
			new AgentContinueError("nothing-to-continue", "Nothing to continue"),
		);

		const markStale = vi.spyOn(
			harness.session as unknown as { _markProviderAuthStaleForRetryFailure: () => void },
			"_markProviderAuthStaleForRetryFailure",
		);

		// Pre-fix this hangs: the swallowed rejection leaves the retry unresolved forever.
		await harness.session.prompt("test");

		expect(harness.session.isRetrying).toBe(false);
		expect(retryEvents).toEqual(["start:1", "end:false:Nothing to continue"]);
		// Terminal like every other retry end: a captured auth failure goes stale.
		expect(markStale).toHaveBeenCalled();
	});

	it("ignores a stale continue rejection after the retry was aborted and a newer one runs", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		const retryEvents: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryEvents.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}:${event.finalError}`);
		});
		let rejectStale: (error: Error) => void = () => {};
		let rejectFresh: (error: Error) => void = () => {};
		const continueSpy = vi
			.spyOn(harness.session.agent, "continue")
			.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectStale = reject)))
			.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectFresh = reject)));

		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })]);
		const first = harness.session.prompt("one");
		await vi.waitFor(() => expect(continueSpy.mock.calls.length).toBe(1));
		harness.session.abortRetry();
		await first;

		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })]);
		const second = harness.session.prompt("two");
		await vi.waitFor(() => expect(continueSpy.mock.calls.length).toBe(2));
		// The aborted retry's parked continue settles while the NEWER retry runs:
		// it must not clear the new retry's state or emit its end event.
		rejectStale(new AgentContinueError("busy", "Busy"));
		rejectFresh(new AgentContinueError("nothing-to-continue", "Nothing to continue"));
		await second;

		expect(retryEvents).toEqual(["start:1", "end:false:Retry cancelled", "start:1", "end:false:Nothing to continue"]);
	});

	it("retries multiple transient failures and succeeds on the final attempt", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		const retryEvents: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryEvents.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});

		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("success"),
		]);

		await harness.session.prompt("test");

		expect(retryEvents).toEqual(["start:1", "start:2", "end:true"]);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it("exhausts max retries and emits a failure event", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } } });
		harnesses.push(harness);
		const retryEvents: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryEvents.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});

		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		]);

		await harness.session.prompt("test");

		expect(retryEvents).toEqual(["start:1", "start:2", "end:false"]);
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.session.isRetrying).toBe(false);
	});

	it("prompt waits for retry completion even when assistant message_end handling is delayed", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("message_end", async (event) => {
						if (event.message.role === "assistant") {
							await new Promise((resolve) => setTimeout(resolve, 40));
						}
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.isRetrying).toBe(false);
	});

	it("accepted agent message prompts keep retry state queued after returning", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 40 } } });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);
		const sawRetryStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		await harness.session.acceptAgentMessagePrompt("agent-to-agent payload", { expandPromptTemplates: false });
		await sawRetryStart;

		expect(harness.session.isRetrying).toBe(true);
		expect(harness.session.hasAcceptedPromptInFlight).toBe(true);
		await expect(
			harness.session.prompt("second", { queueIfBusy: true, streamingBehavior: "followUp" }),
		).resolves.toBeUndefined();
		expect(harness.session.queuedActionCount).toBe(1);
	});

	it("does not retry when retry is disabled", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
	});

	it("does not retry faux provider queue exhaustion", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		expect(harness.session.isRetrying).toBe(false);
	});

	it("does not retry local agent lifecycle listener failures", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		let unsubscribe = () => {};
		unsubscribe = harness.session.agent.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "assistant") {
				unsubscribe();
				throw new Error("local listener failed");
			}
		});
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("retry should not happen")]);

		await harness.session.prompt("test");

		const lastMessage = harness.session.messages.at(-1);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		expect(harness.session.isRetrying).toBe(false);
		expect(lastMessage?.role).toBe("assistant");
		if (lastMessage?.role === "assistant") {
			expect(lastMessage.diagnostics?.some((diagnostic) => diagnostic.type === "agent_lifecycle_failure")).toBe(
				true,
			);
		}
	});

	for (const [name, errorMessage] of [
		["network finish reason", "Provider finish_reason: network_error"],
		["content-filter finish reason", "Provider finish_reason: content_filter"],
		["empty response", "Provider returned an empty response"],
		["cybersecurity policy flag", "Your request was flagged for cybersecurity risk and cannot be processed."],
		["usage policy flag", "flagged as potentially violating our usage policy"],
		["prose-form transient 5xx", "An error occurred while processing your request. You can retry your request."],
	] as const) {
		it(`retries ${name}`, async () => {
			const harness = await createHarness({
				settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage }),
				fauxAssistantMessage("recovered"),
			]);

			await harness.session.prompt("test");

			expect(harness.faux.state.callCount).toBe(2);
			expect(harness.eventsOfType("auto_retry_start").map((event) => event.attempt)).toEqual([1]);
			expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
			expect(harness.session.isRetrying).toBe(false);
		});
	}

	it("retries generic provider errors", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.attempt)).toEqual([1]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
	});

	it("retries structured provider auth failures once", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		harness.setResponses([
			structuredProviderFailure("auth"),
			structuredProviderFailure("auth"),
			fauxAssistantMessage("unused"),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.attempt)).toEqual([1]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([false]);
		expect(harness.session.isRetrying).toBe(false);
	});

	const safeguardBlock = "API Error: Opus 5.6's safeguards flagged this session";
	it.each([
		["api_error", "Internal server error", 3, 2],
		["overloaded_error", "Provider overloaded", 3, 2],
		["api_error", "Service unavailable after a safeguards update", 3, 2],
		["api_error", `${safeguardBlock}. [category: trun`, 3, 1],
		["api_error", safeguardBlock, 0, 1],
	])("#408: %s (%s) with %i quick retries makes %i requests", async (type, reason, maxRetries, requests) => {
		const harness = await createHarness({
			settings: {
				retry: {
					enabled: true,
					maxRetries,
					baseDelayMs: 1,
					provider: { waitForUsage: { enabled: true, baseDelayMs: 1 } },
				},
			},
		});
		harnesses.push(harness);
		const error = Object.assign(new Error(reason), { error: { type, message: reason } });
		const failure = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: formatStreamFailureMessage(error),
		});
		recordStreamFailure({ provider: failure.provider, id: failure.model, api: failure.api }, failure, error);
		harness.setResponses([failure, fauxAssistantMessage("recovered")]);

		await harness.session.prompt("test");
		expect(harness.faux.state.callCount).toBe(requests);
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(requests - 1);
	});

	for (const kind of ["invalid_request", "refusal", "permission"] as const) {
		it(`does not retry structured permanent provider ${kind} failures`, async () => {
			const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
			harnesses.push(harness);
			harness.setResponses([structuredProviderFailure(kind), fauxAssistantMessage("unused")]);

			await harness.session.prompt("test");

			expect(harness.faux.state.callCount).toBe(1);
			expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
			expect(harness.session.isRetrying).toBe(false);
		});
	}

	it("waits at least the provider-requested Retry-After delay before retrying", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		harness.setResponses([rateLimitedFailure(50), fauxAssistantMessage("recovered")]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.delayMs)).toEqual([50]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
	});

	it("fails without retrying when the provider-requested delay exceeds maxRetryDelayMs and wait-for-usage is disabled", async () => {
		const harness = await createHarness({
			settings: {
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					provider: {
						maxRetryDelayMs: 100,
						// With the wait loop enabled (the default), quota failures are
						// governed by its own bounds instead of this quick-retry cap.
						waitForUsage: { enabled: false },
					},
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([rateLimitedFailure(3_600_000), fauxAssistantMessage("unused")]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		const retryEnd = harness.eventsOfType("auto_retry_end");
		expect(retryEnd).toHaveLength(1);
		expect(retryEnd[0]?.success).toBe(false);
		expect(retryEnd[0]?.finalError).toContain("maxRetryDelayMs");
		expect(harness.session.isRetrying).toBe(false);
	});

	it("keeps retry state active when overflow compaction will retry", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		const internals = harness.session as unknown as SessionRetryCompactionInternals;
		const originalCheckCompaction = internals._checkCompaction.bind(harness.session);
		const overflowMessage = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "prompt is too long",
		});
		internals._retryAttempt = 1;
		internals._retryPromise = new Promise<void>((resolve) => {
			internals._retryResolve = resolve;
		});
		internals._checkCompaction = async () => "retry";

		try {
			await internals._processAgentEvent({ type: "agent_end", messages: [overflowMessage] } as AgentEvent);

			expect(internals._retryAttempt).toBe(1);
			expect(harness.session.isRetrying).toBe(true);
			expect(harness.eventsOfType("auto_retry_end")).toEqual([]);
		} finally {
			internals._checkCompaction = originalCheckCompaction;
			harness.session.abortRetry();
		}
	});

	it("cancels overflow-compaction retry continuation when abortRetry is called", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		harnesses.push(harness);
		const internals = harness.session as unknown as SessionRetryCompactionInternals;
		const compactionAbortController = new AbortController();
		internals._retryAttempt = 1;
		internals._retryPromise = new Promise<void>((resolve) => {
			internals._retryResolve = resolve;
		});
		internals._autoCompactionAbortController = compactionAbortController;
		internals._schedulePostCompactionContinue();

		try {
			expect(internals._postCompactionContinuationScheduled).toBe(true);

			harness.session.abortRetry();

			expect(compactionAbortController.signal.aborted).toBe(true);
			expect(internals._postCompactionContinuationScheduled).toBe(false);
			expect(internals._retryAttempt).toBe(0);
			expect(harness.session.isRetrying).toBe(false);
			expect(harness.eventsOfType("auto_retry_end").at(-1)).toMatchObject({
				success: false,
				attempt: 1,
				finalError: "Retry cancelled",
			});
		} finally {
			internals._autoCompactionAbortController = undefined;
			internals._cancelPostCompactionContinue();
		}
	});

	it("cancels retry sleep when abortRetry is called", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 100 } } });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })]);

		const sawRetryStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("test");
		await sawRetryStart;
		harness.session.abortRetry();
		await promptPromise;

		expect(harness.session.isRetrying).toBe(false);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.finalError)).toContain("Retry cancelled");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("waits for the full loop when retry recovery produces tool calls", async () => {
		const toolRuns: string[] = [];
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				toolRuns.push(text);
				return { content: [{ type: "text", text: `echo:${text}` }], details: { text } };
			},
		};
		const harness = await createHarness({
			tools: [echoTool],
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("final answer"),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(3);
		expect(toolRuns).toEqual(["hello"]);
		expect(harness.session.isStreaming).toBe(false);
		harness.appendResponses([fauxAssistantMessage("follow-up answer")]);
		await harness.session.prompt("follow-up");
		expect(harness.faux.state.callCount).toBe(4);
	});

	it("emits extension events before public event subscribers", async () => {
		const order: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("message_start", async (event) => {
						order.push(`extension:${event.type}:${event.message.role}`);
					});
					pi.on("message_end", async (event) => {
						order.push(`extension:${event.type}:${event.message.role}`);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "message_start" || event.type === "message_end") {
				order.push(`public:${event.type}:${event.message.role}`);
			}
		});
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("hi");

		expect(order).toEqual([
			// Leading custom pair: the session-start harness digest rides the first turn.
			"extension:message_start:custom",
			"public:message_start:custom",
			"extension:message_end:custom",
			"public:message_end:custom",
			"extension:message_start:user",
			"public:message_start:user",
			"extension:message_end:user",
			"public:message_end:user",
			"extension:message_start:assistant",
			"public:message_start:assistant",
			"extension:message_end:assistant",
			"public:message_end:assistant",
		]);
	});

	it("emits the expected event order for a single prompt", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("hello")]);

		await harness.session.prompt("hi");

		expect(normalizeEventOrder(harness.events)).toEqual([
			"agent_start",
			"turn_start",
			"message_start:custom",
			"message_end:custom",
			"message_start:user",
			"message_end:user",
			"message_start:assistant",
			"message_update",
			"message_end:assistant",
			"turn_end",
			"agent_end",
		]);
	});

	it("emits the expected event order for a tool call turn", async () => {
		const toolRuns: string[] = [];
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				toolRuns.push(text);
				return { content: [{ type: "text", text: `echo:${text}` }], details: { text } };
			},
		};
		const harness = await createHarness({ tools: [echoTool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("hi");

		expect(toolRuns).toEqual(["hello"]);
		expect(normalizeEventOrder(harness.events)).toEqual([
			"agent_start",
			"turn_start",
			"message_start:custom",
			"message_end:custom",
			"message_start:user",
			"message_end:user",
			"message_start:assistant",
			"message_update",
			"message_end:assistant",
			"tool_execution_start:echo",
			"tool_execution_end:echo",
			"message_start:toolResult",
			"message_end:toolResult",
			"turn_end",
			"turn_start",
			"message_start:assistant",
			"message_update",
			"message_end:assistant",
			"turn_end",
			"agent_end",
		]);
	});

	it("emits streaming deltas for text, thinking, and tool calls in message_update events", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[fauxThinking("plan"), { type: "text", text: "answer" }, fauxToolCall("echo", { text: "hello" })],
				{
					stopReason: "toolUse",
				},
			),
		]);

		await harness.session.prompt("hi").catch(() => {});

		const updateTypes = harness.eventsOfType("message_update").map((event) => event.assistantMessageEvent.type);
		expect(updateTypes).toContain("thinking_delta");
		expect(updateTypes).toContain("text_delta");
		expect(updateTypes).toContain("toolcall_delta");
	});

	it("emits agent_end for error responses", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "broken" })]);

		await harness.session.prompt("hi");

		expect(harness.events[harness.events.length - 1]?.type).toBe("agent_end");
	});

	it("emits agent_end for aborted runs and persists the aborted assistant message", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("x".repeat(20_000))]);

		const sawMessageUpdate = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "message_update") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("hi");
		await sawMessageUpdate;
		await harness.session.abort();
		await promptPromise;

		expect(harness.events[harness.events.length - 1]?.type).toBe("agent_end");
		const lastMessage = harness.session.messages[harness.session.messages.length - 1];
		expect(lastMessage?.role).toBe("assistant");
		if (lastMessage?.role === "assistant") {
			expect(lastMessage.stopReason).toBe("aborted");
		}
	});

	function quotaFailure(options?: { retryAfterMs?: number; errorMessage?: string }): AssistantMessage {
		return {
			...fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: options?.errorMessage ?? "429 You have hit your ChatGPT usage limit",
			}),
			diagnostics: [
				{
					type: "provider_stream_failure",
					timestamp: Date.now(),
					details: {
						kind: "rate_limit",
						status: 429,
						...(options?.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
					},
				},
			],
		};
	}

	function transientUnavailableFailure(): AssistantMessage {
		return {
			...fauxAssistantMessage("", { stopReason: "error", errorMessage: "404 Not Found" }),
			diagnostics: [
				{
					type: "provider_stream_failure",
					timestamp: Date.now(),
					details: { kind: "invalid_request", providerErrorType: "not_found_error", status: 404 },
				},
			],
		};
	}

	function waitSettings(wait: {
		enabled?: boolean;
		baseDelayMs?: number;
		maxDelayMs?: number;
		maxAttempts?: number;
		maxWaitMs?: number;
		pauseUntilReset?: boolean;
		maxPauseMs?: number;
		maxParks?: number;
	}): Partial<Settings> {
		return {
			retry: {
				enabled: true,
				maxRetries: 3,
				baseDelayMs: 1,
				provider: { waitForUsage: wait },
			},
		};
	}

	it("waits for quota recovery with bounded pings and resumes automatically", async () => {
		const harness = await createHarness({
			settings: waitSettings({ baseDelayMs: 1, maxDelayMs: 4, maxAttempts: 5, maxWaitMs: 10_000 }),
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure(), quotaFailure(), fauxAssistantMessage("recovered")]);

		await harness.session.prompt("test");

		const starts = harness.eventsOfType("auto_retry_start");
		expect(starts.map((event) => [event.reason, event.attempt, event.maxAttempts])).toEqual([
			["usage", 1, 5],
			["usage", 2, 5],
		]);
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.eventsOfType("auto_retry_end")).toEqual([{ type: "auto_retry_end", success: true, attempt: 2 }]);
		expect(harness.session.isRetrying).toBe(false);
	});

	it("resumes a quota wait at the provider-reported reset time", async () => {
		const harness = await createHarness({
			settings: waitSettings({ baseDelayMs: 1, maxDelayMs: 4, maxAttempts: 5, maxWaitMs: 10_000 }),
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure({ retryAfterMs: 40 }), fauxAssistantMessage("recovered")]);

		await harness.session.prompt("test");

		const starts = harness.eventsOfType("auto_retry_start");
		expect(starts.map((event) => [event.reason, event.delayMs])).toEqual([["usage", 40]]);
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
	});

	it("aborts the quota wait at the configured ping bound", async () => {
		const harness = await createHarness({
			settings: waitSettings({ baseDelayMs: 1, maxDelayMs: 2, maxAttempts: 2, maxWaitMs: 10_000 }),
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure(), quotaFailure(), quotaFailure()]);

		await harness.session.prompt("test");

		const starts = harness.eventsOfType("auto_retry_start");
		expect(starts.map((event) => [event.reason, event.attempt])).toEqual([
			["usage", 1],
			["usage", 2],
		]);
		expect(harness.faux.state.callCount).toBe(3);
		const retryEnd = harness.eventsOfType("auto_retry_end");
		expect(retryEnd).toHaveLength(1);
		expect(retryEnd[0]?.success).toBe(false);
		expect(retryEnd[0]?.finalError).toContain("maxAttempts");
		expect(harness.session.isRetrying).toBe(false);
	});

	it("aborts immediately when the provider-reported reset exceeds the wait bound and parking is disabled", async () => {
		const harness = await createHarness({ settings: parkSettings({ pauseUntilReset: false }) });
		harnesses.push(harness);
		harness.setResponses([quotaFailure({ retryAfterMs: 3_600_000 }), fauxAssistantMessage("unused")]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		const retryEnd = harness.eventsOfType("auto_retry_end");
		expect(retryEnd).toHaveLength(1);
		expect(retryEnd[0]?.success).toBe(false);
		expect(retryEnd[0]?.finalError).toContain("maxWaitMs");
		expect(harness.session.isRetrying).toBe(false);
		expect(harness.session.isQuotaParked).toBe(false);
	});

	type QuotaParkInternals = {
		_quotaPark: { parkCount: number; resumeAtMs: number; jobId?: string; waking?: boolean } | undefined;
		_resumeFromQuotaPark: () => Promise<void>;
		_agentEventQueue: Promise<void>;
	};

	const quotaPark = (harness: Harness): QuotaParkInternals["_quotaPark"] =>
		(harness.session as unknown as QuotaParkInternals)._quotaPark;

	const parkSettings = (wait: Parameters<typeof waitSettings>[0]): Partial<Settings> =>
		waitSettings({ baseDelayMs: 1, maxDelayMs: 2, maxAttempts: 5, maxWaitMs: 1_000, ...wait });

	const parkHarness = async (settings: Partial<Settings>, persist = false): Promise<Harness> => {
		const harness = await createHarness({ persistSession: persist, settings });
		harnesses.push(harness);
		if (persist) harness.sessionManager.materializeSessionFile();
		return harness;
	};

	const farReset = (): AssistantMessage => quotaFailure({ retryAfterMs: 3_600_000 });
	const promptParked = async (harness: Harness, text: string, ends = 1): Promise<void> => {
		const parked = waitForRetryEnds(harness, ends);
		await harness.session.prompt(text);
		await parked;
	};

	const overloaded = (): AssistantMessage =>
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
	const noWait = { waitForUsage: { enabled: false } };
	it.each([
		{ end: "a success", retry: {}, second: () => fauxAssistantMessage("answer"), error: undefined },
		{
			end: "a failure that is not retried",
			retry: {},
			second: () => structuredProviderFailure("invalid_request"),
			error: "invalid_request",
		},
		{
			end: "the last failed attempt",
			retry: { maxRetries: 1, provider: noWait },
			second: overloaded,
			error: "overloaded_error",
		},
		{
			end: "a requested wait above the limit",
			retry: { provider: { ...noWait, maxRetryDelayMs: 100 } },
			second: () => rateLimitedFailure(3_600_000),
			error: "maxRetryDelayMs",
		},
		{
			end: "the last ping",
			retry: { provider: { waitForUsage: { maxAttempts: 0 } } },
			second: () => quotaFailure(),
			error: "maxAttempts",
		},
		{ end: "a quota pause", retry: parkSettings({}).retry, second: farReset, error: "Session parked until" },
	])(
		"peterkc/prime-agent#916 reports the end of a retry once when a listener closes the session at $end",
		async ({ retry, second, error }) => {
			const harness = await parkHarness({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, ...retry } });
			harness.setResponses([overloaded(), second()]);
			harness.session.subscribe((event) => {
				if (event.type === "auto_retry_end") harness.session.dispose();
			});

			await harness.session.prompt("test").catch(() => {});

			const ends = harness.eventsOfType("auto_retry_end");
			expect(ends.map((event) => event.success)).toEqual([error === undefined]);
			if (error) expect(ends[0]?.finalError).toContain(error);
		},
	);

	it.each([
		{ at: "with attempts left", maxRetries: 3 },
		{ at: "at the last attempt", maxRetries: 1 },
	])("peterkc/prime-agent#916 reports a retry that a close stops as cancelled, $at", async ({ maxRetries }) => {
		const harness = await parkHarness({ retry: { enabled: true, maxRetries, baseDelayMs: 1, provider: noWait } });
		// Keeps the close from stopping the run, so that only the end of the failed attempt counts.
		const refined = createDeferred<void>();
		Object.assign(harness.session, { _drainPendingRefinementForDisposal: () => refined.promise });
		harness.setResponses([overloaded(), overloaded(), fauxAssistantMessage("late")]);
		let closing: Promise<void> | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "agent_end" && harness.faux.state.callCount === 2) closing = harness.session.disposeAsync();
		});

		await harness.session.prompt("test").catch(() => {});
		await harness.session.agent.waitForIdle();
		refined.resolve();
		await closing;

		expect(closing).toBeDefined();
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_end")).toEqual([
			{ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled", cancelled: true },
		]);
	});

	const quotaEntries = (harness: Harness, customType: string): Array<Record<string, unknown>> =>
		harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === customType)
			.map((entry) => (entry as { data?: Record<string, unknown> }).data ?? {});

	const assistantTurns = (harness: Harness): (() => Promise<AssistantMessage>) => {
		const buffered: AssistantMessage[] = [];
		const waiters: Array<(message: AssistantMessage) => void> = [];
		harness.session.subscribe((event) => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			const message = event.message as AssistantMessage;
			const waiter = waiters.shift();
			if (waiter) waiter(message);
			else buffered.push(message);
		});
		return async () => buffered.shift() ?? (await new Promise<AssistantMessage>((resolve) => waiters.push(resolve)));
	};

	const waitFor = (harness: Harness, ready: () => boolean): Promise<void> =>
		new Promise((resolve) => {
			const settle = (): void => {
				if (!ready()) return;
				unsubscribe();
				resolve();
			};
			const unsubscribe = harness.session.subscribe(settle);
			settle();
		});
	const waitForRetryEnds = (harness: Harness, count: number): Promise<void> =>
		waitFor(harness, () => harness.eventsOfType("auto_retry_end").length >= count);

	const fireQuotaWake = async (harness: Harness): Promise<void> => {
		const internals = harness.session as unknown as QuotaParkInternals;
		if (!internals._quotaPark) throw new Error("the session is not parked");
		internals._quotaPark.resumeAtMs = Date.now() - 1;
		await internals._resumeFromQuotaPark();
	};
	const wakeQuotaProbe = (harness: Harness): (() => Promise<AssistantMessage>) => {
		const turn = assistantTurns(harness);
		const internals = harness.session as unknown as QuotaParkInternals;
		return async () => {
			const message = await fireQuotaWake(harness).then(turn);
			await internals._agentEventQueue;
			return message;
		};
	};

	const readQuotaWakeJob = (harness: Harness, jobId: string | undefined) =>
		(
			JSON.parse(
				readFileSync(join(harness.sessionManager.getSessionArtifactDir()!, "scheduled-jobs.json"), "utf-8"),
			) as {
				jobs?: Array<{ id: string; status: string; prompt: string; schedule: { kind: string } }>;
			}
		).jobs?.find((job) => job.id === jobId);
	const lastUserEntryId = (harness: Harness): string =>
		harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message" && entry.message.role === "user")
			.at(-1)!.id;

	it("#673 keeps the durable wake and starts no turn when a user stop holds the parked session", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }), true);
		harness.setResponses([farReset(), fauxAssistantMessage("unused")]);
		await promptParked(harness, "do the work");
		const jobId = quotaPark(harness)?.jobId;
		harness.session.requestAbort({ userStop: true });

		await fireQuotaWake(harness);
		await harness.session.waitForSessionInputIdle();

		expect([harness.faux.state.callCount, harness.session.isUserStopped]).toEqual([1, true]);
		expect(readQuotaWakeJob(harness, jobId)?.status).toBe("active");
	});

	it("#673 lets the user's prompt replace a quota wake that fired during a stop", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }), true);
		harness.setResponses([farReset(), fauxAssistantMessage("answered"), fauxAssistantMessage("continued")]);
		await promptParked(harness, "do the work");
		const jobId = quotaPark(harness)?.jobId;
		harness.session.requestAbort({ userStop: true });
		await fireQuotaWake(harness);

		await harness.session.prompt("resume", { liftUserStop: true });
		await harness.session.waitForSessionInputIdle();

		expect(getUserTexts(harness).filter((text) => text.includes("<provider_quota_resumed>"))).toHaveLength(1);
		expect(readQuotaWakeJob(harness, jobId)?.status).toBe("cancelled");
		expect(harness.session.isQuotaParked).toBe(false);
	});

	it("#673 queues no second marker when a reopen finds the one a stop kept", async () => {
		const settings = parkSettings({ maxPauseMs: 60_000 });
		const harness = await parkHarness(settings, true);
		harness.setResponses([farReset()]);
		// No durable wake job, so only the in-process timer wakes the park.
		const create = vi.spyOn(AgentCronJobStore.prototype, "create").mockRejectedValue(new Error("no job"));
		onTestFinished(() => create.mockRestore());
		await promptParked(harness, "do the work");
		harness.session.requestAbort({ userStop: true });
		await fireQuotaWake(harness);
		expect(harness.session.queuedActionCount).toBe(1);

		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		vi.setSystemTime(quotaPark(harness)!.resumeAtMs + 3_600_001);
		const restored = await createHarness({ existingSessionFile: harness.session.sessionFile!, settings });
		harnesses.push(restored);
		// The restore arms a due timer. Firing it is the second wake.
		await vi.advanceTimersByTimeAsync(1);
		expect(quotaPark(restored)?.waking).toBe(true);
		await restored.session.waitForSessionInputIdle();
		expect(restored.session.queuedActionCount).toBe(1);

		restored.setResponses([fauxAssistantMessage("continued"), fauxAssistantMessage("answered")]);
		await restored.session.prompt("resume", { liftUserStop: true });
		await restored.session.waitForSessionInputIdle();
		expect(getUserTexts(restored).filter((text) => text.includes("<provider_quota_resumed>"))).toHaveLength(1);
	});

	it("parks a quota-blocked session until the provider reset and resumes automatically", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }), true);
		harness.setResponses([farReset(), farReset(), fauxAssistantMessage("recovered")]);
		await promptParked(harness, "do the work");
		expect([harness.session.isQuotaParked, harness.faux.state.callCount]).toEqual([true, 1]);
		const wakeJob = readQuotaWakeJob(harness, quotaPark(harness)?.jobId);
		expect([wakeJob?.status, wakeJob?.schedule.kind]).toEqual(["active", "once"]);
		expect(wakeJob?.prompt).toContain("<provider_quota_resumed>");
		await promptParked(harness, "second task", 2);
		expect([quotaPark(harness)?.parkCount, quotaPark(harness)?.jobId]).toEqual([1, wakeJob?.id]);
		await wakeQuotaProbe(harness)();
		expect(harness.session.isQuotaParked).toBe(false);
		expect(getUserTexts(harness).join("\n")).toContain("<provider_quota_resumed>");
		expect(quotaEntries(harness, "provider_quota_resume")[0]?.outcome).toBe("wake");
		expect(readQuotaWakeJob(harness, wakeJob?.id)?.status).toBe("cancelled");
	});

	it("re-parks at the wake with the newly reported reset and stops at the park bound", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000, maxParks: 2 }));
		harness.setResponses([farReset(), farReset(), farReset()]);
		await promptParked(harness, "finish the task");
		const reparked = waitForRetryEnds(harness, 2);
		await fireQuotaWake(harness);
		await reparked;
		expect([harness.session.isQuotaParked, quotaPark(harness)?.parkCount]).toEqual([true, 2]);
		const spent = waitForRetryEnds(harness, 3);
		await fireQuotaWake(harness);
		await spent;
		expect(harness.session.isQuotaParked).toBe(false);
		expect(harness.eventsOfType("auto_retry_end").at(-1)?.finalError).toContain("maxWaitMs");
	});

	it("resumes early and cancels the scheduled wake when quota returns via another turn", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }), true);
		harness.setResponses([farReset(), fauxAssistantMessage("side answer"), fauxAssistantMessage("recovered")]);
		await promptParked(harness, "do the work");
		const wakeJobId = quotaPark(harness)?.jobId;
		const answered = assistantTurns(harness);
		await harness.session.prompt("side question");
		await answered();
		expect(harness.session.isQuotaParked).toBe(false);
		expect(getUserTexts(harness).join("\n")).toContain("<provider_quota_resumed>");
		expect(quotaEntries(harness, "provider_quota_resume")[0]?.outcome).toBe("early");
		expect(readQuotaWakeJob(harness, wakeJobId)?.status).toBe("cancelled");
	});

	it("stands down when the daemon already delivered the durable wake", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }), true);
		harness.setResponses([farReset(), fauxAssistantMessage("delivered")]);
		await promptParked(harness, "do the work");
		const jobId = quotaPark(harness)?.jobId;
		const artifactDir = harness.sessionManager.getSessionArtifactDir()!;

		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(harness.sessionManager.getSessionId(), artifactDir);
		const [dispatch] = await store.claimDue(new Date(Date.now() + 60_000));
		await store.recordDispatchResult(dispatch!.id, { outcome: "ran" });
		await fireQuotaWake(harness);
		expect([quotaPark(harness)?.waking, harness.faux.state.callCount]).toEqual([true, 1]);
		expect(readQuotaWakeJob(harness, jobId)?.status).toBe("completed");
	});

	it("keeps the park, re-arms the wake, and restores the re-arm across a restart", async () => {
		const settings = parkSettings({ maxPauseMs: 60_000 });
		const abortedHarness = await parkHarness(settings, true);
		abortedHarness.setResponses([farReset(), fauxAssistantMessage("", { stopReason: "aborted" })]);
		await promptParked(abortedHarness, "do the work");
		const parkedAtMs = quotaPark(abortedHarness)?.resumeAtMs ?? 0;

		// An aborted probe is no evidence the quota is back: the park re-arms.
		const aborted = assistantTurns(abortedHarness);
		await fireQuotaWake(abortedHarness);
		expect((await aborted()).stopReason).toBe("aborted");
		await (abortedHarness.session as unknown as QuotaParkInternals)._agentEventQueue;
		const reArmed = quotaPark(abortedHarness);
		expect([reArmed?.waking, (reArmed?.resumeAtMs ?? 0) > parkedAtMs]).toEqual([false, true]);

		// The re-armed wake is recorded, so a restart restores the park with the retry job still owned.
		const restarted = await createHarness({ existingSessionFile: abortedHarness.session.sessionFile!, settings });
		harnesses.push(restarted);
		expect([restarted.session.isQuotaParked, quotaPark(restarted)?.parkCount]).toEqual([true, 1]);
		expect(readQuotaWakeJob(abortedHarness, reArmed?.jobId)?.status).toBe("active");
		restarted.setResponses([fauxAssistantMessage("recovered")]);
		await wakeQuotaProbe(restarted)();
		expect(readQuotaWakeJob(abortedHarness, reArmed?.jobId)?.status).toBe("cancelled");
		expect(restarted.session.isQuotaParked).toBe(false);

		// A refused admission re-arms too, and gives the park up once spent.
		const refusedHarness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }));
		refusedHarness.setResponses([farReset(), fauxAssistantMessage("unused")]);
		await promptParked(refusedHarness, "do the work");
		const refusedAtMs = quotaPark(refusedHarness)?.resumeAtMs ?? 0;
		const pause = refusedHarness.session.acquireSessionInputPause();
		try {
			await fireQuotaWake(refusedHarness);
			expect(quotaPark(refusedHarness)?.resumeAtMs).toBeGreaterThan(refusedAtMs);
			for (let attempt = 0; attempt < 3; attempt += 1) await fireQuotaWake(refusedHarness);
		} finally {
			pause.release();
		}
		expect(refusedHarness.session.isQuotaParked).toBe(false);
	});

	it.each([
		{ failing: "only that save", all: false },
		{ failing: "every later save too", all: true },
		{ failing: "only that save, then a user stop", all: false, stop: true },
	])("#977 takes the next message after a quota pause could not be saved ($failing)", async ({ all, stop }) => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 60_000 }), true);
		const answering = createDeferred<string>();
		harness.setResponses([
			fauxAssistantMessage("earlier answer"),
			farReset(),
			async (_context, options) => {
				answering.resolve("answering");
				if (stop) await new Promise((resolve) => options?.signal?.addEventListener("abort", resolve));
				return fauxAssistantMessage("second answer");
			},
			fauxAssistantMessage("resumed"),
		]);
		await harness.session.prompt("earlier");
		const manager = harness.sessionManager as unknown as { _persist: (entry: { type: string }) => void };
		const persist = manager._persist.bind(manager);
		let failed = false;
		vi.spyOn(manager, "_persist").mockImplementation((entry) => {
			if (failed ? !all : entry.type !== "custom") return persist(entry);
			failed = true;
			throw new Error("ENOSPC: no space left");
		});
		// The loop used only microtasks, so no timeout could end it. Stop it after some starts.
		const pump = harness.session as unknown as { _scheduleSessionInputPump(): void };
		const schedule = pump._scheduleSessionInputPump.bind(pump);
		const looped = createDeferred<string>();
		let starts = 0;
		vi.spyOn(pump, "_scheduleSessionInputPump").mockImplementation(() => {
			if (++starts > 50) looped.resolve("looped");
			else schedule();
		});

		await expect(harness.session.prompt("first")).rejects.toThrow("ENOSPC");
		await expect((harness.session as unknown as QuotaParkInternals)._agentEventQueue).rejects.toThrow("ENOSPC");
		const second = harness.session.prompt("second").then(() => "answered");
		expect(await Promise.race([answering.promise, looped.promise])).toBe("answering");
		if (stop) harness.session.requestAbort({ userStop: true });
		await second;
		await harness.session.waitForIdle();
		expect([harness.session.isUserStopped, harness.session.isStreaming]).toEqual([stop === true, false]);
		if (stop) return;
		expect(getAssistantTexts(harness)).toContain("second answer");
		if (all) return;
		// The refused row is not the parent of the next one, so a reopen still finds the earlier turns.
		const reopened = SessionManager.open(harness.session.sessionFile!).buildSessionContext().messages;
		const text = reopened.map((message) => ("content" in message ? JSON.stringify(message.content) : "")).join("\n");
		expect(text).toMatch(/"earlier".*"earlier answer".*"first".*"second".*"second answer"/s);
	});

	it.each([
		{ kind: "refusal" as const, retries: 3, calls: 2 },
		{ kind: "auth" as const, retries: 3, calls: 3 },
		{ kind: "auth" as const, retries: 0, calls: 2 },
	])("#413: a permanent probe failure ends the park: $kind, $retries retries", async ({ kind, retries, calls }) => {
		const { retry } = parkSettings({ maxPauseMs: 2_000 });
		const settings = { retry: { ...retry, maxRetries: retries } };
		const harness = await parkHarness(settings, true);
		const failures = Array.from({ length: calls - 1 }, () => structuredProviderFailure(kind));
		harness.setResponses([farReset(), ...failures, fauxAssistantMessage("unused")]);
		await promptParked(harness, "do the work");

		const probeEnded = waitFor(harness, () => harness.eventsOfType("agent_end").length >= calls);
		await fireQuotaWake(harness);
		await probeEnded;
		await (harness.session as unknown as QuotaParkInternals)._agentEventQueue;

		expect([harness.session.isQuotaParked, harness.faux.state.callCount]).toEqual([false, calls]);
		const jobsPath = join(harness.sessionManager.getSessionArtifactDir()!, "scheduled-jobs.json");
		const { jobs } = JSON.parse(readFileSync(jobsPath, "utf-8")) as { jobs: Array<{ status: string }> };
		expect(jobs.filter((job) => job.status === "active")).toEqual([]);
		expect(quotaEntries(harness, "provider_quota_resume").map((entry) => entry.outcome)).toEqual(["wake-error"]);
		expect(harness.session.messages.at(-1)).toMatchObject({
			errorMessage: expect.stringContaining(`provider ${kind} failure`),
		});
		const restarted = await createHarness({ existingSessionFile: harness.session.sessionFile!, settings });
		harnesses.push(restarted);
		expect(restarted.session.isQuotaParked).toBe(false);
	});

	// A restart past the wake time: the durable job owns the wake and its marker is not delivered yet.
	const restoreOverduePark = async (): Promise<Harness> => {
		const settings = parkSettings({ maxPauseMs: 60_000 });
		const harness = await parkHarness(settings, true);
		harness.setResponses([farReset()]);
		await promptParked(harness, "do the work");
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		vi.setSystemTime(quotaPark(harness)!.resumeAtMs + 1);
		const restored = await createHarness({ existingSessionFile: harness.session.sessionFile!, settings });
		harnesses.push(restored);
		return restored;
	};

	it.each([
		{ turn: "succeeds", response: fauxAssistantMessage("recovered"), outcome: "wake" },
		{ turn: "is refused", response: structuredProviderFailure("refusal"), outcome: "wake-error" },
		{
			turn: "overflows and cannot compact",
			response: {
				...structuredProviderFailure("invalid_request"),
				errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
			},
			outcome: "wake-error",
		},
	])("#413: an unrelated refusal keeps the wake, then the marker turn $turn", async ({ response, outcome }) => {
		const harness = await restoreOverduePark();
		harness.setResponses([structuredProviderFailure("refusal"), response]);
		const internals = harness.session as unknown as QuotaParkInternals;

		await harness.session.prompt("unrelated");
		await internals._agentEventQueue;
		expect(harness.session.isQuotaParked).toBe(true);
		const job = readQuotaWakeJob(harness, quotaPark(harness)?.jobId);
		expect(job?.status).toBe("active");

		// A failing marker arrives as a delivered job prompt, while the re-armed park is not `waking`.
		if (outcome === "wake") await fireQuotaWake(harness);
		else await harness.session.prompt(job!.prompt);
		await waitFor(harness, () => !harness.session.isQuotaParked);
		expect(quotaEntries(harness, "provider_quota_resume").map((entry) => entry.outcome)).toEqual([outcome]);
	});

	it("#413: an unrelated refusal keeps the park after the marker turn failed temporarily", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }), true);
		const malformed = structuredProviderFailure("malformed_response");
		const refusal = structuredProviderFailure("refusal");
		harness.setResponses([farReset(), malformed, malformed, malformed, malformed, refusal]);
		await promptParked(harness, "do the work");
		const probeEnded = waitForRetryEnds(harness, 2);
		await fireQuotaWake(harness);
		await probeEnded;
		await (harness.session as unknown as QuotaParkInternals)._agentEventQueue;

		await harness.session.prompt("unrelated");
		await (harness.session as unknown as QuotaParkInternals)._agentEventQueue;

		expect([harness.session.isQuotaParked, harness.faux.state.callCount]).toEqual([true, 6]);
		expect(readQuotaWakeJob(harness, quotaPark(harness)?.jobId)?.status).toBe("active");
	});

	it.each(["refusal", "safety"] as const)("#412: adds no /login guidance to a %s", async (kind) => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([{ ...structuredProviderFailure(kind), errorMessage: "Declined: access denied" }]);

		await harness.session.prompt("test");

		expect(harness.session.messages.at(-1)).toMatchObject({ errorMessage: "Declined: access denied" });
	});

	it("#413: keeps the park when another turn fails permanently while the resume marker is queued", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }));
		const sideStarted = createDeferred();
		const sideRelease = createDeferred();
		const probeStarted = createDeferred();
		const probeRelease = createDeferred();
		harness.setResponses([
			farReset(),
			async () => {
				sideStarted.resolve();
				await sideRelease.promise;
				return structuredProviderFailure("refusal");
			},
			async () => {
				probeStarted.resolve();
				await probeRelease.promise;
				return fauxAssistantMessage("recovered");
			},
		]);
		await promptParked(harness, "do the work");

		const side = harness.session.prompt("side question");
		await sideStarted.promise;
		await fireQuotaWake(harness);
		sideRelease.resolve();
		await probeStarted.promise;
		expect([harness.session.isQuotaParked, quotaPark(harness)?.waking]).toEqual([true, true]);
		expect(quotaEntries(harness, "provider_quota_resume")).toEqual([]);
		const resumed = waitFor(harness, () => !harness.session.isQuotaParked);
		probeRelease.resolve();
		await Promise.all([side, resumed]);
	});

	it("re-arms the wake when the resume probe dies a plain error", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }), true);
		// A temporary failure that outlasts the quick retries (maxRetries 3).
		const malformed = structuredProviderFailure("malformed_response");
		harness.setResponses([farReset(), malformed, malformed, malformed, malformed]);
		await promptParked(harness, "do the work");
		const parkedAtMs = quotaPark(harness)?.resumeAtMs ?? 0;

		// The wake was consumed and the probe errored: without a re-arm the park
		// sits `waking` with no timer or job left, and the session never resumes.
		const probeEnded = waitForRetryEnds(harness, 2);
		const errored = assistantTurns(harness);
		await fireQuotaWake(harness);
		expect((await errored()).stopReason).toBe("error");
		// The re-arm runs at the probe turn's terminal tail: settle the agent_end
		// event and the agent event queue before reading the park.
		await probeEnded;
		await (harness.session as unknown as QuotaParkInternals)._agentEventQueue;
		const reArmed = quotaPark(harness);
		expect([reArmed?.waking, (reArmed?.resumeAtMs ?? 0) > parkedAtMs]).toEqual([false, true]);
		expect(readQuotaWakeJob(harness, reArmed?.jobId)?.status).toBe("active");
	});

	it("restores a park across a restart, and honours a cancelled wake", async () => {
		const settings = parkSettings({ maxPauseMs: 60_000 });
		const harness = await parkHarness(settings, true);
		harness.setResponses([farReset()]);
		await promptParked(harness, "do the work");
		const sessionFile = harness.session.sessionFile!;

		// A restart past the wake time keeps the park count and leaves the wake to the durable job: no timer.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(quotaPark(harness)!.resumeAtMs + 1);
		const late = await createHarness({ existingSessionFile: sessionFile, settings }).finally(() =>
			vi.useRealTimers(),
		);
		harnesses.push(late);
		expect(quotaPark(late)).toMatchObject({ parkCount: 1, jobId: quotaPark(harness)?.jobId, waking: true });
		expect(quotaPark(late)).not.toHaveProperty("timer");

		// A restart rebuilds the park, and the wake still bounds the episode.
		const restarted = await createHarness({ existingSessionFile: sessionFile, settings });
		harnesses.push(restarted);
		expect([restarted.session.isQuotaParked, quotaPark(restarted)?.parkCount]).toEqual([true, 1]);
		restarted.setResponses([farReset()]);
		const reparked = waitForRetryEnds(restarted, 1);
		await fireQuotaWake(restarted);
		await reparked;
		expect(quotaPark(restarted)?.parkCount).toBe(2);

		// A wake the user cancelled stays cancelled, through a navigation and a restart.
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(
			restarted.sessionManager.getSessionId(),
			restarted.sessionManager.getSessionArtifactDir()!,
		);
		await store.cancel(quotaPark(restarted)!.jobId!);
		await restarted.session.navigateTree(lastUserEntryId(restarted));
		await restarted.session.navigateTree(restarted.sessionManager.getLeafId()!);
		expect(restarted.session.isQuotaParked).toBe(false);
		const afterCancel = await createHarness({ existingSessionFile: sessionFile, settings });
		harnesses.push(afterCancel);
		expect(afterCancel.session.isQuotaParked).toBe(false);
	});

	it("moves the park with branch navigation", async () => {
		const settings = parkSettings({ maxPauseMs: 2_000 });
		const harness = await parkHarness(settings, true);
		harness.setResponses([farReset(), fauxAssistantMessage("recovered")]);
		await promptParked(harness, "do the work");
		const parkedLeaf = harness.sessionManager.getLeafId()!;
		await harness.session.navigateTree(lastUserEntryId(harness));
		expect([harness.session.isQuotaParked, harness.faux.state.callCount]).toEqual([false, 1]);

		await harness.session.navigateTree(parkedLeaf);
		expect(harness.session.isQuotaParked).toBe(true);
		const wakeJob = readQuotaWakeJob(harness, quotaPark(harness)?.jobId);
		expect(wakeJob?.status).toBe("active");

		const restarted = await createHarness({ existingSessionFile: harness.session.sessionFile!, settings });
		harnesses.push(restarted);
		expect(restarted.session.isQuotaParked).toBe(true);

		// Past the wake time the rebuild cannot schedule a one-shot job: the in-process timer wakes the park at once.
		const resumed = assistantTurns(harness);
		await harness.session.navigateTree(lastUserEntryId(harness));
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(quotaPark(restarted)!.resumeAtMs + 1);
		await harness.session.navigateTree(parkedLeaf);
		await resumed().finally(() => vi.useRealTimers());
		expect([harness.session.isQuotaParked, harness.faux.state.callCount]).toEqual([false, 2]);
		expect(quotaEntries(harness, "provider_quota_resume")[0]?.outcome).toBe("wake");
	});

	it("#977 keeps one wake when the record of a rebuilt park could not be saved", async () => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 60_000 }), true);
		harness.setResponses([farReset()]);
		await promptParked(harness, "do the work");
		const parkedLeaf = harness.sessionManager.getLeafId()!;
		await harness.session.navigateTree(lastUserEntryId(harness));

		const append = harness.sessionManager.appendCustomEntry.bind(harness.sessionManager);
		const manager = harness.sessionManager as unknown as { _persist: (entry: unknown) => void };
		vi.spyOn(harness.sessionManager, "appendCustomEntry").mockImplementationOnce((type, data) => {
			vi.spyOn(manager, "_persist").mockImplementationOnce(() => {
				throw new Error("ENOSPC: no space left");
			});
			return append(type, data);
		});
		await expect(harness.session.navigateTree(parkedLeaf)).rejects.toThrow("ENOSPC");
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(
			harness.sessionManager.getSessionId(),
			harness.sessionManager.getSessionArtifactDir()!,
		);
		const activeJobs = () =>
			store
				.list()
				.filter((job) => job.status === "active")
				.map((job) => job.id);
		expect(activeJobs()).toEqual([quotaPark(harness)?.jobId]);

		await harness.session.navigateTree(lastUserEntryId(harness));
		expect(activeJobs()).toEqual([]);
		await harness.session.navigateTree(parkedLeaf);
		expect(activeJobs()).toEqual([quotaPark(harness)?.jobId]);
	});

	function savedGoal(h: Harness) {
		return restoreGoalState(SessionManager.open(h.session.sessionFile!).getBranch());
	}

	function goalDraftResponse(): AssistantMessage {
		return fauxAssistantMessage(
			JSON.stringify({
				criteria: [{ id: "verify", kind: "artifact", path: "result" }],
				exclusions: [],
				stopAndAsk: [],
			}),
		);
	}

	async function confirmRetryGoal(h: Harness): Promise<void> {
		const confirmed = createDeferred();
		await h.session.promptFromGoalEditor("/goal finish the task", undefined, {
			editor: async () =>
				JSON.stringify({ objective: "finish the task", doneCondition: "result exists", maxTurns: 2 }),
			confirm: async () => true,
			notify: () => {},
			settled: confirmed.resolve,
		});
		await confirmed.promise;
	}

	it.each(["rate limit", "status-less connection loss"] as const)(
		"#268 v10: retries an active turn without a second saved debit (%s)",
		(kind) => checkActiveGoalRetry(kind),
	);

	async function checkActiveGoalRetry(kind: "rate limit" | "status-less connection loss"): Promise<void> {
		const h = await parkHarness({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }, true);
		const failure =
			kind === "rate limit"
				? { ...rateLimitedFailure(1), content: [] }
				: fauxAssistantMessage([], { stopReason: "error", errorMessage: "Network connection lost." });
		const requests: Array<ReturnType<typeof savedGoal>> = [];
		const deltas: string[][] = [];
		const streamed: string[] = [];
		onTestFinished(
			h.session.subscribe((event) => {
				if (event.type === "message_update") streamed.push(event.assistantMessageEvent.type);
				if (event.type === "message_end" && event.message.role === "assistant") deltas.push(streamed.splice(0));
			}),
		);
		h.setResponses([
			goalDraftResponse(),
			() => {
				requests.push(savedGoal(h));
				return failure;
			},
			() => {
				requests.push(savedGoal(h));
				return fauxAssistantMessage("Recovered after retry.");
			},
			() => {
				requests.push(savedGoal(h));
				return fauxAssistantMessage("Final report from a fresh turn.");
			},
		]);
		await confirmRetryGoal(h);
		await h.session.waitForSessionInputIdle();
		await h.session.waitForHeadlessIdle();

		expect(deltas[0]).toEqual([]);
		expect(h.eventsOfType("auto_retry_start").map((event) => event.errorMessage)).toEqual([failure.errorMessage]);
		expect(h.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
		expect(getAssistantTexts(h).filter(Boolean)).toEqual([
			"Recovered after retry.",
			"Final report from a fresh turn.",
		]);
		expect(requests.map((state) => state.turnsUsed)).toEqual([1, 1, 2]);
		expect(requests[0].lastLogicalTurnId).toEqual(expect.any(String));
		expect(requests[1].lastLogicalTurnId).toBe(requests[0].lastLogicalTurnId);
		expect(requests[2].lastLogicalTurnId).not.toBe(requests[0].lastLogicalTurnId);
		expect(savedGoal(h)).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
	}

	it.each([
		["requestAbort", 1],
		["abortRetry", 1],
		["requestAbort", 2],
	] as const)("schedules no wake after %s during park %s (peterkc/prime-agent#826)", async (stop, park) => {
		const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000 }), true);
		harness.setResponses([farReset(), farReset(), fauxAssistantMessage("not requested")]);
		const internals = harness.session as unknown as {
			_createQuotaResumeJob(at: number): Promise<string | undefined>;
		};
		const create = internals._createQuotaResumeJob.bind(harness.session);
		const jobs: Array<string | undefined> = [];
		internals._createQuotaResumeJob = async (at) => {
			const id = await create(at);
			if (jobs.push(id) === park) {
				if (stop === "requestAbort") harness.session.requestAbort({ userStop: true });
				else harness.session.abortRetry();
			}
			return id;
		};
		await harness.session.prompt("do the work");
		if (park === 2) await wakeQuotaProbe(harness)().catch(() => undefined);
		await harness.session.waitForIdle();
		expect(jobs).toHaveLength(park);
		expect(jobs.map((id) => readQuotaWakeJob(harness, id)?.status)).toEqual(Array(park).fill("cancelled"));
		expect(harness.session.isQuotaParked).toBe(false);
		expect(harness.eventsOfType("auto_retry_end").at(-1)).toMatchObject({ success: false, cancelled: true });
		expect(harness.eventsOfType("auto_retry_end")).toHaveLength(park);
		expect(harness.faux.state.callCount).toBe(park);
	});

	it.each([
		["another park", 3],
		["the last park", 1],
	])(
		"ends once after a stop while the old wake is cancelled before the end of %s (peterkc/prime-agent#826)",
		async (_name, maxParks) => {
			const harness = await parkHarness(parkSettings({ maxPauseMs: 2_000, maxParks }), true);
			harness.setResponses([farReset(), farReset(), fauxAssistantMessage("not requested")]);
			await promptParked(harness, "do the work");
			const internals = harness.session as unknown as {
				_cancelQuotaParkWake(park: unknown): Promise<void>;
				_createQuotaResumeJob(at: number): Promise<string | undefined>;
			};
			const create = vi.spyOn(internals, "_createQuotaResumeJob");
			const cancel = internals._cancelQuotaParkWake.bind(harness.session);
			vi.spyOn(internals, "_cancelQuotaParkWake").mockImplementationOnce(async (park) => {
				await cancel(park);
				harness.session.requestAbort({ userStop: true });
			});
			await wakeQuotaProbe(harness)();
			await harness.session.waitForIdle();
			expect(create).not.toHaveBeenCalled();
			expect(harness.session.isQuotaParked).toBe(false);
			expect(harness.eventsOfType("auto_retry_end").map((event) => event.cancelled)).toEqual([undefined, true]);
			expect(harness.faux.state.callCount).toBe(2);
		},
	);

	it("does not park while a backup model is configured and available", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: { providerBackupModel: "faux/faux-backup", ...parkSettings({}) },
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure({ retryAfterMs: 3_600_000 }), fauxAssistantMessage("backup answer")]);
		await harness.session.prompt("do the work");
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.reason)).toEqual(["backup"]);
		expect(harness.session.isQuotaParked).toBe(false);
	});

	it("waits for an unavailable provider after quick retries exhaust", async () => {
		const harness = await createHarness({
			settings: {
				retry: {
					enabled: true,
					maxRetries: 2,
					baseDelayMs: 1,
					provider: { waitForUsage: { baseDelayMs: 1, maxDelayMs: 4, maxAttempts: 5, maxWaitMs: 10_000 } },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			transientUnavailableFailure(),
			transientUnavailableFailure(),
			transientUnavailableFailure(),
			fauxAssistantMessage("recovered"),
		]);

		await harness.session.prompt("test");

		const starts = harness.eventsOfType("auto_retry_start");
		expect(starts.map((event) => [event.reason, event.attempt, event.maxAttempts])).toEqual([
			[undefined, 1, 2],
			[undefined, 2, 2],
			["unavailable", 1, 5],
		]);
		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
	});

	it("routes quota-blocked turns to the configured backup model and returns to the primary", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure(), fauxAssistantMessage("backup answer")]);

		await harness.session.prompt("test");

		const starts = harness.eventsOfType("auto_retry_start");
		expect(starts).toEqual([
			{
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 0,
				errorMessage: "429 You have hit your ChatGPT usage limit",
				reason: "backup",
				backupModel: "faux/faux-backup",
			},
		]);
		const lastAssistant = [...harness.session.messages].reverse().find((message) => message.role === "assistant");
		expect(lastAssistant?.role).toBe("assistant");
		if (lastAssistant?.role === "assistant") {
			// The retry really ran on the backup model.
			expect(lastAssistant.model).toBe("faux-backup");
		}
		expect(harness.eventsOfType("auto_retry_end")).toEqual([
			{ type: "auto_retry_end", success: true, attempt: 1, restoredModel: "faux/faux-1" },
		]);
		// Auto-return: the session is back on the primary model.
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("returns to the primary when a retry after the backup cannot be prepared (peterkc/prime-agent#278)", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		vi.spyOn(harness.session.settingsManager, "getProviderRetrySettings").mockImplementation(() => {
			throw new Error("no space left");
		});
		// A stop from a listener must not end the retry a second time.
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_end") harness.session.requestAbort();
		});
		const overloaded = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
		harness.setResponses([quotaFailure(), overloaded]);

		const run = harness.session.prompt("test").then(() => harness.session.waitForIdle());
		await expect(run).rejects.toThrow("no space left");

		expect(harness.eventsOfType("auto_retry_end")).toEqual([
			{
				type: "auto_retry_end",
				success: false,
				attempt: 2,
				finalError: "no space left",
				restoredModel: "faux/faux-1",
			},
		]);
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("probes the primary again on the next turn after a backup success", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure(), fauxAssistantMessage("backup answer")]);
		await harness.session.prompt("one");
		harness.appendResponses([quotaFailure(), fauxAssistantMessage("backup answer two")]);
		await harness.session.prompt("two");

		const backupStarts = harness.eventsOfType("auto_retry_start").filter((event) => event.reason === "backup");
		expect(backupStarts).toHaveLength(2);
		const restoredEnds = harness
			.eventsOfType("auto_retry_end")
			.filter((event) => event.restoredModel === "faux/faux-1");
		expect(restoredEnds).toHaveLength(2);
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("routes transiently unavailable providers to the backup model", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		harness.setResponses([transientUnavailableFailure(), fauxAssistantMessage("backup answer")]);

		await harness.session.prompt("test");

		const starts = harness.eventsOfType("auto_retry_start");
		expect(starts.map((event) => [event.reason, event.backupModel])).toEqual([["backup", "faux/faux-backup"]]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => [event.success, event.restoredModel])).toEqual([
			[true, "faux/faux-1"],
		]);
	});

	it("does not route permanent failures to the backup model", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		harness.setResponses([structuredProviderFailure("invalid_request"), fauxAssistantMessage("unused")]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("falls back to the bounded wait when the backup model cannot be resolved", async () => {
		const harness = await createHarness({
			settings: {
				providerBackupModel: "faux/does-not-exist",
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					provider: { waitForUsage: { baseDelayMs: 1, maxDelayMs: 4, maxAttempts: 5, maxWaitMs: 10_000 } },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure({ retryAfterMs: 40 }), fauxAssistantMessage("recovered")]);

		await harness.session.prompt("test");

		const starts = harness.eventsOfType("auto_retry_start");
		expect(starts.map((event) => [event.reason, event.delayMs])).toEqual([["usage", 40]]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => [event.success, event.restoredModel])).toEqual([
			[true, undefined],
		]);
	});

	it("restores the primary model when a backup-model retry is cancelled mid-wait", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					provider: { waitForUsage: { baseDelayMs: 200, maxDelayMs: 200, maxAttempts: 3, maxWaitMs: 10_000 } },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure(), quotaFailure()]);
		const sawWaitStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start" && event.reason === "usage") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("test");
		await sawWaitStart;
		// Waiting happens on the backup after the primary routed to it.
		expect(harness.session.model?.id).toBe("faux-backup");

		harness.session.abortRetry();
		await promptPromise;

		expect(harness.session.model?.id).toBe("faux-1");
		const retryEnd = harness.eventsOfType("auto_retry_end").at(-1);
		expect(retryEnd?.finalError).toBe("Retry cancelled");
		expect(retryEnd?.restoredModel).toBe("faux/faux-1");
	});

	it("restores the primary model when quick retries exhaust on the backup model", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: {
					enabled: true,
					maxRetries: 2,
					baseDelayMs: 1,
					provider: { waitForUsage: { enabled: false } },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure(), quotaFailure(), quotaFailure()]);

		await harness.session.prompt("test");

		expect(harness.session.model?.id).toBe("faux-1");
		const retryEnd = harness.eventsOfType("auto_retry_end").at(-1);
		expect(retryEnd?.success).toBe(false);
		expect(retryEnd?.restoredModel).toBe("faux/faux-1");
	});

	it("restores the primary model when the bounded wait aborts on the backup model", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					provider: { waitForUsage: { baseDelayMs: 1, maxDelayMs: 2, maxAttempts: 2, maxWaitMs: 10_000 } },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure(), quotaFailure(), quotaFailure(), quotaFailure()]);

		await harness.session.prompt("test");

		expect(harness.session.model?.id).toBe("faux-1");
		const retryEnd = harness.eventsOfType("auto_retry_end").at(-1);
		expect(retryEnd?.success).toBe(false);
		expect(retryEnd?.finalError).toContain("maxAttempts");
		expect(retryEnd?.restoredModel).toBe("faux/faux-1");
	});

	it("restores the saved service tier after a backup retry, not the backup-clamped one", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		const clampSpy = vi.spyOn(
			harness.session as unknown as { _clampServiceTierForModel: (serviceTier?: string) => void },
			"_clampServiceTierForModel",
		);
		const tierBeforeSwitch = harness.session.serviceTier;
		harness.setResponses([quotaFailure(), fauxAssistantMessage("backup answer")]);

		await harness.session.prompt("test");

		// The restore clamp must pass the tier captured at switch time, not
		// re-derive it from the (possibly clamped) current state.
		const restoreCall = clampSpy.mock.calls.at(-1);
		expect(restoreCall?.[0]).toBe(tierBeforeSwitch);
		expect(harness.session.serviceTier).toBe(tierBeforeSwitch);
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("restores the primary model when the scheduled backup retry continue cannot run", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		harness.setResponses([quotaFailure()]);
		vi.spyOn(harness.session.agent, "continue").mockRejectedValueOnce(
			new AgentContinueError("nothing-to-continue", "Nothing to continue"),
		);

		await harness.session.prompt("test");

		const retryEnd = harness.eventsOfType("auto_retry_end").at(-1);
		expect(retryEnd?.success).toBe(false);
		expect(retryEnd?.finalError).toBe("Nothing to continue");
		expect(retryEnd?.restoredModel).toBe("faux/faux-1");
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("does not re-issue a wait retry cancelled between the delay and the scheduled continue", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-backup" }],
			settings: {
				providerBackupModel: "faux/faux-backup",
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
			},
		});
		harnesses.push(harness);
		const continueSpy = vi.spyOn(harness.session.agent, "continue");
		const backupModel = harness.getModel("faux-backup");
		const primaryModel = harness.models[0];
		if (!backupModel || !primaryModel) throw new Error("faux models missing");
		const internals = harness.session as unknown as {
			_backupModel: {
				backup: Model<string>;
				primary: Model<string>;
				thinkingLevel: ThinkingLevel;
				serviceTier: ServiceTier;
			};
			_retryAttempt: number;
			_retryPromise: Promise<void> | undefined;
			_retryResolve: (() => void) | undefined;
			_retryAfterDelay: (
				message: AssistantMessage,
				options: unknown,
				emitStart: {
					type: "auto_retry_start";
					attempt: number;
					maxAttempts: number;
					delayMs: number;
					errorMessage: string;
					reason?: "usage" | "unavailable" | "backup";
				},
				delayMs: number,
			) => Promise<boolean>;
		};

		// Simulate a wait retry after a backup route: the session is on the
		// backup, the retry state is active, and the wait delay has resolved.
		const thinkingLevel = harness.session.agent.state.thinkingLevel;
		const serviceTier = harness.session.agent.state.serviceTier;
		internals._retryAttempt = 1;
		internals._retryPromise = new Promise<void>((resolve) => {
			internals._retryResolve = resolve;
		});
		harness.session.agent.state.model = backupModel;
		internals._backupModel = { backup: backupModel, primary: primaryModel, thinkingLevel, serviceTier };

		const message = fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 usage limited" });
		const didRetry = await internals._retryAfterDelay(
			message,
			undefined,
			{
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 30,
				delayMs: 0,
				errorMessage: "429 usage limited",
				reason: "usage",
			},
			0,
		);
		expect(didRetry).toBe(true);

		// The scheduled continue is a pending 0ms timer. Cancel synchronously:
		// microtasks run before timers, so the cancel lands between the wait
		// and the scheduled start.
		harness.session.abortRetry();
		await new Promise((resolve) => setTimeout(resolve, 10));

		// The cancelled retry's scheduled continue never re-issued the turn.
		expect(continueSpy).not.toHaveBeenCalled();
		expect(harness.session.model?.id).toBe("faux-1");
		const retryEnd = harness.eventsOfType("auto_retry_end").at(-1);
		expect(retryEnd?.finalError).toBe("Retry cancelled");
		expect(retryEnd?.restoredModel).toBe("faux/faux-1");
	});
});

describe("AgentSession retry regressions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it('#3317: retries transient "Network connection lost." failures', async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Network connection lost." }),
			fauxAssistantMessage("recovered after reconnect"),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.errorMessage)).toEqual([
			"Network connection lost.",
		]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
		expect(getAssistantTexts(harness)).toContain("recovered after reconnect");
	});
});
