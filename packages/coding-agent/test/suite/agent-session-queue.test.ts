import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import type { ExtensionAPI, InputEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { createHarness, getAssistantTexts, getMessageText, getUserTexts, type Harness } from "./harness.ts";
import { deferred, inputText, type Lifecycle, TestInputController, transition, user } from "./input-controller-host.ts";

// Image processing omits images it cannot decode, so the fixture must be a real PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

async function createWaitingHarness(
	options: {
		tools?: AgentTool[];
		extensionFactories?: Harness["session"]["extensionRunner"] extends never
			? never
			: Array<(pi: ExtensionAPI) => void>;
	} = {},
): Promise<{
	harness: Harness;
	releaseToolExecution: () => void;
	promptPromise: Promise<void>;
	waitForToolStart: Promise<void>;
}> {
	let releaseToolExecution: (() => void) | undefined;
	const toolRelease = new Promise<void>((resolve) => {
		releaseToolExecution = resolve;
	});
	const waitTool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait for release",
		parameters: Type.Object({}),
		execute: async () => {
			await toolRelease;
			return {
				content: [{ type: "text", text: "released" }],
				details: {},
			};
		},
	};
	const harness = await createHarness({
		tools: [waitTool, ...(options.tools ?? [])],
		extensionFactories: options.extensionFactories,
	});

	const waitForToolStart = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "wait") {
				unsubscribe();
				resolve();
			}
		});
	});

	return {
		harness,
		releaseToolExecution: () => releaseToolExecution?.(),
		promptPromise: harness.session.prompt("start"),
		waitForToolStart,
	};
}

describe("AgentSession queue characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("dispatches extension commands immediately when prompted while idle", async () => {
		const commandRuns: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args) => {
							commandRuns.push(args);
						},
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("/testcmd hello world");

		expect(commandRuns).toEqual(["hello world"]);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.session.messages).toEqual([]);
	});

	it("delivers extension-origin steering messages before the next LLM call", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const waiting = await createWaitingHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const sawSteer = context.messages.some(
					(message) => message.role === "user" && getMessageText(message) === "steer now",
				);
				return fauxAssistantMessage(sawSteer ? "saw steer" : "missing steer");
			},
		]);

		await waitForToolStart;
		await new Promise((resolve) => setTimeout(resolve, 0));

		extensionApi?.sendUserMessage("steer now", { deliverAs: "steer" });
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "steer now"]);
		expect(getAssistantTexts(harness)).toContain("saw steer");
	});

	it("delivers follow-up messages only after the current run finishes", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		const assistantSeenBeforeFollowUp: string[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				assistantSeenBeforeFollowUp.push(
					...context.messages
						.filter((message) => message.role === "assistant")
						.map((message) =>
							message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n"),
						),
				);
				return fauxAssistantMessage("follow-up response");
			},
		]);

		await waitForToolStart;
		await harness.session.followUp("after current run");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "after current run"]);
		expect(assistantSeenBeforeFollowUp).toContain("");
		expect(getAssistantTexts(harness)).toContain("follow-up response");
	});

	// Regression test for #8718.
	it("runs direct steering and follow-up messages through input handlers", async () => {
		const inputEvents: Array<Pick<InputEvent, "text" | "source" | "streamingBehavior">> = [];
		const waiting = await createWaitingHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						inputEvents.push({
							text: event.text,
							source: event.source,
							streamingBehavior: event.streamingBehavior,
						});
						if (event.text.startsWith("handle")) return { action: "handled" };
						return { action: "transform", text: `transformed: ${event.text}` };
					});
				},
			],
		});
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("followed up"),
		]);

		await waitForToolStart;
		inputEvents.length = 0;
		try {
			await harness.session.steer("steer me", undefined, { source: "rpc" });
			await harness.session.steer("handle steer", undefined, { source: "rpc" });
			await harness.session.followUp("follow me", undefined, { source: "rpc" });
			await harness.session.followUp("handle follow", undefined, { source: "rpc" });

			expect(inputEvents).toEqual([
				{ text: "steer me", source: "rpc", streamingBehavior: "steer" },
				{ text: "handle steer", source: "rpc", streamingBehavior: "steer" },
				{ text: "follow me", source: "rpc", streamingBehavior: "followUp" },
				{ text: "handle follow", source: "rpc", streamingBehavior: "followUp" },
			]);
			expect(harness.session.getSteeringMessages()).toEqual(["transformed: steer me"]);
			expect(harness.session.getFollowUpMessages()).toEqual(["transformed: follow me"]);
		} finally {
			releaseToolExecution();
		}
		await promptPromise;
	});

	it("delivers multiple steering messages in order in one-at-a-time mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("handled steer 1"),
			fauxAssistantMessage("handled steer 2"),
		]);

		await waitForToolStart;
		await harness.session.steer("steer 1");
		await harness.session.steer("steer 2");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "steer 1", "steer 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "handled steer 1", "handled steer 2"]);
	});

	it("delivers multiple follow-up messages in order in one-at-a-time mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			fauxAssistantMessage("handled follow-up 1"),
			fauxAssistantMessage("handled follow-up 2"),
		]);

		await waitForToolStart;
		await harness.session.followUp("follow-up 1");
		await harness.session.followUp("follow-up 2");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "follow-up 1", "follow-up 2"]);
		expect(getAssistantTexts(harness)).toEqual([
			"",
			"original turn complete",
			"handled follow-up 1",
			"handled follow-up 2",
		]);
	});

	it("delivers all steering messages in one batch in all mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.session.setSteeringMode("all");
		let batchedUserMessages: string[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				batchedUserMessages = context.messages
					.filter((message) => message.role === "user")
					.map((message) => getMessageText(message));
				return fauxAssistantMessage("batched steer response");
			},
		]);

		await waitForToolStart;
		await harness.session.steer("steer 1");
		await harness.session.steer("steer 2");
		releaseToolExecution();
		await promptPromise;

		expect(batchedUserMessages).toEqual(["start", "steer 1", "steer 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "batched steer response"]);
	});

	it("delivers all follow-up messages in one batch in all mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.session.setFollowUpMode("all");
		let batchedUserMessages: string[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			(context) => {
				batchedUserMessages = context.messages
					.filter((message) => message.role === "user")
					.map((message) => getMessageText(message));
				return fauxAssistantMessage("batched follow-up response");
			},
		]);

		await waitForToolStart;
		await harness.session.followUp("follow-up 1");
		await harness.session.followUp("follow-up 2");
		releaseToolExecution();
		await promptPromise;

		expect(batchedUserMessages).toEqual(["start", "follow-up 1", "follow-up 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "original turn complete", "batched follow-up response"]);
	});

	it("queues custom messages with deliverAs steer while streaming", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawCustomMessage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "steer custom"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.sendCustomMessage(
			{ customType: "queue-test", content: "steer custom", display: true, details: { value: 1 } },
			{ deliverAs: "steer" },
		);
		releaseToolExecution();
		await promptPromise;

		expect(sawCustomMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "queue-test"),
		).toBe(true);
	});

	it("queues custom messages with deliverAs followUp while streaming", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawCustomMessage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "follow-up custom"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.sendCustomMessage(
			{ customType: "queue-test", content: "follow-up custom", display: true, details: { value: 1 } },
			{ deliverAs: "followUp" },
		);
		releaseToolExecution();
		await promptPromise;

		expect(sawCustomMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "queue-test"),
		).toBe(true);
	});

	it("injects nextTurn custom messages into the next prompt", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let sawCustomMessage = false;

		await harness.session.sendCustomMessage(
			{ customType: "next-turn", content: "carry this", display: true, details: {} },
			{ deliverAs: "nextTurn" },
		);

		harness.setResponses([
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "carry this"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("normal prompt");

		expect(sawCustomMessage).toBe(true);
		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"custom",
			"assistant",
		]);
	});

	it("updates pendingMessageCount and removes queued text before message_start is emitted", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		const countsAtQueuedMessageStart: number[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		harness.session.subscribe((event) => {
			if (
				event.type === "message_start" &&
				event.message.role === "user" &&
				getMessageText(event.message) === "queued"
			) {
				countsAtQueuedMessageStart.push(harness.session.pendingMessageCount);
			}
		});

		await waitForToolStart;
		await harness.session.steer("queued");
		expect(harness.session.pendingMessageCount).toBe(1);
		releaseToolExecution();
		await promptPromise;

		expect(countsAtQueuedMessageStart).toEqual([0]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("removes an image-only steering message after delivery", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawImage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const user = [...context.messages].reverse().find((message) => message.role === "user");
				sawImage =
					user?.role === "user" &&
					typeof user.content !== "string" &&
					user.content.some((part) => part.type === "image");
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.steer("", [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }]);
		expect(harness.session.pendingMessageCount).toBe(1);
		releaseToolExecution();
		await promptPromise;

		expect(sawImage).toBe(true);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("throws when queueing an extension command with steer", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async () => {},
					});
				},
			],
		});
		harnesses.push(harness);

		await expect(harness.session.steer("/testcmd queued")).rejects.toThrow(
			'Extension command "/testcmd" cannot be queued. Use prompt() or execute the command when not streaming.',
		);
	});

	it("throws when queueing an extension command with followUp", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async () => {},
					});
				},
			],
		});
		harnesses.push(harness);

		await expect(harness.session.followUp("/testcmd queued")).rejects.toThrow(
			'Extension command "/testcmd" cannot be queued. Use prompt() or execute the command when not streaming.',
		);
	});

	it("delivers follow-ups queued during agent_end", async () => {
		let sent = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("agent_end", async () => {
						if (sent) return;
						sent = true;
						pi.sendUserMessage("conflict report", { deliverAs: "followUp" });
					});
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("reply"), fauxAssistantMessage("follow-up reply")]);

		await harness.session.prompt("hello");
		await harness.session.agent.waitForIdle();

		expect(getUserTexts(harness)).toEqual(["hello", "conflict report"]);
	});
});

