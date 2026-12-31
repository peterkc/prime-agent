import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model, ServiceTier } from "@earendil-works/pi-ai";
import { type Component, Container, type OverlayHandle, Text, TUI } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.js";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { ExtensionUIDialogOptions } from "../src/core/extensions/index.js";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.js";
import { emptyGoalState, GOAL_INTAKE_REQUIRED_REASON } from "../src/core/goals.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { ModelRegistry } from "../src/core/model-registry.js";
import { MissingSessionCwdError } from "../src/core/session-cwd.js";
import { SessionImportRefusedError } from "../src/core/session-import-errors.js";
import {
	createQuestionnaireToolDefinition,
	type QuestionnaireForm,
	type QuestionnaireOutcome,
} from "../src/core/tools/questionnaire.js";
import type { OpenQuestionnaire } from "../src/core/tools/questionnaire-open-state.js";
import { InProcessAgentConnection } from "../src/modes/agent-connection/in-process-agent-connection.js";
import type {
	AgentConnectionExtensionUiRequest,
	AgentConnectionExtensionUiResponse,
	AgentConnectionModel,
	AgentConnectionModelCatalog,
	AgentConnectionSessionContext,
	AgentConnectionSessionEvent,
	AgentConnectionSnapshot,
	AgentConnectionState,
} from "../src/modes/agent-connection/types.js";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.js";
import { DeferredQuestionsPanel } from "../src/modes/interactive/components/deferred-questions.js";
import { ExtensionEditorComponent } from "../src/modes/interactive/components/extension-editor.js";
import { SubagentSummaryLine } from "../src/modes/interactive/components/subagent-summary-line.js";
import type { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { QueueSelection } from "../src/modes/interactive/queue-selection.js";
import { getEditorTheme, initTheme } from "../src/modes/interactive/theme/theme.js";
import { spawnHidden, spawnSyncHidden } from "../src/utils/child-process.js";
import { createDeferred } from "./suite/scheduling.js";

vi.mock("../src/utils/child-process.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/utils/child-process.js")>();
	return {
		...original,
		spawnHidden: vi.fn(original.spawnHidden),
		spawnSyncHidden: vi.fn(original.spawnSyncHidden),
	};
});

