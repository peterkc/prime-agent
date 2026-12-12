import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
	CotalEndpoint,
	type CotalMessage,
	type Delivery,
	deprovisionAgent,
	isAccountNkey,
	isUserNkey,
	type MessageMeta,
	mintCreds,
	mintLifecycleUid,
	mkSecretDir,
	newIdentity,
	provisionAgent,
	type SpaceAuth,
	writeSecretFileCreateOnly,
} from "@cotal-ai/core";
import {
	acquireSessionLease,
	canonicalSessionPath,
	SessionAlreadyActiveError,
	type SessionLease,
	waitForSessionLease,
} from "./lease.ts";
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

interface HostedName {
	readonly sessionId: string;
	readonly depth: number;
	readonly parent?: string;
}

interface Enrollment {
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly identity: ReturnType<typeof newIdentity>;
	readonly lifecycleUid: string;
	readonly allowSubscribe: string[];
}

interface DirectoryEntry {
	readonly sessionId: string;
	readonly name: string;
	readonly principal: string;
	readonly homeSocket: string;
	readonly idOnly?: boolean;
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function json(path: string, secret = false): Record<string, unknown> | undefined {
	try {
		if (secret) {
			const stat = lstatSync(path);
			if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.())
				throw new Error("not a private file");
		}
		return object(JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${secret ? "private " : ""}mesh file ${path}`);
	}
}

export function selectMessageTransport(agentDir: string, path = process.env.PATH ?? ""): MessageTransport {
	let settings: Record<string, unknown> | undefined;
	try {
		settings = json(join(agentDir, "settings.json"));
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
	const meshRoot = join(agentDir, "mesh");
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

function sessionKey(sessionId: string) {
	if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("Invalid mesh session ID");
	return `${sessionId}.json`;
}

function recordPath(root: string, id: string) {
	return join(root, "enrollments", sessionKey(id));
}

function directoryPath(root: string, id: string) {
	return join(root, "directory", sessionKey(id));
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

function readEnrollment(root: string, id: string): Enrollment | undefined {
	const path = recordPath(root, id);
	const value = json(path, true);
	if (!value) return undefined;
	const identity = object(value.identity);
	if (
		value.sessionId !== id ||
		typeof value.sessionFile !== "string" ||
		!isUserNkey(identity?.id) ||
		typeof identity?.seed !== "string" ||
		typeof value.lifecycleUid !== "string" ||
		!Array.isArray(value.allowSubscribe) ||
		!value.allowSubscribe.every((channel) => typeof channel === "string")
	)
		throw new Error(`Invalid mesh enrollment ${path}`);
	return {
		sessionId: id,
		sessionFile: value.sessionFile,
		identity: { id: identity.id, seed: identity.seed },
		lifecycleUid: value.lifecycleUid,
		allowSubscribe: value.allowSubscribe,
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

function directoryEntries(root: string): DirectoryEntry[] {
	const dir = join(root, "directory");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.sort()
		.flatMap((file) => {
			const id = file.slice(0, -5);
			if (!file.endsWith(".json") || !/^[A-Za-z0-9_-]+$/.test(id)) return [];
			try {
				const value = json(join(dir, file));
				if (
					value?.sessionId !== id ||
					typeof value.name !== "string" ||
					typeof value.principal !== "string" ||
					!/^local\.[A-Za-z0-9_]+$/.test(value.principal) ||
					typeof value.homeSocket !== "string"
				)
					return [];
				return [
					{
						sessionId: id,
						name: value.name,
						principal: value.principal,
						homeSocket: value.homeSocket,
						idOnly: value.idOnly === true,
					},
				];
			} catch (error) {
				console.error(meshError(error));
				return [];
			}
		});
}

type SessionInfo = HostedName & { name?: string };
const transcriptInfo = new Map<
	string,
	{ size: number; modified: number; changed: number; inode: number; data: SessionInfo }
>();

function sessionInfo(file: string, sessionId?: string): SessionInfo {
	const stat = statSync(file);
	const cached = transcriptInfo.get(file);
	if (
		cached &&
		(sessionId === undefined || cached.data.sessionId === sessionId) &&
		cached.size === stat.size &&
		cached.modified === stat.mtimeMs &&
		cached.changed === stat.ctimeMs &&
		cached.inode === stat.ino
	)
		return cached.data;
	const lines = readFileSync(file, "utf8").trimEnd().split("\n");
	const header = object(JSON.parse(lines[0]!));
	if (
		header?.type !== "session" ||
		typeof header.id !== "string" ||
		(sessionId !== undefined && header.id !== sessionId)
	)
		throw new Error("Enrollment transcript identity mismatch");
	const parent = typeof header.parentSession === "string" ? canonicalSessionPath(header.parentSession) : undefined;
	const depth = typeof header.rlmDepth === "number" ? header.rlmDepth : parent ? 1 : 0;
	let name: string | undefined;
	for (const [index, line] of lines.slice(1).entries()) {
		if (!/"type"\s*:\s*"session_info"/.test(line)) continue;
		try {
			const entry = object(JSON.parse(line));
			if (entry?.type === "session_info" && typeof entry.name === "string") name = entry.name.trim() || undefined;
		} catch (error) {
			if (index !== lines.length - 2) throw error;
		}
	}
	const data = { sessionId: header.id, depth, parent, name };
	// A supervisor can visit a shared directory over its lifetime; bound retained metadata.
	if (!cached && transcriptInfo.size >= 512) transcriptInfo.delete(transcriptInfo.keys().next().value!);
	transcriptInfo.set(file, { size: stat.size, modified: stat.mtimeMs, changed: stat.ctimeMs, inode: stat.ino, data });
	return data;
}

/** Serialize checking and publishing a name across daemons, including hosted storage writes. */
export function withMeshName<T>(
	root: string,
	claimant: HostedName,
	name: string,
	write: () => T,
	acquire = waitForSessionLease,
): T {
	mkSecretDir(root);
	const lock = acquire(join(root, "names"));
	try {
		for (const entry of directoryEntries(root)) {
			if (entry.sessionId === claimant.sessionId || entry.idOnly) continue;
			let holder: HostedName & { name?: string };
			try {
				const record = readEnrollment(root, entry.sessionId);
				if (!record || !existsSync(record.sessionFile)) continue;
				holder = sessionInfo(record.sessionFile, entry.sessionId);
			} catch {
				holder = { sessionId: entry.sessionId, name: entry.name, depth: 0 };
			}
			if ((holder.name ?? holder.sessionId).toLowerCase() !== name.toLowerCase()) continue;
			if (holder.depth === 0 || claimant.depth === 0 || holder.parent === claimant.parent)
				throw new DaemonError(
					"session_name_in_use",
					`Session name ${JSON.stringify(name)} is already used by ${holder.sessionId}`,
				);
		}
		const result = write();
		const ownPath = directoryPath(root, claimant.sessionId);
		const existing = json(ownPath);
		if (existing?.idOnly === true) writeAtomic(ownPath, JSON.stringify({ ...existing, name, idOnly: false }));
		return result;
	} finally {
		lock.release();
	}
}

function endpointName(row: DirectoryEntry, root: string): string | undefined {
	try {
		const record = readEnrollment(root, row.sessionId);
		if (row.idOnly || !record || !existsSync(record.sessionFile)) return undefined;
		return sessionInfo(record.sessionFile, row.sessionId).name ?? row.sessionId;
	} catch {
		// One unreadable peer must not break name lookups between healthy peers.
		return undefined;
	}
}

function meshError(error: unknown) {
	const fields = object(error);
	return `${typeof fields?.code === "string" ? `${fields.code}: ` : ""}${typeof fields?.message === "string" ? fields.message : "Mesh operation failed"}`
		.replace(/-----BEGIN NATS USER JWT-----[\s\S]*?-----END USER NKEY SEED-----/g, "[redacted credentials]")
		.replace(/S[A-Z2-7]{57}/g, "[redacted seed]")
		.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted JWT]")
		.replace(/[\r\n]+/g, " ")
		.slice(0, 512);
}

function notStored(reason: string) {
	return new DaemonError("mesh_not_stored", `Message was not stored: ${reason}`);
}

interface Resident {
	readonly session: MeshSession;
	readonly handoff: (delivery: AgentMessageDelivery, id: string, mode: "steer" | "follow_up") => Promise<void>;
	readonly owner: object;
	readonly abort: AbortController;
	endpoint?: CotalEndpoint;
	claim?: SessionLease;
	failure?: string;
	startup?: Promise<void>;
	closing?: Promise<void>;
	connected: boolean;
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
		const info = sessionInfo(path);
		const record = readEnrollment(this.chosen.meshRoot, info.sessionId);
		if (record?.sessionFile !== path) return;
		return {
			path,
			endpoint: {
				sessionId: info.sessionId,
				activeSessionId: descriptor.activeSessionId,
				sessionName: info.name,
				runtimeKind: "top-level",
			},
		};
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
		await this.enroll(row);
	}

	private async enroll(row: Resident): Promise<void> {
		row.startup ??= this.start(row).catch((error: unknown) => {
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
		const info = sessionInfo(file, id);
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
				card: { name: info.name ?? id, id: record.identity.id, kind: "agent" },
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
			endpoint.on("connection", ({ connected }) => {
				row.connected = connected;
			});
			endpoint.on("transport", ({ connected }) => {
				if (!connected) row.connected = false;
			});
			endpoint.on("message", (message: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
				if (meta.kind === "dm" && delivery.durable) void this.receive(row, message, delivery);
			});
			await endpoint.start();
			row.abort.signal.throwIfAborted();
			mkSecretDir(join(meshRoot, "directory"));
			await waitForNameLease(meshRoot, row.abort.signal, () => {
				const current = sessionInfo(file, id);
				const name = current.name ?? id;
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
					withMeshName(meshRoot, current, name, () => publish(false), acquireSessionLease);
				} catch (error) {
					if (row.session.creating || !(error instanceof DaemonError) || error.code !== "session_name_in_use")
						throw error;
					console.warn(`Mesh session ${id} is reachable only by ID: ${meshError(error)}`);
					publish(true);
				}
			});
			row.connected = true;
			row.failure = undefined;
		} catch (error) {
			await this.stop(row);
			throw error;
		}
	}

	async remove(sessionId: string, owner: object) {
		const row = this.sessions.get(sessionId);
		if (row?.owner !== owner) return;
		row.abort.abort();
		row.closing ??= (async () => {
			await row.startup;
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
		const { meshRoot, config } = this.chosen;
		const path = canonicalSessionPath(file);
		const record = readEnrollment(meshRoot, sessionId);
		if (!record || record.sessionFile !== path || existsSync(path)) return;
		const resident = this.sessions.get(sessionId);
		if (resident) await this.remove(sessionId, resident.owner);
		const claim = acquireSessionLease(recordPath(meshRoot, sessionId));
		try {
			if (existsSync(path) || readEnrollment(meshRoot, sessionId)?.lifecycleUid !== record.lifecycleUid) return;
			const auth = readSigner(meshRoot, config.space);
			const creds = await mintCreds(auth, newIdentity(), "deprovisioner", {
				deprovisionTarget: { principal: record.identity.id, lifecycleUid: record.lifecycleUid },
			});
			await deprovisionAgent({
				servers: config.server,
				space: config.space,
				targetId: record.identity.id,
				lifecycleUid: record.lifecycleUid,
				creds,
			});
			rmSync(directoryPath(meshRoot, sessionId), { force: true });
			rmSync(recordPath(meshRoot, sessionId), { force: true });
		} finally {
			claim.release();
		}
	}

	async send(
		sessionId: string,
		owner: object,
		target: string,
		message: string,
		scheduling: AgentMessageSchedulingOptions,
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
		let targetInfo: ReturnType<typeof sessionInfo>;
		try {
			if (!row.connected) await untilConnected(row, endpoint, deadline);
			row.abort.signal.throwIfAborted();
			const rows = directoryEntries(meshRoot);
			const find = (selector: string) => {
				const exact = rows.find((entry) => entry.sessionId === selector);
				return exact
					? [exact]
					: rows.filter((entry) => endpointName(entry, meshRoot)?.toLowerCase() === selector.toLowerCase());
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
						? `Ambiguous mesh target: ${matches.map((entry) => entry.sessionId).join(", ")}`
						: `Unknown mesh target ${JSON.stringify(target)}`,
				);
			recipient = matches[0]!;
			const enrollment = readEnrollment(meshRoot, recipient.sessionId);
			if (!enrollment || !existsSync(enrollment.sessionFile)) throw new Error("Target is no longer enrolled");
			targetInfo = sessionInfo(enrollment.sessionFile, recipient.sessionId);
			if (Date.now() >= deadline) throw new Error("Mesh deadline elapsed before publish");
		} catch (error) {
			throw notStored(meshError(error));
		}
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
				from: row.session.endpoint,
				target: {
					sessionId: recipient.sessionId,
					activeSessionId: recipient.sessionId,
					sessionName: targetInfo.name ?? recipient.sessionId,
					runtimeKind: targetInfo.depth > 0 ? "subagent" : "top-level",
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

	private async receive(row: Resident, message: CotalMessage, delivery: Delivery) {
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
			const destination = row.session.endpoint;
			const { meshRoot } = this.chosen;
			const sender = directoryEntries(meshRoot).find((entry) => entry.principal === message.from.id);
			const targetInfo = sessionInfo(row.session.path, destination.sessionId);
			// Sender details only label the message; unreadable sender files must not block delivery.
			let fromInfo: Enrollment | undefined;
			let sourceInfo: SessionInfo | undefined;
			try {
				fromInfo = sender && readEnrollment(meshRoot, sender.sessionId);
				sourceInfo =
					fromInfo && existsSync(fromInfo.sessionFile)
						? sessionInfo(fromInfo.sessionFile, fromInfo.sessionId)
						: undefined;
			} catch {
				fromInfo = undefined;
				sourceInfo = undefined;
			}
			const relation =
				fromInfo?.sessionFile === targetInfo.parent
					? fromInfo
						? "parent"
						: undefined
					: sourceInfo?.parent === canonicalSessionPath(row.session.path)
						? "child"
						: sourceInfo &&
								sourceInfo.sessionId !== targetInfo.sessionId &&
								sourceInfo.parent === targetInfo.parent &&
								(sourceInfo.parent !== undefined || sender?.homeSocket === this.socket)
							? "sibling"
							: undefined;
			const from: AgentSessionMessageEndpoint = {
				sessionId: sender?.sessionId ?? message.from.id,
				sessionName: sourceInfo?.name ?? message.from.name,
				runtimeKind: sourceInfo?.depth ? "subagent" : "top-level",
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
	function changed({ connected }: { connected: boolean }) {
		if (connected) {
			row.connected = true;
			ready.resolve();
		}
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
