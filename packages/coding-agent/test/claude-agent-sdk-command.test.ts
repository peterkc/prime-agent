import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Socket } from "node:net";
import { join } from "node:path";
import { resetApiProviders } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAgentDir } from "../src/config.js";
import { createAgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ClaudeSdkProvider } from "../src/core/extensions/builtin/claude-agent-sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { QuestionnaireOutcome } from "../src/core/tools/questionnaire.js";
import type { ActiveSessionState } from "../src/modes/daemon/active-session-state.js";
import { bindActiveSessionState } from "../src/modes/daemon/daemon-extension-binding.js";
import type {
	DaemonClientCapability,
	DaemonExtensionUIResponse,
	DaemonOutbound,
} from "../src/modes/daemon/daemon-protocol.js";
import { configure, pair, record, recordPath, seedRecord } from "./helpers/claude-sdk-profile.js";

type UiRequest = Extract<DaemonOutbound, { type: "extension_ui_request" }>;
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => {
	resetApiProviders();
	vi.stubEnv("PI_OFFLINE", "1");
});
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
	vi.unstubAllEnvs();
});

async function fixture(config: "available" | "unavailable" | "malformed" | "off" = "available", version = "2.1.325") {
	const dir = mkdtempSync(join(getAgentDir(), "command-"));
	const file = join(dir, "claude-sdk.json");
	const path = join(dir, "fake-claude");
	const secondPath = join(dir, "second-claude");
	const log = join(dir, "probe-calls");
	const script = `#!/bin/sh\ncase "$1" in\n--version) printf '%s (Claude Code)\\n' ${version};;\nauth) printf '%s\\n' "$*:$LC_FIXTURE:$CLAUDE_CONFIG_DIR:$ANTHROPIC_API_KEY" >> '${log}'; printf '%s\\n' '{"loggedIn":true}' ;;\nesac\n`;
	for (const executable of [path, secondPath]) writeFileSync(executable, script, { mode: 0o700 });
	const original =
		config === "malformed"
			? '{"enabled": true, broken'
			: JSON.stringify({
					enabled: config !== "off",
					claudePath: config === "unavailable" ? join(dir, "missing") : path,
					keepMe: { enabled: false },
				});
	writeFileSync(file, original);
	const provider = new ClaudeSdkProvider(dir, () => {
		throw Error("No SDK turn expected in this command fixture");
	});
	const runtime = await createAgentSessionRuntime(
		async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: dir,
				authStorage: AuthStorage.inMemory(),
				settingsManager: SettingsManager.inMemory({ enableBuiltinExtensions: false }),
				resourceLoaderOptions: {
					extensionFactories: [provider.extension],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
				services,
				diagnostics: services.diagnostics,
			};
		},
		{ cwd: dir, agentDir: dir, sessionManager: SessionManager.create(dir, join(dir, "sessions")) },
	);
	cleanups.push(() => runtime.dispose());
	async function call(args = "") {
		expect(runtime.session.extensionRunner.getCommand("claude-sdk")).toBeDefined();
		await runtime.session.prompt(`/claude-sdk ${args}`.trimEnd());
	}
	async function local(
		selections: Array<string | undefined>,
		opts: {
			answer?: (
				form: Parameters<
					ReturnType<typeof runtime.session.extensionRunner.createContext>["ui"]["questionnaire"]
				>[0],
			) => QuestionnaireOutcome | undefined;
			input?: string;
			confirmed?: boolean | (() => boolean);
		} = {},
	) {
		const notify = vi.fn();
		const confirm = vi.fn(async (_title: string, _text: string) =>
			typeof opts.confirmed === "function" ? opts.confirmed() : (opts.confirmed ?? true),
		);
		const select = vi.fn(async (_title: string, options: string[]) => {
			const desired = selections.shift();
			return desired === undefined ? undefined : options.find((option) => option.startsWith(desired));
		});
		const baseUi = runtime.session.extensionRunner.createContext().ui;
		const form = vi.fn(async (data: Parameters<typeof baseUi.questionnaire>[0]) => opts.answer?.(data));
		await runtime.session.bindExtensions({
			uiContext: {
				...baseUi,
				select,
				notify,
				questionnaire: form,
				input: async () => opts.input,
				confirm,
			},
		});
		return { select, notify, form, confirm };
	}
	async function daemon(form: boolean, answer: (message: UiRequest) => DaemonExtensionUIResponse) {
		const socket = new Socket();
		const capabilities = new Set<DaemonClientCapability>(
			form ? ["extension_ui", "questionnaire_ui"] : ["extension_ui"],
		);
		const state: ActiveSessionState = {
			runtime,
			activeSessionId: "claude-sdk-command",
			pendingAttaches: 0,
			extensionUiRequests: new Map(),
			eventGeneration: "form",
			lastEventSequence: 0,
			clients: new Set([
				{
					id: "fake-ui",
					socket,
					attachedActiveSessionIds: new Set(["claude-sdk-command"]),
					detachInput: () => {},
					supportsExtensionUi: true,
					capabilities,
					capabilitiesByActiveSessionId: new Map([["claude-sdk-command", capabilities]]),
				},
			]),
		};
		cleanups.push(() => {
			state.unsubscribe?.();
			socket.destroy();
		});
		const requests: UiRequest[] = [];
		await bindActiveSessionState(state, {
			shutdown: () => {},
			broadcast: (_state, message) => {
				if (message.type !== "extension_ui_request") return;
				requests.push(message);
				state.extensionUiRequests.get(message.id)?.resolve(answer(message));
			},
		});
		return requests;
	}
	return { dir, file, log, path, secondPath, original, call, runtime, local, daemon };
}

