import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container, Spacer, setKeybindings, Text } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../../core/keybindings.ts";
import { flushStdout } from "../../utils/flush-stdout.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { CustomEditor } from "./components/custom-editor.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { getEditorTheme, initTheme } from "./theme/theme.ts";
import { createInteractiveTui } from "./tui-renderer.ts";

type Message = AssistantMessage | { readonly role: "user" | "notice"; readonly text: string };
interface WindowOptions {
	readonly agentDir: string;
	readonly submit: (text: string) => void;
	readonly abort: () => void;
	readonly close: () => void;
}

/** Fork-internal data-only presentation. Session custody and transport belong to Prime. */
export function createAttachedWindow(options: WindowOptions) {
	initTheme();
	const keys = KeybindingsManager.create(options.agentDir);
	setKeybindings(keys);
	const ui = createInteractiveTui({ tuiMode: "regular", showHardwareCursor: false, logDirectory: options.agentDir });
	const title = new Text("", 1, 0);
	const chat = new Container();
	const status = new Text("", 1, 0);
	const editor = new CustomEditor(ui, getEditorTheme(), keys);
	let streaming: AssistantMessageComponent | undefined;
	ui.addChild(title);
	ui.addChild(chat);
	ui.addChild(status);
	ui.addChild(editor);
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

	return {
		start: () => ui.start(),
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
			ui.setFocus(null);
			ui.stop();
			await flushStdout();
		},
	};
}
