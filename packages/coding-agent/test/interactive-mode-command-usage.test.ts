import { beforeAll, describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

vi.mock("../src/utils/tools-manager.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/tools-manager.js")>()),
	ensureTool: vi.fn(async () => undefined),
	ensureToolWithStatus: vi.fn(async () => ({ status: "available", path: "rg" })),
}));

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string) => Promise<void> };
	editor: { getText: () => string; setText: (text: string) => void };
	[key: string]: unknown;
};

type Prototype = {
	setupEditorSubmitHandler(this: SubmitContext): void;
};

const prototype = InteractiveMode.prototype as unknown as Prototype;

function makeSubmitContext() {
	const prompt = vi.fn(async () => undefined);
	let editorText = "";
	const context: SubmitContext = {
		defaultEditor: {},
		editor: {
			getText: () => editorText,
			setText: (text: string) => {
				editorText = text;
			},
		},
		agentConnection: { prompt },
		showError: vi.fn(),
		showStatus: vi.fn(),
		echoLocalCommand: vi.fn(),
		handleSessionCommand: vi.fn(async () => undefined),
		showTreeSelector: vi.fn(async () => undefined),
		showSettingsSelector: vi.fn(async () => undefined),
		showHeartbeatManager: vi.fn(async () => undefined),
		submittedInputBehavior: "steer",
		inputSubmissionGeneration: 0,
		inputSubmissionsPending: 0,
		pendingPromptStashReleases: [],
		promptStashState: {},
		pendingSubmittedPromptStash: undefined,
		snapshotPromptStash: vi.fn(() => ({ text: "" })),
		promptStash: undefined,
		promptStashSessionId: "session-1",
		sessionId: "session-1",
		clearShortcutGuide: vi.fn(),
	};
	return context;
}

