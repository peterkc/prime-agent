import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, getDaemonUpdateRestartManifestPath } from "../src/config.js";
import { type GoalState, restoreGoalState } from "../src/core/goals.js";
import { SESSION_SLASH_COMMAND_RESULT_CUSTOM_TYPE } from "../src/core/messages.js";
import { loadEntriesFromFile } from "../src/core/session-manager.js";
import { DaemonAgentConnection } from "../src/modes/agent-connection/daemon-agent-connection.js";
import type { AgentConnectionExtensionUiRequest } from "../src/modes/agent-connection/types.js";
import { DaemonClient } from "../src/modes/daemon/daemon-client.js";
import type { DaemonCommand, DaemonPeerTransportTicket } from "../src/modes/daemon/daemon-protocol.js";
import type { SessionSummary } from "../src/modes/daemon/daemon-session-list.js";
import { DaemonWorkerClient } from "../src/modes/daemon/daemon-worker-client.js";
import type { DaemonWorkerDescriptor } from "../src/modes/daemon/daemon-worker-protocol.js";

const cliPath = resolve(__dirname, "../src/cli.ts");
const tsxPath = resolve(__dirname, "../../../node_modules/tsx/dist/cli.mjs");
const tempDirs: string[] = [];
const children = new Set<ChildProcess>();
const workerPids = new Set<number>();
const daemonSockets = new Set<string>();
const childDiagnostics = new WeakMap<ChildProcess, { stdout: string; stderr: string }>();

afterEach(async () => {
	for (const socketPath of daemonSockets) {
		const client = new DaemonClient(socketPath);
		try {
			await client.connect(250);
			await client.request({ type: "shutdown" }, 2000);
		} catch {
			// Already gone.
		} finally {
			client.close();
		}
	}
	daemonSockets.clear();
	for (const child of children) {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
		}
	}
	// Await owned exits before rmSync: a dying worker's log writer otherwise races it into ENOTEMPTY.
	const childExits = await Promise.allSettled([...children].map((child) => waitForExit(child)));
	children.clear();
	for (const root of tempDirs) {
		const path = join(root, "agent", "worker-pids.jsonl");
		if (!existsSync(path)) continue;
		for (const line of readFileSync(path, "utf8").trim().split("\n").filter(Boolean))
			workerPids.add((JSON.parse(line) as { pid: number }).pid);
	}
	for (const pid of workerPids) {
		try {
			process.kill(pid, "SIGCONT");
		} catch {
			// Already gone.
		}
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				// Already gone.
			}
		}
	}
	const workerExits = await Promise.allSettled([...workerPids].map((pid) => waitForProcessGone(pid)));
	workerPids.clear();
	const failures = [...childExits, ...workerExits].filter((result) => result.status === "rejected");
	if (failures.length)
		throw new AggregateError(
			failures.map((result) => result.reason),
			"Fixture cleanup failed",
		);
	for (const directory of tempDirs.splice(0)) {
		rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

function tempDir(): string {
	const directory = mkdtempSync(join(tmpdir(), "prime-daemon-supervisor-test-"));
	tempDirs.push(directory);
	return directory;
}

function spawnSupervisor(
	agentDir: string,
	socketPath: string,
	cwd: string,
	extraArgs: readonly string[] = [],
	extraEnv: NodeJS.ProcessEnv = {},
	entrypoint = cliPath,
): ChildProcess {
	daemonSockets.add(socketPath);
	const child = spawn(
		process.execPath,
		entrypoint === cliPath
			? [tsxPath, cliPath, "--mode", "daemon", "--daemon-socket", socketPath, "--offline", ...extraArgs]
			: ["--import", resolve(__dirname, "../../../node_modules/tsx/dist/loader.mjs"), entrypoint, socketPath, cwd],
		{
			cwd,
			env: {
				...process.env,
				...extraEnv,
				[ENV_AGENT_DIR]: agentDir,
				PI_OFFLINE: "1",
				TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	children.add(child);
	const diagnostics = { stdout: "", stderr: "" };
	childDiagnostics.set(child, diagnostics);
	child.stdout?.on("data", (chunk: Buffer) => {
		diagnostics.stdout += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		diagnostics.stderr += chunk.toString("utf8");
	});
	return child;
}

function readWorkerDescriptor(agentDir: string): DaemonWorkerDescriptor {
	const workersRoot = join(agentDir, "daemon-workers");
	for (const directory of readdirSync(workersRoot)) {
		const descriptorDirectory = join(workersRoot, directory);
		for (const name of readdirSync(descriptorDirectory)) {
			if (name.endsWith(".json")) {
				return JSON.parse(readFileSync(join(descriptorDirectory, name), "utf8")) as DaemonWorkerDescriptor;
			}
		}
	}
	throw new Error("Worker descriptor was not persisted");
}

function requireSummary(responseData: unknown): SessionSummary {
	if (!responseData || typeof responseData !== "object") {
		throw new Error("Missing daemon session summary");
	}
	return responseData as SessionSummary;
}

function requireSessionList(responseData: unknown): SessionSummary[] {
	if (!responseData || typeof responseData !== "object" || !("sessions" in responseData)) {
		throw new Error("Missing daemon session list");
	}
	const sessions = (responseData as { sessions: unknown }).sessions;
	if (!Array.isArray(sessions)) {
		throw new Error("Invalid daemon session list");
	}
	return sessions as SessionSummary[];
}

async function waitForExit(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	await new Promise<void>((resolveExit, reject) => {
		// test-policy: allow wall-clock-timer -- bounds real OS process teardown; success still waits for the exit event
		const timeout = setTimeout(() => reject(new Error("Timed out waiting for process exit")), 10_000);
		child.once("exit", () => {
			clearTimeout(timeout);
			resolveExit();
		});
	});
}

async function waitForProcessGone(pid: number): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") {
				return;
			}
		}
		// test-policy: allow wall-clock-timer -- detached worker PIDs have no child exit event; teardown waits for ESRCH
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
	}
	throw new Error(`Worker ${pid} remained alive after daemon shutdown`);
}

