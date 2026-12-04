import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { StreamFailureError } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { writeFileAtomicSync } from "../../../utils/atomic-file.js";

import type { ClaudeModelFamily } from "./claude-agent-sdk-fallback.js";
import {
	listedProfiles,
	type ProfileRecord,
	type ProfileSettings,
	parseProfiles,
	selectProfile,
} from "./claude-agent-sdk-profiles.js";

const defaultIdleTimeoutSeconds = 300;
const maxIdleTimeoutSeconds = 0x7fffffff / 1_000;

export interface ClaudeSettings extends ProfileSettings {
	readonly enabled?: boolean;
	readonly claudePath?: string;
	readonly idleTimeoutSeconds: number;
	readonly maxConcurrentQueries?: number;
	readonly transcriptRetentionDays?: number;
	readonly maxBudgetUsd?: number;
	readonly fallbackModel?: string;
	readonly debugLogging?: boolean;
	readonly emptyTurnRecovery?: boolean;
	readonly cacheKeepalive?: boolean;
	readonly profileFallback?: boolean;
	readonly modelProfiles?: Partial<Record<ClaudeModelFamily, readonly string[]>>;
}

export type ClaudeSettingsPatch = {
	-readonly [K in keyof Omit<ClaudeSettings, "enabled" | "modelProfiles" | keyof ProfileSettings>]?: ClaudeSettings[K];
};

function parseModelProfiles(raw: unknown, settings: ProfileSettings): ClaudeSettings["modelProfiles"] {
	if (raw === undefined) return;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("expected a modelProfiles object");
	const result: NonNullable<ClaudeSettings["modelProfiles"]> = {};
	const names = new Set(listedProfiles(settings).map((p) => p.name));
	for (const [family, list] of Object.entries(raw)) {
		if (family !== "haiku" && family !== "fable" && family !== "opus" && family !== "sonnet")
			throw Error(`unknown modelProfiles family ${family}`);
		if (
			!Array.isArray(list) ||
			!list.length ||
			!list.every((name: unknown) => typeof name === "string" && names.has(name)) ||
			new Set(list).size !== list.length
		)
			throw Error(`modelProfiles.${family} must be a nonempty list of distinct listed profile names`);
		result[family] = list;
	}
	return result;
}

function parseSettings(value: Record<string, unknown>): ClaudeSettings {
	const enabled = "enabled" in value ? value.enabled : false;
	if (typeof enabled !== "boolean") throw Error("expected a boolean enabled");
	if (!enabled) return { enabled, idleTimeoutSeconds: defaultIdleTimeoutSeconds };
	const { claudePath, fallbackModel, debugLogging, emptyTurnRecovery, cacheKeepalive, profileFallback } = value;
	if (claudePath !== undefined && (typeof claudePath !== "string" || !claudePath.trim()))
		throw Error("expected a nonempty claudePath");
	if (claudePath !== undefined && !isAbsolute(claudePath)) throw Error("expected an absolute claudePath");
	const idleTimeoutSeconds =
		value.idleTimeoutSeconds === undefined ? defaultIdleTimeoutSeconds : value.idleTimeoutSeconds;
	if (
		typeof idleTimeoutSeconds !== "number" ||
		!(idleTimeoutSeconds > 0 && idleTimeoutSeconds <= maxIdleTimeoutSeconds)
	)
		throw Error("expected idleTimeoutSeconds to be a positive number within the timer limit");
	function positiveNumber(key: string, integer = false) {
		const n = value[key];
		if (n === undefined) return;
		if (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || (integer && !Number.isSafeInteger(n)))
			throw Error(`expected ${key} to be a positive ${integer ? "integer" : "number"}`);
		return n;
	}
	if (fallbackModel !== undefined && (typeof fallbackModel !== "string" || !fallbackModel.trim()))
		throw Error("expected a nonempty fallbackModel");
	if (debugLogging !== undefined && typeof debugLogging !== "boolean") throw Error("expected a boolean debugLogging");
	if (emptyTurnRecovery !== undefined && typeof emptyTurnRecovery !== "boolean")
		throw Error("expected a boolean emptyTurnRecovery");
	if (cacheKeepalive !== undefined && typeof cacheKeepalive !== "boolean")
		throw Error("expected a boolean cacheKeepalive");
	if (profileFallback !== undefined && typeof profileFallback !== "boolean")
		throw Error("expected a boolean profileFallback");
	const profiles = parseProfiles(value);
	return {
		...profiles,
		modelProfiles: parseModelProfiles(value.modelProfiles, profiles),
		enabled,
		claudePath,
		idleTimeoutSeconds,
		fallbackModel,
		debugLogging,
		emptyTurnRecovery,
		cacheKeepalive,
		profileFallback,
		maxConcurrentQueries: positiveNumber("maxConcurrentQueries", true),
		transcriptRetentionDays: positiveNumber("transcriptRetentionDays", true),
		maxBudgetUsd: positiveNumber("maxBudgetUsd"),
	};
}

