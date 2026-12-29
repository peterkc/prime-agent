import { accessSync, constants, existsSync, lstatSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
	assertLifecycleToken,
	CotalEndpoint,
	type CotalMessage,
	type Delivery,
	deprovisionAgent,
	isAccountNkey,
	type MessageMeta,
	mintCreds,
	mintLifecycleUid,
	mkSecretDir,
	newIdentity,
	provisionAgent,
	type SpaceAuth,
	writeSecretFileCreateOnly,
} from "@cotal-ai/core";
import { getMeshDir, getSettingsPath } from "@earendil-works/pi-coding-agent";
import {
	assertExternalAgyPeer,
	type DirectoryEntry,
	directoryEntries,
	directoryPath,
	type Enrollment,
	json,
	meshError,
	object,
	readEnrollment,
	readSessionHeader,
	recordPath,
	withMeshName,
} from "./cotal-names.ts";
import { acquireSessionLease, canonicalSessionPath, SessionAlreadyActiveError, type SessionLease } from "./lease.ts";
import {
	AGENT_MESSAGE_CUSTOM_TYPE,
	type AgentMessageDelivery,
	type AgentMessageReceipt,
	type AgentMessageSchedulingOptions,
	type AgentSessionMessageEndpoint,
	agentMessageCanWait,
	normalizeAgentSessionMessage,
	parseAgentMessageScheduling,
} from "./messages.ts";
import { DaemonError, type Descriptor } from "./protocol.ts";
import { writeAtomic } from "./storage.ts";

export { withMeshName };

const CLAIMED = "claimed by another daemon";
const CAN_WAIT = "[prime-agent-message v1 can_wait=true]";
const SEND_MS = 30_000;

export type MessageTransport =
	| { kind: "native"; notice?: string }
	| { kind: "refused"; reason: string }
	| { kind: "cotal"; meshRoot: string; config: MeshConfiguration; followUp: boolean };

interface MeshConfiguration {
	readonly space: string;
	readonly server: string;
}

export interface MeshSession {
	readonly endpoint: AgentSessionMessageEndpoint;
	readonly path: string;
	readonly creating?: boolean;
}

export function selectMessageTransport(agentDir: string, path = process.env.PATH ?? ""): MessageTransport {
	let settings: Record<string, unknown> | undefined;
	try {
		settings = json(getSettingsPath(agentDir));
	} catch (error) {
		return { kind: "refused", reason: meshError(error) };
	}
	if (settings?.agentMessageTransport === "native") return { kind: "native" };
	if (
		!path
			.split(delimiter)
			.filter(Boolean)
			.some((dir) => {
				const cli = join(dir, process.platform === "win32" ? "cotal.cmd" : "cotal");
				try {
					accessSync(cli, constants.X_OK);
					return !lstatSync(cli).isDirectory();
				} catch {
					return false;
				}
			})
	)
		return { kind: "native", notice: "Cotal CLI not found on PATH; using native agent messages until restart" };
	const meshRoot = getMeshDir(agentDir);
	const configPath = join(meshRoot, "mesh.json");
	if (!existsSync(configPath))
		return {
			kind: "native",
			notice: "Cotal mesh configuration not found; using native agent messages until restart",
		};
	try {
		const value = json(configPath);
		const { space, server } = value ?? {};
		const port = typeof server === "string" ? /^nats:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(server) : null;
		if (typeof space !== "string" || !space.trim() || !port || Number(port[1]) > 65_535 || typeof server !== "string")
			throw new Error("Mesh configuration requires a space and a nats://127.0.0.1:<port> server");
		readSigner(meshRoot, space);
		return { kind: "cotal", meshRoot, config: { space, server }, followUp: settings?.agentMessageCanWait !== false };
	} catch (error) {
		return { kind: "refused", reason: meshError(error) };
	}
}

function readSigner(root: string, space: string): SpaceAuth {
	const value = json(join(root, "signer.json"), true);
	const account = object(value?.account);
	if (value?.space !== space || !isAccountNkey(account?.pub) || typeof account?.signingSeed !== "string")
		throw new Error("Mesh signer is missing or invalid for the configured space");
	return {
		space,
		operator: { seed: "", jwt: "" },
		account: { pub: account.pub, signingSeed: account.signingSeed, seed: "", jwt: "", signingPub: "" },
		sys: { pub: "", jwt: "" },
	};
}

