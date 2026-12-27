import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getModel, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import type { AutocompleteProvider, Component, Terminal, TUI, WheelScrollLines } from "@earendil-works/pi-tui";
import { Container, getKeybindings, isViewportTUI, ScrollView, setKeybindings, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { beforeEach, describe, expect, it, type TestContext, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { KeybindingsManager, useWindowsKeybindings } from "../src/core/keybindings.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { FullscreenExitOutput, TuiMode } from "../src/core/settings-manager.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	RetryStatusIndicator,
	type StatusIndicator,
	type StatusIndicatorKind,
	WorkingStatusIndicator,
} from "../src/modes/interactive/components/status-indicator.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	InteractiveMode,
} from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import * as managedTools from "../src/utils/tools-manager.ts";

const clipboardMocks = vi.hoisted(() => ({
	copyToClipboard: vi.fn<(text: string) => Promise<void>>(),
	readClipboardFilePaths: vi.fn<() => Promise<string[] | null>>(),
	readClipboardText: vi.fn<() => Promise<string | null>>(),
}));

vi.mock("../src/utils/clipboard.ts", () => clipboardMocks);

class RecordingTerminal extends VirtualTerminal implements Terminal {
	readonly writes: string[] = [];
	startCount = 0;
	stopCount = 0;

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.startCount += 1;
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	override stop(): void {
		this.stopCount += 1;
		super.stop();
	}
}

