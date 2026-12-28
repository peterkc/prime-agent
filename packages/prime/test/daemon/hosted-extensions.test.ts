import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ModelRuntime,
	ProjectTrustStore,
	resolveLocations,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpHostHandlers } from "../../src/daemon/mcp-host.ts";
import { openHostedSession } from "../../src/daemon/worker.ts";

interface ProjectFixturePaths {
	readonly projectConfigDir: string;
	readonly markerPath: string;
}

function writeProjectResources(
	projectConfigDir: string,
	markerPath: string,
	tag: string,
	settings: Record<string, unknown> = { defaultThinkingLevel: "low" },
): ProjectFixturePaths {
	mkdirSync(join(projectConfigDir, "extensions"), { recursive: true });
	mkdirSync(join(projectConfigDir, "skills", "project-skill"), { recursive: true });
	mkdirSync(join(projectConfigDir, "prompts"), { recursive: true });
	writeFileSync(join(projectConfigDir, "settings.json"), JSON.stringify(settings));
	writeFileSync(
		join(projectConfigDir, "skills", "project-skill", "SKILL.md"),
		`---\nname: project-skill\ndescription: Project skill (${tag})\n---\nUse project-skill (${tag}).\n`,
	);
	writeFileSync(
		join(projectConfigDir, "prompts", "project-prompt.md"),
		`---\ndescription: Project prompt (${tag})\n---\nProject prompt body (${tag}).\n`,
	);
	writeFileSync(
		join(projectConfigDir, "extensions", "project-ext.js"),
		[
			'import { writeFileSync } from "node:fs";',
			`writeFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(tag)});`,
			"export default function (pi) {",
			"  pi.registerTool({",
			'    name: "project_tool",',
			'    label: "Project Tool",',
			'    description: "Tool from a trusted project extension.",',
			'    parameters: { type: "object", properties: {} },',
			"    async execute(_id, _params, _signal, _onUpdate, ctx) {",
			`      return { content: [{ type: "text", text: JSON.stringify({ tag: ${JSON.stringify(tag)}, trusted: ctx.isProjectTrusted() }) }], details: {} };`,
			"    },",
			"  });",
			"}",
			"",
		].join("\n"),
	);
	return { projectConfigDir, markerPath };
}

function writeGlobalObserverExtension(agentDir: string): void {
	const dir = join(agentDir, "extensions");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "trust-observer.js"),
		[
			"export default function (pi) {",
			"  pi.registerTool({",
			'    name: "observe_trust",',
			'    label: "Observe Trust",',
			'    description: "Reports ctx.isProjectTrusted() and registered commands.",',
			'    parameters: { type: "object", properties: {} },',
			"    async execute(_id, _params, _signal, _onUpdate, ctx) {",
			"      const commands = pi.getCommands().map((command) => command.name);",
			"      return {",
			'        content: [{ type: "text", text: JSON.stringify({ trusted: ctx.isProjectTrusted(), commands }) }],',
			"        details: {},",
			"      };",
			"    },",
			"  });",
			"}",
			"",
		].join("\n"),
	);
}

