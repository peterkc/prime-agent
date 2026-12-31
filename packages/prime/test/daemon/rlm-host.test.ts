import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, {
	chmodSync,
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
	AgentSession,
	AgentSessionRuntime,
	createAgentSession,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonInput } from "../../src/daemon/input.ts";
import * as daemonProtocol from "../../src/daemon/protocol.ts";
import { decodeCommand, protocol, request, THINKING_LEVELS } from "../../src/daemon/protocol.ts";
import { RlmHost } from "../../src/daemon/rlm-host.ts";
import * as childStorage from "../../src/daemon/storage.ts";
import { childSessionPath, readChildLedger } from "../../src/daemon/storage.ts";
import { supervise } from "../../src/daemon/supervisor.ts";
import { loadWorkerResources, openHostedSession } from "../../src/daemon/worker.ts";
import { beforeFourthCompaction, cutoffFixture, cutoffModel } from "./compaction-fixture.ts";

const provider = "faux-rlm";
const parentModel = `${provider}/parent`;
const childModel = `${provider}/child`;
const kernelVenv = `${ENV_PREFIX}_KERNEL_VENV`;
let dir: string;
let agent: string;
let bodyStarted: number;
let setupStarted: number;
const cleanups: (() => void | Promise<void>)[] = [];
beforeEach(() => {
	setupStarted = performance.now();
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-rlm-")));
	agent = join(dir, "a");
	mkdirSync(agent);
	vi.stubEnv(ENV_AGENT_DIR, agent);
	vi.stubEnv("PI_AGENT_HOME", agent);
	vi.stubEnv(kernelVenv, process.env[kernelVenv] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)));
	vi.stubEnv("RLM_MAX_DEPTH", undefined);
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	bodyStarted = performance.now();
});
afterEach(async ({ task }) => {
	const done = performance.now();
	try {
		while (cleanups.length) await cleanups.pop()!();
	} finally {
		vi.restoreAllMocks();
		console.info("rlm timing", task.name, {
			body: Math.round(done - bodyStarted),
			setup: Math.round(bodyStarted - setupStarted),
			cleanup: Math.round(performance.now() - done),
		});
	}
});

const settings = { retry: { enabled: false, provider: { maxRetries: 0 } }, cacheWarming: "off" } as const;
function setSettings(overrides: Record<string, unknown> = {}) {
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ ...settings, ...overrides }));
}

async function supervisor(real = false) {
	let running: Promise<void> | undefined;
	let ready = false;
	const stop = async () => {
		const pending = running;
		if (!pending) return;
		try {
			if (ready) await request({ type: "shutdown" });
		} finally {
			await pending;
			running = undefined;
			ready = false;
		}
	};
	cleanups.push(stop);
	async function start() {
		const listening = Promise.withResolvers<void>();
		running = supervise(
			() => {
				if (!real) throw new Error("Logic tests do not launch worker processes");
				return fork(new URL("../../dist/daemon/worker.js", import.meta.url), [], {
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					execArgv: [],
				});
			},
			() => {
				ready = true;
				listening.resolve();
			},
		);
		await Promise.race([listening.promise, running]);
	}
	await start();
	return { start, stop };
}

async function modelFixture(parent: Partial<typeof cutoffModel> = {}) {
	const faux = fauxProvider({
		provider,
		models: [
			{ id: "parent", ...parent },
			{ id: "child", reasoning: true },
		],
	});
	const runtime = await ModelRuntime.create({
		authPath: join(agent, "auth.json"),
		modelsPath: join(agent, "models.json"),
	});
	runtime.registerNativeProvider(faux.provider);
	return { faux, runtime };
}

function toolCell(code: string) {
	return fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
}
function output(session: AgentSession) {
	const last = session.messages.findLast((message) => message.role === "toolResult");
	const text = last?.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	expect(last?.isError, text).toBe(false);
	return text?.trim() ?? "";
}
function payload(text: string): unknown {
	return JSON.parse(
		text
			.split("\n")
			.findLast((line) => line.startsWith("RESULT="))
			?.slice(7) ?? text,
	);
}
const py = (code: string) =>
	`import json\nfrom dataclasses import asdict\ndef pack(value):\n    return json.dumps(value, default=str)\n${code}`;

async function host(
	options: {
		depth?: number;
		inherited?: number;
		settings?: Record<string, unknown>;
		beforeOpen?: (faux: ReturnType<typeof fauxProvider>) => void;
		allowCloseFailure?: boolean;
		mesh?: Parameters<typeof openHostedSession>[0]["mesh"];
	} = {},
) {
	setSettings(options.settings);
	await supervisor();
	const { faux, runtime } = await modelFixture(options.beforeOpen ? cutoffModel : {});
	options.beforeOpen?.(faux);
	const descriptor = { activeSessionId: randomUUID(), cwd: dir, sessionPath: join(dir, "lead.jsonl"), name: "lead" };
	const open = async (
		create?: { depth: number; maxDepth?: number },
		scheduleChildReopen?: Parameters<typeof openHostedSession>[0]["scheduleChildReopen"],
	) => {
		const hosted = await openHostedSession({
			descriptor,
			agentDir: agent,
			modelRuntime: runtime,
			...(create ? { mode: "create", ...create } : { mode: "reopen" }),
			selection: { model: faux.getModel() },
			scheduleChildReopen,
			mesh: options.mesh,
		});
		cleanups.push(() =>
			options.allowCloseFailure ? hosted.close("restart").catch(() => {}) : hosted.close("restart"),
		);
		return hosted;
	};
	const hosted = await open({ depth: options.depth ?? 0, maxDepth: options.inherited });
	async function cellIn(target: typeof hosted, code: string, ...responses: Parameters<typeof faux.setResponses>[0]) {
		faux.setResponses([
			toolCell(py(code)),
			...responses,
			...Array.from({ length: 8 }, () => fauxAssistantMessage("ack")),
		]);
		await target.session.prompt("execute cell");
		await target.inputController.waitForIdle();
		return output(target.session);
	}
	bodyStarted = performance.now();
	return { ...hosted, cell: cellIn.bind(null, hosted), cellIn, open, descriptor, runtime, faux };
}

it("lists current enrolled mesh peer addresses from Python without sending", async () => {
	const meshRoot = join(dir, "mesh");
	const mesh = { root: meshRoot, register: vi.fn(), close: vi.fn(), delete: vi.fn(), send: vi.fn() };
	const f = await host({ mesh });
	const enrolled = join(meshRoot, "enrollments");
	const directory = join(meshRoot, "directory");
	mkdirSync(enrolled, { recursive: true });
	mkdirSync(directory);
	const identity = `U${"A".repeat(55)}`;
	function peer(id: string, name: string, homeSocket: string, agrees = true) {
		const sessionFile = join(meshRoot, `${id}.fixture`);
		writeFileSync(sessionFile, "fixture", { mode: 0o600 });
		writeFileSync(
			join(enrolled, `${id}.json`),
			JSON.stringify({
				sessionId: id,
				sessionFile,
				identity: { id: identity, seed: "fixture" },
				lifecycleUid: "fixture",
				allowSubscribe: [],
			}),
			{ mode: 0o600 },
		);
		writeFileSync(
			join(directory, `${id}.json`),
			JSON.stringify({
				sessionId: id,
				name,
				homeSocket,
				principal: `local.${agrees ? identity : `U${"B".repeat(55)}`}`,
			}),
		);
		return { sessionId: id, sessionName: name, homeSocket };
	}
	const external = peer("agy", "agy", "external:agy");
	peer("agy-refused", "agy-refused", "external:agy");
	writeFileSync(join(meshRoot, "agy.fixture"), JSON.stringify({ kind: "external-agy", peer: "agy" }));
	writeFileSync(join(meshRoot, "agy-refused.fixture"), JSON.stringify({ kind: "external-agy", peer: "agy" }));
	const ordinary = peer("ordinary", "ordinary", "/fixture.sock");
	peer(f.session.sessionId, "self", "/fixture.sock");
	peer("stale", "stale", "/fixture.sock", false);
	const cell = "print(pack(await agent_message.list_mesh_peers()))";
	expect(payload(await f.cell(cell))).toEqual([external, ordinary]);
	rmSync(join(enrolled, "ordinary.json"));
	expect(payload(await f.cell(cell))).toEqual([external]);
	const replacement = peer("ordinary", "renamed", "/fixture.sock");
	expect(payload(await f.cell(cell))).toEqual([external, replacement]);
	expect(mesh.send).not.toHaveBeenCalled();
	expect(mesh.register).toHaveBeenCalledTimes(1);
	expect(mesh.delete).not.toHaveBeenCalled();
});

it("refuses Python mesh discovery without Cotal", async () => {
	const f = await host();
	expect(
		await f.cell(`
try:
    await agent_message.list_mesh_peers()
except RuntimeError as exc:
    print(str(exc))
else:
    raise AssertionError("native mesh discovery succeeded")
`),
	).toBe("Mesh peer discovery is not available in this session");
});

const childPrompt = "do work";
const startChild = `a = await rlm.spawn('${childPrompt}', name='worker-a')`;

