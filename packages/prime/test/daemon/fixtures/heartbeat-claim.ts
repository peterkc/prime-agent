// Enter the production worker's dispatch path, but stop before input admission.
import { dirname, join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { DaemonInput } from "../../../src/daemon/input.ts";
import { openHostedSession } from "../../../src/daemon/worker.ts";

const path = process.argv[2]!;
const start = Number(process.argv[3]);
const cwd = dirname(path);
const agentDir = join(cwd, "a");
const faux = fauxProvider({ provider: "faux-heartbeat", models: [{ id: "echo" }] });
const modelRuntime = await ModelRuntime.create({
	authPath: join(agentDir, "auth.json"),
	modelsPath: join(agentDir, "models.json"),
});
modelRuntime.registerNativeProvider(faux.provider);
Date.now = () => start;
class StopBeforeAdmission extends DaemonInput {
	override admitHeartbeat(): Promise<boolean> {
		process.send!("claimed");
		return new Promise(() => {});
	}
}
const inputController = new StopBeforeAdmission();
const hosted = await openHostedSession({
	descriptor: { cwd, sessionPath: path, activeSessionId: "crash" },
	agentDir,
	modelRuntime,
	create: { depth: 0 },
	selection: { model: faux.getModel() },
	inputController,
});
await hosted.heartbeats.handlers["rlm_heartbeat.create"]!({ instruction: "after the crash", interval: "10s" });
Date.now = () => start + 10_000;
await hosted.heartbeats.runDue();
