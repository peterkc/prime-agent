import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
	APP_NAME,
	assertValidSessionId,
	ENV_PREFIX,
	type HostedMissingProject,
	type HostedWindowDraft,
	type HostedWindowOperation,
	locationEnvironment,
	MissingHostedProjectError,
	readSessionHeader as readNativeSessionHeader,
	resolveLocations,
	resolveProjectLocation,
	resolveSessionLocation,
	SessionManager,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { forkDaemonRole } from "../utils/child-process.ts";
import { CotalMesh, selectMessageTransport } from "./cotal.ts";
import { readSessionHeader, withMeshName } from "./cotal-names.ts";
import {
	acquireSessionLease,
	assertSessionFile,
	canonicalSessionPath,
	SessionAlreadyActiveError,
	type SessionFileIdentity,
	type SessionLease,
} from "./lease.ts";
import {
	type AgentMessageDelivery,
	type AgentSessionMessageEndpoint,
	normalizeAgentSessionMessage,
	type PeerRoot,
} from "./messages.ts";
import {
	type Command,
	DaemonError,
	type Descriptor,
	decodeCommand,
	decodeTerminalInput,
	type FamilyRequest,
	type ForkProjection,
	failure,
	greeting,
	type LaunchCommand,
	type OpenMode,
	READY_AFTER_RECOVERY,
	type Reply,
	readSocketLines,
	requiresMatchingLocations,
	TERMINAL_BACKLOG_BYTES,
	TERMINAL_CLOSE_REASON_CHARS,
	TERMINAL_INPUT_LIMIT_NOTICE,
	TERMINAL_LINE_BYTES,
	TERMINAL_OUTPUT_LIMIT_NOTICE,
	type TerminalClosed,
	type TerminalInput,
	type TerminalPaintFlushed,
	type TerminalRenderFrame,
	type WorkerCommand,
	type WorkerLaunch,
	type WorkerOpened,
	type WorkerOutbound,
	workerLocationFrame,
} from "./protocol.ts";
import { childSessionPath, readChildLedger, writeAtomic } from "./storage.ts";
import { TerminalWrites } from "./terminal-relay.ts";

// A close reason can contain JSON escapes taking up to six bytes per UTF-16 code unit.
const TERMINAL_CLOSE_FRAME_BYTES =
	Buffer.byteLength(`${JSON.stringify({ type: "terminal_closed", bindingId: "0".repeat(36), reason: "" })}\n`) +
	6 * TERMINAL_CLOSE_REASON_CHARS;

// Startup may initialize an SDK and global extensions before accepting commands.
const OPEN_MS = 60_000;
// Kernel shutdown can spend 5s each draining executions, snapshotting, draining host requests and exiting.
// Allow 10s more for the remaining extension cleanup and credential writes before escalation.
const CLOSE_MS = 30_000;
const ROSTER_OPEN_CONCURRENCY = 2;
// Give disconnect and each signal time to take effect before escalating.
const EXIT_MS = 5_000;
async function bounded<T>(
	promise: Promise<T>,
	ms: number,
	label: string,
	control?: (setPaused: (paused: boolean) => void) => void,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	let remaining = ms;
	let started = 0;
	let settled = false;
	const expired = Promise.withResolvers<never>();
	const setPaused = (paused: boolean) => {
		if (settled || paused === (timer === undefined)) return;
		if (paused) {
			clearTimeout(timer);
			timer = undefined;
			remaining -= performance.now() - started;
		} else {
			started = performance.now();
			timer = setTimeout(() => expired.reject(new DaemonError("worker_timeout", label)), remaining);
		}
	};
	try {
		setPaused(false);
		control?.(setPaused);
		return await Promise.race([promise, expired.promise]);
	} finally {
		settled = true;
		clearTimeout(timer);
	}
}
export const WORKER_ENTRY = new URL("./worker.js", import.meta.url);

// A window's values for these are not used: the daemon's own location entries replace them.
const DAEMON_SELECTED = [
	...[
		"CODING_AGENT_DIR",
		"HOME",
		"CODING_AGENT_SESSION_DIR",
		"DAEMON_SOCKET",
		"KERNEL_VENV",
		"KERNEL_PYTHON",
		"SETTINGS_FILE",
		"AUTH_FILE",
		"MODELS_FILE",
		"MCP_CONFIG",
		"MESH_DIR",
		"SKILLS_DIR",
		"EXTENSIONS_DIR",
		"PROJECT_DIR",
	].map((name) => `${ENV_PREFIX}_${name}`),
	"RLM_MAX_DEPTH",
];

