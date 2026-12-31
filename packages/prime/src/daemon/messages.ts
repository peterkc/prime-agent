import { randomUUID } from "node:crypto";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { errorMessage, type HostRequestHandlers } from "../kernel/shared.ts";
import type { DaemonInput } from "./input.ts";
import { DaemonError } from "./protocol.ts";

export const AGENT_MESSAGE_CUSTOM_TYPE = "agent_message";
const AGENT_MESSAGE_ID_PREFIX = "agentmsg_";
const DEFAULT_AGENT_MESSAGE_MAX_CHARS = 16_384;
const DEFAULT_AGENT_MESSAGE_RATE_LIMIT_CAPACITY = 3;
const DEFAULT_AGENT_MESSAGE_RATE_LIMIT_REFILL_MS = 1000;
const AGENT_OBSERVE_PREVIEW_MAX_CHARS = 240;

export interface AgentMessageSchedulingOptions {
	canWait?: boolean;
	replyTo?: string;
}

export function parseAgentMessageScheduling(input: {
	canWait?: unknown;
	replyTo?: unknown;
}): AgentMessageSchedulingOptions {
	if (input.canWait !== undefined && typeof input.canWait !== "boolean")
		throw new Error("agent_message.send can_wait must be a boolean");
	if (
		input.replyTo !== undefined &&
		(typeof input.replyTo !== "string" ||
			!/^[A-Za-z0-9_-]+$/.test(input.replyTo) ||
			input.replyTo === AGENT_MESSAGE_ID_PREFIX)
	)
		throw new Error("agent_message.send reply_to must be a nonempty message ID");
	return {
		...(input.canWait !== undefined ? { canWait: input.canWait as boolean } : {}),
		...(input.replyTo !== undefined ? { replyTo: input.replyTo as string } : {}),
	};
}

export type AgentFamilyRelationship = "parent" | "sibling" | "child";
export type AgentSessionMessageDeliveryStatus = "delivered" | "queued" | "stored";
type AgentMessage = AgentSession["messages"][number];

export interface AgentSessionMessageEndpoint {
	activeSessionId?: string;
	sessionId: string;
	sessionName?: string;
	runtimeKind: "top-level" | "subagent";
}

export interface FamilyRuntime {
	session: AgentSession;
	inputController: DaemonInput;
}

export interface PeerRoot {
	activeSessionId: string;
	sessionId: string;
	sessionName?: string;
	cwd: string;
	active: boolean;
}

export interface AgentMessageDelivery extends AgentMessageSchedulingOptions {
	id: string;
	from: AgentSessionMessageEndpoint;
	fromRelationship?: AgentFamilyRelationship;
	message: string;
}

export interface AgentMessageReceipt {
	id: string;
	source: typeof AGENT_MESSAGE_CUSTOM_TYPE;
	from: AgentSessionMessageEndpoint;
	target: AgentSessionMessageEndpoint;
	message: string;
	deliveryStatus: AgentSessionMessageDeliveryStatus;
	cotalId?: string;
	sequence?: number;
	deliveredAt?: string;
	queuedAt?: string;
	deliveryMode: "steer" | "follow_up";
	schedulingFallback?: "steer";
}

type FamilyStatus = "running" | "idle" | "inactive";
interface FamilyRow {
	relationship?: AgentFamilyRelationship;
	endpoint: AgentSessionMessageEndpoint;
	cwd: string;
	parentSessionId?: string;
	childId?: string;
}
export interface LocalFamilyRow extends FamilyRow {
	kind: "local";
	runtime?: FamilyRuntime;
	awaitRuntime?: () => Promise<FamilyRuntime | undefined>;
	transcript?: () => readonly AgentMessage[];
}
interface RemoteFamilyRow extends FamilyRow {
	kind: "remote";
	active: boolean;
	send: (delivery: AgentMessageDelivery) => Promise<AgentMessageReceipt>;
}
export type Member = (LocalFamilyRow | RemoteFamilyRow) & { relationship: AgentFamilyRelationship };

export interface FamilyPeers {
	roots(): Promise<PeerRoot[]>;
	send(activeSessionId: string, delivery: AgentMessageDelivery): Promise<AgentMessageReceipt>;
}

export function agentMessageCanWait(
	options: AgentMessageSchedulingOptions,
	relationship?: AgentFamilyRelationship,
): boolean {
	return options.canWait === true && !options.replyTo && relationship !== "parent" && relationship !== "child";
}