const settings = [
	["claudePath", "<second>", "<second>"],
	["idleTimeoutSeconds", "20", 20],
	["maxConcurrentQueries", "2", 2],
	["transcriptRetentionDays", "14", 14],
	["maxBudgetUsd", "0.5", 0.5],
	["fallbackModel", "alternate", "alternate"],
	["debugLogging", "true", true],
] as const;

it.each(settings)("AC-38 edits %s in the questionnaire and keeps other settings", async (key, input, stored) => {
	const f = await fixture();
	const ui = await f.local(["Settings", "Edit all"], {
		answer: (form) => {
			expect(form.questions.map((question) => question.id)).toEqual([
				...settings.map(([name]) => name),
				"emptyTurnRecovery",
				"cacheKeepalive",
				"profileFallback",
			]);
			const value = input === "<second>" ? f.secondPath : input;
			return {
				status: "submitted",
				answers: { ...form.answers, [key]: { value, wasCustom: key !== "debugLogging" } },
			};
		},
	});
	await f.call();
	expect(ui.form).toHaveBeenCalledTimes(1);
	expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({
		...JSON.parse(f.original),
		[key]: stored === "<second>" ? f.secondPath : stored,
	});
});

it.each([
	["fallbackModel", "alternate"],
	["maxBudgetUsd", 2],
] as const)("AC-38 clears the custom %s override in the form", async (key, current) => {
	const f = await fixture();
	const original = JSON.parse(f.original);
	writeFileSync(f.file, JSON.stringify({ ...original, [key]: current }));
	await f.local(["Settings", "Edit all"], {
		answer: (form) => ({
			status: "submitted",
			answers: { ...form.answers, [key]: { value: "(no response)", wasCustom: true } },
		}),
	});
	await f.call();
	expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual(original);
});

it.each(settings)("AC-38 edits %s without questionnaire_ui through the daemon binding", async (key, input, stored) => {
	const f = await fixture();
	const choices = ["Settings", "Edit all", "Settings", "Edit one", key, "On"];
	const value = input === "<second>" ? f.secondPath : input;
	const requests = await f.daemon(false, (request) => {
		if (request.method === "input") return { value };
		if (request.method === "confirm") return { confirmed: true };
		if (request.method === "select") {
			const options = request.payload as { options: string[] };
			const desired = choices.shift();
			const selected = options.options.find((option) => desired !== undefined && option.startsWith(desired));
			return selected === undefined ? { cancelled: true } : { value: selected };
		}
		return { cancelled: true };
	});
	await f.call();
	expect(requests.map(({ method }) => method)).toEqual(["select", "select", "notify"]);
	expect(JSON.stringify(requests.at(-1)?.payload)).toMatch(/Edit one/i);
	expect(readFileSync(f.file, "utf8")).toBe(f.original);
	await f.call();
	expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({
		...JSON.parse(f.original),
		[key]: stored === "<second>" ? f.secondPath : stored,
	});
	expect(requests.some(({ method }) => method === "questionnaire")).toBe(false);
});

