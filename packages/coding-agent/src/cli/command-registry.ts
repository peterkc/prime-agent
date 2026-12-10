import { APP_NAME } from "../config.js";
import { findSlashCommandSuggestion } from "../core/slash-commands.js";

export interface CommandSpec {
	path: readonly string[];
	usage: string;
	summary: string;
	description?: string;
	options?: readonly string[];
	examples?: readonly string[];
}

export const COMMAND_SPECS: readonly CommandSpec[] = [
	{
		path: ["help"],
		usage: "help [command]",
		summary: "Show command help",
	},
	{
		path: ["agents"],
		usage: "agents",
		summary: "Search and open sessions",
	},
	{
		path: ["list"],
		usage: "list [--all] [--json]",
		summary: "List agents",
		options: ["-a, --all  Include saved agents", "--json      Print JSON"],
	},
	{
		path: ["sessions"],
		usage: "sessions [--all] [--json]",
		summary: "Show agent status, activity, and usage",
		options: ["-a, --all  Include saved agents", "--json      Print JSON"],
	},
	{
		path: ["attach"],
		usage: "attach <agent>",
		summary: "Attach the interactive UI to an agent",
	},
	{
		path: ["stop"],
		usage: "stop <agent> [--json]",
		summary: "Stop an agent",
	},
	{
		path: ["delete"],
		usage: "delete <agent> [--json]",
		summary: "Delete a saved top-level session",
		description:
			"Match a saved session by exact name, full ID, or an ID prefix of at least 8 characters. The 12-character ID shown by list is the end of the ID, not an accepted prefix. Stop it first if it is running. Refuses unacknowledged mesh messages or unreadable mesh counts for the session and its descendants. The CLI infers the daemon's mesh directory from its own agent directory. The check assumes the CLI and daemon share an agent directory; when PRIME_AGENT_CODING_AGENT_DIR resolves to a non-default directory or --daemon-socket (including --socket) is used, absent mesh enrollment refuses deletion. The mesh check runs before deletion and is not atomic with it; a message that arrives in between is lost. Requires a reachable daemon. The daemon removes the transcript and its artifacts, cancels scheduled jobs and removes mesh enrollment.",
	},
	{
		path: ["rename"],
		usage: "rename <agent> <name> [--json]",
		summary: "Rename an agent",
	},
	{
		path: ["move"],
		usage: "move <session> <folder> [--dry-run] [--yes] [--json]",
		summary: "Move a closed session to another folder",
		options: ["--dry-run  Check without changing anything", "--yes      Skip confirmation", "--json     Print JSON"],
	},
	{
		path: ["send"],
		usage: "send [--from <agent>] <agent> <message>",
		summary: "Send a message to an agent",
		options: ["--from <agent>  Identify the sending agent", "--json          Print JSON"],
	},
	{
		path: ["notify"],
		usage: "notify [--daemon-socket <path>] [--json] <session> -- <message>",
		summary: "Send a one-way mesh notification as gate-watcher",
		description:
			"Requires a running Cotal-enabled daemon. Any process running as the same OS user can send as gate-watcher. gate-watcher is not a reply address; a real session with that name receives replies addressed by name. Exit codes: 0 stored, 1 failed before publish, 2 storage outcome unknown. Do not automatically resend an unknown outcome.",
		options: [
			"--daemon-socket <path>  Choose the sender-host daemon (pass explicitly from launchd)",
			"--json  Print one result object, including on failure",
		],
		examples: [
			'notify --daemon-socket /tmp/prime-agent.sock --json reviewer -- "Gate check finished. No reply expected."',
		],
	},
	{
		path: ["schedule"],
		usage: "schedule <list|add|cancel>",
		summary: "Manage prompts that run later or on a recurring schedule",
	},
	{
		path: ["schedule", "list"],
		usage: "schedule list [--all] [agent] [--json]",
		summary: "List scheduled prompts",
	},
	{
		path: ["schedule", "add"],
		usage: "schedule add <agent> <schedule> -- <message>",
		summary: "Schedule a prompt",
		description: "The schedule may be a cron expression or a supported one-time schedule.",
		examples: [`schedule add worker "0 9 * * 1-5" -- "Check open work"`],
	},
	{
		path: ["schedule", "cancel"],
		usage: "schedule cancel <job-id>",
		summary: "Cancel a scheduled prompt",
	},
	{
		path: ["status"],
		usage: "status [--json]",
		summary: "Show background service status",
	},
	{
		path: ["doctor"],
		usage: "doctor [--fix] [--json]",
		summary: "Inspect and safely clean up background services",
		options: ["--fix   Remove stale sockets and stop idle orphaned services", "--json  Print JSON"],
	},
	{
		path: ["mesh"],
		usage: "mesh <install|uninstall|start|stop|status|doctor|rotate>",
		summary: "Manage the local Cotal broker service",
		options: [
			"--label <label>  Launchd label (default: ai.prime.mesh)",
			"--mesh-home <path>  Mesh directory (default: <agent dir>/mesh)",
			"--server <url>  Loopback NATS URL (default: nats://127.0.0.1:4222)",
		],
	},
	{ path: ["mesh", "install"], usage: "mesh install [options]", summary: "Install and start the broker" },
	{
		path: ["mesh", "uninstall"],
		usage: "mesh uninstall [options]",
		summary: "Remove the service and keep mesh enrollments",
	},
	{
		path: ["mesh", "rotate"],
		usage: "mesh rotate [--if-due] [options]",
		summary: "Rotate the system credentials with a short broker outage",
		options: ["--if-due  Rotate only at 75% of either $SYS credential's lifetime"],
	},
	{ path: ["mesh", "start"], usage: "mesh start [options]", summary: "Start the installed service" },
	{ path: ["mesh", "stop"], usage: "mesh stop [options]", summary: "Stop the installed service" },
	{
		path: ["mesh", "status"],
		usage: "mesh status [options]",
		summary: "Show RLM ledger health, service state, store size and pending counts",
	},
	{
		path: ["mesh", "doctor"],
		usage: "mesh doctor [options]",
		summary: "Check RLM ledger health, service state and Cotal auth",
	},
	{
		path: ["incident"],
		usage: "incident [--since <time>] [--until <time>] [--session <id>]",
		summary: "Reconstruct a daemon incident from its logs",
		description:
			"Summarizes the daemon logs for a time window into an operator timeline: supervisor and worker events, session anomalies, and recovery actions. Times without a timezone are read as UTC, matching the log; the default window is the last 24 hours.",
		options: [
			"--since <time>  Window start (ISO date/time, date, or HH:MM today; default: 24h ago)",
			"--until <time>  Window end (default: now)",
			"--session <id>  Only events naming this session id, worker id, or session name (prefix match)",
		],
		examples: ['incident --since "2026-09-16T20:02" --until "2026-09-16T20:21"', "incident --session 2339fb7da605"],
	},
	{
		path: ["restart"],
		usage: "restart [<daemon>...] [--force | --check [--horizon <minutes>]] [--json]",
		summary: "Restart one, several or all reachable daemons",
		description:
			"Without names, restart all reachable daemons. Names accept a socket path, socket file name, or short name such as prime or default. Check readiness first. If work or unknown coverage is reported, confirm once before restarting in order. Restarted daemons start from the caller's environment. A repository daemon then loads its root's allowed .envrc with direnv. After a successful load with no pending approvals, it checks every 15 seconds for changes and applies them only to new workers. Values a window sends still win. Restart to load direnv after fixing a start load that fell back or left pending approvals, or to resume checks after a failed export or one that left pending approvals. Each run is logged to <agentDir>/logs/restart.jsonl. The run stops at the first daemon that fails or cannot restore a session, prints its status file and failed session files, and exits 1. Inspect the reported recovery manifest before reopening failed sessions. Retry incomplete recovery with --force using the same daemon socket when the status permits retry.",
		options: [
			"--daemon-socket <path>  Select only this daemon (cannot be combined with names)",
			"--force  Skip readiness checks and confirmation for a restart",
			"--check  Report readiness without restarting or opening any session",
			"--horizon <minutes>  Include active jobs due within this many minutes (with --check; default 15)",
			"--json  Print results as JSON (use --force for non-interactive restarts or when confirmation is required)",
		],
		examples: ["restart default --force", "restart work personal", "restart --check --json"],
	},
	{
		path: ["shutdown"],
		usage: "shutdown [--force] [--json]",
		summary: "Stop every agent and background service",
		description: "Without --force, an interactive confirmation is required. --force also kills unresponsive workers.",
		options: ["--force  Skip confirmation and kill unresponsive processes", "--json   Print JSON"],
	},
	{
		path: ["mcp"],
		usage: "mcp <add|list|get|remove>",
		summary: "Manage user MCP servers",
	},
	{
		path: ["mcp", "add"],
		usage: "mcp add <name> --url <url> [--bearer-token-env-var <env>|--oauth] [--force]",
		summary: "Add an HTTP or stdio MCP server",
		description: "For stdio, use: mcp add <name> [--cwd <dir>] [--env CHILD=SOURCE] -- <command> [args...]",
	},
	{
		path: ["mcp", "list"],
		usage: "mcp list",
		summary: "List user MCP servers",
	},
	{
		path: ["mcp", "get"],
		usage: "mcp get <name>",
		summary: "Show a user MCP server",
	},
	{
		path: ["mcp", "remove"],
		usage: "mcp remove <name>",
		summary: "Remove a user MCP server",
	},
	{
		path: ["package"],
		usage: "package <install|remove|list|update>",
		summary: "Manage capability packages",
		description: "Packages can provide extensions, skills, prompts, and themes.",
	},
	{
		path: ["package", "install"],
		usage: "package install <source> [--local]",
		summary: "Install a capability package",
		options: ["--local  Install into the current project instead of the user configuration"],
	},
	{
		path: ["package", "remove"],
		usage: "package remove <source> [--local]",
		summary: "Remove a capability package",
		options: ["--local  Remove from the current project configuration"],
	},
	{
		path: ["package", "list"],
		usage: "package list",
		summary: "List installed capability packages",
	},
	{
		path: ["package", "update"],
		usage: "package update [source]",
		summary: "Update capability packages",
	},
	{
		path: ["update"],
		usage: "update [--force] [--rollback] [--nightly|--stable]",
		summary: "Update Prime Agent",
		options: [
			"--force     Reinstall even if the current version is the latest on the channel",
			"--rollback  Restore the previous compiled release",
			"--nightly   Switch updates to the nightly channel (unreleased builds, may be broken)",
			"--stable    Return updates to the stable channel",
		],
	},
	{
		path: ["model"],
		usage: "model list [search]",
		summary: "Inspect available models",
	},
	{
		path: ["model", "list"],
		usage: "model list [search]",
		summary: "List available models",
	},
	{
		path: ["session"],
		usage: "session export <file> [output]",
		summary: "Manage saved sessions",
	},
	{
		path: ["session", "export"],
		usage: "session export <file> [output]",
		summary: "Export a saved session to HTML",
	},
	{
		path: ["config"],
		usage: "config",
		summary: "Configure package resources",
	},
];

