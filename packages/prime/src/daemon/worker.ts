import {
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
import type { HostRequestHandlers } from "../kernel/shared.ts";
import { DaemonInput } from "./input.ts";
import { acquireSessionLease } from "./lease.ts";
import {
	DaemonError,
	type Descriptor,
	failure,
	type Reply,
	type WorkerCommand,
	type WorkerRequest,
} from "./protocol.ts";
import { RlmHost } from "./rlm-host.ts";
import { DaemonStorage } from "./storage.ts";

export async function loadWorkerResources(cwd: string, agentDir: string, hostHandlers?: HostRequestHandlers) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [(pi) => ipython(pi, hostHandlers)],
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
interface HostedSessionOptions {
	readonly descriptor: Descriptor;
	readonly modelRuntime: ModelRuntime;
	readonly agentDir: string;
	readonly create?: { depth: number; maxDepth?: number; parentSession?: string };
	readonly selection?: Pick<CreateAgentSessionOptions, "model" | "thinkingLevel">;
	readonly note?: (message: string) => void;
	readonly inputController?: DaemonInput;
	readonly scheduleChildReopen?: (open: () => Promise<void>) => Promise<void>;
}

export async function openHostedSession({
	descriptor,
	modelRuntime,
	agentDir,
	create,
	selection,
	note,
	inputController = new DaemonInput(),
	scheduleChildReopen = sequentialChildReopen(),
}: HostedSessionOptions) {
	const lease = acquireSessionLease(descriptor.sessionPath);
	const storage = new DaemonStorage(lease);
	let runtime: AgentSessionRuntime | undefined;
	let host: RlmHost | undefined;
	let opened = false;
	let closing: Promise<void> | undefined;
	function close(reason: "restart" | "delete") {
		closing ??= dispose(reason);
		return closing;
	}
	async function dispose(reason: "restart" | "delete") {
		inputController.suspend(reason === "delete" ? "dispose" : "restart");
		const errors: string[] = [];
		async function step(label: string, run: () => void | Promise<void>) {
			try {
				await run();
			} catch (error) {
				const message = `${label}: ${String(error)}`;
				console.error(message);
				errors.push(message);
			}
		}
		const active = runtime?.session;
		if (active && runtime) {
			const owner = runtime;
			await step("Abort session", () => active.abort({ reason: "restart" }));
			await step("Drain session input", () => inputController.waitForIdle());
			if (opened && reason === "restart") await step("Hold session input", () => inputController.hold(lease));
			await step("Close retained children", async () => host?.close(reason));
			await step("Dispose session", () => owner.dispose());
		}
		await step("Release session lease", () => lease.release());
		if (errors.length) throw new Error(errors.join("; "));
	}
	try {
		const cwd = descriptor.cwd;
		const handlers: HostRequestHandlers = {};
		const { settingsManager, resourceLoader } = await loadWorkerResources(cwd, agentDir, handlers);
		const preferred = { ...selection };
		if (create) {
			if (!preferred.model && descriptor.model) {
				const result = resolveCliModel({ cliModel: descriptor.model, modelRuntime });
				if (!result.model) throw new DaemonError("unknown_model", result.error ?? "Unknown model");
				preferred.model = result.model;
			}
			preferred.thinkingLevel ??= descriptor.thinking;
			storage.createHeader(cwd, descriptor.activeSessionId, create.depth, create.maxDepth, create.parentSession);
		} else {
			try {
				storage.repair(lease.sessionPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					throw new Error("Missing hosted session", { cause: error });
				throw error;
			}
		}
		const sessionManager = SessionManager.open(lease.sessionPath, undefined, undefined, storage);
		if (!create) {
			const context = sessionManager.buildSessionContext();
			if (!context.messages.length) {
				preferred.model =
					(context.model && modelRuntime.getModel(context.model.provider, context.model.modelId)) ||
					resolveCliModel({ cliModel: descriptor.model, modelRuntime }).model;
				const thinking = sessionManager.getBranch().findLast((entry) => entry.type === "thinking_level_change");
				preferred.thinkingLevel =
					(thinking?.thinkingLevel as CreateAgentSessionOptions["thinkingLevel"]) ?? descriptor.thinking;
			}
		}
		const { session } = await createAgentSession({
			...preferred,
			cwd,
			agentDir,
			modelRuntime,
			sessionManager,
			storage,
			inputController,
			settingsManager,
			resourceLoader,
		});
		runtime = new AgentSessionRuntime(
			session,
			{ cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] },
			async () => {
				throw new Error("Hosted session replacement is not supported");
			},
		);
		if (create && descriptor.name && session.sessionName !== descriptor.name) session.setSessionName(descriptor.name);
		const rlm = new RlmHost(
			session,
			lease,
			modelRuntime,
			inputController,
			(record, path, childSelection) =>
				openHostedSession({
					descriptor: { activeSessionId: record.sessionId, cwd, sessionPath: path, name: record.name },
					modelRuntime,
					agentDir,
					create: childSelection
						? { depth: record.depth, maxDepth: record.maxDepth, parentSession: lease.sessionPath }
						: undefined,
					selection: childSelection,
					note: (message) => rlm.updateProgress(record.id, message),
					scheduleChildReopen,
				}),
			note ?? (() => {}),
			scheduleChildReopen,
		);
		host = rlm;
		Object.assign(handlers, rlm.handlers);
		await session.bindExtensions({ mode: "rpc" });
		const recovered = create ? [] : inputController.recover(lease);
		opened = true;
		if (!create) rlm.recover(recovered);
		return { session, inputController, close, recovered };
	} catch (error) {
		try {
			await close("restart");
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "Could not open or clean up the hosted session");
		}
		throw error;
	}
}

// One queue per worker, shared by every descendant. Never await it from open.
function sequentialChildReopen() {
	let pending = Promise.resolve();
	return (open: () => Promise<void>) => {
		const next = pending.then(open);
		pending = next.catch(() => {});
		return next;
	};
}

export async function serveWorker(channel: WorkerChannel) {
	const inputController = new DaemonInput();
	let opening: Promise<Awaited<ReturnType<typeof openHostedSession>>> | undefined;
	let hosted: Awaited<ReturnType<typeof openHostedSession>> | undefined;
	await serveWorkerIpc(
		channel,
		async (command) => {
			if (command.type === "open") {
				opening = ModelRuntime.create().then((modelRuntime) =>
					openHostedSession({
						descriptor: command.descriptor,
						modelRuntime,
						agentDir: getAgentDir(),
						inputController,
						create: command.create ? { depth: 0 } : undefined,
					}),
				);
				try {
					hosted = await opening;
					return { opened: true };
				} finally {
					opening = undefined;
				}
			}
			if (!hosted) throw new DaemonError("command_not_dispatched", "Session is not available");
			const { session } = hosted;
			switch (command.type) {
				case "prompt":
					return new Promise((resolve, reject) => {
						void session
							.prompt(command.message, {
								source: "rpc",
								streamingBehavior: "followUp",
								preflightResult: (disposition) => resolve({ disposition }),
							})
							.catch(reject);
					});
				case "abort":
					await session.abort({ reason: "user-stop" });
					return { aborted: true };
				case "wait_for_idle":
					await inputController.waitForIdle();
					return { text: session.getLastAssistantText() };
			}
		},
		async () => {
			// Refuse recovery before waiting for a disconnected open to release its lease.
			inputController.suspend("restart");
			await opening?.catch(() => {});
			await hosted?.close("restart");
		},
	);
}
if (import.meta.main) {
	await serveWorker(process);
	process.exit(0);
}
