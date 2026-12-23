import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getMessageText, getUserTexts, type Harness, type HarnessOptions } from "./harness.ts";
import { TestInputController } from "./input-controller-host.ts";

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
});
