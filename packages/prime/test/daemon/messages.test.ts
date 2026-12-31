import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import * as compat from "@earendil-works/pi-ai/compat";
import {
	type CustomMessageEntry,
	createAgentSession,
	DefaultResourceLoader,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ModelRuntime,
	type SessionInput,
	type SessionInputPort,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonInput } from "../../src/daemon/input.ts";
import { acquireSessionLease } from "../../src/daemon/lease.ts";
import {
	AGENT_MESSAGE_CUSTOM_TYPE,
	type AgentMessageDelivery,
	type AgentMessageReceipt,
	type AgentSessionMessageEndpoint,
	familyMessageHostHandlers,
	type LocalFamilyRow,
	type Member,
	type PeerRoot,
} from "../../src/daemon/messages.ts";
import {
	DaemonError,
	type Descriptor,
	type FamilyRequest,
	request,
	type WorkerInbound,
} from "../../src/daemon/protocol.ts";
import { childSessionPath, readChildLedger } from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { loadWorkerResources, openHostedSession } from "../../src/daemon/worker.ts";
import { ReplKernelManager } from "../../src/kernel/repl-manager.ts";
import type { HostRequestHandlers, KernelSentAgentMessage, KernelSnapshotConfig } from "../../src/kernel/shared.ts";
import { beforeFourthCompaction, cutoffFixture, cutoffModel } from "./compaction-fixture.ts";

const venv = `${ENV_PREFIX}_KERNEL_VENV`;
const settings = { retry: { enabled: false, provider: { maxRetries: 0 } }, cacheWarming: "off" };
let dir: string;
let agent: string;
let setupAt: number;
let bodyAt: number;
const cleanups: (() => void | Promise<void>)[] = [];
beforeEach(() => {
	setupAt = performance.now();
	dir = realpathSync(mkdtempSync(join(tmpdir(), "fm-")));
	agent = join(dir, "a");
	mkdirSync(agent);
	vi.stubEnv(ENV_AGENT_DIR, agent);
	vi.stubEnv("PI_AGENT_HOME", agent);
	vi.stubEnv(venv, process.env[venv] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)));
	writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	bodyAt = performance.now();
});
afterEach(async ({ task }) => {
	const done = performance.now();
	try {
		while (cleanups.length) await cleanups.pop()!();
	} finally {
		vi.restoreAllMocks();
		console.info("family timing", task.name, {
			body: Math.round(done - bodyAt),
			setup: Math.round(bodyAt - setupAt),
			cleanup: Math.round(performance.now() - done),
		});
	}
});

function descriptor(name: string): Descriptor {
	return { activeSessionId: name, cwd: dir, sessionPath: join(dir, `${name}.jsonl`), name };
}
async function models(model: Partial<typeof cutoffModel> = {}) {
	const faux = fauxProvider({ provider: "faux-family", models: [{ id: "primary", ...model }, { id: "other" }] });
	const runtime = await ModelRuntime.create({
		authPath: join(agent, "auth.json"),
		modelsPath: join(agent, "models.json"),
	});
	runtime.registerNativeProvider(faux.provider);
	return { faux, runtime };
}
async function open(
	name: string,
	modelRuntime: ModelRuntime,
	model: NonNullable<Parameters<typeof openHostedSession>[0]["selection"]>["model"],
) {
	const hosted = await openHostedSession({
		descriptor: descriptor(name),
		agentDir: agent,
		modelRuntime,
		mode: "create",
		selection: { model },
	});
	cleanups.push(() => hosted.close("restart"));
	return hosted;
}
async function kernel(handlers: HostRequestHandlers, snapshot?: KernelSnapshotConfig) {
	const manager = new ReplKernelManager({
		cwd: dir,
		python: join(process.env[venv]!, process.platform === "win32" ? "Scripts/python.exe" : "bin/python"),
		env: { PI_AGENT_KERNEL_FAMILY: "1" },
		snapshot,
		hostHandlers: handlers,
		orphanJournalParent: dir,
	});
	cleanups.push(async () => {
		await manager.shutdown();
	});
	await manager.start();
	return manager;
}
function received(session: Awaited<ReturnType<typeof open>>["session"]) {
	return session.sessionManager
		.getEntries()
		.filter(
			(entry): entry is CustomMessageEntry =>
				entry.type === "custom_message" && entry.customType === AGENT_MESSAGE_CUSTOM_TYPE,
		);
}
const send = (handlers: HostRequestHandlers, payload: Record<string, unknown>) =>
	handlers["agent_message.send"]!({ message: "hello", ...payload });
function saved(name: string, sessionId = name): LocalFamilyRow {
	return { kind: "local", cwd: dir, endpoint: { sessionName: name, sessionId, runtimeKind: "subagent" } };
}
const wrap = (row: LocalFamilyRow, relationship: Member["relationship"]): Member => ({ ...row, relationship });

// Trap dispatch at the two SDK stream entry points and the lower pi-ai Models entry points.
// A different model, provider, or direct pi-ai call is not filtered out. An already-running
// recipient's async context belongs to its prompt, not the sender. No clock or process-global flag.
const sendOrigin = new AsyncLocalStorage<Record<string, unknown>>();
function trapRequests() {
	const requests: { send: Record<string, unknown>; model: string; sessionId: string | undefined }[] = [];
	for (const owner of [
		ModelRuntime.prototype,
		Object.getPrototypeOf(createModels()) as Pick<ModelRuntime, "stream" | "streamSimple">,
	]) {
		const stream = owner.stream;
		const streamSimple = owner.streamSimple;
		vi.spyOn(owner, "stream").mockImplementation(function (this: ModelRuntime, model, context, options) {
			const origin = sendOrigin.getStore();
			if (origin) requests.push({ send: origin, model: model.id, sessionId: options?.sessionId });
			return stream.call(this, model, context, options);
		});
		vi.spyOn(owner, "streamSimple").mockImplementation(function (this: ModelRuntime, model, context, options) {
			const origin = sendOrigin.getStore();
			if (origin) requests.push({ send: origin, model: model.id, sessionId: options?.sessionId });
			return streamSimple.call(this, model, context, options);
		});
	}
	const stream = compat.stream;
	const streamSimple = compat.streamSimple;
	vi.spyOn(compat, "stream").mockImplementation((model, context, options) => {
		const origin = sendOrigin.getStore();
		if (origin) requests.push({ send: origin, model: model.id, sessionId: options?.sessionId });
		return stream(model, context, options);
	});
	vi.spyOn(compat, "streamSimple").mockImplementation((model, context, options) => {
		const origin = sendOrigin.getStore();
		if (origin) requests.push({ send: origin, model: model.id, sessionId: options?.sessionId });
		return streamSimple(model, context, options);
	});
	return requests;
}

