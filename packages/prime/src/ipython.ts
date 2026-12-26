import { existsSync, readFileSync, writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type ImageContent, registerSessionResourceCleanup, type TextContent } from "@earendil-works/pi-ai";
import {
	ENV_PREFIX,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	locationEnvironment,
	type RegisteredMcpServer,
	type ResolvedLocations,
	resolveLocations,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { mcpHostHandlers } from "./daemon/mcp-host.ts";
import { withKernelBootPermit } from "./kernel/boot-gate.ts";
import { ReplKernelManager } from "./kernel/repl-manager.ts";
import {
	DEFAULT_MAX_OUTPUT_CHARS,
	type ExecuteResult,
	errorMessage,
	type HostRequestHandlers,
	isRecord,
	type KernelAttachment,
	raceStartupWithAbort,
} from "./kernel/shared.ts";
import { manifestPathIn, snapshotPathIn } from "./kernel/state-snapshot.ts";
import { detectPythonSkills, kernelSetupHint, type PythonSkillSpec, pythonSkillSetupHint } from "./kernel-setup.ts";
import { registerNetworkHooks } from "./network.ts";
import { spawnHidden, waitForChildProcess } from "./utils/child-process.ts";

const schema = Type.Object({
	code: Type.String({ description: "Python code to execute in the persistent Python REPL." }),
});
const baseBootstrapCode = "import asyncio\nfrom rlm import bash\nimport rlm";
// Existing private environments need not be reprovisioned to use unrelated Python tools.
const compactBootstrapCode = `def _prime_load_compact():
    import sys
    from importlib.machinery import PathFinder
    from importlib.util import module_from_spec
    from pathlib import Path

    # Older runtimes must not fall through to a workspace module.
    spec = PathFinder.find_spec("compact", [str(Path(rlm.__file__).parents[1])])
    if spec is not None and spec.loader is not None:
        module = module_from_spec(spec)
        spec.loader.exec_module(module)
        sys.modules["compact"] = module
        globals()["compact"] = module
    else:
        globals().pop("compact", None)

try:
    _prime_load_compact()
finally:
    del _prime_load_compact`;
const restoredAfterExitNotice =
	"Python kernel exited. Variables were restored from the last saved snapshot; newer changes may be lost.";
const harnessDigestType = "harness_digest";
const OUTPUT_UPDATE_THROTTLE_MS = 100;
const imageMimeTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const excludedKernelTools = new Set(["ipython", "codemode"]);

function resultText(content: readonly (TextContent | ImageContent)[]): string {
	return content
		.map((block) => (block.type === "text" ? block.text : `[image omitted: ${block.mimeType}]`))
		.join("\n");
}

interface IpythonDetails {
	readonly status: ExecuteResult["status"];
	readonly durationMs: number;
}

/** Owns one session's lazy kernel, restore and final flush. */
class IpythonKernelProvisioner {
	private readonly cwd: string;
	private readonly locations: ResolvedLocations;
	private readonly sessionId: string;
	private readonly hostHandlers: HostRequestHandlers;
	private readonly getSkills: () => PythonSkillSpec[];
	private readonly isProjectTrusted: () => boolean;
	private readonly snapshotDir: string | undefined;
	private readonly startupAbort = new AbortController();
	private managerPromise?: Promise<ReplKernelManager>;
	private shutdownPromise?: Promise<void>;
	private readonly unregisterCleanup: () => void;
	private restoreNotice = "";
	private replacingKernel = false;
	private stopping = false;
	private readonly activeCells = new Map<
		string,
		{ readonly ctx: ExtensionToolContext; readonly abort: AbortController }
	>();

	constructor(
		ctx: ExtensionContext,
		hostHandlers: HostRequestHandlers | undefined,
		getSkills: () => PythonSkillSpec[],
		getMcpServers?: () => readonly RegisteredMcpServer[],
	) {
		this.cwd = ctx.cwd;
		this.locations = resolveLocations();
		this.getSkills = getSkills;
		this.isProjectTrusted = () => ctx.isProjectTrusted();
		this.hostHandlers = {
			...hostHandlers,
			...mcpHostHandlers(ctx, this.locations.agent.path, getMcpServers),
			...this.toolHostHandlers(),
		};
		this.sessionId = ctx.sessionManager.getSessionId();
		this.snapshotDir = sessionArtifactDir(ctx, this.locations);
		this.unregisterCleanup = registerSessionResourceCleanup((sessionId) => {
			if (this.stopping) return;
			if (sessionId === undefined) {
				void this.shutdown({ snapshot: false });
				return;
			}
			if (sessionId !== this.sessionId) return;
			// Pi invalidates the disposing runtime's extension context before the ID-only cleanup broadcast.
			// A still-active context belongs to another runtime, even when both share the same session ID.
			try {
				void ctx.sessionManager;
			} catch {
				void this.shutdown({ snapshot: false });
			}
		});
	}

	async ensure(signal: AbortSignal | undefined): Promise<ReplKernelManager> {
		if (this.stopping) throw new Error("Python kernel is shutting down");
		if (signal?.aborted) throw new Error("Python execution aborted");
		this.managerPromise ??= this.startKernel();
		const startup = this.managerPromise;
		try {
			const manager = await raceStartupWithAbort(startup, signal);
			if (manager.isDefunct && !this.stopping) {
				if (this.managerPromise === startup) {
					this.replacingKernel = true;
					this.managerPromise = undefined;
				}
				return this.ensure(signal);
			}
			return manager;
		} catch (error) {
			if (!signal?.aborted && this.managerPromise === startup) this.managerPromise = undefined;
			throw error;
		}
	}

	private async startKernel(): Promise<ReplKernelManager> {
		const variable = `${ENV_PREFIX}_KERNEL_PYTHON`;
		const { path: python, source } = this.locations.kernelPython;
		const override = source === "environment";
		const signal = this.startupAbort.signal;
		const check = spawnHidden(python, ["-P", "-c", "import rlm.repl, dill"], {
			cwd: this.cwd,
			stdio: ["ignore", "ignore", "pipe"],
			timeout: 5000,
			killSignal: "SIGKILL",
		});
		const abortCheck = () => check.kill("SIGKILL");
		signal.addEventListener("abort", abortCheck, { once: true });
		process.once("exit", abortCheck);
		let stderr = "";
		check.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		try {
			const exitCode = await waitForChildProcess(check);
			if (exitCode !== 0)
				throw new Error(
					check.killed
						? "Interpreter import check timed out"
						: stderr.trim() ||
								(check.signalCode
									? `Interpreter import check ended by ${check.signalCode}`
									: `Interpreter import check exited with exit code ${exitCode}`),
				);
		} catch (error) {
			if (signal.aborted) throw new Error("Python kernel is shutting down", { cause: error });
			const interpreter = override ? `${variable} interpreter` : "Kernel venv interpreter";
			const hint = override ? `To continue, fix that interpreter or unset ${variable}.` : kernelSetupHint();
			throw new Error(
				`${interpreter} (${python}) cannot import rlm.repl and dill: ${errorMessage(error)}. ${hint}`,
				{ cause: error },
			);
		} finally {
			signal.removeEventListener("abort", abortCheck);
			process.removeListener("exit", abortCheck);
		}
		if (signal.aborted) throw new Error("Python kernel is shutting down");
		const shellPath = resolveKernelBashShell();
		const discoveredSkills = this.getSkills();
		const skillNames = discoveredSkills.map((skill) => skill.importName);
		const extraPaths = this.isProjectTrusted()
			? discoveredSkills.filter((skill) => skill.scope === "project").map((skill) => skill.packageRoot)
			: [];
		const setupHint = pythonSkillSetupHint(this.locations);
		const bootstrap = [baseBootstrapCode];
		if (this.hostHandlers["compact.run"]) bootstrap.push(compactBootstrapCode);
		if (skillNames.length > 0) {
			bootstrap.push(
				"from rlm.skill import prepare_skills as _prime_prepare_skills",
				`_prime_prepare_skills(${JSON.stringify(skillNames)}, ${JSON.stringify(setupHint)})`,
				"del _prime_prepare_skills",
			);
		}
		const bootstrapCode = bootstrap.join("\n");
		// Reap process journals only from this product's private state. Persisted snapshots stay shared.
		const manager = new ReplKernelManager({
			orphanJournalParent: this.locations.kernelJournals,
			orphanJournalAgentDir: this.locations.product.path,
			python,
			cwd: this.cwd,
			sessionId: this.sessionId,
			env: {
				NO_COLOR: "1",
				...locationEnvironment(this.locations),
				RLM_GLOBAL_HARNESS_STATE_DIR: this.locations.harness,
				RLM_SESSION_DIR: this.snapshotDir,
				RLM_HARNESS_STATE_DIR: undefined,
				RLM_MAX_DEPTH: undefined,
				PI_AGENT_KERNEL_PROJECT_SKILL_PATHS: extraPaths.length > 0 ? JSON.stringify(extraPaths) : undefined,
				PI_AGENT_KERNEL_HEARTBEATS: this.hostHandlers["rlm_heartbeat.list"] ? "1" : "0",
				PI_AGENT_KERNEL_FAMILY: this.hostHandlers["agent_message.send"] ? "1" : "0",
				PI_AGENT_KERNEL_BASH_COMPLETION:
					this.hostHandlers["bash.completed"] && this.hostHandlers["bash.consumed"] ? "1" : "0",
				...(shellPath ? { PI_AGENT_BASH_SHELL: shellPath } : {}),
			},
			snapshot: this.snapshotDir
				? { path: snapshotPathIn(this.snapshotDir), manifestPath: manifestPathIn(this.snapshotDir) }
				: undefined,
			bootstrapCode,
			hostHandlers: this.hostHandlers,
		});
		try {
			await withKernelBootPermit(() => manager.start({ signal }), signal);
			const snapshotExisted = this.snapshotDir && existsSync(snapshotPathIn(this.snapshotDir));
			let notSaved: string[] = [];
			const notices: string[] = [];
			if (this.snapshotDir) {
				try {
					notSaved = readNotSavedNames(manifestPathIn(this.snapshotDir));
				} catch (error) {
					notices.push(`Kernel snapshot manifest could not be read: ${errorMessage(error)}`);
				}
				await raceStartupWithAbort(manager.restoreState(), signal);
			}
			const result = await manager.execute(bootstrapCode, { signal, internal: true });
			if (result.status !== "ok")
				throw new Error(`Failed to prepare the Python runtime: ${result.error?.evalue ?? result.stderr}`);
			if (snapshotExisted) {
				if (notSaved.length) notices.push(`Not saved: ${notSaved.join(", ")}`);
				manager.markRestoredNamespaceFresh();
			}
			if (this.replacingKernel) {
				notices.unshift(
					snapshotExisted && manager.lastRestoreResult
						? restoredAfterExitNotice
						: "Python kernel exited. Previous variables were lost because no snapshot could be restored.",
				);
				this.replacingKernel = false;
			}
			this.restoreNotice = notices.filter(Boolean).join("\n");
			return manager;
		} catch (error) {
			await manager.shutdown({ snapshot: false });
			const notice = manager.takeSnapshotPreservationNotice();
			if (notice) throw new Error(`${errorMessage(error)}\n${notice}`, { cause: error });
			throw error;
		}
	}

	async runActiveCell<T>(
		ctx: ExtensionToolContext,
		signal: AbortSignal | undefined,
		run: (onExecutionStart: (requestId: string) => void) => Promise<T>,
	): Promise<T> {
		const abort = new AbortController();
		const onOuterAbort = () => abort.abort(signal?.reason);
		if (signal?.aborted) abort.abort(signal.reason);
		else signal?.addEventListener("abort", onOuterAbort, { once: true });
		let registeredId: string | undefined;
		try {
			return await run((requestId) => {
				registeredId = requestId;
				this.activeCells.set(requestId, { ctx, abort });
			});
		} finally {
			signal?.removeEventListener("abort", onOuterAbort);
			if (registeredId !== undefined) this.activeCells.delete(registeredId);
			abort.abort(new Error("Python cell ended"));
		}
	}

	private toolHostHandlers(): HostRequestHandlers {
		const callableTools = (ctx: ExtensionToolContext) =>
			ctx.tools.filter((tool) => !excludedKernelTools.has(tool.name));
		const activeCellFor = (context: { readonly cellId?: string; readonly isActiveCell: boolean } | undefined) => {
			if (!context?.isActiveCell || !context.cellId) return undefined;
			return this.activeCells.get(context.cellId);
		};
		return {
			"tool.list": async (_payload, context) => {
				const active = activeCellFor(context);
				if (!active) {
					throw new Error("Tool listing from Python requires their originating cell to be active");
				}
				return {
					tools: callableTools(active.ctx).map(({ name, description, parameters }) => ({
						name,
						description,
						parameters,
					})),
				};
			},
			"tool.call": async (payload, context) => {
				const active = activeCellFor(context);
				if (!active) {
					throw new Error("Tool calls from Python require their originating cell to be active");
				}
				const { name, args } = payload;
				if (typeof name !== "string" || !name) {
					throw new Error("Tool name must be a non-empty string");
				}
				if (!isRecord(args)) {
					throw new Error("Tool arguments must be an object");
				}
				if (excludedKernelTools.has(name)) {
					throw new Error(`Tool "${name}" cannot be called from Python`);
				}
				const tool = callableTools(active.ctx).find((candidate) => candidate.name === name);
				if (!tool) {
					throw new Error(`Tool "${name}" is not available`);
				}
				const outcome = await active.ctx.executeTool(name, args, { signal: active.abort.signal });
				const text = resultText(outcome.result.content);
				if (outcome.isError) {
					throw new Error(text || `Tool "${name}" failed`);
				}
				if (tool.outputSchema && outcome.result.structuredContent !== undefined) {
					return { hasValue: true, value: outcome.result.structuredContent, text };
				}
				return { hasValue: false, text };
			},
		};
	}

	takeRestoreNotice(manager: ReplKernelManager): string {
		const notice = this.restoreNotice;
		this.restoreNotice = "";
		if (manager.lastRestoreResult || !notice.startsWith(restoredAfterExitNotice)) return notice;
		return `Python kernel exited.${notice.slice(restoredAfterExitNotice.length)}`;
	}

	shutdown(options = { snapshot: true }): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;
		this.stopping = true;
		this.startupAbort.abort();
		this.shutdownPromise = this.disposeKernel(options);
		return this.shutdownPromise;
	}

	private async disposeKernel(options: { snapshot: boolean }): Promise<void> {
		try {
			let manager: ReplKernelManager;
			try {
				const pending = this.managerPromise;
				if (!pending) return;
				manager = await pending;
			} catch {
				return; // Failed startup already stopped its kernel.
			}
			if (options.snapshot && this.snapshotDir && manager.isDefunct) {
				throw new Error("Python kernel exited before the final snapshot could be saved");
			}
			await manager.shutdown({ snapshot: options.snapshot, drainHostRequests: true });
		} finally {
			this.unregisterCleanup();
		}
	}
}

