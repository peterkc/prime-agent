import * as cp from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";
import { describe, expect, it, vi } from "vitest";
import {
	type DaemonInfo,
	discoverDaemons,
	evaluateShutdownQuietPeriod,
	findSharedSessionFolders,
	isWorkerSocketPath,
	persistedSessionDir,
	planReap,
	planShutdownAll,
	planShutdownConfirmation,
	runPs,
	runReap,
	runShutdownAll,
	runShutdownSocket,
	verifyHelloSupervisorPid,
} from "../src/cli/daemon-ps.js";
import { formatDaemonListTable } from "../src/cli/daemon-ps-format.js";
import { APP_NAME, ENV_AGENT_DIR, ENV_SESSION_DIR, VERSION } from "../src/config.js";
import * as sessionLease from "../src/core/session-lease.js";
import { getProcessStartId } from "../src/core/session-lease.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import {
	DAEMON_PROTOCOL_INFO,
	DAEMON_SCHEMA_ID,
	isDaemonCommandEnvelope,
} from "../src/modes/daemon/daemon-protocol.js";

import {
	canConnectToDaemon,
	defaultDaemonSocketDir,
	ensureSharedDefaultDaemonSocketDir,
} from "../src/modes/daemon/daemon-socket.js";
import { acquireDaemonSupervisorOwnership } from "../src/modes/daemon/daemon-supervisor-ownership.js";
import { attachJsonlLineReader } from "../src/modes/rpc/jsonl.js";
import * as childProcess from "../src/utils/child-process.js";
import { normalizeSocketPath } from "../src/utils/daemon-socket-path.js";

vi.mock("node:child_process", { spy: true });
vi.mock("../src/core/session-lease.js", { spy: true });
vi.mock("../src/utils/child-process.js", { spy: true });

async function withPrivateSocketDir(run: (dir: string, root: string) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "pa-effects-"));
	vi.stubEnv("TMPDIR", join(root, "é".repeat(60)));
	vi.stubEnv(ENV_AGENT_DIR, root);
	vi.stubEnv("PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR", join(root, "owners"));
	const dir = defaultDaemonSocketDir();
	const exitCode = process.exitCode;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		vi.spyOn(cp, "spawnSync").mockReturnValue(scanFixture());
		await run(dir, root);
	} finally {
		vi.mocked(sessionLease.getProcessStartId).mockReset();
		vi.mocked(childProcess.processIdExists).mockReset();
		vi.mocked(childProcess.isProcessAlive).mockReset();
		vi.mocked(childProcess.processGroupHasLiveMember).mockReset();
		vi.mocked(childProcess.signalProcessGroupIfHeld).mockReset();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		process.exitCode = exitCode;
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	}
}

function scanFixture(stdout = ""): ReturnType<typeof cp.spawnSync> {
	return { pid: 123, status: 0, signal: null, output: [], stderr: "", stdout };
}

function fixtureSocketPath(root: string, name: string): string {
	return process.platform === "win32"
		? `\\\\.\\pipe\\${basename(root).toLowerCase()}-${name}`
		: join(root, `${name}.sock`);
}

