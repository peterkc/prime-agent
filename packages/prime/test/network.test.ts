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
import {
	createEventBus,
	createExtensionRuntime,
	DefaultPackageManager,
	ENV_AGENT_DIR,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getClientIdentity } from "../../coding-agent/src/core/client-identity.ts";
import { loadExtensionFromFactory } from "../../coding-agent/src/core/extensions/loader.ts";
import { refreshModelCatalogs } from "../../coding-agent/src/modes/interactive/model-catalog-refresh.ts";
import { ensureTool } from "../../coding-agent/src/utils/tools-manager.ts";
import { checkForNewPiVersion } from "../../coding-agent/src/utils/version-check.ts";
import { run } from "../src/cli.ts";
import ipython from "../src/ipython.ts";
import { applyNetworkDefault } from "../src/network.ts";

const scenarios = [
	{ network: undefined, inherited: undefined, offline: true },
	{ network: undefined, inherited: "0", offline: true },
	{ network: "on", inherited: undefined, offline: false },
	{ network: "on", inherited: "0", offline: false },
	{ network: "on", inherited: "1", offline: true },
	{ network: "on", inherited: "YES", offline: true },
];
const cleanups: (() => Promise<void>)[] = [];
const originalDispatcher = getGlobalDispatcher();
const originalCertificates = tls.getCACertificates("default");
const originalTitle = process.title;
const originalPath = process.env.PATH;
const originalEmitWarning = process.emitWarning;
let dir: string;
let agentDir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "prime-network-"));
	agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv("PATH", dir);
	vi.stubEnv("PRIME_AGENT_ORIGINAL_PI_OFFLINE", undefined);
	vi.stubEnv("PI_SKIP_VERSION_CHECK", undefined);
	vi.stubEnv("PI_CODING_AGENT", undefined);
	vi.stubEnv("AI_AGENT", undefined);
	for (const key of ["http_proxy", "https_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"])
		vi.stubEnv(key, undefined);
	for (const name of [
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
	] as const)
		vi.stubGlobal(name, globalThis[name]);
});

afterEach(async () => {
	try {
		const dispatcher = getGlobalDispatcher();
		setGlobalDispatcher(originalDispatcher);
		if (dispatcher !== originalDispatcher) await dispatcher.destroy();
		while (cleanups.length) await cleanups.pop()!();
	} finally {
		tls.setDefaultCACertificates(originalCertificates);
		process.title = originalTitle;
		process.emitWarning = originalEmitWarning;
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true, force: true });
	}
});

function setScenario(scenario: (typeof scenarios)[number]): void {
	vi.stubEnv("PRIME_AGENT_NETWORK", scenario.network);
	vi.stubEnv("PI_OFFLINE", scenario.inherited);
}

async function listen(server: http.Server | https.Server): Promise<number> {
	const sockets = new Set<Socket>();
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	cleanups.push(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return (server.address() as AddressInfo).port;
}

async function managementFixture() {
	const key = join(dir, "key.pem");
	const cert = join(dir, "cert.pem");
	const config = join(dir, "openssl.cnf");
	writeFileSync(
		config,
		"[req]\ndistinguished_name=dn\nx509_extensions=extensions\nprompt=no\n[dn]\nCN=pi.dev\n[extensions]\nsubjectAltName=DNS:pi.dev,DNS:github.com\n",
	);
	execFileSync(
		"openssl",
		["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-config", config, "-keyout", key, "-out", cert],
		{ stdio: "ignore", env: { ...process.env, PATH: originalPath } },
	);
	tls.setDefaultCACertificates([...originalCertificates, readFileSync(cert, "utf8")]);
	vi.stubEnv("NODE_EXTRA_CA_CERTS", cert);
	const requests: string[] = [];
	let catalogStarted!: () => void;
	const catalog = new Promise<void>((resolve) => {
		catalogStarted = resolve;
	});
	const port = await listen(
		https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
			requests.push(req.url ?? "");
			res.setHeader("content-type", "application/json");
			if (req.url === "/api/latest-version") res.end(JSON.stringify({ version: VERSION }));
			else if (req.url?.startsWith("/api/models/providers/")) {
				catalogStarted();
				res.end("[]");
			} else {
				res.statusCode = 404;
				res.end();
			}
		}),
	);
	const proxy = http.createServer((_req, res) => {
		res.statusCode = 403;
		res.end();
	});
	proxy.on("connect", (req, client, head) => {
		if (req.url !== "pi.dev:443" && req.url !== "github.com:443") {
			client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		// Always terminate at the local fixture; never connect to an external host.
		const upstream = net.connect(port, "127.0.0.1", () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			client.pipe(upstream).pipe(client);
		});
		upstream.on("error", () => client.destroy());
		client.on("error", () => upstream.destroy());
		client.on("close", () => upstream.destroy());
	});
	const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
	vi.stubEnv("HTTP_PROXY", proxyUrl);
	vi.stubEnv("HTTPS_PROXY", proxyUrl);
	vi.stubEnv("NO_PROXY", "127.0.0.1");
	return { requests, catalog };
}

