import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { acquireSessionLease, canonicalSessionPath } from "../src/core/session-lease.js";
import type { DaemonSocketClient } from "../src/modes/daemon/active-session-state.js";
import { DaemonSessionCreateError, deserializeDaemonCreateError } from "../src/modes/daemon/daemon-errors.js";
import {
	createDaemonCommandEnvelope,
	type DaemonCommand,
	type DaemonResponse,
	success,
} from "../src/modes/daemon/daemon-protocol.js";
import { DaemonSupervisor } from "../src/modes/daemon/daemon-supervisor.js";
import { MutationDrainLatch } from "../src/modes/daemon/mutation-drain-latch.js";
import { type Deferred, createDeferred as deferred } from "./suite/scheduling.js";

interface CanWaitSupervisor {
	runIdleEvictionSweep(): Promise<void>;
	handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<DaemonResponse>;
	meshMessageCanWait(record: { sessionId: string }, message: object): Promise<boolean>;
}

function canWaitHarness(root: string) {
	const supervisor = new DaemonSupervisor(join(root, "daemon.sock"), {
		defaultSessionConfig: { cwd: root, agentDir: root },
	});
	Object.assign(supervisor, {
		workers: new Map([["resident", { meshFollowUpCapable: true, client: { isConnected: true } }]]),
		roster: () => new Map([["receiver", { workerId: "resident", summary: { sessionId: "receiver" } }]]),
		familyCatalogEntries: async () => [],
	});
	return supervisor as unknown as CanWaitSupervisor;
}

async function reloadCanWait(root: string, supervisor: CanWaitSupervisor, enabled: boolean) {
	writeFileSync(
		join(root, "settings.json"),
		JSON.stringify({ idleEvictionMinutes: "off", agentMessageCanWait: enabled }),
	);
	await supervisor.runIdleEvictionSweep();
}

const markedMessage = {
	id: "marked",
	ts: 0,
	space: "prime",
	to: "local.receiver",
	from: { id: "local.sender", name: "sender" },
	parts: [
		{ kind: "text", text: "[prime-agent-message v1 can_wait=true]" },
		{ kind: "text", text: "FYI" },
	],
};

interface AdmissionRecord {
	client: DaemonSocketClient;
	activeSessionId: string;
	publicAdmissionId: string;
	workerAdmissionId: string;
	status: "waiting" | "owned" | "cancelled";
	controller: AbortController;
	worker?: unknown;
	workerActiveSessionId?: string;
}

interface SupervisorHarness {
	handleConnection(socket: Socket): void;
	handleLine(client: DaemonSocketClient, line: string): Promise<void>;
	clients: Set<DaemonSocketClient>;
	promptAdmissions: Map<DaemonSocketClient, Map<string, AdmissionRecord>>;
}

function client(id: string): DaemonSocketClient {
	return { id, attachedActiveSessionIds: new Set(), capabilities: new Set() } as DaemonSocketClient;
}

function commandLine(command: DaemonCommand & { id: string }, clientId?: string): string {
	return JSON.stringify(createDaemonCommandEnvelope(command, command.id, clientId));
}

function admissionFor(supervisor: SupervisorHarness, owner: DaemonSocketClient): AdmissionRecord | undefined {
	return [...(supervisor.promptAdmissions.get(owner)?.values() ?? [])][0];
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let index = 0; index < 50; index++) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error("Condition was not reached");
}

// Constructor-bypass harness: the real constructor spawns watchers and needs a
// socket dir. The field list is hand-coupled to what handleLine touches.
function createHarness(
	options: {
		ready?: Promise<void>;
		assertCurrent?: () => Promise<void>;
		findWorker?: (client: DaemonSocketClient, selector: string) => Promise<unknown>;
		forwardToWorker?: (worker: unknown, command: DaemonCommand) => Promise<DaemonResponse>;
		commandJournal?: {
			lookup: ReturnType<typeof vi.fn>;
			begin: ReturnType<typeof vi.fn>;
			recordResult: ReturnType<typeof vi.fn>;
			acknowledge: ReturnType<typeof vi.fn>;
		};
		updateRestartPhase?: "draining" | "fencing" | "prepared";
	} = {},
): SupervisorHarness {
	return Object.assign(Object.create(DaemonSupervisor.prototype), {
		ready: options.ready ?? Promise.resolve(),
		ownership: {
			assertCurrent: options.assertCurrent ?? vi.fn(async () => undefined),
			record: { token: "test-owner", processStartId: "test-process", socketPath: "/tmp/test.sock" },
		},
		workers: new Map(),
		clients: new Set(),
		goalUiFlows: new Map(),
		connectionIds: new WeakMap(),
		sessionInputPauseEpochs: new WeakMap(),
		detachingInputPauseSessions: new WeakMap(),
		protocolClientIds: new WeakMap(),
		promptAdmissions: new Map(),
		sessionInputPauses: new Map(),
		mutationDrain: new MutationDrainLatch(),
		commandJournal: options.commandJournal ?? {
			lookup: vi.fn(() => undefined),
			begin: vi.fn(() => ({ status: "new" })),
			recordResult: vi.fn(),
			acknowledge: vi.fn(),
		},
		updateRestartPhase: options.updateRestartPhase,
		findWorkerForClient: options.findWorker,
		forwardToWorker: options.forwardToWorker,
		write: vi.fn(),
		log: vi.fn(),
	}) as SupervisorHarness;
}

