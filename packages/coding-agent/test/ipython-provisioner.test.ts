import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	cleanupSessionResources,
	fauxAssistantMessage,
	fauxToolCall,
	type ImageContent,
	type TextContent,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import observationPack from "../src/core/extensions/builtin/observation-pack.js";
import type { ExtensionFactory, ExtensionToolContext } from "../src/core/extensions/types.js";
import type { KernelBootstrapProgressHandler } from "../src/core/kernel/bootstrap.js";
import {
	ATTACHMENT_DISPLAY_MIME,
	createDeferred,
	type ExecuteResult,
	isRecord,
	KernelBusyAfterInterruptError,
	type KernelClient,
	MAX_ATTACHMENT_DATA_CHARS,
	ReplKernelManager,
} from "../src/core/kernel/index.js";
import * as KernelShared from "../src/core/kernel/shared.js";
import { loadEntriesFromFile } from "../src/core/session-manager.js";
import type { Settings } from "../src/core/settings-manager.js";
import { createIpythonToolDefinition, IpythonKernelProvisioner } from "../src/core/tools/ipython.js";

import { createHarness, type Harness } from "./suite/harness.js";

const archiveCap = vi.hoisted(() => 70_000);
vi.mock("../src/core/kernel/shared.js", async (importOriginal) => ({
	...(await importOriginal<typeof KernelShared>()),
	MAX_ARCHIVE_STREAM_CHARS: archiveCap,
}));

let tempDir = "";

function writeFakePython(opts: { sleepSeconds?: number } = {}): { python: string; countRuns: () => number } {
	const python = join(tempDir, "python");
	const countFile = join(tempDir, "runs");
	writeFileSync(
		python,
		[
			"#!/bin/sh",
			`echo run >> "${countFile}"`,
			...(opts.sleepSeconds ? [`sleep ${opts.sleepSeconds}`] : []),
			"exit 42",
			"",
		].join("\n"),
	);
	chmodSync(python, 0o755);
	const countRuns = () => {
		try {
			return readFileSync(countFile, "utf8").split("\n").filter(Boolean).length;
		} catch {
			return 0;
		}
	};
	return { python, countRuns };
}

function okExecuteResult(): ExecuteResult {
	return { stdout: "ok", stderr: "", status: "ok", durationMs: 1 };
}

function createBusyKernelContext(
	select: (title: string, options: string[]) => Promise<string | undefined>,
	options: { throwWorkingMessage?: boolean } = {},
): {
	ctx: ExtensionToolContext;
	setWorkingMessage: ReturnType<typeof vi.fn>;
} {
	const setWorkingMessage = vi.fn(() => {
		if (options.throwWorkingMessage) {
			throw new Error("stale UI context");
		}
	});
	const ctx = {
		hasUI: true,
		ui: {
			select,
			setWorkingMessage,
		},
	} as unknown as ExtensionToolContext;
	return { ctx, setWorkingMessage };
}

function writeFakeReplRuntime(
	markerPath: string,
	options: {
		gatedExecute?: { startedPath: string; gatePath: string };
		scratchIndex?: { index_status?: string; entries: string[][]; total: number };
	} = {},
): string {
	const python = join(tempDir, "python-repl");
	const scratchIndex = options.scratchIndex ?? { index_status: "ok", entries: [["rows", "input data"]], total: 1 };
	const refuse = `emit({ event: "error", id: request.id, ename: "RuntimeError", evalue: "bootstrap refused", traceback: [] });
		emit({ event: "done", id: request.id, status: "error" });`;
	const executeBranch = options.gatedExecute
		? `fs.writeFileSync(${JSON.stringify(options.gatedExecute.startedPath)}, "1");
		const gate = setInterval(() => {
			if (!fs.existsSync(${JSON.stringify(options.gatedExecute.gatePath)})) return;
			clearInterval(gate);
			${refuse}
		}, 10);`
		: refuse;
	writeFileSync(
		python,
		`#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "ready", protocol: 3, python: process.version });
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
	const request = JSON.parse(line);
	if (request.type === "read_scratch_index") {
		emit({ event: "done", id: request.id, status: "ok", ...${JSON.stringify(scratchIndex)} });
		return;
	}
	if (request.type === "restore") {
		emit({ event: "done", id: request.id, status: "ok", restored: [], failed: [] });
		return;
	}
	if (request.type === "snapshot") {
		setTimeout(() => {
			fs.writeFileSync(${JSON.stringify(markerPath)}, "1");
			emit({ event: "done", id: request.id, status: "ok", saved: [], skipped: [], bytes: 0 });
		}, 150);
		return;
	}
	if (request.type === "execute") {
		${executeBranch}
		return;
	}
	if (request.type === "shutdown") {
		emit({ event: "done", id: request.id, status: "ok" });
		process.exit(0);
	}
});
`,
	);
	chmodSync(python, 0o755);
	return python;
}

