import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Context, Message, Model, ToolCall, Usage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { readFileSync } from "fs";
import { join } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CompactionSettings,
	compact,
	createFileOps,
	DEFAULT_COMPACTION_SETTINGS,
	estimateContextTokens,
	estimateSummaryRequestTokens,
	findCutPoint,
	prepareCompaction,
	shouldCompact,
} from "../src/core/compaction/index.js";
import { SUMMARIZATION_SYSTEM_PROMPT, serializeConversation } from "../src/core/compaction/utils.js";
import { convertToLlm, HARNESS_DIGEST_CUSTOM_TYPE } from "../src/core/messages.js";

const { completeSimpleMock } = vi.hoisted(() => ({ completeSimpleMock: vi.fn() }));
vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, completeSimple: completeSimpleMock };
});

import {
	buildSessionContext,
	type CompactionEntry,
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
	type SessionMessageEntry,
} from "../src/core/session-manager.js";

// ============================================================================
// Test fixtures
// ============================================================================

function loadLargeSessionEntries(): SessionEntry[] {
	const sessionPath = join(__dirname, "fixtures/large-session.jsonl");
	const content = readFileSync(sessionPath, "utf-8");
	const entries = parseSessionEntries(content);
	migrateSessionEntries(entries); // Add id/parentId for v1 fixtures
	return entries.filter((e): e is SessionEntry => e.type !== "session");
}

