#!/usr/bin/env node
import { fork } from "node:child_process";
import { parseArgs } from "node:util";
import {
	APP_NAME,
	applyAgentDirArg,
	configureHttpDispatcher,
	LocationError,
	type MainOptions,
	main,
	resolveLocations,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { type Command, DaemonError, request } from "./daemon/protocol.ts";
import ipython from "./ipython.ts";
import { runKernelSetup } from "./kernel-setup.ts";
import { applyNetworkDefault } from "./network.ts";

async function daemon(args: string[], agentDir?: string): Promise<unknown> {
	const [verb, ...rest] = args;
	const send = (command: Command) => request(command, agentDir);
	if (verb === "start") {
		const child = fork(new URL("./daemon/supervisor.js", import.meta.url), agentDir === undefined ? [] : [agentDir], {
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
			if (
				verb === "status" &&
				error instanceof Error &&
				"code" in error &&
				["ENOENT", "ECONNREFUSED"].includes(String(error.code))
			)
				return { stopped: true };
			throw error;
		}
	}
	const [activeSessionId, ...message] = rest;
	if (activeSessionId) {
		if (verb === "wait" || verb === "kill" || verb === "restart")
			return send({ type: verb === "wait" ? "wait_for_idle" : verb, activeSessionId });
		if (verb === "prompt" && message[0] === "--") message.shift();
		if (verb === "prompt" && message.length)
			return send({ type: "prompt", activeSessionId, message: message.join(" ") });
	}
	throw new DaemonError(
		"usage",
		"Usage: pi-agent daemon start|stop|status|list|create [--name NAME] [--model MODEL] [--session PATH] [PROMPT]|prompt ID TEXT|wait ID|kill ID|restart ID",
	);
}

let exitAfterKernelSetup = false;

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
	let kernelSetupCommand = false;
	try {
		const parsed = applyAgentDirArg(argv);
		if (parsed.kind === "error") throw new LocationError(parsed.message);
		const { args } = parsed;
		daemonCommand = args[0] === "daemon";
		kernelSetupCommand = args[0] === "kernel" && args[1] === "setup";
		configureHttpDispatcher();
		const setupExitCode = kernelSetupCommand
			? await withResolvedLocations(resolveLocations({ agentDir: parsed.agentDir, agentSource: "flag" }), () =>
					runKernelSetup(args),
				)
			: undefined;
		if (setupExitCode !== undefined) {
			process.exitCode = setupExitCode;
			return;
		}
		applyNetworkDefault(args);
		if (daemonCommand) console.log(JSON.stringify(await daemon(args.slice(1), parsed.agentDir)));
		else await entry(args, { extensionFactories: [ipython], agentDirFlag: parsed.agentDir });
	} catch (error) {
		process.exitCode = 1;
		if (error instanceof DaemonError)
			console.error(error.code === "usage" ? error.message : `${error.code}: ${error.message}`);
		else if (error instanceof LocationError) console.error(error.message);
		else console.error(daemonCommand ? String(error) : error);
	} finally {
		if (kernelSetupCommand && exitAfterKernelSetup) {
			// Exit immediately after one-shot kernel setup (including throw paths) so extension timers/watchers cannot hang.
			process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
		}
	}
}

if (import.meta.main) {
	exitAfterKernelSetup = true;
	await run(process.argv.slice(2), main);
}
