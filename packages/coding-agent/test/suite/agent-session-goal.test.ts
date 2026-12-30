import { existsSync, mkdirSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Container } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getBundledSkillsDir } from "../../src/config.js";
import { AgentSession } from "../../src/core/agent-session.js";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.js";
import { AuthStorage } from "../../src/core/auth-storage.js";
import type { ExtensionFactory, ExtensionUIContext } from "../../src/core/extensions/types.js";
import {
	confirmedGoal,
	createGoalContextMessage,
	emptyGoalState,
	GOAL_INTAKE_REQUIRED_REASON,
	GOAL_STATE_CUSTOM_TYPE,
	GOAL_USER_STOP_PAUSE_REASON,
	type GoalContract,
	type GoalStatus,
	restoreGoalState,
} from "../../src/core/goals.js";
import {
	ASYNC_BASH_COMPLETION_CUSTOM_TYPE,
	convertToLlm,
	RLM_CHILD_TERMINAL_NOTICE_CUSTOM_TYPE,
} from "../../src/core/messages.js";
import { ModelRegistry } from "../../src/core/model-registry.js";
import { SessionManager } from "../../src/core/session-manager.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { createIpythonTool, IpythonKernelProvisioner } from "../../src/core/tools/ipython.js";
import { InProcessAgentConnection } from "../../src/modes/agent-connection/in-process-agent-connection.js";
import { waitForHeadlessCompletion } from "../../src/modes/headless-completion.js";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.js";
import {
	createInteractiveModeLocalSessionHost,
	createInteractiveModeUiServices,
} from "../../src/modes/interactive/interactive-mode-services.js";
import { initTheme, stopThemeWatcher } from "../../src/modes/interactive/theme/theme.js";
import { createTestResourceLoader } from "../utilities.js";
import {
	conversationMessages,
	createHarness,
	getAssistantTexts,
	getMessageText,
	type Harness,
	type HarnessOptions,
	readSavedSessionBranch,
} from "./harness.js";
import { createDeferred, withStreaming } from "./scheduling.js";

function goalContextMessages(harness: Harness) {
	return harness.session.messages.filter(
		(message) => message.role === "custom" && message.customType === "goal_context",
	);
}

function requestBytes(context: Context): string[] {
	return context.messages.map((message) => JSON.stringify(message));
}

function goalReminderBytes(messages: string[]): string[] {
	return messages.filter((message) => message.includes("[goal: "));
}

function visibleAssistantTexts(harness: Harness): string[] {
	return getAssistantTexts(harness).filter(Boolean);
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	throw new Error("condition was not met");
}

/**
 * Stand-in for the real ipython tool. Goal calls reach the host over the
 * kernel comm bridge while an ipython cell executes; this stub mirrors that
 * timing by dispatching `goal.*` host requests from inside tool execution.
 *
 * Cell format: `goal.<op>` optionally followed by a JSON payload, e.g.
 * `goal.create {"objective": "write a note"}`.
 */
function createFauxIpythonTool(sessionRef: { current?: AgentSession }): AgentTool {
	return {
		name: "ipython",
		label: "ipython",
		description: "Execute Python code in the agent kernel.",
		parameters: Type.Object({ code: Type.String() }),
		execute: async (_toolCallId, params) => {
			const session = sessionRef.current;
			if (!session) {
				throw new Error("test session is not initialized");
			}
			const code = (params as { code: string }).code.trim();
			let text = "";
			if (code.startsWith("goal.")) {
				const spaceIndex = code.indexOf(" ");
				const type = spaceIndex < 0 ? code : code.slice(0, spaceIndex);
				const payload = spaceIndex < 0 ? {} : JSON.parse(code.slice(spaceIndex + 1));
				text = JSON.stringify(session.handleGoalHostRequest(type, payload));
			}
			return { content: [{ type: "text", text }], details: {} };
		},
	};
}

function createWaitingTool(): {
	tool: AgentTool;
	release: () => void;
	waitForStart: (harness: Harness) => Promise<void>;
} {
	let releaseToolExecution: (() => void) | undefined;
	const toolRelease = new Promise<void>((resolve) => {
		releaseToolExecution = resolve;
	});
	const tool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait for release.",
		parameters: Type.Object({}),
		execute: async (_toolCallId, _params, signal) => {
			await new Promise<void>((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("aborted"));
					return;
				}
				const abort = () => reject(new Error("aborted"));
				signal?.addEventListener("abort", abort, { once: true });
				toolRelease.then(() => {
					signal?.removeEventListener("abort", abort);
					resolve();
				});
			});
			return { content: [{ type: "text", text: "released" }], details: {}, terminate: true };
		},
	};
	return {
		tool,
		release: () => releaseToolExecution?.(),
		waitForStart: (harness) =>
			new Promise<void>((resolve) => {
				const unsubscribe = harness.session.subscribe((event) => {
					if (event.type === "tool_execution_start" && event.toolName === "wait") {
						unsubscribe();
						resolve();
					}
				});
			}),
	};
}

async function observeStreamingEscape(
	start: (h: Harness, responses: Array<AssistantMessage | FauxResponseFactory>) => Promise<void>,
) {
	const waiting = createWaitingTool();
	const child = await createHarness({ api: "esc-child", provider: "esc-child", rlmDepth: 1 });
	const childEntered = createDeferred<AbortSignal>();
	const releaseChild = createDeferred();
	child.setResponses([
		async (_context, options) => {
			if (!options?.signal) throw new Error("missing child abort signal");
			childEntered.resolve(options.signal);
			await releaseChild.promise;
			return fauxAssistantMessage("Child finished.");
		},
	]);
	try {
		const sessionRef: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			tools: [waiting.tool, createFauxIpythonTool(sessionRef)],
			subagentRuntimeHost: {
				async createRlmSubagentRuntime() {
					return { session: child.session };
				},
				async deleteRlmSubagentRuntime() {},
			},
		});
		sessionRef.current = h.session;
		const connection = new InProcessAgentConnection({
			session: h.session,
			setRebindSession() {},
			async dispose() {},
		} as unknown as AgentSessionRuntime);
		initTheme("dark");
		const mode = new InteractiveMode({
			agentConnection: connection,
			uiServices: createInteractiveModeUiServices(h.session),
		});
		let running: Promise<void> | undefined;
		try {
			const { rlm_child_id } = await h.session.runRlmChild("Return a child response.");
			const childSignal = await childEntered.promise;
			const toolStarted = waiting.waitForStart(h);
			const queuedRequests: string[][] = [];
			running = start(h, [
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				(context) => {
					queuedRequests.push(context.messages.map(getMessageText));
					return fauxAssistantMessage("Queued input answered.");
				},
			]);
			await Promise.race([
				toolStarted,
				running
					.then(() => h.session.waitForSessionInputIdle())
					.then(() => {
						throw new Error(`Main session finished before the wait tool started (${h.session.goalState.status})`);
					}),
			]);
			await h.session.steer("queued user input");
			const state = await connection.getState();
			expect(state.isStreaming).toBe(true);
			expect(h.session.getRlmChildRunStatus(rlm_child_id)).toBe("running");
			const tui = mode as unknown as {
				connectionState: typeof state;
				setupKeyHandlers(): void;
				defaultEditor: { handleInput(data: string): void };
			};
			tui.connectionState = state;
			tui.setupKeyHandlers();
			tui.defaultEditor.handleInput("\x1b");
			await running;
			await h.session.waitForSessionInputIdle();
			return {
				childAborted: childSignal.aborted,
				childStatus: h.session.getRlmChildRunStatus(rlm_child_id),
				stopReasons: h.session.messages.filter((m) => m.role === "assistant").map((m) => m.stopReason),
				replies: getAssistantTexts(h).filter(Boolean),
				queuedInput: queuedRequests.map((messages) => messages.filter((text) => text === "queued user input")),
				queuedReminders: queuedRequests.map((messages) => messages.filter((text) => text.startsWith("[goal: "))),
				status: h.session.goalState.status,
				turnsUsed: restoreGoalState(readSavedSessionBranch(h.session.sessionFile!)).turnsUsed ?? 0,
			};
		} finally {
			mode.stop();
			stopThemeWatcher();
			waiting.release();
			releaseChild.resolve();
			await running;
			await h.session.waitForRlmQuiescence();
			await connection.dispose();
			h.cleanup();
		}
	} finally {
		releaseChild.resolve();
		child.cleanup();
	}
}

const BASE_ESCAPE_OUTCOME = {
	childAborted: false,
	childStatus: "running",
	stopReasons: ["toolUse", "stop"],
	replies: ["Queued input answered."],
	queuedInput: [["queued user input"]],
	queuedReminders: [[]],
};

async function ordinaryEscapeStart(
	h: Harness,
	responses: Array<AssistantMessage | FauxResponseFactory>,
): Promise<void> {
	h.setResponses(responses);
	await h.session.prompt("Start work.");
}