it.each(["cancelled", "deferred", "select", "relative path", "zero timeout"] as const)(
	"AC-38 does not save after %s",
	async (reason) => {
		const f = await fixture();
		const selects =
			reason === "select"
				? [undefined]
				: reason === "relative path"
					? ["Settings", "Edit one", "claudePath"]
					: reason === "zero timeout"
						? ["Settings", "Edit one", "idleTimeoutSeconds"]
						: ["Settings", "Edit all"];
		const ui = await f.local(selects, {
			input: reason === "zero timeout" ? "0" : "relative",
			answer: (form) => ({
				status: reason === "deferred" ? "deferred" : "cancelled",
				answers: { ...form.answers, maxBudgetUsd: { value: "2", wasCustom: true } },
			}),
		});
		await f.call();
		if (reason === "relative path" || reason === "zero timeout")
			expect(ui.notify).toHaveBeenCalledWith(
				expect.stringMatching(/absolute claudePath|idleTimeoutSeconds.*positive/),
				expect.anything(),
			);
		expect(readFileSync(f.file, "utf8")).toBe(f.original);
	},
);

it("AC-38 a cancelled daemon questionnaire ends with a note and no other dialog", async () => {
	const f = await fixture();
	const picks = ["Settings", "Edit all settings"];
	const requests = await f.daemon(true, (request) =>
		request.method === "select" && picks.length ? { value: picks.shift()! } : { cancelled: true },
	);
	await f.call();
	expect(requests.map(({ method }) => method)).toEqual(["select", "select", "questionnaire", "notify"]);
	expect(JSON.stringify(requests.at(-1)?.payload)).toMatch(/Edit one/i);
	expect(readFileSync(f.file, "utf8")).toBe(f.original);
});

it("AC-38 valid path saved while unavailable takes effect at reload", async () => {
	const f = await fixture("unavailable");
	const available = () =>
		f.runtime.session.modelRegistry.getAvailable().some((model) => model.provider === "claude-sdk");
	const ui = await f.local(["Settings", "Edit one", "claudePath"], { input: f.path });
	expect(available()).toBe(false);
	await f.call();
	expect(JSON.parse(readFileSync(f.file, "utf8"))).toMatchObject({ enabled: true, claudePath: f.path });
	expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/takes effect.*\/reload/i), expect.anything());
	expect(available()).toBe(false);
	await f.runtime.session.reload();
	expect(available()).toBe(true);
});

it("AC-27 AC-38 exposes the malformed-file error without rewriting it", async () => {
	const f = await fixture("malformed");
	const ui = await f.local(["Settings", "Edit all"]);
	await f.call();
	expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining(f.file), expect.anything());
	expect(ui.form).not.toHaveBeenCalled();
	expect(readFileSync(f.file, "utf8")).toBe(f.original);
});

it.each(["local", "daemon"] as const)("AC-27 shows the default login and limits in a %s session", async (mode) => {
	const f = await fixture();
	const profile = join(f.dir, "claude-home");
	vi.stubEnv("CLAUDE_CONFIG_DIR", profile);
	vi.stubEnv("LC_FIXTURE", "kept");
	vi.stubEnv("ANTHROPIC_API_KEY", "dropped");
	const dir = join(f.dir, "claude-sdk", "limits");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "default.json"),
		JSON.stringify({
			five_hour: {
				status: "allowed_warning",
				rateLimitType: "five_hour",
				resetsAt: 2_000_000_000,
				utilization: 0.85,
				seenAt: 1_900_000_000_000,
				overageStatus: "allowed",
			},
			unknown: { status: "allowed", seenAt: 1_900_000_000_000 },
		}),
	);
	const choices = ["Profiles", "Show login states", "Limits", undefined, undefined];
	let text: () => string;
	if (mode === "local") {
		const ui = await f.local(choices);
		text = () => JSON.stringify([ui.select.mock.calls, ui.notify.mock.calls]);
	} else {
		const requests = await f.daemon(true, (request) => {
			const choice = request.method === "select" ? choices.shift() : undefined;
			return choice === undefined ? { cancelled: true } : { value: choice };
		});
		text = () => JSON.stringify(requests.map(({ payload }) => payload));
	}
	await f.call();
	expect(text()).toMatch(/default.*logged in/i);
	expect(readFileSync(f.log, "utf8")).toBe(`auth status:kept:${profile}:\n`);
	await f.call();
	for (const value of ["default", "five_hour", "allowed_warning", "85%", "2033", "2030", "overage", "unknown"])
		expect(text()).toContain(value);
	await f.call();
	expect(readFileSync(f.file, "utf8")).toBe(f.original);
	writeFileSync(f.file, JSON.stringify({ enabled: false }));
	await f.runtime.session.reload();
	expect(f.runtime.session.extensionRunner.getCommand("claude-sdk")).toBeUndefined();
});

