import { Buffer } from "node:buffer";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BashOperations } from "../../src/core/tools/bash.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";
import { TestInputController, user } from "./input-controller-host.ts";

function getEntryTypes(harness: Harness): string[] {
	return harness.sessionManager.getEntries().map((entry) => entry.type);
}

interface ControlledBashInvocation {
	signal: AbortSignal | undefined;
	finish: () => void;
}

function createControlledBashOperations(invocations: ControlledBashInvocation[]): BashOperations {
	return {
		exec: async (_command, _cwd, options) => {
			return await new Promise<{ exitCode: number | null }>((resolve) => {
				invocations.push({
					signal: options.signal,
					finish: () => resolve({ exitCode: 0 }),
				});
			});
		},
	};
}

describe("AgentSession bash and persistence characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("records bash results immediately while idle", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.session.recordBashResult("echo hi", {
			output: "hi",
			exitCode: 0,
			cancelled: false,
			truncated: false,
		});

		expect(harness.session.hasPendingBashMessages).toBe(false);
		expect(harness.session.messages[harness.session.messages.length - 1]?.role).toBe("bashExecution");
		expect(getEntryTypes(harness)).toContain("message");
	});

	it("defers bash results while streaming and flushes them before the next prompt", async () => {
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
		const harness = await createHarness({ tools: [waitTool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("after flush"),
		]);

		const sawToolStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "tool_execution_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const firstPrompt = harness.session.prompt("start");
		await sawToolStart;
		harness.session.recordBashResult("echo hi", {
			output: "hi",
			exitCode: 0,
			cancelled: false,
			truncated: false,
		});

		expect(harness.session.hasPendingBashMessages).toBe(true);
		expect(harness.session.messages.some((message) => message.role === "bashExecution")).toBe(false);

		releaseToolExecution?.();
		await firstPrompt;

		expect(harness.session.hasPendingBashMessages).toBe(false);
		expect(harness.session.messages.some((message) => message.role === "bashExecution")).toBe(true);

		await harness.session.prompt("next turn");

		expect(harness.session.hasPendingBashMessages).toBe(false);
		expect(harness.session.messages.some((message) => message.role === "bashExecution")).toBe(true);
		expect(getEntryTypes(harness).filter((type) => type === "message").length).toBeGreaterThan(0);
	});

	it.each(["flush only", "run and flush"] as const)(
		"settles and preserves the first error when %s fail",
		async (failure) => {
			const refusal = new Error("session_already_active: fixture lease");
			const runError = new Error("could not persist assistant response");
			const tool: AgentTool = {
				name: "record",
				label: "Record",
				description: "Record a bash result while the agent is running",
				parameters: Type.Object({}),
				execute: async () => {
					harness.session.recordBashResult("echo held", {
						output: "held",
						exitCode: 0,
						cancelled: false,
						truncated: false,
					});
					return { content: [], details: {} };
				},
			};
			const harness = await createHarness({ tools: [tool] });
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("record", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const { session, sessionManager } = harness;
			const appendMessage = sessionManager.appendMessage.bind(sessionManager);
			const append = vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
				if (message.role === "bashExecution") throw refusal;
				if (failure === "run and flush" && message.role === "assistant" && session.hasPendingBashMessages)
					throw runError;
				return appendMessage(message);
			});
			try {
				await expect(session.prompt("start")).rejects.toBe(failure === "flush only" ? refusal : runError);
				expect(session.isIdle).toBe(true);
				expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: false }]);
				await session.abort();
				await expect(session.prompt("still held")).rejects.toBe(refusal);
				expect(session.isIdle).toBe(true);
				await session.abort();
				expect(session.hasPendingBashMessages).toBe(true);
				expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
			} finally {
				append.mockRestore();
			}

			const afterRefusal = harness.events.length;
			harness.setResponses([fauxAssistantMessage("after release")]);
			await session.prompt("released");
			expect(getUserTexts(harness)).toEqual(["start", "released"]);
			expect(
				sessionManager
					.getEntries()
					.filter((entry) => entry.type === "message" && entry.message.role === "bashExecution"),
			).toHaveLength(1);
			expect(session.hasPendingBashMessages).toBe(false);
			expect(
				harness.events
					.slice(afterRefusal)
					.map(({ type }) => type)
					.filter((type) => type === "agent_start" || type === "agent_end" || type === "agent_settled"),
			).toEqual(["agent_start", "agent_end", "agent_settled"]);
		},
	);

	it.each(["invalid controlled start", "failed preparation"] as const)(
		"releases an existing idle waiter when a pending bash write is refused after %s",
		async (exit) => {
			const refusal = new Error("session_already_active: fixture lease");
			const preparationError = new Error("could not prepare the run");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const host = new TestInputController();
			const harness = await createHarness({ inputController: host });
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			const prepare = session.extensionRunner.emitBeforeAgentStart.bind(session.extensionRunner);
			const preparation = vi
				.spyOn(session.extensionRunner, "emitBeforeAgentStart")
				.mockImplementationOnce(async (...args) => {
					entered.resolve();
					await release.promise;
					if (exit === "failed preparation") throw preparationError;
					return prepare(...args);
				});
			const append = vi.spyOn(sessionManager, "appendMessage").mockImplementation(() => {
				throw refusal;
			});
			const started = vi.spyOn(host, "started");
			try {
				const port = host.port;
				if (!port) throw new Error("missing input port");
				let valid = true;
				const running = port.run([user("pending", "prompt")], () => valid);
				await entered.promise;
				session.recordBashResult("echo held", { output: "held", exitCode: 0, cancelled: false, truncated: false });
				expect(session.isIdle).toBe(false);
				const idle = session.waitForIdle();
				valid = false;
				release.resolve();
				await expect(running).rejects.toBe(exit === "failed preparation" ? preparationError : refusal);
				expect(await Promise.race([idle, "idle waiter still pending"])).toBeUndefined();
				expect(session.isIdle).toBe(true);
				expect(append).toHaveBeenCalledTimes(1);
				expect(session.hasPendingBashMessages).toBe(true);
				expect(started).not.toHaveBeenCalled();
				expect(harness.eventsOfType("agent_settled")).toEqual([]);
			} finally {
				release.resolve();
				started.mockRestore();
				append.mockRestore();
				preparation.mockRestore();
			}
		},
	);

	it("does not mark hosted input started when recording the selected effort is refused", async () => {
		const host = new TestInputController();
		const harness = await createHarness({ inputController: host, models: [{ id: "reasoner", reasoning: true }] });
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		sessionManager.appendThinkingLevelChange("off");
		const refusal = new Error("session_already_active: fixture lease");
		const append = vi.spyOn(sessionManager, "appendThinkingLevelChange").mockImplementation(() => {
			throw refusal;
		});
		const started = vi.spyOn(host, "started");
		try {
			expect(() => session.setThinkingLevel("low")).toThrow(refusal);
			const action = host.enqueue(user("held input", "prompt"));
			await expect(action.ticket.accepted).rejects.toBe(refusal);
			await expect(action.ticket.completed).rejects.toBe(refusal);
			await host.waitForIdle();
			expect(started).not.toHaveBeenCalled();
			expect(getUserTexts(harness)).toEqual([]);
			expect(session.isIdle).toBe(true);
			expect(harness.eventsOfType("agent_settled")).toEqual([]);
			append.mockRestore();

			harness.setResponses([fauxAssistantMessage("after release")]);
			const again = host.enqueue(user("held input", "prompt"));
			await expect(again.ticket.completed).resolves.toBeUndefined();
			await host.waitForIdle();
			expect(started).toHaveBeenCalledExactlyOnceWith([again.input]);
			expect(getUserTexts(harness)).toEqual(["held input"]);
		} finally {
			append.mockRestore();
			started.mockRestore();
		}
	});

	it("releases an existing idle waiter when an agent_settled subscriber throws", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);
		const { session } = harness;
		const listenerError = new Error("settlement listener failed");
		let idle: Promise<void> | undefined;
		const unsubscribe = session.subscribe(({ type }) => {
			if (type === "agent_start") idle = session.waitForIdle();
			if (type === "agent_settled") throw listenerError;
		});
		try {
			await expect(session.prompt("start")).rejects.toBe(listenerError);
			expect(idle).toBeDefined();
			expect(await Promise.race([idle, "idle waiter still pending"])).toBeUndefined();
			expect(session.isIdle).toBe(true);
		} finally {
			unsubscribe();
		}
	});

	it("restores refused local next-turn notes ahead of newer notes without repeating them", async () => {
		const harness = await createHarness({ models: [{ id: "reasoner", reasoning: true }] });
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		sessionManager.appendThinkingLevelChange("off");
		const note = (content: string) =>
			session.sendCustomMessage({ customType: "note", content, display: false }, { deliverAs: "nextTurn" });
		await note("first");
		await note("second");
		const refusal = new Error("session_already_active: fixture lease");
		const append = vi.spyOn(sessionManager, "appendThinkingLevelChange").mockImplementation(() => {
			throw refusal;
		});
		try {
			expect(() => session.setThinkingLevel("low")).toThrow(refusal);
			let newerNote: Promise<void> | undefined;
			append.mockImplementationOnce(() => {
				newerNote = note("newer");
				throw refusal;
			});
			await expect(session.prompt("held")).rejects.toBe(refusal);
			await newerNote;
			await expect(session.prompt("still held")).rejects.toBe(refusal);
			expect(getUserTexts(harness)).toEqual([]);
		} finally {
			append.mockRestore();
		}

		harness.setResponses([fauxAssistantMessage("released"), fauxAssistantMessage("done")]);
		await session.prompt("released");
		await session.prompt("next");
		expect(getUserTexts(harness)).toEqual(["released", "next"]);
		expect(
			sessionManager.getEntries().flatMap((entry) => (entry.type === "custom_message" ? [entry.content] : [])),
		).toEqual(["first", "second", "newer"]);
	});

	it("retries only the unwritten suffix of pending Bash results after a partial flush", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("released")]);
		const { session, sessionManager } = harness;
		const unsubscribe = session.subscribe(({ type }) => {
			if (type !== "agent_start") return;
			unsubscribe();
			for (const command of ["echo first", "echo second"]) {
				session.recordBashResult(command, { output: command, exitCode: 0, cancelled: false, truncated: false });
			}
		});
		const recordedBash = () =>
			sessionManager
				.getEntries()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "bashExecution" ? [entry.message.command] : [],
				);
		const refusal = new Error("session_already_active: fixture lease");
		const appendMessage = sessionManager.appendMessage.bind(sessionManager);
		const append = vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
			if (message.role === "bashExecution" && message.command === "echo second") throw refusal;
			return appendMessage(message);
		});
		try {
			await expect(session.prompt("start")).rejects.toBe(refusal);
			expect(session.isIdle).toBe(true);
			expect(session.hasPendingBashMessages).toBe(true);
			expect(recordedBash()).toEqual(["echo first"]);
		} finally {
			unsubscribe();
			append.mockRestore();
		}

		await session.prompt("released");
		expect(session.hasPendingBashMessages).toBe(false);
		expect(recordedBash()).toEqual(["echo first", "echo second"]);
		expect(
			session.messages.flatMap((message) => (message.role === "bashExecution" ? [message.command] : [])),
		).toEqual(["echo first", "echo second"]);
	});

	it.each(["prompt", "second note"] as const)(
		"reconciles saved context and local notes after refusal of the %s",
		async (refused) => {
			const harness = await createHarness();
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			for (const content of ["note one", "note two", "note three"]) {
				await session.sendCustomMessage({ customType: "note", content, display: false }, { deliverAs: "nextTurn" });
			}
			const error = new Error("session_already_active: fixture lease");
			const appendMessage = sessionManager.appendMessage.bind(sessionManager);
			const append = vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
				if (message.role === "assistant" || (refused === "prompt" && message.role === "user")) throw error;
				return appendMessage(message);
			});
			const appendCustomMessage = sessionManager.appendCustomMessageEntry.bind(sessionManager);
			const appendCustom = vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementation((...args) => {
				if (refused === "second note" && args[1] === "note two") throw error;
				return appendCustomMessage(...args);
			});
			try {
				await expect(session.prompt("first prompt")).rejects.toBe(error);
			} finally {
				appendCustom.mockRestore();
				append.mockRestore();
			}
			const contextAfterRefusal = [...session.messages];
			const savedAfterRefusal = sessionManager.buildSessionProjection().messages;
			const request: string[] = [];
			harness.setResponses([
				(context) => {
					request.push(...context.messages.filter(({ role }) => role === "user").map(getMessageText));
					return fauxAssistantMessage("done");
				},
			]);
			await session.prompt("second prompt");
			expect
				.soft(request)
				.toEqual(
					refused === "prompt"
						? ["second prompt", "note one", "note two", "note three"]
						: ["first prompt", "note one", "second prompt", "note two", "note three"],
				);
			expect(contextAfterRefusal).toEqual(savedAfterRefusal);
			expect(
				sessionManager.getEntries().flatMap((entry) => (entry.type === "custom_message" ? [entry.content] : [])),
			).toEqual(["note one", "note two", "note three"]);
		},
	);

	it.each(["append refused", "preparation and append refused", "listener threw"] as const)(
		"preserves only pending custom messages without saved entries when %s",
		async (failure) => {
			const harness = await createHarness();
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			const refused = new Error("session_already_active: fixture lease");
			const preparation = new Error("preparation failed");
			const listenerError = new Error("listener failed after custom append");
			const prepare = session.extensionRunner.emitBeforeAgentStart.bind(session.extensionRunner);
			vi.spyOn(session.extensionRunner, "emitBeforeAgentStart").mockImplementationOnce(async (...args) => {
				for (const content of ["custom one", "custom two", "custom three"]) {
					await session.sendCustomMessage({ customType: "note", content, display: false }, { triggerTurn: false });
				}
				if (failure === "preparation and append refused") throw preparation;
				return prepare(...args);
			});
			const appendCustomMessage = sessionManager.appendCustomMessageEntry.bind(sessionManager);
			const appendCustom = vi.spyOn(sessionManager, "appendCustomMessageEntry").mockImplementation((...args) => {
				if (failure !== "listener threw" && args[1] === "custom two") throw refused;
				return appendCustomMessage(...args);
			});
			const unsubscribe = session.subscribe((event) => {
				if (failure !== "listener threw" || event.type !== "message_end" || event.message.role !== "custom") return;
				if (event.message.content === "custom one") throw listenerError;
			});
			const saved = () =>
				sessionManager.getEntries().flatMap((entry) => (entry.type === "custom_message" ? [entry.content] : []));
			try {
				const expected =
					failure === "listener threw" ? listenerError : failure === "append refused" ? refused : preparation;
				await expect(session.prompt("held")).rejects.toBe(expected);
				expect(saved()).toEqual(["custom one"]);
			} finally {
				appendCustom.mockRestore();
				unsubscribe();
			}

			harness.setResponses([fauxAssistantMessage("released")]);
			await session.prompt("released");
			expect(saved()).toEqual(["custom one", "custom two", "custom three"]);
		},
	);

	it("delivers a hosted note once when its controller resubmits it after a refused prompt", async () => {
		const host = new TestInputController();
		const harness = await createHarness({ inputController: host });
		harnesses.push(harness);
		const { sessionManager } = harness;
		const port = host.port!;
		const note = {
			type: "custom",
			behavior: "nextTurn",
			message: { customType: "note", content: "hosted note", display: false },
		} as const;
		const refusal = new Error("session_already_active: fixture lease");
		const appendMessage = sessionManager.appendMessage.bind(sessionManager);
		const append = vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
			if (message.role === "assistant" || message.role === "user") throw refusal;
			return appendMessage(message);
		});
		try {
			await expect(port.run([user("refused hosted prompt"), note], () => true)).rejects.toBe(refusal);
		} finally {
			append.mockRestore();
		}
		let request: string[] = [];
		harness.setResponses([
			(context) => {
				request = context.messages.filter(({ role }) => role === "user").map(getMessageText);
				return fauxAssistantMessage("done");
			},
		]);
		await expect(port.run([user("released"), note], () => true)).resolves.toBe(true);
		expect(request).toEqual(["released", "hosted note"]);
		expect(sessionManager.getEntries().filter((entry) => entry.type === "custom_message")).toHaveLength(1);
	});

	it.each(["error", "aborted"] as const)(
		"keeps context intact when a run reports %s without throwing",
		async (stopReason) => {
			const harness = await createHarness({ settings: { retry: { enabled: false } } });
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			harness.setResponses([fauxAssistantMessage("previous answer")]);
			await session.prompt("previous prompt");
			await session.sendCustomMessage(
				{ customType: "note", content: "queued note", display: false },
				{ deliverAs: "nextTurn" },
			);
			harness.setResponses([
				stopReason === "error"
					? fauxAssistantMessage("provider output", { stopReason, errorMessage: "fixture provider error" })
					: fauxAssistantMessage("x".repeat(20_000)),
			]);
			let deliveredNote: unknown;
			let abortRequested = false;
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "message_end" && event.message.role === "custom") deliveredNote = event.message;
				if (
					stopReason === "aborted" &&
					!abortRequested &&
					event.type === "message_update" &&
					event.message.role === "assistant"
				) {
					abortRequested = true;
					void session.abort();
				}
			});
			try {
				await expect(session.prompt("current prompt")).resolves.toBeUndefined();
			} finally {
				unsubscribe();
			}
			expect(deliveredNote).toBeDefined();
			expect(session.messages.find(({ role }) => role === "custom")).toBe(deliveredNote);
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason });
			expect(getUserTexts(harness)).toEqual(["previous prompt", "current prompt"]);
			expect(sessionManager.getEntries().filter((entry) => entry.type === "custom_message")).toHaveLength(1);
		},
	);

	it("restores an unsaved local note when a refused prompt is followed by a saved error reply", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		await session.sendCustomMessage(
			{ customType: "note", content: "held note", display: false },
			{ deliverAs: "nextTurn" },
		);
		const refusal = new Error("session_already_active: fixture lease");
		const appendMessage = sessionManager.appendMessage.bind(sessionManager);
		const append = vi.spyOn(sessionManager, "appendMessage").mockImplementation((message) => {
			if (message.role === "user") throw refusal;
			return appendMessage(message);
		});
		try {
			await expect(session.prompt("refused prompt")).resolves.toBeUndefined();
		} finally {
			append.mockRestore();
		}
		const contextAfterRefusal = [...session.messages];
		const savedAfterRefusal = sessionManager.buildSessionProjection().messages;
		expect(savedAfterRefusal.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: refusal.message,
		});

		let request: string[] = [];
		harness.setResponses([
			(context) => {
				request = context.messages.filter(({ role }) => role === "user").map(getMessageText);
				return fauxAssistantMessage("done");
			},
		]);
		await session.prompt("released");
		expect.soft(request).toEqual(["released", "held note"]);
		expect(contextAfterRefusal).toEqual(savedAfterRefusal);
		expect(sessionManager.getEntries().filter((entry) => entry.type === "custom_message")).toHaveLength(1);
	});

	it.each(["stop", "error", "aborted"] as const)(
		"does not send a saved next-turn note twice after a %s response",
		async (stopReason) => {
			const harness = await createHarness({ settings: { retry: { enabled: false } } });
			harnesses.push(harness);
			const { session, sessionManager } = harness;
			const note = "saved note";
			await session.sendCustomMessage(
				{ customType: "note", content: note, display: false },
				{ deliverAs: "nextTurn" },
			);
			let nextRequest: string[] = [];
			harness.setResponses([
				stopReason === "aborted"
					? fauxAssistantMessage("x".repeat(20_000))
					: fauxAssistantMessage("first reply", {
							stopReason,
							errorMessage: stopReason === "error" ? "fixture provider error" : undefined,
						}),
				(context) => {
					nextRequest = context.messages.filter(({ role }) => role === "user").map(getMessageText);
					return fauxAssistantMessage("second reply");
				},
			]);
			const unsubscribe = session.subscribe((event) => {
				if (stopReason === "aborted" && event.type === "message_update" && event.message.role === "assistant") {
					unsubscribe();
					void session.abort();
				}
			});
			try {
				await expect(session.prompt("first prompt")).resolves.toBeUndefined();
			} finally {
				unsubscribe();
			}
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason });
			await session.prompt("second prompt");
			expect(nextRequest).toEqual(["first prompt", note, "second prompt"]);
			expect(sessionManager.getEntries().filter((entry) => entry.type === "custom_message")).toHaveLength(1);
		},
	);

	it("executes bash commands and records the result", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		const result = await harness.session.executeBash("printf 'hello'");

		expect(result.output).toContain("hello");
		expect(harness.session.messages[harness.session.messages.length - 1]?.role).toBe("bashExecution");
	});

	it("cancels running bash commands with abortBash", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const operations: BashOperations = {
			exec: async (_command, _cwd, options) => {
				return await new Promise<{ exitCode: number | null }>((_resolve, reject) => {
					options.signal?.addEventListener(
						"abort",
						() => {
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				});
			},
		};

		const bashPromise = harness.session.executeBash("sleep", undefined, { operations });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(harness.session.isBashRunning).toBe(true);
		harness.session.abortBash();

		const result = await bashPromise;
		expect(result.cancelled).toBe(true);
		expect(harness.session.isBashRunning).toBe(false);
	});

	it("keeps newer bash execution tracked when an older execution finishes", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const invocations: ControlledBashInvocation[] = [];
		const operations = createControlledBashOperations(invocations);

		const firstBash = harness.session.executeBash("first", undefined, { operations });
		const secondBash = harness.session.executeBash("second", undefined, { operations });

		invocations[0].finish();
		const firstResult = await firstBash;
		const runningAfterFirstSettles = harness.session.isBashRunning;

		harness.session.abortBash();
		const secondWasAborted = invocations[1].signal?.aborted;
		invocations[1].finish();
		const secondResult = await secondBash;

		expect(firstResult.cancelled).toBe(false);
		expect(runningAfterFirstSettles).toBe(true);
		expect(secondWasAborted).toBe(true);
		expect(secondResult.cancelled).toBe(true);
		expect(harness.session.isBashRunning).toBe(false);
	});

	it("aborts all active bash executions", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const invocations: ControlledBashInvocation[] = [];
		const operations = createControlledBashOperations(invocations);

		const firstBash = harness.session.executeBash("first", undefined, { operations });
		const secondBash = harness.session.executeBash("second", undefined, { operations });

		harness.session.abortBash();
		const abortedSignals = invocations.map((invocation) => invocation.signal?.aborted);
		for (const invocation of invocations) {
			invocation.finish();
		}
		const results = await Promise.all([firstBash, secondBash]);

		expect(abortedSignals).toEqual([true, true]);
		expect(results.map((result) => result.cancelled)).toEqual([true, true]);
		expect(harness.session.isBashRunning).toBe(false);
	});

	it("persists user, assistant, toolResult, and custom messages in order", async () => {
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				return { content: [{ type: "text", text: `echo:${text}` }], details: { text } };
			},
		};
		const harness = await createHarness({ tools: [echoTool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.sendCustomMessage({
			customType: "note",
			content: "hello",
			display: true,
			details: { a: 1 },
		});
		await harness.session.prompt("start");

		const entries = harness.sessionManager.getEntries();
		// The prompt is declared by the first request, after the queued custom message.
		expect(entries.map((entry) => entry.type)).toEqual([
			"custom_message",
			"message",
			"message",
			"message",
			"message",
			"message",
		]);
		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"custom",
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
	});

	it("does not emit message_end for bash execution messages", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const messageEndRoles: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "message_end") {
				messageEndRoles.push(event.message.role);
			}
		});

		harness.session.recordBashResult("echo hi", {
			output: "hi",
			exitCode: 0,
			cancelled: false,
			truncated: false,
		});

		expect(messageEndRoles).toEqual([]);
	});

	it("persists aborted assistant messages", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("x".repeat(20_000))]);

		const sawMessageUpdate = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "message_update") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("hi");
		await sawMessageUpdate;
		await harness.session.abort();
		await promptPromise;

		const lastEntry = harness.sessionManager.getEntries()[harness.sessionManager.getEntries().length - 1];
		expect(lastEntry?.type).toBe("message");
		if (lastEntry?.type === "message") {
			expect(lastEntry.message.role).toBe("assistant");
			if (lastEntry.message.role === "assistant") {
				expect(lastEntry.message.stopReason).toBe("aborted");
			}
		}
	});

	it("records bash output through custom operations", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const operations: BashOperations = {
			exec: async (_command, _cwd, options) => {
				options.onData(Buffer.from("hello from custom ops"));
				return { exitCode: 0 };
			},
		};

		const result = await harness.session.executeBash("custom", undefined, { operations });

		expect(result.output).toContain("hello from custom ops");
		expect(harness.session.messages[harness.session.messages.length - 1]?.role).toBe("bashExecution");
	});

	it("streams bash output to the callback and session events", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const callbackDeltas: string[] = [];
		const eventUpdates: Array<{ id: string | undefined; delta: string }> = [];
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "bash_execution_update") {
				eventUpdates.push({ id: event.id, delta: event.delta });
			}
		});
		const operations: BashOperations = {
			exec: async (_command, _cwd, options) => {
				options.onData(Buffer.from("hello "));
				options.onData(Buffer.from("world"));
				return { exitCode: 0 };
			},
		};

		await harness.session.executeBash("custom", (delta) => callbackDeltas.push(delta), {
			id: "bash-1",
			operations,
		});
		unsubscribe();

		expect(callbackDeltas).toEqual(["hello ", "world"]);
		expect(eventUpdates).toEqual([
			{ id: "bash-1", delta: "hello " },
			{ id: "bash-1", delta: "world" },
		]);
	});

	// Regression tests for https://github.com/earendil-works/pi/issues/10504
	describe("escape sequences split across output chunks", () => {
		/** Runs a user bash command whose fake shell emits the given chunks; `beforeExit` sees what was streamed by then. */
		async function runChunks(chunks: Array<string | Buffer>, beforeExit?: (streamed: string) => void) {
			const harness = await createHarness();
			harnesses.push(harness);
			const deltas: string[] = [];
			const operations: BashOperations = {
				exec: async (_command, _cwd, options) => {
					for (const chunk of chunks) {
						options.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
					}
					beforeExit?.(deltas.join(""));
					return { exitCode: 0 };
				},
			};
			const result = await harness.session.executeBash("custom", (delta) => deltas.push(delta), { operations });
			const recorded = harness.session.messages[harness.session.messages.length - 1];
			return {
				output: result.output,
				streamed: deltas.join(""),
				recorded: recorded?.role === "bashExecution" ? recorded.output : undefined,
			};
		}

		it("strips a color reset split inside its parameters", async () => {
			const { output, streamed, recorded } = await runChunks(["\x1b[31mERROR: file.py:1\x1b[0", "m\n"]);
			expect(output).toBe("ERROR: file.py:1\n");
			expect(streamed).toBe("ERROR: file.py:1\n");
			expect(recorded).toBe("ERROR: file.py:1\n");
		});

		it("strips a color code split right after ESC", async () => {
			const { output, streamed } = await runChunks(["before\x1b", "[32mafter\n"]);
			expect(output).toBe("beforeafter\n");
			expect(streamed).toBe("beforeafter\n");
		});

		it("strips an OSC sequence split before its terminator", async () => {
			const { output } = await runChunks(["a\x1b]0;window ", "title\x1b", "\\b\n"]);
			expect(output).toBe("ab\n");
		});

		it("flushes an incomplete multi-byte character at the end of output", async () => {
			const { output, streamed } = await runChunks(["ok", Buffer.from("\u00e9").subarray(0, 1)]);
			expect(output).toBe("ok\uFFFD");
			expect(streamed).toBe("ok\uFFFD");
		});

		it("does not hold back output behind a long unterminated sequence", async () => {
			const long = "x".repeat(300);
			let streamedBeforeExit = "";
			await runChunks([`\x1b]${long}`], (streamed) => {
				streamedBeforeExit = streamed;
			});
			expect(streamedBeforeExit).toBe(`]${long}`);
		});
	});
});