function invertRelationship(relationship: AgentFamilyRelationship): AgentFamilyRelationship {
	return relationship === "parent" ? "child" : relationship === "child" ? "parent" : "sibling";
}

function agentMessageContent(delivery: AgentMessageDelivery): string {
	const sender =
		(delivery.from.sessionName ?? delivery.from.sessionId).replace(/[\s,:[\]]+/g, " ").trim() || "unknown";
	return `[agent-message from ${delivery.fromRelationship ?? "mesh"}:${sender}]\nMessage id: ${delivery.id}\n\n${delivery.message}`;
}

export async function deliverAgentMessage(
	runtime: FamilyRuntime,
	target: AgentSessionMessageEndpoint,
	delivery: AgentMessageDelivery,
): Promise<AgentMessageReceipt> {
	const content = agentMessageContent(delivery);
	const deliveryMode = "steer";
	const deliveryStatus = await runtime.inputController.admitAgentMessage({
		customType: AGENT_MESSAGE_CUSTOM_TYPE,
		content,
		display: true,
		details: { ...delivery, target, deliveryMode },
	});
	const at = new Date().toISOString();
	return {
		id: delivery.id,
		source: AGENT_MESSAGE_CUSTOM_TYPE,
		target,
		from: delivery.from,
		message: delivery.message,
		deliveryStatus,
		...(deliveryStatus === "delivered" ? { deliveredAt: at } : { queuedAt: at }),
		deliveryMode,
		...(delivery.canWait === true ? { schedulingFallback: "steer" } : {}),
	};
}

export async function deliverCotalMessage(
	runtime: FamilyRuntime,
	target: AgentSessionMessageEndpoint,
	delivery: AgentMessageDelivery,
	cotalId: string,
	mode: "steer" | "follow_up",
): Promise<void> {
	if (
		runtime.session.sessionManager
			.getEntries()
			.some(
				(entry) =>
					entry.type === "custom_message" &&
					entry.customType === AGENT_MESSAGE_CUSTOM_TYPE &&
					entry.details !== null &&
					typeof entry.details === "object" &&
					"cotalId" in entry.details &&
					entry.details.cotalId === cotalId,
			)
	)
		return;
	await runtime.inputController.admitCotal(
		{
			customType: AGENT_MESSAGE_CUSTOM_TYPE,
			content: agentMessageContent(delivery),
			display: true,
			details: { ...delivery, target, cotalId, deliveryMode: mode },
		},
		mode === "follow_up" ? "followUp" : "steer",
	);
}

export function normalizeAgentSessionMessage(message: string, maxChars = DEFAULT_AGENT_MESSAGE_MAX_CHARS): string {
	const trimmed = message.trim();
	if (!trimmed) {
		throw new Error("Agent session message cannot be empty");
	}
	if (trimmed.length > maxChars) {
		throw new Error(`Agent session message is too long: ${trimmed.length} chars exceeds ${maxChars}`);
	}
	return trimmed;
}

/** Received text is cut, not refused: a refused mesh delivery is acknowledged, so its text would be lost. */
export function cutReceivedAgentMessage(message: string): string {
	const text = message.trim();
	if (text.length <= DEFAULT_AGENT_MESSAGE_MAX_CHARS) return normalizeAgentSessionMessage(text);
	const notice = `[This message was cut: it was ${text.length} characters and the limit is ${DEFAULT_AGENT_MESSAGE_MAX_CHARS}. Ask the sender to resend it in smaller messages before you act on it.]\n\n`;
	let end = DEFAULT_AGENT_MESSAGE_MAX_CHARS - notice.length;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--;
	return notice + text.slice(0, end);
}

export interface AgentSessionMessageRateLimiterOptions {
	capacity?: number;
	refillMs?: number;
	now?: () => number;
}

export class AgentSessionMessageRateLimiter {
	private readonly capacity: number;
	private readonly refillMs: number;
	private readonly now: () => number;
	private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();

	constructor(options: AgentSessionMessageRateLimiterOptions = {}) {
		this.capacity = options.capacity ?? DEFAULT_AGENT_MESSAGE_RATE_LIMIT_CAPACITY;
		this.refillMs = options.refillMs ?? DEFAULT_AGENT_MESSAGE_RATE_LIMIT_REFILL_MS;
		this.now = options.now ?? (() => Date.now());
	}

