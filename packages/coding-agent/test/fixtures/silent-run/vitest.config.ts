import { defineConfig } from "vitest/config";
import { silentRunWatchdog } from "../../silent-run-watchdog.js";

export default defineConfig({
	plugins: [silentRunWatchdog(5_000)],
	test: { root: import.meta.dirname, include: ["*.fixture.ts"] },
});
