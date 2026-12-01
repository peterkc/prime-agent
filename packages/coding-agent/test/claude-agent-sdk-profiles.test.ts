import { expect, it } from "vitest";
import {
	listedProfiles,
	parseProfiles,
	selectProfile,
} from "../src/core/extensions/builtin/claude-agent-sdk-profiles.js";
import { pair } from "./helpers/claude-sdk-profile.js";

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
])("L4-G2 rejects folders that differ only by %s", (_, first, second) => {
	expect(() =>
		parseProfiles({
			profiles: [
				{ name: "first", config_dir: first },
				{ name: "second", config_dir: second },
			],
		}),
	).toThrow(/config_dir.*first.*second/);
});