function waitForSupervisorReady(child: ChildProcess, socketPath: string): Promise<void> {
	return waitForSupervisorLog(child, `listening on ${socketPath}`);
}

function waitForSupervisorLog(child: ChildProcess, marker: string): Promise<void> {
	return new Promise((resolveLog, reject) => {
		const deadline = AbortSignal.timeout(15_000);
		function timedOut(): void {
			missing("Timed out");
		}
		function finish(error?: Error): void {
			deadline.removeEventListener("abort", timedOut);
			child.stderr?.off("data", inspect);
			child.off("exit", exited);
			if (error) reject(error);
			else resolveLog();
		}
		function missing(reason: string): void {
			finish(new Error(`${reason} waiting for ${marker}: ${childDiagnostics.get(child)?.stderr}`));
		}
		function inspect(): void {
			if (childDiagnostics.get(child)?.stderr.includes(marker)) finish();
		}
		function exited(): void {
			missing("Supervisor exited");
		}
		deadline.addEventListener("abort", timedOut, { once: true });
		child.stderr?.on("data", inspect);
		child.once("exit", exited);
		inspect();
	});
}

function meshPath(path: string, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const finish = () => {
			watcher.close();
			signal.removeEventListener("abort", abort);
			resolve();
		};
		const abort = () => {
			watcher.close();
			reject(new Error("Mesh file wait cancelled"));
		};
		const watcher = watch(dirname(path), () => {
			if (existsSync(path)) finish();
		});
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		else if (existsSync(path)) finish();
	});
}