describe("live Python family helpers", () => {
	let session: Awaited<ReturnType<typeof open>>;
	let manager: ReplKernelManager;
	let family: Member[];
	let handlers: HostRequestHandlers;
	let requests: ReturnType<typeof trapRequests>;
	beforeEach(async () => {
		const { faux, runtime } = await models();
		faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("ack")));
		session = await open("recipient", runtime, faux.getModel());
		family = [];
		handlers = familyMessageHostHandlers(
			() => saved("me"),
			async () => family,
		);
		requests = trapRequests();
		const sendHandler = handlers["agent_message.send"]!;
		handlers["agent_message.send"] = (payload) => sendOrigin.run(payload, () => sendHandler(payload));
		manager = await kernel(handlers);
		bodyAt = performance.now();
	});
	afterEach(async () => {
		if (!session || !requests) return;
		await session.inputController.waitForIdle();
		expect(requests.filter((request) => request.sessionId !== session.session.sessionId)).toEqual([]);
	});

	it.each([
		["parent", 'receiver_role="parent"'],
		["sibling", 'receiver_role="sibling", receiver_name="recipient"'],
		["child", 'receiver_role="child", receiver_name="recipient"'],
	] as const)("delivers to the selected %s through Python", async (role, args) => {
		family.push(wrap(session.current(), role));
		const result = await manager.execute(`await agent_message.send("hello", ${args})`);
		expect(result.status, JSON.stringify(result)).toBe("ok");
		expect(result.sentAgentMessages).toEqual([
			{
				id: expect.stringMatching(/^agentmsg_/),
				message: "hello",
				deliveryStatus: "delivered",
				receiverRole: role,
				target: { activeSessionId: "recipient", sessionId: "recipient", sessionName: "recipient" },
			},
		]);
		expect(received(session.session)).toEqual([
			expect.objectContaining({
				details: expect.objectContaining({ message: "hello", from: expect.objectContaining({ sessionId: "me" }) }),
			}),
		]);
	});

	it("returns the successful receipt and per-target failure from a family broadcast", async () => {
		family.push(wrap(session.current(), "parent"), wrap(saved("unavailable"), "sibling"));
		const result = await manager.execute('import json\nprint(json.dumps(await agent_message.send("all", "hello")))');
		expect(result.status, JSON.stringify(result)).toBe("ok");
		expect(JSON.parse(result.stdout)).toEqual({
			receipts: [
				expect.objectContaining({
					deliveryStatus: "delivered",
					deliveryMode: "steer",
					deliveredAt: expect.any(String),
					target: expect.objectContaining({ sessionId: "recipient" }),
				}),
				{ target: "unavailable", error: "Target family session is not available" },
			],
		});
		expect(result.sentAgentMessages).toEqual([
			expect.objectContaining({ deliveryStatus: "delivered", message: "hello" }),
		]);
	});

	it.each([
		["missing", [], "No child matches"],
		["ambiguous", ["one", "two"], "child selector"],
	] as const)("refuses a %s family target", async (_, ids, error) => {
		family.push(
			wrap(session.current(), "sibling"),
			...ids.map((id, index) => wrap(index ? saved("recipient", id) : session.current(), "child")),
		);
		const result = await manager.execute(
			'await agent_message.send("hidden", receiver_role="child", receiver_name="recipient")',
		);
		expect(result.status).toBe("error");
		expect(result.error?.evalue).toContain(error);
		expect(received(session.session)).toEqual([]);
	});

	it("rejects name-only sends on native transport", async () => {
		family.push(wrap(session.current(), "sibling"));
		const result = await manager.execute('await agent_message.send("hidden", receiver_name="recipient")');
		expect(result.error?.evalue).toContain('Name-only agent messages require agentMessageTransport "cotal"');
		expect(received(session.session)).toEqual([]);
	});

	it("refuses the removed roster request with a pointer to observation", async () => {
		const result = await manager.execute(
			"from rlm import host_request\nprint(hasattr(agent_message, 'list_agents'))\nawait host_request('agent_message.list_agents')",
		);
		expect(result.stdout.trim()).toBe("False");
		expect(result.error?.evalue).toContain("agent_observe.list_agents()");
	});

	it("accepts sender identity from the host, not from a raw payload", async () => {
		family.push(wrap(session.current(), "child"));
		const result = await manager.execute(`from rlm import host_request
import json
print(json.dumps(await host_request('agent_message.send', {'message':'hello', 'receiver_role':'child', 'receiver_name':'recipient', 'from': {'sessionId':'spoof'}})))`);
		expect(result.status, JSON.stringify(result)).toBe("ok");
		expect(JSON.parse(result.stdout).from.sessionId).toBe("me");
		expect(received(session.session)).toEqual([
			expect.objectContaining({
				details: expect.objectContaining({ from: expect.objectContaining({ sessionId: "me" }) }),
			}),
		]);
	});

	it.each([
		['"all", "x", receiver_role="child", receiver_name="recipient"', "broadcast cannot be combined"],
		['"recipient", "x"', "positional agent_message.send targets"],
		['"x", receiver_role="child", receiver_name="recipient", mode="follow_up"', "unexpected keyword argument 'mode'"],
		['"x", receiver_role="child", receiver_name="recipient", can_wait=1', "can_wait must be bool or None"],
	] as const)("rejects Python argument form %s before the host", async (args, error) => {
		const bridge = vi.spyOn(handlers, "agent_message.send");
		const result = await manager.execute(`await agent_message.send(${args})`);
		expect(result.error?.ename).toBe("TypeError");
		expect(result.error?.evalue).toContain(error);
		expect(bridge).not.toHaveBeenCalled();
	});

	it("carries can_wait false and reply_to through Python and the real parser", async () => {
		family.push(wrap(session.current(), "sibling"));
		const result = await manager.execute(
			'await agent_message.send("hello", receiver_role="sibling", receiver_name="recipient", can_wait=False, reply_to="agentmsg_A-1")',
		);
		expect(result.status, JSON.stringify(result)).toBe("ok");
		expect(received(session.session)).toEqual([
			expect.objectContaining({ details: expect.objectContaining({ canWait: false, replyTo: "agentmsg_A-1" }) }),
		]);
	});

	it("captures the sent event from a detached task after its cell returns", async () => {
		family.push(wrap(session.current(), "sibling"));
		let late: KernelSentAgentMessage | undefined;
		const before = await manager.execute(
			`import asyncio
release = asyncio.Event()
async def send_later():
    await release.wait()
    await agent_message.send("hello later", receiver_role="sibling", receiver_name="recipient")
worker = asyncio.create_task(send_later())`,
			{
				onLateSentAgentMessage: (message) => {
					late = message;
				},
			},
		);
		expect(before.status, JSON.stringify(before)).toBe("ok");
		expect(before.sentAgentMessages).toBeUndefined();
		const after = await manager.execute("release.set()\nawait worker");
		expect(after.status, JSON.stringify(after)).toBe("ok");
		expect(late).toMatchObject({
			message: "hello later",
			deliveryStatus: "delivered",
			receiverRole: "sibling",
		});
	});
});

it.each(["idle", "routed", "injected", "filtered", "before cutoff"] as const)(
	"#372 native family message: %s",
	async (arrival) => {
		const { faux, runtime } = await models(cutoffModel);
		const fixture = cutoffFixture(dir, agent, faux, arrival === "routed", cleanups);
		const host = await open("receiver", runtime, faux.getModel());
		await fixture.bind(host);
		const marker = "new family work";
		const handlers = familyMessageHostHandlers(
			() => saved("sender"),
			async () => [wrap(host.current(), "sibling")],
		);
		const admit = async () => {
			const receipt = await send(handlers, { receiver_role: "sibling", receiver_name: "receiver", message: marker });
			expect(receipt).toMatchObject({ deliveryStatus: arrival === "idle" ? "delivered" : "queued" });
		};
		if (arrival !== "before cutoff") fixture.resumeBy(marker);
		if (arrival === "filtered") fixture.hooks.omit = marker;
		let filteredRequest: string | undefined;
		if (arrival === "routed") beforeFourthCompaction(fixture, admit);
		if (arrival === "injected" || arrival === "filtered" || arrival === "before cutoff") {
			fixture.hooks.turnEnd = async (request) => {
				if (request !== (arrival === "before cutoff" ? 5 : 6)) return;
				await admit();
				if (arrival === "filtered") {
					fixture.hooks.turnEnd = undefined;
					faux.setResponses([
						(context) => {
							filteredRequest = JSON.stringify(context.messages);
							return fauxAssistantMessage("answered after filtered admission", { timestamp: 1000 });
						},
					]);
				}
			};
		}
		await host.session.prompt("Read all three files before answering.");
		if (arrival === "idle") {
			fixture.assertCutoff();
			expect(fixture.requests).toHaveLength(6);
			await admit();
		}
		await host.inputController.waitForIdle();
		if (arrival === "before cutoff") {
			expect(fixture.requests).toHaveLength(6);
			expect(JSON.stringify(fixture.requests[5].context.messages)).toContain(marker);
		} else if (arrival === "filtered") {
			expect(faux.state.callCount).toBe(7);
			expect(filteredRequest).toBeDefined();
			expect(filteredRequest).not.toContain(marker);
			expect(host.session.getLastAssistantText()).toBe("answered after filtered admission");
		} else {
			fixture.expectInput(marker);
		}
		fixture.assertCutoff(arrival === "injected" || arrival === "filtered" ? 0 : 1);
		expect(received(host.session)).toMatchObject([{ details: { message: marker } }]);
	},
);

