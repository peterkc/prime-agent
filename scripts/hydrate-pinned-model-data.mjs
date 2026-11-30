import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hydrateModelCatalog } from "../packages/ai/scripts/hydrate-model-catalog.ts";

export function parseCatalogRevision(revision) {
	if (typeof revision !== "string" || !/^sha256-[0-9a-f]{64}$/.test(revision)) {
		throw new Error("Invalid revision in nix/model-catalog.json: expected sha256- followed by 64 lowercase hex digits");
	}
	return revision;
}

export function verifyCatalogBytes(bytes, revision) {
	const digest = createHash("sha256").update(bytes).digest("hex");
	if (`sha256-${digest}` !== revision) throw new Error(`Catalog revision ${revision} does not match its content`);
}

async function hydratePinnedModelData() {
	const root = resolve(import.meta.dirname, "..");
	const pin = JSON.parse(readFileSync(join(root, "nix/model-catalog.json"), "utf8"));
	const revision = parseCatalogRevision(pin?.revision);
	const url = `https://pi.dev/api/models/revisions/${revision}?types=chat,image,classifier`;
	const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
	if (!response.ok) throw new Error(`Catalog revision ${revision} is unavailable: HTTP ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	verifyCatalogBytes(bytes, revision);

	const directory = mkdtempSync(join(tmpdir(), "pi-pinned-model-data-"));
	try {
		const catalogPath = join(directory, "models.all.json");
		writeFileSync(catalogPath, bytes);
		hydrateModelCatalog(join(root, "packages/ai"), catalogPath);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
	console.log(`Hydrated model data from catalog revision ${revision}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	await hydratePinnedModelData();
}
