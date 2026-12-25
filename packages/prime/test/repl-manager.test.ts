import { type ChildProcess, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ENV_PRODUCT_HOME,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import ipython from "../src/ipython.ts";
import { ReplKernelManager } from "../src/kernel/repl-manager.ts";
import { RESTORE_EXECUTION_TIMEOUT_MS } from "../src/kernel/shared.ts";

const python = fileURLToPath(new URL("../runtime/.venv/bin/python", import.meta.url));

it.each(["loose mode", "symlink"] as const)("pi-n5ryg.7: does not accept a journal parent with %s", async (mode) => {
	const dir = mkdtempSync(join(tmpdir(), "prime-parent-"));
	const parent = join(dir, "journal-parent");
	const manager = new ReplKernelManager({ python, cwd: dir, orphanJournalParent: parent });
	try {
		if (mode === "symlink") {
			const target = join(dir, "outside");
			mkdirSync(target, { mode: 0o700 });
			symlinkSync(target, parent, "junction");
			await expect(manager.start()).rejects.toThrow("Kernel journal parent must be an owned directory");
			expect(readdirSync(target)).toEqual([]);
		} else {
			mkdirSync(parent);
			chmodSync(parent, 0o755);
			await manager.start();
			expect(lstatSync(parent).mode & 0o777).toBe(0o700);
		}
	} finally {
		await manager.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});

const oldPayload = Buffer.from("old unreadable snapshot payload");
const oldManifest = Buffer.from('{"savedNames":["old_value"],"skipped":[]}');

function seedSnapshot(path: string, manifestPath: string): void {
	writeFileSync(path, oldPayload);
	writeFileSync(manifestPath, oldManifest);
}

function expectOldPair(path: string, manifestPath: string): void {
	expect(readFileSync(path)).toEqual(oldPayload);
	expect(readFileSync(manifestPath)).toEqual(oldManifest);
}

function recoveryCopies(path: string): string[] {
	return readdirSync(dirname(path))
		.filter((name) => name.startsWith(`${basename(path)}.unrestored-`))
		.map((name) => join(dirname(path), name));
}

function expectKeptPair(path: string, manifestPath: string): string {
	const archives = recoveryCopies(path);
	expect(archives).toHaveLength(1);
	const archive = archives[0];
	expect(readdirSync(archive).sort()).toEqual([basename(path), basename(manifestPath)].sort());
	expectOldPair(join(archive, basename(path)), join(archive, basename(manifestPath)));
	return archive;
}

interface SnapshotWire {
	child: ChildProcess;
	executionQueue: Promise<unknown>;
	protocolRepairPromise: Promise<void>;
	writeLine(request: Record<string, unknown>): Promise<void>;
}

it("#639: closes after bootstrap without moving either original, and reopens those files", async () => {
	const bootstrap = "import rlm";
	await withSnapshotKernel(async (manager, path, manifestPath) => {
		seedSnapshot(path, manifestPath);
		const reopened = new ReplKernelManager({
			python,
			cwd: dirname(path),
			orphanJournalParent: dirname(path),
			bootstrapCode: bootstrap,
			snapshot: { path, manifestPath },
		});
		try {
			for (const attempt of [manager, reopened]) {
				await attempt.start();
				expect(await attempt.restoreState()).toBeNull();
				expect((await attempt.execute(bootstrap, { internal: true })).status).toBe("ok");
				await attempt.shutdown({ snapshot: true });
				expectOldPair(path, manifestPath);
				expect(recoveryCopies(path)).toEqual([]);
			}
		} finally {
			await reopened.kill();
		}
	}, bootstrap);
});

async function withSnapshotKernel(
	verify: (manager: ReplKernelManager, path: string, manifestPath: string) => Promise<void>,
	bootstrapCode?: string,
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "prime-repl-"));
	const path = join(dir, "kernel-state.dill");
	const manifestPath = join(dir, "kernel-state.json");
	const manager = new ReplKernelManager({
		python,
		cwd: dir,
		orphanJournalParent: dir,
		bootstrapCode,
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
	"#639: a restore retry interrupted by %s keeps the snapshot in place",
	async (mode) => {
		await withSnapshotKernel(async (manager, path, manifestPath) => {
			seedSnapshot(path, manifestPath);
			expect(await manager.restoreState()).toBeNull();
			const wire = manager as unknown as SnapshotWire;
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
				const pending = manager.execute("import rlm", { internal: true });
				await entered.promise;
				if (mode === "timeout") await vi.advanceTimersByTimeAsync(RESTORE_EXECUTION_TIMEOUT_MS);
				expect((await pending).status).toBe("ok");
				expect(stub.mock.calls.filter(([request]) => request.type === "restore")).toHaveLength(1);
			} finally {
				stub.mockRestore();
				vi.useRealTimers();
			}
			expect(await manager.snapshotState()).toBeNull();
			await manager.shutdown({ snapshot: true });
			expectOldPair(path, manifestPath);
			expect(recoveryCopies(path)).toEqual([]);
		});
	},
);

it.each(["repair restore times out", "lazy reprovision cannot send restore", "replacement emits corruption"] as const)(
	"#639: a queued snapshot keeps the previous bytes when %s",
	async (failure) => {
		await withSnapshotKernel(async (manager, path, manifestPath) => {
			const wire = manager as unknown as SnapshotWire;
			seedSnapshot(path, manifestPath);
			const cellEntered = Promise.withResolvers<void>();
			const cell = manager
				.execute("import asyncio\nprint('ready')\nawait asyncio.Event().wait()", {
					onStream: () => cellEntered.resolve(),
				})
				.catch((error: unknown) => error);
			await cellEntered.promise;

			const restoreEntered = Promise.withResolvers<void>();
			const lazy = failure === "lazy reprovision cannot send restore";
			const write = wire.writeLine;
			const stub = vi.spyOn(wire, "writeLine").mockImplementation(function (this: typeof wire, request) {
				if (request.type !== "restore") return write.call(this, request);
				restoreEntered.resolve();
				if (lazy) return Promise.reject(new Error("injected restore send failure"));
				// Accept the write without a reply so the repair's deadline expires.
				return Promise.resolve();
			});
			const start = vi.spyOn(manager, "start");
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const cellSlot = wire.executionQueue;
				const snapshot = manager.snapshotState();
				await vi.advanceTimersByTimeAsync(0);
				expect(wire.executionQueue).not.toBe(cellSlot);
				const repairStart = Promise.withResolvers<void>();
				if (lazy) start.mockReturnValueOnce(repairStart.promise);
				wire.child.stdout?.emit("data", Buffer.from("invalid-protocol-frame\n"));
				expect(await cell).toEqual(
					expect.objectContaining({ message: expect.stringContaining("Kernel protocol error") }),
				);
				if (lazy) {
					// Let the queued snapshot join the repair before its start fails.
					await vi.advanceTimersByTimeAsync(0);
					repairStart.reject(new Error("injected repair start failure"));
				}
				expect(await Promise.race([restoreEntered.promise.then(() => "restore"), snapshot])).toBe("restore");
				if (failure === "repair restore times out") {
					await vi.advanceTimersToNextTimerAsync(); // restore deadline
					await vi.advanceTimersToNextTimerAsync(); // interrupt grace
				} else if (!lazy) {
					wire.child.stdout?.emit("data", Buffer.from("invalid-replacement-frame\n"));
				}
				expect(await snapshot).toBeNull();
				expectOldPair(path, manifestPath);
				expect(recoveryCopies(path)).toEqual([]);
			} finally {
				start.mockRestore();
				stub.mockRestore();
				vi.useRealTimers();
			}

			expect((await manager.execute("repaired")).result).toBe("True");
			const observed = vi.spyOn(wire, "writeLine").mockImplementation(function (this: SnapshotWire, request) {
				if (request.type === "snapshot") {
					expectOldPair(path, manifestPath);
					expectKeptPair(path, manifestPath);
				}
				return write.call(this, request);
			});
			try {
				expect((await manager.snapshotState())?.saved).toEqual(["repaired"]);
			} finally {
				observed.mockRestore();
			}
		}, "repaired = True");
	},
);