it.each([false, true])("#372 keeps a live extension lookalike without a wake (user queued: %s)", async (queued) => {
	const { faux, runtime } = await models(cutoffModel);
	const fixture = cutoffFixture(dir, agent, faux, queued, cleanups);
	const host = await open("receiver", runtime, faux.getModel());
	await fixture.bind(host);
	const handlers = familyMessageHostHandlers(
		() => saved("sender"),
		async () => [wrap(host.current(), "sibling")],
	);
	fixture.hooks.turnEnd = async (request) => {
		if (request === 4) await send(handlers, { receiver_role: "sibling", receiver_name: "receiver" });
	};
	let starts = 0;
	host.session.subscribe((event) => {
		if (event.type === "turn_start") starts++;
	});
	const emitLookalike = () => {
		const [{ customType, content, details, display }] = received(host.session);
		fixture.hooks.extension!.sendMessage(
			{ customType, content, details, display: display! },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	};
	if (queued)
		beforeFourthCompaction(fixture, async () => {
			fixture.hooks.extension!.sendMessage(
				{ customType: "next-turn-note", content: "ready note", display: true },
				{ deliverAs: "nextTurn" },
			);
			emitLookalike();
			await host.session.prompt("ready user input", { streamingBehavior: "followUp" });
		});
	if (queued) fixture.resumeBy("ready user input");
	await host.session.prompt("Read all three files before answering.");
	if (!queued) emitLookalike();
	await host.inputController.waitForIdle();
	fixture.assertCutoff();
	const [native, extension] = received(host.session);
	expect(received(host.session)).toHaveLength(2);
	expect(extension).toMatchObject({ customType: native.customType, content: native.content, details: native.details });
	if (queued) {
		fixture.expectInput("ready user input");
		expect(
			fixture.requests[6].context.messages.filter((message) => JSON.stringify(message).includes("ready note")),
		).toHaveLength(1);
		expect(
			host.session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "next-turn-note"),
		).toHaveLength(1);
	} else expect(fixture.requests).toHaveLength(6);
	// Six old requests, the refused turn start, and only the user's five fresh requests.
	expect(starts).toBe(queued ? 12 : 7);
});

it.each(["custom", "user", "custom in session_compact"] as const)(
	"#372 carries a held note across a refused post-run continuation (%s extension input)",
	async (origin) => {
		const { faux, runtime } = await models(cutoffModel);
		const fixture = cutoffFixture(dir, agent, faux, false, cleanups);
		const host = await open("receiver", runtime, faux.getModel());
		await fixture.bind(host);
		// Faux estimates usage from content. Cross the threshold only when this final reply completes.
		const ended = fauxAssistantMessage(`answer before settling ${"x".repeat(4000)}`, {
			timestamp: Number.MAX_SAFE_INTEGER,
		});
		faux.setResponses([
			...["alpha", "beta", "gamma", "alpha", "beta"].map((path) =>
				fauxAssistantMessage(fauxToolCall("read", { path: `${path}.txt` }), {
					stopReason: "toolUse",
					timestamp: 1000,
				}),
			),
			ended,
			fauxAssistantMessage("unexpected restarted request", { timestamp: 1000 }),
		]);
		let turns = 0;
		let endedRuns = 0;
		let compactionAfterEnd = false;
		let cutoffPendingInHook: boolean | undefined;
		host.session.subscribe(({ type }) => {
			if (type === "turn_start") turns++;
			if (type === "agent_end") endedRuns++;
		});
		const emitAfterRun = async () => {
			await host.session.sendCustomMessage(
				{ customType: "held-note", content: "held until real input", display: true },
				{ deliverAs: "nextTurn" },
			);
			expect(turns).toBe(6);
			expect(faux.state.callCount).toBe(6);
			if (origin === "user")
				fixture.hooks.extension!.sendUserMessage("extension context", { deliverAs: "followUp" });
			else
				fixture.hooks.extension!.sendMessage(
					{ customType: "extension-trigger", content: "extension context", display: true },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
		};
		beforeFourthCompaction(fixture, async () => {
			compactionAfterEnd = endedRuns === 1;
			if (origin !== "custom in session_compact") await emitAfterRun();
		});
		if (origin === "custom in session_compact")
			fixture.hooks.extension!.on("session_compact", async ({ reason }) => {
				if (reason !== "threshold" || !compactionAfterEnd || endedRuns !== 1) return;
				// Hosted admission observes the epoch at settle either way. Sample it inside the hook.
				// biome-ignore lint/complexity/useLiteralKeys: Test-only access to the private cutoff check.
				cutoffPendingInHook = host.session["_compactionCutoffPending"]();
				await emitAfterRun();
			});
		await host.session.prompt("Read the pages before settling.");
		await host.inputController.waitForIdle();
		expect(
			compactionAfterEnd,
			JSON.stringify({
				turns,
				calls: faux.state.callCount,
				results: host.session.sessionManager
					.getEntries()
					.flatMap((entry) =>
						entry.type === "compaction"
							? [entry.tokensBefore]
							: entry.type === "message" && entry.message.role === "assistant"
								? [entry.message.usage.totalTokens]
								: [],
					),
			}),
		).toBe(true);
		expect(faux.state.callCount).toBe(6);
		expect(turns).toBe(7);
		if (origin === "custom in session_compact") expect(cutoffPendingInHook).toBe(true);
		fixture.assertCutoff();
		expect(endedRuns).toBe(2);
		const persisted = (type: string) =>
			host.session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === type);
		const extensionEntries =
			origin !== "user"
				? persisted("extension-trigger")
				: host.session.sessionManager
						.getEntries()
						.filter(
							(entry) =>
								entry.type === "message" &&
								entry.message.role === "user" &&
								JSON.stringify(entry.message.content).includes("extension context"),
						);
		expect(extensionEntries).toHaveLength(1);
		expect(persisted("held-note")).toHaveLength(1);
		let served: string[] = [];
		faux.setResponses([
			(context) => {
				served = context.messages
					.filter(({ role }) => role === "user")
					.map(({ content }) => JSON.stringify(content));
				return fauxAssistantMessage("answered after the cutoff", { timestamp: 1000 });
			},
		]);
		await host.session.prompt("real input");
		await host.inputController.waitForIdle();
		expect(host.session.getLastAssistantText()).toBe("answered after the cutoff");
		expect(served.filter((part) => part.includes("held until real input"))).toHaveLength(1);
		expect(persisted("held-note")).toHaveLength(1);
		expect(faux.state.callCount).toBe(7);
	},
);

it.each([
	{ routed: false, native: false },
	{ routed: false, native: true },
	{ routed: true, native: false },
	{ routed: true, native: true },
])(
	"#372 retains a delivered trigger and held next-turn note across the compaction cut (routed: $routed, native: $native)",
	async ({ routed, native }) => {
		const { faux, runtime } = await models(cutoffModel);
		const fixture = cutoffFixture(dir, agent, faux, routed, cleanups);
		const host = await open("receiver", runtime, faux.getModel());
		await fixture.bind(host);
		await host.session.prompt("Read all three files before answering.");
		await host.inputController.waitForIdle();
		fixture.assertCutoff();
		expect(fixture.requests).toHaveLength(6);
		const trigger = "unserved trigger";
		const note = `held note ${"z".repeat(12_000)}`;
		fixture.hooks.extension!.sendMessage(
			{ customType: "long-note", content: note, display: true },
			{ deliverAs: "nextTurn" },
		);
		const requests: string[][] = [];
		let firstKeptAtDispatch: string | undefined;
		faux.setResponses([
			(context) => {
				firstKeptAtDispatch = host.session.sessionManager
					.getEntries()
					.findLast((entry) => entry.type === "compaction")?.firstKeptEntryId;
				requests.push(
					context.messages
						.filter((message) => message.role === "user")
						.map((message) => JSON.stringify(message.content)),
				);
				return fauxAssistantMessage("answered the retained trigger", { timestamp: 1000 });
			},
		]);
		if (native) {
			const handlers = familyMessageHostHandlers(
				() => saved("sender"),
				async () => [wrap(host.current(), "sibling")],
			);
			await expect(
				send(handlers, { receiver_role: "sibling", receiver_name: "receiver", message: trigger }),
			).resolves.toMatchObject({ deliveryStatus: "delivered" });
		} else await host.session.prompt(trigger);
		await host.inputController.waitForIdle();
		expect(host.session.getLastAssistantText()).toBe("answered the retained trigger");
		expect(requests).toHaveLength(1);
		const positions = ["Stopped after three", trigger, "held note"].map((part) => {
			const matches = requests[0].flatMap((text, index) => (text.includes(part) ? [index] : []));
			expect(matches, part).toHaveLength(1);
			return matches[0];
		});
		expect(positions).toEqual([...positions].sort((left, right) => left - right));
		const entries = host.session.sessionManager.getEntries();
		const writtenTrigger = entries.filter(
			(entry) => entry.type !== "compaction" && JSON.stringify(entry).includes(trigger),
		);
		const writtenNote = entries.filter(
			(entry) => entry.type === "custom_message" && entry.customType === "long-note",
		);
		expect(writtenNote).toHaveLength(1);
		expect(writtenTrigger).toHaveLength(1);
		expect(
			firstKeptAtDispatch,
			JSON.stringify(entries.find((entry) => entry.id === firstKeptAtDispatch))?.slice(0, 200),
		).toBe(writtenTrigger[0].id);
	},
);

