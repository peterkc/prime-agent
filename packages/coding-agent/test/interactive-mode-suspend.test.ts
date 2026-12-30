import { ProcessTerminal, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, test, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { ExtensionEditorComponent } from "../src/modes/interactive/components/extension-editor.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

type FakeUi = {
	releaseNative: () => Promise<void>;
	start: () => void;
	stop: () => void;
	requestRender: (force?: boolean) => void;
	terminal: { drainInput: () => Promise<void> };
};

type HandleCtrlZThis = {
	ui: FakeUi;
	fullscreenEnabled: boolean;
	applyFullscreen: (enabled: boolean) => void;
	showStatus: (message: string) => void;
	runStatus?: { state: string };
	reportProgramStatus?: (resend: boolean) => void;
};

type ProcessSignalHandler = () => void;

type InteractiveModePrototypeWithHandleCtrlZ = {
	handleCtrlZ(this: HandleCtrlZThis): Promise<void>;
};

function callHandleCtrlZ(context: HandleCtrlZThis): Promise<void> {
	return (interactiveModePrototype as InteractiveModePrototypeWithHandleCtrlZ).handleCtrlZ.call(context);
}

const interactiveModePrototype = InteractiveMode.prototype as unknown;

describe("InteractiveMode.handleCtrlZ", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	test("shows a status message and skips suspend on Windows", async () => {
		const ui: FakeUi = {
			releaseNative: vi.fn().mockResolvedValue(undefined),
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
			terminal: { drainInput: vi.fn(async () => undefined) },
		};
		const showStatus = vi.fn();
		const context: HandleCtrlZThis = { ui, showStatus, fullscreenEnabled: false, applyFullscreen: vi.fn() };
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", {
			configurable: true,
			value: "win32",
		});
		const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
		const processOnSpy = vi.spyOn(process, "on");
		const processOnceSpy = vi.spyOn(process, "once");
		const processKillSpy = vi.spyOn(process, "kill");

		try {
			await callHandleCtrlZ(context);
		} finally {
			if (platformDescriptor) {
				Object.defineProperty(process, "platform", platformDescriptor);
			}
		}

		expect(showStatus).toHaveBeenCalledWith("Suspend to background is not supported on Windows");
		expect(ui.stop).not.toHaveBeenCalled();
		expect(setIntervalSpy).not.toHaveBeenCalled();
		expect(processOnSpy).not.toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processOnceSpy).not.toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(processKillSpy).not.toHaveBeenCalled();
	});

	it.each(["SIGCONT first", "no SIGCONT", "late SIGCONT"])("restores TUI: %s (FR-015)", async (order) => {
		vi.useFakeTimers();
		const ui: FakeUi = {
			releaseNative: vi.fn(async () => {
				await Promise.resolve();
				if (order === "SIGCONT first") sigcontHandler?.();
				expect(ui.stop).not.toHaveBeenCalled();
			}),
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
			terminal: { drainInput: vi.fn(async () => undefined) },
		};
		const context: HandleCtrlZThis = { ui, fullscreenEnabled: true, applyFullscreen: vi.fn(), showStatus: vi.fn() };
		Object.assign(context, { runStatus: { state: "working" }, reportProgramStatus: vi.fn() });

		let sigintHandler: ProcessSignalHandler | undefined;
		let sigcontHandler: ProcessSignalHandler | undefined;

		const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
		const processOnSpy = vi.spyOn(process, "on").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGINT") {
				sigintHandler = listener;
			}
			return process;
		}) as typeof process.on);
		const processOnceSpy = vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGCONT") {
				sigcontHandler = listener;
			}
			return process;
		}) as typeof process.once);
		const removeListenerSpy = vi
			.spyOn(process, "removeListener")
			.mockImplementation(((_event: string, _listener: () => void) => process) as typeof process.removeListener);
		const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

		await callHandleCtrlZ(context);
		const keepAliveHandle = setIntervalSpy.mock.results[0].value;

		expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 2 ** 30);
		expect(processOnSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processOnceSpy).toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(ui.stop).toHaveBeenCalledTimes(1);
		expect(ui.releaseNative).toHaveBeenCalledTimes(1);
		expect(processKillSpy).toHaveBeenCalledWith(0, "SIGTSTP");
		expect(sigintHandler).toBeDefined();
		expect(sigcontHandler).toBeDefined();

		if (order === "SIGCONT first") sigcontHandler!();
		vi.advanceTimersByTime(250);
		if (order !== "SIGCONT first") {
			expect(removeListenerSpy).toHaveBeenCalledWith("SIGCONT", sigcontHandler);
			expect(context.showStatus).toHaveBeenCalledExactlyOnceWith(
				"Suspend needs a shell with job control; Prime kept running",
			);
		}
		if (order === "late SIGCONT") sigcontHandler!();
		if (order === "SIGCONT first") expect(context.showStatus).not.toHaveBeenCalled();

		expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGINT", sigintHandler);
		expect(ui.start).toHaveBeenCalledTimes(1);
		expect(vi.mocked(ui.start)).toHaveBeenCalledAfter(vi.mocked(ui.stop));
		expect(ui.requestRender).toHaveBeenCalledExactlyOnceWith(true);
		expect(context.applyFullscreen).toHaveBeenCalledExactlyOnceWith(true);
		expect(context.reportProgramStatus).toHaveBeenCalledExactlyOnceWith(true);
	});

	test("cleans up the temporary handlers if suspension fails", async () => {
		const ui: FakeUi = {
			releaseNative: vi.fn().mockResolvedValue(undefined),
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
			terminal: { drainInput: vi.fn(async () => undefined) },
		};
		const context: HandleCtrlZThis = { ui, fullscreenEnabled: false, applyFullscreen: vi.fn(), showStatus: vi.fn() };
		const keepAliveHandle = setTimeout(() => undefined, 0);
		clearTimeout(keepAliveHandle);
		const suspendError = new Error("suspend failed");

		const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(keepAliveHandle);
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
		vi.spyOn(process, "on").mockImplementation(
			((_event: string, _listener: () => void) => process) as typeof process.on,
		);
		const removeListenerSpy = vi
			.spyOn(process, "removeListener")
			.mockImplementation(((_event: string, _listener: () => void) => process) as typeof process.removeListener);
		vi.spyOn(process, "once").mockImplementation(
			((_event: string, _listener: () => void) => process) as typeof process.once,
		);
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw suspendError;
		});

		await expect(callHandleCtrlZ(context)).rejects.toThrow(suspendError);
		expect(ui.stop).toHaveBeenCalledTimes(1);
		expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(ui.start).not.toHaveBeenCalled();
		expect(ui.requestRender).not.toHaveBeenCalled();
	});
});

