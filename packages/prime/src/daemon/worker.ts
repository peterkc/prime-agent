import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
	AgentSessionRuntime,
	APP_NAME,
	assertValidSessionId,
	buildSessionContext,
	builtInExtensions,
	type CreateAgentSessionOptions,
	collectSettingsDiagnostics,
	createAgentSession,
	createAgentSessionServices,
	deleteSessionFile,
	getBranchSelection,
	type HostedWindowOperation,
	hasTrustRequiringProjectResources,
	InteractiveMode,
	MissingHostedProjectError,
	ModelRuntime,
	ProjectTrustStore,
	type ResolvedLocations,
	readSessionHeader as readNativeSessionHeader,
	resolveCliModel,
	resolveProjectTrusted,
	resolveStartupModelScope,
	type SessionHeader,
	SessionManager,
	SettingsManager,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import ipython from "../ipython.ts";
import type { HostRequestHandlers } from "../kernel/shared.ts";
import type { MeshSession } from "./cotal.ts";
import {
	assertMeshNameAvailable,
	listMeshPeers,
	readSessionHeader,
	sessionFamilyLink,
	withMeshName,
} from "./cotal-names.ts";
import { SessionHeartbeats, scheduledJobsPath } from "./heartbeats.ts";
import { DaemonInput } from "./input.ts";
import {
	acquireSessionLease,
	assertSessionFile,
	canonicalSessionPath,
	type SessionFileIdentity,
	waitForSessionLease,
} from "./lease.ts";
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
	DaemonError,
	type Descriptor,
	type ExistingLaunch,
	type FamilyRequest,
	type ForkProjection,
	failure,
	type LaunchOptions,
	type OpenMode,
	type Reply,
	type WorkerCommand,
	type WorkerInbound,
	type WorkerLaunch,
	type WorkerOpened,
	type WorkerOutbound,
} from "./protocol.ts";
import { RlmHost, sessionDepth } from "./rlm-host.ts";
import { DaemonStorage } from "./storage.ts";
import { WorkerTerminalRelay } from "./terminal-relay.ts";

function bashCompletionKey({ pid, command }: Record<string, unknown>) {
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
		throw new Error("Bash completion pid must be a positive integer");
	if (typeof command !== "string" || !command) throw new Error("Bash completion command must be a non-empty string");
	return { pid, command };
}

export async function loadWorkerResources(
	cwd: string,
	agentDir: string,
	hostHandlers?: HostRequestHandlers,
	onSnapshotError?: (message: string) => void,
	modelRuntime?: ModelRuntime,
	trustOverride?: boolean,
) {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		modelRuntime,
		settingsManager,
		resourceLoaderOptions: {
			extensionFactories: [
				...builtInExtensions,
				(pi) =>
					ipython(pi, hostHandlers, onSnapshotError ? { onShutdownSnapshotError: onSnapshotError } : undefined),
			],
		},
		resourceLoaderReloadOptions: {
			resolveProjectTrust: async ({ extensionsResult }) => {
				if (trustOverride !== undefined) return trustOverride;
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
		},
	});
	for (const diagnostic of services.diagnostics) console.error(diagnostic.message);
	return services;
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
	bindTerminal?: (terminal: WorkerTerminalRelay) => void,
) {
	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= dispose();
		return closing;
	};
	const writes = new Set<Promise<boolean>>();
	async function write(reply: WorkerOutbound): Promise<boolean> {
		if (!channel.connected || !channel.send) return false;
		const flushed = Promise.withResolvers<boolean>();
		writes.add(flushed.promise);
		try {
			channel.send(reply, (error) => flushed.resolve(!error));
			return await flushed.promise;
		} finally {
			writes.delete(flushed.promise);
		}
	}
	const terminal =
		bindTerminal &&
		new WorkerTerminalRelay(async (frame) => {
			if (!(await write(frame))) throw new Error("Terminal IPC write failed");
		});
	if (terminal) bindTerminal?.(terminal);
	channel.on("message", async (incoming) => {
		if (incoming.type === "family_result") {
			onFamilyResult?.(incoming.reply);
			return;
		}
		if (incoming.type !== undefined) {
			if (!closing) terminal?.receive(incoming);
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
		await write(reply);
	});
	await new Promise<void>((resolve) => channel.once("disconnect", resolve));
	terminal?.retire();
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
	readonly checkedHeader?: { readonly sessionId: string; readonly cwd?: string };
	readonly fork?: ForkProjection;
	readonly launch?: WorkerLaunch;

	readonly recovering?: true;
	readonly window?: { terminal: WorkerTerminalRelay; startupSignal: AbortSignal };
	readonly modelRuntime: ModelRuntime;
	readonly agentDir: string;
	readonly selection?: Pick<CreateAgentSessionOptions, "model" | "thinkingLevel">;
	readonly note?: (message: string) => void;
	readonly replied?: () => void;
	readonly parent?: FamilyParent;
	readonly childId?: string;
	readonly peers?: FamilyPeers;
	readonly mesh?: WorkerMesh;
	readonly inputController?: DaemonInput;
	readonly syncRootName?: (name: string | undefined) => Promise<unknown>;
	readonly reportName?: (endpoint: AgentSessionMessageEndpoint) => Promise<unknown>;
	readonly moveWindow?: (bindingId: string, operation: HostedWindowOperation) => Promise<unknown>;
	readonly moveDialogSignal?: () => AbortSignal | undefined;
	readonly scheduleChildReopen?: (open: () => Promise<void>) => Promise<void>;
}