function ensureEnrollment(root: string, id: string, file: string): Enrollment {
	const existing = readEnrollment(root, id);
	if (existing) {
		if (existing.sessionFile !== file) throw new Error("Enrollment belongs to a different transcript");
		return existing;
	}
	const record = {
		sessionId: id,
		sessionFile: file,
		identity: newIdentity(),
		lifecycleUid: mintLifecycleUid(),
		allowSubscribe: [],
	};
	writeSecretFileCreateOnly(recordPath(root, id), `${JSON.stringify(record)}\n`);
	return record;
}

function notStored(reason: string) {
	return new DaemonError("mesh_not_stored", `Message was not stored: ${reason}`);
}

interface Resident {
	session: MeshSession;
	header?: ReturnType<typeof readSessionHeader>;
	readonly handoff: (delivery: AgentMessageDelivery, id: string, mode: "steer" | "follow_up") => Promise<void>;
	readonly owner: object;
	readonly abort: AbortController;
	endpoint?: CotalEndpoint;
	claim?: SessionLease;
	failure?: string;
	startup?: Promise<void>;
	nameUpdate?: Promise<void>;
	closing?: Promise<void>;
	connected: boolean;
}

interface RootEnrollment {
	readonly sessionId: string;
	readonly path: string;
	readonly principal: string;
	readonly lifecycleUid: string;
	readonly publishedName: string | undefined;
}

/** One identity, lease and resident connection per session, all owned by the supervisor. */
export class CotalMesh {
	private readonly chosen: Extract<MessageTransport, { kind: "cotal" }>;
	private readonly socket: string;
	private readonly sessions = new Map<string, Resident>();
	private readonly inFlight = new Set<string>();

	constructor(chosen: Extract<MessageTransport, { kind: "cotal" }>, socket: string) {
		this.chosen = chosen;
		this.socket = socket;
	}

	get reason() {
		return [...this.sessions.values()].find((row) => row.failure && row.failure !== CLAIMED)?.failure;
	}

	enrolledRoot(descriptor: Descriptor): MeshSession | undefined {
		const path = canonicalSessionPath(descriptor.sessionPath);
		const info = readSessionHeader(path);
		const record = readEnrollment(this.chosen.meshRoot, info.sessionId);
		if (record?.sessionFile !== path) return;
		return {
			path,
			endpoint: {
				sessionId: info.sessionId,
				activeSessionId: descriptor.activeSessionId,
				sessionName: descriptor.name,
				runtimeKind: "top-level",
			},
		};
	}

	hasRegistration(sessionId: string): boolean {
		return this.sessions.has(sessionId);
	}

	registrationFailure(sessionId: string): string | undefined {
		return this.sessions.get(sessionId)?.failure;
	}

	async hasEndpoint(sessionId: string, owner: object): Promise<boolean> {
		const row = this.sessions.get(sessionId);
		if (!row || row.owner !== owner) return false;
		await row.startup;
		return row.endpoint !== undefined && !row.failure && !row.abort.signal.aborted;
	}

	async register(session: MeshSession, owner: object, handoff: Resident["handoff"]): Promise<void> {
		const id = session.endpoint.sessionId;
		if (this.sessions.has(id)) throw new Error("Mesh session already registered");
		const row: Resident = { session, owner, handoff, abort: new AbortController(), connected: false };
		this.sessions.set(id, row);
		try {
			await this.enroll(row);
		} catch (error) {
			// Failed startup has stopped the endpoint. A concurrent remove still owns its cleanup.
			if (this.sessions.get(id) === row && !row.closing) this.sessions.delete(id);
			throw error;
		}
	}

	private async enroll(row: Resident): Promise<void> {
		row.startup ??= this.start(row).catch((error: unknown) => {
			if (row.session.creating && error instanceof DaemonError && error.code === "session_name_in_use") throw error;
			const reason =
				error instanceof SessionAlreadyActiveError &&
				(error.sessionPath ===
					canonicalSessionPath(recordPath(this.chosen.meshRoot, row.session.endpoint.sessionId)) ||
					error.sessionPath === canonicalSessionPath(join(this.chosen.meshRoot, "names")))
					? CLAIMED
					: meshError(error);
			if (row.failure !== reason) console.error(`Mesh session ${row.session.endpoint.sessionId}: ${reason}`);
			row.failure = reason;
		});
		try {
			await row.startup;
		} finally {
			row.startup = undefined;
		}
	}

