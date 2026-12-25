import { createHash, randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { ensureArchiveDirectory, writeArchiveFile } from "../../utils/archive-file.js";
import { IMAGE_MIME_TYPES } from "../../utils/mime.js";
import { resolveKernelBashShell } from "../../utils/shell.js";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.js";
import { withKernelBootPermit } from "../kernel/boot-gate.js";
import type { KernelBootstrapProgressHandler } from "../kernel/bootstrap.js";
import {
	type ExecuteResult,
	type HostRequestHandlers,
	isRecord,
	type KernelAttachment,
	KernelBusyAfterInterruptError,
	type KernelClient,
	type KernelDiffDisplay,
	type KernelSentAgentMessage,
	MAX_ARCHIVE_STREAM_CHARS,
	ReplKernelManager,
	type ScratchIndex,
} from "../kernel/index.js";
import {
	kernelNotice,
	manifestPathIn,
	PARTIAL_RESTORE_NOTICE,
	type RestoreResult,
	readSnapshotManifest,
	snapshotPathIn,
} from "../kernel/state-snapshot.js";
import { isCatalogOffline } from "../model-catalog-cache.js";
import { MONTY_ROUTING } from "../prompts/rlm.js";
import type { SessionManager } from "../session-manager.js";
import { IPYTHON_OUTPUT_DIRECTORY } from "../session-storage-paths.js";
import type { PythonSkillRuntimeInfo } from "../skills.js";
import type { CodemodeNestedCall } from "./codemode.js";
import { wrapToolDefinition } from "./tool-definition-wrapper.js";

const RLM_BOOTSTRAP_HEADER_CODE = `
import asyncio
import os as _prime_agent_os

_prime_agent_os.environ["NO_COLOR"] = "1"
`.trim();

const RLM_BOOTSTRAP_RUNTIME_CODE = `
try:
    import rlm as _prime_agent_rlm_module
    rlm = _prime_agent_rlm_module.rlm
    bash = _prime_agent_rlm_module.bash
    import rlm.mcp as mcp
except Exception as _prime_agent_rlm_error:
    _PRIME_AGENT_RLM_IMPORT_ERROR = str(_prime_agent_rlm_error)

    class _PrimeAgentMissingRlm:
        def _raise_missing(self):
            raise RuntimeError(
                "prime-agent-runtime is not installed in this kernel. "
                "Remove ~/.prime/agent/kernel-venv so prime-agent can rebuild it, or set "
                "PRIME_AGENT_KERNEL_PYTHON to a kernel environment with prime-agent-runtime installed. "
                f"Import error: {_PRIME_AGENT_RLM_IMPORT_ERROR}"
            )

        async def spawn(self, prompt, **kwargs):
            self._raise_missing()

        async def find_models(self, query="", limit=8):
            self._raise_missing()

        async def create_session(self, prompt, **kwargs):
            self._raise_missing()

        async def list_subagents(self):
            self._raise_missing()

        async def delete_subagent(self, target):
            self._raise_missing()

    rlm = _PrimeAgentMissingRlm()

    def bash(command):
        rlm._raise_missing()
`.trim();

/**
 * Line the runtime bootstrap prints (once, after the skill import loop) when
 * one or more pre-imported Python skills failed to import. The host scans the
 * bootstrap cell's stdout for this marker so unavailable skills reach the
 * model instead of failing only on first call.
 */
export const PYTHON_SKILL_IMPORT_ERROR_REPORT_MARKER = "__PRIME_AGENT_PYTHON_SKILL_IMPORT_ERRORS__";

/** Map of skill import name -> import error, parsed from a bootstrap cell's stdout. */
export type UnavailablePythonSkills = Record<string, string>;

/** Extract the unavailable-skill report a bootstrap cell printed, or undefined. */
export function parseUnavailablePythonSkills(stdout: string): UnavailablePythonSkills | undefined {
	const at = stdout.indexOf(PYTHON_SKILL_IMPORT_ERROR_REPORT_MARKER);
	if (at < 0) return undefined;
	const raw = stdout.slice(at + PYTHON_SKILL_IMPORT_ERROR_REPORT_MARKER.length).trim();
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const errors: UnavailablePythonSkills = {};
	for (const [name, error] of Object.entries(parsed)) {
		if (typeof error === "string" && error.length > 0) {
			errors[name] = error;
		}
	}
	return Object.keys(errors).length > 0 ? errors : undefined;
}

export function buildRlmBootstrapCode(pythonSkills: readonly PythonSkillRuntimeInfo[] = []): string {
	const baseCode = [RLM_BOOTSTRAP_HEADER_CODE, RLM_BOOTSTRAP_RUNTIME_CODE].join("\n\n");
	const importNames = [...new Set(pythonSkills.map((skill) => skill.importName))];
	if (importNames.length === 0) {
		return baseCode;
	}

	return `
${baseCode}

import importlib as _prime_agent_importlib
import inspect as _prime_agent_inspect
import sys as _prime_agent_sys
import types as _prime_agent_types

class _PrimeAgentCallableSkillModule(_prime_agent_types.ModuleType):
    async def __call__(self, *args, **kwargs):
        result = self.run(*args, **kwargs)
        if _prime_agent_inspect.isawaitable(result):
            return await result
        return result

class _PrimeAgentUnavailableSkill:
    def __init__(self, name, error):
        self.__name__ = name
        self._prime_agent_import_error = error
        self.__doc__ = f"Python skill {name} is unavailable: {error}"

    async def run(self, *args, **kwargs):
        raise RuntimeError(
            f"Python skill {self.__name__} is unavailable in this kernel. "
            f"Import error: {self._prime_agent_import_error}"
        )

    async def __call__(self, *args, **kwargs):
        return await self.run(*args, **kwargs)

    def __repr__(self):
        return f"<unavailable Python skill {self.__name__!r}: {self._prime_agent_import_error}>"

def _prime_agent_wrap_skill_module(module):
    run = getattr(module, "run", None)
    if not callable(run):
        return module
    if isinstance(module, _PrimeAgentCallableSkillModule):
        return module
    wrapped = _PrimeAgentCallableSkillModule(module.__name__)
    wrapped.__dict__.update(module.__dict__)
    try:
        wrapped.__signature__ = _prime_agent_inspect.signature(run)
    except Exception:
        pass
    doc = getattr(run, "__doc__", None)
    if doc:
        wrapped.__doc__ = doc
    _prime_agent_sys.modules[module.__name__] = wrapped
    return wrapped

_PRIME_AGENT_SKILL_IMPORT_ERRORS = {}

for _prime_agent_skill_name in ${JSON.stringify(importNames)}:
    try:
        globals()[_prime_agent_skill_name] = _prime_agent_wrap_skill_module(
            _prime_agent_importlib.import_module(_prime_agent_skill_name)
        )
    except Exception as _prime_agent_skill_error:
        # An exception with an empty message would otherwise be dropped by the
        # host-side parser; fall back to the exception type name.
        _prime_agent_skill_error_text = (
            str(_prime_agent_skill_error) or type(_prime_agent_skill_error).__name__
        )
        _PRIME_AGENT_SKILL_IMPORT_ERRORS[_prime_agent_skill_name] = _prime_agent_skill_error_text
        globals()[_prime_agent_skill_name] = _PrimeAgentUnavailableSkill(
            _prime_agent_skill_name,
            _prime_agent_skill_error_text,
        )

if _PRIME_AGENT_SKILL_IMPORT_ERRORS:
    import json as _prime_agent_json
    print(
        "${PYTHON_SKILL_IMPORT_ERROR_REPORT_MARKER}"
        + _prime_agent_json.dumps(_PRIME_AGENT_SKILL_IMPORT_ERRORS)
    )
`.trim();
}

const ipythonSchema = Type.Object({
	code: Type.String({
		description:
			"Python code to execute in the persistent Python REPL. Use the target project's own environment for project imports, tests, scripts, CLIs, and dependency checks instead of direct kernel imports.",
	}),
});

const IPYTHON_ABORT_RESULT_GRACE_MS = 5000;
const BUSY_KERNEL_WAIT_CHOICE = "Wait and preserve state";
const BUSY_KERNEL_KILL_CHOICE = "Kill kernel and restart";
const BUSY_KERNEL_PROMPT = [
	"Interrupted Python cell is still running",
	"Ctrl+C sent an interrupt, but the previous cell has not stopped yet. A new command cannot start until it finishes.",
	"Waiting preserves the current kernel state. Killing restarts the kernel and loses in-memory variables, imports, and running tasks.",
].join("\n");
const KERNEL_RESTART_NOTICE = [
	"<ipython_kernel_reset>",
	"The Python kernel was restarted after a previous interrupted cell kept running. Variables, imports, async tasks, and open resources from before the restart are no longer available; recreate them before using them.",
	"</ipython_kernel_reset>",
].join("\n");

function createAbortError(): Error {
	return new Error("Python execution aborted");
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, onAbort?: () => void): Promise<T> {
	if (!signal) {
		return promise;
	}
	if (signal.aborted) {
		onAbort?.();
		return Promise.reject(createAbortError());
	}
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const cleanup = () => signal.removeEventListener("abort", abort);
		const abort = () => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			onAbort?.();
			reject(createAbortError());
		};
		signal.addEventListener("abort", abort, { once: true });
		promise.then(
			(value) => {
				if (settled) {
					return;
				}
				settled = true;
				cleanup();
				resolve(value);
			},
			(error: unknown) => {
				if (settled) {
					return;
				}
				settled = true;
				cleanup();
				reject(error);
			},
		);
	});
}