function readSettingsFile(path: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("expected an object");
		return value as Record<string, unknown>;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
		throw error;
	}
}

function settingsError(path: string, error: unknown) {
	const message = `Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`;
	return error instanceof Error && "code" in error
		? Error(message)
		: new StreamFailureError(message, { kind: "invalid_request" });
}

export function readClaudeSettings(agentDir: string): ClaudeSettings {
	const path = join(agentDir, "claude-sdk.json");
	try {
		const value = readSettingsFile(path);
		return value ? parseSettings(value) : { idleTimeoutSeconds: defaultIdleTimeoutSeconds };
	} catch (error) {
		throw settingsError(path, error);
	}
}

export function readTurnSettings(agentDir: string) {
	const settings = readClaudeSettings(agentDir);
	if (!settings.enabled)
		throw new StreamFailureError(`claude-sdk is switched off in ${join(agentDir, "claude-sdk.json")}. Run /reload.`, {
			kind: "invalid_request",
		});
	return settings;
}

export function checkClaudeSettingsEdit(settings: ClaudeSettings, patch: ClaudeSettingsPatch): void {
	parseSettings({ ...settings, ...patch });
}

async function withFileLock<T>(path: string, work: () => T): Promise<T> {
	const release = await lockfile.lock(path, {
		realpath: false,
		retries: { retries: 10, minTimeout: 25, maxTimeout: 200 },
	});
	try {
		return work();
	} finally {
		await release();
	}
}
function writeJson(path: string, value: unknown) {
	writeFileAtomicSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}
export async function saveClaudeSettings(
	agentDir: string,
	patch: ClaudeSettingsPatch | ((settings: ClaudeSettings) => ProfileSettings),
): Promise<void> {
	const path = join(agentDir, "claude-sdk.json");
	await withFileLock(path, () => {
		let next: Record<string, unknown>;
		try {
			const current = readSettingsFile(path);
			const settings = current && parseSettings(current);
			if (!settings?.enabled) throw Error("provider is switched off. Run /reload.");
			next = { ...current, ...(typeof patch === "function" ? patch(settings) : patch) };
			parseSettings(next);
		} catch (error) {
			throw settingsError(path, error);
		}
		writeJson(path, next);
	});
}
function profileRecordPath(agentDir: string, id: string): string {
	return join(agentDir, "claude-sdk", "profiles-by-session", `${createHash("sha256").update(id).digest("hex")}.json`);
}
function readProfileRecord(path: string): ProfileRecord | undefined {
	const raw = readSettingsFile(path);
	if (!raw) return;
	if (typeof raw.profile !== "string" || typeof raw.pinned !== "boolean")
		throw Error(`Invalid Claude profile record: ${path}`);
	return { profile: raw.profile, pinned: raw.pinned };
}
export function readClaudeProfileRecord(agentDir: string, id: string): ProfileRecord | undefined {
	return readProfileRecord(profileRecordPath(agentDir, id));
}
async function withRecord<T>(
	agentDir: string,
	id: string,
	work: (record: ProfileRecord | undefined, save: (record: ProfileRecord) => void) => T,
) {
	const path = profileRecordPath(agentDir, id);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	return withFileLock(path, () => work(readProfileRecord(path), (next) => writeJson(path, next)));
}
type ProfileSelection = ReturnType<typeof selectProfile> & {
	readonly move?: { readonly from: string; readonly reason: string };
};
export function selectClaudeProfile(
	agentDir: string,
	id?: string,
	choose?: (settings: ClaudeSettings, record?: ProfileRecord) => ProfileSelection,
) {
	function select(record?: ProfileRecord, save?: (record: ProfileRecord) => void) {
		const settings = readTurnSettings(agentDir);
		const selected: ProfileSelection = choose ? choose(settings, record) : selectProfile(settings, record);
		if (selected.profile.name !== record?.profile) save?.({ profile: selected.profile.name, pinned: false });
		return { ...selected, pinned: record?.pinned ?? false, settings };
	}
	return id ? withRecord(agentDir, id, select) : select();
}
export async function pinClaudeProfile(agentDir: string, id: string, name: string) {
	function check() {
		const settings = readClaudeSettings(agentDir);
		if (!settings.enabled || !listedProfiles(settings).some((p) => p.name === name))
			throw Error(`Claude profile ${name} is not listed.`);
	}
	check();
	await withRecord(agentDir, id, (_record, save) => {
		check();
		save({ profile: name, pinned: true });
	});
}
export async function unpinClaudeProfile(agentDir: string, id: string) {
	await withRecord(agentDir, id, (record, save) => {
		if (record?.pinned) save({ ...record, pinned: false });
	});
}
