import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import { getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { createEventBus } from "../src/core/event-bus.js";
import type { ExtensionFactory, ExtensionUIContext } from "../src/core/extensions/types.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { acquireSessionLease, bindSessionWriterLease, SESSION_LEASES_ENABLED_ENV } from "../src/core/session-lease.js";
import { SESSION_ROTATION_THRESHOLD_BYTES, SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import {
	createQuestionnaireToolDefinition,
	type QuestionnaireForm,
	type QuestionnaireOutcome,
	type QuestionnaireResult,
	type questionnaireSchema,
} from "../src/core/tools/questionnaire.js";
import { projectOpenQuestionnaires } from "../src/core/tools/questionnaire-open-state.js";
import { QuestionnaireComponent } from "../src/modes/interactive/components/questionnaire.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { getCodingAgentFixtureModel } from "./fixture-models.js";
import { assistantMsg, createTestExtensionsResult, createTestResourceLoader, userMsg } from "./utilities.js";

const questions = [
	{
		id: "scope",
		label: "Scope",
		prompt: "Choose scope",
		options: [
			{ value: "small", label: "Small", recommended: true },
			{ value: "large", label: "Large" },
		],
		allowOther: false,
	},
	{
		id: "priority",
		label: "Priority",
		prompt: "Choose priority",
		options: [{ value: "now", label: "Now" }],
		allowOther: true,
	},
];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function sessionFor(factory?: ExtensionFactory, persist = false) {
	const dir = mkdtempSync(join(tmpdir(), "prime-questionnaire-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const authStorage = AuthStorage.inMemory();
	const extensionsResult = await createTestExtensionsResult(factory ? [factory] : [], dir);
	const eventBus = createEventBus();
	const event = vi.fn();
	eventBus.on("questionnaire:needs_input", event);
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: getCodingAgentFixtureModel("anthropic", "claude-sonnet-5") } }),
		cwd: dir,
		agentDir: dir,
		eventBus,
		sessionManager: persist ? SessionManager.create(dir, join(dir, "sessions")) : SessionManager.inMemory(dir),
		settingsManager: SettingsManager.inMemory(),
		modelRegistry: ModelRegistry.create(authStorage, join(dir, "models.json")),
		resourceLoader: createTestResourceLoader({ extensionsResult }),
		includeGoals: false,
	});
	cleanups.push(() => session.disposeAsync({ kernelSnapshot: false }));
	const ui = {
		...session.extensionRunner.createContext().ui,
		questionnaire: vi.fn<ExtensionUIContext["questionnaire"]>(async () => undefined),
		select: vi.fn<ExtensionUIContext["select"]>(async () => undefined),
		input: vi.fn<ExtensionUIContext["input"]>(async () => undefined),
		notify: vi.fn(),
	} satisfies ExtensionUIContext;
	await session.bindExtensions({ uiContext: ui });
	const entries = () =>
		session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "questionnaire_retry_state");
	const tool = session.agent.state.tools.find((tool) => tool.name === "questionnaire") as AgentTool<
		typeof questionnaireSchema,
		QuestionnaireResult
	>;
	if (!tool) throw new Error("Questionnaire missing");
	const execute = (form = { questions }, signal?: AbortSignal) => tool.execute("form", form, signal);

	return { session, ui, entries, event, execute };
}

function drive(form: QuestionnaireForm, keys: string[]): Promise<QuestionnaireOutcome> {
	initTheme("dark", false);
	const previous = getKeybindings();
	setKeybindings(
		new KeybindingsManager({
			"tui.select.confirm": "ctrl+s",
			"tui.select.down": "ctrl+n",
			"tui.input.tab": "ctrl+t",
			"tui.editor.cursorLeft": "ctrl+p",
		}),
	);
	return new Promise((resolve) => {
		const component = new QuestionnaireComponent(form, resolve);
		try {
			expect(component.render(80).join("\n")).toContain("Choose scope");
			for (const key of keys) component.handleInput(key);
		} finally {
			component.dispose();
			setKeybindings(previous);
		}
	});
}