it.each([
	["2.1.346", true],
	["2.1.347", false],
	["2.1.348", false],
	["bad", false],
] as const)("AC-50 shows version %s and older warning %s in Settings", async (version, warning) => {
	const f = await fixture("available", version);
	const ui = await f.local(["Settings", undefined]);
	await f.call();
	const title = ui.select.mock.calls[1][0];
	expect(title).toContain(version === "bad" ? "unknown" : version);
	expect(title).toContain("SDK target: 2.1.347");
	expect(title.includes("older than the SDK target")).toBe(warning);
	if (version === "bad") expect(title).toMatch(/version.*(could not|did not|unrecognized)/is);
});

async function commandProfiles() {
	const f = await fixture();
	const profiles = pair.map((p) => ({ ...p, config_dir: join(f.dir, p.name) }));
	for (const p of profiles) mkdirSync(p.config_dir);
	configure(f, { profiles, active: "one", kept: true });
	const state = () => JSON.parse(readFileSync(f.file, "utf8"));
	const id = f.runtime.session.sessionId;
	const action = async (choices: string[], input?: string, confirmed = true) => {
		const ui = await f.local(["Profiles", ...choices], { input, confirmed });
		await f.call();
		return ui;
	};
	return { ...f, profiles, state, id, action };
}
it("AC-42 adds, moves and removes profiles without deleting their folders", async () => {
	const f = await commandProfiles();
	const folder = join(f.dir, "claude-sdk/profiles/Third");
	await f.action(["Add profile"], "Third");
	expect(existsSync(folder)).toBe(true);
	const names = () => f.state().profiles.map((p: { name: string }) => p.name);
	const login = await f.action(["Third", "Show login command"]);
	expect(login.notify).toHaveBeenCalledWith(`CLAUDE_CONFIG_DIR=${folder} claude auth login`, "info");
	await f.action(["Third", "Move up"]);
	await f.action(["Third", "Move up"]);
	expect(names()).toEqual(["Third", "one", "two"]);
	await f.action(["Third", "Move down"]);
	expect(names()).toEqual(["one", "Third", "two"]);
	const remove = await f.action(["one", "Remove"]);
	expect(JSON.stringify(remove.confirm.mock.calls)).toMatch(/remove.*active/is);
	expect(f.state()).not.toHaveProperty("active");
	expect(names()).toEqual(["Third", "two"]);
	expect(f.state().kept).toBe(true);
	expect(existsSync(f.profiles[0].config_dir)).toBe(true);
	await f.action(["Third", "Remove"]);
	const reuse = await f.action(["Add profile"], "Third");
	expect(JSON.stringify(reuse.confirm.mock.calls)).toMatch(/keep.*folder.*login/is);
	expect(f.state().profiles.at(-1)).toEqual({ name: "Third", config_dir: folder });
	expect(existsSync(f.log)).toBe(false);
});
it("AC-42 refuses add when the locked reread finds the folder claimed by another profile", async () => {
	const f = await commandProfiles();
	const folder = join(f.dir, "claude-sdk/profiles/Third");
	const ui = await f.local(["Profiles", "Add profile"], { input: "Third" });
	let original = "";
	ui.confirm.mockImplementationOnce(async () => {
		configure(f, { profiles: [...f.profiles, { name: "already", config_dir: folder }] });
		original = readFileSync(f.file, "utf8");
		return true;
	});
	await f.call();
	expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/config_dir.*already.*Third/), "error");
	expect(readFileSync(f.file, "utf8")).toBe(original);
	expect(existsSync(folder)).toBe(false);
	expect(existsSync(f.log)).toBe(false);
});
it("AC-42 refuses add before the confirmation when another profile uses the folder", async () => {
	const f = await commandProfiles();
	const folder = join(f.dir, "claude-sdk/profiles/Third");
	configure(f, { profiles: [...f.profiles, { name: "already", config_dir: folder }] });
	const original = readFileSync(f.file, "utf8");
	const ui = await f.local(["Profiles", "Add profile"], { input: "Third" });
	await f.call();
	expect(ui.confirm).not.toHaveBeenCalled();
	expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/config_dir.*already.*Third/), "error");
	expect(readFileSync(f.file, "utf8")).toBe(original);
	expect(existsSync(folder)).toBe(false);
});
it.each([undefined, "/inherited"])("AC-42 first add keeps default login with inherited %s", async (parent) => {
	const f = await commandProfiles();
	configure(f, {});
	seedRecord(f.dir, f.id, "default");
	vi.stubEnv("CLAUDE_CONFIG_DIR", parent);
	const ui = await f.action(["Add profile"], "Third");
	expect(JSON.stringify(ui.confirm.mock.calls)).toMatch(/default.*Third/s);
	expect(f.state().profiles.map((p: { name: string }) => p.name)).toEqual(["default", "Third"]);
	expect(f.state().profiles[0]).toEqual({ name: "default" });
	const login = await f.action(["default", "Show login command"]);
	expect(login.notify).toHaveBeenCalledWith(
		`${parent ? `CLAUDE_CONFIG_DIR=${parent} ` : ""}claude auth login`,
		"info",
	);
	expect(record(f.dir, f.id)).toEqual({ profile: "default", pinned: false });
});
it.each(["a/b", "one", "ONE", ""])("AC-42 refuses add name '%s' before effects", async (name) => {
	const f = await commandProfiles();
	const original = readFileSync(f.file, "utf8");
	const ui = await f.action(["Add profile"], name);
	expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/invalid|exists|duplicate/i), "error");
	expect(ui.confirm).not.toHaveBeenCalled();
	expect(readFileSync(f.file, "utf8")).toBe(original);
	expect(existsSync(join(f.dir, "claude-sdk"))).toBe(false);
	expect(existsSync(f.log)).toBe(false);
});
it.each(["last remove", "typed unlisted pin"])("AC-42 refuses %s without writing", async (reason) => {
	const f = await commandProfiles();
	configure(f, { profiles: [pair[0]] });
	const original = readFileSync(f.file, "utf8");
	const ui = reason === "last remove" ? await f.action(["one", "Remove"]) : await f.local([]);
	if (reason !== "last remove") await f.call("pin missing");
	expect(ui.notify).toHaveBeenCalledWith(
		expect.stringMatching(reason === "last remove" ? /last/i : /missing/),
		"error",
	);
	expect(ui.confirm).not.toHaveBeenCalled();
	expect(readFileSync(f.file, "utf8")).toBe(original);
	expect(existsSync(recordPath(f.dir, f.id))).toBe(false);
	expect(existsSync(f.log)).toBe(false);
});
it("AC-42 pin, unpin and explicit typed pin", async () => {
	const f = await commandProfiles();
	const pin = await f.action(["two", "Pin"]);
	expect(pin.confirm).toHaveBeenCalledTimes(1);
	expect(record(f.dir, f.id)).toEqual({ profile: "two", pinned: true });
	await f.action(["two", "Unpin"]);
	expect(record(f.dir, f.id)).toEqual({ profile: "two", pinned: false });
	const typed = await f.local([]);
	await f.call("pin two");
	expect(record(f.dir, f.id)).toEqual({ profile: "two", pinned: true });
	expect(typed.confirm).not.toHaveBeenCalled();
});
it.each(["Pin", "Remove", "Log out", "Add profile", "Set as active"])(
	"AC-42 AC-43 cancelled %s changes nothing",
	async (action) => {
		const f = await commandProfiles();
		const original = readFileSync(f.file, "utf8");
		seedRecord(f.dir, f.id, "one");
		const ui = await f.action(action === "Add profile" ? [action] : ["two", action], "Third", false);
		expect(ui.confirm).toHaveBeenCalledTimes(1);
		expect(readFileSync(f.file, "utf8")).toBe(original);
		expect(record(f.dir, f.id)).toEqual({ profile: "one", pinned: false });
		expect(existsSync(join(f.dir, "claude-sdk/profiles/Third"))).toBe(false);
		expect(existsSync(f.log)).toBe(false);
	},
);
it("AC-43 changes only the active default", async () => {
	const f = await commandProfiles();
	seedRecord(f.dir, f.id, "one", true);
	seedRecord(f.dir, "stored", "one");
	const ui = await f.action(["two", "Set as active"]);
	expect(JSON.stringify(ui.confirm.mock.calls)).toMatch(/without a stored profile.*keep/is);
	expect(f.state()).toMatchObject({ active: "two", kept: true });
	expect(record(f.dir, f.id)).toEqual({ profile: "one", pinned: true });
	expect(record(f.dir, "stored")).toEqual({ profile: "one", pinned: false });
});
it("AC-44 Settings keeps unmanaged routing keys and offers only profileFallback", async () => {
	const f = await commandProfiles();
	const extras = { routing: "unused", failback: true, reserve_percent: 20 };
	configure(f, { profiles: pair, ...extras });
	const ui = await f.local(["Settings", "Edit one", "idleTimeoutSeconds"], { input: "2" });
	await f.call();
	expect(ui.select.mock.calls[2][1]).toEqual([
		...settings.map(([key]) => expect.stringMatching(new RegExp(`^${key}:`))),
		"emptyTurnRecovery: false",
		"cacheKeepalive: false",
		"profileFallback: false",
	]);
	expect(f.state()).toMatchObject({ ...extras, profiles: pair, idleTimeoutSeconds: 2 });
	await f.call("pin two");
	expect(record(f.dir, f.id).profile).toBe("two");
});
it("AC-42 shows each login state and logs out only the confirmed profile", async () => {
	const f = await commandProfiles();
	for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"])
		vi.stubEnv(key, "sentinel");
	writeFileSync(
		f.path,
		`#!/bin/sh
printf '%s:%s:%s\\n' "$*" "$CLAUDE_CONFIG_DIR" "$ANTHROPIC_API_KEY$ANTHROPIC_AUTH_TOKEN$ANTHROPIC_BASE_URL$CLAUDE_CODE_OAUTH_TOKEN" >> '${f.log}'
case "$CLAUDE_CONFIG_DIR" in */one) echo '{"loggedIn":true}';; *) echo '{"loggedIn":false}';; esac
`,
	);
	const ui = await f.action(["Show login states"]);
	expect(JSON.stringify(ui.notify.mock.calls)).toMatch(/one.*logged in.*two.*not logged in/is);
	await f.action(["two", "Log out"]);
	expect(readFileSync(f.log, "utf8").trim().split("\n").sort()).toEqual(
		[`auth logout:${f.profiles[1].config_dir}:`, ...f.profiles.map((p) => `auth status:${p.config_dir}:`)].sort(),
	);
});
it("AC-37 Limits shows both snapshots separately", async () => {
	const f = await commandProfiles();
	const dir = join(f.dir, "claude-sdk/limits");
	mkdirSync(dir, { recursive: true });
	for (const [index, p] of pair.entries())
		writeFileSync(
			join(dir, `${p.name}.json`),
			JSON.stringify({ five_hour: { status: index ? "rejected" : "allowed_warning", rateLimitType: "five_hour" } }),
		);
	const ui = await f.local(["Limits"]);
	await f.call();
	expect(ui.select.mock.calls[1][0]).toMatch(/one.*allowed_warning.*two.*rejected/is);
});

