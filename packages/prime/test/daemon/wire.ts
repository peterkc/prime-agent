import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { Check } from "typebox/value";
import {
	protocol,
	reply,
	type TerminalProfile,
	terminalAttachment,
	terminalReservation,
	terminalWindowOutput,
} from "../../src/daemon/protocol.ts";

// Keep one connection when reply ordering or an invalid envelope is under test.
export async function wire(path: string) {
	const socket = createConnection(path);
	const lines = createInterface({ input: socket });
	const iterator = lines[Symbol.asyncIterator]();
	async function read(): Promise<unknown> {
		const line = await iterator.next();
		if (line.done) throw new Error("Socket closed before reply");
		return JSON.parse(line.value);
	}
	function close() {
		lines.close();
		socket.destroy();
	}
	try {
		const hello = await read();
		return {
			hello,
			read,
			send(id: string, command: object, requires?: string[], locations?: Record<string, string>) {
				socket.write(`${JSON.stringify({ type: "command", id, protocol, requires, command, locations })}\n`);
			},
			sendFrame(frame: object) {
				socket.write(`${JSON.stringify(frame)}\n`);
			},
			close,
			pause: () => socket.pause(),
			resume: () => socket.resume(),
			async end() {
				const closed = once(socket, "close");
				socket.end();
				await closed;
			},
		};
	} catch (error) {
		close();
		throw error;
	}
}

/** Witness a data-only window without placing a second real tty in the fixture. */
export async function attachWireWindow(
	client: Awaited<ReturnType<typeof wire>>,
	activeSessionId: string,
	locations: Record<string, string>,
	sessionId = activeSessionId,
) {
	client.send("attach", { type: "attach", activeSessionId, window: true }, ["attach"], locations);
	return nextWireWindow(client, { id: "attach", activeSessionId, sessionId });
}

export async function nextWireWindow(
	client: Awaited<ReturnType<typeof wire>>,
	expected?: { id: string; activeSessionId: string; sessionId: string },
	profile?: Pick<TerminalProfile, "columns" | "rows" | "kittyProtocolActive" | "trueColor">,
) {
	let reservation: { id: string; bindingId: string; activeSessionId: string } | undefined;
	for (;;) {
		const frame = await client.read();
		if (Check(terminalReservation, frame)) {
			if (
				reservation ||
				(expected && (frame.id !== expected.id || frame.activeSessionId !== expected.activeSessionId))
			)
				throw new Error(`Invalid terminal reservation: ${JSON.stringify(frame)}`);
			reservation = frame;
			client.sendFrame({
				type: "terminal_capabilities",
				bindingId: frame.bindingId,
				columns: 120,
				rows: 24,
				kittyProtocolActive: false,
				trueColor: true,
				hyperlinks: false,
				images: null,
				...profile,
			});
		} else if (Check(reply, frame)) {
			if (
				!frame.success ||
				!reservation ||
				frame.id !== reservation.id ||
				!Check(terminalAttachment, frame.data) ||
				(expected && frame.data.sessionId !== expected.sessionId) ||
				frame.data.activeSessionId !== reservation.activeSessionId ||
				frame.data.bindingId !== reservation.bindingId
			)
				throw new Error(`Invalid terminal attachment: ${JSON.stringify(frame)}`);
			return frame.data;
		}
	}
}

export function wireType(client: Awaited<ReturnType<typeof wire>>, bindingId: string, text: string) {
	client.sendFrame({ type: "terminal_input", bindingId, bytes: [Buffer.from(text).toString("base64"), "DQ=="] });
}

export async function wirePaint(client: Awaited<ReturnType<typeof wire>>, witness: string | RegExp) {
	let paint = "";
	for (;;) {
		const frame = await client.read();
		if (Check(terminalWindowOutput, frame)) {
			if (frame.type === "terminal_closed") throw new Error(`Window closed before ${witness}: ${paint}`);
			if (frame.type === "terminal_output") paint += Buffer.from(frame.bytes, "base64").toString("utf8");
		}
		if (typeof witness === "string" ? paint.includes(witness) : witness.test(paint)) return paint;
	}
}

// A worker can disappear while its supervisor still owns the client socket.
export async function whileWorkersLive<T>(pending: Promise<T>, label: string, ...workers: ChildProcess[]): Promise<T> {
	const stop = new AbortController();
	try {
		return await Promise.race([
			pending,
			...workers.map(async (worker) => {
				const [code, signal] =
					worker.exitCode !== null || worker.signalCode !== null
						? [worker.exitCode, worker.signalCode]
						: await once(worker, "exit", { signal: stop.signal }).catch((error: unknown) => {
								throw new Error(`${label}: worker ${worker.pid} error: ${String(error)}`, { cause: error });
							});
				throw new Error(`${label}: worker ${worker.pid} exited (${signal ?? code})`);
			}),
		]);
	} finally {
		stop.abort();
	}
}