type HostedOpenMode =
	| { readonly mode: "create"; readonly depth?: number; readonly maxDepth?: number; readonly parentSession?: string }
	| { readonly mode: Exclude<OpenMode, "create"> };

function launchClaimant(sessionId: string, header?: SessionHeader | null) {
	return { sessionId, ...sessionFamilyLink(header?.rlmDepth, header?.parentSession) };
}

function launchModel({ provider, model, thinking }: LaunchOptions, modelRuntime: ModelRuntime) {
	if (provider && !model) throw new DaemonError("invalid_command", "--provider requires --model");
	const resolved = resolveCliModel({ cliProvider: provider, cliModel: model, cliThinking: thinking, modelRuntime });
	if (resolved.error) throw new DaemonError("unknown_model", resolved.error);
	return { ...resolved, thinkingLevel: thinking ?? resolved.thinkingLevel };
}

/** Save an explicit choice even if the current model clamps it, so a later model can use it. */
function saveRequestedEffort(sessionManager: SessionManager, level: string) {
	const saved = sessionManager.getBranch().findLast((entry) => entry.type === "thinking_level_change");
	if (saved?.thinkingLevel !== level) sessionManager.appendThinkingLevelChange(level);
}

export async function openHostedSession(options: HostedSessionOptions & HostedOpenMode) {
	const {
		descriptor,
		checkedHeader,
		launch,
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
		syncRootName,
		reportName,
		scheduleChildReopen = sequentialChildReopen(),
	} = options;
	const lease = (recovering ? waitForSessionLease : acquireSessionLease)(descriptor.sessionPath);
	const names = mesh?.root;
	let renameWrite: { publicationError?: string } | undefined;
	const storage = new DaemonStorage(
		lease,
		names
			? (name, write) => {
					const session = runtime?.session;
					const header = session?.sessionManager.getHeader();
					if (!session || !header) throw new Error("Session header is missing");
					let written = false;
					try {
						withMeshName(
							names,
							{
								sessionId: header.id,
								depth: sessionDepth(session),
								parent: "rlmDepth" in header && header.rlmDepth === 0 ? undefined : header.parentSession,
							},
							name,
							() => {
								write();
								written = true;
							},
						);
					} catch (error) {
						if (!written) throw error;
						// Throwing after commit would roll back the manager's leaf, not the file.
						if (renameWrite) renameWrite.publicationError = String(error);
						else console.error(`Name saved to the transcript; publication failed: ${String(error)}`);
					}
				}
			: undefined,
	);
	let runtime: AgentSessionRuntime | undefined;
	let presentation: InteractiveMode | undefined;
	const presentationLifetime = new AbortController();
	let runDialogs = new AbortController();
	let host: RlmHost | undefined;
	let heartbeats: SessionHeartbeats | undefined;
	let opened = false;
	let meshSessionId: string | undefined;
	let snapshotError: string | undefined;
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
		presentationLifetime.abort();
		if (presentation) await step("Close presentation", () => presentation?.stop());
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
		const target = launch?.target;
		const name = launch ? launch.name : descriptor.name;
		let fork = options.fork;
		let launchHeader: ReturnType<typeof readNativeSessionHeader> | undefined;
		if (launch) {
			const { target } = launch;
			if ((mode === "create") === (target.type === "open"))
				throw new DaemonError("invalid_command", "Launch target does not match worker open mode");
			if (canonicalSessionPath(cwd) !== launch.cwd || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
				throw new DaemonError("location_mismatch", "Session project changed before opening");
			if (
				target.type !== "fork" &&
				target.path !== undefined &&
				canonicalSessionPath(target.path) !== lease.sessionPath
			)
				throw new DaemonError("location_mismatch", "Session path changed before opening");
			if (target.type === "open") {
				if (!statSync(lease.sessionPath).isFile())
					throw new DaemonError("invalid_session", "Session file is not available");
				launchHeader = readNativeSessionHeader(lease.sessionPath, Number.POSITIVE_INFINITY);
				if (
					launchHeader?.id !== target.sessionId ||
					(launchHeader.cwd && canonicalSessionPath(launchHeader.cwd) !== launch.cwd)
				)
					throw new DaemonError("location_mismatch", "Session identity or project changed before opening");
			} else if (target.sessionId !== undefined) assertValidSessionId(target.sessionId);
			if (target.type === "fork") {
				const parentSession = canonicalSessionPath(target.sourcePath);
				const entries = storage.read(parentSession);
				if (!entries?.length)
					throw new DaemonError("invalid_session", `Cannot fork invalid session file: ${parentSession}`);
				const projected = SessionManager.inMemory(cwd, undefined, entries);
				if (projected.getSessionName()) projected.appendSessionInfo("");
				fork = { parentSession, entries: projected.getEntries() };
			}
		}
		if (checkedHeader && !launchHeader) {
			if (!statSync(lease.sessionPath).isFile())
				throw new DaemonError("invalid_session", "Session file is not available");
			const header = readSessionHeader(lease.sessionPath, checkedHeader.sessionId);
			if (
				checkedHeader.cwd !== undefined &&
				(!header.cwd ||
					resolve(header.cwd) !== checkedHeader.cwd ||
					cwd !== checkedHeader.cwd ||
					!statSync(cwd).isDirectory())
			)
				throw new DaemonError("location_mismatch", "Session project changed before opening");
		}
		const claimant = launch && names && launchClaimant(target?.sessionId ?? descriptor.activeSessionId, launchHeader);
		if (names && claimant && name) assertMeshNameAvailable(names, claimant, name);
		const handlers: HostRequestHandlers = {};
		// Existing imports reserve their name before loading extensions.
		const resources =
			mode !== "import" || launch
				? await loadWorkerResources(cwd, agentDir, handlers, onSnapshotError, modelRuntime, launch?.trust?.trusted)
				: undefined;
		const requestedModel = launch && launchModel(launch, modelRuntime);
		const preferred = {
			...selection,
			...(requestedModel && { model: requestedModel.model, thinkingLevel: requestedModel.thinkingLevel }),
		};
		if (mode === "create") {
			if (!preferred.model && descriptor.model) {
				const result = resolveCliModel({ cliModel: descriptor.model, modelRuntime });
				if (!result.model) throw new DaemonError("unknown_model", result.error ?? "Unknown model");
				preferred.model = result.model;
			}
			preferred.thinkingLevel ??= descriptor.thinking;
			storage.createHeader(
				cwd,
				target?.sessionId ?? descriptor.activeSessionId,
				options.depth ?? 0,
				options.maxDepth,
				fork?.parentSession ?? options.parentSession,
				fork?.entries,
				target?.type === "create" && target.path !== undefined,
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
		if (mode === "import" && names && claimant && launchHeader && !name) {
			const storedName = storage
				.read(lease.sessionPath)
				?.findLast((entry) => entry.type === "session_info")
				?.name?.trim();
			if (storedName) assertMeshNameAvailable(names, claimant, storedName);
		}
		const sessionManager = SessionManager.open(lease.sessionPath, undefined, undefined, storage);
		if (mode !== "create") {
			const initialName = (mode === "import" ? name : undefined) ?? sessionManager.getSessionName();
			await syncRootName?.(initialName);
			if (!launch && mode === "import" && names && initialName)
				assertMeshNameAvailable(names, readSessionHeader(lease.sessionPath), initialName);
		}
		const services = resources ?? (await loadWorkerResources(cwd, agentDir, handlers, onSnapshotError, modelRuntime));
		const restoreEmptySession = mode !== "create" || fork !== undefined;
		const context = restoreEmptySession ? sessionManager.buildSessionContext() : undefined;
		if (context && !context.messages.length) {
			if (!context.model && !requestedModel?.model)
				preferred.model = resolveCliModel({ cliModel: descriptor.model, modelRuntime }).model;
			if (
				requestedModel?.thinkingLevel === undefined &&
				!sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change")
			)
				preferred.thinkingLevel = descriptor.thinking;
		}
		let scope: ReturnType<typeof resolveStartupModelScope> | undefined;
		let scopeWarning: string | undefined;
		if (!parent) {
			try {
				const patterns = services.settingsManager.getEnabledModels();
				const available = patterns?.length
					? await modelRuntime.getAvailable(undefined, { signal: AbortSignal.timeout(15_000) })
					: [];
				scope = resolveStartupModelScope(patterns, available, modelRuntime, services.settingsManager);
				if (!preferred.model && !descriptor.model && !context?.messages.length && !context?.model && scope.first) {
					preferred.model = scope.first.model;
					preferred.thinkingLevel ??= scope.first.thinkingLevel;
				}
			} catch (error) {
				scopeWarning = `Could not resolve model scope: ${String(error)}`;
			}
		}
		const { session, modelFallbackMessage } = await createAgentSession({
			...preferred,
			scopedModels: scope?.scopedModels,
			cwd,
			agentDir,
			modelRuntime,
			sessionManager,
			storage,
			inputController,
			settingsManager: services.settingsManager,
			resourceLoader: services.resourceLoader,
			restoreEmptySession: restoreEmptySession ? true : undefined,
		});
		const lastModelChange = () => sessionManager.getBranch().findLast((entry) => entry.type === "model_change")?.id;
		const startupModelChange = modelFallbackMessage && lastModelChange();
		const hostedRuntime = new AgentSessionRuntime(
			session,
			services,
			async () => {
				throw new Error("Hosted session replacement is not supported");
			},
			[
				...services.diagnostics,
				...collectSettingsDiagnostics(services.settingsManager),
				...(scope?.diagnostics ?? []),
				...(scopeWarning ? [{ type: "warning" as const, message: scopeWarning }] : []),
				...(requestedModel?.warning ? [{ type: "warning" as const, message: requestedModel.warning }] : []),
			],
		);
		runtime = hostedRuntime;
		if (restoreEmptySession && requestedModel) {
			if (requestedModel.model) {
				const { provider, id } = requestedModel.model;
				const branch = sessionManager.getBranch();
				const saved = getBranchSelection(branch, (provider, id) => modelRuntime.getModel(provider, id));
				if (saved?.provider !== provider || saved.modelId !== id) sessionManager.appendModelChange(provider, id);
			}
			if (requestedModel.thinkingLevel !== undefined)
				saveRequestedEffort(sessionManager, requestedModel.thinkingLevel);
		}
		if ((mode !== "reopen" || launch) && name && session.sessionName !== name) {
			session.setSessionName(name);
			if (mode === "reopen") await syncRootName?.(session.sessionName);
		}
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
					replied: () => rlm.markReplied(record.id),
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
		let nameReport: Promise<unknown> | undefined;
		if (reportName)
			session.subscribe((event) => {
				if (event.type !== "session_info_changed") return;
				nameReport = reportName(current().endpoint);
				void nameReport.catch((error: unknown) =>
					console.error(`Could not report session rename: ${String(error)}`),
				);
			});
		async function rename(name: string, file?: SessionFileIdentity) {
			if (file) {
				assertSessionFile(lease, file);
				if (
					file.sessionId !== session.sessionId ||
					readSessionHeader(lease.sessionPath).sessionId !== file.sessionId
				)
					throw new DaemonError("location_mismatch", "Session header changed before rename");
			}
			nameReport = undefined;
			const write: { publicationError?: string } = {};
			renameWrite = write;
			try {
				session.setSessionName(name);
			} finally {
				renameWrite = undefined;
			}
			try {
				await nameReport;
			} catch (error) {
				write.publicationError ??= String(error);
			}
			if (write.publicationError !== undefined)
				throw new DaemonError(
					"rename_partial",
					`Name saved to the transcript; publication failed: ${write.publicationError}`,
				);
			return { name: session.sessionName };
		}
		async function applyLaunchOptions(launch: ExistingLaunch, check?: true) {
			if (
				launch.cwd !== canonicalSessionPath(cwd) ||
				launch.target.path !== lease.sessionPath ||
				launch.target.sessionId !== session.sessionId
			)
				throw new DaemonError("location_mismatch", "Session identity or project changed before attaching");
			const trusted = session.settingsManager.isProjectTrusted();
			if (launch.trust?.kind === "explicit" && launch.trust.trusted !== trusted)
				throw new DaemonError(
					"trust_mismatch",
					"Project trust differs from the running session. Reopen it to change trust.",
				);
			if (launch.trust?.kind === "choice" && !launch.trust.trusted && trusted)
				throw new DaemonError(
					"trust_mismatch",
					`The session is running trusted. This launch did not change saved project trust. To join it anyway, use ${APP_NAME} daemon attach ${descriptor.activeSessionId}.`,
				);
			const { name } = launch;
			const { model, thinkingLevel, warning } = launchModel(launch, session.modelRuntime);
			if (names && name)
				assertMeshNameAvailable(names, launchClaimant(session.sessionId, sessionManager.getHeader()), name);
			if (check) {
				if (model && !(await session.modelRuntime.checkAuth(model.provider)))
					throw new Error(`No API key for ${model.provider}/${model.id}`);
				return;
			}
			if (model) await session.setModel(model);
			if (thinkingLevel !== undefined) {
				session.setThinkingLevel(thinkingLevel);
				saveRequestedEffort(sessionManager, thinkingLevel);
			}
			if (name && name !== session.sessionName) await rename(name);
			return { trusted, ...(warning && { warning }) };
		}
		const familyHandlers = familyMessageHostHandlers(
			current,
			family,
			mesh && ((target, message, scheduling) => mesh.send(session.sessionId, target, message, scheduling)),
			options.replied,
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
		handlers["agent_message.list_mesh_peers"] = async () => {
			if (!mesh?.root) throw new Error("Mesh peer discovery is not available in this session");
			return { peers: listMeshPeers(mesh.root, session.sessionId) };
		};
		// Both handlers change queue custody before yielding to the next kernel frame.
		handlers["bash.completed"] = async (payload) => {
			const key = bashCompletionKey(payload);
			const exitCode = payload.exitCode;
			if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode))
				throw new Error("Bash completion exitCode must be an integer");
			inputController.admitBashCompletion({ ...key, exitCode });
			return {};
		};
		handlers["bash.consumed"] = async (payload) => {
			inputController.withdrawBashCompletion(bashCompletionKey(payload));
			return {};
		};
		handlers["compact.run"] = async ({ instructions }) => {
			if (closing) throw new Error("Session is closing");
			return session.requestCompaction(instructions);
		};
		handlers["compact.status"] = async () => {
			const usage = session.getContextUsage();
			return {
				tokens: usage?.tokens ?? null,
				context_window: usage?.contextWindow ?? null,
				percent: usage?.percent ?? null,
				scheduled: session.compactionRequested,
			};
		};
		inputController.loadPause(lease);
		const headlessBindings: Parameters<typeof session.bindExtensions>[0] = {
			mode: "rpc",
			commandContextActions: {
				newSession: (options) => hostedRuntime.newSession(options),
				fork: (entryId, options) => hostedRuntime.fork(entryId, options),
				switchSession: (path, options) => hostedRuntime.switchSession(path, options),
				// Keep the existing hosted defaults for commands unrelated to replacing a session.
				waitForIdle: async () => {},
				navigateTree: async () => ({ cancelled: false }),
				reload: async () => {},
			},
			onError: (err) => {
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		};
		let initializingPresentation: Promise<void> | undefined;
		async function showWindow(
			terminal: WorkerTerminalRelay,
			{ startupSignal, promptedBeforeAttach }: { startupSignal?: AbortSignal; promptedBeforeAttach?: boolean } = {},
		): Promise<boolean> {
			if (!(await terminal.waitForProfile()) || !terminal.hasProfile) return false;
			terminal.setCapabilityOverrides(session.settingsManager.getTerminalCapabilityOverrides());
			if (presentation) {
				await initializingPresentation;
				return true;
			}
			const view = new InteractiveMode(hostedRuntime, {
				terminal,
				modelFallbackMessage:
					!promptedBeforeAttach && modelFallbackMessage && startupModelChange === lastModelChange()
						? modelFallbackMessage
						: undefined,
				startupDiagnostics: hostedRuntime.takeUnreportedDiagnostics(),
				hosted: {
					startExtensions: startupSignal !== undefined,
					startupSignal,
					signal: presentationLifetime.signal,
					startupQuestion: (shown) => terminal.showStartupQuestion(shown),
					finishStartup: () => terminal.finishStartup(),
					windowSignal: () => terminal.bindingSignal,
					moveDialogSignal: () => options.moveDialogSignal?.(),
					runDialogSignal: () => runDialogs.signal,
					operate: (operation) => {
						const binding = terminal.liveBinding;
						if (!binding || !options.moveWindow)
							throw new DaemonError("command_not_dispatched", "Window is no longer attached");
						return options.moveWindow(binding.id, operation);
					},
					detach: () => terminal.end(),
					stop: stopWindowRun,
					terminalSettings: (overrides) => terminal.setCapabilityOverrides(overrides),
					queuedInput: () => inputController.windowInput(),
					restoreQueuedInput: (restore) => inputController.restoreWindowInput(restore),
					foreground: async (action, park, resume) => {
						const result = await terminal.runForeground(action, park, resume);
						if (result.kind === "edited")
							return { status: "complete", content: Buffer.from(result.bytes, "base64").toString("utf8") };
						if (result.kind === "cancelled" && result.message)
							return { status: "failed", message: result.message };
						return undefined;
					},
				},
			});
			presentation = view;
			const inSession = AsyncLocalStorage.snapshot();
			terminal.onOpeningKey = (data) => inSession(() => view.handleHostedStartupInput(data));
			terminal.onActivate = () => inSession(() => view.setHostedWindowAttached(true));
			terminal.onCapabilitiesChanged = () => inSession(() => view.handleHostedCapabilitiesChange());
			terminal.onDetach = () =>
				inSession(() => {
					view.cancelPreparedHostedMove();
					view.setHostedWindowAttached(false);
				});
			try {
				initializingPresentation = view.init();
				await initializingPresentation;
				return true;
			} catch (error) {
				presentation = undefined;
				terminal.onOpeningKey = undefined;
				terminal.onActivate = undefined;
				terminal.onCapabilitiesChanged = undefined;
				terminal.onDetach = undefined;
				try {
					view.stop();
				} catch (cleanupError) {
					console.error("Could not stop the failed window presentation:", cleanupError);
				}
				// Restore host bindings without emitting a second session_start.
				if (!startupSignal) {
					session.updateExtensionBindings({
						...headlessBindings,
						uiContext: null,
						abortHandler: () => {
							void session.abort();
						},
						shutdownHandler: () => {},
					});
				}
				throw error;
			} finally {
				initializingPresentation = undefined;
			}
		}
		async function stopWindowRun() {
			const stopping = session.abort({ reason: "user-stop" });
			try {
				inputController.savePause(true);
			} finally {
				await stopping;
			}
		}
		const initialEntryCount = sessionManager.getEntryCount();
		const { window } = options;
		if (!window || !(await showWindow(window.terminal, { startupSignal: window.startupSignal })))
			await session.bindExtensions(headlessBindings);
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
		return {
			retireIfUnused(moved: boolean) {
				if (
					!presentation?.canDiscardHostedDraft(moved) ||
					session.isBashRunning ||
					session.hasPendingBashMessages ||
					lstatSync(scheduledJobsPath(lease.sessionPath), { throwIfNoEntry: false }) ||
					sessionManager.getEntryCount() !== initialEntryCount
				)
					return false;
				lease.assertHeld();
				const file = lstatSync(lease.sessionPath);
				return file.isFile() && inputController.fenceUnused() && { size: file.size };
			},
			session,
			inputController,
			close,
			recovered,
			current,
			familyHandlers,
			rename,
			applyLaunchOptions,
			showWindow,
			get presentation() {
				return presentation;
			},
			stopWindowRun,
			stopDialogsUntilIdle() {
				if (runDialogs.signal.aborted) return;
				runDialogs.abort();
				void session.waitForIdle().then(() => {
					runDialogs = new AbortController();
				});
			},
			heartbeats: scheduled,
		};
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

function displayText(content: UserMessage["content"] | null): string {
	return typeof content === "string"
		? content
		: (content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

export async function serveWorker(channel: WorkerChannel) {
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
	let opening: Promise<Awaited<ReturnType<typeof openHostedSession>>> | undefined;
	let hosted: Awaited<ReturnType<typeof openHostedSession>> | undefined;
	let promptedBeforeAttach = false;
	let retired = false;
	const inputController = new DaemonInput(() => hosted?.stopDialogsUntilIdle());
	let launch: Extract<WorkerCommand, { type: "open" }> | undefined;
	let terminal: WorkerTerminalRelay | undefined;
	const moveDialog = new AsyncLocalStorage<AbortSignal>();
	async function withMoveDialog<T>(signal: AbortSignal | undefined, emit: () => Promise<T>): Promise<T> {
		const result = await (signal ? moveDialog.run(signal, emit) : emit());
		if (signal?.aborted)
			throw new DaemonError("session_change_cancelled", "Window disconnected during the session change");
		return result;
	}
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
			if (retired) throw new DaemonError("command_not_dispatched", "Session is not available");
			if (command.type === "retire_if_unused") {
				const proof = hosted?.retireIfUnused(command.moved) ?? false;
				retired = proof !== false;
				return proof;
			}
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
				const window =
					terminal && command.windowBinding
						? { terminal, startupSignal: terminal.claim(command.windowBinding, true) }
						: undefined;
				opening = ModelRuntime.create({
					authPath: selected.files.auth.path,
					modelsPath: selected.files.models.path,
				}).then((modelRuntime) =>
					openHostedSession({
						descriptor: command.descriptor,
						checkedHeader: command.checkedHeader,
						fork: command.fork,
						launch: command.launch,
						recovering: command.recovering,
						modelRuntime,
						agentDir: selected.agent.path,
						inputController,
						peers,
						window,
						mode: command.mode,
						syncRootName: (name) => requestFamily({ type: "session_name_at_open", name }),
						reportName: (endpoint) => requestFamily({ type: "session_renamed", endpoint }),
						moveWindow: (bindingId, operation) => requestFamily({ type: "window_move", bindingId, operation }),
						moveDialogSignal: () => moveDialog.getStore(),
						mesh: command.mesh && { ...mesh, root: command.mesh.root },
					}),
				);
				try {
					hosted = await opening;
					return {
						opened: true,
						endpoint: hosted.current().endpoint,
					} satisfies WorkerOpened;
				} finally {
					opening = undefined;
				}
			}
			if (command.type === "detach") {
				terminal?.retire(command.bindingId);
				return;
			}
			if (!hosted) throw new DaemonError("command_not_dispatched", "Session is not available");
			const { session } = hosted;
			const live = terminal?.liveBinding;
			if (
				(command.type === "before_switch" ||
					command.type === "project_fork" ||
					(command.type === "rename" && command.bindingId !== undefined)) &&
				command.bindingId !== live?.id
			)
				throw new DaemonError("command_not_dispatched", "Window is no longer attached");
			switch (command.type) {
				case "apply_launch_options":
					return hosted.applyLaunchOptions(command.launch, command.check);
				case "attach_terminal": {
					if (!terminal) throw new DaemonError("command_not_dispatched", "Worker terminal is unavailable");
					terminal.claim(command.bindingId, true, false);
					if (!(await hosted.showWindow(terminal, { promptedBeforeAttach })))
						throw new DaemonError("command_not_dispatched", "Window is no longer attached");
					return;
				}
				case "park_terminal": {
					if (live?.id !== command.bindingId || !hosted.presentation || !terminal)
						throw new DaemonError("command_not_dispatched", "Window is no longer attached");
					const draft = hosted.presentation.parkHostedWindowDraft();
					terminal.retire(command.bindingId);
					return draft;
				}
				case "prepare_terminal_move": {
					const view = hosted.presentation;
					if (!view || !terminal?.isOpening(command.bindingId))
						throw new DaemonError("command_not_dispatched", "Window is not reserved for the move");
					view.prepareHostedWindowMove(command.text);
					return;
				}
				case "activate_terminal":
					terminal?.activate(command.bindingId, () => {
						if (command.move)
							hosted?.presentation?.commitHostedWindowMove(command.move.images, command.move.notice);
						if (command.notices) hosted?.presentation?.showHostedLaunchNotices(command.notices);
					});
					if (command.input && terminal?.liveBinding?.id === command.bindingId)
						await hosted.presentation?.submitHostedLaunchInput(command.input);
					return;
				case "before_switch": {
					const result = await withMoveDialog(live?.signal, () =>
						session.extensionRunner.emit({
							type: "session_before_switch",
							reason: command.reason,
							targetSessionFile: command.path,
						}),
					);
					if (result?.cancel)
						throw new DaemonError("session_change_cancelled", "An extension cancelled the session change");
					return;
				}
				case "project_fork": {
					const manager = session.sessionManager;
					const entryId = command.entryId ?? manager.getLeafId();
					const entry = entryId ? manager.getEntry(entryId) : undefined;
					if (
						!entry ||
						(command.position === "before" && (entry.type !== "message" || entry.message.role !== "user"))
					)
						throw new DaemonError("invalid_session_entry", "Invalid entry ID for forking");
					const result = await withMoveDialog(live?.signal, () =>
						session.extensionRunner.emit({
							type: "session_before_fork",
							entryId: entry.id,
							position: command.position,
						}),
					);
					if (result?.cancel) throw new DaemonError("session_change_cancelled", "An extension cancelled the fork");
					const parentSession = session.sessionFile;
					const header = manager.getHeader();
					if (!parentSession || !header) throw new DaemonError("invalid_session", "Fork source is not persisted");
					const leaf = command.position === "before" ? entry.parentId : entry.id;
					const projected = SessionManager.inMemory(manager.getCwd(), undefined, [
						header,
						...manager.getEntries(),
					]);
					if (leaf) {
						projected.createBranchedSession(leaf);
						// The source keeps its title. A copied session_info would otherwise claim the same title on open.
						if (projected.getSessionName()) projected.appendSessionInfo("");
					}
					const draft =
						command.position === "before" && entry.type === "message" && entry.message.role === "user"
							? displayText(entry.message.content)
							: undefined;
					return {
						parentSession,
						entries: leaf ? projected.getEntries() : [],
						draft,
					} satisfies ForkProjection;
				}
				case "rename":
					return hosted.rename(command.name, command.file);
				case "delete_picker_file": {
					if (live?.id !== command.bindingId)
						throw new DaemonError("command_not_dispatched", "Window is no longer attached");
					const file = command.file;
					const writer = acquireSessionLease(file.path);
					try {
						assertSessionFile(writer, file);
						readSessionHeader(file.path, file.sessionId);
						return deleteSessionFile(file.path);
					} finally {
						writer.release();
					}
				}
				case "prompt": {
					return new Promise((resolve, reject) => {
						void session
							.prompt(command.message, {
								source: "rpc",
								streamingBehavior: "followUp",
								preflightResult: (disposition) => {
									promptedBeforeAttach = true;
									resolve({ disposition });
								},
							})
							.catch(reject);
					});
				}
				case "family_deliver":
					return deliverAgentMessage(hosted, hosted.current().endpoint, command.delivery);
				case "abort":
					// Abort invalidates the input synchronously before preparation can start a run.
					await hosted.stopWindowRun();
					return { aborted: true };
				case "wait_for_idle":
					await inputController.waitForIdle();
					return { text: session.getLastAssistantText() };
			}
		}),
		async () => {
			for (const waiter of pending.values())
				waiter.reject(new DaemonError("command_result_uncertain", "Supervisor closed during family request"));
			// Refuse recovery before waiting for a disconnected open to release its lease.
			inputController.suspend("restart");
			terminal?.retire();
			await opening?.catch(() => {});
			if (launch)
				await withResolvedLocations(launch.locations, () => hosted?.close("restart"), launch.sessionSetting);
		},
		(reply) => {
			const waiter = pending.get(reply.id);
			if (reply.success) waiter?.resolve(reply.data);
			else if (reply.code === "missing_session_cwd" && reply.missingProject)
				waiter?.reject(new MissingHostedProjectError(reply.missingProject));
			else waiter?.reject(new DaemonError(reply.code, reply.error));
		},
		(relay) => {
			terminal = relay;
		},
	);
}
/** Run the session worker process started by the supervisor. */
export async function runWorker(): Promise<never> {
	await serveWorker(process);
	process.exit(0);
}

if (import.meta.main) {
	await runWorker();
}
