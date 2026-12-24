import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import type { StopReason } from "@earendil-works/pi-ai";
import {
	getDaemonSocket,
	type ResolvedLocations,
	readSelectedSettingsSessionDir,
	resolveLocations,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { MeshSession } from "./cotal.ts";
import type { AgentMessageDelivery, AgentMessageSchedulingOptions, AgentSessionMessageEndpoint } from "./messages.ts";

export const protocol = { name: "prime.sdk.daemon", version: 1 } as const;
export const capabilities = [
	"list",
	"create",
	"prompt",
	"notify",
	"attach",
	"extension_ui_response",
	"move",
	"abort",
	"wait_for_idle",
	"kill",
	"delete",
	"restart",
	"shutdown",
] as const;
const features = ["create_thinking", "list_children", "matching_locations"] as const;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
const thinking = Type.Unsafe<ThinkingLevel>({ type: "string", enum: [...THINKING_LEVELS] });
export const socketPath = getDaemonSocket;
const text = Type.String({ minLength: 1 });
const moveOperation = Type.Union([
	Type.Object({ type: Type.Literal("new") }),
	Type.Object({ type: Type.Literal("switch"), targetId: text }),
	Type.Object({ type: Type.Literal("import"), path: text }),
	Type.Object({ type: Type.Literal("rename"), name: text }),
	Type.Object({
		type: Type.Literal("fork"),
		entryId: Type.Optional(text),
		position: Type.Union([Type.Literal("before"), Type.Literal("at")]),
	}),
]);
export type MoveOperation = Static<typeof moveOperation>;
const rpcReply = { type: Type.Literal("extension_ui_response"), id: text };
const rpcUIResponse = Type.Union([
	Type.Object({ ...rpcReply, value: Type.String() }, { additionalProperties: false }),
	Type.Object({ ...rpcReply, confirmed: Type.Boolean() }, { additionalProperties: false }),
	Type.Object({ ...rpcReply, cancelled: Type.Literal(true) }, { additionalProperties: false }),
]);
const commandSchema = Type.Union([
	Type.Object({ type: Type.Literal("list"), status: Type.Optional(Type.Boolean()) }),
	Type.Object({ type: Type.Literal("shutdown") }),
	Type.Object({
		type: Type.Literal("create"),
		cwd: text,
		sessionPath: Type.Optional(text),
		name: Type.Optional(text),
		model: Type.Optional(text),
		thinking: Type.Optional(thinking),
		message: Type.Optional(text),
	}),
	Type.Object({
		type: Type.Literal("prompt"),
		activeSessionId: text,
		message: text,
		bindingId: Type.Optional(text),
	}),
	Type.Object({ type: Type.Literal("notify"), target: text, message: text }, { additionalProperties: false }),
	Type.Object({ type: Type.Literal("attach"), activeSessionId: text }),
	Type.Object({
		type: Type.Literal("extension_ui_response"),
		activeSessionId: text,
		bindingId: text,
		response: rpcUIResponse,
	}),
	Type.Object({ type: Type.Literal("move"), activeSessionId: text, bindingId: text, operation: moveOperation }),
	Type.Object({ type: Type.Literal("abort"), activeSessionId: text, bindingId: Type.Optional(text) }),
	Type.Object({ type: Type.Literal("delete"), activeSessionId: text }, { additionalProperties: false }),
	Type.Object({
		type: Type.Union([Type.Literal("wait_for_idle"), Type.Literal("kill"), Type.Literal("restart")]),
		activeSessionId: text,
	}),
]);
export type Command = Static<typeof commandSchema>;
const protocolSchema = Type.Object({ name: Type.Literal(protocol.name), version: Type.Literal(protocol.version) });
const envelope = Type.Object({
	type: Type.Literal("command"),
	id: text,
	protocol: protocolSchema,
	command: Type.Object({ type: text }),
	requires: Type.Optional(Type.Array(text)),
	locations: Type.Optional(Type.Record(text, text)),
});
export const hello = Type.Object({
	type: Type.Literal("hello"),
	protocol: protocolSchema,
	capabilities: Type.Array(text),
});
export const greeting = { type: "hello", protocol, capabilities: [...capabilities, ...features] };
export class DaemonError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}
export function decodeCommand(frame: unknown): { id: string; command: Command; locations?: Record<string, string> } {
	if (!Check(envelope, frame)) throw new DaemonError("invalid_envelope", "Expected a prime.sdk.daemon v1 command");
	if (!capabilities.some((c) => c === frame.command.type))
		throw new DaemonError("unknown_command", `Unknown command: ${frame.command.type}`);
	if (frame.requires?.some((required) => !greeting.capabilities.some((c) => c === required)))
		throw new DaemonError("unsupported_capability", "Required capability not advertised");
	if (!Check(commandSchema, frame.command)) throw new DaemonError("invalid_command", "Invalid command arguments");
	return { id: frame.id, command: frame.command, ...(frame.locations ? { locations: frame.locations } : {}) };
}
export type Reply =
	| { id: string; success: true; data: unknown }
	| { id: string; success: false; code: string; error: string };
