import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import type { DaemonExtensionUIResponse, DaemonOutbound } from "../src/modes/daemon/daemon-protocol.js";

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
	async function call() {
		expect(runtime.session.extensionRunner.getCommand("claude-sdk")).toBeDefined();
		await runtime.session.prompt("/claude-sdk");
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
		} = {},
	) {
		const notify = vi.fn();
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
				confirm: async () => true,
			},
		});
		return { select, notify, form };
	}
	async function daemon(form: boolean, answer: (message: UiRequest) => DaemonExtensionUIResponse) {
		const socket = new Socket();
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
					capabilities: new Set(form ? ["extension_ui", "questionnaire_ui"] : ["extension_ui"]),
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
			expect(form.questions.map((question) => question.id)).toEqual(settings.map(([name]) => name));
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
	const choices = ["Profiles", "Limits", undefined, undefined];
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
	["2.1.324", true],
	["2.1.325", false],
	["2.1.326", false],
	["bad", false],
] as const)("AC-50 shows version %s and older warning %s in Settings", async (version, warning) => {
	const f = await fixture("available", version);
	const ui = await f.local(["Settings", undefined]);
	await f.call();
	const title = ui.select.mock.calls[1][0];
	expect(title).toContain(version === "bad" ? "unknown" : version);
	expect(title).toContain("2.1.325");
	expect(/older/i.test(title)).toBe(warning);
	if (version === "bad") expect(title).toMatch(/version.*(could not|did not|unrecognized)/is);
});
