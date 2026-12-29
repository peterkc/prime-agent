import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { APP_NAME } from "../src/config.js";
import type { AgentSessionEvent } from "../src/core/agent-session.js";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import type { ExtensionFactory } from "../src/core/extensions/index.js";
import { createAgentConnectionState } from "../src/modes/agent-connection/snapshot.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import {
	formatProgramStatus,
	PROGRAM_STATUS_CLEAR,
	settledRunStatus,
	withOpenDialog,
} from "../src/modes/interactive/program-status.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { createHarness, type HarnessOptions } from "./suite/harness.js";
import { createDeferred } from "./suite/scheduling.js";

function parse(report: string): Record<string, string> {
	expect(report.startsWith("\x1b]7501;") && report.endsWith("\x1b\\")).toBe(true);
	return Object.fromEntries(
		report
			.slice(7, -2)
			.split(":")
			.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
	);
}

const decode = (msg: string | undefined) => Buffer.from(msg ?? "", "base64").toString();

function assistant(stopReason: string, errorMessage?: string): AgentMessage {
	return { role: "assistant", stopReason, errorMessage, content: [] } as unknown as AgentMessage;
}

describe("OSC 7501 program status", () => {
	test("formats each state with the app name and a one-line message within the byte limit", () => {
		expect(PROGRAM_STATUS_CLEAR).toBe("\x1b]7501;state=clear\x1b\\");
		expect(parse(formatProgramStatus({ state: "working" }))).toEqual({ state: "working", app: APP_NAME });
		expect(parse(formatProgramStatus({ state: "blocked", msg: "\x1b[1mPick\x1b[0m\n one\t" }))).toEqual({
			state: "blocked",
			kind: "question",
			app: APP_NAME,
			msg: Buffer.from("Pick one").toString("base64"),
		});
		expect(parse(formatProgramStatus({ state: "error", msg: " \n " }))).toEqual({ state: "error", app: APP_NAME });
		const long = decode(parse(formatProgramStatus({ state: "error", msg: "é".repeat(1500) })).msg);
		expect(long).toBe("é".repeat(1024));
	});

	test("settles a run as done, failed with its error, or idle after an abort", () => {
		expect(settledRunStatus([assistant("error", "boom"), assistant("stop")])).toEqual({ state: "done" });
		expect(settledRunStatus([assistant("error", "boom")])).toEqual({ state: "error", msg: "boom" });
		expect(settledRunStatus([assistant("aborted")])).toEqual({ state: "idle" });
		expect(settledRunStatus([])).toEqual({ state: "idle" });
		expect(withOpenDialog({ state: "working" }, "Pick")).toEqual({ state: "blocked", msg: "Pick" });
		expect(withOpenDialog({ state: "done" }, "Pick")).toEqual({ state: "blocked", msg: "Pick" });
		expect(withOpenDialog({ state: "working" }, undefined)).toEqual({ state: "working" });
	});

	test("reports a working run as waiting while a dialog is open, writing each change once", async () => {
		const { mode, reports, write } = fakeMode();
		mode.setRunStatus({ state: "working" });
		mode.setRunStatus({ state: "working" });
		let answer!: (value: string) => void;
		const dialog = mode.whileDialogOpen("Pick one", new Promise<string>((resolve) => (answer = resolve)));
		expect(decode(parse(write.mock.calls.at(-1)![0]).msg)).toBe("Pick one");
		answer("a");
		await expect(dialog).resolves.toBe("a");
		mode.reportProgramStatus(true);
		mode.setRunStatus({ state: "done" });
		expect(reports()).toEqual(["working", "blocked", "working", "working", "done"]);
		mode.enabled = false;
		mode.setRunStatus({ state: "working" });
		expect(write).toHaveBeenCalledTimes(5);
	});

	test("settles runs, retries and compactions from their events", async () => {
		const { mode, reports, event } = fakeMode();
		const toolTurn = [assistant("toolUse"), { role: "toolResult", isError: true } as unknown as AgentMessage];
		await event({ type: "agent_start" });
		await event({ type: "agent_end", messages: toolTurn });
		await event({ type: "agent_start" });
		mode.streaming = true;
		mode.interruptOrClearInput();
		await event({ type: "agent_end", messages: toolTurn });
		mode.streaming = false;
		await event({ type: "agent_start" });
		await event({ type: "auto_retry_start", delayMs: 1000 });
		await event({ type: "auto_retry_end", success: false, finalError: "overloaded" });
		await event({ type: "auto_retry_start", delayMs: 1000 });
		mode.retryAttempt = 1;
		mode.interruptOrClearInput();
		await event({ type: "auto_retry_end", success: false, finalError: "Retry cancelled" });
		mode.setRunStatus({ state: "done" });
		await event({ type: "compaction_start", reason: "threshold" });
		mode.syncRunStatus({ isCompacting: true }, []);
		await event({ type: "compaction_end", aborted: false, result: {} });
		await event({ type: "compaction_start", reason: "manual" });
		await event({ type: "compaction_end", errorMessage: "Compaction failed", errorSeverity: "error" });
		mode.syncRunStatus({ isCompacting: true });
		await event({ type: "compaction_end", aborted: false, result: {} });
		mode.runAbortRequested = true;
		proto.resetCurrentSessionRenderState.call(mode);
		mode.syncRunStatus({ isStreaming: true });
		await event({ type: "agent_end", messages: [assistant("stop")] });
		mode.syncRunStatus({}, []);
		mode.syncRunStatus({ isStreaming: true });
		mode.syncRunStatus({}, [assistant("error", "lost")]);
		await event({ type: "compaction_start", reason: "manual" });
		await event({ type: "compaction_end", aborted: true });
		// Missed ends: this client's stop, then a run it did not stop, then a compaction outside a run.
		mode.syncRunStatus({ isStreaming: true });
		mode.streaming = true;
		mode.interruptOrClearInput();
		mode.streaming = false;
		for (const step of [{}, { isStreaming: true }, {}]) mode.syncRunStatus(step, [assistant("stop")]);
		await event({ type: "compaction_start", reason: "threshold" });
		mode.syncRunStatus({}, [assistant("stop")]);
		for (const step of [{ isCompacting: true }, {}]) mode.syncRunStatus(step, [assistant("stop")]);
		for (const type of ["compaction_start", "compaction_end", "agent_start"]) await event({ type, aborted: false });
		mode.syncRunStatus({}, [assistant("stop")]);
		const states = "working done working idle working error working idle done working done working error";
		const resyncs = "working idle working done working idle working idle working idle working done";
		expect(reports().join(" ")).toBe(`${states} working idle working done working error working idle ${resyncs}`);
	});

	test("takes the status from snapshots, drops reset dialogs, and writes nothing without a terminal", async () => {
		const { mode, reports, write } = fakeMode();
		mode.syncRunStatus({ isStreaming: true });
		void mode.whileDialogOpen("Lost", new Promise(() => {}));
		mode.resetExtensionUI();
		mode.syncRunStatus({ isStreaming: false, isCompacting: false });
		expect(reports()).toEqual(["working", "blocked", "working", "idle"]);
		setStdoutTTY(false);
		mode.setRunStatus({ state: "working" });
		setStdoutTTY(true);
		proto.stop.call(mode);
		mode.setRunStatus({ state: "done" });
		expect(write.mock.calls.slice(4)).toEqual([[PROGRAM_STATUS_CLEAR]]);
	});
});

