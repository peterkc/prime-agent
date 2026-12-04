import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getSystemMessageText } from "@earendil-works/pi-ai";
import type { ExtensionAPI, InputEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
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

describe("input-controller spike frozen seeds (pi-n5ryg.4.11)", () => {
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
		await harness.session.waitForIdle();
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
			host.enqueue(user("agentmsg_spoof"));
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
			harness.appendResponses([fauxAssistantMessage("kept"), fauxAssistantMessage("spoof")]);
		} finally {
			release.resolve();
		}
		await running;
		await harness.session.waitForIdle();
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
		await harness.session.waitForIdle();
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
		await harness.session.waitForIdle();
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
		await replacement.harness.session.waitForIdle();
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
		await harness.session.waitForIdle();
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
		host.pause();
		const action = host.enqueue(user("hello"));
		transition(action, "selected");
		transition(action, "preparing");
		transition(action, "committing");
		expect(() => transition(action, "queued")).toThrow("transcript proof");
		action.primary = { role: "user", content: "hello", timestamp: Date.now() };
		harness.sessionManager.appendMessage(action.primary);
		harness.session.refreshContext();
		expect(() => transition(action, "queued", { settled: true, transcript: harness.session.messages })).toThrow(
			"durable",
		);
		transition(action, "queued", { settled: true, transcript: [] });
		expect(action.state).toBe("queued");
	});

	it("lifecycle: enforces the complete legal-transition table", async () => {
		const { host } = await fixture();
		host.pause();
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
				const action = host.enqueue(user(`${from}-${to}`));
				action.state = from;
				const change = () => transition(action, to, { settled: true, transcript: [] });
				if ((legal[from] as string[]).includes(to)) expect(change).not.toThrow();
				else expect(change).toThrow("Illegal");
			}
	});

	it("lifecycle: settles each ticket leg at most once", async () => {
		const { host, harness } = await fixture();
		const pause = host.pause();
		harness.setResponses([fauxAssistantMessage("done")]);
		const action = host.enqueue(user("hello"));
		expect(action.accepted.settle("handled")).toBe(false);
		pause.release();
		await harness.session.waitForIdle();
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
				await harness.session.waitForIdle();
				expect(harness.eventsOfType("agent_start")).toHaveLength(runs);
				expect(host.goal).toBe("paused");
				expect(host.pending()).toContain(action);
				host.commands.set("/goal clear", async () => {});
				await harness.session.prompt("/goal clear");
			}
			await action.ticket.completed;
			await harness.session.waitForIdle();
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
				await harness.session.waitForIdle();
				expect(harness.eventsOfType("agent_start")).toHaveLength(runs + 2);
			}
		},
	);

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
		await harness.session.waitForIdle();
		expect(getUserTexts(harness)).toEqual(["start", "steer", "follow", "extension"]);
		expect(
			harness.session.messages.filter((message) => message.role === "custom" && message.customType === "trace"),
		).toHaveLength(1);
		expect(host.actions.every((action) => action.delivered.settled && action.completed.settled)).toBe(true);
	});
});
