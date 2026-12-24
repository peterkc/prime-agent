import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getMessageText, getUserTexts, type Harness, type HarnessOptions } from "./harness.ts";
import { TestInputController, user } from "./input-controller-host.ts";

const retry = { enabled: true, maxRetries: 1, baseDelayMs: 0 };
const queuedNote = { customType: "fixture", content: "queued note", display: false };
const refusal = new Error("session write refused");
const tool: AgentTool = {
	name: "fixture",
	label: "Fixture",
	description: "Return a fixture result",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "tool output" }], details: {} }),
};

function refuseMessage(harness: Harness, role: AgentMessage["role"], error = refusal) {
	const { sessionManager } = harness;
	const append = sessionManager.appendMessage.bind(sessionManager);
	const spy = vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
		if (message.role !== role) return append(message);
		spy.mockRestore();
		throw error;
	});
}

describe("AgentSession recovery from an incomplete run write", () => {
	const harnesses: Harness[] = [];
	async function setup(options?: HarnessOptions) {
		const harness = await createHarness(options);
		harnesses.push(harness);
		return harness;
	}

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("regenerates prompt sections and tool declarations after a refused system update", async () => {
		const harness = await setup({
			tools: [tool],
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.sections.fixture = "Current run instructions";
					});
				},
			],
		});
		const { session, sessionManager } = harness;
		refuseMessage(harness, "system");
		await expect(session.prompt("refused prompt")).resolves.toBeUndefined();
		expect.soft(session.messages).toEqual(sessionManager.buildSessionProjection().messages);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", errorMessage: refusal.message });
		expect(harness.faux.state.callCount).toBe(0);

		let sections: unknown;
		let tools: string[] = [];
		harness.setResponses([
			(context) => {
				sections = getCurrentSystemMessage(context.messages)?.sections;
				tools = getCurrentTools(context.messages).map(({ name }) => name);
				return fauxAssistantMessage("saved answer");
			},
		]);
		await session.prompt("next prompt");
		expect.soft(sections).toMatchObject({ fixture: expect.stringContaining("Current run instructions") });
		expect(tools).toEqual([tool.name]);
		expect(getUserTexts(harness)).toEqual(["next prompt"]);
	});

	it.each(["user", "custom", "assistant", "toolResult", "listener"] as const)(
		"projects only the accepted transcript after the %s cut and does not replay the refused message",
		async (cut) => {
			let addedCustom = false;
			const harness = await setup({
				tools: [tool],
				...(cut === "custom" && {
					extensionFactories: [
						(pi) => {
							pi.on("before_agent_start", () => {
								if (addedCustom) return;
								addedCustom = true;
								return { message: { customType: "fixture", content: "unsaved custom", display: false } };
							});
						},
					],
				}),
			});
			const { session, sessionManager } = harness;
			if (cut === "custom") {
				vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementationOnce(() => {
					throw refusal;
				});
			} else if (cut === "listener") {
				const unsubscribe = session.subscribe((event) => {
					if (event.type !== "message_end" || event.message.role !== "user") return;
					unsubscribe();
					throw refusal;
				});
			} else refuseMessage(harness, cut);
			harness.setResponses([
				cut === "toolResult"
					? fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" })
					: fauxAssistantMessage("unsaved answer"),
			]);
			await expect(session.prompt("first prompt")).resolves.toBeUndefined();
			const saved = sessionManager.buildSessionProjection().messages;
			expect.soft(session.messages).toEqual(saved);
			expect(saved.at(-1)).toMatchObject({ role: "assistant", errorMessage: refusal.message });
			expect(harness.faux.state.callCount).toBe(cut === "toolResult" || cut === "assistant" ? 1 : 0);

			let request: unknown;
			harness.setResponses([
				(context) => {
					request = context.messages.filter(({ role }) => role !== "system");
					return fauxAssistantMessage("next answer");
				},
			]);
			await session.prompt("next prompt");
			const next = sessionManager.buildSessionProjection().messages.filter(({ role }) => role !== "system");
			expect(next.filter(({ role }) => role === "custom")).toHaveLength(0);
			expect(request).toEqual(next.slice(0, -1));
			const users = cut === "user" || cut === "listener" ? ["next prompt"] : ["first prompt", "next prompt"];
			expect(getUserTexts(harness)).toEqual(users);
		},
	);

	it("keeps accepted entries and message identity when delivery reporting throws after append", async () => {
		const host = new TestInputController();
		const harness = await setup({ inputController: host });
		const { session, sessionManager } = harness;
		let accepted: AgentMessage | undefined;
		vi.spyOn(host, "delivered").mockImplementationOnce((_input, message) => {
			accepted = message;
			throw new Error("host delivery listener failed");
		});
		vi.spyOn(session.extensionRunner, "emitError").mockImplementationOnce(() => {
			throw refusal;
		});
		const input = {
			type: "custom",
			triggerTurn: true,
			message: { customType: "fixture", content: "accepted context", display: false },
		} as const;
		await expect(host.port!.run([input], () => true)).resolves.toBe(true);
		expect(accepted).toBeDefined();
		expect(session.messages.find(({ role }) => role === "custom")).toBe(accepted);
		expect(sessionManager.getEntries().filter(({ type }) => type === "custom_message")).toHaveLength(1);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", errorMessage: refusal.message });
	});

	it.each(["user", "custom"] as const)(
		"answers a saved hosted %s after retryable delivery reporting fails",
		async (role) => {
			const host = new TestInputController();
			const harness = await setup({ inputController: host, settings: { retry } });
			const { session, sessionManager } = harness;
			const message = "hosted input";
			const deliveryError = new Error("timeout notifying host");
			vi.spyOn(host, "delivered").mockImplementationOnce(() => {
				throw deliveryError;
			});
			vi.spyOn(session.extensionRunner, "emitError").mockImplementationOnce(() => {
				throw deliveryError;
			});
			const input =
				role === "user"
					? user(message, "prompt")
					: ({ type: "custom", triggerTurn: true, message: { ...queuedNote, content: message } } as const);
			harness.setResponses([fauxAssistantMessage("hosted answer")]);
			await expect(host.port!.run([input], () => true)).resolves.toBe(true);
			expect(harness.faux.state.callCount).toBe(1);
			expect(session.getLastAssistantText()).toBe("hosted answer");
			const entries = sessionManager.getEntries();
			expect(
				entries.filter((entry) =>
					role === "user"
						? entry.type === "message" &&
							entry.message.role === "user" &&
							getMessageText(entry.message) === message
						: entry.type === "custom_message" && entry.content === message,
				),
			).toHaveLength(1);
			expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		},
	);

	it("does not start a retry or consume a local follow-up before settling a marked run", async () => {
		const harness = await setup({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", () => {});
					pi.on("agent_before_settle", () => {});
				},
			],
		});
		const { session } = harness;
		const boundary = vi.spyOn(session.extensionRunner, "emitBoundary");
		refuseMessage(harness, "assistant", new Error("overloaded_error"));
		harness.setResponses([
			async () => {
				expect(await session.followUp("held follow-up")).toBe("queued");
				return fauxAssistantMessage("refused answer");
			},
			fauxAssistantMessage("unexpected continuation"),
		]);
		const callsAtSettle: number[] = [];
		session.subscribe((event) => {
			if (event.type === "agent_settled") callsAtSettle.push(harness.faux.state.callCount);
		});
		await session.prompt("initial prompt");
		expect(callsAtSettle).toEqual([1]);
		expect(harness.eventsOfType("agent_end").at(-1)?.willRetry).toBe(false);
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(session.getFollowUpMessages()).toEqual(["held follow-up"]);
		expect(boundary).not.toHaveBeenCalled();
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", errorMessage: "overloaded_error" });

		harness.setResponses([fauxAssistantMessage("next answer"), fauxAssistantMessage("follow-up answer")]);
		await session.prompt("next prompt");
		expect(getUserTexts(harness)).toEqual(["initial prompt", "next prompt", "held follow-up"]);
		expect(session.getFollowUpMessages()).toEqual([]);
	});

	it("does not summarize an over-limit turn after an incomplete save", async () => {
		const harness = await setup({
			models: [{ id: "faux-1", contextWindow: 5_500, maxTokens: 100 }],
			settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 0 } },
		});
		const { session } = harness;
		harness.setResponses([fauxAssistantMessage("earlier answer")]);
		await session.prompt("earlier context ".repeat(500));
		const callsBefore = harness.faux.state.callCount;
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "agent_start") return;
			unsubscribe();
			harness.settingsManager.setCompactionEnabled(true);
		});
		refuseMessage(harness, "user", new Error("maximum context length exceeded"));
		harness.setResponses([fauxAssistantMessage("unexpected summary"), fauxAssistantMessage("unexpected retry")]);
		await expect(session.prompt("refused prompt")).resolves.toBeUndefined();
		expect(harness.faux.state.callCount - callsBefore).toBe(0);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("keeps hosted inputs in the controller until the marked run settles", async () => {
		const host = new TestInputController();
		const harness = await setup({
			inputController: host,
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } },
		});
		const { session } = harness;
		refuseMessage(harness, "assistant", new Error("overloaded_error"));
		harness.setResponses([
			async () => {
				await session.sendCustomMessage(
					{ customType: "host-note", content: "held note", display: false },
					{ deliverAs: "nextTurn" },
				);
				expect(await session.steer("held host input")).toBe("queued");
				return fauxAssistantMessage("refused answer");
			},
			fauxAssistantMessage("response to held input"),
			fauxAssistantMessage("extra response"),
		]);
		const settlements: Array<{ calls: number; held: number }> = [];
		session.subscribe((event) => {
			if (event.type === "agent_settled")
				settlements.push({ calls: harness.faux.state.callCount, held: host.pending().length });
		});
		await session.prompt("host prompt");
		await host.waitForIdle();
		expect(settlements).toEqual([
			{ calls: 1, held: 2 },
			{ calls: 2, held: 0 },
		]);
		expect(host.drains).toEqual(["settled", "turn_end", "settled"]);
		expect(getUserTexts(harness)).toEqual(["host prompt", "held host input"]);
		expect(
			session.messages.filter((message) => message.role === "custom" && getMessageText(message) === "held note"),
		).toHaveLength(1);
	});

	it.each(["append", "refresh"] as const)("reconciles accepted turn-end drafts when batch %s fails", async (cut) => {
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", () => ({
						entries: [
							{ type: "custom_message", customType: "fixture", content: "accepted draft", display: false },
							{ type: "custom_message", customType: "fixture", content: "second draft", display: false },
						],
					}));
				},
			],
		});
		const { session, sessionManager } = harness;
		const append = sessionManager.appendCustomMessageEntry.bind(sessionManager);
		const hasHandlers = session.extensionRunner.hasHandlers.bind(session.extensionRunner);
		vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementation((...args) => {
			if (args[1] !== "second draft") return append(...args);
			// Don't let a refresh by the fallback turn-end boundary repair the original cut.
			vi.spyOn(session.extensionRunner, "hasHandlers").mockImplementation(
				(event) => event !== "turn_end" && hasHandlers(event),
			);
			if (cut === "append") throw refusal;
			const entryId = append(...args);
			vi.spyOn(sessionManager, "buildSessionProjection").mockImplementationOnce(() => {
				throw refusal;
			});
			return entryId;
		});
		const boundary = vi.spyOn(session.extensionRunner, "emitBoundary");
		harness.setResponses([fauxAssistantMessage("answer")]);
		await expect(session.prompt("start")).resolves.toBeUndefined();
		const saved = sessionManager.buildSessionProjection().messages;
		expect.soft(session.messages).toEqual(saved);
		expect(saved.filter(({ role }) => role === "custom").map(getMessageText)).toEqual(
			cut === "append" ? ["accepted draft"] : ["accepted draft", "second draft"],
		);
		expect(boundary.mock.calls.map(([event]) => event.type)).toEqual(["turn_end"]);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it.each(["message_start", "tool_execution_end"] as const)(
		"does not retry after a listener throws at the second tool's %s",
		async (cut) => {
			const runA = vi.fn(tool.execute);
			const runB = vi.fn(tool.execute);
			const harness = await setup({
				tools: [
					{ ...tool, name: "tool_a", execute: runA, executionMode: "sequential" },
					{ ...tool, name: "tool_b", execute: runB },
				],
				settings: { retry },
			});
			const { session, sessionManager } = harness;
			const unsubscribe = session.subscribe((event) => {
				const name =
					event.type === "tool_execution_end"
						? event.toolName
						: event.type === "message_start" && event.message.role === "toolResult"
							? event.message.toolName
							: undefined;
				if (event.type !== cut || name !== "tool_b") return;
				unsubscribe();
				throw new Error("timeout");
			});
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("tool_a", {}), fauxToolCall("tool_b", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("tool_b", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("unexpected retry answer"),
			]);
			await session.prompt("run both tools");
			const saved = sessionManager.buildSessionProjection().messages;
			expect.soft(harness.faux.state.callCount).toBe(1);
			expect.soft(runA).toHaveBeenCalledTimes(1);
			expect.soft(runB).toHaveBeenCalledTimes(1);
			expect.soft(saved.filter(({ role }) => role === "toolResult")).toMatchObject([{ toolName: "tool_a" }]);
			expect.soft(saved.at(-1)).toMatchObject({ role: "assistant", errorMessage: "timeout" });
			expect(session.messages).toEqual(saved);
		},
	);

	it("keeps the pending custom message once without retrying after a turn-end append fails", async () => {
		const { session, sessionManager, faux, setResponses } = await setup({ settings: { retry } });
		vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementationOnce(() => {
			throw new Error("ETIMEDOUT writing custom message");
		});
		setResponses([
			async () => {
				await session.sendCustomMessage(queuedNote, { triggerTurn: false });
				return fauxAssistantMessage("answer already saved");
			},
			fauxAssistantMessage("unexpected retry answer"),
		]);
		await session.prompt("start");
		const saved = sessionManager.buildSessionProjection().messages;
		expect.soft(faux.state.callCount).toBe(1);
		expect.soft(saved.filter(({ role }) => role === "custom").map(getMessageText)).toEqual([queuedNote.content]);
		expect(session.messages).toEqual(saved);
	});

	it.each(["message_update", "agent_end"] as const)(
		"leaves a follow-up for the next prompt after the %s listener throws",
		async (cut) => {
			const harness = await setup({ settings: { retry } });
			const { session } = harness;
			const unsubscribe = session.subscribe((event) => {
				if (event.type !== cut) return;
				unsubscribe();
				void session.sendCustomMessage(queuedNote, { triggerTurn: true, deliverAs: "followUp" });
				throw new Error("timeout");
			});
			harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("unexpected reply")]);
			await session.prompt("first prompt");
			expect.soft(harness.faux.state.callCount).toBe(1);
			expect.soft(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
			expect.soft(session.messages.filter(({ role }) => role === "custom")).toHaveLength(0);

			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
				fauxAssistantMessage("retried normally"),
				fauxAssistantMessage("follow-up answer"),
			]);
			await session.prompt("next prompt");
			expect.soft(harness.eventsOfType("auto_retry_end").at(-1)).toMatchObject({ success: true, attempt: 1 });
			expect(session.messages.filter(({ role }) => role === "custom").map(getMessageText)).toEqual([
				queuedNote.content,
			]);
		},
	);

	it.each(["message_start", "message_end", "listener error"] as const)(
		"distinguishes a stop at %s from a failure to handle the injected steer",
		async (cut) => {
			const host = new TestInputController();
			const outcomes: string[] = [];
			const harness = await setup({
				inputController: host,
				tools: [tool],
				settings: { retry },
				extensionFactories: [
					(pi) => {
						pi.on("turn_end", ({ outcome }) => {
							outcomes.push(outcome);
						});
					},
				],
			});
			const { session, sessionManager } = harness;
			const stoppedText = "stopped steer";
			let stopping: Promise<void> | undefined;
			let injected = false;
			session.subscribe((event) => {
				const atStop =
					cut === "message_start"
						? event.type === "turn_start" && injected
						: event.type === "message_end" && getMessageText(event.message) === stoppedText;
				if (!atStop) return;
				stopping = session.abort({ reason: "user-stop" });
				// Same text as the deliberate rejection, but not the rejection itself.
				if (cut === "listener error") throw new Error("Request was aborted");
			});
			harness.setResponses([
				async () => {
					await host.port!.inject([user(stoppedText, "steer")]);
					injected = true;
					return fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" });
				},
				fauxAssistantMessage("unexpected reply"),
			]);
			await session.prompt("start");
			expect(stopping).toBeDefined();
			await stopping;
			expect.soft(harness.faux.state.callCount).toBe(1);
			expect.soft(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
			expect.soft(outcomes).toEqual(cut === "listener error" ? ["completed"] : ["completed", "aborted"]);
			const saved = sessionManager.buildSessionProjection().messages;
			expect.soft(saved.at(-1)).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
			expect.soft(getUserTexts(harness)).toEqual(["start"]);
			expect(session.messages).toEqual(saved);
		},
	);

	it("requeues an unsaved local next-turn note once when the run stops before delivery", async () => {
		const harness = await setup({ settings: { retry } });
		const { session, sessionManager } = harness;
		await session.sendCustomMessage(queuedNote, { deliverAs: "nextTurn" });
		let stopping: Promise<void> | undefined;
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "message_start" || event.message.role !== "user") return;
			unsubscribe();
			stopping = session.abort({ reason: "user-stop" });
			throw new Error("timeout before note delivery");
		});
		await session.prompt("interrupted prompt");
		await stopping;
		expect.soft(harness.faux.state.callCount).toBe(0);
		expect.soft(sessionManager.getEntries().filter(({ type }) => type === "custom_message")).toEqual([]);

		harness.setResponses([fauxAssistantMessage("next answer")]);
		await session.prompt("next prompt");
		expect(session.messages.filter(({ role }) => role === "custom").map(getMessageText)).toEqual([
			queuedNote.content,
		]);
	});

	it.each([false, true])("reports why the pending retry ended after a refused save (aborted: %s)", async (abort) => {
		const harness = await setup({ settings: { retry } });
		const { session, sessionManager } = harness;
		const append = sessionManager.appendMessage.bind(sessionManager);
		const writeError = "timeout writing retried answer";
		let stopping: Promise<void> | undefined;
		vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
			if (message.role !== "assistant" || getMessageText(message) !== "retried answer") return append(message);
			if (abort) stopping = session.abort({ reason: "user-stop" });
			throw new Error(writeError);
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("retried answer"),
		]);
		await session.prompt("start");
		await stopping;
		expect.soft(harness.faux.state.callCount).toBe(2);
		expect.soft(harness.eventsOfType("auto_retry_start")).toHaveLength(1);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([
			{ success: false, attempt: 1, finalError: abort ? "Retry cancelled" : writeError },
		]);
	});

	it("does not retry when a turn-end entry listener throws after the append", async () => {
		const harness = await setup({
			settings: { retry },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", () => ({ entries: [{ type: "custom_message", ...queuedNote }] }));
				},
			],
		});
		const { session, sessionManager } = harness;
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "entry_appended" || event.entry.type !== "custom_message") return;
			unsubscribe();
			throw new Error("timeout publishing saved entry");
		});
		harness.setResponses([fauxAssistantMessage("answer"), fauxAssistantMessage("unexpected retry")]);
		await session.prompt("start");
		expect.soft(harness.faux.state.callCount).toBe(1);
		expect.soft(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
		const saved = sessionManager.buildSessionProjection().messages;
		expect.soft(saved.filter(({ role }) => role === "custom").map(getMessageText)).toEqual([queuedNote.content]);
		expect(session.messages).toEqual(saved);
	});

	it("finishes the interrupted retry and resets its count when the omission cannot save", async () => {
		const harness = await setup({ settings: { retry } });
		const { session, sessionManager } = harness;
		const error = new Error("timeout writing retry omission");
		vi.spyOn(sessionManager, "appendContextEdit").mockImplementationOnce(() => {
			throw error;
		});
		const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
		harness.setResponses([failed]);
		await expect(session.prompt("start")).rejects.toBe(error);
		expect
			.soft(harness.eventsOfType("auto_retry_end"))
			.toMatchObject([{ success: false, attempt: 1, finalError: error.message }]);
		expect.soft(session.retryAttempt).toBe(0);
		expect.soft(harness.faux.state.callCount).toBe(1);
		harness.setResponses([failed, fauxAssistantMessage("recovered")]);
		await session.prompt("next prompt");
		expect.soft(harness.eventsOfType("auto_retry_end").at(-1)).toMatchObject({ success: true, attempt: 1 });
		expect(session.getLastAssistantText()).toBe("recovered");
	});

	it.each([1, 2])(
		"does not retry a saved answer when its success listener throws on attempt %s of 2",
		async (attempt) => {
			const harness = await setup({ settings: { retry: { ...retry, maxRetries: 2 } } });
			const { session, sessionManager } = harness;
			const unsubscribe = session.subscribe((event) => {
				if (event.type !== "auto_retry_end" || !event.success) return;
				unsubscribe();
				throw new Error("timeout notifying UI");
			});
			harness.setResponses([
				...Array.from({ length: attempt }, () =>
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
				),
				fauxAssistantMessage("saved answer"),
			]);
			await expect.soft(session.prompt("start")).resolves.toBeUndefined();
			expect.soft(harness.faux.state.callCount).toBe(attempt + 1);
			expect.soft(harness.eventsOfType("auto_retry_start")).toHaveLength(attempt);
			expect.soft(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: true, attempt }]);
			const saved = sessionManager.buildSessionProjection().messages;
			expect.soft(saved.filter((message) => getMessageText(message) === "saved answer")).toHaveLength(1);

			harness.setResponses([fauxAssistantMessage("next answer")]);
			await session.prompt("next prompt");
			expect(session.getLastAssistantText()).toBe("next answer");
		},
	);

	it("leaves a queued follow-up for the next prompt when retry success reporting throws", async () => {
		const harness = await setup({ settings: { retry } });
		const { session } = harness;
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "auto_retry_end" || !event.success) return;
			unsubscribe();
			throw new Error("timeout notifying UI");
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			async () => {
				expect(await session.followUp("held follow-up")).toBe("queued");
				return fauxAssistantMessage("saved answer");
			},
			fauxAssistantMessage("unexpected answer"),
		]);
		await session.prompt("first prompt");
		expect(harness.faux.state.callCount).toBe(2);
		expect(getUserTexts(harness)).toEqual(["first prompt"]);
		expect(session.getFollowUpMessages()).toEqual(["held follow-up"]);

		harness.setResponses([fauxAssistantMessage("next answer"), fauxAssistantMessage("follow-up answer")]);
		await session.prompt("next prompt");
		expect(getUserTexts(harness)).toEqual(["first prompt", "next prompt", "held follow-up"]);
		expect(session.getLastAssistantText()).toBe("follow-up answer");
	});

	it("emits only one final retry failure when a listener throws", async () => {
		const harness = await setup({ settings: { retry } });
		const { session } = harness;
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "auto_retry_end") return;
			unsubscribe();
			throw refusal;
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider timeout" }),
		]);
		await expect(session.prompt("start")).rejects.toBe(refusal);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([
			{ success: false, attempt: 1, finalError: "provider timeout" },
		]);
	});

	it("reports the thrown write error instead of the saved retry reply's provider error", async () => {
		const harness = await setup({
			settings: { retry },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", ({ message }) => {
						if (message.role === "assistant" && message.errorMessage === "overloaded_error")
							return { entries: [{ type: "custom_message", ...queuedNote }] };
					});
				},
			],
		});
		const { session, sessionManager } = harness;
		const boundaryError = new Error("turn-end append refused");
		vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementationOnce(() => {
			throw boundaryError;
		});
		const append = sessionManager.appendMessage.bind(sessionManager);
		vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
			if (message.role === "assistant" && message.errorMessage === boundaryError.message) throw refusal;
			return append(message);
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider timeout" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		]);
		await expect(session.prompt("start")).rejects.toBe(refusal);
		expect
			.soft(sessionManager.buildSessionProjection().messages.at(-1))
			.toMatchObject({ errorMessage: "overloaded_error" });
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([
			{ success: false, attempt: 1, finalError: refusal.message },
		]);
	});

	it("reports the thrown save error when neither the retried answer nor its error reply saves", async () => {
		const harness = await setup({ settings: { retry } });
		const { session, sessionManager } = harness;
		const append = sessionManager.appendMessage.bind(sessionManager);
		const error = new Error("timeout writing both responses");
		let refused = 0;
		vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
			if (message.role !== "assistant" || session.retryAttempt === 0) return append(message);
			refused++;
			throw error;
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("retried answer"),
		]);
		await expect(session.prompt("start")).rejects.toBe(error);
		expect.soft(refused).toBe(2);
		expect.soft(session.messages).toEqual(sessionManager.buildSessionProjection().messages);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([
			{ success: false, attempt: 1, finalError: error.message },
		]);
	});

	it("reconciles an accepted pre-settle draft without continuing when a later draft cannot save", async () => {
		const harness = await setup({
			settings: { retry },
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => ({
						entries: [
							{ type: "custom_message", ...queuedNote },
							{ type: "custom_message", ...queuedNote, content: "refused draft" },
						],
						continue: true,
					}));
				},
			],
		});
		const { session, sessionManager } = harness;
		const append = sessionManager.appendCustomMessageEntry.bind(sessionManager);
		vi.spyOn(sessionManager, "appendCustomMessageEntry")
			.mockImplementationOnce(append)
			.mockImplementationOnce(() => {
				throw refusal;
			});
		harness.setResponses([fauxAssistantMessage("answer"), fauxAssistantMessage("unexpected continuation")]);
		await expect(session.prompt("start")).rejects.toBe(refusal);
		expect.soft(harness.faux.state.callCount).toBe(1);
		const saved = sessionManager.buildSessionProjection().messages;
		expect.soft(saved.filter(({ role }) => role === "custom").map(getMessageText)).toEqual([queuedNote.content]);
		expect(session.messages).toEqual(saved);
	});

	it("still retries an exception from the provider call", async () => {
		const harness = await setup({ settings: { retry } });
		vi.spyOn(harness.session.agent, "streamFunction").mockRejectedValueOnce(new Error("provider timeout"));
		harness.setResponses([fauxAssistantMessage("recovered")]);
		await harness.session.prompt("start");
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		expect(harness.session.getLastAssistantText()).toBe("recovered");
	});
});