const failed = (errorMessage = "overloaded_error") => fauxAssistantMessage("", { stopReason: "error", errorMessage });
const overflow = () => failed("prompt is too long");
const ok = () => fauxAssistantMessage("ok");
const callBig = () => fauxAssistantMessage(fauxToolCall("big", {}), { stopReason: "toolUse" });
const retry = (maxRetries = 3, baseDelayMs = 1) => ({ retry: { enabled: maxRetries > 0, maxRetries, baseDelayMs } });
const compacting = { ...retry(0), compaction: { enabled: true, keepRecentTokens: 1 } };

/** Supplies the summary, so a compaction makes no provider call. */
const summarize: ExtensionFactory = (pi) => {
	pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
		compaction: { summary: "summary", firstKeptEntryId, tokensBefore },
	}));
};

/** Passes a real session's events, in order, to a client and to one behind a worker without run outcomes. */
async function realRun(options: HarnessOptions = {}) {
	const harness = await createHarness(options);
	onTestFinished(harness.cleanup);
	const { session } = harness;
	const client = () => {
		const fake = fakeMode();
		fake.mode.connectionState = { sessionActions: session.getSessionActionSnapshot(), retryAttempt: 0 };
		fake.mode.isAgentStreaming = () => fake.mode.connectionState.isStreaming;
		fake.mode.workingStartedAt = undefined;
		const notified = () => fake.mode.ui.terminal.notify.mock.calls.map(([n]: [{ type: string }]) => n.type);
		return { ...fake, notified };
	};
	const [current, old] = [client(), client()];
	let handled: Promise<unknown> = Promise.resolve();
	session.subscribe((event) => {
		handled = handled.then(async () => {
			await current.event(event);
			await old.event({ ...event, outcome: undefined, cancelled: undefined });
		});
	});
	const on = (type: AgentSessionEvent["type"], action: () => void) => {
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== type) return;
			unsubscribe();
			action();
		});
	};
	const run = async (responses: Parameters<typeof harness.setResponses>[0]) => {
		harness.setResponses(responses);
		await session.prompt("test", { liftUserStop: true });
		await session.waitForIdle();
		await (session as unknown as { _agentEventQueue: Promise<void> })._agentEventQueue;
		await handled;
	};
	/** A first turn for a compaction to summarize, hidden from the clients' reports. */
	const seed = async () => {
		await run([ok()]);
		for (const fake of [current, old]) {
			fake.write.mockClear();
			fake.mode.ui.terminal.notify.mockClear();
			fake.mode.runStatus = { state: "idle" };
			fake.mode.reportedProgramStatus = undefined;
		}
		harness.events.length = 0;
	};
	return { harness, session, current, old, on, run, seed, handled: () => handled };
}

