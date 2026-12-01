import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { ENV_AGENT_DIR, ModelRuntime, main } from "@earendil-works/pi-coding-agent";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";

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
const cleanups: Array<() => Promise<void>> = [];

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
		if (dispatcher !== initial) await dispatcher.destroy();
		await initial.destroy();
		while (cleanups.length) await cleanups.pop()!();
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
