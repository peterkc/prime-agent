import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hydrateModelCatalogBytes } from "./update-model-catalog-pin.mjs";

export async function hydratePinnedModelData(root) {
	const pin = JSON.parse(readFileSync(join(root, "nix/model-catalog.json"), "utf8"));
	const revision = pin?.revision;
	if (typeof revision !== "string" || !/^sha256-[0-9a-f]{64}$/.test(revision)) {
		throw new Error("Invalid revision in nix/model-catalog.json: expected sha256- followed by 64 lowercase hex digits");
	}
	const url = `https://pi.dev/api/models/revisions/${revision}?types=chat,image,classifier`;
	const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
	if (!response.ok) throw new Error(`Catalog revision ${revision} is unavailable: HTTP ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	const digest = createHash("sha256").update(bytes).digest("hex");
	if (`sha256-${digest}` !== revision) throw new Error(`Catalog revision ${revision} does not match its content`);

	hydrateModelCatalogBytes(root, bytes);
	console.log(`Hydrated model data from catalog revision ${revision}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	await hydratePinnedModelData(resolve(import.meta.dirname, ".."));
}
