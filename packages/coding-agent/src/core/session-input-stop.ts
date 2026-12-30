import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonUpdateRestartQueue } from "../modes/daemon/daemon-protocol.js";
import { writeFileAtomicSync } from "../utils/atomic-file.js";
import type { InputSource } from "./extensions/types.js";

export function assertRpcInputAllowed(
	session: { readonly isUserStopped: boolean },
	source: InputSource | undefined,
): void {
	if (source === "rpc" && session.isUserStopped) {
		throw new Error(
			"This session is stopped. Disconnect the RPC client, then send a prompt from the terminal UI or run `prime-agent -p --resume <session> <prompt>`.",
		);
	}
}

const filename = "user-stop";
const contents = "stopped\n";
/** The time of the last lift. A reopened session needs it for the jobs that waited. */
const liftFilename = "user-stop-lifted";

type UserStopRecord = { status: "missing" } | { status: "stopped" } | { status: "unreadable"; error: unknown };

export function readUserStop(artifactDir: string | undefined): UserStopRecord {
	if (!artifactDir) return { status: "missing" };
	const path = join(artifactDir, filename);
	try {
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (!entry) return { status: "missing" };
		// Waiting input may follow the first line. Only the session that opens it reads that.
		if (!entry.isFile() || !readFileSync(path, "utf8").startsWith(contents)) {
			return { status: "unreadable", error: new Error(`Incomplete or invalid stop record at ${path}`) };
		}
		return { status: "stopped" };
	} catch (error) {
		return { status: "unreadable", error };
	}
}

export function persistUserStop(artifactDir: string | undefined): void {
	if (!artifactDir) return;
	mkdirSync(artifactDir, { recursive: true });
	try {
		// Create the marker at its final path. An interrupted write must still be read as stopped.
		writeFileSync(join(artifactDir, filename), contents, { flag: "wx", mode: 0o600, flush: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

/** The waiting input of a record that reads as stopped. Throws when that part is not usable. */
export function readUserStopInput(artifactDir: string): DaemonUpdateRestartQueue | undefined {
	const text = readFileSync(join(artifactDir, filename), "utf8").slice(contents.length);
	if (!text) return;
	// Only the JSON syntax is checked here. The restore does not check every field.
	return JSON.parse(text) as DaemonUpdateRestartQueue;
}

/** Replaces the waiting input in an existing stop record. False when there is no record, which is never created here. */
export function saveUserStopInput(artifactDir: string, input: string): boolean {
	const path = join(artifactDir, filename);
	if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return false;
	writeFileAtomicSync(path, `${contents}${input}`, { mode: 0o600, fsync: true });
	return true;
}

/** Writes the bare stop over an existing record in place, which needs no right to replace files beside it. */
export function dropUserStopInput(artifactDir: string): void {
	const path = join(artifactDir, filename);
	// A link is left alone: a write would change its target.
	if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) writeFileSync(path, contents, { flush: true });
}

export function clearUserStop(
	artifactDir: string | undefined,
	liftedAt: number,
): { path: string; error: unknown; keptInput: boolean } | undefined {
	if (!artifactDir) return;
	const path = join(artifactDir, filename);
	// Saved before the removal: an exit between the two leaves the session stopped.
	try {
		mkdirSync(artifactDir, { recursive: true });
		writeFileAtomicSync(join(artifactDir, liftFilename), `${liftedAt}\n`, { mode: 0o600, fsync: true });
	} catch (error) {
		console.warn(`Warning: Could not save the stop lift time: ${String(error)}`);
	}
	try {
		rmSync(path, { force: true });
	} catch (error) {
		// The record stays. Drop its input, so that a later open does not deliver it again.
		try {
			dropUserStopInput(artifactDir);
			return { path, error, keptInput: false };
		} catch {
			return { path, error, keptInput: true };
		}
	}
}

export function readUserStopLift(artifactDir: string | undefined): number | undefined {
	if (!artifactDir) return;
	try {
		const text = readFileSync(join(artifactDir, liftFilename), "utf8");
		if (/^\d+\n$/.test(text)) return Number(text);
		throw new Error("invalid content");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			console.warn(`Warning: Could not read stop lift record: ${String(error)}`);
	}
}
