import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Model } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { ClaudeSdkProvider } from "../../src/core/extensions/builtin/claude-agent-sdk.js";

// Stop immediately before the contested record lock, after the provider has read active.
const lock = lockfile.lock;
lockfile.lock = async (path, options) => {
	await new Promise<void>((resolve) => {
		process.once("message", () => resolve());
		process.send?.("before-lock");
	});
	return lock(path, options);
};
const model: Model<string> = {
	id: "fixture",
	name: "fixture",
	api: "claude-agent-sdk",
	provider: "claude-sdk",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 2000,
	maxTokens: 128,
};
const provider = new ClaudeSdkProvider(process.argv[2], ({ options }) => {
	process.send?.(options.env?.CLAUDE_CONFIG_DIR);
	return Object.assign(
		(async function* () {
			yield { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "test turn" }] } };
		})() as AsyncIterable<SDKMessage>,
		{ initializationResult: async () => ({ claude_code_version: "2.1.325" }) },
	);
});
try {
	await provider
		.streamSimple(model, { messages: [{ role: "user", content: "test", timestamp: 0 }] }, { sessionId: "shared" })
		.result();
} finally {
	process.disconnect();
}
