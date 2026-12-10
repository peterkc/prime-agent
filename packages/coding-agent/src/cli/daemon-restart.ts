import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename } from "node:path";
import stripAnsi from "strip-ansi";
import { ENV_SESSION_DIR, getAgentDir, VERSION } from "../config.js";
import { DaemonCapabilityUnavailableError, DaemonClient } from "../modes/daemon/daemon-client.js";
import { readPersistedDaemonFolders } from "../modes/daemon/daemon-supervisor.js";
import { DAEMON_WORKER_SUPERVISOR_SOCKET_ENV } from "../modes/daemon/daemon-worker-protocol.js";
import {
	parseRestartReadinessReport,
	type RestartPolicy,
	type RestartReadinessReport,
	restartReadinessDeadline,
} from "../modes/daemon/restart-readiness.js";
import { normalizeSocketPath } from "../utils/daemon-socket-path.js";
import { type DaemonInfo, discoverDaemons, planShutdownConfirmation } from "./daemon-ps.js";
import { createRestartLog, type RestartOutcome, type RestartResultCode } from "./daemon-restart-log.js";
import { pluralizeSessions, promptYesNo } from "./daemon-stop-confirm.js";
import {
	createDaemonUpdateRestartStatusPath,
	type DaemonUpdateRestartStatus,
	launchDaemonUpdateRestartCoordinator,
	recoveryGuidance,
} from "./daemon-update-restart.js";

interface RestartOptions {
	readonly names: readonly string[];
	readonly socketPath?: string;
	readonly force: boolean;
	readonly json: boolean;
	readonly horizonMinutes: number;
}

interface RestartTarget {
	readonly name: string;
	readonly socketPath: string;
	readonly root?: string;
	readonly sessionCount?: number;
}

type RestartResult = Pick<RestartTarget, "name" | "socketPath"> &
	Pick<DaemonUpdateRestartStatus, "phase" | "counts" | "failures" | "message" | "warnings" | "recoveryDisposition">;

function parseRestartOptions(args: readonly string[]): RestartOptions | { readonly error: string } {
	const names: string[] = [];
	let socketPath: string | undefined;
	let force = false;
	let json = false;
	let check = false;
	let horizonMinutes: number | undefined;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		switch (arg) {
			case "--force":
				force = true;
				break;
			case "--check":
				check = true;
				break;
			case "--horizon": {
				const value = args[++index];
				if (
					horizonMinutes !== undefined ||
					!value ||
					!/^\d+$/.test(value) ||
					restartReadinessDeadline(Date.now(), Number(value)) === undefined
				) {
					return { error: "--horizon requires one nonnegative whole number of minutes." };
				}
				horizonMinutes = Number(value);
				break;
			}
			case "--json":
				json = true;
				break;
			case "--daemon-socket": {
				const path = args[++index];
				if (!path || path.startsWith("-") || socketPath !== undefined) {
					return { error: "--daemon-socket requires one path." };
				}
				socketPath = normalizeSocketPath(path);
				break;
			}
			default:
				if (arg.startsWith("-")) return { error: `Unknown restart option: ${arg}` };
				names.push(arg);
		}
	}
	if (names.length > 0 && socketPath !== undefined) {
		return { error: "Daemon names cannot be combined with --daemon-socket." };
	}
	if (horizonMinutes !== undefined && !check) return { error: "--horizon requires --check." };
	if (force && check) return { error: "--check cannot be combined with --force." };
	return { names, socketPath, force, json, horizonMinutes: horizonMinutes ?? 15 };
}

function restartTarget(daemon: DaemonInfo): RestartTarget {
	const socketPath = normalizeSocketPath(daemon.socketPath);
	const stem = basename(socketPath).replace(/\.sock$/, "");
	return {
		name: daemon.isDefault ? "default" : stem.replace(/-\d+$/, ""),
		socketPath,
		root: daemon.root,
		sessionCount: daemon.sessionCount,
	};
}

function matchesTarget(name: string, target: RestartTarget): boolean {
	const fileName = basename(target.socketPath);
	return (
		name === target.name ||
		name === fileName ||
		name === fileName.replace(/\.sock$/, "") ||
		normalizeSocketPath(name) === target.socketPath
	);
}