describe("AgentSession goals", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function createGoalHarness(
		extraTools: AgentTool[] = [],
		settings?: HarnessOptions["settings"],
	): Promise<Harness> {
		const sessionRef: { current?: AgentSession } = {};
		const harness = await createHarness({
			tools: [createFauxIpythonTool(sessionRef), ...extraTools],
			settings,
			persistSession: true,
		});
		sessionRef.current = harness.session;
		harnesses.push(harness);
		return harness;
	}

	async function startConfirmedGoal(
		harness: Harness,
		objective: string,
		maxTurns: number,
		responses: Array<AssistantMessage | FauxResponseFactory>,
		options: {
			tokenBudget?: number;
			confirm?: () => Promise<boolean>;
			criterion?: GoalContract["criteria"][number];
		} = {},
	): Promise<void> {
		const settled = createDeferred();
		harness.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [options.criterion ?? { id: "file", kind: "artifact", path: "result" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			...responses,
		]);
		await harness.session.promptFromGoalEditor(`/goal ${objective}`, undefined, {
			editor: async () =>
				JSON.stringify({ objective, doneCondition: "result exists", maxTurns, tokenBudget: options.tokenBudget }),
			confirm: options.confirm ?? (async () => true),
			notify: () => {},
			settled: settled.resolve,
		});
		await settled.promise;
	}

	it.each(["", "ship the artifact"])("#268: collects native goal intake before a draft (%s)", async (objective) => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		let completeForm!: (form: unknown) => void;
		const form = new Promise<unknown>((resolve) => {
			completeForm = resolve;
		});
		const editor = vi.fn(async (_title: string, prefill?: string) => {
			completeForm(prefill ? JSON.parse(prefill) : undefined);
			return undefined;
		});
		const notify = vi.fn();
		await h.session.bindExtensions({ uiContext: { editor, notify } as unknown as ExtensionUIContext });
		await h.session.promptFromGoalEditor(`/goal ${objective}`.trim());
		expect(notify).not.toHaveBeenCalled();
		expect(editor).toHaveBeenCalledTimes(1);
		expect(await form).toMatchObject({ objective, doneCondition: "", maxTurns: 100 });
		expect(h.session.goalState.status).toBe("idle");
	});

	it("#268: warns once when /goal intake drops attached images", async () => {
		const h = await createGoalHarness();
		const images = [
			{
				type: "image" as const,
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF1sAAAAASUVORK5CYII=",
			},
		];
		const settled = createDeferred();
		const editor = vi.fn(async (_title: string, _prefill?: string) => undefined);
		const notify = vi.fn();
		await h.session.promptFromGoalEditor(
			"/goal Ship the artifact",
			{ images: [...images, ...images] },
			{
				editor,
				confirm: async () => false,
				notify,
				settled: settled.resolve,
			},
		);
		await settled.promise;
		expect(editor).toHaveBeenCalledTimes(1);
		expect(JSON.parse(editor.mock.lastCall?.[1] ?? "null")).toEqual({
			objective: "Ship the artifact",
			doneCondition: "",
			maxTurns: 100,
		});
		expect(h.faux.state.callCount).toBe(0);
		expect(h.session.goalState.status).toBe("idle");
		expect(notify).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/images.*not used.*after the goal starts/i),
			"warning",
		);

		h.setResponses([fauxAssistantMessage("Image received.")]);
		await h.session.promptFromGoalEditor("Inspect this image", { images });
		expect(conversationMessages(h.session).find((message) => message.role === "user")?.content).toEqual([
			{ type: "text", text: "Inspect this image" },
			...images,
		]);
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("#268: closes the bound local goal editor when the draft is aborted", async () => {
		const h = await createGoalHarness();
		const runtime = {
			session: h.session,
			setRebindSession() {},
			async dispose() {},
		} as unknown as AgentSessionRuntime;
		const connection = new InProcessAgentConnection(runtime);
		initTheme("dark");
		const mode = new InteractiveMode({
			agentConnection: connection,
			localSessionHost: createInteractiveModeLocalSessionHost(runtime),
		});
		const tui = mode as unknown as {
			bindCurrentSessionExtensions(): Promise<void>;
			editorContainer: Container;
			chatContainer: Container;
			editor: Container;
		};
		const warningRendered = createDeferred();
		vi.spyOn(mode, "showWarning").mockImplementation((message) => {
			InteractiveMode.prototype.showWarning.call(mode, message);
			warningRendered.resolve();
		});
		try {
			await tui.bindCurrentSessionExtensions();
			await connection.promptFromEditor("/goal ship the artifact");
			await h.session.waitForSessionInputIdle();
			const form = tui.editorContainer.children[0]!;
			expect(form.render(120).join("\n")).toContain("ship the artifact");
			await connection.abort();
			expect(tui.editorContainer.children[0] === tui.editor).toBe(true);
			form.handleInput!("\r");
			await warningRendered.promise;
			expect(tui.chatContainer.render(120).join("\n")).toMatch(/goal form.*\/goal/i);
			expect(h.faux.state.callCount).toBe(0);
			expect(restoreGoalState(readSavedSessionBranch(h.session.sessionFile!)).status).toBe("idle");
		} finally {
			mode.stop();
			stopThemeWatcher();
			await connection.dispose();
		}
	});

	it.each(["edit", "resubmit"] as const)("#268: requires fresh confirmation to %s a drafted goal", async (path) => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const original = {
			criteria: [{ id: "verify", kind: "command", command: "printf draft" }],
			exclusions: [],
			stopAndAsk: [],
		};
		const edited = { ...original, criteria: [{ id: "verify", kind: "command", command: "printf edited" }] };
		h.setResponses([
			fauxAssistantMessage(JSON.stringify(original)),
			...(path === "resubmit" ? [fauxAssistantMessage(JSON.stringify(edited))] : []),
			fauxAssistantMessage("Final report."),
		]);
		const previews: string[] = [];
		const select = vi.fn(async () => "Edit proposal");
		async function submit(confirm: boolean, canEdit: boolean) {
			const settled = createDeferred();
			await h.session.promptFromGoalEditor("/goal ship", undefined, {
				editor: async (title, prefill) => {
					if (title !== "Edit goal proposal")
						return JSON.stringify({ objective: "ship", doneCondition: "artifact exists", maxTurns: 1 });
					expect(JSON.parse(prefill ?? "{}")).toMatchObject(original);
					return JSON.stringify({
						...edited,
						objective: "Unreviewed editor objective",
						criteria: [{ ...edited.criteria[0], text: "Unreviewed editor text" }],
					});
				},
				...(canEdit ? { select } : {}),
				confirm: async (_title, preview) => {
					previews.push(preview);
					expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("idle");
					return confirm;
				},
				notify: () => {},
				settled: settled.resolve,
			});
			await settled.promise;
			await h.session.waitForSessionInputIdle();
		}
		if (path === "resubmit") {
			await submit(false, false);
			expect(h.faux.state.callCount).toBe(1);
			expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("idle");
		}
		await submit(true, path === "edit");
		expect(previews).toEqual(
			path === "edit"
				? [expect.stringContaining("printf edited (working directory:")]
				: [
						expect.stringContaining("printf draft (working directory:"),
						expect.stringContaining("printf edited (working directory:"),
					],
		);
		const branch = SessionManager.open(h.session.sessionFile!).getBranch();
		expect(restoreGoalState(branch)).toMatchObject({ maxTurns: 1, turnsUsed: 1 });
		expect(restoreGoalState(branch).contract).toEqual({
			...edited,
			revision: expect.any(String),
			doneCondition: "artifact exists",
		});
		expect(JSON.stringify(branch)).not.toContain("Unreviewed editor");
		expect(h.faux.state.callCount).toBe(path === "edit" ? 2 : 3);
	});

	it.each([
		{ name: "numeric criterion ID", input: { criteria: [{ id: 7, kind: "artifact", path: "result" }] }, id: "7" },
		{ name: "null tracker", input: { tracker: null }, id: "file" },
		{
			name: "unshown fields",
			input: {
				hidden: "omit this",
				criteria: [{ id: "file", kind: "artifact", path: "result", command: "omit this" }],
			},
			id: "file",
		},
	])("#268: $name yields only the confirmed fields in provider input and history", async ({ input, id }) => {
		const h = await createGoalHarness();
		const settled = createDeferred();
		const providerInput: string[][] = [];
		const confirm = vi.fn(async () => true);
		const criteria = [{ id, kind: "artifact", path: "result" }];
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "result" }],
					exclusions: [],
					stopAndAsk: [],
					...input,
				}),
			),
			(context) => {
				providerInput.push(goalReminderBytes(context.messages.map(getMessageText)));
				return fauxAssistantMessage("Final report.");
			},
		]);
		await h.session.promptFromGoalEditor("/goal ship", undefined, {
			editor: async () => JSON.stringify({ objective: "ship", doneCondition: "result exists", maxTurns: 1 }),
			confirm,
			notify: () => {},
			settled: settled.resolve,
		});
		await settled.promise;
		await h.session.waitForSessionInputIdle();
		expect(confirm).toHaveBeenCalledWith(
			"Confirm goal contract",
			expect.stringContaining(`${id}: artifact result`),
			expect.any(Object),
		);
		expect(providerInput).toEqual([[expect.stringContaining(`<criteria>${JSON.stringify(criteria)}</criteria>`)]]);
		const branch = SessionManager.open(h.session.sessionFile!).getBranch();
		expect(restoreGoalState(branch).contract).toEqual({
			revision: expect.any(String),
			doneCondition: "result exists",
			criteria,
			exclusions: [],
			stopAndAsk: [],
		});
		expect(JSON.stringify(branch)).not.toContain("omit this");
	});

	it("#268: a draft completion deadline aborts without approving the proposal", async () => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const entered = createDeferred<AbortSignal>();
		const release = createDeferred();
		const settled = createDeferred();
		const deadline = new AbortController();
		const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((ms) => (ms === 30_000 ? deadline.signal : nativeTimeout(ms)));
		const notify = vi.fn();
		const confirm = vi.fn(async () => true);
		h.setResponses([
			async (_context, opts) => {
				if (!opts?.signal) throw new Error("Missing draft signal");
				entered.resolve(opts.signal);
				await release.promise;
				return fauxAssistantMessage(
					JSON.stringify({
						criteria: [{ id: "file", kind: "artifact", path: "result" }],
						exclusions: [],
						stopAndAsk: [],
					}),
				);
			},
		]);
		try {
			await h.session.promptFromGoalEditor("/goal ship", undefined, {
				editor: async () => JSON.stringify({ objective: "ship", doneCondition: "result exists", maxTurns: 1 }),
				confirm,
				notify,
				settled: settled.resolve,
			});
			const signal = await entered.promise;
			deadline.abort();
			expect(signal.aborted).toBe(true);
		} finally {
			release.resolve();
			await settled.promise;
			timeout.mockRestore();
		}
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("resubmit /goal"), "warning");
		expect(confirm).not.toHaveBeenCalled();
		expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("idle");
		expect(h.faux.state.callCount).toBe(1);
	});

	it.each([
		{ name: "empty criteria", criteria: [] },
		{ name: "array proposal", array: true, criteria: [{ id: "file", kind: "artifact", path: "result" }] },
		{
			name: "duplicate normalized IDs",
			criteria: [
				{ id: 1, kind: "prose", text: "done" },
				{ id: "1", kind: "artifact", path: "result" },
			],
		},
		{ name: "invalid criterion field", criteria: [{ id: "file", kind: "artifact", path: ["result"] }] },
		{ name: "invalid criterion ID", criteria: [{ id: true, kind: "artifact", path: "result" }] },
		{ name: "invalid exclusions", criteria: [{ id: "file", kind: "artifact", path: "result" }], exclusions: [1] },
		{ name: "invalid tracker", criteria: [{ id: "file", kind: "artifact", path: "result" }], tracker: {} },
	])("#268: $name cannot reach confirmation or modify the saved goal", async ({ name: _name, array, ...proposal }) => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const settled = createDeferred();
		const notify = vi.fn();
		const confirm = vi.fn(async () => false);
		const inputs: unknown[] = [];
		h.setResponses([
			(context) => {
				inputs.push({
					tools: context.tools ?? [],
					messages: context.messages.map((message) => [message.role, JSON.parse(getMessageText(message))]),
				});
				const draft = { exclusions: [], stopAndAsk: [], ...proposal };
				return fauxAssistantMessage(JSON.stringify(array ? [draft] : draft));
			},
		]);
		const goalInputs = {
			objective: "ship the artifact",
			doneCondition: "artifact exists",
			maxTurns: 3,
			tokenBudget: 1000,
		};
		await h.session.promptFromGoalEditor("/goal ship the artifact", undefined, {
			editor: async () => JSON.stringify(goalInputs),
			confirm,
			notify,
			settled: settled.resolve,
		});
		await settled.promise;
		expect(inputs).toEqual([{ tools: [], messages: [["user", { ...goalInputs, workspace: expect.any(String) }]] }]);
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Clarify and resubmit /goal"), "warning");
		expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("idle");
		expect(h.faux.state.callCount).toBe(1);
	});

	it.each(["form", "provider"] as const)(
		"#268: cancels an intake held at the %s before it can confirm",
		async (held) => {
			const h = await createHarness({ persistSession: true });
			harnesses.push(h);
			const entered = createDeferred<void>();
			const providerSignal = createDeferred<AbortSignal | undefined>();
			const release = createDeferred<void>();
			const settled = createDeferred<void>();
			const answer = JSON.stringify({
				objective: "ship the artifact",
				doneCondition: "artifact exists",
				maxTurns: 1,
			});
			const proposal = fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			);
			const confirm = vi.fn(async () => false);
			const notify = vi.fn();
			const draft = vi.fn<FauxResponseFactory>(async (_context, opts) => {
				providerSignal.resolve(opts?.signal);
				if (held === "provider") entered.resolve();
				await release.promise;
				return proposal;
			});
			h.setResponses([draft]);
			const ui = {
				editor: async () => {
					if (held === "form") {
						entered.resolve();
						await release.promise;
					}
					return answer;
				},
				confirm,
				notify,
				settled: settled.resolve,
			};
			await h.session.promptFromGoalEditor("/goal", undefined, ui);
			await entered.promise;
			const signal = held === "provider" ? await providerSignal.promise : undefined;
			try {
				await h.session.promptFromGoalEditor("/goal cancel");
				if (held === "provider") expect(signal?.aborted).toBe(true);
			} finally {
				release.resolve();
				await settled.promise;
			}
			expect(confirm).not.toHaveBeenCalled();
			if (held === "form")
				expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/goal form.*\/goal/i), "warning");
			else expect(notify).not.toHaveBeenCalled();
			expect(draft).toHaveBeenCalledTimes(held === "provider" ? 1 : 0);
			expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("idle");
		},
	);

	it("#268: dispose aborts a held goal draft without writing a receipt", async () => {
		const h = await createGoalHarness();
		const entered = createDeferred<AbortSignal>();
		const release = createDeferred();
		const settled = createDeferred();
		const confirm = vi.fn(async () => false);
		h.setResponses([
			async (_context, options) => {
				if (!options?.signal) throw new Error("Missing draft signal");
				entered.resolve(options.signal);
				await release.promise;
				return fauxAssistantMessage("Late draft.");
			},
		]);
		await h.session.promptFromGoalEditor("/goal ship", undefined, {
			editor: async () => JSON.stringify({ objective: "ship", doneCondition: "result exists", maxTurns: 1 }),
			confirm,
			notify: () => {},
			settled: settled.resolve,
		});
		const signal = await entered.promise;
		const file = h.sessionManager.getSessionFile()!;
		try {
			h.session.dispose();
			expect.soft(signal.aborted).toBe(true);
		} finally {
			release.resolve();
			await settled.promise;
		}
		const saved = SessionManager.open(file);
		expect(
			saved.getEntries().some((entry) => entry.type === "custom" && entry.customType === "goal_draft_usage"),
		).toBe(false);
		expect(confirm).not.toHaveBeenCalled();
	});

	it.each(["bound link abort", "branch exit"] as const)(
		"#268: a %s retires a held draft before settlement",
		async (action) => {
			const h = await createGoalHarness();
			h.setResponses([fauxAssistantMessage("First branch."), fauxAssistantMessage("Leave this leaf.")]);
			await h.session.prompt("First turn");
			const branch = h.sessionManager.getLeafId();
			if (!branch) throw new Error("The fixture needs an earlier branch entry");
			await h.session.prompt("Second turn");
			const entered = createDeferred<AbortSignal>();
			const release = createDeferred();
			const settled = createDeferred();
			const bound = new AbortController();
			const confirm = vi.fn(async () => true);
			h.setResponses([
				async (_context, options) => {
					if (!options?.signal) throw new Error("Missing draft signal");
					entered.resolve(options.signal);
					await release.promise;
					return fauxAssistantMessage(
						JSON.stringify({
							criteria: [{ id: "file", kind: "artifact", path: "result" }],
							exclusions: [],
							stopAndAsk: [],
						}),
					);
				},
			]);
			await h.session.promptFromGoalEditor(
				"/goal ship",
				{ signal: bound.signal },
				{
					editor: async () => JSON.stringify({ objective: "ship", doneCondition: "result exists", maxTurns: 1 }),
					confirm,
					notify: () => {},
					settled: settled.resolve,
				},
			);
			const draftSignal = await entered.promise;
			try {
				if (action === "branch exit") await h.session.navigateTree(branch, { summarize: false });
				else bound.abort();
				expect(draftSignal.aborted).toBe(true);
			} finally {
				release.resolve();
				await settled.promise;
			}
			expect(confirm).not.toHaveBeenCalled();
			expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("idle");
			expect(h.faux.state.callCount).toBe(3);
		},
	);

	it("#268: counts only a replacement draft's usage and never replays either attempt", async () => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const entered = createDeferred();
		const release = createDeferred();
		const retired = createDeferred();
		const confirmed = createDeferred();
		const draft = fauxAssistantMessage(
			JSON.stringify({
				criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
				exclusions: [],
				stopAndAsk: [],
			}),
		);
		const preview = vi.fn(async () => true);
		h.setResponses([
			async () => {
				entered.resolve();
				await release.promise;
				return draft;
			},
			draft,
			fauxAssistantMessage("Progress report."),
		]);
		const ui = (objective: string, settled: () => void) => ({
			editor: async () => JSON.stringify({ objective, doneCondition: "artifact exists", maxTurns: 1 }),
			confirm: preview,
			notify: () => {},
			settled,
		});
		await h.session.promptFromGoalEditor("/goal original", undefined, ui("original", retired.resolve));
		await entered.promise;
		try {
			await h.session.promptFromGoalEditor("/goal replacement", undefined, ui("replacement", confirmed.resolve));
			await confirmed.promise;
			await h.session.waitForSessionInputIdle();
		} finally {
			release.resolve();
			await retired.promise;
		}
		const file = h.sessionManager.getSessionFile()!;
		const saved = SessionManager.open(file);
		const records = saved
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === "goal_draft_usage"
					? [entry.data as { attemptId: string; usage: { input: number; output: number } }]
					: [],
			);
		const goal = restoreGoalState(saved.getBranch());
		expect(goal).toMatchObject({ objective: "replacement", turnsUsed: 1, status: "limit_reached" });
		expect(records).toHaveLength(2);
		expect(records[0]?.attemptId).toBe(goal.contract?.revision);
		expect(records[1]?.attemptId).not.toBe(records[0]?.attemptId);
		for (const { usage } of records) {
			expect(usage.input).toBeGreaterThan(0);
			expect(usage.output).toBeGreaterThan(0);
		}
		const report = h.session.messages.find(
			(message) => message.role === "assistant" && getMessageText(message) === "Progress report.",
		);
		if (report?.role !== "assistant") throw new Error("missing final response");
		expect(goal.tokensUsed).toBe(
			records[0].usage.input + records[0].usage.output + report.usage.input + report.usage.output,
		);
		expect(preview).toHaveBeenCalledTimes(1);
		const reopened = await createHarness({ existingSessionFile: file });
		harnesses.push(reopened);
		await reopened.session.waitForSessionInputIdle();
		expect(reopened.faux.state.callCount).toBe(0);
		expect(restoreGoalState(reopened.sessionManager.getBranch())).toEqual(goal);
	});

	it("#268 v10: saves three model-turn debits across two separate tool rounds", async () => {
		const echo: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo the round marker.",
			parameters: Type.Object({ marker: Type.String() }),
			execute: async (_id, params) => ({ content: [fauxText((params as { marker: string }).marker)], details: {} }),
		};
		const h = await createGoalHarness([echo]);
		const requests: Array<{ turns: number | undefined; reminder: string[]; results: string[] }> = [];
		const observe =
			(reply: AssistantMessage): FauxResponseFactory =>
			(context) => {
				const saved = restoreGoalState(readSavedSessionBranch(h.sessionManager.getSessionFile()!));
				requests.push({
					turns: saved.turnsUsed,
					reminder: goalReminderBytes(context.messages.map(getMessageText)),
					results: context.messages.filter((message) => message.role === "toolResult").map(getMessageText),
				});
				return reply;
			};
		await startConfirmedGoal(h, "finish the artifact", 3, [
			observe(fauxAssistantMessage(fauxToolCall("echo", { marker: "first" }), { stopReason: "toolUse" })),
			observe(fauxAssistantMessage(fauxToolCall("echo", { marker: "second" }), { stopReason: "toolUse" })),
			observe(fauxAssistantMessage("Final progress report.")),
		]);
		await h.session.waitForSessionInputIdle();
		expect(visibleAssistantTexts(h)).toEqual(["Final progress report."]);
		expect(requests.map(({ results }) => results)).toEqual([[], ["first"], ["first", "second"]]);
		expect(requests.map(({ turns }) => turns)).toEqual([1, 2, 3]);
		expect(requests[0].reminder).toEqual([expect.stringContaining("finish the artifact")]);
		expect(requests[1].reminder).toEqual(requests[0].reminder);
		expect(requests[2].reminder).toEqual([expect.stringContaining("finish the artifact")]);
		await h.session.promptFromGoalEditor("/goal status");
		expect(h.session.messages.map(getMessageText)).toContainEqual(
			expect.stringContaining("Model turns: 3 / 3 used."),
		);
		expect(h.getPendingResponseCount()).toBe(0);
	});

	it("#268 v10: queued user input starts active and spends the last turn before tools", async () => {
		const execute = vi.fn(async () => ({ content: [fauxText("unexpected execution")], details: {} }));
		const h = await createGoalHarness([
			{ name: "deny", label: "Deny", description: "Must not run at the cap.", parameters: Type.Object({}), execute },
		]);
		const accepted = createDeferred<boolean>();
		const preview = createDeferred();
		const requests: Array<{ state: ReturnType<typeof restoreGoalState>; input: string[] }> = [];
		const confirming = startConfirmedGoal(
			h,
			"finish the artifact",
			1,
			[
				(context) => {
					requests.push({
						state: restoreGoalState(readSavedSessionBranch(h.session.sessionFile!)),
						input: context.messages.map(getMessageText),
					});
					return fauxAssistantMessage([fauxText("Progress report."), fauxToolCall("deny", {})], {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage("Unexpected additional turn."),
			],
			{
				confirm: () => {
					preview.resolve();
					return accepted.promise;
				},
			},
		);
		await preview.promise;
		const hold = h.session.acquireQueuedWorkPause();
		try {
			await h.session.followUp("inspect the artifact", undefined, { resumeIfIdle: true });
			expect(h.session.goalState.status).toBe("idle");
			accepted.resolve(true);
			await confirming;
		} finally {
			accepted.resolve(false);
			hold.release();
		}
		await h.session.waitForSessionInputIdle();
		expect(requests).toMatchObject([{ state: { status: "limit_reached", turnsUsed: 1 } }]);
		expect(requests[0].input.filter((message) => message === "inspect the artifact")).toEqual([
			"inspect the artifact",
		]);
		expect(requests[0].input.join("\n")).toContain("This is the final admitted goal turn");
		expect(execute).not.toHaveBeenCalled();
		expect(visibleAssistantTexts(h)).toEqual(["Progress report."]);
		expect(h.getPendingResponseCount()).toBe(1);
	});

	it.each([false, true])(
		"#268 v10: streaming Esc matches fork/main with a live child and queued steering (goal=%s)",
		async (active) => {
			const observed = await observeStreamingEscape(
				active ? (h, responses) => startConfirmedGoal(h, "finish the artifact", 2, responses) : ordinaryEscapeStart,
			);
			expect(observed).toEqual({
				...BASE_ESCAPE_OUTCOME,
				status: active ? "paused" : "idle",
				turnsUsed: active ? 1 : 0,
			});
		},
	);

	it("#916 keeps the goal active when the session closes at the end of a run that would be retried", async () => {
		const h = await createHarness({
			persistSession: true,
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		});
		const { session } = h;
		const refined = createDeferred();
		const ended = createDeferred();
		try {
			let closing: Promise<void> | undefined;
			Object.assign(session, { _drainPendingRefinementForDisposal: () => refined.promise });
			await startConfirmedGoal(h, "finish the artifact", 3, [
				() => {
					session.subscribe((event) => {
						if (event.type !== "agent_end") return;
						closing ??= session.disposeAsync();
						ended.resolve();
					});
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded_error" });
				},
				fauxAssistantMessage("late"),
			]);
			await ended.promise;
			await session.agent.waitForIdle();
			// The end of the run is processed before the close stops it.
			await new Promise((resolve) => setImmediate(resolve));
			refined.resolve();
			await closing;
			expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({ status: "active" });
		} finally {
			refined.resolve();
			h.cleanup();
		}
	});

	it("#268 P1: Bash started under a held goal delivers once without resuming it", async () => {
		const h = await createHarness({ persistSession: true });
		const { session } = h;
		try {
			session.setMeshFollowUpPending(true);
			const ownedRequests: string[][] = [];
			await startConfirmedGoal(h, "finish the P1 goal", 3, [
				(context) => {
					ownedRequests.push(requestBytes(context));
					return fauxAssistantMessage("Goal setup finished.");
				},
			]);
			await session.waitForSessionInputIdle();
			expect(session.goalState.status).toBe("active");
			const paused = createDeferred();
			await session.promptFromGoalEditor("/goal pause", undefined, {
				editor: async () => undefined,
				confirm: async () => true,
				notify: () => {},
				settled: paused.resolve,
			});
			await paused.promise;
			session.setMeshFollowUpPending(false);
			expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({ status: "paused", turnsUsed: 1 });
			const command = "read value < p1-release; printf 'ordinary-p1'";
			const seen: string[][] = [];
			const saved = () => {
				h.sessionManager.flushNow();
				return SessionManager.open(session.sessionFile!).getEntries();
			};
			const goalRows = () =>
				saved().filter((entry) => entry.type === "custom" && entry.customType === GOAL_STATE_CUSTOM_TYPE);
			const held = goalRows();
			expect(held.length).toBeGreaterThan(0);
			expect(session.goalState.status).toBe("paused");
			h.setResponses([
				fauxAssistantMessage(
					fauxToolCall("ipython", {
						code: `import os\nfrom rlm import bash\nos.mkfifo('p1-release')\njob = bash(${JSON.stringify(command)})\njob.pid`,
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Ordinary command is running in the background."),
			]);
			await session.prompt("Start the ordinary background command.");
			await session.waitForSessionInputIdle();
			const kernel = (session as unknown as { _ipythonKernelProvisioner: IpythonKernelProvisioner })
				._ipythonKernelProvisioner.manager;
			if (!kernel) throw new Error("Expected the real session kernel");
			expect(kernel.hasBackgroundWork).toBe(true);
			expect(goalRows()).toEqual(held);
			const calls = h.faux.state.callCount;
			h.setResponses([
				(context) => {
					seen.push(requestBytes(context));
					return fauxAssistantMessage("Handled ordinary Bash completion.");
				},
			]);
			const done = createDeferred();
			const { options } = kernel as unknown as { options: { onBackgroundWorkSettled(): void } };
			const onSettled = options.onBackgroundWorkSettled;
			const spy = vi.spyOn(options, "onBackgroundWorkSettled").mockImplementation(() => {
				onSettled();
				done.resolve();
			});
			try {
				expect((await kernel.execute("with open('p1-release', 'w') as gate: gate.write('go\\n')")).status).toBe(
					"ok",
				);
				await done.promise;
				await session.waitForRlmQuiescence();
			} finally {
				spy.mockRestore();
			}
			const notices = saved().filter(
				(entry) => entry.type === "custom_message" && entry.customType === ASYNC_BASH_COMPLETION_CUSTOM_TYPE,
			);
			const after = goalRows();
			expect(h.faux.state.callCount - calls).toBe(1);
			expect(seen).toHaveLength(1);
			expect(
				seen[0].map((message) => getMessageText(JSON.parse(message))).filter((text) => text.includes("[bash-done")),
			).toEqual([expect.stringContaining(`Command: ${JSON.stringify(command)}`)]);
			expect(ownedRequests).toHaveLength(1);
			const [first] = ownedRequests;
			expect(goalReminderBytes(first)).toEqual([expect.stringContaining("finish the P1 goal")]);
			const ordinaryPrefix = first.filter((message) => !message.includes("[goal: "));
			expect(ordinaryPrefix.length).toBeGreaterThan(0);
			expect(seen[0].slice(0, ordinaryPrefix.length)).toEqual(ordinaryPrefix);
			expect(goalReminderBytes(seen[0])).toEqual([]);
			expect(notices).toMatchObject([{ details: { command, exitCode: 0 } }]);
			expect(after).toEqual(held);
			expect(session.goalState.status).toBe("paused");
		} finally {
			try {
				await session.disposeAsync({ kernelSnapshot: false });
			} finally {
				h.cleanup();
			}
		}
	});

	async function heldGoalFixture(rlmDepth = 0, maxTurns = 2) {
		const h = await createHarness({ persistSession: true, rlmDepth });
		const child = await createHarness({ rlmDepth: rlmDepth + 1 });
		harnesses.push(h, child);
		expect(h.session.registerRlmChildSession("worker", child.session)).toBe(true);
		const started = createDeferred();
		const release = createDeferred();
		child.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Finished the retained turn without replying.");
			},
		]);
		const childTurn = child.session.promptAndWait("Do a follow-up task.", { source: "extension" });
		const finishChild = async () => {
			release.resolve();
			await childTurn;
			await child.session.waitForIdle();
		};
		await started.promise;
		await startConfirmedGoal(h, "finish the artifact", maxTurns, [
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("Continued the goal."),
		]);
		await h.session.waitForIdle();
		expect(getAssistantTexts(h)).toContain("Waiting for the child.");
		expect(h.session.goalState.status).toBe("active");
		return { h, child, finishChild };
	}

	it("peterkc/prime-agent#473 resumes a held goal before a one-shot run returns", async () => {
		const { h, finishChild } = await heldGoalFixture();
		await finishChild();
		await waitForHeadlessCompletion(h.session, { waitForRlmQuiescence: true, oneShot: {} });
		expect(getAssistantTexts(h)).toContain("Continued the goal.");
	});

	it("peterkc/prime-agent#473 resumes a goal that is held twice during one wait", async () => {
		const { h, child, finishChild } = await heldGoalFixture(0, 3);
		await finishChild();
		const started = createDeferred();
		const release = createDeferred();
		let childTurn: Promise<unknown> | undefined;
		child.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Finished the second task.");
			},
		]);
		h.setResponses([
			async () => {
				childTurn = child.session.promptAndWait("Do another task.", { source: "extension" });
				await started.promise;
				return fauxAssistantMessage("Waiting again.");
			},
			fauxAssistantMessage("Used the last goal turn."),
		]);
		const completion = waitForHeadlessCompletion(h.session, { waitForRlmQuiescence: true, oneShot: {} });
		try {
			await started.promise;
			await h.session.waitForIdle();
			expect(getAssistantTexts(h).at(-1)).toBe("Waiting again.");
		} finally {
			release.resolve();
			await childTurn;
			await completion;
		}
		expect(getAssistantTexts(h).at(-1)).toBe("Used the last goal turn.");
	});

	it("peterkc/prime-agent#473 does not resume the held goal of a subagent", async () => {
		const { h, finishChild } = await heldGoalFixture(1);
		const root = await createHarness();
		harnesses.push(root);
		expect(root.session.registerRlmChildSession("goal-worker", h.session)).toBe(true);
		await finishChild();
		await waitForHeadlessCompletion(root.session, { waitForRlmQuiescence: true, oneShot: {} });
		expect(getAssistantTexts(h)).not.toContain("Continued the goal.");
		expect(h.session.goalState.status).toBe("active");
	});

	it.each([
		{ limit: "turn cap", maxTurns: 2, tokenBudget: undefined, status: "limit_reached", answers: 2 },
		{ limit: "token cap", maxTurns: 5, tokenBudget: 10_000, status: "budget_limited", answers: 1 },
	])("peterkc/prime-agent#696 stops a goal in a subagent at its $limit", async (row) => {
		const h = await createHarness({ persistSession: true, rlmDepth: 1 });
		harnesses.push(h);
		const replies = ["One. ".repeat(row.tokenBudget ?? 1), "Two.", "Three."];
		await startConfirmedGoal(
			h,
			"finish the artifact",
			row.maxTurns,
			replies.map((text) => fauxAssistantMessage(text)),
			{ tokenBudget: row.tokenBudget },
		);
		await h.session.waitForIdle();
		expect(h.session.goalState).toMatchObject({ status: row.status, turnsUsed: row.answers });
		expect(restoreGoalState(readSavedSessionBranch(h.session.sessionFile!)).turnsUsed).toBe(row.answers);
		expect(visibleAssistantTexts(h)).toEqual(replies.slice(0, row.answers));
	});

	it.each([
		{ limit: "turn cap", maxTurns: 2, status: "limit_reached" },
		{ limit: "turn cap after a provider retry", maxTurns: 2, status: "limit_reached", failure: "Connection lost." },
		{
			limit: "turn cap after a compaction",
			maxTurns: 2,
			status: "limit_reached",
			failure: "prompt is too long: 300000 tokens > 200000 maximum",
		},
		{ limit: "token cap", maxTurns: 5, tokenBudget: 10_000, status: "budget_limited" },
	])("peterkc/prime-agent#777 runs a direct tool call only after the goal turn at its $limit", async (row) => {
		const execute = vi.fn(async () => ({ content: [fauxText("ran")], details: {} }));
		const sessionRef: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			settings: { retry: { baseDelayMs: 1 }, compaction: { keepRecentTokens: 1 } },
			tools: [
				createFauxIpythonTool(sessionRef),
				{ name: "probe", label: "Probe", description: "Probe.", parameters: Type.Object({}), execute },
			],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "Summary.", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const direct = () => h.session.runNestedToolCall("direct", "probe", {});
		const duringLastTurn: Awaited<ReturnType<typeof direct>>[] = [];
		await startConfirmedGoal(
			h,
			"finish the artifact",
			row.maxTurns,
			[
				...(row.tokenBudget ? [] : [fauxAssistantMessage("One.")]),
				...(row.failure ? [fauxAssistantMessage("", { stopReason: "error", errorMessage: row.failure })] : []),
				async () => {
					duringLastTurn.push(...(await Promise.all(row.tokenBudget ? [] : [direct()])));
					return fauxAssistantMessage(
						[fauxText("Last. ".repeat(row.tokenBudget ?? 1)), fauxToolCall("probe", {})],
						{ stopReason: "toolUse" },
					);
				},
			],
			{ tokenBudget: row.tokenBudget },
		);
		await h.session.waitForSessionInputIdle();
		await h.session.waitForHeadlessIdle();
		expect(h.session.goalState).toMatchObject({ status: row.status, turnsUsed: row.tokenBudget ? 1 : 2 });
		expect(h.getPendingResponseCount()).toBe(0);
		expect(duringLastTurn.map(({ isError }) => isError)).toEqual(row.tokenBudget ? [] : [true]);
		expect(execute).not.toHaveBeenCalled();
		expect(h.eventsOfType("auto_retry_start")).toHaveLength(row.limit.endsWith("retry") ? 1 : 0);
		expect(h.eventsOfType("compaction_end")).toHaveLength(row.limit.endsWith("compaction") ? 1 : 0);

		expect(await direct()).toMatchObject({ isError: false, result: { content: [{ text: "ran" }] } });
		expect(execute).toHaveBeenCalledOnce();
	});

	it("peterkc/prime-agent#473 does not wait for paused input when a held goal reached its limit", async () => {
		const { h, finishChild } = await heldGoalFixture();
		await h.session.promptAndWait("Use the last goal turn.");
		expect(h.session.goalState.status).toBe("limit_reached");
		const pause = h.session.acquireSessionInputPause();
		try {
			await finishChild();
			await waitForHeadlessCompletion(h.session, { waitForRlmQuiescence: true, oneShot: {} });
		} finally {
			pause.release();
		}
	});

	it("#268 N1: an ordinary child notice wakes one ordinary request", async () => {
		const child = await createHarness({ api: "ordinary-child", provider: "ordinary-child", rlmDepth: 1 });
		harnesses.push(child);
		const text = "Ordinary child result for the next request.";
		child.setResponses([fauxAssistantMessage(text)]);
		const rootRef: { current?: AgentSession } = {};
		const root = await createHarness({
			persistSession: true,
			subagentRuntimeHost: {
				async createRlmSubagentRuntime() {
					return { session: child.session };
				},
				async deleteRlmSubagentRuntime() {},
			},
			tools: [createFauxIpythonTool(rootRef)],
		});
		harnesses.push(root);
		rootRef.current = root.session;
		root.setResponses([
			(context) => {
				expect(JSON.stringify(context.messages).split(text)).toHaveLength(2);
				expect(restoreGoalState(root.sessionManager.getBranch())).toMatchObject({ status: "idle" });
				return fauxAssistantMessage("Read the ordinary child notice.");
			},
		]);
		const { rlm_child_id } = await root.session.runRlmChild("Return ordinary information.");
		expect((await root.session.collectRlmChildren([rlm_child_id], 3_000)).results).toMatchObject([{ settled: true }]);
		// Ordinary notices already wake an idle parent on fork/main.
		await root.session.waitForSessionInputIdle();
		expect(root.faux.state.callCount).toBe(1);
		expect(
			root.sessionManager
				.getBranch()
				.filter(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === RLM_CHILD_TERMINAL_NOTICE_CUSTOM_TYPE &&
						JSON.stringify(entry.content).includes(text),
				),
		).toMatchObject([{ customType: RLM_CHILD_TERMINAL_NOTICE_CUSTOM_TYPE }]);
	});

	it.each([
		{ scenario: "turn cap", status: "limit_reached", maxTurns: 2 },
		{ scenario: "token charge", status: "budget_limited", maxTurns: 3, tokenBudget: 10_000 },
		{ scenario: "terminal error", status: "error", maxTurns: 3 },
		{ scenario: "turn cap with ordinary follow-up", status: "limit_reached", maxTurns: 2, queueOrdinary: true },
	])("#268: drops the queued goal continuation after a child notice ($scenario)", async (row) => {
		const child = await createHarness({ api: "goal-queue-child", provider: "goal-queue-child", rlmDepth: 1 });
		harnesses.push(child);
		const sessionRef: { current?: AgentSession } = {};
		const execute = vi.fn(async () => ({ content: [fauxText("unexpected tool execution")], details: {} }));
		const h = await createHarness({
			persistSession: true,
			settings: { retry: { enabled: false } },
			tools: [
				createFauxIpythonTool(sessionRef),
				{ name: "deny", label: "Deny", description: "Must not run.", parameters: Type.Object({}), execute },
			],
			subagentRuntimeHost: {
				async createRlmSubagentRuntime() {
					return { session: child.session };
				},
				async deleteRlmSubagentRuntime() {},
			},
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const { session } = h;
		const releaseChild = createDeferred();
		const result = "Result from the waiting child.";
		child.setResponses([
			async () => {
				await releaseChild.promise;
				return fauxAssistantMessage(result);
			},
		]);
		const savedBranch = () => readSavedSessionBranch(session.sessionFile!);
		const savedGoal = () => restoreGoalState(savedBranch());
		const observe = (context: Context) => ({ state: savedGoal(), input: context.messages.map(getMessageText) });
		const notices: ReturnType<typeof observe>[] = [];
		const ordinary: ReturnType<typeof observe>[] = [];
		const ordinaryInput = "Ordinary queued input.";
		let continuationWasQueued = false;
		const progress = row.status === "budget_limited" ? "Progress. ".repeat(5_000) : "Final progress report.";
		const completion =
			row.status === "error"
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" })
				: fauxAssistantMessage([fauxText(progress), fauxToolCall("deny", {})], { stopReason: "toolUse" });
		try {
			const { rlm_child_id } = await session.runRlmChild("Return the result when released.");
			await startConfirmedGoal(
				h,
				"finish the artifact",
				row.maxTurns,
				[
					fauxAssistantMessage("Waiting for the child."),
					async (context) => {
						notices.push(observe(context));
						continuationWasQueued = session
							.getSessionActionRecoverySnapshot()
							.actions.some(
								({ payload }) =>
									payload.kind === "turn" &&
									payload.records.some(
										({ role, message }) =>
											role === "primary" &&
											message.role === "custom" &&
											message.customType === "goal_context",
									),
							);
						if (row.queueOrdinary) {
							session.setFollowUpMode("all");
							await session.followUp(ordinaryInput, undefined, { resumeIfIdle: true });
						}
						return completion;
					},
					...(row.queueOrdinary
						? [
								((context) => {
									ordinary.push(observe(context));
									return fauxAssistantMessage("Ordinary reply.");
								}) satisfies FauxResponseFactory,
							]
						: []),
					fauxAssistantMessage("Unexpected stale continuation."),
				],
				{ tokenBudget: row.tokenBudget },
			);
			await session.waitForSessionInputIdle();
			const waiting = savedGoal();
			expect(waiting).toMatchObject({ status: "active", turnsUsed: 1 });
			expect(h.faux.state.callCount).toBe(2);
			releaseChild.resolve();
			expect((await session.collectRlmChildren([rlm_child_id], 3_000)).results).toMatchObject([{ settled: true }]);
			await session.waitForSessionInputIdle();

			expect(h.faux.state.callCount).toBe(row.queueOrdinary ? 4 : 3);
			expect(h.getPendingResponseCount()).toBe(1);
			expect(notices).toHaveLength(1);
			const [notice] = notices;
			expect(continuationWasQueued).toBe(true);
			expect(notice.input.filter((text) => text.includes(result))).toHaveLength(1);
			expect(notice.state).toMatchObject({
				status: row.status === "limit_reached" ? "limit_reached" : "active",
				turnsUsed: 2,
				tokensUsed: waiting.tokensUsed,
			});
			if (row.status === "limit_reached") {
				expect(notice.input.join("\n")).toContain("This is the final admitted goal turn");
			}
			expect(execute).not.toHaveBeenCalled();
			expect(session.getSessionActionRecoverySnapshot().actions).toEqual([]);
			const branch = savedBranch();
			expect(
				branch.filter((entry) => entry.type === "custom_message" && entry.customType === "goal_context"),
			).toHaveLength(1);
			expect(
				branch.filter(
					(entry) => entry.type === "custom_message" && entry.customType === RLM_CHILD_TERMINAL_NOTICE_CUSTOM_TYPE,
				),
			).toHaveLength(1);
			const response = session.messages.filter((message) => message.role === "assistant")[1];
			const held = savedGoal();
			expect(held).toMatchObject({
				status: row.status,
				active: false,
				turnsUsed: 2,
				lastLogicalTurnId: notice.state.lastLogicalTurnId,
				tokensUsed:
					waiting.tokensUsed + (row.status === "error" ? 0 : response.usage.input + response.usage.output),
			});
			if (row.status !== "error") expect(getMessageText(response)).toBe(progress);
			if (row.queueOrdinary) {
				expect(ordinary).toHaveLength(1);
				expect(ordinary[0].state).toEqual(held);
				expect(ordinary[0].input.filter((text) => text === ordinaryInput)).toEqual([ordinaryInput]);
				expect(goalReminderBytes(ordinary[0].input)).toEqual([]);
				expect(
					branch.filter((entry) => entry.type === "message" && getMessageText(entry.message) === ordinaryInput),
				).toHaveLength(1);
			}
		} finally {
			releaseChild.resolve();
			await session.waitForRlmQuiescence();
		}

		if (row.status === "limit_reached" && !row.queueOrdinary) {
			await session.promptFromGoalEditor("/goal extend 1");
			await session.waitForSessionInputIdle();
			expect(h.faux.state.callCount).toBe(3);
			h.setResponses([fauxAssistantMessage("Resumed progress report."), fauxAssistantMessage("Unexpected replay.")]);
			await session.promptFromGoalEditor("/goal resume");
			await session.waitForSessionInputIdle();
			expect(h.faux.state.callCount).toBe(4);
			expect(h.getPendingResponseCount()).toBe(1);
			expect(visibleAssistantTexts(h).at(-1)).toBe("Resumed progress report.");
			expect(savedGoal()).toMatchObject({ status: "limit_reached", turnsUsed: 3, maxTurns: 3 });
			expect(goalContextMessages(h)).toHaveLength(2);
		}
	});

	it("#268: a failed goal clear stops live goal work and reports the write failure", async () => {
		const h = await createGoalHarness();
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "ship the result", 3, [fauxAssistantMessage("Waiting.")]);
		await h.session.waitForSessionInputIdle();
		const file = h.sessionManager.getSessionFile()!;
		const saved = restoreGoalState(readSavedSessionBranch(file));
		expect(saved).toMatchObject({ status: "active", turnsUsed: 1 });
		const writer = vi.spyOn(h.sessionManager, "appendPairedCustomEntries").mockImplementationOnce(() => {
			throw new Error("Fixture clear persistence failed");
		});
		try {
			await h.session.promptFromGoalEditor("/goal clear");
			await h.session.waitForSessionInputIdle();
			expect(writer).toHaveBeenCalledOnce();
		} finally {
			writer.mockRestore();
		}
		expect(h.session.messages.map(getMessageText)).toContainEqual(
			expect.stringContaining("Command failed: Fixture clear persistence failed"),
		);
		expect(h.session.goalState).toMatchObject({ status: "idle", active: false });
		expect(restoreGoalState(readSavedSessionBranch(file))).toEqual(saved);
	});

	it("review: a failed goal resume is reported without an unhandled rejection", async () => {
		const h = await createGoalHarness();
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "ship the result", 3, [fauxAssistantMessage("Waiting.")]);
		await h.session.waitForSessionInputIdle();
		await h.session.promptFromGoalEditor("/goal pause");
		const before = h.session.goalState;
		const failure = vi.spyOn(h.sessionManager, "appendCustomEntryWithRollback").mockImplementationOnce(() => {
			throw new Error("Fixture resume persistence failed");
		});
		await h.session.promptFromGoalEditor("/goal resume");
		await h.session.waitForSessionInputIdle();
		expect(failure).toHaveBeenCalled();
		expect(h.session.goalState).toEqual(before);
		expect(h.session.messages.map(getMessageText)).toContainEqual(
			expect.stringContaining("Command failed: Fixture resume persistence failed"),
		);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("#268: a goal charge write failure preserves the response and stops goal work", async () => {
		const execute = vi.fn(async () => ({ content: [fauxText("unexpected execution")], details: {} }));
		const h = await createGoalHarness([
			{ name: "echo", label: "Echo", description: "Echo", parameters: Type.Object({}), execute },
		]);
		const reply = "Completed a step before the goal charge could be saved.";
		const readSaved = () => restoreGoalState(readSavedSessionBranch(h.session.sessionFile!));
		let debited: ReturnType<typeof readSaved> | undefined;
		const failure = vi.fn(() => {
			throw new Error("Fixture charge persistence failed");
		});
		const append = vi.spyOn(h.sessionManager, "appendCustomEntryWithRollback");
		try {
			await startConfirmedGoal(h, "finish the task", 3, [
				() => {
					debited = readSaved();
					append.mockImplementationOnce(failure);
					return fauxAssistantMessage([fauxText(reply), fauxToolCall("echo", {})], { stopReason: "toolUse" });
				},
			]);
			await h.session.waitForSessionInputIdle();
		} finally {
			append.mockRestore();
		}
		expect(debited).toMatchObject({ status: "active", turnsUsed: 1 });
		expect(failure).toHaveBeenCalledTimes(1);
		expect(
			h
				.eventsOfType("message_end")
				.filter((event) => event.message.role === "assistant")
				.map((event) => getMessageText(event.message)),
		).toEqual([reply]);
		expect(h.session.goalState).toMatchObject({ status: "error", turnsUsed: 1 });
		expect(h.faux.state.callCount).toBe(2);
		expect(execute).not.toHaveBeenCalled();
		const reopened = await createHarness({ existingSessionFile: h.session.sessionFile });
		harnesses.push(reopened);
		await reopened.session.waitForSessionInputIdle();
		expect(visibleAssistantTexts(reopened)).toEqual([reply]);
		expect(reopened.session.goalState).toMatchObject({ status: "error", turnsUsed: 1 });
		expect(reopened.faux.state.callCount).toBe(0);
	});

	it("review: a second confirmation writes its own paused legacy mirror", async () => {
		const h = await createGoalHarness();
		await startConfirmedGoal(h, "first objective", 1, [fauxAssistantMessage("First report.")]);
		await h.session.waitForSessionInputIdle();
		await startConfirmedGoal(h, "second objective", 1, [fauxAssistantMessage("Second report.")]);
		await h.session.waitForSessionInputIdle();
		const branch = readSavedSessionBranch(h.session.sessionFile!);
		const saved = branch.filter((entry) => entry.type === "custom" && entry.customType === GOAL_STATE_CUSTOM_TYPE);
		const mirror = saved
			.slice()
			.reverse()
			.find(
				(entry) =>
					entry.type === "custom" &&
					typeof entry.data === "object" &&
					entry.data !== null &&
					"status" in entry.data &&
					entry.data.status === "paused",
			);
		if (!mirror) throw new Error("missing legacy mirror");
		const mirrorIndex = saved.indexOf(mirror);
		expect(mirror).toMatchObject({
			data: {
				objective: "second objective",
				status: "paused",
				active: false,
				lastReason: GOAL_INTAKE_REQUIRED_REASON,
			},
		});
		if (mirror?.type !== "custom") throw new Error("missing legacy mirror");
		expect(saved[mirrorIndex + 1]).toMatchObject({
			data: {
				version: 1,
				state: { objective: "second objective", status: "active" },
				mirror: { id: mirror.id, order: "before", data: mirror.data },
			},
		});
		expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("limit_reached");
	});

	it.each(["disabled", "without ipython"] as const)(
		"review: goal intake %s refuses before editing or spending",
		async (kind) => {
			const h = await createHarness({ persistSession: true, tools: [] });
			if (kind === "disabled") Reflect.set(h.session, "_includeGoals", false);
			harnesses.push(h);
			const editor = vi.fn(async () =>
				JSON.stringify({ objective: "ship", doneCondition: "result exists", maxTurns: 1 }),
			);
			h.setResponses([fauxAssistantMessage(JSON.stringify({ criteria: [], exclusions: [], stopAndAsk: [] }))]);
			await h.session.promptFromGoalEditor("/goal ship", undefined, {
				editor,
				confirm: async () => true,
				notify: () => {},
			});
			await h.session.waitForSessionInputIdle();
			expect(editor).not.toHaveBeenCalled();
			expect(h.faux.state.callCount).toBe(0);
			expect(h.session.goalState.status).toBe("idle");
			expect(h.session.messages.map(getMessageText)).toContainEqual(
				expect.stringContaining(kind === "disabled" ? "Goals are disabled" : "Goals require the ipython tool"),
			);
		},
	);

	it.each(["resume", "replacement"] as const)(
		"review R4: persists the committed goal state for %s",
		async (operation) => {
			const h = await createGoalHarness();
			h.session.setMeshFollowUpPending(true);
			await startConfirmedGoal(h, "first objective", 3, [fauxAssistantMessage("One step.")]);
			await h.session.waitForSessionInputIdle();
			await h.session.promptFromGoalEditor("/goal pause");
			const boundary = h.sessionManager.getLeafId();
			if (operation === "resume") {
				h.setResponses([fauxAssistantMessage("Resume the first objective.")]);
				await h.session.promptFromGoalEditor("/goal resume");
			} else {
				await startConfirmedGoal(h, "replacement objective", 3, [fauxAssistantMessage("Start the replacement.")]);
			}
			await h.session.waitForSessionInputIdle();
			const branch = h.sessionManager.getBranch();
			const results = branch
				.slice(branch.findIndex((entry) => entry.id === boundary) + 1)
				.flatMap((entry) =>
					entry.type === "custom_message" && entry.customType === "session_slash_command_result"
						? [entry.content]
						: [],
				);
			expect(results).toEqual([
				[
					`Goal active: ${operation === "resume" ? "first objective" : "replacement objective"}`,
					`Model turns: ${operation === "resume" ? 1 : 0} / 3 used.`,
					"While a goal is active, heartbeats, peer messages and job completions use its turns.",
				].join("\n"),
			]);
		},
	);

	it.each(["rejected", "cleared"] as const)(
		"review R6: settles a goal form when its command is %s before execution",
		async (end) => {
			const h = await createGoalHarness();
			const settled = vi.fn();
			const editor = vi.fn(async () => undefined);
			const started = createDeferred();
			const release = createDeferred();
			h.setResponses([
				async () => {
					started.resolve();
					await release.promise;
					return fauxAssistantMessage("Ordinary reply.");
				},
			]);
			const ordinary = h.session.prompt("ordinary question");
			await started.promise;
			if (end === "rejected") {
				const internals = h.session as unknown as {
					_admitSessionInput(): { accepted: boolean; disposition: "queued" };
				};
				vi.spyOn(internals, "_admitSessionInput").mockReturnValueOnce({ accepted: false, disposition: "queued" });
			}
			try {
				await h.session.promptFromGoalEditor(
					"/goal ship the result",
					{ queueIfBusy: true },
					{
						editor,
						confirm: async () => true,
						notify: () => {},
						settled,
					},
				);
				if (end === "cleared") {
					expect(settled).not.toHaveBeenCalled();
					expect(h.session.clearQueue().steering).toEqual(["/goal ship the result"]);
				}
				expect(settled).toHaveBeenCalledOnce();
				expect(editor).not.toHaveBeenCalled();
				expect(h.faux.state.callCount).toBe(1);
			} finally {
				release.resolve();
				await ordinary;
			}
		},
	);

	it.each(["intake", "proposal"] as const)(
		"review R6: the %s editor receives its attempt's abort signal",
		async (stage) => {
			const h = await createGoalHarness();
			const entered = createDeferred<AbortSignal | undefined>();
			const closed = createDeferred<string | undefined>();
			const settled = createDeferred();
			h.setResponses([
				fauxAssistantMessage(
					JSON.stringify({
						criteria: [{ id: "file", kind: "artifact", path: "result" }],
						exclusions: [],
						stopAndAsk: [],
					}),
				),
			]);
			await h.session.promptFromGoalEditor("/goal ship the result", undefined, {
				editor: async (title: string, _prefill?: string, options?: { signal?: AbortSignal }) => {
					if (stage === "proposal" && title !== "Edit goal proposal") {
						return JSON.stringify({ objective: "ship the result", doneCondition: "result exists", maxTurns: 1 });
					}
					entered.resolve(options?.signal);
					return closed.promise;
				},
				select: async () => "Edit proposal",
				confirm: async () => {
					throw new Error("Retired editor must never reach confirmation");
				},
				notify: () => {},
				settled: settled.resolve,
			});
			const signal = await entered.promise;
			try {
				expect(signal?.aborted).toBe(false);
				h.session.requestAbort();
				expect(signal?.aborted).toBe(true);
			} finally {
				closed.resolve(undefined);
				await settled.promise;
			}
			expect(h.session.goalState.status).toBe("idle");
		},
	);

	it("review R5: a malformed proposal edit shows its own syntax error and cannot confirm", async () => {
		const h = await createGoalHarness();
		const edit = '{"criteria": [}';
		let syntax = "";
		try {
			JSON.parse(edit);
		} catch (error) {
			syntax = (error as SyntaxError).message;
		}
		expect(syntax).not.toBe("");
		const confirmed = vi.fn(async () => true);
		const settled = createDeferred();
		const notify = vi.fn();
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "result" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
		]);
		await h.session.promptFromGoalEditor("/goal ship the result", undefined, {
			editor: async (title) =>
				title === "Edit goal proposal"
					? edit
					: JSON.stringify({ objective: "ship the result", doneCondition: "result exists", maxTurns: 1 }),
			select: async () => "Edit proposal",
			confirm: confirmed,
			notify,
			settled: settled.resolve,
		});
		await settled.promise;
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(syntax), "warning");
		expect(confirmed).not.toHaveBeenCalled();
		expect(h.session.goalState.status).toBe("idle");
	});

	it.each([
		"fenced proposal",
		"lead before fenced proposal",
		"lead before bare proposal",
		"extend objective",
	] as const)("review: intake accepts a %s", async (kind) => {
		const h = await createGoalHarness();
		const objective = kind === "extend objective" ? "extend the API docs" : "document the API";
		const proposal = JSON.stringify({
			criteria: [{ id: "file", kind: "artifact", path: "result" }],
			exclusions: [],
			stopAndAsk: [],
		});
		const fenced = `\`\`\`json\n${proposal}\n\`\`\``;
		const text =
			kind === "lead before fenced proposal"
				? `Here is the contract:\n${fenced}\nReview the checks.`
				: kind === "lead before bare proposal"
					? `Here is the contract:\n${proposal}\nReview the checks.`
					: kind === "fenced proposal"
						? fenced
						: proposal;
		h.setResponses([fauxAssistantMessage(text)]);
		const confirmed = vi.fn(async () => false);
		const settled = createDeferred();
		const editor = vi.fn(async (_title: string, prefill?: string) => {
			expect(JSON.parse(prefill!).objective).toBe(objective);
			return JSON.stringify({ objective, doneCondition: "result exists", maxTurns: 1 });
		});
		await h.session.promptFromGoalEditor(`/goal ${objective}`, undefined, {
			editor,
			confirm: confirmed,
			notify: () => {},
			settled: settled.resolve,
		});
		await h.session.waitForSessionInputIdle();
		expect(editor).toHaveBeenCalledOnce();
		await settled.promise;
		expect(confirmed).toHaveBeenCalledOnce();
		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.goalState.status).toBe("idle");
	});

	it.each(["same objective", "new objective"] as const)(
		"review: legacy intake saves only form fields and matching accounting (%s)",
		(variant) => {
			const fields = {
				objective: variant === "same objective" ? "legacy" : "unrelated",
				doneCondition: "ready",
				maxTurns: 1,
			};
			const previous = {
				...emptyGoalState(),
				status: "paused" as const,
				goalId: "legacy-id",
				objective: "legacy",
				tokenBudget: 5,
				tokensUsed: 8,
				createdAt: 7,
				lastError: "old error",
				lastReason: GOAL_INTAKE_REQUIRED_REASON,
			};
			const goal = confirmedGoal(
				fields,
				{ revision: "new-revision", doneCondition: "ready", criteria: [], exclusions: [], stopAndAsk: [] },
				previous,
				3,
				"new-id",
				10,
			);
			const same = variant === "same objective";
			expect(goal).toMatchObject({
				goalId: same ? "legacy-id" : "new-id",
				tokensUsed: same ? 11 : 3,
				createdAt: same ? 7 : 10,
				status: "active",
				turnsUsed: 0,
			});
			expect(goal.tokenBudget).toBeUndefined();
			expect(goal.lastError).toBeUndefined();
		},
	);

	it.each(["cold reopen", "restart checkpoint"] as const)(
		"#268 AC-7: preserves the neutral pause and saved debit after %s",
		async (kind) => {
			const first = await createGoalHarness();
			first.session.setMeshFollowUpPending(true);
			await startConfirmedGoal(first, "ship the report", 3, [fauxAssistantMessage("First goal response.")]);
			await first.session.waitForSessionInputIdle();
			const file = first.session.sessionFile!;
			expect(restoreGoalState(readSavedSessionBranch(file))).toMatchObject({ status: "active", turnsUsed: 1 });
			let h = first;
			if (kind === "restart checkpoint") {
				const pause = first.session.acquireQueuedWorkPause();
				try {
					await first.session.waitForSessionInputCheckpoint();
					expect(restoreGoalState(readSavedSessionBranch(file))).toMatchObject({
						status: "paused",
						turnsUsed: 1,
						lastReason: expect.stringContaining("Interrupted by restart"),
					});
				} finally {
					pause.release();
				}
			} else {
				await first.session.disposeAsync({ kernelSnapshot: false });
				const ref: { current?: AgentSession } = {};
				h = await createHarness({ existingSessionFile: file, tools: [createFauxIpythonTool(ref)] });
				ref.current = h.session;
				harnesses.push(h);
			}
			const before = restoreGoalState(h.sessionManager.getBranch());
			expect(before).toMatchObject({
				status: "paused",
				turnsUsed: 1,
				lastReason: expect.stringContaining("/goal resume"),
			});
			expect(before.lastReason).not.toBe(GOAL_USER_STOP_PAUSE_REASON);
			const lastSaved = h.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === GOAL_STATE_CUSTOM_TYPE)
				.slice(-2);
			expect(lastSaved).toMatchObject([
				{ data: { version: 1, state: { status: "paused" } } },
				{ data: { status: "paused", active: false, lastReason: GOAL_INTAKE_REQUIRED_REASON } },
			]);
			h.setResponses([fauxAssistantMessage("Ordinary reply.")]);
			await h.session.prompt("ordinary input");
			expect(h.session.goalState).toMatchObject({ status: "paused", turnsUsed: 1 });
			h.session.setMeshFollowUpPending(true);
			h.setResponses([fauxAssistantMessage("Resumed owned response.")]);
			await h.session.promptFromGoalEditor("/goal resume");
			await h.session.waitForSessionInputIdle();
			expect(getAssistantTexts(h)).toContain("Resumed owned response.");
			expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
				goalId: before.goalId,
				contract: before.contract,
				turnsUsed: 2,
				maxTurns: 3,
			});
			await h.session.promptFromGoalEditor("/goal resume");
			await h.session.waitForSessionInputIdle();
			expect(restoreGoalState(h.sessionManager.getBranch()).turnsUsed).toBe(2);
		},
	);

	it("#268: a real failed debit append refuses the owned request", async () => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const confirmed = createDeferred();
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			fauxAssistantMessage("Unexpected uncharged send."),
		]);
		let obstructed: { file: string; backup: string } | undefined;
		const unsubscribe = h.session.subscribe((event) => {
			if (obstructed || event.type !== "goal_update" || event.goal.status !== "active" || event.goal.turnsUsed !== 0)
				return;
			const file = h.sessionManager.getSessionFile()!;
			const backup = `${file}.fixture-backup`;
			renameSync(file, backup);
			mkdirSync(file);
			obstructed = { file, backup };
		});
		try {
			await h.session.promptFromGoalEditor("/goal", undefined, {
				editor: async () =>
					JSON.stringify({ objective: "ship the artifact", doneCondition: "artifact exists", maxTurns: 2 }),
				confirm: async () => true,
				notify: () => {},
				settled: confirmed.resolve,
			});
			await confirmed.promise;
			await h.session.waitForSessionInputIdle();
		} finally {
			unsubscribe();
			if (obstructed) {
				rmdirSync(obstructed.file);
				renameSync(obstructed.backup, obstructed.file);
			}
		}
		expect(obstructed).toBeDefined();
		expect(h.faux.state.callCount).toBe(1);
		expect(restoreGoalState(SessionManager.open(obstructed!.file).getBranch()).turnsUsed).toBe(0);
		expect(h.eventsOfType("goal_update")).toContainEqual(
			expect.objectContaining({
				goal: expect.objectContaining({ status: "error", lastError: "Goal work needs a writable saved session." }),
			}),
		);
	});

	it.each(["ephemeral", "interrupted"] as const)(
		"#268: keeps the %s owned request from sending without blocking ordinary work",
		async (kind) => {
			const h = await createHarness({ persistSession: kind === "interrupted" });
			harnesses.push(h);
			const settled = createDeferred();
			const notify = vi.fn();
			h.setResponses([
				fauxAssistantMessage(
					JSON.stringify({
						criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
						exclusions: [],
						stopAndAsk: [],
					}),
				),
				fauxAssistantMessage("Ordinary reply."),
			]);
			let readBeforeAbort: ReturnType<typeof restoreGoalState> | undefined;
			const unsubscribe = h.session.subscribe((event) => {
				if (kind !== "interrupted" || event.type !== "goal_update" || event.goal.turnsUsed !== 1 || readBeforeAbort)
					return;
				readBeforeAbort = restoreGoalState(readSavedSessionBranch(h.sessionManager.getSessionFile()!));
				h.session.agent.abort();
			});
			try {
				await h.session.promptFromGoalEditor("/goal", undefined, {
					editor: async () =>
						JSON.stringify({ objective: "ship the artifact", doneCondition: "artifact exists", maxTurns: 1 }),
					confirm: async () => true,
					notify,
					settled: settled.resolve,
				});
				await settled.promise;
				await h.session.waitForSessionInputIdle();
			} finally {
				unsubscribe();
			}
			expect(h.faux.state.callCount).toBe(1);
			if (kind === "ephemeral") {
				expect(h.sessionManager.getSessionFile()).toBeUndefined();
				expect(notify).toHaveBeenCalledWith(
					expect.stringContaining("Goal work needs a writable saved session."),
					"warning",
				);
				expect(h.session.goalState.status).toBe("idle");
				expect(h.session.goalState.turnsUsed ?? 0).toBe(0);
				await h.session.prompt("ordinary request");
				expect(h.faux.state.callCount).toBe(2);
				expect(visibleAssistantTexts(h)).toEqual(["Ordinary reply."]);
			} else {
				expect(readBeforeAbort).toMatchObject({
					status: "limit_reached",
					turnsUsed: 1,
					lastLogicalTurnId: expect.any(String),
				});
				const reopened = await createHarness({ existingSessionFile: h.sessionManager.getSessionFile() });
				harnesses.push(reopened);
				reopened.setResponses([fauxAssistantMessage("Ordinary reply after restart.")]);
				await reopened.session.waitForSessionInputIdle();
				expect(reopened.faux.state.callCount).toBe(0);
				await reopened.session.prompt("ordinary request");
				expect(visibleAssistantTexts(reopened)).toEqual(["Ordinary reply after restart."]);
				expect(reopened.faux.state.callCount).toBe(1);
				expect(restoreGoalState(reopened.sessionManager.getBranch())).toMatchObject({
					status: "limit_reached",
					turnsUsed: 1,
					lastLogicalTurnId: readBeforeAbort?.lastLogicalTurnId,
				});
			}
		},
	);

	it("#268: adds turns without running and refuses an old editor action for the same goal revision", async () => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const settled = createDeferred();
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			fauxAssistantMessage("First report."),
			fauxAssistantMessage("Second report."),
			fauxAssistantMessage("Unexpected replay."),
		]);
		await h.session.promptFromGoalEditor("/goal ship the artifact", undefined, {
			editor: async () =>
				JSON.stringify({ objective: "ship the artifact", doneCondition: "artifact exists", maxTurns: 1 }),
			confirm: async () => true,
			notify: () => {},
			settled: settled.resolve,
		});
		await settled.promise;
		await h.session.waitForSessionInputIdle();
		const original = h.session.goalState;
		for (const turns of ["0", "9007199254740991", "9007199254740992"]) {
			await h.session.promptFromGoalEditor(`/goal extend ${turns}`);
			await h.session.waitForSessionInputIdle();
			expect(h.session.goalState).toEqual(original);
			expect(h.faux.state.callCount).toBe(2);
		}
		await h.session.prompt("/goal extend 1", { source: "rpc" });
		await h.session.waitForSessionInputIdle();
		expect(h.session.goalState).toEqual(original);
		expect(h.faux.state.callCount).toBe(2);
		const old = h.session.prepareGoalEditorPrompt("/goal extend 1");
		const extend = h.session.prepareGoalEditorPrompt("/goal extend 1");
		await extend();
		await h.session.waitForSessionInputIdle();
		const extended = h.session.goalState;
		expect(extended).toMatchObject({
			status: "paused",
			goalId: original.goalId,
			contract: original.contract,
			maxTurns: 2,
			turnsUsed: 1,
			tokensUsed: original.tokensUsed,
		});
		expect(h.faux.state.callCount).toBe(2);
		await expect(extend()).rejects.toThrow("already submitted");
		await old();
		await h.session.waitForSessionInputIdle();
		expect(h.session.messages.map(getMessageText)).toContainEqual(
			expect.stringContaining("This goal limit has changed"),
		);
		expect(h.session.goalState).toEqual(extended);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("#268: the final charge exhausts tokens before re-arm and denies tools", async () => {
		const execute = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "unexpected execution" }],
			details: {},
		}));
		const sessionRef: { current?: AgentSession } = {};
		const h = await createHarness({
			persistSession: true,
			tools: [
				createFauxIpythonTool(sessionRef),
				{
					name: "must_not_run",
					label: "Denied fixture",
					description: "Must not run on the final report",
					parameters: Type.Object({}),
					execute,
				},
			],
		});
		harnesses.push(h);
		sessionRef.current = h.session;
		const done = createDeferred();
		const seen: Array<{ turns: number | undefined; tokens: number; status: GoalStatus; text: string }> = [];
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			(context) => {
				const saved = restoreGoalState(h.sessionManager.getBranch());
				seen.push({
					turns: saved.turnsUsed,
					tokens: saved.tokensUsed,
					status: saved.status,
					text: context.messages.map(getMessageText).join("\n"),
				});
				return fauxAssistantMessage([fauxText("x".repeat(4_500)), fauxToolCall("must_not_run", {})], {
					stopReason: "toolUse",
				});
			},
		]);
		await h.session.promptFromGoalEditor("/goal", undefined, {
			editor: async () =>
				JSON.stringify({
					objective: "ship the artifact",
					doneCondition: "artifact exists",
					maxTurns: 1,
					tokenBudget: 1000,
				}),
			confirm: async () => true,
			notify: () => {},
			settled: done.resolve,
		});
		await done.promise;
		await h.session.waitForSessionInputIdle();
		expect(seen).toEqual([
			{
				turns: 1,
				tokens: expect.any(Number),
				status: "limit_reached",
				text: expect.stringContaining("Do not use tools or start work"),
			},
		]);
		expect(execute).not.toHaveBeenCalled();
		const saved = restoreGoalState(h.sessionManager.getBranch());
		const response = h.session.messages.filter((message) => message.role === "assistant").at(-1)!;
		expect(seen[0].text).not.toContain("run `await goal.complete()`");
		expect(seen[0].tokens).toBeLessThan(1000);
		expect(response.usage.input + response.usage.output + seen[0].tokens).toBeGreaterThanOrEqual(1000);
		expect(saved).toMatchObject({
			status: "budget_limited",
			tokensUsed: seen[0].tokens + response.usage.input + response.usage.output,
			turnsUsed: 1,
		});
		expect(h.faux.state.callCount).toBe(2);
		const restored = await createHarness({ existingSessionFile: h.sessionManager.getSessionFile()! });
		harnesses.push(restored);
		for (const fixture of [h, restored]) {
			await fixture.session.promptFromGoalEditor("/goal extend 1");
			await fixture.session.waitForSessionInputIdle();
			expect(fixture.session.messages.map(getMessageText)).toContainEqual(
				expect.stringContaining("held at its turn limit"),
			);
			expect(fixture.session.goalState).toMatchObject({
				status: "budget_limited",
				turnsUsed: 1,
				tokensUsed: saved.tokensUsed,
			});
		}
		expect(h.faux.state.callCount).toBe(2);
		expect(restored.faux.state.callCount).toBe(0);
	});

	it("#268: saves a charged report-only final turn before the owned provider receives it", async () => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const editor = vi.fn(async () =>
			JSON.stringify({ objective: "ship the artifact", doneCondition: "artifact exists", maxTurns: 1 }),
		);
		let received!: () => void;
		let fail!: (error: Error) => void;
		const receipt = new Promise<void>((resolve, reject) => {
			received = resolve;
			fail = reject;
		});
		const notify = (message: string) => fail(new Error(message));
		await h.session.bindExtensions({
			uiContext: { editor, confirm: async () => true, notify } as unknown as ExtensionUIContext,
		});
		const requests: Array<{ text: string; status: string; savedTurns?: number }> = [];
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			(context) => {
				const file = h.sessionManager.getSessionFile();
				if (!file) throw new Error("missing saved session");
				const saved = restoreGoalState(readSavedSessionBranch(file));
				requests.push({
					text: context.messages.map(getMessageText).join("\n"),
					status: saved.status,
					savedTurns: saved.turnsUsed,
				});
				received();
				return fauxAssistantMessage("Progress, remaining work, next step.", { stopReason: "aborted" });
			},
		]);
		await h.session.promptFromGoalEditor("/goal ship the artifact");
		await receipt;
		await h.session.waitForSessionInputIdle();
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			status: "limit_reached",
			savedTurns: 1,
			text: expect.stringContaining("Report progress, remaining work and a next step"),
		});
	});

	it.each([
		{ state: "idle", criterion: undefined },
		{ state: "active", criterion: { id: "command", kind: "command", command: "touch unexpected-goal-check" } },
		{ state: "paused", criterion: { id: "artifact", kind: "artifact", path: "result" } },
		{ state: "restored", criterion: { id: "prose", kind: "prose", text: "A human reviews the result" } },
		{ state: "limit_reached", criterion: { id: "unsupported", kind: "unsupported", text: "External evidence" } },
		{
			state: "budget_limited",
			criterion: { id: "command", kind: "command", command: "touch unexpected-goal-check" },
		},
	] as const)("#268: a live kernel cannot record unchecked goal completion ($state)", async ({ state, criterion }) => {
		let h = await createGoalHarness();
		if (criterion) {
			h.session.setMeshFollowUpPending(true);
			await startConfirmedGoal(
				h,
				"ship the artifact",
				state === "limit_reached" ? 1 : 2,
				[fauxAssistantMessage("Progress report.")],
				{ criterion, tokenBudget: state === "budget_limited" ? 1 : undefined },
			);
			await h.session.waitForSessionInputIdle();
		}
		if (state === "paused" || state === "restored") await h.session.promptFromGoalEditor("/goal pause");
		if (state === "restored") {
			h = await createHarness({ existingSessionFile: h.sessionManager.getSessionFile()! });
			harnesses.push(h);
		}
		const before = restoreGoalState(h.sessionManager.getBranch());
		expect(before.status).toBe(state === "restored" ? "paused" : state);
		const handlers = Reflect.get(AgentSession.prototype, "_createKernelHostHandlers").call(h.session);
		const goalPath = join(getBundledSkillsDir(), "goal");
		const provisioner = new IpythonKernelProvisioner(h.tempDir, {
			hostHandlers: handlers,
			pythonSkills: [
				{
					name: "goal",
					importName: "goal",
					packagePath: goalPath,
					pyprojectPath: join(goalPath, "pyproject.toml"),
				},
			],
		});
		try {
			const kernel = await provisioner.ensure();
			const result = await kernel.execute(`
try:
    await goal.complete()
except RuntimeError as error:
    print(error)
`);
			expect(result.status).toBe("ok");
			expect(result.stdout).toContain("Checked goal completion is not available");
			expect(restoreGoalState(h.sessionManager.getBranch())).toEqual(before);
			expect(h.session.goalState.status).toBe(before.status);
			expect(existsSync(join(h.tempDir, "unexpected-goal-check"))).toBe(false);
			expect(h.session.handleGoalHostRequest("goal.get").completion_budget_report).toBeNull();
		} finally {
			await provisioner.dispose();
		}
	});

	it("#268: the goal-owning ipython tool cannot complete the goal", async () => {
		let kernelTool: ReturnType<typeof createIpythonTool>;
		const tool = createIpythonTool(process.cwd());
		const owningTool: typeof tool = { ...tool, execute: (...args) => kernelTool.execute(...args) };
		const h = await createHarness({ persistSession: true, tools: [owningTool] });
		harnesses.push(h);
		const goalPath = join(getBundledSkillsDir(), "goal");
		const provisioner = new IpythonKernelProvisioner(h.tempDir, {
			hostHandlers: Reflect.get(AgentSession.prototype, "_createKernelHostHandlers").call(h.session),
			pythonSkills: [
				{
					name: "goal",
					importName: "goal",
					packagePath: goalPath,
					pyprojectPath: join(goalPath, "pyproject.toml"),
				},
			],
		});
		kernelTool = createIpythonTool(h.tempDir, { provisioner });
		try {
			await startConfirmedGoal(h, "ship the artifact", 2, [
				fauxAssistantMessage(
					fauxToolCall("ipython", {
						code: `
try:
    await goal.complete()
except RuntimeError as error:
    print(error)
`,
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Final report. No check ran."),
			]);
			await h.session.waitForSessionInputIdle();
			const results = h.session.messages.filter(
				(message) => message.role === "toolResult" && message.toolName === "ipython",
			);
			expect(results).toHaveLength(1);
			expect(getMessageText(results[0]!)).toContain("Checked goal completion is not available");
			expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
				status: "limit_reached",
				turnsUsed: 2,
			});
			expect(h.session.handleGoalHostRequest("goal.get").completion_budget_report).toBeNull();
		} finally {
			await provisioner.dispose();
		}
	});

	// The old reader normalizes by spreading the input, so a later write can carry the same mirror fields.
	it.each(["mirror", "resume", "complete", "clear"] as const)(
		"#268: treats a distinct predecessor %s entry as its own state",
		async (mutation) => {
			const original = await createHarness({ persistSession: true });
			harnesses.push(original);
			const paused = {
				...emptyGoalState(),
				status: "paused",
				goalId: "legacy",
				objective: "write the artifact",
			};
			const mirrorEntryId = original.sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, paused);
			original.sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, {
				version: 1,
				state: {
					...paused,
					status: "active",
					active: true,
					maxTurns: 5,
					turnsUsed: 2,
					contract: {
						revision: "confirmed",
						doneCondition: "artifact exists",
						criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
						exclusions: [],
						stopAndAsk: [],
					},
				},
				mirror: { id: mirrorEntryId, order: "before", data: paused },
			});
			if (mutation !== "mirror") {
				const legacy =
					mutation === "clear"
						? emptyGoalState()
						: {
								...paused,
								status: mutation === "resume" ? "active" : "complete",
								active: mutation === "resume",
							};
				original.sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, legacy);
			}
			original.sessionManager.flushNow();
			const sessionFile = original.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("missing persisted session");
			const reopened = await createHarness({ existingSessionFile: sessionFile });
			harnesses.push(reopened);
			const expected = { mirror: "paused", resume: "paused", complete: "complete", clear: "idle" }[mutation];
			expect(reopened.session.goalState.status).toBe(expected);
			if (mutation === "mirror")
				expect(reopened.session.goalState).toMatchObject({
					turnsUsed: 2,
					maxTurns: 5,
					lastReason: expect.stringContaining("/goal resume"),
				});
			else expect(reopened.session.goalState).not.toHaveProperty("turnsUsed");
		},
	);

	it.each(["active", "paused", "budget_limited", "complete", "idle"] as const)(
		"#268: a restored legacy %s goal cannot wake on ordinary input",
		async (status) => {
			const original = await createHarness({ persistSession: true });
			harnesses.push(original);
			original.sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, {
				...emptyGoalState(),
				active: status === "active",
				status,
				...(status === "idle" ? {} : { goalId: "legacy-id", objective: "write the artifact" }),
				lastReason: GOAL_USER_STOP_PAUSE_REASON,
				tokensUsed: 26,
				tokenBudget: 40,
				timeUsedSeconds: 13,
				continuationsUsed: 3,
			});
			original.sessionManager.flushNow();
			const sessionFile = original.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("missing persisted session");
			const reopened = await createHarness({ existingSessionFile: sessionFile });
			harnesses.push(reopened);
			const terminal = status === "complete" || status === "idle";
			const expectedStatus = terminal ? status : "paused";
			expect(reopened.session.goalState).toMatchObject({
				active: false,
				status: expectedStatus,
				tokensUsed: 26,
				tokenBudget: 40,
				timeUsedSeconds: 13,
				continuationsUsed: 3,
			});
			const requests: string[][] = [];
			reopened.setResponses([
				(context) => {
					requests.push(context.messages.map(getMessageText));
					return fauxAssistantMessage("ordinary work");
				},
			]);
			await reopened.session.prompt("Do the unrelated work.");
			await reopened.session.waitForHeadlessIdle();
			expect(requests).toHaveLength(1);
			expect(requests[0].at(-1)).toBe("Do the unrelated work.");
			expect(requests[0].join("\n")).not.toContain("write the artifact");
			expect(reopened.session.goalState.status).toBe(expectedStatus);
		},
	);

	it.each([{ version: 987 }, { version: 1, state: "unreadable" }])(
		"#268: stops on an unreadable newest goal record ($version)",
		async (record) => {
			const original = await createHarness({ persistSession: true });
			harnesses.push(original);
			original.sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, {
				...emptyGoalState(),
				active: true,
				status: "active",
				goalId: "legacy-id",
				objective: "write the artifact",
			});
			original.sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, record);
			original.sessionManager.flushNow();
			const sessionFile = original.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("missing persisted session");
			const reopened = await createHarness({ existingSessionFile: sessionFile });
			harnesses.push(reopened);
			expect(reopened.session.goalState).toMatchObject({ active: false, status: "error" });
			const requests: string[][] = [];
			reopened.setResponses([
				(context) => {
					requests.push(context.messages.map(getMessageText));
					return fauxAssistantMessage("ordinary work");
				},
			]);
			await reopened.session.prompt("Do the unrelated work.");
			await reopened.session.waitForHeadlessIdle();
			expect(requests).toHaveLength(1);
			expect(requests[0].at(-1)).toBe("Do the unrelated work.");
			expect(requests[0].join("\n")).not.toContain("write the artifact");
		},
	);

	it("#268: automatic goal continuations spend one model turn each until the cap", async () => {
		const harness = await createGoalHarness();
		const receipts: Array<{ id: string | undefined; turns: number | undefined; lastUser: string }> = [];
		await startConfirmedGoal(
			harness,
			"finish the task",
			3,
			["I need another step.", "The work is almost complete.", "Progress, remaining work and next step."].map(
				(reply) => (context) => {
					const saved = restoreGoalState(harness.sessionManager.getBranch());
					receipts.push({
						id: saved.lastLogicalTurnId,
						turns: saved.turnsUsed,
						lastUser: getMessageText(context.messages.filter((message) => message.role === "user").at(-1)!),
					});
					return fauxAssistantMessage(reply);
				},
			),
		);
		await harness.session.waitForSessionInputIdle();
		expect(visibleAssistantTexts(harness)).toEqual([
			"I need another step.",
			"The work is almost complete.",
			"Progress, remaining work and next step.",
		]);
		expect(receipts.map((receipt) => receipt.turns)).toEqual([1, 2, 3]);
		expect(new Set(receipts.map((receipt) => receipt.id)).size).toBe(3);
		expect(receipts[2].lastUser).toContain("<objective>\nfinish the task\n</objective>");
		expect(receipts[2].lastUser).toContain("This is the final admitted goal turn");
		expect(harness.eventsOfType("goal_update").find(({ goal }) => goal.status !== "active")?.goal.status).toBe(
			"limit_reached",
		);
		expect(goalContextMessages(harness)).toHaveLength(3);
		expect(getMessageText(goalContextMessages(harness)[0])).toMatch(/^\[goal: continuation\]\n\n/);
		expect(harness.session.goalState).toMatchObject({
			active: false,
			status: "limit_reached",
			turnsUsed: 3,
		});
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("#268: the host reads snapshots; only a confirmed replacement changes the held goal", async () => {
		const harness = await createGoalHarness();
		expect(harness.session.handleGoalHostRequest("goal.get")).toEqual({
			goal: null,
			remaining_tokens: null,
			completion_budget_report: null,
		});
		await startConfirmedGoal(harness, "write a benchmark note", 1, [fauxAssistantMessage("First report.")], {
			tokenBudget: 50000,
		});
		await harness.session.waitForSessionInputIdle();
		const held = harness.session.handleGoalHostRequest("goal.get");
		expect(held.goal).toMatchObject({
			objective: "write a benchmark note",
			status: "limit_reached",
			token_budget: 50000,
		});
		expect(held.remaining_tokens).toBe(50000 - held.goal!.tokens_used);
		expect(held.completion_budget_report).toBeNull();
		await startConfirmedGoal(harness, "declined replacement", 1, [], { confirm: async () => false });
		expect(harness.session.handleGoalHostRequest("goal.get")).toEqual(held);
		await startConfirmedGoal(harness, "second goal", 1, [fauxAssistantMessage("Second report.")]);
		await harness.session.waitForSessionInputIdle();
		const next = harness.session.handleGoalHostRequest("goal.get");
		expect(next.goal).toMatchObject({ objective: "second goal", status: "limit_reached" });
		expect(next.goal?.goal_id).not.toBe(held.goal?.goal_id);
		expect(harness.session.goalState).toMatchObject({ continuationsUsed: 0, turnsUsed: 1 });
	});

	it.each([
		{
			name: "goal.create without an objective",
			type: "goal.create",
			payload: {},
			active: false,
			error: "Use /goal in an interactive editor",
		},
		{
			name: "an unknown request type",
			type: "goal.nonsense",
			payload: {},
			active: false,
			error: 'unknown goal request type "goal.nonsense"',
		},
		{
			name: "goal.complete without a goal",
			type: "goal.complete",
			payload: {},
			active: false,
			error: "Checked goal completion is not available",
		},
		{
			name: "goal.create while a goal is active",
			type: "goal.create",
			payload: { objective: "second" },
			active: true,
			error: "Use /goal in an interactive editor",
		},
	])("#268: rejects $name without a model send or goal change", async ({ type, payload, active, error }) => {
		const harness = await createGoalHarness();
		if (active) {
			harness.session.setMeshFollowUpPending(true);
			await startConfirmedGoal(harness, "first goal", 2, [fauxAssistantMessage("First step.")]);
			await harness.session.waitForSessionInputIdle();
			expect(harness.session.goalState.status).toBe("active");
		}
		const before = harness.session.goalState;
		const calls = harness.faux.state.callCount;
		expect(() => harness.session.handleGoalHostRequest(type, payload)).toThrow(error);
		expect(harness.session.goalState).toEqual(before);
		expect(harness.faux.state.callCount).toBe(calls);
	});

	it.each(["transcript", "compaction fallback"] as const)(
		"#268 P2: ordinary input hides sent goal reminders and explicit resume projects one current reminder (%s)",
		async (history) => {
			const h = await createGoalHarness();
			const { agent } = h.session;
			if (history === "compaction fallback") {
				const leaf = h.sessionManager.appendMessage({ role: "user", content: "Retained work", timestamp: 1 });
				h.sessionManager.appendCompaction("Archived work", leaf, 100);
				agent.state.messages = h.sessionManager.buildSessionContext().messages;
			}
			const noGoal = [...agent.state.messages, { role: "user", content: "No goal yet", timestamp: 2 }] as const;
			expect(await agent.convertToLlm([...noGoal])).toEqual(convertToLlm([...noGoal]));

			const seen: { messages: string[]; goal: ReturnType<typeof restoreGoalState> }[] = [];
			const record = (context: Context) => {
				seen.push({
					messages: requestBytes(context),
					goal: restoreGoalState(SessionManager.open(h.session.sessionFile!).getBranch()),
				});
				return fauxAssistantMessage("Step recorded.");
			};
			h.session.setMeshFollowUpPending(true);
			const transform = agent.transformContext;
			if (history === "compaction fallback") {
				// Model the first owned request after compaction absorbed its reminder.
				agent.transformContext = async (messages, signal) =>
					((await transform?.(messages, signal)) ?? messages).filter(
						(message) => message.role !== "custom" || message.customType !== "goal_context",
					);
			}
			try {
				await startConfirmedGoal(h, "finish the task", 4, [record]);
				await h.session.waitForSessionInputIdle();
			} finally {
				agent.transformContext = transform;
			}
			await h.session.promptFromGoalEditor("/goal pause");
			await h.session.waitForSessionInputIdle();
			const file = h.session.sessionFile!;
			const held = restoreGoalState(SessionManager.open(file).getBranch());
			expect(held).toMatchObject({ status: "paused", turnsUsed: 1 });
			const question = "What is the status of the goal to finish the task?";
			h.setResponses([record, record]);
			await h.session.prompt(question);
			await h.session.waitForSessionInputIdle();
			expect(restoreGoalState(SessionManager.open(file).getBranch())).toEqual(held);
			await h.session.promptFromGoalEditor("/goal resume");
			await h.session.waitForSessionInputIdle();

			expect(seen).toHaveLength(3);
			const [first, ordinary, resumed] = seen;
			expect(first.goal).toMatchObject({ status: "active", turnsUsed: 1 });
			expect(goalReminderBytes(first.messages)).toEqual([expect.stringContaining("finish the task")]);
			if (history === "compaction fallback") {
				expect(first.messages[0]).toContain("Archived work");
				expect(first.messages[1]).toContain("Retained work");
				expect(first.messages.at(-1)).toBe(goalReminderBytes(first.messages)[0]);
			}
			expect(ordinary.goal).toEqual(held);
			expect(goalReminderBytes(ordinary.messages)).toEqual([]);
			expect(ordinary.messages.join("\n").split(question)).toHaveLength(2);
			expect(resumed.goal).toMatchObject({ status: "active", turnsUsed: 2, contract: held.contract });
			expect(goalReminderBytes(resumed.messages)).toEqual([expect.stringContaining("finish the task")]);
			expect(restoreGoalState(SessionManager.open(file).getBranch()).lastLogicalTurnId).toBe(
				resumed.goal.lastLogicalTurnId,
			);
		},
	);

	it.each([
		{ name: "without an active goal", withGoal: false, expected: [] as string[] },
		{ name: "with an active goal", withGoal: true, expected: ["ipython"] },
	])("runtime rebuild restores tools $name", async ({ withGoal, expected }) => {
		const harness = await createGoalHarness();
		if (withGoal) {
			harness.session.setMeshFollowUpPending(true);
			await startConfirmedGoal(harness, "finish the active goal", 2, [fauxAssistantMessage("One step.")]);
			await harness.session.waitForSessionInputIdle();
			expect(harness.session.goalState.status).toBe("active");
		} else {
			harness.session.setActiveToolsByName([]);
		}
		await harness.session.reload();
		expect(harness.session.getActiveToolNames()).toEqual(expected);
	});

	it("reloads goal state after tree navigation", async () => {
		const harness = await createGoalHarness();
		harness.setResponses([fauxAssistantMessage("before goal")]);
		await harness.session.prompt("normal prompt");
		const beforeGoalEntry = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!beforeGoalEntry) throw new Error("expected assistant entry before goal");
		await startConfirmedGoal(harness, "finish the task", 1, [fauxAssistantMessage("Final report.")]);
		await harness.session.waitForSessionInputIdle();
		expect(harness.session.goalState.status).toBe("limit_reached");
		await harness.session.navigateTree(beforeGoalEntry.id, { summarize: false });
		expect(harness.session.goalState).toMatchObject({ active: false, status: "idle" });
	});

	it("#268: tree navigation holds an earlier active goal and retires its prepared control", async () => {
		const h = await createGoalHarness();
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "finish the task", 3, [fauxAssistantMessage("First step.")]);
		await h.session.waitForSessionInputIdle();
		const activeLeaf = h.sessionManager.getLeafId()!;
		await h.session.promptFromGoalEditor("/goal pause");
		const staleResume = h.session.prepareGoalEditorPrompt("/goal resume");
		expect(staleResume.isCurrent()).toBe(true);
		await h.session.navigateTree(activeLeaf);
		expect(h.session.goalState).toMatchObject({ status: "paused", turnsUsed: 1 });
		expect(staleResume.isCurrent()).toBe(false);
		await staleResume();
		const ordinary = vi.fn((context: Context) => {
			expect(goalReminderBytes(requestBytes(context))).toEqual([]);
			return fauxAssistantMessage("Ordinary reply.");
		});
		h.setResponses([ordinary]);
		await h.session.prompt("ordinary work on this branch");
		expect(ordinary).toHaveBeenCalledTimes(1);
		expect(visibleAssistantTexts(h)).toContain("Ordinary reply.");
		expect(h.session.goalState).toMatchObject({ status: "paused", turnsUsed: 1 });
		const resumed = vi.fn((context: Context) => {
			expect(goalReminderBytes(requestBytes(context))).toHaveLength(1);
			return fauxAssistantMessage("Resumed work.");
		});
		h.setResponses([resumed]);
		await h.session.promptFromGoalEditor("/goal resume");
		await h.session.waitForSessionInputIdle();
		expect(resumed).toHaveBeenCalledTimes(1);
		const running = h.session.goalState;
		expect(running).toMatchObject({ status: "active", turnsUsed: 2 });
		h.setResponses([fauxAssistantMessage("Branch summary.")]);
		const { summaryEntry } = await h.session.navigateTree(activeLeaf, { summarize: true });
		expect(summaryEntry?.summary).toContain("Branch summary.");
		expect(h.session.goalState).toMatchObject({ status: "active", turnsUsed: 2, tokensUsed: running.tokensUsed });
	});

	it("#268: a detour through a goal-free branch does not give back spent goal turns", async () => {
		const h = await createGoalHarness();
		h.setResponses([fauxAssistantMessage("Before the goal.")]);
		await h.session.prompt("Start a session.");
		const beforeGoal = h.sessionManager.getLeafId()!;
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "finish the task", 2, [fauxAssistantMessage("First step.")]);
		await h.session.waitForSessionInputIdle();
		const activeLeaf = h.sessionManager.getLeafId()!;
		h.setResponses([fauxAssistantMessage("Final report.")]);
		await h.session.prompt("Another goal turn.");
		const spent = h.session.goalState;
		expect(spent).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
		await h.session.navigateTree(beforeGoal);
		expect(h.session.goalState.status).toBe("idle");
		h.setResponses([fauxAssistantMessage("Branch without a goal.")]);
		await h.session.prompt("Ordinary branch work.");
		const reopened = await createHarness({ existingSessionFile: h.session.sessionFile });
		harnesses.push(reopened);
		expect(reopened.session.goalState.status).toBe("idle");
		await reopened.session.navigateTree(activeLeaf);
		expect(reopened.session.goalState).toMatchObject({
			goalId: spent.goalId,
			status: "limit_reached",
			turnsUsed: 2,
			tokensUsed: spent.tokensUsed,
		});
		await reopened.session.promptFromGoalEditor("/goal resume");
		await reopened.session.waitForSessionInputIdle();
		expect(reopened.faux.state.callCount).toBe(0);
		expect(restoreGoalState(readSavedSessionBranch(reopened.session.sessionFile!))).toMatchObject({
			status: "limit_reached",
			turnsUsed: 2,
		});
	});

	it.each([
		{ command: "/goal pause", status: "paused", authorized: true, inline: false },
		{ command: "/goal clear", status: "idle", authorized: true, inline: false },
		{ command: "/goal stop", status: "idle", authorized: true, inline: false },
		{ command: "/goal status", status: "limit_reached", authorized: false, inline: true },
		{ command: "/goal pause", status: "active", authorized: false, inline: false },
	])("#268 T1: boundary for $command (host stamp: $authorized)", async ({ command, status, authorized, inline }) => {
		const waiting = createWaitingTool();
		const tool: AgentTool = {
			...waiting.tool,
			execute: async (...args) => ({ ...(await waiting.tool.execute(...args)), terminate: false }),
		};
		const harness = await createGoalHarness([tool]);
		const started = waiting.waitForStart(harness);
		const unexpected = "Unexpected provider request during the control.";
		try {
			await startConfirmedGoal(harness, "finish the task", 2, [
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage(inline ? "Final report after the tool." : unexpected),
			]);
			await started;
			if (authorized) await harness.session.promptFromGoalEditor(command);
			else await harness.session.prompt(command);
		} finally {
			waiting.release();
		}
		await harness.session.waitForSessionInputIdle();
		expect(visibleAssistantTexts(harness)).toEqual(inline ? ["Final report after the tool."] : []);
		expect(harness.getPendingResponseCount()).toBe(inline ? 0 : 1);
		expect(harness.session.goalState.status).toBe(status);
		if (command === "/goal pause") {
			// Pause is delivered at a turn boundary. It must not cancel the in-flight tool.
			expect(harness.eventsOfType("tool_execution_end")).toMatchObject([
				{ toolName: "wait", isError: false, result: { content: [fauxText("released")] } },
			]);
			const file = harness.session.sessionFile!;
			expect(restoreGoalState(readSavedSessionBranch(file))).toMatchObject({ status, turnsUsed: 1 });
			if (!authorized) {
				expect(harness.session.messages.map(getMessageText)).toContainEqual(
					expect.stringContaining("Use /goal in the interactive editor to authorize goal controls."),
				);
				harness.setResponses([fauxAssistantMessage("Final report after rejected pause.")]);
				await harness.session.prompt("Continue ordinary input while active.");
				expect(visibleAssistantTexts(harness)).toEqual(["Final report after rejected pause."]);
				expect(restoreGoalState(readSavedSessionBranch(file))).toMatchObject({
					status: "limit_reached",
					turnsUsed: 2,
				});
			}
		}
	});

	it("#268 v10: paused user input and its tool follow-up do not spend a goal turn", async () => {
		const h = await createGoalHarness([
			{
				name: "echo",
				label: "Echo",
				description: "Return the ordinary result.",
				parameters: Type.Object({}),
				execute: async () => ({ content: [fauxText("ordinary result")], details: {} }),
			},
		]);
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "finish the artifact", 2, [fauxAssistantMessage("Initial goal step.")]);
		await h.session.waitForSessionInputIdle();
		await h.session.promptFromGoalEditor("/goal pause");
		const file = h.session.sessionFile!;
		const held = restoreGoalState(readSavedSessionBranch(file));
		expect(held).toMatchObject({ status: "paused", turnsUsed: 1 });
		const requests: Array<{ saved: typeof held; reminders: string[]; results: string[] }> = [];
		const observe =
			(reply: AssistantMessage): FauxResponseFactory =>
			(context) => {
				requests.push({
					saved: restoreGoalState(readSavedSessionBranch(file)),
					reminders: goalReminderBytes(context.messages.map(getMessageText)),
					results: context.messages.filter((message) => message.role === "toolResult").map(getMessageText),
				});
				return reply;
			};
		h.setResponses([
			observe(fauxAssistantMessage(fauxToolCall("echo", {}), { stopReason: "toolUse" })),
			observe(fauxAssistantMessage("Ordinary report after tool result.")),
		]);
		await h.session.prompt("Inspect unrelated work.");
		expect(visibleAssistantTexts(h)).toEqual(["Initial goal step.", "Ordinary report after tool result."]);
		expect(requests).toEqual([
			{ saved: held, reminders: [], results: [] },
			{ saved: held, reminders: [], results: ["ordinary result"] },
		]);
		expect(restoreGoalState(readSavedSessionBranch(file))).toEqual(held);
	});

	it("#268: pauses a confirmed goal, rejects kernel replacement, then explicitly resumes", async () => {
		const waiting = createWaitingTool();
		const harness = await createGoalHarness([waiting.tool]);
		const waitForStart = waiting.waitForStart(harness);
		await startConfirmedGoal(harness, "complete the long task", 2, [
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
		]);
		await waitForStart;
		await harness.session.promptFromGoalEditor("/goal pause");
		waiting.release();
		await harness.session.waitForSessionInputIdle();
		expect(harness.session.goalState).toMatchObject({
			active: false,
			status: "paused",
			lastReason: expect.stringContaining("Use /goal resume"),
			turnsUsed: 1,
		});
		expect(() => harness.session.handleGoalHostRequest("goal.create", { objective: "replacement" })).toThrow(
			"Use /goal in an interactive editor",
		);
		harness.setResponses([fauxAssistantMessage("Final report after resume.")]);
		await harness.session.promptFromGoalEditor("/goal resume");
		await harness.session.waitForSessionInputIdle();
		expect(harness.session.goalState).toMatchObject({
			active: false,
			status: "limit_reached",
			continuationsUsed: 0,
			turnsUsed: 2,
		});
	});

	it.each([
		{ status: "limit_reached", response: fauxAssistantMessage("Final report."), expected: {} },
		{
			status: "error",
			response: fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
			expected: { lastError: "invalid_api_key\n\nRun /login to update credentials." },
		},
	])("#268: does not resume a $status goal", async ({ status, response, expected }) => {
		const harness = await createGoalHarness([], { retry: { enabled: false } });
		await startConfirmedGoal(harness, "finish the task", status === "limit_reached" ? 1 : 2, [
			response,
			fauxAssistantMessage("should not run"),
		]);
		await harness.session.waitForSessionInputIdle();
		await harness.session.promptFromGoalEditor("/goal resume");
		await harness.session.waitForSessionInputIdle();
		expect(harness.session.goalState).toMatchObject({ active: false, status, ...expected });
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it.each(["extensionCommand", "handled"] as const)(
		"#268: an editor submission settled by %s releases its host flow",
		async (kind) => {
			const handled = vi.fn();
			const h = await createHarness({
				extensionFactories: [
					(pi) => {
						if (kind === "extensionCommand") {
							pi.registerCommand("consume-editor", { handler: async () => handled() });
						} else {
							pi.on("input", () => {
								handled();
								return { action: "handled" };
							});
						}
					},
				],
			});
			harnesses.push(h);
			const settled = vi.fn();
			const editor = vi.fn(async () => undefined);
			const submit = h.session.prepareGoalEditorPrompt(
				kind === "extensionCommand" ? "/consume-editor" : "handled editor submission",
				undefined,
				{ editor, confirm: async () => false, notify: () => {}, settled },
			);
			await submit();
			expect(handled).toHaveBeenCalledOnce();
			expect(settled).toHaveBeenCalledOnce();
			expect(editor).not.toHaveBeenCalled();
			expect(h.faux.state.callCount).toBe(0);
		},
	);

	it.each(["/goal clear", "/goal status"])("runs %s without consuming a provider response", async (command) => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("unused")]);

		await harness.session.promptFromGoalEditor(command);

		expect(
			conversationMessages(harness.session).map((message) =>
				message.role === "custom" ? message.customType : message.role,
			),
		).toEqual(["session_slash_command", "session_slash_command_result"]);
		expect(harness.eventsOfType("goal_update").at(-1)?.goal.status).toBe("idle");
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it.each(["/goal --budget=1abc task", "/goal --budget 1.5 task", "/goal --budget 1e6 task"])(
		"rejects malformed goal budget %s",
		async (command) => {
			const harness = await createHarness();
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("unused")]);

			await harness.session.prompt(command);

			expect(harness.session.messages.at(-1)).toMatchObject({
				role: "custom",
				customType: "session_slash_command_result",
				details: { success: false, error: "Goal token budget must be a positive integer." },
			});
			expect(harness.session.goalState).toMatchObject({ active: false, status: "idle" });
			expect(harness.getPendingResponseCount()).toBe(1);
		},
	);

	it("#268: drafts with the resolved request model and auth", async () => {
		const h = await createGoalHarness();
		const requestModel = { ...h.getModel(), baseUrl: "https://goal-draft.test.invalid" };
		const apiKey = "faux-draft-key";
		const headers = { "x-goal-draft-test": "resolved" };
		vi.spyOn(h.session.modelRegistry, "getApiKeyAndHeaders").mockResolvedValueOnce({
			ok: true,
			apiKey,
			headers,
			requestModel,
		});
		const drafts = vi.fn<FauxResponseFactory>(() =>
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "result" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
		);
		h.setResponses([drafts]);
		const settled = createDeferred();
		const confirm = vi.fn(async () => false);
		await h.session.promptFromGoalEditor("/goal do task", undefined, {
			editor: async () => JSON.stringify({ objective: "do task", doneCondition: "result exists", maxTurns: 2 }),
			confirm,
			notify: vi.fn(),
			settled: settled.resolve,
		});
		await settled.promise;
		await h.session.waitForSessionInputIdle();
		expect(confirm).toHaveBeenCalledOnce();
		expect(drafts).toHaveBeenCalledExactlyOnceWith(
			expect.any(Object),
			expect.objectContaining({ apiKey, headers: expect.objectContaining(headers) }),
			expect.any(Object),
			requestModel,
		);
		expect(h.session.goalState.status).toBe("idle");
	});

	it("#268: does not persist a goal when the authorized draft request is unavailable", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Draft temporarily unavailable" }),
		]);
		const settled = createDeferred();
		const notify = vi.fn();
		const confirm = vi.fn(async () => false);
		await harness.session.promptFromGoalEditor("/goal do task", undefined, {
			editor: async () => JSON.stringify({ objective: "do task", doneCondition: "result exists", maxTurns: 2 }),
			confirm,
			notify,
			settled: settled.resolve,
		});
		await settled.promise;
		expect(restoreGoalState(harness.sessionManager.getBranch()).status).toBe("idle");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("resubmit /goal"), "warning");
		expect(confirm).not.toHaveBeenCalled();
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("#268: stops at the token budget without a stale budget-limit steer", async () => {
		const harness = await createGoalHarness();
		await startConfirmedGoal(
			harness,
			"finish the task",
			2,
			[
				fauxAssistantMessage("Spent the available budget."),
				fauxAssistantMessage("Unexpected budget report request."),
			],
			{ tokenBudget: 1000 },
		);
		await harness.session.waitForSessionInputIdle();
		const contextKinds = goalContextMessages(harness).map(
			(message) => (message as { details?: { kind?: string } }).details?.kind,
		);
		expect(contextKinds).not.toContain("budget_limit");
		expect(harness.session.goalState).toMatchObject({
			active: false,
			status: "budget_limited",
			tokenBudget: 1000,
			turnsUsed: 1,
		});
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("checks goal budget before continuation while event processing is delayed", async () => {
		let releaseMessageEnd: (() => void) | undefined;
		const blockedMessageEnd = new Promise<void>((resolve) => {
			releaseMessageEnd = resolve;
		});
		let didBlock = false;
		const extension: ExtensionFactory = (pi) => {
			pi.on("message_end", async (event) => {
				if (event.message.role === "assistant" && !didBlock) {
					didBlock = true;
					await blockedMessageEnd;
				}
			});
		};
		const harness = await createHarness({ extensionFactories: [extension], persistSession: true });
		harnesses.push(harness);
		try {
			await startConfirmedGoal(
				harness,
				"do work",
				2,
				[fauxAssistantMessage("Spent the budget."), fauxAssistantMessage("Should not continue.")],
				{ tokenBudget: 1000 },
			);
			await waitForCondition(() => harness.session.goalState.status === "budget_limited");
		} finally {
			releaseMessageEnd?.();
		}
		await harness.session.waitForSessionInputIdle();
		expect(visibleAssistantTexts(harness)).toEqual(["Spent the budget."]);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.goalState).toMatchObject({
			active: false,
			status: "budget_limited",
			tokenBudget: 1000,
			continuationsUsed: 0,
		});
	});

	describe("pi-9waqh user-stop goal pause", () => {
		async function blockedGoal(options: HarnessOptions = {}, status: GoalStatus = "active") {
			const waiting = createWaitingTool();
			const sessionRef: { current?: AgentSession } = {};
			const tools = [createFauxIpythonTool(sessionRef), waiting.tool];
			let harness = await createHarness({
				...options,
				persistSession: true,
				tools,
			});
			sessionRef.current = harness.session;
			harnesses.push(harness);
			if (status !== "active") {
				harness.sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, {
					...emptyGoalState(),
					status,
					objective: status === "idle" ? undefined : "existing task",
					lastReason: "existing reason",
				});
				harness.sessionManager.flushNow();
				const existingSessionFile = harness.sessionManager.getSessionFile();
				if (!existingSessionFile) throw new Error("missing goal fixture session");
				harness = await createHarness({ existingSessionFile, tools });
				sessionRef.current = harness.session;
				harnesses.push(harness);
			}
			const response = fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			const started = waiting.waitForStart(harness);
			const running = (async () => {
				if (status === "active") {
					await startConfirmedGoal(harness, "finish the task", 2, [response]);
					await harness.session.waitForSessionInputIdle();
				} else {
					harness.setResponses([response]);
					await harness.session.prompt("ordinary work");
				}
			})();
			await started;
			return { harness, running };
		}

		async function stoppedGoal(options: HarnessOptions = {}) {
			const { harness, running } = await blockedGoal(options);
			await harness.session.abort({ userStop: true });
			await running;
			return harness;
		}

		function expectStopPaused(harness: Harness) {
			expect(harness.session.goalState).toMatchObject({
				status: "paused",
				active: false,
				lastReason: GOAL_USER_STOP_PAUSE_REASON,
			});
		}

		it("pi-9waqh pauses an active goal and removes queued continuation on user stop", async () => {
			const { harness, running } = await blockedGoal();
			await harness.session.sendCustomMessage(createGoalContextMessage(harness.session.goalState, "continuation"), {
				deliverAs: "followUp",
			});
			await harness.session.abort({ userStop: true });
			await running;
			await harness.session.waitForSessionInputIdle();

			expectStopPaused(harness);
			expect(harness.session.getSessionActionRecoverySnapshot().actions).toEqual([]);
			expect(goalContextMessages(harness)).toHaveLength(1);
			expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		});

		it("#673 keeps the stop that arrives while an extension compaction starts", async () => {
			const { harness, running } = await blockedGoal({ settings: { compaction: { keepRecentTokens: 1 } } });
			// An idle session with an active goal: the stop finds no work, so it does not pause the goal.
			await harness.session.abort({ userStop: false });
			await running;
			await harness.session.waitForSessionInputIdle();
			const abort = harness.session.abort.bind(harness.session);
			vi.spyOn(harness.session, "abort").mockImplementationOnce(async (options) => {
				await abort(options);
				harness.session.requestAbort({ userStop: true });
			});
			harness.setResponses([fauxAssistantMessage("summary"), fauxAssistantMessage("must not run")]);

			await expect(harness.session.compact(undefined, { source: "extension" })).rejects.toThrow(
				"the user has stopped the session",
			);
			await harness.session.waitForSessionInputIdle();

			expect(harness.session.isUserStopped).toBe(true);
			expect(harness.getPendingResponseCount()).toBe(2);
			// The session must still record what happens after the refusal.
			await harness.session.prompt("after the refusal", { liftUserStop: true });
			await harness.session.waitForSessionInputIdle();
			expect(JSON.stringify(harness.sessionManager.getEntries())).toContain("after the refusal");
		});

		it("pi-9waqh still stops active work if goal-pause persistence fails", async () => {
			const { harness, running } = await blockedGoal();
			const flush = vi.spyOn(harness.sessionManager, "flushNow").mockImplementationOnce(() => {
				throw new Error("goal pause flush failed");
			});
			try {
				await expect(harness.session.abort({ userStop: true })).resolves.toBeUndefined();
				await running;
				expectStopPaused(harness);
				expect(harness.session.isStreaming).toBe(false);
			} finally {
				flush.mockRestore();
				await harness.session.abort();
				await running;
			}
		});

		it.each(["rejected", "coalesced"] as const)(
			"#174 leaves a stopped goal paused when a user follow-up is %s",
			async (outcome) => {
				const harness = await stoppedGoal();
				const { session } = harness;
				withStreaming(harness, true);
				const preflightResult = vi.fn();
				try {
					await session.followUp("earlier work", undefined, { queueKey: "same-work" });
					const submit = () =>
						session.prompt("new work", {
							streamingBehavior: "followUp",
							followUpQueueKey: "same-work",
							preflightResult,
							liftUserStop: true,
						});
					if (outcome === "rejected") {
						const pause = session.acquireSessionInputPause();
						try {
							await expect(submit()).rejects.toThrow("input admission is paused");
						} finally {
							pause.release();
						}
					} else {
						await submit();
					}
					expect(preflightResult).toHaveBeenCalledExactlyOnceWith(false, false);
					expect(session.getFollowUpMessages()).toEqual(["earlier work"]);
					expectStopPaused(harness);
				} finally {
					withStreaming(harness, false);
				}
			},
		);

		it("#268: ordinary input does not try to persist a resume after stop", async () => {
			const harness = await stoppedGoal();
			const writer = vi.spyOn(harness.sessionManager, "appendPairedCustomEntries");
			try {
				harness.setResponses([fauxAssistantMessage("interjection answered")]);
				await harness.session.prompt("user interjection", { liftUserStop: true });
				expect(visibleAssistantTexts(harness)).toContain("interjection answered");
				expectStopPaused(harness);
				expect(writer).not.toHaveBeenCalled();
			} finally {
				writer.mockRestore();
			}
		});

		it.each(["interactive", "rpc"] as const)(
			"#268: sends a %s prompt once without restarting a stopped goal",
			async (source) => {
				const harness = await stoppedGoal();
				expectStopPaused(harness);
				harness.setResponses([
					(context) => {
						expectStopPaused(harness);
						expect(getMessageText(context.messages.at(-1))).toBe("user interjection");
						return fauxAssistantMessage("interjection answered");
					},
				]);
				await harness.session.prompt("user interjection", { source, liftUserStop: true });
				expect(visibleAssistantTexts(harness)).toEqual(["interjection answered"]);
				expectStopPaused(harness);
				expect(harness.session.goalState).toMatchObject({ continuationsUsed: 0, turnsUsed: 1 });
			},
		);

		it("pi-9waqh pauses the goal when an interrupt has no queued steering", async () => {
			const { harness, running } = await blockedGoal();
			expect(harness.session.abortAndSendQueued()).toBe(false);
			await running;
			await harness.session.waitForSessionInputIdle();
			expectStopPaused(harness);
		});

		it.each(["idle", "paused", "complete", "budget_limited", "error"] satisfies GoalStatus[])(
			"pi-9waqh leaves a %s goal unchanged through stop and prompt",
			async (status) => {
				const { harness, running } = await blockedGoal({}, status);
				const before = harness.session.goalState;
				await harness.session.abort({ userStop: true });
				await running;
				harness.setResponses([fauxAssistantMessage("new request answered")]);
				await harness.session.prompt("new request", { liftUserStop: true });
				expect(harness.session.goalState).toEqual(before);
			},
		);

		it.each(["userStop false", "extension"] as const)(
			"#268: %s abort interrupts without creating a goal hold",
			async (cause) => {
				let abortExtension: (() => void) | undefined;
				const { harness, running } = await blockedGoal({
					extensionFactories: [
						(pi) => {
							pi.on("before_agent_start", (_event, ctx) => {
								abortExtension = () => ctx.abort();
							});
						},
					],
				});
				if (cause === "extension") {
					if (!abortExtension) throw new Error("extension context was not initialized");
					abortExtension();
				} else await harness.session.abort({ userStop: false });
				await running;
				expect(restoreGoalState(readSavedSessionBranch(harness.session.sessionFile!))).toMatchObject({
					status: "active",
					turnsUsed: 1,
				});
			},
		);

		it("#268: reopens stopped, sends an ordinary input, then resumes only from the editor", async () => {
			const original = await stoppedGoal();
			const sessionFile = original.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("missing persisted session");
			const reopened = await createHarness({ existingSessionFile: sessionFile });
			harnesses.push(reopened);
			expectStopPaused(reopened);
			reopened.setResponses([
				(context) => {
					expectStopPaused(reopened);
					expect(getMessageText(context.messages.at(-1))).toBe("new user prompt");
					return fauxAssistantMessage("ordinary response after restart");
				},
			]);
			await reopened.session.prompt("new user prompt", { liftUserStop: true });
			expectStopPaused(reopened);
			expect(reopened.faux.state.callCount).toBe(1);
			reopened.setResponses([fauxAssistantMessage("Resumed report.")]);
			await reopened.session.promptFromGoalEditor("/goal resume");
			await reopened.session.waitForSessionInputIdle();
			expect(reopened.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
			expect(reopened.faux.state.callCount).toBe(2);
		});

		it("#268: /goal pause is idempotent after user stop", async () => {
			const harness = await stoppedGoal();
			const before = restoreGoalState(readSavedSessionBranch(harness.session.sessionFile!));
			await harness.session.promptFromGoalEditor("/goal pause");
			harness.setResponses([fauxAssistantMessage("new request answered")]);
			await harness.session.prompt("new request", { liftUserStop: true });
			expect(visibleAssistantTexts(harness)).toEqual(["new request answered"]);
			expect(restoreGoalState(readSavedSessionBranch(harness.session.sessionFile!))).toEqual(before);
		});

		it.each(["resume", "clear"] as const)("pi-9waqh supports /goal %s after user stop", async (command) => {
			const harness = await stoppedGoal();
			harness.setResponses([fauxAssistantMessage("Final report.")]);
			await harness.session.promptFromGoalEditor(`/goal ${command}`);
			await harness.session.waitForSessionInputIdle();
			expect(harness.session.goalState.status).toBe(command === "resume" ? "limit_reached" : "idle");
			expect(harness.getPendingResponseCount()).toBe(command === "resume" ? 0 : 1);
		});
	});

	it("#268: user stop holds through an interjection and an explicit resume releases one turn", async () => {
		const waiting = createWaitingTool();
		const harness = await createGoalHarness([waiting.tool]);
		const started = waiting.waitForStart(harness);
		await startConfirmedGoal(harness, "complete the long task", 2, [
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
		]);
		await started;
		await harness.session.abort({ userStop: true });
		await harness.session.waitForSessionInputIdle();
		expect(harness.session.goalState).toMatchObject({ active: false, status: "paused", turnsUsed: 1 });
		harness.setResponses([fauxAssistantMessage("answered the interjection"), fauxAssistantMessage("Final report.")]);
		await harness.session.prompt("answer this before continuing the goal", { liftUserStop: true });
		expect(visibleAssistantTexts(harness)).toEqual(["answered the interjection"]);
		expect(harness.session.goalState.status).toBe("paused");
		await harness.session.promptFromGoalEditor("/goal resume");
		await harness.session.waitForSessionInputIdle();
		expect(visibleAssistantTexts(harness)).toEqual(["answered the interjection", "Final report."]);
		expect(harness.session.goalState).toMatchObject({ active: false, status: "limit_reached", turnsUsed: 2 });
	});
});

