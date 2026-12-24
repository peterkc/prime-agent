import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";
import { deferred } from "./input-controller-host.ts";

const previousText = "Older context to be summarized";
const summary = "Synthetic saved summary";
const toolResult = { content: [{ type: "text" as const, text: "tool result" }], details: {} };
const toolCall = fauxAssistantMessage([fauxToolCall("request_compaction", {})], { stopReason: "toolUse" });
const invalidInstructions = "compact.run instructions must be a string when provided";
const summaryFailure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "Fixture summary refused" });

function prompt(harness: Harness, text: string) {
	// Fill the retention window with the live turn so compaction summarizes only the history.
	return harness.session.prompt(`${text} ${"context ".repeat(80)}`);
}

function compactions(harness: Harness) {
	return harness.sessionManager.getBranch().filter((entry) => entry.type === "compaction");
}

function requestTool(execute: AgentTool["execute"]): AgentTool {
	return {
		name: "request_compaction",
		label: "Request compaction",
		description: "Exercises compaction while the tool batch is running",
		parameters: Type.Object({}),
		execute,
	};
}

describe("requested compaction", () => {
	const harnesses: Harness[] = [];
	async function setup(options: HarnessOptions = {}) {
		const harness = await createHarness({
			...options,
			settings: {
				compaction: { enabled: false, keepRecentTokens: 100, reserveTokens: 2500 },
				retry: { enabled: false },
				...options.settings,
			},
		});
		harnesses.push(harness);
		return harness;
	}

	function seed(harness: Harness) {
		const timestamp = Date.now() - 1000;
		const model = harness.getModel();
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: previousText }],
			timestamp,
		});
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage("Earlier answer", { timestamp }),
			api: model.api,
			provider: model.provider,
			model: model.id,
		});
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
	}

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it.each(["success", "failure", "refusal"] as const)(
		"continues the same tool run after requested compaction %s with auto compaction off",
		async (outcome) => {
			const pending: boolean[] = [];
			const admitted: boolean[] = [];
			const instructions: (string | undefined)[] = [];
			let summaryPrompt = "";
			let continuation = "";
			let outcomesBeforeContinuation: number | undefined;
			const harness = await setup({
				tools: [
					requestTool(async () => {
						admitted.push(harness.session.requestCompaction("Keep the fixture decision").scheduled);
						pending.push(harness.session.compactionRequested);
						return toolResult;
					}),
				],
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							pending.push(harness.session.compactionRequested);
							instructions.push(event.customInstructions);
							if (outcome === "refusal") return { cancel: true };
						});
					},
				],
			});
			seed(harness);
			harness.setResponses([
				toolCall,
				...(outcome === "refusal"
					? []
					: [
							(context: TranscriptContext) => {
								summaryPrompt = JSON.stringify(context.messages);
								return outcome === "success" ? fauxAssistantMessage(summary) : summaryFailure;
							},
						]),
				(context) => {
					continuation = JSON.stringify(context.messages);
					outcomesBeforeContinuation = harness.eventsOfType("compaction_end").length;
					return fauxAssistantMessage("Done");
				},
			]);
			await prompt(harness, "Work using the tool");

			expect.soft(admitted).toEqual([true]);
			expect.soft(pending).toEqual([true, false]);
			expect.soft(instructions).toEqual(["Keep the fixture decision"]);
			expect.soft(harness.eventsOfType("agent_start")).toHaveLength(1);
			expect.soft(harness.eventsOfType("compaction_start").map(({ reason }) => reason)).toEqual(["threshold"]);
			expect.soft(harness.faux.state.callCount).toBe(outcome === "refusal" ? 2 : 3);
			expect.soft(outcomesBeforeContinuation).toBe(1);
			expect.soft(continuation).toContain("tool result");
			expect.soft(harness.session.getLastAssistantText()).toBe("Done");
			if (outcome === "success") {
				expect.soft(summaryPrompt).toContain("Keep the fixture decision");
				expect.soft(compactions(harness).map((entry) => entry.summary)).toEqual([summary]);
				expect.soft(continuation).not.toContain(previousText);
				expect(continuation).toContain(summary);
			} else {
				expect.soft(compactions(harness)).toEqual([]);
				expect.soft(continuation).toContain(previousText);
				expect(harness.eventsOfType("compaction_end")).toMatchObject([
					outcome === "refusal"
						? { aborted: true }
						: { errorMessage: expect.stringContaining("Fixture summary refused") },
				]);
			}
		},
	);

	it.each(["no queued input", "queued at agent_end"] as const)(
		"preserves native termination after a terminating batch with %s",
		async (queue) => {
			const instructions: (string | undefined)[] = [];
			const admitted: boolean[] = [];
			let refusal: unknown;
			let queuedRequest = "";
			const harness = await setup({
				tools: [
					requestTool(async () => {
						admitted.push(harness.session.requestCompaction("first instructions").scheduled);
						if (queue === "queued at agent_end") {
							try {
								harness.session.requestCompaction(42);
							} catch (error) {
								refusal = error;
							}
						} else admitted.push(harness.session.requestCompaction().scheduled);
						return { ...toolResult, terminate: true };
					}),
				],
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", ({ customInstructions, preparation }) => {
							instructions.push(customInstructions);
							return {
								compaction: {
									summary,
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
								},
							};
						});
					},
				],
			});
			seed(harness);
			if (queue === "queued at agent_end") {
				const unsubscribe = harness.session.subscribe((event) => {
					if (event.type !== "agent_end") return;
					unsubscribe();
					harness.session.agent.steer({ role: "user", content: "Real queued input", timestamp: Date.now() });
				});
			}
			harness.setResponses([
				toolCall,
				(context) => {
					queuedRequest = JSON.stringify(context.messages);
					return fauxAssistantMessage("Queued answer");
				},
			]);
			await prompt(harness, "Terminate from tool result");
			expect.soft(admitted).toEqual(queue === "no queued input" ? [true, true] : [true]);
			expect.soft(instructions).toEqual(queue === "no queued input" ? [undefined] : ["first instructions"]);
			if (queue === "queued at agent_end") expect.soft(refusal).toEqual(new Error(invalidInstructions));
			expect.soft(compactions(harness)).toHaveLength(1);
			expect.soft(harness.faux.state.callCount).toBe(queue === "no queued input" ? 1 : 2);
			if (queue === "no queued input") expect(queuedRequest).toBe("");
			else {
				expect.soft(queuedRequest).toContain(summary);
				expect(queuedRequest).toContain("Real queued input");
			}
		},
	);

	it("drops a requested compaction after a provider abort and answers queued input", async () => {
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => ({ cancel: true }));
				},
			],
		});
		seed(harness);
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "agent_end") return;
			unsubscribe();
			harness.session.agent.steer({ role: "user", content: "Queued after provider abort", timestamp: Date.now() });
		});
		let scheduled: boolean | undefined;
		let nextContext = "";
		harness.setResponses([
			() => {
				scheduled = harness.session.requestCompaction("Discard this request").scheduled;
				return fauxAssistantMessage("", { stopReason: "aborted" });
			},
			(context) => {
				nextContext = JSON.stringify(context.messages);
				return fauxAssistantMessage("Queued answer");
			},
		]);
		await prompt(harness, "Start the aborted response");
		expect(scheduled).toBe(true);
		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(compactions(harness)).toEqual([]);
		expect(harness.session.compactionRequested).toBe(false);
		expect(nextContext).toContain("Queued after provider abort");
		expect(harness.session.getLastAssistantText()).toBe("Queued answer");
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("refuses idle, short active and settling sessions without scheduling", async () => {
		let settling: ReturnType<Harness["session"]["requestCompaction"]> | undefined;
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						settling = harness.session.requestCompaction();
					});
				},
			],
		});
		expect(harness.session.requestCompaction()).toEqual({
			scheduled: false,
			reason: "no active turn; compaction can only be requested while a turn is running",
		});
		let refusal: ReturnType<Harness["session"]["requestCompaction"]> | undefined;
		harness.setResponses([
			() => {
				refusal = harness.session.requestCompaction();
				return fauxAssistantMessage("First answer");
			},
		]);
		await harness.session.prompt("First prompt");
		expect.soft(refusal).toEqual({ scheduled: false, reason: "session is too short to compact" });
		expect.soft(settling).toEqual({
			scheduled: false,
			reason: "no active turn; compaction can only be requested while a turn is running",
		});
		expect.soft(harness.session.compactionRequested).toBe(false);
		expect.soft(harness.faux.state.callCount).toBe(1);
		expect(compactions(harness)).toEqual([]);
	});

	it.each(["physical threshold", "routed threshold", "routed with auto off"] as const)(
		"takes one request before the next model call: %s",
		async (selection) => {
			const instructions: (string | undefined)[] = [];
			const harness = await setup({
				models: [{ id: "faux-1", contextWindow: 5500, maxTokens: 100 }],
				tools: [
					requestTool(async () => {
						harness.session.requestCompaction("One shared compaction");
						if (selection !== "routed with auto off") {
							harness.settingsManager.applyOverrides({
								compaction: { enabled: true, reserveTokens: 2500, keepRecentTokens: 100 },
							});
						}
						if (selection === "routed threshold") await harness.session.steer("Preserve queued steering");
						return { ...toolResult, content: [{ type: "text", text: "large retained result ".repeat(1000) }] };
					}),
				],
				extensionFactories: [
					(pi) => {
						if (selection !== "physical threshold")
							pi.registerVirtualModel({
								provider: "router",
								id: "auto",
								name: "Auto",
								contextWindow: 5500,
								thinkingLevels: ["low"],
								route: (_request, ctx) => ({
									model: ctx.modelRegistry.find("faux", "faux-1")!,
									thinkingLevel: "off",
								}),
							});
						pi.on(
							"session_before_compact",
							({ customInstructions, preparation: { firstKeptEntryId, tokensBefore } }) => {
								instructions.push(customInstructions);
								return { compaction: { summary, firstKeptEntryId, tokensBefore } };
							},
						);
					},
				],
			});
			if (selection !== "physical threshold") {
				const runtime = harness.session.modelRuntime;
				harness.session.agent.streamFunction = (model, context, options) =>
					runtime.streamSimple(model, context, options);
				await harness.session.setModel(runtime.getModel("router", "auto")!);
			}
			seed(harness);
			let contextAfter = "";
			harness.setResponses([
				toolCall,
				(context) => {
					contextAfter = JSON.stringify(context.messages);
					// Later terminal checks are a different boundary; observe only the request after the tool batch.
					harness.settingsManager.applyOverrides({ compaction: { enabled: false } });
					return fauxAssistantMessage("Done");
				},
			]);
			await prompt(harness, "Trigger both compaction policies");
			expect.soft(instructions).toEqual(["One shared compaction"]);
			expect.soft(compactions(harness)).toHaveLength(1);
			expect.soft(contextAfter).toContain(summary);
			if (selection === "routed threshold") {
				expect.soft(contextAfter).not.toContain("large retained result");
				expect(contextAfter).toContain("Preserve queued steering");
			} else expect(contextAfter).toContain("large retained result");
		},
	);

	it("counts requested compactions toward the native cutoff for no progress", async () => {
		const admitted: boolean[] = [];
		const harness = await setup({
			tools: [
				requestTool(async () => {
					admitted.push(harness.session.requestCompaction().scheduled);
					return { ...toolResult, content: [{ type: "text", text: "repeat ".repeat(400) }] };
				}),
			],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary, firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		seed(harness);
		harness.setResponses(
			Array.from({ length: 7 }, () =>
				fauxAssistantMessage(fauxToolCall("request_compaction", {}), { stopReason: "toolUse" }),
			),
		);
		await prompt(harness, "Repeat identical tool work");
		// The first tool result is new; the next three repeat it without making progress.
		expect.soft(admitted).toEqual([true, true, true, true]);
		expect.soft(compactions(harness)).toHaveLength(4);
		expect.soft(harness.faux.state.callCount).toBe(4);
		expect(harness.session.messages.map(getMessageText)).toContain(
			"Stopped after three automatic compactions without progress. Send a new prompt to continue.",
		);
	});

	it("consumes a pending request through native overflow recovery with auto compaction off", async () => {
		const harness = await setup();
		seed(harness);
		let scheduled: boolean | undefined;
		let summaryPrompt = "";
		harness.setResponses([
			() => {
				scheduled = harness.session.requestCompaction("Request consumed by overflow").scheduled;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
			},
			(context) => {
				summaryPrompt = JSON.stringify(context.messages);
				return fauxAssistantMessage(summary);
			},
			fauxAssistantMessage("Recovered turn prefix"),
			fauxAssistantMessage("Recovered"),
		]);
		await prompt(harness, "Trigger an overflow");
		expect.soft(scheduled).toBe(true);
		expect.soft(summaryPrompt).toContain("Request consumed by overflow");
		expect.soft(compactions(harness)).toHaveLength(1);
		expect
			.soft(harness.eventsOfType("compaction_end"))
			.toMatchObject([
				{ reason: "overflow", willRetry: true, result: { summary: expect.stringContaining(summary) } },
			]);
		expect.soft(harness.faux.state.callCount).toBe(4);
		expect(harness.session.getLastAssistantText()).toBe("Recovered");
	});

	it("drops a pending compaction request when the session is disposed", async () => {
		const admitted = deferred();
		const release = deferred();
		const harness = await setup({
			tools: [
				requestTool(async () => {
					harness.session.requestCompaction("Do not carry across disposal");
					admitted.resolve();
					await release.promise;
					return toolResult;
				}),
			],
		});
		seed(harness);
		harness.setResponses([toolCall]);
		const run = prompt(harness, "Hold the owning tool call");
		try {
			expect(await Promise.race([admitted.promise.then(() => "pending"), run.then(() => "settled")])).toBe(
				"pending",
			);
			expect(harness.session.compactionRequested).toBe(true);
			harness.session.dispose();
			expect(harness.session.compactionRequested).toBe(false);
		} finally {
			release.resolve();
			await run;
		}
		expect(compactions(harness)).toEqual([]);
	});

	it.each(["pending stop", "running stop", "manual failure", "failed run"] as const)(
		"does not replay a request after %s",
		async (cut) => {
			const atBoundary = deferred();
			const release = deferred();
			const admitted: boolean[] = [];
			const lateRequests: boolean[] = [];
			const reasons: string[] = [];
			let continuation = false;
			const harness = await setup({
				tools: [
					requestTool(async () => {
						admitted.push(harness.session.requestCompaction("Discard this request").scheduled);
						if (cut !== "running stop") {
							atBoundary.resolve();
							await release.promise;
						}
						return toolResult;
					}),
				],
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async ({ reason, preparation }) => {
							reasons.push(reason);
							if (cut === "running stop") {
								atBoundary.resolve();
								await release.promise;
								return {
									compaction: {
										summary,
										firstKeptEntryId: preparation.firstKeptEntryId,
										tokensBefore: preparation.tokensBefore,
									},
								};
							}
						});
					},
				],
			});
			seed(harness);
			const failRun = harness.session.subscribe((event) => {
				if (cut === "failed run" && event.type === "tool_execution_end") throw new Error("Fixture listener failed");
			});
			const respond = (context: TranscriptContext, options?: SimpleStreamOptions) => {
				if (JSON.stringify(context.messages).includes("Manual instructions")) {
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Manual summary refused" });
				}
				continuation ||= !options?.signal?.aborted;
				return fauxAssistantMessage("Unexpected continuation");
			};
			harness.setResponses([toolCall, respond, respond]);
			const run = prompt(harness, "Owning run");
			try {
				// A missing compaction fails here when used for the running-stop red, not at a timer.
				expect(await Promise.race([atBoundary.promise.then(() => "boundary"), run.then(() => "settled")])).toBe(
					"boundary",
				);
				if (cut === "running stop") {
					expect(harness.session.isCompacting).toBe(true);
					lateRequests.push(harness.session.requestCompaction().scheduled);
				}
				const action =
					cut === "manual failure"
						? expect(harness.session.compact("Manual instructions")).rejects.toThrow("Manual summary refused")
						: cut === "failed run"
							? undefined
							: harness.session.abort({ reason: "user-stop" });
				if (cut === "pending stop") lateRequests.push(harness.session.requestCompaction().scheduled);
				release.resolve();
				await action;
			} finally {
				release.resolve();
				await run;
				failRun();
			}
			expect.soft(admitted).toEqual([true]);
			if (cut === "pending stop" || cut === "running stop") expect.soft(lateRequests).toEqual([false]);
			expect.soft(harness.session.compactionRequested).toBe(false);
			expect.soft(compactions(harness)).toEqual([]);
			expect.soft(continuation).toBe(false);
			expect
				.soft(reasons)
				.toEqual(cut === "manual failure" ? ["manual"] : cut === "running stop" ? ["threshold"] : []);
			harness.setResponses([fauxAssistantMessage("Fresh answer")]);
			await harness.session.prompt("A new independent run");
			expect.soft(harness.session.getLastAssistantText()).toBe("Fresh answer");
			expect(compactions(harness)).toEqual([]);
		},
	);
});
