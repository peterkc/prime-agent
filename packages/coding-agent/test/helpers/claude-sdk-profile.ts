import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const pair = [
	{ name: "one", config_dir: "/one" },
	{ name: "two", config_dir: "/two" },
];
export function recordPath(dir: string, id: string) {
	return join(dir, "claude-sdk", "profiles-by-session", `${createHash("sha256").update(id).digest("hex")}.json`);
}
export function seedRecord(dir: string, id: string, profile: string, pinned = false) {
	const path = recordPath(dir, id);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({ profile, pinned }));
}
export function record(dir: string, id: string) {
	return JSON.parse(readFileSync(recordPath(dir, id), "utf8"));
}
export function configure(f: { dir: string; path: string }, keys: Record<string, unknown>) {
	writeFileSync(join(f.dir, "claude-sdk.json"), JSON.stringify({ enabled: true, claudePath: f.path, ...keys }));
}
