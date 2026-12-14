import { ChildProcess, spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getProcessStartId } from "../src/core/session-lease.js";
import { AgentDaemon } from "../src/modes/daemon/daemon-mode.js";
import { defaultDaemonSocketDir } from "../src/modes/daemon/daemon-socket.js";
import { acquireDaemonShutdownAdmission } from "../src/modes/daemon/daemon-supervisor-ownership.js";
import * as childProcesses from "../src/utils/child-process.js";
import * as dirLocks from "../src/utils/dir-lock.js";
import { createDeferred } from "./suite/scheduling.js";

vi.mock("node:net", { spy: true });

interface Claim {
	supervisorGeneration: string;
	supervisorPid: number;
	supervisorProcessStartId: string;
	supervisorSocketPath: string;
}
interface Client {
	authenticated: boolean;
	socket: { destroyed: boolean };
}
interface BoundClaim {
	claim: Claim;
	ownerFingerprint: string;
}
interface Launcher {
	canConnectToSupervisor(socketPath: string): Promise<boolean>;
	checkSupervisorAvailability(socketPath: string): Promise<void>;
	scheduleSupervisorAvailabilityCheck(socketPath: string, delayMs: number): void;
	supervisorLaunchInProgress: boolean;
	supervisorAbsentSince?: number;
	launchReplacementSupervisor(socketPath: string): Promise<void>;
	assertSupervisorClaimCurrent(claim: Claim, fingerprint?: string): Promise<string>;
	supervisorClaims: Map<Client, BoundClaim>;
	shuttingDown: boolean;
	log: ReturnType<typeof vi.fn>;
}

const children: ChildProcess[] = [];
let directory: string | undefined;
let sharedDirectory: string | undefined;
let launcher: Launcher | undefined;
let launched: Promise<void> | undefined;

function startChild(): ChildProcess {
	const child = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	children.push(child);
	return child;
}

function setup() {
	directory = mkdtempSync(join(tmpdir(), "prime-launch-test-"));
	vi.stubEnv("PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR", directory);
	const socketPath = join(directory, "supervisor.sock");
	launcher = Object.assign(Object.create(AgentDaemon.prototype), {
		options: { defaultSessionConfig: { cwd: directory } },
		supervisorClaims: new Map<Client, BoundClaim>(),
		clients: new Set<Client>(),
		shuttingDown: false,
		supervisorLaunchInProgress: false,
		canConnectToSupervisor: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
		log: vi.fn(),
	}) as Launcher;
	const spawnHidden = vi.spyOn(childProcesses, "spawnHidden").mockImplementation(() => startChild());
	return { daemon: launcher, socketPath, spawnHidden };
}

function setupSharedDirectory() {
	const { daemon, spawnHidden } = setup();
	vi.stubEnv("TMPDIR", join(directory!, "é".repeat(60)));
	sharedDirectory = defaultDaemonSocketDir();
	return { daemon, spawnHidden, dir: sharedDirectory, socketPath: join(sharedDirectory, "daemon.sock") };
}

function installClaim(daemon: Launcher, socketPath: string, child: ChildProcess) {
	const pid = child.pid!;
	const processStartId = getProcessStartId(pid)!;
	expect(processStartId).toBeDefined();
	const generation = "authenticated-winner";
	const ownerDir = join(directory!, `${generation}.owner`);
	mkdirSync(ownerDir);
	const owner = {
		version: 1,
		role: "supervisor",
		token: "test-token",
		generation,
		pid,
		processStartId,
		socketPath,
		descriptorDir: directory,
		agentDir: directory,
		appVersion: "test",
		phase: "owner",
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	};
	writeFileSync(join(ownerDir, "owner.json"), JSON.stringify(owner));
	const claim: Claim = {
		supervisorGeneration: generation,
		supervisorPid: pid,
		supervisorProcessStartId: processStartId,
		supervisorSocketPath: socketPath,
	};
	const client: Client = { authenticated: true, socket: { destroyed: false } };
	const bound = { claim, ownerFingerprint: "do-not-trust-cached-fingerprint" };
	daemon.supervisorClaims.set(client, bound);
	return { client, bound, owner, ownerDir };
}

async function begin(daemon: Launcher, socketPath: string): Promise<ChildProcess> {
	const previous = children.length;
	launched = daemon.launchReplacementSupervisor(socketPath);
	await vi.waitFor(() => expect(children).toHaveLength(previous + 1));
	return children[previous]!;
}

