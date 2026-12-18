import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { runAuthLogin } from "../src/cli/auth-login.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { findInitialModel } from "../src/core/model-resolver.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { RADIUS_MCP_URL } from "../src/core/radius.ts";
import { planRadiusMcpServer } from "../src/core/radius-mcp.ts";

function agentFolder() {
	const dir = mkdtempSync(join(tmpdir(), "radius-hidden-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("Radius opt-in", () => {
	it("signs in to hidden Radius by exact id without changing mcp.json", async () => {
		const agentDir = agentFolder();
		const mcpPath = join(agentDir, "mcp.json");
		const original = Buffer.from('{ "mcpServers": { "other": { "command": "example" } } }\n');
		writeFileSync(mcpPath, original);
		const credentials = AuthStorage.inMemory();
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });
		expect(modelRuntime.getProviders().some((p) => p.id === "radius")).toBe(false);
		const oauth = modelRuntime.getHiddenLoginProvider("radius")?.auth.oauth;
		if (!oauth) throw new Error("Missing Radius OAuth method");
		vi.spyOn(oauth, "login").mockResolvedValue({
			type: "oauth",
			access: "test",
			refresh: "test",
			expires: Date.now() + 3600000,
		});
		const error = vi.fn();
		const code = await runAuthLogin(["radius"], {
			modelRuntime,
			agentDir,
			cwd: agentDir,
			signal: new AbortController().signal,
			getDeviceId: () => "device",
			terminal: { interactive: true, write: vi.fn(), error, openUrl: vi.fn(), secret: vi.fn(), question: vi.fn() },
		});
		expect(error.mock.calls).toEqual([]);
		expect(code).toBe(0);
		expect(await credentials.read("radius")).toMatchObject({ type: "oauth", access: "test" });
		expect(readFileSync(mcpPath)).toEqual(original);
		expect(modelRuntime.getProviders().some((p) => p.id === "radius")).toBe(true);
	});

	it("omits unconfigured Radius from login, picker data and default selection", async () => {
		vi.stubEnv("RADIUS_API_KEY", undefined);
		const modelRuntime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null });
		expect.soft(modelRuntime.getProviders().map((p) => p.id)).not.toContain("radius");
		expect.soft(modelRuntime.getAvailableSnapshot().map((m) => m.provider)).not.toContain("radius");
		const initial = await findInitialModel({ modelRuntime, scopedModels: [], isContinuing: false });
		expect(initial.model?.provider).not.toBe("radius");
	});

	it("offers Radius when RADIUS_API_KEY is the only configuration", async () => {
		vi.stubEnv("RADIUS_API_KEY", "ambient-test-key");
		const runtime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null });
		expect(runtime.getAvailableSnapshot()).toContainEqual(
			expect.objectContaining({ provider: "radius", id: "balanced" }),
		);
	});

	it("resolves a stored login without an initial refresh", async () => {
		const credentials = AuthStorage.inMemory({ radius: { type: "api_key", key: "test" } });
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
		expect(runtime.getProvider("radius")?.id).toBe("radius");
	});

	it("restores a saved Radius default after a failed availability pass", async () => {
		const credentials = AuthStorage.inMemory({ radius: { type: "api_key", key: "test" } });
		vi.spyOn(credentials, "list").mockRejectedValue(new Error("credential list unavailable"));
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });
		const initial = await findInitialModel({
			modelRuntime,
			scopedModels: [],
			isContinuing: false,
			defaultProvider: "radius",
			defaultModelId: "balanced",
		});
		expect(initial.model).toMatchObject({ provider: "radius", id: "balanced" });
		expect(modelRuntime.getError()).toContain("credential list unavailable");
	});

	it("keeps the stored Radius account available until logout", async () => {
		const credentials = AuthStorage.inMemory({ radius: { type: "api_key", key: "test" } });
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		expect(runtime.getAvailableSnapshot()).toContainEqual(
			expect.objectContaining({ provider: "radius", id: "balanced" }),
		);
		await runtime.logout("radius");
		expect(runtime.getProvider("radius")).toBeUndefined();
	});

	it("resolves the Radius model enabled by models.json", async () => {
		const modelsPath = join(agentFolder(), "models.json");
		writeFileSync(modelsPath, JSON.stringify({ providers: { radius: { apiKey: "test" } } }));
		const runtime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath });
		expect(runtime.getModel("radius", "balanced")).toMatchObject({ api: "pi-messages" });
	});
});

describe("interactive Radius MCP server plan", () => {
	it.each(["radius-mcp", "radius_mcp"])("finds a free name when %s is occupied", (fallback) => {
		const dir = agentFolder();
		const mcpServers = {
			radius: { command: "one" },
			[fallback]: { command: "two" },
			"radius-mcp-2": { command: "three" },
		};
		writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers }));
		expect(planRadiusMcpServer("radius", dir, dir)).toEqual({
			mcpPath: join(dir, "mcp.json"),
			name: "radius-mcp-3",
			config: { url: RADIUS_MCP_URL, auth: { provider: "radius" } },
		});
	});

	it("does nothing when a global server already uses the login", () => {
		const dir = agentFolder();
		const mcpServers = { existing: { url: RADIUS_MCP_URL, auth: { provider: "radius" } } };
		writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers }));
		expect(planRadiusMcpServer("radius", dir, dir)).toBeUndefined();
	});
});

describe("Google AI Ultra omission", () => {
	it("omits built-in Google AI Ultra from login, hidden lookup, model lists, and default selection", async () => {
		const modelRuntime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null });
		expect(modelRuntime.getProviders().map((p) => p.id)).not.toContain("google-ai-ultra");
		expect(modelRuntime.getProvider("google-ai-ultra")).toBeUndefined();
		expect(modelRuntime.getHiddenLoginProvider("google-ai-ultra")).toBeUndefined();
		expect(modelRuntime.getAllModels().map((m) => m.provider)).not.toContain("google-ai-ultra");
		expect(modelRuntime.getAvailableSnapshot().map((m) => m.provider)).not.toContain("google-ai-ultra");
		const initial = await findInitialModel({ modelRuntime, scopedModels: [], isContinuing: false });
		expect(initial.model?.provider).not.toBe("google-ai-ultra");
	});

	it("refuses explicit Google AI Ultra login without starting OAuth or writing credentials", async () => {
		const agentDir = agentFolder();
		const credentials = AuthStorage.inMemory();
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });
		const loginSpy = vi.spyOn(modelRuntime, "login").mockRejectedValue(new Error("unexpected OAuth login"));
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));
		onTestFinished(() => {
			loginSpy.mockRestore();
			fetchSpy.mockRestore();
		});
		const error = vi.fn();
		const openUrl = vi.fn();
		const code = await runAuthLogin(["google-ai-ultra"], {
			modelRuntime,
			agentDir,
			cwd: agentDir,
			signal: new AbortController().signal,
			getDeviceId: () => "device",
			terminal: { interactive: true, write: vi.fn(), error, openUrl, secret: vi.fn(), question: vi.fn() },
		});
		expect(code).toBe(1);
		expect(loginSpy).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(openUrl).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledWith('Unknown provider "google-ai-ultra".');
		const providerListLine = error.mock.calls
			.map(([msg]) => String(msg))
			.find((line) => line.startsWith("Providers: "));
		expect(providerListLine).toBeDefined();
		expect(providerListLine).not.toContain("google-ai-ultra");
		expect(await credentials.read("google-ai-ultra")).toBeUndefined();
	});
});
