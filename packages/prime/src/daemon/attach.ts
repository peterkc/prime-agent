import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createAttachedWindow, resolveLocations } from "@earendil-works/pi-coding-agent";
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
	protocol,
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

/** Run one window on one connection. Dropped connections never replay input. */
export async function attachWindow(activeSessionId: string, agentDir?: string, socketFlag?: string): Promise<void> {
	if (!process.stdin.isTTY || !process.stdout.isTTY)
		throw new DaemonError("terminal_required", "Daemon attach needs an interactive terminal");
	const selected = resolveLocations({
		agentDir,
		agentSource: agentDir === undefined ? undefined : "flag",
		daemonSocketFlag: socketFlag,
	});
	const locations = workerLocationFrame(selected);
	const socket = createConnection(selected.daemonSocket.path);
	const lines = createInterface({ input: socket, crlfDelay: Infinity });
	let socketError: Error | undefined;
	let exiting = false;
	let view: ReturnType<typeof createAttachedWindow> | undefined;
	let binding: Pick<AttachmentSnapshot, "bindingId" | "sessionId"> | undefined;
	let partial: AttachedAssistant | undefined;
	let runActive = false;
	const pending = new Map<string, Command["type"]>();
	function close() {
		exiting = true;
		lines.close();
		socket.destroy();
	}
	socket.on("error", (error) => {
		socketError = error;
		lines.close();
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
		pending.set(id, command.type);
		socket.write(
			`${JSON.stringify({
				type: "command",
				id,
				protocol,
				command,
				requires: ["attach", "matching_locations"],
				locations,
			})}\n`,
		);
	}
	let greeted = false;
	let readError: unknown;
	try {
		for await (const line of lines) {
			if (exiting) break;
			const frame: unknown = JSON.parse(line);
			if (!greeted) {
				if (!Check(hello, frame)) throw new DaemonError("invalid_envelope", "Incompatible daemon greeting");
				if (!frame.capabilities.includes("attach") || !frame.capabilities.includes("matching_locations"))
					throw new DaemonError("unsupported_capability", "The selected daemon does not support attach");
				greeted = true;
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
					case "run_state":
						runActive = event.active;
						break;
					case "name":
						view.showSession(binding.sessionId, event.name);
						break;
				}
				continue;
			}
			if (!Check(reply, frame)) throw new DaemonError("invalid_envelope", "Invalid daemon result");
			const command = pending.get(frame.id);
			if (!command) throw new DaemonError("invalid_envelope", "Unexpected daemon result");
			pending.delete(frame.id);
			if (!frame.success) {
				if (!view) throw new DaemonError(frame.code, frame.error);
				view.notice(`${frame.code}: ${frame.error}`);
			} else if (command === "attach") {
				if (!Check(attachmentSnapshot, frame.data) || frame.data.activeSessionId !== activeSessionId)
					throw new DaemonError("invalid_envelope", "Invalid daemon attachment snapshot");
				const { sessionId, name, bindingId, history } = frame.data;
				binding = { sessionId, bindingId };
				partial = frame.data.partial;
				runActive = frame.data.runActive;
				view = createAttachedWindow({
					agentDir: selected.agent.path,
					submit: (message) => send({ type: "prompt", activeSessionId, bindingId, message }),
					abort: () => {
						if (runActive) send({ type: "abort", activeSessionId, bindingId });
					},
					close,
				});
				view.showSession(sessionId, name);
				for (const item of history) view.message(item.role === "assistant" ? assistantMessage(item) : item);
				if (partial) view.assistant(assistantMessage(partial));
				view.start();
			} else if (
				command === "prompt" &&
				view &&
				frame.data &&
				typeof frame.data === "object" &&
				"disposition" in frame.data &&
				(frame.data.disposition === "queued" || frame.data.disposition === "handled")
			) {
				view.notice(frame.data.disposition === "queued" ? "Prompt queued" : "Prompt handled by the session");
			} else view?.notice("");
		}
	} catch (error) {
		readError = error;
	} finally {
		lines.close();
		socket.destroy();
		try {
			await view?.stop();
		} finally {
			process.off("SIGTERM", close);
			process.off("SIGHUP", close);
			process.off("SIGINT", close);
		}
	}
	if ([...pending.values()].some((command) => command === "prompt" || command === "abort"))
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