function shutdownSocketFixture(
	socketPath: string,
	hello: { socketPath: string; supervisorSocketPath?: string } | null = {
		socketPath,
		supervisorSocketPath: socketPath,
	},
) {
	const events = new EventEmitter();
	const postAckConnection = once(events, "post-ack-connection");
	let acknowledged = false;
	const requests: unknown[] = [];
	const connections = new Set<Socket>();
	const server = createServer((socket) => {
		if (acknowledged) events.emit("post-ack-connection");
		connections.add(socket);
		socket.once("close", () => connections.delete(socket));
		// A connect-only probe can disconnect while the fixture's hello is still unread.
		socket.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "ECONNRESET") throw error;
		});
		if (hello) {
			socket.write(
				`${JSON.stringify({
					type: "daemon_hello",
					...hello,
					protocol: DAEMON_PROTOCOL_INFO,
					appVersion: VERSION,
					clientId: "fixture",
				})}\n`,
			);
		}
		attachJsonlLineReader(socket, (line) => {
			const wire: unknown = JSON.parse(line);
			if (!isDaemonCommandEnvelope(wire) || wire.command.type === "ack_result") return;
			requests.push(wire.command);
			if (wire.command.type !== "shutdown") return;
			acknowledged = true;
			socket.end(`${JSON.stringify({ type: "response", command: "shutdown", id: wire.id, success: true })}\n`);
		});
	});
	return {
		requests,
		postAckConnection,
		server,
		async close() {
			for (const connection of connections) connection.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

it("#247 shutdown socket fixture survives a peer resetting with hello unread", async () => {
	const target = shutdownSocketFixture("fixture.sock");
	const peer = new Socket();
	try {
		// resetAndDestroy requires TCP; use the same fixture handler as the Unix socket tests.
		await once(target.server.listen(0, "127.0.0.1"), "listening");
		const { port } = target.server.address() as AddressInfo;
		const accepted = new Promise<Socket>((resolve) => target.server.once("connection", resolve));
		await once(peer.connect(port, "127.0.0.1"), "connect");
		const socket = await accepted;
		const closed = new Promise<boolean>((resolve) => socket.once("close", resolve));
		peer.resetAndDestroy();
		await expect(closed).resolves.toBe(true);
	} finally {
		peer.destroy();
		await target.close();
	}
});

// test-policy: allow conditional-or-disabled-test -- Directory aliases of Unix sockets do not apply to Windows pipes.
it.skipIf(process.platform === "win32").each([false, true])(
	"stops the alias, blocks target relaunch and leaves the peer listening (long canonical path: %s)",
	async (longCanonicalPath) => {
		await withPrivateSocketDir(async (_dir, root) => {
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			const real = join(root, longCanonicalPath ? "d".repeat(100) : "real");
			const alias = join(root, "alias");
			mkdirSync(real);
			symlinkSync(real, alias);
			const targetPath = fixtureSocketPath(real, "target");
			const aliasPath = fixtureSocketPath(alias, "target");
			const peerPath = fixtureSocketPath(root, "peer");
			const target = longCanonicalPath
				? shutdownSocketFixture(aliasPath, { socketPath: targetPath })
				: shutdownSocketFixture(targetPath);
			const peer = shutdownSocketFixture(peerPath);
			let shutdown: Promise<unknown> | undefined;
			try {
				await once(target.server.listen(longCanonicalPath ? aliasPath : targetPath), "listening");
				await once(peer.server.listen(peerPath), "listening");
				shutdown = runShutdownSocket(aliasPath, true);

				const first = await Promise.race([
					target.postAckConnection.then(() => "probe"),
					shutdown.then(() => "shutdown returned while the socket was still listening"),
				]);
				expect.soft(first).toBe("probe");
				expect.soft(console.log).not.toHaveBeenCalled();
				const claim = (socketPath: string, generation: string) =>
					acquireDaemonSupervisorOwnership({
						socketPath,
						descriptorDir: join(root, generation),
						agentDir: root,
						generation,
						appVersion: "fixture",
					}).then((owner) => owner.release());
				await expect(claim(targetPath, "relaunch")).rejects.toMatchObject({ code: "daemon_shutdown_in_progress" });
				await expect(claim(peerPath, "peer")).resolves.toBeUndefined();
				await target.close();
				await shutdown;

				await expect(claim(targetPath, "relaunch")).resolves.toBeUndefined();
				expect(process.exitCode).toBeUndefined();
				expect(await canConnectToDaemon(new DaemonClient(aliasPath), 250)).toBe(false);
				expect(await canConnectToDaemon(new DaemonClient(peerPath), 250)).toBe(true);
				expect(target.requests).toEqual([expect.objectContaining({ type: "shutdown", force: false })]);
				expect(peer.requests).toEqual([]);
				expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
					stopped: [{ socketPath: aliasPath, action: "stopped background service" }],
					failed: [],
				});
				await runShutdownSocket(aliasPath, true);
				expect(process.exitCode).toBe(1);
				expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
					stopped: [],
					failed: [{ socketPath: aliasPath, reason: `no socket at ${aliasPath}` }],
				});
			} finally {
				await Promise.all([target.close(), peer.close()]);
				await shutdown;
			}
		});
	},
);

it.each(["supervisorSocketPath", "socketPath"] as const)("rejects a hello with a different %s", (field) =>
	withPrivateSocketDir(async (_dir, root) => {
		const targetPath = fixtureSocketPath(root, "target");
		const peerPath = fixtureSocketPath(root, "peer");
		const target = shutdownSocketFixture(targetPath, { socketPath: targetPath, [field]: peerPath });
		const peer = shutdownSocketFixture(peerPath);
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await once(target.server.listen(targetPath), "listening");
			await once(peer.server.listen(peerPath), "listening");
			await runShutdownSocket(targetPath, true);
			expect(existsSync(join(root, "owners", "shutdown-admission.json"))).toBe(false);
			expect(target.requests).toEqual([]);
			expect(peer.requests).toEqual([]);
			expect(process.exitCode).toBe(1);
			expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
				stopped: [],
				failed: [{ socketPath: targetPath, reason: expect.stringContaining(peerPath) }],
			});
		} finally {
			await Promise.all([target.close(), peer.close()]);
		}
	}),
);

// test-policy: allow conditional-or-disabled-test -- Windows named pipes do not use Unix directory aliases or permissions.
it.skipIf(process.platform === "win32").each(["default path", "directory alias", "during hello"] as const)(
	"refuses an unsafe shared socket directory: %s",
	(scenario) =>
		withPrivateSocketDir(async (dir, root) => {
			const targetPath = join(dir, "target.sock");
			const alias = join(root, "alias");
			if (scenario === "directory alias") symlinkSync(dir, alias);
			const socketPath = scenario === "directory alias" ? join(alias, "target.sock") : targetPath;
			const target = shutdownSocketFixture(targetPath);
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				await once(target.server.listen(targetPath), "listening");
				if (scenario === "during hello") {
					target.server.once("connection", () => chmodSync(dir, 0o755));
				} else {
					chmodSync(dir, 0o755);
				}

				await runShutdownSocket(socketPath, true);

				expect(target.requests).toEqual([]);
				expect(existsSync(join(root, "owners"))).toBe(scenario === "during hello");
				expect(process.exitCode).toBe(1);
				expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
					stopped: [],
					failed: [{ socketPath, reason: expect.stringContaining("0700 permissions") }],
				});
			} finally {
				await target.close();
			}
		}),
);