async function scenarioView(
	ctx: TestContext,
	terminal: Terminal,
	extensionFactories: ExtensionFactory[] = [],
	mode: "hosted" | "plain" = "hosted",
) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-hosted-tui-")));
	const lifetime = new AbortController();
	let binding = new AbortController();
	const detach = () => {
		binding.abort();
		view.setHostedWindowAttached(false);
	};
	const credentials = AuthStorage.inMemory();
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(dir, "models.json") });
	const runtime = await createAgentSessionRuntime(
		async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: dir,
				modelRuntime,
				resourceLoaderOptions: { extensionFactories },
			});
			return {
				...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
				services,
				diagnostics: services.diagnostics,
			};
		},
		{ cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) },
	);
	const view = new InteractiveMode(runtime, {
		terminal,
		hosted:
			mode === "hosted"
				? {
						startExtensions: true,
						signal: lifetime.signal,
						windowSignal: () => (binding.signal.aborted ? undefined : binding.signal),
						moveDialogSignal: () => undefined,
						runDialogSignal: () => lifetime.signal,
						operate: async () => {},
						detach,
						stop: async () => {},
						terminalSettings: () => {},
						queuedInput: () => ({ busy: false, paused: false, count: 0, canRestore: false, user: [] }),
						restoreQueuedInput: () => 0,
						foreground: async () => undefined,
					}
				: undefined,
	});
	ctx.onTestFinished(async () => {
		lifetime.abort();
		view.stop();
		try {
			await runtime.dispose();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	const reattach = () => {
		binding = new AbortController();
		view.setHostedWindowAttached(true);
	};
	return { dir, runtime, view, credentials, detach, reattach };
}

it.for([true, false])(
	"shows the hosted Anthropic billing notice on initial attach only when enabled (%s)",
	async (enabled, ctx) => {
		const terminal = new RecordingTerminal(120, 35);
		const { credentials, runtime, view, detach, reattach } = await scenarioView(ctx, terminal);
		await credentials.modify("anthropic", async () => ({
			type: "oauth",
			access: "fixture-access",
			refresh: "fixture-refresh",
			expires: Date.now() + 60_000,
		}));
		await runtime.session.setModel(getModel("anthropic", "claude-sonnet-4-6")!);
		runtime.session.settingsManager.setWarnings({ anthropicExtraUsage: enabled });
		const auth = vi.spyOn(runtime.session.modelRuntime, "checkAuth");
		const write = terminal.write.bind(terminal);
		async function warningCountAfterPaint(activate: () => void) {
			const repaint = Promise.withResolvers<void>();
			const screen = vi.spyOn(terminal, "write").mockImplementation((data) => {
				write(data);
				if (data.includes("\x1b[2J")) repaint.resolve();
			});
			try {
				activate();
				await repaint.promise;
				return (
					(await terminal.flushAndGetViewport()).join("\n").split("Anthropic subscription auth is active.")
						.length - 1
				);
			} finally {
				screen.mockRestore();
			}
		}
		try {
			await view.init();
			// The warning does not hold init open. Observe the result before asking the active view to repaint.
			const startupCheck = auth.mock.results[0];
			if (startupCheck?.type === "return") await startupCheck.value;
			expect(await warningCountAfterPaint(() => view.setHostedWindowAttached(true))).toBe(enabled ? 1 : 0);
			detach();
			expect(await warningCountAfterPaint(reattach)).toBe(enabled ? 1 : 0);
			expect(auth).toHaveBeenCalledTimes(enabled ? 1 : 0);
		} finally {
			auth.mockRestore();
		}
	},
);

it("finishes hosted startup with fd held and enables file completion when it arrives", async (ctx) => {
	const terminal = new RecordingTerminal();
	const fd = Promise.withResolvers<string | undefined>();
	const restored = Promise.withResolvers<AutocompleteProvider>();
	let initial: AutocompleteProvider | undefined;
	let readyForFd = false;
	const { dir, view } = await scenarioView(ctx, terminal, [
		(pi) => {
			pi.on("session_start", (_event, context) =>
				context.ui.addAutocompleteProvider((provider) => {
					if (readyForFd) restored.resolve(provider);
					else initial = provider;
					return provider;
				}),
			);
		},
	]);
	const tool = vi
		.spyOn(managedTools, "ensureTool")
		.mockImplementation((name) => (name === "fd" ? fd.promise : Promise.resolve(undefined)));
	try {
		await view.init();
		const file = join(dir, "fd-fixture");
		writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' 'completion-witness.txt'\n", { mode: 0o700 });
		const query = (provider: AutocompleteProvider) =>
			provider.getSuggestions(["@completion"], 0, 11, { signal: new AbortController().signal });
		await expect(query(initial!)).resolves.toBeNull();
		readyForFd = true;
		fd.resolve(file);
		await expect(query(await restored.promise)).resolves.toMatchObject({
			items: [{ value: "@completion-witness.txt" }],
		});
	} finally {
		fd.resolve(undefined);
		tool.mockRestore();
	}
});

it("reports a hosted managed-tool rejection without rejecting startup", async (ctx) => {
	const terminal = new RecordingTerminal();
	const { view } = await scenarioView(ctx, terminal);
	const requested = new Error("fixture managed tool failed");
	const tool = vi
		.spyOn(managedTools, "ensureTool")
		.mockImplementation((name) => (name === "fd" ? Promise.reject(requested) : Promise.resolve(undefined)));
	try {
		await expect(view.init()).resolves.toBeUndefined();
		await terminal.waitForRender();
		expect(terminal.writes.join("")).toContain(requested.message);
	} finally {
		tool.mockRestore();
	}
});

it("routes a rejected hosted session listener to the active terminal only", async (ctx) => {
	const reported = vi.fn<(error: unknown) => void>();
	const terminal = Object.assign(new RecordingTerminal(), { reportPresentationError: reported });
	const { runtime, view } = await scenarioView(ctx, terminal);
	const listen = vi.spyOn(runtime.session, "subscribe");
	try {
		await view.init();
		const listener = listen.mock.lastCall?.[0];
		expect(listener).toBeDefined();
		const failure = new Error("fixture session UI failed");
		const status = vi.spyOn(terminal, "setProgramStatus").mockImplementationOnce(() => {
			throw failure;
		});
		try {
			await expect(Promise.resolve(listener!({ type: "agent_start" }))).resolves.toBeUndefined();
			expect(reported).toHaveBeenCalledWith(failure);
		} finally {
			status.mockRestore();
		}
	} finally {
		listen.mockRestore();
	}
});

it.for(["plain", "hosted"] as const)("keeps the partial answer above a later failure in %s Pi", async (mode, ctx) => {
	const terminal = new RecordingTerminal(100, 30);
	const { runtime, view } = await scenarioView(ctx, terminal, [], mode);
	const listen = vi.spyOn(runtime.session, "subscribe");
	try {
		await view.init();
		const listener = listen.mock.lastCall?.[0];
		expect(listener).toBeDefined();
		const partial = fauxAssistantMessage("partial answer witness");
		const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "run failure witness" });
		await listener!({ type: "message_start", message: partial });
		await listener!({
			type: "message_update",
			message: partial,
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "partial answer witness",
				partial,
			},
		});
		await listener!({ type: "message_start", message: failure });
		await listener!({ type: "message_end", message: failure });
		await terminal.waitForRender();
		const display = terminal.getViewport().join("\n");
		expect(display).toMatch(/partial answer witness[\s\S]*run failure witness/);
	} finally {
		listen.mockRestore();
	}
});