describe("InteractiveMode no-argument command usage errors", () => {
	beforeAll(() => initTheme("dark"));

	it("rejects arguments to /tree with a usage error instead of prompting", async () => {
		const context = makeSubmitContext();
		const prompt = (context.agentConnection as { prompt: ReturnType<typeof vi.fn> }).prompt;
		prototype.setupEditorSubmitHandler.call(context);
		// The real editor clears its buffer before onSubmit runs; the usage
		// error must put the draft back for editing (as /clear does).
		// The real editor clears its buffer BEFORE invoking onSubmit.
		context.editor.setText("");
		await context.defaultEditor.onSubmit?.("/tree fix the bug");
		expect(context.showError).toHaveBeenCalledWith("Usage: /tree");
		expect(prompt).not.toHaveBeenCalled();
		expect(context.showTreeSelector).not.toHaveBeenCalled();
		expect(context.editor.getText()).toBe("/tree fix the bug");
	});

	it("still opens the tree selector without arguments", async () => {
		const context = makeSubmitContext();
		prototype.setupEditorSubmitHandler.call(context);
		await context.defaultEditor.onSubmit?.("/tree");
		expect(context.showTreeSelector).toHaveBeenCalledTimes(1);
		expect(context.showError).not.toHaveBeenCalled();
	});

	it.each(["settings", "session", "heartbeats", "restart"])("rejects arguments to /%s", async (command) => {
		const context = makeSubmitContext();
		const prompt = (context.agentConnection as { prompt: ReturnType<typeof vi.fn> }).prompt;
		prototype.setupEditorSubmitHandler.call(context);
		await context.defaultEditor.onSubmit?.(`/${command} stray argument`);
		expect(context.showError).toHaveBeenCalledWith(`Usage: /${command}`);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("toggles /speed on and off, parses explicit args, and rejects invalid arguments", async () => {
		const context = makeSubmitContext();
		Object.setPrototypeOf(context, InteractiveMode.prototype); // runs the real setSpeedDisplay
		const footer = { setSpeedEnabled: vi.fn(), setSpeedText: vi.fn() };
		Object.assign(context, { footer, speedDisplayEnabled: false });
		Object.assign(context, { ui: { requestRender: vi.fn() }, uiServices: { settingsManager: {} } });
		prototype.setupEditorSubmitHandler.call(context);
		await context.defaultEditor.onSubmit?.("/speed");
		expect(footer.setSpeedEnabled).toHaveBeenLastCalledWith(true);
		await context.defaultEditor.onSubmit?.("/speed off");
		expect(footer.setSpeedEnabled).toHaveBeenLastCalledWith(false);
		expect(footer.setSpeedText).toHaveBeenCalledWith(undefined);
		await context.defaultEditor.onSubmit?.("/speed banana");
		expect(context.showError).toHaveBeenCalledWith("Usage: /speed [on|off]");
		expect((context.agentConnection as { prompt: ReturnType<typeof vi.fn> }).prompt).not.toHaveBeenCalled();
	});

	it.each([
		["leaves an idle session for a restart", {}, {}, undefined],
		["without a background service", {}, { returnToAgentsView: false }, "saved session"],
		["without a live session", { activeSessionId: undefined }, {}, "saved session"],
		["without a session file", { sessionFile: undefined }, {}, "saved session"],
		["in a child session", {}, { sessionDepth: 1 }, "child session"],
		["without messages", { messageCount: 0 }, {}, "no messages"],
		["while a response runs", { isStreaming: true }, {}, "current work"],
		["with an active goal", { goal: { status: "active" } }, {}, "/goal pause"],
		["with autonomous mode", { autonomousEnabled: true }, {}, "/autonomous off"],
	])("#887 /restart %s", async (_name, state, options, refusal) => {
		const context = makeSubmitContext();
		Object.setPrototypeOf(context, InteractiveMode.prototype);
		const leave = vi.fn(async () => undefined);
		const { autonomousEnabled, ...shown }: Record<string, unknown> = state;
		Object.assign(context, {
			uiServices: { settingsManager: {} },
			options: { returnToAgentsView: true, ...options },
			// The window's own copy does not show a change of autonomous mode.
			agentConnection: { getState: async () => ({ autonomousEnabled }) },
			connectionState: {
				activeSessionId: "live",
				sessionFile: "/tmp/live.jsonl",
				messageCount: 2,
				goal: { status: "idle" },
				sessionActions: {},
				...shown,
			},
			returnToAgentsView: leave,
			showWarning: vi.fn(),
		});
		prototype.setupEditorSubmitHandler.call(context);
		await context.defaultEditor.onSubmit?.("/restart");
		if (refusal) {
			expect(context.showWarning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(refusal));
			expect(leave).not.toHaveBeenCalled();
		} else {
			expect(context.showWarning).not.toHaveBeenCalled();
			expect(leave).toHaveBeenCalledExactlyOnceWith("restart");
		}
	});
});

describe("#887 display mode of a restarted session", () => {
	it.each([
		["the window mode wins over the setting", false, true, false],
		["fullscreen wins over the setting", true, false, true],
		["the setting counts without a kept mode", undefined, true, true],
	])("%s", async (_name, forceFullscreen, setting, expected) => {
		const slot = { addChild: vi.fn() };
		const applyFullscreen = vi.fn();
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			options: { forceFullscreen },
			uiServices: { settingsManager: { getQuietStartup: () => true, getFullscreen: () => setting } },
			ui: { addChild: vi.fn(), setFocus: vi.fn(), start: vi.fn() },
			...Object.fromEntries(
				["headerContainer", "mainContainer", "footerSlot", "promptDock"].map((name) => [name, slot]),
			),
			registerSignalHandlers: vi.fn(),
			renderWidgets: vi.fn(),
			renderRecap: vi.fn(),
			getPromptContextContainers: () => [],
			getPromptDockComponents: () => [],
			setupKeyHandlers: vi.fn(),
			setupEditorSubmitHandler: vi.fn(),
			applyFullscreen,
			rebindCurrentSession: vi.fn(async () => {
				throw new Error("display mode is set");
			}),
		}) as InteractiveMode;
		const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		try {
			await expect(context.init()).rejects.toThrow("display mode is set");
		} finally {
			if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
			else Reflect.deleteProperty(process.stdout, "isTTY");
		}
		expect(applyFullscreen.mock.calls).toEqual(expected ? [[true]] : []);
	});
});