it.each(["status", "logout"])("AC-42 reports hanging auth %s and joins the child", async (op) => {
	const f = await commandProfiles();
	configure(f, { profiles: [pair[0]] });
	const ready = join(f.dir, "ready");
	execFileSync("mkfifo", [ready]);
	writeFileSync(
		f.path,
		`#!/bin/sh
echo "$$" > '${ready}'
exec /bin/sleep 600
`,
	);
	const ui = await f.local(op === "status" ? ["Profiles", "Show login states"] : ["Profiles", "one", "Log out"]);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
	let pid = 0;
	const call = f.call();
	try {
		pid = Number(await readFile(ready, "utf8"));
		await vi.advanceTimersByTimeAsync(90000);
		await call;
		expect(JSON.stringify(ui.notify.mock.calls)).toMatch(
			op === "status" ? /one.*unknown.*timed out/i : /logout.*timed out/i,
		);
		expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
	} finally {
		vi.useRealTimers();
		if (pid > 1) {
			try {
				process.kill(pid, "SIGKILL");
			} catch (error) {
				expect(error).toMatchObject({ code: "ESRCH" });
			}
		}
		await call;
	}
});

it.each([
	["emptyTurnRecovery", true],
	["emptyTurnRecovery", false],
	["cacheKeepalive", true],
	["cacheKeepalive", false],
] as const)("AC-45 edits %s to %s through the form and edit-one controls", async (key, value) => {
	const f = await fixture();
	configure(f, { [key]: !value, kept: 17 });
	const before = JSON.parse(readFileSync(f.file, "utf8"));
	await f.local(["Settings", "Edit all"], {
		answer: (form) => {
			const question = form.questions.find((question) => question.id === key);
			expect(question?.options).toEqual([
				{ value: "true", label: "On" },
				{ value: "false", label: "Off" },
			]);
			expect(form.answers[key]).toEqual({ value: String(!value), wasCustom: false });
			return {
				status: "submitted",
				answers: { ...form.answers, [key]: { value: String(value), wasCustom: false } },
			};
		},
	});
	await f.call();
	expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({ ...before, [key]: value });
	await f.local(["Settings", "Edit one", key, value ? "Off" : "On"]);
	await f.call();
	expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual(before);
});

