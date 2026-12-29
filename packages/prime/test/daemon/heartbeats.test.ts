import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import fs, {
	closeSync,
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ModelRuntime,
	type SessionInput,
	type SessionInputPort,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionHeartbeats, scheduledJobsPath } from "../../src/daemon/heartbeats.ts";
import { DaemonInput, type HeartbeatActivity } from "../../src/daemon/input.ts";
import * as storage from "../../src/daemon/storage.ts";
import { openHostedSession } from "../../src/daemon/worker.ts";
import { beforeFourthCompaction, cutoffFixture, cutoffModel } from "./compaction-fixture.ts";

const start = Date.parse("2026-01-01T12:34:00Z");
const venv = `${ENV_PREFIX}_KERNEL_VENV`;
let dir: string;
let agent: string;
let now: number;
let bodyAt: number;
let setupAt: number;
const cleanup: (() => void | Promise<void>)[] = [];
beforeEach(() => {
	setupAt = performance.now();
	dir = realpathSync(mkdtempSync(join(tmpdir(), "hb-")));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	agent = join(dir, "a");
	mkdirSync(agent);
	vi.stubEnv(ENV_AGENT_DIR, agent);
	vi.stubEnv("PI_AGENT_HOME", agent);
	vi.stubEnv(venv, process.env[venv] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)));
	writeFileSync(
		join(agent, "settings.json"),
		JSON.stringify({ retry: { enabled: false, provider: { maxRetries: 0 } }, cacheWarming: "off" }),
	);
	now = start;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	bodyAt = performance.now();
});
afterEach(async ({ task }) => {
	const end = performance.now();
	try {
		while (cleanup.length) await cleanup.pop()!();
	} finally {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		console.info("heartbeat timing", task.name, {
			body: Math.round(end - bodyAt),
			setup: Math.round(bodyAt - setupAt),
			cleanup: Math.round(performance.now() - end),
		});
	}
});

const idleActivity: HeartbeatActivity = {
	isCompacting: false,
	isRetrying: false,
	isBashRunning: false,
	hasPendingBashMessages: false,
	pendingMessageCount: 0,
	isStreaming: false,
};

class InputProbe extends DaemonInput {
	preflightBusy = false;
	beforeRun?: (inputs: readonly SessionInput[]) => Promise<void>;
	onStarted?: (inputs: readonly SessionInput[]) => void;
	override bind(port: SessionInputPort) {
		super.bind({
			...port,
			busy: () => this.preflightBusy || port.busy(),
			run: async (inputs, valid) => {
				await this.beforeRun?.(inputs);
				return port.run(inputs, valid);
			},
		});
	}
	override started(inputs: readonly SessionInput[]) {
		super.started(inputs);
		this.onStarted?.(inputs);
	}
}

async function open(
	name = "root",
	create = true,
	inputController?: DaemonInput,
	beforeOpen?: (faux: ReturnType<typeof fauxProvider>) => void,
) {
	const path = join(dir, `${name}.jsonl`);
	const faux = fauxProvider({
		provider: "faux-heartbeat",
		models: [{ id: "echo", ...(beforeOpen ? cutoffModel : {}) }],
	});
	beforeOpen?.(faux);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agent, "auth.json"),
		modelsPath: join(agent, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const host = await openHostedSession({
		descriptor: { cwd: dir, sessionPath: path, activeSessionId: name },
		agentDir: agent,
		modelRuntime,
		mode: create ? "create" : "reopen",
		selection: { model: faux.getModel() },
		inputController,
	});
	cleanup.push(() => host.close("restart"));
	return {
		...host,
		faux,
		path,
		request: (method: string, payload: Record<string, unknown> = {}) =>
			host.heartbeats.handlers[`rlm_heartbeat.${method}`]!(payload),
	};
}
type Fixture = Awaited<ReturnType<typeof open>>;
function prompts(path: string) {
	return SessionManager.open(path)
		.getEntries()
		.filter((m) => m.type === "custom_message" && m.customType === "heartbeat_prompt");
}
function disk(path: string) {
	return JSON.parse(readFileSync(scheduledJobsPath(path), "utf8"));
}
function userEntries(path: string) {
	return SessionManager.open(path)
		.buildSessionContext()
		.messages.filter((message) => message.role === "user")
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
		);
}

async function resume(host: Fixture) {
	host.faux.setResponses([fauxAssistantMessage("held input ran"), fauxAssistantMessage("resume ran")]);
	await host.session.prompt("resume");
	await host.inputController.waitForIdle();
}

async function createJob(host: Fixture, delivery_mode: "steer" | "follow_up" = "steer") {
	const reply = await host.request("create", { instruction: "check progress", interval: "10s", delivery_mode });
	return (reply.heartbeat as { id: string }).id;
}