describe("late terminal reply (#292)", () => {
	let terminal: ProcessTerminal | undefined;
	beforeAll(() => initTheme("dark"));
	afterEach(async () => {
		// After a failed assertion, let the handover end and remove its handlers while output is still mocked.
		await vi.advanceTimersByTimeAsync(1250);
		terminal?.stop();
		terminal = undefined;
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	test.each(["suspend", "prompt editor", "dialog editor"])(
		"keeps the terminal until the reply is read: %s",
		async (path) => {
			vi.useFakeTimers();
			vi.stubEnv("PI_TUI_NATIVE", "0");
			vi.stubEnv("VISUAL", "true");
			vi.spyOn(process, "kill").mockImplementation(() => true);
			vi.spyOn(process.stdout, "write").mockImplementation(() => true);
			for (const method of ["resume", "pause", "setEncoding"] as const) {
				vi.spyOn(process.stdin, method).mockImplementation(() => process.stdin);
			}
			const started = new ProcessTerminal();
			terminal = started;
			const typed: string[] = [];
			started.start(
				(data) => typed.push(data),
				() => {},
			);
			const stop = vi.fn(() => started.stop());
			const ui = {
				terminal: started,
				stop,
				start: vi.fn(),
				requestRender: vi.fn(),
				releaseNative: vi.fn(async () => undefined),
			};
			const mode = Object.assign(Object.create(InteractiveMode.prototype), {
				ui,
				editor: { getText: () => "", setText: vi.fn() },
				fullscreenEnabled: false,
				showStatus: vi.fn(),
				runStatus: { state: "idle" },
				openDialogs: [],
			});

			let done: Promise<void>;
			if (path === "suspend") done = mode.handleCtrlZ();
			else if (path === "prompt editor") done = mode.openExternalEditor();
			else {
				const dialog = new ExtensionEditorComponent(
					ui as unknown as TUI,
					new KeybindingsManager(),
					"Title",
					"",
					vi.fn(),
					vi.fn(),
				);
				done = (dialog as unknown as { openExternalEditor(): Promise<void> }).openExternalEditor();
			}
			await vi.advanceTimersByTimeAsync(200);
			expect(stop).not.toHaveBeenCalled();

			process.stdin.emit("data", "\x1b[?0u");
			await vi.advanceTimersByTimeAsync(50);
			await done;
			expect(stop).toHaveBeenCalledOnce();
			expect(typed).toEqual([]);
			// Lets the suspend path see that no shell stopped it, so it removes its handlers.
			await vi.advanceTimersByTimeAsync(250);
			expect(ui.start).toHaveBeenCalledOnce();
		},
	);
});
