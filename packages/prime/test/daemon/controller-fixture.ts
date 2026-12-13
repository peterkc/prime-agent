import { readFileSync } from "node:fs";
import type { SessionInputPort } from "@earendil-works/pi-coding-agent";
import { DaemonInput } from "../../src/daemon/input.ts";
import { acquireSessionLease } from "../../src/daemon/lease.ts";

export function createController(port: Partial<SessionInputPort> = {}) {
	const controller = new DaemonInput();
	controller.bind({
		busy: () => false,
		transcript: () => [],
		run: async () => true,
		inject: async () => {},
		append: () => {},
		...port,
	});
	return controller;
}

export function createControllerFixture(sessionPath: string, port: Partial<SessionInputPort> = {}) {
	const lease = acquireSessionLease(sessionPath);
	const controller = createController(port);
	const messages = () =>
		JSON.parse(readFileSync(`${lease.sessionPath}.held-inputs.json`, "utf8")).map(
			(item: { input: { text: string } }) => item.input.text,
		);
	return { lease, controller, messages };
}
