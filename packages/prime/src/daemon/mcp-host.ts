import {
	createMcpAuthProvider,
	type ExtensionContext,
	loadMcpConfig,
	McpOAuthCredentialStore,
	type McpServerConfig,
	type McpServerEntry,
	mcpNamespace,
	type RegisteredMcpServer,
	resolveMcpOAuthClientSecret,
	resolveMcpServerConfigValues,
} from "@earendil-works/pi-coding-agent";
import type { HostRequestHandlers } from "../kernel/shared.ts";

export function mcpHostHandlers(
	ctx: ExtensionContext,
	agentDir: string,
	getRegisteredServers?: () => readonly RegisteredMcpServer[],
): HostRequestHandlers {
	function findServerEntry(request: string, name: unknown): McpServerEntry {
		if (typeof name !== "string" || !name.trim()) throw new Error(`${request} requires a server`);
		const { servers } = loadMcpConfig({ agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
		let entry = servers.find((server) => server.name === name);
		if (!entry) {
			const registered = getRegisteredServers?.().find((server) => server.name === name);
			if (registered && !servers.some((server) => mcpNamespace(server.name) === mcpNamespace(registered.name))) {
				entry = {
					name: registered.name,
					config: registered.config,
					source: registered.extensionPath,
					scope: "extension",
				};
			}
		}
		if (!entry) throw new Error(`MCP server "${name}" is not configured`);
		if (entry.config.enabled === false) throw new Error(`MCP server "${name}" is disabled`);
		return entry;
	}

	function resolveServer(request: string, name: unknown) {
		const entry = findServerEntry(request, name);
		return { entry, name: entry.name, config: resolveMcpServerConfigValues(entry) };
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
			const { entry, name, config } = resolveServer("mcp.refresh", server);
			if (!usesOAuth(config)) throw new Error(`MCP server "${name}" does not use OAuth`);
			const { url, oauth } = config;
			if (expectedUrl !== url) throw new Error(`MCP server "${name}" changed endpoint`);
			if (typeof staleAccessToken !== "string" || !staleAccessToken) {
				throw new Error("mcp.refresh requires the access token observed by the caller");
			}
			const clientSecret = resolveMcpOAuthClientSecret(entry);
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
