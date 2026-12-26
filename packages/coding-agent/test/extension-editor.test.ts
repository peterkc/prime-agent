import { setKeybindings, stripTerminalSequences, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ExtensionEditorComponent } from "../src/modes/interactive/components/extension-editor.ts";
import type { ExternalEditorResult } from "../src/modes/interactive/external-editor.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

describe("ExtensionEditorComponent hint", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("names the key that submits the editor", () => {
		const keybindings = new KeybindingsManager({ "tui.input.submit": "ctrl+s" });
		setKeybindings(keybindings);
		const onSubmit = vi.fn();
		const component = new ExtensionEditorComponent(
			new TuiMainScreen(new VirtualTerminal()),
			keybindings,
			"Title",
			"text",
			onSubmit,
			() => {},
		);

		const output = stripTerminalSequences(component.render(120).join("\n"));
		expect(output).toContain("ctrl+s submit");

		component.handleInput("\x1b[115;5u"); // ctrl+s (Kitty keyboard protocol)
		expect(onSubmit).toHaveBeenCalledWith("text");
	});

	it.each([
		{ outcome: "complete", result: { status: "complete", content: "edited" }, content: "edited", message: "" },
		{ outcome: "quiet cancel", result: undefined, content: "text", message: "" },
		{
			outcome: "new failure",
			result: { status: "failed", message: "new warning" },
			content: "text",
			message: "new warning",
		},
	] as const)("updates the hosted editor warning and redraws after $outcome", async ({ result, content, message }) => {
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const ui = new TuiMainScreen(new VirtualTerminal());
		const render = vi.spyOn(ui, "requestRender");
		const edit = vi
			.fn<(content: string) => Promise<ExternalEditorResult | undefined>>()
			.mockResolvedValueOnce({ status: "failed", message: "old warning" })
			.mockResolvedValueOnce(result);
		const submit = vi.fn();
		const component = new ExtensionEditorComponent(
			ui,
			keybindings,
			"Title",
			"text",
			submit,
			() => {},
			undefined,
			edit,
		);
		const screen = () => stripTerminalSequences(component.render(120).join("\n"));
		component.handleInput("\x07");
		await Promise.resolve();
		expect(screen()).toContain("old warning");
		render.mockClear();
		component.handleInput("\x07");
		await Promise.resolve();
		expect(screen()).not.toContain("old warning");
		if (message) expect(screen()).toContain(message);
		expect(render).toHaveBeenCalled();
		component.handleInput("\r");
		expect(submit).toHaveBeenCalledWith(content);
	});
});