export const PUBLIC_COMMAND_NAMES = new Set(
	COMMAND_SPECS.filter((spec) => spec.path.length === 1).map((spec) => spec.path[0]!),
);

export const REMOVED_COMMAND_NAMES = new Set(["app", "daemon", "install", "manage", "remove", "uninstall"]);

type TopLevelOption = readonly [option: string, summary: string];

const TOP_LEVEL_OPTION_GROUPS: ReadonlyArray<{ heading: string; options: readonly TopLevelOption[] }> = [
	{
		heading: "Run options",
		options: [
			["-p, --print", "Print a response and exit"],
			["--mode <text|json|rpc|acp|daemon>", "Select the output mode (default: text)"],
			["--cwd <dir>", "Use a specific working directory"],
			["--offline", "Disable startup network operations"],
			["--verbose", "Force verbose startup"],
			["--daemon-socket <path>", "Use a specific daemon socket (default inside a repository: its daemon)"],
		],
	},
	{
		heading: "Model options",
		options: [
			["--provider <name>", "Select a model provider"],
			["--model <id>", "Select a model"],
			["--api-key <key>", "Use an API key for this run"],
			["--models <patterns>", "Set comma-separated models for cycling"],
			["--thinking <level>", "Set reasoning: off, minimal, low, medium, high, xhigh, max"],
		],
	},
	{
		heading: "Session options",
		options: [
			["-c, --continue", "Continue the previous session"],
			["-r, --resume [path|id|name]", "Open the agents view, or resume a saved session"],
			["--fork <path|id|name>", "Fork a saved session into a new session"],
			["--session-dir <dir>", "Use a custom session directory"],
			["--no-session", "Do not save the session"],
			["--goal <objective>", "Seed a persistent goal for a new root session"],
			["--goal-token-budget <n>", "Set a positive token budget for --goal"],
		],
	},
	{
		heading: "Tool and resource options",
		options: [
			["-t, --tools <list>", "Allowlist comma-separated tool names"],
			["-nt, --no-tools", "Disable all tools by default"],
			["-nbt, --no-builtin-tools", "Disable built-in tools by default"],
			["-e, --extension <source>", "Load an extension (repeatable)"],
			["-ne, --no-extensions", "Disable extension discovery"],
			["--skill <path>", "Load a skill (repeatable)"],
			["-ns, --no-skills", "Disable skill discovery"],
			["--prompt-template <path>", "Load a prompt template (repeatable)"],
			["-np, --no-prompt-templates", "Disable prompt template discovery"],
			["--theme <path>", "Load a theme (repeatable)"],
			["--no-themes", "Disable theme discovery"],
			["-nc, --no-context-files", "Disable AGENTS.md and CLAUDE.md discovery"],
		],
	},
	{
		heading: "Prompt options",
		options: [
			["--system-prompt <text>", "Replace the default system prompt"],
			["--append-system-prompt <text>", "Append to the system prompt (repeatable)"],
			["--", "Treat all following arguments as messages"],
		],
	},
	{
		heading: "Autonomous options",
		options: [
			["--autonomous", "Continue until gates pass or a limit is reached"],
			["--autonomous-gate <command>", "Run a completion gate (repeatable)"],
			["--autonomous-gate-retries <n>", "Set positive retries per failed gate (default: 3)"],
			["--autonomous-gate-timeout-ms <n>", "Set positive per-gate timeout in ms (default: 300000)"],
			["--autonomous-max-continuations <n>", "Set positive follow-up limit (default: 3)"],
			["--autonomous-max-turns <n>", "Set positive assistant-turn limit (default: 12)"],
			["--autonomous-max-tokens <n>", "Set positive token limit (default: 80000)"],
			["--autonomous-timeout-ms <n>", "Set positive wall-clock limit in ms (default: 1800000)"],
		],
	},
	{
		heading: "Help",
		options: [
			["-v, --version", "Show version and exit"],
			["-h, --help", "Show this help"],
		],
	},
];

