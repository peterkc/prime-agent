// Live authority for the one input a user-invoked extension command forwards.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionRunner } from "./runner.ts";

const userCommand = new AsyncLocalStorage<{ runner: ExtensionRunner; active: boolean }>();

/** Retain the caller of a user-invoked command across awaits, not after the handler returns. */
export async function runExtensionCommand(
	runner: ExtensionRunner,
	origin: "user" | "extension",
	handler: () => Promise<void>,
): Promise<void> {
	if (origin === "extension") return userCommand.exit(handler);
	const invocation = { runner, active: true };
	try {
		await userCommand.run(invocation, handler);
	} finally {
		invocation.active = false;
	}
}

/** Claim the active user command's authority for the input it forwards. */
export function takeUserCommandAuthority(runner: ExtensionRunner): boolean {
	const invocation = userCommand.getStore();
	if (invocation?.runner !== runner || !invocation.active) return false;
	invocation.active = false;
	return true;
}

/** Run submission or an automatic callback outside the command's handler context. */
export function runOutsideCommand<T>(callback: () => T): T {
	return userCommand.exit(callback);
}

/** Whether the current context can still forward a command's input. */
export function hasActiveUserCommand(): boolean {
	return userCommand.getStore()?.active === true;
}
