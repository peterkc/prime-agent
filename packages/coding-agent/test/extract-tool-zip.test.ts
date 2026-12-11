import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
		["an alternate data stream", { fileName: "readme.txt:evil" }, /invalid path component/i],
		["a mid-path drive", { fileName: "a/C:b" }, /invalid path component/i],
		["an empty component", { fileName: "a//b" }, /invalid path component/i],
		["a trailing space", { fileName: "folder " }, /invalid path component/i],
		["a trailing period", { fileName: "folder." }, /invalid path component/i],
		["a control character", { fileName: "a/\u0001b" }, /invalid path component/i],
		["a CON device", { fileName: "bundle/CON/item" }, /invalid path component/i],
		["a PRN device", { fileName: "PRN.txt" }, /invalid path component/i],
		["an AUX device", { fileName: "AUX" }, /invalid path component/i],
		["a NUL device", { fileName: "bundle/nul.txt" }, /invalid path component/i],
		["a COM1 device", { fileName: "Com1.log" }, /invalid path component/i],
		["a COM9 device", { fileName: "COM9" }, /invalid path component/i],
		["an LPT1 device", { fileName: "LPT1" }, /invalid path component/i],
		["an LPT9 device", { fileName: "lpt9.log" }, /invalid path component/i],
		["a CON device with a space before its extension", { fileName: "CON .txt" }, /invalid path component/i],
		["a NUL device with spaces before its extension", { fileName: "nul  .log" }, /invalid path component/i],
		["a COM0 device", { fileName: "Com0" }, /invalid path component/i],
		["an LPT0 device", { fileName: "lpt0.log" }, /invalid path component/i],
		["a COM¹ device", { fileName: "COM¹.txt" }, /invalid path component/i],
		["a COM² device", { fileName: "com²" }, /invalid path component/i],
		["a COM³ device", { fileName: "Com³.log" }, /invalid path component/i],
		["an LPT¹ device", { fileName: "lpt¹" }, /invalid path component/i],
		["an LPT² device", { fileName: "LPT².txt" }, /invalid path component/i],
		["an LPT³ device", { fileName: "Lpt³" }, /invalid path component/i],
		["oversized total", { uncompressedSize: 256 * 1024 * 1024 }, /size limit/i],
	] satisfies [string, Partial<yauzl.Entry>, RegExp][])(
		"refuses %s before any extraction",
		async (_label, changes, message) => {
			const zip = await withMetadata(changes);
			const read = vi.spyOn(zip, "openReadStreamPromise");
			await expect(extractToolZip(archive, target)).rejects.toThrow(message);
			expect(read).not.toHaveBeenCalled();
			expect(zip.listenerCount("entry")).toBe(0);
			expect(readdirSync(target)).toEqual([]);
		},
	);

	it("refuses a backslash separator in a real ZIP filename before any extraction", async () => {
		const zipBytes = Buffer.from(fixture);
		// Replace the same-length name in both the local header and central directory.
		const name = Buffer.from("bundle\\rg.exe");
		name.copy(zipBytes, zipBytes.indexOf("bundle/rg.exe"));
		name.copy(zipBytes, zipBytes.lastIndexOf("bundle/rg.exe"));
		writeFileSync(archive, zipBytes);
		await expect(extractToolZip(archive, target)).rejects.toThrow(/invalid characters/i);
		expect(readdirSync(target)).toEqual([]);
	});

	it("refuses an archive exceeding the entry-count cap without reading entries", async () => {
		const zip = await withMetadata({}, 1025);
		await expect(extractToolZip(archive, target)).rejects.toThrow(/too many entries/i);
		expect(zip.eachEntry).not.toHaveBeenCalled();
		expect(readdirSync(target)).toEqual([]);
	});

	it("removes an incomplete file when yauzl rejects a ZIP entry size mismatch", async () => {
		// A single-file ZIP with deflated readme.txt containing "notes".
		const zipBytes = Buffer.from(
			"UEsDBBQAAAAIAAAAIVCMphsBBwAAAAUAAAAKAAAAcmVhZG1lLnR4dMvLL0ktBgBQSwECFAMUAAAACAAAACFQjKYbAQcAAAAFAAAACgAAAAAAAAAAAAAAgAEAAAAAcmVhZG1lLnR4dFBLBQYAAAAAAQABADgAAAAvAAAAAAA=",
			"base64",
		);
		const centralDirectory = zipBytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
		zipBytes.writeUInt32LE(4, 22); // Local file header: uncompressed size.
		zipBytes.writeUInt32LE(4, centralDirectory + 24); // Central directory: uncompressed size.
		writeFileSync(archive, zipBytes);
		await expect(extractToolZip(archive, target)).rejects.toThrow(/too many bytes in the stream/i);
		expect(readdirSync(target)).toEqual([]);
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