// Parent and child share the faux stream, but neither owns the next response by position.
function isChildTurn(context: TranscriptContext): boolean {
	const input = context.messages.findLast((message) => message.role === "user")?.content;
	return typeof input === "string"
		? input === childPrompt
		: (input?.some((block) => block.type === "text" && block.text === childPrompt) ?? false);
}
describe("worker host requests through Python", () => {
	it("returns settled and targeted collect envelopes and sends terminal notices", async () => {
		const f = await host();
		const out = payload(
			await f.cell(
				`
${startChild}
b = await rlm.spawn('fail work', name='worker-b')
all_results = await rlm.collect(timeout_ms=1500)
selected = await rlm.collect(a)
by_name = await rlm.collect(['worker-b', 'worker-b'])
print('RESULT=' + pack([asdict(a), [asdict(r) for r in all_results], [asdict(r) for r in selected], [asdict(r) for r in by_name]]))`,
				fauxAssistantMessage("child answer"),
				fauxAssistantMessage([], { stopReason: "error", errorMessage: "child failed" }),
			),
		);
		expect(out).toEqual([
			expect.objectContaining({
				rlm_child_id: expect.stringMatching(/^sub-/),
				name: "worker-a",
				model: parentModel,
			}),
			[
				expect.objectContaining({
					session_name: "worker-a",
					status: "done",
					settled: true,
					answer_preview: "child answer",
					error: null,
				}),
				expect.objectContaining({
					session_name: "worker-b",
					status: "error",
					settled: true,
					error: "child failed",
				}),
			],
			[expect.objectContaining({ session_name: "worker-a", status: "done", settled: true })],
			[expect.objectContaining({ session_name: "worker-b", status: "error", settled: true })],
		]);
		const notices = f.session.messages.filter((m) => m.role === "custom");
		expect(notices).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					customType: "rlm_child_terminal_notice",
					content: expect.stringContaining("[child-exited: no-reply child:worker-a]"),
				}),
				expect.objectContaining({
					customType: "rlm_child_failure",
					content: expect.stringContaining("[child-failed child:worker-b]"),
				}),
			]),
		);
	});

	it("keeps a cancelled envelope by ID when a child name is reused", async () => {
		const f = await host();
		const out = payload(
			await f.cell(
				`
${startChild}
await rlm.collect(a, timeout_ms=1500)
removed = await rlm.delete_subagent(a)
by_name = (await rlm.collect('worker-a'))[0]
b = await rlm.spawn('replacement', name='worker-a')
by_old_id = (await rlm.collect(a))[0]
live = await rlm.list_subagents()
print('RESULT=' + pack([asdict(a), asdict(b), asdict(removed), asdict(by_name), asdict(by_old_id), [asdict(w) for w in live]]))`,
				fauxAssistantMessage("child answer"),
			),
		);
		expect(out).toEqual([
			expect.objectContaining({ name: "worker-a" }),
			expect.objectContaining({ name: "worker-a" }),
			expect.objectContaining({ session_name: "worker-a" }),
			expect.objectContaining({ status: "cancelled", settled: true, error: "Deleted by parent orchestrator" }),
			expect.objectContaining({ status: "cancelled", settled: true, error: "Deleted by parent orchestrator" }),
			[expect.objectContaining({ session_name: "worker-a" })],
		]);
		const [a, b, removed, first, old, live] = out as { rlm_child_id: string }[];
		expect(a.rlm_child_id).not.toBe(b.rlm_child_id);
		expect(removed.rlm_child_id).toBe(a.rlm_child_id);
		expect(first).toEqual(old);
		expect(live).toEqual([expect.objectContaining({ rlm_child_id: b.rlm_child_id })]);
	});

	it("collect returns a non-blocking snapshot and exposes a child's throttled progress", async () => {
		const f = await host();
		const released = Promise.withResolvers<void>();
		const noted = Promise.withResolvers<void>();
		let progressStarted = false;
		const respond = async (context: TranscriptContext) => {
			if (!isChildTurn(context)) return fauxAssistantMessage("parent ack");
			if (!progressStarted) {
				progressStarted = true;
				return toolCell(
					`p = await rlm.progress_note('  inspecting  ')\nq = await rlm.progress_note('too soon')\nassert p.accepted and not q.accepted and q.retry_after_ms > 0`,
				);
			}
			noted.resolve();
			await released.promise;
			return fauxAssistantMessage("child answer");
		};
		const checked = f.cell(
			`
${startChild}
initial = (await rlm.collect(a))[0]
print('RESULT=' + pack(asdict(initial)))`,
			respond,
			respond,
			respond,
		);
		try {
			expect(payload(await checked)).toMatchObject({
				status: expect.stringMatching(/queued|running/),
				settled: false,
			});
			await noted.promise;
			expect(
				payload(await f.cell("print('RESULT=' + pack([asdict(r) for r in await rlm.list_subagents()]))")),
			).toEqual([
				expect.objectContaining({ session_name: "worker-a", status: "running", progress_note: "inspecting" }),
			]);
		} finally {
			released.resolve();
		}
	});

	const reportToParent = `r = await agent_message.send("report", receiver_role="parent")\nprint("RESULT=" + pack(r["deliveryStatus"]))`;
	function replyingChild(last = fauxAssistantMessage("child answer")) {
		let turn = 0;
		return async (context: TranscriptContext) => {
			if (!isChildTurn(context)) return fauxAssistantMessage("parent ack");
			return turn++ ? last : toolCell(py(reportToParent));
		};
	}
	const settleAndList = `
${startChild}
done = (await rlm.collect(a, timeout_ms=2147483647))[0]
print('RESULT=' + pack([done.status, done.replied_since_task, [w.replied_since_task for w in await rlm.list_subagents()]]))`;
	const reports = (session: AgentSession) =>
		session.messages.filter((m) => m.role === "custom" && m.customType === "agent_message");

	it.each([
		["done", fauxAssistantMessage("child answer"), []],
		[
			"error",
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "child failed" }),
			[expect.objectContaining({ customType: "rlm_child_failure" })],
		],
	] as const)("#874 marks a child that replied to its parent and ended as %s", async (status, last, notices) => {
		const f = await host();
		const respond = replyingChild(last);
		expect(payload(await f.cell(settleAndList, respond, respond, respond, respond))).toEqual([status, true, [true]]);
		expect(reports(f.session)).toHaveLength(1);
		expect(f.session.messages.filter((m) => m.role === "custom" && m.customType.startsWith("rlm_child"))).toEqual(
			notices,
		);
	});

	it("#874 keeps a confirmed reply and reports the failure when its mark cannot be saved", async () => {
		const f = await host();
		const write = childStorage.writeChildLedger;
		vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
			if (records.some((record) => "replied" in record)) throw new Error("disk full");
			write(lease, records);
		});
		const logged = vi.spyOn(console, "error");
		const respond = replyingChild();
		expect(payload(await f.cell(settleAndList, respond, respond, respond, respond))).toEqual([
			"done",
			false,
			[false],
		]);
		const [child] = readChildLedger(f.descriptor.sessionPath);
		expect(diskResult(childSessionPath(f.descriptor.sessionPath, child.id))).toBe("queued");
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("reply mark was not saved: disk full"));
		expect(reports(f.session)).toHaveLength(1);
		expect(terminalNotices(f.session)).toEqual([expect.stringContaining("[child-exited: no-reply child:worker-a]")]);
	});

	it("#874 keeps the reply mark when the parent reopens before the child settles", async () => {
		const f = await host({ allowCloseFailure: true });
		const write = childStorage.writeChildLedger;
		const lost = Promise.withResolvers<void>();
		const crash = vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
			if (records.some((record) => record.status === "done")) {
				// Model a parent that exits before it can save the settled run.
				lost.resolve();
				throw new Error("parent exited");
			}
			write(lease, records);
		});
		const respond = replyingChild();
		await f.cell(startChild, respond, respond, respond, respond);
		await lost.promise;
		await f.inputController.waitForIdle();
		await expect(f.close("restart")).rejects.toThrow("parent exited");
		crash.mockRestore();
		expect(readChildLedger(f.descriptor.sessionPath)).toMatchObject([{ status: "running" }]);
		const reopened = await f.open();
		expect(payload(await f.cellIn(reopened, settleAndList.replace(startChild, "a = 'worker-a'")))).toEqual([
			"done",
			true,
			[true],
		]);
		expect(terminalNotices(reopened.session)).toEqual([]);
	});

	// Holds the child's extension bind until a run that starts there has sent its report.
	function reportWhileOpening(afterReport?: () => Promise<void>) {
		const reported = Promise.withResolvers<string>();
		const bind = AgentSession.prototype.bindExtensions;
		vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementation(async function (
			this: AgentSession,
			...args
		) {
			if (this.sessionName === "worker-a") {
				await this.sendCustomMessage(
					{ customType: "startup", content: "report while opening", display: false },
					{ triggerTurn: true },
				);
				await reported.promise;
				await this.waitForIdle();
				await afterReport?.();
			}
			return bind.apply(this, args);
		});
		const respond = async (context: TranscriptContext) => {
			const last = context.messages.at(-1);
			if (last?.role === "user" && JSON.stringify(last.content).includes("report while opening"))
				return toolCell(py(reportToParent));
			// The request that carries the send's result follows the saved mark. A failed send has one too.
			if (last?.role === "toolResult") reported.resolve(JSON.stringify(last.content));
			return fauxAssistantMessage(isChildTurn(context) ? "child answer" : "ack");
		};
		return { reported: reported.promise, responses: Array.from({ length: 6 }, () => respond) };
	}
	// Resolves when the parent saves a child's run with one of these results.
	function childDone(results = ["done"]) {
		const done = Promise.withResolvers<void>();
		const write = childStorage.writeChildLedger;
		vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
			write(lease, records);
			if (records.some((record) => results.includes(record.status))) done.resolve();
		});
		return done.promise;
	}
	const collectReply =
		"r = (await rlm.collect('worker-a'))[0]\nprint('RESULT=' + pack([r.status, r.replied_since_task]))";

	it("#874 keeps a reply mark that is saved while the child is still opening", async () => {
		const f = await host();
		const { reported, responses } = reportWhileOpening();
		const listed = await f.cell(settleAndList, ...responses);
		expect(await reported).toContain("queued");
		expect(payload(listed)).toEqual(["done", true, [true]]);
		expect(terminalNotices(f.session)).toEqual([]);
	});

	it("#874 does not mark a startup report from a reopened child whose first task already ended", async () => {
		const f = await host({ allowCloseFailure: true });
		const write = childStorage.writeChildLedger;
		const lost = Promise.withResolvers<void>();
		const fault = vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
			if (records.some((record) => record.status === "done")) {
				lost.resolve();
				throw new Error("disk full");
			}
			write(lease, records);
		});
		await f.cell(startChild, ...laterReport().responses);
		await lost.promise;
		await f.inputController.waitForIdle();
		await expect(f.close("restart")).rejects.toThrow("disk full");
		fault.mockRestore();
		const done = childDone();
		const { responses } = reportWhileOpening();
		f.faux.setResponses(responses);
		const reopened = await f.open();
		await done;
		await reopened.inputController.waitForIdle();
		expect(reports(reopened.session)).toHaveLength(1);
		expect(terminalNotices(reopened.session)).toEqual([
			expect.stringContaining("[child-exited: no-reply child:worker-a]"),
		]);
		expect(payload(await f.cellIn(reopened, collectReply))).toEqual(["done", false]);
	});

	// Holds the preparation of the child's first `text` prompt until the parent's restart drains it.
	function holdPrompt(text: string) {
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const bind = DaemonInput.prototype.bind;
		let held: DaemonInput | undefined;
		const gate = vi.spyOn(DaemonInput.prototype, "bind").mockImplementation(function (this: DaemonInput, port) {
			bind.call(this, {
				...port,
				run: async (inputs, valid) => {
					if (!held && inputs.some((input) => input.type === "user" && input.text === text)) {
						held = this;
						preparing.resolve();
						await release.promise;
					}
					return port.run(inputs, valid);
				},
			});
		});
		const wait = DaemonInput.prototype.waitForIdle;
		const drain = vi.spyOn(DaemonInput.prototype, "waitForIdle").mockImplementation(function (this: DaemonInput) {
			if (this === held) release.resolve();
			return wait.call(this);
		});
		async function restart(f: Awaited<ReturnType<typeof host>>) {
			try {
				await f.close("restart");
			} finally {
				release.resolve();
				drain.mockRestore();
				gate.mockRestore();
			}
		}
		return { preparing: preparing.promise, restart };
	}

	it("#874 waits for the held spawn prompt, not an extension's prompt held ahead of it", async () => {
		const f = await host();
		const held = holdPrompt("startup task");
		const bind = AgentSession.prototype.bindExtensions;
		const startup = vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementation(async function (
			this: AgentSession,
			...args
		) {
			if (this.sessionName === "worker-a") {
				void this.sendUserMessage("startup task").catch(() => {});
				await held.preparing;
			}
			return bind.apply(this, args);
		});
		const queued = Promise.withResolvers<void>();
		const admit = DaemonInput.prototype.admit;
		const admitted = vi.spyOn(DaemonInput.prototype, "admit").mockImplementation(function (this: DaemonInput, input) {
			const ticket = admit.call(this, input);
			if (input.type === "user" && input.text === childPrompt) queued.resolve();
			return ticket;
		});
		await f.cell(startChild);
		await queued.promise;
		await held.restart(f);
		startup.mockRestore();
		admitted.mockRestore();
		const [child] = readChildLedger(f.descriptor.sessionPath);
		const path = childSessionPath(f.descriptor.sessionPath, child.id);
		expect(JSON.parse(readFileSync(`${path}.held-inputs.json`, "utf8"))).toMatchObject([
			{ input: { text: "startup task", source: "extension", behavior: "prompt" } },
			{ input: { text: childPrompt, source: "rpc", behavior: "prompt" } },
		]);
		const done = childDone();
		// The extension's turn is not the child's task, so it gets the quiet answer.
		const respond = replyingChild();
		f.faux.setResponses(Array.from({ length: 6 }, () => respond));
		const reopened = await f.open();
		await done;
		await reopened.inputController.waitForIdle();
		expect(terminalNotices(reopened.session)).toEqual([]);
		expect(reports(reopened.session)).toHaveLength(1);
		expect(payload(await f.cellIn(reopened, collectReply))).toEqual(["done", true]);
	});

	it.each(["file", "symlink"])(
		"#874 marks a startup report while the first prompt is held: %s",
		async (transcript) => {
			const f = await host();
			const held = holdPrompt(childPrompt);
			await f.cell(startChild);
			await held.preparing;
			await held.restart(f);
			if (transcript === "symlink") {
				// The child reads its held input beside the real transcript.
				const [child] = readChildLedger(f.descriptor.sessionPath);
				const path = childSessionPath(f.descriptor.sessionPath, child.id);
				const target = join(dir, `${child.id}.jsonl`);
				for (const suffix of ["", ".held-inputs.json"]) renameSync(`${path}${suffix}`, `${target}${suffix}`);
				symlinkSync(target, path);
			}
			const done = childDone();
			const { reported, responses } = reportWhileOpening();
			f.faux.setResponses(responses);
			const reopened = await f.open();
			await done;
			await reopened.inputController.waitForIdle();
			expect(await reported).toContain('RESULT=\\"delivered\\"');
			expect(reports(reopened.session)).toHaveLength(1);
			expect(terminalNotices(reopened.session)).toEqual([]);
			expect(payload(await f.cellIn(reopened, collectReply))).toEqual(["done", true]);
		},
	);

	it.each(["succeeds", "fails"])(
		"#874 keeps a startup report when a second restart begins during a reopen that %s",
		async (outcome) => {
			const f = await host();
			const held = holdPrompt(childPrompt);
			await f.cell(startChild);
			await held.preparing;
			await held.restart(f);
			const [child] = readChildLedger(f.descriptor.sessionPath);
			const childPath = childSessionPath(f.descriptor.sessionPath, child.id);
			const paused = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { reported, responses } = reportWhileOpening(async () => {
				paused.resolve();
				await release.promise;
			});
			const recover = DaemonInput.prototype.recover;
			let failed = false;
			const failing = vi.spyOn(DaemonInput.prototype, "recover").mockImplementation(function (
				this: DaemonInput,
				lease,
			) {
				if (outcome === "fails" && lease.sessionPath === childPath) {
					failed = true;
					throw new Error("open failed");
				}
				return recover.call(this, lease);
			});
			f.faux.setResponses(responses);
			// Cleanups run in reverse: release after the open, so it runs before the host closes and waits for the child.
			const reopened = await f.open().finally(() => cleanups.push(release.resolve));
			await paused.promise;
			// The send is confirmed to the child before the second restart begins.
			expect(await reported).toContain('RESULT=\\"delivered\\"');
			const closeStarted = Promise.withResolvers<void>();
			const close = RlmHost.prototype.close;
			const observe = vi.spyOn(RlmHost.prototype, "close").mockImplementation(function (this: RlmHost, reason) {
				const closing = close.call(this, reason);
				closeStarted.resolve();
				return closing;
			});
			const closed = reopened.close("restart");
			await closeStarted.promise;
			release.resolve();
			await closed;
			observe.mockRestore();
			failing.mockRestore();
			expect(failed).toBe(outcome === "fails");
			vi.mocked(AgentSession.prototype.bindExtensions).mockRestore();
			// The scenario holds only if the first prompt still waits for the next reopen.
			expect(readFileSync(`${childPath}.held-inputs.json`, "utf8")).toContain(childPrompt);
			const [afterClose] = readChildLedger(f.descriptor.sessionPath);
			const done = childDone();
			f.faux.setResponses(
				Array.from(
					{ length: 6 },
					() => (context: TranscriptContext) =>
						fauxAssistantMessage(isChildTurn(context) ? "child answer" : "ack"),
				),
			);
			const last = await f.open();
			await done;
			await last.inputController.waitForIdle();
			const collected = payload(await f.cellIn(last, collectReply));
			expect(reports(last.session)).toHaveLength(1);
			expect({ saved: afterClose.replied, collected, notices: terminalNotices(last.session) }).toEqual({
				saved: true,
				collected: ["done", true],
				notices: [],
			});
		},
	);

	it("#874 saves the mark and keeps the failure notice when a reopen fails after the send", async () => {
		const f = await host();
		const held = holdPrompt(childPrompt);
		await f.cell(startChild);
		await held.preparing;
		await held.restart(f);
		const [child] = readChildLedger(f.descriptor.sessionPath);
		const childPath = childSessionPath(f.descriptor.sessionPath, child.id);
		const recover = DaemonInput.prototype.recover;
		vi.spyOn(DaemonInput.prototype, "recover").mockImplementation(function (this: DaemonInput, lease) {
			if (lease.sessionPath === childPath) throw new Error("open failed");
			return recover.call(this, lease);
		});
		const failed = childDone(["error"]);
		const { reported, responses } = reportWhileOpening();
		f.faux.setResponses(responses);
		const reopened = await f.open();
		await failed;
		await reopened.inputController.waitForIdle();
		expect(await reported).toContain('RESULT=\\"delivered\\"');
		expect(readChildLedger(f.descriptor.sessionPath)).toMatchObject([{ status: "error", replied: true }]);
		expect(
			reopened.session.messages.filter((m) => m.role === "custom" && m.customType === "rlm_child_failure"),
		).toMatchObject([{ content: "[child-failed child:worker-a]\n\nopen failed" }]);
		expect(payload(await f.cellIn(reopened, collectReply))).toEqual(["error", true]);
	});

	const heldRow = (text: string, source: string, behavior: string) =>
		JSON.stringify([{ kind: "local", id: randomUUID(), input: { type: "user", text, source, behavior } }]);

	it.each([
		["is missing", undefined],
		["is invalid", "not json"],
		["holds only an extension prompt", heldRow("startup task", "extension", "prompt")],
		["holds only a steer", heldRow("go on", "rpc", "steer")],
	])("#874 does not mark a startup report when the held input file %s", async (_, rows) => {
		const f = await host();
		const held = holdPrompt(childPrompt);
		await f.cell(startChild);
		await held.preparing;
		await held.restart(f);
		const [child] = readChildLedger(f.descriptor.sessionPath);
		const heldFile = `${childSessionPath(f.descriptor.sessionPath, child.id)}.held-inputs.json`;
		if (rows === undefined) rmSync(heldFile);
		else writeFileSync(heldFile, rows);
		let beforeRecovery: string | undefined;
		const settled = childDone(["done", "error"]);
		// The parent has read the file by now; the child's own recovery has not.
		const { reported, responses } = reportWhileOpening(async () => {
			beforeRecovery = existsSync(heldFile) ? readFileSync(heldFile, "utf8") : undefined;
		});
		f.faux.setResponses(responses);
		const reopened = await f.open();
		await settled;
		await reopened.inputController.waitForIdle();
		expect(await reported).toContain('RESULT=\\"delivered\\"');
		expect(beforeRecovery).toBe(rows);
		expect(readChildLedger(f.descriptor.sessionPath)[0]).not.toHaveProperty("replied");
		expect(payload(await f.cellIn(reopened, collectReply))).toEqual([expect.any(String), false]);
	});

	it("#874 does not mark a startup report for a child whose first task was interrupted", async () => {
		const f = await host();
		const running = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanups.push(release.resolve);
		const respond = async (context: TranscriptContext) => {
			if (!isChildTurn(context)) return fauxAssistantMessage("parent ack");
			running.resolve();
			await release.promise;
			return toolCell(py("print('more work')"));
		};
		await f.cell(startChild, respond, respond);
		await running.promise;
		const close = RlmHost.prototype.close;
		const observe = vi.spyOn(RlmHost.prototype, "close").mockImplementation(function (this: RlmHost, reason) {
			const closed = close.call(this, reason);
			release.resolve();
			return closed;
		});
		await f.close("restart");
		observe.mockRestore();
		const [child] = readChildLedger(f.descriptor.sessionPath);
		expect(child.status).toBe("running");
		const heldFile = `${childSessionPath(f.descriptor.sessionPath, child.id)}.held-inputs.json`;
		if (existsSync(heldFile)) expect(readFileSync(heldFile, "utf8")).not.toContain(childPrompt);
		const settled = childDone(["done", "error"]);
		const { reported, responses } = reportWhileOpening();
		f.faux.setResponses(responses);
		const reopened = await f.open();
		await settled;
		await reopened.inputController.waitForIdle();
		expect(await reported).toContain('RESULT=\\"delivered\\"');
		expect(readChildLedger(f.descriptor.sessionPath)[0]).not.toHaveProperty("replied");
		expect(payload(await f.cellIn(reopened, collectReply))).toEqual([expect.any(String), false]);
	});

	it("#874 marks a reply from a first prompt that was held and recovered after a restart", async () => {
		const f = await host();
		const held = holdPrompt(childPrompt);
		await f.cell(startChild);
		await held.preparing;
		await held.restart(f);
		const done = childDone();
		const respond = replyingChild();
		f.faux.setResponses(Array.from({ length: 6 }, () => respond));
		const reopened = await f.open();
		await done;
		await reopened.inputController.waitForIdle();
		expect(reports(reopened.session)).toHaveLength(1);
		expect(terminalNotices(reopened.session)).toEqual([]);
		expect(payload(await f.cellIn(reopened, collectReply))).toEqual(["done", true]);
	});

	it("#874 lists a settled child's reply mark before its runtime reopens", async () => {
		const f = await host();
		const respond = replyingChild();
		await f.cell(settleAndList, respond, respond, respond, respond);
		await f.close("restart");
		const release = Promise.withResolvers<void>();
		const reopened = await f.open(undefined, (open) => release.promise.then(open));
		try {
			const listed = await f.cellIn(
				reopened,
				"print('RESULT=' + pack([[w.active_session_id, w.replied_since_task] for w in await rlm.list_subagents()]))",
			);
			expect(payload(listed)).toEqual([[null, true]]);
		} finally {
			release.resolve();
		}
	});

	// The child finishes its first task quietly and reports only when asked again.
	function laterReport() {
		const reported = Promise.withResolvers<void>();
		const respond = async (context: TranscriptContext) => {
			const last = context.messages.at(-1);
			const text = JSON.stringify(last?.content);
			if (last?.role === "user" && text.includes("report again")) return toolCell(py(reportToParent));
			if (isChildTurn(context)) return fauxAssistantMessage("child answer");
			if (last?.role === "toolResult" && text.includes("RESULT=")) reported.resolve();
			return fauxAssistantMessage("ack");
		};
		return { reported: reported.promise, responses: Array.from({ length: 8 }, () => respond) };
	}
	const askAgain = 'await agent_message.send("report again", receiver_role="child", receiver_name="worker-a")';

	it("#874 does not mark a reply that a child sends for a later task", async () => {
		const f = await host();
		const { reported, responses } = laterReport();
		await f.cell(`${startChild}\nawait rlm.collect(a, timeout_ms=2147483647)`, ...responses);
		const before = readChildLedger(f.descriptor.sessionPath);
		await f.cell(askAgain, ...responses);
		await reported;
		await f.inputController.waitForIdle();
		expect(reports(f.session)).toHaveLength(1);
		expect(readChildLedger(f.descriptor.sessionPath)).toEqual(before);
		expect(before[0]).not.toHaveProperty("replied");
	});

	it("#874 does not mark a later reply after the first run's result could not be saved", async () => {
		const f = await host({ allowCloseFailure: true });
		const write = childStorage.writeChildLedger;
		const lost = Promise.withResolvers<void>();
		const fault = vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
			if (records.some((record) => record.status === "done")) {
				lost.resolve();
				throw new Error("disk full");
			}
			write(lease, records);
		});
		const { reported, responses } = laterReport();
		await f.cell(startChild, ...responses);
		await lost.promise;
		await f.inputController.waitForIdle();
		fault.mockRestore();
		await f.cell(askAgain, ...responses);
		await reported;
		await f.inputController.waitForIdle();
		expect(reports(f.session)).toHaveLength(1);
		const listed = await f.cell(
			"print('RESULT=' + pack([w.replied_since_task for w in await rlm.list_subagents()]))",
		);
		expect(payload(listed)).toEqual([false]);
	});

	it("rejects malformed inputs on the kernel wire and an unknown collect selector", async () => {
		const f = await host();
		const out = payload(
			await f.cell(`
checks = [
    rlm.host_request('rlm.collect', {'targets':'worker'}),
    rlm.host_request('rlm.collect', {'targets':[' ']}),
    *[rlm.host_request('rlm.collect', {'timeout_ms': x}) for x in [-1, 'soon', 2147483648]],
    rlm.collect('no-such-child'),
    rlm.host_request('rlm.run', {'prompt': 2}),
    rlm.host_request('rlm.run', {'prompt':'x', 'kwargs':{'other':True}}),
    rlm.host_request('rlm.find_models', {'query':'x', 'limit':21}),
    rlm.host_request('rlm.progress.note', {'message':'z' * 513}),
    rlm.host_request('rlm.delete_subagent', {'target':' '}),
]
errors = []
for check in checks:
    try:
        await check
    except RuntimeError as e:
        errors.append(str(e))
print('RESULT=' + pack(errors))`),
		);
		expect(out).toEqual([
			expect.stringContaining("targets must be an array"),
			expect.stringContaining("targets must be non-empty strings"),
			...Array.from({ length: 3 }, () =>
				expect.stringContaining("timeout_ms must be a non-negative integer up to 2147483647"),
			),
			expect.stringContaining('No direct RLM child matches "no-such-child"'),
			expect.stringContaining("rlm.spawn prompt must be a string"),
			expect.stringContaining("Unsupported rlm.spawn kwargs: other"),
			expect.stringContaining("rlm.find_models limit must be an integer from 1 to 20"),
			expect.stringContaining("rlm.progress.note message must be at most 512 characters"),
			expect.stringContaining("rlm.delete_subagent target must be a non-empty string"),
		]);
		expect(globSync("lead.jsonl.rlm/**/*.jsonl", { cwd: dir })).toEqual([]);
	});

	it("reserves a trimmed name and refuses same-name or reserved children before admission", async () => {
		const f = await host();
		const out = payload(
			await f.cell(`
import asyncio
async def attempt(name):
    try:
        return (await rlm.spawn('do work', name=name)).name
    except RuntimeError as e:
        return str(e)
a, b = await asyncio.gather(attempt(' api-reviewer '), attempt('api-reviewer'))
print('RESULT=' + pack([a, b, await attempt('   '), await attempt('all')]))`),
		);
		expect(out).toEqual([
			"api-reviewer",
			expect.stringContaining('Agent name "api-reviewer" is unavailable'),
			expect.stringContaining("rlm.spawn name must not be empty"),
			expect.stringContaining("Broadcast agent messaging is not supported"),
		]);
	});

	it.each([
		{ label: "configured", setting: childModel, explicit: undefined, expected: childModel },
		{ label: "explicit", setting: childModel, explicit: parentModel, expected: parentModel },
		{ label: "unavailable", setting: `${provider}/missing`, explicit: undefined, expected: undefined },
		{ label: "expired", setting: parentModel, explicit: undefined, expected: undefined },
		{ label: "inherited", setting: undefined, explicit: undefined, expected: parentModel },
		{ label: "malformed", setting: 42, explicit: undefined, expected: parentModel },
	])("resolves the $label model before the child runs", async ({ label, setting, explicit, expected }) => {
		const f = await host({ settings: { subagentDefaultModel: setting } });
		if (label === "expired") {
			const status = f.runtime.getProviderAuthStatus.bind(f.runtime);
			vi.spyOn(f.runtime, "getProviderAuthStatus").mockImplementation((id) =>
				id === provider ? { configured: false, source: "stored" } : status(id),
			);
		}
		const out = payload(
			await f.cell(
				`
models = await rlm.find_models('child', 1)
try:
    child = await rlm.spawn('work', name='worker', model=${explicit ? JSON.stringify(explicit) : "None"})
    model = child.model
    result = (await rlm.collect(child, timeout_ms=1500))[0].answer_preview
except RuntimeError as e:
    model = str(e)
    result = None
print('RESULT=' + pack([[asdict(m) for m in models], model, result]))`,
				(_ctx, _options, _state, model) => fauxAssistantMessage(model.id),
			),
		);
		expect(out).toEqual([
			label === "expired" ? [] : [expect.objectContaining({ provider, id: "child", selector: childModel })],
			expected ?? expect.stringContaining(`Requested subagent model "${setting}" is unavailable`),
			expected ? expected.split("/")[1] : null,
		]);
		if (!expected) expect(globSync("lead.jsonl.rlm/**/*.jsonl", { cwd: dir })).toEqual([]);
	});
});