export function getCommandSpec(path: readonly string[]): CommandSpec | undefined {
	return COMMAND_SPECS.find(
		(spec) => spec.path.length === path.length && spec.path.every((segment, index) => segment === path[index]),
	);
}

export function getChildCommandSpecs(path: readonly string[]): CommandSpec[] {
	return COMMAND_SPECS.filter(
		(spec) => spec.path.length === path.length + 1 && path.every((segment, index) => segment === spec.path[index]),
	);
}

export function isHelpCommandRequest(path: readonly string[]): boolean {
	if (path.length === 0 || getCommandSpec(path)) {
		return true;
	}
	if (REMOVED_COMMAND_NAMES.has(path[0]!)) {
		return true;
	}
	if (getCommandSpec(path.slice(0, 1))) {
		return true;
	}
	const parent = path.slice(0, -1);
	const candidates = getChildCommandSpecs(parent).map((spec) => spec.path.at(-1)!);
	return findCommandSuggestion(path.at(-1)!, candidates) !== undefined;
}

export function findCommandSuggestion(input: string, candidates: readonly string[]): string | undefined {
	return findSlashCommandSuggestion(input, candidates);
}

export function formatTopLevelHelp(): string {
	const commands = COMMAND_SPECS.filter((spec) => spec.path.length === 1);
	const commandWidth = Math.max(...commands.map((spec) => spec.path[0]!.length));
	const options = TOP_LEVEL_OPTION_GROUPS.map((group) => formatOptionGroup(group.heading, group.options)).join("\n\n");
	return `${APP_NAME} - AI coding assistant with a Python REPL tool

Usage:
  ${APP_NAME} [options] [@files...] [message...]
  ${APP_NAME} <command> [args...]

Options:
${options}

Commands:
${commands.map((spec) => `  ${spec.path[0]!.padEnd(commandWidth)}  ${spec.summary}`).join("\n")}

Run "${APP_NAME} help <command>" for command details.`;
}

