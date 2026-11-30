import assert from "node:assert/strict";
import test from "node:test";
import { parseCatalogRevision, verifyCatalogBytes } from "./hydrate-pinned-model-data.mjs";

const revision = "sha256-44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";

test("accepts catalog bytes that match the pin", () => {
	assert.doesNotThrow(() => verifyCatalogBytes(Buffer.from("{}"), parseCatalogRevision(revision)));
});

test("refuses mismatched catalog bytes and names the revision", () => {
	assert.throws(() => verifyCatalogBytes(Buffer.from("[]"), revision), new RegExp(revision));
});

test("refuses a malformed catalog revision", () => {
	assert.throws(() => parseCatalogRevision(`${revision.slice(0, -1)}g`), /Invalid revision in nix\/model-catalog\.json/);
});