it.each([
	["child ID", "r.rlm_child_id"],
	["transcript ID", "r.session_id"],
	["active session ID", "r.active_session_id"],
	["session name", "r.session_name"],
])("collects and deletes a resident child by %s", async (_label, target) => {
	const f = await host();
	const result = payload(
		await f.cell(
			`
${startChild}
await rlm.collect(timeout_ms=1500)
r = (await rlm.list_subagents())[0]
selected = (await rlm.collect(${target}))[0]
removed = await rlm.delete_subagent(${target})
print('RESULT=' + pack([asdict(r), asdict(selected), asdict(removed)]))`,
			fauxAssistantMessage("alias answer"),
		),
	);
	const [roster, collected, removed] = result as {
		rlm_child_id: string;
		session_id: string;
		active_session_id: string;
	}[];
	expect(roster).toMatchObject({
		session_name: "worker-a",
		status: "completed",
		label: "do work",
		last_activity_at: expect.any(Number),
		duration_ms: expect.any(Number),
		replied_since_task: false,
		answer_preview: "alias answer",
	});
	expect(roster.rlm_child_id).not.toBe(roster.session_id);
	expect(roster.active_session_id).toBe(roster.session_id);
	expect(collected).toMatchObject({ rlm_child_id: roster.rlm_child_id, status: "done" });
	expect(removed).toEqual(roster);
});