	private async start(row: Resident): Promise<void> {
		const { meshRoot, config } = this.chosen;
		const id = row.session.endpoint.sessionId;
		const file = canonicalSessionPath(row.session.path);
		const header = readSessionHeader(file, id);
		row.header = header;
		mkSecretDir(join(meshRoot, "enrollments"));
		row.claim = acquireSessionLease(recordPath(meshRoot, id));
		try {
			const record = ensureEnrollment(meshRoot, id, file);
			const auth = readSigner(meshRoot, config.space);
			const provisioner = new CotalEndpoint({
				space: config.space,
				servers: config.server,
				creds: await mintCreds(auth, newIdentity(), "provisioner"),
				channels: [],
				consume: false,
				registerPresence: false,
				watchPresence: false,
				watchChannels: false,
				card: { name: "prime-mesh-provisioner", role: "provisioner", kind: "endpoint" },
			});
			provisioner.on("error", (error: unknown) => console.error(meshError(error)));
			try {
				await provisioner.start();
				await provisionAgent(provisioner, auth, record.identity, {
					lifecycleUid: record.lifecycleUid,
					allowSubscribe: record.allowSubscribe,
					subscribe: record.allowSubscribe,
				});
			} finally {
				await provisioner.stop();
			}
			row.abort.signal.throwIfAborted();
			const endpoint = new CotalEndpoint({
				space: config.space,
				servers: config.server,
				card: { name: row.session.endpoint.sessionName ?? id, id: record.identity.id, kind: "agent" },
				lifecycleUid: record.lifecycleUid,
				channels: [],
				watchPresence: false,
				watchChannels: false,
				creds: () =>
					mintCreds(readSigner(meshRoot, config.space), record.identity, "agent", {
						lifecycleUid: record.lifecycleUid,
						allowSubscribe: record.allowSubscribe,
						expiresInSeconds: 3600,
					}),
			});
			row.endpoint = endpoint;
			endpoint.on("error", (error: unknown) => console.error(meshError(error)));
			endpoint.on("warning", (error: unknown) => console.error(meshError(error)));
			let bound = false;
			endpoint.on("connection", ({ connected }) => {
				bound = connected;
				row.connected = connected;
			});
			// An in-place reconnect reports only the transport; it keeps the bind.
			endpoint.on("transport", ({ connected }) => {
				row.connected = connected && bound;
			});
			endpoint.on("message", (message: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
				if (meta.kind === "dm" && delivery.durable) void this.receive(row, header, message, delivery);
			});
			await endpoint.start();
			row.abort.signal.throwIfAborted();
			await this.publishName(row, endpoint, header);
			row.failure = undefined;
		} catch (error) {
			await this.stop(row);
			throw error;
		}
	}

	private publishName(
		row: Resident,
		endpoint: CotalEndpoint,
		header: ReturnType<typeof readSessionHeader>,
		session = row.session,
	) {
		const { meshRoot } = this.chosen;
		const id = session.endpoint.sessionId;
		mkSecretDir(join(meshRoot, "directory"));
		return waitForNameLease(meshRoot, row.abort.signal, () => {
			const name = session.endpoint.sessionName ?? id;
			const publish = (idOnly: boolean) =>
				writeAtomic(
					directoryPath(meshRoot, id),
					JSON.stringify({
						sessionId: id,
						name,
						principal: endpoint.card.id,
						homeSocket: this.socket,
						idOnly,
					}),
				);
			try {
				withMeshName(meshRoot, header, name, () => publish(false), acquireSessionLease);
			} catch (error) {
				if (session.creating || !(error instanceof DaemonError) || error.code !== "session_name_in_use")
					throw error;
				console.warn(`Mesh session ${id} is reachable only by ID: ${meshError(error)}`);
				publish(true);
			}
		});
	}

	async refreshParkedName(
		sessionId: string,
		owner: object,
		name: string | undefined,
		mode: "publish" | "publish-and-report" = "publish",
	) {
		await this.updateName(sessionId, owner, name, mode);
	}

	async rename(sessionId: string, owner: object, name: string | undefined) {
		await this.updateName(sessionId, owner, name);
	}

