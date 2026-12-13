import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Return the lexical socket identity without requiring the socket to exist. */
export function normalizeSocketPath(socketPath: string, baseDir?: string): string {
	if (process.platform === "win32") {
		return socketPath.toLowerCase();
	}
	return baseDir ? resolve(baseDir, socketPath) : resolve(socketPath);
}

export function daemonDisplayName(socketPath: string, isDefault: boolean): string {
	const stem = basename(socketPath).replace(/\.sock$/, "");
	return isDefault ? "default" : stem.replace(/-\d+$/, "");
}

/** Resolve directory aliases without following a symlink at the socket itself. */
export function canonicalDaemonSocketPath(socketPath: string): string {
	const normalized = normalizeSocketPath(socketPath);
	if (process.platform === "win32") return normalized;
	try {
		return join(realpathSync.native(dirname(normalized)), basename(normalized));
	} catch {
		// The socket directory may not exist yet.
		return normalized;
	}
}