describe("daemon supervisor headless completion forwarding", () => {
	it.each([true, false])("peterkc/prime-agent#411: one-shot wait with worker capability=%s", async (supported) => {
		const request = vi.fn(async () => success(undefined, "wait_for_headless_completion"));
		const worker = {
			descriptor: { lifecycle: "ready", rootActiveSessionId: "session-1" },
			client: {
				request,
				supportsServerCapability: (capability: string) => supported && capability === "one_shot_completion",
			},
		};
		const supervisor = createHarness({
			findWorker: vi.fn(async () => ({ worker, summary: { id: "session-1", activeSessionId: "session-1" } })),
		}) as SupervisorHarness & {
			handleCommand(client: DaemonSocketClient, command: DaemonCommand): Promise<DaemonResponse>;
		};
		Reflect.deleteProperty(supervisor, "forwardToWorker");
		Object.assign(supervisor, { isWorkerStopping: () => false });
		const command = {
			type: "wait_for_headless_completion",
			activeSessionId: "session-1",
			waitForRlmQuiescence: true,
			oneShot: "text",
		} as const;
		const waiting = supervisor.handleCommand(client("connection-owner"), command);
		if (supported) {
			await expect(waiting).resolves.toMatchObject({ success: true });
			expect(request).toHaveBeenCalledExactlyOnceWith(
				command,
				expect.any(Number),
				expect.objectContaining({ noResponseTimeout: true }),
			);
		} else {
			await expect(waiting).rejects.toThrow("older build without one-shot completion");
			expect(request).not.toHaveBeenCalled();
		}
	});
});

