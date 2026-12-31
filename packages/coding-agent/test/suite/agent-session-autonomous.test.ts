import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.js";
import * as autonomous from "../../src/core/autonomous.js";
import {
	addAutonomousUsage,
	createAutonomousRuntimeState,
	DEFAULT_AUTONOMOUS_CONTINUATION_PROMPT,
	isUnlimitedAutonomousLimit,
	nextAutonomousContinuation,
	shouldAutonomouslyContinue,
	UNLIMITED_AUTONOMOUS_LIMIT,
} from "../../src/core/autonomous.js";
import { BASH_ACTIVITY_DISPLAY_MIME, ReplKernelManager } from "../../src/core/kernel/index.js";
import type { IpythonKernelProvisioner } from "../../src/core/tools/ipython.js";
import { createAgentConnectionState } from "../../src/modes/agent-connection/snapshot.js";
import { waitForHeadlessCompletion } from "../../src/modes/headless-completion.js";
import {
	createHarness,
	getAssistantTexts,
	getMessageText,
	getUserTexts,
	type Harness,
	type HarnessOptions,
} from "./harness.js";
import { createDeferred } from "./scheduling.js";

const CONTINUATION = `[autonomous-continuation]\n\n${DEFAULT_AUTONOMOUS_CONTINUATION_PROMPT}`;

// Polls stay on real time while a test controls the timers.
const realSetTimeout = globalThis.setTimeout;

function isProcessRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForProcessExit(pid: number, timeoutMs = 2000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (isProcessRunning(pid) && Date.now() < deadline) {
		await new Promise<void>((resolve) => realSetTimeout(resolve, 25));
	}
	return !isProcessRunning(pid);
}

async function waitForPidFile(path: string, timeoutMs = 2000): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path) && Date.now() < deadline) {
		await new Promise<void>((resolve) => realSetTimeout(resolve, 25));
	}
	if (!existsSync(path)) {
		throw new Error(`Timed out waiting for process ID file: ${path}`);
	}
	return Number.parseInt(readFileSync(path, "utf8"), 10);
}

function initGitRepo(dir: string, options?: { commitFile?: string }): void {
	mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
	if (options?.commitFile) {
		writeFileSync(join(dir, options.commitFile), "initial\n");
		execFileSync("git", ["add", options.commitFile], { cwd: dir });
		execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--no-gpg-sign", "-m", "initial"], {
			cwd: dir,
			stdio: "ignore",
		});
	}
}

