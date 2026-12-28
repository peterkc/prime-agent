import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { processFileArguments, readFileArguments } from "../src/cli/file-processor.ts";

async function withFiles(test: (cwd: string) => Promise<void>) {
	const cwd = await mkdtemp(join(tmpdir(), "pi-file-arguments-"));
	try {
		await test(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

describe("launch file arguments", () => {
	it("resolves native paths once and reads the bytes present at each use", () =>
		withFiles(async (cwd) => {
			const path = join(cwd, "Capture d’écran.txt");
			const empty = join(cwd, "empty.txt");
			await writeFile(path, "\uFEFFclient bytes");
			await writeFile(empty, "");
			const { files, ...client } = await processFileArguments(["Capture d'écran.txt", "empty.txt"], undefined, cwd);
			expect(files).toEqual([path, empty]);
			expect(client).toEqual({
				text: `<file name="${path}">\nclient bytes\n</file>\n`,
				images: [],
			});
			await writeFile(path, "worker bytes");
			expect(await readFileArguments(files)).toEqual({
				text: `<file name="${path}">\nworker bytes\n</file>\n`,
				images: [],
			});
		}));

	it("reports the missing resolved file instead of falling back to a new spelling", () =>
		withFiles(async (cwd) => {
			const path = join(cwd, "it's attached.txt");
			await writeFile(path, "original");
			const { files } = await processFileArguments(["it's attached.txt"], undefined, cwd);
			await rm(path);
			await writeFile(join(cwd, "it’s attached.txt"), "different file");
			await expect(readFileArguments(files)).rejects.toThrow(`File not found: ${path}`);
		}));
});
