import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { streamSimple } from "@earendil-works/pi-ai";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { expect, it } from "vitest";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR } from "../src/config.js";
import { configureHttpDispatcher } from "../src/core/http-dispatcher.js";
import { createHarness } from "./suite/harness.js";

// Advance only the pinned Undici dispatcher's clock, not timers used by fetch or retry.
const { tick } = createRequire(import.meta.url)("undici/lib/util/timers.js") as { tick: (ms: number) => void };

const CHUNK = 'data: {"choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n';
const END = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

async function withServer(
	timeoutMs: number,
	onRequest: (response: ServerResponse) => void,
	run: (url: string) => Promise<void>,
): Promise<void> {
	const previous = getGlobalDispatcher();
	const server = createServer((request, response) => {
		request.resume();
		onRequest(response);
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		configureHttpDispatcher(timeoutMs);
		await run(`http://127.0.0.1:${address.port}`);
	} finally {
		const active = getGlobalDispatcher();
		setGlobalDispatcher(previous);
		server.closeAllConnections();
		await server[Symbol.asyncDispose]();
		if (active !== previous) await active.destroy();
	}
}

function beginStream(response: ServerResponse): void {
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.write(CHUNK);
}

it.each(["HEADERS", "BODY"] as const)(
	"pi-6b7ht: rejects stalled %s with the native timeout and recovers",
	async (phase) => {
		let requests = 0;
		await withServer(
			100,
			(res) => {
				if (++requests === 2) res.end("recovered");
				else if (phase === "BODY") beginStream(res);
			},
			async (url) => {
				const pending = fetch(url, { signal: AbortSignal.timeout(4_000) });
				const read = phase === "BODY" ? (await pending).text() : pending;
				await expect(read).rejects.toMatchObject({ cause: { code: `UND_ERR_${phase}_TIMEOUT` } });
				expect(await (await fetch(url, { signal: AbortSignal.timeout(4_000) })).text()).toBe("recovered");
			},
		);
	},
);

it.each([
	["active stream", 10_000, 6_000],
	["disabled timeout", 0, 302_000],
] as const)("pi-6b7ht: completes the %s scenario beyond the idle bound", async (_label, timeoutMs, chunkDelay) => {
	let responseToFinish: ServerResponse | undefined;
	await withServer(
		timeoutMs,
		(res) => {
			beginStream(res);
			responseToFinish = res;
		},
		async (url) => {
			const response = await fetch(url);
			const reader = response.body?.getReader();
			if (!reader) throw new Error("Expected response body");
			const res = responseToFinish;
			if (!res) throw new Error("Expected the server to have started the response");
			const decoder = new TextDecoder();
			for (let i = 0; i < 3; i++) {
				const chunk = await reader.read();
				expect(decoder.decode(chunk.value)).toBe(CHUNK);
				tick(0);
				tick(chunkDelay);
				if (i < 2) res.write(CHUNK);
			}
			res.end();
			await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
		},
	);
});

it("pi-6b7ht: CLI applies HTTP idle settings from --cwd rather than the launch directory", async () => {
	const root = mkdtempSync(join(tmpdir(), "http-idle-cli-"));
	try {
		const project = join(root, "project");
		const localSettings = join(project, CONFIG_DIR_NAME);
		mkdirSync(localSettings, { recursive: true });
		writeFileSync(join(localSettings, "settings.json"), '{"httpIdleTimeoutMs":-1}');
		await expect(
			promisify(execFile)(
				process.execPath,
				[
					"--import",
					resolve("../../node_modules/tsx/dist/loader.mjs"),
					resolve("src/cli.ts"),
					"--cwd",
					project,
					"--offline",
					"--mode",
					"daemon",
				],
				{
					cwd: root,
					env: { ...process.env, [ENV_AGENT_DIR]: root, TSX_TSCONFIG_PATH: resolve("../../tsconfig.json") },
					signal: AbortSignal.timeout(8_000),
				},
			),
		).rejects.toMatchObject({ stderr: expect.stringContaining("Invalid httpIdleTimeoutMs setting") });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("pi-6b7ht: retries a stalled model stream once and completes the turn", async () => {
	const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } } });
	let requests = 0;
	try {
		await withServer(
			100,
			(res) => {
				beginStream(res);
				if (++requests === 2) res.end(END);
			},
			async (baseUrl) => {
				const model = { ...harness.getModel(), api: "openai-completions" as const, provider: "openai", baseUrl };
				const bound = AbortSignal.timeout(5_000);
				harness.session.agent.streamFn = (_model, context, options) =>
					streamSimple(model, context, {
						...options,
						apiKey: "loopback-test",
						signal: options?.signal ? AbortSignal.any([bound, options.signal]) : bound,
					});
				await harness.session.prompt("test");
				expect(requests, JSON.stringify(harness.session.messages.at(-1))).toBe(2);
				expect(harness.eventsOfType("auto_retry_start").map((event) => event.attempt)).toEqual([1]);
				expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
				expect(harness.session.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: "hello" }],
				});
			},
		);
	} finally {
		harness.cleanup();
	}
});
