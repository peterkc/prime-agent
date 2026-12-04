import { expect, it } from "vitest";
import {
	claudeModelFamily,
	cooldownForRejection,
	ProfileExhaustion,
} from "../src/core/extensions/builtin/claude-agent-sdk-fallback.js";

const hour = 60 * 60_000;
const day = 24 * hour;
const now = 2_000_000_000_000;
const profile = { name: "one", config_dir: "/fixture-one" };
it.each([
	["five_hour", 2 * hour, "sonnet", 2 * hour, undefined],
	["five_hour", 10 * hour, "sonnet", 6 * hour, undefined],
	["seven_day", 3 * day, "sonnet", 3 * day, undefined],
	["seven_day", 10 * day, "sonnet", 8 * day, undefined],
	["seven_day_opus", 2 * day, "opus", 2 * day, "opus"],
	["seven_day_opus", 2 * day, "sonnet", undefined, undefined],
	["seven_day_fable", 2 * day, "fable", 2 * day, "fable"],
	["seven_day_overage_included", undefined, "sonnet", undefined, undefined],
	[undefined, undefined, "sonnet", undefined, undefined],
	["five_hour", -hour, "sonnet", undefined, undefined],
] as const)("AC-65 %s reset=%s for %s", (rateLimitType, delay, family, expected, scope) => {
	const event = { rateLimitType, status: "rejected", resetsAt: delay === undefined ? undefined : now + delay };
	const mark = cooldownForRejection(event, [], family, now);
	if (expected === undefined) expect(mark).toBeUndefined();
	else
		expect(mark).toEqual({
			until: now + expected,
			reportedReset: now + delay!,
			reason: rateLimitType,
			family: scope,
		});
});
it.each(["overage", "five_hour"])("AC-65 uses the longest exhausted window for %s", (rateLimitType) => {
	const mark = cooldownForRejection(
		{ status: "rejected", rateLimitType, resetsAt: now + 20 * day },
		[{ status: "rejected", rateLimitType: "seven_day", resetsAt: now + 4 * day }],
		"sonnet",
		now,
	);
	expect(mark).toMatchObject({ until: now + 4 * day, reportedReset: now + 4 * day });
});
it.each(["opus", "sonnet", undefined] as const)(
	"AC-65 folder keys, extend-only marks and exact expiry: %s",
	(family) => {
		const store = new ProfileExhaustion();
		const first = { until: now + 2 * hour, reportedReset: now + 10 * hour, reason: "five_hour", family };
		store.mark(profile, first);
		store.mark(profile, { ...first, until: now + hour, reportedReset: now + hour });
		const model = family ?? "sonnet";
		expect(store.live({ ...profile, name: "other" }, model, now + 2 * hour - 1)).toEqual(first);
		expect(store.live({ ...profile, config_dir: "/other" }, model, now)).toBeUndefined();
		if (family) expect(store.live(profile, "haiku", now)).toBeUndefined();
		expect(store.live(profile, model, now + 2 * hour)).toBeUndefined();
	},
);
it("AC-65 reports the later reset when account and model cooldowns overlap", () => {
	const store = new ProfileExhaustion();
	const account = { until: now + hour, reportedReset: now + hour, reason: "five_hour" };
	const model = { until: now + day, reportedReset: now + day, reason: "seven_day_opus", family: "opus" } as const;
	store.mark(profile, account);
	store.mark(profile, model);
	expect(store.live(profile, "opus", now)).toEqual(model);
	expect(store.live(profile, "sonnet", now)).toEqual(account);
});

it.each([
	["claude-fable", "fable"],
	["claude-mythos", "fable"],
	["claude-haiku", "haiku"],
	["claude-opus", "opus"],
	["claude-sonnet", "sonnet"],
	["unrecognized", "sonnet"],
] as const)("AC-65 AC-73 classifies %s", (model, family) => expect(claudeModelFamily(model)).toBe(family));
