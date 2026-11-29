import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { ENV_AGENT_DIR, ENV_LEGACY_SESSION_DIR, ENV_SESSION_DIR } from "../../config.js";
import { spawnHidden, waitForChildProcess } from "../../utils/child-process.js";

const COMMAND_LIMIT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const protectedNames = new Set([
	ENV_AGENT_DIR,
	ENV_SESSION_DIR,
	ENV_LEGACY_SESSION_DIR,
	"HOME",
	"TMPDIR",
	"TMP",
	"TEMP",
]);

type Failure = { reason: string };
type Changes = { changes: Map<string, string | null>; ignored: string[] };

function findDirenv(root: string, env: NodeJS.ProcessEnv): string | undefined {
	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch {
		return undefined;
	}
	for (const dir of env.PATH?.split(delimiter) ?? []) {
		if (!isAbsolute(dir)) continue;
		try {
			const realDir = realpathSync(dir);
			const rel = relative(realRoot, realDir);
			if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) continue;
			const path = join(realDir, process.platform === "win32" ? "direnv.exe" : "direnv");
			accessSync(path, constants.X_OK);
			if (statSync(path).isFile()) return path;
		} catch {
			// Try the next PATH entry.
		}
	}
	return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function runDirenv(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
	let cancel = () => {};
	const result = new Promise<{ output: unknown } | Failure>((done) => {
		let child: ReturnType<typeof spawnHidden>;
		try {
			child = spawnHidden(command, args, {
				cwd,
				env: { ...env, PWD: cwd },
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch {
			done({ reason: "could not run command" });
			return;
		}
		const chunks: Buffer[] = [];
		let bytes = 0;
		let settled = false;
		function finish(result: { output: unknown } | Failure) {
			settled = true;
			clearTimeout(timer);
			child.stdout?.destroy();
			done(result);
		}
		function stop(reason: string) {
			if (settled) return;
			if (child.pid && child.exitCode === null && child.signalCode === null) {
				for (const signal of ["SIGINT", "SIGKILL"] as const) {
					if (process.platform === "win32") child.kill(signal);
					else {
						try {
							process.kill(-child.pid, signal);
						} catch {
							// The group may already be gone. Do not signal a reused PID.
						}
					}
				}
			}
			finish({ reason });
		}
		cancel = () => stop("cancelled");
		const timer = setTimeout(() => stop("timed out"), COMMAND_LIMIT_MS);
		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled) return;
			bytes += chunk.length;
			if (bytes > MAX_OUTPUT_BYTES) stop("output limit exceeded");
			else chunks.push(chunk);
		});
		// A failed spawn can leave stdio unset, so the waiter may not attach its error listener.
		child.once("error", () => {
			if (!settled) finish({ reason: "could not run command" });
		});
		void waitForChildProcess(child).then(
			(code) => {
				if (settled) return;
				if (code !== 0) return finish({ reason: "unsuccessful exit" });
				try {
					const stdout = Buffer.concat(chunks).toString("utf8");
					finish({ output: args[0] === "export" && !stdout.trim() ? {} : JSON.parse(stdout) });
				} catch {
					finish({ reason: "invalid JSON" });
				}
			},
			() => {
				if (!settled) finish({ reason: "could not run command" });
			},
		);
	});
	return { result, cancel };
}

export function loadDaemonEnvironment(root: string, env: NodeJS.ProcessEnv) {
	let active: ReturnType<typeof runDirenv> | undefined;
	let cancelled = false;
	async function read(): Promise<Changes | Failure> {
		if (/^(1|true)$/i.test(env.DIRENV_DISABLE ?? "")) return { reason: "DIRENV_DISABLE set" };
		const file = join(root, ".envrc");
		if (!existsSync(file)) return { reason: "no .envrc in root" };
		const command = findDirenv(root, env);
		if (!command) return { reason: "direnv not found" };
		active = runDirenv(command, ["status", "--json"], root, env);
		const status = await active.result;
		if (cancelled) return { reason: "cancelled" };
		if ("reason" in status) return { reason: `status: ${status.reason}` };
		const data = status.output;
		if (!isObject(data) || !isObject(data.state) || !isObject(data.state.foundRC))
			return { reason: "invalid status" };
		if (data.state.foundRC.path !== file) return { reason: "status names another file" };
		if (data.state.foundRC.allowed !== 0) return { reason: "file not allowed" };
		const input = { ...env };
		delete input.DIRENV_FILE;
		delete input.DIRENV_WATCHES;
		active = runDirenv(command, ["export", "json"], root, input);
		const exported = await active.result;
		if (cancelled) return { reason: "cancelled" };
		if ("reason" in exported) return { reason: `export: ${exported.reason}` };
		if (!isObject(exported.output)) return { reason: "invalid export" };
		const changes = new Map<string, string | null>();
		const ignored: string[] = [];
		for (const [name, value] of Object.entries(exported.output)) {
			if (
				!name ||
				name.includes("=") ||
				name.includes("\0") ||
				(value !== null && (typeof value !== "string" || value.includes("\0")))
			)
				return { reason: "invalid export" };
			const key = process.platform === "win32" ? name.toUpperCase() : name;
			if (protectedNames.has(key) || key.startsWith("PRIME_AGENT_INTERNAL_") || key.startsWith("RLM_"))
				ignored.push(name);
			else changes.set(name, value);
		}
		return { changes, ignored };
	}
	return {
		result: read(),
		cancel: () => {
			cancelled = true;
			active?.cancel();
		},
	};
}
