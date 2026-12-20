import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_NAME, ENV_PREFIX, getKernelVenv } from "@earendil-works/pi-coding-agent";
import { spawnSyncHidden } from "./utils/child-process.ts";

const uvInstall = "uv is missing from PATH. Install uv: https://docs.astral.sh/uv/getting-started/installation/";
const usage = `Usage: ${APP_NAME} [--agent-dir <dir>] kernel setup`;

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
	const setup = `Run ${APP_NAME} kernel setup with ${ENV_PREFIX}_KERNEL_VENV set to "${getKernelVenv()}".`;
	return findUv() ? setup : `${setup} ${uvInstall}`;
}

/** Recognize only the Prime subcommand; pi handles all other CLI arguments. */
export function runKernelSetup(argv: string[]): number | undefined {
	if (argv[0] !== "kernel" || argv[1] !== "setup") return undefined;
	if (argv.length !== 2) {
		console.error(usage);
		return 1;
	}
	const uv = findUv();
	if (!uv) {
		console.error(uvInstall);
		return 1;
	}
	const env: NodeJS.ProcessEnv = { ...process.env, UV_PROJECT_ENVIRONMENT: getKernelVenv() };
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
