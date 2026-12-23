import type Anthropic from "@anthropic-ai/sdk";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { streamAnthropic } from "../src/providers/anthropic.js";
import type { Context, Tool, ToolCall } from "../src/types.js";
import { validateToolArguments } from "../src/utils/validation.js";
import { getFixtureModel } from "./fixture-models.js";

const malformedToolArguments = [
	'{"action":"apply","actions":[{"kind":"seek","time":.5}]}',
	'{"kind":"seek","clipId":"clip-fl',
	"[1,2]",
];
const repairedToolArguments = String.raw`{"kind":"seek","note":"\url"}`;
const optionalArgumentsTool: Tool = {
	name: "work",
	description: "Work",
	parameters: Type.Object({ kind: Type.Optional(Type.String()), note: Type.Optional(Type.String()) }),
};

function createSseResponse(events: Array<{ event: string; data: string }>): Response {
	const body = events.map(({ event, data }) => `event: ${event}\ndata: ${data}\n`).join("\n");
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

const minimalAnthropicEvents = [
	{
		event: "message_start",
		data: JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_test",
				usage: {
					input_tokens: 12,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			},
		}),
	},
	{
		event: "content_block_start",
		data: JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		}),
	},
	{
		event: "content_block_delta",
		data: JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "Hello" },
		}),
	},
	{
		event: "content_block_stop",
		data: JSON.stringify({ type: "content_block_stop", index: 0 }),
	},
	{
		event: "message_delta",
		data: JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: {
				input_tokens: 12,
				output_tokens: 5,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
		}),
	},
	{
		event: "message_stop",
		data: JSON.stringify({ type: "message_stop" }),
	},
];

function createFakeAnthropicClient(response: Response): Anthropic {
	return {
		messages: {
			create: () => ({
				asResponse: async () => response,
			}),
		},
	} as unknown as Anthropic;
}

type CacheCreation = { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number };

