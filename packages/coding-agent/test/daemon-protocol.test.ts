import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DaemonAgentConnection } from "../src/modes/agent-connection/daemon-agent-connection.js";
import type { AgentConnectionEvent } from "../src/modes/agent-connection/types.js";
import type { DaemonSocketClient } from "../src/modes/daemon/active-session-state.js";
import {
	DaemonCapabilityUnavailableError,
	DaemonClient,
	type DaemonTransportClient,
} from "../src/modes/daemon/daemon-client.js";
import { shouldSendDaemonOutboundToClient } from "../src/modes/daemon/daemon-mode.js";
import {
	createDaemonCommandEnvelope,
	createDaemonEventMeta,
	createDaemonReplayInfo,
	DAEMON_COMMAND_COMPATIBILITY,
	DAEMON_COMMAND_PLANE,
	DAEMON_COMMAND_RESPONSE_COMPATIBILITY,
	DAEMON_COMMAND_TYPES,
	DAEMON_DEFAULT_SERVER_CAPABILITIES,
	DAEMON_EXTENSION_UI_COMPATIBILITY,
	DAEMON_OUTBOUND_COMPATIBILITY,
	DAEMON_PROTOCOL_INFO,
	DAEMON_SCHEMA_ID,
	DAEMON_SCHEMA_REVISION,
	DAEMON_SUPPORTED_CLIENT_CAPABILITIES,
	type DaemonCommand,
	type DaemonOutbound,
	getDaemonCommandCompatibilities,
	isDaemonCommandEnvelope,
	isDaemonMutatingCommand,
	isSessionPlaneDaemonCommand,
	isSessionSummary,
	isSocketBoundGoalUiCommand,
	meetsDaemonCommandCompatibility,
	salvageDaemonCommandId,
	success,
	WORKER_DAEMON_COMMAND_TYPES,
} from "../src/modes/daemon/daemon-protocol.js";
import { DaemonSupervisor } from "../src/modes/daemon/daemon-supervisor.js";
import {
	type DaemonWorkerDescriptor,
	durableDaemonWorkerDescriptor,
} from "../src/modes/daemon/daemon-worker-protocol.js";
import { createRpcExtensionUiBridge } from "../src/modes/rpc/rpc-extension-ui-context.js";
import type { RpcExtensionUIRequest } from "../src/modes/rpc/rpc-types.js";

