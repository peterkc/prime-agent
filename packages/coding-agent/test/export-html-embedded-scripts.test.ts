import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { exportFromFile, exportSessionToHtml } from "../src/core/export-html/index.ts";
import { CURRENT_SESSION_VERSION, type SessionHeader, SessionManager } from "../src/core/session-manager.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

// Runs at a step on an open handle, so that a test can replace the path there.
const handleStep = vi.hoisted(() => ({
	run: undefined as ((step: "fstatSync" | "ftruncateSync") => void) | undefined,
}));

vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		fstatSync: (file: number) => {
			const stats = actual.fstatSync(file);
			handleStep.run?.("fstatSync");
			return stats;
		},
		ftruncateSync: (file: number, length?: number) => {
			handleStep.run?.("ftruncateSync");
			actual.ftruncateSync(file, length);
		},
	};
});

const templateDir = new URL("../src/core/export-html/", import.meta.url);
const readTemplateFile = (path: string) => readFileSync(new URL(path, templateDir), "utf-8");

// #12608
describe("HTML export embedded scripts", () => {
	let tempDir: string;
	let html: string;

	beforeAll(async () => {
		initTheme("dark");
		tempDir = mkdtempSync(join(tmpdir(), "pi-export-scripts-"));
		const header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "embedded-scripts-test",
			timestamp: new Date(0).toISOString(),
			cwd: tempDir,
		} satisfies SessionHeader;
		const sessionPath = join(tempDir, "session.jsonl");
		writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
		html = readFileSync(await exportFromFile(sessionPath, join(tempDir, "out.html")), "utf8");
	});

	afterAll(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("keeps the dollar sign in the header cost", () => {
		expect(html).toContain("$${totalCost.toFixed(3)}");
	});

	it.each(["template.js", "vendor/marked.min.js", "vendor/marked-cjk-friendly.min.js", "vendor/highlight.min.js"])(
		"embeds %s unchanged",
		(path) => {
			expect(html).toContain(readTemplateFile(path));
		},
	);
});

const header = { type: "session", version: CURRENT_SESSION_VERSION, id: "keeps-files", cwd: "/tmp" };
const transcript = `${JSON.stringify({ ...header, timestamp: new Date(0).toISOString() })}\n`;

describe.each([
	[
		"an open session",
		(input: string, output: string) => exportSessionToHtml(SessionManager.open(input), undefined, output),
	],
	["a session file", exportFromFile],
])("HTML export of %s keeps other files (#900)", (_name, exportTo) => {
	let dir: string;
	let input: string;

	beforeAll(() => initTheme("dark"));

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-export-keeps-"));
		input = join(dir, "input.jsonl");
		writeFileSync(input, transcript);
		return () => rmSync(dir, { recursive: true, force: true });
	});

	it.each([
		["a saved session", transcript],
		["a session that mentions the page title", `{"cwd":"/<title>Session Export</title>"}\n`],
		["another HTML page", "<!DOCTYPE html>\n<title>Notes</title>"],
		[
			"a page that only quotes the page title",
			"<!DOCTYPE html>\n<html>\n<head>\n<!-- <title>Session Export</title> -->\n<title>Notes</title>",
		],
		[
			"a page that quotes the page title in an attribute",
			'<!DOCTYPE html>\n<html>\n<head>\n<meta content="><title>Session Export</title>">\n<title>Notes</title>',
		],
	])("refuses to replace %s, also through a link", async (_target, content) => {
		const target = join(dir, "target");
		const link = join(dir, "link.html");
		writeFileSync(target, content);
		symlinkSync(target, link);

		for (const output of [target, link]) {
			await expect(exportTo(input, output)).rejects.toThrow(`not an exported page: ${output}`);
		}

		expect(readFileSync(target, "utf8")).toBe(content);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
	});

	it("writes a new path, fills an empty file and refreshes an earlier page", async () => {
		const empty = join(dir, "empty.html");
		writeFileSync(empty, "");
		await exportTo(input, empty);
		const page = readFileSync(empty, "utf8");
		expect(page).toContain("<title>Session Export</title>");
		const fresh = join(dir, "report.JSONL");
		await exportTo(input, fresh);
		expect(readFileSync(fresh, "utf8")).toBe(page);
		writeFileSync(empty, `${page}<!-- longer than the new page -->`);

		await exportTo(input, empty);

		expect(readFileSync(empty, "utf8")).toBe(page);
	});

	it("refreshes an earlier page with Windows line endings", async () => {
		const output = join(dir, "page.html");
		await exportTo(input, output);
		const page = readFileSync(output, "utf8");
		writeFileSync(output, page.replaceAll("\n", "\r\n"));

		await exportTo(input, output);

		expect(readFileSync(output, "utf8") === page).toBe(true);
	});
});

