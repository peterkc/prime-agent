import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type Entry, openPromise, validateFileName, type ZipFile } from "yauzl";

// Helper releases contain one executable and a few supporting files.
const MAX_ENTRIES = 1024;
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

interface ValidatedEntry {
	readonly entry: Entry;
	readonly parts: readonly string[];
	readonly directory: boolean;
}

async function validatedEntries(zip: ZipFile): Promise<ValidatedEntry[]> {
	if (zip.entryCount > MAX_ENTRIES) throw new Error("Helper ZIP has too many entries");
	const entries: ValidatedEntry[] = [];
	let totalBytes = 0;
	// yauzl 3.4's iterator validates file names and removes its listeners on exit.
	for await (const entry of zip.eachEntry()) {
		if (entry.isEncrypted()) throw new Error("Encrypted entries are not supported in helper ZIPs");
		if (!entry.canDecodeFileData()) throw new Error("Unsupported compression method in helper ZIP");
		const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
		if (mode === 0o120000) throw new Error("Symbolic links are not supported in helper ZIPs");
		totalBytes += entry.uncompressedSize;
		if (totalBytes > MAX_UNCOMPRESSED_BYTES) throw new Error("Helper ZIP exceeds uncompressed size limit");

		const directory =
			entry.fileName.endsWith("/") || mode === 0o040000 || (entry.externalFileAttributes & 0x10) !== 0;
		const nameError = validateFileName(entry.fileName);
		if (nameError) throw new Error(nameError);
		const parts = entry.fileName.split("/");
		if (directory && parts.at(-1) === "") parts.pop();
		// Reject ambiguous or invalid Windows path components even on other hosts.
		if (parts.some((part) => !part || /[<>:"|?*\u0000-\u001f]/.test(part) || /[. ]$/.test(part))) {
			throw new Error("Invalid path component in helper ZIP");
		}
		entries.push({ entry, parts, directory });
	}
	return entries;
}

async function ensureDirectory(directory: string): Promise<void> {
	try {
		await mkdir(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const dirStat = await lstat(directory);
		if (!dirStat.isDirectory()) throw new Error("Helper ZIP destination must be a real directory");
	}
}

function byteLimit(expectedBytes: number): Transform {
	let bytes = 0;
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			bytes += chunk.length;
			if (bytes > expectedBytes) {
				callback(new Error("Helper ZIP entry exceeds declared uncompressed size"));
				return;
			}
			callback(null, chunk);
		},
	});
}

/** Validate the entire central directory before extracting any files. */
export async function extractToolZip(archivePath: string, targetDir: string): Promise<void> {
	const archiveStat = await lstat(archivePath);
	if (!archiveStat.isFile()) throw new Error("Helper ZIP archive must be a regular file");
	const dirStat = await lstat(targetDir);
	if (!dirStat.isDirectory()) throw new Error("Helper ZIP destination must be a real directory");

	const zip = await openPromise(archivePath, { autoClose: false, strictFileNames: true, validateEntrySizes: true });
	try {
		const entries = await validatedEntries(zip);
		const controller = new AbortController();
		const onError = (error: Error) => controller.abort(error);
		zip.on("error", onError);
		try {
			const temporaryDir = await mkdtemp(join(targetDir, ".helper-zip-"));
			try {
				const temporaryFile = join(temporaryDir, "entry");
				for (const { entry, parts, directory } of entries) {
					controller.signal.throwIfAborted();
					let parent = targetDir;
					for (const part of directory ? parts : parts.slice(0, -1)) {
						parent = join(parent, part);
						await ensureDirectory(parent);
					}
					if (directory) continue;
					const destination = join(parent, parts.at(-1)!);
					const stream = await zip.openReadStreamPromise(entry);
					await pipeline(
						stream,
						byteLimit(entry.uncompressedSize),
						createWriteStream(temporaryFile, { flags: "wx" }),
						{
							signal: controller.signal,
						},
					);
					await rename(temporaryFile, destination);
				}
				controller.signal.throwIfAborted();
			} finally {
				await rm(temporaryDir, { recursive: true, force: true });
			}
		} finally {
			zip.off("error", onError);
		}
	} finally {
		const closed = once(zip, "close");
		zip.close();
		await closed;
	}
}