function configureModels(
	provider: string,
	baseUrl: string,
	headers?: Record<string, string>,
	modelHeaders?: Record<string, string>,
) {
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[provider]: {
					baseUrl,
					api: "openai-completions",
					apiKey: "test-key",
					headers,
					models: [{ id: "local-model", headers: modelHeaders }],
				},
			},
		}),
	);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off" }));
}

async function cli(args: string[], input = "", waitFor?: Promise<void>) {
	const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), ...args], {
		cwd: dir,
		env: { ...process.env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	const closed = once(child, "close");
	cleanups.push(async () => {
		if (child.exitCode === null && child.signalCode === null) {
			// The test runner bounds the wait; never wait on graceful shutdown after a failed test.
			child.kill("SIGKILL");
		}
		await closed;
	});
	if (waitFor) {
		child.stdin.write(input);
		await Promise.race([waitFor, closed]);
		child.stdin.end();
	} else child.stdin.end(input);
	const [code] = await closed;
	return { code, stdout, stderr };
}

async function modelFixture(tool?: "find" | "grep") {
	const headers: http.IncomingHttpHeaders[] = [];
	const port = await listen(
		http.createServer((req, res) => {
			headers.push(req.headers);
			req.resume();
			const call = tool && headers.length === 1;
			const chunk = {
				id: "test",
				object: "chat.completion.chunk",
				created: 0,
				model: "local-model",
				choices: [
					{
						index: 0,
						delta: call
							? {
									tool_calls: [
										{
											index: 0,
											id: "call_test",
											type: "function",
											function: { name: tool, arguments: JSON.stringify({ pattern: "test" }) },
										},
									],
								}
							: { content: "done" },
						finish_reason: call ? "tool_calls" : "stop",
					},
				],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			};
			res.setHeader("content-type", "text/event-stream");
			res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
		}),
	);
	return { headers, url: `http://127.0.0.1:${port}/v1` };
}

const modelArgs = ["--no-session", "--model", "local-model"];

describe("AC-17 management network", () => {
	it.each(scenarios)("interactive startup: $network / $inherited", async (scenario) => {
		setScenario(scenario);
		const fixture = await managementFixture();
		configureModels("openai", "http://127.0.0.1:9/v1");
		const npm = join(dir, "npm.cjs");
		const commandLog = join(dir, "npm.log");
		writeFileSync(
			npm,
			`const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(commandLog)}, process.argv.slice(2).join(' ')+'\\n'); if (process.argv.includes('view')) console.log(JSON.stringify('2.0.0')); else process.exitCode = 1;`,
		);
		writeFileSync(commandLog, "");
		const installed = join(agentDir, "npm", "node_modules", "example");
		mkdirSync(installed, { recursive: true });
		writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
		const settingsManager = SettingsManager.inMemory({
			packages: ["npm:example", "npm:missing-package"],
			npmCommand: [process.execPath, npm],
		});
		await run([], async () => {
			expect(process.env.PI_OFFLINE).toBe(
				scenario.network === undefined ? "1" : scenario.offline ? scenario.inherited : undefined,
			);
			const runtime = await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
			});
			await refreshModelCatalogs(runtime, AbortSignal.timeout(10_000));
			await checkForNewPiVersion(VERSION);
			await ensureTool("fd");
			await ensureTool("rg");
			const manager = new DefaultPackageManager({ cwd: dir, agentDir, settingsManager });
			expect((await manager.checkForAvailableUpdates()).map((update) => update.displayName)).toEqual(
				scenario.offline ? [] : ["example"],
			);
			await manager.resolve();
		});
		for (const filter of ["/api/latest-version", "/api/models/providers/", "/sharkdp/fd/", "/BurntSushi/ripgrep/"]) {
			expect(
				fixture.requests.some((url) => url.includes(filter)),
				filter,
			).toBe(!scenario.offline);
		}
		const npmCalls = readFileSync(commandLog, "utf8");
		expect(npmCalls.includes("view example")).toBe(!scenario.offline);
		expect(npmCalls.includes("install") && npmCalls.includes("missing-package")).toBe(!scenario.offline);
	});

	it.each(scenarios)("RPC startup: $network / $inherited", async (scenario) => {
		setScenario(scenario);
		const fixture = await managementFixture();
		configureModels("openai", "http://127.0.0.1:9/v1");
		const result = await cli(
			["--mode", "rpc", ...modelArgs],
			'{"id":"state","type":"get_state"}\n',
			scenario.offline ? undefined : fixture.catalog,
		);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain('"command":"get_state"');
		expect((result.stdout + result.stderr).includes("PRIME_AGENT_NETWORK=on")).toBe(scenario.offline);
		expect(fixture.requests.some((url) => url.startsWith("/api/models/providers/"))).toBe(!scenario.offline);
	});

	it.each(scenarios.flatMap((scenario) => (["find", "grep"] as const).map((tool) => ({ ...scenario, tool }))))(
		"print $tool: $network / $inherited",
		async (scenario) => {
			setScenario(scenario);
			const fixture = await managementFixture();
			const model = await modelFixture(scenario.tool);
			configureModels("local", model.url);
			const result = await cli(["--print", ...modelArgs, "--tools", scenario.tool, "test"]);
			expect(result.code, result.stderr).toBe(0);
			expect(model.headers).toHaveLength(2);
			expect(
				fixture.requests.some((url) =>
					url.includes(scenario.tool === "find" ? "/sharkdp/fd/" : "/BurntSushi/ripgrep/"),
				),
			).toBe(!scenario.offline);
			expect(result.stderr.split("PRIME_AGENT_NETWORK=on").length - 1).toBe(scenario.offline ? 1 : 0);
		},
	);

	it.each([["fd"], ["rg"], ["fd", "rg"], ["fdfind", "rg"]].map((present) => ({ present })))(
		"startup notice with PATH tools $present",
		async ({ present }) => {
			vi.stubEnv("PRIME_AGENT_NETWORK", undefined);
			vi.stubEnv("PI_OFFLINE", undefined);
			for (const tool of present) writeFileSync(join(dir, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			const model = await modelFixture();
			configureModels("local", model.url);
			const result = await cli(["--print", ...modelArgs, "test"]);
			expect(result.code, result.stderr).toBe(0);
			expect(result.stderr.split("PRIME_AGENT_NETWORK=on").length - 1).toBe(present.length === 1 ? 1 : 0);
		},
	);

	it("explicit --offline wins over network opt-in", async () => {
		vi.stubEnv("PRIME_AGENT_NETWORK", "on");
		vi.stubEnv("PI_OFFLINE", "0");
		const fixture = await managementFixture();
		const model = await modelFixture("find");
		configureModels("local", model.url);
		const result = await cli(["--print", "--offline", ...modelArgs, "--tools", "find", "test"]);
		expect(result.code, result.stderr).toBe(0);
		expect(model.headers).toHaveLength(2);
		expect(fixture.requests).toEqual([]);
		expect(result.stderr.split("PRIME_AGENT_NETWORK=on").length - 1).toBe(1);
	});

	it.each([
		{ argv: ["kernel", "setup"], inherited: undefined },
		{ argv: ["--agent-dir", "setup-agent", "kernel", "setup"], inherited: "0" },
	])(
		"explicit kernel setup $argv inherits PI_OFFLINE=$inherited without a Prime default",
		async ({ argv, inherited }) => {
			vi.stubEnv("PRIME_AGENT_NETWORK", undefined);
			vi.stubEnv("PI_OFFLINE", inherited);
			const log = join(dir, "uv.env");
			writeFileSync(
				join(dir, "uv"),
				`#!/bin/sh\nprintf '%s\\n' "\${PI_OFFLINE-unset}" "\${PRIME_AGENT_ORIGINAL_PI_OFFLINE+x}" > '${log}'\n`,
				{ mode: 0o700 },
			);
			const result = await cli(argv);
			expect(result.code, result.stderr).toBe(0);
			expect(readFileSync(log, "utf8").split("\n")).toEqual([inherited ?? "unset", "", ""]);
		},
	);

	it.each(scenarios)("explicit update --models: $network / $inherited", async (scenario) => {
		setScenario(scenario);
		const fixture = await managementFixture();
		configureModels("openai", "http://127.0.0.1:9/v1");
		const result = await cli(["update", "--models"]);
		expect(result.code, result.stderr).toBe(0);
		expect(fixture.requests.some((url) => url.startsWith("/api/models/providers/"))).toBe(true);
	});

	it.each(
		[
			["install"],
			["remove"],
			["uninstall"],
			["update"],
			["update", "--extensions"],
			["auth", "login"],
			["--agent-dir", "agent", "update"],
		].flatMap((argv) => [undefined, "0", "1"].map((inherited) => ({ argv, inherited }))),
	)("explicit command $argv preserves $inherited", async ({ argv, inherited }) => {
		vi.stubEnv("PRIME_AGENT_NETWORK", undefined);
		vi.stubEnv("PI_OFFLINE", inherited);
		await run(argv, async () => expect(process.env.PI_OFFLINE).toBe(inherited));
	});

	it.each(["1", "true", "ON"])("network requires exact on, not %s", async (network) => {
		vi.stubEnv("PRIME_AGENT_NETWORK", network);
		vi.stubEnv("PI_OFFLINE", undefined);
		await run([], async () => expect(process.env.PI_OFFLINE).toBe("1"));
	});

	it.each(
		[
			["auth", "logout"],
			["kernel", "start"],
			["-p", "update"],
			["--", "update"],
			["--agent-dir", "update"],
		].map((argv) => ({ argv })),
	)("non-network arguments $argv stay offline", async ({ argv }) => {
		vi.stubEnv("PRIME_AGENT_NETWORK", undefined);
		vi.stubEnv("PI_OFFLINE", undefined);
		await run(argv, async () => expect(process.env.PI_OFFLINE).toBe("1"));
	});

	it("explicit command retains false-like offline value even with opt-in", async () => {
		vi.stubEnv("PRIME_AGENT_NETWORK", "on");
		vi.stubEnv("PI_OFFLINE", "0");
		await run(["install"], async () => expect(process.env.PI_OFFLINE).toBe("0"));
	});

	it.each([undefined, "0", "1"].flatMap((inherited) => ["update", "opt-in"].map((mode) => ({ inherited, mode }))))(
		"nested $mode restores user offline value $inherited",
		async ({ inherited, mode }) => {
			vi.stubEnv("PRIME_AGENT_NETWORK", undefined);
			vi.stubEnv("PI_OFFLINE", inherited);
			await run([], async () => {
				expect(process.env.PI_OFFLINE).toBe("1");
				if (mode === "opt-in") vi.stubEnv("PRIME_AGENT_NETWORK", "on");
				applyNetworkDefault(mode === "update" ? ["update"] : []);
				expect(process.env.PI_OFFLINE).toBe(mode === "opt-in" && inherited === "0" ? undefined : inherited);
			});
		},
	);

	it.each(["true", "0", ""])("nested Prime keeps a newer user value '%s' and drops the marker", async (newer) => {
		vi.stubEnv("PRIME_AGENT_NETWORK", undefined);
		vi.stubEnv("PI_OFFLINE", undefined);
		await run([], async () => {
			expect(process.env.PRIME_AGENT_ORIGINAL_PI_OFFLINE).toBe("");
			process.env.PI_OFFLINE = newer;
			applyNetworkDefault(["update"]);
			expect(process.env.PI_OFFLINE).toBe(newer);
			expect(process.env.PRIME_AGENT_ORIGINAL_PI_OFFLINE).toBeUndefined();
		});
	});

	it("startup notice recognizes managed fd and rg outside PATH", async () => {
		vi.stubEnv("PRIME_AGENT_NETWORK", undefined);
		vi.stubEnv("PI_OFFLINE", undefined);
		mkdirSync(join(agentDir, "bin"));
		for (const tool of ["fd", "rg"])
			writeFileSync(join(agentDir, "bin", tool + (process.platform === "win32" ? ".exe" : "")), "", { mode: 0o755 });
		const model = await modelFixture();
		configureModels("local", model.url);
		const result = await cli(["--print", ...modelArgs, "test"]);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stderr).not.toContain("PRIME_AGENT_NETWORK=on");
	});
});