function createMockUsage(input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createUserMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function createAssistantMessage(content: AssistantMessage["content"] | string, usage?: Usage): AssistantMessage {
	return {
		role: "assistant",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		usage: usage || createMockUsage(100, 50),
		stopReason: "stop",
		timestamp: Date.now(),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
	};
}

let entryCounter = 0;
let lastId: string | null = null;

function resetEntryCounter() {
	entryCounter = 0;
	lastId = null;
}

// Reset counter before each test to get predictable IDs
beforeEach(() => {
	resetEntryCounter();
});

function createMessageEntry(message: AgentMessage): SessionMessageEntry {
	const id = `test-id-${entryCounter++}`;
	const entry: SessionMessageEntry = {
		type: "message",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		message,
	};
	lastId = id;
	return entry;
}

function createCompactionEntry(summary: string, firstKeptEntryId: string): CompactionEntry {
	const id = `test-id-${entryCounter++}`;
	const entry: CompactionEntry = {
		type: "compaction",
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		summary,
		firstKeptEntryId,
		tokensBefore: 10000,
	};
	lastId = id;
	return entry;
}

function createTailEntry(type: "custom_message" | "branch_summary" | "custom", text = "x".repeat(400)): SessionEntry {
	const id = `test-id-${entryCounter++}`;
	const base = { id, parentId: lastId, timestamp: new Date().toISOString() };
	lastId = id;
	switch (type) {
		case "custom_message":
			return { ...base, type, customType: "goal_context", content: text, display: false };
		case "branch_summary":
			return { ...base, type, summary: text, fromId: "branch-id" };
		case "custom":
			return { ...base, type, customType: "extension-state", data: text };
		default: {
			const unhandled: never = type;
			return unhandled;
		}
	}
}

function createDigestEntry(): SessionEntry {
	const id = `test-id-${entryCounter++}`;
	const entry: SessionEntry = {
		id,
		parentId: lastId,
		timestamp: new Date().toISOString(),
		type: "custom_message",
		customType: HARNESS_DIGEST_CUSTOM_TYPE,
		content: "d".repeat(10_000),
		display: false,
	};
	lastId = id;
	return entry;
}

function createContextTail(type: "custom_message" | "branch_summary"): SessionEntry[] {
	return Array.from({ length: 20 }, () => createTailEntry(type));
}

function extractText(messages: AgentMessage[]): string {
	return messages
		.map((message) => {
			switch (message.role) {
				case "user":
					return typeof message.content === "string"
						? message.content
						: message.content
								.filter((block): block is { type: "text"; text: string } => block.type === "text")
								.map((block) => block.text)
								.join(" ");
				case "assistant":
					return message.content
						.filter((block): block is { type: "text"; text: string } => block.type === "text")
						.map((block) => block.text)
						.join(" ");
				case "branchSummary":
				case "compactionSummary":
					return message.summary;
				case "custom":
				case "toolResult":
					return typeof message.content === "string"
						? message.content
						: message.content
								.filter((block): block is { type: "text"; text: string } => block.type === "text")
								.map((block) => block.text)
								.join(" ");
				case "bashExecution":
					return `${message.command}\n${message.output}`;
				default:
					return "";
			}
		})
		.join("\n");
}

// ============================================================================
// Unit tests
// ============================================================================

describe("shouldCompact", () => {
	const settings: CompactionSettings = { enabled: true, reserveTokens: 10000, keepRecentTokens: 20000 };

	it.each([
		["context exceeds the threshold", settings, 95000, 100000, true],
		["context is below the threshold", settings, 89000, 100000, false],
		["compaction is disabled", { ...settings, enabled: false }, 95000, 100000, false],
		["the context window is unknown", settings, 95000, 0, false],
	])("returns %s => %s when %s", (_label, config, contextTokens, contextWindow, expected) => {
		expect(shouldCompact(contextTokens, contextWindow, config)).toBe(expected);
	});
});

describe("findCutPoint", () => {
	const hugeToolResult = () => ({
		role: "toolResult" as const,
		toolCallId: "tc1",
		toolName: "ipython",
		content: [{ type: "text" as const, text: "x".repeat(40_000) }],
		isError: false,
		timestamp: Date.now(),
	});

	// The final assistant run alone blows the budget, so the cut lands on an
	// assistant message mid-turn.
	const splitTurn = (): SessionEntry[] => [
		createMessageEntry(createUserMessage("Turn 1")),
		createMessageEntry(createAssistantMessage("A1")),
		createMessageEntry(createUserMessage("Turn 2")), // index 2: turn start
		createMessageEntry(createAssistantMessage("x".repeat(40_000))),
		createMessageEntry(createAssistantMessage("x".repeat(40_000))), // index 4: cut here
	];

	it.each([
		[
			"keeps everything when the range holds no valid cut point",
			() => [createMessageEntry(createAssistantMessage("a"))],
			1000,
			{ firstKeptEntryIndex: 0 },
		],
		[
			"keeps everything when the whole history fits the budget",
			(): SessionEntry[] => [
				createMessageEntry(createUserMessage("1")),
				createMessageEntry(createAssistantMessage("a", createMockUsage(0, 50, 500, 0))),
				createMessageEntry(createUserMessage("2")),
				createMessageEntry(createAssistantMessage("b", createMockUsage(0, 50, 1000, 0))),
			],
			50000,
			{ firstKeptEntryIndex: 0 },
		],
		[
			// The budget is crossed inside the trailing tool results, past every cut
			// point; the whole history must not be silently kept.
			"keeps only the final turn when the budget is crossed inside trailing tool results",
			(): SessionEntry[] => [
				createMessageEntry(createUserMessage("Turn 1")),
				createMessageEntry(createAssistantMessage("A1", createMockUsage(0, 100, 1000, 0))),
				createMessageEntry(createUserMessage("Turn 2")),
				createMessageEntry(createAssistantMessage("A2", createMockUsage(0, 100, 2000, 0))), // last cut point
				createMessageEntry(hugeToolResult()),
				createMessageEntry(hugeToolResult()),
			],
			1000,
			{ firstKeptEntryIndex: 3 },
		],
		[
			"reports a split turn when the cut lands inside an assistant run",
			splitTurn,
			3000,
			{ firstKeptEntryIndex: 4, isSplitTurn: true, turnStartIndex: 2 },
		],
	])("%s", (_label, makeEntries, keepRecentTokens, expected) => {
		const entries = makeEntries();
		const result = findCutPoint(entries, 0, entries.length, keepRecentTokens);
		expect(result).toMatchObject(expected);
	});
});

describe("findCutPoint context-bearing entries (pi-amu7x)", () => {
	it.each(["custom_message", "branch_summary"] as const)("budgets a %s-heavy tail", (type) => {
		const entries = [createMessageEntry(createUserMessage("Start")), ...createContextTail(type)];
		const cut = findCutPoint(entries, 0, entries.length, 250);
		expect(cut.firstKeptEntryIndex).toBe(18);
		const keptTokens = estimateContextTokens(buildSessionContext(entries.slice(cut.firstKeptEntryIndex)).messages);
		expect(keptTokens.tokens).toBe(300);
	});

	it.each(["custom_message", "branch_summary"] as const)("stops metadata walk-back at %s", (type) => {
		const entries = [
			createMessageEntry(createUserMessage("Start")),
			createTailEntry(type),
			createTailEntry("custom"),
			createMessageEntry(createAssistantMessage("x".repeat(400))),
		];
		expect(findCutPoint(entries, 0, entries.length, 50)).toEqual({
			firstKeptEntryIndex: 2,
			turnStartIndex: 1,
			isSplitTurn: true,
		});
	});

	it.each(["before", "after"] as const)("never cuts at a tool result with a custom message %s it", (order) => {
		const custom = createTailEntry("custom_message", "Context");
		const call = createMessageEntry(createAssistantMessage([toolCall("tc1", "ipython", { code: "print(1)" })]));
		const result = createMessageEntry(toolResult("x".repeat(40_000)));
		const tail = order === "before" ? [custom, call, result] : [call, result, custom];
		const entries = [createMessageEntry(createUserMessage("Start")), ...tail];
		const cut = findCutPoint(entries, 0, entries.length, 1000);
		expect(cut.firstKeptEntryIndex).toBe(order === "before" ? 2 : 3);
		expect(entries[cut.firstKeptEntryIndex]).toBe(order === "before" ? call : custom);
	});

	it("does not count harness digests, which the next context drops", () => {
		const tail = createContextTail("custom_message");
		const digests = Array.from({ length: 4 }, createDigestEntry);
		const lastThree = tail.slice(-3);
		tail.splice(-1, 0, ...digests);
		const entries = [createMessageEntry(createUserMessage("Start")), ...tail];
		const cut = findCutPoint(entries, 0, entries.length, 250);
		const kept = entries.slice(cut.firstKeptEntryIndex).filter((entry) => !digests.includes(entry));
		expect(kept).toEqual(lastThree);
	});

	it("does not count plain custom extension state", () => {
		const entries: SessionEntry[] = [
			createMessageEntry(createUserMessage("Start")),
			createMessageEntry(createAssistantMessage("x".repeat(400))),
			createMessageEntry(createUserMessage("Next")),
			createMessageEntry(createAssistantMessage("Short")),
		];
		const before = findCutPoint(entries, 0, entries.length, 50);
		entries.push(createTailEntry("custom", "x".repeat(40_000)));
		expect(findCutPoint(entries, 0, entries.length, 50)).toEqual(before);
		expect(before.firstKeptEntryIndex).toBe(1);
	});

	it("bounds repeated compactions over custom_message tails", () => {
		const entries: SessionEntry[] = [createMessageEntry(createUserMessage("Start"))];
		const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 250 };
		let previousCompactionIndex = -1;
		for (let round = 0; round < 3; round++) {
			entries.push(...createContextTail("custom_message"));
			const preparation = prepareCompaction(entries, settings);
			expect(preparation).toBeDefined();
			const firstKept = entries.findIndex((entry) => entry.id === preparation!.firstKeptEntryId);
			expect(firstKept).toBeGreaterThan(previousCompactionIndex);
			expect(entries.length - firstKept).toBe(3);
			previousCompactionIndex = entries.length;
			entries.push(createCompactionEntry("Summary", preparation!.firstKeptEntryId));
		}
	});
});

