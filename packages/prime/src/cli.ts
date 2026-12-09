#!/usr/bin/env node
import { fork } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	APP_NAME,
	configureHttpDispatcher,
	ENV_AGENT_DIR,
	type MainOptions,
	main,
} from "@earendil-works/pi-coding-agent";
import { DaemonError, request } from "./daemon/protocol.ts";
import ipython from "./ipython.ts";
import { runKernelSetup } from "./kernel-setup.ts";
import { applyNetworkDefault } from "./network.ts";

async function daemon(args: string[]): Promise<unknown> {
	const [verb, ...rest] = args;
	if (verb === "start") {
		const child = fork(new URL("./daemon/supervisor.js", import.meta.url), [], {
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
		return request({
			type: "create",
			cwd: process.cwd(),
			name: values.name,
			model: values.model,
			sessionPath: values.session,
			message: positionals.join(" ") || undefined,
		});
	}
	if (verb === "stop") return request({ type: "shutdown" });
	if (verb === "status" || verb === "list") {
		try {
			return await request({ type: "list", ...(verb === "status" ? { status: true } : {}) });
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
		if (verb === "wait" || verb === "kill")
			return request({ type: verb === "wait" ? "wait_for_idle" : "kill", activeSessionId });
		if (verb === "prompt" && message[0] === "--") message.shift();
		if (verb === "prompt" && message.length)
			return request({ type: "prompt", activeSessionId, message: message.join(" ") });
	}
	throw new Error(
		"Usage: prime-agent daemon start|stop|status|list|create [--name NAME] [--model MODEL] [--session PATH] [PROMPT]|prompt ID TEXT|wait ID|kill ID",
	);
}

export async function run(
	argv: string[],
	entry: (args: string[], options: MainOptions) => Promise<void>,
): Promise<void> {
	process.title = APP_NAME;
	process.env.PI_CODING_AGENT = "true";
	process.env.AI_AGENT = "pi";
	process.emitWarning = (() => {}) as typeof process.emitWarning;
	configureHttpDispatcher();
	const setupExitCode = runKernelSetup(argv);
	if (setupExitCode !== undefined) process.exitCode = setupExitCode;
	else {
		applyNetworkDefault(argv);
		// Match pi's global --agent-dir before dispatch, but leave normal pi arguments untouched.
		let i = 0;
		while (argv[i] === "--agent-dir" && argv[i + 1]) i += 2;
		if (argv[i] === "daemon") {
			try {
				const args: string[] = [];
				for (let j = 0; j < argv.length; j++) {
					if (j === i) continue;
					if (argv[j] === "--") {
						args.push(...argv.slice(j));
						break;
					}
					if (argv[j] !== "--agent-dir") {
						args.push(argv[j]);
						continue;
					}
					const dir = argv[++j];
					if (!dir) throw new Error("--agent-dir requires a directory");
					process.env[ENV_AGENT_DIR] = resolve(
						dir === "~" ? homedir() : dir.startsWith("~/") ? resolve(homedir(), dir.slice(2)) : dir,
					);
				}
				console.log(JSON.stringify(await daemon(args)));
			} catch (error) {
				process.exitCode = 1;
				console.error(error instanceof DaemonError ? `${error.code}: ${error.message}` : String(error));
			}
		} else await entry(argv, { extensionFactories: [ipython] });
	}
}

if (import.meta.main) {
	await run(process.argv.slice(2), main);
}
