import { basename, resolve } from "node:path";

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