async function goalFormAfter(
	connection: DaemonAgentConnection,
	action: () => Promise<void>,
): Promise<AgentConnectionExtensionUiRequest> {
	const forms = new EventEmitter();
	const unsubscribe = connection.subscribe((event) => {
		if (
			event.type === "extension_ui_request" &&
			event.request.id.startsWith("goal:") &&
			(event.request.method === "confirm" || event.request.method === "editor")
		) {
			forms.emit("form", event.request);
		}
	});
	const stop = new AbortController();
	try {
		const [[form]] = await Promise.all([
			once(forms, "form", { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]) }),
			action(),
		]);
		return form;
	} finally {
		stop.abort();
		unsubscribe();
	}
}

function goalProcessFixture(root: string, oldWorker: boolean, holdFirstTurn = false, rejectForward = false) {
	const agentDir = join(root, "agent");
	const socketPath = join(root, "d.sock");
	const extensionPath = join(root, "goal-faux.mts");
	const entrypoint = join(root, "goal-daemon.mts");
	const fileUrl = (path: string) => JSON.stringify(pathToFileURL(resolve(__dirname, path)).href);
	writeFileSync(
		extensionPath,
		`import { existsSync, renameSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, getApiProvider, registerFauxProvider } from ${fileUrl("../../ai/src/index.ts")};
export default (pi) => {
 const faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux" }] });
 const draft = fauxAssistantMessage(JSON.stringify({ criteria: [{ id: "artifact", kind: "artifact", path: "result" }], exclusions: [], stopAndAsk: [] }));
 let runs = 0;
 const complete = async (context, options) => {
  if (context.systemPrompt?.startsWith("Propose a goal contract")) return draft;
  const root = ${JSON.stringify(root)};
  const path = join(root, "goal-run-" + ++runs);
  writeFileSync(path + ".tmp", JSON.stringify(context.messages));
  renameSync(path + ".tmp", path);
  if (${holdFirstTurn} && runs === 1) {
   await new Promise((resolve, reject) => {
    const signal = options?.signal;
    const release = () => { if (existsSync(join(root, "release-goal-run"))) finish(); };
    const abort = () => finish(signal.reason);
    const watcher = watch(root, release);
    const finish = (error) => {
     watcher.close();
     signal?.removeEventListener("abort", abort);
     if (error) reject(error); else resolve();
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort(); else release();
   });
  }
  return fauxAssistantMessage("Final report.");
 };
 faux.setResponses(Array(5).fill(complete));
 const model = faux.getModel();
 pi.registerProvider(model.provider, { api: faux.api, apiKey: "faux-key", baseUrl: model.baseUrl, streamSimple: getApiProvider(faux.api).streamSimple, models: faux.models });
};`,
	);
	writeFileSync(
		entrypoint,
		`import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSession } from ${fileUrl("../src/core/agent-session.ts")};
import { AgentDaemon } from ${fileUrl("../src/modes/daemon/daemon-mode.ts")};
import { isDaemonWorkerProcess } from ${fileUrl("../src/modes/daemon/daemon-worker-protocol.ts")};
import { DaemonWorkerClient } from ${fileUrl("../src/modes/daemon/daemon-worker-client.ts")};
import { main } from ${fileUrl("../src/main.ts")};
const args = process.argv.slice(2);
function record(name, value) {
 const path = join(${JSON.stringify(root)}, name);
 writeFileSync(path + ".tmp", JSON.stringify(value));
 renameSync(path + ".tmp", path);
}
if (isDaemonWorkerProcess()) {
 const write = AgentDaemon.prototype.write;
 AgentDaemon.prototype.write = function(client, message) {
  if (${oldWorker} && message.type === "daemon_hello") {
   message = { ...message, serverCapabilities: message.serverCapabilities.filter(capability => capability !== "goal_ui") };
  }
  if (message.type === "extension_ui_request" && message.method === "confirm" && message.payload.message?.includes("Objective: retire on close")) {
   client.socket.once("close", () => record("origin-detached", { requestId: message.id, attached: client.attachedActiveSessionIds.has(message.activeSessionId) }));
  }
  return write.call(this, client, message);
 };
 const prepare = AgentSession.prototype.prepareGoalEditorPrompt;
 AgentSession.prototype.prepareGoalEditorPrompt = function(text, options, ui) {
  if (text !== "/goal retire on close") return prepare.call(this, text, options, ui);
  return prepare.call(this, text, options, { ...ui, async confirm(title, message, opts) {
   const confirmed = await ui.confirm(title, message, opts);
   if (message.includes("Objective: retire on close")) record("pending-retired", { confirmed, aborted: options.signal.aborted });
   return confirmed;
  } });
 };
}
if (${rejectForward}) {
 if (isDaemonWorkerProcess()) {
  const write = AgentDaemon.prototype.write;
  let staleForm;
  AgentDaemon.prototype.write = function(client, message) {
   if (message.type === "extension_ui_request" && message.method === "confirm") {
    if (message.payload.message.includes("Objective: retire on close")) staleForm = message;
    if (message.payload.message === "/goal fresh after failure" && staleForm) write.call(this, client, staleForm);
   }
   return write.call(this, client, message);
  };
 } else {
  const request = DaemonWorkerClient.prototype.request;
  let rejectNextDecline = true;
  DaemonWorkerClient.prototype.request = async function(command, ...args) {
   if (rejectNextDecline && command.type === "extension_ui_response" && command.response.confirmed === false) {
    rejectNextDecline = false;
    throw new Error("Injected worker reply transport failure");
   }
   return request.call(this, command, ...args);
  };
 }
}
await main(args[0] === "--mode" ? [...args, "--offline"] : ["--mode", "daemon", "--daemon-socket", args[0], "--offline"]);`,
	);
	const supervisor = spawnSupervisor(agentDir, socketPath, root, [], {}, entrypoint);
	return { agentDir, socketPath, extensionPath, supervisor };
}

