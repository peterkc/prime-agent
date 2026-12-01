import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderHeaders } from "@earendil-works/pi-ai";
import { execSync, spawnSync } from "child_process";
import { expect, it, onTestFinished, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.ts";

vi.mock("child_process", { spy: true });

async function requestHeaders(modelsPath: string | null, extensionHeaders?: Record<string, string>) {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath,
		modelsStore: new InMemoryCodingAgentModelsStore(),
	});
	let captured: ProviderHeaders | undefined;
	runtime.registerProvider("test-provider", {
		baseUrl: "https://example.test/v1",
		apiKey: "test-key",
		api: "openai-completions",
		headers: extensionHeaders,
		streamSimple: (_model, _context, options) => {
			captured = options?.headers;
			throw new Error("captured request without sending it");
		},
		models: [
			{
				id: "test-model",
				name: "Test model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 10000,
				maxTokens: 1000,
				headers: extensionHeaders ? { "x-model": "!echo leaked" } : undefined,
			},
		],
	});
	const model = runtime.getModel("test-provider", "test-model");
	if (!model) throw new Error("Test model was not registered");
	await runtime.completeSimple(model, { messages: [] });
	return captured;
}

it("sends provider and model extension headers as written without running a command (#99)", async () => {
	vi.stubEnv("PI_TEST_EXTENSION_HEADER", "interpolated");
	vi.mocked(execSync).mockClear();
	vi.mocked(spawnSync).mockClear();

	const headers = await requestHeaders(null, { "x-provider": "!echo leaked", "x-env": "$PI_TEST_EXTENSION_HEADER" });

	expect(headers).toEqual({
		"x-provider": "!echo leaked",
		"x-model": "!echo leaked",
		"x-env": "$PI_TEST_EXTENSION_HEADER",
	});
	expect(execSync).not.toHaveBeenCalled();
	expect(spawnSync).not.toHaveBeenCalled();
});

it("resolves a command header from models.json (#99)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-provider-headers-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const modelsPath = join(dir, "models.json");
	writeFileSync(
		modelsPath,
		JSON.stringify({ providers: { "test-provider": { headers: { "x-config": "!echo resolved" } } } }),
	);

	expect(await requestHeaders(modelsPath)).toEqual({ "x-config": "resolved" });
});