function createLinkedAbortSignal(sources: readonly (AbortSignal | undefined)[]): {
	signal: AbortSignal;
	cleanup: () => void;
} {
	const controller = new AbortController();
	const cleanups: Array<() => void> = [];
	const abort = () => controller.abort();
	for (const source of sources) {
		if (!source) {
			continue;
		}
		if (source.aborted) {
			controller.abort();
			continue;
		}
		const listener = () => abort();
		source.addEventListener("abort", listener, { once: true });
		cleanups.push(() => source.removeEventListener("abort", listener));
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			for (const cleanup of cleanups) {
				cleanup();
			}
		},
	};
}

function setWorkingMessage(ctx: ExtensionContext | undefined, message?: string): void {
	try {
		ctx?.ui.setWorkingMessage(message);
	} catch {
		// Stale UI context; cosmetic only.
	}
}

export type IpythonToolInput = Static<typeof ipythonSchema>;

export interface IpythonToolDetails {
	calls?: CodemodeNestedCall[];
	durationMs?: number;
	status?: "ok" | "error" | "aborted" | "starting";
	errorEname?: string;
	stdout?: string;
	stderr?: string;
	result?: string;
	/** Output that arrived without this cell's id (threads, other cells' leftovers), shown separately from stdout. */
	backgroundOutput?: string;
	/** Diffs streamed from file edits, rendered by the cell view. */
	diffs?: KernelDiffDisplay[];
	/** Media attachments loaded into context (e.g. by the attach-image skill). */
	attachments?: KernelAttachment[];
	/** Agent messages sent from this cell. */
	sentAgentMessages?: KernelSentAgentMessage[];
	/** The text is already a stable archive preview; do not archive it again. */
	outputSpilled?: true;
	fullOutputPath?: string;
	/** Digest of full cell text with volatile bash fields removed. */
	outputKey?: string;
	/** True when this result came after killing and restarting a busy kernel. */
	kernelRestarted?: boolean;
	error?: {
		ename: string;
		evalue: string;
		traceback: string[];
	};
}