it.each([false, true])("#372 due heartbeat after cutoff (routed queue: %s)", async (routed) => {
	let fixture!: ReturnType<typeof cutoffFixture>;
	const host = await open("root", true, undefined, (faux) => {
		fixture = cutoffFixture(dir, agent, faux, routed, cleanup);
	});
	await fixture.bind(host);
	const marker = "check progress";
	const id = await createJob(host);
	fixture.resumeBy(marker);
	const captured = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let due: Promise<void> | undefined;
	if (routed) {
		const admit = host.inputController.admitHeartbeat.bind(host.inputController);
		vi.spyOn(host.inputController, "admitHeartbeat").mockImplementationOnce(async (...args) => {
			captured.resolve();
			await release.promise;
			return admit(...args);
		});
		fixture.hooks.turnEnd = async (request) => {
			if (request !== 6) return;
			now = start + 10_000;
			due = host.heartbeats.runDue();
			await Promise.race([
				captured.promise,
				due.then(() => {
					throw new Error("native scheduler deferred an allowed steer");
				}),
			]);
		};
		beforeFourthCompaction(fixture, async () => {
			expect(host.session.isCompacting).toBe(true);
			release.resolve();
			await due;
		});
	}
	try {
		await host.session.prompt("Read all three files before answering.");
	} finally {
		release.resolve();
	}
	if (!routed) {
		await host.inputController.waitForIdle();
		fixture.assertCutoff();
		expect(fixture.requests).toHaveLength(6);
		now = start + 10_000;
		await host.heartbeats.runDue();
	}
	await due;
	await host.inputController.waitForIdle();
	fixture.expectInput(marker);
	fixture.assertCutoff();
	expect(prompts(host.path)).toMatchObject([{ details: { jobId: id, runCount: 0 } }]);
	expect(disk(host.path)).toMatchObject({ dispatches: [], jobs: [{ id, runCount: 1 }] });
});

it("round-trips Python CRUD and persists each mutation by private atomic replacement", async () => {
	const host = await open();
	host.faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("ipython", {
				code: `import json
job = (await rlm_heartbeat.create("check from Python"))["heartbeat"]
paused = (await rlm_heartbeat.update(job["id"], label="look", status="pause"))["heartbeat"]
print(json.dumps({"created": job, "paused": paused, "listed": (await rlm_heartbeat.list())["heartbeats"]}))`,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("checked"),
	]);
	await host.session.prompt("set up the recurring check");
	const tool = host.session.messages.findLast((message) => message.role === "toolResult");
	expect(tool?.isError, JSON.stringify(tool?.content)).toBe(false);
	const text = tool?.content.find((block) => block.type === "text")?.text ?? "";
	const path = scheduledJobsPath(host.path);
	const first = disk(host.path);
	const id = first.jobs[0].id;
	expect(text).toContain(`"listed": [{"id": "${id}", "status": "paused"`);
	expect(first).toMatchObject({
		jobs: [
			{
				id,
				status: "paused",
				label: "look",
				prompt: "check from Python",
				schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
				source: "rlm_heartbeat",
				runCount: 0,
			},
		],
		dispatches: [],
	});
	expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
	const fd = openSync(path, "r");
	try {
		expect(await host.request("update", { id, interval: "each 20s", status: "resume" })).toMatchObject({
			heartbeat: { id, status: "active", next_run_at: "2026-01-01T12:34:20.000Z" },
		});
		expect(JSON.parse(readFileSync(fd, "utf8"))).toEqual(first);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	} finally {
		closeSync(fd);
	}
	await host.close("restart");
	const reopened = await open("root", false);
	expect(await reopened.request("list")).toMatchObject({ heartbeats: [{ id, status: "active", label: "look" }] });
	expect(await reopened.request("delete", { id })).toMatchObject({
		heartbeat: { id, status: "cancelled", next_run_at: null },
	});
	expect(await reopened.request("list")).toEqual({ heartbeats: [] });
	expect(await reopened.request("list", { include_inactive: true })).toMatchObject({
		heartbeats: [{ id, status: "cancelled" }],
	});
});

it("rejects one-shot jobs and cannot mutate another session's job", async () => {
	const host = await open();
	const other = await open("other");
	const id = await createJob(host);
	const first = disk(host.path);
	await expect(host.request("create", { instruction: "wrong", interval: "in 10m" })).rejects.toThrow(
		"must be recurring",
	);
	await expect(host.request("update", { id, instruction: "" })).rejects.toThrow("cannot be empty");
	expect(await other.request("delete", { id })).toEqual({ heartbeat: null });
	expect(await other.request("list")).toEqual({ heartbeats: [] });
	expect(disk(host.path)).toEqual(first);
});

it("completes one turn for a due heartbeat in an idle hosted session", async () => {
	const host = await open();
	const id = await createJob(host);
	const instruction = "[heartbeat: every 10s run#0]\n\ncheck progress";
	const received: unknown[] = [];
	const completed = vi.fn();
	cleanup.push(
		host.session.subscribe((event) => {
			if (event.type === "turn_end") completed(event.message);
		}),
	);
	host.faux.setResponses([
		(context) => {
			received.push(context.messages.findLast((message) => message.role === "user"));
			return fauxAssistantMessage("heartbeat handled");
		},
	]);

	expect(host.session.isIdle).toBe(true);
	now = start + 10_000;
	await host.heartbeats.runDue();
	await host.inputController.waitForIdle();

	expect(host.faux.state.callCount).toBe(1);
	expect(received).toMatchObject([{ role: "user", content: [{ type: "text", text: instruction }] }]);
	expect(completed.mock.calls).toMatchObject([
		[{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "heartbeat handled" }] }],
	]);
	expect(prompts(host.path)).toMatchObject([{ content: instruction, details: { jobId: id, runCount: 0 } }]);
});

