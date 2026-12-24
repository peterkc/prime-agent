import { randomUUID } from "node:crypto";
import {
	closeSync,
	fchmodSync,
	lstatSync,
	openSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Replace the symlink target, not the link. Follow dangling links on first write too. */
export function resolveTarget(path: string): string {
	for (let hops = 0; hops < 32; hops++) {
		try {
			return realpathSync(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
		path = resolve(realpathSync(dirname(path)), readlinkSync(path));
	}
	throw new Error(`Too many symlink hops resolving ${path}`);
}

/** Publish a complete file beside its target without replacing it on failure. */
export function writeFileAtomicSync(
	path: string,
	data: string,
	options: { mode?: number; beforeRename?: () => void } = {},
): void {
	const target = resolveTarget(path);
	const existing = statSync(target, { throwIfNoEntry: false });
	const temporary = join(dirname(target), `${randomUUID()}.tmp`);
	const fd = openSync(temporary, "wx", existing ? 0o600 : options.mode);
	try {
		try {
			writeFileSync(fd, data, "utf8");
			if (existing) fchmodSync(fd, existing.mode & 0o7777);
		} catch (error) {
			try {
				closeSync(fd);
			} catch {
				// Preserve the write or mode error.
			}
			throw error;
		}
		closeSync(fd);
		options.beforeRename?.();
		renameSync(temporary, target);
	} catch (error) {
		try {
			rmSync(temporary, { force: true });
		} catch {
			// Preserve the operation error if cleanup also fails.
		}
		throw error;
	}
}