it.each(["user", "custom"] as const)("#372 typed commands keep forwarded %s input at cutoff", async (mode) => {
	const { faux, runtime } = await models(cutoffModel);
	const fixture = cutoffFixture(dir, agent, faux, false, cleanups);
	const host = await open("receiver", runtime, faux.getModel());
	await fixture.bind(host);
	const command = mode === "user" ? "/forward372" : "/forward-custom372";
	faux.setResponses([fauxAssistantMessage("forwarded before cutoff", { timestamp: 1000 })]);
	await host.session.prompt(`${command} ordinary forwarded input`);
	await host.inputController.waitForIdle();
	expect(host.session.getLastAssistantText()).toBe("forwarded before cutoff");
	fixture.assertCutoff(0);

	fixture.arm();
	await host.session.prompt("Read all three files before answering.");
	await host.inputController.waitForIdle();
	fixture.assertCutoff();
	const stoppedAt = fixture.requests.length;
	const providerCalls = faux.state.callCount;
	const kept = "forwarded at cutoff";
	await host.session.prompt(`${command} ${kept}`);
	await host.inputController.waitForIdle();
	expect(faux.state.callCount).toBe(providerCalls);
	const entries = host.session.sessionManager.getEntries();
	if (mode === "user") {
		expect(
			entries.filter(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					Array.isArray(entry.message.content) &&
					entry.message.content.some((part) => part.type === "text" && part.text === kept),
			),
		).toHaveLength(1);
	} else {
		expect(
			entries.filter(
				(entry) =>
					entry.type === "custom_message" && entry.customType === "forwarded-command" && entry.content === kept,
			),
		).toHaveLength(1);
	}

	const resume = "typed follow-up";
	fixture.resumeBy(resume);
	await host.session.prompt(resume);
	await host.inputController.waitForIdle();
	fixture.expectInput(resume, stoppedAt + 1);
	fixture.assertCutoff();
});

it("#372 settles a written context-only trigger when restart holds its note", async () => {
	const { faux, runtime } = await models(cutoffModel);
	const fixture = cutoffFixture(dir, agent, faux, false, cleanups);
	const desc = descriptor("receiver");
	const message = { customType: "generic-extension", content: "context-only work", display: true };
	const trigger: SessionInput = { type: "custom", behavior: "followUp", triggerTurn: true, message };
	const note: SessionInput = {
		type: "custom",
		behavior: "nextTurn",
		message: { customType: "next-turn-note", content: "held note", display: true },
	};
	let closing: Promise<void> | undefined;
	const inputController = new (class extends DaemonInput {
		override delivered(input: SessionInput) {
			super.delivered(input);
			// Close after the durable append, before the scheduler sees the port's result.
			if (input === trigger) closing = host.close("restart");
		}
	})();
	const host = await openHostedSession({
		descriptor: desc,
		agentDir: agent,
		modelRuntime: runtime,
		mode: "create",
		selection: { model: faux.getModel() },
		inputController,
	});
	cleanups.push(() => host.close("restart"));
	await fixture.bind(host);
	await host.session.prompt("Read all three files before answering.");
	fixture.assertCutoff();
	await inputController.admit(note).accepted;
	const ticket = inputController.admit(trigger);
	const completed = vi.fn();
	void ticket.completed.then(completed, completed);
	await inputController.waitForIdle();
	expect(closing).toBeDefined();
	await closing;
	expect(fixture.requests).toHaveLength(6);
	expect(
		SessionManager.open(desc.sessionPath)
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === message.customType),
	).toMatchObject([message]);
	expect(JSON.parse(readFileSync(`${desc.sessionPath}.held-inputs.json`, "utf8"))).toEqual([
		{ kind: "local", id: expect.any(String), input: note, paused: false },
	]);
	expect(completed).toHaveBeenCalledExactlyOnceWith(undefined);
});

it("#372 answers the held user then a recovered custom trigger without another wake", async () => {
	const { faux, runtime } = await models(cutoffModel);
	const fixture = cutoffFixture(dir, agent, faux, false, cleanups);
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const inputController = new (class extends DaemonInput {
		override bind(port: SessionInputPort) {
			super.bind({
				...port,
				run: async (inputs, valid) => {
					started.resolve();
					await release.promise;
					return port.run(inputs, valid);
				},
			});
		}
	})();
	const desc = descriptor("receiver");
	const options = { descriptor: desc, agentDir: agent, modelRuntime: runtime, selection: { model: faux.getModel() } };
	const host = await openHostedSession({ ...options, mode: "create", inputController });
	cleanups.push(() => host.close("restart"));
	await fixture.bind(host);
	const user: SessionInput = { type: "user", behavior: "followUp", text: "Read all three files before answering." };
	const message = { customType: "generic-extension", content: "recovered extension work", display: true };
	const custom: SessionInput = { type: "custom", behavior: "followUp", triggerTurn: true, message };
	const held = `${desc.sessionPath}.held-inputs.json`;
	try {
		await inputController.admit(user).accepted;
		await started.promise;
		fixture.hooks.extension!.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
		const closing = host.close("restart");
		release.resolve();
		await closing;
	} finally {
		release.resolve();
	}
	expect(JSON.parse(readFileSync(held, "utf8"))).toEqual([
		{ kind: "local", id: expect.any(String), input: user, paused: false },
		{ kind: "local", id: expect.any(String), input: custom, paused: false },
	]);
	fixture.resumeBy(message.content);
	const reopened = await openHostedSession({ ...options, mode: "reopen" });
	cleanups.push(() => reopened.close("restart"));
	await fixture.bind(reopened);
	await reopened.inputController.waitForIdle();
	fixture.assertCutoff();
	fixture.expectInput(message.content);
	expect(JSON.parse(readFileSync(held, "utf8"))).toEqual([]);
	expect(
		reopened.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === message.customType),
	).toMatchObject([message]);
	expect(readFileSync(desc.sessionPath, "utf8")).not.toContain("compaction-resume-input");
});

function agentNote(id: string): Extract<SessionInput, { type: "custom" }> {
	return {
		type: "custom",
		behavior: "nextTurn",
		message: { customType: AGENT_MESSAGE_CUSTOM_TYPE, content: id, display: true, details: { id, message: id } },
	};
}