it.each([true, false])("AC-69 edits profileFallback to %s in both Settings entry points", async (value) => {
	const f = await fixture();
	configure(f, { profiles: pair, active: "two", kept: 17, profileFallback: !value });
	const before = JSON.parse(readFileSync(f.file, "utf8"));
	const ui = await f.local(["Settings", "Edit all"], {
		answer: (form) => {
			expect(form.answers.profileFallback).toEqual({ value: String(!value), wasCustom: false });
			return {
				status: "submitted",
				answers: { ...form.answers, profileFallback: { value: String(value), wasCustom: false } },
			};
		},
	});
	await f.call();
	expect(ui.form).toHaveBeenCalledTimes(1);
	expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual({ ...before, profileFallback: value });
	await f.local(["Settings", "Edit one", "profileFallback", value ? "Off" : "On"]);
	await f.call();
	expect(JSON.parse(readFileSync(f.file, "utf8"))).toEqual(before);
});
it.each(["cancel", "broken file"])("AC-69 profileFallback save: %s", async (mode) => {
	const f = await fixture();
	configure(f, { profiles: pair, active: "two", kept: 17 });
	const before = mode === "cancel" ? readFileSync(f.file, "utf8") : "{broken";
	const ui = await f.local(["Settings", "Edit one", "profileFallback", "On"], { confirmed: mode !== "cancel" });
	if (mode === "broken file") writeFileSync(f.file, before);
	await f.call();
	expect(readFileSync(f.file, "utf8")).toBe(before);
	if (mode === "broken file") expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining(f.file), "error");
});