	tryConsume(key: string): { ok: true } | { ok: false; retryAfterMs: number } {
		const now = this.now();
		const bucket = this.buckets.get(key) ?? {
			tokens: this.capacity,
			updatedAt: now,
		};
		const elapsed = Math.max(0, now - bucket.updatedAt);
		const refilledTokens = Math.floor(elapsed / this.refillMs);
		if (refilledTokens > 0) {
			bucket.tokens = Math.min(this.capacity, bucket.tokens + refilledTokens);
			bucket.updatedAt += refilledTokens * this.refillMs;
		}
		if (bucket.tokens <= 0) {
			this.buckets.set(key, bucket);
			return {
				ok: false,
				retryAfterMs: Math.max(1, bucket.updatedAt + this.refillMs - now),
			};
		}
		bucket.tokens -= 1;
		this.buckets.set(key, bucket);
		return { ok: true };
	}

	refund(key: string): void {
		const bucket = this.buckets.get(key);
		if (!bucket) {
			return;
		}
		bucket.tokens = Math.min(this.capacity, bucket.tokens + 1);
		this.buckets.set(key, bucket);
	}
}

export function familyMessageHostHandlers(
	current: () => LocalFamilyRow,
	family: () => Promise<readonly Member[]>,
	meshSend?: (
		target: string,
		message: string,
		scheduling: AgentMessageSchedulingOptions,
	) => Promise<AgentMessageReceipt>,
	onParentReply?: () => void,
): HostRequestHandlers {
	const limiter = new AgentSessionMessageRateLimiter();
	async function send(target: Member | string, message: string, scheduling: AgentMessageSchedulingOptions) {
		const receipt = await dispatch(target, message, scheduling);
		// A receipt means native admission or confirmed storage, however the target was addressed.
		if (receipt.target.sessionId === current().parentSessionId) onParentReply?.();
		return receipt;
	}
	async function dispatch(target: Member | string, message: string, scheduling: AgentMessageSchedulingOptions) {
		const key = typeof target === "string" ? target.toLowerCase() : target.endpoint.sessionId;
		const rate = limiter.tryConsume(key);
		if (!rate.ok) throw new Error(`Agent messaging rate limit exceeded; retry after ${rate.retryAfterMs}ms`);
		try {
			if (meshSend) {
				if (
					typeof target !== "string" &&
					target.kind === "local" &&
					target.awaitRuntime &&
					!(await target.awaitRuntime())
				)
					throw new DaemonError(
						"mesh_not_stored",
						"Message was not stored: target family session is not available",
					);
				return await meshSend(typeof target === "string" ? target : target.endpoint.sessionId, message, scheduling);
			}
			if (typeof target === "string")
				throw new Error('Name-only agent messages require agentMessageTransport "cotal"');
			const member = target;
			const delivery: AgentMessageDelivery = {
				id: `${AGENT_MESSAGE_ID_PREFIX}${randomUUID()}`,
				from: current().endpoint,
				fromRelationship: invertRelationship(member.relationship),
				message,
				...scheduling,
			};
			if (member.kind === "remote") return await member.send(delivery);
			const runtime = member.awaitRuntime ? await member.awaitRuntime() : member.runtime;
			if (!runtime) throw new Error("Target family session is not available");
			return await deliverAgentMessage(
				runtime,
				{ ...member.endpoint, activeSessionId: member.endpoint.activeSessionId ?? runtime.session.sessionId },
				delivery,
			);
		} catch (error) {
			if (!(error instanceof DaemonError && error.code === "command_result_uncertain")) limiter.refund(key);
			throw error;
		}
	}
	async function observe(target: string) {
		const self = current();
		const selector = target.trim();
		if (!selector) throw new Error("Agent observation target cannot be empty");
		const candidates = [self, ...(await family())];
		const exact = candidates.filter((row) => matchesTarget(row, selector));
		const matches = exact.length
			? exact
			: candidates.filter(({ endpoint, childId }) =>
					[endpoint.activeSessionId, endpoint.sessionId, childId].some((id) => id?.endsWith(selector)),
				);
		if (matches.length !== 1)
			throw new Error(
				matches.length ? "Agent observation target is ambiguous" : "No family agent matches the observation target",
			);
		const row = matches[0]!;
		if (row.kind === "remote")
			throw new Error(
				"Cross-worker observation is not supported; use agent_observe.list_agents() for root siblings",
			);
		let runtime = row.runtime;
		let messages: readonly AgentMessage[];
		try {
			messages = runtime?.session.messages ?? row.transcript?.() ?? [];
		} catch (error) {
			// A spawned child can appear in the ledger before its transcript exists.
			if (runtime) throw error;
			runtime = await row.awaitRuntime?.();
			if (!runtime) throw error;
			messages = runtime.session.messages;
		}
		const endpoint = runtime
			? { ...row.endpoint, activeSessionId: row.endpoint.activeSessionId ?? runtime.session.sessionId }
			: row.endpoint;
		return { agent: summarize({ ...row, endpoint, runtime }, row === self, messages), messages };
	}
	return {
		"agent_message.list_agents": async () => {
			throw new Error("agent_message.list_agents was removed; call await agent_observe.list_agents() instead");
		},
		"agent_message.send": async (payload) => {
			if (typeof payload.message !== "string") throw new Error("agent_message.send message must be a string");
			const message = normalizeAgentSessionMessage(payload.message);
			const scheduling = parseAgentMessageScheduling({ canWait: payload.can_wait, replyTo: payload.reply_to });
			const role = payload.receiver_role;
			const name = payload.receiver_name;
			if (payload.target !== undefined) {
				if (payload.target !== "all")
					throw new Error(
						"positional agent_message.send targets are not supported; use receiver_role and receiver_name",
					);
				if (role !== undefined || name !== undefined)
					throw new Error("agent_message.send broadcast cannot be combined with receiver_role/receiver_name");
				const members = await family();
				const results = await Promise.allSettled(members.map((member) => send(member, message, scheduling)));
				return {
					receipts: results.map((result, index) =>
						result.status === "fulfilled"
							? result.value
							: { target: members[index]!.endpoint.sessionId, error: errorMessage(result.reason) },
					),
				};
			}
			if (role == null) {
				if (typeof name !== "string" || !name.trim())
					throw new Error("agent_message.send receiver_name is required when receiver_role is omitted");
				if (!meshSend) throw new Error('Name-only agent messages require agentMessageTransport "cotal"');
				return { ...(await send(name.trim(), message, scheduling)) };
			}
			if (role !== "parent" && role !== "sibling" && role !== "child")
				throw new Error('agent_message.send receiver_role must be "parent", "sibling", or "child"');
			if (role === "parent" && name != null)
				throw new Error("agent_message.send receiver_name must be omitted for parent messages");
			if (role !== "parent" && (typeof name !== "string" || !name.trim()))
				throw new Error("agent_message.send receiver_name is required for sibling and child messages");
			const selector = typeof name === "string" ? name.trim() : undefined;
			const members = (await family()).filter(
				(member) => member.relationship === role && (selector === undefined || matchesTarget(member, selector)),
			);
			if (members.length !== 1)
				throw new Error(
					members.length
						? `${role} selector ${JSON.stringify(name)} is ambiguous`
						: `No ${role} matches ${role === "parent" ? "the current agent" : JSON.stringify(name)}`,
				);
			return { ...(await send(members[0]!, message, scheduling)) };
		},
		"agent_observe.list": async () => ({
			current: summarize(current(), true),
			agents: (await family()).map((row) => summarize(row, false)),
		}),
		"agent_observe.get": async ({ target }) => {
			if (typeof target !== "string") throw new Error("agent_observe.get target must be a string");
			return { agent: (await observe(target)).agent };
		},
		"agent_observe.recent": async ({ target, limit: rawLimit, max_chars, maxChars: rawChars }) => {
			if (typeof target !== "string") throw new Error("agent_observe.recent target must be a string");
			const limit = normalizeObserveBound(rawLimit, 8, 1, 50, "limit");
			const maxChars = normalizeObserveBound(max_chars ?? rawChars, 800, 80, 2000, "max_chars");
			const { agent, messages } = await observe(target);
			const start = Math.max(0, messages.length - limit);
			return {
				agent,
				messages: messages
					.slice(start)
					.map((message, index) => createAgentObserveMessagePreview(message, start + index, maxChars)),
				limit,
				maxChars,
				truncated: start > 0,
			};
		},
	};
}