	private async updateName(
		sessionId: string,
		owner: object,
		name: string | undefined,
		mode?: "publish" | "publish-and-report",
	) {
		const publish = mode !== undefined;
		const row = this.sessions.get(sessionId);
		if (row?.owner !== owner) return;
		const session = { ...row.session, endpoint: { ...row.session.endpoint, sessionName: name } };
		// A worker rename must reach any enrollment already in progress.
		if (!publish) row.session = session;
		row.nameUpdate = (row.nameUpdate ?? Promise.resolve())
			.catch(() => {})
			.then(async () => {
				try {
					await row.startup;
					if (row.abort.signal.aborted) return;
					await row.endpoint?.setCardName(name ?? sessionId);
					if (row.abort.signal.aborted) return;
					if (publish && row.endpoint && row.header) {
						await this.publishName(row, row.endpoint, row.header, session);
						row.failure = undefined;
					}
					if (publish) row.session = session;
				} catch (error) {
					if (!publish) throw error;
					row.failure = meshError(error);
					console.error(`Mesh session ${sessionId}: ${row.failure}`);
					if (mode === "publish-and-report") throw new Error(row.failure, { cause: error });
				}
			});
		await row.nameUpdate;
	}

	private peerInfo(entry: DirectoryEntry) {
		const record = readEnrollment(this.chosen.meshRoot, entry.sessionId);
		if (!record || !existsSync(record.sessionFile)) throw new Error("Target is no longer enrolled");
		const local = this.sessions.get(entry.sessionId);
		const header =
			entry.homeSocket === this.socket && local?.session.path === record.sessionFile ? local.header : undefined;
		return { path: record.sessionFile, header: header ?? readSessionHeader(record.sessionFile, entry.sessionId) };
	}

	async remove(sessionId: string, owner: object) {
		const row = this.sessions.get(sessionId);
		if (row?.owner !== owner) return;
		row.abort.abort();
		row.closing ??= (async () => {
			// Enrollment reports startup failures to its caller; cleanup still owns the row.
			await row.startup?.catch(() => {});
			await this.stop(row);
			if (this.sessions.get(sessionId) === row) this.sessions.delete(sessionId);
		})();
		await row.closing;
	}

	async close(owner?: object) {
		await Promise.all(
			[...this.sessions.entries()]
				.filter(([, row]) => !owner || row.owner === owner)
				.map(([id, row]) => this.remove(id, row.owner)),
		);
	}

	private async stop(row: Resident) {
		row.connected = false;
		await row.endpoint?.stop();
		row.endpoint = undefined;
		row.claim?.release();
		row.claim = undefined;
	}

	async delete(sessionId: string, file: string) {
		const { meshRoot } = this.chosen;
		const path = canonicalSessionPath(file);
		const record = readEnrollment(meshRoot, sessionId);
		if (!record || record.sessionFile !== path || existsSync(path)) return;
		const resident = this.sessions.get(sessionId);
		if (resident) await this.remove(sessionId, resident.owner);
		const claim = acquireSessionLease(recordPath(meshRoot, sessionId));
		try {
			if (existsSync(path) || readEnrollment(meshRoot, sessionId)?.lifecycleUid !== record.lifecycleUid) return;
			await this.deprovision(record.identity.id, record.lifecycleUid);
			rmSync(directoryPath(meshRoot, sessionId), { force: true });
			rmSync(recordPath(meshRoot, sessionId), { force: true });
		} finally {
			claim.release();
		}
	}

	/** Pin the exact local mesh identity without stopping its endpoint. */
	rootEnrollment(sessionId: string, path: string): RootEnrollment {
		const { meshRoot } = this.chosen;
		const record = readEnrollment(meshRoot, sessionId);
		const rowPath = directoryPath(meshRoot, sessionId);
		const row = lstatSync(rowPath, { throwIfNoEntry: false })?.isFile() ? json(rowPath) : undefined;
		if (
			!record ||
			record.sessionFile !== path ||
			row?.sessionId !== sessionId ||
			row.principal !== `local.${record.identity.id}` ||
			row.homeSocket !== this.socket
		)
			throw new DaemonError("session_not_owned", "The shared mesh does not prove ownership of this session");
		try {
			const lifecycleUid = assertLifecycleToken(record.lifecycleUid);
			const publishedName = row.idOnly !== true && typeof row.name === "string" ? row.name : undefined;
			return { sessionId, path, principal: record.identity.id, lifecycleUid, publishedName };
		} catch {
			throw new DaemonError("session_not_owned", "Invalid shared mesh lifecycle UID");
		}
	}