interface OutputSpill {
	readonly directory: string;
	readonly maxChars: number;
	readonly session: Pick<SessionManager, "getEntries" | "appendCustomEntryWithRollback">;
	readonly redact: (text: string) => string;
}

export interface IpythonToolOptions {
	/** Python override. Must have prime-agent-runtime installed. */
	python?: string;
	env?: Record<string, string>;
	/** Command prefix prepended to every bash() command. */
	commandPrefix?: string;
	/** Shell used by bash(). */
	shellPath?: string;
	sessionId?: string;
	/** Typed host request handlers for the kernel↔host bridge (rlm.run, goal.*, …). */
	hostHandlers?: HostRequestHandlers;
	pythonSkills?: readonly PythonSkillRuntimeInfo[];
	/** Per-session artifact dir where the kernel namespace snapshot is stored. Omit to disable snapshots. */
	snapshotDir?: string;
	kernelIdleShutdownMinutes?: number | "off";
	/** Resolves before this kernel starts — e.g. the previous provisioner's dispose, so a
	 * /reload's old-kernel snapshot flush can't race the new kernel's restore. */
	readyGate?: Promise<unknown>;
	/**
	 * Fires after attempting to restore a previous snapshot, once the kernel is usable.
	 * A whole restore failure passes undefined so an older success notice can be cleared.
	 */
	onRestore?: (result: RestoreResult | undefined) => void;
	/**
	 * Fires once per kernel start when installed Python skills failed to import
	 * into the kernel (skill import name -> import error), so the session can tell
	 * the model before it wastes turns calling them.
	 */
	onUnavailableSkills?: (errors: UnavailablePythonSkills) => void;
	/** Fires when the kernel's last live background bash() handle settles, so owed continuations can resume. */
	onBackgroundWorkSettled?: () => void;
	onLateSentAgentMessage?: (toolCallId: string, message: KernelSentAgentMessage) => void;
	/** Archive large completed tool text for the current session when the trial is enabled. */
	outputSpill?: () => OutputSpill | undefined;
	/**
	 * Shared provisioner owning the kernel lifecycle.
	 * When provided, kernel start options are ignored; per-call hooks still apply.
	 */
	provisioner?: IpythonKernelProvisioner;
}

/**
 * Owns the lazy create+start+runtime-bootstrap of one session's Python kernel.
 *
 * Concurrent ensure() calls await the same in-flight startup, a failed startup
 * clears the memo so the next call retries fresh, and progress listeners can
 * attach mid-flight (a tool call racing a background prewarm()).
 */
export class IpythonKernelProvisioner {
	private managerPromise?: Promise<KernelClient>;
	private disposePromise?: Promise<void>;
	/** One per startup. Not requested while only an offline prewarm waits, which then must not set up Python. */
	private startupIntent = { requested: false };
	private startedManager?: KernelClient;
	private readonly startupListeners = new Set<KernelBootstrapProgressHandler>();
	private lastStartupMessage?: string;
	private _lastRestore?: RestoreResult;
	private readonly disposeController = new AbortController();
	/** Snapshot policy of the dispose that aborted a startup, honored by startKernel's failure teardown. */
	private disposeSnapshot = true;

	constructor(
		private readonly cwd: string,
		private readonly options?: Omit<IpythonToolOptions, "provisioner">,
	) {}

	/** The kernel manager, once a startup has completed successfully. */
	get manager(): KernelClient | undefined {
		return this.startedManager;
	}

	/** Result of reviving a prior session's namespace on the last kernel start, if any. */
	get lastRestore(): RestoreResult | undefined {
		return this._lastRestore;
	}

	/**
	 * Start the kernel in the background. Failures are swallowed here and surface on the next ensure().
	 * Offline, it starts only when that needs no uv setup (peterkc/prime-agent#338).
	 */
	prewarm(): void {
		void this.ensure(undefined, undefined, isCatalogOffline()).catch(() => {});
	}

	/** Whether a kernel has finished starting and is currently running. */
	get hasRunningKernel(): boolean {
		return this.startedManager?.isRunning ?? false;
	}

