import "@earendil-works/pi-coding-agent/bun/sandbox-env-setup";
import "@earendil-works/pi-coding-agent/bun/runtime-setup";
import { fileURLToPath } from "node:url";
import { main } from "@earendil-works/pi-coding-agent";
import { run, SUPERVISOR_ENTRY } from "./cli.ts";
import { runSupervisor, WORKER_ENTRY } from "./daemon/supervisor.ts";
import { runWorker } from "./daemon/worker.ts";
import { IS_BUN_AOT } from "./utils/child-process.ts";

// Extensions use this virtual root to distinguish a compiled binary from a script run by Bun or Node.
if (IS_BUN_AOT)
	process.argv[1] = process.platform === "win32" ? "B:\\~BUN\\root\\pi-agent.exe" : "/$bunfs/root/pi-agent";

// Compiled children pass the role path as the first argument. It is not a prompt without IPC.
const role = [SUPERVISOR_ENTRY, WORKER_ENTRY].find((entry) => {
	const path = fileURLToPath(entry);
	return process.argv[2] === path || (IS_BUN_AOT && process.argv[2] === path.replace(/\.js$/, ".ts"));
});
if (!role) {
	await run(process.argv.slice(2), main);
} else if (!process.connected) {
	console.error("This pi-agent process starts only from its parent process.");
	process.exitCode = 1;
} else {
	process.argv.splice(2, 1);
	await (role === SUPERVISOR_ENTRY ? runSupervisor() : runWorker());
}
