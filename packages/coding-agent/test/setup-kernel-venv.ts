import { accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
	interface ProvidedContext {
		kernelVenv: string;
		kernelUvBin: string;
	}
}

// Preserve uv when setup-env drops the PATH directory that contains Claude.
function preserveUv(root: string): string {
	const windows = process.platform === "win32";
	const uv = windows ? "uv.exe" : "uv";
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(dir)) continue;
		const candidate = join(dir, uv);
		try {
			accessSync(candidate, constants.X_OK);
		} catch {
			continue;
		}
		if (existsSync(join(dir, "claude"))) {
			const bin = join(root, "bin");
			mkdirSync(bin);
			if (windows) copyFileSync(candidate, join(bin, uv));
			else symlinkSync(candidate, join(bin, uv));
			return bin;
		}
		break;
	}
	return "";
}

export default function setup(project: TestProject): () => void {
	// Only kernel callers bootstrap it. The bootstrap lock and version check coordinate reuse.
	const root = mkdtempSync(join(tmpdir(), "prime-agent-test-kernel-"));
	try {
		project.provide("kernelVenv", join(root, "venv"));
		project.provide("kernelUvBin", preserveUv(root));
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
	return () => rmSync(root, { recursive: true, force: true });
}
