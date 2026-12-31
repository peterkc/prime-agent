#!/usr/bin/env node
import { lstatSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import {
	APP_NAME,
	applyAgentDirArg,
	applyHttpProxySettings,
	configureHttpDispatcher,
	ENV_PREFIX,
	getDaemonSocket,
	LocationError,
	type MainOptions,
	main,
	resolveLocations,
	SettingsManager,
	setSessionWriteGuard,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { attachWindow, launchWindow } from "./daemon/attach.ts";
import { meshError } from "./daemon/cotal-names.ts";
import { withPlainSessionWrite } from "./daemon/lease.ts";
import { normalizeAgentSessionMessage } from "./daemon/messages.ts";
import { type Command, DaemonError, DaemonReplyError, READY_AFTER_RECOVERY, request } from "./daemon/protocol.ts";
import ipython from "./ipython.ts";
import { runKernelSetup } from "./kernel-setup.ts";
import { applyNetworkDefault } from "./network.ts";
import { execFileSyncHidden, forkDaemonRole } from "./utils/child-process.ts";

export const SUPERVISOR_ENTRY = new URL("./daemon/supervisor.js", import.meta.url);

const ATTACHED = Symbol("attached");
const DAEMON_USAGE =
	"Usage: pi-agent daemon start|stop|status|list|create [--name NAME] [--model MODEL] [--session PATH] [PROMPT]|prompt ID TEXT|attach ID_OR_NAME|wait ID|kill ID|delete ID|restart ID [--socket PATH]";

const RESTART_USAGE = "Usage: pi-agent restart [--force] [--socket PATH]";

/** `--socket` may sit anywhere before `--`; prompt text after `--` is never read as an option. */
function takeSocketOption(args: string[], usage = DAEMON_USAGE): { socket?: string; args: string[] } {
	// The other string options are declared so that their values are not read as `--socket`.
	const option = { type: "string" } as const;
	const options = { socket: option, name: option, model: option, session: option };
	const { tokens } = parseArgs({ args, strict: false, tokens: true, options });
	let socket: string | undefined;
	const taken = new Set<number>();
	for (const token of tokens) {
		if (token.kind !== "option") continue;
		const separate = token.inlineValue ? undefined : token.value;
		if (token.name !== "socket") {
			// Taking the selector as a value would drop it, and `stop` would then reach the default daemon.
			if (separate?.startsWith("--socket")) throw new DaemonError("usage", usage);
			continue;
		}
		if (token.value === undefined || separate === "" || separate?.startsWith("-"))
			throw new DaemonError("usage", usage);
		socket = token.value;
		taken.add(token.index);
		if (!token.inlineValue) taken.add(token.index + 1);
	}
	return { socket, args: args.filter((_, index) => !taken.has(index)) };
}

function nothingListens(error: unknown): boolean {
	// A peer that replied is listening, whatever code its reply carries.
	if (error instanceof DaemonReplyError) return false;
	return error instanceof Error && "code" in error && ["ENOENT", "ECONNREFUSED"].includes(String(error.code));
}

async function daemon(input: string[], agentDir?: string, readyAfterRecovery = false): Promise<unknown> {
	const { socket, args } = takeSocketOption(input);
	const [verb, ...rest] = args;
	const send = (command: Command) => request(command, agentDir, socket);
	// These verbs take no arguments. A leftover one can be a mistyped selector, and `stop` would reach the default daemon.
	if (rest.length && (verb === "start" || verb === "stop" || verb === "status" || verb === "list"))
		throw new DaemonError("usage", DAEMON_USAGE);
	if (verb === "start") {
		const selected = resolveLocations({
			agentDir,
			agentSource: agentDir === undefined ? undefined : "flag",
			daemonSocketFlag: socket,
		});
		withResolvedLocations(selected, () => {
			const { httpProxy } = SettingsManager.readGlobalSettings(selected.agent.path);
			if (typeof httpProxy === "string") applyHttpProxySettings(httpProxy);
		});
		const env = { ...process.env };
		const variable = `${ENV_PREFIX}_DAEMON_SOCKET`;
		// Workers and their shells read a selection from the environment, so hand it down as an absolute path.
		if (socket !== undefined || env[variable] !== undefined) env[variable] = getDaemonSocket(socket);
		const roleArgs = readyAfterRecovery ? [READY_AFTER_RECOVERY] : [];
		// Resolved, so that a folder's name cannot be read as the hold argument.
		if (agentDir !== undefined) roleArgs.push(selected.agent.path);
		const child = forkDaemonRole(SUPERVISOR_ENTRY, roleArgs, {
			env,
			detached: true,
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: [],
		});
		try {
			return await new Promise((resolve, reject) => {
				child.once("error", reject);
				child.once("exit", (code) => reject(new Error(`Supervisor exited before ready: ${code}`)));
				child.once(
					"message",
					(message: { ready?: boolean; pid?: number; error?: string; code?: string; notice?: string }) =>
						message.ready
							? resolve({ pid: message.pid, ...(message.notice ? { notice: message.notice } : {}) })
							: reject(
									new DaemonError(
										message.code ?? "daemon_error",
										message.error ?? "Supervisor startup failed",
									),
								),
				);
			});
		} finally {
			if (child.connected) child.disconnect();
			child.unref();
		}
	}
	if (verb === "wait" && rest[0] === "--help")
		return "Wait returns when no run is active, even if inputs are suspended or queued for a later turn.";
	if (verb === "create") {
		const { values, positionals } = parseArgs({
			args: rest,
			allowPositionals: true,
			options: { name: { type: "string" }, model: { type: "string" }, session: { type: "string" } },
		});
		return send({
			type: "create",
			cwd: process.cwd(),
			name: values.name,
			model: values.model,
			sessionPath: values.session,
			message: positionals.join(" ") || undefined,
		});
	}
	if (verb === "stop") return send({ type: "shutdown" });
	if (verb === "status" || verb === "list") {
		try {
			return await send({ type: "list", ...(verb === "status" ? { status: true } : {}) });
		} catch (error) {
			if (verb === "status" && nothingListens(error)) return { stopped: true };
			throw error;
		}
	}
	const [activeSessionId, ...message] = rest;
	if (activeSessionId) {
		if (verb === "attach" && !message.length && !activeSessionId.startsWith("-")) {
			await attachWindow(activeSessionId, agentDir, socket);
			return ATTACHED;
		}
		if (!message.length && verb === "delete" && !activeSessionId.startsWith("-"))
			return send({ type: "delete", activeSessionId });
		if (!message.length && (verb === "wait" || verb === "kill" || verb === "restart"))
			return send({ type: verb === "wait" ? "wait_for_idle" : verb, activeSessionId });
		if (verb === "prompt" && message[0] === "--") message.shift();
		if (verb === "prompt" && message.length)
			return send({ type: "prompt", activeSessionId, message: message.join(" ") });
	}
	throw new DaemonError("usage", DAEMON_USAGE);
}

const restartRoster = Type.Object({
	pid: Type.Integer({ minimum: 1 }),
	sessions: Type.Array(
		Type.Object({
			activeSessionId: Type.Optional(Type.String()),
			name: Type.Optional(Type.String()),
			runtimeKind: Type.Optional(Type.String()),
			state: Type.String(),
			error: Type.Optional(Type.String()),
		}),
	),
});

/** Why this process may not restart the daemon `daemonPid`. An ancestry that cannot be read is a reason too. */
function ancestryRefusal(daemonPid: number): string | undefined {
	const unreadable = "Cannot read this command's process ancestry.";
	try {
		const rows = execFileSyncHidden("ps", ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8" });
		const parents = new Map(
			rows
				.trim()
				.split("\n")
				.map((row) => row.trim().split(/\s+/).map(Number) as [number, number]),
		);
		const seen = new Set<number>();
		for (let pid = process.pid; pid > 0; ) {
			if (pid === daemonPid) return "This command runs under the daemon it would restart.";
			if (pid === 1) return;
			const parent = parents.get(pid);
			if (parent === undefined || !Number.isInteger(parent) || parent < 1 || seen.has(pid)) return unreadable;
			seen.add(pid);
			pid = parent;
		}
	} catch (error) {
		return `${unreadable} ${String(error)}`;
	}
}

/** Anything but yes, including a closed input, is no. */
async function confirm(question: string): Promise<boolean> {
	const prompt = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return await new Promise((resolve) => {
			prompt.once("close", () => resolve(false));
			prompt.question(question, (answer) => resolve(/^y(es)?$/i.test(answer.trim())));
		});
	} finally {
		prompt.close();
	}
}

async function restart(input: string[], agentDir?: string): Promise<void> {
	const { socket, args } = takeSocketOption(input, RESTART_USAGE);
	const force = args[0] === "--force";
	if (args.length > (force ? 1 : 0)) throw new DaemonError("usage", RESTART_USAGE);
	const { agent, daemonSocket } = resolveLocations({
		agentDir,
		agentSource: agentDir === undefined ? undefined : "flag",
		daemonSocketFlag: socket,
	});
	const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
	const command = `pi-agent ${agentDir === undefined ? "" : `--agent-dir ${quote(agent.path)} `}daemon`;
	const selected = ` --socket ${quote(daemonSocket.path)}`;
	const status = `${command} status${selected}`;
	const list = async () => {
		const reply = await request({ type: "list" }, agentDir, socket);
		if (!Check(restartRoster, reply)) throw new DaemonError("invalid_envelope", "Unreadable session list");
		return { pid: reply.pid, roots: reply.sessions.filter((session) => session.runtimeKind === undefined) };
	};
	// Some systems refuse a connection to an ordinary file exactly as to a socket nothing listens on.
	if (lstatSync(daemonSocket.path, { throwIfNoEntry: false })?.isSocket() === false)
		throw new DaemonError("command_not_dispatched", "Daemon path is not a socket");
	let before: Awaited<ReturnType<typeof list>>;
	try {
		before = await list();
	} catch (error) {
		if (!nothingListens(error)) throw error;
		console.log(`No daemon is listening on ${daemonSocket.path}; nothing to restart.`);
		return;
	}
	const refusal = ancestryRefusal(before.pid);
	if (refusal) throw new DaemonError("restart_refused", `${refusal} Run restart from a terminal outside the daemon.`);
	console.log(`Restarting the daemon on ${daemonSocket.path} with ${before.roots.length} session(s):`);
	for (const root of before.roots) console.log(`  ${root.activeSessionId}  ${root.name ?? "-"}  ${root.state}`);
	console.log(
		"Active turns are cut off and attached windows close. Open questions and unsaved work can be lost.\n" +
			"Finish open questions first: closing can lose a waiting prompt or save a refusal you did not give.",
	);
	if (!force) {
		if (!process.stdin.isTTY)
			throw new DaemonError("restart_refused", "There is no terminal to confirm in. Use --force to skip it.");
		if (!(await confirm("Restart this daemon? [y/N] "))) {
			console.log("Restart cancelled.");
			return;
		}
	}
	console.log(
		`Restarting. Sessions are reported once the new daemon has tried to reopen each one. To watch, run: ${command} list${selected}`,
	);
	try {
		await request({ type: "shutdown" }, agentDir, socket);
	} catch (error) {
		// Without the daemon's answer it may still be running, so a second one must not be started.
		if (!(error instanceof DaemonReplyError)) {
			console.error(`The daemon did not confirm the stop, so no replacement was started. ${String(error)}`);
			console.error(`Check it with: ${status}`);
			process.exitCode = 1;
			return;
		}
		console.error(`The old daemon reported an error while stopping: ${error.code}: ${error.message}`);
		process.exitCode = 1;
	}
	let started: unknown;
	try {
		started = await daemon(["start", ...(socket === undefined ? [] : [`--socket=${socket}`])], agentDir, true);
	} catch (error) {
		process.exitCode = 1;
		console.error(`This restart could not start its replacement: ${String(error)}`);
		console.error(`Not reopened by this restart: ${before.roots.map((root) => root.activeSessionId).join(", ")}`);
		console.error(`Check it with: ${status}`);
		return;
	}
	let after: Awaited<ReturnType<typeof list>>;
	try {
		after = await list();
	} catch (error) {
		process.exitCode = 1;
		console.error(`The daemon restarted, but its sessions could not be listed: ${String(error)}`);
		console.error(`Check it with: ${status}`);
		return;
	}
	const { pid, notice } = started as { pid: number; notice?: string };
	if (after.pid !== pid) {
		process.exitCode = 1;
		console.error(
			`Another daemon now answers on ${daemonSocket.path}, not the one this restart started; no session is reported as reopened.`,
		);
		console.error(`Check it with: ${status}`);
		return;
	}
	for (const { activeSessionId, name } of before.roots) {
		const root = after.roots.find((candidate) => candidate.activeSessionId === activeSessionId);
		const session = `  ${activeSessionId}  ${name ?? "-"}  `;
		if (root?.state === "running" && !root.error) console.log(`${session}reopened`);
		else {
			process.exitCode = 1;
			const outcome = root?.state === "running" ? "reopened with an error" : "did not reopen";
			console.log(`${session}${outcome}: ${root ? (root.error ?? root.state) : "no longer listed"}`);
		}
	}
	if (notice) console.log(notice);
	console.log("Daemon restarted.");
}

const notifyReceipt = Type.Object({
	id: Type.String(),
	cotalId: Type.String({ minLength: 1 }),
	sequence: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
	source: Type.Literal("agent_message"),
	deliveryStatus: Type.Literal("stored"),
	message: Type.String(),
	from: Type.Object({ sessionName: Type.String() }),
	target: Type.Object({ sessionId: Type.String({ minLength: 1 }) }),
});

async function notify(args: string[]): Promise<void> {
	let receipt: unknown;
	try {
		const separator = args.indexOf("--");
		const usage = "Usage: pi-agent notify --daemon-socket SOCKET --json RECIPIENT -- TEXT";
		if (separator === -1 || separator !== args.length - 2) throw new Error(usage);
		const { values, positionals, tokens } = parseArgs({
			args: args.slice(0, separator),
			allowPositionals: true,
			tokens: true,
			options: { "daemon-socket": { type: "string" }, json: { type: "boolean" } },
		});
		const target = positionals[0]?.trim();
		const socket = values["daemon-socket"];
		if (
			positionals.length !== 1 ||
			!target ||
			!values.json ||
			!socket?.trim() ||
			socket.startsWith("-") ||
			tokens.filter((token) => token.kind === "option").length !== 2
		)
			throw new Error(usage);
		const path = getDaemonSocket(socket);
		const message = normalizeAgentSessionMessage(args[separator + 1]!);
		receipt = await request({ type: "notify", target, message }, undefined, path);
		if (
			!Check(notifyReceipt, receipt) ||
			receipt.id !== `agentmsg_${receipt.cotalId}` ||
			receipt.message !== message ||
			receipt.from.sessionName.toLowerCase() !== "gate-watcher"
		) {
			throw new DaemonError("command_result_uncertain", "Daemon did not confirm a stored notification");
		}
	} catch (error) {
		// request() only rethrows raw errors before sending the command.
		const failed =
			!(error instanceof DaemonError) ||
			["mesh_not_stored", "command_not_dispatched", "unsupported_capability", "invalid_envelope"].includes(
				error.code,
			);
		process.exitCode = failed ? 1 : 2;
		console.log(JSON.stringify({ outcome: failed ? "failed" : "unknown", error: meshError(error) }));
		return;
	}
	console.log(JSON.stringify({ outcome: "stored", receipt }));
}

export async function run(
	argv: string[],
	entry: (args: string[], options: MainOptions) => Promise<void>,
): Promise<void> {
	process.title = APP_NAME;
	process.env.PI_CODING_AGENT = "true";
	process.env.AI_AGENT = "pi";
	delete process.env.RLM_MAX_DEPTH;
	process.emitWarning = (() => {}) as typeof process.emitWarning;
	let daemonCommand = false;
	try {
		const parsed = applyAgentDirArg(argv);
		if (parsed.kind === "error") throw new LocationError(parsed.message);
		const { args } = parsed;
		daemonCommand = args[0] === "daemon" || args[0] === "restart";
		configureHttpDispatcher();
		const setupExitCode =
			args[0] === "kernel" && args[1] === "setup"
				? await withResolvedLocations(resolveLocations({ agentDir: parsed.agentDir, agentSource: "flag" }), () =>
						runKernelSetup(args),
					)
				: undefined;
		if (setupExitCode !== undefined) {
			process.exitCode = setupExitCode;
			return;
		}
		if (args[0] === "notify") {
			await notify(args.slice(1));
			return;
		}
		applyNetworkDefault(args);
		if (args[0] === "restart") await restart(args.slice(1), parsed.agentDir);
		else if (daemonCommand) {
			const result = await daemon(args.slice(1), parsed.agentDir);
			if (result !== ATTACHED) console.log(JSON.stringify(result));
		} else {
			const restore = setSessionWriteGuard(withPlainSessionWrite);
			try {
				await entry(args, {
					extensionFactories: [ipython],
					agentDirFlag: parsed.agentDir,
					useCliLocationFallback: true,
					interactiveLaunch: {
						open: (launch) => launchWindow(launch, () => daemon(["start"], parsed.agentDir)),
						onPlainOptOut: (option) => console.error(`Starting a plain session because of ${option}.`),
					},
				});
			} finally {
				restore();
			}
		}
	} catch (error) {
		process.exitCode = 1;
		if (error instanceof DaemonError)
			console.error(error.code === "usage" ? error.message : `${error.code}: ${error.message}`);
		else if (error instanceof LocationError) console.error(error.message);
		else console.error(daemonCommand ? String(error) : error);
	}
}

if (import.meta.main) {
	await run(process.argv.slice(2), main);
}