	/** The supervisor holds the transcript lease and closes its endpoint before taking this claim. */
	async deleteOwnedRoot(proof: RootEnrollment, assertCustody: () => void, unlink: () => void) {
		const { sessionId, path, principal, lifecycleUid } = proof;
		const { meshRoot } = this.chosen;
		const directory = directoryPath(meshRoot, sessionId);
		const enrollment = recordPath(meshRoot, sessionId);
		const removed: string[] = [];
		let step = "enrollment claim";
		let claim: SessionLease | undefined;
		let failure: DaemonError | undefined;
		try {
			const acquired = acquireSessionLease(enrollment);
			claim = acquired;
			const verify = () => {
				acquired.assertHeld();
				assertCustody();
				const current = this.rootEnrollment(sessionId, path);
				if (current.principal !== principal || current.lifecycleUid !== lifecycleUid)
					throw new DaemonError("session_not_owned", "Mesh identity changed while closing the session");
			};
			step = "ownership recheck";
			verify();
			step = "transcript unlink";
			unlink();
			removed.push("transcript");
			step = "broker deprovision";
			await this.deprovision(principal, lifecycleUid);
			removed.push("broker enrollment");
			step = "mesh ownership recheck after deprovision";
			verify();
			step = "directory row removal";
			rmSync(directory);
			if (lstatSync(directory, { throwIfNoEntry: false })) throw new Error("Directory row still exists");
			removed.push("directory row");
			step = "enrollment file removal";
			rmSync(enrollment);
			if (lstatSync(enrollment, { throwIfNoEntry: false })) throw new Error("Enrollment file still exists");
			removed.push("enrollment file");
		} catch (error) {
			const remaining = ["transcript", "broker enrollment", "directory row", "enrollment file"].filter(
				(item) => !removed.includes(item),
			);
			failure = new DaemonError(
				"delete_incomplete",
				`Delete failed at ${step}: ${meshError(error)}. Confirmed removed: ${removed.join(", ") || "none"}. Remain or unconfirmed: ${remaining.join(", ")}. Roster kept.`,
			);
		} finally {
			try {
				claim?.release();
			} catch (error) {
				if (failure) console.error(`Could not release the enrollment claim: ${meshError(error)}`);
				else
					failure = new DaemonError(
						"delete_incomplete",
						`Delete failed at enrollment claim release: ${meshError(error)}. Transcript and mesh records removed. Roster kept.`,
					);
			}
		}
		if (failure) throw failure;
	}

	private async deprovision(principal: string, lifecycleUid: string) {
		const { config, meshRoot } = this.chosen;
		const auth = readSigner(meshRoot, config.space);
		const creds = await mintCreds(auth, newIdentity(), "deprovisioner", {
			deprovisionTarget: { principal, lifecycleUid },
		});
		await deprovisionAgent({ servers: config.server, space: config.space, targetId: principal, lifecycleUid, creds });
	}

	/** Check an existing named root sender without opening a worker or enrolling it. */
	ownsNamedEnrolledRoot(sessionId: string, owner: object, path: string, name: string): boolean {
		const row = this.sessions.get(sessionId);
		if (!row || row.owner !== owner || row.startup || row.failure || row.abort.signal.aborted || !row.endpoint)
			return false;
		try {
			const proof = this.rootEnrollment(sessionId, canonicalSessionPath(path));
			return (
				row.endpoint.card.id === `local.${proof.principal}` &&
				row.session.endpoint.sessionName?.toLowerCase() === name &&
				proof.publishedName?.toLowerCase() === name
			);
		} catch {
			return false;
		}
	}

