import * as config from "../../src/core/extensions/builtin/claude-agent-sdk-config.js";

const [dir, key, serialized] = process.argv.slice(2);
const previous = config.readClaudeSettings(dir);
process.once("message", async () => {
	try {
		if (key === "assign") {
			await config.assignClaudeProfile(dir, "shared");
		} else if (key === "pin") await config.pinClaudeProfile(dir, "shared", serialized);
		else await config.saveClaudeSettings(dir, { [key]: JSON.parse(serialized) });
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	} finally {
		process.disconnect();
	}
});
process.send?.(previous);
