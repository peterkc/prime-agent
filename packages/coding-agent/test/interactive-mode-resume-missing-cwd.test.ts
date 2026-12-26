import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Editor, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import { SessionReplacementRefusedError } from "../src/core/agent-session-runtime.ts";
import { type MissingSessionCwdChoice, MissingSessionCwdError } from "../src/core/session-cwd.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { InteractiveMode, type InteractiveModeOptions } from "../src/modes/interactive/interactive-mode.ts";
import { getEditorTheme } from "../src/modes/interactive/theme/theme.ts";

type SwitchSession = (sessionPath: string, options?: { cwdOverride?: string }) => Promise<{ cancelled: boolean }>;

type ResumeContext = {
	readonly options: InteractiveModeOptions;
	clearStatusIndicator: () => void;
	runtimeHost: { switchSession: SwitchSession };
	sessionManager: SessionManager;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
	showExtensionSelector: (title: string, options: string[]) => Promise<string | undefined>;
	createProjectTrustContext: (cwd: string) => unknown;
	handleFatalRuntimeError: (prefix: string, error: unknown) => Promise<never>;
	promptForMissingSessionCwd: unknown;
	recoverSessionReplacementRefusal: unknown;
	resumeSession: unknown;
	switchToForkedSession: (sourcePath: string, cwd: string) => Promise<{ cancelled: boolean }>;
};