describe("recursion depth", () => {
	it("writes nested spawn depth before the grandchild starts and refuses its next spawn", async () => {
		const f = await host({ settings: { rlmMaxDepth: 2 } });
		let firstHeader: unknown;
		const result = payload(
			await f.cell(
				`
${startChild}
results = await rlm.collect(a, timeout_ms=1500)
print('RESULT=' + pack([asdict(r) for r in results]))`,
				toolCell(
					`g = await rlm.spawn('grandchild', name='grandchild')\nprint((await rlm.collect(g, timeout_ms=1200))[0].answer_preview)`,
				),
				() => {
					const path = globSync("lead.jsonl.rlm/*/*.jsonl.rlm/*/*.jsonl", { cwd: dir })[0];
					firstHeader = SessionManager.open(join(dir, path)).getHeader();
					return toolCell(depthProbe);
				},
				(ctx) => {
					const last = ctx.messages.at(-1);
					const text =
						last?.role === "toolResult"
							? last.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
							: "missing tool result";
					return fauxAssistantMessage(text);
				},
				(ctx) => {
					const last = ctx.messages.findLast((m) => m.role === "toolResult");
					const text = last?.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
					return fauxAssistantMessage(text ?? "missing tool result");
				},
			),
		);
		expect(firstHeader).toMatchObject({
			rlmDepth: 2,
			rlmMaxDepth: 2,
			parentSession: expect.stringContaining(".jsonl.rlm/"),
		});
		expect(result).toEqual([
			expect.objectContaining({
				status: "done",
				answer_preview: expect.stringContaining("depth=2, rlmMaxDepth=2"),
			}),
		]);
		expect(globSync("lead.jsonl.rlm/*/*.jsonl.rlm/*/*.jsonl.rlm", { cwd: dir })).toEqual([]);
	});
	it.each([
		{ source: "persisted", depth: 1, inherited: 4, configured: 3, env: "2", limit: 1 },
		{ source: "inherited", depth: 1, inherited: 1, configured: 3, env: "2", limit: 1 },
		{ source: "settings", depth: 0, inherited: undefined, configured: 0, env: "4", limit: 0 },
		{ source: "default", depth: 2, inherited: undefined, configured: undefined, env: "0", limit: 2 },
	])(
		"refuses at the $source maximum without creating a child",
		async ({ source, depth, inherited, configured, env, limit }) => {
			vi.stubEnv("RLM_MAX_DEPTH", env);
			const f = await host({ depth, inherited, settings: { rlmMaxDepth: configured } });
			if (source === "persisted") {
				f.session.sessionManager.appendCustomEntry("rlm_max_depth_state", { maxDepth: limit });
				await f.close("restart");
				const reopened = await f.open();
				f.faux.setResponses([toolCell(depthProbe), fauxAssistantMessage("ack")]);
				await reopened.session.prompt("execute depth check");
				expect(output(reopened.session)).toContain(`depth=${depth}, rlmMaxDepth=${limit}`);
			} else {
				expect(await f.cell(depthProbe)).toContain(`depth=${depth}, rlmMaxDepth=${limit}`);
			}
			expect(existsSync(`${f.descriptor.sessionPath}.rlm-children.json`)).toBe(false);
			expect(existsSync(`${f.descriptor.sessionPath}.rlm`)).toBe(false);
		},
	);

	it("writes depth and parent into the header before the first child turn and preserves them across reopen", async () => {
		const f = await host({ settings: { rlmMaxDepth: 0 } });
		f.session.sessionManager.appendCustomEntry("rlm_max_depth_state", { maxDepth: 2 });
		let duringFirstTurn: unknown;
		const out = payload(
			await f.cell(
				`
${startChild}
await rlm.collect(a, timeout_ms=1500)
print('RESULT=' + pack(asdict(a)))`,
				() => {
					const files = globSync("lead.jsonl.rlm/**/*.jsonl", { cwd: dir });
					duringFirstTurn = SessionManager.open(join(dir, files[0])).getHeader();
					return fauxAssistantMessage("child answer");
				},
			),
		);
		const { session_dir, rlm_child_id } = out as { session_dir: string; rlm_child_id: string };
		const path = join(session_dir, `${rlm_child_id}.jsonl`);
		expect(f.session.sessionManager.getHeader()).toHaveProperty("rlmDepth", 0);
		expect(duringFirstTurn).toMatchObject({ rlmDepth: 1, parentSession: f.descriptor.sessionPath, rlmMaxDepth: 2 });
		await f.close("restart");
		const childBound = Promise.withResolvers<void>();
		const bind = AgentSession.prototype.bindExtensions;
		const listener = vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementation(async function (
			this: AgentSession,
			...args
		) {
			await bind.apply(this, args);
			if (this.sessionManager.getSessionFile() === path) childBound.resolve();
		});
		try {
			await f.open();
			await childBound.promise;
		} finally {
			listener.mockRestore();
		}
		expect(SessionManager.open(path).getHeader()).toEqual(duringFirstTurn);
		expect(existsSync(`${path}.lock`)).toBe(true);
	});
});