describe("IpythonKernelProvisioner", () => {
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "prime-agent-provisioner-"));
	});

	afterEach(() => {
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	it("does not surface a failed startup before the kernel's final snapshot flush finished", async () => {
		const marker = join(tempDir, "snapshot-flushed");
		const snapshotDir = join(tempDir, "snapshots");
		mkdirSync(snapshotDir, { recursive: true });
		const python = writeFakeReplRuntime(marker);
		const provisioner = new IpythonKernelProvisioner(tempDir, { python, snapshotDir });
		try {
			await expect(provisioner.ensure()).rejects.toThrow(/Failed to initialize rlm runtime/);
			// The failed kernel's teardown (final snapshot flush included) completed
			// before the failure surfaced, so a replacement provisioner gated on this
			// one cannot race the still-flushing kernel over the same snapshot files.
			expect(existsSync(marker)).toBe(true);
		} finally {
			await provisioner.dispose();
		}
	});

	it("memoizes concurrent ensure() calls into one startup", async () => {
		const { python, countRuns } = writeFakePython();
		const provisioner = new IpythonKernelProvisioner(tempDir, { python });

		const [a, b] = await Promise.allSettled([provisioner.ensure(), provisioner.ensure()]);
		expect(a.status).toBe("rejected");
		expect(b.status).toBe("rejected");
		expect(countRuns()).toBe(1);
	});

	it("retries after a failed startup instead of caching the rejection", async () => {
		const { python, countRuns } = writeFakePython();
		const provisioner = new IpythonKernelProvisioner(tempDir, { python });

		await expect(provisioner.ensure()).rejects.toThrow(/Kernel exited before ready/);
		await expect(provisioner.ensure()).rejects.toThrow(/Kernel exited before ready/);
		expect(countRuns()).toBe(2);
	});

	it("prewarm() swallows the failure and the next ensure() starts fresh", async () => {
		const { python, countRuns } = writeFakePython();
		const provisioner = new IpythonKernelProvisioner(tempDir, { python });

		provisioner.prewarm();
		expect(provisioner.manager).toBeUndefined();

		// Once the prewarm startup settles, ensure() must launch a second attempt.
		await vi.waitFor(async () => {
			await expect(provisioner.ensure()).rejects.toThrow();
			expect(countRuns()).toBeGreaterThanOrEqual(2);
		});
	});

	it("replays the current startup stage to listeners attaching mid-flight", async () => {
		const { python } = writeFakePython({ sleepSeconds: 1 });
		const provisioner = new IpythonKernelProvisioner(tempDir, { python });

		provisioner.prewarm();
		const messages: string[] = [];
		const joined = provisioner.ensure((message) => messages.push(message));
		expect(messages).toContain("Starting Python kernel...");
		await expect(joined).rejects.toThrow();
	});

	it("dispose() settles a startup that is still in flight", async () => {
		const { python } = writeFakePython();
		const provisioner = new IpythonKernelProvisioner(tempDir, { python });

		provisioner.prewarm();
		await provisioner.dispose();
		expect(provisioner.manager).toBeUndefined();
	});

	it.each([false, true])(
		"rejects ensure and silently ignores prewarm after disposal (pending gate: %s)",
		async (pending) => {
			const gate = pending ? createDeferred<void>() : undefined;
			const start = vi
				.spyOn(ReplKernelManager.prototype, "start")
				.mockRejectedValue(new Error("Unexpected kernel start"));
			const warn = vi.spyOn(console, "warn");
			const error = vi.spyOn(console, "error");
			const provisioner = new IpythonKernelProvisioner(tempDir, { readyGate: gate?.promise });
			const disposal = provisioner.dispose();
			try {
				await expect(provisioner.ensure()).rejects.toThrow(/aborted/i);
				provisioner.prewarm();
				// Drain the fire-and-forget rejection without attaching a test handler to it.
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(start).not.toHaveBeenCalled();
				expect(warn).not.toHaveBeenCalled();
				expect(error).not.toHaveBeenCalled();
			} finally {
				gate?.resolve();
				start.mockRestore();
				warn.mockRestore();
				error.mockRestore();
				await disposal;
			}
		},
	);

	it("skips the snapshot when dispose({ snapshot: false }) aborts a startup in flight", async () => {
		const marker = join(tempDir, "snapshot-flushed");
		const executeStarted = join(tempDir, "execute-started");
		const executeGate = join(tempDir, "execute-gate");
		const snapshotDir = join(tempDir, "snapshots");
		mkdirSync(snapshotDir, { recursive: true });
		const python = writeFakeReplRuntime(marker, {
			gatedExecute: { startedPath: executeStarted, gatePath: executeGate },
		});
		const provisioner = new IpythonKernelProvisioner(tempDir, { python, snapshotDir });

		const started = provisioner.ensure().catch(() => undefined);
		await vi.waitFor(() => expect(existsSync(executeStarted)).toBe(true));
		const disposed = provisioner.dispose({ snapshot: false });
		writeFileSync(executeGate, "1");
		await Promise.all([disposed, started]);
		expect(existsSync(marker)).toBe(false);
	});

	it("dispose({ snapshot: false }) skips the kernel's final snapshot flush", async () => {
		const { python } = writeFakePython();
		const provisioner = new IpythonKernelProvisioner(tempDir, { python });
		const shutdown = vi.fn(async () => {});
		Reflect.set(provisioner, "managerPromise", Promise.resolve({ shutdown }));

		await provisioner.dispose({ snapshot: false });
		expect(shutdown).toHaveBeenCalledWith({ snapshot: false, drainHostRequests: true });
	});

	it("dispose() before the boot slot prevents the kernel from spawning", async () => {
		const { python, countRuns } = writeFakePython();
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const provisioner = new IpythonKernelProvisioner(tempDir, { python, readyGate: gate });

		const started = provisioner.ensure().catch(() => {});
		const disposed = provisioner.dispose(); // aborts while the boot waits on readyGate
		release();
		await Promise.all([started, disposed]);
		expect(countRuns()).toBe(0); // disposed boot must never spawn a kernel
	});

	it("aborts pending startup immediately and still waits for a rejected predecessor (peterkc/prime-agent#634)", async () => {
		const previousDispose = createDeferred<void>();
		const provisioner = new IpythonKernelProvisioner(tempDir, { readyGate: previousDispose.promise });
		let startupError: unknown;
		const starting = provisioner.ensure().catch((error: unknown) => {
			startupError = error;
		});
		let closed = false;
		const closing = provisioner.dispose().then(() => {
			closed = true;
		});
		vi.useFakeTimers();
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(startupError).toEqual(new Error("Python execution aborted"));
			expect(closed).toBe(false);
		} finally {
			previousDispose.reject(new Error("old kernel teardown failed"));
			try {
				await Promise.all([starting, closing]);
			} finally {
				vi.useRealTimers();
			}
		}
	});

	it("joins a second dispose to the first shutdown and keeps its snapshot option (peterkc/prime-agent#634)", async () => {
		const provisioner = new IpythonKernelProvisioner(tempDir);
		const saving = createDeferred<void>();
		const finishSave = createDeferred<void>();
		const shutdown = vi.fn(async () => {
			saving.resolve();
			await finishSave.promise;
		});
		Reflect.set(provisioner, "managerPromise", Promise.resolve({ shutdown }));
		const first = provisioner.dispose();
		let secondDone = false;
		const second = provisioner.dispose({ snapshot: false }).then(() => {
			secondDone = true;
		});
		try {
			await saving.promise;
			expect(secondDone).toBe(false);
			expect(shutdown).toHaveBeenCalledExactlyOnceWith({ snapshot: true, drainHostRequests: true });
		} finally {
			finishSave.resolve();
			await Promise.all([first, second]);
		}
	});

	it("disposes an unused provisioner immediately without a predecessor (peterkc/prime-agent#634)", async () => {
		const provisioner = new IpythonKernelProvisioner(tempDir);
		let closed = false;
		const closing = provisioner.dispose().then(() => {
			closed = true;
		});
		await Promise.resolve();
		expect(closed).toBe(true);
		await closing;
	});

	it("aborting the startup owner before the boot slot prevents the kernel from spawning", async () => {
		const { python, countRuns } = writeFakePython();
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const provisioner = new IpythonKernelProvisioner(tempDir, { python, readyGate: gate });
		const controller = new AbortController();

		const started = provisioner.ensure(undefined, controller.signal);
		controller.abort();
		await expect(started).rejects.toThrow("Python execution aborted");
		release();
		await new Promise((r) => setTimeout(r, 50));

		expect(countRuns()).toBe(0);
		expect(provisioner.manager).toBeUndefined();
	});

	it("waits for readyGate before starting the kernel", async () => {
		const { python, countRuns } = writeFakePython();
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const provisioner = new IpythonKernelProvisioner(tempDir, { python, readyGate: gate });

		const started = provisioner.ensure().catch(() => {});
		await new Promise((r) => setTimeout(r, 50));
		expect(countRuns()).toBe(0); // gated: must not spawn the kernel yet

		release();
		await started;
		expect(countRuns()).toBe(1);
	});

	it("reads bounded scratch_index entries over the kernel protocol", async () => {
		const manager = new ReplKernelManager({ cwd: tempDir, python: writeFakeReplRuntime(join(tempDir, "snapshot")) });
		try {
			await manager.start();
			expect(await manager.readScratchIndex()).toEqual({
				status: "ok",
				entries: [["rows", "input data"]],
				total: 1,
			});
		} finally {
			await manager.shutdown({ snapshot: false });
		}
	});

	it.each([
		{
			name: "ignored",
			index_status: "ignored",
			entries: [],
			total: 0,
			expected: { status: "ignored", entries: [], total: 0 },
		},
		{ name: "unknown status", index_status: "unknown", entries: [], total: 0, expected: null },
		{ name: "missing status", entries: [], total: 0, expected: null },
		{
			name: "ignored with entries",
			index_status: "ignored",
			entries: [["rows", "input data"]],
			total: 1,
			expected: null,
		},
	])(
		"peterkc/prime-agent#288: validates scratch_index replies: $name",
		async ({ name: _name, expected, ...scratchIndex }) => {
			const python = writeFakeReplRuntime(join(tempDir, "snapshot"), { scratchIndex });
			const manager = new ReplKernelManager({ cwd: tempDir, python });
			try {
				await manager.start();
				expect(await manager.readScratchIndex()).toEqual(expected);
			} finally {
				await manager.shutdown({ snapshot: false });
			}
		},
	);

	it("namespace maintenance returns null when no kernel is running", async () => {
		const provisioner = new IpythonKernelProvisioner(tempDir, {});
		expect(await provisioner.listNamespaceNames()).toBeNull();
		expect(await provisioner.readScratchIndex()).toBeNull();
		expect(await provisioner.pruneOversizedVariables()).toBeNull();
	});

	it("does not dispose a running kernel when an ensure caller is aborted", async () => {
		const provisioner = new IpythonKernelProvisioner(tempDir, {});
		const dispose = vi.fn(async () => {});
		const manager = { dispose, isRunning: true } as unknown as KernelClient;
		Object.assign(
			provisioner as unknown as {
				managerPromise: Promise<KernelClient>;
				startedManager: KernelClient;
			},
			{
				managerPromise: Promise.resolve(manager),
				startedManager: manager,
			},
		);
		const controller = new AbortController();
		controller.abort();

		await expect(provisioner.ensure(undefined, controller.signal)).rejects.toThrow("Python execution aborted");
		expect(dispose).not.toHaveBeenCalled();
		expect(provisioner.manager).toBe(manager);
	});

	function primeKernelMemo(provisioner: IpythonKernelProvisioner, manager: KernelClient) {
		Object.assign(provisioner as unknown as { managerPromise: Promise<KernelClient>; startedManager: KernelClient }, {
			managerPromise: Promise.resolve(manager),
			startedManager: manager,
		});
	}

	it("drops a dead kernel memo so ensure() restarts instead of reusing it", async () => {
		const { python, countRuns } = writeFakePython();
		const provisioner = new IpythonKernelProvisioner(tempDir, { python });
		primeKernelMemo(provisioner, { isRunning: false, isDefunct: true } as unknown as KernelClient);

		await expect(provisioner.ensure()).rejects.toThrow(/Kernel exited before ready/);
		expect(countRuns()).toBe(1);
	});

	it("keeps the memo for a kernel that is repairing itself, not defunct", async () => {
		const { countRuns } = writeFakePython();
		const provisioner = new IpythonKernelProvisioner(tempDir, {});
		const repairing = { isRunning: false, isDefunct: false } as unknown as KernelClient;
		primeKernelMemo(provisioner, repairing);

		// A second provisioner kernel during protocol repair would split the snapshot dir.
		await expect(provisioner.ensure()).resolves.toBe(repairing);
		expect(countRuns()).toBe(0);
	});

	it("removes startup progress listeners when an ensure caller is aborted", async () => {
		const provisioner = new IpythonKernelProvisioner(tempDir, {});
		Object.assign(
			provisioner as unknown as {
				managerPromise: Promise<KernelClient>;
			},
			{
				managerPromise: new Promise<KernelClient>(() => {}),
			},
		);
		const controller = new AbortController();
		const onProgress = vi.fn();

		const ensurePromise = provisioner.ensure(onProgress, controller.signal).catch(() => undefined);
		controller.abort();
		await ensurePromise;

		const internals = provisioner as unknown as {
			startupListeners: Set<KernelBootstrapProgressHandler>;
		};
		expect(internals.startupListeners.has(onProgress)).toBe(false);
	});

	it("surfaces backgroundOutput in details without changing model content", async () => {
		const execute = vi
			.fn<KernelClient["execute"]>()
			.mockResolvedValueOnce({ ...okExecuteResult(), backgroundOutput: "bg-line" });
		const manager = { execute } as unknown as KernelClient;
		const ensure = vi.fn(async () => manager);
		const kill = vi.fn(async () => {});
		const provisioner = { ensure, kill } as unknown as IpythonKernelProvisioner;
		const tool = createIpythonToolDefinition(tempDir, { provisioner });

		const result = await tool.execute(
			"tool-call",
			{ code: "x = 1" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);

		expect(result.details.backgroundOutput).toBe("bg-line");
		expect(result.content).toEqual([{ type: "text", text: "ok\n[background output (unattributed)]\nbg-line" }]);
	});

	it("lets the user wait when an interrupted kernel is still busy", async () => {
		const execute = vi
			.fn<KernelClient["execute"]>()
			.mockRejectedValueOnce(new KernelBusyAfterInterruptError())
			.mockResolvedValueOnce(okExecuteResult());
		const manager = { execute } as unknown as KernelClient;
		const ensure = vi.fn(async () => manager);
		const kill = vi.fn(async () => {});
		const provisioner = { ensure, kill } as unknown as IpythonKernelProvisioner;
		const select = vi.fn(async () => "Wait and preserve state");
		const { ctx, setWorkingMessage } = createBusyKernelContext(select, { throwWorkingMessage: true });
		const tool = createIpythonToolDefinition(tempDir, { provisioner });

		const result = await tool.execute("tool-call", { code: "x = 1" }, undefined, undefined, ctx);

		expect(result.details.status).toBe("ok");
		expect(result.details.kernelRestarted).toBe(false);
		expect(ensure).toHaveBeenCalledTimes(2);
		expect(kill).not.toHaveBeenCalled();
		expect(select).toHaveBeenCalledWith(
			expect.stringContaining("previous cell has not stopped"),
			["Wait and preserve state", "Kill kernel and restart"],
			{
				signal: undefined,
			},
		);
		expect(setWorkingMessage).toHaveBeenCalledWith("Waiting for Python kernel...");
		expect(setWorkingMessage).toHaveBeenLastCalledWith(undefined);
	});

	it.each(["replacement restores", "replacement fails to restore"] as const)(
		"reports only the replacement's restore failure after a busy kernel restarts: %s",
		async (mode) => {
			const oldNotice = "The previous kernel failed to restore.";
			const newNotice = "The replacement kernel failed to restore.";
			const busyManager = {
				execute: vi.fn<KernelClient["execute"]>().mockRejectedValueOnce(new KernelBusyAfterInterruptError()),
				takeIdleRestoreNotice: vi.fn().mockReturnValueOnce(oldNotice),
			} as unknown as KernelClient;
			const freshManager = {
				execute: vi.fn<KernelClient["execute"]>().mockResolvedValueOnce(okExecuteResult()),
				takeIdleRestoreNotice: vi
					.fn()
					.mockReturnValueOnce(mode === "replacement fails to restore" ? newNotice : undefined),
			} as unknown as KernelClient;
			const ensure = vi.fn(async () => {
				return ensure.mock.calls.length === 1 ? busyManager : freshManager;
			});
			const kill = vi.fn(async () => {});
			const provisioner = {
				ensure,
				kill,
				get manager() {
					return freshManager;
				},
			} as unknown as IpythonKernelProvisioner;
			const select = vi.fn(async () => "Kill kernel and restart");
			const { ctx, setWorkingMessage } = createBusyKernelContext(select, { throwWorkingMessage: true });
			const tool = createIpythonToolDefinition(tempDir, { provisioner });

			const result = await tool.execute("tool-call", { code: "x = 1" }, undefined, undefined, ctx);
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";

			expect(result.details.status).toBe("ok");
			expect(result.details.kernelRestarted).toBe(true);
			expect(text).toContain("<ipython_kernel_reset>");
			expect(text).toContain("Variables, imports, async tasks, and open resources");
			expect(text).toContain("ok");
			expect(text).not.toContain(oldNotice);
			expect(text.split(newNotice)).toHaveLength(mode === "replacement restores" ? 1 : 2);
			expect(ensure).toHaveBeenCalledTimes(2);
			expect(kill).toHaveBeenCalledTimes(1);
			expect(freshManager.execute).toHaveBeenCalledWith("x = 1", expect.objectContaining({ signal: undefined }));
			expect(setWorkingMessage).toHaveBeenCalledWith("Restarting Python kernel...");
			expect(setWorkingMessage).toHaveBeenLastCalledWith(undefined);
		},
	);

	it("keeps the restore notice when an aborted ipython result settles after its grace period", async () => {
		const notice = "The previous Python snapshot was kept.";
		const controller = new AbortController();
		const late = KernelShared.createDeferred<ExecuteResult>();
		const started = KernelShared.createDeferred<void>();
		const manager = {
			execute: vi
				.fn()
				.mockImplementationOnce(() => {
					started.resolve();
					return late.promise;
				})
				.mockResolvedValue(okExecuteResult()),
			takeIdleRestoreNotice: vi.fn().mockReturnValueOnce(notice),
		};
		const provisioner = { ensure: async () => manager, manager } as unknown as IpythonKernelProvisioner;
		const tool = createIpythonToolDefinition(tempDir, { provisioner });
		const run = (signal?: AbortSignal) =>
			tool.execute("call", { code: "pass" }, signal, undefined, {} as ExtensionToolContext);
		vi.useFakeTimers();
		try {
			const first = run(controller.signal);
			await started.promise;
			controller.abort();
			vi.advanceTimersByTime(tool.abortResultGraceMs! + 1);
			late.resolve({ ...okExecuteResult(), status: "aborted" });
			await first;
			const next = await run();
			expect(next.content).toEqual([{ type: "text", text: expect.stringContaining(notice) }]);
			const third = await run();
			expect(third.content).not.toEqual([{ type: "text", text: expect.stringContaining(notice) }]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not delete the on-disk snapshot (the kernel survives compaction)", async () => {
		const snapshotDir = join(tempDir, "artifacts");
		const provisioner = new IpythonKernelProvisioner(tempDir, { snapshotDir });
		const dill = join(snapshotDir, "kernel-state.dill");
		const manifest = join(snapshotDir, "kernel-state.json");
		mkdirSync(snapshotDir, { recursive: true });
		writeFileSync(dill, "payload");
		writeFileSync(manifest, "{}");

		// listing the namespace must never touch the on-disk snapshot
		await provisioner.listNamespaceNames();

		expect(existsSync(dill)).toBe(true);
		expect(existsSync(manifest)).toBe(true);
	});
});

describe("ReplKernelManager session cleanup during startup", () => {
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "prime-agent-kernel-cleanup-"));
	});

	afterEach(() => {
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	it("disposes a kernel that is still booting when its session is cleaned up", async () => {
		const python = join(tempDir, "python");
		// Never emits the ready line - stays in the booting phase until killed.
		writeFileSync(python, ["#!/bin/sh", "sleep 30", ""].join("\n"));
		chmodSync(python, 0o755);
		const sessionId = `provisioner-test-${Date.now()}`;
		const manager = new ReplKernelManager({ python, cwd: tempDir, sessionId });

		try {
			const startup = manager.start();
			cleanupSessionResources(sessionId);
			await expect(startup).rejects.toThrow(/Kernel exited before ready|disposed during startup/);
			expect(manager.isRunning).toBe(false);
		} finally {
			await manager.shutdown({ snapshot: true, drainHostRequests: true });
		}
	});
});