export function failure(id: string, error: unknown): Extract<Reply, { success: false }> {
	return {
		id,
		success: false,
		code:
			error instanceof Error && "code" in error && typeof error.code === "string" && error.code
				? error.code
				: "daemon_error",
		error: (error instanceof Error ? error.message : String(error)) || "Daemon command failed",
	};
}
export interface Descriptor {
	activeSessionId: string;
	cwd: string;
	sessionPath: string;
	name?: string;
	model?: string;
	thinking?: ThinkingLevel;
}
export type OpenMode = "create" | "import" | "reopen";
export interface ForkProjection {
	readonly entries: SessionEntry[];
	readonly parentSession: string;
	readonly draft?: string;
}
export type WorkerCommand =
	| {
			type: "open";
			descriptor: Descriptor;
			locations: ResolvedLocations;
			sessionSetting: string | null;
			mode: OpenMode;
			recovering?: true;
			checkedHeader?: { sessionId: string; cwd?: string };
			fork?: ForkProjection;
			mesh?: { root?: string };
	  }
	| Extract<Command, { type: "prompt" | "extension_ui_response" }>
	| { type: "attach_snapshot" | "detach"; bindingId: string }
	| { type: "before_switch"; bindingId: string; reason: "new" | "resume"; path?: string }
	| ({ type: "project_fork"; bindingId: string } & Omit<Extract<MoveOperation, { type: "fork" }>, "type">)
	| { type: "rename"; bindingId: string; name: string }
	| { type: "family_deliver"; delivery: AgentMessageDelivery }
	| {
			type: "mesh_deliver";
			sessionId: string;
			delivery: AgentMessageDelivery;
			cotalId: string;
			mode: "steer" | "follow_up";
	  }
	| { type: "abort"; bindingId?: string }
	| { type: "wait_for_idle" | "close" };
export interface WorkerRequest {
	type?: undefined;
	id: string;
	command: WorkerCommand;
}
// Internal messages travel only on the supervisor's fork IPC channel, never the public socket.
export type FamilyRequest =
	| { type: "family_roots"; id: string }
	| { type: "family_send"; id: string; target: string; delivery: AgentMessageDelivery }
	| { type: "session_name_at_open"; id: string; name?: string }
	| { type: "session_renamed"; id: string; endpoint: AgentSessionMessageEndpoint }
	| { type: "mesh_register"; id: string; session: MeshSession }
	| { type: "mesh_close"; id: string; sessionId: string }
	| { type: "mesh_delete"; id: string; sessionId: string; path: string }
	| {
			type: "mesh_send";
			id: string;
			sessionId: string;
			target: string;
			message: string;
			scheduling: AgentMessageSchedulingOptions;
	  };
export type WorkerInbound = WorkerRequest | { type: "family_result"; reply: Reply };
export type WorkerOutbound = (Reply & { type?: undefined }) | FamilyRequest | AttachEventFrame;
export interface WorkerOpened {
	opened: true;
	endpoint: AgentSessionMessageEndpoint;
}
export const rootCreated = Type.Object({
	activeSessionId: text,
	sessionPath: text,
	name: Type.Optional(text),
	promptError: Type.Optional(Type.Object({ code: text, message: text })),
});
export const topLevelRoster = Type.Object({
	sessions: Type.Array(
		Type.Object({
			activeSessionId: Type.Optional(text),
			name: Type.Optional(text),
			runtimeKind: Type.Optional(Type.String()),
		}),
	),
});
export const reply = Type.Union([
	Type.Object({ id: text, success: Type.Literal(true), data: Type.Unknown() }),
	Type.Object({ id: text, success: Type.Literal(false), code: text, error: text }),
]);