const routeSettings = { fable: ["two", "three"], opus: ["two"] };
const routeProfiles = [...pair, { name: "three", config_dir: "/three" }];
it.each([true, false])("AC-78 shows modelProfiles read-only (configured=%s)", async (configured) => {
	const f = await fixture();
	configure(f, { profiles: routeProfiles, modelProfiles: configured ? routeSettings : undefined });
	const ui = await f.local(["Settings", "Edit one"]);
	await f.call();
	const [, settings, picker] = ui.select.mock.calls;
	if (configured) {
		expect(settings[0]).toContain("fable: two, three");
		expect(settings[0]).toContain("opus: two");
	} else expect(settings[0]).toMatch(/modelProfiles.*none/i);
	expect(picker[1].some((s) => /modelProfiles|fable:|opus:/.test(s))).toBe(false);
});
it("AC-78 removes names and drops empty families with confirmation", async () => {
	const f = await fixture();
	configure(f, { profiles: routeProfiles, modelProfiles: routeSettings });
	for (const name of ["two", "three"]) {
		const ui = await f.local(["Profiles", name, "Remove"]);
		await f.call();
		const [, text] = ui.confirm.mock.calls[0];
		expect(text).toContain("fable");
		expect(text).toMatch(/every listed profile/);
		if (name === "two") expect(text).toContain("opus");
		const json = JSON.parse(readFileSync(f.file, "utf8"));
		expect(json.modelProfiles).toEqual(name === "two" ? { fable: ["three"] } : {});
		expect(json.profiles.map((p: { name: string }) => p.name)).toEqual(name === "two" ? ["one", "three"] : ["one"]);
	}
});
it.each(["affected", "deleted"])("AC-78 refuses a stale remove after %s families change", async (kind) => {
	const f = await fixture();
	configure(f, { profiles: routeProfiles, modelProfiles: routeSettings });
	const next = {
		...JSON.parse(readFileSync(f.file, "utf8")),
		modelProfiles:
			kind === "affected" ? { ...routeSettings, sonnet: ["two", "three"] } : { ...routeSettings, fable: ["two"] },
	};
	const bytes = JSON.stringify(next, null, 1);
	const ui = await f.local(["Profiles", "two", "Remove"], {
		confirmed: () => {
			writeFileSync(f.file, bytes);
			return true;
		},
	});
	await f.call();
	expect(readFileSync(f.file, "utf8")).toBe(bytes);
	expect(ui.notify).toHaveBeenCalledWith(
		`Cannot read ${f.file}: Model profile lists changed; open /claude-sdk again.`,
		"error",
	);
});

