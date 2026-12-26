import { appendFileSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall, getApiProvider, registerFauxProvider } from "../../../ai/src/index.js";
import type { ExtensionAPI } from "../../src/index.js";

export default function registerPrintJsonFixture(pi: ExtensionAPI): void {
	const { TEST_PRINT_JSON_CASE: scenario, TEST_PRINT_JSON_EVENTS: trace } = process.env;
	if (!trace) throw new Error("Missing fixture event log");
	const write = (event: string) => appendFileSync(trace, `${event}\n`);
	const writeMessage = (type: string, message: AgentMessage) => {
		if (message.role !== "custom") write(`${type}:${messageKey(message)}`);
	};
	function messageKey(message: AgentMessage): string {
		return message.role === "toolResult" ? `${message.role}:${message.toolCallId}` : message.role;
	}
	pi.on("message_start", (event) => writeMessage("message_start", event.message));
	pi.on("message_end", (event) => writeMessage("message_end", event.message));
	pi.on("tool_execution_start", (event) => write(`tool_execution_start:${event.toolCallId}`));
	pi.on("tool_execution_end", (event) => write(`tool_execution_end:${event.toolCallId}`));

	const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux", reasoning: false }] });
	if (scenario === "parallel tools") {
		pi.registerTool({
			name: "fixture_parallel",
			label: "Fixture parallel tool",
			description: "Return a fixture result",
			executionMode: "parallel",
			parameters: Type.Object({}),
			async execute(id) {
				return { content: [{ type: "text", text: id === "second" ? "r".repeat(200 * 1024) : id }], details: {} };
			},
		});
		faux.setResponses([
			fauxAssistantMessage(
				["first", "second", "third"].map((id) => fauxToolCall("fixture_parallel", {}, { id })),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done."),
		]);
	} else {
		faux.setResponses([fauxAssistantMessage("Done.")]);
	}
	const provider = getApiProvider(faux.api);
	if (!provider) throw new Error("Faux API provider was not registered");
	pi.registerProvider("faux", {
		api: faux.api,
		apiKey: "faux-key",
		baseUrl: faux.getModel().baseUrl,
		models: faux.models,
		streamSimple: provider.streamSimple,
	});
}
