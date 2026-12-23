import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it, vi } from "vitest";
import { processResponsesStream } from "../src/api/openai-responses-shared.ts";
import type { AssistantMessage, AssistantMessageEvent, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";

const model: Model<"openai-responses"> = {
	id: "gpt-5-mini",
	name: "GPT-5 Mini",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

function createOutput(model: Model<"openai-responses">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

const fullArgumentsJson = '{"path":"README.md","content":"updated"}';

/** `deltas`, the `arguments.done` text and the finished item's text are separate, as on the wire. */
async function* createFunctionCallEvents({
	deltas = [fullArgumentsJson.slice(0, 18), fullArgumentsJson.slice(18)],
	done,
	item,
}: {
	deltas?: string[];
	done: string | undefined;
	item: string;
}): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		item: {
			type: "function_call",
			id: "fc_test",
			call_id: "call_test",
			name: "edit",
			arguments: "",
		},
	} as ResponseStreamEvent;
	for (const delta of deltas) {
		yield { type: "response.function_call_arguments.delta", delta } as ResponseStreamEvent;
	}
	yield {
		type: "response.function_call_arguments.done",
		arguments: done,
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		item: {
			type: "function_call",
			id: "fc_test",
			call_id: "call_test",
			name: "edit",
			arguments: item,
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 5,
		response: { id: "resp_test", status: "completed" },
	} as ResponseStreamEvent;
}

describe("openai responses partialJson cleanup", () => {
	it("removes partialJson from persisted tool-call blocks at output_item.done", async () => {
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const pushSpy = vi.spyOn(stream, "push");
		const argumentsJson = '{"path":"README.md","content":"updated"}';

		await processResponsesStream(
			createFunctionCallEvents({ done: argumentsJson, item: argumentsJson }),
			output,
			stream,
			model,
		);

		expect(output.content).toHaveLength(1);
		const persistedToolCall = output.content[0];
		expect(persistedToolCall?.type).toBe("toolCall");
		if (!persistedToolCall || persistedToolCall.type !== "toolCall") {
			throw new Error("Expected toolCall block");
		}
		expect(persistedToolCall.arguments).toEqual({ path: "README.md", content: "updated" });
		expect("partialJson" in persistedToolCall).toBe(false);

		const emittedEvents = pushSpy.mock.calls.map(([event]) => event as AssistantMessageEvent);
		const toolCallEnd = emittedEvents.find((event) => event.type === "toolcall_end");
		expect(toolCallEnd).toBeDefined();
		if (!toolCallEnd || toolCallEnd.type !== "toolcall_end") {
			throw new Error("Expected toolcall_end event");
		}
		expect(toolCallEnd.toolCall).toBe(persistedToolCall);
		expect("partialJson" in toolCallEnd.toolCall).toBe(false);
	});

	// #10897
	it("marks malformed final arguments instead of keeping the parsed prefix", async () => {
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const argumentsJson = '{"path":"README.md","content":"updated","mode":.5}';

		await processResponsesStream(
			createFunctionCallEvents({ done: argumentsJson, item: argumentsJson }),
			output,
			stream,
			model,
		);

		const toolCall = output.content[0];
		if (!toolCall || toolCall.type !== "toolCall") throw new Error("Expected toolCall block");
		expect(toolCall.arguments).toEqual({});
		expect(toolCall.argumentsError?.endsWith(`Received arguments:\n${argumentsJson}`)).toBe(true);
	});

	const fullArguments = { path: "README.md", content: "updated" };
	const otherJson = '{"path":"other.md"}';
	const malformedJson = '{"path":"README.md","content":"updated","mode":.5}';
	const blank = " \t\n";

	it.each([
		{ when: "both completion events are empty", done: "", item: "", expected: fullArguments },
		{ when: "both completion events are whitespace", done: blank, item: blank, expected: fullArguments },
		{ when: "arguments.done has no arguments field", done: undefined, item: blank, expected: fullArguments },
		{ when: "only the finished item is blank", done: fullArgumentsJson, item: blank, expected: fullArguments },
		{ when: "arguments.done differs", done: otherJson, item: "", expected: { path: "other.md" } },
		{ when: "the finished item differs", done: "", item: otherJson, expected: { path: "other.md" } },
		{ when: "arguments.done is an empty object", done: "{}", item: "", expected: {} },
		{ when: "the finished item is malformed", done: "", item: malformedJson, expected: {}, error: malformedJson },
		{
			when: "streamed text is malformed and both completion events are blank",
			deltas: [malformedJson],
			done: "",
			item: blank,
			expected: {},
			error: malformedJson,
		},
		{ when: "nothing was streamed and both events are empty", deltas: [], done: "", item: "", expected: {} },
		{ when: "nothing was streamed and both events are blank", deltas: [], done: blank, item: blank, expected: {} },
	])("given a function call, when $when, then it ends with the expected arguments", async (testCase) => {
		const output = createOutput(model);
		const stream = new AssistantMessageEventStream();
		const pushSpy = vi.spyOn(stream, "push");

		await processResponsesStream(createFunctionCallEvents(testCase), output, stream, model);

		const toolCall = output.content[0];
		if (!toolCall || toolCall.type !== "toolCall") throw new Error("Expected toolCall block");
		const toolCallEnd = pushSpy.mock.calls.map(([event]) => event).find((event) => event.type === "toolcall_end");
		if (toolCallEnd?.type !== "toolcall_end") throw new Error("Expected toolcall_end event");
		expect(toolCall.arguments).toEqual(testCase.expected);
		expect(toolCallEnd.toolCall.arguments).toEqual(testCase.expected);
		if (testCase.error === undefined) expect(toolCall.argumentsError).toBeUndefined();
		else expect(toolCall.argumentsError?.endsWith(`Received arguments:\n${testCase.error}`)).toBe(true);
	});
});