const depthProbe = `
try:
    ${startChild}
except RuntimeError as e:
    print(e)`;

it("keeps the non-daemon Python tool and marks the session as a root", async () => {
	const { faux, runtime } = await modelFixture();
	const manager = SessionManager.create(dir, join(dir, "inline"));
	setSettings();
	const { resourceLoader, settingsManager } = await loadWorkerResources(dir, agent);
	const options = { cwd: dir, agentDir: agent, modelRuntime: runtime, resourceLoader, settingsManager };
	const { session } = await createAgentSession({ ...options, sessionManager: manager, model: faux.getModel() });
	const inline = new AgentSessionRuntime(session, { ...options, diagnostics: [] }, async () => {
		throw new Error("No replacement in fixture");
	});
	cleanups.push(() => inline.dispose());
	await inline.session.bindExtensions({});
	faux.setResponses([
		toolCell(`
print('ordinary Python', 6 * 7)
${depthProbe}`),
		fauxAssistantMessage("done"),
	]);
	await inline.session.prompt("run inline");
	expect(output(inline.session)).toContain("ordinary Python 42");
	expect(output(inline.session)).toContain("rlm.run");
	expect(manager.getHeader()).toMatchObject({ rlmDepth: 0 });
});

const seed = py(`
a = await rlm.spawn('ok child', name='delete-me')
b = await rlm.spawn('failed child', name='retain-me')
await rlm.collect(timeout_ms=1500)
f = asdict((await rlm.collect(b))[0])
await rlm.delete_subagent(a)
d = asdict((await rlm.collect(a))[0])
print('RESULT=' + pack([f, d]))`);
const recover = py(`
results = await rlm.collect([b, a])
print('RESULT=' + pack([asdict(r) for r in results]))`);
const createRoot = py(`
try:
    await rlm.spawn('not a second lead', name='LEAD')
except RuntimeError as e:
    refusal = str(e)
r = await rlm.create_session('independent work', name='researcher', model='local/echo', thinking='high', cwd='other')
print('RESULT=' + pack([refusal, asdict(r)]))`);

