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
		const config = entry.config;
		if ("url" in config) refuseReferences(name, "headers", config.headers);
		else refuseReferences(name, "env", config.env);
		return entry;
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
			if (isConfigReference(oauth?.clientSecret ?? "")) {
				throw new Error(`MCP server "${name}" oauth.clientSecret uses a reference; sign in with pi's /mcp`);
			}
			try {
				const store = new McpOAuthCredentialStore().forServer(name, url);
				const token = (await store.load())?.tokens?.access_token;
				if (!token) throw new Error("No stored access token");
				const provider = createMcpAuthProvider({
					serverUrl: url,
					store,
					settings: () => ({
						...oauth,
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

function isConfigReference(value: string): boolean {
	return /^!|\$(?:\$|!|[a-zA-Z_]|\{[a-zA-Z_][a-zA-Z0-9_]*\})/.test(value);
}

function refuseReferences(name: string, field: string, values: Record<string, string> | undefined): void {
	if (Object.values(values ?? {}).some(isConfigReference)) {
		throw new Error(`MCP server "${name}" ${field} uses a reference; use pi's MCP tools`);
	}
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