function useTempFolder(): string {
	const dir = mkdtempSync(join(tmpdir(), "interactive-mode-test-"));
	vi.stubEnv("TMPDIR", dir);
	onTestFinished(() => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

function renderAll(container: Container, width = 120): string {
	return container.children.flatMap((child) => child.render(width)).join("\n");
}

function createConnectionState(overrides: Partial<AgentConnectionState> = {}): AgentConnectionState {
	return {
		activeSessionId: "active-1",
		cwd: "/tmp/project",
		thinkingLevel: "medium",
		serviceTier: "default",
		availableThinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
		isStreaming: false,
		isCompacting: false,
		isBashRunning: false,
		retryAttempt: 0,
		steeringMode: "all",
		followUpMode: "all",
		sessionId: "session-1",
		leafId: null,
		autoCompactionEnabled: true,
		messageCount: 0,
		sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		compactionCount: 0,
		goal: emptyGoalState(),
		scopedModels: [],
		activeToolNames: ["ipython"],
		contextUsage: undefined,
		...overrides,
	};
}

test("renders active, resumable and intake goal status in the tray", () => {
	initTheme("dark");
	const activeGoal = {
		...emptyGoalState(),
		status: "active" as const,
		active: true,
		turnsUsed: 1,
		maxTurns: 3,
		contract: { revision: "r1", doneCondition: "marker exists", criteria: [], exclusions: [], stopAndAsk: [] },
	};
	const mode = Object.assign(Object.create(InteractiveMode.prototype), {
		connectionState: createConnectionState({ goal: activeGoal }),
		isInlinePickerOpen: () => false,
		getTrayHeartbeatLabel: () => undefined,
		getModelContextLabel: () => undefined,
	}) as { connectionState: AgentConnectionState; getTrayContextLabel(): string | undefined };
	const tray = new SubagentSummaryLine(undefined, () => mode.getTrayContextLabel());
	const render = () => stripAnsi(tray.render(120).join("\n")).trim();
	expect(render()).toBe("Goal active · 1/3 turns");
	mode.connectionState = createConnectionState({
		goal: { ...activeGoal, active: false, status: "paused", lastReason: "No goal-owned work remains." },
	});
	expect(render()).toBe("Goal paused · 1/3 · /goal resume");
	mode.connectionState = createConnectionState({
		goal: { ...emptyGoalState(), status: "paused", lastReason: GOAL_INTAKE_REQUIRED_REASON },
	});
	expect(render()).toContain("Use /goal to review and confirm");
	expect(render()).not.toMatch(/\d+\s*\/\s*\d+|\/goal resume/);
	mode.connectionState = createConnectionState({
		goal: { ...activeGoal, active: false, status: "limit_reached", turnsUsed: 3 },
	});
	const exhausted = render();
	expect(exhausted).toContain("3 / 3 turns");
	expect(exhausted).toContain("Not verified");
	expect(exhausted).toContain("/goal extend");
});

type RenderSessionContextHarness = {
	pendingTools: Map<string, ToolExecutionComponent>;
	ipythonToolComponents: Map<string, unknown>;
	lateIpythonSentAgentMessages: Map<string, unknown[]>;
	toolOutputExpanded: boolean;
	chatContainer: Container;
	editor: { addToHistory?: (text: string) => void };
	footer: { invalidate: () => void };
	updateEditorBorderColor: () => void;
	resetPendingToolState: () => void;
	preloadToolDefinitions: (toolNames: string[]) => Promise<void>;
	settingsManager: { getShowImages: () => boolean };
	getCachedToolDefinition: () => undefined;
	getCurrentCwd: () => string;
	getRetryAttempt: () => number;
	ui: { requestRender: () => void };
	addMessageToChat: (message: AgentMessage, options?: { populateHistory?: boolean }) => void;
	showWarning: (warningMessage: string) => void;
	connectionState?: AgentConnectionState;
};

type RenderSessionContextOptions = {
	updateFooter?: boolean;
	populateHistory?: boolean;
	clearChat?: boolean;
	limitTranscript?: boolean;
};

const renderSessionContext = (
	InteractiveMode.prototype as unknown as {
		renderSessionContext(
			this: RenderSessionContextHarness,
			sessionContext: AgentConnectionSessionContext,
			options?: RenderSessionContextOptions,
		): Promise<void>;
	}
).renderSessionContext;

function createRenderSessionContextHarness(overrides: Partial<RenderSessionContextHarness> = {}): {
	harness: RenderSessionContextHarness;
	chatContainer: Container;
	addMessageToChat: ReturnType<typeof vi.fn>;
	addToHistory: ReturnType<typeof vi.fn>;
} {
	const chatContainer = overrides.chatContainer ?? new Container();
	const addMessageToChat = vi.fn(() => {
		chatContainer.addChild({ render: () => ["assistant"], invalidate: () => {} });
	});
	const addToHistory = vi.fn();
	const harness: RenderSessionContextHarness = {
		pendingTools: new Map<string, ToolExecutionComponent>(),
		ipythonToolComponents: new Map<string, unknown>(),
		lateIpythonSentAgentMessages: new Map<string, unknown[]>(),
		toolOutputExpanded: false,
		chatContainer,
		editor: { addToHistory },
		footer: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		resetPendingToolState: vi.fn(),
		preloadToolDefinitions: vi.fn(async () => {}),
		settingsManager: { getShowImages: () => true },
		getCachedToolDefinition: () => undefined,
		getCurrentCwd: () => process.cwd(),
		getRetryAttempt: () => 0,
		ui: { requestRender: vi.fn() },
		addMessageToChat,
		showWarning: vi.fn(),
		...overrides,
	};
	Object.setPrototypeOf(harness, InteractiveMode.prototype);
	return { harness, chatContainer, addMessageToChat, addToHistory };
}

function userMessage(content: string, timestamp: number): Extract<AgentMessage, { role: "user" }> {
	return { role: "user", content, timestamp };
}

async function renderMessages(
	harness: RenderSessionContextHarness,
	messages: AgentMessage[],
	options?: RenderSessionContextOptions,
): Promise<void> {
	await renderSessionContext.call(
		harness,
		{ messages, thinkingLevel: "medium", serviceTier: "default", model: null },
		options,
	);
}

describe("InteractiveMode.renderSessionContext", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test("renders only the recent tail for very long initial transcripts", async () => {
		const { harness, chatContainer, addMessageToChat } = createRenderSessionContextHarness();
		const messages = Array.from({ length: 405 }, (_, index) => userMessage(`message ${index}`, index));

		await renderMessages(harness, messages, { limitTranscript: true });

		expect(addMessageToChat).toHaveBeenCalledTimes(400);
		expect(addMessageToChat.mock.calls[0]?.[0]).toMatchObject({ content: "message 5" });
		expect(renderAll(chatContainer)).toContain("Showing latest 400 of 405 messages for faster open.");
	});

	test("keeps equal-timestamp legacy messages after the compaction summary", async () => {
		const { harness, addMessageToChat } = createRenderSessionContextHarness();
		const earlier = userMessage("earlier", 4);
		const summary = {
			role: "compactionSummary",
			summary: "legacy summary",
			tokensBefore: 123,
			timestamp: 5,
		} as AgentMessage;
		const equalLater = userMessage("equal later", 5);

		await renderMessages(harness, [summary, earlier, equalLater]);
		expect(addMessageToChat.mock.calls.map((call) => call[0])).toEqual([earlier, summary, equalLater]);
	});

	test("orders the compaction summary at its exact boundary before bounding the initial transcript", async () => {
		const { harness, addMessageToChat } = createRenderSessionContextHarness();
		const retained = Array.from({ length: 5 }, (_, index) => userMessage(`retained ${index}`, 5));
		const summary = {
			role: "compactionSummary",
			summary: "summary",
			tokensBefore: 123,
			retainedMessageCount: retained.length,
			timestamp: 5,
		} as AgentMessage;
		const later = Array.from({ length: 399 }, (_, index) => userMessage(`later ${index}`, 5));

		await renderMessages(harness, [summary, ...retained, ...later], { limitTranscript: true });

		expect(addMessageToChat).toHaveBeenCalledTimes(400);
		expect(addMessageToChat.mock.calls[0]?.[0]).toBe(summary);
		expect(addMessageToChat.mock.calls[1]?.[0]).toMatchObject({ content: "later 0" });
	});

	test("preserves the full transcript when rebuilding a cleared transcript", async () => {
		const { harness, chatContainer, addMessageToChat } = createRenderSessionContextHarness();
		chatContainer.addChild({ render: () => ["old transcript"], invalidate: () => {} });
		const messages = Array.from({ length: 405 }, (_, index) => userMessage(`message ${index}`, index));

		await renderMessages(harness, messages, { clearChat: true });

		expect(addMessageToChat).toHaveBeenCalledTimes(405);
		expect(addMessageToChat.mock.calls[0]?.[0]).toMatchObject({ content: "message 0" });
		expect(renderAll(chatContainer)).not.toContain("old transcript");
		expect(renderAll(chatContainer)).not.toContain("for faster open");
	});

	test("populates editor history from the full transcript when initial rendering is capped", async () => {
		const { harness, addMessageToChat, addToHistory } = createRenderSessionContextHarness();
		const messages = Array.from({ length: 405 }, (_, index) => userMessage(`message ${index}`, index));

		await renderMessages(harness, messages, { populateHistory: true, limitTranscript: true });

		expect(addMessageToChat).toHaveBeenCalledTimes(400);
		expect(addToHistory).toHaveBeenCalledTimes(405);
		expect(addToHistory.mock.calls[0]?.[0]).toBe("message 0");
		expect(addToHistory.mock.calls.at(-1)?.[0]).toBe("message 404");
	});
});

describe("InteractiveMode connection events", () => {
	type ConnectionEventListener = (event: any) => Promise<void> | void;

	afterEach(() => vi.useRealTimers());

	function createSubscribeHarness(overrides: Record<string, any> = {}): {
		fakeThis: Record<string, any>;
		emit: ConnectionEventListener;
	} {
		let listener: ConnectionEventListener | undefined;
		const fakeThis: Record<string, any> = {
			agentConnection: {
				subscribe: vi.fn((callback: ConnectionEventListener) => {
					listener = callback;
					return vi.fn();
				}),
			},
			sessionEventQueue: Promise.resolve(),
			sessionEventGeneration: 0,
			reportCurrentRenderMode: vi.fn(),
			handleEvent: vi.fn(async () => {}),
			refreshCommandCatalogForCurrentSession: vi.fn(async () => {}),
			renderResyncedSession: vi.fn(async () => {}),
			resetSideQuestion: vi.fn(),
			resetExtensionUI: vi.fn(),
			applyConnectionStateSnapshot: vi.fn(),
			resetCurrentSessionRenderState: vi.fn(),
			rebindCurrentSession: vi.fn(async () => {}),
			renderInitialMessages: vi.fn(async () => {}),
			ui: { requestRender: vi.fn() },
			handleConnectionExtensionUiRequest: vi.fn(),
			showError: vi.fn(),
			...overrides,
		};
		(InteractiveMode.prototype as unknown as { subscribeToAgent(this: unknown): void }).subscribeToAgent.call(
			fakeThis,
		);
		return { fakeThis, emit: (event) => listener?.(event) };
	}

	test("binds settled modes per session and re-reports on reconnect and session resync, not catalog churn", async () => {
		const localEmit = vi.fn(() => Promise.reject(new Error("onError listener failed")));
		const remoteReport = vi.fn(() => Promise.reject(new Error("disconnected")));
		const unsubscribe = vi.fn();
		const { fakeThis, emit } = createSubscribeHarness({
			bindLocalSessionExtensions: true,
			connectionState: createConnectionState(),
			getLocalSessionHost: () => ({ getExtensionRunner: () => ({ emit: localEmit }) }),
			ui: { getRenderMode: () => "native", addRenderModeListener: vi.fn(() => unsubscribe), requestRender: vi.fn() },
			showStatus: vi.fn(),
			refreshHeartbeatCatalog: vi.fn(),
		});
		Object.setPrototypeOf(fakeThis, InteractiveMode.prototype);
		delete fakeThis.reportCurrentRenderMode;
		fakeThis.bindRenderMode();
		fakeThis.bindRenderMode();
		expect(unsubscribe).toHaveBeenCalledOnce();
		fakeThis.connectionState.sessionId = "second";
		await fakeThis.reportRenderMode("native");
		fakeThis.ui.addRenderModeListener.mock.calls[1][0]("ansi");
		expect(localEmit.mock.calls).toEqual([
			[{ type: "render_mode_change", mode: "native", previousMode: undefined }],
			[{ type: "render_mode_change", mode: "native", previousMode: undefined }],
			[{ type: "render_mode_change", mode: "ansi", previousMode: "native" }],
		]);
		fakeThis.bindLocalSessionExtensions = false;
		fakeThis.agentConnection.reportRenderMode = remoteReport;
		await emit({ type: "connection_status", status: "connected" });
		await emit({ type: "heartbeats_changed" });
		expect(remoteReport.mock.calls).toEqual([["native"]]);
		await emit({ type: "session_resynced", snapshot: { state: createConnectionState(), messages: [] } });
		fakeThis.ui.getRenderMode = () => undefined;
		await emit({ type: "connection_status", status: "connected" });
		expect([fakeThis.showError.mock.calls, remoteReport.mock.calls]).toEqual([[], [["native"], ["native"]]]);
	});

	test("renders widget and footer status tokens per window without changing shared text", async () => {
		const lines = ["\x1b[32m{renderMode}/{renderMode}\x1b[0m", "literal {other}"];
		const statuses = new Map(lines.map((line, index) => [String(index), line]));
		const windows = [];
		for (const mode of ["native", "ansi", undefined] as const) {
			const { fakeThis } = createSubscribeHarness({
				ui: { getRenderMode: () => mode, addRenderModeListener: vi.fn(() => vi.fn()), requestRender: vi.fn() },
				footerDataProvider: { getExtensionStatuses: () => statuses },
				footerSlot: new Container(),
				extensionWidgetsAbove: new Map(),
				extensionWidgetsBelow: new Map(),
				widgetContainerAbove: new Container(),
				widgetContainerBelow: new Container(),
			});
			Object.setPrototypeOf(fakeThis, InteractiveMode.prototype);
			fakeThis.bindRenderMode();
			fakeThis.setExtensionWidget("session-metadata", lines, { placement: "belowEditor" });
			fakeThis.setExtensionFooter((_tui: unknown, _theme: unknown, data: ReadonlyFooterDataProvider) => ({
				render: () => [...data.getExtensionStatuses().values()],
				invalidate: vi.fn(),
			}));
			const expected = `\x1b[32m${mode ?? ""}/${mode ?? ""}\x1b[0m`;
			expect(renderAll(fakeThis.widgetContainerBelow)).toContain(expected);
			expect(renderAll(fakeThis.widgetContainerBelow)).toContain(lines[1]);
			expect(fakeThis.customFooter.render(120)).toEqual([expected, lines[1]]);
			windows.push(fakeThis);
		}
		const pending = windows[2];
		pending.ui.getRenderMode = () => "native";
		pending.ui.requestRender.mockClear();
		pending.ui.addRenderModeListener.mock.calls[0][0]("native");
		expect(pending.ui.requestRender).toHaveBeenCalledOnce();
		expect(renderAll(pending.widgetContainerBelow)).toContain("\x1b[32mnative/native\x1b[0m");
		expect(pending.customFooter.render(120)).toEqual(["\x1b[32mnative/native\x1b[0m", lines[1]]);
		expect([...statuses.values()]).toEqual(lines);
	});

	const callOrder = (mock: unknown): number =>
		(mock as { mock: { invocationCallOrder: number[] } }).mock.invocationCallOrder[0] as number;

	const renderResyncedSession = (
		InteractiveMode.prototype as unknown as {
			renderResyncedSession(this: unknown, snapshot: AgentConnectionSnapshot): Promise<void>;
		}
	).renderResyncedSession;

	function createResyncHarness(overrides: Record<string, any> = {}): Record<string, any> {
		const fakeThis: Record<string, any> = {
			applyConnectionStateSnapshot: vi.fn(),
			syncRunStatus: vi.fn(),
			refreshQueueSelectionFromState: vi.fn(),
			restoreTurnStartFromMessages: vi.fn(),
			replaceSubagentSummary: vi.fn(),
			updateWorkingLoaderMessage: vi.fn(),
			getSessionContextFromConnectionSnapshot: vi.fn(() => ({
				messages: [],
				thinkingLevel: "medium",
				model: null,
			})),
			renderSessionContext: vi.fn(async () => {}),
			restoreStreamingMessageFromSnapshot: vi.fn(),
			updatePendingMessagesDisplay: vi.fn(),
			flushPendingBashComponents: vi.fn(),
			updateTerminalTitle: vi.fn(),
			refreshTopBarCost: vi.fn(),
			setGoalAnnouncementBaseline: vi.fn(),
			syncGoalTray: vi.fn(),
			syncWorkingLoader: vi.fn(),
			getGoalState: () => emptyGoalState(),
			isAgentCompacting: () => false,
			isBashRunning: () => false,
			isAgentStreaming: () => false,
			...overrides,
		};
		Object.setPrototypeOf(fakeThis, InteractiveMode.prototype);
		return fakeThis;
	}

	test("degrades heartbeat refresh failures while updating the pending display during rebind", async () => {
		const rebindCurrentSession = (
			InteractiveMode.prototype as unknown as { rebindCurrentSession(this: InteractiveMode): Promise<void> }
		).rebindCurrentSession;
		const updatePendingMessagesDisplay = vi.fn();
		const subscribeToAgent = vi.fn();
		const subscribeToRosterBar = vi.fn(async () => {});
		const getState = vi.fn(async () => createConnectionState());
		const harness = {
			unsubscribe: undefined,
			localSessionHost: undefined,
			toolDefinitionCache: { clear: vi.fn() },
			applyRuntimeSettings: vi.fn(),
			bindLocalSessionExtensions: true,
			bindCurrentSessionExtensions: vi.fn(async () => {}),
			bindRenderMode: vi.fn(),
			subscribeToAgent,
			subscribeToRosterBar,
			agentConnection: { getState },
			patchConnectionState: vi.fn(),
			refreshQueueSelectionFromState: vi.fn(),
			updatePendingMessagesDisplay,
			refreshHeartbeatCatalog: vi.fn(async () => {
				throw new Error("heartbeat unavailable");
			}),
			updateAvailableProviderCount: vi.fn(async () => {}),
			updateEditorBorderColor: vi.fn(),
			updateTerminalTitle: vi.fn(),
			refreshTopBarCost: vi.fn(),
			setGoalAnnouncementBaseline: vi.fn(),
			syncGoalTray: vi.fn(),
			syncWorkingLoader: vi.fn(),
			getGoalState: () => emptyGoalState(),
		} as unknown as InteractiveMode;

		await expect(rebindCurrentSession.call(harness)).resolves.toBeUndefined();
		expect(updatePendingMessagesDisplay).toHaveBeenCalledOnce();
		// The queue re-sync must run after subscribing, or updates in the gap are lost.
		expect(getState.mock.invocationCallOrder[0]).toBeGreaterThan(
			subscribeToAgent.mock.invocationCallOrder[0] as number,
		);
	});

	test("clears extension UI and rebinds in order when a connection-backed session is replaced", async () => {
		const { fakeThis, emit } = createSubscribeHarness();
		const state = createConnectionState();

		await emit({ type: "session_replaced", state, messages: [] });

		expect(callOrder(fakeThis.resetExtensionUI)).toBeLessThan(callOrder(fakeThis.applyConnectionStateSnapshot));
		expect(callOrder(fakeThis.applyConnectionStateSnapshot)).toBeLessThan(
			callOrder(fakeThis.resetCurrentSessionRenderState),
		);
		expect(callOrder(fakeThis.resetCurrentSessionRenderState)).toBeLessThan(callOrder(fakeThis.rebindCurrentSession));
		expect(callOrder(fakeThis.rebindCurrentSession)).toBeLessThan(callOrder(fakeThis.renderInitialMessages));
		expect(fakeThis.applyConnectionStateSnapshot).toHaveBeenCalledWith(state);
	});

	test("resynchronizes transcript state without destructive session teardown", async () => {
		const { fakeThis, emit } = createSubscribeHarness();
		const snapshot = { state: createConnectionState(), messages: [] as [] };

		await emit({ type: "session_resynced", snapshot });

		expect(fakeThis.renderResyncedSession).toHaveBeenCalledWith(snapshot);
		// The command catalog must be current before the resynced transcript renders.
		expect(callOrder(fakeThis.refreshCommandCatalogForCurrentSession)).toBeLessThan(
			callOrder(fakeThis.renderResyncedSession),
		);
		expect(fakeThis.resetSideQuestion).not.toHaveBeenCalled();
		expect(fakeThis.resetExtensionUI).not.toHaveBeenCalled();
		expect(fakeThis.resetCurrentSessionRenderState).not.toHaveBeenCalled();
		expect(fakeThis.rebindCurrentSession).not.toHaveBeenCalled();
	});

	test("drops a resync superseded while its command catalog refreshes", async () => {
		const catalogStarted = createDeferred<void>();
		const catalog = createDeferred<void>();
		const { fakeThis, emit } = createSubscribeHarness({
			refreshCommandCatalogForCurrentSession: vi.fn(() => {
				catalogStarted.resolve();
				return catalog.promise;
			}),
		});

		const resync = emit({ type: "session_resynced", snapshot: { state: createConnectionState(), messages: [] } });
		await catalogStarted.promise;
		expect(fakeThis.refreshCommandCatalogForCurrentSession).toHaveBeenCalledOnce();
		const replacement = emit({ type: "session_replaced", state: createConnectionState(), messages: [] });
		catalog.resolve();
		await Promise.all([resync, replacement]);

		expect(fakeThis.renderResyncedSession).not.toHaveBeenCalled();
		expect(fakeThis.renderInitialMessages).toHaveBeenCalledOnce();
	});

	test("drops a queued source event after the session is replaced", async () => {
		let releaseQueue: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			releaseQueue = resolve;
		});
		const { fakeThis, emit } = createSubscribeHarness({ sessionEventQueue: blocked });

		const staleEvent = emit({ type: "session_event", event: { type: "message_update" } });
		const replacement = emit({ type: "session_replaced", state: createConnectionState() });
		releaseQueue?.();
		await Promise.all([staleEvent, replacement]);

		expect(fakeThis.handleEvent).not.toHaveBeenCalled();
		expect(fakeThis.renderInitialMessages).toHaveBeenCalledOnce();
	});

	test("exits stale queue browsing when a resync replaces the queue snapshot", async () => {
		const queueSelection = new QueueSelection();
		let editorText = "draft";
		queueSelection.move({ steering: [], followUp: ["queued"] }, editorText, -1);
		editorText = "queued";
		const snapshot: AgentConnectionSnapshot = {
			state: createConnectionState({ sessionActions: { queuedCount: 0, steering: [], followUps: [] } }),
			messages: [],
		};
		const fakeThis = createResyncHarness({
			connectionState: createConnectionState({
				sessionActions: { queuedCount: 1, steering: [], followUps: ["queued"] },
			}),
			queueSelection,
			pendingQueueEdit: undefined,
			pendingQueueMove: false,
			isApplyingQueueSelectionText: false,
			editor: {
				getText: () => editorText,
				setText: (text: string) => {
					editorText = text;
				},
			},
		});
		fakeThis.applyConnectionStateSnapshot.mockImplementation((state: AgentConnectionState) => {
			fakeThis.connectionState = state;
		});
		// The real queue re-sync must decide that the browsed entry is gone.
		delete fakeThis.refreshQueueSelectionFromState;

		await renderResyncedSession.call(fakeThis, snapshot);

		expect(queueSelection.isBrowsing).toBe(false);
		expect(editorText).toBe("draft");
	});

	test("preserves client-local work while rendering a resynchronized snapshot", async () => {
		const sideQuestion = { id: "side-1", status: "running" };
		const extensionRequests = new Map([["request-1", { cancelLocal: vi.fn() }]]);
		const activeBashComponent = {};
		const streamingMessage = {
			role: "assistant",
			content: [{ type: "thinking", thinking: "Still reasoning" }],
		} as AgentConnectionSnapshot["streamingMessage"];
		const snapshot: AgentConnectionSnapshot = {
			state: createConnectionState({ isCompacting: true, isBashRunning: true, isStreaming: true }),
			messages: [userMessage("Still working", 100)],
			streamingMessage,
		};
		const startAssistantStreamingMessage = vi.fn();
		const fakeThis = createResyncHarness({
			turnStartedAt: 1,
			workingStartedAt: 1,
			sideQuestionEvent: sideQuestion,
			activeConnectionExtensionUiRequests: extensionRequests,
			activeBashComponent,
			isAgentCompacting: () => true,
			isBashRunning: () => true,
			isAgentStreaming: () => true,
			streamingComponent: {},
			streamingMessage: {},
			getSessionContextFromConnectionSnapshot: vi.fn(() => ({
				messages: snapshot.messages,
				thinkingLevel: "medium",
				model: null,
			})),
			restoreStreamingMessageFromSnapshot: vi.fn((message: AgentConnectionSnapshot["streamingMessage"]) => {
				if (message?.role === "assistant") startAssistantStreamingMessage(message);
			}),
			refreshCommandCatalogForCurrentSession: vi.fn(async () => {}),
		});
		// The real turn-start restore must derive the timers from the snapshot messages.
		delete fakeThis.restoreTurnStartFromMessages;

		await renderResyncedSession.call(fakeThis, snapshot);

		expect(fakeThis.syncRunStatus).toHaveBeenCalledWith(snapshot.state, expect.any(Array));
		expect(fakeThis.sideQuestionEvent).toBe(sideQuestion);
		expect(fakeThis.activeConnectionExtensionUiRequests).toBe(extensionRequests);
		expect(fakeThis.activeBashComponent).toBe(activeBashComponent);
		expect(fakeThis.renderSessionContext).toHaveBeenCalledWith(expect.anything(), {
			clearChat: true,
			updateFooter: true,
			limitTranscript: true,
		});
		expect(startAssistantStreamingMessage).toHaveBeenCalledWith(streamingMessage);
		expect(fakeThis.turnStartedAt).toBe(100);
		expect(fakeThis.workingStartedAt).toBe(100);
		expect(fakeThis.updateWorkingLoaderMessage).toHaveBeenCalledOnce();
		// A resync render must not re-refresh the catalog the resync handler already refreshed.
		expect(fakeThis.refreshCommandCatalogForCurrentSession).not.toHaveBeenCalled();
	});

	test("finishes local bash UI when a resync proves the operation ended", async () => {
		const bashComponent = { setComplete: vi.fn() };
		const snapshot: AgentConnectionSnapshot = {
			state: createConnectionState({ isCompacting: false, isBashRunning: false, isStreaming: false }),
			messages: [],
		};
		const fakeThis = createResyncHarness({
			activeBashComponent: bashComponent,
			streamingComponent: {},
			streamingMessage: {},
			isAgentCompacting: () => true,
			isBashRunning: () => true,
		});

		await renderResyncedSession.call(fakeThis, snapshot);

		expect(bashComponent.setComplete).toHaveBeenCalledWith(undefined, false);
		expect(fakeThis.activeBashComponent).toBeUndefined();
		expect(fakeThis.flushPendingBashComponents).toHaveBeenCalledOnce();
	});

	test("RES-1306: shows a queued turn's prompt while its own pre-turn compaction holds it in preparing", () => {
		initTheme("dark");
		const queuedMessagesContainer = new Container();
		const fakeThis = createResyncHarness({
			queuedMessagesContainer,
			pendingMessagesContainer: new Container(),
			pendingBashComponents: [],
		});
		delete fakeThis.updatePendingMessagesDisplay;
		const render = (phase: "preparing" | "running") => {
			const active = { kind: "turn" as const, phase, label: "queued before compaction" };
			fakeThis.connectionState = createConnectionState({
				sessionActions: { queuedCount: 0, steering: [], followUps: [], active },
			});
			fakeThis.updatePendingMessagesDisplay();
			return renderAll(queuedMessagesContainer);
		};
		expect(render("preparing")).toContain("queued before compaction");
		expect(render("running")).toBe("");
	});

	test("renderCurrentSessionState waits for replacement handling before rendering", async () => {
		const calls: string[] = [];
		const fakeThis = {
			sessionEventQueue: Promise.resolve().then(() => {
				calls.push("replacement");
			}),
			resetCurrentSessionRenderState: () => calls.push("reset"),
			renderInitialMessages: async () => calls.push("messages"),
			updatePendingMessagesDisplay: () => calls.push("display"),
			syncWorkingLoader: () => calls.push("loader"),
		};

		await (
			InteractiveMode.prototype as unknown as {
				renderCurrentSessionState(this: typeof fakeThis): Promise<void>;
			}
		).renderCurrentSessionState.call(fakeThis);

		expect(calls).toEqual(["replacement", "reset", "messages", "display", "loader"]);
	});

	test("throttles session_status top bar refreshes to one per second; direct refreshes reset the window", async () => {
		vi.useFakeTimers();
		const { fakeThis, emit } = createSubscribeHarness({
			patchConnectionState: vi.fn(),
			renderRecap: vi.fn(),
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			activityTracker: { handleEvent: vi.fn() },
			updateWorkingLoaderMessage: vi.fn(),
			updateTerminalTitle: vi.fn(),
		});
		Object.setPrototypeOf(fakeThis, InteractiveMode.prototype);
		const getContextTree = vi.fn(async () => ({ totalUsage: { cost: { total: 5 } } }));
		fakeThis.agentConnection.getContextTree = getContextTree;

		await emit({ type: "session_status", recap: "working" });
		expect(getContextTree).toHaveBeenCalledOnce();
		await emit({ type: "session_status", recap: "still working" });
		expect(getContextTree).toHaveBeenCalledOnce();
		// session_info_changed routes the same throttled refresh through handleEvent's switch.
		const handleEvent = (
			InteractiveMode.prototype as unknown as {
				handleEvent(this: unknown, event: unknown): Promise<void>;
			}
		).handleEvent;
		await handleEvent.call(fakeThis, { type: "session_info_changed" });
		expect(getContextTree).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(1_100);
		await emit({ type: "session_status", recap: "done" });
		expect(getContextTree).toHaveBeenCalledTimes(2);
		(InteractiveMode.prototype as unknown as { refreshTopBarCost(this: unknown): void }).refreshTopBarCost.call(
			fakeThis,
		);
		expect(getContextTree).toHaveBeenCalledTimes(3);
		await emit({ type: "session_status", recap: "again" });
		expect(getContextTree).toHaveBeenCalledTimes(3);
	});
});

