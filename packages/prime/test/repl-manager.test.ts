import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { ReplKernelManager } from "../src/kernel/repl-manager.ts";
import { RESTORE_EXECUTION_TIMEOUT_MS } from "../src/kernel/shared.ts";

const python = fileURLToPath(new URL("../runtime/.venv/bin/python", import.meta.url));

it("pi-d9imw: keeps the previous snapshot after a failed retry and bootstrap-only disposal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-repl-"));
	const path = join(dir, "kernel-state.dill");
	const saved = Buffer.from("broken-payload-that-must-not-be-overwritten");
	const bootstrap = "import rlm";
	const manager = new ReplKernelManager({
		python,
		cwd: dir,
		orphanJournalParent: dir,
		bootstrapCode: bootstrap,
		snapshot: { path, manifestPath: join(dir, "kernel-state.json") },
	});
	try {
		writeFileSync(path, saved);
		await manager.start();
		expect(await manager.restoreState()).toBeNull();
		expect((await manager.execute(bootstrap)).status).toBe("ok");
		manager.markRestoredNamespaceFresh();
		await manager.shutdown({ snapshot: true });
		const retained = readdirSync(dir)
			.filter((name) => name.startsWith("kernel-state.dill"))
			.find((name) => readFileSync(join(dir, name)).equals(saved));
		expect(retained).toMatch(/^kernel-state\.dill\.unrestored-/);
		const diagnostics = (manager as unknown as { kernelStderr: string }).kernelStderr;
		expect(diagnostics).toContain(`Previous snapshot retained at ${join(dir, retained!)}.`);
	} finally {
		await manager.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});

async function withSnapshotKernel(
	verify: (manager: ReplKernelManager, path: string, manifestPath: string) => Promise<void>,
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "prime-repl-"));
	const path = join(dir, "kernel-state.dill");
	const manifestPath = join(dir, "kernel-state.json");
	const manager = new ReplKernelManager({
		python,
		cwd: dir,
		orphanJournalParent: dir,
		snapshot: { path, manifestPath, debounceMs: 60_000 },
	});
	try {
		await manager.start();
		await verify(manager, path, manifestPath);
	} finally {
		await manager.shutdown({ snapshot: false });
		rmSync(dir, { recursive: true, force: true });
	}
}

it.each(["timeout", "unsent"] as const)(
	"pi-d9imw: a restore retry interrupted by %s keeps the snapshot in place",
	async (mode) => {
		await withSnapshotKernel(async (manager, path) => {
			const saved = Buffer.from("previous bytes");
			writeFileSync(path, saved);
			expect(await manager.restoreState()).toBeNull();
			const wire = manager as unknown as { writeLine(request: Record<string, unknown>): Promise<void> };
			const write = wire.writeLine;
			const entered = Promise.withResolvers<void>();
			const stub = vi.spyOn(wire, "writeLine").mockImplementation(function (this: typeof wire, request) {
				if (request.type !== "restore") return write.call(this, request);
				entered.resolve();
				if (mode === "unsent") return Promise.reject(new Error("injected restore send failure"));
				return write.call(this, {
					...request,
					type: "execute",
					code: "import asyncio\nawait asyncio.Event().wait()",
				});
			});
			if (mode === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const pending = manager.execute("x = 42");
				await entered.promise;
				if (mode === "timeout") await vi.advanceTimersByTimeAsync(RESTORE_EXECUTION_TIMEOUT_MS);
				expect((await pending).status).toBe("ok");
			} finally {
				stub.mockRestore();
				vi.useRealTimers();
			}
			// Neither an explicit write nor the final flush may overwrite the file.
			expect(readFileSync(path)).toEqual(saved);
			expect(await manager.snapshotState()).toBeNull();
			await manager.shutdown({ snapshot: true });
			expect(readFileSync(path)).toEqual(saved);
		});
	},
);

it("pi-106yx: snapshots valid names and reports skipped namespace keys", async () => {
	await withSnapshotKernel(async (manager, _path, manifestPath) => {
		const cell = await manager.execute(
			"x = 41\n_private = 5\n__dunder__ = 6\nglobals()[1] = 7\nglobals()[chr(0xd800)] = 9",
		);
		expect(cell.status).toBe("ok");
		const snapshot = await manager.snapshotState();
		expect(snapshot?.saved).toEqual(["x"]);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		expect(manifest.savedNames).toEqual(["x"]);
		expect(manifest.skipped).toEqual([
			{ name: "_private", reason: "private name" },
			{ name: "<non-string key>", reason: "namespace key is not a string" },
			{ name: "\\ud800", reason: "namespace key is not valid UTF-8" },
		]);
	});
});

it.each(["payload", "manifest"] as const)("pi-106yx: a failed %s sync preserves both previous files", async (file) => {
	await withSnapshotKernel(async (manager, path, manifestPath) => {
		expect((await manager.execute("x = 41")).status).toBe("ok");
		expect((await manager.snapshotState())?.saved).toEqual(["x"]);
		const payload = readFileSync(path);
		const manifest = readFileSync(manifestPath);
		const failOn = file === "payload" ? 1 : 2;
		const changed = await manager.execute(`
import os as _os
x = 42
_real_sync = _os.fsync
_sync_count = 0

def _sync(fd):
    global _sync_count
    _sync_count += 1
    if _sync_count == ${failOn}:
        raise OSError("injected fsync failure")
    _real_sync(fd)

_os.fsync = _sync
`);
		expect(changed.status).toBe("ok");
		expect(await manager.snapshotState()).toBeNull();
		expect(readFileSync(path)).toEqual(payload);
		expect(readFileSync(manifestPath)).toEqual(manifest);
	});
});

it.each([true, false])(
	"pi-106yx: gets Windows journal identity without a subprocess (query success: %s)",
	async (ok) => {
		await withSnapshotKernel(async (manager) => {
			const result = await manager.execute(`
import ctypes
import importlib
import subprocess
from unittest.mock import Mock, patch

module = importlib.import_module("rlm.bash")
kernel32 = Mock()
handle = 0x1_0000_0030
kernel32.OpenProcess.return_value = handle

def get_times(handle, creation, exit_time, kernel, user):
    creation._obj.dwHighDateTime = 0x01DAA24A
    creation._obj.dwLowDateTime = 0x6C808040
    return ${ok ? "True" : "False"}

kernel32.GetProcessTimes.side_effect = get_times
with (
    patch.object(ctypes, "WinDLL", return_value=kernel32, create=True),
    patch.object(module.os, "name", "nt"),
    patch.object(
        subprocess, "run", side_effect=AssertionError("unexpected subprocess")
    ),
):
    print(module._process_start_id(42))
kernel32.OpenProcess.assert_called_once_with(0x1000, False, 42)
kernel32.CloseHandle.assert_called_once_with(handle)
`);
			expect(result.status, result.error?.evalue).toBe("ok");
			expect(result.stdout.trim()).toBe(ok ? "win:638508811492491328" : "None");
		});
	},
);