describe("ipython output spill trial", () => {
	const legacyPreview = `${"a".repeat(65_536)}\n[... output truncated at 65536 chars ...]`;
	const largeCell = 'print("a" * 66000 + "TAIL", end="")';
	type TrialSettings = Settings["ipythonOutputSpill"];

	async function runCell(h: Harness, id: string, code: string, observe?: () => void) {
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("ipython", { code }, { id }), { stopReason: "toolUse" }),
			(ctx) => {
				const result = ctx.messages.find((message) => message.role === "toolResult" && message.toolCallId === id);
				if (result?.role === "toolResult") sent = result.content;
				observe?.();
				return fauxAssistantMessage("Done.");
			},
		]);
		let sent: (TextContent | ImageContent)[] | undefined;
		await h.session.prompt("Run the Python cell.");
		if (!sent) throw new Error(`Missing model-facing result for ${id}`);
		return sent;
	}

	function trialEntries(h: Harness, customType?: string) {
		const file = h.sessionManager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		return loadEntriesFromFile(file).filter(
			(entry) =>
				entry.type === "custom" &&
				(customType ? entry.customType === customType : entry.customType.startsWith("ipython-output-")),
		);
	}

	function spillPath(h: Harness, index = 0): string {
		const entry = trialEntries(h, "ipython-output-spill")[index];
		if (entry?.type !== "custom" || !isRecord(entry.data) || typeof entry.data.path !== "string") {
			throw new Error("Missing spill entry");
		}
		return entry.data.path;
	}

	async function withTrial(
		settings: TrialSettings | undefined,
		scenario: (h: Harness, artifactDir: string) => Promise<void>,
		extensions: ExtensionFactory[] = [],
	) {
		const h = await createHarness({
			persistSession: true,
			settings: { ipythonOutputSpill: settings, compaction: { enabled: false }, autoRefine: { enabled: false } },
			extensionFactories: [observationPack, ...extensions],
			models: [{ id: "trial-model", name: "Trial Model", input: ["text", "image"] }],
		});
		try {
			h.sessionManager.appendSessionInfo("fixture-session");
			const dir = h.sessionManager.getSessionArtifactDir();
			if (!dir) throw new Error("Missing session artifact dir");
			await scenario(h, dir);
		} finally {
			try {
				await h.session.disposeAsync({ kernelSnapshot: false });
			} finally {
				h.cleanup();
			}
		}
	}

	it.each([
		["defaults to the legacy result", undefined],
		["keeps the legacy result outside the session list", { enabled: true, sessions: ["other-session"] }],
	])("%s without a file or entry", async (_name, settings) => {
		await withTrial(settings, async (h, dir) => {
			const sent = await runCell(h, "legacy", largeCell);
			expect(JSON.stringify(sent) === JSON.stringify([{ type: "text", text: legacyPreview }])).toBe(true);
			expect(trialEntries(h)).toEqual([]);
			expect(existsSync(join(dir, "ipython-output"))).toBe(false);
		});
	});

	it("leaves output below and at the default cap unchanged", async () => {
		await withTrial({ enabled: true }, async (h, dir) => {
			for (const size of [6143, 6144]) {
				const sent = await runCell(h, `cap-${size}`, `print("x" * ${size}, end="")`);
				expect(sent).toEqual([{ type: "text", text: "x".repeat(size) }]);
			}
			expect(trialEntries(h)).toEqual([]);
			expect(existsSync(join(dir, "ipython-output"))).toBe(false);
		});
	});

	it("spills full text before the first request and replays the stored preview", async () => {
		await withTrial({ enabled: true, sessions: ["fixture-session"] }, async (h, dir) => {
			const stderr = "e".repeat(66_000);
			const repr = `'${"r".repeat(66_000)}'`;
			const code = `import sys\nprint("\u6f22" * 66000, end="")\n_ = sys.stderr.write("e" * 66000)\n"r" * 66000`;
			let bytesAtFirstSend: Buffer | undefined;
			const sent = await runCell(h, "spill", code, () => {
				if (trialEntries(h, "ipython-output-spill").length) bytesAtFirstSend = readFileSync(spillPath(h));
			});
			const path = spillPath(h);
			const full = `${"\u6f22".repeat(66_000)}\n${stderr}\n${repr}`;
			expect(dirname(path)).toBe(join(dir, "ipython-output"));
			expect(bytesAtFirstSend?.equals(Buffer.from(full))).toBe(true);
			expect(sent).toEqual([
				{
					type: "text",
					text: `${full.slice(0, 4608)}\n[Full Python output (${full.length} chars): ${JSON.stringify(path)}. Read it with open(path, encoding="utf-8", newline="") in a Python cell.]\n${full.slice(-1536)}`,
				},
			]);
			expect(trialEntries(h)).toMatchObject([
				{ customType: "ipython-output-spill", data: { id: "spill", path, chars: full.length } },
			]);
			const file = h.sessionManager.getSessionFile();
			if (!file) throw new Error("Missing session file");
			const stored = loadEntriesFromFile(file).find(
				(entry) => entry.type === "message" && entry.message.role === "toolResult",
			);
			expect(stored).toMatchObject({ message: { role: "toolResult", content: sent } });
			const firstKept = h.sessionManager.getBranch().find((entry) => entry.type === "message");
			if (!firstKept) throw new Error("Missing branch message");
			h.sessionManager.appendCompaction("Keep the spilled result", firstKept.id, 30_000);
			let replayed: unknown;
			h.setResponses([
				(ctx) => {
					replayed = ctx.messages.find(
						(message) => message.role === "toolResult" && message.toolCallId === "spill",
					);
					return fauxAssistantMessage("Replay done.");
				},
			]);
			await h.session.prompt("Continue without a cell.");
			expect(replayed).toMatchObject({ content: sent });
		});
	});

	it.each([
		["stdout", 'print("x" * 66000, end="")', "x".repeat(66_000)],
		["stderr", 'import sys\n_ = sys.stderr.write("x" * 66000)', "x".repeat(66_000)],
		["result", '"x" * 66000', `'${"x".repeat(66_000)}'`],
	])("archives all of %s when only that stream exceeds the host cap", async (stream, code, expected) => {
		await withTrial({ enabled: true }, async (h) => {
			await runCell(h, stream, code);
			expect(readFileSync(spillPath(h), "utf8") === expected).toBe(true);
		});
	});

	it("archives host-clipped Unicode output that fits the preview cap in code points", async () => {
		await withTrial({ enabled: true, maxChars: 65_536 }, async (h) => {
			await runCell(h, "unicode-host-cap", 'print(chr(0x1f642) * 33000, end="")');
			expect(readFileSync(spillPath(h), "utf8") === "🙂".repeat(33_000)).toBe(true);
		});
	});

	it("bounds each archive stream, names the cut in the preview and settles the cell", async () => {
		await withTrial({ enabled: true }, async (h) => {
			const code = [
				"import sys",
				`print("a" * ${archiveCap - 1} + chr(0x1f642) + "OUT", end="")`,
				'print("later frame", end="")',
				`_ = sys.stderr.write("b" * ${archiveCap})`,
				'_ = sys.stderr.write("ERR")',
				`"r" * ${archiveCap}`,
			].join("\n");
			const sent = await runCell(h, "cut", code);
			const path = spillPath(h);
			expect(sent).toMatchObject([{ type: "text", text: expect.stringContaining("cut: stdout, stderr, result") }]);
			expect(sent).toMatchObject([{ text: expect.stringContaining(JSON.stringify(path)) }]);
			const body = `${"a".repeat(archiveCap - 1)}\n${"b".repeat(archiveCap)}\n'${"r".repeat(archiveCap - 1)}`;
			const marker = `[Archive cut at ${archiveCap} chars per stream: stdout, stderr, result]`;
			expect(readFileSync(path, "utf8") === `${body}\n${marker}`).toBe(true);
			expect(await runCell(h, "after-cut", 'print("ready", end="")')).toEqual([{ type: "text", text: "ready" }]);
		});
	});

	it("falls back and records an error when the full output source throws", async () => {
		const execute = ReplKernelManager.prototype.execute;
		const spy = vi.spyOn(ReplKernelManager.prototype, "execute").mockImplementation(async function (
			this: ReplKernelManager,
			code,
			opts,
		) {
			const result = await execute.call(this, code, opts);
			if (!result.fullOutput || opts?.toolCallId !== "format-error") return result;
			return {
				...result,
				fullOutput: () => {
					throw new RangeError("archive source failed");
				},
			};
		});
		try {
			await withTrial({ enabled: true }, async (h, dir) => {
				const sent = await runCell(h, "format-error", largeCell);
				expect(JSON.stringify(sent) === JSON.stringify([{ type: "text", text: legacyPreview }])).toBe(true);
				expect(trialEntries(h)).toMatchObject([
					{ customType: "ipython-output-error", data: { id: "format-error", message: "archive source failed" } },
				]);
				expect(existsSync(join(dir, "ipython-output"))).toBe(false);
			});
		} finally {
			spy.mockRestore();
		}
	});

	it("removes the archive and keeps the fallback when the spill entry cannot be saved", async () => {
		await withTrial({ enabled: true }, async (h, dir) => {
			const append = h.sessionManager.appendCustomEntryWithRollback.bind(h.sessionManager);
			const spy = vi.spyOn(h.sessionManager, "appendCustomEntryWithRollback").mockImplementation((type, data) => {
				if (type === "ipython-output-spill") throw new Error("injected spill entry failure");
				return append(type, data);
			});
			try {
				const sent = await runCell(h, "entry-error", largeCell);
				expect(sent).toEqual([{ type: "text", text: legacyPreview }]);
				expect(trialEntries(h)).toMatchObject([
					{
						customType: "ipython-output-error",
						data: { id: "entry-error", message: "injected spill entry failure" },
					},
				]);
				expect(readdirSync(join(dir, "ipython-output"))).toEqual([]);
			} finally {
				spy.mockRestore();
			}
		});
	});

	it("preserves the oversized attachment diagnostic in the archive", async () => {
		await withTrial({ enabled: true }, async (h) => {
			const code = [
				"from rlm import emit",
				`emit({"${ATTACHMENT_DISPLAY_MIME}": {"mime_type": "image/png", "data": "AAAA" * ${Math.floor(MAX_ATTACHMENT_DATA_CHARS / 4) + 1}}})`,
				largeCell,
			].join("\n");
			const sent = await runCell(h, "oversized", code);
			expect(sent).toHaveLength(1);
			const archive = readFileSync(spillPath(h), "utf8");
			expect(archive.endsWith(`TAIL\nattachment dropped: exceeds ${MAX_ATTACHMENT_DATA_CHARS} base64 chars`)).toBe(
				true,
			);
		});
	});

	it("keeps emoji and CJK intact at both cuts", async () => {
		await withTrial({ enabled: true, maxChars: 8 }, async (h) => {
			const full = "abcde\u{1f642}\u6f22hidden\u5b57\u{1f643}z";
			const sent = await runCell(h, "unicode", `print(${JSON.stringify(full)}, end="")`);
			expect(sent).toMatchObject([
				{ type: "text", text: expect.stringMatching(/^abcde\u{1f642}\n[^\n]+\n\u{1f643}z$/u) },
			]);
			expect(readFileSync(spillPath(h)).equals(Buffer.from(full))).toBe(true);
			expect(trialEntries(h)).toMatchObject([{ data: { chars: 16 } }]);
		});
	});

	it("falls back to the legacy result and records an error for a symlink directory", async () => {
		await withTrial({ enabled: true }, async (h, dir) => {
			const outside = join(h.tempDir, "other-output");
			mkdirSync(outside);
			symlinkSync(outside, join(dir, "ipython-output"), "junction");
			const sent = await runCell(h, "refused", largeCell);
			expect(readdirSync(outside)).toEqual([]);
			expect(JSON.stringify(sent) === JSON.stringify([{ type: "text", text: legacyPreview }])).toBe(true);
			expect(trialEntries(h)).toMatchObject([
				{
					customType: "ipython-output-error",
					data: { id: "refused", message: expect.stringContaining("not a regular directory") },
				},
			]);
		});
	});

	it("writes separate files and entries for two large cells", async () => {
		await withTrial({ enabled: true }, async (h) => {
			await runCell(h, "first", 'print("one" * 3000, end="")');
			await runCell(h, "second", 'print("two" * 3000, end="")');
			const first = spillPath(h);
			const second = spillPath(h, 1);
			expect(first).not.toBe(second);
			expect(readFileSync(first, "utf8")).toBe("one".repeat(3000));
			expect(readFileSync(second, "utf8")).toBe("two".repeat(3000));
			expect(trialEntries(h)).toMatchObject([
				{ data: { id: "first", path: first } },
				{ data: { id: "second", path: second } },
			]);
		});
	});

	it("records one re-read per later cell containing a spill path", async () => {
		await withTrial({ enabled: true }, async (h) => {
			await runCell(h, "original", largeCell);
			const path = spillPath(h);
			const quoted = JSON.stringify(path);
			const sent = await runCell(
				h,
				"read",
				`print(open(${quoted}, encoding="utf-8").read()[-4:], end="")\n# ${quoted}`,
			);
			expect(sent).toEqual([{ type: "text", text: "TAIL" }]);
			await runCell(h, "unrelated", 'print("ok")');
			expect(trialEntries(h, "ipython-output-reread")).toMatchObject([{ data: { id: "read", paths: [path] } }]);
		});
	});

	it("redacts registered secrets before preview cuts and disk writes", async () => {
		await withTrial(
			{ enabled: true, maxChars: 12 },
			async (h) => {
				const sent = await runCell(h, "redacted", `print("abc" + "test-only" + "-marker" + "z" * 20, end="")`);
				expect(JSON.stringify(sent)).not.toContain("abctest-o");
				expect(readFileSync(spillPath(h), "utf8")).toBe(`abc[fixture]${"z".repeat(20)}`);
			},
			[(pi) => pi.registerSecretValues([{ label: "fixture", value: "test-only-marker" }])],
		);
	});

	it("keeps image blocks unchanged when spilling accompanying text", async () => {
		await withTrial({ enabled: true, maxChars: 8 }, async (h) => {
			const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
			const emit = `from rlm import emit\nemit({"${ATTACHMENT_DISPLAY_MIME}": {"mime_type": "${image.mimeType}", "data": "${image.data}"}})`;
			const pure = await runCell(h, "image", emit);
			expect(pure.filter((block) => block.type === "image")).toEqual([image]);
			expect(trialEntries(h)).toEqual([]);
			const mixed = await runCell(h, "mixed", `${emit}\nprint("long text here", end="")`);
			expect(mixed.filter((block) => block.type === "image")).toEqual([image]);
			expect(readFileSync(spillPath(h), "utf8")).toBe("long text here");
		});
	});
});