it("logs a failed hosted session event after detach without closing a window", async (ctx) => {
	const reported = vi.fn<(error: unknown) => void>();
	const terminal = Object.assign(new RecordingTerminal(), { reportPresentationError: reported });
	const { runtime, view, detach } = await scenarioView(ctx, terminal);
	const listen = vi.spyOn(runtime.session, "subscribe");
	const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await view.init();
		detach();
		const listener = listen.mock.lastCall?.[0];
		expect(listener).toBeDefined();
		const failure = new Error("fixture detached session UI failed");
		const status = vi.spyOn(terminal, "setProgramStatus").mockImplementationOnce(() => {
			throw failure;
		});
		try {
			await expect(Promise.resolve(listener!({ type: "agent_start" }))).resolves.toBeUndefined();
			expect(stderr.mock.calls.flat().map(String).join("\n")).toContain(failure.message);
			expect(reported).not.toHaveBeenCalled();
		} finally {
			status.mockRestore();
		}
	} finally {
		stderr.mockRestore();
		listen.mockRestore();
	}
});

it("shows a plain editor error when the queue-restore shortcut cannot put back a draft", async (ctx) => {
	const terminal = new RecordingTerminal(110, 28);
	let ui: TUI | undefined;
	const { runtime, view } = await scenarioView(
		ctx,
		terminal,
		[
			(pi) => {
				pi.on("session_start", (_event, context) => {
					context.ui.setEditorComponent((tui, theme, keybindings) => {
						ui = tui;
						return new (class extends CustomEditor {
							override setText(text: string) {
								if (text.includes("queued follow-up")) throw new Error("fixture editor refused the draft");
								super.setText(text);
							}
						})(tui, theme, keybindings);
					});
				});
			},
		],
		"plain",
	);
	await view.init();
	await runtime.session.followUp("queued follow-up");
	expect(runtime.session.getFollowUpMessages()).toEqual(["queued follow-up"]);
	const shortcut = useWindowsKeybindings() ? "\x1b[113;3u" : "\x1b[1;3A";
	expect(() => terminal.sendInput(shortcut)).not.toThrow();
	expect(ui).toBeDefined();
	ui!.renderNow();
	expect((await terminal.flushAndGetViewport()).join("\n")).toContain(
		"Could not restore queued messages: fixture editor refused the draft",
	);
});

