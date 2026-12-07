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
	const tokens = [initial, refreshed, grant];
	const arrivals: string[] = [];
	let access = initial;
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
				token_endpoint_auth_methods_supported: ["none"],
			});
			return;
		}
		if (req.url === "/token") {
			const form = new URLSearchParams(text);
			if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== grant || access !== initial) {
				res.writeHead(400).end();
				return;
			}
			access = refreshed;
			json({ access_token: access, token_type: "Bearer", expires_in: 3600 });
			return;
		}
		const isStatic = req.url === "/static";
		const isMcp = isStatic || req.url === "/mcp";
		if (!isMcp || req.method !== "POST") {
			res.writeHead(isMcp ? 405 : 404).end();
			return;
		}
		if (req.headers.authorization !== (isStatic ? staticAuthorization : `Bearer ${access}`)) {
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
				json({ jsonrpc: "2.0", id, result: { tools: [{ name: "check", inputSchema: { type: "object" } }] } });
				return;
			case "tools/call":
				json({
					jsonrpc: "2.0",
					id,
					result: {
						content: [
							{
								type: "text",
								text: isStatic ? "static bearer" : access === initial ? "signed in" : "refreshed",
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
	return { origin, url: `${origin}/mcp`, initial, refreshed, grant, tokens, arrivals };
}

async function fixture(mode: "worker" | "standalone", cleanups: (() => void | Promise<void>)[]) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pd-mcp-")));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "a");
	mkdirSync(agentDir);
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	const kernelVenv = `${ENV_PREFIX}_KERNEL_VENV`;
	vi.stubEnv(kernelVenv, process.env[kernelVenv] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)));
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
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				oauth: config,
				disabled: { ...config, enabled: false },
				static: { url: `${stub.origin}/static`, headers: { Authorization: staticAuthorization } },
			},
		}),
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
			create: { depth: 0 },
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
		snapshot: snapshotPathIn(join(agentDir, "session-artifacts", running.session.sessionId)),
		stub,
		cell,
		close,
		logs,
		expire: () => store.save({ ...grant, tokensExpireAt: 0 }),
	};
}

const call = 'await mcp.call_tool("oauth", "check")';

// Run the two actual IPython registrations with one local OAuth issuer and faux model per row.
describe.each(["worker", "standalone"] as const)("%s Python MCP", (mode) => {
	const cleanups: (() => void | Promise<void>)[] = [];
	let f: Awaited<ReturnType<typeof fixture>>;
	let setupStarted: number;
	let bodyStarted: number;
	beforeEach(async () => {
		setupStarted = performance.now();
		f = await fixture(mode, cleanups);
		await f.cell("from rlm import mcp, host_request\nimport hashlib");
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
    original = mcp.host_request
    checked = False
    async def observe(method, payload):
        nonlocal checked
        result = await original(method, payload)
        if method == "mcp.refresh":
            value = result.get("accessToken", "")
            checked = hashlib.sha256(value.encode()).hexdigest() == "${digest}"
        return result
    mcp.host_request = observe
    try:
        result = await mcp.call_tool("oauth", "check")
        return (result, checked)
    except Exception:
        return ("MCP call failed", checked)
    finally:
        mcp.host_request = original
print(await after_refresh())`),
		).toBe("('refreshed', True)");
		expect(f.stub.arrivals.filter((entry) => entry === "POST /token")).toHaveLength(1);
	});

	it("authenticates with a literal Authorization header", async () => {
		expect(await f.cell('print(await mcp.call_tool("static", "check"))')).toBe("static bearer");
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

	it("does not persist tokens from either call in a normal snapshot, logs or sessions", async () => {
		expect(await f.cell(`print(${call})`)).toBe("signed in");
		await f.expire();
		expect(
			await f.cell(`
print(${call})
retained_config = mcp._registry._generations["oauth"].config`),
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
});