it("#268 AC-7 keeps the live worker and saved goal pause when restart publication fails", async () => {
	const root = tempDir();
	const { agentDir, socketPath, extensionPath, supervisor } = goalProcessFixture(root, false, true);
	const client = new DaemonClient(socketPath);
	const releasePath = join(root, "release-goal-run");
	const request = async (command: DaemonCommand) => {
		const response = await client.request(command);
		if (!response.success) throw new Error(response.error);
		return response.data;
	};
	let connection: DaemonAgentConnection | undefined;
	try {
		await waitForSupervisorReady(supervisor, socketPath);
		await client.connect();
		await client.waitForHello();
		const summary = requireSummary(
			await request({
				type: "create",
				config: {
					cwd: root,
					agentDir,
					sessionDir: join(root, "sessions"),
					noSkills: true,
					extensions: [extensionPath],
					model: "faux/faux",
				},
			}),
		);
		const { activeSessionId, sessionFile, workerPid } = summary;
		if (!activeSessionId || !sessionFile || !workerPid) throw new Error("Missing resident worker session");
		workerPids.add(workerPid);
		const savedGoal = () =>
			restoreGoalState(loadEntriesFromFile(sessionFile).filter((entry) => entry.type !== "session"));
		const editor = await DaemonAgentConnection.attach(client, activeSessionId, { directTransport: false });
		connection = editor;
		const control = await goalFormAfter(editor, () => editor.promptFromEditor("/goal goal at restart"));
		const intake = await goalFormAfter(editor, () =>
			editor.respondToExtensionUiRequest(control.id, { confirmed: true }),
		);
		const confirm = await goalFormAfter(editor, () =>
			editor.respondToExtensionUiRequest(intake.id, {
				value: JSON.stringify({ objective: "goal at restart", doneCondition: "result exists", maxTurns: 4 }),
			}),
		);
		await editor.respondToExtensionUiRequest(confirm.id, { confirmed: true });
		await meshPath(join(root, "goal-run-1"), AbortSignal.timeout(5000));
		expect(savedGoal()).toMatchObject({ status: "active", turnsUsed: 1 });

		// The manifest write fails after the worker reaches its checkpoint.
		mkdirSync(getDaemonUpdateRestartManifestPath(socketPath, agentDir), { recursive: true });
		expect(await client.request({ type: "prepare_update_restart" })).toMatchObject({
			success: false,
			error: expect.stringMatching(/EISDIR|ENOTEMPTY/),
		});
		expect(requireSessionList(await request({ type: "list" }))).toEqual([
			expect.objectContaining({ activeSessionId, workerPid }),
		]);
		expect(savedGoal()).toMatchObject({
			status: "paused",
			turnsUsed: 1,
			lastReason: expect.stringContaining("/goal resume"),
		});
		writeFileSync(releasePath, "");
		await request({ type: "wait_for_idle", activeSessionId });
		expect(existsSync(join(root, "goal-run-2"))).toBe(false);
		await request({ type: "prompt", activeSessionId, message: "ordinary work after failed restart" });
		await request({ type: "wait_for_idle", activeSessionId });
		const messages = readFileSync(join(root, "goal-run-2"), "utf8");
		expect(messages.split("ordinary work after failed restart")).toHaveLength(2);
		expect(messages).not.toContain("Continue working toward the active thread goal.");
		expect(savedGoal()).toMatchObject({ status: "paused", turnsUsed: 1 });
	} finally {
		writeFileSync(releasePath, "");
		await connection?.dispose();
		client.close();
	}
});

