import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type Component, Container, Spacer, setKeybindings, Text } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../../core/keybindings.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { flushStdout } from "../../utils/flush-stdout.ts";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "../rpc/rpc-types.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { CustomEditor } from "./components/custom-editor.ts";
import { ExtensionEditorComponent } from "./components/extension-editor.ts";
import { ExtensionInputComponent } from "./components/extension-input.ts";
import { ExtensionSelectorComponent } from "./components/extension-selector.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { getEditorTheme, stopThemeWatcher } from "./theme/theme.ts";
import { InteractiveThemeController } from "./theme/theme-controller.ts";
import { createInteractiveTui } from "./tui-renderer.ts";

type Message = AssistantMessage | { readonly role: "user" | "notice"; readonly text: string };
interface WindowDialog {
	readonly request: Extract<RpcExtensionUIRequest, { method: "select" | "confirm" | "input" | "editor" }>;
	readonly respond: (response: RpcExtensionUIResponse) => void;
}
interface WindowOptions {
	readonly agentDir: string;
	readonly submit: (text: string) => void;
	readonly abort: () => void;
	readonly close: () => void;
}

/** Fork-internal data-only presentation. Session custody and transport belong to Prime. */
export function createAttachedWindow(options: WindowOptions) {
	const settings = SettingsManager.create(process.cwd(), options.agentDir, { projectTrusted: false });
	const keys = KeybindingsManager.create(options.agentDir);
	setKeybindings(keys);
	const ui = createInteractiveTui({
		tuiMode: "regular",
		showHardwareCursor: settings.getShowHardwareCursor(),
		logDirectory: options.agentDir,
	});
	const title = new Text("", 1, 0);
	const chat = new Container();
	const status = new Text("", 1, 0);
	const themeController = new InteractiveThemeController(ui, {
		getSettingsManager: () => settings,
		showError: (text) => message({ role: "notice", text }),
		onChanged: () => ui.requestRender(),
	});
	const editor = new CustomEditor(ui, getEditorTheme(), keys);
	const input = new Container();
	let disposeDialog: (() => void) | undefined;
	let streaming: AssistantMessageComponent | undefined;
	ui.addChild(title);
	ui.addChild(chat);
	ui.addChild(status);
	input.addChild(editor);
	ui.addChild(input);
	ui.setFocus(editor);
	editor.onSubmit = (input) => {
		const text = input.trim();
		if (!text) return;
		if (text === "/quit") options.close();
		else {
			editor.addToHistory(text);
			options.submit(text);
		}
	};
	editor.onCtrlD = options.close;
	editor.onEscape = options.abort;
	editor.onAction("app.clear", () => editor.setText(""));

	function message(item: Message) {
		if (item.role === "assistant") {
			if (streaming) streaming.updateContent(item, false);
			else chat.addChild(new AssistantMessageComponent(item));
			streaming = undefined;
		} else if (item.text) {
			chat.addChild(new Spacer(1));
			chat.addChild(item.role === "user" ? new UserMessageComponent(item.text) : new Text(item.text, 1, 0));
		}
		ui.requestRender();
	}

	function assistant(item: AssistantMessage) {
		if (!streaming) {
			streaming = new AssistantMessageComponent();
			chat.addChild(streaming);
		}
		streaming.updateContent(item, true);
		ui.requestRender();
	}

	function showDialog(dialog?: WindowDialog) {
		disposeDialog?.();
		disposeDialog = undefined;
		input.clear();
		let component: Component = editor;
		if (dialog) {
			const { request, respond } = dialog;
			const reply = { type: "extension_ui_response", id: request.id } as const;
			const cancel = () => respond({ ...reply, cancelled: true });
			const submitValue = (value: string) => respond({ ...reply, value });
			switch (request.method) {
				case "select":
				case "confirm": {
					const selector =
						request.method === "select"
							? new ExtensionSelectorComponent(request.title, request.options, submitValue, cancel)
							: new ExtensionSelectorComponent(
									`${request.title}\n${request.message}`,
									["Yes", "No"],
									(value) => respond({ ...reply, confirmed: value === "Yes" }),
									cancel,
								);
					component = selector;
					disposeDialog = () => selector.dispose();
					break;
				}
				case "input": {
					const field = new ExtensionInputComponent(request.title, request.placeholder, submitValue, cancel);
					component = field;
					disposeDialog = () => field.dispose();
					break;
				}
				case "editor":
					component = new ExtensionEditorComponent(ui, keys, request.title, request.prefill, submitValue, cancel);
					break;
			}
		}
		input.addChild(component);
		ui.setFocus(component);
		ui.requestRender();
	}

	return {
		showDialog,
		start() {
			ui.start();
			themeController.applyFromSettings();
		},
		message,
		assistant,
		clearHistory() {
			streaming = undefined;
			chat.clear();
		},
		restoreDraft(text: string) {
			if (!editor.getText()) editor.setText(text);
			ui.requestRender();
		},
		showSession(sessionId: string, name: string | undefined) {
			title.setText(`Attached to ${name ?? sessionId}  ·  /quit to detach`);
			ui.requestRender();
		},
		notice(text: string) {
			status.setText(text);
			ui.requestRender();
		},
		async stop() {
			disposeDialog?.();
			themeController.dispose();
			ui.setFocus(null);
			ui.stop();
			await themeController.waitForTerminalColors();
			stopThemeWatcher();
			await flushStdout();
		},
	};
}
