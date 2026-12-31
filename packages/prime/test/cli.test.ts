import childProcess, { execFile, execFileSync, fork, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { on, once } from "node:events";
import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net, { type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSpaceAuth } from "@cotal-ai/core";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import {
	ENV_AGENT_DIR,
	initTheme,
	ModelRuntime,
	main,
	ProjectTrustStore,
	resolveLocations,
	SessionManager,
	SessionSelectorComponent,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreStdout } from "../../coding-agent/src/core/output-guard.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { run } from "../src/cli.ts";
import { launchWindow, waitForLaunchDaemon } from "../src/daemon/attach.ts";
import { readEnrollment } from "../src/daemon/cotal-names.ts";
import { acquireSessionLease } from "../src/daemon/lease.ts";
import * as daemonProtocol from "../src/daemon/protocol.ts";
import { DaemonStorage } from "../src/daemon/storage.ts";
import { bootstrapBroker, reserveLoopback, startBroker, writeMeshConfig } from "./daemon/fixtures.ts";
import { wire } from "./daemon/wire.ts";

const provider = "openai-codex";
const freshCredential: OAuthCredential = {
	type: "oauth",
	access: "fresh-token",
	refresh: "refresh-token",
	expires: 4_102_444_800_000,
};
const originalDispatcher = getGlobalDispatcher();
const originalTitle = process.title;
const originalExitCode = process.exitCode;
const originalEmitWarning = process.emitWarning;
const originalCertificates = tls.getCACertificates("default");
const networkGlobals = [
	"fetch",
	"Headers",
	"Response",
	"Request",
	"FormData",
	"WebSocket",
	"CloseEvent",
	"ErrorEvent",
	"MessageEvent",
	"EventSource",
] as const;

let dir: string;
let initial: Agent;
type Cleanup = () => Promise<void>;
const cleanups: Cleanup[] = [];

async function runCleanups(pending: Cleanup[]): Promise<void> {
	const errors: unknown[] = [];
	while (pending.length) {
		try {
			await pending.pop()!();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length) throw new AggregateError(errors, "CLI fixture did not close");
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "prime-cli-proxy-"));
	mkdirSync(join(dir, "agent"));
	vi.stubEnv(ENV_AGENT_DIR, join(dir, "agent"));
	for (const name of [
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"http_proxy",
		"https_proxy",
		"NO_PROXY",
		"no_proxy",
		"NODE_USE_ENV_PROXY",
	])
		vi.stubEnv(name, undefined);
	vi.stubEnv("PI_OFFLINE", "1");
	for (const name of networkGlobals) vi.stubGlobal(name, globalThis[name]);
	initial = new Agent();
	setGlobalDispatcher(initial);
	process.exitCode = 0;
});

afterEach(async () => {
	try {
		const dispatcher = getGlobalDispatcher();
		setGlobalDispatcher(originalDispatcher);
		cleanups.push(() => initial.destroy());
		if (dispatcher !== initial) cleanups.push(() => dispatcher.destroy());
		await runCleanups(cleanups);
	} finally {
		tls.setDefaultCACertificates(originalCertificates);
		process.title = originalTitle;
		process.exitCode = originalExitCode;
		process.emitWarning = originalEmitWarning;
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true, force: true });
	}
});

/** A client that is gone resets the connection or breaks a late write. Any other error still fails the run. */
function allowClientGone(error: NodeJS.ErrnoException) {
	if (error.code !== "ECONNRESET" && error.code !== "EPIPE") throw error;
}

it("refuses an oversized launch frame before writing a command", async () => {
	const path = join(dir, "launch-limit.sock");
	const sockets = new Set<Socket>();
	const incoming: string[] = [];
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("error", allowClientGone);
		socket.once("close", () => sockets.delete(socket));
		socket.setEncoding("utf8");
		socket.on("data", (data: string) => incoming.push(data));
		socket.write(`${JSON.stringify(daemonProtocol.greeting)}\n`);
	});
	server.listen(path);
	await once(server, "listening");
	try {
		const start = vi.fn();
		await expect(
			launchWindow(
				{
					args: { messages: [], fileArgs: [], unknownFlags: new Map(), resumeFlags: [], diagnostics: [] },
					input: { files: [], messages: ["é".repeat(daemonProtocol.TERMINAL_LINE_BYTES / 2)] },
					locations: resolveLocations({ daemonSocketFlag: path }),
					cwd: dir,
					target: { type: "create" },
					programResumeToken: undefined,
					resolveTrust: async () => undefined,
					onOpened: vi.fn(),
				},
				start,
			),
		).rejects.toMatchObject({
			code: "terminal_frame_too_large",
			message: "Launch command exceeds the window wire limit",
		});
		expect(start).not.toHaveBeenCalled();
		await Promise.all([...sockets].map((socket) => new Promise((done) => socket.once("close", done))));
		expect(incoming).toEqual([]);
	} finally {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((done) => server.close(() => done()));
	}
});

it.each(["wait", "kill", "restart"])("refuses extra arguments to daemon %s without sending", async (verb) => {
	const send = vi.spyOn(daemonProtocol, "request").mockResolvedValue(undefined);
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const output = vi.spyOn(console, "log").mockImplementation(() => {});
	if (verb === "wait") {
		await run(["daemon", "wait", "--help"], main);
		expect(process.exitCode).toBe(0);
		expect(output).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Wait returns when no run is active"));
		output.mockClear();
	}
	await run(["daemon", verb, "session-id", "extra"], main);
	expect(send).not.toHaveBeenCalled();
	expect(process.exitCode).toBe(1);
	expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Usage: pi-agent daemon"));
	expect(output).not.toHaveBeenCalled();
});

it("refuses malformed notify selectors without contacting the default daemon", async () => {
	const send = vi
		.spyOn(daemonProtocol, "request")
		.mockRejectedValue(new daemonProtocol.DaemonError("command_not_dispatched", "Fixture refused"));
	const output = vi.spyOn(console, "log").mockImplementation(() => {});
	for (const argv of [
		["--json", "recipient", "--", "text"],
		["--daemon-socket", "--json", "recipient", "--", "text"],
		["--daemon-socket=--json", "--json", "recipient", "--", "text"],
		["--daemon-socket", "socket", "--json", "--json", "recipient", "--", "text"],
	]) {
		await run(["notify", ...argv], main);
		expect(process.exitCode).toBe(1);
		expect(JSON.parse(output.mock.calls.at(-1)![0])).toMatchObject({ outcome: "failed" });
	}
	expect(send).not.toHaveBeenCalled();
});

it.each([
	["not stored", new daemonProtocol.DaemonError("mesh_not_stored", "No recipient"), 1],
	["unsupported capability", new daemonProtocol.DaemonError("unsupported_capability", "Not advertised: notify"), 1],
	["connection failure", Object.assign(new Error("Socket path is not a directory"), { code: "ENOTDIR" }), 1],
	["lost reply", new daemonProtocol.DaemonError("command_result_uncertain", "Lost broker reply"), 2],
	["invalid receipt", undefined, 2],
] as const)("prints one notify receipt for %s", async (outcome, failure, exitCode) => {
	const send = vi.spyOn(daemonProtocol, "request");
	if (failure) send.mockRejectedValueOnce(failure);
	else send.mockResolvedValueOnce({ deliveryStatus: "stored" });
	const output = vi.spyOn(console, "log").mockImplementation(() => {});
	const socket = join(dir, "selected.sock");
	await run(["notify", "--daemon-socket", socket, "--json", "recipient", "--", "--daemon-socket is text"], main);
	expect(send).toHaveBeenCalledExactlyOnceWith(
		{ type: "notify", target: "recipient", message: "--daemon-socket is text" },
		undefined,
		socket,
	);
	expect(process.exitCode).toBe(exitCode);
	expect(output).toHaveBeenCalledTimes(1);
	expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({
		outcome: exitCode === 1 ? "failed" : "unknown",
		...(outcome === "invalid receipt" && { error: expect.stringMatching(/^command_result_uncertain:/) }),
	});
});

it("runs later fixture cleanups even if an earlier cleanup throws", async () => {
	const ran: string[] = [];
	const first = new Error("daemon stop failed");
	const last = new Error("final cleanup failed");
	await expect(
		runCleanups([
			async () => {
				throw last;
			},
			async () => {
				ran.push("broker stopped");
			},
			async () => {
				throw first;
			},
		]),
	).rejects.toMatchObject({ name: "AggregateError", errors: [first, last] });
	expect(ran).toEqual(["broker stopped"]);
});

async function listen(server: http.Server | https.Server): Promise<number> {
	const sockets = new Set<Socket>();
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	cleanups.push(async () => {
		for (const socket of sockets) socket.destroy();
		if (server.listening)
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return (server.address() as AddressInfo).port;
}

function localCertificate() {
	const keyPath = join(dir, "key.pem");
	const certPath = join(dir, "cert.pem");
	const config = join(dir, "openssl.cnf");
	writeFileSync(
		config,
		"[req]\ndistinguished_name=dn\nx509_extensions=extensions\nprompt=no\n[dn]\nCN=localhost\n[extensions]\nsubjectAltName=IP:127.0.0.1\n",
	);
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-config",
			config,
			"-keyout",
			keyPath,
			"-out",
			certPath,
		],
		{ stdio: "ignore" },
	);
	const cert = readFileSync(certPath, "utf8");
	tls.setDefaultCACertificates([...originalCertificates, cert]);
	return { key: readFileSync(keyPath), cert, certPath };
}

async function services(variable: "HTTP_PROXY" | "HTTPS_PROXY") {
	const tlsOptions = variable === "HTTPS_PROXY" ? localCertificate() : undefined;
	const requests: string[] = [];
	const tunneled: string[] = [];
	const fixture: http.RequestListener = (request, response) => {
		requests.push(`${request.method} ${request.url}`);
		request.resume();
		if (request.url === "/v1/chat/completions") {
			response.setHeader("content-type", "text/event-stream");
			const chunk = {
				id: "test",
				object: "chat.completion.chunk",
				created: 0,
				model: "local-model",
				choices: [{ index: 0, delta: { content: "proxy-model-output" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			};
			response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
		} else if (request.url === "/login" || request.url === "/token") {
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify(freshCredential));
		} else {
			response.statusCode = 404;
			response.end();
		}
	};
	const port = await listen(tlsOptions ? https.createServer(tlsOptions, fixture) : http.createServer(fixture));
	const authority = `127.0.0.1:${port}`;
	const proxy = http.createServer((_request, response) => {
		response.statusCode = 405;
		response.end();
	});
	proxy.on("connect", (request, client, head) => {
		// This test proxy can connect only to its own fixture, never to an arbitrary host.
		if (request.url !== authority) {
			client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		tunneled.push(request.url);
		const upstream = net.connect(port, "127.0.0.1", () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			client.pipe(upstream).pipe(client);
		});
		upstream.on("error", () => client.destroy());
		client.on("error", () => upstream.destroy());
		client.on("close", () => upstream.destroy());
	});
	const proxyPort = await listen(proxy);
	vi.stubEnv(variable, `http://127.0.0.1:${proxyPort}`);
	return {
		url: `${tlsOptions ? "https" : "http"}://${authority}`,
		certPath: tlsOptions?.certPath,
		requests,
		tunneled,
		authority,
	};
}

function stubOAuth(url: string) {
	const create = ModelRuntime.create.bind(ModelRuntime);
	vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		const runtime = await create(options);
		const oauth = runtime.getProvider(provider)?.auth.oauth;
		if (!oauth) throw new Error("Expected OAuth provider");
		async function token(path: string): Promise<OAuthCredential> {
			const response = await fetch(`${url}/${path}`, { method: "POST", signal: AbortSignal.timeout(3000) });
			if (!response.ok) throw new Error(`Stub ${path} returned ${response.status}`);
			return (await response.json()) as OAuthCredential;
		}
		oauth.login = () => token("login");
		oauth.refresh = () => token("token");
		oauth.toAuth = async (credential) => ({ apiKey: credential.access });
		return runtime;
	});
}

function seedExpiredCredential() {
	writeFileSync(
		join(dir, "agent", "auth.json"),
		JSON.stringify({ [provider]: { ...freshCredential, access: "expired-token", expires: 0 } }),
	);
}

function readCredential() {
	return JSON.parse(readFileSync(join(dir, "agent", "auth.json"), "utf8"))[provider];
}

describe("CLI HTTP dispatcher", () => {
	it("AC-9: configures the dispatcher before invoking main", async () => {
		const fixture = await services("HTTP_PROXY");
		await run([], async () => {
			const response = await fetch(`${fixture.url}/login`, { method: "POST", signal: AbortSignal.timeout(3000) });
			expect(await response.json()).toEqual(freshCredential);
			expect(fixture.tunneled).toEqual([fixture.authority]);
		});
	});

	it.each(["HTTP_PROXY", "HTTPS_PROXY"] as const)("AC-9: sends a model request through %s", async (variable) => {
		const fixture = await services(variable);
		writeFileSync(
			join(dir, "agent", "models.json"),
			JSON.stringify({
				providers: {
					local: {
						baseUrl: `${fixture.url}/v1`,
						api: "openai-completions",
						apiKey: "test-key",
						models: [{ id: "local-model" }],
					},
				},
			}),
		);
		const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
		const child = spawn(
			process.execPath,
			[entry, "--print", "--offline", "--no-session", "--provider", "local", "--model", "local-model", "test"],
			{
				cwd: dir,
				env: { ...process.env, ...(fixture.certPath ? { NODE_EXTRA_CA_CERTS: fixture.certPath } : {}) },
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 10_000,
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		const [code] = await once(child, "close");
		expect(code, stderr).toBe(0);
		expect(stdout).toContain("proxy-model-output");
		expect(fixture.requests).toEqual(["POST /v1/chat/completions"]);
		expect(fixture.tunneled).toEqual([fixture.authority]);
	});

	it.each(["HTTP_PROXY", "HTTPS_PROXY"] as const)("AC-9: signs in through %s", async (variable) => {
		const fixture = await services(variable);
		stubOAuth(fixture.url);
		const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
		try {
			await run(["auth", "login", provider, "--no-browser"], main);
			expect(process.exitCode).toBe(0);
			expect(readCredential()).toEqual(freshCredential);
			expect(fixture.requests).toEqual(["POST /login"]);
			expect(fixture.tunneled).toEqual([fixture.authority]);
		} finally {
			if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY);
			else Reflect.deleteProperty(process.stdin, "isTTY");
			if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
			else Reflect.deleteProperty(process.stdout, "isTTY");
		}
	});

	it.each(["HTTP_PROXY", "HTTPS_PROXY"] as const)(
		"AC-9: refreshes an expired OAuth credential in auth check through %s",
		async (variable) => {
			const fixture = await services(variable);
			stubOAuth(fixture.url);
			seedExpiredCredential();
			const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
			await run(["auth", "check", "--provider", provider, "--json"], main);
			expect(process.exitCode).toBe(0);
			expect(output).toHaveBeenCalledWith(`${JSON.stringify({ status: "ready", provider, authType: "oauth" })}\n`);
			expect(readCredential()).toEqual(freshCredential);
			expect(fixture.requests).toEqual(["POST /token"]);
			expect(fixture.tunneled).toEqual([fixture.authority]);
		},
	);

	it.each(["HTTP_PROXY", "HTTPS_PROXY"] as const)(
		"AC-9: refreshes an expired OAuth credential in auth print-bearer-token through %s",
		async (variable) => {
			const fixture = await services(variable);
			stubOAuth(fixture.url);
			seedExpiredCredential();
			const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
			await run(["auth", "print-bearer-token", "--provider", provider], main);
			expect(process.exitCode).toBe(0);
			expect(output).toHaveBeenCalledWith("fresh-token\n");
			expect(readCredential()).toEqual(freshCredential);
			expect(fixture.requests).toEqual(["POST /token"]);
			expect(fixture.tunneled).toEqual([fixture.authority]);
		},
	);
});

it("the packaged entry does not inherit RLM_MAX_DEPTH", async () => {
	vi.stubEnv("RLM_MAX_DEPTH", "0");
	let seen: string | undefined = "not called";
	await run([], async () => {
		seen = process.env.RLM_MAX_DEPTH;
	});
	expect(seen).toBeUndefined();
});

it("reports the stack of a non-daemon startup error", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	function failDuringStartup(): never {
		throw new Error("fixture startup error");
	}
	await run([], async () => failDuringStartup());
	expect(process.exitCode).toBe(1);
	const logged = log.mock.calls[0]?.[0];
	expect(logged).toBeInstanceOf(Error);
	expect(logged.stack).toContain("at failDuringStartup");
});

function interactiveSessionLaunch(cwd: string) {
	vi.spyOn(process, "cwd").mockReturnValue(cwd);
	vi.stubEnv("PI_AGENT_HOME", join(dir, "product"));
	vi.stubEnv("PI_STARTUP_BENCHMARK", undefined);
	const terminal = [process.stdin, process.stdout].map((stream) => ({
		stream,
		descriptor: Object.getOwnPropertyDescriptor(stream, "isTTY"),
	}));
	for (const { stream } of terminal) Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
	return () => {
		for (const { stream, descriptor } of terminal) {
			if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
			else Reflect.deleteProperty(stream, "isTTY");
		}
	};
}

it("AC-36: native startup hands read-only session selections to the host before any plain writer", async () => {
	const cwd = realpathSync(dir);
	const sessions = join(dir, "sessions");
	vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", sessions);
	const file = join(sessions, "saved.jsonl");
	const transcript = JSON.stringify({
		type: "session",
		version: 3,
		id: "saved-id",
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd,
	});
	put(file, transcript);
	const alias = join(cwd, "alias.jsonl");
	symlinkSync(file, alias);
	const empty = join(cwd, "empty.jsonl");
	put(empty, "");
	const absent = join(cwd, "absent.jsonl");
	// Native open accepts headers and prefixes past the 1 MiB discovery scan. No trailing newline, so a repair would show.
	const largeId = "a".repeat(1024 * 1024 + 1);
	const largeHeader = join(cwd, "large-header.jsonl");
	const largeHeaderText = JSON.stringify({ type: "session", version: 3, id: largeId, cwd });
	put(largeHeader, largeHeaderText);
	const largePrefix = join(cwd, "large-prefix.jsonl");
	const largePrefixText = `${"x".repeat(1024 * 1024 + 1)}\n${JSON.stringify({ type: "session", version: 3, id: "large-prefix", cwd })}`;
	put(largePrefix, largePrefixText);
	const restoreTty = interactiveSessionLaunch(cwd);
	const denied = new Error("fixture refused hosted open");
	const writerReached = new Error("Reached the plain writer");
	const create = vi.spyOn(SessionManager, "create").mockImplementation(() => {
		throw writerReached;
	});
	const openPlain = vi.spyOn(SessionManager, "open").mockImplementation(() => {
		throw writerReached;
	});
	const open = vi.fn().mockResolvedValue(undefined);
	try {
		for (const [args, target] of [
			[[], { type: "create" }],
			[["--continue"], { type: "open", path: file, sessionId: "saved-id" }],
			[["--session", alias], { type: "open", path: file, sessionId: "saved-id" }],
			[["--session", "saved"], { type: "open", path: file, sessionId: "saved-id" }],
			[["--session", "saved-id"], { type: "open", path: file, sessionId: "saved-id" }],
			[["--session-id", "saved-id"], { type: "open", path: file, sessionId: "saved-id" }],
			[["--session", absent], { type: "create", path: absent }],
			[["--session", empty], { type: "create", path: empty }],
			[["--session", largeHeader], { type: "open", path: largeHeader, sessionId: largeId }],
			[["--session", largePrefix], { type: "open", path: largePrefix, sessionId: "large-prefix" }],
			[["--fork", file], { type: "fork", sourcePath: file }],
		] as const) {
			open.mockClear();
			await main([...args], { interactiveLaunch: { open } });
			expect(open).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					cwd,
					target,
					locations: expect.objectContaining({ sessionRoot: expect.objectContaining({ path: sessions }) }),
				}),
			);
		}
		const invalid = join(cwd, "invalid.jsonl");
		put(invalid, "not a transcript");
		open.mockClear();
		const refused = new Error("invalid selection refused");
		const exit = vi.spyOn(process, "exit").mockImplementationOnce(() => {
			throw refused;
		});
		const diagnostic = vi.spyOn(console, "error").mockImplementationOnce(() => {});
		try {
			await expect(main(["--session", invalid], { interactiveLaunch: { open } })).rejects.toBe(refused);
			expect(exit).toHaveBeenCalledExactlyOnceWith(1);
			expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
				expect.stringContaining(`Invalid session file: ${invalid}`),
			);
		} finally {
			exit.mockRestore();
			diagnostic.mockRestore();
		}
		expect(open).not.toHaveBeenCalled();
		expect(readFileSync(invalid, "utf8")).toBe("not a transcript");

		open.mockRejectedValueOnce(denied);
		await expect(
			main(
				[
					"--mode",
					"text",
					"--session-id",
					"exact-id",
					"--name",
					"--no-mcp",
					"--provider",
					"fixture",
					"--model",
					"fixture-model",
					"--thinking",
					"medium",
					"--no-approve",
				],
				{ interactiveLaunch: { open } },
			),
		).rejects.toBe(denied);
		expect(open).toHaveBeenLastCalledWith(
			expect.objectContaining({
				target: { type: "create", sessionId: "exact-id" },
				args: expect.objectContaining({
					mode: "text",
					name: "--no-mcp",
					provider: "fixture",
					model: "fixture-model",
					thinking: "medium",
					projectTrustOverride: false,
				}),
			}),
		);
		expect(openPlain).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(readFileSync(file, "utf8")).toBe(transcript);
		expect(readFileSync(empty, "utf8")).toBe("");
		expect(readFileSync(largeHeader, "utf8") === largeHeaderText).toBe(true);
		expect(readFileSync(largePrefix, "utf8") === largePrefixText).toBe(true);
		expect(existsSync(absent)).toBe(false);

		const note = join(cwd, "note.md");
		put(note, "launch file witness");
		for (const [args, input] of [
			[["--", "--offline", "mcp"], { files: [], messages: ["--offline", "mcp"] }],
			[["@note.md"], { files: [note], messages: [] }],
		] as const) {
			open.mockClear();
			await main([...args], { interactiveLaunch: { open } });
			expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ input }));
		}
		expect(openPlain).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
	} finally {
		restoreTty();
	}
});

function namedSession(path: string, name: string, cwd: string, id: string): void {
	const timestamp = "2026-01-01T00:00:00.000Z";
	const rows = [
		{ type: "session", version: 3, id, cwd, timestamp },
		{ type: "session_info", id: "named", parentId: null, name, timestamp },
	];
	put(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

it("#894: --resume NAME hands the one session with that name to the host, with its trust decision", async () => {
	const cwd = realpathSync(dir);
	const sessions = join(cwd, "sessions");
	vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", sessions);
	const spaced = join(sessions, "spaced.jsonl");
	const likeId = join(sessions, "like-id.jsonl");
	const likePath = join(sessions, "like-path.jsonl");
	const existing = join(cwd, "existing.jsonl");
	namedSession(spaced, "a b", cwd, "spaced-id");
	namedSession(likeId, "spaced-id", cwd, "like-id");
	namedSession(likePath, existing, cwd, "like-path-id");
	namedSession(existing, "other", cwd, "existing-id");
	symlinkSync(spaced, join(sessions, "alias.jsonl"));
	// Records without a session ID are not sessions and do not make a name ambiguous.
	namedSession(join(sessions, "no-id.jsonl"), "a b", cwd, undefined as unknown as string);
	namedSession(join(sessions, "empty-id.jsonl"), "a b", cwd, "");
	put(join(cwd, ".prime", "agent", "extensions", "noop.ts"), "export default () => {};");
	const restoreTty = interactiveSessionLaunch(cwd);
	const trust: unknown[] = [];
	const open = vi.fn(async (launch: { resolveTrust(resident: boolean): Promise<unknown> }) => {
		trust.push(await launch.resolveTrust(false));
	});
	try {
		for (const [args, path, sessionId, input] of [
			[["--resume", "a b"], spaced, "spaced-id", undefined],
			[["-r", "a b", "tell it"], spaced, "spaced-id", { files: [], messages: ["tell it"] }],
			[["--resume", "spaced-id"], likeId, "like-id", undefined],
			[["--resume", existing], likePath, "like-path-id", undefined],
			[["--session", spaced], spaced, "spaced-id", undefined],
		] as const) {
			open.mockClear();
			await main([...args], {
				extensionFactories: [
					(pi) => {
						pi.on("project_trust", () => ({ trusted: "no" }));
					},
				],
				interactiveLaunch: { open },
			});
			expect(open).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ cwd, input, target: { type: "open", path, sessionId } }),
			);
		}
		expect(trust).toEqual(Array(5).fill({ kind: "choice", trusted: false }));
	} finally {
		restoreTty();
	}
});