const configuredHeaders = {
	"hTtP-ReFeReR": "https://example.invalid",
	"uSeR-aGeNt": "custom-agent",
	"X-oPeNrOuTeR-TiTlE": "Custom title",
	"X-OpenRouter-CaTeGoRiEs": "custom-category",
	"X-Billing-Invoke-Origin": "custom-origin",
	"X-OpenCode-Client": "custom-client",
};

async function identityRunner(models: ModelRuntime): Promise<ExtensionRunner> {
	const runtime = createExtensionRuntime();
	const extension = await loadExtensionFromFactory(ipython, dir, createEventBus(), runtime);
	return new ExtensionRunner([extension], runtime, dir, SessionManager.inMemory(), new ModelRegistry(models));
}

describe("AC-18 provider identity", () => {
	it.each([
		{ label: "no headers", input: {} },
		{ label: "configured headers", input: configuredHeaders },
	])("registered handler leaves User-Agent unchanged with $label", async ({ input }) => {
		const models = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
		const runner = await identityRunner(models);
		const output = await runner.emitBeforeProviderHeaders({ ...input });
		const userAgent = (headers: Readonly<Record<string, string | null>>) =>
			Object.entries(headers).filter(([name]) => name.toLowerCase() === "user-agent");
		expect(userAgent(output)).toEqual(userAgent(input));
		if (input === configuredHeaders) expect(output).toEqual(configuredHeaders);
		else expect(Object.values(output)).toEqual([null, null, null, null, null]);
	});

	it.each(
		["openrouter", "nvidia", "opencode", "local"].flatMap((provider) =>
			[undefined, "provider", "model"].map((configured) => ({ provider, configured })),
		),
	)("$provider configured headers: $configured", async ({ provider, configured }) => {
		vi.stubEnv("PRIME_AGENT_NETWORK", undefined);
		vi.stubEnv("PI_OFFLINE", undefined);
		const model = await modelFixture();
		configureModels(
			provider,
			model.url,
			configured === "provider" ? configuredHeaders : undefined,
			configured === "model" ? configuredHeaders : undefined,
		);
		const models = await ModelRuntime.create({ modelsPath: join(agentDir, "models.json"), allowModelNetwork: false });
		const runner = await identityRunner(models);
		const selected = models.getModel(provider, "local-model");
		expect(selected).toBeDefined();
		// The SDK passes this same identity and header transform to ModelRuntime (core/sdk.ts).
		const result = await models.completeSimple(
			selected!,
			{ messages: [{ role: "user", content: "test", timestamp: Date.now() }] },
			{
				identity: getClientIdentity(),
				transformHeaders: (headers) => runner.emitBeforeProviderHeaders(headers),
			},
		);
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(result.content).toContainEqual({ type: "text", text: "done" });
		expect(model.headers).toHaveLength(1);
		const headers = model.headers[0];
		const piUserAgent = `pi/${VERSION} (${process.platform}; node/${process.version}; ${process.arch})`;
		for (const [name, value] of Object.entries(configuredHeaders)) {
			const key = name.toLowerCase();
			expect(headers[key], name).toBe(configured ? value : key === "user-agent" ? piUserAgent : undefined);
		}
	});
});