describe("InteractiveMode connection extension UI", () => {
	type ActiveConnectionExtensionUiRequest = { cancelLocal(): void };

	type ConnectionExtensionUiCancelHarness = {
		activeConnectionExtensionUiRequests: Map<string, ActiveConnectionExtensionUiRequest>;
		agentConnection: {
			respondToExtensionUiRequest(requestId: string, response: AgentConnectionExtensionUiResponse): Promise<void>;
		};
		showError(message: string): void;
		cancelActiveConnectionExtensionUiRequests(): void;
	};

	type ConnectionExtensionUiHandlerHarness = ConnectionExtensionUiCancelHarness & {
		resolveConnectionExtensionUiRequest(
			request: AgentConnectionExtensionUiRequest,
		): Promise<AgentConnectionExtensionUiResponse | undefined>;
		handleConnectionExtensionUiRequest(request: AgentConnectionExtensionUiRequest): Promise<void>;
	};

	const prototype = InteractiveMode.prototype as unknown as ConnectionExtensionUiHandlerHarness;

	test.each([
		["omitted", undefined, 1],
		["malformed", null, 0],
	] as const)("PR-19 connection form handles %s saved answers", async (_name, answers, shown) => {
		const showQuestionnaire = vi.fn(async () => ({ status: "cancelled" as const, answers: {} }));
		await prototype.resolveConnectionExtensionUiRequest.call(
			{ showQuestionnaire },
			{
				id: "form",
				method: "questionnaire",
				payload: {
					questions: [{ id: "scope", prompt: "Choose scope", options: [{ value: "small", label: "Small" }] }],
					...(answers === undefined ? {} : { answers }),
				},
			},
		);
		expect(showQuestionnaire).toHaveBeenCalledTimes(shown);
	});

	test.each([
		["pending form", undefined, []],
		["already cancelled form", "Unknown extension UI request: form", []],
		["transport failure", "Connection closed", [["Connection closed"]]],
	] as const)(
		"R2 a replacement dialog cancels %s without hiding other errors",
		async (_name, error, expectedErrors) => {
			const workerReply = createDeferred<AgentConnectionExtensionUiResponse>();
			const fakeThis = Object.create(InteractiveMode.prototype) as ConnectionExtensionUiHandlerHarness;
			fakeThis.activeConnectionExtensionUiRequests = new Map();
			fakeThis.agentConnection = {
				respondToExtensionUiRequest: vi.fn(async (id, response) => {
					if (id !== "form") return;
					if (error) throw new Error(error);
					workerReply.resolve(response);
				}),
			};
			const showError = vi.fn();
			fakeThis.showError = showError;
			fakeThis.resolveConnectionExtensionUiRequest = vi.fn(async (request) =>
				request.method === "questionnaire"
					? new Promise<AgentConnectionExtensionUiResponse>(() => {})
					: { value: "chosen" },
			);
			const form = prototype.handleConnectionExtensionUiRequest.call(fakeThis, {
				id: "form",
				method: "questionnaire",
				payload: {},
			});
			await prototype.handleConnectionExtensionUiRequest.call(fakeThis, {
				id: "dialog",
				method: "select",
				payload: {},
			});
			await form;
			expect(fakeThis.agentConnection.respondToExtensionUiRequest).toHaveBeenCalledTimes(2);
			expect(fakeThis.agentConnection.respondToExtensionUiRequest).toHaveBeenNthCalledWith(1, "form", {
				cancelled: true,
			});
			expect(fakeThis.agentConnection.respondToExtensionUiRequest).toHaveBeenNthCalledWith(2, "dialog", {
				value: "chosen",
			});
			expect(fakeThis.activeConnectionExtensionUiRequests.size).toBe(0);
			expect(showError.mock.calls).toEqual(expectedErrors);
			if (error === undefined) await expect(workerReply.promise).resolves.toEqual({ cancelled: true });
		},
	);

	test("reset cancellation responds to active connection UI requests", async () => {
		const cancelLocal = vi.fn();
		const fakeThis = Object.create(InteractiveMode.prototype) as ConnectionExtensionUiCancelHarness;
		fakeThis.activeConnectionExtensionUiRequests = new Map([["request-1", { cancelLocal }]]);
		fakeThis.agentConnection = {
			respondToExtensionUiRequest: vi.fn(async () => {}),
		};
		fakeThis.showError = vi.fn();

		prototype.cancelActiveConnectionExtensionUiRequests.call(fakeThis);
		await Promise.resolve();

		expect(fakeThis.activeConnectionExtensionUiRequests.size).toBe(0);
		expect(cancelLocal).toHaveBeenCalledTimes(1);
		expect(fakeThis.agentConnection.respondToExtensionUiRequest).toHaveBeenCalledWith("request-1", {
			cancelled: true,
		});
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("connection UI handler does not double respond after reset cancellation", async () => {
		const fakeThis = Object.create(InteractiveMode.prototype) as ConnectionExtensionUiHandlerHarness;
		fakeThis.activeConnectionExtensionUiRequests = new Map();
		fakeThis.agentConnection = {
			respondToExtensionUiRequest: vi.fn(async () => {}),
		};
		fakeThis.showError = vi.fn();
		fakeThis.resolveConnectionExtensionUiRequest = vi.fn(
			() =>
				new Promise<AgentConnectionExtensionUiResponse | undefined>(() => {
					// Intentionally left pending until cancellation wins the race.
				}),
		);

		const request: AgentConnectionExtensionUiRequest = {
			id: "request-1",
			method: "select",
			payload: {},
		};
		const handling = prototype.handleConnectionExtensionUiRequest.call(fakeThis, request);
		expect(fakeThis.activeConnectionExtensionUiRequests.size).toBe(1);

		prototype.cancelActiveConnectionExtensionUiRequests.call(fakeThis);
		await handling;

		expect(fakeThis.agentConnection.respondToExtensionUiRequest).toHaveBeenCalledTimes(1);
		expect(fakeThis.agentConnection.respondToExtensionUiRequest).toHaveBeenCalledWith("request-1", {
			cancelled: true,
		});
		expect(fakeThis.activeConnectionExtensionUiRequests.size).toBe(0);
	});
});

function createFakeConnectionSession(commandName: string): AgentSessionRuntime["session"] {
	return {
		extensionRunner: { getRegisteredCommands: () => [] },
		promptTemplates: [
			{
				name: commandName,
				sourceInfo: {
					path: `/${commandName}.md`,
					source: `/${commandName}.md`,
					scope: "project",
					origin: "top-level",
				},
			},
		],
		resourceLoader: {
			getSkills: () => ({ skills: [] }),
			getPrompts: () => ({ prompts: [] }),
			getThemes: () => ({ themes: [] }),
			getExtensions: () => ({ extensions: [], errors: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }),
		},
		modelRegistry: { refreshModelCatalog: async () => ({ models: [], configuredProviders: [] }) },
		refreshModelMetadata: vi.fn(),
		sessionManager: {
			getCwd: () => "/tmp/project",
			getSessionDir: () => "/tmp/sessions",
			getLeafId: () => null,
			getEntries: () => [],
		},
		getAvailableThinkingLevels: () => ["medium"],
		getActiveToolNames: () => [],
		getContextUsage: () => undefined,
		thinkingLevel: "medium",
		serviceTier: "default",
		isStreaming: false,
		isCompacting: false,
		isBashRunning: false,
		retryAttempt: 0,
		steeringMode: "all",
		followUpMode: "all",
		sessionId: commandName,
		autoCompactionEnabled: true,
		sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		getSessionActionSnapshot: () => ({ queuedCount: 0, steering: [], followUps: [] }),
		getAutonomousStatus: () => ({ enabled: false }),
		getDeferredQuestionnaires: () => ({ forms: [] }),
		goalState: emptyGoalState(),
		scopedModels: [],
		subscribe: () => () => {},
		messages: [],
	} as unknown as AgentSessionRuntime["session"];
}

class EventEmittingReplacementRuntime {
	private rebindSession: Parameters<AgentSessionRuntime["setRebindSession"]>[0];

	constructor(
		public session: AgentSessionRuntime["session"],
		private readonly replacement: AgentSessionRuntime["session"],
	) {}

	setRebindSession(callback?: Parameters<AgentSessionRuntime["setRebindSession"]>[0]): void {
		this.rebindSession = callback;
	}

	setBeforeSessionInvalidate(): void {}

	newSession(): Promise<{ cancelled: boolean }> {
		return this.replaceSession();
	}

	switchSession(): Promise<{ cancelled: boolean }> {
		return this.replaceSession();
	}

	async fork(): Promise<{ cancelled: boolean; selectedText?: string }> {
		return this.replaceSession();
	}

	private async replaceSession(): Promise<{ cancelled: boolean }> {
		this.session = this.replacement;
		await this.rebindSession?.(this.replacement);
		return { cancelled: false };
	}
}

describe("InteractiveMode session switch command catalog", () => {
	test.each(["switchSession", "newSession", "fork"] as const)(
		"refreshes the command catalog for an event-emitting in-process %s replacement exactly once before replay",
		async (operation) => {
			const sourceSession = createFakeConnectionSession("source-command");
			const targetSession = createFakeConnectionSession("target-command");
			const runtime = new EventEmittingReplacementRuntime(sourceSession, targetSession);
			const connection = new InProcessAgentConnection(runtime as unknown as AgentSessionRuntime);
			const getCommands = vi.spyOn(connection, "getCommands");
			const calls: string[] = [];
			const fakeThis = {
				agentConnection: connection,
				sessionEventQueue: Promise.resolve(),
				sessionEventGeneration: 0,
				connectionCommands: await connection.getCommands(),
				connectionModelsRefreshVersion: 0,
				bindLocalSessionExtensions: false,
				bindRenderMode: vi.fn(),
				uiServices: { getThemes: () => [] },
				toolDefinitionCache: { clear: vi.fn() },
				applyRuntimeSettings: vi.fn(),
				applyConnectionModelCatalog: vi.fn(),
				showLoadedResources: vi.fn(),
				refreshHeartbeatCatalog: vi.fn(async () => {}),
				updateAvailableProviderCount: vi.fn(async () => {}),
				updateEditorBorderColor: vi.fn(),
				updateTerminalTitle: vi.fn(),
				refreshTopBarCost: vi.fn(),
				setGoalAnnouncementBaseline: vi.fn(),
				syncGoalTray: vi.fn(),
				getGoalState: () => emptyGoalState(),
				resetSideQuestion: vi.fn(),
				resetExtensionUI: vi.fn(),
				applyConnectionStateSnapshot: vi.fn(),
				resetCurrentSessionRenderState: vi.fn(() => calls.push("reset")),
				queueSelection: { selected: undefined },
				setupAutocompleteProvider: vi.fn(() => calls.push("catalog")),
				renderInitialMessages: vi.fn(async () => {
					calls.push("render");
					expect(fakeThis.connectionCommands.map((command) => command.name)).toEqual(["target-command"]);
				}),
				updatePendingMessagesDisplay: vi.fn(),
				syncWorkingLoader: vi.fn(),
				ui: { requestRender: vi.fn() },
				handleEvent: vi.fn(),
				handleConnectionExtensionUiRequest: vi.fn(),
				showError: vi.fn(),
			};
			Object.setPrototypeOf(fakeThis, InteractiveMode.prototype);
			const interactiveHarness = fakeThis as typeof fakeThis & {
				subscribeToAgent(): void;
				renderCurrentSessionState(): Promise<void>;
			};
			interactiveHarness.subscribeToAgent();

			if (operation === "switchSession") await connection.switchSession("/target/session.jsonl");
			else if (operation === "newSession") await connection.newSession();
			else await connection.fork("entry-1");
			expect(fakeThis.showError).not.toHaveBeenCalled();
			await interactiveHarness.renderCurrentSessionState();

			expect(calls).toEqual(["reset", "catalog", "render", "reset", "render"]);
			expect(getCommands).toHaveBeenCalledTimes(2); // initial catalog + one replacement refresh
			expect(targetSession.refreshModelMetadata).toHaveBeenCalledOnce();
		},
	);

	test("keeps catalog refresh failures nonfatal and drops stale dynamic commands", async () => {
		const setupAutocompleteProvider = vi.fn();
		const fakeThis = Object.create(InteractiveMode.prototype) as {
			agentConnection: { getCommands(): Promise<never> };
			connectionCommands: unknown[];
			setupAutocompleteProvider(): void;
			refreshCommandCatalogForCurrentSession(): Promise<void>;
		};
		fakeThis.agentConnection = {
			getCommands: vi.fn(async () => {
				throw new Error("catalog unavailable");
			}),
		};
		fakeThis.connectionCommands = [{ name: "stale-command" }];
		fakeThis.setupAutocompleteProvider = setupAutocompleteProvider;

		await expect(fakeThis.refreshCommandCatalogForCurrentSession()).resolves.toBeUndefined();

		expect(fakeThis.connectionCommands).toEqual([]);
		expect(setupAutocompleteProvider).toHaveBeenCalledOnce();
	});
});

describe("InteractiveMode model catalog staleness", () => {
	type CatalogHarness = {
		agentConnection: {
			getModelCatalog: () => Promise<AgentConnectionModelCatalog>;
			getState: () => Promise<AgentConnectionState>;
			getCommands: () => Promise<unknown[]>;
			getResourceSnapshot: () => Promise<unknown>;
		};
		connectionCommands: unknown[];
		connectionResourceSnapshot: unknown;
		connectionModelCatalog: AgentConnectionModel[];
		connectionConfiguredProviders: Set<string>;
		connectionModelsFetchedAt: number;
		connectionModelsRefreshVersion: number;
		connectionModelsRefreshInFlight: { version: number; promise: Promise<AgentConnectionModel[]> } | undefined;
		uiServices: { modelRegistry: ModelRegistry };
		getScopedModelState(): AgentConnectionState["scopedModels"];
		applyConnectionStateSnapshot(state: AgentConnectionState): void;
		getCachedModelCandidates(): AgentConnectionModel[];
		getAvailableConnectionModels(): AgentConnectionModel[];
		getConnectionAvailableModels(): Promise<AgentConnectionModel[]>;
		findExactModelMatch(searchTerm: string): Promise<AgentConnectionModel | undefined>;
		refreshConnectionCatalog(): Promise<void>;
	};

	const createModel = (provider: string, id: string): AgentConnectionModel =>
		({
			provider,
			id,
			name: id,
			cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
		}) as AgentConnectionModel;

	function createCatalogHarness(
		options: {
			connectionModels?: AgentConnectionModel[];
			catalogModels?: AgentConnectionModel[];
			registryModels?: AgentConnectionModel[];
			fetched?: boolean;
			scopedModels?: AgentConnectionState["scopedModels"];
			getModelCatalog?: () => Promise<AgentConnectionModelCatalog>;
			getCommands?: () => Promise<unknown[]>;
		} = {},
	): CatalogHarness {
		const connectionModels = options.connectionModels ?? [];
		const catalogModels = options.catalogModels ?? connectionModels;
		const registryModels = options.registryModels ?? [];
		const modelRegistry = {
			authStorage: AuthStorage.inMemory(),
			refresh: vi.fn(),
			getError: vi.fn(() => undefined),
			getAvailable: vi.fn(() => registryModels),
			hasConfiguredAuth: vi.fn(() => false),
			getProviderAuthStatus: vi.fn(() => ({ configured: false })),
			find: vi.fn((provider: string, modelId: string) =>
				registryModels.find((model) => model.provider === provider && model.id === modelId),
			),
		} as unknown as ModelRegistry;
		const fakeThis = Object.create(InteractiveMode.prototype) as CatalogHarness;
		fakeThis.agentConnection = {
			getModelCatalog:
				options.getModelCatalog ??
				vi.fn(async () => ({
					models: catalogModels,
					configuredProviders: catalogModels.map((model) => model.provider),
				})),
			getState: vi.fn(async () => createConnectionState()),
			getCommands: options.getCommands ?? vi.fn(async () => []),
			getResourceSnapshot: vi.fn(async () => ({})),
			setModel: vi.fn(async () => {}),
		} as never;
		fakeThis.connectionCommands = [];
		fakeThis.connectionResourceSnapshot = undefined;
		fakeThis.connectionModelCatalog = [...connectionModels];
		fakeThis.connectionConfiguredProviders = new Set(connectionModels.map((model) => model.provider));
		fakeThis.connectionModelsFetchedAt = options.fetched ? Date.now() : 0;
		fakeThis.connectionModelsRefreshVersion = 0;
		fakeThis.connectionModelsRefreshInFlight = undefined;
		fakeThis.uiServices = { modelRegistry };
		fakeThis.getScopedModelState = vi.fn(() => options.scopedModels ?? []);
		fakeThis.applyConnectionStateSnapshot = vi.fn();
		return fakeThis;
	}

	test.each([
		{
			label: "refreshes cached candidates for an exact model miss",
			cached: ["alpha"],
			fetched: true,
			registry: [] as string[],
			catalog: ["beta"],
			search: "beta",
			expected: "beta" as string | undefined,
		},
		{
			label: "does not exact-match a local fallback before the daemon catalog loads",
			cached: [] as string[],
			fetched: false,
			registry: ["local-only"],
			catalog: [] as string[],
			search: "local-only",
			expected: undefined as string | undefined,
		},
	])("$label", async ({ cached, fetched, registry, catalog, search, expected }) => {
		const harness = createCatalogHarness({
			connectionModels: cached.map((id) => createModel("openai", id)),
			catalogModels: catalog.map((id) => createModel("openai", id)),
			registryModels: registry.map((id) => createModel("openai", id)),
			fetched,
		});

		await expect(harness.findExactModelMatch(search)).resolves.toEqual(
			expected === undefined ? undefined : expect.objectContaining({ id: expected }),
		);
		expect(harness.agentConnection.getModelCatalog).toHaveBeenCalledTimes(1);
	});

	test("keeps local fallback models out of the cached candidates", () => {
		const harness = createCatalogHarness({ registryModels: [createModel("openai", "local-only")] });

		expect(harness.getCachedModelCandidates()).toEqual([]);
	});

	test("keeps cached daemon models visible with scoped models without refetching", async () => {
		const scoped = createModel("openai", "scoped");
		const cached = createModel("anthropic", "catalog");
		const harness = createCatalogHarness({
			connectionModels: [cached],
			fetched: true,
			scopedModels: [{ model: scoped }],
		});

		expect(harness.getCachedModelCandidates()).toEqual([scoped, cached]);
		await expect(harness.findExactModelMatch("catalog")).resolves.toEqual(cached);
		expect(harness.agentConnection.getModelCatalog).not.toHaveBeenCalled();
	});

	test("does not let a stale model refresh overwrite a newer catalog refresh", async () => {
		const oldModel = createModel("openai", "old");
		const freshModel = createModel("openai", "fresh");
		const oldModels = createDeferred<AgentConnectionModelCatalog>();
		const getModelCatalog = vi
			.fn<() => Promise<AgentConnectionModelCatalog>>()
			.mockImplementationOnce(() => oldModels.promise)
			.mockImplementationOnce(async () => ({ models: [freshModel], configuredProviders: [freshModel.provider] }));
		const harness = createCatalogHarness({ getModelCatalog });

		const staleRefresh = harness.getConnectionAvailableModels();
		await harness.refreshConnectionCatalog();
		oldModels.resolve({ models: [oldModel], configuredProviders: [oldModel.provider] });

		await expect(staleRefresh).resolves.toEqual([freshModel]);
		expect(harness.getAvailableConnectionModels()).toEqual([freshModel]);
	});

	test("keeps the refreshed model catalog when the command catalog fails", async () => {
		const cachedModel = createModel("openai", "cached");
		const freshModel = createModel("openai", "fresh");
		const harness = createCatalogHarness({
			connectionModels: [cachedModel],
			catalogModels: [freshModel],
			fetched: true,
			getCommands: vi.fn(async () => {
				throw new Error("commands unavailable");
			}),
		});

		await expect(harness.refreshConnectionCatalog()).resolves.toBeUndefined();

		expect(harness.connectionCommands).toEqual([]);
		expect(harness.getAvailableConnectionModels()).toEqual([expect.objectContaining({ id: "fresh" })]);
		expect(harness.connectionModelsFetchedAt).toBeGreaterThan(0);
	});
});

describe("InteractiveMode live context usage", () => {
	type LiveContextHarness = {
		connectionState: Pick<AgentConnectionState, "contextUsage"> | undefined;
		activityTracker: { getStatus(): { tokens: number } };
		isAgentStreaming(): boolean;
		contextUsageTokenBaseline: number;
		getConnectionContextUsage(): AgentConnectionState["contextUsage"];
	};
	const prototype = InteractiveMode.prototype as unknown as LiveContextHarness;

	function createHarness(
		opts: { streaming?: boolean; inFlight?: number; baseline?: number } = {},
	): LiveContextHarness {
		const fakeThis = Object.create(InteractiveMode.prototype) as LiveContextHarness;
		fakeThis.connectionState = { contextUsage: undefined };
		fakeThis.activityTracker = { getStatus: () => ({ tokens: opts.inFlight ?? 0 }) };
		fakeThis.isAgentStreaming = () => opts.streaming ?? false;
		fakeThis.contextUsageTokenBaseline = opts.baseline ?? 0;
		return fakeThis;
	}

	const SNAPSHOT = { contextWindow: 100_000, tokens: 42_000, percent: 42 };

	test.each([
		// Idle sessions report the daemon snapshot verbatim.
		{ label: "returns the snapshot verbatim when idle", opts: {}, snapshot: SNAPSHOT, expected: SNAPSHOT },
		{
			label: "adds in-flight streaming output to the snapshot baseline while streaming",
			opts: { streaming: true, inFlight: 3_000 },
			snapshot: SNAPSHOT,
			expected: { contextWindow: 100_000, tokens: 45_000, percent: 45 },
		},
		{
			// Tracker holds 5k from a failed attempt (baseline), now 6k after 1k of the retry:
			// only the 1k generated since the refresh counts as in-flight.
			label: "only adds output beyond the refresh baseline (auto-retry does not double count)",
			opts: { streaming: true, inFlight: 6_000, baseline: 5_000 },
			snapshot: SNAPSHOT,
			expected: { contextWindow: 100_000, tokens: 43_000, percent: 43 },
		},
		{
			label: "does not add in-flight output when not streaming",
			opts: { streaming: false, inFlight: 3_000 },
			snapshot: SNAPSHOT,
			expected: SNAPSHOT,
		},
		{
			label: "passes through an unknown (post-compaction) snapshot without inflating it",
			opts: { streaming: true, inFlight: 3_000 },
			snapshot: { contextWindow: 100_000, tokens: null, percent: null },
			expected: { contextWindow: 100_000, tokens: null, percent: null },
		},
		{
			label: "returns undefined when there is no snapshot yet",
			opts: { streaming: true, inFlight: 3_000 },
			snapshot: undefined,
			expected: undefined,
		},
	])("$label", ({ opts, snapshot, expected }) => {
		const fakeThis = createHarness(opts);
		fakeThis.connectionState = { contextUsage: snapshot as AgentConnectionState["contextUsage"] };

		expect(prototype.getConnectionContextUsage.call(fakeThis)).toEqual(expected);
	});

	type RefreshHarness = {
		agentConnection: { getSessionStats(): Promise<{ contextUsage: unknown } | undefined> };
		connectionState: { sessionId?: string; contextUsage?: unknown };
		activityTracker: { getStatus(): { tokens: number } };
		contextUsageTokenBaseline: number;
		contextUsageRefresh: { generation: number; lastSuccessGeneration: number };
		patchConnectionState(patch: Record<string, unknown>): void;
		refreshConnectionContextUsage(): Promise<void>;
	};
	const refresh = (InteractiveMode.prototype as unknown as RefreshHarness).refreshConnectionContextUsage;

	function createRefreshHarness(
		getSessionStats: RefreshHarness["agentConnection"]["getSessionStats"],
	): RefreshHarness & { patched: Record<string, unknown>[] } {
		const fakeThis = Object.create(InteractiveMode.prototype) as RefreshHarness & {
			patched: Record<string, unknown>[];
		};
		fakeThis.patched = [];
		fakeThis.activityTracker = { getStatus: () => ({ tokens: 0 }) };
		fakeThis.contextUsageTokenBaseline = 0;
		fakeThis.contextUsageRefresh = { generation: 0, lastSuccessGeneration: 0 };
		fakeThis.connectionState = { sessionId: "session-A", contextUsage: undefined };
		fakeThis.patchConnectionState = (patch) => fakeThis.patched.push(patch);
		fakeThis.agentConnection = { getSessionStats };
		return fakeThis;
	}

	test("refreshConnectionContextUsage drops stale stats after a session switch and applies the next refresh", async () => {
		const stale = createDeferred<{ contextUsage: unknown }>();
		const freshContextUsage = { contextWindow: 200_000, tokens: 20_000, percent: 10 };
		const getSessionStats = vi
			.fn<RefreshHarness["agentConnection"]["getSessionStats"]>()
			.mockImplementationOnce(() => stale.promise)
			.mockResolvedValueOnce({ contextUsage: freshContextUsage });
		const fakeThis = createRefreshHarness(getSessionStats);

		const staleRefresh = refresh.call(fakeThis);
		await Promise.resolve();
		fakeThis.connectionState = { sessionId: "session-B", contextUsage: undefined };
		stale.resolve({ contextUsage: { contextWindow: 100_000, tokens: 50_000, percent: 50 } });
		await staleRefresh;

		// Stats belonged to session-A; the next refresh for session-B must still apply normally.
		expect(fakeThis.patched).toEqual([]);
		await refresh.call(fakeThis);
		expect(fakeThis.patched).toEqual([{ contextUsage: freshContextUsage }]);
		expect(getSessionStats).toHaveBeenCalledTimes(2);
	});

	test("refreshConnectionContextUsage keeps a newer successful same-session response", async () => {
		const first = createDeferred<{ contextUsage: unknown }>();
		const second = createDeferred<{ contextUsage: unknown }>();
		let request = 0;
		const fakeThis = createRefreshHarness(() => (++request === 1 ? first.promise : second.promise));

		const olderRefresh = refresh.call(fakeThis);
		const newerRefresh = refresh.call(fakeThis);
		second.resolve({ contextUsage: { tokens: 10, contextWindow: 100, percent: 10 } });
		await newerRefresh;
		first.resolve({ contextUsage: { tokens: 90, contextWindow: 100, percent: 90 } });
		await olderRefresh;

		expect(fakeThis.patched).toEqual([{ contextUsage: { tokens: 10, contextWindow: 100, percent: 10 } }]);
	});

	test.each(["failure", "no stats"] as const)(
		"refreshConnectionContextUsage lets an older successful response survive a newer %s",
		async (newerResult) => {
			const first = createDeferred<{ contextUsage: unknown }>();
			let request = 0;
			const fakeThis = createRefreshHarness(() => {
				if (++request === 1) return first.promise;
				return newerResult === "failure"
					? Promise.reject(new Error("stats unavailable"))
					: Promise.resolve(undefined);
			});

			const olderRefresh = refresh.call(fakeThis);
			await refresh.call(fakeThis);
			first.resolve({ contextUsage: { tokens: 90, contextWindow: 100, percent: 90 } });
			await olderRefresh;

			expect(fakeThis.patched).toEqual([{ contextUsage: { tokens: 90, contextWindow: 100, percent: 90 } }]);
		},
	);
});

describe("InteractiveMode Fast mode concurrency", () => {
	type FastCommandContext = {
		connectionState?: { sessionId: string; serviceTier: ServiceTier; thinkingLevel: ThinkingLevel };
		serviceTierChangeQueue: Promise<void>;
		agentConnection: {
			setServiceTier: (serviceTier: ServiceTier) => Promise<void>;
			getState: () => Promise<{ sessionId: string; serviceTier: ServiceTier }>;
		};
		footer: { invalidate: () => void };
		subagentSummaryLine: { invalidate: () => void };
		showStatus: (message: string) => void;
		showError: (message: string) => void;
		patchConnectionState: (patch: Record<string, unknown>) => void;
		getCurrentModel: () => Model<Api> | undefined;
		currentModelSupportsFastMode: () => boolean;
		getConnectionContextUsage: () => undefined;
		getAvailableServiceTiers: () => ServiceTier[];
		enqueueServiceTierChange: (
			computeTier: () => ServiceTier | undefined,
			formatStatus: (t: ServiceTier) => string,
		) => void;
	};

	type FastInteractiveModePrototype = {
		currentModelSupportsFastMode(this: FastCommandContext): boolean;
		handleFastCommand(this: FastCommandContext): void;
		handleTierCommand(this: FastCommandContext, arg: string): void;
		getAvailableServiceTiers(this: FastCommandContext): ServiceTier[];
		enqueueServiceTierChange(
			this: FastCommandContext,
			computeTier: () => ServiceTier | undefined,
			formatStatus: (serviceTier: ServiceTier) => string,
		): void;
		getModelContextLabel(this: FastCommandContext, maxWidth: number): string;
	};

	const fastInteractiveModePrototype = InteractiveMode.prototype as unknown as FastInteractiveModePrototype;

	function testModel(provider: string, id: string, api: Api): Model<Api> {
		return {
			id,
			name: id,
			api,
			provider,
			baseUrl: "https://example.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000,
			maxTokens: 100,
		};
	}

	function makeFastContext(model: Model<Api> = testModel("openai-codex", "gpt-5.5", "openai-codex-responses")) {
		const context: FastCommandContext = {
			connectionState: { sessionId: "session-1", serviceTier: "default", thinkingLevel: "high" },
			serviceTierChangeQueue: Promise.resolve(),
			agentConnection: undefined as never,
			footer: { invalidate: vi.fn() },
			subagentSummaryLine: { invalidate: vi.fn() },
			showStatus: vi.fn(),
			showError: vi.fn(),
			patchConnectionState: vi.fn((patch: Record<string, unknown>) => {
				context.connectionState = { ...context.connectionState, ...patch } as FastCommandContext["connectionState"];
			}),
			getCurrentModel: () => model,
			getConnectionContextUsage: () => undefined,
			currentModelSupportsFastMode: () => fastInteractiveModePrototype.currentModelSupportsFastMode.call(context),
			getAvailableServiceTiers: () => fastInteractiveModePrototype.getAvailableServiceTiers.call(context),
			enqueueServiceTierChange: (computeTier, formatStatus) =>
				fastInteractiveModePrototype.enqueueServiceTierChange.call(context, computeTier, formatStatus),
		};
		context.agentConnection = {
			setServiceTier: vi.fn(async (serviceTier) => {
				context.connectionState = { ...context.connectionState!, serviceTier };
			}),
			getState: vi.fn(async () => ({
				sessionId: context.connectionState!.sessionId,
				serviceTier: context.connectionState!.serviceTier,
			})),
		};
		return context;
	}

	test("serializes rapid toggles and applies both results in order", async () => {
		const context = makeFastContext();
		const firstToggle = createDeferred<void>();
		let toggleCall = 0;
		context.agentConnection.setServiceTier = vi.fn(async (serviceTier) => {
			toggleCall += 1;
			if (toggleCall === 1) await firstToggle.promise;
			context.connectionState = { ...context.connectionState!, serviceTier };
		});

		fastInteractiveModePrototype.handleFastCommand.call(context);
		fastInteractiveModePrototype.handleFastCommand.call(context);
		await Promise.resolve();

		expect(context.agentConnection.setServiceTier).toHaveBeenCalledOnce();
		expect(context.agentConnection.setServiceTier).toHaveBeenCalledWith("priority");

		firstToggle.resolve();
		await context.serviceTierChangeQueue;

		expect(context.agentConnection.setServiceTier).toHaveBeenNthCalledWith(1, "priority");
		expect(context.agentConnection.setServiceTier).toHaveBeenNthCalledWith(2, "default");
		expect(context.patchConnectionState).toHaveBeenNthCalledWith(1, { serviceTier: "priority" });
		expect(context.patchConnectionState).toHaveBeenNthCalledWith(2, { serviceTier: "default" });
		expect(context.showStatus).toHaveBeenNthCalledWith(1, "Fast mode: on");
		expect(context.showStatus).toHaveBeenNthCalledWith(2, "Fast mode: off");
		expect(context.connectionState?.serviceTier).toBe("default");
	});
	test("drops a queued toggle after switching sessions", async () => {
		let releaseQueue!: () => void;
		const context = makeFastContext();
		const originalConnection = context.agentConnection;
		context.serviceTierChangeQueue = new Promise<void>((resolve) => {
			releaseQueue = resolve;
		});

		fastInteractiveModePrototype.handleFastCommand.call(context);
		context.agentConnection = {
			setServiceTier: vi.fn(async () => {}),
			getState: vi.fn(
				async (): Promise<{ sessionId: string; serviceTier: ServiceTier }> => ({
					sessionId: "session-2",
					serviceTier: "default",
				}),
			),
		};
		context.connectionState = { sessionId: "session-2", serviceTier: "default", thinkingLevel: "high" };
		releaseQueue();
		await context.serviceTierChangeQueue;

		expect(originalConnection.setServiceTier).not.toHaveBeenCalled();
		expect(context.agentConnection.setServiceTier).not.toHaveBeenCalled();
	});
	test("does not apply an in-flight toggle result to a replacement session", async () => {
		const toggleStarted = createDeferred<void>();
		const finishToggle = createDeferred<void>();
		const context = makeFastContext();
		const originalConnection = context.agentConnection;
		originalConnection.setServiceTier = vi.fn(() => {
			toggleStarted.resolve();
			return finishToggle.promise;
		});

		fastInteractiveModePrototype.handleFastCommand.call(context);
		await toggleStarted.promise;
		expect(originalConnection.setServiceTier).toHaveBeenCalledWith("priority");

		context.agentConnection = {
			setServiceTier: vi.fn(async () => {}),
			getState: vi.fn(
				async (): Promise<{ sessionId: string; serviceTier: ServiceTier }> => ({
					sessionId: "session-2",
					serviceTier: "default",
				}),
			),
		};
		context.connectionState = { sessionId: "session-2", serviceTier: "default", thinkingLevel: "high" };
		finishToggle.resolve();
		await context.serviceTierChangeQueue;

		expect(context.patchConnectionState).not.toHaveBeenCalled();
		expect(context.showStatus).not.toHaveBeenCalled();
	});

	test.each([
		["openai", "openai-responses", true],
		["openai-codex", "openai-codex-responses", false],
	] as const)("/tier flex on $0 reaches the connection: $2", async (provider, api, reaches) => {
		const context = makeFastContext(testModel(provider, "gpt-5.5", api));

		fastInteractiveModePrototype.handleTierCommand.call(context, "flex");
		await context.serviceTierChangeQueue;

		if (reaches) {
			expect(context.agentConnection.setServiceTier).toHaveBeenCalledWith("flex");
			expect(context.patchConnectionState).toHaveBeenCalledWith({ serviceTier: "flex" });
			expect(context.showError).not.toHaveBeenCalled();
		} else {
			expect(context.agentConnection.setServiceTier).not.toHaveBeenCalled();
			expect(context.patchConnectionState).not.toHaveBeenCalled();
			expect(context.showError).toHaveBeenCalledOnce();
		}
	});
});

describe("InteractiveMode extension dialog ownership", () => {
	class TestComponent extends Text {
		focused = false;
		draftText = "draft";
		inputs: string[] = [];
		dispose = vi.fn();
		getText(): string {
			return this.draftText;
		}
		setText(text: string): void {
			this.draftText = text;
		}
		handleInput(data: string): void {
			this.inputs.push(data);
		}
	}

	type DialogHarness = {
		editor: TestComponent;
		editorContainer: Container;
		ui: TUI;
		terminal: VirtualTerminal;
		extensionDialogs: Component[];
		extensionOverlays: Map<OverlayHandle, () => void>;
		openDialogs: { title: string }[];
		sendRunNotification: ReturnType<typeof vi.fn>;
		showExtensionSelector(
			title: string,
			options: string[],
			opts?: ExtensionUIDialogOptions,
		): Promise<string | undefined>;
		showExtensionConfirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean>;
		showExtensionInput(
			title: string,
			placeholder?: string,
			opts?: ExtensionUIDialogOptions,
		): Promise<string | undefined>;
		showExtensionEditor(title: string, prefill?: string): Promise<string | undefined>;
		showExtensionCustom<T>(
			factory: (
				tui: TUI,
				theme: unknown,
				keybindings: unknown,
				done: (result: T) => void,
			) => Component | Promise<Component>,
			options?: { overlay?: boolean; onHandle?: (handle: OverlayHandle) => void },
		): Promise<T>;
		showQuestionnaire(form: QuestionnaireForm, signal?: AbortSignal): Promise<QuestionnaireOutcome>;
		resetExtensionUI(): void;
	};
	const contexts: DialogHarness[] = [];

	function createDialogContext(): DialogHarness {
		const terminal = new VirtualTerminal(80, 24);
		const ui = new TUI(terminal);
		vi.spyOn(ui, "requestRender").mockImplementation(() => {});
		const editor = new TestComponent("EDITOR");
		const editorContainer = new Container();
		editorContainer.addChild(editor);
		ui.addChild(editorContainer);
		ui.setFocus(editor);
		ui.start();
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			editor,
			defaultEditor: editor,
			editorContainer,
			ui,
			terminal,
			keybindings: KeybindingsManager.create(),
			extensionDialogs: [],
			extensionOverlays: new Map(),
			openDialogs: [],
			runStatus: { state: "working" },
			sendRunNotification: vi.fn(),
			reportProgramStatus: vi.fn(),
			inlineAuthPanelClosers: [],
			cancelActiveConnectionExtensionUiRequests: vi.fn(),
			closeHeartbeatManager: vi.fn(),
			clearExtensionTerminalInputListeners: vi.fn(),
			setExtensionFooter: vi.fn(),
			setExtensionHeader: vi.fn(),
			clearExtensionWidgets: vi.fn(),
			footerDataProvider: { clearExtensionStatuses: vi.fn() },
			footer: { invalidate: vi.fn() },
			setCustomEditorComponent: vi.fn(),
			setupAutocompleteProvider: vi.fn(),
			updateTerminalTitle: vi.fn(),
			refreshTopBarCost: vi.fn(),
			setWorkingIndicator: vi.fn(),
		});
		contexts.push(context);
		return context;
	}

	function visible(context: DialogHarness): Component {
		expect(context.editorContainer.children).toHaveLength(1);
		return context.editorContainer.children[0]!;
	}

	function expectVisible(context: DialogHarness, title: string): void {
		expect(renderAll(context.editorContainer)).toContain(title);
	}

	beforeAll(() => initTheme("dark"));
	afterEach(() => {
		for (const context of contexts.splice(0)) context.ui.stop();
	});

	test("focuses the manage tray from a draft and restores the editor after a narrow resize", () => {
		const context = createDialogContext();
		const keys = new KeybindingsManager();
		const editor = new CustomEditor(context.ui, getEditorTheme(), keys);
		editor.setText("keep this draft");
		context.editorContainer.clear();
		context.editorContainer.addChild(editor);
		context.ui.setFocus(editor);
		const mode = Object.assign(context, {
			editor,
			defaultEditor: editor,
			keybindings: keys,
			options: { returnToAgentsView: true },
			connectionState: createConnectionState({ deferredQuestionnaireCount: 1 }),
			subagentSnapshots: new Map([
				["child", { id: "child", label: "child", status: "running", sessionDir: "/tmp/child" }],
			]),
			getTrayOverrideLabel: vi.fn<() => string | undefined>(),
			openDeferredQuestions: vi.fn(),
			openScopedAgentsView: vi.fn(),
		}) as unknown as {
			setupKeyHandlers(): void;
			updateSubagentSummaryLine(): void;
			isInlinePickerOpen(): boolean;
			focusEditor(): void;
			getTrayOverrideLabel: ReturnType<typeof vi.fn<() => string | undefined>>;
			openDeferredQuestions: () => void;
			openScopedAgentsView: () => void;
			subagentSummaryLine: SubagentSummaryLine;
		};
		const tray = new SubagentSummaryLine(undefined, undefined, mode.getTrayOverrideLabel, () =>
			mode.isInlinePickerOpen(),
		);
		tray.onCancel = () => mode.focusEditor();
		mode.subagentSummaryLine = tray;
		mode.setupKeyHandlers();
		mode.updateSubagentSummaryLine();
		mode.getTrayOverrideLabel.mockReturnValueOnce("to queue message");
		editor.handleInput("\x1ba");
		expect(editor.focused).toBe(true);
		editor.handleInput("\x1b[B");
		expect(tray.focused).toBe(true);
		tray.handleInput("\r");
		expect(mode.openScopedAgentsView).toHaveBeenCalledOnce();
		mode.focusEditor();
		editor.handleInput("\x1ba");
		expect(tray.focused).toBe(true);
		tray.handleInput("\x1b[C");
		tray.handleInput("\r");
		expect(mode.openDeferredQuestions).toHaveBeenCalledOnce();
		tray.render(2);
		expect(editor.focused).toBe(true);
		expect(editor.getText()).toBe("keep this draft");
	});

	const questionFixture = {
		openedId: "open",
		formKey: "form",
		completed: 0,
		questions: [
			{
				id: "scope",
				label: "Scope",
				prompt: "Choose scope",
				options: [{ value: "small", label: "Small" }],
				allowOther: false,
			},
		],
	};

	const longQuestion = {
		...questionFixture.questions[0]!,
		options: ["Small", "Medium", "Large", "Huge"].map((label) => ({ value: label, label })),
	};

	function openQuestions(forms: OpenQuestionnaire[] = [questionFixture]) {
		const context = createDialogContext();
		const sent = createDeferred<void>();
		const started = createDeferred<void>();
		const prompt = vi.fn(() => {
			started.resolve();
			return sent.promise;
		});
		const resolveDeferredQuestionnaire = vi.fn(async () => {});
		const agentConnection = {
			prompt,
			resolveDeferredQuestionnaire,
			listDeferredQuestionnaires: vi.fn(async () => ({
				sessionId: "session",
				leafId: "latest",
				forms,
			})),
		};
		const tray = new Container();
		tray.addChild(new Text("MANAGE TRAY", 0, 0));
		const mode = Object.assign(context, {
			agentConnection,
			recapContainer: new Container(),
			subagentSummaryLine: tray,
			deferredQuestionsContainer: new Container(),
			deferredQuestionnaireReplies: new Map(),
			footerSlot: new Container(),
			isInitialized: true,
			options: {},
			connectionState: createConnectionState({ messageCount: 1 }),
			queueSelection: new QueueSelection(),
			chatContainer: new Container(),
			activityTracker: { handleEvent: vi.fn() },
			updateWorkingLoaderMessage: vi.fn(),
			updateSubagentSummaryLine: vi.fn(),
			inputSubmissionGeneration: 0,
			inputSubmissionsPending: 0,
			pendingPromptStashReleases: [],
			promptStashState: {},
			pastedImages: new Map(),
			flushPendingBashComponents: vi.fn(),
			clearSideQuestion: vi.fn(),
			clearShortcutGuide: vi.fn(),
			snapshotPromptStash: (text: string) => ({ text }),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
		}) as unknown as DialogHarness & {
			openDeferredQuestions(): void;
			chatContainer: Container;
			getPromptDockComponents(): Component[];
			deferredQuestionsPanel: DeferredQuestionsPanel;
			handleEvent(event: AgentConnectionSessionEvent): Promise<void>;
			setupEditorSubmitHandler(): void;
			defaultEditor: { onSubmit(text: string): Promise<void> };
			showError: ReturnType<typeof vi.fn>;
		};
		mode.setupEditorSubmitHandler();
		mode.openDeferredQuestions();
		const deliver = (text: string) =>
			mode.handleEvent({
				type: "message_end",
				message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
			});
		return { mode, sent, started, deliver, agentConnection, ...agentConnection };
	}

	test("PR #155 Questions renders a frame below the editor and manage tray", async () => {
		const { mode } = openQuestions();
		await mode.deferredQuestionsPanel.refresh();
		const rows = mode
			.getPromptDockComponents()
			.flatMap((part) => part.render(80))
			.map(stripAnsi);
		const editor = rows.findIndex((line) => line.includes("EDITOR"));
		const tray = rows.findIndex((line) => line.includes("MANAGE TRAY"));
		const title = rows.findIndex((line) => line.includes("Deferred questions"));
		expect(editor).toBeGreaterThanOrEqual(0);
		expect(tray).toBeGreaterThan(editor);
		expect(title).toBeGreaterThan(tray);
		expect(rows[title - 1]).toMatch(/^─+$/);
		expect(rows.at(-1)).toMatch(/^─+$/);
		expect(mode.ui.hasOverlay()).toBe(false);
	});

	test("PR #155 Questions pages instead of scrolling the fullscreen chat while focused", async () => {
		const { mode } = openQuestions([{ ...questionFixture, questions: [longQuestion] }]);
		const { ui, terminal, chatContainer, deferredQuestionsPanel: panel } = mode;
		await panel.refresh("open");
		chatContainer.addChild(new Text("Chat history\n".repeat(60), 0, 0));
		const dock = new Container();
		for (const component of mode.getPromptDockComponents()) dock.addChild(component);
		ui.enterFullscreen({ scroll: [chatContainer], dock });
		vi.mocked(ui.requestRender).mockRestore();
		ui.requestRender(true);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		ui.scrollBy(-10);
		const chatBefore = ui.getScrollInfo();
		const detail = () => panel.render(80).map(stripAnsi).join("\n");
		const firstPage = detail();
		expect(firstPage).not.toContain("Huge");

		terminal.sendInput("\x1b[6~");
		expect.soft(detail()).toContain("Huge");
		expect.soft(ui.getScrollInfo()).toEqual(chatBefore);
		terminal.sendInput("\x1b[5~");
		expect(detail()).toBe(firstPage);
		expect.soft(ui.getScrollInfo()).toEqual(chatBefore);

		ui.setFocus(mode.editor);
		terminal.sendInput("\x1b[5~");
		expect(ui.getScrollInfo()!.linesBelow).toBeGreaterThan(chatBefore!.linesBelow);
		mode.openDeferredQuestions();
		terminal.sendInput("\x1b");
		terminal.sendInput("\x1b");
		expect(mode.deferredQuestionsPanel).toBeUndefined();
		const afterClose = ui.getScrollInfo();
		terminal.sendInput("\x1b[5~");
		expect(ui.getScrollInfo()!.linesBelow).toBeGreaterThan(afterClose!.linesBelow);
	});

	test("PR #155 Questions shows age, questions and ordered actions without agent context", async () => {
		const panel = new DeferredQuestionsPanel(
			{
				listDeferredQuestionnaires: async () => ({
					sessionId: "session",
					leafId: "latest",
					forms: [
						{
							...questionFixture,
							questions: [longQuestion],
							completed: 1,
							context: {
								askedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
								message: "## Compare options",
								messageShortened: true,
							},
						},
					],
				}),
				resolveDeferredQuestionnaire: vi.fn(),
			},
			() => {},
			() => 24,
			vi.fn(),
			vi.fn(),
		);
		try {
			await panel.refresh();
			const list = panel.render(80).map(stripAnsi).join("\n");
			expect(list).toMatch(/Scope.*asked 12 min ago/);
			await panel.refresh("open");
			const detail = panel.render(80).map(stripAnsi);
			expect(detail.join("\n")).not.toMatch(/Compare options|Message shortened|Open as Markdown|answers? saved/);
			const ordered = ["Choose scope", "Small", "Reply", "Discuss in chat", "Mark answered", "Dismiss"].map((text) =>
				detail.findIndex((line) => line.includes(text)),
			);
			expect(ordered[0]).toBeGreaterThanOrEqual(0);
			for (let i = 1; i < ordered.length; i++) expect(ordered[i]).toBeGreaterThan(ordered[i - 1]);
			expect(detail.join("\n")).not.toContain("Huge");
			panel.handleInput("\x1b[6~");
			expect(panel.render(80).map(stripAnsi).join("\n")).toContain("Huge");
			panel.handleInput("\x1b[5~");
			expect(panel.render(80).map(stripAnsi)).toEqual(detail);
		} finally {
			panel.dispose();
		}
	});

	test("PR #155 Questions can regain focus after an inline extension dialog closes", async () => {
		const { mode } = openQuestions();
		const panel = mode.deferredQuestionsPanel;
		await panel.refresh();
		expect(panel.focused).toBe(true);
		const dialog = mode.showExtensionSelector("Pick one", ["One"]);
		expect(panel.focused).toBe(false);
		mode.terminal.sendInput("\r");
		await dialog;
		mode.openDeferredQuestions();
		expect(panel.focused).toBe(true);
		mode.terminal.sendInput("\x1b");
		expect(mode.deferredQuestionsPanel).toBeUndefined();
		expect(mode.editor.focused).toBe(true);
	});

	test("PR #155 Questions Discuss prefills the same reply reference and closes only on delivery", async () => {
		const { mode, sent, prompt, deliver, resolveDeferredQuestionnaire } = openQuestions();
		await mode.deferredQuestionsPanel.refresh("open");
		mode.deferredQuestionsPanel.handleInput("\x1b[B");
		mode.deferredQuestionsPanel.handleInput("\r");
		const discussion = "Re: Scope [open] — walk me through this decision again in chat.\n\ndraft";
		expect(mode.editor.getText()).toBe(discussion);
		expect(prompt).not.toHaveBeenCalled();
		sent.resolve();
		await mode.defaultEditor.onSubmit(discussion);
		expect(prompt).toHaveBeenCalledWith(discussion, expect.objectContaining({ queueIfBusy: true }));
		expect(resolveDeferredQuestionnaire).not.toHaveBeenCalled();
		await deliver(discussion);
		expect(resolveDeferredQuestionnaire).toHaveBeenCalledExactlyOnceWith({
			sessionId: "session",
			leafId: "latest",
			openedId: "open",
			resolution: "answered",
		});
	});

	test("PR #155 Questions Reply waits for side bash without discarding the draft", async () => {
		const { mode, sent, prompt } = openQuestions();
		await mode.deferredQuestionsPanel.refresh("open");
		mode.deferredQuestionsPanel.handleInput("\r");
		const text = mode.editor.getText();
		const showWarning = vi.fn();
		const clearSideQuestion = vi.fn();
		Object.assign(mode, {
			sideQuestionComponent: {},
			sideQuestionBash: { runId: "bash" },
			showWarning,
			clearSideQuestion,
		});
		mode.editor.setText("");
		sent.resolve();
		await mode.defaultEditor.onSubmit(text);
		expect(mode.editor.getText()).toBe(text);
		expect(showWarning).toHaveBeenCalledOnce();
		expect(clearSideQuestion).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
	});

	test.each([
		"queued then delivered",
		"queued then deleted",
		"queued then edited",
		"reference removed",
		"send rejected",
		"form closed elsewhere",
		"branch changed",
		"UI reset",
	] as const)("PR #155 Questions Reply handles a %s submission", async (scenario) => {
		const { mode, sent, started, prompt, deliver, resolveDeferredQuestionnaire, listDeferredQuestionnaires } =
			openQuestions();
		await mode.deferredQuestionsPanel.refresh("open");
		mode.deferredQuestionsPanel.handleInput("\r");
		expect(mode.editor.focused).toBe(true);
		expect(mode.editor.getText()).toBe("Re: Scope [open] — draft");
		expect(mode.deferredQuestionsPanel).toBeUndefined();
		const reference = mode.editor.getText();
		const text = scenario === "reference removed" ? "draft" : reference;
		const submitting = mode.defaultEditor.onSubmit(text);
		await Promise.race([started.promise, submitting]);
		expect(prompt).toHaveBeenCalledWith(text, expect.objectContaining({ queueIfBusy: true }));
		const reportQueue = (...steering: string[]) =>
			mode.handleEvent({
				type: "session_action_update",
				actions: { queuedCount: steering.length, steering, followUps: [] },
			});
		if (scenario === "send rejected") sent.reject(new Error("send rejected"));
		else {
			if (scenario.startsWith("queued")) await reportQueue(text);
			sent.resolve();
		}
		await submitting;
		expect(resolveDeferredQuestionnaire).not.toHaveBeenCalled();
		if (scenario === "queued then deleted") {
			await reportQueue();
		} else if (scenario === "queued then edited") {
			await reportQueue("edited draft");
			await reportQueue();
			await deliver("edited draft");
		} else if (scenario === "form closed elsewhere") {
			listDeferredQuestionnaires.mockResolvedValue({
				sessionId: "session",
				leafId: "closed",
				forms: [{ ...questionFixture, openedId: "replaced" }],
			});
			await mode.handleEvent({ type: "deferred_questionnaires_changed", count: 1 });
			await deliver(reference);
		} else if (scenario === "branch changed") {
			await mode.handleEvent({ type: "deferred_questionnaires_changed", count: 1, branchChanged: true });
			await deliver(reference);
		} else if (scenario === "UI reset") {
			mode.resetExtensionUI();
			await deliver(reference);
		} else if (scenario !== "send rejected") {
			await deliver(text);
		}
		if (scenario === "queued then delivered") {
			expect(resolveDeferredQuestionnaire).toHaveBeenCalledExactlyOnceWith({
				sessionId: "session",
				leafId: "latest",
				openedId: "open",
				resolution: "answered",
			});
		} else {
			expect(resolveDeferredQuestionnaire).not.toHaveBeenCalled();
			if (scenario === "send rejected") expect(mode.showError).toHaveBeenCalledWith("send rejected");
		}
	});

	test.each(["equal", "different"])(
		"PR #155 queued Questions replies close only their own forms with %s titles",
		async (titles) => {
			const otherForm = {
				...questionFixture,
				openedId: "other",
				formKey: "other-form",
				questions: questionFixture.questions.map((question) => ({
					...question,
					label: titles === "equal" ? question.label : "Timing",
					prompt: "Choose timing",
				})),
			};
			const { mode, sent, deliver, prompt, resolveDeferredQuestionnaire, listDeferredQuestionnaires } =
				openQuestions([questionFixture, otherForm]);
			sent.resolve();
			const queued: string[] = [];
			for (const [index, form] of [questionFixture, otherForm].entries()) {
				mode.openDeferredQuestions();
				await mode.deferredQuestionsPanel.refresh(form.openedId);
				mode.deferredQuestionsPanel.handleInput("\r");
				const text = `${mode.editor.getText().trimEnd()} answer ${index + 1}`;
				await mode.defaultEditor.onSubmit(text);
				expect(prompt).toHaveBeenNthCalledWith(index + 1, text, expect.objectContaining({ queueIfBusy: true }));
				queued.push(text);
				await mode.handleEvent({
					type: "session_action_update",
					actions: { queuedCount: queued.length, steering: queued, followUps: [] },
				});
			}
			expect(resolveDeferredQuestionnaire).not.toHaveBeenCalled();
			await deliver(queued[0]);
			expect(resolveDeferredQuestionnaire).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ openedId: "open", resolution: "answered" }),
			);
			listDeferredQuestionnaires.mockResolvedValue({ sessionId: "session", leafId: "latest", forms: [otherForm] });
			await mode.handleEvent({ type: "deferred_questionnaires_changed", count: 1 });
			await deliver(queued[1]);
			expect(resolveDeferredQuestionnaire).toHaveBeenCalledTimes(2);
			expect(resolveDeferredQuestionnaire).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({ openedId: "other", resolution: "answered" }),
			);
		},
	);

	test("Questions review reads the form without sending anything until an explicit close action", async () => {
		const committed = createDeferred<void>();
		const choose = {
			id: "scope",
			label: "Scope",
			prompt: "Choose scope",
			options: [{ value: "small", label: "Small", recommended: true, description: "Quick" }],
			allowOther: false,
		};
		const form = {
			openedId: "open",
			formKey: "form",
			completed: 0,
			questions: [choose],
		};
		const listDeferredQuestionnaires = vi.fn(async () => ({ sessionId: "session", leafId: "latest", forms: [form] }));
		const resolveDeferredQuestionnaire = vi.fn(() => committed.promise);
		const close = vi.fn();
		const panel = new DeferredQuestionsPanel(
			{ listDeferredQuestionnaires, resolveDeferredQuestionnaire },
			() => {},
			() => 24,
			close,
			vi.fn(),
		);
		try {
			await panel.refresh("open");
			const review = panel.render(60).map(stripAnsi).join("\n");
			expect(review).toContain("Small (recommended) — Quick");
			panel.handleInput("\x1b");
			expect(resolveDeferredQuestionnaire).not.toHaveBeenCalled();
			expect(panel.render(60).join("\n")).not.toContain("Choose scope");
			await panel.refresh("open");
			for (let i = 0; i < 2; i++) panel.handleInput("\x1b[B");
			panel.handleInput("\r");
			expect(resolveDeferredQuestionnaire).toHaveBeenCalledExactlyOnceWith({
				sessionId: "session",
				leafId: "latest",
				openedId: "open",
				resolution: "answered",
			});
		} finally {
			panel.dispose();
			committed.resolve();
		}
	});

	test("Questions review renders only one set of details when switching forms", async () => {
		const forms = ["Scope", "Priority"].map((label) => ({
			openedId: label,
			formKey: label,
			completed: 0,
			questions: [
				{
					id: label,
					label,
					prompt: `Choose ${label}`,
					options: [{ value: "quick", label: "Quick", recommended: true, description: "One day" }],
					allowOther: true,
				},
			],
		}));
		const panel = new DeferredQuestionsPanel(
			{
				listDeferredQuestionnaires: async () => ({ sessionId: "session", leafId: "latest", forms }),
				resolveDeferredQuestionnaire: vi.fn(),
			},
			() => {},
			() => 24,
			vi.fn(),
			vi.fn(),
		);
		try {
			for (const { openedId } of forms) {
				await panel.refresh(openedId);
				const detail = panel.render(60).map(stripAnsi);
				const detailLines = detail.filter((line) => line.includes(": Choose "));
				expect(detail.join("\n")).toContain("Quick (recommended) — One day");
				expect(detailLines).toHaveLength(1);
				expect(detailLines[0]).toContain(`${openedId}: Choose ${openedId}`);
			}
		} finally {
			panel.dispose();
		}
	});

	test("pi 80d4d3c86 resets every extension overlay, including hidden ones, without closing internal overlays", async () => {
		const context = createDialogContext();
		const internal = new TestComponent("INTERNAL");
		const internalHandle = context.ui.showOverlay(internal);
		const components = [new TestComponent("LOWER"), new TestComponent("HIDDEN"), new TestComponent("UPPER")];
		const done: Array<(result: string) => void> = [];
		const handles: OverlayHandle[] = [];
		for (const component of components) {
			void context.showExtensionCustom<string>(
				(_ui, _theme, _kb, finish) => {
					done.push(finish);
					return component;
				},
				{ overlay: true, onHandle: (handle) => handles.push(handle) },
			);
			await Promise.resolve();
		}
		handles[1]!.setHidden(true);
		expect(components[2]!.focused).toBe(true);
		context.resetExtensionUI();
		context.resetExtensionUI();
		for (const finish of done) finish("late");
		for (const component of components) expect(component.dispose).toHaveBeenCalledOnce();
		expect(internalHandle.isFocused()).toBe(true);
		context.terminal.sendInput("x");
		expect(internal.inputs).toEqual(["x"]);
		for (const component of components) expect(component.inputs).toEqual([]);
		internalHandle.hide();
		expect(context.ui.hasOverlay()).toBe(false);
		expect(context.editor.focused).toBe(true);
	});

	test("pi 91a2f8660 C2 Enter after reset and internal overlay close leaves the reset overlay pending", async () => {
		const context = createDialogContext();
		const overlay = new TestComponent("RESET");
		const settled = vi.fn();
		void context
			.showExtensionCustom<string>(
				(_ui, _theme, _kb, done) => {
					overlay.handleInput = (data) => {
						overlay.inputs.push(data);
						done("unexpected key");
					};
					return overlay;
				},
				{ overlay: true },
			)
			.then(settled);
		await Promise.resolve();
		const internal = context.ui.showOverlay(new TestComponent("INTERNAL"));
		context.resetExtensionUI();
		internal.hide();
		context.terminal.sendInput("\r");
		await Promise.resolve();
		expect(context.editor.inputs).toEqual(["\r"]);
		expect(overlay.inputs).toEqual([]);
		expect(settled).not.toHaveBeenCalled();
	});

	test("pi 80d4d3c86 reset restores editor focus after two extension overlays", async () => {
		const context = createDialogContext();
		for (const title of ["LOWER", "UPPER"]) {
			void context.showExtensionCustom(() => new TestComponent(title), { overlay: true });
		}
		await Promise.resolve();
		context.resetExtensionUI();
		expect(context.ui.hasOverlay()).toBe(false);
		expect(context.editor.focused).toBe(true);
	});

	test("pi 80d4d3c86 done removes its own overlay when a newer overlay covers it", async () => {
		const context = createDialogContext();
		const lower = new TestComponent("LOWER");
		const upper = new TestComponent("UPPER");
		let closeLower!: (value: string) => void;
		let closeUpper!: (value: string) => void;
		const first = context.showExtensionCustom<string>(
			(_ui, _theme, _kb, done) => {
				closeLower = done;
				return lower;
			},
			{ overlay: true },
		);
		const second = context.showExtensionCustom<string>(
			(_ui, _theme, _kb, done) => {
				closeUpper = done;
				return upper;
			},
			{ overlay: true },
		);
		await Promise.resolve();
		closeLower("one");
		await expect(first).resolves.toBe("one");
		expect(lower.dispose).toHaveBeenCalledOnce();
		expect(upper.dispose).not.toHaveBeenCalled();
		context.terminal.sendInput("x");
		expect(upper.inputs).toEqual(["x"]);
		expect(upper.focused).toBe(true);
		closeUpper("two");
		await expect(second).resolves.toBe("two");
		expect(context.ui.hasOverlay()).toBe(false);
		context.terminal.sendInput("editor key");
		expect(context.editor.inputs).toEqual(["editor key"]);
	});

	test("pi #11166 restores First after Second confirms false, then restores the editor after First confirms true", async () => {
		const context = createDialogContext();
		const first = context.showExtensionConfirm("First", "first dialog");
		const second = context.showExtensionConfirm("Second", "second dialog");
		expectVisible(context, "Second");
		context.terminal.sendInput("\x1b");
		await expect(second).resolves.toBe(false);
		expectVisible(context, "First");
		context.terminal.sendInput("\r");
		await expect(first).resolves.toBe(true);
		expect(visible(context)).toBe(context.editor);
		expect(context.editor.focused).toBe(true);
		expect(context.editor.getText()).toBe("draft");
		expect(context.openDialogs).toEqual([]);
		expect(context.sendRunNotification.mock.calls).toEqual([["ask"], ["ask"]]);
	});

	test("pi #11166 aborts a hidden First confirm without closing Second", async () => {
		const context = createDialogContext();
		const controller = new AbortController();
		const first = context.showExtensionConfirm("First", "first dialog", { signal: controller.signal });
		const second = context.showExtensionConfirm("Second", "second dialog");
		controller.abort();
		await expect(first).resolves.toBe(false);
		expectVisible(context, "Second");
		context.terminal.sendInput("\r");
		await expect(second).resolves.toBe(true);
		expect(visible(context)).toBe(context.editor);
	});

	test("pi #9909 restores an inline custom component after its nested confirm", async () => {
		const context = createDialogContext();
		let done!: (value: string) => void;
		const component = new TestComponent("CUSTOM");
		const custom = context.showExtensionCustom<string>((_ui, _theme, _kb, finish) => {
			done = finish;
			return component;
		});
		await Promise.resolve();
		let confirmed!: Promise<boolean>;
		component.handleInput = () => {
			confirmed = context.showExtensionConfirm("Discard?", "discard changes");
		};
		context.terminal.sendInput("x");
		expectVisible(context, "Discard?");
		context.terminal.sendInput("\x1b");
		await expect(confirmed).resolves.toBe(false);
		expect(visible(context)).toBe(component);
		expect(component.focused).toBe(true);
		done("kept");
		await expect(custom).resolves.toBe("kept");
		expect(component.dispose).toHaveBeenCalledOnce();
		expect(context.editor.getText()).toBe("draft");
	});

	test("pi #9909 closes only the chosen inline custom component out of order", async () => {
		const context = createDialogContext();
		const done: Array<(value: string) => void> = [];
		const components = [new TestComponent("ONE"), new TestComponent("TWO")];
		const answers = components.map((component) =>
			context.showExtensionCustom<string>((_ui, _theme, _kb, finish) => {
				done.push(finish);
				return component;
			}),
		);
		await Promise.resolve();
		done[0]!("one");
		await expect(answers[0]).resolves.toBe("one");
		expect(visible(context)).toBe(components[1]);
		expect(components[1]!.focused).toBe(true);
		done[1]!("two");
		await expect(answers[1]).resolves.toBe("two");
		expect(visible(context)).toBe(context.editor);
	});

	test("pi #11166 keeps a select's selection when an input above it submits", async () => {
		const context = createDialogContext();
		const select = context.showExtensionSelector("Select", ["one", "two"]);
		context.terminal.sendInput("\x1b[B");
		const selected = visible(context);
		const input = context.showExtensionInput("Input");
		context.terminal.sendInput("typed input");
		context.terminal.sendInput("\r");
		await expect(input).resolves.toBe("typed input");
		expect(visible(context)).toBe(selected);
		context.terminal.sendInput("\r");
		await expect(select).resolves.toBe("two");
		expect(visible(context)).toBe(context.editor);
	});

	test("pi #11166 keeps a confirm's selection when an editor above it submits edited prefill", async () => {
		const context = createDialogContext();
		const confirm = context.showExtensionConfirm("Confirm", "choose No");
		context.terminal.sendInput("\x1b[B");
		const selected = visible(context);
		const editor = context.showExtensionEditor("Editor", "prefill");
		context.terminal.sendInput(" changed");
		context.terminal.sendInput("\r");
		await expect(editor).resolves.toBe("prefill changed");
		expect(visible(context)).toBe(selected);
		context.terminal.sendInput("\r");
		await expect(confirm).resolves.toBe(false);
		expect(context.editor.getText()).toBe("draft");
	});

	test.each(["select", "confirm", "input"] as const)("pi #11166 does not show an already-aborted %s", async (kind) => {
		const context = createDialogContext();
		const signal = AbortSignal.abort();
		const result =
			kind === "select"
				? context.showExtensionSelector("Select", ["one"], { signal })
				: kind === "confirm"
					? context.showExtensionConfirm("Confirm", "confirm", { signal })
					: context.showExtensionInput("Input", undefined, { signal });
		await expect(result).resolves.toBe(kind === "confirm" ? false : undefined);
		expect(visible(context)).toBe(context.editor);
		expect(context.editor.focused).toBe(true);
	});

	test("pi #11166 reset disposes the whole stack; abort and custom done settle without changing the new UI", async () => {
		const context = createDialogContext();
		const controller = new AbortController();
		const settled = vi.fn();
		const selectAnswer = context.showExtensionSelector("Select", ["one"], { signal: controller.signal });
		const select = visible(context);
		const disposeSelect = vi.spyOn(select as Component & { dispose(): void }, "dispose");
		void context.showExtensionInput("Input").then(settled);
		const input = visible(context);
		const disposeInput = vi.spyOn(input as Component & { dispose(): void }, "dispose");
		const custom = new TestComponent("CUSTOM");
		let done!: (value: string) => void;
		const customAnswer = context.showExtensionCustom<string>((_ui, _theme, _kb, finish) => {
			done = finish;
			return custom;
		});
		await Promise.resolve();
		context.resetExtensionUI();
		expect(context.extensionDialogs).toEqual([]);
		expect(visible(context)).toBe(context.editor);
		expect(context.editor.focused).toBe(true);
		context.editor.setText("new draft");
		const current = context.showExtensionConfirm("New", "new dialog");
		const newest = visible(context);
		controller.abort();
		select.handleInput!("\r");
		input.handleInput!("\r");
		done("late");
		await Promise.resolve();
		expect(settled).not.toHaveBeenCalled();
		expect(visible(context)).toBe(newest);
		expect(context.editor.getText()).toBe("new draft");
		expect(context.openDialogs.map((dialog) => dialog.title)).toEqual(["New\nnew dialog"]);
		for (const dispose of [disposeSelect, disposeInput, custom.dispose]) expect(dispose).toHaveBeenCalledOnce();
		context.terminal.sendInput("\r");
		await expect(current).resolves.toBe(true);
		await expect(selectAnswer).resolves.toBeUndefined();
		await expect(customAnswer).resolves.toBe("late");
		expect(settled).not.toHaveBeenCalled();
		expect(visible(context)).toBe(context.editor);
	});

	test.each(["select", "input"] as const)(
		"pi #11166 aborts a reset %s as a refusal without changing the current UI",
		async (kind) => {
			const context = createDialogContext();
			const controller = new AbortController();
			const refused = vi.fn();
			const answer =
				kind === "select"
					? context.showExtensionSelector("Select", ["one"], { signal: controller.signal })
					: context.showExtensionInput("Input", undefined, { signal: controller.signal });
			void answer.then(refused);
			context.resetExtensionUI();
			context.editor.setText("new draft");
			const current = context.showExtensionConfirm("New", "new dialog");
			const newest = visible(context);
			const renders = vi.mocked(context.ui.requestRender).mock.calls.length;
			controller.abort();
			expect(visible(context)).toBe(newest);
			expect(context.editor.getText()).toBe("new draft");
			expect(vi.mocked(context.ui.requestRender).mock.calls).toHaveLength(renders);
			expect(context.openDialogs.map((dialog) => dialog.title)).toEqual(["New\nnew dialog"]);
			context.terminal.sendInput("\r");
			await expect(current).resolves.toBe(true);
			expect(refused).toHaveBeenCalledExactlyOnceWith(undefined);
		},
	);

	test("pi #11166 questionnaire abort without reset preserves completed answers", async () => {
		const context = createDialogContext();
		const controller = new AbortController();
		const answer = context.showQuestionnaire(
			{
				questions: [
					{
						id: "first",
						label: "First",
						prompt: "First?",
						options: [{ value: "one", label: "One" }],
						allowOther: false,
					},
					{
						id: "second",
						label: "Second",
						prompt: "Second?",
						options: [{ value: "two", label: "Two" }],
						allowOther: false,
					},
				],
				answers: {},
			},
			controller.signal,
		);
		await Promise.resolve();
		context.terminal.sendInput("\r");
		controller.abort();
		await expect(answer).resolves.toEqual({
			status: "cancelled",
			answers: { first: { value: "one", wasCustom: false } },
		});
		expect(visible(context)).toBe(context.editor);
		expect(context.editor.getText()).toBe("draft");
	});

	test("pi #11166 questionnaire tool returns cancelled when its signal aborts after reset", async () => {
		const context = createDialogContext();
		const controller = new AbortController();
		const tool = createQuestionnaireToolDefinition(".");
		const questions = [
			{ id: "q", label: "Scope", prompt: "Scope?", options: [{ value: "one", label: "One" }], allowOther: false },
		];
		const ctx = {
			hasUI: true,
			sessionManager: { getBranch: () => [] },
			ui: {
				questionnaire: (form: QuestionnaireForm, opts?: ExtensionUIDialogOptions) =>
					context.showQuestionnaire(form, opts?.signal),
			},
		} as unknown as Parameters<typeof tool.execute>[4];
		const returned = vi.fn();
		void tool.execute("form", { questions }, controller.signal, undefined, ctx).then(returned);
		await Promise.resolve();
		context.resetExtensionUI();
		context.editor.setText("new draft");
		const current = context.showExtensionConfirm("New", "new dialog");
		const newest = visible(context);
		controller.abort();
		expect(visible(context)).toBe(newest);
		expect(context.editor.getText()).toBe("new draft");
		context.terminal.sendInput("\r");
		await expect(current).resolves.toBe(true);
		expect(returned).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ details: { questions, answers: [], cancelled: true } }),
		);
	});

	test("pi #11166 Enter on a reset editor leaves its answer pending and the current dialog unchanged", async () => {
		const context = createDialogContext();
		const settled = vi.fn();
		void context.showExtensionEditor("Editor", "stale prefill").then(settled);
		const editor = visible(context);
		context.resetExtensionUI();
		context.editor.setText("new draft");
		const current = context.showExtensionConfirm("New", "new dialog");
		const newest = visible(context);
		editor.handleInput!("\r");
		expect(visible(context)).toBe(newest);
		expect(context.editor.getText()).toBe("new draft");
		context.terminal.sendInput("\r");
		await expect(current).resolves.toBe(true);
		expect(settled).not.toHaveBeenCalled();
	});

	test("pi #11166 keys and timeout after reset leave old answers unsettled", async () => {
		const context = createDialogContext();
		const settled = vi.fn();
		void context.showExtensionSelector("Select", ["one"], { timeout: 1000 }).then(settled);
		const select = visible(context);
		const countdown = (select as Component & { countdown: { onExpire(): void } }).countdown;
		context.resetExtensionUI();
		context.editor.setText("new draft");
		const current = context.showExtensionConfirm("New", "new dialog");
		const newest = visible(context);
		select.handleInput!("\r");
		countdown.onExpire();
		expect(visible(context)).toBe(newest);
		expect(context.editor.getText()).toBe("new draft");
		context.terminal.sendInput("\r");
		await expect(current).resolves.toBe(true);
		expect(settled).not.toHaveBeenCalled();
	});

	test("pi #11166 reset continues after a throwing dispose and removes extension overlays", async () => {
		const context = createDialogContext();
		const broken = new TestComponent("BROKEN");
		broken.dispose.mockImplementation(() => {
			throw new Error("dispose failed");
		});
		const next = new TestComponent("NEXT");
		const overlay = new TestComponent("OVERLAY");
		void context.showExtensionCustom(() => broken);
		void context.showExtensionCustom(() => next);
		void context.showExtensionCustom(() => overlay, { overlay: true });
		await Promise.resolve();
		context.resetExtensionUI();
		expect(visible(context)).toBe(context.editor);
		expect(context.ui.hasOverlay()).toBe(false);
		expect(context.openDialogs).toEqual([]);
		for (const component of [broken, next, overlay]) expect(component.dispose).toHaveBeenCalledOnce();
	});

	test("pi #9909 rejects a failed custom factory without closing the dialog below", async () => {
		const context = createDialogContext();
		const confirm = context.showExtensionConfirm("Confirm", "keep this dialog");
		const selected = visible(context);
		const error = new Error("factory failed");
		const failed = context.showExtensionCustom(() => {
			context.editor.setText("temporary");
			return Promise.reject(error);
		});
		await expect(failed).rejects.toBe(error);
		expect(visible(context)).toBe(selected);
		expect(context.editor.getText()).toBe("draft");
		context.terminal.sendInput("\r");
		await expect(confirm).resolves.toBe(true);
	});

	test("pi #9909 rejects a factory after reset without changing editor text or the current dialog stack", async () => {
		const context = createDialogContext();
		const factory = createDeferred<Component>();
		const failed = context.showExtensionCustom(() => factory.promise);
		context.resetExtensionUI();
		context.editor.setText("new draft");
		const current = context.showExtensionConfirm("New", "new dialog");
		const newest = visible(context);
		const error = new Error("late factory failure");
		factory.reject(error);
		await expect(failed).rejects.toBe(error);
		expect(context.editor.getText()).toBe("new draft");
		expect(visible(context)).toBe(newest);
		expect(context.extensionDialogs).toEqual([newest]);
		expect(context.openDialogs.map((dialog) => dialog.title)).toEqual(["New\nnew dialog"]);
		context.terminal.sendInput("\r");
		await expect(current).resolves.toBe(true);
	});

	test("pi #9909 disposes a component that resolves after done without mounting it", async () => {
		const context = createDialogContext();
		const factory = createDeferred<Component>();
		const component = new TestComponent("LATE");
		let done!: (value: string) => void;
		const answer = context.showExtensionCustom<string>((_ui, _theme, _kb, finish) => {
			done = finish;
			return factory.promise;
		});
		done("early");
		await expect(answer).resolves.toBe("early");
		factory.resolve(component);
		await factory.promise;
		expect(component.dispose).toHaveBeenCalledOnce();
		expect(visible(context)).toBe(context.editor);
		expect(context.editor.getText()).toBe("draft");
	});

	test.each(["select", "confirm", "input", "editor", "custom"] as const)(
		"pi #9909 a surviving raw overlay cannot keep focus on a reset %s dialog",
		async (kind) => {
			const context = createDialogContext();
			const settled = vi.fn();
			let answer: Promise<unknown>;
			switch (kind) {
				case "select":
					answer = context.showExtensionSelector("Select", ["one"]);
					break;
				case "confirm":
					answer = context.showExtensionConfirm("Confirm", "confirm");
					break;
				case "input":
					answer = context.showExtensionInput("Input");
					break;
				case "editor":
					answer = context.showExtensionEditor("Editor", "stale");
					break;
				case "custom":
					answer = context.showExtensionCustom<string>((_ui, _theme, _kb, done) => {
						const component = new TestComponent("CUSTOM");
						component.handleInput = () => done("unexpected key");
						return component;
					});
					break;
				default:
					throw new Error(`Unexpected dialog kind: ${kind satisfies never}`);
			}
			void answer.then(settled);
			await Promise.resolve();
			const raw = context.ui.showOverlay(new TestComponent("RAW EXTENSION"));
			context.resetExtensionUI();
			raw.focus();
			raw.hide();
			context.terminal.sendInput("\r");
			context.terminal.sendInput("x");
			const editorRegainedFocus = context.editor.focused;
			const current = context.showExtensionConfirm("New", "new dialog");
			context.terminal.sendInput("\r");
			await expect(current).resolves.toBe(true);
			expect(settled).not.toHaveBeenCalled();
			expect(editorRegainedFocus).toBe(true);
			expect(context.editor.inputs).toEqual(["x"]);
		},
	);

	test("pi #9909 a class component reused inline after reset takes keys and settles only its new caller", async () => {
		class ReusableComponent extends TestComponent {
			onKey = () => {};
			override handleInput(data: string): void {
				this.inputs.push(data);
				this.onKey();
			}
		}
		const context = createDialogContext();
		const component = new ReusableComponent("REUSED");
		const oldSettled = vi.fn();
		const newSettled = vi.fn();
		void context
			.showExtensionCustom<string>((_ui, _theme, _kb, done) => {
				component.onKey = () => done("old");
				return component;
			})
			.then(oldSettled);
		await Promise.resolve();
		context.resetExtensionUI();
		void context
			.showExtensionCustom<string>((_ui, _theme, _kb, done) => {
				component.onKey = () => done("key");
				return component;
			})
			.then(newSettled);
		await Promise.resolve();
		context.terminal.sendInput("\r");
		const editorRegainedFocus = context.editor.focused && visible(context) === context.editor;
		const current = context.showExtensionConfirm("New", "new dialog");
		context.terminal.sendInput("\r");
		await expect(current).resolves.toBe(true);
		expect(newSettled).toHaveBeenCalledExactlyOnceWith("key");
		expect(oldSettled).not.toHaveBeenCalled();
		expect(component.inputs).toEqual(["\r"]);
		expect(editorRegainedFocus).toBe(true);
	});

	test("pi #9909 custom done from its abort listener settles after reset without changing the current UI", async () => {
		const context = createDialogContext();
		const controller = new AbortController();
		const component = new TestComponent("CUSTOM");
		const returned = vi.fn();
		void context
			.showExtensionCustom<string>((_ui, _theme, _kb, done) => {
				controller.signal.addEventListener("abort", () => done("cancelled"), { once: true });
				return component;
			})
			.then(returned);
		context.resetExtensionUI();
		await Promise.resolve();
		expect(component.dispose).toHaveBeenCalledOnce();
		context.editor.setText("new draft");
		const current = context.showExtensionConfirm("New", "new dialog");
		const newest = visible(context);
		const internalHandle = context.ui.showOverlay(new TestComponent("INTERNAL"));
		const renders = vi.mocked(context.ui.requestRender).mock.calls.length;
		controller.abort();
		expect(visible(context)).toBe(newest);
		expect(context.editor.getText()).toBe("new draft");
		expect(internalHandle.isFocused()).toBe(true);
		expect(vi.mocked(context.ui.requestRender).mock.calls).toHaveLength(renders);
		internalHandle.hide();
		context.terminal.sendInput("\r");
		await expect(current).resolves.toBe(true);
		expect(returned).toHaveBeenCalledExactlyOnceWith("cancelled");
		expect(component.dispose).toHaveBeenCalledOnce();
	});

	test("pi #9909 done after reset settles once before its pending factory resolves without restoring stale text", async () => {
		const context = createDialogContext();
		const factory = createDeferred<Component>();
		const component = new TestComponent("STALE");
		const settled = vi.fn();
		let done!: (value: string) => void;
		const answer = context.showExtensionCustom<string>((_ui, _theme, _kb, finish) => {
			done = finish;
			return factory.promise;
		});
		void answer.then(settled);
		context.resetExtensionUI();
		context.editor.setText("new draft");
		done("late");
		factory.resolve(component);
		await factory.promise;
		await expect(answer).resolves.toBe("late");
		expect(context.editor.getText()).toBe("new draft");
		expect(visible(context)).toBe(context.editor);
		expect(component.dispose).toHaveBeenCalledOnce();
		expect(settled).toHaveBeenCalledExactlyOnceWith("late");
		done("second");
		await Promise.resolve();
		expect(settled).toHaveBeenCalledExactlyOnceWith("late");
		expect(context.editor.getText()).toBe("new draft");
	});

	test("pi #9909 ignores an inline factory that completes after reset", async () => {
		const context = createDialogContext();
		const component = new TestComponent("STALE");
		const factory = createDeferred<Component>();
		const settled = vi.fn();
		void context.showExtensionCustom(() => factory.promise).then(settled);
		context.resetExtensionUI();
		const current = context.showExtensionConfirm("New", "new dialog");
		const newest = visible(context);
		factory.resolve(component);
		await factory.promise;
		expect(visible(context)).toBe(newest);
		expect(component.dispose).toHaveBeenCalledOnce();
		expect(settled).not.toHaveBeenCalled();
		context.terminal.sendInput("\r");
		await expect(current).resolves.toBe(true);
		expect(settled).not.toHaveBeenCalled();
	});

	test("pi #9909 preserves questionnaire cancellation after a confirm above it closes", async () => {
		const context = createDialogContext();
		const answer = context.showQuestionnaire({
			questions: [
				{ id: "q", label: "Scope", prompt: "Scope?", options: [{ value: "one", label: "One" }], allowOther: false },
			],
			answers: {},
		});
		await Promise.resolve();
		const questionnaire = visible(context);
		const confirm = context.showExtensionConfirm("Confirm", "above form");
		context.terminal.sendInput("\x1b");
		await expect(confirm).resolves.toBe(false);
		expect(visible(context)).toBe(questionnaire);
		context.terminal.sendInput("\x1b");
		await expect(answer).resolves.toEqual({ status: "cancelled", answers: {} });
	});
});