describe("prepareCompaction with small sessions", () => {
	it("returns undefined when everything fits in the keep-recent window", () => {
		// Session well under keepRecentTokens (20k default): nothing to summarize,
		// so compaction should be skipped instead of summarizing an empty conversation
		const entries: SessionEntry[] = [
			createMessageEntry(createUserMessage("hello")),
			createMessageEntry(createAssistantMessage("hi there", createMockUsage(5000, 1000))),
			createMessageEntry(createUserMessage("how are you")),
			createMessageEntry(createAssistantMessage("great", createMockUsage(8000, 2000))),
		];

		const preparation = prepareCompaction(entries, DEFAULT_COMPACTION_SETTINGS);
		expect(preparation).toBeUndefined();
	});
});

describe("prepareCompaction with previous compaction", () => {
	it("should preserve kept messages across repeated compactions when they still fit", () => {
		const u1 = createMessageEntry(createUserMessage("user msg 1 (summarized by compaction1)"));
		const a1 = createMessageEntry(createAssistantMessage("assistant msg 1"));
		const u2 = createMessageEntry(createUserMessage("user msg 2 - kept by compaction1"));
		const a2 = createMessageEntry(createAssistantMessage("assistant msg 2"));
		const u3 = createMessageEntry(createUserMessage("user msg 3 - kept by compaction1"));
		const a3 = createMessageEntry(createAssistantMessage("assistant msg 3", createMockUsage(5000, 1000)));
		const compaction1 = createCompactionEntry("First summary", u2.id);
		const u4 = createMessageEntry(createUserMessage("user msg 4 (new after compaction1)"));
		const a4 = createMessageEntry(createAssistantMessage("assistant msg 4", createMockUsage(8000, 2000)));

		const pathEntries = [u1, a1, u2, a2, u3, a3, compaction1, u4, a4];
		const contextBefore = buildSessionContext(pathEntries);
		const preparation = prepareCompaction(pathEntries, DEFAULT_COMPACTION_SETTINGS);

		expect(preparation).toBeDefined();
		expect(preparation!.firstKeptEntryId).toBe(u2.id);
		expect(preparation!.previousSummary).toBe("First summary");
		expect(extractText(preparation!.messagesToSummarize)).not.toContain("First summary");
		expect(preparation!.tokensBefore).toBe(estimateContextTokens(contextBefore.messages).tokens);

		const compaction2: CompactionEntry = {
			type: "compaction",
			id: "compaction2-id",
			parentId: a4.id,
			timestamp: new Date().toISOString(),
			summary: "Second summary",
			firstKeptEntryId: preparation!.firstKeptEntryId,
			tokensBefore: preparation!.tokensBefore,
		};
		const contextAfter = buildSessionContext([...pathEntries, compaction2]);
		const contextAfterText = extractText(contextAfter.messages);

		expect(contextAfterText).toContain("user msg 2 - kept by compaction1");
		expect(contextAfterText).toContain("user msg 3 - kept by compaction1");
	});

	it("should re-summarize previously kept messages when the recent window moves past them", () => {
		const u1 = createMessageEntry(createUserMessage("user msg 1 (summarized by compaction1)".repeat(4)));
		const a1 = createMessageEntry(createAssistantMessage("assistant msg 1".repeat(4)));
		const u2 = createMessageEntry(createUserMessage("user msg 2 - kept by compaction1 ".repeat(12)));
		const a2 = createMessageEntry(createAssistantMessage("assistant msg 2 ".repeat(12)));
		const u3 = createMessageEntry(createUserMessage("user msg 3 - kept by compaction1 ".repeat(12)));
		const a3 = createMessageEntry(createAssistantMessage("assistant msg 3 ".repeat(12), createMockUsage(5000, 1000)));
		const compaction1 = createCompactionEntry("First summary", u2.id);
		const u4 = createMessageEntry(createUserMessage("user msg 4 (new after compaction1) ".repeat(12)));
		const a4 = createMessageEntry(createAssistantMessage("assistant msg 4 ".repeat(12), createMockUsage(8000, 2000)));

		const settings: CompactionSettings = {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 100,
		};
		const preparation = prepareCompaction([u1, a1, u2, a2, u3, a3, compaction1, u4, a4], settings);

		expect(preparation).toBeDefined();
		const summarizedText = extractText(preparation!.messagesToSummarize);
		expect(summarizedText).toContain("user msg 2 - kept by compaction1");
		expect(summarizedText).toContain("user msg 3 - kept by compaction1");
		expect(summarizedText).not.toContain("First summary");
		expect(preparation!.previousSummary).toBe("First summary");
	});
});

