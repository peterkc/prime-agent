import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { hydratePinnedModelData } from "./hydrate-pinned-model-data.mjs";

const model = {
	type: "chat",
	id: "model-a",
	name: "Model A",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl: "https://example.test/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};
const body = JSON.stringify({ "test-provider": [model] });
const revision = `sha256-${createHash("sha256").update(body).digest("hex")}`;
const url = `https://pi.dev/api/models/revisions/${revision}?types=chat,image,classifier`;
const dataDir = "packages/ai/src/providers/data";

let root;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-pinned-model-data-test-"));
	mkdirSync(join(root, "packages/ai/src/providers"), { recursive: true });
	mkdirSync(join(root, "nix"));
	writeFileSync(
		join(root, "packages/ai/src/models.generated.ts"),
		'import { TEST_PROVIDER_CLASSIFIER_MODELS, TEST_PROVIDER_IMAGE_MODELS, TEST_PROVIDER_MODELS } from "./providers/test-provider.models.ts";\n',
	);
	writeFileSync(join(root, "packages/ai/src/providers/test-provider.models.ts"), "");
});
afterEach(() => {
	mock.restoreAll();
	rmSync(root, { recursive: true, force: true });
});

function writePin(pin) {
	writeFileSync(join(root, "nix/model-catalog.json"), JSON.stringify({ revision: pin }));
}

function mockPiDev(responseBody, status) {
	const requests = [];
	mock.method(globalThis, "fetch", async (requestUrl) => {
		requests.push(requestUrl);
		return new Response(responseBody, { status });
	});
	return requests;
}

test("hydrates model data from bytes that match the pinned revision", async () => {
	writePin(revision);
	const requests = mockPiDev(body, 200);
	await hydratePinnedModelData(root);
	assert.deepEqual(requests, [url]);
	const provider = JSON.parse(readFileSync(join(root, dataDir, "test-provider.json"), "utf8"));
	assert.deepEqual(provider, { "openai-completions": { "chat:model-a": model } });
});

for (const row of [
	{
		name: "mismatched catalog bytes",
		pin: revision,
		body: `${body}\n`,
		status: 200,
		requests: [url],
		error: new RegExp(`Catalog revision ${revision} does not match its content`),
	},
	{
		name: "malformed pin",
		pin: `${revision.slice(0, -1)}g`,
		body,
		status: 200,
		requests: [],
		error: /Invalid revision in nix\/model-catalog\.json/,
	},
	{
		name: "non-OK HTTP response",
		pin: revision,
		body,
		status: 503,
		requests: [url],
		error: new RegExp(`Catalog revision ${revision} is unavailable: HTTP 503`),
	},
]) {
	test(`refuses ${row.name} without hydrating model data`, async () => {
		writePin(row.pin);
		const requests = mockPiDev(row.body, row.status);
		await assert.rejects(hydratePinnedModelData(root), row.error);
		assert.deepEqual(requests, row.requests);
		assert.equal(existsSync(join(root, dataDir)), false);
	});
}
