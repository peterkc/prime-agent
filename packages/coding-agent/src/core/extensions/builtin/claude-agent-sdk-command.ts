import type { QuestionnaireForm } from "../../tools/questionnaire.js";
import type { ExtensionAPI, ExtensionUIContext } from "../types.js";
import {
	type ClaudeSettings,
	type ClaudeSettingsPatch,
	checkClaudeSettingsEdit,
	readClaudeSettings,
	saveClaudeSettings,
} from "./claude-agent-sdk-config.js";
import {
	claudeVersionSummary,
	describeClaudeLimit,
	readClaudeAuthStatus,
	readClaudeLimits,
	resolveClaudeExecutable,
} from "./claude-agent-sdk-ops.js";

const keys = [
	"claudePath",
	"idleTimeoutSeconds",
	"maxConcurrentQueries",
	"transcriptRetentionDays",
	"maxBudgetUsd",
	"fallbackModel",
	"debugLogging",
] as const;
type Setting = (typeof keys)[number];
const editAll = "Edit all settings";
const editOne = "Edit one setting";

function settingPrompt(key: Setting): string {
	return key === "transcriptRetentionDays"
		? `Set ${key} for all Claude Code transcripts in this config folder`
		: `Set ${key}`;
}

function formFor(settings: ClaudeSettings): QuestionnaireForm {
	const questions = keys.map((id) => ({
		id,
		label: id,
		prompt: `${settingPrompt(id)}${id === "debugLogging" ? "." : " (use Default to remove the override)."}`,
		options:
			id === "debugLogging"
				? [
						{ value: "true", label: "On" },
						{ value: "false", label: "Off" },
					]
				: [{ value: "", label: "Default" }],
		allowOther: id !== "debugLogging",
	}));
	const answers = Object.fromEntries(
		keys.map((key) => {
			const value = settings[key];
			return [
				key,
				{
					value: key === "debugLogging" ? String(value ?? false) : String(value ?? ""),
					wasCustom: value !== undefined && key !== "debugLogging",
				},
			];
		}),
	);
	return { questions, answers };
}

function applyAnswer(patch: ClaudeSettingsPatch, key: Setting, value: string) {
	switch (key) {
		case "debugLogging":
			if (value !== "true" && value !== "false") throw Error("Set debugLogging to On or Off.");
			patch.debugLogging = value === "true";
			return;
		case "claudePath":
		case "fallbackModel":
			patch[key] = value.trim() || undefined;
			return;
		case "idleTimeoutSeconds":
		case "maxConcurrentQueries":
		case "transcriptRetentionDays":
		case "maxBudgetUsd":
			patch[key] = value.trim() ? Number(value) : undefined;
			return;
		default: {
			const unhandled: never = key;
			throw Error(`Unknown Claude setting: ${unhandled}`);
		}
	}
}

function displaySetting(settings: ClaudeSettings, key: Setting): string {
	return `${key}: ${settings[key] ?? (key === "debugLogging" ? false : "default")}`;
}

async function openSettings(ui: ExtensionUIContext, agentDir: string, unavailable: boolean) {
	const settings = readClaudeSettings(agentDir);
	const version = await claudeVersionSummary(settings.claudePath);
	const labels = keys.map((key) => displaySetting(settings, key));
	const choice = await ui.select(`Claude SDK Settings\n${version}\n${labels.join("\n")}`, [editAll, editOne]);
	const patch: ClaudeSettingsPatch = {};
	if (choice === editAll) {
		const form = formFor(settings);
		const result = await ui.questionnaire(form);
		if (result === undefined) {
			ui.notify(`Form not submitted. To change one setting, choose ${editOne}.`, "info");
			return;
		}
		if (result.status !== "submitted") return;
		for (const key of keys) {
			const answer = result.answers[key];
			if (!answer) continue;
			const value = answer.wasCustom && answer.value === "(no response)" ? "" : answer.value;
			if (value !== form.answers[key].value) applyAnswer(patch, key, value);
		}
	} else if (choice === editOne) {
		const selected = await ui.select("Choose a Claude SDK setting", labels);
		const key = keys.find((item) => displaySetting(settings, item) === selected);
		if (!key) return;
		const value =
			key === "debugLogging"
				? await ui
						.select("debugLogging", ["On", "Off"])
						.then((choice) => (choice === undefined ? undefined : String(choice === "On")))
				: await ui.input(`${settingPrompt(key)} (blank uses the default)`, String(settings[key] ?? ""));
		if (value === undefined) return;
		applyAnswer(patch, key, value);
	} else return;
	if (!Object.keys(patch).length) return;
	checkClaudeSettingsEdit(settings, patch);
	if (!(await ui.confirm("Save Claude SDK settings?", "Write these changes to claude-sdk.json?"))) return;
	await saveClaudeSettings(agentDir, patch);
	ui.notify(
		unavailable
			? "Claude SDK settings saved. The change takes effect at /reload."
			: "Claude SDK settings saved for the next query.",
		"info",
	);
}

export function registerClaudeSdkCommand(pi: ExtensionAPI, agentDir: string, unavailable: boolean): void {
	pi.registerCommand("claude-sdk", {
		description: "Show Claude SDK profiles, settings and reported limits",
		handler: async (_args, { ui }) => {
			try {
				const choice = await ui.select("Claude SDK", ["Profiles", "Settings", "Limits"]);
				if (choice === "Settings") await openSettings(ui, agentDir, unavailable);
				else if (choice === "Profiles") {
					const path = resolveClaudeExecutable(readClaudeSettings(agentDir).claudePath);
					const auth = await readClaudeAuthStatus(path);
					if ("error" in auth) ui.notify(`Default profile: unknown (${auth.error})`, "warning");
					else if (auth.loggedIn) ui.notify("Default profile: logged in.", "info");
					else ui.notify("Default profile: not logged in. Run claude auth login in your terminal.", "warning");
				} else if (choice === "Limits") {
					const windows = Object.values(readClaudeLimits(agentDir, "default"));
					await ui.select(
						`Claude SDK Limits · default\n${windows.length ? windows.map(describeClaudeLimit).join("\n") : "No limits reported."}`,
						["Close"],
					);
				}
			} catch (error) {
				ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