describe("prepareCompaction recency anchor", () => {
	// A long user message crosses the tiny keep-recent budget, so the cut
	// lands on it: a deterministic user-message cut with no split turn.
	const longUserText = `user tail ${"x".repeat(400)}`;
	const anchoredPreparation = (previousSummary: string, tailTexts: string[]) => {
		const u2 = createMessageEntry(createUserMessage("user msg 2"));
		const entries = [
			createMessageEntry(createUserMessage("user msg 1")),
			createMessageEntry(createAssistantMessage("assistant msg 1", createMockUsage(5000, 1000))),
			u2,
			createMessageEntry(createAssistantMessage("assistant msg 2", createMockUsage(6000, 2000))),
			createCompactionEntry(previousSummary, u2.id),
			createMessageEntry(createUserMessage(longUserText)),
			...tailTexts.map((text) => createMessageEntry(createAssistantMessage(text, createMockUsage(7000, 3000)))),
		];
		return prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 10 });
	};

	it.each([
		{
			name: "anchors to the newest kept-tail assistant text, skipping empty ones",
			previousSummary: "First summary",
			tailTexts: ["", "older kept text", "newest kept text"],
			anchor: "newest kept text",
			keptSummary: "First summary",
		},
		{
			name: "drops the previous summary entirely when it contained only file blocks",
			previousSummary: "<read-files>\nold/a.ts\n</read-files>\n\n<modified-files>\nold/b.ts\n</modified-files>",
			tailTexts: [],
			anchor: undefined,
			keptSummary: undefined,
		},
	])("$name", ({ previousSummary, tailTexts, anchor, keptSummary }) => {
		const preparation = anchoredPreparation(previousSummary, tailTexts);
		expect(preparation).toBeDefined();
		expect(preparation!.recentStateAnchor).toBe(anchor);
		expect(preparation!.previousSummary).toBe(keptSummary);
	});
	it("sizes the history request estimate with the recency anchor", () => {
		const preparation = anchoredPreparation("First summary", ["newest kept text"]);
		expect(estimateSummaryRequestTokens(preparation!)).toBeGreaterThan(
			estimateSummaryRequestTokens({ ...preparation!, recentStateAnchor: undefined }),
		);
	});
	it.each([undefined, "Previous summary"])(
		"TM-38 keeps defaults out of split-turn prefix (%s)",
		async (previousSummary) => {
			const preparation = { ...anchoredPreparation("Previous summary", ["newest kept text"])!, previousSummary };
			completeSimpleMock.mockReset().mockResolvedValue(fauxAssistantMessage("Test summary"));
			const model = { provider: "faux", id: "faux-1" } as unknown as Model<string>;
			await compact(
				{ ...preparation!, isSplitTurn: true, turnPrefixMessages: [createUserMessage("Prefix")] },
				model,
				"test-key",
				undefined,
				"Default emphasis",
			);
			const prompts = completeSimpleMock.mock.calls.map((call) => JSON.stringify(call[1]));
			expect(prompts).toHaveLength(2);
			expect(prompts[0]).toContain("Default emphasis");
			expect(prompts[1]).toContain("Prefix");
			expect(prompts[1]).not.toContain("Default emphasis");
		},
	);
	it("sizes the window from the exact wire bodies compact() issues", async () => {
		const preparation = anchoredPreparation("First summary", ["newest kept text"]);
		completeSimpleMock.mockReset().mockResolvedValue(fauxAssistantMessage("Test summary"));
		const model = { provider: "faux", id: "faux-1" } as unknown as Model<string>;
		await compact(preparation!, model, "test-key");
		const calls = completeSimpleMock.mock.calls.filter(
			(call) => (call[1] as { systemPrompt?: string }).systemPrompt === SUMMARIZATION_SYSTEM_PROMPT,
		);
		expect(calls.length).toBeGreaterThan(0);
		const required = estimateSummaryRequestTokens(preparation!);
		for (const call of calls) {
			const text = (call[1] as unknown as { messages: { content: { text: string }[] }[] }).messages[0].content[0]
				.text;
			const { maxTokens = 0 } = call[2] as { maxTokens?: number };
			expect(required).toBeGreaterThanOrEqual(
				Math.ceil(SUMMARIZATION_SYSTEM_PROMPT.length / 4) + Math.ceil(text.length / 4) + maxTokens,
			);
		}
	});
});

