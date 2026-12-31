import { Socket } from "node:net";
import { main } from "../../src/main.js";
import { isDaemonWorkerProcess, ROSTER_HEARTBEAT_INTERVAL_MS } from "../../src/modes/daemon/daemon-worker-protocol.js";

if (isDaemonWorkerProcess()) {
	await main([...process.argv.slice(2), "--offline"]);
} else {
	// Only the supervisor counts missed heartbeats faster, so a test need not wait 45 seconds.
	const interval = globalThis.setInterval;
	globalThis.setInterval = ((handler: () => void, ms?: number) =>
		interval(handler, ms === ROSTER_HEARTBEAT_INTERVAL_MS ? 100 : ms)) as typeof setInterval;
	const write = Socket.prototype.write;
	Socket.prototype.write = function (this: Socket, chunk: string | Uint8Array, ...args: unknown[]): boolean {
		const queuedBefore = this.writableLength;
		const accepted = Reflect.apply(write, this, [chunk, ...args]) as boolean;
		if (Buffer.isBuffer(chunk)) {
			const header = chunk.subarray(0, 256);
			if (chunk.length > 1024 * 1024 && header.includes('"commandType":"prompt"') && !accepted) {
				process.stderr.write(`worker prompt backpressured (${this.writableLength} bytes)\n`);
			} else if (header.includes('"commandType":"worker_archive_and_shutdown"') && queuedBefore > 1024 * 1024) {
				// Still queued at a later stop phase, not just a write that exceeded the high-water mark.
				process.stderr.write(`worker archive queued behind prompt (${queuedBefore} bytes)\n`);
			}
		}
		return accepted;
	};
	await main(["--mode", "daemon", "--daemon-socket", process.argv[2]!, "--offline"]);
}