describe("daemon supervisor prompt admission ownership", () => {
	it.each(["toggle", "update", "shutdown"] as const)("can-wait switch settings reload: %s", async (scenario) => {
		const root = mkdtempSync(join(tmpdir(), "prime-can-wait-"));
		const supervisor = canWaitHarness(root);
		try {
			expect(await supervisor.meshMessageCanWait({ sessionId: "receiver" }, markedMessage)).toBe(true);
			writeFileSync(
				join(root, "settings.json"),
				JSON.stringify({ idleEvictionMinutes: "off", agentMessageCanWait: false }),
			);
			expect(await supervisor.meshMessageCanWait({ sessionId: "receiver" }, markedMessage)).toBe(true);
			if (scenario !== "toggle") {
				Object.assign(
					supervisor,
					scenario === "update" ? { updateRestartPhase: "draining" } : { shuttingDown: true },
				);
				await supervisor.runIdleEvictionSweep();
				expect(await supervisor.meshMessageCanWait({ sessionId: "receiver" }, markedMessage)).toBe(true);
				Object.assign(supervisor, { updateRestartPhase: undefined, shuttingDown: false });
			}
			await supervisor.runIdleEvictionSweep();
			expect(await supervisor.meshMessageCanWait({ sessionId: "receiver" }, markedMessage)).toBe(false);
			expect(await canWaitHarness(root).meshMessageCanWait({ sessionId: "receiver" }, markedMessage)).toBe(false);
			await reloadCanWait(root, supervisor, true);
			expect(await supervisor.meshMessageCanWait({ sessionId: "receiver" }, markedMessage)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["off-marked", false, { canWait: true }, { canWait: false }, true],
		["on-marked", true, { canWait: true }, { canWait: true }, false],
		["off-unmarked", false, {}, {}, false],
		[
			"off-reply",
			false,
			{ canWait: true, replyTo: "agentmsg_original" },
			{ canWait: false, replyTo: "agentmsg_original" },
			true,
		],
	] as const)("can-wait switch send receipt: %s", async (_name, enabled, scheduling, forwarded, fallback) => {
		const root = mkdtempSync(join(tmpdir(), "prime-can-wait-send-"));
		const supervisor = canWaitHarness(root);
		const receipt = { id: "agentmsg_stored", deliveryStatus: "stored" };
		const send = vi.fn(async () => receipt);
		Object.assign(supervisor, {
			mesh: { resolveAddress: async () => "target", send },
			findWorkerForClient: async () => ({
				worker: { meshDeliveryCapable: true, meshReplacementCapable: true },
				summary: { id: "source", sessionId: "source", sessionFile: join(root, "source.jsonl") },
			}),
		});
		try {
			await reloadCanWait(root, supervisor, enabled);
			const result = await supervisor.handleCommand(client("sender"), {
				type: "mesh_send",
				fromActiveSessionId: "source",
				targetSessionId: "target",
				message: "FYI",
				...scheduling,
			});
			expect(send.mock.calls).toEqual([[expect.any(Object), "target", "FYI", forwarded]]);
			expect(result).toMatchObject({ success: true, data: receipt });
			if (fallback) expect(result).toHaveProperty("data.schedulingFallback", "steer");
			else expect(result).not.toHaveProperty("data.schedulingFallback");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["off, cached mark kept", false, true, true],
		["off, cached steer kept", false, false, false],
		["on, sender mark recorded as on base", true, false, true],
	] as const)("can-wait switch handoff: %s", async (_name, enabled, cached, marked) => {
		const root = mkdtempSync(join(tmpdir(), "prime-can-wait-handoff-"));
		const supervisor = canWaitHarness(root);
		const file = join(root, "target.jsonl");
		writeFileSync(file, "{}");
		const summary = { id: "target", sessionId: "receiver", sessionFile: file, cwd: root };
		const requestWorker = vi.fn(async (_command: unknown, _timeout: number) => ({ success: true }));
		const worker = {
			descriptor: { rootActiveSessionId: "target", lifecycle: "ready", createCommand: {} },
			client: { requestWorker },
			meshDeliveryCapable: true,
			meshReplacementCapable: true,
			meshFollowUpCapable: true,
		};
		Object.assign(supervisor, {
			roster: () => ({ values: () => [][Symbol.iterator](), byActiveSessionId: () => undefined }),
			createOrReuseWorker: async () => worker,
			findWorkerBySessionFile: () => worker,
			findSummaryInWorker: () => summary,
			publishMeshFollowUpState: () => undefined,
		});
		const internals = supervisor as unknown as {
			handoffMeshMessage(
				record: object,
				message: object,
				count: number,
				bind: (client: object) => void,
				open: () => boolean,
				token: string,
				canWait: boolean,
			): Promise<unknown>;
		};
		try {
			await reloadCanWait(root, supervisor, enabled);
			await internals.handoffMeshMessage(
				{ sessionId: "receiver", sessionFile: file },
				markedMessage,
				1,
				() => undefined,
				() => true,
				"attempt",
				cached,
			);
			expect(requestWorker.mock.calls).toEqual([
				[
					expect.objectContaining({ type: "worker_deliver_message", ...(marked ? { canWait: true } : {}) }),
					expect.any(Number),
				],
			]);
			if (!marked) expect(requestWorker.mock.calls[0]![0]).not.toHaveProperty("canWait");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("starts no worker for a mesh message while a copy of the closed target is open (peterkc/prime-agent#275)", async () => {
		const root = mkdtempSync(join(tmpdir(), "prime-mesh-copy-handoff-"));
		const file = join(root, "target.jsonl");
		const copy = join(root, "copy.jsonl");
		for (const path of [file, copy]) writeFileSync(path, `${JSON.stringify({ type: "session", id: "receiver" })}\n`);
		const createOrReuseWorker = vi.fn(async () => {
			throw new Error("worker requested");
		});
		let resident = false;
		const openingWorkers = new Map<string, object>();
		const supervisor = Object.assign(canWaitHarness(root), {
			createOrReuseWorker,
			openingWorkers,
			findWorkerBySessionFile: () => (resident ? {} : undefined),
		}) as unknown as { handoffMeshMessage(...args: unknown[]): Promise<unknown> };
		const handoff = () =>
			supervisor.handoffMeshMessage(
				{ sessionId: "receiver", sessionFile: file },
				markedMessage,
				1,
				() => undefined,
				() => true,
				"attempt",
				false,
			);
		vi.stubEnv("PRIME_AGENT_INTERNAL_SESSION_LEASES", "1");
		const lease = acquireSessionLease(copy, root);
		try {
			await expect(handoff()).rejects.toThrow(`another file with this ID is open: ${canonicalSessionPath(copy)}`);
			expect(createOrReuseWorker).not.toHaveBeenCalled();
			resident = true;
			await expect(handoff()).rejects.toThrow("worker requested");
			resident = false;
			// The message joins a worker that is still opening the target.
			openingWorkers.set(canonicalSessionPath(file), {});
			await expect(handoff()).rejects.toThrow("worker requested");
			openingWorkers.clear();
			lease?.release();
			await expect(handoff()).rejects.toThrow("worker requested");
		} finally {
			lease?.release();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(["parent", "child", "sibling", "unknown", "old-worker"] as const)(
		"derives marked policy from authenticated receiver family truth (%s)",
		async (relationship) => {
			const root = { id: "root", depth: 0, status: "running" };
			const receiver = { id: "receiver", depth: 1, status: "running", parentSessionId: "root" };
			const sender =
				relationship === "parent"
					? root
					: {
							id: "sender",
							depth: relationship === "child" ? 2 : 1,
							status: "idle",
							...(relationship === "child"
								? { parentSessionId: "receiver" }
								: relationship === "sibling"
									? { parentSessionId: "root" }
									: {}),
						};
			const directoryEntryForPrincipal = vi.fn(() => ({ sessionId: sender.id }));
			const supervisor = Object.assign(createHarness(), {
				mesh: { directoryEntryForPrincipal },
				roster: () => new Map([["receiver", { workerId: "worker", summary: { sessionId: "receiver" } }]]),
				workers: new Map([["worker", { meshFollowUpCapable: relationship !== "old-worker" }]]),
				familyCatalogEntries: async () => [root, receiver, sender],
			}) as unknown as { meshMessageCanWait(record: { sessionId: string }, message: object): Promise<boolean> };
			const message = {
				id: "mark",
				ts: 0,
				space: "prime",
				from: { id: "authenticated.sender", name: "parent:spoof", sessionId: "root" },
				to: "local.receiver",
				fromRelationship: "parent",
				parts: [
					{ kind: "text", text: "[prime-agent-message v1 can_wait=true]" },
					{ kind: "text", text: "payload" },
				],
			};
			await expect(supervisor.meshMessageCanWait({ sessionId: "receiver" }, message)).resolves.toBe(
				relationship === "sibling" || relationship === "unknown",
			);
			if (relationship !== "old-worker")
				expect(directoryEntryForPrincipal).toHaveBeenCalledExactlyOnceWith("authenticated.sender");
		},
	);

	it.each<[string, DaemonCommand?]>([
		["shutdown"],
		["lease"],
		["parse"],
		["ready"],
		["ownership"],
		["fence"],
		["update"],
		["post-dispatch"],
		["shutdown", { type: "create" }],
		["parse", { type: "create" }],
		["shutdown", { type: "list" }],
		["parse", { type: "list" }],
		["shutdown", { type: "mesh_send", fromActiveSessionId: "a", targetSessionId: "b", message: "hello" }],
		["parse", { type: "mesh_send", fromActiveSessionId: "a", targetSessionId: "b", message: "hello" }],
	])(
		"mesh-notify/legacy distinguishes %s refusal before dispatch from uncertainty (%j)",
		async (stage, command = { type: "mesh_notify", target: "b", message: "hello" }) => {
			const error = new Error("shutting down; retry the command");
			const dispatch = vi.fn(async () => success("notice", "mesh_notify", { outcome: "stored" }));
			const owner = client("notify-client");
			const current = vi.fn(async () => undefined);
			if (stage === "ownership") current.mockRejectedValueOnce(error);
			if (stage === "fence" || stage === "post-dispatch")
				current.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
			const supervisor = Object.assign(createHarness({ assertCurrent: current }), {
				handleCommand: dispatch,
				write: vi.fn(),
				shuttingDown: stage === "shutdown",
				socketLeaseCompromise: stage === "lease" ? error : undefined,
				idleEvictionFence: stage === "fence" ? Promise.resolve() : undefined,
				updateRestartPhase: stage === "update" ? "fencing" : undefined,
			});
			if (stage === "ready") Object.assign(supervisor, { ready: Promise.reject(error) });
			const line = commandLine({ ...command, id: "notice" });
			await supervisor.handleLine(owner, stage === "parse" ? JSON.stringify({ id: "notice", command }) : line);
			expect(dispatch).toHaveBeenCalledTimes(stage === "post-dispatch" ? 1 : 0);
			const response = supervisor.write.mock.calls[0]![1] as Extract<DaemonResponse, { success: false }>;
			const untyped = ["shutdown", "lease", "parse", "post-dispatch"].includes(stage);
			expect(response).toMatchObject({
				id: "notice",
				success: false,
				...(stage === "post-dispatch"
					? { command: command.type, error: error.message }
					: untyped
						? { command: stage === "parse" ? "parse" : "dispatch" }
						: { errorInfo: { code: stage === "update" ? "update_restarting" : "command_not_dispatched" } }),
			});
			if (command.type === "create")
				expect(deserializeDaemonCreateError(response)).toBeInstanceOf(DaemonSessionCreateError);
			if (untyped) expect(response).not.toHaveProperty("errorInfo");
		},
	);

	it("registers a prompt synchronously before readiness and ownership awaits", async () => {
		const ready = deferred<void>();
		const ownership = deferred<void>();
		const workerLookup = deferred<unknown>();
		const supervisor = createHarness({
			ready: ready.promise,
			assertCurrent: () => ownership.promise,
			findWorker: vi.fn(() => workerLookup.promise),
		});
		const owner = client("connection-owner");
		const prompt = {
			id: "prompt-1",
			type: "prompt",
			activeSessionId: "session-1",
			admissionId: "public-admission",
			message: "hello",
		} satisfies DaemonCommand;

		const pendingPrompt = supervisor.handleLine(owner, commandLine(prompt));
		const admission = admissionFor(supervisor, owner);
		expect(admission).toMatchObject({
			client: owner,
			activeSessionId: "session-1",
			publicAdmissionId: "public-admission",
			status: "waiting",
		});

		ready.resolve();
		await Promise.resolve();
		expect(admissionFor(supervisor, owner)).toBe(admission);
		ownership.resolve();
		await Promise.resolve();
		expect(admissionFor(supervisor, owner)).toBe(admission);
		workerLookup.reject(new Error("worker lookup stopped"));
		await pendingPrompt;
		expect(admissionFor(supervisor, owner)).toBeUndefined();
	});

	it("cleans up restart-fenced prompt admissions so the same id can retry", async () => {
		const supervisor = createHarness();
		(supervisor as unknown as { updateRestartPhase: "fencing" }).updateRestartPhase = "fencing";
		const owner = client("connection-owner");
		const prompt = {
			id: "prompt-1",
			type: "prompt",
			activeSessionId: "session-1",
			admissionId: "retryable-admission",
			message: "hello",
		} satisfies DaemonCommand;

		await supervisor.handleLine(owner, commandLine(prompt));
		expect(supervisor.promptAdmissions.size).toBe(0);

		await supervisor.handleLine(owner, commandLine({ ...prompt, id: "prompt-2" }));
		expect(supervisor.promptAdmissions.size).toBe(0);
	});

	it("rejects restart-fenced cancellation before mutating its admission", async () => {
		const supervisor = createHarness({ updateRestartPhase: "fencing" });
		const owner = client("connection-owner");
		const admission: AdmissionRecord = {
			client: owner,
			activeSessionId: "session-1",
			publicAdmissionId: "public-admission",
			workerAdmissionId: "worker-admission",
			status: "waiting",
			controller: new AbortController(),
		};
		supervisor.promptAdmissions.set(owner, new Map([["session-1\0public-admission", admission]]));

		await supervisor.handleLine(
			owner,
			commandLine({
				id: "cancel-1",
				type: "cancel_prompt_admission",
				activeSessionId: "session-1",
				admissionId: "public-admission",
			} satisfies DaemonCommand),
		);

		expect(admission.status).toBe("waiting");
		expect(admission.controller.signal.aborted).toBe(false);
	});

	it("admits only one concurrent mutation with the same journal identity", async () => {
		let begun = false;
		const commandJournal = {
			lookup: vi.fn(() => undefined),
			begin: vi.fn(() => {
				if (begun) return { status: "pending" as const };
				begun = true;
				return { status: "new" as const };
			}),
			recordResult: vi.fn(),
			acknowledge: vi.fn(),
		};
		const forward = deferred<DaemonResponse>();
		const supervisor = createHarness({
			commandJournal,
			findWorker: vi.fn(async () => ({
				worker: { descriptor: { lifecycle: "ready", rootActiveSessionId: "session-1" } },
				summary: { id: "session-1", activeSessionId: "session-1" },
			})),
			forwardToWorker: vi.fn(() => forward.promise),
		});
		const owner = client("connection-owner");
		const command = createDaemonCommandEnvelope(
			{ id: "prompt-1", type: "prompt", activeSessionId: "session-1", message: "hello" },
			"prompt-1",
			"logical-client",
		);

		const first = supervisor.handleLine(owner, JSON.stringify(command));
		const second = supervisor.handleLine(owner, JSON.stringify(command));
		await waitFor(() => commandJournal.begin.mock.calls.length === 2);
		expect(
			(supervisor as unknown as { forwardToWorker: ReturnType<typeof vi.fn> }).forwardToWorker,
		).toHaveBeenCalledOnce();
		forward.resolve({ type: "response", command: "prompt", success: true });
		await Promise.all([first, second]);
	});

	it("journals a successful mutation when graceful shutdown begins during dispatch", async () => {
		const commandJournal = {
			lookup: vi.fn(() => undefined),
			begin: vi.fn(() => ({ status: "new" as const })),
			recordResult: vi.fn(),
			acknowledge: vi.fn(),
		};
		const response = { type: "response", command: "prompt", success: true } as const;
		let supervisor: SupervisorHarness;
		supervisor = createHarness({
			commandJournal,
			findWorker: vi.fn(async () => ({
				worker: { descriptor: { lifecycle: "ready", rootActiveSessionId: "session-1" } },
				summary: { id: "session-1", activeSessionId: "session-1" },
			})),
			forwardToWorker: vi.fn(async () => {
				(supervisor as unknown as { shuttingDown: boolean }).shuttingDown = true;
				return response;
			}),
		});
		const owner = client("connection-owner");
		const command = createDaemonCommandEnvelope(
			{ id: "prompt-1", type: "prompt", activeSessionId: "session-1", message: "hello" },
			"prompt-1",
			"logical-client",
		);

		await supervisor.handleLine(owner, JSON.stringify(command));

		expect(commandJournal.recordResult).toHaveBeenCalledWith("logical-client", "prompt-1", response);
		expect((supervisor as unknown as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenLastCalledWith(
			owner,
			response,
		);
	});

	it.each(["response lost", "not connected"] as const)("#178 forwarded restore step: %s", async (mode) => {
		const request = vi.fn(async () => {
			throw new Error("worker socket closed");
		});
		const worker = {
			descriptor: { lifecycle: "ready", rootActiveSessionId: "session-1" },
			client: { isConnected: mode === "response lost", request },
		};
		const supervisor = createHarness({
			findWorker: vi.fn(async () => ({ worker, summary: { id: "session-1", activeSessionId: "session-1" } })),
		});
		Reflect.deleteProperty(supervisor, "forwardToWorker");
		Object.assign(supervisor, { canRetryFailedWorker: () => false, isWorkerStopping: () => false });
		const owner = client("connection-owner");
		await supervisor.handleLine(
			owner,
			commandLine(
				{ id: "prompt-1", type: "prompt", activeSessionId: "session-1", message: "continue" },
				"logical-client",
			),
		);
		const write = (supervisor as unknown as { write: ReturnType<typeof vi.fn> }).write;
		if (mode === "response lost") {
			expect(request).toHaveBeenCalledOnce();
			expect(write).toHaveBeenLastCalledWith(
				owner,
				expect.objectContaining({
					success: false,
					errorInfo: { code: "command_result_uncertain", clientId: "logical-client", commandId: "prompt-1" },
				}),
			);
		} else {
			expect(request).not.toHaveBeenCalled();
			expect(write).toHaveBeenLastCalledWith(owner, expect.objectContaining({ success: false }));
		}
	});

	it("does not journal a mutation before an eviction-fence ownership recheck", async () => {
		const idleEvictionFence = deferred<void>();
		let ownershipChecks = 0;
		const commandJournal = {
			lookup: vi.fn(() => undefined),
			begin: vi.fn(() => ({ status: "new" as const })),
			recordResult: vi.fn(),
			acknowledge: vi.fn(),
		};
		const supervisor = createHarness({
			commandJournal,
			assertCurrent: vi.fn(async () => {
				ownershipChecks++;
				if (ownershipChecks > 1) throw new Error("supervisor ownership changed");
			}),
		});
		(supervisor as unknown as { idleEvictionFence: Promise<void> }).idleEvictionFence = idleEvictionFence.promise;
		const owner = client("connection-owner");
		const command = createDaemonCommandEnvelope(
			{ id: "prompt-1", type: "prompt", activeSessionId: "session-1", message: "hello" },
			"prompt-1",
			"logical-client",
		);

		const pending = supervisor.handleLine(owner, JSON.stringify(command));
		await waitFor(() => ownershipChecks === 1);
		expect(commandJournal.begin).not.toHaveBeenCalled();
		idleEvictionFence.resolve();
		await pending;

		expect(commandJournal.begin).not.toHaveBeenCalled();
		expect(commandJournal.recordResult).not.toHaveBeenCalled();
	});

	it("lets the originating connection cancel before worker lookup starts", async () => {
		const ready = deferred<void>();
		const findWorker = vi.fn(async () => {
			throw new Error("worker lookup should not run");
		});
		const supervisor = createHarness({ ready: ready.promise, findWorker });
		const owner = client("connection-owner");
		const pendingPrompt = supervisor.handleLine(
			owner,
			commandLine({
				id: "prompt-1",
				type: "prompt",
				activeSessionId: "session-1",
				admissionId: "public-admission",
				message: "hello",
			} satisfies DaemonCommand),
		);
		const pendingCancel = supervisor.handleLine(
			owner,
			commandLine({
				id: "cancel-1",
				type: "cancel_prompt_admission",
				activeSessionId: "session-1",
				admissionId: "public-admission",
			} satisfies DaemonCommand),
		);

		await pendingPrompt;
		expect(findWorker).not.toHaveBeenCalled();
		ready.resolve();
		await pendingCancel;
		expect(admissionFor(supervisor, owner)).toBeUndefined();
	});

	it("returns the captured outcome when cancellation handling follows prompt cleanup", async () => {
		const cancelOwnership = deferred<void>();
		let ownershipChecks = 0;
		const workerPrompt = deferred<DaemonResponse>();
		const worker = { descriptor: { lifecycle: "ready", rootActiveSessionId: "worker-session" } };
		const supervisor = createHarness({
			assertCurrent: () => (++ownershipChecks === 2 ? cancelOwnership.promise : Promise.resolve()),
			findWorker: vi.fn(async () => ({
				worker,
				summary: { id: "worker-session", activeSessionId: "worker-session" },
			})),
			forwardToWorker: vi.fn(async () => workerPrompt.promise),
		});
		const owner = client("connection-owner");
		const pendingPrompt = supervisor.handleLine(
			owner,
			commandLine({
				id: "prompt-1",
				type: "prompt",
				activeSessionId: "session-1",
				admissionId: "public-admission",
				message: "hello",
			} satisfies DaemonCommand),
		);
		await waitFor(() => admissionFor(supervisor, owner)?.worker !== undefined);
		const pendingCancel = supervisor.handleLine(
			owner,
			commandLine({
				id: "cancel-1",
				type: "cancel_prompt_admission",
				activeSessionId: "session-1",
				admissionId: "public-admission",
			} satisfies DaemonCommand),
		);
		workerPrompt.resolve({ type: "response", command: "prompt", success: true });
		await pendingPrompt;
		expect(admissionFor(supervisor, owner)).toBeUndefined();
		cancelOwnership.resolve();
		await pendingCancel;

		expect((supervisor as unknown as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenLastCalledWith(
			owner,
			expect.objectContaining({ success: true, data: { status: "owned" } }),
		);
	});

	it("never downgrades a cancelled admission on repeated cancels", async () => {
		const worker = { descriptor: { lifecycle: "ready", rootActiveSessionId: "worker-session" } };
		const forwardToWorker = vi.fn(async (_worker: unknown, command: DaemonCommand) => {
			if (command.type === "cancel_prompt_admission") {
				return success(command.id, command.type, { status: "unknown" as const });
			}
			return new Promise<DaemonResponse>(() => {});
		});
		const supervisor = createHarness({
			findWorker: vi.fn(async () => ({
				worker,
				summary: { id: "worker-session", activeSessionId: "worker-session" },
			})),
			forwardToWorker,
		});
		const owner = client("connection-owner");
		void supervisor.handleLine(
			owner,
			commandLine({
				id: "prompt-1",
				type: "prompt",
				activeSessionId: "session-1",
				admissionId: "public-admission",
				message: "hello",
			} satisfies DaemonCommand),
		);
		await waitFor(() => admissionFor(supervisor, owner)?.worker !== undefined);
		const admission = admissionFor(supervisor, owner);
		expect(admission).toBeDefined();
		if (!admission) throw new Error("admission not registered");
		admission.status = "cancelled";

		await supervisor.handleLine(
			owner,
			commandLine({
				id: "cancel-1",
				type: "cancel_prompt_admission",
				activeSessionId: "session-1",
				admissionId: "public-admission",
			} satisfies DaemonCommand),
		);

		expect(forwardToWorker).not.toHaveBeenCalledWith(
			worker,
			expect.objectContaining({ type: "cancel_prompt_admission" }),
		);
		expect(admission.status).toBe("cancelled");
		expect((supervisor as unknown as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenLastCalledWith(
			owner,
			expect.objectContaining({ success: true, data: { status: "cancelled" } }),
		);
	});

	it("isolates public ids by connection and forwards only opaque worker ids", async () => {
		const ownerA = client("connection-a");
		const ownerB = client("connection-b");
		const attacker = client("connection-attacker");
		const worker = {
			descriptor: { lifecycle: "ready", rootActiveSessionId: "worker-session" },
		};
		const promptResponses = new Map<string, Deferred<DaemonResponse>>();
		const cancelResponses = new Map<string, Deferred<DaemonResponse>>();
		const forwarded: DaemonCommand[] = [];
		const supervisor = createHarness({
			findWorker: vi.fn(async () => ({
				worker,
				summary: { id: "worker-session", activeSessionId: "worker-session" },
			})),
			forwardToWorker: vi.fn(async (_worker, command) => {
				forwarded.push(command);
				const admissionId = "admissionId" in command ? command.admissionId : undefined;
				if (!admissionId) throw new Error("Expected an internal admission id");
				const pending = deferred<DaemonResponse>();
				if (command.type === "cancel_prompt_admission") cancelResponses.set(admissionId, pending);
				else promptResponses.set(admissionId, pending);
				return pending.promise;
			}),
		});
		const makePrompt = (id: string) =>
			({
				id,
				type: "prompt",
				activeSessionId: "public-session",
				admissionId: "shared-public-id",
				message: id,
			}) as const satisfies DaemonCommand;

		const pendingA = supervisor.handleLine(ownerA, commandLine(makePrompt("prompt-a")));
		const pendingB = supervisor.handleLine(ownerB, commandLine(makePrompt("prompt-b")));
		await waitFor(() => promptResponses.size === 2);
		const admissionA = admissionFor(supervisor, ownerA)!;
		const admissionB = admissionFor(supervisor, ownerB)!;
		expect(admissionA.workerAdmissionId).not.toBe(admissionB.workerAdmissionId);
		expect([...promptResponses.keys()].sort()).toEqual(
			[admissionA.workerAdmissionId, admissionB.workerAdmissionId].sort(),
		);
		expect(forwarded.filter((command) => command.type === "prompt")).toEqual([
			expect.objectContaining({ admissionId: admissionA.workerAdmissionId }),
			expect.objectContaining({ admissionId: admissionB.workerAdmissionId }),
		]);

		const spoofedCancel = {
			id: "spoofed-cancel",
			type: "cancel_prompt_admission",
			activeSessionId: "public-session",
			admissionId: "shared-public-id",
		} as const satisfies DaemonCommand;
		await supervisor.handleLine(
			attacker,
			JSON.stringify(createDaemonCommandEnvelope(spoofedCancel, spoofedCancel.id, ownerA.id)),
		);
		expect(cancelResponses.size).toBe(0);
		expect(admissionFor(supervisor, ownerA)).toBe(admissionA);
		expect(admissionFor(supervisor, ownerB)).toBe(admissionB);

		const pendingCancelA = supervisor.handleLine(ownerA, commandLine({ ...spoofedCancel, id: "cancel-a" }));
		await waitFor(() => cancelResponses.has(admissionA.workerAdmissionId));
		expect(cancelResponses.has(admissionB.workerAdmissionId)).toBe(false);
		expect(admissionFor(supervisor, ownerA)).toBe(admissionA);

		cancelResponses.get(admissionA.workerAdmissionId)!.resolve({
			id: "worker-cancel",
			type: "response",
			command: "cancel_prompt_admission",
			success: true,
			data: { status: "cancelled" },
		});
		await pendingCancelA;
		// The cancel response must not discard the record while the original forward is unsettled.
		expect(admissionFor(supervisor, ownerA)).toBe(admissionA);
		expect(admissionA.status).toBe("cancelled");

		promptResponses.get(admissionA.workerAdmissionId)!.resolve({
			id: "worker-prompt-a",
			type: "response",
			command: "prompt",
			success: false,
			error: "Prompt admission was cancelled.",
		});
		await pendingA;
		expect(admissionFor(supervisor, ownerA)).toBeUndefined();
		expect(admissionFor(supervisor, ownerB)).toBe(admissionB);

		promptResponses.get(admissionB.workerAdmissionId)!.resolve({
			id: "worker-prompt-b",
			type: "response",
			command: "prompt",
			success: true,
		});
		await pendingB;
		expect(admissionFor(supervisor, ownerB)).toBeUndefined();
	});

	it("cancels a mapped waiting admission when its originating socket closes", async () => {
		const worker = {
			descriptor: { lifecycle: "ready", rootActiveSessionId: "worker-session" },
		};
		const promptResponse = deferred<DaemonResponse>();
		const cancelResponse = deferred<DaemonResponse>();
		const deliveredPrompt = vi.fn();
		const forwarded: DaemonCommand[] = [];
		const supervisor = createHarness({
			findWorker: vi.fn(async () => ({
				worker,
				summary: { id: "worker-session", activeSessionId: "worker-session" },
			})),
			forwardToWorker: vi.fn(async (_worker, command) => {
				forwarded.push(command);
				if (command.type === "cancel_prompt_admission") {
					const response = await cancelResponse.promise;
					promptResponse.resolve({
						type: "response",
						command: "prompt",
						success: false,
						error: "Prompt admission was cancelled.",
					});
					return response;
				}
				return promptResponse.promise.then((response) => {
					if (response.success) deliveredPrompt();
					return response;
				});
			}),
		});
		const socket = new PassThrough() as unknown as Socket;
		Object.assign(socket, { destroyed: false });
		supervisor.handleConnection(socket);
		const owner = [...supervisor.clients][0]!;
		const pendingPrompt = supervisor.handleLine(
			owner,
			commandLine({
				id: "prompt-1",
				type: "prompt",
				activeSessionId: "public-session",
				admissionId: "public-admission",
				message: "must not arrive",
			} satisfies DaemonCommand),
		);
		await waitFor(() => forwarded.some((command) => command.type === "prompt"));
		const admission = admissionFor(supervisor, owner)!;

		socket.emit("close");
		await waitFor(() => forwarded.some((command) => command.type === "cancel_prompt_admission"));
		expect(forwarded.at(-1)).toEqual({
			type: "cancel_prompt_admission",
			activeSessionId: "worker-session",
			admissionId: admission.workerAdmissionId,
		});
		expect(admissionFor(supervisor, owner)).toBe(admission);

		cancelResponse.resolve({
			type: "response",
			command: "cancel_prompt_admission",
			success: true,
			data: { status: "cancelled" },
		});
		await pendingPrompt;
		expect(admission.status).toBe("cancelled");
		expect(deliveredPrompt).not.toHaveBeenCalled();
		expect(admissionFor(supervisor, owner)).toBeUndefined();
		expect(forwarded.filter((command) => command.type === "prompt")).toHaveLength(1);
	});

	it("leaves an admission delivered when ownership wins before socket close", async () => {
		const worker = {
			descriptor: { lifecycle: "ready", rootActiveSessionId: "worker-session" },
		};
		const promptResponse = deferred<DaemonResponse>();
		const deliveredPrompt = vi.fn();
		let workerOwnsAdmission = false;
		const forwarded: DaemonCommand[] = [];
		const supervisor = createHarness({
			findWorker: vi.fn(async () => ({
				worker,
				summary: { id: "worker-session", activeSessionId: "worker-session" },
			})),
			forwardToWorker: vi.fn(async (_worker, command) => {
				forwarded.push(command);
				if (command.type === "cancel_prompt_admission") {
					return {
						type: "response",
						command: "cancel_prompt_admission",
						success: true,
						data: { status: workerOwnsAdmission ? "owned" : "cancelled" },
					} satisfies DaemonResponse;
				}
				return promptResponse.promise.then((response) => {
					if (response.success) deliveredPrompt();
					return response;
				});
			}),
		});
		const socket = new PassThrough() as unknown as Socket;
		Object.assign(socket, { destroyed: false });
		supervisor.handleConnection(socket);
		const owner = [...supervisor.clients][0]!;
		const pendingPrompt = supervisor.handleLine(
			owner,
			commandLine({
				id: "prompt-1",
				type: "prompt",
				activeSessionId: "public-session",
				admissionId: "public-admission",
				message: "delivered",
			} satisfies DaemonCommand),
		);
		await waitFor(() => forwarded.some((command) => command.type === "prompt"));
		const admission = admissionFor(supervisor, owner)!;

		workerOwnsAdmission = true;
		socket.emit("close");
		await waitFor(() => forwarded.some((command) => command.type === "cancel_prompt_admission"));
		await waitFor(() => admission.status === "owned");
		promptResponse.resolve({
			type: "response",
			command: "prompt",
			success: true,
		});
		await pendingPrompt;
		expect(admission.status).toBe("owned");
		expect(deliveredPrompt).toHaveBeenCalledOnce();
		expect(admissionFor(supervisor, owner)).toBeUndefined();
		expect(forwarded.filter((command) => command.type === "prompt")).toHaveLength(1);
	});

	it("closes an update-restart shutdown as update and a plain shutdown as shutdown", async () => {
		const shutdownCalls: Array<{ closingReason?: string; force: boolean }> = [];
		const supervisor = createHarness({ updateRestartPhase: "prepared" });
		(supervisor as unknown as Record<string, unknown>).shutdown = (
			_exitCode: number,
			fate: { reason?: string; force?: boolean },
		) => {
			shutdownCalls.push({ closingReason: fate.reason, force: fate.force === true });
			// The real method never returns (process.exit); match that without exiting.
			return new Promise<never>(() => undefined);
		};
		const owner = client("shutdown-requester");

		// The coordinator stops a prepared daemon without force; a plain stop stays "shutdown".
		await supervisor.handleLine(owner, commandLine({ id: "shutdown-1", type: "shutdown" }));
		await new Promise((resolveImmediate) => setImmediate(resolveImmediate));
		(supervisor as unknown as { updateRestartPhase: undefined }).updateRestartPhase = undefined;
		await supervisor.handleLine(owner, commandLine({ id: "shutdown-2", type: "shutdown", force: true }));
		await new Promise((resolveImmediate) => setImmediate(resolveImmediate));

		expect(shutdownCalls).toEqual([
			{ closingReason: "update", force: false },
			{ closingReason: "shutdown", force: true },
		]);
	});
});