describe("compaction summary input", () => {
	const model = { provider: "faux", id: "faux-1" } as unknown as Model<string>;
	const privateText = "synthetic reasoning marker";

	it.each([
		["history", false],
		["split-turn prefix", true],
	])("omits thinking from the %s request without changing session messages", async (_name, isSplitTurn) => {
		const history = createMessageEntry(createUserMessage("Earlier request"));
		const user = createMessageEntry(createUserMessage("[Assistant thinking]: visible quotation"));
		const thinkingOnly = createMessageEntry(
			createAssistantMessage([{ type: "thinking", thinking: "", redacted: true, thinkingSignature: privateText }]),
		);
		const assistant = createMessageEntry(
			createAssistantMessage([
				{ type: "text", text: "Before the tool" },
				{ type: "thinking", thinking: privateText, thinkingSignature: "test-signature" },
				toolCall("tc1", "ipython", { code: "print(1)" }),
				{ type: "text", text: "After the tool" },
			]),
		);
		const result = createMessageEntry(toolResult("1"));
		const keptAssistant = createAssistantMessage([{ type: "thinking", thinking: "Retained reasoning" }]);
		const kept = createMessageEntry(keptAssistant);
		const entries = [history, user, thinkingOnly, assistant, result, kept];
		const before = structuredClone(entries);
		const mixedMessages = [user.message, thinkingOnly.message, assistant.message, result.message];
		const conversations: string[] = [];
		completeSimpleMock.mockReset().mockImplementation(async (_model: Model<string>, context: Context) => {
			const prompt = JSON.stringify(context.messages);
			const message = context.messages[0];
			if (message?.role !== "user" || typeof message.content === "string" || message.content[0]?.type !== "text") {
				throw new Error("Expected a summary prompt");
			}
			conversations.push(message.content[0].text.split("\n</conversation>")[0]);
			if (prompt.includes(privateText)) {
				return {
					...fauxAssistantMessage("", { stopReason: "error", errorMessage: "Synthetic refusal of thinking text" }),
					diagnostics: [{ type: "provider_stream_failure", timestamp: Date.now(), details: { kind: "refusal" } }],
				};
			}
			return fauxAssistantMessage("Test summary");
		});

		const compaction = await compact(
			{
				isSplitTurn,
				firstKeptEntryId: kept.id,
				messagesToSummarize: isSplitTurn ? [history.message] : mixedMessages,
				turnPrefixMessages: isSplitTurn ? mixedMessages : [],
				tokensBefore: 10000,
				fileOps: createFileOps(),
				settings: DEFAULT_COMPACTION_SETTINGS,
			},
			model,
			"test-key",
		);

		const mixedConversation =
			"<conversation>\n[User]: [Assistant thinking]: visible quotation\n\n" +
			"[Assistant]: Before the tool\nAfter the tool\n\n" +
			'[Assistant tool calls]: #1 ipython(code="print(1)")\n\n' +
			"[Tool result (ipython) #1]: 1";
		const expected = isSplitTurn
			? ["<conversation>\n[User]: Earlier request", mixedConversation]
			: [mixedConversation];
		expect(conversations.sort()).toEqual(expected.sort());
		expect(compaction.firstKeptEntryId).toBe(kept.id);
		expect(entries).toEqual(before);
		const nextEntries = [...entries, createCompactionEntry(compaction.summary, compaction.firstKeptEntryId)];
		expect(convertToLlm(buildSessionContext(nextEntries).messages).at(-1)).toEqual(before[5].message);
	});

	it.each([
		["history", false],
		["split-turn prefix", true],
	])("does not budget for thinking in the %s request", (_name, isSplitTurn) => {
		const settings = DEFAULT_COMPACTION_SETTINGS;
		const preparation = {
			isSplitTurn,
			firstKeptEntryId: "kept",
			tokensBefore: 10000,
			fileOps: createFileOps(),
			settings,
		};
		const estimate = (message: AssistantMessage) =>
			estimateSummaryRequestTokens({
				...preparation,
				messagesToSummarize: isSplitTurn ? [] : [message],
				turnPrefixMessages: isSplitTurn ? [message] : [],
			});
		const visible = createAssistantMessage("Visible text");
		const withThinking = createAssistantMessage([
			{ type: "thinking", thinking: "x".repeat(40_000) },
			...visible.content,
		]);
		expect(estimate(withThinking)).toBe(estimate(visible));
	});
});

