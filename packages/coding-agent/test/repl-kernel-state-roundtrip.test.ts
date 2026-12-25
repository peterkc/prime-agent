import { type ChildProcess, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveKernelBootConcurrency, withKernelBootPermit } from "../src/core/kernel/boot-gate.js";
import { ReplKernelManager } from "../src/core/kernel/index.js";
import {
	createDeferred,
	KERNEL_SHUTDOWN_TIMEOUT_MS,
	SNAPSHOT_EXECUTION_TIMEOUT_MS,
} from "../src/core/kernel/shared.js";
import { McpManager } from "../src/core/mcp/mcp-manager.js";
import { loadEntriesFromFile, SessionManager } from "../src/core/session-manager.js";
import { createIpythonTool, IpythonKernelProvisioner } from "../src/core/tools/ipython.js";
import { useKernelPython } from "./helpers/kernel-bootstrap-timeout.js";
import { createHarness } from "./suite/harness.js";

vi.mock("node:fs", { spy: true });

describe("repl kernel state snapshot round-trip (real runtime)", { tags: ["kernel-heavy"] }, () => {
	const python = useKernelPython();
	let dir = "";
	let snapshotPath = "";
	let manifestPath = "";

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "prime-agent-repl-roundtrip-"));
		snapshotPath = join(dir, "session.dill");
		manifestPath = join(dir, "session.json");
	});

	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	function newManager(): ReplKernelManager {
		return new ReplKernelManager({
			python: python(),
			cwd: dir,
			snapshot: { path: snapshotPath, manifestPath },
		});
	}

	it("saves picklable names, reports unpicklable ones, then revives them in a fresh runtime", async () => {
		const writer = newManager();
		try {
			await writer.execute("x = 42");
			await writer.execute("df = [1, 2, 3]");
			await writer.execute("def double(n):\n    return n * 2");
			await writer.execute("gen = (n for n in range(3))");

			const snap = await writer.snapshotState();
			expect(snap).not.toBeNull();
			expect(snap?.saved).toEqual(expect.arrayContaining(["x", "df", "double"]));
			expect(snap?.skipped.map((s) => s.name)).toContain("gen");
			expect(existsSync(snapshotPath)).toBe(true);
			expect(existsSync(manifestPath)).toBe(true);
		} finally {
			await writer.shutdown({ snapshot: true, drainHostRequests: true });
		}

		const reader = newManager();
		try {
			const restore = await reader.restoreState();
			expect(restore?.restored).toEqual(expect.arrayContaining(["df", "double", "x"]));
			expect(restore?.failed.map((f) => f.name) ?? []).not.toContain("x");

			const echo = await reader.execute("print(x, double(x), sum(df))");
			expect(echo.stdout.trim()).toBe("42 84 6");
		} finally {
			await reader.shutdown({ snapshot: true, drainHostRequests: true });
		}
	}, 60_000);

	it("treats a missing snapshot as an empty restore (clean start)", async () => {
		const freshDir = mkdtempSync(join(tmpdir(), "prime-agent-repl-state-empty-"));
		const manager = new ReplKernelManager({
			python: python(),
			cwd: freshDir,
			snapshot: { path: join(freshDir, "missing.dill"), manifestPath: join(freshDir, "missing.json") },
		});
		try {
			const restore = await manager.restoreState();
			expect(restore).toEqual({ restored: [], failed: [], path: join(freshDir, "missing.dill") });
		} finally {
			await manager.shutdown({ snapshot: true, drainHostRequests: true });
			rmSync(freshDir, { recursive: true, force: true });
		}
	}, 60_000);

	it("restores a snapshot artifact containing IPython-injected blobs, skipping those names", async () => {
		// Synthesize the artifact shape an IPython-kernel snapshot writes: a dict of
		// dill blobs including In/Out/get_ipython entries.
		const ipythonArtifactDir = mkdtempSync(join(tmpdir(), "prime-agent-repl-ipython-artifact-"));
		const ipythonArtifactPath = join(ipythonArtifactDir, "kernel-state.dill");
		const buildScript = [
			"import dill",
			"dill.settings['recurse'] = True",
			"payload = {",
			"    'kept_number': dill.dumps(41),",
			"    'kept_text': dill.dumps('hello'),",
			"    'In': dill.dumps(['print(1)']),",
			"    'Out': dill.dumps({1: 'x'}),",
			"    'get_ipython': dill.dumps(None),",
			"}",
			`with open(${JSON.stringify(ipythonArtifactPath)}, "wb") as fh:`,
			"    dill.dump(payload, fh)",
		].join("\n");
		const build = spawnSync(python(), ["-c", buildScript], { encoding: "utf8" });
		expect(build.status).toBe(0);

		const manager = new ReplKernelManager({
			python: python(),
			cwd: ipythonArtifactDir,
			snapshot: { path: ipythonArtifactPath, manifestPath: join(ipythonArtifactDir, "kernel-state.json") },
		});
		try {
			const restore = await manager.restoreState();
			expect(restore?.restored).toEqual(["kept_number", "kept_text"]);
			expect(restore?.failed).toEqual([]);
			const echo = await manager.execute("print(kept_number + 1, kept_text, 'In' in dir(), 'Out' in dir())");
			expect(echo.stdout.trim()).toBe("42 hello False False");
		} finally {
			await manager.shutdown({ snapshot: true, drainHostRequests: true });
			rmSync(ipythonArtifactDir, { recursive: true, force: true });
		}
	}, 60_000);

	it("lists live user-defined names, filtering internals and live handles", async () => {
		const listDir = mkdtempSync(join(tmpdir(), "prime-agent-repl-state-list-"));
		const manager = new ReplKernelManager({ python: python(), cwd: listDir });
		try {
			expect(await manager.listNamespaceNames()).toBeNull();
			await manager.execute("alpha = 1\ndef helper(n):\n    return n\n_hidden = 2\nrlm = object()");
			const names = await manager.listNamespaceNames();
			expect(names).toEqual(expect.arrayContaining(["alpha", "helper"]));
			expect(names).not.toContain("_hidden");
			expect(names).not.toContain("rlm");
		} finally {
			await manager.shutdown({ snapshot: true, drainHostRequests: true });
			rmSync(listDir, { recursive: true, force: true });
		}
	}, 60_000);

	it("prunes oversized variables via a compaction snapshot", async () => {
		const boundedDir = mkdtempSync(join(tmpdir(), "prime-agent-repl-state-bounded-"));
		const manager = new ReplKernelManager({
			python: python(),
			cwd: boundedDir,
			snapshot: {
				path: join(boundedDir, "bounded.dill"),
				manifestPath: join(boundedDir, "bounded.json"),
				maxBytes: 10 * 1024,
				maxVariableBytes: 8 * 1024,
			},
		});
		try {
			await manager.execute('small_text = "a" * 100\nlarge_text = "x" * 16_384');
			const snapshot = await manager.snapshotState();
			expect(snapshot?.skipped.map(({ name }) => name)).toContain("large_text");
			expect(snapshot?.saved).toContain("small_text");

			const compacted = await manager.pruneOversizedVariables();
			expect(compacted?.pruned).toEqual(["large_text"]);
			const remaining = await manager.listNamespaceNames();
			expect(remaining).toContain("small_text");
			expect(remaining).not.toContain("large_text");
		} finally {
			await manager.shutdown({ snapshot: true, drainHostRequests: true });
			rmSync(boundedDir, { recursive: true, force: true });
		}
	}, 60_000);

	it("auto-snapshots after a successful execution (debounced)", async () => {
		const autoDir = mkdtempSync(join(tmpdir(), "prime-agent-repl-state-auto-"));
		const autoPath = join(autoDir, "auto.dill");
		const manager = new ReplKernelManager({
			python: python(),
			cwd: autoDir,
			snapshot: { path: autoPath, manifestPath: join(autoDir, "auto.json"), debounceMs: 50 },
		});
		try {
			await manager.execute("auto_var = 'persisted'");
			await expect.poll(() => existsSync(autoPath), { timeout: 10_000 }).toBe(true);
		} finally {
			await manager.shutdown({ snapshot: true, drainHostRequests: true });
			rmSync(autoDir, { recursive: true, force: true });
		}
	}, 60_000);

	it("skips the post-restore auto-snapshot when nothing changed, and snapshots again after a user cell", async () => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-debounce-"));
		const { payload: snapshotPath, manifest: manifestPath } = openSnapshot(snapshotDir);
		const reader = new ReplKernelManager({
			python: python(),
			cwd: snapshotDir,
			snapshot: { path: snapshotPath, manifestPath, debounceMs: 50 },
		});
		try {
			await seedSnapshot(snapshotDir, "restored_var = 'from-disk'");
			expect((await reader.restoreState())?.restored).toContain("restored_var");
			vi.useFakeTimers();
			// Production order: the execute schedules the debounced snapshot, then the arm.
			await reader.execute("pass", { internal: true });
			reader.markRestoredNamespaceFresh();
			const statBefore = statSync(manifestPath);
			await vi.advanceTimersByTimeAsync(300);
			// A capture the debounce enqueued anyway would settle ahead of this request.
			await reader.listNamespaceNames();
			expect(statSync(manifestPath).mtimeMs).toBe(statBefore.mtimeMs);
			expect(statSync(manifestPath).size).toBe(statBefore.size);

			await reader.execute("user_var = 7");
			await vi.advanceTimersByTimeAsync(300);
			await reader.listNamespaceNames();
			const manifestAfter = JSON.parse(readFileSync(manifestPath, "utf8")) as { savedNames: string[] };
			expect(manifestAfter.savedNames).toEqual(expect.arrayContaining(["restored_var", "user_var"]));

			// A failed restore blocks a debounced write even after the one-shot startup skip is consumed.
			writeFileSync(snapshotPath, "not-a-snapshot");
			expect(await reader.restoreState()).toBeNull();
			await reader.execute("pass", { internal: true });
			await vi.advanceTimersByTimeAsync(300);
			await reader.listNamespaceNames();
			expect(readFileSync(snapshotPath, "utf8")).toBe("not-a-snapshot");
		} finally {
			vi.useRealTimers();
			await reader.shutdown({ snapshot: true, drainHostRequests: true });
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it("keeps the on-disk payload when a restore failed or timed out and the kernel shuts down (PR 2478)", async () => {
		const failDir = mkdtempSync(join(tmpdir(), "prime-agent-repl-restore-fail-"));
		const failPath = join(failDir, "session.dill");
		const manager = new ReplKernelManager({
			python: python(),
			cwd: failDir,
			snapshot: { path: failPath, manifestPath: join(failDir, "session.json") },
		});
		try {
			// An unloadable payload takes the same failed-restore branch as a timeout.
			writeFileSync(failPath, "not-a-snapshot");
			expect(await manager.restoreState()).toBeNull();
			await manager.shutdown({ snapshot: true, drainHostRequests: true });
			expect(readFileSync(failPath, "utf8")).toBe("not-a-snapshot");
			expect(existsSync(join(failDir, "session.json"))).toBe(false);
		} finally {
			rmSync(failDir, { recursive: true, force: true });
		}
	});

	function restorableValue(value: number): string {
		return `def _load():
    import asyncio
    import os
    import socket
    from pathlib import Path
    gate = Path('.restore-gate')
    if gate.exists():
        with socket.create_connection(('127.0.0.1', int(gate.read_text()))) as connection:
            connection.recv(1)
    fail_once = Path('.fail-restore-once')
    if fail_once.exists():
        fail_once.unlink()
        raise asyncio.CancelledError('test cancelled first restore')
    if os.environ.get('TEST_PARTIAL_PYTHON_RESTORE') == '1':
        raise MemoryError('test failed one saved value')
    if os.environ.get('TEST_CANCEL_PYTHON_RESTORE') == '1':
        raise asyncio.CancelledError('test cancelled restore')
    return ${value}
class _SavedValue:
    def __reduce__(self):
        return (_load, ())
kept = _SavedValue()`;
	}

	function openSnapshot(dir: string) {
		const payload = join(dir, "kernel-state.dill");
		const manifest = join(dir, "kernel-state.json");
		return { payload, manifest, read: () => [readFileSync(payload), readFileSync(manifest)] };
	}

	function movedSnapshots(dir: string): string[] {
		return readdirSync(dir).filter((name) => /^kernel-state\.unrestored-.*\.dill$/.test(name));
	}

	function readMovedSnapshot(dir: string, name: string): Buffer[] {
		return [readFileSync(join(dir, name)), readFileSync(join(dir, name.replace(/\.dill$/, ".json")))];
	}

	async function seedSnapshot(dir: string, code = restorableValue(42)): Promise<void> {
		const { payload, manifest } = openSnapshot(dir);
		const writer = new ReplKernelManager({
			python: python(),
			cwd: dir,
			snapshot: { path: payload, manifestPath: manifest },
		});
		try {
			expect((await writer.execute(code)).status).toBe("ok");
			await writer.shutdown({ snapshot: true });
		} finally {
			await writer.shutdown();
		}
	}

	async function verifyRestored(dir: string, value = "42"): Promise<void> {
		const provisioner = new IpythonKernelProvisioner(dir, { python: python(), snapshotDir: dir });
		try {
			const manager = await provisioner.ensure();
			expect(await manager.execute("print(kept)")).toMatchObject({ status: "ok", stdout: `${value}\n` });
		} finally {
			await provisioner.dispose({ snapshot: false });
		}
	}

	it.each([
		["close", false],
		["compaction", false],
		["idle parking", false],
		["internal cell", false],
		["save", true],
		["close", true],
		["idle parking", true],
		["idle wake", true],
		["missing manifest", true],
	] as const)("keeps partial state after %s (user cell: %s, peterkc/prime-agent#640)", async (mode, userCell) => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-partial-restore-"));
		const { payload, manifest } = openSnapshot(snapshotDir);
		const modulePath = join(snapshotDir, "saved_value.py");
		const provisioner = new IpythonKernelProvisioner(snapshotDir, {
			python: python(),
			snapshotDir,
			kernelIdleShutdownMinutes: mode.startsWith("idle") ? 1 : undefined,
		});
		let verifier: ReplKernelManager | undefined;
		try {
			writeFileSync(modulePath, "class Kept:\n    value = 42\n");
			await seedSnapshot(snapshotDir, "from saved_value import Kept as _Kept\nkept = _Kept()\nplain = 7");
			if (mode === "missing manifest") rmSync(manifest);
			if (mode !== "idle wake") fs.renameSync(modulePath, `${modulePath}.away`);
			vi.useFakeTimers();
			const manager = await provisioner.ensure();
			const runIdleTimer = async () => {
				await vi.advanceTimersByTimeAsync(60_000);
				await manager.waitForIdleShutdown();
			};
			if (mode === "idle wake") {
				await runIdleTimer();
				expect(manager.isParkedForIdle).toBe(true);
			}
			const originalPayload = readFileSync(payload);
			const originalManifest = mode === "missing manifest" ? undefined : readFileSync(manifest);
			if (mode === "idle wake") {
				fs.renameSync(modulePath, `${modulePath}.away`);
				const tool = createIpythonTool(snapshotDir, { provisioner });
				const result = await tool.execute("wake", { code: "fresh = 9\nprint(plain)" });
				for (const ext of ["dill", "json"]) {
					expect(result.content).toEqual([
						{ type: "text", text: expect.stringContaining(`kernel-state.unrestored-<id>.${ext}`) },
					]);
				}
			}
			expect(provisioner.lastRestore).toMatchObject({
				restored: ["plain"],
				failed: [{ name: "kept", reason: expect.stringContaining("ModuleNotFoundError") }],
			});
			if (mode !== "idle wake") {
				// Drain the bootstrap timer. The error cell changes live state without scheduling another snapshot.
				await vi.advanceTimersByTimeAsync(2_000);
				await manager.listNamespaceNames();
				if (userCell)
					expect((await manager.execute("fresh = 9\nraise ValueError('changed before error')")).status).toBe(
						"error",
					);
			}
			if (mode === "close") {
				await provisioner.dispose();
			} else if (mode === "compaction") {
				expect(await provisioner.pruneOversizedVariables()).toBeNull();
			} else if (mode === "idle parking") {
				await runIdleTimer();
				expect(manager.isParkedForIdle).toBe(userCell);
				if (!userCell) expect(manager.isRunning).toBe(true);
			} else if (mode === "internal cell") {
				await manager.execute("pass", { internal: true });
				await vi.advanceTimersByTimeAsync(2_000);
				await manager.listNamespaceNames(); // Join any write admitted by the internal cell's timer.
			} else {
				expect(await manager.snapshotState()).toMatchObject({ saved: ["fresh", "plain"] });
			}
			const keptFiles = movedSnapshots(snapshotDir);
			expect(keptFiles).toHaveLength(userCell ? 1 : 0);
			const oldPayload = userCell ? join(snapshotDir, keptFiles[0]!) : payload;
			const oldManifest = oldPayload.replace(/\.dill$/, ".json");
			expect(readFileSync(oldPayload)).toEqual(originalPayload);
			if (originalManifest) expect(readFileSync(oldManifest)).toEqual(originalManifest);
			else expect(existsSync(oldManifest)).toBe(false);
			expect(JSON.parse(readFileSync(manifest, "utf8")).savedNames).toEqual(
				userCell ? ["fresh", "plain"] : ["kept", "plain"],
			);
			if (mode === "save") {
				expect((await manager.execute("fresh = 10")).status).toBe("ok");
				expect(await manager.snapshotState()).toMatchObject({ saved: ["fresh", "plain"] });
				expect(movedSnapshots(snapshotDir)).toEqual(keptFiles);
			}
			fs.renameSync(`${modulePath}.away`, modulePath);
			await provisioner.dispose({ snapshot: false });
			verifier = new ReplKernelManager({
				python: python(),
				cwd: snapshotDir,
				snapshot: { path: oldPayload, manifestPath: oldManifest },
			});
			expect(await verifier.restoreState()).toMatchObject({ restored: ["kept", "plain"], failed: [] });
			expect(await verifier.execute("print(kept.value, plain)")).toMatchObject({ status: "ok", stdout: "42 7\n" });
		} finally {
			vi.useRealTimers();
			await verifier?.shutdown();
			await provisioner.dispose({ snapshot: false });
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it("leaves the primary pair restorable if a partial snapshot cannot commit (peterkc/prime-agent#640)", async () => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-partial-save-failure-"));
		const { payload, manifest, read } = openSnapshot(snapshotDir);
		const manager = new ReplKernelManager({
			python: python(),
			cwd: snapshotDir,
			env: { TEST_PARTIAL_PYTHON_RESTORE: "1" },
			snapshot: { path: payload, manifestPath: manifest, maxBytes: 0 },
		});
		try {
			await seedSnapshot(snapshotDir, `${restorableValue(42)}\nplain = 7`);
			const original = read();
			expect(await manager.restoreState()).toMatchObject({ restored: ["plain"], failed: [{ name: "kept" }] });
			await manager.execute("raise ValueError('do not schedule a debounced snapshot')");
			expect(await manager.snapshotState()).toBeNull();
			expect(read()).toEqual(original);
			const keptFiles = movedSnapshots(snapshotDir);
			expect(keptFiles).toHaveLength(1);
			expect(readMovedSnapshot(snapshotDir, keptFiles[0]!)).toEqual(original);
			await manager.shutdown();
			await verifyRestored(snapshotDir);
		} finally {
			await manager.shutdown();
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it("preserves the previous snapshot when session startup cannot restore it (peterkc/prime-agent#557)", async () => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-close-"));
		const files = openSnapshot(snapshotDir);
		const provisioner = new IpythonKernelProvisioner(snapshotDir, {
			python: python(),
			snapshotDir,
			env: { TEST_CANCEL_PYTHON_RESTORE: "1" },
		});
		vi.useFakeTimers();
		try {
			await seedSnapshot(snapshotDir);
			const saved = files.read();
			await provisioner.ensure();
			expect(provisioner.hasRunningKernel).toBe(true);
			await provisioner.dispose();
			expect(files.read().map((file, i) => file.equals(saved[i]))).toEqual([true, true]);
			await verifyRestored(snapshotDir);
		} finally {
			await provisioner.dispose({ snapshot: false });
			vi.useRealTimers();
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it.each(["startup", "lazy retry"] as const)("keeps the previous snapshot after abort during %s", async (phase) => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-abort-"));
		const { payload, manifest, read } = openSnapshot(snapshotDir);
		const env = { TEST_CANCEL_PYTHON_RESTORE: "1" };
		const provisioner = new IpythonKernelProvisioner(snapshotDir, { python: python(), snapshotDir, env });
		const manager = new ReplKernelManager({
			python: python(),
			cwd: snapshotDir,
			env,
			snapshot: { path: payload, manifestPath: manifest },
		});
		const connected = createDeferred<Socket>();
		const server = createServer((socket) => connected.resolve(socket));
		let connection: Socket | undefined;
		const controller = new AbortController();
		vi.useFakeTimers();
		try {
			await seedSnapshot(snapshotDir);
			const before = read();
			if (phase === "lazy retry") expect(await manager.restoreState()).toBeNull();
			const listening = once(server, "listening");
			server.listen(0, "127.0.0.1");
			await listening;
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Missing restore gate port");
			writeFileSync(join(snapshotDir, ".restore-gate"), String(address.port));
			const request =
				phase === "startup"
					? provisioner.ensure(undefined, controller.signal)
					: manager.execute("should_not_run = 1", { signal: controller.signal });
			connection = await Promise.race([
				connected.promise,
				request.then(() => {
					throw new Error("Restore did not reach the gate");
				}),
			]);
			const cancelled =
				phase === "startup"
					? expect(request).rejects.toThrow(/aborted/i)
					: expect(request).resolves.toMatchObject({ status: "aborted" });
			controller.abort();
			await cancelled;
			connection.end();
			if (phase === "startup") {
				await provisioner.dispose();
			} else {
				expect(await manager.listNamespaceNames()).toEqual([]);
				await manager.shutdown({ snapshot: true });
			}
			expect(read().map((file, i) => file.equals(before[i]))).toEqual([true, true]);
		} finally {
			controller.abort();
			connection?.destroy();
			server.close();
			vi.useRealTimers();
			await provisioner.dispose({ snapshot: false });
			await manager.shutdown();
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it.each(["idle", "compaction", "debounced timer", "explicit save"] as const)(
		"does not let %s overwrite an unrestored snapshot before a user cell",
		async (writer) => {
			const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-writers-"));
			const { read } = openSnapshot(snapshotDir);
			const provisioner = new IpythonKernelProvisioner(snapshotDir, {
				python: python(),
				snapshotDir,
				kernelIdleShutdownMinutes: 1,
				env: { TEST_CANCEL_PYTHON_RESTORE: "1" },
			});
			vi.useFakeTimers();
			try {
				await seedSnapshot(snapshotDir);
				const before = read();
				const manager = await provisioner.ensure();
				if (writer === "idle") {
					await vi.advanceTimersByTimeAsync(60_000);
					await manager.waitForIdleShutdown();
					expect(manager.isRunning).toBe(true);
				} else if (writer === "compaction") {
					expect(await provisioner.pruneOversizedVariables()).toBeNull();
				} else if (writer === "debounced timer") {
					await manager.listNamespaceNames();
					await vi.advanceTimersByTimeAsync(2_000);
					await manager.listNamespaceNames(); // Join any snapshot already admitted by the timer.
				} else {
					expect(await manager.snapshotState()).toBeNull();
				}
				expect(read().map((file, i) => file.equals(before[i]))).toEqual([true, true]);
			} finally {
				vi.useRealTimers();
				await provisioner.dispose({ snapshot: false });
				rmSync(snapshotDir, { recursive: true, force: true });
			}
		},
	);

	it("keeps each unrestored pair when saving a new cell, including a cell that errors", async () => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-new-cell-"));
		const { read } = openSnapshot(snapshotDir);
		vi.useFakeTimers();
		try {
			await seedSnapshot(snapshotDir);
			const original = read();
			const snapshots: Buffer[][] = [];
			for (const value of [43, 44]) {
				const provisioner = new IpythonKernelProvisioner(snapshotDir, {
					python: python(),
					snapshotDir,
					kernelIdleShutdownMinutes: 1,
					env: { TEST_CANCEL_PYTHON_RESTORE: "1" },
				});
				try {
					const manager = await provisioner.ensure();
					const before = read();
					const code = restorableValue(value);
					if (value === 43) {
						// Drain the bootstrap timer before sending a cell that does not schedule one.
						await vi.advanceTimersByTimeAsync(2_000);
						expect((await manager.execute(`${code}\nraise ValueError('after setting kept')`)).status).toBe(
							"error",
						);
						await vi.advanceTimersByTimeAsync(60_000);
						await manager.waitForIdleShutdown();
						expect(manager.isRunning).toBe(true);
					} else {
						expect((await manager.execute(code)).status).toBe("ok");
					}
					expect(read().map((file, i) => file.equals(before[i]))).toEqual([true, true]);
					await provisioner.dispose();
					const archived = movedSnapshots(snapshotDir).map((name) => readMovedSnapshot(snapshotDir, name));
					snapshots.push(before);
					expect(archived).toHaveLength(snapshots.length);
					for (const pair of snapshots) expect(archived).toContainEqual(pair);
					await verifyRestored(snapshotDir, String(value));
				} finally {
					await provisioner.dispose({ snapshot: false });
				}
			}
			expect(snapshots[0]).toEqual(original);
		} finally {
			vi.useRealTimers();
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it.each(["failed", "partial"] as const)(
		"saves a finished cell after a %s restore while its write callback is still pending",
		async (outcome) => {
			const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-late-write-"));
			const { read } = openSnapshot(snapshotDir);
			const provisioner = new IpythonKernelProvisioner(snapshotDir, {
				python: python(),
				snapshotDir,
				env: { [outcome === "failed" ? "TEST_CANCEL_PYTHON_RESTORE" : "TEST_PARTIAL_PYTHON_RESTORE"]: "1" },
			});
			const wire = ReplKernelManager.prototype as unknown as {
				writeLine(request: Record<string, unknown>): Promise<void>;
			};
			const write = wire.writeLine;
			const callback = createDeferred<void>();
			try {
				await seedSnapshot(snapshotDir);
				const before = read();
				const manager = await provisioner.ensure();
				vi.spyOn(wire, "writeLine").mockImplementation(function (this: typeof wire, request) {
					const sent = write.call(this, request);
					return request.code === "kept = 61" ? sent.then(() => callback.promise) : sent;
				});
				expect((await manager.execute("kept = 61")).status).toBe("ok");
				await provisioner.dispose();
				const archived = movedSnapshots(snapshotDir);
				expect(archived).toHaveLength(1);
				expect(readMovedSnapshot(snapshotDir, archived[0]!)).toEqual(before);
				await verifyRestored(snapshotDir, "61");
			} finally {
				callback.resolve();
				vi.restoreAllMocks();
				await provisioner.dispose({ snapshot: false });
				rmSync(snapshotDir, { recursive: true, force: true });
			}
		},
	);

	it("keeps the original files when moving the manifest aside fails", async () => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-rename-"));
		const { manifest, read } = openSnapshot(snapshotDir);
		const provisioner = new IpythonKernelProvisioner(snapshotDir, {
			python: python(),
			snapshotDir,
			env: { TEST_CANCEL_PYTHON_RESTORE: "1" },
		});
		const { renameSync: rename } = await vi.importActual<typeof fs>("node:fs");
		const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (from === manifest) throw new Error("test denied manifest rename");
			rename(from, to);
		});
		vi.useFakeTimers();
		try {
			await seedSnapshot(snapshotDir);
			const before = read();
			const manager = await provisioner.ensure();
			expect((await manager.execute("fresh = 17")).status).toBe("ok");
			await provisioner.dispose();
			expect(read().map((file, i) => file.equals(before[i]))).toEqual([true, true]);
			expect(movedSnapshots(snapshotDir)).toEqual([]);
			expect(fault).toHaveBeenCalledWith(manifest, expect.any(String));
		} finally {
			fault.mockRestore();
			vi.useRealTimers();
			await provisioner.dispose({ snapshot: false });
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it.each([
		"failed",
		"empty",
		"only skipped",
		"partial",
		"successful",
		"successful retry",
		"successful without a manifest",
	] as const)("reports preservation correctly for a whole restore that is %s", async (outcome) => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-notice-"));
		const onRestore = vi.fn();
		const provisioner = new IpythonKernelProvisioner(snapshotDir, {
			python: python(),
			snapshotDir,
			onRestore,
			env: {
				TEST_CANCEL_PYTHON_RESTORE: outcome === "failed" ? "1" : "0",
				TEST_PARTIAL_PYTHON_RESTORE: outcome === "partial" ? "1" : "0",
			},
		});
		vi.useFakeTimers();
		try {
			const seed =
				outcome === "empty"
					? "pass"
					: outcome === "only skipped"
						? "unsaved = (i for i in range(3))"
						: `${restorableValue(42)}\nplain = 7`;
			await seedSnapshot(snapshotDir, seed);
			if (outcome === "successful without a manifest") rmSync(openSnapshot(snapshotDir).manifest);
			if (outcome === "successful retry") writeFileSync(join(snapshotDir, ".fail-restore-once"), "");
			const manager = await provisioner.ensure();
			if (outcome === "failed") {
				const notice = manager.takeIdleRestoreNotice();
				expect(notice).toMatch(/could not be restored/i);
				expect(notice).toContain("test cancelled restore");
				expect(notice).toContain("kept");
				expect(notice).toMatch(/previous snapshot was kept/i);
				expect(notice).toContain("kernel-state.unrestored-<id>.dill");
				expect(onRestore).toHaveBeenCalledExactlyOnceWith(undefined);
			} else if (outcome === "only skipped") {
				expect(onRestore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ restored: [], failed: [] }));
				expect(manager.takeIdleRestoreNotice()).toBeUndefined();
			} else {
				expect(manager.takeIdleRestoreNotice()).toBeUndefined();
				const names = outcome === "empty" ? [] : outcome === "partial" ? ["plain"] : ["kept", "plain"];
				expect(provisioner.lastRestore?.restored).toEqual(names);
				if (outcome === "partial") expect(provisioner.lastRestore?.failed).toMatchObject([{ name: "kept" }]);
				expect(await manager.listNamespaceNames()).toEqual(names);
				await provisioner.dispose();
				const manifest = JSON.parse(readFileSync(openSnapshot(snapshotDir).manifest, "utf8"));
				expect(manifest.savedNames).toEqual(outcome === "partial" ? ["kept", "plain"] : names);
				expect(movedSnapshots(snapshotDir)).toEqual([]);
			}
		} finally {
			vi.useRealTimers();
			await provisioner.dispose({ snapshot: false });
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it.each(["success", "error", "abort", "user stop", "after MCP reload"] as const)(
		"records the kept files in the first tool result and archives them: %s",
		async (mode) => {
			const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-cell-notice-"));
			const persisted = SessionManager.create(snapshotDir, join(snapshotDir, "sessions"));
			persisted.flushNow();
			const transcript = persisted.getSessionFile()!;
			const artifactDir = persisted.getSessionArtifactDir()!;
			let h: Awaited<ReturnType<typeof createHarness>> | undefined;
			let unsubscribe: (() => void) | undefined;
			try {
				mkdirSync(artifactDir, { recursive: true });
				await seedSnapshot(
					artifactDir,
					restorableValue(42).replace("if os.environ.get('TEST_CANCEL_PYTHON_RESTORE') == '1':", "if True:"),
				);
				const before = openSnapshot(artifactDir).read();
				h = await createHarness({ existingSessionFile: transcript });
				const session = h.session;
				if (mode === "after MCP reload") {
					Reflect.set(session, "_mcpManager", new McpManager({ authStorage: h.authStorage }));
					session.replaceAcpMcpServers(
						[{ name: "task", type: "http", url: "http://127.0.0.1:1/mcp", headers: {} }],
						"owner",
					);
				}
				const { _ipythonKernelProvisioner: provisioner } = session as unknown as {
					_ipythonKernelProvisioner: IpythonKernelProvisioner;
				};
				const manager = await provisioner.ensure();
				if (mode === "after MCP reload") {
					await session.releaseAcpMcpServers("owner", ["task"]);
					await manager.snapshotState();
					expect(movedSnapshots(artifactDir)).toEqual([]);
					expect(openSnapshot(artifactDir).read()).toEqual(before);
				}
				const abort = mode === "abort" || mode === "user stop";
				const first = vi.fn(() =>
					fauxAssistantMessage(
						fauxToolCall(
							"ipython",
							{
								code: abort
									? "kept = 59\nprint('abort-after-dispatch', flush=True)\nawait __import__('asyncio').Event().wait()"
									: mode === "error"
										? "kept = 59\nraise ValueError('after setting kept')"
										: "kept = 59",
							},
							{ id: "first-cell" },
						),
						{ stopReason: "toolUse" },
					),
				);
				const answer = vi.fn(() => fauxAssistantMessage("done"));
				h.setResponses([first, answer]);
				if (abort) {
					unsubscribe = session.subscribe((event) => {
						if (
							event.type === "tool_execution_update" &&
							JSON.stringify(event.partialResult).includes("abort-after-dispatch")
						) {
							session.requestAbort({ userStop: mode === "user stop", persistUserStop: false });
						}
					});
				}
				await session.prompt("Run one cell");
				await session.disposeAsync();
				const archived = movedSnapshots(artifactDir);
				expect(archived).toHaveLength(1);
				expect(readMovedSnapshot(artifactDir, archived[0]!)).toEqual(before);
				const notices = loadEntriesFromFile(transcript).filter((entry) =>
					JSON.stringify(entry).includes("kernel-state.unrestored-<id>.dill"),
				);
				expect(notices).toEqual([
					expect.objectContaining({
						type: "message",
						message: expect.objectContaining({ role: "toolResult", toolCallId: "first-cell" }),
					}),
				]);
				expect(first).toHaveBeenCalledTimes(1);
				expect(answer).toHaveBeenCalledTimes(abort ? 0 : 1);
			} finally {
				unsubscribe?.();
				await h?.session.disposeAsync();
				h?.cleanup();
				rmSync(snapshotDir, { recursive: true, force: true });
			}
		},
	);

	it.each(["new session", "removed payload", "leftover manifest"] as const)(
		"saves new values after a failed restore with a missing payload: %s",
		async (mode) => {
			const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-missing-restore-"));
			const { payload, manifest } = openSnapshot(snapshotDir);
			const provisioner = new IpythonKernelProvisioner(snapshotDir, {
				python: python(),
				snapshotDir,
				env: { TEST_CANCEL_PYTHON_RESTORE: "1" },
			});
			const wire = ReplKernelManager.prototype as unknown as {
				writeLine(request: Record<string, unknown>): Promise<void>;
			};
			const write = wire.writeLine;
			vi.useFakeTimers();
			try {
				if (mode === "new session") {
					// A missing file normally gets a successful empty reply. Inject a failed reply instead.
					vi.spyOn(wire, "writeLine").mockImplementation(function (this: typeof wire, request) {
						return write.call(
							this,
							request.type === "restore"
								? {
										...request,
										type: "execute",
										code: "raise RuntimeError('test restore failed before opening the file')",
									}
								: request,
						);
					});
				} else {
					await seedSnapshot(snapshotDir);
				}
				const manager = await provisioner.ensure();
				vi.restoreAllMocks();
				if (mode === "new session") expect(manager.takeIdleRestoreNotice()).toBeUndefined();
				else expect(manager.takeIdleRestoreNotice()).toContain("The previous snapshot was kept.");
				const oldManifest = mode === "leftover manifest" ? readFileSync(manifest) : undefined;
				if (mode !== "new session") rmSync(payload);
				if (mode === "removed payload") rmSync(manifest);
				await manager.execute("kept = 55");
				await provisioner.dispose();
				expect(existsSync(payload)).toBe(true);
				const copies = readdirSync(snapshotDir).filter((name) => name.startsWith("kernel-state.unrestored-"));
				if (oldManifest) {
					expect(copies).toEqual([expect.stringMatching(/\.json$/)]);
					expect(readFileSync(join(snapshotDir, copies[0]))).toEqual(oldManifest);
				} else expect(copies).toEqual([]);
				await verifyRestored(snapshotDir, "55");
			} finally {
				vi.restoreAllMocks();
				vi.useRealTimers();
				await provisioner.dispose({ snapshot: false });
				rmSync(snapshotDir, { recursive: true, force: true });
			}
		},
	);

	it.each(["startup protocol corruption", "lazy restore"] as const)(
		"reports a whole restore failure exactly once after %s",
		async (mode) => {
			const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-notice-once-"));
			const provisioner = new IpythonKernelProvisioner(snapshotDir, { python: python(), snapshotDir });
			const wire = ReplKernelManager.prototype as unknown as {
				writeLine(request: Record<string, unknown>): Promise<void>;
			};
			const write = wire.writeLine;
			vi.useFakeTimers();
			try {
				if (mode === "startup protocol corruption") {
					await seedSnapshot(snapshotDir);
					vi.spyOn(wire, "writeLine").mockImplementation(function (this: typeof wire, request) {
						if (request.type !== "restore") return write.call(this, request);
						const { child } = this as unknown as { child: ChildProcess };
						child.stdout?.emit("data", Buffer.from("invalid restore frame\n"));
						return Promise.resolve();
					});
					await provisioner.ensure();
				} else {
					const manager = await provisioner.ensure();
					writeFileSync(openSnapshot(snapshotDir).payload, "invalid payload");
					expect(await manager.restoreState()).toBeNull();
				}
				const tool = createIpythonTool(snapshotDir, { provisioner });
				const first = await tool.execute("first", { code: "print(1)" });
				expect(first.content).toEqual([{ type: "text", text: expect.stringMatching(/could not be restored/i) }]);
				if (mode === "startup protocol corruption") {
					expect(first.content).toEqual([
						{ type: "text", text: expect.stringContaining("invalid restore frame") },
					]);
				}
				const second = await tool.execute("second", { code: "print(2)" });
				expect(second.content).toEqual([{ type: "text", text: "2\n" }]);
			} finally {
				vi.restoreAllMocks();
				vi.useRealTimers();
				await provisioner.dispose({ snapshot: false });
				rmSync(snapshotDir, { recursive: true, force: true });
			}
		},
	);

	it("drops the pending failure notice when a later restore succeeds before the first tool result", async () => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-supersedes-failure-"));
		const { payload } = openSnapshot(snapshotDir);
		const provisioner = new IpythonKernelProvisioner(snapshotDir, { python: python(), snapshotDir });
		try {
			await seedSnapshot(snapshotDir, "kept = 41");
			const saved = readFileSync(payload);
			writeFileSync(payload, "invalid payload");
			const manager = (await provisioner.ensure()) as ReplKernelManager;
			expect(manager.lastRestoreFailure).toBeDefined();
			writeFileSync(payload, saved);
			const recovered = await manager.restoreState();
			expect(recovered?.restored).toEqual(["kept"]);
			manager.completeRestore(recovered);
			const tool = createIpythonTool(snapshotDir, { provisioner });
			const first = await tool.execute("first", { code: "print(kept)" });
			expect(first.content).toEqual([{ type: "text", text: "41\n" }]);
		} finally {
			await provisioner.dispose({ snapshot: false });
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it("keeps the previous pair after a replacement kernel fails restore during protocol repair", async () => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-restore-repair-"));
		const { read } = openSnapshot(snapshotDir);
		const provisioner = new IpythonKernelProvisioner(snapshotDir, {
			python: python(),
			snapshotDir,
			env: { TEST_CANCEL_PYTHON_RESTORE: "1" },
		});
		vi.useFakeTimers();
		try {
			const manager = await provisioner.ensure();
			expect((await manager.execute(restorableValue(42))).status).toBe("ok");
			expect(await manager.snapshotState()).toMatchObject({ saved: ["kept"] });
			const before = read();
			const { child } = manager as unknown as { child: ChildProcess };
			child.stdout?.emit("data", Buffer.from("invalid protocol frame\n"));
			expect((await manager.execute(restorableValue(43))).status).toBe("ok");
			await provisioner.dispose();
			const moved = movedSnapshots(snapshotDir);
			expect(moved).toHaveLength(1);
			expect(readMovedSnapshot(snapshotDir, moved[0])).toEqual(before);
			await verifyRestored(snapshotDir, "43");
		} finally {
			vi.useRealTimers();
			await provisioner.dispose({ snapshot: false });
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});

	it.each(["an interrupted blocking hook", "a slow failing hook"] as const)(
		"keeps the kernel and removes the idle snapshot temp file after %s",
		async (mode) => {
			const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-idle-timeout-"));
			const manager = new ReplKernelManager({
				python: python(),
				cwd: snapshotDir,
				kernelIdleShutdownMinutes: 30,
				snapshot: { path: join(snapshotDir, "state.dill"), manifestPath: join(snapshotDir, "state.json") },
			});
			const internal = manager as unknown as {
				child: ChildProcess;
				writeLine: (request: Record<string, unknown>) => Promise<void>;
			};
			let connection: Socket | undefined;
			const blocked = createDeferred<Socket>();
			const server = createServer((socket) => {
				connection = socket;
				blocked.resolve(socket);
			});
			vi.useFakeTimers();
			try {
				const listening = once(server, "listening");
				server.listen(0, "127.0.0.1");
				await listening;
				const port = server.address();
				if (!port || typeof port === "string") throw new Error("Missing listening port");
				const interrupted = mode === "an interrupted blocking hook";
				const setup = `import socket as _socket
${interrupted ? "" : "import signal as _signal"}
class _Slow:
    def __reduce__(self):
        ${interrupted ? "" : "_signal.signal(_signal.SIGINT, _signal.SIG_IGN)"}
        with _socket.create_connection(('127.0.0.1', ${port.port})) as gate:
            gate.recv(1)
        ${interrupted ? 'raise AssertionError("gate must stay blocked")' : "raise SystemExit('snapshot failed')"}
value = _Slow()
raise ValueError('do not queue a debounced snapshot')`;
				expect((await manager.execute(setup)).status).toBe("error");
				const child = internal.child;
				await vi.advanceTimersByTimeAsync(30 * 60_000);
				const socket = await blocked.promise;
				expect(readdirSync(snapshotDir)).toEqual([expect.stringMatching(/^state\.dill\..*\.tmp$/)]);
				const sent = createDeferred<void>();
				const send = internal.writeLine.bind(internal);
				const write = vi.spyOn(internal, "writeLine").mockImplementation(async (request) => {
					await send(request);
					if (request.type === "execute") sent.resolve();
				});
				await vi.advanceTimersByTimeAsync(SNAPSHOT_EXECUTION_TIMEOUT_MS - 1);
				expect(write).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				expect(write).toHaveBeenCalledWith({ type: "interrupt", id: expect.any(String) });
				expect(manager.waitForIdleShutdown()).toBeUndefined();
				expect(manager.isRunning).toBe(true);
				const next = manager.execute("print(type(value).__name__)");
				void next.catch(() => {});
				await sent.promise;
				if (!interrupted) socket.end("!");
				await expect(next).resolves.toMatchObject({ stdout: "_Slow\n", status: "ok" });
				expect(internal.child).toBe(child);
				expect(readdirSync(snapshotDir)).toEqual([]);
			} finally {
				connection?.destroy();
				server.close();
				vi.useRealTimers();
				await manager.kill();
				rmSync(snapshotDir, { recursive: true, force: true });
			}
		},
	);

	it.each(["a blocked atexit hook", "a crash during the save"] as const)(
		"wakes with a restore notice after %s",
		async (mode) => {
			const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-idle-exit-"));
			const provisioner = new IpythonKernelProvisioner(snapshotDir, {
				python: python(),
				snapshotDir,
				kernelIdleShutdownMinutes: 30,
			});
			vi.useFakeTimers();
			try {
				const manager = await provisioner.ensure();
				const crash = mode === "a crash during the save";
				if (crash) {
					await manager.execute("value = 41");
					expect(await manager.snapshotState()).toMatchObject({ saved: ["value"] });
				}
				// Drain the debounced snapshot before advancing the idle clock.
				await vi.advanceTimersByTimeAsync(2_000);
				await manager.listNamespaceNames();
				const internal = manager as unknown as {
					child: ChildProcess;
					kernelStderr: string;
					handleEvent: (event: Record<string, unknown>) => void;
				};
				const child = internal.child;
				const exited = once(child, "exit");
				const blocked = createDeferred<void>();
				const handle = internal.handleEvent.bind(internal);
				vi.spyOn(internal, "handleEvent").mockImplementation((event) => {
					handle(event);
					if (event.event === "stdout" && event.text === "hook reached") blocked.resolve();
				});
				const hook = crash
					? `class _Stuck:
    def __reduce__(self):
        _block()
unsaved = _Stuck()`
					: `import atexit as _atexit
_atexit.register(_block)`;
				expect(
					await manager.execute(`import threading as _threading
from rlm import repl as _repl
def _block():
    _repl._send({'event': 'stdout', 'text': 'hook reached'})
    _threading.Event().wait()
value = 42
${hook}
raise ValueError('do not queue a debounced snapshot')`),
				).toMatchObject({ status: "error" });
				await vi.advanceTimersByTimeAsync(30 * 60_000);
				const parked = manager.waitForIdleShutdown();
				expect(parked).toBeDefined();
				await blocked.promise;
				if (crash) {
					child.kill("SIGKILL");
				} else {
					await vi.advanceTimersByTimeAsync(KERNEL_SHUTDOWN_TIMEOUT_MS - 1);
					expect(manager.isParkedForIdle).toBe(false);
					await vi.advanceTimersByTimeAsync(1);
					expect(manager.isParkedForIdle).toBe(true);
				}
				await expect(exited).resolves.toEqual([null, "SIGKILL"]);
				await parked;
				const tool = createIpythonTool(snapshotDir, { provisioner });
				const result = await tool.execute("wake", { code: "print(value)" });
				expect(result.details?.status).toBe("ok");
				const [notice] = result.content;
				if (notice?.type !== "text") throw new Error("Missing kernel result");
				expect(notice.text).toContain("[python-state-restored]");
				if (crash) {
					expect(notice.text).toContain("stopped unexpectedly while idle");
					expect(internal.kernelStderr).toContain("code=null signal=SIGKILL");
					expect(notice.text).toContain("Changes since the last save may be lost.");
					expect(notice.text).toContain("41\n");
				} else {
					expect(notice.text).toContain("restarted in this session after being idle");
					expect(notice.text).toContain("42\n");
				}
			} finally {
				vi.useRealTimers();
				await provisioner.manager?.kill();
				await provisioner.dispose({ snapshot: false });
				rmSync(snapshotDir, { recursive: true, force: true });
			}
		},
	);

	it("restarts a parked kernel without restoring or bootstrapping its old namespace", async () => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-idle-restart-"));
		const onIdleRestore = vi.fn(() => "restored after idle");
		const manager = new ReplKernelManager({
			python: python(),
			cwd: snapshotDir,
			kernelIdleShutdownMinutes: 30,
			bootstrapCode: "marker = 'bootstrapped'",
			onIdleRestore,
			snapshot: { path: join(snapshotDir, "state.dill"), manifestPath: join(snapshotDir, "state.json") },
		});
		vi.useFakeTimers();
		try {
			// Set a value without scheduling a debounced save: the idle request saves it.
			const setup = await manager.execute("kept = 42\nraise ValueError('after setting kept')");
			expect(setup.status).toBe("error");
			const oldChild = (manager as unknown as { child?: ChildProcess }).child;
			if (!oldChild) throw new Error("Missing idle process");
			const closed = once(oldChild, "close");
			await vi.advanceTimersByTimeAsync(30 * 60_000);
			await closed;
			expect(manager.isParkedForIdle).toBe(true);
			await manager.restart();
			const cell = await manager.execute("print(globals().get('kept'), globals().get('marker'))");
			expect(cell).toMatchObject({ stdout: "None None\n", status: "ok" });
			expect(onIdleRestore).not.toHaveBeenCalled();
			expect(manager.takeIdleRestoreNotice()).toBeUndefined();
		} finally {
			vi.useRealTimers();
			await manager.shutdown();
			rmSync(snapshotDir, { force: true, recursive: true });
		}
	});

	it.each([
		"quiet",
		"after the reply deadline",
		"with a failed restore",
		"with a failed restore and no payload",
		"with an unsavable value",
		"with a racing cell",
		"with buffered background output",
		"with the boot gate full",
	] as const)("parks a kernel %s and wakes the same provisioner on a fresh process", async (mode) => {
		const snapshotDir = mkdtempSync(join(tmpdir(), "prime-agent-idle-wake-"));
		const resumeNotice = vi.fn();
		const provisioner = new IpythonKernelProvisioner(snapshotDir, {
			python: python(),
			snapshotDir,
			kernelIdleShutdownMinutes: 30,
			onRestore: resumeNotice,
		});
		const release = createDeferred<void>();
		const releasePermits = createDeferred<void>();
		const permits: Promise<void>[] = [];
		try {
			vi.useFakeTimers();
			const manager = await provisioner.ensure();
			// Finish the startup snapshot on real I/O before jumping the idle clock.
			await vi.advanceTimersByTimeAsync(2_000);
			await manager.listNamespaceNames();
			// Hold the protocol request, not an artificial wall-clock delay.
			const internal = manager as unknown as {
				child: ChildProcess | undefined;
				idleShutdown: { promise: Promise<void> } | undefined;
				writeLine: (request: Record<string, unknown>) => Promise<void>;
			};
			const oldChild = internal.child;
			const send = internal.writeLine.bind(internal);
			const write = vi.spyOn(internal, "writeLine").mockImplementation(async (request) => {
				if (request.type === "idle_shutdown") {
					await release.promise;
				}
				return send(request);
			});
			const setup = mode === "with an unsavable value" ? "\nunsavable = (i for i in range(3))" : "";
			// Error cells may change state, but do not schedule the debounced snapshot.
			expect(
				(
					await manager.execute(`kept = 41${setup}
raise ValueError('changed before error')`)
				).status,
			).toBe("error");
			if (mode === "with buffered background output") {
				oldChild?.stdout?.emit(
					"data",
					Buffer.from(`${JSON.stringify({ event: "stdout", text: "late output\n" })}\n`),
				);
			}
			await vi.advanceTimersByTimeAsync(30 * 60_000);
			expect(write.mock.calls.at(-1)?.[0].type).toBe("idle_shutdown");
			const stopped = internal.idleShutdown?.promise;
			expect(stopped).toBeDefined();
			if (mode === "with a racing cell") {
				const running = (await provisioner.ensure()).execute("print(kept + 1, callable(bash))");
				await vi.advanceTimersByTimeAsync(0);
				expect(write.mock.calls.at(-1)?.[0].type).toBe("idle_shutdown");
				release.resolve();
				await expect(running).resolves.toMatchObject({ stdout: "42 True\n", status: "ok" });
			} else {
				const exit = oldChild ? once(oldChild, "exit") : Promise.reject(new Error("Missing idle process"));
				if (mode === "after the reply deadline") {
					await vi.advanceTimersByTimeAsync(SNAPSHOT_EXECUTION_TIMEOUT_MS);
					expect(provisioner.hasRunningKernel).toBe(true);
				}
				release.resolve();
				await stopped;
				await exit;
				expect(oldChild?.exitCode).toBe(0);
				expect(provisioner.hasRunningKernel).toBe(false);
				if (mode === "with the boot gate full") {
					const started: Promise<void>[] = [];
					for (let i = 0; i < resolveKernelBootConcurrency(); i++) {
						const entered = createDeferred<void>();
						started.push(entered.promise);
						permits.push(
							withKernelBootPermit(() => {
								entered.resolve();
								return releasePermits.promise;
							}),
						);
					}
					await Promise.all(started);
				}
				if (mode === "quiet" || mode === "after the reply deadline" || mode.startsWith("with a failed restore")) {
					const tool = createIpythonTool(snapshotDir, { provisioner });
					const payload = join(snapshotDir, "kernel-state.dill");
					if (mode === "with a failed restore") {
						writeFileSync(payload, "invalid payload");
						// Wake with an internal cell; neither bootstrap nor this cell may authorize a write.
						await manager.execute("pass", { internal: true });
						await vi.advanceTimersByTimeAsync(2_000);
						await manager.listNamespaceNames();
						expect(readFileSync(payload, "utf8")).toBe("invalid payload");
					} else if (mode === "with a failed restore and no payload") {
						rmSync(payload);
						write.mockImplementation((request) =>
							send(
								request.type === "restore"
									? {
											...request,
											type: "execute",
											code: "raise RuntimeError('failed before reading the file')",
										}
									: request,
							),
						);
					}
					const code = "print(globals().get('kept', 'missing'))";
					const result = await tool.execute("wake", { code });
					expect(result.content).toEqual([
						{ type: "text", text: expect.stringContaining("[python-state-restored]") },
					]);
					const [notice] = result.content;
					if (notice.type !== "text") throw new Error("Missing restore notice");
					expect(notice.text).toContain("restarted in this session after being idle");
					expect(notice.text).toContain(
						"Process state was reset: the working directory (cwd), os.environ, sys.path, and module configuration.",
					);
					if (mode === "with a failed restore") {
						expect(notice.text).toContain("saved state could not be restored");
						expect(notice.text).toContain("These could not be restored and must be recreated if needed: kept.");
						expect(notice.text).toContain("missing\n");
					} else if (mode === "with a failed restore and no payload") {
						expect(notice.text).toContain("No Python snapshot was available; its values are gone.");
						expect(notice.text).not.toContain("previous snapshot was kept");
						expect(notice.text).toContain("missing\n");
					} else {
						expect(notice.text).toContain("Saved values were restored for 1 names");
						expect(notice.text).toContain("41\n");
					}
					const again = await tool.execute("again", { code: "print(42)" });
					expect(again.content).toEqual([{ type: "text", text: "42\n" }]);
					if (mode === "with a failed restore") {
						const before = openSnapshot(snapshotDir).read();
						await vi.advanceTimersByTimeAsync(2_000);
						await manager.listNamespaceNames();
						const moved = movedSnapshots(snapshotDir);
						expect(moved).toHaveLength(1);
						expect(readMovedSnapshot(snapshotDir, moved[0])).toEqual(before);
					}
				} else {
					const execution = manager.execute("print(kept + 1, callable(bash))");
					if (mode === "with the boot gate full") {
						await vi.advanceTimersByTimeAsync(0);
						expect(internal.child).toBeUndefined();
						releasePermits.resolve();
					}
					await expect(execution).resolves.toMatchObject({
						stdout: "42 True\n",
						status: "ok",
						...(mode === "with buffered background output" ? { backgroundOutput: "late output\n" } : {}),
					});
				}
			}
			expect(provisioner.manager).toBe(manager);
			expect(oldChild?.exitCode).toBe(0);
			expect(internal.child?.pid).not.toBe(oldChild?.pid);
			expect(resumeNotice).not.toHaveBeenCalled();
			if (mode.startsWith("with a failed restore")) expect(provisioner.lastRestore).toBeUndefined();
			else expect(provisioner.lastRestore?.restored).toContain("kept");
			if (mode === "with an unsavable value") {
				const manifest = JSON.parse(readFileSync(join(snapshotDir, "kernel-state.json"), "utf8"));
				expect(manifest.skipped).toContainEqual(expect.objectContaining({ name: "unsavable" }));
			}
		} finally {
			release.resolve();
			releasePermits.resolve();
			await Promise.all(permits);
			vi.useRealTimers();
			await provisioner.dispose({ snapshot: false });
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	});
});