it.each(["failed write", "already aborted", "stale write", "written despite abort"] as const)(
	"#639: a failed restore only unlocks on a current user frame (%s)",
	async (mode) => {
		await withSnapshotKernel(async (manager, path, manifestPath) => {
			seedSnapshot(path, manifestPath);
			expect(await manager.restoreState()).toBeNull();
			expect((await manager.execute("import asyncio", { internal: true })).status).toBe("ok");
			const wire = manager as unknown as SnapshotWire;
			const write = wire.writeLine;
			const release = Promise.withResolvers<void>();
			const accepted = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const onExecutionStart = vi.fn();
			const abort = new AbortController();
			const code = "print('entered', flush=True)\nawait asyncio.Event().wait()";
			const stub = vi.spyOn(wire, "writeLine").mockImplementation(function (this: SnapshotWire, request) {
				if (request.code !== code) return write.call(this, request);
				if (mode === "failed write") return Promise.reject(new Error("injected execute write failure"));
				const sent = write.call(this, request);
				void sent.then(accepted.resolve, accepted.reject);
				return sent.then(() => release.promise);
			});
			try {
				if (mode === "already aborted") abort.abort();
				const cell = manager.execute(code, {
					signal: abort.signal,
					onExecutionStart,
					onStream: () => entered.resolve(),
				});
				if (mode === "failed write") {
					await expect(cell).rejects.toThrow("injected execute write failure");
					expect(onExecutionStart).toHaveBeenCalledOnce();
				} else if (mode === "already aborted") {
					expect((await cell).status).toBe("aborted");
					expect(onExecutionStart).not.toHaveBeenCalled();
					expect(stub).not.toHaveBeenCalled();
				} else {
					const outcome = cell.catch((error: unknown) => error);
					await Promise.race([Promise.all([entered.promise, accepted.promise]), outcome]);
					if (mode === "stale write") {
						wire.child.stdout?.emit("data", Buffer.from("invalid-protocol-frame\n"));
						expect(await outcome).toEqual(
							expect.objectContaining({ message: expect.stringContaining("Kernel protocol error") }),
						);
						await wire.protocolRepairPromise;
						expect((await manager.execute("import asyncio", { internal: true })).status).toBe("ok");
					} else {
						abort.abort();
						expect(await outcome).toEqual(expect.objectContaining({ status: "aborted" }));
					}
					release.resolve();
				}

				if (mode !== "written despite abort") {
					expect(await manager.pruneOversizedVariables()).toBeNull();
					expect(stub.mock.calls.filter(([request]) => request.type === "snapshot")).toEqual([]);
					expectOldPair(path, manifestPath);
					expect(recoveryCopies(path)).toEqual([]);
					expect((await manager.execute("x = 42\nraise ValueError('after write')")).status).toBe("error");
				}
				expect(await manager.snapshotState()).not.toBeNull();
				expectKeptPair(path, manifestPath);
			} finally {
				release.resolve();
				stub.mockRestore();
			}
		}, "import asyncio");
	},
);

