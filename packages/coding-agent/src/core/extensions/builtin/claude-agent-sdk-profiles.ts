/*!
 * Adapted from rynfar/meridian src/proxy/profileRename.ts at commit 510da1d9 (MIT, per its README)
 *
 * MIT License
 *
 * Copyright (c) 2026 Trevor Walker
 * (per the upstream LICENSE added after 510da1d9).
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { StreamFailureError } from "@earendil-works/pi-ai";

export interface ClaudeProfile {
	readonly name: string;
	readonly config_dir?: string;
}
export interface ProfileSettings {
	readonly profiles?: readonly ClaudeProfile[];
	readonly active?: string;
}
export interface ProfileRecord {
	readonly profile: string;
	readonly pinned: boolean;
}
const implicitProfile: ClaudeProfile = { name: "default" };
export function listedProfiles(settings: ProfileSettings): readonly ClaudeProfile[] {
	return settings.profiles ?? [implicitProfile];
}
export function validateNewName(name: unknown, listed: readonly ClaudeProfile[]): asserts name is string {
	if (typeof name !== "string" || !name.length || /[^a-zA-Z0-9_-]/.test(name))
		throw Error("Invalid profile name. Use letters, numbers, hyphens and underscores.");
	if (listed.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw Error(`Profile ${name} already exists.`);
}
export function parseProfiles(value: Record<string, unknown>): ProfileSettings {
	let profiles: ClaudeProfile[] | undefined;
	if (value.profiles !== undefined) {
		if (!Array.isArray(value.profiles) || !value.profiles.length) throw Error("expected a nonempty profiles list");
		profiles = [];
		const folders = new Map<string, string>();
		for (const entry of value.profiles as unknown[]) {
			if (!entry || typeof entry !== "object" || !("name" in entry)) throw Error("expected a named profile");
			const name = entry.name;
			validateNewName(name, profiles);
			const folder = "config_dir" in entry ? entry.config_dir : undefined;
			if (folder !== undefined && (typeof folder !== "string" || !folder.trim() || folder.includes("\0")))
				throw Error(`expected a config_dir for ${name}`);
			if (folder !== undefined && !isAbsolute(folder)) throw Error(`expected an absolute config_dir for ${name}`);
			if (folder === undefined && profiles.some((p) => !p.config_dir))
				throw Error("only one profile can use the default config folder");
			const profile = { name, config_dir: folder };
			const key = claudeFolderKey(profile);
			const owner = folders.get(key);
			if (owner !== undefined) throw Error(`config_dir is shared by profiles ${owner} and ${name}`);
			folders.set(key, name);
			profiles.push(profile);
		}
	}
	const active = value.active;
	if (
		active !== undefined &&
		(typeof active !== "string" || !listedProfiles({ profiles }).some((p) => p.name === active))
	)
		throw Error("active must name a listed profile");
	return { profiles, active };
}
export function selectProfile(
	settings: ProfileSettings,
	record?: ProfileRecord,
	route?: readonly ClaudeProfile[],
): { readonly profile: ClaudeProfile; readonly removed?: string; readonly routedFrom?: string } {
	const profiles = listedProfiles(settings);
	const stored = profiles.find((p) => p.name === record?.profile);
	if (stored) {
		if (route && !record?.pinned && !route.some((p) => p.name === stored.name))
			return { profile: route[0], routedFrom: stored.name };
		return { profile: stored };
	}
	if (record?.pinned)
		throw new StreamFailureError(`Pinned Claude profile ${record.profile} is no longer listed.`, {
			kind: "invalid_request",
		});
	return {
		profile: route?.[0] ?? profiles.find((p) => p.name === settings.active) ?? profiles[0],
		removed: record?.profile,
	};
}
/** The CLAUDE_CONFIG_DIR value claude sees for a profile: its config_dir, else the one Prime inherited. */
export function claudeConfigDir(profile: ClaudeProfile): string | undefined {
	return profile.config_dir ?? process.env.CLAUDE_CONFIG_DIR;
}
/** The folder claude uses for a profile, with ASCII letters folded. Compares paths only; reads no files. */
export function claudeFolderKey(profile: ClaudeProfile) {
	const folder = resolve(claudeConfigDir(profile) ?? join(homedir(), ".claude"));
	return folder.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}
export function loginCommand(folder?: string) {
	if (folder === undefined) return "claude auth login";
	const escaped = /^[a-zA-Z0-9_./:-]+$/.test(folder) ? folder : `'${folder.replaceAll("'", "'\\''")}'`;
	return `CLAUDE_CONFIG_DIR=${escaped} claude auth login`;
}
export function loginError(profile: ClaudeProfile) {
	return profile.config_dir
		? `Claude is not logged in for profile ${profile.name}. Run ${loginCommand(profile.config_dir)}.`
		: `Claude is not logged in. Run ${loginCommand(claudeConfigDir(profile))}.`;
}