it("does not turn or append a heartbeat cancelled before its original due time", async () => {
	const host = await open();
	const id = await createJob(host);
	const completed = vi.fn();
	cleanup.push(
		host.session.subscribe((event) => {
			if (event.type === "turn_end") completed();
		}),
	);
	host.faux.setResponses([fauxAssistantMessage("unexpected heartbeat")]);
	const cancelled = await host.request("delete", { id });

	now = start + 10_000;
	await host.heartbeats.runDue();
	await host.inputController.waitForIdle();

	expect(host.faux.state.callCount).toBe(0);
	expect(completed).not.toHaveBeenCalled();
	expect(prompts(host.path)).toEqual([]);
	expect(cancelled).toMatchObject({ heartbeat: { id, status: "cancelled", next_run_at: null } });
});

it("submits one heartbeat_prompt for a scheduled time, including duplicate ticks", async () => {
	const host = await open();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let id: string;
	try {
		id = await createJob(host);
		host.faux.setResponses([fauxAssistantMessage("heartbeat handled")]);
		const writes = vi.spyOn(storage, "writeAtomic");
		now = start + 10_000;
		await Promise.all([host.heartbeats.runDue(), host.heartbeats.runDue(), vi.advanceTimersByTimeAsync(10_000)]);
		await host.inputController.waitForIdle();
		expect(prompts(host.path)).toHaveLength(1);
		const claimedTimes = writes.mock.calls
			.filter(([path]) => path === scheduledJobsPath(host.path))
			.flatMap(([, json]) => {
				const state = JSON.parse(json) as { dispatches: { scheduledFor: string }[] };
				return state.dispatches.map((dispatch) => dispatch.scheduledFor);
			});
		expect(claimedTimes).toEqual(["2026-01-01T12:34:10.000Z"]);
	} finally {
		vi.useRealTimers();
	}
	expect(prompts(host.path)).toMatchObject([
		{ content: "[heartbeat: every 10s run#0]\n\ncheck progress", details: { jobId: id } },
	]);
	expect(await host.request("list")).toMatchObject({
		heartbeats: [{ id, run_count: 1, next_run_at: "2026-01-01T12:34:20.000Z" }],
	});
});

it.each([
	["steer", "steer", "steer"],
	["follow_up", "follow_up", "follow_up"],
	["mixed-mode", "steer", "follow_up"],
] as const)("runs both co-due %s jobs on each tick", async (_label, first, second) => {
	const input = new InputProbe();
	const host = await open("root", true, input);
	const ids = [await createJob(host, first), await createJob(host, second)];
	const expected = ids.map((jobId) => ({ details: { jobId } }));
	for (const tick of [1, 2, 3]) {
		host.faux.setResponses([fauxAssistantMessage("first check"), fauxAssistantMessage("second check")]);
		now = start + tick * 10_000;
		const release = Promise.withResolvers<void>();
		input.beforeRun = () => release.promise;
		try {
			await host.heartbeats.runDue();
		} finally {
			input.beforeRun = undefined;
			release.resolve();
		}
		await input.waitForIdle();
		expect(prompts(host.path).slice((tick - 1) * 2)).toMatchObject(expected);
		expect(disk(host.path).jobs).toMatchObject(ids.map((id) => ({ id, runCount: tick })));
	}
});

it("admits both co-due steer jobs during an outside turn", async () => {
	const host = await open();
	const ids = [await createJob(host), await createJob(host)];
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	host.faux.setResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("outside turn finished");
		},
		fauxAssistantMessage("first steer handled"),
		fauxAssistantMessage("second steer handled"),
	]);
	const prompt = host.session.prompt("outside turn");
	try {
		await Promise.race([
			entered.promise,
			prompt.then(() => {
				throw new Error("Outside turn ended before the tick");
			}),
		]);
		expect(host.session.isStreaming).toBe(true);
		now = start + 10_000;
		await host.heartbeats.runDue();
		expect(host.inputController.queuedCount).toBe(2);
	} finally {
		release.resolve();
		await prompt;
		await host.inputController.waitForIdle();
	}
	expect(prompts(host.path)).toMatchObject(ids.map((jobId) => ({ details: { jobId } })));
});

it("advances cron into the repeated DST hour without an immediate refire", async () => {
	const host = await open();
	const originalTz = process.env.TZ;
	process.env.TZ = "America/Los_Angeles";
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		host.inputController.suspend("user-stop");
		now = Date.parse("2026-11-01T08:58:00Z");
		await expect(host.request("create", { instruction: "check", interval: "* * * * *" })).resolves.toMatchObject({
			heartbeat: { next_run_at: "2026-11-01T08:59:00.000Z" },
		});
		now = Date.parse("2026-11-01T09:05:00Z");
		await host.heartbeats.runDue();
		expect(disk(host.path).jobs).toMatchObject([{ nextRunAt: "2026-11-01T09:06:00.000Z", runCount: 1 }]);
		const writes = vi.spyOn(storage, "writeAtomic");
		await vi.advanceTimersByTimeAsync(1);
		expect(writes).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
		if (originalTz === undefined) delete process.env.TZ;
		else process.env.TZ = originalTz;
	}
});