it.each(["moved payload", "moved manifest", "new manifest"] as const)(
	"#639: uses the files present at the first post-cell save (%s)",
	async (change) => {
		await withSnapshotKernel(async (manager, path, manifestPath) => {
			writeFileSync(path, oldPayload);
			if (change !== "new manifest") writeFileSync(manifestPath, oldManifest);
			expect(await manager.restoreState()).toBeNull();
			expect((await manager.execute("import rlm", { internal: true })).status).toBe("ok");
			const notice = manager.takeSnapshotPreservationNotice();
			expect(notice).toContain(`Recovery copy planned at ${path}.unrestored-`);
			const lateManifest = Buffer.from('{"savedNames":["late_name"],"skipped":[]}');
			if (change === "moved payload") renameSync(path, `${path}.moved`);
			else if (change === "moved manifest") renameSync(manifestPath, `${manifestPath}.moved`);
			else {
				expect(notice).toContain("payload-only");
				writeFileSync(manifestPath, lateManifest);
			}

			expect(await manager.pruneOversizedVariables()).toBeNull();
			expect(recoveryCopies(path)).toEqual([]);
			expect((await manager.execute("x = 42")).status).toBe("ok");
			expect((await manager.snapshotState())?.saved).toEqual(["x"]);
			const copies = recoveryCopies(path);
			if (change === "moved payload") {
				expect(copies).toEqual([]);
				expect(readFileSync(`${path}.moved`)).toEqual(oldPayload);
			} else {
				expect(copies).toHaveLength(1);
				expect(readFileSync(join(copies[0], basename(path)))).toEqual(oldPayload);
				if (change === "moved manifest") {
					expect(readdirSync(copies[0])).toEqual([basename(path)]);
					expect(readFileSync(`${manifestPath}.moved`)).toEqual(oldManifest);
				} else expect(readFileSync(join(copies[0], basename(manifestPath)))).toEqual(lateManifest);
			}

			expect((await manager.execute("y = x + 1")).status).toBe("ok");
			await manager.shutdown({ snapshot: true });
			expect(JSON.parse(readFileSync(manifestPath, "utf8")).savedNames).toEqual(["x", "y"]);
			expect(recoveryCopies(path)).toEqual(copies);
		});
	},
);

