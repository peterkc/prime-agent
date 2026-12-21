import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Keep private sessions and changelog markers out of the real product home, including in direct Vitest runs.
const productHome = mkdtempSync(join(tmpdir(), "pi-coding-test-"));
const previousHome = process.env.PI_AGENT_HOME;
process.env.PI_AGENT_HOME = productHome;

afterAll(() => {
	if (previousHome === undefined) delete process.env.PI_AGENT_HOME;
	else process.env.PI_AGENT_HOME = previousHome;
	rmSync(productHome, { recursive: true, force: true });
});
