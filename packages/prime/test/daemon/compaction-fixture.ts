import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, type fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import type { openHostedSession } from "../../src/daemon/worker.ts";

export const cutoffModel = { contextWindow: 5500, maxTokens: 100 };
const cutoffSettings = { keepRecentTokens: 2100, reserveTokens: 2500 };
const files = ["alpha", "beta", "gamma"];

// Real hosted sessions load this extension. It replaces only the summary request,
// and can hold a compaction or turn boundary while the real producer admits input.
export function cutoffFixture(
	dir: string,
	agent: string,
	faux: ReturnType<typeof fauxProvider>,
	routed: boolean,
	cleanups: (() => void | Promise<void>)[],
) {
	const settingsPath = join(agent, "settings.json");
	const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
	writeFileSync(settingsPath, JSON.stringify({ ...settings, compaction: cutoffSettings }));
	mkdirSync(join(agent, "extensions"), { recursive: true });
	const key = `cutoff372:${agent}`;
	const extension = (pi: ExtensionAPI) => {
		if (routed) {
			pi.registerVirtualModel({
				provider: "router372",
				id: "auto",
				name: "Auto",
				contextWindow: cutoffModel.contextWindow,
				thinkingLevels: ["low"],
				route: () => ({ model: faux.getModel(), thinkingLevel: "off" }),
			});
		}
		pi.registerCommand("forward372", {
			handler: async (text) => {
				await Promise.resolve();
				pi.sendUserMessage(text);
			},
		});
		pi.registerCommand("forward-custom372", {
			handler: async (text) => {
				await Promise.resolve();
				pi.sendMessage({ customType: "forwarded-command", content: text, display: true }, { triggerTurn: true });
			},
		});
		pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
			++attempts;
			await hooks.compact?.(attempts);
			return { compaction: { summary: "Earlier context compacted", firstKeptEntryId, tokensBefore } };
		});
		pi.on("context", (event) => {
			if (hooks.omit)
				return {
					messages: event.messages.filter(
						(message) =>
							message.role !== "custom" ||
							typeof message.content !== "string" ||
							!message.content.includes(hooks.omit!),
					),
				};
		});
		pi.on("turn_end", async () => {
			await hooks.turnEnd?.(requests.length);
		});
		hooks.extension = pi;
	};
	Object.defineProperty(globalThis, key, { value: extension, configurable: true });
	cleanups.push(() => {
		Reflect.deleteProperty(globalThis, key);
	});
	writeFileSync(join(agent, "extensions", "cutoff.ts"), `export default globalThis[${JSON.stringify(key)}];`);
	for (const file of files) writeFileSync(join(dir, `${file}.txt`), `marker-${file} ${"x".repeat(4000)}`);
	const hooks: {
		omit?: string;
		compact?: (attempt: number) => void | Promise<void>;
		turnEnd?: (request: number) => void | Promise<void>;
		extension?: ExtensionAPI;
	} = {};
	const requests: { context: TranscriptContext; compactions: number }[] = [];
	let attempts = 0;
	let compactions = 0;
	let active: AgentSession;
	let resumedBy: string | undefined;
	let resumeRequest = 0;
	const respond = (context: TranscriptContext) => {
		requests.push({ context, compactions });
		const index = requests.length;
		if (resumedBy && resumeRequest === 0 && JSON.stringify(context.messages).includes(resumedBy))
			resumeRequest = index;
		const results = context.messages.filter((message) => message.role === "toolResult");
		const missing = files.find(
			(file) =>
				!results.some((message) =>
					message.content.some((part) => part.type === "text" && part.text.startsWith(`marker-${file} `)),
				),
		);
		const timestamp = 1000; // Equal usage timestamps stay stale after a successful compaction.
		// Repeat previously seen output for four requests, then answer. A fresh
		// output history is needed to survive the extra epoch and reach the answer.
		if (resumeRequest && index === resumeRequest + 4)
			return fauxAssistantMessage("answered new input", { timestamp });
		if (index >= 20 || !missing) return fauxAssistantMessage("script bound reached", { timestamp });
		return fauxAssistantMessage(fauxToolCall("read", { path: `${missing}.txt` }), {
			stopReason: "toolUse",
			timestamp,
		});
	};
	const arm = () => faux.setResponses(Array.from({ length: 20 }, () => respond));
	arm();
	const diagnostics = () =>
		JSON.stringify({
			compactions,
			attempts,
			requests: requests.map((r) => r.compactions),
			last: active.getLastAssistantText(),
			entries: active.sessionManager.getEntries().map((e) => (e.type === "custom_message" ? e.customType : e.type)),
			error: active.sessionManager
				.getEntries()
				.flatMap((e) => (e.type === "message" && e.message.role === "assistant" ? [e.message.errorMessage] : [])),
		});
	return {
		arm,
		hooks,
		requests,
		expectInput(marker: string, at = 7) {
			expect(resumeRequest, diagnostics()).toBe(at);
			expect(requests, diagnostics()).toHaveLength(at + 4);
			expect(JSON.stringify(requests[at - 1].context.messages)).toContain(marker);
			expect(active.getLastAssistantText()).toBe("answered new input");
		},
		resumeBy(marker: string) {
			resumedBy = marker;
			resumeRequest = 0;
		},
		async bind(host: Awaited<ReturnType<typeof openHostedSession>>) {
			active = host.session;
			host.session.subscribe((event) => {
				if (event.type === "compaction_end" && event.result) compactions++;
			});
			if (routed) {
				await host.session.modelRuntime.setRuntimeApiKey(faux.getModel().provider, "faux-fixture-key");
				await host.session.setModel(host.session.modelRuntime.getModel("router372", "auto")!);
			}
		},
		assertCutoff(count = 1) {
			expect(
				active.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom_message" && entry.customType === "compaction-cutoff"),
				diagnostics(),
			).toHaveLength(count);
		},
	};
}

export function beforeFourthCompaction(fixture: ReturnType<typeof cutoffFixture>, queue: () => Promise<void>) {
	fixture.hooks.compact = async (attempt) => {
		if (attempt === 4) await queue();
	};
}
