import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	createAttachedWindow,
	type ResolvedLocations,
	type RpcExtensionUIResponse,
	resolveLocations,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import {
	type AttachedAssistant,
	type AttachmentSnapshot,
	appendAssistantDelta,
	attachEventFrame,
	attachmentSnapshot,
	type Command,
	DaemonError,
	hello,
	type MoveOperation,
	protocol,
	readSocketLines,
	reply,
	workerLocationFrame,
} from "./protocol.ts";

function assistantMessage(message: AttachedAssistant): AssistantMessage {
	return {
		...message,
		content: message.content.map((block) =>
			block.type === "text" ? { type: "text", text: block.text } : { type: "thinking", thinking: block.thinking },
		),
	};
}

function windowMove(text: string): MoveOperation | string | undefined {
	const [verb, ...words] = text.split(/\s+/);
	const argument = text.slice(verb.length).trim();
	switch (verb) {
		case "/new":
			return argument ? "Usage: /new" : { type: "new" };
		case "/resume":
			return argument ? { type: "switch", targetId: argument } : "Usage: /resume ID|NAME";
		case "/import": {
			const quote = argument[0];
			const path = (quote === '"' || quote === "'") && argument.endsWith(quote) ? argument.slice(1, -1) : argument;
			return path
				? { type: "import", path: path.startsWith("~/") ? homedir() + path.slice(1) : path }
				: "Usage: /import PATH";
		}
		case "/name":
			return argument ? { type: "rename", name: argument } : "Usage: /name NAME";
		case "/fork": {
			const [entryId, position = entryId ? "before" : "at"] = words;
			return words.length <= 2 && (position === "before" || position === "at")
				? { type: "fork", entryId, position }
				: "Usage: /fork [ENTRY [before|at]]";
		}
	}
}

/** Run one window on one connection. Dropped connections never replay input. */
export async function attachWindow(activeSessionId: string, agentDir?: string, socketFlag?: string): Promise<void> {
	if (!process.stdin.isTTY || !process.stdout.isTTY)
		throw new DaemonError("terminal_required", "Daemon attach needs an interactive terminal");
	const selected = resolveLocations({
		agentDir,
		agentSource: agentDir === undefined ? undefined : "flag",
		daemonSocketFlag: socketFlag,
	});
	return withResolvedLocations(selected, () => attachSelectedWindow(activeSessionId, selected));
}

