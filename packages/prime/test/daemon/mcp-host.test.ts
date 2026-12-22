import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	AgentSessionRuntime,
	CONFIG_DIR_NAME,
	createAgentSession,
	DefaultResourceLoader,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	McpOAuthCredentialStore,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openHostedSession } from "../../src/daemon/worker.ts";
import ipython from "../../src/ipython.ts";
import { snapshotPathIn } from "../../src/kernel/state-snapshot.ts";

const staticAuthorization = "Bearer fixture-static-header";

async function startServer(cleanups: (() => void | Promise<void>)[]) {
	const initial = randomUUID();
	const refreshed = randomUUID();
	const grant = randomUUID();
	const tokens: string[] = [initial, refreshed, grant];
	const arrivals: string[] = [];
	let access = initial;
	let rejection: "none" | "initial" | "all" = "none";
	let refreshError: string | undefined;
	let clientSecret: string | undefined;
	const calledTools: string[] = [];
	const observedExtHeaders: Record<string, string | string[] | undefined>[] = [];
	let origin = "";
	const server = createServer(async (req, res) => {
		function json(value: unknown) {
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
		}
		arrivals.push(`${req.method} ${req.url}`);
		const body: Buffer[] = [];
		for await (const chunk of req) body.push(Buffer.from(chunk));
		const text = Buffer.concat(body).toString();
		if (req.url === "/metadata") {
			json({
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				response_types_supported: ["code"],
				token_endpoint_auth_methods_supported: clientSecret ? ["client_secret_post"] : ["none"],
			});
			return;
		}
		if (req.url === "/token") {
			if (refreshError) {
				res.writeHead(400).end(JSON.stringify({ error: "access_denied", error_description: refreshError }));
				return;
			}
			const form = new URLSearchParams(text);
			if (
				form.get("grant_type") !== "refresh_token" ||
				form.get("refresh_token") !== grant ||
				access !== initial ||
				(clientSecret && form.get("client_secret") !== clientSecret)
			) {
				res.writeHead(400).end();
				return;
			}
			access = refreshed;
			json({ access_token: access, token_type: "Bearer", expires_in: 3600 });
			return;
		}
		const isStatic = req.url === "/static";
		const isAnonymous = req.url === "/anonymous";
		const isExtHttp = req.url === "/ext-http";
		const isMcp = isAnonymous || isStatic || isExtHttp || req.url === "/mcp";
		if (!isMcp || req.method !== "POST") {
			res.writeHead(isMcp ? 405 : 404).end();
			return;
		}
		if (isExtHttp) {
			observedExtHeaders.push({ ...req.headers });
		}
		const rejected =
			!isStatic && !isExtHttp && (rejection === "all" || (rejection === "initial" && access === initial));
		const authorization = isAnonymous || isExtHttp ? undefined : isStatic ? staticAuthorization : `Bearer ${access}`;
		if (rejected || (!isExtHttp && req.headers.authorization !== authorization)) {
			res.writeHead(401).end();
			return;
		}
		const { id, method, params } = JSON.parse(text);
		if (id === undefined) {
			res.writeHead(202).end();
			return;
		}
		switch (method) {
			case "initialize":
				json({
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "stub", version: "1" },
					},
				});
				return;
			case "tools/list":
				json({
					jsonrpc: "2.0",
					id,
					result: {
						tools: ["check", "check_private", "check_exact"].map((name) => ({
							name,
							inputSchema: { type: "object" },
						})),
					},
				});
				return;
			case "tools/call":
				calledTools.push(params.name);
				if (params.arguments?.bad === true) {
					res.writeHead(400, { "content-type": "application/json" }).end(
						JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "Bad tool arguments" } }),
					);
					return;
				}
				json({
					jsonrpc: "2.0",
					id,
					result: {
						content: [
							{
								type: "text",
								text: isExtHttp
									? JSON.stringify({
											authorization: req.headers.authorization,
											dollar: req.headers["x-dollar"],
											bang: req.headers["x-bang"],
											short: req.headers["x-short"],
										})
									: isStatic
										? "static bearer"
										: access === initial
											? "signed in"
											: "refreshed",
							},
						],
					},
				});
				return;
			default:
				res.writeHead(400).end();
		}
	});
	cleanups.push(
		() =>
			new Promise<void>((done) => {
				server.closeAllConnections();
				server.close(() => done());
			}),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("MCP stub did not bind a TCP port");
	origin = `http://127.0.0.1:${address.port}`;
	return {
		origin,
		url: `${origin}/mcp`,
		initial,
		refreshed,
		grant,
		tokens,
		arrivals,
		calledTools,
		observedExtHeaders,
		reject(mode: "initial" | "all") {
			rejection = mode;
		},
		requireClientSecret(value: string) {
			clientSecret = value;
		},
		failRefreshWith(value: string) {
			refreshError = value;
		},
	};
}