it.each([
	"cancel remove",
	"Move up",
	"Move down",
	"Add profile",
	"Pin to this session",
	"Unpin this session",
	"Set as active",
	"edit all",
	"edit one",
])("AC-78 %s keeps modelProfiles", async (action) => {
	const f = await fixture();
	configure(f, { profiles: routeProfiles, modelProfiles: routeSettings });
	const before = readFileSync(f.file, "utf8");
	const steps =
		action === "edit all"
			? ["Settings", "Edit all"]
			: action === "edit one"
				? ["Settings", "Edit one", "debugLogging", "On"]
				: action === "Add profile"
					? ["Profiles", action]
					: ["Profiles", "one", action === "cancel remove" ? "Remove" : action];
	const ui = await f.local(steps, {
		confirmed: action !== "cancel remove",
		input: "four",
		answer: (form) => ({
			status: "submitted",
			answers: { ...form.answers, debugLogging: { value: "true", wasCustom: false } },
		}),
	});
	await f.call();
	const bytes = readFileSync(f.file, "utf8"),
		settings = JSON.parse(bytes);
	expect(settings.modelProfiles).toEqual(routeSettings);
	if (action.startsWith("edit")) expect(settings.debugLogging).toBe(true);
	if (action === "cancel remove") expect(bytes).toBe(before);
	if (action === "Set as active") {
		expect(settings.active).toBe("one");
		expect(ui.confirm.mock.calls[0][1]).toContain("lists");
	}
});
it.each(
	[
		[],
		"bad",
		null,
		{ Fable: ["one"] },
		{ mythos: ["one"] },
		{ fable: [] },
		{ fable: [2] },
		{ fable: ["four"] },
		{ fable: ["Two"] },
		{ fable: ["two", "two"] },
	].map((value) => ({ value })),
)("AC-73 refuses to edit invalid $value and reloads unavailable", async ({ value }) => {
	const f = await fixture();
	configure(f, { profiles: routeProfiles, modelProfiles: value });
	const before = readFileSync(f.file, "utf8");
	const ui = await f.local(["Settings", "Edit one", "debugLogging", "On"]);
	await f.call();
	expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("claude-sdk.json"), "error");
	expect(readFileSync(f.file, "utf8")).toBe(before);
	await f.runtime.session.reload();
	expect(f.runtime.session.modelRegistry.getProviderMissingAuthMessage("claude-sdk")).toContain("modelProfiles");
});