it("#639: an unsuccessful later restore without a payload clears the old recovery plan", async () => {
	await withSnapshotKernel(async (manager, path, manifestPath) => {
		seedSnapshot(path, manifestPath);
		expect(await manager.restoreState()).toBeNull();
		expect((await manager.execute("import rlm", { internal: true })).status).toBe("ok");
		renameSync(path, `${path}.moved`);
		const wire = manager as unknown as SnapshotWire;
		const write = wire.writeLine;
		const transport = vi.spyOn(wire, "writeLine").mockImplementation(function (this: SnapshotWire, request) {
			if (request.type === "restore") return Promise.reject(new Error("injected restore write failure"));
			return write.call(this, request);
		});
		try {
			expect(await manager.restoreState()).toBeNull();
			expect(manager.takeSnapshotPreservationNotice()).toBe("");
			expect((await manager.execute("x = 42")).status).toBe("ok");
			expect(await manager.snapshotState()).toMatchObject({ saved: ["x"] });
			expect(recoveryCopies(path)).toEqual([]);
			expect(readFileSync(`${path}.moved`)).toEqual(oldPayload);
		} finally {
			transport.mockRestore();
		}
	});
});

it("#639: a done reply before write completion permits the immediate save", async () => {
	await withSnapshotKernel(async (manager, path, manifestPath) => {
		seedSnapshot(path, manifestPath);
		expect(await manager.restoreState()).toBeNull();
		const wire = manager as unknown as SnapshotWire;
		const write = wire.writeLine;
		const completeWrite = Promise.withResolvers<void>();
		const code = "x = 42";
		const transport = vi.spyOn(wire, "writeLine").mockImplementation(function (this: SnapshotWire, request) {
			const sent = write.call(this, request);
			return request.code === code ? sent.then(() => completeWrite.promise) : sent;
		});
		try {
			expect((await manager.execute(code)).status).toBe("ok");
			expect((await manager.snapshotState())?.saved).toEqual(["x"]);
			expectKeptPair(path, manifestPath);
			expect(JSON.parse(readFileSync(manifestPath, "utf8")).savedNames).toEqual(["x"]);
		} finally {
			completeWrite.resolve();
			transport.mockRestore();
		}
	});
});

it("#639: closing after a partial restore and only bootstrap keeps the original pair", async () => {
	await withSnapshotKernel(async (manager, path, manifestPath) => {
		const module = join(dirname(path), "partial_value.py");
		writeFileSync(module, "class Value:\n    pass\n");
		expect((await manager.execute("import partial_value as _partial\nx = 41\ny = _partial.Value()")).status).toBe(
			"ok",
		);
		expect((await manager.snapshotState())?.saved).toEqual(["x", "y"]);
		const payload = readFileSync(path);
		const manifest = readFileSync(manifestPath);
		await manager.restart();
		rmSync(module);
		expect(await manager.restoreState()).toMatchObject({ restored: ["x"], failed: [{ name: "y" }] });
		const wire = vi.spyOn(manager as unknown as SnapshotWire, "writeLine");
		try {
			expect((await manager.execute("import rlm", { internal: true })).status).toBe("ok");
			await manager.shutdown({ snapshot: true });
			expect(wire.mock.calls.filter(([request]) => request.type === "snapshot")).toEqual([]);
			expect(readFileSync(path)).toEqual(payload);
			expect(readFileSync(manifestPath)).toEqual(manifest);
			expect(recoveryCopies(path)).toEqual([]);
		} finally {
			wire.mockRestore();
		}
	});
});