it("rejects a targeted worker socket before connecting", () =>
	withPrivateSocketDir(async (dir, root) => {
		const key = createHash("sha256").update(root).digest("hex");
		const targetPath =
			process.platform === "win32"
				? `\\\\.\\pipe\\prime-agent-worker-${key.slice(0, 12)}-${key.slice(12, 24)}`
				: join(dir, "worker-fixture.sock");
		const alias = join(root, "alias");
		if (process.platform !== "win32") symlinkSync(dir, alias);
		const socketPath = process.platform === "win32" ? targetPath : join(alias, basename(targetPath));
		const target = shutdownSocketFixture(targetPath);
		const connect = vi.spyOn(DaemonClient.prototype, "connect");
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await once(target.server.listen(targetPath), "listening");

			await runShutdownSocket(socketPath, true);

			expect(connect).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(1);
			expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
				stopped: [],
				failed: [{ socketPath, reason: "not a daemon socket" }],
			});
		} finally {
			await target.close();
		}
	}));

it("refuses targeted shutdown when admission is lost after hello", () =>
	withPrivateSocketDir(async (_dir, root) => {
		const socketPath = fixtureSocketPath(root, "target");
		const target = shutdownSocketFixture(socketPath);
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const admissionPath = join(root, "owners", "shutdown-admission.json");
			const waitForHello = DaemonClient.prototype.waitForHello;
			vi.spyOn(DaemonClient.prototype, "waitForHello").mockImplementationOnce(async function (
				this: DaemonClient,
				timeoutMs,
			) {
				const hello = await waitForHello.call(this, timeoutMs);
				writeFileSync(admissionPath, "{}");
				return hello;
			});
			await once(target.server.listen(socketPath), "listening");

			await runShutdownSocket(socketPath, true);

			expect(target.requests).toEqual([]);
			expect(process.exitCode).toBe(1);
			expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
				stopped: [],
				failed: [{ socketPath, reason: expect.stringMatching(/^Invalid daemon shutdown admission/) }],
			});
		} finally {
			await target.close();
		}
	}));

it.each([false, true])("reports a missing shutdown socket without connecting (json=%s)", (json) =>
	withPrivateSocketDir(async (_dir, root) => {
		const socketPath = normalizeSocketPath(join(root, "missing.sock"));
		const connect = vi.spyOn(DaemonClient.prototype, "connect");
		const output = vi.spyOn(console, "log").mockImplementation(() => {});

		await runShutdownSocket(socketPath, json);

		expect(connect).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
		const message = String(output.mock.lastCall?.[0]);
		const reason = `no socket at ${socketPath}`;
		if (json) {
			expect(JSON.parse(message)).toEqual({ stopped: [], failed: [{ socketPath, reason }] });
		} else {
			expect(message).toContain(reason);
			expect(message).not.toMatch(/doctor --fix|remove.*by hand/);
		}
	}),
);

// test-policy: allow conditional-or-disabled-test -- A stale Unix socket is a filesystem entry, unlike a Windows pipe.
it.skipIf(process.platform === "win32").each(["default", "custom"] as const)(
	"reports a stale socket in the %s directory without unlinking it, scanning or killing",
	(location) =>
		withPrivateSocketDir(async (dir, root) => {
			const socketDir = location === "default" ? dir : root;
			const livePath = join(socketDir, "live.sock");
			const socketPath = join(socketDir, "stale.sock");
			const listener = createServer();
			try {
				await once(listener.listen(livePath), "listening");
				renameSync(livePath, socketPath);
			} finally {
				await new Promise<void>((resolve) => listener.close(() => resolve()));
			}
			const signals = vi.spyOn(process, "kill").mockReturnValue(true);
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			const scan = vi.mocked(cp.spawnSync).mockClear();

			await runShutdownSocket(socketPath, true);

			const hint = location === "default" ? /unreachable.*prime-agent doctor --fix/ : /unreachable.*remove.*by hand/;
			expect.soft(existsSync(socketPath)).toBe(true);
			expect.soft(process.exitCode).toBe(1);
			expect.soft(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
				stopped: [],
				failed: [{ socketPath, reason: expect.stringMatching(hint) }],
			});
			const message = String(output.mock.lastCall?.[0]);
			expect.soft(message).not.toContain("shutdown --force");
			if (location === "custom") expect.soft(message).not.toContain("doctor --fix");
			expect(scan.mock.calls.filter(([tool]) => tool === "ss" || tool === "lsof")).toEqual([]);
			expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
		}),
);

it.each(["no hello", "still listening"] as const)("gives retry guidance for targeted shutdown: %s", (scenario) =>
	withPrivateSocketDir(async (_dir, root) => {
		const socketPath = fixtureSocketPath(root, "target");
		const noHello = scenario === "no hello";
		const target = shutdownSocketFixture(socketPath, noHello ? null : undefined);
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		if (noHello) {
			const waitForHello = DaemonClient.prototype.waitForHello;
			vi.spyOn(DaemonClient.prototype, "waitForHello").mockImplementationOnce(function (
				this: DaemonClient,
				timeoutMs,
			) {
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				try {
					const hello = waitForHello.call(this, timeoutMs);
					vi.runOnlyPendingTimers();
					return hello;
				} finally {
					vi.useRealTimers();
				}
			});
		} else {
			void target.postAckConnection.then(() => {
				// The first probe reached the listener after shutdown was acknowledged. Expire the wait.
				vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
			});
		}
		try {
			await once(target.server.listen(socketPath), "listening");
			await runShutdownSocket(socketPath, true);
			expect(target.requests).toEqual(noHello ? [] : [expect.objectContaining({ type: "shutdown", force: false })]);
			expect(process.exitCode).toBe(1);
			expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
				stopped: [],
				failed: [
					{
						socketPath,
						reason: expect.stringMatching(
							noHello
								? /not ready.*shutdown --socket.*prime-agent doctor/
								: /still listening.*shutdown --socket.*prime-agent doctor/,
						),
					},
				],
			});
			expect(output.mock.lastCall?.[0]).not.toMatch(/doctor --fix|shutdown --force/);
		} finally {
			await target.close();
		}
	}),
);

