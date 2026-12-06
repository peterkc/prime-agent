export { acpMcpToolNames, createAcpMcpToolDefinitions } from "./acp-mcp.js";
export {
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
} from "./bash.js";
export {
	createEditTool,
	createEditToolDefinition,
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
} from "./edit.js";
export { withFileMutationQueue } from "./file-mutation-queue.js";
export {
	createIpythonTool,
	createIpythonToolDefinition,
	IpythonKernelProvisioner,
	type IpythonToolDetails,
	type IpythonToolInput,
	type IpythonToolOptions,
} from "./ipython.js";
export {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
} from "./truncate.js";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "../extensions/types.js";
import { type CodemodeHost, createCodemodeToolDefinition } from "./codemode.js";
import { createIpythonToolDefinition, type IpythonToolOptions } from "./ipython.js";
import { createMontyToolDefinition, type MontyHost } from "./monty.js";
import { createQuestionnaireToolDefinition, type QuestionnaireHost } from "./questionnaire.js";

export { type CodemodeHost, createCodemodeToolDefinition } from "./codemode.js";

export type Tool = AgentTool<any>;
export type ToolDef = ToolDefinition<any, any>;
export type ToolName = "ipython" | "codemode" | "monty" | "questionnaire";

export interface ToolsOptions {
	ipython?: IpythonToolOptions;
	codemode?: CodemodeHost;
	monty?: MontyHost;
	questionnaire?: QuestionnaireHost;
}

export function createAllToolDefinitions(cwd: string, options?: ToolsOptions): Record<ToolName, ToolDef> {
	return {
		ipython: createIpythonToolDefinition(cwd, options?.ipython),
		codemode: createCodemodeToolDefinition(cwd, options?.codemode),
		monty: createMontyToolDefinition(cwd, options?.monty),
		questionnaire: createQuestionnaireToolDefinition(cwd, options?.questionnaire),
	};
}