describe("daemon supervisor resident workers", () => {
	it.each(["direct", "public supervisor", "old worker", "legacy client"] as const)(
		"#268 AC-33: binds goal forms to the requesting socket (%s)",
		async (route) => {
			const root = tempDir();
			const { agentDir, socketPath, extensionPath, supervisor } = goalProcessFixture(root, route === "old worker");
			const requests = vi.spyOn(DaemonWorkerClient.prototype, "request");
			const publicRequests = vi.spyOn(DaemonClient.prototype, "request");
			const clients: DaemonClient[] = [];
			const workers: DaemonWorkerClient[] = [];
			const connections: DaemonAgentConnection[] = [];
			const controls = new Map<DaemonClient, string[]>();
			const watchWire = (wire: DaemonClient | DaemonWorkerClient) => {
				const deliveries: string[] = [];
				wire.onMessage((message) => {
					if (message.type === "extension_ui_request" && message.id.startsWith("goal:"))
						deliveries.push(message.id);
				});
				return deliveries;
			};
			async function connectControl() {
				const client = new DaemonClient(socketPath);
				clients.push(client);
				controls.set(client, watchWire(client));
				await client.connect();
				await client.waitForHello();
				return client;
			}
			try {
				await waitForSupervisorReady(supervisor, socketPath);
				const client = await connectControl();
				const created = await client.request({
					type: "create",
					config: {
						cwd: root,
						agentDir,
						sessionDir: join(root, "sessions"),
						noSkills: true,
						extensions: [extensionPath],
						model: "faux/faux",
					},
				});
				if (!created.success) throw new Error(created.error);
				const summary = requireSummary(created.data);
				const activeSessionId = summary.activeSessionId ?? summary.id;
				const sessionFile = summary.sessionFile;
				if (!sessionFile) throw new Error("Worker did not expose its session file");
				if (route === "legacy client") {
					expect(client.hello?.serverCapabilities).toContain("goal_ui");
					const deliveries: string[] = [];
					client.onMessage((message) => {
						if (message.type === "extension_ui_request") deliveries.push(message.id);
					});
					expect(
						await client.request({ type: "attach", activeSessionId, capabilities: ["extension_ui"] }),
					).toMatchObject({ success: true });
					const text = "/goal check fixture output";
					expect(await client.request({ type: "prompt", activeSessionId, message: text })).toMatchObject({
						success: true,
					});
					expect(await client.request({ type: "goal_dialog", activeSessionId, text })).toMatchObject({
						success: false,
						error: expect.stringMatching(/capable live attachment.*interactive editor/i),
					});
					const message = "ordinary work from the legacy client";
					expect(await client.request({ type: "prompt", activeSessionId, message })).toMatchObject({
						success: true,
					});
					expect(await client.request({ type: "wait_for_idle", activeSessionId })).toMatchObject({
						success: true,
					});
					expect(readFileSync(join(root, "goal-run-1"), "utf8")).toContain(message);
					expect(deliveries).toEqual([]);
					const entries = loadEntriesFromFile(sessionFile);
					expect(entries).toContainEqual(
						expect.objectContaining({
							type: "message",
							message: expect.objectContaining({
								role: "assistant",
								content: [{ type: "text", text: "Final report." }],
							}),
						}),
					);
					expect(
						entries.filter(
							(entry) =>
								entry.type === "custom_message" &&
								entry.customType === SESSION_SLASH_COMMAND_RESULT_CUSTOM_TYPE,
						),
					).toEqual([
						expect.objectContaining({
							details: expect.objectContaining({
								command: expect.objectContaining({ name: "goal", text }),
								success: false,
								error: expect.stringMatching(/interactive editor.*authorize/i),
							}),
						}),
					]);
					return;
				}
				const descriptor = readWorkerDescriptor(agentDir);
				const attach = async (control: DaemonClient, directTransport: boolean) => {
					const start = requests.mock.calls.length;
					const connection = await DaemonAgentConnection.attach(control, activeSessionId, { directTransport });
					connections.push(connection);
					const index = requests.mock.calls.findIndex(([command], i) => i >= start && command.type === "attach");
					if (!directTransport) {
						expect(index).toBe(-1);
						return { connection };
					}
					const worker = requests.mock.contexts[index];
					if (!(worker instanceof DaemonWorkerClient)) throw new Error("No direct worker handled attach");
					workers.push(worker);
					const hello = await worker.waitForHello();
					expect(hello.socketPath).toBe(descriptor.socketPath);
					return { connection, worker, hello, deliveries: watchWire(worker) };
				};
				const origin = await attach(client, route !== "public supervisor");
				async function intake(connection: DaemonAgentConnection, objective: string) {
					const proof = await goalFormAfter(connection, () => connection.promptFromEditor(`/goal ${objective}`));
					expect(proof).toMatchObject({ method: "confirm", payload: { message: `/goal ${objective}` } });
					const editor = await goalFormAfter(connection, () =>
						connection.respondToExtensionUiRequest(proof.id, { confirmed: true }),
					);
					expect(editor.method).toBe("editor");
					const contract = await goalFormAfter(connection, () =>
						connection.respondToExtensionUiRequest(editor.id, {
							value: JSON.stringify({ objective, doneCondition: "result exists", maxTurns: 1 }),
						}),
					);
					expect(contract).toMatchObject({
						method: "confirm",
						payload: { message: expect.stringContaining(`Objective: ${objective}`) },
					});
					return contract.id;
				}
				const reply = (requestId: string) =>
					({
						type: "extension_ui_response",
						activeSessionId,
						requestId,
						response: { confirmed: true },
					}) as const;
				async function confirmOnWorker(connection: DaemonAgentConnection, worker: DaemonWorkerClient, id: string) {
					const index = requests.mock.calls.length;
					await connection.respondToExtensionUiRequest(id, { confirmed: true });
					expect(requests.mock.calls[index]?.[0]).toMatchObject(reply(id));
					expect(requests.mock.contexts[index]).toBe(worker);
					await expect(requests.mock.results[index].value).resolves.toMatchObject({ success: true });
				}
				const goalRun = (n: number) => join(root, `goal-run-${n}`);
				const objectives = () => {
					if (!existsSync(sessionFile)) return [];
					const revisions = new Map<string, string>();
					for (const entry of loadEntriesFromFile(sessionFile)) {
						if (entry.type !== "custom" || entry.customType !== "thread_goal_state") continue;
						const state = (entry.data as { state?: GoalState } | undefined)?.state;
						if (state?.contract && state.objective) revisions.set(state.contract.revision, state.objective);
					}
					return [...revisions.values()];
				};
				if (route === "old worker") {
					expect(client.hello?.serverCapabilities).toContain("goal_ui");
					if (!origin.hello) throw new Error("Old worker is not directly attached");
					expect(origin.hello.serverCapabilities).not.toContain("goal_ui");
					publicRequests.mockClear();
					requests.mockClear();
					await expect(origin.connection.promptFromEditor("/goal unsupported")).rejects.toThrow(
						/goal.*(form|editor)|interactive.*goal/i,
					);
					expect(publicRequests).not.toHaveBeenCalled();
					expect(requests).not.toHaveBeenCalled();
					const publicClient = await connectControl();
					await attach(publicClient, false);
					expect(
						await publicClient.request({ type: "goal_dialog", activeSessionId, text: "/goal unsupported" }),
					).toMatchObject({
						success: false,
						error: expect.stringMatching(/worker.*(goal|form)/i),
					});
					expect([...controls.values()].flat()).toEqual([]);
					expect(objectives()).toEqual([]);
					return;
				}
				if (route === "public supervisor") {
					const id = await intake(origin.connection, "public confirmation");
					expect(controls.get(client)).toContain(id);
					await origin.connection.respondToExtensionUiRequest(id, { confirmed: true });
					await meshPath(goalRun(1), AbortSignal.timeout(5000));
					expect(objectives()).toEqual(["public confirmation"]);
					return;
				}

				if (!origin.worker || !origin.hello) throw new Error("Origin is not directly attached");
				const foreign = await attach(await connectControl(), true);
				if (!foreign.worker || !foreign.hello) throw new Error("Second client is not directly attached");
				expect(foreign.hello.clientId).not.toBe(origin.hello.clientId);
				const first = await intake(origin.connection, "direct confirmation");
				expect(origin.deliveries).toContain(first);
				expect(await foreign.worker.request(reply(first))).toMatchObject({ success: false });
				const ticket = await client.request({ type: "get_direct_worker_transport", activeSessionId });
				if (!ticket.success) throw new Error(ticket.error);
				const unattached = new DaemonWorkerClient(descriptor.socketPath);
				workers.push(unattached);
				await unattached.connect();
				await unattached.authenticatePeer(ticket.data as DaemonPeerTransportTicket);
				expect(
					await unattached.request({ type: "goal_dialog", activeSessionId, text: "/goal ticket only" }),
				).toMatchObject({ success: false });
				expect(await unattached.request(reply(first))).toMatchObject({ success: false });
				expect(objectives()).toEqual([]);
				await confirmOnWorker(origin.connection, origin.worker, first);
				expect(await origin.worker.request(reply(first))).toMatchObject({ success: false });
				await meshPath(goalRun(1), AbortSignal.timeout(5000));
				expect(objectives()).toEqual(["direct confirmation"]);

				const pending = await intake(origin.connection, "retire on close");
				expect(origin.deliveries).toContain(pending);
				const beforeTimeout = AbortSignal.timeout(5000);
				origin.worker.close();
				const detached = join(root, "origin-detached");
				const retired = join(root, "pending-retired");
				await Promise.all([meshPath(detached, beforeTimeout), meshPath(retired, beforeTimeout)]);
				expect(JSON.parse(readFileSync(detached, "utf8"))).toEqual({
					requestId: pending,
					attached: false,
				});
				expect(JSON.parse(readFileSync(retired, "utf8"))).toEqual({ confirmed: false, aborted: true });
				await expect(foreign.connection.getState()).resolves.toMatchObject({ activeSessionId });
				const reconnected = await attach(await connectControl(), true);
				if (!reconnected.worker || !reconnected.hello) throw new Error("Replacement is not directly attached");
				expect(reconnected.hello.clientId).not.toBe(origin.hello.clientId);
				expect(await reconnected.worker.request(reply(pending))).toMatchObject({ success: false });
				expect(objectives()).toEqual(["direct confirmation"]);
				const fresh = await intake(reconnected.connection, "fresh confirmation");
				expect(fresh).not.toBe(pending);
				expect(reconnected.deliveries).toContain(fresh);
				await confirmOnWorker(reconnected.connection, reconnected.worker, fresh);
				expect(await reconnected.worker.request(reply(fresh))).toMatchObject({ success: false });
				await meshPath(goalRun(2), AbortSignal.timeout(5000));
				expect(objectives()).toEqual(["direct confirmation", "fresh confirmation"]);
				expect(
					publicRequests.mock.calls.filter(
						([command]) => command.type === "goal_dialog" || command.type === "extension_ui_response",
					),
				).toEqual([]);
				expect([...controls.values()].flat()).toEqual([]);
				expect(foreign.deliveries).toEqual([]);
			} finally {
				await Promise.all(connections.map((connection) => connection.dispose()));
				for (const worker of workers) worker.close();
				for (const client of clients) client.close();
				requests.mockRestore();
				publicRequests.mockRestore();
			}
		},
	);
});

