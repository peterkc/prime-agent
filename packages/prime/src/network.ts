import { spawnSync } from "node:child_process";
import {
	type BeforeProviderHeadersEvent,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionStartEvent,
	VERSION,
} from "@earendil-works/pi-coding-agent";

/** Set the management network default before pi processes its arguments. */
export function applyNetworkDefault(argv: readonly string[]): void {
	if (process.env.PRIME_AGENT_NETWORK === "on") {
		if (!/^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "")) delete process.env.PI_OFFLINE;
		return;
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
		first === "update" ||
		(first === "auth" && second === "login") ||
		(first === "kernel" && second === "setup")
	)
		return;
	process.env.PI_OFFLINE = "1";
}

function onSessionStart(_event: SessionStartEvent, ctx: ExtensionContext): void {
	if (!/^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "")) return;
	const onPath = (name: string) => !spawnSync(name, ["--version"], { stdio: "ignore" }).error;
	if ((onPath("fd") || onPath("fdfind")) && onPath("rg")) return;
	const message =
		"fd or ripgrep is missing from PATH. To enable automatic downloads, set PRIME_AGENT_NETWORK=on and disable explicit offline mode.";
	if (ctx.hasUI) ctx.ui.notify(message, "warning");
	else console.warn(message);
}

function onProviderHeaders(event: BeforeProviderHeadersEvent): void {
	const configured = new Set(Object.keys(event.headers).map((name) => name.toLowerCase()));
	const defaults = {
		"User-Agent": `prime-agent/${VERSION}`,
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
