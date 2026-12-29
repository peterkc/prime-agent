#!/usr/bin/env node

import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { agentDirEnvName } from "./agent-dir-env.mjs";

const WORKER_MARKER = "PI_CODEMODE_WORKER_OK";
const SUCCESS_MARKER = "PI_CODEMODE_BINARY_SMOKE_OK";
const FAILURE_MARKER = "PI_CODEMODE_BINARY_SMOKE_FAILED";
const TIMEOUT_MS = 30_000;
const execFileAsync = promisify(execFile);

function completionChunk(id, delta, finishReason = null, usage) {
	return {
		id,
		object: "chat.completion.chunk",
		created: 0,
		model: "codemode-smoke",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	};
}

function sendCompletion(response, chunks) {
	response.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "close",
	});
	for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
	response.end("data: [DONE]\n\n");
}

async function readRequest(request) {
	let body = "";
	for await (const chunk of request) body += chunk.toString();
	return body;
}

/** A compiled binary has package.json beside it; a Node entry point finds the nearest one above it. */
function findManifest(binary) {
	if (extname(binary) !== ".js") return join(dirname(binary), "package.json");
	let dir = dirname(binary);
	while (!existsSync(join(dir, "package.json"))) {
		if (dir === dirname(dir)) throw new Error(`No package.json found above ${binary}`);
		dir = dirname(dir);
	}
	if (basename(dir) === "dist" && existsSync(join(dirname(dir), "package.json"))) dir = dirname(dir);
	return join(dir, "package.json");
}

function toolResultContainsMarker(body) {
	const payload = JSON.parse(body);
	return (
		Array.isArray(payload.messages) &&
		payload.messages.some(
			(message) => message?.role === "tool" && JSON.stringify(message.content).includes(WORKER_MARKER),
		)
	);
}

async function smokeDaemon(binary, tempDir, agentDirVariable) {
	const socket = join(tempDir, "daemon.sock");
	const env = {
		HOME: tempDir,
		USERPROFILE: tempDir,
		SystemRoot: process.env.SystemRoot,
		PI_AGENT_HOME: tempDir,
		[agentDirVariable]: tempDir,
		PI_OFFLINE: "1",
		NPM_CONFIG_UPDATE_NOTIFIER: "false",
	};
	await writeFile(join(tempDir, "settings.json"), JSON.stringify({ agentMessageTransport: "native", defaultTools: ["codemode"] }));
	// Bun's embedded root differs by platform and build mode. Capture the launcher's own path and the role it forks.
	await writeFile(join(tempDir, "observe-fork.mjs"), `
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
delete process.env.BUN_OPTIONS; // Observe only the launcher, not the daemon processes it starts.
const fork = childProcess.fork;
childProcess.fork = function (entry, ...args) {
	const role = args[0]?.[0] ?? fileURLToPath(entry);
	const aot = args[0]?.[0] !== undefined;
	writeFileSync("launch.json", JSON.stringify({ role, aot, script: process.argv[1] }));
	// The supervisor publishes a filesystem socket and checks its Unix owner. Windows exercises selection only.
	if (process.platform === "win32") process.exit(0);
	return fork.call(this, entry, ...args);
};
syncBuiltinESMExports();
`);
	const run = (args, extraEnv) =>
		spawnSync(binary, args, { cwd: tempDir, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: TIMEOUT_MS });
	let firstFailure;
	let started = "";
	try {
		const start = run(["daemon", "start", "--socket", socket], { BUN_OPTIONS: "--preload=./observe-fork.mjs" });
		started = start.stdout?.trim();
		if (start.status !== 0 || start.error) throw new Error(`Daemon start failed: ${start.error ?? start.stderr}`);
		if (process.platform !== "win32" && !existsSync(socket)) throw new Error("Daemon start did not publish its socket");
		const { role, aot, script } = JSON.parse(await readFile(join(tempDir, "launch.json"), "utf8"));
		// Extensions use this form to start a nested pi-agent. See getPiInvocation() in the subagent example.
		if (!/^(\/\$bunfs\/root\/|[A-Za-z]:[\\/]~BUN[\\/]root[\\/])/.test(script)) {
			throw new Error(`Unexpected virtual script path: ${script}`);
		}
		// Only an AOT build passes the role as an argument. Its embedded role files also have .ts paths.
		for (const path of aot ? [role, role.replace(/\.js$/, ".ts")] : [role]) {
			const probe = execFileAsync(binary, [path], { cwd: tempDir, env, timeout: TIMEOUT_MS });
			probe.child.stdin.end();
			const rejected = await probe.then(
				({ stderr }) => ({ code: 0, stderr }),
				(error) => error,
			);
			if (rejected.code !== 1 || !rejected.stderr?.includes("starts only from its parent process")) {
				throw new Error(
					`Standalone role ${path} did not refuse missing IPC (exit ${rejected.code}): ${rejected.stderr || rejected.message || ""}`,
				);
			}
		}
		if (process.platform !== "win32") {
			const daemon = (...args) =>
				execFileAsync(binary, ["daemon", ...args, "--socket", socket], { cwd: tempDir, env, timeout: TIMEOUT_MS });
			const { stdout } = await daemon("create", "--model", "codemode-smoke/codemode-smoke");
			const { activeSessionId, sessionPath } = JSON.parse(stdout);
			await daemon("prompt", activeSessionId, "Run the hosted codemode binary smoke test.");
			await daemon("wait", activeSessionId);
			const transcript = await readFile(sessionPath, "utf8");
			if (!transcript.includes(SUCCESS_MARKER)) throw new Error(`Hosted codemode smoke failed:\n${transcript}`);
			console.log("PI_HOSTED_CODEMODE_BINARY_SMOKE_OK");
		}
	} catch (error) {
		firstFailure = error;
		throw error;
	} finally {
		if (process.platform !== "win32" && existsSync(socket)) {
			const stop = run(["daemon", "stop", "--socket", socket]);
			if (stop.status !== 0 || stop.error || existsSync(socket)) {
				const message = `Daemon stop failed (started ${started}): ${stop.error ?? stop.stderr}`;
				if (!firstFailure) throw new Error(message);
				console.error(message);
			}
		}
	}
	if (process.platform === "win32")
		console.log("Hosted codemode skipped on Windows: daemon start/stop needs a Unix socket and owner check.");
	console.log("PI_BINARY_ROLE_SMOKE_OK");
}