describe("retraction", () => {
	it.each(["pause", "edit", "delete", "close"] as const)(
		"retracts a queued prompt on %s without dropping ordinary input",
		async (change) => {
			const host = await open();
			const id = await createJob(host, "follow_up");
			host.inputController.suspend("user-stop");
			now = start + 10_000;
			await host.heartbeats.runDue();
			host.inputController.admit({ type: "user", text: "ordinary input", behavior: "followUp" });
			expect(host.inputController.queuedCount).toBe(2);
			let recipient = host;
			if (change === "close") {
				await host.close("restart");
				expect(JSON.parse(readFileSync(`${host.path}.held-inputs.json`, "utf8"))).toMatchObject([
					{ input: { text: "ordinary input" } },
				]);
				recipient = await open("root", false);
			} else if (change === "delete") {
				await host.request("delete", { id });
			} else {
				await host.request(
					"update",
					change === "pause" ? { id, status: "pause" } : { id, instruction: "stale prompt replaced" },
				);
			}
			expect(recipient.inputController.queuedCount).toBe(1);
			await resume(recipient);
			expect(userEntries(host.path)).toEqual(["ordinary input", "resume"]);
			expect(prompts(host.path)).toEqual([]);
		},
	);
});

it.each([
	{ name: "truncated JSON", content: "{", existing: false },
	{ name: "schema-invalid JSON", content: '{"jobs": {}}', existing: true },
])("reopens and preserves a rejected store with $name", async ({ content, existing }) => {
	const first = await open();
	await createJob(first);
	const path = scheduledJobsPath(first.path);
	await first.close("restart");
	const rejected = `${path}.rejected`;
	if (existing) writeFileSync(rejected, "earlier reject", { mode: 0o600 });
	writeFileSync(path, content);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const reopened = open("root", false);
	await expect(reopened).resolves.toMatchObject({ path: first.path });
	const host = await reopened;
	expect(await host.request("list")).toEqual({ heartbeats: [] });
	const rejectedPaths = globSync(`${rejected}*`).sort();
	expect(rejectedPaths.map((file) => readFileSync(file, "utf8"))).toEqual(
		existing ? ["earlier reject", content] : [content],
	);
	expect(log).toHaveBeenCalledWith(expect.stringContaining(`Scheduled jobs file moved to ${rejectedPaths.at(-1)}:`));
});

describe("busy deferral", () => {
	it.each([
		["compacting", { isCompacting: true }],
		["retrying", { isRetrying: true }],
		["bash running", { isBashRunning: true }],
		["bash output pending", { hasPendingBashMessages: true }],
		["pi input pending", { pendingMessageCount: 1 }],
		["port preflight", {}],
		["host input pending", {}],
		["follow-up during streaming", { isStreaming: true }],
	] as const)("skips a heartbeat while %s", async (reason, activity) => {
		const input = new InputProbe();
		const host = await open("root", true, input);
		const id = await createJob(host, reason === "follow-up during streaming" ? "follow_up" : "steer");
		input.suspend("user-stop");
		const restore = Object.entries(activity).map(([key, value]) =>
			vi.spyOn(host.session, key as keyof HeartbeatActivity, "get").mockReturnValue(value),
		);
		cleanup.push(() => {
			for (const spy of restore) spy.mockRestore();
		});
		input.preflightBusy = reason === "port preflight";
		if (reason === "host input pending") input.admit({ type: "user", text: "pending", behavior: "followUp" });
		now = start + 10_000;
		await host.heartbeats.runDue();
		expect(input.queuedCount).toBe(reason === "host input pending" ? 1 : 0);
		expect(disk(host.path)).toMatchObject({
			dispatches: [],
			jobs: [{ id, runCount: 0, lastSkippedAt: "2026-01-01T12:34:10.000Z", nextRunAt: "2026-01-01T12:34:20.000Z" }],
		});
	});
});

it("does not queue a second due heartbeat while its first prompt is held", async () => {
	const host = await open();
	const id = await createJob(host);
	host.inputController.suspend("user-stop");
	now = start + 10_000;
	await host.heartbeats.runDue();
	expect(host.inputController.queuedCount).toBe(1);
	now = start + 20_000;
	await host.heartbeats.runDue();
	expect(host.inputController.queuedCount).toBe(1);
	expect(disk(host.path)).toMatchObject({
		dispatches: [],
		jobs: [{ id, runCount: 1, lastSkippedAt: "2026-01-01T12:34:20.000Z" }],
	});
	await resume(host);
	expect(prompts(host.path)).toMatchObject([{ details: { jobId: id } }]);
});

it("advances a later tick without dispatching when the store still holds an earlier claim", async () => {
	const host = await open();
	const id = await createJob(host);
	const state = disk(host.path);
	const dispatches = [
		{
			id: "earlier-claim",
			jobId: id,
			claimedAt: "2026-01-01T12:34:10.000Z",
			scheduledFor: "2026-01-01T12:34:10.000Z",
		},
	];
	state.jobs[0].nextRunAt = "2026-01-01T12:34:20.000Z";
	writeFileSync(scheduledJobsPath(host.path), JSON.stringify({ ...state, dispatches }));
	host.inputController.suspend("user-stop");
	now = start + 20_000;
	await host.heartbeats.runDue();
	expect(host.inputController.queuedCount).toBe(0);
	expect(disk(host.path)).toMatchObject({
		dispatches,
		jobs: [{ id, runCount: 0, lastSkippedAt: "2026-01-01T12:34:20.000Z", nextRunAt: "2026-01-01T12:34:30.000Z" }],
	});
});