afterEach(async () => {
	if (launcher) launcher.shuttingDown = true;
	await launched;
	vi.restoreAllMocks();
	for (const child of children) {
		const exited = childProcesses.waitForChildProcess(child);
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await exited;
	}
	children.length = 0;
	vi.unstubAllEnvs();
	if (sharedDirectory) rmSync(sharedDirectory, { recursive: true, force: true });
	sharedDirectory = undefined;
	if (directory) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
	launcher = undefined;
	launched = undefined;
});

describe("supervisor replacement launch ownership", () => {
	// test-policy: allow conditional-or-disabled-test -- Directory aliases of Unix sockets do not apply to Windows pipes.
	it
		.skipIf(process.platform === "win32")
		.each(["checkSupervisorAvailability", "launchReplacementSupervisor"] as const)(
		"keeps %s quiet for a targeted supervisor and launches for a peer",
		async (attempt) => {
			const { daemon, socketPath, spawnHidden } = setup();
			const root = dirname(socketPath);
			const alias = join(root, "alias");
			symlinkSync(root, alias);
			const peerPath = join(root, "peer.sock");
			Object.assign(daemon, { scheduleSupervisorAvailabilityCheck: vi.fn() });
			vi.mocked(daemon.canConnectToSupervisor).mockReset().mockResolvedValue(false);
			spawnHidden.mockImplementation(() => Object.assign(new ChildProcess(), { exitCode: 0 }));
			const admission = await acquireDaemonShutdownAdmission(join(alias, "supervisor.sock"));
			try {
				await daemon[attempt](peerPath);
				expect(spawnHidden).toHaveBeenCalledExactlyOnceWith(
					expect.any(String),
					expect.arrayContaining(["--daemon-socket", peerPath]),
					expect.any(Object),
				);
				spawnHidden.mockClear();
				// The peer check may have set the absence marker before it launched a replacement.
				daemon.supervisorAbsentSince = undefined;
				await daemon[attempt](socketPath);
				expect(spawnHidden).not.toHaveBeenCalled();
				expect(daemon.supervisorAbsentSince).toBeUndefined();
			} finally {
				await admission.release();
			}
		},
	);

	// test-policy: allow conditional-or-disabled-test -- Unix socket directory permissions do not apply to Windows.
	it.skipIf(process.platform === "win32").each([0o700, 0o755])(
		"#175 probes the supervisor only in a private shared directory (mode %i)",
		async (mode) => {
			const { daemon, dir, socketPath } = setupSharedDirectory();
			mkdirSync(dir);
			chmodSync(dir, mode);
			const realProbe = Reflect.get(
				AgentDaemon.prototype,
				"canConnectToSupervisor",
			) as Launcher["canConnectToSupervisor"];
			const connect = vi.spyOn(net, "createConnection").mockClear();
			await expect(realProbe.call(daemon, socketPath)).resolves.toBe(false);
			expect(connect).toHaveBeenCalledTimes(mode === 0o700 ? 1 : 0);
		},
	);

	// test-policy: allow conditional-or-disabled-test -- Unix socket directory permissions do not apply to Windows.
	it.skipIf(process.platform === "win32")(
		"#175 refuses replacement startup before locking an unsafe shared directory",
		async () => {
			const { daemon, dir, socketPath, spawnHidden } = setupSharedDirectory();
			mkdirSync(dir);
			chmodSync(dir, 0o755);
			const acquire = vi
				.spyOn(dirLocks, "tryAcquireDirLock")
				.mockRejectedValue(new Error("unexpected lock attempt"));
			await daemon.launchReplacementSupervisor(socketPath);
			expect(acquire).not.toHaveBeenCalled();
			expect(spawnHidden).not.toHaveBeenCalled();
			expect(readdirSync(dir)).toEqual([]);
			expect(daemon.log).toHaveBeenCalledWith(expect.stringContaining("0700 permissions"));
			expect(daemon.supervisorLaunchInProgress).toBe(false);
		},
	);

	// test-policy: allow conditional-or-disabled-test -- Unix socket directory permissions do not apply to Windows.
	it.skipIf(process.platform === "win32").each(["missing", "private", "widened"] as const)(
		"#175 checks the shared supervisor launch lock before removal (%s directory)",
		async (state) => {
			const { daemon, dir, socketPath, spawnHidden } = setupSharedDirectory();
			if (state !== "missing") mkdirSync(dir, { mode: 0o700 });
			const entriesAtProbe: string[] = [];
			vi.mocked(daemon.canConnectToSupervisor)
				.mockReset()
				.mockImplementation(async () => {
					entriesAtProbe.push(...readdirSync(dir));
					if (state === "widened") chmodSync(dir, 0o755);
					return true;
				});
			await daemon.launchReplacementSupervisor(socketPath);
			expect(entriesAtProbe).toEqual([expect.stringMatching(/^\.supervisor-launch-[0-9a-f]{12}\.lock$/)]);
			expect(readdirSync(dir)).toEqual(state === "widened" ? entriesAtProbe : []);
			expect(lstatSync(dir).mode & 0o777).toBe(state === "widened" ? 0o755 : 0o700);
			expect(spawnHidden).not.toHaveBeenCalled();
			expect(daemon.supervisorLaunchInProgress).toBe(false);
		},
	);

	it.each([false, true])("keeps the current winner alive (own child wins: %s)", async (ownWins) => {
		const { daemon, socketPath } = setup();
		const competitor = ownWins ? undefined : startChild();
		const child = await begin(daemon, socketPath);
		const winner = competitor ?? child;
		const kill = vi.spyOn(child, "kill");
		const winnerKill = competitor ? vi.spyOn(competitor, "kill") : undefined;
		const { bound } = installClaim(daemon, socketPath, winner);
		const verify = vi.spyOn(daemon, "assertSupervisorClaimCurrent");
		await launched;
		expect(verify).toHaveBeenCalledWith(bound.claim);
		expect(winner.exitCode).toBeNull();
		expect(winner.signalCode).toBeNull();
		if (ownWins) expect(kill).not.toHaveBeenCalled();
		else {
			expect(kill).toHaveBeenCalledOnce();
			expect(child.signalCode).toBe("SIGKILL");
			expect(winnerKill).not.toHaveBeenCalled();
		}
	});

	it.each(["stale", "replaced", "disconnected"])("does not kill on a %s claim", async (condition) => {
		const { daemon, socketPath } = setup();
		const competitor = startChild();
		const child = await begin(daemon, socketPath);
		const { client, bound, owner, ownerDir } = installClaim(daemon, socketPath, competitor);
		const verifyCurrent = daemon.assertSupervisorClaimCurrent.bind(daemon);
		let finishValidation = () => {};
		const validationFinished = new Promise<void>((resolve) => {
			finishValidation = resolve;
		});
		const verify = vi.spyOn(daemon, "assertSupervisorClaimCurrent").mockImplementation(async (claim, ...rest) => {
			try {
				const result = await verifyCurrent(claim, ...rest);
				if (condition === "replaced") daemon.supervisorClaims.set(client, { ...bound });
				if (condition === "disconnected") client.socket.destroyed = true;
				return result;
			} finally {
				finishValidation();
			}
		});
		if (condition === "stale")
			writeFileSync(join(ownerDir, "owner.json"), JSON.stringify({ ...owner, processStartId: "stale" }));
		const kill = vi.spyOn(child, "kill");
		await validationFinished;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(verify).toHaveBeenCalledWith(bound.claim);
		expect(kill).not.toHaveBeenCalled();
		expect(child.signalCode).toBeNull();
		daemon.shuttingDown = true;
		await launched;
	});

	it("does not kill without an authenticated claim at shutdown", async () => {
		const { daemon, socketPath } = setup();
		const child = await begin(daemon, socketPath);
		const kill = vi.spyOn(child, "kill");
		daemon.shuttingDown = true;
		await launched;
		expect(kill).not.toHaveBeenCalled();
		expect(child.signalCode).toBeNull();
		expect(daemon.log).toHaveBeenCalledWith(expect.stringContaining("without a current authenticated supervisor"));
	});

	it("waits 30 seconds for an authenticated replacement supervisor without killing it", async () => {
		const { daemon, socketPath, spawnHidden } = setup();
		const spawned = createDeferred<ChildProcess>();
		spawnHidden.mockImplementationOnce(() => {
			const child = startChild();
			spawned.resolve(child);
			return child;
		});
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		try {
			launched = daemon.launchReplacementSupervisor(socketPath);
			const child = await Promise.race([
				spawned.promise,
				launched.then(() => {
					throw new Error("launch ended before spawn");
				}),
			]);
			const kill = vi.spyOn(child, "kill");
			await vi.advanceTimersByTimeAsync(29_999);
			expect(daemon.log).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(daemon.log).toHaveBeenCalledWith(expect.stringContaining("without a current authenticated supervisor"));
			expect(kill).not.toHaveBeenCalled();
			expect(child.signalCode).toBeNull();
		} finally {
			daemon.shuttingDown = true;
			await vi.runOnlyPendingTimersAsync();
			vi.useRealTimers();
		}
	});
});