it.each(["successful stop", "hello mismatch"] as const)("reports an admission release failure after %s", (outcome) =>
	withPrivateSocketDir(async (_dir, root) => {
		const socketPath = fixtureSocketPath(root, "target");
		const peerPath = fixtureSocketPath(root, "peer");
		const stopped = outcome === "successful stop";
		const target = shutdownSocketFixture(socketPath, stopped ? undefined : { socketPath: peerPath });
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		const damageAdmission = () => writeFileSync(join(root, "owners", "shutdown-admission.json"), "{}");
		let shutdown: Promise<void> | undefined;
		try {
			if (!stopped) target.server.once("connection", damageAdmission);
			await once(target.server.listen(socketPath), "listening");
			shutdown = runShutdownSocket(socketPath, true);
			if (stopped) {
				const reachedProbe = await Promise.race([
					target.postAckConnection.then(() => true),
					shutdown.then(() => false),
				]);
				expect(reachedProbe).toBe(true);
				damageAdmission();
				await target.close();
			}
			await shutdown;

			const reason = stopped
				? /daemon stopped.*could not release/
				: /identifies a different socket.*could not release/;
			expect(process.exitCode).toBe(1);
			expect(output).toHaveBeenCalledTimes(1);
			expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
				stopped: [],
				failed: [{ socketPath, reason: expect.stringMatching(reason) }],
			});
			expect(String(output.mock.lastCall?.[0]).match(/Invalid daemon shutdown admission/g)).toHaveLength(1);
		} finally {
			await target.close();
			await shutdown;
		}
	}),
);

it.each([false, true])("reports no background services in plain shutdown (json=%s)", (json) =>
	withPrivateSocketDir(async () => {
		const output = vi.spyOn(console, "log").mockImplementation(() => {});

		await runShutdownAll(json, false);

		expect(process.exitCode).toBeUndefined();
		expect(output.mock.calls).toEqual([
			[json ? JSON.stringify({ stopped: [], failed: [] }, null, 2) : "No background services found."],
		]);
	}),
);

it("#717 a finished shutdown of all daemons refuses a daemon that started earlier", () =>
	withPrivateSocketDir(async (_dir, root) => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const daemon = (startedAt: number) =>
			acquireDaemonSupervisorOwnership({
				socketPath: join(root, "late.sock"),
				descriptorDir: join(root, "workers"),
				agentDir: root,
				generation: "late",
				appVersion: VERSION,
				startedAt,
			});
		const before = Date.now() - 1;

		await runShutdownAll(true, false);

		await expect(daemon(before)).rejects.toThrow("The daemon was shut down while it was starting");
		await (await daemon(Date.now())).release();
	}));

it("#717 a shutdown of all daemons that throws records no shutdown", () =>
	withPrivateSocketDir(async (_dir, root) => {
		vi.spyOn(console, "log").mockImplementation(() => {
			throw new Error("output closed");
		});

		await expect(runShutdownAll(true, false)).rejects.toThrow("output closed");

		expect(existsSync(join(root, "owners", "shutdown-admission.json"))).toBe(false);
		expect(existsSync(join(root, "owners", "last-shutdowns.json"))).toBe(false);
	}));

// test-policy: allow conditional-or-disabled-test -- This case injects a failure during the Unix listener scan.
it.skipIf(process.platform === "win32")("prints full-shutdown JSON before a failure releasing the admission", () =>
	withPrivateSocketDir(async (_dir, root) => {
		const admissionPath = join(root, "owners", "shutdown-admission.json");
		const scan = vi.mocked(cp.spawnSync);
		const output = vi.spyOn(console, "log").mockImplementation(() => {});
		// Corrupt the held record during rediscovery, so the actual release fails reading it.
		scan.mockImplementation((command) => {
			if (command === "ss" && existsSync(admissionPath)) writeFileSync(admissionPath, "{}");
			return scanFixture();
		});

		await expect(runShutdownAll(true, false)).rejects.toThrow("Invalid daemon shutdown admission");

		expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({ stopped: [], failed: [] });
		expect(process.exitCode).toBeUndefined();
	}),
);