describe("AC-9: hosted worker extensions and project trust", () => {
	const cleanups: (() => void | Promise<void>)[] = [];
	let root: string;
	let agentDir: string;
	let projectDir: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "pd-hosted-ext-")));
		agentDir = join(root, "agent");
		projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ retry: { enabled: false, provider: { maxRetries: 0 } }, cacheWarming: "off" }),
		);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		vi.stubEnv(`${ENV_PREFIX}_HOME`, join(root, "product"));
		vi.stubEnv(
			`${ENV_PREFIX}_KERNEL_VENV`,
			process.env[`${ENV_PREFIX}_KERNEL_VENV`] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)),
		);
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	});

	afterEach(async () => {
		while (cleanups.length) await cleanups.pop()?.();
		vi.restoreAllMocks();
	});

	async function openWorker(cwd = projectDir) {
		const faux = fauxProvider();
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const opened = await withResolvedLocations(resolveLocations(), () =>
			openHostedSession({
				descriptor: { activeSessionId: randomUUID(), cwd, sessionPath: join(root, `${randomUUID()}.jsonl`) },
				mode: "create",
				agentDir,
				modelRuntime,
				selection: { model: faux.getModel() },
			}),
		);
		let closed = false;
		const close = async () => {
			if (closed) return;
			closed = true;
			await opened.close("restart");
		};
		cleanups.push(close);
		return { session: opened.session, inputController: opened.inputController, faux, close };
	}

	it("runs installed global extension typed tools and approval, input, abort, and shutdown hooks", async () => {
		const callsLogPath = join(root, "tool-calls.json");
		const shutdownLogPath = join(root, "shutdown.json");
		const waitStartedPath = join(root, "wait-started.txt");
		const waitAbortedPath = join(root, "wait-aborted.txt");
		const extDir = join(agentDir, "extensions");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(
			join(extDir, "hosted-hooks.js"),
			[
				'import { writeFileSync } from "node:fs";',
				"const executed = [];",
				"const shutdowns = [];",
				"export default function (pi) {",
				"  pi.registerTool({",
				'    name: "hosted_echo",',
				'    label: "Hosted Echo",',
				'    description: "Typed echo tool.",',
				'    parameters: { type: "object", properties: { text: { type: "string" }, tag: { type: "string" } }, required: ["text", "tag"] },',
				'    outputSchema: { type: "object", properties: { echoed: { type: "string" }, count: { type: "number" } }, required: ["echoed", "count"] },',
				"    async execute(_id, params) {",
				"      executed.push(params);",
				`      writeFileSync(${JSON.stringify(callsLogPath)}, JSON.stringify(executed));`,
				"      const structured = { echoed: params.text, count: executed.length };",
				'      return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured, details: {} };',
				"    },",
				"  });",
				"  pi.registerTool({",
				'    name: "hosted_wait_abort",',
				'    label: "Hosted Wait Abort",',
				'    description: "Waits until its AbortSignal fires.",',
				'    parameters: { type: "object", properties: {} },',
				"    async execute(_id, _params, signal, onUpdate) {",
				`      writeFileSync(${JSON.stringify(waitStartedPath)}, "started");`,
				"      const done = new Promise((resolve) => {",
				"        if (signal?.aborted) { resolve(); return; }",
				'        signal?.addEventListener("abort", () => resolve(), { once: true });',
				"      });",
				'      onUpdate?.({ content: [{ type: "text", text: "waiting" }], details: {} });',
				"      await done;",
				`      writeFileSync(${JSON.stringify(waitAbortedPath)}, String(Boolean(signal?.aborted)));`,
				'      return { content: [{ type: "text", text: "aborted" }], details: {} };',
				"    },",
				"  });",
				'  pi.on("tool_call", (event) => {',
				'    if (event.toolName === "hosted_echo" && event.input?.tag === "deny") {',
				'      return { block: true, reason: "blocked by hosted approval" };',
				"    }",
				"    return undefined;",
				"  });",
				'  pi.on("input", (event) => {',
				'    if (event.text === "transform-me") {',
				'      return { action: "transform", text: "transformed-by-extension" };',
				"    }",
				'    return { action: "continue" };',
				"  });",
				'  pi.on("session_shutdown", (event) => {',
				"    shutdowns.push(event.reason);",
				`    writeFileSync(${JSON.stringify(shutdownLogPath)}, JSON.stringify(shutdowns));`,
				"  });",
				"}",
				"",
			].join("\n"),
		);

		const { session, faux, close } = await openWorker();
		const endedTools: Array<{ toolName: string; isError: boolean; result: unknown }> = [];
		const unsubEnd = session.subscribe((event) => {
			if (event.type === "tool_execution_end") {
				endedTools.push({ toolName: event.toolName, isError: event.isError, result: event.result });
			}
		});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("hosted_echo", { text: "ok", tag: "allow" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("hosted_echo", { text: "no", tag: "deny" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("transform-me");
		unsubEnd();

		const userMessage = session.messages.find((message) => message.role === "user");
		const userText =
			userMessage?.role === "user"
				? typeof userMessage.content === "string"
					? userMessage.content
					: userMessage.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")
				: undefined;
		expect(userText).toBe("transformed-by-extension");

		const toolResults = session.messages.filter((message) => message.role === "toolResult");
		expect(toolResults).toHaveLength(2);
		expect(toolResults[0]?.isError).toBe(false);
		expect(endedTools[0]?.toolName).toBe("hosted_echo");
		expect(endedTools[0]?.isError).toBe(false);
		expect((endedTools[0]?.result as { structuredContent?: unknown })?.structuredContent).toEqual({
			echoed: "ok",
			count: 1,
		});
		expect(toolResults[1]?.isError).toBe(true);
		const deniedText = toolResults[1]?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		expect(deniedText).toContain("blocked by hosted approval");
		expect(JSON.parse(readFileSync(callsLogPath, "utf8"))).toEqual([{ text: "ok", tag: "allow" }]);

		const waitStarted = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "tool_execution_update" && event.toolName === "hosted_wait_abort") {
				waitStarted.resolve();
			}
		});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("hosted_wait_abort", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("after abort"),
		]);
		const promptPromise = session.prompt("start wait");
		await waitStarted.promise;
		await session.abort();
		await promptPromise;
		unsubscribe();
		expect(existsSync(waitStartedPath)).toBe(true);
		expect(readFileSync(waitAbortedPath, "utf8")).toBe("true");

		await close();
		expect(existsSync(shutdownLogPath)).toBe(true);
		expect(JSON.parse(readFileSync(shutdownLogPath, "utf8"))).toHaveLength(1);
	});

	it.each([
		["saved trust decision", "saved"],
		["global project_trust hook approval without saved decision", "hook-allow"],
	] as const)("loads trusted project settings, extensions, skills, and prompts (%s)", async (_label, approval) => {
		writeGlobalObserverExtension(agentDir);
		const tag = `trusted-${approval}`;
		const markerPath = join(root, `${tag}.txt`);
		writeProjectResources(join(projectDir, CONFIG_DIR_NAME), markerPath, tag);
		if (approval === "saved") {
			new ProjectTrustStore(agentDir).set(projectDir, true);
		} else {
			writeFileSync(
				join(agentDir, "extensions", "trust-policy.js"),
				["export default function (pi) {", '  pi.on("project_trust", () => ({ trusted: "yes" }));', "}", ""].join(
					"\n",
				),
			);
		}

		const { session, faux } = await openWorker();
		expect(session.settingsManager.getProjectSettings()).toEqual({ defaultThinkingLevel: "low" });
		expect(session.resourceLoader.getSkills().skills.map((skill) => skill.name)).toContain("project-skill");
		expect(session.resourceLoader.getPrompts().prompts.map((prompt) => prompt.name)).toContain("project-prompt");
		expect(existsSync(markerPath)).toBe(true);
		expect(readFileSync(markerPath, "utf8")).toBe(tag);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("project_tool", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("run project tool");
		const result = session.messages.findLast((message) => message.role === "toolResult");
		expect(result?.isError).toBe(false);
		const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		expect(JSON.parse(text ?? "{}")).toEqual({ tag, trusted: true });
	});

	it("AC-98: a remembered headless trust hook still approves after the hook is removed", async () => {
		const marker = join(root, "remembered-project.txt");
		writeProjectResources(join(projectDir, CONFIG_DIR_NAME), marker, "remembered");
		const hook = join(agentDir, "extensions", "remember-trust.js");
		mkdirSync(join(agentDir, "extensions"));
		writeFileSync(
			hook,
			`export default (pi) => {
			pi.on("project_trust", (_event, ctx) => !ctx.hasUI && ctx.mode === "rpc"
				? { trusted: "yes", remember: true }
				: undefined);
		};`,
		);

		const first = await openWorker();
		expect(first.session.settingsManager.getProjectSettings()).toEqual({ defaultThinkingLevel: "low" });
		expect(new ProjectTrustStore(agentDir).get(projectDir)).toBe(true);
		await first.close();
		rmSync(hook);

		const reopened = await openWorker();
		expect(reopened.session.settingsManager.getProjectSettings()).toEqual({ defaultThinkingLevel: "low" });
	});

	it.each([
		["default .prime/agent with no saved decision", "default", "none"],
		["PI_AGENT_PROJECT_DIR with no saved decision", "override", "none"],
		["default .prime/agent with saved refusal", "default", "saved-false"],
		["default .prime/agent with global project_trust hook denial overriding saved trust", "default", "hook-deny"],
	] as const)(
		"refuses untrusted project resources and executes no project code (%s)",
		async (_label, mode, policy) => {
			writeGlobalObserverExtension(agentDir);
			const markerPath = join(root, `untrusted-${mode}-${policy}.txt`);
			const configDir = mode === "override" ? join(root, `override-${policy}`) : join(projectDir, CONFIG_DIR_NAME);
			writeProjectResources(configDir, markerPath, `untrusted-${mode}-${policy}`);
			if (mode === "override") {
				vi.stubEnv(`${ENV_PREFIX}_PROJECT_DIR`, configDir);
			}
			if (policy === "saved-false") {
				new ProjectTrustStore(agentDir).set(projectDir, false);
			}
			if (policy === "hook-deny") {
				new ProjectTrustStore(agentDir).set(projectDir, true);
				writeFileSync(
					join(agentDir, "extensions", "deny-trust.js"),
					["export default function (pi) {", '  pi.on("project_trust", () => ({ trusted: "no" }));', "}", ""].join(
						"\n",
					),
				);
			}

			const { session, faux } = await openWorker();
			expect(session.settingsManager.getProjectSettings()).toEqual({});
			expect(session.resourceLoader.getSkills().skills.map((skill) => skill.name)).not.toContain("project-skill");
			expect(session.resourceLoader.getPrompts().prompts.map((prompt) => prompt.name)).not.toContain(
				"project-prompt",
			);
			expect(existsSync(markerPath)).toBe(false);

			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("observe_trust", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await session.prompt("check trust");
			const result = session.messages.findLast((message) => message.role === "toolResult");
			expect(result?.isError).toBe(false);
			const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
			const observed = JSON.parse(text ?? "{}") as { trusted: boolean; commands: string[] };
			expect(observed.trusted).toBe(false);
			expect(observed.commands).not.toContain("skill:project-skill");
			expect(observed.commands).not.toContain("project-prompt");
			expect(session.getAllTools().map((tool) => tool.name)).not.toContain("project_tool");
		},
	);

	it("keeps an empty workspace untrusted when no trust decision is saved so a project mcp.json added mid-session stays refused", async () => {
		writeGlobalObserverExtension(agentDir);
		const { session, faux } = await openWorker();

		// Add a project mcp.json AFTER the hosted session opened in an initially empty workspace.
		const projectConfigDir = join(projectDir, CONFIG_DIR_NAME);
		mkdirSync(projectConfigDir, { recursive: true });
		writeFileSync(
			join(projectConfigDir, "mcp.json"),
			JSON.stringify({ mcpServers: { "mid-session": { command: "not-run" } } }),
		);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("observe_trust", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("check empty trust");
		const result = session.messages.findLast((message) => message.role === "toolResult");
		expect(result?.isError).toBe(false);
		const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		const observed = JSON.parse(text ?? "{}") as { trusted: boolean };
		expect(observed.trusted).toBe(false);

		const ctx = session.extensionRunner?.createContext();
		expect(ctx).toBeDefined();
		const handlers = mcpHostHandlers(ctx!, agentDir);
		await expect(handlers["mcp.config"]!({ server: "mid-session" })).rejects.toThrow(
			'MCP server "mid-session" is not configured',
		);
	});

	it("AC-9 override: loads settings, extension, skill, and prompt from PI_AGENT_PROJECT_DIR and never runs default .prime/agent extension", async () => {
		const defaultMarkerPath = join(root, "default-project-marker.txt");
		const overrideMarkerPath = join(root, "override-project-marker.txt");
		const overrideDir = join(root, "override-project-dir");
		writeProjectResources(join(projectDir, CONFIG_DIR_NAME), defaultMarkerPath, "default-project", {
			defaultThinkingLevel: "low",
		});
		writeProjectResources(overrideDir, overrideMarkerPath, "override-project", {
			defaultThinkingLevel: "high",
		});
		vi.stubEnv(`${ENV_PREFIX}_PROJECT_DIR`, overrideDir);
		new ProjectTrustStore(agentDir).set(projectDir, true);

		const { session, faux } = await openWorker();
		expect(session.settingsManager.getProjectSettings()).toEqual({ defaultThinkingLevel: "high" });
		const skill = session.resourceLoader.getSkills().skills.find((candidate) => candidate.name === "project-skill");
		expect(skill).toMatchObject({ description: "Project skill (override-project)" });
		expect(skill?.filePath.startsWith(overrideDir)).toBe(true);
		const prompt = session.resourceLoader
			.getPrompts()
			.prompts.find((candidate) => candidate.name === "project-prompt");
		expect(prompt).toMatchObject({ description: "Project prompt (override-project)" });
		expect(prompt?.content).toContain("override-project");
		expect(prompt?.filePath.startsWith(overrideDir)).toBe(true);
		expect(existsSync(overrideMarkerPath)).toBe(true);
		expect(readFileSync(overrideMarkerPath, "utf8")).toBe("override-project");
		expect(existsSync(defaultMarkerPath)).toBe(false);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("project_tool", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("run override project tool");
		const result = session.messages.findLast((message) => message.role === "toolResult");
		expect(result?.isError).toBe(false);
		const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		expect(JSON.parse(text ?? "{}")).toEqual({ tag: "override-project", trusted: true });
	});

	it("AC-9 handled input: handles a prompt once without starting a model request or queueing a user message and keeps the next prompt working", async () => {
		const handledLogPath = join(root, "handled-input.json");
		const extDir = join(agentDir, "extensions");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(
			join(extDir, "handled-input.js"),
			[
				'import { writeFileSync } from "node:fs";',
				"const seen = [];",
				"export default function (pi) {",
				'  pi.on("input", (event) => {',
				'    if (event.text === "handle-me") {',
				"      seen.push(event.text);",
				`      writeFileSync(${JSON.stringify(handledLogPath)}, JSON.stringify(seen));`,
				'      return { action: "handled" };',
				"    }",
				'    return { action: "continue" };',
				"  });",
				"}",
				"",
			].join("\n"),
		);

		const { session, inputController, faux } = await openWorker();
		let modelRequests = 0;
		faux.setResponses([
			() => {
				modelRequests++;
				return fauxAssistantMessage("ordinary-reply");
			},
		]);

		const dispositions: string[] = [];
		await session.prompt("handle-me", {
			source: "rpc",
			streamingBehavior: "followUp",
			preflightResult: (disposition) => dispositions.push(disposition),
		});
		await inputController.waitForIdle();

		expect(JSON.parse(readFileSync(handledLogPath, "utf8"))).toEqual(["handle-me"]);
		expect(dispositions).toEqual(["handled"]);
		expect(modelRequests).toBe(0);
		expect(inputController.queuedCount).toBe(0);
		expect(session.messages).toEqual([]);

		await session.prompt("ordinary-prompt", {
			source: "rpc",
			streamingBehavior: "followUp",
			preflightResult: (disposition) => dispositions.push(disposition),
		});
		await inputController.waitForIdle();

		expect(dispositions).toEqual(["handled", "started"]);
		expect(modelRequests).toBe(1);
		expect(session.getLastAssistantText()).toBe("ordinary-reply");
		expect(JSON.parse(readFileSync(handledLogPath, "utf8"))).toEqual(["handle-me"]);
		const userTexts = session.messages
			.filter((message) => message.role === "user")
			.map((message) =>
				typeof message.content === "string"
					? message.content
					: message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
			);
		expect(userTexts).toEqual(["ordinary-prompt"]);
	});

	it("AC-6 hosted: runs extension typed tool via rlm.tools.call with nested call recording and rejects malformed args without executing the tool", async () => {
		const callsLogPath = join(root, "hosted-typed-calls.json");
		const extDir = join(agentDir, "extensions");
		mkdirSync(extDir, { recursive: true });
		writeFileSync(
			join(extDir, "hosted-typed-tool.js"),
			[
				'import { writeFileSync } from "node:fs";',
				"const calls = [];",
				"export default function (pi) {",
				"  pi.registerTool({",
				'    name: "hosted_double",',
				'    label: "Hosted Double",',
				'    description: "Doubles count and returns a typed object.",',
				'    parameters: { type: "object", properties: { count: { type: "number" }, label: { type: "string" } }, required: ["count", "label"] },',
				'    outputSchema: { type: "object", properties: { doubled: { type: "number" }, tag: { type: "string" } }, required: ["doubled", "tag"] },',
				"    async execute(_id, params) {",
				"      calls.push(params);",
				`      writeFileSync(${JSON.stringify(callsLogPath)}, JSON.stringify(calls));`,
				"      const structured = { doubled: params.count * 2, tag: params.label };",
				'      return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured, details: {} };',
				"    },",
				"  });",
				"}",
				"",
			].join("\n"),
		);

		const { session, inputController, faux } = await openWorker();
		const nestedStarts: Array<{ toolName: string; parentToolCallId?: string }> = [];
		const unsub = session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.parentToolCallId) {
				nestedStarts.push({ toolName: event.toolName, parentToolCallId: event.parentToolCallId });
			}
		});

		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("ipython", {
					code: 'import json, rlm\nprint(json.dumps(await rlm.tools.call("hosted_double", {"count": 21, "label": "ok"})))',
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("valid-done"),
		]);
		await session.prompt("run valid hosted tool call");
		await inputController.waitForIdle();

		const validResult = session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		expect(validResult?.isError).toBe(false);
		const validText = validResult?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n") ?? "";
		expect(JSON.parse(validText.trim())).toEqual({ doubled: 42, tag: "ok" });
		expect(validResult?.nestedCalls?.complete).toBe(true);
		expect(validResult?.nestedCalls?.calls.map((entry) => entry.name)).toEqual(["hosted_double"]);
		expect(
			nestedStarts.filter((entry) => entry.parentToolCallId === validResult?.toolCallId).map((e) => e.toolName),
		).toEqual(["hosted_double"]);
		expect(JSON.parse(readFileSync(callsLogPath, "utf8"))).toEqual([{ count: 21, label: "ok" }]);

		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("ipython", {
					code: 'import rlm\nawait rlm.tools.call("hosted_double", {"count": "not-a-number", "label": "bad"})',
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("invalid-done"),
		]);
		await session.prompt("run malformed hosted tool call");
		await inputController.waitForIdle();
		unsub();

		const invalidResult = session.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		expect(invalidResult?.toolCallId).not.toBe(validResult?.toolCallId);
		expect(invalidResult?.isError).toBe(true);
		const invalidText =
			invalidResult?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n") ?? "";
		expect(invalidText).toMatch(/validation|number|count/i);
		expect(JSON.parse(readFileSync(callsLogPath, "utf8"))).toEqual([{ count: 21, label: "ok" }]);
	});

	it.each([
		["trusted parent with denying hook", "trusted-parent"],
		["defaultProjectTrust=always with denying hook", "always"],
		["saved approval without hook", "saved-no-hook"],
	] as const)(
		"keeps an empty workspace untrusted under %s so a project mcp.json added mid-session stays refused",
		async (_label, mode) => {
			writeGlobalObserverExtension(agentDir);
			if (mode !== "saved-no-hook") {
				writeFileSync(
					join(agentDir, "extensions", "deny-trust.js"),
					["export default function (pi) {", '  pi.on("project_trust", () => ({ trusted: "no" }));', "}", ""].join(
						"\n",
					),
				);
			}
			const emptyChild = join(projectDir, "empty-child");
			mkdirSync(emptyChild, { recursive: true });
			if (mode === "trusted-parent") {
				new ProjectTrustStore(agentDir).set(projectDir, true);
			} else if (mode === "saved-no-hook") {
				new ProjectTrustStore(agentDir).set(emptyChild, true);
			} else {
				writeFileSync(
					join(agentDir, "settings.json"),
					JSON.stringify({
						retry: { enabled: false, provider: { maxRetries: 0 } },
						cacheWarming: "off",
						defaultProjectTrust: "always",
					}),
				);
			}

			const { session, faux } = await openWorker(emptyChild);

			const projectConfigDir = join(emptyChild, CONFIG_DIR_NAME);
			mkdirSync(projectConfigDir, { recursive: true });
			writeFileSync(
				join(projectConfigDir, "mcp.json"),
				JSON.stringify({ mcpServers: { "mid-session": { command: "not-run" } } }),
			);

			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("observe_trust", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await session.prompt("check empty trust");
			const result = session.messages.findLast((message) => message.role === "toolResult");
			expect(result?.isError).toBe(false);
			const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
			const observed = JSON.parse(text ?? "{}") as { trusted: boolean };
			expect(observed.trusted).toBe(false);

			const ctx = session.extensionRunner?.createContext();
			expect(ctx).toBeDefined();
			const handlers = mcpHostHandlers(ctx!, agentDir);
			await expect(handlers["mcp.config"]!({ server: "mid-session" })).rejects.toThrow(
				'MCP server "mid-session" is not configured',
			);
		},
	);
});
