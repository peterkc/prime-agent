import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import {
	getDaemonSocket,
	type HostedMissingProject,
	type HostedWindowDraft,
	type HostedWindowOperation,
	MissingHostedProjectError,
	type ResolvedLocations,
	readSelectedSettingsSessionDir,
	resolveLocations,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { MeshSession } from "./cotal.ts";
import type { SessionFileIdentity } from "./lease.ts";
import type { AgentMessageDelivery, AgentMessageSchedulingOptions, AgentSessionMessageEndpoint } from "./messages.ts";

export const protocol = { name: "prime.sdk.daemon", version: 2 } as const;
export const capabilities = [
	"list",
	"create",
	"prompt",
	"notify",
	"attach",
	"launch",
	"abort",
	"wait_for_idle",
	"kill",
	"delete",
	"restart",
	"shutdown",
] as const;
const features = ["create_thinking", "list_children", "matching_locations", "terminal_relay"] as const;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
const thinking = Type.Unsafe<ThinkingLevel>({ type: "string", enum: [...THINKING_LEVELS] });
export const socketPath = getDaemonSocket;
const text = Type.String({ minLength: 1 });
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
		window: Type.Optional(Type.Literal(true)),
	}),
	Type.Object({ type: Type.Literal("prompt"), activeSessionId: text, message: text }, { additionalProperties: false }),
	Type.Object({ type: Type.Literal("notify"), target: text, message: text }, { additionalProperties: false }),
	Type.Object({ type: Type.Literal("attach"), activeSessionId: text, window: Type.Literal(true) }),
	Type.Object(
		{
			type: Type.Literal("launch"),
			window: Type.Literal(true),
			cwd: text,
			target: Type.Union([
				Type.Object({ type: Type.Literal("open"), path: text, sessionId: text }, { additionalProperties: false }),
				Type.Object(
					{ type: Type.Literal("create"), path: Type.Optional(text), sessionId: Type.Optional(text) },
					{ additionalProperties: false },
				),
				Type.Object(
					{ type: Type.Literal("fork"), sourcePath: text, sessionId: Type.Optional(text) },
					{ additionalProperties: false },
				),
			]),
			name: Type.Optional(text),
			// A name with "=" would set the shorter name before it, so it could get past the daemon's removed names.
			environment: Type.Optional(
				Type.Record(Type.String({ pattern: "^[^=\\0]*$" }), Type.String({ pattern: "^[^\\0]*$" }), {
					additionalProperties: false,
				}),
			),
			provider: Type.Optional(text),
			model: Type.Optional(text),
			thinking: Type.Optional(thinking),
			input: Type.Optional(
				Type.Object(
					{ files: Type.Array(text), messages: Type.Array(Type.String()) },
					{ additionalProperties: false },
				),
			),
			trust: Type.Optional(
				Type.Object(
					{ kind: Type.Union([Type.Literal("explicit"), Type.Literal("choice")]), trusted: Type.Boolean() },
					{ additionalProperties: false },
				),
			),
		},
		{ additionalProperties: false },
	),
	Type.Object({ type: Type.Literal("abort"), activeSessionId: text }, { additionalProperties: false }),
	Type.Object({ type: Type.Literal("delete"), activeSessionId: text }, { additionalProperties: false }),
	Type.Object({
		type: Type.Union([Type.Literal("wait_for_idle"), Type.Literal("kill"), Type.Literal("restart")]),
		activeSessionId: text,
	}),
]);
export type Command = Static<typeof commandSchema>;
export type LaunchCommand = Extract<Command, { type: "launch" }>;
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
/** The daemon's own answer. A connection lost after the command was sent is a plain `DaemonError`. */
export class DaemonReplyError extends DaemonError {}
/** Supervisor argument: report ready only once startup recovery has ended. */
export const READY_AFTER_RECOVERY = "--ready-after-recovery";
export function decodeCommand(frame: unknown): { id: string; command: Command; locations?: Record<string, string> } {
	if (!Check(envelope, frame)) throw new DaemonError("invalid_envelope", "Expected a prime.sdk.daemon v2 command");
	if (!capabilities.some((c) => c === frame.command.type))
		throw new DaemonError("unknown_command", `Unknown command: ${frame.command.type}`);
	if (frame.requires?.some((required) => !greeting.capabilities.some((c) => c === required)))
		throw new DaemonError("unsupported_capability", "Required capability not advertised");
	if (!Check(commandSchema, frame.command)) throw new DaemonError("invalid_command", "Invalid command arguments");
	return { id: frame.id, command: frame.command, ...(frame.locations ? { locations: frame.locations } : {}) };
}
export type Reply =
	| { id: string; success: true; data: unknown }
	| { id: string; success: false; code: string; error: string; missingProject?: HostedMissingProject };
