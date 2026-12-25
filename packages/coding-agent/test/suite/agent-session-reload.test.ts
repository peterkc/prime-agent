import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, getApiProvider, registerApiProvider } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionBusyError } from "../../src/core/agent-session.js";
import { createAgentSessionRuntime, createAgentSessionServices } from "../../src/core/agent-session-runtime.js";
import { AgentCronJobStore } from "../../src/core/cron-jobs.js";
import type { ExtensionFactory } from "../../src/core/extensions/types.js";
import { createDeferred, type HostRequestHandlers, ReplKernelManager } from "../../src/core/kernel/index.js";
import { collectReloadInputs, digestReloadInputs, type ReloadLoadRecord } from "../../src/core/reload-inputs.js";
import { DefaultResourceLoader } from "../../src/core/resource-loader.js";
import { SESSION_LEASES_ENABLED_ENV } from "../../src/core/session-lease.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { IpythonKernelProvisioner } from "../../src/core/tools/ipython.js";
import { useKernelPython } from "../helpers/kernel-bootstrap-timeout.js";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.js";

const harnesses: Harness[] = [],
	roots: string[] = [];
afterEach(() => {
	for (const h of harnesses.splice(0)) h.cleanup();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});
async function currentDigests(record: ReloadLoadRecord) {
	return digestReloadInputs(await collectReloadInputs(record.snapshot.spec));
}
function makeLoader(root: string, factory: ExtensionFactory): DefaultResourceLoader {
	return new DefaultResourceLoader({
		cwd: root,
		agentDir: join(root, "agent"),
		bundledSkillsDir: null,
		settingsManager: SettingsManager.inMemory(),
		extensionFactories: [factory],
	});
}
async function fixture(shutdownSend = false) {
	const root = mkdtempSync(join(tmpdir(), "session-reload-"));
	roots.push(root);
	writeFileSync(join(root, "AGENTS.md"), "old instructions");
	const lifecycle: string[] = [];
	const compactEntered = createDeferred<void>(),
		compactRelease = createDeferred<void>();
	const loader = makeLoader(root, (pi) => {
		pi.on("session_start", (e) => void lifecycle.push(["start", e.reason, e.trigger].filter(Boolean).join(":")));
		pi.on("session_shutdown", (event) => {
			lifecycle.push(`shutdown:${event.reason}`);
			if (shutdownSend) pi.sendUserMessage("shutdown");
		});
		pi.on("session_before_compact", async (event) => {
			compactEntered.resolve();
			await compactRelease.promise;
			return {
				compaction: {
					summary: "compacted",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
				},
			};
		});
	});
	await loader.reload();
	const h = await createHarness({
		tools: [],
		resourceLoader: loader,
		settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 25 } },
	});
	harnesses.push(h);
	await h.session.bindExtensions({ shutdownHandler: () => {} });
	const entered = createDeferred<void>(),
		release = createDeferred<void>();
	const originalReload = loader.reload.bind(loader);
	const api = getApiProvider(h.faux.api)!;
	const original = async () => {
		await originalReload();
		registerApiProvider(api);
	};
	let calls = 0;
	vi.spyOn(loader, "reload").mockImplementation(async () => {
		calls++;
		if (calls === 1) {
			registerApiProvider(api);
			entered.resolve();
			await release.promise;
		}
		await original();
	});
	return { h, root, loader, lifecycle, entered, release, original, compactEntered, compactRelease };
}
function responses(h: Harness): string[] {
	const systems: string[] = [];
	h.setResponses(
		Array.from({ length: 8 }, () => (context) => {
			systems.push(context.systemPrompt ?? "");
			return fauxAssistantMessage("done");
		}),
	);
	return systems;
}
interface KernelSession {
	_ipythonKernelProvisioner: IpythonKernelProvisioner;
	_createKernelHostHandlers(): HostRequestHandlers;
}
describe("AgentSession guarded reload", () => {
	it.each([false, true])("TM-01 serializes callers and releases input after first failure=%s", async (fail) => {
		const f = await fixture();
		if (fail)
			vi.mocked(f.loader.reload).mockImplementationOnce(async () => {
				f.entered.resolve();
				await f.release.promise;
				throw new Error("first load failed");
			});
		const first = f.h.session.reload().then(
			() => "ok",
			(error: Error) => error.message,
		);
		let second: Promise<void> | undefined;
		try {
			await f.entered.promise;
			second = f.h.session.reload();
			expect(f.lifecycle).toEqual(["start:startup", "shutdown:reload"]);
			f.release.resolve();
			expect(await first).toBe(fail ? "first load failed" : "ok");
			await second;
			expect(f.lifecycle).toEqual(
				fail
					? ["start:startup", "shutdown:reload", "shutdown:reload", "start:reload:manual"]
					: ["start:startup", "shutdown:reload", "start:reload:manual", "shutdown:reload", "start:reload:manual"],
			);
			expect(await f.h.session.autoReload({ changedAreas: ["skills"], isIdle: () => true })).toBe("reloaded");
			expect(f.lifecycle.at(-1)).toBe("start:reload:auto");
			f.h.setResponses([fauxAssistantMessage("after reload")]);
			await f.h.session.prompt("after");
			await f.h.session.waitForIdle();
			expect(f.h.session.hasPendingAdmissionWaiters).toBe(false);
		} finally {
			f.release.resolve();
			await first;
			await second;
		}
	});
	it("TM-02 holds direct, follow-up, agent-message and shutdown input on the new runtime", async () => {
		const f = await fixture(true),
			systems = responses(f.h),
			reload = f.h.session.reload();
		try {
			await f.entered.promise;
			writeFileSync(join(f.root, "AGENTS.md"), "new instructions");
			const prompt = f.h.session.prompt("direct");
			await f.h.session.followUp("follow");
			const message = f.h.session.acceptAgentMessagePrompt("agent", {
				streamingBehavior: "steer",
				queueIfBusy: true,
			});
			expect(systems).toEqual([]);
			f.release.resolve();
			await reload;
			await Promise.all([prompt, message]);
			await f.h.session.waitForIdle();
			expect(getUserTexts(f.h).sort()).toEqual(["agent", "direct", "follow", "shutdown"]);
			expect(systems.length).toBeGreaterThan(0);
			expect(systems.every((system) => system.includes("new instructions"))).toBe(true);
		} finally {
			f.release.resolve();
			await reload;
		}
	});
	it("TM-03 holds heartbeat and bash completion, preserving delivery priority and FIFO", async () => {
		const f = await fixture(),
			systems = responses(f.h),
			reload = f.h.session.reload();
		try {
			await f.entered.promise;
			writeFileSync(join(f.root, "AGENTS.md"), "new background instructions");
			const heartbeat = await new AgentCronJobStore(join(f.root, "cron.json")).create({
				source: "heartbeat",
				activeSessionId: "a",
				sessionId: "s",
				sessionFile: join(f.root, "session.jsonl"),
				cwd: f.root,
				prompt: "heartbeat payload",
				scheduleText: "every 5m",
			});
			const hb = f.h.session.promptHeartbeat(heartbeat, { streamingBehavior: "followUp" });
			const handlers = (f.h.session as unknown as KernelSession)._createKernelHostHandlers();
			const bash = handlers["bash.completed"]!({ pid: 42, command: "printf done", exitCode: 0 });
			await f.h.session.followUp("background follow", undefined, { priority: "background" });
			await f.h.session.followUp("human follow", undefined, { priority: "user" });
			await f.h.session.steer("steer first");
			await f.h.session.steer("steer second");
			expect(systems).toEqual([]);
			f.release.resolve();
			await reload;
			await Promise.all([hb, bash]);
			await f.h.session.waitForIdle();
			expect(systems.length).toBeGreaterThan(0);
			expect(systems.every((system) => system.includes("new background instructions"))).toBe(true);
			const texts = f.h.session.messages
				.filter(
					(m) =>
						m.role === "user" ||
						(m.role === "custom" && ["heartbeat_prompt", "async_bash_completion"].includes(m.customType)),
				)
				.map(getMessageText);
			expect(getUserTexts(f.h)).toEqual(["steer first", "steer second", "human follow", "background follow"]);
			expect(texts.filter((text) => text.includes("heartbeat payload"))).toHaveLength(1);
			expect(texts.filter((text) => text.includes("printf done"))).toHaveLength(1);
		} finally {
			f.release.resolve();
			await reload;
		}
	});
	it.each(["streaming", "compacting", "retrying"] as const)(
		"tm-busy-manual refuses %s without lifecycle effects",
		async (state) => {
			const f = await fixture();
			f.release.resolve();
			const entered = createDeferred<void>(),
				release = createDeferred<void>();
			let work: Promise<unknown>;
			if (state === "compacting") {
				f.h.setResponses([fauxAssistantMessage("prior context")]);
				await f.h.session.prompt("old context ".repeat(80));
				work = f.h.session.compact();
				await f.compactEntered.promise;
			} else if (state === "streaming") {
				f.h.setResponses([
					async () => {
						entered.resolve();
						await release.promise;
						return fauxAssistantMessage("still usable");
					},
				]);
				work = f.h.session.prompt("busy");
				await entered.promise;
			} else {
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				f.h.session.subscribe((event) => {
					if (event.type === "auto_retry_start") entered.resolve();
				});
				f.h.setResponses([
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
					fauxAssistantMessage("recovered"),
				]);
				work = f.h.session.prompt("retry");
				await entered.promise;
				await f.h.session.agent.waitForIdle();
				expect(f.h.session.isStreaming).toBe(false);
			}
			try {
				const property =
					state === "streaming" ? "isStreaming" : state === "compacting" ? "isCompacting" : "isRetrying";
				expect(f.h.session[property]).toBe(true);
				await expect(f.h.session.reload()).rejects.toBeInstanceOf(SessionBusyError);
				expect(f.lifecycle).toEqual(["start:startup"]);
			} finally {
				release.resolve();
				f.compactRelease.resolve();
				if (state === "retrying")
					await vi.advanceTimersByTimeAsync(f.h.eventsOfType("auto_retry_start")[0].delayMs + 1);
				await work;
			}
			if (state === "retrying") {
				expect(f.h.faux.state.callCount).toBe(2);
				expect(f.h.eventsOfType("auto_retry_end")[0].success).toBe(true);
				expect(f.h.session.getLastAssistantText()).toBe("recovered");
			} else if (state === "compacting") expect(f.h.eventsOfType("compaction_end")[0].aborted).toBe(false);
			else expect(f.h.session.getLastAssistantText()).toBe("still usable");
		},
	);
	it("TM-16 retains the before-content snapshot, detects startup changes, and keeps records after throw or skip", async () => {
		const root = mkdtempSync(join(tmpdir(), "reload-record-"));
		roots.push(root);
		const path = join(root, "AGENTS.md");
		writeFileSync(path, "before load");
		const gate = createDeferred<void>(),
			entered = createDeferred<void>();
		let gateNext = false;
		const extra = join(root, "extra.md");
		writeFileSync(extra, "extra prompt");
		const loader = makeLoader(root, async (pi) => {
			pi.on("resources_discover", () => ({ promptPaths: [extra] }));
			if (gateNext) {
				entered.resolve();
				await gate.promise;
			}
		});
		await loader.reload();
		const h = await createHarness({ tools: [], resourceLoader: loader });
		harnesses.push(h);
		const startup = h.session.loadRecord!;
		writeFileSync(path, "after startup");
		await h.session.bindExtensions({ shutdownHandler: () => {} });
		expect(h.session.loadRecord!.digests["context files"]).toBe(startup.digests["context files"]);
		expect(loader.getPrompts().prompts.map((prompt) => prompt.name)).toContain("extra");
		writeFileSync(extra, "changed discovered prompt");
		expect((await currentDigests(h.session.loadRecord!)).prompts).not.toBe(h.session.loadRecord!.digests.prompts);
		expect((await currentDigests(startup))["context files"]).not.toBe(startup.digests["context files"]);
		gateNext = true;
		const reload = h.session.reload();
		try {
			await entered.promise;
			writeFileSync(path, "edited during load");
			gate.resolve();
			await reload;
			const loaded = h.session.loadRecord!;
			expect(h.session.systemPrompt).toContain("edited during load");
			expect((await currentDigests(loaded))["context files"]).not.toBe(loaded.digests["context files"]);
			gateNext = false;
			expect(await h.session.autoReload({ changedAreas: ["context files"], isIdle: () => true })).toBe("reloaded");
			const settled = h.session.loadRecord!;
			expect(settled).not.toBe(loaded);
			expect(await currentDigests(settled)).toEqual(settled.digests);
			const original = loader.reload.bind(loader);
			vi.spyOn(loader, "reload").mockImplementation(async () => {
				await original();
				throw new Error("load failed");
			});
			await expect(h.session.autoReload({ changedAreas: ["skills"], isIdle: () => true })).rejects.toThrow(
				"load failed",
			);
			expect(h.session.loadRecord).toBe(settled);
			expect(await h.session.autoReload({ changedAreas: ["skills"], isIdle: () => false })).toBe("skipped");
			expect(h.session.loadRecord).toBe(settled);
			const notices = h.session.messages.filter(
				(m) => m.role === "custom" && m.customType === "runtime-auto-reload",
			);
			expect(notices).toHaveLength(2);
			expect(getMessageText(notices[1])).toContain("partly rebuilt");
			const session = h.session as unknown as { _acquireSessionActionCommitFence(): Promise<{ release(): void }> };
			vi.spyOn(session, "_acquireSessionActionCommitFence").mockRejectedValueOnce(new Error("fence cancelled"));
			await expect(h.session.autoReload({ changedAreas: ["skills"], isIdle: () => true })).rejects.toThrow(
				"fence cancelled",
			);
			expect(
				h.session.messages.filter((m) => m.role === "custom" && m.customType === "runtime-auto-reload"),
			).toHaveLength(2);
		} finally {
			gate.resolve();
			await reload;
		}
	});
	it.each(["manual", "automatic", "failing automatic"] as const)(
		"settles %s resource reload during close without reporting success (peterkc/prime-agent#634)",
		async (mode) => {
			const root = mkdtempSync(join(tmpdir(), "close-resource-reload-"));
			roots.push(root);
			const other = await createHarness();
			harnesses.push(other);
			const { api, streamSimple } = getApiProvider(other.faux.api)!;
			const loader = makeLoader(root, (pi) => {
				pi.registerProvider(other.getModel().provider, { api, streamSimple });
			});
			await loader.reload();
			const h = await createHarness({ resourceLoader: loader });
			harnesses.push(h);
			const session = h.session as unknown as KernelSession;
			const original = session._ipythonKernelProvisioner;
			const originalReload = loader.reload.bind(loader);
			const loading = createDeferred<void>();
			const finishLoad = createDeferred<void>();
			vi.spyOn(loader, "reload").mockImplementation(async () => {
				loading.resolve();
				await finishLoad.promise;
				if (mode === "failing automatic") throw new Error("resource reload failed");
				await originalReload();
			});
			const saving = createDeferred<void>();
			const finishSave = createDeferred<void>();
			const shutdown = vi.fn(async () => {
				saving.resolve();
				await finishSave.promise;
			});
			Reflect.set(original, "managerPromise", Promise.resolve({ shutdown }));
			const reload =
				mode === "manual"
					? h.session.reload()
					: h.session.autoReload({ changedAreas: ["skills"], isIdle: () => true });
			void reload.catch(() => undefined);
			let closing: Promise<void> | undefined;
			let closed = false;
			try {
				await loading.promise;
				closing = h.session.disposeAsync().then(() => {
					closed = true;
				});
				await saving.promise;
				finishLoad.resolve();
				await expect(reload).resolves.toBe(mode === "manual" ? undefined : "skipped");
				expect(
					h.session.messages.some(
						(message) => message.role === "custom" && message.customType === "runtime-auto-reload",
					),
				).toBe(false);
				expect(closed).toBe(false);
			} finally {
				finishLoad.resolve();
				finishSave.resolve();
				await Promise.allSettled([reload, closing]);
			}
			await expect(closing).resolves.toBeUndefined();
			expect(shutdown).toHaveBeenCalledOnce();
			if (mode !== "failing automatic") {
				expect(getApiProvider(api)).toBeDefined();
				other.setResponses([fauxAssistantMessage("other session still works")]);
				await other.session.prompt("after close");
				expect(getMessageText(other.session.messages.at(-1))).toBe("other session still works");
			}
		},
	);

	it.each(["snapshot prewarm", "nested ipython"] as const)(
		"prevents a replacement kernel start from %s during close (peterkc/prime-agent#634)",
		async (startup) => {
			const h = await createHarness({ persistSession: true });
			harnesses.push(h);
			if (startup === "snapshot prewarm") {
				const artifacts = h.sessionManager.getSessionArtifactDir();
				if (!artifacts) throw new Error("Expected a persistent session");
				mkdirSync(artifacts, { recursive: true });
				writeFileSync(join(artifacts, "kernel-state.dill"), "snapshot present");
			} else {
				h.setResponses([fauxAssistantMessage("ready")]);
				await h.session.prompt("ready");
			}
			const loader = h.session.resourceLoader;
			const loading = createDeferred<void>();
			const finishLoad = createDeferred<void>();
			vi.spyOn(loader, "reload").mockImplementation(async () => {
				loading.resolve();
				await finishLoad.promise;
			});
			const saving = createDeferred<void>();
			const finishSave = createDeferred<void>();
			const { _ipythonKernelProvisioner: original } = h.session as unknown as KernelSession;
			const shutdown = () => {
				saving.resolve();
				return finishSave.promise;
			};
			Reflect.set(original, "managerPromise", Promise.resolve({ shutdown }));
			const start = vi
				.spyOn(ReplKernelManager.prototype, "start")
				.mockRejectedValue(new Error("Unexpected kernel start"));
			const ensure = vi.spyOn(IpythonKernelProvisioner.prototype, "ensure");
			const reload = h.session.reload();
			void reload.catch(() => undefined);
			let closing: Promise<void> | undefined;
			let closed = false;
			let nested: ReturnType<Harness["session"]["runNestedToolCall"]> | undefined;
			try {
				await loading.promise;
				closing = h.session.disposeAsync().then(() => {
					closed = true;
				});
				await saving.promise;
				finishLoad.resolve();
				await reload;
				if (startup === "nested ipython") {
					const executing = createDeferred<void>();
					nested = h.session.runNestedToolCall(
						"closing-python",
						"ipython",
						{ code: "print(42)" },
						undefined,
						[],
						() => {
							executing.resolve();
						},
					);
					await Promise.race([executing.promise, nested]);
				}
				expect(closed).toBe(false);
			} finally {
				finishLoad.resolve();
				finishSave.resolve();
				await Promise.allSettled([reload, closing, nested]);
				await Promise.allSettled(ensure.mock.results.map(({ value }) => value));
			}
			await expect(closing).resolves.toBeUndefined();
			if (nested) await expect(nested).resolves.toMatchObject({ isError: true });
			expect(ensure).toHaveBeenCalledOnce();
			expect(start).not.toHaveBeenCalled();
		},
	);

	it("waits for the first kernel when closing after two reloads (peterkc/prime-agent#634)", async () => {
		const h = await createHarness();
		harnesses.push(h);
		const firstShutdown = createDeferred<void>();
		const first = (h.session as unknown as KernelSession)._ipythonKernelProvisioner;
		vi.spyOn(first, "dispose").mockReturnValue(firstShutdown.promise);
		await h.session.reload();
		await h.session.reload();

		vi.useFakeTimers();
		let closed = false;
		const closing = h.session.disposeAsync().then(() => {
			closed = true;
		});
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(closed).toBe(false);
		} finally {
			firstShutdown.resolve();
			await closing;
		}
	});

	describe("real kernel", () => {
		useKernelPython();

		async function createLeasedRuntime(h: Harness, agentDir: string) {
			const services = await createAgentSessionServices({
				cwd: h.sessionManager.getCwd(),
				agentDir,
				authStorage: h.authStorage,
				modelRegistry: h.session.modelRegistry,
				resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true },
			});
			return createAgentSessionRuntime(
				async () => ({
					session: h.session,
					services,
					diagnostics: services.diagnostics,
					extensionsResult: services.resourceLoader.getExtensions(),
				}),
				{ cwd: services.cwd, agentDir, sessionManager: h.sessionManager },
			);
		}

		it("keeps the transcript lease through the pre-reload Python save and exit (peterkc/prime-agent#634)", async () => {
			vi.stubEnv(SESSION_LEASES_ENABLED_ENV, "1");
			vi.stubEnv("PI_OFFLINE", "1");
			const h = await createHarness({ persistSession: true });
			harnesses.push(h);
			h.sessionManager.flushNow();
			const sessionFile = h.sessionManager.getSessionFile();
			const artifacts = h.sessionManager.getSessionArtifactDir();
			if (!sessionFile || !artifacts) throw new Error("Expected a persistent session");
			const lock = `${sessionFile}.lock`;
			const payload = join(artifacts, "kernel-state.dill");
			const owner = await createLeasedRuntime(h, h.tempDir);
			const server = createServer();
			let gate: Socket | undefined;
			let oldChild: ChildProcess | undefined;
			let reopened: Awaited<ReturnType<typeof createLeasedRuntime>> | undefined;
			try {
				expect(existsSync(lock)).toBe(true);
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				const writer = await (owner.session as unknown as KernelSession)._ipythonKernelProvisioner.ensure();
				oldChild = (writer as unknown as { child: ChildProcess }).child;
				expect(await writer.execute("value = 41")).toMatchObject({ status: "ok" });
				expect(await writer.snapshotState()).toMatchObject({ saved: expect.arrayContaining(["value"]) });
				const priorPayload = readFileSync(payload);
				const atExit = once(oldChild, "exit", { signal: AbortSignal.timeout(10_000) }).then(([code, signal]) => ({
					code,
					signal,
					lockHeld: existsSync(lock),
					snapshotPublished: !readFileSync(payload).equals(priorPayload),
				}));
				void atExit.catch(() => undefined);
				const listening = once(server, "listening");
				server.listen(0, "127.0.0.1");
				await listening;
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("Expected a TCP listening address");
				const installBarrier = `import os as _os
import socket as _socket
_replace = _os.replace

def _gated_replace(src, dst):
    if dst == ${JSON.stringify(payload)}:
        with _socket.create_connection(('127.0.0.1', ${address.port})) as stream:
            if stream.recv(1) != b'!':
                raise OSError('snapshot barrier closed')
    return _replace(src, dst)

_os.replace = _gated_replace
value = 42`;
				expect(await writer.execute(installBarrier)).toMatchObject({ status: "ok" });
				const connected = once(server, "connection", { signal: AbortSignal.timeout(10_000) });
				void connected.catch(() => undefined);
				await owner.session.reload();
				const closing = owner.dispose();
				void closing.catch(() => undefined);
				[gate] = (await connected) as [Socket];
				expect(readFileSync(payload)).toEqual(priorPayload);
				expect(existsSync(lock)).toBe(true);
				gate.end("!");
				await closing;
				expect(oldChild.exitCode).toBe(0);
				await expect(atExit).resolves.toEqual({ code: 0, signal: null, lockHeld: true, snapshotPublished: true });
				expect(existsSync(lock)).toBe(false);

				const resume = await createHarness({ existingSessionFile: sessionFile });
				harnesses.push(resume);
				reopened = await createLeasedRuntime(resume, h.tempDir);
				const reader = await (reopened.session as unknown as KernelSession)._ipythonKernelProvisioner.ensure();
				expect(await reader.execute("print(value)")).toMatchObject({ status: "ok", stdout: "42\n" });
			} finally {
				gate?.destroy();
				try {
					if (oldChild && oldChild.exitCode === null && oldChild.signalCode === null) {
						const exited = once(oldChild, "exit");
						oldChild.kill("SIGKILL");
						await exited;
					}
					await reopened?.dispose();
					await owner.dispose();
				} finally {
					if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
					vi.useRealTimers();
				}
			}
		});

		it("TM-04 reports automatic reload, extension errors, and an unsaveable kernel value", async () => {
			const root = mkdtempSync(join(tmpdir(), "reload-notice-"));
			roots.push(root);
			const loader = makeLoader(root, () => {
				throw new Error("bad extension fixture");
			});
			await loader.reload();
			const h = await createHarness({ resourceLoader: loader, persistSession: true });
			harnesses.push(h);
			const internals = h.session as unknown as KernelSession;
			try {
				const kernel = await internals._ipythonKernelProvisioner.ensure();
				expect((await kernel.execute("kept = 42\ngen = (n for n in range(3))")).status).toBe("ok");
				const snapshot = await kernel.snapshotState();
				expect(snapshot!.skipped.map((value) => value.name)).toContain("gen");
				expect(await h.session.autoReload({ changedAreas: ["skills", "context files"], isIdle: () => true })).toBe(
					"reloaded",
				);
				await internals._ipythonKernelProvisioner.ensure();
				const notices = h.session.messages.filter(
					(m) => m.role === "custom" && m.customType === "runtime-auto-reload",
				);
				expect(notices).toHaveLength(1);
				expect(getMessageText(notices[0])).toContain("skills, context files");
				expect(getMessageText(notices[0])).toContain("Python kernel restarted");
				expect(getMessageText(notices[0])).toContain("bad extension fixture");
				const pending = h.session.getPendingNextTurnMessageSnapshots();
				expect(pending.map(getMessageText).join("\n")).toContain("gen");
			} finally {
				await internals._ipythonKernelProvisioner.dispose();
			}
		});
	});

	describe("regression #393: canonical direct tool order", () => {
		function makeTool(name: string) {
			return {
				name,
				label: name,
				description: `Tool ${name}`,
				promptGuidelines: [`Guideline for ${name}.`],
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text" as const, text: "ok" }], details: {} };
				},
			};
		}

		async function captureRequest(h: Harness) {
			let captured: { toolsJson: string; toolNames: string[]; systemPrompt: string } | undefined;
			h.setResponses([
				(context) => {
					captured = {
						toolsJson: JSON.stringify(context.tools ?? []),
						toolNames: (context.tools ?? []).map((t) => t.name),
						systemPrompt: context.systemPrompt ?? "",
					};
					return fauxAssistantMessage("ok");
				},
			]);
			await h.session.prompt("ping");
			await h.session.waitForIdle();
			return captured!;
		}

		it("sorts active tools by code point and keeps request tools and systemPrompt byte-identical across reload, add and toggle", async () => {
			const root = mkdtempSync(join(tmpdir(), "tool-order-reload-"));
			roots.push(root);
			let reverse = false;
			const loader = makeLoader(root, (pi) => {
				const names = reverse ? ["tool_a", "tool_z", "tool_m", "tool_B"] : ["tool_z", "tool_B", "tool_m", "tool_a"];
				for (const name of names) pi.registerTool(makeTool(name));
				pi.on("session_start", () => {
					pi.registerTool(makeTool("ask_jev"));
				});
			});
			await loader.reload();
			const h = await createHarness({ tools: [], resourceLoader: loader, settings: { codemode: false } });
			harnesses.push(h);
			await h.session.bindExtensions({ shutdownHandler: () => {} });
			h.session.setActiveToolsByName(["tool_z", "tool_a", "tool_B", "ask_jev"]);

			const before = await captureRequest(h);
			expect(before.toolNames).toEqual(["ask_jev", "tool_B", "tool_a", "tool_z"]);

			reverse = true;
			const api = getApiProvider(h.faux.api)!;
			await h.session.reload();
			registerApiProvider(api);
			h.session.setActiveToolsByName(h.session.getActiveToolNames().filter((n) => n !== "tool_m"));
			const afterReload = await captureRequest(h);
			expect(afterReload.toolsJson).toBe(before.toolsJson);
			expect(afterReload.systemPrompt).toBe(before.systemPrompt);

			// Adding a tool inserts only at its canonical slot; toggling off and back on restores exact bytes.
			h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "tool_m"]);
			const withAdded = await captureRequest(h);
			expect(withAdded.toolNames).toEqual(["ask_jev", "tool_B", "tool_a", "tool_m", "tool_z"]);
			h.session.setActiveToolsByName(h.session.getActiveToolNames().filter((n) => n !== "tool_a"));
			h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "tool_a"]);
			const restored = await captureRequest(h);
			expect(restored.toolsJson).toBe(withAdded.toolsJson);
			expect(restored.systemPrompt).toBe(withAdded.systemPrompt);
		});

		it("keeps context.tools in canonical order when _ensureGoalRuntimeActive inserts ipython", async () => {
			const root = mkdtempSync(join(tmpdir(), "tool-order-goal-"));
			roots.push(root);
			const loader = makeLoader(root, (pi) => {
				for (const name of ["tool_z", "tool_a"]) pi.registerTool(makeTool(name));
			});
			await loader.reload();
			const h = await createHarness({ resourceLoader: loader, settings: { codemode: false } });
			harnesses.push(h);
			h.session.setActiveToolsByName(["tool_z", "tool_a"]);
			const context = {
				systemPrompt: h.session.systemPrompt,
				messages: [],
				tools: [...h.session.agent.state.tools],
			};
			(h.session as unknown as { _ensureGoalRuntimeActive(ctx?: typeof context): void })._ensureGoalRuntimeActive(
				context,
			);
			expect(context.tools.map((t) => t.name)).toEqual(["ipython", "tool_a", "tool_z"]);
			expect(h.session.getActiveToolNames()).toEqual(["ipython", "tool_a", "tool_z"]);
		});
	});
});
