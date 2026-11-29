import { accessSync, constants, existsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { ENV_AGENT_DIR, ENV_LEGACY_SESSION_DIR, ENV_SESSION_DIR } from "../../config.js";
import { spawnHidden, waitForChildProcess } from "../../utils/child-process.js";

const COMMAND_LIMIT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DIRENV_SETTING = "PRIME_AGENT_DIRENV";
const protectedNames = new Set([
	ENV_AGENT_DIR,
	ENV_SESSION_DIR,
	ENV_LEGACY_SESSION_DIR,
	"HOME",
	"TMPDIR",
	"TMP",
	"TEMP",
	DIRENV_SETTING,
]);

type Failure = { reason: string };
interface Changes {
	readonly changes: ReadonlyMap<string, string | null>;
	readonly ignored: readonly string[];
	readonly command: string;
}
type LoadFailure = Failure & { readonly stage: "status" | "export" };
type LoadMode = { readonly kind: "start" } | { readonly kind: "watch"; readonly command: string };

export const direnvLookup: {
	platform: NodeJS.Platform;
	userInfo(): { homedir: string; username: string };
	installFolders(): Iterable<string>;
} = {
	platform: process.platform,
	userInfo: () => userInfo(),
	installFolders: direnvInstallFolders,
};

function direnvInstallFolders(): string[] {
	const folders = ["/opt/homebrew/bin", "/usr/local/bin"];
	try {
		const { homedir, username } = direnvLookup.userInfo();
		folders.push(join(homedir, ".nix-profile", "bin"));
		if (isPlainName(username)) folders.push(join("/etc/profiles/per-user", username, "bin"));
	} catch {
		// No account entry: skip only the per-user folders.
	}
	return [...folders, "/nix/var/nix/profiles/default/bin", "/run/current-system/sw/bin", "/usr/bin"];
}

// Bun reads the account from HOME and USER, so the name may hold a path.
function isPlainName(name: string): boolean {
	return name !== "" && name !== "." && name !== ".." && !/[/\\]/.test(name);
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function findDirenv(env: NodeJS.ProcessEnv): string | Failure {
	const configured = env[DIRENV_SETTING];
	if (configured) {
		return isAbsolute(configured) && isExecutableFile(configured)
			? configured
			: { reason: "PRIME_AGENT_DIRENV invalid" };
	}
	for (const folder of direnvLookup.installFolders()) {
		if (!isAbsolute(folder)) continue;
		const path = join(folder, "direnv");
		if (isExecutableFile(path)) return path;
	}
	return { reason: "direnv not found; set PRIME_AGENT_DIRENV" };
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
				detached: true,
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
					try {
						process.kill(-child.pid, signal);
					} catch {
						// The group may already be gone. Do not signal a reused PID.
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

export function loadDaemonEnvironment(root: string, env: NodeJS.ProcessEnv, mode: LoadMode) {
	let active: ReturnType<typeof runDirenv> | undefined;
	let cancelled = false;
	const file = join(root, ".envrc");
	function commandForStart(): string | Failure {
		if (direnvLookup.platform === "win32") return { reason: "direnv not loaded on Windows" };
		if (/^(1|true)$/i.test(env.DIRENV_DISABLE ?? "")) return { reason: "DIRENV_DISABLE set" };
		if (!existsSync(file)) return { reason: "no .envrc in root" };
		return findDirenv(env);
	}
	async function read(): Promise<Changes | LoadFailure> {
		const command = mode.kind === "start" ? commandForStart() : mode.command;
		if (typeof command !== "string") return { stage: "status", ...command };
		active = runDirenv(command, ["status", "--json"], root, env);
		const status = await active.result;
		if (cancelled) return { stage: "status", reason: "cancelled" };
		if ("reason" in status) return { stage: "status", reason: `status: ${status.reason}` };
		const data = status.output;
		if (!isObject(data) || !isObject(data.state) || !isObject(data.state.foundRC))
			return { stage: "status", reason: "invalid status" };
		if (data.state.foundRC.path !== file) return { stage: "status", reason: "status names another file" };
		if (data.state.foundRC.allowed !== 0) return { stage: "status", reason: "file not allowed" };
		const input = { ...env };
		if (mode.kind === "start") {
			delete input.DIRENV_FILE;
			delete input.DIRENV_WATCHES;
		}
		active = runDirenv(command, ["export", "json"], root, input);
		const exported = await active.result;
		if (cancelled) return { stage: "export", reason: "cancelled" };
		if ("reason" in exported) return { stage: "export", reason: `export: ${exported.reason}` };
		if (!isObject(exported.output)) return { stage: "export", reason: "invalid export" };
		const changes = new Map<string, string | null>();
		const ignored: string[] = [];
		for (const [name, value] of Object.entries(exported.output)) {
			if (
				!name ||
				name.includes("=") ||
				name.includes("\0") ||
				(value !== null && (typeof value !== "string" || value.includes("\0")))
			)
				return { stage: "export", reason: "invalid export" };
			if (protectedNames.has(name) || name.startsWith("PRIME_AGENT_INTERNAL_") || name.startsWith("RLM_"))
				ignored.push(name);
			else changes.set(name, value);
		}
		return { changes, ignored, command };
	}
	return {
		result: read(),
		cancel: () => {
			cancelled = true;
			active?.cancel();
		},
	};
}