function resolveTargets(
	daemons: readonly DaemonInfo[],
	options: RestartOptions,
): { readonly targets: readonly RestartTarget[] } | { readonly error: string } {
	const reachable = daemons
		.filter((daemon) => daemon.status === "current" || daemon.status === "stale")
		.map(restartTarget);
	const selectors = options.socketPath === undefined ? options.names : [options.socketPath];
	if (selectors.length === 0) return { targets: reachable };
	const targets: RestartTarget[] = [];
	for (const name of selectors) {
		const matches = reachable.filter((target) => matchesTarget(name, target));
		if (matches.length !== 1) {
			const candidates = reachable.map((target) => `${target.name}: ${target.socketPath}`).join("\n");
			return {
				error: `${matches.length === 0 ? "No reachable daemon matches" : "Ambiguous daemon"}: ${name}\nCandidates:\n${candidates || "(none)"}`,
			};
		}
		const target = matches[0]!;
		if (!targets.some((selected) => selected.socketPath === target.socketPath)) targets.push(target);
	}
	return { targets };
}

function failRestart(message: string): void {
	console.error(message);
	process.exitCode = 1;
}

async function confirmRestart(
	targets: readonly RestartTarget[],
	options: RestartOptions,
	needsConfirmation: boolean,
): Promise<"confirmed" | "declined" | "refused"> {
	const printTarget = options.json ? console.error : console.log;
	for (const target of targets) {
		printTarget(
			`${target.name}: ${target.socketPath} (${target.sessionCount ?? "unknown"} ${pluralizeSessions(target.sessionCount ?? 0).noun})`,
		);
	}
	if (process.stdin.isTTY && !needsConfirmation) return "confirmed";
	switch (planShutdownConfirmation(targets.length, options.json, options.force, process.stdin.isTTY)) {
		case "none":
			return "confirmed";
		case "prompt":
			return (await promptYesNo(`Restart ${targets.length} daemon${targets.length === 1 ? "" : "s"}?`))
				? "confirmed"
				: "declined";
		case "json-error":
			failRestart("restart --json requires --force.");
			return "refused";
		case "tty-error":
			failRestart("restart requires an interactive confirmation. Use --force in non-interactive shells.");
			return "refused";
	}
}

function existingFolder(path: string | undefined): string | undefined {
	try {
		if (path && statSync(path).isDirectory()) return path;
	} catch {
		// An unavailable reported root cannot be used as the coordinator's folder.
	}
	return undefined;
}

async function restartDaemon(
	target: RestartTarget,
	agentDir: string,
	statusPath: string,
	restartPolicy?: RestartPolicy,
): Promise<{ readonly result: RestartResult; readonly code: RestartResultCode }> {
	const folders = readPersistedDaemonFolders(agentDir, target.socketPath);
	const cwd = folders?.cwd ?? existingFolder(target.root) ?? process.cwd();
	if (folders?.cwd === undefined) {
		console.error(`${target.name}: saved default folder is unavailable; using ${cwd}.`);
	}
	const sessionDir = process.env[ENV_SESSION_DIR];
	if (folders !== undefined) process.env[ENV_SESSION_DIR] = folders.sessionDir ?? "";
	const { name, socketPath } = target;
	try {
		const { phase, counts, failures, message, warnings, recoveryDisposition } =
			await launchDaemonUpdateRestartCoordinator({
				socketPath,
				agentDir,
				cwd,
				statusPath,
				...(restartPolicy ? { restartPolicy } : {}),
			});
		const code =
			phase === "failed"
				? "coordinator-failed"
				: phase === "skipped"
					? "skipped"
					: counts.failed > 0
						? "restore-failed"
						: "ok";
		return {
			result: {
				name,
				socketPath,
				phase,
				counts,
				failures,
				message,
				warnings,
				...(recoveryDisposition ? { recoveryDisposition } : {}),
			},
			code,
		};
	} catch (error) {
		return {
			code: "launch-error",
			result: {
				name,
				socketPath,
				phase: "failed",
				counts: { total: 0, restored: 0, resumed: 0, failed: 0 },
				message: error instanceof Error ? error.message : String(error),
			},
		};
	} finally {
		if (sessionDir === undefined) delete process.env[ENV_SESSION_DIR];
		else process.env[ENV_SESSION_DIR] = sessionDir;
	}
}

function restartFailed(result: RestartResult): boolean {
	return result.phase === "failed" || result.counts.failed > 0;
}

function printRestartResult(result: RestartResult): void {
	const { restored, resumed, failed } = result.counts;
	const outcome =
		result.phase === "failed"
			? `failed: ${result.message ?? "unknown error"}`
			: result.phase === "skipped"
				? "not running"
				: "restarted";
	console.log(`${result.name}: ${outcome} (restored ${restored}, resumed ${resumed}, failed ${failed})`);
}