// ============================================================================
// Integration tests with real session data
// ============================================================================

describe("Large session fixture", () => {
	it("should parse the large session", () => {
		const entries = loadLargeSessionEntries();
		expect(entries.length).toBeGreaterThan(100);

		const messageCount = entries.filter((e) => e.type === "message").length;
		expect(messageCount).toBeGreaterThan(100);
	});

	it("should find cut point in large session", () => {
		const entries = loadLargeSessionEntries();
		const result = findCutPoint(entries, 0, entries.length, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens);

		// Cut point should be at a message entry (user or assistant)
		expect(entries[result.firstKeptEntryIndex].type).toBe("message");
		const role = (entries[result.firstKeptEntryIndex] as SessionMessageEntry).message.role;
		expect(role === "user" || role === "assistant").toBe(true);
	});

	it("should load session correctly", () => {
		const entries = loadLargeSessionEntries();
		const loaded = buildSessionContext(entries);

		expect(loaded.messages.length).toBeGreaterThan(100);
		expect(loaded.model).not.toBeNull();
	});
});

// ============================================================================
// LLM integration tests (skipped without API key)
// ============================================================================
// ============================================================================
// Conversation serialization (merged from compaction-serialization.test.ts)
// ============================================================================

function toolResult(text: string, toolName = "ipython", isError = false, toolCallId = "tc1"): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: Date.now(),
	};
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

