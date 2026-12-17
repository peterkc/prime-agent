import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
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
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getBundledSkillsDir } from "../../src/config.js";
import {
	AGENT_MESSAGE_SOURCE,
	type AgentSessionMessagePayload,
	createAgentSessionMessage,
	createAgentSessionMessagePrompt,
} from "../../src/core/agent-messages.js";
import { AgentSession } from "../../src/core/agent-session.js";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.js";
import { AuthStorage } from "../../src/core/auth-storage.js";
import type { AgentCronJob } from "../../src/core/cron-jobs.js";
import type { ExtensionFactory, ExtensionUIContext } from "../../src/core/extensions/types.js";
import {
	confirmedGoal,
	createGoalContextMessage,
	emptyGoalState,
	GOAL_INTAKE_REQUIRED_REASON,
	GOAL_STATE_CUSTOM_TYPE,
	GOAL_USER_STOP_PAUSE_REASON,
	type GoalCriterion,
	type GoalStatus,
	isPersistedGoalState,
	restoreGoalState,
} from "../../src/core/goals.js";
import type { HostRequestHandlers } from "../../src/core/kernel/index.js";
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
import { createTestResourceLoader } from "../utilities.js";
import {
	conversationMessages,
	createHarness,
	getAssistantTexts,
	getMessageText,
	type Harness,
	type HarnessOptions,
} from "./harness.js";
import { createDeferred, type Deferred, withStreaming } from "./scheduling.js";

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
		options: { tokenBudget?: number; confirm?: () => Promise<boolean>; criterion?: GoalCriterion } = {},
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
		await h.session.bindExtensions({ uiContext: { editor } as unknown as ExtensionUIContext });
		await h.session.promptFromGoalEditor(`/goal ${objective}`.trim());
		expect(editor).toHaveBeenCalledTimes(1);
		expect(await form).toMatchObject({ objective, doneCondition: "", maxTurns: 100 });
		expect(h.session.goalState.status).toBe("idle");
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
					return JSON.stringify(edited);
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
		expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
			maxTurns: 1,
			turnsUsed: 1,
			contract: edited,
		});
		expect(h.faux.state.callCount).toBe(path === "edit" ? 2 : 3);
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

	it("#268: an empty draft cannot reach confirmation or modify the saved goal", async () => {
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
				return fauxAssistantMessage(JSON.stringify({ criteria: [], exclusions: [], stopAndAsk: [] }));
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
				notify: () => {},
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
			expect(draft).toHaveBeenCalledTimes(held === "provider" ? 1 : 0);
			expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("idle");
		},
	);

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

	it("#268: dispatches a ready ordinary follow-up once and drops the automatic goal successor", async () => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const preview = createDeferred<void>();
		const accepted = createDeferred<boolean>();
		const installed = createDeferred<void>();
		const requests: Array<{ ordinary: boolean; report: boolean; turns: number | undefined }> = [];
		const record: FauxResponseFactory = (context) => {
			const text = context.messages.map(getMessageText).join("\n");
			requests.push({
				ordinary: text.includes("ordinary follow-up"),
				report: text.includes("Report progress, remaining work and a next step"),
				turns: restoreGoalState(h.sessionManager.getBranch()).turnsUsed,
			});
			return fauxAssistantMessage("Progress and next step.");
		};
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			record,
			record,
		]);
		await h.session.promptFromGoalEditor("/goal", undefined, {
			editor: async () =>
				JSON.stringify({ objective: "ship the artifact", doneCondition: "artifact exists", maxTurns: 1 }),
			confirm: () => {
				preview.resolve();
				return accepted.promise;
			},
			notify: () => {},
			settled: installed.resolve,
		});
		await preview.promise;
		const hold = h.session.acquireQueuedWorkPause();
		try {
			accepted.resolve(true);
			await installed.promise;
			await h.session.followUp("ordinary follow-up", undefined, { resumeIfIdle: true });
		} finally {
			hold.release();
		}
		await h.session.waitForSessionInputIdle();
		expect(requests).toEqual([{ ordinary: true, report: false, turns: 0 }]);
		expect(h.session.goalState).toMatchObject({
			status: "paused",
			turnsUsed: 0,
			lastReason: expect.stringContaining("/goal resume"),
		});
		await h.session.promptFromGoalEditor("/goal resume");
		await h.session.waitForSessionInputIdle();
		expect(requests.slice(1)).toEqual([{ ordinary: true, report: true, turns: 1 }]);
		expect(
			h.session.messages.filter(
				(message) => message.role === "user" && getMessageText(message) === "ordinary follow-up",
			),
		).toHaveLength(1);
	});

	it("#268: an ordinary failed request does not end the active goal", async () => {
		const h = await createHarness({ persistSession: true, settings: { retry: { enabled: false } } });
		harnesses.push(h);
		const settled = createDeferred();
		h.session.setMeshFollowUpPending(true);
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			fauxAssistantMessage("One goal step."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Invalid unrelated request" }),
		]);
		await h.session.promptFromGoalEditor("/goal ship the artifact", undefined, {
			editor: async () =>
				JSON.stringify({ objective: "ship the artifact", doneCondition: "artifact exists", maxTurns: 3 }),
			confirm: async () => true,
			notify: () => {},
			settled: settled.resolve,
		});
		await settled.promise;
		await h.session.waitForSessionInputIdle();
		const owned = restoreGoalState(h.sessionManager.getBranch());
		expect(owned).toMatchObject({ status: "active", turnsUsed: 1 });
		await h.session.prompt("ordinary failing request");
		await h.session.waitForSessionInputIdle();
		expect(h.session.messages).toContainEqual(
			expect.objectContaining({ role: "assistant", stopReason: "error", errorMessage: "Invalid unrelated request" }),
		);
		expect(restoreGoalState(h.sessionManager.getBranch())).toEqual(owned);
	});

	it.each([
		["steer", 1],
		["followUp", 1],
		["steer", 3],
		["followUp", 3],
	] as const)("#268: a late ordinary %s runs separately from an owned goal with cap %i", async (kind, cap) => {
		const h = await createHarness({ persistSession: true });
		harnesses.push(h);
		const entered = createDeferred();
		const release = createDeferred();
		const confirmed = createDeferred();
		const ordinary = "ordinary input arriving during the owned request";
		const requests: Array<{ messages: string[]; turns: number | undefined }> = [];
		const record = (context: Context) => {
			requests.push({
				messages: requestBytes(context),
				turns: restoreGoalState(h.sessionManager.getBranch()).turnsUsed,
			});
			return fauxAssistantMessage("Progress, remaining work and next step.");
		};
		h.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					criteria: [{ id: "file", kind: "artifact", path: "artifact" }],
					exclusions: [],
					stopAndAsk: [],
				}),
			),
			async (context) => {
				const reply = record(context);
				entered.resolve();
				await release.promise;
				return reply;
			},
			record,
		]);
		await h.session.promptFromGoalEditor("/goal", undefined, {
			editor: async () =>
				JSON.stringify({ objective: "ship the artifact", doneCondition: "artifact exists", maxTurns: cap }),
			confirm: async () => true,
			notify: () => {},
			settled: confirmed.resolve,
		});
		await confirmed.promise;
		await entered.promise;
		try {
			await h.session[kind](ordinary, undefined, { resumeIfIdle: true });
			expect(requests).toHaveLength(1);
		} finally {
			release.resolve();
		}
		await h.session.waitForSessionInputIdle();
		expect(requests.map(({ turns }) => turns)).toEqual([1, 1]);
		const [first, interjection] = requests;
		expect(first.messages.join("\n")).not.toContain(ordinary);
		expect(interjection.messages.join("\n").split(ordinary)).toHaveLength(2);
		expect(goalReminderBytes(first.messages)).toEqual([expect.stringContaining(`turns used: 1 / ${cap}`)]);
		if (cap === 1) expect(first.messages.at(-1)).toContain("final admitted goal turn");
		expect(goalReminderBytes(interjection.messages)).toEqual([]);
		expect(h.session.goalState.status).toBe(cap === 1 ? "limit_reached" : "paused");
		if (cap > 1) {
			expect(h.session.goalState.lastReason).toContain("/goal resume");
			h.session.setMeshFollowUpPending(true);
			h.setResponses([record]);
			await h.session.promptFromGoalEditor("/goal resume");
			await h.session.waitForSessionInputIdle();
			expect(requests.map(({ turns }) => turns)).toEqual([1, 1, 2]);
			expect(goalReminderBytes(requests[2].messages)).toEqual([expect.stringContaining(`turns used: 2 / ${cap}`)]);
		}
		expect(
			h.session.messages.filter((message) => message.role === "user" && getMessageText(message) === ordinary),
		).toHaveLength(1);
	});

	it("#268: a held mesh continuation can spend one remaining turn but cannot wake past the cap", async () => {
		const h = await createGoalHarness();
		const finalRequest = createDeferred<{ id: string | undefined; turns: number | undefined }>();
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "finish the artifact", 2, [
			fauxAssistantMessage("Waiting for the mesh result."),
			() => {
				const saved = restoreGoalState(h.sessionManager.getBranch());
				finalRequest.resolve({ id: saved.lastLogicalTurnId, turns: saved.turnsUsed });
				return fauxAssistantMessage("Final report after mesh settlement.");
			},
			fauxAssistantMessage("Unexpected wake after cutoff."),
		]);
		await h.session.waitForSessionInputIdle();
		const before = restoreGoalState(h.sessionManager.getBranch());
		expect(before).toMatchObject({ status: "active", turnsUsed: 1 });
		expect(h.faux.state.callCount).toBe(2);

		h.session.setMeshFollowUpPending(false);
		const sent = await finalRequest.promise;
		expect(sent.turns).toBe(2);
		expect(sent.id).toBeDefined();
		expect(sent.id).not.toBe(before.lastLogicalTurnId);
		await h.session.waitForSessionInputIdle();
		h.session.setMeshFollowUpPending(true);
		h.session.setMeshFollowUpPending(false);
		await h.session.waitForSessionInputIdle();
		expect(h.faux.state.callCount).toBe(3);
		expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
	});

	it.each(["pause", "Esc", "cap", "/compact", "Esc with early resume"] as const)(
		"v9 D28: %s holds reports without cancelling their worker",
		async (hold) => {
			const child = await createHarness({ api: "goal-pause-worker", provider: "goal-pause-worker", rlmDepth: 1 });
			harnesses.push(child);
			const entered = createDeferred<AbortSignal>();
			const release = createDeferred();
			const report = "The original worker finished after the goal was held.";
			child.setResponses([
				async (_context, opts) => {
					if (!opts?.signal) throw new Error("Expected the worker provider signal");
					entered.resolve(opts.signal);
					await release.promise;
					return fauxAssistantMessage(report);
				},
			]);
			const parent: { current?: AgentSession } = {};
			let childId: string | undefined;
			const h = await createHarness({
				persistSession: true,
				autonomous: hold === "pause" ? { enabled: true, subagentKeepAliveMs: 25, maxContinuations: 1 } : undefined,
				settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async ({ preparation }) => ({
							compaction: {
								summary: "Worker still running.",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						}));
					},
				],
				subagentRuntimeHost: {
					async createRlmSubagentRuntime() {
						return { session: child.session };
					},
					async deleteRlmSubagentRuntime() {},
				},
				tools: [
					createFauxIpythonTool(parent),
					{
						name: "start_held_worker",
						label: "Start held worker",
						description: "Start a worker and wait for its request to begin.",
						parameters: Type.Object({}),
						async execute() {
							childId = (await parent.current!.runRlmChild("Finish the original worker task.")).rlm_child_id;
							await entered.promise;
							return { content: [{ type: "text", text: "Worker started." }], details: {} };
						},
					},
				],
			});
			harnesses.push(h);
			parent.current = h.session;
			const control = async (command: string) => {
				const settled = createDeferred();
				await h.session.promptFromGoalEditor(command, undefined, {
					editor: async () => undefined,
					confirm: async () => true,
					notify: () => {},
					settled: settled.resolve,
				});
				await settled.promise;
				await h.session.waitForSessionInputIdle();
			};
			if (hold === "pause") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				await startConfirmedGoal(
					h,
					"Finish the suspended fixture",
					hold === "cap" ? 2 : hold === "Esc with early resume" ? 4 : 3,
					[
						fauxAssistantMessage(fauxToolCall("start_held_worker", {}), { stopReason: "toolUse" }),
						fauxAssistantMessage("The original worker is still running."),
					],
				);
				await h.session.waitForSessionInputIdle();
				const worker = await entered.promise;
				if (hold === "pause") {
					await vi.advanceTimersByTimeAsync(80);
					expect(h.faux.state.callCount).toBe(3);
					expect(h.session.getAutonomousStatus().continuationsUsed).toBe(0);
					await control("/goal pause");
					vi.useRealTimers();
					// Ordinary autonomous continuation is not subject to a goal hold.
					await h.session.prompt("/autonomous off");
				}
				if (hold === "Esc" || hold === "Esc with early resume") await h.session.abort({ userStop: true });
				if (hold === "/compact") {
					await h.session.compact();
					expect(restoreGoalState(h.sessionManager.getBranch()).lastReason).toBe(
						"Paused by /compact. Use /goal resume.",
					);
				}
				expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
					status: hold === "cap" ? "limit_reached" : "paused",
					turnsUsed: 2,
				});
				expect(worker.aborted).toBe(false);
				expect(h.session.getRlmChildRunStatus(childId!)).toBe("running");
				if (hold === "Esc with early resume") {
					let resumedInput: string | undefined;
					let reportInput: string | undefined;
					h.setResponses([
						(context) => {
							resumedInput = JSON.stringify(context.messages);
							return fauxAssistantMessage("Still waiting for the worker.");
						},
						(context) => {
							reportInput = JSON.stringify(context.messages);
							return fauxAssistantMessage("Read the worker report.");
						},
					]);
					await control("/goal resume");
					expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({ status: "active", turnsUsed: 3 });
					expect(resumedInput).toBeDefined();
					expect(resumedInput).not.toContain(report);
					expect(reportInput).toBeUndefined();
					expect(worker.aborted).toBe(false);
					expect(h.session.getRlmChildRunStatus(childId!)).toBe("running");
					release.resolve();
					await h.session.waitForRlmQuiescence();
					await h.session.waitForSessionInputIdle();
					expect(reportInput?.split(report)).toHaveLength(2);
					expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
						status: "limit_reached",
						turnsUsed: 4,
					});
					return;
				}
				release.resolve();
				await h.session.waitForRlmQuiescence();
				expect(h.faux.state.callCount).toBe(3);
				expect(h.session.messages.map(getMessageText).join("\n")).not.toContain(report);
				h.setResponses([
					(context) => {
						expect(JSON.stringify(context.messages)).not.toContain(report);
						expect(restoreGoalState(h.sessionManager.getBranch()).turnsUsed).toBe(2);
						return fauxAssistantMessage("Ordinary status answer.");
					},
				]);
				await h.session.prompt("Ordinary status question.");
				expect(visibleAssistantTexts(h).at(-1)).toBe("Ordinary status answer.");
				if (hold === "cap") {
					await control("/goal extend 1");
					expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
						status: "paused",
						turnsUsed: 2,
						maxTurns: 3,
					});
					expect(h.faux.state.callCount).toBe(4);
				}
				let requestText: string | undefined;
				let savedAtRequest: SessionManager | undefined;
				h.setResponses([
					(context) => {
						requestText = JSON.stringify(context.messages);
						savedAtRequest = SessionManager.open(h.sessionManager.getSessionFile()!);
						return fauxAssistantMessage("Read the worker report once.");
					},
				]);
				await control("/goal resume");
				expect(savedAtRequest).toBeDefined();
				expect(requestText?.split(report)).toHaveLength(2);
				expect(restoreGoalState(savedAtRequest!.getBranch()).turnsUsed).toBe(3);
				expect(
					savedAtRequest!
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && JSON.stringify(entry.content).includes(report)),
				).toMatchObject([{ id: expect.any(String), details: { resultIds: [expect.any(String)] } }]);
				expect(visibleAssistantTexts(h).at(-1)).toBe("Read the worker report once.");
				expect(h.faux.state.callCount).toBe(5);
				expect(child.faux.state.callCount).toBe(1);
			} finally {
				if (hold === "pause") vi.useRealTimers();
				release.resolve();
			}
		},
	);

	it("V3: a side question cannot commit the main turn's reserved goal result", async () => {
		const child = await createHarness({ api: "side-r2-child", provider: "side-r2-child", rlmDepth: 1 });
		harnesses.push(child);
		const terminal = "The main task's pending child result.";
		child.setResponses([fauxAssistantMessage(terminal)]);
		const gated = createDeferred();
		const release = createDeferred();
		const mainRef: { current?: AgentSession } = {};
		let held = false;
		const h = await createHarness({
			persistSession: true,
			extensionFactories: [
				(pi) => {
					pi.on("context", async ({ messages }) => {
						if (!held && mainRef.current?.goalState.turnsUsed === 2) {
							held = true;
							gated.resolve();
							await release.promise;
						}
						return { messages };
					});
				},
			],
			subagentRuntimeHost: {
				async createRlmSubagentRuntime() {
					return { session: child.session };
				},
				async deleteRlmSubagentRuntime() {},
			},
			tools: [
				createFauxIpythonTool(mainRef),
				{
					name: "spawn_side_fixture",
					label: "Spawn the fixture child",
					description: "Wait for a child result before the next turn.",
					parameters: Type.Object({}),
					async execute() {
						const root = mainRef.current!;
						const { rlm_child_id } = await root.runRlmChild("Produce the fixture result.");
						await root.collectRlmChildren([rlm_child_id], 3_000);
						return { content: [{ type: "text", text: "Child done." }], details: {} };
					},
				},
			],
		});
		harnesses.push(h);
		mainRef.current = h.session;
		const connection = new InProcessAgentConnection({
			session: h.session,
			setRebindSession() {},
			async dispose() {},
		} as unknown as AgentSessionRuntime);
		const done = createDeferred();
		const unsubscribe = connection.subscribe((event) => {
			if (event.type === "side_question_event" && event.event.status !== "running") done.resolve();
		});
		const carriers = () =>
			h.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && JSON.stringify(entry.content).includes(terminal));
		const seen: Array<{ input: string; carriers: number }> = [];
		const see =
			(answer: string): FauxResponseFactory =>
			(context) => {
				seen.push({ input: JSON.stringify(context.messages), carriers: carriers().length });
				return fauxAssistantMessage(answer);
			};
		try {
			await startConfirmedGoal(h, "Finish the main task", 2, [
				fauxAssistantMessage(fauxToolCall("spawn_side_fixture", {}), { stopReason: "toolUse" }),
				see("Side answer."),
				see("Main report."),
			]);
			await gated.promise;
			await connection.startSideQuestion("side-fixture", "What is the status?");
			await done.promise;
			const beforeMain = carriers().length;
			release.resolve();
			await h.session.waitForSessionInputIdle();
			expect(seen).toHaveLength(2);
			expect(seen[0].input).toContain("<side_question>");
			expect(seen[0].input).not.toContain(terminal);
			expect(seen[0].carriers).toBe(0);
			expect(beforeMain).toBe(0);
			expect(seen[1].input.split(terminal)).toHaveLength(2);
			expect(seen[1].carriers).toBe(1);
			expect(carriers()).toMatchObject([{ id: expect.any(String), details: { resultIds: [expect.any(String)] } }]);
			expect(restoreGoalState(h.sessionManager.getBranch()).turnsUsed).toBe(2);
		} finally {
			release.resolve();
			unsubscribe();
			await connection.dispose();
		}
	});

	it.each([
		{ cap: 2, boundary: "none" },
		{ cap: 3, boundary: "none" },
		{ cap: 2, boundary: "before commit" },
		{ cap: 2, boundary: "after commit" },
		{ cap: 2, boundary: "write failure" },
		{ cap: 2, boundary: "proven 503" },
		{ cap: 2, boundary: "proven 502" },
		{ cap: 2, boundary: "uncertain send" },
	] as const)("#268 FR-19 inline history commit (cap $cap, boundary $boundary)", async ({ cap, boundary }) => {
		const child = await createHarness({ api: "u1-child", provider: "u1-child", rlmDepth: 1 });
		harnesses.push(child);
		const parent: { current?: AgentSession } = {};
		let precommitAborted = false;
		const unavailable = boundary === "proven 503" || boundary === "proven 502";
		const retry = unavailable || boundary === "uncertain send";
		const terminalText = "Result returned before the root tool loop advances.";
		child.setResponses([fauxAssistantMessage(terminalText)]);
		const h = await createHarness({
			persistSession: true,
			settings: { retry: { enabled: retry, maxRetries: 1, baseDelayMs: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("context", () => {
						const session = parent.current;
						if (boundary === "before commit" && !precommitAborted && session?.goalState.turnsUsed === cap) {
							precommitAborted = true;
							session.agent.abort();
						}
					});
				},
			],
			subagentRuntimeHost: {
				async createRlmSubagentRuntime() {
					return { session: child.session };
				},
				async deleteRlmSubagentRuntime() {},
			},
			tools: [
				createFauxIpythonTool(parent),
				{
					name: "spawn_settled_child",
					label: "Spawn child",
					description: "Wait for a child result before ending the tool loop",
					parameters: Type.Object({}),
					async execute() {
						const root = parent.current!;
						const { rlm_child_id: childId } = await root.runRlmChild("Return the fixture result.");
						const { results } = await root.collectRlmChildren([childId], 3_000);
						expect(results).toMatchObject([{ settled: true }]);
						return { content: [{ type: "text", text: "Child settled." }], details: {} };
					},
				},
			],
		});
		harnesses.push(h);
		parent.current = h.session;
		const seen: string[] = [];
		let verifiedCarrierId: string | undefined;
		let writeFailed = false;
		if (boundary === "write failure") {
			const append = h.sessionManager.appendCustomMessageEntryWithRollback.bind(h.sessionManager);
			vi.spyOn(h.sessionManager, "appendCustomMessageEntryWithRollback").mockImplementation(
				(type, content, display, details) => {
					if (type !== RLM_CHILD_TERMINAL_NOTICE_CUSTOM_TYPE || !JSON.stringify(content).includes(terminalText)) {
						return append(type, content, display, details);
					}
					const file = h.sessionManager.getSessionFile();
					if (!file) throw new Error("Expected a persisted session file");
					const backup = `${file}.unobstructed`;
					renameSync(file, backup);
					mkdirSync(file);
					try {
						return append(type, content, display, details);
					} catch (error) {
						writeFailed = true;
						throw error;
					} finally {
						rmdirSync(file);
						renameSync(backup, file);
					}
				},
			);
		}
		const carrierReceipts: Array<{ id: string; resultIds: string[]; turnId: string | undefined }> = [];
		if (boundary === "after commit") {
			const isPersisted = h.sessionManager.isEntryPersisted.bind(h.sessionManager);
			vi.spyOn(h.sessionManager, "isEntryPersisted").mockImplementation((id) => {
				const persisted = isPersisted(id);
				if (
					persisted &&
					!verifiedCarrierId &&
					h.sessionManager
						.getEntries()
						.some(
							(entry) =>
								entry.id === id &&
								entry.type === "custom_message" &&
								JSON.stringify(entry.content).includes(terminalText),
						)
				) {
					verifiedCarrierId = id;
					h.session.agent.abort();
				}
				return persisted;
			});
		}
		const next = (context: { messages: readonly unknown[] }) => {
			const file = h.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session file");
			const carrying = readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
				.filter((entry) => entry.type === "custom_message" && JSON.stringify(entry.content).includes(terminalText));
			if (seen.length === 0) {
				expect(carrying).toHaveLength(1);
				expect(carrying[0].details.resultIds).toEqual([expect.any(String)]);
				expect(restoreGoalState(h.sessionManager.getBranch()).turnsUsed).toBe(2);
			}
			seen.push(JSON.stringify(context.messages));
			if (retry) {
				expect(carrying).toHaveLength(1);
				expect(seen.at(-1)?.split(terminalText)).toHaveLength(2);
				const saved = restoreGoalState(SessionManager.open(file).getBranch());
				expect(saved.turnsUsed).toBe(2);
				carrierReceipts.push({
					id: carrying[0].id,
					resultIds: carrying[0].details.resultIds,
					turnId: saved.lastLogicalTurnId,
				});
				if (seen.length === 1) {
					const failure = fauxAssistantMessage("", {
						stopReason: "error",
						errorMessage: "Provider connection lost.",
					});
					if (boundary === "uncertain send") return failure;
					return {
						...failure,
						diagnostics: [
							{
								type: "provider_stream_failure",
								timestamp: Date.now(),
								details:
									boundary === "proven 502"
										? { kind: "server_error", status: 502 }
										: { kind: "overloaded", status: 503 },
							},
						],
					};
				}
			}
			return fauxAssistantMessage("Continue and report.");
		};
		await startConfirmedGoal(h, "finish the task", cap, [
			fauxAssistantMessage(fauxToolCall("spawn_settled_child", {}), { stopReason: "toolUse" }),
			next,
			...(cap === 3 || retry ? [next] : []),
		]);
		await h.session.waitForRlmQuiescence();
		expect(h.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: cap });
		if (retry) {
			const attempts = unavailable ? 2 : 1;
			expect(carrierReceipts).toHaveLength(attempts);
			expect(carrierReceipts[0]).toMatchObject({
				id: expect.any(String),
				resultIds: [expect.any(String)],
				turnId: expect.any(String),
			});
			if (attempts === 2) expect(carrierReceipts[1]).toEqual(carrierReceipts[0]);
			expect(h.faux.state.callCount).toBe(2 + attempts);
			expect(h.eventsOfType("auto_retry_start")).toHaveLength(attempts - 1);
			if (attempts === 2) expect(visibleAssistantTexts(h).at(-1)).toBe("Continue and report.");
			h.setResponses([
				(context) => {
					expect(JSON.stringify(context.messages).split(terminalText)).toHaveLength(2);
					return fauxAssistantMessage("Read committed history once.");
				},
			]);
			await h.session.prompt("Read ordinary history after the provider failure.");
			expect(visibleAssistantTexts(h).at(-1)).toBe("Read committed history once.");
			expect(restoreGoalState(h.sessionManager.getBranch()).lastLogicalTurnId).toBe(carrierReceipts[0].turnId);
		} else if (boundary !== "none") {
			const committed = boundary === "after commit";
			expect(verifiedCarrierId).toEqual(committed ? expect.any(String) : undefined);
			expect(precommitAborted).toBe(boundary === "before commit");
			expect(writeFailed).toBe(boundary === "write failure");
			expect(h.faux.state.callCount).toBe(2);
			expect(seen).toEqual([]);
			const saved = h.sessionManager.getSessionFile();
			if (!saved) throw new Error("Expected a persisted session file");
			const copy = join(h.tempDir, "reopen-history-boundary.jsonl");
			copyFileSync(saved, copy);
			const reopened = await createHarness({ existingSessionFile: copy, api: "u1-reopen", provider: "u1-reopen" });
			harnesses.push(reopened);
			expect(restoreGoalState(reopened.sessionManager.getBranch()).turnsUsed).toBe(cap);
			reopened.setResponses([
				(context) => {
					expect(JSON.stringify(context.messages).split(terminalText)).toHaveLength(committed ? 2 : 1);
					return fauxAssistantMessage("Read cold history.");
				},
			]);
			await reopened.session.prompt("Read the reopened ordinary history.");
			expect(reopened.faux.state.callCount).toBe(1);
			const settled = createDeferred();
			await h.session.promptFromGoalEditor("/goal clear", undefined, {
				editor: async () => undefined,
				confirm: async () => true,
				notify: () => {},
				settled: settled.resolve,
			});
			await settled.promise;
			h.setResponses([
				(context) => {
					seen.push(JSON.stringify(context.messages));
					return fauxAssistantMessage("The ordinary request ran.");
				},
			]);
			await h.session.prompt("Continue without the goal.");
			expect(h.session.goalState.status).toBe("idle");
			expect(
				h.sessionManager
					.getEntries()
					.flatMap((entry) =>
						entry.type === "custom_message" && JSON.stringify(entry.content).includes(terminalText)
							? [[entry.customType, entry.id]]
							: [],
					),
			).toEqual(
				committed
					? [[RLM_CHILD_TERMINAL_NOTICE_CUSTOM_TYPE, verifiedCarrierId]]
					: [["recovered_goal_child_notice", expect.any(String)]],
			);
		} else {
			expect(h.faux.state.callCount).toBe(cap + 1);
		}
		expect(seen[0]?.split(terminalText)).toHaveLength(
			boundary === "before commit" || boundary === "write failure" ? 1 : 2,
		);
		expect(h.session.messages.filter((message) => getMessageText(message).includes(terminalText))).toHaveLength(1);
	});

	it("#268 X1: an uncertain provider send holds the goal for an explicit fresh turn", async () => {
		const h = await createGoalHarness();
		h.session.settingsManager.setRetryEnabled(true);
		await startConfirmedGoal(h, "finish the task", 2, [
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider connection lost." }),
		]);
		await h.session.waitForSessionInputIdle();
		const held = restoreGoalState(h.sessionManager.getBranch());
		expect(held).toMatchObject({
			status: "paused",
			turnsUsed: 1,
			lastReason: expect.stringContaining("/goal resume"),
		});
		expect(h.faux.state.callCount).toBe(2);
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		h.setResponses([fauxAssistantMessage("Finish after explicit resume.")]);
		await h.session.promptFromGoalEditor("/goal resume");
		await h.session.waitForSessionInputIdle();
		expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
			goalId: held.goalId,
			contract: held.contract,
			turnsUsed: 2,
			status: "limit_reached",
		});
		expect(h.faux.state.callCount).toBe(3);
	});

	it.each(["pause", "cutoff"] as const)(
		"#268 AC-34: warns for two live Bash commands at %s and keeps ordinary delivery",
		async (boundary) => {
			const h = await createHarness({ persistSession: true });
			harnesses.push(h);
			const { session } = h;
			const commands = ["sleep 600 # first goal command", "sleep 600 # second goal command"];
			const seen: string[] = [];
			const expectedState = boundary === "pause" ? "paused" : "limit_reached";
			try {
				await startConfirmedGoal(h, "finish the report", boundary === "pause" ? 3 : 2, [
					fauxAssistantMessage(
						fauxToolCall("ipython", {
							code: `from rlm import bash\na = bash(${JSON.stringify(commands[0])})\nb = bash(${JSON.stringify(commands[1])})\na.pid, b.pid`,
						}),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Waiting for the commands."),
				]);
				await session.waitForSessionInputIdle();
				const kernel = (session as unknown as { _ipythonKernelProvisioner: IpythonKernelProvisioner })
					._ipythonKernelProvisioner.manager;
				if (!kernel) throw new Error("Expected the real session kernel");
				expect(kernel.backgroundWorkCount).toBe(2);
				if (boundary === "pause") {
					const settled = createDeferred();
					await session.promptFromGoalEditor("/goal pause", undefined, {
						editor: async () => undefined,
						confirm: async () => true,
						notify: () => {},
						settled: settled.resolve,
					});
					await settled.promise;
				}
				expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
					status: expectedState,
					turnsUsed: 2,
				});
				expect(
					session.messages
						.map(getMessageText)
						.filter((text) =>
							text.includes("2 background commands still running; their output runs as ordinary turns"),
						),
				).toHaveLength(1);
				const bashDone = (context: { messages: readonly unknown[] }) => {
					seen.push(JSON.stringify(context.messages));
					expect(restoreGoalState(h.sessionManager.getBranch()).turnsUsed).toBe(2);
					return fauxAssistantMessage("Handled ordinary Bash output.");
				};
				h.setResponses([bashDone, bashDone]);
				const done = createDeferred();
				const { options } = kernel as unknown as { options: { onBackgroundWorkSettled(): void } };
				const onSettled = options.onBackgroundWorkSettled;
				const spy = vi.spyOn(options, "onBackgroundWorkSettled").mockImplementation(() => {
					onSettled();
					done.resolve();
				});
				try {
					expect((await kernel.execute("a.kill()\nb.kill()")).status).toBe("ok");
					await done.promise;
					await session.waitForRlmQuiescence();
				} finally {
					spy.mockRestore();
				}
				expect(kernel.backgroundWorkCount).toBe(0);
				for (const command of commands) {
					expect(seen.some((text) => text.includes(command) && text.includes("[bash-done"))).toBe(true);
					expect(
						session.messages.filter(
							(message) =>
								message.role === "custom" &&
								message.customType === ASYNC_BASH_COMPLETION_CUSTOM_TYPE &&
								getMessageText(message).includes(command),
						),
					).toHaveLength(1);
				}
				expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
					status: expectedState,
					turnsUsed: 2,
				});
			} finally {
				await session.disposeAsync({ kernelSnapshot: false });
			}
		},
	);

	it.each(["R2", "N3", "withdrawal"] as const)(
		"#268 %s: interjection preserves live results; clear retires them",
		async (cell) => {
			const a = await createHarness({ api: "p2a-child-a", provider: "p2a-child-a", rlmDepth: 1 });
			const b = await createHarness({ api: "p2a-child-b", provider: "p2a-child-b", rlmDepth: 1 });
			harnesses.push(a, b);
			const children = [a, b];
			const release = [createDeferred(), createDeferred()];
			const childResults = ["First child brought pears.", "Second child brought figs."];
			for (let i = 0; i < children.length; i++) {
				children[i].setResponses([
					async () => {
						await release[i].promise;
						return fauxAssistantMessage(childResults[i]);
					},
				]);
			}
			const ids: string[] = [];
			const rootWaiting = createDeferred();
			const parent: { current?: AgentSession } = {};
			let allocation = 0;
			const h = await createHarness({
				persistSession: true,
				subagentRuntimeHost: {
					async createRlmSubagentRuntime({ sessionDir }) {
						const child = children[allocation++];
						if (!child) throw new Error("Unexpected child");
						// These prebuilt children bypass the runtime's constructor; supply
						// its sessionDir so a retained child remains on the native roster.
						(child.session as unknown as { _rlmSessionDir: string })._rlmSessionDir = sessionDir;
						return { session: child.session };
					},
					async deleteRlmSubagentRuntime() {},
				},
				tools: [
					createFauxIpythonTool(parent),
					{
						name: "start_two_children",
						label: "Start children",
						description: "Obtain two independent child results",
						parameters: Type.Object({}),
						async execute() {
							const root = parent.current!;
							ids.push((await root.runRlmChild("Gather fruit A.")).rlm_child_id);
							ids.push((await root.runRlmChild("Gather fruit B.")).rlm_child_id);
							return { content: [{ type: "text", text: "Children started." }], details: {} };
						},
					},
				],
			});
			harnesses.push(h);
			parent.current = h.session;
			const ordinary: Array<{ text: string; debit: number | undefined }> = [];
			const successor: Array<{ text: string; debit: number | undefined; resultIds: string[] }> = [];
			try {
				await startConfirmedGoal(h, "gather both reports", 3, [
					fauxAssistantMessage(fauxToolCall("start_two_children", {}), { stopReason: "toolUse" }),
					() => {
						rootWaiting.resolve();
						return fauxAssistantMessage("Waiting for both reports.");
					},
					(context) => {
						ordinary.push({
							text: JSON.stringify(context.messages),
							debit: restoreGoalState(h.sessionManager.getBranch()).turnsUsed,
						});
						return fauxAssistantMessage("Status noted.");
					},
					(context) => {
						const file = h.sessionManager.getSessionFile();
						if (!file) throw new Error("Expected a persisted session file");
						const entries = readFileSync(file, "utf8")
							.trim()
							.split("\n")
							.map((line) => JSON.parse(line));
						const carrying = entries.filter(
							(entry) => entry.type === "custom_message" && entry.details?.resultIds,
						);
						successor.push({
							text: JSON.stringify(context.messages),
							debit: restoreGoalState(h.sessionManager.getBranch()).turnsUsed,
							resultIds: carrying.flatMap((entry) => entry.details.resultIds),
						});
						return fauxAssistantMessage("Both reports received.");
					},
				]);
				await rootWaiting.promise;
				await h.session.waitForSessionInputIdle();
				release[0].resolve();
				expect((await h.session.collectRlmChildren([ids[0]], 3_000)).results).toMatchObject([{ settled: true }]);
				if (cell === "N3") {
					expect(restoreGoalState(h.sessionManager.getBranch()).turnsUsed).toBe(2);
					const settled = createDeferred();
					await h.session.promptFromGoalEditor("/goal clear", undefined, {
						editor: async () => undefined,
						confirm: async () => true,
						notify: () => {},
						settled: settled.resolve,
					});
					await settled.promise;
					expect(h.faux.state.callCount).toBe(3);
					expect(
						h.session.messages.filter(
							(message) =>
								message.role === "custom" &&
								message.display &&
								getMessageText(message).includes(childResults[0]),
						),
					).toHaveLength(1);
				}
				if (cell === "withdrawal") {
					await h.session.deleteRlmSubagent(ids[0]);
					expect(h.faux.state.callCount).toBe(3);
					expect(
						h.session.messages.filter(
							(message) =>
								message.role === "custom" &&
								message.display &&
								getMessageText(message).includes(childResults[0]),
						),
					).toHaveLength(1);
				}
				if (cell === "R2") {
					// A second, immediate collect only observes the settled result. It
					// cannot use up the still-pending notice before the owed turn.
					expect((await h.session.collectRlmChildren([ids[0]], 0)).results).toMatchObject([{ settled: true }]);
				}
				await h.session.prompt("What is the status?");
				expect(ordinary).toHaveLength(1);
				expect(ordinary[0].debit).toBe(cell === "N3" ? undefined : 2);
				for (const result of childResults) expect(ordinary[0].text).not.toContain(result);
				expect(successor).toEqual([]);
				release[1].resolve();
				await h.session.waitForRlmQuiescence();
				if (cell === "N3") {
					expect(successor).toEqual([]);
					expect(h.faux.state.callCount).toBe(4);
					expect(restoreGoalState(h.sessionManager.getBranch()).status).toBe("idle");
					return;
				}
				expect(successor).toHaveLength(1);
				expect(successor[0].debit).toBe(3);
				expect(new Set(successor[0].resultIds).size).toBe(cell === "withdrawal" ? 1 : 2);
				expect(successor[0].text.split(childResults[0])).toHaveLength(cell === "withdrawal" ? 1 : 2);
				expect(successor[0].text.split(childResults[1])).toHaveLength(2);
				expect(h.faux.state.callCount).toBe(5);
			} finally {
				for (const child of release) child.resolve();
			}
		},
	);

	async function startGoalWithHeldWorkers(extensionFactories?: HarnessOptions["extensionFactories"]) {
		const reports = ["First worker found a pear.", "Second worker found a fig."];
		const workers: { child: Harness; started: Deferred; release: Deferred }[] = [];
		const releaseWorkers = () => {
			for (const { release } of workers) release.resolve();
		};
		for (const [index, report] of reports.entries()) {
			const provider = `held-worker-${index}`;
			const child = await createHarness({ api: provider, provider, rlmDepth: 1 });
			harnesses.push(child);
			const started = createDeferred();
			const release = createDeferred();
			child.setResponses([
				async () => {
					started.resolve();
					await release.promise;
					return fauxAssistantMessage(report);
				},
			]);
			workers.push({ child, started, release });
		}
		const ids: string[] = [];
		const parent: { current?: AgentSession } = {};
		let allocation = 0;
		const h = await createHarness({
			persistSession: true,
			extensionFactories,
			subagentRuntimeHost: {
				async createRlmSubagentRuntime() {
					return { session: workers[allocation++]!.child.session };
				},
				async deleteRlmSubagentRuntime() {},
			},
			tools: [
				createFauxIpythonTool(parent),
				{
					name: "start_workers",
					label: "Start workers",
					description: "Obtain two reports",
					parameters: Type.Object({}),
					async execute() {
						for (const report of reports) ids.push((await h.session.runRlmChild(`Find: ${report}`)).rlm_child_id);
						return { content: [{ type: "text", text: "Workers started." }], details: {} };
					},
				},
			],
		});
		harnesses.push(h);
		try {
			parent.current = h.session;
			h.setResponses([fauxAssistantMessage("A common ancestor.")]);
			await h.session.prompt("Begin the conversation.");
			const target = h.sessionManager.getLeafId()!;
			await startConfirmedGoal(h, "collect the two reports", 3, [
				fauxAssistantMessage(fauxToolCall("start_workers", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("Waiting for the workers."),
			]);
			await h.session.waitForSessionInputIdle();
			expect(ids).toHaveLength(reports.length);
			await Promise.all(workers.map(({ started }) => started.promise));
			const finishWorker = async (index: number) => {
				workers[index].release.resolve();
				expect((await h.session.collectRlmChildren([ids[index]], 3_000)).results).toMatchObject([
					{ settled: true },
				]);
			};
			return { h, target, ids, reports, finishWorker, releaseWorkers };
		} catch (error) {
			releaseWorkers();
			throw error;
		}
	}

	it.each(["extension cancel", "summary abort", "branch exit"] as const)(
		"#268 goal retirement: %s preserves reports until the leaf moves",
		async (outcome) => {
			const { h, target, reports, finishWorker, releaseWorkers } = await startGoalWithHeldWorkers([
				(pi) => {
					pi.on("session_before_tree", () => (outcome === "extension cancel" ? { cancel: true } : undefined));
				},
			]);
			const { session, sessionManager } = h;
			try {
				await finishWorker(0);
				const oldLeaf = sessionManager.getLeafId();
				const goal = session.goalState;
				expect(goal).toMatchObject({ status: "active", turnsUsed: 2 });
				if (outcome === "summary abort") {
					h.setResponses([
						() => {
							session.abortBranchSummary();
							return fauxAssistantMessage("Discard this summary.");
						},
					]);
				}
				const result = await session.navigateTree(target, { summarize: outcome === "summary abort" });
				const evidence = SessionManager.open(session.sessionFile!)
					.getEntries()
					.filter(
						(entry) => entry.type === "custom_message" && entry.customType === "recovered_goal_child_notice",
					);
				if (outcome === "branch exit") {
					expect(result.cancelled).toBe(false);
					expect(sessionManager.getLeafId()).toBe(target);
					expect(evidence).toMatchObject([
						{ parentId: oldLeaf, display: true, content: expect.stringContaining(reports[0]) },
					]);
					expect(session.messages.map(getMessageText).join("\n")).not.toContain(reports[0]);
					return;
				}
				expect(result).toEqual(
					outcome === "summary abort" ? { cancelled: true, aborted: true } : { cancelled: true },
				);
				expect.soft(sessionManager.getLeafId()).toBe(oldLeaf);
				expect.soft(evidence).toEqual([]);
				expect(session.goalState).toMatchObject({ goalId: goal.goalId, status: "active", turnsUsed: 2 });
				const inputs: string[] = [];
				h.setResponses([
					(context) => {
						inputs.push(JSON.stringify(context.messages));
						return fauxAssistantMessage("Both reports received.");
					},
				]);
				await finishWorker(1);
				await session.waitForRlmQuiescence();
				expect(inputs).toHaveLength(1);
				for (const report of reports) expect(inputs[0].split(report)).toHaveLength(2);
				expect(restoreGoalState(sessionManager.getBranch())).toMatchObject({ goalId: goal.goalId, turnsUsed: 3 });
			} finally {
				releaseWorkers();
				await session.waitForRlmQuiescence();
			}
		},
	);

	it.each(["cleared", "replaced", "held"] as const)(
		"#268 goal retirement: abort respects %s worker ownership",
		async (ownership) => {
			const { h, ids, releaseWorkers } = await startGoalWithHeldWorkers();
			const { session } = h;
			try {
				if (ownership === "replaced") {
					const previousId = session.goalState.goalId;
					await startConfirmedGoal(h, "write a new report", 2, [fauxAssistantMessage("Replacement task.")]);
					await session.waitForSessionInputIdle();
					expect(session.goalState.goalId).not.toBe(previousId);
				} else if (ownership === "cleared") {
					await session.promptFromGoalEditor("/goal clear");
					await session.waitForSessionInputIdle();
					expect(session.goalState.status).toBe("idle");
				}
				expect(ids.map((id) => session.getRlmChildRunStatus(id))).toEqual(["running", "running"]);
				await session.abort({ userStop: true });
				const expected = ownership === "held" ? "running" : "cancelled";
				expect(ids.map((id) => session.getRlmChildRunStatus(id))).toEqual([expected, expected]);
			} finally {
				releaseWorkers();
				await session.waitForRlmQuiescence();
			}
		},
	);

	it("#268 goal retirement: a failed evidence write still shows both reports and clears the goal", async () => {
		const { h, reports, finishWorker, releaseWorkers } = await startGoalWithHeldWorkers();
		const { session, sessionManager } = h;
		try {
			await session.promptFromGoalEditor("/goal pause");
			await session.waitForSessionInputIdle();
			await finishWorker(0);
			await finishWorker(1);
			const warning = vi.spyOn(console, "warn");
			const append = sessionManager.appendCustomMessageEntryWithRollback.bind(sessionManager);
			const file = session.sessionFile!;
			const backup = `${file}.unobstructed`;
			const failFirstReport = vi
				.spyOn(sessionManager, "appendCustomMessageEntryWithRollback")
				.mockImplementation((type, content, display, details) => {
					if (type !== "recovered_goal_child_notice" || !JSON.stringify(content).includes(reports[0])) {
						return append(type, content, display, details);
					}
					renameSync(file, backup);
					mkdirSync(file);
					try {
						return append(type, content, display, details);
					} finally {
						rmdirSync(file);
						renameSync(backup, file);
					}
				});
			try {
				await session.promptFromGoalEditor("/goal clear");
				await session.waitForSessionInputIdle();
				expect.soft(h.eventsOfType("goal_update").at(-1)?.goal.status).toBe("idle");
				expect.soft(warning).toHaveBeenCalledWith(expect.stringMatching(/persist.*goal.*EISDIR/i));
			} finally {
				failFirstReport.mockRestore();
				warning.mockRestore();
			}
			const evidence = h
				.eventsOfType("message_end")
				.filter(({ message }) => message.role === "custom" && message.customType === "recovered_goal_child_notice")
				.map(({ message }) => getMessageText(message));
			expect(evidence).toEqual(reports.map((report) => expect.stringContaining(report)));
			await session.promptFromGoalEditor("/goal clear");
			await session.waitForSessionInputIdle();
			const persisted = SessionManager.open(file)
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "recovered_goal_child_notice")
				.map(getMessageText);
			expect(persisted).toEqual([expect.stringContaining(reports[1])]);
		} finally {
			releaseWorkers();
			await session.waitForRlmQuiescence();
		}
	});

	it("#268 V1/V4: /compact holds a report and /goal stop persists it as evidence only", async () => {
		const child = await createHarness({ api: "compact-child", provider: "compact-child", rlmDepth: 1 });
		harnesses.push(child);
		const resultText = "The child found purple pears.";
		const release = createDeferred();
		child.setResponses([
			async () => {
				await release.promise;
				return fauxAssistantMessage(resultText);
			},
		]);
		const parent: { current?: AgentSession } = {};
		let childId = "";
		const settings = { compaction: { enabled: false, keepRecentTokens: 1 } };
		const h = await createHarness({
			persistSession: true,
			settings,
			subagentRuntimeHost: {
				async createRlmSubagentRuntime() {
					return { session: child.session };
				},
				async deleteRlmSubagentRuntime() {},
			},
			tools: [
				createFauxIpythonTool(parent),
				{
					name: "start_child",
					label: "Start child",
					description: "Obtain a child result",
					parameters: Type.Object({}),
					async execute() {
						childId = (await parent.current!.runRlmChild("Collect the report.")).rlm_child_id;
						return { content: [{ type: "text", text: "Child started." }], details: {} };
					},
				},
			],
		});
		harnesses.push(h);
		parent.current = h.session;
		const evidenceEntry = (manager: SessionManager) =>
			manager
				.getBranch()
				.filter((entry) => entry.type === "custom_message" && getMessageText(entry).includes(resultText));
		const expectVisible = (session: AgentSession, count: number) =>
			expect(session.messages.filter((message) => getMessageText(message).includes(resultText))).toHaveLength(count);
		const savedGoal = () => restoreGoalState(SessionManager.open(h.session.sessionFile!).getBranch());
		const summarize: FauxResponseFactory = (context) => {
			expect(JSON.stringify(context.messages)).not.toContain(resultText);
			return fauxAssistantMessage("Summarized ordinary history.");
		};
		try {
			h.setResponses([fauxAssistantMessage("A common starting point.")]);
			await h.session.prompt("Start the conversation.");
			const otherBranch = h.sessionManager.getLeafId()!;
			h.session.setMeshFollowUpPending(true);
			await startConfirmedGoal(h, "gather the report", 3, [
				fauxAssistantMessage(fauxToolCall("start_child", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("Waiting for the report."),
			]);
			await h.session.waitForSessionInputIdle();
			release.resolve();
			expect((await h.session.collectRlmChildren([childId], 3_000)).results).toMatchObject([{ settled: true }]);
			await h.session.waitForRlmQuiescence();
			expect(savedGoal()).toMatchObject({ status: "active", turnsUsed: 2 });
			expect(h.faux.state.callCount).toBe(4);
			expectVisible(h.session, 0);

			h.setResponses([summarize, summarize]);
			await h.session.compact();
			await h.session.waitForSessionInputIdle();
			expect.soft(savedGoal()).toMatchObject({
				status: "paused",
				turnsUsed: 2,
				lastReason: "Paused by /compact. Use /goal resume.",
			});
			expect(evidenceEntry(SessionManager.open(h.session.sessionFile!))).toEqual([]);
			expectVisible(h.session, 0);
			await h.session.promptFromGoalEditor("/goal stop");
			await h.session.waitForSessionInputIdle();
			expect(savedGoal().status).toBe("idle");
			const persisted = evidenceEntry(SessionManager.open(h.session.sessionFile!));
			expect(persisted).toMatchObject([{ customType: "recovered_goal_child_notice", display: true }]);
			expectVisible(h.session, 1);
			const compacted = h.sessionManager.getBranch().filter((entry) => entry.type === "compaction");
			expect(compacted).toHaveLength(1);
			const afterCompact = h.faux.state.callCount;
			expect(afterCompact).toBeGreaterThan(4);

			const ordinary: FauxResponseFactory = (context) => {
				expect(JSON.stringify(context.messages)).not.toContain(resultText);
				return fauxAssistantMessage("Ordinary response.");
			};
			h.setResponses([ordinary, ordinary]);
			await h.session.prompt("Ordinary prompt one.");
			await h.session.prompt("Ordinary prompt two.");
			expect(h.faux.state.callCount).toBe(afterCompact + 2);
			expect(savedGoal().status).toBe("idle");
			h.setResponses([summarize, summarize]);
			const { firstKeptEntryId } = await h.session.compact();
			const branch = h.sessionManager.getBranch();
			expect(branch.findIndex((entry) => entry.id === persisted[0].id)).toBeLessThan(
				branch.findIndex((entry) => entry.id === firstKeptEntryId),
			);
			expectVisible(h.session, 1);
			const original = h.sessionManager.getLeafId()!;
			const sessionFile = h.session.sessionFile!;
			await h.session.disposeAsync({ kernelSnapshot: false });

			const reopened = await createHarness({ existingSessionFile: sessionFile, settings });
			harnesses.push(reopened);
			expect(reopened.sessionManager.getLeafId()).toBe(original);
			expect(evidenceEntry(reopened.sessionManager)).toEqual(persisted);
			expectVisible(reopened.session, 1);
			reopened.setResponses([summarize]);
			const switched = await reopened.session.navigateTree(otherBranch, { summarize: true });
			expect(switched.summaryEntry?.summary).toContain("Summarized ordinary history.");
			expect(reopened.faux.state.callCount).toBe(1);
			expect(reopened.sessionManager.getLeafId()).not.toBe(original);
			expect(evidenceEntry(reopened.sessionManager)).toEqual([]);
			expectVisible(reopened.session, 0);
			await reopened.session.navigateTree(original);
			expect(evidenceEntry(reopened.sessionManager)).toEqual(persisted);
			expectVisible(reopened.session, 1);
			expect(reopened.faux.state.callCount).toBe(1);
			expect(reopened.session.goalState.status).toBe("idle");
		} finally {
			release.resolve();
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
			expect(goalReminderBytes(first)).toEqual([expect.stringContaining("turns used: 1 / 3")]);
			expect(seen[0][0]).toBe(first[0]);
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

	it("U8: direct ordinary admission keeps its interrupt class even when not queue-visible", async () => {
		const h = await createGoalHarness();
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "finish the task", 3, [fauxAssistantMessage("Waiting for mesh.")]);
		await h.session.waitForSessionInputIdle();
		expect(h.session.goalState).toMatchObject({ status: "active", turnsUsed: 1 });
		const admitted = vi.fn();
		const session = h.session as unknown as {
			_admitSessionInput(action: { payload: Record<string, unknown> }, options?: unknown): unknown;
		};
		const admit = session._admitSessionInput.bind(session);
		const spy = vi.spyOn(session, "_admitSessionInput").mockImplementation((action, options) => {
			admitted(action.payload);
			return admit(action, options);
		});
		try {
			h.appendResponses([fauxAssistantMessage("Ordinary answer.")]);
			await h.session.prompt("Independent ordinary input.");
			expect(admitted).toHaveBeenCalledWith(expect.objectContaining({ queueVisible: false, interruptsGoal: true }));
			expect(h.session.goalState).toMatchObject({ status: "active", turnsUsed: 1 });
		} finally {
			spy.mockRestore();
		}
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

	it("review: a second confirmation writes its own paused legacy mirror", async () => {
		const h = await createGoalHarness();
		await startConfirmedGoal(h, "first objective", 1, [fauxAssistantMessage("First report.")]);
		await h.session.waitForSessionInputIdle();
		await startConfirmedGoal(h, "second objective", 1, [fauxAssistantMessage("Second report.")]);
		await h.session.waitForSessionInputIdle();
		const mirror = h.sessionManager
			.getBranch()
			.slice()
			.reverse()
			.find(
				(entry) =>
					entry.type === "custom" &&
					entry.customType === GOAL_STATE_CUSTOM_TYPE &&
					isPersistedGoalState(entry.data),
			);
		expect(mirror).toMatchObject({ data: { objective: "second objective", status: "paused", active: false } });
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
				`Goal active: ${operation === "resume" ? "first objective" : "replacement objective"}`,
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

	it.each(["reopen", "non-user abort"] as const)(
		"D19: explicit resume restarts the neutral pause after %s",
		async (kind) => {
			const first = await createGoalHarness();
			const entered = createDeferred();
			const release = createDeferred();
			first.session.setMeshFollowUpPending(true);
			await startConfirmedGoal(first, "ship the report", 3, [
				async () => {
					entered.resolve();
					if (kind === "non-user abort") await release.promise;
					return fauxAssistantMessage("First owned response.");
				},
			]);
			await entered.promise;
			let h = first;
			if (kind === "non-user abort") {
				const aborted = first.session.abort({ userStop: false });
				release.resolve();
				await aborted;
				first.session.setMeshFollowUpPending(false);
			} else {
				await first.session.waitForSessionInputIdle();
				const ref: { current?: AgentSession } = {};
				h = await createHarness({
					existingSessionFile: first.sessionManager.getSessionFile()!,
					tools: [createFauxIpythonTool(ref)],
				});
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

	it("review: invalidating a serialized refine plan keeps the same running goal owner", async () => {
		const ref: { current?: AgentSession } = {};
		const refine: AgentTool = {
			name: "refine_fixture",
			label: "Refine fixture",
			description: "Replace a pending refine plan",
			parameters: Type.Object({}),
			execute: async () => {
				const session = ref.current!;
				Reflect.set(session, "_serializedPlanInFlight", Promise.resolve(undefined));
				expect(session.handleRefineHostRequest("refine.run", { instructions: "keep working" }).scheduled).toBe(
					true,
				);
				return { content: [{ type: "text", text: "Refine plan invalidated." }], details: {} };
			},
		};
		const h = await createHarness({
			persistSession: true,
			serializedRefine: true,
			tools: [createFauxIpythonTool(ref), refine],
		});
		ref.current = h.session;
		// The refine proposal itself is outside this test; keep the invalidation and turn boundary real.
		vi.spyOn(
			h.session as unknown as { _runSerializedRefine(): Promise<void> },
			"_runSerializedRefine",
		).mockResolvedValue();
		harnesses.push(h);
		await startConfirmedGoal(h, "ship the report", 2, [
			fauxAssistantMessage(fauxToolCall("refine_fixture", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("Owned report after refine."),
		]);
		await h.session.waitForSessionInputIdle();
		expect(getAssistantTexts(h)).toContain("Owned report after refine.");
		expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
	});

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
				readBeforeAbort = restoreGoalState(SessionManager.inspectBranch(h.sessionManager.getSessionFile()!));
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
				const saved = restoreGoalState(SessionManager.inspectBranch(file));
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

	it("#268: continues owned goal work until the confirmed cap", async () => {
		const harness = await createGoalHarness();
		const receipts: Array<{ id: string | undefined; turns: number | undefined }> = [];
		await startConfirmedGoal(
			harness,
			"finish the task",
			3,
			["I need another step.", "The work is almost complete.", "Progress, remaining work and next step."].map(
				(reply) => () => {
					const saved = restoreGoalState(harness.sessionManager.getBranch());
					receipts.push({ id: saved.lastLogicalTurnId, turns: saved.turnsUsed });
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
		expect(harness.eventsOfType("goal_update").find(({ goal }) => goal.status !== "active")?.goal.status).toBe(
			"limit_reached",
		);
		expect(goalContextMessages(harness)).toHaveLength(3);
		expect(getMessageText(goalContextMessages(harness)[0])).toMatch(/^\[goal: continuation\]\n\n/);
		expect(harness.session.goalState).toMatchObject({
			active: false,
			status: "limit_reached",
			continuationsUsed: 2,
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
			expect(goalReminderBytes(first.messages)).toEqual([expect.stringContaining("turns used: 1 / 4")]);
			if (history === "compaction fallback") {
				expect(first.messages[0]).toContain("Archived work");
				expect(first.messages[1]).toBe(goalReminderBytes(first.messages)[0]);
			}
			expect(ordinary.goal).toEqual(held);
			expect(goalReminderBytes(ordinary.messages)).toEqual([]);
			expect(ordinary.messages.join("\n").split(question)).toHaveLength(2);
			expect(resumed.goal).toMatchObject({ status: "active", turnsUsed: 2, contract: held.contract });
			expect(goalReminderBytes(resumed.messages)).toEqual([expect.stringContaining("turns used: 2 / 4")]);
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

	it("D19: stopping an idle goal retires its mesh wait", async () => {
		const h = await createGoalHarness();
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "ship the report", 3, [fauxAssistantMessage("Waiting.")]);
		await h.session.waitForSessionInputIdle();
		try {
			expect(h.session.goalState.status).toBe("active");
			expect(h.session.isStreaming).toBe(false);
			h.session.requestAbort({ userStop: true });
			expect(h.session.goalState).toMatchObject({
				status: "paused",
				turnsUsed: 1,
				lastReason: expect.stringContaining("/goal resume"),
			});
		} finally {
			h.session.setMeshFollowUpPending(false);
		}
		await h.session.waitForSessionInputIdle();
		expect(h.faux.state.callCount).toBe(2);
	});

	it("D19: activating a saved active goal branch without its wait pauses instead of sending", async () => {
		const h = await createGoalHarness();
		h.session.setMeshFollowUpPending(true);
		await startConfirmedGoal(h, "ship the report", 3, [fauxAssistantMessage("Waiting.")]);
		await h.session.waitForSessionInputIdle();
		const savedLeaf = h.sessionManager.getLeafId()!;
		expect(h.session.goalState).toMatchObject({ status: "active", turnsUsed: 1 });
		await h.session.promptFromGoalEditor("/goal clear");
		await h.session.navigateTree(savedLeaf, { summarize: false });
		expect(restoreGoalState(h.sessionManager.getBranch())).toMatchObject({
			status: "paused",
			turnsUsed: 1,
			lastReason: expect.stringContaining("/goal resume"),
		});
		expect(h.faux.state.callCount).toBe(2);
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

	it.each([
		{ command: "/goal clear", status: "idle" },
		{ command: "/goal pause", status: "paused" },
	])("removes queued goal context after $command while streaming", async ({ command, status }) => {
		const waiting = createWaitingTool();
		const harness = await createGoalHarness([waiting.tool]);
		const started = waiting.waitForStart(harness);
		try {
			await startConfirmedGoal(harness, "finish the task", 2, [
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("stale goal response"),
			]);
			await started;
			await harness.session.sendCustomMessage(createGoalContextMessage(harness.session.goalState, "continuation"), {
				deliverAs: "followUp",
			});
			await harness.session.promptFromGoalEditor(command);
		} finally {
			waiting.release();
		}
		await harness.session.waitForSessionInputIdle();
		expect(goalContextMessages(harness)).toHaveLength(1); // Only the goal context that already sent.
		expect(visibleAssistantTexts(harness)).toEqual([]);
		expect(harness.session.goalState.status).toBe(status);
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it.each([
		{ command: "/goal pause", status: "paused", authorized: true, stops: true },
		{ command: "/goal clear", status: "idle", authorized: true, stops: true },
		{ command: "/goal stop", status: "idle", authorized: true, stops: true },
		{ command: "/goal status", status: "limit_reached", authorized: false, stops: false },
		{ command: "/goal pause", status: "limit_reached", authorized: false, stops: false },
	])("#268 T1: boundary for $command (host stamp: $authorized)", async ({ command, status, authorized, stops }) => {
		const waiting = createWaitingTool();
		const tool: AgentTool = {
			...waiting.tool,
			execute: async (...args) => ({ ...(await waiting.tool.execute(...args)), terminate: false }),
		};
		const harness = await createGoalHarness([tool]);
		const started = waiting.waitForStart(harness);
		try {
			await startConfirmedGoal(harness, "finish the task", 2, [
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("Report after the tool."),
			]);
			await started;
			if (authorized) await harness.session.promptFromGoalEditor(command);
			else await harness.session.prompt(command);
		} finally {
			waiting.release();
		}
		await harness.session.waitForSessionInputIdle();
		expect(harness.getPendingResponseCount()).toBe(stops ? 1 : 0);
		expect(harness.session.goalState.status).toBe(status);
	});

	it.each([{ steer: false }, { steer: true }])(
		"#268 R1/T7/T8: inline handoff counts only a successor that starts (steer=$steer)",
		async ({ steer }) => {
			const harness = await createGoalHarness();
			const hooks = harness.session as unknown as {
				_getGoalContinuationMessages(...args: unknown[]): unknown[];
			};
			const getGoalContinuationMessages = hooks._getGoalContinuationMessages.bind(hooks);
			let queuedCount: number | undefined;
			let steering: Promise<void> | undefined;
			const ordinary = "Unrelated synchronous steer.";
			const ownedRequests: string[][] = [];
			const seen: Array<{ messages: string[]; turns: number | undefined }> = [];
			const hook = vi.spyOn(hooks, "_getGoalContinuationMessages").mockImplementation((...args) => {
				const messages = getGoalContinuationMessages(...args);
				if (messages.length && queuedCount === undefined) {
					queuedCount = harness.session.goalState.continuationsUsed;
					if (steer) steering = harness.session.steer(ordinary);
				}
				return messages;
			});
			try {
				await startConfirmedGoal(harness, "finish the task", steer ? 3 : 2, [
					(context) => {
						ownedRequests.push(requestBytes(context));
						return fauxAssistantMessage("First owned turn.");
					},
					(context) => {
						const file = harness.sessionManager.getSessionFile();
						if (!file) throw new Error("Expected saved goal state at provider entry");
						seen.push({
							messages: requestBytes(context),
							turns: restoreGoalState(SessionManager.open(file).getBranch()).turnsUsed,
						});
						return fauxAssistantMessage(steer ? "Ordinary response." : "Owned successor.");
					},
				]);
				await harness.session.waitForSessionInputIdle();
				if (steer) expect(steering).toBeDefined();
				await steering;
				expect(harness.session.goalState).toMatchObject(
					steer
						? { status: "paused", turnsUsed: 1, continuationsUsed: 0 }
						: { status: "limit_reached", turnsUsed: 2, continuationsUsed: 1 },
				);
				expect(goalContextMessages(harness)).toHaveLength(steer ? 1 : 2);
				expect(harness.faux.state.callCount).toBe(3);
				expect(queuedCount).toBe(0);
				expect(seen).toHaveLength(1);
				expect(seen[0].turns).toBe(steer ? 1 : 2);
				if (steer) {
					expect(ownedRequests).toHaveLength(1);
					const [first] = ownedRequests;
					expect(goalReminderBytes(first)).toEqual([expect.stringContaining("turns used: 1 / 3")]);
					expect(seen[0].messages.join("\n").split(ordinary)).toHaveLength(2);
					expect(seen[0].messages[0]).toBe(first[0]);
					expect(goalReminderBytes(seen[0].messages)).toEqual([]);
					const paused = restoreGoalState(harness.sessionManager.getBranch());
					expect(paused).toMatchObject({
						status: "paused",
						turnsUsed: 1,
						maxTurns: 3,
						lastReason: expect.stringContaining("/goal resume"),
					});
					await harness.session.promptFromGoalEditor("/goal status");
					expect(harness.eventsOfType("goal_update").at(-1)?.goal).toMatchObject({
						status: "paused",
						turnsUsed: 1,
						maxTurns: 3,
						lastReason: paused.lastReason,
					});
					expect(harness.faux.state.callCount).toBe(3);
				}
			} finally {
				hook.mockRestore();
			}
		},
	);

	it("#268 AC-30: a selected local goal cannot create an RLM heartbeat", async () => {
		const harness = await createGoalHarness();
		const create = vi.fn(async () => {
			throw new Error("heartbeat controller called");
		});
		harness.session.setRlmHeartbeatController({
			listRlmHeartbeats: () => [],
			createRlmHeartbeat: create,
			updateRlmHeartbeat: async () => undefined,
			deleteRlmHeartbeat: async () => undefined,
		});
		let refusal: unknown;
		await startConfirmedGoal(harness, "finish the task", 2, [
			async () => {
				try {
					await harness.session.handleRlmHeartbeatHostRequest("rlm_heartbeat.create", {
						instruction: "check status",
					});
				} catch (error) {
					refusal = error;
				}
				return fauxAssistantMessage("Continue the goal without a heartbeat.");
			},
			fauxAssistantMessage("Goal report."),
		]);
		await harness.session.waitForSessionInputIdle();
		expect(refusal).toMatchObject({ message: expect.stringMatching(/goal work cannot create.*heartbeat/i) });
		expect(create).not.toHaveBeenCalled();
		expect(harness.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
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
			lastReason: "Paused by user",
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
				await harness.session.prompt("user interjection");
				expect(visibleAssistantTexts(harness)).toContain("interjection answered");
				expectStopPaused(harness);
				expect(writer).not.toHaveBeenCalled();
			} finally {
				writer.mockRestore();
			}
		});

		it("pi-9waqh keeps the goal paused when an interrupt sends only extension steering", async () => {
			const { harness, running } = await blockedGoal();
			await harness.session.sendUserMessage("extension steer", { deliverAs: "steer" });
			harness.setResponses([fauxAssistantMessage("extension steer handled")]);
			harness.session.abortAndSendQueued();
			await running;
			await harness.session.waitForSessionInputIdle();
			expectStopPaused(harness);
			expect(harness.session.goalState.continuationsUsed).toBe(0);
		});

		const heartbeat: AgentCronJob = {
			id: "stop-heartbeat",
			status: "active",
			source: "heartbeat",
			activeSessionId: "test",
			sessionId: "test",
			sessionFile: "/tmp/session.jsonl",
			cwd: "/tmp",
			prompt: "check progress",
			schedule: { kind: "interval", expression: "every 5m", intervalMs: 300000 },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			runCount: 0,
		};

		it.each([
			"agent steer",
			"bash notice",
			"heartbeat",
			"scheduled prompt",
			"extension custom",
			"extension user",
		] as const)("pi-9waqh keeps a stopped goal paused after %s", async (input) => {
			const harness = await stoppedGoal();
			harness.setResponses([fauxAssistantMessage("input handled")]);
			if (input === "agent steer") {
				const payload: AgentSessionMessagePayload = {
					id: "agentmsg_stop-steer",
					source: AGENT_MESSAGE_SOURCE,
					message: "FYI",
					target: { activeSessionId: "test", sessionId: harness.session.sessionId },
				};
				await expect(
					harness.session.acceptAgentMessagePrompt(createAgentSessionMessagePrompt(payload), {
						customMessage: createAgentSessionMessage(payload),
						streamingBehavior: "steer",
						queueIfBusy: true,
					}),
				).rejects.toThrow("queued session input is suspended");
			} else if (input === "bash notice") {
				const host = harness.session as unknown as { _createKernelHostHandlers(): HostRequestHandlers };
				await host._createKernelHostHandlers()["bash.completed"]!({
					pid: 42,
					command: "echo done",
					exitCode: 0,
				});
			} else if (input === "heartbeat") {
				await harness.session.promptHeartbeat(heartbeat);
			} else if (input === "scheduled prompt") {
				await harness.session.promptUntilAccepted("scheduled job", {
					streamingBehavior: "followUp",
					source: "rpc",
					priority: "background",
				});
			} else if (input === "extension custom") {
				await harness.session.sendCustomMessage(
					{ customType: "extension", content: "FYI", display: true },
					{ triggerTurn: true },
				);
			} else {
				await harness.session.sendUserMessage("extension input");
			}
			await harness.session.waitForSessionInputIdle();
			expectStopPaused(harness);
			expect(goalContextMessages(harness)).toHaveLength(1);
			expect(harness.session.goalState.continuationsUsed).toBe(0);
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
				await harness.session.prompt("user interjection", { source });
				expect(visibleAssistantTexts(harness)).toEqual(["interjection answered"]);
				expectStopPaused(harness);
				expect(harness.session.goalState).toMatchObject({ continuationsUsed: 0, turnsUsed: 1 });
			},
		);

		it("#268: interrupt sends queued user steering once but keeps the goal held", async () => {
			const { harness, running } = await blockedGoal();
			await harness.session.steer("change course");
			harness.setResponses([
				(context) => {
					expectStopPaused(harness);
					expect(getMessageText(context.messages.at(-1))).toBe("change course");
					return fauxAssistantMessage("redirected");
				},
			]);
			expect(harness.session.abortAndSendQueued()).toBe(true);
			await running;
			await harness.session.waitForSessionInputIdle();
			expect(visibleAssistantTexts(harness)).toEqual(["redirected"]);
			expectStopPaused(harness);
			expect(harness.session.goalState).toMatchObject({ continuationsUsed: 0, turnsUsed: 1 });
		});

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
				await harness.session.prompt("new request");
				expect(harness.session.goalState).toEqual(before);
			},
		);

		it.each(["userStop false", "update restart", "extension"] as const)(
			"D19: pauses interrupted owned work on %s abort",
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
				if (cause === "update restart") harness.session.abortForUpdateRestart();
				else if (cause === "extension") {
					if (!abortExtension) throw new Error("extension context was not initialized");
					abortExtension();
				} else await harness.session.abort({ userStop: false });
				await running;
				expect(harness.session.goalState).toMatchObject({
					status: "paused",
					lastReason: expect.stringContaining("/goal resume"),
				});
			},
		);

		it("D19: an idle user stop pauses the mesh-held goal without resetting accounting", async () => {
			const harness = await createGoalHarness();
			harness.session.setMeshFollowUpPending(true);
			await startConfirmedGoal(harness, "held by mesh", 2, [fauxAssistantMessage("First step.")]);
			await harness.session.waitForSessionInputIdle();
			const before = harness.session.goalState;
			expect(before.status).toBe("active");
			await harness.session.abort({ userStop: true });
			expect(harness.session.goalState).toMatchObject({
				status: "paused",
				goalId: before.goalId,
				contract: before.contract,
				turnsUsed: before.turnsUsed,
				tokensUsed: before.tokensUsed,
				lastReason: expect.stringContaining("/goal resume"),
			});
		});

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
			await reopened.session.prompt("new user prompt");
			expectStopPaused(reopened);
			expect(reopened.faux.state.callCount).toBe(1);
			reopened.setResponses([fauxAssistantMessage("Resumed report.")]);
			await reopened.session.promptFromGoalEditor("/goal resume");
			await reopened.session.waitForSessionInputIdle();
			expect(reopened.session.goalState).toMatchObject({ status: "limit_reached", turnsUsed: 2 });
			expect(reopened.faux.state.callCount).toBe(2);
		});

		it("pi-9waqh keeps an explicit /goal pause after a stop paused", async () => {
			const harness = await stoppedGoal();
			await harness.session.promptFromGoalEditor("/goal pause");
			harness.setResponses([fauxAssistantMessage("new request answered")]);
			await harness.session.prompt("new request");
			expect(harness.session.goalState).toMatchObject({ status: "paused", lastReason: "Paused by user" });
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
		await harness.session.prompt("answer this before continuing the goal");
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
