// Locations and result shapes for the kernel's persisted user namespace, which
// is revived when a session resumes. The kernel is otherwise spawned fresh on
// resume, leaving the model believing it still has access to variables/imports
// it defined earlier.
//
// Snapshotting is best-effort and per-variable: each top-level name is pickled
// with `dill` independently, so a single unpicklable object (open file, socket,
// GPU tensor, …) is skipped and reported rather than aborting the whole snapshot.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ScratchIndex } from "./shared.js";

function cleanNoticeText(text: string): string {
	return text.replace(/[\p{Cc}\u2028\u2029]/gu, " ");
}

export function kernelNotice(
	header: string,
	description: string,
	listLabel: string,
	names: readonly string[],
	index?: ScratchIndex | null,
): string {
	const shown = names.slice(0, 20).map((name) => cleanNoticeText(name.slice(0, 3001)));
	const entries =
		index?.entries
			.slice(0, 20)
			.map(([name, purpose]) => cleanNoticeText(`${name.slice(0, 118)}: ${purpose}`.slice(0, 120))) ?? [];
	for (;;) {
		const lines = [header, "", description];
		if (names.length) {
			const omitted = names.length - shown.length;
			lines.push(`${listLabel}: ${[...shown, ...(omitted ? [`and ${omitted} more`] : [])].join(", ")}.`);
		}
		if (index === null) lines.push("The scratch_index is unavailable.");
		else if (index?.status === "ignored")
			lines.push("scratch_index was ignored: it must be a plain dict of str to str.");
		else if (index?.total) {
			if (entries.length)
				lines.push("The scratch_index maps kernel names to their purpose so you can choose which values to reuse.");
			lines.push("scratch_index:", ...entries);
			if (index.total > entries.length) lines.push(`and ${index.total - entries.length} more`);
		}
		lines.push("Run dir() in ipython for the full list of names.");
		const content = lines.join("\n");
		if (content.length <= 3000) return content;
		if (entries.length) entries.pop();
		else shown.pop();
	}
}

export const PARTIAL_RESTORE_NOTICE =
	"After a new Python cell, the next save keeps the old files as kernel-state.unrestored-<id>.dill and kernel-state.unrestored-<id>.json in the session artifacts, if present.";

/** Default ceiling on a snapshot payload. Over-cap variables are skipped + reported. */
export const DEFAULT_SNAPSHOT_MAX_BYTES = 256 * 1024 * 1024;
/** Default ceiling for one serialized variable. */
export const DEFAULT_SNAPSHOT_MAX_VARIABLE_BYTES = 16 * 1024 * 1024;

/** Base filename for the kernel snapshot within a session's artifact directory. */
const KERNEL_STATE_BASENAME = "kernel-state";

export interface SnapshotResult {
	/** Top-level names successfully serialized into the payload. */
	saved: string[];
	/** Names that could not be serialized, with a short reason. */
	skipped: { name: string; reason: string }[];
	/** Oversized live variables removed by an explicit compaction snapshot. */
	pruned?: string[];
	/** Payload size on disk, in bytes. */
	bytes: number;
	path: string;
}

export interface RestoreResult {
	/** Names successfully revived into the kernel namespace. */
	restored: string[];
	/** Names present in the snapshot that failed to revive, with a short reason. */
	failed: { name: string; reason: string }[];
	path: string;
}

/** Absolute path to the dill payload within a session's artifact directory. */
export function snapshotPathIn(artifactDir: string): string {
	return join(artifactDir, `${KERNEL_STATE_BASENAME}.dill`);
}

/** Absolute path to the JSON manifest within a session's artifact directory. */
export function manifestPathIn(artifactDir: string): string {
	return join(artifactDir, `${KERNEL_STATE_BASENAME}.json`);
}

interface SnapshotManifest {
	readonly savedNames: readonly string[] | null;
	readonly skipped: readonly { name: string; reason?: string }[];
}

/** Read the manifest fields used by notices. File and JSON errors reach the caller. */
export function readSnapshotManifest(artifactDir: string): SnapshotManifest {
	const manifest: unknown = JSON.parse(readFileSync(manifestPathIn(artifactDir), "utf8"));
	if (!manifest || typeof manifest !== "object") return { savedNames: null, skipped: [] };
	const savedNames =
		"savedNames" in manifest && Array.isArray(manifest.savedNames)
			? manifest.savedNames.filter((name): name is string => typeof name === "string")
			: null;
	const skipped: { name: string; reason?: string }[] = [];
	if ("skipped" in manifest && Array.isArray(manifest.skipped)) {
		for (const entry of manifest.skipped) {
			if (entry && typeof entry === "object" && typeof entry.name === "string") {
				skipped.push({ name: entry.name, reason: typeof entry.reason === "string" ? entry.reason : undefined });
			}
		}
	}
	return { savedNames, skipped };
}