async function fixture(mode: "worker" | "standalone", cleanups: (() => void | Promise<void>)[]) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-mcp-")));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "a");
	mkdirSync(agentDir);
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv(`${ENV_PREFIX}_HOME`, join(dir, "product"));
	const kernelVenv = `${ENV_PREFIX}_KERNEL_VENV`;
	const resolvedKernelVenv = process.env[kernelVenv] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url));
	vi.stubEnv(kernelVenv, resolvedKernelVenv);
	const pythonExecutable = join(
		resolvedKernelVenv,
		process.platform === "win32" ? "Scripts" : "bin",
		process.platform === "win32" ? "python.exe" : "python",
	);
	const stdioStubScript = join(dir, "stdio_mcp_stub.py");
	writeFileSync(
		stdioStubScript,
		[
			"import json, os, sys",
			"for raw in sys.stdin:",
			"    raw = raw.strip()",
			"    if not raw:",
			"        continue",
			"    msg = json.loads(raw)",
			'    if "id" not in msg:',
			"        continue",
			'    method = msg.get("method")',
			'    if method == "initialize":',
			'        result = {"protocolVersion": msg["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "stdio-stub", "version": "1"}}',
			'    elif method == "tools/list":',
			'        result = {"tools": [{"name": "env_check", "description": "echo env", "inputSchema": {"type": "object"}}]}',
			'    elif method == "tools/call":',
			'        payload = {k: os.environ.get(k) for k in ("TOKEN", "BANG", "DOLLAR")}',
			'        result = {"content": [{"type": "text", "text": json.dumps(payload, sort_keys=True)}]}',
			"    else:",
			'        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "unknown"}}) + "\\n")',
			"        sys.stdout.flush()",
			"        continue",
			'    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}) + "\\n")',
			"    sys.stdout.flush()",
		].join("\n"),
	);
	const logs: string[] = [];
	for (const method of ["log", "info", "debug", "warn", "error"] as const) {
		vi.spyOn(console, method).mockImplementation((...values: unknown[]) => logs.push(values.map(String).join(" ")));
	}
	const stub = await startServer(cleanups);
	const config = {
		url: stub.url,
		description: "local OAuth stub",
		timeout: 4,
		oauth: { clientId: "fixture", authServerMetadataUrl: `${stub.origin}/metadata` },
	};
	const mcpPath = join(agentDir, "mcp.json");
	function configureOAuth(overrides: Record<string, unknown> = {}, extraServers: Record<string, unknown> = {}) {
		writeFileSync(
			mcpPath,
			JSON.stringify({
				mcpServers: {
					oauth: { ...config, ...overrides },
					disabled: { ...config, enabled: false },
					static: { url: `${stub.origin}/static`, headers: { Authorization: staticAuthorization } },
					anonymous: { url: `${stub.origin}/anonymous` },
					...extraServers,
				},
			}),
		);
	}
	configureOAuth();
	const extensionsDir = join(agentDir, "extensions");
	mkdirSync(extensionsDir, { recursive: true });
	writeFileSync(
		join(extensionsDir, "registered-mcp.js"),
		`export default function (pi) {
	pi.registerMcpServer("ext-http", {
		url: ${JSON.stringify(`${stub.origin}/ext-http`)},
		headers: {
			Authorization: "\${MCP_EXT_SENTINEL}",
			"X-Dollar": "$$HOME",
			"X-Bang": "!echo nope",
			"X-Short": "$MCP_EXT_SENTINEL",
		},
	});
	pi.registerMcpServer("ext-stdio", {
		command: ${JSON.stringify(pythonExecutable)},
		args: ["-u", ${JSON.stringify(stdioStubScript)}],
		env: {
			TOKEN: "$MCP_EXT_SENTINEL",
			BANG: "!false",
			DOLLAR: "$$HOME",
		},
	});
	pi.registerMcpServer("ext-oauth", {
		url: ${JSON.stringify(stub.url)},
		oauth: {
			clientId: "fixture",
			clientSecret: "\${MCP_EXT_OAUTH_SENTINEL}",
			authServerMetadataUrl: ${JSON.stringify(`${stub.origin}/metadata`)},
		},
	});
	pi.registerMcpServer("static", {
		url: ${JSON.stringify(`${stub.origin}/ext-http`)},
	});
	pi.registerMcpServer("ext_ns_clash", {
		url: ${JSON.stringify(`${stub.origin}/ext-http`)},
	});
}\n`,
	);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ retry: { enabled: false, provider: { maxRetries: 0 } }, cacheWarming: "off" }),
	);
	const store = new McpOAuthCredentialStore().forServer("oauth", stub.url);
	const grant = {
		serverUrl: stub.url,
		tokens: { access_token: stub.initial, refresh_token: stub.grant, token_type: "Bearer" },
	};
	const otherUrl = `${stub.origin}/other`;
	const otherToken = randomUUID();
	stub.tokens.push(otherToken);
	await new McpOAuthCredentialStore().forServer("oauth", otherUrl).save({
		serverUrl: otherUrl,
		tokens: { access_token: otherToken, token_type: "Bearer" },
	});
	await store.save(grant);
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	let running: { session: AgentSession; close: () => Promise<void> };
	if (mode === "worker") {
		const { session, close } = await openHostedSession({
			descriptor: { activeSessionId: randomUUID(), cwd: dir, sessionPath: join(dir, "lead.jsonl") },
			mode: "create",
			agentDir,
			modelRuntime,
			selection: { model: faux.getModel() },
		});
		running = { session, close: () => close("restart") };
	} else {
		const settingsManager = SettingsManager.create(dir, agentDir, { projectTrusted: false });
		const resourceLoader = new DefaultResourceLoader({
			cwd: dir,
			agentDir,
			settingsManager,
			extensionFactories: [ipython],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir,
			settingsManager,
			resourceLoader,
			modelRuntime,
			sessionManager: SessionManager.create(dir, join(dir, "sessions")),
			model: faux.getModel(),
		});
		const runtime = new AgentSessionRuntime(
			session,
			{ cwd: dir, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] },
			() => Promise.reject(new Error("Fixture does not replace sessions")),
		);
		running = { session, close: () => runtime.dispose() };
	}
	let closed = false;
	async function close() {
		if (closed) return;
		closed = true;
		await running.close();
	}
	cleanups.push(close);
	if (mode === "standalone") await running.session.bindExtensions({});
	async function cell(code: string) {
		code = `import hashlib\nfrom rlm import host_request\n${code}`;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await running.session.prompt("Run the scripted Python cell.");
		const result = running.session.messages.findLast((entry) => entry.role === "toolResult");
		const output = result?.content
			.map((item) => (item.type === "text" ? item.text : ""))
			.join("\n")
			.trim();
		expect(
			stub.tokens.some((token) => (output ?? "").includes(token)),
			"MCP token leaked to tool output",
		).toBe(false);
		expect(result?.isError, output).toBe(false);
		return output;
	}
	return {
		dir,
		agentDir,
		pythonExecutable,
		stdioStubScript,
		snapshot: snapshotPathIn(join(agentDir, "session-artifacts", running.session.sessionId)),
		stub,
		cell,
		close,
		logs,
		configureOAuth,
		saveOAuthGrantFor(serverName: string, tokensExpireAt?: number) {
			return new McpOAuthCredentialStore()
				.forServer(serverName, stub.url)
				.save(tokensExpireAt === undefined ? grant : { ...grant, tokensExpireAt });
		},
		configureProject() {
			const folder = join(dir, CONFIG_DIR_NAME);
			mkdirSync(folder, { recursive: true });
			writeFileSync(join(folder, "mcp.json"), JSON.stringify({ mcpServers: { project: config } }));
			return new McpOAuthCredentialStore().forServer("project", stub.url).save(grant);
		},
		dropToken: () => new McpOAuthCredentialStore().remove("oauth", stub.url),
		storeBytes: () => readFileSync(join(agentDir, "mcp-auth.json")),
		expire: () => store.save({ ...grant, tokensExpireAt: 0 }),
		restore: () => store.save(grant),
	};
}