function formatOptionGroup(heading: string, options: readonly TopLevelOption[]): string {
	const width = Math.max(...options.map(([option]) => option.length));
	return `${heading}:\n${options.map(([option, summary]) => `  ${option.padEnd(width)}  ${summary}`).join("\n")}`;
}

export function formatCommandHelp(path: readonly string[]): string | undefined {
	const spec = getCommandSpec(path);
	if (!spec) {
		return undefined;
	}
	const children = getChildCommandSpecs(path);
	const sections = [`Usage:\n  ${APP_NAME} ${spec.usage}`, "", `${spec.summary}.`];
	if (spec.description) {
		sections.push("", spec.description);
	}
	if (children.length > 0) {
		const width = Math.max(...children.map((child) => child.path.at(-1)!.length));
		sections.push(
			"",
			"Commands:",
			...children.map((child) => `  ${child.path.at(-1)!.padEnd(width)}  ${child.summary}`),
		);
	}
	if (spec.options && spec.options.length > 0) {
		sections.push("", "Options:", ...spec.options.map((option) => `  ${option}`));
	}
	if (spec.examples && spec.examples.length > 0) {
		sections.push("", "Examples:", ...spec.examples.map((example) => `  ${APP_NAME} ${example}`));
	}
	return sections.join("\n");
}
