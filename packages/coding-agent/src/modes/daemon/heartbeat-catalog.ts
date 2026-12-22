import type { AgentConnection, HeartbeatCatalog } from "../agent-connection/types.js";
import type { DaemonTransportClient } from "./daemon-client.js";
import { deserializeDaemonError } from "./daemon-errors.js";
import {
	DAEMON_COMMAND_RESPONSE_COMPATIBILITY,
	isUnknownDaemonCommandError,
	meetsDaemonCommandCompatibility,
} from "./daemon-protocol.js";

export const PARTIAL_HEARTBEAT_CATALOG_NOTICE = "Some sessions didn't answer. Heartbeats may be missing or outdated.";

export async function listConnectionHeartbeatCatalog(connection: AgentConnection): Promise<HeartbeatCatalog> {
	return connection.listHeartbeatCatalog?.() ?? { heartbeats: await connection.listHeartbeats() };
}

export async function listDaemonHeartbeatCatalog(
	client: DaemonTransportClient,
	activeSessionId?: string,
): Promise<HeartbeatCatalog> {
	const hello = client.hello ?? (await client.waitForHello());
	if (!client.supportsServerCapability("heartbeat_catalog")) return { heartbeats: [] };
	try {
		const command = { type: "heartbeats_list", ...(activeSessionId ? { activeSessionId } : {}) } as const;
		const response = await client.request(command);
		if (!response.success) {
			throw deserializeDaemonError(response);
		}
		const { heartbeats, unavailableWorkers } = response.data as HeartbeatCatalog;
		const supportsPartial = meetsDaemonCommandCompatibility(
			client.hello ?? hello,
			DAEMON_COMMAND_RESPONSE_COMPATIBILITY.heartbeats_list.unavailableWorkers,
		);
		return { heartbeats, ...(supportsPartial && unavailableWorkers ? { unavailableWorkers } : {}) };
	} catch (error) {
		if (isUnknownDaemonCommandError(error, "heartbeats_list")) {
			return { heartbeats: [] };
		}
		throw error;
	}
}
