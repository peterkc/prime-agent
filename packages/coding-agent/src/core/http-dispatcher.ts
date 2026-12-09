import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "./settings-manager.js";

export function configureHttpDispatcher(timeoutMs: number = DEFAULT_HTTP_IDLE_TIMEOUT_MS): void {
	setGlobalDispatcher(new EnvHttpProxyAgent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs }));
}