describe("run status of a real session", () => {
	beforeEach(() => {
		vi.stubEnv("TERM_PROGRAM", "ghostty");
		vi.stubEnv("PI_NOTIFICATIONS", "on");
	});

	test.each([
		["a retry that succeeds", retry(), [failed(), failed(), ok()], "done", "completion"],
		["exhausted retries", retry(1), [failed(), failed()], "error", "error"],
		["a failure without a retry", retry(0), [failed()], "error", "error"],
	] as const)("reports %s once (peterkc/prime-agent#278)", async (_name, settings, responses, state, notification) => {
		const { current, run } = await realRun({ settings });
		await run([...responses]);
		expect(current.reports()).toEqual(["working", state]);
		expect(current.notified()).toEqual([notification]);
	});

	test("keeps today's reports behind a worker without run outcomes (peterkc/prime-agent#278)", async () => {
		const { old, run } = await realRun({ settings: retry() });
		await run([failed(), ok()]);
		expect(old.reports()).toEqual(["working", "error", "working", "done"]);
	});

	test("reports an error when the announced retry cannot be prepared (peterkc/prime-agent#278)", async () => {
		const { session, current, run, handled } = await realRun({ settings: retry() });
		vi.spyOn(session.settingsManager, "getProviderRetrySettings").mockImplementation(() => {
			throw new Error("no space left");
		});
		await expect(run([failed()])).rejects.toThrow("no space left");
		await handled();
		expect(session.isRetrying).toBe(false);
		expect(current.reports()).toEqual(["working", "error"]);
		expect(current.notified()).toEqual(["error"]);
	});

	test.each([
		["turns off the first retry", 1, "", { attempt: 0, cancelled: undefined }, "error"],
		[
			"turns off the first retry, then stops in its end",
			1,
			"retry end",
			{ attempt: 0, cancelled: undefined },
			"error",
		],
		["turns off a later retry and stops", 2, "agent end", { attempt: 1, cancelled: true }, "idle"],
	] as const)(
		"ends a retry once when a listener %s (peterkc/prime-agent#278)",
		async (_name, end, stop, sent, state) => {
			const { harness, session, current, on, run } = await realRun({ settings: retry() });
			let ends = 0;
			session.subscribe((event) => {
				if (event.type !== "agent_end" || ++ends !== end) return;
				session.setAutoRetryEnabled(false);
				if (stop === "agent end") session.requestAbort({ userStop: true });
			});
			if (stop === "retry end") on("auto_retry_end", () => session.requestAbort({ userStop: true }));
			await run([failed(), failed(), ok()]);
			expect(harness.eventsOfType("agent_end").map((event) => event.outcome)).toEqual(Array(end).fill("retrying"));
			const retryEnds = harness.eventsOfType("auto_retry_end");
			expect(retryEnds.map(({ attempt, cancelled }) => ({ attempt, cancelled }))).toEqual([sent]);
			expect(current.reports()).toEqual(["working", state]);
		},
	);

	test.each(["wait", "abortRetry", "gap", "stream"])(
		"reports idle for a cancel from another client during a retry: %s (peterkc/prime-agent#279)",
		async (when) => {
			const { session, current, run, on, harness } = await realRun({
				settings: retry(3, when === "wait" || when === "abortRetry" ? 60_000 : 1),
			});
			const stop = () => (when === "abortRetry" ? session.abortRetry() : session.requestAbort({ userStop: true }));
			if (when === "gap") {
				const internals = session as unknown as { _retryAfterDelay(...args: unknown[]): Promise<boolean> };
				const wait = internals._retryAfterDelay.bind(session);
				internals._retryAfterDelay = async (...args) => {
					const retrying = await wait(...args);
					stop();
					return retrying;
				};
			} else if (when === "stream") on("auto_retry_start", () => on("agent_start", stop));
			// The wait's abort controller exists only after auto_retry_start has been delivered.
			else on("auto_retry_start", () => queueMicrotask(stop));
			await run([failed(), ok()]);
			expect(current.reports()).toEqual(["working", "idle"]);
			expect(current.notified()).toEqual([]);
			expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: false, cancelled: true }]);
		},
	);

	test("reports idle for a stop from another client while a tool runs (peterkc/prime-agent#279)", async () => {
		const release = createDeferred();
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Waits",
			parameters: Type.Object({}),
			execute: async () => {
				await release.promise;
				return { content: [], details: {} };
			},
		};
		const { session, current, on, run } = await realRun({ tools: [tool] });
		on("tool_execution_start", () => {
			session.requestAbort({ userStop: true });
			release.resolve();
		});
		await run([fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }), ok()]);
		expect(current.reports()).toEqual(["working", "idle"]);
		expect(current.notified()).toEqual([]);
	});

	test.each(["stop", "compact"])(
		"keeps a finished answer done after a %s in an agent_end extension handler (peterkc/prime-agent#279)",
		async (action) => {
			let act = () => {};
			const { session, current, old, run, seed } = await realRun({
				settings: compacting,
				extensionFactories: [summarize, (pi) => void pi.on("agent_end", () => act())],
			});
			await seed();
			act = () => {
				act = () => {};
				if (action === "stop") session.requestAbort({ userStop: true });
				else void session.compact().catch(() => undefined);
			};
			// The handler can run before the agent is idle; the answer itself is complete either way.
			await run([ok()]);
			await session.waitForIdle();
			expect(current.reports().slice(0, 2)).toEqual(["working", "done"]);
			expect(current.reports()).toEqual(old.reports());
			expect(current.notified()).toEqual(old.notified());
		},
	);

	test.each([
		["an agent turn_end listener, before the run ends", failed, 1],
		["a slow agent_end extension handler", failed, 1],
		["an agent turn_end listener, before the run ends, on an overflow", overflow, 1],
		["a slow agent_end extension handler on an overflow", overflow, 1],
		["a slow agent_end extension handler of a second failure", failed, 2],
	])("starts nothing after a stop from %s (peterkc/prime-agent#823)", async (where, reply, failures) => {
		let ends = 0;
		const { harness, session, current, run, seed } = await realRun({
			settings: { ...retry(), compaction: compacting.compaction },
			extensionFactories: [
				summarize,
				(pi) =>
					void pi.on("agent_end", async () => {
						if (!where.includes("agent_end") || ends++ !== failures) return;
						await session.agent.waitForIdle();
						session.requestAbort({ userStop: true });
					}),
			],
		});
		await seed();
		if (where.includes("turn_end")) {
			const unsubscribe = session.agent.subscribe((event) => {
				if (event.type !== "turn_end") return;
				unsubscribe();
				session.requestAbort({ userStop: true });
			});
		}
		const before = harness.faux.state.callCount;
		await run([...Array.from({ length: failures }, reply), ok()]);
		expect(harness.faux.state.callCount - before).toBe(failures);
		expect(harness.eventsOfType("agent_end").at(-1)?.outcome).toBe("cancelled");
		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(failures - 1);
		expect(current.reports()).toEqual(["working", "idle"]);
		expect(current.notified()).toEqual([]);
	});

	test.each([
		[1, "requestAbort"],
		[2, "requestAbort"],
		[1, "abortRetry"],
		[2, "abortRetry"],
	] as const)(
		"cancels retry %s when an agent_end listener calls %s (peterkc/prime-agent#823)",
		async (failures, stop) => {
			const { harness, session, current, run } = await realRun({ settings: retry() });
			let ends = 0;
			session.subscribe((event) => {
				if (event.type !== "agent_end" || ++ends !== failures) return;
				if (stop === "abortRetry") session.abortRetry();
				else session.requestAbort({ userStop: true });
			});
			await run([...Array.from({ length: failures }, () => failed()), ok()]);
			expect(harness.eventsOfType("auto_retry_start")).toHaveLength(failures - 1);
			expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ attempt: failures - 1, cancelled: true }]);
			expect(harness.faux.state.callCount).toBe(failures);
			expect(current.reports()).toEqual(["working", "idle"]);
			expect(current.notified()).toEqual([]);
		},
	);

	test.each([1, 2])(
		"starts no retry %s after abortRetry in an agent_end extension handler (peterkc/prime-agent#823)",
		async (failures) => {
			let ends = 0;
			const { harness, session, current, run } = await realRun({
				settings: retry(),
				extensionFactories: [
					(pi) =>
						void pi.on("agent_end", () => {
							if (++ends === failures) session.abortRetry();
						}),
				],
			});
			await run([...Array.from({ length: failures }, () => failed()), ok()]);
			expect(harness.faux.state.callCount).toBe(failures);
			expect(harness.eventsOfType("agent_end").at(-1)?.outcome).toBe("cancelled");
			expect(harness.eventsOfType("auto_retry_start")).toHaveLength(failures - 1);
			// The first retry was never announced, so it has no end to report.
			expect(harness.eventsOfType("auto_retry_end")).toMatchObject(
				failures === 1 ? [] : [{ attempt: 1, cancelled: true }],
			);
			expect(harness.eventsOfType("auto_retry_end")).toHaveLength(failures - 1);
			expect(current.reports()).toEqual(["working", "idle"]);
			expect(current.notified()).toEqual([]);
		},
	);

	test.each([
		["abortRetry", undefined, "error"],
		["requestAbort", "cancelled", "idle"],
	] as const)(
		"with retries off, a failure after %s in an agent_end extension handler has the outcome %s (peterkc/prime-agent#823)",
		async (stop, outcome, state) => {
			const { harness, session, current, run } = await realRun({
				settings: retry(0),
				extensionFactories: [
					(pi) =>
						void pi.on("agent_end", () => {
							if (stop === "abortRetry") session.abortRetry();
							else session.requestAbort({ userStop: true });
						}),
				],
			});
			await run([failed(), ok()]);
			expect(harness.faux.state.callCount).toBe(1);
			expect(harness.eventsOfType("agent_end").map((event) => event.outcome)).toEqual([outcome]);
			expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
			expect(harness.eventsOfType("auto_retry_end")).toEqual([]);
			expect(current.reports()).toEqual(["working", state]);
		},
	);

	test("keeps a finished answer done after abortRetry in an agent_end extension handler (peterkc/prime-agent#823)", async () => {
		let act = () => {};
		const { harness, session, current, run, seed } = await realRun({
			settings: { ...retry(), compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 1 } },
			models: [{ id: "faux-1", contextWindow: 6_000 }],
			extensionFactories: [summarize, (pi) => void pi.on("agent_end", () => act())],
		});
		await seed();
		act = () => session.abortRetry();
		await run([fauxAssistantMessage("x".repeat(22_000))]);
		await session.waitForIdle();
		expect(harness.eventsOfType("agent_end").at(-1)?.outcome).toBeUndefined();
		expect(harness.eventsOfType("compaction_end")).toMatchObject([{ reason: "threshold", aborted: false }]);
		expect(current.reports().slice(0, 2)).toEqual(["working", "done"]);
	});

	const big = {
		name: "big",
		label: "big",
		description: "returns big text",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "x".repeat(40_000) }], details: {} }),
	};
	test.each([
		["an error", failed, "cancelled", 0],
		["an overflow", overflow, "cancelled", 1],
		["a tool loop over the threshold", callBig, "cancelled", 1],
		["a finished answer over the threshold", () => fauxAssistantMessage("x".repeat(22_000)), undefined, 1],
	])(
		"starts no work when a stop arrives after %s, until the next prompt (peterkc/prime-agent#823)",
		async (_name, reply, outcome, compactions) => {
			for (const stops of [false, true]) {
				let stop = async () => {};
				const { harness, session, run, seed } = await realRun({
					settings: { ...retry(), compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 1 } },
					models: [{ id: "faux-1", contextWindow: 6_000 }],
					tools: [big],
					extensionFactories: [summarize, (pi) => void pi.on("agent_end", () => stop())],
				});
				await seed();
				stop = async () => {
					stop = async () => {};
					await session.agent.waitForIdle();
					if (stops) session.requestAbort({ userStop: true });
				};
				const before = harness.faux.state.callCount;
				await run([reply(), ok()]);
				const work = () => harness.events.filter((e) => /^(compaction|auto_retry)_start$/.test(e.type)).length;
				if (!stops) {
					expect(work()).toBe(1);
					continue;
				}
				expect([harness.faux.state.callCount - before, work()]).toEqual([1, 0]);
				expect(harness.eventsOfType("agent_end").at(-1)?.outcome).toBe(outcome);
				// The next prompt compacts first if it must, and does not go on with the stopped work.
				await run([ok(), ok()]);
				expect([harness.faux.state.callCount - before, work()]).toEqual([2, compactions]);
			}
		},
	);

	test.each([
		["compaction_start", overflow, "compaction_end", { aborted: true }],
		["auto_retry_start", failed, "auto_retry_end", { cancelled: true }],
	] as const)("a listener can stop the work at %s (peterkc/prime-agent#823)", async (start, reply, end, event) => {
		const { harness, session, current, on, run, seed } = await realRun({
			settings: { ...retry(3, 60_000), compaction: compacting.compaction },
			extensionFactories: [summarize],
		});
		await seed();
		on(start, () => session.requestAbort({ userStop: true }));
		const before = harness.faux.state.callCount;
		await run([reply(), ok()]);
		expect(harness.faux.state.callCount - before).toBe(1);
		expect(harness.eventsOfType(end)).toMatchObject([event]);
		expect(current.reports().at(-1)).toBe("idle");
	});

	test.each(["session_compact", "compaction_end"])(
		"keeps the compaction but starts no recovery after a stop from %s (peterkc/prime-agent#824)",
		async (where) => {
			let stop = () => {};
			const { harness, session, current, on, run, seed } = await realRun({
				settings: compacting,
				extensionFactories: [summarize, (pi) => void pi.on("session_compact", () => stop())],
			});
			await seed();
			const abort = () => session.requestAbort({ userStop: true });
			if (where === "session_compact") stop = abort;
			else on("compaction_end", abort);
			const before = harness.faux.state.callCount;
			await run([overflow(), ok()]);
			expect(harness.faux.state.callCount - before).toBe(1);
			expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(harness.eventsOfType("compaction_end").map((event) => [event.aborted, event.willRetry])).toEqual([
				[false, true],
				[true, false],
			]);
			expect(session.agent.state.messages.filter((m) => m.role === "assistant" && m.stopReason === "error")).toEqual(
				[],
			);
			expect(current.reports().at(-1)).toBe("idle");
		},
	);

	test("reports idle for a stop between a recovery compaction and its continuation (peterkc/prime-agent#279)", async () => {
		const { harness, session, current, old, run, seed, on } = await realRun({
			settings: compacting,
			extensionFactories: [summarize],
		});
		await seed();
		// The continuation is scheduled right after compaction_end is delivered.
		on("compaction_end", () => queueMicrotask(() => session.requestAbort({ userStop: true })));
		await run([overflow(), ok()]);
		expect(current.reports().at(-1)).toBe("idle");
		expect(old.reports().at(-1)).toBe("idle");
		expect(harness.eventsOfType("compaction_end").map((event) => [event.aborted, event.willRetry])).toEqual([
			[false, true],
			[true, false],
		]);
	});

	test("sends one aborted compaction_end when a listener stops again (peterkc/prime-agent#279)", async () => {
		const { harness, session, run, seed, on } = await realRun({
			settings: compacting,
			extensionFactories: [summarize],
		});
		await seed();
		const stop = () => session.requestAbort({ userStop: true });
		session.subscribe((event) => {
			if (event.type === "compaction_end" && event.aborted) stop();
		});
		on("compaction_end", () => queueMicrotask(stop));
		await run([overflow(), ok()]);
		expect(harness.eventsOfType("compaction_end").map((event) => event.aborted)).toEqual([false, true]);
	});

	test("changes nothing for a recovery that continues (peterkc/prime-agent#278)", async () => {
		const { harness, current, old, run, seed } = await realRun({
			settings: compacting,
			extensionFactories: [summarize],
		});
		await seed();
		await run([overflow(), ok()]);
		expect(current.reports()).toEqual(old.reports());
		expect(current.reports().at(-1)).toBe("done");
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
	});

	test("sends extensions no outcome (peterkc/prime-agent#278)", async () => {
		const ends: object[] = [];
		const { run } = await realRun({
			settings: retry(),
			extensionFactories: [(pi) => void pi.on("agent_end", (event) => void ends.push(event))],
		});
		await run([failed(), ok()]);
		expect(ends.map((event) => Object.keys(event).sort())).toEqual([
			["messages", "type"],
			["messages", "type"],
		]);
	});

	test.each([
		["succeeds", "done"],
		["is cancelled", "idle"],
	])("keeps working after a resync during a retry that %s (peterkc/prime-agent#278)", async (how, state) => {
		const cancel = how === "is cancelled";
		const { session, current, run, on, harness } = await realRun({ settings: retry(3, cancel ? 60_000 : 1) });
		let resync = () => {};
		on("auto_retry_start", () => {
			const runtime = { session, cwd: harness.tempDir } as unknown as AgentSessionRuntime;
			queueMicrotask(() => {
				const snapshot = createAgentConnectionState(runtime);
				// The failed reply is gone from the messages, so they end with an older, finished answer.
				resync = () => current.mode.syncRunStatus(snapshot, [assistant("stop")]);
				resync();
				if (cancel) session.abortRetry();
			});
		});
		await run([failed(), ok()]);
		expect(current.reports()).toEqual(["working", state]);
		// A recovered snapshot can be delivered after the end of the retry it still shows.
		resync();
		expect(current.reports()).toEqual(["working", state]);
	});
});