describe("native session scheduling", () => {
	it("queues native follow-up without a new run preflight (#251)", async () => {
		const { harness, promptPromise, releaseToolExecution, waitForToolStart } = await createWaitingHarness();
		const { session } = harness;
		const check = vi.spyOn(session.modelRuntime, "checkAuth");
		const configured = vi.spyOn(session.modelRuntime, "hasConfiguredAuth");
		try {
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("first done"),
				fauxAssistantMessage("follow-up done"),
			]);
			await Promise.race([waitForToolStart, promptPromise]);
			check.mockClear().mockRejectedValue(new Error("not configured"));
			configured.mockReturnValue(false);
			expect(await session.followUp("native follow-up")).toBe("queued");
			releaseToolExecution();
			await promptPromise;
			expect(getUserTexts(harness)).toEqual(["start", "native follow-up"]);
			expect(session.getLastAssistantText()).toBe("follow-up done");
			expect(check).not.toHaveBeenCalled();
		} finally {
			releaseToolExecution();
			check.mockRestore();
			configured.mockRestore();
			await promptPromise.catch(() => {});
			harness.cleanup();
		}
	});

	it("emits only pi's custom message fields in JSON event order", async () => {
		const harness = await createHarness();
		try {
			const note = { display: true, details: {}, content: "note", customType: "fyi", extensionId: "private" };
			await harness.session.sendCustomMessage(note);
			for (const type of ["message_start", "message_end"] as const) {
				const events = harness.eventsOfType(type);
				expect(events).toHaveLength(1);
				expect(Object.keys(events[0].message)).toEqual([
					"role",
					"customType",
					"content",
					"display",
					"details",
					"timestamp",
				]);
			}
		} finally {
			harness.cleanup();
		}
	});

	it("keeps a nextTurn note sent after the starting batch was prepared", async () => {
		let sendNote: (() => void) | undefined;
		const harness = await createHarness({
			initialActiveToolNames: ["observer"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "observer",
						label: "Observer",
						description: "Inspect loadout preparation",
						parameters: Type.Object({}),
						prepareLoadout: () => {
							sendNote?.();
							return {};
						},
						execute: async () => ({ content: [], details: {} }),
					});
				},
			],
		});
		try {
			sendNote = () => {
				sendNote = undefined;
				void harness.session.sendCustomMessage(
					{ customType: "later", content: "later", display: true },
					{ deliverAs: "nextTurn" },
				);
			};
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			await harness.session.prompt("first");
			expect(harness.session.messages.filter((m) => m.role === "custom")).toEqual([]);
			await harness.session.prompt("second");
			expect(
				harness.session.messages.filter((m) => m.role === "custom" || m.role === "user").map(getMessageText),
			).toEqual(["first", "second", "later"]);
		} finally {
			harness.cleanup();
		}
	});

	it("resumes the idle caller before the abort caller when a run settles", async () => {
		const harness = await createHarness();
		try {
			const order: string[] = [];
			const callers: Promise<number>[] = [];
			harness.session.subscribe((event) => {
				if (event.type !== "agent_settled") return;
				callers.push(harness.session.abort().then(() => order.push("abort")));
				callers.push(harness.session.waitForIdle().then(() => order.push("idle")));
			});
			harness.setResponses([fauxAssistantMessage("done")]);
			await harness.session.prompt("first");
			await Promise.all(callers);
			expect(order).toEqual(["idle", "abort"]);
		} finally {
			harness.cleanup();
		}
	});
});

