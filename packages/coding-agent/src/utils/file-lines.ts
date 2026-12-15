import { closeSync, createReadStream, openSync, readSync } from "node:fs";

export function readFirstLineSync(filePath: string, maxBytes = 64 * 1024): string | undefined {
	const fd = openSync(filePath, "r");
	const chunks: Buffer[] = [];
	let position = 0;

	try {
		const buffer = Buffer.alloc(1024);
		while (position < maxBytes) {
			const bytesToRead = Math.min(buffer.length, maxBytes - position);
			const bytesRead = readSync(fd, buffer, 0, bytesToRead, position);
			if (bytesRead === 0) {
				break;
			}

			const chunk = buffer.subarray(0, bytesRead);
			const newlineIndex = chunk.indexOf(0x0a);
			if (newlineIndex !== -1) {
				chunks.push(Buffer.from(chunk.subarray(0, newlineIndex)));
				return Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
			}

			chunks.push(Buffer.from(chunk));
			position += bytesRead;
		}
	} finally {
		closeSync(fd);
	}

	if (chunks.length === 0) {
		return undefined;
	}
	return Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
}

/** Read the bytes in [start, endExclusive), stopping early at EOF. */
export function readBytesSync(filePath: string, start: number, endExclusive: number): Buffer {
	const length = Math.max(0, endExclusive - start);
	const buffer = Buffer.alloc(length);
	const fd = openSync(filePath, "r");
	try {
		let offset = 0;
		while (offset < length) {
			const bytesRead = readSync(fd, buffer, offset, length - offset, start + offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		return buffer.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

export function* readFileChunksSync(filePath: string, limit = Infinity): Generator<Buffer> {
	const fd = openSync(filePath, "r");
	try {
		while (limit > 0) {
			const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, limit));
			const count = readSync(fd, buffer);
			if (!count) break;
			limit -= count;
			yield buffer.subarray(0, count);
		}
	} finally {
		closeSync(fd);
	}
}

export interface ReadLinesRange {
	start?: number;
	/** Inclusive, as in createReadStream: bounds the read to a stat() snapshot so a growing file cannot extend the scan. */
	end?: number;
}

class BufferLineSplitter {
	private readonly pending: Buffer[] = [];
	private pendingBytes = 0;

	*add(buffer: Buffer): Generator<Buffer> {
		let start = 0;
		while (start < buffer.length) {
			const end = buffer.indexOf(0x0a, start);
			if (end === -1) {
				const part = buffer.subarray(start);
				this.pending.push(part);
				this.pendingBytes += part.length;
				break;
			}
			const part = buffer.subarray(start, end);
			if (this.pending.length) {
				this.pending.push(part);
				this.pendingBytes += part.length;
				yield this.finish()!;
			} else {
				yield part;
			}
			start = end + 1;
		}
	}

	finish(): Buffer | undefined {
		if (!this.pending.length) return undefined;
		const line = Buffer.concat(this.pending, this.pendingBytes);
		this.pending.length = 0;
		this.pendingBytes = 0;
		return line;
	}
}

export function* splitBufferLines(chunks: Iterable<Buffer>): Generator<{ line: Buffer; terminated: boolean }> {
	const splitter = new BufferLineSplitter();
	for (const chunk of chunks) {
		for (const line of splitter.add(chunk)) yield { line, terminated: true };
	}
	const tail = splitter.finish();
	if (tail) yield { line: tail, terminated: false };
}

export async function* readLinesAsBuffers(filePath: string, range?: ReadLinesRange): AsyncGenerator<Buffer> {
	const splitter = new BufferLineSplitter();
	for await (const chunk of createReadStream(filePath, range)) {
		yield* splitter.add(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	const tail = splitter.finish();
	if (tail) yield tail;
}