	/** Remove live variables above the snapshot's per-variable size limit. */
	async pruneOversizedVariables(): Promise<string[] | null> {
		const m = this.startedManager ?? (await this.managerPromise?.catch(() => undefined));
		const result = await m?.pruneOversizedVariables();
		return result ? (result.pruned ?? []) : null;
	}

	/** Live user-defined names in the kernel namespace, or null if listing failed / no kernel. */
	async listNamespaceNames(signal?: AbortSignal): Promise<string[] | null> {
		const m = this.startedManager ?? (await this.managerPromise?.catch(() => undefined));
		return (await m?.listNamespaceNames(signal)) ?? null;
	}

	async readScratchIndex(signal?: AbortSignal): Promise<ScratchIndex | null> {
		const m = this.startedManager ?? (await this.managerPromise?.catch(() => undefined));
		return (await m?.readScratchIndex(signal)) ?? null;
	}

	/** Dispose the kernel owned by this provisioner, including one still starting up. */
	dispose(options?: { snapshot?: boolean }): Promise<void> {
		this.disposePromise ??= this.disposeOnce(options?.snapshot ?? true);
		return this.disposePromise;
	}

	private async disposeOnce(snapshot: boolean): Promise<void> {
		this.disposeSnapshot = snapshot;
		// Drops a still-queued boot out of the semaphore and short-circuits an
		// in-flight startKernel before it spawns, so a disposed session's boot
		// doesn't waste a slot during a fan-out.
		this.disposeController.abort();
		const pending = this.managerPromise;
		this.managerPromise = undefined;
		this.startedManager = undefined;
		// Startup can abort before the previous kernel's final save finishes.
		// Keep that shutdown in the chain even if this kernel never starts.
		if (this.options?.readyGate) {
			await this.options.readyGate.catch(() => undefined);
		}
		if (!pending) return;
		try {
			const m = await pending;
			await m.shutdown({ snapshot: this.disposeSnapshot, drainHostRequests: true });
		} catch {
			// a failed startup already cleaned up after itself
		}
	}

	async kill(): Promise<void> {
		const pending = this.managerPromise;
		this.managerPromise = undefined;
		this.startedManager = undefined;
		if (!pending) return;
		try {
			const m = await pending;
			await m.kill();
		} catch {
			// a failed startup already cleaned up after itself
		}
	}

	ensure(
		onProgress?: KernelBootstrapProgressHandler,
		signal?: AbortSignal,
		onlyIfReady = false,
	): Promise<KernelClient> {
		if (signal?.aborted) {
			return Promise.reject(createAbortError());
		}
		// Only a terminally dead kernel drops the memo; a repairing manager (idle/starting) recovers itself.
		if (this.startedManager?.isDefunct) {
			this.managerPromise = undefined;
			this.startedManager = undefined;
		}
		let cleanupProgressListener: (() => void) | undefined;
		if (onProgress && !this.startedManager) {
			this.startupListeners.add(onProgress);
			cleanupProgressListener = () => {
				this.startupListeners.delete(onProgress);
				signal?.removeEventListener("abort", cleanupProgressListener!);
			};
			signal?.addEventListener("abort", cleanupProgressListener, { once: true });
			// Joining an in-flight startup: replay the current stage.
			if (this.managerPromise && this.lastStartupMessage) {
				onProgress(this.lastStartupMessage);
			}
		}
		if (!this.managerPromise) this.startupIntent = { requested: false };
		this.startupIntent.requested ||= !onlyIfReady;
		if (!this.managerPromise) {
			const startup = this.startKernel(this.startupIntent, signal);
			this.managerPromise = startup;
			startup.then(
				(m) => {
					if (this.managerPromise === startup) {
						this.startedManager = m;
						this.settleStartup();
					}
				},
				() => {
					// Clear the memo so the next ensure() retries instead of
					// rethrowing a cached rejection forever.
					if (this.managerPromise === startup) {
						this.managerPromise = undefined;
						this.settleStartup();
					}
				},
			);
		}
		return raceWithAbort(this.managerPromise, signal).finally(() => {
			cleanupProgressListener?.();
		});
	}

	private settleStartup(): void {
		this.startupListeners.clear();
		this.lastStartupMessage = undefined;
	}

	private emitStartupProgress(message: string): void {
		this.lastStartupMessage = message;
		for (const listener of [...this.startupListeners]) {
			listener(message);
		}
	}

