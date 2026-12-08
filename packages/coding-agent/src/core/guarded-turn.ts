import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "./session-manager.js";

export const GUARDED_ORIGIN = "prime-agent.guarded-turn";
export const GUARDED_PROBE = "guarded_fixture_probe";
export const GUARDED_READ = "guarded_fixture_read";

/** A durable marker reserves its ID even if the call is absent from the active file. */
export function guardedOrigins(entries: readonly SessionEntry[]): ReadonlyMap<string, number> {
	const origins = new Map<string, number>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== GUARDED_ORIGIN) continue;
		const data: unknown = entry.data;
		if (
			typeof data === "object" &&
			data !== null &&
			"version" in data &&
			data.version === 1 &&
			"callId" in data &&
			typeof data.callId === "string" &&
			"responseTimestamp" in data &&
			typeof data.responseTimestamp === "number"
		) {
			origins.set(data.callId, data.responseTimestamp);
		}
	}
	return origins;
}

/** Usage ignores the matching response, not orphan markers or later responses that reuse the ID. */
export function isGuardedResponse(message: AgentMessage, origins: ReadonlyMap<string, number>): boolean {
	if (
		!origins.size ||
		message.role !== "assistant" ||
		message.stopReason !== "toolUse" ||
		message.content.length !== 1
	)
		return false;
	const [call] = message.content;
	return call.type === "toolCall" && call.name === GUARDED_READ && origins.get(call.id) === message.timestamp;
}
