import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { ENV_AGENT_DIR, ModelRuntime, main, SessionManager } from "@earendil-works/pi-coding-agent";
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

const binEntry = fileURLToPath(new URL("../../../node_modules/.bin/pi-agent", import.meta.url));
const buildVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function put(path: string, data: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
}

function launch(args: string[], extra: NodeJS.ProcessEnv = {}, input = "") {
	const cwd = join(dir, "project");
	mkdirSync(cwd, { recursive: true });
	return spawnSync(process.execPath, [binEntry, ...args], {
		cwd,
		env: { PATH: process.env.PATH, USER: process.env.USER, TMPDIR: process.env.TMPDIR, HOME: dir, ...extra },
		encoding: "utf8",
		input,
		timeout: 10_000,
	});
}

function successful(args: string[], env?: NodeJS.ProcessEnv, input?: string): string {
	const result = launch(args, env, input);
	expect(result.status, result.error?.message ?? result.stderr).toBe(0);
	return result.stdout;
}

function seedModel(agent: string): void {
	put(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl: "http://127.0.0.1:1/v1",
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

function commands(env: NodeJS.ProcessEnv, args: string[] = []): string[] {
	const out = successful(
		["--mode", "rpc", "--no-session", "--model", "fixture-model", ...args],
		env,
		'{"type":"get_commands","id":"commands"}\n',
	);
	const row = out
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.find((event) => event.id === "commands");
	expect(row).toMatchObject({ success: true });
	return row.data.commands.map((entry: { name: string }) => entry.name);
}

function filesUnder(root: string): string[] {
	if (!existsSync(root)) return [];
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((file) => file.isFile())
		.map((file) => relative(root, join(file.parentPath, file.name)))
		.sort();
}

function snapshot(root: string): Record<string, string> {
	return Object.fromEntries(filesUnder(root).map((file) => [file, readFileSync(join(root, file), "utf8")]));
}

function assertPreserved(root: string, before: Record<string, string>, created: string[] = []): void {
	const after = snapshot(root);
	for (const file of created) delete after[file];
	expect(after).toEqual(before);
}

function startDaemon(env: NodeJS.ProcessEnv, options: string[] = []): void {
	expect(JSON.parse(successful([...options, "daemon", "start"], env))).toMatchObject({ pid: expect.any(Number) });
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

describe("Given the installed pi-agent command and a disposable home", () => {
	it.each(["unset", "legacy"])("AC-21/22: uses the product socket and real worker with %s overrides", (mode) => {
		const shared = join(dir, ".prime", "agent");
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
				? { PRIME_AGENT_CODING_AGENT_DIR: join(dir, "old-agent"), PRIME_AGENT_HOME: join(dir, "old-home") }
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
			const shared = mode === "flag wins" ? join(dir, "selected-agent") : join(dir, ".prime", "agent");
			const product = mode === "product home" ? join(dir, "selected-product") : join(dir, ".pi-agent");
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
			const opened = JSON.parse(successful(["daemon", "create", "--model", "fixture-model"], env));
			expect(opened.sessionPath).toContain(`${env.PI_AGENT_CODING_AGENT_SESSION_DIR ?? join(product, "sessions")}/`);
			expect(statSync(join(product, "daemon", "sdk-v1.sock")).isSocket()).toBe(true);
			expect(existsSync(decoy)).toBe(false);
			expect(existsSync(join(shared, "daemon"))).toBe(false);
		},
	);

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

	it.each(["PI_AGENT_HOME", "PI_AGENT_CODING_AGENT_DIR", "PI_AGENT_MODELS_FILE", "PI_AGENT_MCP_CONFIG"])(
		"AC-22: refuses invalid %s before opening either default store",
		(variable) => {
			const productHome = join(dir, ".pi-agent");
			const input = join(dir, "invalid");
			if (variable === "PI_AGENT_HOME" || variable === "PI_AGENT_CODING_AGENT_DIR") put(input, "not a directory");
			for (const args of [
				["daemon", "start"],
				["--mode", "rpc"],
			]) {
				const result = launch(args, { [variable]: input });
				expect(result.status).toBe(1);
				expect(result.stderr).toContain(variable);
				expect(existsSync(productHome)).toBe(false);
			}
		},
	);
	it.each(["models", "auth", "mcp", "extensions", "skills", "settings", "mesh"])(
		"AC-22: native consumer selects the independent %s override instead of the default",
		(mode) => {
			const shared = join(dir, ".prime", "agent");
			const alternate = join(dir, "override");
			const file = join(alternate, `${mode}.json`);
			seedModel(shared);
			if (mode === "models") {
				seedModel(alternate);
				put(join(shared, "models.json"), "{}");
				extensionAt(join(shared, "extensions"), "native-extension");
				expect(commands({ PI_AGENT_MODELS_FILE: file })).toContain("native-extension");
				startDaemon({ PI_AGENT_MODELS_FILE: file });
				expect(JSON.parse(successful(["daemon", "create", "--model", "fixture-model"])).sessionPath).toContain(
					".pi-agent/sessions/",
				);
			} else if (mode === "auth") {
				put(file, '{"openai":{"type":"api_key","key":"fixture"}}');
				const status = successful(["auth", "check", "--provider", "openai", "--json"], {
					PI_AGENT_AUTH_FILE: file,
				});
				expect(JSON.parse(status)).toMatchObject({ status: "ready", provider: "openai" });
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
			} else if (mode === "settings") {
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
			} else {
				put(join(alternate, "mesh.json"), "marked malformed mesh");
				const executable = join(dir, "bin", "cotal");
				put(executable, "#!/bin/sh\nexit 91\n");
				chmodSync(executable, 0o700);
				const env = { PATH: `${dirname(executable)}${delimiter}${process.env.PATH}`, PI_AGENT_MESH_DIR: alternate };
				startDaemon(env);
				expect(JSON.parse(successful(["daemon", "status"], env))).toMatchObject({
					agentMessageTransport: "cotal",
					meshError: expect.any(String),
				});
			}
		},
	);

	it("AC-22: interactive changelog progress stays private and a notice is not repeated", () => {
		const shared = join(dir, ".prime", "agent");
		const settings = join(shared, "settings.json");
		const original = '{"collapseChangelog":true}\n';
		put(settings, original);
		const markers = join(dir, ".pi-agent", "changelog-versions.json");
		const python = fileURLToPath(new URL("../runtime/.venv/bin/python", import.meta.url));
		const terminal = `
import errno, os, pty, struct, sys, termios, fcntl
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 120, 0, 0))
try:
    while True:
        data = os.read(fd, 65536)
        if not data:
            break
        sys.stdout.buffer.write(data)
except OSError as error:
    if error.errno != errno.EIO:
        raise
finally:
    os.close(fd)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
		const cwd = join(dir, "project");
		mkdirSync(cwd);
		const runInteractive = () =>
			spawnSync(python, ["-c", terminal, process.execPath, binEntry, "--no-approve"], {
				cwd,
				env: {
					PATH: process.env.PATH,
					USER: process.env.USER,
					HOME: dir,
					TMPDIR: dir,
					TERM: "xterm-256color",
					PI_STARTUP_BENCHMARK: "1",
				},
				encoding: "utf8",
				timeout: 10_000,
			});
		const first = runInteractive();
		expect(first.status, first.error?.message ?? first.stdout + first.stderr).toBe(0);
		expect(readFileSync(settings, "utf8")).toBe(original);
		expect(JSON.parse(readFileSync(markers, "utf8"))).toMatchObject({ lastChangelogVersion: buildVersion });
		put(markers, '{"lastChangelogVersion":"0.0.1"}');
		const upgraded = runInteractive();
		expect(upgraded.status, upgraded.error?.message ?? upgraded.stdout + upgraded.stderr).toBe(0);
		expect(upgraded.stdout).toContain("Updated to v");
		const second = runInteractive();
		expect(second.status, second.error?.message ?? second.stdout + second.stderr).toBe(0);
		expect(second.stdout).not.toContain("Updated to v");
		expect(readFileSync(settings, "utf8")).toBe(original);
	});
});
