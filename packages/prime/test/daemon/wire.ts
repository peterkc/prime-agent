import type { ChildProcess } from "node:child_process";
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
