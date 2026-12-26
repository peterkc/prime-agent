import { describe, expect, it, vi } from "vitest";
import { InteractiveMode, type InteractiveModeOptions } from "../src/modes/interactive/interactive-mode.ts";

type SubmitContext = {
	readonly options: InteractiveModeOptions;
	defaultEditor: { onSubmit?: (text: string) => void };
	editor: {
		addToHistory?: (text: string) => void;
		setText: (text: string) => void;
	};
	session: {
		isCompacting: boolean;
		isStreaming: boolean;
		isBashRunning: boolean;
		prompt: (text: string, options?: unknown) => Promise<void>;
	};
	flushPendingBashComponents: () => void;
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[];
};

type InputContext = {
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[];
};

type StartupSubmitContext = {
	editor: { setText: (text: string) => void };
	showStatus: (message: string) => void;
};

type InteractiveModePrivate = {
	handleStartupSubmit(this: StartupSubmitContext, text: string): void;
	setupEditorSubmitHandler(this: SubmitContext): void;
	getUserInput(this: InputContext): Promise<string>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrivate;

function createSubmitContext(): SubmitContext {
	return {
		options: {},
		defaultEditor: {},
		editor: {
			addToHistory: vi.fn(),
			setText: vi.fn(),
		},
		session: {
			isCompacting: false,
			isStreaming: false,
			isBashRunning: false,
			prompt: vi.fn(async () => {}),
		},
		flushPendingBashComponents: vi.fn(),
		pendingUserInputs: [],
	};
}

describe("InteractiveMode startup input", () => {
	it("restores a prompt submitted while managed-tool setup is running", () => {
		const context: StartupSubmitContext = {
			editor: { setText: vi.fn() },
			showStatus: vi.fn(),
		};

		interactiveModePrototype.handleStartupSubmit.call(context, "early prompt");

		expect(context.editor.setText).toHaveBeenCalledWith("early prompt");
		expect(context.showStatus).toHaveBeenCalledWith("Startup is still in progress");
	});

	it("queues a normal prompt submitted before the input callback is installed", async () => {
		const context = createSubmitContext();
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.(" early prompt ");

		expect(context.pendingUserInputs).toEqual(["early prompt"]);
		expect(context.flushPendingBashComponents).toHaveBeenCalledTimes(1);
		expect(context.editor.addToHistory).toHaveBeenCalledWith("early prompt");
	});

	it.each([
		["/export", "handleExportCommand"],
		["/share", "handleShareCommand"],
		["/copy", "handleCopyCommand"],
	] as const)("does not clear the moved hosted draft when %s finishes", async (command, handler) => {
		const pending = Promise.withResolvers<void>();
		let draft = command as string;
		const context = {
			...createSubmitContext(),
			options: { hosted: {} } as InteractiveModeOptions,
			editor: {
				setText: vi.fn((text: string) => {
					draft = text;
				}),
			},
			[handler]: () => pending.promise,
			showError: vi.fn(),
		};
		interactiveModePrototype.setupEditorSubmitHandler.call(context);
		const submit = context.defaultEditor.onSubmit!(command);
		expect.soft(draft).toBe("");
		draft = "draft accepted from another window";
		pending.resolve();
		await submit;
		expect(draft).toBe("draft accepted from another window");
		expect(context.editor.setText).toHaveBeenCalledExactlyOnceWith("");

		const failure = Promise.withResolvers<void>();
		Object.assign(context, { [handler]: () => failure.promise });
		const failed = context.defaultEditor.onSubmit!(command);
		draft = "draft accepted before failure";
		failure.reject(new Error("command failed"));
		await failed;
		expect(draft).toBe("draft accepted before failure");
		expect(context.showError).toHaveBeenCalledExactlyOnceWith("command failed");
	});

	it("returns queued startup input before installing a new input callback", async () => {
		const context: InputContext = {
			pendingUserInputs: ["queued prompt"],
		};

		await expect(interactiveModePrototype.getUserInput.call(context)).resolves.toBe("queued prompt");
		expect(context.onInputCallback).toBeUndefined();
		expect(context.pendingUserInputs).toEqual([]);
	});
});