function printReadinessLine(line: string, print = console.log): void {
	print(stripAnsi(line).replace(/[\u0000-\u001F\u007F-\u009F]+/g, " "));
}

function printReadiness(name: string, report: RestartReadinessReport, print = console.log): void {
	let ready = 0;
	let unknown = 0;
	for (const session of report.sessions) {
		const reasons = [...session.busyReasons];
		if (session.waitingOnUser.length > 0) reasons.push(`waiting on user (${session.waitingOnUser.join(", ")})`);
		if (session.children.length > 0) {
			reasons.push(
				`children: ${session.children.map((child) => `${child.sessionName ?? child.id} (${child.status})`).join(", ")}`,
			);
		}
		for (const job of session.dueJobs) reasons.push(`${job.kind} ${job.id} due ${job.nextRunAt}`);
		if (session.unknown) {
			reasons.push(`unknown: ${session.unknown}`);
			unknown++;
		} else if (
			session.busyReasons.length === 0 &&
			session.waitingOnUser.length === 0 &&
			!session.children.some((child) => child.status === "queued" || child.status === "running") &&
			session.dueJobs.length === 0
		) {
			reasons.unshift("ready");
			ready++;
		}
		const identity = session.sessionName ?? session.activeSessionId ?? session.sessionId;
		printReadinessLine(`${name}: ${identity}: ${reasons.join("; ")}`, print);
	}
	const notReady = report.sessions.length - ready - unknown;
	const coverage = report.unknown.length > 0 ? `; unknown: ${report.unknown.join("; ")}` : "";
	printReadinessLine(
		`${name}: ${ready} ready, ${notReady} not ready, ${unknown} unknown${coverage} (sampled ${report.sampledAt}; horizon ${report.horizonMinutes} min)`,
		print,
	);
}

export async function runRestartReadiness(args: readonly string[]): Promise<void> {
	try {
		const options = parseRestartOptions(args);
		if ("error" in options) return failRestart(options.error);
		const daemons = await discoverDaemons();
		const selection = resolveTargets(daemons, options);
		if ("error" in selection) return failRestart(selection.error);
		const reports = [];
		for (const { name, socketPath } of selection.targets) {
			const client = new DaemonClient(socketPath);
			try {
				await client.connect(1000);
				const response = await client.request({
					type: "restart_readiness",
					horizonMinutes: options.horizonMinutes,
				});
				if (!response.success) throw new Error(response.error);
				const report = parseRestartReadinessReport(response.data);
				if (!report) throw new Error("Invalid restart readiness report");
				reports.push({ name, socketPath, ...report });
				if (!options.json) printReadiness(name, report);
			} catch (error) {
				const detail =
					error instanceof DaemonCapabilityUnavailableError
						? ""
						: `: ${error instanceof Error ? error.message : String(error)}`;
				const message = `Restart readiness is unavailable on ${name} (${socketPath})${detail}.`;
				reports.push({ name, socketPath, error: message });
				failRestart(message);
			} finally {
				client.close();
			}
		}
		if (options.names.length === 0 && options.socketPath === undefined) {
			for (const daemon of daemons) {
				if (daemon.status === "current" || daemon.status === "stale") continue;
				const { name, socketPath } = restartTarget(daemon);
				reports.push({ name, socketPath, status: "unknown", reason: daemon.status });
				if (!options.json) printReadinessLine(`${name}: unknown (${daemon.status}; ${socketPath})`);
			}
		}
		if (options.json) console.log(JSON.stringify(reports, null, 2));
		if (selection.targets.length === 0) failRestart("No reachable daemon to check.");
	} catch (error) {
		failRestart(error instanceof Error ? error.message : String(error));
	}
}