describe("serializeConversation", () => {
	it("preserves thinking for callers outside native compaction", () => {
		const assistant = createAssistantMessage([
			{ type: "thinking", thinking: "Original reasoning" },
			{ type: "text", text: "Visible text" },
		]);
		expect(serializeConversation([assistant])).toBe(
			"[Assistant thinking]: Original reasoning\n\n[Assistant]: Visible text",
		);
	});

	it("truncates long tool results keeping head and tail within the summary budget", () => {
		const head = "A".repeat(1431);
		const tail = "T".repeat(500);
		const result = serializeConversation([toolResult(head + "B".repeat(3069) + tail)]);

		expect(result).toContain("[Tool result (ipython)]:");
		expect(result).toContain(head);
		expect(result).toContain(tail);
		expect(result).toContain("[... 3069 characters truncated; first 1431 and last 500 kept ...]");
		expect(result).not.toContain("B".repeat(10));
		expect(result.length).toBeLessThanOrEqual("[Tool result (ipython)]: ".length + 2000);
	});

	it.each([
		["labels short success results with the tool name", "bash", false, "[Tool result (bash)]"],
		["labels short error results as failed", "edit", true, "[Tool result (edit, error)]"],
	])("%s", (_label, toolName, isError, label) => {
		const shortContent = "x".repeat(1500);
		expect(serializeConversation([toolResult(shortContent, toolName, isError)])).toBe(`${label}: ${shortContent}`);
	});

	it.each([
		[
			"pairs repeated same-name tool calls with their results by index",
			[toolCall("c1", "ipython", { code: "a" }), toolCall("c2", "ipython", { code: "b" })],
			[toolResult("first output", "ipython", false, "c1"), toolResult("second output", "ipython", true, "c2")],
			'[Assistant tool calls]: #1 ipython(code="a"); #2 ipython(code="b")\n\n' +
				"[Tool result (ipython) #1]: first output\n\n" +
				"[Tool result (ipython, error) #2]: second output",
		],
		[
			"falls back to the name-only label when the result's call was not serialized",
			[toolCall("c1", "bash", { command: "ls" })],
			[toolResult("orphan output", "ipython", false, "tc-orphan")],
			'[Assistant tool calls]: #1 bash(command="ls")\n\n[Tool result (ipython)]: orphan output',
		],
	])("%s", (_label, calls, results, expected) => {
		expect(serializeConversation([createAssistantMessage(calls), ...results])).toBe(expected);
	});

	it("does not truncate user or assistant messages", () => {
		const longText = "y".repeat(5000);
		const result = serializeConversation([
			{ role: "user", content: [{ type: "text", text: longText }], timestamp: Date.now() },
			createAssistantMessage(longText),
		]);

		expect(result).not.toContain("truncated");
		expect(result).toContain(longText);
	});
});