describe("run status when the connection closes", () => {
	const waiting = { outcome: "retrying", messages: [assistant("error", "overloaded")] };

	/** A window that gets its events through the real subscription, as from a connection. */
	function connectedMode(fields: object = {}) {
		const fake = fakeMode();
		let deliver!: (event: object) => Promise<void>;
		Object.assign(fake.mode, {
			sessionEventQueue: Promise.resolve(),
			sessionEventGeneration: 0,
			agentConnection: {
				subscribe: (listener: typeof deliver) => {
					deliver = listener;
				},
			},
			...fields,
		});
		proto.subscribeToAgent.call(fake.mode);
		return { ...fake, deliver };
	}
	const turn = () => new Promise((resolve) => setImmediate(resolve));

	test.each([
		["an announced retry", {}, waiting, ["working", "error"]],
		["a finished run", {}, { messages: [assistant("stop")] }, ["working", "done"]],
		["a quit", { isShuttingDown: true }, waiting, ["working"]],
		["a return to the agents view", { isReturningToAgentsView: true }, waiting, ["working"]],
	])(
		"settles only an open window that shows working: %s (peterkc/prime-agent#278)",
		async (_name, exit, end, states) => {
			const { reports, write, deliver } = connectedMode(exit);
			// Closed arrives while the run's events are still being handled.
			void deliver({ type: "session_event", event: { type: "agent_start" } });
			void deliver({ type: "session_event", event: { type: "agent_end", ...end } });
			void deliver({ type: "closed", error: "lost" });
			await turn();
			expect(reports()).toEqual(states);
			if (states.includes("error")) expect(decode(parse(write.mock.calls.at(-1)![0]).msg)).toBe("lost");
		},
	);

	test.each([
		["before the render", {}, true, "error"],
		["during the render", {}, false, "error"],
		["before the render of a quit", { isShuttingDown: true }, true, undefined],
		["before the render of a return to the agents view", { isReturningToAgentsView: true }, true, undefined],
	])("shows no run from a snapshot after a close %s (peterkc/prime-agent#278)", async (_name, exit, before, state) => {
		const { mode, reports, deliver } = connectedMode({ ...exit, initialRenderPromise: undefined });
		const snapshot = createDeferred<object>();
		mode.agentConnection.getInitialSnapshot = () => snapshot.promise;
		const close = () => deliver({ type: "closed", error: "lost" });
		if (before) await close();
		const rendered = proto.renderInitialMessages.call(mode);
		if (!before) await close();
		await turn();
		snapshot.resolve({ state: { isStreaming: true }, messages: [] });
		await rendered;
		expect(reports()).toEqual(state ? [state] : []);
	});

	test("shows the run of an initial snapshot while the connection is open (peterkc/prime-agent#278)", async () => {
		const { mode, reports } = connectedMode({ initialRenderPromise: undefined });
		mode.agentConnection.getInitialSnapshot = async () => ({ state: { isStreaming: true }, messages: [] });
		await proto.renderInitialMessages.call(mode);
		expect(reports()).toEqual(["working"]);
	});
});

