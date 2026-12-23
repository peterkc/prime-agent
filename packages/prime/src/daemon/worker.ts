import { randomUUID } from "node:crypto";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	AgentSessionRuntime,
	buildSessionContext,
	type CreateAgentSessionOptions,
	createAgentSession,
	DefaultResourceLoader,
	hasTrustRequiringProjectResources,
	ModelRuntime,
	ProjectTrustStore,
	type ResolvedLocations,
	resolveCliModel,
	resolveProjectTrusted,
	SessionManager,
	SettingsManager,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import ipython from "../ipython.ts";
import type { HostRequestHandlers } from "../kernel/shared.ts";
import type { MeshSession } from "./cotal.ts";
import { assertMeshNameAvailable, readSessionHeader, withMeshName } from "./cotal-names.ts";
import { SessionHeartbeats } from "./heartbeats.ts";
import { DaemonInput } from "./input.ts";
import { acquireSessionLease, waitForSessionLease } from "./lease.ts";
import {
	type AgentMessageReceipt,
	type AgentMessageSchedulingOptions,
	type AgentSessionMessageEndpoint,
	deliverAgentMessage,
	deliverCotalMessage,
	type FamilyPeers,
	familyMessageHostHandlers,
	type LocalFamilyRow,
	type Member,
	type PeerRoot,
} from "./messages.ts";
import {
	type AttachEventFrame,
	type AttachedAssistant,
	type AttachedMessage,
	type AttachmentSnapshot,
	appendAssistantDelta,
	DaemonError,
	type Descriptor,
	type FamilyRequest,
	failure,
	type OpenMode,
	type Reply,
	type WorkerCommand,
	type WorkerInbound,
	type WorkerOpened,
	type WorkerOutbound,
} from "./protocol.ts";
import { RlmHost, sessionDepth } from "./rlm-host.ts";
import { DaemonStorage } from "./storage.ts";

export async function loadWorkerResources(
	cwd: string,
	agentDir: string,
	hostHandlers?: HostRequestHandlers,
	onSnapshotError?: (message: string) => void,
) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [
			(pi) => ipython(pi, hostHandlers, onSnapshotError ? { onShutdownSnapshotError: onSnapshotError } : undefined),
		],
	});
	await resourceLoader.reload({
		resolveProjectTrust: async ({ extensionsResult }) => {
			// Fail closed when no project resources exist at session open: resources added
			// later load only after the session is reopened, or in a new session, so an
			// empty workspace is never trusted and never bypasses global project_trust hooks.
			if (!hasTrustRequiringProjectResources(cwd)) return false;
			const trustStore = new ProjectTrustStore(agentDir);
			const defaultProjectTrust = settingsManager.getDefaultProjectTrust();
			return resolveProjectTrusted({
				cwd,
				trustStore,
				defaultProjectTrust,
				extensionsResult,
				projectTrustContext: {
					cwd,
					mode: "rpc",
					hasUI: false,
					ui: {
						select: async () => undefined,
						confirm: async () => false,
						input: async () => undefined,
						notify: () => undefined,
					},
				},
				onExtensionError: console.error,
			});
		},
	});
	return { settingsManager, resourceLoader };
}

