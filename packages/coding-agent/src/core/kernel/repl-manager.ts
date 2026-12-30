// Kernel client for the REPL runtime: the kernel is a JSON-lines subprocess
// (`python -m rlm.repl`) — requests on stdin, events on stdout, stderr kept as
// a diagnostics tail. The protocol is documented in prime-agent-runtime/src/rlm/repl.md.
import type { ChildProcess } from "node:child_process";
import {
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fchmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, extname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { v4 as uuid } from "uuid";
import { spawnHidden } from "../../utils/child-process.js";
import { reapKernelOrphanProcesses, recordOrphanProcessState } from "../orphan-process-journal.js";
import type { CodemodeNestedCall } from "../tools/codemode.js";
import { withKernelBootPermit } from "./boot-gate.js";
import { ensureKernelPython } from "./bootstrap.js";
import {
	AGENT_MESSAGE_DISPLAY_MIME,
	ATTACHMENT_DISPLAY_MIME,
	BASH_ACTIVITY_DISPLAY_MIME,
	createDeferred,
	createKernelStartupAbortError,
	DEFAULT_MAX_OUTPUT_CHARS,
	DEFAULT_SNAPSHOT_DEBOUNCE_MS,
	DIFF_DISPLAY_MIME,
	type ExecuteOptions,
	type ExecuteResult,
	errorMessage,
	HOST_REQUEST_CANCELLED,
	HOST_REQUEST_SHUTDOWN_TIMEOUT_MS,
	installSignalHandlersOnce,
	isRecord,
	KERNEL_ABORT_GRACE_MS,
	KERNEL_BUSY_INTERRUPT_INTERVAL_MS,
	KERNEL_BUSY_REUSE_WAIT_MS,
	KERNEL_CELL_ENDED,
	KERNEL_CELL_INTERRUPTED,
	KERNEL_SHUTDOWN_TIMEOUT_MS,
	type KernelAttachment,
	KernelBusyAfterInterruptError,
	type KernelDiffDisplay,
	type KernelManagerOptions,
	type KernelSentAgentMessage,
	type KernelShutdownOptions,
	type KernelStartOptions,
	liveKernels,
	MAX_ARCHIVE_STREAM_CHARS,
	MAX_ATTACHMENT_DATA_CHARS,
	MAX_LATE_SENT_AGENT_MESSAGE_HANDLERS,
	parseAttachmentDisplay,
	parseDiffDisplay,
	parseSentAgentMessage,
	RESTORE_EXECUTION_TIMEOUT_MS,
	raceStartupWithAbort,
	type ScratchIndex,
	SNAPSHOT_EXECUTION_TIMEOUT_MS,
} from "./shared.js";
import {
	DEFAULT_SNAPSHOT_MAX_BYTES,
	DEFAULT_SNAPSHOT_MAX_VARIABLE_BYTES,
	type RestoreResult,
	type SnapshotResult,
} from "./state-snapshot.js";

function childHasExited(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

const REPL_PROTOCOL_VERSION = 3;
const READY_TIMEOUT_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const IDLE_SHUTDOWN_RETRY = "Python kernel stopped after a late idle shutdown reply. Retry the cell to wake it.";
const REPAIR_STEP_TIMEOUT_MS = 30_000;
// Runtime-minted host-request ids never repeat; the bound only guards a
// misbehaving runtime from growing the dedup set forever.
const MAX_HANDLED_HOST_REQUEST_IDS = 1024;
// Cap for unattributed background output buffered between and during cells.
const MAX_BACKGROUND_OUTPUT_CHARS = 64 * 1024;
// Largest legit frame is an attachment display event, base64 capped at
// MAX_ATTACHMENT_DATA_CHARS; a line that cannot complete within this ceiling is
// corruption the protocol repair owns, not output worth buffering until OOM.
const MAX_PROTOCOL_LINE_CHARS = 32 * 1024 * 1024;
// The spawning cell's source rides every host-request round trip and persists per child
// as runtimeMetadata.spawnCode, so cap it once at this boundary.
// Keep below SPAWN_CODE_MAX_CHARS in daemon-session-list.ts so its 4000-char display slice stays a no-op.
const MAX_CELL_SOURCE_CHARS = 2 * 1024;
const CELL_SOURCE_TRUNCATION_MARKER = ` [... cell source truncated at ${MAX_CELL_SOURCE_CHARS} chars ...]`;

const MAX_KERNEL_STDERR_CHARS = 8 * 1024;
const MAX_KERNEL_STDERR_LOG_BYTES = 5 * 1024 * 1024;
const KERNEL_STDERR_LOG_BUDGET_MARKER = "[stderr log budget exhausted]\n";
// Owner-only directory for the kernel stderr log, matching the other private session artifacts.
const KERNEL_STDERR_LOG_DIR_MODE = 0o700;
// Owner-only file bits; kernel stderr can carry exception payloads.
const KERNEL_STDERR_LOG_MODE = 0o600;

function manifestStatOf(path: string): { mtimeMs: number; size: number } | null {
	try {
		const stat = statSync(path);
		return { mtimeMs: stat.mtimeMs, size: stat.size };
	} catch {
		return null;
	}
}

/** fs.writeSync may write fewer bytes than asked (partial ENOSPC, signals); loop until done. */
function writeFullySync(fd: number, data: Buffer): void {
	let offset = 0;
	while (offset < data.length) {
		offset += writeSync(fd, data, offset);
	}
}

function capCellSourceCode(code: string | undefined): string | undefined {
	if (code === undefined || code.length <= MAX_CELL_SOURCE_CHARS) return code;
	return `${code.slice(0, MAX_CELL_SOURCE_CHARS)}${CELL_SOURCE_TRUNCATION_MARKER}`;
}

/** ExecuteResult plus the raw fields of the request's `done` event (state ops). */
interface InternalExecuteResult extends ExecuteResult {
	doneFields?: Record<string, unknown>;
	snapshotSkipped?: boolean;
}

// A defined userCellSent means the old snapshot still needs to be kept before writing.
type SnapshotWriteState =
	| { readonly kind: "unrestored" }
	| { readonly kind: "failed"; readonly reason: string; userCellSent: boolean; reported?: true }
	| { readonly kind: "ready"; readonly restored?: RestoreResult; userCellSent?: boolean };

function unrestoredPath(path: string, id: string): string {
	const extension = extname(path);
	return `${path.slice(0, path.length - extension.length)}.unrestored-${id}${extension}`;
}

function keepSnapshotFile(from: string, to: string, keepOriginal: boolean): boolean {
	if (!lstatSync(from, { throwIfNoEntry: false })) return false;
	if (keepOriginal) {
		try {
			linkSync(from, to);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
			try {
				copyFileSync(from, to, constants.COPYFILE_EXCL);
			} catch (copyError) {
				if ((copyError as NodeJS.ErrnoException).code !== "EEXIST") rmSync(to, { force: true });
				throw copyError;
			}
		}
	} else renameSync(from, to);
	return true;
}

interface ArchiveStream {
	readonly chunks: string[];
	chars: number;
	cut: boolean;
}

function archivePrefix(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	// Keep the archive's UTF-8 valid if the limit falls inside a surrogate pair.
	const splitsPair = (text.codePointAt(maxChars - 1) ?? 0) > 0xffff;
	return text.slice(0, splitsPair ? maxChars - 1 : maxChars);
}

function captureArchiveText(stream: ArchiveStream | undefined, text: string): void {
	if (!stream || stream.cut || !text) return;
	const available = MAX_ARCHIVE_STREAM_CHARS - stream.chars;
	const chunk = archivePrefix(text, available);
	if (chunk) stream.chunks.push(chunk);
	stream.chars += chunk.length;
	stream.cut = chunk.length < text.length;
}

interface ActiveExecution {
	requestId: string;
	/** Source of the cell currently executing; surfaced to rlm.run spawns. */
	code: string;
	started: number;
	maxChars: number;
	opts: ExecuteOptions;
	toolCalls: AbortController;
	calls: CodemodeNestedCall[];
	terminate?: true;
	stdout: string;
	stderr: string;
	stdoutTruncated: boolean;
	stderrTruncated: boolean;
	fullStreams?: { readonly stdout: ArchiveStream; readonly stderr: ArchiveStream };
	result?: string;
	diffs: KernelDiffDisplay[];
	attachments: KernelAttachment[];
	sentAgentMessages: KernelSentAgentMessage[];
	/** Stream text without this execution's id: user threads, other cells' leftovers, raw fd writes. */
	backgroundOutput: string;
	backgroundOutputTruncated: boolean;
	error?: ExecuteResult["error"];
	status: ExecuteResult["status"];
	doneFields?: Record<string, unknown>;
	markUserCellSent?: () => void;
	settled: boolean;
	resolve: (result: InternalExecuteResult) => void;
	reject: (error: Error) => void;
}

// Complete event vocabulary of protocol version 2 (see prime-agent-runtime/src/rlm/repl.md).
// The version handshake is exact, so an unknown kind is corruption, not a newer runtime.
const PROTOCOL_EVENT_KINDS = new Set([
	"ready",
	"stdout",
	"stderr",
	"result",
	"display",
	"host_request",
	"host_request_cancel",
	"error",
	"done",
]);

/**
 * Reason a JSON object still isn't a valid protocol frame, or undefined.
 * `done`, `host_request`, and `host_request_cancel` route strictly by non-empty string id
 * (the runtime mints uuid hex ids and echoes the host's uuids); silently dropping an id-less
 * one would leave the awaiting request unsettled forever.
 */
function invalidProtocolFrameReason(event: Record<string, unknown>): string | undefined {
	if (typeof event.event !== "string" || !PROTOCOL_EVENT_KINDS.has(event.event)) {
		return "unknown protocol event";
	}
	if (
		(event.event === "done" || event.event === "host_request" || event.event === "host_request_cancel") &&
		(typeof event.id !== "string" || event.id === "")
	) {
		return `${event.event} frame without id`;
	}
	return undefined;
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function asReasonArray(value: unknown): { name: string; reason: string }[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => {
		if (isRecord(entry) && typeof entry.name === "string") {
			return [{ name: entry.name, reason: typeof entry.reason === "string" ? entry.reason : "" }];
		}
		return [];
	});
}

export class ReplKernelManager {
	private readonly options: Pick<
		KernelManagerOptions,
		| "python"
		| "cwd"
		| "env"
		| "sessionId"
		| "hostHandlers"
		| "onBackgroundWorkSettled"
		| "pythonSkills"
		| "noSetup"
		| "snapshot"
		| "onIdleRestore"
		| "onRestoreFailure"
		| "bootstrapCode"
		| "stderrLogPath"
	>;
	private readonly handledHostRequestIds = new Set<string>();
	private child?: ChildProcess;
	private readyDeferred?: ReturnType<typeof createDeferred<number>>;
	private kernelStderr = "";
	/** Serializes execute() calls — the runtime runs one request at a time. */
	private executionQueue: Promise<unknown> = Promise.resolve();
	private activeExecution?: ActiveExecution;
	private readonly activeExecutionIdleWaiters = new Set<() => void>();
	private readonly lateSentAgentMessageHandlers = new Map<string, (message: KernelSentAgentMessage) => void>();
	/** Resolvers for done events outside the active execution (the shutdown reply). */
	private readonly pendingDoneWaiters = new Map<string, (event: Record<string, unknown>) => void>();
	// Source of the most recently started cell, retained after it finishes so
	// rlm.run spawns from detached asyncio tasks (cell already idle) can still
	// attribute their spawning program.
	private lastCellCode?: string;
	/** Unattributed stream text that arrived between cells; surfaced on the next execution. */
	private pendingBackgroundOutput = "";
	private pendingBackgroundOutputTruncated = false;
	private readonly inFlightHostRequests = new Set<Promise<void>>();
	private readonly inFlightHostRequestAborts = new Map<string, AbortController>();
	private readonly backgroundBashHandles = new Map<string, number>();
	private state: "idle" | "starting" | "running" | "shutdown" = "idle";
	/** Bumped by every teardown so a stale in-flight doStart can never touch a newer kernel. */
	private startGeneration = 0;
	/** Generation whose graceful shutdown() owns the teardown, so the exit handler must not run it. */
	private gracefulShutdownGeneration?: number;
	private gracefulShutdownPromise?: Promise<boolean>;
	/** Memoized so concurrent callers all await the same in-flight startup. */
	private startPromise?: Promise<void>;
	/** Pending debounced auto-snapshot, if one has been scheduled. */
	private snapshotTimer?: ReturnType<typeof globalThis.setTimeout>;
	/** While the final dispose snapshot is flushing, new external executions are rejected. */
	private flushingSnapshotForDispose = false;
	/** In-flight final snapshot flush; concurrent teardowns join it instead of re-flushing. */
	private snapshotFlushForDispose?: Promise<void>;
	/** Repairs a child whose dedicated protocol stream emitted an invalid frame. */
	private protocolRepairPromise?: Promise<void>;
	private protocolRepairOwner?: { superseded: boolean };
	/** Corruption seen while still "starting" (e.g. ready and garbage in one chunk) fails that start. */
	private startupProtocolError?: Error;
	/** A repair discarded its kernel: the next fresh start must re-run the runtime bootstrap. */
	private pendingRebootstrap = false;
	/** Restore the saved namespace on that fresh start too (false when the snapshot itself is the declared culprit). */
	private pendingRestore = false;
	private snapshotWrite: SnapshotWriteState = { kind: "unrestored" };
	private completedExecutions = 0;
	/** Tri-state: undefined = no non-repair restore attempted yet, null = manifest was missing at that attempt. */
	private restoredManifestStat?: { mtimeMs: number; size: number } | null;
	private restoredNamespaceSkip?: {
		manifestStat: { mtimeMs: number; size: number } | null;
		completedExecutions: number;
	};
	private rebootstrapPromise?: Promise<boolean>;
	private teardownInFlight = 0;
	private readonly idleShutdownMs: number;
	private idleShutdownSupported = false;
	private idleShutdownTimer?: ReturnType<typeof globalThis.setTimeout>;
	private idleShutdown?: {
		child: ChildProcess;
		committed: boolean;
		declined: boolean;
		parked: boolean;
		reply: Promise<void>;
		promise?: Promise<void>;
		waitForFinalReply: (code: number | null, signal: NodeJS.Signals | null) => void;
		finish: () => void;
	};
	private pendingRequests = 0;
	private idleParkReason?: "idle" | "crash";
	private idleRestoreNotice?: string;

	constructor(options: KernelManagerOptions) {
		const minutes = options.kernelIdleShutdownMinutes;
		this.idleShutdownMs =
			typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
		this.options = {
			python: options.python,
			cwd: options.cwd,
			env: options.env,
			sessionId: options.sessionId,
			hostHandlers: options.hostHandlers,
			onBackgroundWorkSettled: options.onBackgroundWorkSettled,
			pythonSkills: options.pythonSkills,
			noSetup: options.noSetup,
			snapshot: options.snapshot,
			onIdleRestore: options.onIdleRestore,
			onRestoreFailure: options.onRestoreFailure,
			bootstrapCode: options.bootstrapCode,
			stderrLogPath: options.stderrLogPath,
		};
	}

	get ownerSessionId(): string | undefined {
		return this.options.sessionId;
	}

	get hasBackgroundWork(): boolean {
		return this.backgroundBashHandles.size > 0;
	}

	get backgroundBashPid(): number | undefined {
		return this.backgroundBashHandles.values().next().value;
	}

	private appendKernelDiagnostic(message: string): void {
		this.appendKernelStderrText(`[kernel] ${message.endsWith("\n") ? message : `${message}\n`}`);
	}

	private appendKernelStderrText(text: string): void {
		this.kernelStderr = (this.kernelStderr + text).slice(-MAX_KERNEL_STDERR_CHARS);
	}

	/**
	 * The write budget is the file's remaining capacity, not a fresh allowance,
	 * so current file and `.old` each stay near MAX_KERNEL_STDERR_LOG_BYTES and
	 * per-session disk near 2x — even when rotation fails and the file is kept.
	 */
	private openStderrLog(): { fd: number; budget: number } | undefined {
		const path = this.options.stderrLogPath;
		if (!path) return undefined;
		try {
			mkdirSync(dirname(path), { recursive: true, mode: KERNEL_STDERR_LOG_DIR_MODE });
			let size = existsSync(path) ? statSync(path).size : 0;
			if (size > MAX_KERNEL_STDERR_LOG_BYTES) {
				try {
					// Tighten before the move: a renamed log keeps its mode, and the
					// rotated file holds the exception payloads worth protecting.
					chmodSync(path, KERNEL_STDERR_LOG_MODE);
					// Drop any prior .old first: rename fails on Windows if it exists.
					rmSync(`${path}.old`, { force: true });
					renameSync(path, `${path}.old`);
					size = 0;
				} catch (error) {
					// A failed rotation must not cost the log: keep appending instead.
					this.appendKernelDiagnostic(`cannot rotate kernel stderr log: ${errorMessage(error)}`);
				}
			}
			const fd = openSync(path, "a", KERNEL_STDERR_LOG_MODE);
			// Exact bits despite the umask; tightens a pre-existing loose log.
			try {
				fchmodSync(fd, KERNEL_STDERR_LOG_MODE);
			} catch (error) {
				closeSync(fd);
				throw error;
			}
			return { fd, budget: Math.max(0, MAX_KERNEL_STDERR_LOG_BYTES - size) };
		} catch (error) {
			this.appendKernelDiagnostic(`cannot open kernel stderr log: ${errorMessage(error)}`);
			return undefined;
		}
	}

	async start(options: KernelStartOptions = {}): Promise<void> {
		if (options.signal?.aborted) {
			throw createKernelStartupAbortError();
		}
		const parking = this.waitForIdleShutdown();
		if (parking) {
			await raceStartupWithAbort(parking, options.signal);
			if (this.teardownInFlight > 0) throw new Error("Kernel is shutting down");
		}
		if (!this.startPromise) {
			const boot = () => this.doStart({ onBootstrapProgress: options.onBootstrapProgress });
			const startPromise = (this.isParkedForIdle ? withKernelBootPermit(boot) : boot()).catch((error) => {
				// Only clear our own memoization: a stale start must not evict a newer one.
				if (this.startPromise === startPromise) this.startPromise = undefined;
				throw error;
			});
			this.startPromise = startPromise;
		}
		return raceStartupWithAbort(this.startPromise, options.signal);
	}

	private async doStart(startOptions: KernelStartOptions): Promise<void> {
		if (this.state !== "idle") return;
		const generation = ++this.startGeneration;
		this.state = "starting";
		installSignalHandlersOnce();
		// Tracked from the moment startup begins so session cleanup and signal
		// handlers can dispose a kernel that is still booting.
		liveKernels.add(this);

		let python: string;
		try {
			python =
				this.options.python ??
				(await ensureKernelPython({
					pythonSkills: this.options.pythonSkills,
					onProgress: startOptions.onBootstrapProgress,
					noSetup: this.options.noSetup,
				}));
			if (this.startStale(generation)) throw new Error("Kernel start superseded");
			this.options.python = python;
		} catch (error) {
			if (this.startStale(generation)) throw error; // never touch a newer start's state
			liveKernels.delete(this);
			if ((this.state as string) !== "shutdown") this.state = "idle";
			throw error;
		}

		if ((this.state as string) === "shutdown") {
			throw new Error("Kernel was disposed during startup");
		}

		const child = spawnHidden(python, ["-m", "rlm.repl"], {
			cwd: this.options.cwd,
			// bash.py journals its process groups under this pid so the host can
			// reap them if the runtime dies without running its shutdown hook.
			env: {
				...process.env,
				...this.options.env,
				...(process.platform === "win32" ? { PYTHONUTF8: "1" } : {}),
				PRIME_AGENT_KERNEL_OWNER_PID: String(process.pid),
				PRIME_AGENT_KERNEL_HOST_REQUEST_CANCEL: "1",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;
		if (child.pid !== undefined) recordOrphanProcessState(child.pid, true);
		this.readyDeferred = createDeferred<number>();
		this.startupProtocolError = undefined;
		this.idleShutdownSupported = false;
		this.wireChild(child);

		try {
			const protocol = await this.waitForReady(child);
			if (this.startStale(generation)) throw new Error("Kernel start superseded");
			// Ready and a corrupt frame can share one stdout chunk: ready resolved the
			// deferred synchronously before the corruption was parsed, so the rejection
			// in failProtocolFrame was a no-op. Never mark such a child running.
			if (this.startupProtocolError) throw this.startupProtocolError;
			if (protocol !== REPL_PROTOCOL_VERSION) {
				throw new Error(
					`Kernel runtime speaks protocol ${protocol}, expected ${REPL_PROTOCOL_VERSION}. ` +
						"Update prime-agent-runtime in the kernel Python (PRIME_AGENT_KERNEL_PYTHON) to match this prime-agent.",
				);
			}
		} catch (e) {
			if (this.startStale(generation)) throw e; // never tear down a newer start's kernel
			const canRetryStartup = (this.state as string) !== "shutdown";
			// Only the call that performed the cleanup may resurrect to idle; a
			// concurrent kill()/teardown owns the state otherwise.
			if ((await this.shutdown()) && canRetryStartup) this.state = "idle";
			throw e;
		}

		this.state = "running";
		if (!this.options.snapshot || !existsSync(this.options.snapshot.path)) this.snapshotWrite = { kind: "ready" };
		this.resetIdleShutdownTimer();
	}

	/** True when a teardown (or newer start) superseded the start that captured `generation`. */
	private startStale(generation: number): boolean {
		return generation !== this.startGeneration;
	}

	private wireChild(child: ChildProcess): void {
		const decoder = new StringDecoder("utf8");
		// The unterminated line accumulates as chunk segments joined once at its
		// newline: rescanning one growing buffer per chunk is quadratic in the size
		// of a multi-MB frame arriving in pipe-sized reads.
		let pending: string[] = [];
		let pendingLength = 0;
		// Text an early exit left unparsed (it may hold complete lines); the next
		// chunk scans it first.
		let unparsed = "";
		// A poisoned child's residue must not grow the buffer again before the
		// protocol repair kills it.
		let poisoned = false;
		child.stdout?.on("data", (buf: Buffer) => {
			if (this.child !== child || poisoned) return;
			const text = unparsed + decoder.write(buf);
			unparsed = "";
			if (pendingLength + text.length > MAX_PROTOCOL_LINE_CHARS) {
				poisoned = true;
				pending = [];
				pendingLength = 0;
				this.failProtocolFrame(child, `oversized protocol line: exceeds ${MAX_PROTOCOL_LINE_CHARS} chars`);
				return;
			}
			let start = 0;
			let newline = text.indexOf("\n");
			while (newline !== -1) {
				if (this.child !== child) break;
				pending.push(text.slice(start, newline));
				const line = pending.join("");
				pending = [];
				pendingLength = 0;
				start = newline + 1;
				newline = text.indexOf("\n", start);
				if (!line.trim()) continue;
				let event: unknown;
				try {
					event = JSON.parse(line);
				} catch {
					this.failProtocolFrame(child, `unparseable protocol line: ${line.slice(0, 200)}`);
					break;
				}
				if (!isRecord(event)) {
					this.failProtocolFrame(child, `non-object protocol line: ${line.slice(0, 200)}`);
					break;
				}
				const invalidReason = invalidProtocolFrameReason(event);
				if (invalidReason) {
					this.failProtocolFrame(child, `${invalidReason}: ${line.slice(0, 200)}`);
					break;
				}
				this.handleEvent(event);
			}
			// A newline-free tail extends the pending line; a tail that still holds
			// lines (left by an early exit) waits in `unparsed`.
			if (newline === -1) {
				pending.push(text.slice(start));
				pendingLength += text.length - start;
			} else {
				unparsed = text.slice(start);
			}
		});

		// The runtime dup2's fd 2 into its protocol pump before ready (repl.py
		// _setup_fds), so this pipe only ever carries pre-ready bytes; the write
		// budget caps what lands on disk, and once it is spent the handler keeps
		// draining but discards (a blocked pipe would wedge a pre-ready kernel).
		const stderrLog = this.openStderrLog();
		const stderrDecoder = new StringDecoder("utf8");
		let stderrLogBudget = stderrLog?.budget ?? 0;
		let stderrLogWritable = stderrLog !== undefined;
		child.stderr?.on("data", (buf: Buffer) => {
			this.appendKernelStderrText(stderrDecoder.write(buf));
			if (!stderrLogWritable || stderrLog === undefined) return;
			try {
				if (buf.length <= stderrLogBudget) {
					writeFullySync(stderrLog.fd, buf);
					stderrLogBudget -= buf.length;
				} else {
					writeFullySync(stderrLog.fd, Buffer.from(KERNEL_STDERR_LOG_BUDGET_MARKER));
					stderrLogWritable = false;
				}
			} catch (error) {
				stderrLogWritable = false;
				this.appendKernelDiagnostic(`kernel stderr log write failed: ${errorMessage(error)}`);
			}
		});
		// A kernel that dies mid-character leaves bytes buffered in the decoder;
		// flush them so the tail keeps the truncated final character. Both events,
		// because each can be the only one to precede the tail build: 'end' beats
		// 'exit' on natural EOF (whose 'close' emission can land after it), while
		// a drain-destroyed stream skips 'end'. The second end() returns "".
		child.stderr?.once("end", () => this.appendKernelStderrText(stderrDecoder.end()));
		child.stderr?.once("close", () => {
			this.appendKernelStderrText(stderrDecoder.end());
			if (stderrLog === undefined) return;
			try {
				closeSync(stderrLog.fd);
			} catch (error) {
				this.appendKernelDiagnostic(`kernel stderr log close failed: ${errorMessage(error)}`);
			}
		});
		// A pipe write into a dead kernel surfaces as an 'error' event on the
		// stream (write EPIPE); without a listener Node rethrows it and takes
		// down the whole worker. The pending writeLine rejection and the child
		// 'exit' handler below own the fallout, so this only records the
		// diagnosis. Read-side pipe errors on stdout/stderr land the same way
		// and need the same guard.
		child.stdin?.on("error", (error) => {
			if (this.child !== child) return;
			this.appendKernelDiagnostic(`kernel stdin error: ${errorMessage(error)}`);
		});
		child.stdout?.on("error", (error) => {
			if (this.child !== child) return;
			this.appendKernelDiagnostic(`kernel stdout error: ${errorMessage(error)}`);
		});
		child.stderr?.on("error", (error) => {
			if (this.child !== child) return;
			this.appendKernelDiagnostic(`kernel stderr error: ${errorMessage(error)}`);
		});
		child.once("exit", () => {
			// One turn for the poll phase to deliver the bytes the kernel wrote
			// before dying (the pipe buffer bounds them), then destroy: EOF may
			// never come, and anything later is a surviving grandchild's
			// post-mortem noise, not the kernel's last words.
			globalThis.setImmediate(() => child.stderr?.destroy());
		});

		child.on("error", (err) => {
			if (this.child !== child) return;
			this.appendKernelDiagnostic(`spawn error: ${err.message}`);
			this.state = "shutdown";
			liveKernels.delete(this);
			// Fail a pending start() promptly instead of letting it ride out the
			// ready timeout. cleanupResources clears readyDeferred, so reject first;
			// a late error after ready resolved is a no-op on the settled promise.
			this.readyDeferred?.reject(err);
			this.cleanupResources();
		});

		child.on("exit", (code, signal) => {
			if (this.child !== child) return;
			if (this.idleShutdown?.child === child && !this.idleShutdown.declined && this.state === "running") {
				// The last stdout frame can arrive after exit, and an inherited pipe may never close.
				if (this.idleShutdown.committed) this.finishIdlePark();
				else this.idleShutdown.waitForFinalReply(code, signal);
				return;
			}
			this.finishChildExit(code, signal);
		});
		child.once("close", (code, signal) => this.finishIdleCrash(child, code, signal));
	}

	private finishChildExit(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.state !== "shutdown") {
			this.appendKernelDiagnostic(`unexpected exit code=${code} signal=${signal}`);
		}
		this.state = "shutdown";
		liveKernels.delete(this);
		// An in-flight graceful shutdown owns cleanup, but its final snapshot
		// (or the request ahead of it) must not wait for a reply from a dead child.
		if (this.gracefulShutdownGeneration === this.startGeneration) {
			this.rejectActiveExecution(new Error("Kernel has been shut down"));
			return;
		}
		this.cleanupResources();
	}

	private failProtocolFrame(child: ChildProcess, diagnostic: string): void {
		if (this.child !== child) return;
		this.appendKernelDiagnostic(diagnostic);
		const error = new Error(`Kernel protocol error: ${diagnostic}`);
		if (this.state === "starting") this.startupProtocolError = error;
		this.readyDeferred?.reject(error);
		this.rejectActiveExecution(error);
		if (this.state === "running" && this.idleShutdown?.child === child) {
			// A corrupt stream can't be reused, independent of the idle request.
			if (!this.idleShutdown.committed) this.killChildToIdle();
			return;
		}
		if (this.teardownInFlight > 0 || this.state !== "running") return;

		if (this.protocolRepairOwner) {
			// A repair's own replacement child corrupted: discard it instead of respawn-looping.
			this.appendKernelDiagnostic("replacement kernel corrupted during protocol repair; giving up");
			this.protocolRepairOwner.superseded = true;
			// performRestore clears pendingRestore, so it still being set means the
			// corruption struck at or before the restore phase: the snapshot stays
			// the prime suspect (ambiguous attribution, loop-safe — retrying it
			// would re-trigger the corruption). Corruption strictly after a
			// successful restore never implicates the snapshot; keeping the flag
			// costs at most one bounded restore per later attempt.
			const snapshotSuspect = this.pendingRestore;
			this.killChildToIdle();
			if (snapshotSuspect) this.skipRestoreAfterFailedRepair(diagnostic);
			return;
		}
		const owner = { superseded: false };
		this.protocolRepairOwner = owner;
		const repair = this.repairProtocolChild(child, owner);
		this.protocolRepairPromise = repair;
		void repair.then(
			() => {
				if (this.protocolRepairPromise === repair) this.protocolRepairPromise = undefined;
				if (this.protocolRepairOwner === owner) this.protocolRepairOwner = undefined;
				if (!this.idleShutdownTimer) this.resetIdleShutdownTimer();
			},
			(repairError) => {
				this.appendKernelDiagnostic(`protocol repair failed: ${errorMessage(repairError)}`);
				if (this.protocolRepairPromise === repair) this.protocolRepairPromise = undefined;
				if (this.protocolRepairOwner === owner) this.protocolRepairOwner = undefined;
				if (!this.idleShutdownTimer) this.resetIdleShutdownTimer();
			},
		);
	}

	private async repairProtocolChild(child: ChildProcess, owner: { superseded: boolean }): Promise<void> {
		if (this.child !== child || this.state === "shutdown") return;
		this.killChildToIdle();

		// An idle wake takes the boot permit before doStart increments this.
		const generation = this.startGeneration + 1;
		const start = this.start();
		try {
			await start;
		} catch (error) {
			this.finishFailedProtocolRepair(owner, error);
			return;
		}
		if (this.startStale(generation) || (this.state as string) !== "running") {
			this.finishFailedProtocolRepair(owner);
			return;
		}

		const restored = await this.performRestore(true);
		if (this.startStale(generation) || (this.state as string) !== "running") {
			this.finishFailedProtocolRepair(owner);
			return;
		}
		if (this.options.snapshot && restored === null) {
			if (owner.superseded || this.protocolRepairOwner !== owner) return;
			this.appendKernelDiagnostic("protocol repair restore failed; discarding replacement kernel");
			const reason = this.lastRestoreFailure;
			this.killChildToIdle();
			this.skipRestoreAfterFailedRepair(reason ?? "The replacement kernel could not restore the snapshot.");
			return;
		}

		// Restore revives only the user namespace; live handles (rlm, bash, skills)
		// come from the runtime bootstrap, so a repaired kernel must re-run it.
		if (this.options.bootstrapCode) {
			const bootstrapped = await this.bootstrapReplacementKernel(this.options.bootstrapCode, REPAIR_STEP_TIMEOUT_MS);
			if (this.startStale(generation) || (this.state as string) !== "running") {
				this.finishFailedProtocolRepair(owner);
				return;
			}
			if (!bootstrapped) {
				if (owner.superseded || this.protocolRepairOwner !== owner) return;
				this.appendKernelDiagnostic("protocol repair bootstrap failed; discarding replacement kernel");
				this.killChildToIdle();
				return;
			}
		} else {
			this.pendingRebootstrap = false;
		}
		this.completeRestore(restored);
	}

	/** Returns false on bootstrap failure. Never throws. */
	private async bootstrapReplacementKernel(code: string, executionTimeoutMs?: number): Promise<boolean> {
		try {
			const r = await this.enqueueRequest(
				{ type: "execute", code },
				code,
				{ internal: true, protocolRepair: true },
				executionTimeoutMs,
			);
			if (r.status !== "ok") {
				this.appendKernelDiagnostic(
					`protocol repair bootstrap ${r.status === "aborted" ? "timed out" : "failed"}: ${r.error?.evalue ?? r.stderr}`,
				);
				return false;
			}
			this.pendingRebootstrap = false;
			return true;
		} catch (error) {
			this.appendKernelDiagnostic(`protocol repair bootstrap error: ${errorMessage(error)}`);
			return false;
		}
	}

	/**
	 * A fresh kernel started after a discarded repair has none of the runtime
	 * bootstrap's live handles (rlm, bash, skills) and an empty namespace:
	 * reprovision (restore, then bootstrap) before any user request. A failed
	 * re-bootstrap discards the kernel again instead of serving user code on an
	 * unprovisioned namespace.
	 */
	private async ensureKernelRebootstrapped(signal?: AbortSignal): Promise<void> {
		const code = this.options.bootstrapCode;
		const needsRestore = Boolean(this.options.snapshot) && this.pendingRestore;
		const needsBootstrap = Boolean(code) && this.pendingRebootstrap;
		// An in-flight repair owns its kernel's restore/bootstrap sequence, and
		// a teardown's final snapshot must never trigger reprovisioning.
		if (
			(!needsRestore && !needsBootstrap) ||
			this.protocolRepairPromise ||
			this.teardownInFlight > 0 ||
			this.state !== "running"
		) {
			return;
		}
		let task = this.rebootstrapPromise;
		if (!task) {
			const started = this.reprovisionFreshKernel(code);
			task = started;
			this.rebootstrapPromise = started;
			void started.finally(() => {
				if (this.rebootstrapPromise === started) this.rebootstrapPromise = undefined;
			});
		}
		// An aborted request never executes, so it may skip the wait; race the
		// signal like waitForProtocolRepair does instead of waiting for the
		// bootstrap to finish after a mid-wait abort.
		if (signal) {
			if (signal.aborted) return;
			let onAbort: () => void = () => {};
			const aborted = new Promise<void>((resolve) => {
				onAbort = resolve;
				signal.addEventListener("abort", onAbort, { once: true });
			});
			try {
				await Promise.race([task, aborted]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
			if (signal.aborted) return;
		}
		const ok = await task;
		if (!ok) throw new Error("Kernel bootstrap failed after restart");
	}

	/** Restore (one-shot, best-effort) then bootstrap the lazily started fresh kernel. */
	private async reprovisionFreshKernel(code: string | undefined): Promise<boolean> {
		if (this.options.snapshot && this.pendingRestore) {
			await this.performRestore(true); // clears pendingRestore on success
			// Corrupted during the restore: the spawned repair owns the kernel now.
			if (this.protocolRepairPromise || this.state !== "running") return false;
			// One attempt per discard: a clean restore failure falls back to an
			// empty namespace (ordinary startup semantics), never a retry loop.
			this.pendingRestore = false;
		}
		// Waking from idle uses the same unbounded bootstrap as first startup.
		const bootstrapTimeout = this.idleParkReason ? undefined : REPAIR_STEP_TIMEOUT_MS;
		if (code && this.pendingRebootstrap && !(await this.bootstrapReplacementKernel(code, bootstrapTimeout))) {
			if (this.state === "running") this.killChildToIdle();
			return false;
		}
		if (!code) this.pendingRebootstrap = false;
		this.completeRestore(this.lastRestoreResult ?? null);
		return true;
	}

	/** Publish the restore outcome only once the kernel bootstrap has succeeded. */
	completeRestore(restored: RestoreResult | null): void {
		const parkReason = this.idleParkReason;
		if (parkReason) {
			this.idleParkReason = undefined;
			this.idleRestoreNotice = this.options.onIdleRestore?.(
				restored,
				parkReason === "crash",
				this.lastRestoreFailure,
			);
			if (this.snapshotWrite.kind === "failed") this.snapshotWrite.reported = true;
		} else if (restored) {
			this.idleRestoreNotice = undefined;
		} else if (this.snapshotWrite.kind === "failed" && !this.snapshotWrite.reported) {
			this.snapshotWrite.reported = true;
			this.idleRestoreNotice = this.options.onRestoreFailure?.(this.snapshotWrite.reason);
		}
	}

	private skipRestoreAfterFailedRepair(reason: string): void {
		// The repair already tried this snapshot. The next child must not retry it or save over it.
		this.pendingRestore = false;
		this.snapshotWrite = { kind: "failed", reason, userCellSent: false };
	}

	/** Kill the current child and settle at clean idle, so the next start spawns fresh. */
	private killChildToIdle(): void {
		// The discarded kernel carried the runtime bootstrap and (possibly) the
		// restored namespace; a lazily started replacement must reprovision both.
		this.pendingRebootstrap = true;
		this.pendingRestore = true;
		this.snapshotWrite = { kind: "unrestored" };
		this.state = "shutdown";
		liveKernels.delete(this);
		this.cleanupResources("SIGKILL");
		this.state = "idle";
	}

	private finishFailedProtocolRepair(owner: { superseded: boolean }, error?: unknown): void {
		if (error) this.appendKernelDiagnostic(`protocol repair start failed: ${errorMessage(error)}`);
		if (owner.superseded || this.protocolRepairOwner !== owner) return;
		if (this.state === "shutdown") this.state = "idle";
	}

	private supersedeProtocolRepair(): void {
		if (this.protocolRepairOwner) this.protocolRepairOwner.superseded = true;
	}

	/** Wait until no protocol repair is pending; resolves early when the signal aborts. */
	private async waitForProtocolRepair(signal?: AbortSignal): Promise<void> {
		while (this.protocolRepairPromise && !signal?.aborted) {
			const repair = this.protocolRepairPromise;
			if (!signal) {
				await repair;
				continue;
			}
			let onAbort: () => void = () => {};
			const aborted = new Promise<void>((resolve) => {
				onAbort = resolve;
				signal.addEventListener("abort", onAbort, { once: true });
			});
			try {
				await Promise.race([repair, aborted]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	private async waitForReady(child: ChildProcess): Promise<number> {
		const ready = this.readyDeferred;
		if (!ready) throw new Error("Kernel ready state is missing");
		let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
		let onExit: (() => void) | undefined;
		try {
			return await new Promise<number>((resolve, reject) => {
				ready.promise.then(resolve, reject);
				onExit = () => {
					const finish = () => {
						const tail = this.kernelStderr.slice(-1024);
						reject(new Error(`Kernel exited before ready. stderr:\n${tail || "(empty)"}`));
					};
					// The final stderr chunks can still be in flight at 'exit'; wait for
					// the drained pipe so the tail includes the kernel's last words (the
					// ready timeout stays armed, bounding the wait).
					const stderr = child.stderr;
					if (!stderr || stderr.closed) finish();
					else stderr.once("close", finish);
				};
				if (child.exitCode !== null || child.signalCode !== null) {
					onExit();
					return;
				}
				child.once("exit", onExit);
				timeout = globalThis.setTimeout(() => {
					const tail = this.kernelStderr.slice(-1024);
					reject(
						new Error(
							`Kernel did not become ready within ${READY_TIMEOUT_MS}ms. stderr tail:\n${tail || "(empty)"}`,
						),
					);
				}, READY_TIMEOUT_MS);
				timeout.unref?.();
			});
		} finally {
			if (timeout) globalThis.clearTimeout(timeout);
			if (onExit) child.removeListener("exit", onExit);
		}
	}

	/** Write one JSON-lines request frame; resolves when the OS accepted the bytes. */
	private writeLine(request: Record<string, unknown>): Promise<void> {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed) {
			return Promise.reject(new Error("Kernel stdin is not connected"));
		}
		return new Promise<void>((resolve, reject) => {
			stdin.write(`${JSON.stringify(request)}\n`, (error) => {
				if (error) reject(error);
				else resolve();
			});
		});
	}

	private handleEvent(event: Record<string, unknown>): void {
		const type = event.event;
		if (type === "display" && isRecord(event.data) && BASH_ACTIVITY_DISPLAY_MIME in event.data) {
			const activity = event.data[BASH_ACTIVITY_DISPLAY_MIME];
			if (
				isRecord(activity) &&
				typeof activity.id === "string" &&
				/^[a-f0-9]{32}$/.test(activity.id) &&
				typeof activity.pid === "number" &&
				Number.isSafeInteger(activity.pid) &&
				activity.pid > 0 &&
				typeof activity.active === "boolean"
			) {
				this.resetIdleShutdownTimer();
				if (activity.active) {
					if (!this.backgroundBashHandles.has(activity.id)) {
						this.backgroundBashHandles.set(activity.id, activity.pid);
					}
				} else if (this.backgroundBashHandles.get(activity.id) === activity.pid) {
					this.backgroundBashHandles.delete(activity.id);
					if (this.backgroundBashHandles.size === 0) {
						// The last live handle settled: the completion notice for it
						// is already admitted, so owed continuations may resume. A
						// host callback failure must not break the event path.
						try {
							this.options.onBackgroundWorkSettled?.();
						} catch (error) {
							// The settlement already happened on the map.
							this.appendKernelDiagnostic(`background work settled callback failed: ${errorMessage(error)}`);
						}
					}
				}
			}
			return;
		}
		if (type === "ready") {
			this.idleShutdownSupported = event.idle_shutdown === true;
			this.readyDeferred?.resolve(typeof event.protocol === "number" ? event.protocol : -1);
			return;
		}
		if (type === "host_request") {
			if (typeof event.id === "string") this.startHostRequest(event.id, event.data, event.cellId);
			return;
		}
		if (type === "host_request_cancel") {
			if (typeof event.id === "string") this.cancelHostRequest(event.id);
			return;
		}

		const id = typeof event.id === "string" ? event.id : undefined;
		const execution = this.activeExecution;
		if (!execution || id !== execution.requestId) {
			if (type === "display" && isRecord(event.data)) {
				this.dispatchLateSentAgentMessage(id, event.data[AGENT_MESSAGE_DISPLAY_MIME]);
			} else if (type === "stdout" || type === "stderr") {
				// Unowned output (null id, or another cell's id): never merge it into
				// the active cell's streams; buffer it as background output instead.
				this.appendBackgroundOutput(typeof event.text === "string" ? event.text : "");
			} else if (type === "done" && id) {
				const waiter = this.pendingDoneWaiters.get(id);
				this.pendingDoneWaiters.delete(id);
				waiter?.(event);
			} else if (type === "error" && id === undefined) {
				this.appendKernelDiagnostic(`protocol error: ${String(event.evalue ?? "")}`);
			}
			return;
		}

		if (execution.settled && type === "display" && isRecord(event.data)) {
			if (this.dispatchLateSentAgentMessage(id, event.data[AGENT_MESSAGE_DISPLAY_MIME])) {
				return;
			}
		}
		if (type === "stdout" || type === "stderr") {
			const text = typeof event.text === "string" ? event.text : "";
			captureArchiveText(execution.fullStreams?.[type], text);
			if (type === "stdout") {
				if (execution.stdout.length < execution.maxChars) {
					execution.stdout += text;
					if (execution.stdout.length > execution.maxChars) {
						execution.stdout = execution.stdout.slice(0, execution.maxChars);
						execution.stdoutTruncated = true;
					}
				} else if (text.length > 0) {
					// The buffer filled exactly on an earlier frame; the dropped remainder still counts as truncation.
					execution.stdoutTruncated = true;
				}
			} else {
				if (execution.stderr.length < execution.maxChars) {
					execution.stderr += text;
					if (execution.stderr.length > execution.maxChars) {
						execution.stderr = execution.stderr.slice(0, execution.maxChars);
						execution.stderrTruncated = true;
					}
				} else if (text.length > 0) {
					execution.stderrTruncated = true;
				}
			}
			execution.opts.onStream?.(text, type);
		} else if (type === "result") {
			if (typeof event.text === "string") execution.result = event.text;
		} else if (type === "display") {
			const data = isRecord(event.data) ? event.data : {};
			const diff = parseDiffDisplay(data[DIFF_DISPLAY_MIME]);
			if (diff) execution.diffs.push(diff);
			const attachment = parseAttachmentDisplay(data[ATTACHMENT_DISPLAY_MIME]);
			if (attachment === "oversized") {
				const message = `${execution.stderr ? "\n" : ""}attachment dropped: exceeds ${MAX_ATTACHMENT_DATA_CHARS} base64 chars`;
				execution.stderr += message;
				captureArchiveText(execution.fullStreams?.stderr, message);
				execution.status = "error";
			} else if (attachment) {
				execution.attachments.push(attachment);
			}
			const sentAgentMessage = parseSentAgentMessage(data[AGENT_MESSAGE_DISPLAY_MIME]);
			if (sentAgentMessage) execution.sentAgentMessages.push(sentAgentMessage);
		} else if (type === "error") {
			execution.error = {
				ename: typeof event.ename === "string" ? event.ename : "Error",
				evalue: typeof event.evalue === "string" ? event.evalue : "",
				traceback: asStringArray(event.traceback),
			};
			execution.status = "error";
		} else if (type === "done") {
			execution.doneFields = event;
			if (event.status !== "ok" && execution.status === "ok") {
				execution.status = "error";
				// State requests report failures as a done reason without an error event.
				if (!execution.error && typeof event.reason === "string") {
					execution.error = { ename: "KernelError", evalue: event.reason, traceback: [] };
				}
			}
			// The reply proves the cell arrived even if the write callback is still pending.
			execution.markUserCellSent?.();
			this.finishActiveExecution(execution);
		}
	}

	async execute(code: string, opts: ExecuteOptions = {}): Promise<ExecuteResult> {
		await this.waitForProtocolRepair(opts.signal);
		const result = await this.enqueueExecute(code, opts);
		// Refresh the on-disk snapshot after real work so a later resume (or a
		// crash before graceful shutdown) revives the most recent namespace.
		if (result.status === "ok") {
			this.scheduleSnapshot();
		}
		return result;
	}

	/** Queue and run a cell, serializing against all other executions. */
	private async enqueueExecute(
		code: string,
		opts: ExecuteOptions,
		executionTimeoutMs?: number,
	): Promise<InternalExecuteResult> {
		return this.enqueueRequest({ type: "execute", code }, code, opts, executionTimeoutMs);
	}

	/** Queue one protocol request (execute or state op) behind every other request. */
	private async enqueueRequest(
		requestFields: Record<string, unknown> & { type: string },
		code: string,
		opts: ExecuteOptions,
		executionTimeoutMs?: number,
	): Promise<InternalExecuteResult> {
		if (!this.idleShutdownMs) return this.runRequest(requestFields, code, opts, executionTimeoutMs);
		const activity = requestFields.type !== "snapshot";
		this.pendingRequests++;
		if (activity) this.resetIdleShutdownTimer();
		try {
			return await this.runRequest(requestFields, code, opts, executionTimeoutMs);
		} finally {
			this.pendingRequests--;
			if (activity || !this.idleShutdownTimer) this.resetIdleShutdownTimer();
		}
	}

	private async runRequest(
		requestFields: Record<string, unknown> & { type: string },
		code: string,
		opts: ExecuteOptions,
		executionTimeoutMs?: number,
	): Promise<InternalExecuteResult> {
		if (opts.signal?.aborted) {
			return { stdout: "", stderr: "", status: "aborted", durationMs: 0 };
		}
		await this.start({ signal: opts.signal });
		const generation = this.startGeneration;
		const idleAttempt = this.idleShutdown;
		if ((this.state as string) === "shutdown") {
			throw new Error("Kernel has been shut down");
		}
		if (this.flushingSnapshotForDispose && requestFields.type !== "snapshot") {
			throw new Error("Kernel is shutting down");
		}
		if (this.idleParkReason && this.state !== "running") throw new Error(IDLE_SHUTDOWN_RETRY);
		if (!opts.protocolRepair) await this.ensureKernelRebootstrapped(opts.signal);
		// Aborted while waiting on the re-bootstrap: settle now instead of parking
		// on the queue slot behind the still-running bootstrap.
		if (opts.signal?.aborted) {
			return { stdout: "", stderr: "", status: "aborted", durationMs: 0 };
		}
		// Re-check: a final flush may have started while this request awaited the
		// lazy re-bootstrap; admitting it now would splice it between the flush's
		// captured queue and the final snapshot, unbounding the teardown.
		if (this.flushingSnapshotForDispose && requestFields.type !== "snapshot") {
			throw new Error("Kernel is shutting down");
		}

		const prev = this.executionQueue;
		let resolveNext: () => void = () => {};
		this.executionQueue = new Promise<void>((r) => {
			resolveNext = r;
		});
		await prev;

		const started = Date.now();
		let executionTimeout: ReturnType<typeof globalThis.setTimeout> | undefined;
		try {
			await this.waitForActiveExecutionToClearForReuse(opts.signal);
			if (opts.signal?.aborted) {
				return { stdout: "", stderr: "", status: "aborted", durationMs: Date.now() - started };
			}
			if ((this.state as string) === "shutdown") {
				throw new Error("Kernel has been shut down");
			}
			if (
				idleAttempt?.committed ||
				idleAttempt?.parked ||
				this.idleShutdown?.committed ||
				this.isParkedForIdle ||
				(!opts.protocolRepair && this.idleParkReason && (this.state !== "running" || this.startStale(generation)))
			) {
				throw new Error(IDLE_SHUTDOWN_RETRY);
			}
			// A repair started while this request was queued or busy-waiting: release
			// the slot so the repair's own restore can run, then requeue behind it.
			if (this.protocolRepairPromise && !opts.protocolRepair) {
				resolveNext();
				await this.waitForProtocolRepair(opts.signal);
				return this.enqueueRequest(requestFields, code, opts, executionTimeoutMs);
			}
			if (requestFields.type === "snapshot" && !this.prepareSnapshotWrite()) {
				return {
					stdout: "",
					stderr: "",
					status: "aborted",
					durationMs: Date.now() - started,
					snapshotSkipped: true,
				};
			}
			if (executionTimeoutMs === undefined) {
				return await this.executeInner(requestFields, code, opts, started);
			}

			const controller = new AbortController();
			executionTimeout = globalThis.setTimeout(() => controller.abort(), executionTimeoutMs);
			executionTimeout.unref?.();
			const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
			return await this.executeInner(requestFields, code, { ...opts, signal }, started);
		} finally {
			if (executionTimeout) globalThis.clearTimeout(executionTimeout);
			resolveNext();
		}
	}

	private async executeInner(
		requestFields: Record<string, unknown> & { type: string },
		code: string,
		opts: ExecuteOptions,
		started: number,
	): Promise<InternalExecuteResult> {
		const maxChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
		const requestId = uuid();

		if (opts.signal?.aborted) {
			return { stdout: "", stderr: "", status: "aborted", durationMs: Date.now() - started };
		}
		if (this.activeExecution) {
			throw new Error("Kernel already has an active execution");
		}

		const result = createDeferred<InternalExecuteResult>();
		const execution: ActiveExecution = {
			requestId,
			code,
			started,
			maxChars,
			opts,
			toolCalls: new AbortController(),
			calls: [],
			stdout: "",
			stderr: "",
			stdoutTruncated: false,
			stderrTruncated: false,
			fullStreams: opts.captureFullOutput
				? { stdout: { chunks: [], chars: 0, cut: false }, stderr: { chunks: [], chars: 0, cut: false } }
				: undefined,
			diffs: [],
			attachments: [],
			sentAgentMessages: [],
			backgroundOutput: opts.internal ? "" : this.pendingBackgroundOutput,
			backgroundOutputTruncated: !opts.internal && this.pendingBackgroundOutputTruncated,
			status: "ok",
			settled: false,
			resolve: result.resolve,
			reject: result.reject,
		};
		if (!opts.internal) {
			this.pendingBackgroundOutput = "";
			this.pendingBackgroundOutputTruncated = false;
		}
		let abortTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
		const clearAbortTimer = () => {
			if (abortTimer) {
				globalThis.clearTimeout(abortTimer);
				abortTimer = undefined;
			}
		};
		const forceAbort = () => {
			if (this.activeExecution !== execution) {
				return;
			}
			execution.status = "aborted";
			// The execution stays active until its done event arrives; clearing it
			// early would let a new cell race the interrupted one (see busy-after-interrupt).
			this.resolveExecution(execution, { clearActive: false });
		};
		const onAbort = () => {
			execution.toolCalls.abort(KERNEL_CELL_INTERRUPTED);
			void this.interrupt().catch(() => undefined);
			clearAbortTimer();
			abortTimer = globalThis.setTimeout(forceAbort, KERNEL_ABORT_GRACE_MS);
			if (abortTimer && typeof abortTimer === "object" && "unref" in abortTimer) {
				abortTimer.unref();
			}
		};

		try {
			this.activeExecution = execution;
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			if (opts.signal?.aborted) {
				onAbort();
			}
			if (!opts.internal) {
				this.lastCellCode = code;
			}
			try {
				const writeState = this.snapshotWrite;
				if (requestFields.type === "execute" && !opts.internal) {
					execution.markUserCellSent = () => {
						if (
							this.snapshotWrite === writeState &&
							writeState.kind !== "unrestored" &&
							writeState.userCellSent === false
						) {
							writeState.userCellSent = true;
						}
					};
				}
				const sendPromise = this.writeLine({ ...requestFields, id: requestId });
				void sendPromise.then(execution.markUserCellSent, () => undefined);
				await Promise.race([sendPromise, result.promise.then(() => undefined)]);
				if (this.activeExecution === execution && execution.status !== "aborted") {
					await sendPromise;
				}
			} catch (error) {
				if (this.activeExecution === execution) {
					this.activeExecution = undefined;
					execution.toolCalls.abort();
				}
				const attempt = this.idleShutdown;
				if (attempt && !attempt.declined && childHasExited(attempt.child)) {
					this.retainBackgroundOutput(execution);
					throw new Error(IDLE_SHUTDOWN_RETRY);
				}
				throw error instanceof Error ? error : new Error(String(error));
			}
			return await result.promise;
		} finally {
			clearAbortTimer();
			opts.signal?.removeEventListener("abort", onAbort);
		}
	}

	private appendBackgroundOutput(text: string): void {
		if (!text) return;
		if (!this.activeExecution) this.resetIdleShutdownTimer();
		const execution = this.activeExecution;
		if (execution) {
			if (execution.backgroundOutput.length >= MAX_BACKGROUND_OUTPUT_CHARS) {
				execution.backgroundOutputTruncated = true;
				return;
			}
			execution.backgroundOutput += text;
			if (execution.backgroundOutput.length > MAX_BACKGROUND_OUTPUT_CHARS) {
				execution.backgroundOutput = execution.backgroundOutput.slice(0, MAX_BACKGROUND_OUTPUT_CHARS);
				execution.backgroundOutputTruncated = true;
			}
			return;
		}
		if (this.pendingBackgroundOutput.length >= MAX_BACKGROUND_OUTPUT_CHARS) {
			this.pendingBackgroundOutputTruncated = true;
			return;
		}
		this.pendingBackgroundOutput += text;
		if (this.pendingBackgroundOutput.length > MAX_BACKGROUND_OUTPUT_CHARS) {
			this.pendingBackgroundOutput = this.pendingBackgroundOutput.slice(0, MAX_BACKGROUND_OUTPUT_CHARS);
			this.pendingBackgroundOutputTruncated = true;
		}
	}

	private finishActiveExecution(execution: ActiveExecution): void {
		if (this.activeExecution !== execution) {
			return;
		}
		this.resolveExecution(execution, { clearActive: true });
	}

	private resolveExecution(execution: ActiveExecution, options: { clearActive: boolean }): void {
		execution.toolCalls.abort(KERNEL_CELL_ENDED);
		const didClearActive = options.clearActive && this.activeExecution === execution;
		if (options.clearActive && this.activeExecution === execution) {
			this.activeExecution = undefined;
		}
		if (!execution.settled) {
			execution.settled = true;
			this.completedExecutions += 1;
			if (execution.opts.onLateSentAgentMessage) {
				this.registerLateSentAgentMessageHandler(execution.requestId, execution.opts.onLateSentAgentMessage);
			}

			let stdout = execution.stdout;
			let stderr = execution.stderr;
			const rawResult = execution.result;
			let status = execution.status;
			if (execution.stdoutTruncated) stdout += `\n[... output truncated at ${execution.maxChars} chars ...]`;
			if (execution.stderrTruncated) stderr += `\n[... output truncated at ${execution.maxChars} chars ...]`;
			const truncatesResult = rawResult !== undefined && rawResult.length > execution.maxChars;
			const result = truncatesResult
				? `${rawResult.slice(0, execution.maxChars)}\n[... output truncated at ${execution.maxChars} chars ...]`
				: rawResult;
			const fullStreams = execution.fullStreams;
			// Hand off the captured chunks once; they must not change after a forced abort resolves.
			execution.fullStreams = undefined;
			const fullOutput =
				fullStreams && (execution.stdoutTruncated || execution.stderrTruncated || truncatesResult)
					? () => {
							const cutStreams: string[] = [];
							if (fullStreams.stdout.cut) cutStreams.push("stdout");
							if (fullStreams.stderr.cut) cutStreams.push("stderr");
							if (rawResult !== undefined && rawResult.length > MAX_ARCHIVE_STREAM_CHARS)
								cutStreams.push("result");
							return {
								stdout: fullStreams.stdout.chunks.join(""),
								stderr: fullStreams.stderr.chunks.join(""),
								result:
									rawResult === undefined ? undefined : archivePrefix(rawResult, MAX_ARCHIVE_STREAM_CHARS),
								cutStreams,
							};
						}
					: undefined;

			if (execution.opts.signal?.aborted) status = "aborted";

			let backgroundOutput = execution.backgroundOutput;
			if (execution.backgroundOutputTruncated) {
				backgroundOutput += `\n[... background output truncated at ${MAX_BACKGROUND_OUTPUT_CHARS} chars ...]`;
			}

			execution.resolve({
				calls: execution.calls.map((call) => ({ ...call })),
				stdout,
				stderr,
				result,
				...(fullOutput ? { fullOutput } : {}),
				diffs: execution.diffs.length > 0 ? execution.diffs : undefined,
				attachments: execution.attachments.length > 0 ? execution.attachments : undefined,
				sentAgentMessages: execution.sentAgentMessages.length > 0 ? execution.sentAgentMessages : undefined,
				backgroundOutput: backgroundOutput.length > 0 ? backgroundOutput : undefined,
				error: execution.error,
				status,
				durationMs: Date.now() - execution.started,
				doneFields: execution.doneFields,
				...(execution.terminate ? { terminate: true } : {}),
			});
		}
		if (didClearActive) {
			if (!this.pendingRequests) this.resetIdleShutdownTimer();
			this.notifyActiveExecutionIdle();
		}
	}

	private dispatchLateSentAgentMessage(requestId: string | undefined, value: unknown): boolean {
		const sentAgentMessage = parseSentAgentMessage(value);
		if (!sentAgentMessage || !requestId) {
			return false;
		}
		const handler = this.lateSentAgentMessageHandlers.get(requestId);
		if (!handler) {
			return false;
		}
		this.lateSentAgentMessageHandlers.delete(requestId);
		this.lateSentAgentMessageHandlers.set(requestId, handler);
		handler(sentAgentMessage);
		return true;
	}

	private registerLateSentAgentMessageHandler(
		requestId: string,
		handler: (message: KernelSentAgentMessage) => void,
	): void {
		this.lateSentAgentMessageHandlers.set(requestId, handler);
		while (this.lateSentAgentMessageHandlers.size > MAX_LATE_SENT_AGENT_MESSAGE_HANDLERS) {
			const oldestRequestId = this.lateSentAgentMessageHandlers.keys().next().value;
			if (oldestRequestId === undefined) {
				break;
			}
			this.lateSentAgentMessageHandlers.delete(oldestRequestId);
		}
	}

	private rejectActiveExecution(error: Error): void {
		const execution = this.activeExecution;
		if (!execution) {
			return;
		}
		this.activeExecution = undefined;
		execution.toolCalls.abort();
		execution.reject(error);
		this.notifyActiveExecutionIdle();
	}

	private notifyActiveExecutionIdle(): void {
		for (const resolve of this.activeExecutionIdleWaiters) {
			resolve();
		}
		this.activeExecutionIdleWaiters.clear();
	}

	private waitForActiveExecutionToClear(signal: AbortSignal | undefined, timeoutMs: number): Promise<boolean> {
		if (!this.activeExecution) {
			return Promise.resolve(true);
		}
		return new Promise<boolean>((resolve) => {
			let settled = false;
			let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
			const finish = (cleared: boolean) => {
				if (settled) {
					return;
				}
				settled = true;
				if (timeout) {
					globalThis.clearTimeout(timeout);
				}
				this.activeExecutionIdleWaiters.delete(onIdle);
				signal?.removeEventListener("abort", onAbort);
				resolve(cleared);
			};
			const onIdle = () => finish(true);
			const onAbort = () => finish(false);
			this.activeExecutionIdleWaiters.add(onIdle);
			signal?.addEventListener("abort", onAbort, { once: true });
			timeout = globalThis.setTimeout(() => finish(false), timeoutMs);
			if (timeout && typeof timeout === "object" && "unref" in timeout) {
				timeout.unref();
			}
		});
	}

	private async waitForActiveExecutionToClearForReuse(signal?: AbortSignal): Promise<void> {
		const started = Date.now();
		while (this.activeExecution && Date.now() - started < KERNEL_BUSY_REUSE_WAIT_MS) {
			if ((this.state as string) === "shutdown") {
				throw new Error("Kernel has been shut down");
			}
			void this.interrupt().catch(() => undefined);
			const remaining = KERNEL_BUSY_REUSE_WAIT_MS - (Date.now() - started);
			const cleared = await this.waitForActiveExecutionToClear(
				signal,
				Math.max(1, Math.min(KERNEL_BUSY_INTERRUPT_INTERVAL_MS, remaining)),
			);
			if (cleared || signal?.aborted) {
				return;
			}
		}
		if (this.activeExecution) {
			throw new KernelBusyAfterInterruptError();
		}
	}

	private isHostRequestAbortError(error: unknown, signal: AbortSignal): boolean {
		if (!signal.aborted) return false;
		if (error === signal.reason) return true;
		return error instanceof Error && (error.name === "AbortError" || error.message === "Tool call aborted");
	}

	private cancelHostRequest(requestId: string): void {
		const controller = this.inFlightHostRequestAborts.get(requestId);
		if (!controller) return;
		this.inFlightHostRequestAborts.delete(requestId);
		controller.abort(HOST_REQUEST_CANCELLED);
	}

	private startHostRequest(requestId: string, data: unknown, cellId: unknown): void {
		if (this.handledHostRequestIds.has(requestId)) {
			return;
		}
		this.handledHostRequestIds.add(requestId);
		while (this.handledHostRequestIds.size > MAX_HANDLED_HOST_REQUEST_IDS) {
			const oldest = this.handledHostRequestIds.values().next().value;
			if (oldest === undefined) break;
			this.handledHostRequestIds.delete(oldest);
		}

		const generation = this.startGeneration;
		const requestAbort = new AbortController();
		this.inFlightHostRequestAborts.set(requestId, requestAbort);
		const task = (async () => {
			try {
				const result = await this.handleHostRequest(data, cellId, requestAbort.signal);
				if (this.startStale(generation) || requestAbort.signal.aborted) return;
				try {
					await this.writeLine({ type: "host_reply", id: requestId, data: { status: "ok", result } });
				} catch (replyError) {
					this.appendKernelDiagnostic(
						`failed to send host request ok reply for ${requestId}: ${errorMessage(replyError)}`,
					);
				}
			} catch (error) {
				if (this.startStale(generation)) return;
				if (!this.isHostRequestAbortError(error, requestAbort.signal)) {
					this.appendKernelDiagnostic(`host request failed for ${requestId}: ${errorMessage(error)}`);
				}
				if (requestAbort.signal.aborted) return;
				try {
					await this.writeLine({
						type: "host_reply",
						id: requestId,
						data: { status: "error", error: errorMessage(error) },
					});
				} catch (replyError) {
					this.appendKernelDiagnostic(
						`failed to send host request error reply for ${requestId}: ${errorMessage(replyError)}`,
					);
				}
			} finally {
				this.inFlightHostRequestAborts.delete(requestId);
			}
		})();
		this.inFlightHostRequests.add(task);
		this.resetIdleShutdownTimer();
		void task.finally(() => {
			if (this.inFlightHostRequests.delete(task) && !this.startStale(generation)) this.resetIdleShutdownTimer();
		});
	}

	private async handleHostRequest(
		data: unknown,
		cellId: unknown,
		requestAbortSignal: AbortSignal,
	): Promise<Record<string, unknown>> {
		if (!isRecord(data)) {
			throw new Error("host request payload must be an object");
		}
		if (typeof data.type !== "string" || data.type.length === 0) {
			throw new Error("host request payload must have a string type");
		}

		const handler = this.options.hostHandlers?.[data.type];
		if (!handler) {
			throw new Error(`host request type "${data.type}" is not available in this session`);
		}
		// Tag the request with the cell that triggered it. A blocking call is still
		// the in-flight execution; detached spawns (asyncio.create_task) fire after
		// the scheduling cell goes idle, so fall back to that last cell's source.
		const cellSourceCode = capCellSourceCode(this.activeExecution?.code ?? this.lastCellCode);
		const active = this.activeExecution;
		const requestSignal =
			active && active.requestId === cellId && !active.opts.internal && !this.teardownInFlight
				? AbortSignal.any([active.toolCalls.signal, requestAbortSignal])
				: undefined;
		const cell =
			active && requestSignal
				? {
						toolCallId: active.opts.toolCallId ?? active.requestId,
						calls: active.calls,
						signal: active.toolCalls.signal,
						requestSignal,
						terminate: () => {
							if (!requestSignal.aborted) active.terminate = true;
						},
					}
				: undefined;
		return handler({ ...data, cellSourceCode }, cell, requestAbortSignal);
	}

	private async interrupt(requestId = this.activeExecution?.requestId): Promise<void> {
		if (!requestId) return;
		await this.writeLine({ type: "interrupt", id: requestId });
	}

	private cleanupResources(killSignal: NodeJS.Signals | null = "SIGTERM", preserveBackgroundOutput = false): void {
		this.startGeneration++; // any teardown invalidates in-flight starts
		this.clearIdleShutdownTimer();
		this.idleShutdown?.finish();
		this.clearSnapshotTimer();
		this.lateSentAgentMessageHandlers.clear();
		this.pendingDoneWaiters.clear();
		for (const controller of this.inFlightHostRequestAborts.values()) {
			controller.abort();
		}
		this.inFlightHostRequestAborts.clear();
		// Teardown kills the handles with the kernel, so owed continuations
		// waiting on them must hear the settlement once before it is lost. A
		// host callback failure must not abort the kernel teardown.
		if (this.backgroundBashHandles.size > 0) {
			this.backgroundBashHandles.clear();
			try {
				this.options.onBackgroundWorkSettled?.();
			} catch (error) {
				// The settlement already happened on the map; teardown continues.
				this.appendKernelDiagnostic(`background work settled callback failed: ${errorMessage(error)}`);
			}
		}
		if (!preserveBackgroundOutput) {
			this.pendingBackgroundOutput = "";
			this.pendingBackgroundOutputTruncated = false;
		}
		this.rejectActiveExecution(new Error("Kernel has been shut down"));
		const child = this.child;
		this.child = undefined;
		this.readyDeferred = undefined;
		if (child) {
			child.stdin?.destroy();
			child.stdout?.destroy();
			// An exited child keeps its stderr: the post-exit drain owns it, and
			// destroying here would drop its buffered last words. A still-alive
			// child may ignore the kill signal and never emit 'exit', so that
			// drain would never run — destroy now to bound the pipe's lifetime.
			if (child.exitCode === null && child.signalCode === null) {
				child.stderr?.destroy();
			}
			const pid = child.pid;
			let signaled = false;
			if (killSignal) {
				try {
					signaled = child.kill(killSignal);
				} catch {
					// The kernel has already exited.
				}
			}
			// Inactive only when the signal proved the pid still named our un-reaped child.
			if (pid !== undefined && signaled) recordOrphanProcessState(pid, false);
			// A killed/crashed kernel cannot run its own shutdown hook, so the host
			// reaps the bash() process groups it journaled under this kernel pid.
			if (pid !== undefined) reapKernelOrphanProcesses(pid);
		}
		this.startPromise = undefined;
	}

	private async waitForKernelExit(): Promise<void> {
		const child = this.child;
		if (!child) return;
		if (child.exitCode !== null || child.signalCode !== null) return;
		await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	}

	private async waitForHostRequestsToSettle(tasks: Promise<void>[], timeoutMs: number): Promise<void> {
		let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
		const timeoutPromise = new Promise<"timeout">((resolve) => {
			timeout = globalThis.setTimeout(() => resolve("timeout"), timeoutMs);
			if (timeout && typeof timeout === "object" && "unref" in timeout) {
				timeout.unref();
			}
		});

		const result = await Promise.race([Promise.allSettled(tasks).then(() => "settled" as const), timeoutPromise]);
		if (timeout) {
			globalThis.clearTimeout(timeout);
		}
		if (result === "timeout") {
			this.appendKernelDiagnostic(
				`timed out waiting ${timeoutMs}ms for ${tasks.length} host request task(s) during shutdown`,
			);
		}
	}

	/** Resolves true when this call performed the cleanup (false: a concurrent teardown won; a joiner's options are ignored - the first caller's policy wins). */
	async shutdown(opts: KernelShutdownOptions = {}): Promise<boolean> {
		const inFlightShutdown = this.gracefulShutdownPromise;
		if (inFlightShutdown) {
			await inFlightShutdown;
			return false;
		}

		this.teardownInFlight++;
		this.clearIdleShutdownTimer();
		this.supersedeProtocolRepair();
		const operation = this.performShutdown(opts);
		this.gracefulShutdownPromise = operation;
		try {
			return await operation;
		} finally {
			this.teardownInFlight--;
			if (this.gracefulShutdownPromise === operation) this.gracefulShutdownPromise = undefined;
		}
	}

	private async performShutdown(opts: KernelShutdownOptions): Promise<boolean> {
		this.activeExecution?.toolCalls.abort();
		if (this.idleShutdown) await this.idleShutdown.reply;
		if (this.idleShutdown?.committed) await this.idleShutdown.promise;
		else this.idleShutdown?.finish();
		if (this.state === "shutdown") {
			liveKernels.delete(this);
			if (this.gracefulShutdownGeneration === this.startGeneration) return false;
			this.cleanupResources();
			return true;
		}
		// Captured before any await: teardowns and newer starts bump the counter.
		const generation = this.startGeneration;
		this.gracefulShutdownGeneration = generation;

		let shutdownTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
		let doneWaiterId: string | undefined;
		let performedCleanup = false;
		try {
			if (opts.snapshot) {
				await this.flushSnapshotForDispose();
				if (this.startStale(generation)) return false;
			}
			// Protocol shutdown closes MCP servers and kills live bash() process groups a bare hard-kill would leak.
			const protocolShutdownAvailable = this.state === "running";
			this.state = "shutdown";
			liveKernels.delete(this);
			if (opts.drainHostRequests) {
				const inFlightHostRequests = [...this.inFlightHostRequests];
				if (inFlightHostRequests.length > 0) {
					await this.waitForHostRequestsToSettle(inFlightHostRequests, HOST_REQUEST_SHUTDOWN_TIMEOUT_MS);
				}
			}
			if (
				protocolShutdownAvailable &&
				!this.startStale(generation) &&
				this.child?.stdin &&
				!this.child.stdin.destroyed
			) {
				const requestId = uuid();
				doneWaiterId = requestId;
				const doneReply = new Promise<void>((resolve) => {
					this.pendingDoneWaiters.set(requestId, () => resolve());
				});
				const shutdownDeadline = new Promise<never>((_resolve, reject) => {
					shutdownTimer = globalThis.setTimeout(
						() => reject(new Error(`Kernel did not shut down within ${KERNEL_SHUTDOWN_TIMEOUT_MS}ms`)),
						KERNEL_SHUTDOWN_TIMEOUT_MS,
					);
					shutdownTimer.unref?.();
				});
				const send = this.writeLine({ type: "shutdown", id: requestId });
				send.catch(() => undefined);
				const kernelExit = this.waitForKernelExit();
				const gracefulReply = Promise.all([send, doneReply]);
				gracefulReply.catch(() => undefined);
				await Promise.race([gracefulReply, kernelExit, shutdownDeadline]);
				await Promise.race([kernelExit, shutdownDeadline]);
			}
		} catch (error) {
			this.appendKernelDiagnostic(
				`graceful shutdown failed (killing instead): ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			if (shutdownTimer) globalThis.clearTimeout(shutdownTimer);
			if (doneWaiterId) this.pendingDoneWaiters.delete(doneWaiterId);
			if (this.gracefulShutdownGeneration === generation) this.gracefulShutdownGeneration = undefined;
			if (!this.startStale(generation)) {
				this.state = "shutdown";
				liveKernels.delete(this);
				this.cleanupResources();
				performedCleanup = true;
			}
		}

		return performedCleanup;
	}

	async restart(): Promise<void> {
		// A final dispose flush owns the queue tail. Taking a slot now and joining
		// the in-flight shutdown would deadlock: the flush's snapshot waits on our
		// slot while we wait on the flush's shutdown.
		if (this.flushingSnapshotForDispose) {
			throw new Error("Kernel is shutting down");
		}
		this.resetIdleShutdownTimer();
		this.pendingRequests++;
		const prev = this.executionQueue;
		let resolveNext: () => void = () => {};
		this.executionQueue = new Promise<void>((r) => {
			resolveNext = r;
		});
		await prev;

		try {
			const performedCleanup = await this.shutdown();
			if (!performedCleanup) return;
			if (this.idleParkReason || this.idleRestoreNotice) {
				this.idleParkReason = undefined;
				this.idleRestoreNotice = undefined;
				this.pendingRestore = false;
				this.pendingRebootstrap = false;
			}
			// Explicit restart still starts fresh. If it bypasses restore, retain the old pair before saving new work.
			this.snapshotWrite = this.pendingRestore
				? { kind: "unrestored" }
				: { kind: "failed", reason: "The Python kernel was restarted without restoring.", userCellSent: false };
			this.state = "idle";
			this.kernelStderr = "";
			await this.start();
		} finally {
			this.pendingRequests--;
			this.resetIdleShutdownTimer();
			resolveNext();
		}
	}

	async kill(): Promise<void> {
		this.supersedeProtocolRepair();
		this.state = "shutdown";
		liveKernels.delete(this);
		this.cleanupResources("SIGKILL");
	}

	/**
	 * Serialize the user namespace to disk (best-effort, per-variable). No-op when
	 * the kernel isn't running or no snapshot target was configured. Never throws.
	 */
	async snapshotState(): Promise<SnapshotResult | null> {
		return this.captureSnapshot();
	}

	/** Persist the namespace, then remove variables above the per-variable cap. */
	async pruneOversizedVariables(): Promise<SnapshotResult | null> {
		return this.captureSnapshot({ executionTimeoutMs: SNAPSHOT_EXECUTION_TIMEOUT_MS, pruneOversized: true });
	}

	private prepareSnapshotWrite(): boolean {
		const cfg = this.options.snapshot;
		const state = this.snapshotWrite;
		if (!cfg || state.kind === "unrestored" || state.userCellSent === false) return false;
		if (state.userCellSent === undefined) return true;
		const keepOriginal = state.kind === "ready";

		const id = uuid();
		const payload = unrestoredPath(cfg.path, id);
		const manifest = unrestoredPath(cfg.manifestPath, id);
		let keptPayload = false;
		try {
			if (existsSync(payload) || existsSync(manifest)) throw new Error("Recovery destination already exists");
			keptPayload = keepSnapshotFile(cfg.path, payload, keepOriginal);
			keepSnapshotFile(cfg.manifestPath, manifest, keepOriginal);
		} catch (error) {
			const action = keepOriginal ? "keep the previous Python snapshot" : "move the previous Python snapshot aside";
			this.appendKernelDiagnostic(`Could not ${action}; not saving: ${errorMessage(error)}`);
			if (keptPayload) {
				try {
					if (keepOriginal) rmSync(payload);
					else renameSync(payload, cfg.path);
				} catch (rollbackError) {
					const undo = keepOriginal ? `remove ${payload}` : `move ${payload} back to ${cfg.path}`;
					this.appendKernelDiagnostic(`Could not ${undo}; not saving: ${errorMessage(rollbackError)}`);
				}
			}
			return false;
		}
		this.snapshotWrite = keepOriginal ? { kind: "ready", restored: state.restored } : { kind: "ready" };
		return true;
	}

	private async captureSnapshot(
		options: { executionTimeoutMs?: number; pruneOversized?: boolean } = {},
	): Promise<SnapshotResult | null> {
		const cfg = this.options.snapshot;
		if (!cfg || !this.isRunning) return null;
		try {
			const r = await this.enqueueRequest(
				{
					type: "snapshot",
					path: cfg.path,
					manifest_path: cfg.manifestPath,
					max_bytes: cfg.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES,
					max_variable_bytes: cfg.maxVariableBytes ?? DEFAULT_SNAPSHOT_MAX_VARIABLE_BYTES,
					prune_oversized: options.pruneOversized ?? false,
				},
				"",
				{ internal: true },
				options.executionTimeoutMs,
			);
			if (r.snapshotSkipped) return null;
			if (r.status !== "ok" || !r.doneFields) {
				this.appendKernelDiagnostic(
					`state snapshot ${r.status === "aborted" ? "timed out" : "failed"}: ${r.error?.evalue ?? r.stderr}`,
				);
				return null;
			}
			const pruned = asStringArray(r.doneFields.pruned);
			return {
				saved: asStringArray(r.doneFields.saved),
				skipped: asReasonArray(r.doneFields.skipped),
				pruned: pruned.length > 0 ? pruned : undefined,
				bytes: typeof r.doneFields.bytes === "number" ? r.doneFields.bytes : 0,
				path: cfg.path,
			};
		} catch (error) {
			this.appendKernelDiagnostic(`state snapshot error: ${errorMessage(error)}`);
			return null;
		}
	}

	/**
	 * Revive a previously snapshotted namespace into the kernel. Call right after
	 * start() and before the runtime bootstrap, which then refreshes live handles
	 * (rlm, skills) over anything restored. Never throws.
	 */
	async restoreState(): Promise<RestoreResult | null> {
		return this.performRestore(false);
	}

	get lastRestoreResult(): RestoreResult | undefined {
		return this.snapshotWrite.kind === "ready" ? this.snapshotWrite.restored : undefined;
	}

	get lastRestoreFailure(): string | undefined {
		return this.snapshotWrite.kind === "failed" ? this.snapshotWrite.reason : undefined;
	}

	/** Repair restores bypass the repair gate and are bounded so a stalled kernel cannot wedge it. */
	private async performRestore(protocolRepair: boolean): Promise<RestoreResult | null> {
		const cfg = this.options.snapshot;
		if (!cfg) return null;
		// Before the attempt, so a failed or timed-out restore still arms the skip;
		// repair retries (reprovision after a failed first restore) keep the non-repair stat.
		if (!protocolRepair) this.restoredManifestStat = manifestStatOf(cfg.manifestPath);
		let attempt: SnapshotWriteState = { kind: "unrestored" };
		this.snapshotWrite = attempt;
		const fail = (reason: string): null => {
			// A replacement or a newer attempt now owns the write state.
			if (this.snapshotWrite === attempt) {
				this.snapshotWrite = { kind: "failed", reason, userCellSent: false };
				if (!protocolRepair) this.pendingRestore = true;
			}
			return null;
		};
		try {
			await this.start();
			this.snapshotWrite = attempt = { kind: "unrestored" };
			const r = await this.enqueueRequest(
				{ type: "restore", path: cfg.path },
				"",
				{ internal: true, protocolRepair },
				protocolRepair ? REPAIR_STEP_TIMEOUT_MS : RESTORE_EXECUTION_TIMEOUT_MS,
			);
			if (r.status !== "ok" || !r.doneFields) {
				const reason =
					r.status === "aborted" ? "Restore timed out." : r.error?.evalue || r.stderr || "Restore failed.";
				this.appendKernelDiagnostic(`state restore failed: ${reason}`);
				return fail(reason);
			}
			if (this.snapshotWrite !== attempt) return null;
			const restored = {
				restored: asStringArray(r.doneFields.restored),
				failed: asReasonArray(r.doneFields.failed),
				path: cfg.path,
			};
			this.pendingRestore = false;
			this.snapshotWrite = restored.failed.length
				? { kind: "ready", restored, userCellSent: false }
				: { kind: "ready", restored };
			return restored;
		} catch (error) {
			const reason = errorMessage(error);
			this.appendKernelDiagnostic(`state restore error: ${reason}`);
			return fail(reason);
		}
	}

	/**
	 * Skip a redundant snapshot from bootstrap. The write state, not this skip, protects
	 * an unrestored snapshot. Arm after bootstrap so its execution has already settled.
	 */
	markRestoredNamespaceFresh(): void {
		if (this.restoredManifestStat === undefined) return; // no attempted non-repair restore to match
		this.restoredNamespaceSkip = {
			manifestStat: this.restoredManifestStat,
			completedExecutions: this.completedExecutions,
		};
		this.restoredManifestStat = undefined;
	}

	/** Live user-defined top-level names, or null if the kernel isn't running. Never throws. */
	async listNamespaceNames(signal?: AbortSignal): Promise<string[] | null> {
		if (!this.isRunning) return null;
		try {
			const r = await this.enqueueRequest({ type: "list_names" }, "", { internal: true, signal });
			if (r.status !== "ok" || !r.doneFields) {
				this.appendKernelDiagnostic(`namespace listing failed: ${r.error?.evalue ?? r.stderr}`);
				return null;
			}
			return asStringArray(r.doneFields.names);
		} catch (error) {
			this.appendKernelDiagnostic(`namespace listing error: ${errorMessage(error)}`);
			return null;
		}
	}

	async readScratchIndex(signal?: AbortSignal): Promise<ScratchIndex | null> {
		if (!this.isRunning) return null;
		try {
			const r = await this.enqueueRequest({ type: "read_scratch_index" }, "", { internal: true, signal });
			if (r.status !== "ok" || !r.doneFields) throw new Error(r.error?.evalue ?? r.stderr);
			const { entries, total, index_status: status } = r.doneFields;
			if (
				(status !== "ok" && status !== "absent" && status !== "ignored") ||
				(status !== "ok" && total !== 0) ||
				!Array.isArray(entries) ||
				typeof total !== "number" ||
				!Number.isSafeInteger(total) ||
				total < 0 ||
				entries.length !== Math.min(20, total) ||
				!entries.every(
					(e): e is [string, string] =>
						Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "string",
				)
			)
				throw new Error("invalid scratch_index response");
			return { entries, total, status };
		} catch (error) {
			this.appendKernelDiagnostic(`scratch_index read failed: ${errorMessage(error)}`);
			return null;
		}
	}

	private clearIdleShutdownTimer(): void {
		clearTimeout(this.idleShutdownTimer);
		this.idleShutdownTimer = undefined;
	}

	private resetIdleShutdownTimer(): void {
		this.clearIdleShutdownTimer();
		if (!this.idleShutdownMs || !this.idleShutdownSupported || !this.options.snapshot) return;
		if (!this.isRunning || this.teardownInFlight > 0) return;
		this.scheduleIdleShutdown(Date.now() + this.idleShutdownMs);
	}

	private scheduleIdleShutdown(deadline: number): void {
		this.idleShutdownTimer = globalThis.setTimeout(
			() => {
				this.idleShutdownTimer = undefined;
				if (Date.now() < deadline) {
					this.scheduleIdleShutdown(deadline);
					return;
				}
				const child = this.child;
				if (!child || !this.isRunning || this.teardownInFlight > 0) return;
				if (!this.canParkKernel()) return;
				if (!this.prepareSnapshotWrite()) return this.resetIdleShutdownTimer();
				this.clearSnapshotTimer();
				this.requestIdleShutdown(child);
			},
			Math.min(MAX_TIMER_DELAY_MS, Math.ceil(deadline - Date.now())),
		);
		this.idleShutdownTimer.unref?.();
	}

	private canParkKernel(): boolean {
		return (
			!this.idleShutdown &&
			!this.idleRestoreNotice &&
			!this.activeExecution &&
			this.pendingRequests === 0 &&
			this.inFlightHostRequests.size === 0 &&
			!this.hasBackgroundWork &&
			!this.protocolRepairPromise &&
			this.snapshotWrite.kind === "ready" &&
			this.snapshotWrite.userCellSent !== false &&
			!this.pendingRebootstrap
		);
	}

	private requestIdleShutdown(child: ChildProcess): void {
		const cfg = this.options.snapshot;
		if (!cfg) return;
		const requestId = uuid();
		const reply = createDeferred<void>();
		const wait = createDeferred<void>();
		const exited = createDeferred<void>();
		let timer = globalThis.setTimeout(() => {
			// Interrupt like a debounced snapshot, without killing the child. Keep
			// the reply handler: a save already committing can still finish.
			void this.interrupt(requestId).catch(() => undefined);
			attempt.promise = undefined;
			this.logIdleShutdownDecline(`no reply within ${SNAPSHOT_EXECUTION_TIMEOUT_MS}ms`);
			reply.resolve();
			wait.resolve();
		}, SNAPSHOT_EXECUTION_TIMEOUT_MS);
		timer.unref?.();
		const attempt: NonNullable<ReplKernelManager["idleShutdown"]> = {
			child,
			committed: false,
			declined: false,
			parked: false,
			reply: reply.promise,
			promise: wait.promise,
			waitForFinalReply: (code, signal) => {
				clearTimeout(timer);
				attempt.promise = exited.promise;
				timer = globalThis.setTimeout(() => this.finishIdleCrash(child, code, signal), KERNEL_SHUTDOWN_TIMEOUT_MS);
				timer.unref?.();
			},
			finish: () => {
				clearTimeout(timer);
				this.pendingDoneWaiters.delete(requestId);
				this.idleShutdown = undefined;
				reply.resolve();
				wait.resolve();
				exited.resolve();
				this.resetIdleShutdownTimer();
			},
		};
		this.idleShutdown = attempt;
		this.pendingDoneWaiters.set(requestId, (response) => {
			if (response.status !== "ok") {
				attempt.declined = true;
				this.logIdleShutdownDecline(typeof response.reason === "string" ? response.reason : "no acknowledgement");
				// Keep the attempt through the rest of this stdout chunk in case it is corrupt.
				queueMicrotask(() => {
					if (this.idleShutdown === attempt && !childHasExited(child)) attempt.finish();
				});
				return;
			}
			clearTimeout(timer);
			attempt.committed = true;
			attempt.promise = exited.promise;
			timer = globalThis.setTimeout(() => this.finishIdlePark("timed-out"), KERNEL_SHUTDOWN_TIMEOUT_MS);
			timer.unref?.();
			reply.resolve();
			this.rejectLateIdleExecution();
			if (childHasExited(child) && this.state === "running") this.finishIdlePark();
		});
		void this.writeLine({
			type: "idle_shutdown",
			id: requestId,
			path: cfg.path,
			manifest_path: cfg.manifestPath,
			max_bytes: cfg.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES,
			max_variable_bytes: cfg.maxVariableBytes ?? DEFAULT_SNAPSHOT_MAX_VARIABLE_BYTES,
		}).catch((error) => {
			if (this.idleShutdown !== attempt || attempt.committed || childHasExited(child)) return;
			this.logIdleShutdownDecline(errorMessage(error));
			attempt.finish();
		});
	}

	private rejectLateIdleExecution(): void {
		// A cell admitted after the deadline may be in the old child's input pipe.
		if (this.activeExecution) this.retainBackgroundOutput(this.activeExecution);
		this.rejectActiveExecution(new Error(IDLE_SHUTDOWN_RETRY));
	}

	private retainBackgroundOutput(execution: ActiveExecution): void {
		if (execution.opts.internal) return;
		this.pendingBackgroundOutput = execution.backgroundOutput;
		this.pendingBackgroundOutputTruncated = execution.backgroundOutputTruncated;
	}

	private finishIdleCrash(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
		if (this.idleShutdown?.child !== child || this.state !== "running") return;
		if (this.idleShutdown.declined) {
			this.finishChildExit(code, signal);
			return;
		}
		this.appendKernelDiagnostic(`kernel exited without committing idle shutdown: code=${code} signal=${signal}`);
		this.rejectLateIdleExecution();
		this.finishIdlePark("crashed");
	}

	private finishIdlePark(outcome: "exited" | "timed-out" | "crashed" = "exited"): void {
		if (this.idleShutdown) this.idleShutdown.parked = true;
		this.state = "shutdown";
		liveKernels.delete(this);
		this.cleanupResources(outcome === "timed-out" ? "SIGKILL" : null, true);
		this.pendingRebootstrap = true;
		this.pendingRestore = true;
		this.snapshotWrite = { kind: "unrestored" };
		this.idleParkReason = outcome === "crashed" ? "crash" : "idle";
		this.state = "idle";
	}

	private logIdleShutdownDecline(reason: string): void {
		const message = `idle shutdown declined: ${reason}`;
		this.appendKernelDiagnostic(message);
		const log = this.openStderrLog();
		if (!log) return;
		try {
			const line = Buffer.from(`[kernel] ${message}\n`);
			if (line.length <= log.budget) writeFullySync(log.fd, line);
		} catch (error) {
			this.appendKernelDiagnostic(`kernel stderr log write failed: ${errorMessage(error)}`);
		} finally {
			try {
				closeSync(log.fd);
			} catch (error) {
				this.appendKernelDiagnostic(`kernel stderr log close failed: ${errorMessage(error)}`);
			}
		}
	}

	private scheduleSnapshot(): void {
		const cfg = this.options.snapshot;
		if (!cfg) return;
		if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
		this.snapshotTimer = globalThis.setTimeout(() => {
			this.snapshotTimer = undefined;
			if (this.consumeRestoredSnapshotSkip()) return;
			void this.captureSnapshot({ executionTimeoutMs: SNAPSHOT_EXECUTION_TIMEOUT_MS });
		}, cfg.debounceMs ?? DEFAULT_SNAPSHOT_DEBOUNCE_MS);
		if (this.snapshotTimer && typeof this.snapshotTimer === "object" && "unref" in this.snapshotTimer) {
			this.snapshotTimer.unref();
		}
	}

	private consumeRestoredSnapshotSkip(): boolean {
		const skip = this.restoredNamespaceSkip;
		this.restoredNamespaceSkip = undefined; // one-shot: consumed whether or not it fires
		if (!skip || !this.options.snapshot) return false;
		if (this.completedExecutions !== skip.completedExecutions) return false;
		const stat = manifestStatOf(this.options.snapshot.manifestPath);
		if (stat === null || skip.manifestStat === null) return stat === skip.manifestStat;
		return stat.mtimeMs === skip.manifestStat.mtimeMs && stat.size === skip.manifestStat.size;
	}

	private clearSnapshotTimer(): void {
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
			this.snapshotTimer = undefined;
		}
	}

	private flushSnapshotForDispose(): Promise<void> {
		// Concurrent teardowns (dispose vs a signal-handler shutdown) join one flush:
		// a second flusher would clear the execution guard while the first is still
		// snapshotting and enqueue a duplicate final snapshot behind it.
		this.snapshotFlushForDispose ??= this.runSnapshotFlushForDispose().finally(() => {
			this.snapshotFlushForDispose = undefined;
		});
		return this.snapshotFlushForDispose;
	}

	private async runSnapshotFlushForDispose(): Promise<void> {
		if (!this.options.snapshot || !this.isRunning) return;
		// Block non-snapshot requests so none can splice ahead of the final snapshot and stall dispose.
		this.flushingSnapshotForDispose = true;
		try {
			const pendingExecutions = this.executionQueue;
			// An aborted cell was already interrupted; a second interrupt would cut its cleanup short.
			if (this.activeExecution && !this.activeExecution.opts.signal?.aborted)
				void this.interrupt().catch(() => undefined);
			let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
			const queueSettled = await Promise.race([
				pendingExecutions.then(() => true),
				new Promise<false>((resolve) => {
					timeout = globalThis.setTimeout(() => resolve(false), SNAPSHOT_EXECUTION_TIMEOUT_MS);
					timeout.unref?.();
				}),
			]);
			if (timeout) globalThis.clearTimeout(timeout);
			if (!queueSettled) return;
			await this.captureSnapshot({ executionTimeoutMs: SNAPSHOT_EXECUTION_TIMEOUT_MS });
		} finally {
			// Reset: a superseding start() can revive this kernel for new work.
			this.flushingSnapshotForDispose = false;
		}
	}

	/** Synchronous best-effort cleanup. Safe to call from `process.on('exit')`. */
	disposeSync(): void {
		this.supersedeProtocolRepair();
		this.state = "shutdown";
		liveKernels.delete(this);
		this.cleanupResources();
	}

	waitForIdleShutdown(): Promise<void> | undefined {
		return this.idleShutdown?.promise;
	}

	takeIdleRestoreNotice(): string | undefined {
		const notice = this.idleRestoreNotice;
		this.idleRestoreNotice = undefined;
		return notice;
	}

	get isParkedForIdle(): boolean {
		return this.state === "idle" && this.idleParkReason !== undefined;
	}

	/** False while awaiting an idle attempt; callers needing a live kernel should first await waitForIdleShutdown(). */
	get isRunning(): boolean {
		return this.state === "running" && !this.waitForIdleShutdown();
	}

	get isDefunct(): boolean {
		return this.state === "shutdown";
	}
}