/** Runs InteractiveMode's own status code on a stand-in; members a test does not set do nothing. */
function fakeMode() {
	initTheme("dark");
	setStdoutTTY(true);
	const write = vi.fn();
	const ignore: any = new Proxy(() => {}, {
		get: (_target, key) =>
			key === "then" ? undefined : key === Symbol.iterator ? () => [][Symbol.iterator]() : ignore,
		apply: () => ignore,
	});
	const own = new Set(
		"handleEvent setRunStatus reportProgramStatus syncRunStatus settleClosedRun whileDialogOpen sendRunNotification updateConnectionStateFromEvent patchConnectionState".split(
			" ",
		),
	);
	const fields: Record<string | symbol, unknown> = {
		...{
			runStatus: { state: "idle" },
			openDialogs: [],
			programStatusStopped: false,
			runAbortRequested: false,
			notificationsCancelled: false,
			pendingErrorNotification: false,
		},
		...{ isInitialized: true, streaming: false, retryAttempt: 0, statusBeforeCompaction: undefined },
		...{ connectionClosedMessage: undefined, isShuttingDown: false, isReturningToAgentsView: false },
		connectionState: undefined,
		settingsManager: {
			getProgramStatus: () => fields.enabled !== false,
			getShowTerminalProgress: () => false,
			getNotifyOnCompletion: () => fields.completion !== false,
			getNotifyOnError: () => fields.error !== false,
			getNotifyOnInput: () => fields.input !== false,
		},
		getCurrentSessionName: () => "Test session",
		ui: Object.setPrototypeOf({ terminal: { write, notify: vi.fn() } }, ignore),
		isAgentStreaming: () => fields.streaming,
		getRetryAttempt: () => mode.connectionState?.retryAttempt ?? fields.retryAttempt,
		...{ startCompactionLoader: proto.startCompactionLoader, interruptOrClearInput: proto.interruptOrClearInput },
		...{ resetExtensionUI: proto.resetExtensionUI, extensionDialogs: [], extensionOverlays: new Map() },
	};
	const mode: any = new Proxy(fields, {
		get: (target, key) => (key in target ? target[key] : own.has(key as string) ? proto[key as string] : ignore),
	});
	const reports = () => write.mock.calls.map(([report]) => parse(report).state);
	return { mode, reports, write, event: (e: object) => mode.handleEvent(e) };
}

