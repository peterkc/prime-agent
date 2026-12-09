import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ENV_AGENT_DIR, ENV_PREFIX, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionHeartbeats, scheduledJobsPath } from "../../src/daemon/heartbeats.ts";
import { DaemonInput } from "../../src/daemon/input.ts";
import { openHostedSession } from "../../src/daemon/worker.ts";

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
		console.info("heartbeat timing", task.name, {
			body: Math.round(end - bodyAt),
			setup: Math.round(bodyAt - setupAt),
			cleanup: Math.round(performance.now() - end),
		});
	}
});

async function open(name = "root", create = true) {
	const path = join(dir, `${name}.jsonl`);
	const faux = fauxProvider({ provider: "faux-heartbeat", models: [{ id: "echo" }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agent, "auth.json"),
		modelsPath: join(agent, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const host = await openHostedSession({
		descriptor: { cwd: dir, sessionPath: path, activeSessionId: name },
		agentDir: agent,
		modelRuntime,
		create: create ? { depth: 0 } : undefined,
		selection: { model: faux.getModel() },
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
async function createJob(host: Fixture, delivery_mode: "steer" | "follow_up" = "steer") {
	const reply = await host.request("create", { instruction: "check progress", interval: "10s", delivery_mode });
	return (reply.heartbeat as { id: string }).id;
}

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

it("submits one heartbeat_prompt for a scheduled time, including duplicate ticks", async () => {
	const host = await open();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let id: string;
	try {
		id = await createJob(host);
		host.faux.setResponses([fauxAssistantMessage("heartbeat handled")]);
		now = start + 10_000;
		await vi.advanceTimersByTimeAsync(10_000);
		await host.inputController.waitForIdle();
		expect(prompts(host.path)).toHaveLength(1);
		await Promise.all([host.heartbeats.runDue(), host.heartbeats.runDue()]);
		await host.inputController.waitForIdle();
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
			if (change === "close") {
				await host.close("restart");
				expect(JSON.parse(readFileSync(`${host.path}.held-inputs.json`, "utf8"))).toMatchObject([
					{ input: { text: "ordinary input" } },
				]);
			} else if (change === "delete") {
				await host.request("delete", { id });
			} else {
				await host.request(
					"update",
					change === "pause" ? { id, status: "pause" } : { id, instruction: "stale prompt replaced" },
				);
			}
			if (change !== "close") {
				expect(host.inputController.queuedCount).toBe(1);
				host.faux.setResponses([fauxAssistantMessage("ordinary input ran"), fauxAssistantMessage("resume ran")]);
				await host.session.prompt("resume");
				await host.inputController.waitForIdle();
			}
			expect(prompts(host.path)).toEqual([]);
		},
	);
});

describe("independent sessions", () => {
	let clocks: (() => void)[];
	let beats: SessionHeartbeats[];
	let paths: string[];
	let release: PromiseWithResolvers<void>;
	let entered: Set<number>;

	beforeEach(async () => {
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
				busy: () => true,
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
			let clock = start;
			clocks.push(() => {
				clock += 10_000;
			});
			const scheduler = new SessionHeartbeats(
				lease,
				{ activeSessionId: sessionId, sessionId, cwd: dir, runtimeKind: "top-level" },
				input,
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