describe("native admission and scheduling", () => {
	let session: Awaited<ReturnType<typeof open>>;
	let fixture: Awaited<ReturnType<typeof models>>;
	let handlers: HostRequestHandlers;
	beforeEach(async () => {
		fixture = await models();
		fixture.faux.setResponses([fauxAssistantMessage("ack")]);
		session = await open("receiver", fixture.runtime, fixture.faux.getModel());
		handlers = familyMessageHostHandlers(
			() => saved("sender"),
			async () => [wrap(session.current(), "sibling")],
		);
		bodyAt = performance.now();
	});
	const target = { receiver_role: "sibling", receiver_name: "receiver" };

	it.each([
		["omitted", {}, {}],
		["boolean false", { can_wait: false }, { canWait: false }],
		["boolean true", { can_wait: true }, { canWait: true }],
		["valid reply ID", { reply_to: "agentmsg_a-Z_87" }, { replyTo: "agentmsg_a-Z_87" }],
	] as const)("host keeps %s scheduling fields", async (_, options, expected) => {
		const receipt = await send(handlers, { ...target, ...options });
		expect(receipt).toMatchObject({
			deliveryStatus: "delivered",
			deliveredAt: expect.any(String),
			deliveryMode: "steer",
		});
		const [entry] = received(session.session);
		expect(entry?.details).toMatchObject(expected);
		for (const field of ["canWait", "replyTo"]) {
			if (!Object.hasOwn(expected, field)) expect(entry?.details).not.toHaveProperty(field);
		}
	});

	it.each([
		["non-boolean can_wait", { can_wait: "yes" }, "can_wait must be a boolean"],
		["non-string reply_to", { reply_to: false }, "reply_to must be a nonempty message ID"],
		["empty reply_to", { reply_to: "" }, "reply_to must be a nonempty message ID"],
		["bad character in reply_to", { reply_to: "agentmsg_a.b" }, "reply_to must be a nonempty message ID"],
		["bare agentmsg_ prefix", { reply_to: "agentmsg_" }, "reply_to must be a nonempty message ID"],
	] as const)("host refuses %s with no delivery", async (_, options, error) => {
		await expect(send(handlers, { ...target, ...options })).rejects.toThrow(error);
		expect(received(session.session)).toEqual([]);
		expect(session.inputController.queuedCount).toBe(0);
	});

	it("steers a can_wait send to a busy sibling without a send-origin model request", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		fixture.faux.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("continued");
			},
			fauxAssistantMessage("saw steer"),
		]);
		const requests = trapRequests();
		const events: string[] = [];
		const unsubscribe = session.session.subscribe(({ type }) => events.push(type));
		cleanups.push(unsubscribe);
		const prompt = session.session.prompt("keep running");
		const input = { ...target, can_wait: true };
		try {
			await started.promise;
			const receipt = await sendOrigin.run(input, () => send(handlers, input));
			expect(receipt).toMatchObject({
				deliveryStatus: "queued",
				queuedAt: expect.any(String),
				schedulingFallback: "steer",
				deliveryMode: "steer",
			});
			expect(received(session.session)).toEqual([]);
			expect(requests).toEqual([]);
		} finally {
			release.resolve();
			await prompt;
			await session.inputController.waitForIdle();
		}
		expect(events.filter((type) => type === "agent_start")).toHaveLength(1);
		expect(received(session.session)).toEqual([
			expect.objectContaining({ details: expect.objectContaining({ canWait: true, deliveryMode: "steer" }) }),
		]);
	});

	it("sanitizes sender header separators without changing sender identity", async () => {
		const name = "a: parent, [x]\t";
		handlers = familyMessageHostHandlers(
			() => saved(name, "sender-id"),
			async () => [wrap(session.current(), "sibling")],
		);
		const receipt = await send(handlers, target);
		expect(receipt.from).toMatchObject({ sessionName: name, sessionId: "sender-id" });
		expect(received(session.session)).toEqual([
			expect.objectContaining({
				content: expect.stringMatching(/^\[agent-message from sibling:a parent x\]\n/),
			}),
		]);
	});

	it("keeps one held idle send and its rate token when restart interrupts before append", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1000);
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const originalInput = new DaemonInput();
		const run = vi.fn(async (_, valid: () => boolean) => {
			entered.resolve();
			await resume.promise;
			return valid();
		});
		const append = vi.fn();
		originalInput.bind({ busy: () => false, transcript: () => [], run, append, inject: vi.fn() });
		const row = session.current();
		let inputController = originalInput;
		handlers = familyMessageHostHandlers(
			() => saved("sender"),
			async () => [wrap({ ...row, runtime: { session: session.session, inputController } }, "sibling")],
		);
		const first = expect(send(handlers, target)).rejects.toMatchObject({ code: "command_result_uncertain" });
		try {
			await entered.promise;
			originalInput.admit({ type: "user", text: "already queued", behavior: "steer" });
			originalInput.suspend("restart");
		} finally {
			resume.resolve();
		}
		await first;
		expect(run).toHaveBeenCalledTimes(1);
		expect(append).not.toHaveBeenCalled();
		expect(originalInput.queuedCount).toBe(1);
		const lease = acquireSessionLease(join(dir, "held.jsonl"));
		try {
			originalInput.hold(lease);
			expect(JSON.parse(readFileSync(`${lease.sessionPath}.held-inputs.json`, "utf8"))).toEqual([
				expect.objectContaining({
					input: expect.objectContaining({
						type: "custom",
						message: expect.objectContaining({ customType: AGENT_MESSAGE_CUSTOM_TYPE }),
					}),
				}),
				expect.objectContaining({ input: expect.objectContaining({ type: "user", text: "already queued" }) }),
			]);
		} finally {
			lease.release();
		}
		inputController = session.inputController;
		inputController.suspend("user-stop");
		for (let i = 0; i < 2; i++)
			await expect(send(handlers, target)).resolves.toMatchObject({ deliveryStatus: "queued" });
		await expect(send(handlers, target)).rejects.toThrow("rate limit exceeded");
		expect(inputController.queuedCount).toBe(2);
		expect(received(session.session)).toEqual([]);
	});

	it("normalizes the accepted body and rejects a body over the size cap", async () => {
		await expect(send(handlers, { ...target, message: "x".repeat(16_385) })).rejects.toThrow("too long");
		await expect(send(handlers, { ...target, message: "  hello  " })).resolves.toMatchObject({ message: "hello" });
		expect(received(session.session)).toHaveLength(1);
	});

	it.each(["selected", "injected", "written"] as const)(
		"#174 counts unwritten agent inputs, not unrelated work (%s)",
		async (state) => {
			const input = new DaemonInput();
			const entered = Promise.withResolvers<readonly SessionInput[]>();
			const release = Promise.withResolvers<void>();
			let held: SessionInput | undefined;
			input.bind({
				busy: () => false,
				transcript: () => [],
				append: vi.fn(),
				async run(inputs) {
					entered.resolve(inputs);
					await release.promise;
					return true;
				},
				async inject(inputs) {
					held = inputs[0];
				},
			});
			const note = agentNote("held");
			const starting = input.admit(
				state === "injected"
					? { type: "user", text: "start", behavior: "prompt" }
					: { ...note, triggerTurn: true, behavior: "steer" },
			);
			const lease = acquireSessionLease(join(dir, "capacity.jsonl"));
			try {
				const batch = await entered.promise;
				if (state === "injected") {
					await input.admitAgentMessage(note.message);
					await input.drain("turn_end");
				} else held = batch[0];
				expect(held).toBeDefined();
				if (state === "written") input.delivered(held!);
				for (let i = 0; i < 20; i++) input.admit({ type: "user", text: `held ${i}`, behavior: "followUp" });
				await input.admitHeartbeat("heartbeat:fixture", () => ({
					...agentNote("tick"),
					message: { customType: "heartbeat", content: "tick", display: true },
					triggerTurn: true,
					behavior: "followUp",
				}));
				input.admit({ ...agentNote("other"), message: { customType: "other", content: "parked", display: true } });
				input.admit({
					...agentNote("malformed"),
					message: { ...agentNote("malformed").message, details: { id: "malformed" } },
				});
				const unrelated = input.queuedCount;
				expect(unrelated).toBe(23);
				const count = state === "written" ? 20 : 19;
				for (let i = 0; i < count; i++) {
					await expect(input.admitAgentMessage(agentNote(`msg-${i}`).message)).resolves.toBe("queued");
					expect(input.queuedCount).toBe(unrelated + i + 1);
				}
				const snapshot = () => {
					input.hold(lease);
					return readFileSync(`${lease.sessionPath}.held-inputs.json`, "utf8");
				};
				const before = snapshot();
				await expect(input.admitAgentMessage(agentNote("overflow").message)).rejects.toThrow(
					"too many pending messages",
				);
				expect(snapshot()).toBe(before);
				if (state !== "written") {
					input.delivered(held!);
					await expect(input.admitAgentMessage(agentNote("replacement").message)).resolves.toBe("queued");
					const filled = snapshot();
					await expect(input.admitAgentMessage(agentNote("overflow").message)).rejects.toThrow(
						"too many pending messages",
					);
					expect(snapshot()).toBe(filled);
				}
			} finally {
				input.suspend("dispose");
				release.resolve();
				await input.waitForIdle();
				await starting.completed.catch(() => {});
				lease.release();
			}
		},
	);

	it("#174 caps repeated triggers independently of a deferred note of the same ID", async () => {
		const input = new DaemonInput();
		input.bind({ busy: () => true, transcript: () => [], append: vi.fn(), run: vi.fn(), inject: vi.fn() });
		const note = agentNote("same");
		input.admit({ ...note, behavior: undefined });
		try {
			for (let i = 0; i < 20; i++) {
				await expect(input.admitAgentMessage(note.message)).resolves.toBe("queued");
				expect(input.queuedCount).toBe(i + 1);
			}
			await expect(input.admitAgentMessage(note.message)).rejects.toThrow("too many pending messages");
			expect(input.queuedCount).toBe(20);
		} finally {
			input.suspend("dispose");
		}
	});

	it("#174 counts parked and deferred IDs but admits an existing ID at capacity", async () => {
		const input = new DaemonInput();
		input.bind({ busy: () => true, transcript: () => [], append: vi.fn(), run: vi.fn(), inject: vi.fn() });
		const lease = acquireSessionLease(join(dir, "parked.jsonl"));
		try {
			const notes = Array.from({ length: 20 }, (_, i) => ({
				...agentNote(`note-${i}`),
				...(i === 0 ? { behavior: undefined } : {}),
			}));
			for (const note of notes) input.admit(note);
			const snapshot = () => {
				input.hold(lease);
				return JSON.parse(readFileSync(`${lease.sessionPath}.held-inputs.json`, "utf8")).map(
					({ input }: { input: SessionInput }) => input,
				);
			};
			await expect(input.admitAgentMessage(agentNote("new").message)).rejects.toThrow("too many pending messages");
			expect(snapshot()).toEqual(notes);
			await expect(input.admitAgentMessage(notes[0]!.message)).resolves.toBe("queued");
			await expect(input.admitAgentMessage(agentNote("new").message)).rejects.toThrow("too many pending messages");
			expect(snapshot()).toEqual([...notes, { ...notes[0], triggerTurn: true, behavior: "steer" }]);
		} finally {
			input.suspend("dispose");
			lease.release();
		}
	});

	it.each([20, 21])("#174 restores %i typed held inputs across restart and still refuses a new ID", async (count) => {
		const first = new DaemonInput();
		const reopened = new DaemonInput();
		const port = { busy: () => true, transcript: () => [], append: vi.fn(), run: vi.fn(), inject: vi.fn() };
		first.bind(port);
		reopened.bind(port);
		const lease = acquireSessionLease(join(dir, "recovery.jsonl"));
		try {
			for (let i = 0; i < count; i++)
				first.admit({ ...agentNote(`recovered-${i}`), triggerTurn: true, behavior: "steer" });
			first.suspend("restart");
			first.hold(lease);
			const path = `${lease.sessionPath}.held-inputs.json`;
			const before = readFileSync(path, "utf8");
			expect(reopened.recover(lease)).toHaveLength(count);
			expect(readFileSync(path, "utf8")).toBe("[]");
			await expect(reopened.admitAgentMessage(agentNote("new").message)).rejects.toThrow(
				"too many pending messages",
			);
			expect(reopened.queuedCount).toBe(count);
			reopened.hold(lease);
			expect(readFileSync(path, "utf8")).toBe(before);
		} finally {
			first.suspend("dispose");
			reopened.suspend("dispose");
			lease.release();
		}
	});

	it.each([
		["the parent by role", { receiver_role: "parent" }, 1, undefined],
		["the parent by name", { receiver_name: "boss" }, 1, undefined],
		["the whole family", { target: "all" }, 1, undefined],
		["a sibling", { receiver_role: "sibling", receiver_name: "peer" }, 0, undefined],
		["the parent with a failed send", { receiver_role: "parent" }, 0, "mesh_not_stored"],
		["the parent with an uncertain send", { receiver_role: "parent" }, 0, "command_result_uncertain"],
	] as const)("#874 reports a confirmed parent reply for a send to %s", async (_, payload, count, failure) => {
		const replied = vi.fn();
		const host = familyMessageHostHandlers(
			() => ({ ...saved("me"), parentSessionId: "boss-id" }),
			async () => [wrap(saved("boss", "boss-id"), "parent"), wrap(saved("peer"), "sibling")],
			async (target) => {
				if (failure) throw new DaemonError(failure, failure);
				return { target: { sessionId: target === "boss" ? "boss-id" : target } } as AgentMessageReceipt;
			},
			replied,
		);
		if (failure) await expect(send(host, payload)).rejects.toThrow(failure);
		else await send(host, payload);
		expect(replied).toHaveBeenCalledTimes(count);
	});

	it("limits a sender-target pair to three admissions per refill interval", async () => {
		const time = vi.spyOn(Date, "now").mockReturnValue(1000);
		try {
			// The rate bucket captures Date.now when the handlers are created.
			handlers = familyMessageHostHandlers(
				() => saved("sender"),
				async () => [wrap(session.current(), "sibling")],
			);
			session.inputController.suspend("user-stop");
			for (let i = 0; i < 3; i++)
				await expect(send(handlers, target)).resolves.toMatchObject({ deliveryStatus: "queued" });
			await expect(send(handlers, target)).rejects.toThrow("rate limit exceeded");
			expect(session.inputController.queuedCount).toBe(3);
			time.mockReturnValue(2000);
			await expect(send(handlers, target)).resolves.toMatchObject({ deliveryStatus: "queued" });
		} finally {
			time.mockRestore();
		}
	});
});