async function main() {
	const binaryArg = process.argv[2];
	if (!binaryArg || process.argv.length !== 3) {
		throw new Error("Usage: node scripts/smoke-test-codemode-binary.mjs <pi-binary>");
	}
	const binary = resolve(binaryArg);
	const agentDirVariable = agentDirEnvName(findManifest(binary));
	const tempDir = await mkdtemp(join(tmpdir(), "pi-codemode-binary-smoke-"));
	let requestCount = 0;
	const server = createServer(async (request, response) => {
		if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
			response.writeHead(404).end();
			return;
		}
		const body = await readRequest(request);
		requestCount++;
		const id = `chatcmpl-codemode-smoke-${requestCount}`;
		if (requestCount === 1) {
			sendCompletion(response, [
				completionChunk(id, {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "call_codemode_smoke",
							type: "function",
							function: {
								name: "codemode",
								arguments: JSON.stringify({ code: 'text("PI_CODEMODE_WORKER_" + "OK")' }),
							},
						},
					],
				}),
				completionChunk(id, {}, "tool_calls", { prompt_tokens: 1, completion_tokens: 1 }),
			]);
			return;
		}
		const marker = toolResultContainsMarker(body) ? SUCCESS_MARKER : FAILURE_MARKER;
		sendCompletion(response, [
			completionChunk(id, { role: "assistant", content: marker }),
			completionChunk(id, {}, "stop", { prompt_tokens: 1, completion_tokens: 1 }),
		]);
	});

	try {
		await new Promise((resolveListen, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolveListen);
		});
		const javaScript = extname(binary) === ".js";
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Smoke-test server did not bind to a TCP port");
		await writeFile(
			join(tempDir, "models.json"),
			JSON.stringify({
				providers: {
					"codemode-smoke": {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-completions",
						apiKey: "smoke-test",
						models: [{ id: "codemode-smoke" }],
					},
				},
			}),
		);

		const piArgs = [
			"--provider",
			"codemode-smoke",
			"--model",
			"codemode-smoke",
			"--tools",
			"codemode",
			"--print",
			"--no-session",
			"--offline",
			"--no-context-files",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"Run the codemode binary smoke test.",
		];
		const child = spawn(javaScript ? process.execPath : binary, javaScript ? [binary, ...piArgs] : piArgs, {
			cwd: tempDir,
			env: {
				...process.env,
				[agentDirVariable]: tempDir,
				PI_OFFLINE: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		const exitCode = await new Promise((resolveExit, reject) => {
			const timer = setTimeout(() => {
				child.kill();
				reject(new Error(`Smoke test timed out after ${TIMEOUT_MS} ms`));
			}, TIMEOUT_MS);
			child.once("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				resolveExit(code);
			});
		});
		if (exitCode !== 0 || !stdout.includes(SUCCESS_MARKER) || requestCount < 2) {
			throw new Error(
				`Codemode binary smoke test failed (exit ${exitCode}, requests ${requestCount})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
			);
		}
		process.stdout.write(stdout);
		if (!javaScript) {
			requestCount = 0; // The hosted worker must execute a fresh tool turn.
			await smokeDaemon(binary, tempDir, agentDirVariable);
		}
	} finally {
		await new Promise((resolveClose) => server.close(resolveClose));
		await rm(tempDir, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