	async send(
		sessionId: string,
		owner: object,
		target: string,
		message: string,
		scheduling: AgentMessageSchedulingOptions,
		assertSender?: () => void,
	): Promise<AgentMessageReceipt> {
		const deadline = Date.now() + SEND_MS;
		const row = this.sessions.get(sessionId);
		if (!row || row.owner !== owner || row.abort.signal.aborted) throw notStored("sender is not enrolled");
		if (row.failure === CLAIMED) {
			try {
				await within(this.enroll(row), deadline);
			} catch (error) {
				throw notStored(meshError(error));
			}
		}
		const { meshRoot, config, followUp } = this.chosen;
		const endpoint = row.endpoint;
		if (!endpoint) throw notStored(row.failure ?? "sender is not enrolled");
		let recipient: DirectoryEntry;
		let runtimeKind: AgentSessionMessageEndpoint["runtimeKind"];
		try {
			if (!row.connected) await untilConnected(row, endpoint, deadline);
			row.abort.signal.throwIfAborted();
			const rows = directoryEntries(meshRoot);
			const resolveRecipient = (entry: DirectoryEntry) => {
				if (entry.homeSocket === "external:agy") {
					assertExternalAgyPeer(meshRoot, entry);
					return { entry, kind: "top-level" as const };
				}
				const { header } = this.peerInfo(entry);
				return { entry, kind: header.depth > 0 ? ("subagent" as const) : ("top-level" as const) };
			};
			const find = (selector: string) => {
				const exact = rows.find((entry) => entry.sessionId === selector);
				if (exact) return [resolveRecipient(exact)];
				const key = selector.toLowerCase();
				return rows.flatMap((entry) => {
					if (entry.idOnly || entry.name.toLowerCase() !== key) return [];
					try {
						return [resolveRecipient(entry)];
					} catch {
						return [];
					}
				});
			};
			let matches = find(target);
			const separator = target.indexOf("/");
			if (!matches.length && separator > 0 && separator + 1 < target.length) {
				if (target.slice(0, separator) !== config.space) throw new Error("Mesh space is not supported");
				matches = find(target.slice(separator + 1));
			}
			if (matches.length !== 1)
				throw new Error(
					matches.length
						? `Ambiguous mesh target: ${matches.map(({ entry }) => entry.sessionId).join(", ")}`
						: `Unknown mesh target ${JSON.stringify(target)}`,
				);
			({ entry: recipient, kind: runtimeKind } = matches[0]!);
			if (Date.now() >= deadline) throw new Error("Mesh deadline elapsed before publish");
		} catch (error) {
			throw notStored(meshError(error));
		}
		// Reconnect yields to renames and removal before the send can publish.
		assertSender?.();
		const sender = row.session.endpoint;
		const marked = followUp && scheduling.canWait === true;
		const replyTo = scheduling.replyTo?.replace(/^agentmsg_/, "");
		try {
			const { msg, ack } = await within(
				endpoint.unicastAttributed(recipient.principal, message, {
					...(marked
						? {
								parts: [
									{ kind: "text", text: CAN_WAIT },
									{ kind: "text", text: message },
								],
							}
						: {}),
					replyTo,
				}),
				deadline,
			);
			return {
				id: `agentmsg_${msg.id}`,
				cotalId: msg.id,
				sequence: ack.seq,
				source: AGENT_MESSAGE_CUSTOM_TYPE,
				from: sender,
				target: {
					sessionId: recipient.sessionId,
					activeSessionId: recipient.sessionId,
					sessionName: recipient.idOnly ? recipient.sessionId : recipient.name,
					runtimeKind,
				},
				message,
				deliveryStatus: "stored",
				deliveryMode: "steer",
				...(scheduling.canWait === true && !followUp ? { schedulingFallback: "steer" } : {}),
			};
		} catch (error) {
			// From the first publish call onward even a timeout can mean the broker accepted it.
			throw new DaemonError(
				"command_result_uncertain",
				`Message storage outcome is unknown: ${meshError(error)}; do not resend automatically`,
			);
		}
	}