it.each(["hosted", "print", "plain"] as const)(
	"#894: --resume NAME refuses before anything opens (%s)",
	async (mode) => {
		const cwd = realpathSync(dir);
		const sessions = join(cwd, "sessions");
		vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", sessions);
		const project = join(cwd, "project");
		const target = join(sessions, "target.jsonl");
		const copy = join(cwd, "copy.jsonl");
		const seed = () => {
			rmSync(sessions, { recursive: true, force: true });
			rmSync(project, { recursive: true, force: true });
			mkdirSync(project);
			namedSession(target, "target", project, "target-id");
			namedSession(join(sessions, "a.jsonl"), "twice", cwd, "first-id");
			namedSession(join(sessions, "b.jsonl"), "twice", project, "second-id");
		};
		const removeProject = () => rmSync(project, { recursive: true });
		const fileProject = () => {
			removeProject();
			put(project, "");
		};
		const restoreTty = interactiveSessionLaunch(cwd);
		const open = vi.fn();
		const refused = new Error("refused");
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			throw refused;
		});
		const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
		const create = vi.spyOn(SessionManager, "create");
		const openPlain = vi.spyOn(SessionManager, "open");
		const listAll = SessionManager.listAll.bind(SessionManager);
		const list = vi.spyOn(SessionManager, "listAll");
		const statSync = fs.statSync;
		const access = fs.promises.access;
		let atCheck: (() => void) | undefined;
		let afterCheck: (() => void) | undefined;
		let atRead: (() => void) | undefined;
		const stat = vi.spyOn(fs, "statSync").mockImplementation(((path: string, options?: object) => {
			const event = path === target ? atCheck : undefined;
			if (event) atCheck = undefined;
			event?.();
			const found = statSync(path, options);
			// The folder is the last thing checked before an open.
			const later = path === project ? afterCheck : undefined;
			if (later) afterCheck = undefined;
			later?.();
			return found;
		}) as typeof fs.statSync);
		const read = vi.spyOn(fs.promises, "access").mockImplementation(async (path, mode) => {
			if (path === note) atRead?.();
			return access(path, mode);
		});
		syncBuiltinESMExports();
		const note = join(cwd, "note.md");
		put(note, "note");
		const changed = `Session file changed after lookup: ${target}`;
		const missing = `Session project folder does not exist: ${project}`;
		const rows: {
			args: string[];
			error: string | string[];
			before?: () => void;
			after?: () => void;
			checking?: () => void;
			checked?: () => void;
			reading?: () => void;
		}[] = [
			{ args: ["fix", "the", "bug"], error: "No session is named 'fix'. Use --resume without a name to pick one" },
			{ args: ["twice"], error: [`first-id  ${cwd}  ${join(sessions, "a.jsonl")}`, `second-id  ${project}`] },
			...[undefined, ""].map((id) => ({
				args: ["target"],
				before: () => namedSession(target, "target", project, id as string),
				error: "No session is named 'target'",
			})),
			{ args: ["target", "--session", ""], error: "--resume NAME cannot be combined with --session" },
			{ args: ["target", "--fork", ""], error: "--resume NAME cannot be combined with --fork" },
			...["--session", "--continue", "--session-id", "--fork", "--no-session"].map((flag) => ({
				args: ["target", flag, ...(flag === "--continue" || flag === "--no-session" ? [] : ["target-id"])],
				error: flag === "--fork" || flag === "--session-id" ? "cannot be combined with" : `--resume NAME cannot`,
			})),
			{ args: ["target"], before: removeProject, error: missing },
			{ args: ["target"], before: fileProject, error: missing },
			{ args: ["target"], after: removeProject, error: missing },
			{ args: ["target"], after: () => rmSync(target), error: changed },
			{ args: ["target"], after: () => writeFileSync(target, ""), error: changed },
			{ args: ["target"], after: () => namedSession(target, "target", project, "other-id"), error: changed },
			{
				args: ["target"],
				// Swapped as it is checked: the lookup itself would follow a link made any earlier.
				checking: () => {
					namedSession(copy, "target", project, "target-id");
					rmSync(target);
					symlinkSync(copy, target);
				},
				error: changed,
			},
			{ args: ["target"], checked: removeProject, error: missing },
		];
		// Only a hosted launch reads `@file` arguments between the lookup and the open.
		if (mode === "hosted") {
			for (const [reading, error] of [
				[() => rmSync(target), changed],
				[() => writeFileSync(target, ""), changed],
				[() => namedSession(target, "target", project, "other-id"), changed],
				[removeProject, missing],
			] as const)
				rows.push({ args: ["target", "@note.md"], reading, error });
		}
		try {
			for (const { args, error, before, after, checking, checked, reading } of rows) {
				seed();
				before?.();
				let left = snapshot(sessions);
				list.mockImplementation(async (...options: unknown[]) => {
					const found = await listAll(options[0] as string);
					after?.();
					left = snapshot(sessions);
					const noted = (event?: () => void) =>
						event &&
						(() => {
							event();
							left = snapshot(sessions);
						});
					atCheck = noted(checking);
					afterCheck = noted(checked);
					atRead = noted(reading);
					return found;
				});
				diagnostic.mockClear();
				await expect(
					main(
						["--resume", ...args, ...(mode === "print" ? ["-p"] : [])],
						mode === "plain" ? undefined : { interactiveLaunch: { open } },
					),
				).rejects.toBe(refused);
				restoreStdout();
				for (const part of [error].flat()) expect(diagnostic.mock.calls.join("\n")).toContain(part);
				expect(snapshot(sessions)).toEqual(left);
			}
			expect(open).not.toHaveBeenCalled();
			expect(create).not.toHaveBeenCalled();
			// Outside a hosted launch, only the folder removed after the check gets as far as the open.
			expect(openPlain).toHaveBeenCalledTimes(mode === "hosted" ? 0 : 1);
		} finally {
			restoreStdout();
			read.mockRestore();
			stat.mockRestore();
			syncBuiltinESMExports();
			exit.mockRestore();
			restoreTty();
		}
	},
);

it.each([
	// An older format without a final newline: opening it would repair and migrate it.
	{ swapped: "another session", text: '{"type":"session","id":"other-id","cwd":"/","timestamp":"2026-01-01"}' },
	{ swapped: "an empty file", text: "" },
])("#894: a named session swapped for $swapped as it is opened is refused and unchanged", async ({ text }) => {
	const cwd = realpathSync(dir);
	const sessions = join(cwd, "sessions");
	vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", sessions);
	const target = join(sessions, "target.jsonl");
	namedSession(target, "target", cwd, "target-id");
	const restoreTty = interactiveSessionLaunch(cwd);
	const refused = new Error("refused");
	const exit = vi.spyOn(process, "exit").mockImplementation(() => {
		throw refused;
	});
	const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
	const openPlain = SessionManager.open.bind(SessionManager);
	vi.spyOn(SessionManager, "open").mockImplementation((...options) => {
		writeFileSync(target, text);
		return openPlain(...options);
	});
	try {
		await expect(main(["--resume", "target"])).rejects.toBe(refused);
		expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining(`Session file changed after lookup: ${target}`));
		expect(readFileSync(target, "utf8")).toBe(text);
	} finally {
		exit.mockRestore();
		restoreTty();
	}
});

it("an early trust answer for a removed sessionDir file is not remembered", async () => {
	const cwd = realpathSync(dir);
	const restoreTty = interactiveSessionLaunch(cwd);
	const settings = join(cwd, ".prime", "agent", "settings.json");
	put(settings, '{"sessionDir":"temporary-project-sessions"}');
	const trust = new ProjectTrustStore(join(dir, "agent"));
	const resolved = vi.fn();
	try {
		await main([], {
			extensionFactories: [
				(pi) => {
					pi.on("project_trust", () => {
						rmSync(settings);
						return { trusted: "yes", remember: true };
					});
				},
			],
			interactiveLaunch: {
				open: async (launch) => {
					resolved(await launch.resolveTrust(false));
					launch.onOpened();
				},
			},
		});
		expect(resolved).toHaveBeenCalledExactlyOnceWith(undefined);
		expect(trust.get(cwd)).toBeNull();
	} finally {
		restoreTty();
	}
});

it("AC-70: launch trust is decided for the selected project and saved only after open", async () => {
	const cwd = realpathSync(dir);
	const target = join(cwd, "target");
	const called: string[] = [];
	const agentDir = join(dir, "agent");
	const restoreTty = interactiveSessionLaunch(cwd);
	const sessionPath = join(cwd, "saved.jsonl");
	put(sessionPath, JSON.stringify({ type: "session", version: 3, id: "saved", cwd: target }));
	const sentinel = join(cwd, "unexpected-project-load");
	put(
		join(target, ".prime", "agent", "extensions", "forbidden.ts"),
		`
import { writeFileSync } from "node:fs";
export default () => writeFileSync(${JSON.stringify(sentinel)}, "loaded");`,
	);
	const options: NonNullable<Parameters<typeof main>[1]> = {
		extensionFactories: [
			(pi) => {
				pi.on("project_trust", ({ cwd }) => {
					called.push(cwd);
					return { trusted: "no", remember: true };
				});
			},
		],
	};
	const trust = new ProjectTrustStore(agentDir);
	const refused = new Error("fixture refused hosted open");
	vi.spyOn(SessionManager, "open").mockImplementation(() => {
		throw new Error("Hosted trust fixture reached the plain writer");
	});
	try {
		await expect(
			main(["--session", sessionPath], {
				...options,
				interactiveLaunch: {
					open: async (launch) => {
						expect(launch.cwd).toBe(target);
						expect(await launch.resolveTrust(false)).toEqual({ kind: "choice", trusted: false });
						expect(trust.get(target)).toBeNull();
						throw refused;
					},
				},
			}),
		).rejects.toBe(refused);
		expect(trust.get(target)).toBeNull();
		await main(["--session", sessionPath], {
			...options,
			interactiveLaunch: {
				open: async (launch) => {
					expect(await launch.resolveTrust(true)).toBeUndefined();
					launch.onOpened();
				},
			},
		});
		expect(called).toEqual([target]);
		await main(["--session", sessionPath], {
			...options,
			interactiveLaunch: {
				open: async (launch) => {
					expect(await launch.resolveTrust(false)).toEqual({ kind: "choice", trusted: false });
					expect(trust.get(target)).toBeNull();
					launch.onOpened();
				},
			},
		});
		expect(called).toEqual([target, target]);
		expect(trust.get(target)).toBe(false);
		expect(trust.get(cwd)).toBeNull();
		expect(existsSync(sentinel)).toBe(false);

		put(join(cwd, ".prime", "agent", "settings.json"), '{"sessionDir":"not-selected"}');
		await main([], {
			...options,
			interactiveLaunch: {
				open: async (launch) => {
					expect(await launch.resolveTrust(false)).toEqual({ kind: "choice", trusted: false });
					launch.onOpened();
				},
			},
		});
		expect(called).toEqual([target, target, cwd]);
		expect(trust.get(cwd)).toBe(false);
		vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", join(dir, "environment-sessions"));
		for (const [flag, trusted] of [
			["--no-approve", false],
			["--approve", true],
		] as const) {
			await main([flag, "--session", sessionPath], {
				...options,
				interactiveLaunch: {
					open: async (launch) => {
						expect(await launch.resolveTrust(true)).toEqual({ kind: "explicit", trusted });
						launch.onOpened();
					},
				},
			});
		}
		expect(called).toEqual([target, target, cwd]);
		expect(trust.get(target)).toBe(false);
	} finally {
		restoreTty();
	}
});

// Only stop a hung test or launch. The assertions use process results, never elapsed time.
const LAUNCH_HANG_GUARD_MS = 90_000;
const PACKAGE_TEST_HANG_GUARD_MS = 180_000;
const LAUNCH_TERMINAL_ROWS = 24;
const LAUNCH_TERMINAL_COLUMNS = 120;
// A clean npm ci runs before build:offline and does not link bins whose targets do not exist yet.
const primeManifest = new URL("../package.json", import.meta.url);
const primePackage = JSON.parse(readFileSync(primeManifest, "utf8"));
const binEntry = fileURLToPath(new URL(primePackage.bin["pi-agent"], primeManifest));
const buildVersion = primePackage.version;

function put(path: string, data: string | Buffer): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
}

function launch(
	args: string[],
	extra: NodeJS.ProcessEnv = {},
	input = "",
	cwd = join(dir, "project"),
	entry = binEntry,
) {
	mkdirSync(cwd, { recursive: true });
	return spawnSync(process.execPath, [entry, ...args], {
		cwd,
		env: { PATH: process.env.PATH, USER: process.env.USER, TMPDIR: process.env.TMPDIR, HOME: dir, ...extra },
		encoding: "utf8",
		input,
		timeout: LAUNCH_HANG_GUARD_MS,
		// A command with a SIGTERM listener that never yields would outlive the default signal.
		killSignal: "SIGKILL",
	});
}

function successful(args: string[], env?: NodeJS.ProcessEnv, input?: string, cwd?: string): string {
	const result = launch(args, env, input, cwd);
	expect(result.status, result.error?.message ?? result.stderr).toBe(0);
	return result.stdout;
}

function seedModel(agent: string, baseUrl = "http://127.0.0.1:1/v1"): void {
	put(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl,
					api: "openai-completions",
					apiKey: "test-only",
					models: [{ id: "fixture-model" }],
				},
			},
		}),
	);
}

function extensionAt(root: string, name: string): void {
	put(
		join(root, `${name}.ts`),
		`export default (pi) => pi.registerCommand(${JSON.stringify(name)}, { description: "Fixture", handler: async () => {} });`,
	);
}

function rpcData(type: "get_commands" | "get_state", args: string[], env: NodeJS.ProcessEnv = {}) {
	const out = successful(
		["--mode", "rpc", "--model", "fixture-model", ...args],
		env,
		`${JSON.stringify({ type, id: "inspect" })}\n`,
	);
	const row = out
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.find((event) => event.id === "inspect");
	expect(row).toMatchObject({ success: true });
	return row.data;
}

function commands(env: NodeJS.ProcessEnv, args: string[] = []): string[] {
	return rpcData("get_commands", ["--no-session", ...args], env).commands.map((entry: { name: string }) => entry.name);
}

function hostedObservation(extensions: string, env: NodeJS.ProcessEnv): unknown {
	const observed = join(dir, "hosted-observation.json");
	put(
		join(extensions, "observe.ts"),
		`
import { writeFileSync } from "node:fs";
export default (pi) => pi.on("session_start", async (_event, ctx) => {
    writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
        model: ctx.model?.id,
        fixtureAuth: (await ctx.modelRegistry.getApiKeyForProvider("openai")) === "fixture",
        commands: pi.getCommands().map(command => command.name),
    }));
});`,
	);
	startDaemon(env);
	successful(["daemon", "create", "--model", "fixture-model"], env);
	return JSON.parse(readFileSync(observed, "utf8"));
}

function filesUnder(root: string): string[] {
	if (!existsSync(root)) return [];
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((file) => file.isFile())
		.map((file) => relative(root, join(file.parentPath, file.name)))
		.sort();
}

function snapshot(root: string): Record<string, string> {
	return Object.fromEntries(
		filesUnder(root).map((file) => [
			file,
			createHash("sha256")
				.update(readFileSync(join(root, file)))
				.digest("hex"),
		]),
	);
}

function assertPreserved(root: string, before: Record<string, string>, created: string[] = []): void {
	const after = snapshot(root);
	for (const file of created) delete after[file];
	expect(after).toEqual(before);
}

function startDaemon(env: NodeJS.ProcessEnv, options: string[] = [], cwd?: string): void {
	expect(JSON.parse(successful([...options, "daemon", "start"], env, undefined, cwd))).toMatchObject({
		pid: expect.any(Number),
	});
	cleanups.push(async () => {
		successful(["daemon", "stop"], env);
	});
}

function seedProject(root: string, sessionDir: string) {
	put(join(root, "settings.json"), JSON.stringify({ theme: "light", sessionDir }));
	put(join(root, "commands", "legacy.md"), "Must not move to prompts.\n");
	put(join(root, "prompts", "project-prompt.md"), "Project prompt\n");
	put(
		join(root, "skills", "project-skill", "SKILL.md"),
		"---\nname: project-skill\ndescription: Project fixture\n---\nSkill\n",
	);
	extensionAt(join(root, "extensions"), "project-extension");
}

async function watchDaemonContact() {
	const path = join(dir, "route.sock");
	let accepted = 0;
	const server = net.createServer((socket) => {
		accepted++;
		socket.end();
	});
	cleanups.push(async () => {
		if (server.listening) await new Promise<void>((done) => server.close(() => done()));
	});
	server.listen(path);
	await once(server, "listening");
	return {
		env: { PI_AGENT_DAEMON_SOCKET: path },
		async expectUnused() {
			// Drain the accept queue after the synchronous child has exited. A control
			// connection proves the listener was reachable and counts as exactly one accept.
			const control = net.createConnection(path);
			try {
				control.resume();
				await once(control, "end");
				expect(accepted, "Unexpected connection to the daemon socket").toBe(1);
			} finally {
				control.destroy();
			}
		},
	};
}

function launchInteractive(args: string[], selectWhen = "", keys = "\r", extra: NodeJS.ProcessEnv = {}) {
	return launchInteractiveSteps(args, selectWhen ? [[selectWhen, keys]] : [], { PI_STARTUP_BENCHMARK: "1", ...extra });
}

async function finalViewport(output: string): Promise<string[]> {
	// Stop before terminal cleanup, which may scroll or restore a different screen.
	const stop = output.lastIndexOf("\x1b[?2004l");
	expect(stop).toBeGreaterThan(-1);
	const terminal = new VirtualTerminal(LAUNCH_TERMINAL_COLUMNS, LAUNCH_TERMINAL_ROWS);
	terminal.write(output.slice(0, stop));
	return terminal.flushAndGetViewport();
}

function launchInteractiveSteps(
	args: string[],
	steps: readonly (readonly [prompt: string, keys: string, removeFirst?: string])[],
	extra: NodeJS.ProcessEnv,
	entry = binEntry,
	pipe?: "stdin" | "stdout" | "stderr",
) {
	const { python, argv, options } = interactiveInvocation(args, steps, extra, entry, pipe);
	return spawnSync(python, argv, options);
}

