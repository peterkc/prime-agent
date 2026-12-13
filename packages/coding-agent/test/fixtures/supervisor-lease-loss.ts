import { existsSync, renameSync } from "node:fs";
import { main } from "../../src/main.js";
import { AgentDaemon } from "../../src/modes/daemon/daemon-mode.js";
import { DaemonSupervisor } from "../../src/modes/daemon/daemon-supervisor.js";
import { isDaemonWorkerProcess } from "../../src/modes/daemon/daemon-worker-protocol.js";

if (isDaemonWorkerProcess()) {
	// The test starts its own successor after checking the old supervisor's exit.
	(AgentDaemon.prototype as unknown as { launchReplacementSupervisor(): Promise<void> }).launchReplacementSupervisor =
		async () => undefined;
	await main([...process.argv.slice(2), "--offline"]);
} else {
	const socketPath = process.argv[2]!;
	const prototype = DaemonSupervisor.prototype as unknown as { cleanupSupervisorResources(): Promise<void> };
	const cleanup = prototype.cleanupSupervisorResources;
	prototype.cleanupSupervisorResources = function () {
		// Install the replacement after net.Server.close has removed the old bind path,
		// but before the supervisor runs cleanup of that path.
		const replacement = `${socketPath}.next`;
		if (existsSync(replacement)) renameSync(replacement, socketPath);
		return cleanup.call(this);
	};
	await main(["--mode", "daemon", "--daemon-socket", socketPath, "--offline"]);
}
