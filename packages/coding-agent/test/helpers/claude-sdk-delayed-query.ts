import { readFileSync } from "node:fs";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Context, Model } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { ClaudeSdkProvider } from "../../src/core/extensions/builtin/claude-agent-sdk.js";

// Stop immediately before the contested record lock, after the provider has read active.
const mode = process.argv[4];
const restart = mode?.startsWith("restart-");
const rejection = mode === "rejected" || mode === "fable-rejected";
let locks = 0;
const lock = lockfile.lock;
if (!restart)
	lockfile.lock = async (path, options) => {
		await new Promise<void>((resolve) => {
			process.once("message", () => resolve());
			process.send?.(locks++ === 0 ? "before-lock" : "before-move");
		});
		return lock(path, options);
	};
const model: Model<string> = {
	id: mode?.includes("fable") ? "fixture-fable" : "fixture",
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
	process.send?.(
		mode === "restart-fable"
			? { folder: options.env?.CLAUDE_CONFIG_DIR, resume: options.resume }
			: options.env?.CLAUDE_CONFIG_DIR,
	);
	return Object.assign(
		(async function* () {
			if (mode === "restart-reject" && options.env?.CLAUDE_CONFIG_DIR === process.argv[5]) {
				yield { type: "rate_limit_event", rate_limit_info: { status: "rejected" } };
			} else if (restart) {
				yield {
					type: "stream_event",
					event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "answer" } },
				};
				yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn" };
			} else if (rejection && options.env?.CLAUDE_CONFIG_DIR === (mode === "fable-rejected" ? "/two" : "/one"))
				yield {
					type: "rate_limit_event",
					rate_limit_info: {
						status: "rejected",
						rateLimitType: "five_hour",
						resetsAt: Math.floor(Date.now() / 1000) + 3600,
					},
				};
			else
				yield {
					type: "assistant",
					error: "rate_limit",
					message: { content: [{ type: "text", text: "test turn" }] },
				};
		})() as AsyncIterable<SDKMessage>,
		{ initializationResult: async () => ({ claude_code_version: "2.1.325" }) },
	);
});
try {
	const message = await provider
		.streamSimple(
			model,
			mode === "restart-fable"
				? (JSON.parse(readFileSync(process.argv[5], "utf8")) as Context)
				: { messages: [{ role: "user", content: "test", timestamp: 0 }] },
			{ sessionId: restart ? process.argv[6] : "shared" },
		)
		.result();
	if (restart)
		process.send?.(
			mode === "restart-fable"
				? {
						stop: message.stopReason,
						diagnostics: message.diagnostics?.map(({ type, details }) => ({ type, details })) ?? [],
					}
				: message.stopReason,
		);
} finally {
	process.disconnect();
}
