import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ReplKernelManager } from "../src/kernel/repl-manager.ts";

const python = fileURLToPath(new URL("../runtime/.venv/bin/python", import.meta.url));

it("pi-d9imw: keeps the previous snapshot after a failed retry and bootstrap-only disposal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-repl-"));
	const path = join(dir, "kernel-state.dill");
	const saved = Buffer.from("broken-payload-that-must-not-be-overwritten");
	const bootstrap = "import rlm";
	const manager = new ReplKernelManager({
		python,
		cwd: dir,
		orphanJournalParent: dir,
		bootstrapCode: bootstrap,
		snapshot: { path, manifestPath: join(dir, "kernel-state.json") },
	});
	try {
		writeFileSync(path, saved);
		await manager.start();
		expect(await manager.restoreState()).toBeNull();
		expect((await manager.execute(bootstrap)).status).toBe("ok");
		manager.markRestoredNamespaceFresh();
		await manager.shutdown({ snapshot: true });
		const retained = readdirSync(dir)
			.filter((name) => name.startsWith("kernel-state.dill"))
			.find((name) => readFileSync(join(dir, name)).equals(saved));
		expect(retained).toBeDefined();
	} finally {
		await manager.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});