async function attachSelectedWindow(activeSessionId: string, selected: ResolvedLocations): Promise<void> {
	const locations = workerLocationFrame(selected);
	const socket = createConnection(selected.daemonSocket.path);
	let socketError: Error | undefined;
	let exiting = false;
	let view: ReturnType<typeof createAttachedWindow> | undefined;
	let binding: Pick<AttachmentSnapshot, "activeSessionId" | "bindingId" | "sessionId"> | undefined;
	let partial: AttachedAssistant | undefined;
	const dialogs = new Map<string, AttachmentSnapshot["dialogs"][number]>();
	let shownDialog: AttachmentSnapshot["dialogs"][number] | undefined;
	const pending = new Map<string, Command>();
	let movePending = false;
	let draftHeld = false;
	let canMove = false;
	function close() {
		exiting = true;
		socket.destroy();
	}
	socket.on("error", (error) => {
		socketError = error;
	});
	process.on("SIGTERM", close);
	process.on("SIGHUP", close);
	process.on("SIGINT", close);

	function send(command: Command) {
		if (socket.destroyed || socket.readableEnded || socket.writableEnded) {
			view?.notice("command_not_dispatched: Window is disconnected");
			return;
		}
		const id = randomUUID();
		pending.set(id, command);
		socket.write(
			`${JSON.stringify({
				type: "command",
				id,
				protocol,
				command,
				requires:
					command.type === "move" ? ["attach", "move", "matching_locations"] : ["attach", "matching_locations"],
				locations,
			})}\n`,
		);
	}
	function submit(text: string) {
		if (!view || !binding) return;
		if (movePending) {
			draftHeld = true;
			view.restoreDraft(text);
			view.notice("Session change pending. Input was not sent.");
			return;
		}
		const operation = windowMove(text);
		if (typeof operation === "string" || (operation && !canMove)) {
			view.restoreDraft(text);
			view.notice(typeof operation === "string" ? operation : "This daemon does not support changing sessions");
			return;
		}
		const { activeSessionId, bindingId } = binding;
		if (operation) {
			movePending = true;
			send({ type: "move", activeSessionId, bindingId, operation });
		} else send({ type: "prompt", activeSessionId, bindingId, message: text });
	}
	function showNextDialog() {
		const request = Array.from(dialogs.values()).at(-1);
		if (request === shownDialog) return;
		shownDialog = request;
		const owner = binding;
		view?.showDialog(request && owner ? { request, respond } : undefined);
		function respond(response: RpcExtensionUIResponse) {
			if (!owner || owner !== binding || request !== shownDialog) return;
			if (
				[...pending.values()].some(
					(command) =>
						command.type === "extension_ui_response" &&
						command.bindingId === owner.bindingId &&
						command.response.id === response.id,
				)
			)
				return;
			send({
				type: "extension_ui_response",
				activeSessionId: owner.activeSessionId,
				bindingId: owner.bindingId,
				response,
			});
		}
	}
	function applySnapshot(snapshot: AttachmentSnapshot) {
		const { activeSessionId, sessionId, name, bindingId, history, draft } = snapshot;
		binding = { activeSessionId, sessionId, bindingId };
		partial = snapshot.partial;
		const starting = view === undefined;
		view ??= createAttachedWindow({
			agentDir: selected.agent.path,
			submit,
			abort: () => {
				if (binding)
					send({ type: "abort", activeSessionId: binding.activeSessionId, bindingId: binding.bindingId });
			},
			close,
		});
		view.clearHistory();
		view.showSession(sessionId, name);
		for (const item of history) view.message(item.role === "assistant" ? assistantMessage(item) : item);
		if (partial) view.assistant(assistantMessage(partial));
		if (draft) view.restoreDraft(draft);
		dialogs.clear();
		for (const request of snapshot.dialogs) dialogs.set(request.id, request);
		showNextDialog();
		if (starting) view.start();
	}
	let greeted = false;
	let readError: unknown;
	try {
		for await (const line of readSocketLines(socket)) {
			if (exiting) break;
			const frame: unknown = JSON.parse(line);
			if (!greeted) {
				if (!Check(hello, frame)) throw new DaemonError("invalid_envelope", "Incompatible daemon greeting");
				if (!frame.capabilities.includes("attach") || !frame.capabilities.includes("matching_locations"))
					throw new DaemonError("unsupported_capability", "The selected daemon does not support attach");
				greeted = true;
				canMove = frame.capabilities.includes("move");
				send({ type: "attach", activeSessionId });
				continue;
			}
			if (view && binding && Check(attachEventFrame, frame)) {
				if (frame.bindingId !== binding.bindingId) continue;
				const { event } = frame;
				switch (event.type) {
					case "assistant_start":
						partial = event.message;
						view.assistant(assistantMessage(partial));
						break;
					case "assistant_delta":
						if (!partial) throw new DaemonError("invalid_envelope", "Assistant delta has no active message");
						appendAssistantDelta(partial, event);
						view.assistant(assistantMessage(partial));
						break;
					case "message":
						if (event.message.role === "assistant") {
							partial = undefined;
							view.message(assistantMessage(event.message));
						} else view.message(event.message);
						break;
					case "name":
						view.showSession(binding.sessionId, event.name);
						break;
					case "ui_request":
						if (event.request.method === "notify") view.message({ role: "notice", text: event.request.message });
						else {
							dialogs.set(event.request.id, event.request);
							showNextDialog();
						}
						break;
					case "ui_dismiss":
						dialogs.delete(event.id);
						showNextDialog();
						break;
				}
				continue;
			}
			if (!Check(reply, frame)) throw new DaemonError("invalid_envelope", "Invalid daemon result");
			const command = pending.get(frame.id);
			if (!command) throw new DaemonError("invalid_envelope", "Unexpected daemon result");
			pending.delete(frame.id);
			if (command.type === "move") {
				movePending = false;
				const held = draftHeld ? " Pending input was not sent." : "";
				draftHeld = false;
				if (!frame.success) {
					view?.notice(`${frame.code}: ${frame.error}${held}`);
				} else if (command.operation.type === "rename") {
					view?.notice(`Session renamed.${held}`);
				} else {
					// The supervisor resolves the selector and checks the returned snapshot against that root.
					if (!Check(attachmentSnapshot, frame.data))
						throw new DaemonError("invalid_envelope", "Invalid replacement attachment snapshot");
					applySnapshot(frame.data);
					const result =
						command.operation.type === "import"
							? "Imported the original session file in place. No copy was made."
							: command.operation.type === "fork"
								? "Forked into an unnamed session. Use /name NAME to name it."
								: "Session changed.";
					view?.notice(`${result}${held}`);
				}
			} else if (!frame.success) {
				if (!view) throw new DaemonError(frame.code, frame.error);
				if (command.type === "prompt" && frame.code === "session_change_pending")
					view.restoreDraft(command.message);
				view.notice(`${frame.code}: ${frame.error}`);
			} else if (command.type === "attach") {
				if (!Check(attachmentSnapshot, frame.data))
					throw new DaemonError("invalid_envelope", "Invalid daemon attachment snapshot");
				applySnapshot(frame.data);
				if (canMove) view?.notice("/new · /resume ID|NAME · /fork · /import PATH · /name NAME");
			} else if (
				command.type === "prompt" &&
				view &&
				frame.data &&
				typeof frame.data === "object" &&
				"disposition" in frame.data &&
				(frame.data.disposition === "queued" || frame.data.disposition === "handled")
			) {
				view.notice(frame.data.disposition === "queued" ? "Prompt queued" : "Prompt handled by the session");
			} else if (!movePending) view?.notice("");
		}
	} catch (error) {
		if (!exiting && error !== socketError) readError = error;
	} finally {
		socket.destroy();
		try {
			await view?.stop();
		} finally {
			process.off("SIGTERM", close);
			process.off("SIGHUP", close);
			process.off("SIGINT", close);
		}
	}
	if (
		[...pending.values()].some(
			({ type }) => type === "prompt" || type === "abort" || type === "move" || type === "extension_ui_response",
		)
	)
		throw new DaemonError(
			"command_result_uncertain",
			"Disconnected before the result. Reopen the window to see current history; input was not resent.",
		);
	if (readError) throw readError;
	if (!exiting)
		throw new DaemonError(
			binding ? "connection_closed" : "command_not_dispatched",
			socketError?.message ??
				(binding
					? "Daemon disconnected. Reopen the window to see current history."
					: "Daemon closed before attachment"),
		);
}