describe("family observation", () => {
	let recent: NonNullable<HostRequestHandlers[string]>;
	let handlers: HostRequestHandlers;
	let child: LocalFamilyRow;
	beforeEach(() => {
		child = {
			...saved("child", "child-989"),
			transcript: () =>
				Array.from({ length: 51 }, (_, i) => ({ role: "user", timestamp: i, content: `${i}:${"x".repeat(2010)}` })),
		};
		handlers = familyMessageHostHandlers(
			() => saved("self"),
			async () => [
				wrap(child, "child"),
				{
					kind: "remote",
					relationship: "sibling",
					endpoint: { sessionId: "remote", activeSessionId: "remote", runtimeKind: "top-level" },
					cwd: dir,
					active: true,
					send: async () => {
						throw new Error("unexpected send");
					},
				},
			],
		);
		recent = handlers["agent_observe.recent"]!;
	});

	it("clips recent counts and characters at the upper bounds", async () => {
		const snap = await recent({ target: "989", limit: 50, max_chars: 2000 });
		expect(snap).toMatchObject({ limit: 50, maxChars: 2000, truncated: true });
		const previews = snap.messages as { index: number; text: string; truncated: boolean }[];
		expect(previews.map(({ index }) => index)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
		expect(previews.map(({ text }) => text.length)).toEqual(Array(50).fill(2000));
		expect(previews.every(({ truncated }) => truncated)).toBe(true);
	});

	it.each([
		["count below minimum", { limit: 0 }, "1 and 50"],
		["count above maximum", { limit: 51 }, "1 and 50"],
		["characters below minimum", { max_chars: 79 }, "80 and 2000"],
		["characters above maximum", { max_chars: 2001 }, "80 and 2000"],
	] as const)("refuses observation with %s", async (_, args, bound) => {
		const read = vi.spyOn(child, "transcript");
		await expect(recent({ target: "child", ...args })).rejects.toThrow(bound);
		expect(read).not.toHaveBeenCalled();
	});

	it("lists family only and refuses observing an unrelated target or a cross-worker root", async () => {
		const manager = await kernel(handlers);
		const result = await manager.execute(`import json
print(json.dumps(await agent_observe.list_agents()))
for target in ('outside', 'remote'):
    for call in (agent_observe.get_agent, agent_observe.recent_messages):
        try:
            await call(target)
        except RuntimeError as error:
            print(str(error))`);
		expect(result.status, JSON.stringify(result)).toBe("ok");
		const [intro, ...errors] = result.stdout.trim().split("\n");
		expect(JSON.parse(intro!)).toEqual({
			current: expect.objectContaining({ sessionId: "self", isCurrent: true }),
			agents: [
				expect.objectContaining({ sessionId: "child-989", relationship: "child", status: "inactive" }),
				expect.objectContaining({ sessionId: "remote", relationship: "sibling", status: "running" }),
			],
		});
		expect(errors).toHaveLength(4);
		expect(errors.slice(0, 2)).toEqual(Array(2).fill(expect.stringContaining("No family agent matches")));
		expect(errors.slice(2)).toEqual(
			Array(2).fill(expect.stringContaining("Cross-worker observation is not supported")),
		);
	});
});

it("keeps both injected family helpers when a snapshot shadows their names", async () => {
	const snapshot = { path: join(dir, "family-state.dill"), manifestPath: join(dir, "family-state.json") };
	const manager = await kernel({}, snapshot);
	const staged = await manager.execute(`import dill
values = {"agent_message": "x", "agent_observe": "y", "control": 42}
with open(${JSON.stringify(snapshot.path)}, "wb") as backup:
    dill.dump({name: dill.dumps(value) for name, value in values.items()}, backup)`);
	expect(staged.status, JSON.stringify(staged.error)).toBe("ok");
	await expect(manager.restoreState()).resolves.toMatchObject({ restored: ["control"], failed: [] });
	const result = await manager.execute("print(agent_message.__name__, agent_observe.__name__, control)");
	expect(result.status, JSON.stringify(result.error)).toBe("ok");
	expect(result.stdout.trim()).toBe("agent_message agent_observe 42");
});

it("gets a spawned child's snapshot while it is still opening", async () => {
	const { faux, runtime } = await models();
	const parent = await open("parent", runtime, faux.getModel());
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const reload = DefaultResourceLoader.prototype.reload;
	const gate = vi.spyOn(DefaultResourceLoader.prototype, "reload").mockImplementation(async function (
		this: DefaultResourceLoader,
	) {
		entered.resolve();
		await release.promise;
		return reload.call(this);
	});
	try {
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("ipython", { code: `await rlm.host_request("rlm.run", {"prompt": "child prompt"})` }),
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("spawned"),
			fauxAssistantMessage("child answer"),
		]);
		await parent.session.prompt("spawn one child");
		const tool = parent.session.messages.findLast((message) => message.role === "toolResult");
		expect(tool?.isError, JSON.stringify(tool?.content)).toBe(false);
		const { sessionPath } = descriptor("parent");
		const [child] = readChildLedger(sessionPath);
		expect(child).toBeDefined();
		await entered.promise;
		expect(existsSync(childSessionPath(sessionPath, child!.id))).toBe(false);
		const get = parent.familyHandlers["agent_observe.get"]!({ target: child!.sessionId });
		const recent = parent.familyHandlers["agent_observe.recent"]!({ target: child!.sessionId });
		release.resolve();
		const replies = await Promise.all([get, recent]);
		for (const reply of replies)
			expect(reply).toMatchObject({
				agent: {
					activeSessionId: child!.sessionId,
					sessionId: child!.sessionId,
					relationship: "child",
					status: expect.stringMatching(/^(idle|running)$/),
				},
			});
		expect(replies[1]).toMatchObject({ messages: expect.any(Array), limit: 8, maxChars: 800 });
		expect(gate).toHaveBeenCalledTimes(1);
	} finally {
		release.resolve();
		gate.mockRestore();
	}
});