it("fills the finished plain tool row after a notice change rebuilds the chat during a parallel batch", async (ctx) => {
	const terminal = new RecordingTerminal(110, 36);
	const finished = Promise.withResolvers<void>();
	const running = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let ui: TUI | undefined;
	const { runtime, view, credentials } = await scenarioView(
		ctx,
		terminal,
		[
			(pi) => {
				pi.on("session_start", (_event, context) => {
					context.ui.setWidget("batch", (tui) => {
						ui = tui;
						return { render: () => [], invalidate() {} };
					});
				});
				pi.registerTool({
					name: "fast_witness",
					label: "Finished tool",
					description: "Finish before the notice changes",
					parameters: Type.Object({}),
					async execute() {
						return { content: [{ type: "text", text: "first tool result" }], details: undefined };
					},
				});
				pi.registerTool({
					name: "slow_witness",
					label: "Running tool",
					description: "Wait until the notice changes",
					parameters: Type.Object({}),
					async execute() {
						running.resolve();
						await release.promise;
						return { content: [{ type: "text", text: "second tool result" }], details: undefined };
					},
				});
			},
		],
		"plain",
	);
	const faux = registerFauxProvider();
	try {
		const model = faux.getModel();
		await credentials.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
		runtime.session.modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			models: [model],
		});
		await runtime.session.setModel(model);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("fast_witness", {}), fauxToolCall("slow_witness", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("parallel batch done"),
		]);
		await view.init();
		async function display() {
			expect(ui).toBeDefined();
			ui!.renderNow();
			return (await terminal.flushAndGetViewport()).join("\n");
		}
		const unsubscribe = runtime.session.subscribe((event) => {
			if (event.type === "tool_execution_end" && event.toolName === "fast_witness") finished.resolve();
		});
		const turn = runtime.session.prompt("run the parallel batch");
		try {
			await Promise.race([
				Promise.all([finished.promise, running.promise]),
				turn.then(() => {
					throw new Error("The turn ended before the parallel batch was held");
				}),
			]);
			expect(await display()).toContain("first tool result");
			const before = runtime.session.settingsManager.getNotices().cacheMisses;
			terminal.sendInput("/settings");
			terminal.sendInput("\r");
			terminal.sendInput("Notices");
			terminal.sendInput("\r");
			expect(await display()).toContain("Cache misses");
			terminal.sendInput("\r");
			expect(runtime.session.settingsManager.getNotices().cacheMisses).toBe(!before);
			terminal.sendInput("\x1b");
			terminal.sendInput("\x1b");
			const rebuilt = await display();
			expect(rebuilt).not.toContain("first tool result");
			expect(rebuilt).not.toContain("second tool result");
		} finally {
			release.resolve();
			try {
				await turn;
			} finally {
				unsubscribe();
			}
		}
		const settled = await display();
		expect(settled).toMatch(/first tool result[\s\S]*second tool result[\s\S]*parallel batch done/);
	} finally {
		faux.unregister();
	}
});