	private async receive(
		row: Resident,
		target: ReturnType<typeof readSessionHeader>,
		message: CotalMessage,
		delivery: Delivery,
	) {
		const { signal } = row.abort;
		const id = message.id;
		// Match the pending attempt, not just the recipient: a duplicate must not ack the first copy.
		if (signal.aborted || this.inFlight.has(id)) return;
		this.inFlight.add(id);
		const redelivery = delivery.redelivery;
		const renew =
			redelivery &&
			setInterval(
				() => {
					try {
						redelivery.working();
					} catch (error) {
						console.error(`Mesh delivery renewal failed: ${meshError(error)}`);
					}
				},
				Math.max(1, redelivery.ackWaitMs / 2),
			);
		let cancel: (() => void) | undefined;
		try {
			let payload: ReturnType<typeof parseDelivery>;
			try {
				payload = parseDelivery(message);
			} catch (error) {
				const from = object(object(message)?.from)?.id;
				const logId = (value: unknown) =>
					typeof value === "string" ? JSON.stringify(value.slice(0, 100)) : "<unknown>";
				console.warn(
					`Rejected mesh delivery ${logId(id)} from ${logId(from)} to ${logId(row.session.endpoint.sessionId)}: ${meshError(error)}`,
				);
				delivery.ack();
				return;
			}
			const { text, scheduling } = payload;
			const { meshRoot } = this.chosen;
			const sender = directoryEntries(meshRoot).find((entry) => entry.principal === message.from.id);
			// Unreadable sender enrollment must not prevent delivery.
			let source: ReturnType<CotalMesh["peerInfo"]> | undefined;
			try {
				if (sender) source = this.peerInfo(sender);
			} catch {
				source = undefined;
			}
			const relation =
				source && source.path === target.parent
					? "parent"
					: source?.header.parent === row.session.path
						? "child"
						: source &&
								source.header.sessionId !== target.sessionId &&
								source.header.parent === target.parent &&
								(target.parent !== undefined || sender?.homeSocket === this.socket)
							? "sibling"
							: undefined;
			const from: AgentSessionMessageEndpoint = {
				sessionId: sender?.sessionId ?? message.from.id,
				sessionName: sender ? (sender.idOnly ? sender.sessionId : sender.name) : message.from.name,
				runtimeKind: source?.header.depth ? "subagent" : "top-level",
			};
			const stopped = new Promise<never>((_, reject) => {
				cancel = () => reject(new Error("Recipient closed before persistence confirmation"));
				signal.addEventListener("abort", cancel, { once: true });
			});
			await Promise.race([
				stopped,
				row.handoff(
					{ id: `agentmsg_${id}`, from, fromRelationship: relation, message: text, ...scheduling },
					id,
					this.chosen.followUp && agentMessageCanWait(scheduling, relation) ? "follow_up" : "steer",
				),
			]);
			if (!signal.aborted) delivery.ack();
		} catch (error) {
			if (!signal.aborted) console.error(`Mesh delivery ${id} left unacknowledged: ${meshError(error)}`);
		} finally {
			if (cancel) signal.removeEventListener("abort", cancel);
			clearInterval(renew || undefined);
			this.inFlight.delete(id);
		}
	}
}

async function within<T>(promise: Promise<T>, deadline: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Mesh send deadline elapsed")),
					Math.max(0, deadline - Date.now()),
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function untilConnected(row: Resident, endpoint: CotalEndpoint, deadline: number) {
	const ready = Promise.withResolvers<void>();
	// The endpoint's own listeners registered first, so row.connected is already current.
	function changed() {
		if (row.connected) ready.resolve();
	}
	function closed() {
		ready.reject(new Error("Mesh endpoint closed"));
	}
	endpoint.on("connection", changed);
	endpoint.on("transport", changed);
	row.abort.signal.addEventListener("abort", closed, { once: true });
	try {
		if (row.abort.signal.aborted) closed();
		if (!row.connected) await within(ready.promise, deadline);
	} finally {
		endpoint.off("connection", changed);
		endpoint.off("transport", changed);
		row.abort.signal.removeEventListener("abort", closed);
	}
}

/** Use main's bounded, yielding directory lock wait for the shared name check. */
async function waitForNameLease(root: string, signal: AbortSignal, action: () => void) {
	const names = canonicalSessionPath(join(root, "names"));
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		try {
			action();
			return;
		} catch (error) {
			if (!(error instanceof SessionAlreadyActiveError) || error.sessionPath !== names || attempt === 99)
				throw error;
			await new Promise<void>((done) => setTimeout(done, 10));
		}
	}
}

/** Permanent format errors are not recoverable by broker redelivery. */
function parseDelivery(message: unknown) {
	const envelope = object(message);
	if (typeof envelope?.id !== "string" || !/^[A-Za-z0-9-]+$/.test(envelope.id))
		throw new Error("Invalid mesh message ID");
	if (!Array.isArray(envelope.parts)) throw new Error("Missing mesh text parts");
	const parts = envelope.parts.map((part: unknown) => {
		const item = object(part);
		if (item?.kind !== "text" || typeof item.text !== "string") throw new Error("Unsupported mesh message part");
		return item.text;
	});
	const marked = parts.length > 1 && parts[0] === CAN_WAIT;
	const text = normalizeAgentSessionMessage(parts.slice(marked ? 1 : 0).join("\n"));
	const scheduling = parseAgentMessageScheduling({ canWait: marked, replyTo: envelope.replyTo });
	return { text, scheduling };
}
