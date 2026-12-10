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
import { createDeferred } from "./suite/scheduling.js";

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

it.each(["x", 42])("pi-6b7ht: forwards a non-object abort reason %j to the response handler", async (reason) => {
	await withServer(60_000, beginStream, async (origin) => {
		const aborted = createDeferred<void>();
		let responseError: unknown;
		getGlobalDispatcher().dispatch(
			{ origin, path: "/", method: "GET" },
			{
				onRequestStart(controller) {
					controller.abort(reason as unknown as Error);
					aborted.resolve();
				},
				onResponseError(_controller, error) {
					responseError = error;
				},
			},
		);
		// Undici calls the response error handler from abort().
		await aborted.promise;
		expect(responseError).toBe(reason);
	});
});

it("pi #6133: survives a response error callback throwing during a body timeout", async () => {
	await withServer(100, beginStream, async (origin) => {
		const failure = createDeferred<Error>();
		getGlobalDispatcher().dispatch(
			{ origin, path: "/", method: "GET" },
			{
				onRequestStart() {},
				onResponseError(_controller, error) {
					failure.resolve(error);
					throw new Error("response error callback threw");
				},
			},
		);
		await expect(failure.promise).resolves.toMatchObject({ code: "UND_ERR_BODY_TIMEOUT" });
	});
});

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

async function runTimeoutCli(scope: "global" | "project", setting: number | string, entry: string[]) {
	const root = mkdtempSync(join(tmpdir(), "http-idle-cli-"));
	try {
		const project = join(root, "project");
		const projectSettings = join(project, CONFIG_DIR_NAME);
		mkdirSync(projectSettings, { recursive: true });
		writeFileSync(
			join(root, "settings.json"),
			JSON.stringify({ httpIdleTimeoutMs: scope === "global" ? setting : 9_000 }),
		);
		if (scope === "project") {
			writeFileSync(join(projectSettings, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: setting }));
		}
		return await promisify(execFile)(
			process.execPath,
			[
				"--import",
				resolve("../../node_modules/tsx/dist/loader.mjs"),
				...entry,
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
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

it.each(["global", "project"] as const)(
	"pi-6b7ht: CLI reports the invalid %s HTTP idle timeout without a stack",
	async (scope) => {
		const run = runTimeoutCli(scope, -1, [resolve("src/cli.ts")]);
		const path = scope === "project" ? join("project", CONFIG_DIR_NAME, "settings.json") : "settings.json";
		await expect(run).rejects.toMatchObject({
			code: 1,
			stderr: expect.stringContaining(`Error: Invalid httpIdleTimeoutMs setting in ${scope} settings file `),
		});
		await expect(run).rejects.toMatchObject({ stderr: expect.stringContaining(`${path}: -1 (expected `) });
		await expect(run).rejects.not.toMatchObject({ stderr: expect.stringMatching(/^\s+at /m) });
	},
);

it.each([
	[12_345, 12_345],
	["disabled", 0],
])("pi-6b7ht: CLI uses project HTTP idle timeout %s from --cwd", async (setting, expected) => {
	const { stderr } = await runTimeoutCli("project", setting, [
		"--input-type=module",
		"--eval",
		`import { main } from ${JSON.stringify(resolve("src/main.ts"))};
		await main(process.argv.slice(1), { configureHttpDispatcher(timeoutMs) {
			console.error("dispatch timeout:", timeoutMs);
			process.exit(0);
		} });`,
		"--",
	]);
	expect(stderr).toContain(`dispatch timeout: ${expected}\n`);
});

it.each([
	{ phase: "BODY", retry: false },
	{ phase: "HEADERS", retry: false },
	{ phase: "BODY", retry: true },
])("pi-6b7ht: handles a stalled $phase model stream with retry=$retry", async ({ phase, retry }) => {
	const harness = await createHarness({ settings: { retry: { enabled: retry, maxRetries: 1, baseDelayMs: 1 } } });
	let requests = 0;
	try {
		await withServer(
			100,
			(res) => {
				if (++requests === 2) {
					beginStream(res);
					res.end(END);
				} else if (phase === "BODY") beginStream(res);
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
				const last = harness.session.messages.at(-1);
				expect(requests, JSON.stringify(last)).toBe(retry ? 2 : 1);
				expect(harness.eventsOfType("auto_retry_start").map((event) => event.attempt)).toEqual(retry ? [1] : []);
				expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual(retry ? [true] : []);
				if (retry) {
					expect(last).toMatchObject({
						role: "assistant",
						stopReason: "stop",
						content: [{ type: "text", text: "hello" }],
					});
				} else {
					expect(last).toMatchObject({
						role: "assistant",
						stopReason: "error",
						errorMessage: "No data from provider for 0.1s (httpIdleTimeoutMs)",
						diagnostics: [
							expect.objectContaining({
								type: "provider_stream_failure",
								details: { kind: "timeout", providerErrorType: `UND_ERR_${phase}_TIMEOUT` },
							}),
						],
					});
				}
			},
		);
	} finally {
		harness.cleanup();
	}
});