function interactiveInvocation(
	args: string[],
	steps: readonly (readonly [prompt: string, keys: string, removeFirst?: string])[],
	extra: NodeJS.ProcessEnv,
	entry = binEntry,
	pipe?: "stdin" | "stdout" | "stderr",
) {
	const python = fileURLToPath(new URL("../runtime/.venv/bin/python", import.meta.url));
	const terminal = `
import errno, json, os, pty, struct, sys, termios, fcntl
steps = [(prompt.encode().split(b"|"), keys.encode(), *remove) for prompt, keys, *remove in json.loads(sys.argv[1])]
pipe = sys.argv[2]
output_fd = {"stdout": 1, "stderr": 2}.get(pipe)
piped_output = os.dup(output_fd) if output_fd is not None else None
pid, fd = pty.fork()
if pid == 0:
    if pipe == "stdin":
        with open(os.devnull, "rb") as empty_input:
            os.dup2(empty_input.fileno(), 0)
    if piped_output is not None:
        os.dup2(piped_output, output_fd)
    os.execv(sys.argv[3], sys.argv[3:])
if piped_output is not None:
    os.close(piped_output)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ${LAUNCH_TERMINAL_ROWS}, ${LAUNCH_TERMINAL_COLUMNS}, 0, 0))
rendered = b""
try:
    while True:
        data = os.read(fd, 65536)
        if not data:
            break
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()  # A timed-out driver is killed; keep its output for diagnosis.
        if steps:
            rendered += data
            if any(prompt in rendered for prompt in steps[0][0]):
                _, keys, *remove = steps.pop(0)
                for path in remove:
                    os.remove(path)
                if not keys:
                    break
                os.write(fd, keys)
                rendered = b""
except OSError as error:
    if error.errno != errno.EIO:
        raise
finally:
    os.close(fd)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
	const cwd = join(dir, "project");
	mkdirSync(cwd, { recursive: true });
	return {
		python,
		argv: ["-c", terminal, JSON.stringify(steps), pipe ?? "", process.execPath, entry, ...args],
		options: {
			cwd,
			env: {
				PATH: process.env.PATH,
				USER: process.env.USER,
				HOME: dir,
				TMPDIR: dir,
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
				...extra,
			},
			encoding: "utf8" as const,
			timeout: LAUNCH_HANG_GUARD_MS,
		},
	};
}

function writerEnv(sessionDir: string) {
	const agent = join(dir, "agent");
	seedModel(agent);
	put(join(agent, "settings.json"), '{"agentMessageTransport":"native"}');
	return {
		PI_AGENT_CODING_AGENT_DIR: agent,
		PI_AGENT_CODING_AGENT_SESSION_DIR: sessionDir,
		PI_AGENT_HOME: join(dir, "pi"),
		PI_AGENT_DAEMON_SOCKET: join(dir, "s.sock"),
		PI_OFFLINE: "1",
	};
}

type LaunchModelEvent =
	| { kind: "request"; text: string; images: string[]; model: string; reasoning?: string }
	| { kind: "command"; text: string };

function launchInputFixture(extraExtension = "") {
	// The detached supervisor can flush its compile cache after acknowledging stop.
	const env = { ...writerEnv(join(dir, "sessions")), NODE_DISABLE_COMPILE_CACHE: "1" };
	const log = join(dir, "requests.jsonl");
	put(
		join(env.PI_AGENT_CODING_AGENT_DIR, "extensions", "launch-input.ts"),
		`
import { appendFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
export default pi => {
	const record = (event) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + "\\n");
	const model = (id) => ({ id, reasoning: true, input: ["text", "image"] });
	const faux = fauxProvider({ provider: "launch", models: [model("original"), model("selected")] });
	faux.setResponses(Array.from({ length: 12 }, () => async (context, options, state, model) => {
		const message = context.messages.findLast(m => m.role === "user");
		const content = message?.content;
		const text = typeof content === "string" ? content : content?.filter(c => c.type === "text").map(c => c.text).join("") ?? "";
		const images = Array.isArray(content) ? content.filter(c => c.type === "image").map(c => c.mimeType) : [];
		record({ kind: "request", text, images, model: model.id, reasoning: options?.reasoning });
		const number = state.callCount;
		if (text === "busy-anchor") await holdBusy(options?.signal);
		return fauxAssistantMessage("launch answer " + number);
	}));
	const busyStarted = Promise.withResolvers();
	const busyRelease = Promise.withResolvers();
	let holdBusy = (signal) => {
		busyStarted.resolve();
		if (signal?.aborted) busyRelease.resolve();
		else signal?.addEventListener("abort", busyRelease.resolve, { once: true });
		return busyRelease.promise;
	};
	pi.on("input", (event) => { if (event.text === "release-busy") busyRelease.resolve(); });
	pi.registerProvider(faux.provider);
	${extraExtension}
};`,
	);
	return {
		env,
		events: (): LaunchModelEvent[] =>
			existsSync(log)
				? readFileSync(log, "utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line))
				: [],
		args: ["--no-approve", "--model", "launch/original"],
	};
}

function writeLaunchPixel() {
	put(
		join(dir, "project", "pixel.png"),
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		),
	);
}

function writerFixture() {
	const cwd = join(realpathSync(dir), "project");
	const sessionDir = join(realpathSync(dir), "sessions");
	mkdirSync(cwd);
	const session = SessionManager.create(cwd, sessionDir);
	const leaf = session.appendMessage({ role: "user", content: "writer-fixture", timestamp: 0 });
	const path = session.getSessionFile()!;
	const before = readFileSync(path, "utf8");
	return { cwd, sessionDir, path, leaf, id: session.getSessionId(), before };
}

async function withGuardedCli(action: () => void | Promise<void>): Promise<void> {
	let completed = false;
	await run([], async () => {
		await action();
		completed = true;
	});
	expect(completed).toBe(true);
}

function expectWorkerBlocked(path: string): void {
	const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
	try {
		expect(() => acquireSessionLease(path).release()).toThrow("Could not coordinate session lease");
		expect(existsSync(`${path}.lock`)).toBe(false);
	} finally {
		wait.mockRestore();
	}
}

function readAsWorker(path: string) {
	const lease = acquireSessionLease(path);
	try {
		return new DaemonStorage(lease).read(path);
	} finally {
		lease.release();
	}
}

it.each(["append", "append rollback", "migration rename"] as const)(
	"AC-2: worker acquisition cannot cross a plain %s",
	async (operation) => {
		const { path, before, leaf } = writerFixture();
		const write = fs.writeFileSync;
		const rename = fs.renameSync;
		const truncate = fs.ftruncateSync;
		let attempts = 0;
		const attemptWorker = () => {
			expectWorkerBlocked(path);
			attempts++;
		};
		try {
			if (operation === "migration rename") {
				const [header, message] = before
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				delete header.version;
				delete message.id;
				writeFileSync(path, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
				vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
					if (target === path) attemptWorker();
					return rename(source, target);
				});
			} else {
				vi.spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
					if (typeof target === "number" && String(data).includes("new-name")) {
						attemptWorker();
						if (operation === "append rollback") {
							write(target, String(data).slice(0, 20));
							throw new Error("ENOSPC: test partial append");
						}
					}
					return write(target, data, options);
				});
				if (operation === "append rollback") {
					vi.spyOn(fs, "ftruncateSync").mockImplementation((fd, len) => {
						attemptWorker();
						truncate(fd, len);
					});
				}
			}
			syncBuiltinESMExports();
			await withGuardedCli(() => {
				const local = SessionManager.open(path);
				if (operation === "append") local.appendSessionInfo("new-name");
				if (operation === "append rollback") {
					expect(() => local.appendSessionInfo("new-name")).toThrow("ENOSPC");
					expect(local.getLeafId()).toBe(leaf);
				}
			});
		} finally {
			vi.restoreAllMocks();
			syncBuiltinESMExports();
		}
		expect(attempts).toBe(operation === "append rollback" ? 2 : 1);
		expect(existsSync(`${path}.lock.guard`)).toBe(false);
		const transcript = readAsWorker(path);
		expect(transcript?.[0]).toMatchObject({ type: "session", version: 3 });
		if (operation === "append rollback") expect(readFileSync(path, "utf8")).toBe(before);
		if (operation === "append") expect(transcript?.at(-1)).toMatchObject({ name: "new-name", parentId: leaf });
		if (operation === "migration rename") {
			expect(transcript?.[1]).toMatchObject({ id: expect.any(String), message: { content: "writer-fixture" } });
		}
	},
);

it("AC-2: an open plain session refuses its next append once a worker owns it", async () => {
	const { path, before, leaf } = writerFixture();
	let worker: ReturnType<typeof acquireSessionLease> | undefined;
	try {
		await withGuardedCli(() => {
			const local = SessionManager.open(path);
			worker = acquireSessionLease(path);
			expect(() => local.appendSessionInfo("refused")).toThrow("session_already_active");
			expect(readFileSync(path, "utf8")).toBe(before);
			expect(local.getLeafId()).toBe(leaf);
			const memory = SessionManager.inMemory();
			memory.appendSessionInfo("in memory");
			expect(memory.getSessionName()).toBe("in memory");
		});
		// CLI exit restores the SDK's unchanged behavior even before a worker closes.
		expect(SessionManager.open(path).getLeafId()).toBe(leaf);
	} finally {
		worker?.release();
	}
});

it("AC-2: a late session directory does not allow an unguarded load or migration", async () => {
	const cwd = realpathSync(dir);
	const missing = join(cwd, "late");
	const path = join(missing, "worker.jsonl");
	const before = `${JSON.stringify({ type: "session", id: "worker", cwd, timestamp: "2025-01-01T00:00:00Z" })}\n`;
	const exists = fs.existsSync;
	let worker: ReturnType<typeof acquireSessionLease> | undefined;
	const probe = vi.spyOn(fs, "existsSync").mockImplementation((candidate) => {
		if (candidate !== missing || worker) return exists(candidate);
		// A worker creates the parent and publishes its lease after the plain caller saw no directory.
		mkdirSync(missing);
		writeFileSync(path, before);
		worker = acquireSessionLease(path);
		return false;
	});
	syncBuiltinESMExports();
	try {
		await withGuardedCli(() => {
			const local = SessionManager.open(path);
			expect(local.getSessionId()).not.toBe("worker");
			expect(() => local.appendMessage({ role: "user", content: "refused", timestamp: 0 })).toThrow(
				"session_already_active",
			);
		});
		expect(readFileSync(path, "utf8")).toBe(before);
	} finally {
		probe.mockRestore();
		syncBuiltinESMExports();
		worker?.release();
	}
});

it("AC-2: a live worker blocks incidental repair but does not block copying a healthy fork source", async () => {
	const { path, before, cwd, sessionDir } = writerFixture();
	const holder = acquireSessionLease(path);
	try {
		await withGuardedCli(() => {
			const copy = SessionManager.forkFrom(path, cwd, sessionDir);
			expect(copy.getEntries()[0]).toMatchObject({ message: { content: "writer-fixture" } });
			expect(readFileSync(path, "utf8")).toBe(before);
		});
		const unterminated = before.trimEnd();
		writeFileSync(path, unterminated);
		await withGuardedCli(() => {
			expect(() => SessionManager.open(path)).toThrow("session_already_active");
			expect(() => SessionManager.forkFrom(path, cwd, sessionDir)).toThrow("session_already_active");
		});
		expect(readFileSync(path, "utf8")).toBe(unterminated);
	} finally {
		holder.release();
	}
});

it("AC-2: a read-only session directory still allows an unheld writable transcript", async () => {
	const { path, sessionDir, id } = writerFixture();
	const lease = acquireSessionLease(path);
	try {
		chmodSync(sessionDir, 0o500);
		await withGuardedCli(() => {
			expect(() => SessionManager.open(path)).toThrow("session_already_active");
		});
	} finally {
		chmodSync(sessionDir, 0o700);
		lease.release();
	}
	chmodSync(sessionDir, 0o500);
	try {
		await withGuardedCli(() => {
			SessionManager.open(path).appendSessionInfo("still writable");
		});
		expect(readdirSync(sessionDir)).toEqual([path.slice(sessionDir.length + 1)]);
		expect(() => acquireSessionLease(path).release()).toThrow(/EACCES|EROFS/);
	} finally {
		chmodSync(sessionDir, 0o700);
	}
	expect(readAsWorker(path)).toMatchObject([{ id }, expect.anything(), { name: "still writable" }]);
});

it("AC-2: picker delete refuses a live owner and excludes acquisition through unlink", async () => {
	const { path, before, cwd } = writerFixture();
	initTheme("dark");
	const load = () => SessionManager.list(cwd, dirname(path));
	const ready = await load();
	const picker = new SessionSelectorComponent(
		async () => ready,
		async () => ready,
		() => {},
		() => {},
		() => {},
		() => {},
	);
	const del = () => withGuardedCli(() => picker.getSessionList().onDeleteSession!(path));
	const trash = vi.spyOn(childProcess, "spawnSync").mockReturnValue({
		pid: 0,
		status: 1,
		signal: null,
		output: [],
		stdout: "",
		stderr: "",
	});
	syncBuiltinESMExports();
	const holder = acquireSessionLease(path);
	try {
		await del();
		expect(picker.render(120).join("\n")).toContain("session_already_active");
		expect(readFileSync(path, "utf8")).toBe(before);
	} finally {
		holder.release();
		trash.mockRestore();
		syncBuiltinESMExports();
	}
	const unlink = fs.unlinkSync;
	const forceFallback = vi.spyOn(childProcess, "spawnSync").mockReturnValue({
		pid: 0,
		status: 1,
		signal: null,
		output: [],
		stdout: "",
		stderr: "",
	});
	const remove = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
		if (target === path) expectWorkerBlocked(path);
		unlink(target);
	});
	syncBuiltinESMExports();
	try {
		await del();
		expect(remove).toHaveBeenCalledWith(path);
	} finally {
		forceFallback.mockRestore();
		remove.mockRestore();
		syncBuiltinESMExports();
	}
	expect(readAsWorker(path)).toBeUndefined();
});

// test-policy: allow explicit-test-timeout -- The packaged CLI rows assert process replies and files. This only guards hangs during multiple cold starts.
describe("Given the installed pi-agent command and a disposable home", { timeout: PACKAGE_TEST_HANG_GUARD_MS }, () => {
	const nameAndClose = (name: string) =>
		[
			["Press ctrl+o to show full startup help", `/name ${name}\r`],
			[`Session name set: ${name}`, "/quit\r"],
		] as const;

	it("AC-36: a bare packaged launch starts its daemon and --mode text joins it", () => {
		// The supervisor acknowledges shutdown before Node flushes its compile cache at process exit.
		const env = { ...writerEnv(join(dir, "sessions")), NODE_DISABLE_COMPILE_CACHE: "1" };
		cleanups.push(async () => {
			if (existsSync(env.PI_AGENT_DAEMON_SOCKET)) successful(["daemon", "stop"], env);
		});
		const first = launchInteractiveSteps([], nameAndClose("first-window"), env);
		expect(first.error, first.stdout).toBeUndefined();
		expect(first.status, first.stdout).toBe(0);
		const daemon = JSON.parse(successful(["daemon", "list"], env));
		expect(daemon.sessions).toMatchObject([{ name: "first-window", state: "running" }]);
		const next = launchInteractiveSteps(["--mode", "text"], nameAndClose("second-window"), env);
		expect(next.status, next.error?.message ?? next.stdout).toBe(0);
		const joined = JSON.parse(successful(["daemon", "list"], env));
		expect(joined.pid).toBe(daemon.pid);
		expect(joined.sessions).toMatchObject([
			{ name: "first-window", state: "running" },
			{ name: "second-window", state: "running" },
		]);
	});

	it.each([
		{ id: "AC-71", transport: "default" },
		{ id: "AC-72", transport: "native" },
		{ id: "AC-72", transport: "opted out" },
		{ id: "AC-73", transport: "broken link" },
	] as const)("$id: packaged launch with a linked mesh ($transport)", async ({ transport }) => {
		const mesh = join(dir, "mesh");
		const executable = join(dir, "bin", "cotal");
		const registration = join(dir, "registration");
		const preload = join(dir, "observe-mesh.mjs");
		const base = writerEnv(join(dir, "sessions"));
		if (transport !== "native") put(join(base.PI_AGENT_CODING_AGENT_DIR, "settings.json"), "{}");
		put(executable, "#!/bin/sh\nexit 91\n");
		chmodSync(executable, 0o700);
		put(
			preload,
			`
import { appendFileSync } from "node:fs";
if (process.argv[1].endsWith("/daemon/worker.js")) {
	const send = process.send;
	process.send = function (frame, ...args) {
		if (frame.type === "mesh_register") appendFileSync(${JSON.stringify(registration)}, "register\\n");
		return send.call(this, frame, ...args);
	};
}
`,
		);
		const env = {
			...base,
			PATH: `${dirname(executable)}${delimiter}${process.env.PATH}`,
			PI_AGENT_MESH_DIR: mesh,
			NODE_DISABLE_COMPILE_CACHE: "1",
			NODE_OPTIONS: `--import=${preload}`,
		};
		const auth = await createSpaceAuth("launch-fixture");
		const port = await reserveLoopback();
		const server = `nats://127.0.0.1:${port}`;
		mkdirSync(mesh);
		writeMeshConfig(mesh, auth, server);
		if (transport === "broken link") rmSync(join(mesh, "signer.json"));
		else {
			await startBroker(dir, auth, port, cleanups);
			await bootstrapBroker(server, auth);
		}
		cleanups.push(async () => {
			if (existsSync(env.PI_AGENT_DAEMON_SOCKET)) successful(["daemon", "stop"], env);
		});
		const before = snapshot(mesh);
		const notice = "Mesh signer is missing or invalid for the configured space";
		const result = launchInteractiveSteps(
			transport === "opted out" ? ["--no-session"] : [],
			transport === "default" || transport === "native"
				? nameAndClose("linked-window")
				: [["Press ctrl+o to show full startup help", "/quit\r"]],
			env,
		);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		if (transport === "broken link") expect(result.stdout).toContain(notice);
		if (transport === "opted out") expect(existsSync(env.PI_AGENT_DAEMON_SOCKET)).toBe(false);
		if (transport === "native")
			expect(JSON.parse(successful(["daemon", "list"], env)).sessions).toMatchObject([
				{ name: "linked-window", state: "running" },
			]);
		if (transport !== "default") {
			// With a broken link the worker still asks to register; the daemon has no mesh and must store nothing.
			if (transport !== "broken link") expect(existsSync(registration)).toBe(false);
			expect(snapshot(mesh)).toEqual(before);
			return;
		}
		const {
			sessions: [session],
		} = JSON.parse(successful(["daemon", "list"], env));
		const enrollment = readEnrollment(mesh, session.activeSessionId);
		const directoryRow = join(mesh, "directory", `${session.activeSessionId}.json`);
		expect(readFileSync(registration, "utf8")).toBe("register\n");
		expect(enrollment?.sessionFile).toBe(session.sessionPath);
		expect(JSON.parse(readFileSync(directoryRow, "utf8"))).toMatchObject({
			sessionId: session.activeSessionId,
			principal: `local.${enrollment?.identity.id}`,
		});
	});

	it("automatic daemon start keeps the default name and no socket in its worker shell", () => {
		const { PI_AGENT_DAEMON_SOCKET: _socket, ...env } = writerEnv(join(dir, "sessions"));
		const socket = join(dir, "pi", "daemon", "sdk-v1.sock");
		cleanups.push(async () => {
			if (existsSync(socket)) successful(["daemon", "stop"], env);
		});
		const result = launchInteractiveSteps(
			["--name", "default fixture"],
			[
				[
					"Press ctrl+o to show full startup help",
					`!printf 'socket-env:%s\\n' "\${PI_AGENT_DAEMON_SOCKET-unset}"\r`,
				],
				[`socket-env:unset|socket-env:${socket}`, "/quit\r"],
			],
			{ ...env, NODE_DISABLE_COMPILE_CACHE: "1" },
		);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(result.stdout).toContain("socket-env:unset");
		expect(JSON.parse(successful(["daemon", "list"], env))).toMatchObject({ name: "default", socket });
	});

	it.each(["settings", "shell wins", "unset"] as const)("daemon start resolves proxy variables (%s)", (scenario) => {
		const env = writerEnv(join(dir, "sessions"));
		const settings = join(dir, "selected-settings.json");
		const output = join(dir, "proxy-witness.json");
		const proxy = "http://127.0.0.1:1";
		const shell = "http://127.0.0.1:2";
		put(
			settings,
			JSON.stringify({ agentMessageTransport: "native", httpProxy: scenario === "unset" ? undefined : proxy }),
		);
		put(
			join(env.PI_AGENT_CODING_AGENT_DIR, "extensions", "observe.js"),
			`import { writeFileSync } from "node:fs";
export default () => writeFileSync(${JSON.stringify(output)}, JSON.stringify([process.env.HTTP_PROXY, process.env.HTTPS_PROXY]));`,
		);
		const selected = {
			...env,
			PI_AGENT_SETTINGS_FILE: settings,
			...(scenario === "shell wins" ? { HTTP_PROXY: shell, HTTPS_PROXY: shell } : {}),
		};
		startDaemon(selected);
		successful(["daemon", "create", "--model", "fixture/fixture-model"], selected);
		const expected = { settings: proxy, "shell wins": shell, unset: null }[scenario];
		expect(JSON.parse(readFileSync(output, "utf8"))).toEqual([expected, expected]);
	});

	it.each(["model", "provider", "name"] as const)("native empty %s option on launch", async (option) => {
		const env = writerEnv(join(dir, "sessions"));
		const daemon = option === "name" ? await watchDaemonContact() : undefined;
		if (!daemon) startDaemon(env);
		const result = launchInteractiveSteps(
			[`--${option}`, "", ...(option === "provider" ? ["--model", "fixture/fixture-model"] : [])],
			daemon ? [] : [["Press ctrl+o to show full startup help", "/quit\r"]],
			{ ...env, ...daemon?.env },
		);
		if (daemon) {
			expect(result.status).toBe(1);
			expect(result.stdout).toContain("Error: --name requires a non-empty value");
			await daemon.expectUnused();
		} else expect(result.status, result.error?.message ?? result.stdout).toBe(0);
	});

	it("AC-38: packaged --continue creates a hosted session without a prior transcript", () => {
		const env = { ...writerEnv(join(dir, "sessions")), NODE_DISABLE_COMPILE_CACHE: "1" };
		startDaemon(env);
		const result = launchInteractiveSteps(["--continue"], nameAndClose("continued-fresh"), env);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(JSON.parse(successful(["daemon", "list"], env)).sessions).toMatchObject([
			{ name: "continued-fresh", state: "running", sessionPath: expect.any(String) },
		]);
	});

	it("AC-38–42: packaged hosted continue, resume, explicit path, exact ID and fork keep native identity", () => {
		const cwd = join(dir, "project");
		const sessions = join(dir, "sessions");
		const env = { ...writerEnv(sessions), NODE_DISABLE_COMPILE_CACHE: "1" };
		const selected = SessionManager.create(cwd, sessions, { id: "chosen-fixture" });
		selected.appendMessage({ role: "user", content: "chosen fixture history", timestamp: 0 });
		selected.appendSessionInfo("chosen selector row");
		const path = selected.getSessionFile()!;
		startDaemon(env);
		const done = ["Press ctrl+o to show full startup help", "/quit\r"] as const;
		for (const [args, inputs] of [
			[["--continue"], [done]],
			[["--resume"], [["chosen selector row", "\r"], done]],
			[["--session", path], [done]],
			[["--session-id", "chosen-fixture"], [done]],
		] as const) {
			const result = launchInteractiveSteps([...args], inputs, env);
			expect(result.status, result.error?.message ?? result.stdout).toBe(0);
			const roster = JSON.parse(successful(["daemon", "list"], env)).sessions;
			expect(roster).toHaveLength(1);
			expect(roster[0]).toMatchObject({ sessionPath: path, name: "chosen selector row" });
		}
		const exact = launchInteractiveSteps(["--session-id", "new-exact-id"], [done], env);
		expect(exact.status, exact.error?.message ?? exact.stdout).toBe(0);
		const forked = launchInteractiveSteps(["--fork", path], [done], env);
		expect(forked.status, forked.error?.message ?? forked.stdout).toBe(0);
		const roster = JSON.parse(successful(["daemon", "list"], env)).sessions as {
			sessionPath: string;
			name?: string;
		}[];
		expect(roster).toHaveLength(3);
		const transcripts = roster.slice(1).map(({ sessionPath }) => readFileSync(sessionPath, "utf8"));
		expect(JSON.parse(transcripts[0]!.split("\n")[0]!)).toMatchObject({ id: "new-exact-id" });
		expect(JSON.parse(transcripts[1]!.split("\n")[0]!)).toMatchObject({ parentSession: path, rlmDepth: 0 });
		expect(transcripts[1]).toContain("chosen fixture history");
		expect(roster[2]!.name).toBeUndefined();
	});

	it("AC-39: cancelling the native picker does not contact the daemon", async () => {
		const daemon = await watchDaemonContact();
		const sessions = join(dir, "sessions");
		const cwd = join(dir, "project");
		const selected = SessionManager.create(cwd, sessions);
		selected.appendMessage({ role: "user", content: "cancel selector row", timestamp: 0 });
		const path = selected.getSessionFile()!;
		const before = readFileSync(path, "utf8");
		const result = launchInteractiveSteps(["--resume"], [["cancel selector row", "\x1b"]], {
			...writerEnv(sessions),
			...daemon.env,
		});
		await daemon.expectUnused();
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	it("#894: --resume NAME opens that session, also while the daemon runs it, without a prompt", () => {
		const fixture = launchInputFixture();
		const session = SessionManager.create(join(dir, "project"), fixture.env.PI_AGENT_CODING_AGENT_SESSION_DIR);
		session.appendMessage({ role: "user", content: "saved history", timestamp: 0 });
		session.appendSessionInfo("pi next");
		const path = session.getSessionFile()!;
		startDaemon(fixture.env);
		for (const launchNumber of [1, 2]) {
			const result = launchInteractiveSteps(
				[...fixture.args, "--resume", "pi next"],
				[["Press ctrl+o to show full startup help", "/quit\r"]],
				fixture.env,
			);
			expect(result.status, `${launchNumber}: ${result.error?.message ?? result.stdout}`).toBe(0);
			const roster = JSON.parse(successful(["daemon", "list"], fixture.env)).sessions;
			expect(roster).toMatchObject([{ sessionPath: path }]);
			successful(["daemon", "wait", roster[0].activeSessionId], fixture.env);
		}
		expect(fixture.events()).toEqual([]);
		expect(readFileSync(path, "utf8").match(/"type":"message"/g)).toHaveLength(1);
	});

	it.each([
		{ args: ["--resume", "fix", "the", "bug"], error: "pi-agent daemon attach NAME" },
		{ args: ["--resume", "twice"], error: "More than one session is named 'twice'" },
		{ args: ["--resume", "gone"], error: "Session project folder does not exist" },
		{ args: ["--resume", "once", "--no-session", "text"], error: "cannot be combined with --no-session" },
		{ args: ["--resume=once"], error: "Unknown option: --resume" },
	])("#894: a refused $args sends nothing and contacts no daemon", async ({ args, error }) => {
		const fixture = launchInputFixture();
		const sessions = fixture.env.PI_AGENT_CODING_AGENT_SESSION_DIR;
		const project = join(dir, "project");
		for (const [name, cwd] of [
			["once", project],
			["twice", project],
			["twice", dir],
			["gone", join(dir, "no-project")],
		] as const)
			namedSession(join(sessions, `${name}-${filesUnder(sessions).length}.jsonl`), name, cwd, randomUUID());
		const before = snapshot(sessions);
		const daemon = await watchDaemonContact();
		const result = launchInteractiveSteps([...fixture.args, ...args], [], { ...fixture.env, ...daemon.env });
		expect(result.status, result.error?.message ?? result.stdout).toBe(1);
		expect(result.stdout).toContain(error);
		expect(fixture.events()).toEqual([]);
		expect(snapshot(sessions)).toEqual(before);
		await daemon.expectUnused();
	});

	it.each([
		{ answer: "yes", keys: "\r", stored: true },
		{ answer: "no", keys: "jjj\r", stored: false },
		{ answer: "session only", keys: "jj\r", stored: null },
	])("AC-68–70: hosted chooser remembers $answer only as requested", ({ answer, keys, stored }) => {
		const cwd = join(dir, "project");
		const env = { ...writerEnv(join(dir, "sessions")), NODE_DISABLE_COMPILE_CACHE: "1" };
		put(join(cwd, ".prime", "agent", "settings.json"), '{"theme":"dark"}');
		const marker = join(dir, "opened");
		put(
			join(cwd, ".prime", "agent", "extensions", "witness.ts"),
			`
import { writeFileSync } from 'node:fs';
export default pi => { pi.on('session_start', () => writeFileSync(${JSON.stringify(marker)}, 'trusted')); };
`,
		);
		startDaemon(env);
		const result = launchInteractiveSteps(
			[],
			[["Do not trust (this session only)", keys], ...nameAndClose("trust-witness")],
			env,
		);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(result.stdout).toContain("Trust project folder?");
		expect(new ProjectTrustStore(env.PI_AGENT_CODING_AGENT_DIR).get(cwd)).toBe(stored);
		expect(existsSync(marker)).toBe(answer !== "no");
		const roster = JSON.parse(successful(["daemon", "list"], env)).sessions;
		expect(roster).toHaveLength(1);
		const path = roster[0].sessionPath;
		if (answer === "session only") {
			const resident = launchInteractiveSteps(
				["--session", path],
				[["Press ctrl+o to show full startup help", "/quit\r"]],
				env,
			);
			expect(resident.status, resident.error?.message ?? resident.stdout).toBe(0);
			expect(resident.stdout).not.toContain("Trust project folder?");
			expect(new ProjectTrustStore(env.PI_AGENT_CODING_AGENT_DIR).get(cwd)).toBeNull();
		}
		const matching = launchInteractiveSteps(
			["--session", path, answer === "no" ? "--no-approve" : "--approve"],
			[["Press ctrl+o to show full startup help", "/quit\r"]],
			env,
		);
		expect(matching.status, matching.error?.message ?? matching.stdout).toBe(0);
		expect(matching.stdout).not.toContain("Trust project folder?");
		const contradiction = launchInteractiveSteps(
			["--session", path, answer === "no" ? "--approve" : "--no-approve"],
			[],
			env,
		);
		expect(contradiction.status, contradiction.error?.message ?? contradiction.stdout).toBe(1);
		expect(contradiction.stdout).toContain("trust_mismatch");
	});

	it.each([
		{ choice: "Do not trust", keys: "jjj\r" },
		{ choice: "Do not trust (this session only)", keys: "jjjj\r" },
		{ choice: "already saved as Do not trust", keys: undefined },
	])("refuses $choice at startup without sending input or changing saved project trust", ({ keys }) => {
		const cwd = join(dir, "project");
		const fixture = launchInputFixture();
		const { PI_AGENT_CODING_AGENT_SESSION_DIR: _sessions, ...env } = fixture.env;
		const project = join(cwd, ".prime", "agent");
		const path = join(cwd, "trusted.jsonl");
		const input = join(cwd, "input.txt");
		const trustFile = join(env.PI_AGENT_CODING_AGENT_DIR, "trust.json");
		put(input, "Private launch file");
		startDaemon(env);
		const done = ["Press ctrl+o to show full startup help", "/quit\r"] as const;
		const initial = launchInteractiveSteps(
			["--session", path, "--approve", "--name", "Original", "--model", "launch/original"],
			[done],
			env,
		);
		expect(initial.status, initial.error?.message ?? initial.stdout).toBe(0);
		put(join(project, "settings.json"), '{"sessionDir":"project-sessions"}');
		const { sessions } = JSON.parse(successful(["daemon", "list"], env));
		const initialBytes = readFileSync(path, "utf8");
		const trust = new ProjectTrustStore(env.PI_AGENT_CODING_AGENT_DIR);
		if (keys === undefined) trust.set(cwd, false);
		const previous = existsSync(trustFile) ? readFileSync(trustFile, "utf8") : undefined;
		const result = launchInteractiveSteps(
			["--session", path, `@${input}`, "Denied launch input", "--name", "Unwanted"],
			[
				...(keys ? [["Do not trust (this session only)", keys] as const] : []),
				["Press ctrl+o to show full startup help", "/quit\r"],
			],
			env,
		);
		expect(result.stdout).toContain("trust_mismatch");
		expect(result.status, result.error?.message ?? result.stdout).toBe(1);
		expect(result.stdout).toContain(`daemon attach ${sessions[0].activeSessionId}`);
		expect(result.stdout).toContain("This launch did not change saved project trust.");
		expect(readFileSync(path, "utf8")).toBe(initialBytes);
		expect(existsSync(trustFile) ? readFileSync(trustFile, "utf8") : undefined).toBe(previous);
		expect(fixture.events()).toEqual([]);
	});

	it("keeps a startup trust denial when the project's trust resource disappears in the session picker", () => {
		const cwd = join(dir, "project");
		const fixture = launchInputFixture();
		const { PI_AGENT_CODING_AGENT_SESSION_DIR: _sessions, ...env } = fixture.env;
		const settings = join(cwd, ".prime", "agent", "settings.json");
		startDaemon(env);
		const done = ["Press ctrl+o to show full startup help", "/quit\r"] as const;
		const initial = launchInteractiveSteps(
			["--approve", "--name", "Picker row", "--model", "launch/original", "first message"],
			[["launch answer 1", "/quit\r"]],
			env,
		);
		expect(initial.status, initial.error?.message ?? initial.stdout).toBe(0);
		const { sessions } = JSON.parse(successful(["daemon", "list"], env));
		const before = readFileSync(sessions[0].sessionPath, "utf8");
		const events = fixture.events();
		put(settings, '{"sessionDir":"project-sessions"}');
		const result = launchInteractiveSteps(
			["--resume", "--", "Denied launch input"],
			[["Do not trust (this session only)", "jjjj\r"], ["Picker row", "\r", settings], done],
			env,
		);
		expect(existsSync(settings)).toBe(false);
		expect(result.stdout).toContain("trust_mismatch");
		expect(result.status, result.error?.message ?? result.stdout).toBe(1);
		expect(readFileSync(sessions[0].sessionPath, "utf8")).toBe(before);
		expect(fixture.events()).toEqual(events);
	});

	it("AC-51: two packaged launchers share a supervisor that first holds the lock without a published socket", async () => {
		const env = { ...writerEnv(join(dir, "sessions")), NODE_DISABLE_COMPILE_CACHE: "1" };
		const held = Promise.withResolvers<Socket>();
		const watched = Promise.withResolvers<void>();
		const signal = net.createServer((socket) => {
			socket.once("data", (data) => {
				if (data.toString() === "held") held.resolve(socket);
				else if (data.toString() === "watch") {
					watched.resolve();
					socket.end();
				}
			});
		});
		signal.listen(0, "127.0.0.1");
		await once(signal, "listening");
		const port = (signal.address() as AddressInfo).port;
		const preload = join(dir, "window-race.mjs");
		put(
			preload,
			`
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const report = (message) => { const socket = net.createConnection(${port}, '127.0.0.1'); socket.once('connect', () => socket.write(message)); return socket; };
if (process.argv[1].endsWith('/daemon/supervisor.js') && process.env.FIXTURE_WINNER) {
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    report('held').once('data', () => listen.apply(this, args));
    return this;
  };
}
if (process.argv[1].endsWith('/cli.js') && !process.env.FIXTURE_WINNER) {
  const watch = fs.watch;
  fs.watch = function (...args) { const watcher = watch.apply(this, args); report('watch'); return watcher; };
  syncBuiltinESMExports();
}
`,
		);
		const start = (winner: boolean) => {
			const { python, argv, options } = interactiveInvocation(
				[],
				nameAndClose(winner ? "race-winner" : "race-joiner"),
				{
					...env,
					NODE_OPTIONS: `--import=${preload}`,
					...(winner && { FIXTURE_WINNER: "1" }),
				},
			);
			return promisify(execFile)(python, argv, options);
		};
		const children: Promise<unknown>[] = [];
		let release: Socket | undefined;
		try {
			const one = start(true);
			children.push(one);
			release = await Promise.race([
				held.promise,
				one.then(() => {
					throw new Error("Winner escaped its held start");
				}),
			]);
			const two = start(false);
			children.push(two);
			await Promise.race([
				watched.promise,
				two.then(() => {
					throw new Error("Joiner escaped its held wait");
				}),
			]);
			release.end("ready");
			release = undefined;
			await Promise.all([one, two]);
			expect(JSON.parse(successful(["daemon", "list"], env)).sessions).toHaveLength(2);
		} finally {
			release?.end("ready");
			await Promise.allSettled(children);
			if (existsSync(env.PI_AGENT_DAEMON_SOCKET)) successful(["daemon", "stop"], env);
			await new Promise<void>((done) => signal.close(() => done()));
		}
	});

	it.each(["early socket", "incompatible greeting", "different socket"] as const)(
		"AC-51: read-only readiness preserves the selected socket (%s)",
		async (scenario) => {
			const selected = join(dir, "s.sock");
			const greeting =
				scenario === "incompatible greeting" ? { type: "hello", protocol: {} } : daemonProtocol.greeting;
			const endpoint = net.createServer((socket) => socket.end(`${JSON.stringify(greeting)}\n`));
			try {
				const path = scenario === "different socket" ? join(dir, "other.sock") : selected;
				if (scenario === "different socket") {
					const daemon = { ...writerEnv(join(dir, "sessions")), PI_AGENT_DAEMON_SOCKET: path };
					startDaemon(daemon);
					const result = launch(["daemon", "start"], { ...daemon, PI_AGENT_DAEMON_SOCKET: selected });
					expect(result.stderr).toContain("ELOCKED");
					await expect(waitForLaunchDaemon(selected, 50)).rejects.toThrow(
						/did not become ready.*locked by another supervisor/,
					);
					return;
				}
				if (scenario === "early socket") {
					endpoint.listen(path);
					await once(endpoint, "listening");
					await expect(waitForLaunchDaemon(selected)).resolves.toBeUndefined();
				} else {
					const absent = Promise.withResolvers<void>();
					const connect = net.createConnection;
					const witness = vi.spyOn(net, "createConnection").mockImplementationOnce((...options) => {
						const socket = Reflect.apply(connect, net, options) as Socket;
						socket.once("error", () => absent.resolve());
						return socket;
					});
					syncBuiltinESMExports();
					try {
						const waiting = waitForLaunchDaemon(selected);
						const result = expect(waiting).rejects.toMatchObject({
							code: "invalid_envelope",
							message: "Incompatible daemon greeting",
						});
						await Promise.race([absent.promise, result]);
						endpoint.listen(path);
						await result;
					} finally {
						witness.mockRestore();
						syncBuiltinESMExports();
					}
				}
			} finally {
				if (endpoint.listening) await new Promise<void>((done) => endpoint.close(() => done()));
			}
		},
	);

	it("AC-52: launch reports its supervisor exiting before ready and does not fall back", () => {
		const env = writerEnv(join(dir, "sessions"));
		const preload = join(dir, "supervisor-exit.mjs");
		put(preload, `if (process.argv[1].endsWith('/daemon/supervisor.js')) process.exit(42);`);
		const result = launchInteractiveSteps([], [], { ...env, NODE_OPTIONS: `--import=${preload}` });
		expect(result.status, result.error?.message ?? result.stdout).toBe(1);
		expect(result.stdout).toContain("Supervisor exited before ready: 42");
		expect(existsSync(env.PI_AGENT_DAEMON_SOCKET)).toBe(false);
		expect(existsSync(join(dir, "sessions"))).toBe(false);
	});

	it.each(["old", "interrupt", "lost"] as const)(
		"AC-53: packaged launch restores its terminal on %s",
		async (scenario) => {
			const env = writerEnv(join(dir, "sessions"));
			const sockets = new Set<Socket>();
			const commands: unknown[] = [];
			const server = net.createServer((socket) => {
				sockets.add(socket);
				socket.once("close", () => sockets.delete(socket));
				const hello = daemonProtocol.greeting;
				socket.write(
					`${JSON.stringify(scenario === "old" ? { ...hello, capabilities: hello.capabilities.filter((value) => value !== "launch") } : hello)}\n`,
				);
				// Until it closes, readline also emits the socket's errors on the interface.
				socket.on("error", allowClientGone);
				const lines = createInterface({ input: socket });
				lines.on("error", allowClientGone);
				lines.on("line", (line) => {
					const frame = JSON.parse(line);
					if (frame.type === "command") {
						commands.push(frame.command);
						socket.write(
							`${JSON.stringify({ type: "terminal_reserved", id: frame.id, bindingId: "opening", activeSessionId: "root" })}\n`,
						);
					} else if (frame.type === "terminal_capabilities" && frame.bindingId === "opening") {
						if (scenario === "lost") socket.end();
						else
							socket.write(
								`${JSON.stringify({ type: "terminal_mode", bindingId: "opening", active: true })}\n${JSON.stringify({ type: "terminal_output", bindingId: "opening", bytes: Buffer.from("opening witness").toString("base64") })}\n`,
							);
					}
				});
			});
			server.listen(env.PI_AGENT_DAEMON_SOCKET);
			await once(server, "listening");
			const { python, argv, options } = interactiveInvocation(
				[],
				scenario === "interrupt" ? [["opening witness", "\x03"]] : [],
				env,
			);
			try {
				const opening = promisify(execFile)(python, argv, options);
				if (scenario === "interrupt") {
					expect((await opening).stdout).toContain("\x1b[?1049l");
				} else {
					await expect(opening).rejects.toMatchObject({
						code: 1,
						stdout: expect.stringContaining(
							scenario === "old"
								? "The selected daemon does not support launch. Run pi-agent daemon stop"
								: "Daemon disconnected before attachment",
						),
					});
					if (scenario === "lost")
						await expect(opening).rejects.toMatchObject({ stdout: expect.stringContaining("\x1b[?1049l") });
				}
				expect(commands).toEqual(scenario === "old" ? [] : [expect.objectContaining({ type: "launch" })]);
				expect(existsSync(join(dir, "sessions"))).toBe(false);
			} finally {
				for (const socket of sockets) socket.destroy();
				await new Promise<void>((done) => server.close(() => done()));
			}
		},
	);

	it.each([
		["message", ["message witness"], ["message witness"], false],
		["file", ["@info.txt"], ['<file name="FILE">\nfile witness\n</file>\n'], false],
		["image", ["@pixel.png"], ['<file name="PIXEL"></file>\n'], true],
		["literal --", ["--", "--thinking", "high"], ["--thinking", "high"], false],
		["three texts", ["launch-1", "launch-2", "launch-3"], ["launch-1", "launch-2", "launch-3"], false],
		[
			"mixed",
			["@info.txt", "@pixel.png", "launch-1", "launch-2"],
			['<file name="FILE">\nfile witness\n</file>\n<file name="PIXEL"></file>\nlaunch-1', "launch-2"],
			true,
		],
	] as const)("AC-37/106: packaged hosted launch sends %s once in order", (kind, args, texts, image) => {
		const fixture = launchInputFixture();
		const file = join(dir, "project", "info.txt");
		put(file, "file witness");
		writeLaunchPixel();
		startDaemon(fixture.env);
		const result = launchInteractiveSteps(
			["--no-approve", "--provider", "launch", "--model", "selected", "--thinking", "low", ...args],
			[[`launch answer ${texts.length}`, "/quit\r"]],
			fixture.env,
		);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		const roster = JSON.parse(successful(["daemon", "list"], fixture.env));
		expect(roster.sessions).toHaveLength(1);
		successful(["daemon", "wait", roster.sessions[0].activeSessionId], fixture.env);
		if (kind === "message") {
			const reopened = launchInteractiveSteps(
				["--session", roster.sessions[0].sessionPath],
				[["Press ctrl+o to show full startup help", "/quit\r"]],
				fixture.env,
			);
			expect(reopened.status, reopened.error?.message ?? reopened.stdout).toBe(0);
			successful(["daemon", "wait", roster.sessions[0].activeSessionId], fixture.env);
		}
		expect(fixture.events()).toEqual(
			texts.map((text, index) => ({
				kind: "request",
				text: text.replace("FILE", file).replace("PIXEL", join(dir, "project", "pixel.png")),
				images: image && index === 0 ? ["image/png"] : [],
				model: "selected",
				reasoning: "low",
			})),
		);
	});

	it("AC-106: standalone --thinking reaches the first hosted model request", () => {
		const fixture = launchInputFixture();
		put(
			join(fixture.env.PI_AGENT_CODING_AGENT_DIR, "settings.json"),
			JSON.stringify({
				agentMessageTransport: "native",
				defaultProvider: "launch",
				defaultModel: "original",
				defaultThinkingLevel: "low",
			}),
		);
		startDaemon(fixture.env);
		const result = launchInteractiveSteps(
			["--thinking", "high", "thinking witness"],
			[["launch answer 1", "/quit\r"]],
			fixture.env,
		);
		const requests = fixture.events();
		try {
			expect(result.status).toBe(0);
			expect(JSON.parse(successful(["daemon", "list"], fixture.env)).sessions).toHaveLength(1);
			expect(requests).toEqual([
				{ kind: "request", text: "thinking witness", images: [], model: "original", reasoning: "high" },
			]);
		} catch (error) {
			const daemon = launch(["daemon", "list"], fixture.env);
			throw new Error(
				JSON.stringify({
					launchError: result.error?.message,
					window: result.stdout,
					stderr: result.stderr,
					daemon: daemon.stdout,
					daemonError: daemon.error?.message ?? daemon.stderr,
					requests,
				}),
				{ cause: error },
			);
		}
	});

	it.each(["fork", "fork by ID", "cancel", "plain"] as const)(
		"AC-44/107: packaged missing project: %s",
		async (choice) => {
			const fixture = launchInputFixture();
			const forking = choice === "fork" || choice === "fork by ID";
			const path = join(dir, choice === "fork by ID" ? "sessions" : "", "saved.jsonl");
			const cwd = join(realpathSync(dir), "project");
			const savedCwd = join(dir, "no-project");
			const before = [
				{ type: "session", id: "saved", version: 3, cwd: savedCwd },
				{
					type: "session_info",
					id: "named",
					parentId: null,
					name: "saved name",
					timestamp: new Date(0).toISOString(),
				},
			]
				.map((row) => `${JSON.stringify(row)}\n`)
				.join("");
			put(path, before);
			const daemon = forking ? undefined : await watchDaemonContact();
			const env = { ...fixture.env, ...daemon?.env };
			if (forking) startDaemon(env);
			const result = launchInteractiveSteps(
				[
					...fixture.args,
					"--session",
					choice === "fork by ID" ? "saved" : path,
					...(choice === "plain" ? ["--no-mcp"] : []),
					...(forking ? ["--thinking", "low", "fork input"] : []),
				],
				[
					["Cancel", forking ? "\r" : `${"\x1b[B".repeat(choice === "plain" ? 2 : 1)}\r`],
					...(forking ? [["launch answer 1", "/quit\r"] as const] : []),
				],
				env,
			);
			expect(result.stdout).toContain(`Session cwd does not exist: ${savedCwd}`);
			expect(result.stdout).toContain(`Fork into ${cwd}`);
			if (choice === "plain") expect(result.stdout).toContain(`Continue in ${cwd}`);
			else expect(result.stdout).not.toContain(`Continue in ${cwd}`);
			expect(result.status, result.error?.message ?? result.stdout).toBe(0);
			expect(readFileSync(path, "utf8")).toBe(before);
			if (daemon) {
				await daemon.expectUnused();
				expect(existsSync(join(dir, "pi", "daemon"))).toBe(false);
				return;
			}
			const { sessions } = JSON.parse(successful(["daemon", "list"], env));
			expect(sessions).toMatchObject([{ cwd, sessionPath: expect.not.stringMatching(/saved\.jsonl$/) }]);
			expect(sessions[0].name).toBeUndefined();
			successful(["daemon", "wait", sessions[0].activeSessionId], env);
			const fork = SessionManager.open(sessions[0].sessionPath);
			expect(fork.getHeader()).toMatchObject({ cwd, parentSession: path, rlmDepth: 0 });
			expect(fork.getSessionId()).not.toBe("saved");
			expect(fixture.events()).toEqual([
				{ kind: "request", text: "fork input", images: [], model: "original", reasoning: "low" },
			]);
		},
	);

	it("AC-44: a plain opt-out preserves launch text and image without daemon contact", async () => {
		const daemon = await watchDaemonContact();
		const fixture = launchInputFixture();
		writeLaunchPixel();
		const result = launchInteractiveSteps(
			[...fixture.args, "--no-mcp", "@pixel.png", "plain witness"],
			[["launch answer 1", "/quit\r"]],
			{ ...fixture.env, ...daemon.env },
		);
		await daemon.expectUnused();
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(existsSync(join(dir, "pi", "daemon"))).toBe(false);
		expect(fixture.events()).toEqual([
			{
				kind: "request",
				text: expect.stringContaining("plain witness"),
				images: ["image/png"],
				model: "original",
				reasoning: expect.any(String),
			},
		]);
	});

	it.each(["missing", "directory"] as const)("AC-37: native %s file error precedes daemon contact", async (kind) => {
		const daemon = await watchDaemonContact();
		const env = { ...writerEnv(join(dir, "sessions")), ...daemon.env };
		if (kind === "directory") put(join(dir, "project", "bad-file", "child"), "witness");
		const args = ["@bad-file", "not sent"];
		const native = launchInteractiveSteps(["--no-mcp", ...args], [], env);
		const hosted = launchInteractiveSteps(args, [], env);
		await daemon.expectUnused();
		expect(native.status, native.stdout).toBe(1);
		expect(hosted.status, hosted.stdout).toBe(1);
		const diagnostic = kind === "missing" ? "File not found:" : "EISDIR: illegal operation on a directory, read";
		expect(hosted.stdout).toContain(diagnostic);
		expect(hosted.stdout.split("\n").find((line) => line.includes(diagnostic))).toBe(
			native.stdout.split("\n").find((line) => line.includes(diagnostic)),
		);
		expect(existsSync(join(dir, "pi", "daemon"))).toBe(false);
	});

	it.each(["busy", "paused", "compacting"] as const)(
		"AC-37/106: a %s running target handles launch texts with the selected model and effort",
		async (state) => {
			const hit = Promise.withResolvers<void>();
			const signal = net.createServer((socket) => {
				socket.end();
				hit.resolve();
			});
			cleanups.push(async () => {
				if (signal.listening) await new Promise<void>((done) => signal.close(() => done()));
			});
			signal.listen(0, "127.0.0.1");
			await once(signal, "listening");
			const port = (signal.address() as AddressInfo).port;
			const fixture = launchInputFixture(`
	const signalStarted = () => createConnection(${port}, "127.0.0.1").resume();
	const hold = holdBusy;
	holdBusy = (signal) => { signalStarted(); return hold(signal); };
	pi.registerCommand("hold-compact", { description: "Hold fixture compaction", handler: (_, ctx) => ctx.compact() });
	pi.on("session_before_compact", async ({ preparation }) => {
		signalStarted();
		await busyRelease.promise;
		return { compaction: { summary: "fixture compacted", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
	});`);
			const anchor = state === "compacting" ? ["seed one", "seed two"] : ["busy-anchor"];
			if (state === "compacting")
				put(
					join(fixture.env.PI_AGENT_CODING_AGENT_DIR, "settings.json"),
					'{"agentMessageTransport":"native","compaction":{"enabled":false,"keepRecentTokens":1}}',
				);
			startDaemon(fixture.env);
			const target = JSON.parse(successful(["daemon", "create", "--model", "launch/original"], fixture.env));
			for (const text of anchor) {
				successful(["daemon", "prompt", target.activeSessionId, text], fixture.env);
				if (state === "compacting") successful(["daemon", "wait", target.activeSessionId], fixture.env);
			}
			if (state === "compacting")
				successful(["daemon", "prompt", target.activeSessionId, "/hold-compact"], fixture.env);
			await hit.promise;
			if (state === "paused") {
				for (const [name, value] of Object.entries(fixture.env)) vi.stubEnv(name, value);
				await expect(
					daemonProtocol.request({ type: "abort", activeSessionId: target.activeSessionId }),
				).resolves.toEqual({ aborted: true });
				expect(JSON.parse(readFileSync(`${target.sessionPath}.held-inputs.json`, "utf8"))).toEqual({
					paused: true,
				});
			}
			const steps = [[`launch answer ${anchor.length + 3}`, "/quit\r"]] as const;
			const result = launchInteractiveSteps(
				[
					"--no-approve",
					"--session",
					target.sessionPath,
					"--model",
					"launch/selected",
					"--thinking",
					"high",
					"next-first",
					"next-second",
					"release-busy",
				],
				steps,
				fixture.env,
			);
			expect(result.status, result.error?.message ?? result.stdout).toBe(0);
			successful(["daemon", "wait", target.activeSessionId], fixture.env);
			const events = fixture.events();
			expect(events.map(({ text }) => text)).toEqual([...anchor, "next-first", "next-second", "release-busy"]);
			expect(events.slice(anchor.length)).toEqual(
				["next-first", "next-second", "release-busy"].map((text) => ({
					kind: "request",
					text,
					images: [],
					model: "selected",
					reasoning: "high",
				})),
			);
		},
	);

	it.each(["command before prompt", "command during prompt"] as const)(
		"AC-37: launch %s uses native command admission",
		(order) => {
			const during = order === "command during prompt";
			const fixture = launchInputFixture(`
	pi.registerCommand("launch-witness", { description: "Fixture launch command", handler: async () => {
		${during ? "await busyStarted.promise;" : "await Promise.resolve();"}
		record({ kind: "command", text: "command witness" });
		busyRelease.resolve();
	}});`);
			startDaemon(fixture.env);
			const prompts = during ? ["busy-anchor", "/launch-witness"] : ["/launch-witness", "ordinary prompt"];
			const result = launchInteractiveSteps(
				[...fixture.args, ...prompts],
				[["launch answer 1", "/quit\r"]],
				fixture.env,
			);
			expect(result.status, result.error?.message ?? result.stdout).toBe(0);
			expect(fixture.events().map(({ kind, text }) => [kind, text])).toEqual(
				during
					? [
							["request", "busy-anchor"],
							["command", "command witness"],
						]
					: [
							["command", "command witness"],
							["request", "ordinary prompt"],
						],
			);
		},
	);

	it.each(["while preparing", "during a command", "after first admission"] as const)(
		"AC-37: a user stop %s leaves later launch texts unsent",
		(stop) => {
			const inject =
				stop === "while preparing"
					? `pi.on("input", async (event, ctx) => { if (event.text === "first witness") { await Promise.resolve(); interrupt(ctx); } });`
					: stop === "during a command"
						? `pi.registerCommand("stop-witness", { description: "Fixture stop", handler: async (_, ctx) => { await Promise.resolve(); interrupt(ctx); } });`
						: `pi.on("agent_start", (_event, ctx) => interrupt(ctx));`;
			const draft = join(dir, "draft.txt");
			const fixture = launchInputFixture(`
	const interrupt = (ctx) => { ctx.ui.setEditorText("older draft"); ctx.abort(); };
	${inject}
	pi.registerShortcut("f8", { description: "Record restored draft", handler: (ctx) => {
		appendFileSync(${JSON.stringify(draft)}, ctx.ui.getEditorText());
		ctx.ui.notify("Draft recorded");
	}});`);
			startDaemon(fixture.env);
			const first = stop === "during a command" ? "/stop-witness" : "first witness";
			const result = launchInteractiveSteps(
				[...fixture.args, first, "unsent second", "unsent third"],
				[
					["Input interrupted before delivery|launch answer 1", "\x1b[19~"],
					["Draft recorded", "\x03/quit\r"],
				],
				fixture.env,
			);
			expect(
				result.status,
				result.error ? `${result.error.message}\n${result.stdout.slice(-4000)}` : result.stdout,
			).toBe(0);
			const roster = JSON.parse(successful(["daemon", "list"], fixture.env));
			expect(roster.sessions).toHaveLength(1);
			const { activeSessionId, sessionPath } = roster.sessions[0];
			successful(["daemon", "wait", activeSessionId], fixture.env);
			expect(JSON.parse(readFileSync(`${sessionPath}.held-inputs.json`, "utf8"))).toEqual({ paused: true });
			expect(fixture.events()).toEqual([]);
			const pending = ["unsent second", "unsent third", "older draft"];
			if (stop === "while preparing") pending.unshift(first);
			expect(readFileSync(draft, "utf8")).toBe(pending.join("\n"));
		},
	);

	it("AC-37: a second-read failure keeps the window and restores only the typed texts", () => {
		const path = join(dir, "project", "vanishing.txt");
		put(path, "never in draft");
		const fixture = launchInputFixture(`pi.on("session_start", () => rmSync(${JSON.stringify(path)}));`);
		startDaemon(fixture.env);
		const result = launchInteractiveSteps(
			[...fixture.args, "@vanishing.txt", "put back first", "put back second"],
			[["Files not sent:", "\x03/quit\r"]],
			fixture.env,
		);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(result.stdout).toContain("File not found:");
		expect(result.stdout).toMatch(/put back first[\s\S]*put back second/);
		expect(result.stdout).not.toContain("never in draft");
		const roster = JSON.parse(successful(["daemon", "list"], fixture.env));
		expect(roster.sessions).toEqual([expect.objectContaining({ state: "running" })]);
		successful(["daemon", "wait", roster.sessions[0].activeSessionId], fixture.env);
		expect(fixture.events()).toEqual([]);
	});

	it("AC-37: a cross-folder session reads relative CLI files from the launch folder", () => {
		const fixture = launchInputFixture();
		const saved = join(realpathSync(dir), "saved-project");
		const path = join(saved, "saved.jsonl");
		put(path, `${JSON.stringify({ type: "session", id: "saved", version: 3, cwd: saved })}\n`);
		put(join(saved, "info.txt"), "wrong folder");
		const file = join(dir, "project", "info.txt");
		put(file, "launch folder witness");
		startDaemon(fixture.env);
		const result = launchInteractiveSteps(
			[...fixture.args, "--session", path, "@info.txt", "text witness"],
			[["launch answer 1", "/quit\r"]],
			fixture.env,
		);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(fixture.events()).toEqual([
			{
				kind: "request",
				text: `<file name="${file}">\nlaunch folder witness\n</file>\ntext witness`,
				images: [],
				model: "original",
				reasoning: expect.any(String),
			},
		]);
	});

	it.each(["refused", "lost before commit"] as const)("AC-37: a launch %s does not send input", (scenario) => {
		const fixture = launchInputFixture(
			scenario === "lost before commit"
				? `pi.on("session_start", async (_event, ctx) => { await ctx.ui.confirm("Opening witness", "This has not committed"); });`
				: "",
		);
		if (scenario === "refused") {
			startDaemon(fixture.env);
			const target = JSON.parse(successful(["daemon", "create", "--model", "launch/original"], fixture.env));
			const result = launchInteractiveSteps(
				["--approve", "--session", target.sessionPath, "refused input"],
				[],
				fixture.env,
			);
			expect(result.status, result.error?.message ?? result.stdout).toBe(1);
			expect(result.stdout).toContain("trust_mismatch");
			successful(["daemon", "wait", target.activeSessionId], fixture.env);
		} else {
			try {
				const result = launchInteractiveSteps(
					[...fixture.args, "lost input"],
					[["Opening witness", ""]],
					fixture.env,
				);
				expect(result.error, result.stdout).toBeUndefined();
				expect(result.stdout).toContain("Opening witness");
			} finally {
				// Join startup cancellation before checking the model calls.
				if (existsSync(fixture.env.PI_AGENT_DAEMON_SOCKET)) successful(["daemon", "stop"], fixture.env);
			}
		}
		expect(fixture.events()).toEqual([]);
	});
	it("rejects a relative launch file path at the daemon before opening a session", async () => {
		const env = writerEnv(join(dir, "sessions"));
		startDaemon(env);
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
		const cwd = realpathSync(join(dir, "project"));
		await expect(
			daemonProtocol.request({
				type: "launch",
				window: true,
				cwd,
				target: { type: "create" },
				input: { files: ["relative.md"], messages: ["not sent"] },
			}),
		).rejects.toMatchObject({ code: "invalid_command", message: "Launch input file paths must be absolute" });
		expect(JSON.parse(successful(["daemon", "list"], env)).sessions).toEqual([]);
		expect(existsSync(env.PI_AGENT_CODING_AGENT_SESSION_DIR)).toBe(false);
	});

	it("AC-40: a bad session header refuses before contact without a stack trace", async () => {
		const daemon = await watchDaemonContact();
		const cwd = join(dir, "project");
		const path = join(cwd, "broken.jsonl");
		put(path, "bad session");
		const result = launchInteractiveSteps(["--session", path], [], { ...daemon.env, PI_OFFLINE: "1" });
		await daemon.expectUnused();
		expect(result.status).toBe(1);
		expect(result.stdout).toContain(`Invalid session file: ${path}`);
		expect(result.stdout).not.toMatch(/\n\s+at /);
		expect(readFileSync(path, "utf8")).toBe("bad session");
	});

	it.each(
		[
			["--print"],
			["-p"],
			["--mode", "json"],
			["--mode", "rpc"],
			["--help"],
			["--version"],
			["--list-models", "fixture-model"],
			["--export", "saved.jsonl", "export.html"],
			...["auth", "install", "remove", "uninstall", "update", "list", "config", "mcp"].map((command) => [
				command,
				"--help",
			]),
		].map((args) => ({ args })),
	)("AC-44: preserves plain output and exit for $args", async ({ args }) => {
		const daemon = await watchDaemonContact();
		const entry = fileURLToPath(new URL("../../coding-agent/dist/bundle/cli.js", import.meta.url));
		const cwd = join(dir, "project");
		const agent = join(dir, ".pi-agent", "agent");
		seedModel(agent);
		put(
			join(cwd, "saved.jsonl"),
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "route-parity",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd,
				}),
				JSON.stringify({
					type: "message",
					id: "fixture",
					parentId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					message: { role: "user", content: "saved prompt", timestamp: 0 },
				}),
			].join("\n")}\n`,
		);
		const invocation = ["--print", "-p", "--mode"].includes(args[0])
			? [...args, "--session", "saved.jsonl", "--model", "fixture-model"]
			: args;
		const env = { ...daemon.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
		const run = (exe: string) =>
			launch(invocation, env, args[1] === "rpc" ? '{"type":"get_state","id":"plain"}\n' : "", cwd, exe);
		const plain = run(entry);
		const candidate = run(binEntry);
		await daemon.expectUnused();
		expect(plain.error).toBeUndefined();
		expect(plain.status, plain.stderr).toBe(0);
		expect(candidate.error).toBeUndefined();
		expect(candidate.status).toBe(plain.status);
		expect(candidate.stdout).toBe(plain.stdout);
		expect(candidate.stderr).toBe(plain.stderr);
		expect(existsSync(join(dir, ".pi-agent", "daemon"))).toBe(false);
	});

	it("--export writes and refreshes a page, and keeps every other file (#900)", () => {
		const cwd = join(dir, "project");
		const session = `${JSON.stringify({ type: "session", version: 3, id: "keep", timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`;
		put(join(cwd, "saved.jsonl"), session);
		put(join(cwd, "notes.txt"), "notes");
		const env = { PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };

		successful(["--export", "saved.jsonl", "report.JSONL"], env);
		successful(["--export", "saved.jsonl", "report.JSONL"], env);
		expect(readFileSync(join(cwd, "report.JSONL"), "utf8")).toContain("<title>Session Export</title>");

		for (const target of ["notes.txt", "saved.jsonl"]) {
			const result = launch(["--export", "saved.jsonl", target], env);
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain(`not an exported page: ${target}`);
		}
		expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("notes");
		expect(readFileSync(join(cwd, "saved.jsonl"), "utf8")).toBe(session);
	});

	it.each(["stdin", "stdout"] as const)("AC-44: stays plain with only %s piped", async (pipe) => {
		const daemon = await watchDaemonContact();
		const args = ["--model", "fixture-model", "--no-mcp"];
		const env = { ...daemon.env, PI_OFFLINE: "1" };
		seedModel(join(dir, ".pi-agent", "agent"));
		const entry = fileURLToPath(new URL("../../coding-agent/dist/bundle/cli.js", import.meta.url));
		const plain = launchInteractiveSteps(args, [], env, entry, pipe);
		const result = launchInteractiveSteps(args, [], env, binEntry, pipe);
		await daemon.expectUnused();
		expect(plain.status, plain.error?.message ?? plain.stdout).toBe(0);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(result.stdout).toBe(plain.stdout);
		expect(result.stderr).toBe(plain.stderr);
		expect(existsSync(join(dir, ".pi-agent", "daemon"))).toBe(false);
	});

	it.each(["--no-session", "PI_STARTUP_BENCHMARK"])("AC-44: %s opts out without a notice", async (mode) => {
		const daemon = await watchDaemonContact();
		seedModel(join(dir, ".pi-agent", "agent"));
		const env = {
			...daemon.env,
			PI_OFFLINE: "1",
			...(mode === "PI_STARTUP_BENCHMARK" && { PI_STARTUP_BENCHMARK: "1" }),
		};
		const plainSettings = join(dir, "plain-settings.json");
		if (mode === "--no-session") put(plainSettings, '{"quietStartup":"header"}');
		const args = ["--model", "fixture-model", "--no-mcp", ...(mode === "--no-session" ? [mode] : [])];
		const steps = mode === "--no-session" ? [["Press ctrl+o to show full startup help", "/quit\r"] as const] : [];
		const runEnv = mode === "--no-session" ? { ...env, PI_AGENT_SETTINGS_FILE: plainSettings } : env;
		const result = launchInteractiveSteps(
			args,
			steps,
			runEnv,
			binEntry,
			mode === "--no-session" ? "stderr" : undefined,
		);
		await daemon.expectUnused();
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(result.stdout).toContain("Press ctrl+o to show full startup help");
		if (mode === "--no-session") {
			const entry = fileURLToPath(new URL("../../coding-agent/dist/bundle/cli.js", import.meta.url));
			// Hide the unrelated Prime-only inline Python extension listing in both terminal runs.
			const plain = launchInteractiveSteps(args, steps, runEnv, entry, "stderr");
			expect(plain.status, plain.error?.message ?? plain.stderr).toBe(0);
			const [actualScreen, plainScreen] = await Promise.all([
				finalViewport(result.stdout),
				finalViewport(plain.stdout),
			]);
			expect(plainScreen).toContainEqual(expect.stringContaining("Press ctrl+o to show full startup help"));
			expect(actualScreen).toEqual(plainScreen);
			expect(result.stderr).toBe(plain.stderr);
		}
		expect(result.stdout).not.toContain("Starting a plain session because of");
		expect(existsSync(join(dir, ".pi-agent", "daemon"))).toBe(false);
	});

	it.each(
		[
			["--no-mcp"],
			["--no-extensions"],
			["-ne"],
			["--extension", "extra.ts"],
			["-e", "extra.ts"],
			["--skill", "skill.md"],
			["--no-skills"],
			["-ns"],
			["--prompt-template", "prompt.md"],
			["--no-prompt-templates"],
			["-np"],
			["--theme", "fixture-theme.json"],
			["--use-theme", "dark"],
			["--no-themes"],
			["--no-context-files"],
			["-nc"],
			["--verbose"],
			["--tui-mode", "regular"],
			["--tools", "read"],
			["-t", "read"],
			["--exclude-tools", "bash"],
			["-xt", "bash"],
			["--no-tools"],
			["-nt"],
			["--no-builtin-tools"],
			["-nbt"],
			["--system-prompt", "test-system"],
			["--append-system-prompt", "test-append"],
			["--models", "fixture-model"],
			["--api-key", "sensitive-fixture-value"],
			["--offline"],
			["--session-dir", "flag-sessions"],
			["--route-fixture=sensitive-fixture-value"],
		].map((args) => ({ args, flag: args[0].split("=")[0] })),
	)("AC-105: interactive $flag stays plain and names only the option", async ({ args, flag }) => {
		const daemon = await watchDaemonContact();
		const shared = join(dir, ".pi-agent", "agent");
		const cwd = join(dir, "project");
		const extensionMarker = join(dir, "extension-started");
		const mcpMarker = join(dir, "mcp-started");
		seedModel(shared);
		put(join(shared, "settings.json"), '{"quietStartup":false,"theme":"dark","seenChangelogVersion":"1.9.0"}');
		put(join(cwd, "extra.ts"), "export default () => {};");
		put(join(cwd, "skill.md"), "---\nname: skill\ndescription: Fixture\n---\nFixture body.\n");
		put(join(cwd, "prompt.md"), "Fixture prompt.\n");
		put(
			join(cwd, "fixture-theme.json"),
			readFileSync(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url), "utf8"),
		);
		put(
			join(shared, "extensions", "route-fixture.ts"),
			`
import { writeFileSync } from "node:fs";
export default pi => {
	pi.registerFlag("route-fixture", { type: "string", description: "Route fixture" });
	pi.on("session_start", () => writeFileSync(${JSON.stringify(extensionMarker)}, String(pi.getFlag("route-fixture"))));
};`,
		);
		const noExtensions = flag === "--no-extensions" || flag === "-ne";
		const mcpEnabled = flag === "--offline";
		if (flag === "--no-mcp" || noExtensions || mcpEnabled) {
			put(
				join(shared, "mcp.json"),
				JSON.stringify({
					mcpServers: {
						fixture: {
							command: process.execPath,
							args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(mcpMarker)}, 'started')`],
						},
					},
				}),
			);
		}
		const result = launchInteractiveSteps(
			["--no-approve", "--model", "fixture-model", ...args],
			[[mcpEnabled ? "MCP servers need attention:" : "Pi can explain its own features", "/quit\r"]],
			daemon.env,
		);
		await daemon.expectUnused();
		expect(result.error, result.stdout).toBeUndefined();
		expect(result.status, result.stdout).toBe(0);
		expect(
			result.stdout.split(/\r?\n/).filter((line) => line.startsWith("Starting a plain session because of ")),
		).toEqual([`Starting a plain session because of ${flag}.`]);
		expect(existsSync(join(dir, ".pi-agent", "daemon"))).toBe(false);
		if (flag === "--no-mcp" || noExtensions || mcpEnabled) {
			expect(existsSync(mcpMarker)).toBe(mcpEnabled);
			expect(existsSync(extensionMarker)).toBe(!noExtensions);
		}
		if (flag === "--route-fixture") expect(readFileSync(extensionMarker, "utf8")).toBe("sensitive-fixture-value");
	});

	it.each([
		{ args: ["--mode"], diagnostic: "Error: --mode requires text, json, or rpc", status: 1 },
		{ args: ["--mode", "bogus"], diagnostic: 'Invalid mode "bogus".', status: 1 },
		{ args: ["--mode", "rpc", "@note.md"], diagnostic: "@file arguments are not supported in RPC mode", status: 1 },
		{ args: ["--model"], diagnostic: "Unknown option: --model", status: 1 },
		{ args: ["-z"], diagnostic: "Error: Unknown option: -z", status: 1 },
		{ args: ["--not-a-flag=ignored"], diagnostic: "Unknown option: --not-a-flag", status: 1 },
		{ args: ["--thinking", "wrong"], diagnostic: 'Warning: Invalid thinking level "wrong".', status: 0 },
	])("AC-105: preserves native diagnostics for $args", async ({ args, diagnostic, status }) => {
		const daemon = await watchDaemonContact();
		seedModel(join(dir, ".pi-agent", "agent"));
		const result = launchInteractiveSteps(
			["--no-approve", "--model", "fixture-model", ...args],
			status === 0 ? [["Pi can explain its own features", "/quit\r"]] : [],
			daemon.env,
		);
		await daemon.expectUnused();
		expect(result.status, result.error?.message ?? result.stdout).toBe(status);
		expect(result.stdout).toContain(diagnostic);
		expect(result.stdout).not.toContain("Starting a plain session because of");
		expect(existsSync(join(dir, ".pi-agent", "daemon"))).toBe(false);
	});

	it("AC-105: applies a trusted project sessionDir before planning hosted launch", async () => {
		const daemon = await watchDaemonContact();
		const cwd = join(dir, "project");
		const agent = join(dir, ".pi-agent", "agent");
		seedModel(agent);
		put(join(cwd, ".prime", "agent", "settings.json"), '{"sessionDir":"project-sessions"}');
		const source = SessionManager.create(cwd, join(cwd, "project-sessions"));
		source.appendMessage({ role: "user", content: "belongs to project-sessions", timestamp: 0 });
		const result = launchInteractiveSteps(
			["--continue", "--model", "fixture-model"],
			[
				["Trust project folder?", "\r"],
				["belongs to project-sessions", "/quit\r"],
			],
			daemon.env,
		);
		await daemon.expectUnused();
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(result.stdout).toContain("Starting a plain session because of project sessionDir.");
		expect(result.stdout.match(/Trust project folder\?/g)).toHaveLength(1);
		expect(new ProjectTrustStore(agent).get(cwd)).toBe(true);
		expect(existsSync(join(dir, ".pi-agent", "daemon"))).toBe(false);
	});

	it.each([
		["terminal", "flag"],
		["coding-agent terminal", "flag"],
		["rpc", "flag"],
		["rpc-entry", "flag"],
		["terminal", "project"],
		["rpc", "project"],
		["terminal", "default"],
		["terminal", "changed project environment"],
	] as const)("#471: %s input keeps startup locations (%s)", (input, layout) => {
		const cwd = join(realpathSync(dir), "project");
		const agent = join(dir, "agent");
		const output = join(dir, "input-location.json");
		const chosen = layout === "flag" ? join(cwd, "flag-sessions") : join(cwd, "trusted-sessions");
		seedModel(agent);
		if (layout === "project") {
			put(join(cwd, "project-config", "settings.json"), '{"sessionDir":"trusted-sessions"}');
		}
		const extension = join(dir, "input-location.ts");
		put(
			extension,
			`
import { writeFileSync } from "node:fs";
import { resolveLocations, resolveProjectLocation, SessionManager } from "@earendil-works/pi-coding-agent";
export default function (pi) {
	function record(ctx) {
		if (${layout === "changed project environment"}) process.env.PI_AGENT_PROJECT_DIR = "changed-config";
		const manager = SessionManager.create(ctx.cwd);
		manager.appendMessage({ role: "user", content: "location witness", timestamp: 0 });
		writeFileSync(${JSON.stringify(output)}, JSON.stringify({
			path: manager.getSessionFile(),
			startupDir: ctx.sessionManager.getSessionDir(),
			project: resolveProjectLocation(resolveLocations().project, ctx.cwd),
		}));
		ctx.ui.notify("Location recorded");
	}
	pi.registerShortcut("f8", { description: "Record location", handler: record });
	pi.registerCommand("record-location", { description: "Record location", handler: (_args, ctx) => record(ctx) });
}`,
		);
		const env = {
			PI_AGENT_CODING_AGENT_DIR: agent,
			PI_AGENT_PROJECT_DIR: layout === "default" ? undefined : "project-config",
			PI_OFFLINE: "1",
		};
		const args = ["--approve", "--model", "fixture-model", "-e", extension];
		if (layout === "flag") args.push("--session-dir", chosen);
		const codingAgentEntry = fileURLToPath(new URL("../../coding-agent/dist/bundle/cli.js", import.meta.url));
		const rpcEntry =
			input === "rpc-entry"
				? fileURLToPath(new URL("../../coding-agent/dist/bundle/rpc-entry.js", import.meta.url))
				: undefined;
		const result =
			input === "rpc" || rpcEntry
				? launch(
						input === "rpc" ? [...args, "--mode", "rpc"] : args,
						env,
						'{"id":"loc","type":"prompt","message":"/record-location"}\n',
						undefined,
						rpcEntry,
					)
				: launchInteractiveSteps(
						args,
						[
							["Press ctrl+o to show full startup help", "\x1b[19~"],
							["Location recorded", "/quit\r"],
						],
						env,
						input === "coding-agent terminal" ? codingAgentEntry : binEntry,
					);
		expect(result.status, result.error?.message ?? result.stderr).toBe(0);
		const receipt = JSON.parse(readFileSync(output, "utf8"));
		expect(readFileSync(receipt.path, "utf8")).toContain("location witness");
		if (layout === "flag" || layout === "project") expect(receipt.startupDir).toBe(chosen);
		expect(dirname(receipt.path)).toBe(receipt.startupDir);
		expect(receipt.project).toBe(join(cwd, layout === "default" ? ".prime/agent" : "project-config"));
	});

	it("#471: programmatic main does not change locations in a later SDK callback", () => {
		const agent = join(dir, "agent");
		const recorded = join(dir, "sdk-location.json");
		const cliSessions = join(dir, "cli-sessions");
		const entry = join(dir, "programmatic.mjs");
		seedModel(agent);
		const sdk = new URL("../../coding-agent/dist/index.js", import.meta.url);
		put(
			entry,
			`
import { AsyncResource } from "node:async_hooks";
import { writeFileSync } from "node:fs";
import { createAgentSession, getSessionDirOverride, main, SessionManager } from ${JSON.stringify(sdk.href)};
const sdkInput = new AsyncResource("SDK input");
const { session } = await createAgentSession({ sessionManager: SessionManager.inMemory() });
const unsubscribe = session.subscribe((event) => {
	if (event.type === "session_info_changed") {
		writeFileSync(${JSON.stringify(recorded)}, JSON.stringify({ outside: getSessionDirOverride() ?? null, inside }));
	}
});
let inside;
try {
	await main(["--print", "--model", "fixture-model", "--session-dir", ${JSON.stringify(cliSessions)}], {
		extensionFactories: [pi => pi.on("session_start", () => {
			inside = getSessionDirOverride();
			sdkInput.runInAsyncScope(() => session.setSessionName("later SDK callback"));
		})],
	});
} finally {
	unsubscribe();
	session.dispose();
	sdkInput.emitDestroy();
}
`,
		);
		const result = launch([], { PI_AGENT_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" }, "", undefined, entry);
		expect(result.status, result.error?.message ?? result.stderr).toBe(0);
		expect(JSON.parse(readFileSync(recorded, "utf8"))).toEqual({ outside: null, inside: cliSessions });
	});

	it.each(["path", "alias", "id", "--session-id", "--continue", "picker"])(
		"AC-2: packaged plain CLI refuses a worker's transcript selected by %s",
		(selector) => {
			const { path, id, sessionDir } = writerFixture();
			const env = writerEnv(sessionDir);
			startDaemon(env);
			successful(["daemon", "create", "--session", path, "--model", "fixture-model"], env);
			const before = readFileSync(path, "utf8");
			const owner = join(`${path}.lock`, "owner.json");
			const beforeOwner = readFileSync(owner, "utf8");
			const alias = join(dir, "alias.jsonl");
			symlinkSync(path, alias);
			const args = ["--model", "fixture-model"];
			const result =
				selector === "picker"
					? launchInteractive([...args, "--resume"], "writer-fixture", "\r", env)
					: launch(
							[
								...args,
								"--mode",
								"rpc",
								...(selector === "--continue"
									? [selector]
									: selector === "--session-id"
										? [selector, id]
										: ["--session", selector === "alias" ? alias : selector === "id" ? id : path]),
							],
							env,
						);
			expect(result.status, result.error?.message ?? result.stderr).toBe(1);
			expect(result.stdout + result.stderr).toContain("session_already_active");
			expect(readFileSync(path, "utf8")).toBe(before);
			expect(readFileSync(owner, "utf8")).toBe(beforeOwner);
		},
	);

	it.each(["delete", "open", "import", "switch"] as const)("AC-2: %s refuses a held session", (operation) => {
		const { path, sessionDir } = writerFixture();
		const env = writerEnv(sessionDir);
		// Exercise the real unlink fallback without sending the synthetic transcript to the desktop trash.
		const bin = join(dir, "bin");
		put(join(bin, "trash"), "#!/bin/sh\nexit 1\n");
		chmodSync(join(bin, "trash"), 0o700);
		startDaemon(env);
		successful(["daemon", "create", "--session", path, "--model", "fixture-model"], env);
		const before = readFileSync(path, "utf8");
		const steps: [string, string][] =
			operation === "switch"
				? [["Press ctrl+o to show full startup help", "/try-switch\r"]]
				: operation === "import"
					? [
							["Press ctrl+o to show full startup help", `/import ${path}\r`],
							["Import session", "\r"],
						]
					: [
							["Press ctrl+o to show full startup help", "/resume\r"],
							["writer-fixture", operation === "delete" ? "\x04" : "\r"],
						];
		const extensions: string[] = [];
		if (operation === "delete") {
			extensions.push("--no-mcp"); // Exercise the plain picker's lease refusal, not the hosted picker.
			steps.push(["Delete session?", "\r"], ["session_already_active|Session deleted", ""]);
		} else {
			const extension = join(dir, "follow-up.ts");
			extensions.push("-e", extension);
			put(
				extension,
				`
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
export default pi => {
	const faux = fauxProvider({ provider: "follow-up", models: [{ id: "echo" }] });
	faux.setResponses([fauxAssistantMessage("follow-up answer")]);
	pi.registerProvider(faux.provider);
	pi.on("session_before_switch", (_event, ctx) => ctx.ui.setEditorText("follow-up prompt"));
	pi.registerCommand("try-switch", { description: "Fixture switch", handler: async (_args, ctx) => {
		const currentFile = ctx.sessionManager.getSessionFile();
		const result = await ctx.switchSession(${JSON.stringify(path)});
		if (result.cancelled && currentFile === ctx.sessionManager.getSessionFile()) ctx.ui.notify("Switch cancelled");
	}});
};`,
			);
			steps.push(
				[operation === "switch" ? "Switch cancelled" : "session_already_active", "\r"],
				["follow-up answer", "/quit\r"],
			);
		}
		const model = operation === "delete" ? "fixture-model" : "follow-up/echo";
		const result = launchInteractiveSteps(["--no-approve", "--model", model, ...extensions], steps, {
			...env,
			PATH: `${bin}${delimiter}${process.env.PATH}`,
		});
		expect(result.error, result.stderr).toBeUndefined();
		if (operation !== "delete") {
			expect(result.status, result.stdout).toBe(0);
			expect(result.stdout).toContain("follow-up answer");
			const current = readdirSync(sessionDir).filter(
				(name) => name.endsWith(".jsonl") && join(sessionDir, name) !== path,
			);
			expect(current).toHaveLength(1);
			expect(SessionManager.open(join(sessionDir, current[0])).getEntries()).toContainEqual(
				expect.objectContaining({
					type: "message",
					message: expect.objectContaining({
						role: "user",
						content: [{ type: "text", text: "follow-up prompt" }],
					}),
				}),
			);
		}
		expect(result.stdout).toContain("session_already_active");
		expect(readFileSync(path, "utf8")).toBe(before);

		// After the worker releases this same transcript, the real picker and normal append work.
		if (operation === "open") {
			const [host] = JSON.parse(successful(["daemon", "list"], env)).sessions;
			successful(["daemon", "kill", host.activeSessionId], env);
			const appended = launchInteractiveSteps(
				["--no-approve", "--model", "fixture-model", "--no-mcp"],
				[
					["Press ctrl+o to show full startup help", "/resume\r"],
					["writer-fixture", "writer-fixture\r"],
					["Resumed session", "/name witness-append\r"],
					["Session name set: witness-append", "/quit\r"],
				],
				env,
			);
			expect(appended.status, appended.error?.message ?? appended.stderr).toBe(0);
			const history = readFileSync(path, "utf8");
			expect(history.startsWith(before)).toBe(true);
			expect(
				history
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
					.filter((entry) => entry.name === "witness-append"),
			).toHaveLength(1);
			expect(existsSync(`${path}.lock`)).toBe(false);
		}
	});

	it("AC-2: extension fork refusal keeps the current session and draft", () => {
		const { path, sessionDir, leaf } = writerFixture();
		const env = writerEnv(sessionDir);
		startDaemon(env);
		const extension = join(dir, "try-fork.ts");
		const heldSnapshot = join(dir, "held-before-fork.jsonl");
		put(
			extension,
			`
import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
export default pi => pi.registerCommand("try-fork", { description: "Fixture fork", handler: async (_args, ctx) => {
	execFileSync(process.execPath, [${JSON.stringify(binEntry)}, "daemon", "create", "--session", ${JSON.stringify(path)}, "--model", "fixture-model"]);
	copyFileSync(${JSON.stringify(path)}, ${JSON.stringify(heldSnapshot)});
	ctx.ui.setEditorText("fork draft");
	const result = await ctx.fork(${JSON.stringify(leaf)}, { position: "at" });
	if (result.cancelled && ctx.ui.getEditorText() === "fork draft" && ctx.sessionManager.getSessionFile() === ${JSON.stringify(path)}) {
		ctx.ui.setEditorText("");
		ctx.ui.notify("Fork cancelled with draft intact");
	}
}});`,
		);
		const result = launchInteractiveSteps(
			["--no-approve", "--model", "fixture-model", "--session", path, "-e", extension],
			[
				["Press ctrl+o to show full startup help", "/try-fork\r"],
				["Fork cancelled with draft intact", "/quit\r"],
			],
			env,
		);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(result.stdout).toContain("session_already_active");
		expect(readFileSync(path, "utf8")).toBe(readFileSync(heldSnapshot, "utf8"));
	});

	it("AC-2: a lease refusal after new-session teardown remains fatal", () => {
		const { path, sessionDir } = writerFixture();
		const env = writerEnv(sessionDir);
		startDaemon(env);
		successful(["daemon", "create", "--session", path, "--model", "fixture-model"], env);
		const before = readFileSync(path, "utf8");
		const extension = join(dir, "try-new.ts");
		put(
			extension,
			`
export default pi => pi.registerCommand("try-new", { description: "Fixture new session", handler: async (_args, ctx) => {
	await ctx.newSession({ setup: async session => session.setSessionFile(${JSON.stringify(path)}) });
}});`,
		);
		const result = launchInteractiveSteps(
			["--no-approve", "--model", "fixture-model", "-e", extension],
			[["Press ctrl+o to show full startup help", "/try-new\r"]],
			env,
		);
		expect(result.status, result.error?.message ?? result.stdout).toBe(1);
		expect(result.stdout).toContain("Failed to create session: session_already_active");
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	it("AC-2: /resume reports a held-session rename refusal and stays usable", () => {
		const { path, sessionDir } = writerFixture();
		const env = writerEnv(sessionDir);
		startDaemon(env);
		successful(["daemon", "create", "--session", path, "--model", "fixture-model"], env);
		const before = readFileSync(path, "utf8");
		const result = launchInteractiveSteps(
			["--no-approve", "--model", "fixture-model", "--no-mcp"],
			[
				["Press ctrl+o to show full startup help", "/resume\r"],
				// Rename is ignored until the list has loaded.
				["◉ Current Folder", "\x12"],
				["Rename Session", "refused-rename\r"],
				["Failed to rename", "\x1b"],
				["Press ctrl+o to show full startup help", "/quit\r"],
			],
			env,
		);
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(result.status, result.error?.message ?? result.stdout).toBe(0);
		expect(result.stdout).toContain("Failed to rename");
		expect(result.stdout).toContain("session_already_active");
	});

	it.each(["name", "thinking", "set model thinking", "clear model thinking", "label", "extension bash"] as const)(
		"AC-2: plain %s reports a write refusal after a worker opens the session",
		(operation) => {
			const { path, sessionDir } = writerFixture();
			SessionManager.open(path).appendThinkingLevelChange("low");
			const env = writerEnv(sessionDir);
			const modelsPath = join(env.PI_AGENT_CODING_AGENT_DIR, "models.json");
			const models = JSON.parse(readFileSync(modelsPath, "utf8"));
			models.providers.fixture.models[0].reasoning = true;
			put(modelsPath, JSON.stringify(models));
			if (operation === "clear model thinking") {
				put(
					join(env.PI_AGENT_CODING_AGENT_DIR, "settings.json"),
					'{"agentMessageTransport":"native","defaultThinkingLevel":"high","modelThinkingLevels":{"fixture/fixture-model":"low"}}',
				);
			}
			startDaemon(env);
			const before = readFileSync(path, "utf8");
			const extension = join(dir, "plain-writer.ts");
			put(
				extension,
				`
import { execFileSync } from "node:child_process";
export default function (pi) {
	pi.registerCommand("hold-here", { description: "Start fixture worker", handler: (_args, ctx) => {
		execFileSync(process.execPath, [${JSON.stringify(binEntry)}, "daemon", "create", "--session", ${JSON.stringify(path)}, "--model", "fixture-model"]);
		ctx.ui.notify("Fixture worker owns session");
	}});
	pi.on("user_bash", () => ({ result: { output: "fixture shell output", exitCode: 0, cancelled: false, truncated: false } }));
}`,
			);
			const steps: [string, string][] = [["Press ctrl+o to show full startup help", "/hold-here\r"]];
			if (operation === "label") {
				steps.push(
					["Fixture worker owns session", "/tree\r"],
					["Session Tree", "L"],
					["Label (empty to remove)", "refused-label\r"],
					["session_already_active", "\x1b"],
					["Press ctrl+o to show full startup help", "/quit\r"],
				);
			} else if (operation === "set model thinking" || operation === "clear model thinking") {
				steps.push(
					["Fixture worker owns session", "/settings\r"],
					["Type to search", "default thinking level per model\r"],
					["Select a model to configure", "\r"],
					[
						"Select default thinking level for this model",
						operation === "clear model thinking" ? "\x1b[6~\r" : "\r",
					],
					["session_already_active", "\x1b"],
					["Type to search", "\x1b"],
					["Press ctrl+o to show full startup help", "/quit\r"],
				);
			} else {
				steps.push([
					"Fixture worker owns session",
					operation === "name" ? "/name refused-name\r" : operation === "thinking" ? "\x1b[Z" : "!fixture-shell\r",
				]);
				if (operation === "thinking") steps.push(["session_already_active", "refused-prompt\r"]);
				steps.push(["session_already_active", "/quit\r"]);
			}
			const result = launchInteractiveSteps(
				["--no-approve", "--model", "fixture-model", "--thinking", "low", "--session", path, "-e", extension],
				steps,
				env,
			);
			expect(readFileSync(path, "utf8")).toBe(before);
			expect(result.status, result.error?.message ?? result.stdout).toBe(0);
			expect(result.stdout).toContain("session_already_active");
		},
	);

	it("AC-2: RPC stdin reports rename and prompt refusals after a worker takes the session", async () => {
		const { cwd, path, sessionDir } = writerFixture();
		SessionManager.open(path).appendThinkingLevelChange("low");
		const env = writerEnv(sessionDir);
		const modelsPath = join(env.PI_AGENT_CODING_AGENT_DIR, "models.json");
		const models = JSON.parse(readFileSync(modelsPath, "utf8"));
		models.providers.fixture.models[0].reasoning = true;
		put(modelsPath, JSON.stringify(models));
		startDaemon(env);
		const child = spawn(
			process.execPath,
			[binEntry, "--mode", "rpc", "--model", "fixture-model", "--thinking", "low", "--session", path],
			{
				cwd,
				env: { PATH: process.env.PATH, USER: process.env.USER, TMPDIR: dir, HOME: dir, ...env },
				stdio: ["pipe", "pipe", "inherit"],
				timeout: LAUNCH_HANG_GUARD_MS,
			},
		);
		const exited = once(child, "close");
		const input = createInterface({ input: child.stdout });
		const lines = input[Symbol.asyncIterator]();
		async function request(command: { type: string; name?: string; level?: "medium"; message?: string }) {
			child.stdin.write(`${JSON.stringify({ ...command, id: command.type })}\n`);
			for (;;) {
				const line = await lines.next();
				if (line.done) throw new Error(`RPC exited without ${command.type} result`);
				const result = JSON.parse(line.value);
				if (result.id === command.type) return result;
			}
		}
		try {
			expect(await request({ type: "get_state" })).toMatchObject({ success: true, data: { sessionFile: path } });
			successful(["daemon", "create", "--session", path, "--model", "fixture-model"], env);
			const before = readFileSync(path, "utf8");
			for (const command of [
				{ type: "set_session_name", name: "refused-rpc" },
				{ type: "set_thinking_level", level: "medium" },
				{ type: "prompt", message: "refused prompt" },
			] as const) {
				expect(await request(command)).toMatchObject({
					success: false,
					error: expect.stringContaining("session_already_active"),
				});
			}
			expect(await request({ type: "get_state" })).toMatchObject({ success: true, data: { isStreaming: false } });
			expect(await request({ type: "abort" })).toMatchObject({ success: true });
			expect(readFileSync(path, "utf8")).toBe(before);
		} finally {
			child.stdin.end();
			await exited;
			input.close();
		}
	});

	it.each(["unset", "legacy"])("AC-21/22: uses the product socket and real worker with %s overrides", (mode) => {
		const shared = join(dir, ".pi-agent", "agent");
		const product = join(dir, ".pi-agent");
		const oldSocket = join(shared, "daemon", "sdk-v1.sock");
		const oldCommand = join(dir, "bin", "prime-agent");
		put(oldCommand, "#!/bin/sh\nprintf 'other build marker\\n'\n");
		chmodSync(oldCommand, 0o700);
		put(oldSocket, "other route marker");
		put(join(shared, "oauth.json"), '{"openai-codex":{"access":"legacy-shape"}}');
		put(join(shared, "settings.json"), '{"agentMessageTransport":"native"}');
		seedModel(shared);
		const decoy = join(dir, "refused-sessions");
		const project = join(dir, "project", ".prime", "agent");
		seedProject(project, decoy);
		const before = snapshot(shared);
		const projectBefore = snapshot(project);
		const env =
			mode === "legacy"
				? {
						PRIME_AGENT_CODING_AGENT_DIR: join(dir, "old-agent"),
						PRIME_AGENT_HOME: join(dir, "old-home"),
						RLM_MAX_DEPTH: "foreign-depth",
					}
				: {};
		expect(successful(["--version"], env).trim()).toBe(buildVersion);
		expect(successful(["--help"], env)).toContain("pi-agent");
		expect(commands(env)).not.toContain("project-extension");
		assertPreserved(shared, before, ["auth.json", "models-store.json"]);
		startDaemon(env);
		const descriptor = JSON.parse(
			successful(["daemon", "create", "--model", "fixture-model", "--name", "marked"], env),
		);
		const status = JSON.parse(successful(["daemon", "status"], env));
		expect(status).toMatchObject({
			agentMessageTransport: "native",
			sessions: [{ name: "marked", state: "running", workerPid: expect.any(Number) }],
		});
		// Observe the worker-owned transcript and the supervisor-owned roster after the create acknowledgment.
		expect(descriptor.sessionPath).toContain(`${join(product, "sessions")}/`);
		expect(readFileSync(descriptor.sessionPath, "utf8")).toContain("marked");
		expect(statSync(join(product, "daemon", "sdk-v1.sock")).isSocket()).toBe(true);
		expect(JSON.parse(readFileSync(join(product, "daemon", "roster.json"), "utf8"))).toMatchObject([
			{ name: "marked", sessionPath: descriptor.sessionPath },
		]);
		assertPreserved(shared, before, ["auth.json", "models-store.json"]);
		expect(readFileSync(oldSocket, "utf8")).toBe("other route marker");
		expect(execFileSync(oldCommand, ["--version"], { encoding: "utf8" }).trim()).toBe("other build marker");
		expect(existsSync(join(dir, "old-home"))).toBe(false);
		expect(existsSync(decoy)).toBe(false);
		assertPreserved(project, projectBefore);
	});

	it.each(["flag wins", "product home", "session folder"])(
		"AC-22: independently routes shared and private state via %s",
		(mode) => {
			const product = mode === "product home" ? join(dir, "selected-product") : join(dir, ".pi-agent");
			const shared = mode === "flag wins" ? join(dir, "selected-agent") : join(product, "agent");
			const decoy = join(dir, "env-agent");
			const env: NodeJS.ProcessEnv = {};
			const options: string[] = [];
			if (mode === "flag wins") {
				env.PI_AGENT_CODING_AGENT_DIR = decoy;
				options.push("--agent-dir", shared);
			}
			if (mode === "product home") env.PI_AGENT_HOME = product;
			if (mode === "session folder") env.PI_AGENT_CODING_AGENT_SESSION_DIR = join(dir, "selected-sessions");
			put(join(shared, "settings.json"), '{"agentMessageTransport":"native"}');
			seedModel(shared);
			extensionAt(join(shared, "extensions"), "global-extension");
			expect(commands(env, options)).toContain("global-extension");
			startDaemon(env, options);
			const opened = JSON.parse(successful([...options, "daemon", "create", "--model", "fixture-model"], env));
			expect(opened.sessionPath).toContain(`${env.PI_AGENT_CODING_AGENT_SESSION_DIR ?? join(product, "sessions")}/`);
			expect(statSync(join(product, "daemon", "sdk-v1.sock")).isSocket()).toBe(true);
			expect(existsSync(decoy)).toBe(false);
			expect(existsSync(join(shared, "daemon"))).toBe(false);
		},
	);

	it("routes start, list, status and stop to the daemon selected by socket, never to another", async () => {
		const shared = join(dir, ".pi-agent", "agent");
		const observed = join(dir, "worker-socket");
		const requests: (string | undefined)[] = [];
		const port = await listen(
			http.createServer((req, res) => {
				requests.push(req.url);
				req.resume();
				res.setHeader("content-type", "text/event-stream");
				const reply = {
					choices: [
						{ index: 0, delta: { content: "reply after the other daemon stopped" }, finish_reason: "stop" },
					],
				};
				res.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`);
			}),
		);
		seedModel(shared, `http://127.0.0.1:${port}/v1`);
		put(
			join(shared, "extensions", "observe.js"),
			`import { writeFileSync } from "node:fs";
export default function () { writeFileSync(${JSON.stringify(observed)}, String(process.env.PI_AGENT_DAEMON_SOCKET)); }`,
		);
		const fallback = join(dir, ".pi-agent", "daemon", "sdk-v1.sock");
		const socket = join(dir, "b", "b.sock");
		const env = { PI_AGENT_DAEMON_SOCKET: socket };
		const unknown = join(dir, "c", "c.sock");
		const list = (args: string[] = [], extra?: NodeJS.ProcessEnv) =>
			JSON.parse(successful(["daemon", "list", ...args], extra));
		const names = (reply: { sessions: { name?: string }[] }) => reply.sessions.map((session) => session.name);
		startDaemon({});
		successful(["daemon", "start", "--socket", "../b/b.sock"]);
		cleanups.push(async () => {
			launch(["daemon", "stop"], env);
		});
		const first = JSON.parse(successful(["daemon", "create", "--model", "fixture-model", "--name", "first"]));
		expect(readFileSync(observed, "utf8")).toBe("undefined");
		const second = JSON.parse(
			successful(["daemon", "create", `--socket=${socket}`, "--model", "fixture-model", "--name", "second"]),
		);
		// The selected daemon passes the absolute path to workers, even when started with a relative flag.
		expect(readFileSync(observed, "utf8")).toBe(socket);

		expect(list()).toMatchObject({ name: "default", socket: fallback });
		expect(names(list())).toEqual(["first"]);
		expect(list([], env)).toMatchObject({ name: "b", socket });
		expect(names(list([], env))).toEqual(["second"]);
		// The flag beats the environment variable.
		expect(list(["--socket", fallback], env)).toMatchObject({ name: "default", socket: fallback });
		expect(JSON.parse(successful(["daemon", "status", "--socket", socket]))).toMatchObject({ name: "b", socket });

		const roster = join(dir, ".pi-agent", "daemon", "roster.json");
		const before = readFileSync(roster, "utf8");
		for (const args of [["list"], ["stop"], ["create", "--model", "fixture-model"]]) {
			const result = launch(["daemon", ...args, "--socket", unknown]);
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain(`ENOENT ${unknown}`);
		}
		expect(JSON.parse(successful(["daemon", "status", "--socket", unknown]))).toEqual({ stopped: true });
		const incomplete = launch(["daemon", "stop", "--socket"]);
		expect(incomplete.status, incomplete.stderr).toBe(1);
		expect(incomplete.stderr).toContain("Usage: pi-agent daemon");
		// Text after -- is a prompt, not a selector: the default daemon answers for the missing session.
		const literal = launch(["daemon", "prompt", "missing", "--", "--socket", unknown]);
		expect(literal.stderr).toContain("command_not_dispatched");
		expect(readFileSync(roster, "utf8")).toBe(before);
		expect(existsSync(join(dir, "c"))).toBe(false);

		successful(["daemon", "stop", "--socket", socket]);
		expect(existsSync(socket)).toBe(false);
		expect(names(list())).toEqual(["first"]);
		const stoppedTranscript = readFileSync(second.sessionPath, "utf8");
		const runDaemon = promisify(execFile);
		const options = {
			cwd: join(dir, "project"),
			env: { PATH: process.env.PATH, USER: process.env.USER, TMPDIR: process.env.TMPDIR, HOME: dir },
			timeout: LAUNCH_HANG_GUARD_MS,
		};
		const prompt = await runDaemon(
			process.execPath,
			[binEntry, "daemon", "prompt", first.activeSessionId, "still here"],
			options,
		);
		expect(JSON.parse(prompt.stdout)).toEqual({ disposition: "started" });
		const reply = await runDaemon(process.execPath, [binEntry, "daemon", "wait", first.activeSessionId], options);
		expect(JSON.parse(reply.stdout)).toEqual({ text: "reply after the other daemon stopped" });
		expect(requests).toEqual(["/v1/chat/completions"]);
		expect(existsSync(socket)).toBe(false);
		expect(readFileSync(second.sessionPath, "utf8")).toBe(stoppedTranscript);
		successful(["daemon", "start"], env);
		expect(names(list([], env))).toEqual(["second"]);
		successful(["daemon", "stop"]);
		expect(existsSync(fallback)).toBe(false);
		expect(names(list([], env))).toEqual(["second"]);
		successful(["daemon", "start"]);
		expect(names(list())).toEqual(["first"]);
	});

	it("answers usage, not another daemon, for a mistyped or colliding socket selector", () => {
		const other = join(dir, "c", "c.sock");
		startDaemon({});
		for (const args of [
			["create", "--socket", "--model", "fixture-model"],
			["create", "--name", "--socket", other],
			["stop", "--name", "--socket", other],
			["stop", "--model", `--socket=${other}`],
			["stop", "--socket", ""],
			["stop", "--socket", "-x"],
			["start", other],
			["status", "--sock", other],
			["list", other],
			["stop", "--sock", other],
			["stop", other],
			["stop", "--", "--socket", other],
		]) {
			const result = launch(["daemon", ...args]);
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr, args.join(" ")).toContain("Usage: pi-agent daemon");
		}
		// An attached value may start with a dash.
		expect(launch(["daemon", "list", "--socket=-x"]).stderr).toContain("ENOENT");
		expect(JSON.parse(successful(["daemon", "list"]))).toMatchObject({ sessions: [] });
	});

	it("a supervisor that lost its lease exits without removing its successor's socket", async () => {
		const socket = join(dir, ".pi-agent", "daemon", "sdk-v1.sock");
		put(join(dir, ".pi-agent", "agent", "settings.json"), '{"agentMessageTransport":"native"}');
		const supervisor = async () => {
			const child = fork(new URL("../dist/daemon/supervisor.js", import.meta.url), [], {
				env: { PATH: process.env.PATH, USER: process.env.USER, TMPDIR: process.env.TMPDIR, HOME: dir },
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				execArgv: [],
			});
			const exited = once(child, "exit");
			cleanups.push(async () => {
				child.kill("SIGKILL");
				await exited;
			});
			const [message] = await Promise.race([
				once(child, "message"),
				exited.then(([code]) => {
					throw new Error(`Supervisor exited before ready: ${code}`);
				}),
			]);
			expect(message).toMatchObject({ ready: true });
			return { child, exited };
		};
		const stale = await supervisor();
		// An operator removes the lock and the socket, then starts a successor.
		rmSync(`${socket}.lock`, { recursive: true });
		rmSync(socket);
		const successor = await supervisor();
		const inode = statSync(socket).ino;
		stale.child.kill("SIGTERM");
		expect(await stale.exited).toEqual([0, null]);
		expect(statSync(socket).ino).toBe(inode);
		expect(JSON.parse(successful(["daemon", "list"]))).toMatchObject({ pid: successor.child.pid });
		successful(["daemon", "stop"]);
		expect(await successor.exited).toEqual([0, null]);
		expect(existsSync(socket)).toBe(false);
	});

	it("AC-22: --continue in a shared session directory stays in the current project", () => {
		const cwd = join(dir, "project");
		const other = join(dir, "other-project");
		const sessions = join(dir, "flat-sessions");
		const env = { PI_AGENT_CODING_AGENT_SESSION_DIR: sessions };
		seedModel(join(dir, ".pi-agent", "agent"));
		for (const folder of [cwd, other]) mkdirSync(folder);
		const own = SessionManager.create(cwd, sessions);
		own.appendMessage({ role: "user", content: "own-project", timestamp: 0 });
		const foreign = SessionManager.create(other, sessions);
		foreign.appendMessage({ role: "user", content: "other-project", timestamp: 0 });
		utimesSync(own.getSessionFile()!, 1, 1);
		utimesSync(foreign.getSessionFile()!, 2, 2);
		expect(rpcData("get_state", ["--continue"], env)).toMatchObject({ sessionFile: own.getSessionFile() });
	});

	it("AC-22: reports an ignored shared sessionDir once and selects the private directory", () => {
		const shared = join(dir, ".pi-agent", "agent");
		const ignored = join(dir, "ignored");
		put(join(shared, "settings.json"), JSON.stringify({ sessionDir: ignored }));
		seedModel(shared);
		const result = launch(["--mode", "rpc", "--model", "fixture-model"], {}, '{"type":"get_state"}\n');
		expect(result.status, result.stderr).toBe(0);
		const state = result.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.find((event) => event.command === "get_state");
		expect(state).toMatchObject({
			success: true,
			data: { sessionFile: expect.stringContaining(join(dir, ".pi-agent", "sessions")) },
		});
		const notices = result.stderr.split("\n").filter((line) => line.includes("Ignoring sessionDir"));
		expect(notices).toHaveLength(1);
		for (const option of ["--session-dir", "PI_AGENT_CODING_AGENT_SESSION_DIR", "PI_AGENT_SETTINGS_FILE"]) {
			expect(notices[0]).toContain(option);
		}
		expect(existsSync(ignored)).toBe(false);
	});

	it("AC-22: refuses an empty --session-dir instead of using the environment directory", () => {
		const fallback = join(dir, "fallback");
		const result = launch(["--session-dir", "", "--version"], { PI_AGENT_CODING_AGENT_SESSION_DIR: fallback });
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr).toContain("--session-dir must name a directory");
		expect(existsSync(fallback)).toBe(false);
	});

	it("AC-22: the coding-agent entry reports a LocationError without a stack", () => {
		const manifest = new URL("../../coding-agent/package.json", import.meta.url);
		const pkg = JSON.parse(readFileSync(manifest, "utf8"));
		const entry = fileURLToPath(new URL(pkg.bin.pi, manifest));
		const result = launch(["--version"], { PI_AGENT_MODELS_FILE: join(dir, "missing.json") }, "", undefined, entry);
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr.trim()).toMatch(/^PI_AGENT_MODELS_FILE must name an accessible input file:[^\r\n]+$/);
	});

	it("prints the daemon connection error on one line", () => {
		const result = launch(["daemon", "list"]);
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr.trim()).toMatch(/^Error: connect ENOENT [^\r\n]*sdk-v1\.sock$/);
	});

	it("AC-22: a session directory flag wins even when the environment directory is invalid", () => {
		const shared = join(dir, ".pi-agent", "agent");
		const wrong = join(dir, "not-a-directory");
		const selected = join(dir, "cli-sessions");
		put(wrong, "marker");
		seedModel(shared);
		expect(
			rpcData("get_state", ["--session-dir", selected], { PI_AGENT_CODING_AGENT_SESSION_DIR: wrong }),
		).toMatchObject({
			sessionFile: expect.stringContaining(`${selected}/`),
		});
		expect(readFileSync(wrong, "utf8")).toBe("marker");
	});

	it.each([true, false, "blank"] as const)(
		"AC-22: only direct startup considers project settings before AC-9 (%s)",
		(mode) => {
			const cwd = join(dir, "project");
			const shared = join(dir, ".pi-agent", "agent");
			const target = join(cwd, "local-sessions");
			const product = join(dir, ".pi-agent", "sessions");
			seedModel(shared);
			put(
				join(cwd, ".prime", "agent", "settings.json"),
				JSON.stringify({ sessionDir: mode === "blank" ? " " : "./local-sessions" }),
			);
			new ProjectTrustStore(shared).set(cwd, mode !== false);
			const expected = mode === true ? target : product;
			expect(rpcData("get_state", [])).toMatchObject({ sessionFile: expect.stringContaining(`${expected}/`) });
			// Launch outside the session cwd; relative settings must still resolve from the session cwd.
			startDaemon({}, [], join(dir, "daemon-launch"));
			const opened = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"]));
			expect(opened.sessionPath).toContain(`${product}/`);
			const restarted = JSON.parse(successful(["daemon", "restart", opened.activeSessionId]));
			expect(restarted.sessionPath).toBe(opened.sessionPath);
			expect(existsSync(target)).toBe(false);
		},
	);

	it("AC-22: the final native refusal defeats a saved approval before a fork writes", () => {
		const cwd = join(dir, "project");
		const shared = join(dir, ".pi-agent", "agent");
		const target = join(cwd, "project-transcripts");
		seedModel(shared);
		put(join(cwd, ".prime", "agent", "settings.json"), JSON.stringify({ sessionDir: target }));
		new ProjectTrustStore(shared).set(cwd, true);
		const visits = join(dir, "trust-visits");
		put(
			join(shared, "extensions", "project-trust.ts"),
			`
import { appendFileSync } from "node:fs";
export default (pi) => pi.on("project_trust", () => {
	appendFileSync(${JSON.stringify(visits)}, "decision\\n");
	return { trusted: "no", remember: true };
});`,
		);
		const original = SessionManager.create(cwd, join(dir, "source"));
		original.appendMessage({ role: "user", content: "fork fixture", timestamp: 0 });
		const selected = rpcData("get_state", ["--fork", original.getSessionFile()!]);
		expect(selected.sessionFile).toContain(`${join(dir, ".pi-agent", "sessions")}/`);
		expect(existsSync(selected.sessionFile)).toBe(true);
		expect(existsSync(target)).toBe(false);
		expect(readFileSync(visits, "utf8")).toBe("decision\n");
		expect(new ProjectTrustStore(shared).get(cwd)).toBe(false);
	});

	it("AC-22: rejects an absent session without saving early trust, then shares startup extension events on open", () => {
		const cwd = join(dir, "project");
		const shared = join(dir, ".pi-agent", "agent");
		const project = join(cwd, ".prime", "agent");
		const target = join(cwd, "project-sessions");
		const trustPath = join(shared, "trust.json");
		const decisions = join(dir, "trust-decisions");
		const receipt = join(dir, "event-receipt");
		seedModel(shared);
		put(join(project, "settings.json"), JSON.stringify({ sessionDir: target }));
		new ProjectTrustStore(shared).set(cwd, false);
		const trustBefore = readFileSync(trustPath);
		put(
			join(shared, "extensions", "trust.ts"),
			`
import { appendFileSync } from "node:fs";
export default (pi) => {
	pi.on("project_trust", () => {
		appendFileSync(${JSON.stringify(decisions)}, "decision\\n");
		return { trusted: "yes", remember: true };
	});
	pi.events.on("rebrand:ready", (data) => appendFileSync(${JSON.stringify(receipt)}, data));
};`,
		);
		put(
			join(project, "extensions", "publish.ts"),
			`
export default (pi) => pi.on("session_start", () => pi.events.emit("rebrand:ready", "project ready"));`,
		);
		const absent = launch(["--mode", "rpc", "--session", "does-not-exist"]);
		expect(absent.status, absent.stderr).toBe(1);
		expect(absent.stderr).toContain("No session found matching");
		expect(readFileSync(decisions, "utf8")).toBe("decision\n");
		expect(readFileSync(trustPath)).toEqual(trustBefore);
		expect(existsSync(target)).toBe(false);
		expect(existsSync(receipt)).toBe(false);

		const invalidModel = launch(["--mode", "rpc", "--model", "missing-model"]);
		expect(invalidModel.status, invalidModel.stderr).toBe(1);
		expect(invalidModel.stderr).toContain("missing-model");
		expect(readFileSync(trustPath)).toEqual(trustBefore);
		expect(existsSync(receipt)).toBe(false);

		const other = join(dir, "other-project");
		mkdirSync(other);
		const source = SessionManager.create(other, join(dir, "source"));
		source.appendMessage({ role: "user", content: "existing history", timestamp: 0 });
		expect(rpcData("get_state", ["--session", source.getSessionFile()!]).sessionFile).toBe(source.getSessionFile());
		expect(readFileSync(trustPath)).toEqual(trustBefore);
		expect(existsSync(receipt)).toBe(false);

		expect(rpcData("get_state", []).sessionFile).toContain(`${target}/`);
		expect(readFileSync(receipt, "utf8")).toBe("project ready");
		expect(readFileSync(decisions, "utf8")).toBe("decision\n".repeat(4));
		expect(new ProjectTrustStore(shared).get(cwd)).toBe(true);
	});

	it("AC-22: opening a transcript through a project alias keeps the startup trust decision", () => {
		const cwd = join(dir, "project");
		const alias = join(dir, "project-alias");
		const shared = join(dir, ".pi-agent", "agent");
		const receipts = join(dir, "trust-decisions");
		seedModel(shared);
		mkdirSync(cwd);
		symlinkSync(cwd, alias, "dir");
		put(join(cwd, ".prime", "agent", "settings.json"), '{"sessionDir":"project-sessions"}');
		put(
			join(shared, "extensions", "trust.ts"),
			`
import { appendFileSync } from "node:fs";
export default (pi) => pi.on("project_trust", ({ cwd }) => {
	appendFileSync(${JSON.stringify(receipts)}, cwd + "\\n");
	return { trusted: "yes", remember: true };
});`,
		);
		const source = SessionManager.create(alias, join(dir, "source"));
		source.appendMessage({ role: "user", content: "existing history", timestamp: 0 });
		expect(rpcData("get_state", ["--session", source.getSessionFile()!]).sessionFile).toBe(source.getSessionFile());
		expect(
			readFileSync(receipts, "utf8")
				.trim()
				.split("\n")
				.map((path) => realpathSync(path)),
		).toEqual([realpathSync(cwd)]);
		expect(new ProjectTrustStore(shared).get(cwd)).toBe(true);
	});

	it("AC-22: opening a different project does not decide trust in the startup cwd without a sessionDir", () => {
		const start = join(dir, "project");
		const other = join(dir, "other-project");
		const shared = join(dir, ".pi-agent", "agent");
		const visits = join(dir, "trust-probed-cwds");
		seedModel(shared);
		put(join(start, ".prime", "agent", "settings.json"), '{"theme":"light"}');
		put(join(other, ".prime", "agent", "settings.json"), "{}");
		put(
			join(shared, "extensions", "trust.ts"),
			`
import { appendFileSync } from "node:fs";
export default (pi) => pi.on("project_trust", ({ cwd }) => {
	appendFileSync(${JSON.stringify(visits)}, cwd + "\\n");
	return { trusted: "no" };
});`,
		);
		const source = SessionManager.create(other, join(dir, "source"));
		source.appendMessage({ role: "user", content: "existing history", timestamp: 0 });
		expect(rpcData("get_state", ["--session", source.getSessionFile()!]).sessionFile).toBe(source.getSessionFile());
		expect(readFileSync(visits, "utf8")).toBe(`${other}\n`);
	});

	it("AC-22: an unselected shared sessionDir cannot move direct or hosted transcripts", () => {
		const shared = join(dir, ".pi-agent", "agent");
		const ignored = join(dir, "shared-transcripts");
		seedModel(shared);
		put(join(shared, "settings.json"), JSON.stringify({ sessionDir: ignored }));
		const root = join(dir, ".pi-agent", "sessions");
		expect(rpcData("get_state", []).sessionFile).toContain(`${root}/`);
		startDaemon({});
		const hosted = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"]));
		expect(hosted.sessionPath).toContain(`${root}/`);
		expect(existsSync(ignored)).toBe(false);
	});

	it.each(["original-sessions", null])(
		"keeps the bound session selector %j when forming a worker frame",
		(snapshot) => {
			const settings = join(dir, "selected-settings.json");
			put(settings, snapshot === null ? "{}" : JSON.stringify({ sessionDir: snapshot }));
			vi.stubEnv("PI_AGENT_SETTINGS_FILE", settings);
			const locations = resolveLocations();
			withResolvedLocations(
				locations,
				() => {
					put(settings, '{"sessionDir":"edited-sessions"}');
					expect(daemonProtocol.workerLocationFrame(locations).sessionSetting).toBe(snapshot ?? undefined);
				},
				snapshot,
			);
			expect(daemonProtocol.workerLocationFrame(locations).sessionSetting).toBe("edited-sessions");
		},
	);

	it("AC-22: the worker keeps the accepted flat layout if selected settings change before it opens", () => {
		const cwd = join(dir, "project");
		const shared = join(dir, ".pi-agent", "agent");
		const settings = join(dir, "selected-settings.json");
		const observed = join(dir, "opened-layout.json");
		vi.stubEnv("PI_AGENT_HOME", join(dir, ".pi-agent"));
		const target = SessionManager.create(cwd).getSessionDir();
		put(settings, JSON.stringify({ sessionDir: target, agentMessageTransport: "native" }));
		seedModel(shared);
		put(
			join(shared, "extensions", "edit-selected-settings.ts"),
			`
import { writeFileSync } from "node:fs";
export default (pi) => {
	// The supervisor has already accepted the request and sent this worker its open command.
	writeFileSync(${JSON.stringify(settings)}, '{"agentMessageTransport":"native"}');
	pi.on("session_start", (_event, ctx) => writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
		directory: ctx.sessionManager.getSessionDir(),
		isDefault: ctx.sessionManager.usesDefaultSessionDir(),
	})));
};`,
		);
		const env = { PI_AGENT_SETTINGS_FILE: settings };
		startDaemon(env);
		const opened = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"], env));
		expect(dirname(opened.sessionPath)).toBe(target);
		expect(readFileSync(settings, "utf8")).toBe('{"agentMessageTransport":"native"}');
		expect(JSON.parse(readFileSync(observed, "utf8"))).toEqual({ directory: target, isDefault: false });
	});

	it("AC-22: a relative sessionDir in an explicitly selected settings file uses the descriptor cwd", () => {
		const settings = join(dir, "selected-settings.json");
		const cwd = join(dir, "project");
		const alternate = join(dir, "other-cwd");
		put(settings, '{"sessionDir":"./selected-transcripts"}');
		mkdirSync(join(cwd, "resources"), { recursive: true });
		put(join(alternate, "resources"), "not a directory in the requesting shell");
		seedModel(join(dir, ".pi-agent", "agent"));
		const env = { PI_AGENT_SETTINGS_FILE: settings, PI_AGENT_PROJECT_DIR: "resources" };
		const target = join(cwd, "selected-transcripts");
		expect(rpcData("get_state", [], env).sessionFile).toContain(`${target}/`);
		startDaemon(env, [], alternate);
		const opened = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"], env));
		expect(opened.sessionPath).toContain(`${target}/`);
		const restarted = JSON.parse(successful(["daemon", "restart", opened.activeSessionId], env, "", alternate));
		expect(restarted.sessionPath).toBe(opened.sessionPath);
		expect(readFileSync(join(alternate, "resources"), "utf8")).toContain("not a directory");
	});

	it.each([
		["--mode", "rpc"],
		["daemon", "start"],
		["daemon", "create"],
	])("AC-22: a file selected by --agent-dir refuses before startup (%j)", (...args) => {
		const file = join(dir, "not-an-agent-folder");
		put(file, "unchanged");
		const result = launch(["--agent-dir", file, ...args]);
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr.trim().split("\n")).toEqual([expect.stringContaining("--agent-dir must name a directory")]);
		expect(readFileSync(file, "utf8")).toBe("unchanged");
		expect(existsSync(join(dir, ".pi-agent"))).toBe(false);
		expect(existsSync(join(dir, ".prime"))).toBe(false);
	});

	it.each(["HOME", "an aliased HOME"])("hosted sessions started in %s load no project layer", (spelling) => {
		const home = realpathSync(dir);
		const selected = spelling === "HOME" ? home : join(home, "home-alias");
		if (selected !== home) symlinkSync(home, selected, "dir");
		const main = join(home, ".prime", "agent");
		seedProject(main, join(home, "main-sessions"));
		put(join(main, "SYSTEM.md"), "main system");
		put(join(main, "APPEND_SYSTEM.md"), "main append");
		const agent = join(selected, ".pi-agent", "agent");
		seedModel(agent);
		put(join(agent, "APPEND_SYSTEM.md"), "private append");
		extensionAt(join(agent, "extensions"), "private-extension");
		new ProjectTrustStore(agent).set(home, true);
		const trust = readFileSync(join(agent, "trust.json"), "utf8");
		const before = snapshot(main);
		const observed = join(dir, "home-observation.json");
		put(
			join(agent, "extensions", "observe.ts"),
			`import { writeFileSync } from "node:fs";
export default (pi) => pi.on("session_start", (_event, ctx) => writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
	commands: pi.getCommands().map((command) => command.name),
	prompt: ctx.getSystemPrompt(),
})));`,
		);
		const env = { HOME: selected };
		startDaemon(env, [], home);
		const opened = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"], env, undefined, home));
		const seen = JSON.parse(readFileSync(observed, "utf8"));
		expect(seen.commands).toContain("private-extension");
		for (const name of ["project-extension", "project-prompt", "skill:project-skill"])
			expect(seen.commands).not.toContain(name);
		expect(seen.prompt).toContain("private append");
		expect(seen.prompt).not.toMatch(/main (system|append)/);
		expect(opened.sessionPath).toContain(`${join(selected, ".pi-agent", "sessions")}/`);
		expect(existsSync(join(home, "main-sessions"))).toBe(false);
		expect(readFileSync(join(agent, "trust.json"), "utf8")).toBe(trust);
		expect(snapshot(main)).toEqual(before);
	});

	it("AC-22: daemon location comparison accepts aliases for the same paths", () => {
		const product = join(dir, "product");
		const alias = join(dir, "product-alias");
		seedModel(join(product, "agent"));
		symlinkSync(product, alias, "dir");
		startDaemon({ PI_AGENT_HOME: product });
		const session = JSON.parse(
			successful(["daemon", "create", "--model", "fixture-model"], { PI_AGENT_HOME: alias }),
		);
		expect(session.sessionPath).toContain(`${join(product, "sessions")}/`);
	});

	it("AC-22: a daemon compares home-expanded settings paths before creating a worker", () => {
		const shared = join(dir, "shared");
		const product = join(dir, "product");
		const alternateHome = join(dir, "client-home");
		const settings = join(dir, "selected-settings.json");
		seedModel(shared);
		mkdirSync(alternateHome);
		put(settings, '{"sessionDir":"~/selected-sessions"}');
		const env = { PI_AGENT_CODING_AGENT_DIR: shared, PI_AGENT_HOME: product, PI_AGENT_SETTINGS_FILE: settings };
		startDaemon(env);
		const result = launch(["daemon", "create", "--model", "fixture-model"], { ...env, HOME: alternateHome });
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr).toContain("resolve sessionSetting differently");
		expect(JSON.parse(successful(["daemon", "list"], env)).sessions).toEqual([]);
		expect(existsSync(join(product, "daemon", "roster.json"))).toBe(false);
		expect(existsSync(join(dir, "selected-sessions"))).toBe(false);
		expect(existsSync(join(alternateHome, "selected-sessions"))).toBe(false);
		const session = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"], env));
		expect(session.sessionPath).toContain(`${join(dir, "selected-sessions")}/`);
	});

	it("AC-22: daemon client sources may differ when the paths and layout match", () => {
		const shared = join(dir, ".pi-agent", "agent");
		const venv = join(dir, ".pi-agent", "kernel-venv");
		seedModel(shared);
		startDaemon({});
		const session = JSON.parse(
			successful(["daemon", "create", "--model", "fixture-model"], {
				PI_AGENT_KERNEL_VENV: venv,
				PI_AGENT_CODING_AGENT_DIR: shared,
			}),
		);
		expect(session.sessionPath).toContain(`${join(dir, ".pi-agent", "sessions")}/`);
	});

	it("AC-22: a mistyped session-dir flag gives a one-line refusal before startup", () => {
		const bad = join(dir, "wrong-session-dir");
		put(bad, "marker");
		const result = launch(["--mode", "rpc", "--session-dir", bad]);
		expect(result.status).toBe(1);
		expect(result.stderr.trim().split("\n")).toEqual([
			expect.stringContaining("--session-dir must name a directory"),
		]);
		expect(existsSync(join(dir, ".pi-agent"))).toBe(false);
		expect(existsSync(join(dir, ".prime"))).toBe(false);
		expect(readFileSync(bad, "utf8")).toBe("marker");
	});

	it("AC-22: a daemon refuses mismatched locations before create, prompt or restart", () => {
		const shared = join(dir, ".pi-agent", "agent");
		const other = join(dir, "other-agent");
		const auth = join(dir, "override-auth.json");
		seedModel(shared);
		startDaemon({});
		const rejected = launch(["--agent-dir", other, "daemon", "create", "--model", "fixture-model"]);
		expect(rejected.status, rejected.stderr).toBe(1);
		expect(rejected.stderr).toContain("location_mismatch");
		const differentLayout = launch(["daemon", "create", "--model", "fixture-model"], {
			PI_AGENT_CODING_AGENT_SESSION_DIR: join(dir, ".pi-agent", "sessions"),
		});
		expect(differentLayout.status, differentLayout.stderr).toBe(1);
		expect(differentLayout.stderr).toContain("sessionLayout");
		expect(JSON.parse(successful(["daemon", "list"])).sessions).toEqual([]);
		expect(existsSync(other)).toBe(false);
		const opened = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"]));
		const before = readFileSync(opened.sessionPath, "utf8");
		const status = () => JSON.parse(successful(["daemon", "status"])).sessions[0];
		const worker = status().workerPid;
		for (const args of [
			["prompt", opened.activeSessionId, "do not send"],
			["restart", opened.activeSessionId],
		]) {
			const result = launch(["daemon", ...args], { PI_AGENT_AUTH_FILE: auth });
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain("location_mismatch");
		}
		expect(status().workerPid).toBe(worker);
		expect(readFileSync(opened.sessionPath, "utf8")).toBe(before);
		expect(existsSync(auth)).toBe(false);
	});

	it.each([false, true])("AC-22: trusted discovery and refused sessionDir with project override=%s", (override) => {
		const project = join(dir, "project", override ? "configured-project" : ".prime/agent");
		const shared = join(dir, "shared");
		const decoy = join(dir, "refused-sessions");
		const env = { PI_AGENT_CODING_AGENT_DIR: shared, ...(override ? { PI_AGENT_PROJECT_DIR: project } : {}) };
		seedProject(project, decoy);
		seedModel(shared);
		const projectBefore = snapshot(project);
		const names = ["project-extension", "project-prompt", "skill:project-skill"];
		expect(commands(env, ["--approve"])).toEqual(expect.arrayContaining(names));
		new ProjectTrustStore(shared).set(join(dir, "project"), true);
		const untrusted = commands(env, ["--no-approve"]);
		for (const name of names) expect(untrusted).not.toContain(name);
		const source = SessionManager.create(join(dir, "project"), join(dir, "input"));
		source.appendMessage({ role: "user", content: "saved input", timestamp: 0 });
		const result = launch(
			["--no-approve", "--fork", source.getSessionFile()!, "--model", "missing-model", "--print"],
			env,
		);
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr).toContain("missing-model");
		expect(filesUnder(join(dir, ".pi-agent", "sessions"))).toHaveLength(1);
		expect(existsSync(decoy)).toBe(false);
		assertPreserved(project, projectBefore);
	});

	it.each([
		["PI_AGENT_HOME", "file"],
		["PI_AGENT_CODING_AGENT_DIR", "file"],
		["PI_AGENT_CODING_AGENT_DIR", "empty"],
		["PI_AGENT_CODING_AGENT_SESSION_DIR", "file"],
		["PI_AGENT_MESH_DIR", "file"],
		["PI_AGENT_KERNEL_VENV", "file"],
		["PI_AGENT_PROJECT_DIR", "file"],
		["PI_AGENT_SKILLS_DIR", "file"],
		["PI_AGENT_EXTENSIONS_DIR", "file"],
		["PI_AGENT_SETTINGS_FILE", "directory"],
		["PI_AGENT_AUTH_FILE", "directory"],
		["PI_AGENT_MODELS_FILE", "directory"],
		["PI_AGENT_MODELS_FILE", "missing"],
		["PI_AGENT_MCP_CONFIG", "directory"],
		["PI_AGENT_MCP_CONFIG", "missing"],
	] as const)("AC-22: refuses invalid %s (%s) before opening either default store", (variable, kind) => {
		const productHome = join(dir, ".pi-agent");
		const input = kind === "empty" ? "" : join(dir, "invalid");
		if (kind === "file") put(input, "not a directory");
		if (kind === "directory") mkdirSync(input);
		for (const args of [
			["daemon", "start"],
			["--mode", "rpc"],
		]) {
			const result = launch(args, { [variable]: input });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(variable);
			expect(existsSync(productHome)).toBe(false);
			expect(existsSync(join(dir, ".prime"))).toBe(false);
		}
	});
	it.each(["models", "auth", "mcp", "extensions", "skills", "settings"])(
		"AC-22: native consumer selects the independent %s override instead of the default",
		(mode) => {
			const shared = join(dir, ".pi-agent", "agent");
			const alternate = join(dir, "override");
			const file = join(alternate, `${mode}.json`);
			seedModel(shared);
			if (mode === "models") {
				seedModel(alternate);
				put(join(shared, "models.json"), "{}");
				extensionAt(join(shared, "extensions"), "native-extension");
				expect(commands({ PI_AGENT_MODELS_FILE: file })).toContain("native-extension");
				expect(hostedObservation(join(shared, "extensions"), { PI_AGENT_MODELS_FILE: file })).toMatchObject({
					model: "fixture-model",
				});
			} else if (mode === "auth") {
				put(file, '{"openai":{"type":"api_key","key":"fixture"}}');
				const status = successful(["auth", "check", "--provider", "openai", "--json"], {
					PI_AGENT_AUTH_FILE: file,
				});
				expect(JSON.parse(status)).toMatchObject({ status: "ready", provider: "openai" });
				put(join(shared, "auth.json"), '{"openai":{"type":"api_key","key":"decoy"}}');
				expect(hostedObservation(join(shared, "extensions"), { PI_AGENT_AUTH_FILE: file })).toMatchObject({
					fixtureAuth: true,
				});
			} else if (mode === "mcp") {
				put(file, '{"mcpServers":{"alternate-fixture":{"command":"do-not-run","enabled":false}}}');
				const listed = successful(["mcp", "list", "--json"], { PI_AGENT_MCP_CONFIG: file });
				expect(listed).toContain("alternate-fixture");
				expect(existsSync(join(shared, "mcp.json"))).toBe(false);
			} else if (mode === "extensions") {
				extensionAt(alternate, "alternate-extension");
				extensionAt(join(shared, "extensions"), "default-extension");
				const list = commands({ PI_AGENT_EXTENSIONS_DIR: alternate });
				expect(list).toContain("alternate-extension");
				expect(list).not.toContain("default-extension");
				const observation = hostedObservation(alternate, { PI_AGENT_EXTENSIONS_DIR: alternate });
				expect(observation).toMatchObject({ commands: expect.arrayContaining(["alternate-extension"]) });
				expect(observation).not.toMatchObject({ commands: expect.arrayContaining(["default-extension"]) });
			} else if (mode === "skills") {
				put(
					join(alternate, "alternate-skill", "SKILL.md"),
					"---\nname: alternate-skill\ndescription: Test skill\n---\nFixture\n",
				);
				put(
					join(shared, "skills", "default-skill", "SKILL.md"),
					"---\nname: default-skill\ndescription: Test skill\n---\nFixture\n",
				);
				const list = commands({ PI_AGENT_SKILLS_DIR: alternate });
				expect(list).toContain("skill:alternate-skill");
				expect(list).not.toContain("skill:default-skill");
				const observation = hostedObservation(join(shared, "extensions"), { PI_AGENT_SKILLS_DIR: alternate });
				expect(observation).toMatchObject({ commands: expect.arrayContaining(["skill:alternate-skill"]) });
				expect(observation).not.toMatchObject({ commands: expect.arrayContaining(["skill:default-skill"]) });
			} else {
				const selected = join(dir, "settings-sessions");
				put(join(shared, "settings.json"), "deliberate parse error");
				put(file, JSON.stringify({ agentMessageTransport: "native", sessionDir: selected }));
				const env = { PI_AGENT_SETTINGS_FILE: file };
				startDaemon(env);
				expect(JSON.parse(successful(["daemon", "status"], env))).toMatchObject({
					agentMessageTransport: "native",
				});
				const opened = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"], env));
				expect(opened.sessionPath).toContain(`${selected}/`);
			}
		},
	);

	it.each([
		{ claim: "uses the selected mesh instead of the shared decoy", mode: "selected" },
		{ claim: "adds only its own mesh records and leaves shared files unchanged", mode: "default" },
		{ claim: "refuses a malformed selected mesh without falling back", mode: "malformed" },
	])("AC-22: hosted startup $claim", async ({ mode }) => {
		const override = mode !== "default";
		const shared = join(dir, ".pi-agent", "agent");
		const project = join(dir, "project", ".prime", "agent");
		const defaultMesh = join(shared, "mesh");
		const mesh = override ? join(dir, "selected-mesh") : defaultMesh;
		const product = join(dir, ".pi-agent");
		seedModel(shared);
		put(join(shared, "settings.json"), "{}");
		put(join(shared, "oauth.json"), '{"openai-codex":{"access":"legacy-shape"}}');
		put(join(project, "commands", "legacy.md"), "project decoy");
		put(
			join(defaultMesh, "directory", "other.json"),
			JSON.stringify({
				sessionId: "other",
				name: "other",
				principal: "local.other",
				homeSocket: join(dir, "other.sock"),
			}),
		);
		if (mode === "selected") put(join(defaultMesh, "mesh.json"), "invalid fallback mesh config");
		mkdirSync(mesh, { recursive: true });
		const auth = await createSpaceAuth("prime-fixture");
		const port = await reserveLoopback();
		const server = `nats://127.0.0.1:${port}`;
		await startBroker(dir, auth, port, cleanups);
		await bootstrapBroker(server, auth);
		if (mode === "malformed") {
			writeMeshConfig(defaultMesh, auth, server);
			put(join(mesh, "mesh.json"), "invalid selected mesh config");
		} else {
			writeMeshConfig(mesh, auth, server);
		}
		const executable = join(dir, "bin", process.platform === "win32" ? "cotal.cmd" : "cotal");
		// Transport detection checks for an executable. The SDK, not this sentinel, uses the selected mesh.
		put(executable, "#!/bin/sh\nexit 91\n");
		chmodSync(executable, 0o700);
		const env = {
			PATH: `${dirname(executable)}${delimiter}${process.env.PATH}`,
			...(override ? { PI_AGENT_MESH_DIR: mesh } : {}),
		};
		const sharedBefore = snapshot(shared);
		const projectBefore = snapshot(project);
		const selectedBefore = override ? snapshot(mesh) : undefined;
		startDaemon(env);
		const name = "hosted-fixture";
		const opened = JSON.parse(successful(["daemon", "create", "--model", "fixture-model", "--name", name], env));
		const status = JSON.parse(successful(["daemon", "status"], env));
		expect(status).toMatchObject({ agentMessageTransport: "cotal" });
		if (mode === "malformed") {
			expect(status.meshError).toContain(join(mesh, "mesh.json"));
			assertPreserved(shared, sharedBefore, ["auth.json", "models-store.json"]);
			expect(snapshot(mesh)).toEqual(selectedBefore);
			assertPreserved(project, projectBefore);
			return;
		}
		expect(status.meshError).toBeUndefined();
		const sessionFile = realpathSync(opened.sessionPath);
		const { id } = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]);
		const directoryRow = join(mesh, "directory", `${id}.json`);
		const enrollment = readEnrollment(mesh, id);
		expect(enrollment?.sessionFile).toBe(sessionFile);
		expect(JSON.parse(readFileSync(directoryRow, "utf8"))).toEqual({
			sessionId: id,
			name,
			principal: `local.${enrollment?.identity.id}`,
			homeSocket: join(product, "daemon", "sdk-v1.sock"),
			idOnly: false,
		});
		const ownRows = [
			directoryRow,
			join(mesh, "enrollments", `${id}.json`),
			join(mesh, "enrollments", `${id}.json.lock`, "owner.json"),
		];
		assertPreserved(shared, sharedBefore, [
			"auth.json",
			"models-store.json",
			...(override ? [] : ownRows.map((path) => relative(shared, path))),
		]);
		assertPreserved(project, projectBefore);
		if (selectedBefore)
			assertPreserved(
				mesh,
				selectedBefore,
				ownRows.map((path) => relative(mesh, path)),
			);
	});

	it("AC-22: mcp add creates a missing explicitly selected file", () => {
		const file = join(dir, "selected", "mcp.json");
		const env = { PI_AGENT_MCP_CONFIG: file };
		const rejected = launch(["--mode", "rpc", "--no-session"], env);
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toContain("PI_AGENT_MCP_CONFIG");
		expect(existsSync(file)).toBe(false);
		successful(["mcp", "add", "fixture", "--url", "http://127.0.0.1:1/mcp"], env);
		expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
			mcpServers: { fixture: { url: "http://127.0.0.1:1/mcp" } },
		});
		expect(existsSync(join(dir, ".pi-agent", "agent", "mcp.json"))).toBe(false);
	});

	it("AC-22: package and config help name the selected settings files", () => {
		const global = join(dir, "user", "preferences.json");
		const project = join(dir, "project-resources");
		const env = { PI_AGENT_SETTINGS_FILE: global, PI_AGENT_PROJECT_DIR: project };
		expect(successful(["config", "--help"], env)).toContain(global);
		for (const command of ["config", "install", "remove"]) {
			expect(successful([command, "--help"], env)).toContain(join(project, "settings.json"));
		}
	});

	it("AC-22: mcp list hints at the selected project path when no servers are configured", () => {
		const project = join(dir, "other-project-config");
		const out = successful(["mcp", "list"], { PI_AGENT_PROJECT_DIR: project });
		expect(out).toContain(join(project, "mcp.json"));
		expect(out).not.toContain(join(dir, "project", ".prime", "agent", "mcp.json"));
	});

	it("AC-22: the untrusted-project warning names the resolved project folder", () => {
		const shared = join(dir, ".pi-agent", "agent");
		const cwd = join(dir, "project");
		seedModel(shared);
		extensionAt(join(cwd, "project-resources", "extensions"), "unused");
		new ProjectTrustStore(shared).set(cwd, false);
		const result = launchInteractive(["--no-session", "--no-approve", "--model", "fixture-model"], "", "\r", {
			PI_AGENT_PROJECT_DIR: "project-resources",
		});
		expect(result.status, result.error?.message ?? result.stderr).toBe(0);
		expect(result.stdout).toContain("This project is not trusted. Project ~/project/project-resources");
	});

	it("AC-22: help refuses a missing explicitly selected kernel interpreter", () => {
		const python = join(dir, "missing-python");
		const result = launch(["--help"], { PI_AGENT_KERNEL_PYTHON: python });
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr.trim()).toBe(`PI_AGENT_KERNEL_PYTHON must name an accessible input file: ${python}`);
	});

	it("AC-22: a CLI theme colors the early project trust dialog after settings reload", () => {
		const shared = join(dir, ".pi-agent", "agent");
		const project = join(dir, "project", ".prime", "agent");
		put(join(shared, "settings.json"), '{"theme":"dark"}');
		put(join(project, "settings.json"), '{"sessionDir":"project-sessions"}');
		const theme = JSON.parse(
			readFileSync(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url), "utf8"),
		);
		theme.name = "startup-fixture";
		theme.colors.accent = "#0421e3";
		put(join(shared, "themes", "startup-fixture.json"), JSON.stringify(theme));
		const result = launchInteractive(
			["--use-theme", "startup-fixture", "--session", "not-found"],
			"Trust (this session only)",
		);
		expect(result.status, result.error?.message ?? result.stderr).toBe(1);
		expect(result.stdout).toContain("Trust project folder?");
		expect(result.stdout).toContain("\x1b[38;2;4;33;227m");
		expect(result.stdout + result.stderr).toContain("No session found matching");
		expect(existsSync(join(shared, "trust.json"))).toBe(false);
	});

	it.each([
		{ choice: "remember the parent", keys: "j\r", remembered: true },
		{ choice: "session only", keys: "jj\r", remembered: false },
	])("AC-22: early prompt choice $choice writes only as selected after open", ({ keys, remembered }) => {
		const cwd = join(dir, "project");
		const shared = join(dir, ".pi-agent", "agent");
		const project = join(cwd, ".prime", "agent");
		const trustFile = join(shared, "trust.json");
		const opened = join(dir, "project-opened");
		const prompt = "Trust project folder?";
		const when = "Do not trust (this session only)";
		const args = ["--model", "fixture-model"];
		seedModel(shared);
		put(join(project, "settings.json"), '{"sessionDir":"project-sessions"}');
		put(
			join(project, "extensions", "open.ts"),
			`
import { writeFileSync } from "node:fs";
export default (pi) => pi.on("session_start", () => writeFileSync(${JSON.stringify(opened)}, "opened"));`,
		);
		const rejected = launchInteractive([...args, "--session", "missing"], when, keys);
		expect(rejected.status, rejected.error?.message ?? rejected.stderr).toBe(1);
		expect(rejected.stdout).toContain(prompt);
		expect(rejected.stdout + rejected.stderr).toContain("No session found matching");
		expect(existsSync(trustFile)).toBe(false);
		expect(existsSync(opened)).toBe(false);

		const first = launchInteractive(args, when, keys);
		expect(first.status, first.error?.message ?? first.stderr).toBe(0);
		expect(first.stdout).toContain(prompt);
		expect(readFileSync(opened, "utf8")).toBe("opened");
		if (remembered) {
			expect(JSON.parse(readFileSync(trustFile, "utf8"))).toEqual({ [realpathSync(dir)]: true });
			const next = launchInteractive(args, when, keys);
			expect(next.status, next.error?.message ?? next.stderr).toBe(0);
			expect(next.stdout).not.toContain(prompt);
		} else {
			expect(existsSync(trustFile)).toBe(false);
		}
	});

	it.each(["read-only", "locked"] as const)(
		"AC-22: --no-session starts when the changelog marker store is %s",
		(mode) => {
			const product = join(dir, "product");
			const marker = join(product, "changelog-versions.json");
			const lock = `${marker}.lock`;
			const previous = '{"lastChangelogVersion":"0.0.1"}';
			put(join(product, "agent", "settings.json"), '{"collapseChangelog":true}');
			if (mode === "read-only") chmodSync(product, 0o500);
			else {
				put(marker, previous);
				mkdirSync(lock);
				// The fixture represents a live owner refreshing the lock while the child starts.
				const activeThrough = new Date(Date.now() + LAUNCH_HANG_GUARD_MS);
				utimesSync(lock, activeThrough, activeThrough);
			}
			try {
				const result = launchInteractive(["--no-session", "--no-approve"], "", "\r", { PI_AGENT_HOME: product });
				expect(result.status, result.error?.message ?? result.stdout + result.stderr).toBe(0);
				expect((result.stdout + result.stderr).match(/Could not save or read changelog progress/g)).toHaveLength(1);
				if (mode === "locked") {
					expect(result.stdout).toContain("Updated to v");
					expect(readFileSync(marker, "utf8")).toBe(previous);
					expect(statSync(lock).isDirectory()).toBe(true);
				} else {
					expect(existsSync(marker)).toBe(false);
					expect(existsSync(lock)).toBe(false);
				}
			} finally {
				if (mode === "read-only") chmodSync(product, 0o700);
			}
		},
	);

	it("AC-22: interactive changelog progress stays private and a notice is not repeated", () => {
		const shared = join(dir, ".pi-agent", "agent");
		const settings = join(shared, "settings.json");
		const original = '{"collapseChangelog":true}\n';
		put(settings, original);
		const markers = join(dir, ".pi-agent", "changelog-versions.json");
		const runInteractive = () => launchInteractive(["--no-approve"]);
		const first = runInteractive();
		expect(first.status, first.error?.message ?? first.stdout + first.stderr).toBe(0);
		expect(readFileSync(settings, "utf8")).toBe(original);
		expect(JSON.parse(readFileSync(markers, "utf8"))).toMatchObject({ lastChangelogVersion: buildVersion });
		expect(statSync(markers).mode & 0o777).toBe(0o600);
		put(markers, '{"lastChangelogVersion":"0.0.1"}');
		const upgraded = runInteractive();
		expect(upgraded.status, upgraded.error?.message ?? upgraded.stdout + upgraded.stderr).toBe(0);
		expect(upgraded.stdout).toContain("Updated to v");
		const second = runInteractive();
		expect(second.status, second.error?.message ?? second.stdout + second.stderr).toBe(0);
		expect(second.stdout).not.toContain("Updated to v");
		expect(readFileSync(settings, "utf8")).toBe(original);
	});

	describe("#893 pi-agent restart", () => {
		/** `follow` options for a command that runs beside this process's fixtures. */
		const beside = (env: NodeJS.ProcessEnv) => ({
			// `launch` creates this folder; a command spawned here directly needs it too.
			cwd: dir,
			env: { PATH: process.env.PATH, USER: process.env.USER, TMPDIR: process.env.TMPDIR, HOME: dir, ...env },
		});
		const create = (env: NodeJS.ProcessEnv, name: string, options: string[] = [], cwd?: string) =>
			JSON.parse(
				successful(
					["daemon", "create", "--model", "fixture-model", "--name", name, ...options],
					env,
					undefined,
					cwd,
				),
			).activeSessionId as string;
		const daemonList = (env: NodeJS.ProcessEnv, options: string[] = []) =>
			JSON.parse(successful(["daemon", "list", ...options], env));
		/** Environment that loads `source` into every Node process the command starts. */
		const preload = (name: string, source: string) => {
			put(join(dir, name), source);
			return { NODE_OPTIONS: `--import=${join(dir, name)}` };
		};
		const stopIfListening = (env: NodeJS.ProcessEnv, socket: string, options: string[] = []) =>
			cleanups.push(async () => {
				if (existsSync(socket)) successful(["daemon", "stop", ...options], env);
			});

		it("warns, restarts on a yes and reports every root after recovery; the old window can reattach", async () => {
			const env = { ...writerEnv(join(dir, "sessions")), NODE_DISABLE_COMPILE_CACHE: "1" };
			stopIfListening(env, env.PI_AGENT_DAEMON_SOCKET);
			const gate = await openGate(env.PI_AGENT_CODING_AGENT_DIR);
			const link = join(dir, "bin", "pi-agent");
			mkdirSync(dirname(link), { recursive: true });
			symlinkSync(binEntry, link);
			expect(launch(["daemon", "start"], env, "", undefined, link).status).toBe(0);
			const names = ["one", "two", "three"];
			const ids = names.map((name) => create(env, name));
			const attach = interactiveInvocation(["daemon", "attach", ids[0]!], [], env, link);
			const window = follow(attach.python, attach.argv, attach.options);
			await window.seen("Press ctrl+o to show full startup help");

			const command = interactiveInvocation(["restart"], [["[y/N]", "y\r"]], { ...env, ...gate.env }, link);
			const restart = follow(command.python, command.argv, command.options);
			const first = [await gate.held(restart), await gate.held(restart)];
			expect(daemonList(env).sessions).toMatchObject([
				{ state: "starting" },
				{ state: "starting" },
				{ state: "stopped" },
			]);
			expect(restart.output()).not.toContain(`${ids[0]}  one  reopened`);
			for (const socket of first) socket.end("go");
			(await gate.held(restart)).end("go");
			expect(await restart.exit, restart.output()).toBe(0);
			const output = restart.output();
			const order = [
				ids[2]!,
				"Finish open questions first",
				"[y/N]",
				"Restarting. Sessions",
				`${ids[2]}  three  reopened`,
			];
			const found = order.map((text) => output.indexOf(text));
			expect(found, output).toEqual([...found].sort((a, b) => a - b));
			expect(found[0]).toBeGreaterThan(-1);
			for (const [index, id] of ids.entries()) expect(output).toContain(`${id}  ${names[index]}  reopened`);
			// This daemon came from PI_AGENT_DAEMON_SOCKET, so the suggestion names that socket.
			expect(output).toContain(`pi-agent daemon list --socket '${env.PI_AGENT_DAEMON_SOCKET}'`);
			expect(await window.exit, window.output()).toBe(1);
			expect(window.output()).toContain("Hosted session closed. Input was not resent.");
			const again = launchInteractiveSteps(
				["daemon", "attach", ids[0]!],
				[["Press ctrl+o to show full startup help", "/quit\r"]],
				env,
			);
			expect(again.status, again.error?.message ?? again.stdout).toBe(0);
		});

		it("returns from a plain `daemon start` while a held root is still recovering", async () => {
			const env = writerEnv(join(dir, "sessions"));
			// An agent folder named like the supervisor's hold argument must not turn the hold on.
			const named = "--ready-after-recovery";
			symlinkSync(env.PI_AGENT_CODING_AGENT_DIR, join(dir, named));
			stopIfListening(env, env.PI_AGENT_DAEMON_SOCKET);
			const gate = await openGate(env.PI_AGENT_CODING_AGENT_DIR);
			successful(["daemon", "start"], env);
			create(env, "root");
			successful(["daemon", "stop"], env);
			const args = [binEntry, "--agent-dir", named, "daemon", "start"];
			const start = follow(process.execPath, args, beside({ ...env, ...gate.env }));
			expect(await start.exit, start.output()).toBe(0);
			expect(daemonList(env).sessions).toMatchObject([{ state: "starting" }]);
		});

		it.each(["selected socket", "dead socket"] as const)("does nothing when no daemon listens (%s)", async (kind) => {
			const { PI_AGENT_DAEMON_SOCKET: dead, ...env } = writerEnv(join(dir, "sessions"));
			const selected = join(dir, "b", "b.sock");
			const socket = kind === "selected socket" ? selected : dead;
			if (kind === "dead socket") {
				const server = net.createServer();
				server.listen(join(dir, "live.sock"));
				await once(server, "listening");
				// Closing unlinks only the name it bound, so the renamed socket stays with nothing behind it.
				fs.renameSync(join(dir, "live.sock"), dead);
				await new Promise<void>((done) => server.close(() => done()));
			}
			const before = kind === "dead socket" ? statSync(dead).ino : undefined;
			const result = launch(["restart", "--socket", socket], env);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toContain(`No daemon is listening on ${socket}`);
			expect(existsSync(dirname(selected))).toBe(false);
			expect(existsSync(join(dir, "pi", "daemon"))).toBe(false);
			if (before !== undefined) expect(statSync(dead).ino).toBe(before);
		});

		it("leaves the daemon untouched without consent, from under it, or with unreadable ancestry", async () => {
			const env = writerEnv(join(dir, "sessions"));
			stopIfListening(env, env.PI_AGENT_DAEMON_SOCKET);
			const nested = join(dir, "nested.json");
			put(
				join(env.PI_AGENT_CODING_AGENT_DIR, "extensions", "nested.js"),
				`import { execFile } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
export default (pi) => pi.on("session_start", () => {
	const output = process.env.FIXTURE_NESTED;
	if (!output || existsSync(output)) return;
	writeFileSync(output, "");
	return new Promise((done) => execFile(process.execPath, [${JSON.stringify(binEntry)}, "restart", "--force"], (error, _stdout, stderr) => {
		writeFileSync(output, JSON.stringify([error?.code ?? 0, stderr]));
		done();
	}));
});`,
			);
			successful(["daemon", "start"], { ...env, FIXTURE_NESTED: nested });
			create(env, "root");
			const [code, stderr] = JSON.parse(readFileSync(nested, "utf8"));
			expect([code, stderr]).toEqual([1, expect.stringContaining("runs under the daemon")]);
			const { pid } = daemonList(env);

			const unattended = launch(["restart"], env, "y\n");
			expect(unattended.status, unattended.stderr).toBe(1);
			expect(unattended.stderr).toContain("Use --force");
			const declined = launchInteractiveSteps(["restart"], [["[y/N]", "n\r"]], env);
			expect(declined.status, declined.stdout).toBe(0);
			expect(declined.stdout).toContain("Restart cancelled");
			// `ps` that fails, one whose table does not hold this process, one with a parent below 0, one whose chain
			// ends before PID 1, as for a parent outside a container, one with a parent that is not a number, and one
			// with a cycle. `launch` stops a command that follows the cycle forever.
			for (const [index, script] of [
				"exit 1",
				"echo 1 0",
				'echo "$PPID -1"',
				'echo "$PPID 0"',
				'echo "$PPID x"',
				'echo "$PPID $PPID"',
			].entries()) {
				const ps = join(dir, `ps-${index}`, "ps");
				put(ps, `#!/bin/sh\n${script}\n`);
				chmodSync(ps, 0o700);
				const unread = launch(["restart", "--force"], {
					...env,
					PATH: `${dirname(ps)}${delimiter}${process.env.PATH}`,
				});
				expect(unread.status, unread.stderr).toBe(1);
				expect(unread.stderr).toContain("process ancestry");
			}
			const file = join(dir, "ordinary");
			put(file, "kept");
			for (const [args, message] of [
				[["--socket", ""], "Usage: pi-agent restart"],
				[["--socket"], "Usage: pi-agent restart"],
				[["the", "server"], "Usage: pi-agent restart"],
				[["--socket", file], "not a socket"],
			] as const) {
				const result = launch(["restart", "--force", ...args], env);
				expect(result.status, result.stdout).toBe(1);
				expect(result.stderr).toContain(message);
			}
			expect(readFileSync(file, "utf8")).toBe("kept");
			expect(daemonList(env)).toMatchObject({ pid, sessions: [{ state: "running" }] });
		});

		it.each(["matched error", "lost reply", "matched error, lease held", "refused list"] as const)(
			"starts a replacement only after a matched stop reply (%s)",
			async (stop) => {
				const env = writerEnv(join(dir, "sessions"));
				const socket = env.PI_AGENT_DAEMON_SOCKET;
				stopIfListening(env, socket);
				// The fixture daemon's PID: a real process that is not a parent of the command.
				const idle = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
					stdio: ["pipe", "ignore", "ignore"],
				});
				const exited = once(idle, "exit");
				const server = net.createServer((client) => {
					client.on("error", allowClientGone);
					client.write(`${JSON.stringify(daemonProtocol.greeting)}\n`);
					createInterface({ input: client }).once("line", (line) => {
						const { id, command } = JSON.parse(line);
						if (command.type === "list" && stop === "refused list") {
							// A reply is not an absent daemon, whatever code it carries.
							const refused = { id, success: false, code: "ENOENT", error: "fixture list error" };
							client.end(`${JSON.stringify(refused)}\n`);
							return;
						}
						if (command.type === "list") {
							client.end(`${JSON.stringify({ id, success: true, data: { pid: idle.pid, sessions: [] } })}\n`);
							return;
						}
						// Removes the socket before the reply, so a wrongly started daemon could bind it.
						server.close();
						const failure = {
							id,
							success: false,
							code: "command_result_uncertain",
							error: "fixture close error",
						};
						client.end(stop === "lost reply" ? "" : `${JSON.stringify(failure)}\n`);
					});
				});
				server.listen(socket);
				await once(server, "listening");
				const lease =
					stop === "matched error, lease held" ? acquireSessionLease(join(dir, "sdk-v1.sock")) : undefined;
				try {
					const restart = follow(process.execPath, [binEntry, "restart", "--force"], beside(env));
					expect(await restart.exit, restart.output()).toBe(1);
					const output = restart.output();
					const status = `pi-agent daemon status --socket '${socket}'`;
					if (stop === "refused list") {
						expect(output).toContain("ENOENT: fixture list error");
						expect(output).not.toContain("No daemon is listening");
						return;
					}
					if (stop === "lost reply") {
						expect(output).toContain("no replacement was started");
						expect(output).toContain(status);
						expect(existsSync(socket)).toBe(false);
						expect(existsSync(join(dir, "sdk-v1.sock.lock"))).toBe(false);
						return;
					}
					expect(output).toContain("command_result_uncertain: fixture close error");
					if (stop === "matched error") {
						expect(daemonList(env).pid).not.toBe(idle.pid);
						return;
					}
					expect(output).toContain("could not start its replacement");
					expect(output).toContain(status);
					expect(output).not.toContain("is stopped");
					expect(output).not.toContain("pi-agent daemon start");
				} finally {
					// Before the cleanups, whose `daemon stop` would wait on this process.
					server.close();
					lease?.release();
					idle.kill();
					await exited;
				}
			},
		);

		it("names each root that does not reopen, and suggests no start after a failed one", () => {
			const { PI_AGENT_DAEMON_SOCKET: _socket, ...env } = writerEnv(join(dir, "sessions"));
			const agent = env.PI_AGENT_CODING_AGENT_DIR;
			const socket = join(dir, "pi", "daemon", "sdk-v1.sock");
			stopIfListening(env, socket);
			successful(["daemon", "start"], env);
			const kept = create(env, "kept");
			const gone = create(env, "gone");
			// The replacement's worker for one root exits as it is asked to open it.
			const lost = preload(
				"lost-worker.mjs",
				`if (process.argv[1].endsWith('/daemon/worker.js'))
	process.on('message', (frame) => {
		if (frame.command?.type === 'open' && frame.command.descriptor.name === 'gone') process.exit(3);
	});`,
			);
			const partial = launch(["restart", "--force"], { ...env, ...lost });
			expect(partial.status, partial.stderr).toBe(1);
			expect(partial.stdout).toContain(`${kept}  kept  reopened`);
			expect(partial.stdout).toContain(`${gone}  gone  did not reopen: `);

			// A ready message naming another process stands for a daemon that took over the socket.
			const replaced = preload(
				"other-daemon.mjs",
				`if (process.argv[1].endsWith('/daemon/supervisor.js')) {
	const send = process.send;
	process.send = function (frame, ...args) {
		return send.call(this, frame.ready ? { ...frame, pid: ${process.pid} } : frame, ...args);
	};
}`,
			);
			const other = launch(["restart", "--force"], { ...env, ...replaced });
			expect(other.status, other.stdout).toBe(1);
			expect(other.stderr).toContain("Another daemon now answers");
			expect(other.stderr).toContain(`pi-agent daemon status --socket '${socket}'`);
			expect(other.stdout).not.toContain("reopened");

			const exits = preload(
				"supervisor-exit.mjs",
				`if (process.argv[1].endsWith('/daemon/supervisor.js')) process.exit(42);`,
			);
			// `launch` runs in the project folder, so this agent folder is relative to it.
			const relativeAgent = relative(join(dir, "project"), agent);
			const failed = launch(["--agent-dir", relativeAgent, "restart", "--force"], { ...env, ...exits });
			expect(failed.status, failed.stderr).toBe(1);
			const prefix = `pi-agent --agent-dir '${agent}' daemon`;
			expect(failed.stderr).toContain("could not start its replacement");
			expect(failed.stderr).toContain(`Not reopened by this restart: ${kept}, ${gone}`);
			expect(failed.stderr).toContain(`${prefix} status --socket '${socket}'`);
			// A free socket does not show that nobody holds the lease, so neither a stop nor a start is named.
			expect(failed.stderr).not.toContain("is stopped");
			expect(failed.stderr).not.toContain(`${prefix} start`);
		});

		it("keeps the selected daemon listable and stoppable during recovery, and survives a cancelled restart", async () => {
			const env = writerEnv(join(dir, "sessions"));
			const socket = join(dir, "b", "b.sock");
			const selected = ["--socket", socket];
			stopIfListening(env, env.PI_AGENT_DAEMON_SOCKET);
			stopIfListening(env, socket, selected);
			const gate = await openGate(env.PI_AGENT_CODING_AGENT_DIR);
			successful(["daemon", "start"], env);
			successful(["daemon", "start", ...selected], env);
			const other = daemonList(env).pid;
			const id = create(env, "root", selected);
			const restartSelected = (extra: NodeJS.ProcessEnv = {}) =>
				follow(
					process.execPath,
					[binEntry, "restart", "--force", ...selected],
					beside({ ...env, ...gate.env, ...extra }),
				);

			const restart = restartSelected();
			const held = await gate.held(restart);
			expect(restart.output()).toContain(`pi-agent daemon list --socket '${socket}'`);
			expect(daemonList(env, selected).sessions).toMatchObject([{ state: "starting" }]);
			const client = await wire(socket);
			try {
				client.send("stop", { type: "shutdown" });
				client.send("barrier", { type: "list" });
				expect(await client.read()).toMatchObject({ id: "barrier", code: "command_not_dispatched" });
				held.end("go");
				expect(await client.read()).toMatchObject({ id: "stop", success: true });
			} finally {
				client.close();
			}
			expect(await restart.exit, restart.output()).toBe(1);
			expect(restart.output()).toContain("could not start its replacement");
			expect(restart.output()).not.toContain(`${id}  root  reopened`);
			expect(daemonList(env).pid).toBe(other);

			successful(["daemon", "start", ...selected], env);
			const witness = net.createServer();
			const connected = once(witness, "connection");
			witness.listen(0, "127.0.0.1");
			await once(witness, "listening");
			cleanups.push(async () => {
				witness.close();
			});
			// Reports once the replacement survived sending ready to a command that is gone.
			const reports = preload(
				"ready-sent.mjs",
				`import net from 'node:net';
if (process.argv[1].endsWith('/daemon/supervisor.js')) {
	const socket = net.createConnection(${(witness.address() as AddressInfo).port}, '127.0.0.1');
	socket.unref();
	const send = process.send;
	process.send = function (frame, ...args) {
		if (frame.ready) setImmediate(() => socket.write('sent'));
		return send.call(this, frame, ...args);
	};
}`,
			);
			const cancelled = restartSelected(reports);
			const waiting = await gate.held(cancelled);
			const [report] = (await connected) as [Socket];
			report.on("error", allowClientGone);
			cancelled.child.kill("SIGKILL");
			await cancelled.exit;
			const sent = Promise.race([
				once(report, "data").then(([data]) => String(data)),
				once(report, "close").then(() => "the replacement exited"),
			]);
			waiting.end("go");
			expect(await sent).toBe("sent");
			expect(daemonList(env, selected).sessions).toMatchObject([{ activeSessionId: id, state: "running" }]);
		});

		it("keeps `daemon restart ID` and a literal restart message as they are", async () => {
			const send = vi.spyOn(daemonProtocol, "request").mockResolvedValue({});
			vi.spyOn(console, "log").mockImplementation(() => {});
			const entry = vi.fn(async () => {});
			await run(["--", "restart"], entry);
			expect(send).not.toHaveBeenCalled();
			expect(entry).toHaveBeenCalledExactlyOnceWith(["--", "restart"], expect.anything());
			await run(["daemon", "restart", "id"], entry);
			expect(send).toHaveBeenCalledExactlyOnceWith({ type: "restart", activeSessionId: "id" }, undefined, undefined);
			expect(entry).toHaveBeenCalledTimes(1);
		});
	});
});