it("emits plain startup extension events once and in order", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-tui-start-")));
	const events: string[] = [];
	const terminal = new RecordingTerminal();
	try {
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: join(dir, "models.json"),
		});
		const runtime = await createAgentSessionRuntime(
			async ({ cwd, sessionManager, sessionStartEvent }) => {
				const services = await createAgentSessionServices({
					cwd,
					agentDir: dir,
					modelRuntime,
					resourceLoaderOptions: {
						extensionFactories: [
							(pi) => {
								pi.on("session_start", (event, ctx) => {
									events.push(`${event.reason}:${ctx.hasUI}`);
									ctx.ui.setWidget("test", ["startup widget"]);
								});
								pi.on("resources_discover", (event, ctx) => {
									events.push(`resources:${event.reason}:${ctx.hasUI}`);
								});
							},
						],
					},
				});
				return {
					...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{ cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) },
		);
		const view = new InteractiveMode(runtime, { terminal });
		try {
			await view.init();
			await view.init();
			expect(events).toEqual(["startup:true", "resources:startup:true"]);
			expect(terminal.writes.join("")).toContain("startup widget");
		} finally {
			view.stop();
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("does not query terminal colors when an injected terminal is detached", async () => {
	const terminal = Object.assign(new RecordingTerminal(), { isAvailable: false });
	const ui = createInteractiveTui({ tuiMode: "regular", showHardwareCursor: false, logDirectory: "/tmp", terminal });
	const pending = ui.queryTerminalColors({ timeoutMs: 100 });
	expect(terminal.writes).toEqual([]);
	await expect(pending).resolves.toEqual({});
});

describe("createInteractiveTui", () => {
	it("selects the alternate-screen renderer only when requested", async () => {
		const mainTerminal = new RecordingTerminal();
		const mainTui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: mainTerminal,
		});
		expect(mainTui.mode).toBe("regular");
		expect(isViewportTUI(mainTui)).toBe(false);
		mainTui.start();
		await mainTerminal.waitForRender();
		expect(mainTerminal.writes.some((write) => write.includes("\x1b[?1049h"))).toBe(false);
		mainTui.stop();

		const altTerminal = new RecordingTerminal();
		const altTui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: altTerminal,
		});
		expect(altTui.mode).toBe("fullscreen");
		expect(isViewportTUI(altTui)).toBe(true);
		altTui.start();
		await altTerminal.waitForRender();
		expect(altTerminal.writes.some((write) => write.includes("\x1b[?1049h"))).toBe(true);
		altTui.stop();
	});

	it("shows the configured jump-to-bottom shortcut while scrolled up", async () => {
		initTheme("dark");
		const previousKeybindings = getKeybindings();
		setKeybindings(new KeybindingsManager({ "tui.altScreen.bottom": "ctrl+j" }));
		const terminal = new RecordingTerminal(50, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		ui.setLayoutRoot(
			new ScrollView(new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0), {
				follow: "end",
				primary: true,
			}),
		);
		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<64;1;1M");
			await terminal.waitForRender();
			expect(terminal.getViewport()[3]).toContain("↓ Jump to latest message · Ctrl+J");
		} finally {
			ui.stop();
			setKeybindings(previousKeybindings);
		}
	});

	it("replaces the renderer and restores the previous screen for resume-hint exits", async () => {
		const terminal = new RecordingTerminal(40, 8);
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		let stableUi: TUI;
		const invalidatedModes: TuiMode[] = [];
		const component: Component & { focused: boolean } = {
			focused: false,
			render: () => ["content"],
			invalidate: () => invalidatedModes.push(stableUi.mode),
		};
		renderer.addChild(component);
		renderer.setFocus(component);

		type SwitchContext = {
			runtimeHost: {
				session: {
					settingsManager: {
						getFullscreenCopyOnSelect: () => boolean;
						getFullscreenWheelScrollLines: () => WheelScrollLines;
					};
				};
			};
			renderer: ReturnType<typeof createInteractiveTui>;
			ui: TUI;
			fullscreenLayoutRoot: Component;
			options: { tuiMode?: TuiMode };
			themeController: { rebindTui: () => void };
			extensionTerminalInputSubscriptions: Set<never>;
		};
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			runtimeHost: {
				session: {
					settingsManager: { getFullscreenCopyOnSelect: () => true, getFullscreenWheelScrollLines: () => "auto" },
				},
			},
			renderer,
			ui: undefined as unknown as TUI,
			fullscreenLayoutRoot: component,
			options: { tuiMode: "regular" as TuiMode },
			themeController: { rebindTui: () => {} },
			extensionTerminalInputSubscriptions: new Set<never>(),
		}) as SwitchContext;
		stableUi = createInteractiveTuiReference(() => context.renderer);
		context.ui = stableUi;
		const { stopInteractiveTui, switchTuiMode } = InteractiveMode.prototype as unknown as {
			stopInteractiveTui(this: SwitchContext, fullscreenExitOutput: FullscreenExitOutput): void;
			switchTuiMode(this: SwitchContext, mode: TuiMode, restoreProgress?: boolean): boolean;
		};

		renderer.start();
		await terminal.waitForRender();
		expect(switchTuiMode.call(context, "fullscreen", false)).toBe(true);
		await terminal.waitForRender();

		expect(stableUi.mode).toBe("fullscreen");
		expect(context.renderer.children).toEqual([component]);
		expect(context.renderer.getFocusedComponent()).toBe(component);
		expect(component.focused).toBe(true);
		expect(invalidatedModes).toEqual(["fullscreen"]);
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 1]);

		stopInteractiveTui.call(context, "resume-hint");

		expect(stableUi.mode).toBe("fullscreen");
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 2]);
	});
});

describe("InteractiveMode right-click paste", () => {
	it("feeds clipboard text to the focused component as a bracketed paste", async () => {
		clipboardMocks.readClipboardText.mockResolvedValue("clipboard text");
		const handleInput = vi.fn<(data: string) => void>();
		const target = { render: () => [], invalidate: () => {}, handleInput } satisfies Component;
		const requestRender = vi.fn();
		const context = {
			renderer: { getFocusedComponent: () => target },
			ui: { requestRender },
		};
		const prototype = InteractiveMode.prototype as unknown as {
			handleRightClickPaste(this: typeof context): Promise<void>;
		};

		await prototype.handleRightClickPaste.call(context);

		expect(handleInput).toHaveBeenCalledWith("\x1b[200~clipboard text\x1b[201~");
		expect(requestRender).toHaveBeenCalledOnce();
	});
});