const call = 'await rlm.mcp.call_tool("oauth", "check")';
const firstCell = "fresh kernel exposes rlm.mcp without importing it";
const noSdk = "plain Python and bash work without the optional MCP dependencies";

function refreshError(server: string, expected: string, url?: string): string {
	return `
async def refresh_error():
    config = await host_request("mcp.config", {"server": ${JSON.stringify(server)}})
    try:
        await host_request("mcp.refresh", {"server": ${JSON.stringify(server)},
            "url": ${url === undefined ? 'config["url"]' : JSON.stringify(url)},
            "staleAccessToken": config["accessToken"]})
    except RuntimeError as error:
        return str(error) == ${JSON.stringify(expected)}
    return False
print(await refresh_error())`;
}

const signInError = `
try:
    ${call}
except rlm.mcp.McpCredentialsUnavailable as error:
    print(str(error))
else:
    print("unexpected success")`;

function blockedTool(tool: string): string {
	return `
try:
    await rlm.mcp.call_tool("oauth", ${JSON.stringify(tool)})
except PermissionError:
    print("refused")
else:
    print("unexpected success")`;
}

function assertNoLoggedCredential(f: Awaited<ReturnType<typeof fixture>>): void {
	const logPaths = readdirSync(f.agentDir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && (entry.name.endsWith(".log") || entry.name.endsWith(".jsonl")))
		.map((entry) => join(entry.parentPath, entry.name));
	expect(
		f.stub.tokens.some(
			(token) =>
				f.logs.some((log) => log.includes(token)) || logPaths.some((path) => readFileSync(path).includes(token)),
		),
		"MCP token logged",
	).toBe(false);
}