describe("native questionnaire", () => {
	it.each(["deferred", "cancelled", "aborted"] as const)("TM-11 TM-13 native form closes once when %s", (status) => {
		initTheme("dark", false);
		const previous = getKeybindings();
		setKeybindings(new KeybindingsManager());
		const controller = new AbortController();
		const done = vi.fn();
		const component = new QuestionnaireComponent({ questions, answers: {} }, done, { signal: controller.signal });
		try {
			component.handleInput("\r");
			if (status === "deferred") {
				component.handleInput("\t");
				component.handleInput("\t");
				component.handleInput("\r");
			} else if (status === "cancelled") component.handleInput("\x1b");
			else controller.abort();
			component.handleInput("\r");
			controller.abort();
			expect(done).toHaveBeenCalledTimes(1);
			expect(done).toHaveBeenCalledWith({
				status: status === "aborted" ? "cancelled" : status,
				answers: { scope: { value: "small", wasCustom: false } },
			});
		} finally {
			component.dispose();
			setKeybindings(previous);
		}
	});

	it("TM-10 an extension questionnaire overrides the default built-in", async () => {
		const { session } = await sessionFor((pi) =>
			pi.registerTool({
				...createQuestionnaireToolDefinition("."),
				execute: async () => ({
					content: [{ type: "text", text: "extension ran" }],
					details: { questions: [], answers: [], cancelled: false },
				}),
			}),
		);
		const tool = session.agent.state.tools.find((tool) => tool.name === "questionnaire");
		if (!tool) throw new Error("Questionnaire was not enabled by default");
		expect(await tool.execute("override", { questions })).toMatchObject({
			content: [{ type: "text", text: "extension ran" }],
		});
	});

	it("TM-11 configurable keys answer two native tabs and return raw values", async () => {
		const { execute, ui } = await sessionFor();
		ui.questionnaire.mockImplementation((form) =>
			drive(form, ["\x0e", "\x13", "\x0e", "\x13", "\x1b[200~later\x1b[201~", "\x13", "\x13"]),
		);
		const result = await execute();
		expect(result.details).toMatchObject({
			cancelled: false,
			answers: [
				{ id: "scope", value: "large", label: "Large", wasCustom: false, index: 2 },
				{ id: "priority", value: "later", label: "later", wasCustom: true },
			],
		});
		expect(ui.select).not.toHaveBeenCalled();
	});

	it.each([
		["no questions", [], "No questions"],
		["empty ID", [{ ...questions[0], id: "" }], "Question #1"],
		["duplicate ID", [questions[0], questions[0]], "Question scope"],
		["empty prompt", [{ ...questions[0], prompt: " " }], "Question scope"],
		[
			"duplicate option",
			[{ ...questions[0], options: [questions[0].options[1], questions[0].options[1]] }],
			"Question scope",
		],
		["no answer path", [{ ...questions[0], options: [] }], "Question scope"],
		[
			"two recommendations",
			[{ ...questions[0], options: questions[0].options.map((option) => ({ ...option, recommended: true })) }],
			"Question scope",
		],
	])("TM-12 rejects %s before UI or persistence", async (_name, invalid, error) => {
		const { execute, ui, entries, event } = await sessionFor();
		const result = await execute({ questions: invalid });
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: expect.stringContaining(error) }]);
		expect(ui.questionnaire).not.toHaveBeenCalled();
		expect(ui.select).not.toHaveBeenCalled();
		expect(entries()).toEqual([]);
		expect(event).not.toHaveBeenCalled();
	});

	it.each(["submitted", "cancelled"] as const)("TM-13 Defer reopens saved progress; %s clears it", async (status) => {
		const { execute, ui, entries } = await sessionFor();
		ui.questionnaire.mockResolvedValueOnce({
			status: "deferred",
			answers: { scope: { value: "small", wasCustom: false } },
		});
		const deferred = await execute();
		expect(deferred).toMatchObject({
			terminate: true,
			details: { deferred: true, cancelled: false, retry: { available: true, savedAnswers: 1 } },
		});
		expect(entries()).toMatchObject([
			{
				data: {
					version: 1,
					status: "active",
					formKey: "467816029a3a3818423e2a9f3c56833e644decba0459f21cf6e200eeb88ba3e0",
				},
			},
		]);
		ui.questionnaire.mockResolvedValueOnce({
			status,
			answers: { scope: { value: "small", wasCustom: false }, priority: { value: "now", wasCustom: false } },
		});
		await execute();
		expect(ui.questionnaire.mock.calls[1][0].answers).toEqual({ scope: { value: "small", wasCustom: false } });
		expect(entries()).toMatchObject([{ data: { status: "active" } }, { data: { version: 1, status: "cleared" } }]);
		ui.questionnaire.mockResolvedValueOnce({ status: "cancelled", answers: {} });
		await execute();
		expect(ui.questionnaire.mock.calls[2][0].answers).toEqual({});
	});

	it("TM-18 the production host emits needs_input exactly once and supports fallback editing", async () => {
		const { execute, ui, event } = await sessionFor();
		const selections = [0, 0, 1, 1, 0];
		ui.select.mockImplementation(async (_title, options) => options[selections.shift() ?? 0]);
		const result = await execute();
		expect(result.details.answers.map((answer) => answer.value)).toEqual(["large", "now"]);
		expect(event).toHaveBeenCalledTimes(1);
		expect(ui.select).toHaveBeenCalledTimes(5);
	});
});

