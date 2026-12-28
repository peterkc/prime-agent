import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { describe, expect, it, vi } from "vitest";
import { repositoryRootForSocket } from "../src/cli/repository-daemon.js";
import { createDeferred } from "../src/core/kernel/shared.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import {
	acquireDaemonSocketPathLease,
	cleanupDaemonSocketPath,
	DaemonSocketPathLease,
	defaultDaemonSocketDir,
	defaultDaemonSocketPath,
	getDaemonSocketIdentity,
	isDefaultDaemonSocketPath,
	normalizeSocketPath,
	prepareDaemonSocketPath,
} from "../src/modes/daemon/daemon-socket.js";
import { currentDaemonStateRoot } from "../src/modes/daemon/daemon-state-root.js";
import { DaemonWorkerClient } from "../src/modes/daemon/daemon-worker-client.js";

vi.mock("node:fs", { spy: true });

describe("normalizeSocketPath", () => {
	it("normalizes equivalent Unix spellings", () => {
		if (process.platform === "win32") return;
		expect(normalizeSocketPath("/a//b.sock/")).toBe("/a/b.sock");
	});
});

describe("defaultDaemonSocketPath", () => {
	it("uses a fixed Windows named pipe path", () => {
		if (process.platform !== "win32") {
			return;
		}

		expect(defaultDaemonSocketPath()).toBe("\\\\.\\pipe\\prime-agent-daemon");
	});

	it("uses a per-user Unix socket directory", () => {
		if (process.platform === "win32") {
			return;
		}

		const suffix = typeof process.getuid === "function" ? String(process.getuid()) : "user";
		const socketPath = defaultDaemonSocketPath();

		expect(dirname(socketPath)).toBe(join(tmpdir(), `prime-agent-${suffix}`));
		expect(basename(socketPath)).toBe("daemon.sock");
	});

	it("checks a live daemon before acquiring the socket path lock", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-live-"));
		const socketPath = join(dir, "daemon.sock");
		let observedLock: boolean | undefined;
		const server = createServer((socket) => {
			observedLock = existsSync(`${socketPath}.lock`);
			socket.destroy();
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(socketPath, resolve);
			});

			await expect(prepareDaemonSocketPath(socketPath)).rejects.toThrow(/socket already in use/i);
			expect(observedLock).toBe(false);
		} finally {
			if (server.listening) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not wait on a stale lock when no socket path exists", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-stale-lock-"));
		const socketPath = join(dir, "daemon.sock");
		mkdirSync(`${socketPath}.lock`);
		let prepared = false;
		try {
			await Promise.race([
				prepareDaemonSocketPath(socketPath).then(() => {
					prepared = true;
				}),
				new Promise<void>((resolve) => setTimeout(resolve, 250)),
			]);
			expect(prepared).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not unlink a replacement daemon's socket during delayed cleanup", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-ownership-"));
		const socketPath = join(dir, "daemon.sock");
		const oldServer = createServer();
		const replacementServer = createServer();
		try {
			await new Promise<void>((resolve, reject) => {
				oldServer.once("error", reject);
				oldServer.listen(socketPath, resolve);
			});
			const oldIdentity = getDaemonSocketIdentity(socketPath);
			if (!oldIdentity) {
				throw new Error("Expected a Unix daemon socket identity");
			}

			unlinkSync(socketPath);
			await new Promise<void>((resolve, reject) => {
				replacementServer.once("error", reject);
				replacementServer.listen(socketPath, resolve);
			});

			cleanupDaemonSocketPath(socketPath, oldIdentity);

			await expect(
				new Promise<void>((resolve, reject) => {
					const client = createConnection(socketPath);
					client.once("connect", () => {
						client.destroy();
						resolve();
					});
					client.once("error", reject);
				}),
			).resolves.toBeUndefined();
		} finally {
			await Promise.all(
				[oldServer, replacementServer].map(
					(server) =>
						new Promise<void>((resolve) => {
							server.close(() => resolve());
						}),
				),
			);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not unlink a socket while another daemon owns the path lock", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-lock-"));
		const socketPath = join(dir, "daemon.sock");
		const server = createServer();
		let releaseLock: (() => Promise<void>) | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(socketPath, resolve);
			});
			const identity = getDaemonSocketIdentity(socketPath);
			if (!identity) {
				throw new Error("Expected a Unix daemon socket identity");
			}
			releaseLock = await lockfile.lock(socketPath, { realpath: false });

			cleanupDaemonSocketPath(socketPath, identity);

			await expect(
				new Promise<void>((resolve, reject) => {
					const client = createConnection(socketPath);
					client.once("connect", () => {
						client.destroy();
						resolve();
					});
					client.once("error", reject);
				}),
			).resolves.toBeUndefined();
		} finally {
			await releaseLock?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not remove a replacement socket that appears while stale cleanup is pending", async () => {
		if (process.platform === "win32") {
			return;
		}

		const dir = mkdtempSync(join(tmpdir(), "pa-socket-startup-"));
		const socketPath = join(dir, "daemon.sock");
		const staleOwner = spawn(
			process.execPath,
			[
				"-e",
				"const { createServer } = require('node:net'); const server = createServer(); server.listen(process.argv[1], () => process.stdout.write('ready'));",
				socketPath,
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		const replacementServer = createServer();
		let replacementTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				staleOwner.stdout?.once("data", () => resolve());
				staleOwner.once("error", reject);
				staleOwner.once("exit", (code) => {
					if (code !== null && code !== 0) {
						reject(new Error(`Stale socket owner exited before listening: ${code}`));
					}
				});
			});
			staleOwner.kill("SIGKILL");
			await new Promise<void>((resolve) => staleOwner.once("close", () => resolve()));
			expect(existsSync(socketPath)).toBe(true);

			const replacementListening = new Promise<void>((resolve, reject) => {
				replacementTimer = setTimeout(() => {
					try {
						if (existsSync(socketPath)) {
							unlinkSync(socketPath);
						}
						replacementServer.once("error", reject);
						replacementServer.listen(socketPath, resolve);
					} catch (error) {
						reject(error);
					}
				}, 50);
			});

			await expect(prepareDaemonSocketPath(socketPath)).rejects.toThrow(
				/socket (already in use|changed ownership)/i,
			);
			await replacementListening;
			await expect(
				new Promise<void>((resolve, reject) => {
					const client = createConnection(socketPath);
					client.once("connect", () => {
						client.destroy();
						resolve();
					});
					client.once("error", reject);
				}),
			).resolves.toBeUndefined();
		} finally {
			if (replacementTimer) {
				clearTimeout(replacementTimer);
			}
			if (staleOwner.exitCode === null && staleOwner.signalCode === null) {
				staleOwner.kill("SIGKILL");
			}
			if (replacementServer.listening) {
				await new Promise<void>((resolve) => replacementServer.close(() => resolve()));
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform === "win32")("DaemonSocketPathLease compromise hardening", () => {
	it("records compromise without rethrowing listener failures", () => {
		const lease = new DaemonSocketPathLease("/tmp/test.sock", () => Promise.resolve());
		const observed: Error[] = [];
		lease.onCompromised(() => {
			throw new Error("listener failed");
		});
		lease.onCompromised((error) => observed.push(error));

		expect(() => lease.recordCompromise(new Error("lock update failed"))).not.toThrow();
		expect(lease.compromise?.message).toBe("lock update failed");
		expect(observed).toHaveLength(1);
	});

	it("does not unlink a successor socket after the old lease is compromised", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pa-socket-compromise-"));
		const socketPath = join(dir, "daemon.sock");
		const server = createServer();
		try {
			await new Promise<void>((resolve) => server.listen(socketPath, resolve));
			const identity = getDaemonSocketIdentity(socketPath);
			const lease = new DaemonSocketPathLease(socketPath, () => Promise.resolve());
			lease.recordCompromise(new Error("lock stolen"));

			cleanupDaemonSocketPath(socketPath, identity, lease);
			expect(existsSync(socketPath)).toBe(true);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// test-policy: allow conditional-or-disabled-test -- Unix socket paths and ownership are not used by Windows named pipes.
describe.skipIf(process.platform === "win32")("#175 Unix socket path budget", () => {
	function withTempRoot(run: (root: string, fallbackDir: string) => Promise<void>, uid = process.getuid?.()) {
		return async () => {
			const parent = mkdtempSync("/tmp/pa175-");
			const root = join(parent, "é".repeat(60));
			const fallbackDir = join(
				"/tmp",
				`prime-agent-${uid}-${createHash("sha256").update(root).digest("hex").slice(0, 12)}`,
			);
			try {
				mkdirSync(root);
				vi.stubEnv("TMPDIR", root);
				await run(root, fallbackDir);
			} finally {
				vi.restoreAllMocks();
				vi.unstubAllEnvs();
				rmSync(fallbackDir, { recursive: true, force: true });
				rmSync(parent, { recursive: true, force: true });
			}
		};
	}

	it(
		"uses a stable, private fallback for a long UTF-8 temporary root",
		withTempRoot(async (_root, fallbackDir) => {
			const socketPath = join(fallbackDir, "daemon.sock");
			expect(existsSync(fallbackDir)).toBe(false);
			expect(defaultDaemonSocketPath()).toBe(socketPath);
			expect(existsSync(fallbackDir)).toBe(false);
			await prepareDaemonSocketPath(socketPath);
			const initial = lstatSync(fallbackDir);
			expect(initial.uid).toBe(process.getuid?.());
			expect(initial.mode & 0o7777).toBe(0o700);
			expect(defaultDaemonSocketDir()).toBe(fallbackDir);
			expect(currentDaemonStateRoot().defaultSocketPath).toBe(socketPath);
			expect(Buffer.byteLength(join(fallbackDir, "worker-0123456789ab-0123456789ab.sock"))).toBeLessThanOrEqual(103);
			const lease = await acquireDaemonSocketPathLease(socketPath);
			try {
				await prepareDaemonSocketPath(socketPath, lease);
				const stat = lstatSync(fallbackDir);
				expect(stat.uid).toBe(process.getuid?.());
				expect(stat.mode & 0o777).toBe(0o700);
				expect(stat.ino).toBe(initial.ino);
				expect(defaultDaemonSocketPath()).toBe(socketPath);
			} finally {
				await lease?.release();
			}
		}),
	);

	it(
		"accepts a private fallback directory after a concurrent creation",
		withTempRoot(async (_root, fallbackDir) => {
			mkdirSync(fallbackDir, { mode: 0o700 });
			const before = lstatSync(fallbackDir);
			const parent = lstatSync("/tmp");
			const readStat = vi.spyOn(fs, "lstatSync").mockReturnValueOnce(parent).mockReturnValueOnce(undefined);
			const createDirectory = vi.spyOn(fs, "mkdirSync").mockClear();
			try {
				await prepareDaemonSocketPath(join(fallbackDir, "daemon.sock"));
				expect(createDirectory).toHaveBeenCalledExactlyOnceWith(fallbackDir, { mode: 0o700 });
				expect(lstatSync(fallbackDir).ino).toBe(before.ino);
			} finally {
				readStat.mockReset();
				createDirectory.mockReset();
			}
		}),
	);

	it(
		"#175 budgets a relative temp root using its absolute path",
		withTempRoot(async (root) => {
			const previousCwd = process.cwd();
			process.chdir(root);
			const resolved = process.cwd();
			const fallback = join(
				"/tmp",
				`prime-agent-${process.getuid?.()}-${createHash("sha256").update(resolved).digest("hex").slice(0, 12)}`,
			);
			try {
				vi.stubEnv("TMPDIR", ".");
				expect(defaultDaemonSocketDir()).toBe(fallback);
				expect(existsSync(fallback)).toBe(false);
			} finally {
				process.chdir(previousCwd);
				rmSync(fallback, { recursive: true, force: true });
			}
		}),
	);

	it(
		"#175 accepts a fresh private directory with inherited setgid",
		withTempRoot(async (root, fallbackDir) => {
			// Model the mode Linux returns after mkdir under a setgid parent.
			const parent = lstatSync("/tmp");
			const inherited = Object.assign(lstatSync(root), { mode: 0o042700 });
			vi.spyOn(fs, "lstatSync")
				.mockReturnValueOnce(parent)
				.mockReturnValueOnce(undefined)
				.mockReturnValueOnce(inherited);
			await expect(prepareDaemonSocketPath(join(fallbackDir, "daemon.sock"))).resolves.toBeUndefined();
			expect(existsSync(fallbackDir)).toBe(true);
		}),
	);

	it.each([
		["loose", DaemonClient],
		["foreign-owned", DaemonClient],
		["loose", DaemonWorkerClient],
		["foreign-owned", DaemonWorkerClient],
	] as const)("#175 rejects a %s explicit shared socket before connecting (%s)", async (kind, Client) => {
		const uid = kind === "foreign-owned" ? 123456789 : process.getuid?.();
		await withTempRoot(async (_root, fallbackDir) => {
			mkdirSync(fallbackDir, { mode: 0o700 });
			if (kind === "loose") chmodSync(fallbackDir, 0o755);
			else vi.spyOn(process, "getuid").mockReturnValue(123456789);
			const client = new Client(join(fallbackDir, "explicit.sock"));
			try {
				await expect(client.connect()).rejects.toThrow(kind === "loose" ? /0700 permissions/ : /not owned/);
				expect(client.isConnected).toBe(false);
			} finally {
				client.close();
			}
		}, uid)();
	});

	it("#175 connects to an unrelated explicit socket without preparing the shared fallback", async () => {
		const root = mkdtempSync("/tmp/pa175-client-");
		const tempRoot = join(root, "é".repeat(60));
		const fallback = join(
			"/tmp",
			`prime-agent-${process.getuid?.()}-${createHash("sha256").update(tempRoot).digest("hex").slice(0, 12)}`,
		);
		const socketPath = join(root, "custom.sock");
		const client = new DaemonClient(socketPath);
		const server = createServer((connection) => connection.end());
		try {
			vi.stubEnv("TMPDIR", tempRoot);
			await new Promise<void>((resolve) => server.listen(socketPath, resolve));
			await expect(client.connect()).resolves.toBeUndefined();
			expect(existsSync(fallback)).toBe(false);
		} finally {
			client.close();
			if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
			vi.unstubAllEnvs();
			rmSync(fallback, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([true, false])(
		"#175 server cleanup preserves a socket in an unsafe shared directory (lease: %s)",
		async (withLease) =>
			withTempRoot(async (_root, fallbackDir) => {
				const socketPath = join(fallbackDir, "daemon.sock");
				const lease = withLease ? await acquireDaemonSocketPathLease(socketPath) : undefined;
				if (!withLease) mkdirSync(fallbackDir, { mode: 0o700 });
				const listener = createServer();
				try {
					await new Promise<void>((resolve, reject) => listener.listen(socketPath, resolve).once("error", reject));
					const identity = getDaemonSocketIdentity(socketPath);
					chmodSync(fallbackDir, 0o755);
					const acquire = vi.spyOn(lockfile, "lockSync").mockImplementation(() => {
						throw new Error("unexpected lock attempt");
					});
					cleanupDaemonSocketPath(socketPath, identity, lease);
					expect(acquire).not.toHaveBeenCalled();
					expect(existsSync(socketPath)).toBe(true);
				} finally {
					chmodSync(fallbackDir, 0o700);
					await lease?.release();
					await new Promise<void>((resolve) => listener.close(() => resolve()));
				}
			})(),
	);

	it.each([501, 12345])("preserves the exact legacy path at the worker limit (uid %s)", (uid) => {
		vi.spyOn(process, "getuid").mockReturnValue(uid);
		const suffix = `prime-agent-${uid}`;
		const limit = process.platform === "linux" ? 107 : 103;
		const normalRoot = `/tmp/${"a".repeat(limit - Buffer.byteLength(join("/tmp", suffix, "worker-0123456789ab-0123456789ab.sock")) - 1)}`;
		try {
			vi.stubEnv("TMPDIR", normalRoot);
			expect(Buffer.byteLength(join(normalRoot, suffix, "worker-0123456789ab-0123456789ab.sock"))).toBe(limit);
			expect(defaultDaemonSocketPath()).toBe(join(normalRoot, suffix, "daemon.sock"));
			const longRoot = `${normalRoot}a`;
			vi.stubEnv("TMPDIR", longRoot);
			const key = createHash("sha256").update(longRoot).digest("hex").slice(0, 12);
			expect(isDefaultDaemonSocketPath(join("/tmp", `${suffix}-${key}`, "daemon.sock"))).toBe(true);
			expect(isDefaultDaemonSocketPath(join(longRoot, suffix, "daemon.sock"))).toBe(false);
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
		}
	});

	it.each([
		["lease", acquireDaemonSocketPathLease],
		["prepare", prepareDaemonSocketPath],
	] as const)("rejects oversized explicit paths before %s creates the default dir", async (_name, prepare) => {
		const root = mkdtempSync("/tmp/pa175-");
		try {
			vi.stubEnv("TMPDIR", root);
			const dir = defaultDaemonSocketDir();
			const socketPath = join(dir, "é".repeat(60));
			const preparing = prepare(socketPath);
			try {
				await expect(preparing).rejects.toThrow(/socket path.*too long/i);
				expect(existsSync(dir)).toBe(false);
			} finally {
				const lease = await preparing.catch(() => undefined);
				if (lease instanceof DaemonSocketPathLease) await lease.release();
			}
		} finally {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it(
		"refuses a loose fallback directory without changing it",
		withTempRoot(async (_root, fallbackDir) => {
			mkdirSync(fallbackDir, { mode: 0o700 });
			chmodSync(fallbackDir, 0o755);
			expect(defaultDaemonSocketPath()).toBe(join(fallbackDir, "daemon.sock"));
			await expect(prepareDaemonSocketPath(join(fallbackDir, "daemon.sock"))).rejects.toThrow(/permissions/i);
			expect(lstatSync(fallbackDir).mode & 0o777).toBe(0o755);
		}),
	);

	it(
		"refuses a fallback directory belonging to a different uid",
		withTempRoot(async (_root, fallbackDir) => {
			mkdirSync(fallbackDir, { mode: 0o700 });
			vi.spyOn(process, "getuid").mockReturnValue(123456789);
			expect(defaultDaemonSocketPath()).toBe(join(fallbackDir, "daemon.sock"));
			await expect(prepareDaemonSocketPath(join(fallbackDir, "daemon.sock"))).rejects.toThrow(/not owned/i);
		}, 123456789),
	);

	it.each(["file", "symlink"])("refuses a non-directory fallback during bind preparation (%s)", async (kind) => {
		await withTempRoot(async (root, fallbackDir) => {
			if (kind === "file") fs.writeFileSync(fallbackDir, "not a directory");
			else fs.symlinkSync(root, fallbackDir);
			await expect(prepareDaemonSocketPath(join(fallbackDir, "daemon.sock"))).rejects.toThrow(/not a directory/i);
		})();
	});

	it("prepares an explicit socket without consulting the default fallback parent", async () => {
		const root = mkdtempSync("/tmp/pa175-");
		try {
			vi.stubEnv("TMPDIR", join(root, "é".repeat(60)));
			const unsafeParent = Object.assign(fs.statSync("/tmp"), { uid: 1 });
			const readStat = vi.spyOn(fs, "statSync").mockClear().mockReturnValueOnce(unsafeParent);
			const socketPath = join(root, "custom.sock");
			await expect(prepareDaemonSocketPath(socketPath)).resolves.toBeUndefined();
			expect(repositoryRootForSocket(root, socketPath)).toBeUndefined();
			expect(readStat).not.toHaveBeenCalledWith("/tmp");
		} finally {
			vi.mocked(fs.statSync).mockReset();
			vi.mocked(fs.lstatSync).mockReset();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves the legacy default under a current-user-owned /tmp", async () => {
		const fixture = mkdtempSync("/tmp/pa175-");
		try {
			const uid = 12345;
			vi.spyOn(process, "getuid").mockReturnValue(uid);
			vi.stubEnv("TMPDIR", "/tmp");
			const directory = Object.assign(lstatSync(fixture), { uid, mode: 0o040700 });
			vi.spyOn(fs, "statSync").mockReturnValue(directory);
			vi.spyOn(fs, "lstatSync").mockReturnValue(directory);
			expect(defaultDaemonSocketPath()).toBe(`/tmp/prime-agent-${uid}/daemon.sock`);
			await expect(prepareDaemonSocketPath(defaultDaemonSocketPath())).resolves.toBeUndefined();
		} finally {
			vi.mocked(fs.statSync).mockReset();
			vi.mocked(fs.lstatSync).mockReset();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(fixture, { recursive: true, force: true });
		}
	});

	it("validates directory permissions for the legacy default under /tmp", async () => {
		const fixture = mkdtempSync("/tmp/pa175-");
		try {
			vi.stubEnv("TMPDIR", "/tmp");
			const parent = lstatSync("/tmp");
			const directory = lstatSync(fixture);
			const readStat = vi.spyOn(fs, "lstatSync");
			readStat.mockImplementation((path) =>
				path === "/tmp" ? parent : Object.assign(directory, { mode: 0o040755 }),
			);
			await expect(prepareDaemonSocketPath(defaultDaemonSocketPath())).rejects.toThrow(/permissions/i);
		} finally {
			vi.mocked(fs.statSync).mockReset();
			vi.mocked(fs.lstatSync).mockReset();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(fixture, { recursive: true, force: true });
		}
	});

	it("preserves the normal default directory and repairs its permissions", async () => {
		const root = mkdtempSync("/tmp/pa175-");
		try {
			vi.stubEnv("TMPDIR", root);
			const dir = join(root, `prime-agent-${process.getuid?.()}`);
			mkdirSync(dir, { mode: 0o700 });
			chmodSync(dir, 0o755);
			expect(defaultDaemonSocketPath()).toBe(join(dir, "daemon.sock"));
			await prepareDaemonSocketPath(defaultDaemonSocketPath());
			expect(lstatSync(dir).mode & 0o777).toBe(0o700);
		} finally {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("accepts an explicit path at the platform byte limit", async () => {
		const root = mkdtempSync("/tmp/pa175-");
		try {
			const limit = process.platform === "linux" ? 107 : 103;
			const socketPath = join(root, "a".repeat(limit - Buffer.byteLength(root) - 1));
			const lease = await acquireDaemonSocketPathLease(socketPath);
			try {
				await expect(prepareDaemonSocketPath(socketPath, lease)).resolves.toBeUndefined();
			} finally {
				await lease?.release();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["a missing folder", "ENOENT", 0o700, 0o600, "missing/daemon.sock"],
		["a file as the folder", "ENOTDIR", 0o700, 0o600, "file/daemon.sock"],
		["an executable file as the folder", "ENOTDIR", 0o700, 0o700, "file/daemon.sock"],
		["a folder that is not writable", "EACCES", 0o500, 0o600, "daemon.sock"],
	])("peterkc/prime-agent#271 reports %s without waiting", async (_title, code, rootMode, fileMode, name) => {
		const root = mkdtempSync("/tmp/pa271-");
		try {
			fs.writeFileSync(join(root, "file"), "");
			chmodSync(join(root, "file"), fileMode);
			chmodSync(root, rootMode);
			const wait = vi.spyOn(globalThis, "setTimeout");
			await expect(acquireDaemonSocketPathLease(join(root, name))).rejects.toMatchObject({ code });
			expect(wait).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
			chmodSync(root, 0o700);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("peterkc/prime-agent#271 still waits for a held lock and takes it after its release", async () => {
		const root = mkdtempSync("/tmp/pa271-");
		const socketPath = join(root, "daemon.sock");
		const retry = createDeferred<string>();
		const timer = globalThis.setTimeout;
		let holder: DaemonSocketPathLease | undefined;
		let next: Promise<DaemonSocketPathLease | undefined> | undefined;
		try {
			holder = await acquireDaemonSocketPathLease(socketPath);
			vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
				// The holder also renews its lock with a 1000 ms timer.
				if (ms === 25) retry.resolve("waits");
				return timer(run, ms);
			}) as typeof setTimeout);
			next = acquireDaemonSocketPathLease(socketPath);
			expect(await Promise.race([retry.promise, next])).toBe("waits");
			await holder?.release();
			expect(await next).toBeInstanceOf(DaemonSocketPathLease);
		} finally {
			vi.restoreAllMocks();
			await holder?.release();
			await (await next?.catch(() => undefined))?.release();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["link owner", "lstatSync", { uid: 1 }],
		["directory owner", "statSync", { uid: 1 }],
		["missing sticky bit", "statSync", { mode: 0o040777 }],
		["not a directory", "statSync", { isDirectory: () => false }],
	] as const)("refuses an unsafe fallback parent (%s)", async (_name, readStat, overrides) => {
		const original = readStat === "lstatSync" ? fs.lstatSync("/tmp") : fs.statSync("/tmp");
		try {
			vi.stubEnv("TMPDIR", join(tmpdir(), "é".repeat(60)));
			vi.spyOn(fs, readStat).mockReturnValueOnce(Object.assign(original, overrides));
			await expect(prepareDaemonSocketPath(defaultDaemonSocketPath())).rejects.toThrow(/unsafe.*fallback/i);
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
		}
	});
});