function matchesTarget({ endpoint, childId }: FamilyRow, selector: string): boolean {
	return [endpoint.activeSessionId, endpoint.sessionId, endpoint.sessionName, childId].includes(selector);
}

function summarize(row: LocalFamilyRow | Member, isCurrent: boolean, messages?: readonly AgentMessage[]) {
	const runtime = row.kind === "local" ? row.runtime : undefined;
	const session = runtime?.session;
	const isStreaming = session?.isStreaming ?? false;
	const isCompacting = session?.isCompacting ?? false;
	const busy = session ? !session.isIdle : false;
	const status: FamilyStatus =
		row.kind === "remote"
			? row.active
				? "running"
				: "inactive"
			: session
				? busy
					? "running"
					: "idle"
				: "inactive";
	const activity = session
		? isStreaming
			? session.state.pendingToolCalls.size
				? "tool"
				: "model"
			: isCompacting
				? "compacting"
				: busy
					? "busy"
					: "idle"
		: undefined;
	const transcript = messages ?? session?.messages;
	const latest = transcript?.at(-1);
	const first = transcript?.find((message) => message.role === "user");
	return {
		...row.endpoint,
		relationship: row.relationship,
		cwd: row.cwd,
		status,
		activity,
		isCurrent,
		isStreaming,
		isCompacting,
		attachedClients: 0,
		isSessionActive: status === "running",
		queuedCount: runtime?.inputController.queuedCount ?? 0,
		messageCount: transcript?.length,
		parentSessionId: row.parentSessionId,
		rlmChildId: row.childId,
		firstMessage: first
			? createAgentObserveMessagePreview(first, 0, AGENT_OBSERVE_PREVIEW_MAX_CHARS).text
			: undefined,
		latestMessage: latest
			? createAgentObserveMessagePreview(latest, transcript!.length - 1, AGENT_OBSERVE_PREVIEW_MAX_CHARS)
			: undefined,
	};
}

