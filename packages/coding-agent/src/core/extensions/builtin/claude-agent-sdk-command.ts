import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { QuestionnaireForm } from "../../tools/questionnaire.js";
import type { ExtensionAPI, ExtensionUIContext } from "../types.js";
import {
	type ClaudeSettings,
	type ClaudeSettingsPatch,
	checkClaudeSettingsEdit,
	pinClaudeProfile,
	readClaudeSettings,
	saveClaudeSettings,
	unpinClaudeProfile,
} from "./claude-agent-sdk-config.js";
import {
	claudeVersionSummary,
	describeClaudeLimit,
	logoutClaudeProfile,
	readClaudeAuthStatus,
	readClaudeLimits,
	resolveClaudeExecutable,
} from "./claude-agent-sdk-ops.js";

import { claudeConfigDir, listedProfiles, loginCommand, parseProfiles } from "./claude-agent-sdk-profiles.js";

const keys = [
	"claudePath",
	"idleTimeoutSeconds",
	"maxConcurrentQueries",
	"transcriptRetentionDays",
	"maxBudgetUsd",
	"fallbackModel",
	"debugLogging",
	"emptyTurnRecovery",
	"cacheKeepalive",
	"profileFallback",
] as const;
type Setting = (typeof keys)[number];
function isToggle(key: Setting) {
	return (
		key === "debugLogging" || key === "emptyTurnRecovery" || key === "cacheKeepalive" || key === "profileFallback"
	);
}
const editAll = "Edit all settings";
const editOne = "Edit one setting";

function settingPrompt(key: Setting): string {
	return key === "transcriptRetentionDays"
		? `Set ${key} for all Claude Code transcripts in each profile's config folder`
		: `Set ${key}`;
}

function formFor(settings: ClaudeSettings): QuestionnaireForm {
	const questions = keys.map((id) => ({
		id,
		label: id,
		prompt: `${settingPrompt(id)}${isToggle(id) ? "." : " (use Default to remove the override)."}`,
		options: isToggle(id)
			? [
					{ value: "true", label: "On" },
					{ value: "false", label: "Off" },
				]
			: [{ value: "", label: "Default" }],
		allowOther: !isToggle(id),
	}));
	const answers = Object.fromEntries(
		keys.map((key) => {
			const value = settings[key];
			return [
				key,
				{
					value: isToggle(key) ? String(value ?? false) : String(value ?? ""),
					wasCustom: value !== undefined && !isToggle(key),
				},
			];
		}),
	);
	return { questions, answers };
}

