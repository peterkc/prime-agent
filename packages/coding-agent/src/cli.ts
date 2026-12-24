#!/usr/bin/env node
import { setupCli } from "./cli/setup.ts";
import { LocationError } from "./locations.ts";
import { main } from "./main.ts";

setupCli();
main(process.argv.slice(2), { useCliLocationFallback: true }).catch((error: unknown) => {
	if (!(error instanceof LocationError)) throw error;
	console.error(error.message);
	process.exitCode = 1;
});
