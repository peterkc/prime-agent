import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { loadEntriesFromFile } from "../../../src/core/session-manager.js";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.js";
import { createHarness } from "../harness.js";

async function savedSession() {
	const harness = await createHarness({ persistSession: true });
	onTestFinished(harness.cleanup);
	harness.setResponses([fauxAssistantMessage("the answer")]);
	await harness.session.prompt("the question");
	const file = harness.session.sessionFile;
	if (!file || !existsSync(file)) throw new Error("The session was not saved");
	return { ...harness, file };
}

describe("/export to a .jsonl path (#840)", () => {
	it("refuses its own session file", async () => {
		const { session, file } = await savedSession();
		const before = readFileSync(file);

		expect(() => session.exportToJsonl(file)).toThrow(`File already exists: ${file}`);

		expect(readFileSync(file)).toEqual(before);
	});

	it("refuses another saved session, also through a link", async () => {
		const { session, tempDir } = await savedSession();
		const { file: other } = await savedSession();
		const before = readFileSync(other);
		const link = join(tempDir, "link.jsonl");
		symlinkSync(other, link);

		expect(() => session.exportToJsonl(other)).toThrow("File already exists");
		expect(() => session.exportToJsonl(link)).toThrow("File already exists");

		expect(readFileSync(other)).toEqual(before);
	});

	it("refuses a broken link and creates nothing behind it", async () => {
		const { session, tempDir } = await savedSession();
		const target = join(tempDir, "gone.jsonl");
		const link = join(tempDir, "link.jsonl");
		symlinkSync(target, link);

		expect(() => session.exportToJsonl(link)).toThrow("File already exists");

		expect([existsSync(target), lstatSync(link).isSymbolicLink()]).toEqual([false, true]);
	});

	it("writes a new file in a new folder, and refuses to write it again", async () => {
		const { session, tempDir } = await savedSession();
		const target = join(tempDir, "exports", "copy.jsonl");

		expect(session.exportToJsonl(target)).toBe(target);

		const exported = readFileSync(target, "utf8");
		expect(loadEntriesFromFile(target)[0]).toMatchObject({ type: "session", id: session.sessionId });
		expect([exported.includes("the question"), exported.includes("the answer")]).toEqual([true, true]);
		expect(() => session.exportToJsonl(target)).toThrow("File already exists");
		expect(readFileSync(target, "utf8")).toBe(exported);
	});

	it("reports another write error as it is", async () => {
		const { session, tempDir } = await savedSession();
		const notAFolder = join(tempDir, "file");
		writeFileSync(notAFolder, "");

		expect(() => session.exportToJsonl(join(notAFolder, "copy.jsonl"))).toThrow("ENOTDIR");
	});

	// Where the file system ignores case, this path can name a saved session, and the HTML export replaces files.
	it.each(["copy.jsonl", "copy.JSONL"])("shows the refusal for /export %s", async (path) => {
		const exportToJsonl = vi.fn().mockRejectedValue(new Error(`File already exists: ${path}`));
		const exportToHtml = vi.fn();
		const showError = vi.fn();
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			agentConnection: { exportToJsonl, exportToHtml },
			showError,
			showStatus: vi.fn(),
		}) as { handleExportCommand(text: string): Promise<void> };

		await mode.handleExportCommand(`/export ${path}`);

		expect(exportToJsonl).toHaveBeenCalledWith(path);
		expect(exportToHtml).not.toHaveBeenCalled();
		expect(showError).toHaveBeenCalledWith(`Failed to export session: File already exists: ${path}`);
	});
});
