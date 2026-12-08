/**
 * Tool wrappers for extension-registered tools.
 *
 * These wrappers only adapt tool execution so extension tools receive the runner context.
 * Tool call and tool result interception is handled by AgentSession via agent-core hooks.
 */

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { wrapToolDefinition } from "../tools/tool-definition-wrapper.js";
import type { ExtensionRunner } from "./runner.js";
import type { ExtensionToolContext, RegisteredTool } from "./types.js";

export type RegisteredToolExecution = (
	registered: RegisteredTool,
	id: string,
	signal: AbortSignal | undefined,
	execute: (
		executeTool: ExtensionToolContext["executeTool"],
		stageGuardedTurn?: ExtensionToolContext["stageGuardedTurn"],
	) => Promise<AgentToolResult<unknown>>,
) => Promise<AgentToolResult<unknown>>;

export const noNestedToolExecution: ExtensionToolContext["executeTool"] = async (name) => ({
	toolCall: { type: "toolCall", id: "", name, arguments: {} },
	result: { content: [{ type: "text", text: "No active outer extension tool execution" }], details: {} },
	isError: true,
});

type RunnerSource = ExtensionRunner | (() => ExtensionRunner);

function toRunnerGetter(source: RunnerSource): () => ExtensionRunner {
	return typeof source === "function" ? source : () => source;
}

export function wrapRegisteredTool(
	registered: RegisteredTool,
	runner: RunnerSource,
	host?: RegisteredToolExecution,
): AgentTool {
	const getRunner = toRunnerGetter(runner);
	const { definition, sourceInfo } = registered;
	return {
		...wrapToolDefinition(definition),
		execute: (id, args, signal, update) => {
			const activeRunner = getRunner();
			const execute: Parameters<RegisteredToolExecution>[3] = (executeTool, stageGuardedTurn) => {
				const ctx = activeRunner.createToolContext(sourceInfo.path, executeTool);
				if (stageGuardedTurn) ctx.stageGuardedTurn = stageGuardedTurn;
				return definition.execute(id, args, signal, update, ctx);
			};
			return host ? host(registered, id, signal, execute) : execute(noNestedToolExecution);
		},
	};
}

export function wrapRegisteredTools(
	registeredTools: RegisteredTool[],
	runner: RunnerSource,
	host?: RegisteredToolExecution,
): AgentTool[] {
	return registeredTools.map((registeredTool) => wrapRegisteredTool(registeredTool, runner, host));
}