it("keeps Python family helpers absent from the standalone tool namespace", async () => {
	const { runtime, faux } = await models();
	const { resourceLoader, settingsManager } = await loadWorkerResources(dir, agent);
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: agent,
		modelRuntime: runtime,
		model: faux.getModel(),
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(),
	});
	cleanups.push(() => session.dispose());
	await session.bindExtensions({ mode: "rpc" });
	faux.setResponses([
		{
			...fauxAssistantMessage(""),
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					id: "plain-cell",
					name: "ipython",
					arguments: { code: 'print("agent_message" in globals(), "agent_observe" in globals())' },
				},
			],
		},
		fauxAssistantMessage("plain done"),
	]);
	await session.prompt("run the cell");
	const cell = session.messages.findLast((message) => message.role === "toolResult");
	expect(cell).toMatchObject({
		isError: false,
		content: [expect.objectContaining({ text: expect.stringContaining("False False") })],
	});
});

describe("retained direct children", () => {
	let parent: Awaited<ReturnType<typeof openHostedSession>>;
	let childId: string;
	let childPath: string;
	let openChild: () => Promise<void>;
	let scheduleCount: number;
	beforeEach(async () => {
		const { faux, runtime } = await models();
		faux.setResponses([fauxAssistantMessage("read the message")]);
		const root = await open("parent", runtime, faux.getModel());
		await root.close("restart");
		const { sessionPath } = descriptor("parent");
		const id = `sub-${randomUUID()}`;
		childId = randomUUID();
		childPath = childSessionPath(sessionPath, id);
		mkdirSync(dirname(childPath), { recursive: true });
		const header = {
			type: "session",
			version: 3,
			id: childId,
			cwd: dir,
			parentSession: sessionPath,
			rlmDepth: 1,
			timestamp: new Date().toISOString(),
		};
		const entry = {
			type: "message",
			id: "33333333",
			parentId: null,
			timestamp: header.timestamp,
			message: { role: "user", content: "saved family transcript", timestamp: 1 },
		};
		writeFileSync(childPath, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
		writeFileSync(
			`${sessionPath}.rlm-children.json`,
			JSON.stringify({
				version: 1,
				children: [
					{
						id,
						sessionId: childId,
						name: "retained",
						status: "done",
						label: "family child",
						depth: 1,
						maxDepth: 2,
						startedAt: 1,
					},
				],
			}),
		);
		const admitted = Promise.withResolvers<void>();
		cleanups.push(() => admitted.resolve());
		scheduleCount = 0;
		parent = await openHostedSession({
			descriptor: descriptor("parent"),
			mode: "reopen",
			agentDir: agent,
			modelRuntime: runtime,
			scheduleChildReopen: (callback) => {
				scheduleCount++;
				const opening = admitted.promise.then(callback);
				openChild = () => {
					admitted.resolve();
					return opening;
				};
				return opening;
			},
		});
		cleanups.push(async () => {
			admitted.resolve();
			await parent.close("restart");
		});
		bodyAt = performance.now();
	});

	it("reads a passive family transcript and sends through its already-scheduled reopen", async () => {
		const handlers = parent.familyHandlers;
		const roster = await handlers["agent_observe.list"]!({});
		expect(roster.agents).toEqual([
			expect.objectContaining({ sessionId: childId, relationship: "child", status: "inactive" }),
		]);
		const recent = await handlers["agent_observe.recent"]!({ target: "retained", limit: 1, max_chars: 80 });
		expect(recent.messages).toEqual([expect.objectContaining({ role: "user", text: "saved family transcript" })]);
		const sendResult = send(handlers, { receiver_role: "child", receiver_name: "retained" });
		await openChild();
		await expect(sendResult).resolves.toMatchObject({ deliveryStatus: "delivered", target: { sessionId: childId } });
		expect(scheduleCount).toBe(1);
		const child = SessionManager.open(childPath);
		expect(child.getEntries().filter((entry) => entry.type === "custom_message")).toEqual([
			expect.objectContaining({
				customType: AGENT_MESSAGE_CUSTOM_TYPE,
				details: expect.objectContaining({ fromRelationship: "parent", message: "hello" }),
			}),
		]);
	});

	it("refuses a retained target after its reopen failed without opening it again", async () => {
		const lease = acquireSessionLease(childPath);
		try {
			await openChild();
		} finally {
			lease.release();
		}
		await expect(send(parent.familyHandlers, { receiver_role: "child", receiver_name: "retained" })).rejects.toThrow(
			"Target family session is not available",
		);
		expect(scheduleCount).toBe(1);
		expect(
			SessionManager.open(childPath)
				.getEntries()
				.filter((entry) => entry.type === "custom_message"),
		).toEqual([]);
	});
});

describe("supervisor family relay", () => {
	let workerById: Map<string, ChildProcess>;
	let pendingOpens: Map<string, () => void>;
	let opened: string[];
	let delivered: { target: string; delivery: AgentMessageDelivery }[];
	let holdOpens: boolean;
	let failOpen: boolean;
	let sender: Descriptor;
	const endpoint = (d: Descriptor): AgentSessionMessageEndpoint => ({
		activeSessionId: d.activeSessionId,
		sessionId: `session-${d.activeSessionId}`,
		sessionName: d.name,
		runtimeKind: "top-level",
	});
	const createRoot = (name: string) => request({ type: "create", cwd: dir, name }) as Promise<Descriptor>;
	const stopped = async (name: string) => {
		const root = await createRoot(name);
		workerById.get(root.activeSessionId)!.disconnect();
		return root;
	};
	const releaseOpens = () => {
		holdOpens = false;
		for (const resolve of pendingOpens.values()) resolve();
	};
	async function familyRequest(command: FamilyRequest): Promise<unknown> {
		const from = workerById.get(sender.activeSessionId)!;
		const result = Promise.withResolvers<unknown>();
		function onSend(frame: WorkerInbound) {
			if (frame.type !== "family_result" || frame.reply.id !== command.id) return;
			from.off("outbound", onSend);
			if (frame.reply.success) result.resolve(frame.reply.data);
			else result.reject(new DaemonError(frame.reply.code, frame.reply.error));
		}
		from.on("outbound", onSend);
		from.emit("message", command);
		return result.promise;
	}
	const sendFromWorker = (
		target: string,
		from = endpoint(sender),
		fromRelationship: AgentMessageDelivery["fromRelationship"] = "sibling",
	) =>
		familyRequest({
			type: "family_send",
			id: randomUUID(),
			target,
			delivery: { id: `agentmsg_${randomUUID()}`, message: "hey", fromRelationship, from },
		});

	beforeEach(async () => {
		workerById = new Map();
		pendingOpens = new Map();
		opened = [];
		delivered = [];
		holdOpens = false;
		failOpen = false;
		const ready = Promise.withResolvers<void>();
		const running = supervise(
			() => {
				const child = new ChildProcess();
				Object.defineProperty(child, "pid", { value: 123 });
				Object.defineProperty(child, "connected", { value: true, writable: true });
				child.disconnect = () => {
					Object.assign(child, { connected: false });
					child.emit("exit", 0, null);
				};
				let attached: Descriptor;
				child.send = (raw) => {
					const frame = raw as unknown as WorkerInbound;
					if (frame.type === "family_result") return child.emit("outbound", frame);
					if (frame.type !== undefined) return false;
					const { id, command } = frame;
					const ok = (data: unknown) => child.emit("message", { id, success: true, data });
					if (command.type === "open") {
						attached = command.descriptor;
						workerById.set(attached.activeSessionId, child);
						const result = () => {
							pendingOpens.delete(attached.activeSessionId);
							if (command.mode === "reopen" && failOpen)
								child.emit("message", {
									id,
									success: false,
									code: "open_failed",
									error: "fixture open failed",
								});
							else ok({ opened: true, endpoint: endpoint(attached) });
						};
						if (command.mode === "reopen") opened.push(attached.activeSessionId);
						if (command.mode === "reopen" && holdOpens) pendingOpens.set(attached.activeSessionId, result);
						else queueMicrotask(result);
					} else if (command.type === "family_deliver") {
						delivered.push({ target: attached.activeSessionId, delivery: command.delivery });
						queueMicrotask(() => ok({ deliveryStatus: "delivered", target: endpoint(attached) }));
					} else queueMicrotask(() => ok({}));
					return true;
				};
				return child;
			},
			() => ready.resolve(),
		);
		await Promise.race([running, ready.promise]);
		cleanups.push(async () => {
			releaseOpens();
			try {
				await request({ type: "shutdown" });
			} finally {
				await running;
			}
		});
		sender = await createRoot("origin");
		bodyAt = performance.now();
	});

	it("wakes a stopped root sibling once and delivers the message", async () => {
		const target = await stopped("stopped-sibling");
		await expect(sendFromWorker(target.activeSessionId)).resolves.toMatchObject({ deliveryStatus: "delivered" });
		expect(opened).toEqual([target.activeSessionId]);
		expect(delivered).toEqual([
			expect.objectContaining({
				target: target.activeSessionId,
				delivery: expect.objectContaining({ message: "hey" }),
			}),
		]);
	});

	it("does not retry or deliver when a stopped root wake fails", async () => {
		const target = await stopped("failed-sibling");
		failOpen = true;
		await expect(sendFromWorker(target.activeSessionId)).rejects.toMatchObject({ code: "open_failed" });
		expect(opened).toEqual([target.activeSessionId]);
		expect(delivered).toEqual([]);
	});

	it("limits a broadcast to two simultaneous stopped root wakes", async () => {
		const targets = await Promise.all(["one", "two", "three"].map(stopped));
		const resident = await createRoot("resident");
		const allRequests = Promise.withResolvers<void>();
		const residentDelivered = Promise.withResolvers<void>();
		const host = familyMessageHostHandlers(
			() => saved("origin"),
			async () => {
				const roots = (await familyRequest({ type: "family_roots", id: randomUUID() })) as PeerRoot[];
				let requested = 0;
				return roots.map(
					(peer): Member => ({
						kind: "remote",
						relationship: "sibling",
						active: peer.active,
						cwd: peer.cwd,
						endpoint: { ...peer, runtimeKind: "top-level" },
						send: async (delivery) => {
							const result = familyRequest({
								type: "family_send",
								id: randomUUID(),
								target: peer.activeSessionId,
								delivery,
							});
							if (++requested === roots.length) allRequests.resolve();
							const receipt = (await result) as AgentMessageReceipt;
							if (peer.activeSessionId === resident.activeSessionId) residentDelivered.resolve();
							return receipt;
						},
					}),
				);
			},
		);
		holdOpens = true;
		const broadcast = send(host, { target: "all" });
		try {
			await allRequests.promise;
			expect(opened).toHaveLength(2);
			expect(pendingOpens.size).toBe(2);
			await residentDelivered.promise;
			expect(delivered.map((receipt) => receipt.target)).toEqual([resident.activeSessionId]);
		} finally {
			releaseOpens();
			await broadcast;
		}
		expect(opened.sort()).toEqual(targets.map((target) => target.activeSessionId).sort());
		expect((await broadcast).receipts).toEqual(
			Array(4).fill(expect.objectContaining({ deliveryStatus: "delivered" })),
		);
	});

	it("replaces a forged sender endpoint and role at the supervisor boundary", async () => {
		const target = await createRoot("target");
		await expect(sendFromWorker(target.activeSessionId, endpoint(target), "child")).resolves.toMatchObject({
			deliveryStatus: "delivered",
		});
		expect(delivered).toEqual([
			expect.objectContaining({
				target: target.activeSessionId,
				delivery: expect.objectContaining({ from: endpoint(sender), fromRelationship: "sibling" }),
			}),
		]);
	});
});

describe("private root worker relay", () => {
	let sender: Descriptor;
	let recipient: Descriptor;
	beforeEach(async () => {
		const server = createServer(async (incoming, response) => {
			let body = "";
			for await (const part of incoming) body += part;
			const last = JSON.parse(body).messages.at(-1).content;
			const delta =
				last === "send now" || last?.[0]?.text === "send now"
					? {
							tool_calls: [
								{
									index: 0,
									id: "relay-cell",
									type: "function",
									function: {
										name: "ipython",
										arguments: JSON.stringify({
											code: 'import json\nprint(json.dumps(await agent_message.send("hello remote", receiver_role="sibling", receiver_name="target")))',
										}),
									},
								},
							],
						}
					: { content: "ack" };
			response.setHeader("content-type", "text/event-stream");
			response.end(
				`data: ${JSON.stringify({ id: "local", object: "chat.completion.chunk", model: "echo", choices: [{ index: 0, delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
			);
		});
		server.listen(0, "127.0.0.1");
		cleanups.push(async () => {
			server.closeAllConnections();
			await new Promise<void>((done) => server.close(() => done()));
		});
		await once(server, "listening");
		writeFileSync(
			join(agent, "models.json"),
			JSON.stringify({
				providers: {
					local: {
						baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
						api: "openai-completions",
						apiKey: "fixture",
						models: [{ id: "echo" }],
					},
				},
			}),
		);
		const ready = Promise.withResolvers<void>();
		const running = supervise(
			() =>
				fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					execArgv: [],
				}),
			() => ready.resolve(),
		);
		await Promise.race([running, ready.promise]);
		cleanups.push(async () => {
			try {
				await request({ type: "shutdown" });
			} finally {
				await running;
			}
		});
		[sender, recipient] = (await Promise.all(
			["origin", "target"].map(
				async (name) => (await request({ type: "create", cwd: dir, name, model: "local/echo" })) as Descriptor,
			),
		)) as [Descriptor, Descriptor];
		bodyAt = performance.now();
	});

	it("relays a root sibling message to another process without a public send command", async () => {
		await request({ type: "prompt", activeSessionId: sender.activeSessionId, message: "send now" });
		await request({ type: "wait_for_idle", activeSessionId: sender.activeSessionId });
		await request({ type: "wait_for_idle", activeSessionId: recipient.activeSessionId });
		const entries = SessionManager.open(recipient.sessionPath).getEntries();
		const agentMessages = entries.filter(
			(entry) => entry.type === "custom_message" && entry.customType === AGENT_MESSAGE_CUSTOM_TYPE,
		);
		expect(agentMessages).toEqual([
			expect.objectContaining({
				details: expect.objectContaining({
					message: "hello remote",
					fromRelationship: "sibling",
					from: expect.objectContaining({
						activeSessionId: sender.activeSessionId,
						sessionId: sender.activeSessionId,
					}),
					target: expect.objectContaining({ activeSessionId: recipient.activeSessionId }),
				}),
			}),
		]);
	});
});