it("#639: publication ENOSPC refuses every queued save and visibly refuses the final save", async () => {
	await withSnapshotKernel(async (manager, path, manifestPath) => {
		seedSnapshot(path, manifestPath);
		expect(await manager.restoreState()).toBeNull();
		expect((await manager.execute("x = 42")).status).toBe("ok");
		const wire = vi.spyOn(manager as unknown as SnapshotWire, "writeLine");
		const rename = fs.renameSync;
		const publish = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (String(to).startsWith(`${path}.unrestored-`))
				throw Object.assign(new Error("injected ENOSPC"), { code: "ENOSPC" });
			rename(from, to);
		});
		syncBuiltinESMExports();
		try {
			expect(await Promise.all([manager.snapshotState(), manager.pruneOversizedVariables()])).toEqual([null, null]);
			expect(manager.takeSnapshotPreservationNotice()).toContain("injected ENOSPC");
			await expect(manager.shutdown({ snapshot: true })).rejects.toThrow("injected ENOSPC");
			expect(wire.mock.calls.filter(([request]) => request.type === "snapshot")).toEqual([]);
			expectOldPair(path, manifestPath);
			expect(readdirSync(dirname(path)).sort()).toEqual([basename(path), basename(manifestPath)].sort());
		} finally {
			publish.mockRestore();
			wire.mockRestore();
			syncBuiltinESMExports();
		}
	});
});

