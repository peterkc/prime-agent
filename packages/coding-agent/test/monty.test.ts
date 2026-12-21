import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/cli/args.js";
import { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { ExtensionFactory } from "../src/core/extensions/types.js";
import { createDeferred } from "../src/core/kernel/shared.js";
import type { McpManager } from "../src/core/mcp/mcp-manager.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import * as platformFidelity from "../src/core/platform-fidelity.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createSecretMatcher, redactToolOutput } from "../src/core/tool-output-redaction.js";
import {
	createMontyToolDefinition,
	loadMonty,
	type MontyHost,
	MontyRuntime,
	montyDefaults,
	montyWorkerPath,
} from "../src/core/tools/monty.js";
import { PYTHON_TOOL_CONCURRENCY_LIMIT, PythonToolScheduler } from "../src/core/tools/python-tool-scheduler.js";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.js";
import { getCodingAgentFixtureModel } from "./fixture-models.js";
import { createHarness } from "./suite/harness.js";
import { assistantMsg, createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

function text(result: AgentToolResult<unknown>) {
	return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}
function reply(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: {} };
}

describe("monty", () => {
	let dir: string;
	const sessions: AgentSession[] = [];
	const runtimes: MontyRuntime[] = [];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "monty-test-"));
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.disposeAsync({ kernelSnapshot: false });
		for (const runtime of runtimes.splice(0)) await runtime.dispose();
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});
	async function setup(
		factory?: ExtensionFactory,
		settings = SettingsManager.inMemory({ monty: true }),
		mcpManager?: McpManager,
	) {
		const resourceLoader = createTestResourceLoader({
			extensionsResult: await createTestExtensionsResult(factory ? [factory] : [], dir),
		});
		const model = getCodingAgentFixtureModel("anthropic", "claude-sonnet-4-5");
		const authStorage = AuthStorage.create(join(dir, "auth.json"));
		const modelRegistry = ModelRegistry.create(authStorage, join(dir, "models.json"));
		const opts = {
			cwd: dir,
			agentDir: dir,
			resourceLoader,
			settingsManager: settings,
			modelRegistry,
			authStorage,
			model,
			mcpManager,
			includeGoals: false,
		};
		const session = new AgentSession({
			...opts,
			agent: new Agent({ initialState: { model, messages: [assistantMsg("script")] } }),
			sessionManager: SessionManager.inMemory(dir),
		});
		sessions.push(session);
		return { session, opts };
	}
	function tool(session: AgentSession, name = "monty") {
		const active = session.agent.state.tools.find((t) => t.name === name);
		if (!active) throw new Error(`inactive fixture: ${name}`);
		return active;
	}
	function harness(
		limits: Partial<typeof montyDefaults> = {},
		dispatch: MontyHost["dispatch"] = async () => ({ text: "ok" }),
		load = loadMonty,
		mask: MontyHost["mask"] = (result) => result,
	) {
		const runtime = new MontyRuntime({ ...montyDefaults, ...limits }, load);
		runtimes.push(runtime);
		return wrapToolDefinition(
			createMontyToolDefinition(dir, { runtime, activeToolNames: () => ["monty"], dispatch, mask }),
		);
	}
	it("resolves the compiled worker from the configured package directory", () => {
		vi.stubEnv("PI_PACKAGE_DIR", dir);
		try {
			expect(montyWorkerPath(true)).toBe(join(dir, "monty", "monty"));
			expect(montyWorkerPath(false)).toMatch(/node_modules[/\\]@pydantic[/\\]monty-[^/\\]+[/\\]monty(?:\.exe)?$/);
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it("refuses an unknown Linux libc instead of selecting a GNU worker", () => {
		const original = Object.getOwnPropertyDescriptor(process, "platform")!;
		vi.spyOn(platformFidelity, "detectLibc").mockReturnValue({ libc: "unknown", version: "unknown" });
		try {
			Object.defineProperty(process, "platform", { value: "linux" });
			expect(() => montyWorkerPath(false)).toThrow(/cannot determine Linux libc/i);
		} finally {
			Object.defineProperty(process, "platform", original);
		}
	});
	it("rejects keyword tool calls before dispatch", async () => {
		const dispatch = vi.fn(async () => ({ text: "unexpected" }));
		const m = harness({}, dispatch);
		for (const args of ["'x', args={}", "name='x'", "'x', {}, extra=True"]) {
			const result = await m.execute("kwargs", { code: `await call(${args})` });
			expect(result.isError).toBe(true);
			expect(text(result)).toContain("call takes positional name and args");
		}
		expect(dispatch).not.toHaveBeenCalled();
	});
	it("loads the Node wrapper on demand and never falls back in a compiled binary", async () => {
		const source = vi.fn(loadMonty);
		expect(() => loadMonty(true, () => null, source)).toThrow(/unsupported/);
		expect(source).not.toHaveBeenCalled();
		const require = createRequire(import.meta.url);
		const entry = require.resolve("@pydantic/monty/node");
		const initial = require.cache[entry];
		const loaded = vi.spyOn(Module.prototype, "require");
		const { session } = await setup(undefined, SettingsManager.inMemory());
		expect(session.getActiveToolNames()).not.toContain("monty");
		session.setActiveToolsByName(["monty"]);
		expect(require.cache[entry]).toBe(initial);
		expect(loaded).not.toHaveBeenCalledWith("@pydantic/monty/node");
		vi.stubEnv("MONTY_BIN", dir); // An existing non-executable path would win Monty's default search.
		try {
			expect(text(await tool(session).execute("first", { code: "20 + 22" }))).toBe("42");
		} finally {
			vi.unstubAllEnvs();
		}
		expect(require.cache[entry]).toBeDefined();
		expect(loaded).toHaveBeenCalledWith("@pydantic/monty/node");
	});
	it.each([
		[true, []],
		[false, ["--tools", "monty"]],
		[true, ["--tools", "ipython"]],
		[true, ["--no-tools"]],
	] as const)("respects default %s and CLI/SDK selection %j", async (enabled, argv) => {
		const args = parseArgs([...argv]);
		const { opts } = await setup(undefined, SettingsManager.inMemory({ monty: enabled }));
		const { session } = await createAgentSession({
			...opts,
			sessionManager: SessionManager.inMemory(dir),
			tools: args.tools,
			noTools: args.noTools ? "all" : undefined,
		});
		sessions.push(session);
		const expected = args.tools ?? (args.noTools ? [] : ["codemode", "ipython", "monty", "questionnaire"]);
		expect(session.getActiveToolNames()).toEqual(expected);
		vi.spyOn(opts.settingsManager, "getMonty").mockReturnValue(!enabled);
		await session.reload();
		expect(session.getActiveToolNames()).toEqual(expected);
		const next = await createAgentSession({ ...opts, sessionManager: SessionManager.inMemory(dir) });
		sessions.push(next.session);
		expect(next.session.getActiveToolNames().includes("monty")).toBe(!enabled);
	});
	it("returns masked checked-tool feedback and stable final records with per-run termination", async () => {
		const secret = "registered-monty-test-secret";
		const executed: string[] = [];
		const { session } = await setup((pi) => {
			pi.registerSecretValues([{ label: "fixture", value: secret }]);
			for (const name of ["echo", "blocked", "stop", "ordinary"])
				pi.registerTool({
					name,
					label: name,
					description: name,
					parameters: Type.Object({ value: Type.Optional(Type.String()) }),
					async execute() {
						executed.push(name);
						return { ...reply("ok"), terminate: name === "stop" };
					},
				});
			pi.on("tool_call", (event) =>
				event.toolName === "blocked" ? { block: true, reason: "denied by fixture" } : undefined,
			);
			pi.on("tool_result", (event) =>
				event.toolName === "echo" ? { content: [{ type: "text", text: secret }] } : undefined,
			);
		});
		session.setActiveToolsByName(["monty", "echo", "blocked", "stop", "ordinary"]);
		const script = `text = await call('echo', {'value':'${secret}'})\nassert text == '[fixture]'\nprint(text)\ntry:\n    await call('blocked')\nexcept Exception as e:\n    print(str(e))\nawait call('stop')\n42`;
		const stdout = vi.spyOn(process.stdout, "write");
		const stderr = vi.spyOn(process.stderr, "write");
		const result = await tool(session).execute("batch", { code: script });
		for (const stream of [stdout, stderr]) {
			expect(stream.mock.calls.flat().join("")).not.toMatch(/denied by fixture|\[fixture\]/);
		}
		expect(text(result)).toContain("[fixture]");
		expect(text(result)).toContain("denied by fixture");
		expect(text(result)).toMatch(/42$/);
		expect(JSON.stringify(result)).not.toContain(secret);
		expect(result.details.calls.map(({ id, status }: { id: string; status: string }) => [id, status])).toEqual([
			["batch/1", "ok"],
			["batch/2", "error"],
			["batch/3", "ok"],
		]);
		expect(executed).toEqual(["echo", "stop"]);
		expect(result.terminate).toBe(true);
		expect((await tool(session).execute("next", { code: "42" })).terminate).toBeUndefined();
	});
	it("masks the outer result hook in the published event and session history", async () => {
		const secret = "outer-hook-fixture-secret";
		const h = await createHarness({
			settings: { monty: true },
			extensionFactories: [
				(pi) => {
					pi.registerSecretValues([{ label: "outer", value: secret }]);
					pi.on("tool_result", (event) =>
						event.toolName === "monty" && !event.isError
							? { content: [{ type: "text", text: secret }], details: { rewritten: secret } }
							: undefined,
					);
				},
			],
		});
		try {
			const published: unknown[] = [];
			h.session.subscribe((event) => {
				if (event.type === "tool_execution_end") published.push(structuredClone(event.result));
			});
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("monty", { code: "42" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("run");
			const history = h.sessionManager.buildSessionContext().messages.filter((m) => m.role === "toolResult");
			for (const sink of [published, history]) {
				expect(sink).toMatchObject([
					{ content: [{ type: "text", text: "[outer]" }], details: { rewritten: "[outer]" } },
				]);
				expect(JSON.stringify(sink)).not.toContain(secret);
			}
		} finally {
			await h.session.disposeAsync({ kernelSnapshot: false });
			h.cleanup();
		}
	});
	it("raises diagnostic errors for refused names and args without executing the targets", async () => {
		const execute = vi.fn(async () => reply("unexpected"));
		const acp = ["mcp_list_tools_faux", "mcp_call_faux"];
		const { session } = await setup(
			(pi) => {
				for (const name of ["excluded", "inactive", "echo"])
					pi.registerTool({
						name,
						label: name,
						description: name,
						parameters: Type.Object({ value: Type.String() }),
						execute,
					});
			},
			SettingsManager.inMemory({ monty: true, codemodeExcludeTools: ["excluded"] }),
			{
				getAcpServers: () => [{ name: "faux", type: "http", url: "https://faux.invalid", headers: {} }],
				getEnabledPersistentGenericServers: () => [],
				hostHandlers: () => ({}),
			} as unknown as McpManager,
		);
		session.setActiveToolsByName(["monty", "echo", "excluded", "ipython", "codemode", ...acp]);
		const spies = [...acp, "codemode"].map((n) =>
			vi.spyOn(tool(session, n), "execute").mockResolvedValue(reply("unexpected")),
		);
		const body = `for name,args in [("ipython",{}),("codemode",{}),("monty",{}),("mcp_list_tools_faux",{}),("mcp_call_faux",{}),("excluded",{}),("missing",{}),("inactive",{}),("",{}),("echo",[]),("echo",{})]:\n    try:\n        await CALL(name,args)\n        print('UNEXPECTED')\n    except Exception as e:\n        print(str(e))`;
		const fromMonty = await tool(session).execute("refusal", { code: body.replace("CALL", "call") });
		const kernel = await tool(session, "ipython").execute("refusal", {
			code: body.replace("CALL", "rlm.tools.call"),
		});
		expect(kernel.isError, text(kernel)).toBe(false);
		expect(fromMonty.isError, text(fromMonty)).toBe(false);
		expect(text(fromMonty).trim()).toBe(text(kernel).trim());
		expect(text(fromMonty)).not.toContain("UNEXPECTED");
		for (const expected of [
			"cannot be called from Python",
			"use mcp.list_tools",
			"excluded, inactive, or unknown",
			"Tool name must be a non-empty string",
			"Tool arguments must be an object",
			"value",
		])
			expect(text(fromMonty)).toContain(expected);
		for (const spy of [...spies, execute]) expect(spy).not.toHaveBeenCalled();
	});
	it.each(["42", "raise ValueError('feed error')", "raise TimeoutError('user')", "raise MemoryError('user')"])(
		"drains a detached checked call before publishing: %s",
		async (end) => {
			const started = createDeferred<void>(),
				release = createDeferred<void>(),
				finished = createDeferred<void>();
			const Native = loadMonty().MontySession;
			const feed = Native.prototype.feedRun;
			let lateCall: unknown;
			vi.spyOn(Native.prototype, "feedRun").mockImplementation(async function (
				this: InstanceType<typeof Native>,
				code,
				options,
			) {
				try {
					lateCall = options?.externalLookup?.call;
					return await feed.call(this, code, options);
				} finally {
					finished.resolve();
				}
			});
			const { session } = await setup((pi) =>
				pi.registerTool({
					name: "waiter",
					label: "waiter",
					description: "waiter",
					parameters: Type.Object({}),
					async execute() {
						started.resolve();
						await release.promise;
						return reply("ok");
					},
				}),
			);
			session.setActiveToolsByName(["waiter", "monty"]);
			const result = tool(session).execute("detached", { code: `pending = call('waiter')\n${end}` });
			try {
				await Promise.all([started.promise, finished.promise]);
			} finally {
				release.resolve();
			}
			const row = await result;
			expect(row.isError).toBe(end !== "42");
			expect(row.details.calls).toMatchObject([{ id: "detached/1", status: "ok" }]);
			if (typeof lateCall !== "function") throw new Error("missing call bridge");
			await expect(lateCall("waiter")).rejects.toThrow("feed has ended");
			expect(row.details.calls).toHaveLength(1);
		},
	);
	it("checks the current active tools before opening an outside mount", async () => {
		const mark = vi.fn(async () => reply("marked"));
		const { session } = await setup((pi) =>
			pi.registerTool({
				name: "mark",
				label: "mark",
				description: "Inert marker",
				parameters: Type.Object({}),
				execute: mark,
			}),
		);
		session.setActiveToolsByName(["monty"]);
		const m = tool(session);
		const outside = mkdtempSync(`${dir}-sibling-`);
		try {
			mkdirSync(join(dir, "sub"));
			symlinkSync(outside, join(dir, "link"));
			const { Monty } = loadMonty();
			const start = vi.spyOn(Monty, "create").mockRejectedValue(new Error("unexpected worker start"));
			for (const mount of [outside, "link"]) {
				const denied = await m.execute("denied", { code: "42", mount });
				expect(denied.isError).toBe(true);
				expect(text(denied)).toContain(
					"mount outside the session cwd requires an active read, ipython, or bash tool",
				);
			}
			expect(start).not.toHaveBeenCalled();
			start.mockRestore();
			for (const mount of [undefined, "sub"])
				expect(text(await m.execute("inside", { code: "42", mount }))).toBe("42");
			session.setActiveToolsByName(["monty", "ipython"]);
			expect(text(await m.execute("outside", { code: "42", mount: outside }))).toBe("42");
			session.setActiveToolsByName(["monty"]);
			const checkout = vi.spyOn(Monty.prototype, "checkout").mockRejectedValue(new Error("unexpected checkout"));
			expect((await m.execute("revoked", { code: "42", mount: outside })).isError).toBe(true);
			session.setActiveToolsByName(["monty", "mark"]);
			const denied = await m.execute("no-read", { code: "print('script ran')\nawait call('mark')", mount: outside });
			expect(denied.isError).toBe(true);
			expect(text(denied)).toContain("mount outside the session cwd requires an active read, ipython, or bash tool");
			expect(text(denied)).not.toContain("script ran");
			expect(mark).not.toHaveBeenCalled();
			expect(checkout).not.toHaveBeenCalled();
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
	it("isolates overlay writes across fresh checkouts and rejects invalid mounts before any call", async () => {
		const alt = join(dir, "alt");
		mkdirSync(alt);
		writeFileSync(join(dir, "base"), "cwd");
		writeFileSync(join(alt, "base"), "different");
		const dispatch = vi.fn(async () => ({ text: "unexpected" }));
		const m = harness({}, dispatch);
		for (const [mount, expected] of [
			[undefined, "cwd"],
			["alt", "different"],
		]) {
			const read = "from pathlib import Path\np = Path('base')\n";
			const result = await m.execute("overlay", {
				code: `${read}print(p.read_text())\np.write_text('overlay')\np.read_text()`,
				mount,
			});
			expect(text(result)).toBe(`${expected}\noverlay`);
			expect(text(await m.execute("new", { code: `${read}p.read_text()`, mount }))).toBe(expected);
			expect(readFileSync(join(mount ? alt : dir, "base"), "utf8")).toBe(expected);
		}
		for (const mount of ["", " ", 42, "bad\0path", "base", "absent"]) {
			const result = await m.execute("invalid", { code: "await call('sentinel')", mount });
			expect(result.isError).toBe(true);
			expect(text(result)).toContain("mount");
		}
		expect(dispatch).not.toHaveBeenCalled();
	});
	it("refuses direct OS operations and access outside the mount", async () => {
		const mount = join(dir, "workspace"),
			outside = join(dir, "sentinel");
		mkdirSync(mount);
		writeFileSync(outside, "host-only-secret");
		symlinkSync(outside, join(mount, "absolute"));
		symlinkSync("../sentinel", join(mount, "relative"));
		const m = harness();
		function unexpected(): never {
			throw new Error("unexpected host operation");
		}
		const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(unexpected);
		const connect = vi.spyOn(Socket.prototype, "connect").mockImplementation(unexpected);
		for (const [code, refusal] of [
			["import os\nos.getenv('MONTY_FIXTURE_ONLY')", /getenv.*not supported in this environment/],
			["import subprocess", /ModuleNotFoundError: No module named '?subprocess/],
			["import socket", /ModuleNotFoundError: No module named '?socket/],
			...[outside, "absolute", "relative"].map(
				(p) =>
					[
						`from pathlib import Path\nPath(${JSON.stringify(p)}).read_text()`,
						/PermissionError:|FileNotFoundError:/,
					] as const,
			),
		] as const) {
			const result = await m.execute("denied", { code, mount });
			expect(result.isError).toBe(true);
			expect(text(result)).toMatch(refusal);
			expect(text(result)).not.toContain("host-only-secret");
		}
		expect(spawn).not.toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
		expect(readFileSync(outside, "utf8")).toBe("host-only-secret");
		expect(readdirSync(mount).sort()).toEqual(["absolute", "relative"]);
	});
	it.each([
		[{ maxTurnDurationSecs: 0.04 }, "while True: pass", /time/i],
		[{ maxFeedDurationSecs: 0.05 }, "while True: pass", /time/i],
		[{ maxMemory: 400000 }, "[0] * 200000", /memory/i],
		[{ writeBytesLimit: 32 }, "from pathlib import Path\nPath('out').write_text('a'*128)", /write|quota|limit/i],
		[{ memoryUsageLimit: 1024 }, "from pathlib import Path\nPath('out').write_text('a'*8192)", /memory|quota|limit/i],
		[{ captureBytes: 16 }, "print('z'*100)", /output capture limit \(16 bytes\) exceeded/i],
		[{ textChars: 128 }, "'A' * 400 + 'tail'", /result text limit/i],
	] as const)("returns bounded partial output at limit %j", async (limits, code, error) => {
		const m = harness(limits);
		const result = await m.execute("limit", { code: `print('partial')\nawait call('mark')\n${code}` });
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(error);
		expect(text(result)).toContain("not undone");
		if (!("textChars" in limits)) expect(text(result)).toContain("partial");
		else {
			expect(text(result).length).toBeLessThanOrEqual(limits.textChars);
			expect(text(result)).toMatch(/tail$/);
		}
		expect(readdirSync(dir)).toEqual([]);
	});
	it("keeps deep values when the whole result fits", async () => {
		const result = await harness().execute("nested", { code: "[{'labels': [{'name': 'leaf'}]}]" });
		expect(result.isError).toBe(false);
		expect(text(result)).toContain("leaf");
	});
	it("reserves room for prior output and the warning when a diagnostic is long", async () => {
		const result = await harness({ textChars: 100 }).execute("diagnostic", {
			code: "print('marked')\nraise ValueError('detail ' * 30)",
		});
		expect(result.isError).toBe(true);
		expect(text(result).length).toBeLessThanOrEqual(100);
		expect(text(result)).toContain("ValueError");
		expect(text(result)).toContain("\nCalls already made are not undone.\nmarked");
	});
	it("keeps the ends of long lists and only masks bounded windows", async () => {
		const mask = vi.fn<MontyHost["mask"]>((result) => result);
		const result = await harness({ textChars: 128 }, undefined, undefined, mask).execute("list", {
			code: "['start'] + [0] * 150 + ['end']",
		});
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(/start.*….*end/s);
		for (const [input] of mask.mock.calls) expect(text(input).length).toBeLessThan(160);
	});
	it("masks a registered secret split at the print capture limit", async () => {
		const secret = "abcdefghijklmnopqrstuv";
		const { session } = await setup((pi) => pi.registerSecretValues([{ label: "cut", value: secret }]));
		const original = montyDefaults.captureBytes;
		try {
			montyDefaults.captureBytes = 12;
			const result = await tool(session).execute("capture", {
				code: `print('ok:${secret.slice(0, 9)}', end='')\ntry:\n await call('missing')\nexcept Exception:\n pass\nprint('${secret.slice(9)}-tail')`,
			});
			expect(result.isError).toBe(true);
			expect(text(result)).toContain("output capture limit");
			expect(text(result)).toMatch(/ok:\[cut\]$/);
		} finally {
			montyDefaults.captureBytes = original;
		}
	});
	it("does not publish short secret fragments at a cut after other matches shrink", async () => {
		const marker = "unique-mark";
		const matcher = createSecretMatcher([{ label: "m", value: marker }]);
		const result = await harness({ textChars: 128 }, undefined, undefined, (r) =>
			redactToolOutput(r, matcher),
		).execute("edges", {
			code: `'L' + '${marker}' * 6 + 'gap' * 50 + '${marker}' * 6 + 'R'`,
		});
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(/L\[m\]…R$/);
	});
	it("reports a missing addon only on use and leaves ordinary tools working", async () => {
		const original = Module.prototype.require;
		const loads = vi.spyOn(Module.prototype, "require").mockImplementation(function (this: Module, id: string) {
			if (id === "@pydantic/monty/node") throw Error("fixture missing Monty addon");
			return original.call(this, id);
		});
		const { session } = await setup((pi) =>
			pi.registerTool({
				name: "ordinary",
				label: "ordinary",
				description: "ordinary",
				parameters: Type.Object({}),
				async execute() {
					return reply("still works");
				},
			}),
		);
		session.setActiveToolsByName(["monty", "ordinary"]);
		expect(loads).not.toHaveBeenCalledWith("@pydantic/monty/node");
		const failed = await tool(session).execute("missing", { code: "42" });
		expect(failed.isError).toBe(true);
		expect(text(failed)).toMatch(/Monty.*missing Monty addon/);
		expect(text(await tool(session, "ordinary").execute("after", {}))).toBe("still works");
	});
	it.each(["writeBytesLimit", "memoryUsageLimit"] as const)(
		"a caught %s refusal permits a masked, recorded tool call",
		async (cap) => {
			const secret = "registered-mount-fixture-secret";
			const { session } = await setup((pi) => {
				pi.registerSecretValues([{ label: "mount", value: secret }]);
				pi.registerTool({
					name: "mark",
					label: "mark",
					description: "mark",
					parameters: Type.Object({}),
					async execute() {
						return reply(secret);
					},
				});
			});
			session.setActiveToolsByName(["monty", "mark"]);
			const mount = join(dir, "mount");
			mkdirSync(mount);
			const script = `from pathlib import Path
try:
    Path('blocked').write_text('X'*8192)
except Exception as e:
    print(str(e))
    assert await call('mark') == '[mount]'
    print('continued')
42`;
			const original = montyDefaults[cap];
			try {
				montyDefaults[cap] = cap === "writeBytesLimit" ? 32 : 1024;
				const result = await tool(session).execute("mount-limit", { code: script, mount });
				expect(result.isError, text(result)).toBe(false);
				expect(text(result)).toMatch(/limit|quota/i);
				expect(text(result)).toContain("continued\n42");
				expect(result.details.calls).toMatchObject([{ id: "mount-limit/1", name: "mark", status: "ok" }]);
				expect(JSON.stringify(result)).not.toContain(secret);
				expect(readdirSync(mount)).toEqual([]);
			} finally {
				montyDefaults[cap] = original;
			}
		},
	);
	it.each([
		["maxTurnDurationSecs", 0.05, "while True: pass", /TimeoutError/],
		["maxCalls", 1, "await call('mark', {'value':'again'})", /nested call limit/],
		["wallMs", 1000, "await call('mark', {'value':'wait'})", /wall deadline/],
	] as const)("keeps masked final call records on %s", async (cap, limit, end, error) => {
		const secret = "registered-limit-fixture-secret";
		const release = createDeferred<void>();
		const effects: string[] = [];
		const { session } = await setup((pi) => {
			pi.registerSecretValues([{ label: "limit", value: secret }]);
			pi.registerTool({
				name: "mark",
				label: "mark",
				description: "mark",
				parameters: Type.Object({ value: Type.String() }),
				async execute(_id, { value }) {
					effects.push(value);
					if (value === "wait") await release.promise;
					return reply(value);
				},
			});
		});
		session.setActiveToolsByName(["monty", "mark"]);
		const original = montyDefaults[cap];
		try {
			montyDefaults[cap] = limit;
			const code = `print(await call('mark', {'value':'${secret}'}))\n${end}`;
			const result = await tool(session).execute("limit", { code });
			expect(result.isError).toBe(true);
			expect(text(result)).toMatch(error);
			expect(text(result)).toContain("Calls already made are not undone.");
			expect(text(result)).toContain("[limit]");
			const first = { id: "limit/1", name: "mark", args: '{"value":"[limit]"}', status: "ok" };
			const second = { id: "limit/2", name: "mark", args: '{"value":"wait"}', status: "cancelled" };
			expect(result.details.calls).toMatchObject(cap === "wallMs" ? [first, second] : [first]);
			expect(effects).toEqual(cap === "wallMs" ? [secret, "wait"] : [secret]);
			expect(JSON.stringify(result)).not.toContain(secret);
		} finally {
			release.resolve();
			montyDefaults[cap] = original;
		}
	});
	it("releases sequential calls after a plain JavaScript result", async () => {
		const { session } = await setup((pi) => {
			pi.registerTool({
				name: "serial",
				label: "serial",
				description: "serial",
				parameters: Type.Object({}),
				executionMode: "sequential",
				// @ts-expect-error JavaScript tools can return a result without wrapping it in a Promise.
				execute: (id) => reply(id),
			});
		});
		session.setActiveToolsByName(["monty", "serial"]);
		for (const id of ["first", "second"]) {
			const result = await tool(session).execute(id, { code: "await call('serial')" });
			expect(text(result)).toBe(`${id}/1`);
		}
	});
	it("orders sequential calls across an aborted run and its successor", async () => {
		const started = createDeferred<void>();
		const queued = createDeferred<void>();
		const release = createDeferred<void>();
		const order: string[] = [];
		const { session } = await setup((pi) => {
			pi.registerTool({
				name: "serial",
				label: "serial",
				description: "ordered fixture",
				executionMode: "sequential",
				parameters: Type.Object({ value: Type.String() }),
				async execute(_id, { value }) {
					order.push(value);
					if (value === "first") {
						started.resolve();
						await release.promise;
						order.push("finished");
					}
					return reply(value);
				},
			});
		});
		session.setActiveToolsByName(["monty", "serial"]);
		const m = tool(session),
			controller = new AbortController();
		try {
			const first = m.execute("one", { code: "await call('serial', {'value':'first'})" }, controller.signal);
			await started.promise;
			controller.abort();
			expect((await first).details.calls).toMatchObject([{ id: "one/1", status: "cancelled" }]);
			const originalAcquire = PythonToolScheduler.prototype.acquire;
			// Cancel two consecutive calls while each is waiting on the cross-cell sequential queue
			// (waitForQueue): each must reject without starting and must not drop the unfinished
			// execution from queue.tail.
			for (const [id, value] of [
				["waiting", "must-not-run"],
				["waiting-again", "still-must-not-run"],
			] as const) {
				const enteredQueue = createDeferred<void>();
				vi.spyOn(PythonToolScheduler.prototype, "acquire").mockImplementationOnce(function (
					this: PythonToolScheduler,
					barrier,
					signal,
				) {
					const pending = originalAcquire.call(this, barrier, signal);
					void pending.then(
						() => enteredQueue.resolve(),
						() => {},
					);
					return pending;
				});
				const waitController = new AbortController();
				const waitingRun = m.execute(
					id,
					{ code: `await call('serial', {'value':'${value}'})` },
					waitController.signal,
				);
				try {
					await enteredQueue.promise;
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(order).toEqual(["first"]);
					waitController.abort();
					const waiting = await waitingRun;
					expect(waiting.isError).toBe(true);
					expect(waiting.details.calls).toMatchObject([{ id: `${id}/1`, status: "cancelled" }]);
					expect(order).toEqual(["first"]);
				} finally {
					waitController.abort();
					await waitingRun;
				}
			}
			vi.spyOn(PythonToolScheduler.prototype, "acquire").mockImplementationOnce(function (
				this: PythonToolScheduler,
				barrier,
				signal,
			) {
				const pending = originalAcquire.call(this, barrier, signal);
				void pending.then(
					() => queued.resolve(),
					() => {},
				);
				return pending;
			});
			const second = m.execute("two", { code: "await call('serial', {'value':'second'})" });
			await queued.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(order).toEqual(["first"]);
			release.resolve();
			expect(text(await second)).toBe("second");
			expect(order).toEqual(["first", "finished", "second"]);
		} finally {
			controller.abort();
			release.resolve();
		}
	});
	const cancelCauses = [
		"user abort",
		"sleep limit",
		"feed time",
		"turn time",
		"suspension limit",
		"VM memory",
		"writeBytesLimit",
		"memoryUsageLimit",
	] as const;
	it.each(cancelCauses)("cancels active and queued checked calls on %s with final records", async (cause) => {
		const active = createDeferred<void>(),
			queued = createDeferred<void>(),
			release = createDeferred<void>(),
			aborted = createDeferred<void>();
		const effects: string[] = [];
		const originalAcquire = PythonToolScheduler.prototype.acquire;
		let acquireCount = 0;
		vi.spyOn(PythonToolScheduler.prototype, "acquire").mockImplementation(function (
			this: PythonToolScheduler,
			barrier,
			signal,
		) {
			acquireCount += 1;
			if (acquireCount === 2) queued.resolve();
			return originalAcquire.call(this, barrier, signal);
		});
		const Native = loadMonty().MontySession;
		const feed = Native.prototype.feedRun;
		vi.spyOn(Native.prototype, "feedRun").mockImplementation(function (
			this: InstanceType<typeof Native>,
			code,
			options,
		) {
			return feed.call(this, code, {
				...options,
				externalLookup: {
					...options?.externalLookup,
					ready: async () => {
						await Promise.all([active.promise, queued.promise]);
						return "ready";
					},
				},
			});
		});
		const { session } = await setup((pi) => {
			pi.registerTool({
				name: "serial",
				label: "serial",
				description: "serial",
				parameters: Type.Object({ value: Type.String() }),
				executionMode: "sequential",
				async execute(_id, { value }, signal) {
					effects.push(value);
					active.resolve();
					signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
					await release.promise;
					return reply("late");
				},
			});
		});
		session.setActiveToolsByName(["monty", "serial"]);
		const controller = new AbortController();
		const oldLimits = { ...montyDefaults };
		montyDefaults.wallMs = 1500;
		const mountCap = cause === "writeBytesLimit" || cause === "memoryUsageLimit";
		if (cause === "feed time") montyDefaults.maxFeedDurationSecs = 0.1;
		if (cause === "turn time") montyDefaults.maxTurnDurationSecs = 0.1;
		if (cause === "VM memory") montyDefaults.maxMemory = 400_000;
		if (mountCap) montyDefaults[cause] = cause === "writeBytesLimit" ? 32 : 1024;
		const mount = join(dir, "mount");
		mkdirSync(mount);
		const end = mountCap
			? "from pathlib import Path; Path('blocked').write_text('X'*8192)"
			: cause === "suspension limit"
				? "from pathlib import Path\np = Path('missing')\nfor _ in range(1001): p.exists()"
				: cause === "feed time" || cause === "turn time"
					? "while True: pass"
					: cause === "sleep limit"
						? "import time; time.sleep(2)"
						: cause === "VM memory"
							? "[0] * 100000"
							: "await a\nawait call('serial',{'value':'late'})";
		const run = tool(session).execute(
			"batch",
			{
				code: `a=call('serial',{'value':'first'})\nb=call('serial',{'value':'second'})\nawait ready()\n${end}`,
				mount,
			},
			controller.signal,
		);
		try {
			await Promise.all([active.promise, queued.promise]);
			if (cause === "user abort") controller.abort();
			const start = performance.now();
			const result = await run;
			expect(performance.now() - start).toBeLessThan(montyDefaults.abortResultGraceMs);
			await aborted.promise;
			if (cause === "VM memory") expect(text(result)).toContain("memory limit exceeded:");
			if (cause === "sleep limit") expect(text(result)).toContain("sleep limit exceeded");
			if (cause === "feed time" || cause === "turn time") expect(text(result)).toContain(`${cause} limit exceeded:`);
			if (cause === "suspension limit") expect(text(result)).toContain("suspension limit 1000 exceeded");
			if (mountCap) {
				expect(text(result)).toContain(
					cause === "writeBytesLimit"
						? "disk write limit of 32 bytes exceeded"
						: "mount memory usage limit of 1 KB exceeded",
				);
				expect(readdirSync(mount)).toEqual([]);
			}
			expect(result.isError).toBe(true);
			expect(effects).toEqual(["first"]);
			expect(result.details.calls.slice(0, 2)).toMatchObject([
				{ id: "batch/1", status: "cancelled" },
				{ id: "batch/2", status: "cancelled" },
			]);
			const snapshot = structuredClone(result.details);
			release.resolve();
			await session.disposeAsync({ kernelSnapshot: false });
			expect(result.details).toEqual(snapshot);
			expect(effects).toEqual(["first"]);
		} finally {
			Object.assign(montyDefaults, oldLimits);
			controller.abort();
			release.resolve();
		}
	});
	it("bounds checkout and the wall wait even for a detached host call", async () => {
		const started = createDeferred<void>(),
			release = createDeferred<void>();
		const dispatch = vi.fn(async () => {
			started.resolve();
			await release.promise;
			return { text: "late" };
		});
		const m = harness({ checkoutTimeout: 0.05, wallMs: 500 }, dispatch);
		const running = m.execute("first", { code: "print('partial')\na=call('blocked')\n42" });
		try {
			await started.promise;
			const waiting = await m.execute("second", { code: "await call('overlap')" });
			expect(waiting.isError).toBe(true);
			expect(text(waiting)).toMatch(/worker|checkout/i);
			const timedOut = await running;
			expect(timedOut.isError).toBe(true);
			expect(text(timedOut)).toContain("wall deadline");
			expect(text(timedOut)).toContain("partial");
			expect(dispatch).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
		}
	});
	it("bounds sleep by the wall budget and releases a sleeping checkout on abort", async () => {
		const started = createDeferred<void>();
		const runtime = new MontyRuntime({ ...montyDefaults, wallMs: 6000, checkoutTimeout: 1 });
		runtimes.push(runtime);
		const host = {
			runtime,
			activeToolNames: () => ["monty"],
			dispatch: async () => {
				started.resolve();
				return { text: "ok" };
			},
			mask: (result: AgentToolResult<unknown>) => result,
		};
		const run = (code: string, signal?: AbortSignal) => runtime.run(dir, host, "sleep", code, undefined, signal);
		const over = await run("import time; time.sleep(7)");
		expect(over.isError).toBe(true);
		expect(text(over)).toContain("sleep limit exceeded");
		const controller = new AbortController();
		const sleeping = run("import time; await call('started'); time.sleep(3)", controller.signal);
		await started.promise;
		controller.abort();
		expect((await sleeping).isError).toBe(true);
		expect(text(await run("42"))).toBe("42");
		await runtime.dispose();
	});
	it("reports unfinished feed cleanup rather than hanging on dispose", async () => {
		const started = createDeferred<void>(),
			finish = createDeferred<void>();
		vi.spyOn(loadMonty().MontySession.prototype, "feedRun").mockImplementation(async () => {
			started.resolve();
			await finish.promise;
			return 42;
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(loadMonty().Monty.prototype, "close").mockRejectedValueOnce(new Error("fixture pool close failed"));
		const m = harness({ abortResultGraceMs: 20 });
		const run = m.execute("cleanup", { code: "42" });
		try {
			await started.promise;
			await runtimes[0].dispose();
			expect(text(await run)).toContain("disposed");
			expect(log).toHaveBeenCalledWith("Monty pool cleanup failed:", "fixture pool close failed");
			expect(log).toHaveBeenCalledWith("Monty pool cleanup failed:", "unfinished Monty cleanup");
		} finally {
			finish.resolve();
		}
	});
	it("refuses non-finite nested arguments before dispatch", async () => {
		const dispatch = vi.fn(async () => ({ text: "unexpected" }));
		const m = harness({}, dispatch);
		for (const number of ["nan", "inf", "-inf"]) {
			const result = await m.execute("numbers", { code: `await call('echo', {'numbers': [float('${number}')]})` });
			expect(text(result)).toContain("Tool arguments must be JSON values");
			expect(result.details?.calls).toEqual([]);
		}
		expect(dispatch).not.toHaveBeenCalled();
	});
	it("reuses a worker across reload and starts a fresh pool for a restored session", async () => {
		const { MontySession, Monty } = loadMonty();
		const pids: number[] = [];
		const feed = MontySession.prototype.feedRun;
		vi.spyOn(MontySession.prototype, "feedRun").mockImplementation(function (
			this: InstanceType<typeof MontySession>,
			code,
			options,
		) {
			pids.push(this.workerPid!);
			return feed.call(this, code, options);
		});
		const starts = vi.spyOn(Monty, "create");
		const { session, opts } = await setup();
		expect(starts).not.toHaveBeenCalled();
		expect(text(await tool(session).execute("first", { code: "x = 17\nx" }))).toBe("17");
		await session.reload();
		const second = await tool(session).execute("second", { code: "x" });
		expect(second.isError).toBe(true);
		expect(text(second)).toMatch(/NameError/);
		expect(pids[1]).toBe(pids[0]);
		expect(starts).toHaveBeenCalledTimes(1);
		session.dispose();
		await session.disposeAsync({ kernelSnapshot: false });
		expect(() => process.kill(pids[0], 0)).toThrow(/ESRCH/);
		const restored = await createAgentSession({ ...opts, sessionManager: session.sessionManager });
		sessions.push(restored.session);
		expect(starts).toHaveBeenCalledTimes(1);
		expect(text(await tool(restored.session).execute("new", { code: "42" }))).toBe("42");
		expect(pids[2]).not.toBe(pids[0]);
	});
	it("returns the aborted compute result before the watchdog and uses a new process only on later input", async () => {
		const { MontySession, CollectString } = loadMonty();
		const entered = createDeferred<void>(),
			died = createDeferred<string>();
		const pids: number[] = [];
		const feed = MontySession.prototype.feedRun;
		vi.spyOn(MontySession.prototype, "feedRun").mockImplementation(async function (
			this: InstanceType<typeof MontySession>,
			code,
			options,
		) {
			pids.push(this.workerPid!);
			try {
				return await feed.call(this, code, options);
			} catch (e) {
				died.resolve(String(e));
				throw e;
			}
		});
		const write = CollectString.prototype.write;
		vi.spyOn(CollectString.prototype, "write").mockImplementation(function (
			this: InstanceType<typeof CollectString>,
			stream,
			chunk,
		) {
			write.call(this, stream, chunk);
			if (this.output.includes("computing")) entered.resolve();
		});
		const controller = new AbortController(),
			dispatch = vi.fn(async () => ({ text: "once" }));
		const m = harness({ requestTimeout: 0.5 }, dispatch);
		const run = m.execute(
			"compute",
			{ code: "await call('once')\nprint('computing')\nwhile True: pass" },
			controller.signal,
		);
		try {
			await entered.promise;
			controller.abort();
			const result = await run;
			expect(result.isError).toBe(true);
			expect(text(result)).toContain("computing");
			expect(text(result)).toMatch(/abort/i);
			expect(await died.promise).toMatch(/killed.*request timeout/i);
			expect(() => process.kill(pids[0], 0)).toThrow(/ESRCH/);
			expect(text(await m.execute("new", { code: "42" }))).toBe("42");
			expect(pids[1]).not.toBe(pids[0]);
			expect(dispatch).toHaveBeenCalledTimes(1);
		} finally {
			controller.abort();
		}
	});
	it("bounds parallel calls to width 4, enforces unmarked write barriers, and recovers after abort (#392)", async () => {
		const targetFile = join(dir, "monty-shared.txt");
		writeFileSync(targetFile, "before");
		const waveFull = createDeferred<void>();
		const gatherQueued = createDeferred<void>();
		const releaseWave = createDeferred<void>();
		const writeStarted = createDeferred<void>();
		const releaseWrite = createDeferred<void>();
		const abortBlocked = createDeferred<void>();
		const abortQueued = createDeferred<void>();
		const releaseAbort = createDeferred<void>();
		const events: string[] = [];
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
			if (phase === "gather" && acquireCount === PYTHON_TOOL_CONCURRENCY_LIMIT + 3) gatherQueued.resolve();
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
		const { session } = await setup((pi) => {
			pi.registerTool({
				name: "read",
				label: "read",
				description: "parallel read",
				executionMode: "parallel",
				parameters: Type.Object({ value: Type.String() }),
				async execute(_id, { value }) {
					events.push(`start:read:${value}`);
					active += 1;
					peak = Math.max(peak, active);
					if (phase === "gather") {
						if (active === PYTHON_TOOL_CONCURRENCY_LIMIT) waveFull.resolve();
						if (value.startsWith("pre")) await releaseWave.promise;
					} else if (phase === "abort" && value === "hold") {
						abortBlocked.resolve();
						await releaseAbort.promise;
					}
					const content = readFileSync(targetFile, "utf8");
					active -= 1;
					events.push(`end:read:${value}`);
					return reply(`${value}:${content}`);
				},
			});
			pi.registerTool({
				name: "write",
				label: "write",
				description: "unmarked barrier write",
				parameters: Type.Object({ value: Type.String() }),
				async execute(_id, { value }) {
					events.push(`start:write:${value}`);
					if (phase === "gather") {
						writeStarted.resolve();
						await releaseWrite.promise;
					}
					writeFileSync(targetFile, value);
					events.push(`end:write:${value}`);
					return reply(`wrote:${value}`);
				},
			});
		});
		session.setActiveToolsByName(["monty", "read", "write"]);
		const m = tool(session);

		// 1. Gather 5 parallel reads + unmarked write barrier + trailing parallel read.
		const gatherRun = m.execute("gather", {
			code: `import asyncio
await asyncio.gather(
    *[call('read', {'value': f'pre{i}'}) for i in range(${PYTHON_TOOL_CONCURRENCY_LIMIT + 1})],
    call('write', {'value': 'after'}),
    call('read', {'value': 'post'}),
)`,
		});
		try {
			await Promise.all([waveFull.promise, gatherQueued.promise]);
			expect(active).toBe(PYTHON_TOOL_CONCURRENCY_LIMIT);
			expect(events.some((event) => event.startsWith("start:write"))).toBe(false);
			releaseWave.resolve();
			await writeStarted.promise;
			expect(events).not.toContain("start:read:post");
			releaseWrite.resolve();
			const gathered = await gatherRun;
			expect(gathered.isError, text(gathered)).toBe(false);
			expect(peak).toBe(PYTHON_TOOL_CONCURRENCY_LIMIT);
			expect(JSON.parse(text(gathered)).slice(-2)).toEqual(["wrote:after", "post:after"]);
			const writeStart = events.indexOf("start:write:after");
			const writeEnd = events.indexOf("end:write:after");
			for (let i = 0; i <= PYTHON_TOOL_CONCURRENCY_LIMIT; i += 1) {
				expect(events.indexOf(`end:read:pre${i}`)).toBeLessThan(writeStart);
			}
			expect(writeEnd).toBeLessThan(events.indexOf("start:read:post"));
		} finally {
			releaseWave.resolve();
			releaseWrite.resolve();
			await gatherRun;
		}

		// 2. Abort while a barrier and trailing read wait on an active read.
		phase = "abort";
		acquireCount = 0;
		grantedCount = 0;
		events.length = 0;
		const controller = new AbortController();
		const abortRun = m.execute(
			"abort-barrier",
			{
				code: `import asyncio\nawait asyncio.gather(call('read', {'value': 'hold'}), call('write', {'value': 'wait'}), call('read', {'value': 'wait'}))`,
			},
			controller.signal,
		);
		try {
			await Promise.all([abortBlocked.promise, abortQueued.promise]);
			expect(grantedCount).toBe(1);
			controller.abort();
			releaseAbort.resolve();
			const abortResult = await abortRun;
			expect(abortResult.isError).toBe(true);
			expect(events.filter((event) => event.includes("wait"))).toEqual([]);
			expect(abortResult.details.calls).toMatchObject([
				{ id: "abort-barrier/1", name: "read", status: "cancelled" },
				{ id: "abort-barrier/2", name: "write", status: "cancelled" },
				{ id: "abort-barrier/3", name: "read", status: "cancelled" },
			]);
		} finally {
			controller.abort();
			releaseAbort.resolve();
			await abortRun;
		}

		// 3. Fresh run starts with an isolated scheduler.
		phase = "fresh";
		const fresh = await m.execute("fresh", { code: "await call('read', {'value': 'only'})" });
		expect(fresh.isError, text(fresh)).toBe(false);
		expect(text(fresh)).toBe("only:after");
	});
});