/** Without an environment, the worker inherits the daemon's. */
function launchWorker(env?: NodeJS.ProcessEnv) {
	return forkDaemonRole(WORKER_ENTRY, [], {
		env,
		stdio: ["ignore", "ignore", "inherit", "ipc"],
		execArgv: [],
	});
}
class RootWorker {
	readonly pending = new Map<
		string,
		{ type: WorkerCommand["type"]; resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	readonly exited: Promise<void>;
	readonly child: ReturnType<typeof launchWorker>;
	readonly terminal: TerminalWrites<TerminalInput | TerminalPaintFlushed>;
	constructor(
		child: ReturnType<typeof launchWorker>,
		onExit: () => void,
		onFamilyRequest: (request: FamilyRequest) => Promise<unknown>,
		onTerminal: (event: TerminalRenderFrame | TerminalClosed, ipcFailed?: true) => void,
	) {
		this.child = child;
		this.terminal = new TerminalWrites(
			async (frame) => {
				if (!child.connected) throw new Error("Worker is disconnected");
				await new Promise<void>((resolve, reject) =>
					child.send(frame, (error) => (error ? reject(error) : resolve())),
				);
			},
			(bindingId) => onTerminal({ type: "terminal_closed", bindingId }, true),
		);
		this.child.on("message", async (reply: WorkerOutbound) => {
			if (
				reply.type === "terminal_output" ||
				reply.type === "terminal_question" ||
				reply.type === "terminal_mode" ||
				reply.type === "terminal_paint_end" ||
				reply.type === "terminal_action" ||
				reply.type === "terminal_settings" ||
				reply.type === "terminal_status" ||
				reply.type === "terminal_closed"
			) {
				onTerminal(reply);
				return;
			}
			if (reply.type !== undefined) {
				const { id } = reply;
				let result: Reply;
				try {
					result = { id, success: true, data: await onFamilyRequest(reply) };
				} catch (error) {
					result = failure(id, error);
				}
				if (this.child.connected) this.child.send({ type: "family_result", reply: result }, () => {});
				return;
			}
			const waiter = this.pending.get(reply.id);
			if (!waiter) return;
			this.pending.delete(reply.id);
			if (reply.success) waiter.resolve(reply.data);
			else waiter.reject(new DaemonError(reply.code, reply.error));
		});
		this.exited = new Promise((done) => {
			// After an explicit IPC disconnect Node can emit exit without close (there are no stdio pipes to drain).
			const finish = (error: Error) => {
				onExit();
				for (const waiter of this.pending.values()) waiter.reject(error);
				this.pending.clear();
				done();
			};
			this.child.once("exit", () =>
				finish(new DaemonError("command_result_uncertain", "Worker exited after dispatch")),
			);
			this.child.on("error", (error) => {
				if (this.child.pid === undefined) finish(new DaemonError("command_not_dispatched", error.message));
				else if (this.child.exitCode !== null || this.child.signalCode !== null)
					finish(new DaemonError("command_result_uncertain", error.message));
				else {
					for (const waiter of this.pending.values())
						waiter.reject(new DaemonError("command_result_uncertain", error.message));
					this.pending.clear();
				}
			});
		});
	}
	async send(command: WorkerCommand): Promise<unknown> {
		if (!this.child.connected) throw new DaemonError("command_not_dispatched", "Worker is disconnected");
		const id = randomUUID();
		const waiter = Promise.withResolvers<unknown>();
		this.pending.set(id, { type: command.type, ...waiter });
		const request = { id, command };
		const dispatch = () => {
			try {
				this.child.send(request, (error) => {
					if (error) waiter.reject(new DaemonError("command_result_uncertain", error.message));
				});
			} catch (error) {
				waiter.reject(error);
			}
		};
		try {
			if (command.type === "park_terminal") {
				const enqueued = this.terminal.enqueue(
					command.bindingId,
					request,
					async () => {
						dispatch();
						// The command caller gets the error; it must not poison the terminal queue.
						await waiter.promise.catch(() => {});
					},
					() => waiter.reject(new DaemonError("command_not_dispatched", "Window is no longer attached")),
				);
				if (!enqueued) throw new DaemonError("command_not_dispatched", "Window terminal input queue is full");
			} else dispatch();
			if (command.type !== "family_deliver") return await waiter.promise;
			return await bounded(
				waiter.promise,
				OPEN_MS,
				"Agent message delivery outcome is unknown; do not resend automatically",
			);
		} catch (error) {
			if (error instanceof DaemonError && error.code === "worker_timeout")
				throw new DaemonError("command_result_uncertain", error.message);
			throw error;
		} finally {
			this.pending.delete(id);
		}
	}
	async terminate() {
		if (this.child.connected) this.child.disconnect();
		for (const signal of ["SIGTERM", "SIGKILL"] as const) {
			try {
				await bounded(this.exited, EXIT_MS, "Worker did not exit");
				return;
			} catch {
				this.child.kill(signal);
			}
		}
		await bounded(this.exited, EXIT_MS, "Worker survived SIGKILL");
	}
	async close(sessionId: string) {
		try {
			await bounded(
				this.send({ type: "close" }),
				CLOSE_MS,
				`Session ${sessionId} did not close in time and was terminated; unsaved Python variables may be lost`,
			);
		} catch (error) {
			// A worker that exited before it answered may have lost its final save. Only an unsent close is silent.
			const exited = this.child.exitCode !== null || this.child.signalCode !== null;
			if (error instanceof DaemonError && error.code === "command_result_uncertain")
				throw new DaemonError(
					error.code,
					`Session ${sessionId} did not confirm the close (${error.message}); unsaved Python variables may be lost`,
				);
			if (!(exited && error instanceof DaemonError && error.code === "command_not_dispatched")) throw error;
		} finally {
			await this.terminate();
		}
	}
}
// Match SessionManager.appendSessionInfo and getSessionName for names in the daemon roster.
function normalizeStoredSessionName(name?: string): string | undefined {
	return name?.replace(/[\r\n]+/g, " ").trim() || undefined;
}
interface Attachment {
	readonly id: string;
	readonly socket: Socket;
	readonly worker: RootWorker;
	readonly root: Root;
	readonly sessionId: string | undefined;
	committed: boolean;
	source?: Attachment;
	question?: number;
	seen?: number;
	pauseOpen?: (paused: boolean) => void;
	moving?: true;
}
interface WindowRequest {
	readonly socket: Socket;
	readonly id: string;
	readonly source?: Attachment;
	/** The window's environment for a worker that this request starts. */
	environment?: Record<string, string>;
	reservation?: Attachment;
	draft?: HostedWindowDraft;
	parking?: Promise<void>;
}
type OpenPreparation = Pick<Extract<WorkerCommand, { type: "open" }>, "checkedHeader" | "fork" | "launch">;
interface Root {
	attachment?: Attachment;
	renamingTo?: string;
	descriptor: Descriptor;
	/** The environment of the last window-started worker. Memory only: never put it on the descriptor. */
	environment?: Record<string, string>;
	endpoint?: AgentSessionMessageEndpoint;
	worker?: RootWorker;
	opening?: Promise<RootWorker>;
	closing?: Promise<void>;
	meshClosing?: Promise<void>;
	wakeMeshId?: string;
	wakeMeshClosing?: Promise<void>;
	draftBinding?: string;
	retiring?: Promise<void>;
	removing?: boolean;
	lastError?: string;
}
export async function supervise(
	launch = launchWorker,
	// The command that started this daemon may be gone by now; without a callback that send would end the daemon.
	ready: (pid: number, notice?: string) => void = (pid, notice) =>
		process.send?.({ ready: true, pid, notice }, undefined, undefined, () => {}),
	agentDirFlag?: string,
	readyAfterRecovery = false,
) {
	const locations = resolveLocations({ agentDir: agentDirFlag, agentSource: "flag" });
	const { project: projectSelector, sessionSetting, ...selection } = workerLocationFrame(locations);
	const path = locations.daemonSocket.path,
		daemonName = locations.daemonSocket.source === "default" ? "default" : basename(path, ".sock"),
		dir = dirname(path),
		roster = join(dir, "roster.json");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error("Unsafe daemon socket directory");
	let lease: SessionLease;
	try {
		// One owner per state folder, whatever its socket is called. Builds without --socket hold this same lock.
		lease = acquireSessionLease(join(dir, "sdk-v1.sock"));
	} catch (error) {
		if (error instanceof SessionAlreadyActiveError) throw new DaemonError("ELOCKED", "Supervisor already running");
		throw error;
	}
	const transport = withResolvedLocations(locations, () => selectMessageTransport(locations.agent.path));
	const mesh = transport.kind === "cotal" ? new CotalMesh(transport, path) : undefined;
	const roots = new Map<string, Root>();
	// A new root joins `roots` only once its worker has opened. Until then it owns its name and worker here.
	const creating = new Set<Root>();
	const familyWakes = new Set<Promise<void>>();
	const clients = new Set<Socket>();
	const deletions = new Set<Promise<unknown>>();
	const attachments = new Map<Socket, Attachment>();
	let stopping = false;
	function workerEnvironment(window: Record<string, string>): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = { ...window };
		for (const name of DAEMON_SELECTED) delete env[name];
		Object.assign(env, locationEnvironment(locations));
		// Child commands derive the default product home from HOME, and the window can have another one.
		if (env.HOME !== process.env.HOME) env[`${ENV_PREFIX}_HOME`] = locations.product.path;
		// A default selector is not an entry, and a relative one stays relative to the session's project.
		if (locations.project.source === "environment") env[`${ENV_PREFIX}_PROJECT_DIR`] = locations.project.path;
		return env;
	}
	const persist = () => {
		lease.assertHeld();
		writeAtomic(roster, JSON.stringify(Array.from(roots.values(), (r) => r.descriptor)));
	};
	const summary = (r: Root) => {
		const name = normalizeStoredSessionName(r.descriptor.name);
		const conflict = name ? nameConflict(r, name)?.message : undefined;
		return {
			...r.descriptor,
			state: r.closing ? "stopping" : r.opening ? "starting" : r.worker ? "running" : "stopped",
			workerPid: r.worker?.child.pid,
			error: [r.lastError, conflict].filter(Boolean).join("; ") || undefined,
		};
	};
	function nameConflict(root: Root | undefined, name: string) {
		const key = name.toLowerCase();
		for (const existing of [...roots.values(), ...creating]) {
			if (
				existing !== root &&
				(normalizeStoredSessionName(existing.descriptor.name)?.toLowerCase() === key ||
					existing.renamingTo?.toLowerCase() === key)
			)
				return new DaemonError(
					"session_name_in_use",
					`Agent name "${name}" is already used by top-level session ${existing.descriptor.activeSessionId}`,
				);
		}
	}
	function resolveAttachRoot(selector: string): Root {
		const exactId = roots.get(selector);
		if (exactId) return exactId;
		const name = normalizeStoredSessionName(selector)?.toLowerCase();
		const matches = name
			? [...roots.values()].filter(
					(root) => normalizeStoredSessionName(root.descriptor.name)?.toLowerCase() === name,
				)
			: [];
		if (matches.length === 1) return matches[0];
		if (matches.length > 1) {
			const ids = matches.map((root) => root.descriptor.activeSessionId).join(", ");
			throw new DaemonError(
				"command_not_dispatched",
				`Several sessions match ${JSON.stringify(selector)}: ${ids}. Use an exact ID.`,
			);
		}
		throw new DaemonError("command_not_dispatched", `No session matches ${JSON.stringify(selector)} in this daemon`);
	}
	async function openFamilyTarget(target: Root, assertAvailable: () => void, recovering?: true): Promise<RootWorker> {
		// Only count new wakes. A send to a resident or already-opening root can join it immediately.
		while (!target.worker && !target.opening && familyWakes.size >= ROSTER_OPEN_CONCURRENCY)
			await Promise.race(familyWakes);
		assertAvailable();
		if (target.worker || target.opening) return open(target, "reopen", recovering);
		const opening = open(target, "reopen", recovering);
		// The initiating send gets the open error; later sends only wait for the free slot.
		const done = opening
			.then(
				() => {},
				() => {},
			)
			.finally(() => {
				familyWakes.delete(done);
			});
		familyWakes.add(done);
		return opening;
	}
	async function deliverMesh(
		root: Root,
		worker: RootWorker,
		sessionId: string,
		delivery: AgentMessageDelivery,
		cotalId: string,
		mode: "steer" | "follow_up",
	) {
		if (stopping || root.removing || root.closing || root.worker !== worker)
			throw new DaemonError("command_not_dispatched", "Mesh recipient is closing");
		const result = await worker.send({ type: "mesh_deliver", sessionId, delivery, cotalId, mode });
		if (!result || typeof result !== "object" || !("persisted" in result) || result.persisted !== true)
			throw new Error("Worker did not confirm mesh persistence");
	}
	async function removeWakeMesh(root: Root) {
		const id = root.wakeMeshId;
		if (id && mesh) {
			root.wakeMeshId = undefined;
			const closing = mesh.remove(id, root).finally(() => {
				if (root.wakeMeshClosing === closing) root.wakeMeshClosing = undefined;
			});
			root.wakeMeshClosing = closing;
		}
		await root.wakeMeshClosing;
	}
	async function parkMeshRoot(root: Root) {
		if (!mesh || stopping || root.removing || root.closing || root.worker || root.opening) return;
		const session = mesh.enrolledRoot(root.descriptor);
		if (!session) return;
		const id = session.endpoint.sessionId;
		root.wakeMeshId = id;
		await mesh.register(session, root, async (delivery, cotalId, mode) => {
			const worker = await openFamilyTarget(
				root,
				() => {
					if (stopping || root.removing || root.closing || root.wakeMeshId !== id)
						throw new DaemonError("command_not_dispatched", "Mesh recipient is closing");
				},
				true,
			);
			await deliverMesh(root, worker, id, delivery, cotalId, mode);
		});
	}
	function releaseAttachment(attachment: Attachment) {
		if (attachment.root.attachment !== attachment) return;
		attachment.root.attachment = undefined;
		attachment.pauseOpen?.(false);
		// A failed provisional display still points to the committed source until rollback or socket close.
		if (!attachment.source && attachments.get(attachment.socket) === attachment)
			attachments.delete(attachment.socket);
		attachment.worker.terminal.retire(attachment.id);
		if (attachment.worker.child.connected) {
			void attachment.worker.send({ type: "detach", bindingId: attachment.id }).catch((error: unknown) => {
				if (attachment.worker.child.connected) console.error(`Could not detach window: ${String(error)}`);
			});
		}
	}
	function disconnectAttachment(root: Root, worker = root.worker, closing?: { reason?: string }) {
		const attachment = root.attachment;
		if (attachment && attachment.worker === worker) {
			const { socket } = attachment;
			const display = attachments.get(socket);
			releaseAttachment(attachment);
			if (display?.source === attachment) {
				attachments.delete(socket);
				releaseAttachment(display);
			} else if (display !== attachment || attachment.source) return;
			if (!closing) return void socket.destroy();
			const line = `${JSON.stringify({ type: "terminal_closed", bindingId: display.id, reason: closing.reason })}\n`;
			if (socket.writableLength + Buffer.byteLength(line) > TERMINAL_BACKLOG_BYTES) socket.destroy();
			else socket.end(line);
		}
	}
	function assertSocketOpen(socket: Socket) {
		lease.assertHeld();
		if (stopping || socket.destroyed || socket.readableEnded || socket.writableEnded)
			throw new DaemonError("command_not_dispatched", "Daemon or window disconnected before the session change");
	}
	function assertAttachment(attachment: Attachment) {
		const { root, worker, socket, sessionId } = attachment;
		assertSocketOpen(socket);
		if (
			root.closing ||
			root.removing ||
			root.worker !== worker ||
			!worker.child.connected ||
			root.attachment !== attachment ||
			!root.endpoint ||
			(sessionId !== undefined && root.endpoint.sessionId !== sessionId)
		)
			throw new DaemonError("command_not_dispatched", "Session is no longer available to attach");
	}
	function assertTargetIdentity(root: Root, sessionId: string, stage: "before" | "after") {
		const currentId = root.endpoint?.sessionId;
		if (stage === "before" && root.endpoint && currentId !== sessionId)
			throw new DaemonError("location_mismatch", "Target session header differs from the hosted session");
		if (stage === "after" && currentId !== sessionId)
			throw new DaemonError("location_mismatch", "Target session identity changed before attachment");
	}
	function reserveNativeWindow(root: Root, worker: RootWorker, window: WindowRequest, sessionId?: string) {
		const { socket, id, source } = window;
		assertSocketOpen(socket);
		if (attachments.get(socket) !== source || root.attachment)
			throw new DaemonError("session_already_active", "An answering window is already attached");
		if (root.closing || root.removing || root.retiring)
			throw new DaemonError("command_not_dispatched", "Session is not available to attach");
		const attachment: Attachment = {
			id: randomUUID(),
			socket,
			worker,
			root,
			sessionId,
			committed: false,
			source,
		};
		root.attachment = attachment;
		attachments.set(socket, attachment);
		window.reservation = attachment;
		writeTerminal(attachment, {
			type: "terminal_reserved",
			id,
			bindingId: attachment.id,
			activeSessionId: root.descriptor.activeSessionId,
		});
		return attachment;
	}
	function parkMoveSource(window: WindowRequest) {
		const { source } = window;
		if (!source) return;
		window.parking = (async () => {
			try {
				window.draft = (await bounded(
					source.worker.send({ type: "park_terminal", bindingId: source.id }),
					OPEN_MS,
					"Source worker did not park its window",
				)) as HostedWindowDraft;
			} catch (error) {
				if (error instanceof DaemonError && error.code === "worker_timeout") {
					disconnectAttachment(source.root, source.worker, {
						reason: "Window closed: source worker did not finish parking. The session still runs.",
					});
				}
				throw error;
			}
			assertAttachment(source);
		})();
		// Open owns the target; moveAttachment observes the original park result separately.
		void window.parking.catch(() => {});
	}
	function commitNativeWindow(
		attachment: Attachment,
		id?: string,
		move?: { images: HostedWindowDraft["images"]; notice: string },
		input?: LaunchCommand["input"],
		notices?: string[],
	) {
		assertAttachment(attachment);
		const source = attachment.source;
		if (source) {
			assertAttachment(source);
			releaseAttachment(source);
			attachment.source = undefined;
		}
		attachment.committed = true;
		if (attachment.root.draftBinding !== attachment.id) attachment.root.draftBinding = undefined;
		if (source) retireDraft(source, true);
		// Activation (including any launch input) is ordered ahead of input from the acknowledged window.
		void attachment.worker
			.send({
				type: "activate_terminal",
				bindingId: attachment.id,
				...(move && { move }),
				...(input && { input }),
				...(notices?.length && { notices }),
			})
			.catch(() => {
				if (attachment.root.attachment === attachment)
					disconnectAttachment(attachment.root, attachment.worker, {
						reason: "Worker could not activate the terminal.",
					});
			});
		if (id)
			writeTerminal(attachment, {
				id,
				success: true,
				data: {
					bindingId: attachment.id,
					activeSessionId: attachment.root.descriptor.activeSessionId,
					sessionId: attachment.root.endpoint!.sessionId,
				},
			});
	}
	async function reserveAndAttachWindow(root: Root, worker: RootWorker, window: WindowRequest) {
		if (root.retiring) await root.retiring;
		if (root.worker !== worker) throw new DaemonError("command_not_dispatched", "Session is not available to attach");
		const binding = reserveNativeWindow(root, worker, window, root.endpoint?.sessionId);
		const ready = bounded(
			worker.send({ type: "attach_terminal", bindingId: binding.id }),
			OPEN_MS,
			"Worker did not attach",
		);
		parkMoveSource(window);
		await ready;
		return binding;
	}
	async function attachNativeWindow(root: Root, socket: Socket, id: string) {
		if (attachments.has(socket))
			throw new DaemonError("session_already_active", "An answering window is already attached");
		const window: WindowRequest = { socket, id };
		try {
			if (root.retiring) await root.retiring;
			if (root.removing) throw new DaemonError("command_not_dispatched", "Session is not available to attach");
			let worker: RootWorker;
			if (!root.worker && !root.opening) {
				const { sessionId } = checkedSession(root.descriptor.sessionPath);
				assertTargetIdentity(root, sessionId, "before");
				worker = await open(root, "reopen", undefined, { checkedHeader: { sessionId } }, window);
				assertTargetIdentity(root, sessionId, "after");
			} else {
				worker = root.opening ? await root.opening : root.worker!;
			}
			const binding = window.reservation ?? (await reserveAndAttachWindow(root, worker, window));
			commitNativeWindow(binding, id);
		} catch (error) {
			const binding = attachments.get(socket);
			if (binding?.root === root && !binding.committed) releaseAttachment(binding);
			throw error;
		}
	}
	async function open(
		root: Root,
		mode: OpenMode,
		recovering?: true,
		preparation?: OpenPreparation,
		window?: WindowRequest,
	): Promise<RootWorker> {
		if (stopping || root.removing || (roots.get(root.descriptor.activeSessionId) !== root && !creating.has(root)))
			throw new DaemonError("command_not_dispatched", "Session is closing");
		if (root.opening) return root.opening;
		if (root.worker) return Promise.resolve(root.worker);
		if (window) assertSocketOpen(window.socket);
		const closing = root.wakeMeshClosing ?? root.meshClosing;
		if (closing) {
			await closing;
			return open(root, mode, recovering, preparation, window);
		}
		const launchSessionId = preparation?.launch?.target.sessionId;
		if (
			launchSessionId !== undefined &&
			launchSessionId !== root.wakeMeshId &&
			mesh?.hasRegistration(launchSessionId)
		)
			throw new DaemonError(
				"session_already_active",
				`Mesh session ${launchSessionId} is already registered in this daemon`,
			);
		// Recovery, wakes and restarts get here after awaiting; only the state folder's owner starts workers.
		lease.assertHeld();
		let renamed = false;
		const environment = window?.environment ?? root.environment;
		const worker = new RootWorker(
			launch(environment && workerEnvironment(environment)),
			() => {
				disconnectAttachment(root, worker, { reason: "Session worker disconnected. Input was not resent." });
				if (root.worker === worker) {
					root.worker = undefined;
					root.draftBinding = undefined;
				}
				if (mesh) {
					const closing = mesh.close(worker).finally(() => {
						if (root.meshClosing === closing) root.meshClosing = undefined;
					});
					root.meshClosing = closing;
					void closing.catch((error: unknown) => {
						root.lastError = String(error);
					});
				}
			},
			async (request) => {
				if (root.worker !== worker) throw new DaemonError("command_not_dispatched", "Worker is not available");
				if (request.type === "window_move") {
					const source = root.attachment;
					if (!source?.committed || source.worker !== worker || source.id !== request.bindingId)
						throw new DaemonError("command_not_dispatched", "Window is not bound to this live session");
					return moveAttachment(source, request.operation, request.id);
				}
				if (request.type === "session_name_at_open") {
					const { name } = request;
					if (mode === "import" && name) {
						const conflict = nameConflict(root, name);
						if (conflict) throw conflict;
					}
					if (root.descriptor.name !== name) {
						root.descriptor.name = name;
						persist();
					}
					return;
				}
				if (request.type === "session_renamed") {
					const { endpoint } = request;
					if (endpoint.activeSessionId === root.descriptor.activeSessionId) {
						renamed = true;
						root.endpoint = endpoint;
						root.descriptor.name = endpoint.sessionName;
						persist();
					}
					return endpoint.sessionId === root.wakeMeshId
						? mesh?.refreshParkedName(endpoint.sessionId, root, endpoint.sessionName, "publish-and-report")
						: mesh?.rename(endpoint.sessionId, worker, endpoint.sessionName);
				}
				if (request.type === "mesh_close")
					return request.sessionId === root.wakeMeshId
						? removeWakeMesh(root)
						: mesh?.remove(request.sessionId, worker);
				if (request.type === "mesh_delete") return mesh?.delete(request.sessionId, request.path);
				if (request.type === "mesh_register") {
					const id = request.session.endpoint.sessionId;
					if (id === root.wakeMeshId) {
						if (mesh && (await mesh.hasEndpoint(id, root)))
							return mesh.refreshParkedName(id, root, request.session.endpoint.sessionName);
						await removeWakeMesh(root);
						if (root.worker !== worker)
							throw new DaemonError("command_not_dispatched", "Worker is not available");
					}
					return mesh?.register(request.session, worker, (delivery, cotalId, mode) =>
						deliverMesh(root, worker, id, delivery, cotalId, mode),
					);
				}
				if (request.type === "mesh_send") {
					if (!mesh || stopping || root.removing || root.closing)
						throw new DaemonError(
							"mesh_not_stored",
							`Message was not stored: ${transport.kind === "refused" ? transport.reason : "mesh is unavailable"}`,
						);
					const owner = request.sessionId === root.wakeMeshId ? root : worker;
					return mesh.send(request.sessionId, owner, request.target, request.message, request.scheduling);
				}
				if (stopping || root.removing || root.closing || root.worker !== worker || !root.endpoint)
					throw new DaemonError("command_not_dispatched", "Sending root is not available");
				if (request.type === "family_roots") {
					return [...roots.values()]
						.filter((peer) => peer !== root && !peer.removing && !peer.closing)
						.map(
							(peer): PeerRoot => ({
								activeSessionId: peer.descriptor.activeSessionId,
								sessionId: peer.endpoint?.sessionId ?? peer.descriptor.activeSessionId,
								sessionName: peer.endpoint?.sessionName ?? peer.descriptor.name,
								cwd: peer.descriptor.cwd,
								active: !!peer.worker && !peer.opening,
							}),
						);
				}
				if (transport.kind !== "native") throw new Error("Native delivery is disabled");
				const target = roots.get(request.target);
				if (!target || target === root || target.removing || target.closing)
					throw new DaemonError("command_not_dispatched", "Target root sibling is not available");
				const recipient = await openFamilyTarget(target, () => {
					if (
						stopping ||
						root.worker !== worker ||
						root.closing ||
						root.removing ||
						target.closing ||
						target.removing
					)
						throw new DaemonError("command_not_dispatched", "Root family changed before dispatch");
				});
				if (
					stopping ||
					target.worker !== recipient ||
					target.removing ||
					target.closing ||
					root.worker !== worker ||
					root.closing ||
					root.removing
				)
					throw new DaemonError("command_not_dispatched", "Root family changed before dispatch");
				return recipient.send({
					type: "family_deliver",
					delivery: { ...request.delivery, from: root.endpoint, fromRelationship: "sibling" },
				});
			},
			(frame, ipcFailed) => {
				const binding = root.attachment;
				if (binding?.worker !== worker || binding.id !== frame.bindingId || binding.socket.destroyed) return;
				if (frame.type === "terminal_closed") {
					const discard = !ipcFailed && frame.reason === undefined && !binding.moving;
					disconnectAttachment(root, worker, frame);
					if (discard) retireDraft(binding, false);
				} else if (attachments.get(binding.socket) === binding) {
					if (frame.type === "terminal_paint_end") {
						// IPC completion alone does not mean the window socket has room for another repaint.
						binding.socket.write("", (error) => {
							if (error || attachments.get(binding.socket) !== binding) return;
							if (
								!worker.terminal.send({
									type: "terminal_paint_flushed",
									bindingId: binding.id,
									sequence: frame.sequence,
								})
							)
								disconnectAttachment(root, worker);
						});
						return;
					}
					if (frame.type === "terminal_question") {
						if (binding.committed) return;
						binding.pauseOpen?.(false);
						binding.question = frame.shown ? frame.sequence : undefined;
					}
					writeTerminal(binding, frame);
				}
			},
		);
		root.worker = worker;
		root.opening = (async () => {
			let provisional: Attachment | undefined;
			try {
				const expectedId = preparation?.launch?.target.sessionId ?? preparation?.checkedHeader?.sessionId;
				if (window) provisional = reserveNativeWindow(root, worker, window, expectedId);
				const opened = bounded(
					worker.send({
						type: "open",
						descriptor: root.descriptor,
						locations,
						sessionSetting: sessionSetting ?? null,
						mode,
						recovering,
						windowBinding: provisional?.id,
						...preparation,
						...(transport.kind !== "native"
							? { mesh: { root: transport.kind === "cotal" ? transport.meshRoot : undefined } }
							: {}),
					}),
					OPEN_MS,
					"Worker did not open",
					(setPaused) => {
						if (provisional) provisional.pauseOpen = setPaused;
					},
				);
				// Queue open before yielding to the terminal profile reply on the socket.
				if (window?.source) parkMoveSource(window);
				const result = (await opened) as WorkerOpened;
				root.environment = environment;
				root.lastError = undefined;
				if (!renamed) root.endpoint = result?.endpoint;
				return worker;
			} catch (error) {
				root.lastError = String(error);
				if (provisional) releaseAttachment(provisional);
				await worker.terminate();
				throw error;
			} finally {
				root.opening = undefined;
			}
		})();
		return root.opening;
	}
	function close(root: Root, reason = "Hosted session closed. Input was not resent.") {
		root.closing ??= (async () => {
			disconnectAttachment(root, root.worker, { reason });
			const w = root.opening
				? await root.opening.catch((error) => {
						if (root.worker) throw error;
						return undefined;
					})
				: root.worker;
			const releaseMesh = async () => {
				try {
					await root.meshClosing;
				} finally {
					await removeWakeMesh(root);
				}
			};
			try {
				if (w) await w.close(root.descriptor.activeSessionId);
			} catch (error) {
				// Release anyway, or a new mesh message could reopen the root. The close error wins.
				await releaseMesh().catch((cleanup: unknown) => {
					console.error(`Cannot release mesh state of ${root.descriptor.activeSessionId}: ${String(cleanup)}`);
				});
				throw error;
			}
			await releaseMesh();
		})().finally(() => {
			root.closing = undefined;
		});
		return root.closing;
	}
	function visitSessionPath(path: string, visited: Set<string>): string | undefined {
		try {
			const canonical = canonicalSessionPath(path);
			if (visited.has(canonical)) return;
			visited.add(canonical);
			return canonical;
		} catch (error) {
			console.error(`Cannot list children of ${path}: ${String(error)}`);
		}
	}
	function* childRows(
		parent: string,
		cwd: string,
		workerPid: number | undefined,
		visited: Set<string>,
	): Generator<{
		runtimeKind: "subagent";
		rlmChildId: string;
		sessionId: string;
		sessionPath: string;
		name: string;
		cwd: string;
		parentSessionPath: string;
		rlmDepth: number;
		workerPid: number | undefined;
		state: "running" | "stopped";
	}> {
		let records: ReturnType<typeof readChildLedger>;
		try {
			records = readChildLedger(parent);
		} catch (error) {
			console.error(`Cannot list children of ${parent}: ${String(error)}`);
			return;
		}
		for (const record of records) {
			if (record.status === "cancelled") continue;
			const sessionPath = childSessionPath(parent, record.id);
			if (!existsSync(sessionPath)) continue;
			const child = visitSessionPath(sessionPath, visited);
			if (!child) continue;
			yield {
				runtimeKind: "subagent",
				rlmChildId: record.id,
				sessionId: record.sessionId,
				sessionPath,
				name: record.name,
				cwd,
				parentSessionPath: parent,
				rlmDepth: record.depth,
				workerPid,
				state: workerPid ? "running" : "stopped",
			};
			yield* childRows(child, cwd, workerPid, visited);
		}
	}
	function assertLocations(clientLocations: Record<string, string> | undefined, cwd: string | undefined) {
		if (!clientLocations) {
			throw new DaemonError("location_mismatch", "The client must provide its resolved daemon locations");
		}
		const project = clientLocations.project;
		const clientSessionSetting = clientLocations.sessionSetting;
		const paths: Readonly<Record<string, string>> = selection;
		const selectorsMatch = (left: string | undefined, right: string | undefined) =>
			left === right ||
			(cwd !== undefined &&
				left !== undefined &&
				right !== undefined &&
				canonicalSessionPath(resolve(cwd, left)) === canonicalSessionPath(resolve(cwd, right)));
		const mismatch =
			Object.keys(paths).find((key) => {
				const left = paths[key];
				const right = clientLocations[key];
				return (
					left !== right &&
					(key === "sessionLayout" ||
						right === undefined ||
						canonicalSessionPath(left) !== canonicalSessionPath(right))
				);
			}) ??
			(!selectorsMatch(clientSessionSetting, sessionSetting) ? "sessionSetting" : undefined) ??
			(!selectorsMatch(project, projectSelector) ? "project" : undefined);
		if (mismatch) {
			throw new DaemonError(
				"location_mismatch",
				`Client and running daemon resolve ${mismatch} differently. Use the daemon's launch locations or a separate PI_AGENT_HOME.`,
			);
		}
		if (cwd) resolveProjectLocation(locations.project, cwd);
	}
	function assertPromptUnattached(root: Root) {
		if (root.attachment)
			throw new DaemonError("session_already_active", "Use the attached answering window to prompt this session");
	}
	function transcriptOwner(canonical: string) {
		for (const root of [...roots.values(), ...creating]) {
			const { descriptor } = root;
			let existing: string;
			try {
				existing = canonicalSessionPath(descriptor.sessionPath);
			} catch {
				// An unreadable stored path does not make an unrelated requested path invalid.
				existing = resolve(descriptor.sessionPath);
			}
			if (existing === canonical) return root;
		}
	}
	function assertUnownedSessionPath(path: string) {
		const owner = transcriptOwner(canonicalSessionPath(path));
		if (owner)
			throw new DaemonError(
				"session_already_active",
				`Session file is already hosted by ${owner.descriptor.activeSessionId}`,
			);
	}
	async function createRoot(
		command: Extract<Command, { type: "create" }>,
		preparation?: OpenPreparation,
		window?: WindowRequest,
	) {
		const id = randomUUID(),
			cwd = resolve(command.cwd);
		const path = command.sessionPath
			? resolve(cwd, command.sessionPath)
			: join(resolveSessionLocation(locations, cwd, undefined, () => sessionSetting).path, `${id}.jsonl`);
		if (command.sessionPath) assertUnownedSessionPath(path);
		const name = normalizeStoredSessionName(command.name);
		const root: Root = {
			descriptor: {
				activeSessionId: id,
				cwd,
				sessionPath: path,
				name,
				model: command.model,
				thinking: command.thinking,
			},
		};
		// A starting root already owns its requested name. Check and insert before awaiting worker open.
		const conflict = name ? nameConflict(root, name) : undefined;
		if (conflict) throw conflict;
		creating.add(root);
		let worker: RootWorker;
		try {
			const target = preparation?.launch?.target;
			const importing = target ? target.type === "open" : Boolean(command.sessionPath);
			worker = await open(root, importing ? "import" : "create", undefined, preparation, window);
			if (stopping) throw new DaemonError("command_not_dispatched", "Supervisor is shutting down");
			if (root.removing) throw new DaemonError("command_not_dispatched", "Session closed while opening");
			roots.set(id, root);
			persist();
		} catch (error) {
			// Cleanup failures must not replace the create error. A save can fail after it replaced the file.
			try {
				if (roots.delete(id)) persist();
			} catch (cleanup) {
				console.error(`Cannot remove ${id} from the roster: ${String(cleanup)}`);
			}
			// close() terminates the worker even when it reports a failure.
			await close(root).catch(() => {});
			throw error;
		} finally {
			creating.delete(root);
		}
		return { root, worker };
	}
	function checkedSession(path: string) {
		if (!statSync(path).isFile()) throw new DaemonError("invalid_session", "Target is not a session file");
		return readSessionHeader(path);
	}
	function checkMoveProject(
		path: string,
		sessionId: string,
		cwd?: string,
		activeSessionId?: string,
	): asserts cwd is string {
		const project = cwd ? statSync(cwd, { throwIfNoEntry: false }) : undefined;
		if (cwd && !project) throw new MissingHostedProjectError({ path, cwd, sessionId, activeSessionId });
		if (!project?.isDirectory())
			throw new DaemonError("invalid_session", `Target session project is not available: ${cwd ?? path}`);
	}
	function checkMissingProject(target: HostedMissingProject) {
		const path = canonicalSessionPath(target.path);
		const owner = transcriptOwner(path);
		const header = checkedSession(path);
		const project = owner?.descriptor.cwd ?? header.cwd;
		if (
			path !== target.path ||
			header.sessionId !== target.sessionId ||
			project !== target.cwd ||
			owner?.descriptor.activeSessionId !== target.activeSessionId
		)
			throw new DaemonError("location_mismatch", "The saved session changed before the fork");
		if (owner && (owner.attachment || owner.closing || owner.removing || owner.retiring))
			throw new DaemonError("command_not_dispatched", "Target session is not available");
		if (statSync(target.cwd, { throwIfNoEntry: false }))
			throw new DaemonError("location_mismatch", `Target session project is available again: ${target.cwd}`);
	}
	async function launchNativeWindow(command: LaunchCommand, socket: Socket, id: string) {
		assertSocketOpen(socket);
		if (attachments.has(socket))
			throw new DaemonError("session_already_active", "An answering window is already attached");
		const { input, environment, ...options } = command;
		const { cwd, target } = options;
		if (input?.files.some((path) => !isAbsolute(path)))
			throw new DaemonError("invalid_command", "Launch input file paths must be absolute");
		if (canonicalSessionPath(cwd) !== cwd || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
			throw new DaemonError("location_mismatch", "Launch project must be an existing canonical directory");
		const name = normalizeStoredSessionName(command.name);
		if (command.name !== undefined && !name)
			throw new DaemonError("invalid_command", "--name requires a non-empty value");
		const requested = target.type === "fork" ? target.sourcePath : target.path;
		const canonical = requested && canonicalSessionPath(requested);
		if (requested && (!isAbsolute(requested) || (target.type !== "create" && requested !== canonical)))
			throw new DaemonError("location_mismatch", "Launch transcript path changed before opening");
		let path = target.type === "fork" ? undefined : canonical;
		let existingId = target.type === "open" ? target.sessionId : undefined;
		if (target.type !== "open" && target.sessionId !== undefined) {
			const { sessionId } = target;
			assertValidSessionId(sessionId);
			const location = resolveSessionLocation(locations, cwd, undefined, () => sessionSetting);
			const selected = withResolvedLocations(
				locations,
				() => SessionManager.findById(cwd, sessionId, location.layout === "flat" ? location.path : undefined),
				sessionSetting ?? null,
			);
			if (selected) {
				const found = canonicalSessionPath(selected);
				if (target.type === "fork" || (path && found !== path))
					throw new DaemonError(
						"session_already_active",
						`Session ID ${target.sessionId} already identifies another launch target`,
					);
				path = found;
				existingId = target.sessionId;
			}
			// Pending exact-ID launches in this project compete for the same transcript lease.
			if (!path) {
				const key = createHash("sha256").update(cwd).update("\0").update(sessionId).digest("hex");
				path = canonicalSessionPath(join(location.path, `${key}.jsonl`));
			}
		}
		const root = path ? transcriptOwner(path) : undefined;
		if (root?.retiring) await root.retiring;
		if (root?.attachment) throw new DaemonError("session_already_active", "An answering window is already attached");
		if (root && (root.closing || root.removing || root.renamingTo !== undefined))
			throw new DaemonError("command_not_dispatched", "Session is not available to attach");
		if (root && target.type === "fork")
			throw new DaemonError("session_already_active", "Fork target is already hosted");
		const conflict = name && nameConflict(root, name);
		if (conflict) throw conflict;
		if (root && name) root.renamingTo = name;
		const window: WindowRequest = { socket, id };
		try {
			if (root?.opening && target.type !== "open" && !existingId) await root.opening;
			let launch: WorkerLaunch = { ...options, name };
			if (path && (existingId !== undefined || root)) {
				const header = statSync(path).isFile() && readNativeSessionHeader(path, Number.POSITIVE_INFINITY);
				const expected = existingId ?? target.sessionId;
				if (
					!header ||
					(expected !== undefined && header.id !== expected) ||
					(header.cwd && canonicalSessionPath(header.cwd) !== cwd)
				)
					throw new DaemonError("location_mismatch", "Session identity or project changed before opening");
				if (root && canonicalSessionPath(root.descriptor.cwd) !== cwd)
					throw new DaemonError(
						"location_mismatch",
						`Session is hosted in ${root.descriptor.cwd}. Use ${APP_NAME} daemon attach ${root.descriptor.activeSessionId}.`,
					);
				launch = { ...launch, target: { type: "open", path, sessionId: header.id } };
			}
			let warning: string | undefined;
			let trustNotice: string | undefined;
			if (!root) {
				window.environment = environment;
				await createRoot({ type: "create", cwd, name, sessionPath: path }, { launch }, window);
			} else if (launch.target.type === "open") {
				const sessionId = launch.target.sessionId;
				assertTargetIdentity(root, sessionId, "before");
				if (root.worker || root.opening) {
					const worker = root.opening ? await root.opening : root.worker!;
					assertTargetIdentity(root, sessionId, "after");
					const request = { type: "apply_launch_options", launch: { ...launch, target: launch.target } } as const;
					await bounded(worker.send({ ...request, check: true }), OPEN_MS, "Worker did not check launch options");
					const binding = await reserveAndAttachWindow(root, worker, window);
					assertAttachment(binding);
					const applied = (await bounded(
						worker.send(request),
						OPEN_MS,
						"Worker did not apply launch options",
					)) as { trusted: boolean; warning?: string };
					warning = applied.warning;
					if (launch.trust?.kind === "choice" && launch.trust.trusted !== applied.trusted)
						trustNotice = `The running session stays ${applied.trusted ? "trusted" : "untrusted"}.`;
				} else {
					window.environment = environment;
					await open(root, "reopen", undefined, { launch }, window);
				}
			}
			const binding = window.reservation;
			if (!binding) throw new DaemonError("command_not_dispatched", "Window was disconnected while opening");
			if (!root && target.type === "create" && !target.path && !target.sessionId && !name && !input)
				binding.root.draftBinding = binding.id;
			const meshFailure =
				transport.kind === "refused"
					? transport.reason
					: mesh?.registrationFailure(binding.root.endpoint!.sessionId);
			const notices = [trustNotice, warning, meshFailure].filter((message): message is string => !!message);
			commitNativeWindow(binding, id, undefined, input, notices);
		} catch (error) {
			const binding = window.reservation;
			if (binding && !binding.committed) releaseAttachment(binding);
			throw error;
		} finally {
			if (root && name) root.renamingTo = undefined;
		}
	}
	async function moveAttachment(source: Attachment, operation: HostedWindowOperation, id: string) {
		const { socket } = source;
		assertAttachment(source);
		if (source.moving) throw new DaemonError("session_change_pending", "A session change is already pending");
		source.moving = true;
		let created: Root | undefined;
		const window: WindowRequest = { socket, id, source };
		try {
			if (operation.type === "rename") return await renameSession(source.root, operation.name, source.id);
			if (operation.type === "rename_file" || operation.type === "delete_file") {
				const requested = operation.path;
				const path = canonicalSessionPath(requested);
				const owner = transcriptOwner(path);
				if (operation.type === "delete_file" && owner)
					throw new DaemonError("session_already_active", "This session is hosted. Use pi-agent daemon delete.");
				const { dev, ino } = statSync(path);
				const { sessionId } = checkedSession(path);
				const file = { requested, path, dev, ino, sessionId };
				return operation.type === "rename_file"
					? await renameSession(owner, operation.name, undefined, file)
					: await source.worker.send({ type: "delete_picker_file", bindingId: source.id, file });
			}
			const bindingId = source.id;
			const { cwd } = source.root.descriptor;
			let target: Root;
			let draft: string | undefined;
			let imported = false;
			const pickerPath = operation.type === "picker" ? canonicalSessionPath(operation.path) : undefined;
			const candidate =
				operation.type === "switch"
					? resolveAttachRoot(operation.targetId)
					: pickerPath
						? transcriptOwner(pickerPath)
						: undefined;
			if (candidate) {
				if (candidate.retiring) await candidate.retiring;
				if (candidate.closing || candidate.removing)
					throw new DaemonError("command_not_dispatched", "Target session is not available");
				if (candidate.attachment)
					throw new DaemonError("session_already_active", "An answering window is already attached to the target");
				const resident = candidate.opening ? undefined : candidate.worker;
				const sessionId =
					(resident && candidate.endpoint?.sessionId) ??
					checkedSession(candidate.descriptor.sessionPath).sessionId;
				assertTargetIdentity(candidate, sessionId, "before");
				// One-shot create --session may run from a folder other than the transcript's original cwd.
				checkMoveProject(
					canonicalSessionPath(candidate.descriptor.sessionPath),
					sessionId,
					candidate.descriptor.cwd,
					candidate.descriptor.activeSessionId,
				);
				resolveProjectLocation(locations.project, candidate.descriptor.cwd);
				await source.worker.send({
					type: "before_switch",
					bindingId,
					reason: "resume",
					path: candidate.descriptor.sessionPath,
				});
				assertAttachment(source);
				if (
					candidate.closing ||
					candidate.removing ||
					candidate.attachment ||
					(resident && candidate.worker !== resident)
				)
					throw new DaemonError("command_not_dispatched", "Target session changed before attachment");
				if (candidate.opening) await candidate.opening;
				else if (!candidate.worker)
					await open(candidate, "reopen", undefined, { checkedHeader: { sessionId } }, window);
				assertTargetIdentity(candidate, sessionId, "after");
				target = candidate;
			} else if (operation.type === "import" || operation.type === "picker") {
				const path = pickerPath ?? canonicalSessionPath(resolve(cwd, operation.path));
				assertUnownedSessionPath(path);
				const header = checkedSession(path);
				checkMoveProject(path, header.sessionId, header.cwd);
				const checkedHeader = { sessionId: header.sessionId, cwd: resolve(header.cwd) };
				resolveProjectLocation(locations.project, checkedHeader.cwd);
				await source.worker.send({ type: "before_switch", bindingId, reason: "resume", path });
				assertAttachment(source);
				({ root: created } = await createRoot(
					{ type: "create", cwd: checkedHeader.cwd, sessionPath: path },
					{ checkedHeader },
					window,
				));
				target = created;
				imported = true;
			} else if (operation.type === "fork_missing") {
				checkMissingProject(operation.target);
				const path = operation.target.path;
				await source.worker.send({ type: "before_switch", bindingId, reason: "resume", path });
				assertAttachment(source);
				checkMissingProject(operation.target);
				const forkCwd = canonicalSessionPath(cwd);
				window.environment = source.root.environment;
				({ root: created } = await createRoot(
					{ type: "create", cwd: forkCwd },
					{
						launch: { cwd: forkCwd, target: { type: "fork", sourcePath: path } },
					},
					window,
				));
				target = created;
			} else if (operation.type === "fork") {
				// The fork projection comes from the bound worker, not from the public SDK request.
				const fork = (await source.worker.send({
					...operation,
					type: "project_fork",
					bindingId,
				})) as ForkProjection;
				assertAttachment(source);
				// /fork and /new stay in the source's folder, so they keep its environment.
				window.environment = source.root.environment;
				({ root: created } = await createRoot({ type: "create", cwd }, { fork }, window));
				target = created;
				draft = fork.draft;
			} else {
				await source.worker.send({ type: "before_switch", bindingId, reason: "new" });
				assertAttachment(source);
				window.environment = source.root.environment;
				({ root: created } = await createRoot({ type: "create", cwd }, undefined, window));
				target = created;
			}
			if (!window.reservation) {
				assertAttachment(source);
				const worker = target.worker;
				if (!worker || target.opening)
					throw new DaemonError("command_not_dispatched", "Target session is not available");
				await reserveAndAttachWindow(target, worker, window);
			}
			await window.parking;
			const reservation = window.reservation!;
			assertAttachment(source);
			assertAttachment(reservation);
			const typed = window.draft;
			const movedDraft = {
				text: draft && typed?.text ? `${draft}\n${typed.text}` : draft || typed?.text || "",
				images: typed?.images ?? [],
			};
			const notice = imported
				? "Imported the original session file in place. No copy was made."
				: operation.type === "fork" || operation.type === "fork_missing"
					? "Forked into an unnamed session."
					: "Session changed.";
			if (movedDraft.text) {
				await bounded(
					reservation.worker.send({
						type: "prepare_terminal_move",
						bindingId: reservation.id,
						text: movedDraft.text,
					}),
					OPEN_MS,
					"Target worker did not accept the window draft",
				);
			}
			commitNativeWindow(reservation, id, { images: movedDraft.images, notice });
		} catch (error) {
			const refused = created
				? new DaemonError(
						"session_change_incomplete",
						`Target ${created.descriptor.activeSessionId} remains hosted; window did not move: ${String(error)}`,
					)
				: error;
			const { reservation } = window;
			// The target can fail while the source is still parking. Do not restore the source until
			// that park has settled; window loss retires it from the terminal queue.
			await window.parking?.catch(() => {});
			if (reservation && attachments.get(socket) === reservation) {
				releaseAttachment(reservation);
				assertAttachment(source);
				attachments.set(socket, source);
				source.committed = false;
				const ready = source.worker.send({ type: "attach_terminal", bindingId: source.id });
				writeTerminal(source, failure(id, refused));
				try {
					await bounded(ready, OPEN_MS, "Source worker did not restore its window");
					commitNativeWindow(source);
				} catch (restoreError) {
					disconnectAttachment(source.root, source.worker, {
						reason: String(restoreError).slice(0, TERMINAL_CLOSE_REASON_CHARS),
					});
				}
			}
			throw refused;
		} finally {
			source.moving = undefined;
		}
	}
	async function renameSession(
		root: Root | undefined,
		requested: string,
		bindingId?: string,
		file?: SessionFileIdentity,
	) {
		if (root?.closing || root?.removing || root?.opening || root?.renamingTo !== undefined)
			throw new DaemonError("session_change_pending", "A session change is already pending");
		const name = normalizeStoredSessionName(requested);
		if (!name) throw new DaemonError("invalid_command", "A session name is required");
		const conflict = nameConflict(root, name);
		if (conflict) throw conflict;
		if (root) root.renamingTo = name;
		try {
			if (root?.worker) return await root.worker.send({ type: "rename", bindingId, name, ...(file && { file }) });
			if (!file) throw new DaemonError("command_not_dispatched", "Session is not available");
			let saved = false;
			let publicationError: unknown;
			try {
				const writer = acquireSessionLease(file.path);
				try {
					const write = () => {
						assertSessionFile(writer, file);
						if (transcriptOwner(file.path) !== root || readSessionHeader(file.path).sessionId !== file.sessionId)
							throw new DaemonError(
								"location_mismatch",
								"Session ownership or header changed before the picker write",
							);
						SessionManager.open(file.path).appendSessionInfo(name);
						saved = true;
					};
					if (root && transport.kind === "cotal")
						withMeshName(transport.meshRoot, readSessionHeader(file.path), name, write);
					else write();
				} finally {
					writer.release();
				}
			} catch (error) {
				if (!saved) throw error;
				publicationError = error;
			}
			if (root) {
				try {
					root.descriptor.name = name;
					if (root.endpoint) root.endpoint = { ...root.endpoint, sessionName: name };
					persist();
					if (root.wakeMeshId) await mesh?.refreshParkedName(root.wakeMeshId, root, name, "publish-and-report");
				} catch (error) {
					publicationError ??= error;
				}
			}
			if (publicationError !== undefined)
				throw new DaemonError(
					"rename_partial",
					`Name saved to the transcript; publication failed: ${String(publicationError)}`,
				);
			return { name };
		} finally {
			if (root) root.renamingTo = undefined;
		}
	}
	function ownedTranscript(root: Root) {
		const { activeSessionId, cwd, sessionPath } = root.descriptor;
		if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(activeSessionId))
			throw new DaemonError("session_not_owned", "Delete needs the exact ID of a root created by this daemon");
		const directory = resolveSessionLocation(locations, cwd, undefined, () => sessionSetting).path;
		const path = join(canonicalSessionPath(directory), `${activeSessionId}.jsonl`);
		const file = lstatSync(path, { throwIfNoEntry: false });
		if (canonicalSessionPath(sessionPath) !== path || !file?.isFile())
			throw new DaemonError("session_not_owned", "Session does not have the generated root transcript path");
		const header = readSessionHeader(path);
		if (header.sessionId !== activeSessionId || header.cwd !== cwd || !header.unparentedRoot)
			throw new DaemonError(
				"session_not_owned",
				"Transcript does not identify an unparented root created by this daemon",
			);
		const children = readChildLedger(path).filter((child) => child.status !== "cancelled" || child.cleanupPending);
		if (children.length)
			throw new DaemonError(
				"session_has_children",
				`Delete refused: this session has children: ${children.map(({ id, sessionId }) => `${id} (${sessionId})`).join(", ")}`,
			);
		return { path, dev: file.dev, ino: file.ino, size: file.size };
	}
	async function deleteRoot(root: Root) {
		if (!mesh) throw new DaemonError("mesh_required", "Delete needs the shared mesh to prove session ownership");
		if (root.attachment)
			throw new DaemonError("session_already_active", "Delete refused while there is an attached window");
		const file = ownedTranscript(root);
		return removeOwnedRoot(root, file, mesh.rootEnrollment(root.descriptor.activeSessionId, file.path));
	}
	function retireDraft({ root, worker, id, committed }: Attachment, moved: boolean) {
		if (
			!committed ||
			root.draftBinding !== id ||
			root.worker !== worker ||
			root.attachment ||
			root.retiring ||
			root.closing ||
			root.removing ||
			root.renamingTo ||
			stopping ||
			[...worker.pending.values()].some(
				({ type }) => type === "prompt" || type === "mesh_deliver" || type === "family_deliver",
			)
		)
			return;
		const activeId = root.descriptor.activeSessionId;
		const log = (error: unknown) => console.error(`Cannot discard draft ${activeId}: ${String(error)}`);
		root.retiring = (async () => {
			lease.assertHeld();
			const file = ownedTranscript(root);
			const proof = mesh?.rootEnrollment(activeId, file.path);
			const result = await worker.send({ type: "retire_if_unused", moved });
			if (
				result === false ||
				stopping ||
				roots.get(activeId) !== root ||
				root.worker !== worker ||
				root.attachment ||
				root.closing ||
				root.removing
			)
				return;
			const size = (result as { size?: number } | undefined)?.size;
			if (typeof size !== "number") throw new Error("Worker did not confirm draft retirement");
			const deletion = removeOwnedRoot(root, file, proof, size);
			deletions.add(deletion);
			void deletion.catch(log).finally(() => deletions.delete(deletion));
		})()
			.catch(log)
			.finally(() => {
				root.retiring = undefined;
			});
	}
	async function removeOwnedRoot(
		root: Root,
		{ path, dev, ino }: ReturnType<typeof ownedTranscript>,
		proof?: ReturnType<CotalMesh["rootEnrollment"]>,
		unusedSize?: number,
	) {
		const id = root.descriptor.activeSessionId;
		root.removing = true;
		let step = "worker close";
		let transcriptRemoved = false;
		let meshRemoved = false;
		try {
			await close(root);
			step = "transcript lease acquisition";
			lease.assertHeld();
			const writer = acquireSessionLease(path);
			let releaseFailure: { error: unknown } | undefined;
			try {
				const assertCustody = () => {
					lease.assertHeld();
					writer.assertHeld();
				};
				const unlink = () => {
					const checked = ownedTranscript(root);
					if (
						checked.path !== path ||
						checked.dev !== dev ||
						checked.ino !== ino ||
						writer.sessionPath !== path ||
						(unusedSize !== undefined && checked.size !== unusedSize)
					)
						throw new Error("Transcript identity changed while closing the session");
					assertCustody();
					unlinkSync(path);
					transcriptRemoved = true;
					if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("Transcript still exists");
				};
				if (proof) await mesh!.deleteOwnedRoot(proof, assertCustody, unlink);
				else unlink();
				meshRemoved = true;
			} finally {
				try {
					writer.release();
				} catch (error) {
					if (meshRemoved) releaseFailure = { error };
					else console.error(`Could not release the transcript lease: ${String(error)}`);
				}
			}
			if (releaseFailure) {
				step = "transcript lease release";
				throw releaseFailure.error;
			}
			step = "roster save";
			roots.delete(id);
			persist();
			return { deleted: true };
		} catch (error) {
			const failure =
				error instanceof DaemonError && error.code === "delete_incomplete"
					? error
					: new DaemonError(
							"delete_incomplete",
							`Delete failed at ${step}: ${String(error)}. ${meshRemoved ? (proof ? "Transcript and mesh records removed." : "Transcript removed.") : "Transcript and mesh records not removed; worker may have stopped."} ${step === "roster save" ? "Roster save unconfirmed." : "Roster kept."}`,
						);
			root.lastError = failure.message;
			// After unlink, keep any residual roster entry unavailable for this supervisor lifetime.
			if (!transcriptRemoved) root.removing = false;
			throw failure;
		}
	}
	async function dispatch(command: Exclude<Command, { type: "shutdown" | "attach" | "launch" }>): Promise<unknown> {
		if (command.type === "list") {
			const roster = Array.from(roots.values(), summary);
			const visited = new Set<string>();
			const children = roster.flatMap((row) => {
				const parent = visitSessionPath(row.sessionPath, visited);
				return parent ? [...childRows(parent, row.cwd, row.workerPid, visited)] : [];
			});
			return {
				pid: process.pid,
				name: daemonName,
				socket: path,
				...(command.status
					? transport.kind === "native"
						? { agentMessageTransport: "native", ...(transport.notice ? { notice: transport.notice } : {}) }
						: {
								agentMessageTransport: "cotal",
								meshError: transport.kind === "refused" ? transport.reason : mesh?.reason,
							}
					: {}),
				sessions: [...roster, ...children],
			};
		}
		// Every other command changes a session, and only the state folder's owner may.
		lease.assertHeld();
		if (command.type === "notify") {
			const watcherName = "gate-watcher";
			const isWatcher = (name?: string) => normalizeStoredSessionName(name)?.toLowerCase() === watcherName;
			const candidates = [...roots.values()].filter((root) => isWatcher(root.descriptor.name));
			if (candidates.length > 1) {
				throw new DaemonError("mesh_not_stored", "This daemon has more than one session named gate-watcher");
			}
			const root = candidates[0];
			const sessionId = root?.wakeMeshId ?? root?.endpoint?.sessionId;
			const owner = root?.wakeMeshId ? root : root?.worker;
			const missingWatcher = () =>
				new DaemonError("mesh_not_stored", "This daemon has no enrolled session named gate-watcher");
			if (!root || !mesh || !sessionId || !owner) throw missingWatcher();
			const assertWatcher = () => {
				if (
					root.closing ||
					root.removing ||
					!isWatcher(root.descriptor.name) ||
					!mesh.ownsNamedEnrolledRoot(sessionId, owner, root.descriptor.sessionPath, watcherName)
				)
					throw missingWatcher();
			};
			assertWatcher();
			let message: string;
			const target = command.target.trim();
			try {
				if (!target) throw new Error("Agent message target cannot be empty");
				message = normalizeAgentSessionMessage(command.message);
			} catch (error) {
				throw new DaemonError("mesh_not_stored", String(error));
			}
			return mesh.send(sessionId, owner, target, message, {}, assertWatcher);
		}
		if (command.type === "create") {
			const { root, worker } = await createRoot(command);

			if (command.message) {
				try {
					await worker.send({
						type: "prompt",
						activeSessionId: root.descriptor.activeSessionId,
						message: command.message,
					});
				} catch (error) {
					const result = failure(root.descriptor.activeSessionId, error);
					return { ...summary(root), promptError: { code: result.code, message: result.error } };
				}
			}
			return summary(root);
		}
		const root =
			roots.get(command.activeSessionId) ??
			(command.type === "kill"
				? [...creating].find(
						(root) => root.attachment && root.descriptor.activeSessionId === command.activeSessionId,
					)
				: undefined);
		if (!root || root.removing || (root.closing && command.type !== "kill"))
			throw new DaemonError("command_not_dispatched", "Session is not available");
		if (command.type === "delete") {
			const deletion = deleteRoot(root);
			deletions.add(deletion);
			try {
				return await deletion;
			} finally {
				deletions.delete(deletion);
			}
		}
		if (command.type === "kill") {
			root.removing = true;
			try {
				await close(root);
			} catch (error) {
				root.removing = false;
				throw error;
			}
			roots.delete(command.activeSessionId);
			persist();
			return { closed: true };
		}
		if (command.type === "prompt") {
			assertPromptUnattached(root);
			const worker = await open(root, "reopen");
			lease.assertHeld();
			if (stopping || root.closing || root.removing || root.worker !== worker)
				throw new DaemonError("command_not_dispatched", "Session is not available");
			assertPromptUnattached(root);
			return worker.send(command);
		}
		if (command.type === "restart") await close(root, "Session worker restarted. Input was not resent.");
		const worker = await open(root, "reopen");
		if (command.type === "restart") return summary(root);
		return worker.send({ type: command.type });
	}
	function writeTerminal(binding: Attachment, frame: object) {
		const line = `${JSON.stringify(frame)}\n`;
		if (binding.socket.writableLength + Buffer.byteLength(line) > TERMINAL_BACKLOG_BYTES - TERMINAL_CLOSE_FRAME_BYTES)
			disconnectAttachment(binding.root, binding.worker, { reason: TERMINAL_OUTPUT_LIMIT_NOTICE });
		else binding.socket.write(line);
	}
	function relayInput(socket: Socket, incoming: unknown) {
		// A close reason can still be queued behind output. A late key must not destroy that socket.
		if (socket.writableEnded) return;
		const { frame, oversized } = decodeTerminalInput(incoming);
		const binding = attachments.get(socket);
		if (!binding) throw new DaemonError("invalid_terminal_frame", "Window is not attached");
		if (frame.bindingId !== binding.id) return;
		if (binding.committed) assertAttachment(binding);
		else {
			assertSocketOpen(socket);
			if (
				binding.root.attachment !== binding ||
				binding.root.worker !== binding.worker ||
				binding.root.closing ||
				binding.root.removing
			)
				return;
		}
		if (frame.type === "terminal_action_result" && !binding.committed) return;
		if (frame.type === "terminal_question_seen") {
			if (binding.committed || binding.question !== frame.sequence) return;
			binding.seen = frame.sequence;
			binding.pauseOpen?.(true);
		}
		if (
			frame.type === "terminal_input" &&
			!binding.committed &&
			(binding.question === undefined || binding.question !== binding.seen)
		)
			return;
		if (oversized && frame.type === "terminal_action_result") {
			if (
				!binding.worker.terminal.send({
					...frame,
					result: { kind: "cancelled", message: TERMINAL_INPUT_LIMIT_NOTICE },
				})
			)
				disconnectAttachment(binding.root, binding.worker);
		} else if (oversized) {
			writeTerminal(binding, {
				type: "terminal_notice",
				bindingId: binding.id,
				code: "terminal_input_too_large",
				message: TERMINAL_INPUT_LIMIT_NOTICE,
			});
		} else if (!binding.worker.terminal.send(frame)) disconnectAttachment(binding.root, binding.worker);
	}
	let shutdown: { socket: Socket; id: string } | undefined;
	let stop!: () => void;
	const stopped = new Promise<void>((resolve) => {
		stop = resolve;
	});
	const server = createServer((socket) => {
		clients.add(socket);
		const detach = () => {
			const attachment = attachments.get(socket);
			if (!attachment) return;
			attachments.delete(socket);
			releaseAttachment(attachment);
			if (attachment.source) releaseAttachment(attachment.source);
			else if (!attachment.moving) retireDraft(attachment, false);
		};
		socket.on("end", detach);
		socket.on("close", () => {
			detach();
			clients.delete(socket);
		});
		socket.on("error", () => socket.destroy());
		socket.write(`${JSON.stringify(greeting)}\n`);
		let windowRole = false;
		async function handleCommand(frame: unknown) {
			let id = "invalid";
			let reply: Reply;
			try {
				if (typeof frame === "object" && frame !== null && "id" in frame && typeof frame.id === "string")
					id = frame.id;
				const { command, locations: clientLocations } = decodeCommand(frame);
				const currentWindow = attachments.get(socket);
				if (currentWindow && !currentWindow.committed)
					throw new DaemonError(
						"command_not_dispatched",
						"Only the startup question may be answered before attachment",
					);
				if (command.type !== "attach" && requiresMatchingLocations(command)) {
					const cwd =
						command.type === "create" || command.type === "launch"
							? command.cwd
							: roots.get(command.activeSessionId)?.descriptor.cwd;
					assertLocations(clientLocations, cwd);
				}
				if (stopping) throw new DaemonError("command_not_dispatched", "Supervisor is shutting down");
				if (command.type === "shutdown") {
					stopping = true;
					shutdown = { socket, id };
					stop();
					return;
				}
				if (command.type === "attach") {
					windowRole = true;
					const root = resolveAttachRoot(command.activeSessionId);
					assertLocations(clientLocations, root.descriptor.cwd);
					await attachNativeWindow(root, socket, id);
					return;
				}
				if (command.type === "launch") {
					windowRole = true;
					await launchNativeWindow(command, socket, id);
					return;
				}
				if (command.type === "create" && command.window) {
					windowRole = true;
					if (command.message || attachments.has(socket))
						throw new DaemonError(
							"command_not_dispatched",
							"A window create cannot include a prompt or replace its current session",
						);
					const { root } = await createRoot(command, undefined, { socket, id });
					const binding = attachments.get(socket);
					if (binding?.root !== root)
						throw new DaemonError("command_not_dispatched", "Window was disconnected while opening");
					commitNativeWindow(binding, id);
					return;
				}
				if (currentWindow)
					throw new DaemonError("command_not_dispatched", "Use the attached terminal to send input");
				const data = await dispatch(command);
				reply = { id, success: true, data };
			} catch (error) {
				reply = failure(id, error);
			}
			if (socket.destroyed || socket.writableEnded) return;
			const binding = attachments.get(socket);
			if (binding) writeTerminal(binding, reply);
			else socket.write(`${JSON.stringify(reply)}\n`);
		}
		void (async () => {
			for await (const line of readSocketLines(socket, () => (windowRole ? TERMINAL_LINE_BYTES : undefined))) {
				let frame: unknown;
				try {
					frame = JSON.parse(line);
				} catch (error) {
					if (windowRole) throw error;
					socket.write(`${JSON.stringify(failure("invalid", error))}\n`);
					continue;
				}
				const kind = typeof frame === "object" && frame !== null && "type" in frame ? frame.type : undefined;
				// Terminal frames, unlike commands, must be dispatched in arrival order.
				if (windowRole ? kind !== "command" : typeof kind === "string" && kind.startsWith("terminal_"))
					relayInput(socket, frame);
				else void handleCommand(frame);
			}
		})().catch(() => socket.destroy());
	});
	let published = false;
	try {
		const existing = lstatSync(path, { throwIfNoEntry: false });
		if (existing && !existing.isSocket()) throw new Error("Daemon path is not a socket");
		chmodSync(dir, 0o700);
		if (existing) {
			const probe = createConnection(path);
			try {
				await once(probe, "connect");
				throw new Error("Daemon socket already in use");
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ECONNREFUSED")) throw error;
			} finally {
				probe.destroy();
			}
			// A dead socket stays until the rename below replaces it, behind the lease check.
		}
		if (existsSync(roster)) {
			const descriptors: Descriptor[] = JSON.parse(readFileSync(roster, "utf8"));
			for (const descriptor of descriptors) roots.set(descriptor.activeSessionId, { descriptor });
		}
		// libuv unlinks the name it bound when the server closes or the process exits, even after a
		// successor replaced it. Bind a temporary name, so only the lease holder ever removes `path`.
		// Padded to the final name's length, so a socket path too long to connect to already fails to bind.
		const bound = join(dir, `.${process.pid}`.padEnd(Buffer.byteLength(basename(path)), "_"));
		server.listen(bound);
		await once(server, "listening");
		chmodSync(bound, 0o600);
		lease.assertHeld();
		renameSync(bound, path);
		published = true;
		const announce = () => ready(process.pid, transport.kind === "native" ? transport.notice : undefined);
		if (!readyAfterRecovery) announce();
		const pending = Array.from(roots.values()).values();
		async function recover() {
			for (const root of pending) {
				try {
					await open(root, "reopen", true);
				} catch (error) {
					// An enrolled root can wake on a broker offer even after the startup lease wait expires.
					if (error instanceof DaemonError && error.code === "session_already_active") {
						await parkMeshRoot(root).catch((failure: unknown) => {
							root.lastError = String(failure);
						});
					}
				}
			}
		}
		const recoveries = Array.from({ length: ROSTER_OPEN_CONCURRENCY }, () => recover());
		// `pi-agent restart` lists the roots next, so it waits until each one has its outcome.
		if (readyAfterRecovery)
			void Promise.all(recoveries).then(() => {
				if (!stopping) announce();
			});
		process.once("SIGTERM", stop);
		await stopped;
	} finally {
		stopping = true;
		process.off("SIGTERM", stop);
		// An admitted delete must finish with the current state-folder owner and mesh.
		await Promise.allSettled(deletions);
		const results = await Promise.allSettled([...roots.values(), ...creating].map((root) => close(root)));
		if (mesh) results.push(...(await Promise.allSettled([mesh.close()])));
		// The socket belongs to the lease holder: remove it before releasing, and only while still holding.
		let held = published;
		try {
			lease.assertHeld();
		} catch {
			held = false;
		}
		if (held) rmSync(path, { force: true });
		// Closing the listener unlinks only the temporary name and keeps the shutdown connection open.
		if (server.listening) server.close();
		for (const socket of clients) if (socket !== shutdown?.socket) socket.destroy();
		if (!shutdown) lease.release();
		else {
			const { socket, id } = shutdown;
			let reply: Reply;
			try {
				lease.release();
				const failed = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
				reply =
					failed.length === 0
						? { id, success: true, data: { stopped: true } }
						: failed.length === 1
							? failure(id, failed[0].reason)
							: failure(
									id,
									new Error(
										failed
											.map((result) =>
												result.reason instanceof Error ? result.reason.message : String(result.reason),
											)
											.join("; "),
									),
								);
			} catch (error) {
				reply = failure(id, error);
			}
			if (!socket.destroyed) socket.end(`${JSON.stringify(reply)}\n`, () => socket.destroy());
		}
	}
}
/** Run the supervisor process started by the CLI. */
export async function runSupervisor(): Promise<void> {
	try {
		const readyAfterRecovery = process.argv[2] === READY_AFTER_RECOVERY;
		await supervise(undefined, undefined, process.argv[readyAfterRecovery ? 3 : 2], readyAfterRecovery);
	} catch (error) {
		process.send?.({ error: String(error), code: (error as NodeJS.ErrnoException)?.code });
		console.error(error);
		process.exitCode = 1;
	} finally {
		if (process.connected) process.disconnect();
	}
}

if (import.meta.main) {
	await runSupervisor();
}
