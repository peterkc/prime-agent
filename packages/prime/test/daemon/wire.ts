import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { protocol } from "../../src/daemon/protocol.ts";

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
