import type * as PiAi from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { estimateBranchSummaryRequestTokens } from "../../src/core/compaction/branch-summarization.js";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../../src/core/compaction/utils.js";
import { createHarness, getMessageText } from "./harness.js";

const { completeSimpleMock } = vi.hoisted(() => ({ completeSimpleMock: vi.fn() }));
vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const actual = await importOriginal<typeof PiAi>();
	return { ...actual, completeSimple: completeSimpleMock };
});
describe("AgentSession branch summary auxiliary model", () => {
	type Case = { auxiliaryModel?: string; window?: number; sessionWindow?: number; stub?: boolean };
	const cases: Array<[string, Case, string]> = [
		["routes branch summaries to the auxiliary model", { auxiliaryModel: "faux/aux-model" }, "aux-model"],
		["falls back when the auxiliary model is unusable", { auxiliaryModel: "faux/missing-model" }, "session-model"],
		["falls back when the window is small", { auxiliaryModel: "faux/aux-model", window: 8192 }, "session-model"],
		["falls back when only the body fits", { auxiliaryModel: "faux/aux-model", window: 30000 }, "session-model"],
		[
			"falls back when the reserve outgrows the window",
			{ auxiliaryModel: "faux/aux-model", window: 8192, sessionWindow: 16400, stub: true },
			"session-model",
		],
	];
	it.each(cases)("%s", async (_label, options, expectedModel) => {
		completeSimpleMock.mockReset().mockResolvedValue(fauxAssistantMessage("Test summary"));
		const warnSpy = vi.spyOn(console, "warn");
		warnSpy.mockReset().mockImplementation(() => {});
		const harness = await createHarness({
			models: [
				{ id: "session-model", name: "Session Model", contextWindow: options.sessionWindow },
				{ id: "aux-model", name: "Aux Model", contextWindow: options.window },
			],
			settings: { auxiliaryModel: options.auxiliaryModel },
			persistSession: true,
		});
		const turnText = "long branch turn text ".repeat(options.window ? 600 : 1);
		harness.setResponses([1, 2, 3].map(() => fauxAssistantMessage(turnText)));
		for (const _ of [1, 2, 3]) await harness.session.prompt(turnText);
		const [rootNode] = harness.sessionManager.getTree();
		const result = await harness.session.navigateTree(rootNode.entry.id, { summarize: true });
		const calls = completeSimpleMock.mock.calls.filter(
			(call) => (call[1] as { systemPrompt?: string }).systemPrompt === SUMMARIZATION_SYSTEM_PROMPT,
		);
		expect(calls.length).toBe(options.stub ? 0 : 1);
		expect(result.summaryEntry?.summary).toContain(options.stub ? "No content to summarize" : "Test summary");
		for (const call of calls) {
			expect(call[0]).toMatchObject({ provider: "faux", id: expectedModel });
		}
		const fallbackWarn = expectedModel === "session-model" ? options.auxiliaryModel : undefined;
		const expectedWarnings = fallbackWarn
			? [`Warning: auxiliaryModel "${fallbackWarn}" unusable for branch summary; using the session model.`]
			: [];
		expect(warnSpy.mock.calls.map(([message]) => String(message))).toStrictEqual(expectedWarnings);
		harness.cleanup();
	});

	it("does not call the provider for a thinking-only branch (#241)", async () => {
		const harness = await createHarness({ persistSession: true });
		try {
			const { sessionManager } = harness;
			const targetId = sessionManager.appendMessage({ role: "user", content: "Earlier", timestamp: 0 });
			sessionManager.appendMessage(fauxAssistantMessage(fauxThinking("Synthetic reasoning marker")));
			completeSimpleMock.mockReset().mockResolvedValue(fauxAssistantMessage("Unexpected summary"));

			const result = await harness.session.navigateTree(targetId, { summarize: true });
			expect(completeSimpleMock).not.toHaveBeenCalled();
			expect(result.summaryEntry?.summary).toBe("No content to summarize");
		} finally {
			harness.cleanup();
		}
	});

	it("summarizes the visible branch with a provider that refuses thinking (#241)", async () => {
		const thinking = fauxThinking("Synthetic reasoning marker");
		const call = fauxToolCall("echo", { value: "ping" });
		const harness = await createHarness({ persistSession: true });
		try {
			const { sessionManager } = harness;
			const targetId = sessionManager.appendMessage({ role: "user", content: "Earlier", timestamp: 0 });
			sessionManager.appendMessage({ role: "user", content: "[Assistant thinking]: visible quote", timestamp: 1 });
			sessionManager.appendMessage(fauxAssistantMessage([fauxText("Before tool"), thinking, call]));
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [fauxText("pong")],
				isError: false,
				timestamp: 2,
			});
			sessionManager.appendMessage(fauxAssistantMessage(thinking));
			sessionManager.appendMessage(fauxAssistantMessage("After tool"));

			let prompt = "";
			completeSimpleMock
				.mockReset()
				.mockImplementation(async (_model: PiAi.Model<string>, context: PiAi.Context) => {
					prompt = getMessageText(context.messages[0]);
					return prompt.includes(thinking.thinking)
						? {
								...fauxAssistantMessage("", {
									stopReason: "error",
									errorMessage: "Synthetic refusal of thinking text",
								}),
								diagnostics: [
									{ type: "provider_stream_failure", timestamp: Date.now(), details: { kind: "refusal" } },
								],
							}
						: fauxAssistantMessage("Branch summary accepted");
				});

			const result = await harness.session.navigateTree(targetId, { summarize: true });
			expect(result.summaryEntry?.summary).toContain("Branch summary accepted");
			// Branch summaries already omit tool-result lines. A thinking-only message adds no output.
			expect(prompt).toContain(
				"<conversation>\n[User]: [Assistant thinking]: visible quote\n\n" +
					'[Assistant]: Before tool\n\n[Assistant tool calls]: #1 echo(value="ping")\n\n' +
					"[Assistant]: After tool\n</conversation>",
			);
		} finally {
			harness.cleanup();
		}
	});

	it.each([
		["keeps older visible context when thinking pushes the branch over budget", 232],
		["keeps the newest visible reply when its thinking alone exceeds the budget", 260],
		["still drops over-budget visible entries when there is no thinking", 0],
	])("%s (#241)", async (_label, thinkingChars) => {
		const harness = await createHarness({
			// Leave a 64-token input budget after the 16,384-token reserve.
			models: [{ id: "session-model", name: "Session Model", contextWindow: 16_448 }],
			persistSession: true,
		});
		try {
			const { sessionManager } = harness;
			const targetId = sessionManager.appendMessage({ role: "user", content: "Earlier", timestamp: 0 });
			if (thinkingChars === 0) {
				sessionManager.appendMessage({ role: "user", content: "x".repeat(300), timestamp: 1 });
			}
			sessionManager.appendMessage({ role: "user", content: "Oldest visible message", timestamp: 2 });
			const reply = fauxText("Visible reply");
			sessionManager.appendMessage(
				fauxAssistantMessage(thinkingChars ? [fauxThinking("t".repeat(thinkingChars)), reply] : [reply]),
			);

			completeSimpleMock.mockReset().mockResolvedValue(fauxAssistantMessage("Test summary"));
			const result = await harness.session.navigateTree(targetId, { summarize: true });
			expect(result.summaryEntry?.summary).toContain("Test summary");
			expect(completeSimpleMock).toHaveBeenCalledTimes(1);
			const context: PiAi.Context = completeSimpleMock.mock.calls[0][1];
			expect(getMessageText(context.messages[0])).toContain(
				"<conversation>\n[User]: Oldest visible message\n\n[Assistant]: Visible reply\n</conversation>",
			);
		} finally {
			harness.cleanup();
		}
	});

	it("budgets only the reserve plus one token for a thinking-only branch (#241)", async () => {
		const harness = await createHarness();
		try {
			harness.sessionManager.appendMessage(fauxAssistantMessage(fauxThinking("Synthetic reasoning marker")));
			const reserveTokens = 12_000;
			expect(estimateBranchSummaryRequestTokens(harness.sessionManager.getBranch(), { reserveTokens })).toBe(
				reserveTokens + 1,
			);
		} finally {
			harness.cleanup();
		}
	});

	it("estimates the branch summary request without budgeting for thinking (#241)", async () => {
		const harness = await createHarness();
		try {
			const visible = fauxAssistantMessage([fauxText("Visible reply"), fauxToolCall("echo", { value: "ping" })]);
			harness.sessionManager.appendMessage(visible);
			const entries = harness.sessionManager.getBranch();
			const withThinking = entries.map((entry) =>
				entry.type === "message" && entry.message.role === "assistant"
					? { ...entry, message: { ...visible, content: [fauxThinking("x".repeat(40_000)), ...visible.content] } }
					: entry,
			);
			expect(estimateBranchSummaryRequestTokens(withThinking)).toBe(estimateBranchSummaryRequestTokens(entries));
		} finally {
			harness.cleanup();
		}
	});
});