	private async startKernel(intent: { requested: boolean }, signal?: AbortSignal): Promise<KernelClient> {
		const startupAbort = createLinkedAbortSignal([this.disposeController.signal, signal]);
		const startupSignal = startupAbort.signal;
		// Wait for a previous provisioner (e.g. on /reload) to finish disposing — and
		// flushing its final snapshot — before we read that snapshot back, so the two
		// kernels can't race over the same on-disk file. Guarded so the common
		// no-gate path stays synchronous (callers rely on prompt startup progress).
		try {
			if (this.options?.readyGate) {
				await raceWithAbort(
					this.options.readyGate.catch(() => {}),
					startupSignal,
				);
			}
			const snapshotDir = this.options?.snapshotDir;
			// Always inject an absolute trusted shell (undefined only on win32
			// without bash, where the runtime's teaching error fires instead).
			const shellPath = resolveKernelBashShell(this.options?.shellPath);
			const commandPrefix = this.options?.commandPrefix;
			const bootstrapCode = buildRlmBootstrapCode(this.options?.pythonSkills);
			const m = new ReplKernelManager({
				python: this.options?.python,
				cwd: this.cwd,
				// bash() reads these to pick its shell and command prefix.
				env: {
					...this.options?.env,
					...(shellPath ? { PRIME_AGENT_BASH_SHELL: shellPath } : {}),
					...(commandPrefix ? { PRIME_AGENT_BASH_COMMAND_PREFIX: commandPrefix } : {}),
				},
				sessionId: this.options?.sessionId,
				hostHandlers: this.options?.hostHandlers,
				onBackgroundWorkSettled: this.options?.onBackgroundWorkSettled,
				pythonSkills: this.options?.pythonSkills,
				noSetup: () => {
					if (intent.requested) return false;
					// Drop the memo in the same tick, so no later ensure() joins this refused startup.
					// A replaced startup must leave its successor's memo alone.
					if (this.startupIntent === intent) this.managerPromise = undefined;
					return true;
				},
				// Only persistent sessions (which have an artifact dir) get a revivable snapshot.
				snapshot: snapshotDir
					? { path: snapshotPathIn(snapshotDir), manifestPath: manifestPathIn(snapshotDir) }
					: undefined,
				kernelIdleShutdownMinutes: this.options?.kernelIdleShutdownMinutes,
				onIdleRestore: snapshotDir
					? (result, idleSaveCrashed, reason) => {
							this._lastRestore = result ?? undefined;
							return formatSnapshotRestoreNotice(snapshotDir, result, reason, idleSaveCrashed);
						}
					: undefined,
				onRestoreFailure: snapshotDir
					? (reason) => {
							this._lastRestore = undefined;
							return formatSnapshotRestoreNotice(snapshotDir, null, reason);
						}
					: undefined,
				stderrLogPath: snapshotDir ? join(snapshotDir, "kernel-stderr.log") : undefined,
				bootstrapCode,
			});
			let snapshotExisted = false;
			try {
				// Emitted synchronously (before the permit await) so a listener attaching
				// mid-flight can replay the current stage.
				this.emitStartupProgress("Starting Python kernel...");
				// Only the process spawn + port resolve contends for OS resources under a
				// fan-out, and it is bounded by start()'s own timeouts — so the permit
				// covers only start(). Restore/bootstrap run per-kernel afterwards and are
				// unbounded execute()s; holding the global permit across them could pin it
				// forever on a wedged bootstrap and starve every other session's boot.
				await withKernelBootPermit(() => {
					// Disposed while queued for the permit — don't spawn a kernel nobody wants.
					if (startupSignal.aborted) throw new Error("Kernel provisioner disposed before start");
					return m.start({
						onBootstrapProgress: (message) => this.emitStartupProgress(message),
						signal: startupSignal,
					});
				}, startupSignal);
				// Revive a prior session's namespace before the bootstrap, so the bootstrap
				// then overwrites live handles (rlm, skills) on top of anything restored.
				if (snapshotDir) {
					snapshotExisted = existsSync(snapshotPathIn(snapshotDir));
					this.emitStartupProgress("Restoring Python state...");
					await raceWithAbort(m.restoreState(), startupSignal);
				}
				this.emitStartupProgress("Preparing Python runtime...");
				const bootstrap = await m.execute(bootstrapCode, { signal: startupSignal, internal: true });
				if (bootstrap.status !== "ok") {
					const details = [bootstrap.stderr, bootstrap.error?.traceback.join("\n")].filter(Boolean).join("\n");
					throw new Error(`Failed to initialize rlm runtime in the Python kernel:\n${details}`);
				}
				if (snapshotExisted) {
					m.markRestoredNamespaceFresh();
				}
				// Broken skills stay importable-looking placeholders; report them so the
				// model learns before its first call, not from the placeholder's error.
				const unavailableSkills = parseUnavailablePythonSkills(bootstrap.stdout);
				if (unavailableSkills) {
					this.options?.onUnavailableSkills?.(unavailableSkills);
				}
			} catch (error) {
				// Never leak the kernel process if startup fails after spawn — and never
				// surface the failure before the teardown (final snapshot flush included)
				// finished, or a replacement provisioner gated on this dispose could
				// race the still-flushing kernel over the same snapshot files.
				await m.shutdown({ snapshot: this.disposeSnapshot, drainHostRequests: true }).catch(() => undefined);
				throw error;
			}
			// Only tell the model what was revived once the kernel is actually usable —
			// a notice claiming restored state must never outlive a failed bootstrap.
			const result = m.lastRestoreResult;
			if (snapshotDir) m.completeRestore(result ?? null);
			if (snapshotDir && snapshotExisted) {
				this._lastRestore = result;
				this.options?.onRestore?.(result);
			}
			return m;
		} finally {
			startupAbort.cleanup();
		}
	}
}

async function chooseBusyKernelAction(
	ctx: ExtensionContext | undefined,
	signal: AbortSignal | undefined,
): Promise<"wait" | "kill" | "cancel"> {
	if (!ctx?.hasUI) {
		return "cancel";
	}
	const choice = await ctx.ui.select(BUSY_KERNEL_PROMPT, [BUSY_KERNEL_WAIT_CHOICE, BUSY_KERNEL_KILL_CHOICE], {
		signal,
	});
	if (choice === BUSY_KERNEL_WAIT_CHOICE) {
		return "wait";
	}
	if (choice === BUSY_KERNEL_KILL_CHOICE) {
		return "kill";
	}
	return "cancel";
}