function scratchRepo(label: string, options?: { commitFile?: string }): string {
	const dir = join(process.cwd(), `.tmp-autonomous-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	initGitRepo(dir, options);
	return dir;
}

describe("AgentSession autonomous mode", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it.each([
		["a question to the user", "Which package manager should I use?"],
		["a claimed external blocker", "Blocked: this requires an API key credential from the user."],
		["a bare completion claim without evidence", "Done."],
	])("injects a host-side continuation for %s", async (_name, firstResponse) => {
		const harness = await createHarness({ autonomous: { enabled: true, maxContinuations: 1 } });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage(firstResponse), fauxAssistantMessage("I verified it myself.")]);

		await harness.session.prompt("fix the project");

		expect(getUserTexts(harness)).toEqual(["fix the project", CONTINUATION]);
		expect(harness.session.getAutonomousStatus()).toMatchObject({
			enabled: true,
			continuationsUsed: 1,
			turnsUsed: 2,
		});
	});

	it.each([
		["a mid-run question", "I'm blocked. What should I try next?"],
		["a claimed credential blocker", "Blocked: this requires OAuth login from the user."],
	])("does not accept assistant prose as terminal evidence for %s", async (_name, text) => {
		const state = createAutonomousRuntimeState({ enabled: true });

		expect(await shouldAutonomouslyContinue(state, fauxAssistantMessage(text))).toMatchObject({
			shouldContinue: true,
			reason: "missing_terminal_evidence",
		});
	});

	it("continues after a git worktree change instead of letting the agent self-terminate", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		initGitRepo(harness.tempDir, { commitFile: "file.txt" });
		await harness.session.prompt("/autonomous on");
		writeFileSync(join(harness.tempDir, "file.txt"), "after\n");
		harness.setResponses([
			fauxAssistantMessage("Done."),
			fauxAssistantMessage("Continuing until the evaluator stops me."),
		]);

		await harness.session.prompt("make the change");

		expect(getUserTexts(harness)[0]).toBe("make the change");
		expect(getUserTexts(harness).slice(1)).toContain(CONTINUATION);
		expect(harness.session.getAutonomousStatus().continuationsUsed).toBeGreaterThan(0);
	});

	it("stops after the configured autonomous continuation limit", async () => {
		const harness = await createHarness({ autonomous: { enabled: true, maxContinuations: 1 } });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("Can you confirm the test command?"),
			fauxAssistantMessage("Can you confirm whether to run lint too?"),
		]);

		await harness.session.prompt("make the change");

		expect(getUserTexts(harness)).toEqual(["make the change", CONTINUATION]);
		expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(1);
	});

	it.each([
		["does not count failed assistant messages", { stopReason: "error", errorMessage: "provider failed" }, 0],
		["counts aborted assistant messages", { stopReason: "aborted" }, 1],
	] as const)("%s against autonomous usage limits", async (_name, messageOptions, turnsUsed) => {
		const harness = await createHarness({ autonomous: { enabled: true, maxTurns: 1 } });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("stopped", messageOptions)]);

		await harness.session.prompt("try once");

		expect(harness.session.getAutonomousStatus()).toMatchObject({ turnsUsed, continuationsUsed: 0 });
	});

	it("does not count cache-read tokens against the autonomous token budget", async () => {
		const state = createAutonomousRuntimeState({ enabled: true, maxTokens: 10 });

		addAutonomousUsage(state, {
			input: 2,
			output: 3,
			cacheRead: 1_000,
			cacheWrite: 4,
			totalTokens: 1_009,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});

		expect(state.tokensUsed).toBe(9);
		expect(await shouldAutonomouslyContinue(state, fauxAssistantMessage("Done."))).toMatchObject({
			shouldContinue: true,
		});
	});

	it("toggles autonomous mode without calling the model", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const state = () => createAgentConnectionState({ session: harness.session } as unknown as AgentSessionRuntime);

		await harness.session.prompt("/autonomous on");
		expect(harness.session.getAutonomousStatus().enabled).toBe(true);
		expect(state().autonomousEnabled).toBe(true);
		await harness.session.prompt("/autonomous off");
		expect(state().autonomousEnabled).toBe(false);

		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.session.getAutonomousStatus().enabled).toBe(false);
	});

	it.each([
		[
			"long budget flags",
			"/autonomous on --max-continuations 5 --max-turns 25 --max-tokens 250000 --timeout-ms 600000",
			{ maxContinuations: 5, maxTurns: 25, maxTokens: 250_000, timeoutMs: 600_000 },
		],
		[
			"digit separators",
			"/autonomous on --max-tokens 100,000,000,000 --max-continuations 1_000 --max-turns 10,000 --timeout-ms 3,600,000",
			{ maxContinuations: 1_000, maxTurns: 10_000, maxTokens: 100_000_000_000, timeoutMs: 3_600_000 },
		],
		[
			"unlimited values",
			"/autonomous on --max-continuations unlimited --max-turns unlimited --max-tokens unlimited --timeout-ms unlimited",
			{
				maxContinuations: UNLIMITED_AUTONOMOUS_LIMIT,
				maxTurns: UNLIMITED_AUTONOMOUS_LIMIT,
				maxTokens: UNLIMITED_AUTONOMOUS_LIMIT,
				timeoutMs: UNLIMITED_AUTONOMOUS_LIMIT,
			},
		],
		[
			"a single named budget that lifts the unnamed ones",
			"/autonomous on --max-tokens 100,000",
			{
				maxContinuations: UNLIMITED_AUTONOMOUS_LIMIT,
				maxTurns: UNLIMITED_AUTONOMOUS_LIMIT,
				maxTokens: 100_000,
				timeoutMs: UNLIMITED_AUTONOMOUS_LIMIT,
			},
		],
		[
			"no budget flags at all",
			'/autonomous on --gate "npm run lint" --gate "npm test"',
			{ maxContinuations: 3, maxTurns: 12, maxTokens: 80_000, timeoutMs: 1_800_000 },
		],
	])("parses %s into run limits", async (_name, input, limits) => {
		const harness = await createHarness();
		harnesses.push(harness);

		await harness.session.prompt(input);

		expect(harness.session.getAutonomousStatus().limits).toEqual(limits);
	});

	it("accepts CLI gate flag spellings, inline values, and repeated gates", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		await harness.session.prompt(
			'/autonomous on --autonomous-max-continuations=7 --autonomous-gate "npm test" --autonomous-gate-retries=2 --autonomous-gate-timeout-ms 45000 --gate "npm run lint" --subagent-keep-alive-ms 250',
		);

		expect(harness.session.getAutonomousStatus()).toMatchObject({
			enabled: true,
			limits: { maxContinuations: 7 },
			subagentKeepAliveMs: 250,
			gates: { commands: ["npm test", "npm run lint"], maxRetries: 2, timeoutMs: 45_000 },
		});
	});

	it.each([
		[
			"persisted settings when no run-level limits are set",
			{ settings: { autonomous: { maxContinuations: 100, maxTurns: "unlimited", maxTokens: 1_000_000 } } },
			{
				maxContinuations: 100,
				maxTurns: UNLIMITED_AUTONOMOUS_LIMIT,
				maxTokens: 1_000_000,
				timeoutMs: 30 * 60 * 1000,
			},
		],
		[
			"explicit run-level limits ahead of persisted settings",
			{
				settings: { autonomous: { maxContinuations: 100, maxTokens: 1_000_000 } },
				autonomous: { enabled: true, maxContinuations: 2, maxTokens: 20_000 },
			},
			{ maxContinuations: 2, maxTokens: 20_000 },
		],
		[
			"built-in defaults for invalid persisted limits",
			{ settings: { autonomous: { maxContinuations: -3, maxTurns: 0.5, maxTokens: 0.5 } } },
			{ maxContinuations: 3, maxTurns: 12, maxTokens: 80_000 },
		],
	] as const)("seeds limits from %s", async (_name, options, limits) => {
		const harness = await createHarness(options);
		harnesses.push(harness);

		expect(harness.session.getAutonomousStatus().limits).toMatchObject(limits);
	});

	it("keeps settings-derived limits when enabling autonomous mode without budget flags", async () => {
		const harness = await createHarness({ settings: { autonomous: { maxContinuations: 100 } } });
		harnesses.push(harness);

		await harness.session.prompt("/autonomous on");

		expect(harness.session.getAutonomousStatus()).toMatchObject({
			enabled: true,
			limits: { maxContinuations: 100 },
		});
	});

	it("rejects invalid budget flags without enabling autonomous mode", async () => {
		const inputs = [
			"/autonomous on --max-continuations 0",
			"/autonomous on --max-continuations",
			"/autonomous on --speed 10",
			"/autonomous on --gate-retries unlimited",
			"/autonomous on --subagent-keep-alive-ms 3000000000",
			"/autonomous on --subagent-keep-alive-ms -5",
			"/autonomous off --max-continuations 2",
		];
		const harness = await createHarness();
		harnesses.push(harness);

		for (const input of inputs) {
			await harness.session.prompt(input);
		}

		expect(
			harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "session_slash_command_result",
			),
		).toHaveLength(inputs.length);
		expect(harness.session.getAutonomousStatus().enabled).toBe(false);
	});

	it("continues past the default three when the continuation budget is raised or unlimited", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses(
			Array.from({ length: 8 }, (_, index) => fauxAssistantMessage(`Question ${index + 1}: what next?`)),
		);

		await harness.session.prompt("/autonomous on --max-continuations 5");
		await harness.session.prompt("make the change");

		expect(harness.session.getAutonomousStatus()).toMatchObject({
			continuationsUsed: 5,
			limits: { maxContinuations: 5 },
		});

		const unlimited = await createHarness();
		harnesses.push(unlimited);
		unlimited.setResponses(
			Array.from({ length: 6 }, (_, index) => fauxAssistantMessage(`Question ${index + 1}: what next?`)),
		);

		await unlimited.session.prompt("/autonomous on --max-continuations unlimited --max-turns unlimited");
		await unlimited.session.prompt("make the change");

		const status = unlimited.session.getAutonomousStatus();
		expect(isUnlimitedAutonomousLimit(status.limits.maxContinuations)).toBe(true);
		expect(status.continuationsUsed).toBe(6);
	});

	it("runs autonomous gates before applying usage limits", async () => {
		const state = createAutonomousRuntimeState({
			enabled: true,
			maxTurns: 1,
			gates: { commands: [`${process.execPath} -e "process.exit(0)"`] },
		});
		state.turnsUsed = 1;
		state.lastGateFailure = { command: "stale gate", attempt: 1, exitText: "exited 1", output: "stale failure" };

		expect(
			await shouldAutonomouslyContinue(state, fauxAssistantMessage("Done."), { cwd: process.cwd() }),
		).toMatchObject({ shouldContinue: false, reason: "not_needed" });
		expect(state.lastGateFailure).toBeUndefined();
	});

	it("lets passing autonomous gates complete the run under verifier control", async () => {
		const harness = await createHarness({
			autonomous: {
				enabled: true,
				maxContinuations: 1,
				gates: { commands: [`${process.execPath} -e "process.exit(0)"`] },
			},
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Done.")]);

		await harness.session.prompt("make the change");

		expect(getUserTexts(harness)).toEqual(["make the change"]);
		expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(0);
	});

	it.each([
		"pass",
		"fail",
		"foreground bash",
		"late wait",
		"cancel wait",
		"dispose",
		"user stop",
		"reject",
		"disabled",
	] as const)(
		"peterkc/prime-agent#416 waits for the owed gate after a silent bash settlement: %s",
		async (outcome) => {
			const command = `"${process.execPath}" -e "process.exit(${outcome === "pass" ? 0 : 1})"`;
			const harness = await createHarness({
				autonomous: { enabled: outcome !== "disabled", maxContinuations: 1, gates: { commands: [command] } },
			});
			harnesses.push(harness);
			const { session } = harness;
			const fixture = session as unknown as {
				_ipythonKernelProvisioner: IpythonKernelProvisioner;
				_autonomousContinuationResumeTask: Promise<void> | undefined;
				_resumeOwedAutonomousContinuation(): Promise<void>;
			};
			// Exercise the real bash activity protocol without starting Python or admitting a notice.
			const start = vi.spyOn(ReplKernelManager.prototype, "start").mockResolvedValue(undefined);
			const restore = vi.spyOn(ReplKernelManager.prototype, "restoreState").mockResolvedValue(null);
			const execute = vi.spyOn(ReplKernelManager.prototype, "execute").mockResolvedValue({
				status: "ok",
				stdout: "",
				stderr: "",
				durationMs: 0,
			});
			const provisioner = fixture._ipythonKernelProvisioner;
			let manager: Awaited<ReturnType<IpythonKernelProvisioner["ensure"]>>;
			try {
				manager = await provisioner.ensure();
			} finally {
				start.mockRestore();
				restore.mockRestore();
				execute.mockRestore();
			}
			const deliver = (active: boolean) =>
				(manager as unknown as { handleEvent(event: Record<string, unknown>): void }).handleEvent({
					event: "display",
					data: { [BASH_ACTIVITY_DISPLAY_MIME]: { id: "a".repeat(32), pid: 42, active } },
				});
			try {
				deliver(true);
				expect(manager.hasBackgroundWork).toBe(true);
				harness.setResponses([
					fauxAssistantMessage("Initial turn."),
					fauxAssistantMessage("Continued after gate."),
				]);
				await session.prompt("start");
				await session.waitForHeadlessIdle();
				expect(getAssistantTexts(harness)).toEqual(["Initial turn."]);

				const reached = createDeferred();
				const releaseGate = createDeferred();
				const decide = autonomous.shouldAutonomouslyContinue;
				const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
					reached.resolve();
					await releaseGate.promise;
					return decide(...args);
				});
				const rejectResume = createDeferred();
				const resumeSpy =
					outcome === "reject"
						? vi.spyOn(fixture, "_resumeOwedAutonomousContinuation").mockImplementationOnce(() => {
								reached.resolve();
								return rejectResume.promise;
							})
						: undefined;
				const releaseBash = createDeferred<{ exitCode: number }>();
				const bash =
					outcome === "foreground bash"
						? session.executeBash("held", undefined, {
								operations: { exec: () => releaseBash.promise },
								transient: true,
							})
						: undefined;
				const abort = new AbortController();
				const finished = vi.fn();
				const wait = () =>
					outcome === "cancel wait"
						? session.waitForRlmQuiescence(abort.signal).then(() => session.getAutonomousStatus())
						: waitForHeadlessCompletion(session, { waitForRlmQuiescence: true });
				let completion = outcome === "late wait" ? undefined : wait();
				let observed = completion?.then(finished, finished);
				try {
					if (completion) {
						await setImmediate();
						expect(session.hasPendingAdmissionWaiters).toBe(true);
					}
					deliver(false);
					if (outcome !== "disabled") {
						await reached.promise;
						if (!completion) {
							completion = wait();
							observed = completion.then(finished, finished);
						}
						if (bash) {
							// The foreground command keeps the wait parked after the background notification.
							await setImmediate();
							expect(session.hasPendingAdmissionWaiters).toBe(true);
							releaseBash.resolve({ exitCode: 0 });
							await bash;
						}
						// Drain checkpoint promise reactions while the gate is still held.
						await setImmediate();
						expect(finished, "headless wait finished before the gate decided").not.toHaveBeenCalled();
					}

					if (outcome === "dispose" || outcome === "user stop" || outcome === "cancel wait") {
						if (outcome === "dispose") session.dispose();
						else if (outcome === "user stop") session.requestAbort({ userStop: true, persistUserStop: false });
						else abort.abort();
						await expect(completion).rejects.toThrow("RLM quiescence wait cancelled");
						expect(session.hasPendingAdmissionWaiters).toBe(false);
					} else {
						if (outcome === "reject") rejectResume.reject(new Error("autonomous resume failed"));
						else releaseGate.resolve();
						const continued = outcome === "fail" || outcome === "foreground bash" || outcome === "late wait";
						await expect(completion).resolves.toMatchObject({ continuationsUsed: continued ? 1 : 0 });
						expect(getAssistantTexts(harness)).toEqual(
							continued ? ["Initial turn.", "Continued after gate."] : ["Initial turn."],
						);
					}
				} finally {
					const resumed = fixture._autonomousContinuationResumeTask;
					session.dispose();
					releaseGate.resolve();
					rejectResume.resolve();
					releaseBash.resolve({ exitCode: 0 });
					try {
						await bash;
						await resumed;
						await observed;
					} finally {
						gate.mockRestore();
						resumeSpy?.mockRestore();
					}
				}
			} finally {
				await provisioner.dispose({ snapshot: false });
			}
		},
	);

	it("feeds failing autonomous gate output back into the session", async () => {
		const harness = await createHarness({
			autonomous: {
				enabled: true,
				maxContinuations: 1,
				gates: {
					commands: [`${process.execPath} -e "console.error('gate failed'); process.exit(1)"`],
					maxRetries: 2,
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Done."), fauxAssistantMessage("I will fix the gate failure.")]);

		await harness.session.prompt("make the change");

		expect(getUserTexts(harness)[1].startsWith("[autonomous-continuation: gate-failed]")).toBe(true);
		expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(1);
	});

	it("suppresses autonomous continuation injection for host-driven gate prompts", async () => {
		const harness = await createHarness({
			autonomous: {
				enabled: true,
				maxContinuations: 2,
				gates: {
					commands: [`${process.execPath} -e "console.error('gate failed'); process.exit(1)"`],
					maxRetries: 2,
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("Still failing.")]);

		harness.session.recordHostAutonomousContinuation();
		await harness.session.prompt("host gate follow-up", {
			internalPrompt: true,
			suppressAutonomousContinuation: true,
		});

		expect(getUserTexts(harness)).toEqual(["host gate follow-up"]);
		expect(getAssistantTexts(harness)).toEqual(["Still failing."]);
		expect(harness.session.getAutonomousStatus().continuationsUsed).toBe(1);
	});

	it("advances retry budget without rerunning a failed autonomous gate until the workspace changes", async () => {
		const tempDir = scratchRepo("gate", { commitFile: "src.rs" });
		mkdirSync(join(tempDir, "verification"), { recursive: true });
		try {
			const counter = join(tempDir, "verification", "public_feedback_scores.jsonl");
			const gate = `${process.execPath} -e "const fs=require('fs'); const p='${counter}'; const n=fs.existsSync(p)?fs.readFileSync(p,'utf8').trim().split(/\\n/).filter(Boolean).length:0; fs.appendFileSync(p,JSON.stringify({run:n+1,score:0})+'\\n'); process.exit(1);"`;
			const state = createAutonomousRuntimeState(
				{ enabled: true, maxContinuations: 3, gates: { commands: [gate], maxRetries: 3 } },
				{ cwd: tempDir },
			);

			const first = await nextAutonomousContinuation(state, fauxAssistantMessage("Done."), { cwd: tempDir });
			// A generated lockfile must not count as workspace progress.
			writeFileSync(join(tempDir, "Cargo.lock"), "generated lockfile\n");
			const second = await nextAutonomousContinuation(state, fauxAssistantMessage("Still done."), { cwd: tempDir });

			expect(first).toBeDefined();
			expect(second).toBeDefined();
			expect(getMessageText(second)).toContain("workspace has not changed");
			expect(readFileSync(counter, "utf8").trim().split(/\n/)).toHaveLength(1);
			expect(state.gateAttempts[gate]).toBe(2);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("records the post-failure worktree snapshot so gate-written files do not trigger a rerun", async () => {
		const tempDir = scratchRepo("post-snapshot", { commitFile: "src.rs" });
		try {
			const generated = join(tempDir, "generated.txt");
			const gate = `${process.execPath} -e "const fs=require('fs'); fs.appendFileSync('${generated}', 'run\\n'); process.exit(1);"`;
			const state = createAutonomousRuntimeState(
				{ enabled: true, maxContinuations: 3, gates: { commands: [gate], maxRetries: 3 } },
				{ cwd: tempDir },
			);

			const first = await nextAutonomousContinuation(state, fauxAssistantMessage("Done."), { cwd: tempDir });
			const second = await nextAutonomousContinuation(state, fauxAssistantMessage("Still done."), { cwd: tempDir });

			expect(first).toBeDefined();
			expect(second).toBeDefined();
			expect(getMessageText(second)).toContain("workspace has not changed");
			expect(readFileSync(generated, "utf8").trim().split(/\n/)).toHaveLength(1);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("reruns a failed autonomous gate when untracked file contents change", async () => {
		const tempDir = scratchRepo("untracked", { commitFile: "src.rs" });
		try {
			const candidate = join(tempDir, "candidate.txt");
			writeFileSync(candidate, "bad\n");
			const gate = `${process.execPath} -e "const fs=require('fs'); process.exit(fs.readFileSync('candidate.txt','utf8').trim()==='good'?0:1)"`;
			const state = createAutonomousRuntimeState({
				enabled: true,
				maxContinuations: 3,
				gates: { commands: [gate], maxRetries: 3 },
			});

			const first = await nextAutonomousContinuation(state, fauxAssistantMessage("Done."), { cwd: tempDir });
			writeFileSync(candidate, "good\n");
			const second = await nextAutonomousContinuation(state, fauxAssistantMessage("Still done."), { cwd: tempDir });

			expect(first).toBeDefined();
			expect(second).toBeUndefined();
			expect(state.lastGateFailure).toBeUndefined();
			expect(state.gateAttempts[gate]).toBe(0);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("bounds captured autonomous gate output", async () => {
		const gate = `${process.execPath} -e "process.stdout.write('x'.repeat(20000)); process.exit(1)"`;
		const state = createAutonomousRuntimeState({
			enabled: true,
			maxContinuations: 1,
			gates: { commands: [gate], maxRetries: 1 },
		});

		await nextAutonomousContinuation(state, fauxAssistantMessage("Done."), { cwd: process.cwd() });

		expect(state.lastGateFailure?.output).toContain("... [truncated]");
		expect(state.lastGateFailure?.output.length).toBeLessThan(6100);
	});

	it("stops autonomous continuation once gate retries are exhausted", async () => {
		const state = createAutonomousRuntimeState({
			enabled: true,
			maxContinuations: 5,
			gates: { commands: [`${process.execPath} -e "process.exit(1)"`], maxRetries: 1 },
		});

		const first = await nextAutonomousContinuation(state, fauxAssistantMessage("Done."), { cwd: process.cwd() });
		const second = await nextAutonomousContinuation(state, fauxAssistantMessage("Still done."), {
			cwd: process.cwd(),
		});

		expect(first).toBeDefined();
		expect(second).toBeUndefined();
		expect(state.continuationsUsed).toBe(1);
	});

	it("terminates the autonomous gate process tree when the timeout expires", async () => {
		const tempDir = scratchRepo("process-tree");
		const pidFile = join(tempDir, "descendant.pid");
		writeFileSync(
			join(tempDir, "descendant.cjs"),
			`const { renameSync, writeFileSync } = require("node:fs");\n` +
				`writeFileSync("descendant.tmp", String(process.pid));\n` +
				`renameSync("descendant.tmp", ${JSON.stringify(pidFile)});\n` +
				`setTimeout(() => {}, 60000);\n`,
		);
		writeFileSync(
			join(tempDir, "gate.cjs"),
			`require("node:child_process").spawn(process.execPath, ["descendant.cjs"], { stdio: "inherit" });\n` +
				`setTimeout(() => {}, 60000);\n`,
		);
		let descendantPid: number | undefined;
		let continuation: Promise<unknown> | undefined;
		try {
			const state = createAutonomousRuntimeState({
				enabled: true,
				maxContinuations: 1,
				gates: { commands: [`${process.execPath} gate.cjs`], maxRetries: 1, timeoutMs: 250 },
			});

			// The timeout expires only after the descendant has reported itself.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			continuation = nextAutonomousContinuation(state, fauxAssistantMessage("Done."), { cwd: tempDir });
			try {
				descendantPid = await waitForPidFile(pidFile, 20_000);
			} finally {
				// Also without a report, the timeout must end the gate process.
				vi.advanceTimersByTime(250);
				vi.useRealTimers();
			}
			const expiredAt = Date.now();
			await continuation;

			expect(Date.now() - expiredAt).toBeLessThan(3000);
			expect(state.lastGateFailure?.exitText).toBe("timed out");
			expect(await waitForProcessExit(descendantPid)).toBe(true);
		} finally {
			vi.useRealTimers();
			await continuation;
			if (descendantPid && isProcessRunning(descendantPid)) {
				process.kill(descendantPid, "SIGKILL");
			}
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("terminates an autonomous gate without mutating retry state when the session is aborted", async () => {
		const gate = `${process.execPath} -e "const fs=require('fs'); fs.writeFileSync('gate.pid', String(process.pid)); setTimeout(() => {}, 60000)"`;
		const harness = await createHarness({
			autonomous: { enabled: true, maxContinuations: 1, gates: { commands: [gate], maxRetries: 1 } },
		});
		harnesses.push(harness);
		initGitRepo(harness.tempDir);
		const pidFile = join(harness.tempDir, "gate.pid");
		let gatePid: number | undefined;
		try {
			harness.setResponses([fauxAssistantMessage("Done.")]);

			const prompt = harness.session.prompt("make the change");
			gatePid = await waitForPidFile(pidFile);
			await harness.session.abort();
			await prompt;

			expect(await waitForProcessExit(gatePid)).toBe(true);
			expect(harness.session.getAutonomousStatus()).toMatchObject({
				continuationsUsed: 0,
				gateAttempts: {},
				lastGateFailure: undefined,
			});
		} finally {
			if (gatePid && isProcessRunning(gatePid)) {
				process.kill(gatePid, "SIGKILL");
			}
		}
	});
});

describe("AgentSession autonomous continuations vs subagents", () => {
	const harnesses: Harness[] = [];
	let childGate: { promise: Promise<void>; resolve: () => void } | undefined;

	function createGate(): { promise: Promise<void>; resolve: () => void } {
		let resolve!: () => void;
		const promise = new Promise<void>((settle) => {
			resolve = settle;
		});
		return { promise, resolve };
	}

	afterEach(() => {
		vi.useRealTimers();
		childGate?.resolve();
		childGate = undefined;
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function createGatedChildParent(options: {
		keepAliveMs?: number;
		maxContinuations?: number;
		settings?: HarnessOptions["settings"];
	}): Promise<Harness> {
		childGate = createGate();
		const child = await createHarness({});
		harnesses.push(child);
		child.setResponses([
			async () => {
				await childGate!.promise;
				return fauxAssistantMessage("child result");
			},
		]);
		const parent = await createHarness({
			rlmDepth: 0,
			rlmMaxDepth: 1,
			settings: options.settings,
			autonomous: {
				enabled: true,
				maxContinuations: options.maxContinuations ?? 1,
				subagentKeepAliveMs: options.keepAliveMs,
			},
			subagentRuntimeHost: {
				createRlmSubagentRuntime: async () => ({ session: child.session }),
				deleteRlmSubagentRuntime: async () => {},
			},
		});
		harnesses.push(parent);
		return parent;
	}

	it("holds the timer continuation while a subagent runs and resumes it at settlement", async () => {
		const parent = await createGatedChildParent({});
		parent.setResponses([
			fauxAssistantMessage("delegated to the child; waiting"),
			fauxAssistantMessage("read the child exit notice"),
			fauxAssistantMessage("parent resumed and continued"),
		]);

		await parent.session.runRlmChild("child task", { name: "worker" });
		await expect.poll(() => parent.session.hasRunningRlmChildren()).toBe(true);

		await parent.session.prompt("kick off");

		// Held while the child runs: no continuation turn, budget untouched.
		expect(getUserTexts(parent)).toEqual(["kick off"]);
		expect(parent.session.getAutonomousStatus()).toMatchObject({ continuationsUsed: 0 });

		childGate!.resolve();

		// The exit notice delivers first; the owed continuation wakes the idle
		// parent and is counted once.
		await expect
			.poll(() => getAssistantTexts(parent))
			.toEqual(["delegated to the child; waiting", "read the child exit notice", "parent resumed and continued"]);
		expect(getUserTexts(parent)).toEqual(["kick off", expect.stringContaining("[autonomous-continuation]")]);
		expect(parent.session.getAutonomousStatus()).toMatchObject({ continuationsUsed: 1 });
		expect(parent.session.hasRunningRlmChildren()).toBe(false);
	});

	it("peterkc/prime-agent#427 starts the owed gate when a retained child goes idle without replying", async () => {
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(child);
		const parent = await createHarness({
			rlmMaxDepth: 1,
			autonomous: { enabled: true, gates: { commands: [`"${process.execPath}" -e "process.exit(0)"`] } },
			subagentRuntimeHost: {
				createRlmSubagentRuntime: async () => ({ session: child.session }),
				deleteRlmSubagentRuntime: async () => {},
			},
		});
		harnesses.push(parent);
		child.setResponses([fauxAssistantMessage("Finished the initial child task.")]);
		parent.setResponses([fauxAssistantMessage("Read initial child result.")]);
		const { rlm_child_id: childId } = await parent.session.runRlmChild("First task.", { name: "worker" });
		await parent.session.waitForRlmQuiescence();
		expect(parent.session.getRlmChildSession(childId)).toBe(child.session);

		const childStarted = createDeferred();
		const finishChild = createDeferred();
		const gateStarted = createDeferred();
		const finishGate = createDeferred();
		const decide = autonomous.shouldAutonomouslyContinue;
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
			gateStarted.resolve();
			await finishGate.promise;
			return decide(...args);
		});
		child.setResponses([
			async () => {
				childStarted.resolve();
				await finishChild.promise;
				return fauxAssistantMessage("Finished the follow-up without a reply.");
			},
		]);
		parent.setResponses([fauxAssistantMessage("Waiting for the child follow-up.")]);
		const followUp = child.session.promptAndWait("Do a follow-up task.", { source: "extension" });
		let completion: ReturnType<typeof waitForHeadlessCompletion> | undefined;
		try {
			await childStarted.promise;
			await parent.session.promptAndWait("Check progress.");
			expect(await parent.session.collectRlmChildren([childId], 0)).toMatchObject({
				results: [{ status: "running", settled: false }],
			});
			expect(gate).not.toHaveBeenCalled();
			completion = waitForHeadlessCompletion(parent.session, { waitForRlmQuiescence: true });
			finishChild.resolve();
			const first = await Promise.race([
				gateStarted.promise.then(() => "gate started"),
				completion.then(() => "headless run finished"),
			]);
			expect(first, "the held gate must start before the headless wait returns").toBe("gate started");
			finishGate.resolve();
			await completion;
		} finally {
			finishChild.resolve();
			finishGate.resolve();
			await followUp;
			await completion;
			gate.mockRestore();
		}
	});

	it.each(["headless wait", "interactive goal"] as const)(
		"peterkc/prime-agent#427 treats a retained child's deciding gate correctly during %s",
		async (scenario) => {
			const parent = await createHarness({ persistSession: scenario === "interactive goal" });
			harnesses.push(parent);
			const child = await createHarness({
				rlmDepth: 1,
				autonomous: { enabled: true, gates: { commands: [`"${process.execPath}" -e "process.exit(0)"`] } },
			});
			harnesses.push(child);
			const leaf = await createHarness({ rlmDepth: 2 });
			harnesses.push(leaf);
			expect(parent.session.registerRlmChildSession("worker", child.session)).toBe(true);
			expect(child.session.registerRlmChildSession("leaf", leaf.session)).toBe(true);

			const leafStarted = createDeferred();
			const finishLeaf = createDeferred();
			const gateStarted = createDeferred();
			const finishGate = createDeferred();
			const decide = autonomous.shouldAutonomouslyContinue;
			const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
				gateStarted.resolve();
				await finishGate.promise;
				return decide(...args);
			});
			leaf.setResponses([
				async () => {
					leafStarted.resolve();
					await finishLeaf.promise;
					return fauxAssistantMessage("Finished leaf follow-up.");
				},
			]);
			child.setResponses([fauxAssistantMessage("Waiting for the leaf.")]);
			const leafTurn = leaf.session.promptAndWait("Do a follow-up task.", { source: "extension" });
			let completion: Promise<void> | undefined;
			try {
				await leafStarted.promise;
				await child.session.promptAndWait("Check progress.");
				finishLeaf.resolve();
				await leafTurn;
				await leaf.session.waitForIdle();
				child.session.resumeQueuedWork();
				await gateStarted.promise;
				if (scenario === "interactive goal") {
					const settled = createDeferred();
					parent.setResponses([
						fauxAssistantMessage(
							JSON.stringify({
								criteria: [{ id: "file", kind: "artifact", path: "result" }],
								exclusions: [],
								stopAndAsk: [],
							}),
						),
						fauxAssistantMessage("Start the goal."),
						fauxAssistantMessage("Continued the goal."),
					]);
					await parent.session.promptFromGoalEditor("/goal Make the result", undefined, {
						editor: async () =>
							JSON.stringify({ objective: "Make the result", doneCondition: "result exists", maxTurns: 2 }),
						confirm: async () => true,
						notify: () => {},
						settled: settled.resolve,
					});
					await settled.promise;
					await parent.session.waitForIdle();
					expect(getAssistantTexts(parent)).toContain("Start the goal.");
					expect(getAssistantTexts(parent)).toContain("Continued the goal.");
					return;
				}
				const finished = vi.fn();
				completion = parent.session.waitForRlmQuiescence().then(finished);
				await setImmediate();
				expect(finished, "parent finished while the child gate was still deciding").not.toHaveBeenCalled();
				finishGate.resolve();
				await completion;
			} finally {
				finishLeaf.resolve();
				finishGate.resolve();
				await leafTurn;
				await child.session.waitForRlmQuiescence();
				await completion;
				gate.mockRestore();
			}
		},
	);

	it("peterkc/prime-agent#427 resumes a new hold after an earlier owed gate admitted a turn", async () => {
		const parent = await createHarness({ autonomous: { enabled: true, maxContinuations: 2 } });
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		expect(parent.session.registerRlmChildSession("worker", child.session)).toBe(true);
		const firstChildStarted = createDeferred();
		const secondChildStarted = createDeferred();
		const releaseFirst = createDeferred();
		const releaseSecond = createDeferred();
		child.setResponses([
			async () => {
				firstChildStarted.resolve();
				await releaseFirst.promise;
				return fauxAssistantMessage("First child turn ended without replying.");
			},
			async () => {
				secondChildStarted.resolve();
				await releaseSecond.promise;
				return fauxAssistantMessage("Second child turn ended without replying.");
			},
		]);
		const first = child.session.promptAndWait("First child turn.", { source: "extension" });
		let second: Promise<void> | undefined;
		let completion: ReturnType<typeof waitForHeadlessCompletion> | undefined;
		let restoreGate: (() => void) | undefined;
		const deciding = createDeferred();
		const releaseGate = createDeferred();
		const decide = autonomous.shouldAutonomouslyContinue;
		const drain = parent.session.waitForHeadlessIdle.bind(parent.session);
		const idle = vi.spyOn(parent.session, "waitForHeadlessIdle").mockImplementation(async () => {
			await drain();
			if (second) {
				// Arrange the child settlement after the second hold, but before the barrier's next snapshot.
				releaseSecond.resolve();
				await second;
				await child.session.waitForIdle();
			}
		});
		parent.setResponses([
			fauxAssistantMessage("First hold."),
			async () => {
				second = child.session.promptAndWait("Second child turn.", { source: "extension" });
				await secondChildStarted.promise;
				return fauxAssistantMessage("Second hold.");
			},
			fauxAssistantMessage("Continued after the second hold."),
		]);
		try {
			await firstChildStarted.promise;
			await parent.session.promptAndWait("Start both turns.");
			releaseFirst.resolve();
			await first;
			await child.session.waitForIdle();
			const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
				deciding.resolve();
				await releaseGate.promise;
				return decide(...args);
			});
			restoreGate = () => gate.mockRestore();
			completion = waitForHeadlessCompletion(parent.session, { waitForRlmQuiescence: true });
			await Promise.race([deciding.promise, completion]);
			await setImmediate();
			releaseGate.resolve();
			await completion;
			expect(getAssistantTexts(parent)).toEqual(["First hold.", "Second hold.", "Continued after the second hold."]);
		} finally {
			releaseFirst.resolve();
			releaseSecond.resolve();
			releaseGate.resolve();
			await first;
			await second;
			await completion;
			idle.mockRestore();
			restoreGate?.();
		}
	});

	function startRetainedTurn(child: Harness) {
		const started = createDeferred();
		const release = createDeferred();
		child.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Finished the retained turn without replying.");
			},
		]);
		const turn = child.session.promptAndWait("Do a follow-up task.", { source: "extension" });
		return {
			started: started.promise,
			async finish() {
				release.resolve();
				await turn;
				await child.session.waitForIdle();
			},
		};
	}

	async function nestedHoldFixture(options: { parent?: Harness; leafStaysBusy?: boolean } = {}) {
		const parent = options.parent ?? (await createHarness());
		const child = await createHarness({ rlmDepth: 1, autonomous: { enabled: true, maxContinuations: 1 } });
		const leaf = await createHarness({ rlmDepth: 2 });
		harnesses.push(parent, child, leaf);
		parent.session.registerRlmChildSession("worker", child.session);
		child.session.registerRlmChildSession("leaf", leaf.session);
		const leafTurn = startRetainedTurn(leaf);
		child.setResponses([fauxAssistantMessage("Waiting for the leaf."), fauxAssistantMessage("Continued.")]);
		await leafTurn.started;
		await child.session.promptAndWait("Check progress.");
		if (!options.leafStaysBusy) await leafTurn.finish();
		return { parent, child, leafTurn };
	}

	it("peterkc/prime-agent#473 drains a retained child's owed continuation after its retained child goes idle", async () => {
		const { parent, child } = await nestedHoldFixture();
		expect(getAssistantTexts(child)).toEqual(["Waiting for the leaf."]);
		await waitForHeadlessCompletion(parent.session, { waitForRlmQuiescence: true, oneShot: {} });
		expect(getAssistantTexts(child)).toEqual(["Waiting for the leaf.", "Continued."]);
	});

	it("peterkc/prime-agent#473 tries a nested hold only once in a wait when its decision fails", async () => {
		const { parent, child } = await nestedHoldFixture();
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockRejectedValueOnce(new Error("gate failed"));
		try {
			await waitForHeadlessCompletion(parent.session, { waitForRlmQuiescence: true, oneShot: {} });
			expect(gate).toHaveBeenCalledOnce();
			expect(getAssistantTexts(child)).toEqual(["Waiting for the leaf."]);

			// A later wait may try again.
			await waitForHeadlessCompletion(parent.session, { waitForRlmQuiescence: true, oneShot: {} });
			expect(getAssistantTexts(child)).toEqual(["Waiting for the leaf.", "Continued."]);
		} finally {
			gate.mockRestore();
		}
	});

	it.each(["parent", "child"] as const)(
		"peterkc/prime-agent#473 does not resume a nested hold after the user stopped the %s",
		async (stopped) => {
			const fixture = await nestedHoldFixture();
			fixture[stopped].session.requestAbort({ userStop: true });
			await waitForHeadlessCompletion(fixture.parent.session, { waitForRlmQuiescence: true, oneShot: {} });
			expect(getAssistantTexts(fixture.child)).toEqual(["Waiting for the leaf."]);
		},
	);

	it("peterkc/prime-agent#473 does not resume a hold below a stopped session in the middle", async () => {
		const { parent: middle, child } = await nestedHoldFixture();
		const root = await createHarness();
		harnesses.push(root);
		root.session.registerRlmChildSession("middle", middle.session);
		middle.session.requestAbort({ userStop: true });
		await waitForHeadlessCompletion(root.session, { waitForRlmQuiescence: true, oneShot: {} });
		expect(getAssistantTexts(child)).toEqual(["Waiting for the leaf."]);
	});

	it.each(["reached its limit", "had a failed turn", "finished after its child"] as const)(
		"peterkc/prime-agent#473 does not wait for paused input when a held run %s",
		async (ending) => {
			const parent = await createHarness({
				settings: { retry: { enabled: false } },
				autonomous: {
					enabled: true,
					maxTurns: ending === "reached its limit" ? 2 : 5,
					maxContinuations: 3,
					gates: { commands: [`"${process.execPath}" -e "process.exit(0)"`] },
				},
			});
			const child = await createHarness({ rlmDepth: 1 });
			harnesses.push(parent, child);
			parent.session.registerRlmChildSession("worker", child.session);
			const childTurn = startRetainedTurn(child);
			parent.setResponses([
				fauxAssistantMessage("Waiting for the child."),
				async () => {
					if (ending === "had a failed turn") {
						return fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" });
					}
					if (ending === "finished after its child") await childTurn.finish();
					return fauxAssistantMessage("Last turn.");
				},
			]);
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			await parent.session.promptAndWait("Check again.").catch(() => undefined);
			const pause = parent.session.acquireSessionInputPause();
			try {
				await childTurn.finish();
				await parent.session.waitForRlmQuiescence();
			} finally {
				pause.release();
			}
		},
	);

	it("peterkc/prime-agent#473 collect does not wait for a paused hold below the collected subagent", async () => {
		const middle = await createHarness({ rlmDepth: 1 });
		const root = await createHarness({
			subagentRuntimeHost: {
				createRlmSubagentRuntime: async () => ({ session: middle.session }),
				deleteRlmSubagentRuntime: async () => {},
			},
		});
		harnesses.push(root, middle);
		middle.setResponses([fauxAssistantMessage("Middle result.")]);
		root.setResponses([fauxAssistantMessage("Read the middle result.")]);
		const { rlm_child_id: middleId } = await root.session.runRlmChild("First task.", { name: "middle" });
		await root.session.waitForRlmQuiescence();
		const { child, leafTurn } = await nestedHoldFixture({ parent: middle, leafStaysBusy: true });
		const pause = child.session.acquireSessionInputPause();
		try {
			const collected = root.session.collectRlmChildren([middleId], 60_000);
			await setImmediate();
			await leafTurn.finish();
			expect(await collected).toMatchObject({
				results: [{ status: "done", settled: true, answer_preview: "Middle result." }],
			});
			expect(getAssistantTexts(child)).toEqual(["Waiting for the leaf."]);
		} finally {
			pause.release();
		}
	});

	it.each(["failed", "was cancelled"])(
		"peterkc/prime-agent#703 does not resume a held run after the overflow recovery %s",
		async (outcome) => {
			const parent = await createHarness({
				settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
				autonomous: { enabled: true, maxContinuations: 3 },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", () => (outcome === "was cancelled" ? { cancel: true } : undefined));
					},
				],
			});
			const child = await createHarness({ rlmDepth: 1 });
			harnesses.push(parent, child);
			parent.session.registerRlmChildSession("worker", child.session);
			const childTurn = startRetainedTurn(child);
			const failure = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });
			parent.setResponses([
				fauxAssistantMessage("Waiting for the child."),
				failure("prompt is too long"),
				// The summary request of the recovery, when it is not cancelled before.
				...(outcome === "failed" ? [failure("bad request")] : []),
				fauxAssistantMessage("Continued after the failure."),
			]);
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			await parent.session.promptAndWait("Check again.").catch(() => undefined);
			await parent.session.waitForIdle();
			expect(parent.eventsOfType("compaction_end")).toMatchObject([{ reason: "overflow", willRetry: false }]);

			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await parent.session.waitForRlmQuiescence();
			await parent.session.waitForIdle();

			expect(getUserTexts(parent)).toEqual(["Check progress.", "Check again."]);
		},
	);

	it.each(["recovery", "retry"])(
		"peterkc/prime-agent#767 a headless run uses the gate of a held turn that was dropped after a cancelled %s",
		async (cancelled) => {
			const retried = cancelled === "retry";
			const script =
				"const fs = require('fs'); fs.appendFileSync('gate-runs', 'x'); process.exit(fs.existsSync('fixed') ? 0 : 1)";
			const parent = await createHarness({
				settings: {
					retry: { enabled: retried, maxRetries: 3, baseDelayMs: 60_000 },
					compaction: { enabled: true, keepRecentTokens: 1 },
				},
				autonomous: {
					enabled: true,
					maxContinuations: 4,
					gates: { maxRetries: 2, commands: [`"${process.execPath}" -e "${script}"`] },
				},
				extensionFactories: [(pi) => void pi.on("session_before_compact", () => ({ cancel: true }))],
			});
			const child = await createHarness({ rlmDepth: 1 });
			harnesses.push(parent, child);
			parent.session.registerRlmChildSession("worker", child.session);
			const childTurn = startRetainedTurn(child);
			const errorMessage = retried ? "overloaded_error" : "prompt is too long";
			parent.setResponses([
				fauxAssistantMessage("Waiting for the child."),
				fauxAssistantMessage("", { stopReason: "error", errorMessage }),
				() => {
					writeFileSync(join(parent.tempDir, "fixed"), "");
					return fauxAssistantMessage("Fixed after the gate failure.");
				},
				fauxAssistantMessage("Unwanted turn."),
			]);
			parent.session.subscribe((event) => {
				if (event.type === "auto_retry_start") queueMicrotask(() => parent.session.abortRetry());
			});
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			await parent.session.promptAndWait("Check again.").catch(() => undefined);
			await parent.session.waitForIdle();
			await childTurn.finish();

			expect(parent.eventsOfType(retried ? "auto_retry_end" : "compaction_end")).toMatchObject([
				retried
					? { success: false, finalError: "Retry cancelled" }
					: { reason: "overflow", aborted: true, willRetry: false },
			]);
			const hostContinuation = vi.spyOn(parent.session, "recordHostAutonomousContinuation");
			const status = await waitForHeadlessCompletion(parent.session, { waitForRlmQuiescence: true, oneShot: {} });

			// The first gate fails, the headless run prompts one repair turn, and the second gate passes.
			expect(hostContinuation).toHaveBeenCalledOnce();
			expect(readFileSync(join(parent.tempDir, "gate-runs"), "utf8")).toBe("xx");
			expect(getAssistantTexts(parent)).toEqual(["Waiting for the child.", "Fixed after the gate failure."]);
			expect(status.lastGateFailure).toBeUndefined();
		},
	);

	it("peterkc/prime-agent#703 continues a held run after the overflow recovery succeeded", async () => {
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "compacted",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
				},
			],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
			fauxAssistantMessage("Recovered; still waiting."),
			fauxAssistantMessage("Continued."),
		]);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		await parent.session.promptAndWait("Check again.");
		await parent.session.waitForHeadlessIdle();

		await childTurn.finish();
		await parent.session.waitForRlmQuiescence();

		expect(getAssistantTexts(parent).slice(-2)).toEqual(["Recovered; still waiting.", "Continued."]);
	});

	it("peterkc/prime-agent#703 resumes a hold refused during a recovery although a command is queued", async () => {
		const compacting = createDeferred();
		const finishCompaction = createDeferred();
		const continued = createDeferred();
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation }) => {
						compacting.resolve();
						await finishCompaction.promise;
						return {
							compaction: {
								summary: "compacted",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		let command: Promise<void> | undefined;
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
			() => {
				command = parent.session.prompt("/autonomous status", { streamingBehavior: "followUp" });
				return fauxAssistantMessage("Recovered.");
			},
			() => {
				continued.resolve();
				return fauxAssistantMessage("Continued.");
			},
		]);
		try {
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			const recovering = parent.session.promptAndWait("Check again.");
			await compacting.promise;
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			finishCompaction.resolve();
			await recovering;
			await command;

			await continued.promise;
			await parent.session.waitForIdle();
			expect(getAssistantTexts(parent).slice(-2)).toEqual(["Recovered.", "Continued."]);
		} finally {
			finishCompaction.resolve();
		}
	});

	/** A held turn whose gate waits, while a turn that was admitted before the gate is still running. */
	async function runningGateFixture(
		options: HarnessOptions,
		answers: Parameters<Harness["setResponses"]>[0],
		beforeGate?: (parent: Harness) => void,
	) {
		const parent = await createHarness(options);
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const answering = createDeferred();
		const answer = createDeferred();
		const deciding = createDeferred();
		const returnDecision = createDeferred();
		const decide = autonomous.shouldAutonomouslyContinue;
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
			deciding.resolve();
			await returnDecision.promise;
			return decide(...args);
		});
		const [first, ...later] = answers;
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			async (...args) => {
				answering.resolve();
				await answer.promise;
				return typeof first === "function" ? first(...args) : first!;
			},
			...later,
		]);
		const childTurn = startRetainedTurn(child);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		const turn = parent.session.promptAndWait("Check again.").catch(() => undefined);
		await answering.promise;
		beforeGate?.(parent);
		await childTurn.finish();
		parent.session.resumeQueuedWork();
		await deciding.promise;
		return {
			parent,
			turn,
			answer: answer.resolve,
			async decide() {
				returnDecision.resolve();
				await gate.mock.results[0]!.value.catch(() => undefined);
				await setImmediate();
			},
			cleanup() {
				answer.resolve();
				returnDecision.resolve();
				gate.mockRestore();
			},
		};
	}

	it.each([
		["before", "failed"],
		["after", "failed"],
		["before", "passed"],
	])(
		"peterkc/prime-agent#698 keeps a newer hold when its child finishes %s the old gate has %s",
		async (order, oldGate) => {
			const parent = await createHarness({
				autonomous: {
					enabled: true,
					maxContinuations: 1,
					gates: { maxRetries: 1, commands: [`"${process.execPath}" -e "process.exit(1)"`] },
				},
			});
			const first = await createHarness({ rlmDepth: 1 });
			const second = await createHarness({ rlmDepth: 1 });
			harnesses.push(parent, first, second);
			parent.session.registerRlmChildSession("first", first.session);
			parent.session.registerRlmChildSession("second", second.session);
			const deciding = createDeferred();
			const returnDecision = createDeferred();
			const continued = createDeferred();
			const decide = autonomous.shouldAutonomouslyContinue;
			const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
				deciding.resolve();
				await returnDecision.promise;
				return oldGate === "passed" ? { shouldContinue: false, reason: "not_needed" } : decide(...args);
			});
			parent.setResponses([
				fauxAssistantMessage("Waiting for the first child."),
				fauxAssistantMessage("Waiting for the second child."),
				() => {
					continued.resolve();
					return fauxAssistantMessage("Continued.");
				},
			]);
			try {
				const firstTurn = startRetainedTurn(first);
				await firstTurn.started;
				await parent.session.promptAndWait("Check the first child.");
				await firstTurn.finish();
				parent.session.resumeQueuedWork();
				await deciding.promise;
				const secondTurn = startRetainedTurn(second);
				await secondTurn.started;
				await parent.session.promptAndWait("Check the second child.");

				if (order === "before") await secondTurn.finish();
				returnDecision.resolve();
				await gate.mock.results[0]!.value;
				await setImmediate();
				if (order === "after") {
					expect(getUserTexts(parent)).toEqual(["Check the first child.", "Check the second child."]);
					await secondTurn.finish();
					parent.session.resumeQueuedWork();
				}

				await continued.promise;
				await parent.session.waitForIdle();
				expect(getAssistantTexts(parent)).toEqual([
					"Waiting for the first child.",
					"Waiting for the second child.",
					"Continued.",
				]);
			} finally {
				returnDecision.resolve();
				gate.mockRestore();
			}
		},
	);

	it("peterkc/prime-agent#698 a newer hold runs its own gate after an outdated one failed in a Git workspace", async () => {
		const gateRunning = createDeferred();
		const oldGateEnded = createDeferred();
		const sockets: Socket[] = [];
		const server = createServer((socket) => {
			sockets.push(socket);
			socket.on("error", () => {});
			socket.once("close", () => oldGateEnded.resolve());
			gateRunning.resolve();
		});
		try {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const { port } = server.address() as AddressInfo;
			// The old gate connects, waits until the socket ends and then fails.
			const script =
				`if(require('fs').existsSync('fixed')){require('fs').writeFileSync('passed','');process.exit(0)}` +
				`require('net').connect(${port},'127.0.0.1').on('end',()=>process.exit(1)).resume()`;
			const parent = await createHarness({
				autonomous: {
					enabled: true,
					maxContinuations: 2,
					gates: { maxRetries: 1, commands: [`"${process.execPath}" -e "${script}"`] },
				},
			});
			harnesses.push(parent);
			const first = await createHarness({ rlmDepth: 1 });
			harnesses.push(first);
			const second = await createHarness({ rlmDepth: 1 });
			harnesses.push(second);
			initGitRepo(parent.tempDir, { commitFile: "src.rs" });
			parent.session.registerRlmChildSession("first", first.session);
			parent.session.registerRlmChildSession("second", second.session);
			parent.setResponses([
				fauxAssistantMessage("Waiting for the first child."),
				fauxAssistantMessage("Waiting for the second child."),
				fauxAssistantMessage("Unwanted turn."),
			]);
			const firstTurn = startRetainedTurn(first);
			await firstTurn.started;
			await parent.session.promptAndWait("Check the first child.");
			await firstTurn.finish();
			parent.session.resumeQueuedWork();
			await gateRunning.promise;
			const secondTurn = startRetainedTurn(second);
			await secondTurn.started;
			await parent.session.promptAndWait("Check the second child.");
			writeFileSync(join(parent.tempDir, "fixed"), "yes");
			await secondTurn.finish();
			for (const socket of sockets) socket.end();
			await oldGateEnded.promise;
			parent.session.resumeQueuedWork();
			await parent.session.waitForRlmQuiescence();

			expect(parent.session.getAutonomousStatus()).toMatchObject({
				continuationsUsed: 0,
				lastGateFailure: undefined,
			});
			expect(sockets).toHaveLength(1);
			// The newer gate leaves this file.
			expect(existsSync(join(parent.tempDir, "passed"))).toBe(true);
			expect(getAssistantTexts(parent)).toEqual(["Waiting for the first child.", "Waiting for the second child."]);
		} finally {
			for (const socket of sockets) socket.destroy();
			server.close();
		}
	});

	it.each([
		["status", "keeps the failure of the running gate", ["status"], [1], "exited 7"],
		["on", "leaves the running gate as the only one", ["on"], [1], "exited 7"],
		["off, then on", "saves no result of the running gate", ["off", "on"], [], undefined],
	])("peterkc/prime-agent#698 /autonomous %s %s", async (_name, _effect, commands, attempts, failure) => {
		const failing = `"${process.execPath}" -e "process.exit(7)"`;
		const parent = await createHarness({
			autonomous: { enabled: true, maxContinuations: 1, gates: { maxRetries: 1, commands: [failing] } },
		});
		harnesses.push(parent);
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(child);
		parent.session.registerRlmChildSession("child", child.session);
		const deciding = createDeferred();
		const returnDecision = createDeferred();
		const decide = autonomous.shouldAutonomouslyContinue;
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
			deciding.resolve();
			await returnDecision.promise;
			return decide(...args);
		});
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("Continued."),
			fauxAssistantMessage("Unwanted turn."),
		]);
		try {
			const childTurn = startRetainedTurn(child);
			await childTurn.started;
			await parent.session.promptAndWait("Check the child.");
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await deciding.promise;
			for (const command of commands) await parent.session.prompt(`/autonomous ${command}`);
			returnDecision.resolve();
			await gate.mock.results[0]!.value;
			await parent.session.waitForRlmQuiescence();
			await parent.session.waitForIdle();
			expect(getAssistantTexts(parent)).toEqual(["Waiting for the child."]);
			const status = parent.session.getAutonomousStatus();
			expect(status.enabled).toBe(true);
			expect(Object.values(status.gateAttempts)).toEqual(attempts);
			expect(status.lastGateFailure?.exitText).toBe(failure);
		} finally {
			returnDecision.resolve();
			gate.mockRestore();
		}
	});

	/** The first turn uses up one continuation. The second one is held, and the caller decides how its gate ends. */
	async function heldSecondTurnFixture(
		commands: string[],
		rest: Parameters<Harness["setResponses"]>[0],
		{ maxContinuations = 2, maxRetries = 1 } = {},
	) {
		const parent = await createHarness({
			autonomous: { enabled: true, maxContinuations, gates: { maxRetries, commands } },
		});
		harnesses.push(parent);
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(child);
		parent.session.registerRlmChildSession("child", child.session);
		const childBusy = createDeferred<ReturnType<typeof startRetainedTurn>>();
		parent.setResponses([
			fauxAssistantMessage("First try."),
			async () => {
				const turn = startRetainedTurn(child);
				await turn.started;
				childBusy.resolve(turn);
				return fauxAssistantMessage("Waiting for the child.");
			},
			...rest,
		]);
		await parent.session.promptAndWait("Check the child.");
		const childTurn = await childBusy.promise;
		expect(parent.session.getAutonomousStatus().continuationsUsed).toBe(1);
		return { parent, childTurn };
	}

	it("peterkc/prime-agent#698 a queued /autonomous on that runs during the gate resets its retry count", async () => {
		const answering = createDeferred();
		const answer = createDeferred();
		const deciding = createDeferred();
		const returnDecision = createDeferred();
		const decide = autonomous.shouldAutonomouslyContinue;
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
			deciding.resolve();
			await returnDecision.promise;
			return decide(...args);
		});
		try {
			const { parent, childTurn } = await heldSecondTurnFixture(
				[`"${process.execPath}" -e "process.exit(1)"`],
				[
					async () => {
						answering.resolve();
						await answer.promise;
						return fauxAssistantMessage("Answered.");
					},
					fauxAssistantMessage("Continued."),
					fauxAssistantMessage("Unwanted turn."),
				],
			);
			const later = parent.session.promptAndWait("Answer this.");
			await answering.promise;
			// Queued before the gate starts, so the gate sees no new input.
			const reset = parent.session.prompt("/autonomous on", { streamingBehavior: "followUp" });
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await deciding.promise;
			answer.resolve();
			await Promise.all([later, reset]);
			await parent.session.waitForIdle();
			expect(Object.keys(parent.session.getAutonomousStatus().gateAttempts)).toEqual([]);

			returnDecision.resolve();
			await gate.mock.results[0]!.value;
			await parent.session.waitForRlmQuiescence();
			await parent.session.waitForIdle();
			// One failure after the reset leaves one retry.
			expect(getAssistantTexts(parent)).toEqual(["First try.", "Waiting for the child.", "Answered.", "Continued."]);
		} finally {
			answer.resolve();
			returnDecision.resolve();
			gate.mockRestore();
		}
	});

	it("peterkc/prime-agent#698 a held gate counts on top of a failure that a headless recovery recorded meanwhile", async () => {
		const deciding = createDeferred();
		const returnDecision = createDeferred();
		const decide = autonomous.shouldAutonomouslyContinue;
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
			deciding.resolve();
			await returnDecision.promise;
			return decide(...args);
		});
		try {
			const { parent, childTurn } = await heldSecondTurnFixture(
				[`"${process.execPath}" -e "process.exit(1)"`],
				[
					fauxAssistantMessage("Recovered."),
					fauxAssistantMessage("Unwanted turn."),
					fauxAssistantMessage("Unwanted turn."),
				],
				{ maxContinuations: 4, maxRetries: 2 },
			);
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await deciding.promise;
			const refresh = parent.session.refreshAutonomousGates.bind(parent.session);
			vi.spyOn(parent.session, "refreshAutonomousGates").mockImplementationOnce(async () => {
				await refresh();
				returnDecision.resolve();
				await gate.mock.results[0]!.value;
				await setImmediate();
			});
			const status = await waitForHeadlessCompletion(parent.session);
			// Failures: the first try, the recovery and the held gate. Two retries allow no further turn.
			expect(Object.values(status.gateAttempts)).toEqual([3]);
			expect(getAssistantTexts(parent)).toEqual(["First try.", "Waiting for the child.", "Recovered."]);
			expect(status.continuationsUsed).toBe(2);
		} finally {
			returnDecision.resolve();
			gate.mockRestore();
		}
	});

	it.each(["decides to continue", "is aborted"])(
		"peterkc/prime-agent#698 an old gate that %s changes nothing after a later turn cleared its hold",
		async (oldGate) => {
			const parent = await createHarness({ autonomous: { enabled: true, maxContinuations: 1 } });
			const child = await createHarness({ rlmDepth: 1 });
			harnesses.push(parent, child);
			parent.session.registerRlmChildSession("child", child.session);
			const answering = createDeferred();
			const answer = createDeferred();
			const deciding = createDeferred();
			const returnDecision = createDeferred();
			const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async () => {
				deciding.resolve();
				await returnDecision.promise;
				if (oldGate === "is aborted") return Promise.reject(new DOMException("Aborted", "AbortError"));
				return { shouldContinue: true, reason: "missing_terminal_evidence" };
			});
			parent.setResponses([
				fauxAssistantMessage("Waiting for the child."),
				async () => {
					answering.resolve();
					await answer.promise;
					return fauxAssistantMessage("Nothing left to wait for.");
				},
				fauxAssistantMessage("Continued once."),
				fauxAssistantMessage("Unwanted turn."),
			]);
			try {
				const childTurn = startRetainedTurn(child);
				await childTurn.started;
				await parent.session.promptAndWait("Check the child.");
				// This turn is admitted before the gate starts, so the gate sees no new input.
				const later = parent.session.promptAndWait("Continue without the child.");
				await answering.promise;
				await childTurn.finish();
				parent.session.resumeQueuedWork();
				await deciding.promise;
				answer.resolve();
				await later;
				returnDecision.resolve();
				await Promise.allSettled([gate.mock.results[0]!.value]);
				await setImmediate();
				await parent.session.waitForIdle();

				expect(getAssistantTexts(parent)).toEqual([
					"Waiting for the child.",
					"Nothing left to wait for.",
					"Continued once.",
				]);
				expect(parent.session.getAutonomousStatus().continuationsUsed).toBe(1);
			} finally {
				answer.resolve();
				returnDecision.resolve();
				gate.mockRestore();
			}
		},
	);

	it("peterkc/prime-agent#698 a goal hold does not replace the hold of a running gate", async () => {
		const parent = await createHarness({
			persistSession: true,
			autonomous: { enabled: true, maxContinuations: 3 },
		});
		const first = await createHarness({ rlmDepth: 1 });
		const second = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, first, second);
		parent.session.registerRlmChildSession("first", first.session);
		parent.session.registerRlmChildSession("second", second.session);
		const deciding = createDeferred();
		const passGate = createDeferred();
		const goalSettled = createDeferred();
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async () => {
			deciding.resolve();
			await passGate.promise;
			return { shouldContinue: false, reason: "not_needed" };
		});
		const contract = { criteria: [{ id: "file", kind: "artifact", path: "result" }], exclusions: [], stopAndAsk: [] };
		parent.setResponses([
			fauxAssistantMessage("Waiting for the first child."),
			fauxAssistantMessage(JSON.stringify(contract)),
			() => {
				parent.session.setMeshFollowUpPending(true);
				return fauxAssistantMessage("Started the goal.");
			},
			fauxAssistantMessage("Unwanted turn."),
		]);
		try {
			const firstTurn = startRetainedTurn(first);
			await firstTurn.started;
			await parent.session.promptAndWait("Check the first child.");
			await firstTurn.finish();
			parent.session.resumeQueuedWork();
			await deciding.promise;

			// The goal waits for a message, then for the second child, and is paused.
			const secondTurn = startRetainedTurn(second);
			await secondTurn.started;
			await parent.session.promptFromGoalEditor("/goal Make the result", undefined, {
				editor: async () =>
					JSON.stringify({ objective: "Make the result", doneCondition: "result exists", maxTurns: 3 }),
				confirm: async () => true,
				notify: () => {},
				settled: goalSettled.resolve,
			});
			await goalSettled.promise;
			await parent.session.waitForIdle();
			parent.session.setMeshFollowUpPending(false);
			await parent.session.waitForIdle();
			await setImmediate();
			await parent.session.promptFromGoalEditor("/goal pause");
			await secondTurn.finish();

			passGate.resolve();
			await gate.mock.results[0]!.value;
			await setImmediate();
			await parent.session.waitForRlmQuiescence();
			await parent.session.waitForIdle();
			expect(gate).toHaveBeenCalledTimes(1);
			expect(getAssistantTexts(parent)).toEqual(["Waiting for the first child.", "Started the goal."]);
		} finally {
			passGate.resolve();
			gate.mockRestore();
		}
	});

	it("peterkc/prime-agent#698 does not run an old decision while the child of a newer hold works", async () => {
		const parent = await createHarness({
			autonomous: {
				enabled: true,
				maxContinuations: 1,
				gates: {
					maxRetries: 1,
					commands: [
						`"${process.execPath}" -e "require('fs').writeFileSync('started','')"`,
						`"${process.execPath}" -e "process.exit(1)"`,
					],
				},
			},
		});
		const first = await createHarness({ rlmDepth: 1 });
		const second = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, first, second);
		parent.session.registerRlmChildSession("first", first.session);
		parent.session.registerRlmChildSession("second", second.session);
		const answering = createDeferred();
		const answer = createDeferred();
		const deciding = createDeferred();
		const returnDecision = createDeferred();
		const continued = createDeferred();
		const decide = autonomous.shouldAutonomouslyContinue;
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
			deciding.resolve();
			await returnDecision.promise;
			return decide(...args);
		});
		parent.setResponses([
			fauxAssistantMessage("Waiting for the first child."),
			async () => {
				answering.resolve();
				await answer.promise;
				return fauxAssistantMessage("Waiting for the second child.");
			},
			() => {
				continued.resolve();
				return fauxAssistantMessage("Continued.");
			},
		]);
		const firstTurn = startRetainedTurn(first);
		let secondTurn: ReturnType<typeof startRetainedTurn> | undefined;
		try {
			await firstTurn.started;
			await parent.session.promptAndWait("Check the first child.");
			// This turn is admitted before the gate starts, so the gate sees no new input.
			const secondPrompt = parent.session.promptAndWait("Check the second child.");
			await answering.promise;
			await firstTurn.finish();
			parent.session.resumeQueuedWork();
			await deciding.promise;
			secondTurn = startRetainedTurn(second);
			await secondTurn.started;
			answer.resolve();
			await secondPrompt;
			returnDecision.resolve();
			await gate.mock.results[0]!.value;
			await setImmediate();
			await parent.session.waitForIdle();
			expect(getUserTexts(parent)).toEqual(["Check the first child.", "Check the second child."]);
			// The outdated gate starts no command and counts nothing.
			expect(existsSync(join(parent.tempDir, "started"))).toBe(false);
			expect(parent.session.getAutonomousStatus().lastGateFailure).toBeUndefined();
			expect(Object.keys(parent.session.getAutonomousStatus().gateAttempts)).toEqual([]);

			await secondTurn.finish();
			parent.session.resumeQueuedWork();
			await continued.promise;
			await parent.session.waitForIdle();
			expect(getAssistantTexts(parent).at(-1)).toBe("Continued.");
		} finally {
			answer.resolve();
			returnDecision.resolve();
			gate.mockRestore();
			await firstTurn.finish();
			await secondTurn?.finish();
		}
	});

	it.each([
		["overflows and its recovery is cancelled", "prompt is too long"],
		["fails", "bad request"],
	])("peterkc/prime-agent#703 drops a decision when a running turn %s", async (_ending, errorMessage) => {
		const f = await runningGateFixture(
			{
				settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
				autonomous: { enabled: true, maxContinuations: 3 },
				extensionFactories: [(pi) => void pi.on("session_before_compact", () => ({ cancel: true }))],
			},
			[fauxAssistantMessage("", { stopReason: "error", errorMessage }), fauxAssistantMessage("Continued.")],
		);
		try {
			f.answer();
			await f.turn;
			await f.parent.session.waitForIdle();
			await f.decide();
			await f.parent.session.waitForRlmQuiescence();
			await f.parent.session.waitForIdle();
			expect(getUserTexts(f.parent)).toEqual(["Check progress.", "Check again."]);
		} finally {
			f.cleanup();
		}
	});

	it("peterkc/prime-agent#703 drops a decision while the end of an overflowed turn is still handled", async () => {
		const ending = createDeferred();
		const finishEnd = createDeferred();
		const f = await runningGateFixture(
			{
				settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
				autonomous: { enabled: true, maxContinuations: 3 },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", () => ({ cancel: true }));
						pi.on("agent_end", async ({ messages }) => {
							if (!messages.some((message) => message.role === "assistant" && message.stopReason === "error"))
								return;
							ending.resolve();
							await finishEnd.promise;
						});
					},
				],
			},
			[
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
				fauxAssistantMessage("Continued."),
			],
		);
		try {
			f.answer();
			await ending.promise;
			await f.decide();
			finishEnd.resolve();
			await f.turn;
			await f.parent.session.waitForRlmQuiescence();
			await f.parent.session.waitForIdle();
			expect(getUserTexts(f.parent)).toEqual(["Check progress.", "Check again."]);
		} finally {
			finishEnd.resolve();
			f.cleanup();
		}
	});

	it("peterkc/prime-agent#703 drops a decision before the failure after a tool call is published", async () => {
		const publishing = createDeferred();
		const publish = createDeferred();
		const f = await runningGateFixture(
			{
				settings: { retry: { enabled: false } },
				autonomous: { enabled: true, maxContinuations: 3 },
				extensionFactories: [
					(pi) => {
						pi.on("message_end", async ({ message }) => {
							if (message.role !== "assistant" || message.stopReason !== "error") return;
							publishing.resolve();
							await publish.promise;
						});
					},
				],
			},
			[
				fauxAssistantMessage(fauxToolCall("missing_tool", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" }),
				fauxAssistantMessage("Continued."),
			],
		);
		try {
			f.answer();
			await publishing.promise;
			await f.decide();
			publish.resolve();
			await f.turn;
			await f.parent.session.waitForRlmQuiescence();
			await f.parent.session.waitForIdle();
			expect(getUserTexts(f.parent)).toEqual(["Check progress.", "Check again."]);
		} finally {
			publish.resolve();
			f.cleanup();
		}
	});

	it("peterkc/prime-agent#703 resumes the hold of a dropped decision after the recovery succeeded", async () => {
		const compacting = createDeferred();
		const finishCompaction = createDeferred();
		const continued = createDeferred();
		let session: Harness["session"] | undefined;
		const f = await runningGateFixture(
			{
				settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
				autonomous: { enabled: true, maxContinuations: 1 },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async ({ preparation }) => {
							compacting.resolve();
							await finishCompaction.promise;
							return {
								compaction: {
									summary: "compacted",
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
								},
							};
						});
					},
				],
			},
			[
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
				() => {
					// A queued command makes the turn skip its own decision about the hold.
					void session!.prompt("/autonomous status", { streamingBehavior: "followUp" });
					return fauxAssistantMessage("Recovered.");
				},
				() => {
					continued.resolve();
					return fauxAssistantMessage("Continued.");
				},
			],
		);
		session = f.parent.session;
		try {
			f.answer();
			await compacting.promise;
			await f.decide();
			finishCompaction.resolve();
			await continued.promise;
			await f.parent.session.waitForIdle();
			expect(getAssistantTexts(f.parent).slice(-2)).toEqual(["Recovered.", "Continued."]);
		} finally {
			finishCompaction.resolve();
			f.cleanup();
		}
	});

	it("peterkc/prime-agent#751 navigation does not start the held turn after a retry that never ran", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const parent = await createHarness({
			settings: { retry: { enabled: false, maxRetries: 3, baseDelayMs: 1000 } },
			autonomous: { enabled: true, maxContinuations: 1, subagentKeepAliveMs: 60_000_000 },
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("Unwanted."),
		]);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		const reply = parent.sessionManager.getLeafId()!;
		await parent.session.promptAndWait("First check failed.").catch(() => undefined);
		parent.settingsManager.setRetryEnabled(true);
		const retrying = createDeferred<number>();
		parent.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retrying.resolve(event.delayMs);
		});
		const turn = parent.session.promptAndWait("Check again.").catch(() => undefined);
		const delayMs = await retrying.promise;
		await childTurn.finish();
		parent.session.resumeQueuedWork();
		for (let tick = 0; tick < 20; tick++) await setImmediate();
		// The delay is over, but the retry has not started.
		vi.advanceTimersByTime(delayMs);
		for (let tick = 0; tick < 20; tick++) await setImmediate();
		parent.session.abortRetry();
		vi.advanceTimersByTime(1);
		await turn;
		await parent.session.navigateTree(reply);
		parent.session.resumeQueuedWork();
		await parent.session.waitForRlmQuiescence();
		await parent.session.waitForIdle();
		expect(parent.getPendingResponseCount()).toBe(1);
	});

	it("peterkc/prime-agent#703 keeps a hold while a second overflow that recovers is published", async () => {
		const publishing = createDeferred();
		const publish = createDeferred();
		let errors = 0;
		const root = await createHarness();
		const child = await createHarness({
			rlmDepth: 1,
			settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "compacted",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
					pi.on("message_end", async ({ message }) => {
						if (message.role !== "assistant" || message.stopReason !== "error" || ++errors !== 2) return;
						publishing.resolve();
						await publish.promise;
					});
				},
			],
		});
		const leaf = await createHarness({ rlmDepth: 2 });
		harnesses.push(root, child, leaf);
		root.session.registerRlmChildSession("worker", child.session);
		child.session.registerRlmChildSession("leaf", leaf.session);
		const leafTurn = startRetainedTurn(leaf);
		child.setResponses([
			fauxAssistantMessage("Waiting for the leaf."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
			fauxAssistantMessage(fauxToolCall("missing_tool", {}), { stopReason: "toolUse" }),
			() =>
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "prompt is too long",
					timestamp: Date.now() + 1,
				}),
			() => {
				void child.session.prompt("/autonomous status", { streamingBehavior: "followUp" });
				return fauxAssistantMessage("Recovered a second time.");
			},
			fauxAssistantMessage("Continued."),
		]);
		let recovering: Promise<unknown> | undefined;
		try {
			await leafTurn.started;
			await child.session.promptAndWait("Check progress.");
			recovering = child.session.promptAndWait("Check again.");
			await publishing.promise;
			await child.session.agent.waitForIdle();
			await recovering;
			await leafTurn.finish();
			child.session.resumeQueuedWork();
			await setImmediate();
			publish.resolve();
			await child.session.waitForHeadlessIdle();
			await child.session.waitForRlmQuiescence();
			expect(getAssistantTexts(child)).toContain("Recovered a second time.");
			expect(getAssistantTexts(child)).toContain("Continued.");
		} finally {
			publish.resolve();
			await recovering;
		}
	});

	it("peterkc/prime-agent#703 runs a held turn after a queued prompt succeeds", async () => {
		const f = await runningGateFixture(
			{ settings: { retry: { enabled: false } }, autonomous: { enabled: true, maxContinuations: 1 } },
			[
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" }),
				fauxAssistantMessage("Human recovery succeeded."),
				fauxAssistantMessage("Held work continued."),
			],
			(parent) =>
				void parent.session.prompt("Human recovery.", {
					streamingBehavior: "followUp",
					suppressAutonomousContinuation: true,
				}),
		);
		try {
			await f.decide();
			expect(f.parent.session.getSessionActionRecoverySnapshot().actions).toHaveLength(2);
			f.answer();
			await f.turn;
			await f.parent.session.waitForRlmQuiescence();
			expect(getAssistantTexts(f.parent).at(-1)).toBe("Held work continued.");
		} finally {
			f.cleanup();
		}
	});

	it("peterkc/prime-agent#703 keeps a held turn that the user edited in the queue", async () => {
		const f = await runningGateFixture(
			{ settings: { retry: { enabled: false } }, autonomous: { enabled: true, maxContinuations: 1 } },
			[
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" }),
				fauxAssistantMessage("My manually edited prompt ran."),
			],
		);
		try {
			await f.decide();
			const session = f.parent.session;
			const [previous] = session.getSessionActionSnapshot().followUps;
			expect(
				session.mutateQueuedMessage("followUp", 0, previous!, {
					type: "replace",
					lane: "followUp",
					text: "My explicit request.",
				}),
			).toBe("applied");
			f.answer();
			await f.turn;
			await session.waitForRlmQuiescence();
			expect(getUserTexts(f.parent)).toContain("My explicit request.");
		} finally {
			f.cleanup();
		}
	});

	it("peterkc/prime-agent#757 a dropped held turn leaves a new budget alone", async () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
		let reset: Promise<unknown> | undefined;
		let queued: Promise<unknown> | undefined;
		try {
			const f = await runningGateFixture(
				{ settings: { retry: { enabled: false } }, autonomous: { enabled: true, maxContinuations: 1 } },
				[
					fauxAssistantMessage("OK."),
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" }),
					fauxAssistantMessage("Unwanted."),
				],
				(parent) => {
					reset = parent.session.prompt("/autonomous on", { streamingBehavior: "followUp" });
					queued = parent.session.prompt("Check later.", { streamingBehavior: "followUp" });
				},
			);
			try {
				await f.decide();
				expect(f.parent.session.getAutonomousStatus().continuationsUsed).toBe(1);
				f.answer();
				await f.turn;
				await reset;
				await queued;
				await f.parent.session.waitForRlmQuiescence();
				expect(f.parent.session.getAutonomousStatus().continuationsUsed).toBe(0);
			} finally {
				f.cleanup();
			}
		} finally {
			clock.mockRestore();
		}
	});

	it.each([
		["ordinary failure", "bad request"],
		["overflow", "prompt is too long"],
	])(
		"peterkc/prime-agent#757 a newer %s during a scheduled recovery stops the held turn",
		async (_failure, errorMessage) => {
			const f = await runningGateFixture(
				{
					settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
					autonomous: { enabled: true, maxContinuations: 1 },
					extensionFactories: [
						(pi) =>
							void pi.on("session_before_compact", ({ preparation }) => ({
								compaction: {
									summary: "compacted",
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
								},
							})),
					],
				},
				[
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
					fauxAssistantMessage("", { stopReason: "error", errorMessage }),
					fauxAssistantMessage("Unwanted held turn after two failures."),
				],
				(parent) =>
					void parent.session.prompt("Try a different prompt.", {
						streamingBehavior: "followUp",
						suppressAutonomousContinuation: true,
					}),
			);
			try {
				await f.decide();
				expect(f.parent.session.getSessionActionRecoverySnapshot().actions).toHaveLength(2);
				f.answer();
				await f.turn;
				await f.parent.session.waitForIdle();
				expect(getAssistantTexts(f.parent)).not.toContain("Unwanted held turn after two failures.");
			} finally {
				f.cleanup();
			}
		},
	);

	it("peterkc/prime-agent#703 checking a held turn keeps the order of the session branch", async () => {
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
			autonomous: { enabled: true, maxContinuations: 1 },
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		const answering = createDeferred();
		const answer = createDeferred();
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			async () => {
				answering.resolve();
				await answer.promise;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" });
			},
			fauxAssistantMessage("Continuation."),
		]);
		let turn: Promise<unknown> | undefined;
		try {
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			turn = parent.session.promptAndWait("Check again.").catch(() => undefined);
			await answering.promise;
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await Reflect.get(parent.session, "_autonomousContinuationResumeTask");
			expect(parent.session.getSessionActionRecoverySnapshot().actions).toHaveLength(1);
			answer.resolve();
			await turn;
			await parent.session.waitForIdle();
			const branch = parent.sessionManager.getBranch();
			expect(branch[0]?.parentId).toBeNull();
			expect(branch.at(-1)?.id).toBe(parent.sessionManager.getLeafId());
			expect(branch.slice(1).map((entry) => entry.parentId)).toEqual(branch.slice(0, -1).map((entry) => entry.id));
		} finally {
			answer.resolve();
			await childTurn.finish();
			await turn;
		}
	});

	it("peterkc/prime-agent#757 a threshold compaction after an ordinary failure does not start the held turn", async () => {
		const parent = await createHarness({
			settings: {
				retry: { enabled: false },
				compaction: { enabled: false, reserveTokens: 8_000, keepRecentTokens: 1 },
			},
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [
				(pi) =>
					void pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "Threshold summary (not a recovery).",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					})),
			],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		const answering = createDeferred();
		const answer = createDeferred();
		parent.setResponses([
			(() => {
				const message = fauxAssistantMessage("Waiting for the child.");
				return { ...message, usage: { ...message.usage, input: 3_000, totalTokens: 3_000 } };
			})(),
			async () => {
				answering.resolve();
				await answer.promise;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" });
			},
			fauxAssistantMessage("Continuation."),
		]);
		let turn: Promise<unknown> | undefined;
		try {
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			turn = parent.session.promptAndWait("Check again.").catch(() => undefined);
			await answering.promise;
			parent.settingsManager.setCompactionEnabled(true);
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await Reflect.get(parent.session, "_autonomousContinuationResumeTask");
			expect(parent.session.getSessionActionRecoverySnapshot().actions).toHaveLength(1);
			answer.resolve();
			await turn;
			await parent.session.waitForIdle();
			expect(parent.eventsOfType("compaction_end")).toMatchObject([
				{ reason: "threshold", willRetry: false, result: { summary: "Threshold summary (not a recovery)." } },
			]);
			expect(getAssistantTexts(parent)).not.toContain("Continuation.");
		} finally {
			answer.resolve();
			await childTurn.finish();
			await turn;
		}
	});

	it("peterkc/prime-agent#757 a scheduled overflow retry does not excuse a later failure before a threshold compaction", async () => {
		const parent = await createHarness({
			settings: {
				retry: { enabled: false },
				compaction: { enabled: false, reserveTokens: 8_000, keepRecentTokens: 1 },
			},
			models: [{ id: "faux-1", contextWindow: 10_000 }],
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [
				(pi) =>
					void pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: `Test summary: ${preparation.firstKeptEntryId}`,
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					})),
			],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		const answering = createDeferred();
		const answer = createDeferred();
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			async () => {
				answering.resolve();
				await answer.promise;
				parent.settingsManager.setCompactionEnabled(true);
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
			},
			() => {
				parent.settingsManager.setCompactionEnabled(false);
				const message = fauxAssistantMessage("User check completed.", { timestamp: Date.now() + 100 });
				return { ...message, usage: { ...message.usage, input: 3_000, totalTokens: 3_000 } };
			},
			() => {
				parent.settingsManager.setCompactionEnabled(true);
				return fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "bad request",
					timestamp: Date.now() + 100,
				});
			},
			fauxAssistantMessage("Another response."),
		]);
		let turn: Promise<unknown> | undefined;
		try {
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			turn = parent.session.promptAndWait("Overflowing prompt.").catch(() => undefined);
			await answering.promise;
			await parent.session.prompt("First queued prompt.", {
				streamingBehavior: "followUp",
				suppressAutonomousContinuation: true,
			});
			await parent.session.prompt("Second queued prompt.", {
				streamingBehavior: "followUp",
				suppressAutonomousContinuation: true,
			});
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await Reflect.get(parent.session, "_autonomousContinuationResumeTask");
			expect(parent.session.getSessionActionRecoverySnapshot().actions).toHaveLength(3);
			answer.resolve();
			await turn;
			await parent.session.waitForHeadlessIdle().catch(() => undefined);
			expect(parent.eventsOfType("compaction_end").slice(0, 2)).toMatchObject([
				{ reason: "overflow", willRetry: true, result: { summary: expect.any(String) } },
				{ reason: "threshold", willRetry: false, result: { summary: expect.any(String) } },
			]);
			const userTexts = parent.sessionManager
				.getEntries()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user" ? [getMessageText(entry.message)] : [],
				);
			expect(userTexts).toEqual([
				"Check progress.",
				"Overflowing prompt.",
				"First queued prompt.",
				"Second queued prompt.",
			]);
		} finally {
			answer.resolve();
			await childTurn.finish();
			await turn;
		}
	});

	it("peterkc/prime-agent#703 a manual compaction after a cancelled recovery does not start the held turn", async () => {
		let cancel = true;
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [
				(pi) =>
					void pi.on("session_before_compact", ({ preparation }) =>
						cancel
							? { cancel: true }
							: {
									compaction: {
										summary: "manual",
										firstKeptEntryId: preparation.firstKeptEntryId,
										tokensBefore: preparation.tokensBefore,
									},
								},
					),
			],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
			fauxAssistantMessage("Unwanted."),
		]);
		try {
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			await parent.session.promptAndWait("Check again.").catch(() => undefined);
			await parent.session.waitForIdle();
			cancel = false;
			await parent.session.compact();
			expect(parent.sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(true);
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await parent.session.waitForRlmQuiescence();
			await parent.session.waitForIdle();
			expect(getAssistantTexts(parent)).not.toContain("Unwanted.");
		} finally {
			await childTurn.finish();
		}
	});

	it("peterkc/prime-agent#757 an aborted running turn stops a queued held turn", async () => {
		const f = await runningGateFixture(
			{ settings: { retry: { enabled: false } }, autonomous: { enabled: true, maxContinuations: 1 } },
			[fauxAssistantMessage("", { stopReason: "aborted" }), fauxAssistantMessage("Unwanted.")],
		);
		try {
			await f.decide();
			expect(f.parent.session.getSessionActionRecoverySnapshot().actions).toHaveLength(1);
			f.answer();
			await f.turn;
			await f.parent.session.waitForIdle();
			expect(getAssistantTexts(f.parent)).not.toContain("Unwanted.");
		} finally {
			f.cleanup();
		}
	});

	it("peterkc/prime-agent#703 a newer run does not revive a hold that an older failure ended", async () => {
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
			autonomous: { enabled: true, maxContinuations: 1 },
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		const answering = createDeferred();
		const answer = createDeferred();
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" }),
			async () => {
				answering.resolve();
				await answer.promise;
				return fauxAssistantMessage("Newer turn succeeded.");
			},
			fauxAssistantMessage("Follow-up answered."),
			fauxAssistantMessage("Unwanted held turn."),
		]);
		let turn: Promise<unknown> | undefined;
		try {
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			await parent.session.promptAndWait("Failing prompt.").catch(() => undefined);
			await parent.session.waitForIdle();
			turn = parent.session
				.promptAndWait("Newer prompt.", { suppressAutonomousContinuation: true })
				.catch(() => undefined);
			await answering.promise;
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await setImmediate();
			await parent.session.prompt("User follow-up.", {
				streamingBehavior: "followUp",
				suppressAutonomousContinuation: true,
			});
			answer.resolve();
			await turn;
			await parent.session.waitForRlmQuiescence();
			await parent.session.waitForIdle();
			expect(getAssistantTexts(parent)).toContain("Follow-up answered.");
			expect(getAssistantTexts(parent)).not.toContain("Unwanted held turn.");
		} finally {
			answer.resolve();
			await childTurn.finish();
			await turn;
		}
	});

	// The child settles while either a later run or an overflow publication is in flight.
	// The spy only signals that the real resume has started.
	it.each([
		"newer model request",
		"newer agent_start",
		"raw overflow message_end",
		"extension overflow message_end",
	] as const)("peterkc/prime-agent#703 a user follow-up supersedes the old hold during %s", async (phase) => {
		const enteredBoundary = createDeferred();
		const exitBoundary = createDeferred();
		const enteredResume = createDeferred();
		const overflow = phase === "raw overflow message_end" || phase === "extension overflow message_end";
		const failureText = overflow ? "prompt is too long" : "bad request";
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: overflow, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: overflow
				? [
						(pi) => {
							pi.on("session_before_compact", ({ preparation }) => ({
								compaction: {
									summary: "compacted",
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
								},
							}));
							if (phase === "extension overflow message_end") {
								pi.on("message_end", async ({ message }) => {
									if (message.role === "assistant" && message.stopReason === "error") {
										enteredBoundary.resolve();
										await exitBoundary.promise;
									}
								});
							}
						},
					]
				: undefined,
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		const agent = parent.session.agent;
		let newerRun = false;
		const off = agent.subscribe((event) => {
			if (
				(phase === "newer agent_start" && newerRun && event.type === "agent_start") ||
				(phase === "raw overflow message_end" &&
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.stopReason === "error")
			) {
				enteredBoundary.resolve();
				return exitBoundary.promise;
			}
		});
		const session = parent.session as unknown as { _resumeOwedAutonomousContinuation: () => Promise<void> };
		const resume = session._resumeOwedAutonomousContinuation.bind(session);
		const spy = vi.spyOn(session, "_resumeOwedAutonomousContinuation").mockImplementation(() => {
			enteredResume.resolve();
			return resume();
		});
		let ongoing: Promise<unknown> | undefined;
		let followup: Promise<unknown> | undefined;
		parent.setResponses([
			fauxAssistantMessage("Waiting for child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: failureText }),
			...(!overflow
				? [
						async () => {
							if (phase === "newer model request") {
								enteredBoundary.resolve();
								await exitBoundary.promise;
							}
							return fauxAssistantMessage("Unrelated request answered.");
						},
					]
				: []),
			fauxAssistantMessage("Human follow-up answered."),
			fauxAssistantMessage("Stale hold ran."),
		]);
		try {
			await childTurn.started;
			await parent.session.promptAndWait("Start work.");
			ongoing = parent.session.promptAndWait("Check while child works.").catch(() => undefined);
			if (!overflow) {
				await ongoing;
				await parent.session.waitForIdle();
				newerRun = true;
				ongoing = parent.session.promptAndWait("Unrelated single-turn request.", {
					suppressAutonomousContinuation: true,
				});
			}
			await enteredBoundary.promise;
			if (phase === "extension overflow message_end") {
				// All core events, including agent_end, are queued behind the extension handler.
				await agent.waitForIdle();
			}
			expect(agent.state.messages.at(-1)).toMatchObject(
				phase === "newer model request"
					? { role: "user" }
					: { role: "assistant", stopReason: "error", errorMessage: failureText },
			);
			await childTurn.finish();
			parent.session.resumeQueuedWork();
			await enteredResume.promise;
			const accepted = createDeferred();
			followup = parent.session.prompt("New explicit user request.", {
				streamingBehavior: "followUp",
				queueIfBusy: true,
				suppressAutonomousContinuation: true,
				preflightResult: () => accepted.resolve(),
			});
			await accepted.promise;
			exitBoundary.resolve();
			await ongoing;
			await followup;
			await parent.session.waitForHeadlessIdle();
			await parent.session.waitForRlmQuiescence();
			if (overflow) {
				expect(parent.eventsOfType("compaction_end")).toMatchObject([{ reason: "overflow", willRetry: true }]);
			}
			const replies = getAssistantTexts(parent);
			expect(replies).toContain("Human follow-up answered.");
			expect(replies).not.toContain("Stale hold ran.");
		} finally {
			spy.mockRestore();
			off();
			exitBoundary.resolve();
			await childTurn.finish();
			await ongoing;
			await followup;
		}
	});

	it.each([
		["when that recovery is cancelled", false],
		["after a queued command reset the budget", true],
	])("peterkc/prime-agent#757 a queued held turn does not start %s", async (_case, reset) => {
		const command = `"${process.execPath}" -e "process.exit(1)"`;
		const answering = createDeferred();
		const answer = createDeferred();
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 1, gates: { commands: [command], maxRetries: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => ({ cancel: true }));
				},
			],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		const overflow = fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			async () => {
				answering.resolve();
				await answer.promise;
				return reset ? fauxAssistantMessage("Checked.") : overflow;
			},
			...(reset ? [overflow] : []),
			fauxAssistantMessage("Unwanted."),
		]);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		const turn = parent.session.promptAndWait("Check again.").catch(() => undefined);
		await answering.promise;
		if (reset) {
			await parent.session.prompt("/autonomous on", { streamingBehavior: "followUp" });
			await parent.session.prompt("Check once more.", { streamingBehavior: "followUp" });
		}
		await childTurn.finish();
		parent.session.resumeQueuedWork();
		await Reflect.get(parent.session, "_autonomousContinuationResumeTask");
		// The held turn is queued and counted.
		expect(parent.session.getAutonomousStatus()).toMatchObject({
			continuationsUsed: 1,
			gateAttempts: { [command]: 1 },
		});
		answer.resolve();
		await turn;
		await parent.session.waitForRlmQuiescence();
		await parent.session.waitForIdle();
		expect(getAssistantTexts(parent)).toEqual(["Waiting for the child.", ...(reset ? ["Checked."] : [])]);
		expect(parent.getPendingResponseCount()).toBe(1);
		const status = parent.session.getAutonomousStatus();
		// A dropped turn stays counted. A new budget starts at zero.
		expect(status).toMatchObject(
			reset ? { continuationsUsed: 0, gateAttempts: {} } : { continuationsUsed: 1, gateAttempts: { [command]: 1 } },
		);
		expect(status.lastGateFailure === undefined).toBe(reset);
	});

	it("peterkc/prime-agent#703 a passing gate ends the hold although a running turn has failed", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const command = `"${process.execPath}" -e "process.exit(0)"`;
		const f = await runningGateFixture(
			{
				settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
				autonomous: {
					enabled: true,
					maxContinuations: 3,
					subagentKeepAliveMs: 60_000,
					gates: { commands: [command] },
				},
				extensionFactories: [(pi) => void pi.on("session_before_compact", () => ({ cancel: true }))],
			},
			[
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
				fauxAssistantMessage("Unwanted."),
			],
		);
		const busy = await createHarness({ rlmDepth: 1 });
		harnesses.push(busy);
		f.parent.session.registerRlmChildSession("busy", busy.session);
		const busyTurn = startRetainedTurn(busy);
		try {
			await busyTurn.started;
			f.answer();
			await f.turn;
			await f.parent.session.waitForIdle();
			await f.decide();
			// The result of the passing gate replaces an older one.
			expect(f.parent.session.getAutonomousStatus().gateAttempts).toEqual({ [command]: 0 });
			await vi.advanceTimersByTimeAsync(60_000);
			await f.parent.session.waitForIdle();
			expect(getUserTexts(f.parent)).toEqual(["Check progress.", "Check again."]);
		} finally {
			vi.useRealTimers();
			await busyTurn.finish();
			f.cleanup();
		}
	});

	it.each([
		["a failed turn", "bad request", true],
		["a failed overflow recovery", "prompt is too long", true],
		["a failed turn whose end a compaction skipped", "bad request", false],
	])(
		"peterkc/prime-agent#703 navigation back to the reply that made the hold after %s",
		async (_turn, errorMessage, resumes) => {
			const parent = await createHarness({
				settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
				autonomous: { enabled: true, maxContinuations: 1 },
				extensionFactories: [(pi) => void pi.on("session_before_compact", () => ({ cancel: true }))],
			});
			const child = await createHarness({ rlmDepth: 1 });
			harnesses.push(parent, child);
			parent.session.registerRlmChildSession("worker", child.session);
			const childTurn = startRetainedTurn(child);
			parent.setResponses([
				fauxAssistantMessage("Waiting for the child."),
				fauxAssistantMessage("", { stopReason: "error", errorMessage }),
				fauxAssistantMessage("Continued."),
			]);
			await childTurn.started;
			await parent.session.promptAndWait("Check progress.");
			const reply = parent.sessionManager.getLeafId()!;
			let compaction: Promise<unknown> | undefined;
			parent.session.subscribe((event) => {
				if (resumes || event.type !== "message_end" || event.message.role !== "assistant") return;
				compaction = parent.session.compact().catch(() => undefined);
			});
			await parent.session.promptAndWait("Check again.").catch(() => undefined);
			await compaction;
			await parent.session.navigateTree(reply);
			parent.session.resumeQueuedWork();
			const pause = parent.session.acquireSessionInputPause();
			let returned = false;
			let wait: Promise<void> | undefined;
			try {
				await childTurn.finish();
				wait = parent.session.waitForRlmQuiescence().then(() => {
					returned = true;
				});
				for (let turn = 0; turn < 20; turn++) await setImmediate();
				expect(returned).toBe(!resumes);
			} finally {
				pause.release();
			}
			await wait;
			await parent.session.waitForIdle();
			expect(getAssistantTexts(parent)).toEqual(["Waiting for the child.", ...(resumes ? ["Continued."] : [])]);
		},
	);

	it.each([
		["with a failing gate", true],
		["without an older reply", false],
	])("peterkc/prime-agent#751 starts no held turn after a cancelled retry %s", async (_case, gated) => {
		const command = `"${process.execPath}" -e "process.exit(1)"`;
		const parent = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 } },
			autonomous: {
				enabled: true,
				maxContinuations: 3,
				gates: { commands: gated ? [command] : [], maxRetries: 1 },
			},
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("Continued."),
		]);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		if (!gated) {
			const [firstPrompt] = parent.session.getUserMessagesForForking();
			await parent.session.navigateTree(firstPrompt!.entryId);
		}
		const retrying = createDeferred();
		parent.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retrying.resolve();
		});
		const turn = parent.session.promptAndWait("Check again.").catch(() => undefined);
		await retrying.promise;
		await setImmediate();
		parent.session.abortRetry();
		await turn;
		await childTurn.finish();
		parent.session.resumeQueuedWork();
		await parent.session.waitForRlmQuiescence();
		await parent.session.waitForIdle();
		expect(getUserTexts(parent)).toEqual([...(gated ? ["Check progress."] : []), "Check again."]);
	});

	it("peterkc/prime-agent#703 keeps a hold that settles while the reply of a recovery is published", async () => {
		const publishing = createDeferred();
		const publish = createDeferred();
		let checking = false;
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "compacted",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
					pi.on("message_end", async ({ message }) => {
						if (!checking || message.role !== "assistant" || message.stopReason !== "stop") return;
						publishing.resolve();
						await publish.promise;
					});
				},
			],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
			() => {
				void parent.session.prompt("/autonomous status", { streamingBehavior: "followUp" });
				return fauxAssistantMessage("Recovered.");
			},
			fauxAssistantMessage("Continued."),
		]);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		checking = true;
		const turn = parent.session.promptAndWait("Check again.");
		await publishing.promise;
		await childTurn.finish();
		parent.session.resumeQueuedWork();
		for (let tick = 0; tick < 20; tick++) await setImmediate();
		publish.resolve();
		await turn;
		await parent.session.waitForRlmQuiescence();
		await parent.session.waitForIdle();
		expect(getAssistantTexts(parent)).toContain("Continued.");
	});

	it("peterkc/prime-agent#703 a later suppressed turn does not start the held turn after a cancelled overflow recovery", async () => {
		const errorMessage = "prompt is too long";
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 3 },
			extensionFactories: [(pi) => void pi.on("session_before_compact", () => ({ cancel: true }))],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage }),
			fauxAssistantMessage("Host turn done."),
			fauxAssistantMessage("Unwanted."),
		]);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		await parent.session.promptAndWait("Check again.").catch(() => undefined);
		await childTurn.finish();
		parent.session.resumeQueuedWork();
		await parent.session.waitForRlmQuiescence();
		await parent.session.promptAndWait("Host prompt.", { suppressAutonomousContinuation: true });
		await parent.session.waitForRlmQuiescence();
		await parent.session.waitForIdle();
		expect(getAssistantTexts(parent)).toContain("Host turn done.");
		expect(getAssistantTexts(parent)).not.toContain("Unwanted.");
	});

	it("peterkc/prime-agent#751 a later suppressed turn does not start the held turn after a retry that never ran", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const parent = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1000 } },
			autonomous: { enabled: true, maxContinuations: 3, subagentKeepAliveMs: 60_000_000 },
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("Host turn done."),
			fauxAssistantMessage("Unwanted."),
		]);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		const retrying = createDeferred<number>();
		parent.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retrying.resolve(event.delayMs);
		});
		const turn = parent.session.promptAndWait("Check again.").catch(() => undefined);
		const delayMs = await retrying.promise;
		await childTurn.finish();
		parent.session.resumeQueuedWork();
		for (let tick = 0; tick < 20; tick++) await setImmediate();
		// The delay is over, but the retry has not started.
		vi.advanceTimersByTime(delayMs);
		for (let tick = 0; tick < 20; tick++) await setImmediate();
		parent.session.abortRetry();
		vi.advanceTimersByTime(1);
		await turn;
		await parent.session.promptAndWait("Host prompt.", { suppressAutonomousContinuation: true });
		await parent.session.waitForRlmQuiescence();
		await parent.session.waitForIdle();
		expect(getAssistantTexts(parent)).toContain("Host turn done.");
		expect(getAssistantTexts(parent)).not.toContain("Unwanted.");
	});

	it.each([
		["continues after a recovery that runs a suppressed prompt first", false],
		["ends with a cancelled recovery, also for a later navigation", true],
	])("peterkc/prime-agent#703 a hold that settles during an overflow recovery %s", async (_case, cancel) => {
		const parent = await createHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1 } },
			autonomous: { enabled: true, maxContinuations: 1 },
			extensionFactories: [
				(pi) =>
					void pi.on("session_before_compact", async ({ preparation }) => {
						await childTurn.finish();
						parent.session.resumeQueuedWork();
						for (let tick = 0; tick < 20; tick++) await setImmediate();
						if (cancel) return { cancel: true };
						void parent.session.prompt("Host prompt.", {
							streamingBehavior: "followUp",
							suppressAutonomousContinuation: true,
						});
						return {
							compaction: {
								summary: "compacted",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					}),
			],
		});
		const child = await createHarness({ rlmDepth: 1 });
		harnesses.push(parent, child);
		parent.session.registerRlmChildSession("worker", child.session);
		const childTurn = startRetainedTurn(child);
		parent.setResponses([
			fauxAssistantMessage("Waiting for the child."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
			fauxAssistantMessage("Host turn done."),
			fauxAssistantMessage("Continued."),
		]);
		await childTurn.started;
		await parent.session.promptAndWait("Check progress.");
		const reply = parent.sessionManager.getLeafId()!;
		await parent.session.promptAndWait("Check again.").catch(() => undefined);
		if (cancel) await parent.session.navigateTree(reply);
		parent.session.resumeQueuedWork();
		await parent.session.waitForRlmQuiescence();
		await parent.session.waitForIdle();
		expect(getAssistantTexts(parent)).toEqual(
			cancel ? ["Waiting for the child."] : ["Host turn done.", "Continued."],
		);
	});

	it("peterkc/prime-agent#473 a user stop ends a wait for paused input", async () => {
		const { parent, child } = await nestedHoldFixture();
		const pause = child.session.acquireSessionInputPause();
		try {
			const wait = child.session.waitForRlmQuiescence();
			await setImmediate();
			child.session.requestAbort({ userStop: true });
			await expect(wait).rejects.toThrow("RLM quiescence wait cancelled");
			// A later wait of its parent does not wait for the pause of the stopped session.
			await parent.session.waitForRlmQuiescence();
		} finally {
			pause.release();
		}
		await child.session.waitForRlmQuiescence();
		expect(getAssistantTexts(child)).toEqual(["Waiting for the leaf."]);
	});

	it.each(["after", "before"])(
		"peterkc/prime-agent#473 retries a refused gate continuation when input resumes %s the attempt ends",
		async (release) => {
			const parent = await createHarness({
				autonomous: {
					enabled: true,
					maxContinuations: 1,
					gates: { commands: [`"${process.execPath}" -e "process.exit(1)"`] },
				},
			});
			const child = await createHarness({ rlmDepth: 1 });
			harnesses.push(parent, child);
			expect(parent.session.registerRlmChildSession("worker", child.session)).toBe(true);
			const childTurn = startRetainedTurn(child);
			const decided = createDeferred();
			const returnDecision = createDeferred();
			const decide = autonomous.shouldAutonomouslyContinue;
			const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
				const decision = await decide(...args);
				decided.resolve();
				await returnDecision.promise;
				return decision;
			});
			parent.setResponses([
				fauxAssistantMessage("Waiting for the child."),
				fauxAssistantMessage("Revised the work."),
			]);
			let releasePause: (() => void) | undefined;
			let completion: Promise<string[]> | undefined;
			const waits: Promise<void>[] = [];
			try {
				await childTurn.started;
				await parent.session.promptAndWait("Check progress.");
				await childTurn.finish();
				completion = waitForHeadlessCompletion(parent.session, { waitForRlmQuiescence: true, oneShot: {} }).then(
					() => getAssistantTexts(parent),
				);
				const first = await Promise.race([
					decided.promise.then(() => "gate decided"),
					completion.then(() => "finished"),
				]);
				expect(first).toBe("gate decided");
				releasePause = parent.session.acquireSessionInputPause().release;
				if (release === "after") {
					// Start a wait at every step, so one arrives between the refusal and the end of the attempt.
					let returned = 0;
					for (let step = 0; step < 100; step++) {
						if (step === 50) returnDecision.resolve();
						waits.push(parent.session.waitForRlmQuiescence().then(() => void returned++));
						await Promise.resolve();
					}
					await setImmediate();
					expect(returned).toBe(0);
				} else {
					returnDecision.resolve();
					// Release right after the refusal, while the attempt is still registered.
					await returnDecision.promise;
					await vi.mocked(gate).mock.results[0]!.value;
				}
				releasePause();

				expect(await completion).toEqual(["Waiting for the child.", "Revised the work."]);
			} finally {
				returnDecision.resolve();
				releasePause?.();
				await childTurn.finish();
				await completion;
				await Promise.all(waits);
				await parent.session.waitForRlmQuiescence();
				gate.mockRestore();
			}
		},
	);

	it("peterkc/prime-agent#473 collects the final answer when a retained child's gate is deciding", async () => {
		const child = await createHarness({ rlmDepth: 1 });
		const leaf = await createHarness({ rlmDepth: 2 });
		const parent = await createHarness({
			subagentRuntimeHost: {
				createRlmSubagentRuntime: async () => ({ session: child.session }),
				deleteRlmSubagentRuntime: async () => {},
			},
		});
		harnesses.push(parent, child, leaf);
		expect(child.session.registerRlmChildSession("leaf", leaf.session)).toBe(true);
		child.setResponses([fauxAssistantMessage("Initial child result.")]);
		parent.setResponses([fauxAssistantMessage("Read initial child result.")]);
		const { rlm_child_id: childId } = await parent.session.runRlmChild("First task.", { name: "worker" });
		await parent.session.waitForRlmQuiescence();
		await child.session.promptAndWait("/autonomous on --max-continuations 1");

		const leafTurn = startRetainedTurn(leaf);
		child.setResponses([fauxAssistantMessage("Waiting for the leaf."), fauxAssistantMessage("Final child result.")]);
		const deciding = createDeferred();
		const finishGate = createDeferred();
		const decide = autonomous.shouldAutonomouslyContinue;
		const gate = vi.spyOn(autonomous, "shouldAutonomouslyContinue").mockImplementationOnce(async (...args) => {
			deciding.resolve();
			await finishGate.promise;
			return decide(...args);
		});
		try {
			await leafTurn.started;
			await child.session.promptAndWait("Check progress.");
			expect(gate).not.toHaveBeenCalled();
			const pause = child.session.acquireSessionInputPause();
			try {
				// Collect waits for the leaf, but not for paused input. Its deadline is longer than the test's.
				const whilePaused = parent.session.collectRlmChildren([childId], 60_000);
				await setImmediate();
				await leafTurn.finish();
				expect(await whilePaused).toMatchObject({
					results: [{ status: "done", settled: true, answer_preview: "Waiting for the leaf." }],
				});
				expect(gate).not.toHaveBeenCalled();
			} finally {
				pause.release();
			}
			await deciding.promise;

			const collected = parent.session.collectRlmChildren([childId], 3000);
			// Give collect a chance to observe the settled run while the gate is still held.
			await setImmediate();
			finishGate.resolve();
			expect(await collected).toMatchObject({
				results: [{ status: "done", settled: true, answer_preview: "Final child result." }],
			});
		} finally {
			finishGate.resolve();
			await leafTurn.finish();
			await child.session.waitForRlmQuiescence();
			gate.mockRestore();
		}
	});

	it("disarms a pending keep-alive when the valve is disabled mid-hold", async () => {
		const parent = await createGatedChildParent({ keepAliveMs: 25, maxContinuations: 2 });
		parent.setResponses([fauxAssistantMessage("delegated to the child; waiting")]);

		await parent.session.runRlmChild("child task", { name: "worker" });
		await expect.poll(() => parent.session.hasRunningRlmChildren()).toBe(true);

		await parent.session.prompt("kick off");
		expect(getUserTexts(parent)).toEqual(["kick off"]);

		await parent.session.prompt("/autonomous on --subagent-keep-alive-ms 0");

		// The previously armed 25 ms window is gone; no keep-alive turn fires.
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(getAssistantTexts(parent)).toEqual(["delegated to the child; waiting"]);
		expect(getUserTexts(parent)).toEqual(["kick off"]);
		expect(parent.session.getAutonomousStatus()).toMatchObject({ continuationsUsed: 0 });
		expect(parent.session.hasRunningRlmChildren()).toBe(true);
	});

	it("fires one keep-alive continuation while a subagent stays active past the window", async () => {
		const parent = await createGatedChildParent({ keepAliveMs: 25, maxContinuations: 1 });
		parent.setResponses([
			fauxAssistantMessage("delegated to the child; waiting"),
			fauxAssistantMessage("checked on the still-running child"),
		]);

		await parent.session.runRlmChild("child task", { name: "worker" });
		await expect.poll(() => parent.session.hasRunningRlmChildren()).toBe(true);

		await parent.session.prompt("kick off");
		expect(getUserTexts(parent)).toEqual(["kick off"]);
		expect(parent.session.getAutonomousStatus()).toMatchObject({ continuationsUsed: 0 });

		await expect
			.poll(() => getAssistantTexts(parent), { timeout: 5_000 })
			.toEqual(["delegated to the child; waiting", "checked on the still-running child"]);

		const userTexts = getUserTexts(parent);
		expect(userTexts[1]).toContain("[autonomous-continuation: subagent-keep-alive]");
		expect(parent.session.getAutonomousStatus()).toMatchObject({ continuationsUsed: 1 });
		expect(parent.session.hasRunningRlmChildren()).toBe(true);
	});

	it("peterkc/prime-agent#473 keeps the keep-alive of a held run after a failed turn", async () => {
		const parent = await createGatedChildParent({
			keepAliveMs: 600_000,
			maxContinuations: 1,
			settings: { retry: { enabled: false } },
		});
		const woken = createDeferred();
		parent.setResponses([
			fauxAssistantMessage("delegated to the child; waiting"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "bad request" }),
			() => {
				woken.resolve();
				return fauxAssistantMessage("checked on the still-running child");
			},
		]);
		await parent.session.runRlmChild("child task", { name: "worker" });
		await parent.session.prompt("kick off");
		await parent.session.prompt("fails");
		expect(getUserTexts(parent)).toEqual(["kick off", "fails"]);

		// A new window is armed only while the hold is still there.
		await parent.session.prompt("/autonomous on --subagent-keep-alive-ms 25");
		await woken.promise;
		await parent.session.waitForIdle();
		expect(getUserTexts(parent)[2]).toContain("[autonomous-continuation: subagent-keep-alive]");
		expect(parent.session.hasRunningRlmChildren()).toBe(true);
	});
});
