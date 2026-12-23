import { fauxAssistantMessage, fauxToolCall, getApiProvider, registerFauxProvider } from "../../../ai/src/index.js";
import type { ExtensionAPI } from "../../src/index.js";

export default function registerPrintBashFixture(pi: ExtensionAPI): void {
	const port = Number(process.env.TEST_PRINT_BASH_PORT);
	if (!Number.isInteger(port) || port < 1) throw new Error("Expected the Bash fixture server port");
	const script = `/* fixture-marker */ const socket = require("node:net").connect(${port}, "127.0.0.1"); socket.write(process.pid + " " + process.ppid + "\\n"); socket.resume()`;
	const args = JSON.stringify([process.execPath, "-e", script]);
	const code = `import json, shlex
from rlm import bash
job = bash(shlex.join(json.loads(${JSON.stringify(args)})))`;
	const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux", reasoning: false }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" }),
		fauxAssistantMessage("Command started."),
		fauxAssistantMessage("Command finished."),
	]);
	const provider = getApiProvider(faux.api);
	if (!provider) throw new Error("Faux API provider was not registered");
	pi.registerProvider("faux", {
		api: faux.api,
		apiKey: "faux-key",
		baseUrl: faux.getModel().baseUrl,
		models: faux.models,
		streamSimple: provider.streamSimple,
	});
}