async function executeWithBusyKernelChoice(
	provisioner: IpythonKernelProvisioner,
	reportStartupProgress: KernelBootstrapProgressHandler,
	toolCallId: string,
	code: string,
	signal: AbortSignal | undefined,
	onStream: (chunk: string, name: "stdout" | "stderr") => void,
	onWorkingMessage: (message?: string) => void,
	onLateSentAgentMessage: ((toolCallId: string, message: KernelSentAgentMessage) => void) | undefined,
	ctx: ExtensionContext | undefined,
	captureFullOutput: true | undefined,
): Promise<{ result: ExecuteResult; kernelRestarted: boolean }> {
	let kernelRestarted = false;
	while (true) {
		const m = await provisioner.ensure(reportStartupProgress, signal);
		try {
			return {
				result: await m.execute(code, {
					toolCallId,
					signal,
					onStream,
					...(captureFullOutput ? { captureFullOutput } : {}),
					onLateSentAgentMessage: onLateSentAgentMessage
						? (message) => onLateSentAgentMessage(toolCallId, message)
						: undefined,
				}),
				kernelRestarted,
			};
		} catch (error) {
			if (!(error instanceof KernelBusyAfterInterruptError) || signal?.aborted) {
				throw error;
			}
			const action = await chooseBusyKernelAction(ctx, signal);
			if (action === "wait") {
				onWorkingMessage("Waiting for Python kernel...");
				continue;
			}
			if (action === "kill") {
				onWorkingMessage("Restarting Python kernel...");
				await provisioner.kill();
				kernelRestarted = true;
				continue;
			}
			throw error;
		}
	}
}

function formatSnapshotRestoreNotice(
	snapshotDir: string,
	result: RestoreResult | null,
	reason?: string,
	idleSaveCrashed?: boolean,
): string | undefined {
	const missingPayload = !result && !existsSync(snapshotPathIn(snapshotDir));
	if (missingPayload && idleSaveCrashed === undefined) return undefined;
	const lost = new Set(result?.failed.map(({ name }) => name));
	let diagnostics = "";
	try {
		const manifest = readSnapshotManifest(snapshotDir);
		if (!result && manifest.savedNames) {
			for (const name of manifest.savedNames) lost.add(name);
		}
		for (const { name } of manifest.skipped) lost.add(name);
	} catch {
		diagnostics = " The snapshot manifest could not be read; some lost names may not be listed.";
	}
	for (const name of result?.restored ?? []) lost.delete(name);
	const outcome = result
		? `Saved values were restored for ${result.restored.length} names.`
		: missingPayload
			? "No Python snapshot was available; its values are gone."
			: "The saved state could not be restored. The previous snapshot was kept. After a new Python cell, the next save keeps the old files as kernel-state.unrestored-<id>.dill and kernel-state.unrestored-<id>.json in the session artifacts. Re-create any variables, imports, or loaded data you need.";
	const failureReason = reason ? ` Reason: ${reason.replace(/[\p{Cc}\u2028\u2029]/gu, " ").slice(0, 300)}` : "";
	const restart =
		idleSaveCrashed === undefined
			? "Your Python kernel is starting fresh."
			: idleSaveCrashed
				? "Your Python kernel stopped unexpectedly while idle. Changes since the last save may be lost."
				: "Your Python kernel restarted in this session after being idle.";
	const reset =
		idleSaveCrashed === undefined
			? ""
			: " Process state was reset: the working directory (cwd), os.environ, sys.path, and module configuration.";
	const preservation = result?.failed.length ? ` ${PARTIAL_RESTORE_NOTICE}` : "";
	return kernelNotice(
		"[python-state-restored]",
		`${restart} ${outcome}${preservation}${failureReason}${reset}${diagnostics}`,
		"These could not be restored and must be recreated if needed",
		[...lost],
	);
}

/** Turn kernel image attachments into `ImageContent` blocks; non-image types are dropped. */
export function imageBlocksFromAttachments(attachments: readonly KernelAttachment[] | undefined): ImageContent[] {
	if (!attachments) return [];
	return attachments
		.filter((a) => IMAGE_MIME_TYPES.has(a.mimeType))
		.map((a) => ({ type: "image", data: a.data, mimeType: a.mimeType }));
}

const PROJECT_ENVIRONMENT_GUIDELINE =
	"Run project imports, tests, scripts, CLIs, and dependency checks through the target project's own environment, not by importing the project into the kernel.";

export const IPYTHON_WITH_MONTY_GUIDELINES = [
	MONTY_ROUTING,
	"In ipython, call native tools with await rlm.tools.call(name, args) and list them with await rlm.tools.list(). Call excluded tools directly and use mcp for ACP MCP wrappers.",
	PROJECT_ENVIRONMENT_GUIDELINE,
];