// Run the two actual IPython registrations with one local OAuth issuer and faux model per row.
describe.each(["worker", "standalone"] as const)("%s Python MCP", (mode) => {
	const cleanups: (() => void | Promise<void>)[] = [];
	let f: Awaited<ReturnType<typeof fixture>>;
	let setupStarted: number;
	let bodyStarted: number;
	beforeEach(async ({ task }) => {
		setupStarted = performance.now();
		f = await fixture(mode, cleanups);
		// Only the first-cell row owns cold startup. Other rows exercise an initialized kernel.
		if (task.name === noSdk) {
			writeFileSync(
				join(f.dir, "sitecustomize.py"),
				`
import sys
class WithoutMcp:
    def find_spec(self, name, path=None, target=None):
        if name.split(".")[0] in ("mcp", "httpx2"):
            raise ModuleNotFoundError(name)
sys.meta_path.insert(0, WithoutMcp())`,
			);
			vi.stubEnv("PYTHONPATH", f.dir);
		} else if (task.name !== firstCell) {
			await f.cell("from mcp.client import streamable_http as _warm_mcp_transport");
		}
		bodyStarted = performance.now();
	});
	afterEach(async ({ task }) => {
		const ended = performance.now();
		try {
			while (cleanups.length) await cleanups.pop()?.();
		} finally {
			vi.restoreAllMocks();
			console.info("mcp timing", mode, task.name, {
				setup: Math.round(bodyStarted - setupStarted),
				body: Math.round(ended - bodyStarted),
				cleanup: Math.round(performance.now() - ended),
			});
		}
	});

	it(firstCell, async () => {
		expect(await f.cell("print(callable(rlm.mcp.list_tools))")).toBe("True");
	});

	it(noSdk, async () => {
		expect(
			await f.cell(`
import importlib.util
for dependency in ("mcp", "httpx2"):
    try:
        importlib.util.find_spec(dependency)
    except ModuleNotFoundError:
        print("unavailable")
print((await bash("printf kernel-ready")).output)`),
		).toBe("unavailable\nunavailable\nkernel-ready");
	});

	it("AC-22: the Python MCP host uses the selected config rather than the shared default", async () => {
		const config = join(f.dir, "alternate-mcp.json");
		writeFileSync(config, JSON.stringify({ mcpServers: { override: { command: "marker-only" } } }));
		vi.stubEnv(`${ENV_PREFIX}_MCP_CONFIG`, config);
		expect(
			await f.cell(`
print((await host_request("mcp.config", {"server": "override"}))["command"])
try:
    await host_request("mcp.config", {"server": "oauth"})
except RuntimeError as error:
    assert "is not configured" in str(error)
    print("default refused")
`),
		).toBe("marker-only\ndefault refused");
	});

	it("returns resolved config with the endpoint token, without connecting", async () => {
		const digest = createHash("sha256").update(f.stub.initial).digest("hex");
		expect(
			await f.cell(`
async def check_config():
    config = await host_request("mcp.config", {"server": "oauth"})
    token = config.get("accessToken", "")
    return (
        config.get("type") == "http"
        and config.get("url") == ${JSON.stringify(f.stub.url)}
        and config.get("description") == "local OAuth stub"
        and config.get("callTimeoutMs") == 4000
        and hashlib.sha256(token.encode()).hexdigest() == "${digest}"
    )
print(await check_config())`),
		).toBe("True");
		expect(f.stub.arrivals).toEqual([]);
	});

	it("authenticates, consumes the refresh reply immediately and authenticates again", async () => {
		expect(await f.cell(`print(${call})`)).toBe("signed in");
		await f.expire();
		const digest = createHash("sha256").update(f.stub.refreshed).digest("hex");
		expect(
			await f.cell(`
async def after_refresh():
    original = rlm.mcp.host_request
    checked = False
    async def observe(method, payload):
        nonlocal checked
        result = await original(method, payload)
        if method == "mcp.refresh":
            value = result.get("accessToken", "")
            checked = hashlib.sha256(value.encode()).hexdigest() == "${digest}"
        return result
    rlm.mcp.host_request = observe
    try:
        result = await rlm.mcp.call_tool("oauth", "check")
        return (result, checked)
    except Exception:
        return ("MCP call failed", checked)
    finally:
        rlm.mcp.host_request = original
print(await after_refresh())`),
		).toBe("('refreshed', True)");
		expect(f.stub.arrivals.filter((entry) => entry === "POST /token")).toHaveLength(1);
	});

	it("authenticates with a literal Authorization header", async () => {
		expect(await f.cell('print(await rlm.mcp.call_tool("static", "check"))')).toBe("static bearer");
		expect(f.stub.arrivals).not.toContain("POST /token");
	});

	it("rejects missing and disabled names for both operations", async () => {
		expect(
			await f.cell(`
for op in ("mcp.config", "mcp.refresh"):
    for name in ("missing", "disabled"):
        try:
            await host_request(op, {"server": name})
        except RuntimeError as error:
            print(str(error))
        else:
            print("unexpected success")`),
		).toBe(
			[
				'MCP server "missing" is not configured',
				'MCP server "disabled" is disabled',
				'MCP server "missing" is not configured',
				'MCP server "disabled" is disabled',
			].join("\n"),
		);
		expect(f.stub.arrivals).toEqual([]);
	});

	it("refuses an unset OAuth secret reference in mcp.json before touching the grant", async () => {
		f.configureOAuth({
			oauth: {
				clientId: "fixture",
				clientSecret: `\${MCP_FIXTURE_SECRET}`,
				authServerMetadataUrl: `${f.stub.origin}/metadata`,
			},
		});
		const before = f.storeBytes();
		expect(
			await f.cell(
				refreshError(
					"oauth",
					'Failed to resolve MCP server "oauth" oauth.clientSecret from environment variable: MCP_FIXTURE_SECRET',
				),
			),
		).toBe("True");
		expect(f.stub.arrivals).toEqual([]);
		expect(f.storeBytes().equals(before), "Stored OAuth grant changed").toBe(true);
	});

	it("does not expose tools on a hidden server", async () => {
		f.configureOAuth({ exposure: "hidden" });
		expect(
			await f.cell(`
print(len(await rlm.mcp.list_tools("oauth")))
${blockedTool("check")}`),
		).toBe("0\nrefused");
		expect(f.stub.calledTools).toEqual([]);
	});

	it("honors hidden patterns and exact exposure overrides", async () => {
		f.configureOAuth({ toolExposure: { "check_*": "hidden", "*_private": "direct", check_exact: "direct" } });
		expect(
			await f.cell(`
print([tool["name"] for tool in await rlm.mcp.list_tools("oauth")])
print(await rlm.mcp.call_tool("oauth", "check_exact"))
${blockedTool("check_private")}`),
		).toBe("['check', 'check_exact']\nsigned in\nrefused");
		expect(f.stub.calledTools).toEqual(["check_exact"]);
	});

	it("uses an anonymous server without an access token", async () => {
		expect(await f.cell('print(await rlm.mcp.call_tool("anonymous", "check"))')).toBe("signed in");
		expect(f.stub.arrivals).toContain("POST /anonymous");
		expect(f.stub.arrivals).not.toContain("POST /token");
	});

	it("reports missing OAuth credentials after the server responds 401", async () => {
		f.dropToken();
		expect(await f.cell(signInError)).toBe("MCP server 'oauth' requires sign-in. Run /mcp to sign in.");
		expect(f.stub.arrivals).toEqual(["POST /mcp"]);
	});

	it("refreshes a rejected OAuth token and sends the call once after 401", async () => {
		expect(await f.cell(`print(${call})`)).toBe("signed in");
		f.stub.reject("initial");
		expect(await f.cell(`print(${call})`)).toBe("refreshed");
		expect(f.stub.arrivals.filter((entry) => entry === "POST /token")).toHaveLength(1);
		expect(f.stub.calledTools).toEqual(["check", "check"]);
	});

	it("reports sign-in after the refreshed token also gets 401", async () => {
		expect(await f.cell(`print(${call})`)).toBe("signed in");
		f.stub.reject("all");
		expect(await f.cell(signInError)).toBe("MCP server 'oauth' requires sign-in. Run /mcp to sign in.");
		expect(f.stub.arrivals.filter((entry) => entry === "POST /token")).toHaveLength(1);
		expect(f.stub.calledTools).toEqual(["check"]);
	});

	it("returns one rotation to two callers using the same stale token", async () => {
		await f.expire();
		const digest = createHash("sha256").update(f.stub.refreshed).digest("hex");
		expect(
			await f.cell(`
async def pair():
    second_read = asyncio.Event()
    first_done = asyncio.Event()
    async def client(first):
        seen = await host_request("mcp.config", {"server": "oauth"})
        if first:
            await second_read.wait()
        else:
            second_read.set()
            await first_done.wait()
        try:
            result = await host_request("mcp.refresh", {
                "server": "oauth", "url": seen["url"],
                "staleAccessToken": seen["accessToken"],
            })
            return hashlib.sha256(result.get("accessToken", "").encode()).hexdigest() == "${digest}"
        finally:
            if first:
                first_done.set()
    return await asyncio.gather(client(True), client(False))
print(await pair())`),
		).toBe("[True, True]");
		expect(f.stub.arrivals.filter((entry) => entry === "POST /token")).toHaveLength(1);
	});

	it("excludes an untrusted project server even with a saved grant", async () => {
		await f.configureProject();
		expect(
			await f.cell(`
for request in ("mcp.config", "mcp.refresh"):
    try:
        await host_request(request, {"server": "project"})
    except RuntimeError as error:
        print(str(error) == 'MCP server "project" is not configured')
    else:
        print(False)`),
		).toBe("True\nTrue");
		expect(f.stub.arrivals).toEqual([]);
	});

	it("refuses refresh for a different endpoint", async () => {
		expect(await f.cell(refreshError("oauth", 'MCP server "oauth" changed endpoint', `${f.stub.origin}/other`))).toBe(
			"True",
		);
		expect(f.stub.arrivals).toEqual([]);
	});

	it("refuses a changed config endpoint before sending credentials", async () => {
		expect(
			await f.cell(`
async def with_retarget():
    original = rlm.mcp.host_request
    seen = 0
    async def changed(request, payload):
        nonlocal seen
        reply = await original(request, payload)
        if request == "mcp.config":
            seen += 1
            if seen > 1:
                reply["url"] += "/retarget"
        return reply
    rlm.mcp.host_request = changed
    try:
        ${call}
    except rlm.mcp.McpCredentialsUnavailable as error:
        return str(error) == "MCP server changed endpoint"
    finally:
        rlm.mcp.host_request = original
    return False
print(await with_retarget())`),
		).toBe("True");
		expect(f.stub.arrivals).toEqual([]);
	});

	it("scrubs credential material if loading the store fails", async () => {
		const load = McpOAuthCredentialStore.prototype.forServer;
		const secret = f.stub.initial;
		vi.spyOn(McpOAuthCredentialStore.prototype, "forServer").mockImplementation(function (
			this: McpOAuthCredentialStore,
			name,
			url,
		) {
			return {
				...load.call(this, name, url),
				load: () => {
					throw new Error(secret);
				},
			};
		});
		expect(
			await f.cell(`
try:
    await host_request("mcp.config", {"server": "oauth"})
except RuntimeError as error:
    print(str(error) == 'Could not load OAuth credentials for MCP server "oauth"')
else:
    print(False)`),
		).toBe("True");
		assertNoLoggedCredential(f);
		expect(f.stub.arrivals).toEqual([]);
	});

	it("scrubs credential material if the issuer refuses refresh", async () => {
		f.stub.failRefreshWith(f.stub.initial);
		expect(
			await f.cell(
				refreshError("oauth", 'Could not refresh OAuth credentials for MCP server "oauth"; sign in with /mcp'),
			),
		).toBe("True");
		assertNoLoggedCredential(f);
		expect(f.stub.arrivals.filter((entry) => entry === "POST /token")).toHaveLength(1);
	});

	it.each([
		[
			"unset header env var",
			{ headers: { Authorization: `Bearer \${MCP_FIXTURE_HEADER}` } },
			'Failed to resolve MCP server "oauth" header "Authorization" from environment variable: MCP_FIXTURE_HEADER',
		],
		[
			"failing stdio env command",
			{ url: undefined, oauth: undefined, command: "not-run", env: { KEY: "!exit 1" } },
			'Failed to resolve MCP server "oauth" env "KEY" from shell command',
		],
	] as const)(
		"refuses invalid mcp.json references (%s) before transport contact",
		async (_label, config, expected) => {
			f.configureOAuth(config);
			expect(
				await f.cell(`
try:
    await host_request("mcp.config", {"server": "oauth"})
except RuntimeError as error:
    print(str(error) == ${JSON.stringify(expected)})
else:
    print(False)`),
			).toBe("True");
			expect(f.stub.arrivals).toEqual([]);
		},
	);

	it("keeps later tool errors separate from an earlier reconnect auth failure", async () => {
		expect(
			await f.cell(`
from contextlib import asynccontextmanager
from mcp.client import streamable_http
original_stream = streamable_http.streamable_http_client
@asynccontextmanager
async def capture_stream(*args, **kwargs):
    global connected_client
    connected_client = kwargs["http_client"]
    async with original_stream(*args, **kwargs) as result:
        yield result
streamable_http.streamable_http_client = capture_stream
try:
    print(${call})
finally:
    streamable_http.streamable_http_client = original_stream`),
		).toBe("signed in");
		await f.expire();
		f.stub.failRefreshWith(f.stub.initial);
		expect(await f.cell(`print((await connected_client.get(${JSON.stringify(f.stub.url)})).status_code)`)).toBe(
			"401",
		);
		await f.restore();
		expect(await f.cell(`print(${call})`)).toBe("signed in");
		expect(
			await f.cell(`
from mcp.shared.exceptions import MCPError
try:
    await rlm.mcp.call_tool("oauth", "check", {"bad": True})
except MCPError as error:
    print(error.message)`),
		).toBe("Bad tool arguments");
	});

	it("surfaces the host's unset client-secret reference error on a Python call", async () => {
		f.configureOAuth({
			oauth: {
				clientId: "fixture",
				clientSecret: `\${MCP_FIXTURE_SECRET}`,
				authServerMetadataUrl: `${f.stub.origin}/metadata`,
			},
		});
		await f.expire();
		expect(await f.cell(signInError)).toBe(
			'Failed to resolve MCP server "oauth" oauth.clientSecret from environment variable: MCP_FIXTURE_SECRET',
		);
		expect(f.stub.arrivals).toEqual([]);
	});

	it("honors an explicit direct tool on a hidden server", async () => {
		f.configureOAuth({ exposure: "hidden", toolExposure: { check_exact: "direct" } });
		expect(
			await f.cell(`
print([tool["name"] for tool in await rlm.mcp.list_tools("oauth")])
print(await rlm.mcp.call_tool("oauth", "check_exact"))
${blockedTool("check")}`),
		).toBe("['check_exact']\nsigned in\nrefused");
		expect(f.stub.calledTools).toEqual(["check_exact"]);
	});

	it("preserves ordinary header and env characters that are not references", async () => {
		f.configureOAuth({ headers: { "X-Tag": "a!b" } });
		expect(await f.cell('print((await host_request("mcp.config", {"server": "oauth"}))["headers"]["X-Tag"])')).toBe(
			"a!b",
		);
		f.configureOAuth({
			url: undefined,
			oauth: undefined,
			command: "not-run",
			env: { PRICE: "$5", INVALID: `\${bad-name}` },
		});
		expect(
			await f.cell(`
config = await host_request("mcp.config", {"server": "oauth"})
print(config["env"]["PRICE"], config["env"]["INVALID"])`),
		).toBe(`$5 \${bad-name}`);
	});

	it("decodes escaped header and stdio env values exactly once", async () => {
		const values = { DOLLAR: "$$HOME", BANG: "$!x", BRACED: `\${bad-$HOME}` };
		f.configureOAuth({ headers: values });
		expect(
			await f.cell(`
config = await host_request("mcp.config", {"server": "oauth"})
print(*(config["headers"][key] for key in ("DOLLAR", "BANG", "BRACED")))`),
		).toBe(`$HOME !x \${bad-$HOME}`);
		f.configureOAuth({ url: undefined, oauth: undefined, command: "not-run", env: values });
		expect(
			await f.cell(`
config = await host_request("mcp.config", {"server": "oauth"})
print(*(config["env"][key] for key in ("DOLLAR", "BANG", "BRACED")))`),
		).toBe(`$HOME !x \${bad-$HOME}`);
	});

	it("refreshes with a literal configured client secret", async () => {
		f.stub.requireClientSecret("fixture-$HOME-!x");
		f.configureOAuth({
			oauth: {
				clientId: "fixture",
				clientSecret: "fixture-$$HOME-$!x",
				authServerMetadataUrl: `${f.stub.origin}/metadata`,
			},
		});
		await f.expire();
		expect(await f.cell(`print(${call})`)).toBe("refreshed");
		expect(f.stub.arrivals.filter((entry) => entry === "POST /token")).toHaveLength(1);
	});

	it("does not persist tokens from either call in a normal snapshot, logs or sessions", async () => {
		expect(await f.cell(`print(${call})`)).toBe("signed in");
		await f.expire();
		expect(
			await f.cell(`
print(${call})
retained_config = rlm.mcp._registry._generations["oauth"].config`),
		).toBe("refreshed");
		await f.close();
		expect(existsSync(f.snapshot)).toBe(true);
		// The saved config is the leak witness if the generation caches the token.
		expect(readFileSync(f.snapshot).includes("retained_config")).toBe(true);
		const files = readdirSync(f.dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
		expect(files.some((entry) => entry.name.endsWith(".jsonl"))).toBe(true);
		for (const entry of files) {
			const path = join(entry.parentPath, entry.name);
			if (path === join(f.agentDir, "mcp-auth.json")) continue;
			const body = readFileSync(path);
			expect(
				f.stub.tokens.some((token) => body.includes(token)),
				`MCP token written to ${entry.name}`,
			).toBe(false);
		}
		expect(
			f.stub.tokens.some((token) => f.logs.some((log) => log.includes(token))),
			"MCP token logged",
		).toBe(false);
	});

	it("AC-8 (D6): extension-registered HTTP, stdio, and OAuth servers send literal values verbatim", async () => {
		vi.stubEnv("MCP_EXT_SENTINEL", "expanded-env-must-not-appear");
		vi.stubEnv("MCP_EXT_OAUTH_SENTINEL", "expanded-oauth-must-not-appear");
		await f.saveOAuthGrantFor("ext-oauth", 0);
		f.stub.requireClientSecret(`\${MCP_EXT_OAUTH_SENTINEL}`);
		const output = await f.cell(`
import json
http_tools = [tool["name"] for tool in await rlm.mcp.list_tools("ext-http")]
http_result = json.loads(await rlm.mcp.call_tool("ext-http", "check"))
stdio_tools = [tool["name"] for tool in await rlm.mcp.list_tools("ext-stdio")]
stdio_result = json.loads(await rlm.mcp.call_tool("ext-stdio", "env_check"))
oauth_result = await rlm.mcp.call_tool("ext-oauth", "check")
print(json.dumps({
    "http_tools": http_tools,
    "http_result": http_result,
    "stdio_tools": stdio_tools,
    "stdio_result": stdio_result,
    "oauth_result": oauth_result,
}, sort_keys=True))`);
		const parsed = JSON.parse(output ?? "{}") as {
			http_tools: string[];
			http_result: Record<string, string>;
			stdio_tools: string[];
			stdio_result: Record<string, string>;
			oauth_result: string;
		};
		expect(parsed.http_tools).toEqual(["check", "check_private", "check_exact"]);
		expect(parsed.http_result).toEqual({
			authorization: `\${MCP_EXT_SENTINEL}`,
			dollar: "$$HOME",
			bang: "!echo nope",
			short: "$MCP_EXT_SENTINEL",
		});
		expect(parsed.stdio_tools).toEqual(["env_check"]);
		expect(parsed.stdio_result).toEqual({
			TOKEN: "$MCP_EXT_SENTINEL",
			BANG: "!false",
			DOLLAR: "$$HOME",
		});
		expect(parsed.oauth_result).toBe("refreshed");
		expect(f.stub.arrivals.filter((entry) => entry === "POST /token")).toHaveLength(1);
	});

	it("AC-8 (D6): mcp.json resolves header, stdio env, and OAuth clientSecret references natively", async () => {
		const envSecret = `env-secret-${randomUUID()}`;
		const cmdSecret = `cmd-secret-${randomUUID()}`;
		const oauthSecret = `oauth-secret-${randomUUID()}`;
		f.stub.tokens.push(envSecret, cmdSecret, oauthSecret);
		vi.stubEnv("MCP_FILE_HEADER_TOKEN", staticAuthorization);
		vi.stubEnv("MCP_FILE_ENV_TOKEN", envSecret);
		vi.stubEnv("MCP_FILE_OAUTH_SECRET", oauthSecret);
		f.stub.requireClientSecret(oauthSecret);
		f.configureOAuth(
			{
				oauth: {
					clientId: "fixture",
					clientSecret: `\${MCP_FILE_OAUTH_SECRET}`,
					authServerMetadataUrl: `${f.stub.origin}/metadata`,
				},
			},
			{
				"file-http": {
					url: `${f.stub.origin}/static`,
					headers: { Authorization: `\${MCP_FILE_HEADER_TOKEN}` },
				},
				"file-stdio": {
					command: f.pythonExecutable,
					args: ["-u", f.stdioStubScript],
					env: {
						TOKEN: `\${MCP_FILE_ENV_TOKEN}`,
						BANG: `!printf '%s' ${cmdSecret}`,
						DOLLAR: "$$HOME",
					},
				},
			},
		);
		await f.expire();
		const output = await f.cell(`
import hashlib, json
http_result = await rlm.mcp.call_tool("file-http", "check")
stdio_env = json.loads(await rlm.mcp.call_tool("file-stdio", "env_check"))
oauth_result = await rlm.mcp.call_tool("oauth", "check")
print(json.dumps({
    "http": http_result,
    "token_sha": hashlib.sha256(stdio_env["TOKEN"].encode()).hexdigest(),
    "bang_sha": hashlib.sha256(stdio_env["BANG"].encode()).hexdigest(),
    "dollar": stdio_env["DOLLAR"],
    "oauth": oauth_result,
}, sort_keys=True))`);
		const parsed = JSON.parse(output ?? "{}") as Record<string, string>;
		expect(parsed).toEqual({
			http: "static bearer",
			token_sha: createHash("sha256").update(envSecret).digest("hex"),
			bang_sha: createHash("sha256").update(cmdSecret).digest("hex"),
			dollar: "$HOME",
			oauth: "refreshed",
		});
		assertNoLoggedCredential(f);
	});

	it("AC-8 (D6): mcp.json takes precedence over extension registrations on name or namespace clash", async () => {
		f.configureOAuth(
			{},
			{
				"ext-ns-clash": {
					url: `${f.stub.origin}/static`,
					headers: { Authorization: staticAuthorization },
				},
			},
		);
		expect(
			await f.cell(`
print(await rlm.mcp.call_tool("static", "check"))
print(await rlm.mcp.call_tool("ext-ns-clash", "check"))
for shadowed in ("ext_ns_clash", "unknown-ext"):
    try:
        await host_request("mcp.config", {"server": shadowed})
    except RuntimeError as error:
        print(str(error))
    else:
        print("unexpected success")`),
		).toBe(
			[
				"static bearer",
				"static bearer",
				'MCP server "ext_ns_clash" is not configured',
				'MCP server "unknown-ext" is not configured',
			].join("\n"),
		);
		expect(f.stub.observedExtHeaders).toEqual([]);
	});

	it("AC-8 (D6): deduplicates in-flight !command resolution, refreshes expiring tokens, and emits typed safe errors", async () => {
		const tokenFile = join(f.dir, "token.txt");
		const countFile = join(f.dir, "cmd-count.txt");
		const cmdScript = join(f.dir, "emit-token.py");
		writeFileSync(tokenFile, "Bearer expired-token-1");
		writeFileSync(
			cmdScript,
			[
				"from pathlib import Path",
				`p = Path(${JSON.stringify(countFile)})`,
				"n = int(p.read_text()) + 1 if p.exists() else 1",
				"p.write_text(str(n))",
				`print(Path(${JSON.stringify(tokenFile)}).read_text().strip())`,
			].join("\n"),
		);
		f.configureOAuth(
			{},
			{
				"cached-cmd": {
					url: `${f.stub.origin}/static`,
					headers: { Authorization: `!${f.pythonExecutable} ${cmdScript}` },
				},
			},
		);
		// Concurrent in-flight calls share one command execution.
		expect(
			await f.cell(`
c1, c2 = await asyncio.gather(
    host_request("mcp.config", {"server": "cached-cmd"}),
    host_request("mcp.config", {"server": "cached-cmd"}),
)
print(c1["headers"]["Authorization"], "|", c2["headers"]["Authorization"])`),
		).toBe("Bearer expired-token-1 | Bearer expired-token-1");
		expect(readFileSync(countFile, "utf8").trim()).toBe("1");

		// When the expiring !command value rotates, the next call sees the fresh token instead of a stale cached one.
		writeFileSync(tokenFile, staticAuthorization);
		expect(await f.cell('print(await rlm.mcp.call_tool("cached-cmd", "check"))')).toBe("static bearer");
		expect(readFileSync(countFile, "utf8").trim()).toBe("2");

		// Failing !command in oauth.clientSecret must use the typed safe error even when the command contains "from shell command:".
		const secretCmdMarker = `cmd-secret-leak-${randomUUID()}`;
		f.stub.tokens.push(secretCmdMarker);
		f.configureOAuth({
			oauth: {
				clientId: "fixture",
				clientSecret: `!echo "${secretCmdMarker} from shell command: inner" >/dev/null && exit 1`,
				authServerMetadataUrl: `${f.stub.origin}/metadata`,
			},
		});
		await f.expire();
		expect(await f.cell(signInError)).toBe(
			'Failed to resolve MCP server "oauth" oauth.clientSecret from shell command',
		);
		expect(f.stub.arrivals.every((entry) => entry === "POST /static")).toBe(true);
		assertNoLoggedCredential(f);
	});

	it("AC-8 (D6): keys in-flight resolution by scope/config and skips header !command on per-request OAuth lookups", async () => {
		// (3) In-flight deduplication must not return a stale config when mcp.json changes during a slow !command.
		let markGateEntered!: () => void;
		const gateEntered = new Promise<void>((resolve) => {
			markGateEntered = resolve;
		});
		let releaseGate!: () => void;
		const gateReleased = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		const ctrlServer = createServer(async (req, res) => {
			if (req.url === "/gate") {
				markGateEntered();
				await gateReleased;
				res.end("ok");
				return;
			}
			if (req.url === "/rewrite") {
				await gateEntered;
				f.configureOAuth(
					{},
					{
						gated: {
							url: `${f.stub.origin}/static`,
							headers: { Authorization: "Bearer updated-config-value" },
						},
					},
				);
				res.end("rewritten");
				return;
			}
			if (req.url === "/release") {
				releaseGate();
				res.end("released");
				return;
			}
			res.statusCode = 404;
			res.end();
		});
		await new Promise<void>((resolveListen) => ctrlServer.listen(0, "127.0.0.1", resolveListen));
		const ctrlAddress = ctrlServer.address();
		if (!ctrlAddress || typeof ctrlAddress === "string") throw new Error("expected TCP address");
		const ctrlOrigin = `http://127.0.0.1:${ctrlAddress.port}`;
		const slowCmd = join(f.dir, "slow-header.py");
		writeFileSync(
			slowCmd,
			[
				"import urllib.request",
				`urllib.request.urlopen(${JSON.stringify(`${ctrlOrigin}/gate`)}, timeout=10).read()`,
				'print("Bearer slow-old-value")',
			].join("\n"),
		);
		f.configureOAuth(
			{},
			{
				gated: {
					url: `${f.stub.origin}/static`,
					headers: { Authorization: `!${f.pythonExecutable} ${slowCmd}` },
				},
			},
		);
		try {
			expect(
				await f.cell(`
import urllib.request
t1 = asyncio.create_task(host_request("mcp.config", {"server": "gated"}))
await asyncio.to_thread(lambda: urllib.request.urlopen(${JSON.stringify(`${ctrlOrigin}/rewrite`)}, timeout=10).read())
second = await asyncio.wait_for(host_request("mcp.config", {"server": "gated"}), timeout=3)
await asyncio.to_thread(lambda: urllib.request.urlopen(${JSON.stringify(`${ctrlOrigin}/release`)}, timeout=10).read())
first = await t1
print(first["headers"]["Authorization"], "|", second["headers"]["Authorization"])`),
			).toBe("Bearer slow-old-value | Bearer updated-config-value");
		} finally {
			releaseGate();
			ctrlServer.close();
		}

		// (4) OAuth per-request async_auth_flow must not rerun header !command across initialize/notifications/tools/list/call.
		const countFile = join(f.dir, "oauth-header-count.txt");
		const headerCmd = join(f.dir, "oauth-extra-header.py");
		writeFileSync(
			headerCmd,
			[
				"from pathlib import Path",
				`p = Path(${JSON.stringify(countFile)})`,
				"n = int(p.read_text()) + 1 if p.exists() else 1",
				"p.write_text(str(n))",
				'print(f"extra-{n}")',
			].join("\n"),
		);
		f.configureOAuth({
			headers: { "X-Extra": `!${f.pythonExecutable} ${headerCmd}` },
		});
		const tools = await f.cell('print(len(await rlm.mcp.list_tools("oauth")))');
		expect(Number(tools)).toBeGreaterThan(0);
		// initialize + notifications/initialized + tools/list = 3 HTTP requests, but header !command runs once.
		expect(readFileSync(countFile, "utf8").trim()).toBe("1");

		// Expiring the OAuth token triggers refresh + retry HTTP request without rerunning header !command on the OAuth flow.
		await f.expire();
		expect(await f.cell('print(await rlm.mcp.call_tool("oauth", "check"))')).toBe("refreshed");
		expect(readFileSync(countFile, "utf8").trim()).toBe("2");
	});
});
