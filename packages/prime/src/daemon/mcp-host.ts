import {
	createMcpAuthProvider,
	type ExtensionContext,
	loadMcpConfig,
	McpOAuthCredentialStore,
	type McpServerConfig,
} from "@earendil-works/pi-coding-agent";
import type { HostRequestHandlers } from "../kernel/shared.ts";

export function mcpHostHandlers(ctx: ExtensionContext, agentDir: string): HostRequestHandlers {
	function resolveServer(request: string, name: unknown) {
		if (typeof name !== "string" || !name.trim()) throw new Error(`${request} requires a server`);
		const { servers } = loadMcpConfig({ agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
		const entry = servers.find((server) => server.name === name);
		if (!entry) throw new Error(`MCP server "${name}" is not configured`);
		if (entry.config.enabled === false) throw new Error(`MCP server "${name}" is disabled`);
		const { config } = entry;
		return {
			name,
			config:
				"url" in config
					? { ...config, headers: literalConfigValues(name, "headers", config.headers) }
					: { ...config, env: literalConfigValues(name, "env", config.env) },
		};
	}

	return {
		"mcp.config": async ({ server }) => {
			const { name, config } = resolveServer("mcp.config", server);
			if (!usesOAuth(config)) return wireConfig(config);
			try {
				const state = await new McpOAuthCredentialStore().forServer(name, config.url).load();
				return {
					...wireConfig(config),
					usesOAuth: true,
					accessToken: state?.tokens?.access_token,
					expiresAt: state?.tokensExpireAt,
				};
			} catch {
				// Store parse errors can include credential text.
				throw new Error(`Could not load OAuth credentials for MCP server "${name}"`);
			}
		},
		"mcp.refresh": async ({ server, url: expectedUrl, staleAccessToken }) => {
			const { name, config } = resolveServer("mcp.refresh", server);
			if (!usesOAuth(config)) throw new Error(`MCP server "${name}" does not use OAuth`);
			const { url, oauth } = config;
			if (expectedUrl !== url) throw new Error(`MCP server "${name}" changed endpoint`);
			if (typeof staleAccessToken !== "string" || !staleAccessToken) {
				throw new Error("mcp.refresh requires the access token observed by the caller");
			}
			const clientSecret =
				oauth?.clientSecret === undefined
					? undefined
					: literalConfigValue(
							oauth.clientSecret,
							`MCP server "${name}" oauth.clientSecret uses a reference; sign in with pi's /mcp`,
						);
			try {
				const store = new McpOAuthCredentialStore().forServer(name, url);
				const token = (await store.load())?.tokens?.access_token;
				if (!token) throw new Error("No stored access token");
				const provider = createMcpAuthProvider({
					serverUrl: url,
					store,
					settings: () => ({
						...oauth,
						clientSecret,
						authServerMetadataUrl: oauth?.authServerMetadataUrl
							? new URL(oauth.authServerMetadataUrl)
							: undefined,
					}),
					onChallenge: () => {},
				});
				await provider.onUnauthorized?.({
					response: new Response(null, { status: 401 }),
					serverUrl: new URL(url),
					fetch,
					token: staleAccessToken,
				});
				const accessToken = (await store.load())?.tokens?.access_token;
				if (!accessToken) throw new Error("No refreshed access token");
				return { ...wireConfig(config), accessToken };
			} catch {
				// A failed refresh may include credential-bearing HTTP content. Never send it to the kernel log.
				throw new Error(`Could not refresh OAuth credentials for MCP server "${name}"; sign in with /mcp`);
			}
		},
	};
}

function literalConfigValue(value: string, referenceError: string): string {
	if (value.startsWith("!")) throw new Error(referenceError);
	// Match pi's resolve-config-value.ts grammar. Consume even invalid braced names
	// as one literal, and do not rescan the result of a dollar escape.
	return value.replace(
		/\$(?:([$!])|([A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})|\{[^}]*\})/g,
		(match: string, escaped: string | undefined, reference: string | undefined) => {
			if (reference !== undefined) throw new Error(referenceError);
			return escaped ?? match;
		},
	);
}

function literalConfigValues(name: string, field: string, values: Record<string, string> | undefined) {
	if (values === undefined) return undefined;
	const message = `MCP server "${name}" ${field} uses a reference; use pi's MCP tools`;
	return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, literalConfigValue(value, message)]));
}

function usesOAuth(config: McpServerConfig): config is Extract<McpServerConfig, { url: string }> {
	return (
		"url" in config &&
		!config.auth &&
		!Object.keys(config.headers ?? {}).some((key) => key.toLowerCase() === "authorization")
	);
}

function wireConfig(config: McpServerConfig): Record<string, unknown> {
	const { description, enabled, exposure, toolExposure, timeout } = config;
	const common = {
		description,
		enabled,
		exposure,
		toolExposure,
		callTimeoutMs: timeout === undefined ? undefined : timeout * 1000,
	};
	return "url" in config
		? { ...common, type: "http", url: config.url, headers: config.headers, auth: config.auth }
		: { ...common, type: "stdio", command: config.command, args: config.args, cwd: config.cwd, env: config.env };
}
