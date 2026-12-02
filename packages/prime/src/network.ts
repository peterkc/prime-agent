import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	type BeforeProviderHeadersEvent,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";

/** Set the management network default before pi processes its arguments. */
export function applyNetworkDefault(argv: readonly string[]): void {
	// A child Prime process must see the user's original setting, not our parent's default.
	const original = process.env.PRIME_AGENT_ORIGINAL_PI_OFFLINE;
	if (original !== undefined) {
		if (process.env.PI_OFFLINE === "1") {
			if (original === "") delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = original.slice(1);
		}
		delete process.env.PRIME_AGENT_ORIGINAL_PI_OFFLINE;
	}
	// pi strips --agent-dir (and its operand) before dispatching subcommands.
	const command: string[] = [];
	for (let i = 0; i < argv.length && command.length < 2; i++) {
		if (argv[i] === "--") break;
		if (argv[i] === "--agent-dir") i++;
		else command.push(argv[i]);
	}
	const [first, second] = command;
	if (
		first === "install" ||
		first === "remove" ||
		first === "uninstall" ||
		first === "update" ||
		(first === "auth" && second === "login")
	)
		return;
	if (process.env.PRIME_AGENT_NETWORK === "on") {
		if (!/^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "")) delete process.env.PI_OFFLINE;
		return;
	}
	// Empty encodes unset; the prefix distinguishes a set but empty PI_OFFLINE.
	process.env.PRIME_AGENT_ORIGINAL_PI_OFFLINE =
		process.env.PI_OFFLINE === undefined ? "" : `=${process.env.PI_OFFLINE}`;
	process.env.PI_OFFLINE = "1";
}

function onSessionStart(_event: SessionStartEvent, ctx: ExtensionContext): void {
	if (!/^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "")) return;
	// Match pi's getToolPath: managed bin first, then PATH (including fdfind).
	const installed = (name: string) =>
		existsSync(join(getAgentDir(), "bin", name + (process.platform === "win32" ? ".exe" : "")));
	const onPath = (name: string) => !spawnSync(name, ["--version"], { stdio: "ignore" }).error;
	if ((installed("fd") || onPath("fd") || onPath("fdfind")) && (installed("rg") || onPath("rg"))) return;
	const message =
		"fd or ripgrep is missing. Install them, or restart with PRIME_AGENT_NETWORK=on, unset PI_OFFLINE if set explicitly, and omit --offline.";
	if (ctx.hasUI) ctx.ui.notify(message, "warning");
	else console.warn(message);
}

function onProviderHeaders(event: BeforeProviderHeadersEvent): void {
	const configured = new Set(Object.keys(event.headers).map((name) => name.toLowerCase()));
	const defaults = {
		"HTTP-Referer": null,
		"X-OpenRouter-Title": null,
		"X-OpenRouter-Categories": null,
		"X-BILLING-INVOKE-ORIGIN": null,
		"x-opencode-client": null,
	};
	for (const [name, value] of Object.entries(defaults)) {
		if (!configured.has(name.toLowerCase())) event.headers[name] = value;
	}
}

export function registerNetworkHooks(pi: ExtensionAPI): void {
	pi.on("session_start", onSessionStart);
	pi.on("before_provider_headers", onProviderHeaders);
}
