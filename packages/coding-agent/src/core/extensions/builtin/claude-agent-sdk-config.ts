import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { StreamFailureError } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { writeFileAtomicSync } from "../../../utils/atomic-file.js";

const defaultIdleTimeoutSeconds = 300;
const maxIdleTimeoutSeconds = 0x7fffffff / 1_000;

export interface ClaudeSettings {
	readonly enabled?: boolean;
	readonly claudePath?: string;
	readonly idleTimeoutSeconds: number;
	readonly maxConcurrentQueries?: number;
	readonly transcriptRetentionDays?: number;
	readonly maxBudgetUsd?: number;
	readonly fallbackModel?: string;
	readonly debugLogging?: boolean;
}

export type ClaudeSettingsPatch = { -readonly [K in keyof Omit<ClaudeSettings, "enabled">]?: ClaudeSettings[K] };

function parseSettings(value: Record<string, unknown>): ClaudeSettings {
	const enabled = "enabled" in value ? value.enabled : false;
	if (typeof enabled !== "boolean") throw Error("expected a boolean enabled");
	if (!enabled) return { enabled, idleTimeoutSeconds: defaultIdleTimeoutSeconds };
	const { claudePath, fallbackModel, debugLogging } = value;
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
	return {
		enabled,
		claudePath,
		idleTimeoutSeconds,
		fallbackModel,
		debugLogging,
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

export function checkClaudeSettingsEdit(settings: ClaudeSettings, patch: ClaudeSettingsPatch): void {
	parseSettings({ ...settings, ...patch });
}

export async function saveClaudeSettings(agentDir: string, patch: ClaudeSettingsPatch): Promise<void> {
	const path = join(agentDir, "claude-sdk.json");
	const release = await lockfile.lock(path, {
		realpath: false,
		retries: { retries: 10, minTimeout: 25, maxTimeout: 200 },
	});
	try {
		let next: Record<string, unknown>;
		try {
			const current = readSettingsFile(path);
			if (!current || !parseSettings(current).enabled) throw Error("provider is switched off. Run /reload.");
			next = { ...current, ...patch };
			parseSettings(next);
		} catch (error) {
			throw settingsError(path, error);
		}
		writeFileAtomicSync(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
	} finally {
		await release();
	}
}