function formatCellText(
	result: ExecuteResult,
	kernelRestarted: boolean,
	notice: string | undefined,
	streams: Pick<ExecuteResult, "stdout" | "stderr" | "result"> = result,
): string {
	let text = streams.stdout;
	if (streams.stderr) text += (text ? "\n" : "") + streams.stderr;
	if (streams.result) text += (text ? "\n" : "") + streams.result;
	if (result.status === "error" && result.error) {
		text += (text ? "\n" : "") + result.error.traceback.join("\n");
	}
	if (result.backgroundOutput) {
		text += `${text ? "\n" : ""}[background output (unattributed)]\n${result.backgroundOutput}`;
	}
	if (result.status === "aborted") {
		text += `${text ? "\n" : ""}Cell interrupted; any tool calls it made are not undone.`;
	}
	if (kernelRestarted) text = text ? `${KERNEL_RESTART_NOTICE}\n\n${text}` : KERNEL_RESTART_NOTICE;
	if (notice) text = text ? `${notice}\n\n${text}` : notice;
	return text;
}

// formatCellText includes Python reprs. Match only the volatile fields of the
// BashResult and BashHandle reprs from prime-agent-runtime/src/rlm/bash.py.
export function withoutIpythonVolatileBashFields(text: string): string {
	return text
		.replace(
			/^(BashResult\(exit_code=-?\d+, output=(?:'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*")), duration=\d+(?:\.\d+)?(?:e[+-]?\d+)?\)$/gm,
			"$1)",
		)
		.replace(
			/^<BashHandle pid=\d+ ((?:running|exit_code=-?\d+) command=(?:'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"))>$/gm,
			"<BashHandle $1>",
		);
}

function previewSlices(
	text: string,
	cap: number,
	force: boolean,
): { chars: number; head: string; tail: string } | undefined {
	if (text.length <= cap && !force) return undefined;
	const headChars = Math.ceil(cap * 0.75);
	let chars = 0;
	let headEnd = 0;
	for (const point of text) {
		if (++chars <= headChars) headEnd += point.length;
	}
	if (chars <= cap) return force ? { chars, head: text, tail: "" } : undefined;
	let tailStart = text.length;
	for (let i = headChars; i < cap; i++) {
		tailStart -= (text.codePointAt(tailStart - 2) ?? 0) > 0xffff ? 2 : 1;
	}
	return { chars, head: text.slice(0, headEnd), tail: text.slice(tailStart) };
}

function recordSpillError(spill: OutputSpill, id: string, error: unknown): void {
	try {
		const message = error instanceof Error ? error.message : String(error);
		spill.session.appendCustomEntryWithRollback("ipython-output-error", { id, message: spill.redact(message) });
	} catch {
		// A session log failure must not replace the legacy cell result.
	}
}

function recordReread(spill: OutputSpill, id: string, code: string): void {
	try {
		const paths = new Set<string>();
		for (const entry of spill.session.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== "ipython-output-spill") continue;
			const path = isRecord(entry.data) ? entry.data.path : undefined;
			if (
				typeof path === "string" &&
				path &&
				(code.includes(path) || code.includes(JSON.stringify(path).slice(1, -1)))
			) {
				paths.add(path);
			}
		}
		if (paths.size > 0)
			spill.session.appendCustomEntryWithRollback("ipython-output-reread", { id, paths: [...paths] });
	} catch (error) {
		recordSpillError(spill, id, error);
	}
}

function ipythonOutputLocation(path: string): string {
	return `: ${JSON.stringify(path)}. Read it with open(path, encoding="utf-8", newline="") in a Python cell.]`;
}

export function withoutIpythonOutputPath(text: string, path: string): string {
	return text.replace(`${ipythonOutputLocation(path)}\n`, "]\n");
}

function spillCellText(
	spill: OutputSpill,
	id: string,
	text: string,
	result: ExecuteResult,
	kernelRestarted: boolean,
	notice: string | undefined,
): { text: string; fullOutputPath: string; outputKey: string } | undefined {
	let writtenPath: string | undefined;
	try {
		const source = result.fullOutput?.();
		if (!source && text.length <= spill.maxChars) return undefined;
		const full = spill.redact(source ? formatCellText(result, kernelRestarted, notice, source) : text);
		const excerpt = previewSlices(full, spill.maxChars, source !== undefined);
		if (!excerpt) return undefined;
		const { chars, head, tail } = excerpt;
		const dir = resolve(spill.directory, IPYTHON_OUTPUT_DIRECTORY);
		const label = "Python output archive";
		ensureArchiveDirectory(dirname(spill.directory), label);
		ensureArchiveDirectory(spill.directory, label);
		ensureArchiveDirectory(dir, label);
		const name = randomUUID();
		const path = join(dir, `${name}.txt`);
		const cut = source?.cutStreams.length ? source.cutStreams.join(", ") : undefined;
		const archiveText = cut ? `${full}\n[Archive cut at ${MAX_ARCHIVE_STREAM_CHARS} chars per stream: ${cut}]` : full;
		const heading = cut
			? `Python output archive (${chars} chars, cut: ${cut})`
			: `Full Python output (${chars} chars)`;
		const preview = `${head}\n[${heading}${ipythonOutputLocation(path)}\n${tail}`;
		writeArchiveFile(path, join(dir, `.${name}.tmp`), archiveText);
		writtenPath = path;
		spill.session.appendCustomEntryWithRollback("ipython-output-spill", { id, chars, path });
		const outputKey = createHash("sha256").update(withoutIpythonVolatileBashFields(full)).digest("hex");
		return { text: preview, fullOutputPath: path, outputKey };
	} catch (error) {
		if (writtenPath !== undefined) {
			try {
				unlinkSync(writtenPath);
			} catch {
				// Keep the original spill error if cleanup also fails.
			}
		}
		recordSpillError(spill, id, error);
		return undefined;
	}
}

export function createIpythonToolDefinition(
	cwd: string,
	options?: IpythonToolOptions,
): ToolDefinition<typeof ipythonSchema, IpythonToolDetails> {
	const provisioner = options?.provisioner ?? new IpythonKernelProvisioner(cwd, options);

	return {
		name: "ipython",
		label: "ipython",
		description:
			"Execute Python code in a persistent Python REPL. Top-level `await` is supported. Variables, imports, and loaded data persist across calls, and are revived on a best-effort basis when a session is resumed (objects that cannot be serialized are dropped and reported). Run shell commands with `bash('cmd')` / `await bash('cmd')`. Project imports, tests, scripts, CLIs, and dependency checks should run through the target project's own environment.",
		promptSnippet: "ipython - persistent Python REPL for code, state, and bash() orchestration",
		promptGuidelines: [
			"Use ipython for files, shell commands, Python skills, MCP servers, data analysis, long-running work, and state that must last across calls.",
			"Orchestrate tools and resources reachable through Python in ipython when the work also needs files, packages or kept Python state.",
			"When the work also needs files, packages or kept Python state, call native tools with await rlm.tools.call(name, args); list them with await rlm.tools.list(). For chains of tool calls whose results you only filter, prefer codemode when it is active. Call excluded tools directly. Use mcp for ACP MCP wrappers.",
			PROJECT_ENVIRONMENT_GUIDELINE,
		],
		// The kernel is single-threaded — pi must not run two ipython calls in parallel within a batch.
		executionMode: "sequential",
		// Give the kernel time to return its interrupted cell, including nested call records.
		abortResultGraceMs: IPYTHON_ABORT_RESULT_GRACE_MS,
		parameters: ipythonSchema,
		execute: async (toolCallId, params, signal, onUpdate, ctx) => {
			let abortDeadline = Infinity;
			const onAbort = () => {
				abortDeadline = Date.now() + IPYTHON_ABORT_RESULT_GRACE_MS;
			};
			if (signal?.aborted) abortDeadline = Date.now();
			else signal?.addEventListener("abort", onAbort, { once: true });
			// Do not consume a notice into a result the agent loop will no longer accept.
			const takeNotice = () =>
				Date.now() < abortDeadline ? provisioner.manager?.takeIdleRestoreNotice() : undefined;
			let hasWorkingMessage = false;
			const setToolWorkingMessage = (message?: string) => {
				setWorkingMessage(ctx, message);
				hasWorkingMessage = message !== undefined;
			};
			const reportStartupProgress: KernelBootstrapProgressHandler = (message) => {
				setToolWorkingMessage(message);
				onUpdate?.({
					content: [{ type: "text", text: message }],
					details: { status: "starting" },
				});
			};

			try {
				const spill = options?.outputSpill?.();
				if (spill) recordReread(spill, toolCallId, params.code);
				const { result: r, kernelRestarted } = await executeWithBusyKernelChoice(
					provisioner,
					reportStartupProgress,
					toolCallId,
					params.code,
					signal,
					(chunk) => {
						onUpdate?.({
							content: [{ type: "text", text: chunk }],
							details: { status: "ok" },
						});
					},
					setToolWorkingMessage,
					options?.onLateSentAgentMessage,
					ctx,
					spill ? true : undefined,
				);

				const notice = takeNotice();
				const text = formatCellText(r, kernelRestarted, notice);
				const preview = spill ? spillCellText(spill, toolCallId, text, r, kernelRestarted, notice) : undefined;
				const imageBlocks = imageBlocksFromAttachments(r.attachments);
				const content: (TextContent | ImageContent)[] = [
					{ type: "text", text: preview?.text ?? text },
					...imageBlocks,
				];

				return {
					content,
					details: {
						calls: r.calls ?? [],
						durationMs: r.durationMs,
						status: r.status,
						errorEname: r.error?.ename,
						...(preview
							? {
									outputSpilled: true as const,
									fullOutputPath: preview.fullOutputPath,
									outputKey: preview.outputKey,
								}
							: {}),
						stdout: r.stdout,
						stderr: r.stderr,
						result: r.result,
						backgroundOutput: r.backgroundOutput,
						diffs: r.diffs,
						attachments: r.attachments,
						sentAgentMessages: r.sentAgentMessages,
						kernelRestarted,
						error: r.error,
					},
					isError: r.status === "error" || r.status === "aborted",
					...(r.terminate ? { terminate: true } : {}),
				};
			} catch (error) {
				const notice = takeNotice();
				if (!notice) throw error;
				const message = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text", text: `${notice}\n\n${message}` }],
					details: { status: "error" },
					isError: true,
				};
			} finally {
				signal?.removeEventListener("abort", onAbort);
				if (hasWorkingMessage) {
					setToolWorkingMessage();
				}
			}
		},
	};
}

export function createIpythonTool(cwd: string, options?: IpythonToolOptions): AgentTool<typeof ipythonSchema> {
	return wrapToolDefinition(createIpythonToolDefinition(cwd, options));
}
