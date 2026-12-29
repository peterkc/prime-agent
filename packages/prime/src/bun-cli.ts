import "@earendil-works/pi-coding-agent/bun/sandbox-env-setup";
import "@earendil-works/pi-coding-agent/bun/runtime-setup";
import { fileURLToPath } from "node:url";
import { main } from "@earendil-works/pi-coding-agent";
import { run, SUPERVISOR_ENTRY } from "./cli.ts";
import { runSupervisor, WORKER_ENTRY } from "./daemon/supervisor.ts";
import { runWorker } from "./daemon/worker.ts";

// Bun fork() re-enters this executable with the requested module path as the first argument.
// That path is never a prompt: a role path started without an IPC channel must stop, not start the CLI.
const role = [SUPERVISOR_ENTRY, WORKER_ENTRY].find((entry) => process.argv[2] === fileURLToPath(entry));
if (!role) {
	await run(process.argv.slice(2), main);
} else if (!process.connected) {
	console.error("This pi-agent process starts only from its parent process.");
	process.exitCode = 1;
} else {
	process.argv.splice(2, 1);
	await (role === SUPERVISOR_ENTRY ? runSupervisor() : runWorker());
}