describe("HTML export destinations (#900)", () => {
	let dir: string;
	let input: string;

	beforeAll(() => initTheme("dark"));

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-export-keeps-"));
		input = join(dir, "input.jsonl");
		writeFileSync(input, transcript);
		return () => {
			handleStep.run = undefined;
			rmSync(dir, { recursive: true, force: true });
		};
	});

	it.each([
		{ step: "fstatSync" as const, outcome: "not an exported page" },
		{ step: "ftruncateSync" as const, outcome: "written" },
	])("keeps a file that takes the path at $step", async ({ step, outcome }) => {
		const output = join(dir, "page.html");
		const checked = join(dir, "checked.html");
		await exportFromFile(input, output);
		const oldPage = readFileSync(output, "utf8");
		writeFileSync(input, transcript.replace(header.id, "a-later-state"));
		const newPage = readFileSync(await exportFromFile(input, join(dir, "expected.html")), "utf8");
		expect(newPage).not.toBe(oldPage);
		let replaced = false;
		// The first step on a handle belongs to the output: the lookup of its kind, or the write after the check.
		handleStep.run = (current) => {
			if (replaced || current !== step) return;
			replaced = true;
			renameSync(output, checked);
			writeFileSync(output, "unrelated");
		};

		const result = await exportFromFile(input, output).then(
			() => "written",
			(error: Error) => error.message,
		);

		expect(replaced).toBe(true);
		expect(result).toContain(outcome);
		expect(readFileSync(output, "utf8")).toBe("unrelated");
		// The checked file takes the new page only when the path changed after the check.
		expect(readFileSync(checked, "utf8") === (step === "ftruncateSync" ? newPage : oldPage)).toBe(true);
	});

	it("does not bring back a page that is moved away after the first look", async () => {
		const output = join(dir, "page.html");
		await exportFromFile(input, output);
		let moved = false;
		handleStep.run = (current) => {
			if (moved || current !== "fstatSync") return;
			moved = true;
			renameSync(output, join(dir, "moved.html"));
		};

		const result = await exportFromFile(input, output).then(
			() => "written",
			(error: NodeJS.ErrnoException) => error.code,
		);

		expect(moved).toBe(true);
		expect(existsSync(output)).toBe(false);
		expect(result).toBe("ENOENT");
	});

	it("keeps the bytes that another writer puts in an empty file after the check", async () => {
		const page = readFileSync(await exportFromFile(input, join(dir, "expected.html")), "utf8");
		const output = join(dir, "page.html");
		const writer = openSync(output, "w");
		onTestFinished(() => closeSync(writer));
		let filled = false;
		handleStep.run = (current) => {
			if (filled || current !== "fstatSync") return;
			filled = true;
			writeSync(writer, "their bytes\n");
		};

		await exportFromFile(input, output);

		expect(filled).toBe(true);
		expect(readFileSync(output, "utf8") === `their bytes\n${page}`).toBe(true);
	});

	it("writes a new file that the creation mask makes unreadable", async () => {
		const output = join(dir, "page.html");
		const mask = process.umask(0o400);
		try {
			await exportFromFile(input, output);
		} finally {
			process.umask(mask);
		}

		chmodSync(output, 0o600);
		expect(readFileSync(output, "utf8")).toContain("<title>Session Export</title>");
	});

	it("writes to a device and a pipe as before", async () => {
		await expect(exportFromFile(input, "/dev/null")).resolves.toBe("/dev/null");
		const pipe = join(dir, "pipe");
		execFileSync("mkfifo", [pipe]);
		// The reader writes to a file: this process is blocked while it writes, so it cannot drain a second pipe.
		const received = join(dir, "received");
		const output = openSync(received, "w");
		const reader = spawn("cat", [pipe], { stdio: ["ignore", output, "inherit"] });
		closeSync(output);
		onTestFinished(() => void reader.kill());
		const closed = once(reader, "close");

		await exportFromFile(input, pipe);
		await closed;

		expect(readFileSync(received, "utf8")).toContain("<title>Session Export</title>");
	});
});