type InteractiveModePrototype = {
	bindCurrentSessionExtensions(this: ResumeContext): Promise<void>;
	getPathCommandArgument(text: string, command: string): string | undefined;
	handleImportCommand(text: string): Promise<void>;
	setupEditorSubmitHandler(this: ResumeContext & { defaultEditor: Editor }): void;
	handleResumeSession(this: ResumeContext, sessionPath: string): Promise<{ cancelled: boolean }>;
	promptForMissingSessionCwd: unknown;
	recoverSessionReplacementRefusal: unknown;
	resumeSession: unknown;
	switchToForkedSession: (sourcePath: string, cwd: string) => Promise<{ cancelled: boolean }>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

function createTempDir(name: string): string {
	const dir = join(tmpdir(), `${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

// #11060
describe("InteractiveMode /resume with a missing session cwd", () => {
	const cleanupPaths: string[] = [];

	afterEach(() => {
		for (const path of cleanupPaths.splice(0)) {
			rmSync(path, { recursive: true, force: true });
		}
	});

	function setup(options: {
		choice: MissingSessionCwdChoice | undefined;
		switchCancelled: boolean;
		replacementError?: Error;
	}) {
		const currentCwd = createTempDir("pi-resume-missing-cwd");
		const missingCwd = join(currentCwd, "renamed-away");
		const oldSessionDir = createTempDir("pi-resume-missing-cwd-old");
		const currentSessionDir = createTempDir("pi-resume-missing-cwd-current");
		cleanupPaths.push(currentCwd, oldSessionDir, currentSessionDir);

		const sessionPath = join(oldSessionDir, "orphan.jsonl");
		const original = `${JSON.stringify({ type: "session", version: 3, id: "orphan", timestamp: new Date().toISOString(), cwd: missingCwd })}\n${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "hello", timestamp: 1 } })}\n`;
		writeFileSync(sessionPath, original);

		const switchSession = vi.fn<SwitchSession>(async (path, switchOptions) => {
			if (path === sessionPath && switchOptions?.cwdOverride === undefined) {
				throw new MissingSessionCwdError({
					sessionFile: sessionPath,
					sessionCwd: missingCwd,
					fallbackCwd: currentCwd,
				});
			}
			if (options.replacementError) throw options.replacementError;
			return { cancelled: options.switchCancelled };
		});
		const showStatus = vi.fn();
		const showError = vi.fn();
		const handleFatalRuntimeError = vi.fn(async () => {
			throw new Error("unexpected fatal error");
		});
		const context: ResumeContext = {
			options: {},
			clearStatusIndicator: vi.fn(),
			runtimeHost: { switchSession },
			sessionManager: SessionManager.create(currentCwd, currentSessionDir),
			showStatus,
			showError,
			showExtensionSelector: vi.fn(
				async (_title: string, labels: string[]) => labels[["continue", "fork", undefined].indexOf(options.choice)],
			),
			createProjectTrustContext: vi.fn(),
			handleFatalRuntimeError,
			promptForMissingSessionCwd: interactiveModePrototype.promptForMissingSessionCwd,
			recoverSessionReplacementRefusal: interactiveModePrototype.recoverSessionReplacementRefusal,
			resumeSession: interactiveModePrototype.resumeSession,
			switchToForkedSession: interactiveModePrototype.switchToForkedSession,
		};
		return {
			context,
			currentCwd,
			currentSessionDir,
			sessionPath,
			original,
			switchSession,
			showStatus,
			showError,
			handleFatalRuntimeError,
		};
	}

	it("forks the session into the current cwd and leaves the original unchanged", async () => {
		const { context, currentCwd, currentSessionDir, sessionPath, original, switchSession, showStatus } = setup({
			choice: "fork",
			switchCancelled: false,
		});

		const result = await interactiveModePrototype.handleResumeSession.call(context, sessionPath);

		expect(result).toEqual({ cancelled: false });
		const forkPath = switchSession.mock.calls[1][0];
		expect(forkPath.startsWith(currentSessionDir)).toBe(true);
		const lines = readFileSync(forkPath, "utf8").trim().split("\n");
		const header = JSON.parse(lines[0]);
		expect(header).toMatchObject({ type: "session", cwd: currentCwd, parentSession: sessionPath });
		expect(header.id).not.toBe("orphan");
		expect(JSON.parse(lines[1])).toMatchObject({ id: "m1" });
		expect(readFileSync(sessionPath, "utf8")).toBe(original);
		expect(showStatus).toHaveBeenCalledWith(`Forked into new session ${header.id} in ${currentCwd}`);
	});

	it("continues the original session in the current cwd without writing a file", async () => {
		const { context, currentCwd, currentSessionDir, sessionPath, original, switchSession, showStatus } = setup({
			choice: "continue",
			switchCancelled: false,
		});

		const result = await interactiveModePrototype.handleResumeSession.call(context, sessionPath);

		expect(result).toEqual({ cancelled: false });
		expect(switchSession).toHaveBeenLastCalledWith(sessionPath, expect.objectContaining({ cwdOverride: currentCwd }));
		expect(readFileSync(sessionPath, "utf8")).toBe(original);
		expect(readdirSync(currentSessionDir)).toEqual([]);
		expect(showStatus).toHaveBeenCalledWith(`Resumed session in ${currentCwd}`);
	});

	it.each(["continue", "fork"] as const)(
		"handles a failed %s replacement after teardown as fatal (#482)",
		async (choice) => {
			const replacementError = new Error("runtime creation failed after teardown");
			const { context, sessionPath, showStatus, handleFatalRuntimeError } = setup({
				choice,
				switchCancelled: false,
				replacementError,
			});
			const fatal = new Error("fatal exit");
			handleFatalRuntimeError.mockRejectedValueOnce(fatal);

			await expect(interactiveModePrototype.handleResumeSession.call(context, sessionPath)).rejects.toBe(fatal);
			expect(handleFatalRuntimeError).toHaveBeenCalledExactlyOnceWith("Failed to resume session", replacementError);
			expect(showStatus).not.toHaveBeenCalled();
		},
	);

	it.each(["continue", "fork"] as const)(
		"keeps the window and draft when %s is refused before teardown (#482)",
		async (choice) => {
			const { context, sessionPath, showError, handleFatalRuntimeError } = setup({
				choice,
				switchCancelled: false,
				replacementError: new SessionReplacementRefusedError("session held"),
			});
			const mode = { ...context, editor: new Editor(new TuiMainScreen(new VirtualTerminal()), getEditorTheme()) };
			mode.editor.setText("unsent draft");

			await expect(interactiveModePrototype.handleResumeSession.call(mode, sessionPath)).resolves.toEqual({
				cancelled: true,
			});
			expect(showError).toHaveBeenCalledExactlyOnceWith("Failed to resume session: session held");
			expect(handleFatalRuntimeError).not.toHaveBeenCalled();
			expect(mode.editor.getText()).toBe("unsent draft");
		},
	);

	it.for([
		{ entry: "/resume", failureKind: "plain" },
		{ entry: "/import", failureKind: "plain" },
		{ entry: "extension switchSession", failureKind: "plain" },
		{ entry: "/resume", failureKind: "held" },
	] as const)(
		"keeps the session and draft when $entry cannot fork ($failureKind)",
		async ({ entry, failureKind }, { onTestFinished }) => {
			const {
				context,
				currentCwd,
				currentSessionDir,
				sessionPath,
				original,
				switchSession,
				showError,
				handleFatalRuntimeError,
			} = setup({ choice: "fork", switchCancelled: false });
			const message = failureKind === "held" ? "session held" : "cannot write fork";
			const error =
				failureKind === "held"
					? new Error(message, {
							cause: Object.assign(new Error("transcript locked"), { code: "session_already_active" }),
						})
					: new Error(message);
			const forkFrom = vi.spyOn(SessionManager, "forkFrom").mockImplementationOnce(() => {
				throw error;
			});
			onTestFinished(() => {
				forkFrom.mockRestore();
			});
			const session = context.sessionManager;
			const modeContext = {
				...context,
				editor: new Editor(new TuiMainScreen(new VirtualTerminal()), getEditorTheme()),
			};
			const forkAttempt = vi.spyOn(modeContext, "switchToForkedSession");
			onTestFinished(() => {
				forkAttempt.mockRestore();
			});
			const { editor } = modeContext;
			editor.setText("unsent draft");

			if (entry === "/import") {
				const mode = Object.assign(modeContext, {
					runtimeHost: {
						switchSession,
						importFromJsonl: vi.fn(async () => {
							throw new MissingSessionCwdError({
								sessionFile: sessionPath,
								sessionCwd: join(currentCwd, "renamed-away"),
								fallbackCwd: currentCwd,
							});
						}),
					},
					defaultEditor: editor,
					getPathCommandArgument: interactiveModePrototype.getPathCommandArgument,
					handleImportCommand: interactiveModePrototype.handleImportCommand,
					showExtensionConfirm: vi.fn(async () => true),
				});
				interactiveModePrototype.setupEditorSubmitHandler.call(mode);
				await editor.onSubmit?.(`/import "${sessionPath}"`);
			} else if (entry === "extension switchSession") {
				const bindExtensions = vi.fn<AgentSession["bindExtensions"]>(async () => {});
				const mode = Object.assign(modeContext, {
					handleResumeSession: interactiveModePrototype.handleResumeSession,
					session: { bindExtensions, resourceLoader: { getThemes: () => ({ themes: [] }) } },
					createExtensionUIContext: vi.fn(),
					setupAutocompleteProvider: vi.fn(),
					setupExtensionShortcuts: vi.fn(),
					showLoadedResources: vi.fn(),
					showStartupNoticesIfNeeded: vi.fn(),
				});
				await interactiveModePrototype.bindCurrentSessionExtensions.call(mode);
				const switchFromExtension = bindExtensions.mock.calls[0]?.[0]?.commandContextActions?.switchSession;
				if (!switchFromExtension) throw new Error("Extension switchSession was not bound");
				await expect(switchFromExtension(sessionPath)).resolves.toEqual({ cancelled: true });
			} else {
				await expect(interactiveModePrototype.handleResumeSession.call(modeContext, sessionPath)).resolves.toEqual({
					cancelled: true,
				});
			}

			await expect(forkAttempt.mock.results[0]?.value).rejects.toMatchObject({
				name: "SessionReplacementRefusedError",
				message,
			});
			await expect(forkAttempt.mock.results[0]?.value).rejects.toHaveProperty("cause", error);
			expect(handleFatalRuntimeError).not.toHaveBeenCalled();
			expect(showError).toHaveBeenCalledExactlyOnceWith(
				`Failed to ${entry === "/import" ? "import" : "resume"} session: ${message}`,
			);
			expect(forkFrom).toHaveBeenCalledExactlyOnceWith(sessionPath, currentCwd, currentSessionDir);
			expect(switchSession.mock.calls.map(([path]) => path)).toEqual(entry === "/import" ? [] : [sessionPath]);
			expect(modeContext.sessionManager).toBe(session);
			expect(editor.getText()).toBe("unsent draft");
			expect(readFileSync(sessionPath, "utf8")).toBe(original);
			expect(readdirSync(currentSessionDir)).toEqual([]);
		},
	);

	it("removes the fork when an extension cancels the switch", async () => {
		const { context, currentSessionDir, sessionPath, switchSession } = setup({
			choice: "fork",
			switchCancelled: true,
		});

		const result = await interactiveModePrototype.handleResumeSession.call(context, sessionPath);

		expect(result).toEqual({ cancelled: true });
		expect(existsSync(switchSession.mock.calls[1][0])).toBe(false);
		expect(readdirSync(currentSessionDir)).toEqual([]);
	});

	it("creates no fork when the user cancels", async () => {
		const { context, currentSessionDir, sessionPath, switchSession, showStatus } = setup({
			choice: undefined,
			switchCancelled: false,
		});

		const result = await interactiveModePrototype.handleResumeSession.call(context, sessionPath);

		expect(result).toEqual({ cancelled: true });
		expect(switchSession).toHaveBeenCalledTimes(1);
		expect(readdirSync(currentSessionDir)).toEqual([]);
		expect(showStatus).toHaveBeenCalledWith("Resume cancelled");
	});
});
