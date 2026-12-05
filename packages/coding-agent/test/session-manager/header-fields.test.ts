import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { FileStorageBackend } from "../fixtures/host-storage-backend.ts";

describe("host session headers", () => {
	it.each([0, 2])("keeps rlmDepth %i after open and reopen", (rlmDepth) => {
		const dir = mkdtempSync(join(tmpdir(), "host-header-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const backend = new FileStorageBackend();
		const path = join(dir, "session.jsonl");
		const header = { ...SessionManager.inMemory(dir).getHeader()!, rlmDepth };
		backend.rewrite(path, [header], "create");
		const line = readFileSync(path, "utf8");
		const read = vi.spyOn(backend, "read");
		for (let i = 0; i < 2; i++) {
			const session = SessionManager.open(path, undefined, undefined, backend);
			expect(session.getHeader()).toEqual(header);
			expect(read).toHaveBeenCalledWith(path);
			read.mockClear();
			expect(readFileSync(path, "utf8")).toBe(line);
		}
	});
});