function sessionArtifactDir(ctx: ExtensionContext, locations: ResolvedLocations): string | undefined {
	const sessionId = ctx.sessionManager.getSessionId();
	// Session headers are loaded from disk; reject path-like IDs before joining.
	return ctx.sessionManager.getSessionFile() && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)
		? join(locations.sessionArtifacts, sessionId)
		: undefined;
}

function digestExcerpt(value: string): string {
	const text = value.trim().replace(/\s+/g, " ");
	return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}

// Read the JSON already written atomically by rlm.harness, without booting a kernel.
async function readHarnessDigest(path: string, scope: "local" | "global"): Promise<string[]> {
	let data: string;
	try {
		data = await readFile(path, "utf8");
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return [];
		throw error;
	}
	let state: unknown;
	try {
		state = JSON.parse(data);
	} catch (error) {
		throw new Error(`Invalid ${scope} harness state JSON`, { cause: error });
	}
	if (!isRecord(state) || state.schema !== 1 || !isRecord(state.entries) || !Array.isArray(state.refinements)) {
		throw new Error(`Invalid ${scope} harness state`);
	}
	const lines: string[] = [];
	for (const kind of ["prompt", "memory", "skill", "subagent"]) {
		const records = state.entries[kind];
		if (!isRecord(records)) continue;
		const entries = Object.entries(records);
		const shown = entries
			.flatMap(([id, entry]) => {
				if (!isRecord(entry) || typeof entry.title !== "string" || typeof entry.content !== "string") return [];
				const updatedAt = typeof entry.updated_at === "string" ? Date.parse(entry.updated_at) : NaN;
				return [
					{
						id,
						title: entry.title,
						content: entry.content,
						updatedAt: Number.isFinite(updatedAt) ? updatedAt : -Infinity,
					},
				];
			})
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.slice(0, 6);
		if (entries.length > 0) lines.push(`${scope} ${kind}: ${shown.length} of ${entries.length} shown`);
		for (const { id, title, content } of shown) {
			lines.push(`- [${scope}:${id}] ${digestExcerpt(title)} — ${digestExcerpt(content)}`);
		}
	}
	const refinements = state.refinements
		.flatMap((event) => {
			if (!isRecord(event) || typeof event.trigger !== "string" || typeof event.outcome !== "string") return [];
			return [`- ${digestExcerpt(event.trigger)} — ${digestExcerpt(event.outcome)}`];
		})
		.slice(-5);
	if (state.refinements.length > 0) {
		lines.push(`${scope} refinements: ${refinements.length} of ${state.refinements.length} shown`, ...refinements);
	}
	return lines;
}