// The attached window gets display data, not stored entries, tool arguments, or extension state.
const blockIndex = Type.Integer({ minimum: 0 });
const string = Type.String();
const count = Type.Number();
const usage = Type.Object({
	input: count,
	output: count,
	cacheRead: count,
	cacheWrite: count,
	totalTokens: count,
	cost: Type.Object({ input: count, output: count, cacheRead: count, cacheWrite: count, total: count }),
});
const attachedAssistant = Type.Object({
	role: Type.Literal("assistant"),
	api: string,
	provider: string,
	model: string,
	usage,
	timestamp: count,
	stopReason: Type.Unsafe<StopReason>({
		type: "string",
		enum: ["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"],
	}),
	errorMessage: Type.Optional(string),
	content: Type.Array(
		Type.Union([
			Type.Object({ index: blockIndex, type: Type.Literal("text"), text: string }),
			Type.Object({ index: blockIndex, type: Type.Literal("thinking"), thinking: string }),
		]),
	),
});
const attachedMessage = Type.Union([
	attachedAssistant,
	Type.Object({ role: Type.Union([Type.Literal("user"), Type.Literal("notice")]), text: string }),
]);
export type AttachedAssistant = Static<typeof attachedAssistant>;
export type AttachedMessage = Static<typeof attachedMessage>;
const rpcRequest = { type: Type.Literal("extension_ui_request"), id: text, title: string };
const timeout = Type.Optional(Type.Number());
const dialogRequest = Type.Union([
	Type.Object({ ...rpcRequest, method: Type.Literal("select"), options: Type.Array(string), timeout }),
	Type.Object({ ...rpcRequest, method: Type.Literal("confirm"), message: string, timeout }),
	Type.Object({ ...rpcRequest, method: Type.Literal("input"), placeholder: Type.Optional(string), timeout }),
	Type.Object({ ...rpcRequest, method: Type.Literal("editor"), prefill: Type.Optional(string) }),
]);
const rpcNotify = Type.Object({
	type: rpcRequest.type,
	id: text,
	method: Type.Literal("notify"),
	message: string,
	notifyType: Type.Optional(Type.Union([Type.Literal("info"), Type.Literal("warning"), Type.Literal("error")])),
});
export const attachmentSnapshot = Type.Object({
	bindingId: text,
	activeSessionId: text,
	sessionId: text,
	name: Type.Optional(string),
	draft: Type.Optional(string),
	history: Type.Array(attachedMessage),
	runActive: Type.Boolean(),
	dialogs: Type.Array(dialogRequest),
	partial: Type.Optional(attachedAssistant),
});
export type AttachmentSnapshot = Static<typeof attachmentSnapshot>;
const assistantDelta = Type.Object({
	type: Type.Literal("assistant_delta"),
	index: blockIndex,
	blockType: Type.Union([Type.Literal("text"), Type.Literal("thinking")]),
	delta: string,
});
export const attachEventFrame = Type.Object({
	type: Type.Literal("attach_event"),
	bindingId: text,
	event: Type.Union([
		Type.Object({ type: Type.Literal("assistant_start"), message: attachedAssistant }),
		assistantDelta,
		Type.Object({ type: Type.Literal("message"), message: attachedMessage }),
		Type.Object({ type: Type.Literal("name"), name: Type.Optional(string) }),
		Type.Object({ type: Type.Literal("run_state"), active: Type.Boolean() }),
		Type.Object({ type: Type.Literal("ui_request"), request: Type.Union([dialogRequest, rpcNotify]) }),
		Type.Object({ type: Type.Literal("ui_dismiss"), id: text }),
	]),
});
export type AttachEventFrame = Static<typeof attachEventFrame>;

