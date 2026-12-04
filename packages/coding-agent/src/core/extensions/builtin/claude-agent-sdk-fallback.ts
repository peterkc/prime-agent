/*!
 * Adapted from rynfar/meridian src/proxy/routing.ts, src/proxy/models.ts,
 * and src/proxy/server.ts at commit 4c345af6.
 *
 * MIT License
 *
 * Copyright (c) 2026 Trevor Walker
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
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { readClaudeLimits } from "./claude-agent-sdk-ops.js";
import {
	type ClaudeProfile,
	claudeFolderKey,
	listedProfiles,
	type ProfileSettings,
} from "./claude-agent-sdk-profiles.js";

const hour = 60 * 60_000;
const weeklyCap = 8 * 24 * hour;
export type ClaudeModelFamily = "haiku" | "fable" | "opus" | "sonnet";
export function claudeModelFamily(model: string): ClaudeModelFamily {
	if (model.includes("haiku")) return "haiku";
	if (model.includes("fable") || model.includes("mythos")) return "fable";
	if (model.includes("opus")) return "opus";
	return "sonnet";
}

interface LimitObservation {
	readonly rateLimitType?: string;
	readonly status: string;
	readonly utilization?: number;
	readonly resetsAt?: number;
	readonly isUsingOverage?: boolean;
	readonly seenAt?: number;
}
interface Cooldown {
	readonly until: number;
	readonly reportedReset: number;
	readonly reason: string;
	readonly family?: ClaudeModelFamily;
}

export function observeLimit(info: SDKRateLimitInfo & { readonly seenAt?: number }): LimitObservation {
	const reset = typeof info.resetsAt === "number" ? info.resetsAt * 1000 : undefined;
	return { ...info, resetsAt: reset !== undefined && Number.isFinite(new Date(reset).getTime()) ? reset : undefined };
}
export function readFallbackLimits(agentDir: string, profile: string): readonly LimitObservation[] {
	return Object.values(readClaudeLimits(agentDir, profile)).map(observeLimit);
}
const perModelBuckets: Readonly<Record<string, ClaudeModelFamily>> = {
	seven_day_opus: "opus",
	seven_day_sonnet: "sonnet",
	seven_day_fable: "fable",
};
export function cooldownForRejection(
	event: LimitObservation,
	snapshot: readonly LimitObservation[],
	family: ClaudeModelFamily,
	now: number,
): Cooldown | undefined {
	const type = event.rateLimitType;
	const bucket = type && Object.hasOwn(perModelBuckets, type) ? perModelBuckets[type] : undefined;
	if (type && bucket === family) {
		const reset = event.resetsAt;
		if (reset !== undefined && reset > now)
			return { until: Math.min(reset, now + weeklyCap), reportedReset: reset, reason: type, family };
		return;
	}
	// The current event replaces the old observation of that same window.
	const windows = [event, ...snapshot.filter((entry) => entry.rateLimitType !== type)];
	for (const window of ["seven_day", "five_hour"] as const) {
		const match = windows.find(
			(entry) =>
				entry.rateLimitType === window &&
				(entry.status === "rejected" || (entry.utilization ?? 0) >= 1) &&
				(entry.resetsAt ?? 0) > now,
		);
		if (match?.resetsAt !== undefined)
			return {
				until: Math.min(match.resetsAt, now + (window === "seven_day" ? weeklyCap : 6 * hour)),
				reportedReset: match.resetsAt,
				reason: type ?? window,
				family: undefined,
			};
	}
}

/** Extend-only profile-wide and model-only cooldowns, keyed by the folder rather than its display name. */
export class ProfileExhaustion {
	private readonly marks = new Map<string, Map<ClaudeModelFamily | undefined, Cooldown>>();
	mark(profile: ClaudeProfile, cooldown: Cooldown): void {
		const key = claudeFolderKey(profile);
		const scopes = this.marks.get(key) ?? new Map();
		const existing = scopes.get(cooldown.family);
		if (existing && existing.until >= cooldown.until) return;
		scopes.set(cooldown.family, cooldown);
		this.marks.set(key, scopes);
	}
	live(profile: ClaudeProfile, family: ClaudeModelFamily, now: number): Cooldown | undefined {
		const key = claudeFolderKey(profile);
		const scopes = this.marks.get(key);
		if (!scopes) return;
		for (const [scope, mark] of scopes) if (mark.until <= now) scopes.delete(scope);
		if (!scopes.size) this.marks.delete(key);
		const account = scopes.get(undefined);
		const model = scopes.get(family);
		return account && model ? (account.reportedReset >= model.reportedReset ? account : model) : (account ?? model);
	}
}
export const profileExhaustion = new ProfileExhaustion();
export const limitedSessionNotes = new Map<string, { readonly profile: string; readonly reason: string }>();

export function drawsExtraUsage(entries: readonly LimitObservation[], now: number): boolean {
	let newest: { readonly at: number; readonly drawing: boolean } | undefined;
	for (const entry of entries) {
		if (typeof entry.isUsingOverage !== "boolean" || typeof entry.seenAt !== "number") continue;
		if (entry.rateLimitType !== undefined && !["five_hour", "seven_day", "overage"].includes(entry.rateLimitType))
			continue;
		const live = entry.resetsAt !== undefined ? entry.resetsAt > now : now - entry.seenAt <= hour;
		if (live && (!newest || entry.seenAt > newest.at)) newest = { at: entry.seenAt, drawing: entry.isUsingOverage };
	}
	return newest?.drawing ?? false;
}

function orderForExtraUsage(
	order: readonly ClaudeProfile[],
	drawing: (p: ClaudeProfile) => boolean,
	available: (p: ClaudeProfile) => boolean,
) {
	const onOverage = order.filter(drawing);
	const onPlan = order.filter((p) => !onOverage.includes(p));
	if (onOverage.length && onPlan.some(available))
		return { order: [...onPlan, ...onOverage], lastResort: new Set(onOverage.map((p) => p.name)) };
	return { order, lastResort: new Set<string>() };
}
export function fallbackOrder(
	settings: ProfileSettings,
	candidates: readonly ClaudeProfile[],
	family: ClaudeModelFamily,
	tried: ReadonlySet<string>,
	limits: ReadonlyMap<string, readonly LimitObservation[]>,
	now: number,
) {
	const listed = listedProfiles(settings).filter((p) =>
		candidates.some((c) => c.name === p.name && claudeFolderKey(c) === claudeFolderKey(p)),
	);
	const active = listed.find((p) => p.name === settings.active);
	const order = active ? [active, ...listed.filter((p) => p !== active)] : listed;
	const available = (p: ClaudeProfile) => !tried.has(p.name) && !profileExhaustion.live(p, family, now);
	return { ...orderForExtraUsage(order, (p) => drawsExtraUsage(limits.get(p.name) ?? [], now), available), available };
}