function readNotSavedNames(path: string): string[] {
	if (!existsSync(path)) return [];
	const manifest: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isRecord(manifest) || !Array.isArray(manifest.skipped))
		throw new Error(`Invalid kernel snapshot manifest: ${path}`);
	return manifest.skipped.map((entry) => {
		if (!isRecord(entry) || typeof entry.name !== "string")
			throw new Error(`Invalid kernel snapshot manifest: ${path}`);
		return entry.name;
	});
}

function resolveKernelBashShell(): string | undefined {
	if (process.platform !== "win32") return existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
	return ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"].find((path) =>
		existsSync(path),
	);
}

function imageBlocksFromAttachments(attachments: readonly KernelAttachment[] | undefined): ImageContent[] {
	return (attachments ?? [])
		.filter((attachment) => imageMimeTypes.has(attachment.mimeType))
		.map((attachment) => ({ type: "image", data: attachment.data, mimeType: attachment.mimeType }));
}

const TOOLS_LIST_CALL = /\btools\s*\.\s*list\s*\(/;
const MCP_TOOL_NAME = /\bmcp__[\w-]+/g;

function getPythonToolReach(code: unknown): "all" | readonly string[] {
	if (typeof code !== "string") return [];
	if (TOOLS_LIST_CALL.test(code)) return "all";
	return code.match(MCP_TOOL_NAME) ?? [];
}

function createIpythonToolDefinition(
	getProvisioner: (ctx: ExtensionContext) => IpythonKernelProvisioner,
	hostHandlers: HostRequestHandlers | undefined,
): ToolDefinition<typeof schema, IpythonDetails> {
	return {
		name: "ipython",
		label: "ipython",
		executionMode: "sequential",
		parameters: schema,
		reachesTools: (input) => getPythonToolReach(input.code),
		description:
			"Execute Python in a persistent REPL with top-level await and streamed output. Variables survive calls and are restored best-effort from saved sessions; the first result reports lost names. bash() runs shell commands. Use await rlm.tools.list() and await rlm.tools.call(name, args) to call registered tools. Project imports, tests and CLIs must use the project's own environment. Use rlm.mcp.list_tools and rlm.mcp.call_tool for configured MCP servers. " +
			(hostHandlers
				? "Use await rlm.spawn(prompt, name=...) to admit a child, list_subagents and collect to read results, delete_subagent to clean up, and find_models for model selectors. A child can use progress_note; a depth-0 daemon session can create_session to start an independent root. Use await agent_observe.list_agents() for the family roster and await agent_message.send(message, receiver_role=..., receiver_name=...) to send. Use await rlm_heartbeat.list() and rlm_heartbeat.create(instruction, interval=...) to manage recurring checks. Use await compact.status() for context usage and pending status, and await compact.run(instructions=None) to request compaction. If compact is missing, run kernel setup."
				: "Daemon host services such as subagents are unavailable."),
		execute: async (_id, params, signal, onUpdate, ctx) => {
			const provisioner = getProvisioner(ctx);
			const manager = await provisioner.ensure(signal);
			let streamed = "";
			let updateTimer: ReturnType<typeof setTimeout> | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;
			let finished = false;
			function emitOutputUpdate(): void {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const text = streamed.slice(-DEFAULT_MAX_OUTPUT_CHARS);
				onUpdate({ content: [{ type: "text", text }], details: { status: "ok", durationMs: 0 } });
			}
			function onStream(chunk: string): void {
				if (!onUpdate || finished) return;
				streamed += chunk;
				if (streamed.length >= 2 * DEFAULT_MAX_OUTPUT_CHARS) streamed = streamed.slice(-DEFAULT_MAX_OUTPUT_CHARS);
				updateDirty = true;
				const delay = OUTPUT_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
					emitOutputUpdate();
				} else {
					updateTimer ??= setTimeout(() => {
						updateTimer = undefined;
						emitOutputUpdate();
					}, delay);
				}
			}
			let result: ExecuteResult;
			try {
				result = await provisioner.runActiveCell(ctx, signal, (onExecutionStart) =>
					manager.execute(params.code, { signal, onStream, onExecutionStart }),
				);
			} catch (error) {
				const notice = [provisioner.takeRestoreNotice(manager), manager.takeSnapshotPreservationNotice()]
					.filter(Boolean)
					.join("\n");
				if (notice) throw new Error(`${errorMessage(error)}\n${notice}`, { cause: error });
				throw error;
			} finally {
				finished = true;
				clearTimeout(updateTimer);
				emitOutputUpdate();
			}
			const output = [
				provisioner.takeRestoreNotice(manager),
				manager.takeSnapshotPreservationNotice(),
				result.stdout,
				result.stderr,
				result.result,
				result.error?.traceback.join("\n"),
				result.backgroundOutput ? `[background output (unattributed)]\n${result.backgroundOutput}` : "",
			]
				.filter(Boolean)
				.join("\n");
			const content: (TextContent | ImageContent)[] = imageBlocksFromAttachments(result.attachments);
			if (output || content.length === 0) content.unshift({ type: "text", text: output });
			return {
				content,
				details: { status: result.status, durationMs: result.durationMs },
				isError: result.status !== "ok",
			};
		},
	};
}