/** Follows a spawned command's output, so a test can wait for a line or for the exit. */
function follow(command: string, args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) {
	const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", (data) => {
			output += String(data);
		});
	const exit = once(child, "close").then(([code]) => code as number | null);
	cleanups.push(async () => {
		child.kill("SIGKILL");
		await exit;
	});
	return {
		child,
		exit,
		output: () => output,
		async seen(text: string) {
			while (!output.includes(text))
				await Promise.race([
					once(child.stdout, "data"),
					exit.then(() => {
						throw new Error(`Exited before "${text}": ${output}`);
					}),
				]);
		},
	};
}

/** Holds each session_start in a daemon started with `env` until the test answers its connection. */
async function openGate(agent: string) {
	const sockets = new Set<Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("error", allowClientGone);
	});
	const connections = on(server, "connection");
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(async () => {
		for (const socket of sockets) if (!socket.writableEnded) socket.end("go");
		server.close();
	});
	put(
		join(agent, "extensions", "gate.js"),
		`import { once } from "node:events";
import net from "node:net";
export default (pi) => pi.on("session_start", async () => {
	if (!process.env.FIXTURE_HOLD) return;
	const socket = net.createConnection(Number(process.env.FIXTURE_HOLD), "127.0.0.1");
	await once(socket, "data");
	socket.end();
});`,
	);
	return {
		env: { FIXTURE_HOLD: String((server.address() as AddressInfo).port) },
		held: async (command: ReturnType<typeof follow>) =>
			(await Promise.race([
				connections.next().then(({ value }) => value[0]),
				command.exit.then(() => {
					throw new Error(`Exited before a session was held: ${command.output()}`);
				}),
			])) as Socket,
	};
}
