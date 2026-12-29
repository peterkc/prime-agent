import "../../coding-agent/src/bun/sandbox-env-setup.ts";
import "../../coding-agent/src/bun/runtime-setup.ts";
import { fileURLToPath } from "node:url";
import { main } from "@earendil-works/pi-coding-agent";
import { run, SUPERVISOR_ENTRY } from "./cli.ts";
import { runSupervisor, WORKER_ENTRY } from "./daemon/supervisor.ts";
import { runWorker } from "./daemon/worker.ts";

// Bun fork() re-enters this executable with the requested module path and an IPC channel.
// Only the CLI's supervisor and the supervisor's worker use this channel.
if (!process.connected) {
	await run(process.argv.slice(2), main);
} else if (process.argv[2] === fileURLToPath(SUPERVISOR_ENTRY)) {
	process.argv.splice(2, 1);
	await runSupervisor();
} else if (process.argv[2] === fileURLToPath(WORKER_ENTRY)) {
	process.argv.splice(2, 1);
	await runWorker();
} else {
	console.error("Unknown pi-agent IPC entry.");
	process.exitCode = 1;
	process.disconnect?.();
}