function sessionPythonSkills(pi: ExtensionAPI): PythonSkillSpec[] {
	const skills: Array<{ name: string; baseDir: string; scope?: "user" | "project" | "temporary" }> = [];
	for (const command of pi.getCommands()) {
		if (command.source !== "skill" || !command.name.startsWith("skill:")) continue;
		const baseDir = command.sourceInfo.path ? dirname(command.sourceInfo.path) : command.sourceInfo.baseDir;
		if (!baseDir) continue;
		skills.push({ name: command.name.slice("skill:".length), baseDir, scope: command.sourceInfo.scope });
	}
	return detectPythonSkills(skills);
}

export interface IpythonExtensionOptions {
	readonly onShutdownSnapshotError?: (message: string) => void;
}

export default function ipython(
	pi: ExtensionAPI,
	hostHandlers?: HostRequestHandlers,
	options?: IpythonExtensionOptions,
): void {
	registerNetworkHooks(pi);
	let provisioner: IpythonKernelProvisioner | undefined;
	let stopped = false;
	function getProvisioner(ctx: ExtensionContext): IpythonKernelProvisioner {
		if (stopped) throw new Error("Python kernel is shutting down");
		provisioner ??= new IpythonKernelProvisioner(
			ctx,
			hostHandlers,
			() => sessionPythonSkills(pi),
			() => pi.getMcpServers(),
		);
		return provisioner;
	}
	pi.registerTool(createIpythonToolDefinition(getProvisioner, hostHandlers));
	if (hostHandlers) {
		// Keep the provider prefix stable until a successful compaction changes the context.
		let harnessDigest: Promise<{ digest: string; complete: boolean }> | undefined;
		async function loadHarnessDigest(ctx: ExtensionContext): Promise<{ digest: string; complete: boolean }> {
			const locations = resolveLocations();
			const sessionDir = sessionArtifactDir(ctx, locations);
			const results = await Promise.allSettled([
				readHarnessDigest(join(locations.harness, "harness_state.json"), "global"),
				sessionDir ? readHarnessDigest(join(sessionDir, "harness", "harness_state.json"), "local") : [],
			]);
			let complete = true;
			const lines = results.flatMap((result, index) => {
				if (result.status === "fulfilled") return result.value;
				const scope = index === 0 ? "global" : "local";
				complete = false;
				console.error(`Could not read ${scope} harness notes: ${errorMessage(result.reason)}`);
				return [`- ${scope} notes could not be read; they are missing here.`];
			});
			const digest =
				lines.length > 0 ? `[harness-digest]\n\n<harness_state>\n${lines.join("\n")}\n</harness_state>` : "";
			return { digest, complete };
		}
		pi.on("session_compact", () => {
			harnessDigest = undefined;
		});
		pi.on("context_with_system", async ({ messages }, ctx) => {
			harnessDigest ??= loadHarnessDigest(ctx);
			const pending = harnessDigest;
			let digest: string;
			try {
				const result = await pending;
				digest = result.digest;
				if (!result.complete && harnessDigest === pending) harnessDigest = undefined;
			} catch (error) {
				if (harnessDigest === pending) harnessDigest = undefined;
				throw error;
			}
			// Replace older model-visible copies without altering the saved branch or Pi's system history.
			const projected = messages.filter(
				(message) => message.role !== "custom" || message.customType !== harnessDigestType,
			);
			if (digest.length === 0 && projected.length === messages.length) return;
			if (digest.length > 0) {
				const firstConversationMessage = projected.findIndex((message) => message.role !== "system");
				projected.splice(firstConversationMessage === -1 ? projected.length : firstConversationMessage, 0, {
					role: "custom",
					customType: harnessDigestType,
					content: digest,
					display: false,
					timestamp: 0,
				});
			}
			return { messages: projected };
		});
	}
	pi.on("session_shutdown", async (event, ctx) => {
		stopped = true;
		try {
			await provisioner?.shutdown();
		} catch (error) {
			const message = `Final Python snapshot failed: ${errorMessage(error)}`;
			options?.onShutdownSnapshotError?.(message);
			if (event.reason === "quit" && ctx.hasUI) {
				// Signal shutdown disposes extensions before restoring the terminal. Never write during dispose.
				process.once("exit", () => {
					try {
						writeSync(2, `${message.replace(/[\r\n]+/g, " ")}\n`);
					} catch {
						// SIGHUP may have closed stderr; the exit diagnostic must not interrupt cleanup.
					}
				});
			}
			throw new Error(message, { cause: error });
		}
	});
}
