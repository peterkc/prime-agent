import { get } from "node:http";
import { type AddressInfo, Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loginAnthropic, refreshAnthropicToken } from "../src/utils/oauth/anthropic.js";
import { loginGitHubCopilot } from "../src/utils/oauth/github-copilot.js";
import { refreshOpenAICodexToken } from "../src/utils/oauth/openai-codex.js";

function jsonResponse(body: unknown, status: number = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
		},
	});
}

function getUrl(input: unknown): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.toString();
	}
	if (input instanceof Request) {
		return input.url;
	}
	throw new Error(`Unsupported fetch input: ${String(input)}`);
}

describe("GitHub Copilot OAuth device flow", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it.each(["file:///tmp/payload.app", "search-ms:query=x", "ms-msdt:/id", "not a URL"])(
		"pi 89c921d8b rejects untrusted verification URI %j before auth or polling",
		async (verificationUri) => {
			const fetchMock = vi.fn(async () =>
				jsonResponse({
					device_code: "device-code",
					user_code: "ABCD-EFGH",
					verification_uri: verificationUri,
					interval: 5,
					expires_in: 900,
				}),
			);
			vi.stubGlobal("fetch", fetchMock);
			const onAuth = vi.fn(() => {
				throw new Error("untrusted URI reached onAuth");
			});
			await expect(loginGitHubCopilot({ onAuth, onPrompt: async () => "" })).rejects.toThrow(
				"Untrusted verification_uri in device code response",
			);
			expect(onAuth).not.toHaveBeenCalled();
			expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://github.com/login/device/code", expect.any(Object));
		},
	);

	it.each([
		["HTTPS://GITHUB.COM:443/login/device", "https://github.com/login/device", ""],
		["HTTP://EXAMPLE.COM:80/device", "http://example.com/device", "company.ghe.com"],
	])(
		"pi 89c921d8b normalizes web verification URI %j and continues polling",
		async (verificationUri, normalized, domain) => {
			vi.useFakeTimers();
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({
						device_code: "device-code",
						user_code: "ABCD-EFGH",
						verification_uri: verificationUri,
						interval: 5,
						expires_in: 900,
					}),
				)
				.mockResolvedValueOnce(jsonResponse({ error: "access_denied" }));
			vi.stubGlobal("fetch", fetchMock);
			const onAuth = vi.fn();
			const login = loginGitHubCopilot({ onAuth, onPrompt: async () => domain });
			const rejection = expect(login).rejects.toThrow("Device flow failed: access_denied");
			await vi.advanceTimersByTimeAsync(6000);
			await rejection;
			expect(onAuth).toHaveBeenCalledExactlyOnceWith(normalized, "Enter code: ABCD-EFGH");
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(fetchMock).toHaveBeenLastCalledWith(
				`https://${domain || "github.com"}/login/oauth/access_token`,
				expect.any(Object),
			);
		},
	);

	it("waits before the first poll and increases the safety margin after slow_down", async () => {
		vi.useFakeTimers();
		const startTime = new Date("2026-03-09T00:00:00Z");
		vi.setSystemTime(startTime);

		const accessTokenPollTimes: number[] = [];
		const accessTokenResponses = [
			jsonResponse({ error: "authorization_pending", error_description: "pending" }),
			jsonResponse({ error: "slow_down", error_description: "slow down", interval: 10 }),
			jsonResponse({ access_token: "ghu_refresh_token" }),
		];

		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			const url = getUrl(input);

			if (url.endsWith("/login/device/code")) {
				expect(init?.method).toBe("POST");
				expect(init?.headers).toMatchObject({
					Accept: "application/json",
					"Content-Type": "application/x-www-form-urlencoded",
				});
				expect(String(init?.body)).toContain("client_id=");
				expect(String(init?.body)).toContain("scope=read%3Auser");
				return jsonResponse({
					device_code: "device-code",
					user_code: "ABCD-EFGH",
					verification_uri: "https://github.com/login/device",
					interval: 5,
					expires_in: 900,
				});
			}

			if (url.endsWith("/login/oauth/access_token")) {
				accessTokenPollTimes.push(Date.now());
				expect(init?.method).toBe("POST");
				expect(init?.headers).toMatchObject({
					Accept: "application/json",
					"Content-Type": "application/x-www-form-urlencoded",
				});
				expect(String(init?.body)).toContain("client_id=");
				expect(String(init?.body)).toContain("device_code=device-code");
				expect(String(init?.body)).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code");
				const response = accessTokenResponses.shift();
				if (!response) {
					throw new Error("Unexpected extra access token poll");
				}
				return response;
			}

			if (url.includes("/copilot_internal/v2/token")) {
				return jsonResponse({
					token: "tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com;",
					expires_at: 9999999999,
				});
			}

			if (url.includes("/models/") && url.endsWith("/policy")) {
				return new Response("", { status: 200 });
			}

			throw new Error(`Unexpected fetch URL: ${url}`);
		});

		vi.stubGlobal("fetch", fetchMock);

		const loginPromise = loginGitHubCopilot({
			onAuth: () => {},
			onPrompt: async () => "",
			onProgress: () => {},
		});

		await vi.advanceTimersByTimeAsync(0);
		expect(accessTokenPollTimes).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(5999);
		expect(accessTokenPollTimes).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(1);
		expect(accessTokenPollTimes).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(5999);
		expect(accessTokenPollTimes).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(1);
		expect(accessTokenPollTimes).toHaveLength(2);

		await vi.advanceTimersByTimeAsync(13999);
		expect(accessTokenPollTimes).toHaveLength(2);

		await vi.advanceTimersByTimeAsync(1);
		await loginPromise;

		expect(accessTokenPollTimes).toEqual([
			startTime.getTime() + 6000,
			startTime.getTime() + 12000,
			startTime.getTime() + 26000,
		]);
	});

	it("uses the remaining lifetime for a final poll before timing out after repeated slow_down responses", async () => {
		vi.useFakeTimers();
		const startTime = new Date("2026-03-09T00:00:00Z");
		vi.setSystemTime(startTime);

		const accessTokenPollTimes: number[] = [];
		const accessTokenResponses = [
			jsonResponse({ error: "slow_down", error_description: "slow down", interval: 10 }),
			jsonResponse({ error: "slow_down", error_description: "still too fast", interval: 15 }),
			jsonResponse({ error: "authorization_pending", error_description: "pending" }),
		];

		const fetchMock = vi.fn(async (input: unknown): Promise<Response> => {
			const url = getUrl(input);

			if (url.endsWith("/login/device/code")) {
				return jsonResponse({
					device_code: "device-code",
					user_code: "ABCD-EFGH",
					verification_uri: "https://github.com/login/device",
					interval: 5,
					expires_in: 25,
				});
			}

			if (url.endsWith("/login/oauth/access_token")) {
				accessTokenPollTimes.push(Date.now());
				const response = accessTokenResponses.shift();
				if (!response) {
					throw new Error("Unexpected extra access token poll");
				}
				return response;
			}

			throw new Error(`Unexpected fetch URL: ${url}`);
		});

		vi.stubGlobal("fetch", fetchMock);

		const loginPromise = loginGitHubCopilot({
			onAuth: () => {},
			onPrompt: async () => "",
		});
		const rejection = expect(loginPromise).rejects.toThrow(
			/Device flow timed out after one or more slow_down responses/,
		);

		await vi.advanceTimersByTimeAsync(6000);
		expect(accessTokenPollTimes).toEqual([startTime.getTime() + 6000]);

		await vi.advanceTimersByTimeAsync(14000);
		expect(accessTokenPollTimes).toEqual([startTime.getTime() + 6000, startTime.getTime() + 20000]);

		await vi.advanceTimersByTimeAsync(4999);
		expect(accessTokenPollTimes).toEqual([startTime.getTime() + 6000, startTime.getTime() + 20000]);

		await vi.advanceTimersByTimeAsync(1);
		await rejection;

		expect(accessTokenPollTimes).toEqual([
			startTime.getTime() + 6000,
			startTime.getTime() + 20000,
			startTime.getTime() + 25000,
		]);
	});
});