describe("InteractiveMode /share", () => {
	/** Starts /share up to the upload; `upload()` is what gh does with the file it was given. */
	async function startShare(html: string) {
		const started = createDeferred<string>();
		const gh = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			stderr: new EventEmitter(),
			kill: vi.fn(),
		});
		vi.mocked(spawnSyncHidden).mockReturnValueOnce({ status: 0 } as ReturnType<typeof spawnSyncHidden>);
		vi.mocked(spawnHidden).mockImplementationOnce((_command, args) => {
			started.resolve(args.at(-1) ?? "");
			return gh as unknown as ReturnType<typeof spawnHidden>;
		});
		const setFocus = vi.fn();
		const showStatus = vi.fn();
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			agentConnection: { exportToHtml: async (file: string) => writeFileSync(file, html) },
			ui: { requestRender: vi.fn(), setFocus },
			editorContainer: new Container(),
			editor: new Text(""),
			showError: vi.fn(),
			showStatus,
		}) as { handleShareCommand(): Promise<void> };
		const done = mode.handleShareCommand();
		const file = await started.promise;
		return {
			showStatus,
			upload: async () => {
				const uploaded = readFileSync(file, "utf8");
				gh.stdout.emit("data", "https://gist.github.com/user/id");
				gh.emit("close", 0);
				await done;
				return uploaded;
			},
			cancel: () => (setFocus.mock.calls[0]?.[0] as { handleInput(data: string): void }).handleInput("\x1b"),
		};
	}

	beforeAll(() => initTheme("dark"));

	test("gives each share its own file and leaves other files alone", async () => {
		const dir = useTempFolder();
		const saved = join(dir, "saved.jsonl");
		writeFileSync(saved, "saved");
		symlinkSync(saved, join(dir, "session.html"));

		const first = await startShare("first");
		const second = await startShare("second");

		expect([await first.upload(), await second.upload()]).toEqual(["first", "second"]);
		expect(readFileSync(saved, "utf8")).toBe("saved");
		expect(readdirSync(dir).sort()).toEqual(["saved.jsonl", "session.html"]);
	});

	test("removes its folder when the share is cancelled", async () => {
		const dir = useTempFolder();
		const share = await startShare("page");

		share.cancel();

		expect(share.showStatus).toHaveBeenCalledWith("Share cancelled");
		expect(readdirSync(dir)).toEqual([]);
	});

	test("removes its folder when the export fails", async () => {
		const dir = useTempFolder();
		vi.mocked(spawnSyncHidden).mockReturnValueOnce({ status: 0 } as ReturnType<typeof spawnSyncHidden>);
		const showError = vi.fn();
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			agentConnection: { exportToHtml: vi.fn().mockRejectedValue(new Error("no space left")) },
			showError,
		}) as { handleShareCommand(): Promise<void> };

		await mode.handleShareCommand();

		expect(showError).toHaveBeenCalledWith("Failed to export session: no space left");
		expect(readdirSync(dir)).toEqual([]);
	});
});