type CopyCommandContext = {
	session: { getLastAssistantText: () => string | undefined };
	ui: ReturnType<typeof createInteractiveTui>;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
};

type CopyCommandOptions = { flashConfirmation?: boolean; preferSelection?: boolean };

type CopyCommandPrototype = {
	handleCopyCommand(this: CopyCommandContext, options?: CopyCommandOptions): Promise<void>;
};

const copyCommandPrototype = InteractiveMode.prototype as unknown as CopyCommandPrototype;

describe("InteractiveMode copy confirmation", () => {
	beforeEach(() => {
		clipboardMocks.copyToClipboard.mockReset();
		clipboardMocks.copyToClipboard.mockResolvedValue(undefined);
	});

	it("copies an active fullscreen selection when copy-on-select is disabled", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			fullscreenCopyOnSelect: false,
		});
		const getLastAssistantText = vi.fn(() => "assistant response");
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText },
			ui,
			showStatus,
			showError,
		};
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));

		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender();
			clipboardMocks.copyToClipboard.mockClear();

			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender();

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledOnce();
			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("alpha\nbeta");
			expect(getLastAssistantText).not.toHaveBeenCalled();
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("Copied!"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("copies the last assistant message with an active fullscreen selection when copy-on-select is enabled", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const getLastAssistantText = vi.fn(() => "assistant response");
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText },
			ui,
			showStatus,
			showError,
		};
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));

		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender();
			clipboardMocks.copyToClipboard.mockClear();

			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender();

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledOnce();
			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("assistant response");
			expect(getLastAssistantText).toHaveBeenCalledOnce();
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("Copied!"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("flashes Copied! for the copy shortcut in fullscreen mode", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText: () => "assistant response" },
			ui,
			showStatus,
			showError,
		};

		ui.start();
		try {
			await terminal.waitForRender();
			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender();

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("assistant response");
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("Copied!"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("keeps the status-line confirmation for the copy shortcut in regular mode", async () => {
		const ui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: new RecordingTerminal(),
		});
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText: () => "assistant response" },
			ui,
			showStatus,
			showError,
		};

		await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });

		expect(showStatus).toHaveBeenCalledWith("Copied last agent message to clipboard");
		expect(showError).not.toHaveBeenCalled();
	});
});

type RenderSessionEntriesContext = {
	renderer: ReturnType<typeof createInteractiveTui>;
	renderSessionItems: (items: unknown[]) => void;
};

describe("InteractiveMode transcript rebuild", () => {
	it("drops the fullscreen selection when session entries are re-rendered", async () => {
		// Regression test for #9311: selection coordinates survived session switches.
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			fullscreenCopyOnSelect: false,
		});
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		const context: RenderSessionEntriesContext = { renderer: ui, renderSessionItems: vi.fn() };
		const { renderSessionEntries } = InteractiveMode.prototype as unknown as {
			renderSessionEntries(this: RenderSessionEntriesContext, entries: unknown[]): void;
		};

		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender();
			expect(ui.hasActiveSelection()).toBe(true);

			renderSessionEntries.call(context, []);

			expect(ui.hasActiveSelection()).toBe(false);
		} finally {
			ui.stop();
		}
	});
});

type StatusEditor = {
	embedWorkingStatus: boolean;
	setWorkingStatusIndicator: (indicator: StatusIndicator | undefined) => void;
};

type ClearStatusContext = {
	activeStatusIndicator: { kind: StatusIndicatorKind; dispose: () => void } | undefined;
	activeWorkingIndicatorEmbedded: boolean;
	statusContainer: Container;
	defaultEditor: StatusEditor;
	editor: Partial<StatusEditor>;
	options: { tuiMode?: TuiMode };
	ui: { getClearOnShrink: () => boolean };
	idleStatus: Component;
	setEditorWorkingStatusIndicator(indicator: StatusIndicator | undefined): boolean;
};