const proto = InteractiveMode.prototype as unknown as Record<string, any>;
const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
const setStdoutTTY = (value: boolean) => Object.defineProperty(process.stdout, "isTTY", { value, configurable: true });
afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
	if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
	else Reflect.deleteProperty(process.stdout, "isTTY");
});

describe("client terminal notifications", () => {
	beforeEach(() => {
		vi.stubEnv("TERM_PROGRAM", "ghostty");
		vi.stubEnv("PI_NOTIFICATIONS", "on");
	});
	test("notifies on completion, failure, and working input dialogs, not idle dialogs or cancellation", async () => {
		const { mode, event } = fakeMode();
		const notify = mode.ui.terminal.notify;
		await mode.whileDialogOpen("Idle", Promise.resolve("a"));
		await event({ type: "agent_start" });
		await mode.whileDialogOpen("Question", Promise.resolve("a"));
		await event({ type: "agent_end", messages: [assistant("stop")] });
		await event({ type: "agent_start" });
		await event({ type: "agent_end", messages: [assistant("error")] });
		await event({ type: "agent_start" });
		mode.streaming = true;
		mode.interruptOrClearInput();
		await event({ type: "agent_end", messages: [assistant("stop")] });
		await event({ type: "auto_retry_end", success: false });
		await event({ type: "agent_start" });
		await event({ type: "agent_end", messages: [assistant("error")] });
		const types = notify.mock.calls.map(([n]: [{ type: string }]) => n.type);
		expect(types).toEqual(["ask", "completion", "error", "error"]);
	});

	test.each([true, false])("settles retry notifications with waiting action=%s", async (waiting) => {
		vi.useFakeTimers();
		const { mode, event } = fakeMode();
		const notify = mode.ui.terminal.notify;
		for (const success of [false, true]) {
			notify.mockClear();
			mode.connectionState = { sessionActions: { active: { kind: "turn" } }, retryAttempt: 0 };
			await event({ type: "agent_start" });
			await event({ type: "agent_end", messages: [assistant("error")] });
			for (const attempt of [1, 2]) {
				await event({ type: "auto_retry_start", delayMs: 1000, attempt });
				if (!waiting) await event({ type: "session_action_update", actions: {} });
				await event({ type: "agent_start" });
				if (!success || attempt === 1) await event({ type: "agent_end", messages: [assistant("error")] });
				expect(notify).not.toHaveBeenCalled();
			}
			await event({ type: "auto_retry_end", success, finalError: success ? undefined : "failed" });
			if (success) await event({ type: "agent_end", messages: [assistant("stop")] });
			await event({ type: "session_action_update", actions: {} });
			expect(notify).toHaveBeenCalledTimes(1);
			expect(notify.mock.calls[0][0].type).toBe(success ? "completion" : "error");
		}
	});

	test.each([
		[true, false],
		[false, true],
		[false, false],
	])("overflow compaction drops the held error when willRetry=%s or aborted=%s", async (willRetry, aborted) => {
		const { mode, event } = fakeMode();
		mode.connectionState = { sessionActions: { active: { kind: "turn" } } };
		const notify = mode.ui.terminal.notify;
		await event({ type: "agent_start" });
		await event({ type: "agent_end", messages: [assistant("error")] });
		await event({ type: "compaction_start", reason: "overflow" });
		await event({ type: "compaction_end", reason: "overflow", willRetry, result: {}, aborted });
		await event({ type: "session_action_update", actions: {} });
		expect(notify.mock.calls.map(([n]: [{ type: string }]) => n.type)).toEqual(willRetry || aborted ? [] : ["error"]);
	});

	test.each([
		["tern", true, "", [false, false, false]],
		["tern", false, "", [false, false, true]],
		["WarpTerminal", true, "1", [false, false, true]],
		["WarpTerminal", true, "", [true, true, true]],
	])("terminal suppression for %s programStatus=%s Warp protocol=%s", (terminal, status, warp, allowed) => {
		vi.stubEnv("TERM_PROGRAM", terminal);
		vi.stubEnv("WARP_CLI_AGENT_PROTOCOL_VERSION", warp);
		vi.stubEnv("PI_NOTIFICATIONS", "on");
		const { mode } = fakeMode();
		mode.enabled = status;
		for (const [index, type] of ["completion", "error", "ask"].entries()) {
			mode.sendRunNotification(type);
			expect(mode.ui.terminal.notify.mock.calls.length).toBe(allowed.slice(0, index + 1).filter(Boolean).length);
		}
	});

	test.each(["settings", "env", "tty", "stopped"])("no notifications when %s disables them", (reason) => {
		vi.stubEnv("TERM_PROGRAM", "ghostty");
		vi.stubEnv("PI_NOTIFICATIONS", reason === "env" ? "off" : "on");
		const { mode } = fakeMode();
		if (reason === "settings") mode.completion = mode.error = mode.input = false;
		if (reason === "tty") setStdoutTTY(false);
		if (reason === "stopped") proto.stop.call(mode);
		for (const type of ["completion", "error", "ask"]) mode.sendRunNotification(type);
		expect(mode.ui.terminal.notify).not.toHaveBeenCalled();
	});
});
