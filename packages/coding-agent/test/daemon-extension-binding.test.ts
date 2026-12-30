import { existsSync, mkdirSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.js";
import { AuthStorage } from "../src/core/auth-storage.js";

import { SessionManager } from "../src/core/session-manager.js";
import type { QuestionnaireResult } from "../src/core/tools/questionnaire.js";
import type { ExtensionAPI, ExtensionFactory, RenderModeChangeEvent } from "../src/index.js";
import type { ActiveSessionState, DaemonSocketClient } from "../src/modes/daemon/active-session-state.js";
import { bindActiveSessionState, reportRenderMode } from "../src/modes/daemon/daemon-extension-binding.js";
import {
	AgentDaemon,
	detachClientFromActiveSession,
	setDaemonClientSessionCapabilities,
} from "../src/modes/daemon/daemon-mode.js";
import type {
	DaemonAttachResult,
	DaemonClientCapability,
	DaemonCommand,
	DaemonOutbound,
	DaemonResponse,
} from "../src/modes/daemon/daemon-protocol.js";
import type { DaemonWorkerCommand } from "../src/modes/daemon/daemon-worker-protocol.js";
import { createDeferred } from "./suite/scheduling.js";

describe("daemon extension binding", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createRuntimeForTest(extensionFactory: ExtensionFactory, responses: string[]) {
		const tempDir = join(tmpdir(), `pi-daemon-extension-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const faux = registerFauxProvider({
			models: [{ id: "faux-daemon", reasoning: false }],
		});
		faux.setResponses(responses.map((response) => fauxAssistantMessage(response)));

		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: tempDir,
				authStorage,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi: ExtensionAPI) => {
							pi.registerProvider(faux.getModel().provider, {
								baseUrl: faux.getModel().baseUrl,
								apiKey: "faux-key",
								api: faux.api,
								models: faux.models.map((registeredModel) => ({
									id: registeredModel.id,
									name: registeredModel.name,
									api: registeredModel.api,
									reasoning: registeredModel.reasoning,
									input: registeredModel.input,
									cost: registeredModel.cost,
									contextWindow: registeredModel.contextWindow,
									maxTokens: registeredModel.maxTokens,
								})),
							});
							extensionFactory(pi);
						},
					],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};

		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir, join(tempDir, "sessions")),
		});

		cleanups.push(async () => {
			await runtime.dispose();
			faux.unregister();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});

		return runtime;
	}

	function uiClient(id: string): DaemonSocketClient {
		const socket = new Socket();
		cleanups.push(() => {
			socket.destroy();
		});
		return {
			id,
			socket,
			attachedActiveSessionIds: new Set(["questionnaire"]),
			detachInput: () => {},
			supportsExtensionUi: true,
			capabilities: new Set(["extension_ui", "questionnaire_ui"]),
			capabilitiesByActiveSessionId: new Map([["questionnaire", new Set(["extension_ui", "questionnaire_ui"])]]),
		};
	}

	async function questionnaireState() {
		const runtime = await createRuntimeForTest(() => {}, []);
		const state: ActiveSessionState = {
			activeSessionId: "questionnaire",
			runtime,
			clients: new Set([uiClient("primary")]),
			pendingAttaches: 0,
			extensionUiRequests: new Map(),
			eventGeneration: "form",
			lastEventSequence: 0,
		};
		return state;
	}
	const form = {
		questions: [
			{ id: "scope", prompt: "Choose scope", options: [{ value: "small", label: "Small" }], allowOther: false },
		],
	};

	it.each([
		[
			"unknown question",
			{
				status: "submitted",
				answers: { scope: { value: "small", wasCustom: false }, other: { value: "small", wasCustom: false } },
			},
		],
		["unknown option", { status: "submitted", answers: { scope: { value: "large", wasCustom: false } } }],
		["forbidden custom text", { status: "submitted", answers: { scope: { value: "custom", wasCustom: true } } }],
		["unanswered Submit", { status: "submitted", answers: {} }],
	] as const)("TM-16 cancels %s with an error and saves nothing submitted", async (_name, response) => {
		const state = await questionnaireState();
		const requests: DaemonOutbound[] = [];
		await bindActiveSessionState(state, {
			shutdown: () => {},
			broadcast: (_state, message) => {
				if (message.type !== "extension_ui_request") return;
				requests.push(message);
				state.extensionUiRequests.get(message.id)?.resolve(response);
			},
		});
		const tool = state.runtime.session.agent.state.tools.find((tool) => tool.name === "questionnaire");
		if (!tool) throw new Error("Questionnaire missing");
		const result = await tool.execute("malformed", form);
		expect(result.isError).toBe(true);
		expect(result.details).toMatchObject({ cancelled: true, answers: [] });
		expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("Invalid questionnaire reply") }]);
		expect(requests).toMatchObject([{ method: "questionnaire" }]);
		expect(
			state.runtime.session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === "questionnaire_retry_state"),
		).toEqual([]);
		expect(state.extensionUiRequests.size).toBe(0);
	});

	it.each(["client detached", "abort"])("TM-19 cancels a pending form on %s without submitting", async (change) => {
		const state = await questionnaireState();
		const controller = new AbortController();
		const methods: string[] = [];
		await bindActiveSessionState(state, {
			shutdown: () => {},
			broadcast: (_state, message) => {
				if (message.type !== "extension_ui_request") return;
				methods.push(message.method);
				if (message.method === "questionnaire") {
					if (change === "abort") controller.abort();
					else {
						state.clients.add(uiClient("remaining"));
						detachClientFromActiveSession([...state.clients][0], state);
					}
				} else if (message.method === "select")
					state.extensionUiRequests.get(message.id)?.resolve({ cancelled: true });
			},
		});
		const tool = state.runtime.session.agent.state.tools.find((tool) => tool.name === "questionnaire");
		if (!tool) throw new Error("Questionnaire missing");
		const result = await tool.execute("changed", form, controller.signal);
		expect(result.details as QuestionnaireResult).toMatchObject({ cancelled: true, answers: [] });
		expect(methods).toEqual(change === "abort" ? ["questionnaire"] : ["questionnaire", "select"]);
		expect(state.extensionUiRequests.size).toBe(0);
	});

	it("#282 answers a dialog at once when only another session on the connection has a window", async () => {
		const state = await questionnaireState();
		const client = uiClient("supervisor");
		client.capabilitiesByActiveSessionId = new Map([
			["parent", new Set(["extension_ui"])],
			[state.activeSessionId, new Set()],
		]);
		state.clients = new Set([client]);
		const sent: DaemonOutbound[] = [];
		await bindActiveSessionState(state, { shutdown: () => {}, broadcast: (_state, message) => sent.push(message) });
		const answer = state.runtime.session.extensionRunner.createContext().ui.confirm("Continue?", "");
		expect(sent).toEqual([]);
		expect(state.extensionUiRequests.size).toBe(0);
		expect(await answer).toBe(false);
	});

	describe("#282 snapshot attach on a session worker", () => {
		const plain: DaemonClientCapability[] = ["slim_attach", "chunked_snapshot"];
		const dialogs: DaemonClientCapability[] = [...plain, "extension_ui"];

		/** The real worker handlers for one session; a test releases the session lookup and the snapshot. */
		async function attachFixture(connection: "supervisor" | "direct peer" = "supervisor") {
			const state = await questionnaireState();
			const { activeSessionId } = state;
			state.clients.clear();
			const client = uiClient(connection);
			client.transport = "private-framed";
			client.supportsExtensionUi = false;
			client.capabilities = new Set();
			client.capabilitiesByActiveSessionId = undefined;
			client.attachedActiveSessionIds.clear();
			const found = createDeferred();
			const reading = createDeferred();
			const snapshot = createDeferred<object>();
			const loaded = (messages: object[] = [{ role: "user", content: "hi" }]) => ({
				activeSessionId,
				summary: {},
				messages,
				lastEventCursor: { generation: "form", sequence: 0 },
			});
			const daemon = Object.assign(Object.create(AgentDaemon.prototype), {
				sessions: new Map([[activeSessionId, state]]),
				bindingSessions: new Map(),
				closingSessions: new Map(),
				supervisorClaims: new Map(connection === "supervisor" ? [[client, {}]] : []),
				adoptClientEnv: () => undefined,
				write: () => true,
				streamWorkerSnapshot: async () => undefined,
				getOrHydrateBoundSessionState: async () => {
					await found.promise;
					return state;
				},
				createSessionSnapshot: () => {
					reading.resolve();
					return snapshot.promise;
				},
			}) as {
				createSessionSnapshot(): Promise<object>;
				handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<DaemonResponse>;
				handleWorkerCommand(client: DaemonSocketClient, command: DaemonWorkerCommand): Promise<void>;
			};
			const sent: DaemonOutbound[] = [];
			await bindActiveSessionState(state, {
				shutdown: () => {},
				broadcast: (_state, message) => {
					sent.push(message);
					if (message.type === "extension_ui_request")
						state.extensionUiRequests.get(message.id)?.resolve({ confirmed: true });
				},
			});
			return {
				state,
				client,
				found,
				reading,
				snapshot,
				loaded,
				readNext: (read: () => Promise<object>) => {
					daemon.createSessionSnapshot = read;
				},
				subscribe: (capabilities: DaemonClientCapability[]) =>
					daemon.handleWorkerCommand(client, { type: "worker_subscribe", activeSessionId, capabilities }),
				attach: (capabilities: DaemonClientCapability[]) =>
					daemon.handleCommand(client, { type: "attach", activeSessionId, capabilities }),
				declared: () => {
					const capabilities = client.capabilitiesByActiveSessionId?.get(activeSessionId);
					return capabilities && [...capabilities];
				},
				/** Whether a dialog raised now is sent to a window; otherwise it gets its default at once. */
				asks: async () => {
					const before = sent.length;
					const answer = await state.runtime.session.extensionRunner.createContext().ui.confirm("Continue?", "");
					expect(answer).toBe(sent.length > before);
					return answer;
				},
			};
		}

		it("keeps a newer subscription without dialogs", async () => {
			const worker = await attachFixture();
			await worker.subscribe(dialogs);
			const attached = worker.attach(dialogs);
			await worker.subscribe(plain);
			worker.found.resolve();
			await worker.reading.promise;
			expect(await worker.asks()).toBe(false);
			worker.snapshot.resolve(worker.loaded());
			await attached;
			expect(await worker.asks()).toBe(false);
		});

		it("still asks an open window", async () => {
			const worker = await attachFixture();
			await worker.subscribe(dialogs);
			worker.found.resolve();
			const attached = worker.attach(plain);
			await worker.reading.promise;
			expect(await worker.asks()).toBe(true);
			worker.snapshot.resolve(worker.loaded());
			await attached;
			expect(await worker.asks()).toBe(true);
		});

		it.each([
			["the snapshot", () => Promise.reject(new Error("no snapshot"))],
			["the transcript", async (loaded: (messages: never) => object) => loaded(null as never)],
		] as Array<[string, (loaded: (messages: never) => object) => Promise<object>]>)(
			"leaves the subscription alone when %s fails",
			async (_part, fail) => {
				for (const subscribed of ["before", "meanwhile", "never"]) {
					const worker = await attachFixture();
					if (subscribed === "before") await worker.subscribe(dialogs);
					worker.found.resolve();
					const attached = worker.attach(plain);
					await worker.reading.promise;
					if (subscribed === "meanwhile") await worker.subscribe(dialogs);
					worker.snapshot.resolve(fail(worker.loaded as (messages: never) => object));
					await expect(attached).rejects.toThrow();
					expect(worker.declared()).toEqual(subscribed === "never" ? undefined : dialogs);
					expect(worker.state.clients.has(worker.client)).toBe(subscribed !== "never");
				}
			},
		);

		it("keeps the declaration of one load when an overlapping load fails later", async () => {
			const worker = await attachFixture();
			worker.found.resolve();
			const failing = worker.attach(plain);
			await worker.reading.promise;
			worker.readNext(async () => worker.loaded());
			await worker.attach(["slim_attach"]);
			worker.snapshot.reject(new Error("no snapshot"));
			await expect(failing).rejects.toThrow("no snapshot");
			expect(worker.declared()).toEqual(["slim_attach"]);
			expect(worker.state.clients.has(worker.client)).toBe(true);
		});

		it("declares a first attach, so that a window of another session does not count", async () => {
			const worker = await attachFixture();
			setDaemonClientSessionCapabilities(worker.client, "parent", new Set(dialogs));
			worker.found.resolve();
			worker.snapshot.resolve(worker.loaded());
			await worker.attach(plain);
			expect(worker.declared()).toEqual(plain);
			expect(await worker.asks()).toBe(false);
		});

		it("answers in the form that the attach asked for", async () => {
			const worker = await attachFixture();
			await worker.subscribe(plain);
			worker.found.resolve();
			worker.snapshot.resolve(worker.loaded());
			const response = await worker.attach([]);
			const { snapshot, snapshotStream, messages } = (response as { data: DaemonAttachResult }).data;
			expect(snapshotStream).toBeUndefined();
			expect(snapshot.messages).toHaveLength(1);
			expect(messages).toHaveLength(1);
			expect(worker.declared()).toEqual(plain);
		});

		it("lets each attach of a direct peer replace what it declares", async () => {
			const worker = await attachFixture("direct peer");
			worker.found.resolve();
			worker.snapshot.resolve(worker.loaded());
			for (const capabilities of [dialogs, plain]) {
				await worker.attach(capabilities);
				expect(worker.declared()).toEqual(capabilities);
				expect(await worker.asks()).toBe(capabilities === dialogs);
			}
		});

		it("still asks an attached direct peer after its next attach fails", async () => {
			const worker = await attachFixture("direct peer");
			worker.found.resolve();
			worker.snapshot.resolve(worker.loaded());
			await worker.attach(dialogs);
			worker.readNext(() => Promise.reject(new Error("no snapshot")));
			await expect(worker.attach(plain)).rejects.toThrow("no snapshot");
			expect(await worker.asks()).toBe(true);
		});
	});

	it("reports window render-mode changes once with the previous mode", async () => {
		const events: RenderModeChangeEvent[] = [];
		const runtime = await createRuntimeForTest((pi) => {
			pi.on("render_mode_change", (event) => {
				events.push(event);
			});
		}, []);
		const state: ActiveSessionState = {
			activeSessionId: "render",
			runtime,
			clients: new Set(),
			pendingAttaches: 0,
			extensionUiRequests: new Map(),
			eventGeneration: "render",
			lastEventSequence: 0,
		};
		await bindActiveSessionState(state, { broadcast: () => {}, shutdown: () => {} });
		const ui = runtime.session.extensionRunner.createContext().ui;
		expect(ui.getRenderMode()).toBeUndefined();
		reportRenderMode(state, "native");
		reportRenderMode(state, "native");
		reportRenderMode(state, "ansi");
		expect(ui.getRenderMode()).toBe("ansi");
		expect(events).toEqual([
			{ type: "render_mode_change", mode: "native", previousMode: undefined },
			{ type: "render_mode_change", mode: "ansi", previousMode: "native" },
		]);
	});

	it("strips the duplicated partial message from broadcast message_update events", async () => {
		const runtime = await createRuntimeForTest(() => {}, ["streamed reply"]);

		const outbound: DaemonOutbound[] = [];
		const state: ActiveSessionState = {
			activeSessionId: "active-slim",
			runtime,
			clients: new Set(),
			pendingAttaches: 0,
			extensionUiRequests: new Map(),
			eventGeneration: "generation-slim",
			lastEventSequence: 0,
		};
		await bindActiveSessionState(state, {
			broadcast: (_state, message) => {
				outbound.push(message);
			},
			shutdown: () => {},
		});

		await runtime.session.prompt("hello");

		const updates = outbound.filter(
			(message): message is Extract<DaemonOutbound, { type: "session_event" }> =>
				message.type === "session_event" && message.event.type === "message_update",
		);
		expect(updates.length).toBeGreaterThan(0);
		for (const update of updates) {
			expect(update.event).toHaveProperty("message");
			expect(update.event).toHaveProperty("assistantMessageEvent");
			expect((update.event as { assistantMessageEvent: object }).assistantMessageEvent).not.toHaveProperty(
				"partial",
			);
		}
	});
});