function getJsonBody(init?: RequestInit): Record<string, string> {
	if (typeof init?.body !== "string") {
		throw new Error(`Expected string request body, got ${typeof init?.body}`);
	}
	return JSON.parse(init.body) as Record<string, string>;
}

/** Fails the callback server bind without touching the real port. */
function failListen(code: string): void {
	vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server) {
		queueMicrotask(() => this.emit("error", Object.assign(new Error(`listen ${code}`), { code })));
		return this;
	});
}

/** Another process can hold the registered port 53692, so the callback server binds a free port instead. */
function bindFreePort() {
	type Listen = (port: number, host: string, onListening: () => void) => Server;
	const listen = Server.prototype.listen as Listen;
	const servers: Server[] = [];
	const listenSpy = vi.spyOn(Server.prototype as { listen: Listen }, "listen").mockImplementation(function (
		this: Server,
		_port,
		host,
		onListening,
	) {
		servers.push(this);
		return listen.call(this, 0, host, onListening);
	});
	return { listenSpy, servers };
}

/** Runs a login where the user pastes a redirect URL built from the shown authorization URL. */
async function loginByPaste(paste: (shownState: string) => Promise<string> | string) {
	let authUrl = "";
	let instructions = "";
	const requests: Record<string, string>[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			expect(getUrl(input)).toBe("https://platform.claude.com/v1/oauth/token");
			requests.push(getJsonBody(init));
			return jsonResponse({ access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 });
		}),
	);
	const login = loginAnthropic({
		onAuth: (info) => {
			authUrl = info.url;
			instructions = info.instructions ?? "";
		},
		onPrompt: async () => "",
		onManualCodeInput: async () => paste(new URL(authUrl).searchParams.get("state") ?? ""),
	});
	const credentials = await login.catch((error: Error) => error);
	return { credentials, requests, authUrl, instructions };
}

