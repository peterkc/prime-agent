import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
	resolveCliModel,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import ipython from "../ipython.ts";
import { DaemonInput } from "./input.ts";
import { acquireSessionLease, type SessionLease } from "./lease.ts";
import { DaemonError, failure, type WorkerCommand, type WorkerRequest } from "./protocol.ts";
import { DaemonStorage } from "./storage.ts";

export async function loadWorkerResources(cwd: string, agentDir: string) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [ipython],
	});
	await resourceLoader.reload();
	return { settingsManager, resourceLoader };
}

async function serve() {
	const inputController = new DaemonInput();
	let session: AgentSession | undefined;
	let lease: SessionLease | undefined;
	let closed = false;
	async function close() {
		closed = true;
		try {
			if (session) {
				await session.abort({ reason: "restart" });
				await inputController.waitForIdle();
				session.dispose();
				session = undefined;
			}
		} finally {
			lease?.release();
			lease = undefined;
		}
	}
	async function handle(command: WorkerCommand) {
		if (command.type === "open") {
			const { descriptor } = command;
			lease = acquireSessionLease(descriptor.sessionPath);
			const storage = new DaemonStorage(lease);
			const cwd = descriptor.cwd,
				agentDir = getAgentDir();
			const { settingsManager, resourceLoader } = await loadWorkerResources(cwd, agentDir);
			if (command.create) {
				const settings = settingsManager.getSettings() as { rlmMaxDepth?: number };
				const max = Number(settings.rlmMaxDepth ?? process.env.RLM_MAX_DEPTH ?? 2);
				if (!Number.isInteger(max) || max < 0) throw new Error("Invalid rlmMaxDepth");
				storage.createHeader(cwd, descriptor.activeSessionId, 0, max);
			} else if (!storage.read(lease.sessionPath)?.length) throw new Error("Missing hosted session");
			const sessionManager = SessionManager.open(lease.sessionPath, undefined, undefined, storage);
			const modelRuntime = await ModelRuntime.create();
			session = (
				await createAgentSession({
					cwd,
					agentDir,
					modelRuntime,
					sessionManager,
					storage,
					inputController,
					settingsManager,
					resourceLoader,
				})
			).session;
			if (descriptor.model) {
				const result = resolveCliModel({ cliModel: descriptor.model, modelRuntime });
				if (!result.model) throw new Error(result.error ?? "Unknown model");
				await session.setModel(result.model);
			}
			if (descriptor.name && session.sessionName !== descriptor.name) session.setSessionName(descriptor.name);
			await session.bindExtensions({ mode: "rpc" });
			return { opened: true };
		}
		if (command.type === "close") {
			await close();
			return { closed: true };
		}
		if (!session || closed) throw new DaemonError("command_not_dispatched", "Session is not available");
		switch (command.type) {
			case "prompt": {
				const active = session;
				return new Promise((resolve, reject) => {
					void active
						.prompt(command.message, {
							source: "rpc",
							streamingBehavior: "followUp",
							preflightResult: (disposition) => resolve({ disposition }),
						})
						.catch(reject);
				});
			}
			case "abort":
				await session.abort({ reason: "user-stop" });
				return { aborted: true };
			case "wait_for_idle":
				await inputController.waitForIdle();
				return { text: session.getLastAssistantText() };
		}
	}
	process.on("message", async ({ id, command }: WorkerRequest) => {
		try {
			const data = await handle(command);
			if (process.connected) process.send?.({ id, success: true, data });
		} catch (error) {
			if (process.connected) process.send?.(failure(id, error));
		}
	});
	await new Promise<void>((resolve) => process.once("disconnect", resolve));
	await close();
}
if (import.meta.main) await serve();