function commitMessage(session: AgentSession, message: Extract<AgentEvent, { type: "message_end" }>["message"]) {
	const host = session as unknown as { _processAgentEvent(event: AgentEvent): Promise<void> };
	return host._processAgentEvent({ type: "message_end", message });
}

function commitForm(session: AgentSession, details: unknown, isError = false) {
	return commitMessage(session, {
		role: "toolResult",
		toolName: "questionnaire",
		toolCallId: "form",
		content: [],
		details,
		isError,
		timestamp: 1,
	});
}

const deferredDetails = { questions, answers: [], cancelled: false, deferred: true };
const scopeAnswer = { id: "scope", value: "small", label: "Small", wasCustom: false };
const priorityAnswer = { id: "priority", value: "private answer", label: "private answer", wasCustom: true };

describe("committed deferred questionnaire inventory", () => {
	it.each(["next user turn", "second questionnaire"] as const)(
		"PR #155 does not reuse the previous agent message for a %s",
		async (scenario) => {
			const { session } = await sessionFor();
			const manager = session.sessionManager;
			const call = (id: string) => ({ type: "toolCall" as const, id, name: "questionnaire", arguments: {} });
			const explained = assistantMsg("Reason for the earlier work.");
			manager.appendMessage({
				...explained,
				content: scenario === "second questionnaire" ? [...explained.content, call("earlier")] : explained.content,
			});
			if (scenario === "next user turn") manager.appendMessage(userMsg("Ask me something else"));
			const ask = manager.appendMessage({ ...assistantMsg(""), content: [call("form")] });
			await commitForm(session, deferredDetails);
			expect(session.getDeferredQuestionnaires().forms.map(({ context }) => context)).toEqual([
				{ askedAt: manager.getEntry(ask)?.timestamp },
			]);
		},
	);

	it("PR #155 caps questionnaire context across blocks without splitting an emoji", async () => {
		const { session } = await sessionFor();
		const prefix = "A".repeat(16_381);
		session.sessionManager.appendMessage({
			...assistantMsg(""),
			content: [
				{ type: "text", text: prefix },
				{ type: "text", text: "🙂not sent" },
				{ type: "toolCall", id: "form", name: "questionnaire", arguments: {} },
			],
		});
		await commitForm(session, deferredDetails);
		const [form] = session.getDeferredQuestionnaires().forms;
		expect(form.context?.message?.length).toBe(16_381);
		expect(form.context?.message === prefix).toBe(true);
		expect(form.context?.messageShortened).toBe(true);
	});

	it("PR #155 keeps every open form but bounds total listed Markdown to 32 recent messages", async () => {
		const { session } = await sessionFor();
		const manager = session.sessionManager;
		const longMessage = `A${"\u0001".repeat(16_383)}`;
		for (let i = 0; i < 35; i++) {
			manager.appendMessage({
				...assistantMsg(""),
				content: [
					{ type: "text", text: longMessage },
					{ type: "toolCall", id: "form", name: "questionnaire", arguments: {} },
				],
			});
			await commitForm(session, { ...deferredDetails, questions: [{ ...questions[0], prompt: `Choice ${i}` }] });
		}
		const result = session.getDeferredQuestionnaires();
		expect(result.omittedMessageCount).toBe(3);
		expect(result.forms).toHaveLength(35);
		expect(result.forms.filter(({ context }) => context?.message !== undefined)).toHaveLength(32);
		expect(
			result.forms.slice(32).map(({ questions, context }) => [questions[0].prompt, context?.messageOmitted]),
		).toEqual([
			["Choice 2", true],
			["Choice 1", true],
			["Choice 0", true],
		]);
		const payloadBytes = Buffer.byteLength(JSON.stringify(result));
		expect(payloadBytes).toBeGreaterThan(3_140_000);
		expect(payloadBytes).toBeLessThan(3_170_000);
	});

	it("records only committed valid results, coalesces identical forms and closes on exact submission", async () => {
		const { session, execute, ui } = await sessionFor();
		ui.questionnaire.mockResolvedValueOnce({ status: "deferred", answers: {} });
		const result = await execute();
		expect(session.getDeferredQuestionnaires().forms).toEqual([]);
		await commitForm(session, result.details);
		const [zero] = session.getDeferredQuestionnaires().forms;
		expect(zero.completed).toBe(0);
		const other = [{ ...questions[0], prompt: "Different scope" }];
		await commitForm(session, { ...deferredDetails, questions: other });
		await commitForm(session, { ...deferredDetails, answers: [priorityAnswer] });
		const partial = session.getDeferredQuestionnaires().forms;
		expect(partial.map((form) => form.completed)).toEqual([1, 0]);
		expect(partial[0].openedId).not.toBe(zero.openedId);
		expect(JSON.stringify(partial)).not.toContain("private answer");
		await commitForm(session, { ...deferredDetails, answers: [scopeAnswer], deferred: false });
		await commitForm(session, { ...deferredDetails, answers: [scopeAnswer, scopeAnswer] });
		await commitForm(session, { ...deferredDetails, cancelled: true, deferred: false });
		await commitForm(session, deferredDetails, true);
		await commitMessage(session, { role: "user", content: "Small, later", timestamp: 1 });
		expect(session.getDeferredQuestionnaires().forms).toEqual(partial);
		await commitForm(session, { ...deferredDetails, answers: [scopeAnswer, priorityAnswer], deferred: false });
		expect(session.getDeferredQuestionnaires().forms).toEqual([partial[1]]);
	});

	it.each(["answered", "dismissed"] as const)(
		"records explicit %s only for a form open on the reviewed branch",
		async (resolution) => {
			const { session, execute } = await sessionFor((pi) =>
				pi.registerTool({
					...createQuestionnaireToolDefinition("."),
					execute: async () => ({ content: [], details: deferredDetails, terminate: true }),
				}),
			);
			const before = session.sessionManager.appendCustomEntry("fixture");
			await commitForm(session, (await execute()).details);
			const {
				sessionId,
				leafId,
				forms: [form],
			} = session.getDeferredQuestionnaires();
			const request = { sessionId, leafId, openedId: form.openedId, resolution };
			await session.navigateTree(before);
			expect(session.getDeferredQuestionnaires().forms).toEqual([]);
			const sibling = session.sessionManager.appendCustomEntry("sibling");
			await expect(session.resolveDeferredQuestionnaire({ ...request, leafId: sibling })).rejects.toThrow(
				/changed/i,
			);
			expect(session.sessionManager.getLeafId()).toBe(sibling);
			await session.navigateTree(form.openedId);
			const messages = session.messages.slice();
			await session.resolveDeferredQuestionnaire({ ...request, leafId: session.sessionManager.getLeafId() });
			expect(session.messages).toEqual(messages);
			expect(session.isStreaming).toBe(false);
			expect(session.getDeferredQuestionnaires().forms).toEqual([]);
			expect(session.sessionManager.getLeafEntry()).toMatchObject({
				type: "custom",
				data: { openedId: form.openedId, resolution },
			});
			const closed = session.sessionManager.getLeafId()!;
			await session.navigateTree(form.openedId);
			expect(session.getDeferredQuestionnaires().forms).toEqual([form]);
			await session.navigateTree(closed);
			expect(session.getDeferredQuestionnaires().forms).toEqual([]);
		},
	);

	it.each(["same-branch append", "sibling branch", "different session"] as const)(
		"pins an explicit close after a %s",
		async (change) => {
			const { session } = await sessionFor();
			await commitForm(session, deferredDetails);
			const {
				sessionId,
				forms: [form],
			} = session.getDeferredQuestionnaires();
			const manager = session.sessionManager;
			const reviewedLeaf = manager.appendCustomEntry("reviewed");
			let request = { sessionId, leafId: reviewedLeaf, openedId: form.openedId, resolution: "dismissed" } as const;
			if (change === "sibling branch") await session.navigateTree(form.openedId);
			if (change !== "different session") manager.appendCustomEntry("advanced");
			else request = { ...request, sessionId: "another-session" };
			expect(session.getDeferredQuestionnaires().forms).toEqual([form]);
			if (change === "same-branch append") {
				await session.resolveDeferredQuestionnaire(request);
				expect(session.getDeferredQuestionnaires().forms).toEqual([]);
			} else {
				const entries = manager.getEntries();
				await expect(session.resolveDeferredQuestionnaire(request)).rejects.toThrow(/changed/i);
				expect(manager.getEntries()).toEqual(entries);
			}
		},
	);

	it("recovers a new deferral after rotation and reopening, without importing older results", async () => {
		const { session } = await sessionFor(undefined, true);
		const manager = session.sessionManager;
		manager.appendMessage(userMsg("ask"));
		manager.appendMessage(assistantMsg("form"));
		const path = manager.getSessionFile()!;
		const dir = manager.getCwd();
		const lease = acquireSessionLease(path, dir, { [SESSION_LEASES_ENABLED_ENV]: "1" });
		bindSessionWriterLease(manager, lease);
		try {
			const old = { ...deferredDetails, questions: [{ ...questions[0], prompt: "Old question" }] };
			manager.appendMessage({
				role: "toolResult",
				toolName: "questionnaire",
				toolCallId: "old",
				content: [],
				details: old,
				isError: false,
				timestamp: 1,
			});
			expect(session.getDeferredQuestionnaires().forms).toEqual([]);
			await commitForm(session, deferredDetails);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "pad",
				toolName: "fixture",
				content: [{ type: "text", text: "x".repeat(SESSION_ROTATION_THRESHOLD_BYTES) }],
				isError: false,
				timestamp: 1,
			});
			const keep = manager.appendMessage(userMsg("continue"));
			manager.appendMessage(assistantMsg("answer"));
			const compact = manager.appendCompaction("summary", keep, 100);
			expect(manager.rotateAfterCompaction(compact, dir).status).toBe("rotated");
		} finally {
			lease?.release();
		}
		const reopened = SessionManager.open(path, join(dir, "sessions"));
		expect(
			reopened.getBranch().some((entry) => entry.type === "message" && entry.message.role === "toolResult"),
		).toBe(false);
		expect(projectOpenQuestionnaires(reopened.getBranch())).toMatchObject([{ completed: 0, questions }]);
	});

	it("retains the result but reports a failed inventory write", async () => {
		const { session, ui } = await sessionFor();
		const flush = vi.spyOn(session.sessionManager, "flushNow").mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		try {
			await commitForm(session, deferredDetails);
			const leaf = session.sessionManager.getLeafEntry();
			expect(leaf).toMatchObject({ type: "message", message: { role: "toolResult", details: deferredDetails } });
			expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("could not be saved"), "warning");
			expect(session.getDeferredQuestionnaires().forms).toEqual([]);
		} finally {
			flush.mockRestore();
		}
	});
});