// Provider partials are shared mutable objects. Track only deltas observed at the session boundary.
export function appendAssistantDelta(
	message: AttachedAssistant,
	{ index, blockType, delta }: Static<typeof assistantDelta>,
) {
	const existing = message.content.find((block) => block.index === index);
	if (existing?.type === "text" && blockType === "text") existing.text += delta;
	else if (existing?.type === "thinking" && blockType === "thinking") existing.thinking += delta;
	else if (blockType === "text") message.content.push({ index, type: "text", text: delta });
	else message.content.push({ index, type: "thinking", thinking: delta });
}

type LocationCommand =
	| Extract<Command, { type: "create" | "prompt" | "attach" | "move" | "delete" }>
	| { type: "restart" | "wait_for_idle" | "abort"; activeSessionId: string };

/** These commands can start or replace a worker or send it input. */
export function requiresMatchingLocations(command: Command): command is LocationCommand {
	return (
		command.type === "create" ||
		command.type === "prompt" ||
		command.type === "attach" ||
		command.type === "move" ||
		command.type === "delete" ||
		command.type === "restart" ||
		command.type === "wait_for_idle" ||
		command.type === "abort"
	);
}

/** Project-relative selectors travel unresolved; only the daemon knows an existing worker's cwd. */
export function workerLocationFrame(locations: ResolvedLocations) {
	const sessionSetting =
		locations.sessionRoot.layout === "flat" ? undefined : readSelectedSettingsSessionDir(locations.files.settings);
	const files = Object.fromEntries(Object.entries(locations.files).map(([key, value]) => [key, value.path]));
	return {
		...files,
		agentDir: locations.agent.path,
		productHome: locations.product.path,
		project: locations.project.path,
		sessions: locations.sessionRoot.path,
		sessionLayout: locations.sessionRoot.layout,
		kernelVenv: locations.kernelVenv.path,
		kernelPython: locations.kernelPython.path,
		...(sessionSetting === undefined ? {} : { sessionSetting }),
	};
}

/** Yield only LF-terminated JSONL frames. Raw U+2028/U+2029 are valid in JSON strings. */
export async function* readSocketLines(socket: Socket): AsyncGenerator<string> {
	socket.setEncoding("utf8");
	let buffer = "";
	for await (const chunk of socket as AsyncIterable<string>) {
		let start = 0;
		for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
			const line = buffer + chunk.slice(start, end);
			buffer = "";
			start = end + 1;
			yield line.endsWith("\r") ? line.slice(0, -1) : line;
		}
		buffer += chunk.slice(start);
	}
}

/** One connection, one request. Losing a result never causes another send. */
export async function request(command: Command, agentDirFlag?: string, socketFlag?: string): Promise<unknown> {
	const selected = requiresMatchingLocations(command)
		? resolveLocations({
				agentDir: agentDirFlag,
				agentSource: agentDirFlag === undefined ? undefined : "flag",
				daemonSocketFlag: socketFlag,
			})
		: undefined;
	const locations = selected && workerLocationFrame(selected);
	const socket = createConnection(selected?.daemonSocket.path ?? socketPath(socketFlag));
	let sent = false;
	const id = randomUUID();
	try {
		for await (const line of readSocketLines(socket)) {
			const frame: unknown = JSON.parse(line);
			if (!sent) {
				if (!Check(hello, frame)) throw new DaemonError("invalid_envelope", "Incompatible daemon greeting");
				if (!frame.capabilities.includes(command.type))
					throw new DaemonError("unsupported_capability", `Not advertised: ${command.type}`);
				const requires = [];
				if (command.type === "create" && command.thinking !== undefined) requires.push("create_thinking");
				if (locations) requires.push("matching_locations");
				const unsupported = requires.find((capability) => !frame.capabilities.includes(capability));
				if (unsupported) throw new DaemonError("unsupported_capability", `Not advertised: ${unsupported}`);
				sent = true;
				socket.write(`${JSON.stringify({ type: "command", id, protocol, command, requires, locations })}\n`);
			} else {
				if (!Check(reply, frame) || frame.id !== id) break;
				if (!frame.success) throw new DaemonError(frame.code, frame.error);
				return frame.data;
			}
		}
	} catch (error) {
		if (error instanceof DaemonError) throw error;
		if (!sent) throw error;
	} finally {
		socket.destroy();
	}
	throw new DaemonError(
		sent ? "command_result_uncertain" : "command_not_dispatched",
		"Daemon connection closed without a result",
	);
}