// test-policy: allow conditional-or-disabled-test -- This case uses a Unix socket and a symlink to it.
it.skipIf(process.platform === "win32").each(["regular file", "symlink"] as const)(
	"rejects a targeted %s without unlinking it",
	(kind) =>
		withPrivateSocketDir(async (_dir, root) => {
			const socketPath = fixtureSocketPath(root, "not-a-socket");
			const targetPath = fixtureSocketPath(root, "target");
			const listener = createServer((socket) => socket.destroy());
			try {
				if (kind === "symlink") {
					await once(listener.listen(targetPath), "listening");
					symlinkSync(targetPath, socketPath);
				} else {
					writeFileSync(socketPath, "untouched");
				}
				const output = vi.spyOn(console, "log").mockImplementation(() => {});

				const connect = vi.spyOn(DaemonClient.prototype, "connect");
				await runShutdownSocket(socketPath, true);

				expect(connect).not.toHaveBeenCalled();
				expect(process.exitCode).toBe(1);
				expect(existsSync(socketPath)).toBe(true);
				if (kind === "regular file") expect(readFileSync(socketPath, "utf8")).toBe("untouched");
				expect(JSON.parse(String(output.mock.lastCall?.[0]))).toEqual({
					stopped: [],
					failed: [{ socketPath, reason: "not a daemon socket" }],
				});
			} finally {
				await new Promise<void>((resolve) => listener.close(() => resolve()));
			}
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket files and modes are not used by Windows named pipes.
it.skipIf(process.platform === "win32").each(["unlink", "shutdown RPC"] as const)(
	"#175 reap refuses %s after its discovery probe",
	async (effect) =>
		withPrivateSocketDir(async (dir) => {
			const socketPath = join(dir, "repo.sock");
			const listener = createServer();
			try {
				await new Promise<void>((resolve, reject) => listener.listen(socketPath, resolve).once("error", reject));
				vi.spyOn(cp, "spawnSync").mockReturnValue(scanFixture());
				let attempts = 0;
				vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async () => {
					if (effect === "shutdown RPC" && ++attempts === 3) chmodSync(dir, 0o755);
					ensureSharedDefaultDaemonSocketDir(socketPath);
					if (effect === "unlink") {
						if (++attempts === 2) chmodSync(dir, 0o755);
						throw new Error("socket did not accept connection");
					}
				});
				vi.spyOn(DaemonClient.prototype, "waitForHello").mockResolvedValue({
					type: "daemon_hello",
					socketPath,
					protocol: DAEMON_PROTOCOL_INFO,
					appVersion: VERSION,
					schemaId: DAEMON_SCHEMA_ID,
					clientId: "test",
					serverCapabilities: [],
				});
				const request = vi.spyOn(DaemonClient.prototype, "request").mockResolvedValue({
					type: "response",
					command: "list",
					success: true,
					data: { sessions: [] },
				});
				const result = await runReap(true, false).catch((error: unknown) => error);
				expect(existsSync(socketPath)).toBe(true);
				expect(request.mock.calls.every(([command]) => command.type === "list")).toBe(true);
				expect(result).toBeInstanceOf(Error);
				expect(String(result)).toContain("0700 permissions");
			} finally {
				await new Promise<void>((resolve) => listener.close(() => resolve()));
			}
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket directories and signals are not used on Windows.
it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGKILL"] as const)(
	"#175 forced shutdown refuses residual %s after directory permission change",
	async (blocked) =>
		withPrivateSocketDir(async (dir) => {
			const socketPath = join(dir, "repo.sock");
			const pid = 23456;
			let scans = 0;
			vi.spyOn(cp, "spawnSync").mockImplementation((command) =>
				scanFixture(
					command === "ss" && ++scans >= 4
						? `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=${pid},fd=3))`
						: "",
				),
			);
			const { getProcessStartId: startId } =
				await vi.importActual<typeof sessionLease>("../src/core/session-lease.js");
			let permissionChanged = false;
			vi.spyOn(sessionLease, "getProcessStartId").mockImplementation((observedPid) => {
				if (observedPid !== pid) return startId(observedPid);
				if (blocked === "SIGTERM" && !permissionChanged) {
					permissionChanged = true;
					chmodSync(dir, 0o755);
				}
				return "residual-start";
			});
			const signal = vi.spyOn(process, "kill").mockImplementation((target, kind) => {
				if (target === pid && kind === "SIGTERM") {
					if (blocked === "SIGKILL") chmodSync(dir, 0o755);
					const now = Date.now();
					vi.spyOn(Date, "now")
						.mockReturnValueOnce(now)
						.mockReturnValueOnce(now + 1001);
				}
				return true;
			});
			const result = await runShutdownAll(true, true).catch((error: unknown) => error);
			expect(signal.mock.calls.filter(([target]) => target === pid)).toEqual(
				blocked === "SIGKILL" ? [[pid, "SIGTERM"]] : [],
			);
			expect(String(result)).toContain("0700 permissions");
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket modes and signals are not used on Windows.
it.skipIf(process.platform === "win32").each(["shutdown unreachable", "shutdown unresponsive", "reap"] as const)(
	"#175 %s refuses TERM when the shared socket directory becomes unsafe",
	async (action) =>
		withPrivateSocketDir(async (dir) => {
			const socketPath = join(dir, "repo.sock");
			const pid = 23456;
			vi.spyOn(cp, "spawnSync").mockImplementation((command) =>
				scanFixture(
					command === "ss"
						? `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=${pid},fd=3))`
						: "",
				),
			);
			let probes = 0;
			vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async () => {
				if (action === "shutdown unresponsive") {
					++probes;
					if (probes === 3) {
						vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5001);
					}
					if (probes === 4) {
						vi.mocked(Date.now).mockRestore();
						chmodSync(dir, 0o755);
					}
					return;
				}
				if (++probes === (action === "reap" ? 2 : 3)) chmodSync(dir, 0o755);
				throw new Error("ECONNREFUSED");
			});
			vi.spyOn(DaemonClient.prototype, "waitForHello").mockResolvedValue({
				type: "daemon_hello",
				socketPath,
				protocol: { ...DAEMON_PROTOCOL_INFO, version: 0 },
				appVersion: VERSION,
				clientId: "test",
				serverCapabilities: [],
			});
			vi.spyOn(DaemonClient.prototype, "request").mockResolvedValue({
				type: "response",
				command: "list",
				success: true,
				data: { sessions: [] },
			});
			vi.spyOn(childProcess, "isProcessAlive").mockImplementation((target) => target === process.pid);
			const signal = vi.spyOn(process, "kill").mockReturnValue(true);
			const result = await (action === "reap" ? runReap(true, true) : runShutdownAll(true, true)).catch(
				(error: unknown) => error,
			);
			expect(signal.mock.calls.filter(([target]) => target === pid)).toEqual([]);
			expect(String(result)).toContain("0700 permissions");
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix listener discovery and signal delivery do not apply to Windows named pipes.
it.skipIf(process.platform === "win32")("force-reaps an unreachable supervisor without signalling its workers", () =>
	withPrivateSocketDir(async (dir) => {
		const socketPath = join(dir, "repo.sock");
		const pid = 23456;
		vi.spyOn(cp, "spawnSync").mockImplementation((command) =>
			scanFixture(
				command === "ss" ? `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=${pid},fd=3))` : "",
			),
		);
		const probe = vi.spyOn(DaemonClient.prototype, "connect").mockRejectedValue(new Error("ECONNREFUSED"));
		vi.spyOn(childProcess, "isProcessAlive").mockImplementation((target) => target === process.pid || target === pid);
		const signal = vi.spyOn(process, "kill").mockReturnValue(true);
		vi.spyOn(console, "log").mockImplementation(() => {});
		await runReap(true, true);
		expect(probe).toHaveBeenCalledTimes(2);
		expect(signal.mock.calls.filter(([target]) => target === pid)).toEqual([[pid, "SIGINT"]]);
	}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket directories and process groups are not used on Windows.
it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGKILL"] as const)(
	"#175 forced shutdown preserves workers when %s is refused in a newly unsafe shared directory",
	async (blocked) =>
		withPrivateSocketDir(async (dir, root) => {
			const supervisorSocketPath = join(root, "custom.sock");
			const pid = 23456;
			const workerDir = join(root, "daemon-workers", "custom");
			mkdirSync(workerDir, { recursive: true });
			const descriptorPath = join(workerDir, "worker.json");
			writeFileSync(
				descriptorPath,
				JSON.stringify({
					version: 1,
					pid,
					workerId: "worker",
					processStartId: "worker-start",
					supervisorSocketPath,
					socketPath: join(dir, "worker-fixture.sock"),
					recoveryJournalPath: join(root, "journal"),
				}),
			);
			vi.spyOn(cp, "spawnSync").mockReturnValue(scanFixture());
			let probes = 0;
			vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async () => {
				if (++probes === 3 && blocked === "SIGTERM") chmodSync(dir, 0o755);
				throw new Error("supervisor not listening");
			});
			let running = true;
			vi.spyOn(childProcess, "processIdExists").mockImplementation((target) => target === process.pid);
			vi.spyOn(childProcess, "isProcessAlive").mockImplementation(
				(target) => target === process.pid || (target === pid && running),
			);
			vi.spyOn(childProcess, "processGroupHasLiveMember").mockReturnValue(false);
			const signal = vi.spyOn(childProcess, "signalProcessGroupIfHeld").mockImplementation((_pid, kind) => {
				if (blocked === "SIGKILL" && kind === "SIGTERM") {
					chmodSync(dir, 0o755);
					return true;
				}
				running = false;
				return true;
			});
			const result = await runShutdownAll(true, true).catch((error: unknown) => error);
			expect(signal.mock.calls).toEqual(blocked === "SIGKILL" ? [[pid, "SIGTERM"]] : []);
			expect(existsSync(descriptorPath)).toBe(true);
			expect(String(result)).toContain("0700 permissions");
		}),
);

// test-policy: allow conditional-or-disabled-test -- Unix socket files and directory modes are not used by Windows named pipes.
it.skipIf(process.platform === "win32").each(["ps", "reap", "force", "during probe", "empty dir"] as const)(
	"#175 %s refuses an unsafe shared directory without changing its listener",
	async (action) =>
		withPrivateSocketDir(async (dir) => {
			const socketPath = join(dir, "repo.sock");
			const server = createServer((socket) => socket.destroy());
			try {
				if (action !== "empty dir") {
					await new Promise<void>((resolve, reject) => server.listen(socketPath, resolve).once("error", reject));
				}
				if (action === "during probe") {
					const connect = DaemonClient.prototype.connect;
					vi.spyOn(DaemonClient.prototype, "connect").mockImplementationOnce(async function (
						this: DaemonClient,
						timeoutMs,
					) {
						chmodSync(dir, 0o755);
						await connect.call(this, timeoutMs);
					});
				} else chmodSync(dir, 0o755);
				vi.spyOn(cp, "spawnSync").mockReturnValue(
					scanFixture(
						action === "force"
							? `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=123,fd=3))`
							: "",
					),
				);
				const kill = vi.spyOn(process, "kill").mockReturnValue(true);
				const task = action === "reap" || action === "force" ? runReap(true, action === "force") : runPs(true);
				await expect(task).rejects.toThrow(/0700 permissions/);
				expect(existsSync(socketPath)).toBe(action !== "empty dir");
				expect(server.listening).toBe(action !== "empty dir");
				expect(kill).not.toHaveBeenCalled();
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		}),
);

describe("pi-dkwcu shared session folders", () => {
	it("reads a daemon's folder from its saved config, defaulting to its own agent folder, never the caller's variable", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "prime-saved-folder-")));
		try {
			vi.stubEnv(ENV_SESSION_DIR, join(root, "repo", "sessions"));
			function save(socketPath: string, config: object): void {
				const folder = join(
					root,
					"daemon-workers",
					createHash("sha256").update(socketPath).digest("hex").slice(0, 12),
				);
				mkdirSync(folder, { recursive: true });
				writeFileSync(
					join(folder, "supervisor-config"),
					JSON.stringify({ version: 1, socketPath, defaultSessionConfig: config }),
				);
			}
			save("/run/default.sock", { agentDir: join(root, "agent") });
			save("/run/repo.sock", { agentDir: join(root, "agent"), sessionDir: join(root, "repo", "sessions") });
			expect(persistedSessionDir(root, "/run/default.sock")).toBe(join(root, "agent", "sessions"));
			expect(persistedSessionDir(root, "/run/repo.sock")).toBe(join(root, "repo", "sessions"));
			expect(persistedSessionDir(root, "/run/unknown.sock")).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports reachable daemons that resolve to one folder, through a symlink too, and skips the rest", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "prime-shared-folder-")));
		try {
			const shared = join(root, "sessions");
			mkdirSync(shared);
			mkdirSync(join(root, "own"));
			symlinkSync(shared, join(root, "link"));
			const folders: Record<string, string | undefined> = {
				"default.sock": shared,
				"prime.sock": join(root, "link"),
				"repo.sock": join(root, "own"),
				"hung.sock": shared,
				"unknown.sock": undefined,
			};
			const daemons = [
				makeDaemon({ socketPath: "default.sock", status: "current", isDefault: true }),
				makeDaemon({ socketPath: "prime.sock", status: "stale" }),
				makeDaemon({ socketPath: "repo.sock", status: "current" }),
				makeDaemon({ socketPath: "hung.sock", status: "unreachable" }),
				makeDaemon({ socketPath: "unknown.sock", status: "current" }),
			];
			expect(findSharedSessionFolders(daemons, (socket) => folders[socket])).toEqual([
				{ sessionDir: shared, socketPaths: ["default.sock", "prime.sock"] },
			]);
			expect(findSharedSessionFolders(daemons.slice(2), (socket) => folders[socket])).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

it("shows repository roots and keeps the default marker with an empty root cell", () => {
	const table = formatDaemonListTable([
		makeDaemon({ socketPath: "repo.sock", status: "current", root: "/srv/beads" }),
		makeDaemon({ socketPath: "default.sock", status: "current", isDefault: true }),
		makeDaemon({ socketPath: "wide.sock", status: "current", root: "/srv/資料/🧪/e\u0301", pid: 456 }),
		makeDaemon({ socketPath: "control.sock", status: "current", root: "/srv/\n\u001b[2J\u009b31m" }),
	]);
	expect(table).toContain("/srv/beads");
	expect(table.split("\n")[2]!.slice(table.indexOf("root"), table.indexOf("pid")).trim()).toBe("");
	expect(table).toMatch(/default\.sock \*[\s\S]+\* default background service/);
	const lines = stripAnsi(table).split("\n");
	expect(lines).toHaveLength(7);
	expect(lines[4]).toContain("/srv/\\u000a\\u001b[2J\\u009b31m");
	expect(visibleWidth(lines[3]!.split("456")[0]!)).toBe(lines[0]!.indexOf("pid"));
});

it.each([
	[37, {}, undefined],
	[38, { root: "/srv/beads" }, "/srv/beads"],
	[38, { root: null }, undefined],
	[38, { root: 42 }, undefined],
	[38, { root: {} }, undefined],
] as const)("status-root schema %s metadata %j survives discovery and JSON", async (schemaRevision, metadata, root) => {
	const temp = mkdtempSync(join(tmpdir(), "prime-status-root-"));
	try {
		vi.stubEnv("TMPDIR", temp);
		vi.stubEnv(ENV_AGENT_DIR, temp);
		vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const socketPath = join(temp, "server.sock");
		vi.spyOn(cp, "spawnSync").mockReturnValue({
			pid: 123,
			status: 0,
			signal: null,
			output: [],
			stderr: "",
			stdout: `u_str LISTEN 0 4096 ${socketPath} 123 * 0 users:(("${APP_NAME}",pid=123,fd=3))`,
		});
		vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue();
		vi.spyOn(DaemonClient.prototype, "waitForHello").mockResolvedValue(
			JSON.parse(
				JSON.stringify({
					type: "daemon_hello",
					socketPath,
					protocol: DAEMON_PROTOCOL_INFO,
					appVersion: VERSION,
					schemaRevision,
					schemaId: schemaRevision === 37 ? "protocol-7-schema-37-mesh-notify" : DAEMON_SCHEMA_ID,
					clientId: "status",
					serverCapabilities: [],
					...metadata,
				}),
			),
		);
		vi.spyOn(DaemonClient.prototype, "request").mockResolvedValue({
			type: "response",
			command: "list",
			success: true,
			data: { sessions: [] },
		});
		vi.spyOn(DaemonClient.prototype, "close").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const daemons = await discoverDaemons();
		expect(daemons).toHaveLength(1);
		expect(daemons[0]).toMatchObject({ socketPath, pid: 123, sessionCount: 0 });
		expect(daemons[0]!.root).toBe(root);
		expect(Object.hasOwn(daemons[0]!, "root")).toBe(typeof root === "string");
		await runPs(true);
		expect(JSON.parse(log.mock.calls[0]![0])).toEqual(JSON.parse(JSON.stringify(daemons)));
	} finally {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(temp, { recursive: true, force: true });
	}
});

it("recognizes Windows worker named pipes on every platform", () => {
	expect(isWorkerSocketPath("\\\\.\\pipe\\prime-agent-worker-98ed5cb228d2-5b1d3aeb91ee")).toBe(true);
	expect(isWorkerSocketPath("\\\\.\\pipe\\prime-agent-daemon")).toBe(false);
});

describe("evaluateShutdownQuietPeriod", () => {
	it("requires a full quiet period independently of the convergence window", () => {
		expect(evaluateShutdownQuietPeriod(10_500, 10_000)).toBe("waiting");
		expect(evaluateShutdownQuietPeriod(11_000, 10_000)).toBe("complete");
	});
});

describe("verifyHelloSupervisorPid", () => {
	it("accepts the hello pid only while its process identity still matches", () => {
		const processStartId = getProcessStartId(process.pid);
		expect(verifyHelloSupervisorPid(process.pid, processStartId)).toBe(process.pid);
		if (processStartId) {
			expect(verifyHelloSupervisorPid(process.pid, `${processStartId}-stale`)).toBeUndefined();
		}
	});
});

describe("planReap", () => {
	it("never touches the default daemon or daemons with live sessions", () => {
		const plan = planReap(
			[
				makeDaemon({ socketPath: "/tmp/default.sock", status: "stale", isDefault: true, sessionCount: 0, pid: 1 }),
				makeDaemon({ socketPath: "/tmp/busy.sock", status: "current", sessionCount: 3, pid: 2 }),
			],
			true,
		);
		expect(plan.map((action) => action.kind)).toEqual(["skip", "skip"]);
	});

	it("removes orphan files and stops reachable idle non-default daemons", () => {
		const plan = planReap(
			[
				makeDaemon({ socketPath: "/tmp/idle.sock", status: "current", sessionCount: 0, pid: 5 }),
				makeDaemon({ socketPath: "/tmp/orphan.sock", status: "orphan-file" }),
			],
			false,
		);
		expect(plan.map((action) => action.kind)).toEqual(["shutdown", "remove-file"]);
	});

	it("removes a stale default socket file", () => {
		const plan = planReap(
			[makeDaemon({ socketPath: "/tmp/default.sock", status: "orphan-file", isDefault: true })],
			true,
		);
		expect(plan[0]!.kind).toBe("remove-file");
	});

	it("only kills unreachable daemons with --force", () => {
		const daemon = makeDaemon({ socketPath: "/tmp/hung.sock", status: "unreachable", pid: 7 });
		const skipped = planReap([daemon], false)[0]!;
		expect(skipped.kind).toBe("skip");
		expect(skipped.kind === "skip" ? skipped.reason : "").toContain("prime-agent shutdown --force");
		expect(planReap([daemon], true)[0]!.kind).toBe("kill");
	});

	it("refuses to kill a pid that backs more than one discovered daemon", () => {
		const plan = planReap(
			[
				makeDaemon({ socketPath: "/tmp/listening.sock", status: "current", sessionCount: 4, pid: 99 }),
				makeDaemon({ socketPath: "/tmp/phantom.sock", status: "unreachable", pid: 99 }),
			],
			true,
		);
		const phantom = plan.find((action) => action.daemon.socketPath === "/tmp/phantom.sock");
		expect(phantom?.kind).toBe("skip");
		expect(phantom && phantom.kind === "skip" ? phantom.reason : "").toContain("also backs another daemon");
	});
});

describe("planShutdownAll", () => {
	it("targets every service when forced", () => {
		const plan = planShutdownAll(
			[
				makeDaemon({
					socketPath: "/tmp/default.sock",
					status: "current",
					isDefault: true,
					sessionCount: 0,
					pid: 1,
				}),
				makeDaemon({ socketPath: "/tmp/busy.sock", status: "current", sessionCount: 3, pid: 2 }),
				makeDaemon({ socketPath: "/tmp/hung.sock", status: "unreachable", pid: 7 }),
				makeDaemon({ socketPath: "/tmp/orphan.sock", status: "orphan-file" }),
			],
			true,
		);
		expect(plan.map((action) => action.kind)).toEqual(["shutdown", "shutdown", "kill", "remove-file"]);
	});

	it("never skips a service when forced", () => {
		const plan = planShutdownAll(
			[
				makeDaemon({ socketPath: "/tmp/a.sock", status: "stale", pid: 9 }),
				makeDaemon({ socketPath: "/tmp/b.sock", status: "unreachable", pid: 10 }),
			],
			true,
		);
		expect(plan.some((action) => action.kind === "skip")).toBe(false);
	});

	it("removes the socket file for an unreachable daemon with no pid", () => {
		const plan = planShutdownAll([makeDaemon({ socketPath: "/tmp/c.sock", status: "unreachable" })], false);
		expect(plan[0]!.kind).toBe("remove-file");
	});

	it("requires force for unreachable tracked workers", () => {
		const daemon = makeDaemon({
			socketPath: "/tmp/worker-only.sock",
			status: "unreachable",
			hasTrackedWorkers: true,
		});
		expect(planShutdownAll([daemon], false)[0]!.kind).toBe("skip");
		expect(planShutdownAll([daemon], true)[0]!.kind).toBe("remove-file");
	});
});

describe("planShutdownConfirmation", () => {
	it("never prompts when JSON output was requested", () => {
		expect(planShutdownConfirmation(1, true, false, true)).toBe("json-error");
	});

	it("prompts only for non-JSON shutdown at a TTY", () => {
		expect(planShutdownConfirmation(1, false, false, true)).toBe("prompt");
		expect(planShutdownConfirmation(1, false, false, false)).toBe("tty-error");
		expect(planShutdownConfirmation(1, true, true, true)).toBe("none");
		expect(planShutdownConfirmation(0, false, false, true)).toBe("none");
	});
});

function makeDaemon(options: Partial<DaemonInfo> & { socketPath: string; status: DaemonInfo["status"] }): DaemonInfo {
	return {
		isDefault: false,
		...options,
	};
}