function createCacheUsageEvents(
	cacheCreation: CacheCreation,
	deltaCacheCreation?: CacheCreation,
): Array<{ event: string; data: string }> {
	const tokens = (c: CacheCreation) => c.ephemeral_5m_input_tokens + c.ephemeral_1h_input_tokens;
	return [
		{
			event: "message_start",
			data: JSON.stringify({
				type: "message_start",
				message: {
					id: "msg_cache_test",
					usage: {
						input_tokens: 12,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: tokens(cacheCreation),
						cache_creation: cacheCreation,
					},
				},
			}),
		},
		{
			event: "message_delta",
			data: JSON.stringify({
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: {
					input_tokens: 12,
					output_tokens: 5,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: tokens(deltaCacheCreation ?? cacheCreation),
					...(deltaCacheCreation ? { cache_creation: deltaCacheCreation } : {}),
				},
			}),
		},
		{ event: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
	];
}

describe("Anthropic raw SSE parsing", () => {
	it("#408: reports a safeguard block in an api_error frame as safety, not a server error", async () => {
		const message = "API Error: Opus 5.6's safeguards flagged this session (https://www.anthropic.com/legal/aup).";
		const data = JSON.stringify({ type: "error", error: { type: "api_error", message } });
		const result = await streamAnthropic(
			getFixtureModel<"anthropic-messages">("anthropic", "claude-haiku-4-5"),
			{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
			{ client: createFakeAnthropicClient(createSseResponse([{ event: "error", data }])) },
		).result();
		expect(result.stopReason).toBe("error");
		expect(result.diagnostics?.[0]).toMatchObject({ details: { kind: "safety", providerErrorType: "api_error" } });
		expect(result.errorMessage).toContain(message);
		expect(result.errorMessage).not.toContain("Provider server error");
	});

	it.each([
		{ stopReason: "refusal", explanation: "Declined: policy text.", errorType: "api_error", kind: "refusal" },
		{ stopReason: "refusal", explanation: "Declined: policy text.", errorType: "overloaded_error", kind: "refusal" },
		{ stopReason: "sensitive", errorType: "api_error", kind: "safety" },
		{ errorType: "overloaded_error", kind: "overloaded" },
	])("#412: stop reason $stopReason then $errorType frame is $kind", async (row) => {
		const stopDetails = row.explanation
			? { type: "refusal", category: null, explanation: row.explanation }
			: undefined;
		const delta = {
			type: "message_delta",
			delta: { stop_reason: row.stopReason, stop_details: stopDetails },
			usage: { output_tokens: 5 },
		};
		const error = { type: "error", error: { type: row.errorType, message: "rewritten by proxy" } };
		const response = createSseResponse([
			minimalAnthropicEvents[0],
			...(row.stopReason ? [{ event: "message_delta", data: JSON.stringify(delta) }] : []),
			{ event: "error", data: JSON.stringify(error) },
		]);
		const result = await streamAnthropic(
			getFixtureModel<"anthropic-messages">("anthropic", "claude-haiku-4-5"),
			{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
			{ client: createFakeAnthropicClient(response) },
		).result();
		expect(result.stopReason).toBe("error");
		expect(result.diagnostics?.[0]).toMatchObject({ details: { kind: row.kind } });
		expect(result.usage.output).toBe(row.stopReason ? 5 : 0);
		expect(result.errorMessage).toContain(row.explanation ?? "");
	});

	it.each([
		{ cancel: "rejects", settle: () => Promise.reject(new Error("cancel failed")) },
		{ cancel: "never settles", settle: () => new Promise<void>(() => {}) },
	])("#412: cancels a body left open after a refusal when cancel $cancel", async ({ settle }) => {
		let cancelled = false;
		const delta = { type: "message_delta", delta: { stop_reason: "refusal" }, usage: {} };
		const events = [minimalAnthropicEvents[0], { event: "message_delta", data: JSON.stringify(delta) }];
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const text = events.map(({ event, data }) => `event: ${event}\ndata: ${data}\n\n`).join("");
				controller.enqueue(new TextEncoder().encode(text));
			},
			cancel() {
				cancelled = true;
				return settle();
			},
		});
		const result = await streamAnthropic(
			getFixtureModel<"anthropic-messages">("anthropic", "claude-haiku-4-5"),
			{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
			{ client: createFakeAnthropicClient(new Response(body)) },
		).result();
		expect(cancelled).toBe(true);
		expect(result.diagnostics?.[0]).toMatchObject({ details: { kind: "refusal" } });
	});

	it.each([...malformedToolArguments, repairedToolArguments])(
		"finalizes tool arguments %s (pi #10897)",
		async (raw) => {
			const events = [
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "tool_use", id: "tool-1", name: "work", input: {} },
				},
				{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: raw } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
			];
			const response = createSseResponse([
				minimalAnthropicEvents[0],
				...events.map((event) => ({ event: event.type, data: JSON.stringify(event) })),
				minimalAnthropicEvents[5],
			]);
			const stream = streamAnthropic(
				getFixtureModel<"anthropic-messages">("anthropic", "claude-haiku-4-5"),
				{ messages: [{ role: "user", content: "Work", timestamp: 1 }], tools: [optionalArgumentsTool] },
				{ client: createFakeAnthropicClient(response) },
			);
			const result = await stream.result();
			expect(result.stopReason).toBe("toolUse");
			const call = result.content[0];
			if (call?.type !== "toolCall") throw new Error("Expected toolCall");
			expect(call).not.toHaveProperty("partialJson");
			if (raw === repairedToolArguments) {
				expect(call.arguments).toEqual({ kind: "seek", note: "\\url" });
				expect(call.argumentsError).toBeUndefined();
			} else {
				expect(call.arguments).toEqual({});
				expect(call.argumentsError).toEqual(expect.stringContaining(`\n\nReceived arguments:\n${raw}`));
				expect(call.argumentsError?.endsWith(raw)).toBe(true);
				expect(() => validateToolArguments(optionalArgumentsTool, call)).toThrow(
					'Invalid arguments for tool "work"',
				);
			}
		},
	);
	it.each([
		{
			name: "five-minute writes",
			cacheRetention: "short" as const,
			cacheCreation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 },
			expectedCacheWriteCost: 0.00125,
		},
		{
			name: "one-hour writes",
			cacheRetention: "long" as const,
			cacheCreation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 },
			expectedCacheWriteCost: 0.002,
		},
		{
			name: "mixed TTL writes",
			cacheRetention: "long" as const,
			cacheCreation: { ephemeral_5m_input_tokens: 250, ephemeral_1h_input_tokens: 750 },
			expectedCacheWriteCost: 0.0018125,
		},
	])("prices $name from the reported Anthropic usage breakdown", async (testCase) => {
		const model = getFixtureModel<"anthropic-messages">("anthropic", "claude-haiku-4-5");
		const response = createSseResponse(createCacheUsageEvents(testCase.cacheCreation));
		const result = await streamAnthropic(
			model,
			{ messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }] },
			{
				client: createFakeAnthropicClient(response),
				cacheRetention: testCase.cacheRetention,
			},
		).result();

		expect(result.usage.cacheWrite).toBe(1000);
		expect(result.usage.cost.cacheWrite).toBeCloseTo(testCase.expectedCacheWriteCost);
	});

	it("reprices cache writes from a message_delta usage breakdown", async () => {
		const model = getFixtureModel<"anthropic-messages">("anthropic", "claude-haiku-4-5");
		const response = createSseResponse(
			createCacheUsageEvents(
				{ ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 },
				{ ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 2000 },
			),
		);
		const result = await streamAnthropic(
			model,
			{ messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }] },
			{ client: createFakeAnthropicClient(response), cacheRetention: "long" },
		).result();

		expect(result.usage.cacheWrite).toBe(2000);
		// 2000 one-hour tokens at 2x input cost, not the stale 1.25x rate from message_start.
		expect(result.usage.cost.cacheWrite).toBeCloseTo(0.004, 6);
	});
	it("preserves configured cache write pricing for non-Anthropic models", async () => {
		const model = getFixtureModel<"anthropic-messages">("minimax", "MiniMax-M2.7-highspeed");
		const response = createSseResponse(
			createCacheUsageEvents({ ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 }),
		);
		const result = await streamAnthropic(
			model,
			{ messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }] },
			{ client: createFakeAnthropicClient(response) },
		).result();

		expect(result.usage.cacheWrite).toBe(1000);
		expect(result.usage.cost.cacheWrite).toBeCloseTo((1000 * model.cost.cacheWrite) / 1_000_000);
	});

	it("repairs malformed SSE JSON and malformed streamed tool JSON", async () => {
		const model = getFixtureModel<"anthropic-messages">("anthropic", "claude-haiku-4-5");
		const context: Context = {
			messages: [{ role: "user", content: "Use the edit tool.", timestamp: Date.now() }],
			tools: [
				{
					name: "edit",
					description: "Edit a file.",
					parameters: Type.Object({
						path: Type.String(),
						text: Type.String(),
					}),
				},
			],
		};

		const malformedToolJsonDelta = String.raw`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"A\H\",\"text\":\"col1	col2\"}"}}`;

		const response = createSseResponse([
			{
				event: "message_start",
				data: JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_test",
						usage: {
							input_tokens: 12,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					},
				}),
			},
			{
				event: "content_block_start",
				data: JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "tool_use",
						id: "toolu_test",
						name: "edit",
						input: {},
					},
				}),
			},
			{ event: "content_block_delta", data: malformedToolJsonDelta },
			{
				event: "content_block_stop",
				data: JSON.stringify({ type: "content_block_stop", index: 0 }),
			},
			{
				event: "message_delta",
				data: JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "tool_use" },
					usage: {
						input_tokens: 12,
						output_tokens: 5,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				}),
			},
			{
				event: "message_stop",
				data: JSON.stringify({ type: "message_stop" }),
			},
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("toolUse");
		expect(result.errorMessage).toBeUndefined();

		const toolCall = result.content.find((block): block is ToolCall => block.type === "toolCall");
		expect(toolCall).toBeDefined();
		expect(toolCall?.arguments).toEqual({
			path: "A\\H",
			text: "col1\tcol2",
		});
	});

	it("ignores unknown SSE events after message_stop", async () => {
		const model = getFixtureModel<"anthropic-messages">("anthropic", "claude-haiku-4-5");
		const context: Context = {
			messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
		};
		const response = createSseResponse([
			...minimalAnthropicEvents,
			{ event: "done", data: "[DONE]" },
			{ event: "proxy.stats", data: "not json" },
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
	});
});