describe("daemon protocol helpers", () => {
	it("pi-hpdal schema 44 preserves legacy list and readiness replies", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-legacy-wire-"));
		vi.stubEnv("PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR", join(root, "owners"));
		const supervisor = new DaemonSupervisor(join(root, "daemon.sock"), {
			defaultSessionConfig: { cwd: root, agentDir: root },
		});
		const internals = supervisor as unknown as {
			handleLine(client: DaemonSocketClient, line: string): Promise<void>;
			write(client: DaemonSocketClient, outbound: DaemonOutbound): void;
			cleanupSupervisorResources(): Promise<void>;
		};
		const write = vi.spyOn(internals, "write").mockImplementation(() => undefined);
		const client = {
			id: "legacy",
			capabilities: new Set(),
			attachedActiveSessionIds: new Set(),
		} as DaemonSocketClient;
		try {
			await supervisor.start();
			// Schema 42 clients use protocol 7. The command carries no client schema revision.
			const envelope = {
				type: "command",
				id: "old-list",
				clientId: "legacy",
				protocol: { name: DAEMON_PROTOCOL_INFO.name, version: 7 },
				command: { type: "list" },
			};
			await internals.handleLine(client, JSON.stringify(envelope));
			expect(write).toHaveBeenCalledWith(client, {
				id: "old-list",
				type: "response",
				command: "list",
				success: true,
				data: { sessions: [] },
			});
			await internals.handleLine(
				client,
				JSON.stringify({
					...envelope,
					id: "old-check",
					command: { type: "restart_readiness", horizonMinutes: 15 },
				}),
			);
			expect(write).toHaveBeenLastCalledWith(client, {
				id: "old-check",
				type: "response",
				command: "restart_readiness",
				success: true,
				data: { sampledAt: expect.any(String), horizonMinutes: 15, sessions: [], unknown: [] },
			});
			expect(JSON.stringify(write.mock.calls)).not.toContain("mesh_send");
			expect(JSON.stringify(write.mock.calls)).not.toContain("mesh_replace");
		} finally {
			await internals.cleanupSupervisorResources();
			rmSync(root, { recursive: true, force: true });
			vi.unstubAllEnvs();
		}
	});

	it.each([
		[42, "restart_readiness"],
		[43, undefined],
	] as const)(
		"pi-hpdal rejects readiness on schema %s without its full capability contract",
		async (schemaRevision, capability) => {
			expect(DAEMON_PROTOCOL_INFO.version).toBe(7);
			expect(DAEMON_COMMAND_PLANE.restart_readiness).toBe("control");
			expect(WORKER_DAEMON_COMMAND_TYPES.has("restart_readiness")).toBe(false);
			expect(isDaemonMutatingCommand({ type: "restart_readiness" })).toBe(false);
			const client = new DaemonClient("unused");
			const wire = vi.fn(async (input: DaemonCommand) => success(input.id, input.type));
			Object.assign(client, {
				socket: { destroyed: false },
				requestWire: wire,
				helloMessage: {
					protocol: DAEMON_PROTOCOL_INFO,
					schemaRevision,
					serverCapabilities: capability ? [capability] : [],
				},
			});
			await expect(client.request({ type: "restart_readiness", horizonMinutes: 15 })).rejects.toBeInstanceOf(
				DaemonCapabilityUnavailableError,
			);
			expect(wire).not.toHaveBeenCalled();
			await expect(client.request({ type: "list" })).resolves.toMatchObject({ command: "list", success: true });
		},
	);

	it("pi-hpdal schema 44 gates restart policy without changing schema 43 commands", async () => {
		const client = new DaemonClient("unused");
		const wire = vi.fn(async (command: DaemonCommand) => success(command.id, command.type));
		Object.assign(client, {
			socket: { destroyed: false },
			requestWire: wire,
			helloMessage: {
				protocol: DAEMON_PROTOCOL_INFO,
				schemaRevision: 43,
				serverCapabilities: ["restart_readiness"],
			},
		});
		const probe = { type: "restart_readiness", horizonMinutes: 15 } as const;
		const prepare = { type: "prepare_update_restart" } as const;
		await expect(client.request({ ...probe, includeBlockers: true })).rejects.toBeInstanceOf(
			DaemonCapabilityUnavailableError,
		);
		await expect(
			client.request({ ...prepare, restartPolicy: { horizonMinutes: 15, confirmed: [] } }),
		).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
		expect(wire).not.toHaveBeenCalled();
		await client.request(probe);
		await client.request(prepare);
		expect(wire.mock.calls.map(([command]) => command)).toEqual([probe, prepare]);
	});

	it.each([false, true])("#178 stages only on negotiated schema 46 peers (supported=%s)", async (supported) => {
		const client = new DaemonClient("unused");
		const wire = vi.fn(async (command: DaemonCommand) => success(command.id, command.type));
		Object.assign(client, {
			socket: { destroyed: false },
			requestWire: wire,
			helloMessage: {
				protocol: DAEMON_PROTOCOL_INFO,
				schemaRevision: supported ? 46 : 45,
				serverCapabilities: ["session_input_admission", ...(supported ? ["staged_next_turn_recovery"] : [])],
			},
		});
		const legacy: Extract<DaemonCommand, { type: "restore_next_turn" }> = {
			type: "restore_next_turn",
			activeSessionId: "active",
			messages: [],
		};
		const staged = { ...legacy, type: "stage_next_turn" as const };
		const release = { type: "release_next_turn" as const, activeSessionId: legacy.activeSessionId };
		const prompt = { type: "prompt", activeSessionId: legacy.activeSessionId, message: "continue" } as const;
		const continuation = { ...prompt, recoveryContinuation: true } as const;
		if (supported) {
			await expect(client.request(staged)).resolves.toMatchObject({ command: "stage_next_turn", success: true });
			await expect(client.request(release)).resolves.toMatchObject({ command: "release_next_turn", success: true });
			await expect(client.request(continuation)).resolves.toMatchObject({ command: "prompt", success: true });
		} else {
			await expect(client.request(staged)).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
			await expect(client.request(release)).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
			await expect(client.request(continuation)).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
		}
		await expect(client.request(legacy)).resolves.toMatchObject({ command: "restore_next_turn", success: true });
		await expect(client.request(prompt)).resolves.toMatchObject({ command: "prompt", success: true });
		expect(wire.mock.calls.map(([command]) => command.type)).toEqual(
			supported
				? ["stage_next_turn", "release_next_turn", "prompt", "restore_next_turn", "prompt"]
				: ["restore_next_turn", "prompt"],
		);
	});

	it.each([false, true])(
		"negotiates goal forms separately from ordinary extension UI (supported=%s)",
		async (supported) => {
			const client = new DaemonClient("unused");
			const wire = vi.fn(async (input: DaemonCommand) => success(input.id, input.type));
			Object.assign(client, {
				socket: { destroyed: false },
				requestWire: wire,
				helloMessage: {
					protocol: DAEMON_PROTOCOL_INFO,
					schemaRevision: supported ? 47 : 46,
					serverCapabilities: supported ? ["goal_ui"] : [],
				},
			});
			const open = { type: "goal_dialog", activeSessionId: "session", text: "/goal the release" } as const;
			const reply = {
				type: "extension_ui_response",
				activeSessionId: "session",
				requestId: "goal:flow:step",
				response: { confirmed: true },
			} as const;
			const ordinary = { ...reply, requestId: "ordinary-form" };
			expect([open, reply, ordinary].map(isSocketBoundGoalUiCommand)).toEqual([true, true, false]);
			expect(isSessionPlaneDaemonCommand(open.type)).toBe(true);
			for (const bound of [open, reply]) {
				if (supported) await expect(client.request(bound)).resolves.toMatchObject({ success: true });
				else await expect(client.request(bound)).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
			}
			await expect(client.request(ordinary)).resolves.toMatchObject({ success: true });
			expect(wire.mock.calls.map(([command]) => command)).toEqual(supported ? [open, reply, ordinary] : [ordinary]);
		},
	);

	it.each([
		["prompt", 47, true],
		["prompt_and_wait", 47, true],
		["steer", 47, false],
		["follow_up", 47, false],
		["abort", 47, false],
		["prompt", 48, true],
		["prompt_and_wait", 48, true],
		["steer", 48, true],
		["follow_up", 48, true],
		["abort", 48, true],
	] as const)(
		"#376 negotiates %s on schema %s (accepts RPC source=%s)",
		async (type, schemaRevision, acceptsSource) => {
			const client = new DaemonClient("unused");
			const wire = vi.fn(async (command: DaemonCommand) => success(command.id, command.type));
			Object.assign(client, {
				socket: { destroyed: false },
				requestWire: wire,
				helloMessage: {
					protocol: DAEMON_PROTOCOL_INFO,
					schemaRevision,
					serverCapabilities: ["session_input_admission", ...(schemaRevision === 48 ? ["rpc_input_stop"] : [])],
				},
			});
			const target = { activeSessionId: "active" };
			const unmarked = type === "abort" ? { type, ...target } : { type, ...target, message: "continue" };
			const marked = { ...unmarked, source: "rpc" } as const;
			await expect(client.request(unmarked)).resolves.toMatchObject({ command: type, success: true });
			if (acceptsSource)
				await expect(client.request(marked)).resolves.toMatchObject({ command: type, success: true });
			else await expect(client.request(marked)).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
			expect(wire.mock.calls.map(([command]) => command)).toEqual(acceptsSource ? [unmarked, marked] : [unmarked]);
		},
	);

	it.each([
		["steer", 47],
		["follow_up", 47],
		["abort", 47],
		["steer", 48],
		["follow_up", 48],
		["abort", 48],
	] as const)("#376 sends compatible RPC %s on schema %s", async (type, schemaRevision) => {
		const client = new DaemonClient("unused");
		const wire = vi.fn(async (command: DaemonCommand) => success(command.id, command.type));
		Object.assign(client, {
			socket: { destroyed: false },
			requestWire: wire,
			helloMessage: {
				protocol: DAEMON_PROTOCOL_INFO,
				schemaRevision,
				serverCapabilities: ["session_input_admission", ...(schemaRevision === 48 ? ["rpc_input_stop"] : [])],
			},
		});
		const connection = new DaemonAgentConnection(client, "active");
		if (type === "steer") await connection.steer("continue", undefined, "rpc");
		else if (type === "follow_up") await connection.followUp("continue", undefined, "rpc");
		else await connection.abort("rpc");
		expect(wire.mock.calls.map(([command]) => command)).toStrictEqual([
			{
				type,
				activeSessionId: "active",
				...(type === "abort" ? {} : { message: "continue", images: undefined }),
				...(schemaRevision === 48 ? { source: "rpc" } : {}),
			},
		]);
	});

	it.each([49, 50] as const)(
		"peterkc/prime-agent#411: gates one-shot waits on daemon schema %s",
		async (schemaRevision) => {
			const client = new DaemonClient("unused");
			const wire = vi.fn(async (command: DaemonCommand, _timeout: number, _options: unknown) =>
				success(command.id, command.type),
			);
			Object.assign(client, {
				socket: { destroyed: false },
				requestWire: wire,
				helloMessage: {
					protocol: DAEMON_PROTOCOL_INFO,
					schemaRevision,
					serverCapabilities: [
						"rlm_quiescence_barrier",
						...(schemaRevision === 50 ? ["one_shot_completion"] : []),
					],
				},
			});
			const connection = new DaemonAgentConnection(client, "active");
			await connection.waitForHeadlessCompletion({ waitForRlmQuiescence: true });
			const [legacyCommand, , legacyOptions] = wire.mock.calls[0];
			expect(legacyCommand).not.toHaveProperty("oneShot");
			expect(legacyOptions).toEqual({});

			const oneShot = connection.waitForHeadlessCompletion({ waitForRlmQuiescence: true, oneShot: {} });
			if (schemaRevision === 49) {
				await expect(oneShot).rejects.toThrow("older build without one-shot completion");
				expect(wire).toHaveBeenCalledTimes(1);
			} else {
				await oneShot;
				expect(wire.mock.calls[1][0]).toMatchObject({ oneShot: "json" });
				expect(wire.mock.calls[1][2]).toMatchObject({ noResponseTimeout: true });
			}
		},
	);

	it.each([
		[54, undefined],
		[55, "unload_session"],
		[55, "restart_session"],
	] as const)("#887 negotiates restart on schema %s with capability %s", async (schemaRevision, capability) => {
		expect(DAEMON_SCHEMA_REVISION).toBe(55);
		expect(DAEMON_SCHEMA_ID).toBe("protocol-7-schema-55-restart-session");
		const client = new DaemonClient("unused");
		const wire = vi.fn(async (command: DaemonCommand) => success(command.id, command.type));
		Object.assign(client, {
			socket: { destroyed: false },
			requestWire: wire,
			helloMessage: {
				protocol: DAEMON_PROTOCOL_INFO,
				schemaRevision,
				serverCapabilities: capability ? [capability] : [],
			},
		});
		const attempt = client.request({ type: "restart_session", activeSessionId: "active", sessionId: "saved" });
		if (capability === "restart_session") {
			await expect(attempt).resolves.toMatchObject({ command: "restart_session", success: true });
		} else {
			await expect(attempt).rejects.toMatchObject({
				name: "DaemonCapabilityUnavailableError",
				capability: "restart_session",
			});
			expect(wire).not.toHaveBeenCalled();
			await expect(client.request({ type: "list" })).resolves.toMatchObject({ command: "list", success: true });
		}
	});

	it("#176 gates explicit worker proof on every source command without gating the old commands", async () => {
		const client = new DaemonClient("unused");
		const wire = vi.fn(async (input: DaemonCommand) => success(input.id, input.type));
		const commands: Extract<DaemonCommand, { type: "send_message" | "mesh_send" | "mesh_replace" }>[] = [
			{
				type: "send_message",
				fromActiveSessionId: "owned",
				targetActiveSessionId: "peer",
				agentOrigin: true,
				message: "hello",
			},
			{ type: "mesh_send", fromActiveSessionId: "owned", targetSessionId: "peer", message: "hello" },
			{
				type: "mesh_replace",
				fromActiveSessionId: "owned",
				sessionId: "saved",
				sessionFile: "/tmp/session.jsonl",
				phase: "cancelled",
				token: "barrier",
			},
		];
		const helloMessage = {
			protocol: DAEMON_PROTOCOL_INFO,
			schemaRevision: 45,
			serverCapabilities: ["mesh_send", "mesh_replacement"],
		};
		Object.assign(client, { socket: { destroyed: false }, requestWire: wire, helloMessage });
		for (const command of commands) {
			await expect(client.request({ ...command, workerToken: "worker-token" })).rejects.toMatchObject({
				capability: "worker_source_auth",
			});
		}
		expect(wire).not.toHaveBeenCalled();
		for (const command of commands) await client.request(command);
		expect(wire.mock.calls.map(([command]) => command)).toEqual(commands);
	});

	it("gates new mesh metadata while keeping old unmarked sends compatible", async () => {
		const command: DaemonCommand = {
			type: "mesh_send",
			fromActiveSessionId: "a",
			targetSessionId: "b",
			message: "unchanged",
			canWait: true,
			replyTo: "agentmsg_original",
		};
		expect(getDaemonCommandCompatibilities(command)).toEqual([
			{ minProtocol: 7, minSchemaRevision: 39, capability: "mesh_follow_up" },
			DAEMON_COMMAND_COMPATIBILITY.mesh_send,
		]);
		const client = new DaemonClient("unused");
		const wire = vi.fn(async (input: DaemonCommand) => success(input.id, input.type));
		const internal = client as unknown as {
			socket: { destroyed: boolean };
			helloMessage: { protocol: typeof DAEMON_PROTOCOL_INFO; schemaRevision: number; serverCapabilities: string[] };
			requestWire: typeof wire;
		};
		internal.socket = { destroyed: false };
		internal.helloMessage = { protocol: DAEMON_PROTOCOL_INFO, schemaRevision: 38, serverCapabilities: ["mesh_send"] };
		internal.requestWire = wire;
		await expect(client.request(command)).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
		expect(wire).not.toHaveBeenCalled();
		await client.request({ type: "mesh_send", fromActiveSessionId: "a", targetSessionId: "b", message: "unchanged" });
		internal.helloMessage = {
			protocol: DAEMON_PROTOCOL_INFO,
			schemaRevision: 39,
			serverCapabilities: ["mesh_send", "mesh_follow_up"],
		};
		await client.request(command);
		expect(wire.mock.calls.map(([input]) => ("message" in input ? input.message : undefined))).toEqual([
			"unchanged",
			"unchanged",
		]);
	});

	it.each(["mesh_send", "mesh_replace", "mesh_notify"] as const)(
		"checks new-client/old-supervisor capability for %s",
		checkMeshCapability,
	);

	async function checkMeshCapability(type: "mesh_send" | "mesh_replace" | "mesh_notify") {
		expect(DAEMON_COMMAND_PLANE[type]).toBe("control");
		expect(isDaemonMutatingCommand({ type })).toBe(true);
		const client = new DaemonClient("unused");
		const wire = vi.fn(async (command: DaemonCommand) => success(command.id, command.type));
		const state = client as unknown as {
			socket: { destroyed: boolean };
			helloMessage: {
				protocol: typeof DAEMON_PROTOCOL_INFO;
				schemaRevision: number;
				serverCapabilities: string[];
			};
			requestWire: typeof wire;
		};
		state.socket = { destroyed: false };
		state.helloMessage = {
			protocol: DAEMON_PROTOCOL_INFO,
			schemaRevision: type === "mesh_notify" ? 36 : 33,
			serverCapabilities: ["mesh_send", "session_move", "mesh_notify"],
		};
		state.requestWire = wire;
		const capability = type === "mesh_replace" ? "mesh_replacement" : type;
		const revision = type === "mesh_notify" ? 37 : type === "mesh_send" ? 34 : 35;
		const command: DaemonCommand =
			type === "mesh_send"
				? { type, fromActiveSessionId: "a", targetSessionId: "b", message: "hello" }
				: type === "mesh_notify"
					? { type, target: "b", message: "hello" }
					: {
							type,
							fromActiveSessionId: "a",
							phase: "begin",
							token: "replacement",
							sessionId: "b",
							sessionFile: "b.jsonl",
							overwrite: true,
						};
		await expect(client.request(command)).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
		expect(wire).not.toHaveBeenCalled();
		await expect(client.request({ type: "list" })).resolves.toMatchObject({ command: "list", success: true });
		expect(wire.mock.calls[0]![0]).toEqual({ type: "list" });
		state.helloMessage = { protocol: DAEMON_PROTOCOL_INFO, schemaRevision: revision, serverCapabilities: [] };
		await expect(client.request(command)).rejects.toBeInstanceOf(DaemonCapabilityUnavailableError);
		expect(wire).toHaveBeenCalledTimes(1);
		state.helloMessage = {
			protocol: DAEMON_PROTOCOL_INFO,
			schemaRevision: revision,
			serverCapabilities: [capability],
		};
		await expect(client.request(command)).resolves.toMatchObject({ command: type, success: true });
		expect(wire).toHaveBeenCalledTimes(2);
	}

	it.each([
		["new TUI / old daemon", true, false, false],
		["old client / new daemon", false, true, false],
		["new TUI / new daemon", true, true, true],
		["RPC owner / new daemon", undefined, true, false],
	] as const)(
		"TM-17 negotiates questionnaire UI for %s without changing standard dialogs",
		async (_name, ownerOptIn, serverCapable, expected) => {
			const request = vi.fn(async (command: DaemonCommand) =>
				success(
					command.id,
					command.type,
					command.type === "attach"
						? { id: "form-session", activeSessionId: "form-session", sessionId: "session", cwd: "/tmp" }
						: undefined,
				),
			);
			const client = {
				request,
				onMessage: () => () => {},
				onClose: () => () => {},
				supportsServerCapability: (capability: string) => serverCapable && capability === "questionnaire_ui",
			} as unknown as DaemonTransportClient;
			const connection = new DaemonAgentConnection(client, "form-session", {
				supportsExtensionUi: true,
				supportsQuestionnaireUi: ownerOptIn,
				directTransport: false,
			});
			const events: AgentConnectionEvent[] = [];
			connection.subscribe((event) => {
				events.push(event);
			});
			const formRequest: Extract<DaemonOutbound, { type: "extension_ui_request" }> = {
				type: "extension_ui_request",
				activeSessionId: "form-session",
				id: "form",
				method: "questionnaire",
				payload: {
					questions: [
						{ id: "q", label: "Q1", prompt: "Choose", options: [{ value: "a", label: "A" }], allowOther: false },
					],
					answers: {},
				},
			};
			try {
				await connection.attach();
				const attach = request.mock.calls[0][0];
				if (attach.type !== "attach") throw new Error("Expected attach");
				expect(attach.capabilities?.includes("questionnaire_ui")).toBe(expected);
				expect(attach.capabilities).toContain("extension_ui");
				const receive = connection as unknown as { handleDaemonMessage(message: DaemonOutbound): Promise<void> };
				await receive.handleDaemonMessage(formRequest);
				expect(events).toEqual(
					expected
						? [
								{
									type: "extension_ui_request",
									request: { id: "form", method: "questionnaire", payload: formRequest.payload },
								},
							]
						: [],
				);
				const oldClient = {
					supportsExtensionUi: true,
					capabilities: new Set(["extension_ui"]),
					capabilitiesByActiveSessionId: new Map([["form-session", new Set(["extension_ui"])]]),
				} as DaemonSocketClient;
				expect(shouldSendDaemonOutboundToClient(oldClient, formRequest)).toBe(false);
				expect(shouldSendDaemonOutboundToClient(oldClient, { ...formRequest, method: "select" })).toBe(true);
			} finally {
				await connection.dispose();
			}
		},
	);

	it("TM-17 gates structured replies at schema 33 and leaves old replies compatible", () => {
		expect(DAEMON_EXTENSION_UI_COMPATIBILITY.questionnaire).toEqual({
			minProtocol: 7,
			minSchemaRevision: 33,
			capability: "questionnaire_ui",
		});
		expect(
			getDaemonCommandCompatibilities({
				type: "extension_ui_response",
				activeSessionId: "form",
				requestId: "request",
				response: { status: "submitted", answers: { q: { value: "a", wasCustom: false } } },
			}),
		).toEqual([{ minProtocol: 7, minSchemaRevision: 33, capability: "questionnaire_ui" }, { minProtocol: 7 }]);
		expect(
			getDaemonCommandCompatibilities({
				type: "extension_ui_response",
				activeSessionId: "form",
				requestId: "request",
				response: { value: "A" },
			}),
		).toEqual([{ minProtocol: 7 }]);
	});

	it("TM-15 RPC returns undefined for forms and keeps its select wire shape", async () => {
		const requests: RpcExtensionUIRequest[] = [];
		const bridge = createRpcExtensionUiBridge((request) => {
			requests.push(request);
		});
		try {
			expect(
				await bridge.uiContext.questionnaire({
					questions: [
						{ id: "q", label: "Q1", prompt: "Choose", options: [{ value: "a", label: "A" }], allowOther: false },
					],
					answers: {},
				}),
			).toBeUndefined();
			expect(requests).toEqual([]);
			const choice = bridge.uiContext.select("Choose", ["A"]);
			expect(requests).toEqual([
				{
					type: "extension_ui_request",
					id: expect.any(String),
					method: "select",
					title: "Choose",
					options: ["A"],
					timeout: undefined,
				},
			]);
			bridge.handleResponse({ type: "extension_ui_response", id: requests[0].id, value: "A" });
			expect(await choice).toBe("A");
		} finally {
			bridge.close();
		}
	});

	it("gates deferred questionnaires independently of live questionnaire dialogs", () => {
		const change: DaemonOutbound = {
			type: "session_event",
			activeSessionId: "session",
			event: { type: "deferred_questionnaires_changed", count: 2 },
		};
		const client = {
			supportsExtensionUi: true,
			capabilities: new Set(["extension_ui", "questionnaire_ui"]),
		} as DaemonSocketClient;
		expect(shouldSendDaemonOutboundToClient(client, change)).toBe(false);
		client.capabilities.add("deferred_questionnaires");
		expect(shouldSendDaemonOutboundToClient(client, change)).toBe(true);
		for (const type of ["list_deferred_questionnaires", "resolve_deferred_questionnaire"] as const) {
			expect(DAEMON_COMMAND_COMPATIBILITY[type]).toEqual({
				minProtocol: 7,
				minSchemaRevision: 40,
				capability: "deferred_questionnaires",
			});
			expect(isSessionPlaneDaemonCommand(type)).toBe(true);
		}
	});

	it("TM-18 declares runtime reload events without gating the existing reload command", () => {
		expect(DAEMON_OUTBOUND_COMPATIBILITY.daemon_hello).toEqual({ minProtocol: 7 });
		expect(DAEMON_OUTBOUND_COMPATIBILITY.session_runtime_reloaded).toEqual({
			minProtocol: 7,
			minSchemaRevision: 32,
			capability: "runtime_reload_events",
		});
		expect(DAEMON_COMMAND_COMPATIBILITY.reload).toEqual({ minProtocol: 7 });
		expect(DAEMON_DEFAULT_SERVER_CAPABILITIES).toContain("runtime_reload_events");
		expect(DAEMON_SUPPORTED_CLIENT_CAPABILITIES).toContain("runtime_reload_events");
		const oldClient = { capabilities: new Set(["attach_snapshot", "event_sequence"]) } as DaemonSocketClient;
		expect(
			shouldSendDaemonOutboundToClient(oldClient, { type: "session_runtime_reloaded", activeSessionId: "active-1" }),
		).toBe(false);
	});

	it.each([false, true])("TM-18 new client attaches and reloads with runtime capability %s", async (capable) => {
		const request = vi.fn(async (command: DaemonCommand) =>
			success(
				command.id,
				command.type,
				command.type === "attach"
					? { id: "active-1", activeSessionId: "active-1", sessionId: "session-1", cwd: "/tmp" }
					: undefined,
			),
		);
		const client = {
			request,
			onMessage: () => () => {},
			onClose: () => () => {},
			supportsServerCapability: (capability: string) => capable && capability === "runtime_reload_events",
		} as unknown as DaemonTransportClient;
		const connection = new DaemonAgentConnection(client, "active-1");
		const events: AgentConnectionEvent[] = [];
		connection.subscribe((event) => {
			events.push(event);
		});
		try {
			await connection.attach();
			await connection.reload();
			expect(request.mock.calls[0]![0]).toMatchObject({
				type: "attach",
				capabilities: expect.arrayContaining(["runtime_reload_events"]),
			});
			expect(request.mock.calls[1]![0]).toMatchObject({ type: "reload" });
			const receive = connection as unknown as { handleDaemonMessage(message: DaemonOutbound): Promise<void> };
			await receive.handleDaemonMessage({ type: "session_runtime_reloaded", activeSessionId: "other" });
			await receive.handleDaemonMessage({ type: "session_runtime_reloaded", activeSessionId: "active-1" });
			expect(events).toEqual(capable ? [{ type: "session_runtime_reloaded", activeSessionId: "active-1" }] : []);
		} finally {
			await connection.dispose();
		}
	});

	// One table for the static command-compatibility gates: protocol floor, schema revision,
	// capability name, and whether a default server advertises that capability.
	it.each([
		["mesh_send", { minProtocol: 7, minSchemaRevision: 34, capability: "mesh_send" }, false],
		["mesh_notify", { minProtocol: 7, minSchemaRevision: 37, capability: "mesh_notify" }, false],
		["mesh_replace", { minProtocol: 7, minSchemaRevision: 35, capability: "mesh_replacement" }, false],
		["move_saved_session", { minProtocol: 7, minSchemaRevision: 36, capability: "session_move" }, false],
		["restart_session", { minProtocol: 7, minSchemaRevision: 55, capability: "restart_session" }, false],
		["delete_rlm_subagent", { minProtocol: 7, capability: "delete_rlm_subagent" }, true],
		["replace_acp_mcp_servers", { minProtocol: 7, minSchemaRevision: 22, capability: "acp_mcp_servers" }, true],
		["get_model_catalog", { minProtocol: 7, capability: "model_catalog" }, true],
		["mutate_queued_message", { minProtocol: 7, minSchemaRevision: 15, capability: "queue_message_mutation" }, true],
		["abort_and_send_queued", { minProtocol: 7, minSchemaRevision: 29, capability: "abort_and_send_queued" }, true],
		["report_render_mode", { minProtocol: 7, minSchemaRevision: 31, capability: "render_mode" }, true],
		["get_rlm_max_depth_status", { minProtocol: 7, minSchemaRevision: 11 }, undefined],
		["set_rlm_max_depth", { minProtocol: 7, minSchemaRevision: 11 }, undefined],
		[
			"acquire_session_input_pause",
			{ minProtocol: 7, minSchemaRevision: 19, capability: "session_input_pause" },
			true,
		],
		[
			"release_session_input_pause",
			{ minProtocol: 7, minSchemaRevision: 19, capability: "session_input_pause" },
			true,
		],
		[
			"cancel_prompt_admission",
			{ minProtocol: 7, minSchemaRevision: 8, capability: "prompt_admission_cancellation" },
			true,
		],
		["get_rlm_children", { minProtocol: 7, minSchemaRevision: 17, capability: "authoritative_child_roster" }, true],
		["roster_subscribe", { minProtocol: 7, capability: "agent_roster" }, undefined],
		["roster_unsubscribe", { minProtocol: 7, capability: "agent_roster" }, undefined],
		["heartbeats_list", { minProtocol: 7, capability: "heartbeat_catalog" }, true],
		["heartbeat_manage", { minProtocol: 7, capability: "heartbeat_management" }, true],
		["complete_owned_session", { minProtocol: 7, capability: "client_owned_sessions" }, true],
		// Only the supervisor issues transport tickets; workers and standalone daemons must not advertise it.
		[
			"get_direct_worker_transport",
			{ minProtocol: 7, minSchemaRevision: 25, capability: "direct_peer_transport" },
			false,
		],
	] as const)("gates %s", (command, expected, advertised) => {
		expect(DAEMON_COMMAND_COMPATIBILITY[command]).toEqual(expected);
		if (advertised === undefined) return;
		const capability = (expected as { capability: string }).capability;
		if (advertised) expect(DAEMON_DEFAULT_SERVER_CAPABILITIES).toContain(capability);
		else expect(DAEMON_DEFAULT_SERVER_CAPABILITIES).not.toContain(capability);
	});

	it("peterkc/prime-agent#221 negotiates partial heartbeat metadata without gating the legacy command", () => {
		const previous = {
			protocol: DAEMON_PROTOCOL_INFO,
			schemaRevision: 48,
			serverCapabilities: ["heartbeat_catalog"],
		} as const;
		const current = {
			protocol: DAEMON_PROTOCOL_INFO,
			schemaRevision: DAEMON_SCHEMA_REVISION,
			serverCapabilities: ["heartbeat_catalog", "heartbeat_catalog_partial"],
		} as const;
		const metadata = DAEMON_COMMAND_RESPONSE_COMPATIBILITY.heartbeats_list.unavailableWorkers;
		expect(meetsDaemonCommandCompatibility(previous, DAEMON_COMMAND_COMPATIBILITY.heartbeats_list)).toBe(true);
		expect(meetsDaemonCommandCompatibility(previous, metadata)).toBe(false);
		expect(meetsDaemonCommandCompatibility(current, metadata)).toBe(true);
	});

	// Field-conditional gates: the same command carries a higher floor only when an opt-in field is present.
	it.each([
		["create without a telemetry policy", { type: "create", config: { cwd: "/tmp" } }, [{ minProtocol: 7 }]],
		[
			"create carrying a telemetry policy",
			{ type: "create", config: { cwd: "/tmp", telemetryDisabled: true } },
			[{ minProtocol: 7, minSchemaRevision: 14 }, { minProtocol: 7 }],
		],
		[
			"attach carrying a telemetry policy",
			{ type: "attach", activeSessionId: "active-1", telemetryDisabled: true },
			[{ minProtocol: 7, minSchemaRevision: 14 }, { minProtocol: 7 }],
		],
		[
			"reattach carrying a telemetry policy",
			{ type: "reattach", activeSessionId: "active-1", targetActiveSessionId: "active-2", telemetryDisabled: true },
			[{ minProtocol: 7, minSchemaRevision: 14 }, { minProtocol: 7 }],
		],
		[
			"attach carrying owned-session recovery context",
			{ type: "attach", activeSessionId: "active-1", recoveryConfig: { cwd: "/tmp/fresh-owner" } },
			[{ minProtocol: 7, minSchemaRevision: 17, capability: "owned_session_recovery_context" }, { minProtocol: 7 }],
		],
		[
			"the headless completion barrier opting into RLM quiescence",
			{ type: "wait_for_headless_completion", activeSessionId: "active-1", waitForRlmQuiescence: true },
			[{ minProtocol: 7, minSchemaRevision: 18, capability: "rlm_quiescence_barrier" }, { minProtocol: 7 }],
		],
		[
			"one-shot completion with a Bash wait notification",
			{
				type: "wait_for_headless_completion",
				activeSessionId: "active-1",
				waitForRlmQuiescence: true,
				oneShot: "text",
			},
			[
				{ minProtocol: 7, minSchemaRevision: 18, capability: "rlm_quiescence_barrier" },
				{ minProtocol: 7, minSchemaRevision: 50, capability: "one_shot_completion" },
				{ minProtocol: 7 },
			],
		],
		[
			"the headless completion barrier without quiescence",
			{ type: "wait_for_headless_completion", activeSessionId: "active-1" },
			[{ minProtocol: 7 }],
		],
		[
			"cancellation without prompt ownership",
			{ type: "cancel_prompt_admission", activeSessionId: "active-1", admissionId: "a-1" },
			[{ minProtocol: 7, minSchemaRevision: 8, capability: "prompt_admission_cancellation" }],
		],
		[
			"cancellation after prompt ownership",
			{ type: "cancel_prompt_admission", activeSessionId: "active-1", admissionId: "a-1", cancelOwned: true },
			[
				{ minProtocol: 7, minSchemaRevision: 20, capability: "owned_prompt_cancellation" },
				{ minProtocol: 7, minSchemaRevision: 8, capability: "prompt_admission_cancellation" },
			],
		],
	])("gates %s", (_name, command, expected) => {
		expect(getDaemonCommandCompatibilities(command as DaemonCommand)).toEqual(expected);
	});

	it("serializes worker descriptors as identity-only version 2 state", () => {
		const descriptor = {
			version: 1,
			workerId: "worker",
			pid: 123,
			processStartId: "process-start",
			socketPath: "/tmp/worker.sock",
			recoveryJournalPath: "/state/recovery.jsonl",
			orphanProcessJournalPath: "/state/orphans.jsonl",
			supervisorSocketPath: "/tmp/supervisor.sock",
			authenticationToken: "local-worker-token",
			workerInstanceId: "instance-1",
			rootActiveSessionId: "active",
			sessionFile: "/sessions/root.jsonl",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			lifecycle: "ready",
			createCommand: {
				type: "create",
				sessionPath: "/sessions/root.jsonl",
				config: {
					sessionDir: "/legacy/sessions",
					telemetryDisabled: true,
					apiKey: "secret-api-key",
					extensionFlagValues: { providerSecretKey: "secret-extension" },
				},
				env: { PROVIDER_TOKEN: "secret-client-env" },
				launchEnv: { PROVIDER_TOKEN: "secret-launch-env" },
				runtimeMetadata: { parentActiveSessionId: "secret-runtime" },
			},
			launchEnv: { PROVIDER_TOKEN: "secret-top-level-env" },
			consecutiveFailures: 0,
			lastError: "secret-error",
		} as unknown as DaemonWorkerDescriptor;

		const durable = durableDaemonWorkerDescriptor(descriptor);

		expect(durable.version).toBe(2);
		expect(durable.createCommand).toEqual({ type: "create", sessionPath: "/sessions/root.jsonl" });
		expect(durable).toMatchObject({
			workerId: "worker",
			workerInstanceId: "instance-1",
			sessionFile: "/sessions/root.jsonl",
			sessionDir: "/legacy/sessions",
			telemetryDisabled: true,
		});
		expect(JSON.stringify(durable)).not.toContain("secret-");
	});

	it("creates versioned command envelopes and event meta", () => {
		const command = { id: "cmd-1", type: "attach", activeSessionId: "active-1" } as const;

		expect(createDaemonCommandEnvelope(command, "cmd-1", "client-1")).toEqual({
			type: "command",
			id: "cmd-1",
			protocol: DAEMON_PROTOCOL_INFO,
			clientId: "client-1",
			command,
		});
		expect(createDaemonEventMeta("active-1", 3, "2026-01-01T00:00:00.000Z")).toEqual({
			id: "active-1:3",
			protocol: DAEMON_PROTOCOL_INFO,
			activeSessionId: "active-1",
			sequence: 3,
			cursor: { generation: "active-1", sequence: 3 },
			emittedAt: "2026-01-01T00:00:00.000Z",
		});
	});

	it("rejects command envelopes from pre-session-action protocols", () => {
		const command = { id: "cmd-1", type: "attach", activeSessionId: "active-1" } as const;

		expect(isDaemonCommandEnvelope(createDaemonCommandEnvelope(command, "cmd-1", "client-1", 7))).toBe(true);
		expect(isDaemonCommandEnvelope(createDaemonCommandEnvelope(command, "cmd-1", "client-1", 6))).toBe(false);
	});

	it("classifies every command plane and never defaults unknown commands to the session plane", () => {
		// A worker "list" means only that worker's sessions; the supervisor list is authoritative.
		expect(DAEMON_COMMAND_PLANE.list).toBe("control");
		expect(DAEMON_COMMAND_PLANE.prompt).toBe("session");
		expect(isSessionPlaneDaemonCommand("report_render_mode")).toBe(true);
		expect(isSessionPlaneDaemonCommand("no_such_command")).toBe(false);
	});

	it("admits every compatibility-table command, and workers reject only supervisor-only commands", () => {
		const supervisorOnly = [
			"complete_owned_session",
			"get_direct_worker_transport",
			"list_agent_peers",
			"mesh_send",
			"mesh_notify",
			"mesh_replace",
			"move_saved_session",
			"promote_owned_session",
			"reattach",
			"roster_subscribe",
			"roster_unsubscribe",
			"restart_readiness",
			"restart_session",
		];
		const commands = Object.keys(DAEMON_COMMAND_COMPATIBILITY);
		expect([...DAEMON_COMMAND_TYPES]).toEqual(commands);
		expect([...WORKER_DAEMON_COMMAND_TYPES]).toEqual(commands.filter((command) => !supervisorOnly.includes(command)));
	});

	it("reports replay availability from resume cursors", () => {
		expect(createDaemonReplayInfo(undefined, 5, "generation-1")).toEqual({
			status: "complete",
			toSequence: 5,
			toCursor: { generation: "generation-1", sequence: 5 },
		});
		expect(
			createDaemonReplayInfo(
				{ activeSessionId: "active-1", generation: "generation-1", sequence: 5 },
				5,
				"generation-1",
			),
		).toEqual({
			status: "complete",
			fromSequence: 5,
			toSequence: 5,
			fromCursor: { generation: "generation-1", sequence: 5 },
			toCursor: { generation: "generation-1", sequence: 5 },
		});
		expect(createDaemonReplayInfo({ generation: "generation-1", sequence: 10 }, 5, "generation-1")).toEqual({
			status: "unavailable",
			fromSequence: 10,
			toSequence: 5,
			fromCursor: { generation: "generation-1", sequence: 10 },
			toCursor: { generation: "generation-1", sequence: 5 },
			reason: "resume_cursor_ahead_of_session",
		});
		expect(createDaemonReplayInfo({ generation: "generation-1", sequence: 2 }, 5, "generation-1")).toEqual({
			status: "unavailable",
			fromSequence: 2,
			toSequence: 5,
			fromCursor: { generation: "generation-1", sequence: 2 },
			toCursor: { generation: "generation-1", sequence: 5 },
			reason: "event_replay_not_available",
		});
		expect(createDaemonReplayInfo({ generation: "old", sequence: 5 }, 0, "new")).toMatchObject({
			status: "unavailable",
			reason: "event_generation_changed",
			fromCursor: { generation: "old", sequence: 5 },
			toCursor: { generation: "new", sequence: 0 },
		});
	});

	it("salvages command ids from rejected lines regardless of shape validity", () => {
		const oldEnvelope = JSON.stringify(
			createDaemonCommandEnvelope({ type: "list" } as DaemonCommand, "list-1", "old-client", 6),
		);
		expect(salvageDaemonCommandId(oldEnvelope)).toBe("list-1");
		expect(salvageDaemonCommandId(JSON.stringify({ type: "list", id: "bare-1" }))).toBe("bare-1");
		expect(salvageDaemonCommandId(JSON.stringify({ type: null, id: "typeless-1" }))).toBe("typeless-1");
		expect(salvageDaemonCommandId(JSON.stringify({ id: "no-type" }))).toBe("no-type");
		expect(salvageDaemonCommandId(JSON.stringify({ type: "command", id: 7 }))).toBeUndefined();
		expect(salvageDaemonCommandId(JSON.stringify("command"))).toBeUndefined();
		expect(salvageDaemonCommandId("{ not json")).toBeUndefined();
	});

	it("requires cwd before a wire payload counts as a session summary", () => {
		expect(isSessionSummary({ id: "worker-1", sessionId: "session-1", cwd: "/repo" })).toBe(true);
		expect(isSessionSummary({ id: "worker-1", sessionId: "session-1" })).toBe(false);
	});
});