export function failure(id: string, error: unknown): Extract<Reply, { success: false }> {
	if (error instanceof MissingHostedProjectError)
		return { id, success: false, code: "missing_session_cwd", error: error.message, missingProject: error.target };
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
export interface LaunchOptions {
	readonly cwd: string;
	readonly name?: string;
	readonly provider?: string;
	readonly model?: string;
	readonly thinking?: ThinkingLevel;
	readonly trust?: { readonly kind: "explicit" | "choice"; readonly trusted: boolean };
}
export type WorkerLaunch = LaunchOptions & { readonly target: Readonly<LaunchCommand["target"]> };
export type ExistingLaunch = WorkerLaunch & {
	readonly target: Extract<WorkerLaunch["target"], { type: "open" }>;
};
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
			launch?: WorkerLaunch;
			mesh?: { root?: string };
			windowBinding?: string;
	  }
	| { type: "retire_if_unused"; moved: boolean }
	| { type: "apply_launch_options"; launch: ExistingLaunch; check?: true }
	| Extract<Command, { type: "prompt" }>
	| { type: "attach_terminal" | "detach" | "park_terminal"; bindingId: string }
	| { type: "prepare_terminal_move"; bindingId: string; text: string }
	| {
			type: "activate_terminal";
			bindingId: string;
			move?: { images: HostedWindowDraft["images"]; notice: string };
			input?: LaunchCommand["input"];
			notices?: string[];
	  }
	| { type: "before_switch"; bindingId: string; reason: "new" | "resume"; path?: string }
	| ({ type: "project_fork"; bindingId: string } & Omit<Extract<HostedWindowOperation, { type: "fork" }>, "type">)
	| { type: "rename"; bindingId?: string; name: string; file?: SessionFileIdentity }
	| { type: "delete_picker_file"; bindingId: string; file: SessionFileIdentity }
	| { type: "family_deliver"; delivery: AgentMessageDelivery }
	| {
			type: "mesh_deliver";
			sessionId: string;
			delivery: AgentMessageDelivery;
			cotalId: string;
			mode: "steer" | "follow_up";
	  }
	| { type: "abort" }
	| { type: "wait_for_idle" | "close" };
export interface WorkerRequest {
	type?: undefined;
	id: string;
	command: WorkerCommand;
}
// Internal messages travel only on the supervisor's fork IPC channel, never the public socket.
export type FamilyRequest =
	| { type: "window_move"; id: string; bindingId: string; operation: HostedWindowOperation }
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
export const TERMINAL_INPUT_BYTES = 1024 * 1024;
export const TERMINAL_INPUT_EVENTS = 4096;
export const TERMINAL_CLOSE_REASON_CHARS = 256;
export const TERMINAL_OUTPUT_BYTES = 16 * 1024;
export const TERMINAL_LINE_BYTES = 2 * 1024 * 1024;
export const TERMINAL_BACKLOG_BYTES = 64 * 1024 * 1024;
export const TERMINAL_OUTPUT_LIMIT_NOTICE =
	"Window closed: terminal output exceeded 64 MiB. The session still runs. For large transcripts, use fullscreen mode.";