it("retracts a selected heartbeat before validity without losing its next-turn note", async () => {
	const input = new InputProbe();
	const host = await open("root", true, input);
	const id = await createJob(host);
	const note: SessionInput = {
		type: "custom",
		message: { customType: "test_note", content: "note stays", display: true },
		behavior: "nextTurn",
	};
	const ticket = input.admit(note);
	input.beforeRun = async (inputs) => {
		input.beforeRun = undefined;
		expect(inputs).toHaveLength(2);
		expect(inputs[1]).toBe(note);
		await host.request("update", { id, status: "pause" });
	};
	host.faux.setResponses([fauxAssistantMessage("user response")]);
	now = start + 10_000;
	await host.heartbeats.runDue();
	await input.waitForIdle();
	expect(prompts(host.path)).toEqual([]);
	expect(input.queuedCount).toBe(1);
	await host.session.prompt("user trigger");
	await ticket.delivered;
	const transcript = SessionManager.open(host.path).buildSessionContext().messages;
	expect(transcript.filter((message) => message.role !== "system").slice(0, 2)).toMatchObject([
		{ role: "user", content: [{ type: "text", text: "user trigger" }] },
		{ role: "custom", customType: "test_note", content: "note stays" },
	]);
});

it("does not retract a heartbeat pi already started before the append", async () => {
	const input = new InputProbe();
	const host = await open("root", true, input);
	const id = await createJob(host);
	let changed: ReturnType<Fixture["request"]> | undefined;
	input.onStarted = () => {
		changed = host.request("delete", { id });
	};
	const rejected = vi.spyOn(input, "notDelivered");
	host.faux.setResponses([fauxAssistantMessage("heartbeat ran")]);
	now = start + 10_000;
	await host.heartbeats.runDue();
	await input.waitForIdle();
	expect(await changed).toMatchObject({ heartbeat: { id, status: "cancelled" } });
	expect(rejected).not.toHaveBeenCalled();
	expect(prompts(host.path)).toMatchObject([{ details: { jobId: id } }]);
});

describe("independent sessions", () => {
	let clocks: (() => void)[];
	let beats: SessionHeartbeats[];
	let paths: string[];
	let release: PromiseWithResolvers<void>;
	let entered: Set<number>;

	beforeEach(async () => {
		// This checks reference-model invariants; crash tests cover durability, and flushes make runtime depend on disk speed.
		vi.spyOn(fs, "fsyncSync").mockImplementation(() => {});
		syncBuiltinESMExports();
		clocks = [];
		beats = [];
		paths = [];
		release = Promise.withResolvers<void>();
		entered = new Set();
		for (let i = 0; i < 50; i++) {
			const sessionId = `worker-${i}`;
			const lease = { sessionPath: join(dir, `${sessionId}.jsonl`), assertHeld() {}, release() {} };
			paths.push(lease.sessionPath);
			const input = new DaemonInput();
			input.bind({
				busy: () => false,
				run: async () => false,
				inject: async () => {},
				append: () => {},
				transcript: () => [],
			});
			const admit = input.admitHeartbeat.bind(input);
			vi.spyOn(input, "admitHeartbeat").mockImplementation(async (key, prepare) => {
				entered.add(i);
				if (i === 0) await release.promise;
				return admit(key, prepare);
			});
			input.suspend("user-stop");
			let clock = start;
			clocks.push(() => {
				clock += 10_000;
			});
			const scheduler = new SessionHeartbeats(
				lease,
				{ activeSessionId: sessionId, sessionId, cwd: dir, runtimeKind: "top-level" },
				input,
				idleActivity,
				() => clock,
			);
			scheduler.start();
			cleanup.push(() => scheduler.stop());
			await scheduler.handlers["rlm_heartbeat.create"]!({ interval: "10s", instruction: sessionId });
			beats.push(scheduler);
		}
		bodyAt = performance.now();
	});

	it("ENG-4527: starts 50 independent heartbeat dispatches while one is blocked", async () => {
		const runs = beats.map((scheduler, i) => {
			clocks[i]!();
			return scheduler.runDue();
		});
		try {
			await Promise.resolve();
			expect([...entered].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i));
			await Promise.all(runs.slice(1));
			expect(paths.map((path) => disk(path).jobs[0].runCount)).toEqual([0, ...Array(49).fill(1)]);
		} finally {
			release.resolve();
			await Promise.all(runs);
		}
		expect(disk(paths[0]!).jobs[0].runCount).toBe(1);
	});
});