async function localModel() {
	const calls: string[] = [];
	const held = Promise.withResolvers<void>();
	const codeByPrompt = new Map([
		[
			"start overlap",
			py(`a = await rlm.spawn('hold child', name='delete,: running')\nprint('RESULT=' + pack(asdict(a)))`),
		],
		[
			"delete overlap",
			py(`await rlm.delete_subagent(a)\nprint('RESULT=' + pack(asdict((await rlm.collect(a))[0])))`),
		],
		["recover overlap", py(`print('RESULT=' + pack(asdict((await rlm.collect(a))[0])))`)],
		["seed family", seed],
		["recover family", recover],
		["create separate root", createRoot],
	]);
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const part of req) raw += part;
		const last = JSON.parse(raw).messages.at(-1);
		const text = typeof last.content === "string" ? last.content : last.content?.[0]?.text;
		if (typeof text === "string") calls.push(text);
		if (text === "hold child") {
			held.resolve();
			return;
		}
		if (text === "failed child") {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "faux child failure" } }));
			return;
		}
		const code = last.role === "user" ? codeByPrompt.get(text) : undefined;
		const delta = code
			? {
					tool_calls: [
						{
							index: 0,
							id: "call_kernel",
							type: "function",
							function: { name: "ipython", arguments: JSON.stringify({ code }) },
						},
					],
				}
			: { content: "faux answer" };
		res.setHeader("content-type", "text/event-stream");
		res.end(
			`data: ${JSON.stringify({ id: "local", object: "chat.completion.chunk", model: "echo", choices: [{ index: 0, delta, finish_reason: code ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address() as AddressInfo;
	writeFileSync(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				local: {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: "faux-key",
					models: [{ id: "echo", reasoning: true }],
				},
			},
		}),
	);
	setSettings({ defaultProvider: "local", defaultModel: "echo" });
	return { calls, held: held.promise };
}

function diskResult(path: string): unknown {
	const last = SessionManager.open(path)
		.buildSessionContext()
		.messages.findLast((m) => m.role === "toolResult");
	const text = last?.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	expect(last?.isError, text).toBe(false);
	return payload(text ?? "");
}

describe("daemon socket and child reopen", () => {
	let server: Awaited<ReturnType<typeof supervisor>>;
	let model: Awaited<ReturnType<typeof localModel>>;
	let root: { activeSessionId: string; sessionPath: string; workerPid: number };
	beforeEach(async () => {
		model = await localModel();
		server = await supervisor(true);
		root = (await request({ type: "create", cwd: dir, name: "lead" })) as typeof root;
		bodyStarted = performance.now();
	});
	async function turn(message: string) {
		await request({ type: "prompt", activeSessionId: root.activeSessionId, message });
		await request({ type: "wait_for_idle", activeSessionId: root.activeSessionId });
		return diskResult(root.sessionPath);
	}

	it("restores a retained failure and delete tombstone without replaying either child", async () => {
		const before = await turn("seed family");
		expect(before).toEqual([
			expect.objectContaining({
				session_name: "retain-me",
				status: "error",
				settled: true,
				error: expect.stringContaining("faux child failure"),
			}),
			expect.objectContaining({
				session_name: "delete-me",
				status: "cancelled",
				settled: true,
				error: "Deleted by parent orchestrator",
			}),
		]);
		await server.stop();
		await server.start();
		const after = await turn("recover family");
		expect(after).toEqual(before);
		expect(model.calls.filter((call) => call === "ok child" || call === "failed child").sort()).toEqual([
			"failed child",
			"ok child",
		]);
	});

	function overlapNotices() {
		return SessionManager.open(root.sessionPath)
			.buildSessionContext()
			.messages.filter(
				(m) => m.role === "custom" && typeof m.content === "string" && m.content.includes("child:delete"),
			);
	}

	it("keeps deletion when a running child settles during abort and does not replay it", async () => {
		await turn("start overlap");
		await model.held;
		const cancelled = await turn("delete overlap");
		expect(cancelled).toMatchObject({ status: "cancelled", settled: true, error: "Deleted by parent orchestrator" });
		const notices = overlapNotices();
		expect(notices).toEqual([
			expect.objectContaining({
				content: "[child-exited: cancelled child:delete running]\n\nDeleted by parent orchestrator",
			}),
		]);
		await server.stop();
		await server.start();
		expect(await turn("recover overlap")).toEqual(cancelled);
		expect(overlapNotices()).toEqual(notices);
		expect(model.calls.filter((call) => call === "hold child")).toEqual(["hold child"]);
	});

	it("lists only the retained child under the owning worker without attaching", async () => {
		const results = (await turn("seed family")) as { rlm_child_id: string; session_dir: string }[];
		const retained = results[0];
		const childPath = join(retained.session_dir, `${retained.rlm_child_id}.jsonl`);
		const childSession = SessionManager.open(childPath);
		const roster = (await request({ type: "list" })) as { sessions: object[] };
		expect(roster.sessions).toEqual([
			expect.objectContaining({ name: "lead", activeSessionId: root.activeSessionId }),
			expect.objectContaining({
				name: "retain-me",
				workerPid: root.workerPid,
				runtimeKind: "subagent",
				rlmChildId: retained.rlm_child_id,
				sessionId: childSession.getSessionId(),
				parentSessionPath: root.sessionPath,
				sessionPath: childPath,
				rlmDepth: 1,
			}),
		]);
		expect(roster.sessions[1]).not.toHaveProperty("activeSessionId");
		expect(existsSync(results[1].session_dir)).toBe(false);
	});

	it("creates an independent depth-0 root and passes through the existing thinking and cwd arguments", async () => {
		const cwd = join(dir, "other");
		mkdirSync(cwd);
		const result = await turn("create separate root");
		expect(result).toEqual([
			expect.stringContaining(`already used by top-level session ${root.activeSessionId}`),
			expect.objectContaining({
				name: "researcher",
				model: "local/echo",
				active_session_id: expect.any(String),
				session_id: expect.any(String),
				session_file: expect.any(String),
			}),
		]);
		const [, created] = result as [string, { session_file: string; active_session_id: string; session_id: string }];
		await request({ type: "wait_for_idle", activeSessionId: created.active_session_id });
		const manager = SessionManager.open(created.session_file);
		expect(manager.getHeader()).toMatchObject({ id: created.session_id, cwd, rlmDepth: 0 });
		expect(manager.getHeader()).not.toHaveProperty("parentSession");
		expect(manager.buildSessionContext().thinkingLevel).toBe("high");
		expect(model.calls).toContain("independent work");
	});
});

it("rejects a bad thinking level before daemon create dispatch", () => {
	expect(() =>
		decodeCommand({
			type: "command",
			id: "bad",
			protocol,
			command: { type: "create", cwd: dir, thinking: "maybe" },
			requires: ["create_thinking"],
		}),
	).toThrow(expect.objectContaining({ code: "invalid_command" }));
});

describe("review regressions", () => {
	it("holds root and preparing child input, then tracks one recovered child result and notice", async () => {
		const f = await host();
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const bind = DaemonInput.prototype.bind;
		let prepInput: DaemonInput | undefined;
		const gate = vi.spyOn(DaemonInput.prototype, "bind").mockImplementation(function (this: DaemonInput, port) {
			bind.call(this, {
				...port,
				run: async (inputs, valid) => {
					if (!prepInput && inputs.some((input) => input.type === "user" && input.text === "do work")) {
						prepInput = this;
						preparing.resolve();
						await release.promise;
					}
					return port.run(inputs, valid);
				},
			});
		});
		let abortSeen = false;
		let abortBeforeDrain: boolean | undefined;
		const abort = AgentSession.prototype.abort;
		const observeAbort = vi.spyOn(AgentSession.prototype, "abort").mockImplementation(function (
			this: AgentSession,
			...args
		) {
			if (this.sessionName === "worker-a") abortSeen = true;
			return abort.apply(this, args);
		});
		const wait = DaemonInput.prototype.waitForIdle;
		const drain = vi.spyOn(DaemonInput.prototype, "waitForIdle").mockImplementation(function (this: DaemonInput) {
			if (this === prepInput && abortBeforeDrain === undefined) {
				abortBeforeDrain = abortSeen;
				release.resolve();
			}
			return wait.call(this);
		});
		try {
			await f.cell(`${startChild}\nprint(a.name)`);
			await preparing.promise;
			f.inputController.admit({
				type: "custom",
				behavior: "nextTurn",
				message: { customType: "kept", content: "held parent", display: false },
			});
			await f.close("restart");
			expect(abortBeforeDrain).toBe(true);
		} finally {
			release.resolve();
			drain.mockRestore();
			observeAbort.mockRestore();
			gate.mockRestore();
		}
		const [child] = readChildLedger(f.descriptor.sessionPath);
		const path = childSessionPath(f.descriptor.sessionPath, child.id);
		expect(child.status).toBe("running");
		expect(readFileSync(`${path}.held-inputs.json`, "utf8")).toContain("do work");
		expect(readFileSync(`${f.descriptor.sessionPath}.held-inputs.json`, "utf8")).toContain("held parent");
		const childServed = Promise.withResolvers<void>();
		f.faux.setResponses([
			() => {
				childServed.resolve();
				return fauxAssistantMessage("recovered answer");
			},
			fauxAssistantMessage("notice seen"),
		]);
		const reopened = await f.open();
		await childServed.promise;
		await reopened.inputController.waitForIdle();
		const collected = payload(
			await f.cellIn(
				reopened,
				`print('RESULT=' + pack(asdict((await rlm.collect('worker-a', timeout_ms=1500))[0])))`,
			),
		);
		expect(collected).toMatchObject({ status: "done", settled: true, answer_preview: "recovered answer" });
		const messages = SessionManager.open(path).buildSessionContext().messages;
		expect(messages.filter((m) => m.role === "user")).toEqual([
			expect.objectContaining({ content: [{ type: "text", text: "do work" }] }),
		]);
		expect(
			reopened.session.messages.filter((m) => m.role === "custom" && m.customType === "rlm_child_terminal_notice"),
		).toHaveLength(1);
	});

	it("opens the parent before a retained child finishes extension bind", async () => {
		const f = await settledSiblings();
		await f.close("restart");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const bind = AgentSession.prototype.bindExtensions;
		const listener = vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementation(async function (
			this: AgentSession,
			...args
		) {
			if (this.sessionName === "worker-a") {
				started.resolve();
				await release.promise;
			}
			return bind.apply(this, args);
		});
		const opening = f.open();
		try {
			const first = await Promise.race([opening.then(() => "parent"), started.promise.then(() => "child")]);
			expect(first).toBe("parent");
			await started.promise;
		} finally {
			release.resolve();
			await opening;
			listener.mockRestore();
		}
	});

	it("keeps the parent and sibling usable after a corrupt child fails reopen", async () => {
		const f = await settledSiblings();
		await f.close("restart");
		const [bad] = readChildLedger(f.descriptor.sessionPath);
		const corruptPath = childSessionPath(f.descriptor.sessionPath, bad.id);
		writeFileSync(corruptPath, "not a transcript\n");
		const reopened = await f.open();
		const result = payload(
			await f.cellIn(
				reopened,
				`
all_results = await rlm.collect(timeout_ms=1500)
print('RESULT=' + pack([asdict(r) for r in all_results]))`,
			),
		);
		expect(result).toEqual([
			expect.objectContaining({
				session_name: "worker-a",
				status: "error",
				error: expect.stringContaining("session"),
			}),
			expect.objectContaining({ session_name: "worker-b", status: "done" }),
		]);
		expect(
			reopened.session.messages.filter((m) => m.role === "custom" && m.customType === "rlm_child_failure"),
		).toHaveLength(1);
	});

	it("lists roots and admits named spawns elsewhere despite a corrupt ledger", async () => {
		const daemon = join(agent, "daemon");
		mkdirSync(daemon);
		const broken = join(dir, "broken.jsonl");
		writeFileSync(`${broken}.rlm-children.json`, "not JSON");
		writeFileSync(
			join(daemon, "roster.json"),
			JSON.stringify([{ activeSessionId: "broken", name: "broken", cwd: dir, sessionPath: broken }]),
		);
		const f = await host();
		const roster = await request({ type: "list" });
		expect(roster).toMatchObject({ sessions: [expect.objectContaining({ activeSessionId: "broken" })] });
		expect(await f.cell(`${startChild}\nprint(a.name)`)).toBe("worker-a");
	});

	it("quarantines only the owner's bad ledger and reenables its helpers with a replacement", async () => {
		const f = await host();
		await f.close("restart");
		const ledger = `${f.descriptor.sessionPath}.rlm-children.json`;
		writeFileSync(ledger, "invalid JSON");
		writeFileSync(`${ledger}.rejected`, "older rejection");
		const reopened = await f.open();
		const refused = await f.cellIn(
			reopened,
			`
try:
    await rlm.list_subagents()
except RuntimeError as e:
    print(e)`,
		);
		expect(refused).toContain("RLM child ledger unavailable");
		expect(refused).toContain("Fix the .rejected file (or its suffixed copy) and rename it back");
		expect(refused).toContain('write {"version":1,"children":[]}');
		expect(refused).toContain("An empty roster orphans the old child directories");
		expect(existsSync(ledger)).toBe(false);
		expect(readFileSync(`${ledger}.rejected`, "utf8")).toBe("older rejection");
		const [unique] = globSync("lead.jsonl.rlm-children.json.rejected.*", { cwd: dir });
		expect(readFileSync(join(dir, unique), "utf8")).toBe("invalid JSON");
		writeFileSync(ledger, JSON.stringify({ version: 1, children: [] }));
		expect(payload(await f.cellIn(reopened, `print('RESULT=' + pack(await rlm.list_subagents()))`))).toEqual([]);
	});

	it("names the unreadable ledger without quarantine instructions", async () => {
		const f = await host();
		await f.close("restart");
		const ledger = `${f.descriptor.sessionPath}.rlm-children.json`;
		mkdirSync(ledger);
		const { rlm } = await reopenForHostRequests(f);
		const refusal = rlm.handlers["rlm.list_subagents"]({});
		await expect(refusal).rejects.toThrow(ledger);
		await expect(refusal).rejects.not.toThrow(".rejected");
		expect(existsSync(ledger)).toBe(true);
		expect(existsSync(`${ledger}.rejected`)).toBe(false);
	});

	it("coalesces a concurrent delete by name even after a replacement claims that name", async () => {
		const f = await host();
		const old = payload(
			await f.cell(`${startChild}\nawait rlm.collect(a, timeout_ms=1500)\nprint('RESULT=' + pack(asdict(a)))`),
		) as { rlm_child_id: string };
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const abort = AgentSession.prototype.abort;
		let gated = false;
		const listener = vi.spyOn(AgentSession.prototype, "abort").mockImplementation(async function (
			this: AgentSession,
			...args
		) {
			if (this.sessionName === "worker-a" && !gated) {
				gated = true;
				entered.resolve();
				await release.promise;
			}
			return abort.apply(this, args);
		});
		try {
			await f.cell(`import asyncio\nfirst = asyncio.create_task(rlm.delete_subagent(a))\nprint('started')`);
			await entered.promise;
			await f.cell(`
b = await rlm.spawn('replacement', name='worker-a')
second = asyncio.create_task(rlm.delete_subagent('worker-a'))
print([r.session_name for r in await rlm.list_subagents()])`);
		} finally {
			release.resolve();
			listener.mockRestore();
		}
		const result = payload(
			await f.cell(`
removed = await asyncio.gather(first, second)
print('RESULT=' + pack([[r.rlm_child_id for r in removed], [r.rlm_child_id for r in await rlm.list_subagents()], b.rlm_child_id]))`),
		);
		expect(result).toEqual([[old.rlm_child_id, old.rlm_child_id], [expect.any(String)], expect.any(String)]);
		const [, remain, replacement] = result as [string[], string[], string];
		expect(remain).toEqual([replacement]);
		expect(replacement).not.toBe(old.rlm_child_id);
	});

	it("allows exact ID retry and emits a notice when delete cleanup fails", async () => {
		const f = await host();
		const first = payload(
			await f.cell(`${startChild}\nawait rlm.collect(a, timeout_ms=1500)\nprint('RESULT=' + pack(asdict(a)))`),
		) as { session_dir: string };
		const rm = fs.rmSync;
		let fault = true;
		const hook = vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
			if (path === first.session_dir && fault) {
				fault = false;
				throw new Error("cleanup refused");
			}
			rm(path, options);
		});
		syncBuiltinESMExports();
		try {
			const output = payload(
				await f.cell(`
try:
    await rlm.delete_subagent(a)
except RuntimeError as e:
    error = str(e)
second = await rlm.delete_subagent(a.rlm_child_id)
print('RESULT=' + pack([error, second.session_name]))`),
			);
			expect(output).toEqual([expect.stringContaining("cleanup refused"), "worker-a"]);
		} finally {
			hook.mockRestore();
			syncBuiltinESMExports();
		}
		expect(existsSync(first.session_dir)).toBe(false);
		expect(
			f.session.messages.filter((m) => m.role === "custom" && String(m.content).includes("Retry by child ID.")),
		).toHaveLength(1);
	});

	it("accepts the authenticated parent selector outside discovery and bounds close matches", async () => {
		const f = await host();
		const model = f.session.model!;
		vi.spyOn(f.runtime, "getAvailable").mockResolvedValue(
			Array.from({ length: 4 }, (_, i) => ({ ...model, id: `near${i}` })),
		);
		const result = payload(
			await f.cell(`
choice = (await rlm.spawn('same model', name='same', model='${parentModel}')).model
try:
    await rlm.spawn('near match', name='near', model='near')
except RuntimeError as e:
    matches = str(e).split('close matches: ')[1]
print('RESULT=' + pack([choice, matches]))`),
		);
		expect(result).toEqual([parentModel, `"${provider}/near0", "${provider}/near1", "${provider}/near2"`]);
	});

	it("matches child names case-insensitively but not IDs", async () => {
		const f = await host();
		const result = payload(
			await f.cell(`
a = await rlm.spawn('work', name='MiXed')
await rlm.collect(a, timeout_ms=1500)
try:
    await rlm.collect(a.rlm_child_id.upper())
except RuntimeError:
    rejected = True
by_name = (await rlm.collect('mixed'))[0]
deleted = await rlm.delete_subagent('MIXED')
print('RESULT=' + pack([rejected, by_name.session_name, deleted.session_name]))`),
		);
		expect(result).toEqual([true, "MiXed", "MiXed"]);
	});

	it("deletes descendant artifacts before removing their ledger", async () => {
		const f = await host();
		await f.cell(
			`${startChild}\nawait rlm.collect(a, timeout_ms=1500)\nprint(a.name)`,
			toolCell(`g = await rlm.spawn('nested work', name='grandchild')\nawait rlm.collect(g, timeout_ms=1200)`),
			fauxAssistantMessage("grandchild answer"),
		);
		const [child] = readChildLedger(f.descriptor.sessionPath);
		const path = childSessionPath(f.descriptor.sessionPath, child.id);
		const [grandchild] = readChildLedger(path);
		const artifact = join(agent, "session-artifacts", grandchild.sessionId);
		mkdirSync(artifact, { recursive: true });
		writeFileSync(join(artifact, "saved"), "descendant artifact");
		await f.cell("print((await rlm.delete_subagent(a)).session_name)");
		expect(existsSync(artifact)).toBe(false);
		expect(existsSync(`${path}.rlm-children.json`)).toBe(false);
	});

	it("recovers one terminal notice when a child settles after parent input suspends", async () => {
		const f = await host();
		const child = await startHeldChild(f);
		const settled = Promise.withResolvers<void>();
		const write = childStorage.writeChildLedger;
		const save = vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
			write(lease, records);
			if (lease.sessionPath === f.descriptor.sessionPath && records.some((record) => record.status === "done"))
				settled.resolve();
		});
		const wait = f.inputController.waitForIdle.bind(f.inputController);
		const drain = vi.spyOn(f.inputController, "waitForIdle").mockImplementation(async () => {
			child.release();
			await settled.promise;
			await wait();
		});
		try {
			await f.close("restart");
		} finally {
			drain.mockRestore();
			save.mockRestore();
		}
		const [record] = readChildLedger(f.descriptor.sessionPath);
		expect(record).toMatchObject({ status: "done", answer_preview: "released answer" });
		expect(terminalNotices(f.session)).toEqual([]);
		const reopened = await reopenWithNotice(f);
		expect(terminalNotices(reopened.session)).toEqual([
			expect.stringContaining("[child-exited: no-reply child:worker-a]"),
		]);
		await reopened.close("restart");
		const again = await reopenWithNotice(f);
		expect(terminalNotices(again.session)).toEqual(terminalNotices(reopened.session));
	});

	it("delivers the completion and reopen failure in order and acknowledges each status separately", async () => {
		const f = await host();
		await f.close("restart");
		const parentPath = f.descriptor.sessionPath;
		const child = {
			id: `sub-${randomUUID()}`,
			sessionId: randomUUID(),
			name: "worker-a",
			label: "work",
			depth: 1,
			maxDepth: 2,
			startedAt: Date.now(),
			status: "done",
			answer_preview: "finished",
			noticePending: { name: "worker-a", status: "done" },
		};
		const childPath = childSessionPath(parentPath, child.id);
		mkdirSync(dirname(childPath), { recursive: true });
		writeFileSync(childPath, "not a transcript\n");
		writeFileSync(`${parentPath}.rlm-children.json`, JSON.stringify({ version: 1, children: [child] }));

		const completionStarted = Promise.withResolvers<void>();
		const failureStarted = Promise.withResolvers<"failure">();
		const releaseCompletion = Promise.withResolvers<void>();
		const releaseFailure = Promise.withResolvers<void>();
		const reopenedChild = Promise.withResolvers<void>();
		const bind = DaemonInput.prototype.bind;
		const gate = vi.spyOn(DaemonInput.prototype, "bind").mockImplementation(function (this: DaemonInput, port) {
			async function holdNotices(inputs: Parameters<typeof port.run>[0]) {
				for (const input of inputs) {
					if (input.type !== "custom") continue;
					if (input.message.customType === "rlm_child_terminal_notice") {
						completionStarted.resolve();
						await releaseCompletion.promise;
					} else if (input.message.customType === "rlm_child_failure") {
						failureStarted.resolve("failure");
						await releaseFailure.promise;
					}
				}
			}
			bind.call(this, {
				...port,
				run: async (inputs, valid) => {
					await holdNotices(inputs);
					return port.run(inputs, valid);
				},
				inject: async (inputs) => {
					await holdNotices(inputs);
					return port.inject(inputs);
				},
			});
		});
		try {
			f.faux.setResponses([fauxAssistantMessage("saw completion"), fauxAssistantMessage("saw failure")]);
			const reopened = await f.open(undefined, (open) =>
				completionStarted.promise.then(open).finally(reopenedChild.resolve),
			);
			await reopenedChild.promise;
			expect(readChildLedger(parentPath)[0].noticePending?.status).toBe("error");
			releaseCompletion.resolve();
			const reached = await Promise.race([
				failureStarted.promise,
				reopened.inputController.waitForIdle().then(() => "idle"),
			]);
			expect(readChildLedger(parentPath)[0].noticePending?.status).toBe("error");
			expect(reached).toBe("failure");
			releaseFailure.resolve();
			await reopened.inputController.waitForIdle();
			expect(reopened.session.messages.filter((m) => m.role === "custom")).toEqual([
				expect.objectContaining({
					customType: "rlm_child_terminal_notice",
					content: expect.stringContaining("finished"),
				}),
				expect.objectContaining({
					customType: "rlm_child_failure",
					content: expect.stringContaining("Missing session header"),
				}),
			]);
			expect(readChildLedger(parentPath)[0].noticePending).toBeUndefined();
		} finally {
			completionStarted.resolve();
			releaseFailure.resolve();
			releaseCompletion.resolve();
			gate.mockRestore();
		}
	});

	it("recovers one cancelled notice when delete finishes during parent close", async () => {
		const f = await host();
		const child = await startHeldChild(f);
		const aborting = Promise.withResolvers<void>();
		const releaseAbort = Promise.withResolvers<void>();
		const abort = AgentSession.prototype.abort;
		const stop = vi.spyOn(AgentSession.prototype, "abort").mockImplementation(async function (
			this: AgentSession,
			...args
		) {
			if (this.sessionName === "worker-a") {
				aborting.resolve();
				await releaseAbort.promise;
			}
			return abort.apply(this, args);
		});
		const close = RlmHost.prototype.close;
		const hostClose = vi.spyOn(RlmHost.prototype, "close").mockImplementation(function (this: RlmHost, reason) {
			const closed = close.call(this, reason);
			if (reason === "restart") {
				child.release();
				releaseAbort.resolve();
			}
			return closed;
		});
		try {
			await f.cell(`import asyncio\nremoval = asyncio.create_task(rlm.delete_subagent(a))\nprint('started')`);
			await aborting.promise;
			await f.close("restart");
		} finally {
			child.release();
			releaseAbort.resolve();
			stop.mockRestore();
			hostClose.mockRestore();
		}
		expect(readChildLedger(f.descriptor.sessionPath)[0]).toMatchObject({ status: "cancelled" });
		expect(terminalNotices(f.session)).toEqual([]);
		const reopened = await reopenWithNotice(f);
		expect(terminalNotices(reopened.session)).toEqual([
			expect.stringContaining("[child-exited: cancelled child:worker-a]"),
		]);
	});

	it.each(["held", "written", "legacy"])(
		"does not duplicate or backfill terminal notices from %s state",
		async (state) => {
			const f = await host();
			const child = await startHeldChild(f);
			const write = childStorage.writeChildLedger;
			const finished = Promise.withResolvers<void>();
			const save = vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
				write(lease, records);
				if (records.some((record) => record.status === "done")) finished.resolve();
			});
			try {
				if (state !== "written") f.inputController.suspend("user-stop");
				child.release();
				await finished.promise;
				await f.inputController.waitForIdle();
			} finally {
				save.mockRestore();
			}
			const path = f.descriptor.sessionPath;
			const [record] = readChildLedger(path);
			expect(terminalNotices(f.session)).toHaveLength(state === "written" ? 1 : 0);
			await f.close("restart");
			if (state === "written") {
				// Model a process exit between transcript append and the ledger acknowledgement.
				writeFileSync(
					`${path}.rlm-children.json`,
					JSON.stringify({
						version: 1,
						children: [
							{
								...record,
								noticePending: { status: "done", name: record.name },
							},
						],
					}),
				);
			} else if (state === "legacy") {
				// A lost notice in a ledger written before this field is not backfilled.
				rmSync(`${path}.held-inputs.json`);
				writeFileSync(
					`${path}.rlm-children.json`,
					JSON.stringify({
						version: 1,
						children: [
							{
								...record,
								noticePending: undefined,
							},
						],
					}),
				);
			}
			const reopened = await reopenWithNotice(f);
			if (state === "held") await f.cellIn(reopened, "print('resume held notice')");
			expect(terminalNotices(reopened.session)).toHaveLength(state === "legacy" ? 0 : 1);
			expect(readChildLedger(path)[0].noticePending).toBeUndefined();
		},
	);

	it("admits only one concurrent create_session with the same name", async () => {
		const f = await host();
		await f.close("restart");
		const { rlm } = await reopenForHostRequests(f);
		const selecting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const available = f.runtime.getAvailable.bind(f.runtime);
		const crossing = vi.spyOn(f.runtime, "getAvailable").mockImplementation(async () => {
			selecting.resolve();
			await release.promise;
			return available();
		});
		const stored: object[] = [];
		const create = vi.spyOn(daemonProtocol, "request").mockImplementation(async (command) => {
			if (command.type !== "create") return requestBeforeSpy(command);
			const root = {
				activeSessionId: randomUUID(),
				name: command.name,
				sessionPath: join(dir, "new-root.jsonl"),
				state: "running",
				workerPid: 1,
			};
			stored.push(root);
			return root;
		});
		const args = { prompt: "independent", kwargs: { name: "Researcher", model: childModel } };
		try {
			const first = rlm.handlers["rlm.create_session"](args);
			await selecting.promise;
			const second = rlm.handlers["rlm.create_session"]({ ...args, kwargs: { ...args.kwargs, name: "researcher" } });
			release.resolve();
			const [accepted, refused] = await Promise.allSettled([first, second]);
			expect(accepted).toMatchObject({ status: "fulfilled", value: { name: "Researcher" } });
			expect(refused).toMatchObject({ status: "rejected", reason: expect.any(Error) });
			expect(stored).toHaveLength(1);
		} finally {
			release.resolve();
			create.mockRestore();
			crossing.mockRestore();
		}
	});

	it("skips a recovered cleanup superseded by an exact delete before the scheduled callback", async () => {
		const f = await settledSiblings();
		await f.close("restart");
		const path = f.descriptor.sessionPath;
		const [child, sibling] = readChildLedger(path);
		const childDir = join(`${path}.rlm`, child.id);
		writeFileSync(
			`${path}.rlm-children.json`,
			JSON.stringify({ version: 1, children: [{ ...child, status: "cancelled", cleanupPending: true }, sibling] }),
		);
		const release = Promise.withResolvers<void>();
		const { rlm } = await reopenForHostRequests(f, (open) => release.promise.then(open));
		const rm = fs.rmSync;
		let cleanups = 0;
		const trace = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
			if (target === childDir) cleanups++;
			rm(target, options);
		});
		syncBuiltinESMExports();
		try {
			const deletion = rlm.handlers["rlm.delete_subagent"]({ target: child.id });
			release.resolve();
			await expect(deletion).resolves.toMatchObject({ outcome: "deleted" });
			expect(existsSync(childDir)).toBe(false);
			expect(cleanups).toBe(1);
			expect(readChildLedger(path)[0].cleanupPending).toBeUndefined();
		} finally {
			release.resolve();
			trace.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it.each(["invalid", "quarantined"])("deletes a child directory when the descendant ledger is %s", async (state) => {
		const f = await settledSiblings();
		const [child, sibling] = readChildLedger(f.descriptor.sessionPath);
		const path = childSessionPath(f.descriptor.sessionPath, child.id);
		const bad = `${path}.rlm-children.json${state === "quarantined" ? ".rejected" : ""}`;
		writeFileSync(bad, "invalid JSON");
		expect(await f.cell("print((await rlm.delete_subagent(a)).session_name)")).toBe("worker-a");
		expect(existsSync(path)).toBe(false);
		expect(existsSync(bad)).toBe(false);
		expect(existsSync(childSessionPath(f.descriptor.sessionPath, sibling.id))).toBe(true);
		expect(readChildLedger(f.descriptor.sessionPath)[0].cleanupPending).toBeUndefined();
		await f.close("restart");
		const reopened = await reopenWithNotice(f);
		expect(
			reopened.session.messages.some(
				(entry) => entry.role === "custom" && String(entry.content).includes("cleanup failed"),
			),
		).toBe(false);
	});

	it("accepts each validator thinking level on the daemon wire", () => {
		for (const thinking of THINKING_LEVELS) {
			const command = { type: "create", cwd: dir, thinking };
			expect(decodeCommand({ type: "command", id: "level", protocol, command })).toEqual({ id: "level", command });
		}
	});
});

it.each(["idle", "routed", "re-emitted"] as const)("#372 native RLM child-terminal notice: %s", async (arrival) => {
	let fixture!: ReturnType<typeof cutoffFixture>;
	const f = await host({
		beforeOpen: (faux) => {
			fixture = cutoffFixture(dir, agent, faux, arrival === "routed", cleanups);
		},
	});
	await f.runtime.setRuntimeApiKey(provider, "faux-fixture-key");
	await f.close("restart");
	let target = await reopenForHostRequests(f);
	await fixture.bind(target);
	const path = f.descriptor.sessionPath;
	const marker = "[child-exited: no-reply child:worker-372]";
	const notices = () =>
		target.session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom_message" && entry.customType === "rlm_child_terminal_notice" ? [entry.content] : [],
			);
	const childStarted = Promise.withResolvers<void>();
	const releaseChild = Promise.withResolvers<void>();
	cleanups.push(releaseChild.resolve);
	f.faux.setResponses([
		async () => {
			childStarted.resolve();
			await releaseChild.promise;
			return fauxAssistantMessage("child result");
		},
	]);
	let notice = Promise.withResolvers<void>();
	const admit = DaemonInput.prototype.admit;
	const admitted = vi.spyOn(DaemonInput.prototype, "admit").mockImplementation(function (this: DaemonInput, input) {
		const ticket = admit.call(this, input);
		if (
			this === target.inputController &&
			input.type === "custom" &&
			input.message.customType === "rlm_child_terminal_notice"
		)
			notice.resolve();
		return ticket;
	});
	const write = childStorage.writeChildLedger;
	const acked: string[] = [];
	const persisted = vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
		write(lease, records);
		if (lease.sessionPath !== path) return;
		for (const record of records) {
			if (record.name !== "worker-372" || record.status !== "done" || record.noticePending) continue;
			expect(readFileSync(path, "utf8")).toContain(marker);
			acked.push(record.id);
		}
	});
	try {
		const child = await target.rlm.handlers["rlm.run"]({
			prompt: "child work",
			kwargs: { name: "worker-372", model: childModel },
		});
		await childStarted.promise;
		fixture.arm();
		let recover: (() => void) | undefined;
		if (arrival === "re-emitted") {
			target.inputController.suspend("user-stop");
			releaseChild.resolve();
			await notice.promise;
			expect(readChildLedger(path)).toMatchObject([{ status: "done", noticePending: { name: "worker-372" } }]);
			expect(terminalNotices(target.session)).toEqual([]);
			await target.close("restart");
			const held = `${path}.held-inputs.json`;
			expect(JSON.parse(readFileSync(held, "utf8"))).toMatchObject([
				{ input: { message: { content: expect.stringContaining(marker) } } },
			]);
			// Simulate a restart after the terminal ledger write but before a held-row snapshot.
			rmSync(held);
			notice = Promise.withResolvers<void>();
			target = await reopenForHostRequests(f, undefined, (resume) => {
				recover = resume;
			});
			await fixture.bind(target);
		}
		fixture.resumeBy(marker);
		if (arrival === "routed")
			beforeFourthCompaction(fixture, async () => {
				releaseChild.resolve();
				await notice.promise;
				expect(terminalNotices(target.session)).toEqual([]);
				expect(acked).toEqual([]);
			});
		await target.session.prompt("Read all three files before answering.");
		if (arrival !== "routed") {
			fixture.assertCutoff();
			expect(fixture.requests).toHaveLength(6);
			if (arrival === "re-emitted") recover!();
			else releaseChild.resolve();
		}
		await notice.promise;
		await target.inputController.waitForIdle();
		fixture.expectInput(marker);
		fixture.assertCutoff();
		expect(notices()).toEqual([expect.stringContaining(marker)]);
		expect(readChildLedger(path)[0].noticePending).toBeUndefined();
		expect(acked).toEqual([(child as { rlm_child_id: string }).rlm_child_id]);
	} finally {
		releaseChild.resolve();
		admitted.mockRestore();
		persisted.mockRestore();
	}
});

it("records a child task as failed when run-start auth refuses its saved prompt (#251)", async () => {
	const f = await host();
	await f.close("restart");
	const target = await reopenForHostRequests(f);
	// The terminal notice is unrelated to the child's provider requests.
	target.inputController.suspend("user-stop");
	const bind = DaemonInput.prototype.bind;
	const gate = vi.spyOn(DaemonInput.prototype, "bind").mockImplementation(function (this: DaemonInput, port) {
		bind.call(this, {
			...port,
			async run(inputs, valid) {
				if (!inputs.some((input) => input.type === "user" && input.text === "child task"))
					return port.run(inputs, valid);
				const configured = vi
					.spyOn(f.runtime, "hasConfiguredAuth")
					.mockReturnValueOnce(true)
					.mockReturnValueOnce(false);
				const check = vi.spyOn(f.runtime, "checkAuth").mockResolvedValueOnce(undefined);
				try {
					return await port.run(inputs, valid);
				} finally {
					check.mockRestore();
					configured.mockRestore();
				}
			},
		});
	});
	const settled = Promise.withResolvers<void>();
	const write = childStorage.writeChildLedger;
	const observe = vi.spyOn(childStorage, "writeChildLedger").mockImplementation((lease, records) => {
		write(lease, records);
		if (
			lease.sessionPath === f.descriptor.sessionPath &&
			records.some((row) => row.status === "error" || row.status === "done")
		)
			settled.resolve();
	});
	try {
		await target.rlm.handlers["rlm.run"]({
			prompt: "child task",
			kwargs: { name: "refused-child", model: childModel },
		});
		await settled.promise;
		const [child] = readChildLedger(f.descriptor.sessionPath);
		const path = childSessionPath(f.descriptor.sessionPath, child.id);
		expect(child).toMatchObject({
			status: "error",
			error: expect.stringContaining(`No API key found for ${provider}`),
		});
		expect(SessionManager.open(path).buildSessionContext().messages).toMatchObject([
			{ role: "user", content: [{ type: "text", text: "child task" }] },
			{
				role: "assistant",
				stopReason: "error",
				errorMessage: expect.stringContaining(`No API key found for ${provider}`),
			},
		]);
		expect(f.faux.state.callCount).toBe(0);
	} finally {
		observe.mockRestore();
		gate.mockRestore();
	}
});

it("AC-5 failed save (retained child close): includes the child's snapshot failure in parent close error", async () => {
	const f = await host({ allowCloseFailure: true });
	const settled = payload(
		await f.cell(
			`${startChild}\nprint("RESULT=" + pack([asdict(r) for r in await rlm.collect(a, timeout_ms=2147483647)]))`,
			toolCell("child_saved = 7"),
			fauxAssistantMessage("child done"),
		),
	);
	expect(settled).toEqual([expect.objectContaining({ status: "done", answer_preview: "child done" })]);
	const childSessionId = readChildLedger(f.descriptor.sessionPath)[0]?.sessionId;
	expect(childSessionId).toBeTruthy();

	const childSnapPath = join(agent, "session-artifacts", childSessionId!, "kernel-state.dill");
	rmSync(childSnapPath, { force: true });
	mkdirSync(childSnapPath, { recursive: true });

	const consoleError = vi.spyOn(console, "error");
	await expect(f.close("restart")).rejects.toThrow(
		new RegExp(`Close retained children:.*Session ${childSessionId}: Final Python snapshot failed`, "i"),
	);
	const logged = consoleError.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
	expect(logged).toMatch(/Final Python snapshot failed/i);
});

it("AC-5 failed save (child delete): succeeds when deleting a child whose snapshot fails and only logs the error", async () => {
	const f = await host();
	const settled = payload(
		await f.cell(
			`${startChild}\nprint("RESULT=" + pack([asdict(r) for r in await rlm.collect(a, timeout_ms=2147483647)]))`,
			toolCell("child_saved = 7"),
			fauxAssistantMessage("child done"),
		),
	);
	expect(settled).toEqual([expect.objectContaining({ status: "done", answer_preview: "child done" })]);
	const childSessionId = readChildLedger(f.descriptor.sessionPath)[0]?.sessionId;
	expect(childSessionId).toBeTruthy();

	const childSnapPath = join(agent, "session-artifacts", childSessionId!, "kernel-state.dill");
	rmSync(childSnapPath, { force: true });
	mkdirSync(childSnapPath, { recursive: true });

	const consoleError = vi.spyOn(console, "error");
	const deleted = payload(
		await f.cell(`removed = await rlm.delete_subagent("worker-a")\nprint("RESULT=" + pack(asdict(removed)))`),
	);
	expect(deleted).toMatchObject({ session_name: "worker-a", session_id: childSessionId });
	const ledger = readChildLedger(f.descriptor.sessionPath);
	expect(ledger).toMatchObject([{ sessionId: childSessionId, status: "cancelled" }]);
	expect(ledger[0]?.cleanupPending).toBeUndefined();
	const logged = consoleError.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
	expect(logged).toMatch(/Extension error \(.*\): Final Python snapshot failed/i);
	await expect(f.close("restart")).resolves.toBeUndefined();
});

it.each(["restart", "delete", "restart after the file is moved"] as const)(
	"skipped final snapshot (%s): reports the path to repair only when a save is lost on close",
	async (mode) => {
		const f = await host({ allowCloseFailure: true });
		const snapshots = join(agent, "session-artifacts", f.session.sessionId);
		const path = join(snapshots, "kernel-state.dill");
		mkdirSync(snapshots, { recursive: true });
		writeFileSync(path, "broken snapshot");
		// A read-only folder keeps the rejected snapshot in place, which blocks every later save.
		chmodSync(snapshots, 0o500);
		cleanups.push(() => chmodSync(snapshots, 0o700));
		await f.cell("x = 42");
		const consoleError = vi.spyOn(console, "error");
		if (mode === "restart after the file is moved") {
			chmodSync(snapshots, 0o700);
			rmSync(path);
			await f.close("restart");
			expect(existsSync(path)).toBe(true);
			expect(consoleError).not.toHaveBeenCalled();
			return;
		}
		if (mode === "restart") await expect(f.close(mode)).rejects.toThrow(`previous snapshot at ${path}`);
		else await f.close(mode);
		const logged = consoleError.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
		expect(logged).toContain(`previous snapshot at ${path}`);
		expect(readFileSync(path, "utf8")).toBe("broken snapshot");
	},
);

const requestBeforeSpy = request;
function terminalNotices(session: AgentSession) {
	return session.messages.flatMap((entry) =>
		entry.role === "custom" && entry.customType === "rlm_child_terminal_notice" ? [entry.content] : [],
	);
}

async function startHeldChild(f: Awaited<ReturnType<typeof host>>) {
	const running = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	cleanups.push(release.resolve);
	const respond = async (context: TranscriptContext) => {
		if (!isChildTurn(context)) return fauxAssistantMessage("parent ack");
		running.resolve();
		await release.promise;
		return fauxAssistantMessage("released answer");
	};
	await f.cell(`${startChild}\nprint(a.name)`, respond, respond);
	await running.promise;
	return { release: release.resolve };
}

async function reopenWithNotice(f: Awaited<ReturnType<typeof host>>) {
	f.faux.setResponses([fauxAssistantMessage("noticed")]);
	const reopened = await f.open();
	await reopened.inputController.waitForIdle();
	return reopened;
}

async function reopenForHostRequests(
	f: Awaited<ReturnType<typeof host>>,
	schedule?: Parameters<typeof f.open>[1],
	holdRecovery?: (resume: () => void) => void,
) {
	const recover = RlmHost.prototype.recover;
	let rlm!: RlmHost;
	const spy = vi.spyOn(RlmHost.prototype, "recover").mockImplementation(function (this: RlmHost, ...args) {
		rlm = this;
		if (holdRecovery) holdRecovery(() => recover.apply(this, args));
		else recover.apply(this, args);
	});
	try {
		return { ...(await f.open(undefined, schedule)), rlm };
	} finally {
		spy.mockRestore();
	}
}

async function settledSiblings() {
	const f = await host();
	await f.cell(
		`${startChild}\nb = await rlm.spawn('good sibling', name='worker-b')\nawait rlm.collect(timeout_ms=1500)\nprint('settled')`,
	);
	return f;
}