interface WorkerChannel {
	connected: boolean;
	on(event: "message", handler: (r: WorkerInbound) => void): unknown;
	once(event: "disconnect", handler: () => void): unknown;
	send?(reply: WorkerOutbound, flushed: (error?: Error | null) => void): boolean;
}
export async function serveWorkerIpc(
	channel: WorkerChannel,
	handle: (command: WorkerCommand) => Promise<unknown>,
	dispose: () => Promise<void>,
	onFamilyResult?: (reply: Reply) => void,
) {
	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= dispose();
		return closing;
	};
	const writes = new Set<Promise<void>>();
	channel.on("message", async (incoming) => {
		if (incoming.type === "family_result") {
			onFamilyResult?.(incoming.reply);
			return;
		}
		const { id, command } = incoming;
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
			channel.send(reply, () => flushed.resolve());
			await flushed.promise;
		} finally {
			writes.delete(flushed.promise);
		}
	});
	await new Promise<void>((resolve) => channel.once("disconnect", resolve));
	await close();
	await Promise.all(writes);
}
interface FamilyParent {
	current(): LocalFamilyRow;
	children(): LocalFamilyRow[];
}
interface WorkerMesh {
	readonly root?: string;
	readonly register: (session: MeshSession, row: () => LocalFamilyRow, ready: Promise<void>) => Promise<void>;
	readonly close: (sessionId: string) => Promise<void>;
	readonly delete: (sessionId: string, path: string) => Promise<void>;
	readonly send: (
		sessionId: string,
		target: string,
		message: string,
		scheduling: AgentMessageSchedulingOptions,
	) => Promise<AgentMessageReceipt>;
}
interface HostedSessionOptions {
	readonly descriptor: Descriptor;
	readonly recovering?: true;
	readonly modelRuntime: ModelRuntime;
	readonly agentDir: string;
	readonly selection?: Pick<CreateAgentSessionOptions, "model" | "thinkingLevel">;
	readonly note?: (message: string) => void;
	readonly parent?: FamilyParent;
	readonly childId?: string;
	readonly peers?: FamilyPeers;
	readonly mesh?: WorkerMesh;
	readonly inputController?: DaemonInput;
	readonly observeSession?: (session: AgentSession) => () => void;
	readonly syncRootName?: (name: string | undefined) => Promise<unknown>;
	readonly reportName?: (endpoint: AgentSessionMessageEndpoint) => void;
	readonly scheduleChildReopen?: (open: () => Promise<void>) => Promise<void>;
}

type HostedOpenMode =
	| { readonly mode: "create"; readonly depth?: number; readonly maxDepth?: number; readonly parentSession?: string }
	| { readonly mode: Exclude<OpenMode, "create"> };