describe("worker interruption", () => {
	let worker: ChildProcess;
	let exited: ReturnType<typeof once>;
	beforeEach(async () => {
		worker = fork(
			new URL("./fixtures/heartbeat-claim.ts", import.meta.url),
			[join(dir, "crash.jsonl"), String(start)],
			{
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				execArgv: [],
			},
		);
		exited = once(worker, "exit");
		cleanup.push(async () => {
			worker.kill("SIGKILL");
			await exited;
		});
		const message = await Promise.race([
			once(worker, "message"),
			exited.then(([code, signal]) => {
				throw new Error(`Worker exited before claim: ${code ?? signal}`);
			}),
		]);
		expect(message[0]).toBe("claimed");
		bodyAt = performance.now();
	});

	it("clears a killed worker's claim without replay, then runs the next due time", async () => {
		const path = join(dir, "crash.jsonl");
		const before = disk(path);
		expect(before.dispatches).toMatchObject([{ jobId: before.jobs[0].id, scheduledFor: "2026-01-01T12:34:10.000Z" }]);
		expect(worker.kill("SIGKILL")).toBe(true);
		expect(await exited).toEqual([null, "SIGKILL"]);
		now = start + 10_000;
		const host = await open("crash", false);
		const recovered = disk(path);
		expect(recovered.dispatches).toEqual([]);
		expect(recovered.jobs).toMatchObject([
			{
				runCount: 0,
				lastError: "Interrupted before scheduled operation completion",
				nextRunAt: "2026-01-01T12:34:20.000Z",
			},
		]);
		host.faux.setResponses([fauxAssistantMessage("next run handled")]);
		await host.heartbeats.runDue();
		await host.inputController.waitForIdle();
		expect(prompts(path)).toEqual([]);
		now = start + 20_000;
		await host.heartbeats.runDue();
		await host.inputController.waitForIdle();
		expect(prompts(path)).toMatchObject([{ content: "[heartbeat: every 10s run#0]\n\nafter the crash" }]);
	});
});

function tamper(path: string, change: (state: ReturnType<typeof disk>) => void) {
	const state = disk(path);
	change(state);
	writeFileSync(scheduledJobsPath(path), JSON.stringify(state));
}

async function createCron(host: Fixture, expression: string) {
	const reply = await host.request("create", { instruction: expression, interval: expression });
	return (reply.heartbeat as { id: string }).id;
}

/** A saved job that no request can create: there is no weekday 9. */
async function createBroken(host: Fixture) {
	const id = await createCron(host, "* * * * *");
	tamper(host.path, (state) => {
		state.jobs.at(-1).schedule.expression = "* * * * 9";
	});
	return id;
}

const openClaim = (jobId: string) => ({
	id: "earlier-claim",
	jobId,
	claimedAt: "2026-01-01T12:34:00.000Z",
	scheduledFor: "2026-01-01T12:34:00.000Z",
});

const scheduleError = "Cron number out of range: 9";
const earlierError = "An older failed run";
const timeError = `Missing or invalid next run time. Earlier error: ${earlierError}`;

