import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { basename, dirname, join, resolve } from "node:path";
import {
	resolveLocations,
	resolveProjectLocation,
	resolveSessionLocation,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { CotalMesh, selectMessageTransport } from "./cotal.ts";
import { readSessionHeader } from "./cotal-names.ts";
import { acquireSessionLease, canonicalSessionPath, SessionAlreadyActiveError, type SessionLease } from "./lease.ts";
import {
	type AgentMessageDelivery,
	type AgentSessionMessageEndpoint,
	normalizeAgentSessionMessage,
	type PeerRoot,
} from "./messages.ts";
import {
	type AttachEventFrame,
	type AttachmentSnapshot,
	attachmentSnapshot,
	type Command,
	DaemonError,
	type Descriptor,
	decodeCommand,
	type FamilyRequest,
	type ForkProjection,
	failure,
	greeting,
	type OpenMode,
	type Reply,
	readSocketLines,
	requiresMatchingLocations,
	type WorkerCommand,
	type WorkerOpened,
	type WorkerOutbound,
	workerLocationFrame,
} from "./protocol.ts";
import { childSessionPath, readChildLedger, writeAtomic } from "./storage.ts";

// Startup may initialize an SDK and global extensions before accepting commands.
const OPEN_MS = 60_000;
// Kernel shutdown can spend 5s each draining executions, snapshotting, draining host requests and exiting.
// Allow 10s more for the remaining extension cleanup and credential writes before escalation.
const CLOSE_MS = 30_000;
const ROSTER_OPEN_CONCURRENCY = 2;
const ATTACH_OUTPUT_LIMIT = 64 * 1024 * 1024;
// Give disconnect and each signal time to take effect before escalating.
const EXIT_MS = 5_000;
async function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new DaemonError("worker_timeout", label)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
function launchWorker() {
	return fork(new URL("./worker.js", import.meta.url), [], {
		stdio: ["ignore", "ignore", "inherit", "ipc"],
		execArgv: [],
	});
}
class RootWorker {
	readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	readonly exited: Promise<void>;
	readonly child: ReturnType<typeof launchWorker>;
	constructor(
		child: ReturnType<typeof launchWorker>,
		onExit: () => void,
		onFamilyRequest: (request: FamilyRequest) => Promise<unknown>,
		onAttachEvent: (event: AttachEventFrame) => void,
	) {
		this.child = child;
		this.child.on("message", async (reply: WorkerOutbound) => {
			if (reply.type === "attach_event") {
				onAttachEvent(reply);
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
		this.pending.set(id, waiter);
		try {
			this.child.send({ id, command }, (error) => {
				if (error) waiter.reject(new DaemonError("command_result_uncertain", error.message));
			});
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
	readonly sessionId: string;
	pendingEvents: string[] | undefined;
	moving?: true;
}
interface Root {
	attachment?: Attachment;
	renamingTo?: string;
	descriptor: Descriptor;
	endpoint?: AgentSessionMessageEndpoint;
	worker?: RootWorker;
	opening?: Promise<RootWorker>;
	closing?: Promise<void>;
	meshClosing?: Promise<void>;
	wakeMeshId?: string;
	wakeMeshClosing?: Promise<void>;
	removing?: boolean;
	lastError?: string;
}
export async function supervise(
	launch = launchWorker,
	ready: (pid: number, notice?: string) => void = (pid, notice) => process.send?.({ ready: true, pid, notice }),
	agentDirFlag?: string,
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
	function nameConflict(root: Root, name: string) {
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
		if (attachments.get(attachment.socket) === attachment) attachments.delete(attachment.socket);
		if (attachment.worker.child.connected) {
			void attachment.worker.send({ type: "detach", bindingId: attachment.id }).catch((error: unknown) => {
				if (attachment.worker.child.connected) console.error(`Could not detach window: ${String(error)}`);
			});
		}
	}
	function disconnectAttachment(root: Root, worker = root.worker) {
		const attachment = root.attachment;
		if (attachment && attachment.worker === worker) {
			const connected = attachments.get(attachment.socket) === attachment;
			releaseAttachment(attachment);
			if (connected) attachment.socket.destroy();
		}
	}
	function assertSocketOpen(socket: Socket) {
		lease.assertHeld();
		if (stopping || socket.destroyed || socket.readableEnded)
			throw new DaemonError("command_not_dispatched", "Daemon or window disconnected before the session change");
	}
	function reserveAttachment(root: Root, socket: Socket): Attachment {
		assertSocketOpen(socket);
		if (root.opening || root.closing || root.removing || !root.worker || !root.endpoint)
			throw new DaemonError("command_not_dispatched", "Session is not available to attach");
		if (root.attachment) throw new DaemonError("session_already_active", "An answering window is already attached");
		const attachment: Attachment = {
			id: randomUUID(),
			socket,
			worker: root.worker,
			root,
			sessionId: root.endpoint.sessionId,
			pendingEvents: [],
		};
		root.attachment = attachment;
		return attachment;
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
			root.endpoint?.sessionId !== sessionId
		)
			throw new DaemonError("command_not_dispatched", "Session is no longer available to attach");
	}
	async function readSnapshot(attachment: Attachment) {
		const snapshot = await attachment.worker.send({ type: "attach_snapshot", bindingId: attachment.id });
		assertAttachment(attachment);
		if (
			!Check(attachmentSnapshot, snapshot) ||
			snapshot.bindingId !== attachment.id ||
			snapshot.activeSessionId !== attachment.root.descriptor.activeSessionId ||
			snapshot.sessionId !== attachment.sessionId
		)
			throw new DaemonError("invalid_envelope", "Worker returned an invalid attachment snapshot");
		return snapshot;
	}
	function publishSnapshot(attachment: Attachment, id: string, snapshot: AttachmentSnapshot) {
		// No await between the snapshot and the events queued since the worker captured it.
		attachment.socket.write(`${JSON.stringify({ id, success: true, data: snapshot })}\n`);
		for (const event of attachment.pendingEvents ?? []) attachment.socket.write(event);
		attachment.pendingEvents = undefined;
	}
	function assertTargetIdentity(root: Root, sessionId: string, stage: "before" | "after") {
		const currentId = root.endpoint?.sessionId;
		if (stage === "before" && root.endpoint && currentId !== sessionId)
			throw new DaemonError("location_mismatch", "Target session header differs from the hosted session");
		if (stage === "after" && currentId !== sessionId)
			throw new DaemonError("location_mismatch", "Target session identity changed before attachment");
	}
	async function attach(root: Root, socket: Socket, id: string) {
		if (attachments.has(socket))
			throw new DaemonError("session_already_active", "An answering window is already attached");
		if (root.closing || root.removing)
			throw new DaemonError("command_not_dispatched", "Session is not available to attach");
		if (root.opening || !root.worker) {
			assertSocketOpen(socket);
			const { sessionId } = checkedSession(root.descriptor.sessionPath);
			assertTargetIdentity(root, sessionId, "before");
			await open(root, "reopen", undefined, { checkedHeader: { sessionId } });
			assertTargetIdentity(root, sessionId, "after");
			if (attachments.has(socket))
				throw new DaemonError("session_already_active", "An answering window is already attached");
		}
		const attachment = reserveAttachment(root, socket);
		attachments.set(socket, attachment);
		try {
			const snapshot = await readSnapshot(attachment);
			assertAttachment(attachment);
			publishSnapshot(attachment, id, snapshot);
		} catch (error) {
			releaseAttachment(attachment);
			throw error;
		}
	}
	async function open(
		root: Root,
		mode: OpenMode,
		recovering?: true,
		preparation?: { checkedHeader?: { sessionId: string; cwd?: string }; fork?: ForkProjection },
	): Promise<RootWorker> {
		if (stopping || root.removing || (roots.get(root.descriptor.activeSessionId) !== root && !creating.has(root)))
			throw new DaemonError("command_not_dispatched", "Session is closing");
		if (root.opening) return root.opening;
		if (root.worker) return Promise.resolve(root.worker);
		const closing = root.wakeMeshClosing ?? root.meshClosing;
		if (closing) {
			await closing;
			return open(root, mode, recovering, preparation);
		}
		// Recovery, wakes and restarts get here after awaiting; only the state folder's owner starts workers.
		lease.assertHeld();
		let renamed = false;
		const worker = new RootWorker(
			launch(),
			() => {
				disconnectAttachment(root, worker);
				if (root.worker === worker) root.worker = undefined;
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
			(frame) => {
				const binding = root.attachment;
				if (binding?.worker !== worker || binding.id !== frame.bindingId || binding.socket.destroyed) return;
				if (binding.pendingEvents) binding.pendingEvents.push(`${JSON.stringify(frame)}\n`);
				else if (binding.socket.writableLength > ATTACH_OUTPUT_LIMIT) disconnectAttachment(root, worker);
				else binding.socket.write(`${JSON.stringify(frame)}\n`);
			},
		);
		root.worker = worker;
		root.opening = (async () => {
			try {
				const result = (await bounded(
					worker.send({
						type: "open",
						descriptor: root.descriptor,
						locations,
						sessionSetting: sessionSetting ?? null,
						mode,
						recovering,
						...preparation,
						...(transport.kind !== "native"
							? { mesh: { root: transport.kind === "cotal" ? transport.meshRoot : undefined } }
							: {}),
					}),
					OPEN_MS,
					"Worker did not open",
				)) as WorkerOpened;
				root.lastError = undefined;
				if (!renamed) root.endpoint = result?.endpoint;
				return worker;
			} catch (error) {
				root.lastError = String(error);
				await worker.terminate();
				throw error;
			} finally {
				root.opening = undefined;
			}
		})();
		return root.opening;
	}
	function close(root: Root) {
		root.closing ??= (async () => {
			disconnectAttachment(root);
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
	function assertInputBinding(
		command: Extract<Command, { type: "prompt" | "abort" | "extension_ui_response" }>,
		root: Root,
		socket: Socket,
	) {
		const binding = root.attachment;
		if (command.type === "prompt" && binding?.socket === socket && binding.moving)
			throw new DaemonError("session_change_pending", "Wait for the session change before sending a prompt");
		if (command.type === "prompt" && binding && binding.socket !== socket)
			throw new DaemonError("session_already_active", "Use the attached answering window to prompt this session");
		if (binding || command.bindingId !== undefined || attachments.has(socket)) {
			if (
				!binding ||
				binding.socket !== socket ||
				command.bindingId !== binding.id ||
				binding.worker !== root.worker ||
				binding.sessionId !== root.endpoint?.sessionId ||
				binding.pendingEvents ||
				socket.destroyed ||
				socket.readableEnded
			)
				throw new DaemonError("command_not_dispatched", "Window is not bound to this live session");
		}
	}
	function assertUnownedSessionPath(path: string) {
		const canonical = canonicalSessionPath(path);
		for (const { descriptor } of [...roots.values(), ...creating]) {
			let existing: string;
			try {
				existing = canonicalSessionPath(descriptor.sessionPath);
			} catch {
				// An unreadable stored path does not make an unrelated requested path invalid.
				existing = resolve(descriptor.sessionPath);
			}
			if (existing === canonical)
				throw new DaemonError(
					"session_already_active",
					`Session file is already hosted by ${descriptor.activeSessionId}`,
				);
		}
	}
	async function createRoot(
		command: Extract<Command, { type: "create" }>,
		preparation?: { checkedHeader?: { sessionId: string; cwd?: string }; fork?: ForkProjection },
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
			worker = await open(root, command.sessionPath ? "import" : "create", undefined, preparation);
			if (stopping) throw new DaemonError("command_not_dispatched", "Supervisor is shutting down");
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
	async function moveAttachment(
		command: Extract<Command, { type: "move" }>,
		socket: Socket,
		id: string,
		clientLocations?: Record<string, string>,
	) {
		const source = attachments.get(socket);
		if (
			!source ||
			source.pendingEvents ||
			source.id !== command.bindingId ||
			source.root.descriptor.activeSessionId !== command.activeSessionId
		)
			throw new DaemonError("command_not_dispatched", "Window is not bound to this live session");
		assertAttachment(source);
		if (source.moving) throw new DaemonError("session_change_pending", "A session change is already pending");
		source.moving = true;
		let created: Root | undefined;
		let provisional: Attachment | undefined;
		const releaseProvisional = () => {
			if (provisional) releaseAttachment(provisional);
		};
		try {
			const { operation } = command;
			if (operation.type === "rename") {
				if (source.root.renamingTo !== undefined)
					throw new DaemonError("session_change_pending", "A session change is already pending");
				const name = normalizeStoredSessionName(operation.name);
				if (!name) throw new DaemonError("invalid_command", "A session name is required");
				const conflict = nameConflict(source.root, name);
				if (conflict) throw conflict;
				source.root.renamingTo = name;
				try {
					const data = await source.worker.send({ type: "rename", bindingId: source.id, name });
					if (!socket.destroyed) socket.write(`${JSON.stringify({ id, success: true, data })}\n`);
				} finally {
					source.root.renamingTo = undefined;
				}
				return;
			}
			const bindingId = source.id;
			const { cwd } = source.root.descriptor;
			let target: Root;
			let draft: string | undefined;
			if (operation.type === "switch") {
				const candidate = resolveAttachRoot(operation.targetId);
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
				assertLocations(clientLocations, candidate.descriptor.cwd);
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
				if (candidate.opening || !candidate.worker) {
					await open(candidate, "reopen", undefined, { checkedHeader: { sessionId } });
					assertAttachment(source);
				}
				assertTargetIdentity(candidate, sessionId, "after");
				target = candidate;
			} else if (operation.type === "import") {
				const path = canonicalSessionPath(resolve(cwd, operation.path));
				assertUnownedSessionPath(path);
				const header = checkedSession(path);
				if (!header.cwd || !statSync(header.cwd).isDirectory())
					throw new DaemonError("invalid_session", "Target session project is not available");
				const checkedHeader = { sessionId: header.sessionId, cwd: resolve(header.cwd) };
				assertLocations(clientLocations, checkedHeader.cwd);
				await source.worker.send({ type: "before_switch", bindingId, reason: "resume", path });
				assertAttachment(source);
				({ root: created } = await createRoot(
					{ type: "create", cwd: checkedHeader.cwd, sessionPath: path },
					{ checkedHeader },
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
				({ root: created } = await createRoot({ type: "create", cwd }, { fork }));
				target = created;
				draft = fork.draft;
			} else {
				await source.worker.send({ type: "before_switch", bindingId, reason: "new" });
				assertAttachment(source);
				({ root: created } = await createRoot({ type: "create", cwd }));
				target = created;
			}
			assertAttachment(source);
			provisional = reserveAttachment(target, socket);
			socket.once("end", releaseProvisional);
			socket.once("close", releaseProvisional);
			const snapshot = await readSnapshot(provisional);
			assertAttachment(provisional);
			assertAttachment(source);
			const replacement = provisional;
			// Commit the binding once, with no await while the source is being detached.
			attachments.set(socket, replacement);
			provisional = undefined;
			releaseAttachment(source);
			publishSnapshot(replacement, id, { ...snapshot, draft });
		} catch (error) {
			if (!created) throw error;
			throw new DaemonError(
				"session_change_incomplete",
				`Target ${created.descriptor.activeSessionId} remains hosted; window did not move: ${String(error)}`,
			);
		} finally {
			releaseProvisional();
			socket.off("end", releaseProvisional);
			socket.off("close", releaseProvisional);
			source.moving = undefined;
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
		return { path, dev: file.dev, ino: file.ino };
	}
	async function deleteRoot(root: Root) {
		if (!mesh) throw new DaemonError("mesh_required", "Delete needs the shared mesh to prove session ownership");
		if (root.attachment)
			throw new DaemonError("session_already_active", "Delete refused while there is an attached window");
		const { path, dev, ino } = ownedTranscript(root);
		const id = root.descriptor.activeSessionId;
		const proof = mesh.rootEnrollment(id, path);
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
					if (checked.path !== path || checked.dev !== dev || checked.ino !== ino || writer.sessionPath !== path)
						throw new Error("Transcript identity changed while closing the session");
					assertCustody();
					unlinkSync(path);
					transcriptRemoved = true;
					if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("Transcript still exists");
				};
				await mesh.deleteOwnedRoot(proof, assertCustody, unlink);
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
							`Delete failed at ${step}: ${String(error)}. ${meshRemoved ? "Transcript and mesh records removed." : "Transcript and mesh records not removed; worker may have stopped."} ${step === "roster save" ? "Roster save unconfirmed." : "Roster kept."}`,
						);
			root.lastError = failure.message;
			// After unlink, keep any residual roster entry unavailable for this supervisor lifetime.
			if (!transcriptRemoved) root.removing = false;
			throw failure;
		}
	}
	async function dispatch(
		command: Exclude<Command, { type: "shutdown" | "attach" | "move" }>,
		socket: Socket,
	): Promise<unknown> {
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
		const root = roots.get(command.activeSessionId);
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
		if (
			command.type === "prompt" ||
			command.type === "extension_ui_response" ||
			(command.type === "abort" && command.bindingId !== undefined)
		) {
			assertInputBinding(command, root, socket);
			const worker = await open(root, "reopen");
			lease.assertHeld();
			if (stopping || root.closing || root.removing || root.worker !== worker)
				throw new DaemonError("command_not_dispatched", "Session is not available");
			assertInputBinding(command, root, socket);
			return worker.send(command);
		}
		if (command.type === "restart") await close(root);
		const worker = await open(root, "reopen");
		if (command.type === "restart") return summary(root);
		return worker.send({ type: command.type });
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
			if (attachment) releaseAttachment(attachment);
		};
		socket.on("end", detach);
		socket.on("close", () => {
			detach();
			clients.delete(socket);
		});
		socket.on("error", () => socket.destroy());
		socket.write(`${JSON.stringify(greeting)}\n`);
		async function handleLine(line: string) {
			let id = "invalid";
			let reply: Reply;
			try {
				const frame: unknown = JSON.parse(line);
				if (typeof frame === "object" && frame !== null && "id" in frame && typeof frame.id === "string")
					id = frame.id;
				const { command, locations: clientLocations } = decodeCommand(frame);
				if (command.type !== "attach" && requiresMatchingLocations(command)) {
					const cwd = command.type === "create" ? command.cwd : roots.get(command.activeSessionId)?.descriptor.cwd;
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
					const root = resolveAttachRoot(command.activeSessionId);
					assertLocations(clientLocations, root.descriptor.cwd);
					await attach(root, socket, id);
					return;
				}
				if (command.type === "move") {
					await moveAttachment(command, socket, id, clientLocations);
					return;
				}
				const data = await dispatch(command, socket);
				reply = { id, success: true, data };
			} catch (error) {
				reply = failure(id, error);
			}
			if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
		}
		void (async () => {
			// A slow command must not block the next command on the window.
			for await (const line of readSocketLines(socket)) void handleLine(line);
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
		ready(process.pid, transport.kind === "native" ? transport.notice : undefined);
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
		for (let i = 0; i < ROSTER_OPEN_CONCURRENCY; i++) void recover();
		process.once("SIGTERM", stop);
		await stopped;
	} finally {
		stopping = true;
		process.off("SIGTERM", stop);
		// An admitted delete must finish with the current state-folder owner and mesh.
		await Promise.allSettled(deletions);
		const results = await Promise.allSettled([...roots.values(), ...creating].map(close));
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
if (import.meta.main) {
	try {
		await supervise(undefined, undefined, process.argv[2]);
	} catch (error) {
		process.send?.({ error: String(error), code: (error as NodeJS.ErrnoException)?.code });
		console.error(error);
		process.exitCode = 1;
	} finally {
		if (process.connected) process.disconnect();
	}
}
