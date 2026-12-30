import { main } from "../../src/main.js";
import { isDaemonWorkerProcess, ROSTER_HEARTBEAT_INTERVAL_MS } from "../../src/modes/daemon/daemon-worker-protocol.js";

if (isDaemonWorkerProcess()) {
	await main([...process.argv.slice(2), "--offline"]);
} else {
	// Only the supervisor counts missed heartbeats faster, so a test need not wait 45 seconds.
	const interval = globalThis.setInterval;
	globalThis.setInterval = ((handler: () => void, ms?: number) =>
		interval(handler, ms === ROSTER_HEARTBEAT_INTERVAL_MS ? 100 : ms)) as typeof setInterval;
	await main(["--mode", "daemon", "--daemon-socket", process.argv[2]!, "--offline"]);
}
