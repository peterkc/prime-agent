import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
	interface ProvidedContext {
		kernelVenv: string;
	}
}

export default function setup(project: TestProject): () => void {
	// Only kernel callers bootstrap it. The bootstrap lock and version check coordinate reuse.
	const root = mkdtempSync(join(tmpdir(), "prime-agent-test-kernel-"));
	project.provide("kernelVenv", join(root, "venv"));
	return () => rmSync(root, { recursive: true, force: true });
}