describe("InteractiveMode /import refusal (#834)", () => {
	test.each(["first import", "retry with a chosen folder"])("keeps the window open: %s", async (attempt) => {
		const issue = { sessionCwd: "/gone", fallbackCwd: "/tmp" };
		const importFromJsonl = vi.fn().mockRejectedValue(new SessionImportRefusedError("Cannot import /tmp/a.jsonl"));
		if (attempt !== "first import") importFromJsonl.mockRejectedValueOnce(new MissingSessionCwdError(issue));
		const showError = vi.fn();
		const handleFatalRuntimeError = vi.fn();
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			showExtensionConfirm: async () => true,
			stopWorkingLoader: vi.fn(),
			promptForMissingSessionCwd: async () => "/tmp",
			agentConnection: { importFromJsonl },
			showError,
			handleFatalRuntimeError,
		}) as { handleImportCommand(text: string): Promise<void> };

		await mode.handleImportCommand("/import /tmp/a.jsonl");

		expect(importFromJsonl).toHaveBeenCalledTimes(attempt === "first import" ? 1 : 2);
		expect(showError).toHaveBeenCalledWith("Failed to import session: Cannot import /tmp/a.jsonl");
		expect(handleFatalRuntimeError).not.toHaveBeenCalled();
	});
});

describe("InteractiveMode /export (#840)", () => {
	async function runExport(path: string) {
		const exportToJsonl = vi.fn().mockRejectedValue(new Error(`File already exists: ${path}`));
		const exportToHtml = vi.fn().mockResolvedValue(path);
		const showError = vi.fn();
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			agentConnection: { exportToJsonl, exportToHtml },
			showError,
			showStatus: vi.fn(),
		}) as { handleExportCommand(text: string): Promise<void> };
		await mode.handleExportCommand(`/export ${path}`);
		return { exportToJsonl, exportToHtml, showError };
	}

	// Where the file system ignores case, this path can name a saved session, and the HTML export replaces files.
	test("uses the JSONL export for copy.JSONL and shows its refusal", async () => {
		const { exportToJsonl, exportToHtml, showError } = await runExport("copy.JSONL");

		expect(exportToJsonl).toHaveBeenCalledWith("copy.JSONL");
		expect(exportToHtml).not.toHaveBeenCalled();
		expect(showError).toHaveBeenCalledWith("Failed to export session: File already exists: copy.JSONL");
	});

	test("uses the HTML export for another path", async () => {
		const { exportToJsonl, exportToHtml } = await runExport("copy.html");

		expect(exportToHtml).toHaveBeenCalledWith("copy.html");
		expect(exportToJsonl).not.toHaveBeenCalled();
	});
});

