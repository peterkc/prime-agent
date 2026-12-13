import { setKeybindings } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentSessionMessage } from "../src/core/agent-messages.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { createCodemodeToolDefinition } from "../src/core/tools/codemode.js";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.js";
import { AgentMessageComponent } from "../src/modes/interactive/components/agent-message.js";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.js";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.js";

/**
 * Conversation event rows keep the leading label colored and render the
 * trailing detail (participants, previews, commands) in the dim tone.
 */
describe("conversation event row hierarchy", () => {
	let previousColorTerm: string | undefined;

	beforeAll(() => {
		previousColorTerm = process.env.COLORTERM;
		process.env.COLORTERM = "truecolor";
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	afterAll(() => {
		if (previousColorTerm === undefined) {
			delete process.env.COLORTERM;
		} else {
			process.env.COLORTERM = previousColorTerm;
		}
	});

	function createTuiStub(): any {
		return {
			terminal: {
				get columns() {
					return 100;
				},
				get rows() {
					return 30;
				},
			},
			addInterval: () => ({ dispose: () => {} }),
			removeInterval: () => {},
			requestRender: () => {},
		};
	}

	it("dims the participant and preserves the expanded agent message body", () => {
		const message: AgentSessionMessage = {
			role: "custom",
			customType: "agent_message",
			content: "[task from parent]\n\nReview shard seven.",
			display: true,
			details: {
				id: "spawn:sub-worker",
				message: "Review shard seven.",
				from: { sessionId: "parent-session", sessionName: "Planner" },
				fromRelationship: "parent",
			},
			timestamp: 123,
		};

		const component = new AgentMessageComponent(message);
		component.setExpanded(true);
		const raw = component.render(30).join("\n");

		expect(component.getClickRegions()[0]?.height).toBeGreaterThan(1);
		expect(raw).toContain(theme.fg("muted", "Agent message received"));
		expect(raw).toContain(theme.fg("dim", "from parent Planner"));
		expect(raw).toContain(theme.fg("customMessageText", "Review shard seven."));
	});

	it("dims the bash tool command on the call row", () => {
		const tool = new ToolExecutionComponent(
			"bash",
			"t1",
			{ command: "npm test" },
			{},
			undefined,
			createTuiStub(),
			"/tmp",
		);
		tool.markExecutionStarted();
		tool.setArgsComplete();

		const raw = tool.render(100).join("\n");

		expect(raw).toContain(theme.fg("dim", "$ npm test"));
	});

	it("keeps the edit label and dims the path on the call row", () => {
		const tool = new ToolExecutionComponent(
			"edit",
			"t2",
			{ path: "src/foo.ts", oldStr: "a", newStr: "b" },
			{},
			undefined,
			createTuiStub(),
			"/tmp",
		);
		tool.markExecutionStarted();
		tool.setArgsComplete();

		const raw = tool.render(100).join("\n");

		expect(raw).toContain(theme.fg("toolTitle", "edit"));
		expect(raw).toContain(theme.fg("dim", "src/foo.ts"));
	});

	function createScriptRow(name: string, code: string, showImages = true): ToolExecutionComponent {
		return new ToolExecutionComponent(
			name,
			"script",
			{ code },
			{ showImages },
			{ name, label: name, description: "Run script", parameters: {} },
			createTuiStub(),
			"/tmp",
		);
	}

	const codemodeSource = "text(21 * 2);";
	const nestedCall = { id: "script/1", name: "nested-echo", args: '{"value":42}', status: "ok", durationMs: 12 };

	it("pi-fs4t hides completed Codemode output by default while keeping the script and status", () => {
		const row = createScriptRow("codemode", codemodeSource);
		row.updateResult({
			content: [{ type: "text", text: "computed answer" }],
			isError: false,
			details: { calls: [nestedCall] },
		});

		const collapsed = row.render(100).join("\n");
		expect(collapsed).toContain(codemodeSource);
		expect(collapsed).toContain(theme.fg("success", "done"));
		expect(collapsed).not.toContain("computed answer");
		expect(collapsed).not.toContain(nestedCall.name);
	});

	it("pi-fs4t follows the expand toggle across partial and final Codemode results", () => {
		const row = createScriptRow("codemode", codemodeSource);
		row.updateResult(
			{ content: [], isError: false, details: { calls: [{ ...nestedCall, status: "running" }] } },
			true,
		);
		expect(row.render(100).join("\n")).not.toContain(nestedCall.name);

		row.setExpanded(true);
		expect(row.render(100).join("\n")).toContain('nested-echo {"value":42} running');
		row.updateResult({
			content: [{ type: "text", text: "latest answer" }],
			isError: false,
			details: { calls: [nestedCall] },
		});
		const expanded = row.render(100).join("\n");
		expect(expanded).toContain('nested-echo {"value":42} ok 12ms');
		expect(expanded).toContain("latest answer");
		expect(expanded).not.toContain("running");

		row.setExpanded(false);
		const collapsed = row.render(100).join("\n");
		expect(collapsed).not.toContain("latest answer");
		expect(collapsed).not.toContain(nestedCall.name);
	});

	it.each([true, false])("pi-fs4t collapses image-only Codemode output with showImages=%s", (showImages) => {
		const row = createScriptRow("codemode", codemodeSource, showImages);
		row.updateResult({
			content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
			isError: false,
		});
		expect(row.render(100).join("\n")).not.toContain("image/png");

		row.setExpanded(true);
		expect(row.render(100).join("\n")).toContain("image/png");

		row.setExpanded(false);
		expect(row.render(100).join("\n")).not.toContain("image/png");
	});

	it("pi-fs4t hides a headerless Codemode failure but preserves the error status", () => {
		const row = createScriptRow("codemode", codemodeSource);
		row.updateResult({ content: [{ type: "text", text: "Invalid script options" }], isError: true });

		const collapsed = row.render(100).join("\n");
		expect(collapsed).toContain(theme.fg("error", "error"));
		expect(collapsed).not.toContain("Invalid script options");

		row.setExpanded(true);
		expect(row.render(100).join("\n")).toContain("Invalid script options");
	});

	it("pi-fs4t leaves the model-facing Codemode result intact when rendering either state", async () => {
		const tool = wrapToolDefinition(
			createCodemodeToolDefinition("/tmp", {
				callableTools: () => [],
				runTool: () => Promise.reject(new Error("Unexpected nested call")),
				storeEntries: () => [],
				appendStore: () => {},
			}),
		);
		const result = await tool.execute("script", { code: codemodeSource });
		expect(result.content).toEqual([
			{ type: "text", text: expect.stringMatching(/^Script completed\nWall time [\d.]+ seconds\nOutput:\n$/) },
			{ type: "text", text: "42" },
		]);
		const original = structuredClone(result);

		const row = createScriptRow("codemode", codemodeSource);
		row.updateResult({ ...result, isError: result.isError ?? false });
		row.render(100);
		row.setExpanded(true);
		row.render(100);

		expect(result).toEqual(original);
	});

	it.each([
		["codemode", 'text("answer");', true],
		["monty", 'print("answer")', true],
		["monty", 'print("answer")', false],
	])("pi-fs4t rebuilds the %s renderer from daemon metadata (code=%s, expanded=%s)", (name, code, expanded) => {
		const row = createScriptRow(name, code);
		row.markExecutionStarted();
		row.setArgsComplete();
		row.setExpanded(expanded);
		row.updateResult({
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "computed answer" },
			],
			isError: false,
			details: { calls: [nestedCall] },
		});
		const rendered = row.render(100).join("\n");
		expect(rendered).toContain(code);
		expect(rendered).toContain("nested-echo");
		expect(rendered).toContain('{"value":42} ok 12ms');
		expect(rendered).toContain("computed answer");
		expect(rendered).not.toContain("Script completed");
		row.updateResult({
			content: [
				{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "Tool execution aborted" },
			],
			isError: true,
			details: {},
		});
		const failed = row.render(100).join("\n");
		expect(failed).toContain("Tool execution aborted");
		expect(failed).not.toContain("Script failed");
	});
});
