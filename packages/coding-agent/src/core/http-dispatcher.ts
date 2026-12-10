import { EventEmitter } from "node:events";
import { Client, type Dispatcher, EnvHttpProxyAgent, Pool, setGlobalDispatcher } from "undici";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "./settings-manager.js";

// A response callback can throw during mid-stream teardown. Undici emits that
// throw as a Client "error"; it must not crash the process.
function withUndiciErrorListener<T extends Dispatcher>(dispatcher: T): T {
	EventEmitter.prototype.on.call(dispatcher, "error", () => {});
	return dispatcher;
}

function createUndiciClient(origin: string | URL, options: Client.Options): Client {
	return withUndiciErrorListener(new Client(origin, options));
}

function createUndiciPool(origin: string | URL, options: Pool.Options): Pool {
	return withUndiciErrorListener(new Pool(origin, { ...options, factory: createUndiciClient }));
}

function createUndiciOriginDispatcher(origin: string | URL, options: Pool.Options): Dispatcher {
	return options.connections === 1 ? createUndiciClient(origin, options) : createUndiciPool(origin, options);
}

export function configureHttpDispatcher(timeoutMs: number = DEFAULT_HTTP_IDLE_TIMEOUT_MS): void {
	const dispatcher = new EnvHttpProxyAgent({
		headersTimeout: timeoutMs,
		bodyTimeout: timeoutMs,
		factory: createUndiciOriginDispatcher,
		clientFactory: createUndiciPool,
	});
	setGlobalDispatcher(
		dispatcher.compose((dispatch) => (options, handler) => {
			const decorated = new Proxy(handler, {
				get(target, key) {
					if (key === "onResponseError" && target.onResponseError) {
						return (controller: Dispatcher.DispatchController, error: Error) => {
							const code = (error as { code?: unknown } | null | undefined)?.code;
							if (code === "UND_ERR_HEADERS_TIMEOUT") {
								Object.assign(error, { httpIdleTimeoutMs: options.headersTimeout ?? timeoutMs });
							} else if (code === "UND_ERR_BODY_TIMEOUT") {
								Object.assign(error, { httpIdleTimeoutMs: options.bodyTimeout ?? timeoutMs });
							}
							target.onResponseError?.(controller, error);
						};
					}
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			return dispatch(options, decorated);
		}),
	);
}
