import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { runAuthLogin } from "../src/cli/auth-login.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { findInitialModel } from "../src/core/model-resolver.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

function agentFolder() {
	const dir = mkdtempSync(join(tmpdir(), "radius-hidden-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("Radius opt-in", () => {
	it("does not change mcp.json after CLI Radius login", async () => {
		const agentDir = agentFolder();
		const mcpPath = join(agentDir, "mcp.json");
		const original = Buffer.from('{ "mcpServers": { "other": { "command": "example" } } }\n');
		writeFileSync(mcpPath, original);
		const credentials = AuthStorage.inMemory({ radius: { type: "api_key", key: "before" } });
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });
		const oauth = modelRuntime.getProvider("radius")?.auth.oauth;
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
	});

	it("omits unconfigured Radius from login, picker data and default selection", async () => {
		vi.stubEnv("RADIUS_API_KEY", "ambient-test-key");
		const modelRuntime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null });
		expect.soft(modelRuntime.getProviders().map((p) => p.id)).not.toContain("radius");
		expect.soft(modelRuntime.getAvailableSnapshot().map((m) => m.provider)).not.toContain("radius");
		const initial = await findInitialModel({ modelRuntime, scopedModels: [], isContinuing: false });
		expect(initial.model?.provider).not.toBe("radius");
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
