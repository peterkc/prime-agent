import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, fauxAssistantMessage, type Model, registerFauxProvider, setLogSink } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import * as daemonLaunch from "../src/cli/daemon-launch.js";
import * as daemonStopConfirm from "../src/cli/daemon-stop-confirm.js";
import { mergeAgentSessionRuntimeConfig } from "../src/core/agent-session-config.js";
import { type AgentSessionRuntime, createAgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { hasResolvedModel } from "../src/core/auth-guidance.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { restoreStdout } from "../src/core/output-guard.js";
import { PRIME_INFERENCE_BASE_URL } from "../src/core/prime-inference-models.js";
import type { CreateAgentSessionOptions } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import {
	createDefaultRuntimeFactory,
	type DaemonClientStartupDecision,
	type DaemonInteractiveSessionManagerDecision,
	daemonServerDefaultSessionConfig,
	findActiveDaemonSessionSummaryForSessionFile,
	isClientOwnedDaemonSession,
	main,
	parseAgentsViewCommand,
	resolveActiveSessionLookupFailure,
	resolveRuntimeSessionOptions,
	shouldEnsureDaemonBeforeActiveSessionLookup,
	shouldEnsureInteractiveDaemonForStartup,
	shouldOpenAgentsViewForDaemonInteractive,
	shouldRejectNonInteractiveAttach,
	shouldRejectNonInteractiveBareResume,
	shouldUseDaemonClient,
	shouldUseDaemonClientRuntime,
	shouldUseEphemeralSessionManagerForDaemonInteractive,
} from "../src/main.js";
import { DaemonSessionRecoveringError } from "../src/modes/daemon/daemon-errors.js";
import type { SessionSummary } from "../src/modes/index.js";
import * as modes from "../src/modes/index.js";
import { stopThemeWatcher } from "../src/modes/interactive/theme/theme.js";

vi.mock("node:fs", { spy: true });
vi.mock("../src/modes/index.js", { spy: true });

describe("interactive startup routing", () => {
	test.each([
		["acp", false, false],
		["acp", true, true],
		["rpc", false, true],
		["print", false, true],
	] as const)("classifies %s noSession=%s ownership", (appMode, noSession, expected) => {
		expect(isClientOwnedDaemonSession(appMode, noSession)).toBe(expected);
	});

	test.each([
		["interactive client", { appMode: "interactive", startupBenchmark: false }, true],
		["print client", { appMode: "print", startupBenchmark: false }, true],
		["json client", { appMode: "json", startupBenchmark: false }, true],
		["rpc client", { appMode: "rpc", startupBenchmark: false }, true],
		["--no-session", { appMode: "interactive", startupBenchmark: false, noSession: true }, true],
		["daemon process", { appMode: "daemon", startupBenchmark: false }, false],
		["startup benchmark", { appMode: "interactive", startupBenchmark: true }, false],
		["help", { appMode: "interactive", startupBenchmark: false, help: true }, false],
		["model listing", { appMode: "interactive", startupBenchmark: false, listModels: true }, false],
	] satisfies Array<[string, DaemonClientStartupDecision, boolean]>)(
		"routes %s to the daemon client runtime: %s",
		(_label, decision, expected) => {
			expect(shouldUseDaemonClient(decision)).toBe(expected);
		},
	);

	test("keeps process-local extension factories and rollback workers in process", () => {
		expect(
			shouldUseDaemonClientRuntime({
				appMode: "print",
				startupBenchmark: false,
				hasProcessLocalExtensionFactories: true,
			}),
		).toBe(false);
		expect(
			shouldUseDaemonClientRuntime({
				appMode: "rpc",
				startupBenchmark: false,
				ownedSessionWorker: true,
			}),
		).toBe(false);
	});

	test("rejects interactive-only selectors before non-interactive startup", () => {
		expect(shouldRejectNonInteractiveAttach("worker", "print")).toBe(true);
		expect(shouldRejectNonInteractiveAttach("worker", "interactive")).toBe(false);
		expect(shouldRejectNonInteractiveAttach(undefined, "print")).toBe(false);
		expect(shouldRejectNonInteractiveBareResume(true, "print")).toBe(true);
		expect(shouldRejectNonInteractiveBareResume(true, "rpc")).toBe(true);
		expect(shouldRejectNonInteractiveBareResume("session-id", "print")).toBe(false);
		expect(shouldRejectNonInteractiveBareResume(true, "interactive")).toBe(false);
	});

	test("does not start the daemon for attach", () => {
		expect(shouldEnsureInteractiveDaemonForStartup(true, undefined)).toBe(true);
		expect(shouldEnsureInteractiveDaemonForStartup(true, "worker")).toBe(false);
		expect(shouldEnsureInteractiveDaemonForStartup(false, undefined)).toBe(false);
	});
});

// test-policy: allow conditional-or-disabled-test -- Windows uses named pipes, not the Unix fallback directory.
describe.skipIf(process.platform === "win32")("#175 daemon socket resolution during main startup", () => {
	test.each(["SDK extension factory", "default client", "explicit client"] as const)("%s", async (kind) => {
		const directory = mkdtempSync("/tmp/pa175-main-");
		const cwd = process.cwd();
		const originalExitCode = process.exitCode;
		const longRoot = join(directory, "é".repeat(60));
		const key = createHash("sha256").update(longRoot).digest("hex").slice(0, 12);
		const fallbackDir = join("/tmp", `prime-agent-${process.getuid?.()}-${key}`);
		const explicitSocket = join(directory, "custom.sock");
		const stopClient = new Error("stop before connecting to daemon");
		try {
			mkdirSync(longRoot);
			vi.stubEnv("TMPDIR", longRoot);
			vi.stubEnv("PI_OFFLINE", "1");
			vi.stubEnv("PI_SKIP_VERSION_CHECK", "1");
			process.chdir(directory);
			process.exitCode = undefined;
			const ensure = vi.spyOn(daemonLaunch, "ensureInteractiveDaemonRunning").mockRejectedValue(stopClient);
			vi.spyOn(process, "exit").mockImplementation((code) => {
				throw new Error(`unexpected exit ${code}`);
			});
			if (kind !== "default client") {
				const realFs = await vi.importActual<typeof fs>("node:fs");
				vi.spyOn(fs, "mkdirSync").mockImplementation((path, options) => {
					if (path === fallbackDir) throw Object.assign(new Error("read-only fallback parent"), { code: "EROFS" });
					return realFs.mkdirSync(path, options);
				});
			}
			if (kind === "SDK extension factory") {
				vi.stubEnv("PI_STDIN_TIMEOUT_MS", "0");
				const faux = registerFauxProvider();
				const model = faux.getModel();
				try {
					faux.setResponses([fauxAssistantMessage("local response")]);
					await expect(
						main(["--no-session", "--no-tools", "--print", "--model", `${model.provider}/${model.id}`, "hello"], {
							extensionFactories: [
								(pi) =>
									pi.registerProvider(model.provider, {
										baseUrl: model.baseUrl,
										apiKey: "faux-key",
										api: faux.api,
										models: [model],
									}),
							],
						}),
					).resolves.toBeUndefined();
					expect(faux.state.callCount).toBe(1);
					expect(process.exitCode).toBeUndefined();
					expect(ensure).not.toHaveBeenCalled();
				} finally {
					faux.unregister();
				}
			} else {
				const args = ["--no-session", "--mode", "rpc"];
				if (kind === "explicit client") args.push("--daemon-socket", explicitSocket);
				await expect(main(args)).rejects.toBe(stopClient);
				expect(ensure).toHaveBeenCalledExactlyOnceWith(
					kind === "explicit client" ? explicitSocket : join(fallbackDir, "daemon.sock"),
				);
			}
			expect(existsSync(fallbackDir)).toBe(false);
		} finally {
			stopThemeWatcher();
			restoreStdout();
			setLogSink(undefined);
			vi.mocked(fs.mkdirSync).mockReset();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			process.chdir(cwd);
			process.exitCode = originalExitCode;
			rmSync(fallbackDir, { recursive: true, force: true });
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

test.each([
	["finds unlisted work", { reachable: true }, false, true, 1, "may have active sessions"],
	["finds unlisted work and the user agrees", { reachable: true }, true, true, 2, "incompatible"],
	[
		"finds unlisted work, the user agrees and the daemon does not stop (#686)",
		{ reachable: true },
		true,
		false,
		1,
		/Could not stop.*--socket.*every background service.*interrupts any active work.*shutdown --force\n/s,
	],
	["cannot connect", { reachable: false }, false, true, 2, "incompatible"],
	["finds the daemon idle", { reachable: true, activeSessions: [] }, false, true, 2, "incompatible"],
] as const)(
	"peterkc/prime-agent#476: startup stops a stale daemon itself only with consent: its second check %s",
	async (_name, probe, agrees, stops, launches, message) => {
		const directory = mkdtempSync(join(tmpdir(), "pa476-main-"));
		const cwd = process.cwd();
		const isTTY = process.stdin.isTTY;
		const socket = join(directory, "d.sock");
		try {
			vi.stubEnv("PI_OFFLINE", "1");
			vi.stubEnv("PI_SKIP_VERSION_CHECK", "1");
			process.chdir(directory);
			process.stdin.isTTY = false;
			const ensure = vi
				.spyOn(daemonLaunch, "ensureInteractiveDaemonRunning")
				.mockRejectedValue(new daemonLaunch.StaleDaemonError(socket));
			// The plain list shows no work. Only the extra check can find it.
			vi.spyOn(daemonLaunch, "probeRunningDaemonSessions").mockImplementation(async (_socket, options) =>
				options?.checkUnlistedWork
					? (probe as daemonLaunch.RunningDaemonProbe)
					: { reachable: true, activeSessions: [] },
			);
			if (agrees) vi.spyOn(daemonStopConfirm, "confirmDaemonSessionLoss").mockResolvedValue(true);
			const shutdown = vi.spyOn(daemonLaunch, "shutdownDaemonAndWait").mockResolvedValue(stops);
			const report = vi.spyOn(console, "error").mockImplementation(() => {});
			vi.spyOn(process, "exit").mockImplementation((code) => {
				throw new Error(`exit ${code}`);
			});

			await expect(main(["--no-session", "--mode", "rpc", "--daemon-socket", socket])).rejects.toThrow("exit 1");
			expect(shutdown).toHaveBeenCalledTimes(agrees ? 1 : 0);
			expect(ensure).toHaveBeenCalledTimes(launches);
			const output = report.mock.calls.flat().join("\n");
			expect(output).toMatch(message);
			expect(output).toContain(`shutdown --socket ${socket}\n`);
			expect(output.includes("shutdown --force")).toBe(!stops);
			expect(output).toContain("does not ask first and interrupts any active work");
		} finally {
			stopThemeWatcher();
			restoreStdout();
			setLogSink(undefined);
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			process.stdin.isTTY = isTTY;
			process.chdir(cwd);
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

describe("daemon-backed interactive session manager routing", () => {
	test.each([
		["default daemon-backed startup", { useDaemonInteractive: true, needsOnboarding: false }, false],
		[
			"an explicit agents view request",
			{ useDaemonInteractive: true, needsOnboarding: false, explicitAgentsView: true },
			true,
		],
		["bare --resume", { useDaemonInteractive: true, needsOnboarding: false, resume: true }, true],
		["bare --resume during onboarding", { useDaemonInteractive: true, needsOnboarding: true, resume: true }, true],
		[
			"the non-daemon interactive path",
			{ useDaemonInteractive: false, needsOnboarding: false, explicitAgentsView: true },
			false,
		],
		["pending onboarding", { useDaemonInteractive: true, needsOnboarding: true, explicitAgentsView: true }, false],
		[
			"a resume selector",
			{ useDaemonInteractive: true, needsOnboarding: false, explicitAgentsView: true, resume: "active-1" },
			false,
		],
		[
			"continue recent",
			{ useDaemonInteractive: true, needsOnboarding: false, explicitAgentsView: true, continue: true },
			false,
		],
		[
			"fork",
			{ useDaemonInteractive: true, needsOnboarding: false, explicitAgentsView: true, fork: "source-session-id" },
			false,
		],
	] satisfies Array<[string, Parameters<typeof shouldOpenAgentsViewForDaemonInteractive>[0], boolean]>)(
		"opens the agents view for %s: %s",
		(_label, decision, expected) => {
			expect(shouldOpenAgentsViewForDaemonInteractive(decision)).toBe(expected);
		},
	);

	test("ensures daemon is available before probing non-path session selectors", () => {
		expect(
			shouldEnsureDaemonBeforeActiveSessionLookup({
				useDaemonInteractive: true,
				resumeSelector: "active-1",
			}),
		).toBe(true);
		expect(
			shouldEnsureDaemonBeforeActiveSessionLookup({
				useDaemonInteractive: true,
				resumeSelector: "/tmp/session.jsonl",
			}),
		).toBe(false);
		expect(
			shouldEnsureDaemonBeforeActiveSessionLookup({
				useDaemonInteractive: true,
				resumeSelector: "/tmp/session.jsonl",
				explicitAttach: true,
			}),
		).toBe(true);
		expect(
			shouldEnsureDaemonBeforeActiveSessionLookup({
				useDaemonInteractive: false,
				resumeSelector: "active-1",
			}),
		).toBe(false);
	});

	test.each([
		["a fresh daemon-owned session", {}, true],
		["bare --resume", { resume: true }, true],
		["an active daemon attach", { hasActiveDaemonSession: true }, false],
		["an explicit saved session", { resume: "saved-session-id" }, false],
		["continue recent", { continue: true }, false],
		["fork", { fork: "source-session-id" }, false],
	] satisfies Array<[string, DaemonInteractiveSessionManagerDecision, boolean]>)(
		"uses an ephemeral local session manager for %s: %s",
		(_label, decision, expected) => {
			expect(shouldUseEphemeralSessionManagerForDaemonInteractive(decision)).toBe(expected);
		},
	);

	test("finds an active daemon session by resolved session file", () => {
		const inactiveSummary = makeSessionSummary({
			id: "saved-1",
			activeSessionId: undefined,
			sessionFile: "/tmp/project/session.jsonl",
		});
		const activeSummary = makeSessionSummary({
			id: "active-1",
			activeSessionId: "active-1",
			sessionFile: "/tmp/project/session.jsonl",
		});

		expect(
			findActiveDaemonSessionSummaryForSessionFile(
				[inactiveSummary, activeSummary],
				"/tmp/project/../project/session.jsonl",
			),
		).toBe(activeSummary);
	});

	test("finds an active daemon session through a symlinked resume path", () => {
		const directory = mkdtempSync(join(tmpdir(), "prime-agent-resume-"));
		try {
			const sessionFile = join(directory, "session.jsonl");
			const symlink = join(directory, "session-link.jsonl");
			writeFileSync(sessionFile, "");
			symlinkSync(sessionFile, symlink);
			const activeSummary = makeSessionSummary({
				id: "active-1",
				activeSessionId: "active-1",
				sessionFile,
			});

			expect(findActiveDaemonSessionSummaryForSessionFile([activeSummary], symlink)).toBe(activeSummary);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

describe("agents view command parsing", () => {
	test.each([
		{ args: ["agents"], explicitAgentsView: true, rest: [] as string[] },
		{ args: ["manage", "--verbose"], explicitAgentsView: false, rest: ["manage", "--verbose"] },
		{ args: ["fix the agents view"], explicitAgentsView: false, rest: ["fix the agents view"] },
		{ args: ["--verbose", "agents"], explicitAgentsView: false, rest: ["--verbose", "agents"] },
	])("parses $args", ({ args, explicitAgentsView, rest }) => {
		expect(parseAgentsViewCommand(args)).toEqual({ explicitAgentsView, args: rest });
	});
});

describe("startup model discovery", () => {
	const baseUrl = "https://discovery.invalid/v1";
	const provider = "discovery-test";
	const metadata = {
		context_window: 310_000,
		max_output_tokens: 33_000,
		supported_reasoning_levels: [{ effort: "high" }],
	};
	const discoveredModel = {
		provider,
		contextWindow: 310_000,
		maxTokens: 33_000,
		thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
	};

	function setup(fixture: {
		discovery?: boolean;
		catalog?: unknown;
		apiKey?: string;
		otherProvider?: boolean;
		otherModel?: Model<Api>;
		noStaticModel?: boolean;
	}) {
		const directory = mkdtempSync(join(tmpdir(), "prime-agent-startup-model-"));
		const cwd = process.cwd();
		const originalExitCode = process.exitCode;
		const faux = registerFauxProvider({ provider });
		let catalog = fixture.catalog;
		const discoveryRequests = vi.fn<(url: string, authorization: string | null) => void>();
		return {
			discoveryRequests,
			directory,
			faux,
			setCatalog(nextCatalog: unknown) {
				catalog = nextCatalog;
			},
			start() {
				vi.stubEnv("PRIME_AGENT_CODING_AGENT_DIR", directory);
				vi.stubEnv("PI_OFFLINE", "0");
				vi.stubEnv("PI_SKIP_VERSION_CHECK", "1");
				vi.stubEnv("PI_STDIN_TIMEOUT_MS", "0");
				vi.stubEnv("PRIME_TEST_CONFIGURED_KEY", fixture.apiKey ? "" : "test-key");
				process.chdir(directory);
				process.exitCode = undefined;
				vi.spyOn(process, "exit").mockImplementation((code) => {
					throw new Error(`exit ${code}`);
				});
				vi.stubGlobal(
					"fetch",
					vi.fn(async (url: string, init?: RequestInit) => {
						const authorization = new Headers(init?.headers).get("Authorization");
						if (url === `${baseUrl}/models` || url === "https://other.invalid/v1/models") {
							discoveryRequests(url, authorization);
						}
						if (url !== `${baseUrl}/models`) return new Response(null, { status: 404 });
						if (catalog === undefined) return new Response(null, { status: 503 });
						return authorization === `Bearer ${fixture.apiKey ?? "test-key"}`
							? Response.json(catalog)
							: new Response(null, { status: 401 });
					}),
				);
				writeFileSync(
					join(directory, "models.json"),
					JSON.stringify({
						providers: {
							...(fixture.otherProvider && {
								other: { baseUrl: "https://other.invalid/v1", api: "openai-completions", discover: {} },
							}),
							...(fixture.otherModel && {
								[fixture.otherModel.provider]: {
									api: fixture.otherModel.api,
									baseUrl: fixture.otherModel.baseUrl,
									apiKey: "configured-other-key",
									models: [{ id: fixture.otherModel.id }],
								},
							}),
							[provider]: {
								api: faux.api,
								baseUrl,
								apiKey: "PRIME_TEST_CONFIGURED_KEY",
								...(fixture.discovery === false ? {} : { discover: {} }),
								models: fixture.noStaticModel
									? []
									: [{ id: "static-latest", contextWindow: 100_000, maxTokens: 10_000 }],
							},
						},
					}),
				);
			},
			cleanup() {
				faux.unregister();
				stopThemeWatcher();
				restoreStdout();
				setLogSink(undefined);
				vi.restoreAllMocks();
				vi.unstubAllGlobals();
				vi.unstubAllEnvs();
				process.chdir(cwd);
				process.exitCode = originalExitCode;
				rmSync(directory, { recursive: true, force: true });
			},
		};
	}

	function print(model: string, ...args: string[]) {
		return main(["--no-session", "--no-tools", "-p", "--model", `${provider}/${model}`, ...args, "hello"], {
			extensionFactories: [() => {}],
		});
	}

	test.each([
		["remote", true, false, true],
		["remote", true, false, false],
		["static-latest", true, false, true],
		["static-latest", false, false, false],
		["static-latest", true, true, false],
	] as const)("prints %s (discover=%s, offline=%s, named=%s)", async (id, discovery, offline, named) => {
		const fixture = setup({
			discovery,
			catalog: { data: [{ id, metadata }] },
			apiKey: named ? "first-use-key" : undefined,
			otherProvider: true,
		});
		try {
			fixture.start();
			if (offline) vi.stubEnv("PI_OFFLINE", "1");
			const request = vi.fn();
			fixture.faux.setResponses([
				(_context, options, _state, model) => {
					request(options?.apiKey, model);
					return fauxAssistantMessage("local response");
				},
			]);
			const discover = discovery && !offline;
			await print(id, "--api-key", "first-use-key", ...(named ? ["--provider", provider] : []));
			expect(request).toHaveBeenCalledExactlyOnceWith(
				"first-use-key",
				expect.objectContaining(
					id === "remote"
						? { id, ...discoveredModel }
						: { id, provider, contextWindow: 100_000, maxTokens: 10_000 },
				),
			);
			expect(fixture.discoveryRequests.mock.calls).toEqual(
				discover ? [[`${baseUrl}/models`, named ? "Bearer first-use-key" : "Bearer test-key"]] : [],
			);
		} finally {
			fixture.cleanup();
		}
	});

	test.each(["missing", "static-latest:wrong", ""])(
		"reports an invalid model %j before sending a prompt",
		async (id) => {
			const fixture = setup({ catalog: { data: [{ id: "remote" }] } });
			try {
				fixture.start();
				const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
				fixture.faux.setResponses([fauxAssistantMessage("unexpected response")]);
				await expect(print(id)).rejects.toThrow("exit 1");
				expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`Model "${provider}/${id}" not found`));
				expect(fixture.faux.state.callCount).toBe(0);
			} finally {
				fixture.cleanup();
			}
		},
	);

	test("rejects a static ID substring when discovery fails with HTTP 503", async () => {
		const fixture = setup({});
		try {
			fixture.start();
			const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			fixture.faux.setResponses([fauxAssistantMessage("unexpected response")]);
			await expect(print("static")).rejects.toThrow("exit 1");
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("model discovery failed (HTTP 503)"));
			expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`Model "${provider}/static" not found`));
			expect(fixture.faux.state.callCount).toBe(0);
		} finally {
			fixture.cleanup();
		}
	});

	test.each([
		{
			name: "non-discovery model typo with a saved model",
			discovery: false,
			args: ["--model", "gpt-5-typo"],
			errors: ['Error: Model "gpt-5-typo" not found'],
		},
		{
			name: "unknown provider with a saved model and a CLI key",
			discovery: false,
			args: ["--provider", "discovery-typo", "--model", "remote", "--api-key", "test-override"],
			errors: ['Error: Unknown provider "discovery-typo"', "Error: --api-key requires a model"],
		},
		{
			name: "stale discovery ID in a session with no saved model",
			discovery: true,
			args: ["--model", `${provider}/remote`],
			errors: [`Error: Model "${provider}/remote" not found`],
		},
	])("rejects a $name before printing", async ({ discovery, args, errors }) => {
		const fixture = setup({ discovery, catalog: { data: [{ id: "replacement" }] } });
		try {
			fixture.start();
			const dir = join(fixture.directory, "sessions");
			const target = SessionManager.create(process.cwd(), dir);
			if (!discovery) target.appendModelChange(provider, "static-latest");
			target.flushNow();
			writeFileSync(
				join(fixture.directory, "settings.json"),
				JSON.stringify({ defaultProvider: provider, defaultModel: "static-latest" }),
			);
			const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
			fixture.faux.setResponses([fauxAssistantMessage("unexpected response")]);
			await expect(
				main(["-p", "--continue", "--session-dir", dir, "--no-tools", ...args, "hello"], {
					extensionFactories: [() => {}],
				}),
			).rejects.toThrow("exit 1");
			expect(stderr.mock.calls.flat()).toEqual(
				expect.arrayContaining(errors.map((error) => expect.stringContaining(error))),
			);
			expect(fixture.faux.state.callCount).toBe(0);
		} finally {
			fixture.cleanup();
		}
	});

	test.each(["open", "continue"])("reopens a saved worker session by %s after a stale CLI lookup", async (mode) => {
		const fixture = setup({ catalog: { data: [{ id: "replacement" }] } });
		try {
			fixture.start();
			const dir = join(fixture.directory, "sessions");
			const target = SessionManager.create(fixture.directory, dir);
			target.appendModelChange(provider, "static-latest");
			target.flushNow();
			const created = await createDefaultRuntimeFactory({ noTools: true, noExtensions: true })({
				cwd: fixture.directory,
				agentDir: fixture.directory,
				sessionManager:
					mode === "open"
						? await SessionManager.openAsync(target.getSessionFile()!)
						: SessionManager.continueRecent(fixture.directory, dir),
				sessionConfig: { model: `${provider}/remote` },
			});
			try {
				expect(created.session.model).toMatchObject({ provider, id: "static-latest" });
				expect(created.diagnostics).toContainEqual({
					type: "warning",
					message: expect.stringContaining(`Model "${provider}/remote" not found`),
				});
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		} finally {
			fixture.cleanup();
		}
	});

	test.each([false, true])(
		"binds a raw OpenRouter ID to its resolved provider with discovery=%s",
		async (discover) => {
			const fixture = setup({});
			try {
				fixture.start();
				AuthStorage.create(join(fixture.directory, "auth.json")).set("openai", {
					type: "api_key",
					key: "stored-openai-key",
				});
				const model = "openai/gpt-4o:extended";
				writeFileSync(
					join(fixture.directory, "models.json"),
					JSON.stringify({
						providers: {
							...(discover && { openai: { baseUrl, api: "openai-completions", discover: {} } }),
							openrouter: {
								baseUrl: "https://openrouter.invalid/v1",
								api: "openai-completions",
								models: [{ id: model }],
							},
						},
					}),
				);
				const created = await createDefaultRuntimeFactory({ noTools: true, noExtensions: true })({
					cwd: fixture.directory,
					agentDir: fixture.directory,
					sessionManager: SessionManager.inMemory(fixture.directory),
					sessionConfig: { model, apiKey: "router-test-key" },
				});
				try {
					expect(created.session.model).toMatchObject({ provider: "openrouter", id: model });
					expect(await created.services.authStorage.getApiKey("openrouter")).toBe("router-test-key");
					expect(await created.services.authStorage.getApiKey("openai")).toBe("stored-openai-key");
					expect(fixture.discoveryRequests.mock.calls).toEqual(
						discover ? [[`${baseUrl}/models`, "Bearer stored-openai-key"]] : [],
					);
				} finally {
					await created.session.disposeAsync({ kernelSnapshot: false });
				}
			} finally {
				fixture.cleanup();
			}
		},
	);

	test.each([
		["new", false],
		["resume", false],
		["import", false],
		["fork", false],
		["resume", true],
		["import", true],
		["empty fork", false],
	] as const)("replaces a running session: %s, target has model=%s", async (operation, savedModel) => {
		const emptyFork = operation === "empty fork";
		const fixture = setup({
			catalog: { data: [{ id: "remote", metadata }] },
			apiKey: "inherited-key",
		});
		try {
			fixture.start();
			const sessionConfig = {
				provider,
				model: "remote",
				apiKey: "inherited-key",
				noTools: true,
				noExtensions: true,
			};
			const runtime = await createAgentSessionRuntime(createDefaultRuntimeFactory({}), {
				cwd: fixture.directory,
				agentDir: fixture.directory,
				sessionManager: SessionManager.inMemory(fixture.directory, join(fixture.directory, "sessions")),
				sessionConfig,
			});
			try {
				const original = runtime.session;
				expect(original.model?.id).toBe("remote");
				fixture.setCatalog(undefined);
				if (operation === "new") {
					await runtime.newSession();
				} else if (operation === "fork" || emptyFork) {
					original.sessionManager.resetLeaf();
					const id = original.sessionManager.appendMessage({ role: "user", content: "fork me", timestamp: 0 });
					await runtime.fork(id, { position: emptyFork ? "before" : "at" });
				} else {
					const target = SessionManager.create(fixture.directory, join(fixture.directory, "source"));
					if (savedModel) target.appendModelChange(provider, "static-latest");
					target.appendSessionInfo("Replacement target");
					if (operation === "resume") await runtime.switchSession(target.getSessionFile()!);
					else await runtime.importFromJsonl(target.getSessionFile()!);
				}
				expect(runtime.session).not.toBe(original);
				expect(runtime.session.model).toMatchObject(
					savedModel ? { provider, id: "static-latest" } : { id: "remote", ...discoveredModel },
				);
				if (emptyFork) {
					expect(runtime.diagnostics).toEqual([]);
				} else {
					expect(runtime.diagnostics).toContainEqual({
						type: "warning",
						message: expect.stringContaining(`Model "${provider}/remote" not found`),
					});
				}
				fixture.faux.setResponses([fauxAssistantMessage("replacement response")]);
				await runtime.session.prompt("hello after replacement");
				expect(fixture.faux.state.callCount).toBe(1);
			} finally {
				await runtime.dispose({ kernelSnapshot: false });
			}
		} finally {
			fixture.cleanup();
		}
	});

	test("replaces a model-less session after a stale CLI model lookup", async () => {
		const fixture = setup({ noStaticModel: true });
		try {
			fixture.start();
			const sessionManager = SessionManager.inMemory(fixture.directory);
			sessionManager.appendModelChange(provider, "retired");
			const runtime = await createAgentSessionRuntime(
				createDefaultRuntimeFactory({ noTools: true, noExtensions: true }),
				{
					cwd: fixture.directory,
					agentDir: fixture.directory,
					sessionManager,
					sessionConfig: { model: `${provider}/remote`, apiKey: "cli-key" },
				},
			);
			try {
				const original = runtime.session;
				expect(hasResolvedModel(original.model)).toBe(false);
				await runtime.newSession();
				expect(runtime.session).not.toBe(original);
				expect(hasResolvedModel(runtime.session.model)).toBe(false);
				expect(runtime.diagnostics).toContainEqual({
					type: "warning",
					message: expect.stringContaining(`Model "${provider}/remote" not found`),
				});
				expect(runtime.diagnostics.filter(({ type }) => type === "error")).toEqual([]);
				fixture.setCatalog({ data: [{ id: "remote", metadata }] });
				await runtime.newSession();
				expect(runtime.session.model).toMatchObject({ id: "remote", ...discoveredModel });
				// The model-less fallback refresh resets registered stream adapters.
				const recovered = registerFauxProvider({ provider, api: fixture.faux.api });
				try {
					recovered.setResponses([fauxAssistantMessage("recovered")]);
					await runtime.session.prompt("hello after model recovery");
					expect(runtime.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
				} finally {
					recovered.unregister();
				}
			} finally {
				await runtime.dispose({ kernelSnapshot: false });
			}
		} finally {
			fixture.cleanup();
		}
	});

	test.each([
		{ operation: "new after an empty fork", finalModelId: "remote" },
		{ operation: "resume", finalModelId: "static-latest" },
		{ operation: "import", finalModelId: "static-latest" },
	] as const)("scopes the implicit CLI key on stale $operation", async ({ operation, finalModelId }) => {
		const other = registerFauxProvider({ provider: "other" });
		const otherModel = other.getModel();
		const fixture = setup({ catalog: { data: [{ id: "remote", metadata }] }, otherModel });
		try {
			fixture.start();
			AuthStorage.create(join(fixture.directory, "auth.json")).set(otherModel.provider, {
				type: "api_key",
				key: "other-key",
			});
			const runtime = await createAgentSessionRuntime(
				createDefaultRuntimeFactory({ noTools: true, noExtensions: true }),
				{
					cwd: fixture.directory,
					agentDir: fixture.directory,
					sessionManager: SessionManager.inMemory(fixture.directory, join(fixture.directory, "sessions")),
					sessionConfig: { model: `${provider}/remote`, apiKey: "cli-key" },
				},
			);
			try {
				const startupModel = runtime.session.model!;
				expect(startupModel).toMatchObject({ id: "remote", ...discoveredModel });
				const request = vi.fn();
				const respond = (
					_context: unknown,
					options: { apiKey?: string } | undefined,
					_state: unknown,
					model: Model<Api>,
				) => {
					request(model.provider, model.id, options?.apiKey);
					return fauxAssistantMessage("replacement response");
				};
				fixture.faux.setResponses([respond, respond]);
				other.setResponses([respond]);
				fixture.setCatalog(undefined);
				await runtime.newSession();
				await runtime.session.prompt("hello after replacement");
				if (operation === "new after an empty fork") {
					await runtime.session.setModel(otherModel);
					runtime.session.sessionManager.resetLeaf();
					const id = runtime.session.sessionManager.appendMessage({
						role: "user",
						content: "fork me",
						timestamp: 0,
					});
					await runtime.fork(id, { position: "before" });
					expect(runtime.session.messages).toEqual([]);
					expect(runtime.session.model?.provider).toBe(otherModel.provider);
					await runtime.newSession();
					await runtime.session.prompt("hello after the empty fork and replacement");
					await runtime.session.setModel(startupModel);
					await runtime.newSession();
					await runtime.session.prompt("hello after switching back");
				} else {
					for (const [savedProvider, savedId] of [
						[otherModel.provider, otherModel.id],
						[provider, "static-latest"],
					]) {
						const target = SessionManager.create(fixture.directory, join(fixture.directory, "source"));
						target.appendModelChange(savedProvider, savedId);
						target.appendSessionInfo("Replacement target");
						if (operation === "resume") await runtime.switchSession(target.getSessionFile()!);
						else await runtime.importFromJsonl(target.getSessionFile()!);
						await runtime.session.prompt("hello after restoring the saved model");
					}
				}
				expect(request.mock.calls).toEqual([
					[provider, "remote", "cli-key"],
					[otherModel.provider, otherModel.id, "other-key"],
					[provider, finalModelId, "cli-key"],
				]);
			} finally {
				await runtime.dispose({ kernelSnapshot: false });
			}
		} finally {
			other.unregister();
			fixture.cleanup();
		}
	});

	// peterkc/prime-agent#246: what auth storage resolves for [the key's provider, "other", "openai"].
	async function resolvedKeys(authStorage: AuthStorage) {
		return Promise.all([provider, "other", "openai"].map((name) => authStorage.getApiKey(name)));
	}

	const scoped = ["cli-key", "other-key", undefined];
	const unbound = [undefined, "other-key", undefined];

	async function withKeyScope(
		run: (context: {
			fixture: ReturnType<typeof setup>;
			otherModel: Model<Api>;
			base: Parameters<typeof createAgentSessionRuntime>[1];
		}) => Promise<void>,
	) {
		const other = registerFauxProvider({ provider: "other" });
		const fixture = setup({ discovery: false, otherModel: other.getModel() });
		try {
			fixture.start();
			vi.stubEnv("OPENAI_API_KEY", "");
			AuthStorage.create(join(fixture.directory, "auth.json")).set("other", { type: "api_key", key: "other-key" });
			await run({
				fixture,
				otherModel: other.getModel(),
				base: {
					cwd: fixture.directory,
					agentDir: fixture.directory,
					sessionManager: SessionManager.inMemory(fixture.directory, join(fixture.directory, "sessions")),
				},
			});
		} finally {
			other.unregister();
			fixture.cleanup();
		}
	}

	test.each([true, false])("#887 restores the saved model and level with an original CLI key: %s", async (hasKey) => {
		await withKeyScope(async ({ otherModel, base }) => {
			base.sessionManager.appendModelChange(otherModel.provider, otherModel.id);
			base.sessionManager.appendThinkingLevelChange("off");
			const created = await createDefaultRuntimeFactory({ apiKey: "wrong-default-key", provider: "openai" })({
				...base,
				keepSessionModel: true,
				cliApiKeyProvider: hasKey ? provider : undefined,
				sessionConfig: {
					model: `${provider}/static-latest`,
					thinking: "high",
					apiKey: hasKey ? "cli-key" : undefined,
					initialGoal: { objective: "Do not replay" },
					noExtensions: true,
				},
			});
			try {
				expect(created.session.model?.id).toBe(otherModel.id);
				expect(created.session.model?.provider).toBe(otherModel.provider);
				expect(created.session.thinkingLevel).toBe("off");
				expect(await resolvedKeys(created.services.authStorage)).toEqual(hasKey ? scoped : unbound);
				expect(created.session.goalState.status).not.toBe("active");
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		});
	});

	test("gives subagents the CLI key only for the provider it was given for (#246)", async () => {
		await withKeyScope(async ({ fixture, otherModel, base }) => {
			const root = await createAgentSessionRuntime(createDefaultRuntimeFactory({ noExtensions: true }), {
				...base,
				sessionConfig: { model: `${provider}/static-latest`, apiKey: "cli-key" },
			});
			try {
				const keyModel = root.session.model!;
				const keyless = root.services.modelRegistry.getAll().find((model) => model.provider === "openai")!;
				const spawn = async (parent: AgentSessionRuntime, id: string, model: Model<Api>) => {
					await parent.createRlmSubagentRuntime({
						parentSession: parent.session,
						id,
						prompt: "work",
						sessionName: id,
						sessionDir: join(fixture.directory, id),
						model,
						thinkingLevel: "off",
						serviceTier: null,
						scopedModels: [],
						activeToolNames: [],
						customTools: [],
						includeGoals: false,
						includeCompactSkill: false,
						rlmDepth: parent.session.rlmDepth + 1,
						rlmMaxDepth: 4,
						rlmParentNodeId: id,
					});
					return parent.listSubagentRuntimes().at(-1)!;
				};

				const same = await spawn(root, "same", keyModel);
				expect(await resolvedKeys(same.services.authStorage)).toEqual(scoped);
				const child = await spawn(root, "child", otherModel);
				expect(await resolvedKeys(child.services.authStorage)).toEqual(scoped);
				const nested = await spawn(child, "nested", keyModel);
				expect(await resolvedKeys(nested.services.authStorage)).toEqual(scoped);
				const unauthenticated = await spawn(root, "keyless", keyless);
				expect(await resolvedKeys(unauthenticated.services.authStorage)).toEqual(scoped);
				await expect(unauthenticated.session.prompt("hello")).rejects.toThrow("No API key");
			} finally {
				await root.dispose({ kernelSnapshot: false });
			}
		});
	});

	test.each([
		{ name: "restored on another provider", known: true, saved: "other", restored: true, expected: scoped },
		{ name: "with a model on another provider", known: false, saved: "other", override: true, expected: unbound },
		{ name: "with a model on the same provider", known: false, saved: provider, override: true, expected: unbound },
		{ name: "recreated with only its --model", known: false, saved: provider, expected: scoped },
	])("binds a subagent $name (#246)", async ({ known, saved, restored, override, expected }) => {
		await withKeyScope(async ({ fixture, otherModel, base }) => {
			const model = saved === "other" ? otherModel : fixture.faux.getModel();
			base.sessionManager.appendModelChange(saved, model.id);
			const created = await createDefaultRuntimeFactory({ noTools: true, noExtensions: true })({
				...base,
				sessionConfig: { model: `${provider}/static-latest`, apiKey: "cli-key" },
				sessionOptions: { rlmDepth: 1, ...(override && { model }) },
				runtimeMetadata: { kind: "subagent", createdAt: Date.now(), rehydratedCompleted: restored },
				cliApiKeyProvider: known ? provider : undefined,
			});
			try {
				expect(created.session.model?.provider).toBe(saved);
				expect(await resolvedKeys(created.services.authStorage)).toEqual(expected);
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		});
	});

	test("does not give a subagent's --models entry the key when no key provider is known (#246)", async () => {
		await withKeyScope(async ({ otherModel, base }) => {
			const created = await createDefaultRuntimeFactory({ noTools: true, noExtensions: true })({
				...base,
				sessionConfig: { models: [`other/${otherModel.id}`], apiKey: "cli-key" },
				sessionOptions: { rlmDepth: 1 },
				runtimeMetadata: { kind: "subagent", createdAt: Date.now() },
			});
			try {
				expect(created.session.model?.provider).toBe("other");
				expect(await resolvedKeys(created.services.authStorage)).toEqual(unbound);
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		});
	});

	test.each([{ flag: "--model" }, { flag: "--models" }])(
		"keeps the $flag CLI key on its provider after a provider switch (#246)",
		async ({ flag }) => {
			await withKeyScope(async ({ otherModel, base }) => {
				const id = `${provider}/static-latest`;
				const runtime = await createAgentSessionRuntime(
					createDefaultRuntimeFactory({ noTools: true, noExtensions: true }),
					{
						...base,
						sessionConfig: {
							...(flag === "--model" ? { model: id } : { models: [id, `other/${otherModel.id}`] }),
							apiKey: "cli-key",
						},
					},
				);
				const keys = () => resolvedKeys(runtime.services.authStorage);
				try {
					const keyModel = runtime.session.model!;
					expect(keyModel.provider).toBe(provider);
					await runtime.session.setModel(otherModel);
					const entry = runtime.session.sessionManager.appendMessage({
						role: "user",
						content: "fork me",
						timestamp: 0,
					});
					await runtime.fork(entry, { position: "before" });
					expect(runtime.session.model?.provider).toBe("other");
					expect(await keys()).toEqual(scoped);
					await runtime.newSession();
					expect(await keys()).toEqual(scoped);
					const target = SessionManager.create(base.cwd, join(base.cwd, "source"));
					target.appendModelChange(provider, keyModel.id);
					target.appendSessionInfo("Saved");
					await runtime.switchSession(target.getSessionFile()!);
					expect(await keys()).toEqual(scoped);
				} finally {
					await runtime.dispose({ kernelSnapshot: false });
				}
			});
		},
	);

	test.each([
		{ flags: { provider: "openai", model: "gpt-4" }, ran: "openai" },
		{ flags: { provider: "OpenAI", model: "gpt-4" }, ran: "OpenAI" },
		{ flags: { provider: "OPENAI", model: "gpt-4" }, ran: "OpenAI" },
		{ flags: { model: "openai/gpt-4" }, ran: "openai" },
		{ flags: { model: "OpenAI/gpt-4" }, ran: "OpenAI" },
		{ flags: { model: "OPENAI/gpt-4" }, ran: "OpenAI" },
	])("runs $flags on $ran with the key when two providers differ in case (#246)", async ({ flags, ran }) => {
		await withKeyScope(async ({ fixture, base }) => {
			writeFileSync(
				join(fixture.directory, "models.json"),
				JSON.stringify({
					providers: {
						OpenAI: {
							api: "openai-completions",
							baseUrl,
							apiKey: "configured-custom-key",
							models: [{ id: "gpt-4" }],
						},
					},
				}),
			);
			const created = await createDefaultRuntimeFactory({ noTools: true, noExtensions: true })({
				...base,
				sessionConfig: { ...flags, apiKey: "cli-key" },
			});
			try {
				expect(created.session.model).toMatchObject({ provider: ran, id: "gpt-4" });
				const keys = await Promise.all(
					["openai", "OpenAI"].map((name) => created.services.authStorage.getApiKey(name)),
				);
				expect(keys.indexOf("cli-key")).toBe(ran === "openai" ? 0 : 1);
				expect(keys.filter((key) => key === "cli-key")).toHaveLength(1);
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		});
	});

	test.each([
		{ root: "fresh", resumed: false },
		{ root: "resumed", resumed: true },
	])("gives the key to no provider when a $root root's --model is not found (#246)", async ({ resumed }) => {
		await withKeyScope(async ({ fixture, otherModel, base }) => {
			if (resumed) base.sessionManager.appendModelChange(provider, fixture.faux.getModel().id);
			const runtime = await createAgentSessionRuntime(
				createDefaultRuntimeFactory({ noTools: true, noExtensions: true }),
				{
					...base,
					sessionConfig: { model: "missing", models: [`other/${otherModel.id}`], apiKey: "cli-key" },
				},
			);
			try {
				expect(await resolvedKeys(runtime.services.authStorage)).toEqual(unbound);
				await runtime.newSession();
				expect(runtime.session.model?.provider).toBe("other");
				expect(await resolvedKeys(runtime.services.authStorage)).toEqual(unbound);
			} finally {
				await runtime.dispose({ kernelSnapshot: false });
			}
		});
	});

	const unknownWarning = { type: "warning", message: 'Unknown provider "nope". The --api-key value is not used.' };

	test.each([
		{ name: "warns once on a root", config: { provider: "nope" }, derived: false, expected: [unknownWarning] },
		{
			name: "is silent for a known provider",
			config: { provider: "OTHER" },
			derived: false,
			expected: [],
			keys: [undefined, "cli-key", undefined],
		},
		{ name: "is silent on a derived runtime", config: { provider: "nope" }, derived: true, expected: [] },
		{
			name: "leaves the report to the model resolver",
			config: { provider: "nope", model: "static-latest" },
			derived: false,
			expected: [{ type: "error", message: expect.stringContaining('Unknown provider "nope". Use ') }],
		},
	])("$name about an --api-key with --provider (#246)", async ({ config, derived, expected, keys = unbound }) => {
		await withKeyScope(async ({ otherModel, base }) => {
			const created = await createDefaultRuntimeFactory({ noTools: true, noExtensions: true })({
				...base,
				sessionConfig: { ...config, models: [`other/${otherModel.id}`], apiKey: "cli-key" },
				...(derived && { runtimeMetadata: { kind: "subagent" as const, createdAt: Date.now() } }),
			});
			try {
				expect(created.diagnostics).toEqual(expected);
				expect(await resolvedKeys(created.services.authStorage)).toEqual(keys);
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		});
	});

	test("does not repeat the unknown --provider warning on /new (#246)", async () => {
		await withKeyScope(async ({ otherModel, base }) => {
			const runtime = await createAgentSessionRuntime(
				createDefaultRuntimeFactory({ noTools: true, noExtensions: true }),
				{ ...base, sessionConfig: { provider: "nope", models: [`other/${otherModel.id}`], apiKey: "cli-key" } },
			);
			try {
				await runtime.newSession();
				expect(runtime.diagnostics).toEqual([]);
				expect(await resolvedKeys(runtime.services.authStorage)).toEqual(unbound);
			} finally {
				await runtime.dispose({ kernelSnapshot: false });
			}
		});
	});

	test("binds the key to --provider rather than to a scoped model's provider (#246)", async () => {
		await withKeyScope(async ({ otherModel, base }) => {
			const created = await createDefaultRuntimeFactory({ noTools: true, noExtensions: true })({
				...base,
				sessionConfig: {
					provider: provider.toUpperCase(),
					models: [`other/${otherModel.id}`],
					apiKey: "cli-key",
				},
			});
			try {
				expect(created.session.model?.provider).toBe("other");
				expect(await resolvedKeys(created.services.authStorage)).toEqual(scoped);
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		});
	});

	test("attaches from the agents view without re-resolving the CLI model", async () => {
		const fixture = setup({ catalog: { data: [{ id: "remote", metadata }] } });
		const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		try {
			fixture.start();
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
			vi.spyOn(daemonLaunch, "ensureInteractiveDaemonRunning").mockResolvedValue(undefined);
			const attachedCwd = join(fixture.directory, "attached-project");
			mkdirSync(attachedCwd);
			const view = vi.mocked(modes.runAgentsViewMode).mockImplementation(async ({ createUiServicesForSession }) => {
				fixture.setCatalog(undefined);
				const attached = await createUiServicesForSession!(makeSessionSummary({ cwd: attachedCwd }));
				expect(attached.getInitialCwd()).toBe(attachedCwd);
			});
			await main([
				"--resume",
				"--model",
				`${provider}/remote`,
				"--daemon-socket",
				join(fixture.directory, "test.sock"),
			]);
			expect(view).toHaveBeenCalledOnce();
			expect(fixture.discoveryRequests).toHaveBeenCalledExactlyOnceWith(`${baseUrl}/models`, "Bearer test-key");
			expect(process.exit).not.toHaveBeenCalled();
		} finally {
			if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
			else Reflect.deleteProperty(process.stdin, "isTTY");
			fixture.cleanup();
		}
	});

	test.each(["restart", "agents_view"] as const)("#887 passes %s from the first window on", async (type) => {
		const fixture = setup({ catalog: { data: [{ id: "remote", metadata }] } });
		const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		try {
			fixture.start();
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
			vi.spyOn(daemonLaunch, "ensureInteractiveDaemonRunning").mockResolvedValue(undefined);
			const summary = makeSessionSummary({ activeSessionId: "live", cwd: fixture.directory });
			vi.spyOn(modes.DaemonClient.prototype, "connect").mockResolvedValue(undefined);
			vi.spyOn(modes.DaemonClient.prototype, "request").mockResolvedValue({
				type: "response",
				command: "create",
				success: true,
				data: summary,
			});
			vi.spyOn(modes.DaemonAgentConnection, "attach").mockResolvedValue({} as modes.DaemonAgentConnection);
			const source = {
				activeSessionId: "live",
				sessionFile: "/tmp/live.jsonl",
				sessionId: "session-1",
				cwd: "/tmp",
			};
			vi.mocked(modes.InteractiveMode).mockImplementationOnce(
				class {
					run = async () => ({ type, fullscreen: true, source });
				} as unknown as typeof modes.InteractiveMode,
			);
			const view = vi.mocked(modes.runAgentsViewMode).mockReset().mockResolvedValue(undefined);
			await main(["--model", `${provider}/remote`, "--daemon-socket", join(fixture.directory, "test.sock")]);
			const left = expect.objectContaining(source);
			expect(view).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					initialSession: left,
					restart: type === "restart" ? { summary: left, fullscreen: true } : undefined,
				}),
			);
		} finally {
			vi.mocked(modes.runAgentsViewMode).mockReset();
			if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
			else Reflect.deleteProperty(process.stdin, "isTTY");
			fixture.cleanup();
		}
	});

	test("resolves a fresh catalog row for each worker session and rejects a removed row", async () => {
		const fixture = setup({ catalog: { data: [{ id: "remote", metadata }] }, apiKey: "inherited-key" });
		try {
			fixture.start();
			const createRuntime = createDefaultRuntimeFactory({ noTools: true, noExtensions: true });
			const create = (model: string, carriedModel?: Model<Api>) =>
				createRuntime({
					cwd: fixture.directory,
					agentDir: fixture.directory,
					sessionManager: SessionManager.inMemory(fixture.directory),
					sessionConfig: { provider, model, apiKey: "inherited-key" },
					sessionOptions: carriedModel ? { model: carriedModel } : undefined,
				});
			const first = await create("remote");
			try {
				expect(first.session.model).toMatchObject({ id: "remote", ...discoveredModel });
			} finally {
				await first.session.disposeAsync({ kernelSnapshot: false });
			}
			fixture.setCatalog({ data: [{ id: "replacement", metadata: { ...metadata, context_window: 420_000 } }] });
			const second = await create("replacement");
			try {
				expect(second.session.model).toMatchObject({
					id: "replacement",
					...discoveredModel,
					contextWindow: 420_000,
				});
			} finally {
				await second.session.disposeAsync({ kernelSnapshot: false });
			}
			await expect(create("remote")).rejects.toThrow(`Model "${provider}/remote" not found`);
			const carried = await create("remote", second.session.model!);
			try {
				expect(carried.session.model).toMatchObject({ id: "replacement", contextWindow: 420_000 });
			} finally {
				await carried.session.disposeAsync({ kernelSnapshot: false });
			}
		} finally {
			fixture.cleanup();
		}
	});

	test("restores a subagent's saved model when its parent's CLI model disappears", async () => {
		const fixture = setup({ catalog: { data: [{ id: "replacement" }] } });
		try {
			fixture.start();
			const sessionManager = SessionManager.inMemory(fixture.directory);
			sessionManager.appendModelChange(provider, "static-latest");
			const createRuntime = createDefaultRuntimeFactory({ noTools: true, noExtensions: true });
			const created = await createRuntime({
				cwd: fixture.directory,
				agentDir: fixture.directory,
				sessionManager,
				sessionConfig: { model: `${provider}/remote`, apiKey: "test-key" },
				sessionOptions: { rlmDepth: 1 },
				runtimeMetadata: { kind: "subagent", createdAt: Date.now(), rehydratedCompleted: true },
			});
			try {
				expect(created.session.model).toMatchObject({ provider, id: "static-latest" });
				expect(created.diagnostics).toEqual([]);
				expect(fixture.discoveryRequests).not.toHaveBeenCalled();
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		} finally {
			fixture.cleanup();
		}
	});

	test("a worker resolves a team-authorized Prime Inference row that is not bundled", async () => {
		const fixture = setup({ discovery: false });
		try {
			fixture.start();
			vi.stubEnv("PI_OFFLINE", "0");
			vi.stubEnv("PRIME_TEAM_ID", "test-team");
			const id = "internal/worker-private-test";
			AuthStorage.create(join(fixture.directory, "auth.json")).set("prime-inference", {
				type: "api_key",
				key: "prime-test-key",
				primeTeam: { teamId: "test-team", name: "Test Team" },
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					const headers = new Headers(init?.headers);
					if (url !== `${PRIME_INFERENCE_BASE_URL}/models` || headers.get("X-Prime-Team-ID") !== "test-team") {
						return new Response(null, { status: 404 });
					}
					return Response.json({
						data: [
							{
								id,
								pricing: { input_usd_per_mtok: 1, output_usd_per_mtok: 2 },
								specs: {
									context_window: 135_000,
									max_output_tokens: 9_000,
									supports_reasoning: false,
									modalities: { input: ["text"], output: ["text"] },
								},
							},
						],
					});
				}),
			);
			const createRuntime = createDefaultRuntimeFactory({ noTools: true, noExtensions: true });
			const created = await createRuntime({
				cwd: fixture.directory,
				agentDir: fixture.directory,
				sessionManager: SessionManager.inMemory(fixture.directory),
				sessionConfig: { provider: "prime-inference", model: id },
			});
			try {
				expect(created.session.model).toMatchObject({ id, contextWindow: 135_000, maxTokens: 9_000 });
			} finally {
				await created.session.disposeAsync({ kernelSnapshot: false });
			}
		} finally {
			fixture.cleanup();
		}
	});
});

describe("runtime session option resolution", () => {
	test("keeps verifier goals per session instead of in the daemon fallback", () => {
		const headlessCreateConfig = {
			cwd: "/repo",
			serializedRefine: true,
			initialGoal: { objective: "solve the verifier task", tokenBudget: 100_000 },
		};

		const daemonFallback = daemonServerDefaultSessionConfig(headlessCreateConfig);
		expect(daemonFallback).toEqual({
			cwd: "/repo",
			serializedRefine: true,
			initialGoal: undefined,
		});
		expect(
			mergeAgentSessionRuntimeConfig(daemonFallback, {
				initialGoal: headlessCreateConfig.initialGoal,
			}),
		).toMatchObject({ initialGoal: headlessCreateConfig.initialGoal });
	});

	test("preserves daemon-provided RLM heartbeat controller when creating sessions", () => {
		const preparedModel = { id: "prepared-model" } as unknown as CreateAgentSessionOptions["model"];
		const runtimeModel = { id: "runtime-model" } as unknown as CreateAgentSessionOptions["model"];
		const rlmHeartbeatController: NonNullable<CreateAgentSessionOptions["rlmHeartbeatController"]> = {
			listRlmHeartbeats: () => [],
			createRlmHeartbeat: () => {
				throw new Error("not used");
			},
			updateRlmHeartbeat: async () => undefined,
			deleteRlmHeartbeat: async () => undefined,
		};

		const resolved = resolveRuntimeSessionOptions(
			{
				model: preparedModel,
				tools: ["ipython"],
				customTools: [],
			},
			{
				model: runtimeModel,
				rlmHeartbeatController,
				rlmDepth: 1,
				rlmSessionDir: "/tmp/rlm-session",
			},
		);

		expect(resolved).toMatchObject({
			model: runtimeModel,
			tools: ["ipython"],
			customTools: [],
			rlmHeartbeatController,
			rlmDepth: 1,
			rlmSessionDir: "/tmp/rlm-session",
		});
	});

	test("forwards child lineage - parent agent, semantic parent and spawn request - to the child session", () => {
		const resolved = resolveRuntimeSessionOptions(
			{},
			{
				rlmDepth: 1,
				rlmParentAgent: "parent-worker",
				semanticParentSessionId: "parent-session-id",
				semanticSpawnedByRequestId: "a".repeat(32),
			},
		);

		expect(resolved.rlmParentAgent).toBe("parent-worker");
		expect(resolved.semanticParentSessionId).toBe("parent-session-id");
		expect(resolved.semanticSpawnedByRequestId).toBe("a".repeat(32));
	});

	test.each([
		{ name: "a top-level runtime session", rlmDepth: undefined, enabled: true },
		{ name: "a subagent runtime session", rlmDepth: 1, enabled: false },
	])("deep-merges autonomous overrides for $name", ({ rlmDepth, enabled }) => {
		const resolved = resolveRuntimeSessionOptions(
			{
				autonomous: {
					enabled: true,
					maxTurns: 20,
					gates: { commands: ["npm test"], maxRetries: 3 },
				},
			},
			{
				...(rlmDepth === undefined ? {} : { rlmDepth }),
				autonomous: {
					maxContinuations: 5,
					gates: { timeoutMs: 1000 },
				},
			},
		);

		expect(resolved.autonomous).toEqual({
			enabled,
			maxTurns: 20,
			maxContinuations: 5,
			gates: { commands: ["npm test"], maxRetries: 3, timeoutMs: 1000 },
		});
	});

	test("classifies active-session lookup failures: recovering is typed, unknown falls back", () => {
		const recovering = resolveActiveSessionLookupFailure({
			type: "response",
			command: "get_state",
			success: false,
			error: "Active session active-gap is recovering; retry shortly",
			errorInfo: { code: "session_recovering", activeSessionId: "active-gap" },
		});
		expect(recovering).toBeInstanceOf(DaemonSessionRecoveringError);
		expect((recovering as DaemonSessionRecoveringError).activeSessionId).toBe("active-gap");
		expect(
			resolveActiveSessionLookupFailure({
				type: "response",
				command: "get_state",
				success: false,
				error: "Unknown active session: active-gap",
			}),
		).toBeUndefined();
		expect(
			resolveActiveSessionLookupFailure({
				type: "response",
				command: "get_state",
				success: false,
				error: "socket closed",
			}),
		).toBeInstanceOf(Error);
	});
});

function makeSessionSummary(overrides: Partial<SessionSummary>): SessionSummary {
	return {
		id: "session-1",
		lifecycle: "draft",
		activity: "idle",
		sessionId: "session-1",
		cwd: "/tmp/project",
		isStreaming: false,
		isCompacting: false,
		attachedClients: 0,
		messageCount: 0,
		sessionActions: { queuedCount: 0, steering: [], followUps: [] },
		...overrides,
		isSessionActive: overrides.isSessionActive ?? false,
	};
}
