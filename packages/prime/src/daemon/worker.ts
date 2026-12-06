import {
	type AgentSession,
	AgentSessionRuntime,
	type CreateAgentSessionOptions,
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
import { DaemonError, failure, type Reply, type WorkerCommand, type WorkerRequest } from "./protocol.ts";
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

interface WorkerChannel {
	connected: boolean;
	on(event: "message", handler: (r: WorkerRequest) => void): unknown;
	once(event: "disconnect", handler: () => void): unknown;
	send?(reply: Reply, flushed: () => void): boolean;
}
export async function serveWorkerIpc(
	channel: WorkerChannel,
	handle: (command: WorkerCommand) => Promise<unknown>,
	dispose: () => Promise<void>,
) {
	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= dispose();
		return closing;
	};
	const writes = new Set<Promise<void>>();
	channel.on("message", async ({ id, command }) => {
		let reply: Reply;
		try {
			let data: unknown;
			if (command.type === "close") {
				await close();
				data = { closed: true };
			} else if (closing) throw new DaemonError("command_not_dispatched", "Session is not available");
			else data = await handle(command);
			reply = { id, success: true, data };
		} catch (error) {
			reply = failure(id, error);
		}
		if (!channel.connected || !channel.send) return;
		const flushed = Promise.withResolvers<void>();
		writes.add(flushed.promise);
		try {
			channel.send(reply, flushed.resolve);
			await flushed.promise;
		} finally {
			writes.delete(flushed.promise);
		}
	});
	await new Promise<void>((resolve) => channel.once("disconnect", resolve));
	await close();
	await Promise.all(writes);
}
async function serve() {
	const inputController = new DaemonInput();
	let session: AgentSession | undefined;
	let runtime: AgentSessionRuntime | undefined;
	let lease: SessionLease | undefined;
	let heldPath: string | undefined;
	let opened = false;
	async function dispose() {
		try {
			if (runtime && session && heldPath) {
				await session.abort({ reason: "restart" });
				await inputController.waitForIdle();
				if (opened) inputController.hold(heldPath);
				await runtime.dispose();
				session.sessionManager.flushStorage();
				runtime = undefined;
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
			heldPath = `${lease.sessionPath}.held-inputs.json`;
			const cwd = descriptor.cwd,
				agentDir = getAgentDir();
			const { settingsManager, resourceLoader } = await loadWorkerResources(cwd, agentDir);
			const modelRuntime = await ModelRuntime.create();
			const selection: Pick<CreateAgentSessionOptions, "model" | "thinkingLevel"> = {};
			if (command.create) {
				if (descriptor.model) {
					const result = resolveCliModel({ cliModel: descriptor.model, modelRuntime });
					if (!result.model) throw new DaemonError("unknown_model", result.error ?? "Unknown model");
					selection.model = result.model;
				}
				const settings = settingsManager.getSettings() as { rlmMaxDepth?: number };
				const max = Number(settings.rlmMaxDepth ?? process.env.RLM_MAX_DEPTH ?? 2);
				if (!Number.isInteger(max) || max < 0) throw new Error("Invalid rlmMaxDepth");
				storage.createHeader(cwd, descriptor.activeSessionId, 0, max);
			} else {
				storage.repair(lease.sessionPath);
				if (!storage.read(lease.sessionPath)?.length) throw new Error("Missing hosted session");
			}
			const sessionManager = SessionManager.open(lease.sessionPath, undefined, undefined, storage);

			if (!command.create) {
				const context = sessionManager.buildSessionContext();
				if (!context.messages.length) {
					selection.model =
						(context.model && modelRuntime.getModel(context.model.provider, context.model.modelId)) ||
						resolveCliModel({ cliModel: descriptor.model, modelRuntime }).model;
					const thinking = sessionManager.getBranch().findLast((entry) => entry.type === "thinking_level_change");
					selection.thinkingLevel = thinking?.thinkingLevel as CreateAgentSessionOptions["thinkingLevel"];
				}
			}
			session = (
				await createAgentSession({
					...selection,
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
			runtime = new AgentSessionRuntime(
				session,
				{ cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] },
				async () => {
					throw new Error("Hosted session replacement is not supported");
				},
			);
			if (command.create && descriptor.name && session.sessionName !== descriptor.name)
				session.setSessionName(descriptor.name);
			await session.bindExtensions({ mode: "rpc" });
			if (!command.create) inputController.recover(heldPath);
			opened = true;
			return { opened: true };
		}
		if (!session) throw new DaemonError("command_not_dispatched", "Session is not available");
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
	await serveWorkerIpc(process, handle, dispose);
}
if (import.meta.main) {
	await serve();
	process.exit(0);
}