type InteractiveModePrototype = {
	showStatusIndicator(this: ClearStatusContext, indicator: StatusIndicator): void;
	clearStatusIndicator(this: ClearStatusContext, kind?: StatusIndicatorKind): void;
	setEditorWorkingStatusIndicator(this: ClearStatusContext, indicator: StatusIndicator | undefined): boolean;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

describe("clear-on-shrink status spacing", () => {
	it.each([true, false])("routes every status through the editor opt-in (%s)", (embedWorkingStatus) => {
		initTheme("dark");
		const tui = { requestRender: vi.fn() } as unknown as TUI;
		const editor: StatusEditor = { embedWorkingStatus, setWorkingStatusIndicator: vi.fn() };
		const context: ClearStatusContext = {
			activeStatusIndicator: undefined,
			activeWorkingIndicatorEmbedded: false,
			statusContainer: new Container(),
			defaultEditor: { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() },
			editor,
			options: { tuiMode: "regular" },
			ui: { getClearOnShrink: () => true },
			idleStatus: new Text("", 0, 0),
			setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
		};
		const indicators = [
			new WorkingStatusIndicator(tui, "Working"),
			new CompactionStatusIndicator(tui, "manual"),
			new CompactionStatusIndicator(tui, "threshold"),
			new CompactionStatusIndicator(tui, "overflow"),
			new BranchSummaryStatusIndicator(tui),
			new RetryStatusIndicator(tui, 1, 3, 1000),
		];
		try {
			for (const indicator of indicators) {
				interactiveModePrototype.showStatusIndicator.call(context, indicator);
				expect(context.activeStatusIndicator).toBe(indicator);
				expect(context.activeWorkingIndicatorEmbedded).toBe(embedWorkingStatus);
				if (embedWorkingStatus) {
					expect(editor.setWorkingStatusIndicator).toHaveBeenLastCalledWith(indicator);
					expect(context.statusContainer.children).toHaveLength(0);
				} else {
					expect(context.statusContainer.children).toEqual([indicator]);
				}
			}
		} finally {
			for (const indicator of indicators) indicator.dispose();
		}
	});

	it.each<StatusIndicatorKind>(["working", "compaction", "branchSummary", "retry"])(
		"does not reserve separate status height for an embedded %s indicator",
		(kind) => {
			const dispose = vi.fn();
			const editor: StatusEditor = { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() };
			const context: ClearStatusContext = {
				activeStatusIndicator: { kind, dispose },
				activeWorkingIndicatorEmbedded: true,
				statusContainer: new Container(),
				defaultEditor: editor,
				editor,
				options: { tuiMode: "regular" },
				ui: { getClearOnShrink: () => true },
				idleStatus: new Text("", 0, 0),
				setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
			};

			interactiveModePrototype.clearStatusIndicator.call(context);

			expect(dispose).toHaveBeenCalledOnce();
			expect(editor.setWorkingStatusIndicator).toHaveBeenCalledWith(undefined);
			expect(context.statusContainer.children).toHaveLength(0);
		},
	);

	it("uses the standalone row for a custom editor that has not opted in", () => {
		for (const [tuiMode, expectedChildren] of [
			["regular", 1],
			["fullscreen", 0],
		] as const) {
			const defaultEditor: StatusEditor = { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() };
			const customEditor = { embedWorkingStatus: false, setWorkingStatusIndicator: vi.fn() };
			const context: ClearStatusContext = {
				activeStatusIndicator: { kind: "working", dispose: vi.fn() },
				activeWorkingIndicatorEmbedded: false,
				statusContainer: new Container(),
				defaultEditor,
				editor: customEditor,
				options: { tuiMode },
				ui: { getClearOnShrink: () => true },
				idleStatus: new Text("", 0, 0),
				setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
			};

			interactiveModePrototype.clearStatusIndicator.call(context);

			expect(defaultEditor.setWorkingStatusIndicator).toHaveBeenCalledWith(undefined);
			expect(customEditor.setWorkingStatusIndicator).not.toHaveBeenCalled();
			expect(context.statusContainer.children).toHaveLength(expectedChildren);
		}
	});
});