describe("host-controlled session input", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function fixture(options: Parameters<typeof createHarness>[0] = {}) {
		const host = new TestInputController();
		const harness = await createHarness({ ...options, inputController: host });
		harnesses.push(harness);
		if (!host.port) throw new Error("input-controller hook was bypassed: no bound port");
		return { host, harness };
	}

	async function waiting(options: Parameters<typeof createHarness>[0] = {}) {
		const entered = deferred();
		const release = deferred();
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				entered.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const result = await fixture({ ...options, tools: [tool] });
		result.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original done"),
		]);
		const running = result.harness.session.prompt("start");
		await entered.promise;
		return { ...result, running, release };
	}

	it.each(["removed", "changed", "unchanged"] as const)(
		"uses the %s model when a queued input starts (#251)",
		async (state) => {
			const inputs: string[] = [];
			const { host, harness, running, release } = await waiting({
				models: [{ id: "original" }, { id: "replacement" }],
				extensionFactories: [
					(pi) => {
						pi.on("input", ({ text }) => {
							inputs.push(text);
						});
					},
				],
			});
			const pause = host.pause();
			const { session } = harness;
			try {
				expect(await session.followUp("queued input")).toBe("queued");
				if (state === "removed") {
					host.followAll = true;
					expect(await session.followUp("another queued input")).toBe("queued");
				}
				const queued = host.pending();
				const [action] = queued;
				expect(queued.map(({ input }) => inputText(input))).toEqual(
					state === "removed" ? ["queued input", "another queued input"] : ["queued input"],
				);
				release.resolve();
				await running;

				const requestedModels: string[] = [];
				harness.appendResponses([
					(_context, _options, _state, model) => {
						requestedModels.push(model.id);
						return fauxAssistantMessage("queued reply");
					},
				]);
				const missing =
					state === "removed" ? vi.spyOn(session, "model", "get").mockReturnValue(undefined) : undefined;
				if (state === "changed") await session.setModel(harness.models[1]);
				try {
					pause.release();
					if (state === "removed") {
						await Promise.all(queued.map(({ ticket }) => ticket.completed));
						expect(requestedModels).toEqual([]);
						expect(harness.eventsOfType("agent_start")).toHaveLength(1);
						const errorReply = {
							role: "assistant",
							stopReason: "error",
							errorMessage: expect.stringContaining("No model selected"),
						};
						expect(harness.sessionManager.buildSessionContext().messages.slice(-4)).toMatchObject([
							{ role: "user", content: [{ type: "text", text: "queued input" }] },
							errorReply,
							{ role: "user", content: [{ type: "text", text: "another queued input" }] },
							errorReply,
						]);
					} else {
						await action.ticket.completed;
						expect(requestedModels).toEqual([state === "changed" ? "replacement" : "original"]);
						expect(getUserTexts(harness)).toEqual(["start", "queued input"]);
						expect(session.getLastAssistantText()).toBe("queued reply");
					}
					expect(inputs).toEqual(
						state === "removed" ? ["start", "queued input", "another queued input"] : ["start", "queued input"],
					);
				} finally {
					await host.waitForIdle();
					missing?.mockRestore();
				}
			} finally {
				release.resolve();
				await running;
				pause.release();
				await host.waitForIdle();
			}
		},
	);

	it("reuses a queued input's hook result after restart interrupts preparation auth (#251)", async () => {
		const inputs: string[] = [];
		const { harness, host } = await fixture({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => {
						inputs.push(text);
					});
				},
			],
		});
		const { session } = harness;
		const entered = deferred();
		const release = deferred();
		const configured = vi.spyOn(session.modelRuntime, "hasConfiguredAuth").mockReturnValue(false);
		const check = vi.spyOn(session.modelRuntime, "checkAuth").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			throw new Error("interrupted auth check");
		});
		const ticket = host.admit(user("saved"));
		try {
			expect(
				await Promise.race([entered.promise.then(() => "entered"), ticket.completed.then(() => "finished")]),
			).toBe("entered");
			await session.abort({ reason: "restart" });
		} finally {
			release.resolve();
			await host.waitForIdle();
			check.mockRestore();
			configured.mockRestore();
		}
		expect(getUserTexts(harness)).toEqual([]);
		harness.setResponses([fauxAssistantMessage("replayed reply")]);
		host.resume();
		await ticket.completed;
		await host.waitForIdle();
		expect(inputs).toEqual(["saved"]);
		expect(getUserTexts(harness)).toEqual(["saved"]);
	});

	it("keeps the compaction hold after a queued trigger fails auth (#251)", async () => {
		const { harness, host } = await fixture();
		const { session } = harness;
		const pause = host.pause();
		// Seed the state left by a compaction cutoff; only a delivered outside trigger can reset it.
		Object.assign(session, { _compactionRefusalRecorded: true, _compactionRunHeld: true });
		const configured = vi.spyOn(session.modelRuntime, "hasConfiguredAuth");
		const check = vi.spyOn(session.modelRuntime, "checkAuth");
		try {
			expect(await session.followUp("refused trigger")).toBe("queued");
			const [trigger] = host.pending();
			configured.mockReturnValue(false);
			check.mockResolvedValue(undefined);
			pause.release();
			await trigger.ticket.completed;
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorMessage: expect.stringContaining("No API key found for faux"),
			});

			const context = host.admit({
				type: "user",
				behavior: "followUp",
				text: "extension context",
				source: "extension",
			});
			await expect(context.delivered).resolves.toBeUndefined();
			expect(getUserTexts(harness)).toEqual(["refused trigger", "extension context"]);
			expect(harness.faux.state.callCount).toBe(0);
		} finally {
			pause.release();
			await host.waitForIdle();
			check.mockRestore();
			configured.mockRestore();
		}
	});

	it("appends a held extension follow-up without checking auth (#251)", async () => {
		const { harness, host } = await fixture({ withConfiguredAuth: false });
		const { session } = harness;
		const pause = host.pause();
		// A compaction cutoff leaves extension inputs eligible for context-only delivery.
		Object.assign(session, { _compactionRefusalRecorded: true, _compactionRunHeld: true });
		const check = vi.spyOn(session.modelRuntime, "checkAuth");
		try {
			expect(await session.followUp("extension context", undefined, { source: "extension" })).toBe("queued");
			pause.release();
			await host.waitForIdle();
			expect(getUserTexts(harness)).toEqual(["extension context"]);
			expect(harness.faux.state.callCount).toBe(0);
			expect(check).not.toHaveBeenCalled();
		} finally {
			pause.release();
			await host.waitForIdle();
			check.mockRestore();
		}
	});

	it("S1: delivers mid-run steering, follow-up, command, and custom inputs in order", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const { host, harness, running, release } = await waiting({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		host.followAll = true;
		host.commands.set("/autonomous status", async () => {
			host.port?.append({
				type: "custom",
				message: { customType: "autonomous_status", content: "disabled", display: false },
			});
		});
		let batchUsers: string[] = [];
		let batchImage = false;
		harness.appendResponses([
			fauxAssistantMessage("steer custom done"),
			fauxAssistantMessage("extension steer done"),
			fauxAssistantMessage("f1 done"),
			(context) => {
				batchUsers = context.messages.filter((message) => message.role === "user").map(getMessageText);
				batchImage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "image" && part.data === TINY_PNG_BASE64),
				);
				return fauxAssistantMessage("f2 batch done");
			},
		]);
		const starts: number[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "user") starts.push(host.pending().length);
		});
		try {
			await harness.session.steer("s1");
			await harness.session.sendCustomMessage(
				{ customType: "queue-test", content: "steer custom", display: true },
				{ deliverAs: "steer" },
			);
			if (!extensionApi) throw new Error("extension missing");
			extensionApi.sendUserMessage("extension steer", { deliverAs: "steer" });
			await harness.session.followUp("f1");
			await harness.session.prompt("/autonomous status", { streamingBehavior: "followUp" });
			await harness.session.followUp("f2");
			await harness.session.sendCustomMessage(
				{
					customType: "queue-test-follow-up",
					content: [
						{ type: "text", text: "follow-up custom" },
						{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
					],
					display: true,
				},
				{ deliverAs: "followUp" },
			);
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			expect(host.pending()).toHaveLength(7);
		} finally {
			release.resolve();
		}
		await running;
		await host.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["start", "s1", "extension steer", "f1", "f2"]);
		expect(getAssistantTexts(harness)).toEqual([
			"",
			"original done",
			"steer custom done",
			"extension steer done",
			"f1 done",
			"f2 batch done",
		]);
		const rows = harness.session.messages.map(getMessageText);
		expect(rows.indexOf("/autonomous status")).toBeGreaterThan(rows.indexOf("f1"));
		expect(rows.indexOf("/autonomous status")).toBeLessThan(rows.indexOf("f2"));
		expect(
			harness.session.messages.filter((message) => message.role === "custom").map((message) => message.customType),
		).toEqual(["queue-test", "session_slash_command", "autonomous_status", "queue-test-follow-up"]);
		const custom = harness.session.messages.find(
			(message) => message.role === "custom" && message.customType === "queue-test-follow-up",
		);
		if (!custom || custom.role !== "custom") throw new Error("missing follow-up custom");
		expect(custom.content).toContainEqual({ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 });
		expect(starts.every((count, index) => count < 7 && (index === 0 || count <= starts[index - 1]))).toBe(true);
		expect(batchUsers).toContain("f2");
		expect(batchUsers).toContain("follow-up custom");
		expect(batchImage).toBe(true);
		expect(starts).toHaveLength(4);
		expect(host.pending()).toHaveLength(0);
	});

	it("S2: edits queued work mid-run with coalescing, removal APIs, and steering-stop reconciliation", async () => {
		const { host, harness, running, release } = await waiting();
		try {
			const one = host.enqueue(user("same heartbeat"), { key: "hb:one" });
			host.enqueue(user("same heartbeat"), { key: "hb:two" });
			const duplicate = host.enqueue(user("another duplicate"), { key: "hb:two", machine: "duplicate" });
			await expect(duplicate.ticket.accepted).rejects.toThrow("equivalent follow-up");
			await expect(duplicate.ticket.delivered).rejects.toThrow("equivalent follow-up");
			await expect(duplicate.ticket.completed).rejects.toThrow("equivalent follow-up");
			host.enqueue(user("keep me"), { key: "keep" });
			host.enqueue(user("first", "steer"), { key: "same-steer" });
			host.enqueue(user("second", "steer"), { key: "same-steer" });
			const machine = host.enqueue(user("agentmsg_clear", "steer"), { machine: "clear" });
			host.enqueue(user("agentmsg_follow"), { machine: "follow" });
			await expect(harness.session.followUp("agentmsg_spoof")).resolves.toBe("queued");
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			expect(host.pending().filter((action) => action.key === "same-steer")).toHaveLength(2);
			expect(host.removeKey("hb:one")).toBe(true);
			expect(host.removeKey("hb:one")).toBe(false);
			await expect(one.ticket.delivered).rejects.toThrow("cleared before delivery");
			expect(host.clearMachine((text) => text.includes("agentmsg_"))).toEqual(["agentmsg_clear", "agentmsg_follow"]);
			await expect(machine.ticket.delivered).rejects.toThrow("cleared before delivery");
			expect(host.removeKey("same-steer")).toBe(true);
			expect(host.pending().filter((action) => action.input.behavior === "steer")).toEqual([]);
			expect(host.removeKey("hb:two")).toBe(true);
			expect(host.clearMachine((text) => text === "agentmsg_spoof")).toEqual([]);
			expect(host.pending().map((action) => inputText(action.input))).toEqual(["keep me", "agentmsg_spoof"]);
			expect(getUserTexts(harness)).toEqual(["start"]);
			harness.appendResponses([fauxAssistantMessage("kept"), fauxAssistantMessage("spoof")]);
		} finally {
			release.resolve();
		}
		await running;
		await host.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["start", "keep me", "agentmsg_spoof"]);
		expect(getAssistantTexts(harness)).toEqual(["", "original done", "kept", "spoof"]);
		expect(host.pending()).toHaveLength(0);
	});

	it("S3: pause-lease preparation journey with anchor re-preparation and direct handoff", async () => {
		const preparation = deferred();
		const release = deferred();
		const directEntered = deferred();
		const directRelease = deferred();
		const prepared: string[] = [];
		const { host, harness } = await fixture({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (event) => {
						if (event.messageType !== "user") throw new Error("expected user anchor");
						prepared.push(event.prompt);
						if (event.prompt === "last anchor") {
							preparation.resolve();
							await release.promise;
						}
						if (event.prompt === "direct") {
							directEntered.resolve();
							await directRelease.promise;
						}
						return { systemPrompt: `${event.systemPrompt}\nprepared:${event.prompt}` };
					});
				},
			],
		});
		host.followAll = true;
		let providerSystemPrompt = "";
		harness.setResponses([
			(context) => {
				providerSystemPrompt = context.messages
					.filter((message) => message.role === "system")
					.map(getSystemMessageText)
					.join("\n");
				return fauxAssistantMessage("remaining");
			},
			fauxAssistantMessage("direct done"),
			fauxAssistantMessage("late done"),
		]);
		const pause = host.pause();
		host.enqueue(user("ordinary"));
		host.enqueue(user("agentmsg_remove"), { machine: "remove" });
		host.enqueue(user("agentmsg_keep"), { machine: "keep" });
		host.enqueue(user("last anchor"), { key: "heartbeat", priority: "background" });
		expect(prepared).toEqual([]);
		expect(getUserTexts(harness)).toEqual([]);
		pause.release();
		await preparation.promise;
		expect(host.clearMachine((text) => text === "agentmsg_remove")).toEqual(["agentmsg_remove"]);
		expect(host.removeKey("heartbeat")).toBe(true);
		release.resolve();
		await host.waitForIdle();
		expect(prepared).toEqual(["last anchor", "agentmsg_keep"]);
		expect(providerSystemPrompt).toContain("prepared:agentmsg_keep");
		expect(providerSystemPrompt).not.toContain("prepared:last anchor");
		expect(getAssistantTexts(harness)).toEqual(["remaining"]);
		expect(getUserTexts(harness)).toEqual(["ordinary", "agentmsg_keep"]);
		const direct = harness.session.prompt("direct");
		await directEntered.promise;
		await harness.session.followUp("late queued");
		expect(getUserTexts(harness)).toEqual(["ordinary", "agentmsg_keep"]);
		directRelease.resolve();
		await direct;
		await host.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["ordinary", "agentmsg_keep", "direct", "late queued"]);
	});

	it("S4: restart abort snapshots queued work and restores it, envelopes as commands", async () => {
		const { host, harness } = await fixture();
		const entered = deferred();
		const release = deferred();
		let providerCalls = 0;
		harness.setResponses([
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("first done");
			},
			() => {
				providerCalls++;
				return fauxAssistantMessage("must not run");
			},
		]);
		const running = harness.session.prompt("first");
		await entered.promise;
		const image = { type: "image" as const, mimeType: "image/png", data: TINY_PNG_BASE64 };
		await harness.session.followUp("queued for restart");
		host.enqueue({ type: "user", text: "/goal inspect image", behavior: "followUp", images: [image] });
		const machine = host.enqueue(user("survive the abort"), { machine: "abort" });
		const stopping = harness.session.abort({ reason: "restart" });
		release.resolve();
		await stopping;
		await running;
		expect(host.suspension).toBe("restart");
		expect(getUserTexts(harness)).toEqual(["first"]);
		expect(machine.delivered.settled).toBe(false);
		const snapshot = host.snapshot();
		expect(snapshot.map((row) => inputText(row.input))).toEqual([
			"queued for restart",
			"/goal inspect image",
			"survive the abort",
		]);
		expect(snapshot[1].input).toMatchObject({ images: [image] });
		await expect(
			harness.session.sendCustomMessage(
				{ customType: "trigger", content: "trigger", display: false },
				{ triggerTurn: true },
			),
		).rejects.toThrow("queued session input is suspended");
		expect(providerCalls).toBe(0);
		// A replacement host/session restores serialized data, not AgentSession private state.
		const replacement = await fixture();
		replacement.host.suspend("restart");
		replacement.host.restore(JSON.parse(JSON.stringify(snapshot)));
		let commandRuns = 0;
		replacement.host.commands.set("/autonomous status", async () => {
			commandRuns++;
		});
		replacement.host.enqueue(user("/autonomous status"), {
			machine: "restored-command",
			envelope: "/autonomous status",
		});
		replacement.host.enqueue(user("/autonomous status"), { envelope: "/autonomous on" });
		replacement.host.enqueue(
			{
				type: "custom",
				message: { customType: "restored-literal", content: "/autonomous off", display: true },
				triggerTurn: true,
			},
			{ literal: true, restoring: true },
		);
		replacement.harness.setResponses([
			fauxAssistantMessage("queued"),
			fauxAssistantMessage("image"),
			fauxAssistantMessage("machine"),
			fauxAssistantMessage("mismatched literal"),
			fauxAssistantMessage("literal"),
		]);
		replacement.host.resume();
		await replacement.host.waitForIdle();
		expect(
			replacement.host.actions.map((action) => ({ text: inputText(action.input), state: action.state })),
		).toEqual([
			{ text: "queued for restart", state: "completed" },
			{ text: "/goal inspect image", state: "completed" },
			{ text: "survive the abort", state: "completed" },
			{ text: "/autonomous status", state: "completed" },
			{ text: "/autonomous status", state: "completed" },
			{ text: "/autonomous off", state: "completed" },
		]);
		expect(commandRuns).toBe(1);
		expect(getUserTexts(replacement.harness)).toEqual([
			"queued for restart",
			"/goal inspect image",
			"survive the abort",
			"/autonomous status",
		]);
		expect(
			replacement.harness.session.messages
				.filter((message) => message.role === "custom")
				.map((message) => message.customType),
		).toEqual(["session_slash_command", "restored-literal"]);
		expect(replacement.host.pending()).toHaveLength(0);
	});

	it("S5: settles queued command delivery before gated completion and rejects completion on failure", async () => {
		const { host, harness } = await fixture();
		const started = deferred();
		const release = deferred();
		host.commands.set("/refine --local", async () => {
			started.resolve();
			await release.promise;
		});
		const pause = host.pause();
		const action = host.enqueue(user("/refine --local"), { machine: "gated" });
		pause.release();
		await started.promise;
		try {
			await action.ticket.delivered;
			expect(action.completed.settled).toBe(false);
			expect(harness.session.messages.filter((message) => message.role === "custom")).toHaveLength(1);
		} finally {
			release.resolve();
		}
		await action.ticket.completed;
		await host.waitForIdle();
		host.commands.set("/refine --local", async () => {
			throw new Error("refine execution failed");
		});
		const failed = host.enqueue(user("/refine --local"), { machine: "failed" });
		await expect(failed.ticket.delivered).resolves.toBeUndefined();
		await expect(failed.ticket.completed).rejects.toThrow("refine execution failed");
		expect(harness.session.messages.filter((message) => message.role === "custom")).toHaveLength(2);
	});

	it("lifecycle: guards legal transitions and rejects post-dispatch rollback without non-delivery proof", async () => {
		const { host, harness } = await fixture();
		const pause = host.pause();
		const action = host.enqueue(user("hello"));
		transition(action, "selected");
		transition(action, "preparing");
		transition(action, "committing");
		expect(() => transition(action, "queued")).toThrow("transcript proof");
		const port = host.port;
		if (!port) throw new Error("missing input port");
		await expect(port.run([action.input], () => false)).resolves.toBe(false);
		expect(port.transcript()).toEqual([]);
		transition(action, "queued", { settled: true, transcript: port.transcript() });
		expect(action.state).toBe("queued");

		harness.setResponses([fauxAssistantMessage("done")]);
		pause.release();
		await host.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["hello"]);
		expect(port.transcript()).toContain(action.primary);
		// A host still in committing must not replay the primary the session actually appended.
		const committing = { ...action, state: "committing" as const };
		expect(() => transition(committing, "queued", { settled: true, transcript: port.transcript() })).toThrow(
			"durable",
		);
	});

	it("lifecycle: enforces the complete legal-transition table", async () => {
		const { host, harness } = await fixture({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						if (event.messageType === "user" && event.prompt === "removed") host.removeKey("remove");
					});
				},
			],
		});
		const pause = host.pause();
		const active = host.enqueue(user("start"));
		const cancelled = host.enqueue(user("removed"), { key: "remove" });
		const providerStates: Lifecycle[] = [];
		harness.setResponses([
			() => {
				providerStates.push(active.state);
				return fauxAssistantMessage("done");
			},
		]);
		pause.release();
		await host.waitForIdle();
		expect(providerStates).toEqual(["running"]);
		expect(active.state).toBe("completed");
		expect(cancelled.state).toBe("cancelled");
		await expect(cancelled.ticket.completed).rejects.toThrow("cleared before delivery");
		expect(getUserTexts(harness)).toEqual(["start"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);

		const unauthenticated = await fixture({ withConfiguredAuth: false });
		const rejected = unauthenticated.host.enqueue(user("rejected"));
		await expect(rejected.ticket.completed).rejects.toThrow("No API key found");
		expect(rejected.state).toBe("failed");
		expect(unauthenticated.harness.eventsOfType("agent_start")).toHaveLength(0);
		expect(getUserTexts(unauthenticated.harness)).toEqual([]);

		const legal = {
			queued: ["selected", "failed", "cancelled"],
			selected: ["queued", "preparing", "running", "failed", "cancelled"],
			preparing: ["queued", "committing", "failed", "cancelled"],
			committing: ["queued", "running", "failed", "cancelled"],
			running: ["completed", "failed", "cancelled"],
			completed: [],
			failed: [],
			cancelled: [],
		} satisfies Record<Lifecycle, string[]>;
		const states = Object.keys(legal) as Lifecycle[];
		for (const from of states)
			for (const to of states) {
				const action = { ...active, state: from };
				const change = () => transition(action, to, { settled: true, transcript: [] });
				if ((legal[from] as string[]).includes(to)) expect(change).not.toThrow();
				else expect(change).toThrow("Illegal");
			}
	});

	it("lifecycle: settles each ticket leg at most once", async () => {
		const { host, harness } = await fixture();
		const pause = host.pause();
		harness.setResponses([fauxAssistantMessage("done")]);
		const delivered = vi.spyOn(host, "delivered");
		const preflightResult = vi.fn();
		await harness.session.prompt("hello", { preflightResult });
		const [action] = host.actions;
		expect(action.accepted.settle("handled")).toBe(false);
		pause.release();
		await host.waitForIdle();
		expect(preflightResult.mock.calls).toEqual([["queued"]]);
		expect(delivered.mock.calls).toEqual([[action.input, action.primary]]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(action.delivered.settle(undefined, new Error("late"))).toBe(false);
		expect(action.completed.settle(undefined, new Error("late"))).toBe(false);
		await expect(action.ticket.accepted).resolves.toBe("queued");
		await expect(action.ticket.delivered).resolves.toBeUndefined();
		await expect(action.ticket.completed).resolves.toBeUndefined();
		expect(getUserTexts(harness)).toEqual(["hello"]);
	});

	it.each(["user-stop", "user-stop-then-non-user-abort", "non-user-abort"] as const)(
		"F36 respects the held FYI recipient's %s suspension",
		async (cause) => {
			const busy = cause === "non-user-abort" ? undefined : await waiting();
			const { host, harness } = busy ?? (await fixture());
			const stopping = harness.session.abort({ reason: cause === "non-user-abort" ? "abort" : "user-stop" });
			if (busy) {
				busy.release.resolve();
				await busy.running;
			}
			await stopping;
			if (cause === "non-user-abort") expect(host.suspension).toBeUndefined();
			const runs = harness.eventsOfType("agent_start").length;
			if (cause === "user-stop-then-non-user-abort") await harness.session.abort({ reason: "abort" });
			harness.setResponses([fauxAssistantMessage("FYI handled"), fauxAssistantMessage("after resume")]);
			const action = host.enqueue(
				{
					type: "custom",
					message: { customType: "agent_message", content: "held stop FYI", display: false },
					triggerTurn: true,
					behavior: "followUp",
				},
				{ machine: "held" },
			);
			if (cause !== "non-user-abort") {
				await host.waitForIdle();
				expect(harness.eventsOfType("agent_start")).toHaveLength(runs);
				expect(host.goal).toBe("paused");
				expect(host.pending()).toContain(action);
				host.commands.set("/goal clear", async () => {});
				await harness.session.prompt("/goal clear");
			}
			await action.ticket.completed;
			await host.waitForIdle();
			expect(harness.eventsOfType("agent_start")).toHaveLength(runs + 1);
			expect(
				harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === "agent_message",
				),
			).toHaveLength(1);
			if (cause === "user-stop") {
				await harness.session.abort({ reason: "abort" });
				const next = host.enqueue(
					{
						type: "custom",
						message: { customType: "agent_message", content: "next held FYI", display: false },
						triggerTurn: true,
						behavior: "followUp",
					},
					{ machine: "next" },
				);
				await next.ticket.completed;
				await host.waitForIdle();
				expect(harness.eventsOfType("agent_start")).toHaveLength(runs + 2);
			}
		},
	);

	it("keeps steering with the host when the provider ends the turn with an error", async () => {
		const { host, harness } = await fixture();
		const inject = vi.spyOn(host.port!, "inject");
		harness.setResponses([
			async () => {
				await harness.session.steer("next run");
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request" });
			},
			fauxAssistantMessage("recovered"),
		]);
		await harness.session.prompt("start");
		await host.waitForIdle();
		expect(inject).not.toHaveBeenCalled();
		expect(getUserTexts(harness)).toEqual(["start", "next run"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
	});

	it("keeps queued steering with the host until the aborted run settles", async () => {
		const { host, harness, running, release } = await waiting();
		const heldAtAbort: string[][] = [];
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled" && event.aborted) {
				heldAtAbort.push(host.pending().map((action) => inputText(action.input)));
			}
		});
		try {
			await harness.session.steer("next run");
			const stopping = harness.session.abort({ reason: "abort" });
			release.resolve();
			await Promise.all([running, stopping]);
		} finally {
			release.resolve();
		}
		await host.waitForIdle();
		expect(heldAtAbort).toEqual([["next run"]]);
		expect(getUserTexts(harness)).toEqual(["start", "next run"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
	});

	function runtimeResult(harness: Harness) {
		return {
			session: harness.session,
			extensionsResult: harness.session.resourceLoader.getExtensions(),
			diagnostics: [],
			services: {
				cwd: harness.tempDir,
				agentDir: harness.tempDir,
				modelRuntime: harness.session.modelRuntime,
				settingsManager: harness.settingsManager,
				resourceLoader: harness.session.resourceLoader,
				diagnostics: [],
			},
		};
	}

	it.each(["newSession", "dispose"] as const)(
		"%s cancels pending input without running it on the outgoing session",
		async (operation) => {
			const { host, harness, running, release } = await waiting();
			const runtime = new AgentSessionRuntime(
				harness.session,
				runtimeResult(harness).services,
				async ({ sessionManager }) => runtimeResult((await fixture({ sessionManager })).harness),
			);
			const reasons: string[] = [];
			const suspend = host.suspend.bind(host);
			host.suspend = (reason) => {
				reasons.push(reason);
				suspend(reason);
				release.resolve();
			};
			try {
				await harness.session.followUp("outgoing only");
				const [queued] = host.pending();
				await runtime[operation]();
				await running;
				expect(reasons).toEqual(["restart", "dispose"]);
				expect(getUserTexts(harness)).toEqual(["start"]);
				expect(harness.eventsOfType("agent_start")).toHaveLength(1);
				await expect(queued.ticket.delivered).rejects.toThrow();
				await expect(queued.ticket.completed).rejects.toThrow();
			} finally {
				release.resolve();
			}
		},
	);

	it.each(["waitForIdle", "abort"] as const)("detached tool work waits for session idle via %s", async (operation) => {
		const observedIdle = deferred<boolean>();
		const entered = deferred();
		const release = deferred();
		const { host, harness } = await fixture({
			tools: [
				{
					name: "wait",
					label: "Wait",
					description: "Wait for release",
					parameters: Type.Object({}),
					execute: async () => {
						// Do not await idle from the tool itself; the run needs its result to settle.
						void harness.session[operation]().then(
							() => observedIdle.resolve(harness.session.isIdle),
							observedIdle.reject,
						);
						entered.resolve();
						await release.promise;
						return { content: [{ type: "text", text: "released" }], details: {} };
					},
				},
			],
		});
		const join = vi.spyOn(host, "waitForIdle");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const running = harness.session.prompt("first");
		try {
			await entered.promise;
			expect(harness.session.isIdle).toBe(false);
		} finally {
			release.resolve();
			await running;
		}
		await expect(observedIdle.promise).resolves.toBe(true);
		expect(join).not.toHaveBeenCalled();
	});

	it.each(["admission", "drain"] as const)(
		"settled prompt scheduled from %s does not block the previous port run",
		async (scheduleFrom) => {
			const preparing = deferred();
			const release = deferred();
			const { host, harness } = await fixture({
				extensionFactories: [
					(pi) => {
						let sent = false;
						pi.on("agent_settled", async () => {
							if (sent) return;
							sent = true;
							await harness.session.prompt("deferred");
						});
						pi.on("before_agent_start", async (event) => {
							if (event.messageType === "user" && event.prompt === "deferred") {
								preparing.resolve();
								await release.promise;
							}
						});
					},
				],
			});
			const port = host.port!;
			const pause = scheduleFrom === "drain" ? host.pause() : undefined;
			const settledAdmissions: string[][] = [];
			const drain = host.drain.bind(host);
			host.drain = async (point) => {
				if (point === "settled") {
					settledAdmissions.push(host.admissions.map(inputText));
					pause?.release();
				}
				await drain(point);
			};
			// Release even on a runner timeout if the preceding run waits for deferred preparation.
			onTestFinished(() => {
				release.resolve();
				pause?.release();
			});
			harness.setResponses([fauxAssistantMessage("first done"), fauxAssistantMessage("deferred done")]);
			try {
				// The first run has no host pump to schedule another run on return.
				await expect(port.run([user("first", "prompt")], () => true)).resolves.toBe(true);
				expect(host.admissions.map(inputText)).toEqual(["deferred"]);
				if (scheduleFrom === "drain") expect(settledAdmissions).toEqual([["deferred"]]);
				await preparing.promise;
				expect(getUserTexts(harness)).toEqual(["first"]);
				expect(host.actions[0].delivered.settled).toBe(false);
			} finally {
				release.resolve();
				pause?.release();
				await host.waitForIdle();
			}
			expect(getUserTexts(harness)).toEqual(["first", "deferred"]);
			expect(getAssistantTexts(harness)).toEqual(["first done", "deferred done"]);
			await expect(host.actions[0].ticket.completed).resolves.toBeUndefined();
		},
	);

	it("admits settled slash and plain prompts in order before draining and leaves failure on the ticket", async () => {
		const failure = new Error("cannot load prompt templates");
		const { host, harness } = await fixture({
			extensionFactories: [
				(pi) => {
					let sent = false;
					pi.on("agent_settled", async () => {
						if (sent) return;
						sent = true;
						templates.mockImplementationOnce(() => {
							throw failure;
						});
						await harness.session.prompt("/not-an-extension-command");
						await harness.session.prompt("plain", { expandPromptTemplates: false });
					});
				},
			],
		});
		const templates = vi.spyOn(harness.session, "promptTemplates", "get");
		const reported: string[] = [];
		harness.session.extensionRunner.onError((error) => reported.push(error.error));
		const pause = host.pause();
		const drained = deferred();
		let firstSettledAdmissions: string[] | undefined;
		const drain = host.drain.bind(host);
		host.drain = async (point) => {
			if (point === "settled" && !firstSettledAdmissions) {
				firstSettledAdmissions = host.admissions.map(inputText);
				pause.release();
				drained.resolve();
			}
			await drain(point);
		};
		onTestFinished(() => {
			pause.release();
			templates.mockRestore();
		});
		harness.setResponses([fauxAssistantMessage("first done"), fauxAssistantMessage("plain done")]);
		// Start outside the host pump. Only the settled drain can start deferred work.
		await expect(host.port!.run([user("first", "prompt")], () => true)).resolves.toBe(true);
		await drained.promise;
		await host.waitForIdle();

		expect(firstSettledAdmissions).toEqual(["/not-an-extension-command", "plain"]);
		expect(host.admissions.map(inputText)).toEqual(["/not-an-extension-command", "plain"]);
		expect(getUserTexts(harness)).toEqual(["first", "plain"]);
		expect(getAssistantTexts(harness)).toEqual(["first done", "plain done"]);
		await expect(host.actions[0].ticket.delivered).rejects.toBe(failure);
		await expect(host.actions[0].ticket.completed).rejects.toBe(failure);
		await expect(host.actions[1].ticket.completed).resolves.toBeUndefined();
		expect(reported).toEqual([]);
	});

	it("delivers a settled plain prompt after the held follow-up that starts during a slow command", async () => {
		const releaseCommand = deferred();
		const plainSubmitted = deferred();
		const order: string[] = [];
		const { host, harness, running, release } = await waiting({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("slow", {
						description: "Wait for the held run",
						handler: async () => {
							order.push("command started");
							await releaseCommand.promise;
						},
					});
					let sent = false;
					pi.on("agent_settled", async () => {
						if (sent) return;
						sent = true;
						await harness.session.prompt("/slow");
						await harness.session.prompt("plain", { preflightResult: () => plainSubmitted.resolve() });
					});
				},
			],
		});
		const reported: string[] = [];
		harness.session.extensionRunner.onError((error) => {
			reported.push(`${error.extensionPath}: ${error.error}`);
			plainSubmitted.resolve();
		});
		harness.appendResponses([
			async () => {
				order.push("held run started");
				releaseCommand.resolve();
				await plainSubmitted.promise;
				return fauxAssistantMessage("held done");
			},
			fauxAssistantMessage("plain done"),
		]);
		onTestFinished(() => {
			releaseCommand.resolve();
			plainSubmitted.resolve();
		});
		try {
			await harness.session.followUp("held");
		} finally {
			release.resolve();
		}
		await running;
		await host.waitForIdle();
		expect(order).toEqual(["command started", "held run started"]);
		expect(reported).toEqual([]);
		expect(host.admissions.at(-1)).toMatchObject(user("plain", "followUp"));
		expect(harness.session.messages.map(getMessageText).slice(-4)).toEqual([
			"held",
			"held done",
			"plain",
			"plain done",
		]);
		expect(getUserTexts(harness)).toEqual(["start", "held", "plain"]);
	});

	it.each(["custom", "steer", "followUp"] as const)(
		"admits a settled user message before the listener's %s input, after emission",
		async (kind) => {
			let duringEmission: string[] | undefined;
			const { host, harness } = await fixture({
				extensionFactories: [
					(pi) => {
						pi.on("agent_settled", async () => {
							if (duringEmission) return;
							pi.sendUserMessage("A");
							if (kind === "custom") {
								pi.sendMessage({ customType: "note", content: "B", display: true }, { triggerTurn: true });
							} else {
								await harness.session[kind]("B");
							}
							duringEmission = host.admissions.map(inputText);
						});
					},
				],
			});
			const pause = host.pause();
			onTestFinished(() => pause.release());
			const drained = deferred();
			const drain = host.drain.bind(host);
			host.drain = async (point) => {
				if (point === "settled") drained.resolve();
				await drain(point);
			};
			harness.setResponses([
				fauxAssistantMessage("first done"),
				fauxAssistantMessage("A done"),
				fauxAssistantMessage("B done"),
			]);
			await host.port!.run([user("first", "prompt")], () => true);
			await drained.promise;
			expect(duringEmission).toEqual([]);
			expect(host.admissions.map(inputText)).toEqual(["A", "B"]);
			expect(host.admissions[1]).toMatchObject(
				kind === "custom" ? { type: "custom", triggerTurn: true } : user("B", kind),
			);
			pause.release();
			await host.waitForIdle();
			expect(harness.session.messages.filter((message) => message.role !== "system").map(getMessageText)).toEqual([
				"first",
				"first done",
				"A",
				"A done",
				"B",
				"B done",
			]);
		},
	);

	it.each(["nextTurn", "context"] as const)("applies a settled %s note at the call after user A", async (mode) => {
		let duringEmission: string[] | undefined;
		const { host, harness } = await fixture({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", () => {
						if (duringEmission) return;
						pi.sendUserMessage("A");
						pi.sendMessage(
							{ customType: "note", content: "B", display: true },
							mode === "nextTurn" ? { deliverAs: "nextTurn", triggerTurn: true } : { triggerTurn: false },
						);
						duringEmission = host.admissions.map(inputText);
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first done"), fauxAssistantMessage("A done")]);
		await host.port!.run([user("first", "prompt")], () => true);
		await host.waitForIdle();
		expect(harness.session.messages.filter((message) => message.role !== "system").map(getMessageText)).toEqual([
			"first",
			"first done",
			...(mode === "nextTurn" ? ["A", "B"] : ["B", "A"]),
			"A done",
		]);
		expect(duringEmission).toEqual(["B"]);
	});

	it.each(["accepted", "completed"] as const)(
		"matches direct custom error reporting for a deferred ticket's rejected %s leg",
		async (leg) => {
			let returned = false;
			const { host, harness } = await fixture({
				extensionFactories: [
					(pi) => {
						pi.on("agent_settled", async () => {
							await harness.session.sendCustomMessage(
								{ customType: "note", content: "note", display: true },
								{ triggerTurn: true },
							);
							returned = true;
						});
					},
				],
			});
			const reported = vi.fn();
			harness.session.extensionRunner.onError(reported);
			const refused = deferred<void>();
			const accepted = deferred<"queued">();
			vi.spyOn(host, "admit").mockImplementationOnce(() => {
				if (leg === "accepted") accepted.reject(new Error("admission refused"));
				else accepted.resolve("queued");
				return { accepted: accepted.promise, delivered: Promise.resolve(), completed: refused.promise };
			});
			void refused.promise.catch(() => {}); // Like the test host, own the ticket even when pi does not observe it.
			harness.setResponses([fauxAssistantMessage("done")]);
			await host.port!.run([user("first", "prompt")], () => true);
			if (leg === "completed") refused.reject(new Error("completion refused"));
			else refused.resolve();
			await refused.promise.catch(() => {});
			expect(returned).toBe(true);
			if (leg === "completed") expect(reported).not.toHaveBeenCalled();
			else
				expect(reported).toHaveBeenCalledExactlyOnceWith({
					extensionPath: "<runtime>",
					event: "send_message",
					error: "admission refused",
				});
		},
	);

	it.each(["steer", "followUp", "sendUserMessage"] as const)(
		"matches direct error reporting when deferred %s preparation prevents delivery",
		async (kind) => {
			let disposition: string | undefined;
			const { host, harness } = await fixture({
				extensionFactories: [
					(pi) => {
						pi.on("input", (event) =>
							event.text === "note" && kind === "steer" ? { action: "handled" } : { action: "continue" },
						);
						pi.on("agent_settled", async () => {
							if (kind !== "steer") vi.spyOn(harness.session, "model", "get").mockReturnValue(undefined);
							if (kind === "sendUserMessage") pi.sendUserMessage("note", { deliverAs: "followUp" });
							else disposition = await harness.session[kind]("note");
						});
					},
				],
			});
			const reported = vi.fn();
			harness.session.extensionRunner.onError(reported);
			harness.setResponses([fauxAssistantMessage("done")]);
			await host.port!.run([user("first", "prompt")], () => true);
			await host.waitForIdle();
			if (kind !== "sendUserMessage") expect(disposition).toBe("queued");
			expect(host.actions[0].state).toBe(kind === "steer" ? "cancelled" : "failed");
			if (kind === "steer") expect(reported).not.toHaveBeenCalled();
			else
				expect(reported).toHaveBeenCalledExactlyOnceWith({
					extensionPath: "<runtime>",
					event: kind === "sendUserMessage" ? "send_user_message" : kind,
					error: expect.stringContaining("No model selected."),
				});
			expect(getUserTexts(harness)).toEqual(["first"]);
		},
	);

	it("does not report a deferred followUp that the host cancels after accepting it", async () => {
		const { host, harness } = await fixture({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async () => {
						await harness.session.followUp("note");
					});
				},
			],
		});
		const reported = vi.fn();
		harness.session.extensionRunner.onError(reported);
		const pause = host.pause();
		harness.setResponses([fauxAssistantMessage("done")]);
		await host.port!.run([user("first", "prompt")], () => true);
		const { ticket } = host.actions[0];
		await expect(ticket.accepted).resolves.toBe("queued");
		host.suspend("dispose");
		pause.release();
		await expect(ticket.completed).rejects.toThrow("cleared before delivery");
		await host.waitForIdle();
		expect(reported).not.toHaveBeenCalled();
	});

	it("finishes the host's started input when the prompt's preflight callback throws", async () => {
		const { host, harness } = await fixture();
		harness.setResponses([fauxAssistantMessage("first done"), fauxAssistantMessage("later done")]);
		const error = new Error("cannot report started");
		const preflightResult = vi.fn(() => {
			throw error;
		});
		await expect(harness.session.prompt("first", { preflightResult })).rejects.toBe(error);
		expect(preflightResult.mock.calls).toEqual([["started"]]);
		await expect(host.actions[0].ticket.completed).resolves.toBeUndefined();
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		await host.waitForIdle();
		await harness.session.prompt("later");
		expect(harness.session.messages.filter((message) => message.role !== "system").map(getMessageText)).toEqual([
			"first",
			"first done",
			"later",
			"later done",
		]);
	});

	it("lets a host command wait for idle without joining its own queue", async () => {
		const { host, harness, running, release } = await waiting();
		const completed = deferred();
		const join = vi.spyOn(host, "waitForIdle");
		host.commands.set("/idle", async () => {
			await harness.session.waitForIdle();
			completed.resolve();
		});
		try {
			await harness.session.prompt("/idle", { streamingBehavior: "followUp" });
		} finally {
			release.resolve();
		}
		await Promise.all([running, completed.promise]);
		expect(join).not.toHaveBeenCalled();
		expect(harness.session.messages.filter((message) => message.role === "custom").map(getMessageText)).toEqual([
			"/idle",
		]);
		expect(getUserTexts(harness)).toEqual(["start"]);
	});

	it("lets an awaited agent_settled listener wait for idle", async () => {
		let returned = false;
		const { host, harness } = await fixture({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async () => {
						await harness.session.waitForIdle();
						returned = true;
					});
				},
			],
		});
		const join = vi.spyOn(host, "waitForIdle");
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("run");
		await harness.session.waitForIdle();
		expect(join).not.toHaveBeenCalled();
		expect(returned).toBe(true);
		expect(getAssistantTexts(harness)).toEqual(["done"]);
	});

	it.each(["started", "delivered", "settled"] as const)(
		"reports a throwing %s callback without failing the run or stranding an idle waiter",
		async (callback) => {
			const preparing = deferred();
			const release = deferred();
			const { host, harness } = await fixture({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", async () => {
							preparing.resolve();
							await release.promise;
						});
					},
				],
			});
			const failure = new Error(`${callback} callback failed`);
			const reported: string[] = [];
			harness.session.extensionRunner.onError((error) => reported.push(error.error));
			if (callback === "started") {
				const started = host.started.bind(host);
				host.started = (...args) => {
					started(...args);
					throw failure;
				};
			} else if (callback === "delivered") {
				const delivered = host.delivered.bind(host);
				host.delivered = (...args) => {
					delivered(...args);
					throw failure;
				};
			} else {
				const drain = host.drain.bind(host);
				host.drain = async (point) => {
					await drain(point);
					if (point === "settled") throw failure;
				};
			}
			harness.setResponses([fauxAssistantMessage("done")]);
			const running = harness.session.prompt("run");
			await preparing.promise;
			const idle = harness.session.waitForIdle();
			release.resolve();
			await Promise.all([running, idle]);
			expect(reported).toContainEqual(expect.stringContaining(failure.message));
			expect(harness.session.isIdle).toBe(true);
			expect(getUserTexts(harness)).toEqual(["run"]);
			expect(getAssistantTexts(harness)).toEqual(["done"]);
		},
	);

	it("defers a port append until the pending tool result is in the transcript", async () => {
		const { harness, host, running, release } = await waiting();
		try {
			if (!host.port) throw new Error("missing input port");
			host.port.append({ type: "custom", message: { customType: "notice", content: "later", display: false } });
			expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "custom_message")).toEqual([]);
			expect(harness.session.messages.filter((message) => message.role === "custom")).toEqual([]);
		} finally {
			release.resolve();
			await running;
		}
		expect(
			harness.session.messages.flatMap((message) => {
				if (message.role === "toolResult") return [message.toolName];
				if (message.role === "custom") return [message.customType];
				return [];
			}),
		).toEqual(["wait", "notice"]);
	});

	it("restores tool declarations and flushes held messages when the prepared anchor is removed", async () => {
		const entered = deferred();
		const release = deferred();
		const { harness, host } = await fixture({
			initialActiveToolNames: ["read"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "mask_read",
						label: "Mask read",
						description: "Hide the read declaration",
						parameters: Type.Object({}),
						defaultActive: false,
						prepareLoadout: () => ({ hiddenDeclarations: ["read"] }),
						execute: async () => ({ content: [], details: {} }),
					});
					pi.on("before_agent_start", async (event) => {
						if (event.messageType !== "user" || event.prompt !== "stale") return;
						event.systemPromptOptions.selectedTools.push("mask_read");
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		const { session } = harness;
		harness.setResponses([fauxAssistantMessage("seeded")]);
		await session.prompt("seed");
		await host.waitForIdle();
		host.enqueue(user("stale"), { key: "anchor" });
		await entered.promise;
		try {
			session.recordBashResult("pwd", { output: "/tmp", exitCode: 0, cancelled: false, truncated: false });
			if (!host.port) throw new Error("missing input port");
			host.port.append({ type: "custom", message: { customType: "held", content: "note", display: false } });
			host.removeKey("anchor");
		} finally {
			release.resolve();
			await host.waitForIdle();
		}
		expect(getUserTexts(harness)).toEqual(["seed"]);
		expect(session.messages.slice(-2)).toMatchObject([
			{ role: "bashExecution", command: "pwd" },
			{ role: "custom", customType: "held" },
		]);
		expect(session.getActiveToolNames()).toEqual(["read"]);
		// A new session prompt would reapply the loadout, hiding a stale projection from this check.
		if (!session.agent.transformContext) throw new Error("missing request projection");
		const projected = await session.agent.transformContext(session.messages);
		expect(getCurrentTools(await session.agent.convertToLlm(projected)).map((tool) => tool.name)).toEqual(["read"]);
	});

	it.each(["before", "after"] as const)(
		"keeps tool changes made %s the rejected loadout was applied",
		async (when) => {
			let prepared = false;
			const { harness, host } = await fixture({
				initialActiveToolNames: ["read"],
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", () => {
							if (when === "before") harness.session.setActiveToolsByName(["bash"]);
							prepared = true;
						});
					},
				],
			});
			const committed = await host.port!.run([user("stale")], () => {
				if (!prepared) return true;
				if (when === "after") harness.session.setActiveToolsByName(["bash"]);
				return false;
			});
			expect(committed).toBe(false);
			expect(harness.session.getActiveToolNames()).toEqual(["bash"]);
			expect(getUserTexts(harness)).toEqual([]);
		},
	);

	it.each(["compaction", "branch summary"] as const)(
		"runs queued input on the new context after %s",
		async (operation) => {
			const { harness, host } = await fixture({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
							host.enqueue(user("queued"));
							return { compaction: { summary: "saved history", firstKeptEntryId, tokensBefore } };
						});
						pi.on("session_before_tree", () => {
							host.enqueue(user("queued"));
							return { summary: { summary: "saved history" } };
						});
					},
				],
			});
			const target = harness.sessionManager.appendMessage({
				role: "user",
				content: "older input",
				timestamp: Date.now(),
			});
			harness.sessionManager.appendMessage(fauxAssistantMessage("older answer"));
			harness.sessionManager.appendMessage({ role: "user", content: "recent input", timestamp: Date.now() });
			harness.session.refreshContext();
			let request: string[] = [];
			harness.setResponses([
				(context) => {
					request = context.messages.map(getMessageText);
					return fauxAssistantMessage("answered queued input");
				},
			]);
			if (operation === "compaction") await harness.session.compact();
			else await harness.session.navigateTree(target, { summarize: true });
			await host.waitForIdle();
			expect(request).toContainEqual(expect.stringContaining("saved history"));
			expect(request.at(-1)).toBe("queued");
			expect(getAssistantTexts(harness).at(-1)).toBe("answered queued input");
		},
	);

	it("settles every undelivered ticket when a steering batch fails partway through injection", async () => {
		const { host, harness, running, release } = await waiting();
		const failure = new Error("steering injection failed");
		const steer = harness.session.agent.steer.bind(harness.session.agent);
		const injection = vi
			.spyOn(harness.session.agent, "steer")
			.mockImplementationOnce(steer)
			.mockImplementationOnce(() => {
				throw failure;
			});
		host.steerAll = true;
		const delivered = host.enqueue(user("first steer", "steer"));
		const failed = host.enqueue(user("failed steer", "steer"));
		const last = host.enqueue(user("last steer", "steer"));
		try {
			release.resolve();
			await running;
			await host.waitForIdle();
		} finally {
			injection.mockRestore();
		}
		expect(getUserTexts(harness)).toEqual(["start", "first steer", "last steer"]);
		expect(delivered.delivered.settled).toBe(true);
		await expect(delivered.ticket.delivered).resolves.toBeUndefined();
		await expect(last.ticket.delivered).resolves.toBeUndefined();
		expect(failed.delivered.settled && failed.completed.settled).toBe(true);
		await expect(failed.ticket.delivered).rejects.toBe(failure);
		await expect(failed.ticket.completed).rejects.toBe(failure);
	});

	it.each(["turn_start", "message_start", "message_end"] as const)(
		"drops the taken steering batch after a stop in %s (#253)",
		async (point) => {
			const selected = deferred();
			const releaseTurn = deferred();
			const ended: string[] = [];
			async function pauseDelivery() {
				selected.resolve();
				await releaseTurn.promise;
			}
			const { host, harness, running, release } = await waiting({
				extensionFactories: [
					(pi) => {
						pi.on("turn_start", ({ turnIndex }) => {
							if (point === "turn_start" && turnIndex === 1) return pauseDelivery();
						});
						pi.on("message_start", ({ message }) => {
							if (point === "message_start" && getMessageText(message) === "first taken") return pauseDelivery();
						});
						pi.on("message_end", ({ message }) => {
							const text = getMessageText(message);
							if (message.role === "user") ended.push(text);
							if (point === "message_end" && text === "first taken") return pauseDelivery();
						});
					},
				],
			});
			onTestFinished(() => {
				release.resolve();
				releaseTurn.resolve();
			});
			host.steerAll = true;
			harness.session.agent.steeringMode = "all";
			const provider = vi.spyOn(harness.session.agent, "streamFunction");
			onTestFinished(() => provider.mockRestore());
			await harness.session.steer("first taken");
			await harness.session.steer("second taken");
			release.resolve();
			await selected.promise;
			const stopping = harness.session.abort({ reason: "user-stop" });
			releaseTurn.resolve();
			await Promise.all([stopping, running]);
			await host.waitForIdle();

			const persisted = harness.sessionManager.buildSessionContext().messages;
			expect(persisted.filter((message) => message.role === "user").map(getMessageText)).toEqual(["start"]);
			expect(getUserTexts(harness)).toEqual(["start"]);
			expect(provider).not.toHaveBeenCalled();
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(
				harness
					.eventsOfType("message_start")
					.filter(({ message }) => message.role === "user")
					.map(({ message }) => getMessageText(message)),
			).toEqual(point === "turn_start" ? ["start"] : ["start", "first taken"]);
			expect(ended).toEqual(point === "message_end" ? ["start", "first taken"] : ["start"]);
			expect(
				persisted.filter((message) => message.role === "assistant").map(({ stopReason }) => stopReason),
			).toEqual(["toolUse", "aborted"]);
			expect(persisted.at(-1)).toMatchObject({ role: "assistant", errorMessage: "Request was aborted" });
			expect(harness.eventsOfType("agent_end")).toHaveLength(1);
			expect(harness.eventsOfType("agent_settled")).toMatchObject([{ aborted: true }]);
			expect(harness.session.agent.state.streamingMessage).toBeUndefined();
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			host.resume();
			await harness.session.prompt("resume");
			await host.waitForIdle();
			expect(getUserTexts(harness)).toEqual(["start", "resume"]);
		},
	);

	it("does not hand a steer to the loop if stop arrived during input preparation (#253)", async () => {
		const preparing = deferred();
		const finish = deferred();
		const { host, harness, running, release } = await waiting({
			extensionFactories: [
				(pi) => {
					pi.on("input", async ({ text }) => {
						if (text !== "late steer") return;
						preparing.resolve();
						await finish.promise;
					});
				},
			],
		});
		onTestFinished(() => {
			release.resolve();
			finish.resolve();
		});
		const steer = vi.spyOn(harness.session.agent, "steer");
		try {
			host.enqueue(user("late steer", "steer"));
			release.resolve();
			await preparing.promise;
			const stopping = harness.session.abort({ reason: "user-stop" });
			finish.resolve();
			await Promise.all([stopping, running]);
			await host.waitForIdle();
			expect(steer).not.toHaveBeenCalled();
			expect(getUserTexts(harness)).toEqual(["start"]);
		} finally {
			steer.mockRestore();
		}
	});

	it("drops a context note pending at stop, but still appends a new note", async () => {
		const { host, harness, running, release } = await waiting();
		onTestFinished(() => release.resolve());
		const note = (content: string) => ({ customType: "stop-note", content, display: true });
		await harness.session.sendCustomMessage(note("old"), { triggerTurn: false });
		const stopping = harness.session.abort({ reason: "user-stop" });
		await harness.session.sendCustomMessage(note("new"), { triggerTurn: false });
		release.resolve();
		await Promise.all([stopping, running]);
		await host.waitForIdle();
		const messages = harness.sessionManager.buildSessionContext().messages;
		expect(messages.filter((message) => message.role === "custom").map(getMessageText)).toEqual(["new"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
	});

	it("reports a throwing suspend callback and still aborts the controlled run", async () => {
		const { host, harness, running, release } = await waiting();
		const failure = new Error("suspend callback failed");
		const reported: string[] = [];
		harness.session.extensionRunner.onError((error) => reported.push(error.error));
		vi.spyOn(host, "suspend").mockImplementationOnce(() => {
			throw failure;
		});
		const stopping = harness.session.abort();
		release.resolve();
		const outcomes = await Promise.allSettled([stopping, running]);
		expect(outcomes).toEqual([
			{ status: "fulfilled", value: undefined },
			{ status: "fulfilled", value: undefined },
		]);
		expect(reported).toContainEqual(expect.stringContaining(failure.message));
		expect(harness.eventsOfType("agent_settled")).toMatchObject([{ aborted: true }]);
	});

	it("dispatches extension commands before host admission and rejects them as queued input", async () => {
		const commands: string[] = [];
		const { host, harness, running, release } = await waiting({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("inspect", {
						description: "Inspect",
						handler: async (args) => {
							commands.push(args);
						},
					});
				},
			],
		});
		const preflightResult = vi.fn();
		try {
			await harness.session.prompt("/inspect now", { preflightResult });
			expect(commands).toEqual(["now"]);
			expect(preflightResult).toHaveBeenCalledWith("handled");
			await expect(harness.session.steer("/inspect")).rejects.toThrow("cannot be queued");
			await expect(harness.session.followUp("/inspect")).rejects.toThrow("cannot be queued");
			expect(host.admissions.map(inputText)).toEqual(["start"]);
			await harness.session.sendUserMessage("/inspect literal", {
				deliverAs: "steer",
				expandPromptTemplates: false,
			});
		} finally {
			release.resolve();
			await running;
		}
		expect(getUserTexts(harness)).toEqual(["start", "/inspect literal"]);
		expect(commands).toEqual(["now"]);
	});

	it("requires streamingBehavior only when the input handler does not consume the prompt", async () => {
		const { harness, host, running, release } = await waiting({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => {
						if (text === "consume") return { action: "handled" };
					});
				},
			],
		});
		const preflightResult = vi.fn();
		try {
			await expect(harness.session.prompt("extra")).rejects.toThrow("Specify streamingBehavior");
			expect(host.admissions.map(inputText)).toEqual(["start"]);
			await harness.session.prompt("consume", { preflightResult });
			expect(preflightResult.mock.calls).toEqual([["handled"]]);
			expect(host.admissions.map(inputText)).toEqual(["start"]);
		} finally {
			release.resolve();
			await running;
		}
		expect(getUserTexts(harness)).toEqual(["start"]);
	});

	it("delivers a transformed prompt once when streaming ends during its input handler", async () => {
		const handlerEntered = deferred();
		const inputs: string[] = [];
		const releaseHandler = deferred();
		const { host, harness, running, release } = await waiting({
			extensionFactories: [
				(pi) => {
					pi.on("input", async ({ text }) => {
						inputs.push(text);
						if (text !== "extra") return;
						handlerEntered.resolve();
						await releaseHandler.promise;
						return { action: "transform", text: "transformed extra" };
					});
				},
			],
		});
		const delivered = vi.spyOn(host, "delivered");
		harness.appendResponses([fauxAssistantMessage("extra done")]);
		const submitted = harness.session.prompt("extra");
		try {
			await Promise.race([handlerEntered.promise, submitted]);
			release.resolve();
			await running;
		} finally {
			release.resolve();
			releaseHandler.resolve();
			await Promise.all([running, submitted]);
		}
		await host.waitForIdle();

		expect(inputs).toEqual(["start", "extra"]);
		expect(delivered.mock.calls.map(([, message]) => getMessageText(message))).toEqual(["transformed extra"]);
		expect(getUserTexts(harness)).toEqual(["start", "transformed extra"]);
		expect(getAssistantTexts(harness)).toEqual(["", "original done", "extra done"]);
	});

	it("does not enter the start hook after a user stop during pre-prompt compaction", async () => {
		const entered = deferred();
		const release = deferred();
		const { harness, host } = await fixture({
			models: [{ id: "small", contextWindow: 2048, maxTokens: 100 }],
			settings: { compaction: { enabled: false, reserveTokens: 1024, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async () => {
						entered.resolve();
						await release.promise;
						return { cancel: true };
					});
				},
			],
		});
		const { session } = harness;
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("long ".repeat(1100))]);
		await session.prompt("older input");
		await session.prompt("recent input");
		await host.waitForIdle();
		harness.settingsManager.setCompactionEnabled(true);
		const hook = vi.spyOn(session.extensionRunner, "emitBeforeAgentStart");
		const running = host.port!.run([user("interrupted input")], () => !host.suspension);
		const outcome = running.catch((error: unknown) => error);
		try {
			expect(await Promise.race([entered.promise.then(() => "entered"), outcome.then(() => "finished")])).toBe(
				"entered",
			);
			const stopping = session.abort({ reason: "user-stop" });
			release.resolve();
			await stopping;
			await outcome;
			expect(hook).not.toHaveBeenCalled();
			expect(getUserTexts(harness)).toEqual(["older input", "recent input"]);
			expect(harness.faux.state.callCount).toBe(2);
		} finally {
			release.resolve();
			await outcome;
			hook.mockRestore();
		}
	});

	it("holds a follow-up through the abort and end of manual compaction", async () => {
		const { harness, host } = await fixture({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "saved history", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		const entered = deferred();
		const release = deferred();
		let request: string[] = [];
		harness.setResponses([
			fauxAssistantMessage("older answer"),
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("interrupted");
			},
			(context) => {
				request = context.messages.map(getMessageText);
				return fauxAssistantMessage("answered follow-up");
			},
		]);
		await harness.session.prompt("older input");
		await host.waitForIdle();
		const running = host.port!.run([user("active", "prompt")], () => true);
		await entered.promise;
		const run = vi.spyOn(host.port!, "run");
		let runsAtEnd: number | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end") runsAtEnd = run.mock.calls.length;
		});
		try {
			await harness.session.followUp("held");
			const compacting = harness.session.compact();
			release.resolve();
			await compacting;
		} finally {
			release.resolve();
			await running;
			await host.waitForIdle();
		}
		expect(runsAtEnd).toBe(0);
		expect(request).toContainEqual(expect.stringContaining("saved history"));
		expect(request.at(-1)).toBe("held");
	});

	it.each(["continue", "handled"] as const)(
		"does not prepare a started host command with a %s input handler",
		async (action) => {
			const { harness, host } = await fixture({
				withConfiguredAuth: false,
				extensionFactories: [
					(pi) => {
						pi.on("input", () => ({ action }));
					},
				],
			});
			host.commands.set("/goal clear", async () => {
				host.goal = "cleared";
			});
			const notDelivered = vi.spyOn(host, "notDelivered");
			const preflightResult = vi.fn();
			await harness.session.prompt("/goal clear", { preflightResult });
			expect(host.goal).toBe("cleared");
			expect(preflightResult).toHaveBeenCalledExactlyOnceWith("started");
			expect(notDelivered).not.toHaveBeenCalled();
			expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		},
	);

	it("starts a direct host command while paused without credentials", async () => {
		const { harness, host } = await fixture({ withConfiguredAuth: false });
		const pause = host.pause();
		onTestFinished(() => pause.release());
		host.commands.set("/goal clear", async () => {
			host.goal = "cleared";
		});
		const run = vi.spyOn(host.port!, "run");
		const notDelivered = vi.spyOn(host, "notDelivered");
		const preflightResult = vi.fn();
		await harness.session.prompt("/goal clear", { preflightResult });
		expect(preflightResult).toHaveBeenCalledExactlyOnceWith("started");
		expect(host.goal).toBe("cleared");
		expect(run).not.toHaveBeenCalled();
		expect(notDelivered).not.toHaveBeenCalled();
	});

	it("rejects an explicitly queued host command without credentials", async () => {
		const { harness, host } = await fixture({ withConfiguredAuth: false });
		const pause = host.pause();
		const command = vi.fn(async () => {});
		host.commands.set("/goal clear", command);
		const notDelivered = vi.spyOn(host, "notDelivered");
		try {
			await expect(harness.session.followUp("/goal clear")).rejects.toThrow("No API key found for faux");
			expect(notDelivered).toHaveBeenCalledExactlyOnceWith(user("/goal clear"), {
				error: expect.objectContaining({ message: expect.stringContaining("No API key found for faux") }),
			});
		} finally {
			pause.release();
			await host.waitForIdle();
		}
		expect(command).not.toHaveBeenCalled();
	});

	it("schedules input admitted after the previous pump returns", async () => {
		const { host, harness } = await fixture();
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		// The completion continuation runs after pump() finds its queue empty.
		await host.admit(user("first")).completed;
		host.admit(user("second"));
		await host.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["first", "second"]);
	});

	it("restores a triggering custom input while suspended for restart", async () => {
		const { host, harness } = await fixture();
		const input = {
			type: "custom",
			message: { customType: "restored", content: "saved note", display: true },
			triggerTurn: true,
		} as const;
		host.suspend("restart");
		host.restore([{ input, priority: "normal" }]);
		expect(host.pending().map((action) => action.input)).toEqual([input]);
		expect(harness.session.messages).toEqual([]);
		harness.setResponses([fauxAssistantMessage("done")]);
		host.resume();
		await host.waitForIdle();
		expect(harness.session.messages.filter((message) => message.role === "custom")).toMatchObject([
			{ customType: "restored", content: "saved note" },
		]);
	});

	it("starts and completes an idle prompt with streamingBehavior", async () => {
		const { harness, host } = await fixture();
		const preflightResult = vi.fn();
		harness.setResponses([fauxAssistantMessage("idle answer")]);
		try {
			await harness.session.prompt("idle", { streamingBehavior: "followUp", preflightResult });
			expect(preflightResult).toHaveBeenCalledExactlyOnceWith("started");
			expect(getAssistantTexts(harness)).toEqual(["idle answer"]);
		} finally {
			await host.waitForIdle();
		}
	});

	it("rejects prompt admission during manual compaction", async () => {
		const { harness, host } = await fixture({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async () => {
						await expect(harness.session.prompt("extra")).rejects.toThrow("compaction is in progress");
						return { cancel: true };
					});
				},
			],
		});
		harness.sessionManager.appendMessage({ role: "user", content: "older", timestamp: Date.now() });
		harness.sessionManager.appendMessage(fauxAssistantMessage("answer"));
		harness.sessionManager.appendMessage({ role: "user", content: "recent", timestamp: Date.now() });
		harness.session.refreshContext();
		await expect(harness.session.compact()).rejects.toThrow("cancelled");
		expect(host.admissions).toEqual([]);
	});

	it("reports consumed prompts, steers and follow-ups as handled without a settled event", async () => {
		const seen: string[] = [];
		const { harness, host } = await fixture({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => {
						seen.push(text);
						return { action: "handled" };
					});
				},
			],
		});
		const preflightResult = vi.fn();
		await harness.session.prompt("consume prompt", { preflightResult });
		expect(preflightResult.mock.calls).toEqual([["handled"]]);
		const pause = host.pause();
		expect(await harness.session.steer("consume steer")).toBe("handled");
		expect(await harness.session.followUp("consume follow-up")).toBe("handled");
		pause.release();
		await host.waitForIdle();
		expect(seen).toEqual(host.admissions.map(inputText));
		expect(harness.eventsOfType("agent_settled")).toHaveLength(0);
		expect(harness.session.messages).toEqual([]);
		for (const action of host.actions) await expect(action.ticket.delivered).rejects.toThrow("handled");
	});

	it.each(["handled", "missing credentials"] as const)(
		"preserves the %s outcome when notDelivered throws",
		async (outcome) => {
			const { host, harness } = await fixture({
				withConfiguredAuth: false,
				extensionFactories: [
					(pi) => {
						pi.on("input", () => {
							if (outcome === "handled") return { action: "handled" };
						});
					},
				],
			});
			const failure = new Error("notDelivered callback failed");
			const reported: string[] = [];
			harness.session.extensionRunner.onError((error) => reported.push(error.error));
			const settle = host.notDelivered.bind(host);
			host.notDelivered = (...args) => {
				settle(...args);
				throw failure;
			};
			// Accept as queued so the caller observes preparation, not just the host's ticket result.
			const pause = host.pause();
			try {
				const steering = harness.session.steer("queued steer");
				if (outcome === "handled") await expect(steering).resolves.toBe("handled");
				else await expect(steering).rejects.toThrow("No API key found");
			} finally {
				pause.release();
				await host.waitForIdle();
			}
			expect(reported).toContainEqual(expect.stringContaining(failure.message));
			expect(harness.eventsOfType("agent_start")).toEqual([]);
			expect(harness.session.messages).toEqual([]);
		},
	);

	it("rejects a prompt without authentication before reporting its disposition", async () => {
		const { harness, host } = await fixture({ withConfiguredAuth: false });
		const preflightResult = vi.fn();
		await expect(harness.session.prompt("no credentials", { preflightResult })).rejects.toThrow("No API key found");
		expect(preflightResult).not.toHaveBeenCalled();
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		await expect(host.actions[0].ticket.delivered).rejects.toThrow("No API key found");
	});

	it("appends context-only notes and delivers nextTurn notes after the next trigger without starting a run", async () => {
		const anchors: string[] = [];
		const { harness, host, running, release } = await waiting({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						anchors.push(event.messageType === "user" ? event.prompt : event.message.customType);
					});
				},
			],
		});
		const message = (text: string) => ({ customType: text, content: text, display: true });
		try {
			await harness.session.sendCustomMessage(message("during"), { triggerTurn: false, deliverAs: "steer" });
			await harness.session.sendCustomMessage(message("first next"), { deliverAs: "nextTurn", triggerTurn: true });
			expect(harness.session.messages.filter((item) => item.role === "custom")).toEqual([]);
		} finally {
			release.resolve();
			await running;
		}
		await host.waitForIdle();
		await harness.session.sendCustomMessage(message("idle"));
		await harness.session.sendCustomMessage(message("second next"), { deliverAs: "nextTurn" });
		await host.waitForIdle();
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		expect(anchors).toEqual(["start"]);
		expect(harness.session.messages.filter((item) => item.role === "custom").map(getMessageText)).toEqual([
			"during",
			"idle",
		]);
		expect(host.pending().map((action) => inputText(action.input))).toEqual(["first next", "second next"]);
		let request: string[] = [];
		harness.appendResponses([
			(context) => {
				request = context.messages.filter((item) => item.role === "user").map(getMessageText);
				return fauxAssistantMessage("next response");
			},
		]);
		await harness.session.prompt("next prompt");
		await host.waitForIdle();
		expect(anchors).toEqual(["start", "next prompt"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
		expect(request).toEqual(["start", "during", "idle", "next prompt", "first next", "second next"]);
		expect(
			harness.session.messages.filter((item) => item.role === "custom" || item.role === "user").map(getMessageText),
		).toEqual(["start", "during", "idle", "next prompt", "first next", "second next"]);
		expect(host.actions.every((action) => action.delivered.settled && action.completed.settled)).toBe(true);
		expect(host.pending()).toEqual([]);
	});

	it("normalizes missing custom content for append, injection and run", async () => {
		const { harness, host, running, release } = await waiting();
		const message = (customType: string) => ({ customType, display: true, content: null as unknown as string });
		try {
			await harness.session.sendCustomMessage(message("injected"), { deliverAs: "steer" });
			await harness.session.sendCustomMessage(message("run"), { deliverAs: "followUp" });
			host.port!.append({ type: "custom", message: message("appended") });
			harness.appendResponses([fauxAssistantMessage("done")]);
		} finally {
			release.resolve();
			await running;
		}
		await host.waitForIdle();
		expect(harness.session.messages.filter((m) => m.role === "custom").map((m) => [m.customType, m.content])).toEqual(
			[
				["appended", []],
				["injected", []],
				["run", []],
			],
		);
	});

	it("integrated trace: public input paths cannot bypass host admission, drains, rejection, and order", async () => {
		const { host, harness, running, release } = await waiting();
		harness.appendResponses([
			fauxAssistantMessage("follow"),
			fauxAssistantMessage("extension"),
			fauxAssistantMessage("custom"),
		]);
		let pause: ReturnType<TestInputController["pause"]>;
		try {
			await harness.session.steer("steer");
			await harness.session.followUp("follow");
			await harness.session.sendUserMessage("extension", { deliverAs: "followUp" });
			await harness.session.sendCustomMessage(
				{ customType: "trace", content: "custom", display: false },
				{ deliverAs: "followUp" },
			);
			expect(host.admissions.map(inputText)).toEqual(["start", "steer", "follow", "extension", "custom"]);
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			pause = host.pause();
		} finally {
			release.resolve();
			await running;
		}
		expect(getUserTexts(harness)).toEqual(["start"]);
		expect(host.drains).toContain("turn_end");
		expect(host.drains).toContain("settled");
		host.removeKey("missing");
		pause.release();
		await host.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["start", "steer", "follow", "extension"]);
		expect(
			harness.session.messages.filter((message) => message.role === "custom" && message.customType === "trace"),
		).toHaveLength(1);
		expect(host.actions.every((action) => action.delivered.settled && action.completed.settled)).toBe(true);
	});
});
