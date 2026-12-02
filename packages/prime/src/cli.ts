#!/usr/bin/env node
import { APP_NAME, configureHttpDispatcher, type MainOptions, main } from "@earendil-works/pi-coding-agent";
import ipython from "./ipython.ts";
import { runKernelSetup } from "./kernel-setup.ts";
import { applyNetworkDefault } from "./network.ts";

export async function run(
	argv: string[],
	entry: (args: string[], options: MainOptions) => Promise<void>,
): Promise<void> {
	process.title = APP_NAME;
	process.env.PI_CODING_AGENT = "true";
	process.env.AI_AGENT = "pi";
	process.emitWarning = (() => {}) as typeof process.emitWarning;
	configureHttpDispatcher();
	const setupExitCode = runKernelSetup(argv);
	if (setupExitCode !== undefined) process.exitCode = setupExitCode;
	else {
		applyNetworkDefault(argv);
		await entry(argv, { extensionFactories: [ipython] });
	}
}

if (import.meta.main) {
	await run(process.argv.slice(2), main);
}