function redirectWith(state: string): string {
	return `http://localhost:53692/callback?code=manual-code&state=${state}`;
}

describe.sequential("Anthropic OAuth", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("keeps the localhost redirect_uri for manual callback login", async () => {
		const { listenSpy } = bindFreePort();
		let authUrl = "";
		const requests: Record<string, string>[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
				expect(getUrl(input)).toBe("https://platform.claude.com/v1/oauth/token");
				expect(init?.method).toBe("POST");
				requests.push(getJsonBody(init));
				return jsonResponse({ access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 });
			}),
		);

		const credentials = await loginAnthropic({
			onAuth: (info) => {
				authUrl = info.url;
			},
			onPrompt: async () => "",
			onManualCodeInput: async () => {
				const url = new URL(authUrl);
				const state = url.searchParams.get("state");
				const redirectUri = url.searchParams.get("redirect_uri");
				if (!state || !redirectUri) throw new Error("Missing OAuth state or redirect_uri in auth URL");
				return `${redirectUri}?code=manual-code&state=${state}`;
			},
		});

		expect(listenSpy).toHaveBeenCalledExactlyOnceWith(53692, expect.any(String), expect.any(Function));
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			grant_type: "authorization_code",
			code: "manual-code",
			redirect_uri: "http://localhost:53692/callback",
		});
		expect(requests[0].state).toBe(new URL(authUrl).searchParams.get("state"));
		expect(authUrl).not.toContain(requests[0].code_verifier);
		expect(credentials.access).toBe("access-token");
		expect(credentials.refresh).toBe("refresh-token");
	});

	it("completes a login from the browser redirect without exposing the verifier (#460)", async () => {
		const { servers } = bindFreePort();
		const visit = (state: string) =>
			new Promise<number | undefined>((resolve, reject) => {
				const { address, port } = servers[0].address() as AddressInfo;
				get({ host: address, port, path: `/callback?code=browser-code&state=${state}` }, (response) => {
					response.resume().once("end", () => resolve(response.statusCode));
				}).once("error", reject);
			});
		const pages: Promise<number | undefined>[] = [];

		const { credentials, requests, authUrl } = await loginByPaste(async (shownState) => {
			pages.push(visit("other-state"));
			await pages[0];
			pages.push(visit(shownState));
			await pages[1];
			return "";
		});

		expect(await Promise.all(pages)).toEqual([400, 200]);
		expect(credentials).toMatchObject({ access: "access-token" });
		expect(requests).toMatchObject([{ code: "browser-code", state: new URL(authUrl).searchParams.get("state") }]);
		expect(authUrl).not.toContain(requests[0].code_verifier);
	});

	it("completes a pasted login when the port is taken, without exposing the verifier (#404)", async () => {
		failListen("EADDRINUSE");

		const { credentials, requests, authUrl, instructions } = await loginByPaste(redirectWith);

		expect(credentials).toMatchObject({ access: "access-token" });
		expect(requests).toHaveLength(1);
		const shown = new URL(authUrl).searchParams;
		expect(shown.get("redirect_uri")).toBe("http://localhost:53692/callback");
		expect(requests[0].state).toBe(shown.get("state"));
		expect(requests[0].state).not.toBe(requests[0].code_verifier);
		expect(`${authUrl} ${instructions}`).not.toContain(requests[0].code_verifier);
		expect(instructions).toContain("paste");
	});

	it("refuses a pasted URL with the wrong state when the port is taken (#404)", async () => {
		failListen("EADDRINUSE");

		const { credentials, requests } = await loginByPaste(() => redirectWith("other-state"));

		expect(credentials).toEqual(new Error("OAuth state mismatch"));
		expect(requests).toHaveLength(0);
	});

	it("ends the login when manual input is cancelled and the port is taken (#404)", async () => {
		failListen("EADDRINUSE");

		const { credentials, requests } = await loginByPaste(() => Promise.reject(new Error("Login cancelled")));

		expect(credentials).toEqual(new Error("Login cancelled"));
		expect(requests).toHaveLength(0);
	});

	it.each([
		{ code: "EADDRINUSE", manual: false, message: /port 53692.*another process/ },
		{ code: "EACCES", manual: true, message: /listen EACCES/ },
	])("fails before showing a URL on $code with manual input $manual (#404)", async ({ code, manual, message }) => {
		failListen(code);
		const onAuth = vi.fn();

		await expect(
			loginAnthropic({
				onAuth,
				onPrompt: async () => "",
				onManualCodeInput: manual ? async () => "" : undefined,
			}),
		).rejects.toThrow(message);
		expect(onAuth).not.toHaveBeenCalled();
	});

	it("omits scope from refresh token requests", async () => {
		const requests: Record<string, string>[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
				expect(getUrl(input)).toBe("https://platform.claude.com/v1/oauth/token");
				requests.push(getJsonBody(init));
				return jsonResponse({
					access_token: "new-access-token",
					refresh_token: "new-refresh-token",
					expires_in: 3600,
				});
			}),
		);

		const credentials = await refreshAnthropicToken("refresh-token");

		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-token" });
		expect(requests[0].client_id).toBeTruthy();
		expect(requests[0]).not.toHaveProperty("scope");
		expect(credentials.access).toBe("new-access-token");
		expect(credentials.refresh).toBe("new-refresh-token");
	});
});

describe("OpenAI Codex OAuth", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("does not write token refresh failures to stderr", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async (): Promise<Response> =>
					jsonResponse(
						{
							error: {
								message: "Could not validate your token. Please try signing in again.",
								type: "invalid_request_error",
							},
						},
						401,
					),
			),
		);

		await expect(refreshOpenAICodexToken("invalid-refresh-token")).rejects.toThrow(
			/OpenAI Codex token refresh failed \(401\).*Could not validate your token/,
		);
		expect(consoleError).not.toHaveBeenCalled();
	});
});
