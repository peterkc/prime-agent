import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { createConnection } from "node:net";
import type { Writable } from "node:stream";
import {
	APP_NAME,
	editInExternalEditor,
	getCapabilities,
	getDefaultExternalEditorCommand,
	isKeyRelease,
	matchesKey,
	ProcessTerminal,
	ProgramResumeReporter,
	type ProgramStatus,
	type ResolvedLocations,
	resolveLocations,
	setCapabilities,
	takeProgramResumeToken,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import {
	DaemonError,
	decodeTerminalBytes,
	type ForegroundRequest,
	type ForegroundResult,
	hello,
	protocol,
	readSocketLines,
	reply,
	TERMINAL_BACKLOG_BYTES,
	TERMINAL_INPUT_BYTES,
	TERMINAL_INPUT_EVENTS,
	TERMINAL_INPUT_LIMIT_NOTICE,
	TERMINAL_LINE_BYTES,
	TERMINAL_OUTPUT_BYTES,
	TERMINAL_OUTPUT_LIMIT_NOTICE,
	type TerminalInput,
	type TerminalProfile,
	type TerminalSettings,
	terminalAttachment,
	terminalReservation,
	terminalWindowOutput,
	workerLocationFrame,
} from "./protocol.ts";

// Native tty cleanup runs even if the worker could not send its final frame.
const restoreScreen =
	"\x1b[?2026l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2031l\x1b[?7h\x1b[?1049l\x1b[?25h\x1b[0m";
const finishScreen = `\x1b[999;1H\r\n${restoreScreen}`;

type StartWindowTerminal = (
	onInput: (data: string[]) => void,
	onProfile: (profile: TerminalProfile) => void,
	onResize: (columns: number, rows: number) => void,
) => {
	stop: (sync?: boolean, keepRawInput?: boolean) => void;
	drain?: () => Promise<void>;
	status?: (value: ProgramStatus) => void;
};

function terminalProfile(terminal = new ProcessTerminal()): TerminalProfile {
	return {
		...getCapabilities(),
		columns: terminal.columns,
		rows: terminal.rows,
		kittyProtocolActive: terminal.kittyProtocolActive,
	};
}

const startWindowTerminal: StartWindowTerminal = (onInput, onProfile, onResize) => {
	const terminal = new ProcessTerminal(() => onProfile(terminalProfile(terminal)), onInput);
	try {
		terminal.start(
			() => {},
			() => onResize(terminal.columns, terminal.rows),
		); // Input is delivered by onInputBatch.
		onProfile(terminalProfile(terminal));
	} catch (error) {
		terminal.restoreOnExit("", "", true);
		throw error;
	}
	return {
		stop: (sync, keepRawInput) => {
			if (sync) terminal.restoreOnExit("", "", true);
			else terminal.stop(keepRawInput);
		},
		drain: () => terminal.drainInput(),
		status: (value) => terminal.setProgramStatus(value),
	};
};

// Only move reservations discard input. The first attachment keeps terminal type-ahead.
function discardWindowInput(wasRaw: boolean, interrupt: () => void): () => void {
	const stdin = process.stdin;
	let tail = "";
	const discard = (data: string | Buffer) => {
		const input = tail + data.toString();
		// The old reader disables Kitty and modifyOtherKeys, but an encoded press can already be in flight.
		if (/\x03|\x1b\[(?:99(?::\d*){0,2};5(?::[12])?u|27;5;99~)/.test(input)) interrupt();
		tail = input.slice(-32);
	};
	stdin.setRawMode(true);
	stdin.on("data", discard);
	stdin.resume();
	return () => {
		stdin.off("data", discard);
		stdin.pause();
		try {
			stdin.setRawMode(wasRaw);
		} catch {
			// A lost terminal cannot be restored.
		}
	};
}

/** The foreground end of the terminal relay; its caller owns connection and process cleanup. */
export function createForegroundTerminal(
	peer: Writable,
	output: Writable,
	notice: (message: string) => void,
	start: StartWindowTerminal = startWindowTerminal,
	profile: () => TerminalProfile = terminalProfile,
	onStart?: () => void,
	discardInput?: () => () => void,
	pendingInterrupt?: { isPending: () => boolean; interrupt: () => void },
) {
	let bindingId: string | undefined;
	let tty: ReturnType<StartWindowTerminal> | undefined;
	let stopDiscarding: (() => void) | undefined;
	let action: AbortController | undefined;
	let lastAction = 0;
	let detected: TerminalProfile | undefined;
	let overrides: TerminalSettings = {};
	let status: ProgramStatus | undefined;
	function send(frame: TerminalInput) {
		if (peer.destroyed) return;
		const line = `${JSON.stringify(frame)}\n`;
		if (peer.writableLength + Buffer.byteLength(line) > TERMINAL_BACKLOG_BYTES) {
			notice("Window disconnected: terminal input queue is full.");
			peer.destroy();
		} else peer.write(line);
	}
	function release(sync?: boolean, keepRawInput?: boolean) {
		const active = tty;
		tty = undefined;
		active?.stop(sync, keepRawInput);
	}
	function startTty(id: string) {
		stopDiscarding?.();
		stopDiscarding = undefined;
		tty ??= start(
			(data) => {
				if (bindingId !== id) return;
				let batch: string[] = [];
				let size = 0;
				function flush() {
					if (!batch.length) return;
					send({ type: "terminal_input", bindingId: id, bytes: batch });
					batch = [];
					size = 0;
				}
				for (const event of data) {
					if (!event) continue;
					if (pendingInterrupt?.isPending() && !isKeyRelease(event) && matchesKey(event, "ctrl+c")) {
						flush();
						pendingInterrupt.interrupt();
						return;
					}
					const length = Buffer.byteLength(event);
					if (
						event.startsWith("\x1b[200~") ||
						length + size > TERMINAL_INPUT_BYTES ||
						batch.length === TERMINAL_INPUT_EVENTS
					)
						flush();
					if (length > TERMINAL_INPUT_BYTES) notice(TERMINAL_INPUT_LIMIT_NOTICE);
					else {
						batch.push(Buffer.from(event).toString("base64"));
						size += length;
					}
				}
				flush();
			},
			(current) => {
				if (bindingId !== id) return;
				// The terminal reads the effective cache. Report newly detected values only for
				// fields not overridden by settings, so removing an override restores detection.
				detected = {
					...current,
					images: overrides.images === undefined ? current.images : detected!.images,
					trueColor: overrides.trueColor === undefined ? current.trueColor : detected!.trueColor,
					hyperlinks: overrides.hyperlinks === undefined ? current.hyperlinks : detected!.hyperlinks,
				};
				send({ type: "terminal_capabilities", bindingId: id, ...detected });
			},
			(columns, rows) => {
				if (bindingId === id) send({ type: "terminal_resize", bindingId: id, columns, rows });
			},
		);
		if (status) tty.status?.(status);
		onStart?.();
	}
	async function perform(frame: ForegroundRequest) {
		if (action || frame.sequence <= lastAction) return;
		lastAction = frame.sequence;
		const running = new AbortController();
		action = running;
		let result: ForegroundResult;
		try {
			// The mode-off frame already restored raw mode. Wait for the preceding screen reset to flush.
			await new Promise<void>((resolve, reject) => output.write("", (error) => (error ? reject(error) : resolve())));
			if (running.signal.aborted) return;
			if (frame.action.kind === "edit") {
				const bytes = decodeTerminalBytes(frame.action.bytes);
				if (bytes.byteLength > TERMINAL_INPUT_BYTES) throw new Error(TERMINAL_INPUT_LIMIT_NOTICE);
				const outcome = await editInExternalEditor({
					command: frame.action.command ?? getDefaultExternalEditorCommand(),
					content: bytes.toString("utf8"),
					signal: running.signal,
				});
				result =
					outcome.status === "failed"
						? { kind: "cancelled", message: outcome.message.slice(0, 256) }
						: Buffer.byteLength(outcome.content) > TERMINAL_INPUT_BYTES
							? { kind: "cancelled", message: TERMINAL_INPUT_LIMIT_NOTICE }
							: { kind: "edited", bytes: Buffer.from(outcome.content).toString("base64") };
			} else if (process.platform === "win32") {
				result = { kind: "cancelled", message: "Suspend to background is not supported on Windows" };
			} else {
				await suspendWindow(running.signal);
				result = { kind: "done" };
			}
		} catch (error) {
			result = {
				kind: "cancelled",
				message: (error instanceof Error ? error.message : String(error)).slice(0, 256),
			};
		} finally {
			if (action === running) action = undefined;
		}
		if (running.signal.aborted || frame.bindingId !== bindingId) return;
		send({ type: "terminal_action_result", bindingId, sequence: frame.sequence, result });
	}
	return {
		claim(id: string) {
			action?.abort();
			action = undefined;
			lastAction = 0;
			if (bindingId !== undefined) stopDiscarding ??= discardInput?.();
			release(false, stopDiscarding !== undefined);
			if (bindingId !== undefined) {
				if (output.writableLength + Buffer.byteLength(restoreScreen) > TERMINAL_BACKLOG_BYTES)
					throw new DaemonError("terminal_output_backlog", TERMINAL_OUTPUT_LIMIT_NOTICE);
				output.write(restoreScreen);
			}
			bindingId = id;
			if (detected) setCapabilities(detected);
			overrides = {};
			status = undefined;
			detected = profile();
			send({ type: "terminal_capabilities", bindingId: id, ...detected });
		},
		receive(frame: unknown) {
			if (!Check(terminalWindowOutput, frame))
				throw new DaemonError("invalid_terminal_frame", "Invalid terminal output");
			if (frame.type !== "terminal_output") {
				if (frame.bindingId !== bindingId) return;
				switch (frame.type) {
					case "terminal_notice":
						notice(frame.message);
						break;
					case "terminal_mode":
						if (frame.active) startTty(frame.bindingId);
						else release();
						break;
					case "terminal_settings":
						overrides = frame.overrides;
						if (detected) setCapabilities({ ...detected, ...overrides });
						break;
					case "terminal_status":
						status = frame.status;
						tty?.status?.(status);
						break;
					case "terminal_action":
						void perform(frame);
						break;
					case "terminal_question":
						if (frame.shown)
							output.write("", (error) => {
								if (!error && frame.bindingId === bindingId)
									send({ type: "terminal_question_seen", bindingId, sequence: frame.sequence });
							});
						break;
					case "terminal_closed":
						return frame;
				}
				return;
			}
			const decoded = decodeTerminalBytes(frame.bytes);
			if (decoded.byteLength > TERMINAL_OUTPUT_BYTES)
				throw new DaemonError("terminal_frame_too_large", "Terminal output frame exceeds the byte limit");
			if (frame.bindingId !== bindingId) return;
			if (output.writableLength + decoded.byteLength > TERMINAL_BACKLOG_BYTES)
				throw new DaemonError("terminal_output_backlog", TERMINAL_OUTPUT_LIMIT_NOTICE);
			output.write(decoded);
		},
		drain: () => tty?.drain?.(),
		stop(sync?: boolean) {
			bindingId = undefined;
			action?.abort();
			action = undefined;
			stopDiscarding?.();
			stopDiscarding = undefined;
			release(sync);
		},
	};
}

function suspendWindow(signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const done = () => {
			process.off("SIGCONT", done);
			signal.removeEventListener("abort", done);
			resolve();
		};
		process.once("SIGCONT", done);
		signal.addEventListener("abort", done, { once: true });
		try {
			// Stop only this window, including when it is the leader of an orphaned PTY process group.
			process.kill(process.pid, "SIGSTOP");
		} catch (error) {
			process.off("SIGCONT", done);
			signal.removeEventListener("abort", done);
			reject(error);
		}
	});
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
	const socket = createConnection(selected.daemonSocket.path);
	const id = randomUUID();
	let greeted = false;
	let reservation: { id: string; bindingId: string; activeSessionId: string } | undefined;
	let committed: { bindingId: string; activeSessionId: string } | undefined;
	let closed = false;
	let reason: string | undefined;
	let interrupted = false;
	const wasRaw = !!process.stdin.isRaw;
	const token = takeProgramResumeToken();
	const reporter = token
		? new ProgramResumeReporter(
				token,
				() => new ProcessTerminal(),
				() => {
					if (!committed) return undefined;
					return {
						argv: [
							APP_NAME,
							"--agent-dir",
							selected.agent.path,
							"daemon",
							"attach",
							committed.activeSessionId,
							"--socket",
							selected.daemonSocket.path,
						],
					};
				},
			)
		: undefined;
	const foreground = createForegroundTerminal(
		socket,
		process.stdout,
		(message) => console.error(message),
		undefined,
		undefined,
		() => reporter?.reportAgain(),
		() => discardWindowInput(wasRaw, interrupt),
		{ isPending: () => reservation !== undefined, interrupt },
	);
	function interrupt() {
		interrupted = true;
		socket.destroy();
	}
	function restoreSync() {
		if (!reservation && !committed) return;
		foreground.stop(true);
		try {
			writeSync(process.stdout.fd, finishScreen);
		} catch {
			/* A lost tty cannot be restored. */
		}
		reservation = undefined;
	}
	const signals = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
	for (const signal of signals) process.on(signal, interrupt);
	process.on("exit", restoreSync);
	process.on("uncaughtExceptionMonitor", restoreSync);
	process.stdout.on("error", interrupt);
	process.stdin.on("error", interrupt);
	try {
		for await (const line of readSocketLines(socket, () => TERMINAL_LINE_BYTES)) {
			const frame: unknown = JSON.parse(line);
			if (!greeted) {
				if (!Check(hello, frame)) throw new DaemonError("invalid_envelope", "Incompatible daemon greeting");
				const requires = ["attach", "matching_locations", "terminal_relay"] as const;
				if (requires.some((feature) => !frame.capabilities.includes(feature)))
					throw new DaemonError("unsupported_capability", "The selected daemon does not support attach");
				greeted = true;
				socket.write(
					`${JSON.stringify({ type: "command", id, protocol, command: { type: "attach", activeSessionId, window: true }, requires, locations: workerLocationFrame(selected) })}\n`,
				);
			} else if (Check(terminalReservation, frame)) {
				if (reservation || (!committed && frame.id !== id) || frame.bindingId === committed?.bindingId)
					throw new DaemonError("invalid_envelope", "Unexpected terminal reservation");
				reservation = frame;
				foreground.claim(frame.bindingId);
			} else if (Check(reply, frame)) {
				if (frame.id !== (reservation?.id ?? (committed ? undefined : id)))
					throw new DaemonError("invalid_envelope", "Unexpected daemon result");
				if (!frame.success) {
					if (!committed) throw new DaemonError(frame.code, frame.error);
					reservation = undefined;
					foreground.claim(committed.bindingId);
					continue;
				}
				if (
					!reservation ||
					!Check(terminalAttachment, frame.data) ||
					frame.data.bindingId !== reservation.bindingId ||
					frame.data.activeSessionId !== reservation.activeSessionId
				)
					throw new DaemonError("invalid_envelope", "Daemon attached a different session than it reserved");
				committed = reservation;
				reservation = undefined;
				reporter?.report();
			} else {
				const end = foreground.receive(frame);
				if (end) {
					closed = true;
					reason = end.reason;
					if (!reason) reporter?.clear();
					break;
				}
			}
		}
	} catch (error) {
		if (!interrupted) throw error;
	} finally {
		socket.destroy();
		try {
			await foreground.drain();
			foreground.stop();
			if (reservation || committed) process.stdout.write(finishScreen);
		} finally {
			process.off("exit", restoreSync);
			process.off("uncaughtExceptionMonitor", restoreSync);
			for (const signal of signals) process.off(signal, interrupt);
			process.stdout.off("error", interrupt);
			process.stdin.off("error", interrupt);
		}
	}
	if (reason) throw new DaemonError("connection_closed", reason);
	if (!closed && !interrupted)
		throw new DaemonError(
			"connection_closed",
			committed
				? "Daemon disconnected. Reopen the window to see current history; input was not resent."
				: "Daemon disconnected before attachment. Input was not resent.",
		);
}
