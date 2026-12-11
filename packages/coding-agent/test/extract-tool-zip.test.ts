import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as yauzl from "yauzl";
import { extractToolZip } from "../src/utils/extract-tool-zip.js";

vi.mock("yauzl", async (importOriginal) => {
	const actual = await importOriginal<typeof yauzl>();
	return { ...actual, openPromise: vi.fn(actual.openPromise) };
});

// Ordinary ZIP: bundle/, bundle/rg.exe (deflated), readme.txt (stored), and a DOS directory with additional attribute bits.
const fixture = Buffer.from(
	"UEsDBBQAAAAAAIIli10AAAAAAAAAAAAAAAAHAAAAYnVuZGxlL1BLAwQUAAAACACCJYtd8B+b3A4AAAAMAAAADQAAAGJ1bmRsZS9yZy5leGXLSM0pSC1SSKosSS0GAFBLAwQUAAAAAACCJYtdjKYbAQUAAAAFAAAACgAAAHJlYWRtZS50eHRub3Rlc1BLAwQUAAAAAAAAACEAAAAAAAAAAAAAAAAABgAAAGV4dHJhc1BLAQIUAxQAAAAAAIIli10AAAAAAAAAAAAAAAAHAAAAAAAAAAAAEAD9QQAAAABidW5kbGUvUEsBAhQDFAAAAAgAgiWLXfAfm9wOAAAADAAAAA0AAAAAAAAAAAAAAIABJQAAAGJ1bmRsZS9yZy5leGVQSwECFAMUAAAAAACCJYtdjKYbAQUAAAAFAAAACgAAAAAAAAAAAAAAgAFeAAAAcmVhZG1lLnR4dFBLAQIUABQAAAAAAAAAIQAAAAAAAAAAAAAAAAAGAAAAAAAAAAAAEgAAAIsAAABleHRyYXNQSwUGAAAAAAQABADcAAAArwAAAAAA",
	"base64",
);
let root: string;
let archive: string;
let target: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "prime-helper-zip-"));
	archive = join(root, "helper.zip");
	target = join(root, "output");
	mkdirSync(target);
	writeFileSync(archive, fixture);
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

// Exercise rejection of decoded entry metadata without constructing malformed ZIP files.
async function withMetadata(changes: Partial<yauzl.Entry>, count?: number): Promise<yauzl.ZipFile> {
	const zip = await yauzl.openPromise(archive, { autoClose: false, strictFileNames: true });
	if (count !== undefined) zip.entryCount = count;
	const original = zip.eachEntry.bind(zip);
	vi.spyOn(zip, "eachEntry").mockImplementation(async function* () {
		for await (const entry of original()) {
			if (entry.fileName === "readme.txt") Object.assign(entry, changes);
			yield entry;
		}
	});
	vi.mocked(yauzl.openPromise).mockResolvedValueOnce(zip);
	return zip;
}

describe("helper ZIP extraction (#179)", () => {
	it("extracts stored and compressed files, both kinds of directory, and can replace files on a repeat", async () => {
		await extractToolZip(archive, target);
		expect(readdirSync(target).sort()).toEqual(["bundle", "extras", "readme.txt"]);
		expect(readFileSync(join(target, "bundle", "rg.exe"), "utf8")).toBe("helper bytes");
		expect(readFileSync(join(target, "readme.txt"), "utf8")).toBe("notes");
		expect(readdirSync(join(target, "extras"))).toEqual([]);
		writeFileSync(join(target, "readme.txt"), "stale");
		await extractToolZip(archive, target);
		expect(readdirSync(target).sort()).toEqual(["bundle", "extras", "readme.txt"]);
		expect(readFileSync(join(target, "readme.txt"), "utf8")).toBe("notes");
	});

	it.each([
		["symbolic links", { externalFileAttributes: 0o120000 << 16 }, /symbolic links/i],
		["encrypted entries", { generalPurposeBitFlag: 1 }, /encrypted/i],
		["unsupported compression", { compressionMethod: 99 }, /compression/i],
		["a parent component", { fileName: "../item" }, /invalid|relative/i],
		["an absolute name", { fileName: "/item" }, /absolute/i],
		["a backslash separator", { fileName: "folder\\item" }, /invalid|backslash/i],
		["a trailing period", { fileName: "folder." }, /invalid path component/i],
		["oversized total", { uncompressedSize: 256 * 1024 * 1024 }, /size limit/i],
	] satisfies [string, Partial<yauzl.Entry>, RegExp][])(
		"refuses %s before any extraction",
		async (_label, changes, message) => {
			const zip = await withMetadata(changes);
			const read = vi.spyOn(zip, "openReadStreamPromise");
			await expect(extractToolZip(archive, target)).rejects.toThrow(message);
			expect(read).not.toHaveBeenCalled();
			expect(zip.listenerCount("entry")).toBe(0);
			expect(zip.listenerCount("error")).toBe(0);
			expect(readdirSync(target)).toEqual([]);
		},
	);

	it("refuses an archive exceeding the entry-count cap without reading entries", async () => {
		const zip = await withMetadata({}, 1025);
		await expect(extractToolZip(archive, target)).rejects.toThrow(/too many entries/i);
		expect(zip.eachEntry).not.toHaveBeenCalled();
		expect(readdirSync(target)).toEqual([]);
	});

	it("removes an incomplete file when the byte-counting stream rejects ordinary excess bytes", async () => {
		const zip = await withMetadata({});
		const original = zip.openReadStreamPromise.bind(zip);
		vi.spyOn(zip, "openReadStreamPromise").mockImplementation(async (entry) =>
			entry.fileName === "readme.txt" ? Readable.from([Buffer.from("notes"), Buffer.from("!")]) : original(entry),
		);
		await expect(extractToolZip(archive, target)).rejects.toThrow(/declared uncompressed size/i);
		expect(existsSync(join(target, "readme.txt"))).toBe(false);
		expect(readdirSync(target)).toEqual(["bundle"]);
		expect(zip.listenerCount("error")).toBe(0);
	});

	it("refuses to extract into an existing non-directory path", async () => {
		const conflictingPath = join(target, "bundle");
		writeFileSync(conflictingPath, "unchanged");
		await expect(extractToolZip(archive, target)).rejects.toThrow(/real directory/i);
		expect(readFileSync(conflictingPath, "utf8")).toBe("unchanged");
		expect(readdirSync(target)).toEqual(["bundle"]);
	});

	it.each(["archive", "target"] as const)("refuses a symbolic link at the %s path", async (location) => {
		const source = location === "archive" ? archive : target;
		const link = join(root, "link");
		symlinkSync(source, link, location === "target" ? "junction" : "file");
		await expect(
			extractToolZip(location === "archive" ? link : archive, location === "target" ? link : target),
		).rejects.toThrow(location === "archive" ? /regular file/i : /real directory/i);
		expect(readdirSync(target)).toEqual([]);
	});
});