describe("broken saved jobs", () => {
	it.each(["ran", "skipped"] as const)(
		"#281 claims each due run once when one job has no next run (%s)",
		async (outcome) => {
			const input = new InputProbe();
			const host = await open("root", true, input);
			const bad = await createBroken(host);
			const good = await createCron(host, "*/5 * * * *");
			if (outcome === "skipped") {
				input.suspend("user-stop");
				input.preflightBusy = true;
			}
			host.faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("checked")));
			const writes = vi.spyOn(storage, "writeAtomic");
			for (const time of ["12:35", "12:40"]) {
				now = Date.parse(`2026-01-01T${time}:00Z`);
				await expect(host.heartbeats.runDue()).resolves.toBeUndefined();
				await input.waitForIdle();
			}
			const claims = new Map(
				writes.mock.calls.flatMap(([, json]) =>
					(
						JSON.parse(json) as { dispatches: { id: string; jobId: string; scheduledFor: string }[] }
					).dispatches.map((claim) => [claim.id, [claim.jobId, claim.scheduledFor]] as const),
				),
			);
			expect([...claims.values()]).toEqual([
				[bad, "2026-01-01T12:35:00.000Z"],
				[good, "2026-01-01T12:35:00.000Z"],
				[good, "2026-01-01T12:40:00.000Z"],
			]);
			const result = (runs: number, time: string) =>
				outcome === "ran" ? { runCount: runs } : { runCount: 0, lastSkippedAt: `2026-01-01T${time}:00.000Z` };
			const state = disk(host.path);
			expect(state).toMatchObject({
				dispatches: [],
				jobs: [
					{ id: bad, ...result(1, "12:35") },
					{ id: good, nextRunAt: "2026-01-01T12:45:00.000Z", ...result(2, "12:40") },
				],
			});
			expect(state.jobs[0].nextRunAt).toBeUndefined();
		},
	);

	it("#281 keeps the open claim of a broken job as its only one and runs the other job", async () => {
		const host = await open();
		const bad = await createBroken(host);
		const good = await createCron(host, "*/5 * * * *");
		tamper(host.path, (state) => {
			state.dispatches = [openClaim(bad)];
		});
		host.inputController.suspend("user-stop");
		now = Date.parse("2026-01-01T12:35:00Z");
		await expect(host.heartbeats.runDue()).resolves.toBeUndefined();
		const state = disk(host.path);
		expect(state.dispatches).toEqual([openClaim(bad)]);
		expect(state.jobs).toMatchObject([
			{ id: bad, runCount: 0 },
			{ id: good, runCount: 1, nextRunAt: "2026-01-01T12:40:00.000Z" },
		]);
		expect(state.jobs[0].nextRunAt).toBeUndefined();
	});

	it("#281 lists a broken job with its schedule error and does not save it", async () => {
		const host = await open();
		const id = await createBroken(host);
		host.faux.setResponses([fauxAssistantMessage("checked")]);
		now = Date.parse("2026-01-01T12:35:00Z");
		await host.heartbeats.runDue();
		await host.inputController.waitForIdle();
		expect(await host.request("list")).toMatchObject({
			heartbeats: [{ id, status: "active", next_run_at: null, last_error: scheduleError, run_count: 1 }],
		});
		expect(readFileSync(scheduledJobsPath(host.path), "utf8")).not.toContain("out of range");
	});

	it.each(["failed", "interrupted"] as const)(
		"#281 lists the schedule error before the error of the last run (%s)",
		async (outcome) => {
			let host = await open();
			const id = await createBroken(host);
			const error = outcome === "failed" ? earlierError : "Interrupted before scheduled operation completion";
			if (outcome === "failed") {
				vi.spyOn(host.inputController, "admitHeartbeat").mockRejectedValueOnce(new Error(error));
				now = Date.parse("2026-01-01T12:35:00Z");
				await host.heartbeats.runDue();
			} else {
				await host.close("restart");
				tamper(host.path, (state) => {
					delete state.jobs[0].nextRunAt;
					state.dispatches = [openClaim(id)];
				});
				host = await open("root", false);
			}
			expect(await host.request("list")).toMatchObject({
				heartbeats: [{ id, last_error: `${scheduleError}. Earlier error: ${error}` }],
			});
			expect(disk(host.path).jobs).toMatchObject([{ id, lastError: error }]);
		},
	);

	it("#281 shows no schedule error while a broken job has an open claim", async () => {
		const host = await open();
		const id = await createBroken(host);
		tamper(host.path, (state) => {
			delete state.jobs[0].nextRunAt;
			state.dispatches = [openClaim(id)];
		});
		expect(await host.request("list")).toMatchObject({ heartbeats: [{ id, next_run_at: null, last_error: null }] });
	});

	it("#281 the timer starts a valid job beside jobs with a missing or unreadable next run", async () => {
		const first = await open();
		await createJob(first);
		await createJob(first);
		const id = await createJob(first);
		await first.close("restart");
		tamper(first.path, (state) => {
			delete state.jobs[0].nextRunAt;
			state.jobs[1].nextRunAt = "not a date";
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const host = await open("root", false);
			host.faux.setResponses([fauxAssistantMessage("heartbeat handled")]);
			now = start + 10_000;
			await vi.advanceTimersByTimeAsync(10_000);
			expect(disk(host.path).jobs[2]).toMatchObject({ id, nextRunAt: "2026-01-01T12:34:20.000Z" });
			await host.inputController.waitForIdle();
			expect(prompts(host.path)).toMatchObject([{ details: { jobId: id } }]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("#281 saves the last result of a broken job on a retry that edits do not delay, without a second run", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const host = await open();
			const id = await createBroken(host);
			const paused = await createJob(host);
			await host.request("update", { id: paused, status: "pause" });
			host.faux.setResponses([fauxAssistantMessage("checked")]);
			const write = storage.writeAtomic;
			let failed = false;
			vi.spyOn(storage, "writeAtomic").mockImplementation((path, data, ...rest) => {
				if (!failed && path === scheduledJobsPath(host.path) && JSON.parse(String(data)).jobs[0].runCount === 1) {
					failed = true;
					throw new Error("disk full");
				}
				return write(path, data, ...rest);
			});
			now = Date.parse("2026-01-01T12:35:00Z");
			await host.heartbeats.runDue();
			await host.inputController.waitForIdle();
			expect(disk(host.path)).toMatchObject({ dispatches: [{ jobId: id }], jobs: [{ id, runCount: 0 }, {}] });
			for (const label of ["one", "two", "three"]) {
				await host.request("update", { id: paused, label });
				now += 10_000;
				await vi.advanceTimersByTimeAsync(10_000);
			}
			expect(await host.request("list")).toMatchObject({
				heartbeats: [{ id, run_count: 1, last_error: scheduleError }, { id: paused }],
			});
			expect(prompts(host.path)).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["pause", { status: "pause" }, null],
		["resume", { status: "resume" }, "2026-01-01T12:34:10.000Z"],
		["a new interval", { interval: "20s" }, "2026-01-01T12:34:20.000Z"],
	] as const)("#281 drops the next run time error on %s", async (_name, change, nextRunAt) => {
		const host = await open();
		const id = await createJob(host);
		tamper(host.path, (state) => {
			Object.assign(state.jobs[0], { nextRunAt: "not a date", lastError: earlierError });
		});
		expect(await host.request("list")).toMatchObject({
			heartbeats: [{ id, next_run_at: null, last_error: timeError }],
		});
		const expected = { id, next_run_at: nextRunAt, last_error: earlierError };
		expect(await host.request("update", { id, ...change })).toMatchObject({ heartbeat: expected });
		expect(await host.request("list")).toMatchObject({ heartbeats: [expected] });
		expect(disk(host.path).jobs).toMatchObject([{ id, lastError: earlierError }]);
	});

	it("#281 a label update keeps showing why a job cannot run", async () => {
		const host = await open();
		const id = await createJob(host);
		tamper(host.path, (state) => {
			Object.assign(state.jobs[0], { nextRunAt: "not a date", lastError: earlierError });
		});
		expect(await host.request("update", { id, label: "new" })).toMatchObject({
			heartbeat: { id, label: "new", next_run_at: null, last_error: timeError },
		});
		expect(disk(host.path).jobs).toMatchObject([{ id, label: "new", lastError: earlierError }]);
	});
});

/** The next runs of a cron job. Each one is computed when the run before it is claimed, and only once for each time. */
async function cronRuns(expression: string, after: string, count: number, timeZone: string) {
	vi.stubEnv("TZ", timeZone);
	cleanup.push(() => void vi.unstubAllEnvs());
	const host = await open();
	host.inputController.suspend("user-stop");
	now = Date.parse(after);
	await createCron(host, expression);
	const runs: string[] = [disk(host.path).jobs[0].nextRunAt];
	const writes = vi.spyOn(storage, "writeAtomic");
	while (runs.length < count) {
		now = Date.parse(runs.at(-1)!);
		await host.heartbeats.runDue();
		await host.heartbeats.runDue();
		runs.push(disk(host.path).jobs[0].nextRunAt);
	}
	const claims = writes.mock.calls.flatMap(([, json]) => JSON.parse(String(json)).dispatches);
	expect(claims.map(({ scheduledFor }) => scheduledFor)).toEqual(runs.slice(0, -1));
	return runs;
}

describe("cron rules", () => {
	it.each([
		["either day field", "0 0 1 * 1", "06-23", ["06-29", "07-01", "07-06"]],
		["the weekday only", "0 0 * * 1", "06-30", ["07-06"]],
		["the day of the month only", "0 0 1 * *", "06-23", ["07-01"]],
		["both days when one starts with a star", "0 0 */2 * 1", "06-23", ["06-29", "07-13"]],
	])("#281 matches %s (%s)", async (_name, expression, after, runs) => {
		expect(await cronRuns(expression, `2026-${after}T00:00:00Z`, runs.length, "UTC")).toEqual(
			runs.map((run) => `2026-${run}T00:00:00.000Z`),
		);
	});

	it.each([
		["2026-01-01", "2028-02-29"],
		["2096-03-01", "2104-02-29"],
	])("#281 finds the leap day after %s", async (after, run) => {
		expect(await cronRuns("0 0 29 2 *", `${after}T00:00:00Z`, 1, "UTC")).toEqual([`${run}T00:00:00.000Z`]);
	});

	it("#281 refuses a date that never occurs and saves no job", async () => {
		const host = await open();
		await expect(createCron(host, "0 0 31 2 *")).rejects.toThrow("Cron schedule did not match");
		expect(existsSync(scheduledJobsPath(host.path))).toBe(false);
	});

	it.each(["*/5/2", "1-5-9", "10/15"])("#281 refuses the minute field %s", async (field) => {
		const host = await open();
		const id = await createJob(host);
		const saved = readFileSync(scheduledJobsPath(host.path), "utf8");
		await expect(createCron(host, `${field} * * * *`)).rejects.toThrow("Invalid cron");
		await expect(host.request("update", { id, interval: `${field} * * * *` })).rejects.toThrow("Invalid cron");
		expect(readFileSync(scheduledJobsPath(host.path), "utf8")).toBe(saved);
	});

	it.each([
		// 1:00 to 1:59 happens twice, at 08:00Z and at 09:00Z.
		["0 * * * *", ["11-01T08:00", "11-01T09:00", "11-01T10:00"]],
		["0 0-23 * * *", ["11-01T08:00", "11-01T09:00", "11-01T10:00"]],
		["0 1-23/2 * * *", ["11-01T08:00", "11-01T11:00"]],
		["30 1 * * *", ["11-01T08:30", "11-02T09:30"]],
	])("#281 runs %s as it should when the clock goes back", async (expression, runs) => {
		expect(await cronRuns(expression, "2026-11-01T07:30:00Z", runs.length, "America/Los_Angeles")).toEqual(
			runs.map((run) => `2026-${run}:00.000Z`),
		);
	});

	it.each([
		// Los Angeles has no 2:00 to 2:59 on March 8. Nuuk has no 23:00 to 23:59 on March 28.
		["America/Los_Angeles", "30 * * * *", "03-08T09:00", ["03-08T09:30", "03-08T10:30"]],
		["America/Los_Angeles", "0 */2 * * *", "03-08T07:00", ["03-08T08:00", "03-08T10:00", "03-08T11:00"]],
		["America/Los_Angeles", "30 2 * * *", "03-08T07:00", ["03-08T10:00", "03-09T09:30"]],
		["America/Los_Angeles", "0 2,3 * * *", "03-08T07:00", ["03-08T10:00", "03-09T09:00"]],
		["America/Nuuk", "30 23 * * *", "03-28T12:00", ["03-29T01:00", "03-30T00:30"]],
		["America/Nuuk", "30 23 28 3 *", "03-28T12:00", ["03-29T01:00"]],
	])("#281 in %s runs %s as it should when the clock goes forward", async (zone, expression, after, runs) => {
		expect(await cronRuns(expression, `2026-${after}:00Z`, runs.length, zone)).toEqual(
			runs.map((run) => `2026-${run}:00.000Z`),
		);
	});
});
