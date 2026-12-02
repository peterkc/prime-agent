import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_AGENT_DIR, ENV_PREFIX, getAgentDir } from "@earendil-works/pi-coding-agent";
import { spawnSyncHidden } from "./utils/child-process.ts";

const uvInstall = "uv is missing from PATH. Install uv: https://docs.astral.sh/uv/getting-started/installation/";
const usage = "Usage: prime-agent [--agent-dir <dir>] kernel setup";

export function kernelVenv(): string {
	return resolve(process.env[`${ENV_PREFIX}_KERNEL_VENV`] || join(getAgentDir(), "kernel-venv"));
}

function findUv(): string | undefined {
	const executable = process.platform === "win32" ? "uv.exe" : "uv";
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const path = resolve(dir, executable);
		try {
			if (!statSync(path).isFile()) continue;
			accessSync(path, constants.X_OK);
			return path;
		} catch {
			// Not an executable on this PATH entry.
		}
	}
	return undefined;
}

export function kernelSetupHint(): string {
	const setup = `Run prime-agent kernel setup with ${ENV_PREFIX}_KERNEL_VENV set to "${kernelVenv()}".`;
	return findUv() ? setup : `${setup} ${uvInstall}`;
}

/** Recognize only the Prime subcommand; pi handles all other CLI arguments. */
export function runKernelSetup(argv: string[]): number | undefined {
	// Mirror pi's unexported takeAgentDirArg, including last flag wins and the -- boundary.
	const args: string[] = [];
	let agentDir: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") {
			args.push(...argv.slice(i));
			break;
		}
		if (arg === "--agent-dir") {
			agentDir = argv[++i];
			if (!agentDir) {
				if (args[0] !== "kernel" || args[1] !== "setup") return undefined;
				console.error(usage);
				return 1;
			}
		} else args.push(arg);
	}
	if (args[0] !== "kernel" || args[1] !== "setup") return undefined;
	if (args.length !== 2) {
		console.error(usage);
		return 1;
	}
	if (agentDir) {
		// getAgentDir applies pi's tilde, file URL, and platform path normalization.
		process.env[ENV_AGENT_DIR] = agentDir;
		process.env[ENV_AGENT_DIR] = resolve(getAgentDir());
	}
	const uv = findUv();
	if (!uv) {
		console.error(uvInstall);
		return 1;
	}
	const env: NodeJS.ProcessEnv = { ...process.env, UV_PROJECT_ENVIRONMENT: kernelVenv() };
	delete env.OSC7577_TOKEN;
	const result = spawnSyncHidden(uv, ["sync", "--locked", "--python", "3.14"], {
		cwd: fileURLToPath(new URL("../runtime/", import.meta.url)),
		env,
		stdio: "inherit",
	});
	if (result.error) console.error(`Kernel setup failed: ${result.error.message}`);
	else if (result.signal) console.error(`Kernel setup failed: uv was terminated by ${result.signal}`);
	return result.status ?? 1;
}