it("#268: retires a public goal form when forwarding its reply throws", async () => {
	const root = tempDir();
	const { agentDir, socketPath, extensionPath, supervisor } = goalProcessFixture(root, false, false, true);
	const client = new DaemonClient(socketPath);
	try {
		await waitForSupervisorReady(supervisor, socketPath);
		await client.connect();
		await client.waitForHello();
		const created = await client.request({
			type: "create",
			config: {
				cwd: root,
				agentDir,
				sessionDir: join(root, "sessions"),
				noSkills: true,
				extensions: [extensionPath],
				model: "faux/faux",
			},
		});
		if (!created.success) throw new Error(created.error);
		const summary = requireSummary(created.data);
		const activeSessionId = summary.activeSessionId ?? summary.id;
		const connection = await DaemonAgentConnection.attach(client, activeSessionId, { directTransport: false });
		try {
			const proof = await goalFormAfter(connection, () => connection.promptFromEditor("/goal retire on close"));
			const editor = await goalFormAfter(connection, () =>
				connection.respondToExtensionUiRequest(proof.id, { confirmed: true }),
			);
			const contract = await goalFormAfter(connection, () =>
				connection.respondToExtensionUiRequest(editor.id, {
					value: JSON.stringify({ objective: "retire on close", doneCondition: "result exists", maxTurns: 1 }),
				}),
			);
			expect(contract).toMatchObject({
				method: "confirm",
				payload: { message: expect.stringContaining("Objective: retire on close") },
			});
			await expect(connection.respondToExtensionUiRequest(contract.id, { confirmed: false })).rejects.toThrow(
				"Injected worker reply transport failure",
			);
			await expect(connection.respondToExtensionUiRequest(contract.id, { confirmed: true })).rejects.toThrow(
				"Goal reply does not match this live attachment.",
			);
			const fresh = await goalFormAfter(connection, () => connection.promptFromEditor("/goal fresh after failure"));
			expect(fresh).toMatchObject({ method: "confirm", payload: { message: "/goal fresh after failure" } });
			await connection.respondToExtensionUiRequest(fresh.id, { confirmed: false });
			const retired = join(root, "pending-retired");
			await meshPath(retired, AbortSignal.timeout(5000));
			expect(JSON.parse(readFileSync(retired, "utf8"))).toEqual({ confirmed: false, aborted: true });
			await connection.promptFromEditor("Ordinary prompt after failed goal reply");
			const ordinaryRun = join(root, "goal-run-1");
			await meshPath(ordinaryRun, AbortSignal.timeout(5000));
			expect(readFileSync(ordinaryRun, "utf8")).toContain("Ordinary prompt after failed goal reply");
		} finally {
			await connection.dispose();
		}
	} finally {
		client.close();
	}
});
