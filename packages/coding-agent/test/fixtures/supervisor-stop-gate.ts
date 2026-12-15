import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import { once } from "node:events";
import { appendFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createConnection } from "node:net";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { ENV_AGENT_DIR } from "../../src/config.js";
import { main } from "../../src/main.js";
import { AgentDaemon } from "../../src/modes/daemon/daemon-mode.js";
import { DaemonSupervisor } from "../../src/modes/daemon/daemon-supervisor.js";
import { DaemonWorkerClient } from "../../src/modes/daemon/daemon-worker-client.js";
import { isDaemonWorkerProcess } from "../../src/modes/daemon/daemon-worker-protocol.js";

const race = process.env.PRIME_TEST_SUPERVISOR_SHUTDOWN_RACE;
const args = process.argv.slice(2);
const daemonSocketIndex = args.indexOf("--daemon-socket");
const socketPath = args[daemonSocketIndex === -1 ? 0 : daemonSocketIndex + 1]!;
const stillListening = race === "still-listening";
const timeoutStop = stillListening || race === "timeout" || race === "archive-timeout";
const stopOutcome = join(process.env[ENV_AGENT_DIR]!, "stop-outcome");
const prototype = DaemonSupervisor.prototype as unknown as {
	start(): Promise<void>;
	stopWorker(...args: unknown[]): Promise<void>;
	launchWorker(...args: unknown[]): Promise<unknown>;
	runIdleEvictionSweep(now: number): Promise<void>;
	idleEvictionSweep?: Promise<void>;
	adoptOrRecoverWorker(worker: unknown): Promise<void>;
	processIdentity(...args: unknown[]): string;
	shuttingDown: boolean;
};

async function waitForRelease(path = socketPath, suffix = ".stop", afterRelease?: () => Promise<void>): Promise<void> {
	const gate = createConnection({ path: `${path}${suffix}`, allowHalfOpen: afterRelease !== undefined });
	try {
		await once(gate, "end", { signal: AbortSignal.timeout(15_000) });
		if (afterRelease) await afterRelease();
	} finally {
		gate.destroy();
	}
}

if (isDaemonWorkerProcess()) {
	if (timeoutStop) {
		const worker = AgentDaemon.prototype as unknown as {
			checkSupervisorAvailability(path: string): Promise<void>;
			launchReplacementSupervisor(path: string): Promise<void>;
		};
		const check = worker.checkSupervisorAvailability;
		worker.checkSupervisorAvailability = async function (path) {
			if (!stillListening) {
				// Keep the gate open through the check, so the test sees it close only after the check ran or the worker exited.
				await waitForRelease(path, ".stop", () => check.call(this, path));
				return;
			}
			await waitForRelease(path, ".stop", async () => {
				await check.call(this, path);
				writeFileSync(`${stopOutcome}.checked`, "");
			});
		};
		if (race === "timeout" || stillListening) {
			const launch = worker.launchReplacementSupervisor;
			worker.launchReplacementSupervisor = async function (path) {
				await launch.call(this, path);
				writeFileSync(`${stopOutcome}.refused`, "");
			};
			process.once("exit", () => writeFileSync(`${stopOutcome}.exit`, ""));
		}
	}
	await main([...args, "--offline"]);
} else {
	if (timeoutStop && daemonSocketIndex !== -1) {
		// Register the detached replacement for teardown even if adoption fails.
		appendFileSync(
			join(process.env[ENV_AGENT_DIR]!, "worker-pids.jsonl"),
			`${JSON.stringify({ pid: process.pid })}\n`,
		);
		const adopt = prototype.adoptOrRecoverWorker;
		prototype.adoptOrRecoverWorker = async function (worker) {
			await adopt.call(this, worker);
			writeFileSync(`${stopOutcome}.adopted`, "");
			if (race === "archive-timeout") await waitForRelease(socketPath, ".hold");
		};
	} else if (timeoutStop) {
		// Only the original supervisor fails to stop the worker, on both IPC and signals.
		const request = DaemonWorkerClient.prototype.request;
		DaemonWorkerClient.prototype.request = async function (...args) {
			if (args[0].type === "shutdown") throw new Error("shutdown request lost");
			return request.apply(this, args);
		};
		const requestWorker = DaemonWorkerClient.prototype.requestWorker;
		DaemonWorkerClient.prototype.requestWorker = async function (...args) {
			if (args[0].type === "worker_archive_and_shutdown") throw new Error("archive request lost");
			return requestWorker.apply(this, args);
		};
		if (stillListening) {
			const stopWorker = prototype.stopWorker;
			prototype.stopWorker = async function (...args) {
				try {
					await stopWorker.apply(this, args);
				} finally {
					await waitForRelease(socketPath, ".hold");
				}
			};
		}
		const processIdentity = prototype.processIdentity;
		prototype.processIdentity = function (...args) {
			return this.shuttingDown ? "unknown" : processIdentity.apply(this, args);
		};
	} else if (race === "socket-lease") {
		const lock = lockfile.lock;
		lockfile.lock = (...args) => {
			const acquired = lock(...args);
			if (args[0] === socketPath) console.error("waiting for socket lease");
			return acquired;
		};
	} else if (race === "launch") {
		const launch = new AsyncLocalStorage<{ checks: number }>();
		childProcess.spawn = new Proxy(childProcess.spawn, {
			apply(spawn, receiver: unknown, args: Parameters<typeof childProcess.spawn>) {
				const child = Reflect.apply(spawn, receiver, args) as ReturnType<typeof childProcess.spawn>;
				if (launch.getStore() && isDaemonWorkerProcess(args[2]?.env) && child.pid !== undefined) {
					appendFileSync(
						join(process.env[ENV_AGENT_DIR]!, "worker-pids.jsonl"),
						`${JSON.stringify({ pid: child.pid })}\n`,
					);
				}
				return child;
			},
		});
		syncBuiltinESMExports();
		const lock = lockfile.lock;
		lockfile.lock = async (...args) => {
			const current = launch.getStore();
			// Hold the final admission probe, after spawn but before descriptor publication.
			if (current && ++current.checks === 4) await waitForRelease();
			return lock(...args);
		};
		const launchWorker = prototype.launchWorker;
		prototype.launchWorker = function (...args) {
			const pending = launch.run({ checks: 0 }, () => launchWorker.apply(this, args));
			// Drain the launch before exit so a raced child cannot hide behind process.exit.
			this.idleEvictionSweep = pending.then(
				() => undefined,
				() => undefined,
			);
			return pending;
		};
	} else if (race === "eviction") {
		const start = prototype.start;
		prototype.start = function () {
			process.once("SIGUSR1", () => {
				this.idleEvictionSweep = this.runIdleEvictionSweep(Date.now() + 24 * 60 * 60_000).catch((error) => {
					console.error(error);
				});
			});
			return start.call(this);
		};
		const request = DaemonWorkerClient.prototype.request;
		let firstStop: ReturnType<typeof request> | undefined;
		DaemonWorkerClient.prototype.request = function (...args) {
			if (args[0].type !== "shutdown") return request.apply(this, args);
			console.error("worker shutdown request");
			if (firstStop) return firstStop.then(() => request.apply(this, args));
			firstStop = waitForRelease().then(() => request.apply(this, args));
			return firstStop;
		};
	} else {
		const stopWorker = prototype.stopWorker;
		prototype.stopWorker = async function (...args) {
			prototype.stopWorker = stopWorker;
			await waitForRelease();
			await stopWorker.apply(this, args);
		};
	}
	await main(["--mode", "daemon", "--daemon-socket", socketPath, "--offline"]);
}