it("#639: interruption before publication leaves both original digests and no published copy", () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-recovery-interrupt-"));
	const path = join(dir, "kernel-state.dill");
	const manifestPath = join(dir, "kernel-state.json");
	const module = new URL("../src/kernel/repl-manager.ts", import.meta.url).href;
	try {
		seedSnapshot(path, manifestPath);
		const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
		const before = [digest(path), digest(manifestPath)];
		const child = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { ReplKernelManager } from ${JSON.stringify(module)};
const path = ${JSON.stringify(path)};
const manifestPath = ${JSON.stringify(manifestPath)};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
	if (to.startsWith(path + ".unrestored-")) {
		assert.deepEqual(fs.readdirSync(from).sort(), ["kernel-state.dill", "kernel-state.json"]);
		process.exit(23);
	}
	rename(from, to);
};
syncBuiltinESMExports();
const dir = ${JSON.stringify(dir)};
const manager = new ReplKernelManager({ python: ${JSON.stringify(python)}, cwd: dir, orphanJournalParent: dir, snapshot: { path, manifestPath } });
await manager.start();
assert.equal(await manager.restoreState(), null);
assert.equal((await manager.execute("x = 42")).status, "ok");
await manager.shutdown({ snapshot: true });
`,
			],
			{ cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 4_000 },
		);
		expect(child.error).toBeUndefined();
		expect(child.status, child.stderr).toBe(23);
		expect([digest(path), digest(manifestPath)]).toEqual(before);
		expect(recoveryCopies(path)).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("#639: preserves once across explicit, debounced and final saves, including copy fallback", async () => {
	await withSnapshotKernel(async (manager, path, manifestPath) => {
		seedSnapshot(path, manifestPath);
		expect(await manager.restoreState()).toBeNull();
		expect((await manager.execute("x = 42")).status).toBe("ok");
		const link = vi.spyOn(fs, "linkSync").mockImplementation(() => {
			throw Object.assign(new Error("injected EXDEV"), { code: "EXDEV" });
		});
		syncBuiltinESMExports();
		try {
			expect((await manager.snapshotState())?.saved).toContain("x");
		} finally {
			link.mockRestore();
			syncBuiltinESMExports();
		}
		const recovery = expectKeptPair(path, manifestPath);
		const snapshotter = manager as unknown as { captureSnapshot(): ReturnType<ReplKernelManager["snapshotState"]> };
		const capture = snapshotter.captureSnapshot;
		const finished = Promise.withResolvers<Awaited<ReturnType<ReplKernelManager["snapshotState"]>>>();
		const debounced = vi.spyOn(snapshotter, "captureSnapshot").mockImplementationOnce(function (
			this: typeof snapshotter,
		) {
			const result = capture.call(this);
			void result.then(finished.resolve, finished.reject);
			return result;
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			expect((await manager.execute("y = 43")).status).toBe("ok");
			await vi.advanceTimersByTimeAsync(60_000);
			expect((await finished.promise)?.saved).toContain("y");
			expect(expectKeptPair(path, manifestPath)).toBe(recovery);
			expect((await manager.execute("z = 44")).status).toBe("ok");
			await manager.shutdown({ snapshot: true });
			expect(JSON.parse(readFileSync(manifestPath, "utf8")).savedNames).toEqual(["x", "y", "z"]);
			expect(expectKeptPair(path, manifestPath)).toBe(recovery);
		} finally {
			debounced.mockRestore();
			vi.useRealTimers();
		}
	});
});

it("#639: a healthy restore still replaces the active pair without a recovery directory", async () => {
	await withSnapshotKernel(async (manager, path, manifestPath) => {
		expect((await manager.execute("x = 41")).status).toBe("ok");
		expect((await manager.snapshotState())?.saved).toEqual(["x"]);
		const payload = readFileSync(path);
		const manifest = readFileSync(manifestPath);
		await manager.restart();
		expect((await manager.restoreState())?.restored).toEqual(["x"]);
		expect((await manager.execute("y = x + 1\ny")).result).toBe("42");
		await manager.shutdown({ snapshot: true });
		expect(readFileSync(path)).not.toEqual(payload);
		expect(readFileSync(manifestPath)).not.toEqual(manifest);
		expect(JSON.parse(readFileSync(manifestPath, "utf8")).savedNames).toEqual(["x", "y"]);
		expect(recoveryCopies(path)).toEqual([]);
	});
});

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

it("R2-4: failed restore without retry preserves saved bytes during disposal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-repl-"));
	const path = join(dir, "kernel-state.dill");
	const saved = Buffer.from("broken-payload-that-must-not-be-overwritten");
	writeFileSync(path, saved);
	const manager = new ReplKernelManager({
		python,
		cwd: dir,
		orphanJournalParent: dir,
		snapshot: { path, manifestPath: join(dir, "kernel-state.json") },
	});
	try {
		await manager.start();
		expect(await manager.restoreState()).toBeNull();
		await manager.shutdown({ snapshot: true });
		expect(readFileSync(path)).toEqual(saved);
	} finally {
		await manager.shutdown({ snapshot: false });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("F6: kernel startup leaves pi's signal handlers alone and removes the journal on synchronous host exit", () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-exit-"));
	const parent = join(dir, "journals");
	const module = new URL("../src/kernel/repl-manager.ts", import.meta.url).href;
	try {
		const child = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

// pi's own module-load listeners (signal-exit) belong to the baseline; only Prime's module may add none.
await import("@earendil-works/pi-coding-agent");
const signals = ["SIGINT", "SIGTERM", "beforeExit"];
const before = signals.map((signal) => process.rawListeners(signal));
const { ReplKernelManager } = await import(${JSON.stringify(module)});
const manager = new ReplKernelManager({ python: ${JSON.stringify(python)}, cwd: ${JSON.stringify(dir)}, orphanJournalParent: ${JSON.stringify(parent)} });
await manager.start();
assert.deepEqual(signals.map((signal) => process.rawListeners(signal)), before);
assert.equal(readdirSync(${JSON.stringify(parent)}).length, 1);
process.exit(23);
`,
			],
			{ cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 4_000 },
		);
		expect(child.error).toBeUndefined();
		expect(child.status, child.stderr).toBe(23);
		expect(readdirSync(parent)).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("AC-5 (#256): busy shutdown interrupts the active cell, snapshots prior state without replay, and surfaces snapshot failure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-busy-snap-"));
	const path = join(dir, "kernel-state.dill");
	const manifestPath = join(dir, "kernel-state.json");
	const busyLog = join(dir, "busy-runs.log");
	const first = new ReplKernelManager({
		python,
		cwd: dir,
		orphanJournalParent: dir,
		snapshot: { path, manifestPath, debounceMs: 60_000 },
	});
	const reopened = new ReplKernelManager({
		python,
		cwd: dir,
		orphanJournalParent: dir,
		snapshot: { path, manifestPath, debounceMs: 60_000 },
	});
	try {
		await first.start();
		expect((await first.execute("import asyncio\ncommitted = 41")).status).toBe("ok");
		const started = Promise.withResolvers<void>();
		const busy = first.execute(
			`from pathlib import Path\nwith Path(${JSON.stringify(busyLog)}).open("a") as f:\n    f.write("run\\n")\nprint("BUSY_READY", flush=True)\nawait asyncio.Event().wait()\nafter_busy = 99`,
			{
				onStream: (chunk) => {
					if (chunk.includes("BUSY_READY")) started.resolve();
				},
			},
		);
		await started.promise;
		await first.shutdown({ snapshot: true });
		const busyResult = await busy;
		expect(busyResult.status).not.toBe("ok");

		await reopened.start();
		const restored = await reopened.restoreState();
		expect(restored?.restored).toContain("committed");
		expect((await reopened.execute("committed")).result).toBe("41");
		expect((await reopened.execute("'after_busy' in globals()")).result).toBe("False");
		expect(readFileSync(busyLog, "utf8").trim().split("\n")).toEqual(["run"]);

		// Rejection: unwritable final snapshot target surfaces visibly while stopping the kernel.
		rmSync(path, { force: true });
		mkdirSync(path, { recursive: true });
		await expect(reopened.shutdown({ snapshot: true })).rejects.toThrow(/snapshot/i);
		expect(reopened.isDefunct).toBe(true);
	} finally {
		await first.kill();
		await reopened.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("AC-7: missing declared Python skill fails visibly with setup hint and triggers no installer or network call", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-missing-skill-"));
	const agentDir = join(dir, "agent");
	const productDir = join(dir, "product");
	const binDir = join(dir, "bin");
	const uvMarker = join(dir, "uv-invoked");
	const skillDir = join(agentDir, "skills", "missing-tool");
	mkdirSync(join(skillDir, "src", "missing_tool"), { recursive: true });
	mkdirSync(productDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(skillDir, "SKILL.md"),
		"---\nname: missing-tool\ndescription: Uninstalled Python skill fixture\n---\nUse `import missing_tool`.\n",
	);
	writeFileSync(join(skillDir, "pyproject.toml"), '[project]\nname = "missing-tool"\nversion = "0.1.0"\n');
	writeFileSync(join(skillDir, "src", "missing_tool", "__init__.py"), "def ping():\n    return 'pong'\n");
	writeFileSync(join(binDir, "uv"), `#!/bin/sh\n: > "${uvMarker}"\nexit 99\n`, { mode: 0o700 });

	vi.stubEnv(`${ENV_PREFIX}_KERNEL_PYTHON`, python);
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv(ENV_PRODUCT_HOME, productDir);
	vi.stubEnv("PATH", binDir);
	const network = vi.fn(() => {
		throw new Error("No network is allowed");
	});
	vi.stubGlobal("fetch", network);
	const tcp = vi.spyOn(net, "connect");
	const secure = vi.spyOn(tls, "connect");

	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: join(dir, "models.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const runtime = await createAgentSessionRuntime(
		async ({ sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd: dir,
				agentDir,
				modelRuntime,
				settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off" }),
				resourceLoaderOptions: {
					extensionFactories: [ipython],
					noExtensions: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
					tools: ["ipython"],
				})),
				services,
				diagnostics: services.diagnostics,
			};
		},
		{ cwd: dir, agentDir, sessionManager: SessionManager.inMemory(dir) },
	);
	try {
		await runtime.session.bindExtensions({});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("ipython", { code: "import missing_tool" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await runtime.session.prompt("Import uninstalled Python skill");
		const result = runtime.session.messages.findLast((m): m is ToolResultMessage => m.role === "toolResult")!;
		const output = result.content
			.filter((b) => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		expect(result.isError).toBe(true);
		expect(output).toContain("ModuleNotFoundError");
		expect(output).toContain("missing_tool");
		expect(output).toContain(`${ENV_PREFIX}_KERNEL_PYTHON`);
		expect(output).toContain(python);
		expect(existsSync(uvMarker)).toBe(false);
		expect(network).not.toHaveBeenCalled();
		expect(tcp).not.toHaveBeenCalled();
		expect(secure).not.toHaveBeenCalled();
	} finally {
		await runtime.dispose();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("AC-6: settled aborted cell reports isActiveCell=false for late host requests during cleanup", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-settled-hostreq-"));
	const observed: Array<{ cellId?: string; isActiveCell: boolean }> = [];
	const lateArrived = Promise.withResolvers<void>();
	const connected = Promise.withResolvers<net.Socket>();
	const gate = net.createServer((socket) => connected.resolve(socket));
	await new Promise<void>((resolve) => gate.listen(0, "127.0.0.1", resolve));
	const address = gate.address();
	if (!address || typeof address === "string") throw new Error("Gate server did not bind a port");
	const manager = new ReplKernelManager({
		python,
		cwd: dir,
		orphanJournalParent: dir,
		hostHandlers: {
			"probe.late": async (_payload, context) => {
				observed.push({ cellId: context?.cellId, isActiveCell: context?.isActiveCell ?? false });
				lateArrived.resolve();
				return { ok: true };
			},
		},
	});
	try {
		await manager.start();
		const entered = Promise.withResolvers<void>();
		const abort = new AbortController();
		const run = manager.execute(
			`import asyncio, rlm
try:
    print("ENTERED", flush=True)
    await asyncio.Event().wait()
except BaseException:
    reader, writer = await asyncio.open_connection("127.0.0.1", ${address.port})
    try:
        while True:
            try:
                data = await reader.read(1)
                if data or data == b"":
                    break
            except BaseException:
                pass
    finally:
        writer.close()
    await rlm.host_request("probe.late", {})
    raise`,
			{
				signal: abort.signal,
				onStream: (chunk) => {
					if (chunk.includes("ENTERED")) entered.resolve();
				},
			},
		);
		await entered.promise;
		abort.abort();
		const [settledResult, peer] = await Promise.all([run, connected.promise]);
		expect(settledResult.status).toBe("aborted");
		peer.end("g");
		await lateArrived.promise;
		expect(observed).toHaveLength(1);
		expect(observed[0]?.isActiveCell).toBe(false);
	} finally {
		gate.close();
		await manager.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("AC-7: _MissingSkillFinder hints on missing top-level skills but ignores missing submodules", async () => {
	const dir = mkdtempSync(join(tmpdir(), "prime-missing-submodule-"));
	const manager = new ReplKernelManager({ python, cwd: dir, orphanJournalParent: dir });
	try {
		await manager.start();
		const result = await manager.execute(`
import sys, types
from rlm.skill import prepare_skills

prepare_skills(["missing_top_skill"], "Run pi-agent kernel setup.")
try:
    import missing_top_skill
    top_err = "unexpected"
except ModuleNotFoundError as exc:
    top_err = str(exc)

pkg = types.ModuleType("missing_top_skill")
pkg.__path__ = []
sys.modules["missing_top_skill"] = pkg
try:
    import missing_top_skill.nonexistent_sub
    sub_err = "unexpected"
except ModuleNotFoundError as exc:
    sub_err = str(exc)

f"{top_err}|||{sub_err}"
`);
		expect(result.status, result.error?.evalue).toBe("ok");
		const [topErr, subErr] = (result.result ?? "").replace(/^'|'$/g, "").split("|||");
		expect(topErr).toContain("Python skill 'missing_top_skill' is not installed");
		expect(topErr).toContain("Run pi-agent kernel setup.");
		expect(subErr).toContain("No module named 'missing_top_skill.nonexistent_sub'");
		expect(subErr).not.toContain("not installed in the kernel environment");
	} finally {
		await manager.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});