describe("goal requests from bootstrap config", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	/** Reopen the persisted session file with a fresh AgentSession, as a restart does. */
	function createRestartSession(harness: Harness): AgentSession {
		const sessionFile = harness.sessionManager.getSessionFile()!;
		expect(existsSync(sessionFile)).toBe(true);
		const newSessionManager = SessionManager.open(sessionFile);
		const model = harness.getModel();
		const newAuth = AuthStorage.inMemory();
		newAuth.setRuntimeApiKey(model.provider, "faux-key");

		return new AgentSession({
			agent: new Agent({
				getApiKey: () => "faux-key",
				initialState: { model, systemPrompt: "You are a test assistant.", tools: [] },
			}),
			sessionManager: newSessionManager,
			settingsManager: SettingsManager.inMemory(),
			cwd: harness.tempDir,
			modelRegistry: ModelRegistry.inMemory(newAuth),
			resourceLoader: createTestResourceLoader(),
			rlmDepth: 0,
			initialGoal: { objective: "Should not reseed" },
		});
	}

	it("#268: bootstrap goal needs intake and never becomes work", async () => {
		const harness = await createHarness({
			persistSession: true,
			initialGoal: { objective: "Write tests", tokenBudget: 50000 },
		});
		harnesses.push(harness);
		expect(harness.session.goalState).toMatchObject({
			active: false,
			status: "idle",
			lastError: expect.stringContaining("Use /goal in an interactive editor"),
		});
		expect(
			harness.sessionManager
				.getBranch()
				.some((entry) => entry.type === "custom" && entry.customType === GOAL_STATE_CUSTOM_TYPE),
		).toBe(false);
		harness.setResponses([
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).not.toContain("Write tests");
				return fauxAssistantMessage("ack");
			},
		]);
		await harness.session.prompt("hello");
		expect(visibleAssistantTexts(harness)).toEqual(["ack"]);
		expect(goalContextMessages(harness)).toHaveLength(0);
		expect(harness.session.messages.map(getMessageText)).toContainEqual(
			expect.stringContaining("Use /goal in an interactive editor"),
		);
		expect(restoreGoalState(harness.sessionManager.getBranch()).status).toBe("idle");
	});

	it("does not deliver a goal when bootstrap is cleared before the first prompt", async () => {
		const harness = await createHarness({
			persistSession: true,
			initialGoal: { objective: "Write tests", tokenBudget: 50000 },
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("ack")]);
		await harness.session.promptFromGoalEditor("/goal clear");
		expect(harness.session.goalState.status).toBe("idle");

		await harness.session.prompt("hello");
		expect(goalContextMessages(harness)).toHaveLength(0);
	});

	it("#208 goal clear removes goal context but keeps recovered context after a failed turn", async () => {
		const harness = await createHarness({ initialGoal: { objective: "Write tests" } });
		harnesses.push(harness);
		const { session } = harness;
		const notice = {
			role: "custom" as const,
			customType: "saved",
			content: "saved context",
			display: false,
			timestamp: 1,
		};
		session.restorePendingNextTurnMessages([notice]);
		Object.assign(session.agent.state, { isStreaming: true });
		try {
			await session.prompt("failing turn", { streamingBehavior: "followUp", agentMessageId: "failing" });
		} finally {
			Object.assign(session.agent.state, { isStreaming: false });
		}
		const failure = new Error("dispatch failed");
		vi.spyOn(session.agent, "prompt").mockRejectedValueOnce(failure);
		const failed = expect(session.waitForAgentMessagePromptCompletion("failing")).rejects.toBe(failure);
		session.resumeQueuedWork();
		await failed;
		await session.waitForIdle();
		const goal = createGoalContextMessage({ ...emptyGoalState(), objective: "Previous goal" }, "continuation");
		session.restorePendingNextTurnMessages([goal]);
		expect(session.getPendingNextTurnMessageSnapshots()).toContainEqual(goal);
		await session.promptFromGoalEditor("/goal clear");
		expect(session.goalState.status).toBe("idle");
		expect(session.getPendingNextTurnMessageSnapshots()).toEqual([notice]);
		harness.setResponses([fauxAssistantMessage("ack")]);
		await session.prompt("hello");
		expect(goalContextMessages(harness)).toHaveLength(0);
	});

	it("#178 clears staged goal context before releasing recovery", async () => {
		const harness = await createHarness({ initialGoal: { objective: "Write tests" } });
		harnesses.push(harness);
		const { session } = harness;
		const goal = createGoalContextMessage({ ...emptyGoalState(), objective: "Previous goal" }, "continuation");
		const ordinaryGoal = { ...goal, timestamp: goal.timestamp + 1 };
		session.stagePendingNextTurnMessages([goal], [ordinaryGoal]);
		await session.promptFromGoalEditor("/goal clear");
		expect(session.goalState.status).toBe("idle");
		session.stagePendingNextTurnMessages([goal], [ordinaryGoal]);
		session.releaseStagedNextTurnMessages();
		harness.setResponses([fauxAssistantMessage("ack")]);
		await session.prompt("hello");
		expect(goalContextMessages(harness)).toHaveLength(0);
	});

	it("does not seed initialGoal for subagent sessions (rlmDepth > 0)", async () => {
		const harness = await createHarness({
			persistSession: true,
			rlmDepth: 1,
			initialGoal: { objective: "Subagent goal" },
		});
		harnesses.push(harness);

		expect(harness.session.goalState).toMatchObject({ status: "idle", active: false });
	});

	it.each([
		{
			name: "cleared",
			objective: "Initial goal",
			prepare: async (harness: Harness) => {
				harness.setResponses([fauxAssistantMessage("unused")]);
				await harness.session.promptFromGoalEditor("/goal clear");
				expect(harness.session.goalState.status).toBe("idle");
			},
			expected: { status: "idle", objective: undefined },
		},
		{
			name: "completed",
			objective: "Complete me",
			prepare: async (harness: Harness) => {
				harness.sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, {
					...emptyGoalState(),
					status: "complete",
					objective: "Complete me",
				});
				harness.sessionManager.flushNow();
			},
			expected: { status: "complete", objective: "Complete me" },
		},
		{
			name: "used (the branch already has messages)",
			objective: "Initial goal",
			prepare: async (harness: Harness) => {
				// Append directly so no autonomous goal continuation runs.
				harness.sessionManager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "do something" }],
					timestamp: Date.now(),
				});
			},
			expected: { status: "idle", objective: undefined },
		},
	])(
		"does not reseed initialGoal after the goal was $name (idempotent restart)",
		async ({ objective, prepare, expected }) => {
			const harness = await createHarness({ persistSession: true, initialGoal: { objective } });
			harnesses.push(harness);
			expect(harness.session.goalState.status).toBe("idle");
			harness.sessionManager.materializeSessionFile();

			await prepare(harness);
			harness.sessionManager.flushNow();
			const restarted = createRestartSession(harness);

			try {
				expect(restarted.goalState.status).toBe(expected.status);
				expect(restarted.goalState.objective).toBe(expected.objective);
			} finally {
				restarted.dispose();
			}
		},
	);
});