export async function openHostedSession(options: HostedSessionOptions & HostedOpenMode) {
	const {
		descriptor,
		mode,
		recovering,
		modelRuntime,
		agentDir,
		selection,
		note,
		parent,
		childId,
		peers,
		mesh,
		inputController = new DaemonInput(),
		observeSession,
		syncRootName,
		reportName,
		scheduleChildReopen = sequentialChildReopen(),
	} = options;
	const lease = (recovering ? waitForSessionLease : acquireSessionLease)(descriptor.sessionPath);
	const names = mesh?.root;
	const storage = new DaemonStorage(
		lease,
		names
			? (name, write) => {
					const session = runtime?.session;
					const header = session?.sessionManager.getHeader();
					if (!session || !header) throw new Error("Session header is missing");
					withMeshName(
						names,
						{ sessionId: header.id, depth: sessionDepth(session), parent: header.parentSession },
						name,
						write,
					);
				}
			: undefined,
	);
	let runtime: AgentSessionRuntime | undefined;
	let host: RlmHost | undefined;
	let heartbeats: SessionHeartbeats | undefined;
	let opened = false;
	let meshSessionId: string | undefined;
	let snapshotError: string | undefined;
	let stopObserving: (() => void) | undefined;
	const onSnapshotError = (message: string) => {
		snapshotError = message;
	};
	// Broker deliveries wait until held inputs and pause state are restored.
	const meshReady = Promise.withResolvers<void>();
	void meshReady.promise.catch(() => {});
	let closing: Promise<void> | undefined;
	function close(reason: "restart" | "delete") {
		closing ??= dispose(reason);
		return closing;
	}
	function formatStepError(error: unknown): string {
		if (error instanceof AggregateError && error.errors.length) {
			return `${String(error)}: ${error.errors.map(formatStepError).join("; ")}`;
		}
		return String(error);
	}
	async function dispose(reason: "restart" | "delete") {
		inputController.suspend(reason === "delete" ? "dispose" : "restart");
		stopObserving?.();
		const errors: string[] = [];
		async function step(label: string, run: () => void | Promise<void>) {
			try {
				await run();
			} catch (error) {
				const message = `${label}: ${formatStepError(error)}`;
				console.error(message);
				errors.push(message);
			}
		}
		if (meshSessionId) await step("Close mesh endpoint", async () => mesh?.close(meshSessionId!));
		await step("Stop heartbeats", async () => heartbeats?.stop());
		const active = runtime?.session;
		if (active && runtime) {
			const owner = runtime;
			await step("Abort session", () => active.abort({ reason: "restart" }));
			await step("Drain session input", () => inputController.waitForIdle());
			if (opened && reason === "restart") await step("Hold session input", () => inputController.hold(lease));
			await step("Close retained children", async () => host?.close(reason));
			await step("Dispose session", async () => {
				await owner.dispose();
				if (reason === "restart" && snapshotError) throw new Error(`Session ${active.sessionId}: ${snapshotError}`);
			});
		}
		await step("Release session lease", () => lease.release());
		if (errors.length) throw new Error(errors.join("; "));
	}
	try {
		const cwd = descriptor.cwd;
		const handlers: HostRequestHandlers = {};
		// Imports must reserve their name before loading extensions.
		const resources =
			mode === "import" ? undefined : await loadWorkerResources(cwd, agentDir, handlers, onSnapshotError);
		const preferred = { ...selection };
		if (mode === "create") {
			if (!preferred.model && descriptor.model) {
				const result = resolveCliModel({ cliModel: descriptor.model, modelRuntime });
				if (!result.model) throw new DaemonError("unknown_model", result.error ?? "Unknown model");
				preferred.model = result.model;
			}
			preferred.thinkingLevel ??= descriptor.thinking;
			storage.createHeader(
				cwd,
				descriptor.activeSessionId,
				options.depth ?? 0,
				options.maxDepth,
				options.parentSession,
			);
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
		if (mode !== "create") {
			const name = (mode === "import" ? descriptor.name : undefined) ?? sessionManager.getSessionName();
			await syncRootName?.(name);
			if (mode === "import" && names && name)
				assertMeshNameAvailable(names, readSessionHeader(lease.sessionPath), name);
		}
		const { settingsManager, resourceLoader } =
			resources ?? (await loadWorkerResources(cwd, agentDir, handlers, onSnapshotError));
		if (mode !== "create") {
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
		if (mode !== "reopen" && descriptor.name && session.sessionName !== descriptor.name)
			session.setSessionName(descriptor.name);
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
					...(childSelection
						? { mode: "create", depth: record.depth, maxDepth: record.maxDepth, parentSession: lease.sessionPath }
						: { mode: "reopen" }),
					selection: childSelection,
					note: (message) => rlm.updateProgress(record.id, message),
					parent: { current, children },
					childId: record.id,
					mesh,
					reportName,
					scheduleChildReopen,
				}),
			note ?? (() => {}),
			scheduleChildReopen,
			mesh?.delete,
		);
		host = rlm;
		function current() {
			return {
				kind: "local",
				endpoint: {
					activeSessionId: descriptor.activeSessionId,
					sessionId: session.sessionId,
					sessionName: session.sessionName,
					runtimeKind: parent ? "subagent" : "top-level",
				},
				cwd,
				parentSessionId: parent?.current().endpoint.sessionId,
				childId,
				runtime: { session, inputController },
			} satisfies LocalFamilyRow;
		}
		function children(): LocalFamilyRow[] {
			return rlm.familyChildren().map(({ record, path, name, runtime, awaitRuntime }) => ({
				kind: "local",
				endpoint: {
					activeSessionId: runtime?.session.sessionId,
					sessionId: record.sessionId,
					sessionName: name,
					runtimeKind: "subagent",
				},
				cwd,
				parentSessionId: session.sessionId,
				childId: record.id,
				runtime,
				awaitRuntime,
				transcript: () => {
					const [header, ...entries] = storage.read(path) ?? [];
					if (
						header?.type !== "session" ||
						header.id !== record.sessionId ||
						header.parentSession !== lease.sessionPath
					)
						throw new Error("Target family transcript is not available");
					return buildSessionContext(entries.filter((entry) => entry.type !== "session")).messages;
				},
			}));
		}
		async function family(): Promise<Member[]> {
			if (closing) throw new Error("Current session is closing");
			const byName = (left: Member, right: Member) =>
				(left.endpoint.sessionName ?? left.endpoint.sessionId).localeCompare(
					right.endpoint.sessionName ?? right.endpoint.sessionId,
				);
			const siblings: Member[] = parent
				? parent
						.children()
						.filter((row) => row.childId !== childId)
						.map((row) => ({ ...row, relationship: "sibling" }))
				: peers
					? (await peers.roots()).map((peer) => ({
							kind: "remote",
							relationship: "sibling",
							endpoint: {
								activeSessionId: peer.activeSessionId,
								sessionId: peer.sessionId,
								sessionName: peer.sessionName,
								runtimeKind: "top-level",
							},
							cwd: peer.cwd,
							active: peer.active,
							send: (delivery) => peers.send(peer.activeSessionId, delivery),
						}))
					: [];
			const localChildren = children().map((row): Member => ({ ...row, relationship: "child" }));
			return [
				...(parent ? [{ ...parent.current(), relationship: "parent" as const }] : []),
				...siblings.sort(byName),
				...localChildren.sort(byName),
			];
		}
		stopObserving = observeSession?.(session);
		if (reportName)
			session.subscribe((event) => {
				if (event.type === "session_info_changed") reportName(current().endpoint);
			});
		const familyHandlers = familyMessageHostHandlers(
			current,
			family,
			mesh && ((target, message, scheduling) => mesh.send(session.sessionId, target, message, scheduling)),
		);
		const scheduled = new SessionHeartbeats(
			lease,
			{
				activeSessionId: descriptor.activeSessionId,
				sessionId: session.sessionId,
				cwd,
				runtimeKind: parent ? "subagent" : "top-level",
			},
			inputController,
			session,
		);
		heartbeats = scheduled;
		Object.assign(handlers, rlm.handlers, familyHandlers, scheduled.handlers);
		inputController.loadPause(lease);
		await session.bindExtensions({
			mode: "rpc",
			onError: (err) => {
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});
		if (mesh) {
			meshSessionId = session.sessionId;
			await mesh.register(
				{ endpoint: current().endpoint, path: lease.sessionPath, creating: mode !== "reopen" },
				current,
				meshReady.promise,
			);
		}
		scheduled.start();
		const recovered = mode === "create" ? [] : inputController.recover(lease);
		opened = true;
		if (mode !== "create") rlm.recover(recovered);
		meshReady.resolve();
		return { session, inputController, close, recovered, current, familyHandlers, heartbeats: scheduled };
	} catch (error) {
		meshReady.reject(error);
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

type WithoutId<T> = T extends { id: string } ? Omit<T, "id"> : never;
type OutboundFamilyRequest = WithoutId<FamilyRequest>;

function displayText(content: UserMessage["content"]): string {
	return typeof content === "string"
		? content
		: content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function displayAssistant(message: AssistantMessage): AttachedAssistant {
	const { api, provider, model, usage, timestamp, stopReason, errorMessage } = message;
	const content: AttachedAssistant["content"] = [];
	for (const [index, block] of message.content.entries()) {
		if (block.type === "text") content.push({ index, type: "text", text: block.text });
		else if (block.type === "thinking") content.push({ index, type: "thinking", thinking: block.thinking });
	}
	return { role: "assistant", api, provider, model, usage, timestamp, stopReason, errorMessage, content };
}

function displayMessage(message: AgentSession["messages"][number]): AttachedMessage | undefined {
	if (message.role === "assistant") return displayAssistant(message);
	if (message.role === "user") return { role: "user", text: displayText(message.content) };
	if (message.role === "custom" && message.display) return { role: "notice", text: displayText(message.content) };
	if (message.role === "toolResult")
		return { role: "notice", text: `Tool: ${message.toolName}${message.isError ? " (error)" : ""}` };
}

export async function serveWorker(channel: WorkerChannel) {
	let bindingId: string | undefined;
	let partial: AttachedAssistant | undefined;
	let runActive = false;
	function publish(event: AttachEventFrame["event"]) {
		if (bindingId !== undefined && channel.connected) {
			channel.send?.({ type: "attach_event", bindingId, event }, (error) => {
				if (error && channel.connected) console.error(`Could not publish attached session event: ${error.message}`);
			});
		}
	}
	function observeSession(session: AgentSession) {
		return session.subscribe((event) => {
			if (event.type === "agent_start") {
				if (!runActive) publish({ type: "run_state", active: true });
				runActive = true;
			} else if (event.type === "message_start" && event.message.role === "assistant") {
				// The provider can mutate the shared partial before message_start reaches subscribers.
				partial = displayAssistant({ ...event.message, content: [] });
				publish({ type: "assistant_start", message: partial });
			} else if (event.type === "message_update" && partial) {
				const update = event.assistantMessageEvent;
				if (update.type === "text_delta" || update.type === "thinking_delta") {
					const delta = {
						type: "assistant_delta" as const,
						index: update.contentIndex,
						blockType: update.type === "text_delta" ? ("text" as const) : ("thinking" as const),
						delta: update.delta,
					};
					appendAssistantDelta(partial, delta);
					publish(delta);
				}
			} else if (event.type === "message_end") {
				if (event.message.role === "assistant") partial = undefined;
				const message = displayMessage(event.message);
				if (message) publish({ type: "message", message });
			} else if (event.type === "agent_settled") {
				runActive = false;
				publish({ type: "run_state", active: false });
				if (event.aborted) publish({ type: "message", message: { role: "notice", text: "Run stopped." } });
			} else if (event.type === "session_info_changed") publish({ type: "name", name: event.name });
		});
	}

	const pending = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>>>();
	async function requestFamily(command: OutboundFamilyRequest): Promise<unknown> {
		if (!channel.connected || !channel.send)
			throw new DaemonError("command_not_dispatched", "Supervisor is disconnected");
		const id = randomUUID();
		const waiter = Promise.withResolvers<unknown>();
		pending.set(id, waiter);
		try {
			channel.send({ ...command, id }, (error) => {
				if (error) waiter.reject(new DaemonError("command_result_uncertain", error.message));
			});
			return await waiter.promise;
		} finally {
			pending.delete(id);
		}
	}
	const peers: FamilyPeers = {
		async roots() {
			return (await requestFamily({ type: "family_roots" })) as PeerRoot[];
		},
		async send(target, delivery) {
			return (await requestFamily({ type: "family_send", target, delivery })) as AgentMessageReceipt;
		},
	};
	const meshRecipients = new Map<string, { current: () => LocalFamilyRow; ready: Promise<void> }>();
	const mesh: WorkerMesh = {
		async register(session, current, ready) {
			meshRecipients.set(session.endpoint.sessionId, { current, ready });
			await requestFamily({ type: "mesh_register", session });
		},
		async close(sessionId) {
			meshRecipients.delete(sessionId);
			if (channel.connected) await requestFamily({ type: "mesh_close", sessionId });
		},
		async delete(sessionId, path) {
			await requestFamily({ type: "mesh_delete", sessionId, path });
		},
		async send(sessionId, target, message, scheduling) {
			return (await requestFamily({
				type: "mesh_send",
				sessionId,
				target,
				message,
				scheduling,
			})) as AgentMessageReceipt;
		},
	};
	const inputController = new DaemonInput();
	let opening: Promise<Awaited<ReturnType<typeof openHostedSession>>> | undefined;
	let hosted: Awaited<ReturnType<typeof openHostedSession>> | undefined;
	let launch: Extract<WorkerCommand, { type: "open" }> | undefined;
	function withWorkerLocations(handle: (command: WorkerCommand, selected: ResolvedLocations) => Promise<unknown>) {
		return (command: WorkerCommand) => {
			if (command.type === "open") launch = command;
			if (!launch) throw new DaemonError("command_not_dispatched", "Session locations are not available");
			const { locations, sessionSetting } = launch;
			return withResolvedLocations(locations, () => handle(command, locations), sessionSetting);
		};
	}
	await serveWorkerIpc(
		channel,
		withWorkerLocations(async (command, selected) => {
			if (command.type === "mesh_deliver") {
				const entry = meshRecipients.get(command.sessionId);
				await entry?.ready;
				const recipient = entry?.current();
				if (!recipient?.runtime) throw new Error("Mesh recipient is not currently hosted");
				await deliverCotalMessage(
					recipient.runtime,
					recipient.endpoint,
					command.delivery,
					command.cotalId,
					command.mode,
				);
				return { persisted: true };
			}
			if (command.type === "open") {
				opening = ModelRuntime.create({
					authPath: selected.files.auth.path,
					modelsPath: selected.files.models.path,
				}).then((modelRuntime) =>
					openHostedSession({
						descriptor: command.descriptor,
						recovering: command.recovering,
						modelRuntime,
						agentDir: selected.agent.path,
						inputController,
						observeSession,
						peers,
						mode: command.mode,
						syncRootName: (name) => requestFamily({ type: "session_name_at_open", name }),
						reportName: (endpoint) => {
							void requestFamily({ type: "session_renamed", endpoint }).catch((error: unknown) => {
								console.error(`Could not report session rename: ${String(error)}`);
							});
						},
						mesh: command.mesh && { ...mesh, root: command.mesh.root },
					}),
				);
				try {
					hosted = await opening;
					return { opened: true, endpoint: hosted.current().endpoint } satisfies WorkerOpened;
				} finally {
					opening = undefined;
				}
			}
			if (!hosted) throw new DaemonError("command_not_dispatched", "Session is not available");
			const { session } = hosted;
			switch (command.type) {
				case "attach_snapshot": {
					const history: AttachedMessage[] = [];
					for (const entry of session.sessionManager.buildContextEntries()) {
						if (entry.type === "message") {
							const message = displayMessage(entry.message);
							if (message) history.push(message);
						} else if (entry.type === "custom_message" && entry.display) {
							history.push({ role: "notice", text: displayText(entry.content) });
						} else if (entry.type === "compaction" || entry.type === "branch_summary") {
							history.push({ role: "notice", text: entry.summary });
						}
					}
					bindingId = command.bindingId;
					return {
						bindingId,
						activeSessionId: hosted.current().endpoint.activeSessionId,
						sessionId: session.sessionId,
						name: session.sessionName,
						history,
						runActive: runActive && session.isStreaming,
						partial: partial && { ...partial, content: partial.content.map((block) => ({ ...block })) },
					} satisfies AttachmentSnapshot;
				}
				case "detach":
					if (bindingId === command.bindingId) bindingId = undefined;
					return;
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
				case "family_deliver":
					return deliverAgentMessage(hosted, hosted.current().endpoint, command.delivery);
				case "abort": {
					if (command.bindingId !== undefined) {
						if (command.bindingId !== bindingId)
							throw new DaemonError("command_not_dispatched", "Window is no longer attached");
						// Even a valid Escape can arrive after the run has settled.
						if (!session.isStreaming) return { aborted: false };
					}
					const stopping = session.abort({ reason: "user-stop" });
					try {
						inputController.savePause(true);
					} finally {
						await stopping;
					}
					return { aborted: true };
				}
				case "wait_for_idle":
					await inputController.waitForIdle();
					return { text: session.getLastAssistantText() };
			}
		}),
		async () => {
			bindingId = undefined;
			for (const waiter of pending.values())
				waiter.reject(new DaemonError("command_result_uncertain", "Supervisor closed during family request"));
			// Refuse recovery before waiting for a disconnected open to release its lease.
			inputController.suspend("restart");
			await opening?.catch(() => {});
			if (launch)
				await withResolvedLocations(launch.locations, () => hosted?.close("restart"), launch.sessionSetting);
		},
		(reply) => {
			const waiter = pending.get(reply.id);
			if (reply.success) waiter?.resolve(reply.data);
			else waiter?.reject(new DaemonError(reply.code, reply.error));
		},
	);
}
if (import.meta.main) {
	await serveWorker(process);
	process.exit(0);
}
