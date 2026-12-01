import { expect, it } from "vitest";
import { listedProfiles, selectProfile } from "../src/core/extensions/builtin/claude-agent-sdk-profiles.js";
import { pair } from "./helpers/claude-sdk-profile.js";

it.each([
	["implicit", {}, ["default"], "default"],
	["ordered", { profiles: pair }, ["one", "two"], "one"],
	["active", { profiles: pair, active: "two" }, ["one", "two"], "two"],
] as const)("AC-15 lists the %s profiles in order", (_, settings, names, first) => {
	expect(listedProfiles(settings).map((p) => p.name)).toEqual(names);
	expect(selectProfile(settings).profile.name).toBe(first);
});