function applyAnswer(patch: ClaudeSettingsPatch, key: Setting, value: string) {
	switch (key) {
		case "debugLogging":
		case "emptyTurnRecovery":
		case "cacheKeepalive":
		case "profileFallback":
			if (value !== "true" && value !== "false") throw Error(`Set ${key} to On or Off.`);
			patch[key] = value === "true";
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
	return `${key}: ${settings[key] ?? (isToggle(key) ? false : "default")}`;
}

async function openSettings(ui: ExtensionUIContext, agentDir: string, unavailable: boolean) {
	const settings = readClaudeSettings(agentDir);
	const version = await claudeVersionSummary(settings.claudePath);
	const labels = keys.map((key) => displaySetting(settings, key));
	const routes = Object.entries(settings.modelProfiles ?? {}).map(([family, list]) => `${family}: ${list.join(", ")}`);
	const choice = await ui.select(
		`Claude SDK Settings\n${version}\n${labels.join("\n")}\nmodelProfiles (read-only): ${routes.length ? `\n${routes.join("\n")}` : "none"}`,
		[editAll, editOne],
	);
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
		const value = isToggle(key)
			? await ui
					.select(key, ["On", "Off"])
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

function removalImpact(settings: ClaudeSettings, name: string) {
	const affected = Object.entries(settings.modelProfiles ?? {})
		.filter(([, list]) => list.includes(name))
		.sort(([a], [b]) => a.localeCompare(b));
	return {
		affected: affected.map(([family]) => family),
		deleted: affected.filter(([, list]) => list.length === 1).map(([family]) => family),
	};
}

async function openProfiles(ui: ExtensionUIContext, agentDir: string, id: string, cancelKeepalive: () => void) {
	const settings = readClaudeSettings(agentDir);
	const profiles = listedProfiles(settings);
	const add = "Add profile",
		states = "Show login states";
	const choice = await ui.select(`Claude SDK Profiles · default: ${settings.active ?? profiles[0].name}`, [
		...profiles.map((p) => p.name),
		add,
		states,
	]);
	if (choice === undefined) return;
	if (choice === states) {
		const path = resolveClaudeExecutable(settings.claudePath);
		const lines: string[] = [];
		for (const profile of profiles) {
			const auth = await readClaudeAuthStatus(path, profile.config_dir);
			lines.push(
				`${profile.name}: ${"error" in auth ? `unknown (${auth.error})` : auth.loggedIn ? "logged in" : "not logged in"}`,
			);
		}
		ui.notify(lines.join("\n"), "info");
		return;
	}
	if (choice === add) {
		const name = await ui.input("New Claude profile name");
		if (name === undefined) return;
		const folder = resolve(agentDir, "claude-sdk", "profiles", name);
		parseProfiles({ profiles: [...profiles, { name, config_dir: folder }] });
		const first = settings.profiles ? "" : `Keep default without a config folder first, then add ${name}. `;
		const question = existsSync(folder) ? `Keep the existing folder ${folder} and its login?` : `Create ${folder}?`;
		if (!(await ui.confirm(`Add ${name}?`, first + question))) return;
		await saveClaudeSettings(agentDir, (current) => {
			const profiles = [...listedProfiles(current), { name, config_dir: folder }];
			parseProfiles({ profiles });
			mkdirSync(folder, { recursive: true, mode: 0o700 });
			return { profiles };
		});
		return;
	}
	const profile = profiles.find((p) => p.name === choice);
	if (!profile) return;
	const name = profile.name;
	const action = await ui.select(`Claude SDK profile: ${name}`, [
		"Pin to this session",
		"Unpin this session",
		"Set as active",
		"Show login command",
		"Log out",
		"Move up",
		"Move down",
		"Remove",
	]);
	switch (action) {
		case undefined:
			return;
		case "Show login command":
			ui.notify(loginCommand(claudeConfigDir(profile)), "info");
			return;
		case "Log out":
			if (await ui.confirm(`Log out ${name}?`, "Run claude auth logout for this profile?")) {
				await logoutClaudeProfile(resolveClaudeExecutable(settings.claudePath), profile.config_dir);
				ui.notify(`Logged out ${name}.`, "info");
			}
			return;
		case "Pin to this session":
			if (await ui.confirm(`Pin ${name}?`, "Use this profile for this session?")) {
				await pinClaudeProfile(agentDir, id, name);
				cancelKeepalive();
			}
			return;
		case "Unpin this session":
			await unpinClaudeProfile(agentDir, id);
			cancelKeepalive();
			return;
		case "Remove": {
			if (profiles.length === 1) throw Error("Cannot remove the last Claude profile.");
			const { affected, deleted } = removalImpact(settings, name);
			const prompt = [`Keep its folder and login. Remove active if it names ${name}.`];
			if (affected.length) prompt.push(`Remove ${name} from ${affected.join(", ")}.`);
			if (deleted.length) prompt.push(`Calls of ${deleted.join(", ")} then use every listed profile.`);
			if (!(await ui.confirm(`Remove ${name}?`, prompt.join(" ")))) return;
			break;
		}
		case "Set as active":
			if (
				!(await ui.confirm(
					`Set ${name} as active?`,
					"Only sessions without a stored profile start on it. Sessions with a stored profile keep theirs." +
						(Object.keys(settings.modelProfiles ?? {}).length
							? " Calls of families with modelProfiles lists use their lists instead."
							: ""),
				))
			)
				return;
			break;
		case "Move up":
		case "Move down":
			break;
		default:
			return;
	}
	await saveClaudeSettings(agentDir, (current) => {
		const entries = [...listedProfiles(current)];
		const index = entries.findIndex((p) => p.name === name);
		if (index < 0) throw Error(`Claude profile ${name} is no longer listed.`);
		if (action === "Set as active") return { active: name };
		if (action === "Remove") {
			if (entries.length === 1) throw Error("Cannot remove the last Claude profile.");
			if (JSON.stringify(removalImpact(current, name)) !== JSON.stringify(removalImpact(settings, name)))
				throw Error("Model profile lists changed; open /claude-sdk again.");
			entries.splice(index, 1);
			const modelProfiles =
				current.modelProfiles &&
				Object.fromEntries(
					Object.entries(current.modelProfiles)
						.map(([family, list]) => [family, list.filter((n) => n !== name)] as const)
						.filter(([, list]) => list.length),
				);
			return { profiles: entries, modelProfiles, active: current.active === name ? undefined : current.active };
		}
		const to = index + (action === "Move up" ? -1 : 1);
		if (to >= 0 && to < entries.length) [entries[index], entries[to]] = [entries[to], entries[index]];
		return { profiles: entries };
	});
}

export function registerClaudeSdkCommand(
	pi: ExtensionAPI,
	agentDir: string,
	unavailable: boolean,
	cancelKeepalive: () => void,
): void {
	pi.registerCommand("claude-sdk", {
		description: "Show Claude SDK profiles, settings and reported limits",
		handler: async (args, { ui, sessionManager }) => {
			try {
				const id = sessionManager.getSessionId();
				if (args.trim()) {
					const match = /^pin\s+(\S+)$/.exec(args.trim());
					if (!match) throw Error("Usage: /claude-sdk pin <name>");
					await pinClaudeProfile(agentDir, id, match[1]);
					cancelKeepalive();
					ui.notify(`Pinned ${match[1]} to this session.`, "info");
					return;
				}
				const choice = await ui.select("Claude SDK", ["Profiles", "Settings", "Limits"]);
				if (choice === "Settings") await openSettings(ui, agentDir, unavailable);
				else if (choice === "Profiles") await openProfiles(ui, agentDir, id, cancelKeepalive);
				else if (choice === "Limits") {
					const sections = listedProfiles(readClaudeSettings(agentDir)).map((p) => {
						const windows = Object.values(readClaudeLimits(agentDir, p.name));
						return `${p.name}\n${windows.length ? windows.map(describeClaudeLimit).join("\n") : "No limits reported."}`;
					});
					await ui.select(`Claude SDK Limits\n${sections.join("\n\n")}`, ["Close"]);
				}
			} catch (error) {
				ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