const terminalBinding = { bindingId: Type.String({ minLength: 1, maxLength: 128 }) };
const bytes = Type.String({ minLength: 1 });
const questionSequence = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const foregroundRequest = Type.Object(
	{
		...terminalBinding,
		type: Type.Literal("terminal_action"),
		sequence: questionSequence,
		action: Type.Union([
			Type.Object(
				{
					kind: Type.Literal("edit"),
					bytes: Type.String(),
					command: Type.Optional(Type.String({ maxLength: 4096 })),
				},
				{ additionalProperties: false },
			),
			Type.Object({ kind: Type.Literal("suspend") }, { additionalProperties: false }),
		]),
	},
	{ additionalProperties: false },
);
export type ForegroundRequest = Static<typeof foregroundRequest>;
const foregroundResult = Type.Object(
	{
		...terminalBinding,
		type: Type.Literal("terminal_action_result"),
		sequence: questionSequence,
		result: Type.Union([
			Type.Object({ kind: Type.Literal("edited"), bytes: Type.String() }, { additionalProperties: false }),
			Type.Object({ kind: Type.Literal("done") }, { additionalProperties: false }),
			Type.Object(
				{ kind: Type.Literal("cancelled"), message: Type.Optional(Type.String({ maxLength: 256 })) },
				{ additionalProperties: false },
			),
		]),
	},
	{ additionalProperties: false },
);
export type ForegroundResult = Static<typeof foregroundResult>["result"];
const size = {
	columns: Type.Integer({ minimum: 1, maximum: 1000 }),
	rows: Type.Integer({ minimum: 1, maximum: 1000 }),
};
const terminalInput = Type.Union([
	foregroundResult,
	Type.Object(
		{
			...terminalBinding,
			type: Type.Literal("terminal_input"),
			bytes: Type.Array(bytes, { minItems: 1, maxItems: TERMINAL_INPUT_EVENTS }),
		},
		{ additionalProperties: false },
	),
	Type.Object({ ...terminalBinding, type: Type.Literal("terminal_resize"), ...size }, { additionalProperties: false }),
	Type.Object(
		{ ...terminalBinding, type: Type.Literal("terminal_question_seen"), sequence: questionSequence },
		{ additionalProperties: false },
	),
	Type.Object(
		{
			...terminalBinding,
			type: Type.Literal("terminal_capabilities"),
			...size,
			kittyProtocolActive: Type.Boolean(),
			trueColor: Type.Boolean(),
			hyperlinks: Type.Boolean(),
			images: Type.Union([Type.Null(), Type.Literal("kitty"), Type.Literal("iterm2")]),
		},
		{ additionalProperties: false },
	),
]);
export type TerminalInput = Static<typeof terminalInput>;
export type TerminalProfile = Omit<Extract<TerminalInput, { type: "terminal_capabilities" }>, "type" | "bindingId">;
const terminalOutput = Type.Object(
	{ ...terminalBinding, type: Type.Literal("terminal_output"), bytes },
	{ additionalProperties: false },
);
export type TerminalOutput = Static<typeof terminalOutput>;
export const terminalReservation = Type.Object(
	{
		...terminalBinding,
		type: Type.Literal("terminal_reserved"),
		id: text,
		activeSessionId: text,
	},
	{ additionalProperties: false },
);
export const terminalAttachment = Type.Object(
	{ ...terminalBinding, activeSessionId: text, sessionId: text },
	{ additionalProperties: false },
);
const terminalQuestion = Type.Object(
	{
		...terminalBinding,
		type: Type.Literal("terminal_question"),
		shown: Type.Boolean(),
		sequence: questionSequence,
	},
	{ additionalProperties: false },
);
export type TerminalQuestion = Static<typeof terminalQuestion>;
const terminalMode = Type.Object(
	{ ...terminalBinding, type: Type.Literal("terminal_mode"), active: Type.Boolean() },
	{ additionalProperties: false },
);
export type TerminalMode = Static<typeof terminalMode>;
const terminalSettings = Type.Object(
	{
		...terminalBinding,
		type: Type.Literal("terminal_settings"),
		overrides: Type.Object(
			{
				images: Type.Optional(Type.Union([Type.Null(), Type.Literal("kitty"), Type.Literal("iterm2")])),
				trueColor: Type.Optional(Type.Boolean()),
				hyperlinks: Type.Optional(Type.Boolean()),
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);
export type TerminalSettings = Static<typeof terminalSettings>["overrides"];
const terminalStatus = Type.Object(
	{
		...terminalBinding,
		type: Type.Literal("terminal_status"),
		status: Type.Object(
			{
				state: Type.Union([
					Type.Literal("idle"),
					Type.Literal("working"),
					Type.Literal("blocked"),
					Type.Literal("done"),
					Type.Literal("error"),
					Type.Literal("clear"),
				]),
				app: Type.Optional(Type.String({ maxLength: 32 })),
				kind: Type.Optional(
					Type.Union([Type.Literal("permission"), Type.Literal("question"), Type.Literal("auth")]),
				),
				message: Type.Optional(Type.String({ maxLength: 2048 })),
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);
// Internal barriers are not accepted from the foreground socket.
export type TerminalPaintEnd = { type: "terminal_paint_end"; bindingId: string; sequence: number };
export type TerminalPaintFlushed = { type: "terminal_paint_flushed"; bindingId: string; sequence: number };
export type TerminalRenderFrame =
	| TerminalOutput
	| TerminalQuestion
	| TerminalMode
	| TerminalPaintEnd
	| ForegroundRequest
	| Static<typeof terminalSettings>
	| Static<typeof terminalStatus>;
const terminalClosed = Type.Object(
	{
		...terminalBinding,
		type: Type.Literal("terminal_closed"),
		reason: Type.Optional(Type.String({ maxLength: TERMINAL_CLOSE_REASON_CHARS })),
	},
	{ additionalProperties: false },
);
export type TerminalClosed = Static<typeof terminalClosed>;
export const terminalWindowOutput = Type.Union([
	terminalOutput,
	terminalQuestion,
	terminalMode,
	terminalSettings,
	terminalStatus,
	terminalClosed,
	foregroundRequest,
	Type.Object(
		{
			...terminalBinding,
			type: Type.Literal("terminal_notice"),
			code: Type.Literal("terminal_input_too_large"),
			message: Type.String({ maxLength: 256 }),
		},
		{ additionalProperties: false },
	),
]);
export const TERMINAL_INPUT_LIMIT_NOTICE = "Input exceeds 1 MiB and was not sent.";

export function decodeTerminalInput(frame: unknown): { frame: TerminalInput; oversized: boolean } {
	if (!Check(terminalInput, frame)) throw new DaemonError("invalid_terminal_frame", "Invalid terminal frame");
	if (frame.type === "terminal_action_result" && frame.result.kind === "edited") {
		const oversized = decodeTerminalBytes(frame.result.bytes).byteLength > TERMINAL_INPUT_BYTES;
		return { frame, oversized };
	}
	if (frame.type !== "terminal_input") return { frame, oversized: false };
	const length = frame.bytes.reduce((sum, event) => sum + decodeTerminalBytes(event).byteLength, 0);
	return { frame, oversized: length > TERMINAL_INPUT_BYTES };
}

export function decodeTerminalBytes(bytes: string): Buffer {
	const decoded = Buffer.from(bytes, "base64");
	if (decoded.toString("base64") !== bytes) throw new DaemonError("invalid_terminal_frame", "Invalid terminal bytes");
	return decoded;
}

export type WorkerInbound =
	| WorkerRequest
	| { type: "family_result"; reply: Reply }
	| TerminalInput
	| TerminalPaintFlushed;
export type WorkerOutbound = (Reply & { type?: undefined }) | FamilyRequest | TerminalRenderFrame | TerminalClosed;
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

type LocationCommand =
	| Extract<Command, { type: "create" | "prompt" | "attach" | "delete" | "launch" }>
	| { type: "restart" | "wait_for_idle" | "abort"; activeSessionId: string };

/** These commands can start or replace a worker or send it input. */
export function requiresMatchingLocations(command: Command): command is LocationCommand {
	return (
		command.type === "create" ||
		command.type === "prompt" ||
		command.type === "attach" ||
		command.type === "launch" ||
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
export async function* readSocketLines(socket: Socket, maxBytes?: () => number | undefined): AsyncGenerator<string> {
	socket.setEncoding("utf8");
	let buffer = "";
	let bytes = 0;
	function append(part: string) {
		const limit = maxBytes?.();
		if (limit !== undefined) {
			bytes += Buffer.byteLength(part);
			if (bytes > limit) throw new DaemonError("terminal_frame_too_large", "Window frame exceeds the wire limit");
		}
		buffer += part;
	}
	for await (const chunk of socket as AsyncIterable<string>) {
		let start = 0;
		for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
			append(chunk.slice(start, end));
			const line = buffer;
			buffer = "";
			bytes = 0;
			start = end + 1;
			yield line.endsWith("\r") ? line.slice(0, -1) : line;
		}
		append(chunk.slice(start));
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
				if (!frame.success) throw new DaemonReplyError(frame.code, frame.error);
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
