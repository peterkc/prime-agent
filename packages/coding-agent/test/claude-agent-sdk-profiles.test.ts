import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { claudeChildEnv } from "../src/core/extensions/builtin/claude-agent-sdk-ops.js";
import {
	type ClaudeProfile,
	claudeConfigDir,
	listedProfiles,
	loginCommand,
	parseProfiles,
	selectProfile,
} from "../src/core/extensions/builtin/claude-agent-sdk-profiles.js";
import { pair } from "./helpers/claude-sdk-profile.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

it.each([
	["implicit", {}, ["default"], "default"],
	["ordered", { profiles: pair }, ["one", "two"], "one"],
	["active", { profiles: pair, active: "two" }, ["one", "two"], "two"],
] as const)("AC-15 lists the %s profiles in order", (_, settings, names, first) => {
	expect(listedProfiles(settings).map((p) => p.name)).toEqual(names);
	expect(selectProfile(settings).profile.name).toBe(first);
});

it.each([
	["ASCII case", "/x/profiles/B", "/x/profiles/b"],
	["trailing slash", "/x/p/b/", "/x/p/b"],
	["parent segment", "/x/p/old/../b", "/x/p/b"],
])("FR-39 rejects profile folders that differ only by %s", (_, first, second) => {
	expect(() =>
		parseProfiles({
			profiles: [
				{ name: "first", config_dir: first },
				{ name: "second", config_dir: second },
			],
		}),
	).toThrow(/config_dir.*first.*second/);
});

it.each([
	["inherited", "/Inherited/Claude", "/inherited/claude/"],
	["default", undefined, join(homedir(), ".CLAUDE")],
])("FR-39 rejects a config_dir equal to the %s folder of the folderless profile", (_, inherited, configured) => {
	vi.stubEnv("CLAUDE_CONFIG_DIR", inherited);
	expect(() => parseProfiles({ profiles: [{ name: "plain" }, { name: "work", config_dir: configured }] })).toThrow(
		/config_dir.*plain.*work/,
	);
});
it.each<[string, ClaudeProfile, string | undefined]>([
	["configured", { name: "work", config_dir: "/work" }, "/inherited"],
	["folderless inherited", { name: "plain" }, "/inherited"],
	["folderless default", { name: "plain" }, undefined],
])("FR-16 FR-39 use one folder for the login command, logout and query of a %s profile", (_, profile, inherited) => {
	vi.stubEnv("CLAUDE_CONFIG_DIR", inherited);
	const folder = claudeConfigDir(profile);
	expect(claudeChildEnv(undefined, profile.config_dir).CLAUDE_CONFIG_DIR).toBe(folder);
	expect(loginCommand(folder)).toBe(folder ? `CLAUDE_CONFIG_DIR=${folder} claude auth login` : "claude auth login");
});

it.each([
	[undefined, false, "two", undefined],
	["two", false, "two", undefined],
	["one", false, "two", "one"],
	["one", true, "one", undefined],
	["gone", false, "two", undefined],
] as const)(
	"AC-74 AC-75 selects stored %s (pinned=%s) against an ordered family list",
	(name, pinned, expected, routedFrom) => {
		const chosen = selectProfile({ profiles: pair, active: "one" }, name ? { profile: name, pinned } : undefined, [
			pair[1],
		]);
		expect(chosen.profile.name).toBe(expected);
		expect(chosen.routedFrom).toBe(routedFrom);
		expect(chosen.removed).toBe(name === "gone" ? "gone" : undefined);
	},
);