describe("external editor", () => {
	beforeAll(() => initTheme("dark"));

	const ui = () => ({
		releaseNative: vi.fn(async () => undefined),
		stop: vi.fn(),
		start: vi.fn(),
		requestRender: vi.fn(),
		terminal: { rows: 24, drainInput: vi.fn(async () => undefined) },
	});

	test.each(["prompt", "extension dialog"])("edits the %s in a folder of its own and removes it", async (place) => {
		const tools = useTempFolder();
		const seen = join(tools, "seen.json");
		const script = join(tools, "editor.cjs");
		// Like some editors, it leaves a backup file next to the text.
		writeFileSync(
			script,
			`const fs = require("node:fs"); const file = process.argv[2];
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ file, text: fs.readFileSync(file, "utf8") }));
fs.writeFileSync(file + "~", "backup"); fs.writeFileSync(file, "after\\n");`,
		);
		vi.stubEnv("VISUAL", `${process.execPath} ${script}`);
		const temp = useTempFolder();

		let component: { openExternalEditor(): Promise<void>; editor: { getText(): string } };
		if (place === "prompt") {
			const editor = { text: "before", getText: () => editor.text, setText: (text: string) => (editor.text = text) };
			component = Object.assign(Object.create(InteractiveMode.prototype), {
				ui: ui(),
				editor,
				fullscreenEnabled: false,
			});
		} else {
			component = new ExtensionEditorComponent(
				ui() as unknown as TUI,
				new KeybindingsManager(),
				"Title",
				"before",
				vi.fn(),
				vi.fn(),
			) as unknown as typeof component;
		}
		await component.openExternalEditor();

		const { file, text } = JSON.parse(readFileSync(seen, "utf8")) as { file: string; text: string };
		expect(text).toBe("before");
		expect(dirname(dirname(file))).toBe(temp);
		expect(component.editor.getText()).toBe("after");
		expect(readdirSync(temp)).toEqual([]);
	});
});
