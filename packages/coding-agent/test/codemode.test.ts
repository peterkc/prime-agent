import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Agent,
	type AgentTool,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	runToolCall,
} from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { CodeMode, OpenAPI, Tool } from "@opencode/codemode";

import { Deferred, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { ExtensionFactory } from "../src/core/extensions/types.js";
import type { McpManager } from "../src/core/mcp/mcp-manager.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import {
	type CodemodeGeneratedTool,
	type CodemodeHost,
	type CodemodeToolDetails,
	createCodemodeToolDefinition,
} from "../src/core/tools/codemode.js";
import { createIpythonToolDefinition } from "../src/core/tools/ipython.js";
import { PYTHON_TOOL_CONCURRENCY_LIMIT, PythonToolScheduler } from "../src/core/tools/python-tool-scheduler.js";
import { createToolDefinitionFromAgentTool, wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.js";
import { getCodingAgentFixtureModel } from "./fixture-models.js";
import { assistantMsg, createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

vi.mock("@opencode/codemode", async (original) => {
	const actual = await original<{ CodeMode: typeof CodeMode; OpenAPI: typeof OpenAPI; Tool: typeof Tool }>();
	return { ...actual, CodeMode: { ...actual.CodeMode } };
});

interface Fixture {
	id: string;
	tm: string;
	code: string;
	replies: Record<string, string | { error: string }>;
	expected: {
		isError: boolean;
		text?: string[];
		absent?: string[];
		fullText?: string;
		images?: unknown[];
		calls: { name: string; status: string }[];
	};
}
const fixtures: Fixture[] = readFileSync(new URL("./fixtures/codemode/cases.jsonl", import.meta.url), "utf8")
	.trim()
	.split("\n")
	.map((line) => JSON.parse(line));
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
async function createSignalGate() {
	const ready = deferred<void>();
	const server = createServer((socket) => {
		void ready.promise.then(() => {
			socket.end("go");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		port,
		signal: () => ready.resolve(),
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
function text(result: Pick<AgentToolResult<unknown>, "content">): string {
	return result.content
		.filter((item) => item.type === "text")
		.map((item) => item.text)
		.join("\n");
}
const stubSchema = Type.Object({ value: Type.String() });
function stub(
	name: string,
	execute: AgentTool<typeof stubSchema>["execute"],
	sequential = false,
): AgentTool<typeof stubSchema> {
	return {
		name,
		label: name,
		description: `Stub ${name}`,
		parameters: stubSchema,
		executionMode: sequential ? "sequential" : "parallel",
		execute,
	};
}
function reply(value: string): AgentToolResult<unknown> {
	return { content: [{ type: "text", text: value }], details: {} };
}

describe("codemode", () => {
	let dir: string;
	const sessions: AgentSession[] = [];
	const spills: string[] = [];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "prime-codemode-test-"));
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.disposeAsync({ kernelSnapshot: false });
		for (const path of spills.splice(0)) rmSync(path, { force: true });
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	async function execute(
		code: string,
		tools: AgentTool[] = [],
		signal?: AbortSignal,
		storeEntries: unknown[] = [],
		onUpdate?: AgentToolUpdateCallback<CodemodeToolDetails>,
	) {
		const host: CodemodeHost = {
			callableTools: () => tools,
			runTool: (id, name, args, signal) =>
				runToolCall(
					{ type: "toolCall", id, name, arguments: args as Record<string, unknown> },
					{
						tools,
						context: { messages: [], tools, systemPrompt: "" },
						assistantMessage: assistantMsg("script"),
						signal,
					},
				),
			storeEntries: () => storeEntries,
			appendStore: (delta) => {
				storeEntries.push(delta);
			},
		};
		const tool = wrapToolDefinition(createCodemodeToolDefinition(dir, host));
		const result = await tool.execute("parent", { code }, signal, onUpdate);
		if (result.details.fullOutputPath) spills.push(result.details.fullOutputPath);
		return result;
	}

	async function makeSession(
		factory?: ExtensionFactory,
		settings = SettingsManager.inMemory(),
		mcpManager?: McpManager,
		baseToolsOverride?: Record<string, AgentTool>,
	) {
		const extensionsResult = await createTestExtensionsResult(factory ? [factory] : [], dir);
		const resourceLoader = createTestResourceLoader({ extensionsResult });
		const model = getCodingAgentFixtureModel("anthropic", "claude-sonnet-4-5");
		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = ModelRegistry.create(authStorage, join(dir, "models.json"));
		const agent = new Agent({
			initialState: { model, messages: [assistantMsg("script")] },
			getApiKey: () => "test-key",
		});
		const session = new AgentSession({
			agent,
			cwd: dir,
			agentDir: dir,
			sessionManager: SessionManager.inMemory(dir),
			settingsManager: settings,
			modelRegistry,
			resourceLoader,
			includeGoals: false,
			mcpManager,
			baseToolsOverride,
		});
		sessions.push(session);
		return { session, resourceLoader, settingsManager: settings, modelRegistry, authStorage, model };
	}
	function sessionTool(session: AgentSession) {
		const tool = session.agent.state.tools.find((tool) => tool.name === "codemode");
		if (!tool) throw new Error("missing production codemode");
		return tool;
	}

	it.each(fixtures)("$tm $id crosses the real sandbox", async (fixture) => {
		const tools = Object.entries(fixture.replies).map(([name, result]) =>
			stub(name, async () => {
				if (typeof result !== "string") throw new Error(result.error);
				return reply(result);
			}),
		);
		const result = await execute(fixture.code, tools);
		expect(result.isError).toBe(fixture.expected.isError);
		for (const expected of fixture.expected.text ?? []) expect(text(result)).toContain(expected);
		for (const absent of fixture.expected.absent ?? []) expect(text(result)).not.toContain(absent);
		expect(result.details.calls.map(({ name, status }) => ({ name, status }))).toEqual(fixture.expected.calls);
		expect(result.content.filter((item) => item.type === "image")).toEqual(fixture.expected.images ?? []);
		if (fixture.expected.fullText !== undefined) {
			expect(readFileSync(result.details.fullOutputPath!, "utf8")).toBe(fixture.expected.fullText);
			expect(statSync(result.details.fullOutputPath!).mode & 0o777).toBe(0o600);
		}
	});

	it("TM-04 TM-15 applies registered hooks, validation and the active-tool boundary without nested messages", async () => {
		const executed: string[] = [];
		const seen: string[] = [];
		const longError = "E".repeat(600);
		const { session } = await makeSession((pi) => {
			for (const name of ["echo", "blocked", "fail", "inactive"])
				pi.registerTool({
					...stub(name, async (_id, args) => {
						executed.push(name);
						if (name === "fail") throw new Error(longError);
						return reply(args.value);
					}),
				});
			pi.on("tool_call", (event) => {
				seen.push(event.toolCallId);
				return event.toolName === "blocked" ? { block: true, reason: "permission denied" } : undefined;
			});
			pi.on("tool_result", (event) =>
				event.toolName === "echo" ? { content: [{ type: "text", text: "after-hook change" }] } : undefined,
			);
		});
		session.setActiveToolsByName(["codemode", "echo", "blocked", "fail"]);
		const before = [...session.agent.state.messages];
		const result = await sessionTool(session).execute("parent", {
			code: `for (const [name,args] of [["echo",{value:"${"x".repeat(250)}"}],["blocked",{value:"b"}],["echo",{}],["unknown",{}],["inactive",{}],["codemode",{}],["fail",{value:"e"}]]) { try { text(await tools[name](args)); } catch(e) { text(e.message); } }`,
		});
		expect(result.isError).toBe(false);
		expect(text(result)).toContain("after-hook change");
		expect(text(result)).toContain("permission denied");
		expect(text(result)).toContain("value");
		expect(executed).toEqual(["echo", "fail"]);
		expect(seen).toEqual(["parent/1", "parent/2", "parent/4"]);
		const calls = (result.details as CodemodeToolDetails).calls;
		expect(calls.map(({ id, name, status }) => ({ id, name, status }))).toEqual([
			{ id: "parent/1", name: "echo", status: "ok" },
			{ id: "parent/2", name: "blocked", status: "error" },
			{ id: "parent/3", name: "echo", status: "error" },
			{ id: "parent/4", name: "fail", status: "error" },
		]);
		expect(calls[0].args).toHaveLength(200);
		expect(calls[3].error).toHaveLength(500);
		for (const call of calls) expect(call.durationMs).toBeGreaterThanOrEqual(0);
		expect(session.agent.state.messages).toEqual(before);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "message")).toEqual([]);
	});

	it("records Python tool calls and their hook IDs when the cell ends with an error", async () => {
		const seen: string[] = [];
		const { session } = await makeSession((pi) => {
			pi.registerTool(stub("echo", async (_id, args) => reply(args.value)));
			pi.registerTool(
				stub("fail", async () => {
					throw new Error("tool exploded");
				}),
			);
			pi.on("tool_call", (event) => {
				seen.push(event.toolCallId);
			});
		});
		session.setActiveToolsByName(["ipython", "echo", "fail"]);
		const ipython = session.agent.state.tools.find((tool) => tool.name === "ipython")!;
		const result = await ipython.execute("cell", {
			code: `await rlm.tools.call("echo", {"value": "x" * 250})\nawait rlm.tools.call("fail", {"value": "oops"})`,
		});
		expect(result.isError, text(result)).toBe(true);
		expect.soft(seen).toEqual(["cell/1", "cell/2"]);
		expect(result.details).toMatchObject({
			calls: [
				{
					id: "cell/1",
					name: "echo",
					args: `{"value":"${"x".repeat(187)}...`,
					status: "ok",
					durationMs: expect.any(Number),
				},
				{
					id: "cell/2",
					name: "fail",
					args: '{"value":"oops"}',
					status: "error",
					durationMs: expect.any(Number),
					error: "tool exploded",
				},
			],
		});
	});

	it("Python calls native tools through validation and hooks and discovers the current callable set", async () => {
		const executed: string[] = [];
		const settings = SettingsManager.inMemory({ codemodeExcludeTools: ["excluded"] });
		const { session } = await makeSession((pi) => {
			for (const name of ["echo", "my-tool", "excluded", "inactive", "fail", "blocked"])
				pi.registerTool(
					stub(name, async (_id, args) => {
						executed.push(name);
						if (name === "fail") throw new Error("tool exploded");
						return reply(args.value);
					}),
				);
			pi.on("tool_call", (event) =>
				event.toolName === "blocked" ? { block: true, reason: "permission denied" } : undefined,
			);
			pi.on("tool_result", (event) =>
				event.toolName === "echo"
					? {
							content: [
								{ type: "text", text: "hook" },
								{ type: "text", text: "changed" },
							],
						}
					: undefined,
			);
		}, settings);
		session.setActiveToolsByName(["ipython", "codemode", "echo", "my-tool", "excluded", "fail", "blocked"]);
		const ipython = session.agent.state.tools.find((tool) => tool.name === "ipython")!;
		const result = await ipython.execute("python", {
			code: `
import json
import rlm as module
print(json.dumps(await rlm.tools.list()))
print(json.dumps([await rlm.tools.call("echo", {"value": "direct"}), await module.tools.echo(value="attribute"), await rlm.tools["my-tool"](value="item")]))
for name, args in [("excluded", {"value": "x"}), ("inactive", {}), ("unknown", {}), ("ipython", {}), ("codemode", {}), ("echo", {}), ("", {}), ("echo", [1]), ("blocked", {"value": "x"}), ("fail", {"value": "x"})]:
    try:
        print("UNEXPECTED SUCCESS", await rlm.tools.call(name, args))
    except RuntimeError as e:
        print(name, str(e))
`,
		});
		expect(result.isError, text(result)).toBe(false);
		const lines = text(result).split("\n");
		expect(JSON.parse(lines[0])).toEqual(
			["blocked", "echo", "fail", "my-tool"].map((name) => ({
				name,
				description: `Stub ${name}`,
				parameters: stubSchema,
			})),
		);
		expect(JSON.parse(lines[1])).toEqual(["hook\nchanged", "hook\nchanged", "item"]);
		expect(lines.slice(2).join("\n")).not.toContain("UNEXPECTED SUCCESS");
		for (const name of ["excluded", "inactive", "unknown", "ipython", "codemode"])
			expect(lines.slice(2).join("\n")).toContain(`${name} Tool "${name}"`);
		expect(text(result)).toContain("Tool name must be a non-empty string");
		expect(text(result)).toContain("echo Tool arguments must be an object");
		expect(text(result)).toContain("echo Validation");
		expect(text(result)).toContain("blocked permission denied");
		expect(text(result)).toContain("fail tool exploded");
		expect(executed).toEqual(["echo", "echo", "my-tool", "fail"]);
		await ipython.execute("spawn-detached", {
			code: `
import asyncio
release = asyncio.Event()
async def detached_call():
    await release.wait()
    return await rlm.tools.echo(value="must not run")
detached = asyncio.create_task(detached_call())
`,
		});
		const stale = await ipython.execute("wait-detached", { code: "release.set()\nawait detached" });
		expect(stale.isError).toBe(true);
		expect(text(stale)).toContain("require their originating cell to be active");
		vi.spyOn(settings, "getCodemodeExcludeTools").mockReturnValue(["echo"]);
		const changed = await ipython.execute("python-next", {
			code: `await rlm.tools.call("echo", {"value":"now excluded"})`,
		});
		expect(changed.isError).toBe(true);
		expect(text(changed)).toContain('Tool "echo" is excluded');
		expect(executed).toEqual(["echo", "echo", "my-tool", "fail"]);
	});

	it("Python refuses both ACP MCP wrapper tools without executing either", async () => {
		const mcpManager = {
			getAcpServers: () => [{ name: "faux", type: "http", url: "https://faux.invalid", headers: {} }],
			getEnabledPersistentGenericServers: () => [],
			hostHandlers: () => ({}),
		} as unknown as McpManager;
		const { session } = await makeSession(undefined, SettingsManager.inMemory(), mcpManager);
		const names = ["mcp_list_tools_faux", "mcp_call_faux"];
		session.setActiveToolsByName(["ipython", ...names]);
		const ipython = session.agent.state.tools.find((tool) => tool.name === "ipython")!;
		const executions = names.map((name) =>
			vi
				.spyOn(session.agent.state.tools.find((tool) => tool.name === name)!, "execute")
				.mockResolvedValue(reply("bad")),
		);
		const result = await ipython.execute("python", {
			code: `
print(await rlm.tools.list())
for name, args in [("mcp_list_tools_faux", {}), ("mcp_call_faux", {"tool": "x", "arguments": {}})]:
    try:
        print("UNEXPECTED SUCCESS", await rlm.tools.call(name, args))
    except RuntimeError as e:
        print(str(e))
`,
		});
		expect(result.isError, text(result)).toBe(false);
		expect(text(result).split("\n").slice(0, 3)).toEqual([
			"[]",
			...names.map(
				(name) => `Tool "${name}" cannot be called from Python; use mcp.list_tools or mcp.call_tool in Python`,
			),
		]);
		for (const execution of executions) expect(execution).not.toHaveBeenCalled();
	});

	it("Python gathers independent native calls and a user stop aborts a running tool", async () => {
		const started = deferred<void>();
		const aborted = deferred<void>();
		const both = deferred<void>();
		let active = 0;
		const { session } = await makeSession((pi) => {
			pi.registerTool(
				stub("echo", async (_id, args) => {
					if (++active === 2) both.resolve();
					await both.promise;
					return reply(args.value);
				}),
			);
			pi.registerTool(
				stub("block", async (_id, _args, signal) => {
					await new Promise<void>((resolve) => {
						signal?.addEventListener(
							"abort",
							() => {
								aborted.resolve();
								resolve();
							},
							{ once: true },
						);
						started.resolve();
					});
					return reply("aborted");
				}),
			);
		});
		session.setActiveToolsByName(["ipython", "echo", "block"]);
		const ipython = session.agent.state.tools.find((tool) => tool.name === "ipython")!;
		const gathered = await ipython.execute("python", {
			code: `import asyncio\nprint(await asyncio.gather(rlm.tools.echo(value="a"), rlm.tools.echo(value="b")))`,
		});
		expect(gathered.isError, text(gathered)).toBe(false);
		expect(text(gathered)).toContain("['a', 'b']");
		const controller = new AbortController();
		try {
			const pending = ipython.execute("abort", { code: `await rlm.tools.block(value="wait")` }, controller.signal);
			await started.promise;
			controller.abort();
			await aborted.promise;
			expect((await pending).isError).toBe(true);
		} finally {
			controller.abort();
		}
	});

	it.each([false, true])(
		"Python serializes sequential calls and holds later parallel calls (abort=%s) (#392)",
		async (abort) => {
			const started = deferred<void>();
			const allQueued = deferred<void>();
			const release = deferred<void>();
			const events: string[] = [];
			const originalAcquire = PythonToolScheduler.prototype.acquire;
			let acquiredCount = 0;
			let grantedCount = 0;
			vi.spyOn(PythonToolScheduler.prototype, "acquire").mockImplementation(function (
				this: PythonToolScheduler,
				barrier,
				signal,
			) {
				acquiredCount += 1;
				if (acquiredCount === 3) allQueued.resolve();
				const pending = originalAcquire.call(this, barrier, signal);
				void pending.then(
					() => {
						grantedCount += 1;
					},
					() => {},
				);
				return pending;
			});
			const { session } = await makeSession((pi) => {
				pi.registerTool(
					stub(
						"serial",
						async (_id, args) => {
							events.push(`start:serial:${args.value}`);
							if (args.value === "first") {
								started.resolve();
								await release.promise;
							}
							events.push(`end:serial:${args.value}`);
							return reply(args.value);
						},
						true,
					),
				);
				pi.registerTool(
					stub("marker", async (_id, args) => {
						events.push(`start:marker:${args.value}`);
						events.push(`end:marker:${args.value}`);
						return reply(args.value);
					}),
				);
			});
			session.setActiveToolsByName(["ipython", "serial", "marker"]);
			const ipython = session.agent.state.tools.find((tool) => tool.name === "ipython")!;
			const controller = new AbortController();
			const pending = ipython.execute(
				"serial",
				{
					code: `
import asyncio
print(await asyncio.gather(rlm.tools.serial(value="first"),
                           rlm.tools.serial(value="second"),
                           rlm.tools.marker(value="after")))
`,
				},
				controller.signal,
			);
			try {
				await Promise.all([started.promise, allQueued.promise]);
				expect(grantedCount).toBe(1);
				expect(events).toEqual(["start:serial:first"]);
				if (abort) controller.abort();
				release.resolve();
				const result = await pending;
				expect(result.isError).toBe(abort);
				if (abort) {
					expect(events.filter((event) => event.startsWith("start:"))).toEqual(["start:serial:first"]);
					expect(result.details).toMatchObject({
						calls: [
							{ id: "serial/1", name: "serial", status: "cancelled" },
							{ id: "serial/2", name: "serial", status: "cancelled" },
							{ id: "serial/3", name: "marker", status: "cancelled" },
						],
					});
				} else {
					expect(text(result)).toContain("['first', 'second', 'after']");
					expect(events).toEqual([
						"start:serial:first",
						"end:serial:first",
						"start:serial:second",
						"end:serial:second",
						"start:marker:after",
						"end:marker:after",
					]);
				}
			} finally {
				controller.abort();
				release.resolve();
				await pending;
			}
		},
	);

	it("Python bounds parallel rlm.tools calls, serializes unmarked barriers, and recovers cleanly after abort (#392)", async () => {
		const targetFile = join(dir, "shared.txt");
		writeFileSync(targetFile, "before");
		const events: string[] = [];
		const waveFull = deferred<void>();
		const barrierQueued = deferred<void>();
		const releaseWave = deferred<void>();
		const writeStarted = deferred<void>();
		const releaseWrite = deferred<void>();
		const abortHeld = deferred<void>();
		const abortQueued = deferred<void>();
		const releaseAbort = deferred<void>();
		let active = 0;
		let peak = 0;
		let phase: "gather" | "abort" | "fresh" = "gather";
		let acquireCount = 0;
		let grantedCount = 0;
		const originalAcquire = PythonToolScheduler.prototype.acquire;
		vi.spyOn(PythonToolScheduler.prototype, "acquire").mockImplementation(function (
			this: PythonToolScheduler,
			barrier,
			signal,
		) {
			acquireCount += 1;
			if (phase === "gather" && acquireCount === PYTHON_TOOL_CONCURRENCY_LIMIT + 4) barrierQueued.resolve();
			if (phase === "abort" && acquireCount === 3) abortQueued.resolve();
			const pending = originalAcquire.call(this, barrier, signal);
			void pending.then(
				() => {
					grantedCount += 1;
				},
				() => {},
			);
			return pending;
		});
		const { session } = await makeSession((pi) => {
			pi.registerTool(
				stub("read", async (_id, args) => {
					events.push(`start:read:${args.value}`);
					active += 1;
					peak = Math.max(peak, active);
					if (phase === "gather") {
						if (active === PYTHON_TOOL_CONCURRENCY_LIMIT) waveFull.resolve();
						if (args.value.startsWith("pre")) await releaseWave.promise;
					} else if (phase === "abort" && args.value === "hold") {
						abortHeld.resolve();
						await releaseAbort.promise;
					}
					const content = readFileSync(targetFile, "utf8");
					active -= 1;
					events.push(`end:read:${args.value}`);
					return reply(`${args.value}:${content}`);
				}),
			);
			// Explicitly unmarked (executionMode: undefined) — must act as a barrier.
			pi.registerTool({
				name: "write",
				label: "write",
				description: "Unmarked barrier tool",
				parameters: stubSchema,
				async execute(_id, args) {
					events.push(`start:write:${args.value}`);
					if (phase === "gather") {
						writeStarted.resolve();
						await releaseWrite.promise;
					}
					writeFileSync(targetFile, args.value);
					events.push(`end:write:${args.value}`);
					return reply(`wrote:${args.value}`);
				},
			});
		});
		session.setActiveToolsByName(["ipython", "read", "write"]);
		const ipython = session.agent.state.tools.find((tool) => tool.name === "ipython")!;

		// 1. Gathered 5 parallel reads + unmarked write barrier + 2 trailing parallel reads.
		const gatherRun = ipython.execute("gather", {
			code: `import asyncio
print(await asyncio.gather(
    *[rlm.tools.read(value=f"pre{i}") for i in range(${PYTHON_TOOL_CONCURRENCY_LIMIT + 1})],
    rlm.tools.write(value="after"),
    rlm.tools.read(value="post0"),
    rlm.tools.read(value="post1"),
))`,
		});
		try {
			await Promise.all([waveFull.promise, barrierQueued.promise]);
			expect(active).toBe(PYTHON_TOOL_CONCURRENCY_LIMIT);
			expect(events.some((event) => event.startsWith("start:write"))).toBe(false);
			releaseWave.resolve();
			await writeStarted.promise;
			expect(events.some((event) => event.startsWith("start:read:post"))).toBe(false);
			releaseWrite.resolve();
			const gathered = await gatherRun;
			expect(gathered.isError, text(gathered)).toBe(false);
			expect(peak).toBe(PYTHON_TOOL_CONCURRENCY_LIMIT);
			expect(text(gathered)).toContain("'wrote:after', 'post0:after', 'post1:after'");
			const writeStart = events.indexOf("start:write:after");
			const writeEnd = events.indexOf("end:write:after");
			for (let i = 0; i <= PYTHON_TOOL_CONCURRENCY_LIMIT; i += 1) {
				expect(events.indexOf(`end:read:pre${i}`)).toBeLessThan(writeStart);
			}
			expect(writeEnd).toBeLessThan(events.indexOf("start:read:post0"));
			expect(writeEnd).toBeLessThan(events.indexOf("start:read:post1"));
		} finally {
			releaseWave.resolve();
			releaseWrite.resolve();
			await gatherRun;
		}

		// 2. Aborted wait never starts queued calls; a fresh cell proceeds cleanly.
		phase = "abort";
		acquireCount = 0;
		grantedCount = 0;
		events.length = 0;
		const controller = new AbortController();
		const abortedRun = ipython.execute(
			"abort-wait",
			{
				code: `import asyncio\nawait asyncio.gather(rlm.tools.read(value="hold"), rlm.tools.write(value="wait-w"), rlm.tools.read(value="wait-r"))`,
			},
			controller.signal,
		);
		try {
			await Promise.all([abortHeld.promise, abortQueued.promise]);
			expect(grantedCount).toBe(1);
			controller.abort();
			releaseAbort.resolve();
			const aborted = await abortedRun;
			expect(aborted.isError).toBe(true);
			expect(events.filter((event) => event.includes("wait"))).toEqual([]);
			expect(aborted.details).toMatchObject({
				calls: [
					{ id: "abort-wait/1", status: "cancelled" },
					{ id: "abort-wait/2", status: "cancelled" },
					{ id: "abort-wait/3", status: "cancelled" },
				],
			});
		} finally {
			controller.abort();
			releaseAbort.resolve();
			await abortedRun;
		}

		phase = "fresh";
		const fresh = await ipython.execute("fresh", { code: `print(await rlm.tools.read(value="only"))` });
		expect(fresh.isError, text(fresh)).toBe(false);
		expect(text(fresh).trim()).toBe("only:after");
		expect(fresh.details).toMatchObject({ calls: [{ id: "fresh/1", name: "read", status: "ok" }] });
	});

	it("Python per-request cancel evicts queued calls, aborts responsive tools, and holds barriers for stubborn tools until cell end (#392)", async () => {
		const holdGate = await createSignalGate();
		const queuedGate = await createSignalGate();
		const honorsGate = await createSignalGate();
		const stubbornGate = await createSignalGate();
		const afterBlockedGate = await createSignalGate();
		const releaseHold = deferred<void>();
		const queuedAborted = deferred<void>();
		const releaseStubborn = deferred<void>();
		const executed: string[] = [];
		let phase: "queued" | "honors" | "stubborn" = "queued";
		let acquireCount = 0;
		const originalAcquire = PythonToolScheduler.prototype.acquire;
		vi.spyOn(PythonToolScheduler.prototype, "acquire").mockImplementation(function (
			this: PythonToolScheduler,
			barrier,
			signal,
		) {
			acquireCount += 1;
			const pending = originalAcquire.call(this, barrier, signal);
			if (phase === "queued" && acquireCount === 2) {
				queuedGate.signal();
				void pending.then(
					() => {},
					() => queuedAborted.resolve(),
				);
			}
			if (phase === "stubborn" && acquireCount === 2) {
				void Promise.resolve().then(() => setImmediate(() => afterBlockedGate.signal()));
			}
			return pending;
		});
		const { session } = await makeSession((pi) => {
			pi.registerTool({
				name: "hold",
				label: "hold",
				description: "Unmarked barrier holder",
				parameters: stubSchema,
				async execute(_id, args) {
					executed.push(`hold:${args.value}`);
					holdGate.signal();
					await releaseHold.promise;
					return reply(args.value);
				},
			});
			pi.registerTool({
				name: "queued",
				label: "queued",
				description: "Unmarked queued call",
				parameters: stubSchema,
				async execute(_id, args) {
					executed.push(`queued:${args.value}`);
					return reply(args.value);
				},
			});
			pi.registerTool({
				name: "honors",
				label: "honors",
				description: "Unmarked barrier honoring abort",
				parameters: stubSchema,
				async execute(_id, args, signal) {
					executed.push(`honors:${args.value}`);
					honorsGate.signal();
					await new Promise<void>((resolve) => {
						if (signal?.aborted) return resolve();
						signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return reply("stopped");
				},
			});
			pi.registerTool({
				name: "stubborn",
				label: "stubborn",
				description: "Unmarked barrier ignoring abort",
				parameters: stubSchema,
				async execute(_id, args) {
					executed.push(`stubborn:${args.value}`);
					stubbornGate.signal();
					await releaseStubborn.promise;
					return reply("late");
				},
			});
			pi.registerTool({
				name: "after",
				label: "after",
				description: "Unmarked follow-up tool",
				parameters: stubSchema,
				async execute(_id, args) {
					executed.push(`after:${args.value}`);
					return reply(args.value);
				},
			});
		});
		session.setActiveToolsByName(["ipython", "hold", "queued", "honors", "stubborn", "after"]);
		const ipython = session.agent.state.tools.find((tool) => tool.name === "ipython")!;
		const waitGateHelper = `async def wait_gate(port):
    r, w = await asyncio.open_connection("127.0.0.1", port)
    await r.read()
    w.close()
    await w.wait_closed()`;

		try {
			// 1. Queued call is cancelled before starting and never runs.
			const queuedRun = ipython.execute("cancel-queued", {
				code: `import asyncio
${waitGateHelper}
hold_task = asyncio.create_task(rlm.tools.hold(value="h"))
await wait_gate(${holdGate.port})
queued_task = asyncio.create_task(rlm.tools.queued(value="never"))
await wait_gate(${queuedGate.port})
queued_task.cancel()
try:
    await queued_task
    print("UNEXPECTED")
except asyncio.CancelledError:
    print("queued-cancelled")
print(await hold_task)`,
			});
			try {
				await queuedAborted.promise;
				releaseHold.resolve();
				const queuedResult = await queuedRun;
				expect(queuedResult.isError, text(queuedResult)).toBe(false);
				expect(text(queuedResult)).toContain("queued-cancelled\nh");
				expect(executed).toEqual(["hold:h"]);
				expect(queuedResult.details).toMatchObject({
					calls: [
						{ id: "cancel-queued/1", name: "hold", status: "ok" },
						{ id: "cancel-queued/2", name: "queued", status: "cancelled" },
					],
				});
			} finally {
				releaseHold.resolve();
				await queuedRun;
			}

			// 2. Running call honoring abort is cancelled and a later call in the same cell proceeds.
			phase = "honors";
			acquireCount = 0;
			executed.length = 0;
			const honorsResult = await ipython.execute("cancel-honors", {
				code: `import asyncio
${waitGateHelper}
honors_task = asyncio.create_task(rlm.tools.honors(value="slow"))
await wait_gate(${honorsGate.port})
honors_task.cancel()
try:
    await honors_task
    print("UNEXPECTED")
except asyncio.CancelledError:
    print("honors-cancelled")
print(await rlm.tools.after(value="proceeded"))`,
			});
			expect(honorsResult.isError, text(honorsResult)).toBe(false);
			expect(text(honorsResult)).toContain("honors-cancelled\nproceeded");
			expect(executed).toEqual(["honors:slow", "after:proceeded"]);
			expect(honorsResult.details).toMatchObject({
				calls: [
					{ id: "cancel-honors/1", name: "honors", status: "cancelled" },
					{ id: "cancel-honors/2", name: "after", status: "ok" },
				],
			});

			// 3. Running tool ignoring abort keeps holding its barrier until cell end; next cell proceeds cleanly.
			phase = "stubborn";
			acquireCount = 0;
			executed.length = 0;
			const stubbornResult = await ipython.execute("cancel-stubborn", {
				code: `import asyncio
${waitGateHelper}
stubborn_task = asyncio.create_task(rlm.tools.stubborn(value="stuck"))
await wait_gate(${stubbornGate.port})
stubborn_task.cancel()
try:
    await stubborn_task
    print("UNEXPECTED-1")
except asyncio.CancelledError:
    print("stubborn-cancelled")
after_task = asyncio.create_task(rlm.tools.after(value="blocked"))
await wait_gate(${afterBlockedGate.port})
after_task.cancel()
try:
    await after_task
    print("UNEXPECTED-2")
except asyncio.CancelledError:
    print("after-still-blocked")`,
			});
			expect(stubbornResult.isError, text(stubbornResult)).toBe(false);
			expect(text(stubbornResult)).toContain("stubborn-cancelled\nafter-still-blocked");
			expect(executed).toEqual(["stubborn:stuck"]);
			expect(stubbornResult.details).toMatchObject({
				calls: [
					{ id: "cancel-stubborn/1", name: "stubborn", status: "cancelled" },
					{ id: "cancel-stubborn/2", name: "after", status: "cancelled" },
				],
			});

			// Ending the previous cell gave the next cell a fresh scheduler, even while stubborn is still running.
			const nextCell = await ipython.execute("after-stubborn-cell", {
				code: `print(await rlm.tools.after(value="next-cell"))`,
			});
			expect(nextCell.isError, text(nextCell)).toBe(false);
			expect(text(nextCell).trim()).toBe("next-cell");
			expect(executed).toEqual(["stubborn:stuck", "after:next-cell"]);
		} finally {
			releaseHold.resolve();
			releaseStubborn.resolve();
			holdGate.signal();
			queuedGate.signal();
			honorsGate.signal();
			stubbornGate.signal();
			afterBlockedGate.signal();
			await Promise.all([
				holdGate.close(),
				queuedGate.close(),
				honorsGate.close(),
				stubbornGate.close(),
				afterBlockedGate.close(),
			]);
		}
	});

	it("Python forwards a terminating nested result to the ipython result", async () => {
		const { session } = await makeSession((pi) => {
			pi.registerTool(stub("defer", async () => ({ ...reply("deferred"), terminate: true })));
		});
		session.setActiveToolsByName(["ipython", "defer"]);
		const ipython = session.agent.state.tools.find((tool) => tool.name === "ipython")!;
		const deferredResult = await ipython.execute("defer", { code: 'print(await rlm.tools.defer(value="x"))' });
		expect(text(deferredResult).trim()).toBe("deferred");
		expect(deferredResult.terminate).toBe(true);
		const next = await ipython.execute("next", { code: 'print("next cell")' });
		expect(next.terminate).toBeUndefined();
	});

	it("TM-24 masks nested returns before a codemode script can inspect them", async () => {
		const secret = "dummy-secret-value-0123456789abcdef";
		const { session } = await makeSession((pi) => {
			pi.registerSecretValues([{ label: "fake", value: secret }]);
			pi.registerTool(stub("echo", async () => reply(secret)));
		});
		session.setActiveToolsByName(["codemode", "echo"]);
		const result = await sessionTool(session).execute("parent", {
			code: 'const value = await tools.echo({value:"ok"}); text(value === "[fake]"); text(value);',
		});
		expect(result.isError).toBe(false);
		expect(text(result)).toContain("true\n[fake]");
		expect(text(result)).not.toContain(secret);
	});

	it("TM-08 folds only the current branch and persists completed writes including exit and deletion", async () => {
		const { session } = await makeSession();
		const manager = session.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const tool = sessionTool(session);
		await tool.execute("set", { code: 'store("k",1); exit();' });
		const entries = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "codemode-store");
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ data: { set: { k: 1 }, delete: [] } });
		expect(text(await tool.execute("load", { code: 'text(load("k"));' }))).toContain("1");
		const failed = await tool.execute("failed", { code: 'store("k",2); throw new Error("failed store");' });
		expect(failed.isError).toBe(true);
		expect(
			manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "codemode-store"),
		).toHaveLength(1);
		expect(text(await tool.execute("load", { code: 'text(load("k"));' }))).toContain("1");
		const storedLeaf = manager.getLeafId()!;
		manager.branch(root);
		expect(text(await tool.execute("branch", { code: 'text(typeof load("k"));' }))).toContain("undefined");
		manager.branch(storedLeaf);
		await tool.execute("delete", { code: 'store("k",undefined);' });
		expect(manager.getBranch().at(-1)).toMatchObject({ data: { set: {}, delete: ["k"] } });
		expect(text(await tool.execute("gone", { code: 'text(typeof load("k"));' }))).toContain("undefined");
	});

	it("TM-14 creates a fresh VM and TM-06 preserves failure when spilling fails", async () => {
		expect(text(await execute("const leaked = 1; text(leaked);"))).toContain("1");
		expect(text(await execute("text(typeof leaked);"))).toContain("undefined");
		const oldTmp = process.env.TMPDIR;
		try {
			process.env.TMPDIR = join(dir, "absent");
			const result = await execute(
				'// @options: {"max_output_tokens":0}\ntext("full text"); throw new Error("keep this error");',
			);
			expect(result.isError).toBe(true);
			expect(result.details.fullOutputPath).toBeUndefined();
			expect(text(result)).not.toContain("[Full output:");
			expect(text(result)).toContain("[Could not save the full output:");
			expect(text(result)).toContain("keep this error");
			expect(result.content[0]).toMatchObject({
				type: "text",
				text: expect.stringMatching(/^Script failed\nWall time .* seconds\nOutput:\n$/),
			});
		} finally {
			if (oldTmp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = oldTmp;
		}
	});

	it.each(["completed", "failed", "exit"])("TM-07 cancels running/queued calls when the script %s", async (end) => {
		const started = deferred<void>();
		const cancelled = deferred<void>();
		const never = deferred<AgentToolResult<unknown>>();
		const starts: string[] = [];
		const entries: unknown[] = [];
		const tool = stub(
			"pending",
			async (_id, args, signal) => {
				starts.push(args.value);
				started.resolve();
				signal!.addEventListener("abort", () => cancelled.resolve(), { once: true });
				return never.promise;
			},
			true,
		);
		const ready = stub("ready", async () => {
			await started.promise;
			return reply("ready");
		});
		try {
			const result = await execute(
				`tools.pending({value:"one"}); tools.pending({value:"two"}); await tools.ready({value:"gate"}); text("partial"); store("k",1); ${end === "failed" ? 'throw new Error("failure");' : end === "exit" ? 'exit(); text("after");' : ""}`,
				[tool, ready],
				undefined,
				entries,
			);
			await cancelled.promise;
			expect(result.isError).toBe(end === "failed");
			expect(text(result)).toContain("partial");
			expect(text(result)).not.toContain("after");
			expect(starts).toEqual(["one"]);
			expect(result.details.calls).toMatchObject([
				{ name: "pending", status: "cancelled" },
				{ name: "pending", status: "cancelled" },
				{ name: "ready", status: "ok" },
			]);
			expect(entries).toEqual(end === "failed" ? [] : [{ set: { k: 1 }, delete: [] }]);
		} finally {
			never.resolve(reply("late"));
		}
	});

	it.each([false, true])(
		"TM-09 serializes sequential tools and queued abort=%s never starts a waiting call",
		async (abort) => {
			const first = deferred<void>();
			const release = deferred<AgentToolResult<unknown>>();
			const queued = deferred<void>();
			const starts: string[] = [];
			const controller = new AbortController();
			const hostTools = [
				stub(
					"seq",
					async (_id, args) => {
						starts.push(args.value);
						if (args.value === "one") {
							first.resolve();
							return release.promise;
						}
						return reply("two");
					},
					true,
				),
			];
			const running = execute(
				'text(await Promise.all([tools.seq({value:"one"}), tools.seq({value:"two"})]));',
				hostTools,
				controller.signal,
				[],
				(update) => {
					if (update.details.calls.length === 2) queued.resolve();
				},
			);
			try {
				await first.promise;
				await queued.promise;
				expect(starts).toEqual(["one"]);
				if (abort) controller.abort();
				else release.resolve(reply("one"));
				const result = await running;
				expect(starts).toEqual(abort ? ["one"] : ["one", "two"]);
				expect(result.details.calls.map((call) => call.status)).toEqual(
					abort ? ["cancelled", "cancelled"] : ["ok", "ok"],
				);
			} finally {
				controller.abort();
				release.resolve(reply("late"));
				await running;
			}
		},
	);

	it.each([
		{ enabled: undefined, tools: undefined, active: ["codemode", "ipython", "questionnaire"] },
		{ enabled: false, tools: undefined, active: ["ipython", "questionnaire"] },
		{ enabled: true, tools: ["ipython"], active: ["ipython"] },
		{ enabled: false, tools: ["codemode"], active: ["codemode"] },
	])("TM-10 defaults and SDK lists $enabled $tools", async ({ enabled, tools, active }) => {
		const settings = SettingsManager.inMemory(enabled === undefined ? {} : { codemode: enabled });
		const setup = await makeSession(undefined, settings);
		expect(setup.session.getActiveToolNames()).toEqual(
			enabled === false ? ["ipython", "questionnaire"] : ["codemode", "ipython", "questionnaire"],
		);
		const { session } = await createAgentSession({
			...setup,
			cwd: dir,
			agentDir: dir,
			sessionManager: SessionManager.inMemory(dir),
			tools,
			includeGoals: false,
		});
		sessions.push(session);
		expect(session.getActiveToolNames()).toEqual(active);
	});

	it("TM-19 native active-tool guidelines follow activation without a kernel or model", async () => {
		const { session } = await makeSession();
		const tools = [createCodemodeToolDefinition(dir), createIpythonToolDefinition(dir)];
		for (const active of [["codemode", "ipython"], ["codemode"], ["ipython"], [], ["codemode", "ipython"]]) {
			session.setActiveToolsByName(active);
			const prompt = session.agent.state.systemPrompt;
			const lines = active.flatMap((name) => tools.find((t) => t.name === name)?.promptGuidelines ?? []);
			expect(prompt.split("# Additional Guidance\n\n")[1] ?? "").toBe(lines.map((t) => `- ${t}`).join("\n"));
			if (active.includes("ipython"))
				expect(prompt).toContain("orchestrate tools and resources in Python: use Python");
		}
	});

	it("mirrors the active Monty routing and restores the ordinary prompt when it is inactive", async () => {
		const { session } = await makeSession();
		const doc = readFileSync(new URL("../docs/monty.md", import.meta.url), "utf8");
		function block(name: string): string {
			return doc.split(`<!-- ${name}:start -->\n`)[1].split(`\n<!-- ${name}:end -->`)[0];
		}
		session.setActiveToolsByName(["ipython", "codemode"]);
		const inactive = session.agent.state.systemPrompt;
		expect(inactive).not.toContain(block("routing"));
		session.setActiveToolsByName(["ipython", "codemode", "monty"]);
		const [rlm, guidelines] = session.agent.state.systemPrompt.split("# Additional Guidance\n\n");
		const route = block("routing");
		expect(session.agent.state.tools.find((t) => t.name === "monty")?.description).toBe(block("description"));
		const mountRule =
			"Mounting the session directory or a subfolder needs no extra tool. Mounting an outside directory requires an active read, ipython, or bash tool.";
		expect(block("description")).toContain(mountRule);
		expect(doc.split("## Model-visible description")[0]).toContain(mountRule);
		expect(block("description")).toContain(route);
		expect(rlm).toContain(route);
		expect(rlm).toContain("no shell loops or heredocs");
		for (const use of ["Python skills", "data analysis", "long-running work"]) expect(guidelines).toContain(use);
		expect(guidelines).toContain(`- ${route}`);
		const codemode = createCodemodeToolDefinition(dir).promptGuidelines!;
		expect(guidelines).toContain([block("codemode-routing"), ...codemode.slice(1)].map((g) => `- ${g}`).join("\n"));
		expect(guidelines).not.toContain(codemode[0]);
		expect(rlm).not.toContain("prefer codemode when it is active");
		session.setActiveToolsByName(["ipython", "codemode"]);
		expect(session.agent.state.systemPrompt).toBe(inactive);
	});

	it("routes Monty-only batches without advertising kernel tools or packages", async () => {
		const { session } = await makeSession();
		session.setActiveToolsByName(["monty"]);
		const prompt = session.agent.state.systemPrompt;
		expect(prompt).toContain("Use monty for batches");
		expect(prompt).not.toMatch(/ipython|Pre-installed Python packages|uv pip install/i);
		expect(session.agent.state.tools[0].description).toContain("When ipython is active");
	});

	it.each(["extension", "base override"])("does not route to a %s tool named monty", async (source) => {
		const monty = stub("monty", async (_id, args) => reply(args.value));
		const { session } =
			source === "extension"
				? await makeSession((pi) => pi.registerTool(monty))
				: await makeSession(undefined, undefined, undefined, { monty });
		session.setActiveToolsByName([]);
		const baseline = session.agent.state.systemPrompt;
		session.setActiveToolsByName(["monty"]);
		expect(session.agent.state.tools.map(({ description }) => description)).toEqual(["Stub monty"]);
		expect(session.agent.state.systemPrompt).toBe(baseline);
	});

	it("leaves tools named in codemodeExcludeTools out of scripts", async () => {
		const executed: string[] = [];
		const { session } = await makeSession(
			(pi) => {
				for (const name of ["echo", "ask_user"])
					pi.registerTool({
						...stub(name, async (_id, args) => {
							executed.push(name);
							return reply(args.value);
						}),
					});
			},
			SettingsManager.inMemory({ codemodeExcludeTools: ["ask_user"] }),
		);
		session.setActiveToolsByName(["codemode", "echo", "ask_user"]);
		const result = await sessionTool(session).execute("parent", {
			code: `text(ALL_TOOLS.map((tool) => tool.name).join(",")); text(String(await describeTool("ask_user"))); text(await tools.echo({value: "ok"})); try { await tools.ask_user({value: "x"}); } catch (e) { text("blocked: " + e.message); }`,
		});
		expect(result.isError).toBe(false);
		const lines = text(result).split("\n");
		expect(lines).toEqual(expect.arrayContaining(["echo", "undefined", "ok"]));
		expect(lines.filter((line) => line.includes("ask_user"))).toEqual([expect.stringMatching(/^blocked: /)]);
		expect(executed).toEqual(["echo"]);
	});

	it("codemodeExcludeTools keeps only string names", () => {
		expect(
			SettingsManager.inMemory({
				codemodeExcludeTools: ["a", 1, null] as unknown as string[],
			}).getCodemodeExcludeTools(),
		).toEqual(["a"]);
		expect(SettingsManager.inMemory({}).getCodemodeExcludeTools()).toEqual([]);
	});

	it("TM-10 persists the boolean setting and lets project settings override global settings", async () => {
		mkdirSync(join(dir, ".prime", "agent"), { recursive: true });
		writeFileSync(join(dir, "settings.json"), '{"codemode":false}');
		expect(SettingsManager.create(dir, dir).getCodemode()).toBe(false);
		writeFileSync(join(dir, ".prime", "agent", "settings.json"), '{"codemode":true}');
		expect(SettingsManager.create(dir, dir).getCodemode()).toBe(true);
	});

	it("TM-11 keeps the exact model schema and description in the port doc; host-less execution rejects", async () => {
		const doc = readFileSync(new URL("../docs/codemode.md", import.meta.url), "utf8");
		const definition = createCodemodeToolDefinition(dir);
		for (const tool of [definition, createIpythonToolDefinition(dir)]) {
			const block = doc
				.split(`<!-- ${tool.name}-guidelines:start -->\n\`\`\`json\n`)[1]
				.split(`\n\`\`\`\n<!-- ${tool.name}-guidelines:end -->`)[0];
			expect(tool.promptGuidelines).toEqual(JSON.parse(block));
		}
		expect(doc.split("<!-- description:start -->\n")[1].split("\n<!-- description:end -->")[0]).toBe(
			definition.description,
		);
		expect(
			JSON.parse(doc.split("<!-- schema:start -->\n```json\n")[1].split("\n```\n<!-- schema:end -->")[0]),
		).toEqual(JSON.parse(JSON.stringify(definition.parameters)));
		await expect(
			wrapToolDefinition(createCodemodeToolDefinition(dir)).execute("none", { code: "text(1);" }),
		).rejects.toThrow("codemode needs an agent session");
	});

	it.each([
		["codemode", 'text(await tools.echo({value:"one"})); await tools.pending({value:"two"});'],
		["ipython", 'print(await rlm.tools.echo(value="one"))\nawait rlm.tools.pending(value="two")'],
	])("TM-19 %s records completed and cancelled calls on abort", async (name, code) => {
		const started = deferred<void>();
		const before = deferred<string>();
		const after = deferred<string>();
		const never = deferred<AgentToolResult<unknown>>();
		const { session } = await makeSession((pi) => {
			pi.on("tool_call", (event) => {
				if (event.toolName === "echo") before.resolve(event.toolCallId);
			});
			pi.on("tool_result", (event) => {
				if (event.toolName === "echo") after.resolve(event.toolCallId);
			});
			pi.registerTool(stub("echo", async () => reply("done")));
			pi.registerTool(
				stub("pending", async () => {
					started.resolve();
					return never.promise;
				}),
			);
		});
		const ends: unknown[] = [];
		const unsubscribe = session.agent.subscribe((event) => {
			if (event.type === "tool_execution_end") ends.push(event.result);
		});
		const message = {
			...assistantMsg(""),
			stopReason: "toolUse" as const,
			content: [{ type: "toolCall" as const, id: "outer", name, arguments: { code } }],
		};
		session.agent.streamFn = () => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "toolUse", message });
			stream.end();
			return stream;
		};
		const running = session.prompt("run script");
		try {
			expect(await before.promise).toBe("outer/1");
			expect(await after.promise).toBe("outer/1");
			await started.promise;
			await session.abort();
			await running;
			const messages = session.sessionManager
				.buildSessionContext()
				.messages.filter((message) => message.role === "toolResult");
			expect(messages).toHaveLength(1);
			const result = messages[0];
			if (result.role !== "toolResult") throw new Error("expected tool result");
			expect(result.isError).toBe(true);
			expect(text(result)).toContain("done");
			expect(text(result)).toContain(
				name === "codemode" ? "Script aborted:" : "Cell interrupted; any tool calls it made are not undone.",
			);
			expect(result.details).toMatchObject({
				calls: [
					{ id: "outer/1", status: "ok" },
					{ id: "outer/2", status: "cancelled" },
				],
			});
			expect(ends).toMatchObject([{ details: result.details }]);
			const tool = session.agent.state.tools.find((tool) => tool.name === name)!;
			expect(createToolDefinitionFromAgentTool(tool).abortResultGraceMs).toBe(5000);
		} finally {
			unsubscribe();
			never.resolve(reply("late"));
			await session.abort();
			await running;
		}
	});
	it("TM-21 combines checked calls, console aliases/dir/table, image, final value and branch writes", async () => {
		const { session } = await makeSession((pi) =>
			pi.registerTool(stub("echo", async (_id, args) => reply(args.value))),
		);
		session.setActiveToolsByName(["codemode", "echo"]);
		const result = await sessionTool(session).execute("combined", {
			code: 'text("first"); const log = console.info; log({a:1},undefined); console.warn("warn"); console.error("error"); console.debug("debug"); console.dir({d:2}); console.table([{t:3}]); image("data:image/png;base64,iVBORw0KGgo="); text(Array.isArray(ALL_TOOLS)); text(await describeTool("echo")); text(await tools.echo({value:"checked"})); store("k",1); 42',
		});
		expect(result.isError).toBe(false);
		expect(text(result)).toContain('first\n{"a":1} undefined\nwarn\nerror\ndebug\n{"d":2}\n[{"t":3}]\ntrue');
		expect(text(result)).toContain("Promise<string>\nchecked\n42");
		expect(result.content.filter((item) => item.type === "image")).toEqual([
			{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
		]);
		expect(session.sessionManager.getBranch().at(-1)).toMatchObject({
			customType: "codemode-store",
			data: { set: { k: 1 }, delete: [] },
		});
		const exit = await sessionTool(session).execute("exit", {
			code: 'store("exit",1); text("before"); try { exit(); } catch(e) {text("catch");} finally {text("finally");} store("bad",1); text(await tools.echo({value:"after"}));',
		});
		expect(exit.isError).toBe(false);
		expect(text(exit)).toContain("before");
		expect(text(exit)).not.toMatch(/catch|finally|after/);
		expect((exit.details as CodemodeToolDetails).calls).toEqual([]);
		expect(session.sessionManager.getBranch().at(-1)).toMatchObject({ data: { set: { exit: 1 }, delete: [] } });
	});

	it("TM-21 generated operation uses actual checked session registry and structured post-hook JSON", async () => {
		const requests: string[] = [];
		const hooks: string[] = [];
		const generated = OpenAPI.fromSpec({
			baseUrl: "http://127.0.0.1:1",
			spec: JSON.parse(readFileSync(new URL("./fixtures/codemode/openapi-faux.json", import.meta.url), "utf8")),
		});
		const operation = generated.tools.echo;
		if (!Tool.isTool(operation)) throw new Error("missing generated operation");
		const client = HttpClient.make((request, url) => {
			requests.push(url.href);
			return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ value: "native" })));
		});
		const { session } = await makeSession((pi) => {
			pi.on("tool_call", (event) => {
				hooks.push(`before:${event.toolName}`);
				return "value" in event.input && event.input.value === "block"
					? { block: true, reason: "REFUSED" }
					: undefined;
			});
			pi.on("tool_result", (event) => {
				hooks.push(`after:${event.toolName}`);
				return { content: [{ type: "text", text: '{"value":"hook-json"}' }] };
			});
		});
		const tool: AgentTool = {
			name: "openapi.echo",
			label: "echo",
			description: operation.description,
			parameters: operation.input as AgentTool["parameters"],
			execute: async (_id, args, signal) => {
				const value = await Effect.runPromise(
					operation.execute(args).pipe(Effect.provideService(HttpClient.HttpClient, client)),
					{ signal },
				);
				return reply(JSON.stringify(value));
			},
		};
		const registry: CodemodeGeneratedTool[] = [{ tool, output: operation.output ?? Schema.Unknown }];
		const host: CodemodeHost = {
			callableTools: () => [],
			generatedTools: () => registry,
			runTool: (id, name, args, signal, extra) => session.runNestedToolCall(id, name, args, signal, extra),
			storeEntries: () => [],
			appendStore: () => {
				throw new Error("unexpected store write");
			},
		};
		const directBefore = session.getActiveToolNames();
		const adapter = wrapToolDefinition(createCodemodeToolDefinition(dir, host));
		const success = await adapter.execute("op", { code: 'await tools.openapi.echo({value:"x"})' });
		expect(success.isError).toBe(false);
		expect(text(success)).toContain('{"value":"hook-json"}');
		for (const args of ["{}", '{value:"block"}']) {
			const rejected = await adapter.execute("no", { code: `await tools.openapi.echo(${args})` });
			expect(rejected.isError).toBe(true);
		}
		expect(requests).toEqual(["http://127.0.0.1:1/echo?value=x"]);
		expect(hooks).toEqual(["before:openapi.echo", "after:openapi.echo", "before:openapi.echo"]);
		expect(session.getActiveToolNames()).toEqual(directBefore);
		host.excludedTools = () => [tool.name];
		const excluded = await adapter.execute("excluded", {
			code: 'text(ALL_TOOLS); text(search({})); try {await tools.openapi.echo({value:"x"});} catch(e) {text(e.message);}',
		});
		expect(excluded.isError).toBe(false);
		expect((excluded.details as CodemodeToolDetails).calls).toEqual([]);
		expect(text(excluded)).toContain('"items":[]');
		expect(requests).toHaveLength(1);
	});

	it("TM-21 keeps user coordinates, producer refusal and aborted partial capture without store commits", async () => {
		const entries: unknown[] = [];
		const cap = await execute(
			'store("bad",1); try { const chunk = "x".repeat(8388608); console.log(chunk,chunk); } catch(e) {} text("after");',
			[],
			undefined,
			entries,
		);
		expect(cap.isError).toBe(true);
		expect(text(cap)).toContain("script output exceeded");
		expect(text(cap)).not.toContain("after");
		expect(entries).toEqual([]);
		const located = await execute('// @options: {}\ntext("before");\nmissing();');
		expect(located.details.diagnostics).toMatchObject([{ location: { line: 3, column: 1 } }]);
		const started = deferred<void>();
		const cancelled = deferred<void>();
		const controller = new AbortController();
		const pending = stub("pending", async (_id, _args, signal) => {
			started.resolve();
			return new Promise((_resolve, reject) =>
				signal!.addEventListener(
					"abort",
					() => {
						cancelled.resolve();
						reject(new Error("aborted"));
					},
					{ once: true },
				),
			);
		});
		const running = execute(
			'text("partial"); console.log("logged"); store("bad",1); await tools.pending({value:"x"});',
			[pending],
			controller.signal,
			entries,
		);
		try {
			await started.promise;
			controller.abort();
			const aborted = await running;
			await cancelled.promise;
			expect(aborted.isError).toBe(true);
			expect(text(aborted)).toContain("partial\nlogged");
			expect(aborted.details.calls).toMatchObject([{ status: "cancelled" }]);
			expect(entries).toEqual([]);
		} finally {
			controller.abort();
			await running;
		}
	});

	it("TM-21 cleanup TimeoutExceeded on native success cannot commit; ordinary warnings can", async () => {
		const entries: unknown[] = [];
		const cleanup = Deferred.makeUnsafe<void>();
		const release = Deferred.makeUnsafe<void>();
		const make = CodeMode.make;
		const spy = vi.spyOn(CodeMode, "make").mockImplementation((options) => {
			expect(options?.limits).not.toHaveProperty("maxOutputBytes");
			const runtime = make({
				...options,
				tools: {
					slow: Tool.make({
						description: "cleanup",
						input: Schema.Struct({}),
						output: Schema.String,
						execute: () =>
							Effect.never.pipe(
								Effect.onInterrupt(() =>
									Effect.andThen(Deferred.succeed(cleanup, undefined), Deferred.await(release)),
								),
							),
					}),
				},
			});
			return {
				...runtime,
				execute: (code) =>
					Effect.gen(function* () {
						const fiber = yield* Effect.forkChild(runtime.execute(code));
						yield* Deferred.await(cleanup);
						yield* TestClock.adjust(20);
						yield* Deferred.succeed(release, undefined);
						return yield* Fiber.join(fiber);
					}).pipe(Effect.provide(TestClock.layer())),
			};
		});
		const timedOut = await execute(
			'// @options: {"timeout_ms":10}\ntext("kept"); store("bad",1); tools.slow({}); 42',
			[],
			undefined,
			entries,
		);
		expect(timedOut.details.diagnostics).toMatchObject([{ kind: "TimeoutExceeded" }]);
		expect(text(timedOut)).toContain("kept\n42");
		expect(timedOut.isError).toBe(true);
		expect(entries).toEqual([]);
		spy.mockImplementation((options) =>
			make({
				...options,
				tools: {
					fail: Tool.make({
						description: "ordinary warning",
						input: Schema.Struct({}),
						output: Schema.String,
						execute: () => Effect.fail(new Error("ordinary warning")),
					}),
				},
			}),
		);
		const warning = await execute('store("good",1); tools.fail({}); 42', [], undefined, entries);
		expect(warning.isError).toBe(false);
		expect(warning.details.diagnostics).toMatchObject([{ kind: "ToolFailure" }]);
		expect(entries).toEqual([{ set: { good: 1 }, delete: [] }]);
	});

	it("TM-02 native search, namespaces, pagination and aliases keep canonical effects", async () => {
		const tools = [
			stub("math.add", async () => reply("sum")),
			stub("math.sub", async () => reply("difference")),
			stub("my-tool", async () => reply("dash")),
			stub("my_tool", async () => reply("exact")),
			stub("search", async () => reply("Prime search")),
		];
		const result = await execute(
			'text(search({namespace:"math",limit:1})); text(search({namespace:"math",offset:1,limit:1})); text(search({query:"my-tool"})); text(toolExpression("my-tool")); text(searchSignature()); text(await tools.my_tool({value:"x"})); text(await tools["my-tool"]({value:"x"})); text(await tools.search({value:"x"})); text(ALL_TOOLS.map(t=>t.name)); text(search({query:"math_add"})); await tools.math.add({value:"x"});',
			tools,
		);
		expect(result.isError).toBe(false);
		expect(text(result)).toContain('"remaining":1');
		expect(text(result)).toContain('tools["my-tool"]');
		expect(text(result)).toContain("exact\ndash\nPrime search");
		expect(text(result)).not.toContain("math_add");
		expect(result.details.calls.map((call) => call.name)).toEqual(["my_tool", "my-tool", "search", "math.add"]);
		expect(result.details.toolCalls).toHaveLength(8);
		const duplicate = await execute('text("no effect");', [tools[0], tools[0]]);
		expect(duplicate.isError).toBe(true);
		expect(text(duplicate)).toContain("Ambiguous canonical");
		const prefix = await execute('text("no effect");', [stub("math", async () => reply("root")), tools[0]]);
		expect(prefix.isError).toBe(true);
		expect(prefix.details.calls).toEqual([]);
	});

	it("TM-03 returns native values and preserves user locations with bootstrap and options", async () => {
		for (const [code, value] of [
			["42", 42],
			['return "explicit";', "explicit"],
			["undefined", null],
			["return null;", null],
			['RegExp.escape("a+b")', "\\x61\\+b"],
			["crypto.randomUUID().length", 36],
		] as const) {
			const result = await execute(code);
			expect(result.isError).toBe(false);
			expect(result.content.slice(1)).toEqual(value === null ? [] : [{ type: "text", text: value.toString() }]);
		}
		const parse = await execute("// @options: {}\nconst = ;");
		expect(parse.isError).toBe(true);
		expect(text(parse)).toContain("(2:");
		const unsupported = await execute("class Example {}");
		expect(unsupported.isError).toBe(true);
		expect(unsupported.details.diagnostics).toMatchObject([{ kind: "UnsupportedSyntax", location: { line: 1 } }]);
	});

	it("TM-05 store copies, quotas, invalid helper inputs and timeout cannot persist failure", async () => {
		const entries: unknown[] = [];
		const set = await execute(
			'store("k",{n:1}); const copy = load("k"); copy.n = 2; text(load("k")); store("max","x".repeat(262142));',
			[],
			undefined,
			entries,
		);
		expect(set.isError).toBe(false);
		expect(text(set)).toContain('{"n":1}');
		expect(entries).toHaveLength(1);
		for (const code of [
			'store("tooBig","x".repeat(262143));',
			"store(1,1);",
			"load(1);",
			'image({type:"text",text:"no"});',
			'image("data:image/png;base64,AAAA");',
			"describeTool(1);",
			"toolExpression(1);",
		]) {
			const rejected = await execute(code, [], undefined, entries);
			expect(rejected.isError).toBe(true);
			expect(entries).toHaveLength(1);
		}
		const total = await execute('for (let i=0;i<4;i++) store(String(i),"x".repeat(262142));', [], undefined, entries);
		expect(total.isError).toBe(true);
		expect(text(total)).toContain("store is full");
		const boundary: unknown[] = [];
		const full = await execute(
			'for(let i=0;i<4;i++) store(String(i),"x".repeat(262141)); exit();',
			[],
			undefined,
			boundary,
		);
		expect(full.isError).toBe(false);
		const beyond = await execute('store("extra",1);', [], undefined, boundary);
		expect(beyond.isError).toBe(true);
		expect(boundary).toHaveLength(1);
		const timeout = await execute(
			'// @options: {"timeout_ms":10}\ntext("partial"); store("bad",1); while(true) {}',
			[],
			undefined,
			entries,
		);
		expect(timeout.isError).toBe(true);
		expect(text(timeout)).toContain("partial");
		expect(entries).toHaveLength(1);
	});
	it("TM-04 unmarked native interruption is never a successful exit", async () => {
		const make = CodeMode.make;
		vi.spyOn(CodeMode, "make").mockImplementation((options) => {
			const runtime = make(options);
			return { ...runtime, execute: (code) => Effect.andThen(runtime.execute(code), Effect.interrupt) };
		});
		const entries: unknown[] = [];
		const result = await execute('text("kept"); store("bad",1);', [], undefined, entries);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("kept");
		expect(entries).toEqual([]);
	});
	it("TM-06 producer character/item boundaries reject only the next output operation", async () => {
		const accepted = await execute('"x".repeat(16777216)');
		expect(accepted.isError).toBe(false);
		expect(accepted.details).not.toHaveProperty("native");
		expect(readFileSync(accepted.details.fullOutputPath!, "utf8")).toHaveLength(16777216);
		const items = await execute('for(let i=0;i<100000;i++) console.log("");');
		expect(items.isError).toBe(false);
		const excess = await execute('for(let i=0;i<100001;i++) console.log("");');
		expect(excess.isError).toBe(true);
		expect(text(excess)).toContain("script output exceeded");
	});
});