function normalizeObserveBound(raw: unknown, defaultValue: number, min: number, max: number, label: string) {
	const value = raw === undefined ? defaultValue : raw;
	if (typeof value !== "number" || !Number.isInteger(value))
		throw new Error(`agent_observe.recent ${label} must be an integer when provided`);
	if (value < min || value > max) throw new Error(`agent_observe ${label} must be between ${min} and ${max}`);
	return value;
}

export interface AgentObserveMessagePreview {
	index: number;
	role: string;
	timestamp?: number;
	text: string;
	truncated: boolean;
	toolCalls?: string[];
	customType?: string;
}

export function createAgentObserveMessagePreview(
	message: AgentMessage,
	index: number,
	maxChars: number,
): AgentObserveMessagePreview {
	const text = messageText(message);
	const clipped = truncate(text, maxChars);
	const toolCalls = message.role === "assistant" ? assistantToolCalls(message) : undefined;
	return {
		index,
		role: message.role,
		...(message.timestamp ? { timestamp: message.timestamp } : {}),
		text: clipped.text,
		truncated: clipped.truncated,
		...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
		...(message.role === "custom" ? { customType: message.customType } : {}),
	};
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) {
		return { text, truncated: false };
	}
	return { text: text.slice(0, maxChars), truncated: true };
}

function messageText(message: AgentMessage): string {
	switch (message.role) {
		case "user":
		case "system":
		case "assistant":
			return contentText(message.content);
		case "toolResult":
			return contentText(message.content);
		case "bashExecution":
			return [message.command, message.output].filter(Boolean).join("\n");
		case "custom":
			return typeof message.content === "string" ? message.content : contentText(message.content);
		case "branchSummary":
			return message.summary;
		case "compactionSummary":
			return message.summary;
		default: {
			const exhaustive: never = message;
			return JSON.stringify(exhaustive);
		}
	}
}

function contentText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.map((block) => {
			if (!block || typeof block !== "object" || !("type" in block)) {
				return "";
			}
			if (block.type === "text" && "text" in block && typeof block.text === "string") {
				return block.text;
			}
			if (block.type === "thinking" && "thinking" in block && typeof block.thinking === "string") {
				return block.thinking;
			}
			if (block.type === "image") {
				return "[image]";
			}
			if (block.type === "toolCall" && "name" in block && typeof block.name === "string") {
				return `[tool_call:${block.name}]`;
			}
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function assistantToolCalls(message: Extract<AgentMessage, { role: "assistant" }>): string[] {
	return message.content.filter((block) => block.type === "toolCall").map((block) => block.name);
}