async function probeRestartPolicy(
	target: RestartTarget,
	options: RestartOptions,
): Promise<{ needsConfirmation: boolean; policy?: RestartPolicy }> {
	const client = new DaemonClient(target.socketPath);
	const print = options.json ? console.error : console.log;
	const emptyPolicy = { horizonMinutes: options.horizonMinutes, confirmed: [] };
	let guarded: boolean | undefined;
	try {
		await client.connect(1000);
		const hello = await client.waitForHello();
		guarded = (hello.schemaRevision ?? 0) >= 44 && client.supportsServerCapability("restart_policy");
		if (!client.supportsServerCapability("restart_readiness")) {
			printReadinessLine(`${target.name}: restart readiness is unavailable on this daemon.`, print);
			return { needsConfirmation: true };
		}
		const response = await client.request({
			type: "restart_readiness",
			horizonMinutes: options.horizonMinutes,
			...(guarded ? { includeBlockers: true } : {}),
		});
		const report = response.success ? parseRestartReadinessReport(response.data) : undefined;
		if (!report || (guarded && report.blockerIds === undefined))
			throw new Error("Daemon did not return readiness data");
		if (!guarded) {
			printReadinessLine(`${target.name}: prepare-time readiness check is unavailable on this daemon.`, print);
			printReadiness(target.name, report, print);
			return { needsConfirmation: true };
		}
		const confirmed = report.blockerIds ?? [];
		if (confirmed.length > 0) printReadiness(target.name, report, print);
		return { needsConfirmation: confirmed.length > 0, policy: { ...emptyPolicy, confirmed } };
	} catch {
		printReadinessLine(`${target.name}: restart readiness is unknown (could not read the daemon).`, print);
		return { needsConfirmation: true, policy: guarded === false ? undefined : emptyPolicy };
	} finally {
		client.close();
	}
}

export async function runRestart(args: readonly string[]): Promise<void> {
	const run = randomUUID();
	const log = createRestartLog(run);
	const results: RestartResult[] = [];
	let outcome: RestartOutcome = "error";
	try {
		log({ event: "run-start", cwd: process.cwd(), binary: process.execPath, version: VERSION });
		const options = parseRestartOptions(args);
		if ("error" in options) {
			outcome = "refused";
			return failRestart(options.error);
		}
		const selection = resolveTargets(await discoverDaemons(), options);
		if ("error" in selection) {
			outcome = "refused";
			return failRestart(selection.error);
		}
		const { targets } = selection;
		const policies = new Map<string, RestartPolicy>();
		let needsConfirmation = false;
		if (!options.force) {
			for (const target of targets) {
				const probe = await probeRestartPolicy(target, options);
				needsConfirmation ||= probe.needsConfirmation;
				if (probe.policy) policies.set(target.socketPath, probe.policy);
			}
		}
		const confirmation = await confirmRestart(targets, options, needsConfirmation);
		if (confirmation !== "confirmed") {
			outcome = confirmation;
			return;
		}
		if (targets.length === 0) {
			outcome = "empty";
			return;
		}
		const agentDir = getAgentDir();
		const print = options.json ? console.error : console.log;
		const ownSocket = process.env[DAEMON_WORKER_SUPERVISOR_SOCKET_ENV];
		const ownPath = ownSocket ? normalizeSocketPath(ownSocket) : undefined;
		const ordered = [...targets].sort((a, b) => Number(a.socketPath === ownPath) - Number(b.socketPath === ownPath));
		for (const target of ordered) {
			const statusPath = createDaemonUpdateRestartStatusPath(agentDir, target.socketPath, randomUUID());
			const root = target.root ?? null;
			print(
				`Restart ${run}: ${target.name}; socket ${target.socketPath}; root ${root ?? "(none)"}; status ${statusPath}`,
			);
			log({ event: "target-start", daemon: target.name, socket: target.socketPath, root, statusFile: statusPath });
			const { result, code } = await restartDaemon(target, agentDir, statusPath, policies.get(target.socketPath));
			results.push(result);
			const { total, restored, resumed, failed } = result.counts;
			log({
				event: "target-result",
				daemon: target.name,
				phase: result.phase,
				total,
				restored,
				resumed,
				failed,
				code,
			});
			const stopped = restartFailed(result);
			if (!options.json) printRestartResult(result);
			for (const warning of result.warnings ?? []) console.error(warning);
			if (!options.json || stopped) {
				for (const failure of result.failures ?? []) {
					console.error(`${result.name}: ${failure.sessionFile}: ${failure.message}`);
				}
			}
			if (stopped) {
				console.error(`${target.name}: restart stopped; status file: ${statusPath}`);
				const guidance = recoveryGuidance(result);
				if (guidance) console.error(guidance);
				process.exitCode = 1;
				outcome = "stopped";
				return;
			}
		}
		outcome = "complete";
	} catch (error) {
		failRestart(error instanceof Error ? error.message : String(error));
	} finally {
		log({ event: "run-end", outcome });
		if (args.includes("--json")) console.log(JSON.stringify(results, null, 2));
	}
}
