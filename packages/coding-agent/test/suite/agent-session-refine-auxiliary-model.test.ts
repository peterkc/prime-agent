import type * as PiAi from "@earendil-works/pi-ai";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { completeSimpleMock } = vi.hoisted(() => ({
	completeSimpleMock: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const actual = await importOriginal<typeof PiAi>();
	return {
		...actual,
		completeSimple: completeSimpleMock,
	};
});

import { SessionManager } from "../../src/core/session-manager.js";
import { createHarness, type Harness } from "./harness.js";

function assistantText(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "faux",
		provider: "faux",
		model: "faux",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function emptyProposalResponse(): AssistantMessage {
	return assistantText(
		JSON.stringify({ summary: "no-op", rationale: "nothing to record", expectedOutcome: "none", edits: [] }),
	);
}

describe("AgentSession refinement auxiliary model", () => {
	const harnesses: Harness[] = [];

	beforeEach(() => {
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(emptyProposalResponse());
	});

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function createRefineHarness(settings?: { auxiliaryModel?: string }): Promise<Harness> {
		const harness = await createHarness({
			models: [
				{ id: "session-model", name: "Session Model" },
				{ id: "aux-model", name: "Aux Model" },
			],
			settings,
			persistSession: true,
		});
		harnesses.push(harness);
		return harness;
	}

	it("omits thinking from the refine event but keeps it on disk and in the next model turn (#241)", async () => {
		const thinking = fauxThinking("Synthetic reasoning marker");
		const conversationTexts: string[] = [];
		const harness = await createHarness({
			persistSession: true,
			extensionFactories: [
				(pi) => {
					pi.on("session_before_refine", (event) => {
						conversationTexts.push(event.preparation.conversationText);
					});
				},
			],
			tools: [
				{
					name: "echo",
					label: "Echo",
					description: "Return a tool result",
					parameters: Type.Object({}),
					execute: async () => ({ content: [fauxText("pong")], details: {} }),
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([thinking, fauxText("Before tool"), fauxToolCall("echo", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("After tool"),
		]);
		await harness.session.prompt("Check this");
		await harness.session.refine({ instructions: "record a note" });

		expect(conversationTexts).toEqual([
			expect.stringContaining(
				"[User]: Check this\n\n[Assistant]: Before tool\n\n[Assistant tool calls]: #1 echo()\n\n" +
					"[Tool result (echo) #1]: pong\n\n[Assistant]: After tool",
			),
		]);
		expect(conversationTexts[0]).not.toContain(thinking.thinking);

		const sessionFile = harness.sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session");
		const assistantWithThinking = expect.objectContaining({
			role: "assistant",
			content: expect.arrayContaining([thinking]),
		});
		expect(SessionManager.open(sessionFile).buildSessionContext().messages).toContainEqual(assistantWithThinking);

		let nextRequest: Message[] = [];
		harness.setResponses([
			(context) => {
				nextRequest = context.messages;
				return fauxAssistantMessage("Next reply");
			},
		]);
		await harness.session.prompt("Continue");
		expect(nextRequest).toContainEqual(assistantWithThinking);
	});

	it("routes refinement planning to the configured auxiliary model", async () => {
		const harness = await createRefineHarness({ auxiliaryModel: "faux/aux-model" });
		await harness.session.refine({ instructions: "record a note" });
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][0]).toMatchObject({
			provider: "faux",
			id: "aux-model",
		});
	});

	it("falls back to the session model when no auxiliary model is configured", async () => {
		const harness = await createRefineHarness();
		await harness.session.refine({ instructions: "record a note" });
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][0]).toMatchObject({
			provider: "faux",
			id: "session-model",
		});
	});

	it("falls back to the session model when the auxiliary model is unusable", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const harness = await createRefineHarness({ auxiliaryModel: "faux/missing-model" });
			await harness.session.refine({ instructions: "record a note" });
			expect(completeSimpleMock).toHaveBeenCalledTimes(1);
			expect(completeSimpleMock.mock.calls[0][0]).toMatchObject({
				provider: "faux",
				id: "session-model",
			});
			expect(warnSpy).toHaveBeenCalledTimes(1);
			const [message] = warnSpy.mock.calls[0];
			expect(message).toContain('auxiliaryModel "faux/missing-model" unusable for refinement');
			// Caught error details can embed credential material, so they must not be logged.
			expect(message).not.toContain("unavailable, unauthenticated, or expired");
		} finally {
			warnSpy.mockRestore();
		}
	});
});
